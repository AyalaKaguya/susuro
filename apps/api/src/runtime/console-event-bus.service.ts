import { Injectable, ServiceUnavailableException, type OnModuleDestroy } from '@nestjs/common';
import { Observable, Subject, concat, endWith, finalize, from, ignoreElements, map, merge, share, takeUntil, timer } from 'rxjs';
import type { QQInbound } from '@susuro/core';
import type { ConsoleStreamEvent } from '@susuro/contracts';

const MAX_EVENTS = 120;
const MAX_SSE_CLIENTS = 64;
const INBOUND_COALESCE_MS = 350;
const MEMORY_COALESCE_MS = 750;
const IMMEDIATE_MEMORY_ACTIONS = new Set([
  'consolidate_done',
  'consolidate_failed',
  'consolidate_cancelled',
  'reset',
  'deleted',
]);

interface PendingMemoryEvent {
  summary: string;
  data: Record<string, unknown>;
  count: number;
  timer?: NodeJS.Timeout;
}

/**
 * Centralized console SSE & event hub.
 * - Single shared 15s heartbeat observable across all connected SSE clients.
 * - Coalesces bursty `inbound` (350ms) and per-scope `memory` (750ms) updates.
 * - Supports `Last-Event-ID` ring-buffer replay and caps concurrent SSE clients.
 */
@Injectable()
export class ConsoleEventBusService implements OnModuleDestroy {
  private readonly eventSubject = new Subject<ConsoleStreamEvent>();
  private readonly recentEvents: ConsoleStreamEvent[] = [];
  private readonly sharedHeartbeat$: Observable<{ type: string; data: Record<string, unknown> }>;
  private readonly pendingMemoryByScope = new Map<string, PendingMemoryEvent>();
  private eventSeq = 0;
  private activeClients = 0;
  private onebotState: 'disconnected' | 'open' | 'closed' | 'error' = 'disconnected';
  private lastInboundEmitAt = 0;
  private pendingInboundCount = 0;
  private pendingInboundLast: QQInbound | null = null;
  private inboundCoalesceTimer?: NodeJS.Timeout;

  constructor() {
    this.sharedHeartbeat$ = timer(0, 15_000).pipe(
      map(() => ({
        type: 'heartbeat',
        data: { ts: new Date().toISOString(), onebotState: this.onebotState },
      })),
      // A pending SSE heartbeat must finish along with the event stream on shutdown.
      takeUntil(this.eventSubject.pipe(ignoreElements(), endWith(true))),
      share(),
    );
  }

  onModuleDestroy(): void {
    if (this.inboundCoalesceTimer) {
      clearTimeout(this.inboundCoalesceTimer);
      this.inboundCoalesceTimer = undefined;
    }
    for (const pending of this.pendingMemoryByScope.values()) {
      if (pending.timer) clearTimeout(pending.timer);
    }
    this.pendingMemoryByScope.clear();
    this.eventSubject.complete();
  }

  setOneBotState(state: 'disconnected' | 'open' | 'closed' | 'error'): void {
    this.onebotState = state;
  }

  getActiveClientCount(): number {
    return this.activeClients;
  }

  getRecentEvents(): ConsoleStreamEvent[] {
    return [...this.recentEvents].reverse();
  }

  pushEvent(
    type: ConsoleStreamEvent['type'],
    summary: string,
    data: Record<string, unknown>,
    explicitScopeId?: string,
  ): ConsoleStreamEvent {
    const scopeId = explicitScopeId
      ?? (typeof data.scopeId === 'string' ? data.scopeId : typeof data.groupId === 'string' ? data.groupId : undefined);
    const item: ConsoleStreamEvent = {
      id: `ev-${++this.eventSeq}`,
      ts: new Date().toISOString(),
      type,
      ...(scopeId ? { scopeId } : {}),
      summary,
      data,
    };
    this.recentEvents.push(item);
    if (this.recentEvents.length > MAX_EVENTS) {
      this.recentEvents.shift();
    }
    this.eventSubject.next(item);
    return item;
  }

