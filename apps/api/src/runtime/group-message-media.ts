import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { parseMessageContent, type QQInbound, type QQInboundAudio, type QQInboundImage, type QQSegment } from '@susuro/core';
import type { GroupMessageMedia } from '@susuro/contracts';
import { SusuroRuntimeService } from './susuro-runtime.service.js';

const MAX_VIDEO_BYTES = 64 * 1024 * 1024;
const CACHE_MS = 30_000;

interface Sources {
  images: readonly QQInboundImage[];
  audios: readonly QQInboundAudio[];
  videos: readonly { index: number; data: Record<string, unknown> }[];
  available: boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function audioMime(bytes: Buffer, extension: string): string {
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE') return 'audio/wav';
  if (bytes.toString('ascii', 0, 4) === 'OggS') return 'audio/ogg';
  if (bytes.toString('ascii', 0, 4) === 'fLaC') return 'audio/flac';
  if (bytes.toString('ascii', 0, 3) === 'ID3' || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0)) return 'audio/mpeg';
  if (bytes.toString('ascii', 4, 8) === 'ftyp') return 'audio/mp4';
  if (bytes.toString('ascii', 0, 4) === '#!AM') return 'audio/amr';
  const byExtension: Record<string, string> = { '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.m4a': 'audio/mp4' };
  return byExtension[extension] ?? 'application/octet-stream';
}

async function downloadVideo(data: Record<string, unknown>): Promise<{ bytes: Buffer; mimeType: string }> {
  const urlValue = typeof data.url === 'string' ? data.url : typeof data.file === 'string' ? data.file : '';
  const url = new URL(urlValue);
  if (url.protocol !== 'https:' || url.username || url.password || url.port
    || !/(^|\.)(qq\.com|qq\.com\.cn|qpic\.cn|gtimg\.cn)$/iu.test(url.hostname)) {
    throw new Error('Unsupported video source');
  }
  const declared = Number(data.file_size ?? 0);
  if (Number.isFinite(declared) && declared > MAX_VIDEO_BYTES) throw new Error('Video exceeds size limit');
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
  if (!response.ok || !response.body) throw new Error('Video unavailable');
  const sizeHeader = Number(response.headers.get('content-length') ?? 0);
  if (Number.isFinite(sizeHeader) && sizeHeader > MAX_VIDEO_BYTES) throw new Error('Video exceeds size limit');
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_VIDEO_BYTES) throw new Error('Video exceeds size limit');
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = Buffer.concat(chunks, size);
  const mimeType = bytes.toString('ascii', 4, 8) === 'ftyp' ? 'video/mp4'
    : bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) ? 'video/webm' : '';
  if (!mimeType) throw new Error('Unsupported video format');
  return { bytes, mimeType };
}

/** Resolve media only for messages already present in this group's timeline. */
@Injectable()
export class GroupMessageMediaService {
  private readonly cache = new Map<string, { expires: number; promise: Promise<Sources> }>();

  constructor(
    @Inject(SusuroRuntimeService)
    private readonly runtime: SusuroRuntimeService,
  ) {}

  private assertMessage(scope: string, message: string) {
    const item = this.runtime.awareness.getTimeline(scope, 200).find(candidate =>
      candidate.messageId === message && (candidate.kind === 'message' || candidate.kind === 'bot_reply'));
    if (!item || item.recalled || this.runtime.awareness.isMessageRecalled(scope, message)) {
      throw new NotFoundException('消息不存在或已撤回');
    }
    return item;
  }

  private sources(scope: string, message: string): Promise<Sources> {
    this.assertMessage(scope, message);
    const key = JSON.stringify([scope, message]);
    const cached = this.cache.get(key);
    if (cached && cached.expires > Date.now()) return cached.promise;
    const promise = this.readSources(scope, message);
    this.cache.set(key, { expires: Date.now() + CACHE_MS, promise });
    if (this.cache.size > 256) this.cache.delete(this.cache.keys().next().value!);
    void promise.catch(() => { if (this.cache.get(key)?.promise === promise) this.cache.delete(key); });
    return promise;
  }

