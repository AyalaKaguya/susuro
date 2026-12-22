import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { StdioAcpClient, type AcpObservedEvent, type AcpPermissionEvaluator } from '../acp/client.js';
import { evaluatePermission } from '../acp/policy.js';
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
let loadSeq = 0;
const inFlightLoads = new Set();
const modelOption = value => ({
  id: 'model', name: 'Model', type: 'select', currentValue: value,
  options: [{ value: 'gpt-5', name: 'GPT-5' }, { value: 'gpt-5-mini', name: 'GPT-5 Mini' }],
});
const modes = { currentModeId: 'agent', availableModes: [{ id: 'agent', name: 'Agent' }] };
const permissionOptions = [
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
];

async function checkSandbox(ctx) {
  const { sessionId } = ctx.params;
  const decisions = {};
  for (const toolCall of [
    { toolCallId: 'read', kind: 'read', title: 'Read workspace' },
    { toolCallId: 'search', kind: 'search', title: 'Search workspace' },
    { toolCallId: 'think', kind: 'think', title: 'Think' },
    { toolCallId: 'role-denied', kind: 'search', title: 'Restricted search' },
    { toolCallId: 'shell', kind: 'execute', title: 'Read file using shell' },
    { toolCallId: 'terminal', name: 'terminal', title: 'Read file through terminal' },
    { toolCallId: 'edit', kind: 'edit', title: 'Edit file' },
    {
      toolCallId: 'external-mcp', kind: 'execute', title: 'MCP search',
      rawInput: { server: 'mock_external', tool: 'search' },
    },
    { toolCallId: 'external-label', kind: 'search', title: 'mcp.mock_external.search' },
    { toolCallId: 'chat-mcp', kind: 'execute', title: 'mcp.susuro_chat.get_chat_group_info' },
  ]) {
    await ctx.client.notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'tool_call', status: 'pending', ...toolCall },
    });
    const response = await ctx.client.request('session/request_permission', {
      sessionId, toolCall: { toolCallId: toolCall.toolCallId }, options: permissionOptions,
    });
    decisions[toolCall.toolCallId] = response.outcome.optionId;
  }
  const write = await ctx.client.request('fs/write_text_file', {
    sessionId, path: 'fixture.txt', content: 'fixture content',
  }).then(() => 'allowed', error => error.message);
  const terminal = await ctx.client.request('terminal/create', {
    sessionId, command: 'mock-command',
  }).then(() => 'allowed', error => error.message);
  await ctx.client.notify('session/update', {
    sessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ decisions, write, terminal }) } },
  });
  return { stopReason: 'end_turn' };
}

const app = agent({ name: 'mock-agent' })
  .onRequest('initialize', async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: {
        list: {},
        fork: {},
        ...(process.argv[2] === 'load-only' ? {} : { resume: {} }),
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
    if (ctx.params.prompt.some(block => block.type === 'text' && block.text === 'check sandbox')) {
      return await checkSandbox(ctx);
    }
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
      options: permissionOptions,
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
    if (inFlightLoads.has(sessionId)) throw new Error('Overlapping load');
    inFlightLoads.add(sessionId);
    const loadNumber = ++loadSeq;
    try {
      await ctx.client.notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'replayed user msg ' + loadNumber },
        },
      });
      await ctx.client.notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'replayed assistant msg ' + loadNumber },
        },
      });
      if (sessionId.startsWith('replay-')) {
        await ctx.client.notify('session/update', {
          sessionId,
          update: { sessionUpdate: 'config_option_update', configOptions: [modelOption('gpt-5-mini')] },
        });
        await ctx.client.notify('session/update', {
          sessionId,
          update: { sessionUpdate: 'current_mode_update', currentModeId: 'read-only' },
        });
      }
      if (sessionId === 'replay-fails') throw new Error('Mock load failed');
      return { modes, configOptions: [modelOption('gpt-5')] };
    } finally {
      inFlightLoads.delete(sessionId);
    }
  })
  .onRequest('session/resume', async () => ({ modes, configOptions: [modelOption('gpt-5')] }))
  .onRequest('session/fork', async ctx => ({
    sessionId: 'sess-fork-' + (++seq) + (ctx.params.cursorId ? '-' + ctx.params.cursorId : ''),
    modes: { currentModeId: 'agent', availableModes: [{ id: 'agent', name: 'Agent' }] },
    configOptions: [
      { id: 'model', name: 'Model', type: 'select', currentValue: 'gpt-5', options: [{ value: 'gpt-5', name: 'GPT-5' }, { value: 'gpt-5-mini', name: 'GPT-5 Mini' }] },
    ],
  }))
  .onRequest('session/set_config_option', async ctx => {
    const { sessionId, configId, value } = ctx.params;
    const configOptions = [modelOption(configId === 'model' ? value : 'gpt-5')];
    await ctx.client.notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'config_option_update', configOptions },
    });
    return { configOptions };
  })
  .onRequest('session/set_mode', async ctx => {
    const { sessionId, modeId } = ctx.params;
    await ctx.client.notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'current_mode_update', currentModeId: modeId },
    });
    return {};
  })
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

