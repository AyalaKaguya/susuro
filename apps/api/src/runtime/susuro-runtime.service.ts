import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { Observable, Subject, map, merge, timer } from 'rxjs';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import {
  AcpBridge,
  AwarenessEngine,
  ConfigService,
  ContactDirectory,
  FirewallEngine,
  GatewayModelTomlSchema,
  OUTBOUND_STAGE_IDS,
  OneBotClient,
  ONEBOT_MAX_MESSAGE_SEGMENTS,
  PermissionEngine,
  SandboxManager,
  StdioAcpClient,
  TomlConfigSchema,
  collectRuntimeAllowedTools,
  countGroupPromptMentions,
  getGlobalAcpSkillCatalog,
  inspectCodexNativeSettings,
  inspectGatewayModelSettings,
  probeGatewayProvider,
  resolveGatewayProviderEndpoint,
  toPlainObject,
  updateAcpProviderApiKey,
  updateCodexNativeSettings,
  updateGatewayProviderCredential,
  type ActorIdentity,
  type DirectoryQueryOptions,
  type FirewallConfig,
  type InboundKind,
  type QQActionResult,
  type QQConnectionEvent,
  type QQInbound,
  type QQSendSegment,
  type QQSenderRole,
} from '@susuro/core';
import type {
  AcpConfigStatusResponse,
  AcpSkillsResponse,
  ConsoleStreamEvent,
  DirectoryOverviewResponse,
  DirectorySearchResponse,
  FirewallAgentDownstreamInfo,
  FirewallOverviewResponse,
  FirewallPipelineSimulationRequest,
  FirewallPipelineSimulationResponse,
  FirewallScopePipelineResponse,
  FirewallScopeSummary,
  FirewallStageBadge,
  FirewallStageDescriptor,
  FirewallStageId,
  FirewallStageStats,
  FirewallStageTrace,
  GatewayModelConfig,
  GatewayModelSettingsResponse,
  GatewayProviderTestResponse,
  GroupExtensionSlot,
  MessageTrafficResponse,
} from '@susuro/contracts';
import { readTrafficBackfill } from './traffic-backfill.js';
import { AudioPipeline, audioMessageId } from './audio-pipeline.js';
import { ImagePipeline } from './image-pipeline.js';
import { GroupMessageMediaService } from './group-message-media.js';
import { MessageTrafficStore, TRAFFIC_RETENTION_MS, trafficMessageKey, type TrafficSample } from './traffic-store.js';

export type { ConsoleStreamEvent };

const MAX_EVENTS = 120;
const SIMULATION_GROUP_ID = '10001';
const MESSAGE_SEND_ACTIONS = new Set(['send_group_msg', 'send_private_msg', 'send_group_forward_msg',
  'send_private_forward_msg', 'upload_group_file', 'upload_private_file']);

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stripUndefined(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.filter(v => v !== undefined).map(item => stripUndefined(item));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      const cleaned = stripUndefined(v);
      if (cleaned !== undefined) {
        out[k] = cleaned;
      }
    }
    return out;
  }
  return value;
}

function firewallConfigToTomlMap(fw?: Partial<FirewallConfig>): Record<string, unknown> {
  if (!fw) return {};
  return stripUndefined({
    enabled: fw.enabled,
    inbound_enabled: fw.inboundEnabled,
    outbound_enabled: fw.outboundEnabled,
    allowed_groups: fw.allowedGroups ? [...fw.allowedGroups] : undefined,
    allow_private: fw.allowPrivate,
    allow_friend_private: fw.allowFriendPrivate,
    allow_group_temp_private: fw.allowGroupTempPrivate,
    allow_stranger_private: fw.allowStrangerPrivate,
    private_allowed_groups: fw.privateAllowedGroups ? [...fw.privateAllowedGroups] : undefined,
    private_allowed_users: fw.privateAllowedUsers ? [...fw.privateAllowedUsers] : undefined,
    private_blocked_users: fw.privateBlockedUsers ? [...fw.privateBlockedUsers] : undefined,
    blocked_groups: fw.blockedGroups ? [...fw.blockedGroups] : undefined,
    blocked_users: fw.blockedUsers ? [...fw.blockedUsers] : undefined,
    max_inbound_chars: fw.maxInboundChars,
    inbound_oversize_action: fw.inboundOversizeAction,
    max_inbound_mentions: fw.maxInboundMentions,
    block_inbound_forward: fw.blockInboundForward,
    inbound_dedup_window_ms: fw.inboundDedupWindowMs,
    inbound_max_per_minute: fw.inboundMaxPerMinute,
    validate_reply_content: fw.validateReplyContent,
    builtin_prompt_injection_guard: fw.builtinPromptInjectionGuard,
    prompt_injection_action: fw.promptInjectionAction,
    inbound_deny_patterns: fw.inboundDenyPatterns ? [...fw.inboundDenyPatterns] : undefined,
    semantic_enabled: fw.semanticEnabled,
    semantic_text_enabled: fw.semanticTextEnabled,
    semantic_image_enabled: fw.semanticImageEnabled,
    semantic_action: fw.semanticAction,
    semantic_deny_topics: fw.semanticDenyTopics ? [...fw.semanticDenyTopics] : undefined,
    block_inbound_images: fw.blockInboundImages,
    max_inbound_images: fw.maxInboundImages,
    max_event_skew_sec: fw.maxEventSkewSec,
    allowed_time_windows: fw.allowedTimeWindows ? [...fw.allowedTimeWindows] : undefined,
    allowed_inbound_kinds: fw.allowedInboundKinds ? [...fw.allowedInboundKinds] : undefined,
    memory_ingest_enabled: fw.memoryIngestEnabled,
    memory_auto_consolidate: fw.memoryAutoConsolidate,
    memory_recall_enabled: fw.memoryRecallEnabled,
    scheduled_task_agent_enabled: fw.scheduledTaskAgentEnabled,
    group_prompt_enabled: fw.groupPromptEnabled,
    group_prompt: fw.groupPrompt,
    inbound_rewrite_rules: fw.inboundRewriteRules,
    max_outbound_chars: fw.maxOutboundChars,
    max_outbound_per_minute: fw.maxOutboundPerMinute,
    outbound_dedup_window_ms: fw.outboundDedupWindowMs,
    allow_outbound_at_all: fw.allowOutboundAtAll,
    block_outbound_urls: fw.blockOutboundUrls,
    builtin_dlp_guard: fw.builtinDlpGuard,
    dlp_action: fw.dlpAction,
    outbound_deny_patterns: fw.outboundDenyPatterns ? [...fw.outboundDenyPatterns] : undefined,
    allowed_outbound_actions: fw.allowedOutboundActions ? [...fw.allowedOutboundActions] : undefined,
    outbound_allowed_time_windows: fw.outboundAllowedTimeWindows
      ? [...fw.outboundAllowedTimeWindows]
      : undefined,
    outbound_semantic_enabled: fw.outboundSemanticEnabled,
    outbound_semantic_action: fw.outboundSemanticAction,
    outbound_semantic_deny_topics: fw.outboundSemanticDenyTopics
      ? [...fw.outboundSemanticDenyTopics]
      : undefined,
    outbound_context_window_size: fw.outboundContextWindowSize,
    outbound_rewrite_rules: fw.outboundRewriteRules,
    outbound_trim_whitespace: fw.outboundTrimWhitespace,
    outbound_drop_empty: fw.outboundDropEmpty,
  }) as Record<string, unknown>;
}

function resolveRepoRoot(): string {
  if (process.env.SUSURO_ROOT?.trim()) {
    return path.resolve(process.env.SUSURO_ROOT.trim());
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '../../../..');
}

async function measureDir(dir: string): Promise<{ totalBytes: number; fileCount: number }> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { totalBytes: 0, fileCount: 0 };
    throw error;
  }
  let totalBytes = 0;
  let fileCount = 0;
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const stat = await lstat(fullPath);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      const sub = await measureDir(fullPath);
      totalBytes += sub.totalBytes;
      fileCount += sub.fileCount;
    } else if (stat.isFile()) {
      fileCount += 1;
      totalBytes += stat.size;
    }
  }
  return { totalBytes, fileCount };
}

@Injectable()
export class SusuroRuntimeService implements OnModuleInit, OnModuleDestroy {
  readonly rootDir: string;
  readonly configService: ConfigService;
  readonly onebot: OneBotClient;
  readonly permission: PermissionEngine;
  readonly firewall: FirewallEngine;
  readonly awareness: AwarenessEngine;
  readonly directory: ContactDirectory;
  readonly sandbox: SandboxManager;
  readonly acp: StdioAcpClient;
  readonly bridge: AcpBridge;
  readonly audio: AudioPipeline;
  readonly images: ImagePipeline;
  readonly groupMessageMedia: GroupMessageMediaService;
  private unsubscribeAudio?: () => void;

  private static readonly INBOUND_SSE_COALESCE_MS = 350;

  private readonly startedAt = new Date().toISOString();
  private readonly eventSubject = new Subject<ConsoleStreamEvent>();
  private readonly recentEvents: ConsoleStreamEvent[] = [];
  private traffic?: MessageTrafficStore;
  private trafficWriteFailed = false;
  private eventSeq = 0;
  private onebotState: 'disconnected' | 'open' | 'closed' | 'error' = 'disconnected';
  private onebotStarted = false;
  private bridgeStarted = false;
  private lastInboundEmitAt = 0;
  private pendingInboundCount = 0;
  private pendingInboundLast: QQInbound | null = null;
  private inboundCoalesceTimer?: NodeJS.Timeout;
  private configMutation: Promise<void> = Promise.resolve();
  private rosterSyncPromise?: Promise<void>;
  private sandboxCache?: { readonly expiresAt: number; readonly value: { config: ReturnType<ConfigService['get']>['sandbox']; items: Array<Record<string, unknown>> } };
  private readonly detachObservers: Array<() => void> = [];
  private memoryPipelineBadgesProvider?: (scopeId: string) => {
    readonly badges: FirewallStageBadge[];
  };

  setMemoryPipelineBadgesProvider(
    provider?: (scopeId: string) => {
      readonly badges: FirewallStageBadge[];
    },
  ): void {
    this.memoryPipelineBadgesProvider = provider;
  }

