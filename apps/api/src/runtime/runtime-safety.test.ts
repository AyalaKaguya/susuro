import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConflictException, UnprocessableEntityException } from '@nestjs/common';
import { FirewallConsoleService } from './firewall-console.service.js';
import { MemoryLabService } from './memory-lab.service.js';
import { SandboxAuditService } from './sandbox-audit.service.js';
import { SusuroRuntimeService } from './susuro-runtime.service.js';

test('a group workspace can reload a quota above 2 GiB without raising the default', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'susuro-group-quota-'));
  const config = '[qq]\nurl = "ws://127.0.0.1:3001"\nbot_id = 12345\ngroup_ids = [11111, 22222]\n'
    + '\n[sandbox]\nmax_workspace_bytes = 1024\n';
  await writeFile(path.join(dir, 'susuro.toml'), config);
  const prevRoot = process.env.SUSURO_ROOT;
  process.env.SUSURO_ROOT = dir;
  const runtime = new SusuroRuntimeService();
  const sandboxAudit = new SandboxAuditService(runtime);
  try {
    const workspaces = runtime.sandbox.workspaces;
    const group = await workspaces.ensureWorkspace('11111');
    const other = await workspaces.ensureWorkspace('22222');
    await writeFile(path.join(group.workspaceDir, 'data.bin'), Buffer.alloc(2048));
    assert.equal((await workspaces.checkQuota('11111')).ok, false);
    assert.equal((await sandboxAudit.listSandboxes()).items.find(item => item.scopeKey === group.scopeKey)?.quotaOk, false);

    const maxBytes = 18 * 1024 ** 3;
    await runtime.writeAndReloadToml(`${config}\n[groups.11111.sandbox]\nmax_workspace_bytes = ${maxBytes}\n`);

    const workspace = await runtime.sandbox.prepareSessionWorkspace('11111', 'workspace-rw');
    assert.equal(workspace.cwd, group.workspaceDir);
    assert.equal(workspace.quota.ok, true);
    assert.equal(workspace.quota.maxBytes, maxBytes);
    assert.equal((await workspaces.checkQuota('22222')).maxBytes, 1024);

    const listed = await sandboxAudit.listSandboxes();
    const listedGroup = listed.items.find(item => item.scopeKey === group.scopeKey);
    assert.equal(listedGroup?.maxBytes, maxBytes);
    assert.equal(listedGroup?.quotaOk, true);
    assert.equal(listed.items.find(item => item.scopeKey === other.scopeKey)?.maxBytes, 1024);
  } finally {
    await runtime.onModuleDestroy();
    if (prevRoot === undefined) delete process.env.SUSURO_ROOT;
    else process.env.SUSURO_ROOT = prevRoot;
    await rm(dir, { recursive: true, force: true });
  }
});

test('general settings retain current group prompts across stale edits, explicit resets and group removal', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'susuro-group-prompt-'));
  await writeFile(path.join(dir, 'susuro.toml'), '[qq]\nurl = "ws://127.0.0.1:3001"\nbot_id = 12345\ngroup_ids = [11111, 22222]\n');
  const prevRoot = process.env.SUSURO_ROOT;
  process.env.SUSURO_ROOT = dir;
  const runtime = new SusuroRuntimeService();
  const firewall = new FirewallConsoleService(runtime);
  const group = '11111';
  const status = () => firewall.getFirewallScopePipeline(group).effectiveFirewall;
  try {
    const stale = (await runtime.readRawToml()).parsed;
    const prompt = '需要协作时请 @{小助手|20001} 帮忙';
    await firewall.updateFirewallScope('global', { group_prompt: '全局', group_prompt_enabled: false });
    await firewall.updateFirewallScope(group, { group_prompt: prompt, group_prompt_enabled: true });
    const old = (await runtime.readRawToml()).parsed;
    const form = { ...stale, bridge: { system_prompt: '简短回答' } };
    const saved = await runtime.writeAndReloadStructured(form, true);
    assert.equal(status().group_prompt, prompt);
    assert.equal(status().group_prompt_enabled, true);
    assert.equal(runtime.configService.getEffectiveGroupConfig('22222').firewall.groupPromptEnabled, false);
    assert.equal(runtime.configService.get().bridge.systemPrompt, '简短回答');
    assert.deepEqual(saved.effective.groups, { [group]: { firewall: { group_prompt: prompt, group_prompt_enabled: true } } });

    await firewall.updateFirewallScope(group, { group_prompt: '新配置', group_prompt_enabled: false });
    await runtime.writeAndReloadStructured(old, true);
    assert.equal(status().group_prompt, '新配置');
    assert.equal(status().group_prompt_enabled, false);
    await firewall.updateFirewallScope(group, { group_prompt: '', group_prompt_enabled: true });
    await runtime.writeAndReloadStructured(old, true);
    assert.equal(status().group_prompt, '');
    await firewall.resetFirewallScopeOverride(group);
    await runtime.writeAndReloadStructured(old, true);
    assert.equal(status().group_prompt, '全局');
    assert.equal(status().group_prompt_enabled, false);

    await runtime.writeAndReloadStructured(old);
    assert.equal(status().group_prompt, prompt);
    await runtime.writeAndReloadStructured(form, true, group);
    assert.equal(status().group_prompt, '全局');
    assert.equal(firewall.getFirewallScopePipeline(group).hasOverride, false);
  } finally {
    await runtime.onModuleDestroy();
    if (prevRoot === undefined) delete process.env.SUSURO_ROOT;
    else process.env.SUSURO_ROOT = prevRoot;
    await rm(dir, { recursive: true, force: true });
  }
});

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
