import type { TokenUsageRange, TokenUsageSource } from '@susuro/contracts';

export interface ThemeColorPair {
  readonly light: string;
  readonly dark: string;
}

export const MODEL_SERIES_COLORS: readonly ThemeColorPair[] = [
  { light: 'oklch(0.55 0.19 255)', dark: 'oklch(0.68 0.18 250)' }, // blue (e.g. primary ACP)
  { light: 'oklch(0.58 0.16 165)', dark: 'oklch(0.70 0.15 165)' }, // emerald (e.g. memory LLM)
  { light: 'oklch(0.64 0.18 55)', dark: 'oklch(0.75 0.16 65)' },   // amber
  { light: 'oklch(0.56 0.20 305)', dark: 'oklch(0.70 0.18 300)' }, // violet
  { light: 'oklch(0.60 0.18 20)', dark: 'oklch(0.72 0.17 25)' },   // coral
];

export const OTHER_MODEL_COLOR: ThemeColorPair = {
  light: 'oklch(0.56 0.03 250)',
  dark: 'oklch(0.64 0.03 250)',
};

export const SOURCE_META: Record<TokenUsageSource, { readonly label: string; readonly badgeClass: string }> = {
  acp: { label: '对话 ACP', badgeClass: 'border-blue-500/30 bg-blue-500/10 text-blue-600 dark:text-blue-400' },
  memory: { label: '记忆梳理', badgeClass: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400' },
  embedding: { label: '向量编码', badgeClass: 'border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400' },
  vision: { label: '图片识别', badgeClass: 'border-violet-500/30 bg-violet-500/10 text-violet-600 dark:text-violet-400' },
};

export const RANGE_LABELS: Record<TokenUsageRange, string> = {
  '24h': '近 24 小时',
  '7d': '近 7 天',
  '30d': '近 30 天',
  all: '全部累计',
};

const COMPACT_FORMATTER = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumFractionDigits: 2,
});

const FULL_FORMATTER = new Intl.NumberFormat('zh-CN');

const PERCENT_FORMATTER = new Intl.NumberFormat('zh-CN', {
  style: 'percent',
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});

const DATETIME_FORMATTER = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function formatTokenCompact(value: number): string {
  if (!Number.isFinite(value) || value === 0) return '0';
  if (Math.abs(value) < 1_000) return FULL_FORMATTER.format(Math.round(value));
  return COMPACT_FORMATTER.format(value);
}

export function formatTokenFull(value: number): string {
  if (!Number.isFinite(value)) return '0';
  return FULL_FORMATTER.format(Math.round(value));
}

export function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return '0.0%';
  return PERCENT_FORMATTER.format(Math.min(1, ratio));
}

export function formatTimestampShort(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '-';
  return DATETIME_FORMATTER.format(ts);
}

export function modelSeriesKey(index: number): string {
  return `m${index}`;
}
