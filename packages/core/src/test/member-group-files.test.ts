import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ChatContextStore } from '../bridge/chat-context-store.js';
import { ChatMcpServer } from '../bridge/chat-mcp-server.js';
import {
  downloadQqBoundedBytes,
  fetchQqAvatarBytes,
  normalizeRawGroupInfo,
  normalizeRawGroupNotices,
  normalizeRawMemberProfile,
} from '../bridge/qq-profile.js';
import { AwarenessEngine } from '../infra/awareness/engine.js';
import { GroupRosterCache } from '../infra/awareness/roster.js';
import { ConfigService } from '../infra/config/service.js';
import { PermissionEngine } from '../infra/permission/engine.js';
import { SandboxManager } from '../infra/sandbox/manager.js';
import type { OneBotClient, OneBotQueryAction } from '../onebot/client.js';
import { parseMessageContent, type QQSegment, type RecordData } from '../onebot/protocol.js';

const TINY_JPEG = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 255, 217]);
const TINY_PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);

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

test('member profile, group info, and group files MCP tools work cleanly without leaking raw IDs or URLs', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-member-group-files-'));
  const originalFetch = globalThis.fetch;
  let perm: PermissionEngine | undefined;
  let server: ChatMcpServer | undefined;

  const visitedUrls: string[] = [];
  globalThis.fetch = (async input => {
    const url = String(input);
    visitedUrls.push(url);
    if (url.includes('p.qlogo.cn/gh/100000001')) {
      return new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } });
    }
    if (url.includes('qlogo.cn')) {
      return new Response(TINY_JPEG, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    }
    if (url.startsWith('https://dl.qq.com/sub-spec.md')) {
      return new Response('# 设计规范\n群文件正文内容\n', { status: 200, headers: { 'content-type': 'text/markdown' } });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  try {
    const cfgSvc = new ConfigService({
      baseDir: tmpDir,
      configPath: path.join(tmpDir, 'nonexistent.toml'),
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
        QQ_PRIVATE_ENABLED: '1',
      },
    });
    perm = new PermissionEngine(cfgSvc, undefined, uid => uid === 20001);
    const sandbox = new SandboxManager(() => cfgSvc.get().sandbox, perm.audit);

    const tSec = Math.floor(Date.UTC(2026, 11, 8, 12, 0, 0) / 1000);
    const onebot = {
      async query(action: OneBotQueryAction, params: RecordData = {}) {
        switch (action) {
          case 'get_group_info':
            return {
              group_id: 100000001,
              group_name: '架构研发群',
              member_count: 88,
              max_member_count: 500,
              group_memo: '每周四晚讨论架构，群主QQ:20003',
              group_create_time: tSec - 86_400 * 30,
              group_level: 4,
            };
          case 'get_group_detail_info':
            return {
              group_id: 100000001,
              group_name: '架构研发群',
              member_count: 88,
              max_member_count: 500,
              group_all_shut: 0,
            };
          case 'get_group_member_list':
            return [
              { user_id: 20001, nickname: '张三', card: '张三Dev', role: 'member', area: '中国-广东-深圳' },
              { user_id: 20002, nickname: '李四', role: 'admin' },
              { user_id: 20003, nickname: '王五', role: 'owner' },
            ];
          case 'get_group_member_info':
            if (Number(params.user_id) === 20001) {
              return {
                group_id: 100000001,
                user_id: 20001,
                nickname: '张三',
                card: '张三Dev',
                role: 'member',
                sex: 'male',
                age: 26,
                area: '0-0-0',
                level: '18',
                title: '深夜焊武帝',
                title_expire_time: tSec + 86_400,
                join_time: tSec - 3600 * 24,
                last_sent_time: tSec - 60,
              };
            }
            if (Number(params.user_id) === 20002) {
              return {
                group_id: 100000001,
                user_id: 20002,
                nickname: '李四',
                role: 'admin',
                area: '0-0-0',
              };
            }
            return undefined;
          case 'get_stranger_info':
            if (Number(params.user_id) === 20001) {
              return {
                user_id: 20001,
                nickname: '张三',
                longNick: '写代码的夜猫子 20001',
                qqLevel: 77,
                country: '中国',
                province: '广东',
                city: '深圳',
                homeTown: '0-0-0',
                birthday_year: 2000,
                birthday_month: 5,
                birthday_day: 20,
              };
            }
            if (Number(params.user_id) === 20002) {
              return {
                user_id: 20002,
                nickname: '李四',
                country: '0',
                province: '0-0-0',
                city: '',
              };
            }
            return undefined;
          case '_get_group_notice':
            return [
              {
                notice_id: 'notice-1',
                sender_id: 20003,
                publish_time: tSec - 1200,
                message: { text: '请查阅子目录里的设计文档，联系20002', images: [{ id: '1' }] },
                pinned: 1,
              },
            ];
          case 'get_group_honor_info':
            return {
              current_talkative: {
                user_id: 20001,
                nickname: '张三',
                avatar: 'https://q1.qlogo.cn/g?b=qq&nk=20001&s=640',
                day_count: 5,
              },
              talkative_list: [],
              performer_list: [],
              legend_list: [],
              strong_newbie_list: [],
              emotion_list: [],
            };
          case 'get_group_file_system_info':
            return {
              file_count: 14,
              limit_count: 1000,
              used_space: 4096,
              total_space: 10_485_760,
            };
          case 'get_group_root_files':
            return {
              folders: [
                {
                  folder_id: 'fld-arch-001',
                  folder_name: '架构文档',
                  create_time: tSec - 7200,
                  creator: 20002,
                  creator_name: '李四',
                  total_file_count: 2,
                },
              ],
              files: [
                {
                  file_id: 'file-root-001',
                  file_name: 'README.txt',
                  busid: 102,
                  file_size: 120,
                  upload_time: tSec - 600,
                  uploader: 20001,
                  uploader_name: '张三',
                },
              ],
            };
          case 'get_group_files_by_folder':
            assert.equal(params.folder_id, 'fld-arch-001');
            return {
              folders: [],
              files: [
                {
                  file_id: 'file-sub-002',
                  file_name: 'sub-spec.md',
                  busid: 102,
                  file_size: 28,
                  upload_time: tSec - 300,
                  download_times: 3,
                  uploader: 20002,
                  uploader_name: '李四',
                },
              ],
            };
          case 'get_group_file_url':
            if (params.file_id === 'file-sub-002') {
              return { url: 'https://dl.qq.com/sub-spec.md' };
            }
            return undefined;
          default:
            return undefined;
        }
      },
    };

    const awareness = new AwarenessEngine(cfgSvc, onebot as unknown as OneBotClient);
    const store = new ChatContextStore({
      botId: 100000005,
      awareness,
      onebot: onebot as unknown as OneBotClient,
      sandbox,
      getManagedGroupIds: () => [100000001],
    });
    server = new ChatMcpServer(store, {
      resolvePermissions: (_scope, actor) => (actor ? perm!.resolvePermissions(actor) : undefined),
      sendSegments: async () => ({ sent: true, messageId: '1' }),
      sendForwardBundle: async () => ({ sent: true, messageId: '2' }),
      sendFile: async () => ({ sent: true, fileName: 'out.txt' }),
    });
    await server.start();

    const memberToken = server.registerSession('100000001', {
      scopeId: '100000001',
      userId: 20001,
      qqRole: 'member',
    });

    const memberTools = ((await callMcp(server, memberToken, 'tools/list')).result as {
      tools: Array<{ name: string }>;
    }).tools.map(t => t.name);
    assert.ok(memberTools.includes('get_chat_member_profile'));
    assert.ok(memberTools.includes('get_chat_group_info'));
    assert.ok(memberTools.includes('list_group_files'));

    // 1. Default user_ref (current speaker u1=20001): merges member+stranger info, strips 0-0-0 hometown, fetches avatar
    const profRes = (await callMcp(server, memberToken, 'tools/call', {
      name: 'get_chat_member_profile',
      arguments: {},
    })).result as { isError: boolean; content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> };
    assert.equal(profRes.isError, false);
    const profText = profRes.content[0]!.text!;
    assert.doesNotMatch(profText, /20001|100000001|qlogo\.cn/u);
    const profJson = JSON.parse(profText) as {
      user_ref: string;
      display_name: string;
      qq_level?: number;
      group_level?: string;
      title?: string;
      location: { display: string; country?: string; province?: string; city?: string; hometown?: string } | null;
      avatar?: { available: boolean; workspace_path?: string; mime_type?: string };
    };
    assert.equal(profJson.user_ref, 'u1');
    assert.equal(profJson.qq_level, 77);
    assert.equal(profJson.group_level, '18');
    assert.equal(profJson.title, '深夜焊武帝');
    assert.equal(profJson.location?.display, '中国 · 广东 · 深圳');
    assert.equal(profJson.location?.province, '广东');
    assert.equal(profJson.location?.city, '深圳');
    assert.equal(profJson.location?.hometown, undefined);
    assert.equal(profJson.avatar?.available, true);
    assert.equal(profJson.avatar?.mime_type, 'image/jpeg');
    assert.equal(profJson.avatar?.workspace_path, 'inbox/avatar_u1.jpg');
    assert.equal(profRes.content[1]?.type, 'image');
    assert.equal(profRes.content[1]?.mimeType, 'image/jpeg');
    assert.deepEqual(
      await readFile(await sandbox.resolveSafePath('100000001', 'inbox/avatar_u1.jpg')),
      TINY_JPEG,
    );

    // Verify 0-0-0 placeholder-only location on u2 resolves cleanly to null when include_avatar=false
    const membersRes = JSON.parse(((await callMcp(server, memberToken, 'tools/call', {
      name: 'list_chat_members',
      arguments: {},
    })).result as { content: Array<{ text: string }> }).content[0]!.text) as {
      members: Array<{ user_ref: string; display_name: string }>;
    };
    const u2Ref = membersRes.members.find(m => m.display_name === '李四')?.user_ref;
    assert.ok(u2Ref);
    const profU2 = (await callMcp(server, memberToken, 'tools/call', {
      name: 'get_chat_member_profile',
      arguments: { user_ref: u2Ref, include_avatar: false },
    })).result as { isError: boolean; content: Array<{ text?: string }> };
    assert.equal(profU2.isError, false);
    assert.equal(profU2.content.length, 1);
    assert.equal(JSON.parse(profU2.content[0]!.text!).location, null);

    // 2. Group info (with notices, honors, and group avatar): zero raw ID/URL leaks
    const groupRes = (await callMcp(server, memberToken, 'tools/call', {
      name: 'get_chat_group_info',
      arguments: { include_avatar: true, include_honors: true },
    })).result as { isError: boolean; content: Array<{ type: string; text?: string; mimeType?: string }> };
    assert.equal(groupRes.isError, false);
    const groupText = groupRes.content[0]!.text!;
    assert.doesNotMatch(groupText, /100000001|20001|20002|20003|qlogo\.cn/u);
    const groupJson = JSON.parse(groupText) as {
      group_name: string;
      member_count: number;
      max_member_count: number;
      owner?: { user_ref: string };
      admins: Array<{ user_ref: string }>;
      notices: Array<{ text: string; pinned?: boolean }>;
      honors?: { current_talkative?: { user_ref: string; day_count?: number } };
      avatar?: { available: boolean; workspace_path?: string };
    };
    assert.equal(groupJson.group_name, '架构研发群');
    assert.equal(groupJson.member_count, 88);
    assert.equal(groupJson.max_member_count, 500);
    assert.ok(groupJson.owner?.user_ref);
    assert.equal(groupJson.admins.length, 1);
    assert.equal(groupJson.notices.length, 1);
    assert.equal(groupJson.notices[0]?.pinned, true);
    assert.equal(groupJson.honors?.current_talkative?.user_ref, 'u1');
    assert.equal(groupJson.honors?.current_talkative?.day_count, 5);
    assert.equal(groupJson.avatar?.workspace_path, 'inbox/avatar_group.png');
    assert.equal(groupRes.content[1]?.mimeType, 'image/png');

    // 3. Group files root -> subfolder via opaque folder_ref -> read_chat_asset(asset_ref)
    const rootFilesRes = (await callMcp(server, memberToken, 'tools/call', {
      name: 'list_group_files',
      arguments: {},
    })).result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(rootFilesRes.isError, false);
    assert.doesNotMatch(rootFilesRes.content[0]!.text, /fld-arch-001|20001|20002|100000001/u);
    const rootFilesJson = JSON.parse(rootFilesRes.content[0]!.text) as {
      system_info?: { file_count?: number; total_space_bytes?: number };
      folders: Array<{ folder_ref: string; folder_name: string }>;
      files: Array<{ asset_ref: string; name: string }>;
    };
    assert.equal(rootFilesJson.system_info?.file_count, 14);
    assert.equal(rootFilesJson.folders[0]?.folder_name, '架构文档');
    const folderRef = rootFilesJson.folders[0]!.folder_ref;
    assert.match(folderRef, /^f\d+$/u);

    const subFilesRes = (await callMcp(server, memberToken, 'tools/call', {
      name: 'list_group_files',
      arguments: { folder_ref: folderRef, query: 'spec' },
    })).result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(subFilesRes.isError, false);
    const subFilesJson = JSON.parse(subFilesRes.content[0]!.text) as {
      folder_ref: string;
      files: Array<{ asset_ref: string; name: string; download_times?: number }>;
    };
    assert.equal(subFilesJson.folder_ref, folderRef);
    assert.equal(subFilesJson.files[0]?.name, 'sub-spec.md');
    assert.equal(subFilesJson.files[0]?.download_times, 3);

    const readSubFile = (await callMcp(server, memberToken, 'tools/call', {
      name: 'read_chat_asset',
      arguments: { asset_ref: subFilesJson.files[0]!.asset_ref },
    })).result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(readSubFile.isError, false);
    assert.match(readSubFile.content[0]!.text, /群文件正文内容/u);

    const badFolder = (await callMcp(server, memberToken, 'tools/call', {
      name: 'list_group_files',
      arguments: { folder_ref: 'f999' },
    })).result as { isError: boolean };
    assert.equal(badFolder.isError, true);

    // 4. Private chat: peer member works for member profile; group info & group files are hidden and rejected
    const privToken = server.registerSession('private:20001', {
      scopeId: 'private:20001',
      userId: 20001,
      privateSubType: 'friend',
    });
    const privTools = ((await callMcp(server, privToken, 'tools/list')).result as {
      tools: Array<{ name: string }>;
    }).tools.map(t => t.name);
    assert.ok(privTools.includes('get_chat_member_profile'));
    assert.equal(privTools.includes('get_chat_group_info'), false);
    assert.equal(privTools.includes('list_group_files'), false);

    const privProf = (await callMcp(server, privToken, 'tools/call', {
      name: 'get_chat_member_profile',
      arguments: { include_avatar: false },
    })).result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(privProf.isError, false);
    assert.equal(JSON.parse(privProf.content[0]!.text).scope_type, 'private');

    const privGroupErr = (await callMcp(server, privToken, 'tools/call', {
      name: 'get_chat_group_info',
      arguments: {},
    })).result as { isError: boolean };
    assert.equal(privGroupErr.isError, true);

    const privFilesErr = (await callMcp(server, privToken, 'tools/call', {
      name: 'list_group_files',
      arguments: {},
    })).result as { isError: boolean };
    assert.equal(privFilesErr.isError, true);

    // 5. Even if stranger manually gets memory_access=true in TOML, stranger role is denied member/group/file tools
    const strangerToml = path.join(tmpDir, 'stranger.toml');
    await writeFile(strangerToml, '[permissions.roles.stranger.chat_capabilities]\nmemory_access = true\n');
    const customCfg = new ConfigService({
      baseDir: tmpDir,
      configPath: strangerToml,
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
        QQ_PRIVATE_ENABLED: '1',
      },
    });
    const customPerm = new PermissionEngine(customCfg, undefined, uid => uid === 20001);
    const gatedServer = new ChatMcpServer(store, {
      resolvePermissions: (_scope, actor) => (actor ? customPerm.resolvePermissions(actor) : undefined),
      sendSegments: async () => ({ sent: true, messageId: '1' }),
      sendForwardBundle: async () => ({ sent: true, messageId: '2' }),
      sendFile: async () => ({ sent: true, fileName: 'out.txt' }),
    });
    await gatedServer.start();
    try {
      const strangerTok = gatedServer.registerSession('private:99901', {
        scopeId: 'private:99901',
        userId: 99901,
        privateSubType: 'friend',
      });
      const strangerTools = ((await gatedServer.handleRpcEnvelope({
        method: 'POST',
        url: '/mcp',
        authorization: gatedServer.getMcpDeclaration(strangerTok).headers.find(h => h.name === 'Authorization')!.value,
        sessionToken: strangerTok,
        rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      })).body as { result: { tools: Array<{ name: string }> } }).result.tools.map(t => t.name);
      assert.equal(strangerTools.includes('get_chat_member_profile'), false);
      assert.equal(strangerTools.includes('get_chat_group_info'), false);
      assert.equal(strangerTools.includes('list_group_files'), false);
    } finally {
      await gatedServer.stop();
      await customPerm.audit.flush();
    }
    assert.ok(visitedUrls.some(u => u.includes('qlogo.cn')));
  } finally {
    globalThis.fetch = originalFetch;
    await server?.stop();
    await perm?.audit.flush();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('fetchQqAvatarBytes allows trusted qlogo redirects and blocks untrusted redirect targets', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async input => {
      const url = String(input);
      if (url === 'https://q1.qlogo.cn/start') {
        return new Response(null, { status: 302, headers: { location: 'https://thirdqq.qlogo.cn/final.png' } });
      }
      if (url === 'https://thirdqq.qlogo.cn/final.png') {
        return new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (url === 'https://q1.qlogo.cn/evil-redirect') {
        return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:4000/secret' } });
      }
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;

    const ok = await fetchQqAvatarBytes(['https://q1.qlogo.cn/start']);
    assert.equal(ok.mimeType, 'image/png');
    assert.deepEqual(ok.buffer, TINY_PNG);

    await assert.rejects(fetchQqAvatarBytes(['https://q1.qlogo.cn/evil-redirect']));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const testBot = 1;
const testMember = 2;
const testGroup = 3;
const testScope = String(testGroup);

function makeMediaSandbox(baseDir: string): SandboxManager {
  const config = new ConfigService({
    baseDir,
    configPath: path.join(baseDir, 'missing.toml'),
    env: { ONEBOT_URL: 'ws://127.0.0.1:3001/', QQ_BOT_ID: String(testBot) },
  });
  return new SandboxManager(() => config.get().sandbox);
}

function recordMedia(store: ChatContextStore, segments: QQSegment[]) {
  return store.recordInbound({
    ...parseMessageContent(segments, testBot),
    kind: 'message', groupId: testScope, userId: testMember, botId: testBot,
    ts: Date.now(), trust: 'NORMAL',
  });
}

test('media downloads validate the initial origin and at most two manual redirects', async t => {
  const redirects = new Map<string, string>();
  const requests: Array<{ url: string; redirect?: RequestRedirect }> = [];
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], options?: RequestInit) => {
    const url = String(input);
    requests.push({ url, redirect: options?.redirect });
    const location = redirects.get(url);
    return location ? new Response(null, { status: 302, headers: { location } }) : new Response(TINY_PNG);
  });
  const download = (url: string, qqOnly?: boolean) => downloadQqBoundedBytes(url, 1024, 1000, qqOnly);

  for (const host of ['gchat.qpic.cn', 'dl.qq.com', 'q1.qlogo.cn', 'media.gtimg.cn', 'multimedia.nt.qq.com.cn', 'down.ftn.qq.com']) {
    assert.deepEqual((await download(`https://${host}/image`)).buffer, TINY_PNG);
  }
  const start = 'https://dl.qq.com/start';
  const via = 'https://dl.qq.com/via';
  const end = 'https://multimedia.nt.qq.com.cn/end';
  redirects.set(start, '/via');
  redirects.set(via, end);
  assert.deepEqual((await download(start)).buffer, TINY_PNG);
  assert.deepEqual(requests.slice(-3).map(r => r.url), [start, via, end]);
  redirects.set(end, '/third-hop');
  await assert.rejects(download(start), /redirect rejected/u);
  assert.deepEqual(requests.slice(-3).map(r => r.url), [start, via, end]);

  const before = requests.length;
  await assert.rejects(download('https://dl.qq.com.example.test/file'), /download host/u);
  for (const host of [
    'localhost', 'printer.local.', 'service.internal', '127.9.8.7', '0x7f000001', '0.1.2.3',
    '10.1.2.3', '172.31.1.2', '192.168.1.2', '169.254.1.2', '100.64.1.2',
    '[::1]', '[fd00::1]', '[fe80::1]', '[::ffff:192.168.1.2]', '[::ffff:7f00:1]',
  ]) {
    await assert.rejects(download(`http://${host}/image`, false), /download host/u);
  }
  assert.equal(requests.length, before);

  redirects.set(via, 'https://dl.qq.com.example.test/redirect');
  await assert.rejects(download(start), /redirect host/u);
  assert.deepEqual(requests.slice(before).map(r => r.url), [start, via]);

  const publicUrl = 'https://media.example.test/file';
  assert.deepEqual((await download(publicUrl, false)).buffer, TINY_PNG);
  redirects.set(publicUrl, 'http://[::ffff:169.254.1.2]/file');
  await assert.rejects(download(publicUrl, false), /redirect host/u);
  assert.deepEqual(requests.slice(-2).map(r => r.url), [publicUrl, publicUrl]);
  assert.ok(requests.every(r => r.redirect === 'manual'));

  const onebot = { async query() { return { url: 'https://cdn.example.test/file' }; } };
  const store = new ChatContextStore({ botId: testBot, onebot: onebot as unknown as OneBotClient });
  const inbound = recordMedia(store, [{ type: 'file', data: { file_id: 'test-file', name: 'notes.txt', url: publicUrl } }]);
  const beforeAsset = requests.length;
  await assert.rejects(store.readAsset(testScope, inbound.assetRefs[0]!), /download host/u);
  assert.equal(requests.length, beforeAsset);
});

test('group file search leaves active chat assets and earlier matches in the archive', async () => {
  const files = [
    { file_id: 'match-first', file_name: 'target-report.txt' },
    ...Array.from({ length: 305 }, (_, index) => ({ file_id: `skip-${index}`, file_name: `unrelated-${index}.txt` })),
    { file_id: 'match-second', file_name: 'notes.txt', uploader_name: 'Target Author' },
    { file_id: 'match-over-limit', file_name: 'target-summary.txt' },
  ];
  const onebot = { async query(action: OneBotQueryAction) { return action === 'get_group_root_files' ? { files } : undefined; } };
  const store = new ChatContextStore({ botId: testBot, onebot: onebot as unknown as OneBotClient });
  const inbound = recordMedia(store, [{ type: 'image', data: { file: 'active-image.png' } }]);
  const result = await store.listGroupFiles(testScope, { query: 'target', limit: 2 });
  assert.deepEqual(result.files.map(file => file.name), ['target-report.txt', 'notes.txt']);
  const active = await store.listAssets(testScope, { kind: 'image' });
  assert.deepEqual(active.map(asset => asset.asset_ref), inbound.assetRefs);

  const byRef = await store.listGroupFiles(testScope, { query: result.files[0]!.asset_ref });
  assert.deepEqual(byRef.files, result.files.slice(0, 1));
});

test('pruned file and image caches redownload, including vision reads through a missing cache path', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-media-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sandbox = makeMediaSandbox(dir);
  const store = new ChatContextStore({ botId: testBot, sandbox });
  const imageUrl = 'https://gchat.qpic.cn/sample.png';
  const fileUrl = 'https://down.ftn.qq.com/notes.txt';
  const fetches = t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0]) => String(input) === imageUrl
    ? new Response(TINY_PNG, { headers: { 'content-type': 'image/png' } })
    : new Response('cached file contents'));
  const { assetRefs: [imageRef, fileRef] } = recordMedia(store, [
    { type: 'image', data: { url: imageUrl } },
    { type: 'file', data: { name: 'notes.txt', url: fileUrl } },
  ]);
  const image = await store.readAsset(testScope, imageRef!);
  const file = await store.readAsset(testScope, fileRef!);
  assert.ok(image.kind === 'image' && file.kind === 'file');
  const imagePath = await sandbox.resolveSafePath(testScope, image.workspace_path);
  const filePath = await sandbox.resolveSafePath(testScope, file.workspace_path);
  await Promise.all([rm(imagePath), rm(filePath)]);

  assert.deepEqual(await store.readAsset(testScope, imageRef!), image);
  assert.deepEqual(await store.readAsset(testScope, fileRef!), file);
  assert.deepEqual(await readFile(imagePath), TINY_PNG);
  assert.equal(await readFile(filePath, 'utf8'), 'cached file contents');
  assert.equal(fetches.mock.callCount(), 4);

  await rm(imagePath);
  t.mock.method(sandbox, 'resolveSafePath', async () => {
    throw Object.assign(new Error('Cache parent disappeared'), { code: 'ENOTDIR' });
  });
  assert.deepEqual(await store.readImageForVision(testScope, imageRef!), {
    mimeType: 'image/png', data: TINY_PNG.toString('base64'),
  });
  assert.equal(fetches.mock.callCount(), 5);
  assert.equal((await store.listAssets(testScope, { kind: 'image' }))[0]?.cached_workspace_path, undefined);
  await assert.rejects(stat(imagePath), { code: 'ENOENT' });
});

