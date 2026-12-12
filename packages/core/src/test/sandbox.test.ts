import assert from 'node:assert/strict';
import fs, { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SandboxConfig } from '../infra/config/schema.js';
import { ConfigService } from '../infra/config/service.js';
import { SandboxManager } from '../infra/sandbox/manager.js';

function makeSandboxConfig(rootDir: string, overrides: Partial<SandboxConfig> = {}): SandboxConfig {
  return {
    rootDir,
    executor: 'none',
    maxWorkspaceBytes: 1024,
    maxWorkspaceFiles: 5,
    execTimeoutMs: 5000,
    maxOutputBytes: 4096,
    networkEnabled: false,
    dockerImage: 'node:24-alpine',
    ...overrides,
  };
}

test('SandboxManager isolates workspaces, blocks path traversal/symlinks, and enforces quotas', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-sbx-'));
  try {
    const sandboxRoot = path.join(tmpDir, 'sandboxes');
    const outsideSecret = path.join(tmpDir, 'host-secret.txt');
    await writeFile(outsideSecret, 'TOP_SECRET_VALUE', 'utf8');

    const cfg = makeSandboxConfig(sandboxRoot);
    const mgr = new SandboxManager(() => cfg);

    const ws1 = await mgr.prepareSessionWorkspace('100000001', 'workspace-ro');
    const ws2 = await mgr.prepareSessionWorkspace('private:100000004', 'workspace-ro');
    assert.notEqual(ws1.cwd, ws2.cwd);
    assert.match(ws1.cwd, /s_[a-f0-9]{12}[\\/]workspace$/u);
    assert.match(ws2.cwd, /s_[a-f0-9]{12}[\\/]workspace$/u);

    const safeFile = await mgr.resolveSafePath('100000001', 'notes/hello.txt');
    assert.ok(safeFile.startsWith(ws1.cwd));

    await assert.rejects(() => mgr.resolveSafePath('100000001', '../escape.txt'));
    await assert.rejects(() => mgr.resolveSafePath('100000001', outsideSecret));
    await assert.rejects(() => mgr.resolveSafePath('100000001', 'bad\0name.txt'));

    // Symlink/junction escape check (try dir junction on Windows / symlink on POSIX)
    const linkPath = path.join(ws1.cwd, 'escape-link');
    try {
      await symlink(tmpDir, linkPath, 'junction');
      await assert.rejects(() => mgr.resolveSafePath('100000001', 'escape-link/host-secret.txt'));
    } catch {
      // Skip symlink sub-check if OS policy disallows creating links
    }

    // Quota check
    await writeFile(path.join(ws1.cwd, 'big.bin'), Buffer.alloc(2048));
    const quota = await mgr.workspaces.checkQuota('100000001');
    assert.equal(quota.ok, false);

    // Default executor=none denies execution
    const denied = await mgr.execute('private:100000004', 'exec-sandboxed', {
      command: 'node',
      args: ['-e', 'console.log(1)'],
    });
    assert.equal(denied.denied, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('NodePermissionExecutor runs allowed code inside workspace and blocks reading outside secrets', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-node-perm-'));
  try {
    const sandboxRoot = path.join(tmpDir, 'sandboxes');
    const outsideSecret = path.join(tmpDir, 'outside.env');
    await writeFile(outsideSecret, 'SECRET=123', 'utf8');

    const cfg = makeSandboxConfig(sandboxRoot, {
      executor: 'node-permission',
      maxWorkspaceBytes: 1024 * 1024,
    });
    const mgr = new SandboxManager(() => cfg);
    const ws = await mgr.prepareSessionWorkspace('private:100000004', 'exec-sandboxed');
    await writeFile(path.join(ws.cwd, 'data.txt'), 'inside-ok', 'utf8');

    const okRes = await mgr.execute('private:100000004', 'exec-sandboxed', {
      command: 'node',
      args: ['-e', 'const fs=require("node:fs"); console.log(fs.readFileSync("data.txt","utf8"))'],
    });
    assert.equal(okRes.ok, true, okRes.stderr);
    assert.equal(okRes.stdout.trim(), 'inside-ok');

    const escapeRes = await mgr.execute('private:100000004', 'exec-sandboxed', {
      command: 'node',
      args: ['-e', `const fs=require("node:fs"); console.log(fs.readFileSync(${JSON.stringify(outsideSecret)},"utf8"))`],
    });
    assert.equal(escapeRes.ok, false);
    assert.ok(escapeRes.stderr.includes('ERR_ACCESS_DENIED'));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Sandbox defaults raise quota to 256 MiB / 500 files and weekly cleanup prunes files older than 7 days', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-sbx-cleanup-'));
  try {
    const configPath = path.join(tmpDir, 'susuro.toml');
    await writeFile(configPath, '[bridge]\nasync_threshold_ms = 3000\n', 'utf8');
    const svc = new ConfigService({
      baseDir: tmpDir,
      configPath,
      env: { ONEBOT_URL: 'ws://127.0.0.1:3001/', QQ_BOT_ID: '100000005' },
    });
    const defaults = svc.get().sandbox;
    assert.equal(defaults.maxWorkspaceBytes, 268_435_456);
    assert.equal(defaults.maxWorkspaceFiles, 500);
    assert.equal(defaults.cleanupEnabled, true);
    assert.equal(defaults.fileRetentionDays, 7);
    assert.equal(defaults.cleanupIntervalDays, 7);

    const mgr = new SandboxManager(() => svc.get().sandbox);
    const ws = await mgr.prepareSessionWorkspace('100000001', 'workspace-rw');
    await mkdir(path.join(ws.workspace.workspaceDir, 'inbox'), { recursive: true });
    await mkdir(path.join(ws.workspace.workspaceDir, 'outbox', 'nested'), { recursive: true });

    const now = Date.UTC(2026, 11, 9, 12, 0, 0);
    const eightDaysAgo = new Date(now - 8 * 86_400_000);
    const twoDaysAgo = new Date(now - 2 * 86_400_000);

    const oldInbox = path.join(ws.workspace.workspaceDir, 'inbox', 'old.png');
    const freshInbox = path.join(ws.workspace.workspaceDir, 'inbox', 'fresh.png');
    const oldOutbox = path.join(ws.workspace.workspaceDir, 'outbox', 'nested', 'old-gen.png');
    const freshOutbox = path.join(ws.workspace.workspaceDir, 'outbox', 'fresh-gen.png');
    const oldTmp = path.join(ws.workspace.tmpDir, 'old.tmp');

    await writeFile(oldInbox, Buffer.alloc(1024));
    await writeFile(freshInbox, Buffer.alloc(512));
    await writeFile(oldOutbox, Buffer.alloc(2048));
    await writeFile(freshOutbox, Buffer.alloc(256));
    await writeFile(oldTmp, Buffer.alloc(128));

    await Promise.all([
      utimes(oldInbox, eightDaysAgo, eightDaysAgo),
      utimes(oldOutbox, eightDaysAgo, eightDaysAgo),
      utimes(oldTmp, eightDaysAgo, eightDaysAgo),
      utimes(freshInbox, twoDaysAgo, twoDaysAgo),
      utimes(freshOutbox, twoDaysAgo, twoDaysAgo),
    ]);

    const report1 = await mgr.workspaces.runScheduledCleanupIfDue(now);
    assert.ok(report1);
    assert.equal(report1.scannedScopes, 1);
    assert.equal(report1.removedFiles, 3);
    assert.equal(report1.freedBytes, 1024 + 2048 + 128);

    await assert.rejects(stat(oldInbox), { code: 'ENOENT' });
    await assert.rejects(stat(oldOutbox), { code: 'ENOENT' });
    await assert.rejects(stat(oldTmp), { code: 'ENOENT' });
    await assert.rejects(stat(path.join(ws.workspace.workspaceDir, 'outbox', 'nested')), { code: 'ENOENT' });
    assert.equal((await stat(path.join(ws.workspace.workspaceDir, 'inbox'))).isDirectory(), true);
    assert.equal((await stat(freshInbox)).isFile(), true);
    assert.equal((await stat(freshOutbox)).isFile(), true);
    assert.equal((await stat(path.join(defaults.rootDir, '.scope-salt'))).isFile(), true);

    // Calling again before 7 days elapse is a no-op
    const reportEarly = await mgr.workspaces.runScheduledCleanupIfDue(now + 3 * 86_400_000);
    assert.equal(reportEarly, null);

    // Calling 7 days later runs again and prunes files that have now aged past 7 days
    const reportWeekly = await mgr.workspaces.runScheduledCleanupIfDue(now + 7 * 86_400_000);
    assert.ok(reportWeekly);
    assert.equal(reportWeekly.removedFiles, 2);
    assert.equal(reportWeekly.freedBytes, 512 + 256);
    await assert.rejects(stat(freshInbox), { code: 'ENOENT' });
    await assert.rejects(stat(freshOutbox), { code: 'ENOENT' });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('expired cleanup prunes empty ancestors and keeps a file written just before directory removal', async t => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-sbx-prune-'));
  try {
    const sandbox = new SandboxManager(() => makeSandboxConfig(tmpDir));
    const scope = 'prune-test';
    const { workspaceDir } = await sandbox.workspaces.ensureWorkspace(scope);
    const parent = path.join(workspaceDir, 'parent');
    const nested = path.join(parent, 'nested');
    const racingDir = path.join(workspaceDir, 'racing');
    const freshFile = path.join(racingDir, 'new.txt');
    const expiredFile = path.join(nested, 'old.txt');
    await mkdir(nested, { recursive: true });
    await mkdir(racingDir);
    await writeFile(expiredFile, 'old');
    await utimes(expiredFile, new Date(0), new Date(0));

    const rmdir = fs.rmdir;
    t.mock.method(fs, 'rmdir', async (dir: Parameters<typeof rmdir>[0], options?: Parameters<typeof rmdir>[1]) => {
      if (dir === racingDir) await writeFile(freshFile, 'new');
      await rmdir(dir, options);
    });
    syncBuiltinESMExports();

    assert.deepEqual(await sandbox.workspaces.cleanupExpiredFiles(scope), { removedFiles: 1, freedBytes: 3 });
    await assert.rejects(stat(parent), { code: 'ENOENT' });
    assert.equal(await readFile(freshFile, 'utf8'), 'new');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('quota scanning tolerates a file or subdirectory disappearing mid-walk', async t => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-sbx-quota-'));
  try {
    const sandbox = new SandboxManager(() => makeSandboxConfig(tmpDir));
    const scope = 'quota-test';
    const { workspaceDir } = await sandbox.workspaces.ensureWorkspace(scope);
    const vanishedDir = path.join(workspaceDir, 'vanished-dir');
    const vanishedFile = path.join(workspaceDir, 'vanished.txt');
    await mkdir(vanishedDir);
    await writeFile(vanishedFile, 'old');
    await writeFile(path.join(workspaceDir, 'kept.txt'), 'kept');

    const lstat = fs.lstat;
    t.mock.method(fs, 'lstat', (async entry => {
      if (entry === vanishedFile) await rm(vanishedFile);
      const result = await lstat(entry);
      if (entry === vanishedDir) await fs.rmdir(vanishedDir);
      return result;
    }) as typeof lstat);
    syncBuiltinESMExports();

    const quota = await sandbox.workspaces.checkQuota(scope);
    assert.equal(quota.fileCount, 1);
    assert.equal(quota.totalBytes, 4);
    await assert.rejects(stat(vanishedDir), { code: 'ENOENT' });
    await assert.rejects(stat(vanishedFile), { code: 'ENOENT' });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(tmpDir, { recursive: true, force: true });
  }
});