async function startMockClient(t: TestContext, options?: {
  readonly permissionEvaluator?: AcpPermissionEvaluator;
  readonly loadOnly?: boolean;
}) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-acp-native-'));
  const scriptPath = path.join(tmpDir, 'mock-agent.mjs');
  const config: AcpConfig = {
    preset: 'custom',
    command: process.execPath,
    args: options?.loadOnly ? [scriptPath, 'load-only'] : [scriptPath],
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
  const client = new StdioAcpClient(config, options?.permissionEvaluator);
  const observed: AcpObservedEvent[] = [];
  const detach = client.addObserver(ev => observed.push(ev));
  t.after(async () => {
    detach();
    await client.stop();
    await rm(tmpDir, { recursive: true, force: true });
  });
  await writeFile(scriptPath, MOCK_ACP_AGENT_SCRIPT, 'utf8');
  return { client, cwd: tmpDir, observed };
}

const TEST_SCOPE = 'console:test-scope';
const TEST_ADMIN = { scopeId: TEST_SCOPE, userId: 0, syntheticRole: 'admin' as const };

const adminToolPolicy: AcpPermissionEvaluator = ({ actor }, request) => evaluatePermission(
  request,
  actor?.syntheticRole === 'admin' && request.toolCall.title !== 'Restricted search' ? ['*'] : [],
);

test('StdioAcpClient streams live ACP events, suppresses loadSession replay leaks, and supports fork/list', async t => {
  const { client, cwd, observed } = await startMockClient(t);
  const created = await client.createSession({ scopeId: TEST_SCOPE, cwd });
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
  const loaded = await client.loadSession({ sessionId: 'sess-1', cwd, scopeId: TEST_SCOPE });
  assert.equal(loaded.notifications.length, 2);
  // loadSession replay notifications MUST NOT leak into live observers
  assert.equal(observed.length, beforeReplayCount);

  const listed = await client.listSessions();
  assert.equal(listed.sessions.length, 1);

  const forked = await client.forkSession({
    sessionId: 'sess-1',
    cwd,
    cursorId: 'cur-1',
    scopeId: TEST_SCOPE,
    model: 'gpt-5-mini',
  });
  assert.ok(forked.sessionId.startsWith('sess-fork-'));
  assert.ok(forked.sessionId.endsWith('-cur-1'));
  assert.equal(forked.configOptions.find(o => o.id === 'model')?.currentValue, 'gpt-5-mini');
});

async function assertReadOnlySandbox(client: StdioAcpClient, sessionId: string): Promise<void> {
  const result = await client.promptSession(sessionId, 'check sandbox');
  const { decisions, write, terminal } = JSON.parse(result.outputText);
  assert.deepEqual(decisions, {
    read: 'allow',
    search: 'allow',
    think: 'allow',
    'role-denied': 'deny',
    shell: 'deny',
    terminal: 'deny',
    edit: 'deny',
    'external-mcp': 'deny',
    'external-label': 'deny',
    'chat-mcp': 'allow',
  });
  assert.match(write, /file writes are denied in a read-only sandbox/i);
  assert.match(terminal, /terminal creation is denied in a read-only sandbox/i);
}

