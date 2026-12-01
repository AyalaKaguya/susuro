'use client';

import * as React from 'react';
import type { TokenUsageModelRow } from '@susuro/contracts';
import { Cell, Label, Pie, PieChart } from 'recharts';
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
import {
  formatPercent,
  formatTokenCompact,
  MODEL_SERIES_COLORS,
  modelSeriesKey,
  OTHER_MODEL_COLOR,
} from '@/components/tokens/token-format';

const MAX_SLICE_MODELS = 5;

export function TokenModelShareChart({
  models,
  totalTokens,
}: {
  readonly models: readonly TokenUsageModelRow[];
  readonly totalTokens: number;
}) {
  const { slices, chartConfig } = React.useMemo(() => {
    const primary = models.slice(0, MAX_SLICE_MODELS);
    const rest = models.slice(MAX_SLICE_MODELS);

    const items = primary.map((row, idx) => ({
      key: modelSeriesKey(idx),
      name: row.model,
      tokens: row.totalTokens,
      share: row.share,
      theme: MODEL_SERIES_COLORS[idx % MODEL_SERIES_COLORS.length]!,
    }));

    if (rest.length > 0) {
      const restTokens = rest.reduce((acc, r) => acc + r.totalTokens, 0);
      const restShare = totalTokens > 0 ? restTokens / totalTokens : 0;
      items.push({
        key: 'other',
        name: `其他 (${rest.length})`,
        tokens: restTokens,
        share: restShare,
        theme: OTHER_MODEL_COLOR,
      });
    }

    const config: ChartConfig = {};
    for (const item of items) {
      config[item.key] = {
        label: item.name,
        theme: item.theme,
      };
    }

    return { slices: items, chartConfig: config };
  }, [models, totalTokens]);

  return (
    <Card className="flex w-full flex-col @container/card">
      <CardHeader className="pb-2">
        <CardTitle>分模型用量占比</CardTitle>
        <p className="text-xs text-muted-foreground tabular-nums">
          活跃模型 {models.length} 个
        </p>
      </CardHeader>

      <CardContent className="flex flex-1 flex-col justify-between gap-3 pt-1">
        {totalTokens === 0 || slices.length === 0 ? (
          <div className="flex h-[260px] items-center justify-center text-sm text-muted-foreground">
            暂无模型分布数据
          </div>
        ) : (
          <>
            <ChartContainer config={chartConfig} className="mx-auto aspect-square h-[196px] w-full max-w-[220px]">
              <PieChart>
                <ChartTooltip
                  cursor={false}
                  content={<ChartTooltipContent hideLabel nameKey="key" />}
                />
                <Pie
                  data={slices}
                  dataKey="tokens"
                  nameKey="key"
                  innerRadius={56}
                  outerRadius={82}
                  strokeWidth={2}
                  stroke="var(--card)"
                >
                  {slices.map(slice => (
                    <Cell key={slice.key} fill={`var(--color-${slice.key})`} />
                  ))}
                  <Label
                    content={({ viewBox }) => {
                      if (viewBox && 'cx' in viewBox && 'cy' in viewBox) {
                        return (
                          <text
                            x={viewBox.cx}
                            y={viewBox.cy}
                            textAnchor="middle"
                            dominantBaseline="middle"
                          >
                            <tspan
                              x={viewBox.cx}
                              y={viewBox.cy}
                              className="fill-foreground text-lg font-semibold tabular-nums"
                            >
                              {formatTokenCompact(totalTokens)}
                            </tspan>
                            <tspan
                              x={viewBox.cx}
                              y={(viewBox.cy ?? 0) + 18}
                              className="fill-muted-foreground text-[11px]"
                            >
                              总 Tokens
                            </tspan>
                          </text>
                        );
                      }
                      return null;
                    }}
                  />
                </Pie>
              </PieChart>
            </ChartContainer>

            <ul className="flex flex-col gap-1.5 text-xs">
              {slices.map((slice, idx) => {
                const color = MODEL_SERIES_COLORS[idx % MODEL_SERIES_COLORS.length]?.dark ?? OTHER_MODEL_COLOR.dark;
                return (
                  <li key={slice.key} className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-2">
                      <span
                        className="size-2.5 shrink-0 rounded-[2px]"
                        style={{
                          backgroundColor: slice.key === 'other'
                            ? OTHER_MODEL_COLOR.light
                            : (MODEL_SERIES_COLORS[idx % MODEL_SERIES_COLORS.length]?.light ?? color),
                        }}
                        aria-hidden="true"
                      />
                      <span className="truncate font-medium text-foreground" title={slice.name}>
                        {slice.name}
                      </span>
                    </span>
                    <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                      {formatTokenCompact(slice.tokens)} · {formatPercent(slice.share)}
                    </span>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </CardContent>
    </Card>
  );
}
