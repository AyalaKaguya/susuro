import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { convertGifFirstFrameToPng, isGifBuffer } from '../gateway/image-compose.js';
import { MAX_GENERATED_IMAGE_BYTES, rasterImageMime, type WorkspaceRasterImage } from '../gateway/images.js';

export const GLOBAL_PERSONA_SCOPE_KEY = 'global';
export const MAX_PERSONA_NOTE_CHARS = 500;
export const MAX_PERSONA_IMAGE_BYTES = MAX_GENERATED_IMAGE_BYTES;

export type PersonaScopeKind = 'global' | 'group';
export type PersonaUpdatedSource = 'chat' | 'console';
export type PersonaImageSource = 'group_override' | 'global' | 'avatar_fallback';
export type PersonaNoteSource = 'group_override' | 'global' | 'none';

export interface StoredPersonaLayer {
  readonly scopeKey: string;
  readonly scopeKind: PersonaScopeKind;
  readonly userId: number;
  readonly imageFile?: string;
  readonly imageMime?: 'image/png' | 'image/jpeg' | 'image/webp';
  readonly imageBytes?: number;
  readonly imageSha256?: string;
  readonly appearanceNote?: string;
  readonly updatedAt: number;
  readonly updatedByUserId?: number;
  readonly updatedBySource: PersonaUpdatedSource;
}

export interface ResolvedMemberPersona {
  readonly userId: number;
  readonly scopeId?: string;
  readonly global: StoredPersonaLayer | null;
  readonly groupOverride: StoredPersonaLayer | null;
  readonly effectiveImageLayer: StoredPersonaLayer | null;
  readonly imageSource: PersonaImageSource;
  readonly effectiveNoteLayer: StoredPersonaLayer | null;
  readonly noteSource: PersonaNoteSource;
  readonly appearanceNote?: string;
  readonly hasCustomImage: boolean;
  readonly hasAppearanceNote: boolean;
  readonly updatedAt?: number;
}

export interface UpsertMemberPersonaInput {
  readonly scopeKey: string;
  readonly userId: number;
  readonly imageBytes?: Buffer;
  readonly clearImage?: boolean;
  readonly appearanceNote?: string | null;
  readonly updatedByUserId?: number;
  readonly updatedBySource: PersonaUpdatedSource;
  readonly signal?: AbortSignal;
}

interface RawPersonaRow {
  readonly scope_key: string;
  readonly user_id: number;
  readonly image_file: string | null;
  readonly image_mime: string | null;
  readonly image_bytes: number | null;
  readonly image_sha256: string | null;
  readonly appearance_note: string | null;
  readonly updated_at: number;
  readonly updated_by_user_id: number | null;
  readonly updated_by_source: string;
}

const SAFE_IMAGE_FILENAME_RE = /^[a-f0-9-]+\.(?:png|jpg|webp)$/iu;

export function normalizePersonaScopeKey(scopeKey: string): string {
  const trimmed = scopeKey.trim();
  if (trimmed === GLOBAL_PERSONA_SCOPE_KEY) return GLOBAL_PERSONA_SCOPE_KEY;
  if (/^[1-9]\d*$/u.test(trimmed)) return trimmed;
  throw new Error('无效的人设作用域，仅支持 global 或纯数字群号');
}

export function assertValidPersonaUserId(userId: number): number {
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new Error('无效的成员 userId');
  }
  return userId;
}

export function normalizeAppearanceNote(note: string | null | undefined): string | null | undefined {
  if (note === undefined) return undefined;
  if (note === null) return null;
  const cleaned = note
    .replace(/\r\n?/gu, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, ' ')
    .trim();
  if (!cleaned) return null;
  if ([...cleaned].length > MAX_PERSONA_NOTE_CHARS) {
    throw new Error(`人设文字说明不能超过 ${MAX_PERSONA_NOTE_CHARS} 字`);
  }
  return cleaned;
}

function toStoredMime(raw: string | null): StoredPersonaLayer['imageMime'] | undefined {
  if (raw === 'image/png' || raw === 'image/jpeg' || raw === 'image/webp') return raw;
  return undefined;
}

function rowToLayer(row: RawPersonaRow): StoredPersonaLayer {
  const scopeKind: PersonaScopeKind = row.scope_key === GLOBAL_PERSONA_SCOPE_KEY ? 'global' : 'group';
  const imageMime = toStoredMime(row.image_mime);
  const imageFile = row.image_file && SAFE_IMAGE_FILENAME_RE.test(row.image_file) && imageMime
    ? row.image_file
    : undefined;
  return {
    scopeKey: row.scope_key,
    scopeKind,
    userId: row.user_id,
    ...(imageFile ? {
      imageFile,
      imageMime,
      imageBytes: row.image_bytes ?? undefined,
      imageSha256: row.image_sha256 ?? undefined,
    } : {}),
    ...(row.appearance_note ? { appearanceNote: row.appearance_note } : {}),
    updatedAt: row.updated_at,
    ...(row.updated_by_user_id !== null ? { updatedByUserId: row.updated_by_user_id } : {}),
    updatedBySource: row.updated_by_source === 'console' ? 'console' : 'chat',
  };
}

