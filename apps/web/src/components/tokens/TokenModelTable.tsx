'use client';

import * as React from 'react';
import type { TokenUsageModelRow } from '@susuro/contracts';
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  formatPercent,
  formatTimestampShort,
  formatTokenCompact,
  formatTokenFull,
  SOURCE_META,
} from '@/components/tokens/token-format';

type SortKey =
  | 'model'
  | 'totalTokens'
  | 'inputTokens'
  | 'outputTokens'
  | 'requests'
  | 'avgTokensPerRequest'
  | 'share'
  | 'lastUsedAt';

type SortDirection = 'ascending' | 'descending';

const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

const SORT_LABELS: Record<SortKey, string> = {
  model: '模型',
  totalTokens: '总 Token',
  inputTokens: '输入 Token',
  outputTokens: '输出 Token',
  requests: '调用次数',
  avgTokensPerRequest: '单次均值',
  share: '占比',
  lastUsedAt: '最近使用',
};

function SortIcon({
  active,
  direction,
}: {
  readonly active: boolean;
  readonly direction: SortDirection;
}) {
  if (!active) {
    return <ArrowUpDown className="size-3.5 text-muted-foreground/60" aria-hidden="true" />;
  }
  return direction === 'ascending'
    ? <ArrowUp className="size-3.5 text-foreground" aria-hidden="true" />
    : <ArrowDown className="size-3.5 text-foreground" aria-hidden="true" />;
}