  constructor() {
    this.rootDir = resolveRepoRoot();
    this.configService = new ConfigService({ baseDir: this.rootDir });
    const initial = this.configService.get();

    this.onebot = new OneBotClient(initial.qq);
    this.audio = new AudioPipeline(
      path.join(this.rootDir, '.run', 'audio', 'jobs.sqlite'),
      this.onebot,
      () => this.configService.get().gatewayModels.asr?.base_url,
      (scope, text) => this.bridge.filterAudioText(scope, text),
    );
    this.permission = new PermissionEngine(this.configService);
    this.firewall = new FirewallEngine(this.configService, this.permission.audit, undefined, event => {
      if (event.direction === 'inbound') {
        this.recordTraffic({
          kind: 'blocked',
          ts: event.ts,
          key: event.messageId ? trafficMessageKey(event.scopeId, event.messageId) : undefined,
        });
      } else if (MESSAGE_SEND_ACTIONS.has(event.action)) {
        this.recordTraffic({ kind: 'blocked', ts: event.ts });
        this.pushEvent('runtime', 'Outbound message blocked by firewall', { scopeId: event.scopeId });
      }
    });
    this.awareness = new AwarenessEngine(this.configService, this.onebot, {
      storageDir: path.join(this.rootDir, '.run', 'awareness'),
    });
    this.directory = new ContactDirectory({
      storageDir: path.join(this.rootDir, '.run', 'directory'),
      botId: initial.qq.botId,
    });
    this.directory.seedFromConfig(initial);
    this.sandbox = new SandboxManager(() => this.configService.get().sandbox, this.permission.audit);
    this.acp = new StdioAcpClient(
      initial.acp,
      (ctx, req) => this.permission.evaluateToolPermission(ctx, req),
      {
        getFeatureAllowedTools: () => collectRuntimeAllowedTools(this.configService.get()),
        onRuntimeStateChange: ({ state, pendingRestart, activeTurns }) => {
          this.pushEvent('runtime', 'ACP runtime state changed', { state, pendingRestart, activeTurns });
        },
      },
    );
    this.bridge = new AcpBridge(
      this.configService,
      this.onebot,
      this.acp,
      this.awareness,
      this.permission,
      this.sandbox,
      this.firewall,
    );
    this.images = new ImagePipeline(path.join(this.rootDir, '.run', 'images', 'jobs.sqlite'), this);
    this.groupMessageMedia = new GroupMessageMediaService(this);

    this.wireEventObservers();
  }

  async onModuleInit(): Promise<void> {
    this.audio.start();
    this.images.start();
    this.bridge.setImageHooks({
      ingest: inbound => this.images.register(inbound),
      forget: inbound => this.images.forget(inbound),
      get: (scope, message) => this.images.get(scope, message),
      wait: (scope, message, signal) => this.images.wait(scope, message, signal),
    });
    this.bridge.setAudioHooks({
      ingest: inbound => { this.audio.register(inbound); },
      get: (scope, message) => this.audio.get(scope, message),
      forget: inbound => this.audio.forget(inbound),
      wait: (scope, message, signal) => this.audio.wait(scope, message, signal),
      download: (scope, message, segment, signal) => this.audio.download(scope, message, segment, signal),
    });
    this.unsubscribeAudio = this.audio.subscribe(inbound => {
      if (inbound.kind !== 'message') return;
      const clips = this.audio.get(inbound.groupId, audioMessageId(inbound))
        .filter(entry => entry.segmentIndex < ONEBOT_MAX_MESSAGE_SEGMENTS);
      const transcript = clips.filter(entry => entry.status === 'ready' && entry.text)
        .map(entry => entry.text)
        .join('\n');
      this.bridge.handleAudioTranscript(inbound, transcript, !clips.some(entry => entry.status === 'pending'));
    });
    await this.initializeTraffic();
    this.configService.startWatch();
    this.bridge.start();
    this.bridgeStarted = true;
    this.pushEvent('runtime', 'Susuro runtime initialized', {
      autoConnectOneBot: process.env.CONSOLE_AUTO_CONNECT_ONEBOT !== '0',
    });

    if (process.env.CONSOLE_AUTO_CONNECT_ONEBOT !== '0') {
      this.connectOneBot();
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.inboundCoalesceTimer) {
      clearTimeout(this.inboundCoalesceTimer);
      this.inboundCoalesceTimer = undefined;
    }
    while (this.detachObservers.length > 0) {
      this.detachObservers.pop()?.();
    }
    this.configService.stopWatch();
    this.unsubscribeAudio?.();
    this.unsubscribeAudio = undefined;
    this.bridge.setImageHooks(undefined);
    await this.images.stop();
    await this.audio.stop();
    this.bridge.setAudioHooks(undefined);
    if (this.bridgeStarted) {
      await this.bridge.stop();
      this.bridgeStarted = false;
    }
    await this.acp.stop();
    if (this.onebotStarted) {
      await this.onebot.stop();
      this.onebotStarted = false;
    }
    await this.directory.flush().catch(() => {});
    await this.awareness.flush().catch(() => {
      process.stderr.write('[susuro:awareness] unable to flush message timelines on shutdown\n');
    });
    await this.permission.audit.flush();
    this.traffic?.close();
    this.eventSubject.complete();
  }

  private wireEventObservers(): void {
    let acpConfig = this.configService.get().acp;
    let acpTools = collectRuntimeAllowedTools(this.configService.get()).sort();
    const onConfigChange = (updated: ReturnType<ConfigService['get']>) => {
      this.onebot.updateConfig(updated.qq);
      const nextAcpTools = collectRuntimeAllowedTools(updated).sort();
      if (!isDeepStrictEqual(updated.acp, acpConfig) || !isDeepStrictEqual(nextAcpTools, acpTools)) {
        acpConfig = updated.acp;
        acpTools = nextAcpTools;
        this.acp.reconfigure(updated.acp);
      }
      this.directory.seedFromConfig(updated);
      if (this.onebotState === 'open') {
        void this.syncAllGroupRosters().catch(() => {});
      }
      this.pushEvent('config', 'Reloaded susuro.toml configuration', this.configService.getRedactedSummary());
    };
    this.configService.on('change', onConfigChange);
    this.detachObservers.push(() => this.configService.off('change', onConfigChange));

    const onObserved = (contact: Parameters<ContactDirectory['observeContact']>[0]) => {
      this.directory.observeContact(contact);
    };
    this.onebot.on('observed', onObserved);
    this.detachObservers.push(() => this.onebot.off('observed', onObserved));

    const onConnection = (event: QQConnectionEvent) => {
      this.onebotState = event.state;
      this.pushEvent('connection', `OneBot ${event.role} ${event.state}`, { ...event });
      if (event.state === 'open') {
        void this.syncAllGroupRosters().catch(() => {});
        void this.syncDirectory().catch(() => {});
      }
    };
    this.onebot.on('connection', onConnection);
    this.detachObservers.push(() => this.onebot.off('connection', onConnection));

    const onInbound = (inbound: QQInbound) => {
      if (inbound.kind === 'message') {
        this.recordTraffic({
          kind: 'inbound',
          ts: Date.now(),
          key: inbound.messageId ? trafficMessageKey(inbound.groupId, inbound.messageId) : undefined,
        });
      }
      this.handleInboundSseEvent(inbound);
    };
    this.onebot.on('inbound', onInbound);
    this.detachObservers.push(() => this.onebot.off('inbound', onInbound));

    const onOutbound = (result: QQActionResult) => {
      if (result.outcome === 'confirmed' && MESSAGE_SEND_ACTIONS.has(result.action)) {
        this.recordTraffic({
          kind: 'outbound',
          ts: Date.now(),
          key: result.messageId ? trafficMessageKey(result.groupId, result.messageId) : undefined,
        });
      }
      this.pushEvent('outbound', `Outbound ${result.action} (${result.outcome}) in ${result.groupId}`, {
        groupId: result.groupId,
        action: result.action,
        outcome: result.outcome,
        messageId: result.messageId,
        retcode: result.retcode,
      });
    };
    this.onebot.on('outbound', onOutbound);
    this.detachObservers.push(() => this.onebot.off('outbound', onOutbound));
  }

  private async initializeTraffic(): Promise<void> {
    try {
      this.traffic = new MessageTrafficStore(path.join(this.rootDir, '.run', 'traffic', 'messages.sqlite'));
      if (this.traffic.needsBackfill()) {
        const cutover = Date.parse(this.startedAt);
        const samples = await readTrafficBackfill(
          path.join(this.rootDir, '.run', 'awareness'),
          this.configService.get().permissions.auditDir,
          this.configService.get().qq.botId,
          cutover,
          cutover - TRAFFIC_RETENTION_MS,
        );
        this.traffic.backfill(samples);
      }
      this.traffic.prune();
    } catch {
      process.stderr.write('[susuro:traffic] unable to initialize or import message statistics\n');
    }
  }

  private recordTraffic(sample: TrafficSample): void {
    if (!this.traffic) return;
    try {
      this.traffic.record(sample);
      this.traffic.prune();
      this.trafficWriteFailed = false;
    } catch {
      if (!this.trafficWriteFailed) process.stderr.write('[susuro:traffic] unable to save message statistics\n');
      this.trafficWriteFailed = true;
    }
  }

  getMessageTraffic(): MessageTrafficResponse {
    if (!this.traffic) throw new ServiceUnavailableException('消息统计存储暂不可用');
    try {
      return this.traffic.snapshot();
    } catch {
      throw new ServiceUnavailableException('无法读取消息统计');
    }
  }

  private emitInboundEvent(inbound: QQInbound, batchedCount: number): void {
    const summary = batchedCount > 1
      ? `Inbound burst (${batchedCount} msgs), latest in ${inbound.groupId}`
      : `Inbound ${inbound.kind} in ${inbound.groupId} from ${inbound.userId}`;
    this.pushEvent('inbound', summary, {
      kind: inbound.kind,
      groupId: inbound.groupId,
      userId: inbound.userId,
      isAtBot: inbound.isAtBot,
      textPreview: inbound.text.slice(0, 120),
      batchedCount,
    });
  }

  private handleInboundSseEvent(inbound: QQInbound): void {
    const now = Date.now();
    const elapsed = now - this.lastInboundEmitAt;
    if (elapsed >= SusuroRuntimeService.INBOUND_SSE_COALESCE_MS && !this.inboundCoalesceTimer) {
      this.lastInboundEmitAt = now;
      this.emitInboundEvent(inbound, 1);
      return;
    }

    this.pendingInboundCount += 1;
    this.pendingInboundLast = inbound;
    if (!this.inboundCoalesceTimer) {
      const waitMs = Math.max(50, SusuroRuntimeService.INBOUND_SSE_COALESCE_MS - elapsed);
      this.inboundCoalesceTimer = setTimeout(() => {
        this.inboundCoalesceTimer = undefined;
        const count = this.pendingInboundCount;
        const latest = this.pendingInboundLast;
        this.pendingInboundCount = 0;
        this.pendingInboundLast = null;
        if (latest && count > 0) {
          this.lastInboundEmitAt = Date.now();
          this.emitInboundEvent(latest, count);
        }
      }, waitMs);
      this.inboundCoalesceTimer.unref?.();
    }
  }

  private pushEvent(type: ConsoleStreamEvent['type'], summary: string, data: Record<string, unknown>): void {
    const item: ConsoleStreamEvent = {
      id: `ev-${++this.eventSeq}`,
      ts: new Date().toISOString(),
      type,
      summary,
      data,
    };
    this.recentEvents.push(item);
    if (this.recentEvents.length > MAX_EVENTS) {
      this.recentEvents.shift();
    }
    this.eventSubject.next(item);
  }

  streamEvents(): Observable<{ data: unknown; id?: string; type?: string }> {
    const live$ = this.eventSubject.asObservable().pipe(
      map(ev => ({ id: ev.id, type: 'runtime', data: ev })),
    );
    const heartbeat$ = timer(0, 15_000).pipe(
      map(() => ({
        type: 'heartbeat',
        data: { ts: new Date().toISOString(), onebotState: this.onebotState },
      })),
    );
    return merge(live$, heartbeat$);
  }

