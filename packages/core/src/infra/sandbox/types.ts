import type { SandboxExecutorType, SandboxLevel } from '../config/schema.js';

export type { SandboxExecutorType, SandboxLevel };

export interface SandboxWorkspace {
  readonly scopeId: string;
  readonly scopeKey: string;
  readonly rootDir: string;
  readonly workspaceDir: string;
  readonly tmpDir: string;
}

export interface QuotaStatus {
  readonly ok: boolean;
  readonly totalBytes: number;
  readonly fileCount: number;
  readonly maxBytes: number;
  readonly maxFiles: number;
}

export interface SandboxExecRequest {
  readonly command: string;
  readonly args?: readonly string[];
  readonly stdin?: string;
  readonly writable?: boolean;
  readonly timeoutMs?: number;
}

export interface SandboxExecResult {
  readonly ok: boolean;
  readonly executor: SandboxExecutorType;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly denied: boolean;
  readonly truncated: boolean;
}

export interface SandboxExecutor {
  readonly kind: SandboxExecutorType;
  run(workspace: SandboxWorkspace, request: SandboxExecRequest): Promise<SandboxExecResult>;
}
