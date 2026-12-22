'use client';

import Link from 'next/link';
import type { FirewallStageDescriptor, FirewallStageId } from '@susuro/contracts';
import { Badge } from '@/components/ui/badge';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';

export const SHORT_STAGE_LABEL: Record<FirewallStageId, string> = {
  message_source: '上游',
  admission: '准入',
  user_blacklist: '黑白名单',
  inbound_fulltext: '全文匹配',
  inbound_semantic: '语义匹配',
  social_media: '社交解析',
  group_context: '上下文',
  protocol_match: '协议匹配',
  memory_ingest: '记忆',
  group_prompt: '群提示词',
  inbound_rewrite: '输入重写',
  humanlike: '拟人',
  agent_downstream: '下游',
  outbound_rewrite: '输出重写',
  outbound_fulltext: '全文匹配',
  outbound_semantic: '语义匹配',
  outbound_processing: '输出处理',
};

export function contentMatchDirection(stageId: FirewallStageId): '输入' | '输出' | undefined {
  if (stageId === 'inbound_fulltext' || stageId === 'inbound_semantic') return '输入';
  if (stageId === 'outbound_fulltext' || stageId === 'outbound_semantic') return '输出';
}

export function FirewallStageNav({
  scopeId,
  scopeLabel,
  currentStageId,
  stages,
}: {
  readonly scopeId: string;
  readonly scopeLabel: string;
  readonly currentStageId: FirewallStageId;
  readonly stages: readonly FirewallStageDescriptor[];
}) {
  const qs = `?scope=${encodeURIComponent(scopeId)}`;
  const currentStage = stages.find(s => s.stageId === currentStageId);
  const currentTitle = currentStage
    ? `${String(currentStage.order).padStart(2, '0')} ${currentStage.title}`
    : SHORT_STAGE_LABEL[currentStageId];

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Breadcrumb>
          <BreadcrumbList>
            <BreadcrumbItem>
              <BreadcrumbLink render={<Link href={`/firewall${qs}`} />}>防火墙</BreadcrumbLink>
            </BreadcrumbItem>
            <BreadcrumbSeparator />
            <BreadcrumbItem>
              <BreadcrumbPage>{currentTitle}</BreadcrumbPage>
            </BreadcrumbItem>
          </BreadcrumbList>
        </Breadcrumb>
        <Badge variant="outline">{scopeLabel}</Badge>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-border bg-muted/25 p-2">
        {stages.map(stage => {
          const active = stage.stageId === currentStageId;
          const direction = contentMatchDirection(stage.stageId);
          return (
            <Button
              key={stage.stageId}
              size="xs"
              variant={active ? 'default' : 'outline'}
              className={!active && !stage.isFirewallStage ? 'border-dashed' : undefined}
              render={<Link href={`/firewall/${stage.stageId}${qs}`} />}
              nativeButton={false}
              aria-current={active ? 'page' : undefined}
              aria-label={direction ? `${direction}内容处理 ${stage.title}` : undefined}
            >
              <span className="font-mono text-[11px] opacity-80 tabular-nums">
                {String(stage.order).padStart(2, '0')}
              </span>
              <span>{SHORT_STAGE_LABEL[stage.stageId]}</span>
            </Button>
          );
        })}
      </div>
    </div>
  );
}
