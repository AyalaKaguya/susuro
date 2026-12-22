import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import childProcess, { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import type { AcpDriver, AcpMcpServerDeclaration } from '../acp/client.js';
import { ChatContextStore } from '../bridge/chat-context-store.js';
import { ChatMcpServer } from '../bridge/chat-mcp-server.js';
import { ConversationLoop } from '../bridge/conversation-loop.js';
import { AcpBridge } from '../bridge/bridge.js';
import { QQ_SINGLE_MESSAGE_MAX_CHARS } from '../bridge/reply-format.js';
import { AwarenessEngine } from '../infra/awareness/engine.js';
import {
  DEFAULT_SYSTEM_PROMPT,
  GatewayModelTomlSchema,
  resolveBridgeSystemPrompt,
} from '../infra/config/schema.js';
import { ConfigService } from '../infra/config/service.js';
import {
  MAX_REFERENCE_IMAGES,
  ReferenceCollageCache,
  buildMergedReferencePromptNote,
  composeCollageWithFfmpeg,
  convertGifFirstFrameToPng,
  defaultDirectEditImages,
  isGifBuffer,
  packReferenceImages,
  planReferenceImageSlots,
} from '../infra/gateway/image-compose.js';
import {
  MAX_GENERATED_IMAGE_BYTES,
  rasterImageMime,
  requestGeneratedImage,
  type WorkspaceRasterImage,
} from '../infra/gateway/images.js';
import { PermissionEngine } from '../infra/permission/engine.js';
import { SandboxManager } from '../infra/sandbox/manager.js';
import { OneBotClient } from '../onebot/client.js';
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
  const refreshed: string[] = [];
  const originalFetch = globalThis.fetch;
  let bridge: AcpBridge;
  let seq = 0;
  const agent: AcpDriver = {
    async createSession(options) {
      const id = `image-${++seq}`;
      mcp.set(id, options!.mcpServers![0]!);
      return { sessionId: id };
    },
    async refreshSessionTools(id, servers) {
      refreshed.push(id);
      mcp.set(id, servers[0]!);
      return true;
    },
    async promptSession(id, prompt, options, _signal, images) {
      const instructions = options?.turnInstructions ?? '';
      assert.doesNotMatch(prompt, /敏感符号|旭日旗/u);
      if (!images?.length) assert.doesNotMatch(instructions, /旭日旗/u);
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
      const queueImage = async (args: object) => {
        const result = await call('generate_image', args);
        assert.equal(result.isError, false);
        const receipt = JSON.parse(result.content![0]!.text);
        assert.equal(receipt.status, 'queued');
        assert.match(receipt.task_id, /^T\d+$/u);
        assert.equal(receipt.notice, undefined);
      };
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
        assert.doesNotMatch(prompt, /另一条消息/u);
        assert.match(prompt, /只处理触发消息 m\d+.*send_message 会自动引用本轮触发消息/u);
        previews.push(file);
        assert.equal(sent.length, 0);
        if (previews.length === 1) {
          assert.match(instructions, /实际预览.*背景.*旗帜.*徽章.*服饰.*文字/u);
          assert.match(instructions, /放射纹.*旭日旗.*拿不准.*先别发/u);
          assert.equal(instructions.match(/旭日旗/gu)?.length, 1);
          assert.deepEqual(bytes, png);
          await queueImage({ prompt: '杯子改成绿色', source_path: file });
        } else {
          assert.doesNotMatch(instructions, /敏感符号|旭日旗/u);
          assert.deepEqual(bytes, edited);
          const result = await call('send_message', {
            segments: [{ type: 'image', workspace_path: file }],
          });
          assert.equal(result.isError, false);
          editedSent.resolve();
        }
      } else if (/内容: 另一条消息$/u.test(prompt)) {
        assert.equal(previews.length, 0);
        secondTurn.resolve();
      } else {
        assert.equal(id, 'image-1');
        assert.deepEqual(refreshed, ['image-1']);
        const listed = await rpc('tools/list');
        assert.ok(listed.tools?.some(tool => tool.name === 'generate_image'));
        assert.doesNotMatch(JSON.stringify(listed.tools), /敏感旗帜|发送工作区图片前|旭日旗/u);
        await queueImage({ prompt: '画一个蓝色杯子，QQ:2000112345' });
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
      assert.equal(body.output_format, 'png');
      assert.equal(body.quality, 'medium');
      assert.doesNotMatch(body.prompt, /2000112345|旭日旗/u);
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
      assert.equal(options.body.get('output_format'), 'png');
      assert.equal(options.body.get('quality'), 'high');
      assert.equal(options.body.has('input_fidelity'), false);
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
    assert.deepEqual([...mcp.keys()], ['image-1'], 'both previews must run on the existing group thread');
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

const previewCases = ['idle', 'busy', 'busy-with-chat', 'already-sent', 'turn-limit', 'recalled', 'revoked', 'stopped'] as const;

async function privateImageRequest(t: TestContext, timing: typeof previewCases[number]) {
  const scopeId = 'private:20001';
  const dir = await mkdtemp(path.join(tmpdir(), 'susuro-private-preview-'));
  const cfg = new ConfigService({ baseDir: dir, env: {
    ONEBOT_URL: 'ws://127.0.0.1:1/', QQ_BOT_ID: '100000005', QQ_PRIVATE_ENABLED: '1', HIGH_PRIV_QQ_SET: '20001',
  } });
  const store = new ChatContextStore({ botId: 100000005 });
  const permission = new PermissionEngine(cfg);
  const sent: string[][] = [];
  const server = new ChatMcpServer(store, {
    resolvePermissions: (_, actor) => actor && permission.resolvePermissions(actor),
    canGenerateImage: () => true,
    async sendSegments({ segments }) {
      sent.push(segments.map(s => s.type));
      return { sent: true, messageId: 'receipt-' + sent.length };
    },
    async sendFile() { return { sent: false }; },
    async sendForwardBundle() { return { sent: false }; },
  });
  const file = 'outbox/generated-test.png';
  t.mock.method(store, 'readWorkspaceRasterImage', async () => ({ bytes: png, mimeType: 'image/png' as const }));
  t.mock.method(store, 'resolveOutboundImage', async () => ({ base64DataUri: 'base64://' + png.toString('base64'), label: file }));
  const sessions = new Map<string, AcpMcpServerDeclaration>();
  const receipts: string[] = [];
  const slowToolStarted = deferred();
  const releaseTool = deferred();
  const otherChat = deferred();
  const previewSessions: string[] = [];
  const chatSessions: string[] = [];
  const detached = timing !== 'idle' && timing !== 'turn-limit';
  let continuationCount = 0;
  let queued = '';
  const loop = new ConversationLoop(scopeId, 100000005, {
    async createSession(options) {
      const sessionId = 'session-' + sessions.size;
      sessions.set(sessionId, options!.mcpServers![0]!);
      return { sessionId };
    },
    async promptSession(id, prompt, callbacks) {
      const declaration = sessions.get(id)!;
      const headers = Object.fromEntries(declaration.headers.map(header => [header.name, header.value]));
      const call = async (name: string, args: object) => {
        const res = await server.handleRpcEnvelope({
          authorization: headers.Authorization, sessionToken: headers['X-Susuro-Session'],
          rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        });
        const reply = (res.body as { result: { isError: boolean; content: { text: string }[] } }).result;
        return reply.content[0]!.text;
      };
      const image = { type: 'image', workspace_path: file };
      if (prompt.includes('[工作区图片已生成]')) {
        previewSessions.push(id);
        receipts.push(await call('send_message', { segments: [image] }));
      } else if (prompt.includes('异步后台任务完成通知')) {
        continuationCount++;
      } else if (prompt.endsWith('另一条消息')) {
        chatSessions.push(id);
        otherChat.resolve();
      } else if (prompt.endsWith('再发一次')) {
        receipts.push(await call('send_message', { segments: [image] }));
      } else {
        queued = await call('generate_image', { prompt: '画一只杯子' });
        if (detached) {
          callbacks?.onToolCall?.({ toolCallId: 'slow', title: 'exec_command', kind: 'execute', status: 'in_progress' });
          slowToolStarted.resolve();
          await releaseTool.promise;
        }
        if (timing === 'already-sent') {
          receipts.push(await call('send_message', { segments: [image, { type: 'text', text: '画好了' }] }));
        }
      }
      return { outputText: '', stopReason: 'end_turn', toolCalls: [] };
    },
    async cancelSession() {}, async closeSession() {}, async stop() {},
  }, { ...cfg.get().bridge, asyncThresholdMs: 10, sessionMaxTurns: timing === 'turn-limit' ? 1 : 40 }, async () => undefined, {
    chatMcp: server, contextStore: store, mapper: store.getMapper(scopeId), permission,
    imageGeneration: { enabled: actor => permission.resolvePermissions(actor).toolGroups.image_generation, generate: async () => file },
  });
  t.after(async () => {
    releaseTool.resolve();
    await loop.stop();
    await server.stop();
    await permission.audit.flush();
    await rm(dir, { recursive: true, force: true });
  });
  const ask = (text: string, messageId: string): QQInbound => ({
    ...parseMessageContent(text, 100000005), kind: 'message', groupId: scopeId, userId: 20001,
    messageId, botId: 100000005, trust: 'NORMAL', ts: Date.now(),
  });
  if (detached) t.mock.timers.enable({ apis: ['setTimeout'] });
  loop.enqueueInbound(ask('画一只杯子', '101'));
  if (detached) {
    await slowToolStarted.promise;
    t.mock.timers.tick(11);
    await new Promise<void>(resolve => setImmediate(resolve));
    t.mock.timers.reset();
    assert.ok(loop.getStatus().busy);
    assert.equal(loop.getStatus().activeTaskCount, 1);
    assert.equal(loop.getStatus().queueLength, 1, 'the image result waits for the primary turn');
    assert.deepEqual(previewSessions, []);
    assert.equal(sessions.size, 1);
    if (timing === 'busy-with-chat') {
      loop.enqueueInbound(ask('另一条消息', '103'));
      await otherChat.promise;
      assert.deepEqual(chatSessions, ['session-1']);
      assert.equal(previewSessions.length, 0);
    }
    if (timing === 'recalled') t.mock.method(store, 'isMessageRecalled', () => true);
    if (timing === 'revoked') {
      await writeFile(cfg.configPath, '[permissions.roles.admin.tool_groups]\nimage_generation = false\n');
      assert.ok(cfg.reload().ok);
    }
    if (timing === 'stopped') await loop.stop();
    releaseTool.resolve();
  }
  await loop.drain();
  assert.equal(sessions.size, timing === 'busy-with-chat' ? 2 : 1);
  assert.equal(continuationCount, 0);
  if (timing === 'recalled' || timing === 'revoked' || timing === 'stopped') {
    assert.deepEqual(previewSessions, []);
    assert.deepEqual(sent, []);
    assert.equal(loop.getStatus().queueLength, 0);
    return;
  }
  assert.deepEqual(previewSessions, timing === 'already-sent' ? [] : ['session-0']);
  const first = timing === 'already-sent' ? ['image', 'text'] : ['image'];
  assert.deepEqual(sent, [first]);
  assert.equal(receipts.length, 1);
  assert.match(queued, /不.*轮询/u);
  loop.enqueueInbound(ask('再发一次', '102'));
  await loop.drain();
  assert.deepEqual(sent, [first, ['image']]);
  if (timing === 'turn-limit') assert.equal(sessions.size, 2, 'rotate on the next user request');
}

for (const timing of previewCases) {
  test(`private image preview uses only the primary session and delivers at most once (${timing})`, { timeout: 6000 },
    t => privateImageRequest(t, timing));
}

test('image configuration supports the main provider and rejects an unknown override', () => {
  assert.deepEqual(GatewayModelTomlSchema.parse({ image_generation: { model: 'gpt-image-2' } }).image_generation,
    { model: 'gpt-image-2' });
  assert.equal(GatewayModelTomlSchema.safeParse({ image_generation: { model: 'gpt-image-2', provider: 'missing' } }).success, false);
  assert.equal(GatewayModelTomlSchema.parse({ image_generation: { model: 'gpt-image-2', max_direct_images: 4 } })
    .image_generation?.max_direct_images, 4);
  assert.equal(GatewayModelTomlSchema.safeParse({ image_generation: { model: 'gpt-image-2', max_direct_images: 17 } }).success, false);
  assert.equal(defaultDirectEditImages('gpt-image-2'), 16);
  assert.equal(defaultDirectEditImages('gpt-image-2-2026-04-21'), 16);
  assert.equal(defaultDirectEditImages('test-image'), 4);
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

const jpg = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 255, 217]);
const webp = Buffer.concat([Buffer.from('RIFF\x1a\x00\x00\x00WEBP'), Buffer.from('VP8 \x0e\x00\x00\x000\x01\x00\x9d\x01\x2a\x01\x00\x01\x00\x02\x00\x34\x25')]);

test('planReferenceImageSlots and packReferenceImages balance overflow refs into <= 4 API slots', async () => {
  assert.deepEqual(planReferenceImageSlots(0), []);
  assert.deepEqual(planReferenceImageSlots(1), [[1]]);
  assert.deepEqual(planReferenceImageSlots(4), [[1], [2], [3], [4]]);
  assert.deepEqual(planReferenceImageSlots(5), [[1], [2], [3], [4, 5]]);
  assert.deepEqual(planReferenceImageSlots(6), [[1], [2], [3, 4], [5, 6]]);
  assert.deepEqual(planReferenceImageSlots(7), [[1], [2, 3], [4, 5], [6, 7]]);
  assert.deepEqual(planReferenceImageSlots(8), [[1, 2], [3, 4], [5, 6], [7, 8]]);
  assert.deepEqual(planReferenceImageSlots(9), [[1, 2], [3, 4], [5, 6], [7, 8, 9]]);
  assert.deepEqual(planReferenceImageSlots(16), [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16]]);
  assert.deepEqual(planReferenceImageSlots(9, 4, [1, 7]), [[1], [7], [2, 3, 4], [5, 6, 8, 9]]);
  assert.deepEqual(planReferenceImageSlots(13, 4, [1, 2]), [[1], [2, 3, 4, 5], [6, 7, 8, 9], [10, 11, 12, 13]]);
  assert.deepEqual(planReferenceImageSlots(17, 16, [1, 2]).at(-1), [16, 17]);

  assert.equal(buildMergedReferencePromptNote([[1], [2], [3], [4]]), undefined);

  const fourRefs = Array.from({ length: 4 }, (_, idx) => ({
    image: { bytes: png, mimeType: 'image/png' as const },
    label: `角色${idx + 1}`,
  }));
  let composeCalls = 0;
  const untouched = await packReferenceImages(fourRefs, {
    compose: async () => {
      composeCalls += 1;
      return { bytes: edited, mimeType: 'image/png' };
    },
  });
  assert.equal(composeCalls, 0);
  assert.equal(untouched.merged, false);
  assert.equal(untouched.images.length, 4);
  assert.match(untouched.promptNote ?? '', /第4张输入图=参考4\(角色4\)/u);

  const fiveRefs = Array.from({ length: 5 }, (_, idx) => ({
    image: { bytes: idx % 2 === 0 ? png : edited, mimeType: 'image/png' as const },
    label: `群友${idx + 1}`,
  }));
  const batchedSizes: number[] = [];
  const packed5 = await packReferenceImages(fiveRefs, {
    compose: async (batch) => {
      batchedSizes.push(batch.length);
      return { bytes: edited, mimeType: 'image/png' };
    },
  });
  assert.deepEqual(batchedSizes, [2]);
  assert.equal(packed5.merged, true);
  assert.equal(packed5.images.length, 4);
  assert.deepEqual(packed5.slots, [[1], [2], [3], [4, 5]]);
  assert.match(packed5.promptNote ?? '', /共提供 5 份参考，已合并为 4 张输入图/u);
  assert.match(packed5.promptNote ?? '', /左右拼图.*R4 参考4\(群友4\)、R5 参考5\(群友5\)/u);

  const nineRefs = Array.from({ length: 9 }, (_, idx) => ({
    image: { bytes: png, mimeType: 'image/png' as const },
    label: `U${idx + 1}`,
  }));
  const sizes9: number[] = [];
  const packed9 = await packReferenceImages(nineRefs, {
    compose: async (batch) => {
      sizes9.push(batch.length);
      return { bytes: edited, mimeType: 'image/png' };
    },
  });
  assert.deepEqual(sizes9, [2, 2, 2, 3]);
  assert.equal(packed9.images.length, 4);
  assert.match(packed9.promptNote ?? '', /2×2拼图.*R7 参考7\(U7\)、R8 参考8\(U8\)、R9 参考9\(U9\)/u);

  const capacityEdit = await packReferenceImages([...nineRefs, ...nineRefs.slice(0, 8)], {
    hasEditBase: true, maxSlots: 16,
    compose: async batch => {
      assert.equal(batch.length, 2);
      return { bytes: edited, mimeType: 'image/png' };
    },
  });
  assert.equal(capacityEdit.images.length, 16);
  assert.deepEqual(capacityEdit.slots[0], [1]);
  assert.deepEqual(capacityEdit.slots.at(-1), [16, 17]);
  await assert.rejects(packReferenceImages(fiveRefs.slice(0, 2), { hasEditBase: true, maxSlots: 1 }),
    /无法独立保留编辑底图/u);
  await assert.rejects(
    () => packReferenceImages(Array.from({ length: MAX_REFERENCE_IMAGES + 1 }, () => ({ image: { bytes: png, mimeType: 'image/png' } }))),
    /参考图最多支持 16 张/u,
  );
});

test('requestGeneratedImage sends image[] for multiple sources and accepts up to 8 MiB results', async () => {
  const originalFetch = globalThis.fetch;
  const endpoint = { baseUrl: 'https://images.example.test/v1', model: 'gpt-image-2', apiKey: 'test-key' };
  const bigPng = Buffer.concat([png.subarray(0, 8), Buffer.alloc(5 * 1024 * 1024, 1)]);
  let mode: 'multi' | 'large' = 'multi';

  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), 'https://images.example.test/v1/images/edits');
    assert.ok(options?.body instanceof FormData);
    const entries = options.body.getAll('image[]');
    assert.equal(entries.length, 3);
    assert.equal(options.body.get('image'), null);
    assert.equal(options.body.get('size'), 'auto');
    if (mode === 'multi') {
      assert.deepEqual(Buffer.from(await (entries[0] as Blob).arrayBuffer()), png);
      assert.deepEqual(Buffer.from(await (entries[1] as Blob).arrayBuffer()), jpg);
      assert.deepEqual(Buffer.from(await (entries[2] as Blob).arrayBuffer()), webp);
      return Response.json({ data: [{ b64_json: edited.toString('base64') }] });
    }
    return Response.json({ data: [{ b64_json: bigPng.toString('base64') }] });
  };

  try {
    assert.equal(MAX_GENERATED_IMAGE_BYTES, 8 * 1024 * 1024);
    const sources: WorkspaceRasterImage[] = [
      { bytes: png, mimeType: 'image/png' },
      { bytes: jpg, mimeType: 'image/jpeg' },
      { bytes: webp, mimeType: 'image/webp' },
    ];
    const multiOut = await requestGeneratedImage(endpoint, { prompt: '三人合影' }, sources, AbortSignal.timeout(3000));
    assert.deepEqual(multiOut.bytes, edited);
    assert.equal(multiOut.mimeType, 'image/png');

    mode = 'large';
    const largeOut = await requestGeneratedImage(endpoint, { prompt: '大图输出' }, sources, AbortSignal.timeout(3000));
    assert.equal(largeOut.bytes.byteLength, bigPng.byteLength);
    assert.equal(largeOut.mimeType, 'image/png');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('multi-reference generation uploads original bytes and inherits them for the next edit', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'susuro-multi-ref-image-'));
  const sourceHome = path.join(dir, 'source-home');
  const configPath = path.join(dir, 'susuro.toml');
  const scopeId = '100000001';
  const gateway = 'https://images.example.test';
  await mkdir(sourceHome);
  await writeFile(path.join(sourceHome, 'config.toml'), `openai_base_url = "${gateway}/backend-api/codex"\n`);
  await writeFile(path.join(sourceHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'multi-ref-key' }), { mode: 0o600 });
  await writeFile(configPath, '[bridge]\nasync_threshold_ms = 3000\n[gateway_models.image_generation]\nmodel = "gpt-image-2"\n');
  const config = new ConfigService({
    baseDir: dir,
    configPath,
    env: {
      ONEBOT_URL: 'ws://127.0.0.1:3001/',
      QQ_BOT_ID: '100000005',
      QQ_GROUP_IDS: scopeId,
      ACP_CODEX_SOURCE_HOME: sourceHome,
    },
  });
  const permission = new PermissionEngine(config);
  const sandbox = new SandboxManager(() => config.get().sandbox);
  const workspace = await sandbox.workspaces.ensureWorkspace(scopeId);
  await mkdir(path.join(workspace.workspaceDir, 'outbox'), { recursive: true });
  await writeFile(path.join(workspace.workspaceDir, 'outbox', 'pose-ref.png'), edited);
  const extraRefs = Array.from({ length: 12 }, (_, i) => ({
    path: `outbox/character-${i + 1}.png`,
    bytes: Buffer.concat([png, Buffer.of(i)]),
  }));
  await Promise.all(extraRefs.map(ref => writeFile(path.join(workspace.workspaceDir, ref.path), ref.bytes)));

  const onebot = Object.assign(new EventEmitter(), {
    isOwnMessage: () => false,
    query: async (action: string, params: Record<string, unknown> = {}) => {
      if (action === 'get_group_member_info' && params.user_id === 20001) {
        return { group_id: 100000001, user_id: 20001, nickname: '小王' };
      }
      if (action === 'get_stranger_info' && params.user_id === 20001) {
        return { user_id: 20001, nickname: '小王' };
      }
      return undefined;
    },
    send: async (groupId: string, action: QQAction) => ({
      groupId,
      action: action.action,
      outcome: 'confirmed' as const,
      echo: 'ok',
      messageId: '500000010',
    }),
  });
  const awareness = new AwarenessEngine(config, onebot as unknown as OneBotClient);
  const mcp = new Map<string, AcpMcpServerDeclaration>();
  const previewDone = deferred();
  const captured: Array<{ prompt: string; images: Buffer[] }> = [];
  let seenPreviews = 0;
  const originalFetch = globalThis.fetch;
  let bridge: AcpBridge;

  globalThis.fetch = async (url, options) => {
    const reqUrl = String(url);
    if (reqUrl.includes('qlogo.cn')) {
      return new Response(jpg, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    }
    if (reqUrl.includes('multimedia.nt.qq.com.cn')) {
      return new Response(webp, { status: 200, headers: { 'content-type': 'image/webp' } });
    }
    if (reqUrl === `${gateway}/v1/images/edits`) {
      assert.ok(options?.body instanceof FormData);
      const images: Buffer[] = [];
      for (const blob of options.body.getAll('image[]')) {
        assert.ok(blob instanceof Blob);
        images.push(Buffer.from(await blob.arrayBuffer()));
      }
      captured.push({ prompt: String(options.body.get('prompt') ?? ''), images });
      return Response.json({ data: [{ b64_json: png.toString('base64') }] });
    }
    return new Response('not found', { status: 404 });
  };

  let seq = 0;
  const agent: AcpDriver = {
    async createSession(options) {
      const id = `multi-${++seq}`;
      mcp.set(id, options!.mcpServers![0]!);
      return { sessionId: id };
    },
    async promptSession(id, prompt) {
      const declaration = mcp.get(id)!;
      const headers = Object.fromEntries(declaration.headers.map(header => [header.name, header.value]));
      const call = async (name: string, args: object) => {
        const res = await bridge.chatMcp.handleRpcEnvelope({
          authorization: headers.Authorization,
          sessionToken: headers['X-Susuro-Session'],
          rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        });
        return (res.body as { result: { isError?: boolean; content?: Array<{ text: string }> } }).result;
      };
      if (prompt.includes('[工作区图片已生成]')) {
        seenPreviews += 1;
        if (seenPreviews === 1) {
          const file = /\[工作区图片已生成\] (outbox\/generated-[\w-]+\.png)/u.exec(prompt)?.[1];
          assert.ok(file);
          const result = await call('generate_image', { prompt: '只改小王的表情', source_path: file });
          assert.equal(result.isError, false);
        } else {
          previewDone.resolve();
        }
        return { outputText: '', stopReason: 'end_turn', toolCalls: [] };
      }

      const listed = await bridge.chatMcp.handleRpcEnvelope({
        authorization: headers.Authorization,
        sessionToken: headers['X-Susuro-Session'],
        rawBody: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      const genTool = ((listed.body as { result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> } })
        .result.tools).find(tool => tool.name === 'generate_image');
      assert.ok(genTool?.inputSchema.properties.reference_images);

      const userRef = bridge.contextStore.getMapper(scopeId).toUserRef(20001);
      const invalidCount = await call('generate_image', {
        prompt: '超限测试',
        reference_images: Array.from({ length: MAX_REFERENCE_IMAGES + 1 }, () => ({
          type: 'workspace_path',
          path: 'outbox/pose-ref.png',
        })),
      });
      assert.equal(invalidCount.isError, true);

      const queued = await call('generate_image', {
        prompt: '按照小王头像中的银发双马尾与蓝色制服画咖啡厅合影',
        reference_images: [
          { type: 'chat_asset', asset_ref: 'a1', label: '咖啡厅参考' },
          { type: 'user_avatar', user_ref: userRef, label: '小王', priority: 'primary' },
          { type: 'workspace_path', path: 'outbox/pose-ref.png', label: '姿势草图' },
          ...extraRefs.map(ref => ({ type: 'workspace_path', path: ref.path })),
        ],
      });
      assert.equal(queued.isError, false);
      assert.equal(JSON.parse(queued.content![0]!.text).status, 'queued');
      return { outputText: '', stopReason: 'end_turn', toolCalls: [] };
    },
    async cancelSession() {},
    async closeSession() {},
    async stop() {},
  };

  bridge = new AcpBridge(config, onebot as unknown as OneBotClient, agent, awareness, permission, sandbox);
  try {
    bridge.start();
    const msg: QQInbound = {
      ...parseMessageContent([
        { type: 'at', data: { qq: '100000005' } },
        { type: 'text', data: { text: '按这张图给我画个在咖啡厅开心喝奶茶的我' } },
        { type: 'image', data: { file: 'cafe.webp', url: 'https://multimedia.nt.qq.com.cn/download?appid=1&fileid=cafe' } },
      ], 100000005),
      kind: 'message',
      groupId: scopeId,
      userId: 20001,
      botId: 100000005,
      messageId: '500000009',
      ts: Date.now(),
      trust: 'NORMAL',
      sender: { role: 'member', nickname: '小王' },
    };
    onebot.emit('inbound', msg);
    await Promise.race([
      previewDone.promise,
      delay(2000, undefined, { ref: false }).then(() => { throw new Error('Multi-ref image test timed out'); }),
    ]);

    assert.equal(captured.length, 2);
    const originals = [jpg, webp, edited, ...extraRefs.map(ref => ref.bytes)];
    assert.deepEqual(captured[0]?.images, originals);
    assert.match(captured[0]?.prompt ?? '', /银发双马尾[\s\S]*第1张输入图=参考1\(小王\)（优先保留细节）/u);
    assert.match(captured[0]?.prompt ?? '', /第15张输入图=参考15\(character-12.png\)/u);
    assert.deepEqual(captured[1]?.images, [png, ...originals]);
    assert.match(captured[1]?.prompt ?? '', /第一张输入图是编辑底图[\s\S]*第2张输入图=参考2\(小王\)/u);

    // Stranger role (or blocked member info / memory permissions) cannot invoke user_avatar / chat_asset reference_images.
    const strangerToken = bridge.chatMcp.registerSession(scopeId, { scopeId, userId: 20099 });
    const strangerDecl = bridge.chatMcp.getMcpDeclaration(strangerToken);
    const strangerHeaders = Object.fromEntries(strangerDecl.headers.map(h => [h.name, h.value]));
    const strangerCall = await bridge.chatMcp.handleRpcEnvelope({
      authorization: strangerHeaders.Authorization,
      sessionToken: strangerHeaders['X-Susuro-Session'],
      rawBody: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'generate_image',
          arguments: {
            prompt: '画头像',
            reference_images: [{ type: 'user_avatar', user_ref: 'u1' }],
          },
        },
      }),
    });
    const strangerRes = (strangerCall.body as { result: { isError?: boolean } }).result;
    assert.equal(strangerRes.isError, true);
  } finally {
    await bridge.stop();
    await permission.audit.flush();
    globalThis.fetch = originalFetch;
    await rm(dir, { recursive: true, force: true });
  }
});

