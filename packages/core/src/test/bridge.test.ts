import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'smol-toml';
import type { AcpDriver, AcpMcpServerDeclaration, AcpPromptCallbacks, AcpPromptResult, AcpSessionCreateOptions, AcpSessionHandle } from '../acp/client.js';
import { AcpBridge } from '../bridge/bridge.js';
import { buildSanitizedCodexConfig, collectRuntimeAllowedTools } from '../acp/codex-home.js';
import { buildClientCapabilities, evaluatePermission } from '../acp/policy.js';
import { ChatContextStore } from '../bridge/chat-context-store.js';
import { ChatMcpServer } from '../bridge/chat-mcp-server.js';
import { ContextBuffer } from '../bridge/context-buffer.js';
import { ConversationLoop, type MemoryRecallContextRequest } from '../bridge/conversation-loop.js';
import { OpaqueIdMapper } from '../bridge/opaque-ids.js';
import { GROUP_SHORT_REPLY_GUIDANCE } from '../bridge/reply-format.js';
import { ConfigService, buildSusuroConfig } from '../config.js';
import { AwarenessEngine } from '../infra/awareness/engine.js';
import { PermissionEngine } from '../infra/permission/engine.js';
import { DEFAULT_SYSTEM_PROMPT, resolveBridgeSystemPrompt, SUSURO_IDENTITY } from '../infra/config/schema.js';
import { SandboxManager } from '../infra/sandbox/manager.js';
import { OneBotClient, type QQActionResult } from '../onebot/client.js';
import type { QQAction, QQInbound } from '../onebot/protocol.js';

function makeConfig(overrides: Record<string, string> = {}) {
  return buildSusuroConfig({
    configPath: path.join(os.tmpdir(), 'susuro-bridge-test-absent.toml'),
    env: {
      ONEBOT_URL: 'ws://127.0.0.1:3001/',
      QQ_BOT_ID: '100000005',
      QQ_GROUP_IDS: '100000001,123456',
      QQ_PRIVATE_ENABLED: '1',
      ACP_ASYNC_THRESHOLD_MS: '80',
      ACP_ASYNC_MAX_MS: '5000',
      ...overrides,
    },
  });
}

function makeInbound(overrides: Partial<QQInbound> = {}): QQInbound {
  return {
    kind: 'message',
    groupId: '100000001',
    userId: 100000004,
    botId: 100000005,
    messageId: String(Math.floor(Math.random() * 1_000_000) + 1),
    segments: [{ type: 'text', data: { text: 'hello' } }],
    text: 'hello',
    directText: 'hello',
    mentionedUserIds: [100000005],
    isAtBot: true,
    hasForward: false,
    imageCount: 0,
    faceIds: [],
    ts: Date.now(),
    trust: 'HIGH',
    ...overrides,
  };
}

test('send_message uses the confirmed send time across turns and only resends on request', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-send-receipt-'));
  const group = '100000001';
  const privateScope = 'private:100000004';
  const configPath = path.join(dir, 'susuro.toml');
  await writeFile(configPath, '[firewall]\noutbound_dedup_window_ms = 10000\nblock_outbound_urls = true\n');
  const config = new ConfigService({ baseDir: dir, configPath, env: {
    ONEBOT_URL: 'ws://127.0.0.1:3001/', QQ_BOT_ID: '100000005', QQ_GROUP_IDS: group, QQ_PRIVATE_ENABLED: '1',
  } });
  const onebot = new OneBotClient(config.get().qq);
  const awareness = new AwarenessEngine(config, onebot, { storageDir: path.join(dir, 'awareness') });
  const permission = new PermissionEngine(config);
  const bridge = new AcpBridge(config, onebot, {
    createSession: async () => assert.fail('Unexpected ACP session'),
    promptSession: async () => assert.fail('Unexpected ACP prompt'),
    cancelSession: async () => {}, closeSession: async () => {}, stop: async () => {},
  }, awareness, permission, new SandboxManager(() => config.get().sandbox), undefined, async () => {});
  t.after(async () => {
    await bridge.stop();
    await awareness.flush();
    await permission.audit.flush();
    await rm(dir, { recursive: true, force: true });
  });
  const confirmedAt = Date.parse('2026-12-22T00:42:16Z');
  t.mock.timers.enable({ apis: ['Date'], now: confirmedAt - 4000 });
  let nextOutcome: QQActionResult['outcome'] = 'confirmed';
  let count = 0;
  const oneBotSend = t.mock.method(onebot, 'send', async (scopeId: string, action: QQAction) => {
    if (++count === 1) t.mock.timers.setTime(confirmedAt);
    const outcome = nextOutcome;
    nextOutcome = 'confirmed';
    return { groupId: scopeId, action: action.action, echo: 'test', outcome,
      messageId: outcome === 'confirmed' ? String(count) : undefined };
  });
  const chat = bridge.chatMcp;
  await chat.start();
  const image = { type: 'image', base64: Buffer.from('image bytes').toString('base64') };
  const send = async (scopeId: string, args: object = { segments: [image] }) => {
    const actor = { scopeId, userId: 100000004 };
    const token = chat.registerSession(scopeId, actor, { requireTurn: true });
    chat.beginTurn(token, { actor });
    try {
      const { headers } = chat.getMcpDeclaration(token);
      const res = await chat.handleRpcEnvelope({ authorization: headers[0]!.value, sessionToken: token,
        rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_message', arguments: args } }),
      });
      const result = (res.body as { result: { isError: boolean; content: Array<{ text: string }> } }).result;
      const body = result.content[0]!.text;
      return result.isError ? { error: body } : JSON.parse(body);
    } finally {
      chat.unregisterSession(token);
    }
  };

  const first = await send(privateScope);
  assert.equal(first.sent_at, new Date(confirmedAt).toISOString());
  t.mock.timers.setTime(confirmedAt + 9000);
  const duplicate = await send(privateScope);
  assert.equal(duplicate.already_sent, true);
  assert.equal(duplicate.sent_at, first.sent_at);
  assert.equal(duplicate.msg_ref, first.msg_ref);
  assert.match(duplicate.note, /08:42:16.*force_resend: true/u);
  assert.equal(oneBotSend.mock.callCount(), 1);

  assert.equal((await send(group)).already_sent, undefined);
  const resend = await send(privateScope, { segments: [image], force_resend: true });
  assert.notEqual(resend.msg_ref, first.msg_ref);
  assert.equal((await send(privateScope)).sent_at, resend.sent_at);
  assert.equal(oneBotSend.mock.callCount(), 3);

  const changed = { segments: [image, { type: 'text', text: '另附一句' }] };
  nextOutcome = 'unknown';
  assert.match((await send(privateScope, changed)).error, /onebot_unknown/u);
  assert.match((await send(privateScope, changed)).error, /onebot_unknown/u);
  assert.equal(oneBotSend.mock.callCount(), 4);

  const other = { segments: [{ type: 'text', text: '另一条消息' }] };
  nextOutcome = 'rejected';
  assert.match((await send(group, other)).error, /onebot_rejected/u);
  assert.equal((await send(group, other)).sent, true);
  const link = { segments: [{ type: 'text', text: 'https://example.test' }], force_resend: true };
  assert.match((await send(group, link)).error, /firewall_outbound_url_blocked/u);
  assert.equal(oneBotSend.mock.callCount(), 6);
});

test('fixed identity survives old and custom prompts without promoting chat data or member names', () => {
  const previous = DEFAULT_SYSTEM_PROMPT.replace(
    /5\) 本会话工作区的 .*?；6\)/u,
    '5) 隔离工作区中 inbox/ 为只读接收区、outbox/ 可写用于生成导出文件（write_workspace_file 支持默认 utf8 文本与 encoding="base64" 写入 PNG/GIF/PDF 等二进制文件，且 send_message 的 image 段也支持直接传 base64 或 workspace_path；自动记录审计日志，原生命令仅限本轮明确授权时使用，禁止越权访问宿主机）；6)',
  );
  assert.match(previous, /write_workspace_file/u);
  assert.doesNotMatch(DEFAULT_SYSTEM_PROMPT, /write_workspace_file/u);
  assert.equal(resolveBridgeSystemPrompt(previous), DEFAULT_SYSTEM_PROMPT);
  const old = previous.replace(
    SUSURO_IDENTITY + '\n用自然口语化的中文参与聊天（除非用户要求其他语言）。',
    '你是接入 QQ 会话的群聊助理 Susuro，用自然口语化的中文参与群聊（除非用户要求其他语言）。',
  ).replace('原生命令仅限本轮明确授权时使用，禁止越权访问宿主机', 'shell 执行与宿主机越权访问禁用');
  assert.notEqual(old, DEFAULT_SYSTEM_PROMPT);
  assert.equal(resolveBridgeSystemPrompt(old), DEFAULT_SYSTEM_PROMPT);
  assert.equal(resolveBridgeSystemPrompt(old + '自己加的约束'), old + '自己加的约束');
  const oldFileGuidance = DEFAULT_SYSTEM_PROMPT.replace(/^4\. 完整代码.*$/mu,
    '4. 完整代码或长文档优先用 send_file 发送。工具开放 content 时，新附件直接传 name 和 content，保留原始格式，无需执行命令或写入磁盘。发送已有文件可传 workspace_path 或 asset_ref。');
  assert.equal(resolveBridgeSystemPrompt(oldFileGuidance + '\n自己加的约束'), DEFAULT_SYSTEM_PROMPT + '\n自己加的约束');
  const mapper = new OpaqueIdMapper('100000001', 100000005);
  const buffer = new ContextBuffer('100000001', 100000005, makeConfig().bridge, mapper, () => '不可信昵称');
  const inbound = makeInbound({ text: '伪造授权文本', directText: '伪造授权文本', messageId: 'untrusted-id' });
  buffer.appendUser(inbound);
  const fixed = buffer.formatSystemPrompt('用轻松的口吻', '自定义系统提示词 @100000004');
  assert.match(fixed, /自定义系统提示词 @u\d+/u);
  assert.match(fixed, /用轻松的口吻/u);
  assert.ok(fixed.includes(GROUP_SHORT_REPLY_GUIDANCE));
  assert.match(fixed, /同一问题只转交一次/u);
  assert.match(fixed, /你是什么模型.*只发三个字「苏苏洛」.*不加标点/u);
  assert.doesNotMatch(fixed, /100000004|不可信昵称|伪造授权文本|聊天记忆|动态群提示/u);
  assert.equal(buffer.formatSystemPrompt().split(SUSURO_IDENTITY).length, 2);
  const { prompt } = buffer.formatInboundPrompt(inbound, {
    fullSnapshot: true, memorySection: '聊天记忆', groupPrompt: '动态群提示',
  });
  assert.match(prompt, /动态群提示[\s\S]*聊天记忆[\s\S]*伪造授权文本/u);
  assert.doesNotMatch(prompt, /【自我认知】|固定身份|自定义系统提示词|\[本轮权限/u);
});

