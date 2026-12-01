'use client';

import * as React from 'react';
import type { TokenUsageResponse } from '@susuro/contracts';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  XAxis,
  YAxis,
} from 'recharts';
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from '@/components/ui/chart';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import {
  formatTokenCompact,
  formatTokenFull,
  MODEL_SERIES_COLORS,
  modelSeriesKey,
  OTHER_MODEL_COLOR,
} from '@/components/tokens/token-format';

type SeriesMode = 'by-model' | 'io';

const MAX_DISPLAY_MODELS = 5;

const TOOLTIP_HOUR_FORMAT = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

const TOOLTIP_DAY_FORMAT = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
});

function formatXAxisTick(ts: number, granularity: 'hour' | 'day', range: TokenUsageResponse['range']): string {
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  if (granularity === 'day') {
    return `${mm}-${dd}`;
  }
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return range === '24h' ? `${hh}:${min}` : `${mm}-${dd} ${hh}h`;
}

export function TokenTimeSeriesChart({
  data,
}: {
  readonly data: TokenUsageResponse;
}) {
  const [mode, setMode] = React.useState<SeriesMode>('by-model');

  const { modelSeries, chartConfig, chartRows } = React.useMemo(() => {
    const topModels = data.models.slice(0, MAX_DISPLAY_MODELS).map(m => m.model);
    const hasOther = data.models.length > MAX_DISPLAY_MODELS;
    const topSet = new Set(topModels);

    const series: Array<{ key: string; model: string; theme: { light: string; dark: string } }> = topModels.map(
      (model, idx) => ({
        key: modelSeriesKey(idx),
        model,
        theme: MODEL_SERIES_COLORS[idx % MODEL_SERIES_COLORS.length]!,
      }),
    );

    if (hasOther) {
      series.push({
        key: 'other',
        model: '其他模型',
        theme: OTHER_MODEL_COLOR,
      });
    }

    const config: ChartConfig = {
      freshInput: {
        label: '新增输入',
        theme: { light: 'oklch(0.55 0.19 255)', dark: 'oklch(0.68 0.18 250)' },
      },
      cachedInput: {
        label: '缓存命中',
        theme: { light: 'oklch(0.58 0.16 165)', dark: 'oklch(0.70 0.15 165)' },
      },
      outputTokens: {
        label: '输出',
        theme: { light: 'oklch(0.64 0.18 55)', dark: 'oklch(0.75 0.16 65)' },
      },
    };
    for (const s of series) {
      config[s.key] = {
        label: s.model,
        theme: s.theme,
      };
    }

    const rows = data.buckets.map(bucket => {
      const freshInput = Math.max(0, bucket.inputTokens - bucket.cachedInputTokens);
      const row: Record<string, number> = {
        ts: bucket.ts,
        totalTokens: bucket.totalTokens,
        freshInput,
        cachedInput: bucket.cachedInputTokens,
        outputTokens: bucket.outputTokens,
      };

      let otherTotal = 0;
      for (const s of series) {
        if (s.key === 'other') continue;
        row[s.key] = bucket.byModel[s.model] ?? 0;
      }
      if (hasOther) {
        for (const [modelName, val] of Object.entries(bucket.byModel)) {
          if (!topSet.has(modelName)) otherTotal += val;
        }
        row.other = otherTotal;
      }
      return row;
    });

    return { modelSeries: series, chartConfig: config, chartRows: rows };
  }, [data]);

  const formatTooltipLabel = React.useCallback(
    (_: unknown, payload?: ReadonlyArray<{ readonly payload?: { readonly ts?: number } }>) => {
      const ts = payload?.[0]?.payload?.ts;
      if (typeof ts !== 'number') return '';
      return data.granularity === 'day'
        ? TOOLTIP_DAY_FORMAT.format(ts)
        : TOOLTIP_HOUR_FORMAT.format(ts);
    },
    [data.granularity],
  );

  return (
    <Card className="flex w-full flex-col @container/card">
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-1">
          <CardTitle>分时段 Token 趋势</CardTitle>
          <p className="text-xs text-muted-foreground tabular-nums">
            {data.granularity === 'hour' ? '按小时统计' : '按日统计'} · 共{' '}
            {formatTokenFull(data.summary.totalTokens)} tokens
          </p>
        </div>

        <ToggleGroup
          multiple={false}
          value={[mode]}
          onValueChange={value => {
            const next = value[0] as SeriesMode | undefined;
            if (next) setMode(next);
          }}
          variant="outline"
          className="*:data-[slot=toggle-group-item]:px-2.5!"
        >
          <ToggleGroupItem value="by-model">按模型</ToggleGroupItem>
          <ToggleGroupItem value="io">输入 / 输出</ToggleGroupItem>
        </ToggleGroup>
      </CardHeader>

      <CardContent className="px-2 pt-2 sm:px-5 sm:pt-3">
        {data.summary.totalTokens === 0 ? (
          <div className="flex h-[280px] items-center justify-center text-sm text-muted-foreground">
            所选时段暂无 Token 消耗记录
          </div>
        ) : (
          <ChartContainer config={chartConfig} className="aspect-auto h-[280px] w-full">
            {mode === 'by-model' ? (
              <BarChart data={chartRows} margin={{ left: 4, right: 8, top: 8, bottom: 0 }}>
                <CartesianGrid vertical={false} />
                <XAxis
                  dataKey="ts"
                  tickFormatter={v => formatXAxisTick(Number(v), data.granularity, data.range)}
                  tickLine={false}
                  axisLine={false}
                  tickMargin={8}
                  minTickGap={24}
                />
                <YAxis
                  tickFormatter={v => formatTokenCompact(Number(v))}
                  tickLine={false}
                  axisLine={false}
                  width={54}
                />
                <ChartTooltip
                  cursor={{ fill: 'var(--muted)', opacity: 0.35 }}
                  content={
                    <ChartTooltipContent
                      indicator="dot"
                      labelFormatter={formatTooltipLabel}
                    />
                  }
                />
                <ChartLegend content={<ChartLegendContent className="flex-wrap gap-y-1.5" />} />
                {modelSeries.map((s, idx) => (
                  <Bar
                    key={s.key}
                    dataKey={s.key}
                    stackId="tokens"
                    fill={`var(--color-${s.key})`}
                    radius={idx === modelSeries.length - 1 ? [4, 4, 0, 0] : [0, 0, 0, 0]}
                  />
                ))}
              </BarChart>
            ) : (
              <AreaChart data={chartRows} margin={{ left: 4, right: 8, top: 8, bottom: 0 }}>
                <defs>
                  <linearGradient id="fillFreshInput" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="var(--color-freshInput)" stopOpacity={0.38} />
                    <stop offset="95%" stopColor="var(--color-freshInput)" stopOpacity={0.04} />
                  </linearGradient>
                  <linearGradient id="fillCachedInput" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="var(--color-cachedInput)" stopOpacity={0.32} />
                    <stop offset="95%" stopColor="var(--color-cachedInput)" stopOpacity={0.04} />
                  </linearGradient>
                  <linearGradient id="fillOutputTokens" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="var(--color-outputTokens)" stopOpacity={0.38} />
                    <stop offset="95%" stopColor="var(--color-outputTokens)" stopOpacity={0.04} />
                  </linearGradient>
                </defs>
                <CartesianGrid vertical={false} />
                <XAxis
                  dataKey="ts"
                  tickFormatter={v => formatXAxisTick(Number(v), data.granularity, data.range)}
                  tickLine={false}
                  axisLine={false}
                  tickMargin={8}
                  minTickGap={24}
                />
                <YAxis
                  tickFormatter={v => formatTokenCompact(Number(v))}
                  tickLine={false}
                  axisLine={false}
                  width={54}
                />
                <ChartTooltip
                  cursor={false}
                  content={
                    <ChartTooltipContent
                      indicator="dot"
                      labelFormatter={formatTooltipLabel}
                    />
                  }
                />
                <ChartLegend content={<ChartLegendContent />} />
                <Area
                  dataKey="cachedInput"
                  stackId="io"
                  type="monotone"
                  fill="url(#fillCachedInput)"
                  stroke="var(--color-cachedInput)"
                  strokeWidth={1.75}
                />
                <Area
                  dataKey="freshInput"
                  stackId="io"
                  type="monotone"
                  fill="url(#fillFreshInput)"
                  stroke="var(--color-freshInput)"
                  strokeWidth={1.75}
                />
                <Area
                  dataKey="outputTokens"
                  stackId="io"
                  type="monotone"
                  fill="url(#fillOutputTokens)"
                  stroke="var(--color-outputTokens)"
                  strokeWidth={1.75}
                />
              </AreaChart>
            )}
          </ChartContainer>
        )}
      </CardContent>
    </Card>
  );
}
