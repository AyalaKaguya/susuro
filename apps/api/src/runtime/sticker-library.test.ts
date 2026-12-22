import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import sharp from 'sharp';
import { type QQInbound } from '@susuro/core';
import { QqFavorites } from './qq-favorites.js';
import { ImagePipeline, parseVisionAnswer } from './image-pipeline.js';
import { StickerLibrary, imageIdentity, stickerThumbnail } from './sticker-library.js';
import type { SusuroRuntimeService } from './susuro-runtime.service.js';
import { StickersController } from '../controllers/stickers.controller.js';

function fakeQQ() {
  const account = new Map<string, string>();
  return {
    async query(action: string) {
      if (action === 'get_login_info') return { user_id: 1 };
      assert.equal(action, 'fetch_custom_face_detail');
      return [...account.entries()].map(([emoji_id, md5]) => ({ emoji_id, md5, url: 'https://p.qpic.cn/qq_expression/x' }));
    },
    async addCustomFace(bytes: Buffer) {
      const md5 = createHash('md5').update(bytes).digest('hex');
      account.set('id_' + md5, md5);
      return 'id_' + md5;
    },
    async deleteCustomFace(id: string) { return account.delete(id); },
    async modifyCustomFace() { return true; },
  } as unknown as SusuroRuntimeService['onebot'];
}

function picture(red: number) {
  return sharp({ create: { width: 50, height: 50, channels: 3, background: { r: red, g: 80, b: 140 } } }).png().toBuffer();
}

function input(messageId: string, file = 'a', groupId = '123'): QQInbound {
  return {
    groupId, userId: 4, botId: 1, messageId, kind: 'message', ts: Date.now(), trust: 'NORMAL',
    segments: [], text: '[图片]', directText: '', mentionedUserIds: [], isAtBot: false, hasForward: false,
    imageCount: 1, faceIds: [], images: [{ file }],
  };
}

test('lossless re-encoding does not turn identical pixels into a new image', async () => {
  const png = await picture(125);
  const copy = await sharp(png).withMetadata({ density: 144 }).png({ compressionLevel: 0 }).toBuffer();
  const webp = await sharp(png).webp({ lossless: true }).toBuffer();
  assert.notDeepEqual(png, copy);
  const digest = await imageIdentity(png);
  assert.equal(await imageIdentity(copy), digest);
  assert.equal(await imageIdentity(webp), digest);
  assert.notEqual(await imageIdentity(await picture(124)), digest);
});

test('only an explicit sticker judgement with a usable label permits collection', () => {
  assert.equal(parseVisionAnswer('普通描述').sticker, false);
  assert.equal(parseVisionAnswer('{"description":"截图","is_sticker":"true","label":"开心"}').sticker, false);
  assert.equal(parseVisionAnswer('{"description":"截图","is_sticker":false,"label":"开心"}').sticker, false);
  assert.deepEqual(parseVisionAnswer('```json\n{"description":"笑脸","is_sticker":true,"label":"开心"}\n```'), {
    description: '笑脸', sticker: true, label: '开心',
  });
});