  private async readSources(scope: string, message: string): Promise<Sources> {
    let segments: readonly QQSegment[] = [];
    let available = false;
    if (this.runtime.isOneBotConnected()) {
      try {
        const id = /^-?\d+$/u.test(message) && Number.isSafeInteger(Number(message)) ? Number(message) : message;
        const raw = asRecord(await this.runtime.onebot.query('get_msg', { message_id: id }, AbortSignal.timeout(10_000)));
        if (raw.group_id !== undefined && String(raw.group_id) !== scope) throw new NotFoundException('消息不属于当前群聊');
        segments = parseMessageContent(raw.message ?? raw.raw_message, this.runtime.configService.get().qq.botId).segments;
        available = Array.isArray(raw.message) || typeof raw.message === 'string' || typeof raw.raw_message === 'string';
      } catch (error) {
        if (error instanceof NotFoundException) throw error;
      }
    }
    const parsed = parseMessageContent(segments, this.runtime.configService.get().qq.botId);
    const saved = this.runtime.images.getInbound(scope, message);
    const images = parsed.images.length ? parsed.images : (saved?.images ?? []);
    const audios = parsed.audios;
    const videos = segments.flatMap((segment, index) => segment.type === 'video' ? [{ index, data: segment.data }] : []);
    return { images, audios, videos, available: available || images.length > 0 || this.runtime.audio.get(scope, message).length > 0 };
  }

  async list(scope: string, message: string): Promise<GroupMessageMedia> {
    const sources = await this.sources(scope, message);
    this.assertMessage(scope, message);
    const audioIndexes = new Set([...sources.audios.map(a => a.segmentIndex), ...this.runtime.audio.get(scope, message).map(a => a.segmentIndex)]);
    return {
      items: [
        ...sources.images.map((_, index) => ({ kind: 'image' as const, index })),
        ...[...audioIndexes].sort((a, b) => a - b).map(index => ({ kind: 'audio' as const, index })),
        ...sources.videos.map(video => ({ kind: 'video' as const, index: video.index })),
      ],
      sourceAvailable: sources.available,
    };
  }

  async download(scope: string, message: string, kind: string, index: number): Promise<{ bytes: Buffer; mimeType: string }> {
    if (!Number.isSafeInteger(index) || index < 0 || (kind !== 'audio' && index > 255)) throw new NotFoundException('媒体不存在');
    const item = this.assertMessage(scope, message);
    const sources = await this.sources(scope, message);
    this.assertMessage(scope, message);
    try {
      if (kind === 'image' && sources.images[index]) {
        const inbound: QQInbound = {
          kind: 'message', groupId: scope, messageId: message, userId: item.userId,
          botId: this.runtime.configService.get().qq.botId, segments: [], text: item.text, directText: '',
          mentionedUserIds: [], isAtBot: false, hasForward: false, imageCount: sources.images.length, faceIds: [],
          images: sources.images, ts: item.ts, trust: 'NORMAL',
        };
        const refs = this.runtime.bridge.contextStore.recordInbound(inbound).assetRefs;
        const image = await this.runtime.bridge.contextStore.readImageForVision(scope, refs[index]!);
        this.assertMessage(scope, message);
        return { bytes: Buffer.from(image.data, 'base64'), mimeType: image.mimeType };
      }
      if (kind === 'audio') {
        const source = sources.audios.find(entry => entry.segmentIndex === index);
        let audio = source ? await this.runtime.audio.downloadSource(scope, source).catch(() => undefined) : undefined;
        if (!audio) audio = await this.runtime.audio.download(scope, message, index);
        if (audio) {
          this.assertMessage(scope, message);
          return { bytes: audio.bytes, mimeType: audioMime(audio.bytes, audio.extension) };
        }
      }
      if (kind === 'video') {
        const video = sources.videos.find(entry => entry.index === index);
        if (video) {
          const result = await downloadVideo(video.data);
          this.assertMessage(scope, message);
          return result;
        }
      }
    } catch (error) {
      if (error instanceof NotFoundException) throw error;
      // A QQ URL can expire independently of the message; let a retry refresh it from OneBot.
      this.cache.delete(JSON.stringify([scope, message]));
    }
    throw new NotFoundException('媒体暂时无法获取，可能已失效或超过大小限制');
  }
}
