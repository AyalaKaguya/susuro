'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { GroupTestMessageResponse, GroupTimelineItem } from '@susuro/contracts';
import { Send, X } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { apiFetch } from '@/lib/api';
import { GroupMessageMedia } from './GroupMessageMedia';

function formatClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

export function GroupTimelinePanel({
  scopeId,
  readOnly,
  timeline,
  hasMoreOlder,
  loadingOlder,
  onLoadOlder,
  speakerFilter,
  topicFilter,
  onClearSpeakerFilter,
  onClearTopicFilter,
  onSelectSpeaker,
  onInspectItem,
  onAfterSend,
}: {
  readonly scopeId: string;
  readonly readOnly: boolean;
  readonly timeline: readonly GroupTimelineItem[];
  readonly hasMoreOlder?: boolean;
  readonly loadingOlder?: boolean;
  readonly onLoadOlder?: () => Promise<void>;
  readonly speakerFilter: { readonly userId: number; readonly label: string } | null;
  readonly topicFilter: string;
  readonly onClearSpeakerFilter: () => void;
  readonly onClearTopicFilter: () => void;
  readonly onSelectSpeaker: (userId: number) => void;
  readonly onInspectItem: (item: GroupTimelineItem) => void;
  readonly onAfterSend: () => Promise<void>;
}) {
  const [searchText, setSearchText] = useState('');
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const listRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const nearBottomRef = useRef(true);
  const prevScopeRef = useRef(scopeId);
  const inputId = useId();

  const visibleItems = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    const topic = topicFilter.trim().toLowerCase();
    return timeline.filter(item => {
      if (speakerFilter && item.userId !== speakerFilter.userId) return false;
      if (topic && !item.text.toLowerCase().includes(topic)) return false;
      if (!q) return true;
      return (
        item.text.toLowerCase().includes(q) ||
        item.displayName.toLowerCase().includes(q) ||
        String(item.userId).includes(q)
      );
    });
  }, [timeline, speakerFilter, topicFilter, searchText]);

  const rowVirtualizer = useVirtualizer({
    count: visibleItems.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => 88,
    overscan: 8,
  });

  const latestItemKey = visibleItems.length > 0
    ? `${visibleItems[visibleItems.length - 1]!.id}:${visibleItems[visibleItems.length - 1]!.ts}`
    : '';

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (prevScopeRef.current !== scopeId) {
      prevScopeRef.current = scopeId;
      nearBottomRef.current = true;
      if (visibleItems.length > 0) {
        rowVirtualizer.scrollToIndex(visibleItems.length - 1, { align: 'end' });
      }
      return;
    }
    if (nearBottomRef.current && visibleItems.length > 0) {
      rowVirtualizer.scrollToIndex(visibleItems.length - 1, { align: 'end' });
    }
  }, [scopeId, latestItemKey, visibleItems.length, rowVirtualizer]);

  const handleScroll = () => {
    const el = listRef.current;
    if (!el) return;
    nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = draft.trim();
    if (!clean || sending || readOnly) return;
    setSending(true);
    setFeedback(null);
    try {
      const res = await apiFetch<GroupTestMessageResponse>(
        `/api/groups/${encodeURIComponent(scopeId)}/test-message`,
        {
          method: 'POST',
          body: JSON.stringify({ text: clean }),
        },
      );
      if (!res.firewall.allowed) {
        setFeedback({
          ok: false,
          text: `${res.firewall.reason} (${res.firewall.rule ?? '-'})`,
        });
      } else {
        setFeedback({
          ok: res.sent,
          text: res.sent ? '已发送' : '未确认',
        });
        setDraft('');
        nearBottomRef.current = true;
        await onAfterSend();
      }
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      if (e.nativeEvent.isComposing || e.keyCode === 229) {
        return;
      }
      e.preventDefault();
      formRef.current?.requestSubmit();
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2.5">
        <search className="min-w-44 flex-1">
          <Input
            type="search"
            aria-label="筛选对话内容"
            value={searchText}
            onChange={e => setSearchText(e.target.value)}
            placeholder="筛选内容 / 发言人"
          />
        </search>

        {speakerFilter ? (
          <Badge variant="secondary" className="gap-1">
            <span>{speakerFilter.label}</span>
            <button
              type="button"
              aria-label="清除成员筛选"
              onClick={onClearSpeakerFilter}
              className="hover:text-foreground"
            >
              <X className="size-3" aria-hidden="true" />
            </button>
          </Badge>
        ) : null}

        {topicFilter ? (
          <Badge variant="secondary" className="gap-1">
            <span>#{topicFilter}</span>
            <button
              type="button"
              aria-label="清除话题筛选"
              onClick={onClearTopicFilter}
              className="hover:text-foreground"
            >
              <X className="size-3" aria-hidden="true" />
            </button>
          </Badge>
        ) : null}

        <Badge variant="outline" className="tabular-nums">
          {visibleItems.length}
        </Badge>
      </div>

      <div
        ref={listRef}
        onScroll={handleScroll}
        className="min-h-60 flex-1 overflow-y-auto overscroll-contain @5xl/main:min-h-0"
      >
        {hasMoreOlder && onLoadOlder ? (
          <div className="border-b border-border px-4 py-2 text-center">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={loadingOlder}
              onClick={() => void onLoadOlder()}
            >
              {loadingOlder ? '加载中…' : '加载更早消息'}
            </Button>
          </div>
        ) : null}

        {visibleItems.length === 0 ? (
          <div className="flex h-full min-h-40 items-center justify-center text-sm text-muted-foreground">
            暂无消息
          </div>
        ) : (
          <div style={{ height: `${rowVirtualizer.getTotalSize()}px`, position: 'relative', width: '100%' }}>
            {rowVirtualizer.getVirtualItems().map(vRow => {
              const item = visibleItems[vRow.index]!;
              return (
                <div
                  key={`${scopeId}:${item.id}`}
                  data-index={vRow.index}
                  ref={rowVirtualizer.measureElement}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${vRow.start}px)`,
                  }}
                  className={`space-y-1.5 border-b border-border px-4 py-2.5 text-sm ${
                    item.kind === 'bot_reply'
                      ? 'bg-primary/5'
                      : item.kind === 'recall' || item.kind === 'poke'
                        ? 'bg-muted/40 text-muted-foreground'
                        : ''
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        className="text-xs font-semibold text-foreground hover:underline"
                        onClick={() => onSelectSpeaker(item.userId)}
                      >
                        {item.displayName}
                      </button>
                      {item.isBot ? (
                        <Badge className="status-badge-ok px-1.5 py-0 text-[10px]">Bot</Badge>
                      ) : item.qqRole === 'owner' ? (
                        <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
                          群主
                        </Badge>
                      ) : item.qqRole === 'admin' ? (
                        <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
                          管理
                        </Badge>
                      ) : null}
                      <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                        {item.permissionRole}
                      </Badge>
                      {item.isAtBot ? (
                        <Badge className="status-badge-warn px-1.5 py-0 text-[10px]">@Bot</Badge>
                      ) : null}
                      {item.imageCount > 0 ? (
                        <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                          图片 ×{item.imageCount}
                        </Badge>
                      ) : null}
                      {item.hasForward ? (
                        <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                          合并转发
                        </Badge>
                      ) : null}
                      {item.recalled ? (
                        <Badge className="status-badge-danger px-1.5 py-0 text-[10px]">已撤回</Badge>
                      ) : null}
                    </div>

                    <div className="flex items-center gap-1.5">
                      <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                        {formatClock(item.ts)}
                      </span>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => onInspectItem(item)}
                      >
                        JSON
                      </Button>
                    </div>
                  </div>

                  {item.replyPreview ? (
                    <div className="rounded border-l-2 border-primary/50 bg-muted/50 px-2.5 py-1 text-xs text-muted-foreground">
                      <span className="font-medium text-foreground/80">
                        {item.replyPreview.displayName}:
                      </span>{' '}
                      {item.replyPreview.text}
                    </div>
                  ) : null}

                  <div
                    className={`text-sm leading-relaxed break-words whitespace-pre-wrap ${
                      item.recalled ? 'text-muted-foreground line-through' : 'text-foreground'
                    }`}
                  >
                    {item.text}
                  </div>
                  <GroupMessageMedia scopeId={scopeId} item={item} />
                </div>
              );
            })}
          </div>
        )}
      </div>

      <form ref={formRef} onSubmit={handleSubmit} className="shrink-0 space-y-2 border-t border-border p-3">
        {feedback ? (
          <Alert
            variant={feedback.ok ? 'default' : 'destructive'}
            className={feedback.ok ? 'status-alert-ok' : undefined}
          >
            <AlertDescription>{feedback.text}</AlertDescription>
          </Alert>
        ) : null}

        <Label htmlFor={inputId} className="sr-only">
          发送群消息
        </Label>
        <div className="flex items-end gap-2">
          <Textarea
            id={inputId}
            rows={2}
            disabled={readOnly}
            value={draft}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={readOnly ? '只读群' : '消息内容 (Enter 发送 / Shift+Enter 换行)'}
            className="min-h-14 flex-1 resize-none"
          />
          <Button type="submit" disabled={sending || readOnly || !draft.trim()}>
            <Send className="size-4" aria-hidden="true" />
            发送
          </Button>
        </div>
      </form>
    </div>
  );
}
