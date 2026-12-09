'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentTraceEvent } from '@susuro/contracts';
import {
  ArrowDown,
  Bot,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Eye,
  EyeOff,
  GitFork,
  ListChecks,
  Pause,
  Play,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  SkipBack,
  SkipForward,
  Sparkles,
  User,
  Wrench,
  XCircle,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Switch } from '@/components/ui/switch';
import {
  applyUserRefMapping,
  projectAcpTraceTimeline,
  type AcpTimelineItem,
} from './acp-timeline-projection';
import { scrollToBottomAsync } from './scroll-utils';

function formatClock(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return '';
  }
}

function statusBadge(status: string) {
  switch (status) {
    case 'completed':
      return <Badge className="status-badge-ok gap-1"><CheckCircle2 className="size-3" />已完成</Badge>;
    case 'failed':
      return <Badge className="status-badge-danger gap-1"><XCircle className="size-3" />失败</Badge>;
    case 'in_progress':
    case 'pending':
      return <Badge className="status-badge-warn gap-1"><Clock className="size-3 animate-pulse" />执行中</Badge>;
    default:
      return <Badge variant="outline">{status}</Badge>;
  }
}

function ToolCallCard({
  item,
  mapText,
}: {
  readonly item: Extract<AcpTimelineItem, { kind: 'tool_call' }>;
  readonly mapText: (raw: string) => string;
}) {
  const [open, setOpen] = useState(false);

  return (
    <div className="rounded-lg border border-border/80 bg-muted/30 p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => setOpen(v => !v)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left font-medium hover:text-primary"
        >
          {open ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
          <Wrench className="size-3.5 shrink-0 text-primary" />
          <span className="truncate">{mapText(item.title)}</span>
          {item.name && item.name !== item.title ? (
            <span className="text-muted-foreground font-mono">({item.name})</span>
          ) : null}
        </button>

        <div className="flex flex-wrap items-center gap-1.5">
          {item.permission ? (
            <Badge className={item.permission.allowed ? 'status-badge-ok gap-1' : 'status-badge-danger gap-1'}>
              {item.permission.allowed ? <ShieldCheck className="size-3" /> : <ShieldAlert className="size-3" />}
              {item.permission.allowed ? '允许' : '拒绝'}
            </Badge>
          ) : null}
          {item.mcpDetail ? (
            <Badge variant="secondary" className="font-mono">
              MCP · {item.mcpDetail.durationMs}ms
            </Badge>
          ) : null}
          {statusBadge(item.status)}
          <span className="text-[11px] text-muted-foreground">{formatClock(item.ts)}</span>
        </div>
      </div>

      {open ? (
        <div className="mt-2.5 space-y-2 border-t border-border/60 pt-2.5">
          {item.permission?.reason ? (
            <div className="text-[11px] text-muted-foreground">
              权限判定：{item.permission.reason}
            </div>
          ) : null}
          {item.rawInput !== undefined ? (
            <div>
              <div className="mb-1 font-medium text-muted-foreground">调用参数 (Input)</div>
              <pre className="code-block max-h-48 overflow-auto text-[11px]">
                {mapText(typeof item.rawInput === 'string' ? item.rawInput : JSON.stringify(item.rawInput, null, 2))}
              </pre>
            </div>
          ) : null}
          {item.mcpDetail?.args !== undefined && item.rawInput === undefined ? (
            <div>
              <div className="mb-1 font-medium text-muted-foreground">MCP 参数</div>
              <pre className="code-block max-h-48 overflow-auto text-[11px]">
                {mapText(JSON.stringify(item.mcpDetail.args, null, 2))}
              </pre>
            </div>
          ) : null}
          {item.mcpDetail?.resultPreview ? (
            <div>
              <div className="mb-1 font-medium text-muted-foreground">
                MCP 返回 {item.mcpDetail.isError ? '(Error)' : ''}
              </div>
              <pre className="code-block max-h-56 overflow-auto text-[11px]">
                {mapText(item.mcpDetail.resultPreview)}
              </pre>
            </div>
          ) : null}
          {item.rawOutput !== undefined ? (
            <div>
              <div className="mb-1 font-medium text-muted-foreground">工具输出 (Raw Output)</div>
              <pre className="code-block max-h-56 overflow-auto text-[11px]">
                {mapText(typeof item.rawOutput === 'string' ? item.rawOutput : JSON.stringify(item.rawOutput, null, 2))}
              </pre>
            </div>
          ) : null}
          {item.contentText ? (
            <div>
              <div className="mb-1 font-medium text-muted-foreground">输出内容</div>
              <pre className="code-block max-h-48 overflow-auto whitespace-pre-wrap text-[11px]">
                {mapText(item.contentText)}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ThoughtBlock({
  item,
  mapText,
}: {
  readonly item: Extract<AcpTimelineItem, { kind: 'thought' }>;
  readonly mapText: (raw: string) => string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-lg border border-dashed border-border/80 bg-muted/20 px-3 py-2 text-xs">
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        className="flex w-full items-center gap-1.5 text-left text-muted-foreground hover:text-foreground"
      >
        {open ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
        <Brain className="size-3.5 shrink-0" />
        <span className="font-medium">思考过程</span>
        <span className="ml-1 truncate opacity-75">
          ({item.text.length} 字符) {!open ? mapText(item.text.slice(0, 72)) : ''}
        </span>
      </button>
      {open ? (
        <pre className="mt-2 whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-muted-foreground">
          {mapText(item.text)}
        </pre>
      ) : null}
    </div>
  );
}

const FOLLOW_THRESHOLD_PX = 80;

export function AcpTimelineRenderer({
  events,
  sessionKey,
  scrollToBottomNonce = 0,
  userRefLabels = {},
  onForkAtCursor,
  canFork = false,
  compact = false,
  emptyText = '暂无 Trace 记录。选择左侧群聊或会话，即可实时观看或加载回放。',
}: {
  readonly events: readonly AgentTraceEvent[];
  readonly sessionKey?: string;
  readonly scrollToBottomNonce?: number;
  readonly userRefLabels?: Readonly<Record<string, string>>;
  readonly onForkAtCursor?: (cursorId?: string) => void;
  readonly canFork?: boolean;
  readonly compact?: boolean;
  readonly emptyText?: string;
}) {
  const effectiveSessionKey = sessionKey ?? events[0]?.sessionId ?? '';
  const [mapRefs, setMapRefs] = useState(true);
  const [playbackIdx, setPlaybackIdx] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [isFollowing, setIsFollowing] = useState(true);
  const [unseenCount, setUnseenCount] = useState(0);

  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const isFollowingRef = useRef(true);
  const programmaticScrollRef = useRef(false);
  const scrollTokenRef = useRef(0);
  const cancelPendingScrollRef = useRef<(() => void) | null>(null);
  const prevEventCountRef = useRef(0);
  const prevSessionKeyRef = useRef(effectiveSessionKey);

  useEffect(() => {
    return () => {
      cancelPendingScrollRef.current?.();
      cancelPendingScrollRef.current = null;
    };
  }, []);

  const totalEvents = events.length;
  const visibleEvents = useMemo(() => {
    if (playbackIdx === null) return events;
    return events.slice(0, Math.max(0, Math.min(totalEvents, playbackIdx)));
  }, [events, playbackIdx, totalEvents]);

  const items = useMemo(() => projectAcpTraceTimeline(visibleEvents), [visibleEvents]);

  const lastItem = items[items.length - 1];
  const latestFingerprint = !lastItem
    ? 'empty'
    : [
        items.length,
        lastItem.id,
        'text' in lastItem && typeof lastItem.text === 'string' ? lastItem.text.length : 0,
        'status' in lastItem ? lastItem.status : '',
        'mcpDetail' in lastItem ? (lastItem.mcpDetail?.durationMs ?? '') : '',
      ].join(':');

  const scrollToBottom = useCallback(async (behavior: ScrollBehavior = 'auto'): Promise<boolean> => {
    const el = viewportRef.current;
    if (!el) return false;
    cancelPendingScrollRef.current?.();
    const token = ++scrollTokenRef.current;
    programmaticScrollRef.current = true;
    const handle = scrollToBottomAsync(el, behavior);
    cancelPendingScrollRef.current = handle.cancel;
    await handle.promise;
    if (scrollTokenRef.current !== token) {
      return false;
    }
    programmaticScrollRef.current = false;
    cancelPendingScrollRef.current = null;
    return true;
  }, []);

  const jumpToLatest = useCallback((behavior: ScrollBehavior = 'smooth') => {
    isFollowingRef.current = true;
    setIsFollowing(true);
    setUnseenCount(0);
    void scrollToBottom(behavior).then(completed => {
      if (completed && isFollowingRef.current) {
        viewportRef.current?.focus({ preventScroll: true });
      }
    });
  }, [scrollToBottom]);

  const handleViewportScroll = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distanceFromBottom <= FOLLOW_THRESHOLD_PX;
    if (programmaticScrollRef.current && !atBottom) return;
    if (isFollowingRef.current !== atBottom) {
      isFollowingRef.current = atBottom;
      setIsFollowing(atBottom);
    }
    if (atBottom) {
      setUnseenCount(0);
    }
  }, []);

  useEffect(() => {
    if (!playing) return;
    if (playbackIdx !== null && playbackIdx >= totalEvents) {
      setPlaying(false);
      return;
    }
    const timer = window.setInterval(() => {
      setPlaybackIdx(cur => {
        const next = (cur ?? 0) + 1;
        if (next >= totalEvents) {
          setPlaying(false);
          return totalEvents;
        }
        return next;
      });
    }, 300);
    return () => window.clearInterval(timer);
  }, [playing, playbackIdx, totalEvents]);

  useEffect(() => {
    if (prevSessionKeyRef.current === effectiveSessionKey) return;
    prevSessionKeyRef.current = effectiveSessionKey;
    setPlaybackIdx(null);
    setPlaying(false);
    isFollowingRef.current = true;
    setIsFollowing(true);
    setUnseenCount(0);
    prevEventCountRef.current = 0;
  }, [effectiveSessionKey]);

  useEffect(() => {
    const prevCount = prevEventCountRef.current;
    prevEventCountRef.current = totalEvents;
    const delta = Math.max(0, totalEvents - prevCount);

    if (items.length === 0) return;

    if (isFollowingRef.current) {
      void scrollToBottom('auto');
      const raf = window.requestAnimationFrame(() => {
        if (isFollowingRef.current) void scrollToBottom('auto');
      });
      return () => window.cancelAnimationFrame(raf);
    }

    if (delta > 0 && playbackIdx === null) {
      setUnseenCount(cur => cur + delta);
    }
  }, [effectiveSessionKey, latestFingerprint, items.length, totalEvents, playbackIdx, scrollToBottom]);

  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (isFollowingRef.current) {
        void scrollToBottom('auto');
      }
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [scrollToBottom, items.length]);

  useEffect(() => {
    if (scrollToBottomNonce > 0) {
      jumpToLatest('smooth');
    }
  }, [scrollToBottomNonce, jumpToLatest]);

  const mapText = (raw: string) => (mapRefs ? applyUserRefMapping(raw, userRefLabels) : raw);

  if (events.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-center text-sm text-muted-foreground">
        {emptyText}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="xs"
            variant={playbackIdx === null ? 'ghost' : 'secondary'}
            onClick={() => {
              if (playbackIdx === null) {
                setPlaybackIdx(Math.min(1, totalEvents));
                setPlaying(false);
                isFollowingRef.current = true;
                setIsFollowing(true);
                setUnseenCount(0);
              } else {
                setPlaybackIdx(null);
                setPlaying(false);
                isFollowingRef.current = true;
                setIsFollowing(true);
                setUnseenCount(0);
              }
            }}
          >
            {playbackIdx === null ? '步进回放' : '退出回放'}
          </Button>
          {playbackIdx !== null ? (
            <div className="flex items-center gap-1">
              <Button
                type="button"
                size="icon-xs"
                variant="outline"
                aria-label="上一步"
                disabled={playbackIdx <= 0}
                onClick={() => {
                  setPlaying(false);
                  setPlaybackIdx(v => Math.max(0, (v ?? 0) - 1));
                }}
              >
                <SkipBack className="size-3" />
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="outline"
                aria-label={playing ? '暂停' : '播放'}
                onClick={() => setPlaying(v => !v)}
              >
                {playing ? <Pause className="size-3" /> : <Play className="size-3" />}
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="outline"
                aria-label="下一步"
                disabled={playbackIdx >= totalEvents}
                onClick={() => {
                  setPlaying(false);
                  setPlaybackIdx(v => Math.min(totalEvents, (v ?? 0) + 1));
                }}
              >
                <SkipForward className="size-3" />
              </Button>
              <input
                type="range"
                min={0}
                max={totalEvents}
                value={playbackIdx}
                onChange={e => {
                  setPlaying(false);
                  setPlaybackIdx(Number(e.target.value));
                }}
                className="mx-1 h-1.5 w-24 accent-primary"
                aria-label="回放进度"
              />
              <span className="font-mono text-[11px] text-muted-foreground">
                {playbackIdx}/{totalEvents}
              </span>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="全部展开"
                onClick={() => {
                  setPlaying(false);
                  setPlaybackIdx(null);
                  jumpToLatest('auto');
                }}
              >
                <RotateCcw className="size-3" />
              </Button>
            </div>
          ) : (
            <div className="flex items-center gap-1.5">
              <span className="font-mono text-[11px] text-muted-foreground">{totalEvents} 条事件</span>
              {isFollowing ? (
                <Badge variant="outline" className="text-[10px]">自动跟随最新</Badge>
              ) : (
                <Button type="button" size="xs" variant="secondary" onClick={() => jumpToLatest('smooth')}>
                  <ArrowDown className="size-3" /> 回到最新
                </Button>
              )}
            </div>
          )}
        </div>

        <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
          {mapRefs ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5" />}
          <span>还原昵称</span>
          <Switch checked={mapRefs} onCheckedChange={setMapRefs} />
        </label>
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col">
        <ScrollArea
          viewportRef={viewportRef}
          onViewportScroll={handleViewportScroll}
          className="min-h-0 flex-1 overflow-hidden"
        >
          <div ref={contentRef} className={compact ? 'space-y-2.5 p-3 pb-12' : 'space-y-3 p-4 pb-12'}>
          {items.map(item => {
            if (item.kind === 'user') {
              return (
                <div key={item.id} className="rounded-lg border border-primary/25 bg-primary/5 p-3 text-xs">
                  <div className="mb-1.5 flex items-center justify-between gap-2 text-primary">
                    <span className="flex items-center gap-1.5 font-semibold">
                      <User className="size-3.5" /> 输入 / 触发上下文
                      {item.imageCount ? <Badge variant="secondary">图片 x{item.imageCount}</Badge> : null}
                    </span>
                    <span className="text-[11px] text-muted-foreground">{formatClock(item.ts)}</span>
                  </div>
                  <pre className="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-foreground">
                    {mapText(item.text)}
                  </pre>
                </div>
              );
            }

            if (item.kind === 'thought') {
              return <ThoughtBlock key={item.id} item={item} mapText={mapText} />;
            }

            if (item.kind === 'plan') {
              return (
                <div key={item.id} className="rounded-lg border border-border/70 bg-muted/20 p-3 text-xs">
                  <div className="mb-2 flex items-center gap-1.5 font-medium text-foreground">
                    <ListChecks className="size-3.5 text-primary" /> Plan 步骤
                  </div>
                  <ul className="space-y-1">
                    {item.entries.map((entry, idx) => (
                      <li key={idx} className="flex items-center gap-2 text-xs">
                        <Badge variant="outline" className="text-[10px]">{entry.status ?? 'pending'}</Badge>
                        <span>{mapText(entry.content)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            }

            if (item.kind === 'tool_call') {
              return <ToolCallCard key={item.id} item={item} mapText={mapText} />;
            }

            if (item.kind === 'mcp_call') {
              return (
                <div key={item.id} className="rounded-lg border border-border/80 bg-muted/30 p-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 font-medium">
                      <Wrench className="size-3.5 text-primary" />
                      <span>MCP: {item.toolName}</span>
                      {item.mode && item.mode !== 'live' ? (
                        <Badge variant="secondary">{item.mode}</Badge>
                      ) : null}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <Badge variant="outline" className="font-mono">{item.durationMs}ms</Badge>
                      {item.isError ? <Badge className="status-badge-danger">错误</Badge> : null}
                    </div>
                  </div>
                  {item.resultPreview ? (
                    <pre className="code-block mt-2 max-h-40 overflow-auto text-[11px]">
                      {mapText(item.resultPreview)}
                    </pre>
                  ) : null}
                </div>
              );
            }

            if (item.kind === 'message') {
              return (
                <div key={item.id} className="rounded-lg border border-border bg-card p-3 text-xs">
                  <div className="mb-1.5 flex items-center justify-between text-muted-foreground">
                    <span className="flex items-center gap-1.5 font-medium text-foreground">
                      <Bot className="size-3.5 text-primary" /> Agent 输出流
                    </span>
                    <span className="text-[11px]">{formatClock(item.ts)}</span>
                  </div>
                  <div className="whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">
                    {mapText(item.text)}
                  </div>
                </div>
              );
            }

            if (item.kind === 'virtual_delivery') {
              const isBlocked = item.deliveryKind === 'blocked_side_effect';
              return (
                <div
                  key={item.id}
                  className={
                    isBlocked
                      ? 'rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs'
                      : 'rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs'
                  }
                >
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 font-semibold">
                      <Sparkles className="size-3.5" />
                      {isBlocked
                        ? `虚拟沙箱已拦截副作用 (${item.toolName ?? 'tool'})`
                        : `虚拟 QQ 出站 (${item.deliveryKind})`}
                    </span>
                    <span className="text-[11px] text-muted-foreground">{formatClock(item.ts)}</span>
                  </div>
                  {item.text ? (
                    <div className="whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">
                      {mapText(item.text)}
                    </div>
                  ) : null}
                  {item.fileName ? (
                    <div className="font-mono text-xs text-foreground">
                      文件: {item.fileName} ({item.bytes ?? 0} bytes)
                    </div>
                  ) : null}
                  {item.reason ? (
                    <div className="text-xs text-muted-foreground">原因：{item.reason}</div>
                  ) : null}
                </div>
              );
            }

            if (item.kind === 'cursor') {
              return (
                <div
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-dashed border-primary/40 bg-primary/5 px-2.5 py-1.5 text-xs"
                >
                  <span className="flex items-center gap-1.5 text-muted-foreground">
                    <GitFork className="size-3 text-primary" />
                    <span className="font-mono">Cursor: {item.cursorId}</span>
                    {item.label ? <span>· {item.label}</span> : null}
                  </span>
                  {canFork && item.forkable && onForkAtCursor ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => onForkAtCursor(item.cursorId)}
                    >
                      <GitFork className="size-3" /> 从此节点 Fork 重放
                    </Button>
                  ) : null}
                </div>
              );
            }

            return (
              <div key={item.id} className="flex flex-wrap items-center justify-between gap-2 px-1 py-0.5 text-[11px] text-muted-foreground">
                <div className="flex items-center gap-2">
                  <Badge
                    className={
                      item.tone === 'ok'
                        ? 'status-badge-ok'
                        : item.tone === 'warn'
                          ? 'status-badge-warn'
                          : item.tone === 'danger'
                            ? 'status-badge-danger'
                            : ''
                    }
                    variant={item.tone && item.tone !== 'neutral' ? 'default' : 'outline'}
                  >
                    {item.badge}
                  </Badge>
                  <span className="break-all">{mapText(item.summary)}</span>
                </div>
                <span>{formatClock(item.ts)}</span>
              </div>
            );
          })}
          </div>
        </ScrollArea>

        {!isFollowing && items.length > 0 ? (
          <Button
            type="button"
            size="xs"
            variant="secondary"
            onClick={() => jumpToLatest('smooth')}
            className="absolute right-4 bottom-3 z-10 border border-border/80 shadow-md"
          >
            <ArrowDown className="size-3.5" />
            {unseenCount > 0 ? `${unseenCount} 条新消息 · 回到底部` : '回到最新'}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
