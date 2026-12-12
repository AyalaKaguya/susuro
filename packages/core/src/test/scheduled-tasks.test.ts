import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AcpDriver, AcpPromptResult, AcpSessionCreateOptions, AcpSessionHandle } from '../acp/client.js';
import { AcpBridge } from '../bridge/bridge.js';
import { ChatContextStore } from '../bridge/chat-context-store.js';
import { ChatMcpServer } from '../bridge/chat-mcp-server.js';
import {
  computeNextCronRun,
  parseCronExpression,
  parseScheduledScope,
  validateCronSchedule,
} from '../bridge/scheduled-cron.js';
import type { ScheduleTaskInput, ScheduledTaskSummary, ScheduledTaskWake } from '../bridge/scheduled-tasks.js';
import { AwarenessEngine } from '../infra/awareness/engine.js';
import { ConfigService } from '../infra/config/service.js';
import { FirewallEngine } from '../infra/firewall/engine.js';
import { PermissionEngine } from '../infra/permission/engine.js';
import { SandboxManager } from '../infra/sandbox/manager.js';
import type { OneBotClient, OneBotQueryAction, QQActionResult } from '../onebot/client.js';
import { parseMessageContent, type QQAction, type QQInbound, type RecordData } from '../onebot/protocol.js';

async function callMcp(
  url: string,
  headers: Record<string, string>,
  method: string,
  params: Record<string, unknown> = {},
  server?: ChatMcpServer,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  if (server) {
    const res = await server.handleRpcEnvelope({
      method: 'POST',
      url: new URL(url).pathname,
      authorization: headers.Authorization,
      sessionToken: headers['X-Susuro-Session'],
      rawBody: payload,
    });
    return { status: res.status, body: (res.body ?? {}) as Record<string, unknown> };
  }
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: payload,
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

class MockOneBot extends EventEmitter {
  readonly sent: Array<{ scopeId: string; action: QQAction }> = [];
  readonly ownIds = new Set<string>();

  isOwnMessage(groupId: string, messageId: string): boolean {
    return this.ownIds.has(`${groupId}:${messageId}`);
  }

  async query(_action: OneBotQueryAction, _params: RecordData = {}): Promise<unknown> {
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

test('cron parser and timezone engine handle aliases, Vixie OR semantics, DST, leap day, and min-interval guard', () => {
  assert.deepEqual(parseScheduledScope('100000001'), { kind: 'group', groupId: 100000001 });
  assert.deepEqual(parseScheduledScope('private:20001'), { kind: 'private', userId: 20001 });
  assert.equal(parseScheduledScope('global'), null);
  assert.equal(parseScheduledScope('private:0'), null);

  const parsedSunday = parseCronExpression('30 9 * * 7');
  assert.equal(parsedSunday.daysOfWeek.has(0), true);
  assert.equal(parsedSunday.hours.has(9), true);
  assert.equal(parsedSunday.minutes.has(30), true);

  // @daily at Asia/Shanghai (+08:00): 2026-06-01T15:59:30Z is 23:59:30+08:00, next run is 2026-06-01T16:00:00Z (00:00+08)
  const shanghaiNext = computeNextCronRun('@daily', 'Asia/Shanghai', Date.parse('2026-06-01T15:59:30Z'));
  assert.equal(shanghaiNext, Date.parse('2026-06-01T16:00:00Z'));

  // America/New_York spring forward DST: 2026-03-08 02:00 EST -> 03:00 EDT; 03:30 EDT is 2026-03-08T07:30:00Z
  const nySpring = computeNextCronRun('30 3 * * *', 'America/New_York', Date.parse('2026-03-08T06:00:00Z'));
  assert.equal(nySpring, Date.parse('2026-03-08T07:30:00Z'));

  // Leap day across 4-year lookahead: 2028-02-29 08:00+08:00 = 2028-02-29T00:00:00Z
  const leapNext = computeNextCronRun('0 8 29 2 *', 'Asia/Shanghai', Date.parse('2026-03-01T00:00:00Z'));
  assert.equal(leapNext, Date.parse('2028-02-29T00:00:00Z'));

  // Vixie cron OR when both dom and dow are restricted: day 15 OR Monday
  const vixie = computeNextCronRun('0 9 15 * 1', 'Asia/Shanghai', Date.parse('2026-06-13T00:00:00Z'));
  // 2026-06-15 is Monday (both match) -> 2026-06-15T01:00:00Z
  assert.equal(vixie, Date.parse('2026-06-15T01:00:00Z'));

  // Anti-spam floor rejects < 5 minute intervals
  const tooFrequent = validateCronSchedule('*/2 * * * *', 'Asia/Shanghai', Date.parse('2026-06-01T00:00:00Z'));
  assert.equal(tooFrequent.ok, false);

  const okCron = validateCronSchedule('*/5 * * * *', 'Asia/Shanghai', Date.parse('2026-06-01T00:00:00Z'));
  assert.equal(okCron.ok, true);
  if (okCron.ok) {
    assert.equal(okCron.cronExpr, '*/5 * * * *');
    assert.equal(okCron.nextRunAt, Date.parse('2026-06-01T00:05:00Z'));
  }

  const badTz = validateCronSchedule('0 9 * * *', 'Mars/Olympus');
  assert.equal(badTz.ok, false);
});

test('ChatMcpServer supports private chat recurring agent_turn tasks and isolates scheduled agent wakeup sessions', async () => {
  const scopeId = 'private:20001';
  const userId = 20001;
  const saved: Array<{ scopeId: string; userId: number; input: ScheduleTaskInput }> = [];
  const deliveries: Array<{ scopeId: string; targetUserId?: number; segments: readonly unknown[] }> = [];

  const server = new ChatMcpServer(new ChatContextStore({ botId: 100000005 }), {
    getScheduledTaskHooks: () => ({
      enabled: () => true,
      list: () => saved.map((entry, idx): ScheduledTaskSummary => ({
        id: `task-${idx + 1}`,
        title: entry.input.title,
        dueAt: entry.input.dueAt,
        status: 'pending',
        mode: entry.input.mode ?? 'reminder',
        prompt: entry.input.prompt ?? null,
        cronExpr: entry.input.cronExpr ?? null,
        timezone: entry.input.timezone ?? 'Asia/Shanghai',
      })),
      schedule: (scope, uid, input) => {
        saved.push({ scopeId: scope, userId: uid, input });
        return {
          id: `task-${saved.length}`,
          title: input.title,
          dueAt: input.dueAt,
          status: 'pending',
          mode: input.mode ?? 'reminder',
          prompt: input.prompt ?? null,
          cronExpr: input.cronExpr ?? null,
          timezone: input.timezone ?? 'Asia/Shanghai',
          maxRuns: input.maxRuns ?? null,
        };
      },
      cancel: () => null,
    }),
    async sendSegments(params) {
      deliveries.push(params);
      return { sent: true, messageId: `msg-${deliveries.length}` };
    },
    async sendForwardBundle() { return { sent: true, messageId: 'fwd-1' }; },
    async sendFile() { return { sent: false }; },
  });

  await server.start();
  try {
    // 1. Private inbound turn can schedule recurring cron + agent_turn task without explicit due_at
    const liveToken = server.registerSession(scopeId, { scopeId, userId });
    const liveDecl = server.getMcpDeclaration(liveToken);
    const liveHeaders = Object.fromEntries(liveDecl.headers.map(h => [h.name, h.value]));
    const inbound: QQInbound = {
      ...parseMessageContent('每天早上9点帮我总结群里重点', 100000005),
      kind: 'message',
      groupId: scopeId,
      userId,
      botId: 100000005,
      ts: Date.now(),
      messageId: '1',
      trust: 'NORMAL',
    };
    server.beginTurn(liveToken, { actor: { scopeId, userId }, triggerInbound: inbound });

    const createRes = await callMcp(liveDecl.url, liveHeaders, 'tools/call', {
      name: 'schedule_task',
      arguments: {
        title: '早报总结',
        cron: '0 9 * * *',
        timezone: 'Asia/Shanghai',
        mode: 'agent_turn',
        prompt: '检索昨晚聊天重点并发一条简报',
        max_runs: 10,
      },
    }, server);
    const createResult = createRes.body.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(createResult.isError, false);
    assert.equal(saved.length, 1);
    assert.equal(saved[0]?.input.mode, 'agent_turn');
    assert.equal(saved[0]?.input.cronExpr, '0 9 * * *');
    assert.equal(saved[0]?.input.maxRuns, 10);

    // 2. Private reminder wakeup omits @ segment
    const reminderWake: ScheduledTaskWake = {
      id: 'rem-priv-1',
      scopeId,
      userId,
      title: '喝水',
      dueAt: Date.now(),
      mode: 'reminder',
    };
    const remToken = server.registerScheduledSession({ scopeId, userId }, reminderWake, () => true);
    const remDecl = server.getMcpDeclaration(remToken);
    const remHeaders = Object.fromEntries(remDecl.headers.map(h => [h.name, h.value]));
    const remList = (await callMcp(remDecl.url, remHeaders, 'tools/list', {}, server)).body.result as { tools: Array<{ name: string }> };
    assert.deepEqual(remList.tools.map(t => t.name), ['send_message']);

    const remSend = (await callMcp(remDecl.url, remHeaders, 'tools/call', {
      name: 'send_message',
      arguments: { segments: [{ type: 'text', text: '记得喝水啦' }] },
    }, server)).body.result as { isError?: boolean };
    assert.equal(remSend.isError, false);
    assert.equal(deliveries[0]?.segments.some(seg => (seg as { type?: string }).type === 'at'), false);
    assert.equal(await server.getScheduledOutcome(remToken), 'sent');

    // 3. agent_turn wakeup exposes context/read/send tools, blocks recursive schedule_task & admin/persona/image tools, and caps outbound count
    const agentWake: ScheduledTaskWake = {
      id: 'agent-priv-1',
      scopeId,
      userId,
      title: '早报总结',
      mode: 'agent_turn',
      prompt: '检索重点并发简报',
      dueAt: Date.now(),
    };
    const agentToken = server.registerScheduledSession({ scopeId, userId }, agentWake, () => true);
    const agentDecl = server.getMcpDeclaration(agentToken);
    const agentHeaders = Object.fromEntries(agentDecl.headers.map(h => [h.name, h.value]));
    const agentTools = ((await callMcp(agentDecl.url, agentHeaders, 'tools/list', {}, server)).body.result as { tools: Array<{ name: string }> }).tools.map(t => t.name);
    assert.equal(agentTools.includes('search_chat_messages'), true);
    assert.equal(agentTools.includes('send_message'), true);
    assert.equal(agentTools.includes('schedule_task'), false);
    assert.equal(agentTools.includes('cancel_scheduled_task'), false);
    assert.equal(agentTools.includes('generate_image'), false);

    // Recursive scheduling blocked even if called directly
    const blockedRes = (await callMcp(agentDecl.url, agentHeaders, 'tools/call', {
      name: 'schedule_task',
      arguments: { title: '递归', due_at: new Date(Date.now() + 60_000).toISOString() },
    }, server)).body.result as { isError?: boolean };
    assert.equal(blockedRes.isError, true);

    // Context search works during agent_turn
    const searchRes = (await callMcp(agentDecl.url, agentHeaders, 'tools/call', {
      name: 'search_chat_messages',
      arguments: { limit: 5 },
    }, server)).body.result as { isError?: boolean };
    assert.equal(searchRes.isError, false);

    // Outbound succeeds up to 5 times, then hits cap on 6th
    for (let i = 0; i < 5; i += 1) {
      const sendRes = (await callMcp(agentDecl.url, agentHeaders, 'tools/call', {
        name: 'send_message',
        arguments: { segments: [{ type: 'text', text: `简报第 ${i + 1} 条` }] },
      }, server)).body.result as { isError?: boolean };
      assert.equal(sendRes.isError, false);
    }
    const overCap = (await callMcp(agentDecl.url, agentHeaders, 'tools/call', {
      name: 'send_message',
      arguments: { segments: [{ type: 'text', text: '第 6 条应拦截' }] },
    }, server)).body.result as { isError?: boolean };
    assert.equal(overCap.isError, true);
    assert.equal(await server.getScheduledOutcome(agentToken), 'sent');
  } finally {
    await server.stop();
  }
});

test('AcpBridge refreshes scheduled tools on the same thread and isolates private agent_turn tasks', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-sched-bridge-'));
  let bridge: AcpBridge | undefined;
  let perm: PermissionEngine | undefined;
  try {
    const tomlPath = path.join(tmpDir, 'susuro.toml');
    await writeFile(tomlPath, `
[qq]
private_enabled = true

[firewall]
scheduled_task_agent_enabled = false
`, 'utf8');

    const configService = new ConfigService({
      baseDir: tmpDir,
      configPath: tomlPath,
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
      },
    });
    const onebot = new MockOneBot();
    const awareness = new AwarenessEngine(configService, onebot as unknown as OneBotClient);
    const firewall = new FirewallEngine(configService);
    const sandbox = new SandboxManager(() => configService.get().sandbox);
    perm = new PermissionEngine(configService);
    perm.setMembershipResolver(uid => uid === 20001);

    let seq = 0;
    const promptSessions: Array<{ sessionId: string; prompt: string; instructions?: string }> = [];
    const refreshed: string[] = [];
    const createdOptions = new Map<string, AcpSessionCreateOptions | undefined>();
    const mockAcp: AcpDriver = {
      async createSession(options): Promise<AcpSessionHandle> {
        seq += 1;
        const sessionId = `sess-${seq}`;
        createdOptions.set(sessionId, options);
        return { sessionId };
      },
      async refreshSessionTools(sessionId, mcpServers) {
        refreshed.push(sessionId);
        createdOptions.set(sessionId, { ...createdOptions.get(sessionId), mcpServers });
        return true;
      },
      async promptSession(sessionId, prompt, options): Promise<AcpPromptResult> {
        promptSessions.push({ sessionId, prompt, instructions: options?.turnInstructions });
        const mcp = createdOptions.get(sessionId)?.mcpServers?.[0];
        if (mcp && prompt.includes('agent_turn')) {
          const headers = Object.fromEntries(mcp.headers.map(h => [h.name, h.value]));
          await callMcp(mcp.url, headers, 'tools/call', {
            name: 'send_message',
            arguments: { segments: [{ type: 'text', text: '定时任务完成汇报' }] },
          });
        }
        return { stopReason: 'end_turn', outputText: '', toolCalls: [] };
      },
      async cancelSession() {},
      async closeSession() {},
      async stop() {},
    };

    bridge = new AcpBridge(configService, onebot as unknown as OneBotClient, mockAcp, awareness, perm, sandbox, firewall, async () => {});
    bridge.setScheduledTaskHooks({
      enabled: scopeId => configService.getEffectiveGroupConfig(scopeId).firewall.scheduledTaskAgentEnabled,
      list: () => [],
      schedule: () => null,
      cancel: () => null,
    });
    bridge.start();

    const makeGroupMsg = (msgId: string, body = '你好'): QQInbound => {
      const parsed = parseMessageContent(`[CQ:at,qq=100000005] ${body}`, 100000005);
      return {
        kind: 'message',
        groupId: '100000001',
        userId: 20001,
        botId: 100000005,
        messageId: msgId,
        sender: { nickname: '测试', role: 'member' },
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

    const waitTurns = async (count: number) => {
      for (let i = 0; i < 80; i += 1) {
        if (promptSessions.length >= count && !bridge!.getLoopStatus('100000001').busy) break;
        await new Promise(r => setTimeout(r, 25));
      }
    };

    onebot.emit('inbound', makeGroupMsg('1'));
    await waitTurns(1);
    assert.equal(promptSessions[0]?.sessionId, 'sess-1');

    // Enabling scheduled tasks refreshes the cached tool list without resetting history.
    await writeFile(tomlPath, `
[qq]
private_enabled = true

[firewall]
scheduled_task_agent_enabled = true
`, 'utf8');
    assert.equal(configService.reload().ok, true);

    onebot.emit('inbound', makeGroupMsg('2', '开启后发一条消息'));
    await waitTurns(2);
    assert.equal(promptSessions[1]?.sessionId, 'sess-1');
    assert.deepEqual(refreshed, ['sess-1']);

    // Wake a private agent_turn task
    const wakeResult = await bridge.wakeScheduledTask({
      id: 'priv-agent-1',
      scopeId: 'private:20001',
      userId: 20001,
      title: '每日总结',
      mode: 'agent_turn',
      prompt: '汇总待办事项并回复',
      dueAt: Date.now() - 1000,
      expiresAt: Date.now() + 60_000,
    });
    assert.equal(wakeResult, 'sent');
    assert.equal(promptSessions[2]?.sessionId, 'sess-2');
    assert.match(createdOptions.get('sess-2')?.systemPrompt ?? '', /【自我认知】[\s\S]*用户事先预约的定时执行任务/u);
    assert.doesNotMatch(createdOptions.get('sess-2')?.systemPrompt ?? '', /汇总待办事项并回复/u);
    assert.equal(createdOptions.get('sess-2')?.initialMode, 'read-only');
    assert.match(promptSessions[2]?.instructions ?? '', /高权限对话：否/u);
    assert.doesNotMatch(promptSessions[2]?.prompt ?? '', /【自我认知】|用户事先预约的定时执行任务/u);
    assert.match(promptSessions[2]?.prompt ?? '', /汇总待办事项并回复/u);
    assert.equal(onebot.sent.some(item => item.scopeId === 'private:20001'), true);
  } finally {
    await bridge?.stop();
    await perm?.audit.flush();
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5 });
  }
});
