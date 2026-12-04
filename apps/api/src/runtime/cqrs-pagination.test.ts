import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryLabService } from './memory-lab.service.js';
import { SandboxAuditService } from './sandbox-audit.service.js';
import { SusuroRuntimeService } from './susuro-runtime.service.js';
import { parseCodexRolloutChunk, parseCodexRolloutContent } from './token-usage-store.js';

test('MemoryLabService read endpoints are strictly CQRS read-only and support pagination + on-demand evidence', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'susuro-cqrs-mem-'));
  const runtime = {
    rootDir: dir,
    configService: {
      get: () => ({ qq: { groupIds: [777], botId: 1 }, gatewayModels: {}, groups: {} }),
      getEffectiveGroupConfig: () => ({
        firewall: { enabled: true, inboundEnabled: true, memoryIngestEnabled: true, memoryAutoConsolidate: false, memoryRecallEnabled: false },
      }),
      on: () => {},
      off: () => {},
    },
    firewall: { setMemoryIngestHook: () => {} },
    audio: { subscribe: () => () => {}, get: () => [] },
    images: { subscribe: () => () => {}, replayMemoryResults: () => {}, get: () => undefined, listMemoryImages: () => [] },
    bridge: { setMemoryRecallProvider: () => {}, contextStore: { isMessageRecalled: () => false } },
    setMemoryPipelineBadgesProvider: () => {},
    getGatewayModelsConfig: () => ({}),
    getConfiguredScopeIds: () => ['777'],
    getAwarenessDir: () => path.join(dir, '.run', 'awareness'),
    getAwarenessTimeline: () => [],
    getDirectoryGroupLabel: () => 'TestGroup',
    emitMemoryEvent: () => {},
  } as unknown as SusuroRuntimeService;

  const service = new MemoryLabService(runtime);
  try {
    await service.onModuleInit();
    // Seed 35 messages and a graph directly through the store.
    const svcAny = service as unknown as {
      store: {
        db: { prepare: (sql: string) => { get: () => Record<string, unknown> } };
        upsertDatasetMessages: (input: Record<string, unknown>) => unknown;
        saveGraphStage: (runId: string, entities: unknown[], relations: unknown[]) => void;
      };
    };
    const runId = 'scope:777';
    const baseTs = Date.now() - 100_000;
    const msgs = Array.from({ length: 35 }, (_, idx) => ({
      msg_id: `m-${idx + 1}`,
      timestamp: baseTs + idx * 1000,
      sender_id: String(100 + (idx % 3)),
      sender_name: `User${idx % 3}`,
      content: `hello message #${idx + 1}`,
      reply_to: null,
    }));
    svcAny.store.upsertDatasetMessages({
      datasetId: runId,
      name: 'TestGroup (777)',
      sourceType: 'live_scope',
      sourceRef: '777',
      messages: msgs,
    });
    const nowIso = new Date().toISOString();
    const entities = Array.from({ length: 15 }, (_, idx) => ({
      entityId: `e-${idx + 1}`,
      runId,
      canonicalName: `Entity${idx + 1}`,
      entityType: 'Concept',
      aliases: [],
      description: `desc ${idx + 1}`,
      firstBatchId: 'batch-001',
      lastBatchId: 'batch-001',
      mentionCount: 20 - idx,
      evidenceIds: [`m-${idx + 1}`],
      reason: 'test',
      updatedAt: nowIso,
    }));
    const relations = Array.from({ length: 10 }, (_, idx) => ({
      relationId: `r-${idx + 1}`,
      runId,
      sourceEntityId: `e-${idx + 1}`,
      predicate: 'relates_to',
      targetEntityId: `e-${idx + 2}`,
      confidence: 0.9,
      weight: 1,
      firstBatchId: 'batch-001',
      lastBatchId: 'batch-001',
      evidenceIds: [`m-${idx + 1}`],
      reason: 'test',
      updatedAt: nowIso,
    }));
    svcAny.store.saveGraphStage(runId, entities, relations);

    const getTotalChanges = () => Number(svcAny.store.db.prepare('SELECT total_changes() AS c').get().c);
    const changesBefore = getTotalChanges();

    // Exercise every read endpoint.
    const scopes = await service.listScopes();
    assert.equal(scopes.scopes.length, 1);
    const detail = await service.getScopeDetail('777');
    assert.equal(detail.scope.entityCount, 15);
    const page1 = service.getScopeMessages('777', { limit: 15 });
    assert.equal(page1.messages.length, 15);
    assert.equal(page1.total, 35);
    assert.equal(page1.hasMore, true);
    assert.ok(page1.nextBeforeSeq !== null && page1.nextBeforeSeq !== undefined);
    const page2 = service.getScopeMessages('777', { limit: 15, beforeSeq: page1.nextBeforeSeq! });
    assert.equal(page2.messages.length, 15);
    assert.equal(page2.hasMore, true);

    const graph = service.getScopeGraph('777', { limit: 10 });
    assert.equal(graph.entities.length, 10);
    assert.equal(graph.totalEntities, 15);
    assert.equal(graph.truncated, true);
    assert.deepEqual(graph.evidenceMessages, {});

    const evidence = service.getScopeEvidence('777', ['m-1', 'm-2']);
    assert.equal(Object.keys(evidence.messages).length, 2);
    assert.equal(evidence.messages['m-1']?.content, 'hello message #1');

    const hints = service.getScopeHints('777');
    assert.equal(hints.entities.length, 8);
    assert.equal(hints.entities[0], 'Entity1');

    service.getScopeEpisodes('777', { limit: 10 });
    service.getScopeSocial('777');
    service.listScopeTraces('777', { limit: 10 });

    const changesAfter = getTotalChanges();
    assert.equal(changesAfter, changesBefore, 'GET endpoints must perform zero SQLite writes');
  } finally {
    await service.onModuleDestroy();
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseCodexRolloutChunk incremental tailing matches full-file parseCodexRolloutContent', () => {
  const lines = [
    JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5' } }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-01T10:00:00.000Z',
      payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 30, reasoning_output_tokens: 5, total_tokens: 130 } } },
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-01T10:01:00.000Z',
      payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 250, cached_input_tokens: 40, output_tokens: 80, reasoning_output_tokens: 15, total_tokens: 330 } } },
    }),
  ];
  const full = `${lines.join('\n')}\n`;
  const expected = parseCodexRolloutContent('rollout.jsonl', full);

  // Split mid-line across 3 arbitrary chunks.
  const c1 = full.slice(0, 75);
  const c2 = full.slice(75, 220);
  const c3 = full.slice(220);
  const r1 = parseCodexRolloutChunk('rollout.jsonl', c1, undefined, false);
  const r2 = parseCodexRolloutChunk('rollout.jsonl', c2, r1.state, false);
  const r3 = parseCodexRolloutChunk('rollout.jsonl', c3, r2.state, false);
  const incremental = [...r1.samples, ...r2.samples, ...r3.samples];

  assert.deepEqual(incremental, expected);
});

