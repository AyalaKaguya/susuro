import assert from 'node:assert/strict';
import { Agent, request } from 'node:http';
import test, { type TestContext } from 'node:test';
import { ChatContextStore } from '../bridge/chat-context-store.js';
import { ChatMcpServer, type ChatMcpOutboundCallbacks } from '../bridge/chat-mcp-server.js';

async function setup(t: TestContext, sendSegments: ChatMcpOutboundCallbacks['sendSegments']) {
  const store = new ChatContextStore({ botId: 1 });
  const server = new ChatMcpServer(store, {
    sendSegments,
    sendFile: async () => ({ sent: false }),
    sendForwardBundle: async () => ({ sent: false }),
  });
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(async () => {
    agent.destroy();
    await server.stop();
  });
  await server.start();
  const actor = { scopeId: '42', userId: 2 };
  const token = server.registerSession(actor.scopeId, actor, { requireTurn: true });
  const { url, headers } = server.getMcpDeclaration(token);
  const auth = Object.fromEntries(headers.map(h => [h.name, h.value]));
  let seq = 0;
  const post = (method: string, params = {}) => {
    const req = request(url, { method: 'POST', agent, headers: { ...auth, 'Content-Type': 'application/json' } });
    const response = new Promise<{ connection?: string; reused: boolean; status?: number; body: string }>((resolve, reject) => {
      req.on('error', reject);
      req.on('response', res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { body += chunk; });
        res.on('error', reject);
        res.on('end', () => resolve({
          connection: res.headers.connection, reused: req.reusedSocket, status: res.statusCode, body,
        }));
      });
    });
    req.end(JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }));
    return { req, response };
  };
  const send = (text: string, reply?: string, forceResend?: boolean) => post('tools/call', {
    name: 'send_message', arguments: { reply_to_msg_ref: reply, segments: [{ type: 'text', text }], force_resend: forceResend },
  });
  return { server, actor, token, post, send, store, mapper: store.getMapper(actor.scopeId) };
}

test('loopback MCP reuses the HTTP connection and enforces turn boundaries', async t => {
  const { server, token, actor, post, send } = await setup(t, async () => ({ sent: true }));
  server.beginTurn(token, { actor });
  for (const [method, status] of [['initialize', 200], ['notifications/initialized', 202], ['ping', 200]] as const) {
    const res = await post(method).response;
    assert.equal(res.status, status);
    assert.equal(res.connection, 'keep-alive');
    assert.equal(res.reused, method !== 'initialize');
  }
  const sent = await send('恢复对话').response;
  assert.equal(sent.reused, true);
  assert.equal(JSON.parse(sent.body).result.isError, false);
  assert.equal(server.getTurnSentCount(token), 1);
  server.endTurn(token);
  const denied = await send('恢复对话').response;
  assert.equal(denied.reused, true);
  assert.equal(JSON.parse(denied.body).result.isError, true);
});

