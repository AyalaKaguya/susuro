import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnprocessableEntityException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { Observable } from 'rxjs';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import {
  AcpBridge,
  AwarenessEngine,
  ConfigService,
  ContactDirectory,
  DomainEventBus,
  FirewallEngine,
  GatewayModelTomlSchema,
  HumanlikeEngine,
  MemberPersonaStore,
  OneBotClient,
  ONEBOT_MAX_MESSAGE_SEGMENTS,
  PermissionEngine,
  SandboxManager,
  StdioAcpClient,
  TomlConfigSchema,
  TOOL_GROUPS,
  type RoleName,
  collectRuntimeAllowedTools,
  createCoreRuntime,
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
  type QQActionResult,
  type QQConnectionEvent,
  type QQInbound,
  type QQSenderRole,
} from '@susuro/core';
import type {
  AcpConfigStatusResponse,
  AcpSkillsResponse,
  ConsoleStreamEvent,
  DirectoryOverviewResponse,
  DirectorySearchResponse,
  FirewallStageBadge,
  GatewayModelConfig,
  GatewayModelSettingsResponse,
  GatewayProviderTestResponse,
  MessageTrafficResponse,
  PermissionsOverview,
  PermissionToolScope,
} from '@susuro/contracts';
import { AudioPipeline, audioMessageId } from './audio-pipeline.js';
import { ChatVideoTool } from './chat-video-tool.js';
import { firewallConfigToTomlMap, humanlikeConfigToTomlMap, stripUndefined } from './config-toml-utils.js';
import { ConsoleEventBusService } from './console-event-bus.service.js';
import { ImagePipeline } from './image-pipeline.js';
import { readTrafficBackfill } from './traffic-backfill.js';
import { MessageTrafficStore, TRAFFIC_RETENTION_MS, trafficMessageKey, type TrafficSample } from './traffic-store.js';

export type { ConsoleStreamEvent };

const SIMULATION_GROUP_ID = '10001';
const MESSAGE_SEND_ACTIONS = new Set([
  'send_custom_face',
  'send_group_msg',
  'send_private_msg',
  'send_group_forward_msg',
  'send_private_forward_msg',
  'upload_group_file',
  'upload_private_file',
]);

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

type Toml = ReturnType<typeof TomlConfigSchema.parse>;

const PERMISSION_ROLES = ['admin', 'member', 'stranger'] as const;

// The matrix saves individual cells. A stale settings form must not restore a revoked grant.
function preserveToolGroups(draft: Toml, stored: Toml, removedGroup?: string) {
  function restore(target: Pick<Toml, 'permissions'>, source: Pick<Toml, 'permissions'> | undefined) {
    for (const role of PERMISSION_ROLES) {
      const saved = source?.permissions?.roles?.[role]?.tool_groups;
      const submitted = target.permissions?.roles?.[role];
      if (saved) {
        const roles = (target.permissions ??= {}).roles ??= {};
        (roles[role] ??= {}).tool_groups = saved;
      } else if (submitted) delete submitted.tool_groups;
    }
  }
  restore(draft, stored);
  for (const id of new Set([...Object.keys(stored.groups ?? {}), ...Object.keys(draft.groups ?? {})])) {
    if (id === removedGroup && !draft.groups?.[id]) continue;
    const group = draft.groups?.[id] ?? {};
    restore(group, stored.groups?.[id]);
    if (group.permissions) (draft.groups ??= {})[id] = group;
  }
}

