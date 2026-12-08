'use client';

import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import type {
  MemoryScopeDetailResponse,
  MemoryScopeListResponse,
  MemoryWindowStrategy,
} from '@susuro/contracts';
import { MemoryEpisodesAuditPanel } from '@/components/memory/MemoryEpisodesAuditPanel';
import { MemoryGraphCanvas } from '@/components/memory/MemoryGraphCanvas';
import { MemoryHeaderBar } from '@/components/memory/MemoryHeaderBar';
import { MemoryRecallTestPanel } from '@/components/memory/MemoryRecallTestPanel';
import { MemoryMediaPanel } from '@/components/memory/MemoryMediaPanel';
import { MemorySocialPanel } from '@/components/memory/MemorySocialPanel';
import { MemoryTracePanel } from '@/components/memory/MemoryTracePanel';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { apiFetch } from '@/lib/api';
import { getConnectionSnapshot, useConnectionState } from '@/lib/connection';
import { useLiveSync } from '@/lib/use-live-sync';

function MemoryWorkspace() {
  const { version } = useConnectionState();
  const searchParams = useSearchParams();
  const scopeFromQuery = searchParams.get('scope') ?? '';

  const [listData, setListData] = useState<MemoryScopeListResponse | null>(null);
  const [requestedScope, setRequestedScope] = useState(scopeFromQuery);
  const [detail, setDetail] = useState<MemoryScopeDetailResponse | null>(null);
  const [selectedBatchId, setSelectedBatchId] = useState('');
  const [activeTab, setActiveTab] = useState('graph');
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lastDetailSigRef = useRef<string>('');

  useEffect(() => {
    if (scopeFromQuery) {
      setRequestedScope(scopeFromQuery);
      setSelectedBatchId('');
    }
  }, [scopeFromQuery]);

  const scopes = listData?.scopes ?? [];
  const selectedScopeId = (
    scopes.some(s => s.scopeId === requestedScope)
      ? requestedScope
      : scopes[0]?.scopeId
  ) ?? '';

  const loadScopes = useCallback(async () => {
    try {
      const res = await apiFetch<MemoryScopeListResponse>('/api/memory/scopes', { reuseRecent: true });
      if (getConnectionSnapshot().version !== version) return;
      setListData(res);
      setError(null);
    } catch (err) {
      if (getConnectionSnapshot().version === version) {
        setError(err instanceof Error ? err.message : '无法读取真实会话记忆列表');
      }
    }
  }, [version]);

  const loadScopeDetail = useCallback(async (scopeId: string) => {
    if (!scopeId) {
      setDetail(null);
      return;
    }
    try {
      const res = await apiFetch<MemoryScopeDetailResponse>(
        `/api/memory/scopes/${encodeURIComponent(scopeId)}`,
        { reuseRecent: true },
      );
      if (getConnectionSnapshot().version !== version) return;
      setDetail(res);
      const nextSig = JSON.stringify([
        scopeId,
        res.scope.status,
        res.scope.entityCount,
        res.scope.relationCount,
        res.scope.episodeCount,
        res.scope.discardedCount,
        res.scope.profileCount,
        res.scope.slangCount,
        res.scope.totalMessages,
        res.scope.consolidatedMessages,
        res.scope.updatedAt,
        res.batches.length,
      ]);
      if (lastDetailSigRef.current !== nextSig) {
        lastDetailSigRef.current = nextSig;
        setRefreshVersion(v => v + 1);
      }
      setError(null);
    } catch (err) {
      if (getConnectionSnapshot().version === version) {
        setError(err instanceof Error ? err.message : '无法读取会话记忆详情');
      }
    }
  }, [version]);

  useEffect(() => {
    if (selectedScopeId) {
      void loadScopeDetail(selectedScopeId);
    }
  }, [selectedScopeId, loadScopeDetail]);

  const syncAll = useCallback(async () => {
    await loadScopes();
    if (selectedScopeId) {
      await loadScopeDetail(selectedScopeId);
    }
  }, [loadScopes, loadScopeDetail, selectedScopeId]);

  // Only react to memory/config events for the active scope; never refetch 1000-node graphs on raw chat traffic.
  useLiveSync(syncAll, {
    key: selectedScopeId || 'all',
    scopeId: selectedScopeId || undefined,
    eventTypes: ['memory', 'config'],
    intervalMs: 60_000,
    minGapMs: 2_000,
  });

  const handleSelectScope = (scopeId: string) => {
    setRequestedScope(scopeId);
    setSelectedBatchId('');
  };

  const runAction = async (fn: () => Promise<MemoryScopeDetailResponse>) => {
    setBusy(true);
    setError(null);
    try {
      const next = await fn();
      setDetail(next);
      setRefreshVersion(v => v + 1);
      await loadScopes();
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败');
    } finally {
      setBusy(false);
    }
  };

  const updateScopeFirewallField = async (patch: Record<string, boolean>, fallbackMessage: string) => {
    setBusy(true);
    setError(null);
    try {
      await apiFetch(`/api/firewall/scopes/${encodeURIComponent(selectedScopeId)}`, {
        method: 'PUT',
        body: JSON.stringify(patch),
      });
      await syncAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : fallbackMessage);
    } finally {
      setBusy(false);
    }
  };

  if (!listData && !error) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-3">
        <Skeleton className="h-12 w-full shrink-0" />
        <Skeleton className="min-h-64 w-full flex-1" />
      </div>
    );
  }

  const activeModelStatus = detail?.modelStatus ?? listData?.modelStatus ?? null;

  return (
    <div className="@container/memory flex min-h-0 flex-1 flex-col gap-3">
      {error ? <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert> : null}

      <MemoryHeaderBar
        scopes={scopes}
        selectedScopeId={selectedScopeId}
        detail={detail}
        modelStatus={activeModelStatus}
        busy={busy}
        onSelectScope={handleSelectScope}
        onSync={() => runAction(() =>
          apiFetch<MemoryScopeDetailResponse>(`/api/memory/scopes/${encodeURIComponent(selectedScopeId)}/sync`, {
            method: 'POST',
            body: '{}',
          }),
        )}
        onConsolidate={(options: {
          readonly action: 'step' | 'all';
          readonly windowStrategy: MemoryWindowStrategy;
          readonly windowSize: number;
          readonly silenceGapMs: number;
        }) => runAction(() =>
          apiFetch<MemoryScopeDetailResponse>(`/api/memory/scopes/${encodeURIComponent(selectedScopeId)}/consolidate`, {
            method: 'POST',
            body: JSON.stringify(options),
          }),
        )}
        onCancel={() => runAction(() =>
          apiFetch<MemoryScopeDetailResponse>(`/api/memory/scopes/${encodeURIComponent(selectedScopeId)}/cancel`, {
            method: 'POST',
            body: '{}',
          }),
        )}
        onReset={() => runAction(() =>
          apiFetch<MemoryScopeDetailResponse>(`/api/memory/scopes/${encodeURIComponent(selectedScopeId)}/reset`, {
            method: 'POST',
            body: '{}',
          }),
        )}
        onToggleAutoConsolidate={enabled =>
          updateScopeFirewallField({ memory_auto_consolidate: enabled }, '无法切换自动梳理开关')
        }
        onToggleRecall={enabled =>
          updateScopeFirewallField({ memory_recall_enabled: enabled }, '无法切换主动召回开关')
        }
      />

      {detail && activeModelStatus ? (
        <Tabs value={activeTab} onValueChange={setActiveTab} className="flex min-h-0 flex-1 flex-col gap-3">
          <TabsList className="shrink-0">
            <TabsTrigger value="graph" className="tabular-nums">
              知识图谱 ({detail.scope.entityCount})
            </TabsTrigger>
            <TabsTrigger value="recall">
              召回测试
            </TabsTrigger>
            <TabsTrigger value="media">图片与音频</TabsTrigger>
            <TabsTrigger value="episodes" className="tabular-nums">
              情景与流水 ({detail.scope.episodeCount})
            </TabsTrigger>
            <TabsTrigger value="social" className="tabular-nums">
              画像与黑话 ({detail.scope.profileCount + detail.scope.slangCount})
            </TabsTrigger>
            <TabsTrigger value="traces">
              梳理 Trace
            </TabsTrigger>
          </TabsList>

          <TabsContent value="graph" keepMounted className="mt-0 flex min-h-0 flex-1 flex-col data-[hidden]:hidden [&[hidden]]:hidden">
            <MemoryGraphCanvas
              scopeId={selectedScopeId}
              batches={detail.batches}
              refreshVersion={refreshVersion}
            />
          </TabsContent>

          <TabsContent value="recall" className="mt-0 flex min-h-0 flex-1 flex-col">
            <MemoryRecallTestPanel
              scopeId={selectedScopeId}
              refreshVersion={refreshVersion}
            />
          </TabsContent>

          <TabsContent value="media" className="mt-0 flex min-h-0 flex-1 flex-col">
            <MemoryMediaPanel scopeId={selectedScopeId} refreshVersion={refreshVersion} />
          </TabsContent>

          <TabsContent value="episodes" className="mt-0 flex min-h-0 flex-1 flex-col">
            <MemoryEpisodesAuditPanel
              scopeId={selectedScopeId}
              batches={detail.batches}
              selectedBatchId={selectedBatchId}
              refreshVersion={refreshVersion}
              busy={busy}
              modelReady={activeModelStatus.ready}
              onSelectBatch={setSelectedBatchId}
              onRunSingleBatch={batchId => runAction(() =>
                apiFetch<MemoryScopeDetailResponse>(
                  `/api/memory/scopes/${encodeURIComponent(selectedScopeId)}/consolidate`,
                  { method: 'POST', body: JSON.stringify({ action: 'step', batchId }) },
                ),
              )}
            />
          </TabsContent>

          <TabsContent value="social" className="mt-0 flex min-h-0 flex-1 flex-col">
            <MemorySocialPanel
              scopeId={selectedScopeId}
              selectedBatchId={selectedBatchId}
              refreshVersion={refreshVersion}
            />
          </TabsContent>

          <TabsContent value="traces" className="mt-0 flex min-h-0 flex-1 flex-col">
            <MemoryTracePanel
              scopeId={selectedScopeId}
              selectedBatchId={selectedBatchId}
              refreshVersion={refreshVersion}
              busy={busy}
              modelReady={activeModelStatus.ready}
              onRunSingleBatch={batchId => runAction(() =>
                apiFetch<MemoryScopeDetailResponse>(
                  `/api/memory/scopes/${encodeURIComponent(selectedScopeId)}/consolidate`,
                  { method: 'POST', body: JSON.stringify({ action: 'step', batchId }) },
                ),
              )}
            />
          </TabsContent>
        </Tabs>
      ) : (
        <div className="flex min-h-48 flex-1 items-center justify-center rounded-lg border p-8 text-center text-sm text-muted-foreground">
          {scopes.length === 0
            ? '当前暂无真实 QQ 群聊或私聊记忆数据，可通过右上角「同步最新消息」或连接 OneBot 自动采集。'
            : '正在加载会话记忆数据…'}
        </div>
      )}
    </div>
  );
}

export default function MemoryPage() {
  const { version } = useConnectionState();
  return (
    <Suspense fallback={<div className="p-4 text-sm text-muted-foreground">正在加载记忆控制台…</div>}>
      <MemoryWorkspace key={version} />
    </Suspense>
  );
}