test('a lost HTTP response and concurrent send retries produce one delivery and the same receipt', { timeout: 8000 }, async t => {
  let started!: () => void;
  const sending = new Promise<void>(resolve => { started = resolve; });
  let finish!: () => void;
  const confirmation = new Promise<void>(resolve => { finish = resolve; });
  let calls = 0;
  let notifications = 0;
  const { server, token, actor, send, mapper } = await setup(t, async () => {
    calls++;
    started();
    await confirmation;
    return { sent: true, messageId: 'delivery-' + calls };
  });
  const ref = mapper.toMsgRef('original');
  server.beginTurn(token, { actor, onFirstDelivery: () => notifications++ });
  const first = send('收到', ref);
  const lost = assert.rejects(first.response, /socket hang up|ECONNRESET/u);
  await sending;
  first.req.destroy();
  await lost;
  // Release the first delivery only after the retry has entered the same turn.
  const callTool = server.callTool.bind(server);
  t.mock.method(server, 'callTool', (...args: Parameters<typeof callTool>) => {
    const result = callTool(...args);
    setImmediate(finish);
    return result;
  });
  const retry = send('收到', ref);
  const a = JSON.parse((await retry.response).body);
  const b = JSON.parse((await send('收到', ref).response).body);
  assert.equal(a.result.isError, false);
  assert.notEqual(a.id, b.id);
  assert.deepEqual(a.result, b.result);
  const duplicate = JSON.parse(b.result.content[0].text);
  assert.equal(duplicate.msg_ref, mapper.toMsgRef('delivery-1'));
  assert.equal(duplicate.already_sent, true);
  assert.match(duplicate.sent_at, /Z$/u);
  assert.match(duplicate.note, /北京时间.*force_resend: true/u);
  assert.equal(calls, 1);
  assert.equal(server.getTurnSentCount(token), 1);
  assert.equal(notifications, 1);

  const resent = JSON.parse((await send('收到', ref, true).response).body).result;
  const retryResend = JSON.parse((await send('收到', ref, true).response).body).result;
  assert.equal(JSON.parse(resent.content[0].text).msg_ref, mapper.toMsgRef('delivery-2'));
  assert.equal(JSON.parse(retryResend.content[0].text).msg_ref, mapper.toMsgRef('delivery-2'));
  assert.equal(JSON.parse(retryResend.content[0].text).already_sent, true);
  assert.equal(calls, 2);

  await send('收到', mapper.toMsgRef('different')).response;
  await send('另一条内容', ref).response;
  assert.equal(calls, 4);
  server.endTurn(token);
  server.beginTurn(token, { actor: { ...actor, userId: 3 } });
  await send('收到', ref).response;
  assert.equal(calls, 5);
  assert.equal(server.getTurnSentCount(token), 1);
});

test('send retries distinguish changed image bytes and discard a send prepared in a previous turn', async t => {
  let calls = 0;
  const { server, token, actor, post, store } = await setup(t, async () => {
    calls++;
    return { sent: true, messageId: String(calls) };
  });
  server.beginTurn(token, { actor });
  let image = 'first';
  const read = t.mock.method(store, 'resolveOutboundImage', async () => ({
    base64DataUri: 'base64://' + Buffer.from(image).toString('base64'), label: 'drawing.png',
  }));
  const send = async () => {
    const { body } = await post('tools/call', {
      name: 'send_message', arguments: { segments: [{ type: 'image', workspace_path: 'outbox/drawing.png' }] },
    }).response;
    return JSON.parse(body).result;
  };
  const first = await send();
  assert.equal(first.isError, false);
  const duplicate = JSON.parse((await send()).content[0].text);
  assert.equal(duplicate.already_sent, true);
  assert.equal(duplicate.sent_at, JSON.parse(first.content[0].text).sent_at);
  assert.equal(duplicate.msg_ref, JSON.parse(first.content[0].text).msg_ref);
  assert.equal(calls, 1);
  image = 'edited';
  assert.equal((await send()).isError, false);
  assert.equal(calls, 2);
  read.mock.mockImplementationOnce(async () => {
    server.endTurn(token);
    server.beginTurn(token, { actor: { ...actor, userId: 3 } });
    return { base64DataUri: 'base64://dGhpcmQ=', label: 'drawing.png' };
  });
  assert.equal((await send()).isError, true);
  assert.equal(calls, 2);
  assert.equal(server.getTurnSentCount(token), 0);
});

test('an uncertain OneBot receipt stays unconfirmed while a definite rejection permits a fresh attempt', async t => {
  const attempted: string[] = [];
  const { server, token, actor, send } = await setup(t, async ({ summaryText }) => {
    attempted.push(summaryText);
    if (summaryText === '未确认') return { sent: false, reason: 'onebot_unknown' };
    if (attempted.length === 2) return { sent: false, reason: 'onebot_rejected' };
    return { sent: true, messageId: 'ok' };
  });
  server.beginTurn(token, { actor });
  for (let i = 0; i < 2; i++) {
    const { result } = JSON.parse((await send('未确认').response).body);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /onebot_unknown/u);
  }
  assert.deepEqual(attempted, ['未确认']);
  assert.equal(server.getTurnSentCount(token), 0);
  assert.equal(JSON.parse((await send('重试').response).body).result.isError, true);
  assert.equal(JSON.parse((await send('重试').response).body).result.isError, false);
  assert.deepEqual(attempted, ['未确认', '重试', '重试']);
  assert.equal(server.getTurnSentCount(token), 1);
});