  connectOneBot(): { ok: boolean; state: string } {
    if (!this.onebotStarted) {
      this.onebotStarted = true;
      this.onebot.start();
      this.pushEvent('runtime', 'Started OneBot client', {});
    }
    return { ok: true, state: this.onebotState };
  }

  async disconnectOneBot(): Promise<{ ok: boolean; state: string }> {
    if (this.onebotStarted) {
      await this.onebot.stop();
      this.onebotStarted = false;
      this.onebotState = 'disconnected';
      this.pushEvent('runtime', 'Disconnected OneBot client', {});
    }
    return { ok: true, state: this.onebotState };
  }

  getOverview() {
    const cfg = this.configService.get();
    return {
      service: 'susuro-console',
      startedAt: this.startedAt,
      rootDir: this.rootDir,
      configPath: this.configService.configPath,
      onebot: {
        started: this.onebotStarted,
        state: this.onebotState,
        connected: this.onebotState === 'open',
        botId: cfg.qq.botId,
        url: cfg.qq.url,
        hasAccessToken: Boolean(cfg.qq.accessToken),
        privateEnabled: cfg.qq.privateEnabled,
        groupCount: cfg.qq.groupIds.length,
      },
      summary: this.configService.getRedactedSummary(),
      recentEvents: [...this.recentEvents].reverse(),
    };
  }

  private syncAllGroupRosters(): Promise<void> {
    if (this.rosterSyncPromise) return this.rosterSyncPromise;
    const run = (async () => {
      const cfg = this.configService.get();
      const scopes = new Set<string>([
        ...cfg.qq.groupIds.map(id => String(id)),
        ...Object.keys(cfg.groups),
      ]);
      let synced = 0;
      for (const scopeId of scopes) {
        if (!/^\d+$/.test(scopeId)) continue;
        try {
          await this.awareness.roster.ensureFresh(scopeId, false);
          const roster = this.awareness.roster.getRoster(scopeId);
          if (roster) this.directory.observeRoster(roster);
          await this.awareness.hydrateGroupHistory(scopeId, 40);
          synced += 1;
        } catch {
          // Best-effort sync on connect
        }
      }
      if (synced > 0) {
        this.pushEvent('runtime', `Synced ${synced} group roster(s)`, { count: synced });
      }
    })().finally(() => {
      if (this.rosterSyncPromise === run) this.rosterSyncPromise = undefined;
    });
    this.rosterSyncPromise = run;
    return run;
  }

  private buildRedactedEffectiveConfig(): Record<string, unknown> {
    const cfg = this.configService.get();
    const roles: Record<string, unknown> = {};
    for (const [role, policy] of Object.entries(cfg.permissions.roles)) {
      roles[role] = {
        can_trigger: policy.canTrigger,
        can_proactive_target: policy.canProactiveTarget,
        sandbox_level: policy.sandboxLevel,
        allowed_tools: [...policy.allowedTools],
        allowed_mcp_servers: [...policy.allowedMcpServers],
        ...(policy.maxRequestsPerMin !== undefined ? { max_requests_per_min: policy.maxRequestsPerMin } : {}),
      };
    }

    const groups: Record<string, unknown> = {};
    for (const [scopeId, g] of Object.entries(cfg.groups)) {
      groups[scopeId] = stripUndefined({
        read_only: g.readOnly,
        persona: g.persona,
        awareness: g.awareness
          ? {
              roster_ttl_ms: g.awareness.rosterTtlMs,
              activity_window_1m_ms: g.awareness.activityWindow1mMs,
              activity_window_5m_ms: g.awareness.activityWindow5mMs,
              activity_window_15m_ms: g.awareness.activityWindow15mMs,
              flood_msgs_per_min: g.awareness.floodMsgsPerMin,
              max_reply_chain_depth: g.awareness.maxReplyChainDepth,
              follow_up_window_ms: g.awareness.followUpWindowMs,
              follow_up_cooldown_ms: g.awareness.followUpCooldownMs,
              ambient_enabled: g.awareness.ambientEnabled,
              ambient_cooldown_ms: g.awareness.ambientCooldownMs,
              ambient_max_per_10m: g.awareness.ambientMaxPer10m,
              ambient_keywords: g.awareness.ambientKeywords ? [...g.awareness.ambientKeywords] : undefined,
              wake_words: g.awareness.wakeWords,
              persona_wake_words: g.awareness.personaWakeWords,
            }
          : undefined,
        acp: g.acp
          ? {
              model: g.acp.model,
              reasoning_effort: g.acp.reasoningEffort,
              allowed_tools: g.acp.allowedTools ? [...g.acp.allowedTools] : undefined,
              allowed_mcp_servers: g.acp.allowedMcpServers ? [...g.acp.allowedMcpServers] : undefined,
            }
          : undefined,
      });
    }

    return stripUndefined({
      qq: {
        url: cfg.qq.url,
        event_url: cfg.qq.eventUrl,
        bot_id: cfg.qq.botId,
        group_ids: [...cfg.qq.groupIds],
        read_only_group_ids: [...cfg.qq.readOnlyGroupIds],
        high_priv_qq_set: [...cfg.qq.highPrivilegeIds],
        private_enabled: cfg.qq.privateEnabled,
        reconnect_ms: cfg.qq.reconnectMs,
        action_timeout_ms: cfg.qq.actionTimeoutMs,
        poke_action: cfg.qq.pokeAction,
      },
      acp: {
        preset: cfg.acp.preset,
        command: cfg.acp.command,
        args: [...cfg.acp.args],
        cwd: cfg.acp.cwd,
        codex_source_home: cfg.acp.codexSourceHome,
        codex_isolated_home: cfg.acp.codexIsolatedHome,
        codex_path: cfg.acp.codexPath,
        model: cfg.acp.model,
        reasoning_effort: cfg.acp.reasoningEffort,
        sandbox_mode: cfg.acp.sandboxMode,
        initial_mode: cfg.acp.initialMode,
        allowed_tools: [...cfg.acp.allowedTools],
        allowed_mcp_servers: [...cfg.acp.allowedMcpServers],
        global_skills: [...(cfg.acp.globalSkills ?? [])],
        request_timeout_ms: cfg.acp.requestTimeoutMs,
      },
      bridge: {
        system_prompt: cfg.bridge.systemPrompt,
        context_max_messages: cfg.bridge.contextMaxMessages,
        context_max_chars: cfg.bridge.contextMaxChars,
        session_idle_ms: cfg.bridge.sessionIdleMs,
        session_max_turns: cfg.bridge.sessionMaxTurns,
        async_threshold_ms: cfg.bridge.asyncThresholdMs,
        async_mode: cfg.bridge.asyncMode,
        async_max_ms: cfg.bridge.asyncMaxMs,
        async_notice: cfg.bridge.asyncNoticeEnabled,
        reply_max_chars: cfg.bridge.replyMaxChars,
        private_high_priv_only: cfg.bridge.privateHighPrivOnly,
        group_reply_triggers: cfg.bridge.groupReplyToBotTriggers,
      },
      permissions: {
        audit_enabled: cfg.permissions.auditEnabled,
        audit_dir: cfg.permissions.auditDir,
        rate_limit: {
          user_per_minute: cfg.permissions.rateLimit.userPerMinute,
          group_per_minute: cfg.permissions.rateLimit.groupPerMinute,
          superadmin_exempt: cfg.permissions.rateLimit.superadminExempt,
        },
        roles,
        user_roles: { ...cfg.permissions.userRoles },
      },
      awareness: {
        roster_ttl_ms: cfg.awareness.rosterTtlMs,
        activity_window_1m_ms: cfg.awareness.activityWindow1mMs,
        activity_window_5m_ms: cfg.awareness.activityWindow5mMs,
        activity_window_15m_ms: cfg.awareness.activityWindow15mMs,
        flood_msgs_per_min: cfg.awareness.floodMsgsPerMin,
        max_reply_chain_depth: cfg.awareness.maxReplyChainDepth,
        follow_up_window_ms: cfg.awareness.followUpWindowMs,
        follow_up_cooldown_ms: cfg.awareness.followUpCooldownMs,
        ambient_enabled: cfg.awareness.ambientEnabled,
        ambient_cooldown_ms: cfg.awareness.ambientCooldownMs,
        ambient_max_per_10m: cfg.awareness.ambientMaxPer10m,
        ambient_keywords: [...cfg.awareness.ambientKeywords],
        wake_words: cfg.awareness.wakeWords,
        persona_wake_words: cfg.awareness.personaWakeWords,
      },
      sandbox: {
        root_dir: cfg.sandbox.rootDir,
        executor: cfg.sandbox.executor,
        max_workspace_bytes: cfg.sandbox.maxWorkspaceBytes,
        max_workspace_files: cfg.sandbox.maxWorkspaceFiles,
        exec_timeout_ms: cfg.sandbox.execTimeoutMs,
        max_output_bytes: cfg.sandbox.maxOutputBytes,
        network_enabled: cfg.sandbox.networkEnabled,
        docker_image: cfg.sandbox.dockerImage,
      },
      firewall: firewallConfigToTomlMap(cfg.firewall),
      gateway_models: cfg.gatewayModels,
      groups,
    }) as Record<string, unknown>;
  }

