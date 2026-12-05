import type { OpaqueIdMapper } from '../../bridge/opaque-ids.js';
import type { SeededRng } from './rng.js';
import type { RecentHumanSample, StyleProfile } from './types.js';

const MEDIA_ONLY_RE = /^(?:\[(?:图片|表情|语音|视频|文件|引用|合并转发|戳了机器人)[^\]]*\]\s*)+$/u;
const CODE_OR_URL_RE = /https?:\/\/|```/iu;

/**
 * Samples sanitized real human group chat examples matched to the current style cluster.
 * Ensures zero real QQ IDs or message IDs ever leak into the returned text.
 */
export function buildDynamicFewShotSection(params: {
  readonly samples: readonly RecentHumanSample[];
  readonly count: number;
  readonly style: StyleProfile;
  readonly rng: SeededRng;
  readonly mapper?: OpaqueIdMapper;
  readonly resolveDisplayName?: (userId: number) => string | undefined;
}): string | undefined {
  if (params.count <= 0 || params.samples.length === 0) return undefined;

  const candidates = params.samples.filter(sample => {
    const clean = sample.text.trim();
    if (!clean || clean.length < 2 || clean.length > 45) return false;
    if (MEDIA_ONLY_RE.test(clean) || CODE_OR_URL_RE.test(clean)) return false;
    return true;
  });

  if (candidates.length === 0) return undefined;

  // Score by closeness to current style cluster target length + mild jitter
  const scored = candidates.map(sample => {
    const dist = Math.abs(sample.text.trim().length - params.style.avgLen);
    return { sample, score: -dist + (params.rng() * 12 - 6) };
  });
  scored.sort((a, b) => b.score - a.score);

  const chosen = scored.slice(0, Math.min(params.count, scored.length)).map(entry => entry.sample);
  chosen.sort((a, b) => a.ts - b.ts);

  const lines = chosen.map(sample => {
    params.mapper?.registerSensitiveUserIds([sample.userId]);
    const ref = params.mapper ? params.mapper.toUserRef(sample.userId) : '群友';
    const rawName = params.resolveDisplayName?.(sample.userId) ?? sample.displayName;
    const safeName = rawName ? `${rawName}(${ref})` : ref;
    const safeText = params.mapper
      ? params.mapper.sanitizeText(sample.text.trim(), params.resolveDisplayName)
      : sample.text.trim().replace(/\b[1-9]\d{4,14}\b/gu, '群友');
    return `${safeName}: ${safeText}`;
  });

  return lines.join('\n');
}
