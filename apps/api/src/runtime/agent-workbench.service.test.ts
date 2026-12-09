import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConflictException } from '@nestjs/common';
import {
  AcpBridge,
  AwarenessEngine,
  ConfigService,
  ContactDirectory,
  PermissionEngine,
  SandboxManager,
  type AcpObservedEvent,
  type OneBotClient,
} from '@susuro/core';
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

test('AgentWorkbenchService enforces live QQ session prompt isolation and creates virtual/forked sessions', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-workbench-svc-'));
  const observers = new Set<(ev: AcpObservedEvent) => void>();
  const liveSessions = new Set<string>();
  const forkedCalls: Array<{ sessionId: string; cursorId?: string; mcpCount: number }> = [];
  const promptCalls: Array<{ sessionId: string; text: string }> = [];

  const configService = new ConfigService({
    baseDir: dir,
    configPath: path.join(dir, 'missing.toml'),
    env: {
      ONEBOT_URL: 'ws://127.0.0.1:3001/',
      QQ_BOT_ID: '100000005',
      QQ_GROUP_IDS: '100000001',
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
  const directory = new ContactDirectory({ storageDir: path.join(dir, 'directory'), botId: 100000005 });

  let sessionSeq = 0;
  const acp = {
    getRuntimeStatus: () => ({ state: 'ready', pendingRestart: false, activeTurns: 0 }),
    getCapabilities: () => ({ loadSession: true, listSessions: true, forkSession: true, resumeSession: true, closeSession: true }),
    addObserver: (fn: (ev: AcpObservedEvent) => void) => { observers.add(fn); return () => observers.delete(fn); },
    hasSession: (sid: string) => liveSessions.has(sid),
    isSessionBusy: () => false,
    getSessionConfigOptions: () => [{ id: 'model', name: 'Model', type: 'select', currentValue: 'gpt-5', options: [{ value: 'gpt-5', name: 'GPT-5' }] }],
    getSessionModes: () => undefined,
    async createSession() {
      const sessionId = `acp-${++sessionSeq}`;
      liveSessions.add(sessionId);
      return { sessionId };
    },
    async forkSession(opts: { sessionId: string; cursorId?: string; mcpServers?: readonly unknown[] }) {
      const sessionId = `fork-${++sessionSeq}`;
      liveSessions.add(sessionId);
      forkedCalls.push({ sessionId: opts.sessionId, cursorId: opts.cursorId, mcpCount: opts.mcpServers?.length ?? 0 });
      return { sessionId, configOptions: [] };
    },
    async loadSession(opts: { sessionId: string }) {
      return {
        sessionId: opts.sessionId,
        notifications: [
          {
            sessionId: opts.sessionId,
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
    async promptSession(sessionId: string, text: string) {
      promptCalls.push({ sessionId, text });
      return { outputText: 'virtual answer', stopReason: 'end_turn', toolCalls: [] };
    },
    async cancelSession() {},
    async closeSession(sid: string) { liveSessions.delete(sid); },
    async stop() {},
    setSessionActor() {},
  };

  const bridge = new AcpBridge(configService, onebot, acp as never, awareness, permission, sandbox);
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

  try {
    // Simulate a live QQ primary session registered through ACP observer
    for (const obs of observers) {
      obs({
        kind: 'session_created',
        ts: Date.now(),
        sessionId: 'qq-primary-1',
        scopeId: '100000001',
        cwd: path.join(dir, 'sandboxes', 'group_100000001', 'workspace'),
      });
    }

    await assert.rejects(
      () => service.promptSession('qq-primary-1', { text: 'hijack live group' }),
      err => err instanceof ConflictException,
    );

    const direct = await service.createConsoleSession({
      mode: 'console_direct',
      role: 'admin',
      title: 'Direct Lab',
    });
    assert.equal(direct.session.kind, 'console_direct');
    assert.equal(direct.session.virtualMode, 'virtual');

    const promptRes = await service.promptSession(direct.session.sessionId, {
      text: 'check runtime',
      async: false,
    });
    assert.equal(promptRes.outputText, 'virtual answer');
    assert.equal(promptCalls.length, 1);

    const shadow = await service.createConsoleSession({
      mode: 'console_shadow',
      targetScopeId: '100000001',
    });
    assert.equal(shadow.session.kind, 'console_shadow');
    assert.equal(shadow.session.scopeId, '100000001');
    assert.equal(shadow.session.cwd?.includes('group_100000001'), false);

    const hist = await service.getSessionHistory('qq-primary-1');
    assert.equal(hist.cursors.length, 1);
    assert.equal(hist.cursors[0]?.cursorId, 'cur-99');

    const forked = await service.forkSession('qq-primary-1', {
      cursorId: 'cur-99',
      replayMode: 'replay_readonly',
    });
    assert.equal(forked.session.kind, 'replay_fork');
    assert.equal(forked.session.parentSessionId, 'qq-primary-1');
    assert.equal(forked.session.forkCursorId, 'cur-99');
    assert.equal(forkedCalls[0]?.mcpCount, 1);
  } finally {
    await service.onModuleDestroy();
    consoleEvents.onModuleDestroy();
    await bridge.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