  async readRawToml(): Promise<{
    configPath: string;
    exists: boolean;
    rawToml: string;
    parsed: Record<string, unknown>;
    effective: Record<string, unknown>;
    summary: Record<string, unknown>;
  }> {
    const configPath = this.configService.configPath;
    const exists = existsSync(configPath);
    const rawToml = exists ? await readFile(configPath, 'utf8') : '';
    let parsed: Record<string, unknown> = {};
    if (rawToml.trim()) {
      try {
        parsed = TomlConfigSchema.parse(toPlainObject(parseToml(rawToml))) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
    }
    return {
      configPath,
      exists,
      rawToml,
      parsed,
      effective: this.buildRedactedEffectiveConfig(),
      summary: this.configService.getRedactedSummary(),
    };
  }

  private serializeConfigMutation<T>(mutate: () => Promise<T>): Promise<T> {
    const result = this.configMutation.then(mutate);
    this.configMutation = result.then(() => undefined, () => undefined);
    return result;
  }

  private async readValidatedToml(): Promise<Record<string, unknown>> {
    const configPath = this.configService.configPath;
    try {
      const raw = await readFile(configPath, 'utf8');
      return raw.trim() ? TomlConfigSchema.parse(toPlainObject(parseToml(raw))) as Record<string, unknown> : {};
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw new UnprocessableEntityException('susuro.toml 无法读取或校验');
    }
  }

  private parseGatewayModelSettings(body: unknown): GatewayModelConfig {
    const result = GatewayModelTomlSchema.safeParse(body);
    if (!result.success) {
      if (result.error.issues.some(issue => issue.path[0] === 'asr')) {
        throw new UnprocessableEntityException('音频转写需要本机 HTTP 服务地址，例如 http://127.0.0.1:18082');
      }
      if (result.error.issues.some(issue => issue.path[0] === 'tts')) {
        throw new UnprocessableEntityException('语音合成配置无效，请检查本机 HTTP 服务地址、模型标识和音色名称');
      }
      throw new UnprocessableEntityException('网关模型配置无效，请检查模型和 Provider');
    }
    return result.data;
  }

  private async inspectGatewayModels(config: GatewayModelConfig): Promise<GatewayModelSettingsResponse> {
    try {
      return await inspectGatewayModelSettings(config);
    } catch {
      throw new UnprocessableEntityException('无法读取网关模型或 Provider 凭据状态');
    }
  }

  getModelSettings(): Promise<GatewayModelSettingsResponse> {
    return this.configMutation.then(() => this.inspectGatewayModels(this.configService.get().gatewayModels));
  }

  previewModelSettings(body: unknown): Promise<GatewayModelSettingsResponse> {
    const settings = this.parseGatewayModelSettings(body);
    return this.configMutation.then(() => this.inspectGatewayModels(settings));
  }

  updateModelSettings(body: unknown): Promise<GatewayModelSettingsResponse> {
    return this.serializeConfigMutation(async () => {
      const settings = this.parseGatewayModelSettings(body);
      const result = await this.inspectGatewayModels(settings);
      const parsed = await this.readValidatedToml();
      if (Object.keys(settings).length) parsed.gateway_models = settings;
      else delete parsed.gateway_models;
      await this.saveStructuredConfig(parsed);
      return result;
    });
  }

  updateGatewayModelProvider(id: string, body: unknown): Promise<GatewayModelSettingsResponse> {
    return this.serializeConfigMutation(async () => {
      const config = this.configService.get().gatewayModels;
      const settings = this.parseGatewayModelSettings({
        ...config,
        providers: { ...config.providers, [id]: body },
      });
      const result = await this.inspectGatewayModels(settings);
      const parsed = await this.readValidatedToml();
      parsed.gateway_models = settings;
      await this.saveStructuredConfig(parsed);
      return result;
    });
  }

  updateModelCredential(id: string, body: unknown): Promise<GatewayModelSettingsResponse> {
    const values = record(body);
    const key = values.key;
    const expectedUrl = values.base_url;
    if (!Object.hasOwn(values, 'key') || Object.keys(values).some(field => field !== 'key' && field !== 'base_url')
      || (Object.hasOwn(values, 'base_url') && typeof expectedUrl !== 'string')
      || (key !== null && (typeof key !== 'string' || !key || key.length > 4096 || /[\s\p{Cc}]/u.test(key)))) {
      throw new UnprocessableEntityException('凭据格式无效');
    }
    return this.serializeConfigMutation(async () => {
      const config = this.configService.get().gatewayModels;
      if (expectedUrl !== undefined && config.providers?.[id]?.base_url !== expectedUrl) {
        throw new ConflictException('Provider 的 Base URL 已更改，请刷新配置后重试');
      }
      try {
        await updateGatewayProviderCredential(config, id, key);
      } catch {
        throw new UnprocessableEntityException('无法更新此 Provider 的凭据');
      }
      this.pushEvent('config', 'Updated gateway Provider credentials', {});
      return this.inspectGatewayModels(config);
    });
  }

  async testGatewayModelProvider(id: string): Promise<GatewayProviderTestResponse> {
    const config = await this.configMutation.then(() => this.configService.get().gatewayModels);
    const endpoint = await resolveGatewayProviderEndpoint(config, id);
    if (!endpoint) {
      throw new NotFoundException(`Provider "${id}" 未保存，请先保存 Provider 配置后再测试连通性`);
    }
    return await probeGatewayProvider(endpoint);
  }

  getGatewayModelsConfig(): GatewayModelConfig {
    return this.configService.get().gatewayModels;
  }

  getAwarenessDir(): string {
    return path.join(this.rootDir, '.run', 'awareness');
  }

  isOneBotConnected(): boolean {
    return this.onebotState === 'open';
  }

  getDirectoryGroupLabel(scopeId: string): string | undefined {
    const cfg = this.configService.get();
    if (scopeId.startsWith('private:')) {
      const uid = Number(scopeId.slice('private:'.length));
      if (!Number.isFinite(uid)) return undefined;
      const res = this.directory.search(cfg, String(uid), 'user', 5);
      return res.users.find(u => u.userId === uid)?.displayName;
    }
    const gid = Number(scopeId);
    if (!Number.isFinite(gid)) return undefined;
    const res = this.directory.search(cfg, String(gid), 'group', 5);
    return res.groups.find(g => g.groupId === gid)?.groupName;
  }

  emitScheduledTaskEvent(summary: string, data: Record<string, unknown>): void {
    this.pushEvent('scheduled_task', summary, data);
  }

  emitMemoryEvent(summary: string, data: Record<string, unknown>): void {
    this.pushEvent('memory', summary, data);
  }

  getConfiguredScopeIds(): string[] {
    const cfg = this.configService.get();
    return [
      ...new Set([
        ...cfg.qq.groupIds.map(id => String(id)),
        ...Object.keys(cfg.groups),
      ]),
    ];
  }

  getAwarenessTimeline(scopeId: string, limit = 500) {
    return this.awareness.getTimeline(scopeId, limit);
  }

  private async readAcpConfigStatus(): Promise<AcpConfigStatusResponse> {
    try {
      const config = await inspectCodexNativeSettings(this.configService.get().acp);
      return { ...config, runtime: this.acp.getRuntimeStatus() };
    } catch {
      throw new UnprocessableEntityException('无法读取 Codex 的原生模型配置');
    }
  }

  getAcpConfigStatus(): Promise<AcpConfigStatusResponse> {
    return this.configMutation.then(() => this.readAcpConfigStatus());
  }

  updateAcpCredential(body: unknown): Promise<AcpConfigStatusResponse> {
    const fields = record(body);
    const { providerId, baseUrl, key } = fields;
    if (Object.keys(fields).length !== 3 || typeof providerId !== 'string' || typeof baseUrl !== 'string'
      || (key !== null && (typeof key !== 'string' || !/^[!-~]{1,2048}$/u.test(key)))) {
      throw new UnprocessableEntityException('ACP 凭据格式无效');
    }

    return this.serializeConfigMutation(async () => {
      let written: boolean;
      try {
        written = await updateAcpProviderApiKey(this.configService.get().acp, { providerId, baseUrl, key });
      } catch {
        throw new UnprocessableEntityException('无法更新 ACP Provider 的密钥');
      }
      if (!written) throw new ConflictException('ACP Provider 或 Base URL 已变化，请刷新后重试');
      void this.acp.requestReload().catch(() => undefined);
      return this.readAcpConfigStatus();
    });
  }

  private async readAcpSkillCatalog(): Promise<AcpSkillsResponse['skills']> {
    try {
      return await getGlobalAcpSkillCatalog();
    } catch {
      throw new ServiceUnavailableException('无法读取 ACP Skills 列表');
    }
  }

  private acpSkillStatus(skills: AcpSkillsResponse['skills']): AcpSkillsResponse {
    const acp = this.configService.get().acp;
    const { state, pendingRestart, globalSkills } = this.acp.getRuntimeStatus();
    return {
      supported: acp.preset === 'codex' && !acp.command,
      skills,
      enabled: acp.globalSkills ?? [],
      active: globalSkills ?? [],
      runtime: { state, pendingRestart },
    };
  }

  getAcpSkills(): Promise<AcpSkillsResponse> {
    return this.configMutation.then(async () => this.acpSkillStatus(await this.readAcpSkillCatalog()));
  }

  updateAcpSkills(body: unknown): Promise<AcpSkillsResponse> {
    const fields = record(body);
    const { enabled } = fields;
    if (Object.keys(fields).length !== 1 || !Array.isArray(enabled)
      || !enabled.every(id => typeof id === 'string') || new Set(enabled).size !== enabled.length) {
      throw new BadRequestException('请提供有效的全局 Skill 列表');
    }
    return this.serializeConfigMutation(async () => {
      const acp = this.configService.get().acp;
      if (acp.preset !== 'codex' || acp.command) {
        throw new ConflictException('全局 Skills 适用于内置 Codex ACP');
      }

      const skills = await this.readAcpSkillCatalog();
      const available = new Set(skills.map(skill => skill.id));
      if (!enabled.every(id => available.has(id))) {
        throw new UnprocessableEntityException('列表中包含未安装的 Skill');
      }
      const stored = await this.readValidatedToml();
      if (!isDeepStrictEqual(record(stored.acp).global_skills, enabled)) {
        stored.acp = { ...record(stored.acp), global_skills: enabled };
        await this.saveStructuredConfig(stored);
      }
      return this.acpSkillStatus(skills);
    });
  }

  updateAcpNativeModelSettings(body: unknown): Promise<AcpConfigStatusResponse> {
    return this.serializeConfigMutation(async () => {
      try {
        await updateCodexNativeSettings(this.configService.get().acp, body);
      } catch {
        throw new UnprocessableEntityException('Codex 原生模型配置无效或无法写入');
      }
      void this.acp.requestReload().catch(() => undefined);
      return this.readAcpConfigStatus();
    });
  }

  reloadAcpNativeConfig(): Promise<AcpConfigStatusResponse> {
    return this.serializeConfigMutation(async () => {
      const status = await this.readAcpConfigStatus();
      void this.acp.requestReload().catch(() => undefined);
      return { ...status, runtime: this.acp.getRuntimeStatus() };
    });
  }

  private async persistConfigToml(rawToml: string): Promise<void> {
    const configPath = this.configService.configPath;
    const temporary = `${configPath}.${randomUUID()}.tmp`;
    await mkdir(path.dirname(configPath), { recursive: true });
    try {
      await writeFile(temporary, rawToml, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await rename(temporary, configPath);
    } catch {
      await unlink(temporary).catch(() => undefined);
      throw new UnprocessableEntityException('无法写入 susuro.toml');
    }
    if (!this.configService.reload().ok) throw new UnprocessableEntityException('无法重新加载 susuro.toml');
  }

  writeAndReloadToml(rawToml: string) {
    return this.serializeConfigMutation(() => this.saveRawConfig(rawToml));
  }

  private async saveRawConfig(rawToml: string): Promise<{
    ok: true;
    rawToml: string;
    parsed: Record<string, unknown>;
    effective: Record<string, unknown>;
    summary: Record<string, unknown>;
  }> {
    if (typeof rawToml !== 'string') {
      throw new BadRequestException('rawToml must be a string');
    }

    let parsed: Record<string, unknown>;
    try {
      const obj = rawToml.trim() ? toPlainObject(parseToml(rawToml)) : {};
      parsed = TomlConfigSchema.parse(obj) as Record<string, unknown>;
    } catch {
      throw new BadRequestException({ error: 'invalid_toml', message: 'susuro.toml 格式或字段无效' });
    }
    await this.persistConfigToml(rawToml);

    return {
      ok: true,
      rawToml,
      parsed,
      effective: this.buildRedactedEffectiveConfig(),
      summary: this.configService.getRedactedSummary(),
    };
  }

  writeAndReloadStructured(config: unknown, preserveGatewayModels = false) {
    return this.serializeConfigMutation(async () => {
      if (!preserveGatewayModels || !config || typeof config !== 'object' || Array.isArray(config)) {
        return this.saveStructuredConfig(config);
      }
      const stored = await this.readValidatedToml();
      const submitted: Record<string, unknown> = { ...config, gateway_models: stored.gateway_models };
      const acp = submitted.acp;
      const globalSkills = record(stored.acp).global_skills;
      if (acp !== null && typeof acp === 'object' && !Array.isArray(acp)) {
        submitted.acp = { ...record(acp), global_skills: globalSkills };
      } else if (acp === undefined && globalSkills !== undefined) {
        submitted.acp = { global_skills: globalSkills };
      }
      return this.saveStructuredConfig(submitted);
    });
  }

  private async saveStructuredConfig(config: unknown): Promise<{
    ok: true;
    rawToml: string;
    parsed: Record<string, unknown>;
    effective: Record<string, unknown>;
    summary: Record<string, unknown>;
  }> {
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new BadRequestException('config must be an object');
    }

    let validated: Record<string, unknown>;
    let rawToml: string;
    try {
      const cleaned = stripUndefined(config);
      validated = TomlConfigSchema.parse(cleaned) as Record<string, unknown>;
      rawToml = `${stringifyToml(validated)}\n`;
      // Round-trip sanity check
      TomlConfigSchema.parse(toPlainObject(parseToml(rawToml)));
    } catch {
      throw new BadRequestException({ error: 'invalid_config', message: 'susuro.toml 格式或字段无效' });
    }
    await this.persistConfigToml(rawToml);

    return {
      ok: true,
      rawToml,
      parsed: validated,
      effective: this.buildRedactedEffectiveConfig(),
      summary: this.configService.getRedactedSummary(),
    };
  }

  reloadToml() {
    return this.serializeConfigMutation(async () => {
      const res = this.configService.reload();
      if (!res.ok) {
        throw new BadRequestException({
          error: 'reload_failed',
          message: '无法重新加载 susuro.toml',
        });
      }
      return {
        ok: true,
        effective: this.buildRedactedEffectiveConfig(),
        summary: this.configService.getRedactedSummary(),
      };
    });
  }

  listGroups() {
    const cfg = this.configService.get();
    const scopes = [
      ...cfg.qq.groupIds.map(id => String(id)),
      ...Object.keys(cfg.groups).filter(k => !cfg.qq.groupIds.includes(Number(k))),
    ];
    return scopes.map(scopeId => this.buildGroupSummary(scopeId));
  }

  private buildGroupSummary(scopeId: string) {
    const effective = this.configService.getEffectiveGroupConfig(scopeId);
    const snapshot = this.awareness.buildSnapshot(scopeId);
    const roster = this.awareness.roster.getRoster(scopeId);
    const digest = this.awareness.buildConversationDigest(scopeId);
    const activeSpeakers = this.awareness.getSpeakerStats(scopeId).slice(0, 6);
    const latest = this.awareness.getTimeline(scopeId, 1).at(-1);
    const session = this.bridge.getLoopStatus(scopeId);

    return {
      scopeId,
      groupName: snapshot.groupName ?? null,
      memberCount: snapshot.memberCount ?? roster?.members.size ?? 0,
      readOnly: effective.readOnly,
      persona: effective.persona ?? null,
      activity: snapshot.activity,
      activeSpeakerLabels: snapshot.activeSpeakerLabels,
      activeSpeakers,
      topics: digest.topics,
      headline: digest.headline,
      lastMessage: latest
        ? {
            id: latest.id,
            userId: latest.userId,
            displayName: latest.displayName,
            isBot: latest.isBot,
            text: latest.text,
            ts: latest.ts,
          }
        : null,
      timelineCount: this.awareness.getTimelineCount(scopeId),
      sessionBusy: session.busy || session.activeTaskCount > 0,
      awarenessConfig: effective.awareness,
      firewallConfig: effective.firewall,
    };
  }

  getGroupDetail(scopeId: string, timelineLimit = 80, beforeTs?: number) {
    const effective = this.configService.getEffectiveGroupConfig(scopeId);
    const cfg = this.configService.get();
    const summary = this.buildGroupSummary(scopeId);
    const roster = this.awareness.roster.getRoster(scopeId);
    const speakerStats = this.awareness.getSpeakerStats(scopeId);
    const statsMap = new Map(speakerStats.map(s => [s.userId, s]));
    const cutoff5m = Date.now() - effective.awareness.activityWindow5mMs;

    const mergedIds = new Set<number>([
      ...(roster ? [...roster.members.keys()] : []),
      ...speakerStats.map(s => s.userId),
    ]);

    const members = [...mergedIds]
      .map(userId => {
        const m = roster?.members.get(userId);
        const stat = statsMap.get(userId);
        const isBot = userId === cfg.qq.botId || Boolean(stat?.isBot);
        const qqRole = m?.role ?? stat?.qqRole;
        const lastActiveAt =
          m?.lastActiveAt !== undefined && stat?.lastActiveAt !== undefined
            ? Math.max(m.lastActiveAt, stat.lastActiveAt)
            : (stat?.lastActiveAt ?? m?.lastActiveAt ?? null);
        return {
          userId,
          displayName: isBot
            ? 'Susuro(Bot)'
            : (m?.card || m?.nickname || stat?.displayName || `QQ:${userId}`),
          nickname: m?.nickname ?? null,
          card: m?.card ?? null,
          role: qqRole ?? (isBot ? 'bot' : 'member'),
          permissionRole: this.permission.resolveRole({ scopeId, userId, qqRole }),
          lastActiveAt,
          messageCountRecent: stat?.messageCount ?? 0,
          lastMessagePreview: stat?.lastMessagePreview ?? null,
          isBot,
          isActive5m: lastActiveAt !== null && lastActiveAt >= cutoff5m,
        };
      })
      .sort((a, b) => a.userId - b.userId);

    const allTimeline = this.awareness.getTimeline(scopeId, 200);
    const filteredTimeline = beforeTs !== undefined && Number.isFinite(beforeTs)
      ? allTimeline.filter(item => item.ts < beforeTs)
      : allTimeline;
    const hasMoreTimeline = filteredTimeline.length > timelineLimit;
    const pageTimeline = filteredTimeline.slice(-timelineLimit);
    const oldestTimelineTs = pageTimeline.length > 0 ? pageTimeline[0]!.ts : null;

    const imageMsgIds: string[] = [];
    const audioMsgIds: string[] = [];
    const flags = pageTimeline.map(item => {
      const hasImages = item.imageCount > 0 || /\[(?:图片|商城表情)\]/u.test(item.text);
      const mayHaveAudio = /\[(?:语音|音频|文件:|合并转发)/u.test(item.text) || !item.text.trim();
      const showMedia = Boolean(!item.recalled && item.messageId && (item.kind === 'message' || item.kind === 'bot_reply'));
      if (showMedia && hasImages && item.messageId) imageMsgIds.push(item.messageId);
      if (showMedia && mayHaveAudio && item.messageId) audioMsgIds.push(item.messageId);
      return { hasImages, mayHaveAudio, showMedia };
    });
    const imageMap = this.images.getMany(scopeId, imageMsgIds);
    const audioMap = this.audio.getMany(scopeId, audioMsgIds);

    const timeline = pageTimeline.map((item, idx) => {
      const { hasImages, mayHaveAudio, showMedia } = flags[idx]!;
      return {
        ...item,
        ...(showMedia && (hasImages || mayHaveAudio) ? {
          mediaRecognition: {
            image: hasImages && item.messageId ? imageMap.get(item.messageId) : undefined,
            audio: mayHaveAudio && item.messageId ? (audioMap.get(item.messageId) ?? []) : [],
          },
        } : {}),
        permissionRole: this.permission.resolveRole({
          scopeId,
          userId: item.userId,
          qqRole: item.qqRole,
        }),
      };
    });

    const digest = this.awareness.buildConversationDigest(scopeId);
    const threads = this.awareness.extractThreads(scopeId, 8);
    const session = this.bridge.getLoopStatus(scopeId);

    const extensions: GroupExtensionSlot[] = [
      {
        key: 'situation_policy',
        title: '介入与上下文策略',
        kind: 'kv',
        items: [
          {
            label: '主动介入',
            value: effective.awareness.ambientEnabled ? '开' : '关',
            tone: effective.awareness.ambientEnabled ? 'ok' : 'default',
          },
          {
            label: '跟进窗口',
            value: `${Math.round(effective.awareness.followUpWindowMs / 1000)}s`,
          },
          {
            label: '刷屏阈值',
            value: `${effective.awareness.floodMsgsPerMin}/m`,
          },
          {
            label: '上下文上限',
            value: `${cfg.bridge.contextMaxMessages} 条`,
          },
        ],
      },
    ];

    return {
      ...summary,
      rosterUpdatedAt: roster?.updatedAt ?? null,
      members,
      digest,
      timeline,
      hasMoreTimeline,
      oldestTimelineTs,
      threads,
      session,
      extensions,
    };
  }

  async refreshGroupRoster(scopeId: string) {
    await this.awareness.roster.ensureFresh(scopeId, true);
    const roster = this.awareness.roster.getRoster(scopeId);
    if (roster) this.directory.observeRoster(roster);
    await this.awareness.hydrateGroupHistory(scopeId, 40).catch(() => {});
    return this.getGroupDetail(scopeId);
  }

  getDirectoryOverview(options?: DirectoryQueryOptions): DirectoryOverviewResponse {
    const cfg = this.configService.get();
    return this.directory.queryDirectory(cfg, options);
  }

  searchDirectory(
    q = '',
    type: 'all' | 'group' | 'user' = 'all',
    limit = 30,
  ): DirectorySearchResponse {
    const cfg = this.configService.get();
    const res = this.directory.search(cfg, q, type, limit);
    return {
      query: q,
      groups: res.groups,
      users: res.users,
    };
  }

  async syncDirectory(options?: DirectoryQueryOptions): Promise<DirectoryOverviewResponse & {
    groupsAdded: number;
    usersAdded: number;
    syncedAt: number;
  }> {
    const cfg = this.configService.get();
    this.directory.seedFromConfig(cfg);
    for (const gid of cfg.qq.groupIds) {
      const roster = this.awareness.roster.getRoster(String(gid));
      if (roster) this.directory.observeRoster(roster);
    }
    const result = this.onebotState === 'open'
      ? await this.directory.syncFromOneBot(this.onebot)
      : { groupsAdded: 0, usersAdded: 0, syncedAt: Date.now() };
    this.pushEvent('runtime', 'Synced contact directory', {
      groupsAdded: result.groupsAdded,
      usersAdded: result.usersAdded,
    });
    return {
      ...result,
      ...this.getDirectoryOverview(options),
    };
  }

  async sendTestMessage(scopeId: string, text: string) {
    const cleanText = text?.trim();
    if (!cleanText) {
      throw new BadRequestException('text is required');
    }

    const action = scopeId.startsWith('private:') ? 'send_private_msg' : 'send_group_msg';
    const verdict = this.firewall.inspectOutbound({
      scopeId,
      action,
      text: cleanText,
    });

    if (!verdict.allowed) {
      return {
        sent: false,
        firewall: verdict,
      };
    }
    if (!verdict.text.trim()) {
      return { sent: false, firewall: verdict, reason: 'empty_payload' };
    }

    if (this.onebotState !== 'open') {
      throw new BadRequestException('OneBot gateway is not connected');
    }

    const segments: QQSendSegment[] = [{ type: 'text', data: { text: verdict.text } }];
    if (scopeId.startsWith('private:')) {
      const userId = Number(scopeId.slice('private:'.length));
      if (!Number.isSafeInteger(userId) || userId <= 0) {
        throw new BadRequestException('Invalid private scopeId');
      }
      const receipt = await this.onebot.send(scopeId, {
        action: 'send_private_msg',
        params: { user_id: userId, message: segments },
      });
      if (receipt.outcome === 'confirmed') {
        this.awareness.recordBotReply(scopeId, receipt.messageId, userId, verdict.text);
      }
      return { sent: receipt.outcome === 'confirmed', firewall: verdict, receipt };
    }

    const groupId = Number(scopeId);
    if (!Number.isSafeInteger(groupId) || groupId <= 0) {
      throw new BadRequestException('Invalid group scopeId');
    }
    const receipt = await this.onebot.send(scopeId, {
      action: 'send_group_msg',
      params: { group_id: groupId, message: segments },
    });
    if (receipt.outcome === 'confirmed') {
      this.awareness.recordBotReply(scopeId, receipt.messageId, 0, verdict.text);
    }
    return { sent: receipt.outcome === 'confirmed', firewall: verdict, receipt };
  }

  getFirewallOverview(): FirewallOverviewResponse {
    const cfg = this.configService.get();
    const groupIds = new Set<string>([
      ...cfg.qq.groupIds.map(id => String(id)),
      ...Object.keys(cfg.groups).filter(k => /^\d+$/u.test(k)),
    ]);

    const summarizeScope = (
      scopeId: string,
      scopeType: FirewallScopeSummary['scopeType'],
      label: string,
    ): FirewallScopeSummary => {
      const fw = scopeType === 'global'
        ? cfg.firewall
        : this.configService.getEffectiveGroupConfig(scopeType === 'private' ? 'private:0' : scopeId).firewall;
      const overrideRaw = scopeType === 'global'
        ? undefined
        : scopeType === 'private'
          ? cfg.groups['private']?.firewall
          : cfg.groups[scopeId]?.firewall;
      const overrideMap = firewallConfigToTomlMap(overrideRaw);
      const overrideFieldCount = Object.keys(overrideMap).length;
      const statsMap = this.firewall.getScopeStageStats(scopeId);
      let blockedCount = 0;
      let modifiedCount = 0;
      let flaggedCount = 0;
      for (const s of Object.values(statsMap)) {
        blockedCount += s.blocked;
        modifiedCount += s.modified;
        flaggedCount += s.flagged;
      }
      return {
        scopeId,
        scopeType,
        label,
        enabled: fw.enabled,
        hasOverride: overrideFieldCount > 0,
        overrideFieldCount,
        blockedCount,
        modifiedCount,
        flaggedCount,
      };
    };

    const scopes: FirewallScopeSummary[] = [
      summarizeScope('global', 'global', '全局默认'),
      ...[...groupIds].map(id => {
        const rosterName = this.awareness.roster.getRoster(id)?.groupName;
        return summarizeScope(id, 'group', rosterName ? `${rosterName} (${id})` : `群 ${id}`);
      }),
      summarizeScope('private', 'private', '私聊默认'),
    ];

    const defaultScopeId = cfg.qq.groupIds[0] ? String(cfg.qq.groupIds[0]) : 'global';

    return {
      scopes,
      defaultScopeId,
      global: firewallConfigToTomlMap(cfg.firewall),
      groupOverrides: Object.fromEntries(
        Object.entries(cfg.groups)
          .filter(([, value]) => Boolean(value.firewall))
          .map(([key, value]) => [key, firewallConfigToTomlMap(value.firewall)]),
      ),
      directorySummary: this.directory.getSummary(cfg),
    };
  }

  private resolveScopeMeta(scopeId: string): {
    scopeType: FirewallScopeSummary['scopeType'];
    label: string;
    effectiveKey: string;
    overrideKey: string | null;
  } {
    if (scopeId === 'global') {
      return { scopeType: 'global', label: '全局默认', effectiveKey: 'global', overrideKey: null };
    }
    if (scopeId === 'private' || scopeId.startsWith('private:')) {
      return {
        scopeType: 'private',
        label: scopeId === 'private' ? '私聊默认' : `私聊 ${scopeId.slice('private:'.length)}`,
        effectiveKey: scopeId === 'private' ? 'private:0' : scopeId,
        overrideKey: scopeId,
      };
    }
    const rosterName = this.awareness.roster.getRoster(scopeId)?.groupName;
    return {
      scopeType: 'group',
      label: rosterName ? `${rosterName} (${scopeId})` : `群 ${scopeId}`,
      effectiveKey: scopeId,
      overrideKey: scopeId,
    };
  }

  getFirewallScopePipeline(scopeId: string): FirewallScopePipelineResponse {
    const cfg = this.configService.get();
    const meta = this.resolveScopeMeta(scopeId);
    const effectiveGroup = meta.scopeType === 'global'
      ? {
          firewall: cfg.firewall,
          acp: cfg.acp,
        }
      : this.configService.getEffectiveGroupConfig(meta.effectiveKey);

    const fw = effectiveGroup.firewall;
    const overrideRaw = meta.overrideKey ? cfg.groups[meta.overrideKey]?.firewall : undefined;
    const overrideMap = firewallConfigToTomlMap(overrideRaw);
    const statsByStage = this.firewall.getScopeStageStats(scopeId);
    const loopStatus = meta.scopeType === 'global'
      ? { busy: false, hasPrimarySession: false, turnCount: 0 }
      : this.bridge.getLoopStatus(meta.effectiveKey);

    const agentDownstream: FirewallAgentDownstreamInfo = {
      preset: effectiveGroup.acp.preset,
      model: effectiveGroup.acp.model ?? 'from-codex-config',
      reasoningEffort: effectiveGroup.acp.reasoningEffort,
      sandboxMode: effectiveGroup.acp.sandboxMode,
      allowedTools: [...effectiveGroup.acp.allowedTools],
      allowedMcpServers: [...effectiveGroup.acp.allowedMcpServers],
      sessionBusy: loopStatus.busy,
      hasPrimarySession: loopStatus.hasPrimarySession,
      turnCount: loopStatus.turnCount,
    };

    const makeStage = (
      order: number,
      stageId: FirewallStageId,
      title: string,
      kind: FirewallStageDescriptor['kind'],
      enabled: boolean,
      configKeys: readonly string[],
      badges: readonly FirewallStageBadge[],
    ): FirewallStageDescriptor => {
      const isFirewallStage = (kind === 'inbound' || kind === 'outbound') && stageId !== 'memory_ingest';
      const stats: FirewallStageStats = (stageId === 'message_source' ? undefined : statsByStage[stageId]) ?? {
        passed: 0,
        blocked: 0,
        modified: 0,
        flagged: 0,
        lastTriggeredAt: null,
        lastReason: null,
      };
      return {
        order,
        stageId,
        title,
        kind,
        isFirewallStage,
        enabled,
        editable: isFirewallStage,
        hasOverride: isFirewallStage && configKeys.some(k => overrideMap[k] !== undefined),
        status: kind === 'upstream' || kind === 'downstream' ? kind : enabled ? 'active' : 'disabled',
        badges,
        configKeys,
        stats,
      };
    };

    const inboundActive = fw.enabled && fw.inboundEnabled;
    const outboundActive = fw.enabled && fw.outboundEnabled;

    const stages: FirewallStageDescriptor[] = [
      makeStage(
        1,
        'message_source',
        '上游',
        'upstream',
        true,
        [],
        [],
      ),
      makeStage(
        2,
        'admission',
        '准入',
        'inbound',
        inboundActive,
        [
          'enabled',
          'inbound_enabled',
          'allowed_groups',
          'blocked_groups',
          'allow_private',
          'allow_friend_private',
          'allow_group_temp_private',
          'allow_stranger_private',
          'private_allowed_groups',
          'private_allowed_users',
          'private_blocked_users',
        ],
        [
          { label: '白名单', value: fw.allowedGroups.length ? `${fw.allowedGroups.length} 群` : '全量允许', tone: 'ok' },
          { label: '拦截群', value: `${fw.blockedGroups.length}`, tone: fw.blockedGroups.length ? 'warn' : 'default' },
          { label: '好友私聊', value: fw.allowPrivate && fw.allowFriendPrivate ? '允许' : '拒绝', tone: fw.allowPrivate && fw.allowFriendPrivate ? 'ok' : 'warn' },
          { label: '群临时私聊', value: fw.allowPrivate && fw.allowGroupTempPrivate ? '允许' : '拒绝', tone: fw.allowPrivate && fw.allowGroupTempPrivate ? 'warn' : 'default' },
          { label: '陌生人私聊', value: fw.allowPrivate && fw.allowStrangerPrivate ? '允许' : '拒绝' },
        ],
      ),
      makeStage(
        3,
        'user_blacklist',
        '黑白名单',
        'inbound',
        inboundActive,
        ['blocked_users'],
        [
          { label: '黑名单', value: `${fw.blockedUsers.length} 人`, tone: fw.blockedUsers.length ? 'warn' : 'default' },
        ],
      ),
      makeStage(
        4,
        'inbound_fulltext',
        '全文匹配',
        'inbound',
        inboundActive,
        [
          'max_inbound_chars',
          'inbound_oversize_action',
          'builtin_prompt_injection_guard',
          'prompt_injection_action',
          'inbound_deny_patterns',
        ],
        [
          {
            label: '注入防护',
            value: fw.builtinPromptInjectionGuard ? fw.promptInjectionAction : '关闭',
            tone: fw.builtinPromptInjectionGuard ? 'ok' : 'warn',
          },
          { label: '字符上限', value: `${fw.maxInboundChars} (${fw.inboundOversizeAction})` },
          { label: '正则', value: `${fw.inboundDenyPatterns.length}` },
        ],
      ),
      makeStage(
        5,
        'inbound_semantic',
        '语义匹配',
        'inbound',
        inboundActive && fw.semanticEnabled,
        [
          'semantic_enabled',
          'semantic_text_enabled',
          'semantic_image_enabled',
          'semantic_action',
          'semantic_deny_topics',
          'block_inbound_images',
          'max_inbound_images',
        ],
        [
          { label: '文本语义', value: fw.semanticTextEnabled ? fw.semanticAction : '关闭', tone: fw.semanticTextEnabled ? 'ok' : 'default' },
          {
            label: '图片语义',
            value: !fw.semanticImageEnabled
              ? '关闭'
              : fw.blockInboundImages
                ? `拦截 (${fw.semanticAction})`
                : `≤${fw.maxInboundImages} 张`,
            tone: fw.blockInboundImages ? 'warn' : 'default',
          },
          { label: '主题词', value: `${fw.semanticDenyTopics.length}` },
        ],
      ),
      makeStage(
        6,
        'group_context',
        '上下文',
        'inbound',
        inboundActive,
        ['inbound_dedup_window_ms', 'inbound_max_per_minute', 'validate_reply_content'],
        [
          { label: '去抖', value: `${fw.inboundDedupWindowMs}ms` },
          { label: '去高频', value: fw.inboundMaxPerMinute > 0 ? `${fw.inboundMaxPerMinute}/m` : '关闭' },
          { label: '引用校验', value: fw.validateReplyContent ? '开' : '关', tone: fw.validateReplyContent ? 'ok' : 'default' },
        ],
      ),
      makeStage(
        7,
        'protocol_match',
        '协议匹配',
        'inbound',
        inboundActive,
        [
          'allowed_inbound_kinds',
          'max_event_skew_sec',
          'allowed_time_windows',
          'block_inbound_forward',
          'max_inbound_mentions',
        ],
        [
          { label: '事件类型', value: `${fw.allowedInboundKinds.length}` },
          { label: '时间窗', value: fw.allowedTimeWindows.length ? `${fw.allowedTimeWindows.length} 段` : '全天' },
          { label: '时间偏差', value: fw.maxEventSkewSec > 0 ? `${fw.maxEventSkewSec}s` : '不限' },
          { label: '合并转发', value: fw.blockInboundForward ? '拦截' : '放行' },
          { label: '@上限', value: `${fw.maxInboundMentions}` },
        ],
      ),
      makeStage(
        8,
        'memory_ingest',
        '记忆',
        'inbound',
        inboundActive && (fw.memoryIngestEnabled || fw.memoryRecallEnabled || fw.scheduledTaskAgentEnabled),
        ['memory_ingest_enabled', 'memory_auto_consolidate', 'memory_recall_enabled', 'scheduled_task_agent_enabled'],
        (() => {
          const statBadges = this.memoryPipelineBadgesProvider?.(scopeId).badges ?? [];
          const modeBadge: FirewallStageBadge = fw.memoryIngestEnabled && fw.memoryRecallEnabled
            ? { label: '模式', value: '输入+主动召回', tone: 'ok' }
            : fw.memoryIngestEnabled
              ? { label: '模式', value: '仅输入', tone: 'ok' }
              : fw.memoryRecallEnabled
                ? { label: '模式', value: '仅召回', tone: 'ok' }
                : { label: '模式', value: '已关闭', tone: 'warn' };
          const recallBadge: FirewallStageBadge = {
            label: '主动召回',
            value: fw.memoryRecallEnabled ? '开启' : '关闭',
            ...(fw.memoryRecallEnabled ? { tone: 'ok' as const } : {}),
          };
          const autoBadge: FirewallStageBadge = {
            label: '自动梳理',
            value: fw.memoryAutoConsolidate ? '开启' : '关闭',
            ...(fw.memoryAutoConsolidate ? { tone: 'ok' as const } : {}),
          };
          return [
            modeBadge, recallBadge, autoBadge,
            { label: '用户提醒', value: fw.scheduledTaskAgentEnabled ? '开启' : '关闭' },
            ...statBadges,
          ];
        })(),
      ),
      makeStage(
        9,
        'group_prompt',
        '群聊特定提示词',
        'inbound',
        inboundActive && fw.groupPromptEnabled && Boolean(fw.groupPrompt.trim()),
        ['group_prompt_enabled', 'group_prompt'],
        (() => {
          const text = fw.groupPrompt.trim();
          const mentionCount = countGroupPromptMentions(text);
          return [
            {
              label: '状态',
              value: !fw.groupPromptEnabled ? '已停用' : text ? '已配置' : '未设置',
              ...(fw.groupPromptEnabled && text ? { tone: 'ok' as const } : {}),
            },
            { label: '字数', value: String(text.length) },
            { label: '群友引用', value: String(mentionCount) },
          ];
        })(),
      ),
      makeStage(
        10,
        'inbound_rewrite',
        '输入重写',
        'inbound',
        inboundActive && fw.inboundRewriteRules.length > 0,
        ['inbound_rewrite_rules'],
        [{ label: '重写规则', value: String(fw.inboundRewriteRules.length) }],
      ),
      makeStage(
        11,
        'agent_downstream',
        '下游',
        'downstream',
        true,
        [],
        [
          { label: '预设', value: agentDownstream.preset },
          { label: '模型', value: agentDownstream.model },
          { label: '推理', value: agentDownstream.reasoningEffort },
          { label: '沙箱', value: agentDownstream.sandboxMode },
          { label: '状态', value: agentDownstream.sessionBusy ? '思考中' : '就绪', tone: agentDownstream.sessionBusy ? 'warn' : 'ok' },
        ],
      ),
      makeStage(
        12,
        'outbound_rewrite',
        '输出重写',
        'outbound',
        outboundActive && fw.outboundRewriteRules.length > 0,
        ['outbound_rewrite_rules'],
        [{ label: '重写规则', value: String(fw.outboundRewriteRules.length) }],
      ),
      makeStage(
        13,
        'outbound_fulltext',
        '全文匹配',
        'outbound',
        outboundActive,
        [
          'outbound_enabled',
          'allowed_outbound_actions',
          'allow_outbound_at_all',
          'builtin_dlp_guard',
          'dlp_action',
          'block_outbound_urls',
          'outbound_deny_patterns',
        ],
        [
          { label: 'DLP', value: fw.builtinDlpGuard ? fw.dlpAction : '关闭', tone: fw.builtinDlpGuard ? 'ok' : 'warn' },
          { label: '正则', value: String(fw.outboundDenyPatterns.length) },
          { label: '链接', value: fw.blockOutboundUrls ? '拦截' : '放行' },
        ],
      ),
      makeStage(
        14,
        'outbound_semantic',
        '语义匹配',
        'outbound',
        outboundActive,
        [
          'outbound_semantic_enabled',
          'outbound_semantic_action',
          'outbound_semantic_deny_topics',
          'outbound_context_window_size',
        ],
        [
          { label: '语义', value: fw.outboundSemanticEnabled ? fw.outboundSemanticAction : '关闭' },
          { label: '上下文', value: `${fw.outboundContextWindowSize} 句` },
        ],
      ),
      makeStage(
        15,
        'outbound_processing',
        '输出处理',
        'outbound',
        outboundActive,
        [
          'outbound_allowed_time_windows',
          'max_outbound_per_minute',
          'outbound_dedup_window_ms',
          'max_outbound_chars',
          'outbound_trim_whitespace',
          'outbound_drop_empty',
        ],
        [
          { label: '时间窗', value: fw.outboundAllowedTimeWindows.length ? `${fw.outboundAllowedTimeWindows.length} 段` : '全天' },
          { label: '频率', value: `${fw.maxOutboundPerMinute}/m` },
          { label: '字符上限', value: String(fw.maxOutboundChars) },
          { label: '空文本', value: fw.outboundDropEmpty ? '丢弃' : '保留' },
        ],
      ),
    ];

    return {
      scopeId,
      scopeType: meta.scopeType,
      label: meta.label,
      hasOverride: Object.keys(overrideMap).length > 0,
      effectiveFirewall: firewallConfigToTomlMap(fw),
      overrideFirewall: overrideMap,
      stages,
      agentDownstream,
      recentDecisions: this.firewall.getRecentDecisions(scopeId, 40),
    };
  }

  updateFirewallScope(scopeId: string, patch: Record<string, unknown>): Promise<FirewallScopePipelineResponse> {
    return this.serializeConfigMutation(() => this.saveFirewallScope(scopeId, patch));
  }

  private async saveFirewallScope(
    scopeId: string,
    patch: Record<string, unknown>,
  ): Promise<FirewallScopePipelineResponse> {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new BadRequestException('patch must be an object');
    }

    const nextConfig = { ...(await this.readValidatedToml()) };

    const mergePatch = (base: Record<string, unknown>): Record<string, unknown> => {
      const merged = { ...base };
      for (const [key, val] of Object.entries(patch)) {
        if (val === undefined || val === null) {
          delete merged[key];
        } else {
          merged[key] = val;
        }
      }
      return merged;
    };

    if (scopeId === 'global') {
      const curFw = (nextConfig.firewall as Record<string, unknown> | undefined) ?? {};
      nextConfig.firewall = mergePatch(curFw);
    } else {
      const groups = { ...((nextConfig.groups as Record<string, unknown> | undefined) ?? {}) };
      const curGroup = { ...((groups[scopeId] as Record<string, unknown> | undefined) ?? {}) };
      const curFw = { ...((curGroup.firewall as Record<string, unknown> | undefined) ?? {}) };
      const nextFw = mergePatch(curFw);
      if (Object.keys(nextFw).length > 0) {
        curGroup.firewall = nextFw;
      } else {
        delete curGroup.firewall;
      }
      if (Object.keys(curGroup).length > 0) {
        groups[scopeId] = curGroup;
      } else {
        delete groups[scopeId];
      }
      if (Object.keys(groups).length > 0) {
        nextConfig.groups = groups;
      } else {
        delete nextConfig.groups;
      }
    }

    await this.saveStructuredConfig(nextConfig);
    return this.getFirewallScopePipeline(scopeId);
  }

  resetFirewallScopeOverride(scopeId: string): Promise<FirewallScopePipelineResponse> {
    return this.serializeConfigMutation(() => this.clearFirewallScopeOverride(scopeId));
  }

  private async clearFirewallScopeOverride(scopeId: string): Promise<FirewallScopePipelineResponse> {
    if (scopeId === 'global') {
      throw new BadRequestException('Cannot reset global default firewall');
    }
    const nextConfig = { ...(await this.readValidatedToml()) };
    const groups = { ...((nextConfig.groups as Record<string, unknown> | undefined) ?? {}) };
    if (groups[scopeId] && typeof groups[scopeId] === 'object') {
      const curGroup = { ...(groups[scopeId] as Record<string, unknown>) };
      delete curGroup.firewall;
      if (Object.keys(curGroup).length > 0) {
        groups[scopeId] = curGroup;
      } else {
        delete groups[scopeId];
      }
    }
    if (Object.keys(groups).length > 0) {
      nextConfig.groups = groups;
    } else {
      delete nextConfig.groups;
    }
    await this.saveStructuredConfig(nextConfig);
    return this.getFirewallScopePipeline(scopeId);
  }

  simulateFirewallPipeline(input: FirewallPipelineSimulationRequest): FirewallPipelineSimulationResponse {
    const cfg = this.configService.get();
    const userId = Number(input.userId || 20001);
    const defaultScope = String(cfg.qq.groupIds[0] ?? SIMULATION_GROUP_ID);
    const requestedScope = input.scopeId?.trim() || defaultScope;
    const effectiveScopeId = requestedScope === 'global'
      ? defaultScope
      : requestedScope === 'private'
        ? `private:${userId}`
        : requestedScope;

    const kind: InboundKind = input.kind ?? 'message';
    const mentionCount = Math.max(0, Math.min(200, Number(input.mentionedCount ?? 0)));
    const mentionedUserIds = Array.from({ length: mentionCount }, (_, idx) => 10000 + idx);
    if (input.isAtBot && !mentionedUserIds.includes(cfg.qq.botId)) {
      mentionedUserIds.unshift(cfg.qq.botId);
    }
    const now = Date.now();
    const skewMs = Number.isFinite(Number(input.eventSkewSec))
      ? Number(input.eventSkewSec) * 1000
      : 0;
    const imageCount = Math.max(0, Math.min(50, Number(input.imageCount ?? 0)));
    const actorRole = this.permission.resolveRole({
      scopeId: effectiveScopeId,
      userId,
    });

    const synthetic: QQInbound = {
      kind,
      groupId: effectiveScopeId,
      userId,
      botId: cfg.qq.botId,
      messageId: `sim-${now}`,
      privateSubType: input.privateSubType,
      sourceGroupId: input.sourceGroupId,
      segments: [{ type: 'text', data: { text: input.text ?? '' } }],
      text: input.text ?? '',
      directText: input.text ?? '',
      mentionedUserIds,
      isAtBot: Boolean(input.isAtBot),
      hasForward: Boolean(input.hasForward),
      imageCount,
      faceIds: [],
      ts: now - skewMs,
      trust: cfg.qq.highPrivilegeIds.includes(userId) ? 'HIGH' : 'NORMAL',
    };

    const inboundVerdict = this.firewall.inspectInbound(synthetic, now, {
      replyText: input.replyText,
      actorRole,
      dryRun: true,
    });

    const effGroup = this.configService.getEffectiveGroupConfig(effectiveScopeId);
    const stages: FirewallStageTrace[] = [
      {
        stageId: 'message_source',
        isFirewallStage: false,
        status: 'downstream',
        reason: 'message_source_preview',
        durationMs: 0,
        detail: { scopeId: effectiveScopeId, userId, kind },
      },
      ...(inboundVerdict.stages ?? []),
    ];
    stages.push({
      stageId: 'agent_downstream',
      isFirewallStage: false,
      status: inboundVerdict.allowed ? 'downstream' : 'not_reached',
      reason: inboundVerdict.allowed ? 'downstream_agent_preview' : 'blocked_upstream',
      durationMs: 0,
      detail: {
        preset: effGroup.acp.preset,
        model: effGroup.acp.model ?? 'from-codex-config',
      },
    });

    const outboundText = input.outboundText;
    let outboundVerdict: ReturnType<FirewallEngine['inspectOutbound']> | null = null;
    if (inboundVerdict.allowed && typeof outboundText === 'string') {
      outboundVerdict = this.firewall.inspectOutbound({
        scopeId: effectiveScopeId,
        action: input.outboundAction ?? (effectiveScopeId.startsWith('private:') ? 'send_private_msg' : 'send_group_msg'),
        text: outboundText,
        contextMessages: input.contextMessages,
        dryRun: true,
        now,
      });
      stages.push(...(outboundVerdict.stages ?? []));
    } else {
      for (const stageId of OUTBOUND_STAGE_IDS) {
        stages.push({
          stageId,
          isFirewallStage: true,
          status: inboundVerdict.allowed ? 'skipped' : 'not_reached',
          reason: inboundVerdict.allowed ? 'no_outbound_text' : 'blocked_upstream',
          durationMs: 0,
        });
      }
    }

    const blockedAtStage = !inboundVerdict.allowed
      ? inboundVerdict.stageId
      : outboundVerdict && !outboundVerdict.allowed
        ? outboundVerdict.stageId
        : undefined;

    return {
      scopeId: requestedScope,
      inboundAllowed: inboundVerdict.allowed,
      outboundAllowed: outboundVerdict ? outboundVerdict.allowed : null,
      overallAllowed: inboundVerdict.allowed && (outboundVerdict ? outboundVerdict.allowed : true),
      ...(blockedAtStage ? { blockedAtStage } : {}),
      stages,
      inboundVerdict: {
        allowed: inboundVerdict.allowed,
        action: inboundVerdict.action,
        reason: inboundVerdict.reason,
        rule: inboundVerdict.rule,
        stageId: inboundVerdict.stageId,
        riskNote: inboundVerdict.riskNote,
        textAfter: inboundVerdict.inbound.text,
      },
      outboundVerdict: outboundVerdict
        ? {
            allowed: outboundVerdict.allowed,
            action: outboundVerdict.action,
            reason: outboundVerdict.reason,
            rule: outboundVerdict.rule,
            stageId: outboundVerdict.stageId,
            textAfter: outboundVerdict.text,
          }
        : null,
    };
  }

  getPermissionsOverview() {
    const cfg = this.configService.get();
    return {
      auditEnabled: cfg.permissions.auditEnabled,
      auditDir: cfg.permissions.auditDir,
      rateLimit: cfg.permissions.rateLimit,
      highPrivilegeIds: cfg.qq.highPrivilegeIds,
      userRoles: cfg.permissions.userRoles,
      roles: cfg.permissions.roles,
    };
  }

  simulatePermissionCheck(input: {
    scopeId?: string;
    userId: number;
    qqRole?: QQSenderRole;
    triggerMode?: 'explicit' | 'name_mention' | 'follow_up' | 'ambient';
    toolKind?: 'read' | 'search' | 'view_image' | 'edit' | 'execute' | 'fetch' | 'web_search' | 'subagent';
    toolTitle?: string;
  }) {
    const cfg = this.configService.get();
    const scopeId = input.scopeId?.trim() || String(cfg.qq.groupIds[0] ?? SIMULATION_GROUP_ID);
    const actor: ActorIdentity = {
      scopeId,
      userId: Number(input.userId),
      qqRole: input.qqRole,
    };

    const resolvedPermissions = this.permission.resolvePermissions(actor);
    const trigger = this.permission.checkTrigger(actor, input.triggerMode ?? 'explicit');
    const simulatedToolCall = input.toolKind
      ? input.toolKind === 'web_search'
        ? {
            toolCallId: 'sim-tc-1',
            kind: 'search' as const,
            title: input.toolTitle || 'Web search',
            rawInput: { type: 'webSearch' },
          }
        : input.toolKind === 'view_image'
          ? {
              toolCallId: 'sim-tc-1',
              kind: 'read' as const,
              name: 'view_image',
              title: input.toolTitle || 'View Image',
            }
          : input.toolKind === 'subagent'
            ? {
                toolCallId: 'sim-tc-1',
                kind: 'other' as const,
                title: input.toolTitle || 'spawnAgent',
                rawInput: { type: 'collabAgentToolCall' },
              }
            : {
                toolCallId: 'sim-tc-1',
                kind: input.toolKind,
                title: input.toolTitle || `${input.toolKind} tool`,
              }
      : undefined;

    const toolDecision = simulatedToolCall
      ? this.permission.evaluateToolPermission(
          { scopeId, actor },
          {
            sessionId: 'console-sim',
            toolCall: simulatedToolCall,
            options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ],
          },
        )
      : undefined;

    return {
      actor,
      resolvedPermissions,
      trigger: { allowed: trigger.allowed, reason: trigger.reason, retryAfterMs: trigger.retryAfterMs },
      toolDecision: toolDecision
        ? { allowed: toolDecision.allowed, reason: toolDecision.reason }
        : undefined,
    };
  }

