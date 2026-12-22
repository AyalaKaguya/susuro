import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { AcpBridge } from '../bridge/bridge.js';
import { ConfigService, TomlConfigSchema } from '../config.js';
import { AwarenessEngine } from '../infra/awareness/engine.js';
import { HumanlikeEngine } from '../infra/humanlike/engine.js';
import { GroupChatTriggers, drawChatTrigger, suggestReaction } from '../infra/humanlike/chat-triggers.js';
import { PermissionEngine } from '../infra/permission/engine.js';
import { SandboxManager } from '../infra/sandbox/manager.js';
import type { OneBotClient } from '../onebot/client.js';
import { parseMessageContent, type QQAction, type QQInbound } from '../onebot/protocol.js';
import { reactionNameToId, faceNameToId } from '../onebot/qq-faces.js';

const group = '100000001';
const botId = 100000005;
const env = { QQ_BOT_ID: String(botId), QQ_GROUP_IDS: group + ',100000002', ONEBOT_URL: 'ws://127.0.0.1:1' };
const defaults = new ConfigService({ baseDir: tmpdir(), configPath: path.join(tmpdir(), 'susuro-chat-triggers-missing.toml'), env }).get().humanlike;
const all = { ...defaults, enabled: true, repeatPercent: 100, repeatBreakPercent: 100, autoReactionPercent: 100 };

function msg(text: string, id = 1, uid = 20001, scope = group, ts = Date.now()): QQInbound {
  return { ...parseMessageContent(text, botId), kind: 'message', groupId: scope, userId: uid, botId,
    ts, messageId: String(id), trust: 'NORMAL' };
}

test('reaction names map blessing to Unicode only and ordinary faces retain their IDs', () => {
  for (const name of ['祝', '㊗️', '祝（猪）', '㊗']) assert.equal(reactionNameToId(name), '12951');
  assert.equal(faceNameToId('祝'), undefined);
  assert.equal(reactionNameToId('猪'), '46');
  assert.equal(reactionNameToId('庆祝'), '320');
  for (const [text, face] of [
    ['我又睡过头了', '祝'], ['我真是个笨蛋', '祝'], ['我吃撑了', '祝'], ['生日快乐', '蛋糕'],
    ['终于上岸了', '鼓掌'], ['谢谢大家', '比心'], ['前排围观', '吃瓜'], ['绷不住了', '笑哭'],
    ['我裂开了', '裂开'], ['太强了', '666'],
  ] as const) {
    assert.equal(suggestReaction(msg(text)), face);
    assert.ok(reactionNameToId(face));
  }
  for (const text of ['我又睡过头了，别笑我', '我生病住院了，我裂开了', '谢谢大家 https://example.org', '普通对话']) {
    assert.equal(suggestReaction(msg(text)), undefined);
  }
  const tracker = new GroupChatTriggers();
  assert.equal(tracker.reaction(msg('我又睡过头了'), all, 0), '祝');
  assert.equal(tracker.reaction(msg('太强了', 2), all, 59999), undefined);
  assert.equal(tracker.reaction(msg('太强了', 3), all, 60000), '666');
});

test('default draws are stable, use the configured probabilities, and the two halves of a repeat are independent', () => {
  assert.equal(defaults.busyReactionPercent, 20);
  assert.equal(defaults.repeatPercent, 50);
  assert.equal(defaults.repeatBreakPercent, 50);
  let learning = 0, joined = 0, broken = 0, both = 0;
  for (let i = 0; i < 10000; i++) {
    const id = String(i);
    const a = drawChatTrigger(group, id, 'repeat', defaults.repeatPercent);
    const b = drawChatTrigger(group, String(i + 1), 'repeat_break', defaults.repeatBreakPercent);
    assert.equal(drawChatTrigger(group, id, 'repeat', defaults.repeatPercent), a);
    if (drawChatTrigger(group, id, 'busy_reaction', defaults.busyReactionPercent)) learning++;
    if (a) joined++;
    if (b) broken++;
    if (a && b) both++;
  }
  assert.ok(Math.abs(learning - 2000) < 150);
  assert.ok(Math.abs(joined - 5000) < 200);
  assert.ok(Math.abs(broken - 5000) < 200);
  assert.ok(Math.abs(both - 2500) < 200);
  assert.equal(drawChatTrigger(group, '1', 'repeat', 0), false);
  assert.equal(drawChatTrigger(group, '1', 'repeat', 100), true);
  for (const bad of [{ repeat_percent: -1 }, { repeat_break_percent: 101 }, { repeat_threshold: 1 }, { busy_reaction_percent: 0.2 }]) {
    assert.ok(!TomlConfigSchema.safeParse({ humanlike: bad }).success);
  }
});

