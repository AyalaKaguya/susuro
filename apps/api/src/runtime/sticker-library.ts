import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import sharp, { type OverlayOptions } from 'sharp';
import type { QQInbound, StickerHooks, StickerRef } from '@susuro/core';
import type { StickerChange, StickerItem } from '@susuro/contracts';

const PAGE_SIZE = 12;
const CELL = 256;
const TOP = 32;
const MAX_STICKER_BYTES = 8 * 1024 * 1024;
const columns = 'ref, label, slot, sent, seen, added, mime, thumb';

interface SavedSticker extends Omit<StickerItem, 'thumb'> {
  readonly thumb: Uint8Array;
}

function toItem(row: SavedSticker): StickerItem {
  return { ...row, thumb: 'data:image/jpeg;base64,' + Buffer.from(row.thumb).toString('base64') };
}

export function qqImageKey(file?: string) {
  return file?.trim().match(/^([a-f\d]{32})(?:\.\w+)?$/iu)?.[1]?.toLowerCase();
}

export function stickerLabel(raw: string) {
  return Array.from(raw.replace(/[\p{C}\s]+/gu, ' ').trim()).slice(0, 24).join('');
}

// Losslessly re-encoded static images and copies with changed metadata are still
// the same picture. For animated formats keep the bytes of every frame in the key.
export async function imageIdentity(bytes: Buffer): Promise<string> {
  try {
    const img = sharp(bytes, { limitInputPixels: 8_000_000 });
    const meta = await img.metadata();
    if ((meta.pages ?? 1) === 1 && ['jpeg', 'png', 'webp'].includes(meta.format)) {
      const { data, info } = await img.rotate().toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      return createHash('sha256').update('rgba:' + info.width + 'x' + info.height + ':').update(data).digest('hex');
    }
  } catch { /* Fall back to the original bytes for unrecognized or oversized images. */ }
  return createHash('sha256').update(bytes).digest('hex');
}

export async function stickerThumbnail(bytes: Buffer): Promise<Buffer | undefined> {
  if (!bytes.length || bytes.length > MAX_STICKER_BYTES) return undefined;
  try {
    const img = sharp(bytes, { limitInputPixels: 16_000_000, pages: 1 });
    const { format } = await img.metadata();
    if (!['jpeg', 'png', 'gif', 'webp'].includes(format)) return undefined;
    return await img.rotate().resize(CELL - 8, CELL - TOP - 4, {
      fit: 'contain', background: '#ffffff',
    }).flatten({ background: '#ffffff' }).jpeg({ quality: 87 }).toBuffer();
  } catch {
    return undefined;
  }
}

/** Lives in the vision database. Decisions outlive cache expiry, recalls and manual removals. */
export class StickerLibrary implements StickerHooks {
  constructor(private readonly db: DatabaseSync, private readonly draw = () => randomInt(100), readonly account = '') {
    this.transaction(() => this.initialize());
  }

