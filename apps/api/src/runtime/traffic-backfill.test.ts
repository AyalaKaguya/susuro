import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readTrafficBackfill } from './traffic-backfill.js';
import { trafficMessageKey } from './traffic-store.js';

test('backfill recovers recent messages and firewall denials without stacking duplicate rows', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'susuro-traffic-backfill-'));
  const cutoff = Date.parse('2026-12-01T03:00:00Z');
  const notBefore = Date.parse('2026-11-30T03:00:00Z');
  const awareness = path.join(root, 'awareness');
  const audit = path.join(root, 'audit');
  const ts = cutoff - 120_000;
  const stamp = new Date(ts).toISOString();
  try {
    await mkdir(awareness);
    await mkdir(audit);
    await writeFile(path.join(awareness, 'group_123.json'), JSON.stringify({ timeline: [
      { kind: 'message', userId: 9, messageId: '-11', text: 'test payload', ts },
      { kind: 'message', userId: 9, id: 'hist--11', ts },
      { kind: 'message', userId: 9, messageId: '12', ts: notBefore - 1 },
      { kind: 'message', userId: 9, messageId: '13', ts: cutoff },
      { kind: 'recall', userId: 9, messageId: '-11', ts },
      { kind: 'bot_reply', userId: 4, id: 'bot-14', ts },
      { kind: 'bot_reply', userId: 4, id: `bot-${ts}-1`, ts },
      { kind: 'bot_reply', userId: 8, messageId: '16', ts },
    ] }), 'utf8');
    await writeFile(path.join(awareness, 'private_9.json'), JSON.stringify({ timeline: [
      { kind: 'message', userId: 9, messageId: '-11', ts: notBefore },
    ] }), 'utf8');
    await writeFile(path.join(awareness, 'group_999.json'), '{', 'utf8');
    await writeFile(path.join(audit, '2026-12-01.jsonl'), [
      { kind: 'firewall_inbound', allowed: false, ts: stamp, scopeId: '123', meta: { kind: 'message', messageId: '-11' } },
      { kind: 'firewall_inbound', allowed: false, ts: stamp, scopeId: '123', meta: { kind: 'message', messageId: '20' } },
      { kind: 'firewall_outbound', allowed: false, ts: stamp },
      { kind: 'firewall_inbound', allowed: false, ts: stamp },
      { kind: 'firewall_inbound', allowed: true, ts: stamp },
      { kind: 'tool_permission', allowed: false, ts: stamp },
    ].map(row => JSON.stringify(row)).join('\n') + '\nmalformed', 'utf8');
    await writeFile(path.join(audit, '2026-11-29.jsonl'), JSON.stringify({ kind: 'firewall_inbound', allowed: false, ts: stamp }), 'utf8');

    const samples = await readTrafficBackfill(awareness, audit, 4, cutoff, notBefore);
    assert.equal(samples.filter(sample => sample.kind === 'inbound').length, 3);
    assert.equal(samples.filter(sample => sample.kind === 'outbound').length, 1);
    assert.equal(samples.filter(sample => sample.kind === 'blocked').length, 4);
    assert.deepEqual(samples.find(sample => sample.key === trafficMessageKey('private:9', '-11')), {
      kind: 'inbound', ts: notBefore, key: trafficMessageKey('private:9', '-11'),
    });
    assert.equal(samples.find(sample => sample.kind === 'outbound')?.key, trafficMessageKey('123', '14'));
    assert.equal(JSON.stringify(samples).includes('test payload'), false);

    assert.deepEqual(await readTrafficBackfill(path.join(root, 'missing'), path.join(root, 'also-missing'), 4, cutoff, notBefore), []);
    await assert.rejects(readTrafficBackfill(path.join(awareness, 'private_9.json'), audit, 4, cutoff, notBefore), { code: 'ENOTDIR' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
