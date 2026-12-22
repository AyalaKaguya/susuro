import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AcpDriver, AcpPromptImage, AcpPromptResult, AcpSessionCreateOptions, AcpSessionHandle } from '../acp/client.js';
import { AcpBridge } from '../bridge/bridge.js';
import { ChatContextStore } from '../bridge/chat-context-store.js';
import { ChatMcpServer } from '../bridge/chat-mcp-server.js';
import { ContextBuffer } from '../bridge/context-buffer.js';
import type { MemoryRecallContextRequest } from '../bridge/conversation-loop.js';
import { OpaqueIdMapper } from '../bridge/opaque-ids.js';
import { MAX_INLINE_FILE_BYTES } from '../bridge/reply-format.js';
import { ConfigService } from '../infra/config/service.js';
import { AwarenessEngine } from '../infra/awareness/engine.js';
import { FirewallEngine } from '../infra/firewall/engine.js';
import { PermissionEngine } from '../infra/permission/engine.js';
import { SandboxManager } from '../infra/sandbox/manager.js';
import type { OneBotClient, OneBotQueryAction, QQActionResult } from '../onebot/client.js';
import { parseMessageContent, type QQAction, type QQInbound, type RecordData } from '../onebot/protocol.js';
import { faceIdToName, faceNameToId, listKnownFaces, replaceFaceIdsInText } from '../onebot/qq-faces.js';

class MockOneBot extends EventEmitter {
  readonly sent: Array<{ scopeId: string; action: QQAction }> = [];
  readonly ownIds = new Set<string>();
  forwardPayload: RecordData | undefined;

  isOwnMessage(groupId: string, messageId: string): boolean {
    return this.ownIds.has(`${groupId}:${messageId}`);
  }

  async query(action: OneBotQueryAction, params: RecordData = {}): Promise<unknown> {
    if (action === 'get_group_info') {
      return { group_id: params.group_id, group_name: '测试研发群', member_count: 12 };
    }
    if (action === 'get_group_member_list') {
      return [
        { user_id: 20001, nickname: '张三', card: '张三Dev', role: 'member' },
        { user_id: 20002, nickname: '李四', role: 'admin' },
      ];
    }
    if (action === 'get_group_root_files') {
      return {
        files: [
          {
            file_id: 'gf-root-1',
            busid: 102,
            file_name: 'release-notes.txt',
            file_size: 128,
            uploader: 20002,
            upload_time: Math.floor(Date.now() / 1000),
          },
        ],
      };
    }
    if (action === 'get_forward_msg') {
      return this.forwardPayload;
    }
    return undefined;
  }

  async send(groupId: string, requested: QQAction): Promise<QQActionResult> {
    this.sent.push({ scopeId: groupId, action: requested });
    const messageId = `out-${this.sent.length}`;
    this.ownIds.add(`${groupId}:${messageId}`);
    return {
      groupId,
      action: requested.action,
      echo: `echo-${this.sent.length}`,
      outcome: 'confirmed',
      messageId,
      retcode: 0,
    };
  }
}

test('AcpBridge reuses asynchronous audio for spoken wake, context and scoped MCP tools', async () => {
  let finishAudioTurn!: () => void;
  const audioTurn = new Promise<void>(resolve => { finishAudioTurn = resolve; });
  const baseDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-bridge-audio-'));
  const configPath = path.join(baseDir, 'susuro.toml');
  let bridge: AcpBridge | undefined;
  let permission: PermissionEngine | undefined;
  try {
    await writeFile(configPath, '[awareness]\nwake_words = ["苏苏洛"]\n');
    const config = new ConfigService({
      baseDir,
      configPath,
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
      },
    });
    const scopeId = '100000001';
    const onebot = new MockOneBot();
    permission = new PermissionEngine(config);
    const sandbox = new SandboxManager(() => config.get().sandbox);
    const awareness = new AwarenessEngine(config, onebot as unknown as OneBotClient);
    const prompts: string[] = [];
    const mcp: { url?: string; headers?: Record<string, string> } = {};
    bridge = new AcpBridge(config, onebot as unknown as OneBotClient, {
      async createSession(options) {
        const server = options?.mcpServers?.[0];
        mcp.url = server?.url;
        mcp.headers = Object.fromEntries(server?.headers.map(header => [header.name, header.value]) ?? []);
        return { sessionId: 'audio-turn' };
      },
      async promptSession(_id, text) {
        prompts.push(text);
        await audioTurn;
        return { outputText: 'NO_REPLY', stopReason: 'end_turn', toolCalls: [] };
      },
      async cancelSession() {},
      async closeSession() {},
      async stop() {},
    }, awareness, permission, sandbox);
    const statuses = new Map<string, { status: 'pending' | 'ready'; text?: string }>();
    let waited = false;
    const wav = Buffer.from('test audio bytes');
    bridge.setAudioHooks({
      ingest: inbound => statuses.set(inbound.messageId!, { status: 'pending' }),
      forget: inbound => statuses.delete(inbound.messageId!),
      get: (scope, id) => {
        const status = scope === scopeId ? statuses.get(id) : undefined;
        return status ? [{ segmentIndex: 0, ...status }] : [];
      },
      wait: async (_scope, id) => {
        waited = true;
        statuses.set(id, { status: 'ready', text: '稍后完成的录音' });
      },
      download: async () => ({ bytes: wav, extension: '.wav' }),
    });
    bridge.start();
    const makeInbound = (id: string, segments: unknown): QQInbound => ({
      ...parseMessageContent(segments, 100000005),
      kind: 'message',
      groupId: scopeId,
      userId: 20001,
      botId: 100000005,
      messageId: id,
      ts: Date.now(),
      trust: 'NORMAL',
    });
    const clip = makeInbound('43201987', [{ type: 'record', data: { file: 'voice.amr' } }]);
    onebot.emit('inbound', clip);
    assert.equal(statuses.get(clip.messageId!)?.status, 'pending');
    assert.equal(prompts.length, 0);
    const transcript = '苏苏洛，附近有早餐店吗';
    statuses.set(clip.messageId!, { status: 'ready', text: transcript });
    bridge.handleAudioTranscript(clip, transcript);
    bridge.handleAudioTranscript(clip, transcript);
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => { clearInterval(check); reject(new Error('Audio turn did not run')); }, 3000);
      const check = setInterval(() => {
        if (!prompts.length) return;
        clearInterval(check);
        clearTimeout(timeout);
        resolve();
      }, 5);
    });
    assert.equal(prompts.length, 1);
    assert.match(prompts[0]!, /语音转写: 苏苏洛，附近有早餐店吗/u);
    assert.doesNotMatch(prompts[0]!, /43201987/u);
    const clipRef = bridge.contextStore.getMapper(scopeId).toMsgRef(clip.messageId!);
    assert.ok(mcp.url && mcp.headers);
    const tool = (name: string, args: Record<string, unknown>) =>
      callMcpHttp(mcp.url!, mcp.headers!, 'tools/call', { name, arguments: args }, bridge?.chatMcp);
    statuses.set(clip.messageId!, { status: 'pending' });
    const waitedResult = await tool('get_media_description', { msg_ref: clipRef, wait_ms: 100 });
    assert.ok(waited);
    assert.match(JSON.stringify(waitedResult.body), /稍后完成的录音/u);
    const download = await tool('download_chat_audio', { msg_ref: clipRef, segment_index: 0 });
    assert.match(JSON.stringify(download.body), /inbox\/m\d+-audio-0\.wav/u);
    assert.deepEqual(await readFile(await sandbox.resolveSafePath(scopeId, `inbox/${clipRef}-audio-0.wav`)), wav);
    onebot.emit('inbound', { ...clip, kind: 'recall' });
    const denied = await tool('get_media_description', { msg_ref: clipRef });
    assert.match(JSON.stringify(denied.body), /"isError":true/u);
  } finally {
    finishAudioTurn();
    await bridge?.stop();
    await permission?.audit.flush();
    await rm(baseDir, { recursive: true, force: true });
  }
});

async function callMcpHttp(
  url: string,
  headers: Record<string, string>,
  method: string,
  params: Record<string, unknown> = {},
  chatMcp?: ChatMcpServer,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const rawBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
      body: rawBody,
    });
    const body = (await res.json()) as Record<string, unknown>;
    return { status: res.status, body };
  } catch (err) {
    // Restricted sandboxes may block loopback TCP connect (EACCES); verify same envelope handler directly.
    if (chatMcp) {
      const envRes = await chatMcp.handleRpcEnvelope({
        method: 'POST',
        url: '/mcp',
        authorization: headers.Authorization,
        sessionToken: headers['X-Susuro-Session'],
        rawBody,
      });
      return { status: envRes.status, body: (envRes.body ?? {}) as Record<string, unknown> };
    }
    throw err;
  }
}

test('video download is explicit and analysis takes any local video in the conversation workspace', async t => {
  const baseDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-bridge-video-'));
  const cfg = new ConfigService({ baseDir, env: {
    ONEBOT_URL: 'ws://127.0.0.1:3001/', QQ_BOT_ID: '100000005', QQ_GROUP_IDS: '100000001',
  } });
  const scopeId = '100000001';
  const onebot = new MockOneBot();
  const permission = new PermissionEngine(cfg);
  const sandbox = new SandboxManager(() => cfg.get().sandbox);
  const awareness = new AwarenessEngine(cfg, onebot as unknown as OneBotClient);
  let mcp: NonNullable<AcpSessionCreateOptions['mcpServers']>[number] | undefined;
  let resolvePrompt!: (text: string) => void;
  const capturedPrompt = new Promise<string>(resolve => { resolvePrompt = resolve; });
  let finishVideoTurn!: () => void;
  const videoTurn = new Promise<void>(resolve => { finishVideoTurn = resolve; });
  const bridge = new AcpBridge(cfg, onebot as unknown as OneBotClient, {
    async createSession(options) {
      mcp = options?.mcpServers?.[0];
      return { sessionId: 'video-turn' };
    },
    async promptSession(_id, text) {
      resolvePrompt(text);
      await videoTurn;
      return { outputText: 'NO_REPLY', stopReason: 'end_turn', toolCalls: [] };
    },
    async cancelSession() {},
    async closeSession() {},
    async stop() {},
  }, awareness, permission, sandbox);
  let calls = 0;
  const evidenceMessages: string[] = [];
  const mp4 = Buffer.from('0000ftypisomvideo');
  const fetches = t.mock.method(globalThis, 'fetch', async () => new Response(mp4));
  bridge.setVideoHooks({
    enabled: () => true,
    inspect: async (scope, file, options) => {
      calls += 1;
      assert.equal(scope, scopeId);
      assert.equal(file.mimeType, 'video/mp4');
      assert.deepEqual(file.bytes, mp4);
      assert.deepEqual(options, { mode: 'both', startSec: 1, endSec: 3 });
      return { start_sec: 1, end_sec: 3, duration_sec: 4, summary: '画面内容', audio: { status: 'ready', text: '20001 在说话' } };
    },
    recordEvidence: (_scope, evidence) => {
      assert.equal(evidence.segmentIndex, 1);
      evidenceMessages.push(evidence.messageId);
    },
  });
  const makeInbound = (messageId: string, segments: unknown): QQInbound => ({
    ...parseMessageContent(segments, 100000005), kind: 'message', groupId: scopeId, messageId,
    userId: 20001, botId: 100000005, ts: Date.now(), trust: 'NORMAL', sender: { role: 'member' },
  });
  try {
    await bridge.chatMcp.start();
    bridge.start();
    onebot.forwardPayload = { messages: [{ user_id: 20001, content: [{ type: 'video', data: { url: 'https://media.qq.com/forward.mp4' } }] }] };
    const forwarded = bridge.contextStore.recordInbound(makeInbound('542030123', [{ type: 'forward', data: { id: 'forward' } }]));
    const videoFile = bridge.contextStore.recordInbound(makeInbound('542030125', [
      { type: 'text', data: { text: '视频文件' } },
      { type: 'file', data: { name: 'movie.mp4', file_id: 'sample-upload', url: 'https://media.qq.com/file.mp4' } },
    ]));
    onebot.emit('inbound', makeInbound('542030124', [
      { type: 'at', data: { qq: '100000005' } }, { type: 'video', data: { url: 'https://media.qq.com/direct.mp4' } },
      { type: 'text', data: { text: '看看视频里说了什么' } },
    ]));
    const timeout = setTimeout(() => resolvePrompt(''), 3000);
    const prompt = await capturedPrompt.finally(() => clearTimeout(timeout));
    assert.match(prompt, /把返回的 workspace_path 和问题交给/u);
    assert.match(prompt, /inspect_video/u);
    assert.doesNotMatch(prompt, /542030124|media\.qq\.com/u);
    assert.ok(mcp);
    const token = mcp.headers.find(header => header.name === 'X-Susuro-Session')?.value;
    const headers = Object.fromEntries(mcp.headers.map(header => [header.name, header.value]));
    const invoke = (name: string, args: Record<string, unknown>, withHeaders = headers) =>
      callMcpHttp(mcp!.url, withHeaders, 'tools/call', { name, arguments: args }, bridge.chatMcp);
    const assetRefs = bridge.contextStore.getVideoRefs(scopeId, '542030124');
    assert.equal(assetRefs.length, 1);
    assert.match(prompt, new RegExp(`"asset_ref":"${assetRefs[0]}"`, 'u'));
    const forward = await invoke('read_chat_asset', { asset_ref: forwarded.assetRefs[0] });
    assert.match(JSON.stringify(forward.body), /\[视频\]/u);
    assert.doesNotMatch(JSON.stringify(forward.body), /forward\.mp4|kind\\?":\\?"video/u);
    const ref = assetRefs[0]!;
    const paths: string[] = [];
    const videoArgs = { mode: 'both', start_sec: 1, end_sec: 3 };
    for (const asset_ref of [ref, videoFile.assetRefs[0]!]) {
      const downloaded = await invoke('read_chat_asset', { asset_ref });
      const output = (downloaded.body as { result: { isError: boolean; content: { text: string }[] } }).result;
      assert.equal(output.isError, false);
      const download = JSON.parse(output.content[0]!.text) as { workspace_path: string; mime_type: string };
      assert.equal(download.mime_type, 'video/mp4');
      assert.match(download.workspace_path, /^inbox\/video-.*\.mp4$/u);
      paths.push(download.workspace_path);
      const result = await invoke('inspect_video', { workspace_path: download.workspace_path, ...videoArgs });
      assert.match(JSON.stringify(result.body), /画面内容/u);
      assert.doesNotMatch(JSON.stringify(result.body), /54203012[45]|sample-upload|media\.qq\.com/u);
    }
    const ws = await sandbox.workspaces.ensureWorkspace(scopeId);
    await writeFile(path.join(ws.workspaceDir, 'outbox', 'local.bin'), mp4);
    const localResult = await invoke('inspect_video', { workspace_path: 'outbox/local.bin', ...videoArgs });
    assert.match(JSON.stringify(localResult.body), /画面内容/u);
    assert.deepEqual(evidenceMessages, ['542030124', '542030125']);
    assert.equal(fetches.mock.calls.filter(call => String(call.arguments[0]).startsWith('https://media.qq.com/')).length, 2);
    for (const args of [{ asset_ref: ref }, { workspace_path: paths[0], url: 'https://media.qq.com/other.mp4' },
      { workspace_path: '../outside.mp4' }, { workspace_path: '/tmp/host.mp4' }]) {
      assert.match(JSON.stringify((await invoke('inspect_video', { ...args, ...videoArgs })).body), /"isError":true/u);
    }
    const otherScope = await sandbox.workspaces.ensureWorkspace('100000002');
    const otherPath = path.join(otherScope.workspaceDir, 'foreign.mp4');
    await writeFile(otherPath, mp4);
    await symlink(otherPath, path.join(ws.workspaceDir, 'outbox', 'foreign.mp4'));
    assert.match(JSON.stringify((await invoke('inspect_video', { workspace_path: 'outbox/foreign.mp4', ...videoArgs })).body), /"isError":true/u);
    bridge.contextStore.forgetDirectVideo(scopeId, '542030124');
    assert.match(JSON.stringify((await invoke('inspect_video', { workspace_path: paths[0], ...videoArgs })).body), /撤回|不存在/u);
    const foreign = bridge.chatMcp.registerSession('100000002', { scopeId: '100000002', userId: 20001, qqRole: 'member' });
    assert.match(JSON.stringify((await invoke('inspect_video', { workspace_path: paths[1], ...videoArgs }, { ...headers, 'X-Susuro-Session': foreign })).body), /"isError":true/u);
    assert.equal(calls, 3);
    bridge.chatMcp.unregisterSession(token);
    bridge.chatMcp.unregisterSession(foreign);
  } finally {
    finishVideoTurn();
    await bridge.stop();
    await permission.audit.flush();
    await rm(baseDir, { recursive: true, force: true });
  }
});

