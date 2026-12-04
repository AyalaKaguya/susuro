import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SandboxConfig } from '../infra/config/schema.js';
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
    assert.match(ws1.cwd, /s_[a-f0-9]{12}\/workspace$/u);
    assert.match(ws2.cwd, /s_[a-f0-9]{12}\/workspace$/u);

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
