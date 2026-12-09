'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentScopeRuntimeSnapshot } from '@susuro/contracts';
import {
  Activity,
  ArrowDown,
  Bot,
  Cpu,
  RotateCcw,
  Square,
  User,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ScrollArea } from '@/components/ui/scroll-area';
import { scrollToBottomAsync } from './scroll-utils';

function formatClock(ts: number | null): string {
  if (!ts) return '-';
  try {
    return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return '-';
  }
}

const CONTEXT_FOLLOW_THRESHOLD_PX = 64;

export function AgentContextInspector({
  runtime,
  busyAction,
  onCancelTurn,
  onResetPrimary,
  onStartShadowChat,
}: {
  readonly runtime: AgentScopeRuntimeSnapshot | null;
  readonly busyAction: boolean;
  readonly onCancelTurn: () => void;
  readonly onResetPrimary: () => void;
  readonly onStartShadowChat: () => void;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const isFollowingRef = useRef(true);
  const programmaticScrollRef = useRef(false);
  const scrollTokenRef = useRef(0);
  const cancelPendingScrollRef = useRef<(() => void) | null>(null);
  const prevScopeRef = useRef<string | null>(null);
  const [isFollowing, setIsFollowing] = useState(true);

  useEffect(() => {
    return () => {
      cancelPendingScrollRef.current?.();
      cancelPendingScrollRef.current = null;
    };
  }, []);

  const scopeId = runtime?.scopeId ?? '';
  const msgCount = runtime?.contextMessages.length ?? 0;
  const lastMsgSeq = msgCount > 0 ? runtime!.contextMessages[msgCount - 1]!.seq : 0;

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

  const jumpToLatest = useCallback(() => {
    isFollowingRef.current = true;
    setIsFollowing(true);
    void scrollToBottom('smooth').then(completed => {
      if (completed && isFollowingRef.current) {
        viewportRef.current?.focus({ preventScroll: true });
      }
    });
  }, [scrollToBottom]);

  const handleViewportScroll = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distance <= CONTEXT_FOLLOW_THRESHOLD_PX;
    if (programmaticScrollRef.current && !atBottom) return;
    if (isFollowingRef.current !== atBottom) {
      isFollowingRef.current = atBottom;
      setIsFollowing(atBottom);
    }
  }, []);

  useEffect(() => {
    if (prevScopeRef.current === scopeId) return;
    prevScopeRef.current = scopeId;
    isFollowingRef.current = true;
    setIsFollowing(true);
  }, [scopeId]);

  useEffect(() => {
    if (msgCount === 0 || !isFollowingRef.current) return;
    void scrollToBottom('auto');
    const raf = window.requestAnimationFrame(() => {
      if (isFollowingRef.current) void scrollToBottom('auto');
    });
    return () => window.cancelAnimationFrame(raf);
  }, [scopeId, msgCount, lastMsgSeq, scrollToBottom]);

  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (isFollowingRef.current) void scrollToBottom('auto');
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [scrollToBottom, msgCount]);

  if (!runtime) {
    return (
      <Card className="flex min-h-0 flex-col @5xl/main:col-span-3 @5xl/main:h-full">
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-sm">
            <Cpu className="size-4 text-primary" />
            上下文与状态检查
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
          选择左侧群聊或会话以检查上下文缓冲
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="flex min-h-0 flex-col @5xl/main:col-span-3 @5xl/main:h-full">
      <CardHeader className="shrink-0 space-y-2 pb-3">
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-sm">
            <Cpu className="size-4 text-primary" />
            上下文检查器
          </CardTitle>
          {runtime.busy ? (
            <Badge className="status-badge-warn gap-1">
              <Activity className="size-3 animate-pulse" /> 生成中
            </Badge>
          ) : runtime.hasPrimarySession ? (
            <Badge className="status-badge-ok">主会话在线</Badge>
          ) : (
            <Badge variant="outline">未激活</Badge>
          )}
        </div>

        <div className="rounded-lg border border-border/70 bg-muted/20 p-2.5 text-xs space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">主会话 ID</span>
            <span className="font-mono text-[11px] truncate max-w-[140px]">
              {runtime.primarySessionId ?? '未创建'}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">模型 / 思考</span>
            <span className="font-mono text-[11px]">
              {runtime.primaryModel ?? '默认'} / {runtime.primaryReasoningEffort ?? '默认'}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">绑定角色 / 轮数</span>
            <span>{runtime.primaryBoundRole ?? '-'} · {runtime.turnCount} 轮</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">队列 / 异步任务</span>
            <span>{runtime.queueLength} 排队 · {runtime.activeTaskCount} 异步</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">最近活跃</span>
            <span>{formatClock(runtime.lastUsedAt)}</span>
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {runtime.scopeType !== 'console' ? (
            <Button
              type="button"
              size="xs"
              variant="secondary"
              disabled={busyAction}
              onClick={onStartShadowChat}
            >
              基于此群影子直聊
            </Button>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busyAction || !runtime.busy}
            onClick={onCancelTurn}
          >
            <Square className="size-3" /> 中止
          </Button>
          <Button
            type="button"
            size="xs"
            variant="destructive"
            disabled={busyAction || !runtime.hasPrimarySession}
            onClick={onResetPrimary}
          >
            <RotateCcw className="size-3" /> 重置主会话
          </Button>
        </div>
      </CardHeader>

      <CardContent className="flex min-h-0 flex-1 flex-col gap-3 px-3 pb-3">
        {runtime.activeTasks.length > 0 ? (
          <div className="shrink-0 space-y-1">
            <div className="text-[11px] font-medium text-muted-foreground">
              后台异步任务 ({runtime.activeTasks.length})
            </div>
            {runtime.activeTasks.map(task => (
              <div key={task.taskId} className="rounded-md border border-amber-500/30 bg-amber-500/10 p-2 text-[11px]">
                <div className="flex items-center justify-between font-mono">
                  <span>{task.taskId}</span>
                  <span>{formatClock(task.startedAt)}</span>
                </div>
                <div className="mt-0.5 truncate text-foreground">{task.textPreview}</div>
              </div>
            ))}
          </div>
        ) : null}

        <div className="flex shrink-0 items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <span>ContextBuffer 窗口 ({runtime.contextMessages.length})</span>
          <div className="flex items-center gap-1.5">
            <span>已送入游标 #{runtime.primaryDeliveredSeq}</span>
            {!isFollowing && runtime.contextMessages.length > 0 ? (
              <Button type="button" size="xs" variant="secondary" onClick={jumpToLatest}>
                <ArrowDown className="size-3" /> 回到最新
              </Button>
            ) : null}
          </div>
        </div>

        <ScrollArea
          viewportRef={viewportRef}
          onViewportScroll={handleViewportScroll}
          className="min-h-0 flex-1 overflow-hidden rounded-lg border border-border/60 bg-muted/15 p-2"
        >
          {runtime.contextMessages.length === 0 ? (
            <div className="p-4 text-center text-xs text-muted-foreground">
              暂无内存上下文消息
            </div>
          ) : (
            <div ref={contentRef} className="space-y-1.5">
              {runtime.contextMessages.map(msg => (
                <div
                  key={msg.seq}
                  className={`rounded-md border px-2 py-1.5 text-[11px] ${
                    msg.deliveredToPrimary
                      ? 'border-border/50 bg-background/70'
                      : 'border-primary/35 bg-primary/5'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1 text-muted-foreground">
                    <span className="flex min-w-0 items-center gap-1 font-medium text-foreground">
                      {msg.role === 'assistant' ? <Bot className="size-3 shrink-0 text-primary" /> : <User className="size-3 shrink-0" />}
                      <span className="truncate">{msg.displayName || `u:${msg.userId}`}</span>
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      <Badge variant={msg.deliveredToPrimary ? 'outline' : 'secondary'} className="text-[9px]">
                        {msg.deliveredToPrimary ? '已入会话' : '待注入'}
                      </Badge>
                      <span className="font-mono text-[10px]">#{msg.seq}</span>
                    </div>
                  </div>
                  <div className="mt-1 break-words text-foreground/90">{msg.text}</div>
                </div>
              ))}
            </div>
          )}
        </ScrollArea>
      </CardContent>
    </Card>
  );
}