test('a repeat requires distinct speakers, recent unique events and an uninterrupted group-specific run', () => {
  const tracker = new GroupChatTriggers();
  const chain = (text: string, id: number, uid = 20001, scope = group, ts = 10) =>
    tracker.observe(msg(text, id, uid, scope, ts), all);
  chain('接龙', 1);
  chain('接龙', 2);
  assert.equal(chain('接龙', 3).join, undefined);
  assert.equal(chain('接龙', 3, 20002).join, undefined);
  assert.equal(chain('接龙', 4, 20002, '100000002').join, undefined);
  assert.equal(chain('接龙', 4, 20002).join, true);
  assert.equal(chain('接龙', 5, 20003).join, undefined);
  assert.equal(chain('接龙', 6, 20004, 'private:20004').join, undefined);
  const stop = chain('打断', 7, 20004);
  assert.equal(stop.broken?.count, 5);
  assert.equal(stop.broken.senders.size, 3);
  assert.equal(chain('再打断', 8).broken, undefined);
  chain('新内容', 9);
  chain('新内容', 10, 20002);
  assert.equal(chain('新内容', 11, 20003, group, 60011).join, undefined);
  assert.equal(chain('上一个过期了', 12, 20004, group, 60012).broken, undefined);
  chain('撤回', 13);
  chain('撤回', 14, 20002);
  chain('撤回', 15, 20003);
  tracker.reset(group, '14');
  assert.equal(chain('结束', 16).broken, undefined);
  for (const text of ['https://example.org', '[CQ:at,qq=all] 嗨', '@全体成员 嗨', '[CQ:image,file=other]', '123456789']) {
    for (let i = 0; i < 4; i++) assert.equal(chain(text, 20 + i, 20001 + i).join, undefined);
  }
  const img = (key: string, n: number) => tracker.observe(msg('[CQ:image,file=' + key.repeat(32) + '.jpg]', n, n + 1000), all, 'a' + n);
  img('a', 31); img('b', 32);
  assert.equal(img('a', 33).join, undefined);
  img('a', 34);
  assert.equal(img('a', 35).join, true);
  const sticker = (n: number) => tracker.observe(
    msg('[CQ:image,file=' + 'a'.repeat(32) + '.jpg,sub_type=1]', n, n + 1000), all, 'a' + n);
  assert.equal(sticker(36).join, undefined);
  sticker(37);
  const repeated = sticker(38);
  assert.equal(repeated.join, true);
  assert.equal(repeated.repeated?.message.stickerFile, 'a'.repeat(32));
  assert.equal(repeated.repeated?.message.imageRef, undefined);
});

test('an unresolved mention repeats with a generic label and keeps distinct targets separate', () => {
  const tracker = new GroupChatTriggers();
  const observe = (target: number, id: number) => tracker.observe(msg(`[CQ:at,qq=${target}] 你唱`, id, 20000 + id), all);
  const target = 100000006;
  observe(target, 1);
  observe(target + 1, 2);
  assert.equal(observe(target, 3).join, undefined);
  assert.equal(observe(target, 4).join, undefined);
  const repeat = observe(target, 5);
  assert.equal(repeat.join, true);
  assert.deepEqual(repeat.repeated?.message.segments, [{ type: 'text', data: { text: '@群友 你唱' } }]);
});

