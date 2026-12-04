import { createHmac, randomBytes } from 'node:crypto';
import { chmod, link, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SandboxConfig } from '../config/schema.js';
import type { QuotaStatus, SandboxWorkspace } from './types.js';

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
  constructor(private readonly getConfig: () => SandboxConfig) {}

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
        if (!['ENOENT', 'EEXIST', 'ENOTEMPTY'].includes(code ?? '') || !(await existsStat(rootDir))?.isDirectory()) throw error;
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
  async resolveSafePath(scopeId: string, relativePath: string): Promise<string> {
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

    // Walk up to nearest existing ancestor and verify realpath containment to block symlink escapes.
    let probe = candidate;
    while (true) {
      try {
        const probeReal = await realpath(probe);
        if (!isWithinDir(ws.workspaceDir, probeReal)) {
          throw new Error('Symlink or junction escapes sandbox workspace');
        }
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') throw err;
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
    }

    return candidate;
  }

  async checkQuota(scopeId: string): Promise<QuotaStatus> {
    const cfg = this.getConfig();
    const ws = await this.ensureWorkspace(scopeId);
    const stats = { totalBytes: 0, fileCount: 0 };

    await this.walkDir(ws.workspaceDir, stats);
    await this.walkDir(ws.tmpDir, stats);

    return {
      ok: stats.totalBytes <= cfg.maxWorkspaceBytes && stats.fileCount <= cfg.maxWorkspaceFiles,
      totalBytes: stats.totalBytes,
      fileCount: stats.fileCount,
      maxBytes: cfg.maxWorkspaceBytes,
      maxFiles: cfg.maxWorkspaceFiles,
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

  private async walkDir(dir: string, acc: { totalBytes: number; fileCount: number }): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const stat = await lstat(fullPath);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        await this.walkDir(fullPath, acc);
      } else if (stat.isFile()) {
        acc.fileCount += 1;
        acc.totalBytes += stat.size;
      }
    }
  }
}
