import type { QQActionResult, QQConnectionEvent, QQInbound } from '../../onebot/client.js';
import type { SusuroConfig } from '../config/schema.js';
import type { ChatVideoAsset, ChatVideoResult } from '../../bridge/video.js';

export type CoreDomainEvent =
  | { readonly type: 'onebot.connection'; readonly ts: number; readonly event: QQConnectionEvent }
  | { readonly type: 'onebot.inbound'; readonly ts: number; readonly scopeId: string; readonly inbound: QQInbound }
  | { readonly type: 'onebot.outbound'; readonly ts: number; readonly scopeId: string; readonly result: QQActionResult }
  | { readonly type: 'chat.inbound.accepted'; readonly ts: number; readonly scopeId: string; readonly inbound: QQInbound }
  | { readonly type: 'config.reloaded'; readonly ts: number; readonly config: SusuroConfig; readonly summary: Record<string, unknown> }
  | { readonly type: 'gateway.credentials.updated'; readonly ts: number; readonly providerId: string }
  | { readonly type: 'memory.ingested'; readonly ts: number; readonly scopeId: string; readonly count: number }
  | { readonly type: 'chat.video.inspected'; readonly ts: number; readonly scopeId: string;
      readonly asset: Omit<ChatVideoAsset, 'source'>; readonly result: ChatVideoResult }
  | { readonly type: 'memory.batch.completed'; readonly ts: number; readonly scopeId: string; readonly batchId: string }
  | { readonly type: 'memory.status.changed'; readonly ts: number; readonly scopeId: string; readonly summary: string; readonly data?: Record<string, unknown> }
  | { readonly type: 'scheduled_task.updated'; readonly ts: number; readonly scopeId?: string; readonly summary: string; readonly data?: Record<string, unknown> }
  | { readonly type: 'runtime.notice'; readonly ts: number; readonly scopeId?: string; readonly summary: string; readonly data?: Record<string, unknown> };

export type CoreDomainEventType = CoreDomainEvent['type'];
export type CoreDomainEventOf<T extends CoreDomainEventType> = Extract<CoreDomainEvent, { type: T }>;

/**
 * Strongly-typed, error-isolated in-process domain event bus.
 * Decouples producers (OneBot, Firewall, Bridge, Memory, Pipelines) from
 * consumers (SSE gateway, traffic telemetry, memory ingestion, etc.).
 */
export class DomainEventBus {
  private readonly typedListeners = new Map<CoreDomainEventType, Set<(event: CoreDomainEvent) => void>>();
  private readonly anyListeners = new Set<(event: CoreDomainEvent) => void>();

  on<T extends CoreDomainEventType>(
    type: T,
    listener: (event: CoreDomainEventOf<T>) => void,
  ): () => void {
    let set = this.typedListeners.get(type);
    if (!set) {
      set = new Set();
      this.typedListeners.set(type, set);
    }
    const wrapped = listener as (event: CoreDomainEvent) => void;
    set.add(wrapped);
    return () => {
      set?.delete(wrapped);
      if (set && set.size === 0) this.typedListeners.delete(type);
    };
  }

  onAny(listener: (event: CoreDomainEvent) => void): () => void {
    this.anyListeners.add(listener);
    return () => {
      this.anyListeners.delete(listener);
    };
  }

  emit<T extends CoreDomainEvent>(event: T): void {
    const typed = this.typedListeners.get(event.type);
    if (typed) {
      for (const listener of [...typed]) {
        try {
          listener(event);
        } catch (err) {
          process.stderr.write(
            `[susuro:bus] listener error on "${event.type}": ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }
    }
    if (this.anyListeners.size > 0) {
      for (const listener of [...this.anyListeners]) {
        try {
          listener(event);
        } catch (err) {
          process.stderr.write(
            `[susuro:bus] wildcard listener error on "${event.type}": ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }
    }
  }

  listenerCount(type?: CoreDomainEventType): number {
    if (type !== undefined) {
      return this.typedListeners.get(type)?.size ?? 0;
    }
    let total = this.anyListeners.size;
    for (const set of this.typedListeners.values()) {
      total += set.size;
    }
    return total;
  }

  clear(): void {
    this.typedListeners.clear();
    this.anyListeners.clear();
  }
}
