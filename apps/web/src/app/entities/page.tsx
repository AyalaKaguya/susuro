'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  ConfigApiResponse,
  DirectoryOverviewResponse,
  FirewallScopePipelineResponse,
  MemberPersonaListItem,
} from '@susuro/contracts';
import { RefreshCw, Search, ShieldCheck, Sparkles } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { DataTable } from '@/components/DataTable';
import { AuthImage } from '@/components/personas/AuthImage';
import { MemberPersonaSheet } from '@/components/personas/MemberPersonaSheet';
import { apiFetch } from '@/lib/api';
import { getApiCacheScope } from '@/lib/api-cache';
import { useCachedApiState } from '@/lib/use-cached-api-state';
import { asArr, asObj, mergeEditableConfig } from '@/lib/use-config-editor';
import { useLiveSync } from '@/lib/use-live-sync';

const PAGE_SIZE_OPTIONS = [
  { value: '20', label: '20 / 页' },
  { value: '50', label: '50 / 页' },
  { value: '100', label: '100 / 页' },
  { value: '200', label: '200 / 页' },
] as const;
const FIREWALL_SCOPE_PATH = '/api/firewall/scopes/global';

function DirectoryTableSkeleton() {
  return (
    <div role="status" aria-label="正在读取名单" className="space-y-3">
      {[0, 1, 2, 3, 4].map(row => <Skeleton key={row} className="h-9 w-full" />)}
    </div>
  );
}

