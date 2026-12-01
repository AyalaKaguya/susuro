'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  MemoryBatchSummary,
  MemoryEpisodesResponse,
  MemoryScopeMessagesResponse,
} from '@susuro/contracts';
import { Filter, MessageSquareQuote } from 'lucide-react';
import { MemoryBatchTimeline } from '@/components/memory/MemoryBatchTimeline';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { apiFetch } from '@/lib/api';

function formatClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

type AuditFilter = 'all' | 'episodes' | 'discarded';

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
  const [error, setError] = useState<string | null>(null);
  const [auditFilter, setAuditFilter] = useState<AuditFilter>('all');
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);
  const [highlightedIds, setHighlightedIds] = useState<readonly string[]>([]);
  const [focusedMsgId, setFocusedMsgId] = useState<string | null>(null);
  const msgRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (!scopeId) return;
      setError(null);
      try {
        const qs = selectedBatchId ? `?batchId=${encodeURIComponent(selectedBatchId)}` : '';
        const [msgs, eps] = await Promise.all([
          apiFetch<MemoryScopeMessagesResponse>(`/api/memory/scopes/${encodeURIComponent(scopeId)}/messages${qs}`),
          apiFetch<MemoryEpisodesResponse>(`/api/memory/scopes/${encodeURIComponent(scopeId)}/episodes${qs}`),
        ]);
        if (!cancelled) {
          setMessagesRes(msgs);
          setEpisodesRes(eps);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : '无法加载消息与情景');
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [scopeId, selectedBatchId, refreshVersion]);

  const highlightSet = useMemo(() => new Set(highlightedIds), [highlightedIds]);
  const discardedByMsgId = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of episodesRes?.discarded ?? []) map.set(d.msgId, d.category);
    return map;
  }, [episodesRes]);

  const messages = messagesRes?.messages ?? [];
  const episodes = episodesRes?.episodes ?? [];
  const discarded = episodesRes?.discarded ?? [];

  const visibleEpisodes = useMemo(
    () => episodes.filter(ep => !focusedMsgId || ep.evidenceIds.includes(focusedMsgId)),
    [episodes, focusedMsgId],
  );
  const visibleDiscarded = useMemo(
    () => discarded.filter(d => !focusedMsgId || d.msgId === focusedMsgId || d.evidenceIds.includes(focusedMsgId)),
    [discarded, focusedMsgId],
  );

  const selectCard = (cardId: string, evidenceIds: readonly string[]) => {
    setSelectedCardId(cardId);
    setFocusedMsgId(null);
    setHighlightedIds(evidenceIds);
    const first = evidenceIds[0];
    if (first) {
      msgRefs.current.get(first)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  };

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
        {/* Left: Real QQ chat stream */}
        <div className="flex min-h-0 min-w-0 flex-col @4xl/memory:col-span-7">
          <div className="flex shrink-0 items-center justify-between gap-2 border-b bg-muted/20 px-3.5 py-2 text-xs">
            <span className="flex items-center gap-1.5 font-semibold text-foreground">
              <MessageSquareQuote className="size-3.5 text-primary" aria-hidden="true" />
              真实群聊流水（{messages.length} 条）
            </span>
            {episodesRes && episodesRes.totalBatchMessages > 0 ? (
              <Badge variant="secondary" className="text-[11px] tabular-nums">
                已覆盖 {episodesRes.coveredMessageIds.length} / {episodesRes.totalBatchMessages}
              </Badge>
            ) : null}
          </div>

          <div className="min-h-0 flex-1 divide-y overflow-y-auto memory-scroll max-h-[55dvh] @4xl/memory:max-h-none @4xl/memory:overscroll-contain">
            {messages.length === 0 ? (
              <p className="p-4 text-xs text-muted-foreground">当前会话暂无真实消息记录。</p>
            ) : messages.map(msg => {
              const isHighlighted = highlightSet.has(msg.msg_id) || focusedMsgId === msg.msg_id;
              const noiseCat = discardedByMsgId.get(msg.msg_id);
              return (
                <div
                  key={`${msg.seq}-${msg.msg_id}`}
                  ref={el => {
                    if (el) msgRefs.current.set(msg.msg_id, el);
                    else msgRefs.current.delete(msg.msg_id);
                  }}
                  onClick={() => {
                    setFocusedMsgId(prev => (prev === msg.msg_id ? null : msg.msg_id));
                    setHighlightedIds([msg.msg_id]);
                  }}
                  className={`cursor-pointer px-3.5 py-2.5 text-sm transition-colors ${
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
        </div>

        {/* Right: Segmented Episode & Discarded audit */}
        <div className="flex min-h-0 min-w-0 flex-col @4xl/memory:col-span-5">
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b bg-muted/20 px-3 py-1.5 text-xs">
            <span className="font-semibold text-foreground">梳理审计</span>
            <Tabs value={auditFilter} onValueChange={v => setAuditFilter(v as AuditFilter)}>
              <TabsList>
                <TabsTrigger value="all" className="text-xs tabular-nums">
                  全部 ({episodes.length + discarded.length})
                </TabsTrigger>
                <TabsTrigger value="episodes" className="text-xs tabular-nums">
                  情景 ({episodes.length})
                </TabsTrigger>
                <TabsTrigger value="discarded" className="text-xs tabular-nums">
                  已过滤 ({discarded.length})
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </div>

          <div className="min-h-0 flex-1 divide-y overflow-y-auto memory-scroll max-h-[55dvh] @4xl/memory:max-h-none @4xl/memory:overscroll-contain">
            {(auditFilter === 'all' || auditFilter === 'episodes')
              ? visibleEpisodes.map(ep => {
                  const active = selectedCardId === ep.id;
                  return (
                    <button
                      key={ep.id}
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
                  );
                })
              : null}

            {(auditFilter === 'all' || auditFilter === 'discarded')
              ? visibleDiscarded.map(d => {
                  const active = selectedCardId === d.id;
                  return (
                    <button
                      key={d.id}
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
                  );
                })
              : null}

            {((auditFilter === 'episodes' && visibleEpisodes.length === 0)
              || (auditFilter === 'discarded' && visibleDiscarded.length === 0)
              || (auditFilter === 'all' && visibleEpisodes.length === 0 && visibleDiscarded.length === 0)) ? (
                <p className="p-4 text-xs text-muted-foreground">
                  {auditFilter === 'discarded' ? '暂无被过滤消息。' : '暂无整理出的情景或过滤记录。'}
                </p>
              ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