test('Gemma recognizes an identical sticker once across chats, only first sight draws, and a missed or removed image stays out after restart', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-sticker-'));
  const file = path.join(dir, 'jobs.sqlite');
  const settings = { vision: { provider: 'local', model: 'gemma' }, providers: { local: { name: 'local', base_url: 'http://127.0.0.1:1/v1' } } };
  const pics = await Promise.all([10, 20, 30, 40, 50, 60].map(picture));
  let calls = 0;
  const rolls = [29, 30, 0, 99];
  let draws = 0;
  const runtime = {
    onebot: fakeQQ(), isOneBotConnected: () => true,
    configService: { get: () => ({ qq: { botId: 1 }, gatewayModels: settings }) },
    bridge: {
      filterAudioText: (_s: string, text: string) => text,
      contextStore: {
        isMessageRecalled: () => false,
        recordInbound: (event: QQInbound) => ({ assetRefs: event.images!.map(row => row.file) }),
        readImageForVision: async (_s: string, ref: string) => ({
          mimeType: 'image/png', data: pics[Number(ref[0])]!.toString('base64'),
        }),
      },
    },
  } as unknown as SusuroRuntimeService;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, opts: RequestInit) => {
    const body = JSON.parse(String(opts.body));
    assert.match(body.messages[0].content, /is_sticker/u);
    calls++;
    await new Promise<void>(resolve => setImmediate(resolve));
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      description: '开心的笑脸', is_sticker: !body.messages[1].content[1].image_url.url.endsWith(pics[5]!.toString('base64')), label: '开心',
    }) } }] });
  });
  const create = () => new ImagePipeline(file, runtime, () => rolls[draws++]!);
  let pipeline = create();
  pipeline.start();
  t.after(async () => { await pipeline.stop(); await rm(dir, { recursive: true, force: true }); });
  const see = async (message: string, key: string, scope = '123') => {
    const inbound = input(message, key, scope);
    pipeline.register(inbound);
    pipeline.register(inbound, true);
    await pipeline.wait(scope, message);
    await pipeline.qqFavorites!.refresh();
    assert.deepEqual(pipeline.get(scope, message), { status: 'ready', text: '开心的笑脸' });
  };
  await Promise.all([see('1', '0-a'), see('1', '0-b', 'private:456')]);
  assert.equal(calls, 1);
  assert.equal(draws, 1);
  const entry = pipeline.stickers!.list(1).items[0]!;
  assert.equal(entry.seen, 2);
  assert.deepEqual(pipeline.stickers!.read(entry.ref), pics[0]);
  assert.equal(pipeline.get('456', '1'), undefined);
  assert.equal(pipeline.listMemoryImages('456', '', 10).length, 0);
  await see('2', '0-c', '999');
  assert.equal(calls, 1);
  assert.equal(draws, 1);
  assert.equal(pipeline.stickers!.list(1).items[0]!.seen, 3);
  pipeline.forget({ ...input('1', '0-b', 'private:456'), kind: 'recall' });
  assert.equal(pipeline.get('123', '1')?.status, 'ready');
  assert.equal(pipeline.stickers!.list(1).items[0]!.seen, 2);
  pipeline.forget({ ...input('1'), kind: 'recall' });
  assert.equal(pipeline.stickers!.list(1).items[0]!.seen, 1);
  await pipeline.qqFavorites!.update({ action: 'remove', ref: entry.ref, confirmQQ: true });
  await see('3', '1-a');
  await see('4', '1-b', 'private:456');
  assert.equal(draws, 2);
  assert.equal(pipeline.stickers!.list(1).skipped, 1);
  pipeline.stickers!.change({ action: 'collect', enabled: false });
  await see('5', '2');
  await pipeline.stop();
  const db = new DatabaseSync(file);
  db.exec('DELETE FROM image_recognition_cache');
  db.close();
  pipeline = create();
  pipeline.start();
  assert.equal(pipeline.stickers!.autoCollect(), false);
  pipeline.stickers!.change({ action: 'collect', enabled: true });
  settings.vision.model = 'another-model';
  await see('6', '0-c');
  await see('7', '1-c');
  await see('8', '2');
  await see('9', '5');
  assert.equal(draws, 2);
  assert.equal(pipeline.stickers!.list(1).total, 0);
  await see('10', '0', '456');
  assert.equal(pipeline.stickers!.list(1).total, 0, 'removed stickers never reroll in another chat');
  assert.equal(draws, 2);
  await see('10', '4', 'private:456');
  assert.equal(pipeline.stickers!.list(1).total, 1);
  pipeline.forget({ ...input('10', '4', 'private:456'), kind: 'recall' });
  await pipeline.qqFavorites!.refresh();
  await see('11', '4', '456');
  assert.equal(pipeline.stickers!.list(1).total, 0);
  assert.equal(draws, 3);
  await see('12', '3');
  assert.equal(draws, 4);
  assert.equal(pipeline.stickers!.list(1).skipped, 2);
});

