import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { StickerChange } from '@susuro/contracts';
import { downloadQqBoundedBytes, isAllowedQqMediaUrl, rasterImageMime, type OneBotClient } from '@susuro/core';
import { imageIdentity, stickerLabel, stickerThumbnail, type StickerLibrary } from './sticker-library.js';

const LIMIT = 10_000;
const validId = (id: unknown): id is string => typeof id === 'string' && /^[\w-]{1,256}$/u.test(id);
type Gateway = Pick<OneBotClient, 'query' | 'addCustomFace' | 'modifyCustomFace' | 'deleteCustomFace'>;
type Favorite = { id: string; md5: string; url: string; label: string; position: number };

function parseFavorites(data: unknown): Favorite[] {
  if (!Array.isArray(data) || data.length >= LIMIT) throw new Error('QQ 收藏清单缺失或不完整');
  return data.map((entry, index) => {
    const id = entry?.emoji_id ?? entry?.resId;
    if (!validId(id) || typeof entry.md5 !== 'string' || !/^[a-f0-9]{32}$/iu.test(entry.md5)
        || typeof entry.url !== 'string' || !isAllowedQqMediaUrl(entry.url)) throw new Error('QQ 收藏数据无效');
    return { id, md5: entry.md5.toLowerCase(), url: entry.url, position: index + 1,
      label: typeof entry.desc === 'string' ? stickerLabel(entry.desc) : '' };
  });
}

/** Serialize refreshes and edits so an older snapshot cannot resurrect an edited/deleted favorite. */
export class QqFavorites {
  private readonly lifetime = new AbortController();
  private tail = Promise.resolve();
  private syncing?: Promise<void>;
  private changedDuringSync = false;
  private lastSync = 0;
  private warning?: string;

  constructor(private readonly db: DatabaseSync, private readonly cache: StickerLibrary,
    private readonly onebot: Gateway, private readonly clean: (text: string) => string | undefined) {}

  private serialize<T>(fn: () => Promise<T>) {
    const task = this.tail.then(() => {
      this.lifetime.signal.throwIfAborted();
      return fn();
    });
    this.tail = task.then(() => {}, () => {});
    return task;
  }

  async stop() {
    this.lifetime.abort();
    await this.tail;
  }

  status() {
    const pending = Number(this.db.prepare(`SELECT count(*) AS n FROM stickers
      WHERE qq_account=? AND qq_state IN ('queued','uploading','recall')`).get(this.cache.account)?.n);
    return { lastSync: this.lastSync, syncing: !!this.syncing, pending, warning: this.warning };
  }

  // A new chat image or recall may land while an upload is awaiting its receipt.
  changed() {
    if (!this.status().pending) return;
    if (this.syncing) this.changedDuringSync = true;
    else void this.refresh();
  }

  refresh() {
    if (this.syncing) return this.syncing;
    this.syncing = this.serialize(async () => {
      do {
        this.changedDuringSync = false;
        await this.reconcile();
      } while (this.changedDuringSync && !this.lifetime.signal.aborted);
    }).catch(() => {
      this.warning = 'QQ 收藏同步失败，暂时显示上次成功同步的内容。请检查 QQ 连接和网关的收藏接口。';
    }).finally(() => { this.syncing = undefined; });
    return this.syncing;
  }

  private async verifyAccount() {
    const login = await this.onebot.query<{ user_id: number | string }>('get_login_info', {}, this.lifetime.signal);
    if (!login || String(login.user_id) !== this.cache.account) throw new Error('QQ 账号未连接或不匹配');
  }

  async update(change: StickerChange) {
    return this.serialize(async () => {
      if (change.action === 'pin' || change.action === 'collect') {
        this.cache.change(change);
        return;
      }
      if (change.action === 'remove' && !change.confirmQQ) throw new Error('删除 QQ 收藏需要确认');
      await this.verifyAccount();
      const id = this.cache.nativeId(change.ref);
      if (!id) throw new Error('QQ 收藏不存在');
      const ok = change.action === 'rename'
        ? await this.onebot.modifyCustomFace(id, change.label, this.lifetime.signal)
        : await this.onebot.deleteCustomFace(id, this.lifetime.signal);
      if (!ok) throw new Error('未收到 QQ 确认');
      this.cache.change(change);
    });
  }