function buildResolvedPersona(
  scopeId: string | undefined,
  userId: number,
  global: StoredPersonaLayer | null,
  groupOverride: StoredPersonaLayer | null,
): ResolvedMemberPersona {
  const effectiveImageLayer = groupOverride?.imageFile
    ? groupOverride
    : global?.imageFile
      ? global
      : null;
  const imageSource: PersonaImageSource = groupOverride?.imageFile
    ? 'group_override'
    : global?.imageFile
      ? 'global'
      : 'avatar_fallback';

  const effectiveNoteLayer = groupOverride?.appearanceNote
    ? groupOverride
    : global?.appearanceNote
      ? global
      : null;
  const noteSource: PersonaNoteSource = groupOverride?.appearanceNote
    ? 'group_override'
    : global?.appearanceNote
      ? 'global'
      : 'none';

  const updatedAt = Math.max(global?.updatedAt ?? 0, groupOverride?.updatedAt ?? 0) || undefined;

  return {
    userId,
    ...(scopeId ? { scopeId } : {}),
    global,
    groupOverride,
    effectiveImageLayer,
    imageSource,
    effectiveNoteLayer,
    noteSource,
    ...(effectiveNoteLayer?.appearanceNote ? { appearanceNote: effectiveNoteLayer.appearanceNote } : {}),
    hasCustomImage: Boolean(effectiveImageLayer?.imageFile),
    hasAppearanceNote: Boolean(effectiveNoteLayer?.appearanceNote),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

export class MemberPersonaStore {
  readonly storageDir: string;
  readonly filesDir: string;
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(storageDir: string) {
    this.storageDir = path.resolve(storageDir);
    this.filesDir = path.join(this.storageDir, 'files');
    mkdirSync(this.filesDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path.join(this.storageDir, 'personas.sqlite'));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS member_personas (
        scope_key TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        image_file TEXT,
        image_mime TEXT,
        image_bytes INTEGER,
        image_sha256 TEXT,
        appearance_note TEXT,
        updated_at INTEGER NOT NULL,
        updated_by_user_id INTEGER,
        updated_by_source TEXT NOT NULL,
        PRIMARY KEY (scope_key, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_member_personas_user ON member_personas(user_id);
      CREATE INDEX IF NOT EXISTS idx_member_personas_updated ON member_personas(updated_at DESC);
    `);
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('MemberPersonaStore is closed');
  }

  getLayer(scopeKey: string, userId: number): StoredPersonaLayer | null {
    this.assertOpen();
    const cleanScope = normalizePersonaScopeKey(scopeKey);
    const uid = assertValidPersonaUserId(userId);
    const row = this.db.prepare(`
      SELECT scope_key, user_id, image_file, image_mime, image_bytes, image_sha256,
             appearance_note, updated_at, updated_by_user_id, updated_by_source
      FROM member_personas
      WHERE scope_key = ? AND user_id = ?
    `).get(cleanScope, uid) as RawPersonaRow | undefined;
    return row ? rowToLayer(row) : null;
  }

  resolveEffective(scopeId: string | undefined, userId: number): ResolvedMemberPersona {
    this.assertOpen();
    const uid = assertValidPersonaUserId(userId);
    const groupKey = scopeId && /^[1-9]\d*$/u.test(scopeId.trim()) ? scopeId.trim() : undefined;
    const global = this.getLayer(GLOBAL_PERSONA_SCOPE_KEY, uid);
    const groupOverride = groupKey ? this.getLayer(groupKey, uid) : null;
    return buildResolvedPersona(groupKey ?? scopeId, uid, global, groupOverride);
  }

  resolveEffectiveBatch(scopeId: string | undefined, userIds: readonly number[]): Map<number, ResolvedMemberPersona> {
    this.assertOpen();
    const groupKey = scopeId && /^[1-9]\d*$/u.test(scopeId.trim()) ? scopeId.trim() : undefined;
    const validIds = new Set<number>();
    for (const uid of userIds) {
      if (Number.isSafeInteger(uid) && uid > 0) validIds.add(uid);
    }
    const out = new Map<number, ResolvedMemberPersona>();
    if (validIds.size === 0) return out;

    const rows = (groupKey
      ? this.db.prepare(`
          SELECT scope_key, user_id, image_file, image_mime, image_bytes, image_sha256,
                 appearance_note, updated_at, updated_by_user_id, updated_by_source
          FROM member_personas
          WHERE scope_key = ? OR scope_key = ?
        `).all(GLOBAL_PERSONA_SCOPE_KEY, groupKey)
      : this.db.prepare(`
          SELECT scope_key, user_id, image_file, image_mime, image_bytes, image_sha256,
                 appearance_note, updated_at, updated_by_user_id, updated_by_source
          FROM member_personas
          WHERE scope_key = ?
        `).all(GLOBAL_PERSONA_SCOPE_KEY)) as unknown as RawPersonaRow[];

    const byUser = new Map<number, { global: StoredPersonaLayer | null; groupOverride: StoredPersonaLayer | null }>();
    for (const row of rows) {
      if (!validIds.has(row.user_id)) continue;
      const layer = rowToLayer(row);
      const entry = byUser.get(row.user_id) ?? { global: null, groupOverride: null };
      if (layer.scopeKey === GLOBAL_PERSONA_SCOPE_KEY) entry.global = layer;
      else entry.groupOverride = layer;
      byUser.set(row.user_id, entry);
    }

    for (const uid of validIds) {
      const entry = byUser.get(uid);
      out.set(uid, buildResolvedPersona(groupKey ?? scopeId, uid, entry?.global ?? null, entry?.groupOverride ?? null));
    }
    return out;
  }

  listLayers(opts: { readonly scopeKey?: string; readonly userId?: number } = {}): StoredPersonaLayer[] {
    this.assertOpen();
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts.scopeKey !== undefined) {
      clauses.push('scope_key = ?');
      params.push(normalizePersonaScopeKey(opts.scopeKey));
    }
    if (opts.userId !== undefined) {
      clauses.push('user_id = ?');
      params.push(assertValidPersonaUserId(opts.userId));
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`
      SELECT scope_key, user_id, image_file, image_mime, image_bytes, image_sha256,
             appearance_note, updated_at, updated_by_user_id, updated_by_source
      FROM member_personas
      ${whereSql}
      ORDER BY updated_at DESC, user_id ASC
    `).all(...params) as unknown as RawPersonaRow[];
    return rows.map(rowToLayer);
  }

  async normalizeUploadImage(bytes: Buffer, signal?: AbortSignal): Promise<WorkspaceRasterImage> {
    if (!Buffer.isBuffer(bytes) || bytes.byteLength <= 0 || bytes.byteLength > MAX_PERSONA_IMAGE_BYTES) {
      throw new Error(`人设参考图大小需在 1B 到 ${Math.round(MAX_PERSONA_IMAGE_BYTES / (1024 * 1024))} MiB 之间`);
    }
    if (isGifBuffer(bytes)) {
      return await convertGifFirstFrameToPng(bytes, signal);
    }
    const mimeType = rasterImageMime(bytes);
    if (!mimeType) {
      throw new Error('人设参考图仅支持 PNG、JPEG、WebP 或 GIF 格式');
    }
    return { bytes, mimeType };
  }

  async readPersonaImage(
    layer: Pick<StoredPersonaLayer, 'imageFile' | 'imageMime'>,
  ): Promise<WorkspaceRasterImage | null> {
    this.assertOpen();
    if (!layer.imageFile || !SAFE_IMAGE_FILENAME_RE.test(layer.imageFile)) {
      return null;
    }
    const absPath = path.join(this.filesDir, layer.imageFile);
    try {
      const bytes = await readFile(absPath);
      const mimeType = rasterImageMime(bytes);
      if (!mimeType || bytes.byteLength === 0 || bytes.byteLength > MAX_PERSONA_IMAGE_BYTES) {
        return null;
      }
      return { bytes, mimeType };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      throw error;
    }
  }

  async upsertPersona(input: UpsertMemberPersonaInput): Promise<StoredPersonaLayer | null> {
    this.assertOpen();
    const scopeKey = normalizePersonaScopeKey(input.scopeKey);
    const userId = assertValidPersonaUserId(input.userId);
    const updatedByUserId = input.updatedByUserId !== undefined
      ? assertValidPersonaUserId(input.updatedByUserId)
      : null;
    const updatedBySource: PersonaUpdatedSource = input.updatedBySource === 'console' ? 'console' : 'chat';
    const noteUpdate = normalizeAppearanceNote(input.appearanceNote);

    if (input.imageBytes && input.clearImage) {
      throw new Error('不能同时上传并清除人设图片');
    }
    if (input.imageBytes === undefined && !input.clearImage && noteUpdate === undefined) {
      throw new Error('至少需要提供人设图片或外貌文字说明');
    }

    const existing = this.getLayer(scopeKey, userId);

    let nextImageFile: string | null = existing?.imageFile ?? null;
    let nextImageMime: string | null = existing?.imageMime ?? null;
    let nextImageBytes: number | null = existing?.imageBytes ?? null;
    let nextImageSha256: string | null = existing?.imageSha256 ?? null;
    let newWrittenFile: string | null = null;
    let obsoleteFileToDelete: string | null = null;

    if (input.clearImage) {
      if (existing?.imageFile) obsoleteFileToDelete = existing.imageFile;
      nextImageFile = null;
      nextImageMime = null;
      nextImageBytes = null;
      nextImageSha256 = null;
    } else if (input.imageBytes) {
      const normalized = await this.normalizeUploadImage(input.imageBytes, input.signal);
      const ext = normalized.mimeType === 'image/jpeg' ? 'jpg' : normalized.mimeType.split('/')[1]!;
      const fileName = `${randomUUID()}.${ext}`;
      const targetPath = path.join(this.filesDir, fileName);
      const tmpPath = path.join(this.filesDir, `.${fileName}.${randomUUID()}.tmp`);
      await mkdir(this.filesDir, { recursive: true, mode: 0o700 });
      try {
        await writeFile(tmpPath, normalized.bytes, { flag: 'wx', mode: 0o600, signal: input.signal });
        await rename(tmpPath, targetPath);
      } catch (err) {
        await rm(tmpPath, { force: true }).catch(() => {});
        await rm(targetPath, { force: true }).catch(() => {});
        throw err;
      }
      newWrittenFile = fileName;
      if (existing?.imageFile) obsoleteFileToDelete = existing.imageFile;
      nextImageFile = fileName;
      nextImageMime = normalized.mimeType;
      nextImageBytes = normalized.bytes.byteLength;
      nextImageSha256 = createHash('sha256').update(normalized.bytes).digest('hex');
    }

    const nextNote: string | null = noteUpdate !== undefined
      ? noteUpdate
      : (existing?.appearanceNote ?? null);

    const updatedAt = Date.now();

    try {
      if (!nextImageFile && !nextNote) {
        this.db.prepare(`DELETE FROM member_personas WHERE scope_key = ? AND user_id = ?`).run(scopeKey, userId);
      } else {
        this.db.prepare(`
          INSERT INTO member_personas (
            scope_key, user_id, image_file, image_mime, image_bytes, image_sha256,
            appearance_note, updated_at, updated_by_user_id, updated_by_source
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(scope_key, user_id) DO UPDATE SET
            image_file = excluded.image_file,
            image_mime = excluded.image_mime,
            image_bytes = excluded.image_bytes,
            image_sha256 = excluded.image_sha256,
            appearance_note = excluded.appearance_note,
            updated_at = excluded.updated_at,
            updated_by_user_id = excluded.updated_by_user_id,
            updated_by_source = excluded.updated_by_source
        `).run(
          scopeKey,
          userId,
          nextImageFile,
          nextImageMime,
          nextImageBytes,
          nextImageSha256,
          nextNote,
          updatedAt,
          updatedByUserId,
          updatedBySource,
        );
      }
    } catch (err) {
      if (newWrittenFile) {
        await rm(path.join(this.filesDir, newWrittenFile), { force: true }).catch(() => {});
      }
      throw err;
    }

    if (obsoleteFileToDelete && obsoleteFileToDelete !== newWrittenFile) {
      await rm(path.join(this.filesDir, obsoleteFileToDelete), { force: true }).catch(() => {});
    }

    return this.getLayer(scopeKey, userId);
  }

  async clearPersona(
    scopeKey: string,
    userId: number,
    opts: {
      readonly clearImage?: boolean;
      readonly clearNote?: boolean;
      readonly updatedByUserId?: number;
      readonly updatedBySource?: PersonaUpdatedSource;
    } = {},
  ): Promise<boolean> {
    this.assertOpen();
    const cleanScope = normalizePersonaScopeKey(scopeKey);
    const uid = assertValidPersonaUserId(userId);
    const existing = this.getLayer(cleanScope, uid);
    if (!existing) return false;

    const clearImage = opts.clearImage !== false;
    const clearNote = opts.clearNote !== false;
    if (!clearImage && !clearNote) return false;

    const hadTarget = (clearImage && Boolean(existing.imageFile)) || (clearNote && Boolean(existing.appearanceNote));
    if (!hadTarget) {
      // Clean up dangling row if both were already empty.
      this.db.prepare(`DELETE FROM member_personas WHERE scope_key = ? AND user_id = ?`).run(cleanScope, uid);
      return true;
    }

    await this.upsertPersona({
      scopeKey: cleanScope,
      userId: uid,
      ...(clearImage && existing.imageFile ? { clearImage: true } : {}),
      ...(clearNote && existing.appearanceNote ? { appearanceNote: null } : {}),
      updatedByUserId: opts.updatedByUserId,
      updatedBySource: opts.updatedBySource ?? 'chat',
    });
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