test('first install excludes historical QQ image keys and supports global pinned slots and a numbered 4 by 3 sheet', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE image_jobs (scope TEXT, inbound TEXT)');
  const key = 'a'.repeat(32);
  db.prepare('INSERT INTO image_jobs VALUES (?,?)').run('123', JSON.stringify(input('99', key.toUpperCase() + '.png')));
  let rolls = 0;
  const lib = new StickerLibrary(db, () => { rolls++; return 0; }, '1');
  const qqFavorites = new QqFavorites(db, lib, fakeQQ(), text => text);
  const put = async (i: number, id?: string) => {
    const bytes = await picture(i * 15);
    const thumb = await stickerThumbnail(bytes);
    assert.ok(thumb);
    lib.observe(i % 2 ? '123' : 'private:456', String(i), String(i), id, false, { bytes, thumb, mime: 'image/png', label: '表情' + i });
  };
  await put(0, key);
  assert.equal(rolls, 0);
  for (let i = 1; i <= 13; i++) await put(i);
  assert.equal(lib.slots().length, 0);
  await qqFavorites.refresh();
  assert.equal(lib.slots().length, 5);

  const { jpeg, items, total } = await lib.browse(1);
  assert.equal(total, 13);
  assert.equal(items.length, 12);
  assert.ok(jpeg);
  const { data, info } = await sharp(jpeg).raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, 1024);
  assert.equal(info.height, 768);
  for (let i = 0; i < 12; i++) {
    const red = data[((Math.floor(i / 4) * 256 + 128) * info.width + (i % 4) * 256 + 128) * info.channels]!;
    assert.ok(Math.abs(red - (13 - i) * 15) < 4);
  }
  const last = (await lib.browse(2)).items[0]!;
  assert.equal(last.label, '表情1');
  assert.equal((await lib.browse(3)).jpeg, undefined);
  lib.sent(last.ref);
  assert.equal(lib.slots()[0]!.ref, last.ref);
  const app = new StickersController({
    images: { stickers: lib, qqFavorites },
    configService: { get: () => ({ qq: { privateEnabled: false }, gatewayModels: {} }) },
    bridge: { filterAudioText: (_s: string, v: string) => v },
  } as unknown as SusuroRuntimeService);
  await app.update({ action: 'pin', ref: last.ref, slot: 4 });
  await app.update({ action: 'rename', ref: last.ref, label: '挥手' });
  assert.equal(app.list().slots[3]!.label, '挥手');
  assert.equal(app.list('1', '挥手').total, 1);
  assert.equal(app.list().items.length, 12);
  assert.ok((await app.preview('1')).src?.startsWith('data:image/jpeg;base64,'));
  await assert.rejects(app.update({ action: 'remove', ref: 's_000000000000000000' }));
  await assert.rejects(app.update({ action: 'remove', ref: last.ref }), /QQ 收藏/u);
  assert.ok(!('scope' in app.list()) && !('scopes' in app.list()));
  await assert.rejects(app.update({ action: 'pin', ref: last.ref, slot: 6 }));
  assert.throws(() => app.list('0'));
  await assert.rejects(app.preview(undefined, 's_000000000000000000'));
  assert.deepEqual(lib.read(last.ref), await picture(15));
  lib.forget('123', '1');
  assert.equal(lib.read(last.ref), undefined);
});

test('recalling the first of two identical in-flight images does not cancel recognition for the other', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'susuro-sticker-race-'));
  const bytes = await sharp(await picture(20)).webp().toBuffer();
  const runtime = {
    onebot: fakeQQ(), isOneBotConnected: () => true,
    configService: { get: () => ({ qq: { botId: 1 }, gatewayModels: {
      vision: { provider: 'local', model: 'gemma' }, providers: { local: { name: 'local', base_url: 'http://127.0.0.1:1/v1' } },
    } }) },
    bridge: {
      filterAudioText: (_s: string, text: string) => text,
      contextStore: {
        isMessageRecalled: () => false, recordInbound: () => ({ assetRefs: ['a'] }),
        readImageForVision: async () => ({ mimeType: 'image/webp', data: bytes.toString('base64') }),
      },
    },
  } as unknown as SusuroRuntimeService;
  const pipeline = new ImagePipeline(path.join(directory, 'images.sqlite'), runtime, () => 0);
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    assert.match(JSON.parse(String(options.body)).messages[1].content[1].image_url.url, /^data:image\/png;base64,/u);
    calls++;
    await gate;
    options.signal?.throwIfAborted();
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      description: '测试表情', label: '庆祝', is_sticker: true,
    }) } }] });
  });
  pipeline.start();
  t.after(async () => {
    finish();
    await pipeline.stop();
    await rm(directory, { recursive: true, force: true });
  });
  pipeline.register(input('a'));
  pipeline.register(input('b'));
  for (let i = 0; i < 100 && [...pipeline['recognitions'].values()][0]?.users !== 2; i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal([...pipeline['recognitions'].values()][0]?.users, 2);
  pipeline.forget({ ...input('a'), kind: 'recall' });
  finish();
  await pipeline.wait('123', 'b');
  await pipeline.qqFavorites!.refresh();
  assert.equal(calls, 1);
  assert.equal(pipeline.get('123', 'a'), undefined);
  assert.equal(pipeline.get('123', 'b')?.status, 'ready');
  const entry = pipeline.stickers!.list(1).items[0]!;
  assert.equal(entry.seen, 1);
  assert.equal(entry.mime, 'image/webp');
  assert.deepEqual(pipeline.stickers!.read(entry.ref), bytes);
});

