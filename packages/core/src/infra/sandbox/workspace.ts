import { createHmac, randomBytes } from 'node:crypto';
import { chmod, link, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SandboxConfig } from '../config/schema.js';
import type { QuotaStatus, SandboxWorkspace } from './types.js';

export const DEFAULT_WORKSPACE_RETENTION_DAYS = 7;
export const DEFAULT_WORKSPACE_CLEANUP_INTERVAL_DAYS = 7;
const MS_PER_DAY = 86_400_000;
const CLEANUP_STAMP_FILENAME = '.last-weekly-cleanup';
const PROTECTED_WORKSPACE_SUBDIRS = new Set(['inbox', 'outbox']);

export interface WorkspaceCleanupReport {
  readonly scannedScopes: number;
  readonly removedFiles: number;
  readonly freedBytes: number;
  readonly cutoffMs: number;
  readonly ranAt: number;
}

function isWithinDir(baseReal: string, target: string): boolean {
  const rel = path.relative(baseReal, target);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../')) return false;
  return !path.isAbsolute(rel);
}

/**
 * Derive a filesystem-safe, deterministic directory key for a QQ conversation scope.
 */
export function toSafeScopeKey(scopeId: string): string {
  const trimmed = scopeId.trim();
  if (/^[1-9]\d*$/u.test(trimmed)) return `group_${trimmed}`;
  const priv = /^private:([1-9]\d*)$/u.exec(trimmed);
  if (priv) return `private_${priv[1]}`;
  const cleaned = trimmed.replace(/[^a-zA-Z0-9_-]/gu, '_').slice(0, 64);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error(`Invalid scopeId for sandbox workspace: ${scopeId}`);
  }
  return cleaned;
}

export function toOpaqueSandboxKey(scopeId: string, salt: string | Buffer): string {
  return `s_${createHmac('sha256', salt).update(scopeId.trim()).digest('hex').slice(0, 12)}`;
}

