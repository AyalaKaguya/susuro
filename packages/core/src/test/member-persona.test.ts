import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import type { AcpDriver, AcpMcpServerDeclaration } from '../acp/client.js';
import { AcpBridge } from '../bridge/bridge.js';
import { ChatContextStore } from '../bridge/chat-context-store.js';
import { ChatMcpServer } from '../bridge/chat-mcp-server.js';
import { AwarenessEngine } from '../infra/awareness/engine.js';
import { DEFAULT_SYSTEM_PROMPT, resolveBridgeSystemPrompt } from '../infra/config/schema.js';
import { ConfigService } from '../infra/config/service.js';
import { PermissionEngine } from '../infra/permission/engine.js';
import { MemberPersonaStore } from '../infra/personas/store.js';
import { SandboxManager } from '../infra/sandbox/manager.js';
import type { OneBotClient, OneBotQueryAction } from '../onebot/client.js';
import { parseMessageContent, type QQAction, type QQInbound, type QQSegment, type RecordData } from '../onebot/protocol.js';

const TINY_JPEG = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 255, 217]);
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/hn8AAAAASUVORK5CYII=',
  'base64',
);
const TINY_PNG_2 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const TINY_WEBP = Buffer.from('RIFF\x18\x00\x00\x00WEBPVP8 \x0c\x00\x00\x00\x00\x00\x00\x00', 'ascii');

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

