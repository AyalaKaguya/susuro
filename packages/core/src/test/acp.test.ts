import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { StdioAcpClient, type AcpDriver, type AcpSessionCreateOptions } from '../acp/client.js';
import { ChatContextStore } from '../bridge/chat-context-store.js';
import { ConversationLoop } from '../bridge/conversation-loop.js';
import { readAppConfig, type AcpConfig } from '../config.js';
import type { QQInbound } from '../onebot/protocol.js';

const testEnv = { ONEBOT_URL: 'ws://127.0.0.1:3001', QQ_BOT_ID: '1', QQ_GROUP_IDS: '42' };

const fakeAgent = String.raw`
import { createInterface } from 'node:readline';
const lines = createInterface({ input: process.stdin });
const sessions = new Map();
const held = new Map();
let nextId = 0;
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
const selectors = state => [
  { id: 'model', name: 'Model', type: 'select', currentValue: state.model,
    options: ['default', 'group-a', 'group-b'].map(value => ({ value, name: value })) },
  { id: 'reasoning_effort', name: 'Effort', type: 'select', currentValue: state.effort,
    options: (state.model === 'group-a' ? ['low', 'high'] : ['medium', 'high']).map(value => ({ value, name: value })) },
];
lines.on('line', line => {
  const { method, params, id } = JSON.parse(line);
  const respond = result => send({ id, result });
  switch (method) {
    case 'initialize':
      respond({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } });
      break;
    case 'session/new': {
      const sessionId = process.pid + ':' + ++nextId;
      const state = { model: 'default', effort: 'medium' };
      sessions.set(sessionId, state);
      respond({ sessionId, configOptions: selectors(state) });
      break;
    }
    case 'session/set_config_option': {
      const { sessionId, configId, value } = params;
      const state = sessions.get(sessionId);
      if (!selectors(state).find(option => option.id === configId)?.options.some(option => option.value === value)) {
        send({ id, error: { code: -32602, message: 'synthetic secret diagnostic' } });
        break;
      }
      if (configId === 'model') {
        state.model = value;
        if (value === 'group-a') state.effort = 'low';
      } else {
        state.effort = value;
      }
      respond({ configOptions: selectors(state) });
      break;
    }
    case 'session/prompt': {
      const state = sessions.get(params.sessionId);
      const compact = params.prompt[0].text.match(/^compact (\S+) (\w+)$/);
      if (compact) {
        send({ method: 'session/update', params: { sessionId: params.sessionId, update: {
          sessionUpdate: 'compaction_update', compactionId: compact[1], status: compact[2],
        } } });
      }
      if (params.prompt[0].text.includes('[工作区图片已生成] auto-compact.png')) {
        send({ method: 'session/update', params: { sessionId: params.sessionId, update: {
          sessionUpdate: 'compaction_update', compactionId: 'auto', status: 'completed',
        } } });
      }
      if (params.prompt[0].text === 'hold') {
        held.set(params.sessionId, id);
        break;
      }
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text',
          text: process.argv.includes('--echo') ? params.prompt[0].text : state.model + ':' + state.effort },
      } } });
      respond({ stopReason: 'end_turn' });
      break;
    }
    case 'session/cancel': {
      const promptId = held.get(params.sessionId);
      if (promptId !== undefined) send({ id: promptId, result: { stopReason: 'cancelled' } });
      break;
    }
    case 'session/close':
      sessions.delete(params.sessionId);
      respond({});
      break;
  }
});
`;