  private async importFavorite(face: Favorite) {
    const existing = this.db.prepare('SELECT digest FROM stickers WHERE qq_md5=? AND qq_account=?')
      .get(face.md5, this.cache.account);
    let digest = existing?.digest as string | undefined;
    const label = face.label && this.clean(face.label);
    if (!digest) {
      const { buffer } = await downloadQqBoundedBytes(face.url, 8 * 1024 * 1024, 10_000, true, this.lifetime.signal);
      // QQ's content identifier is MD5. It is used only to match files to catalog entries.
      if (createHash('md5').update(buffer).digest('hex') !== face.md5) throw new Error('QQ 表情内容不匹配');
      const mime = rasterImageMime(buffer) ?? (/^GIF8[79]a/u.test(buffer.subarray(0, 6).toString('ascii')) ? 'image/gif' : undefined);
      const thumb = mime && await stickerThumbnail(buffer);
      if (!mime || !thumb) throw new Error('不支持的 QQ 表情图片');
      digest = await imageIdentity(buffer);
      this.lifetime.signal.throwIfAborted();
      this.db.prepare(`INSERT OR IGNORE INTO stickers(digest,ref,label,mime,bytes,thumb,added)
        VALUES(?,?,?,?,?,?,?)`).run(digest, 's_' + randomBytes(9).toString('hex'), label || 'QQ 收藏 ' + face.position, mime, buffer, thumb, Date.now());
    }
    this.db.prepare(`INSERT OR IGNORE INTO sticker_seen VALUES(?,'saved')`).run(digest);
    this.db.prepare('INSERT OR IGNORE INTO sticker_qq_keys VALUES(?)').run(face.md5);
    this.db.prepare(`UPDATE stickers SET
      qq_owned=CASE WHEN qq_id=? AND qq_account=? THEN qq_owned ELSE 0 END,
      qq_state=CASE WHEN qq_state='recall' AND (qq_id=? OR qq_id IS NULL) THEN 'recall' ELSE 'ready' END,
      qq_id=?, qq_md5=?, qq_account=?, label=COALESCE(?,label)
      WHERE digest=?`).run(face.id, this.cache.account, face.id, face.id, face.md5, this.cache.account, label || null, digest);
  }

  private async reconcile() {
    await this.verifyAccount();
    const signal = this.lifetime.signal;
    const remote = parseFavorites(await this.onebot.query('fetch_custom_face_detail', { count: LIMIT }, signal));
    const ids = new Set(remote.map(face => face.id));
    let unavailable = 0;
    let unconfirmed = false;
    // Bounded parallelism for previews. One unavailable CDN file must not clear the rest.
    const pending = [...remote].reverse();
    const worker = async () => {
      while (pending.length) {
        signal.throwIfAborted();
        try { await this.importFavorite(pending.pop()!); }
        catch { unavailable++; }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    signal.throwIfAborted();
    const account = this.cache.account;
    const rows = this.db.prepare(`SELECT ref,qq_id,qq_state,qq_owned FROM stickers WHERE qq_account=?`).all(account);
    for (const row of rows) {
      signal.throwIfAborted();
      if (row.qq_state === 'queued') {
        // Match the QQ list before submitting a durable, one-shot collection decision.
        if (!this.cache.autoCollect()) continue;
        const file = this.db.prepare(`UPDATE stickers SET qq_state='uploading' WHERE ref=? AND qq_state='queued'
          RETURNING bytes`).get(row.ref!);
        if (!file) continue;
        const id = await this.onebot.addCustomFace(Buffer.from(file.bytes as Uint8Array), signal);
        // An ambiguous response is reconciled by MD5 on the next refresh, never sent twice.
        if (!validId(id)) { unconfirmed = true; continue; }
        this.db.prepare(`UPDATE stickers SET qq_id=?,qq_owned=1,
          qq_state=CASE WHEN qq_state='recall' THEN 'recall' ELSE 'ready' END WHERE ref=?`).run(id, row.ref!);
      } else if (row.qq_state === 'ready' && !ids.has(String(row.qq_id))) {
        this.cache.change({ action: 'remove', ref: String(row.ref) });
      } else if (row.qq_state === 'uploading' || (row.qq_state === 'recall' && !row.qq_id)) {
        unconfirmed = true;
      } else if (row.qq_state === 'recall' && row.qq_id) {
        // Never delete a favorite added by the account owner.
        if (row.qq_owned && ids.has(String(row.qq_id))
            && !await this.onebot.deleteCustomFace(String(row.qq_id), signal)) continue;
        this.db.prepare("DELETE FROM stickers WHERE ref=? AND qq_state='recall'").run(row.ref!);
      }
    }
    this.lastSync = Date.now();
    this.warning = [
      unavailable && '有 ' + unavailable + ' 张 QQ 表情暂时无法生成预览，稍后将再次同步。',
      unconfirmed && '部分自动收藏未收到 QQ 确认。将继续核对清单，避免重复添加。',
    ].filter(Boolean).join(' ') || undefined;
  }
}