function formatClock(ts: number): string {
  if (!ts) return '-';
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function buildDirectoryQueryString(params: {
  q: string;
  groupPage: number;
  userPage: number;
  pageSize: number;
}): string {
  const qs = new URLSearchParams();
  if (params.q.trim()) qs.set('q', params.q.trim());
  qs.set('groupPage', String(params.groupPage));
  qs.set('userPage', String(params.userPage));
  qs.set('pageSize', String(params.pageSize));
  return qs.toString();
}

function DirectoryPaginationFooter({
  total,
  page,
  pageSize,
  onPageChange,
  onPageSizeChange,
}: {
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly onPageChange: (nextPage: number) => void;
  readonly onPageSizeChange: (nextSize: number) => void;
}) {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = Math.min(page, totalPages);

  return (
    <CardFooter className="shrink-0 flex-wrap justify-between gap-2 py-2.5">
      <span className="text-xs text-muted-foreground tabular-nums">
        共 {total} 条 · 第 {currentPage} / {totalPages} 页
      </span>
      <div className="flex items-center gap-2">
        <Select
          items={PAGE_SIZE_OPTIONS}
          value={String(pageSize)}
          onValueChange={val => {
            if (!val) return;
            const parsed = Number(val);
            if (Number.isFinite(parsed) && parsed > 0) {
              onPageSizeChange(parsed);
            }
          }}
        >
          <SelectTrigger size="sm" aria-label="每页条数">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end">
            <SelectGroup>
              {PAGE_SIZE_OPTIONS.map(opt => (
                <SelectItem key={opt.value} value={opt.value}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={currentPage <= 1}
            onClick={() => onPageChange(Math.max(1, currentPage - 1))}
          >
            上一页
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={currentPage >= totalPages}
            onClick={() => onPageChange(Math.min(totalPages, currentPage + 1))}
          >
            下一页
          </Button>
        </div>
      </div>
    </CardFooter>
  );
}

export default function EntitiesPage() {
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [groupPage, setGroupPage] = useState(1);
  const [userPage, setUserPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [syncing, setSyncing] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [directoryError, setDirectoryError] = useState<{ path: string; message: string } | null>(null);
  const [firewallError, setFirewallError] = useState<string | null>(null);
  const [personaError, setPersonaError] = useState<string | null>(null);
  const [editingPersona, setEditingPersona] = useState<{
    userId: number;
    displayName: string;
    scopeId?: string;
  } | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(prev => {
        if (prev === query) return prev;
        setGroupPage(1);
        setUserPage(1);
        return query;
      });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  const queryString = useMemo(
    () =>
      buildDirectoryQueryString({
        q: debouncedQuery,
        groupPage,
        userPage,
        pageSize,
      }),
    [debouncedQuery, groupPage, userPage, pageSize],
  );
  const directoryPath = `/api/directory?${queryString}`;
  const personasPath = debouncedQuery.trim()
    ? `/api/personas?q=${encodeURIComponent(debouncedQuery.trim())}`
    : '/api/personas';
  const [data, setData] = useCachedApiState<DirectoryOverviewResponse>(directoryPath);
  const [firewall, setFirewall] = useCachedApiState<FirewallScopePipelineResponse>(FIREWALL_SCOPE_PATH);
  const [personas] = useCachedApiState<MemberPersonaListItem[]>(personasPath);
  const globalFw = firewall?.effectiveFirewall;

  const load = useCallback(async () => {
    const scope = getApiCacheScope();
    try {
      await apiFetch<DirectoryOverviewResponse>(directoryPath);
      if (scope !== getApiCacheScope()) return;
      setDirectoryError(previous => previous?.path === directoryPath ? null : previous);
    } catch (err) {
      if (scope !== getApiCacheScope()) return;
      setDirectoryError({ path: directoryPath, message: err instanceof Error ? err.message : String(err) });
    }
  }, [directoryPath]);

  useLiveSync(load, {
    key: directoryPath,
    eventTypes: ['connection', 'inbound', 'config', 'runtime'],
    intervalMs: 15_000,
    minGapMs: 3_000,
  });

  const loadFirewall = useCallback(async () => {
    const scope = getApiCacheScope();
    try {
      await apiFetch<FirewallScopePipelineResponse>(FIREWALL_SCOPE_PATH);
      if (scope !== getApiCacheScope()) return;
      setFirewallError(null);
    } catch (err) {
      if (scope !== getApiCacheScope()) return;
      setFirewallError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useLiveSync(loadFirewall, { eventTypes: ['config'], intervalMs: 15_000, minGapMs: 3_000 });

  const loadPersonas = useCallback(async () => {
    const scope = getApiCacheScope();
    try {
      await apiFetch<MemberPersonaListItem[]>(personasPath);
      if (scope !== getApiCacheScope()) return;
      setPersonaError(null);
    } catch (err) {
      if (scope !== getApiCacheScope()) return;
      setPersonaError(err instanceof Error ? err.message : String(err));
    }
  }, [personasPath]);

  useLiveSync(loadPersonas, {
    key: personasPath,
    eventTypes: ['runtime', 'connection'],
    intervalMs: 15_000,
    minGapMs: 2_000,
  });

  const handleSync = async () => {
    const scope = getApiCacheScope();
    if (!scope) return;
    setSyncing(true);
    setError(null);
    try {
      const res = await apiFetch<DirectoryOverviewResponse & {
        groupsAdded: number;
        usersAdded: number;
      }>(`/api/directory/sync?${queryString}`, { method: 'POST' });
      if (scope !== getApiCacheScope()) return;
      setData(res);
      setNotice(`同步完成 (+${res.groupsAdded} 群 / +${res.usersAdded} 人员)`);
    } catch (err) {
      if (scope === getApiCacheScope()) setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncing(false);
    }
  };

  const toggleFirewallListId = async (field: string, id: number, label: string) => {
    const scope = getApiCacheScope();
    if (!scope || !globalFw) return;
    const key = `${field}:${id}`;
    setBusyKey(key);
    setError(null);
    try {
      const current = Array.isArray(globalFw[field]) ? (globalFw[field] as number[]) : [];
      const exists = current.includes(id);
      const next = exists ? current.filter(x => x !== id) : [...current, id];
      const updated = await apiFetch<FirewallScopePipelineResponse>(FIREWALL_SCOPE_PATH, {
        method: 'PUT',
        body: JSON.stringify({ [field]: next }),
      });
      if (scope !== getApiCacheScope()) return;
      setFirewall(updated);
      setNotice(`${exists ? '已移出' : '已加入'} ${label}: ${id}`);
      await load();
    } catch (err) {
      if (scope === getApiCacheScope()) setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const toggleConfiguredGroup = async (groupId: number) => {
    const scope = getApiCacheScope();
    if (!scope) return;
    const key = `qq_group_ids:${groupId}`;
    setBusyKey(key);
    setError(null);
    try {
      const cfgRes = await apiFetch<ConfigApiResponse>('/api/config');
      if (scope !== getApiCacheScope()) return;
      const editable = mergeEditableConfig(cfgRes.parsed, cfgRes.effective);
      const qq = asObj(editable.qq);
      const currentGroups = asArr<number>(qq.group_ids);
      const currentReadOnly = asArr<number>(qq.read_only_group_ids);
      const exists = currentGroups.includes(groupId);
      const nextGroups = exists ? currentGroups.filter(id => id !== groupId) : [...currentGroups, groupId];
      const nextReadOnly = exists ? currentReadOnly.filter(id => id !== groupId) : currentReadOnly;
      await apiFetch<ConfigApiResponse>('/api/config', {
        method: 'PUT',
        body: JSON.stringify({
          preserveGatewayModels: true,
          config: {
            ...editable,
            qq: {
              ...qq,
              group_ids: nextGroups,
              read_only_group_ids: nextReadOnly,
            },
          },
        }),
      });
      if (scope !== getApiCacheScope()) return;
      setNotice(`${exists ? '已取消纳管群' : '已纳管群'}: ${groupId}`);
      await load();
    } catch (err) {
      if (scope === getApiCacheScope()) setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const groups = data?.groups ?? [];
  const users = data?.users ?? [];
  const totalGroups = data?.totalGroups ?? groups.length;
  const totalUsers = data?.totalUsers ?? users.length;
  const activeGroupPage = data?.groupPage ?? groupPage;
  const activeUserPage = data?.userPage ?? userPage;
  const activePageSize = data?.pageSize ?? pageSize;
  const readError = directoryError?.path === directoryPath ? directoryError.message : null;
  const message = error ?? readError ?? (firewallError && `防火墙配置加载失败：${firewallError}`) ?? (personaError && `人设库加载失败：${personaError}`);
  const directoryLoading = !data && !readError;
  const personaRows = personas ?? [];
  const personasLoading = !personas && !personaError;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 @5xl/main:h-full">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline">00 消息源</Badge>
          {data ? (
            <>
              <Badge variant="secondary" className="tabular-nums">群聊 {data.summary.groupCount}</Badge>
              <Badge variant="secondary" className="tabular-nums">人员 {data.summary.userCount}</Badge>
              <Badge className="status-badge-ok tabular-nums">好友 {data.summary.friendCount}</Badge>
            </>
          ) : directoryLoading ? <Skeleton className="h-5 w-44" /> : null}
          {data?.summary.lastSyncedAt ? (
            <Badge variant="outline" className="font-mono text-[11px] tabular-nums">
              {formatClock(data.summary.lastSyncedAt)}
            </Badge>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={syncing}
            onClick={() => void handleSync()}
          >
            <RefreshCw className={`size-3.5 ${syncing ? 'animate-spin' : ''}`} aria-hidden="true" />
            同步名单
          </Button>
          <Button size="sm" variant="secondary" render={<Link href="/firewall" />} nativeButton={false}>
            <ShieldCheck className="size-3.5" aria-hidden="true" />
            进入防火墙
          </Button>
        </div>
      </div>

      {message ? (
        <Alert variant="destructive" className="shrink-0">
          <AlertDescription>{message}</AlertDescription>
        </Alert>
      ) : null}
      {notice ? (
        <Alert className="status-alert-ok shrink-0">
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      ) : null}

      <div className="relative max-w-sm shrink-0">
        <Search
          className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden="true"
        />
        <Input
          type="search"
          className="pl-8"
          aria-label="搜索群号、QQ、昵称或备注"
          placeholder="搜索群号 / QQ / 昵称 / 备注"
          value={query}
          onChange={e => setQuery(e.target.value)}
        />
      </div>

      <Tabs defaultValue="groups" className="flex min-h-0 flex-1 flex-col gap-3">
        <TabsList className="shrink-0">
          <TabsTrigger value="groups" className="tabular-nums">群聊{data ? ` (${totalGroups})` : ''}</TabsTrigger>
          <TabsTrigger value="users" className="tabular-nums">人员{data ? ` (${totalUsers})` : ''}</TabsTrigger>
          <TabsTrigger value="personas" className="tabular-nums">人设库{personas ? ` (${personaRows.length})` : ''}</TabsTrigger>
        </TabsList>

        <TabsContent value="groups" className="mt-0 flex min-h-0 flex-1 flex-col">
          <Card className="flex min-h-0 flex-1 flex-col">
            <CardHeader className="shrink-0">
              <CardTitle className="text-sm">群聊名单</CardTitle>
            </CardHeader>
            <CardContent className="flex min-h-0 flex-1 flex-col">
              {directoryLoading ? <DirectoryTableSkeleton /> : <DataTable
                fillHeight
                caption="接触过的群聊"
                rowKey={row => String(row.groupId)}
                rows={groups}
                emptyText="暂无群聊"
                columns={[
                  {
                    key: 'groupId',
                    label: '群号',
                    render: row => <span className="font-mono text-xs tabular-nums">{row.groupId}</span>,
                  },
                  {
                    key: 'groupName',
                    label: '名称',
                    render: row => <span className="font-medium">{row.groupName}</span>,
                  },
                  {
                    key: 'members',
                    label: '成员',
                    render: row => (
                      <span className="tabular-nums">{row.memberCount ?? '-'}</span>
                    ),
                  },
                  {
                    key: 'messages',
                    label: '观察消息',
                    render: row => <span className="tabular-nums">{row.messageCount}</span>,
                  },
                  {
                    key: 'status',
                    label: '状态',
                    render: row => (
                      <div className="flex flex-wrap gap-1">
                        {row.isConfigured ? (
                          <Badge className="status-badge-ok text-[10px]">已纳管</Badge>
                        ) : (
                          <Badge variant="outline" className="text-[10px]">未纳管</Badge>
                        )}
                        {row.isBlocked ? (
                          <Badge className="status-badge-danger text-[10px]">已拦截</Badge>
                        ) : null}
                        {row.isPrivateSourceAllowed ? (
                          <Badge variant="secondary" className="text-[10px]">允许群临时私聊</Badge>
                        ) : null}
                      </div>
                    ),
                  },
                  {
                    key: 'actions',
                    label: '准入与防火墙操作',
                    render: row => (
                      <div className="flex flex-wrap gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant={row.isConfigured ? 'default' : 'outline'}
                          disabled={busyKey === `qq_group_ids:${row.groupId}`}
                          onClick={() => void toggleConfiguredGroup(row.groupId)}
                        >
                          {row.isConfigured ? '取消纳管' : '+纳管群'}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant={row.isAllowed ? 'secondary' : 'outline'}
                          disabled={!globalFw || busyKey === `allowed_groups:${row.groupId}`}
                          onClick={() => void toggleFirewallListId('allowed_groups', row.groupId, 'allowed_groups')}
                        >
                          {row.isAllowed ? '移出允许群' : '+允许群'}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant={row.isBlocked ? 'destructive' : 'outline'}
                          disabled={!globalFw || busyKey === `blocked_groups:${row.groupId}`}
                          onClick={() => void toggleFirewallListId('blocked_groups', row.groupId, 'blocked_groups')}
                        >
                          {row.isBlocked ? '移出拦截群' : '+拦截群'}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant={row.isPrivateSourceAllowed ? 'secondary' : 'outline'}
                          disabled={!globalFw || busyKey === `private_allowed_groups:${row.groupId}`}
                          onClick={() =>
                            void toggleFirewallListId(
                              'private_allowed_groups',
                              row.groupId,
                              'private_allowed_groups',
                            )
                          }
                        >
                          {row.isPrivateSourceAllowed ? '移出临时私聊源' : '+群临时私聊源'}
                        </Button>
                      </div>
                    ),
                  },
                ]}
              />}
            </CardContent>
            {data ? <DirectoryPaginationFooter
              total={totalGroups}
              page={activeGroupPage}
              pageSize={activePageSize}
              onPageChange={setGroupPage}
              onPageSizeChange={size => {
                setPageSize(size);
                setGroupPage(1);
                setUserPage(1);
              }}
            /> : null}
          </Card>
        </TabsContent>

        <TabsContent value="users" className="mt-0 flex min-h-0 flex-1 flex-col">
          <Card className="flex min-h-0 flex-1 flex-col">
            <CardHeader className="shrink-0">
              <CardTitle className="text-sm">人员名单</CardTitle>
            </CardHeader>
            <CardContent className="flex min-h-0 flex-1 flex-col">
              {directoryLoading ? <DirectoryTableSkeleton /> : <DataTable
                fillHeight
                caption="接触过的人员"
                rowKey={row => String(row.userId)}
                rows={users}
                emptyText="暂无人员"
                columns={[
                  {
                    key: 'userId',
                    label: 'QQ',
                    render: row => <span className="font-mono text-xs tabular-nums">{row.userId}</span>,
                  },
                  {
                    key: 'name',
                    label: '名称',
                    render: row => (
                      <div className="flex flex-col">
                        <span className="font-medium">{row.displayName}</span>
                        {row.lastPreview ? (
                          <span className="max-w-xs truncate text-xs text-muted-foreground">
                            {row.lastPreview}
                          </span>
                        ) : null}
                      </div>
                    ),
                  },
                  {
                    key: 'groups',
                    label: '关联群',
                    render: row => (
                      <div className="flex flex-wrap gap-1">
                        {row.isFriend ? (
                          <Badge className="status-badge-ok text-[10px]">好友</Badge>
                        ) : null}
                        {row.groups.map(gid => (
                          <Badge key={gid} variant="outline" className="font-mono text-[10px] tabular-nums">
                            {gid}
                          </Badge>
                        ))}
                      </div>
                    ),
                  },
                  {
                    key: 'privateSubTypes',
                    label: '私聊来源',
                    render: row => (
                      <div className="flex flex-wrap gap-1">
                        {row.privateSubTypes.length > 0
                          ? row.privateSubTypes.map(st => (
                              <Badge key={st} variant="secondary" className="text-[10px]">
                                {st}
                              </Badge>
                            ))
                          : '-'}
                      </div>
                    ),
                  },
                  {
                    key: 'actions',
                    label: '防火墙快捷操作',
                    render: row => (
                      <div className="flex flex-wrap gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          aria-label={`人设（${row.displayName}）`}
                          onClick={() =>
                            setEditingPersona({
                              userId: row.userId,
                              displayName: row.displayName,
                              scopeId: row.groups.length === 1 ? String(row.groups[0]) : undefined,
                            })
                          }
                        >
                          <Sparkles className="size-3" aria-hidden="true" />
                          人设
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant={row.isBlocked ? 'destructive' : 'outline'}
                          disabled={!globalFw || busyKey === `blocked_users:${row.userId}`}
                          onClick={() => void toggleFirewallListId('blocked_users', row.userId, 'blocked_users')}
                        >
                          {row.isBlocked ? '移出黑名单' : '+黑名单'}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant={row.isPrivateAllowed ? 'secondary' : 'outline'}
                          disabled={!globalFw || busyKey === `private_allowed_users:${row.userId}`}
                          onClick={() =>
                            void toggleFirewallListId(
                              'private_allowed_users',
                              row.userId,
                              'private_allowed_users',
                            )
                          }
                        >
                          {row.isPrivateAllowed ? '移出私聊白名单' : '+私聊白名单'}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant={row.isPrivateBlocked ? 'destructive' : 'outline'}
                          disabled={!globalFw || busyKey === `private_blocked_users:${row.userId}`}
                          onClick={() =>
                            void toggleFirewallListId(
                              'private_blocked_users',
                              row.userId,
                              'private_blocked_users',
                            )
                          }
                        >
                          {row.isPrivateBlocked ? '移出私聊黑名单' : '+私聊黑名单'}
                        </Button>
                      </div>
                    ),
                  },
                ]}
              />}
            </CardContent>
            {data ? <DirectoryPaginationFooter
              total={totalUsers}
              page={activeUserPage}
              pageSize={activePageSize}
              onPageChange={setUserPage}
              onPageSizeChange={size => {
                setPageSize(size);
                setGroupPage(1);
                setUserPage(1);
              }}
            /> : null}
          </Card>
        </TabsContent>

        <TabsContent value="personas" className="mt-0 flex min-h-0 flex-1 flex-col">
          <Card className="flex min-h-0 flex-1 flex-col">
            <CardHeader className="shrink-0 flex-row items-center justify-between gap-2">
              <CardTitle className="text-sm">持久化成员人设库</CardTitle>
              <span className="text-xs text-muted-foreground">
                未设自定义人设的成员默认回退 QQ 头像；独立保存，不受 7 天沙箱清理影响。
              </span>
            </CardHeader>
            <CardContent className="flex min-h-0 flex-1 flex-col">
              {personasLoading ? <DirectoryTableSkeleton /> : <DataTable
                fillHeight
                caption="已配置的成员人设 Alt"
                rowKey={row => `${row.scopeKey}:${row.userId}`}
                rows={personaRows}
                emptyText="暂未配置自定义人设（可在「人员」列表或群聊「参与成员」中点击设置，也可直接在群里让苏苏洛记住）"
                columns={[
                  {
                    key: 'member',
                    label: '成员',
                    render: row => (
                      <div className="flex flex-col">
                        <span className="font-medium">{row.displayName}</span>
                        <span className="font-mono text-[11px] text-muted-foreground tabular-nums">{row.userId}</span>
                      </div>
                    ),
                  },
                  {
                    key: 'scope',
                    label: '作用域',
                    render: row => (
                      <Badge variant={row.scopeKind === 'group' ? 'secondary' : 'outline'} className="font-mono text-[11px]">
                        {row.scopeKind === 'global' ? '全局默认' : `群 ${row.scopeKey}`}
                      </Badge>
                    ),
                  },
                  {
                    key: 'preview',
                    label: '头像 / 人设对比',
                    render: row => (
                      <div className="flex items-center gap-2">
                        <AuthImage
                          src={row.avatarEndpoint}
                          alt={`${row.displayName} 的 QQ 头像`}
                          className="size-11 rounded border border-border object-cover bg-muted/20"
                          fallbackText="无头像"
                        />
                        <span className="text-xs text-muted-foreground" aria-hidden="true">→</span>
                        <AuthImage
                          src={row.imageEndpoint}
                          alt={`${row.displayName} 的人设参考图`}
                          className="size-11 rounded border border-border object-cover bg-muted/20"
                          fallbackText="仅文字"
                        />
                      </div>
                    ),
                  },
                  {
                    key: 'note',
                    label: '外貌文字补充',
                    render: row => (
                      <span className="line-clamp-2 max-w-xs text-xs text-muted-foreground">
                        {row.appearanceNote ?? '-'}
                      </span>
                    ),
                  },
                  {
                    key: 'updated',
                    label: '来源与更新时间',
                    render: row => (
                      <div className="flex flex-col text-xs text-muted-foreground">
                        <span>{row.updatedBySource === 'chat' ? '群聊对话' : '控制台'}</span>
                        <span className="font-mono text-[11px] tabular-nums">{formatClock(row.updatedAt)}</span>
                      </div>
                    ),
                  },
                  {
                    key: 'actions',
                    label: '操作',
                    render: row => (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        aria-label={`浏览与变更 ${row.displayName} 的${row.scopeKind === 'group' ? `群 ${row.scopeKey} ` : ''}人设`}
                        onClick={() =>
                          setEditingPersona({
                            userId: row.userId,
                            displayName: row.displayName,
                            scopeId: row.scopeKind === 'group' ? row.scopeKey : undefined,
                          })
                        }
                      >
                        浏览与变更
                      </Button>
                    ),
                  },
                ]}
              />}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <MemberPersonaSheet
        open={editingPersona !== null}
        onOpenChange={open => {
          if (!open) setEditingPersona(null);
        }}
        userId={editingPersona?.userId ?? null}
        displayName={editingPersona?.displayName}
        scopeId={editingPersona?.scopeId}
        onUpdated={() => {
          void loadPersonas();
        }}
      />
    </div>
  );
}
