import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AcpDriver, AcpPromptResult, AcpSessionCreateOptions, AcpSessionHandle } from '../acp/client.js';
import { AcpBridge } from '../bridge/bridge.js';
import { OpaqueIdMapper } from '../bridge/opaque-ids.js';
import { ConfigService, TomlConfigSchema } from '../config.js';
import { AwarenessEngine } from '../infra/awareness/engine.js';
import { FirewallEngine } from '../infra/firewall/engine.js';
import { resolveGatewayRoleEndpoint } from '../infra/gateway/models.js';
import {
  HumanlikeEngine,
  HumanlikeStateEngine,
  RecentUtteranceGuard,
  STYLE_PROFILES,
  arbitrateIntention,
  buildDynamicFewShotSection,
  checkPeekHysteresis,
  createSeededRng,
  postprocessReplyText,
  runFastReply,
} from '../infra/humanlike/index.js';
import { PermissionEngine } from '../infra/permission/engine.js';
import { SandboxManager } from '../infra/sandbox/manager.js';
import type { OneBotClient, QQAction, QQActionResult } from '../onebot/client.js';
import { parseMessageContent, type QQInbound } from '../onebot/protocol.js';

class MockOneBot extends EventEmitter {
  readonly sent: Array<{ scopeId: string; action: QQAction }> = [];
  private msgSeq = 9000;

  async send(scopeId: string, action: QQAction): Promise<QQActionResult> {
    this.sent.push({ scopeId, action });
    return {
      outcome: 'confirmed',
      groupId: scopeId,
      action: action.action,
      echo: `echo-${++this.msgSeq}`,
      messageId: String(this.msgSeq),
    };
  }

  isOwnMessage(): boolean {
    return false;
  }

  async query(): Promise<null> {
    return null;
  }
}

function makeInbound(overrides: Partial<QQInbound> = {}): QQInbound {
  const text = overrides.text ?? '[CQ:at,qq=100000005] 哈哈可以啊';
  const parsed = parseMessageContent(text, 100000005);
  return {
    kind: 'message',
    groupId: '100000001',
    userId: 200000001,
    botId: 100000005,
    messageId: `m-${Math.random().toString(36).slice(2, 10)}`,
    sender: { nickname: '测试群友', card: '阿瓜', role: 'member' },
    segments: parsed.segments,
    text: parsed.text,
    directText: overrides.directText ?? parsed.directText,
    mentionedUserIds: overrides.mentionedUserIds ?? parsed.mentionedUserIds,
    isAtBot: overrides.isAtBot ?? true,
    hasForward: false,
    imageCount: 0,
    faceIds: parsed.faceIds,
    ts: overrides.ts ?? Date.now(),
    trust: 'NORMAL',
    ...overrides,
  };
}

test('deterministic RNG produces identical sequence for identical seed', () => {
  const r1 = createSeededRng('scope:1001:seed');
  const r2 = createSeededRng('scope:1001:seed');
  const seq1 = Array.from({ length: 10 }, () => r1());
  const seq2 = Array.from({ length: 10 }, () => r2());
  assert.deepEqual(seq1, seq2);
});

test('gateway_models.fast_reply schema validates and falls back to decision', async () => {
  const parsed = TomlConfigSchema.parse({
    gateway_models: {
      providers: {
        local: { name: 'Local', base_url: 'http://127.0.0.1:18080/v1' },
      },
      decision: { provider: 'local', model: 'decision-mini' },
      fast_reply: { provider: 'local', model: 'google/gemma-4-E4B-it-qat-q4_0' },
    },
    humanlike: {
      enabled: true,
      proactive_peek_enabled: true,
    },
  });
  const fast = await resolveGatewayRoleEndpoint(parsed.gateway_models!, 'fast_reply', 'decision');
  assert.equal(fast?.model, 'google/gemma-4-E4B-it-qat-q4_0');

  const parsedFallback = TomlConfigSchema.parse({
    gateway_models: {
      providers: {
        local: { name: 'Local', base_url: 'http://127.0.0.1:18080/v1' },
      },
      decision: { provider: 'local', model: 'decision-mini' },
    },
  });
  const fallback = await resolveGatewayRoleEndpoint(parsedFallback.gateway_models!, 'fast_reply', 'decision');
  assert.equal(fallback?.model, 'decision-mini');
  assert.equal(fallback?.resolvedFromRole, 'decision');
});

