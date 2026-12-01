'use client';

import { useSearchParams } from 'next/navigation';
import { useCallback, useRef, useState } from 'react';
import type { FirewallOverviewResponse, FirewallScopePipelineResponse } from '@susuro/contracts';
import { apiFetch } from '@/lib/api';
import { getConnectionSnapshot, useConnectionState } from '@/lib/connection';
import { useCachedApiState } from '@/lib/use-cached-api-state';
import { useLiveSync } from '@/lib/use-live-sync';

const OVERVIEW_PATH = '/api/firewall';
const FIREWALL_EVENTS = ['config', 'inbound', 'outbound', 'runtime'];

interface ScopeStatus {
  readonly key: string;
  readonly state: 'synced' | 'syncing' | 'error';
  readonly error?: string;
}

interface PendingPatch {
  readonly timer: number;
  readonly fields: Record<string, unknown>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function useFirewallScope() {
  const scopeParam = useSearchParams().get('scope');
  const { version } = useConnectionState();
  const [overview] = useCachedApiState<FirewallOverviewResponse>(OVERVIEW_PATH);
  const scopeId = scopeParam || overview?.defaultScopeId || overview?.scopes[0]?.scopeId || '';
  const path = scopeId ? `/api/firewall/scopes/${encodeURIComponent(scopeId)}` : null;
  const [pipeline, setPipeline] = useCachedApiState<FirewallScopePipelineResponse>(path);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [status, setStatus] = useState<ScopeStatus | null>(null);
  const pending = useRef(new Map<string, PendingPatch>());
  const saving = useRef(new Map<string, number>());
  const scopeKey = `${version}:${scopeId}`;
  const latestScope = useRef(scopeKey);
  latestScope.current = scopeKey;

  const refreshOverview = useCallback(async () => {
    try {
      await apiFetch<FirewallOverviewResponse>(OVERVIEW_PATH, { reuseRecent: true });
      if (getConnectionSnapshot().version === version) setOverviewError(null);
    } catch (error) {
      if (getConnectionSnapshot().version === version) setOverviewError(errorMessage(error));
    }
  }, [version]);

  useLiveSync(refreshOverview, { eventTypes: FIREWALL_EVENTS, intervalMs: 8_000 });

  const refreshPipeline = useCallback(async () => {
    if (!path || pending.current.has(scopeKey) || saving.current.has(scopeKey)) return;
    try {
      await apiFetch<FirewallScopePipelineResponse>(path, { reuseRecent: true });
      if (latestScope.current === scopeKey && !pending.current.has(scopeKey) && !saving.current.has(scopeKey)) {
        setStatus({ key: scopeKey, state: 'synced' });
      }
    } catch (error) {
      if (latestScope.current === scopeKey && !pending.current.has(scopeKey) && !saving.current.has(scopeKey)) {
        setStatus({ key: scopeKey, state: 'error', error: errorMessage(error) });
      }
    }
  }, [path, scopeKey]);

  useLiveSync(refreshPipeline, { enabled: path !== null, key: scopeKey, eventTypes: FIREWALL_EVENTS, intervalMs: 8_000 });

  const selectScope = (next: string) => {
    const url = new URL(window.location.href);
    url.searchParams.set('scope', next);
    window.history.replaceState(null, '', url);
  };

  const persist = useCallback(async (patch?: Record<string, unknown>) => {
    if (!path || getConnectionSnapshot().version !== version) return;
    saving.current.set(scopeKey, (saving.current.get(scopeKey) ?? 0) + 1);
    if (latestScope.current === scopeKey) setStatus({ key: scopeKey, state: 'syncing' });
    let result: ScopeStatus;
    try {
      const response = await apiFetch<FirewallScopePipelineResponse>(
        patch ? path : `${path}/override`,
        patch ? { method: 'PUT', body: JSON.stringify(patch) } : { method: 'DELETE' },
      );
      setPipeline(response);
      result = { key: scopeKey, state: 'synced' };
      void refreshOverview();
    } catch (error) {
      result = { key: scopeKey, state: 'error', error: errorMessage(error) };
    } finally {
      const remaining = (saving.current.get(scopeKey) ?? 1) - 1;
      if (remaining) saving.current.set(scopeKey, remaining);
      else saving.current.delete(scopeKey);
    }
    if (latestScope.current === scopeKey && !pending.current.has(scopeKey) && !saving.current.has(scopeKey)) {
      setStatus(result);
    }
    if (result.state === 'error' && getConnectionSnapshot().version === version && !pending.current.has(scopeKey) && !saving.current.has(scopeKey)) {
      void apiFetch<FirewallScopePipelineResponse>(path).catch(() => undefined);
    }
  }, [path, refreshOverview, scopeKey, setPipeline, version]);

  const updateField = useCallback((key: string, value: unknown, immediate = false) => {
    if (!path || pipeline?.scopeId !== scopeId) return;
    const queued = pending.current.get(scopeKey);
    if (queued) window.clearTimeout(queued.timer);
    const fields = { ...queued?.fields, [key]: value };
    const commit = () => {
      pending.current.delete(scopeKey);
      void persist(fields);
    };
    setPipeline(previous => previous && {
      ...previous,
      effectiveFirewall: { ...previous.effectiveFirewall, [key]: value },
    });
    setStatus({ key: scopeKey, state: 'syncing' });
    if (immediate) commit();
    else pending.current.set(scopeKey, { timer: window.setTimeout(commit, 500), fields });
  }, [path, persist, pipeline, scopeId, scopeKey, setPipeline]);

  const resetOverride = () => {
    const queued = pending.current.get(scopeKey);
    if (queued) {
      window.clearTimeout(queued.timer);
      pending.current.delete(scopeKey);
    }
    if (scopeId && scopeId !== 'global') void persist();
  };

  const current = status?.key === scopeKey ? status : null;
  return {
    overview,
    scopeId,
    pipeline,
    selectScope,
    updateField,
    resetOverride,
    refreshOverview,
    refreshPipeline,
    syncState: current?.state ?? (pipeline ? 'synced' : 'syncing'),
    error: current?.error ?? overviewError,
  };
}
