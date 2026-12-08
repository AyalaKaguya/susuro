'use client';

import { useEffect, useState } from 'react';
import type {
  MemoryTraceDetail,
  MemoryTraceSummary,
  MemoryTracesResponse,
} from '@susuro/contracts';
import { Check, Copy, Eye, RotateCcw } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { apiFetch } from '@/lib/api';

export function MemoryTracePanel({
  scopeId,
  selectedBatchId,
  refreshVersion,
  busy = false,
  modelReady = false,
  onRunSingleBatch,
}: {
  readonly scopeId: string;
  readonly selectedBatchId: string;
  readonly refreshVersion: number;
  readonly busy?: boolean;
  readonly modelReady?: boolean;
  readonly onRunSingleBatch?: (batchId: string) => Promise<void>;
}) {
  const [traces, setTraces] = useState<readonly MemoryTraceSummary[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null);
  const [traceDetail, setTraceDetail] = useState<MemoryTraceDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      if (!scopeId) return;
      setError(null);
      try {
        const params = new URLSearchParams({ limit: '80', offset: '0' });
        if (selectedBatchId) params.set('batchId', selectedBatchId);
        const traceRes = await apiFetch<MemoryTracesResponse>(
          `/api/memory/scopes/${encodeURIComponent(scopeId)}/traces?${params.toString()}`,
          { signal: controller.signal },
        );
        if (!controller.signal.aborted) {
          setTraces(traceRes.traces);
          setHasMore(Boolean(traceRes.hasMore));
        }
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '无法加载模型梳理 Trace');
      }
    };
    void load();
    const activeBatchId = selectedSummary?.batchId ?? traceDetail?.batchId ?? null;
  const activeParseStatus = selectedSummary?.parseStatus ?? traceDetail?.parseStatus ?? '—';

  return () => controller.abort();
  }, [scopeId, selectedBatchId, refreshVersion]);

  const loadMoreTraces = async () => {
    if (!scopeId || !hasMore || loadingMore) return;
    setLoadingMore(true);
    try {
      const params = new URLSearchParams({ limit: '80', offset: String(traces.length) });
      if (selectedBatchId) params.set('batchId', selectedBatchId);
      const next = await apiFetch<MemoryTracesResponse>(
        `/api/memory/scopes/${encodeURIComponent(scopeId)}/traces?${params.toString()}`,
      );
      setTraces(prev => {
        const seen = new Set(prev.map(t => t.traceId));
        return [...prev, ...next.traces.filter(t => !seen.has(t.traceId))];
      });
      setHasMore(Boolean(next.hasMore));
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法加载更多 Trace');
    } finally {
      setLoadingMore(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    const loadDetail = async () => {
      if (!scopeId || !selectedTraceId) {
        setTraceDetail(null);
        return;
      }
      setLoadingDetail(true);
      try {
        const detail = await apiFetch<MemoryTraceDetail>(
          `/api/memory/scopes/${encodeURIComponent(scopeId)}/traces/${encodeURIComponent(selectedTraceId)}`,
        );
        if (!cancelled) setTraceDetail(detail);
      } catch {
        if (!cancelled) setTraceDetail(null);
      } finally {
        if (!cancelled) setLoadingDetail(false);
      }
    };
    void loadDetail();
    const activeBatchId = selectedSummary?.batchId ?? traceDetail?.batchId ?? null;
  const activeParseStatus = selectedSummary?.parseStatus ?? traceDetail?.parseStatus ?? '—';

  return () => {
      cancelled = true;
    };
  }, [scopeId, selectedTraceId, refreshVersion]);

  const copyText = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(label);
      setTimeout(() => setCopiedField(null), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  const selectedSummary = selectedTraceId
    ? traces.find(t => t.traceId === selectedTraceId) ?? null
    : null;

  const activeBatchId = selectedSummary?.batchId ?? traceDetail?.batchId ?? null;
  const activeParseStatus = selectedSummary?.parseStatus ?? traceDetail?.parseStatus ?? '—';

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {error ? <Alert variant="destructive" className="shrink-0"><AlertDescription>{error}</AlertDescription></Alert> : null}

      <div
        tabIndex={0}
        role="region"
        aria-label="模型梳理 Trace 列表"
        className="table-wrapper is-fill rounded-lg border border-border bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {traces.length === 0 ? (
          <div className="flex h-full min-h-48 items-center justify-center p-6 text-center text-xs text-muted-foreground">
            暂无模型梳理 Trace 记录。
          </div>
        ) : (
          <table className="w-full text-left text-xs">
            <thead className="text-muted-foreground">
              <tr>
                <th scope="col" className="border-b border-border px-3 py-2 font-medium">批次</th>
                <th scope="col" className="border-b border-border px-3 py-2 font-medium">阶段</th>
                <th scope="col" className="border-b border-border px-3 py-2 font-medium">模型</th>
                <th scope="col" className="border-b border-border px-3 py-2 font-medium">解析状态</th>
                <th scope="col" className="border-b border-border px-3 py-2 text-right font-medium">耗时</th>
                <th scope="col" className="border-b border-border px-3 py-2 text-right font-medium">Token</th>
                <th scope="col" className="border-b border-border px-3 py-2 text-right font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              {traces.map(tr => {
                const active = selectedTraceId === tr.traceId;
                const activeBatchId = selectedSummary?.batchId ?? traceDetail?.batchId ?? null;
  const activeParseStatus = selectedSummary?.parseStatus ?? traceDetail?.parseStatus ?? '—';

  return (
                  <tr
                    key={tr.traceId}
                    onClick={() => setSelectedTraceId(tr.traceId)}
                    className={`group/row cursor-pointer transition-colors ${
                      active ? 'bg-primary/10' : 'hover:bg-muted/30'
                    }`}
                  >
                    <th
                      scope="row"
                      className={`border-b border-border px-3 py-2.5 font-mono font-medium whitespace-nowrap ${
                        active ? '!bg-accent' : 'group-hover/row:!bg-muted/40'
                      }`}
                    >
                      {tr.batchId}
                    </th>
                    <td data-label="阶段" className="border-b border-border px-3 py-2.5 whitespace-nowrap">
                      <Badge variant="secondary" className="text-[10px]">{tr.stage}</Badge>
                    </td>
                    <td data-label="模型" className="max-w-52 truncate border-b border-border px-3 py-2.5 font-mono">{tr.model}</td>
                    <td data-label="解析状态" className="border-b border-border px-3 py-2.5 whitespace-nowrap">
                      <Badge
                        variant={tr.parseStatus === 'failed' ? 'destructive' : tr.parseStatus === 'repaired' ? 'default' : 'outline'}
                        className="text-[10px]"
                      >
                        {tr.parseStatus}{tr.retryCount > 0 ? ` · 重试${tr.retryCount}` : ''}
                      </Badge>
                    </td>
                    <td data-label="耗时" className="border-b border-border px-3 py-2.5 text-right font-mono text-muted-foreground tabular-nums whitespace-nowrap">
                      {tr.durationMs}ms
                    </td>
                    <td data-label="Token" className="border-b border-border px-3 py-2.5 text-right font-mono text-muted-foreground tabular-nums whitespace-nowrap">
                      {tr.totalTokens !== null ? (
                        <div className="inline-flex flex-col items-end">
                          <span>{tr.totalTokens}</span>
                          {tr.cachedPromptTokens != null && tr.cachedPromptTokens > 0 ? (
                            <span className="text-[10px] text-emerald-600 dark:text-emerald-400">
                              缓存 {tr.cachedPromptTokens}
                              {tr.promptTokens && tr.promptTokens > 0
                                ? ` (${Math.min(100, Math.round((tr.cachedPromptTokens / tr.promptTokens) * 100))}%)`
                                : ''}
                            </span>
                          ) : null}
                        </div>
                      ) : '—'}
                    </td>
                    <td data-label="操作" className="border-b border-border px-3 py-2.5 text-right whitespace-nowrap">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={e => {
                          e.stopPropagation();
                          setSelectedTraceId(tr.traceId);
                        }}
                      >
                        <Eye className="size-3.5" aria-hidden="true" /> 查看
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {hasMore ? (
          <div className="border-t border-border p-3 text-center">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={loadingMore}
              onClick={() => void loadMoreTraces()}
            >
              {loadingMore ? '加载中…' : '加载更多 Trace'}
            </Button>
          </div>
        ) : null}
      </div>

      {/* On-demand Trace Detail Sheet with native <details> sections (no nested Tabs) */}
      <Sheet
        open={Boolean(selectedTraceId)}
        onOpenChange={open => {
          if (!open) setSelectedTraceId(null);
        }}
      >
        <SheetContent side="right" className="flex min-w-0 flex-col gap-0 p-0 sm:max-w-2xl">
          <SheetHeader className="min-w-0 border-b pr-12">
            <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 flex-1 space-y-1">
                <SheetTitle className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
                  <span className="shrink-0 font-mono">{activeBatchId}</span>
                  <Badge variant="secondary" className="shrink-0 text-[10px]">
                    {selectedSummary?.stage ?? traceDetail?.stage}
                  </Badge>
                  <span className="min-w-0 font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {selectedSummary?.model ?? traceDetail?.model}
                  </span>
                </SheetTitle>
                <SheetDescription className="min-w-0 text-xs tabular-nums [overflow-wrap:anywhere]">
                  状态 {activeParseStatus}
                  {' · '}耗时 {selectedSummary?.durationMs ?? traceDetail?.durationMs ?? 0}ms
                  {(selectedSummary?.totalTokens ?? traceDetail?.totalTokens) !== null
                    ? ` · ${selectedSummary?.totalTokens ?? traceDetail?.totalTokens} tokens`
                    : ''}
                  {(selectedSummary?.cachedPromptTokens ?? traceDetail?.cachedPromptTokens) != null
                  && (selectedSummary?.cachedPromptTokens ?? traceDetail?.cachedPromptTokens ?? 0) > 0
                    ? `（命中缓存 ${selectedSummary?.cachedPromptTokens ?? traceDetail?.cachedPromptTokens}）`
                    : ''}
                </SheetDescription>
              </div>
              {onRunSingleBatch && activeBatchId ? (
                <Button
                  type="button"
                  size="xs"
                  variant={activeParseStatus === 'failed' ? 'destructive' : 'outline'}
                  disabled={busy || !modelReady}
                  title={modelReady ? `重跑 ${activeBatchId}` : '请先在模型页面配置可用模型'}
                  onClick={() => void onRunSingleBatch(activeBatchId)}
                  className="shrink-0 gap-1"
                >
                  <RotateCcw className="size-3" aria-hidden="true" />
                  重跑该批次
                </Button>
              ) : null}
            </div>
          </SheetHeader>

          <div className="min-h-0 min-w-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-4 text-xs [scrollbar-gutter:stable] memory-scroll">
            {loadingDetail && !traceDetail ? (
              <p className="text-muted-foreground">正在加载 Trace 详情…</p>
            ) : traceDetail ? (
              <>
                <details open className="min-w-0 rounded-lg border">
                  <summary className="cursor-pointer select-none px-3 py-2 font-medium hover:bg-muted/30">
                    Raw Response
                  </summary>
                  <div className="min-w-0 space-y-2 border-t p-3">
                    <div className="flex justify-end">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => void copyText('raw', traceDetail.rawResponse)}
                      >
                        {copiedField === 'raw' ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                        复制
                      </Button>
                    </div>
                    <pre className="max-h-72 min-w-0 max-w-full overflow-auto rounded bg-muted/25 p-2.5 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere] memory-scroll">
                      {traceDetail.rawResponse || '（空输出）'}
                    </pre>
                  </div>
                </details>

                <details className="min-w-0 rounded-lg border">
                  <summary className="cursor-pointer select-none px-3 py-2 font-medium hover:bg-muted/30">
                    User Prompt
                  </summary>
                  <div className="min-w-0 space-y-2 border-t p-3">
                    <div className="flex justify-end">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => void copyText('user', traceDetail.userPrompt)}
                      >
                        {copiedField === 'user' ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                        复制
                      </Button>
                    </div>
                    <pre className="max-h-72 min-w-0 max-w-full overflow-auto rounded bg-muted/25 p-2.5 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere] memory-scroll">
                      {traceDetail.userPrompt}
                    </pre>
                  </div>
                </details>

                <details className="min-w-0 rounded-lg border">
                  <summary className="cursor-pointer select-none px-3 py-2 font-medium hover:bg-muted/30">
                    System Prompt
                  </summary>
                  <div className="min-w-0 border-t p-3">
                    <pre className="max-h-72 min-w-0 max-w-full overflow-auto rounded bg-muted/25 p-2.5 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere] memory-scroll">
                      {traceDetail.systemPrompt}
                    </pre>
                  </div>
                </details>

                <details open={traceDetail.retries.length > 0} className="min-w-0 rounded-lg border">
                  <summary className="cursor-pointer select-none px-3 py-2 font-medium hover:bg-muted/30">
                    重试记录（{traceDetail.retries.length}）
                  </summary>
                  <div className="min-w-0 border-t p-3">
                    {traceDetail.retries.length === 0 ? (
                      <p className="text-muted-foreground">一次通过 JSON 与证据校验，无重试。</p>
                    ) : (
                      <div className="min-w-0 space-y-2.5">
                        {traceDetail.retries.map(r => (
                          <div key={r.attempt} className="min-w-0 space-y-1.5 rounded-md border bg-muted/15 p-2.5">
                            <div className="flex min-w-0 items-center justify-between gap-2">
                              <span className="font-medium text-destructive">
                                第 {r.attempt} 次失败
                              </span>
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                onClick={() => void copyText(`retry-${r.attempt}`, r.error)}
                              >
                                {copiedField === `retry-${r.attempt}` ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                                复制
                              </Button>
                            </div>
                            <p className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-[11px] leading-relaxed text-destructive/95">
                              {r.error}
                            </p>
                            <pre className="max-h-40 min-w-0 max-w-full overflow-auto rounded bg-muted/30 p-2 font-mono text-[11px] whitespace-pre-wrap [overflow-wrap:anywhere] memory-scroll">
                              {r.rawResponse || '（空响应）'}
                            </pre>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </details>
              </>
            ) : (
              <p className="text-muted-foreground">无法读取该 Trace 详情。</p>
            )}
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}
