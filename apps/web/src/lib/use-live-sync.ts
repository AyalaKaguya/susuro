'use client';

import { useEffect, useRef } from 'react';
import { buildSseUrl } from '@/lib/api';
import { useConnectionState } from '@/lib/connection';
import { subscribeRuntimeEvents } from '@/lib/live-events';

let hookOrderSeq = 0;

export interface LiveSyncOptions {
  readonly enabled?: boolean;
  readonly key?: string;
  readonly scopeId?: string;
  readonly eventTypes?: readonly string[];
  readonly intervalMs?: number;
  readonly minGapMs?: number;
}

export function useLiveSync(
  onSync: () => void | Promise<void>,
  options?: LiveSyncOptions,
): void {
  const syncRef = useRef(onSync);
  syncRef.current = onSync;

  const { authStatus, version } = useConnectionState();
  const eventTypesKey = options?.eventTypes ? options.eventTypes.join(',') : '*';
  const intervalMs = options?.intervalMs ?? 30_000;
  const minGapMs = options?.minGapMs ?? 1_200;
  const enabled = options?.enabled ?? true;
  const key = options?.key;
  const scopeId = options?.scopeId;

  useEffect(() => {
    if (!enabled || authStatus !== 'authenticated') {
      return;
    }

    let disposed = false;
    let inFlight = false;
    let pending = false;
    let dirtyWhileHidden = false;
    let lastRunAt = 0;
    let cooldownTimer: number | null = null;
    let wakeTimer: number | null = null;
    const staggerMs = 80 + (hookOrderSeq++ % 4) * 90;

    const execute = async () => {
      if (disposed || inFlight) return;
      inFlight = true;
      pending = false;
      dirtyWhileHidden = false;
      lastRunAt = Date.now();
      try {
        await Promise.resolve(syncRef.current());
      } finally {
        inFlight = false;
        if (pending && !disposed) {
          trigger(false);
        }
      }
    };

    const trigger = (immediate = false) => {
      if (disposed) return;
      if (inFlight) {
        pending = true;
        return;
      }
      if (!immediate && minGapMs > 0) {
        const elapsed = Date.now() - lastRunAt;
        if (elapsed < minGapMs) {
          pending = true;
          if (cooldownTimer === null) {
            cooldownTimer = window.setTimeout(() => {
              cooldownTimer = null;
              if (!disposed) {
                void execute();
              }
            }, minGapMs - elapsed);
          }
          return;
        }
      }
      if (cooldownTimer !== null) {
        window.clearTimeout(cooldownTimer);
        cooldownTimer = null;
      }
      void execute();
    };

    const scheduleWakeSync = (minElapsedMs: number) => {
      if (disposed || document.visibilityState !== 'visible') return;
      if (!dirtyWhileHidden && Date.now() - lastRunAt < minElapsedMs) return;
      if (wakeTimer !== null) return;
      wakeTimer = window.setTimeout(() => {
        wakeTimer = null;
        if (!disposed && document.visibilityState === 'visible') {
          dirtyWhileHidden = false;
          trigger(false);
        }
      }, staggerMs);
    };

    trigger(true);

    const allowedTypes = eventTypesKey === '*' ? null : new Set(eventTypesKey.split(','));
    const sseUrl = buildSseUrl('/api/events');
    const unsubscribe = subscribeRuntimeEvents(`${version}:${sseUrl}`, sseUrl, parsed => {
      if (allowedTypes && (!parsed.type || !allowedTypes.has(parsed.type))) {
        return;
      }
      if (scopeId && parsed.data && typeof parsed.data === 'object') {
        const data = parsed.data as Record<string, unknown>;
        const eventScope = typeof data.scopeId === 'string'
          ? data.scopeId
          : typeof data.groupId === 'string'
            ? data.groupId
            : undefined;
        if (eventScope && eventScope !== scopeId) {
          return;
        }
      }
      if (document.visibilityState !== 'visible') {
        dirtyWhileHidden = true;
        return;
      }
      trigger(false);
    });

    const onFocus = () => scheduleWakeSync(Math.max(minGapMs, 3_000));
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        scheduleWakeSync(Math.max(minGapMs, 2_000));
      }
    };

    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);

    const timer =
      intervalMs > 0
        ? window.setInterval(() => {
            if (document.visibilityState === 'visible') {
              trigger(false);
            }
          }, intervalMs)
        : null;

    return () => {
      disposed = true;
      unsubscribe();
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      if (cooldownTimer !== null) {
        window.clearTimeout(cooldownTimer);
      }
      if (wakeTimer !== null) {
        window.clearTimeout(wakeTimer);
      }
      if (timer !== null) {
        window.clearInterval(timer);
      }
    };
  }, [authStatus, version, enabled, key, scopeId, eventTypesKey, intervalMs, minGapMs]);
}
