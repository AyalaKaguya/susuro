import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type QQInbound } from '@susuro/core';
import { ImagePipeline } from './image-pipeline.js';
import { TokenUsageService } from './token-usage.service.js';
import type { SusuroRuntimeService } from './susuro-runtime.service.js';

test('image descriptions are durable, scoped, and deleted on recall', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'susuro-vision-'));
  const received: string[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString()) as {
      model: string; messages: Array<{ content: Array<{ type: string; image_url?: { url: string } }> }>;
    };
    assert.equal(request.url, '/v1/chat/completions');
    assert.equal(body.model, 'vision-model');
    const image = body.messages[1]?.content.find(item => item.type === 'image_url');
    received.push(image!.image_url!.url);
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({
      choices: [{ message: { content: `图片 ${received.length} 的文字` } }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 3 } },
    }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const settings = {
    vision: { provider: 'local', model: 'vision-model' },
    providers: { local: { name: 'Local', base_url: `http://127.0.0.1:${address.port}/v1` } },
  };
  const runtime = {
    rootDir: directory,
    configService: { get: () => ({ gatewayModels: settings, acp: {} }) },
    bridge: {
      filterAudioText: (_scope: string, text: string) => text,
      contextStore: {
        isMessageRecalled: () => false,
        recordInbound: (inbound: QQInbound) => ({ assetRefs: inbound.images!.map((_, index) => String(index)) }),
        readImageForVision: async (_scope: string, ref: string) => ({ mimeType: 'image/png', data: Buffer.from(ref).toString('base64') }),
      },
    },
  } as unknown as SusuroRuntimeService;
  const inbound: QQInbound = {
    groupId: '123', userId: 4, botId: 1, messageId: '42', kind: 'message', ts: Date.now(), trust: 'NORMAL',
    segments: [], text: '[图片]', directText: '', mentionedUserIds: [], isAtBot: false, hasForward: false,
    imageCount: 2, faceIds: [], images: [{ file: 'a' }, { file: 'b' }],
  };
  const filename = join(directory, 'images.sqlite');
  const pipeline = new ImagePipeline(filename, runtime);
  Object.assign(runtime, { images: pipeline });
  try {
    pipeline.start();
    const notification = new Promise<boolean>(resolve => pipeline.subscribe((_message, memory) => resolve(memory)));
    pipeline.register(inbound);
    pipeline.register(inbound, true);
    await pipeline.wait('123', '42', AbortSignal.timeout(5000));
    assert.equal(await notification, true);
    assert.deepEqual(pipeline.get('123', '42'), { status: 'ready', text: '图片 1 的文字\n图片 2 的文字' });
    assert.equal(pipeline.listMemoryImages('123', '图片', 10)[0]?.imageText, '图片 1 的文字\n图片 2 的文字');
    assert.equal(pipeline.listMemoryImages('456', '图片', 10).length, 0);
    assert.equal(pipeline.get('456', '42'), undefined);
    assert.deepEqual(received, ['data:image/png;base64,MA==', 'data:image/png;base64,MQ==']);
    assert.equal(pipeline.getUsage().length, 2);
    assert.equal(pipeline.getUsage()[0]?.cachedTokens, 3);
    await pipeline.stop();

    const restarted = new ImagePipeline(filename, runtime);
    restarted.start();
    try {
      assert.equal(restarted.get('123', '42')?.status, 'ready');
      assert.equal(restarted.getUsage().length, 2);
      Object.assign(runtime, { images: restarted });
      const tokens = new TokenUsageService(runtime);
      tokens.onModuleInit();
      const report = await tokens.getUsage({ source: 'vision', range: 'all' });
      assert.equal(report.summary.requests, 2);
      assert.equal(report.summary.inputTokens, 200);
      assert.equal(report.summary.outputTokens, 40);
      assert.equal(report.summary.totalTokens, 240);
      assert.equal(restarted.getUsage().length, 0);
      tokens.onModuleDestroy();
      let replayed = false;
      restarted.subscribe((_message, memory) => { replayed = memory; });
      restarted.replayMemoryResults();
      assert.equal(replayed, true);
      restarted.forget({ ...inbound, kind: 'recall' });
      assert.equal(restarted.get('123', '42'), undefined);
    } finally {
      await restarted.stop();
    }
  } finally {
    await pipeline.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test('a recalled image cancels an in-flight vision request and is not saved', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'susuro-vision-recall-'));
  let started!: () => void;
  const received = new Promise<void>(resolve => { started = resolve; });
  const server = createServer((_request, _response) => { started(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const runtime = {
    configService: { get: () => ({ gatewayModels: {
      vision: { provider: 'local', model: 'vision-model' },
      providers: { local: { name: 'Local', base_url: `http://127.0.0.1:${address.port}` } },
    } }) },
    bridge: {
      filterAudioText: (_scope: string, text: string) => text,
      contextStore: {
        isMessageRecalled: () => false,
        recordInbound: () => ({ assetRefs: ['a'] }),
        readImageForVision: async () => ({ mimeType: 'image/png', data: 'AA==' }),
      },
    },
  } as unknown as SusuroRuntimeService;
  const inbound: QQInbound = {
    groupId: '123', userId: 4, botId: 1, messageId: '42', kind: 'message', ts: Date.now(), trust: 'NORMAL',
    segments: [], text: '[图片]', directText: '', mentionedUserIds: [], isAtBot: false, hasForward: false,
    imageCount: 1, faceIds: [], images: [{ file: 'a' }],
  };
  const pipeline = new ImagePipeline(join(directory, 'images.sqlite'), runtime);
  try {
    pipeline.start();
    pipeline.register(inbound, true);
    await received;
    pipeline.forget({ ...inbound, kind: 'recall' });
    assert.equal(pipeline.get('123', '42'), undefined);
    await pipeline.stop();
    assert.equal(pipeline.get('123', '42'), undefined);
  } finally {
    await pipeline.stop();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test('identical images share scoped results and a failed multi-image job retries only missing images', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'susuro-vision-dedup-'));
  const calls: string[] = [];
  let failed = false;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const data = JSON.parse(Buffer.concat(chunks).toString()) as { messages: Array<{ content: Array<{ image_url?: { url: string } }> }> };
    const image = data.messages[1]!.content[1]!.image_url!.url;
    calls.push(image);
    if (image.endsWith('Yg==') && !failed) {
      failed = true;
      response.writeHead(500).end();
      return;
    }
    response.end(JSON.stringify({ choices: [{ message: { content: image.endsWith('YQ==') ? '图片甲' : '图片乙' } }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const settings = { vision: { provider: 'local', model: 'vision' }, providers: { local: { name: 'Local', base_url: `http://127.0.0.1:${address.port}/v1` } } };
  const runtime = {
    configService: { get: () => ({ gatewayModels: settings }) },
    bridge: {
      filterAudioText: (_scope: string, text: string) => text,
      contextStore: {
        isMessageRecalled: () => false,
        recordInbound: (message: QQInbound) => ({ assetRefs: message.images!.map(image => image.file!) }),
        readImageForVision: async (_scope: string, ref: string) => ({ mimeType: 'image/png', data: Buffer.from(ref).toString('base64') }),
      },
    },
  } as unknown as SusuroRuntimeService;
  const message: QQInbound = {
    kind: 'message', groupId: '123', userId: 4, botId: 1, messageId: '1', ts: Date.now(), trust: 'NORMAL',
    segments: [], text: '[图片]', directText: '', mentionedUserIds: [], isAtBot: false, hasForward: false,
    imageCount: 3, faceIds: [], images: [{ file: 'a' }, { file: 'a' }, { file: 'b' }],
  };
  const file = join(dir, 'images.sqlite');
  const pipeline = new ImagePipeline(file, runtime);
  try {
    pipeline.start();
    pipeline.register(message);
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('image retry timed out')), 10000);
      pipeline.subscribe(() => { clearTimeout(timeout); resolve(); });
    });
    assert.deepEqual(pipeline.get('123', '1'), { status: 'ready', text: '图片甲\n图片甲\n图片乙' });
    assert.equal(calls.filter(value => value.endsWith('YQ==')).length, 1);
    assert.equal(calls.filter(value => value.endsWith('Yg==')).length, 2);
    assert.equal(pipeline.getUsage().length, 2);
    pipeline.register({ ...message, messageId: '2', images: [{ file: 'a' }], imageCount: 1 });
    await pipeline.wait('123', '2');
    assert.equal(pipeline.get('123', '2')?.text, '图片甲');
    assert.equal(calls.length, 3);
    pipeline.forget({ ...message, kind: 'recall' });
    const db = new DatabaseSync(file);
    const rows = db.prepare('SELECT COUNT(*) AS count FROM image_recognition_cache WHERE scope = ?').get('123');
    assert.equal(rows?.count, 1);
    db.close();
  } finally {
    await pipeline.stop();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('missing vision provider endpoint defers pending jobs instead of spin-looping', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'susuro-images-defer-'));
  let readCalls = 0;
  // Vision slot points to an undefined provider so resolveGatewayRoleEndpoint returns undefined.
  const settings = {
    vision: { provider: 'missing-provider', model: 'vision' },
    providers: {},
  };
  const runtime = {
    configService: { get: () => ({ gatewayModels: settings }) },
    bridge: {
      filterAudioText: (_scope: string, text: string) => text,
      contextStore: {
        isMessageRecalled: () => false,
        recordInbound: (message: QQInbound) => {
          readCalls += 1;
          return { assetRefs: message.images!.map(image => image.file!) };
        },
        readImageForVision: async () => ({ mimeType: 'image/png', data: '' }),
      },
    },
  } as unknown as SusuroRuntimeService;
  const file = join(dir, 'images.sqlite');
  const pipeline = new ImagePipeline(file, runtime);
  try {
    pipeline.start();
    pipeline.register({
      kind: 'message', groupId: '123', userId: 4, botId: 1, messageId: 'defer-1', ts: Date.now(), trust: 'NORMAL',
      segments: [], text: '[图片]', directText: '', mentionedUserIds: [], isAtBot: false, hasForward: false,
      imageCount: 1, faceIds: [], images: [{ file: 'a' }],
    });
    await new Promise(resolve => setTimeout(resolve, 200));
    const db = new DatabaseSync(file);
    const row = db.prepare('SELECT status, next_attempt FROM image_jobs WHERE scope = ? AND message = ?')
      .get('123', 'defer-1') as { status: string; next_attempt: number } | undefined;
    db.close();
    assert.equal(row?.status, 'pending');
    assert.ok((row?.next_attempt ?? 0) > Date.now() + 30_000, 'next_attempt should be deferred by backoff');
    assert.equal(readCalls, 0);
  } finally {
    await pipeline.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
