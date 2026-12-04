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
