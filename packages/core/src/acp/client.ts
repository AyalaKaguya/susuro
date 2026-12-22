import type { NativeToolPolicy } from '../infra/permission/tool-groups.js';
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
  RequestError,
  type ClientConnection,
  type ContentBlock,
  type McpServer,
  type RequestPermissionRequest,
  type SessionConfigOption,
  type SessionModeState,
  type SessionNotification,
  type ListSessionsResponse,
  type StopReason,
  type ToolCallStatus,
  type ToolKind,
} from '@agentclientprotocol/sdk/unstable';
import type { AcpConfig, ReasoningEffort } from '../config.js';
import type { ActorIdentity } from '../infra/permission/types.js';
import { prepareCodexRuntime, type ResolvedAcpModelSettings } from './codex-home.js';
import { buildClientCapabilities, evaluatePermission, type PermissionDecision } from './policy.js';

export interface AcpToolCallInfo {
  readonly toolCallId: string;
  readonly title: string;
  readonly name?: string;
  readonly kind?: ToolKind;
  readonly status: ToolCallStatus;
  readonly rawInput?: unknown;
  readonly rawOutput?: unknown;
  readonly content?: unknown;
}

export interface AcpCapabilitiesInfo {
  readonly loadSession: boolean;
  readonly listSessions: boolean;
  readonly forkSession: boolean;
  readonly resumeSession: boolean;
  readonly closeSession: boolean;
}

export interface AcpLoadSessionOptions {
  readonly sessionId: string;
  readonly cwd: string;
  readonly scopeId?: string;
  readonly sanitizeText?: (text: string) => string;
  readonly mcpServers?: readonly AcpMcpServerDeclaration[];
  readonly readOnlySandbox?: boolean;
  readonly closeAfterReplay?: boolean;
}

export interface AcpForkSessionOptions {
  readonly sessionId: string;
  readonly cwd: string;
  readonly cursorId?: string;
  readonly scopeId?: string;
  readonly initialMode?: string;
  readonly sanitizeText?: (text: string) => string;
  readonly mcpServers?: readonly AcpMcpServerDeclaration[];
  readonly readOnlySandbox?: boolean;
  readonly model?: string;
  readonly reasoningEffort?: Exclude<ReasoningEffort, 'inherit'>;
}

export interface AcpLoadedSessionResult {
  readonly sessionId: string;
  readonly notifications: readonly SessionNotification[];
  readonly configOptions: readonly SessionConfigOption[];
  readonly modes?: SessionModeState;
}

export interface AcpForkedSessionResult {
  readonly sessionId: string;
  readonly configOptions: readonly SessionConfigOption[];
  readonly modes?: SessionModeState;
}

export type AcpObservedEvent =
  | {
      readonly kind: 'session_created';
      readonly ts: number;
      readonly sessionId: string;
      readonly scopeId?: string;
      readonly cwd?: string;
      readonly parentSessionId?: string;
      readonly forkCursorId?: string;
      readonly model?: string;
      readonly reasoningEffort?: string;
      readonly mode?: string;
    }
  | {
      readonly kind: 'session_closed';
      readonly ts: number;
      readonly sessionId: string;
      readonly scopeId?: string;
    }
  | {
      readonly kind: 'prompt_started';
      readonly ts: number;
      readonly sessionId: string;
      readonly scopeId?: string;
      readonly turnId: string;
      readonly text: string;
      readonly imageCount: number;
    }
  | {
      readonly kind: 'prompt_finished';
      readonly ts: number;
      readonly sessionId: string;
      readonly scopeId?: string;
      readonly turnId: string;
      readonly stopReason?: StopReason;
      readonly outputText?: string;
      readonly error?: string;
      readonly durationMs: number;
    }
  | {
      readonly kind: 'session_update';
      readonly ts: number;
      readonly sessionId: string;
      readonly scopeId?: string;
      readonly turnId?: string;
      readonly notification: SessionNotification;
    }
  | {
      readonly kind: 'permission_decision';
      readonly ts: number;
      readonly sessionId: string;
      readonly scopeId?: string;
      readonly turnId?: string;
      readonly toolCallId: string;
      readonly toolName?: string;
      readonly title?: string;
      readonly rawInput?: unknown;
      readonly allowed: boolean;
      readonly reason: string;
    };

export interface AcpPromptCallbacks {
  onTextChunk?: (chunk: string) => void;
  onToolCall?: (toolCall: AcpToolCallInfo) => void;
}