function existsStat(file: string) {
  return lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

async function loadScopeSalt(baseDir: string): Promise<Buffer> {
  const saltPath = path.join(baseDir, '.scope-salt');
  if (!await existsStat(saltPath)) {
    const tmp = path.join(baseDir, `.scope-salt-${randomBytes(8).toString('hex')}`);
    await writeFile(tmp, randomBytes(32), { mode: 0o600, flag: 'wx' });
    try {
      await link(tmp, saltPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    } finally {
      await rm(tmp, { force: true });
    }
  }
  const stat = await lstat(saltPath);
  if (!stat.isFile()) throw new Error('Invalid sandbox scope salt');
  if ((stat.mode & 0o777) !== 0o600) await chmod(saltPath, 0o600);
  const salt = await readFile(saltPath);
  if (salt.length !== 32) throw new Error('Invalid sandbox scope salt length');
  return salt;
}

async function ensureDirectory(dir: string): Promise<void> {
  await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  if (!(await lstat(dir)).isDirectory()) throw new Error('Invalid sandbox directory');
}

/**
 * Manages isolated per-conversation directories with path-traversal protection and quotas.
 */
export class WorkspaceManager {
  constructor(private readonly getConfig: (scopeId?: string) => SandboxConfig) {}

  async ensureWorkspace(scopeId: string): Promise<SandboxWorkspace> {
    const cfg = this.getConfig();
    const legacyKey = toSafeScopeKey(scopeId);
    const baseRoot = path.resolve(cfg.rootDir);
    await mkdir(baseRoot, { recursive: true, mode: 0o700 });
    const baseReal = await realpath(baseRoot);
    const scopeKey = toOpaqueSandboxKey(scopeId, await loadScopeSalt(baseReal));

    const rootDir = path.join(baseReal, scopeKey);
    const legacyDir = path.join(baseReal, legacyKey);
    if (!await existsStat(rootDir) && (await existsStat(legacyDir))?.isDirectory()) {
      try {
        await rename(legacyDir, rootDir);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // A concurrent Windows rename can report EPERM even after the other caller moved the directory.
        const alreadyMoved = process.platform === 'win32' && code === 'EPERM' && !await existsStat(legacyDir);
        if ((!alreadyMoved && !['ENOENT', 'EEXIST', 'ENOTEMPTY'].includes(code ?? '')) || !(await existsStat(rootDir))?.isDirectory()) throw error;
      }
    }
    const workspaceDir = path.join(rootDir, 'workspace');
    const tmpDir = path.join(rootDir, 'tmp');

    await ensureDirectory(rootDir);
    await Promise.all([ensureDirectory(workspaceDir), ensureDirectory(tmpDir)]);

    return {
      scopeId,
      scopeKey,
      rootDir,
      workspaceDir,
      tmpDir,
    };
  }

  /**
   * Resolve a relative path strictly inside the conversation's workspace directory,
   * blocking traversal (`..`), drive/UNC/absolute paths, and symlink/junction escapes.
   */
  async resolveSafePath(scopeId: string, relativePath: string, requiredSubdir?: 'outbox'): Promise<string> {
    if (!relativePath || relativePath.includes('\0')) {
      throw new Error('Invalid sandbox path');
    }
    if (path.isAbsolute(relativePath) || /^[a-zA-Z]:/u.test(relativePath) || relativePath.startsWith('\\\\')) {
      throw new Error('Absolute paths are forbidden inside sandbox');
    }

    const ws = await this.ensureWorkspace(scopeId);
    const candidate = path.resolve(ws.workspaceDir, relativePath);
    if (!isWithinDir(ws.workspaceDir, candidate)) {
      throw new Error('Path escapes sandbox workspace');
    }
    const boundary = requiredSubdir ? path.join(ws.workspaceDir, requiredSubdir) : ws.workspaceDir;
    if (requiredSubdir && (candidate === boundary || !isWithinDir(boundary, candidate))) {
      throw new Error(`请将附件写入 ${requiredSubdir}/。`);
    }

    // Walk up to nearest existing ancestor and verify realpath containment to block symlink escapes.
    let probe = candidate;
    while (true) {
      try {
        const probeReal = await realpath(probe);
        if (!isWithinDir(ws.workspaceDir, probeReal)) {
          throw new Error('Symlink or junction escapes sandbox workspace');
        }
        if (requiredSubdir && probe !== ws.workspaceDir && !isWithinDir(boundary, probeReal)) {
          throw new Error(`附件路径必须位于 ${requiredSubdir}/。`);
        }
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') throw err;
        if (requiredSubdir && (await existsStat(probe))?.isSymbolicLink()) {
          throw new Error(`附件路径必须位于 ${requiredSubdir}/。`);
        }
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
    }

    return candidate;
  }

  getQuotaLimits(scopeId: string): Pick<QuotaStatus, 'maxBytes' | 'maxFiles'> {
    const cfg = this.getConfig(scopeId);
    return { maxBytes: cfg.maxWorkspaceBytes, maxFiles: cfg.maxWorkspaceFiles };
  }

  async checkQuota(scopeId: string): Promise<QuotaStatus> {
    const { maxBytes, maxFiles } = this.getQuotaLimits(scopeId);
    const ws = await this.ensureWorkspace(scopeId);
    const stats = { totalBytes: 0, fileCount: 0 };

    await this.walkDir(ws.workspaceDir, stats);
    await this.walkDir(ws.tmpDir, stats);

    return {
      ok: stats.totalBytes <= maxBytes && stats.fileCount <= maxFiles,
      totalBytes: stats.totalBytes,
      fileCount: stats.fileCount,
      maxBytes,
      maxFiles,
    };
  }

  async cleanupTmp(scopeId: string, maxAgeMs = 3_600_000, now = Date.now()): Promise<number> {
    const ws = await this.ensureWorkspace(scopeId);
    const entries = await readdir(ws.tmpDir, { withFileTypes: true });
    let removed = 0;

    for (const entry of entries) {
      const fullPath = path.join(ws.tmpDir, entry.name);
      const stat = await lstat(fullPath);
      if (now - stat.mtimeMs >= maxAgeMs) {
        await rm(fullPath, { recursive: true, force: true });
        removed++;
      }
    }
    return removed;
  }

  async cleanupExpiredFiles(
    scopeId: string,
    maxAgeMs?: number,
    now = Date.now(),
  ): Promise<{ readonly removedFiles: number; readonly freedBytes: number }> {
    const cfg = this.getConfig();
    const retentionMs = maxAgeMs ?? (cfg.fileRetentionDays ?? DEFAULT_WORKSPACE_RETENTION_DAYS) * MS_PER_DAY;
    const cutoffMs = now - retentionMs;
    const ws = await this.ensureWorkspace(scopeId);
    const wsPruned = await this.pruneExpiredInDir(ws.workspaceDir, cutoffMs, true, PROTECTED_WORKSPACE_SUBDIRS);
    const tmpPruned = await this.pruneExpiredInDir(ws.tmpDir, cutoffMs, true);
    return {
      removedFiles: wsPruned.removedFiles + tmpPruned.removedFiles,
      freedBytes: wsPruned.freedBytes + tmpPruned.freedBytes,
    };
  }

  async cleanupAllExpiredWorkspaces(options?: {
    readonly maxAgeMs?: number;
    readonly now?: number;
  }): Promise<WorkspaceCleanupReport> {
    const cfg = this.getConfig();
    const now = options?.now ?? Date.now();
    const retentionMs = options?.maxAgeMs ?? (cfg.fileRetentionDays ?? DEFAULT_WORKSPACE_RETENTION_DAYS) * MS_PER_DAY;
    const cutoffMs = now - retentionMs;
    const baseRoot = path.resolve(cfg.rootDir);

    let entries;
    try {
      entries = await readdir(baseRoot, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { scannedScopes: 0, removedFiles: 0, freedBytes: 0, cutoffMs, ranAt: now };
      }
      throw error;
    }

    let scannedScopes = 0;
    let removedFiles = 0;
    let freedBytes = 0;

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const scopeRoot = path.join(baseRoot, entry.name);
      const st = await existsStat(scopeRoot);
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
      scannedScopes += 1;
      const wsPruned = await this.pruneExpiredInDir(
        path.join(scopeRoot, 'workspace'),
        cutoffMs,
        true,
        PROTECTED_WORKSPACE_SUBDIRS,
      );
      const tmpPruned = await this.pruneExpiredInDir(path.join(scopeRoot, 'tmp'), cutoffMs, true);
      removedFiles += wsPruned.removedFiles + tmpPruned.removedFiles;
      freedBytes += wsPruned.freedBytes + tmpPruned.freedBytes;
    }

    return { scannedScopes, removedFiles, freedBytes, cutoffMs, ranAt: now };
  }

  async runScheduledCleanupIfDue(now = Date.now()): Promise<WorkspaceCleanupReport | null> {
    const cfg = this.getConfig();
    if (cfg.cleanupEnabled === false) return null;

    const intervalMs = (cfg.cleanupIntervalDays ?? DEFAULT_WORKSPACE_CLEANUP_INTERVAL_DAYS) * MS_PER_DAY;
    const baseRoot = path.resolve(cfg.rootDir);
    const stampPath = path.join(baseRoot, CLEANUP_STAMP_FILENAME);
    const rawStamp = await readFile(stampPath, 'utf8').catch(() => undefined);
    const lastRunAt = rawStamp ? Number(rawStamp.trim()) : NaN;
    if (Number.isFinite(lastRunAt) && lastRunAt > 0 && now - lastRunAt < intervalMs) {
      return null;
    }

    const report = await this.cleanupAllExpiredWorkspaces({ now });
    await mkdir(baseRoot, { recursive: true, mode: 0o700 });
    const tmpStamp = path.join(baseRoot, `${CLEANUP_STAMP_FILENAME}-${randomBytes(6).toString('hex')}`);
    await writeFile(tmpStamp, String(now), { mode: 0o600 });
    await rename(tmpStamp, stampPath).catch(async err => {
      await rm(tmpStamp, { force: true }).catch(() => {});
      throw err;
    });
    return report;
  }

  private async pruneExpiredInDir(
    dir: string,
    cutoffMs: number,
    preserveRoot: boolean,
    protectedSubdirs?: ReadonlySet<string>,
  ): Promise<{ removedFiles: number; freedBytes: number }> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { removedFiles: 0, freedBytes: 0 };
      }
      throw error;
    }

    let removedFiles = 0;
    let freedBytes = 0;
    let remainingEntries = 0;

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const stat = await existsStat(fullPath);
      if (!stat) continue;
      if (stat.isSymbolicLink()) {
        remainingEntries += 1;
        continue;
      }
      if (stat.isDirectory()) {
        const preserveChild = Boolean(protectedSubdirs?.has(entry.name));
        const sub = await this.pruneExpiredInDir(fullPath, cutoffMs, preserveChild);
        removedFiles += sub.removedFiles;
        freedBytes += sub.freedBytes;
        const leftover = await readdir(fullPath).catch((error: NodeJS.ErrnoException) =>
          error.code === 'ENOENT' ? [] : ['__keep__']);
        if (leftover.length > 0 || preserveChild) {
          remainingEntries += 1;
        }
        continue;
      }
      if (stat.isFile() && stat.mtimeMs <= cutoffMs) {
        await rm(fullPath, { force: true });
        removedFiles += 1;
        freedBytes += stat.size;
      } else {
        remainingEntries += 1;
      }
    }

    if (!preserveRoot && remainingEntries === 0) {
      await rmdir(dir).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
      });
    }
    return { removedFiles, freedBytes };
  }

  private async walkDir(dir: string, acc: { totalBytes: number; fileCount: number }): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return [];
    });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const stat = await existsStat(fullPath);
      if (!stat || stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        await this.walkDir(fullPath, acc);
      } else if (stat.isFile()) {
        acc.fileCount += 1;
        acc.totalBytes += stat.size;
      }
    }
  }
}
