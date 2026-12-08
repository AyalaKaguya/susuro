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
  if (clean.length < 32 || clean.includes('\n') || /https?:\/\//iu.test(clean)) return [clean];
  if (rng() > splitProb) return [clean];

  // Never split mid-sentence on commas or colons; split strictly at complete sentence boundaries.
  const parts = clean
    .split(/(?<=[？?！!。；;])\s*/u)
    .map(part => part.trim())
    .filter(Boolean);

  if (parts.length <= 1) return [clean];
  const joinPieces = (prev: string, next: string): string => {
    const endsWithCjk = /[\p{Script=Han}。！？；，：]/u.test(prev.slice(-1));
    return endsWithCjk ? `${prev}${next}` : `${prev} ${next}`;
  };

  const merged: string[] = [];
  for (const part of parts) {
    if (merged.length >= 2 || (merged.length > 0 && part.length < 8)) {
      merged[merged.length - 1] = joinPieces(merged[merged.length - 1]!, part).trim();
    } else {
      merged.push(part);
    }
  }
  if (merged.length <= 1 || merged.some(chunk => chunk.length < 8)) {
    return [clean];
  }
  return merged;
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
    out = out.replace(/[。；]+$/u, '').trim();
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
      ? chunk.replace(/[。；]+$/u, '').trim()
      : chunk.trim())
    .filter(Boolean);
}
