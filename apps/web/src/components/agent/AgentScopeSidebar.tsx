'use client';

import type {
  AgentScopeRuntimeSnapshot,
  AgentSessionRecord,
  AgentWorkbenchOverviewResponse,
} from '@susuro/contracts';
import {
  Activity,
  GitFork,
  MessageSquarePlus,
  RefreshCw,
  Terminal,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ScrollArea } from '@/components/ui/scroll-area';

function kindLabel(kind: AgentSessionRecord['kind']): string {
  switch (kind) {
    case 'primary':
      return '主会话';
    case 'admin_isolated':
      return '管理员隔离';
    case 'ephemeral':
      return '临时会话';
    case 'scheduled':
      return '定时任务';
    case 'console_direct':
      return '独立直聊';
    case 'console_shadow':
      return '影子直聊';
    case 'replay_fork':
      return 'Fork 重放';
  }
}

export function AgentScopeSidebar({
  overview,
  selectedScopeId,
  selectedSessionId,
  sessions,
  discovering,
  onSelectScope,
  onSelectSession,
  onNewDirectChat,
  onRefreshDiscovery,
}: {
  readonly overview: AgentWorkbenchOverviewResponse | null;
  readonly selectedScopeId: string;
  readonly selectedSessionId: string;
  readonly sessions: readonly AgentSessionRecord[];
  readonly discovering: boolean;
  readonly onSelectScope: (scopeId: string) => void;
  readonly onSelectSession: (session: AgentSessionRecord) => void;
  readonly onNewDirectChat: () => void;
  readonly onRefreshDiscovery: () => void;
}) {
  const acp = overview?.acp;
  const scopes: readonly AgentScopeRuntimeSnapshot[] = overview?.scopes ?? [];

  return (
    <Card className="flex min-h-0 flex-col @5xl/main:col-span-3 @5xl/main:h-full">
      <CardHeader className="shrink-0 space-y-2 pb-3">
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-sm">
            <Terminal className="size-4 text-primary" />
            ACP 工作台
          </CardTitle>
          {acp ? (
            <Badge
              className={
                acp.state === 'ready'
                  ? 'status-badge-ok'
                  : acp.state === 'error'
                    ? 'status-badge-danger'
                    : 'status-badge-warn'
              }
            >
              {acp.state} · {acp.activeTurns} 轮
            </Badge>
          ) : null}
        </div>

        {acp ? (
          <div className="flex flex-wrap gap-1 text-[11px]">
            {acp.activeModel ? <Badge variant="outline">{acp.activeModel}</Badge> : null}
            {acp.capabilities.loadSession ? <Badge variant="secondary">load</Badge> : null}
            {acp.capabilities.forkSession ? <Badge variant="secondary">fork</Badge> : null}
            {acp.capabilities.listSessions ? <Badge variant="secondary">list</Badge> : null}
          </div>
        ) : null}

        <div className="flex gap-1.5">
          <Button type="button" size="sm" className="flex-1" onClick={onNewDirectChat}>
            <MessageSquarePlus className="size-3.5" />
            新建直聊
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={discovering}
            onClick={onRefreshDiscovery}
            title="从 ACP 发现历史会话"
          >
            <RefreshCw className={`size-3.5 ${discovering ? 'animate-spin' : ''}`} />
          </Button>
        </div>
      </CardHeader>

      <CardContent className="flex min-h-0 flex-1 flex-col gap-3 px-3 pb-3">
        <ScrollArea className="min-h-0 flex-1">
          <div className="space-y-4 pr-2">
            <div>
              <div className="mb-1.5 flex items-center justify-between px-1 text-[11px] font-medium text-muted-foreground">
                <span>作用域 ({scopes.length})</span>
                <span>点击切换监控</span>
              </div>
              <div className="space-y-1">
                {scopes.map(scope => {
                  const active = scope.scopeId === selectedScopeId;
                  return (
                    <button
                      key={scope.scopeId}
                      type="button"
                      onClick={() => onSelectScope(scope.scopeId)}
                      className={`w-full rounded-lg border px-2.5 py-2 text-left text-xs transition-colors ${
                        active
                          ? 'border-primary/50 bg-primary/10 text-foreground'
                          : 'border-transparent hover:border-border hover:bg-muted/50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex min-w-0 items-center gap-1.5 font-medium">
                          <span
                            className={`size-2 shrink-0 rounded-full ${
                              scope.busy
                                ? 'animate-pulse bg-amber-500'
                                : scope.hasPrimarySession
                                  ? 'bg-emerald-500'
                                  : 'bg-muted-foreground/40'
                            }`}
                          />
                          <span className="truncate">{scope.scopeLabel}</span>
                        </span>
                        {scope.busy ? (
                          <Activity className="size-3.5 shrink-0 animate-pulse text-amber-500" />
                        ) : null}
                      </div>
                      <div className="mt-1 flex flex-wrap gap-1 text-[10px] text-muted-foreground">
                        {scope.turnCount > 0 ? <span>{scope.turnCount} 轮</span> : null}
                        {scope.queueLength > 0 ? <Badge variant="secondary">队列 {scope.queueLength}</Badge> : null}
                        {scope.activeTaskCount > 0 ? <Badge className="status-badge-warn">异步 {scope.activeTaskCount}</Badge> : null}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <div className="mb-1.5 flex items-center justify-between px-1 text-[11px] font-medium text-muted-foreground">
                <span>相关会话 ({sessions.length})</span>
                <span>点击查看 / 回放</span>
              </div>
              {sessions.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border p-3 text-center text-xs text-muted-foreground">
                  暂无会话记录
                </div>
              ) : (
                <div className="space-y-1">
                  {sessions.map(session => {
                    const active = session.sessionId === selectedSessionId;
                    return (
                      <button
                        key={session.sessionId}
                        type="button"
                        onClick={() => onSelectSession(session)}
                        className={`w-full rounded-lg border px-2.5 py-2 text-left text-xs transition-colors ${
                          active
                            ? 'border-primary/50 bg-primary/10'
                            : 'border-border/50 hover:bg-muted/40'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="flex min-w-0 items-center gap-1 font-medium">
                            {session.parentSessionId ? <GitFork className="size-3 shrink-0 text-primary" /> : null}
                            <span className="truncate">
                              {session.title || `${kindLabel(session.kind)} · ${session.sessionId.slice(0, 8)}`}
                            </span>
                          </span>
                          {session.busy ? (
                            <Badge className="status-badge-warn text-[10px]">运行中</Badge>
                          ) : session.live ? (
                            <Badge className="status-badge-ok text-[10px]">在线</Badge>
                          ) : (
                            <Badge variant="outline" className="text-[10px]">历史</Badge>
                          )}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1 text-[10px] text-muted-foreground">
                          <Badge variant="secondary" className="text-[10px]">{kindLabel(session.kind)}</Badge>
                          {session.model ? <span className="truncate">{session.model}</span> : null}
                          <span>· {session.turnCount} 轮</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </ScrollArea>
      </CardContent>
    </Card>
  );
}
