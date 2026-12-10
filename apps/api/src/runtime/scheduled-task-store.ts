import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import type { ScheduledTask, ScheduledTaskMode, ScheduledTaskStatus } from '@susuro/contracts';
import { DEFAULT_SCHEDULED_TIMEZONE, computeNextCronRun } from '@susuro/core';

export type { ScheduledTask, ScheduledTaskMode, ScheduledTaskStatus };

export interface ScheduledTaskInput {
  readonly id?: string;
  readonly scopeId: string;
  readonly userId: number;
  readonly title: string;
  readonly dueAt: number;
  readonly expiresAt?: number | null;
  readonly mode?: ScheduledTaskMode;
  readonly prompt?: string | null;
  readonly cronExpr?: string | null;
  readonly timezone?: string;
  readonly maxRuns?: number | null;
}

export interface ScheduledTaskClaim {
  readonly task: ScheduledTask;
  readonly token: string;
}

type ScheduledTaskOutcome = 'sent' | 'failed' | 'skipped' | 'retry';
type Row = Record<string, SQLOutputValue>;

const RECURRING_GRACE_WINDOW_MS = 30 * 60_000;

function taskFromRow(row: Row): ScheduledTask {
  return {
    id: String(row.id),
    scopeId: String(row.scope_id),
    userId: Number(row.user_id),
    title: String(row.title),
    mode: row.mode === 'agent_turn' ? 'agent_turn' : 'reminder',
    prompt: row.prompt === null || row.prompt === undefined ? null : String(row.prompt),
    cronExpr: row.cron_expr === null || row.cron_expr === undefined ? null : String(row.cron_expr),
    timezone: typeof row.timezone === 'string' && row.timezone ? row.timezone : DEFAULT_SCHEDULED_TIMEZONE,
    dueAt: Number(row.due_at),
    expiresAt: row.expires_at === null ? null : Number(row.expires_at),
    status: row.status as ScheduledTaskStatus,
    runCount: typeof row.run_count === 'number' ? Number(row.run_count) : 0,
    maxRuns: row.max_runs === null || row.max_runs === undefined ? null : Number(row.max_runs),
    lastRunAt: row.last_run_at === null || row.last_run_at === undefined ? null : Number(row.last_run_at),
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
          mode TEXT NOT NULL DEFAULT 'reminder',
          prompt TEXT,
          cron_expr TEXT,
          timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
          status TEXT NOT NULL CHECK(status IN ('pending','running','sent','cancelled','expired','failed')),
          due_at INTEGER NOT NULL,
          due_ready_at INTEGER NOT NULL,
          expires_at INTEGER,
          run_count INTEGER NOT NULL DEFAULT 0,
          max_runs INTEGER,
          last_run_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          claim_token TEXT,
          result TEXT
        );
        CREATE INDEX IF NOT EXISTS reminders_due ON reminders(status, due_ready_at);
      `);
      if (hasReminders) {
        this.ensureReminderColumns();
      }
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

  private ensureReminderColumns(): void {
    const existing = new Set(
      (this.db.prepare("PRAGMA table_info('reminders')").all() as Array<{ name?: unknown }>)
        .map(col => String(col.name ?? '')),
    );
    const additions: Array<[string, string]> = [
      ['mode', "ALTER TABLE reminders ADD COLUMN mode TEXT NOT NULL DEFAULT 'reminder'"],
      ['prompt', 'ALTER TABLE reminders ADD COLUMN prompt TEXT'],
      ['cron_expr', 'ALTER TABLE reminders ADD COLUMN cron_expr TEXT'],
      ['timezone', "ALTER TABLE reminders ADD COLUMN timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai'"],
      ['run_count', 'ALTER TABLE reminders ADD COLUMN run_count INTEGER NOT NULL DEFAULT 0'],
      ['max_runs', 'ALTER TABLE reminders ADD COLUMN max_runs INTEGER'],
      ['last_run_at', 'ALTER TABLE reminders ADD COLUMN last_run_at INTEGER'],
    ];
    for (const [col, sql] of additions) {
      if (!existing.has(col)) this.db.exec(sql);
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

  countActive(scopeId: string, userId: number): { readonly total: number; readonly recurring: number } {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS total,
             COALESCE(SUM(CASE WHEN cron_expr IS NOT NULL THEN 1 ELSE 0 END), 0) AS recurring
      FROM reminders
      WHERE scope_id = ? AND user_id = ? AND status IN ('pending', 'running')
    `).get(scopeId, userId) as { total?: unknown; recurring?: unknown } | undefined;
    return {
      total: Number(row?.total ?? 0),
      recurring: Number(row?.recurring ?? 0),
    };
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
    const mode: ScheduledTaskMode = input.mode === 'agent_turn' ? 'agent_turn' : 'reminder';
    const prompt = mode === 'agent_turn' ? (input.prompt?.trim() || input.title) : null;
    const cronExpr = input.cronExpr?.trim() || null;
    const timezone = input.timezone?.trim() || DEFAULT_SCHEDULED_TIMEZONE;
    const maxRuns = cronExpr && input.maxRuns != null ? input.maxRuns : null;
    const row = input.id === undefined
      ? this.db.prepare(`
          INSERT INTO reminders (
            id, scope_id, user_id, title, mode, prompt, cron_expr, timezone,
            status, due_at, due_ready_at, expires_at, max_runs, created_at, updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?) RETURNING *
        `).get(
          randomUUID(), input.scopeId, input.userId, input.title, mode, prompt, cronExpr, timezone,
          input.dueAt, input.dueAt, input.expiresAt ?? null, maxRuns, now, now,
        )
      : this.db.prepare(`
          UPDATE reminders
          SET title = ?, mode = ?, prompt = ?, cron_expr = ?, timezone = ?,
              due_at = ?, due_ready_at = ?, expires_at = ?, max_runs = ?, updated_at = ?, result = NULL
          WHERE id = ? AND scope_id = ? AND user_id = ? AND status = 'pending' AND claim_token IS NULL RETURNING *
        `).get(
          input.title, mode, prompt, cronExpr, timezone,
          input.dueAt, input.dueAt, input.expiresAt ?? null, maxRuns, now,
          input.id, input.scopeId, input.userId,
        );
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

  remove(id: string): boolean {
    const res = this.db.prepare(`
      DELETE FROM reminders
      WHERE id = ? AND status IN ('sent', 'cancelled', 'expired', 'failed')
    `).run(id);
    return Number(res.changes) > 0;
  }

  getReady(now = Date.now()): ScheduledTask[] {
    const missedRecurring = this.db.prepare(`
      SELECT * FROM reminders
      WHERE status = 'pending' AND cron_expr IS NOT NULL AND expires_at IS NOT NULL AND expires_at <= ?
    `).all(now).map(taskFromRow);
    for (const task of missedRecurring) {
      const nextDueAt = task.cronExpr ? computeNextCronRun(task.cronExpr, task.timezone, now) : null;
      if (nextDueAt !== null) {
        this.db.prepare(`
          UPDATE reminders
          SET due_at = ?, due_ready_at = ?, expires_at = ?, updated_at = ?, result = '错过执行窗口，已顺延至下次执行'
          WHERE id = ? AND status = 'pending' AND claim_token IS NULL
        `).run(nextDueAt, nextDueAt, nextDueAt + RECURRING_GRACE_WINDOW_MS, now, task.id);
      } else {
        this.db.prepare(`
          UPDATE reminders SET status = 'expired', updated_at = ?
          WHERE id = ? AND status = 'pending' AND claim_token IS NULL
        `).run(now, task.id);
      }
    }

    this.db.prepare(`
      UPDATE reminders SET status = 'expired', updated_at = ?
      WHERE status = 'pending' AND cron_expr IS NULL AND expires_at <= ?
    `).run(now, now);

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
    if (outcome === 'retry') {
      this.db.prepare(`
        UPDATE reminders SET status = 'pending', due_ready_at = ?, updated_at = ?, claim_token = NULL, result = ?
        WHERE id = ? AND claim_token = ? AND status = 'running'
      `).run(now + 60_000, now, result ?? null, claim.task.id, claim.token);
      return;
    }

    const terminalStatus = outcome === 'skipped' ? 'cancelled' : outcome;
    const nextRunCount = claim.task.runCount + 1;
    const reachedMaxRuns = claim.task.maxRuns !== null && nextRunCount >= claim.task.maxRuns;
    const nextDueAt = claim.task.cronExpr && !reachedMaxRuns
      ? computeNextCronRun(claim.task.cronExpr, claim.task.timezone, Math.max(now, claim.task.dueAt))
      : null;

    if (nextDueAt !== null) {
      this.db.prepare(`
        UPDATE reminders
        SET status = 'pending', due_at = ?, due_ready_at = ?, expires_at = ?,
            run_count = ?, last_run_at = ?, updated_at = ?, claim_token = NULL, result = ?
        WHERE id = ? AND claim_token = ? AND status = 'running'
      `).run(
        nextDueAt,
        nextDueAt,
        nextDueAt + RECURRING_GRACE_WINDOW_MS,
        nextRunCount,
        now,
        now,
        result ?? outcome,
        claim.task.id,
        claim.token,
      );
      return;
    }

    this.db.prepare(`
      UPDATE reminders
      SET status = ?, due_ready_at = ?, run_count = ?, last_run_at = ?, updated_at = ?, claim_token = NULL, result = ?
      WHERE id = ? AND claim_token = ? AND status = 'running'
    `).run(terminalStatus, now, nextRunCount, now, now, result ?? null, claim.task.id, claim.token);
  }

  recoverInterrupted(now = Date.now()): void {
    const runningRecurring = this.db.prepare(`
      SELECT * FROM reminders WHERE status = 'running' AND cron_expr IS NOT NULL
    `).all().map(taskFromRow);
    for (const task of runningRecurring) {
      const nextDueAt = task.cronExpr ? computeNextCronRun(task.cronExpr, task.timezone, Math.max(now, task.dueAt)) : null;
      if (nextDueAt !== null) {
        this.db.prepare(`
          UPDATE reminders
          SET status = 'pending', due_at = ?, due_ready_at = ?, expires_at = ?,
              claim_token = NULL, updated_at = ?, result = '执行过程中服务重启，本次结果未知，已顺延至下次执行'
          WHERE id = ? AND status = 'running'
        `).run(nextDueAt, nextDueAt, nextDueAt + RECURRING_GRACE_WINDOW_MS, now, task.id);
      }
    }

    this.db.prepare(`
      UPDATE reminders SET status = 'failed', claim_token = NULL, updated_at = ?, result = '执行过程中服务重启，发送结果未知'
      WHERE status = 'running'
    `).run(now);
  }
}
