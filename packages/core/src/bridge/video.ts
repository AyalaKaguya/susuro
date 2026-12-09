import type { RecordData } from '../onebot/protocol.js';

export const VIDEO_MAX_WINDOW_SECONDS = 60;

export interface ChatVideoAsset {
  readonly messageId: string;
  readonly segmentIndex: number;
  readonly senderId: number;
  readonly senderName: string;
  readonly timestamp: number;
  readonly source: RecordData;
}

export interface ChatVideoRequest {
  readonly mode: 'visual' | 'audio' | 'both';
  readonly startSec: number;
  readonly endSec?: number;
}

export interface ChatVideoResult {
  readonly duration_sec: number;
  readonly start_sec: number;
  readonly end_sec: number;
  readonly sampled_at_sec?: readonly number[];
  readonly summary?: string;
  readonly frames?: readonly { readonly timestamp_sec: number; readonly description: string }[];
  readonly audio?: {
    readonly status: 'ready' | 'absent' | 'unavailable';
    readonly text?: string;
    readonly tags?: readonly string[];
  };
}

export interface ChatVideoHooks {
  enabled(): boolean;
  inspect(scopeId: string, asset: ChatVideoAsset, request: ChatVideoRequest,
    canAccess: () => boolean, signal?: AbortSignal): Promise<ChatVideoResult>;
}
