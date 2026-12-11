import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { downloadVideo, parseMessageContent, videoFileMime, type QQInbound, type QQInboundAudio, type QQInboundImage, type QQSegment } from '@susuro/core';
import type { GroupMessageMedia } from '@susuro/contracts';
import { SusuroRuntimeService } from './susuro-runtime.service.js';

const CACHE_MS = 30_000;

interface Sources {
  images: readonly QQInboundImage[];
  audios: readonly QQInboundAudio[];
  videos: readonly { index: number; data: Record<string, unknown>; file?: boolean }[];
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
    const videos: Sources['videos'] = [
      ...segments.flatMap((segment, index) => segment.type === 'video' ? [{ index, data: segment.data }] : []),
      ...parsed.files.flatMap(file => file.segmentIndex !== undefined
        && (videoFileMime(file.name) || file.mimeType?.startsWith('video/'))
        ? [{ index: file.segmentIndex, data: {}, file: true }] : []),
    ];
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
          let result;
          if (video.file) {
            const store = this.runtime.bridge.contextStore;
            await store.hydrateMessageByRawId(scope, message);
            const ref = store.getVideoRefs(scope, message).find(ref => store.getVideoAsset(scope, ref)?.evidence?.segmentIndex === index);
            if (!ref) throw new NotFoundException('视频文件不存在或已撤回');
            result = await store.readVideoFile(scope, ref, AbortSignal.timeout(35_000));
          } else {
            result = await downloadVideo(video.data);
          }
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
