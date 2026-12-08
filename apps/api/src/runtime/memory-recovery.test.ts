import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  DomainEventBus,
  OpaqueIdMapper,
  type GatewayModelConfig,
  type QQInbound,
} from '@susuro/core';
import { MemoryLabService } from './memory-lab.service.js';
import type { SusuroRuntimeService } from './susuro-runtime.service.js';

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for condition');
}

function makeInbound(scopeId: string, idNum: number): QQInbound {
  return {
    kind: 'message',
    groupId: scopeId,
    messageId: `msg-${idNum}`,
    userId: 42,
    botId: 24,
    sender: { card: '群友' },
    segments: [],
    audios: [],
    text: `第 ${idNum} 条群聊消息讨论模型配置和代码`,
    directText: '',
    mentionedUserIds: [],
    isAtBot: false,
    hasForward: false,
    imageCount: 0,
    faceIds: [],
    ts: Date.now() - (20 - idNum) * 1_000,
    trust: 'NORMAL',
  };
}

test('MemoryLabService clears cooldown and auto-reruns failed batches on model switch and credential update', async () => {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'susuro-memory-recovery-test-'));
  const prevEnvKey = process.env.SUSURO_TEST_MEMORY_RECOVERY_KEY;
  process.env.SUSURO_TEST_MEMORY_RECOVERY_KEY = 'sk-test-memory-recovery-key';

  let mode: 'fail_402' | 'ok' = 'fail_402';
  let httpCalls = 0;

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      httpCalls += 1;
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : {};
      const reqModel = typeof body.model === 'string' ? body.model : 'unknown';

      if (mode === 'fail_402' || reqModel === 'broken-model') {
        res.writeHead(402, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Insufficient Balance', type: 'insufficient_balance_error' } }));
        return;
      }

      const content = JSON.stringify({
        episodes: [{
          title: '模型配置与代码讨论',
          summary: '群友讨论模型切换和记忆整理流程。',
          participants: ['群友'],
          importance: 3,
          evidence_ids: ['m1'],
          reason: '群聊主题明确',
        }],
        discarded: [],
        entities: [{
          canonical_name: 'Susuro',
          entity_type: 'Project',
          aliases: [],
          description: 'QQ 机器人项目',
          evidence_ids: ['m1'],
          reason: '核心项目',
        }],
        relations: [],
        profile_diffs: [],
        slang_diffs: [],
      });

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content } }],
        usage: { prompt_tokens: 50, completion_tokens: 30, total_tokens: 80 },
      }));
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  const scopeId = '999001';
  const mapper = new OpaqueIdMapper(scopeId, 24);
  const configEvents = new EventEmitter();
  const eventBus = new DomainEventBus();

  let gatewayCfg: GatewayModelConfig = {
    providers: {
      test_provider: {
        name: 'TestProvider',
        base_url: baseUrl,
        env_key: 'SUSURO_TEST_MEMORY_RECOVERY_KEY',
      },
    },
    memory: {
      provider: 'test_provider',
      model: 'broken-model',
    },
  };

  const runtime = {
    rootDir,
    eventBus,
    audio: {
      register: () => [],
      get: () => [],
      subscribe: () => () => {},
    },
    images: {
      register: () => {},
      get: () => undefined,
      listMemoryImages: () => [],
      subscribe: () => () => {},
      replayMemoryResults: () => {},
    },
    bridge: {
      setMemoryRecallProvider: () => {},
      setPersonMemoryHooks: () => {},
      setChatIdentityHooks: () => {},
      contextStore: {
        isMessageRecalled: () => false,
        getMapper: () => mapper,
      },
    },
    configService: {
      get: () => ({ qq: { botId: 24, groupIds: [Number(scopeId)] }, gatewayModels: gatewayCfg }),
      on: (event: string, fn: () => void) => configEvents.on(event, fn),
      off: (event: string, fn: () => void) => configEvents.off(event, fn),
      getEffectiveGroupConfig: () => ({
        firewall: {
          enabled: true,
          inboundEnabled: true,
          memoryIngestEnabled: true,
          memoryRecallEnabled: true,
          memoryAutoConsolidate: true,
        },
      }),
    },
    firewall: { setMemoryIngestHook: () => {} },
    isOneBotConnected: () => true,
    onebot: { query: () => ({ messages: [] }) },
    getConfiguredScopeIds: () => [scopeId],
    getAwarenessDir: () => path.join(rootDir, 'awareness'),
    getAwarenessTimeline: () => [],
    getDirectoryGroupLabel: () => undefined,
    getGatewayModelsConfig: () => gatewayCfg,
    setMemoryPipelineBadgesProvider: () => {},
    emitMemoryEvent: () => {},
  } as unknown as SusuroRuntimeService;

  const memory = new MemoryLabService(runtime);

  try {
    await memory.onModuleInit();

    // Seed 5 inbound messages and flush debounced ingest queue
    for (let i = 1; i <= 5; i += 1) {
      eventBus.emit({ type: 'chat.inbound.accepted', ts: Date.now(), scopeId, inbound: makeInbound(scopeId, i) });
    }
    await memory.flushPendingIngests(scopeId);

    // Run consolidation with windowSize 5 — fails with HTTP 402
    await memory.consolidateScope(scopeId, { action: 'all', windowStrategy: 'count', windowSize: 5 });
    await waitFor(() => {
      const internals = memory as unknown as {
        activeScopes: Map<string, unknown>;
        autoFailureAt: Map<string, number>;
      };
      return !internals.activeScopes.has(scopeId) && internals.autoFailureAt.has(scopeId);
    });

    const detailFailed = await memory.getScopeDetail(scopeId);
    assert.equal(detailFailed.batches[0]?.status, 'failed');
    const callsAfterFailure = httpCalls;

    // 1) Unrelated config change (identical gatewayModels) must keep failure cooldown active
    configEvents.emit('change');
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(httpCalls, callsAfterFailure, 'unrelated config change must not bypass 5m cooldown');

    // 2) Model switch clears autoFailureAt immediately and re-runs failed batch-001 to completion
    mode = 'ok';
    gatewayCfg = {
      ...gatewayCfg,
      memory: {
        provider: 'test_provider',
        model: 'healthy-model',
      },
    };
    configEvents.emit('change');

    await waitFor(() => {
      const store = (memory as unknown as { store?: { getBatch(r: string, b: string): { status: string } | undefined } }).store;
      const internals = memory as unknown as { activeScopes: Map<string, unknown> };
      return store?.getBatch(`scope:${scopeId}`, 'batch-001')?.status === 'completed'
        && !internals.activeScopes.has(scopeId);
    });

    // 3) Credential update / top-up recovery: ingest 5 more messages, fail with 402, then emit gateway.credentials.updated
    mode = 'fail_402';
    for (let i = 6; i <= 10; i += 1) {
      eventBus.emit({ type: 'chat.inbound.accepted', ts: Date.now(), scopeId, inbound: makeInbound(scopeId, i) });
    }
    await memory.flushPendingIngests(scopeId);
    await memory.consolidateScope(scopeId, { action: 'all', windowStrategy: 'count', windowSize: 5 });
    await waitFor(() => {
      const store = (memory as unknown as { store?: { getBatch(r: string, b: string): { status: string } | undefined } }).store;
      const internals = memory as unknown as {
        activeScopes: Map<string, unknown>;
        autoFailureAt: Map<string, number>;
      };
      return store?.getBatch(`scope:${scopeId}`, 'batch-002')?.status === 'failed'
        && !internals.activeScopes.has(scopeId)
        && internals.autoFailureAt.has(scopeId);
    }, 6_000);

    mode = 'ok';
    eventBus.emit({ type: 'gateway.credentials.updated', ts: Date.now(), providerId: 'test_provider' });
    await waitFor(() => {
      const store = (memory as unknown as { store?: { getBatch(r: string, b: string): { status: string } | undefined } }).store;
      return store?.getBatch(`scope:${scopeId}`, 'batch-002')?.status === 'completed';
    }, 6_000);
  } finally {
    if (prevEnvKey === undefined) delete process.env.SUSURO_TEST_MEMORY_RECOVERY_KEY;
    else process.env.SUSURO_TEST_MEMORY_RECOVERY_KEY = prevEnvKey;
    await memory.onModuleDestroy();
    server.close();
    await rm(rootDir, { recursive: true, force: true });
  }
});
