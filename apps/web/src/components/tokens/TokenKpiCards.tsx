'use client';

import type { TokenUsageRange, TokenUsageSummary } from '@susuro/contracts';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import {
  formatPercent,
  formatTokenCompact,
  formatTokenFull,
  RANGE_LABELS,
} from '@/components/tokens/token-format';

export function TokenKpiCards({
  summary,
  range,
}: {
  readonly summary: TokenUsageSummary;
  readonly range: TokenUsageRange;
}) {
  const freshInput = Math.max(0, summary.inputTokens - summary.cachedInputTokens);
  const outputShare = summary.totalTokens > 0 ? summary.outputTokens / summary.totalTokens : 0;

  return (
    <section aria-label="Token 用量概览" className="kpi-grid">
      <article className="kpi-card">
        <header className="kpi-card-header">
          <h2 className="m-0 text-xs font-medium text-muted-foreground">总 Token 消耗</h2>
          <Badge variant="outline">{RANGE_LABELS[range]}</Badge>
        </header>
        <div className="kpi-card-metric">
          <span
            className="kpi-metric-value"
            title={`${formatTokenFull(summary.totalTokens)} tokens`}
          >
            <span>{formatTokenCompact(summary.totalTokens)}</span>
          </span>
        </div>
        <footer className="kpi-card-footer">
          <span className="tabular-nums">输入 {formatTokenCompact(summary.inputTokens)}</span>
          <span className="tabular-nums">输出 {formatTokenCompact(summary.outputTokens)}</span>
        </footer>
      </article>

      <article className="kpi-card">
        <header className="kpi-card-header">
          <h2 className="m-0 text-xs font-medium text-muted-foreground">输入与缓存</h2>
          <Badge className={summary.cacheHitRate > 0 ? 'status-badge-ok' : 'status-badge-warn'}>
            命中 {formatPercent(summary.cacheHitRate)}
          </Badge>
        </header>
        <div className="kpi-card-metric">
          <span
            className="kpi-metric-value"
            title={`总输入 ${formatTokenFull(summary.inputTokens)} / 缓存命中 ${formatTokenFull(summary.cachedInputTokens)}`}
          >
            <span>{formatTokenCompact(summary.inputTokens)}</span>
          </span>
        </div>
        <footer className="kpi-card-footer">
          <span className="tabular-nums">缓存 {formatTokenCompact(summary.cachedInputTokens)}</span>
          <span className="tabular-nums">新增 {formatTokenCompact(freshInput)}</span>
        </footer>
      </article>

      <article className="kpi-card">
        <header className="kpi-card-header">
          <h2 className="m-0 text-xs font-medium text-muted-foreground">输出与推理</h2>
          <Badge variant="secondary">占比 {formatPercent(outputShare)}</Badge>
        </header>
        <div className="kpi-card-metric">
          <span
            className="kpi-metric-value"
            title={`总输出 ${formatTokenFull(summary.outputTokens)} / 推理 ${formatTokenFull(summary.reasoningTokens)}`}
          >
            <span>{formatTokenCompact(summary.outputTokens)}</span>
          </span>
        </div>
        <footer className="kpi-card-footer">
          <span className="tabular-nums">推理 {formatTokenCompact(summary.reasoningTokens)}</span>
          <span className="tabular-nums">
            常规 {formatTokenCompact(Math.max(0, summary.outputTokens - summary.reasoningTokens))}
          </span>
        </footer>
      </article>

      <article className="kpi-card">
        <header className="kpi-card-header">
          <h2 className="m-0 text-xs font-medium text-muted-foreground">模型调用次数</h2>
          <Badge variant="outline">{summary.activeModels} 个模型</Badge>
        </header>
        <div className="kpi-card-metric">
          <span
            className="kpi-metric-value"
            title={`${formatTokenFull(summary.requests)} 次推理/嵌入调用`}
          >
            <span>{formatTokenFull(summary.requests)}</span>
          </span>
        </div>
        <footer className="kpi-card-footer">
          <span className="truncate" title={summary.topModel ?? undefined}>
            主力 {summary.topModel ?? '暂无'}
          </span>
        </footer>
      </article>
    </section>
  );
}

export function TokenKpiCardsSkeleton() {
  return (
    <section aria-label="Token 用量概览" className="kpi-grid">
      {[0, 1, 2, 3].map(idx => (
        <article key={idx} className="kpi-card">
          <header className="kpi-card-header">
            <Skeleton className="h-4 w-20" />
            <Skeleton className="h-5 w-16 rounded-full" />
          </header>
          <div className="kpi-card-metric">
            <Skeleton className="h-7 w-28" />
          </div>
          <footer className="kpi-card-footer">
            <Skeleton className="h-3.5 w-20" />
            <Skeleton className="h-3.5 w-16" />
          </footer>
        </article>
      ))}
    </section>
  );
}