export function TokenModelTable({
  models,
  selectedModel,
  onSelectModel,
}: {
  readonly models: readonly TokenUsageModelRow[];
  readonly selectedModel: string;
  readonly onSelectModel: (model: string) => void;
}) {
  const captionId = React.useId();
  const [sortKey, setSortKey] = React.useState<SortKey>('totalTokens');
  const [sortDir, setSortDir] = React.useState<SortDirection>('descending');
  const [statusMsg, setStatusMsg] = React.useState('');

  const handleSort = (nextKey: SortKey) => {
    let nextDir: SortDirection;
    if (sortKey === nextKey) {
      nextDir = sortDir === 'ascending' ? 'descending' : 'ascending';
    } else {
      nextDir = nextKey === 'model' ? 'ascending' : 'descending';
    }
    setSortKey(nextKey);
    setSortDir(nextDir);
    setStatusMsg(
      `已按${SORT_LABELS[nextKey]}${nextDir === 'ascending' ? '升序' : '降序'}排列，共 ${models.length} 个模型`,
    );
  };

  const sortedRows = React.useMemo(() => {
    const factor = sortDir === 'ascending' ? 1 : -1;
    return [...models].sort((a, b) => {
      if (sortKey === 'model') {
        return factor * COLLATOR.compare(a.model, b.model);
      }
      return factor * (a[sortKey] - b[sortKey]);
    });
  }, [models, sortKey, sortDir]);

  const renderSortHead = (key: SortKey, alignRight = true) => {
    const isSorted = sortKey === key;
    return (
      <TableHead
        key={key}
        scope="col"
        aria-sort={isSorted ? sortDir : undefined}
        className="p-0!"
      >
        <button
          type="button"
          aria-description="Sortable"
          onClick={() => handleSort(key)}
          className={`flex h-10 w-full min-h-6 items-center gap-1.5 px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted/70 focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2 ${
            alignRight ? 'justify-end' : 'justify-start'
          }`}
        >
          <span>{SORT_LABELS[key]}</span>
          <SortIcon active={isSorted} direction={sortDir} />
        </button>
      </TableHead>
    );
  };

  return (
    <Card className="flex flex-col">
      <CardHeader className="flex flex-wrap items-center justify-between gap-2 pb-3">
        <div>
          <CardTitle>分模型明细</CardTitle>
          <p className="mt-0.5 text-xs text-muted-foreground">
            点击表头可排序；点击模型名称可快速筛选该模型时段趋势
          </p>
        </div>
        {selectedModel !== 'all' ? (
          <button
            type="button"
            onClick={() => onSelectModel('all')}
            className="rounded-md border border-border bg-muted/50 px-2.5 py-1 text-xs text-foreground transition-colors hover:bg-muted"
          >
            清除筛选: {selectedModel}
          </button>
        ) : null}
      </CardHeader>

      <CardContent className="pt-0">
        <div role="status" className="sr-only">
          {statusMsg}
        </div>
        <div
          tabIndex={0}
          role="region"
          aria-labelledby={captionId}
          className="table-wrapper rounded-lg border border-border bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <table data-slot="table" className="w-full min-w-[780px] caption-bottom text-sm">
            <TableCaption id={captionId} className="sr-only">
              分模型 Token 用量统计表
            </TableCaption>
            <TableHeader>
              <TableRow>
                {renderSortHead('model', false)}
                <TableHead scope="col" className="px-3 text-xs font-medium text-foreground">
                  来源
                </TableHead>
                {renderSortHead('requests')}
                {renderSortHead('inputTokens')}
                {renderSortHead('outputTokens')}
                {renderSortHead('totalTokens')}
                {renderSortHead('avgTokensPerRequest')}
                {renderSortHead('share')}
                {renderSortHead('lastUsedAt')}
              </TableRow>
            </TableHeader>
            <TableBody>
              {sortedRows.length === 0 ? (
                <TableRow>
                  <TableCell
                    colSpan={9}
                    className="px-3 py-8 text-center text-muted-foreground"
                  >
                    当前筛选条件下暂无模型用量数据
                  </TableCell>
                </TableRow>
              ) : (
                sortedRows.map(row => {
                  const isFiltered = selectedModel === row.model;
                  return (
                    <TableRow
                      key={row.model}
                      className={isFiltered ? 'bg-primary/5' : undefined}
                    >
                      <th
                        scope="row"
                        className="border-b border-border px-3 py-2.5 align-middle text-sm font-medium whitespace-nowrap text-foreground"
                      >
                        <button
                          type="button"
                          onClick={() => onSelectModel(isFiltered ? 'all' : row.model)}
                          title={isFiltered ? '取消按此模型筛选' : `仅看 ${row.model}`}
                          className="inline-flex max-w-[220px] items-center gap-1.5 truncate text-left font-mono text-xs font-semibold hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                        >
                          <span className="truncate">{row.model}</span>
                        </button>
                      </th>

                      <TableCell data-label="来源" className="border-b border-border px-3 py-2.5">
                        <div className="flex flex-wrap items-center gap-1">
                          {row.sources.map(src => {
                            const meta = SOURCE_META[src];
                            return (
                              <Badge
                                key={src}
                                variant="outline"
                                className={`h-5 px-1.5 text-[11px] font-normal ${meta.badgeClass}`}
                              >
                                {meta.label}
                              </Badge>
                            );
                          })}
                        </div>
                      </TableCell>

                      <TableCell
                        data-label="调用次数"
                        className="border-b border-border px-3 py-2.5 text-right font-mono text-xs tabular-nums"
                      >
                        {formatTokenFull(row.requests)}
                      </TableCell>

                      <TableCell
                        data-label="输入 Token"
                        className="border-b border-border px-3 py-2.5 text-right font-mono text-xs tabular-nums"
                        title={`总输入 ${formatTokenFull(row.inputTokens)}，缓存命中 ${formatTokenFull(row.cachedInputTokens)} (${formatPercent(row.cacheHitRate)})`}
                      >
                        <div>{formatTokenCompact(row.inputTokens)}</div>
                        {row.cachedInputTokens > 0 ? (
                          <div className="text-[11px] text-muted-foreground">
                            缓存 {formatPercent(row.cacheHitRate)}
                          </div>
                        ) : null}
                      </TableCell>

                      <TableCell
                        data-label="输出 Token"
                        className="border-b border-border px-3 py-2.5 text-right font-mono text-xs tabular-nums"
                        title={`总输出 ${formatTokenFull(row.outputTokens)}，推理 ${formatTokenFull(row.reasoningTokens)}`}
                      >
                        <div>{formatTokenCompact(row.outputTokens)}</div>
                        {row.reasoningTokens > 0 ? (
                          <div className="text-[11px] text-muted-foreground">
                            推理 {formatTokenCompact(row.reasoningTokens)}
                          </div>
                        ) : null}
                      </TableCell>

                      <TableCell
                        data-label="总 Token"
                        className="border-b border-border px-3 py-2.5 text-right font-mono text-xs font-semibold tabular-nums"
                        title={`${formatTokenFull(row.totalTokens)} tokens`}
                      >
                        {formatTokenFull(row.totalTokens)}
                      </TableCell>

                      <TableCell
                        data-label="单次均值"
                        className="border-b border-border px-3 py-2.5 text-right font-mono text-xs tabular-nums text-muted-foreground"
                        title={`平均每次调用 ${formatTokenFull(row.avgTokensPerRequest)} tokens`}
                      >
                        {formatTokenCompact(row.avgTokensPerRequest)}
                      </TableCell>

                      <TableCell
                        data-label="占比"
                        className="border-b border-border px-3 py-2.5 text-right"
                      >
                        <div className="flex items-center justify-end gap-2">
                          <div className="hidden h-1.5 w-16 overflow-hidden rounded-full bg-muted sm:block">
                            <div
                              className="h-full rounded-full bg-primary"
                              style={{ width: `${Math.max(2, Math.min(100, row.share * 100))}%` }}
                            />
                          </div>
                          <span className="font-mono text-xs tabular-nums">
                            {formatPercent(row.share)}
                          </span>
                        </div>
                      </TableCell>

                      <TableCell
                        data-label="最近使用"
                        className="border-b border-border px-3 py-2.5 text-right font-mono text-xs tabular-nums text-muted-foreground"
                      >
                        {formatTimestampShort(row.lastUsedAt)}
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </table>
        </div>
      </CardContent>
    </Card>
  );
}
