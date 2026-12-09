import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { AcpDriver, AcpMcpServerDeclaration } from '../acp/client.js';
import { AcpBridge } from '../bridge/bridge.js';
import { AwarenessEngine } from '../infra/awareness/engine.js';
import { GatewayModelTomlSchema } from '../infra/config/schema.js';
import { ConfigService } from '../infra/config/service.js';
import { requestGeneratedImage } from '../infra/gateway/images.js';
import { PermissionEngine } from '../infra/permission/engine.js';
import { SandboxManager } from '../infra/sandbox/manager.js';
import type { OneBotClient } from '../onebot/client.js';
import { parseMessageContent, type QQAction, type QQInbound } from '../onebot/protocol.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/hn8AAAAASUVORK5CYII=', 'base64');
const edited = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test('background image generation leaves the chat turn free, previews the saved image, and sends only the reviewed edit', { timeout: 10000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'susuro-image-generation-'));
  const sourceHome = path.join(dir, 'source-home');
  const configPath = path.join(dir, 'susuro.toml');
  const scopeId = '100000001';
  const gateway = 'https://images.example.test';
  const credential = 'test-images-credential-1234';
  await mkdir(sourceHome);
  await writeFile(path.join(sourceHome, 'config.toml'), `openai_base_url = "${gateway}/backend-api/codex"\n`);
  await writeFile(path.join(sourceHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: credential }), { mode: 0o600 });
  const baseConfig = '[bridge]\nasync_threshold_ms = 3000\n';
  await writeFile(configPath, baseConfig);
  const config = new ConfigService({ baseDir: dir, configPath, env: {
    ONEBOT_URL: 'ws://127.0.0.1:3001/', QQ_BOT_ID: '100000005', QQ_GROUP_IDS: scopeId,
    ACP_CODEX_SOURCE_HOME: sourceHome,
  } });
  const permission = new PermissionEngine(config);
  const sandbox = new SandboxManager(() => config.get().sandbox);
  const sent: QQAction[] = [];
  const onebot = Object.assign(new EventEmitter(), {
    isOwnMessage: () => false,
    query: async () => [],
    send: async (groupId: string, action: QQAction) => {
      sent.push(action);
      return { groupId, action: action.action, outcome: 'confirmed' as const, echo: 'ok', messageId: '500000003' };
    },
  });
  const awareness = new AwarenessEngine(config, onebot as unknown as OneBotClient);
  const mcp = new Map<string, AcpMcpServerDeclaration>();
  const requests: string[] = [];
  const previews: string[] = [];
  const unconfiguredTurn = deferred();
  const reply = { outputText: '', stopReason: 'end_turn' as const, toolCalls: [] };
  const providerStarted = deferred();
  const releaseProvider = deferred();
  const secondTurn = deferred();
  const editedSent = deferred();
  const originalFetch = globalThis.fetch;
  let bridge: AcpBridge;
  let seq = 0;
  const agent: AcpDriver = {
    async createSession(options) {
      const id = `image-${++seq}`;
      mcp.set(id, options!.mcpServers![0]!);
      return { sessionId: id };
    },
    async promptSession(id, prompt, _callbacks, _signal, images) {
      const declaration = mcp.get(id)!;
      const headers = Object.fromEntries(declaration.headers.map(header => [header.name, header.value]));
      const rpc = async (method: string, params: object = {}) => {
        const response = await bridge.chatMcp.handleRpcEnvelope({
          authorization: headers.Authorization, sessionToken: headers['X-Susuro-Session'],
          rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        });
        return (response.body as { result: { isError?: boolean; content?: Array<{ text: string }>; tools?: { name: string }[] } }).result;
      };
      const call = (name: string, args: object) => rpc('tools/call', { name, arguments: args });
      if (/内容: 配置前的消息$/u.test(prompt)) {
        const listed = await rpc('tools/list');
        assert.equal(listed.tools?.some(tool => tool.name === 'generate_image'), false);
        unconfiguredTurn.resolve();
      } else if (prompt.includes('[工作区图片已生成]')) {
        const file = /\[工作区图片已生成\] (outbox\/generated-[\w-]+\.png)/u.exec(prompt)?.[1];
        assert.ok(file);
        assert.equal(images?.length, 1);
        const bytes = await readFile(await sandbox.resolveSafePath(scopeId, file));
        assert.equal(bytes.toString('base64'), images[0]?.data);
        assert.equal(images[0]?.mimeType, 'image/png');
        assert.match(prompt, /把杯子画成蓝色/u);
        assert.match(prompt, /后台执行期间的会话新消息[\s\S]*另一条消息/u);
        assert.match(prompt, /reply_to_msg_ref="m\d+"/u);
        previews.push(file);
        assert.equal(sent.length, 0);
        if (previews.length === 1) {
          assert.deepEqual(bytes, png);
          const result = await call('generate_image', { prompt: '杯子改成绿色', source_path: file });
          assert.equal(result.isError, false);
          assert.equal(JSON.parse(result.content![0]!.text).status, 'queued');
        } else {
          assert.deepEqual(bytes, edited);
          const originalRef = bridge.contextStore.getMapper(scopeId).toMsgRef('500000001');
          const result = await call('send_message', {
            reply_to_msg_ref: originalRef, segments: [{ type: 'image', workspace_path: file }],
          });
          assert.equal(result.isError, false);
          editedSent.resolve();
        }
      } else if (/内容: 另一条消息$/u.test(prompt)) {
        assert.equal(previews.length, 0);
        secondTurn.resolve();
      } else {
        assert.equal(id, 'image-2');
        const listed = await rpc('tools/list');
        assert.ok(listed.tools?.some(tool => tool.name === 'generate_image'));
        const result = await call('generate_image', { prompt: '画一个蓝色杯子，QQ:2000112345' });
        assert.equal(result.isError, false);
        assert.match(result.content![0]!.text, /"status":"queued"/u);
        assert.equal((await call('generate_image', { prompt: '重复调用' })).isError, true);
      }
      return reply;
    },
    async cancelSession() {}, async closeSession() {}, async stop() {},
  };
  bridge = new AcpBridge(config, onebot as unknown as OneBotClient, agent, awareness, permission, sandbox);
  globalThis.fetch = async (url, options) => {
    const request = String(url);
    requests.push(request);
    assert.equal(new Headers(options?.headers).get('authorization'), `Bearer ${credential}`);
    assert.equal(options?.redirect, 'error');
    if (request.endsWith('/generations')) {
      assert.equal(request, `${gateway}/v1/images/generations`);
      const body = JSON.parse(String(options?.body));
      assert.equal(body.model, 'gpt-image-2');
      assert.doesNotMatch(body.prompt, /2000112345/u);
      providerStarted.resolve();
      await releaseProvider.promise;
    } else {
      assert.equal(request, `${gateway}/v1/images/edits`);
      assert.ok(options?.body instanceof FormData);
      const file = options.body.get('image');
      assert.ok(file instanceof Blob);
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), png);
      assert.equal(options.body.get('prompt'), '杯子改成绿色');
      assert.equal(options.body.get('size'), 'auto');
    }
    return Response.json({ data: [{ b64_json: (request.endsWith('/generations') ? png : edited).toString('base64') }] });
  };
  const inbound = (id: string, text: string): QQInbound => ({
    ...parseMessageContent([{ type: 'at', data: { qq: '100000005' } }, { type: 'text', data: { text } }], 100000005),
    kind: 'message', groupId: scopeId, userId: 20001, botId: 100000005, messageId: id,
    ts: Date.now(), trust: 'NORMAL', sender: { role: 'member' },
  });
  const waitFor = <T>(promise: Promise<T>) => Promise.race([
    promise, delay(1800, undefined, { ref: false }).then(() => { throw new Error('Image test timed out'); }),
  ]);
  try {
    bridge.start();
    onebot.emit('inbound', inbound('500000000', '配置前的消息'));
    await waitFor(unconfiguredTurn.promise);
    await writeFile(configPath, baseConfig + '[gateway_models.image_generation]\nmodel = "gpt-image-2"\n');
    assert.equal(config.reload().ok, true);
    onebot.emit('inbound', inbound('500000001', '把杯子画成蓝色'));
    await waitFor(providerStarted.promise);
    assert.equal(bridge.getLoopStatus(scopeId).activeTaskCount, 1);
    assert.equal(sent.length, 0);
    onebot.emit('inbound', inbound('500000002', '另一条消息'));
    await waitFor(secondTurn.promise);
    releaseProvider.resolve();
    await waitFor(editedSent.promise);
    assert.equal(requests.length, 2);
    assert.equal(previews.length, 2);
    assert.notEqual(previews[0], previews[1]);
    const workspace = await sandbox.workspaces.ensureWorkspace(scopeId);
    assert.equal((await readdir(path.join(workspace.workspaceDir, 'outbox'))).length, 2);
    assert.equal(sent.length, 1);
    const delivery = sent[0];
    assert.ok(delivery?.action === 'send_group_msg');
    assert.equal(delivery.params.message.find(segment => segment.type === 'reply')?.data.id, '500000001');
    assert.equal(delivery.params.message.find(segment => segment.type === 'image')?.data.file, `base64://${edited.toString('base64')}`);
  } finally {
    releaseProvider.resolve();
    await bridge.stop();
    await permission.audit.flush();
    globalThis.fetch = originalFetch;
    await rm(dir, { recursive: true, force: true });
  }
});

test('image configuration supports the main provider and rejects an unknown override', () => {
  assert.deepEqual(GatewayModelTomlSchema.parse({ image_generation: { model: 'gpt-image-2' } }).image_generation,
    { model: 'gpt-image-2' });
  assert.equal(GatewayModelTomlSchema.safeParse({ image_generation: { model: 'gpt-image-2', provider: 'missing' } }).success, false);
});

test('image generation reports provider permission errors and declines foreign result URLs', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  const endpoint = { baseUrl: 'https://images.example.test/v1', model: 'gpt-image-2', apiKey: 'private-key' };
  globalThis.fetch = async () => {
    calls++;
    return calls === 1 ? Response.json({ error: { message: 'private-key' } }, { status: 403 })
      : Response.json({ data: [{ url: 'http://127.0.0.1/private' }] });
  };
  try {
    const generate = () => requestGeneratedImage(endpoint, { prompt: '一张测试图片' }, undefined, AbortSignal.timeout(3000));
    await assert.rejects(generate, { message: '生图供应商拒绝请求（HTTP 403），请检查 Images 接口权限和计费' });
    await assert.rejects(generate, /未返回可读取的图片/u);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
