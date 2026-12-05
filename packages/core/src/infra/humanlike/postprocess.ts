import type { HumanlikeConfig } from '../config/schema.js';
import type { SeededRng } from './rng.js';
import type { EffortLevel, StyleProfile } from './types.js';

const AI_OPENERS_RE = /^(?:好的[，,!！。]?没问题[，,!！。]?|当然[，,!！。]?|没问题[，,!！。]?|这是一个很好的问题[，,!！。]?|确实[，,]?不过|综上所述[，,]?|总的来说[，,]?|总之[，,]?|其实[，,]?)/u;
const AI_OPENERS_LOOP_MAX = 4;
const AI_CLOSERS_RE = /(?:[，,。!！\s]*(?:希望(?:这)?对你有帮助|希望能帮到你|如果有(?:任何)?其他问题[，,]?(?:欢迎)?随时(?:告诉我|问我)|有什么需要随时说))[!！。~]*$/u;
const AI_LIST_MARKER_RE = /(?:^|\n)\s*(?:\d+\.|[-*•])\s+/gu;

const COMMON_TYPOS: readonly [string, string][] = [
  ['的时候', '的时后'],
  ['应该', '因该'],
  ['已经', '以经'],
  ['就是', '旧是'],
  ['确实', '确石'],
  ['问题', '问提'],
  ['可以', '可已'],
  ['知道', '直道'],
  ['感觉', '感觉得'],
  ['东西', '东东'],
];

const RECENT_HISTORY_LIMIT = 30;

function extractBigrams(text: string): Set<string> {
  const clean = text.replace(/\s+/gu, '').toLowerCase();
  const out = new Set<string>();
  for (let i = 0; i < clean.length - 1; i++) {
    out.add(clean.slice(i, i + 2));
  }
  return out;
}

/**
 * Tracks recent bot utterances per scope to avoid repetitive openers and phrases.
 */
export class RecentUtteranceGuard {
  private readonly historyByScope = new Map<string, string[]>();

  record(scopeId: string, text: string): void {
    const clean = text.trim();
    if (!clean) return;
    const list = this.historyByScope.get(scopeId) ?? [];
    list.push(clean);
    if (list.length > RECENT_HISTORY_LIMIT) list.shift();
    this.historyByScope.set(scopeId, list);
  }

  similarityToRecent(scopeId: string, candidate: string): number {
    const list = this.historyByScope.get(scopeId);
    if (!list || list.length === 0) return 0;
    const clean = candidate.trim();
    if (!clean) return 0;
    const candGrams = extractBigrams(clean);
    let maxSim = 0;
    for (const prev of list) {
      if (prev === clean) return 1;
      if (candGrams.size === 0) continue;
      const prevGrams = extractBigrams(prev);
      if (prevGrams.size === 0) continue;
      let hit = 0;
      for (const g of candGrams) {
        if (prevGrams.has(g)) hit++;
      }
      const sim = (2 * hit) / (candGrams.size + prevGrams.size);
      if (sim > maxSim) maxSim = sim;
    }
    return maxSim;
  }

  pickLeastRepeated(scopeId: string, pool: readonly string[], rng: SeededRng): string | undefined {
    const cleanPool = pool.map(item => item.trim()).filter(Boolean);
    if (cleanPool.length === 0) return undefined;
    const list = this.historyByScope.get(scopeId) ?? [];
    const recentSet = new Set(list.slice(-6));
    const filtered = cleanPool.filter(item => !recentSet.has(item));
    const target = filtered.length > 0 ? filtered : cleanPool;
    return target[Math.floor(rng() * target.length) % target.length];
  }
}

function softTruncate(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  const slice = chars.slice(0, maxChars).join('');
  const cutMatches = [...slice.matchAll(/[，,。；;！!？?\s]/gu)];
  const lastMatch = cutMatches.at(-1);
  if (lastMatch && lastMatch.index !== undefined && lastMatch.index >= Math.floor(maxChars * 0.45)) {
    return slice.slice(0, lastMatch.index).trim();
  }
  return slice.trim();
}

function splitNaturalChunks(text: string, splitProb: number, rng: SeededRng): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length < 18 || clean.includes('\n') || /https?:\/\//iu.test(clean)) return [clean];
  if (rng() > splitProb) return [clean];

  const parts = clean
    .split(/(?<=[？?！!。；;])\s*|(?<=[，,])(?=.{6,})/u)
    .map(part => part.trim())
    .filter(Boolean);

  if (parts.length <= 1) return [clean];
  const merged: string[] = [];
  for (const part of parts) {
    if (merged.length >= 2 || (merged.length > 0 && part.length < 4)) {
      merged[merged.length - 1] = `${merged[merged.length - 1]} ${part}`.trim();
    } else {
      merged.push(part);
    }
  }
  return merged.length > 0 ? merged : [clean];
}

function maybeInjectTypo(text: string, rate: number, rng: SeededRng): string {
  if (rate <= 0 || text.length < 6 || text.length > 45) return text;
  if (/https?:\/\/|```|\[表情:|\d{3,}|[a-zA-Z_]{3,}/u.test(text)) return text;
  if (rng() >= rate) return text;

  const matches = COMMON_TYPOS.filter(([src]) => text.includes(src));
  if (matches.length === 0) return text;
  const [src, dst] = matches[Math.floor(rng() * matches.length) % matches.length]!;
  return text.replace(src, dst);
}

export interface PostprocessOptions {
  readonly config: HumanlikeConfig;
  readonly style: StyleProfile;
  readonly effort?: EffortLevel;
  readonly rng: SeededRng;
  readonly allowDestructiveTransforms?: boolean;
}

/**
 * Pure local string post-processing: strips AI phrasing, optional trailing period,
 * clamps length to effort tier, optionally splits into short bubbles and applies rare typos.
 */
export function postprocessReplyText(raw: string, options: PostprocessOptions): string[] {
  const input = raw.trim();
  if (!input) return [];
  if (!options.config.postprocessEnabled) return [input];

  let out = input.replace(AI_CLOSERS_RE, '').trim();
  for (let i = 0; i < AI_OPENERS_LOOP_MAX; i++) {
    const next = out.replace(AI_OPENERS_RE, '').trim();
    if (next === out) break;
    out = next;
  }

  if (!out) out = input;

  // Replace numbered/bulleted AI lists on short non-code replies
  if (!out.includes('```') && out.length <= 160 && AI_LIST_MARKER_RE.test(out)) {
    out = out.replace(AI_LIST_MARKER_RE, ' ').replace(/\s{2,}/gu, ' ').trim();
  }

  const destructive = options.allowDestructiveTransforms !== false;
  if (destructive && options.effort === 'L2') {
    out = softTruncate(out, 28);
  } else if (destructive && options.effort === 'L3') {
    out = softTruncate(out, 90);
  }

  if (options.config.stripTrailingPeriod && options.style.stripTrailingPeriod && !out.endsWith('...') && !out.endsWith('。。。')) {
    out = out.replace(/。+$/u, '').trim();
  }

  if (destructive) {
    const effectiveTypoRate = Math.min(0.1, options.config.typoRate * options.style.typoMultiplier);
    out = maybeInjectTypo(out, effectiveTypoRate, options.rng);
  }

  const chunks = destructive
    ? splitNaturalChunks(out, options.style.splitProb, options.rng)
    : [out];

  return chunks
    .map(chunk => options.config.stripTrailingPeriod && options.style.stripTrailingPeriod
      ? chunk.replace(/。+$/u, '').trim()
      : chunk.trim())
    .filter(Boolean);
}
