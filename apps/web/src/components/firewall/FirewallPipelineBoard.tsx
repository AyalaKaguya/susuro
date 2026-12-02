'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import type {
  FirewallPipelineSimulationResponse,
  FirewallScopePipelineResponse,
  FirewallStageDescriptor,
  FirewallStageId,
} from '@susuro/contracts';
import { Bot, Brain, Contact, RotateCcw } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import {
  FirewallStageEditor,
  traceStatusBadgeClass,
  traceStatusLabel,
} from '@/components/firewall/FirewallStageEditor';
import { SHORT_STAGE_LABEL, contentMatchDirection } from '@/components/firewall/FirewallStageNav';
import { FirewallTraceMatches } from '@/components/firewall/FirewallSimulatorPanel';

export function FirewallPipelineBoard({
  pipeline,
  simulation,
  syncState,
  onUpdateField,
  onResetOverride,
}: {
  readonly pipeline: FirewallScopePipelineResponse;
  readonly simulation?: FirewallPipelineSimulationResponse | null;
  readonly syncState: 'synced' | 'syncing' | 'error';
  readonly onUpdateField: (key: string, value: unknown, immediate?: boolean) => void;
  readonly onResetOverride: () => void;
}) {
  const [openStages, setOpenStages] = useState<ReadonlySet<FirewallStageId>>(
    () => new Set<FirewallStageId>(['admission', 'outbound_fulltext']),
  );
  const stageRefs = useRef(new Map<FirewallStageId, HTMLElement>());

  const firewallStages = pipeline.stages.filter(s => s.isFirewallStage);
  const allExpanded = firewallStages.every(s => openStages.has(s.stageId));

  useEffect(() => {
    setOpenStages(new Set<FirewallStageId>(['admission', 'outbound_fulltext']));
  }, [pipeline.scopeId]);

  const traceByStage = new Map(
    (simulation?.stages ?? []).map(t => [t.stageId, t]),
  );

  const jumpToStage = (stage: FirewallStageDescriptor) => {
    if (stage.isFirewallStage) {
      setOpenStages(prev => {
        const next = new Set(prev);
        next.add(stage.stageId);
        return next;
      });
    }
    stageRefs.current.get(stage.stageId)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };

  const toggleAll = () => {
    if (allExpanded) {
      setOpenStages(new Set());
    } else {
      setOpenStages(new Set(firewallStages.map(s => s.stageId)));
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-expanded={allExpanded}
            onClick={toggleAll}
          >
            {allExpanded ? '收起全部' : '展开全部'}
          </Button>
          {pipeline.scopeType !== 'global' && pipeline.hasOverride ? (
            <Button type="button" size="sm" variant="outline" onClick={onResetOverride}>
              <RotateCcw className="size-3.5" aria-hidden="true" />
              重置覆盖
            </Button>
          ) : null}
        </div>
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

      <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-border bg-muted/25 p-2.5">
        {pipeline.stages.map(stage => {
          const trace = traceByStage.get(stage.stageId);
          const direction = contentMatchDirection(stage.stageId);
          return (
            <button
              key={stage.stageId}
              type="button"
              aria-label={direction ? `${direction}内容处理 ${stage.title}` : undefined}
              onClick={() => jumpToStage(stage)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs transition-colors ${
                stage.isFirewallStage
                  ? 'border border-border bg-card hover:bg-accent'
                  : 'border border-dashed border-foreground/30 bg-muted/50 hover:bg-muted'
              }`}
            >
              <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                {String(stage.order).padStart(2, '0')}
              </span>
              <span className="font-medium text-foreground">
                {SHORT_STAGE_LABEL[stage.stageId]}
              </span>
              {trace && stage.kind !== 'upstream' ? (
                <Badge className={`px-1.5 py-0 text-[10px] ${traceStatusBadgeClass(trace.status)}`}>
                  {traceStatusLabel(trace.status, trace.stageId)}
                </Badge>
              ) : stage.stats.blocked > 0 ? (
                <Badge className="status-badge-danger px-1 py-0 text-[10px] tabular-nums">
                  {stage.stats.blocked}
                </Badge>
              ) : null}
            </button>
          );
        })}
      </div>

      <section aria-label="防火墙阶段列表" className="space-y-2.5">
        {pipeline.stages.map(stage => {
          const trace = traceByStage.get(stage.stageId);

          if (stage.kind === 'upstream') {
            return (
              <article
                key={stage.stageId}
                ref={el => {
                  if (el) stageRefs.current.set(stage.stageId, el);
                  else stageRefs.current.delete(stage.stageId);
                }}
                className="fw-downstream-card flex flex-wrap items-center justify-between gap-3 p-4"
              >
                <div className="flex items-center gap-2">
                  <Contact className="size-4 text-muted-foreground" aria-hidden="true" />
                  <span className="font-mono text-xs text-muted-foreground tabular-nums">
                    {String(stage.order).padStart(2, '0')}
                  </span>
                  <span className="text-sm font-semibold text-foreground">{stage.title}</span>
                </div>
                <Button size="sm" variant="outline" render={<Link href="/entities" />} nativeButton={false}>
                  检索与快捷配置
                </Button>
              </article>
            );
          }

          if (stage.stageId === 'memory_ingest') {
            const memoryHref = pipeline.scopeType === 'global'
              ? '/memory'
              : `/memory?scope=${encodeURIComponent(pipeline.scopeId)}`;
            const memoryEnabled = pipeline.effectiveFirewall.memory_ingest_enabled !== false;
            return (
              <article
                key={stage.stageId}
                ref={el => {
                  if (el) stageRefs.current.set(stage.stageId, el);
                  else stageRefs.current.delete(stage.stageId);
                }}
                className="fw-downstream-card space-y-3 p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Brain className="size-4 text-primary" aria-hidden="true" />
                    <span className="font-mono text-xs text-muted-foreground tabular-nums">
                      {String(stage.order).padStart(2, '0')}
                    </span>
                    <span className="text-sm font-semibold text-foreground">{stage.title}</span>
                    <Badge variant="outline" className="text-[10px]">输入重写前采集 · 召回与待办可独立配置</Badge>
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                      <Switch
                        size="sm"
                        checked={memoryEnabled}
                        aria-label="启用防火墙记忆输入摄取"
                        onCheckedChange={checked => onUpdateField('memory_ingest_enabled', checked, true)}
                      />
                      <span className={memoryEnabled ? 'font-medium text-foreground' : undefined}>
                        {memoryEnabled ? '已启用' : '已关闭'}
                      </span>
                    </label>
                    {trace ? (
                      <Badge className={traceStatusBadgeClass(trace.status)}>
                        {traceStatusLabel(trace.status, trace.stageId)}
                      </Badge>
                    ) : null}
                    <Button size="sm" variant="outline" render={<Link href={memoryHref} />} nativeButton={false}>
                      打开记忆与图谱
                    </Button>
                  </div>
                </div>

                <div className="flex flex-wrap gap-2">
                  {stage.badges.map(b => (
                    <Badge
                      key={b.label}
                      variant="outline"
                      className={b.tone === 'ok' ? 'status-badge-ok' : b.tone === 'warn' ? 'status-badge-warn' : undefined}
                    >
                      {b.label}: {b.value}
                    </Badge>
                  ))}
                  <Badge variant="outline" className="tabular-nums">
                    摄取 {stage.stats.passed} · 跳过 {stage.stats.blocked}
                  </Badge>
                </div>
              </article>
            );
          }

          if (!stage.isFirewallStage) {
            return (
              <article
                key={stage.stageId}
                ref={el => {
                  if (el) stageRefs.current.set(stage.stageId, el);
                  else stageRefs.current.delete(stage.stageId);
                }}
                className="fw-downstream-card space-y-3 p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Bot className="size-4 text-muted-foreground" aria-hidden="true" />
                    <span className="font-mono text-xs text-muted-foreground tabular-nums">
                      {String(stage.order).padStart(2, '0')}
                    </span>
                    <span className="text-sm font-semibold text-foreground">{stage.title}</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {trace ? (
                      <Badge className={traceStatusBadgeClass(trace.status)}>
                        {traceStatusLabel(trace.status, trace.stageId)}
                      </Badge>
                    ) : null}
                    <Badge
                      className={
                        pipeline.agentDownstream.sessionBusy
                          ? 'status-badge-warn'
                          : 'status-badge-ok'
                      }
                    >
                      {pipeline.agentDownstream.sessionBusy
                        ? '思考中'
                        : pipeline.agentDownstream.hasPrimarySession
                          ? `会话 ${pipeline.agentDownstream.turnCount} 轮`
                          : '空闲'}
                    </Badge>
                  </div>
                </div>

                <div className="flex flex-wrap gap-2">
                  {stage.badges.map(b => (
                    <Badge
                      key={b.label}
                      variant="outline"
                      className={b.tone === 'ok' ? 'status-badge-ok' : b.tone === 'warn' ? 'status-badge-warn' : undefined}
                    >
                      {b.label}: {b.value}
                    </Badge>
                  ))}
                  <Badge variant="secondary">
                    工具 {pipeline.agentDownstream.allowedTools.length} · MCP{' '}
                    {pipeline.agentDownstream.allowedMcpServers.length}
                  </Badge>
                </div>
              </article>
            );
          }

          const isOpen = openStages.has(stage.stageId);
          return (
            <details
              key={stage.stageId}
              ref={el => {
                if (el) stageRefs.current.set(stage.stageId, el);
                else stageRefs.current.delete(stage.stageId);
              }}
              open={isOpen}
              onToggle={e => {
                const nextOpen = (e.currentTarget as HTMLDetailsElement).open;
                setOpenStages(prev => {
                  const has = prev.has(stage.stageId);
                  if (nextOpen === has) return prev;
                  const next = new Set(prev);
                  if (nextOpen) next.add(stage.stageId);
                  else next.delete(stage.stageId);
                  return next;
                });
              }}
              className="fw-stage-accordion"
            >
              <summary>
                <span className="fw-stage-title">
                  <span className="font-mono text-xs text-muted-foreground tabular-nums">
                    {String(stage.order).padStart(2, '0')}
                  </span>
                  <span className="text-sm font-medium text-foreground">{stage.title}</span>
                  {stage.hasOverride ? (
                    <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
                      独立
                    </Badge>
                  ) : null}
                </span>

                <span className="flex flex-wrap items-center gap-1.5">
                  {stage.badges.slice(0, 3).map(b => (
                    <Badge
                      key={b.label}
                      variant={b.tone && b.tone !== 'default' ? 'secondary' : 'outline'}
                      className={`px-1.5 py-0 text-[10px] ${
                        b.tone === 'ok'
                          ? 'status-badge-ok'
                          : b.tone === 'warn'
                            ? 'status-badge-warn'
                            : b.tone === 'danger'
                              ? 'status-badge-danger'
                              : ''
                      }`}
                    >
                      {b.label} {b.value}
                    </Badge>
                  ))}
                  <Badge variant="outline" className="px-1.5 py-0 text-[10px] tabular-nums">
                    {stage.stats.passed}/{stage.stats.blocked}/{stage.stats.modified}
                  </Badge>
                  {trace ? (
                    <Badge className={`px-1.5 py-0 text-[10px] ${traceStatusBadgeClass(trace.status)}`}>
                      {traceStatusLabel(trace.status, trace.stageId)}
                    </Badge>
                  ) : null}
                </span>
              </summary>

              <div className="space-y-3 border-t border-border p-4">
                {trace ? <FirewallTraceMatches trace={trace} /> : null}
                <FirewallStageEditor
                  key={pipeline.scopeId}
                  scopeId={pipeline.scopeId}
                  stageId={stage.stageId}
                  fw={pipeline.effectiveFirewall}
                  onUpdateField={onUpdateField}
                />
              </div>
            </details>
          );
        })}
      </section>
    </div>
  );
}