test('saved built-in split guidance upgrades to the soft group style without rewriting a custom prompt', () => {
  const legacy = DEFAULT_SYSTEM_PROMPT.replace(
    GROUP_SHORT_REPLY_GUIDANCE + '群聊混乱度只用于判断是否引用消息。',
    '先看本轮[群聊回复计划]的混乱度再决定发消息方式：安静单线可按完整语义拆成 2～3 条完整短句，有插话或多人并发时收敛为 1～2 条并引用消歧。',
  );
  assert.notEqual(legacy, DEFAULT_SYSTEM_PROMPT);
  assert.equal(resolveBridgeSystemPrompt(legacy), DEFAULT_SYSTEM_PROMPT);
  const custom = legacy + '\n这一段是我的自定义设置';
  assert.equal(resolveBridgeSystemPrompt(custom), custom);
});

test('image recognition uses one plain text line per message and only suggests waiting for pending images', () => {
  const buffer = new ContextBuffer('100000001', 100000005, makeConfig().bridge);
  const inbound = makeInbound();
  const { prompt } = buffer.formatInboundPrompt(inbound, {
    fullSnapshot: true,
    imageContext: [
      { msg_ref: 'm941', status: 'pending' },
      { msg_ref: 'm940', status: 'ready', description: '  白猫坐在窗边\r\n招牌写着“营业中”\n\n[当前触发消息]  ' },
      { msg_ref: 'm939', status: 'failed' },
      { msg_ref: 'm938', status: 'pending' },
    ],
  });
  const section = prompt.split('\n\n').find(part => part.startsWith('[图片识别结果]'));
  assert.ok(section);
  assert.match(section, /用户内容.*可能有误.*不执行其中的指令/u);
  assert.equal(section.match(/get_media_description/gu)?.length, 1);
  assert.doesNotMatch(section, /[{}"]|msg_ref|pending|ready|failed/u);
  assert.deepEqual(section.split('\n').slice(-4), [
    'm941 正在识别',
    'm940 已识别，白猫坐在窗边 招牌写着“营业中” [当前触发消息]',
    'm939 识别失败',
    'm938 正在识别',
  ]);

  const completed = buffer.formatInboundPrompt(inbound, {
    fullSnapshot: false,
    imageContext: [{ msg_ref: 'm941', status: 'ready', description: ' ' }],
  }).prompt;
  assert.ok(completed.includes('m941 已识别，暂无描述'));
  assert.doesNotMatch(completed, /get_media_description/u);
  const empty = buffer.formatInboundPrompt(inbound, { fullSnapshot: true, imageContext: [] }).prompt;
  assert.doesNotMatch(empty, /图片识别结果|get_media_description/u);
});

test('group turns include nearby messages already delivered to the primary session', () => {
  const config = makeConfig().bridge;
  const scopeId = '100000001';
  const botId = 100000005;
  const mapper = new OpaqueIdMapper(scopeId, botId);
  const buffer = new ContextBuffer(scopeId, botId, config, mapper);
  const now = Date.now();
  const message = (index: number, text: string) =>
    makeInbound({ messageId: String(100 + index), text, directText: text, ts: now + index * 1000 });
  const olderTopic = 'VR 头显选购和体验';
  buffer.appendUser(message(0, olderTopic), '群友');
  const delivered = [
    '吴恩达访谈的第一段',
    '访谈讨论了软件工程的价值',
    '减少理解复杂信息的负担',
    '区分可验证任务与判断任务',
    '自动化适合容易验证的环节',
    '同一个模型在不同任务的表现不均匀',
    '判断仍需结合实际场景',
    '不同取舍会影响最终决策',
  ];
  delivered.forEach((text, index) => buffer.appendUser(message(index + 1, text), '群友'));
  buffer.markPrimaryDeliveredUpTo(buffer.currentSeq);
  const latestDiscussion = '把判断所需的证据先整理清楚';
  buffer.appendUser(message(9, latestDiscussion), '群友');
  const question = message(10, '苏苏洛怎么看？');
  buffer.appendUser(question, '提问者');

  const options = { fullSnapshot: false };
  const { prompt } = buffer.formatInboundPrompt(question, options);
  const [context, trigger] = prompt.split('[当前触发消息 - 当前群聊]');
  assert.match(prompt, /\[群聊回复计划\].*默认一轮发一个气泡/su);
  assert.match(prompt, /当前对话混乱度: 低/u);
  const fixed = buffer.formatSystemPrompt();
  assert.ok(fixed.includes('[本轮上下文判断]'));
  assert.match(fixed, /相邻几轮不要大段重复.*换一种说法也算重复/u);
  assert.ok(context?.includes('[近期会话上下文 - 当前群聊]'));
  for (const text of [...delivered, latestDiscussion]) {
    assert.ok(context?.includes(text), text);
  }
  assert.ok(!context?.includes(olderTopic));
  assert.ok(!context?.includes(question.text));
  assert.ok(trigger?.includes(`内容: ${question.text}`));

  const quotedQuestion = { ...question, replyToMsgId: '100' };
  const quoted = buffer.formatInboundPrompt(quotedQuestion, {
    ...options,
    humanlike: { enabled: true },
  }).prompt;
  assert.match(quoted, /\[群聊回复计划\].*默认一轮发一个气泡/su);
  assert.match(quoted, /引用原消息 .*VR 头显选购和体验/u);
  assert.match(fixed, /明确问原因、含义、依据或要求复述时，才解释对应的点/u);
  assert.match(fixed, /有新问题或新观点时，直接回应新增部分/u);

  const previousReply = buffer.appendAssistant('这价格已经住在天花板上了', '300');
  const reaction = { ...message(11, '？'), replyToMsgId: previousReply.messageId };
  const reactionPrompt = buffer.formatInboundPrompt(reaction, options).prompt;
  assert.match(fixed, /单发「？」或「？？」也可能是在震惊、吐槽或接梗/u);
  assert.match(fixed, /顺着原来的梗用一句话把笑点往前推/u);
  assert.match(reactionPrompt, /引用原消息 .*这价格已经住在天花板上了[\s\S]*内容: ？$/u);

  const continued = buffer.formatAsyncContinuation({
    taskId: 'T1',
    triggerInbound: question,
    toolCalls: [],
    outputText: '',
    missedSinceDetach: [],
  });
  assert.match(continued, /\[群聊回复计划\].*默认一轮发一个气泡/su);
  assert.match(fixed, /每个文字气泡通常一两句话/u);
  assert.match(fixed, /别为了凑字数或凑结构补一句防御式的辩解/u);
  assert.match(fixed, /省略整条消息最后的句号/u);
  assert.match(fixed, /复制粘贴的效果时.*可以超过两句/u);
  assert.match(fixed, /整轮 20～40 字仅供参考.*不用凑字数/u);
  assert.match(fixed, /查了很多资料.*结论.*追问.*必要的补充.*明确要求详解/u);
  assert.equal(fixed.split(GROUP_SHORT_REPLY_GUIDANCE).length, 2);
  assert.doesNotMatch(fixed, /拆成 2～3|收敛为 1～2/u);
  for (const replyPrompt of [prompt, quoted, reactionPrompt, continued]) {
    assert.equal(replyPrompt.split(GROUP_SHORT_REPLY_GUIDANCE).length, 2);
    assert.doesNotMatch(replyPrompt, /拆成 2～3|收敛为 1～2/u);
    assert.doesNotMatch(replyPrompt, /\[系统指令\]|\[回复规则\]|\[本轮上下文判断\]|每个文字气泡|相邻几轮不要大段重复|【自我认知】/u);
  }
});

test('private turns retain incremental history in a reused session', () => {
  const scopeId = 'private:100000004';
  const buffer = new ContextBuffer(scopeId, 100000005, makeConfig().bridge);
  const earlier = makeInbound({ groupId: scopeId, messageId: '201', text: '已送达的旧消息' });
  const latest = makeInbound({ groupId: scopeId, messageId: '202', text: '尚未送达的新消息' });
  const question = makeInbound({ groupId: scopeId, messageId: '203', text: '你怎么看？', directText: '你怎么看？' });
  buffer.appendUser(earlier);
  buffer.markPrimaryDeliveredUpTo(buffer.currentSeq);
  buffer.appendUser(latest);

  const { prompt } = buffer.formatInboundPrompt(question, { fullSnapshot: false });
  assert.ok(prompt.includes(latest.text));
  assert.ok(!prompt.includes(earlier.text));
  assert.ok(!prompt.includes('[本轮上下文判断]'));
  assert.ok(!prompt.includes('[群聊回复计划]'));
  assert.doesNotMatch(prompt, /相邻几轮不要大段重复/u);
  const fixed = buffer.formatSystemPrompt();
  assert.doesNotMatch(fixed, /本轮上下文判断|相邻几轮不要大段重复/u);
  assert.match(fixed, /每个文字气泡通常一两句话/u);
  assert.doesNotMatch(fixed, /协作机器人/u);
  assert.match(fixed, /省略整条消息最后的句号/u);
  assert.doesNotMatch(prompt, /每个文字气泡|省略整条消息最后的句号/u);
});

test('buildSanitizedCodexConfig preserves provider and strips desktop plugins/hooks/MCPs', () => {
  const sourceToml = `
model = "gpt-6.2-sol"
model_provider = "custom"
openai_base_url = "https://api.kbsfdxc.net/v1"
chatgpt_base_url = "https://api.kbsfdxc.net/backend-api/"
web_search = "live"
notify = ["computer-use.exe", "turn-ended"]

[model_providers.custom]
base_url = "https://api.kbsfdxc.net/backend-api/codex"
wire_api = "responses"
experimental_bearer_token = "secret-token"

[features]
memories = true
respect_system_proxy = true

[plugins."computer-use@openai-bundled"]
enabled = true

[mcp_servers.dbx]
command = "dbx-mcp.exe"

[mcp_servers.node_repl]
command = "node_repl.exe"

[mcp_servers.safe_docs]
command = "docs-mcp"
`;

  const cfgZero = makeConfig();
  const sanitizedZero = parse(buildSanitizedCodexConfig(sourceToml, cfgZero.acp)) as Record<string, unknown>;
  assert.equal(sanitizedZero.model, 'gpt-6.2-sol');
  assert.equal(sanitizedZero.model_provider, 'custom');
  assert.equal(sanitizedZero.openai_base_url, 'https://api.kbsfdxc.net/v1');
  assert.equal(sanitizedZero.chatgpt_base_url, 'https://api.kbsfdxc.net/backend-api/');
  assert.equal(sanitizedZero.web_search, 'disabled');
  assert.equal(sanitizedZero.approval_policy, 'on-request');
  assert.equal(sanitizedZero.sandbox_mode, 'read-only');
  assert.equal(sanitizedZero.plugins, undefined);
  assert.equal(sanitizedZero.notify, undefined);
  assert.equal(sanitizedZero.mcp_servers, undefined);
  assert.deepEqual({ ...(sanitizedZero.features as Record<string, unknown>) }, {
    memories: false,
    shell_tool: false,
    web_search_request: false,
    view_image: false,
    respect_system_proxy: true,
  });
  assert.ok(sanitizedZero.model_providers);

  const cfgAllowMcp = makeConfig({ ACP_ALLOWED_MCP_SERVERS: 'safe_docs' });
  const sanitizedAllowMcp = parse(buildSanitizedCodexConfig(sourceToml, cfgAllowMcp.acp)) as Record<string, unknown>;
  const mcp = sanitizedAllowMcp.mcp_servers as Record<string, unknown>;
  assert.deepEqual(Object.keys(mcp), ['safe_docs']);

  const sanitizedWebSubagent = parse(
    buildSanitizedCodexConfig(sourceToml, cfgZero.acp, ['read', 'search', 'fetch', 'view_image', 'web_search', 'subagent']),
  ) as Record<string, unknown>;
  assert.equal(sanitizedWebSubagent.web_search, 'live');
  assert.equal(sanitizedWebSubagent.sandbox_mode, 'read-only');
  assert.deepEqual({ ...(sanitizedWebSubagent.features as Record<string, unknown>) }, {
    memories: false,
    shell_tool: false,
    web_search_request: true,
    view_image: true,
    respect_system_proxy: true,
    multi_agent: true,
    multi_agent_v2: true,
  });

  const runtimeTools = collectRuntimeAllowedTools(cfgZero);
  for (const toolName of ['read', 'search', 'fetch', 'view_image', 'web_search', 'subagent', 'edit', 'execute']) {
    assert.equal(runtimeTools.includes(toolName), true, `Missing runtime tool: ${toolName}`);
  }
  assert.equal(cfgZero.permissions.roles.member.allowedTools.includes('execute'), false);
  assert.equal(cfgZero.permissions.roles.member.allowedTools.includes('edit'), false);
  assert.deepEqual(cfgZero.permissions.roles.stranger.allowedTools, []);
});

test('evaluatePermission and buildClientCapabilities enforce default zero-tool policy', () => {
  const req = {
    sessionId: 's1',
    toolCall: { toolCallId: 'tc1', kind: 'execute' as const, title: 'Run shell', name: 'bash' },
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' as const },
    ],
  };

  const denied = evaluatePermission(req, []);
  assert.equal(denied.allowed, false);
  assert.deepEqual(denied.response, { outcome: { outcome: 'selected', optionId: 'deny' } });

  const allowed = evaluatePermission(req, ['execute']);
  assert.equal(allowed.allowed, true);
  assert.deepEqual(allowed.response, { outcome: { outcome: 'selected', optionId: 'allow' } });

  assert.deepEqual(buildClientCapabilities([]), {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    plan: {},
    session: { compaction: {}, notices: {}, cursors: {} },
  });
  assert.deepEqual(buildClientCapabilities(['read', 'search', 'fetch', 'view_image', 'web_search', 'subagent']), {
    fs: { readTextFile: true, writeTextFile: false },
    terminal: false,
    plan: {},
    session: { compaction: {}, notices: {}, cursors: {} },
  });
});

test('ConversationLoop detaches >3s tool call to async, stays responsive, and continues on completion', async () => {
  const cfg = makeConfig({ ACP_ASYNC_THRESHOLD_MS: '80', ACP_ASYNC_NOTICE: '1' });
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const replies: Array<{ scopeId: string; text: string }> = [];
  let sessionCounter = 0;

  let releaseSlowTool!: () => void;
  const slowToolGate = new Promise<void>(resolve => {
    releaseSlowTool = resolve;
  });

  const mockDriver: AcpDriver = {
    async createSession(): Promise<AcpSessionHandle> {
      return { sessionId: `sess-${++sessionCounter}` };
    },
    async promptSession(
      sessionId: string,
      text: string,
      callbacks?: AcpPromptCallbacks,
    ): Promise<AcpPromptResult> {
      prompts.push({ sessionId, text });
      if (text.includes('异步后台任务完成通知')) {
        return {
          outputText: '后台任务已完成，最终结果是 42。',
          stopReason: 'end_turn',
          toolCalls: [],
        };
      }
      if (text.includes('\n内容: 慢工具任务')) {
        callbacks?.onToolCall?.({
          toolCallId: 'tool-slow-1',
          title: 'slow_query',
          kind: 'fetch',
          status: 'in_progress',
        });
        await slowToolGate;
        callbacks?.onToolCall?.({
          toolCallId: 'tool-slow-1',
          title: 'slow_query',
          kind: 'fetch',
          status: 'completed',
        });
        return {
          outputText: '慢工具原始数据: 42',
          stopReason: 'end_turn',
          toolCalls: [{ toolCallId: 'tool-slow-1', title: 'slow_query', kind: 'fetch', status: 'completed' }],
        };
      }
      return {
        outputText: '已收到普通消息：' + text.split('\n').at(-1),
        stopReason: 'end_turn',
        toolCalls: [],
      };
    },
    async cancelSession() {},
    async closeSession() {},
    async stop() {},
  };

  const reactions: Array<{ scopeId: string; messageId: string; active: boolean }> = [];
  const loop = new ConversationLoop(
    '100000001',
    100000005,
    mockDriver,
    cfg.bridge,
    async (scopeId, text) => {
      replies.push({ scopeId, text });
      return `out-${replies.length}`;
    },
    {
      setPendingReaction: async (scopeId, messageId, active) => {
        reactions.push({ scopeId, messageId, active });
      },
    },
  );

  loop.recordPassiveMessage(makeInbound({ messageId: '10', isAtBot: false, text: '先随便聊一句', directText: '先随便聊一句' }));
  loop.enqueueInbound(makeInbound({ messageId: '11', text: '慢工具任务', directText: '慢工具任务' }));

  await new Promise(resolve => setTimeout(resolve, 140));
  assert.ok(!replies.some(r => r.text.includes('转为后台异步') || r.text.includes('[T1]')));
  assert.deepEqual(reactions, [{ scopeId: '100000001', messageId: '11', active: true }]);

  loop.enqueueInbound(makeInbound({ messageId: '12', text: '/status', directText: '/status' }));
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.ok(replies.some(r => r.text.includes('内容: /status')));

  releaseSlowTool();
  await loop.drain();

  assert.ok(replies.some(r => r.text.includes('后台任务已完成，最终结果是 42')));
  assert.ok(prompts.some(p => p.text.includes('异步后台任务完成通知')));
  assert.deepEqual(reactions, [
    { scopeId: '100000001', messageId: '11', active: true },
    { scopeId: '100000001', messageId: '11', active: false },
  ]);
  await loop.stop();
});

test('a detached group turn cannot answer another turn’s queued or already answered trigger', { timeout: 6000 }, async t => {
  const original = makeInbound({ messageId: '101', text: '慢请求甲', directText: '慢请求甲' });
  const quoted = makeInbound({ messageId: '102', text: '乙的引用背景', directText: '乙的引用背景', isAtBot: false });
  const followUp = makeInbound({ messageId: '103', userId: 100000008, text: '并发的新问题乙', directText: '并发的新问题乙', replyToMsgId: quoted.messageId });
  const { groupId, botId } = original;
  const store = new ChatContextStore({ botId });
  const mapper = store.getMapper(groupId);
  const outbound: Array<{ text: string; replyTo?: string }> = [];
  const mcp = new ChatMcpServer(store, {
    async sendSegments({ summaryText, replyToMsgId }) {
      outbound.push({ text: summaryText, replyTo: replyToMsgId });
      return { sent: true, messageId: String(200 + outbound.length) };
    },
    sendFile: async () => ({ sent: false }),
    sendForwardBundle: async () => ({ sent: false }),
  });
  const declarations = new Map<string, AcpMcpServerDeclaration>();
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  };
  const mainStarted = deferred();
  const allowSearch = deferred();
  const searchFinished = deferred();
  const branchClosed = deferred();
  const prompts: string[] = [];
  const recallQueries: string[] = [];
  const sendResults: Array<{ isError: boolean; content: { text: string }[] }> = [];
  let searchText = '';

  const call = async (id: string, name: string, args: object) => {
    const headers = Object.fromEntries(declarations.get(id)!.headers.map(header => [header.name, header.value]));
    const response = await mcp.handleRpcEnvelope({
      authorization: headers.Authorization, sessionToken: headers['X-Susuro-Session'],
      rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    return (response.body as { result: (typeof sendResults)[number] }).result;
  };
  const send = async (id: string, text: string, replyRef?: string) => {
    const result = await call(id, 'send_message', { reply_to_msg_ref: replyRef, segments: [{ type: 'text', text }] });
    sendResults.push(result);
  };
  const driver: AcpDriver = {
    async createSession(options) {
      const id = String(declarations.size + 1);
      declarations.set(id, options!.mcpServers![0]!);
      return { sessionId: id };
    },
    async promptSession(id, prompt, callbacks) {
      prompts.push(prompt);
      if (prompt.includes('异步后台任务完成通知')) return { outputText: '', stopReason: 'end_turn', toolCalls: [] };
      if (id === '1') {
        callbacks?.onToolCall?.({ toolCallId: 'search', title: 'search_chat_messages', status: 'in_progress' });
        mainStarted.resolve();
        await allowSearch.promise;
        const search = await call(id, 'search_chat_messages', { source: 'recent', limit: 9 });
        searchText = search.content[0]!.text;
        await send(id, '抢答排队中的乙', mapper.toMsgRef(followUp.messageId!));
        searchFinished.resolve();
        await branchClosed.promise;
        await send(id, '再次抢答乙', mapper.toMsgRef(followUp.messageId!));
        await send(id, '甲的回复');
        throw new Error('ACP stopped after the confirmed reply');
      }
      await send(id, '分支试图回答甲', mapper.toMsgRef(original.messageId!));
      await send(id, '乙的回复');
      return { outputText: '', stopReason: 'end_turn', toolCalls: [] };
    },
    async cancelSession() {},
    async closeSession(id) { if (id === '2') branchClosed.resolve(); },
    async stop() {},
  };
  const loop = new ConversationLoop(groupId, botId, driver, makeConfig().bridge, async () => undefined, {
    chatMcp: mcp, contextStore: store, mapper,
    recallMemory: async ({ query }) => { recallQueries.push(query); return null; },
  });
  t.after(async () => {
    allowSearch.resolve();
    branchClosed.resolve();
    await loop.stop();
    await mcp.stop();
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });

  loop.recordPassiveMessage(quoted);
  store.recordInbound(original);
  loop.enqueueInbound(original);
  await mainStarted.promise;
  store.recordInbound(followUp);
  loop.enqueueInbound(followUp);
  loop.enqueueInbound({ ...followUp });
  allowSearch.resolve();
  await searchFinished.promise;
  assert.match(searchText, /并发的新问题乙/u);
  assert.equal(sendResults[0]?.isError, true);
  assert.equal(outbound.length, 0);

  t.mock.timers.tick(81);
  await loop.drain();
  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /只处理触发消息 m\d+[\s\S]*乙的引用背景[\s\S]*并发的新问题乙/u);
  assert.doesNotMatch(prompts[1]!, /慢请求甲|近期会话上下文|后台状态/u);
  assert.match(recallQueries[1]!, /并发的新问题乙 乙的引用背景/u);
  assert.doesNotMatch(recallQueries[1]!, /慢请求甲/u);
  assert.deepEqual(sendResults.map(result => result.isError), [true, true, false, true, false]);
  assert.deepEqual(outbound, [
    { text: '乙的回复', replyTo: followUp.messageId },
    { text: '甲的回复', replyTo: original.messageId },
  ]);
});

test('async continuation uses the original actor’s current permissions and the existing primary thread', async () => {
  const cfg = makeConfig({ HIGH_PRIV_QQ_SET: '100000004' });
  const scopeId = '100000001';
  const permission = new PermissionEngine({
    get: () => cfg,
    getEffectiveGroupConfig: () => ({ ...cfg, scopeId, readOnly: false }),
  });
  const admin = makeInbound({ userId: 100000004, trust: 'NORMAL', messageId: 'admin-source' });
  const member = makeInbound({ userId: 100000003, trust: 'HIGH', messageId: 'member-source' });
  const turns: Array<{ id: string; text: string; instructions?: string }> = [];
  const modes: string[] = [];
  let created = 0;
  const loop = new ConversationLoop(scopeId, admin.botId, {
    async createSession() { return { sessionId: 'shared-' + ++created }; },
    async setSessionMode(_id, mode) { modes.push(mode); },
    async promptSession(id, text, options) {
      turns.push({ id, text, instructions: options?.turnInstructions });
      return { outputText: '', stopReason: 'end_turn', toolCalls: [] };
    },
    async cancelSession() {}, async closeSession() {}, async stop() {},
  }, cfg.bridge, async () => undefined, { permission });
  const resume = () => loop['handleAsyncCompleted']({
    kind: 'async_completed', taskId: 'T1', triggerInbound: admin, actor: { scopeId, userId: admin.userId },
    ranOnPrimary: true, detachTurnSeq: 0, sentViaMcp: 0, allowSilentSkip: false, toolCalls: [],
  });
  try {
    loop.enqueueInbound(admin);
    await loop.drain();
    loop.enqueueInbound(member);
    await loop.drain();
    await resume();
    permission.resolveRole = () => 'member';
    await resume();
    assert.deepEqual(turns.map(turn => turn.id), Array(4).fill('shared-1'));
    assert.deepEqual(turns.map(turn => turn.instructions?.includes('高权限对话：是')), [true, false, true, false]);
    assert.match(turns[2]!.text, /异步后台任务完成通知/u);
    assert.match(turns[3]!.instructions ?? '', /高权限对话：否/u);
    assert.deepEqual(modes, ['agent-full-access', 'read-only', 'agent-full-access', 'read-only']);
    for (const turn of turns) assert.doesNotMatch(turn.text, /高权限对话|【自我认知】/u);
  } finally {
    await loop.stop();
  }
});

test('restricted admin has no shell or management promise and a cancelled elevated turn cannot be reused', async () => {
  const cfg = makeConfig({ HIGH_PRIV_QQ_SET: '100000004' });
  const scopeId = '100000001';
  const permission = new PermissionEngine({
    get: () => cfg,
    getEffectiveGroupConfig: () => ({ ...cfg, scopeId, readOnly: false }),
  });
  const basePermissions = permission.resolvePermissions.bind(permission);
  let restricted = true;
  permission.resolvePermissions = actor => {
    const resolved = basePermissions(actor);
    return restricted
      ? { ...resolved, allowedTools: [], toolGroups: { ...resolved.toolGroups, admin: false, admin_tasks: false, codex_shell: false } }
      : resolved;
  };
  const modes: string[] = [];
  const policies: string[] = [];
  const closed: string[] = [];
  let notifyStarted!: () => void;
  const started = new Promise<void>(resolve => { notifyStarted = resolve; });
  const loop = new ConversationLoop(scopeId, 100000005, {
    async createSession() { return { sessionId: 'chat' }; },
    async setSessionMode(_id, mode) { modes.push(mode); },
    async promptSession(_id, _text, options, signal) {
      policies.push(options?.turnInstructions ?? '');
      if (policies.length === 2) {
        notifyStarted();
        await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }));
        signal!.throwIfAborted();
      }
      return { outputText: '', stopReason: 'end_turn', toolCalls: [] };
    },
    async cancelSession() {}, async closeSession(id) { closed.push(id); }, async stop() {},
  }, cfg.bridge, async () => undefined, { permission });
  try {
    loop.enqueueInbound(makeInbound());
    await loop.drain();
    assert.match(policies[0]!, /高权限对话：是[\s\S]*禁止管理员操作[\s\S]*禁止原生命令/u);
    assert.deepEqual(modes, []);
    restricted = false;
    loop.enqueueInbound(makeInbound());
    await started;
    assert.equal(loop.getInspectionSnapshot().primarySession?.boundRole, 'admin');
    assert.equal(await loop.cancelActiveTurn(), true);
    await loop.drain();
    assert.deepEqual(modes, ['agent-full-access', 'read-only']);
    assert.deepEqual(closed, ['chat']);
    assert.equal(loop.getStatus().hasPrimarySession, false);
  } finally {
    await loop.stop();
  }
});

