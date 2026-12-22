import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { zstdDecompressSync } from 'node:zlib';
import { StdioAcpClient } from '../acp/client.js';
import { ChatContextStore } from '../bridge/chat-context-store.js';
import { ChatMcpServer } from '../bridge/chat-mcp-server.js';
import { ConversationLoop } from '../bridge/conversation-loop.js';
import { GROUP_SHORT_REPLY_GUIDANCE } from '../bridge/reply-format.js';
import { ConfigService } from '../infra/config/service.js';
import { PermissionEngine } from '../infra/permission/engine.js';
import { SandboxManager } from '../infra/sandbox/manager.js';

interface ModelRequest {
  input: Array<{ role?: string; content?: Array<{ text?: string }> | string }>;
  tools?: unknown[];
}

function messageText(item: ModelRequest['input'][number]): string {
  return typeof item.content === 'string' ? item.content : item.content?.map(block => block.text).join('\n') ?? '';
}

// Exercise the installed adapter and Codex binary. A successful ACP response alone does not
// establish what role reached the model or which tools survived a same-thread reattachment.
test('Codex sends fixed and per-turn developer instructions with one thread and the current MCP catalog', {
  timeout: 90_000,
}, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-codex-chat-'));
  const requests: ModelRequest[] = [];
  const delivered: string[] = [];
  const attachments: string[] = [];
  const code = 'def hello():\n    return "你好"\n';
  const statusActors: number[] = [];
  let responseSeq = 0;
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.end(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }));
      return;
    }
    if (req.url !== '/v1/responses') {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = Buffer.concat(chunks);
    const body: ModelRequest = JSON.parse((req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(data) : data).toString());
    // A turn's first request ends in a user message. Follow-up requests contain a tool
    // result, and title generation is a separate, tool-free request.
    const firstRequest = body.tools?.length && body.input.at(-1)?.role === 'user';
    if (firstRequest) requests.push(body);
    const seq = ++responseSeq;
    const checkAdmin = requests.length === 2;
    const exportFile = requests.length === 4;
    const message = firstRequest
      ? { type: 'function_call', id: 'fc_' + seq, call_id: 'call_' + seq, namespace: 'mcp__susuro_chat',
          name: checkAdmin ? 'get_runtime_status' : exportFile ? 'send_file' : 'send_message',
          arguments: JSON.stringify(checkAdmin ? {} : exportFile ? { name: 'hello.py', content: code }
            : { segments: [{ type: 'text', text: '苏苏洛' }] }) }
      : { type: 'message', id: 'msg_' + seq, role: 'assistant',
          content: [{ type: 'output_text', text: 'fixture reply ' + requests.length }] };
    const response = { id: 'resp_' + seq, status: 'completed', object: 'response', output: [message] };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const event of [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.done', output_index: 0, item: message },
      { type: 'response.completed', response },
    ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const scope = '100000001';
  const botId = 100000005;
  const config = new ConfigService({
    baseDir: dir,
    configPath: path.join(dir, 'missing.toml'),
    env: {
      ONEBOT_URL: 'ws://127.0.0.1:3001', QQ_BOT_ID: String(botId), QQ_GROUP_IDS: scope,
      HIGH_PRIV_QQ_SET: '100000004', ACP_SYSTEM_PROMPT: '固定聊天配置样本', ACP_CODEX_SOURCE_HOME: 'empty-source',
    },
  });
  const cfg = config.get();
  const permission = new PermissionEngine(config);
  const acp = new StdioAcpClient({
    ...cfg.acp, cwd: dir, model: 'gpt-5.4', modelProvider: 'offline', globalSkills: ['i-have-adhd'],
    modelProviders: { offline: { name: 'offline', base_url: `http://127.0.0.1:${address.port}/v1`, wire_api: 'responses' } },
  }, (ctx, request) => permission.evaluateToolPermission(ctx, request), {
    getFeatureAllowedTools: () => cfg.permissions.roles.admin.allowedTools,
  });
  const store = new ChatContextStore({ botId });
  const chatMcp = new ChatMcpServer(store, {
    resolvePermissions: (_scope, actor) => actor && permission.resolvePermissions(actor),
    getRuntimeStatus: ({ actor }) => {
      statusActors.push(actor.userId);
      return { ok: true };
    },
    sendSegments: async ({ summaryText }) => {
      delivered.push(summaryText);
      return { sent: true, messageId: 'local-reply-' + delivered.length };
    },
    sendForwardBundle: async () => ({ sent: false }),
    sendFile: async ({ fileName, fileDataUri }) => {
      attachments.push(fileName, fileDataUri);
      return { sent: true };
    },
  });
  const sessionIds: string[] = [];
  const activeModes: Array<string | undefined> = [];
  acp.addObserver(event => {
    if (event.kind === 'prompt_started') {
      sessionIds.push(event.sessionId);
      activeModes.push(acp.getSessionModes(event.sessionId)?.currentModeId);
    }
  });
  const loop = new ConversationLoop(scope, botId, acp, cfg.bridge, async () => undefined, {
    permission, chatMcp, mapper: store.getMapper(scope), sandbox: new SandboxManager(() => cfg.sandbox),
  });
  try {
    const texts = ['你是什么模型？', '继续上一句', '换我问，你是 Codex 吗？', '给我一份 hello.py 文件'];
    for (const [index, text] of texts.entries()) {
      const admin = index === 1;
      loop.enqueueInbound({
        kind: 'message', botId, groupId: scope, userId: admin ? 100000004 : 100000003,
        messageId: 'message-' + index, ts: Date.now(), text, directText: text, segments: [], isAtBot: true,
        mentionedUserIds: [botId], hasForward: false, imageCount: 0, faceIds: [], trust: admin ? 'NORMAL' : 'HIGH',
      }, { groupPrompt: '需要协作时请 @{助手甲|20001} 或 @{助手乙|20002} 帮忙' });
      await loop.drain();
      assert.equal(requests.length, index + 1);
      const { input, tools } = requests[index]!;
      const fixed = input.filter(item => item.role === 'developer' && messageText(item).includes('固定聊天配置样本'));
      assert.equal(fixed.length, 1);
      assert.ok(messageText(fixed[0]!).includes(GROUP_SHORT_REPLY_GUIDANCE));
      assert.match(messageText(fixed[0]!), /同一问题只转交一次/u);
      assert.doesNotMatch(messageText(fixed[0]!), /助手甲|助手乙|拆成 2～3/u);
      assert.match(messageText(fixed[0]!), /Lead with the next action[\s\S]*只发三个字「苏苏洛」/u);
      assert.equal(input.at(-2)?.role, 'developer');
      const policy = messageText(input.at(-2)!);
      assert.match(policy, /<susuro_turn>/u);
      assert.ok(policy.includes(admin ? '高权限对话：是' : '高权限对话：否'));
      assert.equal(input.at(-1)?.role, 'user');
      assert.ok(messageText(input.at(-1)!).includes(text));
      assert.ok(messageText(input.at(-1)!).includes(GROUP_SHORT_REPLY_GUIDANCE));
      assert.match(messageText(input.at(-1)!), /\[群聊特定提示词\]\n需要协作时请 @助手甲\(u\d+\) 或 @助手乙\(u\d+\) 帮忙/u);
      assert.doesNotMatch(messageText(input.at(-1)!), /20001|20002|拆成 2～3/u);
      assert.doesNotMatch(input.filter(item => item.role === 'user').map(messageText).join(''), /固定聊天配置样本|【自我认知】|\[本轮权限/u);
      assert.equal(input.filter(item => item.role === 'assistant' && messageText(item).includes('fixture reply')).length, index);
      assert.equal(JSON.stringify(tools).includes('get_runtime_status'), admin);
      const catalog = tools as { name: string; tools?: { name: string }[] }[];
      const names = catalog.map(tool => tool.name);
      assert.equal(names.includes('exec_command'), admin);
      assert.equal(names.includes('write_stdin'), admin);
      assert.ok(names.includes('collaboration'));
      assert.match(JSON.stringify(tools), /"send_file".*?"content".*?"encoding"/u);
      const workspaceTools = catalog.flatMap(tool => [tool, ...(tool.tools ?? [])])
        .map(tool => tool.name)
        .filter(name => /(?:list|find|search|stat|read|write|edit|delete|make)_workspace_|exec_sandbox_command/u.test(name));
      assert.deepEqual(workspaceTools, ['write_workspace_file']);
      assert.equal(acp.getSessionModes(sessionIds[index]!)?.currentModeId, 'read-only');
    }
    assert.equal(new Set(sessionIds).size, 1);
    assert.deepEqual(activeModes, ['read-only', 'agent-full-access', 'read-only', 'read-only']);
    assert.deepEqual(statusActors, [100000004]);
    assert.deepEqual(delivered, ['苏苏洛', '苏苏洛']);
    assert.deepEqual(attachments, ['hello.py', 'base64://' + Buffer.from(code).toString('base64')]);

    await writeFile(config.configPath, [
      '[permissions.roles.member.tool_groups]', 'codex_agents = false', 'codex_images = false',
      'codex_web = false', 'codex_goals = false', 'group_files = false', 'history = false',
    ].join('\n'));
    assert.ok(config.reload().ok);
    loop.enqueueInbound({
      kind: 'message', botId, groupId: scope, userId: 100000003, messageId: 'after-update',
      ts: Date.now(), text: '再看看权限', directText: '再看看权限', segments: [], isAtBot: true,
      mentionedUserIds: [botId], hasForward: false, imageCount: 0, faceIds: [], trust: 'HIGH',
    });
    await loop.drain();
    assert.equal(requests.length, 5);
    assert.notEqual(sessionIds[4], sessionIds[3]);
    const after = requests[4]!;
    assert.doesNotMatch(JSON.stringify(after.tools), /"name":"(?:exec_command|view_image|collaboration|list_group_files|get_goal)"|"type":"web_search"/u);
    assert.match(JSON.stringify(after.tools), /"name":"send_file"/u);
    assert.match(messageText(after.input.at(-1)!), /hello\.py/u);
  } finally {
    await loop.stop();
    await acp.stop();
    await chatMcp.stop();
    server.close();
    server.closeAllConnections();
    await permission.audit.flush();
    await rm(dir, { recursive: true, force: true, maxRetries: 8 });
  }
});
