import initSqlJs, { Database } from 'sql.js';
import * as path from 'path';
import * as fs from 'fs';
import { MemoryManager } from './memory/memoryManager';
import { CREATE_TABLES, INIT_VERSION, MIGRATE_V2_STATEMENTS, MIGRATE_V3_STATEMENTS, MIGRATE_V4_STATEMENTS } from './memory/schema';
import { ContextInjector } from './context/injector';
import { SessionWriter } from './consolidation/sessionWriter';
import { ConsolidationEngine } from './consolidation/engine';
import { hashCwd, loadConfig, initConfigIfMissing } from './utils';
import { registerWriteTool } from './tools/write';
import { registerSearchTool } from './tools/search';
import { registerRecallTool } from './tools/recall';
import { registerForgetTool } from './tools/forget';
import { registerStatusTool } from './tools/status';
import { registerMemoryStatusCommand } from './commands/memoryStatus';
import { registerMemoryConsolidateCommand } from './commands/memoryConsolidate';
import { registerMemoryExportCommand } from './commands/memoryExport';
import { persistDatabase, createDebouncedFlush, acquireLock, releaseLock } from './persist';

let db: Database | null = null;
let manager: MemoryManager | null = null;
let injector: ContextInjector | null = null;
let sessionWriter: SessionWriter | null = null;
let dbLock: ReturnType<typeof acquireLock> | null = null;
let readOnly = false;

