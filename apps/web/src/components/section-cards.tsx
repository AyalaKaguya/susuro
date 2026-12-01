'use client';

import { useEffect, useRef } from 'react';
import Link from 'next/link';
import type { OverviewSummaryData } from '@susuro/contracts';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';

function KpiValue({ value }: { readonly value: string }) {
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const update = () => {
      el.classList.toggle('is-truncated', el.scrollWidth > el.clientWidth);
    };

    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [value]);

  return (
    <span ref={ref} className="kpi-metric-value">
      <span>{value}</span>
    </span>
  );
}

export function SectionCards({ data }: { readonly data: OverviewSummaryData }) {
  return (
    <section aria-label="关键指标" className="kpi-grid">
      <article className="kpi-card">
        <header className="kpi-card-header">
          <h2 className="m-0 text-xs font-medium text-muted-foreground">
            <Link href="/groups" className="card-link hover:text-foreground">
              OneBot
            </Link>
          </h2>
          <Badge className={data.onebot.connected ? 'status-badge-ok' : 'status-badge-warn'}>
            {data.onebot.state}
          </Badge>
        </header>
        <div className="kpi-card-metric">
          <KpiValue value={`${data.onebot.groupCount} 群`} />
        </div>
        <footer className="kpi-card-footer">
          <span className="tabular-nums">QQ {data.onebot.botId}</span>
          <span>私聊 {data.onebot.privateEnabled ? '开' : '关'}</span>
        </footer>
      </article>

      <article className="kpi-card">
        <header className="kpi-card-header">
          <h2 className="m-0 text-xs font-medium text-muted-foreground">
            <Link href="/capabilities" className="card-link hover:text-foreground">
              ACP
            </Link>
          </h2>
          <Badge variant="outline">{data.summary.acp.preset}</Badge>
        </header>
        <div className="kpi-card-metric">
          <KpiValue value={data.summary.acp.model} />
        </div>
        <footer className="kpi-card-footer">
          <span>推理 {data.summary.acp.reasoningEffort}</span>
          <span className="tabular-nums">工具 {data.summary.acp.allowedTools.length}</span>
        </footer>
      </article>

      <article className="kpi-card">
        <header className="kpi-card-header">
          <h2 className="m-0 text-xs font-medium text-muted-foreground">
            <Link href="/firewall" className="card-link hover:text-foreground">
              防火墙
            </Link>
          </h2>
          <Badge
            className={data.summary.firewall.enabled ? 'status-badge-ok' : 'status-badge-danger'}
          >
            DLP {data.summary.firewall.dlpAction}
          </Badge>
        </header>
        <div className="kpi-card-metric">
          <KpiValue value={data.summary.firewall.enabled ? '已启用' : '已关闭'} />
        </div>
        <footer className="kpi-card-footer">
          <span>注入 {data.summary.firewall.promptInjectionAction}</span>
          <span>
            入{data.summary.firewall.inboundEnabled ? '开' : '关'} · 出
            {data.summary.firewall.outboundEnabled ? '开' : '关'}
          </span>
        </footer>
      </article>

      <article className="kpi-card">
        <header className="kpi-card-header">
          <h2 className="m-0 text-xs font-medium text-muted-foreground">
            <Link href="/sandboxes" className="card-link hover:text-foreground">
              沙箱
            </Link>
          </h2>
          <Badge variant="secondary">
            审计 {data.summary.permissions.auditEnabled ? '开' : '关'}
          </Badge>
        </header>
        <div className="kpi-card-metric">
          <KpiValue value={data.summary.sandbox.executor} />
        </div>
        <footer className="kpi-card-footer">
          <span>网络 {data.summary.sandbox.networkEnabled ? '开' : '关'}</span>
          <span>会话隔离</span>
        </footer>
      </article>
    </section>
  );
}

export function SectionCardsSkeleton() {
  return (
    <section aria-label="关键指标" className="kpi-grid">
      {[0, 1, 2, 3].map(idx => (
        <article key={idx} className="kpi-card">
          <header className="kpi-card-header">
            <Skeleton className="h-4 w-12" />
            <Skeleton className="h-5 w-14 rounded-full" />
          </header>
          <div className="kpi-card-metric">
            <Skeleton className="h-7 w-28" />
          </div>
          <footer className="kpi-card-footer">
            <Skeleton className="h-3.5 w-20" />
            <Skeleton className="h-3.5 w-14" />
          </footer>
        </article>
      ))}
    </section>
  );
}
