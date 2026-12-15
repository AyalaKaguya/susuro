import { lstat, open, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { toOpaqueSandboxKey, type ConfigService } from '@susuro/core';
import { SusuroRuntimeService } from './susuro-runtime.service.js';

async function measureDir(dir: string): Promise<{ totalBytes: number; fileCount: number }> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { totalBytes: 0, fileCount: 0 };
    throw error;
  }
  let totalBytes = 0;
  let fileCount = 0;
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const stat = await lstat(fullPath);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      const sub = await measureDir(fullPath);
      totalBytes += sub.totalBytes;
      fileCount += sub.fileCount;
    } else if (stat.isFile()) {
      fileCount += 1;
      totalBytes += stat.size;
    }
  }
  return { totalBytes, fileCount };
}

@Injectable()
export class SandboxAuditService {
  private sandboxCache?: {
    readonly expiresAt: number;
    readonly value: {
      config: ReturnType<ConfigService['get']>['sandbox'];
      items: Array<Record<string, unknown>>;
    };
  };

  constructor(
    @Inject(SusuroRuntimeService)
    private readonly runtime: SusuroRuntimeService,
  ) {}

  async listSandboxes() {
    const { sandbox: cfg, groups } = this.runtime.configService.get();
    const now = Date.now();
    if (this.sandboxCache?.value.config === cfg && this.sandboxCache.expiresAt > now) {
      return this.sandboxCache.value;
    }

    let entries;
    try {
      entries = await readdir(cfg.rootDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { config: cfg, items: [] };
      }
      throw error;
    }

    const salt = await readFile(path.join(cfg.rootDir, '.scope-salt')).catch(() => undefined);
    const scopesByKey = new Map<string, string>();
    if (salt?.length === 32) {
      for (const scopeId of Object.keys(groups)) {
        scopesByKey.set(toOpaqueSandboxKey(scopeId, salt), scopeId);
      }
    }

    const items = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const scopeRoot = path.join(cfg.rootDir, entry.name);
      const wsDir = path.join(scopeRoot, 'workspace');
      const tmpDir = path.join(scopeRoot, 'tmp');
      const wsStats = await measureDir(wsDir);
      const tmpStats = await measureDir(tmpDir);
      const scopeId = entry.name.startsWith('group_')
        ? entry.name.slice('group_'.length)
        : entry.name.startsWith('private_')
          ? `private:${entry.name.slice('private_'.length)}`
          : entry.name;
      const { maxBytes, maxFiles } = this.runtime.sandbox.workspaces.getQuotaLimits(scopesByKey.get(entry.name) ?? scopeId);
      const totalBytes = wsStats.totalBytes + tmpStats.totalBytes;
      const fileCount = wsStats.fileCount + tmpStats.fileCount;

      items.push({
        scopeKey: entry.name,
        scopeId,
        workspaceDir: wsDir,
        totalBytes,
        fileCount,
        tmpFileCount: tmpStats.fileCount,
        maxBytes,
        maxFiles,
        quotaOk: totalBytes <= maxBytes && fileCount <= maxFiles,
      });
    }

    const result = { config: cfg, items };
    this.sandboxCache = { expiresAt: now + 15_000, value: result };
    return result;
  }

  async cleanupSandboxTmp(scopeId: string) {
    if (!scopeId?.trim()) {
      throw new NotFoundException('scopeId is required');
    }
    const removed = await this.runtime.sandbox.workspaces.cleanupTmp(scopeId, 0);
    this.sandboxCache = undefined;
    return { scopeId, removed };
  }

  async readAuditLogs(query: { date?: string; kind?: string; limit?: number }) {
    const auditDir = this.runtime.configService.get().permissions.auditDir;
    let dirNames: string[];
    try {
      dirNames = await readdir(auditDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { auditDir, availableDates: [], selectedDate: null, events: [] };
      }
      throw error;
    }

    const files = dirNames
      .filter(name => /^\d{4}-\d{2}-\d{2}\.jsonl$/u.test(name))
      .sort()
      .reverse();
    const availableDates = files.map(name => name.slice(0, 10));

    const selectedDate = query.date && availableDates.includes(query.date)
      ? query.date
      : availableDates[0] ?? null;

    if (!selectedDate) {
      return { auditDir, availableDates, selectedDate: null, events: [] };
    }

    const limit = Math.max(1, Math.min(500, Number(query.limit ?? 100)));
    const events: Record<string, unknown>[] = [];
    const filePath = path.join(auditDir, `${selectedDate}.jsonl`);
    const fh = await open(filePath, 'r');
    try {
      const { size } = await fh.stat();
      const chunkSize = 64 * 1024;
      let position = size;
      let trailing = '';
      while (position > 0 && events.length < limit) {
        const readSize = Math.min(chunkSize, position);
        position -= readSize;
        const buf = Buffer.allocUnsafe(readSize);
        const { bytesRead } = await fh.read(buf, 0, readSize, position);
        const text = buf.subarray(0, bytesRead).toString('utf8') + trailing;
        const lines = text.split('\n');
        trailing = position > 0 ? (lines.shift() ?? '') : '';
        for (let i = lines.length - 1; i >= 0 && events.length < limit; i -= 1) {
          const trimmed = lines[i]!.trim();
          if (!trimmed) continue;
          try {
            const parsed = JSON.parse(trimmed) as Record<string, unknown>;
            if (query.kind && parsed.kind !== query.kind) continue;
            events.push(parsed);
          } catch {
            // Skip malformed lines.
          }
        }
      }
      if (trailing.trim() && events.length < limit) {
        try {
          const parsed = JSON.parse(trailing.trim()) as Record<string, unknown>;
          if (!query.kind || parsed.kind === query.kind) events.push(parsed);
        } catch {
          // Skip malformed trailing line.
        }
      }
    } finally {
      await fh.close();
    }

    return {
      auditDir,
      availableDates,
      selectedDate,
      events,
    };
  }
}