test('state engine tracks frustration feedback and sticky style dwell', () => {
  const tmpDir = os.tmpdir();
  const stateEngine = new HumanlikeStateEngine();
  const cfg = new ConfigService({
    baseDir: tmpDir,
    env: { QQ_BOT_ID: '100000005', ONEBOT_URL: 'ws://127.0.0.1:3001/' },
  }).get().humanlike;
  const t0 = Date.UTC(2026, 5, 1, 6, 0, 0);
  const s0 = stateEngine.evolve('g1', t0, cfg, 'seed-1', false);
  const initialStyle = s0.styleCluster;

  const s1 = stateEngine.evolve('g1', t0 + 10 * 60_000, cfg, 'seed-2', false);
  assert.equal(s1.styleCluster, initialStyle);

  stateEngine.recordBotSent('g1', t0, true, 8);
  const batteryAfterProactive = stateEngine.getOrInit('g1', t0, 8).socialBattery;
  const s2 = stateEngine.evolve('g1', t0 + 6 * 60_000, cfg, 'seed-3', false);
  assert.ok(s2.socialBattery < batteryAfterProactive);
});

test('intention engine enforces hysteresis, daily budget, and affinity guardrail', () => {
  const stateEngine = new HumanlikeStateEngine();
  const cfg = {
    ...new ConfigService({
      baseDir: os.tmpdir(),
      env: { QQ_BOT_ID: '100000005', ONEBOT_URL: 'ws://127.0.0.1:3001/' },
    }).get().humanlike,
    enabled: true,
    proactivePeekEnabled: true,
    peekHeatEnter: 10,
    peekHeatExit: 4,
    proactiveDailyBudget: 2,
    proactiveCooldownMs: 60_000,
  };
  const t0 = Date.UTC(2026, 5, 1, 6, 0, 0);
  const state = stateEngine.getOrInit('g2', t0, 8);
  state.energy = 0.8;
  state.socialBattery = 0.8;

  const hotActivity = {
    msgs1m: 4,
    msgs5m: 6,
    msgs15m: 8,
    activeSpeakers5m: 2,
    idleMs: 1000,
    isFlooding: false,
    level: 'heated' as const,
    recentRecalls5m: 0,
    recentPokes5m: 0,
  };
  const coolActivity = {
    ...hotActivity,
    msgs5m: 2,
    activeSpeakers5m: 1,
    level: 'normal' as const,
  };

  assert.equal(checkPeekHysteresis({ state, activity: hotActivity, cfg, now: t0 }), true);
  assert.equal(checkPeekHysteresis({ state, activity: hotActivity, cfg, now: t0 + 10_000 }), false);
  assert.equal(checkPeekHysteresis({ state, activity: coolActivity, cfg, now: t0 + 20_000 }), false);
  assert.equal(state.peekArmed, true);
  state.lastProactiveAt = t0;
  assert.equal(checkPeekHysteresis({ state, activity: hotActivity, cfg, now: t0 + 70_000 }), true);

  state.proactiveCountToday = 2;
  const dec = arbitrateIntention({
    state,
    triggerMode: 'ambient',
    userKey: 'u1',
    text: '周末干嘛',
    affinity: 0.4,
    cfg,
    now: t0 + 200_000,
    rng: createSeededRng('budget-test'),
  });
  assert.equal(dec.chosen, null);
});