test('SusuroRuntimeService.readAuditLogs reads newest entries across multiple chunks from EOF', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'susuro-audit-tail-'));
  const auditDir = path.join(dir, '.run', 'audit');
  await mkdir(auditDir, { recursive: true });
  await writeFile(path.join(dir, 'susuro.toml'), '[qq]\nurl = "ws://127.0.0.1:3001"\nbot_id = 12345\n', 'utf8');

  // Create a >130 KB JSONL file (> 2 chunks of 64 KB) to exercise multi-chunk reverse tailing.
  const pad = 'x'.repeat(256);
  const lines = Array.from({ length: 600 }, (_, i) =>
    JSON.stringify({ ts: 1700000000000 + i, kind: i % 2 === 0 ? 'tool' : 'firewall', seq: i, detail: pad }),
  );
  await writeFile(path.join(auditDir, '2026-12-04.jsonl'), `${lines.join('\n')}\n`, 'utf8');

  const prevRoot = process.env.SUSURO_ROOT;
  process.env.SUSURO_ROOT = dir;
  const runtime = new SusuroRuntimeService();
  const sandboxAudit = new SandboxAuditService(runtime);
  try {
    const res = await sandboxAudit.readAuditLogs({ date: '2026-12-04', kind: 'tool', limit: 5 });
    assert.equal(res.events.length, 5);
    assert.deepEqual(
      res.events.map(e => e.seq),
      [598, 596, 594, 592, 590],
    );
  } finally {
    await runtime.onModuleDestroy();
    if (prevRoot === undefined) delete process.env.SUSURO_ROOT;
    else process.env.SUSURO_ROOT = prevRoot;
    await rm(dir, { recursive: true, force: true });
  }
});
