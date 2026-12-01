'use client';

import * as React from 'react';
import type { MessageTrafficResponse } from '@susuro/contracts';
import { Area, AreaChart, CartesianGrid, XAxis } from 'recharts';
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from '@/components/ui/chart';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';

const chartConfig = {
  inbound: {
    label: '入站',
    color: 'var(--primary)',
  },
  outbound: {
    label: '出站',
    color: 'var(--chart-2)',
  },
  blocked: {
    label: '拦截',
    color: 'var(--destructive)',
  },
} satisfies ChartConfig;

type RangeKey = '15m' | '1h' | 'day';
const MINUTE_MS = 60_000;
const windowMinutes: Record<RangeKey, number> = { '15m': 15, '1h': 60, day: 1_440 };
const plotMinutes: Record<RangeKey, number> = { '15m': 1, '1h': 5, day: 60 };
const tooltipTime = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function formatHHMM(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function buildBuckets(
  range: RangeKey,
  traffic: MessageTrafficResponse,
) {
  const end = Math.floor(traffic.asOf / MINUTE_MS) * MINUTE_MS;
  const start = end - (windowMinutes[range] - 1) * MINUTE_MS;
  const bucketMs = plotMinutes[range] * MINUTE_MS;
  const firstBucket = Math.floor(start / bucketMs) * bucketMs;
  const count = Math.floor((end - firstBucket) / bucketMs) + 1;
  const buckets = Array.from({ length: count }, (_, index) => ({
    ts: Math.max(start, firstBucket + index * bucketMs),
    inbound: 0,
    outbound: 0,
    blocked: 0,
  }));

  for (const row of traffic.buckets) {
    if (row.ts < start || row.ts > end) continue;
    const bucket = buckets[Math.floor((row.ts - firstBucket) / bucketMs)];
    if (!bucket) continue;
    bucket.inbound += row.inbound;
    bucket.outbound += row.outbound;
    bucket.blocked += row.blocked;
  }

  return buckets;
}

export function ChartAreaInteractive({
  traffic,
}: {
  readonly traffic: MessageTrafficResponse;
}) {
  const [range, setRange] = React.useState<RangeKey>('1h');

  const data = React.useMemo(
    () => buildBuckets(range, traffic),
    [range, traffic],
  );

  const totals = React.useMemo(
    () =>
      data.reduce(
        (acc, b) => ({
          inbound: acc.inbound + b.inbound,
          outbound: acc.outbound + b.outbound,
          blocked: acc.blocked + b.blocked,
        }),
        { inbound: 0, outbound: 0, blocked: 0 },
      ),
    [data],
  );

  return (
    <Card className="flex w-full flex-1 flex-col @container/card">
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <CardTitle>消息与拦截趋势</CardTitle>
          <div className="flex-wrap-balance items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2 rounded-full bg-primary" aria-hidden="true" />
              入站 {totals.inbound}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span
                className="size-2 rounded-full"
                style={{ backgroundColor: 'var(--chart-2)' }}
                aria-hidden="true"
              />
              出站 {totals.outbound}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2 rounded-full bg-destructive" aria-hidden="true" />
              拦截 {totals.blocked}
            </span>
          </div>
        </div>
        <ToggleGroup
          multiple={false}
          value={[range]}
          onValueChange={value => {
            const next = value[0] as RangeKey | undefined;
            if (next) setRange(next);
          }}
          variant="outline"
          className="*:data-[slot=toggle-group-item]:px-2.5!"
        >
          <ToggleGroupItem value="15m">15m</ToggleGroupItem>
          <ToggleGroupItem value="1h">1h</ToggleGroupItem>
          <ToggleGroupItem value="day">24h</ToggleGroupItem>
        </ToggleGroup>
      </CardHeader>
      <CardContent className="flex-1 px-2 pt-2 sm:px-5 sm:pt-3">
        {totals.inbound + totals.outbound + totals.blocked === 0 ? (
          <div className="flex h-[240px] items-center justify-center text-sm text-muted-foreground">
            所选时段暂无消息统计
          </div>
        ) : (
          <ChartContainer config={chartConfig} className="aspect-auto h-[240px] w-full">
            <AreaChart data={data}>
              <defs>
                <linearGradient id="fillInbound" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="var(--color-inbound)" stopOpacity={0.35} />
                  <stop offset="95%" stopColor="var(--color-inbound)" stopOpacity={0.02} />
                </linearGradient>
                <linearGradient id="fillOutbound" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="var(--color-outbound)" stopOpacity={0.28} />
                  <stop offset="95%" stopColor="var(--color-outbound)" stopOpacity={0.02} />
                </linearGradient>
                <linearGradient id="fillBlocked" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="var(--color-blocked)" stopOpacity={0.32} />
                  <stop offset="95%" stopColor="var(--color-blocked)" stopOpacity={0.02} />
                </linearGradient>
              </defs>
              <CartesianGrid vertical={false} />
              <XAxis
                dataKey="ts"
                tickFormatter={formatHHMM}
                tickLine={false}
                axisLine={false}
                tickMargin={8}
                minTickGap={24}
              />
              <ChartTooltip
                cursor={false}
                content={<ChartTooltipContent
                  indicator="dot"
                  labelFormatter={(_, payload) => tooltipTime.format(payload[0]?.payload?.ts)}
                />}
              />
              <Area
                dataKey="inbound"
                type="monotone"
                fill="url(#fillInbound)"
                stroke="var(--color-inbound)"
                strokeWidth={1.75}
              />
              <Area
                dataKey="outbound"
                type="monotone"
                fill="url(#fillOutbound)"
                stroke="var(--color-outbound)"
                strokeWidth={1.75}
              />
              <Area
                dataKey="blocked"
                type="monotone"
                fill="url(#fillBlocked)"
                stroke="var(--color-blocked)"
                strokeWidth={1.75}
              />
            </AreaChart>
          </ChartContainer>
        )}
      </CardContent>
    </Card>
  );
}
