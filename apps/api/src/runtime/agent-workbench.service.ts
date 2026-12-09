import { randomBytes } from 'node:crypto';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { Observable, Subject, concat, finalize, from, map, merge, share, timer } from 'rxjs';
import type {
  AcpCapabilitiesSummary,
  AgentContextMessageItem,
  AgentScopeRuntimeSnapshot,
  AgentSessionActionResponse,
  AgentSessionConfigOptionDto,
  AgentSessionHistoryResponse,
  AgentSessionRecord,
  AgentTraceEvent,
  AgentWorkbenchOverviewResponse,
  CreateAgentSessionRequest,
  ForkAgentSessionRequest,
  PromptAgentSessionRequest,
  PromptAgentSessionResponse,
  UpdateAgentSessionConfigRequest,
} from '@susuro/contracts';
import {
  toOpaqueSandboxKey,
  type AcpMcpServerDeclaration,
  type AcpObservedEvent,
  type ActorIdentity,
  type LoopInspectionSnapshot,
  type McpToolCallObservedEvent,
  type VirtualDeliveryRecord,
} from '@susuro/core';
import { AgentSessionStore, type StoredAgentSession } from './agent-session-store.js';
import { ConsoleEventBusService } from './console-event-bus.service.js';
import { SusuroRuntimeService } from './susuro-runtime.service.js';

const MAX_BUFFERED_SESSIONS = 80;
const MAX_EVENTS_PER_SESSION = 400;
const MAX_AGENT_SSE_CLIENTS = 32;
const MAX_STRING_CHARS = 32_768;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