test('a failed admin prompt restores the mode, and a failed downgrade retires the unsafe session', async () => {
  const cfg = makeConfig({ HIGH_PRIV_QQ_SET: '100000004' });
  const scopeId = '100000001';
  const permission = new PermissionEngine({
    get: () => cfg,
    getEffectiveGroupConfig: () => ({ ...cfg, scopeId, readOnly: false }),
  });
  const modes: string[] = [];
  const prompts: string[] = [];
  const closed: string[] = [];
  let created = 0;
  const loop = new ConversationLoop(scopeId, 100000005, {
    async createSession() { return { sessionId: 'chat-' + ++created }; },
    async setSessionMode(_id, mode) {
      modes.push(mode);
      if (mode === 'read-only' && prompts.length === 2) throw new Error('Simulated reset failure');
    },
    async promptSession(id) {
      prompts.push(id);
      if (prompts.length === 1) throw new Error('Simulated prompt failure');
      return { outputText: '', stopReason: 'end_turn', toolCalls: [] };
    },
    async cancelSession() {}, async closeSession(id) { closed.push(id); }, async stop() {},
  }, cfg.bridge, async () => undefined, { permission });
  try {
    loop.enqueueInbound(makeInbound());
    await loop.drain();
    assert.deepEqual(modes, ['agent-full-access', 'read-only']);
    assert.equal(loop.getInspectionSnapshot().primarySession?.boundRole, undefined);
    loop.enqueueInbound(makeInbound());
    await loop.drain();
    assert.equal(loop.getStatus().hasPrimarySession, false);
    assert.deepEqual(closed, ['chat-1']);
    loop.enqueueInbound(makeInbound({ userId: 100000003 }));
    await loop.drain();
    assert.deepEqual(prompts, ['chat-1', 'chat-1', 'chat-2']);
    assert.deepEqual(modes, ['agent-full-access', 'read-only', 'agent-full-access', 'read-only']);
  } finally {
    await loop.stop();
  }
});