export default async function piMemoryExtension(pi: any) {
  // ---- Initialize ----
  const memoryDir = path.join(require('os').homedir(), '.pi', 'agent', 'memory');
  // P1-2 (audit): the memory dir holds plaintext agent facts + full assistant
  // replies that may embed credentials — never world-readable.
  fs.mkdirSync(memoryDir, { recursive: true, mode: 0o700 });
  initConfigIfMissing();

  const dbPath = path.join(memoryDir, 'agent.db');
  const SQL = await initSqlJs();

  // GM-13: acquire an exclusive lockfile before opening the DB. If another
  // live pi process already holds it, switch this session to READ-ONLY so its
  // flushes cannot clobber the holder's DB (the documented last-writer-wins
  // data-loss class). A stale lock from a crashed holder is auto-stolen.
  dbLock = acquireLock(dbPath + '.lock');
  readOnly = !dbLock.acquired;
  if (readOnly) {
    console.warn(
      '[pi-memory] Another live writer holds the DB lock at ' + dbPath + '.lock — ' +
      'running READ-ONLY this session: writes will NOT be persisted, to avoid ' +
      'clobbering the holder. (GM-13)'
    );
  }

  if (fs.existsSync(dbPath)) {
    const buffer = fs.readFileSync(dbPath);
    db = new SQL.Database(buffer);
  } else {
    db = new SQL.Database();
  }

  db.run(CREATE_TABLES);
  db.run(INIT_VERSION);
  // GM-7: temporal validity windows migration (idempotent — ALTER errors if
  // the column already exists on a pre-migrated DB).
  for (const stmt of MIGRATE_V2_STATEMENTS) {
    try { db.run(stmt); } catch { /* column already exists */ }
  }
  // v3: per-role isolation — adds 'role' column + backfills existing rows to
  // 'main' (idempotent: ALTER errors if column exists; UPDATE is a no-op once
  // all rows non-NULL).
  for (const stmt of MIGRATE_V3_STATEMENTS) {
    try { db.run(stmt); } catch { /* column already exists */ }
  }
  try { db.run('CREATE INDEX IF NOT EXISTS idx_memories_project_role ON memories(project, role)'); } catch { /* index exists */ }
  for (const stmt of MIGRATE_V4_STATEMENTS) {
    try { db.run(stmt); } catch { /* v4: importance column already exists */ }
  }
  // P1-4 (audit): migrations swallow ALTER errors, and schema_version was
  // written but never read back. Verify the expected columns actually exist;
  // a silently failed migration would make role/validity/importance queries
  // fail later with confusing "no such column" errors (or worse, write path
  // corruption). Fail-safe: log loudly, keep the DB untouched.
  const columns = new Set<string>();
  for (const row of db.exec("PRAGMA table_info(memories)")[0]?.values ?? []) {
    columns.add(String(row[1]));
  }
  for (const column of ['valid_from', 'valid_to', 'role', 'importance']) {
    if (!columns.has(column)) {
      console.error('[pi-memory] MIGRATION FAILED: memories table is missing column "' + column + '". ' +
        'Write/query paths that use it will fail; the DB was NOT modified. Re-initialize or restore from backup.');
    }
  }

  manager = new MemoryManager(db);
  injector = new ContextInjector(manager);
  sessionWriter = new SessionWriter(memoryDir);

  // GM-1+GM-2: opt-in hybrid (semantic + BM25) retrieval. When
  // config [search] hybrid=true, lazily load the local embedding model
  // (@xenova/transformers — no service, no infra) and inject an embedder into
  // the manager so searchHybrid/recall fuse cosine with BM25. Default false =
  // zero model cost + zero download (plain BM25, unchanged).
  const searchConfig = loadConfig().search;
  if (searchConfig?.hybrid === true) {
    try {
      const { getEmbedder } = require('./memory/embeddings');
      const modelName = searchConfig.embedding_model || 'Xenova/all-MiniLM-L6-v2';
      const embedder = await getEmbedder(modelName);
      // Re-create the manager with the embedder wired in.
      manager = new MemoryManager(db, { embedder });
      injector = new ContextInjector(manager);
    } catch (err) {
      console.error('[pi-memory] hybrid search enabled but embedder failed to load; falling back to BM25:', err);
    }
  }

  // ---- Durable persistence: debounced flush after every mutation ----
  // sql.js is an in-memory DB; without per-mutation flushing, every write
  // since the last clean session_shutdown is lost on a crash/SIGKILL. The
  // flusher debounces rapid mutations into one atomic temp+fsync+rename
  // write, and session_shutdown does a final immediate flush.
  const getDb = () => db;
  const flusher = createDebouncedFlush(() => {
    if (readOnly) return; // GM-13: second writer must not clobber the holder
    const current = getDb();
    if (current) persistDatabase(() => Buffer.from(current.export()), dbPath);
  });
  manager.onMutation = () => {
    if (!readOnly) flusher.schedule();
  };

  // ---- Register tools ----
  // P1-3: read-only sessions must not pretend writes succeeded.
  registerWriteTool(pi, manager, readOnly);
  registerSearchTool(pi, manager);
  registerRecallTool(pi, manager);
  registerForgetTool(pi, manager);
  registerStatusTool(pi, manager);

  // ---- Register commands ----
  registerMemoryStatusCommand(pi, manager);
  registerMemoryConsolidateCommand(pi, manager, readOnly);
  registerMemoryExportCommand(pi, manager);

  // ---- Hooks ----
  let injectedInThisSession = false;

  pi.on('before_agent_start', async (event: any, ctx: any) => {
    if (injectedInThisSession || !injector) return event;
    // C4-3: buildContext can throw (DB read / schema drift); set the
    // injected flag only on success so a failure doesn't permanently disable
    // injection for the session — retry next before_agent_start.
    const project = hashCwd(ctx.cwd);
    let context: string | null = null;
    try {
      context = injector ? injector.buildContext(project) : null;
      if (context) injectedInThisSession = true;
    } catch (err) {
      console.error('[pi-memory] L1 context injection failed:', err);
    }

    if (context) {
      return {
        systemPrompt: (event.systemPrompt || '') + '\n\n' + context,
      };
    }
    return event;
  });

  pi.on('agent_end', async (event: any, ctx: any) => {
    if (!sessionWriter || !manager) return;

    // Belt-and-suspenders: flush any pending mutations so a crash after
    // agent_end (but before session_shutdown) still persists this turn's
    // writes. Debounced — coalesces with mutation-triggered flushes.
    // GM-13: skipped when read-only (second writer).
    if (!readOnly) flusher.schedule();

    const project = hashCwd(ctx.cwd);

    // ---- Auto-consolidate: lightweight decay if interval exceeded ----
    // C4-2: GM-13 read-only sessions must NOT mutate the in-memory DB
    // (decays would leak into the stale L1 regen); skip the whole block.
    if (!readOnly) {
      const config = loadConfig();
      if (config.consolidation?.auto_consolidate_on_end !== false) {
        try {
          const rows = manager.execSql(
            'SELECT last_processed_at FROM consolidation_cursor WHERE project = ?', [project]
          );
          const lastCons = (rows?.[0]?.values?.[0]?.[0] as number) || 0;
          const intervalMs = (config.consolidation?.min_interval_minutes ?? 30) * 60 * 1000;
          if (Date.now() - lastCons > intervalMs) {
            const engine = new ConsolidationEngine(manager);
            engine.runDecay(project, config.consolidation?.decay_days ?? 30, config.consolidation?.archive_days ?? 90);
          }
        } catch (err) {
          console.error('[pi-memory] auto-consolidation failed:', err);
        }
      }
    }

    const sessionId = ctx.sessionManager?.getCurrentSessionId?.() || Date.now().toString();

    const messages = event.messages || [];
    const lastAssistant = [...messages].reverse().find((m: any) => m.role === 'assistant');
    const lastResponse = lastAssistant?.content
      ?.filter((c: any) => c.type === 'text')
      ?.map((c: any) => c.text)
      ?.join('\n')
      ?.slice(0, 500) || '';

    const toolCalls: string[] = [];
    for (const m of messages) {
      if (m.role === 'assistant' && m.content) {
        for (const c of m.content) {
          if (c.type === 'tool_use') toolCalls.push(c.name);
        }
      }
    }

    // C4-4: GM-13 read-only sessions must not write L2 session markdown to
    // the shared memory dir (side-effecting write that contradicts the
    // read-only contract). Only the holder persists session summaries.
    if (!readOnly) {
      sessionWriter.writeSession({
        timestamp: Date.now(),
        project,
        sessionId,
        lastResponse,
        toolCalls,
      });
    }
  });

  pi.on('session_shutdown', async () => {
    // P1-5 (audit): regenL1Index('*') wrote every project's top-20 into one
    // shared MEMORY.md (cross-project contamination) and nothing ever reads
    // that file — removed the dead write. C4-1 read-only guard stays relevant
    // for the final flush below.

    // Final immediate flush: cancel any pending debounced timer and write
    // the DB to disk now (atomic temp + fsync + unique-tmp rename).
    // GM-13: skipped when read-only; instead release the lock (if we held it).
    if (!readOnly) flusher.flushNow();
    if (dbLock) releaseLock(dbLock);

    // Reset injection state
    injectedInThisSession = false;
    if (injector) injector.reset();
  });
}