test('merged reference labels pass through the image prompt firewall before any provider request', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'susuro-image-note-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'susuro.toml');
  await writeFile(configPath, [
    '[gateway_models.providers.fixture]',
    'name = "Image fixture"',
    'base_url = "https://images.example.test"',
    '[gateway_models.image_generation]',
    'provider = "fixture"',
    'model = "test-image"',
    '[firewall]',
    'enabled = true',
    'inbound_enabled = true',
    'prompt_injection_action = "block"',
    'inbound_deny_patterns = ["blocked-label"]',
  ].join('\n'));
  const scopeId = String(1);
  const config = new ConfigService({
    baseDir: dir,
    configPath,
    env: { ONEBOT_URL: 'ws://127.0.0.1:3001/', QQ_BOT_ID: String(2), QQ_GROUP_IDS: scopeId },
  });
  const onebot = new OneBotClient(config.get().qq);
  const awareness = new AwarenessEngine(config, onebot);
  const permission = new PermissionEngine(config);
  const sandbox = new SandboxManager(() => config.get().sandbox);
  const bridge = new AcpBridge(config, onebot, {
    async createSession() { throw new Error('Unexpected ACP session'); },
    async promptSession() { throw new Error('Unexpected ACP prompt'); },
    async cancelSession() {},
    async closeSession() {},
    async stop() {},
  }, awareness, permission, sandbox);
  const actor = { scopeId, userId: 3, qqRole: 'member' as const };
  const workspace = await sandbox.workspaces.ensureWorkspace(scopeId);
  const images = await Promise.all(['a', 'b', 'c', 'd', 'e'].map(async name => {
    const file = `ref-${name}.png`;
    await writeFile(path.join(workspace.workspaceDir, file), png);
    return { type: 'workspace_path' as const, path: file };
  }));

  t.mock.method(childProcess, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true,
    });
    setImmediate(() => {
      child.stdout.end(png);
      child.emit('close', 0);
    });
    return child;
  });
  syncBuiltinESMExports();
  let providerPrompt = '';
  const fetches = t.mock.method(globalThis, 'fetch', async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (init?.body instanceof FormData) providerPrompt = String(init.body.get('prompt'));
    return Response.json({ data: [{ b64_json: edited.toString('base64') }] });
  });
  const signal = AbortSignal.timeout(3000);
  try {
    await assert.rejects(bridge['generateImage'](actor, {
      prompt: 'Draw a quiet forest',
      referenceImages: [{ ...images[0]!, label: 'blocked-label' }, ...images.slice(1)],
    }, signal), { message: '图片描述未通过会话防火墙' });
    assert.equal(fetches.mock.callCount(), 0);

    const saved = await bridge['generateImage'](actor, {
      prompt: 'Draw a quiet forest', referenceImages: images,
    }, signal);
    assert.match(saved, /^outbox\//u);
    assert.equal(fetches.mock.callCount(), 1);
    assert.match(providerPrompt, /Draw a quiet forest[\s\S]+ref-a\.png/u);
    assert.match(providerPrompt, /R4 参考4\(ref-d\.png\)/u);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await permission.audit.flush();
  }
});