// General settings forms submit a snapshot. Only the firewall editor or an
// explicit config replacement should change the latest prompt and share policy fields.
function preserveFirewallSettings(draft: Toml, stored: Toml, removedGroup?: string): void {
  const restore = (target: Pick<Toml, 'firewall'>, current?: Toml['firewall']) => {
    const fw = target.firewall ?? {};
    if (current?.social_media_enabled === undefined) delete fw.social_media_enabled;
    else fw.social_media_enabled = current.social_media_enabled;
    if (current?.group_prompt === undefined) delete fw.group_prompt;
    else fw.group_prompt = current.group_prompt;
    if (current?.group_prompt_enabled === undefined) delete fw.group_prompt_enabled;
    else fw.group_prompt_enabled = current.group_prompt_enabled;
    if (Object.keys(fw).length) target.firewall = fw;
    else delete target.firewall;
  };

  restore(draft, stored.firewall);
  for (const scope of new Set([...Object.keys(draft.groups ?? {}), ...Object.keys(stored.groups ?? {})])) {
    if (scope === removedGroup && !draft.groups?.[scope]) continue;
    const group = draft.groups?.[scope] ?? {};
    const current = stored.groups?.[scope]?.firewall;
    if (!group.firewall && !current) continue;
    restore(group, current);
    if (group.firewall) (draft.groups ??= {})[scope] = group;
    else if (draft.groups && !Object.keys(group).length) delete draft.groups[scope];
  }
}

function resolveRepoRoot(): string {
  if (process.env.SUSURO_ROOT?.trim()) {
    return path.resolve(process.env.SUSURO_ROOT.trim());
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '../../../..');
}

@Injectable()
export class SusuroRuntimeService implements OnModuleInit, OnModuleDestroy {
  readonly rootDir: string;
  readonly eventBus: DomainEventBus;
  readonly configService: ConfigService;
  readonly onebot: OneBotClient;
  readonly permission: PermissionEngine;
  readonly firewall: FirewallEngine;
  readonly awareness: AwarenessEngine;
  readonly humanlike: HumanlikeEngine;
  readonly directory: ContactDirectory;
  readonly personas: MemberPersonaStore;
  readonly sandbox: SandboxManager;
  readonly acp: StdioAcpClient;
  readonly bridge: AcpBridge;
  readonly audio: AudioPipeline;
  readonly images: ImagePipeline;
  private readonly video: ChatVideoTool;
  readonly consoleEvents: ConsoleEventBusService;
  private readonly ownsConsoleEvents: boolean;
  private unsubscribeAudio?: () => void;

  private readonly startedAt = new Date().toISOString();
  private traffic?: MessageTrafficStore;
  private trafficWriteFailed = false;
  private onebotState: 'disconnected' | 'open' | 'closed' | 'error' = 'disconnected';
  private onebotStarted = false;
  private bridgeStarted = false;
  private configMutation: Promise<void> = Promise.resolve();
  private rosterSyncPromise?: Promise<void>;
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

  getMemoryPipelineBadges(scopeId: string): readonly FirewallStageBadge[] {
    return this.memoryPipelineBadgesProvider?.(scopeId).badges ?? [];
  }

