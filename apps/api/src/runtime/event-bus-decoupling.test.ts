import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConfigService, DomainEventBus, FirewallEngine, type QQInbound } from '@susuro/core';
import { ConsoleEventBusService } from './console-event-bus.service.js';
import { MemoryLabService } from './memory-lab.service.js';
import type { SusuroRuntimeService } from './susuro-runtime.service.js';

test('DomainEventBus isolates throwing listeners and supports clean unsubscription', () => {
  const bus = new DomainEventBus();
  const seen: string[] = [];

  const off1 = bus.on('config.reloaded', () => {
    seen.push('first');
    throw new Error('boom');
  });
  const off2 = bus.on('config.reloaded', () => {
    seen.push('second');
  });

  bus.emit({ type: 'config.reloaded', ts: Date.now(), config: {} as never, summary: {} });
  assert.deepEqual(seen, ['first', 'second']);

  off1();
  bus.emit({ type: 'config.reloaded', ts: Date.now(), config: {} as never, summary: {} });
  assert.deepEqual(seen, ['first', 'second', 'second']);

  off2();
  assert.equal(bus.listenerCount('config.reloaded'), 0);
});

test('ConsoleEventBusService coalesces memory events, tracks SSE clients, and replays Last-Event-ID', () => {
  const bus = new ConsoleEventBusService();
  try {
    const e1 = bus.pushEvent('runtime', 'first', { scopeId: '100' });
    const e2 = bus.pushEvent('outbound', 'second', { groupId: '100' });
    const e3 = bus.pushEvent('config', 'third', {});
    assert.equal(e1.scopeId, '100');
    assert.equal(e2.scopeId, '100');
    assert.equal(e3.scopeId, undefined);

    const received: Array<{ id?: string; type?: string; data: unknown }> = [];
    const sub = bus.streamEvents(e1.id).subscribe(item => {
      received.push(item);
    });
    assert.equal(bus.getActiveClientCount(), 1);

    // Should have replayed e2 and e3 (and emitted an initial heartbeat)
    const replayedIds = received.filter(item => item.type === 'runtime').map(item => item.id);
    assert.deepEqual(replayedIds, [e2.id, e3.id]);

    // Coalesce 5 rapid memory events for scope 200 into a single flushed event
    for (let i = 1; i <= 5; i += 1) {
      bus.emitMemory(`Captured #${i}`, { scopeId: '200', action: 'ingest', seq: i });
    }
    bus.flushMemoryScope('200');
    const memoryEvents = received
      .filter(item => item.type === 'runtime' && (item.data as { type?: string }).type === 'memory');
    assert.equal(memoryEvents.length, 1);
    const payload = memoryEvents[0]!.data as { scopeId?: string; data: { coalescedCount?: number; seq?: number } };
    assert.equal(payload.scopeId, '200');
    assert.equal(payload.data.coalescedCount, 5);
    assert.equal(payload.data.seq, 5);

    bus.onModuleDestroy();
    assert.ok(sub.closed);
    assert.equal(bus.getActiveClientCount(), 0);
  } finally {
    bus.onModuleDestroy();
  }
});

