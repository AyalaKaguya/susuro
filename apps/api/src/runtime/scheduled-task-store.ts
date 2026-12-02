import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';

export type ScheduledTaskStatus = 'candidate' | 'pending' | 'running' | 'sent' | 'cancelled' | 'expired' | 'failed';
export type ScheduledTaskEventKind = 'candidate' | 'due';

export interface ScheduledTask {
  readonly id: string;
  readonly scopeId: string;
  readonly userId: number;
  readonly title: string;
  readonly dueAt: number | null;
  readonly suggestedDueAt: number | null;
  readonly expiresAt: number | null;
  readonly status: ScheduledTaskStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly evidence: string | null;
  readonly result: string | null;
}

export interface ScheduledTaskProposal {
  readonly existingId?: string;
  readonly scopeId: string;
  readonly userId: number;
  readonly title: string;
  readonly evidence: string;
  readonly sourceKey: string;
  readonly dueAt?: number | null;
  readonly expiresAt?: number | null;
}

export interface ScheduledTaskInput {
  readonly id?: string;
  readonly scopeId: string;
  readonly userId: number;
  readonly title: string;
  readonly dueAt: number;
  readonly expiresAt?: number | null;
  readonly claimToken?: string;
}

export interface ScheduledTaskEvent {
  readonly kind: ScheduledTaskEventKind;
  readonly task: ScheduledTask;
}

export interface ScheduledTaskClaim extends ScheduledTaskEvent {
  readonly token: string;
}

export interface ScheduledTaskDiscovery {
  readonly scopeId: string;
  readonly batchId: string;
  readonly payload: string;
}

type ScheduledTaskOutcome = 'sent' | 'failed' | 'skipped' | 'retry';
type Row = Record<string, SQLOutputValue>;

function taskFromRow(row: Row): ScheduledTask {
  return {
    id: String(row.id),
    scopeId: String(row.scope_id),
    userId: Number(row.user_id),
    title: String(row.title),
    dueAt: row.due_at === null ? null : Number(row.due_at),
    suggestedDueAt: row.suggested_due_at === null ? null : Number(row.suggested_due_at),
    expiresAt: row.expires_at === null ? null : Number(row.expires_at),
    status: row.status as ScheduledTaskStatus,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    evidence: row.evidence === null ? null : String(row.evidence),
    result: row.result === null ? null : String(row.result),
  };
}