test('MCP notifies the turn once on confirmed delivery and attributes late receipts to the sending turn', async () => {
  let markSendStarted!: () => void;
  const sendStarted = new Promise<void>(resolve => { markSendStarted = resolve; });
  let confirmSend!: () => void;
  const allowConfirmation = new Promise<void>(resolve => { confirmSend = resolve; });
  const server = new ChatMcpServer(new ChatContextStore({ botId: 100000005 }), {
    async sendSegments({ summaryText }) {
      if (summaryText === '发送失败') return { sent: false };
      if (summaryText === '延迟确认') {
        markSendStarted();
        await allowConfirmation;
      }
      return { sent: true };
    },
    async sendForwardBundle() { return { sent: false }; },
    async sendFile() { return { sent: false }; },
  });
  await server.start();
  try {
    const scopeId = '100000001';
    const actor = { scopeId, userId: 20001 };
    const token = server.registerSession(scopeId);
    const declaration = server.getMcpDeclaration(token);
    const headers = Object.fromEntries(declaration.headers.map(header => [header.name, header.value]));
    const send = (text: string) => callMcpHttp(declaration.url, headers, 'tools/call', {
      name: 'send_message',
      arguments: { segments: [{ type: 'text', text }] },
    }, server);
    const notified: string[] = [];

    server.beginTurn(token, { actor, onFirstDelivery: () => notified.push('first') });
    const failed = await send('发送失败');
    assert.match(JSON.stringify(failed.body), /"isError":true/u);
    assert.equal(notified.length, 0);
    assert.equal(server.getTurnSentCount(token), 0);

    const delayed = send('延迟确认');
    await Promise.race([sendStarted, delayed.then(() => assert.fail('Expected the send to wait for confirmation'))]);
    server.beginTurn(token, { actor, onFirstDelivery: () => notified.push('second') });
    confirmSend();
    assert.match(JSON.stringify((await delayed).body), /"isError":false/u);
    assert.deepEqual(notified, ['first']);
    assert.equal(server.getTurnSentCount(token), 0);

    assert.match(JSON.stringify((await send('第一句')).body), /"isError":false/u);
    assert.match(JSON.stringify((await send('第二句')).body), /"isError":false/u);
    assert.deepEqual(notified, ['first', 'second']);
    assert.equal(server.getTurnSentCount(token), 2);
  } finally {
    confirmSend();
    await server.stop();
  }
});

test('voice replies work in groups and private chat, pass long text, and enforce the outbound firewall', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'susuro-voice-reply-'));
  const configPath = path.join(directory, 'susuro.toml');
  const requests: string[] = [];
  const wav = Buffer.alloc(44);
  wav.write('RIFF', 0);
  wav.write('WAVE', 8);
  const tts = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    const body = JSON.parse(Buffer.concat(parts).toString()) as { input: string; voice: string };
    requests.push(body.input);
    assert.equal(body.voice, 'susuro');
    response.writeHead(200, { 'Content-Type': 'audio/wav' }).end(wav);
  });
  await new Promise<void>(resolve => tts.listen(0, '127.0.0.1', resolve));
  const address = tts.address();
  assert.ok(address && typeof address === 'object');
  await writeFile(configPath, `[gateway_models.tts]\nbase_url = "http://127.0.0.1:${address.port}"\nmodel = "model"\nvoice = "susuro"\n[firewall]\noutbound_deny_patterns = ["禁止"]\n`);
  const config = new ConfigService({ baseDir: directory, configPath, env: {
    ONEBOT_URL: 'ws://127.0.0.1:3001/', QQ_BOT_ID: '100000005', QQ_GROUP_IDS: '100000001',
  } });
  const onebot = new MockOneBot();
  const permission = new PermissionEngine(config);
  const bridge = new AcpBridge(config, onebot as unknown as OneBotClient, {
    async createSession() { return { sessionId: 'voice-test' }; },
    async promptSession() { return { outputText: '', stopReason: 'end_turn', toolCalls: [] }; },
    async cancelSession() {}, async closeSession() {}, async stop() {},
  }, new AwarenessEngine(config, onebot as unknown as OneBotClient), permission,
  new SandboxManager(() => config.get().sandbox));
  const sendVoice = (bridge as unknown as { sendVoiceReply: (params: {
    scopeId: string; text: string; canSend: () => boolean;
  }) => Promise<{ sent: boolean; reason?: string }> }).sendVoiceReply.bind(bridge);
  const server = new ChatMcpServer(new ChatContextStore({ botId: 100000005 }), {
    canSendVoice: scope => /^(?:private:)?\d+$/u.test(scope) && Boolean(config.get().gatewayModels.tts),
    sendVoice,
    async sendSegments() { return { sent: false }; },
    async sendForwardBundle() { return { sent: false }; },
    async sendFile() { return { sent: false }; },
  });
  await server.start();
  try {
    const invoke = (scope: string) => {
      const decl = server.getMcpDeclaration(server.registerSession(scope));
      const headers = Object.fromEntries(decl.headers.map(h => [h.name, h.value]));
      return async (method: string, params: Record<string, unknown> = {}) => {
        const reply = await callMcpHttp(decl.url, headers, method, params, server);
        return reply.body.result as { tools?: { name: string }[]; isError?: boolean };
      };
    };
    const group = invoke('100000001');
    const privateChat = invoke('private:20001');
    assert.ok((await group('tools/list')).tools?.some(t => t.name === 'send_voice_reply'));
    assert.equal((await privateChat('tools/list')).tools?.some(t => t.name === 'send_voice_reply'), true);
    for (const args of [{ text: '禁止' }, { text: '好', scopeId: '100000002' }]) {
      assert.equal((await group('tools/call', { name: 'send_voice_reply', arguments: args })).isError, true);
    }
    assert.equal(requests.length, 0);
    assert.equal((await privateChat('tools/call', { name: 'send_voice_reply', arguments: { text: '好'.repeat(21) } })).isError, false);
    assert.equal((await group('tools/call', { name: 'send_voice_reply', arguments: { text: '早点休息呀' } })).isError, false);
    assert.deepEqual(requests, ['好'.repeat(21), '早点休息呀']);
    assert.equal(onebot.sent.length, 2);
    const privateAction = onebot.sent[0]?.action;
    assert.equal(privateAction?.action, 'send_private_msg');
    if (privateAction?.action === 'send_private_msg') assert.equal(privateAction.params.user_id, 20001);
    const action = onebot.sent[1]?.action;
    assert.equal(action?.action, 'send_group_msg');
    if (action?.action === 'send_group_msg') {
      assert.deepEqual(action.params.message, [{ type: 'record', data: { file: `base64://${wav.toString('base64')}` } }]);
    }
    await writeFile(configPath, '');
    assert.equal(config.reload().ok, true);
    assert.equal((await group('tools/list')).tools?.some(t => t.name === 'send_voice_reply'), false);
    assert.equal((await group('tools/call', { name: 'send_voice_reply', arguments: { text: '再见' } })).isError, true);
    assert.equal(onebot.sent.length, 2);
  } finally {
    await server.stop();
    await permission.audit.flush();
    await new Promise<void>(resolve => tts.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test('voice replies queue per conversation, continue after failures and allow other conversations', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'susuro-voice-queue-'));
  const configPath = path.join(directory, 'susuro.toml');
  const requests: string[] = [];
  let releaseFirst!: () => void;
  const firstStarted = new Promise<void>(resolve => { releaseFirst = resolve; });
  let finishFirst!: () => void;
  const firstGate = new Promise<void>(resolve => { finishFirst = resolve; });
  const wav = Buffer.alloc(44);
  wav.write('RIFF', 0);
  wav.write('WAVE', 8);
  const tts = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    const { input } = JSON.parse(Buffer.concat(parts).toString()) as { input: string };
    requests.push(input);
    if (input === '第一条') {
      releaseFirst();
      await firstGate;
    }
    if (input === '失败') {
      response.writeHead(500).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'audio/wav' }).end(wav);
  });
  await new Promise<void>(resolve => tts.listen(0, '127.0.0.1', resolve));
  const address = tts.address();
  assert.ok(address && typeof address === 'object');
  await writeFile(configPath, `[gateway_models.tts]\nbase_url = "http://127.0.0.1:${address.port}"\nmodel = "model"\nvoice = "susuro"\n`);
  const config = new ConfigService({ baseDir: directory, configPath, env: {
    ONEBOT_URL: 'ws://127.0.0.1:3001/', QQ_BOT_ID: '100000005', QQ_GROUP_IDS: '100000001,100000002',
  } });
  const onebot = new MockOneBot();
  const permission = new PermissionEngine(config);
  const bridge = new AcpBridge(config, onebot as unknown as OneBotClient, {
    async createSession() { return { sessionId: 'voice-queue-test' }; },
    async promptSession() { return { outputText: '', stopReason: 'end_turn', toolCalls: [] }; },
    async cancelSession() {}, async closeSession() {}, async stop() {},
  }, new AwarenessEngine(config, onebot as unknown as OneBotClient), permission,
  new SandboxManager(() => config.get().sandbox));
  const send = (bridge as unknown as { sendVoiceReply: (params: {
    scopeId: string; text: string; canSend: () => boolean;
  }) => Promise<{ sent: boolean }> }).sendVoiceReply.bind(bridge);
  const sendTo = (scopeId: string, text: string) => send({ scopeId, text, canSend: () => true });
  try {
    const first = sendTo('100000001', '第一条');
    await firstStarted;
    const failed = sendTo('100000001', '失败');
    const third = sendTo('100000001', '第三条');
    assert.equal((await sendTo('100000002', '另一群')).sent, true);
    assert.deepEqual(requests, ['第一条', '另一群']);
    finishFirst();
    assert.equal((await first).sent, true);
    assert.equal((await failed).sent, false);
    assert.equal((await third).sent, true);
    assert.deepEqual(requests, ['第一条', '另一群', '失败', '第三条']);
    assert.deepEqual(onebot.sent.map(item => item.scopeId), ['100000002', '100000001', '100000001']);
  } finally {
    finishFirst();
    await permission.audit.flush();
    await new Promise<void>(resolve => tts.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test('image description lookup stays in the current session and supports waiting', async () => {
  const store = new ChatContextStore({ botId: 1 });
  const message: QQInbound = {
    kind: 'message', groupId: '123', userId: 2, botId: 1, messageId: '42',
    segments: [], images: [{ file: 'image' }], text: '[图片]', directText: '',
    mentionedUserIds: [], isAtBot: false, hasForward: false, imageCount: 1,
    faceIds: [], ts: Date.now(), trust: 'NORMAL',
  };
  const ref = store.recordInbound(message).msgRef;
  let waited = false;
  const server = new ChatMcpServer(store, {
    getImageHooks: () => ({
      ingest: () => {}, forget: () => {},
      get: (scope, id) => scope === '123' && id === '42'
        ? waited ? { status: 'ready', text: '图片里是一只猫' } : { status: 'pending' }
        : undefined,
      wait: async () => { waited = true; },
    }),
    canAccessAudio: (_scope, actor) => Boolean(actor),
    async sendSegments() { return { sent: false }; },
    async sendForwardBundle() { return { sent: false }; },
    async sendFile() { return { sent: false }; },
  });
  await server.start();
  try {
    const token = server.registerSession('123');
    server.beginTurn(token, { actor: { scopeId: '123', userId: 2 } });
    const declaration = server.getMcpDeclaration(token);
    const headers = Object.fromEntries(declaration.headers.map(header => [header.name, header.value]));
    const listed = await callMcpHttp(declaration.url, headers, 'tools/list', {}, server);
    assert.match(JSON.stringify(listed.body), /get_media_description/);
    const invalidWait = await callMcpHttp(declaration.url, headers, 'tools/call', {
      name: 'get_media_description', arguments: { msg_ref: ref, wait_ms: 5001 },
    }, server);
    assert.match(JSON.stringify(invalidWait.body), /wait_ms.*0～5000/u);
    assert.equal(waited, false);
    const result = await callMcpHttp(declaration.url, headers, 'tools/call', {
      name: 'get_media_description', arguments: { msg_ref: ref, wait_ms: 100 },
    }, server);
    assert.equal(waited, true);
    assert.match(JSON.stringify(result.body), /图片里是一只猫/);
    const other = server.registerSession('456');
    server.beginTurn(other, { actor: { scopeId: '456', userId: 2 } });
    const otherDecl = server.getMcpDeclaration(other);
    const otherHeaders = Object.fromEntries(otherDecl.headers.map(header => [header.name, header.value]));
    const denied = await callMcpHttp(otherDecl.url, otherHeaders, 'tools/call', {
      name: 'get_media_description', arguments: { msg_ref: ref },
    }, server);
    assert.match(JSON.stringify(denied.body), /"isError":true/);
  } finally {
    await server.stop();
  }
});

test('vision image reads use QQ media sources and identify the actual image format', async () => {
  const jpeg = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70]);
  let imageQueries = 0;
  const onebot = {
    async query(action: string) {
      if (action === 'get_image') {
        imageQueries++;
        return { base64: jpeg.toString('base64') };
      }
      return undefined;
    },
  } as unknown as OneBotClient;
  const store = new ChatContextStore({ botId: 1, onebot });
  const inbound: QQInbound = {
    kind: 'message', groupId: '123', userId: 2, botId: 1, messageId: '42',
    segments: [], images: [{ file: 'image' }], text: '[图片]', directText: '',
    mentionedUserIds: [], isAtBot: false, hasForward: false, imageCount: 1,
    faceIds: [], ts: Date.now(), trust: 'NORMAL',
  };
  const ref = store.recordInbound(inbound).assetRefs[0]!;
  assert.deepEqual(await store.readImageForVision('123', ref), { mimeType: 'image/jpeg', data: jpeg.toString('base64') });
  assert.equal(imageQueries, 1);
  const other = store.recordInbound({ ...inbound, messageId: '43', images: [{ url: 'http://127.0.0.1:9/private' }] });
  await assert.rejects(store.readImageForVision('123', other.assetRefs[0]!));
});

test('vision upgrades legacy QQ image URLs to HTTPS and rejects similarly named hosts', async () => {
  const originalFetch = globalThis.fetch;
  const jpeg = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70]);
  const visited: string[] = [];
  globalThis.fetch = (async input => {
    visited.push(String(input));
    return new Response(jpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } });
  }) as typeof fetch;
  try {
    const store = new ChatContextStore({ botId: 1 });
    const inbound: QQInbound = {
      kind: 'message', groupId: '123', userId: 2, botId: 1, messageId: '42',
      segments: [], images: [{ url: 'https://multimedia.nt.qq.com.cn/download?id=1' }],
      text: '[图片]', directText: '', mentionedUserIds: [], isAtBot: false, hasForward: false,
      imageCount: 1, faceIds: [], ts: Date.now(), trust: 'NORMAL',
    };
    const ref = store.recordInbound(inbound).assetRefs[0]!;
    assert.equal((await store.readImageForVision('123', ref)).mimeType, 'image/jpeg');
    const legacy = store.recordInbound({ ...inbound, messageId: '43', images: [{ url: 'http://gchat.qpic.cn/pic?term=2&file=abc%2B123' }] });
    assert.equal((await store.readImageForVision('123', legacy.assetRefs[0]!)).mimeType, 'image/jpeg');
    const bad = store.recordInbound({ ...inbound, messageId: '44', images: [{ url: 'http://gchat.qpic.cn.example.org/download' }] });
    await assert.rejects(store.readImageForVision('123', bad.assetRefs[0]!));
    assert.deepEqual(visited, [
      'https://multimedia.nt.qq.com.cn/download?id=1', 'https://gchat.qpic.cn/pic?term=2&file=abc%2B123',
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('image recovery tries every source and matches the requested file in a multi-image message', async t => {
  const jpeg = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70]);
  const cdn = 'https://multimedia.nt.qq.com.cn/';
  const query = t.mock.fn(async (action: OneBotQueryAction, _params: RecordData) => {
    if (action === 'get_image') return { base64: Buffer.from('not an image').toString('base64'), url: cdn + 'still-expired' };
    if (action === 'get_msg') return { group_id: 123, message: [
      { type: 'image', data: { file: 'first.jpg', url: cdn + 'first' } },
      { type: 'image', data: { file: 'second.jpg', url: cdn + 'second-renewed' } },
    ] };
    return undefined;
  });
  const downloads = t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0]) => {
    switch (String(input)) {
      case cdn + 'second-old': return Response.json({ retcode: -5503010 });
      case cdn + 'still-expired': return new Response(null, { status: 403 });
      case cdn + 'second-renewed': return new Response(jpeg);
      default: assert.fail('Downloaded an image for a different attachment');
    }
  });
  const store = new ChatContextStore({ botId: 1, onebot: { query } as unknown as OneBotClient });
  const { assetRefs } = store.recordInbound({
    ...parseMessageContent([
      { type: 'image', data: { file: 'first.jpg', url: cdn + 'first' } },
      { type: 'text', data: { text: '第二张' } },
      { type: 'image', data: { file: 'second.jpg', url: cdn + 'second-old' } },
    ], 1),
    kind: 'message', groupId: '123', userId: 2, botId: 1, messageId: '42', ts: Date.now(), trust: 'NORMAL',
  });
  const expected = { mimeType: 'image/jpeg', data: jpeg.toString('base64') };
  assert.deepEqual(await store.readImageForVision('123', assetRefs[1]!), expected);
  assert.deepEqual(await store.readImageForVision('123', assetRefs[1]!), expected);
  assert.deepEqual(query.mock.calls.map(call => call.arguments.slice(0, 2)), [
    ['get_image', { file: 'second.jpg' }], ['get_msg', { message_id: 42 }],
  ]);
  assert.deepEqual(downloads.mock.calls.map(call => String(call.arguments[0])), [
    cdn + 'second-old', cdn + 'still-expired', cdn + 'second-renewed', cdn + 'second-renewed',
  ]);
});

test('image recovery uses position only when the full image list is available and file IDs agree', async t => {
  const jpeg = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70]);
  const cdn = 'https://gchat.qpic.cn/';
  const photo = (url: string, file?: string) => ({ type: 'image', data: { url: cdn + url, file } });
  let history = [photo('first'), photo('second-fresh')];
  const store = new ChatContextStore({ botId: 1, onebot: {
    async query(action: OneBotQueryAction) { return action === 'get_msg' ? { group_id: 123, message: history } : undefined; },
  } as unknown as OneBotClient });
  const downloads = t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0]) => String(input) === cdn + 'second-fresh'
    ? new Response(jpeg) : new Response(null, { status: 404 }));
  const record = (id: string, file?: string) => store.recordInbound({
    ...parseMessageContent([photo('first'), photo('second-old', file)], 1),
    kind: 'message', groupId: '123', userId: 2, botId: 1, messageId: id, ts: Date.now(), trust: 'NORMAL',
  }).assetRefs[1]!;
  assert.deepEqual(await store.readImageForVision('123', record('42')), { mimeType: 'image/jpeg', data: jpeg.toString('base64') });
  history = [photo('first'), photo('second-fresh', 'different.jpg')];
  await assert.rejects(store.readImageForVision('123', record('43', 'original.jpg')), /404/u);
  history = [photo('second-fresh')];
  await assert.rejects(store.readImageForVision('123', record('44')), /404/u);
  assert.deepEqual(downloads.mock.calls.map(call => String(call.arguments[0])), [
    cdn + 'second-old', cdn + 'second-fresh', cdn + 'second-old', cdn + 'second-old',
  ]);
});

