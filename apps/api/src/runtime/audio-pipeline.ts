import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, extname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { OneBotClient, QQInbound, QQInboundAudio } from '@susuro/core';

const MAX_MEDIA_BYTES = 64 * 1024 * 1024;
const MAX_DURATION_SECONDS = 1200;
const MAX_WAV_BYTES = MAX_DURATION_SECONDS * 16000 * 2 + 4096;
const MAX_WORKERS = 2;
const RETRY_MS = 3000;

export interface AudioEntry {
  readonly segmentIndex: number;
  readonly status: 'pending' | 'ready' | 'failed';
  readonly text?: string;
  readonly tags?: readonly string[];
  readonly durationMs?: number;
}

interface JobRow {
  scope: string;
  message: string;
  segment: number;
  inbound: string;
  source: string;
  status: AudioEntry['status'];
  result: string | null;
  attempts: number;
}

export function audioMessageId(inbound: QQInbound): string {
  return inbound.messageId?.trim() || `in-${inbound.ts}-${inbound.userId}`;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function decodeBase64(value: unknown): Buffer | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  if (value.length > Math.ceil(MAX_MEDIA_BYTES / 3) * 4) throw new Error('Audio is too large');
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(value)) throw new Error('Invalid audio encoding');
  const bytes = Buffer.from(value, 'base64');
  if (!bytes.length || bytes.length > MAX_MEDIA_BYTES) throw new Error('Invalid audio size');
  return bytes;
}

async function downloadQqMedia(value: unknown, signal: AbortSignal): Promise<Buffer | undefined> {
  if (typeof value !== 'string') return undefined;
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port
    || !/(^|\.)(qq\.com|qq\.com\.cn|qpic\.cn|gtimg\.cn)$/iu.test(url.hostname)) {
    throw new Error('Unsupported QQ audio download host');
  }
  const response = await fetch(url, { redirect: 'error', signal });
  if (!response.ok || !response.body) throw new Error('QQ audio download failed');
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value: bytes, done } = await reader.read();
      if (done) break;
      size += bytes.byteLength;
      if (size > MAX_MEDIA_BYTES) throw new Error('Audio is too large');
      chunks.push(Buffer.from(bytes));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, size);
}

function normalizeAudio(bytes: Buffer, signal: AbortSignal): Promise<{ wav: Buffer; durationMs: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', [
      '-nostdin', '-v', 'error', '-protocol_whitelist', 'pipe',
      '-i', 'pipe:0', '-map', '0:a:0', '-ac', '1', '-ar', '16000',
      '-acodec', 'pcm_s16le', '-f', 's16le', 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'ignore'], signal });
    const chunks: Buffer[] = [];
    let size = 0;
    child.on('error', reject);
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_DURATION_SECONDS * 32000) {
        child.kill('SIGKILL');
        reject(new Error('Audio duration exceeds limit'));
      } else {
        chunks.push(chunk);
      }
    });
    child.on('close', code => {
      if (code !== 0 || !size) {
        reject(new Error('Could not decode audio'));
        return;
      }
      const header = Buffer.alloc(44);
      header.write('RIFF', 0);
      header.writeUInt32LE(36 + size, 4);
      header.write('WAVEfmt ', 8);
      header.writeUInt32LE(16, 16);
      header.writeUInt16LE(1, 20);
      header.writeUInt16LE(1, 22);
      header.writeUInt32LE(16000, 24);
      header.writeUInt32LE(32000, 28);
      header.writeUInt16LE(2, 32);
      header.writeUInt16LE(16, 34);
      header.write('data', 36);
      header.writeUInt32LE(size, 40);
      resolve({ wav: Buffer.concat([header, ...chunks], 44 + size), durationMs: Math.round(size / 32) });
    });
    child.stdin.end(bytes);
  });
}