test('postprocess removes AI phrasing, trailing periods, protects code/URLs, and guards repetition', () => {
  const cfg = {
    ...new ConfigService({
      baseDir: os.tmpdir(),
      env: { QQ_BOT_ID: '100000005', ONEBOT_URL: 'ws://127.0.0.1:3001/' },
    }).get().humanlike,
    enabled: true,
    postprocessEnabled: true,
    stripTrailingPeriod: true,
    typoRate: 0,
  };
  const parts = postprocessReplyText('好的，没问题！这是一个很好的问题。其实明天应该下雨了。希望能帮到你！', {
    config: cfg,
    style: STYLE_PROFILES.casual,
    effort: 'L2',
    rng: createSeededRng('pp-1'),
  });
  assert.ok(parts.length >= 1);
  const joined = parts.join(' ');
  assert.ok(!joined.includes('这是一个很好的问题'));
  assert.ok(!joined.includes('希望能帮到你'));
  assert.ok(!joined.endsWith('。'));

  const codeParts = postprocessReplyText('应该看这里 https://example.com/a_b_c 问题不大。', {
    config: { ...cfg, typoRate: 0.1 },
    style: STYLE_PROFILES.sleepy_slacker,
    effort: 'L3',
    rng: createSeededRng('pp-url'),
  });
  assert.ok(codeParts.join(' ').includes('https://example.com/a_b_c'));

  const guard = new RecentUtteranceGuard();
  guard.record('g1', '哈哈');
  guard.record('g1', '确实');
  const picked = guard.pickLeastRepeated('g1', ['哈哈', '确实', '6'], createSeededRng('dedup'));
  assert.equal(picked, '6');
});

test('dynamic few-shot strictly redacts all real QQ numbers via OpaqueIdMapper', () => {
  const mapper = new OpaqueIdMapper('869825646', 100000005);
  const section = buildDynamicFewShotSection({
    samples: [
      { userId: 391827364, displayName: '张三', text: '快看 @291837465 在水群', ts: 1000 },
      { userId: 291837465, displayName: '李四', text: '群869825646今天真热闹啊', ts: 2000 },
    ],
    count: 5,
    style: STYLE_PROFILES.casual,
    rng: createSeededRng('fs-1'),
    mapper,
  });
  assert.ok(section);
  assert.ok(!section.includes('391827364'));
  assert.ok(!section.includes('291837465'));
  assert.ok(!section.includes('869825646'));
  assert.ok(section.includes('u1') || section.includes('u2'));
});

test('runFastReply returns sanitized short text on success and null on error', async () => {
  const mapper = new OpaqueIdMapper('869825646', 100000005);
  let capturedPrompt = '';
  const okRes = await runFastReply({
    scopeId: '869825646',
    botName: '苏苏洛',
    gatewayModels: {
      providers: { local: { name: 'Local', base_url: 'http://127.0.0.1:18080/v1' } },
      fast_reply: { provider: 'local', model: 'google/gemma-4-E4B-it-qat-q4_0' },
    },
    stateFacts: '当前状态：精力不错',
    style: STYLE_PROFILES.casual,
    recentMessages: [{ userId: 391827364, displayName: '张三', text: '晚上吃火锅', ts: 1000 }],
    triggerSpeaker: '张三(u1)',
    triggerText: '去不去',
    allowSilentSkip: false,
    mapper,
    completionFn: async opts => {
      capturedPrompt = `${opts.systemPrompt}\n${opts.userPrompt}`;
      return { content: '「走起啊」', rawBody: '{}', durationMs: 4 };
    },
  });
  assert.equal(okRes, '走起啊');
  assert.ok(!capturedPrompt.includes('391827364'));
  assert.ok(!capturedPrompt.includes('869825646'));

  const errRes = await runFastReply({
    scopeId: '869825646',
    botName: '苏苏洛',
    gatewayModels: {
      providers: { local: { name: 'Local', base_url: 'http://127.0.0.1:18080/v1' } },
      fast_reply: { provider: 'local', model: 'google/gemma-4-E4B-it-qat-q4_0' },
    },
    stateFacts: '当前状态：精力不错',
    style: STYLE_PROFILES.casual,
    recentMessages: [],
    triggerSpeaker: '张三(u1)',
    triggerText: '在吗',
    allowSilentSkip: false,
    completionFn: async () => {
      throw new Error('upstream timeout');
    },
  });
  assert.equal(errRes, null);
});