test('member and group avatars stay inline in read-only sessions and a live refresh replaces the old format', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-avatar-cache-'));
  const sandbox = makeMediaSandbox(dir);
  const onebot = { async query() { return undefined; } };
  const store = new ChatContextStore({ botId: testBot, sandbox, onebot: onebot as unknown as OneBotClient });
  const server = new ChatMcpServer(store, {
    sendSegments: async () => ({ sent: false }),
    sendForwardBundle: async () => ({ sent: false }),
    sendFile: async () => ({ sent: false, fileName: 'unused.txt' }),
  });
  t.after(async () => {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  });
  let bytes = TINY_JPEG;
  const fetches = t.mock.method(globalThis, 'fetch', async () => new Response(bytes));
  await server.start();
  const actor = { scopeId: testScope, userId: testMember };
  const tool = async (token: string, name: string, args: Record<string, unknown>) =>
    (await callMcp(server, token, 'tools/call', { name, arguments: args })).result as {
      isError?: boolean;
      content: Array<{ text?: string; mimeType?: string }>;
    };

  for (const mode of ['replay_readonly', 'virtual'] as const) {
    const token = server.registerVirtualSession({ scopeId: testScope, actor, mode });
    for (const name of ['get_chat_member_profile', 'get_chat_group_info']) {
      const result = await tool(token, name, { include_avatar: true });
      assert.equal(result.isError, false);
      assert.equal(result.content[1]?.mimeType, 'image/jpeg');
      assert.equal(JSON.parse(result.content[0]!.text!).avatar.workspace_path, undefined);
    }
  }
  const inbox = await sandbox.resolveSafePath(testScope, 'inbox');
  await assert.rejects(stat(inbox), { code: 'ENOENT' });

  const token = server.registerSession(testScope, actor);
  for (const malformed of [null, 4, '', '   ']) {
    const member = await tool(token, 'get_chat_member_profile', { user_ref: malformed, include_avatar: false });
    assert.equal(member.isError, true);
    assert.match(member.content[0]!.text!, /user_ref/u);
    const folder = await tool(token, 'list_group_files', { folder_ref: malformed });
    assert.equal(folder.isError, true);
    assert.match(folder.content[0]!.text!, /folder_ref/u);
  }

  const first = await store.getMemberProfile(testScope, { actorUserId: testMember });
  const jpegCache = first.profile.avatar?.workspace_path;
  assert.ok(jpegCache && jpegCache.endsWith('.jpg'));
  const jpegPath = await sandbox.resolveSafePath(testScope, jpegCache);
  bytes = TINY_PNG;
  const refreshed = await store.getMemberProfile(testScope, { actorUserId: testMember, no_cache: true });
  assert.ok(refreshed.profile.avatar?.workspace_path?.endsWith('.png'));
  await assert.rejects(stat(jpegPath), { code: 'ENOENT' });
  const fetchCount = fetches.mock.callCount();
  const cached = await store.getMemberProfile(testScope, { actorUserId: testMember });
  assert.deepEqual(cached.profile.avatar, refreshed.profile.avatar);
  assert.equal(cached.avatarImage?.mimeType, 'image/png');
  assert.equal(fetches.mock.callCount(), fetchCount);
});