test('StdioAcpClient intersects admin permissions with read-only restrictions for new, loaded, forked, and resumed sessions', async t => {
  const { client, cwd } = await startMockClient(t, { permissionEvaluator: adminToolPolicy });
  const scoped = { cwd, scopeId: TEST_SCOPE };
  const direct = await client.createSession(scoped);
  client.setSessionActor(direct.sessionId, TEST_ADMIN);
  const unrestricted = JSON.parse((await client.promptSession(direct.sessionId, 'check sandbox')).outputText);
  assert.equal(unrestricted.decisions.shell, 'allow');
  assert.equal(unrestricted.decisions.edit, 'allow');
  assert.equal(unrestricted.decisions['external-mcp'], 'allow');
  assert.match(unrestricted.write, /method not found/i);
  assert.match(unrestricted.terminal, /method not found/i);

  const sandbox = { ...scoped, readOnlySandbox: true };
  const created = await client.createSession(sandbox);
  client.setSessionActor(created.sessionId, TEST_ADMIN);
  await assertReadOnlySandbox(client, created.sessionId);
  await client.loadSession({ ...scoped, sessionId: created.sessionId });
  await assertReadOnlySandbox(client, created.sessionId);

  const forked = await client.forkSession({ ...sandbox, sessionId: direct.sessionId });
  client.setSessionActor(forked.sessionId, TEST_ADMIN);
  await assertReadOnlySandbox(client, forked.sessionId);

  await client.loadSession({ ...sandbox, sessionId: 'loaded-sandbox' });
  client.setSessionActor('loaded-sandbox', TEST_ADMIN);
  await assertReadOnlySandbox(client, 'loaded-sandbox');

  await client.resumeSession({ ...sandbox, sessionId: 'resumed-sandbox' });
  client.setSessionActor('resumed-sandbox', TEST_ADMIN);
  await assertReadOnlySandbox(client, 'resumed-sandbox');
});

test('StdioAcpClient serializes replay and resume through session/load and preserves the resumed sandbox', async t => {
  const { client, cwd, observed } = await startMockClient(t, { permissionEvaluator: adminToolPolicy, loadOnly: true });
  const options = { sessionId: 'replay-shared', cwd, scopeId: TEST_SCOPE, readOnlySandbox: true };
  const replay = client.loadSession({ ...options, closeAfterReplay: true });
  const resume = client.resumeSession(options);
  const [history, resumed] = await Promise.all([replay, resume]);
  assert.equal(history.notifications.length, 4);
  assert.equal(history.notifications[0]?.update.sessionUpdate, 'user_message_chunk');
  assert.equal(resumed.sessionId, options.sessionId);
  assert.equal(client.getSessionConfigOptions(options.sessionId)?.[0]?.currentValue, 'gpt-5');
  assert.equal(client.getSessionModes(options.sessionId)?.currentModeId, 'agent');
  assert.equal(observed.length, 0);

  client.setSessionActor(options.sessionId, TEST_ADMIN);
  await assertReadOnlySandbox(client, options.sessionId);
});

