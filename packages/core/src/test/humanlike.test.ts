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
  STYLE_PROFILES,
  arbitrateIntention,
  buildDynamicFewShotSection,
  checkPeekHysteresis,
  createSeededRng,
  pickEffort,
  postprocessReplyText,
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

  isOwnMessage(_scopeId: string, _messageId: string): boolean {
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
    replyToMsgId: parsed.replyToMsgId,
    mentionedUserIds: overrides.mentionedUserIds ?? parsed.mentionedUserIds,
    isAtBot: parsed.isAtBot,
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

test('retired short reply settings are ignored when loading existing configuration', async () => {
  const parsed = TomlConfigSchema.parse({
    gateway_models: {
      providers: {
        local: { name: 'Local', base_url: 'http://127.0.0.1:18080/v1' },
      },
      decision: { provider: 'local', model: 'decision-mini' },
      fast_reply: { provider: 'removed-provider', model: 'retired-model' },
    },
    humanlike: { enabled: true, l1_phrases: ['草'], l2_fast_model_enabled: true },
    groups: { '100000001': { humanlike: { l1_phrases: ['6'], l2_fast_model_enabled: false } } },
  });
  assert.equal(Object.hasOwn(parsed.gateway_models!, 'fast_reply'), false);
  assert.deepEqual(parsed.humanlike, { enabled: true });
  assert.deepEqual(parsed.groups?.['100000001']?.humanlike, {});
  assert.equal((await resolveGatewayRoleEndpoint(parsed.gateway_models!, 'decision'))?.model, 'decision-mini');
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

test('casual effort sampling allows ACP replies and optional silence', () => {
  const cfg = new ConfigService({
    baseDir: os.tmpdir(),
    env: { QQ_BOT_ID: '100000005', ONEBOT_URL: 'ws://127.0.0.1:3001/' },
  }).get().humanlike;
  const state = new HumanlikeStateEngine().getOrInit('g1', Date.UTC(2026, 5, 1, 6), 8);
  const params = {
    cfg: { ...cfg, effortBypassEnabled: true },
    state,
    userKey: 'u1',
    text: '周末去哪儿？',
    hasAttachments: false,
    isPrivate: false,
  };
  const sample = (allowSilentSkip: boolean) => new Set(Array.from({ length: 100 }, (_, index) => pickEffort({
    ...params,
    allowSilentSkip,
    rng: () => index / 100,
  })));

  assert.deepEqual(sample(true), new Set(['L0', 'L2', 'L3']));
  assert.deepEqual(sample(false), new Set(['L2', 'L3']));
});

test('postprocess removes AI phrasing and trailing periods while protecting URLs', () => {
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
  assert.match(codeParts.join(' '), /https:\/\/example\.com\/a_b_c/u);

  // Regression: comma-containing clauses must NEVER be split mid-sentence with a dangling comma
  const commaParts = postprocessReplyText('你今天就两件事：喊冷，然后被 Susuro 那张密密麻麻的图谱看懵了。', {
    config: cfg,
    style: { ...STYLE_PROFILES.hyper_talker, splitProb: 1 },
    effort: 'L3',
    rng: createSeededRng('pp-comma'),
  });
  assert.equal(commaParts.length, 1);
  assert.equal(commaParts[0]!.endsWith('，'), false);
  assert.ok(commaParts[0]!.includes('喊冷，然后被 Susuro'));

  // Regression: complete sentences may split on sentence-ending punctuation without ASCII space noise
  const twoSentenceParts = postprocessReplyText('DP-VR 延迟已经好了，这个不用担心。另外你发现服务端抢占了采集卡。', {
    config: cfg,
    style: { ...STYLE_PROFILES.hyper_talker, splitProb: 1 },
    effort: 'L3',
    rng: createSeededRng('pp-two-sentences'),
  });
  assert.equal(twoSentenceParts.length, 2);
  assert.equal(twoSentenceParts[0], 'DP-VR 延迟已经好了，这个不用担心');
  assert.equal(twoSentenceParts[1], '另外你发现服务端抢占了采集卡');

  // Regression: bridge MCP send_message calls set allowDestructiveTransforms=false, never splitting or injecting typos
  const mcpParts = postprocessReplyText('你也聊了 MiniMax M4 怎么用 SSD 读 KV 缓存，还说它比 Kimi 便宜。', {
    config: { ...cfg, typoRate: 0.1 },
    style: { ...STYLE_PROFILES.hyper_talker, splitProb: 1 },
    effort: 'L3',
    rng: createSeededRng('pp-mcp'),
    allowDestructiveTransforms: false,
  });
  assert.equal(mcpParts.length, 1);
  assert.equal(mcpParts[0], '你也聊了 MiniMax M4 怎么用 SSD 读 KV 缓存，还说它比 Kimi 便宜');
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

    // Group 100000001: 3 wake-word messages coalesce into exactly 1 ACP turn.
    onebot.emit('inbound', makeInbound({ groupId: '100000001', messageId: 'b1', text: '苏苏洛 一' }));
    onebot.emit('inbound', makeInbound({ groupId: '100000001', messageId: 'b2', text: '苏苏洛 二' }));
    onebot.emit('inbound', makeInbound({ groupId: '100000001', messageId: 'b3', text: '苏苏洛 三' }));
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(acpScopes.length, 1);

    // Group 100000002: 2 wake-word messages trigger separate ACP turns with humanlike disabled.
    onebot.emit('inbound', makeInbound({ groupId: '100000002', messageId: 'l1', text: '苏苏洛 甲' }));
    onebot.emit('inbound', makeInbound({ groupId: '100000002', messageId: 'l2', text: '苏苏洛 乙' }));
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

test('AcpBridge routes accepted humanlike turns through the main ACP and skips L0', async t => {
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

[awareness]
ambient_enabled = true
ambient_keywords = ["徒步"]

[humanlike]
enabled = true
proactive_peek_enabled = true
coalesce_window_ms = 30
coalesce_max_wait_ms = 60
typing_base_pause_ms = 0
typing_jitter_ratio = 0
typo_rate = 0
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

    const humanlike = new HumanlikeEngine({
      stateDir: path.join(tmpDir, 'humanlike'),
      auditDir: path.join(tmpDir, 'audit'),
      awareness,
    });

    const planTurn = humanlike.planTurn.bind(humanlike);
    const planner = t.mock.method(humanlike, 'planTurn');
    const logDecision = t.mock.method(humanlike, 'logDecision');
    const start = Date.now();
    const cases = [
      { effort: 'L2', triggerMode: 'name_mention', text: '那去哪吃', ts: start, proactiveCount: 0 },
      { effort: 'L3', triggerMode: 'ambient', text: '聊聊周末徒步', ts: start + 1000, proactiveCount: 1 },
      { effort: 'L4', triggerMode: 'peek_hot_chat', text: '周日下午还有活动', ts: start + 2000, proactiveCount: 2 },
      { effort: 'L0', triggerMode: 'peek_hot_chat', text: '下周也有人报名', ts: start + 3000, proactiveCount: 2 },
    ] as const;
    t.mock.method(humanlike, 'evaluateProactivePeek').mock.mockImplementation(async ({ now }) => (
      cases.some(turn => turn.ts === now && turn.triggerMode === 'peek_hot_chat')
    ));
    let effort: 'L0' | 'L2' | 'L3' | 'L4' = 'L2';
    planner.mock.mockImplementation(async input => ({
      ...await planTurn(input),
      effort,
    }));

    const prompts: string[] = [];
    const mockAcp: AcpDriver = {
      async createSession(): Promise<AcpSessionHandle> {
        return { sessionId: 'main-acp' };
      },
      async promptSession(_sessionId, prompt): Promise<AcpPromptResult> {
        prompts.push(prompt);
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

    onebot.emit('inbound', makeInbound({ messageId: 'context-1', text: '火锅店今晚关门了', ts: start - 1000 }));
    let expectedPrompts = 0;
    for (const [index, turn] of cases.entries()) {
      effort = turn.effort;
      if (effort !== 'L0') expectedPrompts++;
      onebot.emit('inbound', makeInbound({
        messageId: String(2001 + index),
        text: turn.triggerMode === 'name_mention' ? `苏苏洛 ${turn.text}` : turn.text,
        ts: turn.ts,
      }));
      for (let attempt = 0; attempt < 50 && (logDecision.mock.callCount() <= index || prompts.length < expectedPrompts); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal(planner.mock.callCount(), index + 1);
      assert.equal(planner.mock.calls[index]!.arguments[0].triggerMode, turn.triggerMode);
      assert.equal(logDecision.mock.calls[index]!.arguments[0].bypass, effort === 'L0' ? 'l0_drop' : 'none');
      assert.equal(prompts.length, expectedPrompts);
      if (effort !== 'L0') assert.ok(prompts.at(-1)!.includes(turn.text));
      const state = humanlike.states.getOrInit('100000001', Date.now(), cfgSvc.get().humanlike.timezoneOffsetHours);
      assert.equal(state.proactiveCountToday, turn.proactiveCount);
    }
    assert.match(prompts[0]!, /火锅店今晚关门了/u);
    assert.equal(onebot.sent.filter(entry => entry.action.action === 'send_group_msg').length, 0);
  } finally {
    await bridge?.stop();
    await awareness?.flush();
    await perm?.audit.flush();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('AcpBridge sends explicit mentions and quoted replies directly to ACP with humanlike enabled', async t => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-hl-explicit-'));
  let bridge: AcpBridge | undefined;
  let awareness: AwarenessEngine | undefined;
  let perm: PermissionEngine | undefined;
  try {
    const tomlPath = path.join(tmpDir, 'susuro.toml');
    await writeFile(tomlPath, `
[bridge]
group_reply_triggers = true

[humanlike]
enabled = true
effort_bypass_enabled = true
coalesce_window_ms = 60
coalesce_max_wait_ms = 120
typing_base_pause_ms = 0
typing_jitter_ratio = 0
`, 'utf8');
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
    t.mock.method(onebot, 'isOwnMessage', (scopeId: string, messageId: string) => (
      scopeId === '100000001' && messageId === '9001'
    ));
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
    const planTurn = humanlike.planTurn.bind(humanlike);
    const planner = t.mock.method(humanlike, 'planTurn');
    planner.mock.mockImplementation(async input => ({
      ...await planTurn(input),
      effort: 'L0',
    }));
    const prompts: string[] = [];
    const mockAcp: AcpDriver = {
      async createSession(): Promise<AcpSessionHandle> {
        return { sessionId: 'main-acp' };
      },
      async promptSession(_sessionId, prompt): Promise<AcpPromptResult> {
        prompts.push(prompt);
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

    onebot.emit('inbound', makeInbound({ messageId: '1001', text: '法院允许这起诉讼继续审理' }));
    onebot.emit('inbound', makeInbound({ messageId: '1002', text: '苏苏洛 这条新闻你看了吗' }));
    onebot.emit('inbound', makeInbound({ messageId: '1003', text: '[CQ:at,qq=100000005] 最后怎么判的？' }));
    onebot.emit('inbound', makeInbound({ messageId: '1004', text: '[CQ:reply,id=9001] 后来有新进展吗？' }));

    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(planner.mock.callCount(), 0);
    assert.equal(prompts.length, 2);
    assert.match(prompts[0]!, /法院允许这起诉讼继续审理/u);
    assert.match(prompts[0]!, /这条新闻你看了吗/u);
    assert.match(prompts[0]!, /最后怎么判的？/u);
  } finally {
    await bridge?.stop();
    await awareness?.flush();
    await perm?.audit.flush();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('HumanlikeEngine computeTypingDelayMs avoids gasping pauses on long messages and tightens burst follow-ups', () => {
  const cfg = new ConfigService({
    baseDir: os.tmpdir(),
    env: { QQ_BOT_ID: '100000005', ONEBOT_URL: 'ws://127.0.0.1:3001/' },
  }).get().humanlike;
  const engine = new HumanlikeEngine();

  const firstBubble = engine.computeTypingDelayMs('757063076', 35, cfg, 'pace-seed-1');
  assert.ok(firstBubble >= 450 && firstBubble <= 2600, `expected <=2600ms, got ${firstBubble}`);

  const burstFollowUp = engine.computeTypingDelayMs('757063076', 35, cfg, 'pace-seed-2', { isBurstFollowUp: true });
  assert.ok(burstFollowUp >= 350 && burstFollowUp <= 1800, `expected <=1800ms, got ${burstFollowUp}`);

  const disabledDelay = engine.computeTypingDelayMs('757063076', 35, { ...cfg, typingBasePauseMs: 0 }, 'pace-seed-3');
  assert.equal(disabledDelay, 0);
});
