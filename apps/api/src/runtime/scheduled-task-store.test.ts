import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ScheduledTaskStore } from './scheduled-task-store.js';

test('scheduled reminders accept later evidence, run once, and honor cancellation', () => {
  const store = new ScheduledTaskStore(':memory:');
  const owner = { scopeId: '100000001', userId: 20001 };
  const proposal = { ...owner, title: 'Pico 开售提醒', sourceKey: 'pico-launch', evidence: '想抢购' };
  try {
    const initial = store.propose(proposal, 1000)!;
    assert.equal(initial.status, 'candidate');
    assert.equal(store.propose(proposal, 1100), null);
    const first = store.claim(initial.id, 'candidate', 1200)!;
    store.finish(first, 'skipped', 1300);
    assert.deepEqual(store.getReady(1400), []);
    const updated = store.propose({
      ...proposal, existingId: initial.id, sourceKey: 'pico-launch-announced', evidence: '官方确认开售',
      dueAt: 5000, expiresAt: 6000,
    }, 1500)!;
    assert.equal(updated.id, initial.id);
    const decision = store.claim(initial.id, 'candidate', 1600)!;
    const scheduled = store.schedule({ ...owner, id: initial.id, title: proposal.title, dueAt: 5000, claimToken: decision.token }, 1700);
    assert.equal(scheduled?.status, 'pending');
    assert.equal(store.cancel(initial.id, owner.scopeId, owner.userId + 1), null);
    assert.deepEqual(store.getReady(4999), []);
    const due = store.claim(initial.id, 'due', 5000)!;
    assert.equal(due.task.status, 'running');
    assert.equal(store.claim(initial.id, 'due', 5000), null);
    store.finish(due, 'sent', 5100);
    assert.equal(store.get(initial.id)?.status, 'sent');
    assert.deepEqual(store.getReady(5200), []);

    const second = store.propose({ ...proposal, sourceKey: 'pico-second-launch' }, 6000)!;
    assert.equal(store.cancel(second.id, owner.scopeId, owner.userId, 6100)?.status, 'cancelled');
    assert.equal(store.propose({ ...proposal, existingId: second.id, evidence: '旧意图再次出现' }, 6200), null);
  } finally {
    store.close();
  }
});
