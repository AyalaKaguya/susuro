import type { RecordData } from '../onebot/protocol.js';
import { downloadQqBoundedBytes } from './qq-profile.js';

export const VIDEO_MAX_WINDOW_SECONDS = 60;
export const MAX_VIDEO_BYTES = 64 * 1024 * 1024;

export function videoFileMime(name: string | undefined): 'video/mp4' | 'video/webm' | undefined {
  if (/\.(?:mp4|m4v|mov|3gp)$/iu.test(name ?? '')) return 'video/mp4';
  if (/\.(?:webm|mkv)$/iu.test(name ?? '')) return 'video/webm';
  return undefined;
}

export function detectVideoMime(bytes: Buffer): 'video/mp4' | 'video/webm' | undefined {
  if (bytes.toString('ascii', 4, 8) === 'ftyp') return 'video/mp4';
  if (bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'video/webm';
  return undefined;
}

export interface LocalVideoFile {
  readonly bytes: Buffer;
  readonly mimeType: 'video/mp4' | 'video/webm';
}

export async function downloadVideo(source: RecordData, signal?: AbortSignal): Promise<LocalVideoFile> {
  const url = typeof source.url === 'string' && source.url.trim() ? source.url
    : typeof source.file === 'string' ? source.file : '';
  if (Number(source.file_size ?? source.size ?? 0) > MAX_VIDEO_BYTES) throw new Error('视频超过 64 MiB 大小限制');
  const { buffer: bytes } = await downloadQqBoundedBytes(url, MAX_VIDEO_BYTES, 30_000, true, signal);
  const mimeType = detectVideoMime(bytes);
  if (!mimeType) throw new Error('视频容器格式无法识别');
  return { bytes, mimeType };
}

export interface ChatVideoEvidence {
  readonly messageId: string;
  readonly segmentIndex: number;
  readonly senderId: number;
  readonly senderName: string;
  readonly timestamp: number;
}

export type ChatVideoAsset =
  | { readonly kind: 'video'; readonly assetRef: string; readonly evidence: ChatVideoEvidence; readonly source: RecordData }
  | { readonly kind: 'file'; readonly assetRef: string; readonly evidence?: ChatVideoEvidence };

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
  inspect(scopeId: string, file: LocalVideoFile, request: ChatVideoRequest,
    canAccess: () => boolean, signal?: AbortSignal): Promise<ChatVideoResult>;
  recordEvidence?(scopeId: string, evidence: ChatVideoEvidence, result: ChatVideoResult): void;
}
