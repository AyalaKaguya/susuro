import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';

export type ScheduledTaskStatus = 'pending' | 'running' | 'sent' | 'cancelled' | 'expired' | 'failed';

export interface ScheduledTask {
  readonly id: string;
  readonly scopeId: string;
  readonly userId: number;
  readonly title: string;
  readonly dueAt: number;
  readonly expiresAt: number | null;
  readonly status: ScheduledTaskStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly result: string | null;
}

export interface ScheduledTaskInput {
  readonly id?: string;
  readonly scopeId: string;
  readonly userId: number;
  readonly title: string;
  readonly dueAt: number;
  readonly expiresAt?: number | null;
}

export interface ScheduledTaskClaim {
  readonly task: ScheduledTask;
  readonly token: string;
}

type ScheduledTaskOutcome = 'sent' | 'failed' | 'skipped' | 'retry';
type Row = Record<string, SQLOutputValue>;

function taskFromRow(row: Row): ScheduledTask {
  return {
    id: String(row.id),
    scopeId: String(row.scope_id),
    userId: Number(row.user_id),
    title: String(row.title),
    dueAt: Number(row.due_at),
    expiresAt: row.expires_at === null ? null : Number(row.expires_at),
    status: row.status as ScheduledTaskStatus,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    result: row.result === null ? null : String(row.result),
  };
}

export class ScheduledTaskStore {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    try {
      this.db.exec('PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      this.db.exec('BEGIN IMMEDIATE');
      const hasReminders = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'reminders'").get());
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS reminders (
          id TEXT PRIMARY KEY,
          scope_id TEXT NOT NULL,
          user_id INTEGER NOT NULL,
          title TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('pending','running','sent','cancelled','expired','failed')),
          due_at INTEGER NOT NULL,
          due_ready_at INTEGER NOT NULL,
          expires_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          claim_token TEXT,
          result TEXT
        );
        CREATE INDEX IF NOT EXISTS reminders_due ON reminders(status, due_ready_at);
      `);
      const hasLegacy = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'scheduled_tasks'").get());
      if (!hasReminders && hasLegacy) {
        // Preserve only reminders originally created directly by a user; old discovery data remains untouched.
        this.db.exec(`
          INSERT INTO reminders (id, scope_id, user_id, title, status, due_at, due_ready_at, expires_at,
            created_at, updated_at, claim_token, result)
          SELECT id, scope_id, user_id, title, status, due_at, COALESCE(due_ready_at, due_at), expires_at,
            created_at, updated_at, claim_token, result FROM scheduled_tasks
          WHERE source_key IS NULL AND evidence IS NULL AND due_at IS NOT NULL
            AND status IN ('pending','running','sent','cancelled','expired','failed');
        `);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction was not started */ }
      this.db.close();
      throw error;
    }
  }

  close(): void { this.db.close(); }

  get(id: string): ScheduledTask | null {
    const row = this.db.prepare('SELECT * FROM reminders WHERE id = ?').get(id);
    return row ? taskFromRow(row) : null;
  }

  list(scopeId?: string, userId?: number, limit = 200): ScheduledTask[] {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    return this.db.prepare(`
      SELECT * FROM reminders WHERE (? IS NULL OR scope_id = ?) AND (? IS NULL OR user_id = ?)
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(scopeId ?? null, scopeId ?? null, userId ?? null, userId ?? null, safeLimit).map(taskFromRow);
  }

  pruneTerminal(now = Date.now(), retentionMs = 30 * 24 * 60 * 60_000): number {
    const res = this.db.prepare(`
      DELETE FROM reminders
      WHERE status IN ('sent', 'cancelled', 'expired', 'failed') AND updated_at < ?
    `).run(now - retentionMs);
    return Number(res.changes);
  }

  schedule(input: ScheduledTaskInput, now = Date.now()): ScheduledTask | null {
    if (!Number.isSafeInteger(input.dueAt) || input.dueAt <= now
      || (input.expiresAt != null && (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= input.dueAt))) return null;
    const row = input.id === undefined
      ? this.db.prepare(`
          INSERT INTO reminders (id, scope_id, user_id, title, status, due_at, due_ready_at, expires_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?) RETURNING *
        `).get(randomUUID(), input.scopeId, input.userId, input.title, input.dueAt, input.dueAt, input.expiresAt ?? null, now, now)
      : this.db.prepare(`
          UPDATE reminders SET title = ?, due_at = ?, due_ready_at = ?, expires_at = ?, updated_at = ?, result = NULL
          WHERE id = ? AND scope_id = ? AND user_id = ? AND status = 'pending' AND claim_token IS NULL RETURNING *
        `).get(input.title, input.dueAt, input.dueAt, input.expiresAt ?? null, now, input.id, input.scopeId, input.userId);
    return row ? taskFromRow(row) : null;
  }

  cancel(id: string, scopeId?: string, userId?: number, now = Date.now()): ScheduledTask | null {
    const row = this.db.prepare(`
      UPDATE reminders SET status = 'cancelled', updated_at = ?, claim_token = NULL
      WHERE id = ? AND status IN ('pending','running')
        AND (? IS NULL OR scope_id = ?) AND (? IS NULL OR user_id = ?) RETURNING *
    `).get(now, id, scopeId ?? null, scopeId ?? null, userId ?? null, userId ?? null);
    return row ? taskFromRow(row) : null;
  }

  getReady(now = Date.now()): ScheduledTask[] {
    this.db.prepare("UPDATE reminders SET status = 'expired', updated_at = ? WHERE status = 'pending' AND expires_at <= ?").run(now, now);
    return this.db.prepare(`
      SELECT * FROM reminders WHERE claim_token IS NULL AND status = 'pending' AND due_ready_at <= ?
      ORDER BY due_ready_at, id
    `).all(now).map(taskFromRow);
  }

  claim(id: string, now = Date.now()): ScheduledTaskClaim | null {
    const token = randomUUID();
    const row = this.db.prepare(`
      UPDATE reminders SET claim_token = ?, status = 'running', updated_at = ?
      WHERE id = ? AND status = 'pending' AND claim_token IS NULL AND due_ready_at <= ?
        AND (expires_at IS NULL OR expires_at > ?) RETURNING *
    `).get(token, now, id, now, now);
    return row ? { token, task: taskFromRow(row) } : null;
  }

  isClaimActive(claim: ScheduledTaskClaim, now = Date.now()): boolean {
    return this.db.prepare(`
      SELECT 1 FROM reminders WHERE id = ? AND claim_token = ? AND status = 'running'
        AND (expires_at IS NULL OR expires_at > ?)
    `).get(claim.task.id, claim.token, now) !== undefined;
  }

  finish(claim: ScheduledTaskClaim, outcome: ScheduledTaskOutcome, now = Date.now(), result?: string): void {
    const status = outcome === 'retry' ? 'pending' : outcome === 'skipped' ? 'cancelled' : outcome;
    this.db.prepare(`
      UPDATE reminders SET status = ?, due_ready_at = ?, updated_at = ?, claim_token = NULL, result = ?
      WHERE id = ? AND claim_token = ? AND status = 'running'
    `).run(status, outcome === 'retry' ? now + 60_000 : now, now, result ?? null, claim.task.id, claim.token);
  }

  recoverInterrupted(now = Date.now()): void {
    this.db.prepare(`
      UPDATE reminders SET status = 'failed', claim_token = NULL, updated_at = ?, result = '执行过程中服务重启，发送结果未知'
      WHERE status = 'running'
    `).run(now);
  }
}
