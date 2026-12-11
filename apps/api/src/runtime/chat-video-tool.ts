import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  normalizeOpenAiUrl, resolveGatewayRoleEndpoint,
  type ChatVideoEvidence, type ChatVideoRequest, type ChatVideoResult, type LocalVideoFile,
} from '@susuro/core';
import type { SusuroRuntimeService } from './susuro-runtime.service.js';

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function invokeVideoTool(script: string, file: string, options: object, signal: AbortSignal): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, file], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      signal,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let failure: Error | undefined;
    child.on('error', error => { failure = error; });
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size <= 64 * 1024) chunks.push(chunk);
      else child.kill('SIGTERM');
    });
    child.on('close', () => {
      if (failure || signal.aborted || size > 64 * 1024) {
        reject(new Error('视频分析工具超时或无法运行'));
        return;
      }
      try {
        resolve(record(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
      } catch {
        reject(new Error('视频分析工具返回无效结果'));
      }
    });
    child.stdin.end(JSON.stringify(options));
  });
}

export class ChatVideoTool {
  private readonly lifetime = new AbortController();
  private running = false;

  constructor(private readonly runtime: SusuroRuntimeService) {}

  enabled(): boolean {
    const models = this.runtime.configService.get().gatewayModels;
    return !this.lifetime.signal.aborted && Boolean(models.vision || models.asr);
  }

  stop(): void {
    this.lifetime.abort();
  }

  async inspect(scopeId: string, video: LocalVideoFile, request: ChatVideoRequest, canAccess: () => boolean, turn?: AbortSignal): Promise<ChatVideoResult> {
    if (this.running) throw new Error('视频工具正在处理，请稍后重试');
    this.running = true;
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(110_000), ...(turn ? [turn] : [])]);
    let folder: string | undefined;
    try {
      const models = this.runtime.configService.get().gatewayModels;
      const vision = request.mode === 'audio' ? undefined : await resolveGatewayRoleEndpoint(models, 'vision');
      const asrUrl = request.mode === 'visual' ? undefined : models.asr?.base_url;
      if (request.mode === 'visual' && !vision) throw new Error('当前未配置视觉模型');
      if (!vision && !asrUrl) throw new Error('当前未配置视频分析所需的模型');
      if (!canAccess() || signal.aborted) throw new Error('视频已不可用');
      const { bytes, mimeType } = video;
      folder = await mkdtemp(path.join(tmpdir(), 'susuro-video-'));
      const file = path.join(folder, 'input');
      await writeFile(file, bytes, { mode: 0o600, signal });
      const raw = await invokeVideoTool(path.join(this.runtime.rootDir, 'tools', 'video', 'inspect.mjs'), file, {
        ...request, mode: vision ? request.mode : 'audio', mimeType,
        ...(vision ? { vision: { url: normalizeOpenAiUrl(vision.baseUrl, 'chat/completions'), model: vision.model, apiKey: vision.apiKey } } : {}),
        ...(asrUrl ? { asrUrl: new URL('/transcribe', asrUrl).href } : {}),
      }, signal);
      const usage = record(raw.vision_usage);
      if (vision && typeof usage.duration_ms === 'number' && Number.isFinite(usage.duration_ms)) {
        this.runtime.images.recordUsage(vision.model, usage.usage, usage.duration_ms);
      }
      if (!canAccess() || signal.aborted) throw new Error('视频已不可用');
      return this.projectResult(scopeId, raw, request);
    } finally {
      if (folder) await rm(folder, { recursive: true, force: true }).catch(() => {});
      this.running = false;
    }
  }

  recordEvidence(scopeId: string, evidence: ChatVideoEvidence, result: ChatVideoResult): void {
    if (result.summary || result.frames?.length || result.audio?.text) {
      this.runtime.eventBus.emit({ type: 'chat.video.inspected', ts: Date.now(), scopeId, asset: evidence, result });
    }
  }

  private projectResult(scopeId: string, raw: Record<string, unknown>, request: ChatVideoRequest): ChatVideoResult {
    if (raw.error === 'ffmpeg_unavailable') throw new Error('视频工具需要安装 FFmpeg 和 ffprobe');
    if (raw.error === 'video_window_invalid') throw new Error('时间范围超出视频长度');
    if (raw.error === 'video_decode_failed') throw new Error('视频容器或编码暂时无法解析');
    if (raw.error === 'media_model_failed') throw new Error('视频已读取，画面或音轨分析模型暂时不可用');
    const { duration_sec, start_sec, end_sec } = raw;
    if (typeof duration_sec !== 'number' || typeof start_sec !== 'number' || typeof end_sec !== 'number'
      || ![duration_sec, start_sec, end_sec].every(Number.isFinite) || start_sec !== request.startSec
      || end_sec <= start_sec || end_sec > duration_sec) throw new Error('无法分析这段视频');
    const clean = (value: unknown): string | undefined => {
      if (typeof value !== 'string' || !value.trim()) return undefined;
      const filtered = this.runtime.bridge.filterAudioText(scopeId, value);
      return filtered ? this.runtime.bridge.contextStore.sanitizeText(scopeId, filtered) : undefined;
    };
    const summary = clean(raw.summary);
    const validTimestamp = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
      && value >= start_sec && value <= end_sec;
    const sampledAt = (Array.isArray(raw.sampled_at_sec) ? raw.sampled_at_sec : []).slice(0, 8).filter(validTimestamp);
    const frames = (Array.isArray(raw.frames) ? raw.frames : []).slice(0, 8).flatMap(frame => {
      const { timestamp_sec, description } = record(frame);
      const text = clean(description);
      return validTimestamp(timestamp_sec) && text ? [{ timestamp_sec, description: text }] : [];
    });
    const audio = record(raw.audio);
    const status = audio.status;
    const transcript = clean(audio.text);
    const tags = (Array.isArray(audio.tags) ? audio.tags : []).slice(0, 12).flatMap(tag => clean(tag) ?? []);
    return {
      duration_sec, start_sec, end_sec,
      ...(sampledAt.length ? { sampled_at_sec: sampledAt } : {}),
      ...(summary ? { summary } : {}),
      ...(frames.length ? { frames } : {}),
      ...(status === 'ready' || status === 'absent' || status === 'unavailable' ? {
        audio: { status, ...(transcript ? { text: transcript } : {}), ...(tags.length ? { tags } : {}) },
      } : {}),
    };
  }
}
