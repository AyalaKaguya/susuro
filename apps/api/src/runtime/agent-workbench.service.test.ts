import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { ConflictException } from '@nestjs/common';
import {
  AcpBridge,
  AwarenessEngine,
  ConfigService,
  ContactDirectory,
  PermissionEngine,
  SandboxManager,
  type AcpDriver,
  type AcpForkSessionOptions,
  type AcpLoadSessionOptions,
  type AcpObservedEvent,
  type AcpSessionCreateOptions,
  type OneBotClient,
} from '@susuro/core';
import { AgentController } from '../controllers/agent.controller.js';
import { AgentSessionStore } from './agent-session-store.js';
import {
  AgentWorkbenchService,
  inferScopeFromCwd,
  redactTraceText,
  redactTraceValue,
} from './agent-workbench.service.js';
import { ConsoleEventBusService } from './console-event-bus.service.js';
import type { SusuroRuntimeService } from './susuro-runtime.service.js';

test('redactTraceText, redactTraceValue, and inferScopeFromCwd sanitize credentials and map paths', () => {
  const prevToken = process.env.CONSOLE_ADMIN_TOKEN;
  const redacted = redactTraceText('Authorization: Bearer secret-bearer-12345 sk-test1234567890abcdef token=abcdef123456', ['my-secret-value']);
  assert.equal(redacted.includes('secret-bearer-12345'), false);
  assert.equal(redacted.includes('sk-test1234567890abcdef'), false);
  assert.equal(redacted.includes('abcdef123456'), false);

  const val = redactTraceValue({ apiKey: 'raw-key-value-123', nested: ['Bearer my-tok-999999'] }) as Record<string, unknown>;
  assert.equal(val.apiKey, '[REDACTED]');
  assert.equal(String((val.nested as string[])[0]).includes('my-tok-999999'), false);

  assert.equal(inferScopeFromCwd('/tmp/sandboxes/group_123456/workspace'), '123456');
  assert.equal(inferScopeFromCwd('C:\\data\\sandboxes\\private_998877\\workspace'), 'private:998877');
  assert.equal(inferScopeFromCwd('/tmp/sandboxes/console_abcd1234/workspace'), 'console:abcd1234');
  if (prevToken !== undefined) process.env.CONSOLE_ADMIN_TOKEN = prevToken;
});