export interface AcpPromptOptions extends AcpPromptCallbacks {
  /** Trusted application context for this turn. Never populate from message text. */
  readonly turnInstructions?: string;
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
  /** Host policy for the adapter. Never sent to the MCP endpoint. */
  readonly nativeTools?: NativeToolPolicy;
  readonly type: 'http';
  readonly name: string;
  readonly url: string;
  readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

export interface AcpSessionCreateOptions {
  readonly cwd?: string;
  readonly initialMode?: string;
  readonly systemPrompt?: string;
  readonly scopeId?: string;
  readonly sanitizeText?: (text: string) => string;
  readonly mcpServers?: readonly AcpMcpServerDeclaration[];
  readonly readOnlySandbox?: boolean;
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
  isSessionBusy?(sessionId: string): boolean;
  waitForReload?(): Promise<void>;
  setSessionActor?(sessionId: string, actor: ActorIdentity | undefined): void;
  /** Reconnect the tool catalog on the same idle thread. False means unsupported. */
  refreshSessionTools?(sessionId: string, servers: readonly AcpMcpServerDeclaration[]): Promise<boolean>;
  addObserver?(listener: (event: AcpObservedEvent) => void): () => void;
  getCapabilities?(): AcpCapabilitiesInfo;
  listSessions?(options?: { readonly cwd?: string; readonly cursor?: string }): Promise<ListSessionsResponse>;
  loadSession?(options: AcpLoadSessionOptions): Promise<AcpLoadedSessionResult>;
  resumeSession?(options: Omit<AcpLoadSessionOptions, 'closeAfterReplay'>): Promise<AcpForkedSessionResult>;
  forkSession?(options: AcpForkSessionOptions): Promise<AcpForkedSessionResult>;
  setSessionConfig?(sessionId: string, configId: 'model' | 'reasoning_effort' | string, value: string): Promise<readonly SessionConfigOption[]>;
  setSessionMode?(sessionId: string, modeId: string): Promise<void>;
  getSessionConfigOptions?(sessionId: string): readonly SessionConfigOption[] | undefined;
  getSessionModes?(sessionId: string): SessionModeState | undefined;
  getSessionCompactionCount?(sessionId: string): number;
  promptSession(
    sessionId: string,
    text: string,
    options?: AcpPromptOptions,
    signal?: AbortSignal,
    images?: readonly AcpPromptImage[],
    explicitTurnId?: string,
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
const READ_ONLY_SANDBOX_TOOLS = ['read', 'search', 'think', 'mcp:susuro_chat'] as const;
const WORKSPACE_WRITE_TOOLS = new Set([
  'execute', 'terminal', 'shell', 'edit', 'delete', 'move', 'fs/write_text_file', 'terminal/create',
]);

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

function evaluateSandboxPermission(request: RequestPermissionRequest): PermissionDecision {
  const { toolCall } = request;
  const { toolCallId, kind, name, title, rawInput } = toolCall;
  const input = rawInput && typeof rawInput === 'object' ? rawInput as Record<string, unknown> : undefined;
  const mcpLabels = [name, title].map(label => {
    const match = label?.trim().match(/^mcp(?:\.([a-z0-9_-]+)\.|__([a-z0-9_-]+)__|:([a-z0-9_-]+)$)/iu);
    return match?.[1] ?? match?.[2] ?? match?.[3];
  });
  const servers = [input?.server, input?.serverName, ...mcpLabels]
    .filter(hasNonEmptyString)
    .map(server => server.trim().toLowerCase());
  const server = servers.find(server => server !== 'susuro_chat') ?? servers[0];
  // Codex reports MCP calls as execute. Use the server identity before matching native tool kinds.
  const nativeWrite = [kind, name, title].find(label => label && WORKSPACE_WRITE_TOOLS.has(label.trim().toLowerCase()));
  const sandboxToolCall = server
    ? { toolCallId, name: `mcp:${server}` }
    : nativeWrite ? { toolCallId, name: nativeWrite } : toolCall;
  const decision = evaluatePermission({ ...request, toolCall: sandboxToolCall }, READ_ONLY_SANDBOX_TOOLS);
  return decision.allowed ? decision : { ...decision, reason: 'Read-only sandbox policy' };
}

interface ActiveTurnTracker {
  readonly turnId: string;
  readonly startedAt: number;
  chunks: string[];
  toolCalls: Map<string, AcpToolCallInfo>;
  callbacks?: AcpPromptCallbacks;
}

interface AcpSessionMeta {
  readonly scopeId?: string;
  readonly cwd?: string;
  readonly sanitizeText?: (text: string) => string;
  readonly readOnlySandbox?: boolean;
  actor?: ActorIdentity;
  legacySystemPrompt?: string;
  completedCompactions?: Set<string>;
}

type SessionLoadKind = 'replay' | 'resume' | 'refreshMcp';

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
  private readonly sessionMeta = new Map<string, AcpSessionMeta>();
  private readonly sessionConfigs = new Map<string, readonly SessionConfigOption[]>();
  private readonly sessionModes = new Map<string, SessionModeState>();
  private readonly toolCallMeta = new Map<string, CachedToolCallMeta>();
  private readonly replayingSessions = new Map<string, SessionNotification[]>();
  private readonly activeLoads = new Map<string, Promise<AcpLoadedSessionResult>>();
  private readonly observers = new Set<(event: AcpObservedEvent) => void>();
  private stopped = false;
  private supportsCloseSession = true;
  private supportsSystemPrompt = false;
  private supportsChatExtension = false;
  private supportsNativeTools = false;
  private capabilities: AcpCapabilitiesInfo = {
    loadSession: false,
    listSessions: false,
    forkSession: false,
    resumeSession: false,
    closeSession: true,
  };
  private desiredFeatureSignature: string;
  private reloadRevision = 0;
  private queuedReload: PendingReload | undefined;
  private reloading = false;
  private activeOperations = 0;
  private turnSeq = 0;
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
    if (meta?.scopeId) {
      meta.actor = actor;
    } else if (actor) {
      this.sessionMeta.set(sessionId, { ...meta, scopeId: actor.scopeId, actor });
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

  addObserver(listener: (event: AcpObservedEvent) => void): () => void {
    this.observers.add(listener);
    return () => {
      this.observers.delete(listener);
    };
  }

  private emitObserved(event: AcpObservedEvent): void {
    if (this.observers.size === 0) return;
    for (const listener of this.observers) {
      try {
        listener(event);
      } catch {
        // Never allow telemetry observers to interfere with ACP execution.
      }
    }
  }

  getCapabilities(): AcpCapabilitiesInfo {
    return this.capabilities;
  }

  getSessionConfigOptions(sessionId: string): readonly SessionConfigOption[] | undefined {
    return this.sessionConfigs.get(sessionId);
  }

  getSessionModes(sessionId: string): SessionModeState | undefined {
    return this.sessionModes.get(sessionId);
  }

  getSessionCompactionCount(sessionId: string): number {
    return this.sessionMeta.get(sessionId)?.completedCompactions?.size ?? 0;
  }

  isSessionBusy(sessionId: string): boolean {
    return this.turns.has(sessionId);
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

  private updateSessionMeta(
    sessionId: string,
    cwd: string,
    options?: Pick<AcpSessionCreateOptions, 'scopeId' | 'sanitizeText' | 'readOnlySandbox'>,
  ): void {
    const existing = this.sessionMeta.get(sessionId);
    const scopeId = options?.scopeId ?? existing?.scopeId;
    const readOnlySandbox = options?.readOnlySandbox ?? existing?.readOnlySandbox;
    if (scopeId || readOnlySandbox) {
      this.sessionMeta.set(sessionId, {
        ...existing,
        scopeId,
        cwd,
        sanitizeText: options?.sanitizeText ?? existing?.sanitizeText,
        readOnlySandbox,
      });
    }
  }

  private resolveSessionMeta(sessionId: string): AcpSessionMeta | undefined {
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

  private clearConnectionSessions(): void {
    const closingSessions = [...this.liveSessions].map(sessionId => ({
      sessionId,
      scopeId: this.resolveSessionMeta(sessionId)?.scopeId,
    }));
    this.toolCallMeta.clear();
    this.sessionMeta.clear();
    this.sessionConfigs.clear();
    this.sessionModes.clear();
    this.replayingSessions.clear();
    this.liveSessions.clear();
    for (const session of closingSessions) {
      this.emitObserved({ kind: 'session_closed', ts: Date.now(), ...session });
    }
  }

  private async recycleConnection(): Promise<void> {
    this.activeModelSettings = undefined;
    this.activeGlobalSkills = undefined;
    const connection = this.connection;
    this.connection = undefined;
    const child = this.child;
    this.child = undefined;
    this.clearConnectionSessions();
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
        const roleDecision = this.permissionEvaluator && meta?.scopeId
          ? this.permissionEvaluator({ scopeId: meta.scopeId, actor: meta.actor }, enriched)
          : evaluatePermission(enriched, this.config.allowedTools);
        const sandboxDecision = meta?.readOnlySandbox ? evaluateSandboxPermission(enriched) : undefined;
        const decision = sandboxDecision?.allowed === false ? sandboxDecision : roleDecision;
        this.emitObserved({
          kind: 'permission_decision',
          ts: Date.now(),
          sessionId: params.sessionId,
          scopeId: meta?.scopeId,
          turnId: this.turns.get(params.sessionId)?.turnId,
          toolCallId: params.toolCall.toolCallId,
          toolName: enriched.toolCall.name ?? undefined,
          title: enriched.toolCall.title ?? undefined,
          rawInput: enriched.toolCall.rawInput,
          allowed: decision.allowed,
          reason: decision.reason,
        });
        if (!decision.allowed) {
          process.stderr.write('[susuro:acp] denied tool permission\n');
        }
        return decision.response;
      })
      .onRequest('fs/read_text_file', async ({ params }) => {
        const meta = this.resolveSessionMeta(params.sessionId);
        if (!meta?.cwd || !meta.scopeId) {
          throw new Error('Workspace root unavailable for fs/read_text_file');
        }
        const context = { scopeId: meta.scopeId, actor: meta.actor };
        const toolCallId = `fs-read:${Date.now()}`;
        const permReq: RequestPermissionRequest = {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId,
            kind: 'read',
            title: 'Read file',
            rawInput: { path: params.path },
          },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        };
        if (this.options?.canReadWorkspace && !this.options.canReadWorkspace(context)) {
          this.emitObserved({
            kind: 'permission_decision',
            ts: Date.now(),
            sessionId: params.sessionId,
            scopeId: meta.scopeId,
            turnId: this.turns.get(params.sessionId)?.turnId,
            toolCallId,
            toolName: 'fs/read_text_file',
            title: 'Read file',
            rawInput: { path: params.path },
            allowed: false,
            reason: 'sandbox_none',
          });
          throw new Error('Read permission denied: sandbox_none');
        }
        const decision = this.permissionEvaluator
          ? this.permissionEvaluator(context, permReq)
          : evaluatePermission(permReq, this.config.allowedTools);
        this.emitObserved({
          kind: 'permission_decision',
          ts: Date.now(),
          sessionId: params.sessionId,
          scopeId: meta.scopeId,
          turnId: this.turns.get(params.sessionId)?.turnId,
          toolCallId,
          toolName: 'fs/read_text_file',
          title: 'Read file',
          rawInput: { path: params.path },
          allowed: decision.allowed,
          reason: decision.reason,
        });
        if (!decision.allowed) {
          throw new Error('Read permission denied');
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
      .onRequest('fs/write_text_file', ({ params }) => {
        if (this.resolveSessionMeta(params.sessionId)?.readOnlySandbox) {
          throw RequestError.invalidRequest(undefined, 'File writes are denied in a read-only sandbox');
        }
        throw RequestError.methodNotFound('fs/write_text_file');
      })
      .onRequest('terminal/create', ({ params }) => {
        if (this.resolveSessionMeta(params.sessionId)?.readOnlySandbox) {
          throw RequestError.invalidRequest(undefined, 'Terminal creation is denied in a read-only sandbox');
        }
        throw RequestError.methodNotFound('terminal/create');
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
        this.clearConnectionSessions();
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
    const sessionCaps = initResult.agentCapabilities?.sessionCapabilities;
    this.supportsCloseSession = Boolean(sessionCaps?.close);
    this.supportsSystemPrompt = Boolean(sessionCaps?.systemPrompt);
    this.supportsNativeTools = initResult.agentCapabilities?._meta?.['susuro/nativeTools'] === 1;
    this.supportsChatExtension = initResult.agentCapabilities?._meta?.['susuro/chat'] === 1;
    this.capabilities = {
      loadSession: Boolean(initResult.agentCapabilities?.loadSession),
      listSessions: Boolean(sessionCaps?.list),
      forkSession: Boolean(sessionCaps?.fork),
      resumeSession: Boolean(sessionCaps?.resume),
      closeSession: this.supportsCloseSession,
    };
    this.activeModelSettings = modelSettings;
    this.activeGlobalSkills = globalSkills;
    this.runtimeState = 'ready';
    this.emitRuntimeState();
    process.stderr.write(`[susuro:acp] connected (${config.preset})\n`);
    return connection;
  }

  private handleSessionUpdate(notification: SessionNotification): void {
    const replayBuffer = this.replayingSessions.get(notification.sessionId);
    if (replayBuffer) {
      replayBuffer.push(notification);
      return;
    }

    const update = notification.update;
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      this.recordToolCallUpdateMeta(notification.sessionId, {
        toolCallId: update.toolCallId,
        title: update.title,
        name: update.name,
        kind: update.kind,
        rawInput: update.rawInput,
      });
    } else if (update.sessionUpdate === 'compaction_update' && update.status === 'completed' && this.liveSessions.has(notification.sessionId)) {
      // ACP may patch the same completed compaction more than once.
      const meta = this.sessionMeta.get(notification.sessionId) ?? {};
      (meta.completedCompactions ??= new Set()).add(update.compactionId);
      this.sessionMeta.set(notification.sessionId, meta);
    } else if (update.sessionUpdate === 'config_option_update' && this.liveSessions.has(notification.sessionId) && Array.isArray(update.configOptions)) {
      this.sessionConfigs.set(notification.sessionId, update.configOptions);
    } else if (update.sessionUpdate === 'current_mode_update' && typeof update.currentModeId === 'string') {
      const existingModes = this.sessionModes.get(notification.sessionId);
      if (existingModes) {
        this.sessionModes.set(notification.sessionId, {
          ...existingModes,
          currentModeId: update.currentModeId,
        });
      }
    }

    const meta = this.resolveSessionMeta(notification.sessionId);
    const tracker = this.turns.get(notification.sessionId);
    this.emitObserved({
      kind: 'session_update',
      ts: Date.now(),
      sessionId: notification.sessionId,
      scopeId: meta?.scopeId,
      turnId: tracker?.turnId,
      notification,
    });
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
        ...(update.name ? { name: update.name } : {}),
        kind: update.kind,
        status: update.status ?? 'pending',
        ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
        ...(update.rawOutput !== undefined ? { rawOutput: update.rawOutput } : {}),
        ...(update.content !== undefined ? { content: update.content } : {}),
      };
      tracker.toolCalls.set(update.toolCallId, record);
      tracker.callbacks?.onToolCall?.(record);
      return;
    }

    if (update.sessionUpdate === 'tool_call_update') {
      const existing = tracker.toolCalls.get(update.toolCallId);
      const nextName = update.name ?? existing?.name;
      const nextRawInput = update.rawInput !== undefined ? update.rawInput : existing?.rawInput;
      const nextRawOutput = update.rawOutput !== undefined ? update.rawOutput : existing?.rawOutput;
      const nextContent = update.content !== undefined ? update.content : existing?.content;
      const record: AcpToolCallInfo = {
        toolCallId: update.toolCallId,
        title: update.title ?? existing?.title ?? update.name ?? 'tool',
        ...(nextName ? { name: nextName } : {}),
        kind: update.kind ?? existing?.kind,
        status: update.status ?? existing?.status ?? 'in_progress',
        ...(nextRawInput !== undefined ? { rawInput: nextRawInput } : {}),
        ...(nextRawOutput !== undefined ? { rawOutput: nextRawOutput } : {}),
        ...(nextContent !== undefined ? { content: nextContent } : {}),
      };
      tracker.toolCalls.set(update.toolCallId, record);
      tracker.callbacks?.onToolCall?.(record);
    }
  }

  private chatMetadata(servers?: readonly AcpMcpServerDeclaration[], refresh = false) {
    const policy = servers?.find(s => s.name === 'susuro_chat')?.nativeTools;
    const builtin = this.config.preset === 'codex' && !this.config.command;
    if (policy && builtin && !this.supportsNativeTools) {
      throw new Error('Missing Codex ACP role policy support. Reinstall the locked pnpm dependencies.');
    }
    return {
      ...(refresh ? { 'susuro/refreshMcp': true } : {}),
      ...(policy && builtin ? { 'susuro/nativeTools': policy } : {}),
    };
  }

  private toSdkMcpServers(servers?: readonly AcpMcpServerDeclaration[]): McpServer[] {
    return (servers ?? []).map(srv => ({
      type: 'http',
      name: srv.name,
      url: srv.url,
      headers: srv.headers.map(h => ({ name: h.name, value: h.value })),
    }));
  }

  private async configureOpenedSession(
    connection: ClientConnection,
    sessionId: string,
    initialModes: SessionModeState | null | undefined,
    initialConfigOptions: readonly SessionConfigOption[] | null | undefined,
    options: {
      readonly initialMode?: string;
      readonly model?: string;
      readonly reasoningEffort?: Exclude<ReasoningEffort, 'inherit'>;
    },
    requestOptions: { cancellationSignal: AbortSignal; stopWaitingOnCancel: boolean },
  ): Promise<{ readonly configOptions: readonly SessionConfigOption[]; readonly modes?: SessionModeState }> {
    let modes = initialModes ?? undefined;
    if (modes) {
      this.sessionModes.set(sessionId, modes);
    }
    const targetMode = options.initialMode;
    if (
      targetMode &&
      modes?.availableModes.some(mode => mode.id === targetMode) &&
      modes.currentModeId !== targetMode
    ) {
      await connection.agent.request('session/set_mode', { sessionId, modeId: targetMode }, requestOptions).catch(() => {
        throw new Error('ACP session mode could not be set.');
      });
      modes = { ...modes, currentModeId: targetMode };
      this.sessionModes.set(sessionId, modes);
    }

    let sessionOptions: readonly SessionConfigOption[] = initialConfigOptions ?? [];
    this.sessionConfigs.set(sessionId, sessionOptions);
    if (options.model) {
      sessionOptions = await this.setSessionOption(connection, sessionId, sessionOptions, 'model', options.model, requestOptions);
      this.sessionConfigs.set(sessionId, sessionOptions);
    }
    if (options.reasoningEffort) {
      sessionOptions = await this.setSessionOption(connection, sessionId, sessionOptions, 'reasoning_effort', options.reasoningEffort, requestOptions);
      this.sessionConfigs.set(sessionId, sessionOptions);
    }
    return { configOptions: sessionOptions, modes };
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
    const mcpServers = this.toSdkMcpServers(options?.mcpServers);
    const requestOptions = { cancellationSignal: AbortSignal.timeout(config.requestTimeoutMs), stopWaitingOnCancel: true };
    const systemPrompt = options?.systemPrompt?.trim();
    if (systemPrompt && config.preset === 'codex' && !config.command
        && (!this.supportsSystemPrompt || !this.supportsChatExtension)) {
      throw new Error('Built-in Codex ACP chat support is missing. Reinstall the locked pnpm dependencies.');
    }
    const response = await connection.agent.request('session/new', {
      cwd, mcpServers,
      _meta: this.chatMetadata(options?.mcpServers),
      ...(systemPrompt && this.supportsSystemPrompt ? {
        systemPrompt: { mode: 'append', content: [{ type: 'text', text: systemPrompt }] },
      } : {}),
    }, requestOptions).catch(error => {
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
    this.updateSessionMeta(sessionId, cwd, options);
    if (systemPrompt && !this.supportsSystemPrompt) {
      // Legacy custom ACP agents only accept text. Keep the compatibility prefix out of observers.
      this.sessionMeta.set(sessionId, { ...this.sessionMeta.get(sessionId), legacySystemPrompt: systemPrompt });
    }

    let configured;
    try {
      configured = await this.configureOpenedSession(
        connection,
        sessionId,
        response.modes,
        initialConfigOptions,
        {
          initialMode: options?.initialMode ?? config.initialMode,
          model: options?.model,
          reasoningEffort: options?.reasoningEffort,
        },
        requestOptions,
      );
    } catch (error) {
      await this.closeSession(sessionId);
      throw error;
    }

    const activeModel = configured.configOptions.find(opt => opt.id === 'model')?.currentValue;
    const activeEffort = configured.configOptions.find(opt => opt.id === 'reasoning_effort')?.currentValue;
    this.emitObserved({
      kind: 'session_created',
      ts: Date.now(),
      sessionId,
      scopeId: options?.scopeId,
      cwd,
      ...(typeof activeModel === 'string' ? { model: activeModel } : {}),
      ...(typeof activeEffort === 'string' ? { reasoningEffort: activeEffort } : {}),
      ...(configured.modes?.currentModeId ? { mode: configured.modes.currentModeId } : {}),
    });

    return { sessionId };
  }

  async listSessions(options?: { readonly cwd?: string; readonly cursor?: string }): Promise<ListSessionsResponse> {
    while (this.queuedReload) await this.waitForReload();
    this.activeOperations += 1;
    try {
      const connection = await this.ensureConnected();
      const requestOptions = { cancellationSignal: AbortSignal.timeout(this.config.requestTimeoutMs), stopWaitingOnCancel: true };
      return await connection.agent.request('session/list', {
        ...(options?.cwd ? { cwd: path.resolve(options.cwd) } : {}),
        ...(options?.cursor ? { cursor: options.cursor } : {}),
      }, requestOptions);
    } finally {
      this.finishOperation();
    }
  }

  async loadSession(options: AcpLoadSessionOptions): Promise<AcpLoadedSessionResult> {
    if (this.turns.has(options.sessionId)) {
      throw new Error('Cannot load an active busy session');
    }
    return await this.queueSessionLoad(options, 'replay');
  }

  async resumeSession(options: Omit<AcpLoadSessionOptions, 'closeAfterReplay'>): Promise<AcpForkedSessionResult> {
    const { sessionId, configOptions, modes } = await this.queueSessionLoad(options, 'resume');
    return { sessionId, configOptions, ...(modes ? { modes } : {}) };
  }

  async refreshSessionTools(sessionId: string, mcpServers: readonly AcpMcpServerDeclaration[]): Promise<boolean> {
    if (!this.supportsChatExtension || !this.capabilities.resumeSession) return false;
    const cwd = this.sessionMeta.get(sessionId)?.cwd;
    if (!cwd || !this.hasSession(sessionId)) throw new Error('ACP session is no longer active.');
    await this.queueSessionLoad({ sessionId, cwd, mcpServers }, 'refreshMcp');
    return true;
  }

  private async queueSessionLoad(options: AcpLoadSessionOptions, kind: SessionLoadKind): Promise<AcpLoadedSessionResult> {
    const { sessionId } = options;
    // A history replay and a resume can carry different MCP declarations for the same session.
    const previous = this.activeLoads.get(sessionId);
    const load = () => this.restoreSession(options, kind);
    const pending = previous ? previous.then(load, load) : Promise.resolve().then(load);
    this.activeLoads.set(sessionId, pending);
    try {
      return await pending;
    } finally {
      if (this.activeLoads.get(sessionId) === pending) this.activeLoads.delete(sessionId);
    }
  }

  private async restoreSession(options: AcpLoadSessionOptions, kind: SessionLoadKind): Promise<AcpLoadedSessionResult> {
    const { sessionId } = options;
    while (this.queuedReload) await this.waitForReload();
    if (kind === 'refreshMcp' && !this.hasSession(sessionId)) throw new Error('ACP session is no longer active.');
    if (kind === 'resume' && this.hasSession(sessionId)) {
      this.updateSessionMeta(sessionId, this.sessionMeta.get(sessionId)?.cwd ?? path.resolve(options.cwd), options);
      const modes = this.sessionModes.get(sessionId);
      return {
        sessionId,
        notifications: [],
        configOptions: this.sessionConfigs.get(sessionId) ?? [],
        ...(modes ? { modes } : {}),
      };
    }
    if (this.turns.has(sessionId)) throw new Error('Cannot load an active busy session');

    const cwd = path.resolve(options.cwd);
    const mcpServers = this.toSdkMcpServers(options.mcpServers);
    this.activeOperations += 1;
    try {
      const connection = await this.ensureConnected();
      const wasAlreadyLive = this.liveSessions.has(sessionId);
      if (options.closeAfterReplay && wasAlreadyLive) {
        throw new Error('Cannot replay a live ACP session');
      }
      const method = kind !== 'replay' && this.capabilities.resumeSession ? 'session/resume' : 'session/load';
      const notifications: SessionNotification[] = [];
      if (method === 'session/load') this.replayingSessions.set(sessionId, notifications);
      if (!wasAlreadyLive) this.updateSessionMeta(sessionId, cwd, options);
      const requestOptions = { cancellationSignal: AbortSignal.timeout(this.config.requestTimeoutMs), stopWaitingOnCancel: true };
      const response = await connection.agent.request(method, {
        sessionId, cwd, mcpServers,
        _meta: this.chatMetadata(options.mcpServers, kind === 'refreshMcp'),
      }, requestOptions);
      const configOptions = response?.configOptions ?? [];
      const modes = response?.modes ?? undefined;

      if (options.closeAfterReplay && !wasAlreadyLive && !this.turns.has(sessionId)) {
        if (this.supportsCloseSession) {
          await connection.agent.request('session/close', { sessionId }, requestOptions).catch(() => {});
        }
      } else if (this.connection === connection && (!wasAlreadyLive || this.liveSessions.has(sessionId))) {
        this.liveSessions.add(sessionId);
        if (wasAlreadyLive) this.updateSessionMeta(sessionId, cwd, options);
        this.sessionConfigs.set(sessionId, configOptions);
        if (modes) this.sessionModes.set(sessionId, modes);
      }

      return {
        sessionId,
        notifications,
        configOptions,
        ...(modes ? { modes } : {}),
      };
    } finally {
      this.replayingSessions.delete(sessionId);
      if (!this.liveSessions.has(sessionId)) {
        this.sessionMeta.delete(sessionId);
        this.sessionConfigs.delete(sessionId);
        this.sessionModes.delete(sessionId);
      }
      this.finishOperation();
    }
  }

  async forkSession(options: AcpForkSessionOptions): Promise<AcpForkedSessionResult> {
    while (this.queuedReload) await this.waitForReload();
    this.activeOperations += 1;
    const cwd = path.resolve(options.cwd);
    const mcpServers = this.toSdkMcpServers(options.mcpServers);
    try {
      const connection = await this.ensureConnected();
      const requestOptions = { cancellationSignal: AbortSignal.timeout(this.config.requestTimeoutMs), stopWaitingOnCancel: true };
      const response = await connection.agent.request('session/fork', {
        sessionId: options.sessionId,
        cwd,
        ...(options.cursorId ? { cursorId: options.cursorId } : {}),
        ...(options.mcpServers ? { mcpServers, _meta: this.chatMetadata(options.mcpServers) } : {}),
      }, requestOptions);

      const { sessionId } = response;
      this.liveSessions.add(sessionId);
      this.updateSessionMeta(sessionId, cwd, options);

      let configured;
      try {
        configured = await this.configureOpenedSession(
          connection,
          sessionId,
          response.modes,
          response.configOptions,
          {
            initialMode: options.initialMode,
            model: options.model,
            reasoningEffort: options.reasoningEffort,
          },
          requestOptions,
        );
      } catch (error) {
        await this.closeSession(sessionId);
        throw error;
      }

      const activeModel = configured.configOptions.find(opt => opt.id === 'model')?.currentValue;
      const activeEffort = configured.configOptions.find(opt => opt.id === 'reasoning_effort')?.currentValue;
      this.emitObserved({
        kind: 'session_created',
        ts: Date.now(),
        sessionId,
        scopeId: options.scopeId,
        cwd,
        parentSessionId: options.sessionId,
        forkCursorId: options.cursorId,
        ...(typeof activeModel === 'string' ? { model: activeModel } : {}),
        ...(typeof activeEffort === 'string' ? { reasoningEffort: activeEffort } : {}),
        ...(configured.modes?.currentModeId ? { mode: configured.modes.currentModeId } : {}),
      });

      return {
        sessionId,
        configOptions: configured.configOptions,
        ...(configured.modes ? { modes: configured.modes } : {}),
      };
    } finally {
      this.finishOperation();
    }
  }

  async setSessionConfig(
    sessionId: string,
    configId: 'model' | 'reasoning_effort' | string,
    value: string,
  ): Promise<readonly SessionConfigOption[]> {
    while (this.queuedReload) await this.waitForReload();
    this.activeOperations += 1;
    try {
      const connection = this.connection;
      if (!connection || !this.hasSession(sessionId)) {
        throw new Error('ACP session is no longer active.');
      }
      const requestOptions = { cancellationSignal: AbortSignal.timeout(this.config.requestTimeoutMs), stopWaitingOnCancel: true };
      const result = await connection.agent.request('session/set_config_option', {
        sessionId,
        configId,
        value,
      }, requestOptions);
      if (this.liveSessions.has(sessionId) && this.connection === connection) {
        this.sessionConfigs.set(sessionId, result.configOptions);
      }
      return result.configOptions;
    } finally {
      this.finishOperation();
    }
  }

  async setSessionMode(sessionId: string, modeId: string): Promise<void> {
    while (this.queuedReload) await this.waitForReload();
    this.activeOperations += 1;
    try {
      const connection = this.connection;
      if (!connection || !this.hasSession(sessionId)) {
        throw new Error('ACP session is no longer active.');
      }
      const requestOptions = { cancellationSignal: AbortSignal.timeout(this.config.requestTimeoutMs), stopWaitingOnCancel: true };
      await connection.agent.request('session/set_mode', { sessionId, modeId }, requestOptions);
      const existing = this.sessionModes.get(sessionId);
      if (existing && this.liveSessions.has(sessionId) && this.connection === connection) {
        this.sessionModes.set(sessionId, { ...existing, currentModeId: modeId });
      }
    } finally {
      this.finishOperation();
    }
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
    options?: AcpPromptOptions,
    signal?: AbortSignal,
    images?: readonly AcpPromptImage[],
    explicitTurnId?: string,
  ): Promise<AcpPromptResult> {
    const promptSignal = signal ?? AbortSignal.timeout(this.config.requestTimeoutMs);
    promptSignal.throwIfAborted();
    if (this.turns.has(sessionId)) throw new Error('ACP session already has an active turn.');
    if (this.replayingSessions.has(sessionId) || this.activeLoads.has(sessionId)) {
      throw new Error('ACP session is being loaded.');
    }
    const connection = this.connection;
    if (!connection || !this.hasSession(sessionId)) throw new Error('ACP session is no longer active.');
    if (this.queuedReload) throw new Error('ACP configuration is being reloaded.');
    const turnId = explicitTurnId ?? `turn-${++this.turnSeq}-${Date.now().toString(36)}`;
    const startedAt = Date.now();
    const tracker: ActiveTurnTracker = {
      turnId,
      startedAt,
      chunks: [],
      toolCalls: new Map(),
      callbacks: options,
    };
    this.activeOperations += 1;
    this.turns.set(sessionId, tracker);
    this.emitRuntimeState();

    const meta = this.resolveSessionMeta(sessionId);
    this.emitObserved({
      kind: 'prompt_started',
      ts: startedAt,
      sessionId,
      scopeId: meta?.scopeId,
      turnId,
      text,
      imageCount: images?.length ?? 0,
    });

    try {
      const instructions = options?.turnInstructions;
      const legacy = [meta?.legacySystemPrompt, !this.supportsChatExtension && instructions].filter(Boolean);
      const prompt: ContentBlock[] = [{ type: 'text', text: legacy.length ? [...legacy, text].join('\n\n') : text }];
      if (images && images.length > 0) {
        for (const img of images) {
          prompt.push({ type: 'image', data: img.data, mimeType: img.mimeType });
        }
      }
      const response = await connection.agent.request(
        'session/prompt',
        {
          sessionId,
          prompt,
          ...(instructions && this.supportsChatExtension ? { _meta: { 'susuro/turnInstructions': instructions } } : {}),
        },
        { cancellationSignal: promptSignal, stopWaitingOnCancel: true },
      );
      if (meta) meta.legacySystemPrompt = undefined;
      const outputText = tracker.chunks.join('').trim();
      this.emitObserved({
        kind: 'prompt_finished',
        ts: Date.now(),
        sessionId,
        scopeId: meta?.scopeId,
        turnId,
        stopReason: response.stopReason,
        outputText,
        durationMs: Date.now() - startedAt,
      });
      return {
        outputText,
        stopReason: response.stopReason,
        toolCalls: [...tracker.toolCalls.values()],
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.emitObserved({
        kind: 'prompt_finished',
        ts: Date.now(),
        sessionId,
        scopeId: meta?.scopeId,
        turnId,
        error: promptSignal.aborted ? 'aborted' : errorMessage,
        durationMs: Date.now() - startedAt,
      });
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
    const meta = this.sessionMeta.get(sessionId);
    this.sessionMeta.delete(sessionId);
    this.sessionConfigs.delete(sessionId);
    this.sessionModes.delete(sessionId);
    const wasLive = this.liveSessions.delete(sessionId);
    if (!wasLive) return;
    this.emitObserved({
      kind: 'session_closed',
      ts: Date.now(),
      sessionId,
      scopeId: meta?.scopeId,
    });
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
