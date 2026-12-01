'use client';

import type { FirewallDecisionLogItem } from '@susuro/contracts';
import { DataTable } from '@/components/DataTable';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';

function formatClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

export function FirewallDecisionsPanel({
  decisions,
  onInspectItem,
}: {
  readonly decisions: readonly FirewallDecisionLogItem[];
  readonly onInspectItem: (item: FirewallDecisionLogItem) => void;
}) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2">
        <CardTitle className="text-sm">近期裁决</CardTitle>
        <Badge variant="secondary" className="tabular-nums">
          {decisions.length}
        </Badge>
      </CardHeader>
      <CardContent>
        <DataTable
          caption="近期防火墙裁决"
          rowKey={row => row.id}
          rows={decisions}
          emptyText="暂无裁决记录"
          columns={[
            {
              key: 'ts',
              label: '时间',
              render: row => <span className="font-mono text-xs tabular-nums">{formatClock(row.ts)}</span>,
            },
            {
              key: 'direction',
              label: '方向',
              render: row => <Badge variant="outline">{row.direction}</Badge>,
            },
            {
              key: 'stage',
              label: '阶段',
              render: row => <Badge variant="secondary">{row.stageId}</Badge>,
            },
            {
              key: 'user',
              label: 'QQ',
              render: row => <span className="tabular-nums">{row.userId ?? '-'}</span>,
            },
            {
              key: 'status',
              label: '裁决',
              render: row => (
                <Badge className={row.allowed ? 'status-badge-warn' : 'status-badge-danger'}>
                  {row.status}
                </Badge>
              ),
            },
            {
              key: 'reason',
              label: '规则',
              render: row => (row.rule ? `${row.reason} (${row.rule})` : row.reason),
            },
            {
              key: 'preview',
              label: '摘要',
              render: row => <span className="group-msg-clamp max-w-xs text-xs">{row.preview}</span>,
            },
            {
              key: 'json',
              label: '详情',
              render: row => (
                <Button type="button" size="xs" variant="outline" onClick={() => onInspectItem(row)}>
                  JSON
                </Button>
              ),
            },
          ]}
        />
      </CardContent>
    </Card>
  );
}
