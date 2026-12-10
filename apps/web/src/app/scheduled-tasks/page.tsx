'use client';

import { useCallback, useId, useState } from 'react';
import type { ScheduledTaskMode, ScheduledTasksResponse } from '@susuro/contracts';
import { RefreshCw, Trash2 } from 'lucide-react';
import { DataTable } from '@/components/DataTable';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { apiFetch } from '@/lib/api';
import { getConnectionSnapshot, useConnectionState } from '@/lib/connection';
import { useCachedApiState } from '@/lib/use-cached-api-state';
import { useLiveSync } from '@/lib/use-live-sync';

const STATUS_LABELS = {
  pending: '待执行',
  running: '执行中',
  sent: '已执行',
  cancelled: '已取消',
  expired: '已过期',
  failed: '执行失败',
} as const;

const MODE_LABELS: Record<ScheduledTaskMode, string> = {
  reminder: '纯提醒',
  agent_turn: 'Agent 执行',
};

const OVERRIDE_ITEMS = [
  { value: 'inherit', label: '继承全局' },
  { value: 'on', label: '强制开启' },
  { value: 'off', label: '强制关闭' },
] as const;

const SCOPE_TYPE_ITEMS = [
  { value: 'all', label: '全部会话' },
  { value: 'group', label: '群聊' },
  { value: 'private', label: '私聊' },
] as const;

const MODE_FILTER_ITEMS = [
  { value: 'all', label: '全部模式' },
  { value: 'reminder', label: '纯提醒' },
  { value: 'agent_turn', label: 'Agent 执行' },
] as const;

const STATUS_FILTER_ITEMS = [
  { value: 'all', label: '全部状态' },
  ...Object.entries(STATUS_LABELS).map(([value, label]) => ({ value, label })),
] as const;

const TASKS_PATH = '/api/scheduled-tasks';
const SETTINGS_PATH = '/api/scheduled-tasks/settings';
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