test('MemberPersonaStore persists global and group overrides independently of sandbox cleanup', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-persona-store-'));
  let store: MemberPersonaStore | undefined;
  let reopened: MemberPersonaStore | undefined;
  try {
    const personaDir = path.join(tmpDir, '.run', 'personas');
    const sandboxDir = path.join(tmpDir, '.run', 'sandboxes');
    store = new MemberPersonaStore(personaDir);

    // Rejects invalid magic bytes
    await assert.rejects(
      () => store!.upsertPersona({
        scopeKey: 'global',
        userId: 20001,
        imageBytes: Buffer.from('not-an-image'),
        updatedBySource: 'chat',
      }),
      /仅支持 PNG、JPEG、WebP 或 GIF/u,
    );

    const g1 = await store.upsertPersona({
      scopeKey: 'global',
      userId: 20001,
      imageBytes: TINY_PNG,
      appearanceNote: '白发双马尾小狐娘',
      updatedByUserId: 20001,
      updatedBySource: 'chat',
    });
    assert.ok(g1?.imageFile);
    const firstFilePath = path.join(personaDir, 'files', g1!.imageFile!);
    assert.equal(existsSync(firstFilePath), true);

    // Backdate persona file mtime to 30 days ago and run sandbox weekly cleanup
    const thirtyDaysAgo = new Date(Date.now() - 30 * 86_400_000);
    await utimes(firstFilePath, thirtyDaysAgo, thirtyDaysAgo);

    const cfgSvc = new ConfigService({
      baseDir: tmpDir,
      configPath: path.join(tmpDir, 'missing.toml'),
      env: { ONEBOT_URL: 'ws://127.0.0.1:3001/', QQ_BOT_ID: '100000005', QQ_GROUP_IDS: '100000001' },
    });
    const sandbox = new SandboxManager(() => cfgSvc.get().sandbox);
    await sandbox.workspaces.ensureWorkspace('100000001');
    const wsOutboxFile = await sandbox.resolveSafePath('100000001', 'outbox/old.txt');
    await mkdir(path.dirname(wsOutboxFile), { recursive: true });
    await writeFile(wsOutboxFile, 'old workspace file', 'utf8');
    await utimes(wsOutboxFile, thirtyDaysAgo, thirtyDaysAgo);
    const report = await sandbox.workspaces.runScheduledCleanupIfDue(Date.now());
    assert.ok(report);
    assert.equal(report.removedFiles, 1);
    assert.equal(existsSync(firstFilePath), true);
    assert.equal(existsSync(sandboxDir), true);

    // Replace global image -> old file unlinked atomically
    const g2 = await store.upsertPersona({
      scopeKey: 'global',
      userId: 20001,
      imageBytes: TINY_WEBP,
      updatedByUserId: 20001,
      updatedBySource: 'console',
    });
    assert.ok(g2?.imageFile);
    assert.notEqual(g2!.imageFile, g1!.imageFile);
    assert.equal(existsSync(firstFilePath), false);
    assert.equal(existsSync(path.join(personaDir, 'files', g2!.imageFile!)), true);
    assert.equal(g2!.appearanceNote, '白发双马尾小狐娘');

    // Add group override note only -> inherits global image, overrides note
    await store.upsertPersona({
      scopeKey: '100000001',
      userId: 20001,
      appearanceNote: '酷安群限定：戴橙色耳机',
      updatedByUserId: 20001,
      updatedBySource: 'chat',
    });

    const eff1 = store.resolveEffective('100000001', 20001);
    assert.equal(eff1.imageSource, 'global');
    assert.equal(eff1.noteSource, 'group_override');
    assert.equal(eff1.appearanceNote, '酷安群限定：戴橙色耳机');

    const eff2 = store.resolveEffective('100000002', 20001);
    assert.equal(eff2.imageSource, 'global');
    assert.equal(eff2.noteSource, 'global');
    assert.equal(eff2.appearanceNote, '白发双马尾小狐娘');

    // Add group override image -> group_override takes precedence
    await store.upsertPersona({
      scopeKey: '100000001',
      userId: 20001,
      imageBytes: TINY_PNG_2,
      updatedByUserId: 20001,
      updatedBySource: 'chat',
    });
    const eff1WithImg = store.resolveEffective('100000001', 20001);
    assert.equal(eff1WithImg.imageSource, 'group_override');
    const readImg = await store.readPersonaImage(eff1WithImg.effectiveImageLayer!);
    assert.deepEqual(readImg?.bytes, TINY_PNG_2);

    // Clear group override -> drops back to global
    const clearedGroup = await store.clearPersona('100000001', 20001);
    assert.equal(clearedGroup, true);
    const effAfterClear = store.resolveEffective('100000001', 20001);
    assert.equal(effAfterClear.groupOverride, null);
    assert.equal(effAfterClear.imageSource, 'global');
    assert.equal(effAfterClear.appearanceNote, '白发双马尾小狐娘');

    // Reopen SQLite confirms durability
    store.close();
    store = undefined;
    reopened = new MemberPersonaStore(personaDir);
    const persisted = reopened.resolveEffective('100000001', 20001);
    assert.equal(persisted.imageSource, 'global');
    assert.equal(persisted.appearanceNote, '白发双马尾小狐娘');
    assert.equal((await stat(path.join(personaDir, 'personas.sqlite'))).isFile(), true);
    reopened.close();
    reopened = undefined;
  } finally {
    store?.close();
    reopened?.close();
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('persona MCP tools enforce self-or-admin permissions, block virtual sessions, and integrate with generate_image', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-persona-mcp-'));
  const originalFetch = globalThis.fetch;
  let personas: MemberPersonaStore | undefined;
  let server: ChatMcpServer | undefined;
  let perm: PermissionEngine | undefined;

  globalThis.fetch = (async input => {
    const url = String(input);
    if (url.includes('qlogo.cn')) {
      return new Response(TINY_JPEG, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    }
    if (url === 'https://img.qq.com/persona-20001.png') {
      return new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  try {
    const cfgPath = path.join(tmpDir, 'susuro.toml');
    await writeFile(cfgPath, '[permissions.user_roles]\n"20002" = "admin"\n', 'utf8');
    const cfgSvc = new ConfigService({
      baseDir: tmpDir,
      configPath: cfgPath,
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
      },
    });
    perm = new PermissionEngine(cfgSvc);
    const sandbox = new SandboxManager(() => cfgSvc.get().sandbox, perm.audit);
    personas = new MemberPersonaStore(path.join(tmpDir, '.run', 'personas'));
    const onebot = {
      async query(action: OneBotQueryAction, params: RecordData = {}) {
        if (action === 'get_group_member_list') {
          return [
            { user_id: 20001, nickname: '数字饭团', role: 'member' },
            { user_id: 20002, nickname: '管理员', role: 'admin' },
          ];
        }
        if (action === 'get_group_member_info') {
          const uid = Number(params.user_id);
          return { group_id: 100000001, user_id: uid, nickname: uid === 20001 ? '数字饭团' : '管理员', role: uid === 20002 ? 'admin' : 'member' };
        }
        return undefined;
      },
    };
    const awareness = new AwarenessEngine(cfgSvc, onebot as unknown as OneBotClient);
    const store = new ChatContextStore({
      botId: 100000005,
      awareness,
      onebot: onebot as unknown as OneBotClient,
      sandbox,
      personas,
      getManagedGroupIds: () => [100000001],
    });
    const segments: QQSegment[] = [{ type: 'image', data: { file: 'p.png', url: 'https://img.qq.com/persona-20001.png' } }];
    const inbound: QQInbound = {
      ...parseMessageContent(segments, 100000005),
      kind: 'message',
      groupId: '100000001',
      userId: 20001,
      botId: 100000005,
      messageId: '9001',
      ts: Date.now(),
      trust: 'NORMAL',
      sender: { nickname: '数字饭团', role: 'member' },
    };
    store.recordInbound(inbound);

    server = new ChatMcpServer(store, {
      resolvePermissions: (_scope, actor) => (actor ? perm!.resolvePermissions(actor) : undefined),
      sendSegments: async () => ({ sent: true, messageId: '1' }),
      sendForwardBundle: async () => ({ sent: true, messageId: '2' }),
      sendFile: async () => ({ sent: true, fileName: 'out.txt' }),
    });
    await server.start();

    const memberToken = server.registerSession('100000001', { scopeId: '100000001', userId: 20001, qqRole: 'member' });
    const adminToken = server.registerSession('100000001', { scopeId: '100000001', userId: 20002, qqRole: 'admin' });
    const virtualToken = server.registerVirtualSession({
      scopeId: '100000001',
      actor: { scopeId: '100000001', userId: 20002, qqRole: 'admin' },
      mode: 'virtual',
    });

    const u1Ref = store.getMapper('100000001').toUserRef(20001);
    const u2Ref = store.getMapper('100000001').toUserRef(20002);

    // Before persona set: member profile falls back to QQ avatar (JPEG)
    const beforeProf = (await callMcp(server, memberToken, 'tools/call', {
      name: 'get_chat_member_profile',
      arguments: { user_ref: u1Ref },
    })).result as { isError: boolean; content: Array<{ text?: string; mimeType?: string; data?: string }> };
    assert.equal(beforeProf.isError, false);
    assert.equal(JSON.parse(beforeProf.content[0]!.text!).returned_image_source, 'qq_avatar');
    assert.equal(beforeProf.content[1]?.mimeType, 'image/jpeg');

    // Member cannot modify another user's persona
    const forbiddenRes = (await callMcp(server, memberToken, 'tools/call', {
      name: 'set_member_persona',
      arguments: { user_ref: u2Ref, appearance_note: '越权修改' },
    })).result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(forbiddenRes.isError, true);
    assert.match(forbiddenRes.content[0]!.text, /普通成员仅可修改或重置自己的人设/u);

    // Virtual session blocks persona mutation
    const virtualBlocked = (await callMcp(server, virtualToken, 'tools/call', {
      name: 'set_member_persona',
      arguments: { user_ref: u1Ref, appearance_note: '虚拟修改' },
    })).result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(virtualBlocked.isError, false);
    assert.equal(JSON.parse(virtualBlocked.content[0]!.text).blocked, true);

    // Member sets their own persona from chat asset a1
    const assetsRes = JSON.parse(((await callMcp(server, memberToken, 'tools/call', {
      name: 'list_chat_assets',
      arguments: { kind: 'image' },
    })).result as { content: Array<{ text: string }> }).content[0]!.text) as { assets: Array<{ asset_ref: string }> };
    const assetRef = assetsRes.assets[0]!.asset_ref;

    const setRes = (await callMcp(server, memberToken, 'tools/call', {
      name: 'set_member_persona',
      arguments: { asset_ref: assetRef, appearance_note: '蓝色连帽衫少年' },
    })).result as { isError: boolean; content: Array<{ text?: string; mimeType?: string }> };
    assert.equal(setRes.isError, false);
    const setJson = JSON.parse(setRes.content[0]!.text!) as {
      saved: boolean;
      saved_scope: string;
      persona: { has_custom_image: boolean; image_source: string; appearance_note?: string };
    };
    assert.equal(setJson.saved, true);
    assert.equal(setJson.saved_scope, 'global');
    assert.equal(setJson.persona.has_custom_image, true);
    assert.equal(setJson.persona.image_source, 'global');
    assert.equal(setJson.persona.appearance_note, '蓝色连帽衫少年');
    assert.equal(setRes.content[1]?.mimeType, 'image/png');

    // Now get_chat_member_profile returns custom persona image by default, or qq_avatar when image_source="avatar"
    const afterProf = (await callMcp(server, memberToken, 'tools/call', {
      name: 'get_chat_member_profile',
      arguments: { user_ref: u1Ref },
    })).result as { isError: boolean; content: Array<{ text?: string; mimeType?: string }> };
    assert.equal(afterProf.isError, false);
    assert.equal(JSON.parse(afterProf.content[0]!.text!).returned_image_source, 'custom_persona');
    assert.equal(afterProf.content[1]?.mimeType, 'image/png');

    const forcedAvatarProf = (await callMcp(server, memberToken, 'tools/call', {
      name: 'get_chat_member_profile',
      arguments: { user_ref: u1Ref, image_source: 'avatar' },
    })).result as { isError: boolean; content: Array<{ text?: string; mimeType?: string }> };
    assert.equal(forcedAvatarProf.isError, false);
    assert.equal(JSON.parse(forcedAvatarProf.content[0]!.text!).returned_image_source, 'qq_avatar');
    assert.equal(forcedAvatarProf.content[1]?.mimeType, 'image/jpeg');

    await writeFile(cfgPath, '[permissions.roles.member.tool_groups]\npersonas = false\n');
    assert.ok(cfgSvc.reload().ok);
    const deniedPersona = await callMcp(server, memberToken, 'tools/call', {
      name: 'get_member_persona', arguments: { user_ref: u1Ref },
    });
    assert.equal(deniedPersona.result?.isError, true);
    const regular = await callMcp(server, memberToken, 'tools/call', {
      name: 'get_chat_member_profile', arguments: { user_ref: u1Ref, image_source: 'persona' },
    });
    assert.match(JSON.stringify(regular), /qq_avatar/u);
    assert.doesNotMatch(JSON.stringify(regular), /蓝色连帽衫少年|custom_persona/u);
    await writeFile(cfgPath, '[permissions.user_roles]\n"20002" = "admin"\n');
    assert.ok(cfgSvc.reload().ok);

    // Resolve member_persona reference image returns custom PNG + note (u1) and avatar fallback JPEG (u2)
    const refU1 = await store.resolveReferenceImage('100000001', { type: 'member_persona', userRef: u1Ref });
    assert.equal(refU1.image.mimeType, 'image/png');
    assert.deepEqual(refU1.image.bytes, TINY_PNG);
    assert.equal(refU1.personaNote, '蓝色连帽衫少年');

    const refU2 = await store.resolveReferenceImage('100000001', { type: 'member_persona', userRef: u2Ref });
    assert.equal(refU2.image.mimeType, 'image/jpeg');
    assert.deepEqual(refU2.image.bytes, TINY_JPEG);
    assert.equal(refU2.personaNote, undefined);

    // Admin sets group override on u1 -> auto clear removes group first, keeping global
    const adminSet = (await callMcp(server, adminToken, 'tools/call', {
      name: 'set_member_persona',
      arguments: { user_ref: u1Ref, scope: 'group', appearance_note: '本群特别版造型' },
    })).result as { isError: boolean };
    assert.equal(adminSet.isError, false);

    const autoClear = (await callMcp(server, adminToken, 'tools/call', {
      name: 'clear_member_persona',
      arguments: { user_ref: u1Ref, scope: 'auto' },
    })).result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(autoClear.isError, false);
    const clearJson = JSON.parse(autoClear.content[0]!.text) as {
      cleared_scopes: string[];
      persona: { image_source: string; appearance_note?: string };
    };
    assert.deepEqual(clearJson.cleared_scopes, ['group']);
    assert.equal(clearJson.persona.image_source, 'global');
    assert.equal(clearJson.persona.appearance_note, '蓝色连帽衫少年');
  } finally {
    await server?.stop();
    await perm?.audit.flush();
    personas?.close();
    globalThis.fetch = originalFetch;
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('generate_image uses member_persona custom asset + appearance_note end-to-end', { timeout: 10_000 }, async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-persona-draw-'));
  const originalFetch = globalThis.fetch;
  let personas: MemberPersonaStore | undefined;
  let bridge: AcpBridge | undefined;

  try {
    const cfgPath = path.join(tmpDir, 'susuro.toml');
    await writeFile(cfgPath, `
[bridge]
async_threshold_ms = 3000

[gateway_models.providers.img]
name = "Images"
base_url = "https://images.example.test/v1"

[gateway_models.image_generation]
provider = "img"
model = "gpt-image-1"
`, 'utf8');
    const cfgSvc = new ConfigService({
      baseDir: tmpDir,
      configPath: cfgPath,
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
        SUSURO_GATEWAY_IMG_API_KEY: 'test-key-1234',
      },
    });
    const perm = new PermissionEngine(cfgSvc);
    const sandbox = new SandboxManager(() => cfgSvc.get().sandbox, perm.audit);
    personas = new MemberPersonaStore(path.join(tmpDir, '.run', 'personas'));
    await personas.upsertPersona({
      scopeKey: 'global',
      userId: 20001,
      imageBytes: TINY_PNG,
      appearanceNote: '银发狐耳风衣角色',
      updatedByUserId: 20001,
      updatedBySource: 'chat',
    });

    const onebot = Object.assign(new EventEmitter(), {
      isOwnMessage: () => false,
      query: async () => [],
      send: async (groupId: string, action: QQAction) => ({
        groupId,
        action: action.action,
        outcome: 'confirmed' as const,
        echo: 'ok',
        messageId: '9901',
      }),
    });
    const awareness = new AwarenessEngine(cfgSvc, onebot as unknown as OneBotClient);
    const mcp = new Map<string, AcpMcpServerDeclaration>();
    let resolveDraw!: () => void;
    const drawCompleted = new Promise<void>(resolve => { resolveDraw = resolve; });
    let capturedPrompt = '';

    const agent: AcpDriver = {
      async createSession(options) {
        const id = 'sess-1';
        mcp.set(id, options!.mcpServers![0]!);
        return { sessionId: id };
      },
      async promptSession(id, prompt) {
        const decl = mcp.get(id)!;
        const headers = Object.fromEntries(decl.headers.map(h => [h.name, h.value]));
        const rpc = async (name: string, args: object) => {
          const res = await bridge!.chatMcp.handleRpcEnvelope({
            authorization: headers.Authorization,
            sessionToken: headers['X-Susuro-Session'],
            rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
          });
          return (res.body as { result: { isError: boolean; content: Array<{ text: string }> } }).result;
        };
        if (prompt.includes('[工作区图片已生成]')) {
          resolveDraw();
        } else {
          const u1Ref = bridge!.contextStore.getMapper('100000001').toUserRef(20001);
          const r = await rpc('generate_image', {
            prompt: '在咖啡厅敲键盘',
            reference_images: [{ type: 'member_persona', user_ref: u1Ref, label: '何言' }],
          });
          assert.equal(r.isError, false);
        }
        return { outputText: '', stopReason: 'end_turn', toolCalls: [] };
      },
      async cancelSession() {},
      async closeSession() {},
      async stop() {},
    };

    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.endsWith('/images/edits')) {
        const form = init?.body as FormData;
        capturedPrompt = String(form.get('prompt') ?? '');
        const uploaded = form.get('image') as File;
        assert.deepEqual(Buffer.from(await uploaded.arrayBuffer()), TINY_PNG);
        return new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG_2.toString('base64') }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    bridge = new AcpBridge(cfgSvc, onebot as unknown as OneBotClient, agent, awareness, perm, sandbox, undefined, undefined, undefined, personas);
    bridge.start();
    const msg: QQInbound = {
      ...parseMessageContent([{ type: 'at', data: { qq: '100000005' } }, { type: 'text', data: { text: '画一下我' } }], 100000005),
      kind: 'message',
      groupId: '100000001',
      userId: 20001,
      botId: 100000005,
      messageId: '8801',
      ts: Date.now(),
      trust: 'NORMAL',
      sender: { nickname: '何言', role: 'member' },
    };
    onebot.emit('inbound', msg);
    await drawCompleted;
    assert.match(capturedPrompt, /银发狐耳风衣角色/u);
    assert.match(capturedPrompt, /在咖啡厅敲键盘/u);
  } finally {
    await bridge?.stop();
    personas?.close();
    globalThis.fetch = originalFetch;
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('resolveBridgeSystemPrompt preserves V7 legacy guidance upgrade path', () => {
  assert.ok(DEFAULT_SYSTEM_PROMPT.includes('set_member_persona'));
  assert.ok(DEFAULT_SYSTEM_PROMPT.includes('member_persona'));
  const v7Guidance =
    '【上下文与工作区工具】可用 susuro_chat 工具检索历史消息、成员资料与画像、群信息/群文件、长期记忆与图片/合并转发：1) 当群友让你总结某人发言、分析某位成员画像/性格/历史观点时，必须优先调用 get_person_profile（省略 window_days 即覆盖全部多日归档，一次返回长期印象/画像变化/跨天统计/参与情景/关联关系与抽样发言），必要时配合 recall_memory(user_ref/query) 补充语义背景，再视需要用 search_chat_messages(source="archive" 或 source="onebot") 按日期、关键词或游标补充核对，切忌只取最近 20 条当日消息就当作全部历史；2) 需要看某位群友或当前发言者的头像、位置/地区、签名、等级、头衔或群名称/群简介/群公告/群荣誉/群头像时，可用 get_chat_member_profile 或 get_chat_group_info。若群成员的头像是清晰的人物、动漫/游戏角色或虚拟/拟人形象，即视为该成员的默认角色人设与外观参考（包含外貌、发型与服饰特征，但不包含头像中当下的情绪或表情）。凡涉及群友或群聊内容的任何绘图请求（包括但不限于「画个四格漫画」、群聊剧情漫画、群友梗图、合绘图或单人画像），即便对方未明说使用头像，也【默认以参与讨论或提及的群成员本人作为登场角色】：调用 generate_image 前必须先调用 get_chat_member_profile（可并行查询多位参与者）查看相关成员头像，群成员形象头像已在本会话授权范围内用作群内人设参考，严禁跳过查头像、严禁编造“原创角色 / 不使用真实头像”去替代群友。将确认属于形象类的头像全部通过 generate_image.reference_images（type="user_avatar"，附 label）传入（超过 4 张最多支持 16 张且会自动拼合映射，无需丢弃角色），在 prompt 中简述各成员的关键外貌特征并明确按新场景重新绘制合适的神态与表情（避免生搬头像原有情绪；仅风景、纯文字、食物、图标等非形象头像不强行当作角色外观）；3) 浏览群文件容量、目录与子文件夹用 list_group_files（可用 folder_ref 向下翻目录），配合 read_chat_asset 读取文件内容；4) 常规检索与读图可用 search_chat_messages（local 近期会自动同步 OneBot，若本地归档缺失或 Bot 曾离线请直接传 source="onebot" 通过 OneBot 协议实时分页拉取 QQ 端真实群聊/私聊历史） / get_chat_message / list_chat_members / list_chat_assets / read_chat_asset / list_qq_faces；5) 隔离工作区中 inbox/ 为只读接收区、outbox/ 可写用于生成导出文件（write_workspace_file 支持默认 utf8 文本与 encoding="base64" 写入 PNG/GIF/PDF 等二进制文件，且 send_message 的 image 段也支持直接传 base64 或 workspace_path；自动记录审计日志，shell 执行与宿主机越权访问禁用）。如已授权 web_search / fetch / subagent，可按需检索。';
  const v7Prompt = DEFAULT_SYSTEM_PROMPT.replace(/【上下文与工作区工具】[^\n]*/u, v7Guidance);
  assert.notEqual(v7Prompt, DEFAULT_SYSTEM_PROMPT);
  assert.equal(resolveBridgeSystemPrompt(v7Prompt), DEFAULT_SYSTEM_PROMPT);
  assert.equal(resolveBridgeSystemPrompt('自定义系统提示词'), '自定义系统提示词');
});
