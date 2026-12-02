import type { MemoryPendingSummary } from './store.js';
import type { MemoryBatchSlice, MemoryRawMessage, MemoryWindowStrategy } from './types.js';

export interface SliceOptions {
  readonly strategy: MemoryWindowStrategy;
  readonly windowSize: number;
  readonly silenceGapMs?: number;
  readonly preserveInputOrder?: boolean;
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
  if (input.pending.pendingBatchCount > 0 || input.pending.failedBatchCount > 0) {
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

  const ordered = [...messages];
  if (!options.preserveInputOrder) {
    ordered.sort((a, b) => a.timestamp - b.timestamp);
  }

  const groups: Array<Array<MemoryRawMessage & { readonly seq: number }>> = [];
  let current: Array<MemoryRawMessage & { readonly seq: number }> = [];
  let latestTimestamp = Number.NEGATIVE_INFINITY;

  for (const [index, message] of ordered.entries()) {
    const hitCountCap = current.length >= maxWindow;
    const hitSilenceGap =
      current.length > 0 && options.strategy === 'silence_gap'
      && message.timestamp - latestTimestamp >= silenceGapMs;

    if (hitCountCap || hitSilenceGap) {
      groups.push(current);
      current = [];
      latestTimestamp = Number.NEGATIVE_INFINITY;
    }
    const storedSeq = (message as { readonly seq?: unknown }).seq;
    const seq = typeof storedSeq === 'number' ? storedSeq : index + 1;
    current.push({ ...message, seq });
    latestTimestamp = Math.max(latestTimestamp, message.timestamp);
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
    startTs: Math.min(...group.map(message => message.timestamp)),
    endTs: Math.max(...group.map(message => message.timestamp)),
    messages: group,
  }));
}
