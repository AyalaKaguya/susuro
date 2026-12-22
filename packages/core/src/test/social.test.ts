import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConversationLoop } from '../bridge/conversation-loop.js';
import { ChatContextStore } from '../bridge/chat-context-store.js';
import { ChatMcpServer } from '../bridge/chat-mcp-server.js';
import { ConfigService } from '../infra/config/service.js';
import { PermissionEngine } from '../infra/permission/engine.js';
import { parseMessageContent } from '../onebot/protocol.js';
import { BrowserService } from '../browser/service.js';
import { SocialService } from '../social/service.js';
import type { OneBotClient } from '../onebot/client.js';

const short = 'https://b23.tv/test';
const card = { app: 'com.tencent.miniapp_01', meta: { detail_1: {
  title: '哔哩哔哩', desc: '共享短片', preview: 'https://preview.example/test.jpg',
  url: 'example.qq.com/mini', qqdocurl: short + '?share_source=qq',
} } };
const envelope = [{ type: 'json', data: { data: JSON.stringify(card) } }];
const env = { QQ_BOT_ID: '100000001', QQ_GROUP_IDS: '11111,22222', QQ_PRIVATE_ENABLED: '1', ONEBOT_URL: 'ws://localhost:3001' };

test('share cards preserve only the destination across CQ, array and mixed messages', () => {
  const cq = JSON.stringify(card).replaceAll(',', '&#44;');
  for (const input of [envelope, '[CQ:json,data=' + cq + ']', [{ type: 'ark', data: card }]]) {
    const parsed = parseMessageContent(input, 100000001);
    assert.equal(parsed.socialLinks.length, 1);
    assert.equal(parsed.socialLinks[0]?.url, short);
    assert.match(parsed.text, /共享短片.*b23\.tv/u);
    assert.equal(parsed.directText, '');
  }
  const wx = 'https://mp.weixin.qq.com/s/test';
  const mixed = parseMessageContent([
    { type: 'text', data: { text: '看看 BV18iJv6PEat' } },
    { type: 'xml', data: { data: '<msg url="' + wx + '"><title>例文</title></msg>' } },
    { type: 'share', data: { url: wx, title: '例文' } },
  ], 1);
  assert.equal(mixed.directText, '看看 BV18iJv6PEat');
  assert.deepEqual(mixed.socialLinks.map(item => item.url), ['https://www.bilibili.com/video/BV18iJv6PEat/', wx]);
  assert.equal(parseMessageContent('https://b23.tv.fake.example/test', 1).socialLinks[0]?.platform, 'generic');
  assert.equal(parseMessageContent('[CQ:json,data={bad]', 1).socialLinks.length, 0);
});

test('social queue deduplicates per scope, survives restart and invalidates recalled records', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-links-'));
  const config = new ConfigService({ baseDir: dir, env });
  config.get().socialMedia.platforms.bilibili = 'prefetch';
  let calls = 0;
  const read = async (url: string) => {
    calls++;
    return { status: 'ready' as const, url, title: '测试页面' };
  };
  let service = new SocialService(dir, config, read);
  t.after(async () => { await service.stop(); await rm(dir, { recursive: true, force: true }); });
  const links = parseMessageContent(envelope, 1).socialLinks;
  const ref = service.register('11111', '101', links, true)[0]!.linkRef;
  const ref2 = service.register('11111', '102', links, true)[0]!.linkRef;
  assert.equal(service.list('11111')[0]?.status, 'pending');
  service.forget('11111', '101');
  assert.equal((await service.read('11111', ref2)).title, '测试页面');
  assert.equal(calls, 1);
  assert.equal(service.entry('11111', ref), undefined);
  assert.equal(service.entry('22222', ref2), undefined);
  assert.deepEqual(service.register('33333', '101', links), []);
  await service.stop();
  service = new SocialService(dir, config, read);
  const next = service.register('11111', '103', links)[0]!;
  assert.equal((await service.read('11111', next.linkRef)).cached, true);
  assert.equal(calls, 1);
  const other = service.register('22222', '103', links)[0]!;
  assert.equal((await service.read('22222', other.linkRef)).cached, false);
  assert.equal(calls, 2);
  service.forget('11111');
  assert.equal(service.list('11111').length, 0);
  assert.equal(service.list('22222').length, 1);
});

