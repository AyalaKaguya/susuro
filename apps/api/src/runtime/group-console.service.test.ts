import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { AwarenessEngine, ChatContextStore, ConfigService, PermissionEngine } from '@susuro/core';
import type { OneBotClient, OneBotQueryAction, RecordData } from '@susuro/core';
import { GroupConsoleService } from './group-console.service.js';
import type { SusuroRuntimeService } from './susuro-runtime.service.js';

const TINY_JPEG = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 255, 217]);
const TINY_PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);

test('GroupConsoleService serves group info, member profile, avatars, and group files', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-group-console-'));
  const originalFetch = globalThis.fetch;
  let connected = true;

  globalThis.fetch = (async input => {
    const url = String(input);
    if (url.includes('p.qlogo.cn/gh/100000001')) {
      return new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } });
    }
    if (url.includes('qlogo.cn')) {
      return new Response(TINY_JPEG, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    }
    if (url === 'https://dl.qq.com/report.txt') {
      return new Response('group file body', { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    if (url.startsWith('https://pan.qun.qq.com/cgi-bin/group_file/get_file_list?')) {
      const args = new URL(url).searchParams;
      assert.equal(args.get('cnt'), '20');
      if (args.get('folder_id') === 'f-root') return Response.json({
        ec: 0, next_index: 0, file_list: [{ type: 1, id: 'file-sub-1', name: 'week1.txt', owner_uin: 20003, size: 100 }],
      });
      if (args.get('start_index') === '20') return Response.json({ ec: 0, next_index: 0, file_list: [
        { type: 1, id: 'older', name: 'older.txt' },
      ] });
      return Response.json({ ec: 0, next_index: 20, file_list: [
        { type: 2, id: 'f-root', name: '周报' },
        { type: 1, id: 'file-1', name: 'report.txt', bus_id: 102, size: 15, owner_uin: 20001 },
      ] });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  try {
    const configService = new ConfigService({
      baseDir: dir,
      configPath: path.join(dir, 'missing.toml'),
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
        QQ_PRIVATE_ENABLED: '1',
      },
    });
    const tSec = Math.floor(Date.UTC(2026, 11, 8, 12, 0, 0) / 1000);
    const onebot = {
      async getGroupFileWebCookies() { return 'skey=unit-test; uin=o100000005'; },
      async query(action: OneBotQueryAction, params: RecordData = {}) {
        switch (action) {
          case 'get_group_info':
            return { group_id: 100000001, group_name: '运维研发群', member_count: 42, max_member_count: 500 };
          case 'get_group_detail_info':
            return { group_id: 100000001, group_name: '运维研发群', group_memo: '值班群', group_all_shut: false };
          case 'get_group_member_list':
            return [
              { user_id: 20001, nickname: '张三', card: '张三Dev', role: 'member' },
              { user_id: 20003, nickname: '王五', role: 'owner' },
            ];
          case '_get_group_notice':
            return [{ notice_id: 'n-1', sender_id: 20003, publish_time: tSec, message: { text: '注意发布窗口' }, pinned: 1 }];
          case 'get_group_honor_info':
            return { current_talkative: { user_id: 20001, nickname: '张三', day_count: 3 } };
          case 'get_group_member_info':
            if (Number(params.user_id) === 20001) {
              return { group_id: 100000001, user_id: 20001, nickname: '张三', card: '张三Dev', role: 'member', area: '0-0-0', level: '9' };
            }
            return undefined;
          case 'get_stranger_info':
            if (Number(params.user_id) === 20001) {
              return { user_id: 20001, nickname: '张三', province: '浙江', city: '杭州', qqLevel: 55, longNick: 'Stay sharp' };
            }
            return undefined;
          case 'get_group_file_system_info':
            return { file_count: 6, limit_count: 100, used_space: 2048, total_space: 1024 * 1024 };
          case 'get_group_file_url':
            if (params.file_id === 'file-1') return { url: 'https://dl.qq.com/report.txt' };
            return undefined;
          default:
            return undefined;
        }
      },
    };
    const awareness = new AwarenessEngine(configService, onebot as unknown as OneBotClient);
    const permission = new PermissionEngine(configService);
    const runtime = {
      configService,
      awareness,
      permission,
      onebot,
      bridge: { contextStore: new ChatContextStore({ botId: 100000005, onebot: onebot as unknown as OneBotClient }) },
      isOneBotConnected: () => connected,
    } as unknown as SusuroRuntimeService;
    const service = new GroupConsoleService(runtime);

    const info = await service.getGroupInfo('100000001', { includeHonors: true });
    assert.equal(info.groupName, '运维研发群');
    assert.equal(info.owner?.userId, 20003);
    assert.equal(info.notices.length, 1);
    assert.equal(info.honors?.currentTalkative?.dayCount, 3);
    assert.equal(info.avatarEndpoint, '/api/groups/100000001/avatar');

    const groupAvatar = await service.getGroupAvatar('100000001');
    assert.equal(groupAvatar.mimeType, 'image/png');
    assert.deepEqual(groupAvatar.bytes, TINY_PNG);

    const profile = await service.getMemberProfile('100000001', '20001');
    assert.equal(profile.displayName, '张三Dev');
    assert.equal(profile.qqLevel, 55);
    assert.equal(profile.signature, 'Stay sharp');
    assert.equal(profile.location?.display, '浙江 · 杭州');

    const memberAvatar = await service.getMemberAvatar('100000001', '20001');
    assert.equal(memberAvatar.mimeType, 'image/jpeg');
    assert.deepEqual(memberAvatar.bytes, TINY_JPEG);

    const rootFiles = await service.listGroupFiles('100000001', { includeSystemInfo: true });
    assert.equal(rootFiles.systemInfo?.fileCount, 6);
    assert.equal(rootFiles.folders[0]?.folderId, 'f-root');
    assert.equal(rootFiles.files[0]?.uploaderName, '张三Dev');
    assert.ok(rootFiles.hasMore && rootFiles.nextCursor);
    const older = await service.listGroupFiles('100000001', { cursor: rootFiles.nextCursor });
    assert.equal(older.files[0]?.fileName, 'older.txt');
    assert.equal(older.hasMore, false);

    const subFiles = await service.listGroupFiles('100000001', { folderId: 'f-root' });
    assert.equal(subFiles.files[0]?.fileName, 'week1.txt');

    const downloaded = await service.downloadGroupFile('100000001', 'file-1', { busid: 102, name: '../report.txt' });
    assert.equal(downloaded.fileName, 'report.txt');
    assert.equal(downloaded.bytes.toString('utf8'), 'group file body');

    // Validation & isolation checks
    await assert.rejects(service.getGroupInfo('999999999'), NotFoundException);
    await assert.rejects(service.getMemberProfile('100000001', 'abc'), BadRequestException);
    await assert.rejects(service.getMemberProfile('private:20001', '20002'), NotFoundException);
    connected = false;
    await assert.rejects(service.listGroupFiles('100000001'), BadRequestException);
    await permission.audit.flush();
  } finally {
    globalThis.fetch = originalFetch;
    await rm(dir, { recursive: true, force: true });
  }
});

test('group file fallbacks require a scoped listing and media URLs stay on trusted hosts', async t => {
  const group = 1;
  const scope = String(group);
  const member = 2;
  const otherGroup = 3;
  const destinations = new Map([
    ['external', 'https://media.example.test/file'],
    ['redirect', 'https://down.ftn.qq.com/redirect'],
  ]);
  const fallbacks: unknown[] = [];
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input);
    requests.push(url);
    if (url === destinations.get('redirect')) {
      return new Response(null, { status: 302, headers: { location: 'http://inventory.internal/file' } });
    }
    return new Response('untrusted payload');
  });
  const service = new GroupConsoleService({
    configService: { get: () => ({ qq: { groupIds: [group], botId: 4 } }) },
    awareness: { roster: { getMember: () => undefined }, getSpeakerStats: () => [] },
    isOneBotConnected: () => true,
    bridge: { contextStore: {
      hasObservedGroupFile: (queryScope: string, fileId: string) => queryScope === scope && fileId === 'listed',
    } },
    onebot: {
      async query(action: OneBotQueryAction, params: RecordData) {
        switch (action) {
          case 'get_group_member_info':
            return { group_id: otherGroup, user_id: member, nickname: 'Member' };
          case 'get_group_file_url':
            return { url: destinations.get(String(params.file_id)) };
          case 'get_group_root_files':
          case 'get_group_files_by_folder':
            assert.fail('下载时不应遍历文件目录');
          case 'get_file':
            fallbacks.push(params.file_id);
            return { file_name: 'report.txt', base64: Buffer.from('verified group file').toString('base64') };
          default:
            return undefined;
        }
      },
    },
  } as unknown as SusuroRuntimeService);

  await assert.rejects(service.getMemberAvatar(scope, String(member)), NotFoundException);
  await assert.rejects(service.downloadGroupFile(scope, 'unlisted'), NotFoundException);
  assert.deepEqual(fallbacks, []);
  assert.deepEqual(requests, []);

  const downloaded = await service.downloadGroupFile(scope, 'listed');
  assert.equal(downloaded.fileName, 'report.txt');
  assert.equal(downloaded.bytes.toString('utf8'), 'verified group file');
  assert.deepEqual(fallbacks, ['listed']);

  await assert.rejects(service.downloadGroupFile(scope, 'external'), NotFoundException);
  await assert.rejects(service.downloadGroupFile(scope, 'redirect'), NotFoundException);
  assert.deepEqual(requests, [destinations.get('redirect')]);
  assert.deepEqual(fallbacks, ['listed']);
});