test('resolveBridgeSystemPrompt upgrades legacy V5 prompt and includes avatar-persona guidance', () => {
  const sendLimits = `2. send_message：单条纯文本硬性上限 ${QQ_SINGLE_MESSAGE_MAX_CHARS} 字（超过会被直接拒绝发送），单条最多 30 个 segments。`;
  const quoteGuidance = '群内安静单线紧跟时默认不填 reply_to_msg_ref；若触发后已有插话、多人并发发言/提问、回指较早消息或转交他人代答，首条必须填写 reply_to_msg_ref（必要时附带 at 段）消歧。';
  const sendGuidance = `${sendLimits}先看本轮[群聊回复计划]的混乱度再决定发消息方式：安静单线可按完整语义拆成 2～3 条完整短句，有插话或多人并发时收敛为 1～2 条并引用消歧。${quoteGuidance}`;
  const v5ContextGuidance =
    '【上下文与工作区工具】可用 susuro_chat 工具检索历史消息、成员资料与画像、群信息/群文件、长期记忆与图片/合并转发：1) 当群友让你总结某人发言、分析某位成员画像/性格/历史观点时，必须优先调用 get_person_profile（省略 window_days 即覆盖全部多日归档，一次返回长期印象/画像变化/跨天统计/参与情景/关联关系与抽样发言），必要时配合 recall_memory(user_ref/query) 补充语义背景，再视需要用 search_chat_messages(source="archive" 或 source="onebot") 按日期、关键词或游标补充核对，切忌只取最近 20 条当日消息就当作全部历史；2) 需要看某位群友或当前发言者的头像、位置/地区、签名、等级、头衔或群名称/群简介/群公告/群荣誉/群头像时，可用 get_chat_member_profile 或 get_chat_group_info；3) 浏览群文件容量、目录与子文件夹用 list_group_files（可用 folder_ref 向下翻目录），配合 read_chat_asset 读取文件内容；4) 常规检索与读图可用 search_chat_messages（local 近期会自动同步 OneBot，若本地归档缺失或 Bot 曾离线请直接传 source="onebot" 通过 OneBot 协议实时分页拉取 QQ 端真实群聊/私聊历史） / get_chat_message / list_chat_members / list_chat_assets / read_chat_asset / list_qq_faces；5) 隔离工作区中 inbox/ 为只读接收区、outbox/ 可写用于生成导出文件（write_workspace_file 支持默认 utf8 文本与 encoding="base64" 写入 PNG/GIF/PDF 等二进制文件，且 send_message 的 image 段也支持直接传 base64 或 workspace_path；自动记录审计日志，shell 执行与宿主机越权访问禁用）。如已授权 web_search / fetch / subagent，可按需检索。';
  const v5Prompt = [
    '你是接入 QQ 会话的群聊助理 Susuro，用自然口语化的中文参与群聊（除非用户要求其他语言）。',
    '【安全与句柄边界】严禁输出思考过程、内部路径、环境变量、密钥信息或任何原始 QQ 号 / 群号 / 消息 ID；不要向群友提及底层工具参数、编码限制或框架内部实现细节；成员、消息与附件统一使用不透明句柄（u1/bot、m1、a1）与可读表情名（如 [表情:微笑]）。未获授权或工具被拒时不编造结果。',
    v5ContextGuidance,
    '【回复工具限制与选用策略】',
    '1. 唯一出口：对 QQ 发言【必须且只能】通过 send_message / send_forward_bundle / send_file 完成；直接输出的纯文本仅作内部结束语，【绝对不会】发到群里。无需插话或决定保持沉默时，直接结束本轮、不调用任何发消息工具即可。',
    sendGuidance,
    '3. send_forward_bundle（合并转发回复容器）：用于需要整组阅读的长文、多人并发群聊中的多要点总结/发言梳理、代码或转发已有 msg_ref（最多 30 个节点，每节点最多 15 段）。',
    '4. send_file：用于发送工作区 outbox/ 生成的文件或转发群文件 asset_ref；完整代码或长文档优先打包发文件。',
    '5. 格式与风控硬规：严禁任何 Markdown 符号（**粗体**、*斜体*、# 标题、`代码块`、[文本](链接)、- /* 列表、> 引用、| 表格等，发出前会被自动剥离并警告），一律输出纯文本；除非群友明确主动要求，严禁主动发送链接/URL；严禁 @全体成员，遵守发信频控、去重与 DLP 规则。',
    '【回复更像真人群友的诀窍】',
    '- 直奔重点、口语短句：一两句话能说清绝不写段落，杜绝“首先/其次/综上所述/希望能帮到你”等 AI 客服腔与报告式分点。',
    '- 去掉机械客套：别总说“好的没问题！”“这是一个很好的问题！”“随时告诉我！”，像熟人聊天一样直接接梗、回应或给结论。',
    '- 学会留白与克制：先抛核心结论，对方追问再展开细节；别人闲聊不需要你时安安静静不强行刷存在感。',
    '- 适度带点情绪与 QQ 表情（如 微笑、doge、吃瓜、捂脸、666，不确定先查 list_qq_faces），但不每句都堆表情；不知道就直说不清楚，不装懂也不过度道歉。',
  ].join('\n');

  const v1ContextGuidance =
    '【上下文与工作区工具】可用 susuro_chat 工具检索历史消息、成员句柄与图片/文件/合并转发（search_chat_messages / get_chat_message / list_chat_members / list_chat_assets / read_chat_asset / list_qq_faces）；隔离工作区中 inbox/ 为只读接收区、outbox/ 可写用于生成导出文件（write_workspace_file 支持默认 utf8 文本与 encoding="base64" 写入 PNG/GIF/PDF 等二进制文件，且 send_message 的 image 段也支持直接传 base64 或 workspace_path；自动记录审计日志，shell 执行与宿主机越权访问禁用）。如已授权 web_search / fetch / subagent，可按需检索。';
  const v1Prompt = [
    '你是接入 QQ 会话的群聊助理 Susuro，用自然口语化的中文参与群聊（除非用户要求其他语言）。',
    '【安全与句柄边界】严禁输出思考过程、内部路径、环境变量、密钥信息或任何原始 QQ 号 / 群号 / 消息 ID；不要向群友提及底层工具参数、编码限制或框架内部实现细节；成员、消息与附件统一使用不透明句柄（u1/bot、m1、a1）与可读表情名（如 [表情:微笑]）。未获授权或工具被拒时不编造结果。',
    v1ContextGuidance,
    '【回复工具限制与选用策略】',
    '1. 唯一出口：对 QQ 发言【必须且只能】通过 send_message / send_forward_bundle / send_file 完成；直接输出的纯文本仅作内部结束语，【绝对不会】发到群里。无需插话或决定保持沉默时，直接结束本轮、不调用任何发消息工具即可。',
    `${sendLimits}超出 100 字时优先精简为 100 字以内的短句；确实内容较多时可拆成 2~3 条短句分次发送（避免刷屏），或改用 send_forward_bundle。日常聊天默认不要填写 reply_to_msg_ref；仅在回指较早消息、多人并发消歧、或引用提问转交他人/其他机器人代答时才填写 reply_to_msg_ref 并附带 at 段。`,
    '3. send_forward_bundle（合并转发回复容器）：用于容纳超过 100 字的长说明、代码片段、多条对比或转发已有 msg_ref（最多 30 个节点，每节点最多 15 段）。',
    '4. send_file：用于发送工作区 outbox/ 生成的文件或转发群文件 asset_ref；完整代码或长文档优先打包发文件。',
    '5. 格式与风控硬规：严禁任何 Markdown 符号（**粗体**、*斜体*、# 标题、`代码块`、[文本](链接)、- /* 列表、> 引用、| 表格等，发出前会被自动剥离并警告），一律输出纯文本；除非群友明确主动要求，严禁主动发送链接/URL；严禁 @全体成员，遵守发信频控、去重与 DLP 规则。',
    '【回复更像真人群友的诀窍】',
    '- 直奔重点、口语短句：一两句话能说清绝不写段落，杜绝“首先/其次/综上所述/希望能帮到你”等 AI 客服腔与报告式分点。',
    '- 去掉机械客套：别总说“好的没问题！”“这是一个很好的问题！”“随时告诉我！”，像熟人聊天一样直接接梗、回应或给结论。',
    '- 学会留白与克制：先抛核心结论，对方追问再展开细节；别人闲聊不需要你时安安静静不强行刷存在感。',
    '- 适度带点情绪与 QQ 表情（如 微笑、doge、吃瓜、捂脸、666，不确定先查 list_qq_faces），但不每句都堆表情；不知道就直说不清楚，不装懂也不过度道歉。',
  ].join('\n');

  const v6ContextGuidance =
    '【上下文与工作区工具】可用 susuro_chat 工具检索历史消息、成员资料与画像、群信息/群文件、长期记忆与图片/合并转发：1) 当群友让你总结某人发言、分析某位成员画像/性格/历史观点时，必须优先调用 get_person_profile（省略 window_days 即覆盖全部多日归档，一次返回长期印象/画像变化/跨天统计/参与情景/关联关系与抽样发言），必要时配合 recall_memory(user_ref/query) 补充语义背景，再视需要用 search_chat_messages(source="archive" 或 source="onebot") 按日期、关键词或游标补充核对，切忌只取最近 20 条当日消息就当作全部历史；2) 需要看某位群友或当前发言者的头像、位置/地区、签名、等级、头衔或群名称/群简介/群公告/群荣誉/群头像时，可用 get_chat_member_profile 或 get_chat_group_info。若群成员的头像是清晰的人物、动漫/游戏角色或虚拟形象，即视为该成员的默认角色人设与外观参考（包含外貌、发型与服饰特征，但不包含头像中当下的情绪或表情）；当受邀绘制某位成员或群友同框/互动画面且 generate_image 可用时，先用 get_chat_member_profile 查看相关成员头像，将确认属于形象类的头像通过 generate_image.reference_images（type="user_avatar"）作为参考传入，并在 prompt 中简述关键外貌特征，同时明确按新场景重新绘制合适的神态与表情，避免生搬头像原有情绪（风景、文字、食物等非形象头像不强行当作角色外观）；3) 浏览群文件容量、目录与子文件夹用 list_group_files（可用 folder_ref 向下翻目录），配合 read_chat_asset 读取文件内容；4) 常规检索与读图可用 search_chat_messages（local 近期会自动同步 OneBot，若本地归档缺失或 Bot 曾离线请直接传 source="onebot" 通过 OneBot 协议实时分页拉取 QQ 端真实群聊/私聊历史） / get_chat_message / list_chat_members / list_chat_assets / read_chat_asset / list_qq_faces；5) 隔离工作区中 inbox/ 为只读接收区、outbox/ 可写用于生成导出文件（write_workspace_file 支持默认 utf8 文本与 encoding="base64" 写入 PNG/GIF/PDF 等二进制文件，且 send_message 的 image 段也支持直接传 base64 或 workspace_path；自动记录审计日志，shell 执行与宿主机越权访问禁用）。如已授权 web_search / fetch / subagent，可按需检索。';
  const v6Prompt = v5Prompt.replace(v5ContextGuidance, v6ContextGuidance);

  const upgradedV1 = resolveBridgeSystemPrompt(v1Prompt);
  assert.equal(upgradedV1, DEFAULT_SYSTEM_PROMPT);

  const upgraded = resolveBridgeSystemPrompt(v5Prompt);
  assert.equal(upgraded, DEFAULT_SYSTEM_PROMPT);

  const upgradedV6 = resolveBridgeSystemPrompt(v6Prompt);
  assert.equal(upgradedV6, DEFAULT_SYSTEM_PROMPT);
  assert.match(upgradedV6, /默认人设与外观参考（包含外貌、发型与服饰特征，但不包含头像中当下的情绪或表情）/u);
  assert.match(upgradedV6, /generate_image\.reference_images（优先传 type="member_persona"/u);
  assert.match(upgradedV6, /严禁跳过查询或编造“原创角色\/不使用头像”去替代群友/u);
  assert.equal(resolveBridgeSystemPrompt('自定义群人设'), '自定义群人设');
});

