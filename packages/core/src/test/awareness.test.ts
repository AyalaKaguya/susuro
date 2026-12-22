import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AwarenessEngine } from '../infra/awareness/engine.js';
import type { RosterQueryClient } from '../infra/awareness/roster.js';
import { ConfigService } from '../infra/config/service.js';
import type { QQInbound } from '../onebot/protocol.js';

function msg(overrides: Partial<QQInbound> = {}): QQInbound {
  return {
    kind: 'message',
    groupId: '100000001',
    userId: 100000004,
    botId: 100000005,
    messageId: String(Math.floor(Math.random() * 1_000_000) + 10),
    segments: [{ type: 'text', data: { text: '你好' } }],
    text: '你好',
    directText: '你好',
    mentionedUserIds: [],
    isAtBot: false,
    hasForward: false,
    imageCount: 0,
    faceIds: [],
    ts: 1_700_000_000_000,
    trust: 'HIGH',
    ...overrides,
  };
}

test('name mentions wake a quiet evaluation and select a persona from actual message text', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-wake-'));
  try {
    const configPath = path.join(dir, 'susuro.toml');
    await writeFile(configPath, `
[awareness]
ambient_enabled = false
persona_wake_words = [
  { word = "苏苏洛", persona = "温和的助理" },
  { word = "苏苏洛医生", persona = "耐心的健康科普助理" }
]
[groups."222".awareness]
wake_words = []
persona_wake_words = []
[groups."333"]
read_only = true
`, 'utf8');
    const cfgSvc = new ConfigService({
      baseDir: dir, configPath,
      env: { ONEBOT_URL: 'ws://127.0.0.1:3001/', QQ_BOT_ID: '100000005', QQ_GROUP_IDS: '100000001,222,333' },
    });
    const awareness = new AwarenessEngine(cfgSvc);
    const decide = (directText: string, extra: Partial<QQInbound> = {}) => awareness.evaluateIntervention(
      msg({ text: directText, directText, ...extra }), { isReplyToBot: false },
    );
    const plain = decide('ＳＵＳＵＲＯ看看这个');
    assert.equal(plain.mode, 'name_mention');
    assert.equal(plain.allowSilentSkip, true);
    assert.deepEqual(plain.wakeWord, { word: 'susuro' });
    assert.equal(decide('提到苏苏洛医生了').wakeWord?.persona, '耐心的健康科普助理');
    assert.equal(decide('苏苏洛医生帮忙', { isAtBot: true }).mode, 'explicit');
    assert.equal(decide('苏苏洛医生帮忙', { isAtBot: true }).wakeWord?.persona, '耐心的健康科普助理');
    assert.equal(decide('xsusuro123').trigger, false);
    assert.equal(decide('https://susuro.example.com susuro@example.com').trigger, false);
    assert.equal(decide('', { text: '[表情:苏苏洛]' }).trigger, false);
    assert.equal(decide('susuro', { mentionedUserIds: [999] }).mode, 'name_mention');
    assert.equal(decide('susuro', { groupId: '222' }).trigger, false);
    assert.equal(decide('susuro', { groupId: '333' }).reason, 'read_only_group');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('AwarenessEngine tracks roster, reply chains, flood detection, and controlled proactive intervention', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-aware-'));
  try {
    const cfgSvc = new ConfigService({
      baseDir: tmpDir,
      configPath: path.join(tmpDir, 'nonexistent.toml'),
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
      },
    });

    const mockQuery: RosterQueryClient = {
      async query<T = unknown>(action: string): Promise<T | undefined> {
        if (action === 'get_group_info') {
          return { group_name: '测试群', member_count: 4 } as T;
        }
        if (action === 'get_group_member_list') {
          return [
            { user_id: 100000003, nickname: '演示群主', card: '', role: 'owner' },
            { user_id: 100000004, nickname: '演示管理员', card: '', role: 'admin' },
          ] as T;
        }
        return undefined;
      },
    };

    const awareness = new AwarenessEngine(cfgSvc, mockQuery);
    const t0 = 1_700_000_000_000;
    await awareness.refreshRosterIfNeeded('100000001', t0);
    assert.equal(awareness.roster.getDisplayLabel('100000001', 100000003), '演示群主(群主)');
    assert.equal(awareness.roster.getDisplayLabel('100000001', 100000004), '演示管理员(管理员)');

    // Build reply chain m1 -> m2
    const m1 = msg({ messageId: 'm1', userId: 100000003, text: '今晚跑测试吗', directText: '今晚跑测试吗', ts: t0 });
    const m2 = msg({ messageId: 'm2', userId: 100000004, text: '准备跑了', directText: '准备跑了', replyToMsgId: 'm1', ts: t0 + 1000 });
    awareness.ingest(m1);
    awareness.ingest(m2);

    const m3 = msg({
      messageId: 'm3',
      userId: 100000004,
      isAtBot: true,
      text: '/help 看下现状',
      directText: '/help 看下现状',
      replyToMsgId: 'm2',
      ts: t0 + 2000,
    });
    awareness.ingest(m3);

    const snap = awareness.buildSnapshot('100000001', m3, t0 + 2000);
    assert.equal(snap.replyChain.length, 2);
    assert.ok(snap.formattedSection.includes('测试群'));
    assert.ok(snap.formattedSection.includes('演示管理员(管理员)'));

    // Slash text is NOT treated specially; @bot triggers explicit mode
    const explicitDecision = awareness.evaluateIntervention(m3, { isReplyToBot: false, now: t0 + 2000 });
    assert.equal(explicitDecision.trigger, true);
    assert.equal(explicitDecision.mode, 'explicit');

    // Follow-up window within 45s after bot reply
    awareness.recordBotReply('100000001', 'bot-1', 100000004, '好的', t0 + 3000);
    const followUpMsg = msg({
      messageId: 'm4',
      userId: 100000004,
      text: '那接下来怎么看日志？',
      directText: '那接下来怎么看日志？',
      ts: t0 + 10_000,
    });
    awareness.ingest(followUpMsg);
    const followUpDecision = awareness.evaluateIntervention(followUpMsg, { isReplyToBot: false, now: t0 + 10_000 });
    assert.equal(followUpDecision.trigger, true);
    assert.equal(followUpDecision.mode, 'follow_up');
    assert.equal(followUpDecision.allowSilentSkip, true);

    // Mentioning another user does NOT trigger follow-up
    const atOther = msg({
      messageId: 'm5',
      userId: 100000004,
      mentionedUserIds: [100000003],
      text: '@100000003 你看看',
      directText: '你看看',
      ts: t0 + 12_000,
    });
    assert.equal(awareness.evaluateIntervention(atOther, { isReplyToBot: false, now: t0 + 12_000 }).trigger, false);

    // Flooding suppresses proactive follow-up
    for (let i = 0; i < 30; i++) {
      awareness.ingest(msg({ messageId: `flood-${i}`, userId: 99999 + i, ts: t0 + 15_000 + i * 100 }));
    }
    const afterFlood = msg({ messageId: 'm6', userId: 100000004, text: '还在吗？', directText: '还在吗？', ts: t0 + 20_000 });
    const floodDecision = awareness.evaluateIntervention(afterFlood, { isReplyToBot: false, now: t0 + 20_000 });
    assert.equal(floodDecision.trigger, false);
    assert.equal(floodDecision.reason, 'flood_suppressed');
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('AwarenessEngine builds timeline, speaker stats, topics, reply threads, and hydrates history', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-aware-hist-'));
  try {
    const storageDir = path.join(tmpDir, 'awareness');
    const cfgSvc = new ConfigService({
      baseDir: tmpDir,
      configPath: path.join(tmpDir, 'nonexistent.toml'),
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
      },
    });

    const t0 = 1_700_000_000_000;
    const mockQuery: RosterQueryClient = {
      async query<T = unknown>(action: string): Promise<T | undefined> {
        if (action === 'get_group_info') {
          return { group_name: '测试群', member_count: 4 } as T;
        }
        if (action === 'get_group_member_list') {
          return [
            { user_id: 100000003, nickname: '演示群主', role: 'owner' },
            { user_id: 100000004, nickname: '演示管理员', role: 'admin' },
          ] as T;
        }
        if (action === 'get_group_msg_history') {
          return {
            messages: [
              {
                message_id: 100,
                user_id: 100000003,
                time: Math.floor((t0 - 10_000) / 1000),
                sender: { user_id: 100000003, nickname: '演示群主', role: 'owner' },
                message: [{ type: 'text', data: { text: '控制台 部署 完成了吗？' } }],
              },
            ],
          } as T;
        }
        return undefined;
      },
    };

    const awareness = new AwarenessEngine(cfgSvc, mockQuery, { storageDir });
    await awareness.refreshRosterIfNeeded('100000001', t0);
    await awareness.hydrateGroupHistory('100000001', 40);

    awareness.ingest(msg({
      messageId: '101',
      userId: 100000004,
      text: '控制台 已经同步到测试服务器，正在看日志',
      directText: '控制台 已经同步到测试服务器，正在看日志',
      replyToMsgId: '100',
      ts: t0 + 1000,
    }));
    awareness.recordBotReply('100000001', '102', 100000004, '收到，控制台服务在线', t0 + 2000);
    awareness.ingest(msg({
      messageId: '103',
      userId: 100000004,
      text: '一条撤回消息',
      directText: '一条撤回消息',
      ts: t0 + 3000,
    }));
    awareness.ingest(msg({
      kind: 'recall',
      messageId: '103',
      userId: 100000004,
      text: '',
      directText: '',
      ts: t0 + 4000,
    }));

    const timeline = awareness.getTimeline('100000001', 50);
    assert.ok(timeline.some(e => e.messageId === '100' && e.displayName === '演示群主'));
    const replyItem = timeline.find(e => e.messageId === '101');
    assert.ok(replyItem?.replyPreview);
    assert.equal(replyItem.replyPreview.messageId, '100');
    assert.ok(timeline.some(e => e.messageId === '102' && e.isBot && e.kind === 'bot_reply'));
    assert.equal(timeline.find(e => e.messageId === '103' && e.kind === 'message')?.recalled, true);

    const speakers = awareness.getSpeakerStats('100000001');
    assert.ok(speakers.some(s => s.userId === 100000004 && s.messageCount >= 2));

    const topics = awareness.extractTopics('100000001', 5);
    assert.ok(topics.some(t => t.term.includes('控制台')));

    const threads = awareness.extractThreads('100000001', 5);
    assert.equal(threads.length, 1);
    assert.equal(threads[0]!.rootMessageId, '100');
    assert.equal(threads[0]!.replyCount, 1);

    const digest = awareness.buildConversationDigest('100000001');
    assert.ok(digest.headline.length > 0);
    assert.equal(digest.botReplyCount, 1);
    assert.ok(digest.recentQuestionCount >= 1);
    await awareness.flush();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('history hydration restores lost media markers without restoring recalled messages', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-aware-media-'));
  try {
    const cfg = new ConfigService({ baseDir: dir, env: { ONEBOT_URL: 'ws://127.0.0.1:3001/', QQ_BOT_ID: '100000005' } });
    const gateway: RosterQueryClient = { async query<T = unknown>(action: string): Promise<T | undefined> {
      if (action !== 'get_group_msg_history') return undefined;
      return { messages: [
        { message_id: 101, user_id: 100000004, message: [{ type: 'text', data: { text: '看看这个' } }, { type: 'video', data: { file: 'clip' } }] },
        { message_id: 102, user_id: 100000004, message: [{ type: 'image', data: { file: 'image' } }] },
        { message_id: 103, user_id: 100000004, message: [{ type: 'file', data: { name: 'speech.mp3', file: 'audio' } }] },
        { message_id: 105, user_id: 100000004, message: [{ type: 'share', data: { title: '分享样本', url: 'https://b23.tv/test' } }] },
        { message_id: 104, user_id: 100000004, message: [{ type: 'video', data: { file: 'deleted' } }] },
      ] } as T;
    } };
    const awareness = new AwarenessEngine(cfg, gateway);
    for (const messageId of ['101', '102', '103', '104']) {
      awareness.ingest(msg({ messageId, text: '看看这个', directText: '看看这个' }));
    }
    awareness.ingest(msg({ messageId: '105', text: '', directText: '' }));
    awareness.ingest(msg({ messageId: '104', kind: 'recall', text: '', directText: '' }));
    await awareness.hydrateGroupHistory('100000001', 40);
    const timeline = awareness.getTimeline('100000001');
    assert.equal(timeline.find(entry => entry.messageId === '105')?.text, '[分享] 分享样本 https://b23.tv/test');
    assert.equal(timeline.find(entry => entry.messageId === '101')?.text, '看看这个 [视频]');
    assert.equal(timeline.find(entry => entry.messageId === '102')?.imageCount, 1);
    assert.equal(timeline.find(entry => entry.messageId === '103')?.text, '看看这个 [音频]');
    assert.equal(timeline.find(entry => entry.messageId === '104' && entry.kind === 'message')?.text, '看看这个');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('AwarenessEngine flush merges private message history before writing after restart', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-aware-restart-'));
  try {
    const scopeId = 'private:100000004';
    const storageDir = path.join(tmpDir, 'awareness');
    const configService = new ConfigService({
      baseDir: tmpDir,
      configPath: path.join(tmpDir, 'nonexistent.toml'),
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
      },
    });
    const createAwareness = () => new AwarenessEngine(configService, undefined, { storageDir });
    const ts = 1_700_000_000_000;

    const original = createAwareness();
    original.ingest(msg({ groupId: scopeId, messageId: '101', text: 'Earlier message', ts }));
    original.ingest(msg({ groupId: scopeId, messageId: '102', text: 'Original text', ts: ts + 1000 }));
    await original.flush();

    const restarted = createAwareness();
    restarted.ingest(msg({ groupId: scopeId, messageId: '102', text: 'Updated text', ts: ts + 1000 }));
    restarted.ingest(msg({ groupId: scopeId, kind: 'recall', messageId: '101', ts: ts + 2000 }));
    restarted.ingest(msg({ groupId: scopeId, messageId: '103', replyToMsgId: '102', ts: ts + 3000 }));
    await Promise.all([restarted.flush(), restarted.flush()]);

    const restored = createAwareness();
    await restored.hydrateGroupHistory(scopeId);
    const timeline = restored.getTimeline(scopeId);
    const messages = timeline.filter(item => item.kind === 'message');
    assert.deepEqual(messages.map(item => item.messageId), ['101', '102', '103']);
    assert.equal(messages[0]?.text, 'Earlier message');
    assert.equal(messages[0]?.recalled, true);
    assert.equal(messages[1]?.text, 'Updated text');
    assert.equal(messages[2]?.replyPreview?.text, 'Updated text');
    assert.deepEqual(await readdir(storageDir), ['private_100000004.json']);

    // Ensure ensureDiskHydrated + get_friend_msg_history merges private gateway history cleanly
    const mockGateway: RosterQueryClient = {
      async query<T = unknown>(action: string): Promise<T | undefined> {
        if (action !== 'get_friend_msg_history') return undefined;
        return {
          messages: [
            {
              message_id: 104,
              user_id: 100000005,
              time: Math.floor((ts + 4000) / 1000),
              sender: { user_id: 100000005, nickname: 'Susuro' },
              message: [{ type: 'text', data: { text: 'Private gateway reply' } }],
            },
          ],
        } as T;
      },
    };
    const diskOnly = new AwarenessEngine(configService, mockGateway, { storageDir });
    assert.equal(diskOnly.isDiskHydrated(scopeId), false);
    await diskOnly.ensureDiskHydrated(scopeId);
    assert.equal(diskOnly.isDiskHydrated(scopeId), true);
    assert.equal(diskOnly.getTimeline(scopeId).length, 4); // 3 messages + 1 recall
    await diskOnly.hydrateGroupHistory(scopeId, 40);
    assert.ok(diskOnly.getTimeline(scopeId).some(item => item.messageId === '104' && item.isBot && item.text === 'Private gateway reply'));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
