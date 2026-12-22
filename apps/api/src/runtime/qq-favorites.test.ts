import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import type { OneBotClient } from '@susuro/core';
import sharp from 'sharp';
import { QqFavorites } from './qq-favorites.js';
import { StickerLibrary, imageIdentity, stickerThumbnail } from './sticker-library.js';

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE image_jobs (scope TEXT, inbound TEXT)');
  const cache = new StickerLibrary(db, () => 0, '1');
  const fake = {
    login: 1, queries: 0, adds: 0, deletes: [] as string[], ambiguous: false, unavailable: false,
    rows: [] as { emoji_id: string; md5: string; url: string; desc: string }[],
    async query(action: string) {
      if (action === 'get_login_info') return { user_id: this.login };
      assert.equal(action, 'fetch_custom_face_detail');
      this.queries++;
      return this.unavailable ? undefined : this.rows;
    },
    add(bytes: Buffer, id: string, desc: string) {
      this.rows.push({ emoji_id: id, md5: createHash('md5').update(bytes).digest('hex'),
        url: 'https://p.qpic.cn/qq_expression/data', desc });
    },
    async addCustomFace(bytes: Buffer) {
      const id = 'auto_' + (++this.adds);
      this.add(bytes, id, '');
      return this.ambiguous ? undefined : id;
    },
    async modifyCustomFace(id: string, desc: string) {
      const row = this.rows.find(v => v.emoji_id === id);
      if (!row || this.unavailable) return false;
      row.desc = desc;
      return true;
    },
    async deleteCustomFace(id: string) {
      this.deletes.push(id);
      this.rows = this.rows.filter(v => v.emoji_id !== id);
      return true;
    },
  };
  const create = () => new QqFavorites(db, cache, fake as unknown as OneBotClient, text => text);
  const favorites = create();
  t.after(async () => { await favorites.stop(); db.close(); });
  return { db, cache, fake, favorites, create };
}

async function sample(red = 123) {
  const bytes = await sharp({ create: { width: 24, height: 24, channels: 3, background: { r: red, g: 80, b: 90 } } }).png().toBuffer();
  const thumb = await stickerThumbnail(bytes);
  assert.ok(thumb);
  return { digest: await imageIdentity(bytes), bytes, thumb, label: '开心', mime: 'image/png' };
}

test('native import is cached, survives invalid snapshots and is immune to chat recalls', async t => {
  const { cache, fake, favorites } = fixture(t);
  const image = await sample();
  let downloads = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    downloads++;
    return new Response(image.bytes, { headers: { 'content-type': 'image/png' } });
  });
  fake.add(image.bytes, 'private_qq_identifier', '好棒');
  await Promise.all([favorites.refresh(), favorites.refresh()]);
  assert.equal(fake.queries, 1);
  assert.equal(favorites.status().warning, undefined);
  const slot = cache.slots()[0]!;
  assert.equal(slot.label, '好棒');
  assert.equal(cache.nativeId(slot.ref), 'private_qq_identifier');
  assert.ok(!JSON.stringify(cache.list(1)).includes('private_qq_identifier'));
  cache.observe('123', '456', image.digest, undefined, false, image);
  cache.forget('123', '456');
  await favorites.refresh();
  assert.equal(downloads, 1);
  assert.equal(fake.adds, 0);
  assert.deepEqual(fake.deletes, []);
  assert.equal(cache.list(1).total, 1);
  fake.unavailable = true;
  await favorites.refresh();
  assert.ok(favorites.status().warning);
  await assert.rejects(favorites.update({ action: 'rename', ref: slot.ref, label: '挥手' }));
  assert.equal(cache.slots()[0]?.label, '好棒');
  fake.unavailable = false;
  await favorites.update({ action: 'pin', ref: slot.ref, slot: 4 });
  await favorites.update({ action: 'rename', ref: slot.ref, label: '挥手' });
  assert.equal(fake.rows[0]?.desc, '挥手');
  const [remote] = fake.rows;
  fake.rows = [{ ...remote!, url: 'https://example.org/pic' }];
  await favorites.refresh();
  assert.ok(favorites.status().warning);
  assert.equal(downloads, 1);
  assert.equal(cache.list(1).slots[3]?.label, '挥手');
  fake.login = 2;
  fake.rows = [];
  await favorites.refresh();
  await assert.rejects(favorites.update({ action: 'remove', ref: slot.ref, confirmQQ: true }));
  assert.equal(cache.list(1).total, 1);
  fake.login = 1;
  await favorites.refresh();
  assert.equal(favorites.status().warning, undefined);
  assert.equal(cache.list(1).total, 0);
  assert.equal(cache.nativeId(slot.ref), undefined);
  assert.deepEqual(fake.deletes, []);
  cache.observe('123', '457', image.digest, undefined, false, image);
  await favorites.refresh();
  assert.equal(fake.adds, 0);
});

