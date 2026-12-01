'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { MemoryBatchSummary } from '@susuro/contracts';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronsUpDown,
  Clock,
  RotateCcw,
  X,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

const STATUS_META: Record<MemoryBatchSummary['status'], {
  readonly label: string;
  readonly variant: 'default' | 'secondary' | 'destructive' | 'outline';
}> = {
  completed: { label: '已完成', variant: 'outline' },
  running: { label: '梳理中', variant: 'default' },
  pending: { label: '待梳理', variant: 'secondary' },
  failed: { label: '失败', variant: 'destructive' },
};

function formatClockParts(ts: number): { readonly md: string; readonly hm: string } {
  const d = new Date(ts);
  const md = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return { md, hm };
}

function formatTimeRange(startTs: number, endTs: number): string {
  const start = formatClockParts(startTs);
  const end = formatClockParts(endTs);
  if (start.md === end.md && start.hm === end.hm) {
    return `${start.md} ${start.hm}`;
  }
  if (start.md === end.md) {
    return `${start.md} ${start.hm}–${end.hm}`;
  }
  return `${start.md} ${start.hm}–${end.md} ${end.hm}`;
}

export function MemoryBatchTimeline({
  batches,
  selectedBatchId,
  busy,
  modelReady,
  focusedMsgId,
  onSelectBatch,
  onRunSingleBatch,
  onClearFocusedMsg,
}: {
  readonly batches: readonly MemoryBatchSummary[];
  readonly selectedBatchId: string;
  readonly busy: boolean;
  readonly modelReady: boolean;
  readonly focusedMsgId: string | null;
  readonly onSelectBatch: (batchId: string) => void;
  readonly onRunSingleBatch: (batchId: string) => Promise<void>;
  readonly onClearFocusedMsg: () => void;
}) {
  const toolbarRef = useRef<HTMLDivElement>(null);
  const sliceRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const [hoveredBatchId, setHoveredBatchId] = useState<string | null>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [onlyFailed, setOnlyFailed] = useState(false);

  const selectedIndex = useMemo(
    () => (selectedBatchId ? batches.findIndex(b => b.batchId === selectedBatchId) : -1),
    [batches, selectedBatchId],
  );
  const selectedBatch = selectedIndex >= 0 ? batches[selectedIndex]! : null;

  const batchById = useMemo(
    () => new Map(batches.map(b => [b.batchId, b])),
    [batches],
  );
  const hoveredBatch = hoveredBatchId ? batchById.get(hoveredBatchId) ?? null : null;
  const activePreviewBatch = hoveredBatch ?? selectedBatch;

  const failedBatches = useMemo(
    () => batches.filter(b => b.status === 'failed'),
    [batches],
  );

  const maxMsgCount = useMemo(
    () => Math.max(1, ...batches.map(b => b.msgCount)),
    [batches],
  );

  const canPrev = batches.length > 0 && (selectedIndex === -1 || selectedIndex > 0);
  const canNext = batches.length > 0 && (selectedIndex === -1 || selectedIndex < batches.length - 1);

  const handleStepPrev = () => {
    if (!canPrev) return;
    if (selectedIndex === -1) {
      onSelectBatch(batches[batches.length - 1]!.batchId);
    } else {
      onSelectBatch(batches[selectedIndex - 1]!.batchId);
    }
  };

  const handleStepNext = () => {
    if (!canNext) return;
    if (selectedIndex === -1) {
      onSelectBatch(batches[0]!.batchId);
    } else {
      onSelectBatch(batches[selectedIndex + 1]!.batchId);
    }
  };

  const handleJumpFailed = () => {
    if (failedBatches.length === 0) return;
    const currentFailedIdx = failedBatches.findIndex(b => b.batchId === selectedBatchId);
    const nextFailed = failedBatches[(currentFailedIdx + 1) % failedBatches.length]!;
    onSelectBatch(nextFailed.batchId);
  };

  // Scroll selected slice into view smoothly on step/selection changes
  useEffect(() => {
    if (!selectedBatchId) return;
    sliceRefs.current.get(selectedBatchId)?.scrollIntoView({
      block: 'nearest',
      inline: 'nearest',
    });
  }, [selectedBatchId]);

  // Progressive roving-tabindex fallback when native CSS/HTML focusgroup is unavailable
  useEffect(() => {
    const bar = toolbarRef.current;
    if (!bar || typeof HTMLElement === 'undefined' || 'focusGroup' in HTMLElement.prototype) {
      return;
    }
    const getItems = () => [...bar.querySelectorAll<HTMLButtonElement>('button')];
    const syncInitialTabStop = () => {
      const items = getItems();
      if (items.length === 0) return;
      const activeEl = document.activeElement instanceof HTMLButtonElement && bar.contains(document.activeElement)
        ? document.activeElement
        : (selectedBatchId ? sliceRefs.current.get(selectedBatchId) : null)
          ?? items.find(b => b.getAttribute('aria-pressed') === 'true')
          ?? items[0]!;
      items.forEach(b => {
        b.tabIndex = b === activeEl ? 0 : -1;
      });
    };
    syncInitialTabStop();

    const onFocusIn = (e: FocusEvent) => {
      if (!(e.target instanceof HTMLButtonElement)) return;
      const items = getItems();
      if (!items.includes(e.target)) return;
      items.forEach(b => {
        b.tabIndex = b === e.target ? 0 : -1;
      });
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.target instanceof HTMLButtonElement)) return;
      const items = getItems();
      const idx = items.indexOf(e.target);
      if (idx === -1) return;

      const rtl = getComputedStyle(bar).direction === 'rtl';
      let nextIdx: number | null = null;
      if (e.key === 'ArrowRight') {
        nextIdx = (idx + (rtl ? -1 : 1) + items.length) % items.length;
      } else if (e.key === 'ArrowLeft') {
        nextIdx = (idx + (rtl ? 1 : -1) + items.length) % items.length;
      } else if (e.key === 'Home') {
        nextIdx = 0;
      } else if (e.key === 'End') {
        nextIdx = items.length - 1;
      }
      if (nextIdx === null) return;

      e.preventDefault();
      const targetBtn = items[nextIdx]!;
      items.forEach(b => {
        b.tabIndex = b === targetBtn ? 0 : -1;
      });
      targetBtn.focus();
    };

    bar.addEventListener('focusin', onFocusIn);
    bar.addEventListener('keydown', onKeyDown);
    return () => {
      bar.removeEventListener('focusin', onFocusIn);
      bar.removeEventListener('keydown', onKeyDown);
    };
  }, [batches.length, selectedBatchId, failedBatches.length, focusedMsgId, modelReady]);

  const filteredNewestFirst = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = [...batches].reverse();
    return list.filter(b => {
      if (onlyFailed && b.status !== 'failed') return false;
      if (!q) return true;
      const range = formatTimeRange(b.startTs, b.endTs).toLowerCase();
      return b.batchId.toLowerCase().includes(q) || range.includes(q);
    });
  }, [batches, query, onlyFailed]);

  const readoutText = activePreviewBatch
    ? `${formatTimeRange(activePreviewBatch.startTs, activePreviewBatch.endTs)} · ${activePreviewBatch.batchId} · ${activePreviewBatch.msgCount}条`
    : batches.length > 0
      ? `${formatTimeRange(batches[0]!.startTs, batches[batches.length - 1]!.endTs)} · ${batches.length} 片`
      : '无时间片';

  return (
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label="增量时间片筛选"
      {...({ focusgroup: 'toolbar wrap' } as Record<string, unknown>)}
      className="flex shrink-0 flex-wrap items-center gap-2 rounded-lg border bg-card/60 px-2.5 py-1.5 text-xs"
    >
      <div role="group" aria-label="时间片切换" className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          aria-pressed={selectedBatchId === ''}
          onClick={() => onSelectBatch('')}
          className="inline-flex min-h-7 min-w-6 items-center gap-1 rounded-md border border-border bg-background px-2 font-medium text-foreground/85 transition-colors hover:bg-muted aria-[pressed=true]:border-primary aria-[pressed=true]:bg-primary aria-[pressed=true]:text-primary-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring tabular-nums"
        >
          全部 ({batches.length})
        </button>

        <button
          type="button"
          aria-label="上一时间片"
          title="上一时间片"
          aria-disabled={!canPrev}
          onClick={handleStepPrev}
          className="inline-flex min-h-7 min-w-7 items-center justify-center rounded-md border border-border bg-background text-foreground/80 transition-colors hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <ChevronLeft className="size-3.5" aria-hidden="true" />
        </button>

        <button
          type="button"
          aria-label="下一时间片"
          title="下一时间片"
          aria-disabled={!canNext}
          onClick={handleStepNext}
          className="inline-flex min-h-7 min-w-7 items-center justify-center rounded-md border border-border bg-background text-foreground/80 transition-colors hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <ChevronRight className="size-3.5" aria-hidden="true" />
        </button>
      </div>

      <span
        role="separator"
        aria-orientation="vertical"
        className="h-4 w-px shrink-0 border-l border-border"
      />

      {batches.length === 0 ? (
        <div className="flex h-7 min-w-44 flex-1 items-center rounded-md border border-dashed px-2.5 text-muted-foreground">
          暂无时间片，梳理消息后自动生成
        </div>
      ) : (
        <div
          role="group"
          aria-label="时间片轨道"
          onMouseLeave={() => setHoveredBatchId(null)}
          className="flex h-7 min-w-44 flex-1 items-end gap-0 overflow-x-auto rounded-md border bg-muted/25 px-1.5 py-1 [scrollbar-width:none]"
        >
          {batches.map(b => {
            const isSelected = selectedBatchId === b.batchId;
            const range = formatTimeRange(b.startTs, b.endTs);
            const tip = `${range} · ${b.batchId} · ${b.msgCount}条`;
            const pct = Math.max(22, Math.round((b.msgCount / maxMsgCount) * 100));
            const barClass = isSelected
              ? 'bg-primary'
              : b.status === 'failed'
                ? 'bg-destructive'
                : b.status === 'running'
                  ? 'bg-amber-500 animate-pulse'
                  : b.status === 'pending'
                    ? 'bg-muted-foreground/40'
                    : 'bg-foreground/30 group-hover/slice:bg-foreground/75';

            return (
              <button
                key={b.batchId}
                ref={el => {
                  if (el) sliceRefs.current.set(b.batchId, el);
                  else sliceRefs.current.delete(b.batchId);
                }}
                type="button"
                aria-pressed={isSelected}
                aria-label={tip}
                title={tip}
                onMouseEnter={() => setHoveredBatchId(b.batchId)}
                onFocus={() => setHoveredBatchId(b.batchId)}
                onBlur={() => setHoveredBatchId(prev => (prev === b.batchId ? null : prev))}
                onClick={() => onSelectBatch(isSelected ? '' : b.batchId)}
                className={`group/slice relative flex h-full min-w-[8px] max-w-6 flex-1 items-end rounded-[2px] px-px transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring ${
                  isSelected ? 'bg-primary/15' : 'hover:bg-foreground/10'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`w-full rounded-[1.5px] transition-colors ${barClass}`}
                  style={{ height: `${pct}%` }}
                />
              </button>
            );
          })}
        </div>
      )}

      <span
        role="separator"
        aria-orientation="vertical"
        className="h-4 w-px shrink-0 border-l border-border"
      />

      <div role="group" aria-label="时间片详情与操作" className="flex shrink-0 items-center gap-1.5">
        {failedBatches.length > 0 ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={handleJumpFailed}
            className="h-7 border-destructive/40 px-2 text-destructive hover:bg-destructive/10 tabular-nums"
          >
            异常 {failedBatches.length}
          </Button>
        ) : null}

        <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
          <PopoverTrigger
            render={
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={batches.length === 0}
                className="h-7 w-[17rem] shrink-0 justify-between gap-1.5 px-2 font-mono text-[11px] tabular-nums"
              />
            }
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <Clock className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="truncate">{readoutText}</span>
            </span>
            <ChevronsUpDown className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
          </PopoverTrigger>
          <PopoverContent align="end" className="w-80 p-2 text-xs">
            <div className="space-y-2">
              <div className="flex items-center gap-1.5">
                <search className="min-w-0 flex-1">
                  <Input
                    type="search"
                    aria-label="搜索时间片或批次号"
                    value={query}
                    onChange={e => setQuery(e.target.value)}
                    placeholder="搜索时间或批次号…"
                    className="h-8 text-xs"
                  />
                </search>
                {failedBatches.length > 0 ? (
                  <Button
                    type="button"
                    size="xs"
                    variant={onlyFailed ? 'destructive' : 'outline'}
                    onClick={() => setOnlyFailed(v => !v)}
                    className="h-8 shrink-0"
                  >
                    仅异常
                  </Button>
                ) : null}
              </div>

              <div className="max-h-72 overflow-y-auto overscroll-contain memory-scroll">
                <ul className="divide-y divide-border">
                  {!query.trim() && !onlyFailed ? (
                    <li>
                      <button
                        type="button"
                        onClick={() => {
                          onSelectBatch('');
                          setPopoverOpen(false);
                        }}
                        className={`flex w-full items-center justify-between gap-2 px-2 py-2 text-left transition-colors hover:bg-muted/50 ${
                          selectedBatchId === '' ? 'bg-primary/10 font-medium text-foreground' : ''
                        }`}
                      >
                        <span>全部时间片（共 {batches.length} 个）</span>
                        {selectedBatchId === '' ? <Check className="size-3.5 text-primary" aria-hidden="true" /> : null}
                      </button>
                    </li>
                  ) : null}

                  {filteredNewestFirst.length === 0 ? (
                    <li className="px-2 py-6 text-center text-muted-foreground">暂无匹配时间片</li>
                  ) : filteredNewestFirst.map(b => {
                    const selected = b.batchId === selectedBatchId;
                    const meta = STATUS_META[b.status];
                    return (
                      <li key={b.batchId}>
                        <button
                          type="button"
                          onClick={() => {
                            onSelectBatch(b.batchId);
                            setPopoverOpen(false);
                          }}
                          className={`flex w-full items-center justify-between gap-2 px-2 py-2 text-left transition-colors hover:bg-muted/50 ${
                            selected ? 'bg-primary/10' : ''
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="truncate font-mono text-[11px] font-medium text-foreground tabular-nums">
                              {formatTimeRange(b.startTs, b.endTs)}
                            </div>
                            <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground tabular-nums">
                              <span className="font-mono">{b.batchId}</span>
                              <span>·</span>
                              <span>{b.msgCount} 条消息</span>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <Badge variant={meta.variant} className="text-[10px]">
                              {meta.label}
                            </Badge>
                            {selected ? <Check className="size-3.5 text-primary" aria-hidden="true" /> : null}
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            </div>
          </PopoverContent>
        </Popover>

        {modelReady ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            aria-label={selectedBatch ? `重跑 ${selectedBatch.batchId}` : '重跑选中时间片'}
            title={selectedBatch ? `重跑 ${selectedBatch.batchId}` : '选中单个时间片后可重跑'}
            aria-disabled={!selectedBatch || busy}
            onClick={() => {
              if (selectedBatch && !busy) void onRunSingleBatch(selectedBatch.batchId);
            }}
            className="h-7 w-14 shrink-0 justify-center gap-1 px-2 aria-disabled:cursor-not-allowed aria-disabled:opacity-45"
          >
            <RotateCcw className="size-3" aria-hidden="true" />
            重跑
          </Button>
        ) : null}

        {focusedMsgId ? (
          <Button
            type="button"
            size="xs"
            variant="secondary"
            onClick={onClearFocusedMsg}
            className="h-7 gap-1 px-2 text-primary"
          >
            过滤 {focusedMsgId}
            <X className="size-3" aria-hidden="true" />
          </Button>
        ) : null}
      </div>
    </div>
  );
}
