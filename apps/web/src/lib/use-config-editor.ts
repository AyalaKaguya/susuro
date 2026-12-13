'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ConfigApiResponse } from '@susuro/contracts';
import { apiFetch } from '@/lib/api';
import { getApiCacheScope, setCachedApiData } from '@/lib/api-cache';
import { useConnectionState } from '@/lib/connection';
import { useCachedApiState } from '@/lib/use-cached-api-state';
import { useLiveSync } from '@/lib/use-live-sync';

export type PlainRecord = Record<string, unknown>;

export const ROLE_NAMES = [
  'admin',
  'member',
  'stranger',
] as const;

export const SANDBOX_LEVEL_OPTS = [
  { value: 'none', label: 'none' },
  { value: 'workspace-ro', label: 'workspace-ro' },
  { value: 'workspace-rw', label: 'workspace-rw' },
  { value: 'exec-sandboxed', label: 'exec-sandboxed' },
] as const;

export const REASONING_OPTS = [
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
  { value: 'xhigh', label: 'xhigh' },
  { value: 'ultra', label: 'ultra' },
  { value: 'inherit', label: 'inherit' },
] as const;

export function asObj(value: unknown): PlainRecord {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as PlainRecord)
    : {};
}

export function asStr(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

export function asBool(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export function asNum(value: unknown, fallback?: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function asArr<T extends string | number>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export function mergeEditableConfig(parsed: PlainRecord, effective: PlainRecord): PlainRecord {
  const parsedAcp = asObj(parsed.acp);
  const effAcp = asObj(effective.acp);
  const nextAcp: PlainRecord = { ...effAcp, ...parsedAcp };
  const explicitAcpKeys = [
    'cwd', 'codex_source_home', 'codex_isolated_home', 'codex_path',
    'model', 'model_provider', 'model_providers', 'model_context_window',
    'model_auto_compact_token_limit', 'reasoning_effort', 'inherit_codex',
    'openai_base_url', 'chatgpt_base_url',
  ];
  for (const key of explicitAcpKeys) {
    if (parsedAcp[key] === undefined) {
      delete nextAcp[key];
    }
  }

  const parsedPerms = asObj(parsed.permissions);
  const effPerms = asObj(effective.permissions);
  const effRoles = asObj(effPerms.roles);
  const parsedRoles = asObj(parsedPerms.roles);
  const mergedRoles: PlainRecord = {};
  for (const role of ROLE_NAMES) {
    mergedRoles[role] = { ...asObj(effRoles[role]), ...asObj(parsedRoles[role]) };
  }

  const parsedQq = asObj(parsed.qq);
  const effQq = asObj(effective.qq);
  const nextQq: PlainRecord = {
    ...parsedQq,
    group_ids: asArr<number>(parsedQq.group_ids ?? effQq.group_ids),
    read_only_group_ids: asArr<number>(parsedQq.read_only_group_ids ?? effQq.read_only_group_ids),
    private_enabled: asBool(parsedQq.private_enabled, asBool(effQq.private_enabled, false)),
  };

  const parsedRateLimit = asObj(parsedPerms.rate_limit);
  const effRateLimit = asObj(effPerms.rate_limit);
  const rateLimit: PlainRecord = {
    ...effRateLimit,
    ...parsedRateLimit,
    admin_exempt: asBool(
      parsedRateLimit.admin_exempt ?? parsedRateLimit.superadmin_exempt,
      asBool(effRateLimit.admin_exempt, true),
    ),
  };
  delete rateLimit.superadmin_exempt;

  return {
    qq: nextQq,
    acp: nextAcp,
    bridge: { ...asObj(effective.bridge), ...asObj(parsed.bridge) },
    permissions: {
      ...effPerms,
      ...parsedPerms,
      rate_limit: rateLimit,
      roles: mergedRoles,
      user_roles: { ...asObj(effPerms.user_roles), ...asObj(parsedPerms.user_roles) },
    },
    awareness: { ...asObj(effective.awareness), ...asObj(parsed.awareness) },
    humanlike: { ...asObj(effective.humanlike), ...asObj(parsed.humanlike) },
    sandbox: { ...asObj(effective.sandbox), ...asObj(parsed.sandbox) },
    firewall: { ...asObj(effective.firewall), ...asObj(parsed.firewall) },
    groups: { ...asObj(effective.groups), ...asObj(parsed.groups) },
  };
}

export function cloneSet(obj: PlainRecord, path: readonly string[], value: unknown): PlainRecord {
  const [head, ...rest] = path;
  if (!head) return obj;
  if (rest.length === 0) {
    const next = { ...obj };
    if (value === undefined) delete next[head];
    else next[head] = value;
    return next;
  }
  return {
    ...obj,
    [head]: cloneSet(asObj(obj[head]), rest, value),
  };
}

export function useConfigEditor({ enabled = true }: { readonly enabled?: boolean } = {}) {
  const { version } = useConnectionState();
  const [saved] = useCachedApiState<ConfigApiResponse>('/api/config');
  const [draftState, setDraftState] = useState<{ data: PlainRecord; version: number } | null>(null);
  const [rawState, setRawState] = useState<{ text: string; version: number } | null>(null);
  const [syncState, setSyncState] = useState<'synced' | 'syncing' | 'error' | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const dirtyRef = useRef(false);
  const savingRef = useRef(false);
  const editGenRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const draft = draftState?.version === version ? draftState.data : saved ? mergeEditableConfig(saved.parsed, saved.effective) : null;
  const rawToml = rawState?.version === version ? rawState.text : saved?.rawToml ?? '';

  useEffect(() => {
    dirtyRef.current = false;
    savingRef.current = false;
    setErrorMsg(null);
    setSyncState(null);
  }, [version]);
  const loadFromServer = useCallback(async () => {
    if (dirtyRef.current || savingRef.current) return;
    const scope = getApiCacheScope();
    try {
      await apiFetch<ConfigApiResponse>('/api/config');
      if (scope !== getApiCacheScope() || dirtyRef.current || savingRef.current) return;
      setSyncState('synced');
      setErrorMsg(null);
    } catch (err) {
      if (scope !== getApiCacheScope()) return;
      setSyncState('error');
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useLiveSync(loadFromServer, { enabled, eventTypes: ['config'], intervalMs: 15_000 });

  const persistPayload = useCallback(
    async (payload: { config?: PlainRecord; rawToml?: string; removedGroup?: string }, gen: number, scope: ReturnType<typeof getApiCacheScope>) => {
      if (!scope || scope !== getApiCacheScope()) return;
      savingRef.current = true;
      setSyncState('syncing');
      try {
        const res = await apiFetch<ConfigApiResponse>('/api/config', {
          method: 'PUT',
          body: JSON.stringify(payload.config ? { ...payload, preserveGatewayModels: true } : payload),
        });
        if (scope !== getApiCacheScope()) return;
        setCachedApiData('/api/config', res, scope);
        if (gen === editGenRef.current) {
          dirtyRef.current = false;
          setRawState(null);
          setDraftState(null);
        }
        setSyncState('synced');
        setErrorMsg(null);
      } catch (err) {
        if (scope !== getApiCacheScope()) return;
        setSyncState('error');
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        if (scope === getApiCacheScope()) savingRef.current = false;
      }
    },
    [],
  );

  const commitDraft = useCallback(
    (nextDraft: PlainRecord, immediate: boolean, removedGroup?: string) => {
      const gen = ++editGenRef.current;
      const scope = getApiCacheScope();
      dirtyRef.current = true;
      setDraftState({ data: nextDraft, version });
      setSyncState('syncing');
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (immediate) {
        void persistPayload({ config: nextDraft, removedGroup }, gen, scope);
      } else {
        timerRef.current = window.setTimeout(() => {
          void persistPayload({ config: nextDraft, removedGroup }, gen, scope);
        }, 600);
      }
    },
    [persistPayload, version],
  );

  const commitToml = useCallback(
    (nextToml: string) => {
      const gen = ++editGenRef.current;
      const scope = getApiCacheScope();
      dirtyRef.current = true;
      setRawState({ text: nextToml, version });
      setSyncState('syncing');
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      timerRef.current = window.setTimeout(() => {
        void persistPayload({ rawToml: nextToml }, gen, scope);
      }, 600);
    },
    [persistPayload, version],
  );

  const updateField = useCallback(
    (path: readonly string[], value: unknown, immediate = false) => {
      if (!draft) return;
      const removedGroup = path[0] === 'groups' && path.length === 2 && value === undefined ? path[1] : undefined;
      commitDraft(cloneSet(draft, path, value), immediate, removedGroup);
    },
    [draft, commitDraft],
  );

  const updateFields = useCallback(
    (entries: readonly (readonly [readonly string[], unknown])[], immediate = false) => {
      if (!draft || entries.length === 0) return;
      let next = draft;
      for (const [path, value] of entries) {
        next = cloneSet(next, path, value);
      }
      commitDraft(next, immediate);
    },
    [draft, commitDraft],
  );

  return {
    draft,
    rawToml,
    syncState: syncState ?? (saved ? 'synced' : 'syncing'),
    errorMsg,
    updateField,
    updateFields,
    commitToml,
    reload: loadFromServer,
  };
}