test('ConfigService caches effective group configs and invalidates on reload; FirewallEngine reuses compiled rules', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'susuro-cfg-cache-'));
  const tomlPath = path.join(dir, 'susuro.toml');
  await writeFile(
    tomlPath,
    [
      '[qq]',
      'url = "ws://127.0.0.1:3001"',
      'bot_id = 12345',
      'group_ids = [100]',
      '[firewall]',
      'inbound_deny_patterns = ["forbidden_word"]',
      '[[firewall.inbound_rewrite_rules]]',
      'pattern = "foo"',
      'replacement = "bar"',
      '',
    ].join('\n'),
    'utf8',
  );

  try {
    const cfgService = new ConfigService({ baseDir: dir });
    const eff1 = cfgService.getEffectiveGroupConfig('100');
    const eff2 = cfgService.getEffectiveGroupConfig('100');
    assert.strictEqual(eff1, eff2, 'repeated lookups must return cached object reference');

    const firewall = new FirewallEngine(cfgService);
    const baseInbound: QQInbound = {
      kind: 'message',
      groupId: '100',
      userId: 20001,
      botId: 12345,
      messageId: 'm-1',
      segments: [{ type: 'text', data: { text: 'hello foo world' } }],
      text: 'hello foo world',
      directText: 'hello foo world',
      mentionedUserIds: [],
      isAtBot: false,
      hasForward: false,
      imageCount: 0,
      faceIds: [],
      ts: Date.now(),
      trust: 'NORMAL',
    };
    const v1 = firewall.inspectInbound(baseInbound, Date.now(), { dryRun: true });
    const v2 = firewall.inspectInbound({ ...baseInbound, messageId: 'm-2' }, Date.now(), { dryRun: true });
    assert.equal(v1.allowed, true);
    assert.equal(v1.inbound.text, 'hello bar world');
    assert.equal(v2.inbound.text, 'hello bar world', 'cached rewrite regex must stay idempotent across calls');

    await writeFile(
      tomlPath,
      [
        '[qq]',
        'url = "ws://127.0.0.1:3001"',
        'bot_id = 12345',
        'group_ids = [100]',
        '[firewall]',
        'inbound_deny_patterns = ["new_secret"]',
        '',
      ].join('\n'),
      'utf8',
    );
    const reloaded = cfgService.reload();
    assert.equal(reloaded.ok, true);
    const eff3 = cfgService.getEffectiveGroupConfig('100');
    assert.notStrictEqual(eff3, eff1, 'reload must invalidate effective group config cache');
    assert.deepEqual(eff3.firewall.inboundDenyPatterns, ['new_secret']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('MemoryLabService batches bursty DomainEventBus chat.inbound.accepted events into a single transaction', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'susuro-mem-batch-'));
  const eventBus = new DomainEventBus();
  const emittedEvents: Array<{ summary: string; data: Record<string, unknown> }> = [];

  const runtime = {
    rootDir: dir,
    eventBus,
    configService: {
      get: () => ({ qq: { groupIds: [888], botId: 1 }, gatewayModels: {}, groups: {} }),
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
    getConfiguredScopeIds: () => ['888'],
    getAwarenessDir: () => path.join(dir, '.run', 'awareness'),
    getAwarenessTimeline: () => [],
    getDirectoryGroupLabel: () => 'BatchGroup',
    emitMemoryEvent: (summary: string, data: Record<string, unknown>) => {
      emittedEvents.push({ summary, data });
    },
  } as unknown as SusuroRuntimeService;

  const service = new MemoryLabService(runtime);
  try {
    await service.onModuleInit();

    const store = (service as unknown as {
      store: { upsertDatasetMessages: (...args: unknown[]) => { insertedCount: number } };
    }).store;
    let upsertCalls = 0;
    const origUpsert = store.upsertDatasetMessages.bind(store);
    store.upsertDatasetMessages = (...args: unknown[]) => {
      upsertCalls += 1;
      return origUpsert(...args);
    };

    const baseTs = Date.now();
    for (let i = 1; i <= 10; i += 1) {
      const inbound: QQInbound = {
        kind: 'message',
        groupId: '888',
        userId: 3000 + i,
        botId: 1,
        messageId: `batch-m-${i}`,
        segments: [{ type: 'text', data: { text: `burst message #${i}` } }],
        text: `burst message #${i}`,
        directText: `burst message #${i}`,
        mentionedUserIds: [],
        isAtBot: false,
        hasForward: false,
        imageCount: 0,
        faceIds: [],
        ts: baseTs + i * 100,
        trust: 'NORMAL',
      };
      eventBus.emit({ type: 'chat.inbound.accepted', ts: baseTs + i * 100, scopeId: '888', inbound });
    }

    // Wait a tick for async ingestLiveInbound steps to enqueue, then deterministically flush.
    await new Promise(resolve => setTimeout(resolve, 20));
    await service.flushPendingIngests('888');

    assert.equal(upsertCalls, 1, '10 burst messages should collapse into 1 SQLite upsertDatasetMessages transaction');
    const page = service.getScopeMessages('888', { limit: 20 });
    assert.equal(page.total, 10);
    assert.equal(emittedEvents.length, 1);
    assert.equal(emittedEvents[0]!.data.count, 10);
  } finally {
    await service.onModuleDestroy();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Video evidence is linked to its source, deduplicated, and follows memory ingest and recall controls', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'susuro-mem-video-'));
  const eventBus = new DomainEventBus();
  const scopeId = '889';
  let memoryEnabled = true;
  const runtime = {
    rootDir: dir, eventBus,
    configService: {
      get: () => ({ qq: { groupIds: [889], botId: 1 }, gatewayModels: {}, groups: {} }),
      getEffectiveGroupConfig: () => ({ firewall: { memoryIngestEnabled: memoryEnabled, memoryAutoConsolidate: false } }),
      on: () => {}, off: () => {},
    },
    audio: { subscribe: () => () => {}, get: () => [] },
    images: { subscribe: () => () => {}, replayMemoryResults: () => {} },
    bridge: { setMemoryRecallProvider: () => {}, contextStore: { isMessageRecalled: () => false } },
    setMemoryPipelineBadgesProvider: () => {}, getGatewayModelsConfig: () => ({}),
    getConfiguredScopeIds: () => [scopeId], getAwarenessDir: () => path.join(dir, '.run', 'awareness'),
    getAwarenessTimeline: () => [], getDirectoryGroupLabel: () => 'VideoGroup', emitMemoryEvent: () => {},
  } as unknown as SusuroRuntimeService;
  const service = new MemoryLabService(runtime);
  const ts = Date.now();
  const inbound: QQInbound = {
    kind: 'message', groupId: scopeId, userId: 90001, botId: 1, messageId: '50001', segments: [], text: '[视频]',
    directText: '', mentionedUserIds: [], isAtBot: false, hasForward: false, imageCount: 0, faceIds: [], ts, trust: 'NORMAL',
  };
  const asset = { messageId: '50001', segmentIndex: 2, timestamp: ts, senderId: 90001, senderName: '测试员' };
  const result = { duration_sec: 80, start_sec: 0, end_sec: 60, summary: '演示了打开设置页面',
    frames: [{ timestamp_sec: 3, description: '出现设置菜单' }], audio: { status: 'ready' as const, text: '首先打开设置' } };
  try {
    await service.onModuleInit();
    eventBus.emit({ type: 'chat.inbound.accepted', ts, scopeId, inbound });
    await service.flushPendingIngests(scopeId);
    eventBus.emit({ type: 'chat.video.inspected', ts, scopeId, asset, result });
    eventBus.emit({ type: 'chat.video.inspected', ts, scopeId, asset, result });
    memoryEnabled = false;
    eventBus.emit({ type: 'chat.video.inspected', ts, scopeId, asset: { ...asset, messageId: '50002' }, result });
    const page = service.getScopeMessages(scopeId, { limit: 20 });
    assert.equal(page.total, 3);
    const evidence = page.messages.filter(message => message.reply_to === '50001');
    assert.equal(evidence.length, 2);
    assert.match(evidence.map(row => row.content).join('\n'), /3 秒画面：出现设置菜单/u);
    assert.match(evidence.map(row => row.content).join('\n'), /音轨转写：首先打开设置/u);
    eventBus.emit({ type: 'onebot.inbound', ts, scopeId, inbound: { ...inbound, kind: 'recall' } });
    assert.deepEqual(service.getScopeMessages(scopeId, { limit: 20 }).messages
      .filter(message => message.reply_to === '50001').map(message => message.content), ['[视频已撤回]', '[视频已撤回]']);
  } finally {
    await service.onModuleDestroy();
    await rm(dir, { recursive: true, force: true });
  }
});
