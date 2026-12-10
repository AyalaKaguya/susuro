import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ScheduledTaskStore } from './scheduled-task-store.js';

test('user reminders can be updated, cancelled, claimed once and completed', () => {
  const store = new ScheduledTaskStore(':memory:');
  const owner = { scopeId: '100000001', userId: 20001 };
  try {
    const task = store.schedule({ ...owner, title: '开会', dueAt: 5000, expiresAt: 6000 }, 1000)!;
    assert.equal(store.schedule({ ...owner, userId: 20002, id: task.id, title: '修改', dueAt: 4000 }, 1100), null);
    assert.equal(store.cancel(task.id, owner.scopeId, 20002, 1200), null);
    assert.equal(store.schedule({ ...owner, id: task.id, title: '开会提醒', dueAt: 4500, expiresAt: 6000 }, 1300)?.title, '开会提醒');
    assert.deepEqual(store.getReady(4499), []);
    const claim = store.claim(task.id, 4500)!;
    assert.equal(store.claim(task.id, 4500), null);
    assert.equal(store.isClaimActive(claim, 4500), true);
    store.finish(claim, 'sent', 4600);
    assert.equal(store.get(task.id)?.status, 'sent');
    assert.deepEqual(store.getReady(4700), []);
    const other = store.schedule({ ...owner, title: '另一条', dueAt: 7000 }, 6000)!;
    assert.equal(store.cancel(other.id, owner.scopeId, owner.userId, 6100)?.status, 'cancelled');
    assert.deepEqual(store.getReady(7100), []);
  } finally { store.close(); }
});

test('existing user reminders survive migration while memory-derived tasks remain inactive', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'susuro-reminders-'));
  const file = path.join(dir, 'tasks.sqlite');
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE scheduled_tasks (
      id TEXT PRIMARY KEY, scope_id TEXT, user_id INTEGER, title TEXT, status TEXT,
      source_key TEXT, evidence TEXT, due_at INTEGER, due_ready_at INTEGER, expires_at INTEGER,
      created_at INTEGER, updated_at INTEGER, claim_token TEXT, result TEXT
    );
    INSERT INTO scheduled_tasks VALUES ('manual', '100000001', 20001, '用户提醒', 'pending', NULL, NULL, 5000, 5000, 9000, 1000, 1000, NULL, NULL);
    INSERT INTO scheduled_tasks VALUES ('discovered', '100000001', 20001, '记忆候选', 'pending', 'subject', '证据', 5000, 5000, 9000, 1000, 1000, NULL, NULL);
  `);
  legacy.close();
  try {
    let store = new ScheduledTaskStore(file);
    assert.deepEqual(store.list().map(task => task.id), ['manual']);
    assert.deepEqual(store.getReady(5000).map(task => task.id), ['manual']);
    const claim = store.claim('manual', 5000)!;
    store.finish(claim, 'sent', 5100);
    store.close();
    store = new ScheduledTaskStore(file);
    assert.equal(store.get('manual')?.status, 'sent');
    assert.equal(store.get('discovered'), null);
    store.close();
    const preserved = new DatabaseSync(file, { readOnly: true });
    assert.equal(preserved.prepare('SELECT COUNT(*) AS count FROM scheduled_tasks').get()?.count, 2);
    preserved.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('store migrates existing reminders schema, advances recurring cron tasks with maxRuns, recovers interrupted runs, and deletes terminal rows', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'susuro-reminders-v2-'));
  const file = path.join(dir, 'tasks.sqlite');
  const v1 = new DatabaseSync(file);
  v1.exec(`
    CREATE TABLE reminders (
      id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, user_id INTEGER NOT NULL, title TEXT NOT NULL,
      status TEXT NOT NULL, due_at INTEGER NOT NULL, due_ready_at INTEGER NOT NULL, expires_at INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, claim_token TEXT, result TEXT
    );
    INSERT INTO reminders VALUES ('old-1', '100000001', 20001, '旧提醒', 'pending', 5000, 5000, 9000, 1000, 1000, NULL, NULL);
  `);
  v1.close();

  const store = new ScheduledTaskStore(file);
  try {
    const oldTask = store.get('old-1')!;
    assert.equal(oldTask.mode, 'reminder');
    assert.equal(oldTask.cronExpr, null);
    assert.equal(oldTask.timezone, 'Asia/Shanghai');
    assert.equal(oldTask.runCount, 0);

    // Schedule recurring agent_turn in private scope
    const firstDue = Date.parse('2026-06-01T01:00:00Z'); // 09:00 Asia/Shanghai
    const recurring = store.schedule({
      scopeId: 'private:20001',
      userId: 20001,
      title: '每日汇总',
      mode: 'agent_turn',
      prompt: '汇报最新进展',
      cronExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      dueAt: firstDue,
      expiresAt: firstDue + 30 * 60_000,
      maxRuns: 2,
    }, firstDue - 60_000)!;
    assert.equal(recurring.mode, 'agent_turn');
    assert.equal(recurring.prompt, '汇报最新进展');
    assert.equal(recurring.maxRuns, 2);

    const active = store.countActive('private:20001', 20001);
    assert.deepEqual(active, { total: 1, recurring: 1 });

    // 1st execution finishes -> advances to next day, runCount becomes 1
    const claim1 = store.claim(recurring.id, firstDue)!;
    store.finish(claim1, 'sent', firstDue + 1000, 'sent');
    const after1 = store.get(recurring.id)!;
    assert.equal(after1.status, 'pending');
    assert.equal(after1.runCount, 1);
    assert.equal(after1.dueAt, Date.parse('2026-06-02T01:00:00Z'));

    // Service restart interrupts 2nd run -> recovers to pending and reschedules
    const claim2 = store.claim(recurring.id, after1.dueAt)!;
    assert.equal(store.get(claim2.task.id)?.status, 'running');
    store.recoverInterrupted(after1.dueAt + 500);
    const recovered = store.get(recurring.id)!;
    assert.equal(recovered.status, 'pending');
    assert.equal(recovered.dueAt, Date.parse('2026-06-03T01:00:00Z'));

    // Offline window missed -> getReady advances instead of expiring recurring task
    const readyAfterMiss = store.getReady(recovered.dueAt + 60 * 60_000);
    assert.equal(readyAfterMiss.some(item => item.id === recurring.id), false);
    const deferred = store.get(recurring.id)!;
    assert.equal(deferred.status, 'pending');
    assert.ok(deferred.dueAt > recovered.dueAt);

    // Final run (runCount -> 2 == maxRuns) marks terminal 'sent'
    const claimFinal = store.claim(recurring.id, deferred.dueAt)!;
    store.finish(claimFinal, 'sent', deferred.dueAt + 500, 'sent');
    const finished = store.get(recurring.id)!;
    assert.equal(finished.status, 'sent');
    assert.equal(finished.runCount, 2);

    // Pending tasks cannot be deleted, terminal tasks can ('old-1' expired when overdue getReady ran)
    assert.equal(store.get('old-1')?.status, 'expired');
    const pendingTask = store.schedule({
      scopeId: '100000001',
      userId: 20001,
      title: '仍待执行',
      dueAt: deferred.dueAt + 60_000,
    }, deferred.dueAt)!;
    assert.equal(store.remove(pendingTask.id), false);
    assert.equal(store.remove(recurring.id), true);
    assert.equal(store.get(recurring.id), null);
    assert.equal(store.remove('old-1'), true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