async function setup(t: TestContext, extra = '') {
  const dir = await mkdtemp(path.join(tmpdir(), 'susuro-repeat-test-'));
  const configPath = path.join(dir, 'susuro.toml');
  await writeFile(configPath, '[humanlike]\nenabled=true\ntyping_base_pause_ms=0\ncoalesce_window_ms=0\n' + extra);
  const config = new ConfigService({ baseDir: dir, configPath, env });
  const sent: QQAction[] = [];
  const prompts: string[] = [];
  const onebot = Object.assign(new EventEmitter(), {
    isOwnMessage() { return false; },
    async query() { return null; },
    async send(_scope: string, action: QQAction) {
      sent.push(action);
      return { outcome: 'confirmed', messageId: String(900 + sent.length) };
    },
  });
  const permission = new PermissionEngine(config);
  const awareness = new AwarenessEngine(config, onebot as unknown as OneBotClient);
  const humanlike = new HumanlikeEngine({ awareness });
  const logs = t.mock.method(humanlike.logger, 'record');
  const bridge = new AcpBridge(config, onebot as unknown as OneBotClient, {
    async createSession() { return { sessionId: 'primary' }; },
    async promptSession(_id, text) {
      prompts.push(text);
      return { stopReason: 'end_turn', outputText: 'NO_REPLY', toolCalls: [] };
    },
    async cancelSession() {}, async closeSession() {}, async stop() {},
  }, awareness, permission, new SandboxManager(() => config.get().sandbox), undefined, async () => {}, humanlike);
  t.after(async () => {
    await bridge.stop();
    await permission.audit.flush();
    await rm(dir, { recursive: true, force: true });
  });
  bridge.start();
  let seq = 0;
  return {
    config, sent, prompts, logs, bridge, awareness,
    async emit(text: string, scope = group) {
      const n = ++seq;
      onebot.emit('inbound', msg(text, n, 20000 + n, scope));
      await new Promise<void>(resolve => setImmediate(resolve));
      await bridge['loops'].get(scope)?.drain();
    },
  };
}

test('a group can repeat once and pass the break to the primary model without duplicate explicit turns', async t => {
  const { emit, sent, prompts, logs } = await setup(t, 'repeat_percent=100\nrepeat_break_percent=100\nauto_reaction_percent=0\n');
  for (let i = 0; i < 6; i++) await emit('今日份快乐！');
  assert.equal(prompts.length, 0);
  assert.deepEqual(sent, [{ action: 'send_group_msg', params: {
    group_id: Number(group), message: [{ type: 'text', data: { text: '今日份快乐！' } }],
  } }]);
  await emit('[CQ:at,qq=100000005] 换个话题');
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /复读被打断[\s\S]*6 位群友连续复读了 6 条[\s\S]*你也跟读过一次[\s\S]*今日份快乐！[\s\S]*换个话题/u);
  assert.doesNotMatch(prompts[0]!, /2000[1-7]|100000001/u);
  assert.equal(logs.mock.calls.filter(c => c.arguments[0].triggerMode === 'repeat_break').length, 1);
});

test('group repeats match real and typed mentions and only send the member name as text', async t => {
  const { emit, sent, prompts, awareness } = await setup(t, 'repeat_percent=100\nrepeat_break_percent=0\n');
  const target = 100000006;
  awareness.roster.observeSender(group, target, { card: '数字饭团', nickname: '饭团', role: 'admin' }, Date.now());
  const mention = `[CQ:at,qq=${target}]`;
  const plain = '@数字饭团 你唱';
  await emit(`${mention} 你唱`);
  await emit(plain);
  assert.equal(sent.length, 0);
  await emit(plain);
  assert.equal(sent.length, 1);
  await emit(plain);
  assert.deepEqual(sent, [{ action: 'send_group_msg', params: {
    group_id: Number(group), message: [{ type: 'text', data: { text: plain } }],
  } }]);

  const face = '[CQ:face,id=14]';
  await emit(`快看${mention} ${face}`);
  await emit(`快看@数字饭团 ${face}`);
  await emit(`快看${mention} ${face}`);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], { action: 'send_group_msg', params: {
    group_id: Number(group), message: [
      { type: 'text', data: { text: '快看@数字饭团 ' } },
      { type: 'face', data: { id: '14' } },
    ],
  } });
  assert.equal(prompts.length, 0);
});

test('a missed repeat can trigger a break without a wake word; a missed break starts no extra dialog', async t => {
  const { emit, sent, prompts } = await setup(t, 'repeat_percent=0\nrepeat_break_percent=100\n[groups."100000002".humanlike]\nrepeat_break_percent=0\nrepeat_percent=100\n');
  for (let i = 0; i < 4; i++) await emit('喵喵喵');
  assert.equal(sent.length, 0);
  await emit('我来打断');
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /复读被打断[\s\S]*没有确认的跟读[\s\S]*我来打断/u);
  for (let i = 0; i < 5; i++) await emit('[CQ:face,id=14]', '100000002');
  await emit('换个话题', '100000002');
  assert.equal(prompts.length, 1);
  assert.deepEqual(sent, [{ action: 'send_group_msg', params: {
    group_id: 100000002, message: [{ type: 'face', data: { id: '14' } }],
  } }]);
});

