'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { GroupTestMessageResponse, GroupTimelineItem } from '@susuro/contracts';
import { ExternalLink, Send, X } from 'lucide-react';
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

function measureVirtualRow(element: Element, entry?: ResizeObserverEntry): number {
  const box = entry?.borderBoxSize?.[0];
  if (box) return Math.ceil(box.blockSize);
  return Math.ceil(element.getBoundingClientRect().height);
}

function hasMediaPreview(item: GroupTimelineItem): boolean {
  const recognition = item.mediaRecognition;
  return (
    item.imageCount > 0 ||
    Boolean(recognition?.image) ||
    Boolean(recognition?.audio.length) ||
    /\[(?:图片|商城表情|语音|音频|视频)\]|\[文件:[^\]]+\.(?:wav|mp3|ogg|opus|m4a|aac|amr|flac|silk|wma|aiff?|caf)\]/iu.test(
      item.text,
    ) ||
    !item.text.trim()
  );
}

function TimelineRow({
  scopeId,
  item,
  index,
  start,
  measureElement,
  onSelectSpeaker,
  onInspectItem,
  onRowMediaResize,
}: {
  readonly scopeId: string;
  readonly item: GroupTimelineItem;
  readonly index: number;
  readonly start: number;
  readonly measureElement: (node: Element | null) => void;
  readonly onSelectSpeaker: (userId: number) => void;
  readonly onInspectItem: (item: GroupTimelineItem) => void;
  readonly onRowMediaResize: () => void;
}) {
  const rowRef = useRef<HTMLDivElement>(null);

  const setRowRef = useCallback(
    (node: HTMLDivElement | null) => {
      rowRef.current = node;
      measureElement(node);
    },
    [measureElement],
  );

  useEffect(() => {
    if (rowRef.current) {
      measureElement(rowRef.current);
    }
  }, [index, item, measureElement]);

  const handleMediaResize = useCallback(() => {
    if (rowRef.current) {
      measureElement(rowRef.current);
    }
    onRowMediaResize();
  }, [measureElement, onRowMediaResize]);

  const rowBgClass =
    item.kind === 'bot_reply'
      ? 'bg-[color-mix(in_oklch,var(--primary)_6%,var(--card))]'
      : item.kind === 'recall' || item.kind === 'poke'
        ? 'bg-[color-mix(in_oklch,var(--muted)_45%,var(--card))] text-muted-foreground'
        : 'bg-card';

  return (
    <div
      data-index={index}
      ref={setRowRef}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width: '100%',
        transform: `translateY(${start}px)`,
      }}
      className={`flex flex-col gap-2 border-b border-border px-4 py-3 text-sm ${rowBgClass}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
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

        <div className="flex shrink-0 items-center gap-1.5">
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
          {item.kind === 'message' && !item.recalled && item.messageId
            && (!item.text.trim() || /https?:\/\/|\[分享|BV[a-zA-Z0-9]{10}/iu.test(item.text)) ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              nativeButton={false}
              render={<a href={`/social-media?scope=${encodeURIComponent(scopeId)}&messageId=${encodeURIComponent(item.messageId)}`} />}
            >
              <ExternalLink className="size-3" />
              社交解析
            </Button>
          ) : null}
        </div>
      </div>

      {item.replyPreview ? (
        <div className="rounded-md border border-border/60 border-l-2 border-l-primary/60 bg-muted/50 px-2.5 py-1.5 text-xs text-muted-foreground">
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
      <GroupMessageMedia scopeId={scopeId} item={item} onMediaResize={handleMediaResize} />
    </div>
  );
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

  const getItemKey = useCallback(
    (index: number) => {
      const item = visibleItems[index];
      return item ? `${scopeId}:${item.id}` : `${scopeId}:idx:${index}`;
    },
    [scopeId, visibleItems],
  );

  const rowVirtualizer = useVirtualizer({
    count: visibleItems.length,
    getScrollElement: () => listRef.current,
    getItemKey,
    estimateSize: index => {
      const item = visibleItems[index];
      if (!item) return 88;
      if (hasMediaPreview(item)) return 240;
      if (item.replyPreview) return 116;
      return 88;
    },
    measureElement: measureVirtualRow,
    overscan: 8,
  });

  const latestItemKey = visibleItems.length > 0
    ? `${visibleItems[visibleItems.length - 1]!.id}:${visibleItems[visibleItems.length - 1]!.ts}`
    : '';

  const pinToBottomIfNeeded = useCallback(() => {
    requestAnimationFrame(() => {
      if (listRef.current && nearBottomRef.current) {
        listRef.current.scrollTop = listRef.current.scrollHeight;
      }
    });
  }, []);

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (prevScopeRef.current !== scopeId) {
      prevScopeRef.current = scopeId;
      nearBottomRef.current = true;
      if (visibleItems.length > 0) {
        rowVirtualizer.scrollToIndex(visibleItems.length - 1, { align: 'end' });
        pinToBottomIfNeeded();
      }
      return;
    }
    if (nearBottomRef.current && visibleItems.length > 0) {
      rowVirtualizer.scrollToIndex(visibleItems.length - 1, { align: 'end' });
      pinToBottomIfNeeded();
    }
  }, [scopeId, latestItemKey, visibleItems.length, rowVirtualizer, pinToBottomIfNeeded]);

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

        {hasMoreOlder && onLoadOlder ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={loadingOlder}
            onClick={() => void onLoadOlder()}
          >
            {loadingOlder ? '加载中…' : '加载更早消息'}
          </Button>
        ) : null}

        <Badge variant="outline" className="tabular-nums">
          {visibleItems.length}
        </Badge>
      </div>

      <div
        ref={listRef}
        onScroll={handleScroll}
        className="memory-scroll min-h-60 flex-1 overflow-y-auto overscroll-contain @5xl/main:min-h-0"
      >
        {visibleItems.length === 0 ? (
          <div className="flex h-full min-h-40 items-center justify-center text-sm text-muted-foreground">
            暂无消息
          </div>
        ) : (
          <div style={{ height: `${rowVirtualizer.getTotalSize()}px`, position: 'relative', width: '100%' }}>
            {rowVirtualizer.getVirtualItems().map(vRow => {
              const item = visibleItems[vRow.index]!;
              return (
                <TimelineRow
                  key={`${scopeId}:${item.id}`}
                  scopeId={scopeId}
                  item={item}
                  index={vRow.index}
                  start={vRow.start}
                  measureElement={rowVirtualizer.measureElement}
                  onSelectSpeaker={onSelectSpeaker}
                  onInspectItem={onInspectItem}
                  onRowMediaResize={pinToBottomIfNeeded}
                />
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
