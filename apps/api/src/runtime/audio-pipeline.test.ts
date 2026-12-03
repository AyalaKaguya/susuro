import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConfigService, parseMessageContent, type OneBotClient, type QQInbound } from '@susuro/core';
import { AudioPipeline } from './audio-pipeline.js';

test('audio jobs use the reloaded ASR settings and preserve normalized transcripts and sources', async () => {
  const input = spawnSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.2',
    '-ar', '24000', '-f', 'wav', 'pipe:1',
  ]);
  assert.equal(input.status, 0);
  const directory = await mkdtemp(join(tmpdir(), 'susuro-audio-test-'));
  let fetched = 0;
  let transcribed = 0;
  const onebot = {
    async query(action: string, params: Record<string, unknown>) {
      assert.equal(action, 'get_record');
      assert.equal(params.file, 'clip');
      fetched += 1;
      return { base64: input.stdout.toString('base64') };
    },
  } as unknown as OneBotClient;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    if (request.url !== '/transcribe' || body.readUInt32LE(24) !== 16000 || body.readUInt16LE(22) !== 1) {
      response.writeHead(400).end();
      return;
    }
    transcribed += 1;
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ text: '文字结果', tags: ['music'] }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const endpoint = `http://127.0.0.1:${address.port}`;
  const database = join(directory, 'jobs.db');
  const config = new ConfigService({
    baseDir: directory,
    env: { ONEBOT_URL: 'ws://127.0.0.1:3001/', QQ_BOT_ID: '1' },
  });
  const getEndpoint = () => config.get().gatewayModels.asr?.base_url;
  const pipeline = new AudioPipeline(database, onebot, getEndpoint, (_scope, text) => text);
  const reloaded = new AudioPipeline(database, onebot, getEndpoint, (_scope, text) => text);
  try {
    pipeline.start();
    const parsed = parseMessageContent([{ type: 'record', data: { file: 'clip' } }], 1);
    const message: QQInbound = {
      ...parsed, kind: 'message', groupId: '123', messageId: '22', botId: 1, userId: 2, ts: 1, trust: 'NORMAL',
    };
    assert.deepEqual(pipeline.register(message), []);
    await writeFile(config.configPath, `[gateway_models.asr]\nbase_url = "${endpoint}"\n`);
    assert.equal(config.reload().ok, true);
    assert.equal(pipeline.register(message)[0]?.status, 'pending');
    pipeline.register(message);
    await pipeline.wait('123', '22');
    assert.deepEqual(pipeline.get('123', '22'), [
      { status: 'ready', segmentIndex: 0, text: '文字结果', tags: ['music'], durationMs: 200 },
    ]);
    assert.equal(fetched, 1);
    assert.equal(transcribed, 1);
    assert.equal(await pipeline.download('456', '22', 0), undefined);
    assert.deepEqual(await pipeline.download('123', '22', 0), { bytes: input.stdout, extension: '.wav' });
    await writeFile(config.configPath, '');
    assert.equal(config.reload().ok, true);
    assert.deepEqual(pipeline.register({ ...message, messageId: '23' }), []);
    await pipeline.stop();
    reloaded.start();
    assert.equal(reloaded.get('123', '22')[0]?.text, '文字结果');
    assert.equal(transcribed, 1);
  } finally {
    await pipeline.stop();
    await reloaded.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