test('profile and notice normalization skips OneBot placeholders before selecting fallbacks', () => {
  const seconds = 1_700_000_000;
  const avatar = 'https://q1.qlogo.cn/avatar.png';
  const rosterMember = { userId: testMember, age: 35, joinTime: seconds * 1000 };
  const member = normalizeRawMemberProfile(testMember,
    { nickname: '', nick: 'Member', age: 0, join_time: 0, avatar: '', avatar_url: avatar },
    { age: '24', longNick: ' ', signature: 'Member signature' }, rosterMember);
  assert.equal(member.nickname, 'Member');
  assert.equal(member.age, 24);
  assert.equal(member.signature, 'Member signature');
  assert.equal(member.avatarUrl, avatar);
  assert.equal(member.joinTimeMs, seconds * 1000);
  assert.equal(normalizeRawMemberProfile(testMember, { age: 0 }, { age: '0' }, rosterMember).age, 35);

  const group = normalizeRawGroupInfo(testGroup,
    { group_name: 'Group', group_memo: '', group_create_time: seconds, group_all_shut: true, avatar },
    { group_name: '', group_memo: ' ', group_create_time: 0, group_all_shut: 0, avatar: '' },
    { groupMemo: 'Cached memo' });
  assert.equal(group.groupName, 'Group');
  assert.equal(group.groupMemo, 'Cached memo');
  assert.equal(group.groupCreateTimeMs, seconds * 1000);
  assert.equal(group.allShut, false);
  assert.equal(group.avatarUrl, avatar);

  const notices = normalizeRawGroupNotices([{
    notice_id: '', id: 'notice', message: { text: '' }, text: '', content: 'Notice',
    publish_time: 0, pub_time: '', time: seconds, pinned: '', is_pinned: true,
  }]);
  assert.deepEqual(notices, [{ noticeId: 'notice', publishTimeMs: seconds * 1000, text: 'Notice', imageCount: 0, pinned: true }]);
});

test('roster refresh prunes departed members and retains observations when the gateway returns an empty list', async () => {
  const departed = testMember + 2;
  let members = [{ user_id: testMember, nickname: 'Present' }, { user_id: departed, nickname: 'Departed' }];
  const roster = new GroupRosterCache({
    async query<T>(action: OneBotQueryAction): Promise<T | undefined> {
      return action === 'get_group_member_list' ? members as T : undefined;
    },
  });
  await roster.ensureFresh(testScope, true);
  assert.ok(roster.getMember(testScope, departed));
  roster.observeSender(testScope, testMember, undefined, 1000);
  members = members.slice(0, 1);
  await roster.ensureFresh(testScope, true);
  assert.equal(roster.getRoster(testScope)?.members.size, 1);
  assert.equal(roster.getMember(testScope, testMember)?.lastActiveAt, 1000);

  members = [];
  await roster.ensureFresh(testScope, true);
  assert.equal(roster.getRoster(testScope)?.members.size, 1);
});