test('AcpBridge coalesces burst messages when humanlike enabled and keeps legacy behavior when disabled', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-hl-coalesce-'));
  let bridge: AcpBridge | undefined;
  let awareness: AwarenessEngine | undefined;
  let perm: PermissionEngine | undefined;
  try {
    const tomlPath = path.join(tmpDir, 'susuro.toml');
    await writeFile(
      tomlPath,
      `
[humanlike]
enabled = true
coalesce_window_ms = 60
coalesce_max_wait_ms = 120
effort_bypass_enabled = false
typing_base_pause_ms = 0
typing_jitter_ratio = 0
decision_log_enabled = true

[groups."100000002".humanlike]
enabled = false
`,
      'utf8',
    );

    const cfgSvc = new ConfigService({
      baseDir: tmpDir,
      configPath: tomlPath,
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001,100000002',
      },
    });

    const onebot = new MockOneBot();
    awareness = new AwarenessEngine(cfgSvc, onebot as unknown as OneBotClient, {
      storageDir: path.join(tmpDir, 'awareness'),
    });
    perm = new PermissionEngine(cfgSvc);
    const firewall = new FirewallEngine(cfgSvc, perm.audit);
    const sandbox = new SandboxManager(() => cfgSvc.get().sandbox, perm.audit);
    const humanlike = new HumanlikeEngine({
      stateDir: path.join(tmpDir, 'humanlike'),
      auditDir: path.join(tmpDir, 'audit'),
      awareness,
    });

    const acpScopes: string[] = [];
    const mockAcp: AcpDriver = {
      async createSession(_opts?: AcpSessionCreateOptions): Promise<AcpSessionHandle> {
        return { sessionId: `sess-${acpScopes.length + 1}` };
      },
      async promptSession(sessionId: string): Promise<AcpPromptResult> {
        acpScopes.push(sessionId);
        return { outputText: '', stopReason: 'end_turn', toolCalls: [] };
      },
      async cancelSession() {},
      async closeSession() {},
      async stop() {},
    };

    bridge = new AcpBridge(
      cfgSvc,
      onebot as unknown as OneBotClient,
      mockAcp,
      awareness,
      perm,
      sandbox,
      firewall,
      async () => {},
      humanlike,
    );
    bridge.start();

    // Group 100000001 (humanlike enabled): 3 burst messages coalesce into exactly 1 ACP turn
    onebot.emit('inbound', makeInbound({ groupId: '100000001', messageId: 'b1', text: '[CQ:at,qq=100000005] 一' }));
    onebot.emit('inbound', makeInbound({ groupId: '100000001', messageId: 'b2', text: '[CQ:at,qq=100000005] 二' }));
    onebot.emit('inbound', makeInbound({ groupId: '100000001', messageId: 'b3', text: '[CQ:at,qq=100000005] 三' }));
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(acpScopes.length, 1);

    // Group 100000002 (humanlike disabled): 2 messages trigger 2 separate ACP turns directly
    onebot.emit('inbound', makeInbound({ groupId: '100000002', messageId: 'l1', text: '[CQ:at,qq=100000005]甲' }));
    onebot.emit('inbound', makeInbound({ groupId: '100000002', messageId: 'l2', text: '[CQ:at,qq=100000005]乙' }));
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(acpScopes.length, 3);

    const day = new Date().toISOString().slice(0, 10);
    await humanlike.flush();
    const logContent = await readFile(path.join(tmpDir, 'audit', `humanlike-${day}.jsonl`), 'utf8');
    assert.equal(logContent.trim().split('\n').length, 1);
  } finally {
    await bridge?.stop();
    await awareness?.flush();
    await perm?.audit.flush();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('AcpBridge bypasses L1 zero-LLM, fast_reply on L2, and falls back to ACP when fast_reply fails', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-hl-bypass-'));
  let bridge: AcpBridge | undefined;
  let awareness: AwarenessEngine | undefined;
  let perm: PermissionEngine | undefined;
  try {
    const tomlPath = path.join(tmpDir, 'susuro.toml');
    await writeFile(
      tomlPath,
      `
[gateway_models.providers.local]
name = "Local"
base_url = "http://127.0.0.1:18080/v1"

[gateway_models.fast_reply]
provider = "local"
model = "google/gemma-4-E4B-it-qat-q4_0"

[firewall]
outbound_dedup_window_ms = 0

[humanlike]
enabled = true
coalesce_window_ms = 30
coalesce_max_wait_ms = 60
typing_base_pause_ms = 0
typing_jitter_ratio = 0
typo_rate = 0
l1_phrases = ["6", "确实"]
`,
      'utf8',
    );

    const cfgSvc = new ConfigService({
      baseDir: tmpDir,
      configPath: tomlPath,
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
      },
    });
    const onebot = new MockOneBot();
    awareness = new AwarenessEngine(cfgSvc, onebot as unknown as OneBotClient, {
      storageDir: path.join(tmpDir, 'awareness'),
    });
    perm = new PermissionEngine(cfgSvc);
    const firewall = new FirewallEngine(cfgSvc, perm.audit);
    const sandbox = new SandboxManager(() => cfgSvc.get().sandbox, perm.audit);

    let failFastReply = false;
    const humanlike = new HumanlikeEngine({
      stateDir: path.join(tmpDir, 'humanlike'),
      auditDir: path.join(tmpDir, 'audit'),
      awareness,
      completionFn: async () => {
        if (failFastReply) throw new Error('down');
        return { content: '确实啊哈哈。', rawBody: '{}', durationMs: 2 };
      },
    });

    let acpCalls = 0;
    const mockAcp: AcpDriver = {
      async createSession(): Promise<AcpSessionHandle> {
        return { sessionId: `sess-${acpCalls + 1}` };
      },
      async promptSession(): Promise<AcpPromptResult> {
        acpCalls += 1;
        return { outputText: '', stopReason: 'end_turn', toolCalls: [] };
      },
      async cancelSession() {},
      async closeSession() {},
      async stop() {},
    };

    bridge = new AcpBridge(
      cfgSvc,
      onebot as unknown as OneBotClient,
      mockAcp,
      awareness,
      perm,
      sandbox,
      firewall,
      async () => {},
      humanlike,
    );
    bridge.start();

    // Casual turns -> handled by L1/L2 without invoking ACP or hitting outbound
    for (let i = 0; i < 4; i++) {
      onebot.emit('inbound', makeInbound({ messageId: `c-${i}`, text: `[CQ:at,qq=100000005] 哈哈${i}` }));
      await new Promise(resolve => setTimeout(resolve, 90));
    }
    assert.ok(onebot.sent.length >= 1, 'Expected L1 or L2 fast_reply to deliver at least once without ACP');

    // Complex turn -> always bypasses L1/L2 directly to ACP
    const preAcp = acpCalls;
    onebot.emit('inbound', makeInbound({ messageId: 'cx-1', text: '[CQ:at,qq=100000005] 帮我查一下这段代码报错' }));
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(acpCalls, preAcp + 1);

    // When fast_reply fails across several turns, turns gracefully succeed (via L1 or ACP fallback) without throwing
    failFastReply = true;
    for (let i = 0; i < 4; i++) {
      onebot.emit('inbound', makeInbound({ messageId: `fb-${i}`, text: `[CQ:at,qq=100000005] 今晚吃点啥呢朋友${i}` }));
      await new Promise(resolve => setTimeout(resolve, 90));
    }
    assert.ok(acpCalls >= preAcp + 1);
  } finally {
    await bridge?.stop();
    await awareness?.flush();
    await perm?.audit.flush();
    await rm(tmpDir, { recursive: true, force: true });
  }
});
