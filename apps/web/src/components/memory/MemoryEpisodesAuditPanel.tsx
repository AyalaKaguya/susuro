'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type {
  MemoryBatchSummary,
  MemoryDiscardedRecord,
  MemoryEpisodeRecord,
  MemoryEpisodesResponse,
  MemoryScopeMessagesResponse,
} from '@susuro/contracts';
import { Filter, MessageSquareQuote } from 'lucide-react';
import { MemoryBatchTimeline } from '@/components/memory/MemoryBatchTimeline';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { apiFetch } from '@/lib/api';

function formatClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function measureVirtualRow(element: Element, entry?: ResizeObserverEntry): number {
  const box = entry?.borderBoxSize?.[0];
  if (box) return Math.ceil(box.blockSize);
  return Math.ceil(element.getBoundingClientRect().height);
}

type AuditFilter = 'all' | 'episodes' | 'discarded';
type AuditRow =
  | { readonly kind: 'episode'; readonly id: string; readonly data: MemoryEpisodeRecord }
  | { readonly kind: 'discarded'; readonly id: string; readonly data: MemoryDiscardedRecord };

const PAGE_LIMIT = 80;

export function MemoryEpisodesAuditPanel({
  scopeId,
  batches,
  selectedBatchId,
  refreshVersion,
  busy,
  modelReady,
  onSelectBatch,
  onRunSingleBatch,
}: {
  readonly scopeId: string;
  readonly batches: readonly MemoryBatchSummary[];
  readonly selectedBatchId: string;
  readonly refreshVersion: number;
  readonly busy: boolean;
  readonly modelReady: boolean;
  readonly onSelectBatch: (batchId: string) => void;
  readonly onRunSingleBatch: (batchId: string) => Promise<void>;
}) {
  const [messagesRes, setMessagesRes] = useState<MemoryScopeMessagesResponse | null>(null);
  const [episodesRes, setEpisodesRes] = useState<MemoryEpisodesResponse | null>(null);
  const [loadingMoreMsgs, setLoadingMoreMsgs] = useState(false);
  const [loadingMoreAudit, setLoadingMoreAudit] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [auditFilter, setAuditFilter] = useState<AuditFilter>('all');
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);
  const [highlightedIds, setHighlightedIds] = useState<readonly string[]>([]);
  const [focusedMsgId, setFocusedMsgId] = useState<string | null>(null);

  const msgScrollRef = useRef<HTMLDivElement>(null);
  const auditScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      if (!scopeId) return;
      setError(null);
      try {
        const msgParams = new URLSearchParams();
        const epParams = new URLSearchParams();
        if (selectedBatchId) {
          msgParams.set('batchId', selectedBatchId);
          epParams.set('batchId', selectedBatchId);
        } else {
          msgParams.set('limit', String(PAGE_LIMIT));
          epParams.set('limit', String(PAGE_LIMIT));
          epParams.set('offset', '0');
        }
        const [msgs, eps] = await Promise.all([
          apiFetch<MemoryScopeMessagesResponse>(
            `/api/memory/scopes/${encodeURIComponent(scopeId)}/messages?${msgParams.toString()}`,
            { signal: controller.signal },
          ),
          apiFetch<MemoryEpisodesResponse>(
            `/api/memory/scopes/${encodeURIComponent(scopeId)}/episodes?${epParams.toString()}`,
            { signal: controller.signal },
          ),
        ]);
        if (!controller.signal.aborted) {
          setMessagesRes(msgs);
          setEpisodesRes(eps);
        }
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '无法加载消息与情景');
      }
    };
    void load();
    return () => controller.abort();
  }, [scopeId, selectedBatchId, refreshVersion]);

  const loadOlderMessages = async () => {
    if (!scopeId || selectedBatchId || !messagesRes?.hasMore || !messagesRes.nextBeforeSeq || loadingMoreMsgs) return;
    setLoadingMoreMsgs(true);
    try {
      const older = await apiFetch<MemoryScopeMessagesResponse>(
        `/api/memory/scopes/${encodeURIComponent(scopeId)}/messages?limit=${PAGE_LIMIT}&beforeSeq=${messagesRes.nextBeforeSeq}`,
      );
      setMessagesRes(prev => {
        if (!prev) return older;
        const seen = new Set(prev.messages.map(m => m.seq));
        const merged = [...older.messages.filter(m => !seen.has(m.seq)), ...prev.messages];
        return {
          ...prev,
          messages: merged,
          hasMore: older.hasMore,
          nextBeforeSeq: older.nextBeforeSeq,
          total: older.total ?? prev.total,
        };
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法加载更早消息');
    } finally {
      setLoadingMoreMsgs(false);
    }
  };

  const loadMoreAudit = async () => {
    if (!scopeId || selectedBatchId || !episodesRes?.hasMore || loadingMoreAudit) return;
    setLoadingMoreAudit(true);
    try {
      const offset = Math.max(episodesRes.episodes.length, episodesRes.discarded.length);
      const next = await apiFetch<MemoryEpisodesResponse>(
        `/api/memory/scopes/${encodeURIComponent(scopeId)}/episodes?limit=${PAGE_LIMIT}&offset=${offset}`,
      );
      setEpisodesRes(prev => {
        if (!prev) return next;
        const seenEp = new Set(prev.episodes.map(e => e.id));
        const seenDis = new Set(prev.discarded.map(d => d.id));
        return {
          ...prev,
          episodes: [...prev.episodes, ...next.episodes.filter(e => !seenEp.has(e.id))],
          discarded: [...prev.discarded, ...next.discarded.filter(d => !seenDis.has(d.id))],
          coveredMessageIds: [...new Set([...prev.coveredMessageIds, ...next.coveredMessageIds])],
          hasMore: next.hasMore,
          totalEpisodes: next.totalEpisodes ?? prev.totalEpisodes,
          totalDiscarded: next.totalDiscarded ?? prev.totalDiscarded,
        };
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法加载更多情景');
    } finally {
      setLoadingMoreAudit(false);
    }
  };

  const highlightSet = useMemo(() => new Set(highlightedIds), [highlightedIds]);
  const discardedByMsgId = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of episodesRes?.discarded ?? []) map.set(d.msgId, d.category);
    return map;
  }, [episodesRes]);

  const messages = messagesRes?.messages ?? [];
  const episodes = episodesRes?.episodes ?? [];
  const discarded = episodesRes?.discarded ?? [];

  const msgIndexById = useMemo(() => {
    const map = new Map<string, number>();
    messages.forEach((m, idx) => map.set(m.msg_id, idx));
    return map;
  }, [messages]);

  const visibleEpisodes = useMemo(
    () => episodes.filter(ep => !focusedMsgId || ep.evidenceIds.includes(focusedMsgId)),
    [episodes, focusedMsgId],
  );
  const visibleDiscarded = useMemo(
    () => discarded.filter(d => !focusedMsgId || d.msgId === focusedMsgId || d.evidenceIds.includes(focusedMsgId)),
    [discarded, focusedMsgId],
  );

  const auditRows = useMemo<AuditRow[]>(() => {
    const rows: AuditRow[] = [];
    if (auditFilter === 'all' || auditFilter === 'episodes') {
      for (const ep of visibleEpisodes) rows.push({ kind: 'episode', id: ep.id, data: ep });
    }
    if (auditFilter === 'all' || auditFilter === 'discarded') {
      for (const d of visibleDiscarded) rows.push({ kind: 'discarded', id: d.id, data: d });
    }
    return rows;
  }, [auditFilter, visibleEpisodes, visibleDiscarded]);

  const getMessageKey = useCallback(
    (index: number) => {
      const msg = messages[index];
      return msg ? `${msg.seq}-${msg.msg_id}` : `msg-idx-${index}`;
    },
    [messages],
  );

  const getAuditKey = useCallback(
    (index: number) => {
      const row = auditRows[index];
      return row ? `${row.kind}-${row.id}` : `audit-idx-${index}`;
    },
    [auditRows],
  );

  const msgVirtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement: () => msgScrollRef.current,
    getItemKey: getMessageKey,
    estimateSize: () => 84,
    measureElement: measureVirtualRow,
    overscan: 8,
  });

  const auditVirtualizer = useVirtualizer({
    count: auditRows.length,
    getScrollElement: () => auditScrollRef.current,
    getItemKey: getAuditKey,
    estimateSize: () => 136,
    measureElement: measureVirtualRow,
    overscan: 6,
  });

  const selectCard = (cardId: string, evidenceIds: readonly string[]) => {
    setSelectedCardId(cardId);
    setFocusedMsgId(null);
    setHighlightedIds(evidenceIds);
    const first = evidenceIds[0];
    if (first) {
      const idx = msgIndexById.get(first);
      if (idx !== undefined) {
        msgVirtualizer.scrollToIndex(idx, { align: 'center' });
      }
    }
  };

  const totalMessagesLabel = messagesRes?.total && messagesRes.total > messages.length
    ? `${messages.length} / ${messagesRes.total} 条`
    : `${messages.length} 条`;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      {error ? <Alert variant="destructive" className="shrink-0"><AlertDescription>{error}</AlertDescription></Alert> : null}

      {/* Single-row interactive time-slice selector */}
      <MemoryBatchTimeline
        batches={batches}
        selectedBatchId={selectedBatchId}
        busy={busy}
        modelReady={modelReady}
        focusedMsgId={focusedMsgId}
        onSelectBatch={onSelectBatch}
        onRunSingleBatch={onRunSingleBatch}
        onClearFocusedMsg={() => setFocusedMsgId(null)}
      />

      {/* Single unified 2-column split frame */}
      <div className="grid min-h-0 min-w-0 flex-1 grid-cols-1 divide-y overflow-clip rounded-lg border @4xl/memory:grid-cols-12 @4xl/memory:divide-x @4xl/memory:divide-y-0">
        {/* Left: Virtualized QQ chat stream */}
        <div className="flex min-h-0 min-w-0 flex-col @4xl/memory:col-span-7">
          <div className="flex shrink-0 items-center justify-between gap-2 border-b bg-muted/20 px-3.5 py-2 text-xs">
            <span className="flex items-center gap-1.5 font-semibold text-foreground">
              <MessageSquareQuote className="size-3.5 text-primary" aria-hidden="true" />
              真实群聊流水（{totalMessagesLabel}）
            </span>
            <div className="flex items-center gap-2">
              {!selectedBatchId && messagesRes?.hasMore ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={loadingMoreMsgs}
                  onClick={() => void loadOlderMessages()}
                >
                  {loadingMoreMsgs ? '加载中…' : '加载更早消息'}
                </Button>
              ) : null}
              {episodesRes && episodesRes.totalBatchMessages > 0 ? (
                <Badge variant="secondary" className="text-[11px] tabular-nums">
                  已覆盖 {episodesRes.coveredMessageIds.length} / {episodesRes.totalBatchMessages}
                </Badge>
              ) : null}
            </div>
          </div>

          <div
            ref={msgScrollRef}
            className="min-h-0 flex-1 overflow-y-auto memory-scroll max-h-[55dvh] @4xl/memory:max-h-none @4xl/memory:overscroll-contain"
          >
            {messages.length === 0 ? (
              <p className="p-4 text-xs text-muted-foreground">当前会话暂无真实消息记录。</p>
            ) : (
              <div
                style={{ height: `${msgVirtualizer.getTotalSize()}px`, position: 'relative', width: '100%' }}
              >
                {msgVirtualizer.getVirtualItems().map(vRow => {
                  const msg = messages[vRow.index]!;
                  const isHighlighted = highlightSet.has(msg.msg_id) || focusedMsgId === msg.msg_id;
                  const noiseCat = discardedByMsgId.get(msg.msg_id);
                  return (
                    <div
                      key={`${msg.seq}-${msg.msg_id}`}
                      data-index={vRow.index}
                      ref={msgVirtualizer.measureElement}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        transform: `translateY(${vRow.start}px)`,
                      }}
                      onClick={() => {
                        setFocusedMsgId(prev => (prev === msg.msg_id ? null : msg.msg_id));
                        setHighlightedIds([msg.msg_id]);
                      }}
                      className={`cursor-pointer border-b px-3.5 py-2.5 text-sm transition-colors ${
                        isHighlighted
                          ? 'bg-primary/10 ring-1 ring-inset ring-primary/40'
                          : noiseCat
                            ? 'bg-muted/25 opacity-80 hover:opacity-100'
                            : 'hover:bg-muted/25'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <Badge variant="outline" className="font-mono text-[10px]">{msg.msg_id}</Badge>
                          <span className="font-medium text-foreground">{msg.sender_name}</span>
                          {msg.reply_to ? (
                            <Badge variant="secondary" className="text-[10px]">回复 {msg.reply_to}</Badge>
                          ) : null}
                          {noiseCat ? (
                            <Badge variant="outline" className="border-amber-500/40 text-[10px] text-amber-700 dark:text-amber-300">
                              过滤:{noiseCat}
                            </Badge>
                          ) : null}
                        </div>
                        <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                          {msg.batchId ?? '未梳理'} · {formatClock(msg.timestamp)}
                        </span>
                      </div>
                      <p className="mt-1 text-sm leading-relaxed whitespace-pre-wrap break-words">
                        {msg.content}
                      </p>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Right: Virtualized Segmented Episode & Discarded audit */}
        <div className="flex min-h-0 min-w-0 flex-col @4xl/memory:col-span-5">
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b bg-muted/20 px-3 py-1.5 text-xs">
            <span className="font-semibold text-foreground">梳理审计</span>
            <Tabs value={auditFilter} onValueChange={v => setAuditFilter(v as AuditFilter)}>
              <TabsList>
                <TabsTrigger value="all" className="text-xs tabular-nums">
                  全部 ({(episodesRes?.totalEpisodes ?? episodes.length) + (episodesRes?.totalDiscarded ?? discarded.length)})
                </TabsTrigger>
                <TabsTrigger value="episodes" className="text-xs tabular-nums">
                  情景 ({episodesRes?.totalEpisodes ?? episodes.length})
                </TabsTrigger>
                <TabsTrigger value="discarded" className="text-xs tabular-nums">
                  已过滤 ({episodesRes?.totalDiscarded ?? discarded.length})
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </div>

          <div
            ref={auditScrollRef}
            className="min-h-0 flex-1 overflow-y-auto memory-scroll max-h-[55dvh] @4xl/memory:max-h-none @4xl/memory:overscroll-contain"
          >
            {auditRows.length === 0 ? (
              <p className="p-4 text-xs text-muted-foreground">
                {auditFilter === 'discarded' ? '暂无被过滤消息。' : '暂无整理出的情景或过滤记录。'}
              </p>
            ) : (
              <div
                style={{ height: `${auditVirtualizer.getTotalSize()}px`, position: 'relative', width: '100%' }}
              >
                {auditVirtualizer.getVirtualItems().map(vRow => {
                  const row = auditRows[vRow.index]!;
                  const active = selectedCardId === row.id;
                  if (row.kind === 'episode') {
                    const ep = row.data;
                    return (
                      <div
                        key={ep.id}
                        data-index={vRow.index}
                        ref={auditVirtualizer.measureElement}
                        style={{
                          position: 'absolute',
                          top: 0,
                          left: 0,
                          width: '100%',
                          transform: `translateY(${vRow.start}px)`,
                        }}
                        className="border-b"
                      >
                        <button
                          type="button"
                          onClick={() => selectCard(ep.id, ep.evidenceIds)}
                          className={`block w-full px-3.5 py-3 text-left transition-colors ${
                            active ? 'bg-primary/10' : 'hover:bg-muted/30'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-sm font-medium text-foreground">{ep.title}</span>
                            <div className="flex items-center gap-1.5">
                              <Badge variant="outline" className="text-[10px]">{ep.batchId}</Badge>
                              <Badge variant={ep.importance >= 4 ? 'default' : 'secondary'} className="text-[10px]">
                                重要度 {ep.importance}/5
                              </Badge>
                            </div>
                          </div>
                          <p className="mt-1.5 text-xs leading-relaxed text-foreground/90">{ep.summary}</p>
                          {ep.participants.length > 0 ? (
                            <div className="mt-2 flex-wrap-balance gap-1">
                              {ep.participants.map(p => (
                                <Badge key={p} variant="outline" className="text-[10px]">{p}</Badge>
                              ))}
                            </div>
                          ) : null}
                          <p className="mt-2 rounded bg-muted/45 px-2 py-1 text-[11px] text-muted-foreground">
                            依据：{ep.reason}
                          </p>
                        </button>
                      </div>
                    );
                  }
                  const d = row.data;
                  return (
                    <div
                      key={d.id}
                      data-index={vRow.index}
                      ref={auditVirtualizer.measureElement}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        transform: `translateY(${vRow.start}px)`,
                      }}
                      className="border-b"
                    >
                      <button
                        type="button"
                        onClick={() => selectCard(d.id, d.evidenceIds)}
                        className={`block w-full px-3.5 py-2.5 text-left transition-colors ${
                          active ? 'bg-primary/10' : 'hover:bg-muted/30'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <div className="flex items-center gap-1.5">
                            <Filter className="size-3.5 text-amber-600" aria-hidden="true" />
                            <span className="font-mono font-medium">{d.msgId}</span>
                            <Badge variant="outline" className="text-[10px]">{d.category}</Badge>
                          </div>
                          <Badge variant="outline" className="text-[10px]">{d.batchId}</Badge>
                        </div>
                        <p className="mt-1 text-xs text-muted-foreground">理由：{d.reason}</p>
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
            {!selectedBatchId && episodesRes?.hasMore ? (
              <div className="p-3 text-center">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={loadingMoreAudit}
                  onClick={() => void loadMoreAudit()}
                >
                  {loadingMoreAudit ? '加载中…' : '加载更多梳理记录'}
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
