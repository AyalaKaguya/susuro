'use client';

import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  ConsoleStreamEvent,
  ConsoleStreamEventType,
  MessageTrafficResponse,
  OverviewResponse,
} from '@susuro/contracts';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { JsonDialog } from '@/components/JsonDialog';
import { SectionCards, SectionCardsSkeleton } from '@/components/section-cards';
import { apiFetch, buildSseUrl } from '@/lib/api';
import { getApiCacheScope } from '@/lib/api-cache';
import { useConnectionState } from '@/lib/connection';
import { subscribeRuntimeEvents } from '@/lib/live-events';
import { useCachedApiState } from '@/lib/use-cached-api-state';
import { useConfigEditor } from '@/lib/use-config-editor';
import { useLiveSync } from '@/lib/use-live-sync';

type EventFilter = 'all' | 'inbound' | 'outbound' | 'connection';
const TRAFFIC_PATH = '/api/overview/traffic';
const ChartAreaInteractive = dynamic(
  () => import('@/components/chart-area-interactive').then(module => module.ChartAreaInteractive),
  { loading: () => <Skeleton className="min-h-80 w-full" /> },
);

function eventBadgeProps(type: ConsoleStreamEventType): {
  variant: 'secondary' | 'outline';
  className?: string;
} {
  if (type === 'outbound' || type === 'connection') {
    return { variant: 'secondary', className: 'status-badge-ok' };
  }
  if (type === 'config') {
    return { variant: 'outline' };
  }
  return { variant: 'secondary' };
}

