import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AcpDriver, AcpPromptResult, AcpSessionCreateOptions, AcpSessionHandle } from '../acp/client.js';
import { AcpBridge } from '../bridge/bridge.js';
import type { ChatMcpServer } from '../bridge/chat-mcp-server.js';
import { OpaqueIdMapper } from '../bridge/opaque-ids.js';
import {
  GROUP_SHORT_REPLY_GUIDANCE,
  QQ_SINGLE_MESSAGE_MAX_CHARS,
  countGroupPromptMentions,
  resolveGroupPromptMentions,
  stripMarkdownFormatting,
} from '../bridge/reply-format.js';
import { DEFAULT_SYSTEM_PROMPT, LINK_RETRIEVAL_GUIDANCE, resolveBridgeSystemPrompt } from '../infra/config/schema.js';
import { AwarenessEngine } from '../infra/awareness/engine.js';
import { ConfigService } from '../infra/config/service.js';
import { FirewallEngine } from '../infra/firewall/engine.js';
import { HumanlikeEngine } from '../infra/humanlike/engine.js';
import { PermissionEngine } from '../infra/permission/engine.js';
import { SandboxManager } from '../infra/sandbox/manager.js';
import type { OneBotClient, OneBotQueryAction, QQActionResult } from '../onebot/client.js';
import { parseMessageContent, type QQAction, type QQInbound, type RecordData } from '../onebot/protocol.js';

class MockOneBot extends EventEmitter {
  readonly sent: Array<{ scopeId: string; action: QQAction }> = [];
  readonly ownIds = new Set<string>();

  isOwnMessage(groupId: string, messageId: string): boolean {
    return this.ownIds.has(`${groupId}:${messageId}`);
  }

  async query(action: OneBotQueryAction, params: RecordData = {}): Promise<unknown> {
    if (action === 'get_group_info') {
      return { group_id: params.group_id, group_name: '测试群', member_count: 8 };
    }
    if (action === 'get_group_member_list') {
      return [
        { user_id: 20001, nickname: '张三', card: '张三Dev', role: 'member' },
        { user_id: 20002, nickname: '李四', role: 'admin' },
      ];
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

async function invokeMcp(
  url: string,
  headers: Record<string, string>,
  method: string,
  params: Record<string, unknown>,
  chatMcp?: ChatMcpServer,
): Promise<Record<string, unknown>> {
  const rawBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: rawBody,
    });
    return (await res.json()) as Record<string, unknown>;
  } catch (err) {
    if (chatMcp) {
      const envRes = await chatMcp.handleRpcEnvelope({
        method: 'POST',
        url: '/mcp',
        authorization: headers.Authorization,
        sessionToken: headers['X-Susuro-Session'],
        rawBody,
      });
      return (envRes.body ?? {}) as Record<string, unknown>;
    }
    throw err;
  }
}

test('stripMarkdownFormatting cleans Markdown syntax while preserving plain text and spacing', () => {
  const plain = stripMarkdownFormatting(' 你好 ');
  assert.equal(plain.stripped, false);
  assert.equal(plain.text, ' 你好 ');

  const snake = stripMarkdownFormatting('variable_name_here 和 2 * 3 = 6 与 C# #1 [表情:微笑]');
  assert.equal(snake.stripped, false);
  assert.equal(snake.text, 'variable_name_here 和 2 * 3 = 6 与 C# #1 [表情:微笑]');

  const dirty = stripMarkdownFormatting([
    '### 总结',
    '- 第一点：**重点** 与 *斜体* 和 ~~删除线~~',
    '> 引用：`const a = 1;`',
    '[点击查看](https://example.com)',
  ].join('\n'));

  assert.equal(dirty.stripped, true);
  assert.ok(!dirty.text.includes('###'));
  assert.ok(!dirty.text.includes('**'));
  assert.ok(!dirty.text.includes('~~'));
  assert.ok(!dirty.text.includes('`'));
  assert.ok(!dirty.text.includes('[点击查看]'));
  assert.ok(dirty.text.includes('总结'));
  assert.ok(dirty.text.includes('第一点：重点 与 斜体 和 删除线'));
  assert.ok(dirty.text.includes('引用：const a = 1;'));
  assert.ok(dirty.text.includes('点击查看 (https://example.com)'));
});

