import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { AgentSessionKind, AgentSessionVirtualMode } from '@susuro/contracts';

export interface StoredAgentSession {
  readonly sessionId: string;
  readonly scopeId: string;
  readonly kind: AgentSessionKind;
  readonly virtualMode: AgentSessionVirtualMode;
  readonly title?: string;
  readonly cwd?: string;
  readonly role?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly mode?: string;
  readonly parentSessionId?: string;
  readonly forkCursorId?: string;
  readonly createdAt: number;
  readonly lastActiveAt: number;
  readonly turnCount: number;
}

export interface UpsertAgentSessionInput {
  readonly sessionId: string;
  readonly scopeId: string;
  readonly kind: AgentSessionKind;
  readonly virtualMode: AgentSessionVirtualMode;
  readonly title?: string;
  readonly cwd?: string;
  readonly role?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly mode?: string;
  readonly parentSessionId?: string;
  readonly forkCursorId?: string;
  readonly createdAt?: number;
  readonly lastActiveAt?: number;
  readonly turnCount?: number;
}

interface RawRow {
  session_id: string;
  scope_id: string;
  kind: string;
  virtual_mode: string;
  title: string | null;
  cwd: string | null;
  role: string | null;
  model: string | null;
  reasoning_effort: string | null;
  mode: string | null;
  parent_session_id: string | null;
  fork_cursor_id: string | null;
  created_at: number;
  last_active_at: number;
  turn_count: number;
}

function normalizeKind(raw: string): AgentSessionKind {
  switch (raw) {
    case 'primary':
    case 'admin_isolated':
    case 'ephemeral':
    case 'scheduled':
    case 'console_direct':
    case 'console_shadow':
    case 'replay_fork':
      return raw;
    default:
      return 'ephemeral';
  }
}

function normalizeVirtualMode(raw: string): AgentSessionVirtualMode {
  switch (raw) {
    case 'live':
    case 'virtual':
    case 'replay_readonly':
      return raw;
    default:
      return 'live';
  }
}

function rowToRecord(row: RawRow): StoredAgentSession {
  return {
    sessionId: row.session_id,
    scopeId: row.scope_id,
    kind: normalizeKind(row.kind),
    virtualMode: normalizeVirtualMode(row.virtual_mode),
    ...(row.title ? { title: row.title } : {}),
    ...(row.cwd ? { cwd: row.cwd } : {}),
    ...(row.role ? { role: row.role } : {}),
    ...(row.model ? { model: row.model } : {}),
    ...(row.reasoning_effort ? { reasoningEffort: row.reasoning_effort } : {}),
    ...(row.mode ? { mode: row.mode } : {}),
    ...(row.parent_session_id ? { parentSessionId: row.parent_session_id } : {}),
    ...(row.fork_cursor_id ? { forkCursorId: row.fork_cursor_id } : {}),
    createdAt: Number(row.created_at),
    lastActiveAt: Number(row.last_active_at),
    turnCount: Number(row.turn_count),
  };
}

/**
 * Lightweight SQLite index mapping ACP sessionIds to Susuro conversation scopes,
 * virtual sink modes, and fork lineage. Conversation contents remain in ACP/Codex.
 */