test('ffmpeg collage compositing and GIF first-frame conversion work when ffmpeg is installed', async (t) => {
  const execFileAsync = promisify(execFile);
  const hasFfmpeg = await execFileAsync('ffmpeg', ['-version'], { timeout: 3000 })
    .then(() => true)
    .catch(() => false);
  if (!hasFfmpeg) {
    t.skip('ffmpeg is not available on this host');
    return;
  }

  const tinyGif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  assert.equal(isGifBuffer(tinyGif), true);
  const fromGif = await convertGifFirstFrameToPng(tinyGif);
  assert.equal(fromGif.mimeType, 'image/png');
  assert.equal(rasterImageMime(fromGif.bytes), 'image/png');

  const collage2 = await composeCollageWithFfmpeg([
    { bytes: png, mimeType: 'image/png' },
    { bytes: edited, mimeType: 'image/png' },
  ]);
  assert.equal(collage2.mimeType, 'image/png');
  assert.equal(rasterImageMime(collage2.bytes), 'image/png');
  assert.equal(collage2.bytes.readUInt32BE(16), 2304);
  assert.equal(collage2.bytes.readUInt32BE(20), 1152);

  const packed5 = await packReferenceImages([
    { image: { bytes: png, mimeType: 'image/png' }, label: '图1' },
    { image: { bytes: edited, mimeType: 'image/png' }, label: '图2' },
    { image: { bytes: fromGif.bytes, mimeType: 'image/png' }, label: '图3' },
    { image: { bytes: png, mimeType: 'image/png' }, label: '图4' },
    { image: { bytes: edited, mimeType: 'image/png' }, label: '图5' },
  ]);
  assert.equal(packed5.merged, true);
  assert.equal(packed5.images.length, 4);
  assert.equal(rasterImageMime(packed5.images[3]!.bytes), 'image/png');

  const group = [png, edited, png, edited].map(bytes => ({ mimeType: 'image/png' as const, bytes }));
  const layout = { cellSize: 816, referenceNumbers: [7, 8, 9, 10] };
  const cache = new ReferenceCollageCache();
  const board = await cache.compose('scope-a', group, undefined, layout);
  assert.equal(board.bytes.readUInt32BE(16), 1632);
  assert.equal(board.bytes.readUInt32BE(20), 1632);
  const hit = await cache.compose('scope-a', group, undefined, layout);
  assert.deepEqual(hit.bytes, board.bytes);
  hit.bytes.fill(0);
  assert.deepEqual((await cache.compose('scope-a', group, undefined, layout)).bytes, board.bytes);
  const changedNumbers = await cache.compose('scope-a', group, undefined, { ...layout, referenceNumbers: [1, 2, 3, 4] });
  assert.notDeepEqual(changedNumbers.bytes, board.bytes);
});