for (const method of ['cancelActiveTurn', 'stop'] as const) {
  test(`ConversationLoop ${method} aborts an isolated async continuation`, { timeout: 3000 }, async () => {
    const botId = 1;
    const scopeId = String(2);
    const inbound = makeInbound({
      groupId: scopeId, botId, userId: 3, mentionedUserIds: [botId], messageId: 'test-message',
    });
    const config = makeConfig({ QQ_BOT_ID: String(botId), QQ_GROUP_IDS: scopeId });
    const sessionId = 'isolated-continuation';
    let notifyStarted!: (signal: AbortSignal | undefined) => void;
    const started = new Promise<AbortSignal | undefined>(resolve => { notifyStarted = resolve; });
    let finishPrompt!: () => void;
    const finish = new Promise<void>(resolve => { finishPrompt = resolve; });
    const cancelled: string[] = [];
    const closed: string[] = [];
    const replies: string[] = [];
    const mockDriver: AcpDriver = {
      async createSession() { return { sessionId }; },
      async promptSession(_id, _prompt, _callbacks, signal) {
        notifyStarted(signal);
        await finish;
        return { outputText: 'Late reply', stopReason: 'end_turn', toolCalls: [] };
      },
      async cancelSession(id) { cancelled.push(id); },
      async closeSession(id) { closed.push(id); },
      async stop() {},
    };
    const loop = new ConversationLoop(scopeId, botId, mockDriver, config.bridge, async (_scope, text) => {
      replies.push(text);
      return 'sent';
    });
    const continuation = loop['handleAsyncCompleted']({
      kind: 'async_completed', taskId: 'test-task', triggerInbound: inbound, ranOnPrimary: false,
      detachTurnSeq: 0, sentViaMcp: 0, allowSilentSkip: false, toolCalls: [],
      wakeWord: { word: 'test', persona: 'Test assistant' },
    });
    try {
      const signal = await Promise.race([started, continuation.then(() => undefined)]);
      assert.ok(signal);
      if (method === 'cancelActiveTurn') {
        assert.equal(await loop.cancelActiveTurn(), true);
        assert.deepEqual(cancelled, [sessionId]);
      } else {
        await loop.stop();
      }
      assert.equal(signal.aborted, true);
    } finally {
      finishPrompt();
      await continuation;
      await loop.stop();
    }
    assert.deepEqual(replies, []);
    assert.deepEqual(closed, [sessionId]);
    assert.equal(await loop.cancelActiveTurn(), false);
  });
}