test('resolveGroupPromptMentions registers handles and leaves zero raw QQ IDs', () => {
  const mapper = new OpaqueIdMapper('100000001', 100000005);
  const template = '优先找 @{张三|20001}，备选 @{李四}，机器人自己 @{bot}，或直接 @{20003}';
  assert.equal(countGroupPromptMentions(template), 4);

  const resolved = resolveGroupPromptMentions(template, {
    mapper,
    resolveDisplayName: uid => (uid === 20001 ? '张三Dev' : uid === 20002 ? '李四' : undefined),
    findUserIdByName: name => (name === '李四' ? 20002 : undefined),
  });

  assert.equal(resolved.resolvedMentions.length, 4);
  assert.ok(resolved.text.includes('@张三Dev(u1)'));
  assert.ok(resolved.text.includes('@李四(u2)'));
  assert.ok(resolved.text.includes('@Susuro(bot)'));
  assert.ok(resolved.text.includes('@u3'));
  assert.ok(!resolved.text.includes('20001'));
  assert.ok(!resolved.text.includes('20002'));
  assert.ok(!resolved.text.includes('20003'));
  assert.equal(mapper.resolveUserId('u2'), 20002);
});

test('AcpBridge enforces 100-char limit, strips Markdown with notice, and resolves firewall group_prompt mentions', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-reply-format-'));
  try {
    const tomlPath = path.join(tmpDir, 'susuro.toml');
    await writeFile(
      tomlPath,
      `
[firewall]
enabled = true
allowed_groups = [100000001]

[groups."100000001".firewall]
group_prompt_enabled = true
group_prompt = "遇到技术问题优先联系 @{张三|20001} 或 @{李四}，机器人自身 @{bot} 回话要简短。"
`,
      'utf8',
    );

    const cfgSvc = new ConfigService({
      baseDir: tmpDir,
      configPath: tomlPath,
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
      },
    });
    const onebot = new MockOneBot();
    const firewall = new FirewallEngine(cfgSvc);
    const awareness = new AwarenessEngine(cfgSvc, onebot as unknown as OneBotClient, {
      storageDir: path.join(tmpDir, 'awareness'),
    });
    const perm = new PermissionEngine(cfgSvc);
    const sandbox = new SandboxManager(() => cfgSvc.get().sandbox, perm.audit);

    let capturedPrompt = '';
    let capturedSystem = '';
    let sendToolDescription: string | undefined;
    let forwardToolDescription: string | undefined;
    let rejectLongMsgRes: Record<string, unknown> | undefined;
    let stripMarkdownRes: Record<string, unknown> | undefined;
    let forwardBundleRes: Record<string, unknown> | undefined;
    let bridge: AcpBridge | undefined;
    let mcpUrl = '';
    let mcpHeaders: Record<string, string> = {};

    const mockAcp: AcpDriver = {
      async createSession(options?: AcpSessionCreateOptions): Promise<AcpSessionHandle> {
        capturedSystem = options?.systemPrompt ?? '';
        const srv = options?.mcpServers?.[0];
        if (srv) {
          mcpUrl = srv.url;
          mcpHeaders = Object.fromEntries(srv.headers.map(h => [h.name, h.value]));
        }
        return { sessionId: 'sess-rf-1' };
      },
      async promptSession(_id: string, text: string): Promise<AcpPromptResult> {
        capturedPrompt = text;
        const listed = await invokeMcp(mcpUrl, mcpHeaders, 'tools/list', {}, bridge?.chatMcp);
        const tools = listed.result as { tools?: Array<{ name: string; description: string }> };
        sendToolDescription = tools.tools?.find(tool => tool.name === 'send_message')?.description;
        forwardToolDescription = tools.tools?.find(tool => tool.name === 'send_forward_bundle')?.description;

        // 1. Over 100 chars -> rejected, NOT sent
        rejectLongMsgRes = await invokeMcp(mcpUrl, mcpHeaders, 'tools/call', {
          name: 'send_message',
          arguments: {
            segments: [{ type: 'text', text: 'A'.repeat(QQ_SINGLE_MESSAGE_MAX_CHARS + 5) }],
          },
        }, bridge?.chatMcp);

        // 2. Under 100 chars with Markdown + @u2 (李四 registered from group_prompt!)
        stripMarkdownRes = await invokeMcp(mcpUrl, mcpHeaders, 'tools/call', {
          name: 'send_message',
          arguments: {
            segments: [
              { type: 'at', user_ref: 'u2' },
              { type: 'text', text: ' **收到啦** 看看 `ok` 吧' },
            ],
          },
        }, bridge?.chatMcp);

        // 3. Long content + Markdown in send_forward_bundle -> succeeds & strips Markdown
        forwardBundleRes = await invokeMcp(mcpUrl, mcpHeaders, 'tools/call', {
          name: 'send_forward_bundle',
          arguments: {
            items: [
              {
                sender_name: 'Susuro',
                segments: [{ type: 'text', text: `## 完整说明\n${'内容'.repeat(60)}` }],
              },
            ],
          },
        }, bridge?.chatMcp);

        return { outputText: '', stopReason: 'end_turn', toolCalls: [] };
      },
      async cancelSession() {},
      async closeSession() {},
      async stop() {},
    };

    const textDelays: number[] = [];
    bridge = new AcpBridge(configEnsure(cfgSvc), onebot as unknown as OneBotClient, mockAcp, awareness, perm, sandbox, firewall,
      async delayMs => { textDelays.push(delayMs); },
    );
    bridge.start();

    const parsed = parseMessageContent('[CQ:at,qq=100000005] 帮我看下这个问题怎么处理', 100000005);
    const inbound: QQInbound = {
      kind: 'message',
      groupId: '100000001',
      userId: 20001,
      botId: 100000005,
      messageId: 'm-rf-1',
      sender: { nickname: '张三', card: '张三Dev', role: 'member' },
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
    onebot.emit('inbound', inbound);

    for (let i = 0; i < 60; i++) {
      const st = bridge.getLoopStatus('100000001');
      if (st.turnCount >= 1 && !st.busy) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }

    try {
      assert.doesNotMatch(capturedSystem, /张三Dev|李四|群聊特定提示词|帮我看下这个问题/u);
      assert.doesNotMatch(capturedPrompt, /【自我认知】|【上下文与工作区工具】|回复规则/u);
      assert.ok(capturedSystem.includes('[回复规则]'));
      assert.ok(capturedPrompt.includes('[群聊回复计划]'));
      assert.ok(capturedSystem.includes('get_person_profile'));
      assert.ok(capturedSystem.includes('recall_memory'));
      assert.ok(DEFAULT_SYSTEM_PROMPT.includes('get_person_profile'));
      assert.ok(DEFAULT_SYSTEM_PROMPT.includes('source="onebot"'));
      assert.ok(DEFAULT_SYSTEM_PROMPT.includes('不要把 curl、wget、Python requests 或 exec_command 当作普通网页的默认入口'));
      assert.ok(DEFAULT_SYSTEM_PROMPT.includes('优先调用 browser'));
      assert.equal(resolveBridgeSystemPrompt(
        DEFAULT_SYSTEM_PROMPT.replace(`\n${LINK_RETRIEVAL_GUIDANCE}`, ''),
      ), DEFAULT_SYSTEM_PROMPT);
      assert.equal(resolveBridgeSystemPrompt(undefined), DEFAULT_SYSTEM_PROMPT);
      const v3Legacy = DEFAULT_SYSTEM_PROMPT.replace(
        /【上下文与工作区工具】[^\n]*/u,
        '【上下文与工作区工具】可用 susuro_chat 工具检索历史消息、成员画像、长期记忆、成员句柄与图片/文件/合并转发：1) 当群友让你总结某人发言、分析某位成员画像/性格/历史观点时，必须优先调用 get_person_profile（省略 window_days 即覆盖全部多日归档，一次返回长期印象/画像变化/跨天统计/参与情景/关联关系与抽样发言），必要时配合 recall_memory(user_ref/query) 补充语义背景，再视需要用 search_chat_messages(source="archive") 按日期或关键词补充核对，切忌只取最近 20 条当日消息就当作全部历史；2) 常规检索与读图/读表可用 search_chat_messages / get_chat_message / list_chat_members / list_chat_assets / read_chat_asset / list_qq_faces；3) 隔离工作区中 inbox/ 为只读接收区、outbox/ 可写用于生成导出文件（write_workspace_file 支持默认 utf8 文本与 encoding="base64" 写入 PNG/GIF/PDF 等二进制文件，且 send_message 的 image 段也支持直接传 base64 或 workspace_path；自动记录审计日志，shell 执行与宿主机越权访问禁用）。如已授权 web_search / fetch / subagent，可按需检索。',
      );
      assert.equal(resolveBridgeSystemPrompt(v3Legacy), DEFAULT_SYSTEM_PROMPT);
      assert.ok(capturedSystem.includes('不得超过 100 字'));
      assert.ok(sendToolDescription?.includes(GROUP_SHORT_REPLY_GUIDANCE));
      assert.ok(capturedSystem.includes(GROUP_SHORT_REPLY_GUIDANCE));
      assert.ok(capturedPrompt.includes(GROUP_SHORT_REPLY_GUIDANCE));
      assert.match(forwardToolDescription ?? '', /无需另发导语/u);
      assert.doesNotMatch([sendToolDescription, forwardToolDescription].join('\n'), /拆成 2～3|收敛为 1～2|分条发送/u);
      assert.match(sendToolDescription ?? '', /reply_to_msg_ref/u);
      assert.ok(capturedSystem.includes('严禁使用任何 Markdown 符号'));
      assert.ok(capturedSystem.includes('严禁主动发送链接'));
      assert.ok(capturedSystem.includes('普通网页的默认入口'));
      assert.ok(capturedSystem.includes('优先调用 browser'));
      assert.ok(capturedPrompt.includes('[群聊特定提示词]'));
      assert.ok(capturedPrompt.includes('@张三Dev(u1)'));
      assert.ok(capturedPrompt.includes('@李四(u2)'));
      assert.ok(capturedPrompt.includes('@Susuro(bot)'));
      assert.ok(!capturedPrompt.includes('20001'));
      assert.ok(!capturedPrompt.includes('20002'));

      // 1. Over 100 chars rejected
      const longResult = rejectLongMsgRes?.result as { isError?: boolean; content?: Array<{ text?: string }> };
      assert.equal(longResult?.isError, true);
      const longErrText = longResult?.content?.[0]?.text ?? '';
      assert.ok(longErrText.includes('100 字上限'));
      assert.ok(longErrText.includes(GROUP_SHORT_REPLY_GUIDANCE));
      assert.ok(longErrText.includes('send_forward_bundle'));

      // 2. Markdown auto-stripped & model notified
      const stripResult = stripMarkdownRes?.result as { isError?: boolean; content?: Array<{ text?: string }> };
      assert.equal(stripResult?.isError, false);
      const stripPayload = JSON.parse(stripResult?.content?.[0]?.text ?? '{}') as Record<string, unknown>;
      assert.equal(stripPayload.sent, true);
      assert.equal(stripPayload.markdown_stripped, true);
      assert.ok(String(stripPayload.notice ?? '').includes('严禁使用 Markdown'));

      // 3. Forward bundle >100 chars succeeded & stripped Markdown
      const bundleResult = forwardBundleRes?.result as { isError?: boolean; content?: Array<{ text?: string }> };
      assert.equal(bundleResult?.isError, false);
      const bundlePayload = JSON.parse(bundleResult?.content?.[0]?.text ?? '{}') as Record<string, unknown>;
      assert.equal(bundlePayload.sent, true);
      assert.equal(bundlePayload.markdown_stripped, true);

      // Verify only the 2 valid outbound actions reached OneBot (not the rejected >100 char message)
      assert.equal(onebot.sent.length, 2);
      assert.deepEqual(textDelays, [4375]);
      const sentMsg = onebot.sent[0]!.action;
      assert.equal(sentMsg.action, 'send_group_msg');
      if (sentMsg.action === 'send_group_msg') {
        assert.deepEqual(sentMsg.params.message, [
          { type: 'at', data: { qq: '20002' } },
          { type: 'text', data: { text: '收到啦 看看 ok 吧' } },
        ]);
      }

      const sentForward = onebot.sent[1]!.action;
      assert.equal(sentForward.action, 'send_group_forward_msg');
      if (sentForward.action === 'send_group_forward_msg') {
        const firstNode = sentForward.params.messages[0];
        assert.ok(firstNode && 'content' in firstNode.data);
        if (firstNode && 'content' in firstNode.data) {
          const textSeg = firstNode.data.content[0];
          assert.equal(textSeg?.type, 'text');
          assert.ok(textSeg?.data.text?.startsWith('完整说明\n'));
          assert.ok(!textSeg?.data.text?.includes('##'));
        }
      }
    } finally {
      await bridge.stop();
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

function configEnsure(cfgSvc: ConfigService): ConfigService {
  return cfgSvc;
}

test('custom ACP write_workspace_file supports strict base64 binary payloads and send_message accepts inline base64 images', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-binary-gif-'));
  try {
    const cfgSvc = new ConfigService({
      baseDir: tmpDir,
      env: {
        ACP_AGENT_PRESET: 'custom',
        ACP_AGENT_COMMAND: process.execPath,
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
      },
    });
    const onebot = new MockOneBot();
    const firewall = new FirewallEngine(cfgSvc);
    const awareness = new AwarenessEngine(cfgSvc, onebot as unknown as OneBotClient, {
      storageDir: path.join(tmpDir, 'awareness'),
    });
    const perm = new PermissionEngine(cfgSvc);
    const sandbox = new SandboxManager(() => cfgSvc.get().sandbox, perm.audit);

    // Non-UTF-8 binary GIF bytes (includes 0xFF, 0xFE, 0x80, 0x00)
    const binaryGif = Buffer.from([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00,
      0x80, 0x00, 0x00, 0xff, 0xfe, 0x00, 0x2c, 0x00, 0x00, 0x3b,
    ]);
    const rawBase64 = binaryGif.toString('base64');
    const inlineGif = Buffer.from([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x02, 0x00, 0x02, 0x00,
      0x80, 0x00, 0x00, 0x01, 0xfe, 0xff, 0x2c, 0x00, 0x00, 0x3b,
    ]);
    const inlineBase64 = inlineGif.toString('base64');

    let writeRes: Record<string, unknown> | undefined;
    let badBase64Res: Record<string, unknown> | undefined;
    let sendFileImgRes: Record<string, unknown> | undefined;
    let sendInlineImgRes: Record<string, unknown> | undefined;
    let bridge: AcpBridge | undefined;
    let mcpUrl = '';
    let mcpHeaders: Record<string, string> = {};

    const mockAcp: AcpDriver = {
      async createSession(options?: AcpSessionCreateOptions): Promise<AcpSessionHandle> {
        const srv = options?.mcpServers?.[0];
        if (srv) {
          mcpUrl = srv.url;
          mcpHeaders = Object.fromEntries(srv.headers.map(h => [h.name, h.value]));
        }
        return { sessionId: 'sess-bin-1' };
      },
      async promptSession(): Promise<AcpPromptResult> {
        writeRes = await invokeMcp(mcpUrl, mcpHeaders, 'tools/call', {
          name: 'write_workspace_file',
          arguments: {
            path: 'outbox/arrow.gif',
            encoding: 'base64',
            content: rawBase64,
          },
        }, bridge?.chatMcp);

        badBase64Res = await invokeMcp(mcpUrl, mcpHeaders, 'tools/call', {
          name: 'write_workspace_file',
          arguments: {
            path: 'outbox/bad.gif',
            encoding: 'base64',
            content: 'not-valid-base64!!!',
          },
        }, bridge?.chatMcp);

        sendFileImgRes = await invokeMcp(mcpUrl, mcpHeaders, 'tools/call', {
          name: 'send_message',
          arguments: {
            segments: [{ type: 'image', workspace_path: 'outbox/arrow.gif' }],
          },
        }, bridge?.chatMcp);

        sendInlineImgRes = await invokeMcp(mcpUrl, mcpHeaders, 'tools/call', {
          name: 'send_message',
          arguments: {
            segments: [{ type: 'image', base64: `data:image/gif;base64,${inlineBase64}` }],
          },
        }, bridge?.chatMcp);

        return { outputText: '', stopReason: 'end_turn', toolCalls: [] };
      },
      async cancelSession() {},
      async closeSession() {},
      async stop() {},
    };

    bridge = new AcpBridge(cfgSvc, onebot as unknown as OneBotClient, mockAcp, awareness, perm, sandbox, firewall, async () => {});
    bridge.start();

    const parsed = parseMessageContent('[CQ:at,qq=100000005] 画个动图', 100000005);
    const inbound: QQInbound = {
      kind: 'message',
      groupId: '100000001',
      userId: 20001,
      botId: 100000005,
      messageId: 'm-bin-1',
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
    onebot.emit('inbound', inbound);

    for (let i = 0; i < 60; i++) {
      const st = bridge.getLoopStatus('100000001');
      if (st.turnCount >= 1 && !st.busy) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }

    try {
      const wResult = writeRes?.result as { isError?: boolean; content?: Array<{ text?: string }> };
      assert.equal(wResult?.isError, false, JSON.stringify(writeRes));
      const wPayload = JSON.parse(wResult?.content?.[0]?.text ?? '{}') as Record<string, unknown>;
      assert.equal(wPayload.encoding, 'base64');
      assert.equal(wPayload.bytes, binaryGif.byteLength);

      const ws = await sandbox.workspaces.ensureWorkspace('100000001');
      const diskBytes = await readFile(path.join(ws.workspaceDir, 'outbox', 'arrow.gif'));
      assert.deepEqual(diskBytes, binaryGif);

      const badResult = badBase64Res?.result as { isError?: boolean; content?: Array<{ text?: string }> };
      assert.equal(badResult?.isError, true);
      assert.ok(String(badResult?.content?.[0]?.text ?? '').includes('base64'));

      assert.equal((sendFileImgRes?.result as { isError?: boolean })?.isError, false);
      assert.equal((sendInlineImgRes?.result as { isError?: boolean })?.isError, false);

      assert.equal(onebot.sent.length, 2);
      const firstAction = onebot.sent[0]!.action;
      const secondAction = onebot.sent[1]!.action;
      if (firstAction.action === 'send_group_msg' && secondAction.action === 'send_group_msg') {
        assert.deepEqual(firstAction.params.message, [{ type: 'image', data: { file: `base64://${rawBase64}` } }]);
        assert.deepEqual(secondAction.params.message, [{ type: 'image', data: { file: `base64://${inlineBase64}` } }]);
      } else {
        assert.fail('Expected send_group_msg actions');
      }
    } finally {
      await bridge.stop();
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('group reply guidance does not split clauses, truncate long replies or prevent a third send', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-bridge-hl-no-split-'));
  try {
    const tomlPath = path.join(tmpDir, 'susuro.toml');
    await writeFile(
      tomlPath,
      `
[humanlike]
enabled = true
postprocess_enabled = true
strip_trailing_period = true
typing_base_pause_ms = 2400
typing_jitter_ratio = 0.1
typo_rate = 0
`,
      'utf8',
    );
    const cfgSvc = new ConfigService({
      baseDir: tmpDir,
      configPath: tomlPath,
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
      },
    });
    const onebot = new MockOneBot();
    const firewall = new FirewallEngine(cfgSvc);
    const awareness = new AwarenessEngine(cfgSvc, onebot as unknown as OneBotClient, {
      storageDir: path.join(tmpDir, 'awareness'),
    });
    const perm = new PermissionEngine(cfgSvc);
    const sandbox = new SandboxManager(() => cfgSvc.get().sandbox, perm.audit);
    const humanlike = new HumanlikeEngine({
      stateDir: path.join(tmpDir, 'humanlike'),
      auditDir: path.join(tmpDir, 'audit'),
      awareness,
    });

    const textDelays: number[] = [];
    let sendRes: Record<string, unknown> | undefined;
    let sendRes2: Record<string, unknown> | undefined;
    const extraText = '这是对方要求的详细说明，保留完整原文。'.repeat(4);
    assert.ok(extraText.length > 40 && extraText.length <= QQ_SINGLE_MESSAGE_MAX_CHARS);
    let bridge: AcpBridge | undefined;
    let mcpUrl = '';
    let mcpHeaders: Record<string, string> = {};

    const mockAcp: AcpDriver = {
      async createSession(options?: AcpSessionCreateOptions): Promise<AcpSessionHandle> {
        const srv = options?.mcpServers?.[0];
        if (srv) {
          mcpUrl = srv.url;
          mcpHeaders = Object.fromEntries(srv.headers.map(h => [h.name, h.value]));
        }
        return { sessionId: 'sess-hl-no-split' };
      },
      async promptSession(): Promise<AcpPromptResult> {
        sendRes = await invokeMcp(mcpUrl, mcpHeaders, 'tools/call', {
          name: 'send_message',
          arguments: {
            segments: [{ type: 'text', text: '你今天就两件事：喊冷，然后被 Susuro 那张密密麻麻的图谱看懵了。' }],
          },
        }, bridge?.chatMcp);
        sendRes2 = await invokeMcp(mcpUrl, mcpHeaders, 'tools/call', {
          name: 'send_message',
          arguments: {
            segments: [{ type: 'text', text: '前两天你还吐槽 DeepSeek 的 OCR 老返回空，聊了 dsh 和 nix shell。' }],
          },
        }, bridge?.chatMcp);
        await invokeMcp(mcpUrl, mcpHeaders, 'tools/call', {
          name: 'send_message',
          arguments: { segments: [{ type: 'text', text: extraText }] },
        }, bridge?.chatMcp);
        return { outputText: '', stopReason: 'end_turn', toolCalls: [] };
      },
      async cancelSession() {},
      async closeSession() {},
      async stop() {},
    };

    bridge = new AcpBridge(
      cfgSvc,
      onebot as unknown as OneBotClient,
      mockAcp,
      awareness,
      perm,
      sandbox,
      firewall,
      async ms => {
        textDelays.push(ms);
        return undefined;
      },
      humanlike,
    );
    bridge.start();

    const parsed = parseMessageContent('[CQ:at,qq=100000005] 总结下今天', 100000005);
    onebot.emit('inbound', {
      kind: 'message',
      groupId: '100000001',
      userId: 20001,
      botId: 100000005,
      messageId: '9501',
      segments: [{ type: 'at', data: { qq: '100000005' } }, { type: 'text', data: { text: ' 总结下今天' } }],
      text: parsed.text,
      directText: parsed.directText,
      mentionedUserIds: [100000005],
      isAtBot: true,
      hasForward: false,
      imageCount: 0,
      faceIds: [],
      ts: Date.now(),
      trust: 'NORMAL',
    });

    for (let i = 0; i < 60; i++) {
      const st = bridge.getLoopStatus('100000001');
      if (st.turnCount >= 1 && !st.busy) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }

    try {
      const result = sendRes?.result as { isError?: boolean };
      const result2 = sendRes2?.result as { isError?: boolean };
      assert.equal(result?.isError, false);
      assert.equal(result2?.isError, false);
      assert.equal(onebot.sent.length, 3);
      const third = onebot.sent[2]!.action;
      assert.equal(third.action, 'send_group_msg');
      assert.deepEqual(third.params.message, [{ type: 'text', data: { text: extraText.slice(0, -1) } }]);
      assert.equal(textDelays.length, 3);
      assert.ok(textDelays[0]! <= 2600, `first bubble delay should be <=2600ms, got ${textDelays[0]}`);
      assert.ok(textDelays[1]! <= 1800, `burst follow-up delay should be <=1800ms, got ${textDelays[1]}`);
      const sent = onebot.sent[0]!.action;
      assert.equal(sent.action, 'send_group_msg');
      if (sent.action === 'send_group_msg') {
        assert.deepEqual(sent.params.message, [
          { type: 'text', data: { text: '你今天就两件事：喊冷，然后被 Susuro 那张密密麻麻的图谱看懵了' } },
        ]);
      }
    } finally {
      await bridge.stop();
      await humanlike.flush();
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