test('image registration retains a refreshed URL when an older job is replayed', async t => {
  const jpeg = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70]);
  const expired = 'https://gchat.qpic.cn/pic?old=1';
  const fresh = 'https://gchat.qpic.cn/pic?fresh=1';
  const downloads = t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0]) => String(input) === fresh
    ? new Response(jpeg) : new Response(null, { status: 403 }));
  const store = new ChatContextStore({ botId: 1 });
  for (const [messageId, file] of [['42', 'pic.jpg'], ['43', undefined]] as const) {
    const record = (url: string) => store.recordInbound({
      ...parseMessageContent([{ type: 'image', data: { file, url } }], 1),
      kind: 'message', groupId: '123', userId: 2, botId: 1, messageId, ts: Date.now(), trust: 'NORMAL',
    }).assetRefs[0]!;
    const ref = record(expired);
    assert.equal(record(fresh), ref);
    assert.equal(record(expired), ref);
    assert.deepEqual(await store.readImageForVision('123', ref), { mimeType: 'image/jpeg', data: jpeg.toString('base64') });
  }
  assert.deepEqual(downloads.mock.calls.map(call => String(call.arguments[0])), [fresh, fresh]);
});

test('recall_memory is restricted to its enabled group and validates each call', async () => {
  const enabledGroup = '100000001';
  const disabledGroup = '100000002';
  const privateScope = 'private:20001';
  const requests: MemoryRecallContextRequest[] = [];
  let enabled = true;
  const server = new ChatMcpServer(new ChatContextStore({ botId: 100000005 }), {
    async sendSegments() { return { sent: false }; },
    async sendForwardBundle() { return { sent: false }; },
    async sendFile() { return { sent: false }; },
    canRecallMemory: scopeId => enabled && scopeId !== disabledGroup,
    async recallMemory(request) {
      requests.push(request);
      return {
        formattedSection: '上次讨论的是蓝牙连线问题。',
        hitCount: 1,
        mode: 'semantic',
      };
    },
  });
  await server.start();
  try {
    const invoke = (scopeId: string) => {
      const declaration = server.getMcpDeclaration(server.registerSession(scopeId));
      const headers = Object.fromEntries(declaration.headers.map(header => [header.name, header.value]));
      return async (method: string, params: Record<string, unknown> = {}) => {
        const reply = await callMcpHttp(declaration.url, headers, method, params, server);
        assert.equal(reply.status, 200);
        return reply.body.result as {
          tools?: { name: string }[];
          content?: { text: string }[];
          isError?: boolean;
        };
      };
    };
    const activeGroup = invoke(enabledGroup);
    const inactiveGroup = invoke(disabledGroup);
    const privateChat = invoke(privateScope);
    const tools = await activeGroup('tools/list');
    assert.ok(tools.tools?.some(tool => tool.name === 'recall_memory'));

    for (const call of [inactiveGroup, privateChat]) {
      const listed = await call('tools/list');
      assert.ok(listed.tools?.some(tool => tool.name === 'search_chat_messages'));
      assert.equal(listed.tools?.some(tool => tool.name === 'recall_memory'), false);
      const denied = await call('tools/call', { name: 'recall_memory', arguments: { query: '蓝牙' } });
      assert.equal(denied.isError, true);
    }
    const blank = await activeGroup('tools/call', { name: 'recall_memory', arguments: { query: '   ' } });
    assert.equal(blank.isError, true);
    assert.equal(requests.length, 0);

    const recalled = await activeGroup('tools/call', {
      name: 'recall_memory',
      arguments: { query: '  蓝牙连线  ' },
    });
    assert.equal(recalled.isError, false);
    assert.ok(recalled.content?.some(block => block.text.includes('上次讨论的是蓝牙连线问题')));
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.query, '蓝牙连线');
    assert.equal(requests[0]?.scopeId, enabledGroup);

    const attemptedOverride = await activeGroup('tools/call', {
      name: 'recall_memory',
      arguments: { query: '蓝牙', scopeId: disabledGroup },
    });
    assert.equal(attemptedOverride.isError, true);
    assert.equal(requests.length, 1);

    enabled = false;
    const disabledAfterList = await activeGroup('tools/call', {
      name: 'recall_memory',
      arguments: { query: '蓝牙' },
    });
    assert.equal(disabledAfterList.isError, true);
    assert.equal(requests.length, 1);
  } finally {
    await server.stop();
  }
});

test('QQ faces map IDs <-> names and parseMessageContent renders readable face names', () => {
  assert.equal(faceIdToName('14'), '微笑');
  assert.equal(faceIdToName(179), 'doge');
  assert.equal(faceIdToName('999999'), '表情#999999');

  assert.equal(faceNameToId('微笑'), '14');
  assert.equal(faceNameToId('狗头'), '179');
  assert.equal(faceNameToId('[表情:点赞]'), '76');
  assert.equal(faceNameToId('不存在的表情XYZ'), undefined);

  assert.equal(replaceFaceIdsInText('早安 [表情:14] [表情:179]'), '早安 [表情:微笑] [表情:doge]');

  const faces = listKnownFaces('狗头', 10);
  assert.equal(faces.length, 1);
  assert.equal(faces[0]?.name, 'doge');
  assert.equal('id' in (faces[0] as Record<string, unknown>), false);

  const parsed = parseMessageContent('[CQ:face,id=14] [CQ:image,file=pic.png,url=https://example.com/a.png]', 100000005);
  assert.ok(parsed.text.includes('[表情:微笑]'));
  assert.equal(parsed.text.includes('[表情:14]'), false);
  assert.equal(parsed.images.length, 1);
  assert.equal(parsed.images[0]?.url, 'https://example.com/a.png');
});

test('OpaqueIdMapper and ContextBuffer eliminate raw QQ, group, and message IDs from prompts', () => {
  const mapper = new OpaqueIdMapper('100000001', 100000005);
  assert.equal(mapper.toUserRef(100000005), 'bot');
  const u1 = mapper.toUserRef(20001);
  const m1 = mapper.toMsgRef('raw-msg-888');
  assert.equal(u1, 'u1');
  assert.equal(m1, 'm1');
  assert.equal(mapper.resolveUserId('u1'), 20001);
  assert.equal(mapper.resolveMessageId('m1'), 'raw-msg-888');

  const cfgSvc = new ConfigService({
    env: {
      ONEBOT_URL: 'ws://127.0.0.1:3001/',
      QQ_BOT_ID: '100000005',
      QQ_GROUP_IDS: '100000001',
    },
  });
  const buf = new ContextBuffer('100000001', 100000005, cfgSvc.get().bridge, mapper);

  const inboundPrev: QQInbound = {
    kind: 'message',
    groupId: '100000001',
    userId: 20001,
    botId: 100000005,
    messageId: 'raw-msg-888',
    sender: { nickname: 'Alice', role: 'member' },
    segments: [{ type: 'text', data: { text: '群100000001里 @20002 [CQ:face,id=14]' } }],
    text: '群 100000001 里 @20002 [表情:14]',
    directText: '群 100000001 里 @20002 [表情:14]',
    mentionedUserIds: [20002],
    isAtBot: false,
    hasForward: false,
    imageCount: 0,
    faceIds: ['14'],
    ts: 1_700_000_000_000,
    trust: 'NORMAL',
  };
  buf.appendUser(inboundPrev, 'Alice');

  const inboundTrigger: QQInbound = {
    kind: 'message',
    groupId: '100000001',
    userId: 20002,
    botId: 100000005,
    messageId: 'raw-msg-999',
    sender: { nickname: 'Bob', role: 'admin' },
    segments: [],
    text: '@100000005 看一下',
    directText: '看一下',
    replyToMsgId: 'raw-msg-888',
    mentionedUserIds: [100000005],
    isAtBot: true,
    hasForward: false,
    imageCount: 0,
    faceIds: [],
    ts: 1_700_000_005_000,
    trust: 'NORMAL',
  };

  const { prompt } = buf.formatInboundPrompt(inboundTrigger, {
    fullSnapshot: true,
    awarenessSection: '群聊: 测试群 (100000001)\n近期发言成员: Alice(QQ:20001)',
    speakerLabel: 'Bob',
    assetRefs: ['a1'],
  });

  assert.equal(prompt.includes('100000001'), false);
  assert.equal(prompt.includes('20001'), false);
  assert.equal(prompt.includes('20002'), false);
  assert.equal(prompt.includes('100000005'), false);
  assert.equal(prompt.includes('raw-msg-888'), false);
  assert.equal(prompt.includes('raw-msg-999'), false);
  assert.ok(prompt.includes('[表情:微笑]'));
  assert.ok(prompt.includes('u1'));
  assert.ok(prompt.includes('u2'));
  assert.ok(prompt.includes('m1'));
  assert.ok(prompt.includes('a1'));
});

