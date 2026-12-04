import type { DatabaseSync, StatementSync } from 'node:sqlite';
import * as sqliteVec from 'sqlite-vec';

export interface VectorSearchHit {
  readonly itemId: string;
  readonly score: number;
  readonly textPreview: string;
}

export type VectorKind = 'entity' | 'episode';

function normalizeVector(raw: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const v = raw[i]!;
    normSq += v * v;
  }
  const norm = Math.sqrt(normSq);
  if (norm <= 1e-12) return raw;
  const out = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    out[i] = raw[i]! / norm;
  }
  return out;
}

function fnv1a32(str: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/**
 * Deterministic lightweight char-bigram + word-token projection embedding for offline / Mock use.
 */
export function localDeterministicEmbed(text: string, dims = 128): Float32Array {
  const vec = new Float32Array(dims);
  const cleaned = text.trim().toLowerCase().replace(/\s+/gu, ' ');
  if (!cleaned) return vec;

  const chars = Array.from(cleaned);
  for (let i = 0; i < chars.length; i += 1) {
    const uni = `u:${chars[i]}`;
    const h1 = fnv1a32(uni);
    const idx1 = h1 % dims;
    vec[idx1] = (vec[idx1] ?? 0) + ((h1 & 1) === 0 ? 1 : -1) * 0.5;
    if (i + 1 < chars.length) {
      const bi = `b:${chars[i]}${chars[i + 1]}`;
      const h2 = fnv1a32(bi);
      const idx2 = h2 % dims;
      vec[idx2] = (vec[idx2] ?? 0) + ((h2 & 1) === 0 ? 1 : -1) * 1.25;
    }
  }

  for (const token of cleaned.split(/[^\p{L}\p{N}_-]+/gu)) {
    if (!token) continue;
    const h = fnv1a32(`t:${token}`);
    const idx = h % dims;
    vec[idx] = (vec[idx] ?? 0) + ((h & 1) === 0 ? 1 : -1) * 2.0;
  }

  return normalizeVector(vec);
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i += 1) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom <= 1e-12 ? 0 : dot / denom;
}

function toBlob(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

function fromBlob(blob: Uint8Array): Float32Array {
  const copy = blob.slice();
  return new Float32Array(copy.buffer, copy.byteOffset, Math.floor(copy.byteLength / 4));
}

export class SqliteVectorIndex {
  readonly backend: 'sqlite-vec' | 'cosine-fallback';
  private readonly upsertStmt: StatementSync;
  private readonly deleteRunStmt: StatementSync;
  private readonly querySqlVecStmt?: StatementSync;
  private readonly queryFallbackStmt: StatementSync;

  constructor(private readonly db: DatabaseSync) {
    let vecLoaded = false;
    try {
      sqliteVec.load(db);
      db.prepare('SELECT vec_version()').get();
      vecLoaded = true;
    } catch {
      vecLoaded = false;
    }
    this.backend = vecLoaded ? 'sqlite-vec' : 'cosine-fallback';

    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_vectors (
        run_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('entity', 'episode')),
        item_id TEXT NOT NULL,
        dims INTEGER NOT NULL,
        vector_blob BLOB NOT NULL,
        text_preview TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (run_id, kind, item_id)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_vectors_lookup ON memory_vectors(run_id, kind, dims);
    `);

    this.upsertStmt = db.prepare(`
      INSERT INTO memory_vectors (run_id, kind, item_id, dims, vector_blob, text_preview, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, kind, item_id) DO UPDATE SET
        dims = excluded.dims,
        vector_blob = excluded.vector_blob,
        text_preview = excluded.text_preview,
        updated_at = excluded.updated_at
    `);
    this.deleteRunStmt = db.prepare('DELETE FROM memory_vectors WHERE run_id = ?');
    this.queryFallbackStmt = db.prepare(
      'SELECT item_id, vector_blob, text_preview FROM memory_vectors WHERE run_id = ? AND kind = ? AND dims = ?',
    );
    if (this.backend === 'sqlite-vec') {
      this.querySqlVecStmt = db.prepare(`
        SELECT item_id, text_preview, (1.0 - vec_distance_cosine(vector_blob, ?)) AS score
        FROM memory_vectors
        WHERE run_id = ? AND kind = ? AND dims = ?
        ORDER BY score DESC
        LIMIT ?
      `);
    }
  }

  upsert(runId: string, kind: VectorKind, itemId: string, vector: readonly number[] | Float32Array, textPreview: string): void {
    const f32 = normalizeVector(vector instanceof Float32Array ? vector : Float32Array.from(vector));
    if (f32.length === 0) return;
    this.upsertStmt.run(
      runId,
      kind,
      itemId,
      f32.length,
      toBlob(f32),
      textPreview.slice(0, 300),
      new Date().toISOString(),
    );
  }

  clearRun(runId: string): void {
    this.deleteRunStmt.run(runId);
  }

  deleteItem(runId: string, kind: VectorKind, itemId: string): void {
    this.db.prepare('DELETE FROM memory_vectors WHERE run_id = ? AND kind = ? AND item_id = ?').run(runId, kind, itemId);
  }

  searchTopK(
    runId: string,
    kind: VectorKind,
    queryVector: readonly number[] | Float32Array,
    topK = 5,
    minScore = 0.25,
  ): VectorSearchHit[] {
    const k = Math.max(1, Math.min(50, Math.floor(topK)));
    const q = normalizeVector(queryVector instanceof Float32Array ? queryVector : Float32Array.from(queryVector));
    if (q.length === 0) return [];

    if (this.querySqlVecStmt) {
      const rows = this.querySqlVecStmt.all(toBlob(q), runId, kind, q.length, k) as Array<{
        item_id: string;
        text_preview: string;
        score: number;
      }>;
      return rows
        .map(r => ({
          itemId: String(r.item_id),
          score: Number(r.score),
          textPreview: String(r.text_preview),
        }))
        .filter(hit => Number.isFinite(hit.score) && hit.score >= minScore);
    }

    const rows = this.queryFallbackStmt.all(runId, kind, q.length) as Array<{
      item_id: string;
      vector_blob: Uint8Array;
      text_preview: string;
    }>;
    return rows
      .map(r => ({
        itemId: String(r.item_id),
        score: cosineSimilarity(q, fromBlob(r.vector_blob)),
        textPreview: String(r.text_preview),
      }))
      .filter(hit => Number.isFinite(hit.score) && hit.score >= minScore)
      .sort((a, b) => b.score - a.score)
      .slice(0, k);
  }
}