export class AudioPipeline {
  private db?: DatabaseSync;
  private readonly active = new Map<string, Promise<void>>();
  private readonly cancellations = new Map<string, Set<AbortController>>();
  private readonly listeners = new Set<(inbound: QQInbound) => void>();
  private readonly stopped = new AbortController();
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly filename: string,
    private readonly onebot: OneBotClient,
    private readonly getEndpoint: () => string | undefined,
    private readonly filterText: (scope: string, text: string) => string | undefined,
  ) {}

  start(): void {
    mkdirSync(dirname(this.filename), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(this.filename);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS audio_jobs (
        scope TEXT NOT NULL,
        message TEXT NOT NULL,
        segment INTEGER NOT NULL,
        inbound TEXT NOT NULL,
        source TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        result TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (scope, message, segment)
      );
      CREATE INDEX IF NOT EXISTS pending_audio_jobs ON audio_jobs(next_attempt) WHERE status = 'pending';
    `);
    this.timer = setInterval(() => this.pump(), 1000);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.stopped.abort();
    await Promise.allSettled(this.active.values());
    this.db?.close();
    this.db = undefined;
  }

  register(inbound: QQInbound): readonly AudioEntry[] {
    if (!this.db || this.stopped.signal.aborted || !this.getEndpoint() || !inbound.audios?.length) return [];
    const message = audioMessageId(inbound);
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO audio_jobs(scope, message, segment, inbound, source)
      VALUES (?, ?, ?, ?, ?)`);
    const serialized = JSON.stringify({ ...inbound, segments: [], images: undefined, files: undefined, forwards: undefined });
    for (const source of inbound.audios) {
      insert.run(inbound.groupId, message, source.segmentIndex, serialized, JSON.stringify(source));
    }
    queueMicrotask(() => this.pump());
    return this.get(inbound.groupId, message);
  }

  get(scope: string, message: string): readonly AudioEntry[] {
    const rows = this.db?.prepare(`
      SELECT segment, status, result FROM audio_jobs WHERE scope = ? AND message = ? ORDER BY segment
    `).all(scope, message) as Pick<JobRow, 'segment' | 'status' | 'result'>[] | undefined;
    return rows?.map(row => ({
      segmentIndex: row.segment,
      status: row.status,
      ...(row.result ? JSON.parse(row.result) as Pick<AudioEntry, 'text' | 'tags' | 'durationMs'> : {}),
    })) ?? [];
  }

  getMany(scope: string, messages: readonly string[]): Map<string, AudioEntry[]> {
    const out = new Map<string, AudioEntry[]>();
    if (!this.db || messages.length === 0) return out;
    const unique = [...new Set(messages)];
    for (let offset = 0; offset < unique.length; offset += 400) {
      const chunk = unique.slice(offset, offset + 400);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db.prepare(`
        SELECT message, segment, status, result FROM audio_jobs
        WHERE scope = ? AND message IN (${placeholders})
        ORDER BY message, segment
      `).all(scope, ...chunk) as Array<Pick<JobRow, 'message' | 'segment' | 'status' | 'result'>>;
      for (const row of rows) {
        const key = String(row.message);
        const list = out.get(key) ?? [];
        list.push({
          segmentIndex: row.segment,
          status: row.status,
          ...(row.result ? JSON.parse(row.result) as Pick<AudioEntry, 'text' | 'tags' | 'durationMs'> : {}),
        });
        out.set(key, list);
      }
    }
    return out;
  }

  subscribe(listener: (inbound: QQInbound) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  forget(inbound: QQInbound): void {
    if (!inbound.messageId || inbound.kind !== 'recall') return;
    const msgKey = JSON.stringify([inbound.groupId, inbound.messageId]);
    const controllers = this.cancellations.get(msgKey);
    if (controllers) {
      for (const controller of controllers) controller.abort();
      this.cancellations.delete(msgKey);
    }
    const removed = this.db?.prepare('DELETE FROM audio_jobs WHERE scope = ? AND message = ?')
      .run(inbound.groupId, inbound.messageId);
    if (removed?.changes) this.notify(inbound);
  }

  async wait(scope: string, message: string, signal?: AbortSignal): Promise<void> {
    const timeout = AbortSignal.timeout(8000);
    signal = AbortSignal.any([timeout, this.stopped.signal, ...(signal ? [signal] : [])]);
    if (signal.aborted || !this.getEndpoint() || !this.get(scope, message).some(row => row.status === 'pending')) return;
    await new Promise<void>(resolve => {
      const finish = () => {
        unsubscribe();
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const unsubscribe = this.subscribe(inbound => {
        if (inbound.groupId === scope && audioMessageId(inbound) === message
          && !this.get(scope, message).some(entry => entry.status === 'pending')) finish();
      });
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  async download(scope: string, message: string, segment: number, signal?: AbortSignal): Promise<{
    bytes: Buffer; extension: string;
  } | undefined> {
    const row = this.db?.prepare('SELECT source FROM audio_jobs WHERE scope = ? AND message = ? AND segment = ?')
      .get(scope, message, segment);
    if (!row) return undefined;
    const source = JSON.parse(String(row.source)) as QQInboundAudio;
    return this.downloadSource(scope, source, signal);
  }

  async downloadSource(scope: string, source: QQInboundAudio, signal?: AbortSignal): Promise<{
    bytes: Buffer; extension: string;
  }> {
    const bounded = AbortSignal.any([AbortSignal.timeout(20000), this.stopped.signal, ...(signal ? [signal] : [])]);
    const bytes = await this.fetchAudio(scope, source, bounded);
    const extension = source.kind === 'file' ? extname(source.attachment.name ?? '').toLowerCase() : '';
    return {
      bytes,
      extension: bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE'
        ? '.wav' : /^\.[a-z0-9]{1,6}$/u.test(extension) ? extension : '.bin',
    };
  }

  private async fetchAudio(scope: string, source: QQInboundAudio, signal: AbortSignal): Promise<Buffer> {
    if (source.kind === 'record') {
      const result = source.file
        ? object(await this.onebot.query('get_record', { file: source.file, out_format: 'wav' }, signal).catch(() => undefined))
        : {};
      const encodedFile = typeof result.file === 'string' && result.file.startsWith('base64://')
        ? result.file.slice(9) : undefined;
      const bytes = decodeBase64(result.base64 ?? encodedFile);
      if (bytes) return bytes;
      const fromUrl = await downloadQqMedia(result.url ?? source.url, signal);
      if (fromUrl) return fromUrl;
    }
    if (source.kind === 'file' && source.attachment) {
      const attachment = source.attachment;
      if (attachment.size !== undefined && attachment.size > MAX_MEDIA_BYTES) throw new Error('Audio is too large');
      const fileId = attachment.fileId ?? attachment.file;
      const cachedUrl = await downloadQqMedia(attachment.url, signal).catch(() => undefined);
      if (cachedUrl) return cachedUrl;
      if (fileId) {
        if (/^\d+$/u.test(scope)) {
          const groupFile = object(await this.onebot.query('get_group_file_url', {
            group_id: Number(scope), file_id: fileId, ...(attachment.busid !== undefined ? { busid: attachment.busid } : {}),
          }, signal));
          const bytes = await downloadQqMedia(groupFile.url, signal).catch(() => undefined);
          if (bytes) return bytes;
        }
        const result = object(await this.onebot.query('get_file', { file_id: fileId }, signal));
        const encoded = decodeBase64(result.base64);
        if (encoded) return encoded;
        const fromUrl = await downloadQqMedia(result.url, signal);
        if (fromUrl) return fromUrl;
      }
    }
    throw new Error('OneBot audio is unavailable');
  }

  private pump(): void {
    if (!this.db || this.stopped.signal.aborted || !this.getEndpoint() || this.active.size >= MAX_WORKERS) return;
    const rows = this.db.prepare(`
      SELECT * FROM audio_jobs WHERE status = 'pending' AND next_attempt <= ?
      ORDER BY next_attempt, rowid LIMIT ?`).all(Date.now(), MAX_WORKERS * 2) as unknown as JobRow[];
    for (const job of rows) {
      const key = JSON.stringify([job.scope, job.message, job.segment]);
      if (this.active.has(key)) continue;
      const msgKey = JSON.stringify([job.scope, job.message]);
      const cancellation = new AbortController();
      let set = this.cancellations.get(msgKey);
      if (!set) {
        set = new Set();
        this.cancellations.set(msgKey, set);
      }
      set.add(cancellation);
      let shouldContinue = false;
      const task = this.process(job, cancellation.signal).then(transitioned => {
        shouldContinue = transitioned;
      }).catch(() => {
        process.stderr.write('[susuro:audio] unable to persist audio processing result\n');
      }).finally(() => {
        this.active.delete(key);
        const currentSet = this.cancellations.get(msgKey);
        if (currentSet) {
          currentSet.delete(cancellation);
          if (currentSet.size === 0) this.cancellations.delete(msgKey);
        }
        if (shouldContinue) this.pump();
      });
      this.active.set(key, task);
      if (this.active.size >= MAX_WORKERS) break;
    }
  }

  private async process(job: JobRow, cancellation: AbortSignal): Promise<boolean> {
    let status: AudioEntry['status'] = 'ready';
    let result: string | null = null;
    let nextAttempt = 0;
    const signal = AbortSignal.any([this.stopped.signal, cancellation, AbortSignal.timeout(180000)]);
    try {
      const bytes = await this.fetchAudio(job.scope, JSON.parse(job.source) as QQInboundAudio, signal);
      const { wav, durationMs } = await normalizeAudio(bytes, signal);
      if (wav.length > MAX_WAV_BYTES) throw new Error('Normalized audio is too large');
      const endpoint = this.getEndpoint();
      if (!endpoint) {
        this.db?.prepare("UPDATE audio_jobs SET next_attempt = ? WHERE scope = ? AND message = ? AND segment = ? AND status = 'pending'")
          .run(Date.now() + 60_000, job.scope, job.message, job.segment);
        return false;
      }
      const response = await fetch(new URL('/transcribe', endpoint), {
        method: 'POST',
        body: new Uint8Array(wav),
        headers: { 'content-type': 'audio/wav' },
        redirect: 'error',
        signal,
      });
      if (!response.ok) throw new Error('Local ASR failed');
      const decoded = object(await response.json());
      if (typeof decoded.text !== 'string') throw new Error('Local ASR returned no result');
      const rawText = decoded.text.trim().slice(0, 32000);
      const text = rawText ? this.filterText(job.scope, rawText) : '';
      if (text === undefined) {
        status = 'failed';
        throw new Error('Audio transcript blocked by policy');
      }
      const tags = Array.isArray(decoded.tags)
        ? decoded.tags.filter((value): value is string => typeof value === 'string').slice(0, 30).map(value => value.slice(0, 80))
        : [];
      result = JSON.stringify({ text, tags, durationMs });
    } catch {
      if (this.stopped.signal.aborted || cancellation.aborted) return false;
      status = status === 'failed' || job.attempts >= 2 ? 'failed' : 'pending';
      nextAttempt = Date.now() + RETRY_MS * (1 + job.attempts);
    }
    if (this.stopped.signal.aborted || cancellation.aborted) return false;
    const updated = this.db?.prepare(`
      UPDATE audio_jobs SET status = ?, result = ?, attempts = attempts + 1, next_attempt = ?
      WHERE scope = ? AND message = ? AND segment = ?`).run(status, result, nextAttempt, job.scope, job.message, job.segment);
    if (updated?.changes && status !== 'pending') {
      this.notify(JSON.parse(job.inbound) as QQInbound);
    }
    return true;
  }

  private notify(inbound: QQInbound): void {
    for (const listener of this.listeners) {
      try { listener(inbound); } catch {
        process.stderr.write('[susuro:audio] result listener failed\n');
      }
    }
  }
}
