'use client';

import { useCallback, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react';
import { getApiCacheScope, getCachedApiData, setCachedApiData, subscribeCachedApiData } from '@/lib/api-cache';
import { resolveApiUrl, useConnectionState } from '@/lib/connection';

export function useCachedApiState<T>(path: string | null): [T | null, Dispatch<SetStateAction<T | null>>] {
  const { authStatus } = useConnectionState();
  const scope = authStatus === 'authenticated' ? getApiCacheScope() : null;
  const url = path && scope ? resolveApiUrl(path) : null;
  const subscribe = useCallback((listener: () => void) => (
    url ? subscribeCachedApiData(url, listener) : () => {}
  ), [url]);
  const getSnapshot = useCallback(() => path && scope ? getCachedApiData<T>(path) : null, [path, scope]);
  const value = useSyncExternalStore(subscribe, getSnapshot, () => null);
  const setValue = useCallback<Dispatch<SetStateAction<T | null>>>(update => {
    if (!path || !scope || scope !== getApiCacheScope()) return;
    const next = typeof update === 'function'
      ? (update as (current: T | null) => T | null)(getCachedApiData<T>(path))
      : update;
    setCachedApiData(path, next, scope);
  }, [path, scope]);
  return [value, setValue];
}
