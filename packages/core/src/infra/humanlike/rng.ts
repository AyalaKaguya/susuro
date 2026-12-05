export type SeededRng = () => number;

/**
 * Deterministic 32-bit FNV-1a string hash.
 */
export function hashSeed(seed: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h || 1;
}

/**
 * Deterministic Mulberry32 PRNG for replayable decisions.
 */
export function createSeededRng(seed: string): SeededRng {
  let state = hashSeed(seed);
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function weightedSample<T>(
  items: ReadonlyArray<{ readonly item: T; readonly weight: number }>,
  rng: SeededRng,
): T {
  const positive = items.filter(entry => Number.isFinite(entry.weight) && entry.weight > 0);
  if (positive.length === 0) {
    if (items.length === 0) {
      throw new Error('Cannot sample from empty weighted list');
    }
    return items[0]!.item;
  }
  const total = positive.reduce((sum, entry) => sum + entry.weight, 0);
  let target = rng() * total;
  for (const entry of positive) {
    target -= entry.weight;
    if (target <= 0) return entry.item;
  }
  return positive[positive.length - 1]!.item;
}

export function softmaxSample<T>(
  items: ReadonlyArray<{ readonly item: T; readonly utility: number }>,
  temperature: number,
  rng: SeededRng,
): T {
  const safeT = Math.max(0.05, temperature);
  const maxU = Math.max(...items.map(entry => entry.utility));
  const weighted = items.map(entry => ({
    item: entry.item,
    weight: Math.exp((entry.utility - maxU) / safeT),
  }));
  return weightedSample(weighted, rng);
}

export function jitteredDelayMs(baseMs: number, jitterRatio: number, rng: SeededRng, minMs = 400): number {
  if (baseMs <= 0) return 0;
  const ratio = Math.max(0, Math.min(0.8, jitterRatio));
  const delta = (rng() * 2 - 1) * ratio;
  return Math.max(minMs, Math.round(baseMs * (1 + delta)));
}
