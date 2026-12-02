'use client';

import { useCallback, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { DataTable } from '@/components/DataTable';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { apiFetch } from '@/lib/api';
import { useConnectionState, getConnectionSnapshot } from '@/lib/connection';
import { useCachedApiState } from '@/lib/use-cached-api-state';
import { useLiveSync } from '@/lib/use-live-sync';

const STATUS_LABELS = {
  candidate: '待判断',
  pending: '待执行',
  running: '执行中',
  sent: '已通知',
  cancelled: '已取消',
  expired: '已过期',
  failed: '执行失败',
} as const;

type TaskStatus = keyof typeof STATUS_LABELS;

interface ScheduledTask {
  readonly id: string;
  readonly scopeId: string;
  readonly userId: string | number;
  readonly title: string;
  readonly dueAt: number | null;
  readonly suggestedDueAt: number | null;
  readonly status: TaskStatus;
  readonly updatedAt: number;
  readonly evidence?: string | null;
}

interface ScheduledTasksResponse {
  readonly tasks: readonly ScheduledTask[];
}

const TASKS_PATH = '/api/scheduled-tasks';
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

export default function ScheduledTasksPage() {
  const { version } = useConnectionState();
  const [data] = useCachedApiState<ScheduledTasksResponse>(TASKS_PATH);
  const [status, setStatus] = useState('all');
  const [search, setSearch] = useState('');
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState<{ version: number; message: string } | null>(null);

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

  const query = search.trim().toLowerCase();
  const rows = (data?.tasks ?? []).filter(task =>
    (status === 'all' || task.status === status) &&
    [task.title, task.scopeId, String(task.userId)].some(value => value.toLowerCase().includes(query)),
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <Input
          aria-label="搜索定时任务"
          placeholder="搜索任务、群号或成员"
          value={search}
          onChange={event => setSearch(event.target.value)}
          className="min-w-48 flex-1 sm:max-w-xs"
        />
        <Select value={status} onValueChange={value => setStatus(value ?? 'all')}>
          <SelectTrigger aria-label="按状态筛选">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">全部状态</SelectItem>
            {Object.entries(STATUS_LABELS).map(([value, label]) => (
              <SelectItem key={value} value={value}>{label}</SelectItem>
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
        <p role="status" className="text-sm text-muted-foreground">正在加载定时任务…</p>
      ) : data ? (
        <DataTable
          fillHeight
          caption="定时任务列表"
          rows={rows}
          rowKey={row => row.id}
          emptyText={query || status !== 'all' ? '没有符合筛选条件的任务' : '暂无定时任务'}
          columns={[
            {
              key: 'title',
              label: '任务',
              render: row => (
                <div className="max-w-sm whitespace-normal break-words">
                  {row.title}
                  {row.evidence ? (
                    <details className="mt-1 text-xs font-normal text-muted-foreground">
                      <summary className="cursor-pointer">查看依据</summary>
                      <p className="mt-1 whitespace-pre-wrap">{row.evidence}</p>
                    </details>
                  ) : null}
                </div>
              ),
            },
            {
              key: 'scope',
              label: '群聊与成员',
              render: row => (
                <div className="font-mono text-xs">
                  <div>{row.scopeId}</div>
                  <div className="mt-1 text-muted-foreground">{row.userId}</div>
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
              label: '执行时间',
              render: row => row.status === 'candidate'
                ? row.suggestedDueAt == null ? '待确认时间' : `建议 ${dateFormat.format(row.suggestedDueAt)}`
                : row.dueAt !== null ? dateFormat.format(row.dueAt) : '未安排',
            },
            {
              key: 'updatedAt',
              label: '最近更新',
              render: row => dateFormat.format(row.updatedAt),
            },
            {
              key: 'actions',
              label: '操作',
              render: row => row.status === 'candidate' || row.status === 'pending' ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pendingId !== null}
                  onClick={() => void cancelTask(row.id)}
                >
                  {pendingId === row.id ? '取消中…' : '取消任务'}
                </Button>
              ) : null,
            },
          ]}
        />
      ) : null}
    </div>
  );
}