test('migration unifies existing collections, decisions, usage and pinned slots without merging message IDs', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE sticker_scope(scope TEXT PRIMARY KEY, auto INTEGER NOT NULL);
    INSERT INTO sticker_scope VALUES ('123', 1), ('private:4', 0);
    CREATE TABLE sticker_seen(scope TEXT, digest TEXT, decision TEXT, PRIMARY KEY(scope,digest)) WITHOUT ROWID;
    INSERT INTO sticker_seen VALUES
      ('123','cup','saved'), ('private:4','cup','saved'), ('123','dog','saved'),
      ('123','miss','skipped'), ('private:4','miss','skipped'), ('123','deleted','saved');
    CREATE TABLE sticker_qq_keys(scope TEXT, file_key TEXT, PRIMARY KEY(scope,file_key)) WITHOUT ROWID;
    INSERT INTO sticker_qq_keys VALUES ('123','file1'), ('private:4','file1');
    CREATE TABLE sticker_sources(scope TEXT, message TEXT, digest TEXT, PRIMARY KEY(scope,message,digest)) WITHOUT ROWID;
    INSERT INTO sticker_sources VALUES ('123','1','cup'), ('private:4','1','cup'), ('123','3','dog');
    CREATE TABLE stickers(scope TEXT,digest TEXT,ref TEXT,label TEXT,mime TEXT,bytes BLOB,thumb BLOB,added INTEGER,
      slot INTEGER,sent INTEGER,seen INTEGER,PRIMARY KEY(scope,digest),UNIQUE(scope,ref),UNIQUE(scope,slot));
    INSERT INTO stickers VALUES
      ('123','cup','a','A','image/png',x'01',x'00',100,NULL,2,1),
      ('private:4','cup','b','B','image/png',x'01',x'00',200,4,3,1),
      ('123','dog','c','C','image/png',x'02',x'00',300,4,1,1);
  `);
  const noDraw = () => assert.fail('previously seen image must not be sampled again');
  const library = new StickerLibrary(db, noDraw);
  assert.equal(library.list(1).total, 0, 'unconfirmed local stickers stay private');
  db.exec("UPDATE stickers SET qq_account='', qq_id='test_'||ref, qq_state='ready', qq_owned=1 WHERE qq_state='local'");
  const page = library.list(1);
  assert.equal(page.total, 2);
  assert.equal(page.autoCollect, false);
  assert.equal(page.skipped, 1);
  const best = page.slots[3]!;
  assert.deepEqual([best.label, best.sent, best.seen, best.added], ['B', 5, 2, 100]);
  assert.equal(page.slots[0]?.ref, 'c');
  assert.equal(page.slots[0]?.slot, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sticker_qq_keys').get()?.n, 1);
  library.change({ action: 'collect', enabled: true });
  const restarted = new StickerLibrary(db, noDraw);
  const candidate = { label: '测试', mime: 'image/png', bytes: Buffer.from('x'), thumb: Buffer.from('x') };
  restarted.observe('789', '1', 'miss', undefined, false, candidate);
  restarted.observe('789', '2', 'deleted', undefined, false, candidate);
  restarted.observe('789', '3', 'legacy', 'file1', false, candidate);
  assert.equal(restarted.list(1).total, 2);
  restarted.forget('123', '1');
  assert.equal(restarted.list(1).slots[3]?.seen, 1);
  restarted.forget('private:4', '1');
  assert.equal(restarted.read('b'), undefined);
  assert.equal(restarted.list(1).total, 1);
});
