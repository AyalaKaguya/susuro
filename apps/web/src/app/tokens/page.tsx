'use client';

import dynamic from 'next/dynamic';
import { useCallback, useMemo, useState } from 'react';
import type {
  TokenUsageGranularity,
  TokenUsageRange,
  TokenUsageResponse,
  TokenUsageSource,
} from '@susuro/contracts';
import { RefreshCw } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import {
  TokenKpiCards,
  TokenKpiCardsSkeleton,
} from '@/components/tokens/TokenKpiCards';
import { TokenModelTable } from '@/components/tokens/TokenModelTable';
import { apiFetch } from '@/lib/api';
import { getApiCacheScope } from '@/lib/api-cache';
import { useCachedApiState } from '@/lib/use-cached-api-state';
import { useLiveSync } from '@/lib/use-live-sync';

const TokenTimeSeriesChart = dynamic(
  () => import('@/components/tokens/TokenTimeSeriesChart').then(mod => mod.TokenTimeSeriesChart),
  { loading: () => <Skeleton className="h-[372px] w-full rounded-xl" /> },
);

const TokenModelShareChart = dynamic(
  () => import('@/components/tokens/TokenModelShareChart').then(mod => mod.TokenModelShareChart),
  { loading: () => <Skeleton className="h-[372px] w-full rounded-xl" /> },
);

const SOURCE_OPTIONS: ReadonlyArray<{ readonly value: TokenUsageSource | 'all'; readonly label: string }> = [
  { value: 'all', label: '全部来源' },
  { value: 'acp', label: '对话 ACP' },
  { value: 'memory', label: '记忆梳理' },
  { value: 'embedding', label: '向量编码' },
  { value: 'vision', label: '图片识别' },
];

export default function TokensPage() {
  const [range, setRange] = useState<TokenUsageRange>('7d');
  const [granularity, setGranularity] = useState<TokenUsageGranularity>('day');
  const [source, setSource] = useState<TokenUsageSource | 'all'>('all');
  const [model, setModel] = useState<string>('all');
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const tzOffsetMin = useMemo(() => new Date().getTimezoneOffset(), []);
  const effectiveGranularity: TokenUsageGranularity =
    range === '30d' || range === 'all' ? 'day' : granularity;

  const queryPath = useMemo(() => {
    const qs = new URLSearchParams({
      range,
      granularity: effectiveGranularity,
      source,
      model,
      tzOffsetMin: String(tzOffsetMin),
    });
    return `/api/tokens/usage?${qs.toString()}`;
  }, [range, effectiveGranularity, source, model, tzOffsetMin]);

  const [data] = useCachedApiState<TokenUsageResponse>(queryPath);

  const loadUsage = useCallback(async () => {
    const scope = getApiCacheScope();
    if (!scope) return;
    try {
      await apiFetch<TokenUsageResponse>(queryPath);
      if (scope === getApiCacheScope()) setError(null);
    } catch (err) {
      if (scope === getApiCacheScope()) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  }, [queryPath]);

  useLiveSync(loadUsage, {
    key: queryPath,
    eventTypes: ['outbound', 'memory', 'runtime'],
    intervalMs: 15_000,
  });

  const handleManualRefresh = async () => {
    setRefreshing(true);
    try {
      await loadUsage();
    } finally {
      setRefreshing(false);
    }
  };

  const handleRangeChange = (nextRange: TokenUsageRange) => {
    setRange(nextRange);
    if (nextRange === '24h') {
      setGranularity('hour');
    } else if (nextRange === '30d' || nextRange === 'all') {
      setGranularity('day');
    }
  };

  const modelItems = useMemo(() => {
    const names = new Set<string>(data?.availableModels ?? []);
    if (model !== 'all') names.add(model);
    return [
      { value: 'all', label: '全部模型' },
      ...[...names].map(name => ({ value: name, label: name })),
    ];
  }, [data?.availableModels, model]);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <ToggleGroup
            multiple={false}
            value={[range]}
            onValueChange={val => {
              const next = val[0] as TokenUsageRange | undefined;
              if (next) handleRangeChange(next);
            }}
            variant="outline"
            className="*:data-[slot=toggle-group-item]:px-3!"
          >
            <ToggleGroupItem value="24h">24h</ToggleGroupItem>
            <ToggleGroupItem value="7d">7 天</ToggleGroupItem>
            <ToggleGroupItem value="30d">30 天</ToggleGroupItem>
            <ToggleGroupItem value="all">全部</ToggleGroupItem>
          </ToggleGroup>

          <ToggleGroup
            multiple={false}
            value={[effectiveGranularity]}
            onValueChange={val => {
              const next = val[0] as TokenUsageGranularity | undefined;
              if (next && range !== '30d' && range !== 'all') {
                setGranularity(next);
              }
            }}
            variant="outline"
            className="*:data-[slot=toggle-group-item]:px-2.5!"
          >
            <ToggleGroupItem value="hour" disabled={range === '30d' || range === 'all'}>
              按小时
            </ToggleGroupItem>
            <ToggleGroupItem value="day">按天</ToggleGroupItem>
          </ToggleGroup>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Select
            items={SOURCE_OPTIONS}
            value={source}
            onValueChange={val => {
              if (val !== null) setSource(val as TokenUsageSource | 'all');
            }}
          >
            <SelectTrigger size="sm" aria-label="按来源筛选" className="min-w-28">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {SOURCE_OPTIONS.map(opt => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>

          <Select
            items={modelItems}
            value={model}
            onValueChange={val => {
              if (val !== null) setModel(val);
            }}
          >
            <SelectTrigger size="sm" aria-label="按模型筛选" className="min-w-36 max-w-56">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {modelItems.map(item => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>

          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={refreshing}
            onClick={() => void handleManualRefresh()}
          >
            <RefreshCw className={`size-3.5 ${refreshing ? 'animate-spin' : ''}`} aria-hidden="true" />
            刷新
          </Button>
        </div>
      </div>

      {error ? (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>加载 Token 用量统计失败：{error}</span>
            <Button type="button" size="sm" variant="outline" onClick={() => void loadUsage()}>
              重试
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      {data ? (
        <TokenKpiCards summary={data.summary} range={data.range} />
      ) : !error ? (
        <TokenKpiCardsSkeleton />
      ) : null}

      <div className="grid grid-cols-1 gap-4 @5xl/main:grid-cols-12">
        <div className="@5xl/main:col-span-8">
          {data ? (
            <TokenTimeSeriesChart data={data} />
          ) : !error ? (
            <Skeleton className="h-[372px] w-full rounded-xl" />
          ) : null}
        </div>
        <div className="@5xl/main:col-span-4">
          {data ? (
            <TokenModelShareChart
              models={data.models}
              totalTokens={data.summary.totalTokens}
            />
          ) : !error ? (
            <Skeleton className="h-[372px] w-full rounded-xl" />
          ) : null}
        </div>
      </div>

      {data ? (
        <TokenModelTable
          models={data.models}
          selectedModel={model}
          onSelectModel={setModel}
        />
      ) : !error ? (
        <Skeleton className="h-56 w-full rounded-xl" />
      ) : null}
    </div>
  );
}
