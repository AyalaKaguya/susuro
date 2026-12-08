import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  client as createAcpClientApp,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientConnection,
  type ContentBlock,
  type McpServer,
  type RequestPermissionRequest,
  type SessionConfigOption,
  type SessionNotification,
  type StopReason,
  type ToolCallStatus,
  type ToolKind,
} from '@agentclientprotocol/sdk';
import type { AcpConfig, ReasoningEffort } from '../config.js';
import type { ActorIdentity } from '../infra/permission/types.js';
import { prepareCodexRuntime, type ResolvedAcpModelSettings } from './codex-home.js';
import { buildClientCapabilities, evaluatePermission, type PermissionDecision } from './policy.js';

export interface AcpToolCallInfo {
  readonly toolCallId: string;
  readonly title: string;
  readonly kind?: ToolKind;
  readonly status: ToolCallStatus;
}

export interface AcpPromptCallbacks {
  onTextChunk?: (chunk: string) => void;
  onToolCall?: (toolCall: AcpToolCallInfo) => void;
}

export interface AcpPromptResult {
  readonly outputText: string;
  readonly stopReason: StopReason;
  readonly toolCalls: readonly AcpToolCallInfo[];
}

export interface AcpSessionHandle {
  readonly sessionId: string;
}

export interface AcpMcpServerDeclaration {
  readonly type: 'http';
  readonly name: string;
  readonly url: string;
  readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

export interface AcpSessionCreateOptions {
  readonly cwd?: string;
  readonly initialMode?: string;
  readonly scopeId?: string;
  readonly sanitizeText?: (text: string) => string;
  readonly mcpServers?: readonly AcpMcpServerDeclaration[];
  readonly model?: string;
  readonly reasoningEffort?: Exclude<ReasoningEffort, 'inherit'>;
}

export type AcpPermissionEvaluator = (
  context: { readonly scopeId: string; readonly actor?: ActorIdentity },
  request: RequestPermissionRequest,
) => PermissionDecision;

export interface AcpPromptImage {
  readonly data: string;
  readonly mimeType: string;
}

export interface AcpDriver {
  createSession(options?: AcpSessionCreateOptions): Promise<AcpSessionHandle>;
  hasSession?(sessionId: string): boolean;
  waitForReload?(): Promise<void>;
  setSessionActor?(sessionId: string, actor: ActorIdentity | undefined): void;
  promptSession(
    sessionId: string,
    text: string,
    callbacks?: AcpPromptCallbacks,
    signal?: AbortSignal,
    images?: readonly AcpPromptImage[],
  ): Promise<AcpPromptResult>;
  cancelSession(sessionId: string): Promise<void>;
  closeSession(sessionId: string): Promise<void>;
  stop(): Promise<void>;
}

export interface CachedToolCallMeta {
  title?: string;
  name?: string;
  kind?: ToolKind;
  rawInput?: unknown;
}

const MAX_CACHED_TOOL_CALLS = 512;
const MAX_ACP_READ_FILE_BYTES = 2 * 1024 * 1024;

function isPathWithinBase(baseReal: string, targetReal: string): boolean {
  const rel = path.relative(baseReal, targetReal);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../')) return false;
  return !path.isAbsolute(rel);
}

function hasNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.trim().length > 0;
}

/**
 * Enrich a sparse session/request_permission payload (such as codex-acp MCP
 * elicitation fallback requests that omit title/name/rawInput) using metadata
 * previously observed on session/update tool_call notifications.
 */
