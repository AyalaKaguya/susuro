import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { StdioAcpClient, type AcpObservedEvent } from '../acp/client.js';
import { ChatContextStore } from '../bridge/chat-context-store.js';
import { ChatMcpServer, type McpToolCallObservedEvent, type VirtualDeliveryRecord } from '../bridge/chat-mcp-server.js';
import { ConversationLoop } from '../bridge/conversation-loop.js';
import { ContextBuffer } from '../bridge/context-buffer.js';
import { AwarenessEngine } from '../infra/awareness/engine.js';
import { ConfigService } from '../infra/config/service.js';
import { PermissionEngine } from '../infra/permission/engine.js';
import { SandboxManager } from '../infra/sandbox/manager.js';
import type { OneBotClient } from '../onebot/client.js';
import type { AcpConfig, BridgeConfig } from '../config.js';

const MOCK_ACP_AGENT_SCRIPT = `
import { Readable, Writable } from 'node:stream';
import { agent, ndJsonStream, PROTOCOL_VERSION } from ${JSON.stringify(new URL('../../node_modules/@agentclientprotocol/sdk/dist/v1/unstable/acp.js', import.meta.url).href)};

let seq = 0;
const app = agent({ name: 'mock-agent' })
  .onRequest('initialize', async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: {
        list: {},
        fork: {},
        resume: {},
        close: {},
      },
    },
  }))
  .onRequest('session/new', async () => ({
    sessionId: 'sess-' + (++seq),
    modes: {
      currentModeId: 'agent',
      availableModes: [{ id: 'agent', name: 'Agent' }, { id: 'read-only', name: 'Read Only' }],
    },
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        currentValue: 'gpt-5',
        options: [{ value: 'gpt-5', name: 'GPT-5' }, { value: 'gpt-5-mini', name: 'GPT-5 Mini' }],
      },
      {
        id: 'reasoning_effort',
        name: 'Effort',
        type: 'select',
        currentValue: 'medium',
        options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
      },
    ],
  }))
  .onRequest('session/prompt', async ctx => {
    const { sessionId } = ctx.params;
    await ctx.client.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'thinking step...' },
      },
    });
    await ctx.client.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: 'Read workspace',
        kind: 'read',
        status: 'pending',
        rawInput: { path: 'inbox/a.txt' },
      },
    });
    await ctx.client.request('session/request_permission', {
      sessionId,
      toolCall: { toolCallId: 'tc-1', kind: 'read', title: 'Read workspace' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
    });
    await ctx.client.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-1',
        status: 'completed',
        rawOutput: { ok: true },
      },
    });
    await ctx.client.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'cursor_update',
        cursorId: 'cur-1',
        capabilities: { fork: {} },
        anchor: { type: 'user_message', messageId: 'm-1', position: 'after' },
      },
    });
    await ctx.client.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'final reply' },
      },
    });
    return { stopReason: 'end_turn' };
  })
  .onRequest('session/list', async () => ({
    sessions: [{ sessionId: 'sess-1', cwd: process.cwd(), title: 'Mock Chat' }],
  }))
  .onRequest('session/load', async ctx => {
    const { sessionId } = ctx.params;
    await ctx.client.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'replayed user msg' },
      },
    });
    await ctx.client.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'replayed assistant msg' },
      },
    });
    return {
      modes: { currentModeId: 'agent', availableModes: [{ id: 'agent', name: 'Agent' }] },
      configOptions: [{ id: 'model', name: 'Model', type: 'select', currentValue: 'gpt-5', options: [{ value: 'gpt-5', name: 'GPT-5' }] }],
    };
  })
  .onRequest('session/fork', async ctx => ({
    sessionId: 'sess-fork-' + (++seq) + (ctx.params.cursorId ? '-' + ctx.params.cursorId : ''),
    modes: { currentModeId: 'agent', availableModes: [{ id: 'agent', name: 'Agent' }] },
    configOptions: [
      { id: 'model', name: 'Model', type: 'select', currentValue: 'gpt-5', options: [{ value: 'gpt-5', name: 'GPT-5' }, { value: 'gpt-5-mini', name: 'GPT-5 Mini' }] },
    ],
  }))
  .onRequest('session/set_config_option', async ctx => ({
    configOptions: [
      { id: 'model', name: 'Model', type: 'select', currentValue: ctx.params.configId === 'model' ? ctx.params.value : 'gpt-5', options: [{ value: 'gpt-5', name: 'GPT-5' }, { value: 'gpt-5-mini', name: 'GPT-5 Mini' }] },
    ],
  }))
  .onRequest('session/set_mode', async () => ({}))
  .onRequest('session/close', async () => ({}));

const stream = ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);
app.connect(stream);
`;

