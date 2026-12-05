'use client';

import Link from 'next/link';
import dynamic from 'next/dynamic';
import { Suspense, useState } from 'react';
import type {
  FirewallDecisionLogItem,
  FirewallPipelineSimulationResponse,
} from '@susuro/contracts';
import { ArrowRight, Bot, Contact, RotateCcw, Sparkles } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { SwitchField } from '@/components/ConfigFields';
import { JsonDialog } from '@/components/JsonDialog';
import {
  Timeline,
  TimelineContent,
  TimelineHeader,
  TimelineIndicator,
  TimelineItem,
  TimelineSeparator,
} from '@/components/reui/timeline';
import { FirewallDecisionsPanel } from '@/components/firewall/FirewallDecisionsPanel';
import { FirewallScopeSidebar } from '@/components/firewall/FirewallScopeSidebar';
import {
  traceStatusBadgeClass,
  traceStatusLabel,
} from '@/components/firewall/FirewallStageEditor';
import { contentMatchDirection } from '@/components/firewall/FirewallStageNav';
import { useFirewallScope } from '@/lib/use-firewall-scope';

const FirewallSimulatorPanel = dynamic(
  () => import('@/components/firewall/FirewallSimulatorPanel').then(module => module.FirewallSimulatorPanel),
  { loading: () => <Skeleton className="h-40" aria-label="正在加载防火墙仿真" role="status" /> },
);

function stageToneClass(tone?: 'default' | 'ok' | 'warn' | 'danger'): string {
  if (tone === 'ok') return 'status-badge-ok';
  if (tone === 'warn') return 'status-badge-warn';
  if (tone === 'danger') return 'status-badge-danger';
  return '';
}

const TIMELINE_ITEM_CLASS =
  'group-data-[orientation=vertical]/timeline:ms-10 group-data-[orientation=vertical]/timeline:not-last:pb-3';
const TIMELINE_CONTENT_GROUP_START_CLASS =
  'group-data-[orientation=vertical]/timeline:ms-10 group-data-[orientation=vertical]/timeline:not-last:pb-0';
const TIMELINE_SEPARATOR_CLASS =
  'top-4 bg-border group-data-[orientation=vertical]/timeline:h-[calc(100%-2rem)] group-data-[orientation=vertical]/timeline:translate-y-7';
const TIMELINE_INDICATOR_BASE_CLASS =
  'flex size-6 items-center justify-center text-[11px] font-semibold tabular-nums group-data-[orientation=vertical]/timeline:top-4';