test('image receipts span concurrent turns of one request and respect retry outcomes', async t => {
  const scopeId = '42';
  const actor = { scopeId, userId: 2 };
  const trigger = {
    kind: 'message' as const, groupId: scopeId, userId: actor.userId, botId: 1, messageId: '10',
    segments: [], text: '画图', directText: '画图', ts: Date.now(), trust: 'NORMAL' as const, imageCount: 0,
    isAtBot: true, faceIds: [], mentionedUserIds: [], hasForward: false,
  };
  const store = new ChatContextStore({ botId: 1 });
  let markStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const confirmation = new Promise<void>(resolve => { release = resolve; });
  const attempts: string[][] = [];
  const server = new ChatMcpServer(store, {
    canGenerateImage: () => true,
    async sendSegments({ segments }) {
      const files = segments.filter(s => s.type === 'image')
        .map(s => Buffer.from(s.data.file!.slice('base64://'.length), 'base64').toString());
      attempts.push(files);
      if (attempts.length === 1) {
        markStarted();
        await confirmation;
      }
      if (files.includes('unknown')) return { sent: false, reason: 'onebot_unknown' };
      if (files.includes('reject') && attempts.filter(x => x.includes('reject')).length === 1) {
        return { sent: false, reason: 'onebot_rejected' };
      }
      return { sent: true, messageId: 'sent-' + attempts.length };
    },
    sendFile: async () => ({ sent: false }),
    sendForwardBundle: async () => ({ sent: false }),
  });
  t.after(async () => { release(); await server.stop(); });
  await server.start();
  const first = server.registerSession(scopeId, actor);
  const second = server.registerSession(scopeId, actor);
  const rpc = async (sessionToken: string, name: string, args: object) => {
    const { headers } = server.getMcpDeclaration(sessionToken);
    const response = await server.handleRpcEnvelope({
      authorization: headers[0]!.value, sessionToken,
      rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    return (response.body as { result: { isError: boolean; content: { text: string }[] } }).result;
  };
  const send = (token: string, ...images: string[]) => rpc(token, 'send_message', {
    ...(token === first ? { reply_to_msg_ref: store.getMapper(scopeId).toMsgRef('10') } : {}),
    segments: images.map(data => ({ type: 'image', base64: Buffer.from(data).toString('base64') })),
  });
  server.beginTurn(first, { actor, triggerInbound: trigger, queueImage: () => 'T1' });
  assert.equal((await rpc(first, 'generate_image', { prompt: '测试' })).isError, false);
  server.beginTurn(second, { actor, triggerInbound: trigger });
  const original = send(first, 'first');
  await started;
  const concurrent = send(second, 'first');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(attempts, [['first']]);
  release();
  const [a, b] = await Promise.all([original, concurrent]);
  assert.equal(a.isError || b.isError, false);
  assert.equal(JSON.parse(b.content[0]!.text).already_sent, true);
  assert.equal(JSON.parse(a.content[0]!.text).msg_ref, JSON.parse(b.content[0]!.text).msg_ref);
  assert.equal(JSON.parse(a.content[0]!.text).sent_at, JSON.parse(b.content[0]!.text).sent_at);
  assert.equal(server.getTurnSentCount(first), 1);
  assert.equal(server.getTurnSentCount(second), 0);
  server.endTurn(first);
  assert.equal((await send(second, 'first', 'edit')).isError, false);
  assert.equal((await send(second, 'unknown')).isError, true);
  assert.equal((await send(second, 'reject')).isError, true);
  server.endTurn(second);
  server.beginTurn(first, { actor, triggerInbound: trigger });
  assert.match((await send(first, 'unknown')).content[0]!.text, /onebot_unknown/u);
  assert.equal((await send(first, 'reject')).isError, false);
  assert.deepEqual(attempts, [['first'], ['edit'], ['unknown'], ['reject'], ['reject']]);
});
