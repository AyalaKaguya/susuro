import { createHash } from 'node:crypto';
import type { MemoryEmbeddingAdapter } from './engine.js';
import type { MemoryConsolidationStore } from './store.js';

export const DEFAULT_EMBEDDING_L1_MAX = 2048;

export function normalizeEmbeddingCacheText(text: string): string {
  return text.trim().replace(/\s+/gu, ' ');
}

export function buildEmbeddingCacheKey(model: string, text: string): string {
  const normalized = normalizeEmbeddingCacheText(text);
  return createHash('sha256').update(model).update('\0').update(normalized).digest('hex');
}

function l1Get(cache: Map<string, Float32Array>, key: string): Float32Array | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function l1Set(cache: Map<string, Float32Array>, key: string, value: Float32Array, maxEntries: number): void {
  if (cache.has(key)) {
    cache.delete(key);
  }
  cache.set(key, value);
  while (cache.size > maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

export interface EmbeddingCacheWrapOptions {
  readonly model: string;
  readonly store?: MemoryConsolidationStore;
  readonly l1Cache?: Map<string, Float32Array>;
  readonly l1MaxEntries?: number;
}

/**
 * Wraps an embedding adapter with a two-tier content-addressed cache:
 * L1 in-memory LRU + L2 SQLite persistence (`memory_embedding_cache`),
 * also deduplicating identical texts within a single `embed()` batch.
 */
export function wrapEmbeddingAdapterWithCache(
  adapter: MemoryEmbeddingAdapter,
  options: EmbeddingCacheWrapOptions,
): MemoryEmbeddingAdapter {
  const model = options.model.trim() || 'default';
  const l1MaxEntries = options.l1MaxEntries ?? DEFAULT_EMBEDDING_L1_MAX;
  const l1Cache = options.l1Cache ?? new Map<string, Float32Array>();
  const store = options.store;

  return {
    async embed(inputs: readonly string[]): Promise<readonly Float32Array[]> {
      if (inputs.length === 0) return [];

      const results: Array<Float32Array | undefined> = new Array(inputs.length);
      const keys = inputs.map(text => buildEmbeddingCacheKey(model, text));
      const l1MissIndices: number[] = [];
      const l1MissKeys: string[] = [];

      for (let i = 0; i < inputs.length; i += 1) {
        const key = keys[i]!;
        const hit = l1Get(l1Cache, key);
        if (hit) {
          results[i] = hit;
        } else {
          l1MissIndices.push(i);
          l1MissKeys.push(key);
        }
      }

      if (l1MissIndices.length === 0) {
        return results as Float32Array[];
      }

      const l2Hits = store ? store.getCachedEmbeddings(l1MissKeys) : new Map<string, Float32Array>();
      const pendingByKey = new Map<string, { readonly text: string; readonly indices: number[] }>();

      for (const idx of l1MissIndices) {
        const key = keys[idx]!;
        const l2Vec = l2Hits.get(key);
        if (l2Vec) {
          l1Set(l1Cache, key, l2Vec, l1MaxEntries);
          results[idx] = l2Vec;
          continue;
        }
        let group = pendingByKey.get(key);
        if (!group) {
          group = { text: inputs[idx]!, indices: [] };
          pendingByKey.set(key, group);
        }
        group.indices.push(idx);
      }

      if (pendingByKey.size > 0) {
        const uniqueEntries = [...pendingByKey.entries()];
        const computed = await adapter.embed(uniqueEntries.map(([, entry]) => entry.text));
        const toPersist: Array<{ readonly key: string; readonly model: string; readonly vector: Float32Array }> = [];

        uniqueEntries.forEach(([key, entry], j) => {
          const vec = computed[j];
          if (!vec) return;
          l1Set(l1Cache, key, vec, l1MaxEntries);
          toPersist.push({ key, model, vector: vec });
          for (const targetIdx of entry.indices) {
            results[targetIdx] = vec;
          }
        });

        if (store && toPersist.length > 0) {
          store.putCachedEmbeddings(toPersist);
        }
      }

      return results as Float32Array[];
    },
  };
}