export function mergePermissionToolCall(
  request: RequestPermissionRequest,
  cached?: CachedToolCallMeta,
): RequestPermissionRequest {
  if (!cached) return request;
  const tc = request.toolCall;
  const title = hasNonEmptyString(tc.title) ? tc.title : cached.title;
  const name = hasNonEmptyString(tc.name) ? tc.name : cached.name;
  const rawInput = tc.rawInput !== undefined && tc.rawInput !== null ? tc.rawInput : cached.rawInput;
  const kind = tc.kind ?? cached.kind;
  return {
    ...request,
    toolCall: {
      ...tc,
      ...(title !== undefined ? { title } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(rawInput !== undefined ? { rawInput } : {}),
      ...(kind !== undefined ? { kind } : {}),
    },
  };
}

interface ActiveTurnTracker {
  chunks: string[];
  toolCalls: Map<string, AcpToolCallInfo>;
  callbacks?: AcpPromptCallbacks;
}

interface SessionMeta {
  readonly scopeId: string;
  readonly cwd?: string;
  readonly sanitizeText?: (text: string) => string;
  actor?: ActorIdentity;
}

const require = createRequire(import.meta.url);

function resolveCodexAcpEntry(): string {
  try {
    return fileURLToPath(import.meta.resolve('@agentclientprotocol/codex-acp'));
  } catch {
    return require.resolve('@agentclientprotocol/codex-acp');
  }
}

function buildSanitizedEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const allowKeys = [
    'PATH',
    'PATHEXT',
    'SystemRoot',
    'SYSTEMROOT',
    'ComSpec',
    'COMSPEC',
    'TEMP',
    'TMP',
    'HOME',
    'USERPROFILE',
    'HOMEDRIVE',
    'HOMEPATH',
    'APPDATA',
    'LOCALAPPDATA',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
    'SSL_CERT_FILE',
    'NODE_EXTRA_CA_CERTS',
    'LANG',
    'LC_ALL',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_CACHE_HOME',
    'USER',
    'LOGNAME',
    'SHELL',
  ];
  for (const key of allowKeys) {
    if (baseEnv[key] !== undefined) env[key] = baseEnv[key];
  }
  return env;
}

export interface StdioAcpClientOptions {
  readonly getFeatureAllowedTools?: () => readonly string[];
  readonly getFeatureAllowedMcpServers?: () => readonly string[];
  readonly canReadWorkspace?: (context: { readonly scopeId: string; readonly actor?: ActorIdentity }) => boolean;
  readonly onRuntimeStateChange?: (status: AcpRuntimeStatus) => void;
}

export interface AcpRuntimeStatus {
  readonly state: 'idle' | 'starting' | 'ready' | 'error';
  readonly pendingRestart: boolean;
  readonly activeTurns: number;
  readonly active?: ResolvedAcpModelSettings;
  readonly globalSkills?: readonly string[];
}

interface PendingReload {
  readonly promise: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
}

