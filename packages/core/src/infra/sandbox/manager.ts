import type { SandboxConfig } from '../config/schema.js';
import type { AuditLogger } from '../permission/audit.js';
import { createSandboxExecutor } from './executors.js';
import type { QuotaStatus, SandboxExecRequest, SandboxExecResult, SandboxLevel, SandboxWorkspace } from './types.js';
import { WorkspaceManager } from './workspace.js';

export interface SessionWorkspaceHandle {
  readonly cwd: string;
  readonly sandboxLevel: SandboxLevel;
  readonly workspace: SandboxWorkspace;
  readonly quota: QuotaStatus;
}

/**
 * Coordinates per-conversation isolated workspaces, path/quota guards,
 * and pluggable command execution sandboxes.
 */
export class SandboxManager {
  readonly workspaces: WorkspaceManager;

  constructor(
    private readonly getConfig: (scopeId?: string) => SandboxConfig,
    private readonly audit?: AuditLogger,
  ) {
    this.workspaces = new WorkspaceManager(getConfig);
  }

  async prepareSessionWorkspace(
    scopeId: string,
    sandboxLevel: SandboxLevel,
  ): Promise<SessionWorkspaceHandle> {
    const workspace = await this.workspaces.ensureWorkspace(scopeId);
    const quota = await this.workspaces.checkQuota(scopeId);
    return {
      cwd: workspace.workspaceDir,
      sandboxLevel,
      workspace,
      quota,
    };
  }

  async resolveSafePath(scopeId: string, relativePath: string, requiredSubdir?: 'outbox'): Promise<string> {
    return await this.workspaces.resolveSafePath(scopeId, relativePath, requiredSubdir);
  }

  async execute(
    scopeId: string,
    sandboxLevel: SandboxLevel,
    request: SandboxExecRequest,
    userId?: number,
  ): Promise<SandboxExecResult> {
    const cfg = this.getConfig();
    if (sandboxLevel !== 'exec-sandboxed') {
      const denied: SandboxExecResult = {
        ok: false,
        executor: cfg.executor,
        exitCode: null,
        stdout: '',
        stderr: `Sandbox execution denied for level=${sandboxLevel}`,
        timedOut: false,
        denied: true,
        truncated: false,
      };
      this.audit?.record({
        kind: 'sandbox_exec',
        scopeId,
        userId,
        action: request.command,
        allowed: false,
        reason: 'sandbox_level_insufficient',
        meta: { sandboxLevel },
      });
      return denied;
    }

    const ws = await this.workspaces.ensureWorkspace(scopeId);
    const quota = await this.workspaces.checkQuota(scopeId);
    if (!quota.ok) {
      const overQuota: SandboxExecResult = {
        ok: false,
        executor: cfg.executor,
        exitCode: null,
        stdout: '',
        stderr: 'Sandbox workspace quota exceeded',
        timedOut: false,
        denied: true,
        truncated: false,
      };
      this.audit?.record({
        kind: 'sandbox_exec',
        scopeId,
        userId,
        action: request.command,
        allowed: false,
        reason: 'workspace_quota_exceeded',
        meta: { totalBytes: quota.totalBytes, fileCount: quota.fileCount },
      });
      return overQuota;
    }

    const executor = createSandboxExecutor(this.getConfig);
    const result = await executor.run(ws, request);
    this.audit?.record({
      kind: 'sandbox_exec',
      scopeId,
      userId,
      action: request.command,
      allowed: !result.denied,
      reason: result.denied ? result.stderr : `exit=${result.exitCode ?? 'null'}`,
      meta: { executor: result.executor, timedOut: result.timedOut },
    });
    return result;
  }
}