  async listSandboxes() {
    const cfg = this.configService.get().sandbox;
    const now = Date.now();
    if (this.sandboxCache && this.sandboxCache.expiresAt > now) {
      return this.sandboxCache.value;
    }

    let entries;
    try {
      entries = await readdir(cfg.rootDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { config: cfg, items: [] };
      }
      throw error;
    }

    const items = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const scopeRoot = path.join(cfg.rootDir, entry.name);
      const wsDir = path.join(scopeRoot, 'workspace');
      const tmpDir = path.join(scopeRoot, 'tmp');
      const wsStats = await measureDir(wsDir);
      const tmpStats = await measureDir(tmpDir);
      const scopeId = entry.name.startsWith('group_')
        ? entry.name.slice('group_'.length)
        : entry.name.startsWith('private_')
          ? `private:${entry.name.slice('private_'.length)}`
          : entry.name;

      items.push({
        scopeKey: entry.name,
        scopeId,
        workspaceDir: wsDir,
        totalBytes: wsStats.totalBytes + tmpStats.totalBytes,
        fileCount: wsStats.fileCount + tmpStats.fileCount,
        tmpFileCount: tmpStats.fileCount,
        maxBytes: cfg.maxWorkspaceBytes,
        maxFiles: cfg.maxWorkspaceFiles,
        quotaOk:
          wsStats.totalBytes + tmpStats.totalBytes <= cfg.maxWorkspaceBytes &&
          wsStats.fileCount + tmpStats.fileCount <= cfg.maxWorkspaceFiles,
      });
    }

