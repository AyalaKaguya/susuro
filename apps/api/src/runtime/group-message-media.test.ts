import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NotFoundException } from '@nestjs/common';
import { parseMessageContent } from '@susuro/core';
import type { SusuroRuntimeService } from './susuro-runtime.service.js';
import { GroupMessageMediaService } from './group-message-media.js';

test('video-only messages remain visible in the group timeline', () => {
  assert.equal(parseMessageContent([{ type: 'video', data: { file: 'clip' } }], 1).text, '[视频]');
});

test('group media resolves message segments, uses the matching audio job and rejects recalled or foreign messages', async () => {
  let recalled = false;
  let queries = 0;
  const item = { messageId: '42', kind: 'message', userId: 9, ts: 1, text: '[图片] [语音] [视频]' };
  const image = Buffer.from('image bytes');
  const audio = Buffer.from('RIFF0000WAVEpayload');
  const video = Buffer.from('0000ftypisomvideo');
  const runtime = {
    awareness: {
      getTimeline: (scope: string) => scope === '123' ? [item] : [],
      isMessageRecalled: () => recalled,
    },
    isOneBotConnected: () => true,
    onebot: { query: async () => {
      queries += 1;
      return { group_id: 123, message: [
        { type: 'image', data: { file: 'picture' } },
        { type: 'record', data: { file: 'voice' } },
        { type: 'video', data: { url: 'https://media.qq.com/video.mp4' } },
        { type: 'file', data: { name: 'upload.mp4', file_id: 'group-video' } },
      ] };
    } },
    images: { getInbound: () => undefined },
    audio: {
      get: () => [{ segmentIndex: 1, status: 'ready', text: '转写内容' }],
      downloadSource: async (_scope: string, source: { segmentIndex: number }) => {
        assert.equal(source.segmentIndex, 1);
        return { bytes: audio, extension: '.wav' };
      },
    },
    configService: { get: () => ({ qq: { botId: 1 } }) },
    bridge: { contextStore: {
      recordInbound: () => ({ assetRefs: ['picture-ref'] }),
      hydrateMessageByRawId: async () => undefined,
      getVideoRefs: () => ['file-ref'],
      getVideoAsset: () => ({ kind: 'file', evidence: { segmentIndex: 3 } }),
      readVideoFile: async (scope: string, ref: string) => {
        assert.equal(scope, '123');
        assert.equal(ref, 'file-ref');
        return { bytes: video, mimeType: 'video/mp4' };
      },
      readImageForVision: async (scope: string, ref: string) => {
        assert.equal(scope, '123');
        assert.equal(ref, 'picture-ref');
        return { data: image.toString('base64'), mimeType: 'image/jpeg' };
      },
    } },
  } as unknown as SusuroRuntimeService;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(video);
  try {
    const service = new GroupMessageMediaService(runtime);
    assert.deepEqual(await service.list('123', '42'), { sourceAvailable: true, items: [
      { kind: 'image', index: 0 }, { kind: 'audio', index: 1 }, { kind: 'video', index: 2 }, { kind: 'video', index: 3 },
    ] });
    assert.deepEqual(await service.download('123', '42', 'image', 0), { bytes: image, mimeType: 'image/jpeg' });
    assert.deepEqual(await service.download('123', '42', 'audio', 1), { bytes: audio, mimeType: 'audio/wav' });
    assert.deepEqual(await service.download('123', '42', 'video', 2), { bytes: video, mimeType: 'video/mp4' });
    assert.deepEqual(await service.download('123', '42', 'video', 3), { bytes: video, mimeType: 'video/mp4' });
    assert.equal(queries, 1);
    await assert.rejects(service.list('456', '42'), NotFoundException);
    recalled = true;
    await assert.rejects(service.download('123', '42', 'image', 0), NotFoundException);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('group media falls back to saved jobs and never fetches untrusted video URLs', async () => {
  let connected = false;
  let fetched = false;
  const runtime = {
    awareness: { getTimeline: () => [{ messageId: '42', kind: 'message', userId: 9, ts: 1, text: '[图片]' }], isMessageRecalled: () => false },
    isOneBotConnected: () => connected,
    onebot: { query: async () => ({ group_id: 123, message: [
      { type: 'video', data: { url: 'http://127.0.0.1/secret' } },
    ] }) },
    images: { getInbound: () => ({ images: [{ file: 'saved' }] }) },
    audio: { get: () => [{ segmentIndex: 2, status: 'ready' }, { segmentIndex: 8448, status: 'ready' }], download: async () => ({ bytes: Buffer.from('RIFF0000WAVE'), extension: '.wav' }) },
    configService: { get: () => ({ qq: { botId: 1 } }) },
  } as unknown as SusuroRuntimeService;
  const offline = new GroupMessageMediaService(runtime);
  assert.deepEqual(await offline.list('123', '42'), { sourceAvailable: true, items: [
    { kind: 'image', index: 0 }, { kind: 'audio', index: 2 }, { kind: 'audio', index: 8448 },
  ] });
  assert.equal((await offline.download('123', '42', 'audio', 2)).mimeType, 'audio/wav');
  assert.equal((await offline.download('123', '42', 'audio', 8448)).mimeType, 'audio/wav');
  connected = true;
  const online = new GroupMessageMediaService(runtime);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetched = true; throw new Error('unexpected fetch'); };
  try {
    await assert.rejects(online.download('123', '42', 'video', 0), NotFoundException);
    assert.equal(fetched, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('group media rejects a OneBot response belonging to another group', async () => {
  const runtime = {
    awareness: { getTimeline: () => [{ messageId: '42', kind: 'message' }], isMessageRecalled: () => false },
    isOneBotConnected: () => true,
    onebot: { query: async () => ({ group_id: 999, message: [] }) },
  } as unknown as SusuroRuntimeService;
  await assert.rejects(new GroupMessageMediaService(runtime).list('123', '42'), NotFoundException);
});