export default function OverviewPage() {
  const [data] = useCachedApiState<OverviewResponse>('/api/overview');
  const [traffic] = useCachedApiState<MessageTrafficResponse>(TRAFFIC_PATH);
  const [liveEvents, setLiveEvents] = useState<{ version: number; events: ConsoleStreamEvent[] } | null>(null);
  const [filter, setFilter] = useState<EventFilter>('all');
  const [inspectEvent, setInspectEvent] = useState<ConsoleStreamEvent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [trafficError, setTrafficError] = useState<{ version: number; message: string } | null>(null);
  const [tab, setTab] = useState<'status' | 'toml'>('status');
  const { authStatus, version } = useConnectionState();
  const config = useConfigEditor({ enabled: tab === 'toml' });

  const load = useCallback(async () => {
    const scope = getApiCacheScope();
    try {
      await apiFetch<OverviewResponse>('/api/overview', { reuseRecent: true });
      if (scope === getApiCacheScope()) setError(null);
    } catch (err) {
      if (scope === getApiCacheScope()) setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useLiveSync(load, {
    enabled: tab === 'status',
    eventTypes: ['connection', 'inbound', 'outbound', 'config', 'runtime'],
    intervalMs: 15_000,
  });

  const loadTraffic = useCallback(async () => {
    const scope = getApiCacheScope();
    if (!scope) return;
    try {
      await apiFetch<MessageTrafficResponse>(TRAFFIC_PATH);
      if (scope === getApiCacheScope()) setTrafficError(null);
    } catch (err) {
      if (scope === getApiCacheScope()) setTrafficError({ version: scope.version, message: err instanceof Error ? err.message : String(err) });
    }
  }, []);

  useLiveSync(loadTraffic, {
    enabled: tab === 'status',
    eventTypes: ['inbound', 'outbound', 'connection', 'runtime'],
    intervalMs: 15_000,
  });

  useEffect(() => {
    if (authStatus !== 'authenticated' || tab !== 'status') return;
    const sseUrl = buildSseUrl('/api/events');
    return subscribeRuntimeEvents(`${version}:${sseUrl}`, sseUrl, parsed => {
      setLiveEvents(previous => ({
        version,
        events: [parsed, ...(previous?.version === version ? previous.events.filter(x => x.id !== parsed.id) : [])].slice(0, 80),
      }));
    });
  }, [authStatus, tab, version]);

  const events = useMemo(() => {
    if (authStatus !== 'authenticated') return [];
    const recent = liveEvents?.version === version ? liveEvents.events : [];
    const unique = new Map((data?.recentEvents ?? []).map(event => [event.id, event]));
    for (const event of recent) unique.set(event.id, event);
    return [...unique.values()].sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, 80);
  }, [authStatus, data, liveEvents, version]);

  const filteredEvents = useMemo(
    () => (filter === 'all' ? events : events.filter(ev => ev.type === filter)),
    [events, filter],
  );
  const activeTrafficError = trafficError?.version === version ? trafficError.message : null;

  return (
    <Tabs
      value={tab}
      onValueChange={value => {
        if (value === 'status' || value === 'toml') setTab(value);
      }}
      className="flex min-h-0 flex-1 flex-col gap-4 @5xl/main:h-full"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <TabsList>
          <TabsTrigger value="status">运行态势</TabsTrigger>
          <TabsTrigger value="toml">全局 TOML</TabsTrigger>
        </TabsList>
      </div>

      {tab === 'status' && error ? (
        <Alert variant="destructive" className="shrink-0">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <TabsContent value="status" className="mt-0 flex flex-col gap-4">
        {data ? (
          <SectionCards data={data} />
        ) : !error ? (
          <SectionCardsSkeleton />
        ) : null}

        <div className="grid grid-cols-1 gap-4 @5xl/main:grid-cols-12">
          <div className="flex flex-col gap-2 @5xl/main:col-span-7">
            {activeTrafficError ? (
              <Alert variant="destructive">
                <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                  <span>无法刷新消息趋势。{activeTrafficError}</span>
                  <Button type="button" size="sm" variant="outline" onClick={() => void loadTraffic()}>重试</Button>
                </AlertDescription>
              </Alert>
            ) : null}
            {traffic ? <ChartAreaInteractive traffic={traffic} /> : !activeTrafficError ? (
              <Skeleton className="min-h-80 w-full" role="status" aria-label="正在加载消息趋势" />
            ) : null}
          </div>

          <Card className="flex flex-col @5xl/main:col-span-5">
            <CardHeader className="flex flex-wrap items-center justify-between gap-2 border-b pb-3">
              <CardTitle className="flex items-center gap-2">
                <span>实时事件</span>
                <Badge variant="secondary" className="tabular-nums">
                  {filteredEvents.length}
                </Badge>
              </CardTitle>
              <div className="flex flex-wrap items-center gap-2">
                <ToggleGroup
                  multiple={false}
                  value={[filter]}
                  onValueChange={val => {
                    const next = val[0] as EventFilter | undefined;
                    if (next) setFilter(next);
                  }}
                  variant="outline"
                  className="*:data-[slot=toggle-group-item]:px-2! *:data-[slot=toggle-group-item]:text-xs"
                >
                  <ToggleGroupItem value="all">全部</ToggleGroupItem>
                  <ToggleGroupItem value="inbound">入站</ToggleGroupItem>
                  <ToggleGroupItem value="outbound">出站</ToggleGroupItem>
                  <ToggleGroupItem value="connection">连接</ToggleGroupItem>
                </ToggleGroup>
                <Link href="/audit" className="text-xs text-primary underline-offset-4 hover:underline">
                  审计
                </Link>
              </div>
            </CardHeader>
            <CardContent className="flex-1 px-0 pb-0">
              {filteredEvents.length === 0 ? (
                <div className="flex h-[240px] items-center justify-center text-sm text-muted-foreground">
                  {!data && !error ? '正在读取事件…' : '暂无事件'}
                </div>
              ) : (
                <ScrollArea className="h-[276px]">
                  <ul className="divide-y divide-border">
                    {filteredEvents.map(row => {
                      const badge = eventBadgeProps(row.type);
                      return (
                        <li key={row.id}>
                          <button
                            type="button"
                            className="flex w-full items-start gap-2.5 px-4 py-2 text-left text-xs transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                            onClick={() => setInspectEvent(row)}
                          >
                            <span className="shrink-0 pt-0.5 font-mono text-[11px] text-muted-foreground tabular-nums">
                              {row.ts.slice(11, 19)}
                            </span>
                            <Badge
                              variant={badge.variant}
                              className={`shrink-0 text-[10px] ${badge.className ?? ''}`}
                            >
                              {row.type}
                            </Badge>
                            <span className="event-summary-clamp flex-1 text-foreground">
                              {row.summary}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </ScrollArea>
              )}
            </CardContent>
          </Card>
        </div>
      </TabsContent>

      <TabsContent value="toml" className="mt-0 flex min-h-0 flex-1 flex-col">
        <OverviewToml {...config} />
      </TabsContent>

      <JsonDialog
        open={Boolean(inspectEvent)}
        title="事件详情"
        payload={inspectEvent}
        onClose={() => setInspectEvent(null)}
      />
    </Tabs>
  );
}

function OverviewToml({ rawToml, syncState, errorMsg, draft, commitToml }: ReturnType<typeof useConfigEditor>) {
  return (
    <Card className="flex min-h-0 flex-1 flex-col">
      <CardHeader className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <CardTitle>susuro.toml</CardTitle>
        <Badge className={syncState === 'synced' ? 'status-badge-ok' : syncState === 'error' ? 'status-badge-danger' : 'status-badge-warn'}>
          {syncState === 'synced' ? '已同步' : syncState === 'error' ? '校验失败' : '同步中'}
        </Badge>
      </CardHeader>
      <CardContent className="flex min-h-0 flex-1 flex-col gap-3">
        {errorMsg ? <Alert variant="destructive"><AlertDescription>{errorMsg}</AlertDescription></Alert> : null}
        {draft ? (
          <Textarea
            className="code-editor min-h-0 flex-1 resize-none"
            aria-label="susuro.toml"
            value={rawToml}
            onChange={e => commitToml(e.target.value)}
            spellCheck={false}
          />
        ) : <Skeleton className="min-h-56 flex-1" />}
      </CardContent>
    </Card>
  );
}
