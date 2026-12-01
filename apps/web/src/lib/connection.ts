'use client';

import { useSyncExternalStore } from 'react';
import type { HealthResponse, OverviewResponse } from '@susuro/contracts';

export interface ConnectionRecord {
  readonly serverUrl: string;
  readonly token: string;
  readonly lastUsedAt: string;
}

export type AuthStatus = 'checking' | 'authenticated' | 'unauthenticated';

export interface ConnectionSnapshot {
  readonly initialized: boolean;
  readonly serverUrl: string;
  readonly token: string;
  readonly records: readonly ConnectionRecord[];
  readonly authStatus: AuthStatus;
  readonly authRequired: boolean;
  readonly version: number;
}

export type VerifyConnectionResult =
  | {
      readonly ok: true;
      readonly serverUrl: string;
      readonly token: string;
      readonly authRequired: boolean;
      readonly overview: OverviewResponse;
    }
  | {
      readonly ok: false;
      readonly reason: 'invalid_url' | 'unreachable' | 'unauthorized' | 'error';
      readonly authRequired?: boolean;
      readonly message: string;
    };

export const SERVER_URL_STORAGE_KEY = 'susuro_console_server_url';
export const TOKEN_STORAGE_KEY = 'susuro_console_token';
export const RECORDS_STORAGE_KEY = 'susuro_console_records';
const MAX_RECORDS = 20;

const SERVER_SNAPSHOT: ConnectionSnapshot = {
  initialized: false,
  serverUrl: '',
  token: '',
  records: [],
  authStatus: 'checking',
  authRequired: false,
  version: 0,
};

let snapshot: ConnectionSnapshot = SERVER_SNAPSHOT;
const listeners = new Set<() => void>();
let storageListenerAttached = false;

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function updateSnapshot(patch: Partial<ConnectionSnapshot>): void {
  snapshot = { ...snapshot, ...patch };
  emit();
}

export function getDefaultServerUrl(): string {
  if (typeof window === 'undefined') return '';
  return window.location.origin;
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    const fallback = getDefaultServerUrl();
    if (!fallback) throw new Error('服务器地址无效');
    return fallback;
  }

  const withProtocol = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;

  const url = new URL(withProtocol);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('服务器地址无效');
  }

  let pathname = url.pathname.replace(/\/+$/, '');
  if (pathname.toLowerCase() === '/api') {
    pathname = '';
  } else if (pathname.toLowerCase().endsWith('/api')) {
    pathname = pathname.slice(0, -4);
  }

  return `${url.origin}${pathname}`;
}

export function tryNormalizeServerUrl(raw: string): string | null {
  try {
    return normalizeServerUrl(raw);
  } catch {
    return null;
  }
}

export function resolveApiUrl(path: string, overrideServerUrl?: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const defaultUrl = getDefaultServerUrl();
  const target =
    overrideServerUrl !== undefined
      ? (tryNormalizeServerUrl(overrideServerUrl) ?? defaultUrl)
      : snapshot.serverUrl || defaultUrl;

  if (!target || (defaultUrl && target === defaultUrl)) {
    return normalizedPath;
  }
  return `${target}${normalizedPath}`;
}

export function canonicalAliasKey(serverUrl: string): string {
  const normalized = tryNormalizeServerUrl(serverUrl) ?? serverUrl.trim();
  try {
    const url = new URL(normalized);
    const host =
      url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]'
        ? '__loopback__'
        : url.hostname.toLowerCase();
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    const pathname = url.pathname.replace(/\/+$/, '');
    return `${url.protocol}//${host}:${port}${pathname}`;
  } catch {
    return normalized.toLowerCase();
  }
}

export function findMatchingRecord(
  serverUrl: string,
  records: readonly ConnectionRecord[] = snapshot.records,
): ConnectionRecord | undefined {
  const normalized = tryNormalizeServerUrl(serverUrl);
  if (!normalized) return undefined;

  const exact = records.find(r => r.serverUrl === normalized);
  if (exact) return exact;

  const alias = canonicalAliasKey(normalized);
  return records.find(r => canonicalAliasKey(r.serverUrl) === alias);
}