function createPendingReload(): PendingReload {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

/**
 * Standard stdio ACP client backed by @agentclientprotocol/sdk.
 * Supports per-session isolated working directories and dynamic actor permission checks.
 */
export class StdioAcpClient implements AcpDriver {
  private child: ChildProcessWithoutNullStreams | undefined;
  private connection: ClientConnection | undefined;
  private startPromise: Promise<ClientConnection> | undefined;
  private readonly turns = new Map<string, ActiveTurnTracker>();
  private readonly liveSessions = new Set<string>();
  private readonly sessionMeta = new Map<string, SessionMeta>();
  private readonly toolCallMeta = new Map<string, CachedToolCallMeta>();
  private stopped = false;
  private supportsCloseSession = true;
  private desiredFeatureSignature: string;
  private reloadRevision = 0;
  private queuedReload: PendingReload | undefined;
  private reloading = false;
  private activeOperations = 0;
  private runtimeState: AcpRuntimeStatus['state'] = 'idle';
  private activeModelSettings: ResolvedAcpModelSettings | undefined;
  private activeGlobalSkills: readonly string[] | undefined;

  constructor(
    private config: AcpConfig,
    private readonly permissionEvaluator?: AcpPermissionEvaluator,
    private readonly options?: StdioAcpClientOptions,
  ) {
    this.desiredFeatureSignature = this.computeFeatureSignature(
      config,
      options?.getFeatureAllowedTools?.() ?? [],
      options?.getFeatureAllowedMcpServers?.() ?? [],
    );
  }

  setSessionActor(sessionId: string, actor: ActorIdentity | undefined): void {
    if (!this.liveSessions.has(sessionId)) return;
    const meta = this.sessionMeta.get(sessionId);
    if (meta) {
      meta.actor = actor;
    } else if (actor) {
      this.sessionMeta.set(sessionId, { scopeId: actor.scopeId, actor });
    }
  }

  reconfigure(nextConfig: AcpConfig): void {
    this.config = nextConfig;
    const extraTools = this.options?.getFeatureAllowedTools?.() ?? [];
    const extraMcp = this.options?.getFeatureAllowedMcpServers?.() ?? [];
    const nextSignature = this.computeFeatureSignature(nextConfig, extraTools, extraMcp);
    const changed = nextSignature !== this.desiredFeatureSignature;
    this.desiredFeatureSignature = nextSignature;
    if (changed && this.runtimeState !== 'idle') {
      void this.scheduleReload().catch(() => {});
    }
  }

  getRuntimeStatus(): AcpRuntimeStatus {
    return {
      state: this.runtimeState,
      pendingRestart: this.queuedReload !== undefined,
      activeTurns: this.turns.size,
      ...(this.activeModelSettings ? { active: this.activeModelSettings } : {}),
      ...(this.activeGlobalSkills ? { globalSkills: this.activeGlobalSkills } : {}),
    };
  }

  async requestReload(): Promise<void> {
    const busy = this.activeOperations > 0;
    const pending = this.scheduleReload();
    if (busy) {
      void pending.catch(() => {});
    } else {
      await pending;
    }
  }

  async waitForReload(): Promise<void> {
    while (this.queuedReload) await this.queuedReload.promise;
  }

  hasSession(sessionId: string): boolean {
    return this.liveSessions.has(sessionId) && Boolean(this.connection && !this.connection.signal.aborted);
  }

  private emitRuntimeState(): void {
    try {
      this.options?.onRuntimeStateChange?.(this.getRuntimeStatus());
    } catch {
      // A status observer must not interfere with session or process recovery.
    }
  }

  private scheduleReload(): Promise<void> {
    if (this.stopped) return Promise.reject(new Error('ACP client is stopped'));
    this.reloadRevision += 1;
    const queued = this.queuedReload ??= createPendingReload();
    this.emitRuntimeState();
    this.startScheduledReload();
    return queued.promise;
  }

  private startScheduledReload(): void {
    const queued = this.queuedReload;
    if (!queued || this.reloading || this.activeOperations > 0 || this.stopped) return;
    this.reloading = true;
    const finish = () => {
      this.queuedReload = undefined;
      this.reloading = false;
      this.emitRuntimeState();
    };
    void this.reloadConnection().then(() => {
      finish();
      queued.resolve();
    }, error => {
      finish();
      queued.reject(error);
    });
  }

  private async reloadConnection(): Promise<void> {
    for (;;) {
      let revision = this.reloadRevision;
      this.runtimeState = 'starting';
      this.emitRuntimeState();
      try {
        await this.recycleConnection();
        revision = this.reloadRevision;
        await this.ensureConnected();
      } catch (error) {
        if (!this.stopped && this.reloadRevision !== revision) continue;
        if (!this.stopped) this.runtimeState = 'error';
        throw error;
      }
      if (this.reloadRevision === revision) return;
    }
  }

  private finishOperation(): void {
    this.activeOperations -= 1;
    this.startScheduledReload();
  }

  private computeFeatureSignature(
    cfg: AcpConfig,
    extraTools: readonly string[],
    extraMcpServers: readonly string[] = [],
  ): string {
    const mergedTools = [...new Set([...cfg.allowedTools, ...extraTools].map(t => t.trim().toLowerCase()).filter(Boolean))].sort();
    const mergedMcp = [...new Set([...cfg.allowedMcpServers, ...extraMcpServers].map(s => s.trim()).filter(Boolean))].sort();
    return JSON.stringify({
      preset: cfg.preset,
      command: cfg.command,
      args: cfg.args,
      cwd: cfg.cwd,
      codexPath: cfg.codexPath,
      codexSourceHome: cfg.codexSourceHome,
      codexIsolatedHome: cfg.codexIsolatedHome,
      model: cfg.model ?? '',
      globalSkills: cfg.globalSkills ?? [],
      modelProvider: cfg.modelProvider,
      modelProviders: Object.entries(cfg.modelProviders ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([id, provider]) => [
        id, Object.entries(provider).sort(([a], [b]) => a.localeCompare(b)),
      ]),
      inheritCodex: cfg.inheritCodex,
      modelContextWindow: cfg.modelContextWindow,
      modelAutoCompactTokenLimit: cfg.modelAutoCompactTokenLimit,
      openaiBaseUrl: cfg.openaiBaseUrl,
      chatgptBaseUrl: cfg.chatgptBaseUrl,
      modelSource: cfg.modelSettingSources?.model,
      reasoningSource: cfg.modelSettingSources?.reasoning_effort,
      reasoningEffort: cfg.reasoningEffort,
      sandboxMode: cfg.sandboxMode,
      initialMode: cfg.initialMode,
      tools: mergedTools,
      mcp: mergedMcp,
    });
  }

  private resolveSessionMeta(sessionId: string): SessionMeta | undefined {
    const direct = this.sessionMeta.get(sessionId);
    if (direct) return direct;
    const markerIdx = sessionId.indexOf(':subagent:');
    if (markerIdx <= 0) return undefined;
    try {
      const rootSessionId = decodeURIComponent(sessionId.slice(0, markerIdx));
      return this.sessionMeta.get(rootSessionId);
    } catch {
      return undefined;
    }
  }

  private setToolCallMetaEntry(key: string, patch: CachedToolCallMeta): void {
    const existing = this.toolCallMeta.get(key) ?? {};
    const merged: CachedToolCallMeta = {
      ...(patch.title ?? existing.title ? { title: patch.title ?? existing.title } : {}),
      ...(patch.name ?? existing.name ? { name: patch.name ?? existing.name } : {}),
      ...(patch.kind ?? existing.kind ? { kind: patch.kind ?? existing.kind } : {}),
      ...(patch.rawInput !== undefined
        ? { rawInput: patch.rawInput }
        : existing.rawInput !== undefined
          ? { rawInput: existing.rawInput }
          : {}),
    };
    this.toolCallMeta.delete(key);
    this.toolCallMeta.set(key, merged);
    while (this.toolCallMeta.size > MAX_CACHED_TOOL_CALLS) {
      const oldest = this.toolCallMeta.keys().next().value;
      if (oldest === undefined) break;
      this.toolCallMeta.delete(oldest);
    }
  }

  private recordToolCallUpdateMeta(sessionId: string, update: {
    toolCallId?: string;
    title?: string | null;
    name?: string | null;
    kind?: ToolKind | null;
    rawInput?: unknown;
  }): void {
    const toolCallId = typeof update.toolCallId === 'string' && update.toolCallId.trim()
      ? update.toolCallId.trim()
      : undefined;
    if (!toolCallId) return;
    const patch: CachedToolCallMeta = {
      ...(hasNonEmptyString(update.title) ? { title: update.title } : {}),
      ...(hasNonEmptyString(update.name) ? { name: update.name } : {}),
      ...(update.kind ? { kind: update.kind } : {}),
      ...(update.rawInput !== undefined && update.rawInput !== null ? { rawInput: update.rawInput } : {}),
    };
    if (!patch.title && !patch.name && !patch.kind && patch.rawInput === undefined) return;
    this.setToolCallMetaEntry(`${sessionId}::${toolCallId}`, patch);
    this.setToolCallMetaEntry(toolCallId, patch);
  }

  private async recycleConnection(): Promise<void> {
    this.toolCallMeta.clear();
    this.sessionMeta.clear();
    this.liveSessions.clear();
    this.activeModelSettings = undefined;
    this.activeGlobalSkills = undefined;
    const connection = this.connection;
    this.connection = undefined;
    const child = this.child;
    this.child = undefined;
    if (child && child.exitCode === null && child.signalCode === null) {
      // The ACP adapter closes its Codex child when it sees stdin EOF.
      await new Promise<void>(resolve => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(termTimer);
          clearTimeout(killTimer);
          clearTimeout(hardTimer);
          child.off('close', finish);
          resolve();
        };
        const termTimer = setTimeout(() => {
          try { child.kill('SIGTERM'); } catch { /* already exited */ }
        }, 3_000);
        const killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* already exited */ }
        }, 5_000);
        const hardTimer = setTimeout(finish, 6_000);
        termTimer.unref?.();
        killTimer.unref?.();
        hardTimer.unref?.();
        child.once('close', finish);
        try { child.stdin.end(); } catch { /* ignore broken pipe */ }
      });
    }
    if (connection && !connection.signal.aborted) connection.close();
  }

  private async ensureConnected(): Promise<ClientConnection> {
    if (this.stopped) throw new Error('ACP client is stopped');
    if (this.startPromise) return await this.startPromise;
    if (this.connection && !this.connection.signal.aborted) return this.connection;

    this.runtimeState = 'starting';
    this.emitRuntimeState();
    const start = async () => {
      if (this.child) await this.recycleConnection();
      return this.spawnAndInitialize();
    };
    this.startPromise = start().catch(async error => {
      const reason = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[susuro:acp] initialization failed: ${reason.slice(0, 240)}\n`);
      await this.recycleConnection();
      this.runtimeState = this.stopped ? 'idle' : 'error';
      this.emitRuntimeState();
      throw new Error('ACP initialization failed. Check the model and Provider configuration.');
    }).finally(() => {
      this.startPromise = undefined;
    });
    return await this.startPromise;
  }

  private async spawnAndInitialize(): Promise<ClientConnection> {
    const env = buildSanitizedEnv(process.env);
    const config = this.config;
    const extraTools = this.options?.getFeatureAllowedTools?.() ?? [];
    const extraMcpServers = this.options?.getFeatureAllowedMcpServers?.() ?? [];
    let modelSettings: ResolvedAcpModelSettings | undefined;
    let globalSkills: readonly string[] | undefined;
    let command: string;
    let args: string[];

    if (config.preset === 'codex' && !config.command) {
      const runtime = await prepareCodexRuntime(config, extraTools, extraMcpServers);
      modelSettings = runtime.resolved;
      globalSkills = runtime.globalSkills;
      Object.assign(env, runtime.env);
      env.CODEX_HOME = runtime.home;
      env.NO_BROWSER = '1';
      env.INITIAL_AGENT_MODE = config.initialMode;
      if (config.codexPath) env.CODEX_PATH = config.codexPath;

      command = process.execPath;
      args = [resolveCodexAcpEntry(), ...config.args];
    } else {
      if (!config.command) {
        throw new Error('ACP_AGENT_COMMAND must be set for custom preset');
      }
      command = config.command;
      args = [...config.args];
    }

    if (this.stopped) throw new Error('ACP client is stopped');
    const child = spawn(command, args, {
      cwd: config.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;

    // Provider and auth failures can include credentials in their diagnostic text.
    child.stderr.resume();
    child.stdin.on('error', () => {});

    const app = createAcpClientApp({ name: 'susuro-acp-bridge' })
      .onRequest('session/request_permission', async ({ params }) => {
        const meta = this.resolveSessionMeta(params.sessionId);
        const cached =
          this.toolCallMeta.get(`${params.sessionId}::${params.toolCall.toolCallId}`) ??
          this.toolCallMeta.get(params.toolCall.toolCallId);
        const enriched = mergePermissionToolCall(params, cached);
        const decision = this.permissionEvaluator && meta
          ? this.permissionEvaluator(meta, enriched)
          : evaluatePermission(enriched, this.config.allowedTools);
        if (!decision.allowed) {
          process.stderr.write(`[susuro:acp] denied tool permission: ${decision.reason}\n`);
        }
        return decision.response;
      })
      .onRequest('fs/read_text_file', async ({ params }) => {
        const meta = this.resolveSessionMeta(params.sessionId);
        if (!meta?.cwd) {
          throw new Error('Workspace root unavailable for fs/read_text_file');
        }
        const permReq: RequestPermissionRequest = {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: `fs-read:${Date.now()}`,
            kind: 'read',
            title: 'Read file',
            rawInput: { path: params.path },
          },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        };
        if (this.options?.canReadWorkspace && !this.options.canReadWorkspace(meta)) {
          throw new Error('Read permission denied: sandbox_none');
        }
        const decision = this.permissionEvaluator
          ? this.permissionEvaluator(meta, permReq)
          : evaluatePermission(permReq, this.config.allowedTools);
        if (!decision.allowed) {
          throw new Error(`Read permission denied: ${decision.reason}`);
        }

        const baseReal = await realpath(meta.cwd);
        const rawTarget = params.path?.trim() ?? '';
        if (!rawTarget || rawTarget.includes('\0')) {
          throw new Error('Invalid file path');
        }
        const resolved = path.isAbsolute(rawTarget)
          ? path.resolve(rawTarget)
          : path.resolve(baseReal, rawTarget);
        const targetReal = await realpath(resolved);
        if (!isPathWithinBase(baseReal, targetReal)) {
          throw new Error('Path escapes session workspace');
        }
        const st = await stat(targetReal);
        if (!st.isFile()) {
          throw new Error('Target path is not a regular file');
        }
        if (st.size > MAX_ACP_READ_FILE_BYTES) {
          throw new Error(`File exceeds ${MAX_ACP_READ_FILE_BYTES} byte read limit`);
        }
        const fileText = await readFile(targetReal, 'utf8');
        const rawText = meta.sanitizeText?.(fileText) ?? fileText;
        if (params.line != null || params.limit != null) {
          const allLines = rawText.split(/\r?\n/u);
          const startLine = Math.max(1, Math.trunc(params.line ?? 1));
          const lineCount = params.limit != null ? Math.max(1, Math.trunc(params.limit)) : allLines.length;
          return { content: allLines.slice(startLine - 1, startLine - 1 + lineCount).join('\n') };
        }
        return { content: rawText };
      })
      .onNotification('session/update', ({ params }) => {
        this.handleSessionUpdate(params);
      });

    const stream = ndJsonStream(
      Writable.toWeb(child.stdin) as unknown as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
    );
    const connection = app.connect(stream);
    this.connection = connection;

    child.once('error', () => connection.close(new Error('ACP process could not start')));
    child.once('close', (code, signal) => {
      if (this.child === child) this.child = undefined;
      if (this.connection === connection) {
        this.connection = undefined;
        this.liveSessions.clear();
        this.sessionMeta.clear();
        this.activeModelSettings = undefined;
        this.activeGlobalSkills = undefined;
        this.runtimeState = this.stopped ? 'idle' : 'error';
        this.emitRuntimeState();
        if (!this.stopped) {
          process.stderr.write(`[susuro:acp] agent exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})\n`);
        }
      }
    });

    const initResult = await connection.agent.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: buildClientCapabilities([...config.allowedTools, ...extraTools]),
      clientInfo: { name: 'susuro', version: '0.4.0' },
    }, { cancellationSignal: AbortSignal.timeout(config.requestTimeoutMs), stopWaitingOnCancel: true });
    this.supportsCloseSession = Boolean(initResult.agentCapabilities?.sessionCapabilities?.close);
    this.activeModelSettings = modelSettings;
    this.activeGlobalSkills = globalSkills;
    this.runtimeState = 'ready';
    this.emitRuntimeState();
    process.stderr.write(`[susuro:acp] connected (${config.preset})\n`);
    return connection;
  }

  private handleSessionUpdate(notification: SessionNotification): void {
    const update = notification.update;
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      this.recordToolCallUpdateMeta(notification.sessionId, {
        toolCallId: update.toolCallId,
        title: update.title,
        name: update.name,
        kind: update.kind,
        rawInput: update.rawInput,
      });
    }

    const tracker = this.turns.get(notification.sessionId);
    if (!tracker) return;

    if (update.sessionUpdate === 'agent_message_chunk') {
      if (update.content.type === 'text' && update.content.text) {
        tracker.chunks.push(update.content.text);
        tracker.callbacks?.onTextChunk?.(update.content.text);
      }
      return;
    }

    if (update.sessionUpdate === 'tool_call') {
      const record: AcpToolCallInfo = {
        toolCallId: update.toolCallId,
        title: update.title,
        kind: update.kind,
        status: update.status ?? 'pending',
      };
      tracker.toolCalls.set(update.toolCallId, record);
      tracker.callbacks?.onToolCall?.(record);
      return;
    }

    if (update.sessionUpdate === 'tool_call_update') {
      const existing = tracker.toolCalls.get(update.toolCallId);
      const record: AcpToolCallInfo = {
        toolCallId: update.toolCallId,
        title: update.title ?? existing?.title ?? update.name ?? 'tool',
        kind: update.kind ?? existing?.kind,
        status: update.status ?? existing?.status ?? 'in_progress',
      };
      tracker.toolCalls.set(update.toolCallId, record);
      tracker.callbacks?.onToolCall?.(record);
    }
  }

  async createSession(options?: AcpSessionCreateOptions): Promise<AcpSessionHandle> {
    for (;;) {
      while (this.queuedReload) await this.waitForReload();
      this.activeOperations += 1;
      let handle: AcpSessionHandle | undefined;
      try {
        handle = await this.openSession(options);
      } catch (error) {
        if (!this.queuedReload) throw error;
      } finally {
        this.finishOperation();
      }
      if (handle && !this.queuedReload) return handle;
      if (handle && this.queuedReload) {
        this.liveSessions.delete(handle.sessionId);
        this.sessionMeta.delete(handle.sessionId);
        void this.cancelSession(handle.sessionId).catch(() => {});
      }
    }
  }

  private async openSession(options?: AcpSessionCreateOptions): Promise<AcpSessionHandle> {
    const config = this.config;
    const connection = await this.ensureConnected();
    const cwd = path.resolve(options?.cwd ?? config.cwd);
    const mcpServers: McpServer[] = (options?.mcpServers ?? []).map(srv => ({
      type: 'http',
      name: srv.name,
      url: srv.url,
      headers: srv.headers.map(h => ({ name: h.name, value: h.value })),
    }));
    const requestOptions = { cancellationSignal: AbortSignal.timeout(config.requestTimeoutMs), stopWaitingOnCancel: true };
    const response = await connection.agent.request('session/new', { cwd, mcpServers }, requestOptions).catch(error => {
      const reason = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[susuro:acp] session/new failed: ${reason.slice(0, 240)}\n`);
      throw new Error('ACP session could not be created. Check the model and Provider configuration.');
    });
    const { sessionId } = response;
    const initialConfigOptions = response.configOptions ?? [];
    const defaults = this.activeModelSettings;
    if (defaults) {
      const model = initialConfigOptions.find(option => option.id === 'model')?.currentValue;
      const effort = initialConfigOptions.find(option => option.id === 'reasoning_effort')?.currentValue;
      if ((typeof model === 'string' && model !== defaults.model) ||
          (typeof effort === 'string' && effort !== defaults.reasoning_effort)) {
        this.activeModelSettings = {
          ...defaults,
          ...(typeof model === 'string' ? { model } : {}),
          ...(typeof effort === 'string' ? { reasoning_effort: effort } : {}),
        };
        this.emitRuntimeState();
      }
    }
    this.liveSessions.add(sessionId);

    if (options?.scopeId) {
      this.sessionMeta.set(sessionId, { scopeId: options.scopeId, cwd, sanitizeText: options.sanitizeText });
    }

    try {
      const targetMode = options?.initialMode ?? config.initialMode;
      if (
        targetMode &&
        response.modes?.availableModes.some(mode => mode.id === targetMode) &&
        response.modes.currentModeId !== targetMode
      ) {
        await connection.agent.request('session/set_mode', { sessionId, modeId: targetMode }, requestOptions).catch(() => {
          throw new Error('ACP session mode could not be set.');
        });
      }

      let sessionOptions = initialConfigOptions;
      if (options?.model) {
        sessionOptions = await this.setSessionOption(connection, sessionId, sessionOptions, 'model', options.model, requestOptions);
      }
      if (options?.reasoningEffort) {
        await this.setSessionOption(connection, sessionId, sessionOptions, 'reasoning_effort', options.reasoningEffort, requestOptions);
      }
    } catch (error) {
      await this.closeSession(sessionId);
      throw error;
    }

    return { sessionId };
  }

  private async setSessionOption(
    connection: ClientConnection,
    sessionId: string,
    options: readonly SessionConfigOption[],
    configId: 'model' | 'reasoning_effort',
    value: string,
    requestOptions: { cancellationSignal: AbortSignal; stopWaitingOnCancel: boolean },
  ): Promise<SessionConfigOption[]> {
    const option = options.find(option => option.id === configId && option.type === 'select');
    if (option?.currentValue === value) return [...options];
    const unavailable = new Error(configId === 'model'
      ? 'Group model is unavailable for the active Provider.'
      : 'Group reasoning effort is unavailable for the selected model.');
    if (!option) throw unavailable;

    const result = await connection.agent.request('session/set_config_option', { sessionId, configId, value }, requestOptions)
      .catch(() => { throw unavailable; });
    if (result.configOptions.find(option => option.id === configId)?.currentValue !== value) throw unavailable;
    return result.configOptions;
  }

  async promptSession(
    sessionId: string,
    text: string,
    callbacks?: AcpPromptCallbacks,
    signal?: AbortSignal,
    images?: readonly AcpPromptImage[],
  ): Promise<AcpPromptResult> {
    const promptSignal = signal ?? AbortSignal.timeout(this.config.requestTimeoutMs);
    promptSignal.throwIfAborted();
    const connection = this.connection;
    if (!connection || !this.hasSession(sessionId)) throw new Error('ACP session is no longer active.');
    if (this.queuedReload) throw new Error('ACP configuration is being reloaded.');
    const tracker: ActiveTurnTracker = {
      chunks: [],
      toolCalls: new Map(),
      callbacks,
    };
    this.activeOperations += 1;
    this.turns.set(sessionId, tracker);
    this.emitRuntimeState();

    const prompt: ContentBlock[] = [{ type: 'text', text }];
    if (images && images.length > 0) {
      for (const img of images) {
        prompt.push({ type: 'image', data: img.data, mimeType: img.mimeType });
      }
    }

    try {
      const response = await connection.agent.request(
        'session/prompt',
        {
          sessionId,
          prompt,
        },
        { cancellationSignal: promptSignal, stopWaitingOnCancel: true },
      );
      return {
        outputText: tracker.chunks.join('').trim(),
        stopReason: response.stopReason,
        toolCalls: [...tracker.toolCalls.values()],
      };
    } catch {
      promptSignal.throwIfAborted();
      throw new Error('ACP prompt failed. Check the active model and Provider connectivity.');
    } finally {
      this.turns.delete(sessionId);
      this.finishOperation();
      this.emitRuntimeState();
    }
  }

  async cancelSession(sessionId: string): Promise<void> {
    const connection = this.connection;
    if (!connection || connection.signal.aborted) return;
    try {
      await connection.agent.notify('session/cancel', { sessionId });
    } catch {
      // Best-effort cancellation.
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    this.sessionMeta.delete(sessionId);
    const wasLive = this.liveSessions.delete(sessionId);
    if (!wasLive) return;
    if (!this.supportsCloseSession) return;
    const connection = this.connection;
    if (!connection || connection.signal.aborted) return;
    try {
      await connection.agent.request('session/close', { sessionId }, {
        cancellationSignal: AbortSignal.timeout(this.config.requestTimeoutMs),
        stopWaitingOnCancel: true,
      });
    } catch {
      // Ignore if session already closed or agent does not support close.
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.turns.clear();
    if (!this.reloading && this.queuedReload) {
      this.queuedReload.reject(new Error('ACP client is stopped'));
      this.queuedReload = undefined;
    }
    await this.recycleConnection();
    this.runtimeState = 'idle';
    this.emitRuntimeState();
  }
}
