import type { Buffer } from 'node:buffer';
import type { QQInbound } from '../onebot/protocol.js';
import type { OpaqueIdMapper } from './opaque-ids.js';

export interface ChatAudioResult {
  readonly segmentIndex: number;
  readonly status: 'pending' | 'ready' | 'failed';
  readonly text?: string;
  readonly tags?: readonly string[];
  readonly durationMs?: number;
}

export interface ChatAudioHooks {
  ingest?(inbound: QQInbound): void;
  forget?(inbound: QQInbound): void;
  get(scopeId: string, messageId: string): readonly ChatAudioResult[];
  wait(scopeId: string, messageId: string, signal?: AbortSignal): Promise<void>;
  download(scopeId: string, messageId: string, segmentIndex: number, signal?: AbortSignal): Promise<{
    readonly bytes: Buffer;
    readonly extension: string;
  } | undefined>;
}

export interface ChatImageHooks {
  ingest(inbound: QQInbound): void;
  forget(inbound: QQInbound): void;
  get(scopeId: string, messageId: string): { readonly status: 'pending' | 'ready' | 'failed'; readonly text?: string } | undefined;
  wait(scopeId: string, messageId: string, signal?: AbortSignal): Promise<void>;
}

export function projectChatAudio(mapper: OpaqueIdMapper, audio: ChatAudioResult) {
  return {
    segment_index: audio.segmentIndex,
    status: audio.status,
    ...(audio.durationMs !== undefined ? { duration_ms: audio.durationMs } : {}),
    ...(audio.text ? { transcript: mapper.sanitizeText(audio.text) } : {}),
    ...(audio.tags?.length ? { tags: audio.tags.map(tag => mapper.sanitizeText(tag)) } : {}),
  };
}