export class ScheduledTaskStore {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 3000;
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS scheduled_tasks (
          id TEXT PRIMARY KEY,
          scope_id TEXT NOT NULL,
          user_id INTEGER NOT NULL,
          title TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('candidate','pending','running','sent','cancelled','expired','failed')),
          source_key TEXT,
          evidence TEXT,
          due_at INTEGER,
          suggested_due_at INTEGER,
          expires_at INTEGER,
          candidate_expires_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          candidate_pending INTEGER NOT NULL DEFAULT 0,
          candidate_ready_at INTEGER NOT NULL,
          due_ready_at INTEGER,
          claim_token TEXT,
          claim_kind TEXT,
          result TEXT,
          UNIQUE(scope_id, user_id, source_key)
        );
        CREATE INDEX IF NOT EXISTS scheduled_tasks_due ON scheduled_tasks(status, due_ready_at);
        CREATE INDEX IF NOT EXISTS scheduled_tasks_candidates ON scheduled_tasks(candidate_pending, candidate_ready_at);
        CREATE TABLE IF NOT EXISTS scheduled_task_discovery (
          scope_id TEXT NOT NULL,
          batch_id TEXT NOT NULL,
          payload TEXT,
          ready_at INTEGER NOT NULL,
          PRIMARY KEY (scope_id, batch_id)
        );
        CREATE INDEX IF NOT EXISTS scheduled_task_discovery_ready ON scheduled_task_discovery(ready_at)
          WHERE payload IS NOT NULL;
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  get(id: string): ScheduledTask | null {
    const row = this.db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id);
    return row ? taskFromRow(row) : null;
  }

  list(scopeId?: string, userId?: number): ScheduledTask[] {
    return this.db.prepare(`
      SELECT * FROM scheduled_tasks
      WHERE (? IS NULL OR scope_id = ?) AND (? IS NULL OR user_id = ?)
      ORDER BY created_at DESC, id DESC
    `).all(scopeId ?? null, scopeId ?? null, userId ?? null, userId ?? null).map(taskFromRow);
  }

  propose(input: ScheduledTaskProposal, now = Date.now()): ScheduledTask | null {
    if (input.existingId) {
      const row = this.db.prepare(`
        UPDATE scheduled_tasks SET
          evidence = ?, suggested_due_at = COALESCE(?, suggested_due_at),
          candidate_expires_at = COALESCE(?, candidate_expires_at),
          expires_at = CASE WHEN status = 'candidate' THEN COALESCE(?, expires_at) ELSE expires_at END,
          candidate_pending = 1, candidate_ready_at = ?, updated_at = ?,
          claim_kind = NULL, claim_token = NULL
        WHERE id = ? AND scope_id = ? AND user_id = ? AND status IN ('candidate','pending')
          AND (evidence IS NOT ? OR (? IS NOT NULL AND suggested_due_at IS NOT ?)
            OR (? IS NOT NULL AND candidate_expires_at IS NOT ?))
        RETURNING *
      `).get(input.evidence, input.dueAt ?? null, input.expiresAt ?? null, input.expiresAt ?? null, now, now,
        input.existingId, input.scopeId, input.userId, input.evidence,
        input.dueAt ?? null, input.dueAt ?? null, input.expiresAt ?? null, input.expiresAt ?? null);
      return row ? taskFromRow(row) : null;
    }
    const row = this.db.prepare(`
      INSERT INTO scheduled_tasks (
        id, scope_id, user_id, title, source_key, evidence, status,
        due_at, suggested_due_at, expires_at, candidate_expires_at, created_at,
        updated_at, candidate_pending, candidate_ready_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'candidate', ?, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(scope_id, user_id, source_key) DO UPDATE SET
        title = CASE WHEN status = 'candidate' THEN excluded.title ELSE title END,
        evidence = excluded.evidence,
        due_at = CASE WHEN status = 'candidate' THEN COALESCE(excluded.due_at, due_at) ELSE due_at END,
        suggested_due_at = COALESCE(excluded.suggested_due_at, suggested_due_at),
        expires_at = CASE WHEN status = 'candidate' THEN COALESCE(excluded.expires_at, expires_at) ELSE expires_at END,
        candidate_expires_at = COALESCE(excluded.candidate_expires_at, candidate_expires_at),
        updated_at = excluded.updated_at,
        candidate_ready_at = excluded.candidate_ready_at,
        candidate_pending = 1,
        claim_token = NULL,
        claim_kind = NULL
      WHERE status IN ('candidate','pending')
        AND (status = 'candidate' AND title IS NOT excluded.title
          OR evidence IS NOT excluded.evidence
          OR excluded.suggested_due_at IS NOT NULL AND suggested_due_at IS NOT excluded.suggested_due_at
          OR excluded.candidate_expires_at IS NOT NULL AND candidate_expires_at IS NOT excluded.candidate_expires_at)
      RETURNING *
    `).get(
      randomUUID(), input.scopeId, input.userId, input.title, input.sourceKey, input.evidence,
      input.dueAt ?? null, input.dueAt ?? null, input.expiresAt ?? null, input.expiresAt ?? null,
      now, now, now,
    );
    return row ? taskFromRow(row) : null;
  }

  schedule(input: ScheduledTaskInput, now = Date.now()): ScheduledTask | null {
    if (!Number.isSafeInteger(input.dueAt) || input.dueAt <= now
      || (input.expiresAt != null && (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= input.dueAt))) {
      return null;
    }
    const row = input.id === undefined
      ? this.db.prepare(`
          INSERT INTO scheduled_tasks (
            id, scope_id, user_id, title, status, due_at, due_ready_at, expires_at,
            created_at, updated_at, candidate_ready_at
          ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?) RETURNING *
        `).get(randomUUID(), input.scopeId, input.userId, input.title,
          input.dueAt, input.dueAt, input.expiresAt ?? null, now, now, now)
      : this.db.prepare(`
          UPDATE scheduled_tasks SET title = ?, due_at = ?, due_ready_at = ?,
            expires_at = CASE WHEN ? IS NOT NULL THEN ?
              WHEN expires_at > ? THEN expires_at ELSE NULL END,
            status = 'pending', updated_at = ?, candidate_pending = 0, claim_token = NULL,
            claim_kind = NULL, result = NULL
          WHERE id = ? AND scope_id = ? AND user_id = ? AND status IN ('candidate','pending')
            AND (? IS NULL OR claim_kind = 'candidate' AND claim_token = ?)
          RETURNING *
        `).get(input.title, input.dueAt, input.dueAt, input.expiresAt ?? null, input.expiresAt ?? null,
          input.dueAt, now, input.id, input.scopeId, input.userId, input.claimToken ?? null, input.claimToken ?? null);
    return row ? taskFromRow(row) : null;
  }

  cancel(id: string, scopeId?: string, userId?: number, now = Date.now()): ScheduledTask | null {
    const row = this.db.prepare(`
      UPDATE scheduled_tasks SET status = 'cancelled', updated_at = ?, candidate_pending = 0,
        claim_token = NULL, claim_kind = NULL
      WHERE id = ? AND status IN ('candidate','pending')
        AND (? IS NULL OR scope_id = ?) AND (? IS NULL OR user_id = ?)
      RETURNING *
    `).get(now, id, scopeId ?? null, scopeId ?? null, userId ?? null, userId ?? null);
    return row ? taskFromRow(row) : null;
  }

  expire(now = Date.now()): void {
    this.db.prepare(`
      UPDATE scheduled_tasks SET status = 'expired', updated_at = ?, candidate_pending = 0,
        claim_token = NULL, claim_kind = NULL
      WHERE status IN ('candidate','pending') AND expires_at <= ?
    `).run(now, now);
  }

  getReady(now = Date.now()): ScheduledTaskEvent[] {
    this.expire(now);
    const rows = this.db.prepare(`
      SELECT *, 'candidate' AS event_kind FROM scheduled_tasks
      WHERE claim_token IS NULL AND status IN ('candidate','pending')
        AND candidate_pending = 1 AND candidate_ready_at <= ?
        AND (candidate_expires_at IS NULL OR candidate_expires_at > ?)
      UNION ALL
      SELECT *, 'due' AS event_kind FROM scheduled_tasks
      WHERE claim_token IS NULL AND status = 'pending' AND due_ready_at <= ?
      ORDER BY event_kind, due_ready_at, candidate_ready_at, id
    `).all(now, now, now);
    return rows.map(row => ({ kind: row.event_kind as ScheduledTaskEventKind, task: taskFromRow(row) }));
  }

  claim(id: string, kind: ScheduledTaskEventKind, now = Date.now()): ScheduledTaskClaim | null {
    const token = randomUUID();
    const row = kind === 'candidate'
      ? this.db.prepare(`
          UPDATE scheduled_tasks SET claim_token = ?, claim_kind = 'candidate', updated_at = ?
          WHERE id = ? AND status IN ('candidate','pending') AND claim_token IS NULL
            AND candidate_pending = 1 AND candidate_ready_at <= ?
            AND (expires_at IS NULL OR expires_at > ?)
            AND (candidate_expires_at IS NULL OR candidate_expires_at > ?)
          RETURNING *
        `).get(token, now, id, now, now, now)
      : this.db.prepare(`
          UPDATE scheduled_tasks SET claim_token = ?, claim_kind = 'due', status = 'running', updated_at = ?
          WHERE id = ? AND status = 'pending' AND claim_token IS NULL AND due_ready_at <= ?
            AND (expires_at IS NULL OR expires_at > ?)
          RETURNING *
        `).get(token, now, id, now, now);
    return row ? { kind, token, task: taskFromRow(row) } : null;
  }

  isClaimActive(claim: ScheduledTaskClaim, now = Date.now()): boolean {
    return this.db.prepare(`
      SELECT 1 FROM scheduled_tasks WHERE id = ? AND claim_token = ?
        AND (expires_at IS NULL OR expires_at > ?)
        AND (claim_kind != 'candidate' OR candidate_expires_at IS NULL OR candidate_expires_at > ?)
    `).get(claim.task.id, claim.token, now, now) !== undefined;
  }

  finish(claim: ScheduledTaskClaim, outcome: ScheduledTaskOutcome, now = Date.now(), result?: string): void {
    const retryAt = now + 60_000;
    if (claim.kind === 'candidate') {
      this.db.prepare(`
        UPDATE scheduled_tasks SET candidate_pending = ?, candidate_ready_at = ?, updated_at = ?,
          claim_token = NULL, claim_kind = NULL, result = ?
        WHERE id = ? AND claim_token = ? AND claim_kind = 'candidate'
      `).run(outcome === 'retry' ? 1 : 0, outcome === 'retry' ? retryAt : now, now, result ?? null, claim.task.id, claim.token);
      return;
    }
    const status = outcome === 'retry' ? 'pending' : outcome === 'skipped' ? 'cancelled' : outcome;
    this.db.prepare(`
      UPDATE scheduled_tasks SET status = ?, due_ready_at = ?, updated_at = ?,
        claim_token = NULL, claim_kind = NULL, result = ?
      WHERE id = ? AND claim_token = ? AND claim_kind = 'due'
    `).run(status, outcome === 'retry' ? retryAt : now, now, result ?? null, claim.task.id, claim.token);
  }

  recoverInterrupted(now = Date.now()): void {
    this.db.prepare(`
      UPDATE scheduled_tasks SET status = 'failed', claim_token = NULL, claim_kind = NULL,
        updated_at = ?, result = '执行过程中服务重启，发送结果未知'
      WHERE status = 'running'
    `).run(now);
    this.db.exec("UPDATE scheduled_tasks SET claim_token = NULL, claim_kind = NULL WHERE claim_kind = 'candidate'");
  }

  enqueueDiscovery(scopeId: string, batchId: string, payload: string, now = Date.now()): void {
    this.db.prepare(`
      INSERT INTO scheduled_task_discovery (scope_id, batch_id, payload, ready_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(scope_id, batch_id) DO NOTHING
    `).run(scopeId, batchId, payload, now);
  }

  listDiscovery(now = Date.now(), limit = 20): ScheduledTaskDiscovery[] {
    return this.db.prepare(`
      SELECT scope_id, batch_id, payload FROM scheduled_task_discovery
      WHERE payload IS NOT NULL AND ready_at <= ? ORDER BY ready_at, scope_id, batch_id LIMIT ?
    `).all(now, limit).map(row => ({
      scopeId: String(row.scope_id),
      batchId: String(row.batch_id),
      payload: String(row.payload),
    }));
  }

  claimDiscovery(entry: ScheduledTaskDiscovery, now = Date.now()): boolean {
    return this.db.prepare(`
      UPDATE scheduled_task_discovery SET ready_at = ?
      WHERE scope_id = ? AND batch_id = ? AND payload IS NOT NULL AND ready_at <= ?
    `).run(now + 120_000, entry.scopeId, entry.batchId, now).changes > 0;
  }

  finishDiscovery(scopeId: string, batchId: string, success: boolean, now = Date.now()): void {
    this.db.prepare(`
      UPDATE scheduled_task_discovery SET ready_at = ?, payload = CASE WHEN ? THEN NULL ELSE payload END
      WHERE scope_id = ? AND batch_id = ?
    `).run(success ? now : now + 60_000, success ? 1 : 0, scopeId, batchId);
  }
}