async function callMcp(
  server: ChatMcpServer,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ result?: Record<string, unknown>; error?: Record<string, unknown> }> {
  const decl = server.getMcpDeclaration(token);
  const headers = Object.fromEntries(decl.headers.map(h => [h.name, h.value]));
  const res = await server.handleRpcEnvelope({
    method: 'POST',
    url: '/mcp',
    authorization: headers.Authorization,
    sessionToken: headers['X-Susuro-Session'],
    rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return (res.body ?? {}) as { result?: Record<string, unknown>; error?: Record<string, unknown> };
}

test('StdioAcpClient streams live ACP events, suppresses loadSession replay leaks, and supports fork/list', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-acp-native-'));
  const scriptPath = path.join(tmpDir, 'mock-agent.mjs');
  await writeFile(scriptPath, MOCK_ACP_AGENT_SCRIPT, 'utf8');

  const config: AcpConfig = {
    preset: 'custom',
    command: process.execPath,
    args: [scriptPath],
    cwd: tmpDir,
    codexSourceHome: tmpDir,
    codexIsolatedHome: tmpDir,
    reasoningEffort: 'medium',
    inheritCodex: false,
    sandboxMode: 'read-only',
    initialMode: 'read-only',
    allowedTools: ['read'],
    allowedMcpServers: ['*'],
    requestTimeoutMs: 15_000,
  };
  const client = new StdioAcpClient(config);
  const observed: AcpObservedEvent[] = [];
  const detach = client.addObserver(ev => observed.push(ev));

  try {
    const created = await client.createSession({ scopeId: '10001', cwd: tmpDir });
    assert.equal(created.sessionId, 'sess-1');
    const caps = client.getCapabilities();
    assert.equal(caps.loadSession, true);
    assert.equal(caps.listSessions, true);
    assert.equal(caps.forkSession, true);

    const promptRes = await client.promptSession('sess-1', 'hello');
    assert.equal(promptRes.outputText, 'final reply');
    assert.equal(promptRes.toolCalls.length, 1);
    assert.equal(promptRes.toolCalls[0]?.status, 'completed');
    assert.deepEqual(promptRes.toolCalls[0]?.rawOutput, { ok: true });

    assert.ok(observed.some(e => e.kind === 'prompt_started'));
    assert.ok(observed.some(e => e.kind === 'prompt_finished'));
    assert.ok(observed.some(e => e.kind === 'permission_decision' && e.allowed));
    assert.ok(observed.some(e => e.kind === 'session_update' && e.notification.update.sessionUpdate === 'agent_thought_chunk'));

    const beforeReplayCount = observed.length;
    const loaded = await client.loadSession({ sessionId: 'sess-1', cwd: tmpDir, scopeId: '10001' });
    assert.equal(loaded.notifications.length, 2);
    // loadSession replay notifications MUST NOT leak into live observers
    assert.equal(observed.length, beforeReplayCount);

    const listed = await client.listSessions();
    assert.equal(listed.sessions.length, 1);

    const forked = await client.forkSession({
      sessionId: 'sess-1',
      cwd: tmpDir,
      cursorId: 'cur-1',
      scopeId: '10001',
      model: 'gpt-5-mini',
    });
    assert.ok(forked.sessionId.startsWith('sess-fork-'));
    assert.ok(forked.sessionId.endsWith('-cur-1'));
    assert.equal(forked.configOptions.find(o => o.id === 'model')?.currentValue, 'gpt-5-mini');
  } finally {
    detach();
    await client.stop();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('ChatMcpServer virtual & replay_readonly modes isolate outbound & side-effect tools', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-virtual-mcp-'));
  let realSends = 0;
  let realModeUpdates = 0;
  let server: ChatMcpServer | undefined;

  try {
    const cfgSvc = new ConfigService({
      baseDir: tmpDir,
      configPath: path.join(tmpDir, 'missing.toml'),
      env: { ONEBOT_URL: 'ws://127.0.0.1:3001/', QQ_BOT_ID: '100000005', QQ_GROUP_IDS: '100000001' },
    });
    const perm = new PermissionEngine(cfgSvc);
    const sandbox = new SandboxManager(() => cfgSvc.get().sandbox, perm.audit);
    const onebot = { async query() { return undefined; } } as unknown as OneBotClient;
    const awareness = new AwarenessEngine(cfgSvc, onebot);
    const contextStore = new ChatContextStore({
      botId: 100000005,
      awareness,
      onebot,
      sandbox,
      getManagedGroupIds: () => [100000001],
    });
    const deliveries: VirtualDeliveryRecord[] = [];
    const toolEvents: McpToolCallObservedEvent[] = [];

    server = new ChatMcpServer(contextStore, {
      resolvePermissions: (_scopeId, actor) => (actor ? perm.resolvePermissions(actor) : undefined),
      sendSegments: async () => { realSends += 1; return { sent: true, messageId: 'm-real' }; },
      sendForwardBundle: async () => { realSends += 1; return { sent: true }; },
      sendFile: async () => { realSends += 1; return { sent: true }; },
      sendVoice: async () => { realSends += 1; return { sent: true }; },
      manageGroupMode: async () => { realModeUpdates += 1; return { updated: true }; },
      recallBotMessage: async () => { realSends += 1; return { recalled: true }; },
    });
    server.setToolCallObserver(ev => toolEvents.push(ev));
    await server.start();

    const token = server.registerVirtualSession({
      scopeId: '100000001',
      actor: { scopeId: '100000001', userId: 0, syntheticRole: 'admin', displayName: 'Console' },
      mode: 'replay_readonly',
      allowWorkspaceWrite: false,
      onVirtualDelivery: d => deliveries.push(d),
    });
    server.bindAcpSessionId(token, 'acp-virt-1');

    const msgRes = await callMcp(server, token, 'tools/call', {
      name: 'send_message',
      arguments: { segments: [{ type: 'text', text: 'hello virtual' }] },
    });
    assert.equal(msgRes.result?.isError, false);
    const parsedMsg = JSON.parse(String(((msgRes.result?.content as Array<{ text: string }>)[0])?.text));
    assert.equal(parsedMsg.virtual, true);
    assert.equal(realSends, 0);

    await callMcp(server, token, 'tools/call', {
      name: 'send_voice_reply',
      arguments: { text: '短语音测试' },
    });
    await callMcp(server, token, 'tools/call', {
      name: 'manage_group_mode',
      arguments: { read_only: true },
    });
    await callMcp(server, token, 'tools/call', {
      name: 'write_workspace_file',
      arguments: { path: 'outbox/test.txt', content: 'nope' },
    });

    assert.equal(realSends, 0);
    assert.equal(realModeUpdates, 0);
    assert.equal(deliveries.length, 4);
    assert.equal(deliveries[0]?.kind, 'message');
    assert.equal(deliveries[1]?.kind, 'voice');
    assert.equal(deliveries[2]?.kind, 'blocked_side_effect');
    assert.equal(deliveries[3]?.kind, 'blocked_side_effect');
    assert.equal(toolEvents.length, 4);
    assert.equal(toolEvents[0]?.acpSessionId, 'acp-virt-1');
  } finally {
    await server?.stop();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('ContextBuffer.getSnapshot and ConversationLoop inspection + cancel/reset work cleanly', async () => {
  const bridgeCfg: BridgeConfig = {
    systemPrompt: 'sys',
    contextMaxMessages: 20,
    contextMaxChars: 8000,
    contextWindowMs: 3600_000,
    privateContextMaxMessages: 20,
    privateContextMinMessages: 4,
    privateContextMaxChars: 8000,
    privateContextWindowMs: 3600_000,
    sessionIdleMs: 600_000,
    privateSessionIdleMs: 600_000,
    sessionMaxTurns: 20,
    asyncThresholdMs: 5000,
    asyncMode: 'tool',
    asyncMaxMs: 30_000,
    asyncNoticeEnabled: false,
    replyMaxChars: 500,
    privateHighPrivOnly: false,
    groupReplyToBotTriggers: true,
  };

  let cancelledId: string | undefined;
  let closedId: string | undefined;
  let trackedKind: string | undefined;
  const mockAcp = {
    async createSession() { return { sessionId: 'loop-sess-1' }; },
    hasSession(sid: string) { return sid === 'loop-sess-1' && !closedId; },
    async promptSession() { return { outputText: 'ok', stopReason: 'end_turn' as const, toolCalls: [] }; },
    async cancelSession(sid: string) { cancelledId = sid; },
    async closeSession(sid: string) { closedId = sid; },
    async stop() {},
  };

  const loop = new ConversationLoop(
    '100000001',
    100000005,
    mockAcp,
    bridgeCfg,
    async () => 'sent-1',
    {
      onSessionTracked: info => { trackedKind = info.kind; },
    },
  );

  loop.enqueueInbound({
    kind: 'message',
    groupId: '100000001',
    userId: 20001,
    botId: 100000005,
    messageId: 'm1',
    ts: Date.now(),
    segments: [{ type: 'text', data: { text: 'ping' } }],
    text: 'ping',
    directText: 'ping',
    isAtBot: true,
    mentionedUserIds: [100000005],
    hasForward: false,
    imageCount: 0,
    faceIds: [],
    images: [],
    audios: [],
    files: [],
    forwards: [],
    trust: 'NORMAL',
  });
  await loop.drain();

  assert.equal(trackedKind, 'primary');
  const snap = loop.getInspectionSnapshot();
  assert.equal(snap.primarySession?.sessionId, 'loop-sess-1');
  assert.equal(snap.contextMessages.length, 2);
  assert.equal(snap.contextMessages[0]?.role, 'user');
  assert.equal(snap.contextMessages[1]?.role, 'assistant');
  assert.equal(snap.primaryDeliveredSeq >= 1, true);

  const resetOk = await loop.resetPrimarySession();
  assert.equal(resetOk, true);
  assert.equal(closedId, 'loop-sess-1');
  assert.equal(cancelledId, undefined);
  assert.equal(loop.getInspectionSnapshot().primarySession, undefined);

  const buf = new ContextBuffer('100000001', 100000005, bridgeCfg);
  buf.appendAssistant('hi', 'm2');
  assert.equal(buf.getSnapshot().messages.length, 1);
});