test('PermissionEngine permits built-in susuro_chat MCP for non-blocked roles while blocking native tools', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-perm-mcp-'));
  try {
    const configService = new ConfigService({
      baseDir: tmpDir,
      configPath: path.join(tmpDir, 'nonexistent.toml'),
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
      },
    });
    const perm = new PermissionEngine(configService);
    const mcpReq = {
      sessionId: 's1',
      toolCall: {
        toolCallId: 'tc-mcp-1',
        kind: 'other' as const,
        title: 'susuro_chat/search_chat_messages',
        rawInput: { server: 'susuro_chat', tool: 'search_chat_messages' },
      },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' as const },
      ],
    };
    const nativeShellReq = {
      sessionId: 's1',
      toolCall: { toolCallId: 'tc-sh-1', kind: 'execute' as const, title: 'Run shell', name: 'bash' },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' as const },
      ],
    };

    assert.equal(perm.evaluateToolPermission({ scopeId: '100000001', actor: { scopeId: '100000001', userId: 20001 } }, mcpReq).allowed, true);
    assert.equal(perm.evaluateToolPermission({ scopeId: '100000001', actor: { scopeId: '100000001', userId: 20001 } }, nativeShellReq).allowed, false);
    assert.equal(
      perm.evaluateToolPermission(
        { scopeId: '100000001', actor: { scopeId: '100000001', userId: 20001, qqRole: undefined } },
        { ...mcpReq },
      ).allowed,
      true,
    );

    const cfgWithBlocked = new ConfigService({
      baseDir: tmpDir,
      configPath: path.join(tmpDir, 'blocked.toml'),
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
      },
    });
    await writeFile(path.join(tmpDir, 'blocked.toml'), '\n[permissions.user_roles]\n"99999" = "blocked"\n', 'utf8');
    cfgWithBlocked.reload();
    const permBlocked = new PermissionEngine(cfgWithBlocked);
    assert.equal(
      permBlocked.evaluateToolPermission({ scopeId: '100000001', actor: { scopeId: '100000001', userId: 99999 } }, mcpReq).allowed,
      false,
    );
    await perm.audit.flush();
    await permBlocked.audit.flush();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('members send small inline files and stage larger files under the same outbound firewall', async t => {
  const baseDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-file-export-'));
  const configPath = path.join(baseDir, 'susuro.toml');
  const scopeId = '100000001';
  const gatewaySecret = 'test-onebot-token-for-attachments';
  const config = new ConfigService({ baseDir, configPath, env: {
    ONEBOT_URL: 'ws://127.0.0.1:3001/', QQ_BOT_ID: '100000005', QQ_GROUP_IDS: scopeId, QQ_PRIVATE_ENABLED: '1',
    ONEBOT_ACCESS_TOKEN: gatewaySecret,
  } });
  const onebot = new MockOneBot();
  const permission = new PermissionEngine(config);
  const sandbox = new SandboxManager(() => config.get().sandbox);
  const firewall = new FirewallEngine(config, permission.audit);
  const bridge = new AcpBridge(config, onebot as unknown as OneBotClient, {
    async createSession() { return { sessionId: 'file-test' }; },
    async promptSession() { throw new Error('unexpected model call'); },
    async cancelSession() {}, async closeSession() {}, async stop() {},
  }, new AwarenessEngine(config, onebot as unknown as OneBotClient), permission, sandbox, firewall);
  firewall.setSensitiveIdentityProvider(() => ['3']);
  const server = bridge.chatMcp;
  t.after(async () => {
    await bridge.stop();
    await permission.audit.flush();
    await rm(baseDir, { recursive: true, force: true });
  });
  await server.start();
  const actor = { scopeId, userId: 20001 };
  const token = server.registerSession(scopeId, actor);
  const observed: Record<string, unknown>[] = [];
  server.setToolCallObserver(event => observed.push(event.args));
  const rpc = async (session: string, args?: Record<string, unknown>, name = 'send_file') => {
    const decl = server.getMcpDeclaration(session);
    const headers = Object.fromEntries(decl.headers.map(h => [h.name, h.value]));
    const response = await callMcpHttp(decl.url, headers, args ? 'tools/call' : 'tools/list',
      args ? { name, arguments: args } : {}, server);
    return response.body.result as {
      isError: boolean; content: { text: string }[];
      tools: { name: string; description: string; inputSchema: { properties: Record<string, unknown> } }[];
    };
  };
  const canExport = async () => 'content' in (await rpc(token)).tools.find(tool => tool.name === 'send_file')!.inputSchema.properties;
  const before = server.toolCatalogKey(token, actor);
  assert.ok(await canExport());
  const tools = (await rpc(token)).tools;
  assert.match(tools.find(tool => tool.name === 'send_file')!.description, /16384.*write_workspace_file.*workspace_path/u);
  assert.ok(tools.some(tool => tool.name === 'write_workspace_file'));
  const ws = await sandbox.workspaces.ensureWorkspace(scopeId);
  const existing = path.join(ws.workspaceDir, 'outbox', '清单.csv');
  await mkdir(path.dirname(existing), { recursive: true });
  await writeFile(existing, '已有文件');
  const csv = '  品名,数量\r\n' + '橙子,3\r\n'.repeat(1000);
  const result = await rpc(token, { name: '清单.csv', content: csv });
  assert.equal(result.isError, false, result.content[0]?.text);
  assert.equal(JSON.parse(result.content[0]!.text).bytes, Buffer.byteLength(csv));
  assert.deepEqual(onebot.sent[0]?.action, {
    action: 'upload_group_file', params: { group_id: Number(scopeId), name: '清单.csv', file: 'base64://' + Buffer.from(csv).toString('base64') },
  });
  assert.equal(await readFile(existing, 'utf8'), '已有文件');
  assert.deepEqual(await readdir(path.dirname(existing)), ['清单.csv']);
  const priv = 'private:20001';
  const privateToken = server.registerSession(priv, { ...actor, scopeId: priv, privateSubType: 'group', sourceGroupId: Number(scopeId) });
  const data = Buffer.alloc(MAX_INLINE_FILE_BYTES, 255).toString('base64');
  const binary = await rpc(privateToken, { name: 'data.bin', content: data, encoding: 'base64' });
  assert.equal(binary.isError, false, binary.content[0]?.text);
  assert.deepEqual(onebot.sent[1]?.action, {
    action: 'upload_private_file', params: { user_id: actor.userId, name: 'data.bin', file: 'base64://' + data },
  });
  assert.ok(observed.length >= 2 && observed.every(event => event.content === '[附件内容已省略]'));
  const html = '<!doctype html><script src="https://cdn.example.test/npm/widget@3.2.1/widget.js"></script>'
    + `<main>${'你好'.repeat(4200)}</main>`;
  assert.ok(html.length < MAX_INLINE_FILE_BYTES && Buffer.byteLength(html) > MAX_INLINE_FILE_BYTES);
  for (const encoding of ['utf8', 'base64']) {
    const content = encoding === 'base64' ? Buffer.from(html).toString('base64') : html;
    const tooLarge = await rpc(token, { name: 'report.html', content, encoding });
    assert.equal(tooLarge.isError, true);
    assert.match(tooLarge.content[0]!.text, /write_workspace_file.*workspace_path/u);
  }
  assert.equal(onebot.sent.length, 2);
  const staged = await rpc(token, { path: 'outbox/report.html', content: html }, 'write_workspace_file');
  assert.equal(staged.isError, false, staged.content[0]?.text);
  assert.equal(observed.at(-1)?.content, '[附件内容已省略]');
  const reportPath = JSON.parse(staged.content[0]!.text).path;
  const uploaded = await rpc(token, { workspace_path: reportPath });
  assert.equal(uploaded.isError, false, uploaded.content[0]?.text);
  assert.deepEqual(onebot.sent[2]?.action, {
    action: 'upload_group_file', params: { group_id: Number(scopeId), name: 'report.html', file: 'base64://' + Buffer.from(html).toString('base64') },
  });
  for (const [suffix, rule] of [
    ['<p>@3</p>', 'outbound_identity_blocked'],
    [`<p>${gatewaySecret}</p>`, 'outbound_dlp_blocked'],
  ]) {
    const workspacePath = 'outbox/blocked.html';
    const write = await rpc(token, { path: workspacePath, content: html + suffix }, 'write_workspace_file');
    assert.equal(write.isError, false, write.content[0]?.text);
    const denied = await rpc(token, { workspace_path: workspacePath });
    assert.equal(denied.isError, true);
    assert.equal(denied.content[0]!.text, `firewall_${rule}`);
  }
  await symlink(ws.workspaceDir, path.join(ws.workspaceDir, 'outbox', 'alias'), 'dir');
  await symlink(path.join(ws.workspaceDir, 'draft.html'), path.join(ws.workspaceDir, 'outbox', 'draft.html'), 'file');
  for (const filePath of ['draft.html', 'outbox/alias/draft.html', 'outbox/draft.html']) {
    const denied = await rpc(token, { path: filePath, content: html }, 'write_workspace_file');
    assert.equal(denied.isError, true);
    assert.match(denied.content[0]!.text, /outbox\//u);
  }
  const stranger = server.registerSession('private:90909', { scopeId: 'private:90909', userId: 90909, privateSubType: 'friend' });
  assert.ok((await rpc(stranger, { name: 'test.txt', content: 'test' })).isError);
  for (const invalid of [
    { content: '缺文件名' }, { name: '../x', content: 'x' }, { name: 'test', content: '' },
    { name: 'test', content: 'a', workspace_path: 'outbox/清单.csv' }, { name: 'test', content: 'a', asset_ref: 'a1' },
    { name: 'test', content: 'bad!', encoding: 'base64' }, { name: 'test', content: 'a', encoding: 'invalid' },
    { name: 'test', content: 'a', group_id: 123 }, { name: 'test', content: false },
  ]) assert.equal((await rpc(token, invalid)).isError, true);
  for (const encoding of ['utf8', 'base64']) {
    const raw = 'group_id=' + scopeId;
    const content = encoding === 'base64' ? Buffer.from(raw).toString('base64') : raw;
    const denied = await rpc(token, { name: 'private.txt', content, encoding });
    assert.ok(denied.isError);
    assert.match(denied.content[0]!.text, /firewall_outbound_identity_blocked/u);
  }
  const replay = server.registerVirtualSession({ scopeId, actor, mode: 'replay_readonly' });
  assert.ok((await rpc(replay, { name: 'test.txt', content: 'test' })).isError);
  await writeFile(configPath, '[permissions.roles.member]\nsandbox_level = "workspace-ro"\n');
  assert.ok(config.reload().ok);
  assert.equal(await canExport(), false);
  assert.ok(!(await rpc(token)).tools.some(tool => tool.name === 'write_workspace_file'));
  assert.notEqual(server.toolCatalogKey(token, actor), before);
  assert.ok((await rpc(token, { name: 'test.txt', content: 'test' })).isError);
  assert.ok((await rpc(token, { path: 'outbox/report.html', content: html }, 'write_workspace_file')).isError);
  await writeFile(configPath, '[permissions.roles.member.tool_groups]\nsend_files = false\n');
  assert.ok(config.reload().ok);
  assert.ok(!(await rpc(token)).tools.some(tool => ['send_file', 'write_workspace_file'].includes(tool.name)));
  assert.ok((await rpc(token, { path: 'outbox/report.html', content: html }, 'write_workspace_file')).isError);
  assert.equal(onebot.sent.length, 3);
  assert.equal(server.getTurnSentCount(token), 2);
});

test('Codex offers the attachment writer alongside chat search, forwarded messages and rich outbound composition', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-bridge-mcp-'));
  let bridge: AcpBridge | undefined;
  let perm: PermissionEngine | undefined;
  try {
    const configService = new ConfigService({
      baseDir: tmpDir,
      configPath: path.join(tmpDir, 'nonexistent.toml'),
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        ONEBOT_ACCESS_TOKEN: 'secret-onebot-token-9876',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
      },
    });
    const onebot = new MockOneBot();
    onebot.forwardPayload = {
      messages: [
        {
          sender: { user_id: 20001, nickname: '张三' },
          time: 1700000100,
          content: [{ type: 'text', data: { text: '合并内容1 ' } }, { type: 'face', data: { id: '271' } }],
        },
        {
          sender: { user_id: 20002, nickname: '李四' },
          time: 1700000110,
          content: [{ type: 'image', data: { file: 'nested.png', url: 'https://example.com/nested.png' } }],
        },
      ],
    };

    perm = new PermissionEngine(configService);
    const firewall = new FirewallEngine(configService, perm.audit);
    const awareness = new AwarenessEngine(configService, onebot as unknown as OneBotClient);
    const sandbox = new SandboxManager(() => configService.get().sandbox, perm.audit);

    let capturedMcpUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let createdSessionOpts: AcpSessionCreateOptions | undefined;

    let promptError: unknown;
    const mockAcp: AcpDriver = {
      async createSession(options?: AcpSessionCreateOptions): Promise<AcpSessionHandle> {
        createdSessionOpts = options;
        const srv = options?.mcpServers?.[0];
        if (srv) {
          capturedMcpUrl = srv.url;
          capturedHeaders = Object.fromEntries(srv.headers.map(h => [h.name, h.value]));
        }
        return { sessionId: 'acp-sess-1' };
      },
      async promptSession(): Promise<AcpPromptResult> {
        try {
        assert.ok(capturedMcpUrl.startsWith('http://127.0.0.1:'));

        const invokeMcp = (
          method: string,
          params: Record<string, unknown> = {},
          hdrs: Record<string, string> = capturedHeaders,
        ) => callMcpHttp(capturedMcpUrl, hdrs, method, params, bridge?.chatMcp);

        // 1. Unauthorized without token
        const unauth = await invokeMcp('tools/list', {}, {});
        assert.equal(unauth.status, 401);

        // 2. List tools
        const listed = await invokeMcp('tools/list');
        assert.equal(listed.status, 200);
        const tools = ((listed.body.result as Record<string, unknown>).tools as Array<{ name: string }>).map(t => t.name);
        assert.equal(tools.length, 15);
        assert.ok(tools.includes('poke_member') && tools.includes('react_to_message'));
        assert.ok(tools.includes('send_message'));
        assert.ok(tools.includes('send_forward_bundle'));
        assert.ok(tools.includes('send_file'));
        assert.deepEqual(tools.filter(name => name.includes('workspace') || name === 'exec_sandbox_command'), ['write_workspace_file']);
        assert.doesNotMatch(createdSessionOpts?.systemPrompt ?? '', /write_workspace_file/u);
        assert.ok(tools.includes('get_chat_member_profile'));
        assert.ok(tools.includes('get_chat_group_info'));
        assert.ok(tools.includes('list_group_files'));

        // 3. Context search & member list (verify zero raw ID leakage)
        const searchRes = await invokeMcp('tools/call', {
          name: 'search_chat_messages',
          arguments: { query: '帮忙' },
        });
        const searchText = (((searchRes.body.result as Record<string, unknown>).content as Array<{ text: string }>)[0]!).text;
        assert.equal(searchText.includes('20001'), false);
        assert.equal(searchText.includes('100000001'), false);
        assert.equal(searchText.includes('raw-msg-101'), false);
        assert.ok(searchText.includes('m1'));
        assert.ok(searchText.includes('u1'));

        const membersRes = await invokeMcp('tools/call', {
          name: 'list_chat_members',
          arguments: {},
        });
        const membersText = (((membersRes.body.result as Record<string, unknown>).content as Array<{ text: string }>)[0]!).text;
        assert.equal(membersText.includes('20001'), false);
        assert.equal(membersText.includes('20002'), false);
        assert.ok(membersText.includes('张三Dev'));

        // 4. Read forward asset -> resolves sender IDs and face names
        const assetsRes = await invokeMcp('tools/call', {
          name: 'list_chat_assets',
          arguments: { kind: 'all' },
        });
        const assetsJson = JSON.parse((((assetsRes.body.result as Record<string, unknown>).content as Array<{ text: string }>)[0]!).text) as {
          assets: Array<{ asset_ref: string; kind: string; name: string }>;
        };
        const fwdAsset = assetsJson.assets.find(a => a.kind === 'forward');
        assert.ok(fwdAsset);

        const readFwd = await invokeMcp('tools/call', {
          name: 'read_chat_asset',
          arguments: { asset_ref: fwdAsset.asset_ref },
        });
        const readFwdText = (((readFwd.body.result as Record<string, unknown>).content as Array<{ text: string }>)[0]!).text;
        assert.equal(readFwdText.includes('20001'), false);
        assert.equal(readFwdText.includes('20002'), false);
        assert.ok(readFwdText.includes('[表情:吃瓜]'));

        // 5. A cached tool name cannot restore access through tools/call.
        for (const name of ['list_workspace_files', 'find_workspace_files', 'search_workspace_files', 'read_workspace_file',
          'stat_workspace_file', 'edit_workspace_file', 'make_workspace_dir', 'delete_workspace_file']) {
          const call = await invokeMcp('tools/call', { name, arguments: { path: 'report.txt' } });
          assert.equal((call.body.result as Record<string, unknown>).isError, true);
          assert.match(JSON.stringify(call.body), /原生工作区工具/u);
        }

        // 6. Send custom rich message with @u1, face "微笑", image from workspace, explicit reply m1
        const sendRich = await invokeMcp('tools/call', {
          name: 'send_message',
          arguments: {
            reply_to_msg_ref: 'm1',
            segments: [
              { type: 'at', user_ref: 'u1' },
              { type: 'text', text: ' 你好 ' },
              { type: 'face', name: '微笑' },
              { type: 'image', workspace_path: 'preview.png' },
            ],
          },
        });
        assert.equal((sendRich.body.result as Record<string, unknown>).isError, false, JSON.stringify(sendRich.body));

        // 7. Send custom forward bundle + block DLP inside forward bundle
        const dlpBundle = await invokeMcp('tools/call', {
          name: 'send_forward_bundle',
          arguments: {
            items: [
              {
                sender_name: 'Susuro',
                segments: [{ type: 'text', text: 'leak: secret-onebot-token-9876' }],
              },
            ],
          },
        });
        assert.equal((dlpBundle.body.result as Record<string, unknown>).isError, true, JSON.stringify(dlpBundle.body));

        const okBundle = await invokeMcp('tools/call', {
          name: 'send_forward_bundle',
          arguments: {
            items: [
              { msg_ref: 'm1' },
              {
                sender_name: 'Susuro 总结',
                user_ref: 'bot',
                segments: [{ type: 'text', text: '第一段详细说明' }, { type: 'face', name: '666' }],
              },
            ],
          },
        });
        assert.equal((okBundle.body.result as Record<string, unknown>).isError, false, JSON.stringify(okBundle.body));

        // 8. Send workspace file + reject path traversal
        const badFile = await invokeMcp('tools/call', {
          name: 'send_file',
          arguments: { workspace_path: '../outside.txt' },
        });
        assert.equal((badFile.body.result as Record<string, unknown>).isError, true, JSON.stringify(badFile.body));

        const okFile = await invokeMcp('tools/call', {
          name: 'send_file',
          arguments: { workspace_path: 'report.txt', name: 'summary.txt' },
        });
        assert.equal((okFile.body.result as Record<string, unknown>).isError, false, JSON.stringify(okFile.body));

        // Non-empty text returned here MUST be suppressed by ConversationLoop because MCP already sent!
        return { outputText: '这段兜底文本不应再次发送', stopReason: 'end_turn', toolCalls: [] };
        } catch (err) {
          promptError = err;
          throw err;
        }
      },
      async cancelSession() {},
      async closeSession() {},
      async stop() {},
    };

    // Prepare workspace sample files before turn runs
    const ws = await sandbox.workspaces.ensureWorkspace('100000001');
    await mkdir(ws.workspaceDir, { recursive: true });
    await writeFile(path.join(ws.rootDir, 'outside.txt'), 'secret-outside', 'utf8');
    await writeFile(path.join(ws.workspaceDir, 'preview.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    await writeFile(path.join(ws.workspaceDir, 'report.txt'), 'hello report', 'utf8');

    bridge = new AcpBridge(configService, onebot as unknown as OneBotClient, mockAcp, awareness, perm, sandbox, firewall, async () => {});
    bridge.start();

    const parsedTrigger = parseMessageContent(
      '[CQ:at,qq=100000005] [CQ:forward,id=fwd-100] 请帮忙处理 [CQ:face,id=14]',
      100000005,
    );
    onebot.emit('inbound', {
      kind: 'message',
      groupId: '100000001',
      userId: 20001,
      botId: 100000005,
      messageId: 'raw-msg-101',
      sender: { nickname: '张三', role: 'member' },
      segments: parsedTrigger.segments,
      text: parsedTrigger.text,
      directText: parsedTrigger.directText,
      mentionedUserIds: [100000005],
      isAtBot: true,
      hasForward: true,
      imageCount: 0,
      faceIds: parsedTrigger.faceIds,
      images: parsedTrigger.images,
      files: parsedTrigger.files,
      forwards: parsedTrigger.forwards,
      ts: Date.now(),
      trust: 'NORMAL',
    } satisfies QQInbound);

    // Wait for async queue turn completion
    for (let i = 0; i < 80; i++) {
      const st = bridge.getLoopStatus('100000001');
      if (onebot.sent.length >= 3 && st.turnCount >= 1 && !st.busy) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }

    assert.ifError(promptError);
    assert.match(createdSessionOpts?.cwd ?? '', /s_[a-f0-9]{12}[\\/]workspace$/u);
    assert.equal(onebot.sent.length, 3);

    // Verify 1: send_group_msg with reply + at + text + face + image(base64://)
    const msgCall = onebot.sent[0]!.action;
    assert.equal(msgCall.action, 'send_group_msg');
    if (msgCall.action === 'send_group_msg') {
      assert.deepEqual(msgCall.params.message[0], { type: 'reply', data: { id: 'raw-msg-101' } });
      assert.deepEqual(msgCall.params.message[1], { type: 'at', data: { qq: '20001' } });
      assert.deepEqual(msgCall.params.message[3], { type: 'face', data: { id: '14' } });
      assert.equal(msgCall.params.message[4]?.type, 'image');
      assert.ok(msgCall.params.message[4]?.data.file?.startsWith('base64://'));
    }

    // Verify 2: send_group_forward_msg with existing node + custom node
    const fwdCall = onebot.sent[1]!.action;
    assert.equal(fwdCall.action, 'send_group_forward_msg');
    if (fwdCall.action === 'send_group_forward_msg') {
      assert.equal(fwdCall.params.messages.length, 2);
      assert.deepEqual(fwdCall.params.messages[0], { type: 'node', data: { id: 'raw-msg-101' } });
      assert.ok('content' in fwdCall.params.messages[1]!.data);
    }

    // Verify 3: upload_group_file
    const fileCall = onebot.sent[2]!.action;
    assert.equal(fileCall.action, 'upload_group_file');
    if (fileCall.action === 'upload_group_file') {
      assert.equal(fileCall.params.name, 'summary.txt');
      assert.ok(fileCall.params.file.startsWith('base64://'));
    }
  } finally {
    await bridge?.stop();
    await perm?.audit.flush();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('AcpBridge hydrates quoted historical image via OneBot get_msg/get_image and attaches native prompt images', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-quoted-img-'));
  let bridge: AcpBridge | undefined;
  let perm: PermissionEngine | undefined;
  try {
    const samplePngBase64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]).toString('base64');
    const configService = new ConfigService({
      baseDir: tmpDir,
      configPath: path.join(tmpDir, 'susuro.toml'),
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
      },
    });
    const onebot = new MockOneBot();
    const origQuery = onebot.query.bind(onebot);
    onebot.query = async (action: OneBotQueryAction, params: RecordData = {}) => {
      if (action === 'get_msg' && String(params.message_id) === 'hist-img-msg-1') {
        return {
          message_id: 'hist-img-msg-1',
          user_id: 20001,
          sender: { user_id: 20001, nickname: '张三' },
          time: 1700000000,
          message: [{ type: 'image', data: { file: 'quoted-sample.png' } }],
        };
      }
      if (action === 'get_image' && params.file === 'quoted-sample.png') {
        return { base64: samplePngBase64 };
      }
      return await origQuery(action, params);
    };

    perm = new PermissionEngine(configService);
    const firewall = new FirewallEngine(configService, perm.audit);
    const awareness = new AwarenessEngine(configService, onebot as unknown as OneBotClient);
    const sandbox = new SandboxManager(() => configService.get().sandbox, perm.audit);

    // Seed an earlier image message in awareness (simulating history restored after restart with no asset payload)
    awareness.ingest({
      kind: 'message',
      groupId: '100000001',
      userId: 20001,
      botId: 100000005,
      messageId: 'hist-img-msg-1',
      sender: { nickname: '张三', role: 'member' },
      segments: [{ type: 'image', data: {} }],
      text: '[图片]',
      directText: '',
      mentionedUserIds: [],
      isAtBot: false,
      hasForward: false,
      imageCount: 1,
      faceIds: [],
      ts: Date.now() - 60_000,
      trust: 'NORMAL',
    });

    let capturedMcpUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedPromptText = '';
    let capturedImages: readonly AcpPromptImage[] | undefined;
    let listedTools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> = [];
    let hydratedMsgDetail = '';
    let promptError: unknown;

    const mockAcp: AcpDriver = {
      async createSession(options?: AcpSessionCreateOptions): Promise<AcpSessionHandle> {
        const srv = options?.mcpServers?.[0];
        if (srv) {
          capturedMcpUrl = srv.url;
          capturedHeaders = Object.fromEntries(srv.headers.map(h => [h.name, h.value]));
        }
        return { sessionId: 'acp-sess-img-1' };
      },
      async promptSession(
        _sessionId: string,
        text: string,
        _callbacks,
        _signal,
        images?: readonly AcpPromptImage[],
      ): Promise<AcpPromptResult> {
        try {
          capturedPromptText = text;
          capturedImages = images;
          const listed = await callMcpHttp(capturedMcpUrl, capturedHeaders, 'tools/list', {}, bridge?.chatMcp);
          listedTools = (listed.body.result as { tools: typeof listedTools }).tools;

          const quotedRefMatch = /\[回复:(m\d+)\]|引用原消息句柄:\s*(m\d+)|引用原消息\s*\([^\n]*\b(m\d+)\)/u.exec(text);
          const quotedRef = quotedRefMatch?.[1] ?? quotedRefMatch?.[2] ?? quotedRefMatch?.[3];
          assert.ok(quotedRef, `Expected quoted msg_ref in prompt: ${text}`);

          const msgRes = await callMcpHttp(
            capturedMcpUrl,
            capturedHeaders,
            'tools/call',
            { name: 'get_chat_message', arguments: { msg_ref: quotedRef } },
            bridge?.chatMcp,
          );
          hydratedMsgDetail = (((msgRes.body.result as Record<string, unknown>).content as Array<{ text: string }>)[0]!).text;
          const sendRes = await callMcpHttp(
            capturedMcpUrl,
            capturedHeaders,
            'tools/call',
            {
              name: 'send_message',
              arguments: {
                segments: [{ type: 'text', text: '我看到这张图了。' }],
              },
            },
            bridge?.chatMcp,
          );
          assert.equal((sendRes.body.result as Record<string, unknown>).isError, false, JSON.stringify(sendRes.body));
          return { outputText: '', stopReason: 'end_turn', toolCalls: [] };
        } catch (err) {
          promptError = err;
          throw err;
        }
      },
      async cancelSession() {},
      async closeSession() {},
      async stop() {},
    };

    bridge = new AcpBridge(configService, onebot as unknown as OneBotClient, mockAcp, awareness, perm, sandbox, firewall, async () => {});
    bridge.start();

    const parsedQuoteTrigger = parseMessageContent('[CQ:reply,id=hist-img-msg-1] [CQ:at,qq=100000005] 看看这张图', 100000005);
    onebot.emit('inbound', {
      kind: 'message',
      groupId: '100000001',
      userId: 20001,
      botId: 100000005,
      messageId: 'reply-trigger-2',
      sender: { nickname: '张三', role: 'member' },
      segments: parsedQuoteTrigger.segments,
      text: parsedQuoteTrigger.text,
      directText: parsedQuoteTrigger.directText,
      replyToMsgId: 'hist-img-msg-1',
      mentionedUserIds: [100000005],
      isAtBot: true,
      hasForward: false,
      imageCount: 0,
      faceIds: [],
      ts: Date.now(),
      trust: 'NORMAL',
    } satisfies QQInbound);

    for (let i = 0; i < 80; i++) {
      const st = bridge.getLoopStatus('100000001');
      if (onebot.sent.length >= 1 && st.turnCount >= 1 && !st.busy) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }

    assert.ifError(promptError);
    assert.equal(onebot.sent.length, 1);
    const imgReplyAction = onebot.sent[0]!.action;
    assert.equal(imgReplyAction.action, 'send_group_msg');
    if (imgReplyAction.action === 'send_group_msg') {
      assert.equal(imgReplyAction.params.message.some(seg => seg.type === 'reply'), false);
    }

    // 1. Verify MCP annotations
    assert.equal(listedTools.find(t => t.name === 'get_chat_message')?.annotations?.readOnlyHint, true);
    assert.equal(listedTools.find(t => t.name === 'read_chat_asset')?.annotations?.readOnlyHint, true);
    assert.equal(listedTools.find(t => t.name === 'send_message')?.annotations?.readOnlyHint, false);

    // 2. Verify native multimodal image attached to promptSession & prompt mentions it
    assert.ok(capturedImages && capturedImages.length === 1);
    assert.equal(capturedImages[0]?.data, samplePngBase64);
    assert.equal(capturedImages[0]?.mimeType, 'image/png');
    assert.ok(capturedPromptText.includes('已随本轮直接附带图像'));

    // 3. Verify get_chat_message hydrated assets and cached image in workspace inbox/
    const parsedDetail = JSON.parse(hydratedMsgDetail) as {
      found: boolean;
      message?: { assets: Array<{ asset_ref: string; kind: string }> };
    };
    assert.equal(parsedDetail.found, true);
    assert.ok((parsedDetail.message?.assets.length ?? 0) >= 1);
    assert.equal(parsedDetail.message?.assets[0]?.kind, 'image');

    const ws = await sandbox.workspaces.ensureWorkspace('100000001');
    const inboxFiles = await readdir(path.join(ws.workspaceDir, 'inbox'));
    assert.ok(inboxFiles.some(f => f.endsWith('.png')), `Expected cached PNG in inbox/, got ${inboxFiles.join(', ')}`);
  } finally {
    await bridge?.stop();
    await perm?.audit.flush();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('AcpBridge enforces tool-only replies: plain assistant output stays silent and everyday send_message omits reply quote', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-tool-only-'));
  let bridge: AcpBridge | undefined;
  let perm: PermissionEngine | undefined;
  try {
    const configService = new ConfigService({
      baseDir: tmpDir,
      configPath: path.join(tmpDir, 'susuro.toml'),
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
      },
    });
    const onebot = new MockOneBot();
    perm = new PermissionEngine(configService);
    const firewall = new FirewallEngine(configService, perm.audit);
    const awareness = new AwarenessEngine(configService, onebot as unknown as OneBotClient);
    const sandbox = new SandboxManager(() => configService.get().sandbox, perm.audit);

    let capturedMcpUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let turnIndex = 0;

    const mockAcp: AcpDriver = {
      async createSession(options?: AcpSessionCreateOptions): Promise<AcpSessionHandle> {
        const srv = options?.mcpServers?.[0];
        if (srv) {
          capturedMcpUrl = srv.url;
          capturedHeaders = Object.fromEntries(srv.headers.map(h => [h.name, h.value]));
        }
        return { sessionId: 'acp-sess-tool-only' };
      },
      async promptSession(): Promise<AcpPromptResult> {
        turnIndex += 1;
        if (turnIndex === 1) {
          // Turn 1: model emits internal text without calling send_message -> stays silent
          return { outputText: '内部思考：决定不打扰大家', stopReason: 'end_turn', toolCalls: [] };
        }
        // Turn 2: model calls send_message like everyday chat (without reply_to_msg_ref)
        await callMcpHttp(
          capturedMcpUrl,
          capturedHeaders,
          'tools/call',
          {
            name: 'send_message',
            arguments: {
              segments: [{ type: 'text', text: '晚上好呀' }],
            },
          },
          bridge?.chatMcp,
        );
        return { outputText: '已发送完毕（不应二次兜底输出）', stopReason: 'end_turn', toolCalls: [] };
      },
      async cancelSession() {},
      async closeSession() {},
      async stop() {},
    };

    bridge = new AcpBridge(configService, onebot as unknown as OneBotClient, mockAcp, awareness, perm, sandbox, firewall, async () => {});
    bridge.start();

    const makeTrigger = (msgId: string, text: string): QQInbound => {
      const parsed = parseMessageContent(`[CQ:at,qq=100000005] ${text}`, 100000005);
      return {
        kind: 'message',
        groupId: '100000001',
        userId: 20001,
        botId: 100000005,
        messageId: msgId,
        sender: { nickname: '张三', role: 'member' },
        segments: parsed.segments,
        text: parsed.text,
        directText: parsed.directText,
        mentionedUserIds: [100000005],
        isAtBot: true,
        hasForward: false,
        imageCount: 0,
        faceIds: [],
        ts: Date.now(),
        trust: 'NORMAL',
      };
    };

    // Turn 1: plain assistant text must NOT be delivered to QQ
    onebot.emit('inbound', makeTrigger('m-silent-1', '先别回这句'));
    for (let i = 0; i < 60; i++) {
      const st = bridge.getLoopStatus('100000001');
      if (st.turnCount >= 1 && !st.busy) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(onebot.sent.length, 0);

    // Turn 2: everyday chat via send_message sends plain text segment without reply quote
    onebot.emit('inbound', makeTrigger('m-chat-2', '晚上好'));
    for (let i = 0; i < 60; i++) {
      const st = bridge.getLoopStatus('100000001');
      if (onebot.sent.length >= 1 && st.turnCount >= 2 && !st.busy) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(onebot.sent.length, 1);
    const sentAction = onebot.sent[0]!.action;
    assert.equal(sentAction.action, 'send_group_msg');
    if (sentAction.action === 'send_group_msg') {
      assert.deepEqual(sentAction.params.message, [{ type: 'text', data: { text: '晚上好呀' } }]);
    }

    // Verify AwarenessEngine follow-up targetUserId was preserved from MCP outbound
    const followTs = Date.now() + 1000;
    const followUp = awareness.evaluateIntervention(
      {
        ...makeTrigger('m-follow-3', '在吗？'),
        isAtBot: false,
        mentionedUserIds: [],
        text: '在吗？',
        directText: '在吗？',
        ts: followTs,
      },
      { isReplyToBot: false, now: followTs },
    );
    assert.equal(followUp.trigger, true);
    assert.equal(followUp.mode, 'follow_up');
  } finally {
    await bridge?.stop();
    await perm?.audit.flush();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('AcpBridge reacts with the configured QQ learning face on slow tool detach, clears it on finish, and sends zero internal status text', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-hourglass-'));
  await writeFile(path.join(tmpDir, 'susuro.toml'), '[humanlike]\nbusy_reaction_percent = 100\n');
  let bridge: AcpBridge | undefined;
  let perm: PermissionEngine | undefined;
  try {
    const configService = new ConfigService({
      baseDir: tmpDir,
      configPath: path.join(tmpDir, 'susuro.toml'),
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
        QQ_PRIVATE_ENABLED: '1',
        ACP_ASYNC_THRESHOLD_MS: '50',
        ACP_ASYNC_MODE: 'tool',
      },
    });
    const onebot = new MockOneBot();

    perm = new PermissionEngine(configService);
    const firewall = new FirewallEngine(configService, perm.audit);
    const awareness = new AwarenessEngine(configService, onebot as unknown as OneBotClient);
    const sandbox = new SandboxManager(() => configService.get().sandbox, perm.audit);

    let releaseGroupTool!: () => void;
    const groupToolGate = new Promise<void>(resolve => {
      releaseGroupTool = resolve;
    });
    let releasePrivateTool!: () => void;
    const privateToolGate = new Promise<void>(resolve => {
      releasePrivateTool = resolve;
    });

    let capturedMcpUrl = '';
    let capturedHeaders: Record<string, string> = {};

    const mockAcp: AcpDriver = {
      async createSession(options?: AcpSessionCreateOptions): Promise<AcpSessionHandle> {
        const srv = options?.mcpServers?.[0];
        if (srv) {
          capturedMcpUrl = srv.url;
          capturedHeaders = Object.fromEntries(srv.headers.map(h => [h.name, h.value]));
        }
        return { sessionId: `acp-sess-${Math.random()}` };
      },
      async promptSession(_sessionId: string, text: string, callbacks): Promise<AcpPromptResult> {
        if (text.includes('内容: 查一下论文')) {
          callbacks?.onToolCall?.({
            toolCallId: 'slow-group-1',
            title: 'web_search',
            kind: 'fetch',
            status: 'in_progress',
          });
          await groupToolGate;
          callbacks?.onToolCall?.({
            toolCallId: 'slow-group-1',
            title: 'web_search',
            kind: 'fetch',
            status: 'completed',
          });
          await callMcpHttp(
            capturedMcpUrl,
            capturedHeaders,
            'tools/call',
            {
              name: 'send_message',
              arguments: { segments: [{ type: 'text', text: '找到论文了' }] },
            },
            bridge?.chatMcp,
          );
          return {
            outputText: 'done',
            stopReason: 'end_turn',
            toolCalls: [{ toolCallId: 'slow-group-1', title: 'web_search', kind: 'fetch', status: 'completed' }],
          };
        }
        if (text.includes('内容: 私聊慢任务')) {
          callbacks?.onToolCall?.({
            toolCallId: 'slow-priv-1',
            title: 'web_search',
            kind: 'fetch',
            status: 'in_progress',
          });
          await privateToolGate;
          callbacks?.onToolCall?.({
            toolCallId: 'slow-priv-1',
            title: 'web_search',
            kind: 'fetch',
            status: 'completed',
          });
          return {
            outputText: 'private done',
            stopReason: 'end_turn',
            toolCalls: [{ toolCallId: 'slow-priv-1', title: 'web_search', kind: 'fetch', status: 'completed' }],
          };
        }
        return { outputText: '', stopReason: 'end_turn', toolCalls: [] };
      },
      async cancelSession() {},
      async closeSession() {},
      async stop() {},
    };

    bridge = new AcpBridge(configService, onebot as unknown as OneBotClient, mockAcp, awareness, perm, sandbox, firewall, async () => {});
    bridge.start();

    const parsedGroup = parseMessageContent('[CQ:at,qq=100000005] 查一下论文', 100000005);
    onebot.emit('inbound', {
      kind: 'message',
      groupId: '100000001',
      userId: 20001,
      botId: 100000005,
      messageId: '-9901',
      sender: { nickname: '张三', role: 'member' },
      segments: parsedGroup.segments,
      text: parsedGroup.text,
      directText: parsedGroup.directText,
      mentionedUserIds: [100000005],
      isAtBot: true,
      hasForward: false,
      imageCount: 0,
      faceIds: [],
      ts: Date.now(),
      trust: 'NORMAL',
    });

    for (let i = 0; i < 60; i++) {
      const hasReaction = onebot.sent.some(
        s => s.action.action === 'set_msg_emoji_like' && s.action.params.emoji_id === '481' && s.action.params.set === true,
      );
      if (hasReaction) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }

    assert.equal(
      onebot.sent.some(
        s => s.action.action === 'send_group_msg' && JSON.stringify(s.action.params).match(/操作耗时|后台异步|\[T1\]/u),
      ),
      false,
    );

    releaseGroupTool();
    for (let i = 0; i < 60; i++) {
      const cleared = onebot.sent.some(
        s => s.action.action === 'set_msg_emoji_like' && s.action.params.emoji_id === '481' && s.action.params.set === false,
      );
      if (cleared) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }

    const emojiCalls = onebot.sent
      .filter(s => s.action.action === 'set_msg_emoji_like')
      .map(s => (s.action.action === 'set_msg_emoji_like' ? s.action.params : null));
    assert.deepEqual(emojiCalls, [
      { message_id: -9901, emoji_id: '481', set: true },
      { message_id: -9901, emoji_id: '481', set: false },
    ]);

    const groupMsgs = onebot.sent.filter(s => s.action.action === 'send_group_msg');
    assert.equal(groupMsgs.length, 1);

    // Private slow turn must not call set_msg_emoji_like or emit internal status text
    const sentBeforePrivate = onebot.sent.length;
    onebot.emit('inbound', {
      kind: 'message',
      groupId: 'private:20001',
      userId: 20001,
      botId: 100000005,
      messageId: '8801',
      sender: { nickname: '张三' },
      privateSubType: 'friend',
      segments: [{ type: 'text', data: { text: '私聊慢任务' } }],
      text: '私聊慢任务',
      directText: '私聊慢任务',
      mentionedUserIds: [],
      isAtBot: true,
      hasForward: false,
      imageCount: 0,
      faceIds: [],
      ts: Date.now(),
      trust: 'NORMAL',
    });
    await new Promise(resolve => setTimeout(resolve, 120));
    releasePrivateTool();
    await new Promise(resolve => setTimeout(resolve, 80));

    const privateEmojiCalls = onebot.sent
      .slice(sentBeforePrivate)
      .filter(s => s.action.action === 'set_msg_emoji_like');
    assert.equal(privateEmojiCalls.length, 0);
    assert.equal(
      onebot.sent.slice(sentBeforePrivate).some(
        s => s.action.action === 'send_private_msg' && JSON.stringify(s.action.params).match(/操作耗时|后台异步|\[T/u),
      ),
      false,
    );
  } finally {
    await bridge?.stop();
    await perm?.audit.flush();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Custom ACP adapters retain workspace read/analysis & write MCP tools with sandbox isolation, RBAC enforcement, and automatic audit logging', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-ws-rw-audit-'));
  let bridge: AcpBridge | undefined;
  let perm: PermissionEngine | undefined;
  try {
    const auditDir = path.join(tmpDir, 'audit');
    const tomlPath = path.join(tmpDir, 'susuro.toml');
    await writeFile(
      tomlPath,
      `
[permissions]
audit_enabled = true
audit_dir = ${JSON.stringify(auditDir)}

[permissions.roles.stranger]
sandbox_level = "workspace-ro"

[permissions.user_roles]
"20009" = "stranger"
`,
      'utf8',
    );

    const configService = new ConfigService({
      baseDir: tmpDir,
      configPath: tomlPath,
      env: {
        ACP_AGENT_PRESET: 'custom',
        ACP_AGENT_COMMAND: process.execPath,
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
      },
    });
    const onebot = new MockOneBot();
    perm = new PermissionEngine(configService);
    const firewall = new FirewallEngine(configService, perm.audit);
    const awareness = new AwarenessEngine(configService, onebot as unknown as OneBotClient);
    const sandbox = new SandboxManager(() => configService.get().sandbox, perm.audit);

    let capturedMcpUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let testErr: unknown;
    let turnNo = 0;

    const parseJsonResult = (res: { body: Record<string, unknown> }) => {
      const r = res.body.result as { isError?: boolean; content: Array<{ text: string }> };
      return {
        isError: Boolean(r.isError),
        text: r.content[0]!.text,
        data: r.isError ? null : (JSON.parse(r.content[0]!.text) as Record<string, unknown>),
      };
    };

    const mockAcp: AcpDriver = {
      async createSession(options?: AcpSessionCreateOptions): Promise<AcpSessionHandle> {
        const srv = options?.mcpServers?.[0];
        if (srv) {
          capturedMcpUrl = srv.url;
          capturedHeaders = Object.fromEntries(srv.headers.map(h => [h.name, h.value]));
        }
        return { sessionId: 'acp-sess-ws-1' };
      },
      async promptSession(): Promise<AcpPromptResult> {
        turnNo += 1;
        try {
          if (turnNo === 1) {
            const available = await callMcpHttp(capturedMcpUrl, capturedHeaders, 'tools/list', {}, bridge?.chatMcp);
            const tools = (available.body.result as { tools: {name: string}[] }).tools.map(t => t.name);
            assert.ok(tools.includes('list_workspace_files') && tools.includes('write_workspace_file'));

            // 1. mkdir + write_workspace_file (create_only & append)
            const mkdirRes = parseJsonResult(
              await callMcpHttp(capturedMcpUrl, capturedHeaders, 'tools/call', {
                name: 'make_workspace_dir',
                arguments: { path: 'outbox/reports' },
              }, bridge?.chatMcp),
            );
            assert.equal(mkdirRes.isError, false);
            assert.equal(mkdirRes.data?.created, true);

            const writeRes = parseJsonResult(
              await callMcpHttp(capturedMcpUrl, capturedHeaders, 'tools/call', {
                name: 'write_workspace_file',
                arguments: {
                  path: 'outbox/reports/summary.md',
                  content: 'line-1: alpha\nline-2: beta target\nline-3: gamma\n',
                  mode: 'create_only',
                },
              }, bridge?.chatMcp),
            );
            assert.equal(writeRes.isError, false);
            assert.equal(writeRes.data?.created, true);

            const appendRes = parseJsonResult(
              await callMcpHttp(capturedMcpUrl, capturedHeaders, 'tools/call', {
                name: 'write_workspace_file',
                arguments: {
                  path: 'outbox/reports/summary.md',
                  content: 'line-4: delta target\n',
                  mode: 'append',
                },
              }, bridge?.chatMcp),
            );
            assert.equal(appendRes.isError, false);

            // 2. edit_workspace_file (multi-match guard, then exact edit)
            const ambiguousEdit = parseJsonResult(
              await callMcpHttp(capturedMcpUrl, capturedHeaders, 'tools/call', {
                name: 'edit_workspace_file',
                arguments: {
                  path: 'outbox/reports/summary.md',
                  target: 'target',
                  replacement: 'OK',
                },
              }, bridge?.chatMcp),
            );
            assert.equal(ambiguousEdit.isError, true);

            const cleanEdit = parseJsonResult(
              await callMcpHttp(capturedMcpUrl, capturedHeaders, 'tools/call', {
                name: 'edit_workspace_file',
                arguments: {
                  path: 'outbox/reports/summary.md',
                  target: 'line-2: beta target',
                  replacement: 'line-2: beta UPDATED',
                },
              }, bridge?.chatMcp),
            );
            assert.equal(cleanEdit.isError, false);
            assert.equal(cleanEdit.data?.replacements, 1);

            // 3. find / search / stat / paginated read
            const findRes = parseJsonResult(
              await callMcpHttp(capturedMcpUrl, capturedHeaders, 'tools/call', {
                name: 'find_workspace_files',
                arguments: { pattern: '*.md' },
              }, bridge?.chatMcp),
            );
            assert.equal(findRes.isError, false);
            assert.equal((findRes.data?.files as Array<{ path: string }>)[0]?.path, 'outbox/reports/summary.md');

            const searchPlain = parseJsonResult(
              await callMcpHttp(capturedMcpUrl, capturedHeaders, 'tools/call', {
                name: 'search_workspace_files',
                arguments: { query: 'UPDATED', context_lines: 1 },
              }, bridge?.chatMcp),
            );
            assert.equal(searchPlain.isError, false);
            assert.equal(searchPlain.data?.total_matches, 1);
            const firstMatch = (searchPlain.data?.matches as Array<{ line: number; before?: string[]; after?: string[] }>)[0]!;
            assert.equal(firstMatch.line, 2);
            assert.deepEqual(firstMatch.before, ['line-1: alpha']);
            assert.deepEqual(firstMatch.after, ['line-3: gamma']);

            const searchRegex = parseJsonResult(
              await callMcpHttp(capturedMcpUrl, capturedHeaders, 'tools/call', {
                name: 'search_workspace_files',
                arguments: { query: '^line-\\d+: (alpha|delta)', is_regex: true },
              }, bridge?.chatMcp),
            );
            assert.equal(searchRegex.isError, false);
            assert.equal(searchRegex.data?.total_matches, 2);

            const statRes = parseJsonResult(
              await callMcpHttp(capturedMcpUrl, capturedHeaders, 'tools/call', {
                name: 'stat_workspace_file',
                arguments: { path: 'outbox/reports/summary.md' },
              }, bridge?.chatMcp),
            );
            assert.equal(statRes.isError, false);
            assert.equal(statRes.data?.is_text, true);
            assert.ok((statRes.data?.line_count as number) >= 4);
            assert.ok(typeof statRes.data?.sha256 === 'string');

            const pagedRead = parseJsonResult(
              await callMcpHttp(capturedMcpUrl, capturedHeaders, 'tools/call', {
                name: 'read_workspace_file',
                arguments: { path: 'outbox/reports/summary.md', start_line: 2, max_lines: 2 },
              }, bridge?.chatMcp),
            );
            assert.equal(pagedRead.isError, false);
            assert.equal(pagedRead.data?.start_line, 2);
            assert.equal(pagedRead.data?.end_line, 3);
            assert.equal(pagedRead.data?.has_more, true);
            assert.equal(pagedRead.data?.content, 'line-2: beta UPDATED\nline-3: gamma');

            // 4. send_file on workspace-generated artifact
            const sendRes = parseJsonResult(
              await callMcpHttp(capturedMcpUrl, capturedHeaders, 'tools/call', {
                name: 'send_file',
                arguments: { workspace_path: 'outbox/reports/summary.md' },
              }, bridge?.chatMcp),
            );
            assert.equal(sendRes.isError, false);

            // 5. Security rejections: traversal & protected inbox/
            const escapeRead = parseJsonResult(
              await callMcpHttp(capturedMcpUrl, capturedHeaders, 'tools/call', {
                name: 'read_workspace_file',
                arguments: { path: '../tmp/secret.txt' },
              }, bridge?.chatMcp),
            );
            assert.equal(escapeRead.isError, true);

            const inboxWrite = parseJsonResult(
              await callMcpHttp(capturedMcpUrl, capturedHeaders, 'tools/call', {
                name: 'write_workspace_file',
                arguments: { path: 'inbox/tamper.txt', content: 'nope' },
              }, bridge?.chatMcp),
            );
            assert.equal(inboxWrite.isError, true);

            // 6. delete_workspace_file succeeds on ordinary file
            await callMcpHttp(capturedMcpUrl, capturedHeaders, 'tools/call', {
              name: 'write_workspace_file',
              arguments: { path: 'temp.txt', content: 'bye' },
            }, bridge?.chatMcp);
            const delRes = parseJsonResult(
              await callMcpHttp(capturedMcpUrl, capturedHeaders, 'tools/call', {
                name: 'delete_workspace_file',
                arguments: { path: 'temp.txt' },
              }, bridge?.chatMcp),
            );
            assert.equal(delRes.isError, false);
            assert.equal(delRes.data?.deleted, true);
          } else {
            // Turn 2: workspace-ro role denied write_workspace_file
            const roWrite = parseJsonResult(
              await callMcpHttp(capturedMcpUrl, capturedHeaders, 'tools/call', {
                name: 'write_workspace_file',
                arguments: { path: 'outbox/denied.txt', content: 'nope' },
              }, bridge?.chatMcp),
            );
            assert.equal(roWrite.isError, true);
            assert.ok(roWrite.text.includes('Workspace write denied'));
          }
        } catch (err) {
          testErr = err;
        }
        return { outputText: '', stopReason: 'end_turn', toolCalls: [] };
      },
      async cancelSession() {},
      async closeSession() {},
      async stop() {},
    };

    bridge = new AcpBridge(configService, onebot as unknown as OneBotClient, mockAcp, awareness, perm, sandbox, firewall, async () => {});
    bridge.start();

    const makeTrigger = (userId: number, msgId: string, body: string): QQInbound => {
      const parsed = parseMessageContent(`[CQ:at,qq=100000005] ${body}`, 100000005);
      return {
        kind: 'message',
        groupId: '100000001',
        userId,
        botId: 100000005,
        messageId: msgId,
        sender: { nickname: `U${userId}`, role: 'member' },
        segments: parsed.segments,
        text: parsed.text,
        directText: parsed.directText,
        mentionedUserIds: [100000005],
        isAtBot: true,
        hasForward: false,
        imageCount: 0,
        faceIds: [],
        ts: Date.now(),
        trust: 'NORMAL',
      };
    };

    onebot.emit('inbound', makeTrigger(20001, 'm-ws-1', '生成分析报告'));
    for (let i = 0; i < 80; i++) {
      const st = bridge.getLoopStatus('100000001');
      if (st.turnCount >= 1 && !st.busy) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }

    onebot.emit('inbound', makeTrigger(20009, 'm-ws-2', '只读角色尝试写入'));
    for (let i = 0; i < 80; i++) {
      const st = bridge.getLoopStatus('100000001');
      if (st.turnCount >= 2 && !st.busy) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }

    assert.ifError(testErr);
    assert.equal(onebot.sent.some(s => s.action.action === 'upload_group_file'), true);

    await perm.audit.flush();
    const auditFiles = await readdir(auditDir);
    assert.equal(auditFiles.length, 1);
    const auditLines = (await readFile(path.join(auditDir, auditFiles[0]!), 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { kind: string; userId?: number; action: string; allowed: boolean; reason: string });

    assert.equal(
      auditLines.some(e => e.kind === 'workspace_write' && e.userId === 20001 && e.action === 'write_workspace_file' && e.allowed === true),
      true,
    );
    assert.equal(
      auditLines.some(e => e.kind === 'workspace_read' && e.userId === 20001 && e.action === 'search_workspace_files' && e.allowed === true),
      true,
    );
    assert.equal(
      auditLines.some(e => e.kind === 'workspace_read' && e.userId === 20001 && e.action === 'read_workspace_file' && e.allowed === false),
      true,
    );
    assert.equal(
      auditLines.some(
        e => e.kind === 'workspace_write' && e.userId === 20009 && e.action === 'write_workspace_file' && e.allowed === false && e.reason === 'sandbox_workspace-ro_readonly',
      ),
      true,
    );
  } finally {
    await bridge?.stop();
    await perm?.audit.flush();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('user-requested reminders use scoped tools and due sessions can only deliver one reminder', async () => {
  const scopeId = '100000001';
  const userId = 20001;
  let enabled = true;
  const scheduled: Array<{ scopeId: string; userId: number; title: string; dueAt: number }> = [];
  const deliveries: Array<{ scopeId: string; targetUserId?: number; segments: readonly unknown[] }> = [];
  const server = new ChatMcpServer(new ChatContextStore({ botId: 100000005 }), {
    getScheduledTaskHooks: () => ({
      enabled: () => enabled,
      list: () => [],
      schedule: (scope, user, input) => {
        scheduled.push({ scopeId: scope, userId: user, title: input.title, dueAt: input.dueAt });
        return { id: 'reminder-1', title: input.title, dueAt: input.dueAt, status: 'pending' };
      },
      cancel: () => null,
    }),
    async sendSegments(params) { deliveries.push(params); return { sent: true }; },
    async sendForwardBundle() { return { sent: false }; },
    async sendFile() { return { sent: false }; },
  });
  await server.start();
  try {
    const token = server.registerSession(scopeId);
    const declaration = server.getMcpDeclaration(token);
    const headers = Object.fromEntries(declaration.headers.map(header => [header.name, header.value]));
    const invoke = async (method: string, params: Record<string, unknown> = {}) => {
      const response = await callMcpHttp(declaration.url, headers, method, params, server);
      return response.body.result as { tools?: { name: string }[]; isError?: boolean };
    };
    assert.ok((await invoke('tools/list')).tools?.some(tool => tool.name === 'schedule_task'));
    const args = { title: '开会', due_at: new Date(Date.now() + 60_000).toISOString() };
    server.beginTurn(token, { actor: { scopeId, userId } });
    assert.equal((await invoke('tools/call', { name: 'schedule_task', arguments: args })).isError, true);
    const inbound: QQInbound = {
      ...parseMessageContent('一分钟后提醒我开会', 100000005), kind: 'message', groupId: scopeId,
      userId, botId: 100000005, ts: Date.now(), messageId: '1', trust: 'NORMAL',
    };
    server.beginTurn(token, { actor: { scopeId, userId }, triggerInbound: inbound });
    assert.equal((await invoke('tools/call', { name: 'schedule_task', arguments: args })).isError, false);
    assert.equal(scheduled.length, 1);
    assert.deepEqual({ scopeId: scheduled[0]?.scopeId, userId: scheduled[0]?.userId }, { scopeId, userId });
    enabled = false;
    assert.equal((await invoke('tools/call', { name: 'schedule_task', arguments: args })).isError, true);
    assert.equal(scheduled.length, 1);
    enabled = true;

    const dueToken = server.registerScheduledSession({ scopeId, userId }, {
      id: 'reminder-1', scopeId, userId, title: '开会', dueAt: Date.now(),
    }, () => true);
    const due = server.getMcpDeclaration(dueToken);
    const dueHeaders = Object.fromEntries(due.headers.map(header => [header.name, header.value]));
    const dueCall = async (name: string, args: Record<string, unknown>) => {
      const response = await callMcpHttp(due.url, dueHeaders, 'tools/call', { name, arguments: args }, server);
      return response.body.result as { isError?: boolean };
    };
    assert.equal((await dueCall('schedule_task', args)).isError, true);
    const message = { segments: [{ type: 'text', text: '该开会了' }] };
    assert.equal((await dueCall('send_message', message)).isError, false);
    assert.equal((await dueCall('send_message', message)).isError, true);
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0]?.targetUserId, userId);
    assert.deepEqual(deliveries[0]?.segments[0], { type: 'at', data: { qq: String(userId) } });
  } finally { await server.stop(); }
});

test('Codex shares one group thread, refreshes chat admin tools and revokes them on downgrade', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-admin-inject-'));
  let bridge: AcpBridge | undefined;
  let perm: PermissionEngine | undefined;
  try {
    const auditDir = path.join(tmpDir, 'audit');
    const tomlPath = path.join(tmpDir, 'susuro.toml');
    await writeFile(
      tomlPath,
      `
[permissions]
audit_enabled = true
audit_dir = ${JSON.stringify(auditDir)}

[sandbox]
executor = "node-permission"
`,
      'utf8',
    );

    const configService = new ConfigService({
      baseDir: tmpDir,
      configPath: tomlPath,
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
        HIGH_PRIV_QQ_SET: '100000004',
      },
    });
    const onebot = new MockOneBot();
    onebot.send = async function (groupId: string, requested: QQAction): Promise<QQActionResult> {
      this.sent.push({ scopeId: groupId, action: requested });
      const messageId = String(9000 + this.sent.length);
      if (requested.action !== 'delete_msg') {
        this.ownIds.add(`${groupId}:${messageId}`);
      } else {
        this.ownIds.delete(`${groupId}:${requested.params.message_id}`);
      }
      return {
        groupId,
        action: requested.action,
        echo: `echo-${this.sent.length}`,
        outcome: 'confirmed',
        messageId,
        retcode: 0,
      };
    };

    perm = new PermissionEngine(configService);
    const firewall = new FirewallEngine(configService, perm.audit);
    const awareness = new AwarenessEngine(configService, onebot as unknown as OneBotClient);
    const sandbox = new SandboxManager(() => configService.get().sandbox, perm.audit);

    let seq = 0;
    const sessionMcp = new Map<string, { url: string; headers: Record<string, string> }>();
    const sessionCreateOpts = new Map<string, AcpSessionCreateOptions | undefined>();
    const promptSessions: Array<{ sessionId: string; text: string }> = [];
    const closedSessions: string[] = [];
    const memberReminderId = 'task-member-1';
    const modes: string[] = [];
    const actorIds: Array<number | undefined> = [];
    const retiredHeaders: Array<Record<string, string>> = [];
    let canceledByAdmin = false;
    let testErr: unknown;

    const mockAcp: AcpDriver = {
      async createSession(options?: AcpSessionCreateOptions): Promise<AcpSessionHandle> {
        const sessionId = `sess-${++seq}`;
        sessionCreateOpts.set(sessionId, options);
        const srv = options?.mcpServers?.[0];
        if (srv) {
          sessionMcp.set(sessionId, {
            url: srv.url,
            headers: Object.fromEntries(srv.headers.map(h => [h.name, h.value])),
          });
        }
        return { sessionId };
      },
      async setSessionMode(sessionId, mode) { modes.push(sessionId + '/' + mode); },
      setSessionActor(_sessionId, actor) { actorIds.push(actor?.userId); },
      async refreshSessionTools(sessionId, servers) {
        const old = sessionMcp.get(sessionId)!;
        retiredHeaders.push(old.headers);
        sessionMcp.set(sessionId, {
          url: servers[0]!.url,
          headers: Object.fromEntries(servers[0]!.headers.map(h => [h.name, h.value])),
        });
        return true;
      },
      async promptSession(sessionId, text, options): Promise<AcpPromptResult> {
        promptSessions.push({ sessionId, text });
        const mcp = sessionMcp.get(sessionId)!;
        const call = async (method: string, params: Record<string, unknown> = {}) => {
          const res = await callMcpHttp(mcp.url, mcp.headers, method, params, bridge?.chatMcp);
          return res.body.result as { tools?: Array<{ name: string }>; isError?: boolean; content: Array<{ text: string }> };
        };
        try {
          const instructions = options?.turnInstructions ?? '';
          assert.doesNotMatch(text, /\[管理员权限已注入\]|【自我认知】|\[本轮权限|信任级别|exec_command/u);
          const listed = (await call('tools/list')).tools?.map(t => t.name) ?? [];
          if (promptSessions.length === 1) {
            // Turn 1 (member): no admin tools visible, calling one is rejected
            assert.equal(listed.includes('exec_sandbox_command'), false);
            assert.equal(listed.includes('get_runtime_status'), false);
            assert.equal(listed.includes('manage_group_mode'), false);
            assert.match(instructions, /高权限对话：否/u);
            const denied = await call('tools/call', { name: 'get_runtime_status', arguments: {} });
            assert.equal(denied.isError, true);
            const sendRes = await call('tools/call', {
              name: 'send_message',
              arguments: { segments: [{ type: 'text', text: '群友消息收到' }] },
            });
            assert.equal(sendRes.isError, false);
          } else if (promptSessions.length === 2) {
            assert.match(instructions, /高权限对话：是[\s\S]*已授权原生命令 exec_command/u);
            assert.match(text, /普通群友发消息/u);
            for (const toolName of [
              'get_runtime_status',
              'manage_group_mode',
              'recall_bot_message',
              'manage_scheduled_tasks_admin',
            ]) {
              assert.ok(listed.includes(toolName), `Expected admin session to list ${toolName}`);
            }

            // 1) Codex native command access never adds a second sandbox command endpoint.
            assert.ok(!listed.includes('exec_sandbox_command'));
            const execRes = await call('tools/call', {
              name: 'exec_sandbox_command', arguments: { command: 'node', args: ['--version'] },
            });
            assert.equal(execRes.isError, true);
            assert.match(execRes.content[0]!.text, /原生工作区工具/u);

            // 2) get_runtime_status
            const statusRes = await call('tools/call', { name: 'get_runtime_status', arguments: {} });
            assert.equal(statusRes.isError, false);
            const statusData = JSON.parse(statusRes.content[0]!.text) as { role: string; sandboxExecutor: string };
            assert.equal(statusData.role, 'admin');
            assert.equal(statusData.sandboxExecutor, 'node-permission');

            // 3) manage_group_mode
            const modeRes = await call('tools/call', {
              name: 'manage_group_mode',
              arguments: { humanlike_enabled: true },
            });
            assert.equal(modeRes.isError, false);
            assert.equal(configService.getEffectiveGroupConfig('100000001').humanlike.enabled, true);

            // 4) manage_scheduled_tasks_admin (list returns opaque user_ref, cancel cancels task)
            const listTasks = await call('tools/call', {
              name: 'manage_scheduled_tasks_admin',
              arguments: { action: 'list' },
            });
            assert.equal(listTasks.isError, false);
            const listData = JSON.parse(listTasks.content[0]!.text) as { tasks: Array<{ id: string; user_ref: string }> };
            assert.equal(listData.tasks[0]?.id, memberReminderId);
            assert.equal(listData.tasks[0]?.user_ref.startsWith('u'), true);
            assert.equal(listTasks.content[0]!.text.includes('20001'), false);

            const cancelTask = await call('tools/call', {
              name: 'manage_scheduled_tasks_admin',
              arguments: { action: 'cancel', id: memberReminderId },
            });
            assert.equal(cancelTask.isError, false);
            assert.equal(canceledByAdmin, true);

            // 5) recall_bot_message
            const msgListRes = await call('tools/call', {
              name: 'search_chat_messages',
              arguments: { user_ref: 'bot', limit: 5 },
            });
            const botMsgRef = (JSON.parse(msgListRes.content[0]!.text) as { messages: Array<{ msg_ref: string }> }).messages[0]?.msg_ref;
            assert.ok(botMsgRef);
            const recallRes = await call('tools/call', {
              name: 'recall_bot_message',
              arguments: { msg_ref: botMsgRef },
            });
            assert.equal(recallRes.isError, false);
            assert.equal((JSON.parse(recallRes.content[0]!.text) as { recalled: boolean }).recalled, true);
          } else {
            // The next member can continue the discussion but cannot perform an admin action.
            assert.equal(listed.includes('exec_sandbox_command'), false);
            assert.match(instructions, /高权限对话：否[\s\S]*禁止原生命令/u);
            assert.match(text, /管理员执行运维命令/u);
            assert.equal((await call('tools/call', { name: 'get_runtime_status', arguments: {} })).isError, true);
          }
        } catch (err) {
          testErr = err;
        }
        return { outputText: '', stopReason: 'end_turn', toolCalls: [] };
      },
      async cancelSession() {},
      async closeSession(sessionId: string) {
        closedSessions.push(sessionId);
      },
      async stop() {},
    };

    bridge = new AcpBridge(configService, onebot as unknown as OneBotClient, mockAcp, awareness, perm, sandbox, firewall, async () => {});
    bridge.setScheduledTaskHooks({
      enabled: () => true,
      list: () => [],
      schedule: () => null,
      cancel: () => null,
      listAllInScope: () => [{ id: memberReminderId, title: '测试提醒', dueAt: Date.now() + 60_000, status: 'pending', userId: 20001 }],
      cancelAnyInScope: (_scopeId, id) => {
        if (id !== memberReminderId) return null;
        canceledByAdmin = true;
        return { id, title: '测试提醒', dueAt: Date.now() + 60_000, status: 'cancelled', userId: 20001 };
      },
    });
    bridge.start();

    const makeGroupMsg = (userId: number, msgId: string, body: string): QQInbound => {
      const parsed = parseMessageContent(`[CQ:at,qq=100000005] ${body}`, 100000005);
      return {
        kind: 'message',
        groupId: '100000001',
        userId,
        botId: 100000005,
        messageId: msgId,
        sender: { nickname: `U${userId}`, role: userId === 20001 ? 'owner' : 'member' },
        segments: parsed.segments,
        text: parsed.text,
        directText: parsed.directText,
        mentionedUserIds: [100000005],
        isAtBot: true,
        hasForward: false,
        imageCount: 0,
        faceIds: [],
        ts: Date.now(),
        trust: userId === 100000004 ? 'HIGH' : 'NORMAL',
      };
    };

    const waitTurns = async (minPrompts: number) => {
      for (let i = 0; i < 80; i++) {
        if (promptSessions.length >= minPrompts && !bridge!.getLoopStatus('100000001').busy) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    };

    onebot.emit('inbound', makeGroupMsg(20001, '1001', '普通群友发消息'));
    await waitTurns(1);
    onebot.emit('inbound', makeGroupMsg(100000004, '1002', '管理员执行运维命令'));
    await waitTurns(2);
    onebot.emit('inbound', makeGroupMsg(20002, '1003', '另一位群友发言'));
    await waitTurns(3);

    assert.ifError(testErr);
    assert.equal(promptSessions.length, 3);
    assert.deepEqual(promptSessions.map(p => p.sessionId), ['sess-1', 'sess-1', 'sess-1']);
    assert.equal(sessionCreateOpts.size, 1);
    assert.equal(sessionCreateOpts.get('sess-1')?.initialMode, 'read-only');
    assert.match(sessionCreateOpts.get('sess-1')?.systemPrompt ?? '', /只发三个字「苏苏洛」/u);
    assert.ok(sessionCreateOpts.get('sess-1')?.cwd);
    assert.deepEqual(modes, ['sess-1/agent-full-access', 'sess-1/read-only']);
    assert.deepEqual(actorIds, [20001, undefined, 100000004, undefined, 20002, undefined]);
    assert.deepEqual(closedSessions, []);
    assert.equal(retiredHeaders.length, 2);
    const active = sessionMcp.get('sess-1')!;
    for (const headers of retiredHeaders) {
      const retired = await callMcpHttp(active.url, headers, 'tools/list', {}, bridge.chatMcp);
      assert.equal(retired.status, 401);
    }
    const idle = await callMcpHttp(active.url, active.headers, 'tools/call', { name: 'get_runtime_status' }, bridge.chatMcp);
    assert.match(JSON.stringify(idle.body), /当前对话轮次已结束或尚未开始/u);
    assert.equal(onebot.sent.some(s => s.action.action === 'delete_msg'), true);
  } finally {
    await bridge?.stop();
    await perm?.audit.flush();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('ChatMcpServer enforces 3-tier stranger vs member gates in both tools/list and tools/call', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-stranger-mcp-'));
  let perm: PermissionEngine | undefined;
  let server: ChatMcpServer | undefined;
  try {
    const cfgSvc = new ConfigService({
      baseDir: tmpDir,
      configPath: path.join(tmpDir, 'nonexistent.toml'),
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
        QQ_PRIVATE_ENABLED: '1',
      },
    });
    perm = new PermissionEngine(cfgSvc, undefined, uid => uid === 20001);
    const sandbox = new SandboxManager(() => cfgSvc.get().sandbox, perm.audit);
    const store = new ChatContextStore({ botId: 100000005, sandbox });
    server = new ChatMcpServer(store, {
      provideWorkspaceTools: () => true,
      resolvePermissions: (_scope, actor) => (actor ? perm!.resolvePermissions(actor) : undefined),
      canRecallMemory: () => true,
      recallMemory: async () => ({ formattedSection: 'secret-group-mem', hitCount: 1, mode: 'semantic' }),
      canWriteWorkspace: ({ actor }) => {
        const p = actor ? perm!.resolvePermissions(actor) : undefined;
        return p && (p.sandboxLevel === 'workspace-rw' || p.sandboxLevel === 'exec-sandboxed')
          ? { allowed: true, role: p.role, sandboxLevel: p.sandboxLevel, reason: 'ok' }
          : { allowed: false, role: p?.role, sandboxLevel: p?.sandboxLevel, reason: 'sandbox_none' };
      },
      sendSegments: async () => ({ sent: true, messageId: '1' }),
      sendForwardBundle: async () => ({ sent: true, messageId: '2' }),
      sendFile: async () => ({ sent: true, fileName: 'x.txt' }),
    });
    await server.start();

    const strangerScope = 'private:99901';
    const strangerActor = { scopeId: strangerScope, userId: 99901, privateSubType: 'friend' as const };
    const strangerToken = server.registerSession(strangerScope, strangerActor);
    const strangerDecl = server.getMcpDeclaration(strangerToken);
    const strangerHeaders = Object.fromEntries(strangerDecl.headers.map(h => [h.name, h.value]));

    const listed = ((await callMcpHttp(strangerDecl.url, strangerHeaders, 'tools/list', {}, server)).body.result as {
      tools: Array<{ name: string }>;
    }).tools.map(t => t.name);

    assert.ok(listed.includes('send_message'));
    for (const blockedTool of [
      'list_workspace_files',
      'read_workspace_file',
      'write_workspace_file',
      'send_forward_bundle',
      'send_file',
      'list_chat_assets',
      'read_chat_asset',
      'recall_memory',
      'get_chat_member_profile',
      'get_chat_group_info',
      'list_group_files',
      'exec_sandbox_command',
    ]) {
      assert.equal(listed.includes(blockedTool), false, `Stranger must not see ${blockedTool}`);
    }

    for (const toolCall of [
      { name: 'list_workspace_files', arguments: {} },
      { name: 'write_workspace_file', arguments: { path: 'outbox/x.txt', content: 'hi' } },
      { name: 'send_forward_bundle', arguments: { items: [{ segments: [{ type: 'text', text: 'hi' }] }] } },
      { name: 'send_file', arguments: { workspace_path: 'outbox/x.txt' } },
      { name: 'get_chat_member_profile', arguments: {} },
      { name: 'get_chat_group_info', arguments: {} },
      { name: 'list_group_files', arguments: {} },
    ]) {
      const res = (await callMcpHttp(strangerDecl.url, strangerHeaders, 'tools/call', toolCall, server)).body.result as {
        isError?: boolean;
      };
      assert.equal(res.isError, true, `Stranger call to ${toolCall.name} must fail`);
    }

    const okPlain = (await callMcpHttp(strangerDecl.url, strangerHeaders, 'tools/call', {
      name: 'send_message',
      arguments: { segments: [{ type: 'text', text: '你好陌生人' }] },
    }, server)).body.result as { isError?: boolean };
    assert.equal(okPlain.isError, false);
  } finally {
    await server?.stop();
    await perm?.audit.flush();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('ChatMcpServer search_chat_messages(source="onebot") pages real group & friend history, syncs assets, and blocks infinite loops', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-onebot-search-'));
  let perm: PermissionEngine | undefined;
  let server: ChatMcpServer | undefined;
  try {
    const cfgSvc = new ConfigService({
      baseDir: tmpDir,
      configPath: path.join(tmpDir, 'nonexistent.toml'),
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
        QQ_PRIVATE_ENABLED: '1',
      },
    });
    perm = new PermissionEngine(cfgSvc, undefined, uid => uid === 20001);
    const sandbox = new SandboxManager(() => cfgSvc.get().sandbox, perm.audit);

    const tBase = Math.floor(Date.UTC(2026, 11, 7, 10, 0, 0) / 1000);
    const groupPageLatest = [
      {
        message_id: 9003,
        user_id: 20001,
        group_id: 100000001,
        time: tBase + 300,
        sender: { user_id: 20001, nickname: '张三Dev', role: 'member' },
        message: [{ type: 'text', data: { text: '今天继续聊部署' } }, { type: 'image', data: { file: 'snap.png', url: 'https://gchat.qpic.cn/gchatpic_new/0/0/0?term=2' } }],
      },
      {
        message_id: 9004,
        user_id: 20002,
        group_id: 100000001,
        time: tBase + 400,
        sender: { user_id: 20002, nickname: '李四', role: 'member' },
        message: [{ type: 'text', data: { text: '收到，准备上线' } }],
      },
    ];
    // Simulate SnowLuma: passing message_id=9003 returns messages ending with 9003 inclusive
    const groupPageOlder = [
      {
        message_id: 9001,
        user_id: 20001,
        group_id: 100000001,
        time: tBase + 100,
        sender: { user_id: 20001, nickname: '张三Dev', role: 'member' },
        message: [{ type: 'text', data: { text: '昨晚发现网关超时 bug' } }],
      },
      {
        message_id: 9002,
        user_id: 20002,
        group_id: 100000001,
        time: tBase + 200,
        sender: { user_id: 20002, nickname: '李四', role: 'member' },
        message: [{ type: 'forward', data: { id: 'fwd-hist-1' } }],
      },
      groupPageLatest[0]!,
    ];

    const friendCalls: Array<Record<string, unknown>> = [];
    const onebot = {
      async query(action: string, params: Record<string, unknown> = {}) {
        if (action === 'get_group_msg_history') {
          if (params.message_id === undefined) return { messages: groupPageLatest };
          if (Number(params.message_id) === 9004) return { messages: groupPageLatest };
          if (Number(params.message_id) === 9003) return { messages: groupPageOlder };
          if (Number(params.message_id) === 9001) return { messages: [groupPageOlder[0]!] };
          return { messages: [] };
        }
        if (action === 'get_friend_msg_history') {
          friendCalls.push(params);
          if (Number(params.user_id) === 20001) {
            // Return same page even on cursor to verify infinite-loop guard
            return {
              messages: [
                {
                  message_id: 7001,
                  user_id: 20001,
                  time: tBase + 50,
                  sender: { user_id: 20001, nickname: '张三Dev' },
                  message: [{ type: 'text', data: { text: '昨晚私聊说过这个' } }],
                },
                {
                  message_id: 7002,
                  user_id: 100000005,
                  time: tBase + 80,
                  sender: { user_id: 100000005, nickname: 'Susuro' },
                  message: [{ type: 'text', data: { text: '记下了' } }],
                },
              ],
            };
          }
          return { messages: [] };
        }
        if (action === 'get_forward_msg') {
          return {
            messages: [
              {
                sender: { user_id: 20001, nickname: '张三Dev' },
                time: tBase + 150,
                content: [{ type: 'text', data: { text: '历史转发排查日志' } }],
              },
            ],
          };
        }
        return undefined;
      },
    } as unknown as OneBotClient;

    const store = new ChatContextStore({ botId: 100000005, onebot, sandbox });
    server = new ChatMcpServer(store, {
      resolvePermissions: (_scope, actor) => (actor ? perm!.resolvePermissions(actor) : undefined),
      sendSegments: async () => ({ sent: true, messageId: '1' }),
      sendForwardBundle: async () => ({ sent: true, messageId: '2' }),
      sendFile: async () => ({ sent: true, fileName: 'x.txt' }),
    });
    await server.start();

    // 1. Group member cold start: recent auto-syncs OneBot, list_chat_assets sees OneBot image & forward, source=onebot pages backward
    const groupActor = { scopeId: '100000001', userId: 20001, qqRole: 'member' as const };
    const groupToken = server.registerSession('100000001', groupActor);
    const groupDecl = server.getMcpDeclaration(groupToken);
    const groupHeaders = Object.fromEntries(groupDecl.headers.map(h => [h.name, h.value]));

    const listed = (await callMcpHttp(groupDecl.url, groupHeaders, 'tools/list', {}, server)).body.result as {
      tools: Array<{ name: string; inputSchema: { properties: Record<string, { description?: string }> } }>;
    };
    const search = listed.tools.find(tool => tool.name === 'search_chat_messages')!.inputSchema.properties;
    assert.match(search.limit?.description ?? '', /1～50.*默认 20/u);
    assert.match(search.offset?.description ?? '', /next_offset/u);
    for (const [source, limit, hint] of [['recent', 0, 'before_msg_ref'], ['onebot', 2.5, 'next_before_msg_ref']] as const) {
      const invalid = (await callMcpHttp(groupDecl.url, groupHeaders, 'tools/call', {
        name: 'search_chat_messages', arguments: { source, limit },
      }, server)).body.result as { isError: boolean; content: Array<{ text: string }> };
      assert.equal(invalid.isError, true);
      assert.match(invalid.content[0]!.text, /limit.*1～50.*整数/u);
      assert.ok(invalid.content[0]!.text.includes(hint));
    }

    const recentRes = (await callMcpHttp(groupDecl.url, groupHeaders, 'tools/call', {
      name: 'search_chat_messages',
      arguments: { source: 'recent', limit: 10 },
    }, server)).body.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(recentRes.isError, false);
    const recentJson = JSON.parse(recentRes.content[0]!.text) as {
      count: number;
      messages: Array<{ msg_ref: string; text: string }>;
    };
    assert.equal(recentJson.count, 2);
    assert.ok(recentJson.messages.some(m => m.text.includes('今天继续聊部署')));

    const onebotPage1 = (await callMcpHttp(groupDecl.url, groupHeaders, 'tools/call', {
      name: 'search_chat_messages',
      arguments: { source: 'onebot', limit: 2 },
    }, server)).body.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(onebotPage1.isError, false);
    const page1Json = JSON.parse(onebotPage1.content[0]!.text) as {
      source: string;
      count: number;
      hasMore: boolean;
      next_before_msg_ref?: string;
      messages: Array<{ msg_ref: string; text: string }>;
    };
    assert.equal(page1Json.source, 'onebot');
    assert.equal(page1Json.count, 2);
    assert.equal(page1Json.hasMore, true);
    assert.ok(page1Json.next_before_msg_ref);

    // A small limit must not skip the unreturned messages in a larger OneBot page.
    const single = await store.searchMessagesFromOneBot(groupActor.scopeId, { limit: 1 });
    assert.equal(single.next_before_msg_ref, single.messages[0]!.msg_ref);
    const older = await store.searchMessagesFromOneBot(groupActor.scopeId, { limit: 1, before_msg_ref: single.next_before_msg_ref });
    assert.equal(older.messages[0]!.msg_ref, page1Json.messages[0]!.msg_ref);

    // Query older page filtering by query -> deduplicates 9003 cursor and reads 9001 & 9002
    const onebotPage2 = (await callMcpHttp(groupDecl.url, groupHeaders, 'tools/call', {
      name: 'search_chat_messages',
      arguments: { source: 'onebot', before_msg_ref: page1Json.next_before_msg_ref, query: '网关超时', limit: 5 },
    }, server)).body.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(onebotPage2.isError, false);
    const page2Text = onebotPage2.content[0]!.text;
    assert.equal(page2Text.includes('20001'), false);
    assert.equal(page2Text.includes('9001'), false);
    const page2Json = JSON.parse(page2Text) as { count: number; hasMore: boolean; messages: Array<{ msg_ref: string; text: string }> };
    assert.equal(page2Json.count, 1);
    assert.equal(page2Json.hasMore, false);
    assert.match(page2Json.messages[0]!.text, /昨晚发现网关超时 bug/u);

    // Embedded forward & image assets discovered from OneBot history are readable via list_chat_assets + read_chat_asset
    const assetsRes = (await callMcpHttp(groupDecl.url, groupHeaders, 'tools/call', {
      name: 'list_chat_assets',
      arguments: { kind: 'all' },
    }, server)).body.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(assetsRes.isError, false);
    const assetsJson = JSON.parse(assetsRes.content[0]!.text) as {
      assets: Array<{ asset_ref: string; kind: string }>;
    };
    assert.ok(assetsJson.assets.some(a => a.kind === 'image'));
    const fwdAsset = assetsJson.assets.find(a => a.kind === 'forward');
    assert.ok(fwdAsset);
    const fwdRead = (await callMcpHttp(groupDecl.url, groupHeaders, 'tools/call', {
      name: 'read_chat_asset',
      arguments: { asset_ref: fwdAsset.asset_ref },
    }, server)).body.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(fwdRead.isError, false);
    assert.ok(fwdRead.content[0]!.text.includes('历史转发排查日志'));

    // 2. Private member chat uses get_friend_msg_history and stops when server repeats same page
    const privMemberScope = 'private:20001';
    const privMemberToken = server.registerSession(privMemberScope, {
      scopeId: privMemberScope,
      userId: 20001,
      privateSubType: 'friend',
    });
    const privMemberDecl = server.getMcpDeclaration(privMemberToken);
    const privMemberHeaders = Object.fromEntries(privMemberDecl.headers.map(h => [h.name, h.value]));

    const privRes = (await callMcpHttp(privMemberDecl.url, privMemberHeaders, 'tools/call', {
      name: 'search_chat_messages',
      arguments: { source: 'onebot', limit: 10 },
    }, server)).body.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(privRes.isError, false);
    const privJson = JSON.parse(privRes.content[0]!.text) as {
      source: string;
      count: number;
      pages: number;
      hasMore: boolean;
      messages: Array<{ msg_ref: string; user_ref: string; text: string }>;
    };
    assert.equal(privJson.source, 'onebot');
    assert.equal(privJson.count, 2);
    assert.equal(privJson.pages, 1, 'should stop cleanly when mock returns duplicate page on cursor');
    assert.equal(privJson.hasMore, false);
    assert.ok(friendCalls.length >= 1);
    assert.ok(privJson.messages.some(m => m.text.includes('昨晚私聊说过这个')));

    // 3. Stranger role is denied source="onebot"
    const strangerScope = 'private:99901';
    const strangerToken = server.registerSession(strangerScope, {
      scopeId: strangerScope,
      userId: 99901,
      privateSubType: 'friend',
    });
    const strangerDecl = server.getMcpDeclaration(strangerToken);
    const strangerHeaders = Object.fromEntries(strangerDecl.headers.map(h => [h.name, h.value]));
    const strangerRes = (await callMcpHttp(strangerDecl.url, strangerHeaders, 'tools/call', {
      name: 'search_chat_messages',
      arguments: { source: 'onebot' },
    }, server)).body.result as { isError?: boolean };
    assert.equal(strangerRes.isError, true);
  } finally {
    await server?.stop();
    await perm?.audit.flush();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('get_media_description detects both media types, shares one wait deadline and rechecks recall', async t => {
  const store = new ChatContextStore({ botId: 1 });
  const scopeId = '123';
  const id = '40001';
  const msg_ref = store.getMapper(scopeId).toMsgRef(id);
  const deadlines: AbortSignal[] = [];
  let pending = true;
  let recallDuringWait = false;
  let recalled = false;
  t.mock.method(store, 'isMessageRecalled', (scope: string, message: string) =>
    recalled && scope === scopeId && message === id);
  let granted = true;
  const server = new ChatMcpServer(store, {
    canAccessAudio: () => granted,
    getImageHooks: () => ({
      ingest() {}, forget() {},
      get: () => pending ? { status: 'pending' } : { status: 'ready', text: '图片描述' },
      async wait(_scope, _message, signal) {
        deadlines.push(signal!);
        if (recallDuringWait) recalled = true;
      },
    }),
    getAudioHooks: () => ({
      get: () => Array.from({ length: 17 }, (_, segmentIndex) => ({
        segmentIndex, status: pending ? 'pending' : 'ready', text: pending ? undefined : '语音' + segmentIndex,
      })),
      async wait(_scope, _message, signal) { deadlines.push(signal!); pending = false; },
      async download() { return undefined; },
    }),
    async sendSegments() { return { sent: false }; },
    async sendForwardBundle() { return { sent: false }; },
    async sendFile() { return { sent: false }; },
  });
  t.after(() => server.stop());
  await server.start();
  const token = server.registerSession(scopeId, { scopeId, userId: 2 });
  const declaration = server.getMcpDeclaration(token);
  const headers = Object.fromEntries(declaration.headers.map(header => [header.name, header.value]));
  const rpc = (method: string, params: Record<string, unknown>) => callMcpHttp(declaration.url, headers, method, params, server);
  const list = (await rpc('tools/list', {})).body.result as {
    tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>;
  };
  const descriptions = list.tools.filter(tool => tool.name === 'get_media_description');
  assert.equal(descriptions.length, 1);
  assert.deepEqual(Object.keys(descriptions[0]!.inputSchema.properties).sort(), ['msg_ref', 'offset', 'wait_ms']);
  assert.ok(!list.tools.some(t => ['get_chat_audio', 'get_chat_image_description'].includes(t.name)));
  const read = async (args: Record<string, unknown>, error = false) => {
    const result = (await rpc('tools/call', {
      name: 'get_media_description', arguments: { msg_ref, ...args },
    })).body.result as { isError: boolean; content: { text: string }[] };
    assert.equal(result.isError, error);
    return error ? result.content[0]!.text : JSON.parse(result.content[0]!.text);
  };
  const first = await read({ wait_ms: 300 });
  assert.equal(deadlines.length, 2);
  assert.strictEqual(deadlines[0], deadlines[1]);
  assert.equal(first.image.description, '图片描述');
  assert.equal(first.audio.length, 16);
  assert.equal(first.next_offset, 16);
  const last = await read({ offset: first.next_offset });
  assert.equal(last.audio[0].transcript, '语音16');
  assert.equal(last.next_offset, undefined);
  granted = false;
  await read({}, true);
  granted = true;
  pending = true;
  recallDuringWait = true;
  await read({ wait_ms: 300 }, true);
});

test('group pokes, QQ reactions and sticker delivery honor current roles, scope, cooldown and receipts', { timeout: 8000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-interact-'));
  const scopeId = '100000001';
  const config = new ConfigService({ baseDir: dir, env: {
    ONEBOT_URL: 'ws://127.0.0.1:1/', QQ_BOT_ID: '100000005', QQ_GROUP_IDS: scopeId, QQ_PRIVATE_ENABLED: '1',
  } });
  const onebot = new MockOneBot();
  const permission = new PermissionEngine(config, undefined, uid => uid === 20001);
  const awareness = new AwarenessEngine(config, onebot as unknown as OneBotClient);
  const prompts: string[] = [];
  const hints: string[] = [];
  const bridge = new AcpBridge(config, onebot as unknown as OneBotClient, {
    async createSession() { return { sessionId: 'poke-test' }; },
    async promptSession(_id, prompt, options) {
      prompts.push(prompt);
      hints.push(options?.turnInstructions ?? '');
      return { outputText: 'NO_REPLY', stopReason: 'end_turn', toolCalls: [] };
    },
    async cancelSession() {}, async closeSession() {}, async stop() {},
  }, awareness, permission, new SandboxManager(() => config.get().sandbox));
  const server = bridge.chatMcp;
  const actor = { scopeId, userId: 20001 };
  const refs = Array.from({ length: 5 }, (_, i) => ({ ref: 's_test' + i, label: '开心' + i }));
  const sent: string[] = [];
  const original = 'qq-native-face-id';
  bridge.setStickerHooks({
    slots: () => refs,
    async browse() { return { total: 5, items: refs, jpeg: Buffer.from('sheet') }; },
    nativeId: ref => ref === refs[0]!.ref ? original : undefined,
    sent: ref => { sent.push(ref); },
  });
  t.after(async () => {
    await bridge.stop();
    await permission.audit.flush();
    await rm(dir, { recursive: true, force: true });
  });
  bridge.start();
  await server.start();
  const token = server.registerSession(scopeId, actor);
  server.beginTurn(token, { actor });
  const rpc = async (name: string, args = {}, key = token) => {
    const decl = server.getMcpDeclaration(key);
    const headers = Object.fromEntries(decl.headers.map(h => [h.name, h.value]));
    const res = await callMcpHttp(decl.url, headers, 'tools/call', { name, arguments: args }, server);
    return res.body.result as { isError: boolean; content: { text: string; data: string }[] };
  };
  const mapper = bridge.contextStore.getMapper(scopeId);
  const msg_ref = mapper.toMsgRef('9003');
  const user_ref = mapper.toUserRef(20001);
  const poke: QQInbound = {
    ...parseMessageContent('', 100000005), text: '[戳了机器人]', kind: 'poke', groupId: scopeId, userId: 20001,
    botId: 100000005, ts: Date.now(), trust: 'NORMAL',
  };
  onebot.emit('inbound', poke);
  onebot.emit('inbound', poke);
  for (let i = 0; i < 50 && !prompts.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /戳了机器人/u);
  assert.equal(prompts[0]!.match(/s_test[0-4]/gu)?.length, 5);
  assert.ok(!hints[0]!.includes('开心0'), 'labels must not be promoted to trusted instructions');
  assert.match(hints[0]!, /poke_member.*\n.*react_to_message.*\n.*browse_stickers/u);
  assert.equal(onebot.sent.length, 0);

  assert.ok((await rpc('poke_member', { user_ref: '20001' })).isError);
  assert.equal((await rpc('poke_member', { user_ref })).isError, false);
  assert.ok((await rpc('poke_member', { user_ref })).isError);
  server.beginTurn(token, { actor });
  assert.match((await rpc('poke_member', { user_ref })).content[0]!.text, /冷却/u);
  assert.equal((await rpc('react_to_message', { msg_ref, name: 'doge' })).isError, false);
  const blessing = await rpc('list_qq_faces', { query: '祝' });
  assert.equal(JSON.parse(blessing.content[0]!.text).reaction_only[0].name, '祝');
  assert.equal(faceNameToId('祝'), undefined);
  assert.ok(hints[0]!.includes('谐音') && hints[0]!.includes('㊗️'));
  assert.ok((await rpc('react_to_message', { msg_ref, name: '不存在的表情' })).isError);
  assert.deepEqual(onebot.sent.map(s => s.action), [
    { action: 'send_poke', params: { group_id: Number(scopeId), user_id: 20001 } },
    { action: 'set_msg_emoji_like', params: { message_id: 9003, emoji_id: '179', set: true } },
  ]);
  const sheet = await rpc('browse_stickers', { page: 1 });
  assert.equal(sheet.isError, false);
  assert.equal(JSON.parse(sheet.content[0]!.text).items[0].sticker_ref, refs[0]!.ref);
  assert.equal(sheet.content[1]!.data, Buffer.from('sheet').toString('base64'));
  assert.match((await rpc('browse_stickers', { page: 0 })).content[0]!.text, /1～100000/u);
  const sticker = { sticker_ref: refs[0]!.ref };
  assert.ok(server.inspectTools(actor).chat.includes('send_sticker'));
  assert.ok(hints[0]!.includes('send_sticker'));
  const invalid = [
    { ...sticker, segments: [{ type: 'text', text: 'caption' }] }, { ...sticker, user_id: 3000 },
    { ...sticker, reply_to_msg_ref: msg_ref }, { sticker_ref: [refs[0]!.ref] }, { sticker_ref: 'unknown' },
  ];
  for (const args of invalid) assert.ok((await rpc('send_sticker', args)).isError);
  assert.ok((await rpc('send_message', { segments: [{ type: 'sticker', ...sticker }] })).isError);
  assert.ok((await rpc('send_message', { segments: [{ type: 'text', text: 'caption' }, { type: 'sticker', ...sticker }] })).isError);
  const deliveries = await Promise.all([rpc('send_sticker', sticker), rpc('send_sticker', sticker)]);
  assert.ok(deliveries.every(row => !row.isError));
  assert.deepEqual(deliveries[0], deliveries[1]);
  assert.ok(!JSON.stringify(deliveries).includes(original));
  assert.deepEqual(sent, [refs[0]!.ref]);
  assert.deepEqual(onebot.sent[2]?.action, {
    action: 'send_custom_face', params: { group_id: Number(scopeId), emoji_id: original },
  });

  const dm = 'private:20001';
  const priv = server.registerSession(dm, { scopeId: dm, userId: 20001, privateSubType: 'friend' });
  const shadow = server.registerVirtualSession({ scopeId, actor, mode: 'replay_readonly' });
  const scheduled = server.registerScheduledSession(actor, { ...actor, id: 's', title: '任务', mode: 'agent_turn', dueAt: null }, () => true);
  for (const id of [priv, shadow, scheduled]) {
    assert.ok((await rpc('poke_member', { user_ref }, id)).isError);
    assert.ok((await rpc('react_to_message', { msg_ref, name: 'doge' }, id)).isError);
    if (id !== priv) assert.ok((await rpc('send_sticker', sticker, id)).isError);
  }
  server.beginTurn(priv, { actor: { scopeId: dm, userId: 20001, privateSubType: 'friend' } });
  assert.equal(server.interactionContext(priv)?.slots, server.interactionContext(token)?.slots);
  assert.equal((await rpc('browse_stickers', {}, priv)).isError, false);
  assert.equal((await rpc('send_sticker', sticker, priv)).isError, false);
  assert.deepEqual(sent, [refs[0]!.ref, refs[0]!.ref]);
  assert.deepEqual(onebot.sent[3], { scopeId: dm, action: {
    action: 'send_custom_face', params: { user_id: 20001, emoji_id: original },
  } });
  await writeFile(config.configPath, '[groups.private.permissions.roles.member.tool_groups]\nstickers = false\n');
  assert.ok(config.reload().ok);
  assert.equal(server.interactionContext(priv)?.slots, undefined);
  assert.ok((await rpc('send_sticker', sticker, priv)).isError);
  assert.equal((await rpc('browse_stickers', {}, token)).isError, false);
  await writeFile(config.configPath, '[permissions.roles.member.tool_groups]\npoke = false\nreactions = false\nstickers = false\n');
  assert.ok(config.reload().ok);
  assert.deepEqual(server.interactionContext(token)?.hints, []);
  assert.equal(server.interactionContext(token)?.slots, undefined);
  assert.ok(!server.inspectTools(actor).chat.includes('browse_stickers'));
  assert.ok((await rpc('send_sticker', sticker)).isError);
  assert.ok((await rpc('browse_stickers')).isError);
  assert.ok((await rpc('poke_member', { user_ref })).isError);
  await writeFile(config.configPath, '[firewall]\nallowed_outbound_actions = ["send_group_msg"]\n');
  assert.ok(config.reload().ok);
  assert.ok(!server.inspectTools(actor).chat.includes('poke_member'));
  assert.ok(!server.inspectTools(actor).chat.includes('react_to_message'));
  assert.ok(!server.inspectTools(actor).chat.includes('send_sticker'));
  assert.ok((await rpc('send_sticker', sticker)).isError);
  await writeFile(config.configPath, '[firewall]\nallowed_outbound_actions = ["send_custom_face"]\n');
  assert.ok(config.reload().ok);
  assert.ok(!server.inspectTools(actor).chat.includes('send_sticker'));
  assert.ok((await rpc('send_sticker', sticker)).isError);
  await writeFile(config.configPath, '[firewall]\nallowed_outbound_actions = ["send_group_msg"]\n');
  assert.ok(config.reload().ok);
  assert.equal(onebot.sent.length, 4);
  const caption = { type: 'text', text: '一张普通图' };
  const data = Buffer.from('picture').toString('base64');
  const mixed = await rpc('send_message', { segments: [caption, { type: 'image', base64: data }] });
  assert.equal(mixed.isError, false);
  assert.deepEqual(onebot.sent[4]?.action, {
    action: 'send_group_msg', params: { group_id: Number(scopeId), message: [
      { type: 'text', data: { text: caption.text } }, { type: 'image', data: { file: 'base64://' + data } },
    ] },
  });
});
