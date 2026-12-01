import { spawn } from 'node:child_process';
import type { SandboxConfig } from '../config/schema.js';
import type { SandboxExecRequest, SandboxExecResult, SandboxExecutor, SandboxWorkspace } from './types.js';

function buildMinimalSandboxEnv(workspace: SandboxWorkspace): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    TMP: workspace.tmpDir,
    TEMP: workspace.tmpDir,
    HOME: workspace.rootDir,
    USERPROFILE: workspace.rootDir,
  };
  for (const key of ['PATH', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'ComSpec', 'COMSPEC', 'LANG']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function runBoundedProcess(
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdin?: string;
    timeoutMs: number;
    maxOutputBytes: number;
    executor: SandboxExecResult['executor'];
  },
): Promise<SandboxExecResult> {
  return new Promise(resolve => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;
    let timedOut = false;

    const collect = (target: Buffer[], chunk: Buffer) => {
      if (totalBytes >= options.maxOutputBytes) {
        truncated = true;
        return;
      }
      const remaining = options.maxOutputBytes - totalBytes;
      if (chunk.length > remaining) {
        target.push(chunk.subarray(0, remaining));
        totalBytes += remaining;
        truncated = true;
      } else {
        target.push(chunk);
        totalBytes += chunk.length;
      }
    };

    child.stdout.on('data', (chunk: Buffer) => collect(stdoutChunks, chunk));
    child.stderr.on('data', (chunk: Buffer) => collect(stderrChunks, chunk));

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, options.timeoutMs);

    child.once('error', err => {
      clearTimeout(timer);
      resolve({
        ok: false,
        executor: options.executor,
        exitCode: null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: err.message,
        timedOut,
        denied: err.message.includes('ENOENT'),
        truncated,
      });
    });

    child.once('close', exitCode => {
      clearTimeout(timer);
      resolve({
        ok: !timedOut && exitCode === 0,
        executor: options.executor,
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        denied: false,
        truncated,
      });
    });

    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

export class NoopSandboxExecutor implements SandboxExecutor {
  readonly kind = 'none' as const;

  async run(): Promise<SandboxExecResult> {
    return {
      ok: false,
      executor: this.kind,
      exitCode: null,
      stdout: '',
      stderr: 'Sandbox execution is disabled (executor=none)',
      timedOut: false,
      denied: true,
      truncated: false,
    };
  }
}

/**
 * Executes Node.js code using Node 24's built-in --permission model scoped strictly to the session workspace.
 */
export class NodePermissionExecutor implements SandboxExecutor {
  readonly kind = 'node-permission' as const;

  constructor(private readonly getConfig: () => SandboxConfig) {}

  async run(workspace: SandboxWorkspace, request: SandboxExecRequest): Promise<SandboxExecResult> {
    const cfg = this.getConfig();
    const args: string[] = [
      '--permission',
      `--allow-fs-read=${workspace.workspaceDir}`,
      ...(request.writable ? [`--allow-fs-write=${workspace.workspaceDir}`] : []),
    ];

    if (request.command !== 'node') {
      return {
        ok: false,
        executor: this.kind,
        exitCode: null,
        stdout: '',
        stderr: 'node-permission executor only permits command="node"',
        timedOut: false,
        denied: true,
        truncated: false,
      };
    }

    if (request.args) args.push(...request.args);

    return await runBoundedProcess(process.execPath, args, {
      cwd: workspace.workspaceDir,
      env: buildMinimalSandboxEnv(workspace),
      stdin: request.stdin,
      timeoutMs: Math.min(request.timeoutMs ?? cfg.execTimeoutMs, cfg.execTimeoutMs),
      maxOutputBytes: cfg.maxOutputBytes,
      executor: this.kind,
    });
  }
}

/**
 * Executes commands under `codex sandbox` (Windows Restricted Token / OS sandbox).
 */
export class CodexSandboxExecutor implements SandboxExecutor {
  readonly kind = 'codex-sandbox' as const;

  constructor(private readonly getConfig: () => SandboxConfig) {}

  async run(workspace: SandboxWorkspace, request: SandboxExecRequest): Promise<SandboxExecResult> {
    const cfg = this.getConfig();
    const args: string[] = [
      'sandbox',
      '-C',
      workspace.workspaceDir,
      `--sandbox-state-readable-root=${workspace.workspaceDir}`,
    ];
    if (!cfg.networkEnabled) {
      args.push('--sandbox-state-disable-network');
    }
    args.push('--', request.command, ...(request.args ?? []));

    return await runBoundedProcess('codex', args, {
      cwd: workspace.workspaceDir,
      env: buildMinimalSandboxEnv(workspace),
      stdin: request.stdin,
      timeoutMs: Math.min(request.timeoutMs ?? cfg.execTimeoutMs, cfg.execTimeoutMs),
      maxOutputBytes: cfg.maxOutputBytes,
      executor: this.kind,
    });
  }
}

/**
 * Container-based sandbox executor for Linux/Docker hosts (gracefully reports unavailable if docker is absent).
 */
export class DockerSandboxExecutor implements SandboxExecutor {
  readonly kind = 'docker' as const;

  constructor(private readonly getConfig: () => SandboxConfig) {}

  async run(workspace: SandboxWorkspace, request: SandboxExecRequest): Promise<SandboxExecResult> {
    const cfg = this.getConfig();
    const mountMode = request.writable ? 'rw' : 'ro';
    const args: string[] = [
      'run',
      '--rm',
      '-i',
      '--pids-limit=64',
      '--memory=256m',
      '--cpus=1',
      '--read-only',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,size=32m',
      ...(cfg.networkEnabled ? [] : ['--network=none']),
      '-v',
      `${workspace.workspaceDir}:/workspace:${mountMode}`,
      '-w',
      '/workspace',
      cfg.dockerImage,
      request.command,
      ...(request.args ?? []),
    ];

    return await runBoundedProcess('docker', args, {
      cwd: workspace.workspaceDir,
      env: buildMinimalSandboxEnv(workspace),
      stdin: request.stdin,
      timeoutMs: Math.min(request.timeoutMs ?? cfg.execTimeoutMs, cfg.execTimeoutMs),
      maxOutputBytes: cfg.maxOutputBytes,
      executor: this.kind,
    });
  }
}

export function createSandboxExecutor(getConfig: () => SandboxConfig): SandboxExecutor {
  const kind = getConfig().executor;
  switch (kind) {
    case 'node-permission':
      return new NodePermissionExecutor(getConfig);
    case 'codex-sandbox':
      return new CodexSandboxExecutor(getConfig);
    case 'docker':
      return new DockerSandboxExecutor(getConfig);
    case 'none':
    default:
      return new NoopSandboxExecutor();
  }
}