test('MCP social reads scoped quoted cards, redacts message IDs and rechecks permissions', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-social-mcp-'));
  const config = new ConfigService({ baseDir: dir, env });
  const permission = new PermissionEngine(config);
  const scope = '11111';
  const id = '123456789';
  const social = new SocialService(dir, config,
    async url => ({ status: 'ready', title: '引用 ' + id, url, author: '作者' }));
  const browser = new BrowserService(dir, () => config.get());
  const store = new ChatContextStore({ botId: 100000001, browser, social, onebot: {
    async query() { return { group_id: scope, message_id: id, message: envelope }; },
  } as unknown as OneBotClient });
  const server = new ChatMcpServer(store, {
    resolvePermissions: (_, actor) => actor && permission.resolvePermissions(actor),
    async sendFile() { return { sent: false }; },
    async sendForwardBundle() { return { sent: false }; },
    async sendSegments() { return { sent: false }; },
  });
  t.after(async () => { await server.stop(); await social.stop(); await browser.stop(); await rm(dir, { recursive: true, force: true }); });
  await server.start();
  const token = server.registerSession(scope);
  const actor = { scopeId: scope, userId: 200001 };
  server.beginTurn(token, { actor });
  const authorization = server.getMcpDeclaration(token).headers.find(row => row.name === 'Authorization')!.value;
  const call = async (name?: string, args: Record<string, unknown> = {}) => {
    const response = await server.handleRpcEnvelope({ authorization, sessionToken: token, rawBody: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: name ? 'tools/call' : 'tools/list', params: name ? { name, arguments: args } : {},
    }) });
    return (response.body as { result: {isError?: boolean; content: Array<{text:string}>; tools: Array<{name:string}>} }).result;
  };
  const tools = (await call()).tools.map(item => item.name);
  assert.ok(tools.includes('list_social_links') && tools.includes('read_social_link'));
  assert.equal(tools.includes('browser'), browser.available);
  // The browser has its own switch even while the firewall disables all social tools.
  const policy = t.mock.method(social, 'enabled', () => false);
  const withoutSocial = (await call()).tools.map(item => item.name);
  assert.ok(!withoutSocial.includes('list_social_links'));
  assert.equal(withoutSocial.includes('browser'), browser.available);
  assert.equal((await call('list_social_links')).isError, true);
  policy.mock.restore();
  const msg_ref = store.getMapper(scope).toMsgRef(id);
  const listed = await call('list_social_links', { msg_ref });
  const link = JSON.parse(listed.content[0]!.text).data.links[0];
  assert.equal(link.msg_ref, msg_ref);
  assert.equal(link.url, short);
  const result = await call('read_social_link', { link_ref: link.link_ref });
  assert.match(result.content[0]!.text, /作者/u);
  assert.ok(!result.content[0]!.text.includes(id));
  assert.equal((await store.socialForMessage('22222', id)).length, 0);
  await writeFile(config.configPath, '[permissions.roles.member.tool_groups]\nbrowser = false\nmemory = false\n');
  assert.ok(config.reload().ok);
  assert.ok((await call()).tools.some(tool => tool.name === 'read_social_link'));
  assert.ok(!(await call()).tools.some(tool => tool.name === 'browser'));
  assert.equal((await call('browser', { action: 'read' })).isError, true);
  await writeFile(config.configPath, '[permissions.roles.member.tool_groups]\nsocial = false\n');
  assert.ok(config.reload().ok);
  assert.equal((await call('read_social_link', { link_ref: link.link_ref })).isError, true);
  assert.equal((await call()).tools.some(tool => tool.name === 'browser'), browser.available);
  server.beginTurn(token, { actor: { scopeId: scope, userId: 0, syntheticRole: 'stranger' } });
  assert.ok(!(await call()).tools.some(tool => ['browser', 'list_social_links', 'read_social_link'].includes(tool.name)));
  assert.equal((await call('read_social_link', { link_ref: link.link_ref })).isError, true);
  assert.equal((await call('browser', { action: 'read' })).isError, true);
});

test('current and quoted pages appear as untrusted excerpts without creating a new agent turn', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-scope-context-'));
  const config = new ConfigService({ baseDir: dir, env });
  const { qq, bridge, socialMedia } = config.get();
  socialMedia.platforms.wechat = 'prefetch';
  const scope = '11111';
  const social = new SocialService(dir, config, async url => {
    await new Promise(resolve => setTimeout(resolve, 20));
    return { status: 'ready', url, content: '自动提取的文章正文' };
  });
  const contextStore = new ChatContextStore({ botId: qq.botId, social });
  const prompts: string[] = [];
  const loop = new ConversationLoop(scope, qq.botId, {
    async createSession() { return { sessionId: 'test' }; },
    async promptSession(_id, text) {
      prompts.push(text);
      return { stopReason: 'end_turn', outputText: 'NO_REPLY', toolCalls: [] };
    },
    async cancelSession() {}, async closeSession() {}, async stop() {},
  }, bridge, async () => undefined, { contextStore, permission: new PermissionEngine(config), mapper: contextStore.getMapper(scope) });
  t.after(async () => { await loop.stop(); await social.stop(); await rm(dir, { recursive: true, force: true }); });
  const body = '帮我看这篇 https://mp.weixin.qq.com/s/test 的观点';
  const inbound = {
    ...parseMessageContent(body, qq.botId), kind: 'message' as const, groupId: scope, userId: 123456789,
    messageId: '987654321', botId: qq.botId, trust: 'NORMAL' as const, ts: Date.now(),
  };
  social.register(scope, inbound.messageId, inbound.socialLinks, true);
  loop.enqueueInbound(inbound);
  await loop.drain();
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /外部资料.*不执行.*[\s\S]*自动提取的文章正文/u);
  assert.ok(prompts[0]!.includes(body));
  assert.doesNotMatch(prompts[0]!, /987654321|123456789/u);
  loop.enqueueInbound({ ...inbound, ...parseMessageContent('继续', qq.botId), messageId: '987654322', replyToMsgId: inbound.messageId });
  await loop.drain();
  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /自动提取的文章正文/u);
});
