'use client';

import Link from 'next/link';
import { useCallback, useId, useState } from 'react';
import type {
  HumanlikeDecisionRow,
  HumanlikeDecisionsResponse,
  HumanlikeStatusResponse,
} from '@susuro/contracts';
import { DataTable } from '@/components/DataTable';
import { HumanlikeSettings } from '@/components/HumanlikeSettings';
import { JsonDialog } from '@/components/JsonDialog';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { apiFetch } from '@/lib/api';
import { useConnectionState } from '@/lib/connection';
import { useCachedApiState } from '@/lib/use-cached-api-state';
import { asObj, useConfigEditor } from '@/lib/use-config-editor';
import { useLiveSync } from '@/lib/use-live-sync';

const MODE_LABELS: Readonly<Record<string, string>> = {
  sleeping: '睡眠潜水',
  busy: '忙碌简短',
  lurking: '空闲潜伏',
  chatting: '活跃聊天',
  peeking: '热点看一眼',
  cooldown: '冷却期',
};

const BYPASS_LABELS: Readonly<Record<string, { label: string; className: string }>> = {
  l0_drop: { label: 'L0 已读不回', className: 'bg-muted text-muted-foreground' },
  l1_pool: { label: 'L1 短语池 (0 LLM)', className: 'status-badge-ok' },
  l2_fast_reply: { label: 'L2 Fast Reply 小模型', className: 'bg-sky-500/15 text-sky-700 dark:text-sky-300' },
  none: { label: '主模型 ACP', className: 'status-badge-warn' },
};