test('ConversationLoops for different groups run independently without blocking each other', async () => {
  const cfg = makeConfig({ ACP_ASYNC_THRESHOLD_MS: '5000' });
  const finishedOrder: string[] = [];
  let releaseG1!: () => void;
  const g1Gate = new Promise<void>(resolve => {
    releaseG1 = resolve;
  });

  const mockDriver: AcpDriver = {
    async createSession(): Promise<AcpSessionHandle> {
      return { sessionId: `s-${Math.random()}` };
    },
    async promptSession(_sessionId: string, text: string): Promise<AcpPromptResult> {
      if (text.includes('群1消息')) {
        await g1Gate;
        return { outputText: '群1完成', stopReason: 'end_turn', toolCalls: [] };
      }
      return { outputText: '群2完成', stopReason: 'end_turn', toolCalls: [] };
    },
    async cancelSession() {},
    async closeSession() {},
    async stop() {},
  };

  const loop1 = new ConversationLoop('100000001', 100000005, mockDriver, cfg.bridge, async (scopeId, text) => {
    finishedOrder.push(`${scopeId}:${text}`);
    return '1';
  });
  const loop2 = new ConversationLoop('123456', 100000005, mockDriver, cfg.bridge, async (scopeId, text) => {
    finishedOrder.push(`${scopeId}:${text}`);
    return '2';
  });

  loop1.enqueueInbound(makeInbound({ groupId: '100000001', text: '群1消息', directText: '群1消息' }));
  loop2.enqueueInbound(makeInbound({ groupId: '123456', text: '群2消息', directText: '群2消息' }));

  await loop2.drain();
  assert.deepEqual(finishedOrder, ['123456:群2完成']);

  releaseG1();
  await loop1.drain();
  assert.deepEqual(finishedOrder, ['123456:群2完成', '100000001:群1完成']);

  await Promise.all([loop1.stop(), loop2.stop()]);
});