test('autonomous reactions and repeat triggers respect denials, read-only groups and outbound checks', async t => {
  const { emit, sent, prompts, config } = await setup(t, 'auto_reaction_percent=100\nrepeat_percent=100\nrepeat_break_percent=100\n[groups."100000002"]\nread_only=true\n');
  await emit('我又睡过头了');
  await emit('我又吃撑了');
  assert.deepEqual(sent, [{ action: 'set_msg_emoji_like', params: { message_id: 1, emoji_id: '12951', set: true } }]);
  for (let i = 0; i < 4; i++) await emit('我真是个笨蛋', '100000002');
  await emit('打断', '100000002');
  await writeFile(config.configPath, '[humanlike]\nenabled=true\nauto_reaction_percent=100\nrepeat_percent=100\nrepeat_break_percent=100\n[permissions.roles.member.tool_groups]\nreply=false\nreactions=false\n');
  assert.ok(config.reload().ok);
  for (let i = 0; i < 4; i++) await emit('谢谢大家');
  await emit('打断');
  assert.equal(prompts.length, 0);
  assert.equal(sent.length, 1);
  await writeFile(config.configPath, '[humanlike]\nenabled=true\nrepeat_percent=100\nrepeat_break_percent=0\n[firewall]\noutbound_deny_patterns=["不允许发出"]\n');
  assert.ok(config.reload().ok);
  for (let i = 0; i < 4; i++) await emit('不允许发出');
  assert.equal(sent.length, 1);
});

test('busy 学习 reactions skip misses entirely, coalesce duplicate notifications, and clear only confirmed reactions', async t => {
  const { bridge, sent, config } = await setup(t, 'busy_reaction_percent=0\n');
  const actor = { scopeId: group, userId: 20001 };
  const set = (id: string) => bridge['setPendingReaction'](group, id, true, actor);
  const clear = (id: string) => bridge['setPendingReaction'](group, id, false);
  await set('1234');
  await clear('1234');
  assert.equal(sent.length, 0);
  await writeFile(config.configPath, '[humanlike]\nenabled=true\nbusy_reaction_percent=100\n');
  assert.ok(config.reload().ok);
  await Promise.all([set('1235'), set('1235'), clear('1235')]);
  await clear('1235');
  assert.deepEqual(sent, [
    { action: 'set_msg_emoji_like', params: { message_id: 1235, emoji_id: '481', set: true } },
    { action: 'set_msg_emoji_like', params: { message_id: 1235, emoji_id: '481', set: false } },
  ]);
  t.mock.method(bridge['onebot'], 'send', async (_scope: string, action: QQAction) => {
    sent.push(action);
    return { outcome: 'unknown' };
  });
  await set('1236');
  await clear('1236');
  assert.equal(sent.length, 3);
  await writeFile(config.configPath, '[humanlike]\nenabled=true\nbusy_reaction_percent=100\n[permissions.roles.member.tool_groups]\nreactions=false\n');
  assert.ok(config.reload().ok);
  await set('1237');
  assert.equal(sent.length, 3);
});

test('an image repeat uses the original asset and is cancelled when broken during download', async t => {
  const { bridge, emit, sent } = await setup(t, 'repeat_percent=100\nrepeat_break_percent=0\n');
  const text = '[CQ:image,file=' + 'b'.repeat(32) + '.png]';
  const data = 'base64://' + Buffer.from('image').toString('base64');
  const read = t.mock.method(bridge.contextStore, 'resolveOutboundImage', async () => ({ base64DataUri: data, label: 'original' }));
  for (let i = 0; i < 4; i++) await emit(text);
  assert.equal(read.mock.callCount(), 1);
  assert.deepEqual(sent, [{ action: 'send_group_msg', params: {
    group_id: Number(group), message: [{ type: 'image', data: { file: data } }],
  } }]);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  read.mock.mockImplementationOnce(async () => {
    await gate;
    return { base64DataUri: data, label: 'delayed' };
  });
  await emit('换个话题');
  try {
    for (let i = 0; i < 3; i++) await emit(text);
    assert.equal(read.mock.callCount(), 2);
    await emit('别跟了');
  } finally { release(); }
  await Promise.all(bridge['activeHumanlikeTurns']);
  assert.equal(sent.length, 1);
});
