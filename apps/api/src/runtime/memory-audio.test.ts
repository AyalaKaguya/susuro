import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ONEBOT_MAX_MESSAGE_SEGMENTS, type QQInbound } from '@susuro/core';
import type { AudioEntry } from './audio-pipeline.js';
import { MemoryLabService } from './memory-lab.service.js';
import type { ScheduledTaskService } from './scheduled-task.service.js';
import type { SusuroRuntimeService } from './susuro-runtime.service.js';

test('late audio enters memory under its original message and failed audio stays out of consolidation', async () => {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'susuro-memory-audio-test-'));
  const entries = new Map<string, readonly AudioEntry[]>();
  let onResult: ((inbound: QQInbound) => void) | undefined;
  let onImageResult: ((inbound: QQInbound, memoryAllowed: boolean) => void) | undefined;
  const imageResults = new Map<string, { status: 'ready'; text: string }>();
  let imageMemoryRegistrations = 0;
  const scopeId = '123';
  const runtime = {
    rootDir,
    audio: {
      register: (inbound: QQInbound) => {
        const id = inbound.messageId!;
        if (!entries.has(id)) {
          entries.set(id, (inbound.audios ?? []).map(audio => ({
            segmentIndex: audio.segmentIndex,
            status: 'pending',
          })));
        }
        return entries.get(id);
      },
      get: (_scope: string, id: string) => entries.get(id) ?? [],
      subscribe: (listener: (inbound: QQInbound) => void) => {
        onResult = listener;
        return () => { onResult = undefined; };
      },
    },
    images: {
      register: (_inbound: QQInbound, memoryAllowed: boolean) => { if (memoryAllowed) imageMemoryRegistrations++; },
      get: (_scope: string, id: string) => imageResults.get(id),
      listMemoryImages: (scope: string, query: string) => scope === scopeId && query.includes('咖啡')
        ? [{ message: { msg_id: '4', timestamp: 123000, sender_id: '42', sender_name: '测试成员', content: '[图片]', reply_to: null },
          status: 'ready' as const, imageText: '一张咖啡杯的图片', imageCount: 1 }] : [],
      subscribe: (listener: (inbound: QQInbound, memoryAllowed: boolean) => void) => {
        onImageResult = listener;
        return () => { onImageResult = undefined; };
      },
      replayMemoryResults: () => {},
    },
    bridge: {
      setMemoryRecallProvider: () => {},
      contextStore: {
        isMessageRecalled: () => false,
        getMapper: () => ({
          toMsgRef: (id: string) => `test-ref-${id}`,
          sanitizeText: (text: string) => text,
        }),
      },
    },
    configService: {
      get: () => ({ qq: { botId: 24 } }),
      on: () => {},
      off: () => {},
      getEffectiveGroupConfig: () => ({ firewall: { memoryIngestEnabled: true, memoryRecallEnabled: true } }),
    },
    firewall: { setMemoryIngestHook: () => {} },
    isOneBotConnected: () => true,
    onebot: {
      query: () => ({
        messages: [{ content: [{ type: 'record', data: { file: 'forwarded-audio' } }] }],
      }),
    },
    getConfiguredScopeIds: () => [scopeId],
    getAwarenessDir: () => path.join(rootDir, 'awareness'),
    getAwarenessTimeline: () => [],
    getDirectoryGroupLabel: () => undefined,
    getGatewayModelsConfig: () => ({}),
    setMemoryPipelineBadgesProvider: () => {},
    emitMemoryEvent: () => {},
  } as unknown as SusuroRuntimeService;
  const memory = new MemoryLabService(runtime, {} as ScheduledTaskService);
  const inbound: QQInbound = {
    kind: 'message',
    groupId: scopeId,
    messageId: '1',
    userId: 42,
    botId: 24,
    sender: { card: '测试成员' },
    segments: [],
    audios: [{ segmentIndex: 0, kind: 'record', file: 'clip' }],
    text: '[语音]',
    directText: '',
    mentionedUserIds: [],
    isAtBot: false,
    hasForward: false,
    imageCount: 0,
    faceIds: [],
    ts: 123_000,
    trust: 'NORMAL',
  };
  try {
    await memory.onModuleInit();
    await memory.ingestHistoricalAudio(inbound);
    assert.equal(memory.listScopeAudio(scopeId, '').messages[0]?.status, 'pending');
    assert.deepEqual((await memory.getScopeMessages(scopeId)).messages, []);

    // Persisted pending rows should survive a service restart before the registry result is applied.
    memory.onModuleDestroy();
    entries.set('1', [{ segmentIndex: 0, status: 'ready', text: '测试群音频', tags: ['背景音乐'] }]);
    await memory.onModuleInit();
    const first = (await memory.getScopeMessages(scopeId)).messages;
    assert.equal(first[0]?.msg_id, '1');
    assert.match(first[0]?.content ?? '', /测试群音频/);
    assert.equal(memory.listScopeAudio(scopeId, '背景音乐').messages[0]?.message.sender_name, '测试成员');
    assert.match((await memory.recallForConversation({ scopeId, query: '测试群音频' }))?.formattedSection ?? '', /test-ref-1/);

    const failed = { ...inbound, messageId: '2' };
    await memory.ingestHistoricalAudio(failed);
    entries.set('2', [{ segmentIndex: 0, status: 'failed' }]);
    onResult?.(failed);
    assert.equal(memory.listScopeAudio(scopeId, '').messages.find(row => row.message.msg_id === '2')?.status, 'failed');
    assert.deepEqual((await memory.getScopeMessages(scopeId)).messages.map(msg => msg.msg_id), ['1']);

    entries.delete('1');
    onResult?.({ ...inbound, kind: 'recall' });
    assert.deepEqual(memory.listScopeAudio(scopeId, '测试群音频').messages, []);
    assert.equal((await memory.getScopeMessages(scopeId)).messages[0]?.content, '[语音已撤回]');

    const forward = {
      ...inbound,
      messageId: '3',
      text: '[语音] [合并转发]',
      hasForward: true,
      forwards: [{ id: 'bundle' }],
    };
    await memory.ingestHistoricalAudio(forward);
    const segments = entries.get('3') ?? [];
    assert.equal(segments.length, 2);
    assert.equal(segments[0]?.segmentIndex, 0);
    assert.ok((segments[1]?.segmentIndex ?? 0) >= ONEBOT_MAX_MESSAGE_SEGMENTS);

    const multimodal = { ...inbound, messageId: '4', images: [{ file: 'image.png' }], imageCount: 1 };
    await memory.ingestHistoricalAudio(multimodal);
    assert.equal(imageMemoryRegistrations, 1);
    imageResults.set('4', { status: 'ready', text: '一张咖啡杯的图片' });
    onImageResult?.(multimodal, true);
    onImageResult?.(multimodal, true);
    let imageRows = (await memory.getScopeMessages(scopeId)).messages.filter(msg => msg.msg_id === 'vision:4');
    assert.equal(imageRows.length, 1);
    assert.match(imageRows[0]?.content ?? '', /一张咖啡杯/);
    assert.match((await memory.recallForConversation({ scopeId, query: '咖啡' }))?.formattedSection ?? '', /一张咖啡杯/);
    onImageResult?.({ ...multimodal, kind: 'recall' }, false);
    imageRows = (await memory.getScopeMessages(scopeId)).messages.filter(msg => msg.msg_id === 'vision:4');
    assert.equal(imageRows[0]?.content, '[图片已撤回]');
  } finally {
    memory.onModuleDestroy();
    await rm(rootDir, { recursive: true, force: true });
  }
});