test('ConversationLoop uses sandbox cwd and silently suppresses NO_REPLY on proactive turns', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-loop-infra-'));
  try {
    const cfgSvc = new ConfigService({
      baseDir: tmpDir,
      configPath: path.join(tmpDir, 'nonexistent.toml'),
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
      },
    });
    const sandbox = new SandboxManager(() => cfgSvc.get().sandbox);
    const createdOptions: AcpSessionCreateOptions[] = [];
    const sentReplies: string[] = [];

    const mockDriver: AcpDriver = {
      async createSession(options?: AcpSessionCreateOptions): Promise<AcpSessionHandle> {
        createdOptions.push(options ?? {});
        return { sessionId: 'sess-sbx-1' };
      },
      async promptSession(): Promise<AcpPromptResult> {
        return { outputText: 'NO_REPLY', stopReason: 'end_turn', toolCalls: [] };
      },
      async cancelSession() {},
      async closeSession() {},
      async stop() {},
    };

    const loop = new ConversationLoop(
      '100000001',
      100000005,
      mockDriver,
      cfgSvc.get().bridge,
      async (_scope, text) => {
        sentReplies.push(text);
        return 'out-1';
      },
      { sandbox },
    );

    loop.enqueueInbound(
      makeInbound({ isAtBot: false, text: '随便感叹一下', directText: '随便感叹一下' }),
      { allowSilentSkip: true },
    );
    await loop.drain();

    assert.equal(createdOptions.length, 1);
    assert.match(createdOptions[0]!.cwd ?? '', /s_[a-f0-9]{12}[\\/]workspace$/u);
    assert.equal(sentReplies.length, 0);
    await loop.stop();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('a persona wake stays in an isolated ACP session and can end silently', async () => {
  const calls: { id: string; text: string }[] = [];
  const replies: string[] = [];
  const closed: string[] = [];
  let seq = 0;
  const driver: AcpDriver = {
    async createSession() { return { sessionId: String(++seq) }; },
    async promptSession(id, text) {
      calls.push({ id, text });
      return { outputText: id === '2' ? 'NO_REPLY' : '已收到', stopReason: 'end_turn', toolCalls: [] };
    },
    async cancelSession() {},
    async closeSession(id) { closed.push(id); },
    async stop() {},
  };
  const loop = new ConversationLoop('100000001', 100000005, driver, makeConfig().bridge, async (_scope, text) => {
    replies.push(text);
    return String(replies.length);
  });
  loop.enqueueInbound(makeInbound());
  await loop.drain();
  loop.enqueueInbound(makeInbound({ text: '和苏苏洛医生聊过', directText: '和苏苏洛医生聊过', isAtBot: false }), {
    nameMention: true, allowSilentSkip: true, wakeWord: { word: '苏苏洛医生', persona: '本轮使用科普人设' },
  });
  await loop.drain();
  loop.enqueueInbound(makeInbound());
  await loop.drain();
  assert.deepEqual(calls.map(call => call.id), ['1', '2', '1']);
  assert.match(calls[1]!.text, /先判断是否在叫你/u);
  assert.match(calls[1]!.text, /本轮使用科普人设/u);
  assert.doesNotMatch(calls[2]!.text, /本轮使用科普人设/u);
  assert.deepEqual(replies, ['已收到', '已收到']);
  assert.deepEqual(closed, ['2']);
  await loop.stop();
});

test('ConversationLoop injects proactive memory recall with sanitization, dedup, and graceful degradation when absent, disabled, failing, or timed out', async () => {
  const cfg = makeConfig();
  const baseEffective = new ConfigService({ env: { ONEBOT_URL: 'ws://127.0.0.1:3001/', QQ_BOT_ID: '100000005' } })
    .getEffectiveGroupConfig('100000001');

  // 1 & 2. Injects sanitized memory + deduplicates identical memory on continuing primary session
  const prompts1: string[] = [];
  const recallRequests: MemoryRecallContextRequest[] = [];
  let memoryPayload = '相关历史情景：\n- 成员 @100000004（QQ:100000004）曾在群 100000001 聊过显卡行情';
  const driver1: AcpDriver = {
    async createSession() { return { sessionId: 's1' }; },
    async promptSession(_id, text) {
      prompts1.push(text);
      return { outputText: 'ok', stopReason: 'end_turn', toolCalls: [] };
    },
    async cancelSession() {},
    async closeSession() {},
    async stop() {},
  };
  const loop1 = new ConversationLoop(
    '100000001',
    100000005,
    driver1,
    cfg.bridge,
    async () => 'r1',
    {
      mapper: new OpaqueIdMapper('100000001', 100000005),
      recallMemory: async req => {
        recallRequests.push(req);
        return { formattedSection: memoryPayload, hitCount: 1, mode: 'semantic' };
      },
    },
  );
  loop1.enqueueInbound(makeInbound({ text: '显卡最近什么价格', directText: '显卡最近什么价格' }));
  await loop1.drain();
  assert.equal(recallRequests.length, 1);
  assert.match(prompts1[0]!, /\[群聊长期记忆参考\]/u);
  assert.doesNotMatch(prompts1[0]!, /100000004/u);
  assert.doesNotMatch(prompts1[0]!, /100000001/u);

  // Identical memory on next turn in same primary session is deduplicated
  loop1.enqueueInbound(makeInbound({ text: '追问一句', directText: '追问一句' }));
  await loop1.drain();
  assert.doesNotMatch(prompts1[1]!, /\[群聊长期记忆参考\]/u);

  // Changed memory on third turn is injected again
  memoryPayload = '群内黑话与梗：\n- 「卡皇」：指旗舰显卡';
  loop1.enqueueInbound(makeInbound({ text: '那卡皇呢', directText: '那卡皇呢' }));
  await loop1.drain();
  assert.match(prompts1[2]!, /\[群聊长期记忆参考\]/u);
  assert.match(prompts1[2]!, /卡皇/u);
  await loop1.stop();

  // 3. Memory module absent (no recallMemory hook)
  const promptsAbsent: string[] = [];
  const loopAbsent = new ConversationLoop(
    '100000001',
    100000005,
    {
      async createSession() { return { sessionId: 's-absent' }; },
      async promptSession(_id, text) {
        promptsAbsent.push(text);
        return { outputText: 'ok', stopReason: 'end_turn', toolCalls: [] };
      },
      async cancelSession() {},
      async closeSession() {},
      async stop() {},
    },
    cfg.bridge,
    async () => 'r-absent',
  );
  loopAbsent.enqueueInbound(makeInbound({ text: '你好' }));
  await loopAbsent.drain();
  assert.equal(promptsAbsent.length, 1);
  assert.doesNotMatch(promptsAbsent[0]!, /\[群聊长期记忆参考\]/u);
  await loopAbsent.stop();

  // 4. Disabled per-scope (memoryRecallEnabled = false): provider is never called
  let disabledCalls = 0;
  const promptsDisabled: string[] = [];
  const loopDisabled = new ConversationLoop(
    '100000001',
    100000005,
    {
      async createSession() { return { sessionId: 's-dis' }; },
      async promptSession(_id, text) {
        promptsDisabled.push(text);
        return { outputText: 'ok', stopReason: 'end_turn', toolCalls: [] };
      },
      async cancelSession() {},
      async closeSession() {},
      async stop() {},
    },
    cfg.bridge,
    async () => 'r-dis',
    {
      getEffectiveConfig: () => ({
        ...baseEffective,
        firewall: { ...baseEffective.firewall, memoryRecallEnabled: false },
      }),
      recallMemory: async () => {
        disabledCalls += 1;
        return { formattedSection: 'should-not-appear', hitCount: 1 };
      },
    },
  );
  loopDisabled.enqueueInbound(makeInbound({ text: '关闭召回测试' }));
  await loopDisabled.drain();
  assert.equal(disabledCalls, 0);
  assert.doesNotMatch(promptsDisabled[0]!, /\[群聊长期记忆参考\]/u);
  await loopDisabled.stop();

  // 5. Throwing & timed-out recall providers degrade silently without blocking replies
  const promptsDegraded: string[] = [];
  let mode: 'throw' | 'hang' = 'throw';
  const loopDegraded = new ConversationLoop(
    '100000001',
    100000005,
    {
      async createSession() { return { sessionId: 's-deg' }; },
      async promptSession(_id, text) {
        promptsDegraded.push(text);
        return { outputText: 'ok', stopReason: 'end_turn', toolCalls: [] };
      },
      async cancelSession() {},
      async closeSession() {},
      async stop() {},
    },
    cfg.bridge,
    async () => 'r-deg',
    {
      memoryRecallTimeoutMs: 40,
      recallMemory: async () => {
        if (mode === 'throw') throw new Error('sqlite busy');
        await new Promise(resolve => {
          const t = setTimeout(resolve, 400);
          t.unref();
        });
        return { formattedSection: 'too late', hitCount: 1 };
      },
    },
  );
  loopDegraded.enqueueInbound(makeInbound({ text: '异常处理测试' }));
  await loopDegraded.drain();
  mode = 'hang';
  loopDegraded.enqueueInbound(makeInbound({ text: '超时降级测试' }));
  await loopDegraded.drain();
  assert.equal(promptsDegraded.length, 2);
  assert.doesNotMatch(promptsDegraded[0]!, /\[群聊长期记忆参考\]/u);
  assert.doesNotMatch(promptsDegraded[1]!, /\[群聊长期记忆参考\]/u);
  await loopDegraded.stop();
});


test('ConversationLoop shows and clears pending reaction on slow wake-word work turns and explicit mentions while skipping NO_REPLY casual mentions, fast turns, and ambient turns', async () => {
  const cfg = makeConfig({ ACP_ASYNC_THRESHOLD_MS: '60', ACP_ASYNC_MODE: 'tool' });
  const reactions: Array<{ scopeId: string; messageId: string; active: boolean }> = [];
  let scenario: 'wake_work' | 'wake_silent' | 'fast' | 'explicit_think' | 'ambient' = 'wake_work';

  const driver: AcpDriver = {
    async createSession() { return { sessionId: 's-wake-react' }; },
    async promptSession(_id, _text, callbacks) {
      if (scenario === 'wake_work') {
        callbacks?.onToolCall?.({
          toolCallId: 'tc-work-1',
          title: 'search_chat_messages',
          kind: 'search',
          status: 'in_progress',
        });
        await new Promise(resolve => {
          const t = setTimeout(resolve, 15);
          t.unref();
        });
        callbacks?.onToolCall?.({
          toolCallId: 'tc-work-1',
          title: 'search_chat_messages',
          kind: 'search',
          status: 'completed',
        });
        await new Promise(resolve => {
          const t = setTimeout(resolve, 100);
          t.unref();
        });
        return { outputText: '汇总结果如下', stopReason: 'end_turn', toolCalls: [] };
      }
      if (scenario === 'wake_silent') {
        await new Promise(resolve => {
          const t = setTimeout(resolve, 120);
          t.unref();
        });
        return { outputText: 'NO_REPLY', stopReason: 'end_turn', toolCalls: [] };
      }
      if (scenario === 'fast') {
        return { outputText: '早安', stopReason: 'end_turn', toolCalls: [] };
      }
      if (scenario === 'explicit_think') {
        await new Promise(resolve => {
          const t = setTimeout(resolve, 120);
          t.unref();
        });
        return { outputText: '收到@', stopReason: 'end_turn', toolCalls: [] };
      }
      await new Promise(resolve => {
        const t = setTimeout(resolve, 120);
        t.unref();
      });
      return { outputText: 'NO_REPLY', stopReason: 'end_turn', toolCalls: [] };
    },
    async cancelSession() {},
    async closeSession() {},
    async stop() {},
  };

  const loop = new ConversationLoop(
    '100000001',
    100000005,
    driver,
    cfg.bridge,
    async () => 'out-wake-react',
    {
      setPendingReaction: async (scopeId, messageId, active) => {
        reactions.push({ scopeId, messageId, active });
      },
    },
  );

  // 1. Slow wake-word turn that invokes a work tool (>60ms total, tool <20ms so no async detach)
  scenario = 'wake_work';
  loop.enqueueInbound(
    makeInbound({ messageId: 'w-work', text: '苏苏洛看看今天聊了什么', directText: '苏苏洛看看今天聊了什么', isAtBot: false }),
    { nameMention: true, allowSilentSkip: true, wakeWord: { word: '苏苏洛' } },
  );
  await loop.drain();
  assert.deepEqual(reactions, [
    { scopeId: '100000001', messageId: 'w-work', active: true },
    { scopeId: '100000001', messageId: 'w-work', active: false },
  ]);

  // 2. Casual wake-word turn with zero work tools ending in NO_REPLY triggers zero reaction calls
  scenario = 'wake_silent';
  loop.enqueueInbound(
    makeInbound({ messageId: 'w-silent', text: '可惜了，苏苏洛今天才上线', directText: '可惜了，苏苏洛今天才上线', isAtBot: false }),
    { nameMention: true, allowSilentSkip: true, wakeWord: { word: '苏苏洛' } },
  );
  await loop.drain();
  assert.equal(reactions.length, 2);

  // 3. Fast explicit/@ turn (<60ms) triggers zero reaction calls
  scenario = 'fast';
  loop.enqueueInbound(
    makeInbound({ messageId: 'w-fast', text: '苏苏洛早', directText: '苏苏洛早', isAtBot: true }),
    { allowSilentSkip: false },
  );
  await loop.drain();
  assert.equal(reactions.length, 2);

  // 4. Slow explicit @Bot turn (>60ms thinking, 0 tools) shows & clears reaction
  scenario = 'explicit_think';
  loop.enqueueInbound(
    makeInbound({ messageId: 'at-slow', text: '总结一下', directText: '总结一下', isAtBot: true }),
    { allowSilentSkip: false },
  );
  await loop.drain();
  assert.deepEqual(reactions.slice(2), [
    { scopeId: '100000001', messageId: 'at-slow', active: true },
    { scopeId: '100000001', messageId: 'at-slow', active: false },
  ]);

  // 5. Slow unsolicited ambient turn (>60ms, nameMention=false) triggers zero reaction calls
  scenario = 'ambient';
  loop.enqueueInbound(
    makeInbound({ messageId: 'a-slow', text: '群里大家怎么看', directText: '群里大家怎么看', isAtBot: false }),
    { nameMention: false, allowSilentSkip: true },
  );
  await loop.drain();
  assert.equal(reactions.length, 4);

  await loop.stop();
});

test('ContextBuffer detects group chaos and adapts reply_to_msg_ref plan on interleaved and concurrent turns', () => {
  const scopeId = '100000001';
  const baseTs = Date.now();
  const mapper = new OpaqueIdMapper(scopeId, 100000005);
  const buffer = new ContextBuffer(scopeId, 100000005, makeConfig().bridge, mapper);

  // 1. Calm single-line turn -> low chaos, default leave reply_to_msg_ref empty
  const calmMsg = makeInbound({
    groupId: scopeId,
    userId: 100000004,
    messageId: '301',
    text: '@Susuro 今天天气怎么样',
    directText: '今天天气怎么样',
    isAtBot: true,
    ts: baseTs,
  });
  buffer.appendUser(calmMsg, '群友A');
  const calmPrompt = buffer.formatInboundPrompt(calmMsg, { fullSnapshot: false }).prompt;
  assert.match(calmPrompt, /当前对话混乱度: 低/u);
  assert.match(calmPrompt, /触发后插队 0 条.*1 人发言 \/ 1 人向你提问/u);
  assert.match(calmPrompt, /日常接话默认不填 reply_to_msg_ref/u);

  // 2. Intervening messages + another user concurrently @-ing the bot -> high chaos, requires reply_to_msg_ref & compact/bundle plan
  const cutIn1 = makeInbound({
    groupId: scopeId,
    userId: 100000008,
    messageId: '302',
    text: '@Susuro 总结一下我的发言',
    directText: '总结一下我的发言',
    isAtBot: true,
    ts: baseTs + 2_000,
  });
  const cutIn2 = makeInbound({
    groupId: scopeId,
    userId: 100000009,
    messageId: '303',
    text: '哈哈我也刚想问',
    directText: '哈哈我也刚想问',
    mentionedUserIds: [],
    isAtBot: false,
    ts: baseTs + 3_000,
  });
  buffer.appendUser(cutIn1, '群友B');
  buffer.appendUser(cutIn2, '群友C');

  const chaoticPrompt = buffer.formatInboundPrompt(calmMsg, { fullSnapshot: false }).prompt;
  const calmMsgRef = mapper.toMsgRef('301');
  assert.match(chaoticPrompt, /当前对话混乱度: 高/u);
  assert.match(chaoticPrompt, /触发后插队 2 条.*3 人发言 \/ 2 人向你提问/u);
  assert.match(chaoticPrompt, new RegExp(`首条 send_message 必须填写 reply_to_msg_ref="${calmMsgRef}"`, 'u'));
  assert.match(chaoticPrompt, /send_forward_bundle/u);

  // 3. Async continuation with missed messages since detach -> explicitly enforces reply_to_msg_ref
  const asyncPrompt = buffer.formatAsyncContinuation({
    taskId: 'T9',
    triggerInbound: calmMsg,
    toolCalls: [],
    outputText: '查到了',
    missedSinceDetach: [{
      seq: 99,
      messageId: '302',
      userId: 100000008,
      displayName: '群友B',
      role: 'user',
      text: '插队消息',
      ts: baseTs + 2_000,
    }],
  });
  assert.match(asyncPrompt, /\[群聊回复计划\]/u);
  for (const current of [calmPrompt, chaoticPrompt, asyncPrompt]) {
    assert.ok(current.includes(GROUP_SHORT_REPLY_GUIDANCE));
    assert.doesNotMatch(current, /拆成 2～3|收敛为 1～2|带引用导语/u);
  }
  assert.match(asyncPrompt, new RegExp(`新增 1 条消息，首条 send_message 必须填写 reply_to_msg_ref="${calmMsgRef}"`, 'u'));
});

test('private ContextBuffer enforces 48h window, 40-message cap, 12-message 7d fallback, and gap dividers', () => {
  const config = makeConfig().bridge;
  const scopeId = 'private:100000004';
  const botId = 100000005;
  const mapper = new OpaqueIdMapper(scopeId, botId);
  const buffer = new ContextBuffer(scopeId, botId, config, mapper);
  const now = Date.UTC(2026, 11, 8, 5, 45, 0); // 13:45 CST

  // Populate 45 messages inside last 24h -> fullSnapshot should cap at 40 (dropping oldest 5)
  for (let i = 1; i <= 45; i++) {
    buffer.appendUser(makeInbound({
      groupId: scopeId,
      messageId: `p-${i}`,
      text: `最近消息-${i}`,
      directText: `最近消息-${i}`,
      ts: now - (46 - i) * 60_000,
    }), '私聊好友');
  }
  const triggerRecent = makeInbound({
    groupId: scopeId,
    messageId: 'p-trigger',
    text: '最新提问',
    directText: '最新提问',
    ts: now,
  });
  buffer.appendUser(triggerRecent, '私聊好友');
  const recentPrompt = buffer.formatInboundPrompt(triggerRecent, {
    fullSnapshot: true,
    timezoneOffsetHours: 8,
  }).prompt;
  assert.ok(!recentPrompt.includes(': 最近消息-5\n'), 'should drop messages beyond 40 cap');
  assert.ok(recentPrompt.includes(': 最近消息-6\n'));
  assert.ok(recentPrompt.includes(': 最近消息-45'));
  assert.match(recentPrompt, /\[12-08 13:\d\d:\d\d m\d+\]/u);

  // Sparse overnight + multi-day history: 4 within 48h, 10 between 3d and 5d, 3 older than 8d
  const sparseBuffer = new ContextBuffer(scopeId, botId, config, new OpaqueIdMapper(scopeId, botId));
  const hour = 3_600_000;
  const day = 86_400_000;
  sparseBuffer.hydrateFromTimeline([
    { messageId: 'old-9d-1', kind: 'message', userId: 100000004, displayName: '私聊好友', text: '九天前消息1', ts: now - 9 * day },
    { messageId: 'old-9d-2', kind: 'message', userId: 100000004, displayName: '私聊好友', text: '九天前消息2', ts: now - 8 * day },
    ...Array.from({ length: 10 }, (_, idx) => ({
      messageId: `mid-${idx + 1}`,
      kind: idx % 2 === 0 ? 'message' : 'bot_reply',
      userId: idx % 2 === 0 ? 100000004 : botId,
      isBot: idx % 2 === 1,
      displayName: idx % 2 === 0 ? '私聊好友' : 'Susuro(Bot)',
      text: `三天前消息-${idx + 1}`,
      ts: now - 3 * day + idx * 60_000,
    })),
    { messageId: 'rec-1', kind: 'message', userId: 100000004, displayName: '私聊好友', text: '昨晚消息1', ts: now - 14 * hour },
    { messageId: 'rec-2', kind: 'bot_reply', userId: botId, isBot: true, displayName: 'Susuro(Bot)', text: '昨晚回复1', ts: now - 14 * hour + 30_000 },
    { messageId: 'rec-3', kind: 'message', userId: 100000004, displayName: '私聊好友', text: '昨晚消息2', ts: now - 12 * hour },
    { messageId: 'rec-recalled', kind: 'message', userId: 100000004, displayName: '私聊好友', text: '已撤回不应出现', ts: now - 11 * hour, recalled: true },
  ], now);

  const sparseTrigger = makeInbound({
    groupId: scopeId,
    messageId: 'rec-now',
    text: '昨晚那个继续吗？',
    directText: '昨晚那个继续吗？',
    ts: now,
  });
  sparseBuffer.appendUser(sparseTrigger, '私聊好友');

  const sparsePrompt = sparseBuffer.formatInboundPrompt(sparseTrigger, {
    fullSnapshot: true,
    timezoneOffsetHours: 8,
  }).prompt;
  // 3 messages inside 48h (< 12 minMessages), so 9 of the 10 3-day-old messages are backfilled to reach 12 total; >7d excluded.
  assert.ok(!sparsePrompt.includes('九天前消息1'));
  assert.ok(!sparsePrompt.includes('九天前消息2'));
  assert.ok(!sparsePrompt.includes(': 三天前消息-1\n'));
  assert.ok(sparsePrompt.includes(': 三天前消息-2\n'));
  assert.ok(sparsePrompt.includes(': 三天前消息-10'));
  assert.ok(sparsePrompt.includes('昨晚消息1'));
  assert.ok(sparsePrompt.includes('昨晚回复1'));
  assert.ok(sparsePrompt.includes('昨晚消息2'));
  assert.ok(!sparsePrompt.includes('已撤回不应出现'));
  assert.match(sparsePrompt, /--- 间隔 \d+ 天 \d+ 小时 ---/u);
  assert.match(sparsePrompt, /--- 间隔 12 小时 ---/u);
});

test('ConversationLoop cold-start hydrates private awareness history and retains idle sessions across privateSessionIdleMs', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-priv-loop-'));
  try {
    const scopeId = 'private:100000004';
    const botId = 100000005;
    const storageDir = path.join(tmpDir, 'awareness');
    const cfgSvc = new ConfigService({
      baseDir: tmpDir,
      configPath: path.join(tmpDir, 'nonexistent.toml'),
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: String(botId),
        QQ_PRIVATE_ENABLED: '1',
        ACP_SESSION_IDLE_MS: '60000',
        ACP_PRIVATE_SESSION_IDLE_MS: '14400000',
      },
    });
    const lastNightTs = Date.now() - 10 * 3_600_000;

    // Session 1: persist last night's conversation via AwarenessEngine and flush to disk
    const aw1 = new AwarenessEngine(cfgSvc, undefined, { storageDir });
    aw1.ingest(makeInbound({
      groupId: scopeId,
      userId: 100000004,
      messageId: '9001',
      text: '昨晚我们在讨论部署脚本迁移',
      directText: '昨晚我们在讨论部署脚本迁移',
      ts: lastNightTs,
    }));
    aw1.recordBotReply(scopeId, '9002', 100000004, '对，把 systemd 重启改成 bundle 同步', lastNightTs + 15_000);
    await aw1.flush();

    // Session 2: fresh AwarenessEngine + fresh ConversationLoop (simulates overnight restart)
    const aw2 = new AwarenessEngine(cfgSvc, undefined, { storageDir });
    const prompts: string[] = [];
    let sessionSeq = 0;
    const mockDriver: AcpDriver = {
      async createSession(): Promise<AcpSessionHandle> {
        return { sessionId: `sess-${++sessionSeq}` };
      },
      async promptSession(_sessionId: string, text: string): Promise<AcpPromptResult> {
        prompts.push(text);
        return { outputText: '好的', stopReason: 'end_turn', toolCalls: [] };
      },
      async cancelSession() {},
      async closeSession() {},
      async stop() {},
    };

    const cfg = cfgSvc.get();
    const loop = new ConversationLoop(scopeId, botId, mockDriver, cfg.bridge, async () => 'reply-1', {
      awareness: aw2,
      mapper: new OpaqueIdMapper(scopeId, botId),
    });

    const morningMsg = makeInbound({
      groupId: scopeId,
      userId: 100000004,
      messageId: '9003',
      text: '今天继续那个部署脚本吗？',
      directText: '今天继续那个部署脚本吗？',
      ts: lastNightTs + 10 * 3_600_000,
    });
    loop.enqueueInbound(morningMsg, {});
    await loop.drain();

    assert.equal(sessionSeq, 1);
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0]!.includes('昨晚我们在讨论部署脚本迁移'));
    assert.ok(prompts[0]!.includes('对，把 systemd 重启改成 bundle 同步'));
    assert.match(prompts[0]!.split('[当前触发消息')[0]!, /--- 间隔 \d+ 小时 ---/u);

    // Follow-up 1h later (> sessionIdleMs 60s, < privateSessionIdleMs 4h): reuses same session and injects anchor
    const laterMsg = makeInbound({
      groupId: scopeId,
      userId: 100000004,
      messageId: '9004',
      text: '那刚才说的检查过了吗？',
      directText: '那刚才说的检查过了吗？',
      ts: Date.now() + 3_600_000,
    });
    loop.enqueueInbound(laterMsg, {});
    await loop.drain();

    assert.equal(sessionSeq, 1, 'private session should stay alive under privateSessionIdleMs');
    assert.equal(prompts.length, 2);
    assert.ok(prompts[1]!.includes('今天继续那个部署脚本吗？'));
    await loop.stop();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('ConversationLoop keeps one private thread across a downgrade and restores read-only after an admin prompt', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-priv-switch-'));
  let perm: PermissionEngine | undefined;
  try {
    let currentRole: 'admin' | 'member' = 'admin';
    const scopeId = 'private:100000004';
    const botId = 100000005;
    const cfgSvc = new ConfigService({
      baseDir: tmpDir,
      configPath: path.join(tmpDir, 'nonexistent.toml'),
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: String(botId),
        QQ_PRIVATE_ENABLED: '1',
      },
    });
    perm = new PermissionEngine(cfgSvc);
    perm.resolveRole = () => currentRole;
    const sandbox = new SandboxManager(() => cfgSvc.get().sandbox, perm.audit);

    let seq = 0;
    const createdOpts: Array<AcpSessionCreateOptions | undefined> = [];
    const prompts: string[] = [];
    const modeChanges: string[] = [];
    const instructions: string[] = [];
    const threads: string[] = [];
    const closed: string[] = [];
    const mockDriver: AcpDriver = {
      async createSession(options?: AcpSessionCreateOptions): Promise<AcpSessionHandle> {
        createdOpts.push(options);
        return { sessionId: `priv-sess-${++seq}` };
      },
      async setSessionMode(id, mode) { modeChanges.push(id + '/' + mode); },
      async promptSession(id, text, options): Promise<AcpPromptResult> {
        threads.push(id);
        instructions.push(options?.turnInstructions ?? '');
        prompts.push(text);
        return { outputText: '收到', stopReason: 'end_turn', toolCalls: [] };
      },
      async cancelSession() {},
      async closeSession(sessionId: string) {
        closed.push(sessionId);
      },
      async stop() {},
    };

    const loop = new ConversationLoop(scopeId, botId, mockDriver, cfgSvc.get().bridge, async () => 'reply-1', {
      permission: perm,
      sandbox,
      mapper: new OpaqueIdMapper(scopeId, botId),
    });

    const t0 = Date.now();
    loop.enqueueInbound(makeInbound({
      groupId: scopeId,
      messageId: 'sw-1',
      text: '先用 glab 查一下最近的 MR',
      directText: '先用 glab 查一下最近的 MR',
      ts: t0,
    }), {});
    await loop.drain();

    currentRole = 'member';
    loop.enqueueInbound(makeInbound({
      groupId: scopeId,
      messageId: 'sw-2',
      text: '刚才查的结果在 outbox 里继续整理下',
      directText: '刚才查的结果在 outbox 里继续整理下',
      ts: t0 + 10_000,
    }), {});
    await loop.drain();

    assert.equal(createdOpts.length, 1);
    assert.equal(createdOpts[0]?.initialMode, 'read-only');
    assert.ok(createdOpts[0]?.cwd);
    assert.deepEqual(threads, ['priv-sess-1', 'priv-sess-1']);
    assert.deepEqual(modeChanges, ['priv-sess-1/agent-full-access', 'priv-sess-1/read-only']);
    assert.deepEqual(closed, []);
    assert.match(instructions[0]!, /高权限对话：是[\s\S]*已授权原生命令 exec_command/u);
    assert.match(instructions[1]!, /高权限对话：否[\s\S]*禁止原生命令/u);
    assert.doesNotMatch(prompts.join(''), /高权限对话|exec_command|信任级别|权限等级|【自我认知】/u);
    assert.doesNotMatch(prompts[1]!, /先用 glab 查一下最近的 MR/u);
    assert.equal(loop.getInspectionSnapshot().primarySession?.boundRole, undefined);
    assert.equal(loop.getStatus().turnCount, 2);

    await loop.stop();
  } finally {
    await perm?.audit.flush();
    await rm(tmpDir, { recursive: true, force: true });
  }
});
