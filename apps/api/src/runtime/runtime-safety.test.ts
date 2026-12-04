import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConflictException, UnprocessableEntityException } from '@nestjs/common';
import { FirewallConsoleService } from './firewall-console.service.js';
import { MemoryLabService } from './memory-lab.service.js';
import { SusuroRuntimeService } from './susuro-runtime.service.js';

test('MemoryLabService.consolidateScope rejects concurrent invocations before first await settles', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'susuro-mem-race-'));
  let releaseResolve!: () => void;
  const gate = new Promise<void>(resolve => { releaseResolve = resolve; });

  const runtime = {
    rootDir: dir,
    configService: {
      get: () => ({
        qq: { groupIds: [100], botId: 1 },
        gatewayModels: {},
        groups: {},
      }),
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
    getConfiguredScopeIds: () => [],
    getAwarenessDir: () => path.join(dir, '.run', 'awareness'),
    getAwarenessTimeline: () => [],
    getDirectoryGroupLabel: () => undefined,
    emitMemoryEvent: () => {},
  } as unknown as SusuroRuntimeService;

  const service = new MemoryLabService(runtime);
  try {
    await service.onModuleInit();
    // Delay resolveGatewayEndpoints so the second call enters while the first is still awaiting preflight.
    const svcAny = service as unknown as {
      resolveGatewayEndpoints: () => Promise<unknown>;
    };
    svcAny.resolveGatewayEndpoints = async () => {
      await gate;
      return {
        status: {
          ready: false,
          llmProviderId: null,
          llmProviderName: null,
          llmModel: null,
          llmSourceRole: null,
          llmCredentialConfigured: false,
          embeddingModel: null,
          embeddingUsingFallback: true,
          vectorBackend: 'cosine-fallback',
        },
      };
    };

    const first = service.consolidateScope('100', { action: 'step' });
    await assert.rejects(
      () => service.consolidateScope('100', { action: 'step' }),
      ConflictException,
    );
    releaseResolve();
    await assert.rejects(() => first, UnprocessableEntityException);
  } finally {
    await service.onModuleDestroy();
    await rm(dir, { recursive: true, force: true });
  }
});

test('SusuroRuntimeService.updateFirewallScope refuses to overwrite malformed susuro.toml', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'susuro-fw-malformed-'));
  const tomlPath = path.join(dir, 'susuro.toml');
  await writeFile(tomlPath, '[qq]\nurl = "ws://127.0.0.1:3001"\nbot_id = 12345\n', 'utf8');

  const prevRoot = process.env.SUSURO_ROOT;
  process.env.SUSURO_ROOT = dir;
  const runtime = new SusuroRuntimeService();
  const firewallConsole = new FirewallConsoleService(runtime);
  const brokenContent = '[qq]\nbot_id = "not-a-number"\n[[broken\n';
  try {
    await writeFile(tomlPath, brokenContent, 'utf8');
    await assert.rejects(
      () => firewallConsole.updateFirewallScope('global', { enabled: false }),
      UnprocessableEntityException,
    );
    const after = await readFile(tomlPath, 'utf8');
    assert.equal(after, brokenContent, 'malformed susuro.toml must remain byte-for-byte intact');
  } finally {
    await runtime.onModuleDestroy();
    if (prevRoot === undefined) delete process.env.SUSURO_ROOT;
    else process.env.SUSURO_ROOT = prevRoot;
    await rm(dir, { recursive: true, force: true });
  }
});
