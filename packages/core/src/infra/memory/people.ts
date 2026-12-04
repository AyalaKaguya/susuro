import type {
  MemoryEntityRecord, MemoryEpisodeRecord, MemoryProfileDiffRecord, MemoryProfileSnapshotRecord,
  MemoryRawMessage, MemoryRelationRecord,
} from './types.js';

export type MemoryRecallFocus = 'all' | 'profile' | 'episodes' | 'graph';

export interface ArchiveSearchOptions {
  readonly userId?: string;
  readonly query?: string;
  readonly kind?: 'all' | 'text' | 'image' | 'file' | 'forward' | 'reply';
  readonly afterTs?: number;
  readonly beforeTs?: number;
  readonly beforeMessageId?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface ArchiveSearchResult {
  readonly total: number;
  readonly hasMore: boolean;
  readonly messages: readonly MemoryRawMessage[];
}

export interface PersonDossierOptions {
  readonly profileLimit?: number;
  readonly diffLimit?: number;
  readonly episodeLimit?: number;
  readonly relationLimit?: number;
  readonly afterTs?: number;
}

export interface PersonDossier {
  readonly profiles: readonly MemoryProfileSnapshotRecord[];
  readonly profileDiffs: readonly MemoryProfileDiffRecord[];
  readonly personEntities: readonly MemoryEntityRecord[];
  readonly neighborEntities: readonly MemoryEntityRecord[];
  readonly relations: readonly MemoryRelationRecord[];
  readonly episodes: readonly MemoryEpisodeRecord[];
}

export interface PersonIdentityHint {
  readonly userId: string;
  readonly names: readonly string[];
  readonly aliases: readonly string[];
  readonly archiveMessageCount: number;
  readonly lastMessageAt: number | null;
  readonly profileCount: number;
}

export interface CountRatio {
  readonly count: number;
  readonly ratio: number;
}

export interface PersonStats {
  readonly totalMessages: number;
  readonly firstMessageAt: number | null;
  readonly lastMessageAt: number | null;
  readonly activeDays: number;
  readonly avgMessagesPerDay: number;
  readonly avgChars: number;
  readonly formats: { readonly images: CountRatio; readonly replies: CountRatio; readonly forwards: CountRatio; readonly voice: CountRatio };
  readonly hourlyActivity: readonly number[];
  readonly lateNightRatio: number;
  readonly peakHour: number | null;
  readonly interactions: readonly { readonly targetUserId: string; readonly replyCount: number }[];
  readonly frequentPhrases: readonly { readonly phrase: string; readonly count: number }[];
}

const DAY_MS = 86_400_000;
const SHANGHAI_OFFSET_MS = 8 * 3_600_000;
export const IMAGE_MARKER = /\[图片(?:[:：][^\]]*)?\]/u;
const GENERIC_PREFIXES = new Set(['这个', '那个', '我们', '你们', '他们', '就是', '什么', '因为', '所以', '但是', '然后', '如果', '一个', '不是', '一下', '现在', '其实', '感觉']);

export function personWindowStart(windowDays?: number, now = Date.now()): number | undefined {
  return windowDays === undefined ? undefined : now - Math.max(1, Math.min(3650, Math.trunc(windowDays))) * DAY_MS;
}

function phrasesInMessage(text: string): Set<string> {
  const clean = text.replace(/\[[^\]]*\]|@[^\s，。！？、；]+/gu, ' ');
  const phrases = new Set<string>();
  for (const clause of clean.split(/[。！？!?；;，,、\r\n]+/u)) {
    const head = clause.trim().match(/^[\p{Script=Han}]{2,8}/u)?.[0];
    if (!head) continue;
    for (let length = 2; length <= head.length; length += 1) {
      const phrase = head.slice(0, length);
      if (!GENERIC_PREFIXES.has(phrase)) phrases.add(phrase);
    }
  }
  return phrases;
}

export function summarizePersonMessages(rows: readonly {
  readonly timestamp: number;
  readonly content: string;
  readonly replyTo: string | null;
  readonly replyUser: string | null;
  readonly audio: boolean;
}[], userId: string): PersonStats {
  const hours = Array<number>(24).fill(0);
  const days = new Set<number>();
  const interactions = new Map<string, number>();
  const phrases = new Map<string, number>();
  let first = Infinity;
  let last = -Infinity;
  let chars = 0;
  let images = 0;
  let replies = 0;
  let forwards = 0;
  let voice = 0;
  for (const row of rows) {
    const localTs = row.timestamp + SHANGHAI_OFFSET_MS;
    const hour = new Date(localTs).getUTCHours();
    hours[hour] = hours[hour]! + 1;
    days.add(Math.floor(localTs / DAY_MS));
    first = Math.min(first, row.timestamp);
    last = Math.max(last, row.timestamp);
    chars += [...row.content].length;
    if (IMAGE_MARKER.test(row.content)) images += 1;
    if (row.replyTo !== null) replies += 1;
    if (row.content.includes('[合并转发')) forwards += 1;
    if (row.audio || row.content.includes('[语音]')) voice += 1;
    if (row.replyUser && row.replyUser !== userId && row.replyUser !== 'unknown') {
      interactions.set(row.replyUser, (interactions.get(row.replyUser) ?? 0) + 1);
    }
    for (const phrase of phrasesInMessage(row.content)) phrases.set(phrase, (phrases.get(phrase) ?? 0) + 1);
  }
  const total = rows.length;
  const divide = (n: number, by: number) => by ? Math.round(n / by * 10000) / 10000 : 0;
  const countRatio = (count: number) => ({ count, ratio: divide(count, total) });
  const rankedPhrases = [...phrases].filter(([, count]) => count > 1)
    .sort(([a, ac], [b, bc]) => bc - ac || b.length - a.length || a.localeCompare(b, 'zh'));
  const frequentPhrases: Array<{ phrase: string; count: number }> = [];
  for (const [phrase, count] of rankedPhrases) {
    if (frequentPhrases.some(selected => selected.count === count && selected.phrase.startsWith(phrase))) continue;
    frequentPhrases.push({ phrase, count });
    if (frequentPhrases.length === 10) break;
  }
  return {
    totalMessages: total,
    firstMessageAt: total ? first : null,
    lastMessageAt: total ? last : null,
    activeDays: days.size,
    avgMessagesPerDay: divide(total, days.size),
    avgChars: divide(chars, total),
    formats: { images: countRatio(images), replies: countRatio(replies), forwards: countRatio(forwards), voice: countRatio(voice) },
    hourlyActivity: hours,
    lateNightRatio: divide(hours.slice(0, 5).reduce((sum, count) => sum + count, 0), total),
    peakHour: total ? hours.indexOf(Math.max(...hours)) : null,
    interactions: [...interactions].sort(([a, ac], [b, bc]) => bc - ac || a.localeCompare(b)).slice(0, 8)
      .map(([targetUserId, replyCount]) => ({ targetUserId, replyCount })),
    frequentPhrases,
  };
}
