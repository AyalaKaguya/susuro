import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConfigService, FirewallEngine, HumanlikeEngine } from '@susuro/core';
import { FirewallConsoleService } from './firewall-console.service.js';
import { HumanlikeConsoleService } from './humanlike-console.service.js';
import type { SusuroRuntimeService } from './susuro-runtime.service.js';

test('HumanlikeConsoleService summarizes per-group overrides, models, and filters decision logs safely', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-hl-console-'));
  try {
    const auditDir = path.join(tmpDir, 'audit');
    const stateDir = path.join(tmpDir, 'humanlike');
    await mkdir(auditDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });

    const tomlPath = path.join(tmpDir, 'susuro.toml');
    await writeFile(
      tomlPath,
      `
[permissions]
audit_enabled = true
audit_dir = ${JSON.stringify(auditDir)}

[gateway_models.providers.gemma-e4b-local]
name = "Local Gemma"
base_url = "http://127.0.0.1:18080/v1"

[gateway_models.fast_reply]
provider = "gemma-e4b-local"
model = "google/gemma-4-E4B-it-qat-q4_0"

[humanlike]
enabled = true
proactive_peek_enabled = true
bot_name = "苏苏洛"

[groups."757063076".humanlike]
enabled = false
`,
      'utf8',
    );

    const configService = new ConfigService({
      baseDir: tmpDir,
      configPath: tomlPath,
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '869825646,757063076',
      },
    });
    const humanlike = new HumanlikeEngine({ stateDir, auditDir });
    const today = new Date().toISOString().slice(0, 10);
    await writeFile(
      path.join(auditDir, `humanlike-${today}.jsonl`),
      [
        JSON.stringify({ ts: 1000, scopeId: '869825646', seed: 's1', triggerMode: 'explicit', mode: 'chatting', style: 'casual', effort: 'L1', intention: 'direct_reply', utility: 0.95, bypass: 'l1_pool', delayMs: 800 }),
        JSON.stringify({ ts: 2000, scopeId: '869825646', seed: 's2', triggerMode: 'explicit', mode: 'chatting', style: 'casual', effort: 'L2', intention: 'direct_reply', utility: 0.95, bypass: 'l2_fast_reply', delayMs: 1200 }),
        JSON.stringify({ ts: 3000, scopeId: '733600643', seed: 's3', triggerMode: 'ambient', mode: 'lurking', style: 'cold', effort: 'L0', intention: null, utility: null, bypass: 'l0_drop', delayMs: 0 }),
      ].join('\n') + '\n',
      'utf8',
    );

    const mockRuntime = {
      configService,
      humanlike,
      awareness: { roster: { getRoster: () => undefined } },
      directory: { listGroups: () => [{ groupId: 869825646, groupName: '测试群' }] },
    } as unknown as SusuroRuntimeService;

    const svc = new HumanlikeConsoleService(mockRuntime);
    const status = await svc.getStatus();
    assert.equal(status.globalEnabled, true);
    assert.equal(status.fastReplyModel, 'google/gemma-4-E4B-it-qat-q4_0');
    assert.equal(status.enabledGroupCount, 1);
    assert.equal(status.totalGroupCount, 2);
    assert.equal(status.todaySummary.total, 3);
    assert.equal(status.todaySummary.l1_pool, 1);
    assert.equal(status.todaySummary.l2_fast_reply, 1);
    assert.equal(status.todaySummary.l0_drop, 1);

    const testGroup = status.scopes.find(s => s.scopeId === '869825646');
    const coolapkGroup = status.scopes.find(s => s.scopeId === '757063076');
    assert.equal(testGroup?.enabled, true);
    assert.equal(testGroup?.groupName, '测试群');
    assert.equal(coolapkGroup?.enabled, false);
    assert.equal(coolapkGroup?.hasGroupOverride, true);

    const filtered = await svc.readDecisions({ date: today, scopeId: '869825646', bypass: 'l2_fast_reply' });
    assert.equal(filtered.items.length, 1);
    assert.equal(filtered.items[0]?.seed, 's2');

    // Path traversal or invalid date safely returns empty without throwing
    const badDate = await svc.readDecisions({ date: '../../etc/passwd' });
    assert.equal(badDate.selectedDate, null);
    assert.equal(badDate.items.length, 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('FirewallConsoleService exposes humanlike as non-firewall stage 11 and reflects group overrides & private bypass', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-fw-hl-'));
  try {
    const tomlPath = path.join(tmpDir, 'susuro.toml');
    await writeFile(
      tomlPath,
      `
[qq]
private_enabled = true

[firewall]
allow_private = true
allow_friend_private = true

[gateway_models.providers.gemma-e4b-local]
name = "Local Gemma"
base_url = "http://127.0.0.1:18080/v1"

[gateway_models.fast_reply]
provider = "gemma-e4b-local"
model = "google/gemma-4-E4B-it-qat-q4_0"

[humanlike]
enabled = true
proactive_peek_enabled = true
bot_name = "苏苏洛"

[groups."757063076".humanlike]
enabled = false
`,
      'utf8',
    );

    const configService = new ConfigService({
      baseDir: tmpDir,
      configPath: tomlPath,
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '869825646,757063076',
      },
    });
    const firewall = new FirewallEngine(configService);
    const humanlike = new HumanlikeEngine({});
    const mockRuntime = {
      configService,
      firewall,
      humanlike,
      permission: { resolveRole: () => 'member' },
      bridge: { getLoopStatus: () => ({ busy: false, hasPrimarySession: false, turnCount: 0 }) },
      awareness: { roster: { getRoster: () => undefined } },
      getMemoryPipelineBadges: () => [],
    } as unknown as SusuroRuntimeService;

    const fwSvc = new FirewallConsoleService(mockRuntime);

    const enabledPipeline = fwSvc.getFirewallScopePipeline('869825646');
    const hlStageEnabled = enabledPipeline.stages.find(s => s.stageId === 'humanlike');
    const downstreamEnabled = enabledPipeline.stages.find(s => s.stageId === 'agent_downstream');
    assert.equal(hlStageEnabled?.order, 11);
    assert.equal(downstreamEnabled?.order, 12);
    assert.equal(hlStageEnabled?.isFirewallStage, false);
    assert.equal(hlStageEnabled?.editable, true);
    assert.equal(hlStageEnabled?.enabled, true);
    assert.equal(hlStageEnabled?.hasOverride, false);

    const overriddenPipeline = fwSvc.getFirewallScopePipeline('757063076');
    const hlStageOverridden = overriddenPipeline.stages.find(s => s.stageId === 'humanlike');
    assert.equal(hlStageOverridden?.hasOverride, true);
    assert.equal(hlStageOverridden?.enabled, false);
    assert.equal(overriddenPipeline.hasOverride, false);

    const privatePipeline = fwSvc.getFirewallScopePipeline('private');
    const hlStagePrivate = privatePipeline.stages.find(s => s.stageId === 'humanlike');
    assert.equal(hlStagePrivate?.enabled, false);

    const simEnabled = fwSvc.simulateFirewallPipeline({ scopeId: '869825646', text: 'hello' });
    const simHlEnabled = simEnabled.stages.find(s => s.stageId === 'humanlike');
    assert.equal(simHlEnabled?.status, 'pass');
    assert.equal(simHlEnabled?.reason, 'humanlike_active');

    const simOverridden = fwSvc.simulateFirewallPipeline({ scopeId: '757063076', text: 'hello' });
    const simHlOverridden = simOverridden.stages.find(s => s.stageId === 'humanlike');
    assert.equal(simHlOverridden?.status, 'skipped');
    assert.equal(simHlOverridden?.reason, 'humanlike_disabled');

    const simPrivateBlocked = fwSvc.simulateFirewallPipeline({ scopeId: 'private', text: 'hello' });
    const simHlPrivateBlocked = simPrivateBlocked.stages.find(s => s.stageId === 'humanlike');
    assert.equal(simHlPrivateBlocked?.status, 'not_reached');
    assert.equal(simHlPrivateBlocked?.reason, 'blocked_upstream');

    const simPrivate = fwSvc.simulateFirewallPipeline({ scopeId: 'private', privateSubType: 'friend', text: 'hello' });
    const simHlPrivate = simPrivate.stages.find(s => s.stageId === 'humanlike');
    assert.equal(simHlPrivate?.status, 'skipped');
    assert.equal(simHlPrivate?.reason, 'private_bypass');
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