  emitInbound(inbound: QQInbound): void {
    const now = Date.now();
    const elapsed = now - this.lastInboundEmitAt;
    if (elapsed >= INBOUND_COALESCE_MS && !this.inboundCoalesceTimer) {
      this.lastInboundEmitAt = now;
      this.pushInboundEvent(inbound, 1);
      return;
    }

    this.pendingInboundCount += 1;
    this.pendingInboundLast = inbound;
    if (!this.inboundCoalesceTimer) {
      const waitMs = Math.max(50, INBOUND_COALESCE_MS - elapsed);
      this.inboundCoalesceTimer = setTimeout(() => {
        this.inboundCoalesceTimer = undefined;
        const count = this.pendingInboundCount;
        const latest = this.pendingInboundLast;
        this.pendingInboundCount = 0;
        this.pendingInboundLast = null;
        if (latest && count > 0) {
          this.lastInboundEmitAt = Date.now();
          this.pushInboundEvent(latest, count);
        }
      }, waitMs);
      this.inboundCoalesceTimer.unref?.();
    }
  }

  emitMemory(summary: string, data: Record<string, unknown>): void {
    const scopeId = typeof data.scopeId === 'string' ? data.scopeId : 'global';
    const action = typeof data.action === 'string' ? data.action : undefined;
    if (action && IMMEDIATE_MEMORY_ACTIONS.has(action)) {
      this.flushMemoryScope(scopeId);
      this.pushEvent('memory', summary, data, scopeId === 'global' ? undefined : scopeId);
      return;
    }

    const existing = this.pendingMemoryByScope.get(scopeId);
    if (existing) {
      existing.summary = summary;
      existing.data = data;
      existing.count += 1;
      return;
    }

    const entry: PendingMemoryEvent = { summary, data, count: 1 };
    entry.timer = setTimeout(() => {
      this.flushMemoryScope(scopeId);
    }, MEMORY_COALESCE_MS);
    entry.timer.unref?.();
    this.pendingMemoryByScope.set(scopeId, entry);
  }

  flushMemoryScope(scopeId: string): void {
    const entry = this.pendingMemoryByScope.get(scopeId);
    if (!entry) return;
    this.pendingMemoryByScope.delete(scopeId);
    if (entry.timer) clearTimeout(entry.timer);
    const mergedData = entry.count > 1 ? { ...entry.data, coalescedCount: entry.count } : entry.data;
    this.pushEvent('memory', entry.summary, mergedData, scopeId === 'global' ? undefined : scopeId);
  }

  streamEvents(lastEventId?: string): Observable<{ data: unknown; id?: string; type?: string }> {
    if (this.activeClients >= MAX_SSE_CLIENTS) {
      throw new ServiceUnavailableException('SSE 连接数已达上限，请稍后重试');
    }

    let replayEvents: ConsoleStreamEvent[] = [];
    if (lastEventId) {
      const idx = this.recentEvents.findIndex(ev => ev.id === lastEventId);
      if (idx >= 0 && idx < this.recentEvents.length - 1) {
        replayEvents = this.recentEvents.slice(idx + 1);
      }
    }

    const replay$ = from(replayEvents).pipe(
      map(ev => ({ id: ev.id, type: 'runtime', data: ev })),
    );
    const live$ = this.eventSubject.asObservable().pipe(
      map(ev => ({ id: ev.id, type: 'runtime', data: ev })),
    );

    return new Observable<{ data: unknown; id?: string; type?: string }>(subscriber => {
      if (this.activeClients >= MAX_SSE_CLIENTS) {
        subscriber.error(new ServiceUnavailableException('SSE 连接数已达上限，请稍后重试'));
        return;
      }
      this.activeClients += 1;
      const stream$ = merge(concat(replay$, live$), this.sharedHeartbeat$).pipe(
        finalize(() => {
          this.activeClients = Math.max(0, this.activeClients - 1);
        }),
      );
      const sub = stream$.subscribe(subscriber);
      return () => sub.unsubscribe();
    });
  }

  private pushInboundEvent(inbound: QQInbound, batchedCount: number): void {
    const summary = batchedCount > 1
      ? `Inbound burst (${batchedCount} msgs), latest in ${inbound.groupId}`
      : `Inbound ${inbound.kind} in ${inbound.groupId} from ${inbound.userId}`;
    this.pushEvent('inbound', summary, {
      kind: inbound.kind,
      groupId: inbound.groupId,
      scopeId: inbound.groupId,
      userId: inbound.userId,
      isAtBot: inbound.isAtBot,
      textPreview: inbound.text.slice(0, 120),
      batchedCount,
    }, inbound.groupId);
  }
}