  private initialize() {
    const db = this.db;
    const exists = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    const migrate = exists('sticker_scope');
    const seed = !exists('sticker_qq_keys');
    if (migrate) {
      db.exec(`
        ALTER TABLE stickers RENAME TO scoped_stickers;
        ALTER TABLE sticker_seen RENAME TO scoped_seen;
        ALTER TABLE sticker_qq_keys RENAME TO scoped_qq_keys;
        DROP INDEX IF EXISTS sticker_order;
        DROP INDEX IF EXISTS sticker_source_image;
      `);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS sticker_settings (
        id INTEGER PRIMARY KEY CHECK(id=1), auto INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS sticker_seen (
        digest TEXT PRIMARY KEY, decision TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS sticker_qq_keys (file_key TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS sticker_sources (
        scope TEXT NOT NULL, message TEXT NOT NULL, digest TEXT NOT NULL,
        PRIMARY KEY(scope, message, digest)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS sticker_source_image ON sticker_sources(digest);
      CREATE TABLE IF NOT EXISTS stickers (
        digest TEXT PRIMARY KEY NOT NULL, ref TEXT NOT NULL UNIQUE, label TEXT NOT NULL,
        mime TEXT NOT NULL, bytes BLOB NOT NULL, thumb BLOB NOT NULL, added INTEGER NOT NULL,
        slot INTEGER UNIQUE CHECK(slot BETWEEN 1 AND 5), sent INTEGER NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS sticker_order ON stickers(added DESC);
    `);
    if (migrate) this.mergeLibraries();
    // Only QQ-confirmed favorites are visible. Old local-only images are retained
    // without silently uploading them to the account during an upgrade.
    if (!db.prepare('PRAGMA table_info(stickers)').all().some(row => row.name === 'qq_id')) {
      db.exec(`
        ALTER TABLE stickers ADD COLUMN qq_id TEXT;
        ALTER TABLE stickers ADD COLUMN qq_md5 TEXT;
        ALTER TABLE stickers ADD COLUMN qq_account TEXT;
        ALTER TABLE stickers ADD COLUMN qq_state TEXT NOT NULL DEFAULT 'local';
        ALTER TABLE stickers ADD COLUMN qq_owned INTEGER NOT NULL DEFAULT 0;
        CREATE INDEX IF NOT EXISTS sticker_native ON stickers(qq_account,qq_state,qq_md5);
      `);
    }
    if (seed) {
      // Do not re-download history or give a pre-upgrade image a new lottery ticket.
      const insert = db.prepare('INSERT OR IGNORE INTO sticker_qq_keys VALUES (?)');
      for (const row of db.prepare('SELECT inbound FROM image_jobs').iterate()) {
        let inbound: QQInbound;
        try { inbound = JSON.parse(String(row.inbound)) as QQInbound; } catch { continue; }
        for (const image of Array.isArray(inbound?.images) ? inbound.images : []) {
          const key = typeof image?.file === 'string' ? qqImageKey(image.file) : undefined;
          if (key) insert.run(key);
        }
      }
    }
  }

  private mergeLibraries() {
    // Keep source scope only for recalls. A repeated message ID in another chat is independent.
    // Select a pinned copy first, then the most used one. Rank row IDs, not image blobs.
    this.db.exec(`
      INSERT INTO sticker_settings(id, auto) SELECT 1, COALESCE(MIN(auto), 1) FROM sticker_scope;
      INSERT INTO sticker_qq_keys SELECT DISTINCT file_key FROM scoped_qq_keys;
      INSERT INTO sticker_seen
        SELECT digest, CASE WHEN MAX(decision='saved') THEN 'saved'
          WHEN MAX(decision='skipped') THEN 'skipped' ELSE 'ignored' END
        FROM scoped_seen GROUP BY digest;
      WITH ranked AS (
        SELECT rowid AS source_id,
          ROW_NUMBER() OVER (PARTITION BY digest ORDER BY slot IS NOT NULL DESC, sent DESC, added DESC, rowid DESC) AS priority,
          SUM(sent) OVER (PARTITION BY digest) AS total_sent,
          SUM(seen) OVER (PARTITION BY digest) AS total_seen,
          MIN(added) OVER (PARTITION BY digest) AS first_seen
        FROM scoped_stickers
      )
      INSERT INTO stickers(digest,ref,label,mime,bytes,thumb,added,sent,seen)
        SELECT s.digest,s.ref,s.label,s.mime,s.bytes,s.thumb,r.first_seen,r.total_sent,r.total_seen
        FROM ranked r JOIN scoped_stickers s ON s.rowid=r.source_id WHERE r.priority=1;
    `);
    // Preserve each distinct position before filling free slots with displaced pins.
    const pins = this.db.prepare(`SELECT s.digest, old.slot FROM stickers s
      JOIN scoped_stickers old ON old.digest=s.digest AND old.ref=s.ref
      WHERE old.slot IS NOT NULL ORDER BY s.sent DESC, s.seen DESC, s.added DESC, s.ref`).all();
    const free = new Set([1, 2, 3, 4, 5]);
    const pin = this.db.prepare('UPDATE stickers SET slot=? WHERE digest=?');
    const displaced: string[] = [];
    for (const row of pins) {
      if (free.delete(Number(row.slot))) pin.run(Number(row.slot), String(row.digest));
      else displaced.push(String(row.digest));
    }
    [...free].forEach((slot, i) => { if (displaced[i]) pin.run(slot, displaced[i]!); });
    this.db.exec('DROP TABLE scoped_stickers; DROP TABLE scoped_seen; DROP TABLE scoped_qq_keys; DROP TABLE sticker_scope;');
  }

  private transaction(fn: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  autoCollect() {
    return this.db.prepare('SELECT auto FROM sticker_settings WHERE id=1').get()?.auto !== 0;
  }

  known(digest: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM sticker_seen WHERE digest=?').get(digest);
  }

  observe(scope: string, message: string, digest: string, fileKey: string | undefined, historical: boolean,
    candidate?: { label: string; mime: string; bytes: Buffer; thumb: Buffer }) {
    // Called in the same transaction as recording the vision result. A duplicate
    // registration, failed multi-image retry or concurrent job cannot roll twice.
    const freshFile = !fileKey || this.db.prepare('INSERT OR IGNORE INTO sticker_qq_keys VALUES (?)')
      .run(fileKey).changes === 1;
    const fresh = this.db.prepare("INSERT OR IGNORE INTO sticker_seen VALUES (?,'ignored')").run(digest);
    if (fresh.changes && freshFile && !historical && candidate && this.autoCollect()) {
      const selected = this.draw() < 30;
      this.db.prepare('UPDATE sticker_seen SET decision=? WHERE digest=?')
        .run(selected ? 'saved' : 'skipped', digest);
      if (selected) {
        const ref = 's_' + randomBytes(9).toString('hex');
        this.db.prepare(`INSERT INTO stickers(digest,ref,label,mime,bytes,thumb,added,qq_account,qq_state,qq_md5)
          VALUES(?,?,?,?,?,?,?,?,'queued',?)`).run(digest, ref, candidate.label, candidate.mime, candidate.bytes,
            candidate.thumb, Date.now(), this.account, createHash('md5').update(candidate.bytes).digest('hex'));
      }
    }
    if (!this.db.prepare('SELECT 1 FROM stickers WHERE digest=?').get(digest)) return;
    if (this.db.prepare('INSERT OR IGNORE INTO sticker_sources VALUES (?,?,?)').run(scope, message, digest).changes) {
      this.db.prepare('UPDATE stickers SET seen=seen+1 WHERE digest=?').run(digest);
    }
  }

  forget(scope: string, message: string) {
    const refs = this.db.prepare('SELECT digest FROM sticker_sources WHERE scope=? AND message=?').all(scope, message);
    this.db.prepare('DELETE FROM sticker_sources WHERE scope=? AND message=?').run(scope, message);
    for (const { digest } of refs) {
      this.db.prepare('UPDATE stickers SET seen=seen-1 WHERE digest=?').run(digest!);
      // Recalls cannot delete independently added QQ favorites. Retire only entries we added.
      this.db.prepare(`UPDATE stickers SET qq_state='recall',slot=NULL
        WHERE digest=? AND seen<=0 AND (qq_owned=1 OR qq_state='uploading')`).run(digest!);
      this.db.prepare(`DELETE FROM stickers WHERE digest=? AND seen<=0 AND qq_state IN ('queued','local')`).run(digest!);
    }
  }

  nativeId(ref: string) {
    const row = this.db.prepare("SELECT qq_id FROM stickers WHERE ref=? AND qq_account=? AND qq_state='ready'")
      .get(ref, this.account);
    return row?.qq_id ? String(row.qq_id) : undefined;
  }

  refForFile(file: string) {
    const row = this.db.prepare("SELECT ref FROM stickers WHERE qq_md5=? AND qq_account=? AND qq_state='ready'")
      .get(file.toLowerCase(), this.account);
    return row?.ref ? String(row.ref) : undefined;
  }

  original(ref: string) {
    const row = this.db.prepare("SELECT mime, bytes FROM stickers WHERE ref=? AND qq_account=? AND qq_state='ready'").get(ref, this.account);
    return row ? { bytes: Buffer.from(row.bytes as Uint8Array), mime: String(row.mime) } : undefined;
  }

  read(ref: string) {
    return this.original(ref)?.bytes;
  }

  sent(ref: string) {
    this.db.prepare('UPDATE stickers SET sent=sent+1 WHERE ref=?').run(ref);
  }

  private top(withThumb: true): (SavedSticker | null)[];
  private top(withThumb: false): (Pick<SavedSticker, 'ref' | 'label' | 'slot'> | null)[];
  private top(withThumb: boolean) {
    const rows = this.db.prepare(`SELECT ` + (withThumb ? columns : 'ref, label, slot') + ` FROM stickers
      WHERE qq_account=? AND qq_state='ready' ORDER BY slot IS NOT NULL DESC, sent DESC, seen DESC, added DESC, rowid DESC LIMIT 5`)
      .all(this.account) as unknown as SavedSticker[];
    const slots: (SavedSticker | null)[] = Array(5).fill(null);
    for (const row of rows) if (row.slot) slots[row.slot - 1] = row;
    for (const row of rows) if (!row.slot) slots[slots.indexOf(null)] = row;
    return slots;
  }

  slots(): StickerRef[] {
    return this.top(false).flatMap((row, i) => row ? [{ ref: row.ref, label: row.label, slot: i + 1 }] : []);
  }

  private page(page: number, query = '') {
    const where = " FROM stickers WHERE qq_account=? AND qq_state='ready' AND instr(lower(label), lower(?)) > 0";
    const total = Number(this.db.prepare('SELECT count(*) AS n' + where).get(this.account, query)?.n ?? 0);
    const rows = this.db.prepare('SELECT ' + columns + where + ' ORDER BY added DESC, rowid DESC LIMIT ? OFFSET ?')
      .all(this.account, query, PAGE_SIZE, (page - 1) * PAGE_SIZE) as unknown as SavedSticker[];
    return { total, rows };
  }

  list(page: number, query = '') {
    const { total, rows } = this.page(page, query);
    const skipped = Number(this.db.prepare("SELECT count(*) AS n FROM sticker_seen WHERE decision='skipped'").get()?.n);
    return { autoCollect: this.autoCollect(), total, skipped, page,
      items: rows.map(toItem), slots: this.top(true).map(row => row && toItem(row)) };
  }

  async browse(page: number) {
    const { total, rows } = this.page(page);
    const items = rows.map(({ ref, label }) => ({ ref, label }));
    if (!items.length) return { total, items };
    const tiles: OverlayOptions[] = [];
    rows.forEach((row, i) => {
      const left = (i % 4) * CELL;
      const top = Math.floor(i / 4) * CELL;
      // Only numeric positions enter SVG, never OCR or user-controlled label text.
      const label = '<svg xmlns="http://www.w3.org/2000/svg" width="252" height="30">'
        + '<rect width="252" height="30" rx="4" fill="#203953"/>'
        + '<text x="126" y="22" fill="white" text-anchor="middle" font-family="sans-serif" font-size="21" font-weight="bold">'
        + (i + 1) + '</text></svg>';
      tiles.push({ input: Buffer.from(label), left: left + 2, top: top + 1 },
        { input: Buffer.from(row.thumb), left: left + 4, top: top + TOP });
    });
    const jpeg = await sharp({ create: { width: CELL * 4, height: CELL * 3, channels: 3, background: '#e3e9ed' } })
      .composite(tiles).jpeg({ quality: 89 }).toBuffer();
    if (items.some(({ ref }) => !this.nativeId(ref))) {
      throw new Error('表情包收藏已更新，请重新浏览。');
    }
    return { total, items, jpeg };
  }

  change(input: StickerChange) {
    if (input.action === 'collect') {
      this.db.prepare('INSERT INTO sticker_settings VALUES (1,?) ON CONFLICT(id) DO UPDATE SET auto=excluded.auto')
        .run(Number(input.enabled));
      return;
    }
    const { ref } = input;
    this.transaction(() => {
      const row = this.db.prepare("SELECT digest FROM stickers WHERE ref=? AND qq_account=? AND qq_state='ready'").get(ref, this.account);
      if (!row) throw new Error('表情包不存在');
      if (input.action === 'remove') {
        this.db.prepare('DELETE FROM stickers WHERE ref=?').run(ref);
        this.db.prepare('DELETE FROM sticker_sources WHERE digest=?').run(row.digest!);
      } else if (input.action === 'pin') {
        this.db.prepare('UPDATE stickers SET slot=NULL WHERE slot=?').run(input.slot);
        this.db.prepare('UPDATE stickers SET slot=? WHERE ref=?').run(input.slot, ref);
      } else {
        this.db.prepare('UPDATE stickers SET label=? WHERE ref=?').run(input.label, ref);
      }
    });
  }
}
