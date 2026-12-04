import {
  getConnectionSnapshot,
  markUnauthorized,
  resolveApiUrl,
  TOKEN_STORAGE_KEY,
} from '@/lib/connection';
import { fetchCachedApiData, getApiCacheScope, invalidateApiReads } from '@/lib/api-cache';

export function getStoredToken(): string {
  const active = getConnectionSnapshot().token;
  if (active) return active;
  if (typeof window === 'undefined') return '';
  return window.localStorage.getItem(TOKEN_STORAGE_KEY) ?? '';
}

export function setStoredToken(token: string): void {
  if (typeof window === 'undefined') return;
  const trimmed = token.trim();
  if (trimmed) {
    window.localStorage.setItem(TOKEN_STORAGE_KEY, trimmed);
  } else {
    window.localStorage.removeItem(TOKEN_STORAGE_KEY);
  }
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly authRequired = false,
  ) {
    super(message);
  }
}

export interface ApiFetchInit extends RequestInit {
  readonly timeoutMs?: number;
  readonly reuseRecent?: boolean;
}

const DEFAULT_API_TIMEOUT_MS = 15_000;

function invalidationPrefixFor(path: string): string | undefined {
  const match = /^(\/api\/[^/?]+)/u.exec(path);
  return match?.[1];
}

export function apiFetch<T>(path: string, init?: ApiFetchInit): Promise<T> {
  const method = init?.method?.toUpperCase() ?? 'GET';
  if (method === 'GET' && (!init || Object.keys(init).every(key => key === 'method' || key === 'reuseRecent' || key === 'timeoutMs'))) {
    return fetchCachedApiData(path, () => requestApi<T>(path, init), init?.reuseRecent ?? false);
  }
  const scope = getApiCacheScope();
  return requestApi<T>(path, init).then(value => {
    if (method !== 'GET' && scope && scope === getApiCacheScope()) {
      const prefix = invalidationPrefixFor(path);
      // Config/firewall mutations can affect multiple views; memory evidence POSTs are pure reads.
      if (path.endsWith('/evidence') || path.endsWith('/recall-test')) {
        return value;
      }
      invalidateApiReads(prefix === '/api/config' || prefix === '/api/firewall' ? undefined : prefix);
    }
    return value;
  });
}

async function requestApi<T>(path: string, init?: ApiFetchInit): Promise<T> {
  const connection = getConnectionSnapshot();
  const token = getStoredToken();
  const { timeoutMs = DEFAULT_API_TIMEOUT_MS, reuseRecent: _reuseRecent, signal: outerSignal, ...fetchInit } = init ?? {};
  const headers = new Headers(fetchInit.headers);
  if (!headers.has('Content-Type') && fetchInit.body) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onOuterAbort = () => controller.abort();

  if (outerSignal) {
    if (outerSignal.aborted) {
      controller.abort();
    } else {
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }

  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  let res: Response;
  let text: string;
  try {
    res = await fetch(resolveApiUrl(path), {
      ...fetchInit,
      headers,
      cache: 'no-store',
      signal: controller.signal,
    });
    text = await res.text();
  } catch (err) {
    if (timedOut) {
      throw new ApiError(408, '请求超时，请重试', false);
    }
    throw err;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }

  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { message: text };
    }
  }

  if (!res.ok) {
    const rec = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    const authRequired = res.status === 401 || Boolean(rec.authRequired);
    if (authRequired && connection.version === getConnectionSnapshot().version) {
      markUnauthorized();
    }
    const msg =
      (typeof rec.message === 'string' && rec.message) ||
      (typeof rec.error === 'string' && rec.error) ||
      `HTTP ${res.status}`;
    throw new ApiError(res.status, msg, authRequired);
  }

  return parsed as T;
}

export function buildSseUrl(path: string): string {
  const url = resolveApiUrl(path);
  const token = getStoredToken();
  if (!token) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}token=${encodeURIComponent(token)}`;
}