export default function ScheduledTasksPage() {
  const { version } = useConnectionState();
  const [data] = useCachedApiState<ScheduledTasksResponse>(TASKS_PATH);
  const [status, setStatus] = useState('all');
  const [modeFilter, setModeFilter] = useState<'all' | ScheduledTaskMode>('all');
  const [scopeTypeFilter, setScopeTypeFilter] = useState<'all' | 'group' | 'private'>('all');
  const [search, setSearch] = useState('');
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [savingScopeId, setSavingScopeId] = useState<string | null>(null);
  const [error, setError] = useState<{ version: number; message: string } | null>(null);
  const globalSwitchId = useId();
  const globalDescId = useId();

  const load = useCallback(async () => {
    try {
      await apiFetch<ScheduledTasksResponse>(TASKS_PATH);
      if (version === getConnectionSnapshot().version) setError(null);
    } catch (err) {
      if (version === getConnectionSnapshot().version) {
        setError({ version, message: err instanceof Error ? err.message : '无法读取定时任务' });
      }
    }
  }, [version]);

  useLiveSync(load, { eventTypes: ['scheduled_task'], intervalMs: 10_000 });

  const updateSetting = async (scopeId: string, enabled: boolean | null) => {
    setSavingScopeId(scopeId);
    try {
      await apiFetch(SETTINGS_PATH, {
        method: 'PUT',
        body: JSON.stringify({ scopeId, enabled }),
      });
      if (version === getConnectionSnapshot().version) await load();
    } catch (err) {
      if (version === getConnectionSnapshot().version) {
        setError({ version, message: err instanceof Error ? err.message : '无法更新定时任务开关' });
      }
    } finally {
      setSavingScopeId(null);
    }
  };

  const cancelTask = async (id: string) => {
    setPendingId(id);
    try {
      await apiFetch(`${TASKS_PATH}/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
      if (version === getConnectionSnapshot().version) await load();
    } catch (err) {
      if (version === getConnectionSnapshot().version) {
        setError({ version, message: err instanceof Error ? err.message : '无法取消任务' });
      }
    } finally {
      setPendingId(null);
    }
  };

  const removeTask = async (id: string) => {
    setPendingId(id);
    try {
      await apiFetch(`${TASKS_PATH}/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (version === getConnectionSnapshot().version) await load();
    } catch (err) {
      if (version === getConnectionSnapshot().version) {
        setError({ version, message: err instanceof Error ? err.message : '无法删除任务记录' });
      }
    } finally {
      setPendingId(null);
    }
  };

  const settings = data?.settings;
  const globalScope = settings?.scopes.find(item => item.scopeId === 'global');
  const childScopes = settings?.scopes.filter(item => item.scopeId !== 'global') ?? [];

  const query = search.trim().toLowerCase();
  const rows = (data?.tasks ?? []).filter(task => {
    const isPrivate = task.scopeId.startsWith('private:');
    if (status !== 'all' && task.status !== status) return false;
    if (modeFilter !== 'all' && task.mode !== modeFilter) return false;
    if (scopeTypeFilter === 'group' && isPrivate) return false;
    if (scopeTypeFilter === 'private' && !isPrivate) return false;
    if (!query) return true;
    return [task.title, task.prompt ?? '', task.cronExpr ?? '', task.scopeId, String(task.userId)].some(value =>
      value.toLowerCase().includes(query),
    );
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      {settings ? (
        <Card className="shrink-0">
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <CardTitle className="text-base">定时任务能力开关</CardTitle>
                <CardDescription id={globalDescId} className="mt-1">
                  控制 Agent 是否向群聊与私聊开放用户请求的定时提醒、周期 Cron 与 Agent 到点执行工具；变更后下一轮对话自动刷新生效。
                </CardDescription>
              </div>
              <div className="flex items-center gap-3 rounded-lg border border-border px-3 py-2">
                <Label htmlFor={globalSwitchId} className="cursor-pointer font-medium">
                  全局启用用户请求的定时任务
                </Label>
                <Switch
                  id={globalSwitchId}
                  aria-describedby={globalDescId}
                  checked={settings.globalEnabled}
                  disabled={savingScopeId !== null}
                  onCheckedChange={checked => void updateSetting('global', checked)}
                />
                {globalScope && !globalScope.available && globalScope.unavailableReason ? (
                  <Badge variant="outline" className="status-badge-warn">
                    {globalScope.unavailableReason}
                  </Badge>
                ) : null}
              </div>
            </div>
          </CardHeader>
          {childScopes.length > 0 ? (
            <CardContent className="pt-0">
              <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {childScopes.map(scope => {
                  const overrideValue = !scope.hasOverride ? 'inherit' : scope.enabled ? 'on' : 'off';
                  return (
                    <li
                      key={scope.scopeId}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-sm font-medium">{scope.label}</span>
                          <Badge
                            variant="outline"
                            className={
                              !scope.available ? 'status-badge-warn'
                              : scope.enabled ? 'status-badge-ok'
                              : undefined
                            }
                          >
                            {!scope.available ? '未就绪' : scope.enabled ? '已启用' : '已关闭'}
                          </Badge>
                        </div>
                        {scope.unavailableReason ? (
                          <p className="mt-0.5 truncate text-xs text-muted-foreground">
                            {scope.unavailableReason}
                          </p>
                        ) : null}
                      </div>
                      <Select
                        items={[...OVERRIDE_ITEMS]}
                        value={overrideValue}
                        disabled={savingScopeId !== null}
                        onValueChange={val => {
                          if (!val) return;
                          void updateSetting(scope.scopeId, val === 'inherit' ? null : val === 'on');
                        }}
                      >
                        <SelectTrigger aria-label={`${scope.label} 定时任务策略`} className="h-8 w-28 text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {OVERRIDE_ITEMS.map(opt => (
                            <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </li>
                  );
                })}
              </ul>
            </CardContent>
          ) : null}
        </Card>
      ) : null}

      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <Input
          aria-label="搜索定时任务"
          placeholder="搜索任务、指令、Cron、群号或成员"
          value={search}
          onChange={event => setSearch(event.target.value)}
          className="min-w-48 flex-1 sm:max-w-xs"
        />
        <Select items={[...SCOPE_TYPE_ITEMS]} value={scopeTypeFilter} onValueChange={value => setScopeTypeFilter((value ?? 'all') as 'all' | 'group' | 'private')}>
          <SelectTrigger aria-label="按会话类型筛选">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SCOPE_TYPE_ITEMS.map(opt => (
              <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select items={[...MODE_FILTER_ITEMS]} value={modeFilter} onValueChange={value => setModeFilter((value ?? 'all') as 'all' | ScheduledTaskMode)}>
          <SelectTrigger aria-label="按任务模式筛选">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {MODE_FILTER_ITEMS.map(opt => (
              <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select items={[...STATUS_FILTER_ITEMS]} value={status} onValueChange={value => setStatus(value ?? 'all')}>
          <SelectTrigger aria-label="按状态筛选">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STATUS_FILTER_ITEMS.map(opt => (
              <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
          <RefreshCw className="size-3.5" aria-hidden="true" />
          刷新
        </Button>
      </div>

      {error?.version === version ? (
        <Alert variant="destructive" className="shrink-0">
          <AlertDescription>{error.message}</AlertDescription>
        </Alert>
      ) : null}

      {!data && error?.version !== version ? (
        <p className="text-sm text-muted-foreground">正在加载定时任务…</p>
      ) : data ? (
        <DataTable
          fillHeight
          caption="定时任务列表"
          rows={rows}
          rowKey={row => row.id}
          emptyText={query || status !== 'all' || modeFilter !== 'all' || scopeTypeFilter !== 'all' ? '没有符合筛选条件的任务' : '暂无定时任务'}
          columns={[
            {
              key: 'title',
              label: '任务',
              render: row => (
                <div className="max-w-sm space-y-1 whitespace-normal break-words">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium">{row.title}</span>
                    <Badge variant={row.mode === 'agent_turn' ? 'default' : 'secondary'} className="text-[11px]">
                      {MODE_LABELS[row.mode] ?? row.mode}
                    </Badge>
                  </div>
                  {row.mode === 'agent_turn' && row.prompt && row.prompt !== row.title ? (
                    <p className="line-clamp-2 text-xs font-normal text-muted-foreground">{row.prompt}</p>
                  ) : null}
                  {row.result ? (
                    <p className="text-xs font-normal text-muted-foreground">结果：{row.result}</p>
                  ) : null}
                </div>
              ),
            },
            {
              key: 'scope',
              label: '会话与成员',
              render: row => {
                const isPrivate = row.scopeId.startsWith('private:');
                return (
                  <div className="font-mono text-xs">
                    <div className="flex items-center gap-1.5">
                      <Badge variant="outline" className="font-sans text-[11px]">
                        {isPrivate ? '私聊' : '群聊'}
                      </Badge>
                      <span>{isPrivate ? row.scopeId.slice('private:'.length) : row.scopeId}</span>
                    </div>
                    <div className="mt-1 text-muted-foreground">{row.userId}</div>
                  </div>
                );
              },
            },
            {
              key: 'schedule',
              label: '调度规则',
              render: row => (
                <div className="space-y-1 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="outline">{row.cronExpr ? '周期' : '一次性'}</Badge>
                    {row.cronExpr ? <code className="rounded bg-muted px-1 py-0.5 font-mono">{row.cronExpr}</code> : null}
                  </div>
                  <div className="text-muted-foreground">
                    {row.cronExpr ? `${row.timezone} · ` : ''}
                    已执行 {row.runCount}{row.maxRuns !== null ? `/${row.maxRuns}` : ''} 次
                  </div>
                </div>
              ),
            },
            {
              key: 'status',
              label: '状态',
              render: row => (
                <Badge
                  variant="outline"
                  className={
                    row.status === 'sent' ? 'status-badge-ok'
                    : row.status === 'failed' ? 'status-badge-danger'
                    : row.status === 'pending' || row.status === 'running' ? 'status-badge-warn'
                    : undefined
                  }
                >
                  {STATUS_LABELS[row.status] ?? row.status}
                </Badge>
              ),
            },
            {
              key: 'dueAt',
              label: '下次执行',
              render: row => (
                <div className="text-xs">
                  <div>{row.dueAt !== null ? dateFormat.format(row.dueAt) : '未安排'}</div>
                  {row.lastRunAt !== null ? (
                    <div className="mt-1 text-muted-foreground">上次 {dateFormat.format(row.lastRunAt)}</div>
                  ) : null}
                </div>
              ),
            },
            {
              key: 'updatedAt',
              label: '最近更新',
              render: row => <span className="text-xs">{dateFormat.format(row.updatedAt)}</span>,
            },
            {
              key: 'actions',
              label: '操作',
              render: row => row.status === 'pending' || row.status === 'running' ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label={`取消任务 ${row.title}`}
                  disabled={pendingId !== null}
                  onClick={() => void cancelTask(row.id)}
                >
                  {pendingId === row.id ? '取消中…' : '取消任务'}
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={`删除记录 ${row.title}`}
                  disabled={pendingId !== null}
                  onClick={() => void removeTask(row.id)}
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                  {pendingId === row.id ? '删除中…' : '删除记录'}
                </Button>
              ),
            },
          ]}
        />
      ) : null}
    </div>
  );
}