export function filterMatchingRecords(
  query: string,
  records: readonly ConnectionRecord[] = snapshot.records,
): readonly ConnectionRecord[] {
  const sorted = [...records].sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return sorted;

  const queryNormalized = tryNormalizeServerUrl(query);
  const queryAlias = queryNormalized ? canonicalAliasKey(queryNormalized) : null;

  const score = (rec: ConnectionRecord): number => {
    if (queryNormalized && rec.serverUrl === queryNormalized) return 3;
    if (queryAlias && canonicalAliasKey(rec.serverUrl) === queryAlias) return 2;
    if (rec.serverUrl.toLowerCase().includes(trimmed)) return 1;
    return 0;
  };

  return sorted.sort((a, b) => {
    const diff = score(b) - score(a);
    return diff !== 0 ? diff : b.lastUsedAt.localeCompare(a.lastUsedAt);
  });
}

export function maskToken(token: string): string {
  const clean = token.trim();
  if (!clean) return '免密';
  if (clean.length <= 12) return '••••';
  return `${clean.slice(0, 6)}…${clean.slice(-4)}`;
}

function readRecordsFromStorage(): ConnectionRecord[] {
  if (typeof window === 'undefined') return [];
  const raw = window.localStorage.getItem(RECORDS_STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const deduped = new Map<string, ConnectionRecord>();
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.serverUrl !== 'string' || typeof rec.token !== 'string') continue;
      const normalized = tryNormalizeServerUrl(rec.serverUrl);
      if (!normalized) continue;
      const lastUsedAt =
        typeof rec.lastUsedAt === 'string' && rec.lastUsedAt
          ? rec.lastUsedAt
          : new Date().toISOString();
      const existing = deduped.get(normalized);
      if (!existing || lastUsedAt > existing.lastUsedAt) {
        deduped.set(normalized, {
          serverUrl: normalized,
          token: rec.token.trim(),
          lastUsedAt,
        });
      }
    }
    return [...deduped.values()]
      .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt))
      .slice(0, MAX_RECORDS);
  } catch {
    return [];
  }
}

function writeRecordsToStorage(records: readonly ConnectionRecord[]): void {
  if (typeof window === 'undefined') return;
  window.localStorage.setItem(RECORDS_STORAGE_KEY, JSON.stringify(records));
}

function upsertRecord(
  records: readonly ConnectionRecord[],
  serverUrl: string,
  token: string,
): ConnectionRecord[] {
  const entry: ConnectionRecord = {
    serverUrl,
    token,
    lastUsedAt: new Date().toISOString(),
  };
  return [entry, ...records.filter(r => r.serverUrl !== serverUrl)]
    .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt))
    .slice(0, MAX_RECORDS);
}

function loadStorageState(): {
  serverUrl: string;
  token: string;
  records: ConnectionRecord[];
} {
  const defaultUrl = getDefaultServerUrl();
  const storedUrlRaw = window.localStorage.getItem(SERVER_URL_STORAGE_KEY) ?? '';
  const serverUrl = tryNormalizeServerUrl(storedUrlRaw) ?? defaultUrl;
  let records = readRecordsFromStorage();
  let token = (window.localStorage.getItem(TOKEN_STORAGE_KEY) ?? '').trim();

  if (!token && serverUrl) {
    token = findMatchingRecord(serverUrl, records)?.token ?? '';
  }

  if (records.length === 0 && (token || storedUrlRaw)) {
    records = upsertRecord(records, serverUrl, token);
    writeRecordsToStorage(records);
  }

  return { serverUrl, token, records };
}

export function initConnectionStore(): ConnectionSnapshot {
  if (typeof window === 'undefined') return snapshot;

  if (!storageListenerAttached) {
    storageListenerAttached = true;
    window.addEventListener('storage', e => {
      if (
        e.key !== SERVER_URL_STORAGE_KEY &&
        e.key !== TOKEN_STORAGE_KEY &&
        e.key !== RECORDS_STORAGE_KEY
      ) {
        return;
      }
      const next = loadStorageState();
      updateSnapshot({
        initialized: true,
        serverUrl: next.serverUrl,
        token: next.token,
        records: next.records,
        version: snapshot.version + 1,
      });
    });
  }

  if (snapshot.initialized) return snapshot;

  const next = loadStorageState();
  updateSnapshot({
    initialized: true,
    serverUrl: next.serverUrl,
    token: next.token,
    records: next.records,
  });
  return snapshot;
}

