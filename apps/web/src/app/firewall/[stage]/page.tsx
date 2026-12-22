'use client';

import Link from 'next/link';
import { Suspense, useMemo, useState } from 'react';
import { useParams } from 'next/navigation';
import type {
  FirewallDecisionLogItem,
  FirewallStageId,
} from '@susuro/contracts';
import { ArrowLeft, Bot, Brain, Contact, RotateCcw, Sparkles } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { AdmissionConfigCard } from '@/components/AdmissionConfigCard';
import { HumanlikeSettings } from '@/components/HumanlikeSettings';
import { JsonDialog } from '@/components/JsonDialog';
import { FirewallDecisionsPanel } from '@/components/firewall/FirewallDecisionsPanel';
import { FirewallStageEditor } from '@/components/firewall/FirewallStageEditor';
import { FirewallStageNav, SHORT_STAGE_LABEL, contentMatchDirection } from '@/components/firewall/FirewallStageNav';
import { asObj, useConfigEditor } from '@/lib/use-config-editor';
import { useFirewallScope } from '@/lib/use-firewall-scope';

function FirewallStageContent() {
  const params = useParams<{ stage: string }>();
  const rawStage = params?.stage ?? 'admission';
  const stageId: FirewallStageId = rawStage === 'outbound_content'
    ? 'outbound_fulltext'
    : Object.hasOwn(SHORT_STAGE_LABEL, rawStage)
      ? (rawStage as FirewallStageId)
      : 'admission';
  const {
    overview, scopeId, pipeline, error, syncState, selectScope, updateField: handleUpdateField,
    resetOverride: handleResetOverride, refreshOverview, refreshPipeline,
  } = useFirewallScope();
  const [inspectDecision, setInspectDecision] = useState<FirewallDecisionLogItem | null>(null);
  const {
    draft,
    syncState: configSyncState,
    errorMsg: configError,
    updateFields,
  } = useConfigEditor({ enabled: stageId === 'admission' || stageId === 'humanlike' });

  const effectiveSyncState = stageId === 'humanlike'
    ? configSyncState
    : stageId === 'admission' && configSyncState !== 'synced'
      ? configSyncState
      : syncState;

  const effectiveScope = scopeId || overview?.defaultScopeId || 'global';
  const currentDescriptor = pipeline?.scopeId === effectiveScope
    ? pipeline.stages.find(s => s.stageId === stageId)
    : undefined;

  const stageDecisions = useMemo(
    () => (pipeline?.recentDecisions ?? []).filter(d => d.stageId === stageId),
    [pipeline, stageId],
  );

  const scopeItems = (overview?.scopes ?? []).map(sc => ({ label: sc.label, value: sc.scopeId }));
  const direction = contentMatchDirection(stageId);
  const directory = overview?.directorySummary;
  const backHref = `/firewall?scope=${encodeURIComponent(effectiveScope)}`;

  return (
    <div className="flex flex-col gap-4">
      {error || configError ? (
        <Alert variant="destructive">
          <AlertDescription>{error || configError}</AlertDescription>
        </Alert>
      ) : null}

      {pipeline ? (
        <FirewallStageNav
          scopeId={effectiveScope}
          scopeLabel={pipeline.label}
          currentStageId={stageId}
          stages={pipeline.stages}
        />
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" render={<Link href={backHref} />} nativeButton={false}>
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            返回时间线
          </Button>
          <Select
            items={scopeItems}
            value={effectiveScope}
            onValueChange={v => {
              if (v !== null) selectScope(v);
            }}
          >
            <SelectTrigger aria-label="选择策略作用域" className="min-w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {scopeItems.map(sc => (
                  <SelectItem key={sc.value} value={sc.value}>
                    {sc.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
          {pipeline?.scopeId === effectiveScope && pipeline.scopeType !== 'global' && pipeline.hasOverride ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleResetOverride}
            >
              <RotateCcw className="size-3.5" aria-hidden="true" />
              重置作用域覆写
            </Button>
          ) : null}
        </div>

        <Badge
          className={
            effectiveSyncState === 'synced'
              ? 'status-badge-ok'
              : effectiveSyncState === 'error'
                ? 'status-badge-danger'
                : 'status-badge-warn'
          }
        >
          {effectiveSyncState === 'synced' ? '已同步' : effectiveSyncState === 'error' ? '校验失败' : '同步中'}
        </Badge>
      </div>

      <div className="flex flex-col gap-4">
        {stageId === 'admission' && draft ? (
          <AdmissionConfigCard title="接入层准入" draft={draft} updateFields={updateFields} />
        ) : stageId === 'admission' && !configError ? (
          <Skeleton className="h-32" role="status" aria-label="正在加载接入层准入设置" />
        ) : null}

        {!pipeline ? (error ? (
          <Button variant="outline" size="sm" className="self-start" onClick={() => void (scopeId ? refreshPipeline() : refreshOverview())}>重新加载阶段</Button>
        ) : <Skeleton className="h-40" role="status" aria-label="正在加载防火墙阶段" />) : null}

        {pipeline && currentDescriptor ? (
          <Card className={currentDescriptor.isFirewallStage ? '' : 'fw-downstream-card'}>
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2 text-base">
              <span className="font-mono text-xs text-muted-foreground tabular-nums">
                {String(currentDescriptor.order).padStart(2, '0')}
              </span>
              <span>{currentDescriptor.title}</span>
              {direction ? (
                <Badge variant="outline">{direction}内容处理</Badge>
              ) : null}
            </CardTitle>

            {currentDescriptor.isFirewallStage ? (
              <div className="flex flex-wrap items-center gap-1.5 tabular-nums">
                <Badge className="status-badge-ok">放行 {currentDescriptor.stats.passed}</Badge>
                <Badge className={currentDescriptor.stats.blocked ? 'status-badge-danger' : 'status-badge-ok'}>
                  拦截 {currentDescriptor.stats.blocked}
                </Badge>
                <Badge variant="outline">改写 {currentDescriptor.stats.modified}</Badge>
                <Badge variant="outline">标记 {currentDescriptor.stats.flagged}</Badge>
              </div>
            ) : null}
          </CardHeader>

          <CardContent>
            {currentDescriptor.kind === 'upstream' ? (
              <div className="flex flex-wrap items-center justify-between gap-3">
                {directory ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="outline">群聊 {directory.groupCount}</Badge>
                    <Badge variant="outline">人员 {directory.userCount}</Badge>
                    <Badge variant="outline">好友 {directory.friendCount}</Badge>
                  </div>
                ) : null}
                <Button size="sm" variant="outline" render={<Link href="/entities" />} nativeButton={false}>
                  <Contact className="size-3.5" aria-hidden="true" />
                  检索与快捷配置
                </Button>
              </div>
            ) : currentDescriptor.stageId === 'memory_ingest' ? (
              <div className="space-y-4">
                <p className="text-sm text-muted-foreground">
                  位于「08 协议匹配」之后、「10 群聊特定提示词 / 11 输入重写」之前。通过准入与内容安全检查的群聊消息可在重写前入库。可分别控制记忆摄取、自动梳理、主动召回和用户请求的定时提醒。
                </p>
                <FirewallStageEditor
                  key={`${effectiveScope}:memory_ingest`}
                  scopeId={effectiveScope}
                  stageId="memory_ingest"
                  fw={pipeline.effectiveFirewall}
                  onUpdateField={handleUpdateField}
                />
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap gap-1.5">
                    {currentDescriptor.badges.map(b => (
                      <Badge
                        key={b.label}
                        variant="outline"
                        className={b.tone === 'ok' ? 'status-badge-ok' : b.tone === 'warn' ? 'status-badge-warn' : undefined}
                      >
                        {b.label}: {b.value}
                      </Badge>
                    ))}
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    render={<Link href={pipeline.scopeType === 'global' ? '/memory' : `/memory?scope=${encodeURIComponent(effectiveScope)}`} />}
                    nativeButton={false}
                  >
                    <Brain className="size-3.5" aria-hidden="true" />
                    打开记忆与图谱
                  </Button>
                </div>
              </div>
            ) : currentDescriptor.stageId === 'humanlike' ? (
              <div className="space-y-4">
                <p className="text-sm text-muted-foreground">
                  入站检查通过后，显式 @ 和可触发的引用回复直接进入主 Agent。群聊拟人化负责合并其余触发并判断是否介入，选中的回合也由主 Agent 处理。回复须经过「14–17 输出处理与 DLP 检查」。
                </p>
                {pipeline.scopeType === 'private' ? (
                  <Alert>
                    <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                      <span>私聊直接进入主 Agent。合并防抖、概率静默、主动看一眼和多气泡切分适用于群聊。</span>
                      <Button type="button" size="sm" variant="outline" onClick={() => selectScope('global')}>
                        切换到全局默认配置
                      </Button>
                    </AlertDescription>
                  </Alert>
                ) : draft ? (
                  <HumanlikeSettings
                    key={`fw-hl-${effectiveScope}`}
                    humanlike={
                      pipeline.scopeType === 'global'
                        ? asObj(draft.humanlike)
                        : asObj(asObj(asObj(draft.groups)[effectiveScope]).humanlike)
                    }
                    inherited={pipeline.scopeType === 'global' ? undefined : asObj(draft.humanlike)}
                    path={pipeline.scopeType === 'global' ? ['humanlike'] : ['groups', effectiveScope, 'humanlike']}
                    updateFields={updateFields}
                  />
                ) : !configError ? (
                  <Skeleton className="h-48" role="status" aria-label="正在加载拟人化配置" />
                ) : null}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap gap-1.5">
                    {currentDescriptor.badges.map(b => (
                      <Badge
                        key={b.label}
                        variant="outline"
                        className={b.tone === 'ok' ? 'status-badge-ok' : b.tone === 'warn' ? 'status-badge-warn' : undefined}
                      >
                        {b.label}: {b.value}
                      </Badge>
                    ))}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button size="sm" variant="outline" render={<Link href="/humanlike" />} nativeButton={false}>
                      <Sparkles className="size-3.5" aria-hidden="true" />
                      打开拟人化态势与日志
                    </Button>
                  </div>
                </div>
              </div>
            ) : currentDescriptor.kind === 'downstream' ? (
              <div className="space-y-4">
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <div className="rounded-lg border border-border bg-background/70 p-3">
                    <div className="text-xs text-muted-foreground">preset</div>
                    <div className="mt-1 font-medium">{pipeline.agentDownstream.preset}</div>
                  </div>
                  <div className="rounded-lg border border-border bg-background/70 p-3">
                    <div className="text-xs text-muted-foreground">model</div>
                    <div className="mt-1 font-medium">{pipeline.agentDownstream.model}</div>
                  </div>
                  <div className="rounded-lg border border-border bg-background/70 p-3">
                    <div className="text-xs text-muted-foreground">reasoning_effort</div>
                    <div className="mt-1 font-medium">{pipeline.agentDownstream.reasoningEffort}</div>
                  </div>
                  <div className="rounded-lg border border-border bg-background/70 p-3">
                    <div className="text-xs text-muted-foreground">sandbox_mode</div>
                    <div className="mt-1 font-medium">{pipeline.agentDownstream.sandboxMode}</div>
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap gap-1.5">
                    <Badge variant="secondary">
                      轮次 {pipeline.agentDownstream.turnCount}
                    </Badge>
                    <Badge className={pipeline.agentDownstream.sessionBusy ? 'status-badge-warn' : 'status-badge-ok'}>
                      {pipeline.agentDownstream.sessionBusy ? '执行中' : '空闲'}
                    </Badge>
                  </div>
                  <Button size="sm" variant="outline" render={<Link href="/capabilities" />} nativeButton={false}>
                    <Bot className="size-3.5" aria-hidden="true" />
                    打开功用配置
                  </Button>
                </div>
              </div>
            ) : (
              <>
                {stageId === 'social_media' && effectiveScope !== 'global' && currentDescriptor.hasOverride && (
                  <Button variant="ghost" size="sm" className="mb-3" onClick={() => handleUpdateField('social_media_enabled', null, true)}>
                    <RotateCcw />仅恢复分享解析的继承设置
                  </Button>
                )}
                <FirewallStageEditor
                  key={`${effectiveScope}:${stageId}`}
                  scopeId={effectiveScope}
                  stageId={stageId}
                  fw={pipeline.effectiveFirewall}
                  onUpdateField={handleUpdateField}
                />
              </>
            )}
          </CardContent>
        </Card>
      ) : null}

        {currentDescriptor?.isFirewallStage ? (
          <FirewallDecisionsPanel
            decisions={stageDecisions}
            onInspectItem={item => setInspectDecision(item)}
          />
        ) : null}
      </div>

      <JsonDialog
        open={Boolean(inspectDecision)}
        title="裁决详情"
        payload={inspectDecision}
        onClose={() => setInspectDecision(null)}
      />
    </div>
  );
}

export default function FirewallStagePage() {
  return (
    <Suspense fallback={<div className="p-4 text-sm text-muted-foreground">加载中</div>}>
      <FirewallStageContent />
    </Suspense>
  );
}
