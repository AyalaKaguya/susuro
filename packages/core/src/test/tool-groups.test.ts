import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { ChatContextStore } from '../bridge/chat-context-store.js';
import { ChatMcpServer } from '../bridge/chat-mcp-server.js';
import { ConfigService } from '../infra/config/service.js';
import { PermissionEngine } from '../infra/permission/engine.js';
import { TOOL_GROUPS, TOOL_GROUP_IDS, TOOL_GROUPS_BY_TOOL } from '../infra/permission/tool-groups.js';

const member = { scopeId: '100000001', userId: 20001 };
const admin = { scopeId: '100000001', userId: 20002 };
async function fixture(t: TestContext) {
  const baseDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-rbac-'));
  const cfg = new ConfigService({ baseDir, env: {
    ONEBOT_URL: 'ws://127.0.0.1:1', QQ_BOT_ID: '100000005', QQ_GROUP_IDS: member.scopeId,
    HIGH_PRIV_QQ_SET: String(admin.userId),
  } });
  const engine = new PermissionEngine(cfg);
  const store = new ChatContextStore({ botId: cfg.get().qq.botId });
  const server = new ChatMcpServer(store, {
    resolvePermissions: (_, actor) => actor && engine.resolvePermissions(actor),
    canRecallMemory: () => true,
    async recallMemory(req) {
      return { hitCount: 1, formattedSection: req.includeProfiles ? '成员印象' : '普通记忆' };
    },
    getPersonMemoryHooks: () => ({
      enabled: () => true, listPersonIdentityHints: () => [],
      getPersonProfile() { throw new Error('unexpected profile query'); },
      searchArchiveMessages() { return { total: 0, hasMore: false, messages: [] }; },
    }),
    getScheduledTaskHooks: () => ({
      enabled: () => true, list: () => [], listAllInScope: () => [], schedule: () => null, cancel: () => null,
    }),
    getRuntimeStatus: () => ({}),
    async sendFile() { return { sent: true }; },
    async sendSegments() { return { sent: true }; },
    async sendForwardBundle() { return { sent: true }; },
  });
  t.after(async () => {
    await server.stop();
    await engine.audit.flush();
    await rm(baseDir, { recursive: true, force: true });
  });
  await server.start();
  const token = server.registerSession(member.scopeId, member);
  const rpc = async (name?: string, args: Record<string, unknown> = {}, sessionToken = token) => {
    const headers = server.getMcpDeclaration(sessionToken).headers;
    const { body } = await server.handleRpcEnvelope({
      authorization: headers[0]!.value, sessionToken,
      rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method: name ? 'tools/call' : 'tools/list',
        params: name ? { name, arguments: args } : {} }),
    });
    return (body as { result: { tools: { name: string; inputSchema: { properties: { source: { enum: string[] } } } }[];
      isError: boolean; content: { text: string }[] } }).result;
  };
  const reload = async (text: string) => {
    await writeFile(cfg.configPath, text);
    return cfg.reload().ok;
  };
  return { server, engine, rpc, reload, token };
}

test('each role switch is independent, preserves legacy defaults and rejects unknown keys', async t => {
  const { engine, reload } = await fixture(t);
  const initial = engine.resolvePermissions(admin).toolGroups;
  assert.equal(new Set(TOOL_GROUP_IDS).size, TOOL_GROUPS.length);
  assert.equal([...TOOL_GROUPS_BY_TOOL.keys()].filter(name => !TOOL_GROUPS_BY_TOOL.get(name)![0]!.startsWith('codex_')).length, 36);
  for (const id of TOOL_GROUP_IDS) {
    assert.ok(await reload('[permissions.roles.admin.tool_groups]\n' + id + ' = ' + !initial[id]));
    assert.deepEqual(engine.resolvePermissions(admin).toolGroups, { ...initial, [id]: !initial[id] });
  }
  const previous = engine.resolvePermissions(admin).toolGroups;
  assert.equal(await reload('[permissions.roles.admin.tool_groups]\ninvalid_group = true'), false);
  assert.deepEqual(engine.resolvePermissions(admin).toolGroups, previous);
  assert.ok(await reload(`
[permissions.roles.member.chat_capabilities]
memory_access = false
rich_outbound = false
[permissions.roles.member.tool_groups]
group_files = true
send_files = true
codex_shell = true
admin = true
admin_tasks = true
`));
  const groups = engine.resolvePermissions(member).toolGroups;
  assert.ok(groups.group_files && groups.send_files && groups.messages);
  for (const id of ['memory','chat_assets','profiles','personas','social','browser','voice','admin','admin_tasks','codex_shell'] as const) {
    assert.equal(groups[id], false, id);
  }
});