    const result = { config: cfg, items };
    this.sandboxCache = { expiresAt: now + 15_000, value: result };
    return result;
  }

  async cleanupSandboxTmp(scopeId: string) {
    if (!scopeId?.trim()) {
      throw new NotFoundException('scopeId is required');
    }
    const removed = await this.sandbox.workspaces.cleanupTmp(scopeId, 0);
    this.sandboxCache = undefined;
    return { scopeId, removed };
  }

  async readAuditLogs(query: { date?: string; kind?: string; limit?: number }) {
    const auditDir = this.configService.get().permissions.auditDir;
    let dirNames: string[];
    try {
      dirNames = await readdir(auditDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { auditDir, availableDates: [], selectedDate: null, events: [] };
      }
      throw error;
    }

    const files = dirNames
      .filter(name => /^\d{4}-\d{2}-\d{2}\.jsonl$/u.test(name))
      .sort()
      .reverse();
    const availableDates = files.map(name => name.slice(0, 10));

    const selectedDate = query.date && availableDates.includes(query.date)
      ? query.date
      : availableDates[0] ?? null;

    if (!selectedDate) {
      return { auditDir, availableDates, selectedDate: null, events: [] };
    }

    const limit = Math.max(1, Math.min(500, Number(query.limit ?? 100)));
    const events: Record<string, unknown>[] = [];
    const filePath = path.join(auditDir, `${selectedDate}.jsonl`);
    const fh = await open(filePath, 'r');
    try {
      const { size } = await fh.stat();
      const chunkSize = 64 * 1024;
      let position = size;
      let trailing = '';
      while (position > 0 && events.length < limit) {
        const readSize = Math.min(chunkSize, position);
        position -= readSize;
        const buf = Buffer.allocUnsafe(readSize);
        const { bytesRead } = await fh.read(buf, 0, readSize, position);
        const text = buf.subarray(0, bytesRead).toString('utf8') + trailing;
        const lines = text.split('\n');
        trailing = position > 0 ? (lines.shift() ?? '') : '';
        for (let i = lines.length - 1; i >= 0 && events.length < limit; i -= 1) {
          const trimmed = lines[i]!.trim();
          if (!trimmed) continue;
          try {
            const parsed = JSON.parse(trimmed) as Record<string, unknown>;
            if (query.kind && parsed.kind !== query.kind) continue;
            events.push(parsed);
          } catch {
            // Skip malformed lines.
          }
        }
      }
      if (trailing.trim() && events.length < limit) {
        try {
          const parsed = JSON.parse(trailing.trim()) as Record<string, unknown>;
          if (!query.kind || parsed.kind === query.kind) events.push(parsed);
        } catch {
          // Skip malformed trailing line.
        }
      }
    } finally {
      await fh.close();
    }

    return {
      auditDir,
      availableDates,
      selectedDate,
      events,
    };
  }
}