export function getConnectionSnapshot(): ConnectionSnapshot {
  return snapshot;
}

export function setActiveConnection(
  serverUrl: string,
  token: string,
  opts?: { readonly authRequired?: boolean; readonly saveRecord?: boolean },
): void {
  const normalized = normalizeServerUrl(serverUrl);
  const cleanToken = token.trim();

  if (typeof window !== 'undefined') {
    window.localStorage.setItem(SERVER_URL_STORAGE_KEY, normalized);
    if (cleanToken) {
      window.localStorage.setItem(TOKEN_STORAGE_KEY, cleanToken);
    } else {
      window.localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  }

  let nextRecords = [...snapshot.records];
  if (opts?.saveRecord !== false) {
    nextRecords = upsertRecord(nextRecords, normalized, cleanToken);
    writeRecordsToStorage(nextRecords);
  }

  updateSnapshot({
    initialized: true,
    serverUrl: normalized,
    token: cleanToken,
    records: nextRecords,
    authStatus: 'authenticated',
    authRequired: opts?.authRequired ?? snapshot.authRequired,
    version: snapshot.version + 1,
  });
}

export function removeConnectionRecord(serverUrl: string): void {
  const target = tryNormalizeServerUrl(serverUrl) ?? serverUrl.trim();
  const nextRecords = snapshot.records.filter(r => r.serverUrl !== target);
  writeRecordsToStorage(nextRecords);
  updateSnapshot({ records: nextRecords });
}

export function setAuthStatus(status: AuthStatus, authRequired?: boolean): void {
  updateSnapshot({
    authStatus: status,
    ...(authRequired !== undefined ? { authRequired } : {}),
  });
}

export function markUnauthorized(): void {
  if (snapshot.authStatus === 'unauthenticated' && snapshot.authRequired) return;
  updateSnapshot({
    authStatus: 'unauthenticated',
    authRequired: true,
  });
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 10_000,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyConnection(
  serverUrl: string,
  token: string,
): Promise<VerifyConnectionResult> {
  let normalized: string;
  try {
    normalized = normalizeServerUrl(serverUrl);
  } catch {
    return {
      ok: false,
      reason: 'invalid_url',
      message: '服务器地址无效',
    };
  }

  const cleanToken = token.trim();
  let authRequired = false;

  try {
    const healthRes = await fetchWithTimeout(resolveApiUrl('/api/health', normalized), {
      cache: 'no-store',
    });
    if (!healthRes.ok) {
      return {
        ok: false,
        reason: 'unreachable',
        message: '无法连接服务器',
      };
    }
    const health = (await healthRes.json()) as Partial<HealthResponse> | null;
    if (!health || health.ok !== true) {
      return {
        ok: false,
        reason: 'unreachable',
        message: '无法连接服务器',
      };
    }
    authRequired = Boolean(health.authRequired);
  } catch {
    return {
      ok: false,
      reason: 'unreachable',
      message: '无法连接服务器',
    };
  }

  try {
    const headers = new Headers();
    if (cleanToken) {
      headers.set('Authorization', `Bearer ${cleanToken}`);
    }
    const overviewRes = await fetchWithTimeout(resolveApiUrl('/api/overview', normalized), {
      cache: 'no-store',
      headers,
    });
    if (overviewRes.status === 401) {
      return {
        ok: false,
        reason: 'unauthorized',
        authRequired: true,
        message: cleanToken ? 'Token 不匹配' : '需要 Token',
      };
    }
    if (!overviewRes.ok) {
      return {
        ok: false,
        reason: 'error',
        authRequired,
        message: `HTTP ${overviewRes.status}`,
      };
    }
    const overview = (await overviewRes.json()) as OverviewResponse;
    return {
      ok: true,
      serverUrl: normalized,
      token: cleanToken,
      authRequired,
      overview,
    };
  } catch {
    return {
      ok: false,
      reason: 'unreachable',
      authRequired,
      message: '无法连接服务器',
    };
  }
}

function subscribeConnection(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getClientSnapshot(): ConnectionSnapshot {
  return snapshot;
}

function getServerSnapshot(): ConnectionSnapshot {
  return SERVER_SNAPSHOT;
}

export function useConnectionState(): ConnectionSnapshot {
  return useSyncExternalStore(subscribeConnection, getClientSnapshot, getServerSnapshot);
}