export function redactTraceText(raw: string, extraSecrets: readonly string[] = []): string {
  let out = raw;
  for (const secret of extraSecrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 6) {
      out = out.replace(new RegExp(escapeRegex(trimmed), 'gu'), '[REDACTED]');
    }
  }
  out = out
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/giu, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}/gu, '[REDACTED_KEY]')
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{16,}/gu, '[REDACTED_TOKEN]')
    .replace(/\bglpat-[A-Za-z0-9_-]{16,}/gu, '[REDACTED_TOKEN]')
    .replace(/\bAIza[A-Za-z0-9_-]{20,}/gu, '[REDACTED_KEY]')
    .replace(
      /\b((?:api[_-]?key|(?:access|auth|bearer|private|refresh|session)?[_-]?token|secret|password)\s*[:=]\s*['"]?)[^\s'",;}{]{8,}/giu,
      '$1[REDACTED]',
    );

  if (out.length > MAX_STRING_CHARS) {
    return `${out.slice(0, MAX_STRING_CHARS)}...[truncated]`;
  }
  return out;
}

export function redactTraceValue(
  value: unknown,
  extraSecrets: readonly string[] = [],
  depth = 0,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactTraceText(value, extraSecrets);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 8) return '[truncated-depth]';
  if (Array.isArray(value)) {
    return value.slice(0, 200).map(item => redactTraceValue(item, extraSecrets, depth + 1));
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).slice(0, 120);
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      if (/^(?:authorization|api[_-]?key|secret|password|token)$/iu.test(k) && typeof v === 'string' && v.trim()) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactTraceValue(v, extraSecrets, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function normalizeCwd(cwd: string): string {
  return cwd.replace(/\\/gu, '/').replace(/\/+$/u, '');
}

export function inferScopeFromCwd(cwd?: string, cwdScopeIndex?: ReadonlyMap<string, string>): string | undefined {
  if (!cwd) return undefined;
  const normalized = normalizeCwd(cwd);
  const knownScope = cwdScopeIndex?.get(normalized);
  if (knownScope) return knownScope;
  const groupMatch = normalized.match(/\/group_([1-9]\d*)(?:\/workspace)?$/u);
  if (groupMatch?.[1]) return groupMatch[1];
  const privateMatch = normalized.match(/\/private_([1-9]\d*)(?:\/workspace)?$/u);
  if (privateMatch?.[1]) return `private:${privateMatch[1]}`;
  const consoleMatch = normalized.match(/\/console_([A-Za-z0-9_-]+)(?:\/workspace)?$/u);
  if (consoleMatch?.[1]) return `console:${consoleMatch[1]}`;
  return undefined;
}

function toAcpReasoningEffort(raw?: string): 'low' | 'medium' | 'high' | 'xhigh' | 'ultra' | undefined {
  switch (raw?.trim().toLowerCase()) {
    case 'low':
    case 'medium':
    case 'high':
    case 'xhigh':
    case 'ultra':
      return raw.trim().toLowerCase() as 'low' | 'medium' | 'high' | 'xhigh' | 'ultra';
    default:
      return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function projectConfigOptions(raw?: readonly {
  readonly id?: string;
  readonly name?: string;
  readonly currentValue?: unknown;
  readonly options?: readonly unknown[];
}[]): AgentSessionConfigOptionDto[] {
  if (!raw?.length) return [];
  return raw.flatMap(opt => {
    if (!opt?.id) return [];
    const options: Array<{ value: string; name?: string }> = [];
    if (Array.isArray(opt.options)) {
      for (const item of opt.options) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        if (typeof rec.value === 'string') {
          options.push({
            value: rec.value,
            ...(typeof rec.name === 'string' ? { name: rec.name } : {}),
          });
        } else if (Array.isArray(rec.options)) {
          for (const sub of rec.options) {
            if (!sub || typeof sub !== 'object') continue;
            const subRec = sub as Record<string, unknown>;
            if (typeof subRec.value === 'string') {
              options.push({
                value: subRec.value,
                ...(typeof subRec.name === 'string' ? { name: subRec.name } : {}),
              });
            }
          }
        }
      }
    }
    return [{
      id: opt.id,
      ...(opt.name ? { name: opt.name } : {}),
      ...(typeof opt.currentValue === 'string' || typeof opt.currentValue === 'boolean'
        ? { currentValue: String(opt.currentValue) }
        : {}),
      ...(options.length > 0 ? { options } : {}),
    }];
  });
}

function extractCursorsFromEvents(events: readonly AgentTraceEvent[]): Array<{
  readonly cursorId: string;
  readonly eventSeq: number;
  readonly label?: string;
}> {
  const byId = new Map<string, { readonly cursorId: string; readonly eventSeq: number; readonly label?: string }>();
  for (const ev of events) {
    if (ev.kind !== 'acp_update') continue;
    const update = asRecord(ev.payload.update);
    if (update.sessionUpdate !== 'cursor_update') continue;
    const cursorId = typeof update.cursorId === 'string' ? update.cursorId.trim() : '';
    if (!cursorId) continue;
    const caps = update.capabilities;
    if (caps === null) {
      byId.delete(cursorId);
      continue;
    }
    if (caps && typeof caps === 'object' && 'fork' in caps && (caps as Record<string, unknown>).fork === null) {
      continue;
    }
    const anchor = asRecord(update.anchor);
    const label = typeof anchor.messageId === 'string'
      ? `消息节点 ${anchor.messageId}`
      : typeof anchor.kind === 'string'
        ? anchor.kind
        : undefined;
    byId.set(cursorId, {
      cursorId,
      eventSeq: ev.seq,
      ...(label ? { label } : {}),
    });
  }
  return [...byId.values()];
}

function buildConsoleSystemPrompt(options: {
  readonly mode: 'console_direct' | 'console_shadow';
  readonly scopeLabel: string;
  readonly targetScopeId?: string;
  readonly attachChatMcp: boolean;
  readonly recentContextLines?: readonly string[];
}): string {
  const lines = [
    '[Susuro 控制台直聊工作台模式]',
    '当前你正在与系统管理员在 Web 控制台中直接对话（非 QQ 群聊消息流）。',
    '输出可使用清晰可读的排版（含代码块/列表），无需遵守 QQ 单条短句长度限制，除非你正在模拟群回复测试。',
  ];
  if (options.mode === 'console_shadow') {
    lines.push(
      `当前为「影子会话」模式，绑定上下文目标为 ${options.scopeLabel}（${options.targetScopeId ?? ''}）。`,
      '你连接的是虚拟出站 MCP：所有 send_message / send_voice_reply / send_file / send_forward_bundle 调用只会在控制台虚拟渲染，绝不会真的发送到 QQ 群。',
      '你可以正常调用 recall_memory、get_person_profile、get_chat_member_profile、get_chat_group_info 等只读工具来查看群聊资料与记忆。',
    );
    if (options.recentContextLines && options.recentContextLines.length > 0) {
      lines.push('[近期群聊上下文摘录]', ...options.recentContextLines);
    }
  } else {
    lines.push(
      '当前为独立控制台会话，使用隔离的控制台工作区，不会触碰真实 QQ 群状态或向群外发消息。',
      options.attachChatMcp
        ? '已挂载虚拟安全版 susuro_chat MCP 工具，任何发消息类调用都会安全重定向到控制台输出。'
        : '当前未挂载 QQ 群聊工具，专注通用分析、开发与对话。',
    );
  }
  return lines.join('\n');
}

@Injectable()
export class AgentWorkbenchService implements OnModuleInit, OnModuleDestroy {
  private store?: AgentSessionStore;
  private readonly sessionBuffers = new Map<string, AgentTraceEvent[]>();
  private readonly traceSubject = new Subject<AgentTraceEvent>();
  private readonly sharedHeartbeat$: Observable<{ type: string; data: Record<string, unknown> }>;
  private readonly virtualTokens = new Map<string, string>();
  private readonly promptingSessions = new Set<string>();
  private readonly detachHooks: Array<() => void> = [];
  private eventSeq = 0;
  private activeSseClients = 0;
  private closing = false;

  constructor(
    @Inject(SusuroRuntimeService)
    private readonly runtime: SusuroRuntimeService,
    @Inject(ConsoleEventBusService)
    private readonly consoleEvents: ConsoleEventBusService,
  ) {
    this.sharedHeartbeat$ = timer(0, 15_000).pipe(
      map(() => ({
        type: 'heartbeat',
        data: { ts: Date.now(), state: this.runtime.acp.getRuntimeStatus().state },
      })),
      share(),
    );
  }

  onModuleInit(): void {
    this.closing = false;
    this.store = new AgentSessionStore(path.join(this.runtime.rootDir, '.run', 'agent', 'sessions.sqlite'));
    this.store.prune();

    if (this.runtime.acp.addObserver) {
      this.detachHooks.push(this.runtime.acp.addObserver(event => this.onAcpObserved(event)));
    }
    this.runtime.bridge.chatMcp.setToolCallObserver(event => this.onMcpToolCallObserved(event));
    this.detachHooks.push(() => this.runtime.bridge.chatMcp.setToolCallObserver(undefined));
    this.runtime.bridge.setSessionLifecycleListener(info => {
      const existing = this.store?.get(info.sessionId);
      if (existing && (existing.kind === 'console_direct' || existing.kind === 'console_shadow' || existing.kind === 'replay_fork')) {
        return;
      }
      this.store?.upsert({
        sessionId: info.sessionId,
        scopeId: info.scopeId,
        kind: info.kind,
        virtualMode: 'live',
        cwd: info.cwd,
        role: info.role,
        model: info.model,
        reasoningEffort: info.reasoningEffort,
        lastActiveAt: Date.now(),
      });
    });
    this.detachHooks.push(() => this.runtime.bridge.setSessionLifecycleListener(undefined));
  }

  async onModuleDestroy(): Promise<void> {
    this.closing = true;
    while (this.detachHooks.length > 0) {
      this.detachHooks.pop()?.();
    }
    for (const token of this.virtualTokens.values()) {
      this.runtime.bridge.chatMcp.unregisterSession(token);
    }
    this.virtualTokens.clear();
    this.traceSubject.complete();
    const store = this.store;
    this.store = undefined;
    store?.close();
  }

  private getSecrets(): string[] {
    const token = process.env.CONSOLE_ADMIN_TOKEN?.trim();
    return token ? [token] : [];
  }

  private appendTraceEvent(
    sessionId: string,
    input: {
      readonly ts?: number;
      readonly scopeId?: string;
      readonly turnId?: string;
      readonly kind: AgentTraceEvent['kind'];
      readonly payload: Record<string, unknown>;
    },
  ): AgentTraceEvent {
    const secrets = this.getSecrets();
    const event: AgentTraceEvent = {
      seq: ++this.eventSeq,
      ts: input.ts ?? Date.now(),
      sessionId,
      ...(input.scopeId ? { scopeId: input.scopeId } : {}),
      ...(input.turnId ? { turnId: input.turnId } : {}),
      kind: input.kind,
      payload: redactTraceValue(input.payload, secrets) as Record<string, unknown>,
    };

    let list = this.sessionBuffers.get(sessionId);
    if (!list) {
      if (this.sessionBuffers.size >= MAX_BUFFERED_SESSIONS) {
        const oldestKey = this.sessionBuffers.keys().next().value;
        if (oldestKey !== undefined) {
          this.sessionBuffers.delete(oldestKey);
        }
      }
      list = [];
    } else {
      this.sessionBuffers.delete(sessionId);
    }
    list.push(event);
    if (list.length > MAX_EVENTS_PER_SESSION) {
      list.splice(0, list.length - MAX_EVENTS_PER_SESSION);
    }
    this.sessionBuffers.set(sessionId, list);

    if (!this.closing) {
      this.traceSubject.next(event);
    }
    return event;
  }

  private onAcpObserved(event: AcpObservedEvent): void {
    const scopeId = event.scopeId ?? this.store?.get(event.sessionId)?.scopeId;
    switch (event.kind) {
      case 'session_created': {
        const existing = this.store?.get(event.sessionId);
        if (!existing) {
          this.store?.upsert({
            sessionId: event.sessionId,
            scopeId: scopeId ?? inferScopeFromCwd(event.cwd) ?? 'unknown',
            kind: event.parentSessionId ? 'replay_fork' : 'ephemeral',
            virtualMode: event.parentSessionId ? 'replay_readonly' : 'live',
            cwd: event.cwd,
            model: event.model,
            reasoningEffort: event.reasoningEffort,
            mode: event.mode,
            parentSessionId: event.parentSessionId,
            forkCursorId: event.forkCursorId,
            createdAt: event.ts,
            lastActiveAt: event.ts,
          });
        }
        this.appendTraceEvent(event.sessionId, {
          ts: event.ts,
          scopeId,
          kind: 'session_lifecycle',
          payload: {
            phase: 'created',
            ...(event.parentSessionId ? { parentSessionId: event.parentSessionId } : {}),
            ...(event.forkCursorId ? { forkCursorId: event.forkCursorId } : {}),
            ...(event.model ? { model: event.model } : {}),
            ...(event.reasoningEffort ? { reasoningEffort: event.reasoningEffort } : {}),
            ...(event.mode ? { mode: event.mode } : {}),
          },
        });
        break;
      }
      case 'session_closed': {
        const token = this.virtualTokens.get(event.sessionId);
        if (token) {
          this.virtualTokens.delete(event.sessionId);
          this.runtime.bridge.chatMcp.unregisterSession(token);
        }
        this.appendTraceEvent(event.sessionId, {
          ts: event.ts,
          scopeId,
          kind: 'session_lifecycle',
          payload: { phase: 'closed' },
        });
        break;
      }
      case 'prompt_started': {
        this.store?.touchTurn(event.sessionId, event.ts);
        this.appendTraceEvent(event.sessionId, {
          ts: event.ts,
          scopeId,
          turnId: event.turnId,
          kind: 'prompt_started',
          payload: {
            text: event.text,
            imageCount: event.imageCount,
          },
        });
        this.consoleEvents.pushEvent(
          'agent',
          `Agent turn started (${scopeId ?? event.sessionId})`,
          { action: 'turn_started', sessionId: event.sessionId, turnId: event.turnId, ...(scopeId ? { scopeId } : {}) },
          scopeId,
        );
        break;
      }
      case 'prompt_finished': {
        this.appendTraceEvent(event.sessionId, {
          ts: event.ts,
          scopeId,
          turnId: event.turnId,
          kind: 'prompt_finished',
          payload: {
            ...(event.stopReason ? { stopReason: event.stopReason } : {}),
            ...(event.outputText !== undefined ? { outputText: event.outputText } : {}),
            ...(event.error ? { error: event.error } : {}),
            durationMs: event.durationMs,
          },
        });
        this.consoleEvents.pushEvent(
          'agent',
          `Agent turn finished (${scopeId ?? event.sessionId})`,
          {
            action: 'turn_finished',
            sessionId: event.sessionId,
            turnId: event.turnId,
            durationMs: event.durationMs,
            ...(event.stopReason ? { stopReason: event.stopReason } : {}),
            ...(event.error ? { error: event.error } : {}),
            ...(scopeId ? { scopeId } : {}),
          },
          scopeId,
        );
        break;
      }
      case 'permission_decision': {
        this.appendTraceEvent(event.sessionId, {
          ts: event.ts,
          scopeId,
          turnId: event.turnId,
          kind: 'permission_decision',
          payload: {
            toolCallId: event.toolCallId,
            ...(event.toolName ? { toolName: event.toolName } : {}),
            ...(event.title ? { title: event.title } : {}),
            ...(event.rawInput !== undefined ? { rawInput: event.rawInput } : {}),
            allowed: event.allowed,
            reason: event.reason,
          },
        });
        break;
      }
      case 'session_update': {
        const update = event.notification.update as Record<string, unknown>;
        if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
          const opts = update.configOptions as Array<{ id?: string; currentValue?: string }>;
          const model = opts.find(o => o.id === 'model')?.currentValue;
          const reasoningEffort = opts.find(o => o.id === 'reasoning_effort')?.currentValue;
          this.store?.updateConfig(event.sessionId, { model, reasoningEffort }, event.ts);
        } else if (update.sessionUpdate === 'current_mode_update' && typeof update.currentModeId === 'string') {
          this.store?.updateConfig(event.sessionId, { mode: update.currentModeId }, event.ts);
        }
        this.appendTraceEvent(event.sessionId, {
          ts: event.ts,
          scopeId,
          turnId: event.turnId,
          kind: 'acp_update',
          payload: {
            sessionUpdate: String(update.sessionUpdate ?? 'unknown'),
            update,
          },
        });
        break;
      }
    }
  }

  private onMcpToolCallObserved(event: McpToolCallObservedEvent): void {
    if (!event.acpSessionId) return;
    this.appendTraceEvent(event.acpSessionId, {
      ts: event.ts,
      scopeId: event.scopeId,
      kind: 'mcp_tool_call',
      payload: {
        toolName: event.toolName,
        mode: event.mode,
        args: event.args,
        resultPreview: event.resultPreview,
        isError: event.isError,
        durationMs: event.durationMs,
      },
    });
  }

  private onVirtualDelivery(sessionId: string, scopeId: string, delivery: VirtualDeliveryRecord): void {
    this.appendTraceEvent(sessionId, {
      ts: delivery.ts,
      scopeId,
      kind: 'virtual_delivery',
      payload: {
        kind: delivery.kind,
        ...(delivery.text !== undefined ? { text: delivery.text } : {}),
        ...(delivery.fileName ? { fileName: delivery.fileName } : {}),
        ...(delivery.bytes !== undefined ? { bytes: delivery.bytes } : {}),
        ...(delivery.nodeCount !== undefined ? { nodeCount: delivery.nodeCount } : {}),
        ...(delivery.toolName ? { toolName: delivery.toolName } : {}),
        ...(delivery.reason ? { reason: delivery.reason } : {}),
      },
    });
  }

  private resolveScopeLabel(scopeId: string): string {
    if (scopeId.startsWith('console:')) {
      return `控制台 ${scopeId.slice('console:'.length)}`;
    }
    if (scopeId.startsWith('private:')) {
      const uid = Number(scopeId.slice('private:'.length));
      const contact = Number.isSafeInteger(uid)
        ? this.runtime.directory.listUsers(this.runtime.configService.get()).find(u => u.userId === uid)
        : undefined;
      return contact?.displayName ? `私聊 ${contact.displayName} (${uid})` : `私聊 ${scopeId.slice('private:'.length)}`;
    }
    const roster = this.runtime.awareness.roster.getRoster(scopeId);
    return roster?.groupName ? `${roster.groupName} (${scopeId})` : `群 ${scopeId}`;
  }

  private resolveScopeType(scopeId: string): 'group' | 'private' | 'console' {
    if (scopeId.startsWith('console:')) return 'console';
    if (scopeId.startsWith('private:')) return 'private';
    return 'group';
  }

  private projectSessionRecord(stored: StoredAgentSession, fromAcpDiscovery = false): AgentSessionRecord {
    const live = this.runtime.acp.hasSession(stored.sessionId);
    const busy = this.runtime.acp.isSessionBusy?.(stored.sessionId) ?? false;
    return {
      ...stored,
      scopeLabel: this.resolveScopeLabel(stored.scopeId),
      live,
      busy,
      ...(fromAcpDiscovery ? { fromAcpDiscovery: true } : {}),
    };
  }

  private projectScopeSnapshot(scopeId: string, inspection: LoopInspectionSnapshot): AgentScopeRuntimeSnapshot {
    const contextMessages: AgentContextMessageItem[] = inspection.contextMessages.map(msg => ({
      seq: msg.seq,
      ...(msg.messageId ? { messageId: msg.messageId } : {}),
      userId: msg.userId,
      ...(msg.displayName ? { displayName: msg.displayName } : {}),
      role: msg.role,
      text: msg.text,
      ts: msg.ts,
      ...(msg.replyToMsgId ? { replyToMsgId: msg.replyToMsgId } : {}),
      ...(msg.directedAtBot !== undefined ? { directedAtBot: msg.directedAtBot } : {}),
      deliveredToPrimary: msg.seq <= inspection.primaryDeliveredSeq,
    }));

    return {
      scopeId,
      scopeLabel: this.resolveScopeLabel(scopeId),
      scopeType: this.resolveScopeType(scopeId),
      hasPrimarySession: inspection.status.hasPrimarySession,
      ...(inspection.primarySession?.sessionId ? { primarySessionId: inspection.primarySession.sessionId } : {}),
      ...(inspection.primarySession?.model ? { primaryModel: inspection.primarySession.model } : {}),
      ...(inspection.primarySession?.reasoningEffort ? { primaryReasoningEffort: inspection.primarySession.reasoningEffort } : {}),
      ...(inspection.primarySession?.boundRole ? { primaryBoundRole: inspection.primarySession.boundRole } : {}),
      busy: inspection.status.busy,
      turnCount: inspection.status.turnCount,
      lastUsedAt: inspection.status.lastUsedAt,
      activeTaskCount: inspection.status.activeTaskCount,
      queueLength: inspection.status.queueLength,
      contextMessageCount: inspection.status.contextMessageCount,
      primaryDeliveredSeq: inspection.primaryDeliveredSeq,
      activeTasks: inspection.activeTasks,
      contextMessages,
      userRefLabels: this.runtime.bridge.getScopeUserRefLabels(scopeId),
    };
  }

  private getCapabilitiesSummary(): AcpCapabilitiesSummary {
    return this.runtime.acp.getCapabilities?.() ?? {
      loadSession: false,
      listSessions: false,
      forkSession: false,
      resumeSession: false,
      closeSession: true,
    };
  }

  async getOverview(): Promise<AgentWorkbenchOverviewResponse> {
    const status = this.runtime.acp.getRuntimeStatus();
    const cfg = this.runtime.configService.get();
    const scopeIds = new Set<string>([
      ...cfg.qq.groupIds.map(id => String(id)),
      ...Object.keys(cfg.groups).filter(id => /^\d+$/u.test(id) || id.startsWith('private:')),
    ]);
    for (const inspection of this.runtime.bridge.listLoopInspections(40)) {
      scopeIds.add(inspection.scopeId);
    }
    for (const storedScope of this.store?.listScopes(50) ?? []) {
      scopeIds.add(storedScope);
    }

    const scopes = [...scopeIds]
      .filter(scopeId => scopeId && scopeId !== 'unknown')
      .map(scopeId => {
        const inspection = this.runtime.bridge.getLoopInspection(scopeId, 40);
        return this.projectScopeSnapshot(scopeId, inspection);
      })
      .sort((a, b) => {
        if (a.busy !== b.busy) return a.busy ? -1 : 1;
        if (a.hasPrimarySession !== b.hasPrimarySession) return a.hasPrimarySession ? -1 : 1;
        return (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0);
      });

    const recentSessions = await this.listSessions({ limit: 50, includeAcp: false });

    return {
      acp: {
        state: status.state,
        pendingRestart: status.pendingRestart,
        activeTurns: status.activeTurns,
        ...(status.active?.model ? { activeModel: status.active.model } : {}),
        ...(status.active?.reasoning_effort ? { activeReasoningEffort: status.active.reasoning_effort } : {}),
        ...(status.globalSkills ? { globalSkills: status.globalSkills } : {}),
        capabilities: this.getCapabilitiesSummary(),
      },
      scopes,
      recentSessions,
    };
  }

  private async buildCwdScopeIndex(): Promise<ReadonlyMap<string, string>> {
    const config = this.runtime.configService.get();
    const sandboxRoot = path.resolve(config.sandbox.rootDir);
    const storedRows = this.store?.list({ limit: 500 }) ?? [];
    const index = new Map<string, string>();
    const salt = await readFile(path.join(sandboxRoot, '.scope-salt')).catch(() => undefined);
    if (salt?.length === 32) {
      const realRoot = await realpath(sandboxRoot).catch(() => sandboxRoot);
      const scopes = new Set([
        ...config.qq.groupIds.map(String),
        ...this.runtime.bridge.listLoopInspections(1).map(loop => loop.scopeId),
        ...storedRows.map(row => row.scopeId),
      ]);
      for (const scopeId of scopes) {
        if (scopeId === 'unknown') continue;
        const key = toOpaqueSandboxKey(scopeId, salt);
        index.set(normalizeCwd(path.join(sandboxRoot, key, 'workspace')), scopeId);
        index.set(normalizeCwd(path.join(realRoot, key, 'workspace')), scopeId);
      }
    }
    for (const row of storedRows) {
      if (row.cwd && row.scopeId !== 'unknown') {
        const cwd = normalizeCwd(row.cwd);
        if (!index.has(cwd)) index.set(cwd, row.scopeId);
      }
    }
    return index;
  }

  async listSessions(options?: {
    readonly scopeId?: string;
    readonly kind?: AgentSessionRecord['kind'];
    readonly limit?: number;
    readonly includeAcp?: boolean;
  }): Promise<AgentSessionRecord[]> {
    const requestedLimit = options?.limit ?? 60;
    const limit = Math.max(1, Math.min(200, Math.trunc(Number.isFinite(requestedLimit) ? requestedLimit : 60)));
    const storedRows = this.store?.list({
      scopeId: options?.scopeId,
      kind: options?.kind,
      limit,
    }) ?? [];
    const merged = new Map<string, AgentSessionRecord>();
    for (const row of storedRows) {
      merged.set(row.sessionId, this.projectSessionRecord(row, false));
    }

    const shouldDiscover = options?.includeAcp !== false && this.runtime.acp.listSessions;
    if (shouldDiscover && (!options?.kind || options.kind === 'ephemeral')) {
      try {
        const acpList = await this.runtime.acp.listSessions!();
        const cwdScopeIndex = await this.buildCwdScopeIndex();
        for (const info of acpList.sessions ?? []) {
          const existingInStore = this.store?.get(info.sessionId);
          if (existingInStore) {
            const row = (!existingInStore.title && info.title) || (!existingInStore.cwd && info.cwd)
              ? this.store!.upsert({
                  ...existingInStore,
                  title: existingInStore.title ?? info.title ?? undefined,
                  cwd: existingInStore.cwd ?? info.cwd,
                })
              : existingInStore;
            if ((!options?.scopeId || row.scopeId === options.scopeId) && (!options?.kind || row.kind === options.kind)) {
              merged.set(row.sessionId, this.projectSessionRecord(row));
            }
            continue;
          }
          const inferredScope = inferScopeFromCwd(info.cwd, cwdScopeIndex) ?? 'unknown';
          if (options?.scopeId && inferredScope !== options.scopeId) continue;
          const updatedAtMs = info.updatedAt ? Date.parse(info.updatedAt) : Date.now();
          const saved = this.store?.upsert({
            sessionId: info.sessionId,
            scopeId: inferredScope,
            kind: 'ephemeral',
            virtualMode: 'live',
            title: info.title ?? undefined,
            cwd: info.cwd,
            createdAt: Number.isFinite(updatedAtMs) ? updatedAtMs : Date.now(),
            lastActiveAt: Number.isFinite(updatedAtMs) ? updatedAtMs : Date.now(),
          });
          if (saved) {
            merged.set(info.sessionId, this.projectSessionRecord(saved, true));
          }
        }
      } catch {
        // ACP discovery is best-effort; fallback cleanly to SQLite index.
      }
    }

    return [...merged.values()]
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
      .slice(0, limit);
  }

  private async resolveSessionCwd(stored?: StoredAgentSession, sessionId?: string): Promise<string | undefined> {
    if (stored?.cwd) return stored.cwd;
    if (sessionId && this.runtime.acp.listSessions) {
      try {
        const listed = await this.runtime.acp.listSessions();
        const found = listed.sessions.find(item => item.sessionId === sessionId);
        if (found?.cwd) return found.cwd;
      } catch {
        // Ignore discovery failure.
      }
    }
    if (stored?.scopeId && stored.scopeId !== 'unknown') {
      const ws = await this.runtime.sandbox.prepareSessionWorkspace(stored.scopeId, 'none').catch(() => undefined);
      return ws?.cwd;
    }
    return this.runtime.configService.get().acp.cwd;
  }

  async getSessionHistory(sessionId: string): Promise<AgentSessionHistoryResponse> {
    let stored = this.store?.get(sessionId);
    if (!stored && this.runtime.acp.listSessions) {
      try {
        const listed = await this.runtime.acp.listSessions();
        const found = listed.sessions.find(item => item.sessionId === sessionId);
        if (found) {
          const cwdScopeIndex = await this.buildCwdScopeIndex();
          const ts = found.updatedAt ? Date.parse(found.updatedAt) : Date.now();
          stored = this.store?.get(sessionId) ?? this.store?.upsert({
            sessionId: found.sessionId,
            scopeId: inferScopeFromCwd(found.cwd, cwdScopeIndex) ?? 'unknown',
            kind: 'ephemeral',
            virtualMode: 'live',
            title: found.title ?? undefined,
            cwd: found.cwd,
            createdAt: Number.isFinite(ts) ? ts : Date.now(),
            lastActiveAt: Number.isFinite(ts) ? ts : Date.now(),
          });
        }
      } catch {
        // Ignore discovery errors.
      }
    }
    if (!stored) {
      throw new NotFoundException(`找不到会话 ${sessionId}`);
    }

    const liveBuffer = this.sessionBuffers.get(sessionId) ?? [];
    const isBusy = Boolean(this.runtime.acp.isSessionBusy?.(sessionId));
    const isLive = this.runtime.acp.hasSession(sessionId);
    let source: AgentSessionHistoryResponse['source'] = 'live_buffer';
    let events: AgentTraceEvent[] = [...liveBuffer];
    let configOptions = projectConfigOptions(this.runtime.acp.getSessionConfigOptions?.(sessionId));
    const rawModes = this.runtime.acp.getSessionModes?.(sessionId);
    let modes: AgentSessionHistoryResponse['modes'] = rawModes
      ? {
          currentModeId: rawModes.currentModeId,
          availableModes: rawModes.availableModes.map(m => ({ id: m.id, name: m.name })),
        }
      : undefined;

    if (!isLive && !isBusy && typeof this.runtime.acp.loadSession === 'function') {
      const cwd = await this.resolveSessionCwd(stored, sessionId);
      if (cwd && !this.runtime.acp.hasSession(sessionId) && !this.runtime.acp.isSessionBusy?.(sessionId)) {
        try {
          const loaded = await this.runtime.acp.loadSession!({
            sessionId,
            cwd,
            scopeId: stored.scopeId,
            sanitizeText: text => this.runtime.bridge.contextStore.sanitizeText(stored!.scopeId, text),
            closeAfterReplay: true,
            readOnlySandbox: true,
          });
          if (loaded.configOptions.length > 0) {
            configOptions = projectConfigOptions(loaded.configOptions);
          }
          if (loaded.modes) {
            modes = {
              currentModeId: loaded.modes.currentModeId,
              availableModes: loaded.modes.availableModes.map(m => ({ id: m.id, name: m.name })),
            };
          }
          if (loaded.notifications.length > 0) {
            const secrets = this.getSecrets();
            const replayedEvents: AgentTraceEvent[] = loaded.notifications.map((notification, idx) => ({
              seq: -(loaded.notifications.length - idx),
              ts: stored!.createdAt + idx,
              sessionId,
              scopeId: stored!.scopeId,
              kind: 'acp_update',
              payload: redactTraceValue({
                sessionUpdate: (notification.update as Record<string, unknown>).sessionUpdate ?? 'unknown',
                update: notification.update,
              }, secrets) as Record<string, unknown>,
            }));
            const supplemental = liveBuffer.filter(ev => ev.kind !== 'acp_update' && ev.kind !== 'session_lifecycle');
            events = supplemental.length > 0
              ? [...replayedEvents, ...supplemental]
              : replayedEvents;
            source = supplemental.length > 0 ? 'merged' : 'acp_load';
          }
        } catch {
          // Fall back cleanly to buffered events if ACP load fails for cold/unavailable sessions.
        }
      }
    }

    return {
      session: this.projectSessionRecord(stored),
      source,
      events,
      configOptions,
      ...(modes ? { modes } : {}),
      cursors: extractCursorsFromEvents(events),
      userRefLabels: this.runtime.bridge.getScopeUserRefLabels(stored.scopeId),
    };
  }

  getScopeRuntime(scopeId: string): AgentScopeRuntimeSnapshot {
    const cleanScope = scopeId?.trim();
    if (!cleanScope) {
      throw new BadRequestException('scopeId is required');
    }
    const inspection = this.runtime.bridge.getLoopInspection(cleanScope, 80);
    return this.projectScopeSnapshot(cleanScope, inspection);
  }

  private async registerVirtualMcp(options: {
    readonly scopeId: string;
    readonly role: 'admin' | 'member' | 'stranger';
    readonly mode: 'virtual' | 'replay_readonly';
    readonly allowWorkspaceWrite: boolean;
  }): Promise<{ readonly token: string; readonly declaration: AcpMcpServerDeclaration }> {
    await this.runtime.bridge.chatMcp.start();
    const actor: ActorIdentity = {
      scopeId: options.scopeId,
      userId: 0,
      syntheticRole: options.role,
      displayName: 'Console',
    };
    const token = this.runtime.bridge.chatMcp.registerVirtualSession({
      scopeId: options.scopeId,
      actor,
      mode: options.mode,
      allowWorkspaceWrite: options.allowWorkspaceWrite,
      onVirtualDelivery: delivery => {
        if (delivery.acpSessionId) {
          this.onVirtualDelivery(delivery.acpSessionId, options.scopeId, delivery);
        }
      },
    });
    const declaration = this.runtime.bridge.chatMcp.getMcpDeclaration(token);
    return { token, declaration };
  }

  async createConsoleSession(req: CreateAgentSessionRequest): Promise<AgentSessionActionResponse> {
    if (req.mode !== 'console_direct' && req.mode !== 'console_shadow') {
      throw new BadRequestException('mode 必须是 console_direct 或 console_shadow');
    }

    const role = req.role ?? 'member';
    const shortId = randomBytes(4).toString('hex');
    const isShadow = req.mode === 'console_shadow';
    let storedScopeId: string;
    let workspaceScopeId: string;
    let sandboxLevel: 'none' | 'workspace-rw' | 'exec-sandboxed';
    let allowWorkspaceWrite = false;

    if (isShadow) {
      const targetScope = req.targetScopeId?.trim();
      if (!targetScope || targetScope === 'unknown') {
        throw new BadRequestException('console_shadow 模式必须指定 targetScopeId');
      }
      storedScopeId = targetScope;
      workspaceScopeId = `console:shadow_${shortId}`;
      sandboxLevel = 'none';
      allowWorkspaceWrite = false;
    } else {
      storedScopeId = `console:${shortId}`;
      workspaceScopeId = storedScopeId;
      sandboxLevel = role === 'admin' ? 'exec-sandboxed' : role === 'member' ? 'workspace-rw' : 'none';
      allowWorkspaceWrite = role !== 'stranger';
    }

    const wsHandle = await this.runtime.sandbox.prepareSessionWorkspace(workspaceScopeId, sandboxLevel);
    await mkdir(path.join(wsHandle.workspace.workspaceDir, 'inbox'), { recursive: true }).catch(() => {});
    await mkdir(path.join(wsHandle.workspace.workspaceDir, 'outbox'), { recursive: true }).catch(() => {});

    const attachChatMcp = isShadow || req.attachChatMcp !== false;
    let mcpToken: string | undefined;
    let mcpServers;
    if (attachChatMcp) {
      const virtualMcp = await this.registerVirtualMcp({
        scopeId: storedScopeId,
        role,
        mode: 'virtual',
        allowWorkspaceWrite,
      });
      mcpToken = virtualMcp.token;
      mcpServers = [virtualMcp.declaration];
    }

    let acpSessionId: string;
    try {
      const effort = toAcpReasoningEffort(req.reasoningEffort);
      const created = await this.runtime.acp.createSession({
        scopeId: storedScopeId,
        cwd: wsHandle.cwd,
        readOnlySandbox: isShadow,
        sanitizeText: text => this.runtime.bridge.contextStore.sanitizeText(storedScopeId, text),
        ...(req.initialMode ? { initialMode: req.initialMode } : {}),
        ...(req.model ? { model: req.model } : {}),
        ...(effort ? { reasoningEffort: effort } : {}),
        ...(mcpServers ? { mcpServers } : {}),
      });
      acpSessionId = created.sessionId;
    } catch (error) {
      if (mcpToken) this.runtime.bridge.chatMcp.unregisterSession(mcpToken);
      throw error;
    }

    if (mcpToken) {
      this.virtualTokens.set(acpSessionId, mcpToken);
      this.runtime.bridge.chatMcp.bindAcpSessionId(mcpToken, acpSessionId);
    }

    const configOptions = projectConfigOptions(this.runtime.acp.getSessionConfigOptions?.(acpSessionId));
    const rawModes = this.runtime.acp.getSessionModes?.(acpSessionId);
    const recentContextLines = isShadow
      ? this.runtime.bridge.getLoopInspection(storedScopeId, 12).contextMessages.map(
          msg => `[${msg.displayName ?? `u:${msg.userId}`}] ${msg.text.slice(0, 180)}`,
        )
      : undefined;

    const saved = this.store!.upsert({
      sessionId: acpSessionId,
      scopeId: storedScopeId,
      kind: req.mode,
      virtualMode: 'virtual',
      title: req.title?.trim() || (isShadow ? `影子直聊 · ${this.resolveScopeLabel(storedScopeId)}` : `独立直聊 · ${shortId}`),
      cwd: wsHandle.cwd,
      role,
      model: configOptions.find(opt => opt.id === 'model')?.currentValue ?? req.model,
      reasoningEffort: configOptions.find(opt => opt.id === 'reasoning_effort')?.currentValue ?? req.reasoningEffort,
      mode: rawModes?.currentModeId ?? req.initialMode,
    });

    // Record system guidance context as initial lifecycle event; we inject full system frame on first user prompt.
    const introPrompt = buildConsoleSystemPrompt({
      mode: req.mode,
      scopeLabel: this.resolveScopeLabel(storedScopeId),
      targetScopeId: isShadow ? storedScopeId : undefined,
      attachChatMcp,
      recentContextLines,
    });
    this.appendTraceEvent(acpSessionId, {
      scopeId: storedScopeId,
      kind: 'session_lifecycle',
      payload: {
        phase: 'console_initialized',
        mode: req.mode,
        systemPreview: introPrompt.slice(0, 600),
      },
    });

    return {
      session: this.projectSessionRecord(saved),
      configOptions,
      ...(rawModes
        ? {
            modes: {
              currentModeId: rawModes.currentModeId,
              availableModes: rawModes.availableModes.map(m => ({ id: m.id, name: m.name })),
            },
          }
        : {}),
    };
  }

  async forkSession(sourceSessionId: string, req: ForkAgentSessionRequest): Promise<AgentSessionActionResponse> {
    if (!this.runtime.acp.forkSession) {
      throw new ServiceUnavailableException('当前 ACP 客户端未启用 session/fork');
    }
    const sourceStored = this.store?.get(sourceSessionId);
    const scopeId = sourceStored?.scopeId ?? 'unknown';
    const cwd = await this.resolveSessionCwd(sourceStored, sourceSessionId);
    if (!cwd) {
      throw new BadRequestException(`无法解析源会话 ${sourceSessionId} 的工作目录`);
    }

    const replayMode = req.replayMode ?? 'replay_readonly';
    const role: 'admin' | 'member' | 'stranger' =
      sourceStored?.role === 'admin' || sourceStored?.role === 'stranger' ? sourceStored.role : 'member';
    const virtualMcp = await this.registerVirtualMcp({
      scopeId,
      role,
      mode: replayMode,
      allowWorkspaceWrite: false,
    });

    let forked;
    try {
      const effort = toAcpReasoningEffort(req.reasoningEffort);
      forked = await this.runtime.acp.forkSession({
        sessionId: sourceSessionId,
        cwd,
        ...(req.cursorId ? { cursorId: req.cursorId } : {}),
        scopeId,
        sanitizeText: text => this.runtime.bridge.contextStore.sanitizeText(scopeId, text),
        mcpServers: [virtualMcp.declaration],
        readOnlySandbox: true,
        ...(req.model ? { model: req.model } : {}),
        ...(effort ? { reasoningEffort: effort } : {}),
        ...(req.initialMode ? { initialMode: req.initialMode } : {}),
      });
    } catch (error) {
      this.runtime.bridge.chatMcp.unregisterSession(virtualMcp.token);
      throw new BadRequestException(error instanceof Error ? error.message : String(error));
    }

    this.virtualTokens.set(forked.sessionId, virtualMcp.token);
    this.runtime.bridge.chatMcp.bindAcpSessionId(virtualMcp.token, forked.sessionId);

    const configOptions = projectConfigOptions(forked.configOptions);
    const saved = this.store!.upsert({
      sessionId: forked.sessionId,
      scopeId,
      kind: 'replay_fork',
      virtualMode: replayMode,
      title: req.title?.trim() || `Fork · ${sourceStored?.title ?? sourceSessionId.slice(0, 8)}`,
      cwd,
      role,
      model: configOptions.find(opt => opt.id === 'model')?.currentValue ?? req.model ?? sourceStored?.model,
      reasoningEffort: configOptions.find(opt => opt.id === 'reasoning_effort')?.currentValue ?? req.reasoningEffort ?? sourceStored?.reasoningEffort,
      mode: forked.modes?.currentModeId ?? req.initialMode,
      parentSessionId: sourceSessionId,
      forkCursorId: req.cursorId,
    });

    if (req.prompt?.trim()) {
      await this.promptSession(forked.sessionId, {
        text: req.prompt.trim(),
        async: true,
      });
    }

    return {
      session: this.projectSessionRecord(saved),
      configOptions,
      ...(forked.modes
        ? {
            modes: {
              currentModeId: forked.modes.currentModeId,
              availableModes: forked.modes.availableModes.map(m => ({ id: m.id, name: m.name })),
            },
          }
        : {}),
    };
  }

  async promptSession(sessionId: string, req: PromptAgentSessionRequest): Promise<PromptAgentSessionResponse> {
    const stored = this.store?.get(sessionId);
    if (!stored) {
      throw new NotFoundException(`找不到会话 ${sessionId}`);
    }
    if (stored.virtualMode === 'live') {
      throw new ConflictException('不能直接向真实 QQ 会话发送指令，请先 Fork 分叉出虚拟重放会话后再对话');
    }
    const text = req.text?.trim();
    if (!text) {
      throw new BadRequestException('prompt text 不能为空');
    }
    if (this.promptingSessions.has(sessionId) || this.runtime.acp.isSessionBusy?.(sessionId)) {
      throw new ConflictException('该会话正在生成回复，请等待本轮结束或先中止当前生成');
    }
    this.promptingSessions.add(sessionId);

    let backgroundPrompt = false;
    try {
      const role = req.role ?? (stored.role === 'admin' || stored.role === 'stranger' ? stored.role : 'member');
      const virtualMode = stored.virtualMode === 'replay_readonly' ? 'replay_readonly' : 'virtual';

      if (!this.runtime.acp.hasSession(sessionId)) {
        if (!this.runtime.acp.resumeSession) {
          throw new ServiceUnavailableException('会话已关闭且当前 ACP 客户端不支持恢复');
        }
        const cwd = await this.resolveSessionCwd(stored, sessionId);
        if (!cwd) {
          throw new BadRequestException('无法恢复会话：缺少工作目录');
        }
        const oldToken = this.virtualTokens.get(sessionId);
        if (oldToken) {
          this.runtime.bridge.chatMcp.unregisterSession(oldToken);
          this.virtualTokens.delete(sessionId);
        }
        const allowWorkspaceWrite = stored.kind === 'console_direct' && role !== 'stranger';
        const virtualMcp = await this.registerVirtualMcp({
          scopeId: stored.scopeId,
          role,
          mode: virtualMode,
          allowWorkspaceWrite,
        });
        try {
          await this.runtime.acp.resumeSession({
            sessionId,
            cwd,
            scopeId: stored.scopeId,
            sanitizeText: s => this.runtime.bridge.contextStore.sanitizeText(stored.scopeId, s),
            mcpServers: [virtualMcp.declaration],
            readOnlySandbox: virtualMode === 'replay_readonly' || stored.kind === 'console_shadow' || !allowWorkspaceWrite,
          });
        } catch (error) {
          this.runtime.bridge.chatMcp.unregisterSession(virtualMcp.token);
          throw error;
        }
        this.virtualTokens.set(sessionId, virtualMcp.token);
        this.runtime.bridge.chatMcp.bindAcpSessionId(virtualMcp.token, sessionId);
      }

      const actor: ActorIdentity = {
        scopeId: stored.scopeId,
        userId: 0,
        syntheticRole: role,
        displayName: 'Console',
      };
      const mcpToken = this.virtualTokens.get(sessionId);
      const effectivePromptText =
        stored.turnCount === 0 && (stored.kind === 'console_direct' || stored.kind === 'console_shadow')
          ? `${buildConsoleSystemPrompt({
              mode: stored.kind,
              scopeLabel: this.resolveScopeLabel(stored.scopeId),
              targetScopeId: stored.kind === 'console_shadow' ? stored.scopeId : undefined,
              attachChatMcp: Boolean(mcpToken),
              recentContextLines: stored.kind === 'console_shadow'
                ? this.runtime.bridge.getLoopInspection(stored.scopeId, 12).contextMessages.map(
                    msg => `[${msg.displayName ?? `u:${msg.userId}`}] ${msg.text.slice(0, 180)}`,
                  )
                : undefined,
            })}\n\n[管理员输入]\n${text}`
          : text;

      const turnId = `console-${randomBytes(8).toString('hex')}`;
      const runPrompt = async () => {
        try {
          this.runtime.acp.setSessionActor?.(sessionId, actor);
          this.runtime.bridge.chatMcp.beginTurn(mcpToken, { actor });
          return await this.runtime.acp.promptSession(
            sessionId,
            effectivePromptText,
            undefined,
            undefined,
            req.images,
            turnId,
          );
        } finally {
          this.runtime.acp.setSessionActor?.(sessionId, undefined);
        }
      };

      if (req.async === false) {
        const result = await runPrompt();
        return {
          accepted: true,
          sessionId,
          turnId,
          outputText: result.outputText,
          stopReason: result.stopReason,
        };
      }

      backgroundPrompt = true;
      void runPrompt().catch(error => {
        this.appendTraceEvent(sessionId, {
          scopeId: stored.scopeId,
          turnId,
          kind: 'error',
          payload: { message: error instanceof Error ? error.message : String(error) },
        });
      }).finally(() => {
        this.promptingSessions.delete(sessionId);
      });

      return { accepted: true, sessionId, turnId };
    } finally {
      if (!backgroundPrompt) this.promptingSessions.delete(sessionId);
    }
  }

  async updateSessionConfig(
    sessionId: string,
    req: UpdateAgentSessionConfigRequest,
  ): Promise<AgentSessionActionResponse> {
    const stored = this.store?.get(sessionId);
    if (!stored) throw new NotFoundException(`找不到会话 ${sessionId}`);
    if (stored.virtualMode === 'live') {
      throw new ConflictException('不能在线修改真实 QQ 会话配置，请先 Fork 后再调整');
    }
    if (!this.runtime.acp.hasSession(sessionId)) {
      throw new BadRequestException('会话尚未激活，请先发送一条消息以恢复会话后再修改配置');
    }

    let configOptions = projectConfigOptions(this.runtime.acp.getSessionConfigOptions?.(sessionId));
    if (req.model && this.runtime.acp.setSessionConfig) {
      const updated = await this.runtime.acp.setSessionConfig(sessionId, 'model', req.model);
      configOptions = projectConfigOptions(updated);
    }
    if (req.reasoningEffort && this.runtime.acp.setSessionConfig) {
      const updated = await this.runtime.acp.setSessionConfig(sessionId, 'reasoning_effort', req.reasoningEffort);
      configOptions = projectConfigOptions(updated);
    }
    if (req.mode && this.runtime.acp.setSessionMode) {
      await this.runtime.acp.setSessionMode(sessionId, req.mode);
    }

    const updatedRecord = this.store!.updateConfig(sessionId, {
      model: configOptions.find(opt => opt.id === 'model')?.currentValue ?? req.model,
      reasoningEffort: configOptions.find(opt => opt.id === 'reasoning_effort')?.currentValue ?? req.reasoningEffort,
      mode: req.mode,
    }) ?? stored;

    const rawModes = this.runtime.acp.getSessionModes?.(sessionId);
    return {
      session: this.projectSessionRecord(updatedRecord),
      configOptions,
      ...(rawModes
        ? {
            modes: {
              currentModeId: rawModes.currentModeId,
              availableModes: rawModes.availableModes.map(m => ({ id: m.id, name: m.name })),
            },
          }
        : {}),
    };
  }

  async cancelSession(sessionId: string): Promise<{ ok: boolean; sessionId: string }> {
    await this.runtime.acp.cancelSession(sessionId);
    return { ok: true, sessionId };
  }

  async closeSession(sessionId: string): Promise<{ ok: boolean; sessionId: string }> {
    const token = this.virtualTokens.get(sessionId);
    if (token) {
      this.virtualTokens.delete(sessionId);
      this.runtime.bridge.chatMcp.unregisterSession(token);
    }
    await this.runtime.acp.closeSession(sessionId);
    return { ok: true, sessionId };
  }

  async cancelScopeTurn(scopeId: string): Promise<{ ok: boolean; scopeId: string; cancelled: boolean }> {
    const cancelled = await this.runtime.bridge.cancelScopeTurn(scopeId);
    return { ok: true, scopeId, cancelled };
  }

  async resetScopePrimary(scopeId: string): Promise<{ ok: boolean; scopeId: string; reset: boolean }> {
    const reset = await this.runtime.bridge.resetScopeSession(scopeId);
    return { ok: true, scopeId, reset };
  }

  streamEvents(filter: {
    readonly scopeId?: string;
    readonly sessionId?: string;
    readonly afterSeq?: number;
  }): Observable<{ data: unknown; id?: string; type?: string }> {
    if (this.activeSseClients >= MAX_AGENT_SSE_CLIENTS) {
      throw new ServiceUnavailableException('Agent 工作台 SSE 连接数已达上限，请稍后重试');
    }

    const matchEvent = (ev: AgentTraceEvent): boolean => {
      if (filter.sessionId && ev.sessionId !== filter.sessionId) return false;
      if (filter.scopeId && ev.scopeId !== filter.scopeId) return false;
      return true;
    };

    const matchReplayEvent = (ev: AgentTraceEvent): boolean =>
      matchEvent(ev) && (filter.afterSeq === undefined || ev.seq > filter.afterSeq);
    const replayEvents: AgentTraceEvent[] = [];
    if (filter.sessionId) {
      replayEvents.push(...(this.sessionBuffers.get(filter.sessionId) ?? []).filter(matchReplayEvent));
    } else if (filter.scopeId || filter.afterSeq !== undefined) {
      for (const events of this.sessionBuffers.values()) {
        for (const ev of events) {
          if (matchReplayEvent(ev)) replayEvents.push(ev);
        }
      }
      replayEvents.sort((a, b) => a.seq - b.seq);
    }

    const replay$ = from(replayEvents.slice(-200)).pipe(
      map(ev => ({ id: String(ev.seq), type: 'trace', data: ev })),
    );
    const live$ = this.traceSubject.asObservable().pipe(
      map(ev => (matchEvent(ev) ? { id: String(ev.seq), type: 'trace', data: ev } : null)),
    );

    return new Observable<{ data: unknown; id?: string; type?: string }>(subscriber => {
      if (this.activeSseClients >= MAX_AGENT_SSE_CLIENTS) {
        subscriber.error(new ServiceUnavailableException('Agent 工作台 SSE 连接数已达上限，请稍后重试'));
        return;
      }
      this.activeSseClients += 1;

      const filteredLive$ = new Observable<{ data: unknown; id?: string; type?: string }>(inner => {
        const sub = live$.subscribe({
          next: item => {
            if (item) inner.next(item);
          },
          error: err => inner.error(err),
          complete: () => inner.complete(),
        });
        return () => sub.unsubscribe();
      });

      const stream$ = merge(concat(replay$, filteredLive$), this.sharedHeartbeat$).pipe(
        finalize(() => {
          this.activeSseClients = Math.max(0, this.activeSseClients - 1);
        }),
      );
      const sub = stream$.subscribe(subscriber);
      return () => sub.unsubscribe();
    });
  }
}