  constructor(
    @Optional()
    @Inject(ConsoleEventBusService)
    consoleEvents?: ConsoleEventBusService,
  ) {
    this.consoleEvents = consoleEvents ?? new ConsoleEventBusService();
    this.ownsConsoleEvents = !consoleEvents;
    this.rootDir = resolveRepoRoot();

    const core = createCoreRuntime({
      baseDir: this.rootDir,
      onFirewallBlock: event => {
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
      },
      onAcpRuntimeStateChange: ({ state, pendingRestart, activeTurns }) => {
        this.pushEvent('runtime', 'ACP runtime state changed', { state, pendingRestart, activeTurns });
      },
    });

    this.eventBus = core.eventBus;
    this.configService = core.configService;
    this.onebot = core.onebot;
    this.permission = core.permission;
    this.firewall = core.firewall;
    this.awareness = core.awareness;
    this.humanlike = core.humanlike;
    this.directory = core.directory;
    this.personas = core.personas;
    this.sandbox = core.sandbox;
    this.acp = core.acp;
    this.bridge = core.bridge;

    this.audio = new AudioPipeline(
      path.join(this.rootDir, '.run', 'audio', 'jobs.sqlite'),
      this.onebot,
      () => this.configService.get().gatewayModels.asr?.base_url,
      (scope, text) => this.bridge.filterAudioText(scope, text),
    );
    this.images = new ImagePipeline(path.join(this.rootDir, '.run', 'images', 'jobs.sqlite'), this);
    this.video = new ChatVideoTool(this);

    this.firewall.setMemoryIngestHook(inbound => {
      this.eventBus.emit({
        type: 'chat.inbound.accepted',
        ts: Date.now(),
        scopeId: inbound.groupId,
        inbound,
      });
    });

    this.wireEventObservers();
    this.bridge.setGroupModeUpdater(async (scopeId, patch) => {
      await this.mutateToml(current => {
        const groups = record(current.groups);
        const group = { ...record(groups[scopeId]) };
        if (patch.readOnly !== undefined) group.read_only = patch.readOnly;
        if (patch.humanlikeEnabled !== undefined || patch.proactivePeekEnabled !== undefined) {
          const hl = { ...record(group.humanlike) };
          if (patch.humanlikeEnabled !== undefined) hl.enabled = patch.humanlikeEnabled;
          if (patch.proactivePeekEnabled !== undefined) hl.proactive_peek_enabled = patch.proactivePeekEnabled;
          group.humanlike = hl;
        }
        if (patch.memoryRecallEnabled !== undefined || patch.scheduledTaskAgentEnabled !== undefined) {
          const fw = { ...record(group.firewall) };
          if (patch.memoryRecallEnabled !== undefined) fw.memory_recall_enabled = patch.memoryRecallEnabled;
          if (patch.scheduledTaskAgentEnabled !== undefined) fw.scheduled_task_agent_enabled = patch.scheduledTaskAgentEnabled;
          group.firewall = fw;
        }
        return {
          ...current,
          groups: {
            ...groups,
            [scopeId]: group,
          },
        };
      });
      const effective = this.configService.getEffectiveGroupConfig(scopeId);
      return {
        updated: true,
        switches: {
          readOnly: effective.readOnly,
          humanlikeEnabled: effective.humanlike.enabled,
          proactivePeekEnabled: effective.humanlike.proactivePeekEnabled,
          memoryRecallEnabled: effective.firewall.memoryRecallEnabled,
          scheduledTaskAgentEnabled: effective.firewall.scheduledTaskAgentEnabled,
        },
      };
    });
  }