test('AgentSessionStore supports CRUD, filtering, and pruning', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-session-store-'));
  const store = new AgentSessionStore(path.join(dir, 'sessions.sqlite'));
  try {
    store.upsert({
      sessionId: 's1',
      scopeId: '10001',
      kind: 'primary',
      virtualMode: 'live',
      model: 'gpt-5',
      createdAt: 1000,
      lastActiveAt: 1000,
    });
    store.upsert({
      sessionId: 's2',
      scopeId: 'console:abc',
      kind: 'console_direct',
      virtualMode: 'virtual',
      createdAt: 2000,
      lastActiveAt: 2000,
    });
    store.touchTurn('s1', 3000);
    store.updateConfig('s2', { model: 'gpt-5-mini', reasoningEffort: 'high' }, 3500);

    const s1 = store.get('s1');
    assert.equal(s1?.turnCount, 1);
    assert.equal(store.list({ scopeId: 'console:abc' }).length, 1);
    assert.equal(store.get('s2')?.model, 'gpt-5-mini');
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

const TEST_GROUP = '1';
const TEST_BOT = 2;

async function createWorkbenchFixture(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-workbench-svc-'));
  const observers = new Set<(ev: AcpObservedEvent) => void>();
  const liveSessions = new Set<string>();
  const busySessions = new Set<string>();
  const discovered: Array<{ sessionId: string; cwd: string; title?: string; updatedAt?: string }> = [];
  const createdSandboxFlags: Array<boolean | undefined> = [];
  const systemPrompts: Array<string | undefined> = [];
  const turnInputs: Array<{ text: string; instructions?: string }> = [];
  const forkedCalls: Array<{ sessionId: string; cursorId?: string; mcpCount: number; readOnlySandbox?: boolean }> = [];
  const loadedCalls: Array<{ sessionId: string; closeAfterReplay?: boolean; readOnlySandbox?: boolean }> = [];
  const resumedCalls: Array<{ sessionId: string; readOnlySandbox?: boolean }> = [];
  const promptCalls: Array<{ sessionId: string; turnId: string }> = [];
  const controls: {
    beforeResume?: () => Promise<void>;
    beforePrompt?: () => Promise<void>;
  } = {};
  const emit = (event: AcpObservedEvent) => {
    for (const observer of observers) observer(event);
  };

  const configService = new ConfigService({
    baseDir: dir,
    configPath: path.join(dir, 'missing.toml'),
    env: {
      ONEBOT_URL: 'ws://127.0.0.1:3001/',
      QQ_BOT_ID: String(TEST_BOT),
      QQ_GROUP_IDS: TEST_GROUP,
    },
  });
  const permission = new PermissionEngine(configService);
  const sandbox = new SandboxManager(() => configService.get().sandbox, permission.audit);
  const onebot = {
    on() { return this; },
    off() { return this; },
    async query() { return undefined; },
  } as unknown as OneBotClient;
  const awareness = new AwarenessEngine(configService, onebot);
  const directory = new ContactDirectory({ storageDir: path.join(dir, 'directory'), botId: TEST_BOT });

  let sessionSeq = 0;
  const acp = {
    getRuntimeStatus: () => ({ state: 'ready', pendingRestart: false, activeTurns: 0 }),
    getCapabilities: () => ({ loadSession: true, listSessions: true, forkSession: true, resumeSession: true, closeSession: true }),
    addObserver: (fn: (ev: AcpObservedEvent) => void) => { observers.add(fn); return () => observers.delete(fn); },
    hasSession: (sid: string) => liveSessions.has(sid),
    isSessionBusy: (sid: string) => busySessions.has(sid),
    getSessionConfigOptions: () => [{ id: 'model', name: 'Model', type: 'select', currentValue: 'gpt-5', options: [{ value: 'gpt-5', name: 'GPT-5' }] }],
    getSessionModes: () => undefined,
    async createSession(options?: AcpSessionCreateOptions) {
      createdSandboxFlags.push(options?.readOnlySandbox);
      systemPrompts.push(options?.systemPrompt);
      const sessionId = `acp-${++sessionSeq}`;
      liveSessions.add(sessionId);
      return { sessionId };
    },
    async listSessions() { return { sessions: discovered }; },
    async forkSession(opts: AcpForkSessionOptions) {
      const sessionId = `fork-${++sessionSeq}`;
      liveSessions.add(sessionId);
      forkedCalls.push({
        sessionId: opts.sessionId,
        cursorId: opts.cursorId,
        mcpCount: opts.mcpServers?.length ?? 0,
        readOnlySandbox: opts.readOnlySandbox,
      });
      return { sessionId, configOptions: [] };
    },
    async loadSession({ sessionId, closeAfterReplay, readOnlySandbox }: AcpLoadSessionOptions) {
      loadedCalls.push({ sessionId, closeAfterReplay, readOnlySandbox });
      return {
        sessionId,
        notifications: [
          {
            sessionId,
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'replayed prompt' },
            },
          },
          {
            sessionId,
            update: {
              sessionUpdate: 'cursor_update',
              cursorId: 'cur-99',
              capabilities: { fork: {} },
              anchor: { type: 'user_message', messageId: 'm1', position: 'after' },
            },
          },
        ],
        configOptions: [],
      };
    },
    async resumeSession({ sessionId, readOnlySandbox }: Omit<AcpLoadSessionOptions, 'closeAfterReplay'>) {
      resumedCalls.push({ sessionId, readOnlySandbox });
      await controls.beforeResume?.();
      liveSessions.add(sessionId);
      return { sessionId, configOptions: [] };
    },
    async promptSession(...[sessionId, text, options, , , turnId = 'mock-turn']: Parameters<AcpDriver['promptSession']>) {
      promptCalls.push({ sessionId, turnId });
      turnInputs.push({ text, instructions: options?.turnInstructions });
      emit({ kind: 'prompt_started', sessionId, turnId, ts: Date.now(), text, imageCount: 0 });
      await controls.beforePrompt?.();
      const result = { outputText: 'virtual answer', stopReason: 'end_turn' as const, toolCalls: [] };
      emit({
        kind: 'prompt_finished',
        sessionId,
        turnId,
        ts: Date.now(),
        outputText: result.outputText,
        stopReason: result.stopReason,
        durationMs: 0,
      });
      return result;
    },
    async cancelSession() {},
    async closeSession(sid: string) { liveSessions.delete(sid); },
    async stop() {},
    setSessionActor() {},
  };

  const bridge = new AcpBridge(configService, onebot, acp as never, awareness, permission, sandbox);
  const registrations = { created: 0, removed: 0 };
  const register = bridge.chatMcp.registerVirtualSession.bind(bridge.chatMcp);
  const unregister = bridge.chatMcp.unregisterSession.bind(bridge.chatMcp);
  bridge.chatMcp.registerVirtualSession = options => {
    const token = register(options);
    registrations.created += 1;
    return token;
  };
  bridge.chatMcp.unregisterSession = token => {
    unregister(token);
    registrations.removed += 1;
  };
  const consoleEvents = new ConsoleEventBusService();
  const runtime = {
    rootDir: dir,
    configService,
    onebot,
    permission,
    awareness,
    directory,
    sandbox,
    acp,
    bridge,
  } as unknown as SusuroRuntimeService;

  const service = new AgentWorkbenchService(runtime, consoleEvents);
  service.onModuleInit();
  const store = new AgentSessionStore(path.join(dir, '.run', 'agent', 'sessions.sqlite'));
  t.after(async () => {
    store.close();
    await service.onModuleDestroy();
    consoleEvents.onModuleDestroy();
    await bridge.stop();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    service, store, dir, bridge, sandbox, acp, emit, liveSessions, busySessions, discovered, registrations, controls,
    createdSandboxFlags, forkedCalls, loadedCalls, resumedCalls, promptCalls, systemPrompts, turnInputs,
  };
}

test('workbench forwards max reasoning effort to ACP for new and forked sessions', async t => {
  const { service, acp } = await createWorkbenchFixture(t);
  const create = t.mock.method(acp, 'createSession');
  const fork = t.mock.method(acp, 'forkSession');
  const direct = await service.createConsoleSession({ mode: 'console_direct', reasoningEffort: 'max' });
  assert.equal(create.mock.calls[0]?.arguments[0]?.reasoningEffort, 'max');
  await service.forkSession(direct.session.sessionId, { reasoningEffort: ' MAX ' });
  assert.equal(fork.mock.calls[0]?.arguments[0].reasoningEffort, 'max');
});

test('AgentWorkbenchService isolates live QQ sessions and applies the read-only sandbox to shadow and forked sessions', async t => {
  const fixture = await createWorkbenchFixture(t);
  const { service, sandbox, liveSessions, emit, forkedCalls, resumedCalls, createdSandboxFlags } = fixture;
  const workspace = await sandbox.prepareSessionWorkspace(TEST_GROUP, 'none');
  // Simulate a live QQ primary session registered through ACP observer
  liveSessions.add('primary-session');
  emit({
    kind: 'session_created',
    ts: Date.now(),
    sessionId: 'primary-session',
    scopeId: TEST_GROUP,
    cwd: workspace.cwd,
  });
  await assert.rejects(service.promptSession('primary-session', { text: 'try direct prompt' }), ConflictException);

  const direct = await service.createConsoleSession({ mode: 'console_direct', role: 'admin', title: 'Direct Lab' });
  assert.equal(direct.session.kind, 'console_direct');
  assert.equal(direct.session.virtualMode, 'virtual');
  const prompt = await service.promptSession(direct.session.sessionId, { text: 'check runtime', async: false });
  assert.equal(prompt.outputText, 'virtual answer');
  assert.deepEqual(fixture.promptCalls, [{ sessionId: direct.session.sessionId, turnId: prompt.turnId }]);
  const history = await service.getSessionHistory(direct.session.sessionId);
  const turnEvents = history.events.filter(event => event.kind === 'prompt_started' || event.kind === 'prompt_finished');
  assert.deepEqual(turnEvents.map(event => event.turnId), [prompt.turnId, prompt.turnId]);

  const shadow = await service.createConsoleSession({ mode: 'console_shadow', targetScopeId: TEST_GROUP, role: 'admin' });
  assert.equal(shadow.session.kind, 'console_shadow');
  assert.equal(shadow.session.scopeId, TEST_GROUP);
  assert.notEqual(shadow.session.cwd, workspace.cwd);
  assert.deepEqual(createdSandboxFlags, [false, true]);

  const readonlyFork = await service.forkSession('primary-session', { cursorId: 'cur-99', replayMode: 'replay_readonly' });
  assert.equal(readonlyFork.session.kind, 'replay_fork');
  assert.equal(readonlyFork.session.parentSessionId, 'primary-session');
  assert.equal(readonlyFork.session.forkCursorId, 'cur-99');
  const virtualFork = await service.forkSession(direct.session.sessionId, { replayMode: 'virtual' });
  assert.deepEqual(forkedCalls, [
    { sessionId: 'primary-session', cursorId: 'cur-99', mcpCount: 1, readOnlySandbox: true },
    { sessionId: direct.session.sessionId, cursorId: undefined, mcpCount: 1, readOnlySandbox: true },
  ]);

  for (const { session } of [shadow, readonlyFork, virtualFork, direct]) {
    await service.closeSession(session.sessionId);
    await service.promptSession(session.sessionId, { text: 'resume as administrator', role: 'admin', async: false });
  }
  await service.closeSession(direct.session.sessionId);
  await service.promptSession(direct.session.sessionId, { text: 'resume as a stranger', role: 'stranger', async: false });
  assert.deepEqual(resumedCalls, [
    { sessionId: shadow.session.sessionId, readOnlySandbox: true },
    { sessionId: readonlyFork.session.sessionId, readOnlySandbox: true },
    { sessionId: virtualFork.session.sessionId, readOnlySandbox: true },
    { sessionId: direct.session.sessionId, readOnlySandbox: false },
    { sessionId: direct.session.sessionId, readOnlySandbox: true },
  ]);
});

test('console session rules and role are separate from the user and shadow chat excerpt', async t => {
  const { service, bridge, systemPrompts, turnInputs } = await createWorkbenchFixture(t);
  const direct = await service.createConsoleSession({ mode: 'console_direct', role: 'member', attachChatMcp: false });
  await service.promptSession(direct.session.sessionId, { text: '你是什么模型？', async: false });
  assert.match(systemPrompts[0] ?? '', /只发三个字「苏苏洛」[\s\S]*未挂载 QQ 群聊工具/u);
  assert.equal(turnInputs[0]?.text, '你是什么模型？');
  assert.match(turnInputs[0]?.instructions ?? '', /高权限对话：否/u);

  const scope = '100000012';
  const inspection = bridge.getLoopInspection(scope);
  t.mock.method(bridge, 'getLoopInspection', () => ({
    ...inspection,
    contextMessages: [{ seq: 1, role: 'user', displayName: '群成员昵称', text: '群里的历史发言', userId: 3, ts: Date.now() }],
  }));
  const shadow = await service.createConsoleSession({ mode: 'console_shadow', targetScopeId: scope, role: 'admin' });
  await service.promptSession(shadow.session.sessionId, { text: '模拟提问', async: false });
  await service.promptSession(shadow.session.sessionId, { text: '继续', role: 'member', async: false });
  assert.match(systemPrompts[1] ?? '', /只读影子会话/u);
  assert.doesNotMatch(systemPrompts[1] ?? '', /群里的历史发言|群成员昵称|100000012/u);
  assert.match(turnInputs[1]?.text ?? '', /群成员昵称.*群里的历史发言[\s\S]*模拟提问/u);
  assert.doesNotMatch(turnInputs[1]?.text ?? '', /100000012|管理员输入|自我认知/u);
  assert.match(turnInputs[1]?.instructions ?? '', /高权限对话：是[\s\S]*只读模拟/u);
  assert.equal(turnInputs[2]?.text, '继续');
  assert.match(turnInputs[2]?.instructions ?? '', /高权限对话：否[\s\S]*只读模拟/u);
});

test('AgentWorkbenchService preserves SQLite metadata for ACP sessions excluded by filters or the list limit', async t => {
  const { dir, service, store, discovered } = await createWorkbenchFixture(t);
  const older = store.upsert({
    sessionId: 'older-fork',
    scopeId: 'console:original',
    kind: 'replay_fork',
    virtualMode: 'replay_readonly',
    role: 'admin',
    model: 'gpt-5-mini',
    reasoningEffort: 'high',
    mode: 'read-only',
    parentSessionId: 'source-session',
    forkCursorId: 'parent-cursor',
    createdAt: 1000,
    lastActiveAt: 2000,
    turnCount: 4,
  });
  const savedCwd = path.join(dir, 'saved-workspace');
  const shadow = store.upsert({
    sessionId: 'newer-shadow',
    scopeId: 'console:original',
    kind: 'console_shadow',
    virtualMode: 'virtual',
    cwd: savedCwd,
    createdAt: 2000,
    lastActiveAt: 3000,
  });
  const discoveredCwd = path.join(dir, 'console_discovered', 'workspace');
  discovered.push(
    { sessionId: older.sessionId, title: 'Fork title', cwd: discoveredCwd },
    { sessionId: shadow.sessionId, title: 'Shadow title', cwd: discoveredCwd },
  );

  const listed = await service.listSessions({ limit: 1 });
  assert.deepEqual(listed.map(row => row.sessionId), [shadow.sessionId]);
  assert.deepEqual(store.get(older.sessionId), { ...older, title: 'Fork title', cwd: discoveredCwd });
  assert.deepEqual(store.get(shadow.sessionId), { ...shadow, title: 'Shadow title' });

  assert.deepEqual(await service.listSessions({ scopeId: 'console:discovered', limit: 1 }), []);
  assert.deepEqual(await service.listSessions({ scopeId: 'console:original', kind: 'ephemeral' }), []);
  assert.deepEqual(store.get(older.sessionId), { ...older, title: 'Fork title', cwd: discoveredCwd });
  assert.deepEqual(store.get(shadow.sessionId), { ...shadow, title: 'Shadow title' });
});

test('AgentWorkbenchService reads live and busy history from memory and orders cold replay before live trace events', async t => {
  const { dir, service, store, emit, liveSessions, busySessions, loadedCalls } = await createWorkbenchFixture(t);
  const { sessionId } = store.upsert({
    sessionId: 'history-session',
    scopeId: 'console:history',
    kind: 'ephemeral',
    virtualMode: 'live',
    cwd: dir,
  });
  liveSessions.add(sessionId);
  const live = await service.getSessionHistory(sessionId);
  assert.equal(live.source, 'live_buffer');
  assert.deepEqual(live.events, []);
  assert.deepEqual(loadedCalls, []);

  const turnId = 'history-turn';
  emit({ kind: 'prompt_started', ts: Date.now(), sessionId, turnId, text: 'fixture prompt', imageCount: 0 });
  emit({ kind: 'prompt_finished', ts: Date.now(), sessionId, turnId, durationMs: 1 });
  liveSessions.delete(sessionId);
  busySessions.add(sessionId);
  assert.equal((await service.getSessionHistory(sessionId)).source, 'live_buffer');
  assert.deepEqual(loadedCalls, []);

  busySessions.delete(sessionId);
  const history = await service.getSessionHistory(sessionId);
  assert.deepEqual(loadedCalls, [{ sessionId, closeAfterReplay: true, readOnlySandbox: true }]);
  assert.equal(history.source, 'merged');
  assert.deepEqual(history.events.map(event => event.seq), [-2, -1, 1, 2]);
  assert.equal(history.cursors[0]?.cursorId, 'cur-99');
  assert.equal(history.cursors[0]?.eventSeq, -1);
});

test('AgentWorkbenchService resolves opaque sandbox paths in listing and history from configured, running, and stored scopes', async t => {
  const { dir, service, store, sandbox, bridge, discovered } = await createWorkbenchFixture(t);
  const loopScope = 'private:fixture-loop';
  const storedScope = 'console:stored-scope';
  bridge.listLoopInspections = () => [bridge.getLoopInspection(loopScope)];
  const storedCwd = path.join(dir, 'stored-workspace');
  store.upsert({
    sessionId: 'stored-anchor',
    scopeId: storedScope,
    kind: 'console_shadow',
    virtualMode: 'virtual',
    cwd: storedCwd,
  });
  const scopeCases = [
    { sessionId: 'configured-scope', scopeId: TEST_GROUP },
    { sessionId: 'running-scope', scopeId: loopScope },
    { sessionId: 'stored-scope', scopeId: storedScope },
  ];
  for (const { sessionId, scopeId } of scopeCases) {
    const workspace = await sandbox.prepareSessionWorkspace(scopeId, 'none');
    assert.match(path.basename(path.dirname(workspace.cwd)), /^s_[0-9a-f]{12}$/u);
    discovered.push({ sessionId, cwd: workspace.cwd });
  }
  discovered.push({ sessionId: 'exact-cwd', cwd: storedCwd });

  const history = await service.getSessionHistory('configured-scope');
  assert.equal(history.session.scopeId, TEST_GROUP);
  assert.equal(history.source, 'acp_load');
  assert.deepEqual(history.events.map(event => event.seq), [-2, -1]);
  const listed = await service.listSessions({ kind: 'ephemeral' });
  assert.deepEqual(new Map(listed.map(row => [row.sessionId, row.scopeId])), new Map([
    ...scopeCases.map(({ sessionId, scopeId }) => [sessionId, scopeId] as const),
    ['exact-cwd', storedScope],
  ]));
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test('AgentWorkbenchService keeps one prompt through resume and background execution and unlocks after failures', { timeout: 10_000 }, async t => {
  const { dir, service, store, controls, registrations, resumedCalls, promptCalls, emit, liveSessions } =
    await createWorkbenchFixture(t);
  const { sessionId, scopeId } = store.upsert({
    sessionId: 'cold-fork',
    scopeId: 'console:concurrency',
    kind: 'replay_fork',
    virtualMode: 'replay_readonly',
    cwd: dir,
    role: 'admin',
  });
  controls.beforeResume = async () => { throw new Error('Simulated resume failure'); };
  await assert.rejects(service.promptSession(sessionId, { text: 'failed resume' }), /simulated resume failure/i);
  assert.deepEqual(registrations, { created: 1, removed: 1 });

  const resumeEntered = deferred();
  const finishResume = deferred();
  const finishPrompt = deferred();
  t.after(() => {
    finishResume.resolve();
    finishPrompt.resolve();
  });
  controls.beforeResume = async () => {
    resumeEntered.resolve();
    await finishResume.promise;
  };
  controls.beforePrompt = async () => {
    await finishPrompt.promise;
    throw new Error('Simulated turn failure');
  };
  const first = service.promptSession(sessionId, { text: 'start background turn' });
  await resumeEntered.promise;
  await assert.rejects(service.promptSession(sessionId, { text: 'duplicate resume' }), ConflictException);
  assert.equal(resumedCalls.length, 2);
  assert.deepEqual(registrations, { created: 2, removed: 1 });

  finishResume.resolve();
  const accepted = await first;
  await assert.rejects(service.promptSession(sessionId, { text: 'duplicate turn' }), ConflictException);
  assert.deepEqual(promptCalls, [{ sessionId, turnId: accepted.turnId }]);

  finishPrompt.resolve();
  await setImmediate();
  const history = await service.getSessionHistory(sessionId);
  assert.deepEqual(history.events.map(event => [event.kind, event.turnId]), [
    ['prompt_started', accepted.turnId], ['error', accepted.turnId],
  ]);
  controls.beforePrompt = undefined;
  const retry = await service.promptSession(sessionId, { text: 'retry after failure', async: false });
  assert.equal(retry.outputText, 'virtual answer');
  assert.notEqual(retry.turnId, accepted.turnId);

  liveSessions.delete(sessionId);
  emit({ kind: 'session_closed', ts: Date.now(), sessionId, scopeId });
  assert.deepEqual(registrations, { created: 2, removed: 2 });
});

test('AgentController resumes buffered SSE traces after an integer Last-Event-ID and continues streaming matching events', async t => {
  const { service, emit } = await createWorkbenchFixture(t);
  const controller = new AgentController(service);
  const scopeId = 'console:stream';
  const sessionId = 'stream-session';
  const push = (sid: string, scope: string) => emit({
    kind: 'session_closed', ts: Date.now(), sessionId: sid, scopeId: scope,
  });
  push(sessionId, scopeId);
  push('other-scope-session', 'console:other');
  push(sessionId, scopeId);
  push('same-scope-session', scopeId);

  const replay = (scope?: string, session?: string, lastEventId?: string) => {
    const ids: string[] = [];
    controller.streamEvents(scope, session, lastEventId).subscribe(event => {
      if (event.type === 'trace' && event.id) ids.push(event.id);
    }).unsubscribe();
    return ids;
  };
  assert.deepEqual(replay(scopeId, sessionId, '1'), ['3']);
  assert.deepEqual(replay(scopeId, undefined, '2'), ['3', '4']);
  assert.deepEqual(replay(undefined, undefined, '1'), ['2', '3', '4']);
  for (const invalid of [undefined, 'invalid', '1.5', 'Infinity']) {
    assert.deepEqual(replay(scopeId, sessionId, invalid), ['1', '3']);
  }

  const live: Array<string | undefined> = [];
  const subscription = controller.streamEvents(scopeId, sessionId, '3').subscribe(event => {
    if (event.type === 'trace') live.push(event.id);
  });
  t.after(() => subscription.unsubscribe());
  push('other-scope-session', 'console:other');
  push(sessionId, scopeId);
  assert.deepEqual(live, ['6']);
});

test('AgentController, workbench, and SQLite use a 60-row default for missing and non-finite limits', async t => {
  const { store, service } = await createWorkbenchFixture(t);
  const controller = new AgentController(service);
  for (let idx = 0; idx < 65; idx += 1) {
    store.upsert({ sessionId: 'limit-' + idx, scopeId: 'console:limits', kind: 'ephemeral', virtualMode: 'live', createdAt: idx });
  }
  for (const limit of [undefined, NaN, Infinity, -Infinity]) {
    assert.equal(store.list({ limit }).length, 60);
    assert.equal((await service.listSessions({ limit, includeAcp: false })).length, 60);
  }
  for (const query of [undefined, '', ' ', 'invalid', 'Infinity']) {
    assert.equal((await controller.listSessions(undefined, undefined, query, '0')).length, 60);
  }
  assert.equal((await controller.listSessions(undefined, undefined, '2', '0')).length, 2);
});