test('StdioAcpClient keeps concurrent replay buffers separate and rejects overlapping prompts and loads', async t => {
  const { client, cwd, observed } = await startMockClient(t);
  const { sessionId } = await client.createSession({ cwd, scopeId: TEST_SCOPE });
  const options = { sessionId, cwd };

  const firstLoad = client.loadSession(options);
  const secondLoad = client.loadSession(options);
  await assert.rejects(client.promptSession(sessionId, 'during replay'), /being loaded/);
  const [first, second] = await Promise.all([firstLoad, secondLoad]);
  for (const [index, load] of [first, second].entries()) {
    assert.equal(load.notifications.length, 2);
    assert.deepEqual(load.notifications[0]?.update, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'replayed user msg ' + (index + 1) },
    });
  }
  await assert.rejects(client.loadSession({ ...options, closeAfterReplay: true }), /replay a live ACP session/);

  const startIndex = observed.length;
  const prompt = client.promptSession(sessionId, 'hello', undefined, undefined, undefined, 'console-test-turn');
  await assert.rejects(client.promptSession(sessionId, 'overlapping prompt'), /already has an active turn/);
  await assert.rejects(client.loadSession(options), /busy session/);
  assert.equal((await prompt).outputText, 'final reply');
  const turnEvents = observed.slice(startIndex);
  assert.ok(turnEvents.some(event => event.kind === 'prompt_started'));
  assert.ok(turnEvents.some(event => event.kind === 'prompt_finished'));
  assert.ok(turnEvents.some(event => event.kind === 'permission_decision'));
  assert.ok(turnEvents.every(event => 'turnId' in event && event.turnId === 'console-test-turn'));
});

test('StdioAcpClient discards cold session caches after replay or load failure', async t => {
  const { client, cwd, observed } = await startMockClient(t);
  const replay = await client.loadSession({ sessionId: 'replay-settings', cwd, closeAfterReplay: true });
  assert.equal(replay.configOptions[0]?.currentValue, 'gpt-5');
  assert.equal(replay.modes?.currentModeId, 'agent');
  assert.deepEqual(replay.notifications.map(notification => notification.update.sessionUpdate), [
    'user_message_chunk', 'agent_message_chunk', 'config_option_update', 'current_mode_update',
  ]);
  await assert.rejects(client.loadSession({ sessionId: 'replay-fails', cwd }), /Internal error/i);

  for (const sessionId of ['replay-settings', 'replay-fails']) {
    assert.equal(client.hasSession(sessionId), false);
    assert.equal(client.getSessionConfigOptions(sessionId), undefined);
    assert.equal(client.getSessionModes(sessionId), undefined);
  }
  assert.equal(observed.length, 0);
});

test('StdioAcpClient keeps in-flight config and mode updates through reload and emits one close event per session', async t => {
  const { client, cwd, observed } = await startMockClient(t);
  for (const update of [
    (sessionId: string) => client.setSessionConfig(sessionId, 'model', 'gpt-5-mini'),
    (sessionId: string) => client.setSessionMode(sessionId, 'agent'),
  ]) {
    const scoped = await client.createSession({ cwd, scopeId: TEST_SCOPE });
    const unscoped = await client.createSession({ cwd });
    const startIndex = observed.length;
    const updating = update(scoped.sessionId);
    const reload = client.requestReload();
    const stillLive = client.hasSession(scoped.sessionId);
    const waiting = assert.rejects(update(scoped.sessionId), /no longer active/);

    await Promise.all([updating, reload, waiting]);
    await client.waitForReload();
    assert.equal(stillLive, true);
    assert.equal(client.hasSession(scoped.sessionId), false);
    assert.deepEqual(observed.slice(startIndex)
      .filter(event => event.kind === 'session_closed')
      .map(({ sessionId, scopeId }) => ({ sessionId, scopeId })), [
      { sessionId: scoped.sessionId, scopeId: TEST_SCOPE },
      { sessionId: unscoped.sessionId, scopeId: undefined },
    ]);
  }
});

test('StdioAcpClient does not restore config or mode caches when a session closes during an update', async t => {
  const { client, cwd } = await startMockClient(t);
  const { sessionId } = await client.createSession({ cwd, scopeId: TEST_SCOPE });
  await Promise.all([
    client.setSessionConfig(sessionId, 'model', 'gpt-5-mini'),
    client.setSessionMode(sessionId, 'agent'),
    client.closeSession(sessionId),
  ]);
  assert.equal(client.getSessionConfigOptions(sessionId), undefined);
  assert.equal(client.getSessionModes(sessionId), undefined);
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
      provideWorkspaceTools: () => true,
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