function FirewallOverviewContent() {
  const {
    overview, scopeId: selectedScopeId, pipeline, error, syncState, selectScope,
    updateField: handleUpdateField, resetOverride: handleResetOverride,
    refreshOverview, refreshPipeline,
  } = useFirewallScope();
  const [simulationState, setSimulation] = useState<FirewallPipelineSimulationResponse | null>(null);
  const simulation = simulationState?.scopeId === selectedScopeId ? simulationState : null;
  const [inspectDialog, setInspectDialog] = useState<{ title: string; payload: unknown } | null>(null);

  const traceMap = new Map((simulation?.stages ?? []).map(t => [t.stageId, t]));
  const dirSummary = overview?.directorySummary;
  const qs = selectedScopeId ? `?scope=${encodeURIComponent(selectedScopeId)}` : '';
  const fw = pipeline?.effectiveFirewall ?? {};

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 @5xl/main:h-full">
      {error ? (
        <Alert variant="destructive" className="shrink-0">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 @5xl/main:grid-cols-12">
        {overview ? <FirewallScopeSidebar
          scopes={overview?.scopes ?? []}
          selectedId={selectedScopeId}
          onSelect={id => {
            setSimulation(null);
            selectScope(id);
          }}
        /> : (
          <Card className="@5xl/main:col-span-3">
            <CardHeader><CardTitle>策略作用域</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              {error ? <Button variant="outline" size="sm" onClick={() => void refreshOverview()}>重新加载</Button> : (
                <div role="status" aria-label="正在加载策略作用域" className="space-y-3">
                  <Skeleton className="h-10" />
                  <Skeleton className="h-12" />
                  <Skeleton className="h-12" />
                </div>
              )}
            </CardContent>
          </Card>
        )}

        <div className="flex min-h-0 flex-col gap-4 @5xl/main:col-span-9 @5xl/main:h-full">
          <Tabs defaultValue="timeline" className="flex min-h-0 flex-1 flex-col gap-4">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
              <TabsList>
                <TabsTrigger value="timeline">流程时间线</TabsTrigger>
                <TabsTrigger value="simulator">全链路仿真</TabsTrigger>
                <TabsTrigger value="decisions">
                  裁决记录 ({pipeline?.recentDecisions.length ?? 0})
                </TabsTrigger>
                <TabsTrigger value="switches">作用域开关</TabsTrigger>
              </TabsList>

              <div className="flex flex-wrap items-center gap-2">
                {pipeline?.scopeType !== 'global' && pipeline?.hasOverride ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void handleResetOverride()}
                  >
                    <RotateCcw className="size-3.5" aria-hidden="true" />
                    重置覆盖
                  </Button>
                ) : null}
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
              </div>
            </div>

            <TabsContent value="timeline" className="mt-0 flex min-h-0 flex-1 flex-col">
              <ScrollArea className="min-h-0 flex-1">
                {!pipeline ? (error ? (
                  <Button variant="outline" size="sm" onClick={() => void (selectedScopeId ? refreshPipeline() : refreshOverview())}>重新加载防火墙流程</Button>
                ) : (
                  <div aria-label="正在加载防火墙流程" role="status" className="space-y-3">
                    <Skeleton className="h-24" />
                    <Skeleton className="h-24" />
                    <Skeleton className="h-24" />
                  </div>
                )) : null}
                <Timeline defaultValue={-1} className="py-1 pr-1">
                  {(pipeline?.stages ?? []).map(stage => {
                    const trace = traceMap.get(stage.stageId);
                    const blocked = trace?.status === 'block';
                    const isSource = stage.kind === 'upstream';
                    const direction = contentMatchDirection(stage.stageId);
                    const startsContentGroup = stage.stageId === 'inbound_fulltext' || stage.stageId === 'outbound_fulltext';
                    const indicatorClass = !stage.isFirewallStage
                      ? 'border-dashed border-muted-foreground bg-muted text-muted-foreground'
                      : blocked
                        ? 'border-[var(--status-danger)] bg-[var(--status-danger-bg)] text-[var(--status-danger)]'
                        : stage.status === 'disabled'
                          ? 'border-muted-foreground/50 bg-muted text-muted-foreground'
                          : 'border-primary bg-primary text-primary-foreground';
                    const num = String(stage.order).padStart(2, '0');
                    const stageHref = `/firewall/${stage.stageId}${qs}`;

                    return (
                      <TimelineItem
                        key={stage.stageId}
                        step={stage.order}
                        className={startsContentGroup ? TIMELINE_CONTENT_GROUP_START_CLASS : TIMELINE_ITEM_CLASS}
                      >
                        <TimelineHeader>
                          <TimelineSeparator className={TIMELINE_SEPARATOR_CLASS} />
                          <TimelineIndicator className={`${TIMELINE_INDICATOR_BASE_CLASS} ${indicatorClass}`}>
                            {num}
                          </TimelineIndicator>
                        </TimelineHeader>
                        <TimelineContent className="w-full text-foreground">
                          <Card className={
                            !stage.isFirewallStage ? 'fw-downstream-card'
                              : startsContentGroup ? 'rounded-b-none'
                                : direction ? 'rounded-t-none border-t-0' : undefined
                          }>
                            {startsContentGroup ? (
                              <CardHeader>
                                <CardTitle className="text-xs text-muted-foreground">{direction}内容处理</CardTitle>
                              </CardHeader>
                            ) : null}
                            <CardContent className="flex flex-wrap items-center justify-between gap-3 py-3">
                              <div className="flex flex-col gap-1.5">
                                <div className="flex flex-wrap items-center gap-2">
                                  {isSource ? (
                                    <Contact className="size-4 text-muted-foreground" aria-hidden="true" />
                                  ) : stage.stageId === 'humanlike' ? (
                                    <Sparkles className="size-4 text-muted-foreground" aria-hidden="true" />
                                  ) : stage.kind === 'downstream' ? (
                                    <Bot className="size-4 text-muted-foreground" aria-hidden="true" />
                                  ) : null}
                                  <Link
                                    href={stageHref}
                                    className="text-sm font-semibold hover:underline"
                                  >
                                    {stage.title}
                                  </Link>
                                  {stage.hasOverride ? (
                                    <Badge variant="secondary" className="text-[10px]">
                                      独立覆写
                                    </Badge>
                                  ) : null}
                                  {stage.isFirewallStage ? (
                                    <Badge className={stage.enabled ? 'status-badge-ok text-[10px]' : 'status-badge-danger text-[10px]'}>
                                      {stage.enabled ? '运行中' : '停用'}
                                    </Badge>
                                  ) : null}
                                  {trace && !isSource ? (
                                    <Badge className={`text-[10px] ${traceStatusBadgeClass(trace.status)}`}>
                                      {traceStatusLabel(trace.status, trace.stageId)} · {trace.reason}
                                    </Badge>
                                  ) : null}
                                  {trace?.matches?.length ? (
                                    <Badge variant="outline" className="text-[10px]">
                                      命中 {trace.matches.length} 项
                                    </Badge>
                                  ) : null}
                                </div>

                                <div className="flex flex-wrap items-center gap-1.5">
                                  {isSource && dirSummary ? (
                                    <>
                                      <Badge variant="outline">群聊 {dirSummary.groupCount}</Badge>
                                      <Badge variant="outline">人员 {dirSummary.userCount}</Badge>
                                      <Badge variant="outline">好友 {dirSummary.friendCount}</Badge>
                                    </>
                                  ) : null}
                                  {stage.badges.map((b, idx) => (
                                    <Badge
                                      key={`${b.label}-${idx}`}
                                      variant="outline"
                                      className={`text-[11px] ${stageToneClass(b.tone)}`}
                                    >
                                      {b.label}: {b.value}
                                    </Badge>
                                  ))}
                                  {stage.stats.blocked > 0 ? (
                                    <Badge className="status-badge-danger text-[11px] tabular-nums">
                                      拦截 {stage.stats.blocked}
                                    </Badge>
                                  ) : null}
                                  {stage.stats.modified > 0 ? (
                                    <Badge className="status-badge-warn text-[11px] tabular-nums">
                                      改写 {stage.stats.modified}
                                    </Badge>
                                  ) : null}
                                </div>
                              </div>

                              <div className="flex flex-wrap items-center gap-2">
                                {isSource ? (
                                  <Button size="sm" variant="outline" render={<Link href="/entities" />} nativeButton={false}>
                                    检索与快捷配置
                                  </Button>
                                ) : stage.stageId === 'humanlike' ? (
                                  <Button size="sm" variant="outline" render={<Link href="/humanlike" />} nativeButton={false}>
                                    态势与日志
                                  </Button>
                                ) : stage.kind === 'downstream' ? (
                                  <Button size="sm" variant="outline" render={<Link href="/capabilities" />} nativeButton={false}>
                                    功用配置
                                  </Button>
                                ) : null}
                                <Button size="sm" variant="secondary" render={<Link href={stageHref} />} nativeButton={false}>
                                  {stage.editable ? '配置阶段' : '查看阶段'}
                                  <ArrowRight className="size-3.5" aria-hidden="true" />
                                </Button>
                              </div>
                            </CardContent>
                          </Card>
                        </TimelineContent>
                      </TimelineItem>
                    );
                  })}
                </Timeline>
              </ScrollArea>
            </TabsContent>

            <TabsContent value="simulator" className="mt-0 flex min-h-0 flex-1 flex-col">
              <ScrollArea className="min-h-0 flex-1">
                <FirewallSimulatorPanel
                  scopeId={selectedScopeId || 'global'}
                  result={simulation}
                  onResult={res => setSimulation(res)}
                  onInspectJson={(title, payload) => setInspectDialog({ title, payload })}
                />
              </ScrollArea>
            </TabsContent>

            <TabsContent value="decisions" className="mt-0 flex min-h-0 flex-1 flex-col">
              <ScrollArea className="min-h-0 flex-1">
                {pipeline ? <FirewallDecisionsPanel
                  decisions={pipeline?.recentDecisions ?? []}
                  onInspectItem={(item: FirewallDecisionLogItem) =>
                    setInspectDialog({ title: `裁决 (${item.stageId})`, payload: item })
                  }
                /> : <p role="status" className="text-sm text-muted-foreground">{error ? '暂时无法加载裁决记录' : '正在加载裁决记录…'}</p>}
              </ScrollArea>
            </TabsContent>

            <TabsContent value="switches" className="mt-0 flex min-h-0 flex-1 flex-col">
              <ScrollArea className="min-h-0 flex-1">
                {pipeline ? <Card>
                <CardHeader>
                  <CardTitle className="text-sm">防火墙总开关 ({pipeline?.label ?? selectedScopeId})</CardTitle>
                </CardHeader>
                <CardContent className="grid gap-3 sm:grid-cols-3">
                  <SwitchField
                    label="enabled"
                    checked={typeof fw.enabled === 'boolean' ? fw.enabled : true}
                    onChange={v => handleUpdateField('enabled', v, true)}
                  />
                  <SwitchField
                    label="inbound_enabled"
                    checked={typeof fw.inbound_enabled === 'boolean' ? fw.inbound_enabled : true}
                    onChange={v => handleUpdateField('inbound_enabled', v, true)}
                  />
                  <SwitchField
                    label="outbound_enabled"
                    checked={typeof fw.outbound_enabled === 'boolean' ? fw.outbound_enabled : true}
                    onChange={v => handleUpdateField('outbound_enabled', v, true)}
                  />
                </CardContent>
              </Card> : <p role="status" className="text-sm text-muted-foreground">{error ? '暂时无法加载作用域设置' : '正在加载作用域设置…'}</p>}
              </ScrollArea>
            </TabsContent>
          </Tabs>
        </div>
      </div>

      <JsonDialog
        open={Boolean(inspectDialog)}
        title={inspectDialog?.title ?? '详情'}
        payload={inspectDialog?.payload ?? null}
        onClose={() => setInspectDialog(null)}
      />
    </div>
  );
}

export default function FirewallPage() {
  return (
    <Suspense fallback={<div className="p-4 text-sm text-muted-foreground">加载中</div>}>
      <FirewallOverviewContent />
    </Suspense>
  );
}
