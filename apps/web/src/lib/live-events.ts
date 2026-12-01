'use client';

import type { ConsoleStreamEvent } from '@susuro/contracts';

export type RuntimeEventListener = (event: ConsoleStreamEvent) => void;

interface SubscriberEntry {
  readonly key: string;
  readonly url: string;
  readonly listener: RuntimeEventListener;
}

const HIDDEN_CLOSE_GRACE_MS = 5_000;
const STALE_RECONNECT_MS = 40_000;
const STALE_CHECK_INTERVAL_MS = 15_000;

const subscribers = new Map<symbol, SubscriberEntry>();
let activeEs: EventSource | null = null;
let activeKey = '';
let lastActivityAt = 0;
let hiddenCloseTimer: number | null = null;
let staleCheckTimer: number | null = null;
let listenersAttached = false;

function clearHiddenTimer(): void {
  if (hiddenCloseTimer !== null) {
    window.clearTimeout(hiddenCloseTimer);
    hiddenCloseTimer = null;
  }
}

function clearStaleTimer(): void {
  if (staleCheckTimer !== null) {
    window.clearInterval(staleCheckTimer);
    staleCheckTimer = null;
  }
}

function closeStream(): void {
  if (activeEs) {
    activeEs.close();
    activeEs = null;
  }
  activeKey = '';
  lastActivityAt = 0;
}

function openStream(key: string, url: string): void {
  if (typeof EventSource === 'undefined' || typeof document === 'undefined') {
    return;
  }
  closeStream();
  const es = new EventSource(url);
  activeEs = es;
  activeKey = key;
  lastActivityAt = Date.now();

  es.onopen = () => {
    if (activeEs === es) {
      lastActivityAt = Date.now();
    }
  };

  es.addEventListener('heartbeat', () => {
    if (activeEs === es) {
      lastActivityAt = Date.now();
    }
  });

  es.addEventListener('runtime', ev => {
    if (activeEs === es) {
      lastActivityAt = Date.now();
    }
    let parsed: ConsoleStreamEvent;
    try {
      parsed = JSON.parse((ev as MessageEvent).data) as ConsoleStreamEvent;
    } catch {
      return;
    }
    for (const entry of subscribers.values()) {
      try {
        entry.listener(parsed);
      } catch {
        // Isolate subscriber callback failures
      }
    }
  });
}

function ensureGlobalListeners(): void {
  if (listenersAttached || typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }
  listenersAttached = true;
  document.addEventListener('visibilitychange', () => reconcile(false));
  window.addEventListener('online', () => reconcile(true));
}

function getDesiredStream(): { readonly key: string; readonly url: string } | null {
  let latest: SubscriberEntry | null = null;
  for (const entry of subscribers.values()) {
    latest = entry;
  }
  return latest ? { key: latest.key, url: latest.url } : null;
}

function reconcile(forceReconnect = false): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }

  const desired = getDesiredStream();
  if (!desired) {
    clearHiddenTimer();
    clearStaleTimer();
    closeStream();
    return;
  }

  if (document.visibilityState === 'hidden') {
    clearStaleTimer();
    if (hiddenCloseTimer === null && activeEs) {
      hiddenCloseTimer = window.setTimeout(() => {
        hiddenCloseTimer = null;
        if (document.visibilityState === 'hidden') {
          closeStream();
        }
      }, HIDDEN_CLOSE_GRACE_MS);
    }
    return;
  }

  clearHiddenTimer();

  if (staleCheckTimer === null) {
    staleCheckTimer = window.setInterval(() => {
      if (document.visibilityState !== 'visible' || !activeEs) return;
      if (
        activeEs.readyState === EventSource.CLOSED ||
        (lastActivityAt > 0 && Date.now() - lastActivityAt > STALE_RECONNECT_MS)
      ) {
        reconcile(true);
      }
    }, STALE_CHECK_INTERVAL_MS);
  }

  const isStale =
    activeEs !== null &&
    lastActivityAt > 0 &&
    Date.now() - lastActivityAt > STALE_RECONNECT_MS;

  if (
    forceReconnect ||
    !activeEs ||
    activeKey !== desired.key ||
    activeEs.readyState === EventSource.CLOSED ||
    isStale
  ) {
    openStream(desired.key, desired.url);
  }
}

/**
 * Subscribes to the tab-wide shared SSE stream, closing cleanly when hidden or idle.
 */
export function subscribeRuntimeEvents(
  streamKey: string,
  streamUrl: string,
  listener: RuntimeEventListener,
): () => void {
  ensureGlobalListeners();
  const id = Symbol('sse-subscriber');
  subscribers.set(id, { key: streamKey, url: streamUrl, listener });
  reconcile(false);

  return () => {
    subscribers.delete(id);
    reconcile(false);
  };
}
