import type { MemoryPendingSummary } from './store.js';
import type { MemoryBatchSlice, MemoryRawMessage, MemoryWindowStrategy } from './types.js';

export interface SliceOptions {
  readonly strategy: MemoryWindowStrategy;
  readonly windowSize: number;
  readonly silenceGapMs?: number;
}

export type AutoConsolidateTriggerReason = 'pending_batch' | 'window_full' | 'silence_gap' | 'waiting';

/**
 * Pure predicate deciding whether accumulated pending/unbatched messages satisfy
 * automatic consolidation conditions without wasting LLM calls on every single chat line.
 */
export function shouldAutoConsolidate(input: {
  readonly pending: MemoryPendingSummary;
  readonly windowStrategy: MemoryWindowStrategy;
  readonly windowSize: number;
  readonly silenceGapMs: number;
  readonly now: number;
}): { readonly shouldRun: boolean; readonly reason: AutoConsolidateTriggerReason } {
  if (input.pending.pendingBatchCount > 0) {
    return { shouldRun: true, reason: 'pending_batch' };
  }
  const threshold = Math.max(3, Math.floor(input.windowSize || 20));
  if (input.pending.unbatchedMessages >= threshold) {
    return { shouldRun: true, reason: 'window_full' };
  }
  const silenceMs = Math.max(60_000, Math.floor(input.silenceGapMs || 20 * 60_000));
  if (
    input.windowStrategy === 'silence_gap'
    && input.pending.unbatchedMessages > 0
    && input.pending.lastUnbatchedMessageAt !== null
    && (input.now - input.pending.lastUnbatchedMessageAt) >= silenceMs
  ) {
    return { shouldRun: true, reason: 'silence_gap' };
  }
  return { shouldRun: false, reason: 'waiting' };
}

export function sliceMessagesIntoBatches(
  messages: readonly MemoryRawMessage[],
  options: SliceOptions,
): MemoryBatchSlice[] {
  if (messages.length === 0) return [];

  const maxWindow = Math.max(3, Math.min(200, Math.floor(options.windowSize || 20)));
  const silenceGapMs = Math.max(60_000, Math.floor(options.silenceGapMs ?? 20 * 60_000));

  const sorted = messages
    .map((msg, idx) => ({ msg, idx }))
    .sort((a, b) => (a.msg.timestamp - b.msg.timestamp) || (a.idx - b.idx))
    .map((item, idx) => {
      const maybeSeq = (item.msg as { readonly seq?: unknown }).seq;
      return {
        ...item.msg,
        seq: typeof maybeSeq === 'number' ? Number(maybeSeq) : idx + 1,
      };
    });

  const groups: Array<Array<MemoryRawMessage & { readonly seq: number }>> = [];
  let current: Array<MemoryRawMessage & { readonly seq: number }> = [];

  for (const item of sorted) {
    if (current.length === 0) {
      current.push(item);
      continue;
    }

    const prev = current[current.length - 1]!;
    const hitCountCap = current.length >= maxWindow;
    const hitSilenceGap =
      options.strategy === 'silence_gap' && item.timestamp - prev.timestamp >= silenceGapMs;

    if (hitCountCap || hitSilenceGap) {
      groups.push(current);
      current = [item];
    } else {
      current.push(item);
    }
  }

  if (current.length > 0) {
    groups.push(current);
  }

  return groups.map((group, index) => ({
    batchId: `batch-${String(index + 1).padStart(3, '0')}`,
    batchIndex: index + 1,
    startSeq: group[0]!.seq,
    endSeq: group[group.length - 1]!.seq,
    msgCount: group.length,
    startTs: group[0]!.timestamp,
    endTs: group[group.length - 1]!.timestamp,
    messages: group,
  }));
}