test('grant changes apply to the current token, search sources, memory, and scheduled operations', async t => {
  const { engine, server, rpc, reload, token } = await fixture(t);
  const before = server.toolCatalogKey(token, member);
  assert.ok(await reload(`
[permissions.roles.member.tool_groups]
history = false
profiles = false
reply = false
scheduled_tasks = false
[permissions.roles.admin.tool_groups]
admin = false
scheduled_tasks = false
`));
  assert.notEqual(server.toolCatalogKey(token, member), before);
  const listed = (await rpc()).tools;
  assert.deepEqual(listed.find(x => x.name === 'search_chat_messages')?.inputSchema.properties.source.enum, ['recent']);
  for (const name of ['send_message', 'list_qq_faces', 'get_person_profile', 'list_scheduled_tasks', 'schedule_task', 'cancel_scheduled_task']) {
    assert.ok(!listed.some(tool => tool.name === name), name);
    assert.ok((await rpc(name)).isError, name);
  }
  assert.ok((await rpc('search_chat_messages', { source: 'onebot' })).isError);
  assert.ok((await rpc('search_chat_messages', { source: 'archive' })).isError);
  assert.ok((await rpc('recall_memory', { focus: 'profile' })).isError);
  assert.match((await rpc('recall_memory', { query: '话题' })).content[0]!.text, /普通记忆/u);
  assert.ok(!(await rpc('send_file', { name: 'item.txt', content: 'file' })).isError);
  const adminTools = server.inspectTools(admin).chat;
  assert.ok(adminTools.includes('manage_scheduled_tasks_admin'));
  assert.ok(!adminTools.includes('get_runtime_status') && !adminTools.includes('list_scheduled_tasks'));
  assert.ok(engine.resolvePermissions(member).toolGroups.forward);
  assert.ok(await reload('[permissions.roles.member.tool_groups]\nmessages = false\nmemory = false\n'));
  const updated = (await rpc()).tools;
  assert.deepEqual(updated.find(x => x.name === 'search_chat_messages')?.inputSchema.properties.source.enum, ['onebot', 'archive']);
  assert.ok(!updated.some(x => x.name === 'get_chat_message'));
  assert.ok((await rpc('search_chat_messages', { source: 'recent' })).isError);
  assert.equal((await rpc('search_chat_messages', { source: 'archive' })).isError, false);
  assert.ok((await rpc('recall_memory', { query: '话题' })).isError);
  assert.ok(updated.some(x => x.name === 'get_person_profile'));
  const scheduled = server.registerScheduledSession(admin, { ...admin, id: 's1', title: '测试', dueAt: null, mode: 'agent_turn' }, () => true);
  assert.ok(!(await rpc(undefined, {}, scheduled)).tools.some(tool => tool.name === 'get_runtime_status'));
  assert.equal(server.getMcpDeclaration(scheduled).nativeTools?.shell, false);
});

test('native feature denials override broad ACP tool grants and do not affect other roles', async t => {
  const { engine, reload } = await fixture(t);
  assert.ok(await reload(`
[acp]
allowed_tools = ["*"]
[permissions.roles.admin.tool_groups]
codex_images = false
codex_web = false
codex_agents = false
codex_goals = false
codex_shell = false
codex_resources = false
`));
  for (const title of ['view_image', 'Web search: test', 'collaboration.spawn_agent', 'create_goal', 'exec_command', 'mcp.external.demo']) {
    const request = { sessionId: 'sim', toolCall: { toolCallId: title, title },
      options: [{ optionId: 'ok', name: 'Allow', kind: 'allow_once' as const }] };
    assert.equal(engine.evaluateToolPermission({ scopeId: admin.scopeId, actor: admin }, request).allowed, false, title);
  }
  assert.ok(engine.resolvePermissions(member).toolGroups.codex_web);
  assert.ok(!engine.resolvePermissions(member).toolGroups.codex_shell);
});
