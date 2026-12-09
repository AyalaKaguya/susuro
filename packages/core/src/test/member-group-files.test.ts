import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ChatContextStore } from '../bridge/chat-context-store.js';
import { ChatMcpServer } from '../bridge/chat-mcp-server.js';
import { fetchQqAvatarBytes } from '../bridge/qq-profile.js';
import { AwarenessEngine } from '../infra/awareness/engine.js';
import { ConfigService } from '../infra/config/service.js';
import { PermissionEngine } from '../infra/permission/engine.js';
import { SandboxManager } from '../infra/sandbox/manager.js';
import type { OneBotClient, OneBotQueryAction } from '../onebot/client.js';
import type { RecordData } from '../onebot/protocol.js';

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
