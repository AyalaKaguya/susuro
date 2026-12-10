import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  AwarenessEngine,
  ConfigService,
  ContactDirectory,
  MemberPersonaStore,
  PermissionEngine,
} from '@susuro/core';
import type { OneBotClient, OneBotQueryAction } from '@susuro/core';
import { ConsoleEventBusService } from './console-event-bus.service.js';
import { GroupConsoleService } from './group-console.service.js';
import { PersonaConsoleService } from './persona-console.service.js';
import type { SusuroRuntimeService } from './susuro-runtime.service.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/hn8AAAAASUVORK5CYII=',
  'base64',
);
const TINY_JPEG = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 255, 217]);

test('PersonaConsoleService manages list/detail/image/note/delete and GroupConsoleService projects summaries', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-persona-console-'));
  const originalFetch = globalThis.fetch;
  let personas: MemberPersonaStore | undefined;

  globalThis.fetch = (async input => {
    const url = String(input);
    if (url.includes('qlogo.cn')) {
      return new Response(TINY_JPEG, { status: 200, headers: { 'content-type': 'image/jpeg' } });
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
        QQ_GROUP_IDS: '100000001,100000002',
      },
    });
    const onebot = {
      async query(action: OneBotQueryAction) {
        if (action === 'get_group_member_list') {
          return [{ user_id: 20001, nickname: '何言', card: '何言Dev', role: 'member' }];
        }
        return undefined;
      },
    };
    const awareness = new AwarenessEngine(configService, onebot as unknown as OneBotClient);
    await awareness.roster.ensureFresh('100000001', true);
    const directory = new ContactDirectory({ storageDir: path.join(dir, 'directory'), botId: 100000005 });
    const permission = new PermissionEngine(configService);
    personas = new MemberPersonaStore(path.join(dir, 'personas'));
    const consoleEvents = new ConsoleEventBusService();

    const runtime = {
      configService,
      awareness,
      directory,
      permission,
      personas,
      consoleEvents,
      onebot,
      isOneBotConnected: () => false,
      bridge: { getLoopStatus: () => ({ busy: false, activeTaskCount: 0, hasPrimarySession: false, turnCount: 0, lastUsedAt: null, queueLength: 0, contextMessageCount: 0 }) },
      images: { getMany: () => new Map() },
      audio: { getMany: () => new Map() },
    } as unknown as SusuroRuntimeService;

    const svc = new PersonaConsoleService(runtime);
    const groupSvc = new GroupConsoleService(runtime);

    // 404 when no persona image is stored
    await assert.rejects(() => svc.getPersonaImage('20001', { scope: 'effective', scopeId: '100000001' }), NotFoundException);

    // Upload global persona image
    const afterUpload = await svc.uploadPersonaImage('20001', { scope: 'global', bytes: TINY_PNG });
    assert.equal(afterUpload.effective.hasCustomImage, true);
    assert.equal(afterUpload.effective.imageSource, 'global');
    assert.equal(afterUpload.global?.hasImage, true);
    assert.match(afterUpload.global?.imageEndpoint ?? '', /^\/api\/personas\/20001\/image\?scope=global&v=/u);

    // Reject invalid image payload
    await assert.rejects(
      () => svc.uploadPersonaImage('20001', { scope: 'global', bytes: Buffer.from('garbage') }),
      BadRequestException,
    );

    // Add group override note
    const afterNote = await svc.updatePersonaNote('20001', {
      scope: 'group',
      scopeId: '100000001',
      appearanceNote: '黑框眼镜格子衫',
    });
    assert.equal(afterNote.effective.imageSource, 'global');
    assert.equal(afterNote.effective.noteSource, 'group_override');
    assert.equal(afterNote.effective.appearanceNote, '黑框眼镜格子衫');

    // Image serving returns raw PNG bytes
    const served = await svc.getPersonaImage('20001', { scope: 'effective', scopeId: '100000001' });
    assert.equal(served.mimeType, 'image/png');
    assert.deepEqual(served.bytes, TINY_PNG);

    // List personas filters by scopeId and query
    const listedG1 = svc.listPersonas({ scopeId: '100000001', q: '何言' });
    assert.equal(listedG1.length, 2);
    const listedG2 = svc.listPersonas({ scopeId: '100000002' });
    assert.equal(listedG2.length, 1);
    assert.equal(listedG2[0]?.scopeKind, 'global');

    // GroupConsoleService embeds effective persona summary
    const detail = groupSvc.getGroupDetail('100000001');
    const member = detail.members.find(m => m.userId === 20001);
    assert.equal(member?.persona?.hasCustomImage, true);
    assert.equal(member?.persona?.imageSource, 'global');
    assert.equal(member?.persona?.noteSource, 'group_override');
    assert.equal(member?.persona?.appearanceNote, '黑框眼镜格子衫');

    // Delete all layers -> fallback
    const cleared = await svc.deletePersona('20001', { scope: 'all', scopeId: '100000001' });
    assert.equal(cleared.effective.hasCustomImage, false);
    assert.equal(cleared.effective.imageSource, 'avatar_fallback');
    assert.equal(cleared.global, null);
    assert.equal(cleared.groupOverride, null);
    consoleEvents.onModuleDestroy();
  } finally {
    personas?.close();
    globalThis.fetch = originalFetch;
    await rm(dir, { recursive: true, force: true });
  }
});