  async onModuleInit(): Promise<void> {
    this.audio.start();
    this.images.start();
    this.bridge.setStickerHooks(this.images.stickers);
    this.bridge.setVideoHooks(this.video);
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
    while (this.detachObservers.length > 0) {
      this.detachObservers.pop()?.();
    }
    this.firewall.setMemoryIngestHook(undefined);
    this.eventBus.clear();
    this.configService.stopWatch();
    this.unsubscribeAudio?.();
    this.unsubscribeAudio = undefined;
    this.bridge.setVideoHooks(undefined);
    this.video.stop();
    this.bridge.setStickerHooks(undefined);
    this.bridge.setImageHooks(undefined);
    await this.images.stop();
    await this.audio.stop();
    this.bridge.setAudioHooks(undefined);
    if (this.bridgeStarted) {
      await this.bridge.stop();
      this.bridgeStarted = false;
    } else {
      await this.bridge.social?.stop();
      await this.bridge.browser?.stop();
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
    await this.humanlike.flush().catch(() => {});
    await this.permission.audit.flush();
    this.personas.close();
    this.traffic?.close();
    if (this.ownsConsoleEvents) {
      this.consoleEvents.onModuleDestroy();
    }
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
      const summary = this.configService.getRedactedSummary();
      this.eventBus.emit({ type: 'config.reloaded', ts: Date.now(), config: updated, summary });
      this.pushEvent('config', 'Reloaded susuro.toml configuration', summary);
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
      this.consoleEvents.setOneBotState(event.state);
      this.eventBus.emit({ type: 'onebot.connection', ts: Date.now(), event });
      this.pushEvent('connection', `OneBot ${event.role} ${event.state}`, { ...event });
      if (event.state === 'open') {
        if (event.role !== 'event') void this.images.qqFavorites?.refresh();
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
      this.eventBus.emit({
        type: 'onebot.inbound',
        ts: Date.now(),
        scopeId: inbound.groupId,
        inbound,
      });
      this.consoleEvents.emitInbound(inbound);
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
      this.eventBus.emit({
        type: 'onebot.outbound',
        ts: Date.now(),
        scopeId: result.groupId,
        result,
      });
      this.pushEvent('outbound', `Outbound ${result.action} (${result.outcome}) in ${result.groupId}`, {
        groupId: result.groupId,
        scopeId: result.groupId,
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

  private pushEvent(type: ConsoleStreamEvent['type'], summary: string, data: Record<string, unknown>): void {
    this.consoleEvents.pushEvent(type, summary, data);
  }

  streamEvents(lastEventId?: string): Observable<{ data: unknown; id?: string; type?: string }> {
    return this.consoleEvents.streamEvents(lastEventId);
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
      this.consoleEvents.setOneBotState('disconnected');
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
      recentEvents: this.consoleEvents.getRecentEvents(),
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
        tool_groups: policy.toolGroups,
        chat_capabilities: {
          rich_outbound: policy.chatCapabilities.richOutbound,
          memory_access: policy.chatCapabilities.memoryAccess,
          scheduled_tasks: policy.chatCapabilities.scheduledTasks,
          admin_actions: policy.chatCapabilities.adminActions,
        },
        ...(policy.maxRequestsPerMin !== undefined ? { max_requests_per_min: policy.maxRequestsPerMin } : {}),
      };
    }

    const groups: Record<string, unknown> = {};
    for (const [scopeId, g] of Object.entries(cfg.groups)) {
      groups[scopeId] = stripUndefined({
        read_only: g.readOnly,
        persona: g.persona,
        firewall: g.firewall ? firewallConfigToTomlMap(g.firewall) : undefined,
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
        humanlike: g.humanlike ? humanlikeConfigToTomlMap(g.humanlike) : undefined,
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
        context_window_ms: cfg.bridge.contextWindowMs,
        private_context_window_ms: cfg.bridge.privateContextWindowMs,
        private_context_max_messages: cfg.bridge.privateContextMaxMessages,
        private_context_min_messages: cfg.bridge.privateContextMinMessages,
        private_context_max_chars: cfg.bridge.privateContextMaxChars,
        session_idle_ms: cfg.bridge.sessionIdleMs,
        private_session_idle_ms: cfg.bridge.privateSessionIdleMs,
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
          admin_exempt: cfg.permissions.rateLimit.adminExempt,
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
      humanlike: humanlikeConfigToTomlMap(cfg.humanlike),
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
      browser: cfg.browser,
      social_media: cfg.socialMedia,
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

  private async readValidatedToml(): Promise<Toml> {
    const configPath = this.configService.configPath;
    try {
      const raw = await readFile(configPath, 'utf8');
      return raw.trim() ? TomlConfigSchema.parse(toPlainObject(parseToml(raw))) : {};
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw new UnprocessableEntityException('susuro.toml 无法读取或校验');
    }
  }

  /**
   * Serialized, schema-validated read-modify-save for `susuro.toml`.
   * Used by sub-domain console services (e.g. FirewallConsoleService).
   */
  mutateToml(
    mutator: (current: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>,
  ) {
    return this.serializeConfigMutation(async () => {
      const current = await this.readValidatedToml();
      const next = await mutator(current);
      return await this.saveStructuredConfig(next);
    });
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
      this.eventBus.emit({ type: 'gateway.credentials.updated', ts: Date.now(), providerId: id });
      return this.inspectGatewayModels(config);
    });
  }

  async testGatewayModelProvider(id: string): Promise<GatewayProviderTestResponse> {
    const config = await this.configMutation.then(() => this.configService.get().gatewayModels);
    const endpoint = await resolveGatewayProviderEndpoint(config, id);
    if (!endpoint) {
      throw new NotFoundException(`Provider "${id}" 未保存，请先保存 Provider 配置后再测试连通性`);
    }
    const result = await probeGatewayProvider(endpoint);
    if (result.ok) {
      this.eventBus.emit({ type: 'gateway.credentials.updated', ts: Date.now(), providerId: id });
    }
    return result;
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
    this.consoleEvents.pushEvent('scheduled_task', summary, data);
  }

  emitMemoryEvent(summary: string, data: Record<string, unknown>): void {
    this.consoleEvents.emitMemory(summary, data);
  }

  webScopes() {
    const { qq, groups, browser } = this.configService.get();
    const privateScopes = qq.privateEnabled ? [
      ...this.awareness.knownPrivateScopes(), ...Object.keys(groups), ...browser.allowed_scopes,
    ].filter(id => /^private:[1-9]\d*$/u.test(id)) : [];
    return [...new Set([...qq.groupIds.map(String), ...privateScopes])].map(id => ({
      id, label: this.getDirectoryGroupLabel(id) || (id.startsWith('private:') ? '私聊 ' + id.slice(8) : '群 ' + id),
    }));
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

  writeAndReloadStructured(config: unknown, preserveGatewayModels = false, removedGroup?: string) {
    return this.serializeConfigMutation(async () => {
      if (!preserveGatewayModels || !config || typeof config !== 'object' || Array.isArray(config)) {
        return this.saveStructuredConfig(config);
      }
      const stored = await this.readValidatedToml();
      const submitted: Record<string, unknown> = { ...config, gateway_models: stored.gateway_models, social_media: stored.social_media, browser: stored.browser };
      const acp = submitted.acp;
      const globalSkills = record(stored.acp).global_skills;
      if (acp !== null && typeof acp === 'object' && !Array.isArray(acp)) {
        submitted.acp = { ...record(acp), global_skills: globalSkills };
      } else if (acp === undefined && globalSkills !== undefined) {
        submitted.acp = { global_skills: globalSkills };
      }
      return this.saveStructuredConfig(submitted, stored, removedGroup);
    });
  }

  private async saveStructuredConfig(config: unknown, stored?: Toml, removedGroup?: string): Promise<{
    ok: true;
    rawToml: string;
    parsed: Record<string, unknown>;
    effective: Record<string, unknown>;
    summary: Record<string, unknown>;
  }> {
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new BadRequestException('config must be an object');
    }

    let validated: Toml;
    let rawToml: string;
    try {
      const cleaned = stripUndefined(config);
      validated = TomlConfigSchema.parse(cleaned);
      if (stored) {
        preserveFirewallSettings(validated, stored, removedGroup);
        preserveToolGroups(validated, stored, removedGroup);
      }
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

  private permissionScopes(): PermissionToolScope[] {
    const cfg = this.configService.get();
    const ids = ['global', 'private', ...cfg.qq.groupIds.map(String)];
    return ids.map(id => {
      const label = id === 'global' ? '全局默认' : id === 'private' ? '私聊默认'
        : (this.awareness.roster.getRoster(id)?.groupName ?? '群聊') + ' · ' + id;
      const scopeId = id === 'private' ? 'private:0' : id;
      const roles = {} as Record<RoleName, PermissionToolScope['roles'][RoleName]>;
      for (const role of PERMISSION_ROLES) {
        const resolved = this.permission.resolvePermissions({ scopeId, userId: 0, syntheticRole: role });
        const local = id === 'global' ? cfg.permissions.roles[role] : cfg.groups[id]?.permissions?.roles?.[role];
        roles[role] = { grants: resolved.toolGroups, overrides: local?.toolGroups ?? {}, canTrigger: resolved.canTrigger };
      }
      return { id, label, roles };
    });
  }

  async updateToolGroup(input: unknown): Promise<PermissionsOverview> {
    const obj = record(input);
    const role = PERMISSION_ROLES.find(r => r === obj.role);
    const group = TOOL_GROUPS.find(g => g.id === obj.group);
    const { scope, value } = obj;
    if (!group || !role || typeof scope !== 'string' || (value !== null && typeof value !== 'boolean')
        || Object.keys(obj).some(k => !['role', 'group', 'scope', 'value'].includes(k))) {
      throw new BadRequestException('无效的作用域、角色、功能簇或开关值');
    }
    if (value === true && ((group.adminOnly && role !== 'admin') || (group.groupOnly && scope === 'private'))) {
      throw new BadRequestException('该角色或会话不能授予此功能簇');
    }
    return this.serializeConfigMutation(async () => {
      if (scope !== 'global' && scope !== 'private' && !this.configService.get().qq.groupIds.map(String).includes(scope)) {
        throw new BadRequestException('请选择受管群或默认作用域');
      }
      const data = await this.readValidatedToml();
      const target = scope === 'global' ? data : ((data.groups ??= {})[scope] ??= {});
      const roles = (target.permissions ??= {}).roles ??= {};
      const policy = roles[role] ??= {};
      const patch = policy.tool_groups ??= {};
      if (value === null) {
        delete patch[group.id];
        if (!Object.keys(patch).length) delete policy.tool_groups;
        if (!Object.keys(policy).length) delete roles[role];
        if (!Object.keys(roles).length) delete target.permissions.roles;
        if (!Object.keys(target.permissions).length) delete target.permissions;
        if (scope !== 'global' && !Object.keys(target).length) delete data.groups![scope];
      } else {
        patch[group.id] = value;
      }
      await this.saveStructuredConfig(data);
      return this.getPermissionsOverview();
    });
  }

  getPermissionsOverview(): PermissionsOverview {
    const cfg = this.configService.get();
    return {
      toolGroups: TOOL_GROUPS,
      scopes: this.permissionScopes(),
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
    privateSubType?: 'friend' | 'group' | 'other';
    sourceGroupId?: number;
    triggerMode?: 'explicit' | 'name_mention' | 'follow_up' | 'ambient';
    toolKind?: 'read' | 'search' | 'view_image' | 'edit' | 'execute' | 'fetch' | 'web_search' | 'subagent';
    mcpServer?: string;
    toolTitle?: string;
  }) {
    const cfg = this.configService.get();
    const scopeId = input.scopeId?.trim() || String(cfg.qq.groupIds[0] ?? SIMULATION_GROUP_ID);
    const actor: ActorIdentity = {
      scopeId,
      userId: Number(input.userId),
      qqRole: input.qqRole,
      privateSubType: input.privateSubType,
      sourceGroupId: input.sourceGroupId,
    };

    const resolvedPermissions = this.permission.resolvePermissions(actor);
    const trigger = this.permission.checkTrigger(actor, input.triggerMode ?? 'explicit', Date.now(), true);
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

    const mcpServer = input.mcpServer?.trim();
    const mcpDecision = mcpServer
      ? this.permission.evaluateToolPermission(
          { scopeId, actor },
          {
            sessionId: 'console-sim',
            toolCall: {
              toolCallId: 'sim-mcp-1',
              kind: 'other',
              title: `mcp.${mcpServer}.call`,
              rawInput: { server: mcpServer },
            },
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
      tools: this.bridge.chatMcp.inspectTools(actor),
      trigger: { allowed: trigger.allowed, reason: trigger.reason, retryAfterMs: trigger.retryAfterMs },
      toolDecision: toolDecision
        ? { allowed: toolDecision.allowed, reason: toolDecision.reason }
        : undefined,
      ...(mcpDecision
        ? { mcpDecision: { server: mcpServer, allowed: mcpDecision.allowed, reason: mcpDecision.reason } }
        : {}),
    };
  }
}