test('legacy custom ACP sends fixed text only once and keeps it outside the observed user prompt', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-acp-text-'));
  const filename = path.join(dir, 'agent.mjs');
  await writeFile(filename, fakeAgent);
  const base = readAppConfig(testEnv, path.join(dir, 'missing.toml')).acp;
  const client = new StdioAcpClient({ ...base, preset: 'custom', command: process.execPath, cwd: dir, args: [filename, '--echo'] });
  const observed: string[] = [];
  client.addObserver(event => { if (event.kind === 'prompt_started') observed.push(event.text); });
  try {
    const { sessionId } = await client.createSession({ scopeId: '42', systemPrompt: '固定配置' });
    const first = await client.promptSession(sessionId, '提问', { turnInstructions: '普通' });
    const second = await client.promptSession(sessionId, '追问', { turnInstructions: '管理员' });
    assert.equal(first.outputText, '固定配置\n\n普通\n\n提问');
    assert.equal(second.outputText, '管理员\n\n追问');
    assert.deepEqual(observed, ['提问', '追问']);
    assert.equal(await client.refreshSessionTools(sessionId, []), false);
  } finally {
    await client.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('generated image review is prompted only on the first preview in each ACP context', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-image-review-'));
  const filename = path.join(dir, 'agent.mjs');
  await writeFile(filename, fakeAgent);
  const cfg = readAppConfig(testEnv, path.join(dir, 'missing.toml'));
  const client = new StdioAcpClient({ ...cfg.acp, preset: 'custom', command: process.execPath, cwd: dir, args: [filename] });
  const store = new ChatContextStore({ botId: 1 });
  t.mock.method(store, 'readWorkspaceRasterImage', async (_scope: string, file: string) => {
    if (file === 'missing.png') throw new Error('Missing preview');
    return { bytes: Buffer.from('preview'), mimeType: 'image/png' };
  });
  const loop = new ConversationLoop('42', 1, client, cfg.bridge, async () => undefined, {
    contextStore: store,
    imageGeneration: { enabled: () => true, generate: async () => 'unused.png' },
  });
  t.after(async () => {
    await loop.stop();
    await client.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const prompts = t.mock.method(client, 'promptSession');
  const preview = async (file: string, userId = 2) => {
    const taskId = 'T' + prompts.mock.callCount();
    await loop['handleAsyncCompleted']({
      kind: 'async_completed', taskId, actor: { scopeId: '42', userId },
      triggerInbound: {
        kind: 'message', groupId: '42', userId, botId: 1, messageId: taskId, ts: Date.now(),
        text: '画图', directText: '画图', segments: [], mentionedUserIds: [], isAtBot: true,
        hasForward: false, imageCount: 0, faceIds: [], trust: 'NORMAL',
      },
      ranOnPrimary: false, detachTurnSeq: 0, sentViaMcp: 0, allowSilentSkip: false, toolCalls: [],
      imageGeneration: { outcome: { status: 'ready', path: file }, round: 1, contextSeq: 0 },
    });
    const [, prompt, options] = prompts.mock.calls.at(-1)!.arguments;
    assert.ok(prompt.includes(file === 'missing.png' ? '工作区图片无法预览' : file));
    assert.doesNotMatch(prompt, /旭日旗/u);
    return options?.turnInstructions?.includes('旭日旗');
  };

  assert.equal(await preview('missing.png'), false);
  assert.equal(await preview('first.png'), true);
  const sessionId = loop.getInspectionSnapshot().primarySession!.sessionId;
  assert.equal(await preview('another-request.png', 3), false);
  const other = await client.createSession({ scopeId: '43' });
  await client.promptSession(other.sessionId, 'compact other completed');
  await client.promptSession(sessionId, 'compact a failed');
  await client.promptSession(sessionId, 'compact b cancelled');
  await client.promptSession(sessionId, 'compact c in_progress');
  assert.equal(await preview('before.png'), false);
  await client.promptSession(sessionId, 'compact c completed');
  assert.equal(await preview('after.png'), true);
  await client.promptSession(sessionId, 'compact c completed');
  assert.equal(await preview('duplicate.png'), false);
  await loop.resetPrimarySession();
  assert.equal(client.getSessionCompactionCount(sessionId), 0);
  assert.equal(await preview('auto-compact.png'), true);
  const newSessionId = loop.getInspectionSnapshot().primarySession!.sessionId;
  assert.notEqual(newSessionId, sessionId);
  assert.equal(client.getSessionCompactionCount(newSessionId), 1);
  assert.equal(await preview('next.png'), false);
});

test('ACP isolates per-session model and effort and defers Provider restart until the active turn settles', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-acp-'));
  const filename = path.join(dir, 'agent.mjs');
  await writeFile(filename, fakeAgent);
  const base = readAppConfig(testEnv, path.join(dir, 'missing.toml')).acp;
  const cfg: AcpConfig = { ...base, preset: 'custom', command: process.execPath, cwd: dir, args: [filename] };
  const client = new StdioAcpClient(cfg);
  try {
    assert.equal(client.getRuntimeStatus().state, 'idle');
    await client.requestReload();
    assert.equal(client.getRuntimeStatus().state, 'ready');

    const first = await client.createSession({ scopeId: '42', model: 'group-a', reasoningEffort: 'high' });
    const second = await client.createSession({ scopeId: '43', model: 'group-b' });
    assert.equal(first.sessionId.split(':')[0], second.sessionId.split(':')[0]);
    assert.equal((await client.promptSession(first.sessionId, 'check')).outputText, 'group-a:high');
    assert.equal((await client.promptSession(second.sessionId, 'check')).outputText, 'group-b:medium');
    await assert.rejects(
      client.createSession({ scopeId: '42', model: 'group-a', reasoningEffort: 'medium' }),
      { message: 'Group reasoning effort is unavailable for the selected model.' },
    );

    const heldTurn = client.promptSession(first.sessionId, 'hold');
    assert.equal(client.getRuntimeStatus().activeTurns, 1);
    const provider = { name: 'Custom', base_url: 'https://example.invalid/v1', wire_api: 'responses' as const };
    client.reconfigure({ ...cfg, modelProvider: 'example', modelProviders: { example: provider } });
    assert.equal(client.getRuntimeStatus().pendingRestart, true);
    assert.equal(client.hasSession(first.sessionId), true);
    const nextSession = client.createSession();
    await client.cancelSession(first.sessionId);
    assert.equal((await heldTurn).stopReason, 'cancelled');
    const next = await nextSession;
    assert.notEqual(first.sessionId.split(':')[0], next.sessionId.split(':')[0]);
    assert.equal(client.hasSession(first.sessionId), false);
    assert.equal(client.getRuntimeStatus().pendingRestart, false);

    client.reconfigure({
      ...cfg, modelProvider: 'example',
      modelProviders: { example: { wire_api: 'responses', base_url: provider.base_url, name: provider.name } },
    });
    assert.equal(client.getRuntimeStatus().pendingRestart, false);
    assert.equal(client.hasSession(next.sessionId), true);
  } finally {
    await client.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('ConversationLoop creates a new session after a group override change or ACP recycle', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-acp-group-'));
  const cfg = readAppConfig(testEnv, path.join(dir, 'missing.toml'));
  let overrides: Partial<Pick<AcpConfig, 'model' | 'reasoningEffort'>> = { model: 'group-a', reasoningEffort: 'high' };
  let systemPrompt = '初始会话设定';
  const created: AcpSessionCreateOptions[] = [];
  const closed: string[] = [];
  const live = new Set<string>();
  const acp: AcpDriver = {
    hasSession: id => live.has(id),
    async createSession(options) {
      created.push(options ?? {});
      const sessionId = String(created.length);
      live.add(sessionId);
      return { sessionId };
    },
    async promptSession() { return { outputText: '', stopReason: 'end_turn', toolCalls: [] }; },
    async cancelSession() {},
    async closeSession(id) { closed.push(id); live.delete(id); },
    async stop() {},
  };
  const loop = new ConversationLoop('42', 1, acp, cfg.bridge, async () => undefined, {
    getSessionModelOverrides: () => overrides,
    getSystemPrompt: () => systemPrompt,
  });
  const inbound: QQInbound = {
    kind: 'message', groupId: '42', userId: 2, botId: 1, segments: [], text: 'ping', directText: 'ping',
    mentionedUserIds: [], isAtBot: false, hasForward: false, imageCount: 0, faceIds: [], ts: 1, trust: 'NORMAL',
  };
  try {
    loop.enqueueInbound(inbound);
    await loop.drain();
    loop.enqueueInbound(inbound);
    await loop.drain();
    assert.equal(created.length, 1);
    assert.equal(created[0]?.model, 'group-a');
    assert.equal(created[0]?.reasoningEffort, 'high');

    overrides = { model: 'group-b', reasoningEffort: 'inherit' };
    loop.enqueueInbound(inbound);
    await loop.drain();
    assert.deepEqual(closed, ['1']);
    assert.equal(created[1]?.model, 'group-b');
    assert.equal(created[1]?.reasoningEffort, undefined);

    live.clear();
    loop.enqueueInbound(inbound);
    await loop.drain();
    assert.deepEqual(closed, ['1', '2']);
    assert.equal(created[2]?.model, 'group-b');
    assert.match(created[2]?.systemPrompt ?? '', /初始会话设定/u);

    systemPrompt = '热更新的会话设定';
    loop.enqueueInbound(inbound);
    await loop.drain();
    assert.deepEqual(closed, ['1', '2', '3']);
    assert.match(created[3]?.systemPrompt ?? '', /热更新的会话设定/u);
    assert.doesNotMatch(created[3]?.systemPrompt ?? '', /初始会话设定/u);
  } finally {
    await loop.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