export class AgentSessionStore {
  private readonly db: DatabaseSync;
  private readonly upsertStmt: StatementSync;
  private readonly getStmt: StatementSync;
  private readonly touchTurnStmt: StatementSync;
  private readonly updateConfigStmt: StatementSync;
  private readonly deleteStmt: StatementSync;

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 3000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS agent_sessions (
          session_id TEXT PRIMARY KEY,
          scope_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          virtual_mode TEXT NOT NULL,
          title TEXT,
          cwd TEXT,
          role TEXT,
          model TEXT,
          reasoning_effort TEXT,
          mode TEXT,
          parent_session_id TEXT,
          fork_cursor_id TEXT,
          created_at INTEGER NOT NULL,
          last_active_at INTEGER NOT NULL,
          turn_count INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS agent_sessions_scope_active ON agent_sessions(scope_id, last_active_at DESC);
        CREATE INDEX IF NOT EXISTS agent_sessions_active ON agent_sessions(last_active_at DESC);
      `);
      this.upsertStmt = this.db.prepare(`
        INSERT INTO agent_sessions (
          session_id, scope_id, kind, virtual_mode, title, cwd, role, model,
          reasoning_effort, mode, parent_session_id, fork_cursor_id,
          created_at, last_active_at, turn_count
        ) VALUES (
          @session_id, @scope_id, @kind, @virtual_mode, @title, @cwd, @role, @model,
          @reasoning_effort, @mode, @parent_session_id, @fork_cursor_id,
          @created_at, @last_active_at, @turn_count
        )
        ON CONFLICT(session_id) DO UPDATE SET
          scope_id = excluded.scope_id,
          kind = excluded.kind,
          virtual_mode = excluded.virtual_mode,
          title = COALESCE(excluded.title, agent_sessions.title),
          cwd = COALESCE(excluded.cwd, agent_sessions.cwd),
          role = COALESCE(excluded.role, agent_sessions.role),
          model = COALESCE(excluded.model, agent_sessions.model),
          reasoning_effort = COALESCE(excluded.reasoning_effort, agent_sessions.reasoning_effort),
          mode = COALESCE(excluded.mode, agent_sessions.mode),
          parent_session_id = COALESCE(excluded.parent_session_id, agent_sessions.parent_session_id),
          fork_cursor_id = COALESCE(excluded.fork_cursor_id, agent_sessions.fork_cursor_id),
          last_active_at = MAX(agent_sessions.last_active_at, excluded.last_active_at),
          turn_count = MAX(agent_sessions.turn_count, excluded.turn_count)
      `);
      this.getStmt = this.db.prepare('SELECT * FROM agent_sessions WHERE session_id = ?');
      this.touchTurnStmt = this.db.prepare(`
        UPDATE agent_sessions
        SET last_active_at = MAX(last_active_at, ?), turn_count = turn_count + 1
        WHERE session_id = ?
      `);
      this.updateConfigStmt = this.db.prepare(`
        UPDATE agent_sessions
        SET model = COALESCE(?, model),
            reasoning_effort = COALESCE(?, reasoning_effort),
            mode = COALESCE(?, mode),
            last_active_at = MAX(last_active_at, ?)
        WHERE session_id = ?
      `);
      this.deleteStmt = this.db.prepare('DELETE FROM agent_sessions WHERE session_id = ?');
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  upsert(input: UpsertAgentSessionInput): StoredAgentSession {
    const now = Date.now();
    const createdAt = input.createdAt ?? now;
    const lastActiveAt = input.lastActiveAt ?? createdAt;
    this.upsertStmt.run({
      session_id: input.sessionId,
      scope_id: input.scopeId,
      kind: input.kind,
      virtual_mode: input.virtualMode,
      title: input.title ?? null,
      cwd: input.cwd ?? null,
      role: input.role ?? null,
      model: input.model ?? null,
      reasoning_effort: input.reasoningEffort ?? null,
      mode: input.mode ?? null,
      parent_session_id: input.parentSessionId ?? null,
      fork_cursor_id: input.forkCursorId ?? null,
      created_at: createdAt,
      last_active_at: lastActiveAt,
      turn_count: input.turnCount ?? 0,
    });
    return this.get(input.sessionId)!;
  }

  touchTurn(sessionId: string, ts = Date.now()): void {
    this.touchTurnStmt.run(ts, sessionId);
  }

  updateConfig(
    sessionId: string,
    patch: { readonly model?: string; readonly reasoningEffort?: string; readonly mode?: string },
    ts = Date.now(),
  ): StoredAgentSession | undefined {
    this.updateConfigStmt.run(
      patch.model ?? null,
      patch.reasoningEffort ?? null,
      patch.mode ?? null,
      ts,
      sessionId,
    );
    return this.get(sessionId);
  }

  get(sessionId: string): StoredAgentSession | undefined {
    const row = this.getStmt.get(sessionId) as RawRow | undefined;
    return row ? rowToRecord(row) : undefined;
  }

  delete(sessionId: string): void {
    this.deleteStmt.run(sessionId);
  }

  list(options?: {
    readonly scopeId?: string;
    readonly kind?: AgentSessionKind;
    readonly limit?: number;
  }): StoredAgentSession[] {
    const requestedLimit = options?.limit ?? 60;
    const limit = Math.max(1, Math.min(500, Math.trunc(Number.isFinite(requestedLimit) ? requestedLimit : 60)));
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (options?.scopeId) {
      conditions.push('scope_id = ?');
      params.push(options.scopeId);
    }
    if (options?.kind) {
      conditions.push('kind = ?');
      params.push(options.kind);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit);
    const stmt = this.db.prepare(
      `SELECT * FROM agent_sessions ${where} ORDER BY last_active_at DESC LIMIT ?`,
    );
    const rows = stmt.all(...params) as unknown as RawRow[];
    return rows.map(rowToRecord);
  }

  listScopes(limit = 100): string[] {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = this.db.prepare(`
      SELECT scope_id
      FROM agent_sessions
      GROUP BY scope_id
      ORDER BY MAX(last_active_at) DESC
      LIMIT ?
    `).all(safeLimit) as Array<{ scope_id: string }>;
    return rows.map(row => row.scope_id);
  }

  prune(maxRows = 5000): number {
    const safeMax = Math.max(100, Math.trunc(maxRows));
    const countRow = this.db.prepare('SELECT COUNT(*) AS count FROM agent_sessions').get() as { count: number } | undefined;
    const total = Number(countRow?.count ?? 0);
    if (total <= safeMax) return 0;
    const result = this.db.prepare(`
      DELETE FROM agent_sessions
      WHERE session_id NOT IN (
        SELECT session_id FROM agent_sessions ORDER BY last_active_at DESC LIMIT ?
      )
    `).run(safeMax);
    return Number(result.changes ?? 0);
  }

  close(): void {
    this.db.close();
  }
}