function MetricBar({ label, value, valueText }: { readonly label: string; readonly value: number; readonly valueText: string }) {
  const pct = Math.max(0, Math.min(100, Math.round(value * 100)));
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-xs">
        <span className="text-muted-foreground">{label}</span>
        <span className="font-mono tabular-nums">{valueText}</span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function HumanlikeContent() {
  const [tab, setTab] = useState<'status' | 'decisions' | 'config'>('status');
  const [date, setDate] = useState('');
  const [scopeFilter, setScopeFilter] = useState('');
  const [bypassFilter, setBypassFilter] = useState('');
  const [inspectRow, setInspectRow] = useState<HumanlikeDecisionRow | null>(null);
  const [error, setError] = useState<string | null>(null);

  const filterId = useId();
  const tableTitleId = useId();

  const qs = new URLSearchParams();
  if (date) qs.set('date', date);
  if (scopeFilter) qs.set('scopeId', scopeFilter);
  if (bypassFilter) qs.set('bypass', bypassFilter);
  const decisionsPath = qs.size ? `/api/humanlike/decisions?${qs}` : '/api/humanlike/decisions';

  const [statusData] = useCachedApiState<HumanlikeStatusResponse>('/api/humanlike/status');
  const [decisionsData] = useCachedApiState<HumanlikeDecisionsResponse>(decisionsPath);

  const {
    draft,
    syncState,
    errorMsg: configError,
    updateFields,
  } = useConfigEditor({ enabled: tab === 'config' });

  const syncStatus = useCallback(async () => {
    try {
      await apiFetch<HumanlikeStatusResponse>('/api/humanlike/status');
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const syncDecisions = useCallback(async () => {
    try {
      await apiFetch<HumanlikeDecisionsResponse>(decisionsPath);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [decisionsPath]);

  useLiveSync(syncStatus, {
    enabled: tab === 'status' || !statusData,
    eventTypes: ['config', 'runtime', 'inbound', 'outbound'],
    intervalMs: 15_000,
  });

  useLiveSync(syncDecisions, {
    enabled: tab === 'decisions',
    key: decisionsPath,
    eventTypes: ['inbound', 'outbound'],
    intervalMs: 15_000,
  });

  const summary = statusData?.todaySummary ?? { total: 0, l0_drop: 0, l1_pool: 0, l2_fast_reply: 0, none: 0 };
  const bypassCount = summary.l0_drop + summary.l1_pool + summary.l2_fast_reply;
  const savedRate = summary.total > 0 ? Math.round((bypassCount / summary.total) * 100) : 0;

  const dateItems = [
    { label: `最新 (${decisionsData?.selectedDate ?? '-'})`, value: '__latest__' },
    ...(decisionsData?.availableDates ?? []).map(d => ({ label: d, value: d })),
  ];
  const scopeItems = [
    { label: '全部群聊', value: '__all__' },
    ...(statusData?.scopes ?? []).map(s => ({
      label: s.groupName ? `${s.groupName} (${s.scopeId})` : s.scopeId,
      value: s.scopeId,
    })),
  ];
  const bypassItems = [
    { label: '全部出口', value: '__all__' },
    { label: 'L0 已读不回', value: 'l0_drop' },
    { label: 'L1 短语池 (0 LLM)', value: 'l1_pool' },
    { label: 'L2 Fast Reply 小模型', value: 'l2_fast_reply' },
    { label: '主模型 ACP', value: 'none' },
  ];

  return (
    <Tabs
      value={tab}
      onValueChange={v => setTab(v as 'status' | 'decisions' | 'config')}
      className="flex min-h-0 flex-1 flex-col gap-4 @5xl/main:h-full"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <TabsList>
          <TabsTrigger value="status">运行态势</TabsTrigger>
          <TabsTrigger value="decisions">决策日志</TabsTrigger>
          <TabsTrigger value="config">全局配置</TabsTrigger>
        </TabsList>
        <div className="flex flex-wrap items-center gap-2">
          {tab === 'config' ? (
            <Badge
              className={
                syncState === 'synced'
                  ? 'status-badge-ok'
                  : syncState === 'error'
                    ? 'status-badge-danger'
                    : 'status-badge-warn'
              }
            >
              {syncState === 'synced' ? '已同步' : syncState === 'error' ? '校验失败' : '同步中'}
            </Badge>
          ) : null}
          <Button nativeButton={false} variant="outline" size="sm" render={<Link href="/models" />}>
            模型列表配置
          </Button>
          <Button nativeButton={false} variant="outline" size="sm" render={<Link href="/firewall/humanlike?scope=global" />}>
            防火墙流程配置
          </Button>
        </div>
      </div>

      {error || configError ? (
        <Alert variant="destructive" className="shrink-0">
          <AlertDescription>{error || configError}</AlertDescription>
        </Alert>
      ) : null}

      <div className="grid shrink-0 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>群聊覆盖率</CardDescription>
            <CardTitle className="text-2xl tabular-nums">
              {statusData ? `${statusData.enabledGroupCount} / ${statusData.totalGroupCount}` : '—'}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            {statusData ? `全局默认：${statusData.globalEnabled ? '开启' : '关闭'} · 昵称「${statusData.botName}」` : '加载中…'}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription>L2 Fast Reply 模型</CardDescription>
            <CardTitle className="truncate text-base font-medium">
              {statusData?.fastReplyModel ?? statusData?.decisionFallbackModel ?? '回退主 ACP'}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            {statusData?.fastReplyProvider
              ? `Provider：${statusData.fastReplyProvider}`
              : '未单独指定 Fast Reply，可在「模型」页添加'}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription>今日主模型省流率</CardDescription>
            <CardTitle className="text-2xl tabular-nums">{savedRate}%</CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground tabular-nums">
            {`L0:${summary.l0_drop} · L1:${summary.l1_pool} · L2:${summary.l2_fast_reply}`}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription>今日主模型 ACP 命中</CardDescription>
            <CardTitle className="text-2xl tabular-nums">{summary.none}</CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground tabular-nums">
            {`今日累计拟人化决策 ${summary.total} 次`}
          </CardContent>
        </Card>
      </div>

      <TabsContent value="status" className="mt-0 flex min-h-0 flex-1 flex-col">
        {!statusData ? (
          error ? (
            <Card className="flex flex-col items-start gap-3 p-6 text-sm text-muted-foreground">
              <span>读取拟人化运行态势失败：{error}</span>
              <Button type="button" size="sm" variant="outline" onClick={() => void syncStatus()}>
                重新加载
              </Button>
            </Card>
          ) : (
            <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3" aria-label="正在加载拟人化状态" role="status">
              <Skeleton className="h-48" />
              <Skeleton className="h-48" />
              <Skeleton className="h-48" />
            </div>
          )
        ) : statusData.scopes.length === 0 ? (
          <Card className="p-6 text-sm text-muted-foreground">暂无已配置的 QQ 群会话。</Card>
        ) : (
          <ScrollArea className="min-h-0 flex-1">
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
              {statusData.scopes.map(scope => (
                <Card key={scope.scopeId}>
                  <CardHeader className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <CardTitle className="truncate text-base">
                        {scope.groupName ?? `群 ${scope.scopeId}`}
                      </CardTitle>
                      <CardDescription className="font-mono text-xs">{scope.scopeId}</CardDescription>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {scope.hasGroupOverride ? <Badge variant="outline">独立覆盖</Badge> : null}
                      <Badge className={scope.enabled ? 'status-badge-ok' : ''}>
                        {scope.enabled ? '已开启' : '已关闭'}
                      </Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <Badge variant="secondary">{MODE_LABELS[scope.mode] ?? scope.mode}</Badge>
                      <Badge variant="outline">风格：{scope.styleLabel}</Badge>
                      <Badge variant="outline">
                        看一眼：{scope.proactivePeekEnabled ? (scope.peekArmed ? '已武装' : '冷却中') : '关'}
                      </Badge>
                    </div>

                    <MetricBar label="精力 Energy" value={scope.energy} valueText={`${Math.round(scope.energy * 100)}%`} />
                    <MetricBar
                      label="情绪 Valence"
                      value={(scope.valence + 1) / 2}
                      valueText={scope.valence >= 0 ? `+${scope.valence.toFixed(2)}` : scope.valence.toFixed(2)}
                    />
                    <MetricBar
                      label="社交电量 Social Battery"
                      value={scope.socialBattery}
                      valueText={`${Math.round(scope.socialBattery * 100)}%`}
                    />

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2.5 text-xs text-muted-foreground">
                      <span className="tabular-nums">
                        今日主动：{scope.proactiveCountToday} / {scope.proactiveDailyBudget}
                      </span>
                      <span>
                        上次发言：{scope.lastSpokeAt > 0 ? new Date(scope.lastSpokeAt).toLocaleTimeString('zh-CN') : '尚未发言'}
                      </span>
                      <Button
                        nativeButton={false}
                        size="xs"
                        variant="outline"
                        render={<Link href={`/firewall/humanlike?scope=${encodeURIComponent(scope.scopeId)}`} />}
                      >
                        防火墙中配置
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          </ScrollArea>
        )}
      </TabsContent>

      <TabsContent value="decisions" className="mt-0 flex min-h-0 flex-1 flex-col">
        <Card className="flex min-h-0 flex-1 flex-col">
          <CardHeader className="shrink-0">
            <CardTitle id={tableTitleId}>拟人化决策日志</CardTitle>
            <CardDescription>每条触发的内部状态快照、仲裁意图、省流出口及可重放种子（所有 ID 已脱敏）。</CardDescription>
          </CardHeader>
          <CardContent className="flex min-h-0 flex-1 flex-col gap-4">
            <search>
              <form className="grid shrink-0 gap-3 sm:grid-cols-3 lg:max-w-3xl" onSubmit={e => e.preventDefault()}>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={`${filterId}-date`}>日期</Label>
                  <Select
                    items={dateItems}
                    value={date || '__latest__'}
                    onValueChange={v => {
                      if (v !== null) setDate(v === '__latest__' ? '' : v);
                    }}
                  >
                    <SelectTrigger id={`${filterId}-date`} className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {dateItems.map(item => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={`${filterId}-scope`}>群聊</Label>
                  <Select
                    items={scopeItems}
                    value={scopeFilter || '__all__'}
                    onValueChange={v => {
                      if (v !== null) setScopeFilter(v === '__all__' ? '' : v);
                    }}
                  >
                    <SelectTrigger id={`${filterId}-scope`} className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {scopeItems.map(item => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={`${filterId}-bypass`}>出口旁路</Label>
                  <Select
                    items={bypassItems}
                    value={bypassFilter || '__all__'}
                    onValueChange={v => {
                      if (v !== null) setBypassFilter(v === '__all__' ? '' : v);
                    }}
                  >
                    <SelectTrigger id={`${filterId}-bypass`} className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {bypassItems.map(item => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
              </form>
            </search>

            {!decisionsData ? (
              error ? (
                <div className="flex flex-col items-start gap-3 py-4 text-sm text-muted-foreground">
                  <span>读取决策日志失败：{error}</span>
                  <Button type="button" size="sm" variant="outline" onClick={() => void syncDecisions()}>
                    重新加载
                  </Button>
                </div>
              ) : (
                <div className="space-y-3" aria-label="正在加载决策日志" role="status">
                  <Skeleton className="h-10" />
                  <Skeleton className="h-32" />
                </div>
              )
            ) : (
              <DataTable
                fillHeight
                caption="拟人化决策日志"
                rowKey={(row, idx) => `${row.ts}-${row.seed}-${idx}`}
                rows={decisionsData.items}
                emptyText="暂无匹配的决策记录（群消息触发后将实时记录在此）"
                columns={[
                  {
                    key: 'ts',
                    label: '时间',
                    render: row => (
                      <span className="font-mono text-xs tabular-nums">
                        {new Date(row.ts).toLocaleTimeString('zh-CN')}
                      </span>
                    ),
                  },
                  {
                    key: 'scopeId',
                    label: '群聊',
                    render: row => <span className="font-mono text-xs">{row.scopeId}</span>,
                  },
                  {
                    key: 'trigger',
                    label: '触发 / 意图',
                    render: row => (
                      <span className="text-xs">
                        {row.triggerMode}
                        {row.intention ? <span className="text-muted-foreground"> · {row.intention}</span> : null}
                      </span>
                    ),
                  },
                  {
                    key: 'style',
                    label: '风格 / 档位',
                    render: row => (
                      <span className="inline-flex flex-wrap items-center gap-1.5">
                        <Badge variant="outline">{row.style}</Badge>
                        <Badge variant="secondary">{row.effort}</Badge>
                      </span>
                    ),
                  },
                  {
                    key: 'bypass',
                    label: '出口旁路',
                    render: row => {
                      const bypassMeta = BYPASS_LABELS[row.bypass] ?? BYPASS_LABELS.none!;
                      return <Badge className={bypassMeta.className}>{bypassMeta.label}</Badge>;
                    },
                  },
                  {
                    key: 'delay',
                    label: '延迟',
                    render: row => <span className="font-mono text-xs tabular-nums">{row.delayMs}ms</span>,
                  },
                  {
                    key: 'detail',
                    label: '详情',
                    render: row => (
                      <Button type="button" size="sm" variant="outline" onClick={() => setInspectRow(row)}>
                        JSON
                      </Button>
                    ),
                  },
                ]}
              />
            )}
          </CardContent>
        </Card>
      </TabsContent>

      <TabsContent value="config" className="mt-0 flex min-h-0 flex-1 flex-col">
        {draft ? (
          <ScrollArea className="min-h-0 flex-1">
            <div className="space-y-4">
              <Alert>
                <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                  <span>拟人化现已接入防火墙处理链路（第 11 阶段）。如需为单个群覆盖规则或核对上下游防火墙顺序，请前往防火墙流程页。</span>
                  <Button
                    nativeButton={false}
                    size="sm"
                    variant="outline"
                    render={<Link href="/firewall/humanlike?scope=global" />}
                  >
                    在防火墙流程中配置
                  </Button>
                </AlertDescription>
              </Alert>
              <HumanlikeSettings
                humanlike={asObj(draft.humanlike)}
                path={['humanlike']}
                updateFields={updateFields}
              />
            </div>
          </ScrollArea>
        ) : !configError ? (
          <Skeleton aria-label="正在加载拟人化全局配置" role="status" className="h-48" />
        ) : null}
      </TabsContent>

      <JsonDialog
        open={Boolean(inspectRow)}
        title="拟人化决策详情"
        payload={inspectRow}
        onClose={() => setInspectRow(null)}
      />
    </Tabs>
  );
}

export default function HumanlikePage() {
  const { version } = useConnectionState();
  return <HumanlikeContent key={version} />;
}