test('a lost native collection acknowledgement is reconciled after restart without another add', async t => {
  const { cache, fake, favorites, create } = fixture(t);
  const image = await sample();
  fake.ambiguous = true;
  cache.observe('1', 'first', image.digest, undefined, false, image);
  await favorites.refresh();
  assert.equal(cache.slots().length, 0);
  assert.equal(favorites.status().pending, 1);
  await favorites.stop();
  const restarted = create();
  await restarted.refresh();
  await restarted.refresh();
  const { ref, label } = cache.slots()[0]!;
  assert.equal(cache.nativeId(ref), 'auto_1');
  assert.equal(label, image.label);
  assert.equal(fake.adds, 1);
  assert.equal(restarted.status().pending, 0);
  await restarted.update({ action: 'remove', ref, confirmQQ: true });
  assert.deepEqual(fake.deletes, ['auto_1']);
  assert.equal(cache.slots().length, 0);
  await restarted.stop();
});

test('automatic additions require a live account and only their own last source can retire them', async t => {
  const { cache, fake, favorites } = fixture(t);
  const image = await sample();
  cache.observe('1', 'first', image.digest, undefined, false, image);
  cache.observe('2', 'first', image.digest, undefined, false, image);
  fake.unavailable = true;
  await favorites.refresh();
  assert.equal(fake.adds, 0);
  assert.equal(cache.list(1).total, 0);
  fake.unavailable = false;
  await favorites.refresh();
  const { ref } = cache.slots()[0]!;
  assert.equal(cache.nativeId(ref), 'auto_1');
  cache.forget('1', 'first');
  await favorites.refresh();
  assert.equal(cache.slots().length, 1);
  cache.forget('2', 'first');
  assert.equal(cache.nativeId(ref), undefined);
  await favorites.refresh();
  assert.deepEqual(fake.deletes, ['auto_1']);
  assert.equal(favorites.status().pending, 0);
  assert.equal(fake.adds, 1);
});

test('already collected images are matched before submission even while the first sync is pending', async t => {
  const { cache, fake, favorites } = fixture(t);
  const image = await sample();
  cache.observe('1', 'first', image.digest, undefined, false, image);
  fake.add(image.bytes, 'manual', '手动收藏');
  await favorites.refresh();
  assert.equal(fake.adds, 0);
  cache.forget('1', 'first');
  await favorites.refresh();
  assert.equal(cache.nativeId(cache.slots()[0]!.ref), 'manual');
  assert.deepEqual(fake.deletes, []);
});

test('recall during an upload is processed as soon as the native receipt arrives', async t => {
  const { cache, fake, favorites } = fixture(t);
  const image = await sample();
  cache.observe('1', 'first', image.digest, undefined, false, image);
  const original = fake.addCustomFace.bind(fake);
  fake.addCustomFace = async bytes => {
    cache.forget('1', 'first');
    favorites.changed();
    return original(bytes);
  };
  await favorites.refresh();
  assert.equal(fake.adds, 1);
  assert.deepEqual(fake.deletes, ['auto_1']);
  assert.equal(favorites.status().pending, 0);
  assert.equal(cache.list(1).total, 0);
});
