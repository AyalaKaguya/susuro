import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MessageTrafficStore, TRAFFIC_RETENTION_MS, trafficMessageKey } from './traffic-store.js';

test('traffic survives reopen, imports once and deduplicates replayed message IDs by direction and scope', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'susuro-traffic-'));
  const file = path.join(directory, 'messages.sqlite');
  const minute = Math.floor(Date.now() / 60_000) * 60_000;
  const ts = minute + 100;
  const key = trafficMessageKey('1', '-12');
  try {
    const store = new MessageTrafficStore(file);
    try {
      assert.equal(store.needsBackfill(), true);
      store.backfill([
        { kind: 'inbound', ts, key },
        { kind: 'blocked', ts },
      ]);
      store.record({ kind: 'inbound', ts, key });
      store.record({ kind: 'outbound', ts, key });
      store.record({ kind: 'inbound', ts, key: trafficMessageKey('2', '-12') });
      store.record({ kind: 'blocked', ts: ts - TRAFFIC_RETENTION_MS - 1 });
      store.prune(ts);
    } finally {
      store.close();
    }

    const reopened = new MessageTrafficStore(file);
    try {
      assert.equal(reopened.needsBackfill(), false);
      reopened.backfill([{ kind: 'blocked', ts }]);
      assert.deepEqual(reopened.snapshot(ts + 1), {
        asOf: ts + 1,
        buckets: [{ ts: minute, inbound: 2, outbound: 1, blocked: 1 }],
      });
      assert.deepEqual(reopened.snapshot(ts - TRAFFIC_RETENTION_MS).buckets, []);
    } finally {
      reopened.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
