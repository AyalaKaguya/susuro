import { getConnectionSnapshot, resolveApiUrl } from './connection';

const CACHE_LIMIT = 96;
const FRESH_FOR_MS = 1_500;
const cachedPath = /^\/api\/(?:overview(?:\/traffic)?|groups(?:\/[^/]+)?|personas(?:\/[^/]+)?|agent\/(?:overview|sessions|scopes\/[^/]+\/runtime)|humanlike\/(?:status|decisions)|memory(?:\/scopes(?:\/[^/]+(?:\/(?:hints|graph|messages|episodes|social|traces))?)?)?|firewall(?:\/scopes\/[^/]+)?|directory|permissions|sandboxes|audit|models|scheduled-tasks|tokens(?:\/usage)?|config(?:\/acp(?:\/skills)?)?)(?:\?|$)/u;

export interface ApiCacheScope {
  readonly version: number;
  readonly serverUrl: string;
  readonly token: string;
}

let scope: ApiCacheScope | null = null;
let writeRevision = 0;
const entries = new Map<string, { value: unknown; time: number; revision: number }>();
const requests = new Map<string, Promise<unknown>>();
const listeners = new Map<string, Set<() => void>>();

export function getApiCacheScope(): ApiCacheScope | null {
  if (typeof window === 'undefined') return null;
  const { version, serverUrl, token, authStatus } = getConnectionSnapshot();
  if (authStatus !== 'authenticated') {
    if (scope) {
      scope = null;
      entries.clear();
      requests.clear();
    }
    return null;
  }
  if (!scope || scope.version !== version || scope.serverUrl !== serverUrl || scope.token !== token) {
    scope = { version, serverUrl, token };
    entries.clear();
    requests.clear();
  }
  return scope;
}

function publish(url: string, value: unknown): void {
  const unchanged = Object.is(entries.get(url)?.value ?? null, value);
  entries.delete(url);
  if (value !== null && value !== undefined) entries.set(url, { value, time: Date.now(), revision: writeRevision });
  if (entries.size > CACHE_LIMIT) {
    let removed = false;
    for (const key of entries.keys()) {
      if (!listeners.get(key)?.size) {
        entries.delete(key);
        removed = true;
        break;
      }
    }
    if (!removed) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) {
        entries.delete(oldest);
        for (const listener of listeners.get(oldest) ?? []) listener();
      }
    }
  }
  if (!unchanged) for (const listener of listeners.get(url) ?? []) listener();
}

export function subscribeCachedApiData(url: string, listener: () => void): () => void {
  const subscriptions = listeners.get(url) ?? new Set<() => void>();
  subscriptions.add(listener);
  listeners.set(url, subscriptions);
  return () => {
    subscriptions.delete(listener);
    if (subscriptions.size === 0) listeners.delete(url);
  };
}

export function getCachedApiData<T>(path: string): T | null {
  if (!getApiCacheScope() || !cachedPath.test(path)) return null;
  return (entries.get(resolveApiUrl(path))?.value as T | undefined) ?? null;
}

export function setCachedApiData(path: string, value: unknown, requestScope = getApiCacheScope()): void {
  if (!requestScope || requestScope !== getApiCacheScope() || !cachedPath.test(path)) return;
  const url = resolveApiUrl(path);
  requests.delete(url);
  publish(url, value);
}

export function invalidateApiReads(pathPrefix?: string): void {
  writeRevision++;
  if (!pathPrefix) {
    requests.clear();
    return;
  }
  const normalizedPrefix = resolveApiUrl(pathPrefix);
  for (const key of requests.keys()) {
    if (key.startsWith(normalizedPrefix)) requests.delete(key);
  }
  for (const key of entries.keys()) {
    if (key.startsWith(normalizedPrefix)) {
      const existing = entries.get(key);
      if (existing) entries.set(key, { ...existing, time: 0 });
    }
  }
}

export function fetchCachedApiData<T>(path: string, fetcher: () => Promise<T>, reuseRecent: boolean): Promise<T> {
  const requestScope = getApiCacheScope();
  if (!requestScope || !cachedPath.test(path)) return fetcher();
  const url = resolveApiUrl(path);
  const existing = requests.get(url);
  if (existing) return existing as Promise<T>;
  const cached = entries.get(url);
  if (reuseRecent && cached?.revision === writeRevision && Date.now() - cached.time < FRESH_FOR_MS) {
    return Promise.resolve(cached.value as T);
  }

  const requestRevision = writeRevision;
  const promise = fetcher().then(value => {
    if (requestRevision === writeRevision && requestScope === getApiCacheScope() && requests.get(url) === promise) {
      publish(url, value);
    }
    return value;
  }).finally(() => {
    if (requests.get(url) === promise) requests.delete(url);
  });
  requests.set(url, promise);
  return promise;
}
