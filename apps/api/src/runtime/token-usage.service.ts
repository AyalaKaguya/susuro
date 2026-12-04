import { randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  Inject,
  Injectable,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { TokenUsageResponse } from '@susuro/contracts';
import { setGatewayEmbeddingUsageListener } from '@susuro/core';
import { SusuroRuntimeService } from './susuro-runtime.service.js';
import {
  parseCodexRolloutContent,
  readMemoryTraceSamples,
  TokenUsageStore,
  type TokenUsageQueryOptions,
  type TokenUsageSample,
} from './token-usage-store.js';

const SYNC_THROTTLE_MS = 2_000;

interface FileCursor {
  readonly mtimeMs: number;
  readonly size: number;
}

async function listJsonlFiles(dir: string, out: string[] = []): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return out;
    throw error;
  }

  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await listJsonlFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push(full);
    }
  }
  return out;
}

@Injectable()
export class TokenUsageService implements OnModuleInit, OnModuleDestroy {
  private store?: TokenUsageStore;
  private readonly codexFileState = new Map<string, FileCursor>();
  private memoryLastRowId = 0;
  private lastSyncAt = 0;
  private syncPromise?: Promise<void>;
  private unsubscribeVisionUsage?: () => void;
  private closing = false;

  constructor(
    @Inject(SusuroRuntimeService)
    private readonly runtime: SusuroRuntimeService,
  ) {}

  onModuleInit(): void {
    this.closing = false;
    const dbPath = path.join(this.runtime.rootDir, '.run', 'traffic', 'token-usage.sqlite');
    this.store = new TokenUsageStore(dbPath);
    this.unsubscribeVisionUsage = this.runtime.images.subscribeUsage(() => {
      try {
        this.syncVisionUsage();
      } catch {
        process.stderr.write('[susuro:tokens] vision usage sync failed\n');
      }
    });

    setGatewayEmbeddingUsageListener(event => {
      if (!this.store) return;
      try {
        this.store.record({
          eventKey: `emb:${event.ts}:${randomUUID()}`,
          ts: event.ts,
          source: 'embedding',
          model: event.model,
          stage: 'embedding',
          inputTokens: event.promptTokens,
          cachedInputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          totalTokens: event.totalTokens,
          durationMs: event.durationMs,
        });
      } catch {
        // Best-effort live telemetry.
      }
    });

    void this.syncSources(true).catch(() => {
      process.stderr.write('[susuro:tokens] initial token usage sync failed\n');
    });
  }

  async onModuleDestroy(): Promise<void> {
    this.closing = true;
    setGatewayEmbeddingUsageListener(undefined);
    this.unsubscribeVisionUsage?.();
    this.unsubscribeVisionUsage = undefined;
    if (this.syncPromise) {
      await Promise.race([
        this.syncPromise.catch(() => {}),
        new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 3_000);
          timer.unref?.();
        }),
      ]);
    }
    const store = this.store;
    this.store = undefined;
    store?.close();
  }

  private resolveCodexSessionsDir(): string {
    const configured = this.runtime.configService.get().acp.codexIsolatedHome?.trim();
    const home = configured || path.join(this.runtime.rootDir, '.run', 'codex-home');
    return path.join(home, 'sessions');
  }

  private resolveMemoryDbPath(): string {
    return path.join(this.runtime.rootDir, '.run', 'memory', 'consolidation.sqlite');
  }

  async syncSources(force = false): Promise<void> {
    if (!this.store) return;
    if (this.syncPromise) {
      await this.syncPromise;
      return;
    }
    const now = Date.now();
    if (!force && this.lastSyncAt !== 0 && now - this.lastSyncAt < SYNC_THROTTLE_MS) {
      return;
    }

    this.syncPromise = this.runSync().finally(() => {
      this.syncPromise = undefined;
      this.lastSyncAt = Date.now();
    });
    await this.syncPromise;
  }

  private async runSync(): Promise<void> {
    const store = this.store;
    if (!store) return;
    this.syncVisionUsage();

    const batch: TokenUsageSample[] = [];
    const sessionsDir = this.resolveCodexSessionsDir();
    const files = await listJsonlFiles(sessionsDir);
    const updatedFiles: Array<[string, FileCursor]> = [];

    for (const file of files) {
      let st;
      try {
        st = await stat(file);
      } catch {
        continue;
      }
      const prev = this.codexFileState.get(file);
      if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
        continue;
      }
      try {
        const content = await readFile(file, 'utf8');
        const relKey = path.relative(sessionsDir, file).replace(/\\/gu, '/');
        batch.push(...parseCodexRolloutContent(relKey, content));
        updatedFiles.push([file, { mtimeMs: st.mtimeMs, size: st.size }]);
      } catch {
        // Ignore transient read error if a file is mid-rotation.
      }
    }

    const memoryResult = readMemoryTraceSamples(this.resolveMemoryDbPath(), this.memoryLastRowId);
    if (memoryResult.samples.length > 0) {
      batch.push(...memoryResult.samples);
    }

    if (this.closing || this.store !== store) return;
    if (batch.length > 0) {
      store.recordBatch(batch);
    }
    for (const [file, cursor] of updatedFiles) {
      this.codexFileState.set(file, cursor);
    }
    if (memoryResult.maxRowId > this.memoryLastRowId) {
      this.memoryLastRowId = memoryResult.maxRowId;
    }
    store.prune();
  }

  private syncVisionUsage(): void {
    const store = this.store;
    if (!store) return;
    const events = this.runtime.images.getUsage();
    if (!events.length) return;
    store.recordBatch(events.map(event => ({
      eventKey: `vision:${event.id}`,
      ts: event.ts,
      source: 'vision',
      model: event.model,
      stage: 'vision',
      inputTokens: event.promptTokens,
      cachedInputTokens: event.cachedTokens,
      outputTokens: event.completionTokens,
      reasoningTokens: event.reasoningTokens,
      totalTokens: event.totalTokens,
      durationMs: event.durationMs,
    })));
    this.runtime.images.acknowledgeUsage(events.map(event => event.id));
  }

  async getUsage(options: TokenUsageQueryOptions = {}): Promise<TokenUsageResponse> {
    if (!this.store) {
      throw new Error('Token usage store is not initialized');
    }
    await this.syncSources();
    return this.store.query(options);
  }
}
