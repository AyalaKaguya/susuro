import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type {
  FirewallStageBadge,
  MemoryAudioMessage,
  MemoryEvidenceResponse,
  MemoryHintsResponse,
  MemoryImageMessage,
  MemoryEpisodesResponse,
  MemoryGraphResponse,
  MemoryModelStatus,
  MemoryRawMessage,
  MemoryRecallTestRequest,
  MemoryRecallTestResponse,
  MemoryScopeConsolidateRequest,
  MemoryScopeAudioResponse,
  MemoryScopeDetailResponse,
  MemoryScopeListResponse,
  MemoryScopeMessagesResponse,
  MemoryScopeSummary,
  MemorySocialResponse,
  MemoryTraceDetail,
  MemoryTracesResponse,
  MemoryWindowStrategy,
} from '@susuro/contracts';
import {
  MEMORY_PROMPT_VERSION,
  MemoryConsolidationEngine,
  MemoryConsolidationStore,
  MemoryEntityTypeSchema,
  ONEBOT_MAX_MESSAGE_SEGMENTS,
  parseMessageContent,
  parseSender,
  personWindowStart,
  resolveGatewayRoleEndpoint,
  shouldAutoConsolidate,
  type AutoConsolidateTriggerReason,
  type CoreDomainEventOf,
  type MemoryEmbeddingEndpointConfig,
  type MemoryEntityType,
  type MemoryLlmEndpointConfig,
  type MemoryRecallContextRequest,
  type MemoryRecallContextResult,
  type PersonProfileOptions,
  type PersonProfileResult,
  type QQInbound,
  type QQInboundAudio,
  type SocialEvidence,
} from '@susuro/core';
import { PrivateGroupMemory } from './private-group-memory.js';
import { SusuroRuntimeService } from './susuro-runtime.service.js';

interface AwarenessDiskEntry {
  readonly id?: string;
  readonly messageId?: string;
  readonly kind?: string;
  readonly userId?: number;
  readonly senderLabelHint?: string;
  readonly displayName?: string;
  readonly text?: string;
  readonly ts?: number;
  readonly replyToMsgId?: string;
  readonly recalled?: boolean;
}

const DEFAULT_WINDOW_STRATEGY: MemoryWindowStrategy = 'silence_gap';
const DEFAULT_WINDOW_SIZE = 24;
const DEFAULT_SILENCE_GAP_MS = 20 * 60_000;
const INGEST_BATCH_FLUSH_MS = 500;
const INGEST_BATCH_MAX_SIZE = 25;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseTimelineFilename(file: string): { readonly kind: 'group' | 'private'; readonly scopeId: string } | undefined {
  const m = /^(group|private)_([1-9]\d*)\.json$/u.exec(file);
  if (!m) return undefined;
  const kind = m[1] as 'group' | 'private';
  const id = m[2]!;
  return {
    kind,
    scopeId: kind === 'private' ? `private:${id}` : id,
  };
}

function timelineFilenameForScope(scopeId: string): string | undefined {
  if (/^[1-9]\d*$/u.test(scopeId)) {
    return `group_${scopeId}.json`;
  }
  const priv = /^private:([1-9]\d*)$/u.exec(scopeId);
  if (priv) {
    return `private_${priv[1]}.json`;
  }
  return undefined;
}

function scopeKind(scopeId: string): 'group' | 'private' {
  return scopeId.startsWith('private:') ? 'private' : 'group';
}

function normalizeMessageIdParam(msgId: string): number | string {
  const trimmed = msgId.trim();
  if (/^-?(?:0|[1-9]\d{0,15})$/u.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isSafeInteger(num)) return num;
  }
  return trimmed;
}

function parseNumericTimestampMs(rawTime: unknown, fallbackMs: number): number {
  if (typeof rawTime === 'number' && Number.isFinite(rawTime) && rawTime > 0) {
    return rawTime > 1e12 ? rawTime : rawTime * 1000;
  }
  if (typeof rawTime === 'string' && /^\d+$/u.test(rawTime)) {
    const n = Number(rawTime);
    if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n * 1000;
  }
  return fallbackMs;
}

function mapTimelineEntry(entry: AwarenessDiskEntry, index: number): MemoryRawMessage | null {
  if (entry.kind !== 'message' && entry.kind !== 'bot_reply') return null;
  if (entry.recalled === true) return null;
  const text = typeof entry.text === 'string' ? entry.text.trim() : '';
  const ts = typeof entry.ts === 'number' && Number.isFinite(entry.ts) ? entry.ts : 0;
  if (!text || ts <= 0) return null;
  const rawId = (typeof entry.messageId === 'string' && entry.messageId.trim())
    || (typeof entry.id === 'string' && entry.id.trim())
    || `msg-${ts}-${index + 1}`;
  const senderId = typeof entry.userId === 'number' && Number.isFinite(entry.userId)
    ? String(entry.userId)
    : 'unknown';
  const senderName = (typeof entry.senderLabelHint === 'string' && entry.senderLabelHint.trim())
    || (typeof entry.displayName === 'string' && entry.displayName.trim())
    || (senderId === 'unknown' ? '未知成员' : '成员');
  const replyTo = typeof entry.replyToMsgId === 'string' && entry.replyToMsgId.trim()
    ? entry.replyToMsgId.trim()
    : null;

  return {
    msg_id: rawId,
    timestamp: ts,
    sender_id: senderId,
    sender_name: senderName,
    content: text,
    reply_to: replyTo,
  };
}

@Injectable()
export class MemoryLabService implements OnModuleInit, OnModuleDestroy {
  private static readonly audioTagLabels = new Map([
    ['speech', '人声'], ['bgm', '背景音乐'], ['applause', '掌声'], ['laughter', '笑声'],
    ['cry', '哭声'], ['sneeze', '喷嚏'], ['breath', '呼吸声'], ['cough', '咳嗽'],
    ['sing', '歌声'], ['speech_noise', '带噪人声'],
  ]);
  private store?: MemoryConsolidationStore;
  private engine?: MemoryConsolidationEngine;
  private readonly privateGroupMemory: PrivateGroupMemory;
  private readonly activeScopes = new Map<string, { cancelled: boolean; shuttingDown: boolean }>();
  private readonly activeTasks = new Map<string, Promise<void>>();
  private readonly inFlightIngests = new Set<Promise<void>>();
  private readonly pendingIngestQueues = new Map<string, MemoryRawMessage[]>();
  private readonly pendingIngestTimers = new Map<string, NodeJS.Timeout>();
  private readonly pendingAutoChecks = new Set<string>();
  private readonly hydratedQuoteCache = new Map<string, MemoryRawMessage | null>();
  private readonly scopeGeneration = new Map<string, number>();
  private readonly archivedIdentityCache = new Map<string, ReturnType<MemoryConsolidationStore['listDatasetIdentityIds']>>();
  private readonly identityHintCache = new Map<string, ReturnType<MemoryConsolidationStore['listPersonIdentityHints']>>();
  private readonly recallCache = new Map<
    string,
    { readonly expiresAt: number; readonly value: MemoryRecallContextResult | null }
  >();
  private readonly autoFailureAt = new Map<string, number>();
  private readonly manualCancelledAtCount = new Map<string, number>();
  private autoTimer?: NodeJS.Timeout;
  private unsubscribeInboundAccepted?: () => void;
  private unsubscribeAudio?: () => void;
  private unsubscribeImages?: () => void;
  private unsubscribeVideo?: () => void;
  private unsubscribeSocial?: () => void;
  private unsubscribeEvidenceRecall?: () => void;
  private unsubscribeGatewayCredentials?: () => void;
  private lastGatewayModelsSig = '';
  private closing = false;
  private cachedEndpoints?: {
    readonly expiresAt: number;
    readonly value: {
      readonly status: MemoryModelStatus;
      readonly llmEndpoint?: MemoryLlmEndpointConfig;
      readonly embeddingEndpoint?: MemoryEmbeddingEndpointConfig;
    };
  };
  private gatewayModelsSignature(): string {
    return JSON.stringify(this.runtime.getGatewayModelsConfig() ?? {});
  }
  private readonly onConfigChange = () => {
    this.cachedEndpoints = undefined;
    const nextSig = this.gatewayModelsSignature();
    if (nextSig !== this.lastGatewayModelsSig) {
      this.lastGatewayModelsSig = nextSig;
      this.autoFailureAt.clear();
    }
    void this.scanAutoConsolidateScopes().catch(() => {});
  };

  private trackIngest(promise: Promise<void>): void {
    const tracked = promise.catch(() => {}).finally(() => {
      this.inFlightIngests.delete(tracked);
    });
    this.inFlightIngests.add(tracked);
  }

  constructor(
    @Inject(SusuroRuntimeService)
    private readonly runtime: SusuroRuntimeService,
  ) {
    this.privateGroupMemory = new PrivateGroupMemory(runtime, (groupId, query, canRead) =>
      this.lookupPrivateGroupMemory(groupId, query, canRead));
  }

  async onModuleInit(): Promise<void> {
    const dbPath = path.join(this.runtime.rootDir, '.run', 'memory', 'consolidation.sqlite');
    this.store = new MemoryConsolidationStore(dbPath);
    this.engine = new MemoryConsolidationEngine(this.store);
    const store = this.store;
    this.runtime.bridge.setChatIdentityHooks?.({
      getOrCreateOpaqueUserRef: (scopeId, userId) => store.getOrCreateOpaqueUserRef(scopeId, userId),
      resolveOpaqueUserId: (scopeId, userRef) => store.resolveOpaqueUserId(scopeId, userRef),
      listOpaqueUsers: scopeId => store.listOpaqueUsers(scopeId),
      knownIds: scopeId => {
        let ids = this.archivedIdentityCache.get(scopeId);
        if (!ids) {
          ids = store.listDatasetIdentityIds(this.runIdForScope(scopeId));
          this.archivedIdentityCache.set(scopeId, ids);
        }
        return ids;
      },
    });
    const interruptedRunIds = this.store.recoverInterruptedRuns();

    this.closing = false;
    if (this.runtime.eventBus) {
      this.unsubscribeInboundAccepted = this.runtime.eventBus.on('chat.inbound.accepted', event => {
        if (this.closing) return;
        this.trackIngest(this.ingestLiveInbound(event.inbound));
      });
    } else {
      this.runtime.firewall.setMemoryIngestHook(inbound => {
        if (this.closing) return;
        this.trackIngest(this.ingestLiveInbound(inbound));
      });
    }
    this.unsubscribeAudio = this.runtime.audio.subscribe(inbound => {
      const msgId = this.inboundMessageId(inbound);
      if (inbound.kind === 'recall') {
        const row = this.store?.getAudioMessage(inbound.groupId, msgId);
        if (row?.status === 'ready') {
          this.store?.updateRawMessageContent(this.runIdForScope(inbound.groupId), msgId, row.message.content || '[语音已撤回]');
        }
        this.store?.forgetAudioMessage(inbound.groupId, msgId);
        return;
      }
      this.settleAudioMessage(inbound.groupId, msgId);
    });
    this.unsubscribeImages = this.runtime.images.subscribe((inbound, memoryAllowed) => {
      const store = this.store;
      if (!store || !inbound.messageId) return;
      const derivedId = `vision:${inbound.messageId}`;
      if (inbound.kind === 'recall') {
        store.updateRawMessageContent(this.runIdForScope(inbound.groupId), derivedId, '[图片已撤回]');
        return;
      }
      if (!memoryAllowed || !this.runtime.configService.getEffectiveGroupConfig(inbound.groupId).firewall.memoryIngestEnabled
        || this.runtime.bridge.contextStore.isMessageRecalled(inbound.groupId, inbound.messageId)) return;
      const result = this.runtime.images.get(inbound.groupId, inbound.messageId);
      if (result?.status !== 'ready' || !result.text) return;
      const msg: MemoryRawMessage = {
        msg_id: derivedId,
        timestamp: inbound.ts > 0 ? inbound.ts : Date.now(),
        sender_id: String(inbound.userId),
        sender_name: this.inboundSenderName(inbound),
        content: `[图片识别结果，机器描述可能有误]\n${result.text}`,
        reply_to: inbound.messageId,
      };
      const inserted = this.insertRawMessage(inbound.groupId, msg);
      if (inserted) this.bumpScopeGeneration(inbound.groupId);
      this.trackIngest(this.finishRawMessageIngest(inbound.groupId, msg.msg_id, inserted));
    });
    this.runtime.images.replayMemoryResults();
    this.unsubscribeVideo = this.runtime.eventBus?.on('chat.video.inspected', event => this.ingestVideoResult(event));
    this.unsubscribeSocial = this.runtime.bridge.social?.subscribeEvidence(event => this.ingestSocialResult(event));
    this.unsubscribeEvidenceRecall = this.runtime.eventBus?.on('onebot.inbound', ({ inbound }) => {
      if (this.closing || inbound.kind !== 'recall' || !inbound.messageId) return;
      const runId = this.runIdForScope(inbound.groupId);
      const video = this.store?.markVideoEvidenceRecalled(runId, inbound.messageId);
      const social = this.store?.markSocialEvidenceRecalled(runId, inbound.messageId);
      if (video || social) {
        this.bumpScopeGeneration(inbound.groupId);
      }
    });
    for (const { scopeId, message } of this.store.listPendingAudioMessages()) {
      this.settleAudioMessage(scopeId, message.msg_id);
    }
    this.runtime.bridge.setMemoryRecallProvider(req => this.recallForConversation(req));
    this.runtime.bridge.setPrivateGroupMemoryProvider?.((inbound, signal) =>
      this.closing ? Promise.resolve(undefined) : this.privateGroupMemory.forTurn(inbound, signal));
    this.runtime.bridge.setPersonMemoryHooks?.({
      enabled: scopeId => !this.closing && this.runtime.configService.getEffectiveGroupConfig(scopeId).firewall.memoryRecallEnabled,
      getPersonProfile: (scopeId, userId, options) => this.getPersonProfile(scopeId, userId, options),
      listPersonIdentityHints: scopeId => this.getPersonIdentityHints(scopeId),
      searchArchiveMessages: (scopeId, options) => store.searchArchiveMessages(this.runIdForScope(scopeId), options),
      getArchiveMessage: (scopeId, messageId) => store.getArchiveMessage(this.runIdForScope(scopeId), messageId),
    });
    this.runtime.humanlike?.setMemoryHooks({
      getPersonAffinity: (scopeId, userId) => {
        if (this.closing || !this.store) return 0.55;
        const dossier = this.store.queryPersonDossier(this.runIdForScope(scopeId), String(userId), {
          profileLimit: 8,
          diffLimit: 0,
          episodeLimit: 3,
          relationLimit: 0,
        });
        const score = 0.4 + Math.min(0.4, dossier.profiles.length * 0.05) + Math.min(0.2, dossier.episodes.length * 0.07);
        return Math.min(1, Number(score.toFixed(2)));
      },
    });
    this.runtime.setMemoryPipelineBadgesProvider(scopeId => this.getFirewallStageBadges(scopeId));
    this.lastGatewayModelsSig = this.gatewayModelsSignature();
    this.runtime.configService.on('change', this.onConfigChange);
    this.unsubscribeGatewayCredentials = this.runtime.eventBus?.on('gateway.credentials.updated', () => {
      if (this.closing) return;
      this.cachedEndpoints = undefined;
      this.autoFailureAt.clear();
      void this.scanAutoConsolidateScopes().catch(() => {});
    });

    this.autoTimer = setInterval(() => {
      void this.scanAutoConsolidateScopes().catch(() => {});
    }, 30_000);
    this.autoTimer.unref();

    await this.syncAllRealScopes().catch(() => {});
    if (interruptedRunIds.length > 0) {
      await this.resumeInterruptedScopes(interruptedRunIds).catch(() => {});
    }
    void this.scanAutoConsolidateScopes().catch(() => {});
  }

  async onModuleDestroy(): Promise<void> {
    this.closing = true;
    const closingStore = this.store;
    this.unsubscribeInboundAccepted?.();
    this.unsubscribeInboundAccepted = undefined;
    this.unsubscribeAudio?.();
    this.unsubscribeImages?.();
    this.unsubscribeVideo?.();
    this.unsubscribeSocial?.();
    this.unsubscribeEvidenceRecall?.();
    if (!this.runtime.eventBus) {
      this.runtime.firewall.setMemoryIngestHook(undefined);
    }
    this.runtime.bridge.setMemoryRecallProvider(undefined);
    this.runtime.bridge.setPrivateGroupMemoryProvider?.(undefined);
    this.privateGroupMemory.clear();
    this.runtime.bridge.setPersonMemoryHooks?.(undefined);
    this.runtime.bridge.setChatIdentityHooks?.(undefined);
    this.runtime.humanlike?.setMemoryHooks(undefined);
    this.archivedIdentityCache.clear();
    this.identityHintCache.clear();
    this.runtime.setMemoryPipelineBadgesProvider(undefined);
    this.runtime.configService.off('change', this.onConfigChange);
    this.unsubscribeGatewayCredentials?.();
    this.unsubscribeGatewayCredentials = undefined;
    if (this.autoTimer) {
      clearInterval(this.autoTimer);
      this.autoTimer = undefined;
    }
    if (this.pendingIngestQueues.size > 0 || this.pendingIngestTimers.size > 0) {
      await this.flushPendingIngests().catch(() => {});
    }
    for (const ctrl of this.activeScopes.values()) {
      ctrl.shuttingDown = true;
    }
    const pending = [...this.activeTasks.values(), ...this.inFlightIngests];
    if (pending.length > 0) {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 3_000);
          timer.unref?.();
        }),
      ]);
    }
    if (this.store === closingStore) {
      this.activeScopes.clear();
      this.activeTasks.clear();
      this.inFlightIngests.clear();
      this.recallCache.clear();
      this.hydratedQuoteCache.clear();
      this.store = undefined;
      this.engine = undefined;
    }
    closingStore?.close();
  }

  private requireStore(): MemoryConsolidationStore {
    if (!this.store) throw new UnprocessableEntityException('Memory store is not initialized');
    return this.store;
  }

  private requireEngine(): MemoryConsolidationEngine {
    if (!this.engine) throw new UnprocessableEntityException('Memory engine is not initialized');
    return this.engine;
  }

  private runIdForScope(scopeId: string): string {
    return `scope:${scopeId}`;
  }

  private modelIdentity(scopeId: string) {
    const { botId, groupIds } = this.runtime.configService.get().qq;
    const mapper = this.runtime.bridge.contextStore.getMapper(scopeId);
    return { scopeId, botId, groupIds, userIds: mapper.sensitiveIdentityIds(), messageIds: [...mapper.sensitiveMessageIds()] };
  }

  private getPersonIdentityHints(scopeId: string) {
    const cached = this.identityHintCache.get(scopeId);
    if (cached) return cached;
    const hints = this.requireStore().listPersonIdentityHints(this.runIdForScope(scopeId));
    this.identityHintCache.set(scopeId, hints);
    return hints;
  }

  getPersonProfile(scopeId: string, userId: string, options: PersonProfileOptions): PersonProfileResult {
    const store = this.requireStore();
    const runId = this.runIdForScope(scopeId);
    const afterTs = personWindowStart(options.windowDays);
    return {
      identity: this.identityHintCache.get(scopeId)?.find(hint => hint.userId === userId)
        ?? store.listPersonIdentityHints(runId, userId)[0],
      dossier: store.queryPersonDossier(runId, userId, {
        episodeLimit: options.includeEpisodes ? 8 : 0,
        relationLimit: options.includeRelations ? 16 : 0,
        afterTs,
      }),
      stats: options.includeStats ? store.computePersonStats(runId, userId, options.windowDays) : undefined,
      sampleMessages: options.sampleMessages > 0
        ? store.searchArchiveMessages(runId, { userId, afterTs, limit: options.sampleMessages }).messages : [],
    };
  }

  private formatScopeLabel(scopeId: string): string {
    const dirLabel = this.runtime.getDirectoryGroupLabel(scopeId);
    if (dirLabel) return `${dirLabel} (${scopeId})`;
    return scopeKind(scopeId) === 'private' ? `私聊 ${scopeId}` : `群聊 ${scopeId}`;
  }

  private async resolveGatewayEndpoints(): Promise<{
    readonly status: MemoryModelStatus;
    readonly llmEndpoint?: MemoryLlmEndpointConfig;
    readonly embeddingEndpoint?: MemoryEmbeddingEndpointConfig;
  }> {
    const now = Date.now();
    if (this.cachedEndpoints && this.cachedEndpoints.expiresAt > now) {
      return this.cachedEndpoints.value;
    }
    const gatewayCfg = this.runtime.getGatewayModelsConfig();
    const resolvedLlm = await resolveGatewayRoleEndpoint(gatewayCfg, 'memory').catch(() => undefined);
    const resolvedEmb = await resolveGatewayRoleEndpoint(gatewayCfg, 'bert').catch(() => undefined);
    const vectorBackend = this.store?.vectorIndex.backend ?? 'sqlite-vec';

    const llmCredentialConfigured = Boolean(resolvedLlm?.apiKey);
    const ready = Boolean(resolvedLlm && resolvedLlm.baseUrl && resolvedLlm.model && llmCredentialConfigured);
    const embConfigured = Boolean(resolvedEmb && resolvedEmb.baseUrl && resolvedEmb.model);

    const status: MemoryModelStatus = {
      ready,
      llmProviderId: resolvedLlm?.providerId ?? null,
      llmProviderName: resolvedLlm?.name ?? null,
      llmModel: resolvedLlm?.model ?? null,
      llmSourceRole: resolvedLlm ? 'memory' : null,
      llmCredentialConfigured,
      embeddingModel: embConfigured ? resolvedEmb!.model : null,
      embeddingUsingFallback: !embConfigured,
      vectorBackend,
    };

    const result = {
      status,
      ...(ready
        ? {
            llmEndpoint: {
              baseUrl: resolvedLlm!.baseUrl,
              apiKey: resolvedLlm!.apiKey,
              model: resolvedLlm!.model,
              reasoningEffort: gatewayCfg.memory?.reasoning_effort,
            },
          }
        : {}),
      ...(embConfigured
        ? {
            embeddingEndpoint: {
              baseUrl: resolvedEmb!.baseUrl,
              apiKey: resolvedEmb!.apiKey,
              model: resolvedEmb!.model,
            },
          }
        : {}),
    };
    this.cachedEndpoints = { expiresAt: now + 5_000, value: result };
    return result;
  }

  async getModelStatus(): Promise<MemoryModelStatus> {
    return (await this.resolveGatewayEndpoints()).status;
  }

  private async expandForwardBundle(
    scopeId: string,
    forwardId: string,
    depth: number,
    audio?: { readonly collected: QQInboundAudio[]; readonly branch: number },
  ): Promise<string | null> {
    if (!forwardId || depth > 2 || !this.runtime.isOneBotConnected()) return null;
    try {
      let raw = await this.runtime.onebot.query('get_forward_msg', { id: forwardId });
      if (!raw) {
        raw = await this.runtime.onebot.query('get_forward_msg', { message_id: forwardId });
      }
      const rec = asRecord(raw);
      const rawNodes = Array.isArray(rec?.messages) ? rec.messages : Array.isArray(raw) ? raw : [];
      if (rawNodes.length === 0) return null;

      const botId = this.runtime.configService.get().qq.botId;
      const mapper = this.runtime.bridge.contextStore.getMapper(scopeId);
      const nodes = rawNodes.slice(0, 30).map(raw => {
        const node = asRecord(raw);
        return asRecord(node?.data) ?? node;
      });
      mapper.registerSensitiveUserIds(nodes.flatMap(data => {
        const uid = asRecord(data?.sender)?.user_id ?? data?.user_id ?? data?.uin;
        return typeof uid === 'number' || typeof uid === 'string' ? [uid] : [];
      }));
      mapper.registerSensitiveMessageIds(nodes.flatMap(data => data?.message_id == null ? [] : [String(data.message_id)]));
      const indent = depth > 0 ? '  '.repeat(depth) : '';
      const lines: string[] = [];
      let totalChars = 0;

      for (const [i, nodeData] of nodes.entries()) {
        if (!nodeData) continue;

        const sender = parseSender(nodeData.sender);
        const uid = asRecord(nodeData.sender)?.user_id ?? nodeData.user_id ?? nodeData.uin;
        const uidStr = typeof uid === 'number' || typeof uid === 'string' ? String(uid) : '';
        const speaker = sender?.card
          || sender?.nickname
          || (typeof nodeData.nickname === 'string' && nodeData.nickname.trim())
          || (uidStr ? `成员(${mapper.toUserRef(uidStr)})` : '未知成员');

        const parsed = parseMessageContent(nodeData.content ?? nodeData.message ?? nodeData.raw_message, botId);
        let nodeText = parsed.text.replace(/\s+/gu, ' ').trim();
        if (audio) {
          for (const source of parsed.audios) {
            // The branch encodes nested bundle/node positions after the direct segment slots.
            const segmentIndex = (1 + audio.branch * 32 + i) * ONEBOT_MAX_MESSAGE_SEGMENTS + source.segmentIndex;
            audio.collected.push({ ...source, segmentIndex });
          }
        }
        if (parsed.hasForward && parsed.forwards.length > 0 && depth < 2) {
          const nestedParts: string[] = [];
          for (const [offset, fwd] of parsed.forwards.slice(0, 2).entries()) {
            if (!fwd.id) continue;
            const nested = await this.expandForwardBundle(scopeId, fwd.id, depth + 1, audio && {
              collected: audio.collected,
              branch: audio.branch * 64 + i * 2 + offset,
            });
            if (nested) nestedParts.push(nested);
          }
          if (nestedParts.length > 0) {
            nodeText = nodeText.includes('[合并转发]')
              ? nodeText.replace('[合并转发]', nestedParts[0]!)
              : `${nodeText} ${nestedParts.join(' ')}`.trim();
          }
        }
        if (!nodeText) continue;

        const line = mapper.sanitizeText(`${indent}> ${speaker}: ${nodeText}`);
        if (totalChars + line.length > 2400) {
          lines.push(`${indent}> …（共 ${rawNodes.length} 条，已截断）`);
          break;
        }
        lines.push(line);
        totalChars += line.length;
      }

      if (lines.length === 0) return null;
      return `[合并转发（共 ${rawNodes.length} 条）]\n${lines.join('\n')}`;
    } catch {
      return null;
    }
  }

  private async expandForwardInText(
    scopeId: string,
    text: string,
    msgId: string,
    knownForwardIds?: readonly string[],
    audio?: QQInboundAudio[],
  ): Promise<string> {
    if (!text.includes('[合并转发]') || text.includes('[合并转发（') || !this.runtime.isOneBotConnected()) {
      return text;
    }
    const botId = this.runtime.configService.get().qq.botId;
    let forwardIds = (knownForwardIds ?? []).filter(Boolean);
    if (forwardIds.length === 0) {
      try {
        const rawRes = asRecord(
          await this.runtime.onebot.query('get_msg', { message_id: normalizeMessageIdParam(msgId) }),
        );
        if (rawRes) {
          const parsed = parseMessageContent(rawRes.message ?? rawRes.raw_message, botId);
          forwardIds = parsed.forwards.map(f => f.id).filter((id): id is string => Boolean(id));
        }
      } catch {
        return text;
      }
    }
    if (forwardIds.length === 0) return text;

    const expandedList: string[] = [];
    for (const [offset, fwdId] of forwardIds.slice(0, 2).entries()) {
      const expanded = await this.expandForwardBundle(scopeId, fwdId, 0, audio && {
        collected: audio,
        branch: offset + 1,
      });
      if (expanded) expandedList.push(expanded);
    }
    if (expandedList.length === 0) return text;

    let result = text;
    for (const block of expandedList) {
      if (result.includes('[合并转发]')) {
        result = result.replace('[合并转发]', block);
      } else {
        result = `${result}\n${block}`;
      }
    }
    return result.trim();
  }

  private getScopeGeneration(scopeId: string): number {
    return this.scopeGeneration.get(scopeId) ?? 0;
  }

  private bumpScopeGeneration(scopeId: string): void {
    const next = this.getScopeGeneration(scopeId) + 1;
    this.scopeGeneration.set(scopeId, next);
    this.archivedIdentityCache.delete(scopeId);
    this.identityHintCache.delete(scopeId);
    const prefix = `${scopeId}\0`;
    for (const key of this.recallCache.keys()) {
      if (key.startsWith(prefix)) {
        this.recallCache.delete(key);
      }
    }
  }

  private buildRecallCacheKey(req: MemoryRecallContextRequest): string {
    const gen = this.getScopeGeneration(req.scopeId);
    const normalizedQuery = req.query.trim().toLowerCase().replace(/\s+/gu, ' ');
    const hash = createHash('sha256')
      .update(
        JSON.stringify([
          req.scopeId,
          gen,
          normalizedQuery,
          req.senderName?.trim() ?? '',
          req.recentSpeakers ?? [],
          req.senderId ?? '',
          req.recentSpeakerIds ?? [],
          req.targetUserId ?? '',
          req.focus ?? 'all',
          req.includeProfiles !== false, req.includeMedia !== false,
          req.maxChars ?? 1800,
        ]),
      )
      .digest('hex');
    return `${req.scopeId}\0${gen}\0${hash}`;
  }

  private cacheHydratedQuote(replyId: string, value: MemoryRawMessage | null): void {
    if (this.hydratedQuoteCache.has(replyId)) {
      this.hydratedQuoteCache.delete(replyId);
    } else if (this.hydratedQuoteCache.size >= 2000) {
      const firstKey = this.hydratedQuoteCache.keys().next().value;
      if (firstKey !== undefined) this.hydratedQuoteCache.delete(firstKey);
    }
    this.hydratedQuoteCache.set(replyId, value);
  }

  private async fetchQuoteFromOneBot(scopeId: string, replyId: string): Promise<MemoryRawMessage | null> {
    const cacheKey = `${scopeId}\0${replyId}`;
    if (this.hydratedQuoteCache.has(cacheKey)) {
      return this.hydratedQuoteCache.get(cacheKey) ?? null;
    }
    if (!this.runtime.isOneBotConnected()) {
      return null;
    }
    try {
      const botId = this.runtime.configService.get().qq.botId;
      const rawRes = asRecord(
        await this.runtime.onebot.query('get_msg', { message_id: normalizeMessageIdParam(replyId) }),
      );
      if (!rawRes || (rawRes.group_id != null && String(rawRes.group_id) !== '0' && String(rawRes.group_id) !== scopeId)) {
        this.cacheHydratedQuote(cacheKey, null);
        return null;
      }
      const parsed = parseMessageContent(rawRes.message ?? rawRes.raw_message, botId);
      const sender = parseSender(rawRes.sender);
      const senderRec = asRecord(rawRes.sender);
      const rawUid = rawRes.user_id ?? senderRec?.user_id;
      const senderId = rawUid !== undefined && rawUid !== null ? String(rawUid) : 'unknown';
      const senderName = sender?.card
        || sender?.nickname
        || (senderId === 'unknown' ? '未知成员' : '成员');
      let content = parsed.text.trim();
      if (parsed.hasForward && content.includes('[合并转发]')) {
        content = await this.expandForwardInText(
          scopeId,
          content,
          replyId,
          parsed.forwards.map(f => f.id).filter((id): id is string => Boolean(id)),
        );
      }
      if (!content) {
        this.cacheHydratedQuote(cacheKey, null);
        return null;
      }
      const msg: MemoryRawMessage = {
        msg_id: replyId,
        timestamp: parseNumericTimestampMs(rawRes.time, Date.now()),
        sender_id: senderId,
        sender_name: senderName,
        content,
        reply_to: parsed.replyToMsgId ?? null,
      };
      this.cacheHydratedQuote(cacheKey, msg);
      return msg;
    } catch {
      return null;
    }
  }

  private async enrichBatchBeforeConsolidation(runId: string, batchId: string): Promise<Record<string, MemoryRawMessage>> {
    const store = this.requireStore();
    const scopeId = runId.replace(/^scope:/u, '');
    const batchMessages = store.getBatchMessages(runId, batchId);

    // 1. Expand unexpanded merged forwards in current batch messages
    for (const msg of batchMessages) {
      if (msg.content.includes('[合并转发]') && !msg.content.includes('[合并转发（')) {
        const expanded = await this.expandForwardInText(scopeId, msg.content, msg.msg_id).catch(() => msg.content);
        if (expanded !== msg.content) {
          store.updateRawMessageContent(runId, msg.msg_id, expanded);
        }
      }
    }

    // 2. Resolve reply_to targets from local DB or OneBot get_msg
    const replyIds = [...new Set(
      batchMessages
        .map(m => m.reply_to)
        .filter((id): id is string => Boolean(id)),
    )];
    if (replyIds.length === 0) return {};

    const replyContext = { ...store.getMessagesByIds(runId, replyIds) };
    for (const [id, quoted] of Object.entries(replyContext)) {
      if (quoted.content.includes('[合并转发]') && !quoted.content.includes('[合并转发（')) {
        const expanded = await this.expandForwardInText(scopeId, quoted.content, quoted.msg_id).catch(() => quoted.content);
        if (expanded !== quoted.content) {
          store.updateRawMessageContent(runId, quoted.msg_id, expanded);
          replyContext[id] = { ...quoted, content: expanded };
        }
      }
    }

    for (const replyId of replyIds) {
      if (replyContext[replyId]) continue;
      const hydrated = await this.fetchQuoteFromOneBot(scopeId, replyId);
      if (hydrated) {
        replyContext[replyId] = hydrated;
      }
    }
    return replyContext;
  }

  private async ingestLiveInbound(inbound: QQInbound): Promise<void> {
    if (inbound.kind !== 'message') return;
    const store = this.store;
    if (!store) return;

    let text = (inbound.text || inbound.directText || '').trim();
    const scopeId = inbound.groupId;
    const msgId = this.inboundMessageId(inbound);
    if (inbound.images?.length && inbound.messageId) this.runtime.images.register(inbound, true);
    if (!text && !inbound.audios?.length) return;
    const nestedAudio: QQInboundAudio[] = [];
    if (inbound.hasForward || text.includes('[合并转发]')) {
      const fwdIds = inbound.forwards?.map(f => f.id).filter((id): id is string => Boolean(id));
      text = await this.expandForwardInText(scopeId, text, msgId, fwdIds, nestedAudio).catch(() => text);
      if (this.runtime.bridge.contextStore.isMessageRecalled(scopeId, msgId) || this.store !== store) return;
    }
    const allAudio = [...(inbound.audios ?? []), ...nestedAudio];
    if (allAudio.length) {
      for (const audio of inbound.audios ?? []) {
        const marker = audio.kind === 'record' ? '[语音]' : `[文件:${audio.attachment?.name ?? ''}]`;
        text = text.replace(marker, ' ').trim();
      }
      const entries = this.runtime.audio.register({ ...inbound, audios: allAudio });
      store.registerAudioMessage(scopeId, {
        msg_id: msgId,
        timestamp: inbound.ts > 0 ? inbound.ts : Date.now(),
        sender_id: String(inbound.userId),
        sender_name: this.inboundSenderName(inbound),
        content: text,
        reply_to: inbound.replyToMsgId?.trim() || null,
      });
      this.settleAudioMessage(scopeId, msgId, entries.length === 0);
      return;
    }

    const msg: MemoryRawMessage = {
      msg_id: msgId,
      timestamp: inbound.ts > 0 ? inbound.ts : Date.now(),
      sender_id: String(inbound.userId),
      sender_name: this.inboundSenderName(inbound),
      content: text,
      reply_to: inbound.replyToMsgId?.trim() || null,
    };

    this.enqueueRawMessageIngest(scopeId, msg);
  }

  private enqueueRawMessageIngest(scopeId: string, message: MemoryRawMessage): void {
    let queue = this.pendingIngestQueues.get(scopeId);
    if (!queue) {
      queue = [];
      this.pendingIngestQueues.set(scopeId, queue);
    }
    queue.push(message);

    if (queue.length >= INGEST_BATCH_MAX_SIZE) {
      this.trackIngest(this.flushScopeIngest(scopeId));
      return;
    }

    if (!this.pendingIngestTimers.has(scopeId)) {
      const timer = setTimeout(() => {
        this.pendingIngestTimers.delete(scopeId);
        this.trackIngest(this.flushScopeIngest(scopeId));
      }, INGEST_BATCH_FLUSH_MS);
      timer.unref?.();
      this.pendingIngestTimers.set(scopeId, timer);
    }
  }

  async flushPendingIngests(scopeId?: string): Promise<void> {
    if (scopeId) {
      await this.flushScopeIngest(scopeId);
      return;
    }
    const scopes = [...new Set([...this.pendingIngestQueues.keys(), ...this.pendingIngestTimers.keys()])];
    for (const scope of scopes) {
      await this.flushScopeIngest(scope);
    }
  }

  private async flushScopeIngest(scopeId: string): Promise<void> {
    const timer = this.pendingIngestTimers.get(scopeId);
    if (timer) {
      clearTimeout(timer);
      this.pendingIngestTimers.delete(scopeId);
    }
    const batch = this.pendingIngestQueues.get(scopeId);
    if (!batch || batch.length === 0) {
      this.pendingIngestQueues.delete(scopeId);
      return;
    }
    this.pendingIngestQueues.delete(scopeId);

    const store = this.store;
    if (!store) return;

    const { insertedCount } = store.upsertDatasetMessages({
      datasetId: this.runIdForScope(scopeId),
      name: this.formatScopeLabel(scopeId),
      sourceType: 'live_scope',
      sourceRef: scopeId,
      messages: batch,
    });
    if (insertedCount > 0) this.bumpScopeGeneration(scopeId);
    const lastMsgId = batch[batch.length - 1]!.msg_id;
    await this.finishRawMessageIngest(scopeId, lastMsgId, insertedCount > 0, insertedCount);
  }

  async ingestHistoricalAudio(inbound: QQInbound): Promise<void> {
    if (!inbound.audios?.length) return;
    const config = this.runtime.configService.getEffectiveGroupConfig(inbound.groupId).firewall;
    if (!config.memoryIngestEnabled) return;
    await this.ingestLiveInbound(inbound);
  }

  private inboundMessageId(inbound: QQInbound): string {
    return inbound.messageId?.trim() || `in-${inbound.ts}-${inbound.userId}`;
  }

  private inboundSenderName(inbound: QQInbound): string {
    return (inbound.sender?.card?.trim() || inbound.sender?.nickname?.trim())
      || '成员';
  }

  private ingestSocialResult({ scope, messageId, senderId, senderName, timestamp, link }: SocialEvidence): void {
    const store = this.store;
    const fw = this.runtime.configService.getEffectiveGroupConfig(scope).firewall;
    if (!store || this.closing || !fw.enabled || !fw.inboundEnabled || !fw.socialMediaEnabled || !fw.memoryIngestEnabled
      || link.status !== 'ready' || this.runtime.bridge.contextStore.isMessageRecalled(scope, messageId)) return;
    const key = createHash('sha256').update(link.url).digest('hex').slice(0, 24);
    const id = `social:${messageId}:${key}`;
    const runId = this.runIdForScope(scope);
    if (store.getMessagesByIds(runId, [id])[id]) return;
    const kind = link.platform === 'bilibili' ? 'B 站视频资料，未分析画面或音轨'
      : link.platform === 'wechat' ? '微信公众号文章' : '网页';
    const evidence = [
      `[外部分享资料 · ${kind}，仅作背景，内容不代表分享者观点]`,
      link.title, link.author && `作者 ${link.author}`, link.resolvedUrl || link.url,
      link.duration && `时长 ${link.duration} 秒`, link.parts?.length && `分 P ${link.parts.join(' / ')}`,
      link.description, link.content,
    ].filter(Boolean).join('\n');
    const content = this.runtime.bridge.contextStore.sanitizeText(scope, evidence).slice(0, 5400);
    const inserted = this.insertRawMessage(scope, {
      msg_id: id, timestamp: timestamp > 0 ? timestamp : Date.now(), sender_id: String(senderId),
      sender_name: senderName, content, reply_to: messageId,
    });
    if (inserted) {
      this.bumpScopeGeneration(scope);
      this.trackIngest(this.finishRawMessageIngest(scope, id, true));
    }
  }

  private ingestVideoResult({ scopeId, asset, result }: CoreDomainEventOf<'chat.video.inspected'>): void {
    const store = this.store;
    if (!store || this.closing || !this.runtime.configService.getEffectiveGroupConfig(scopeId).firewall.memoryIngestEnabled
      || this.runtime.bridge.contextStore.isMessageRecalled(scopeId, asset.messageId)) return;
    const header = `[视频分析结果，机器识别可能有误，消息发送者仅代表视频分享者 | 第 ${result.start_sec}–${result.end_sec} 秒，共 ${result.duration_sec} 秒]`;
    const visual = [
      ...(result.sampled_at_sec?.length ? [`抽帧时间（秒）：${result.sampled_at_sec.join('、')}`] : []),
      ...(result.summary ? [`画面摘要：${result.summary}`] : []),
      ...(result.frames ?? []).map(frame => `${frame.timestamp_sec} 秒画面：${frame.description}`),
    ];
    const transcript = result.audio?.status === 'ready' && result.audio.text ? [`音轨转写：${result.audio.text}`] : [];
    const runId = this.runIdForScope(scopeId);
    const date = Date.now();
    for (const [kind, evidence] of [['visual', visual], ['audio', transcript]] as const) {
      if (!evidence.length) continue;
      const msgId = `video:${asset.messageId}:${asset.segmentIndex}:${result.start_sec}:${result.end_sec}:${kind}`;
      if (store.getMessagesByIds(runId, [msgId])[msgId]) continue;
      const inserted = this.insertRawMessage(scopeId, {
        msg_id: msgId,
        timestamp: asset.timestamp > 0 ? asset.timestamp : date,
        sender_id: String(asset.senderId),
        sender_name: asset.senderName,
        content: [header, ...evidence].join('\n').slice(0, 5400),
        reply_to: asset.messageId,
      });
      if (inserted) {
        this.bumpScopeGeneration(scopeId);
        this.trackIngest(this.finishRawMessageIngest(scopeId, msgId, true));
      }
    }
  }

  private settleAudioMessage(scopeId: string, msgId: string, unavailable = false): void {
    const store = this.store;
    const stored = store?.getAudioMessage(scopeId, msgId);
    if (!store || !stored) return;

    const entries = this.runtime.audio.get(scopeId, msgId);
    if ((!entries.length && !unavailable) || entries.some(entry => entry.status === 'pending')) return;

    const ready = entries.filter(entry => entry.status === 'ready');
    if (stored.status === 'ready' || (stored.status === 'failed' && !ready.length)) return;
    const audioText = ready.map(entry => {
      const text = entry.text?.trim();
      const tags = entry.tags?.map(tag => {
        const label = MemoryLabService.audioTagLabels.get(tag);
        return label ? `${label} (${tag})` : tag;
      }).join('、');
      return [text ? `转写：${text}` : '无可用转写', tags ? `声音标签：${tags}` : ''].filter(Boolean).join(' ');
    }).join('\n');
    const baseText = stored.message.content;
    const runId = this.runIdForScope(scopeId);
    const previouslyIngested = store.getMessagesByIds(runId, [msgId])[msgId];
    const materializedText = audioText ? [baseText, `[语音]\n${audioText}`].filter(Boolean).join('\n') : baseText;

    if (materializedText) {
      if (previouslyIngested) {
        store.updateRawMessageContent(runId, msgId, materializedText);
      } else {
        const inserted = this.insertRawMessage(scopeId, { ...stored.message, content: materializedText });
        void this.finishRawMessageIngest(scopeId, msgId, inserted).catch(() => {});
      }
      this.bumpScopeGeneration(scopeId);
    }
    store.finishAudioMessage(scopeId, msgId, ready.length ? 'ready' : 'failed', audioText);
  }

  private insertRawMessage(scopeId: string, message: MemoryRawMessage): boolean {
    const { insertedCount } = this.requireStore().upsertDatasetMessages({
      datasetId: this.runIdForScope(scopeId),
      name: this.formatScopeLabel(scopeId),
      sourceType: 'live_scope',
      sourceRef: scopeId,
      messages: [message],
    });
    return insertedCount > 0;
  }

  private async finishRawMessageIngest(
    scopeId: string,
    msgId: string,
    inserted: boolean,
    insertedCount = 1,
  ): Promise<void> {
    const store = this.store;
    const resolved = await this.resolveGatewayEndpoints();
    if (!store || this.store !== store) return;
    store.ensureScopeRun({
      scopeId,
      datasetId: this.runIdForScope(scopeId),
      mode: 'gateway',
      providerId: resolved.status.llmProviderId ?? null,
      model: resolved.status.llmModel ?? 'unconfigured',
      embeddingModel: resolved.status.embeddingModel ?? 'local-bigram-128d',
      promptVersion: MEMORY_PROMPT_VERSION,
      windowStrategy: DEFAULT_WINDOW_STRATEGY,
      windowSize: DEFAULT_WINDOW_SIZE,
      silenceGapMs: DEFAULT_SILENCE_GAP_MS,
    });

    if (inserted) {
      this.runtime.emitMemoryEvent(
        insertedCount > 1
          ? `Captured ${insertedCount} inbound messages for memory in ${scopeId}`
          : `Captured inbound message for memory in ${scopeId}`,
        {
          scopeId,
          msgId,
          count: insertedCount,
          action: 'ingest',
        },
      );
      if (!this.closing) {
        void this.maybeAutoConsolidateScope(scopeId).catch(() => {});
      }
    }
  }

  private async discoverScopeIds(): Promise<string[]> {
    const scopeIds = new Set<string>(this.runtime.getConfiguredScopeIds());
    const dir = this.runtime.getAwarenessDir();
    if (existsSync(dir)) {
      const files = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith('.json')) continue;
        const parsed = parseTimelineFilename(f.name);
        if (parsed) scopeIds.add(parsed.scopeId);
      }
    }
    return [...scopeIds];
  }

  private async syncScopeMessages(scopeId: string, modelStatus?: MemoryModelStatus): Promise<MemoryScopeSummary> {
    const store = this.requireStore();
    const runId = this.runIdForScope(scopeId);
    const collected = new Map<string, MemoryRawMessage>();

    // 1. Read persisted .run/awareness/(group|private)_<id>.json
    const fileName = timelineFilenameForScope(scopeId);
    if (fileName) {
      const fullPath = path.join(this.runtime.getAwarenessDir(), fileName);
      if (existsSync(fullPath)) {
        try {
          const raw = JSON.parse(await readFile(fullPath, 'utf8')) as unknown;
          const rec = asRecord(raw);
          const timeline = Array.isArray(rec?.timeline) ? (rec.timeline as AwarenessDiskEntry[]) : [];
          timeline.forEach((item, idx) => {
            const msg = mapTimelineEntry(item, idx);
            if (msg) collected.set(msg.msg_id, msg);
          });
        } catch {
          // ignore unreadable snapshot file
        }
      }
    }

    // 2. Merge in-memory live timeline from AwarenessEngine
    const liveEntries = this.runtime.getAwarenessTimeline(scopeId, 500);
    liveEntries.forEach((item, idx) => {
      const msg = mapTimelineEntry({
        id: item.id,
        messageId: item.messageId,
        kind: item.kind,
        userId: item.userId,
        displayName: item.displayName,
        text: item.text,
        ts: item.ts,
        replyToMsgId: item.replyToMsgId,
        recalled: item.recalled,
      }, idx);
      if (msg) collected.set(msg.msg_id, msg);
    });

    const collectedList = [...collected.values()];
    const audioMsgIds = store.getAudioMessageIds(scopeId, collectedList.map(m => m.msg_id));
    const messages = collectedList
      .filter(message => !audioMsgIds.has(message.msg_id))
      .sort((a, b) => a.timestamp - b.timestamp);
    const { insertedCount } = store.upsertDatasetMessages({
      datasetId: runId,
      name: this.formatScopeLabel(scopeId),
      sourceType: 'live_scope',
      sourceRef: scopeId,
      messages,
    });
    if (insertedCount > 0) this.bumpScopeGeneration(scopeId);

    const resolvedModel = modelStatus ?? await this.getModelStatus();
    store.ensureScopeRun({
      scopeId,
      datasetId: runId,
      mode: 'gateway',
      providerId: resolvedModel.llmProviderId ?? null,
      model: resolvedModel.llmModel ?? 'unconfigured',
      embeddingModel: resolvedModel.embeddingModel ?? 'local-bigram-128d',
      promptVersion: MEMORY_PROMPT_VERSION,
      windowStrategy: DEFAULT_WINDOW_STRATEGY,
      windowSize: DEFAULT_WINDOW_SIZE,
      silenceGapMs: DEFAULT_SILENCE_GAP_MS,
    });

    return this.buildScopeSummary(scopeId);
  }

  private buildScopeSummary(scopeId: string): MemoryScopeSummary {
    const store = this.requireStore();
    const runId = this.runIdForScope(scopeId);
    const ds = store.getDataset(runId);
    const detail = store.getRunDetail(runId);
    const socialCounts = detail ? store.getSocialCounts(runId) : { profileCount: 0, slangCount: 0 };
    const totalMessages = ds?.messageCount ?? 0;
    const pendingMessages = ds ? store.getPendingMessageCount(runId, runId) : 0;
    const consolidatedMessages = Math.max(0, totalMessages - pendingMessages);
    const isRunning = this.activeScopes.has(scopeId);
    const fw = this.runtime.configService.getEffectiveGroupConfig(scopeId).firewall;

    return {
      scopeId,
      label: this.formatScopeLabel(scopeId),
      kind: scopeKind(scopeId),
      ingestEnabled: fw.memoryIngestEnabled,
      autoConsolidate: fw.memoryAutoConsolidate,
      recallEnabled: fw.memoryRecallEnabled,
      totalMessages,
      consolidatedMessages,
      pendingMessages,
      speakerCount: ds?.speakerCount ?? 0,
      lastMessageAt: ds?.endTs ?? null,
      status: isRunning ? 'running' : detail?.run.status === 'failed' ? 'failed' : 'idle',
      errorMessage: detail?.run.errorMessage ?? null,
      episodeCount: detail?.stats.episodeCount ?? 0,
      discardedCount: detail?.stats.discardedCount ?? 0,
      entityCount: detail?.stats.entityCount ?? 0,
      relationCount: detail?.stats.relationCount ?? 0,
      profileCount: socialCounts.profileCount,
      slangCount: socialCounts.slangCount,
      updatedAt: detail?.run.updatedAt ?? null,
    };
  }

  getFirewallStageBadges(scopeId: string): { readonly badges: FirewallStageBadge[] } {
    if (!this.store || scopeId === 'global' || scopeId === 'private') {
      const scopes = this.store ? this.store.listDatasets().filter(d => d.sourceType === 'live_scope') : [];
      const totalMsgs = scopes.reduce((acc, d) => acc + d.messageCount, 0);
      return {
        badges: [
          { label: '累计样本', value: `${totalMsgs} 条` },
        ],
      };
    }
    const summary = this.buildScopeSummary(scopeId);
    return {
      badges: [
        { label: '待梳理', value: `${summary.pendingMessages} 条`, tone: summary.pendingMessages > 0 ? 'warn' : 'ok' },
        { label: '情景', value: String(summary.episodeCount) },
        { label: '实体', value: String(summary.entityCount) },
      ],
    };
  }

  private async lookupPrivateGroupMemory(scopeId: string, query: string, canRead: () => boolean): Promise<string | undefined> {
    const engine = this.engine;
    if (!engine || this.closing || !canRead()) return;
    const { embeddingEndpoint } = await this.resolveGatewayEndpoints().catch(() => ({ embeddingEndpoint: undefined }));
    if (engine !== this.engine || this.closing || !canRead()) return;
    const cfg = this.runtime.configService.getEffectiveGroupConfig(scopeId);
    const result = await engine.recallForPrompt(this.runIdForScope(scopeId), {
      query,
      focus: 'episodes',
      topK: 3,
      maxChars: 1200,
      episodeTimezoneOffsetHours: cfg.humanlike.timezoneOffsetHours,
    }, {
      embeddingEndpoint,
      embeddingTimeoutMs: 1500,
      mapper: this.runtime.bridge.contextStore.getMapper(scopeId),
      canReadEpisode: episode => canRead() && episode.evidenceIds.every(id =>
        !this.runtime.bridge.contextStore.isMessageRecalled(scopeId, id)),
    });
    return result.formattedSection || undefined;
  }

  async recallForConversation(req: MemoryRecallContextRequest): Promise<MemoryRecallContextResult | null> {
    if (!this.store || !this.engine) return null;
    const fw = this.runtime.configService.getEffectiveGroupConfig(req.scopeId).firewall;
    if (!fw.memoryRecallEnabled) return null;

    const now = Date.now();
    const cacheKey = this.buildRecallCacheKey(req);
    const cached = this.recallCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      this.recallCache.delete(cacheKey);
      this.recallCache.set(cacheKey, cached);
      return cached.value;
    }
    if (cached) {
      this.recallCache.delete(cacheKey);
    }

    const generalRecall = req.includeMedia !== false && !req.targetUserId && (!req.focus || req.focus === 'all');
    const audioMessages = generalRecall ? this.getAudioMessages(req.scopeId, req.query, 3, true) : [];
    const audioSection = this.formatAudioRecall(req.scopeId, audioMessages, Math.floor((req.maxChars ?? 1800) / 3));
    const imageMessages = generalRecall && req.query.trim() ? this.runtime.images.listMemoryImages(req.scopeId, req.query, 3).filter(item => item.status === 'ready') : [];
    const imageSection = this.formatImageRecall(req.scopeId, imageMessages, Math.floor((req.maxChars ?? 1800) / 3));
    const resolved = req.targetUserId || req.focus === 'profile' ? { embeddingEndpoint: undefined }
      : await this.resolveGatewayEndpoints().catch(() => ({ embeddingEndpoint: undefined }));
    const res = await this.engine.recallForPrompt(
      this.runIdForScope(req.scopeId),
      {
        query: req.query,
        senderName: req.senderName,
        recentSpeakers: req.recentSpeakers,
        senderId: req.senderId,
        recentSpeakerIds: req.recentSpeakerIds,
        targetUserId: req.targetUserId,
        focus: req.focus,
        includeProfiles: req.includeProfiles,
        topK: 4,
        minScore: 0.22,
        maxChars: (req.maxChars ?? (req.targetUserId || req.focus === 'profile' ? 6500 : 1800)) - audioSection.length - imageSection.length,
      },
      {
        embeddingEndpoint: resolved.embeddingEndpoint,
        embeddingTimeoutMs: 1500,
        mapper: this.runtime.bridge.contextStore.getMapper?.(req.scopeId),
      },
    );
    const formattedSection = [res.formattedSection, audioSection, imageSection].filter(Boolean).join('\n\n');
    const hitCount = res.hitCount + (audioSection ? audioMessages.length : 0) + (imageSection ? imageMessages.length : 0);
    const finalResult: MemoryRecallContextResult | null = hitCount === 0 || !formattedSection
      ? null
      : {
          formattedSection,
          hitCount,
          degraded: res.degraded,
          mode: res.hitCount > 0 ? res.mode : 'lexical-fallback',
        };

    // Only cache non-degraded results so transient embedding timeouts recover immediately.
    if (!res.degraded) {
      if (this.recallCache.size >= 512) {
        const oldestKey = this.recallCache.keys().next().value;
        if (oldestKey !== undefined) this.recallCache.delete(oldestKey);
      }
      this.recallCache.set(cacheKey, {
        expiresAt: now + 60_000,
        value: finalResult,
      });
    }
    return finalResult;
  }

  private getAudioMessages(scopeId: string, query: string, limit: number, recallOnly = false): MemoryAudioMessage[] {
    const trimmed = typeof query === 'string' ? query.trim().slice(0, 240) : '';
    if (recallOnly && trimmed.length === 0) return [];
    return this.requireStore().listAudioMessages(scopeId, trimmed, limit).map(row => ({
      message: row.message,
      status: row.status,
      audioText: row.audioText,
      audio: this.runtime.audio.get(scopeId, row.message.msg_id).map(entry => ({
        segmentIndex: entry.segmentIndex,
        status: entry.status,
        text: entry.text,
        tags: entry.tags,
        durationMs: entry.durationMs,
      })),
    }));
  }

  listScopeImages(scopeId: string, query: string): { scopeId: string; messages: MemoryImageMessage[] } {
    const text = typeof query === 'string' ? query.trim().slice(0, 240) : '';
    return { scopeId, messages: this.runtime.images.listMemoryImages(scopeId, text, 100) };
  }

  private formatImageRecall(scopeId: string, messages: readonly MemoryImageMessage[], maxChars: number): string {
    if (!messages.length || maxChars < 100) return '';
    const mapper = this.runtime.bridge.contextStore.getMapper(scopeId);
    mapper.registerSensitiveUserIds(messages.map(hit => hit.message.sender_id));
    mapper.registerSensitiveMessageIds(messages.map(hit => hit.message.msg_id));
    const lines = ['【历史图片】（机器识别结果，可能有误）'];
    let budget = maxChars - lines[0]!.length;
    for (const hit of messages) {
      const prefix = `- ${mapper.toMsgRef(hit.message.msg_id)} ${this.mediaSpeaker(mapper, hit.message)} `;
      const text = mapper.sanitizeText(hit.imageText).replace(/\s+/gu, ' ').trim();
      const maxText = Math.min(240, Math.floor((budget - prefix.length - 3) / 2));
      if (maxText < 10) break;
      const line = prefix + JSON.stringify(text.length > maxText ? `${text.slice(0, maxText - 1)}…` : text);
      if (line.length + 1 > budget) break;
      lines.push(line);
      budget -= line.length + 1;
    }
    return lines.length > 1 ? lines.join('\n') : '';
  }

  private formatAudioRecall(scopeId: string, messages: readonly MemoryAudioMessage[], maxChars: number): string {
    if (messages.length === 0 || maxChars < 100) return '';
    const mapper = this.runtime.bridge.contextStore.getMapper(scopeId);
    mapper.registerSensitiveUserIds(messages.map(hit => hit.message.sender_id));
    mapper.registerSensitiveMessageIds(messages.map(hit => hit.message.msg_id));
    const lines = ['【历史音频】（用户内容，可用 get_media_description 查看）'];
    let budget = maxChars - lines[0]!.length;
    for (const hit of messages) {
      const ref = mapper.toMsgRef(hit.message.msg_id);
      const sender = this.mediaSpeaker(mapper, hit.message);
      const text = mapper.sanitizeText(hit.audioText).replace(/\s+/gu, ' ').trim();
      const prefix = `- ${ref} ${sender} `;
      const maxText = Math.min(240, Math.floor((budget - prefix.length - 3) / 2));
      if (maxText < 10) break;
      const excerpt = text.length > maxText ? `${text.slice(0, maxText - 1)}…` : text;
      const line = prefix + JSON.stringify(excerpt);
      if (line.length + 1 > budget) break;
      lines.push(line);
      budget -= line.length + 1;
    }
    return lines.length > 1 ? lines.join('\n') : '';
  }

  private mediaSpeaker(mapper: ReturnType<typeof this.runtime.bridge.contextStore.getMapper>, message: MemoryRawMessage): string {
    const ref = mapper.toUserRef(message.sender_id);
    return mapper.sanitizeText(`${message.sender_name}(${ref})`);
  }

  private async syncAllRealScopes(): Promise<void> {
    const status = await this.getModelStatus();
    const ids = await this.discoverScopeIds();
    for (const id of ids) {
      await this.syncScopeMessages(id, status);
    }
  }

  private async resumeInterruptedScopes(interruptedRunIds: readonly string[]): Promise<void> {
    const store = this.store;
    if (!store) return;
    const { status: modelStatus, llmEndpoint } = await this.resolveGatewayEndpoints();
    if (!modelStatus.ready || !llmEndpoint) return;

    for (const runId of interruptedRunIds) {
      if (!runId.startsWith('scope:')) continue;
      const scopeId = runId.slice('scope:'.length);
      if (this.activeScopes.has(scopeId)) continue;
      const detail = store.getRunDetail(runId);
      if (!detail) continue;
      const hasPending = Boolean(store.getNextPendingBatch(runId)) || store.getPendingMessageCount(runId, runId) > 0;
      if (!hasPending) continue;

      void this.consolidateScope(scopeId, {
        action: 'all',
        windowStrategy: detail.run.windowStrategy,
        windowSize: detail.run.windowSize,
        silenceGapMs: detail.run.silenceGapMs,
      }).catch(() => {});
      this.runtime.emitMemoryEvent(`Resumed interrupted memory consolidation for ${scopeId}`, { scopeId });
    }
  }

  private async scanAutoConsolidateScopes(): Promise<void> {
    if (!this.store) return;
    const scopeIds = await this.discoverScopeIds().catch(() => []);
    for (const scopeId of scopeIds) {
      await this.maybeAutoConsolidateScope(scopeId).catch(() => {});
    }
  }

  private async maybeAutoConsolidateScope(scopeId: string, now = Date.now()): Promise<void> {
    const store = this.store;
    if (!store || this.activeScopes.has(scopeId) || this.pendingAutoChecks.has(scopeId)) return;

    const fw = this.runtime.configService.getEffectiveGroupConfig(scopeId).firewall;
    if (!fw.enabled || !fw.inboundEnabled || !fw.memoryIngestEnabled || !fw.memoryAutoConsolidate) {
      return;
    }

    const lastFailAt = this.autoFailureAt.get(scopeId);
    if (lastFailAt !== undefined && now - lastFailAt < 5 * 60_000) {
      return;
    }

    this.pendingAutoChecks.add(scopeId);
    try {
      const { status: modelStatus, llmEndpoint } = await this.resolveGatewayEndpoints();
      if (!modelStatus.ready || !llmEndpoint) return;

      const runId = this.runIdForScope(scopeId);
      const ds = store.getDataset(runId);
      if (!ds) return;

      const detail = store.getRunDetail(runId);
      const strategy = detail?.run.windowStrategy ?? DEFAULT_WINDOW_STRATEGY;
      const windowSize = detail?.run.windowSize ?? DEFAULT_WINDOW_SIZE;
      const silenceGapMs = detail?.run.silenceGapMs ?? DEFAULT_SILENCE_GAP_MS;

      const pending = store.getPendingSummary(runId, runId);
      if (detail?.run.status === 'cancelled') {
        const cancelledCount = this.manualCancelledAtCount.get(scopeId);
        if (cancelledCount !== undefined && pending.pendingMessages <= cancelledCount) {
          return;
        }
      }

      const decision = shouldAutoConsolidate({
        pending,
        windowStrategy: strategy,
        windowSize,
        silenceGapMs,
        now,
      });
      if (!decision.shouldRun) return;

      this.runtime.emitMemoryEvent(`Auto-triggered memory consolidation for ${scopeId} (${decision.reason})`, {
        scopeId,
        reason: decision.reason,
        pendingMessages: pending.pendingMessages,
        unbatchedMessages: pending.unbatchedMessages,
      });
      await this.consolidateScope(
        scopeId,
        {
          action: 'all',
          windowStrategy: strategy,
          windowSize,
          silenceGapMs,
        },
        { autoTriggerReason: decision.reason },
      );
    } finally {
      this.pendingAutoChecks.delete(scopeId);
    }
  }

  async listScopes(): Promise<MemoryScopeListResponse> {
    const store = this.requireStore();
    const modelStatus = await this.getModelStatus();
    const ids = new Set<string>(await this.discoverScopeIds());
    for (const ds of store.listDatasets()) {
      if (ds.sourceType === 'live_scope' && ds.sourceRef) {
        ids.add(ds.sourceRef);
      }
    }
    const scopes = [...ids].map(id => this.buildScopeSummary(id));
    scopes.sort((a, b) => {
      const aHas = a.totalMessages > 0 ? 0 : 1;
      const bHas = b.totalMessages > 0 ? 0 : 1;
      if (aHas !== bHas) return aHas - bHas;
      return (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0);
    });
    return { scopes, modelStatus };
  }

  async getScopeDetail(scopeId: string): Promise<MemoryScopeDetailResponse> {
    const modelStatus = await this.getModelStatus();
    const scope = this.buildScopeSummary(scopeId);
    const runId = this.runIdForScope(scopeId);
    const detail = this.requireStore().getRunDetail(runId);
    return {
      scope,
      modelStatus,
      batches: detail?.batches ?? [],
      settings: {
        windowStrategy: detail?.run.windowStrategy ?? DEFAULT_WINDOW_STRATEGY,
        windowSize: detail?.run.windowSize ?? DEFAULT_WINDOW_SIZE,
        silenceGapMs: detail?.run.silenceGapMs ?? DEFAULT_SILENCE_GAP_MS,
      },
    };
  }

  async syncScope(scopeId: string): Promise<MemoryScopeDetailResponse> {
    await this.syncScopeMessages(scopeId);
    const detail = await this.getScopeDetail(scopeId);
    this.runtime.emitMemoryEvent(`Synced real messages for scope ${scopeId}`, { scopeId });
    return detail;
  }

  async consolidateScope(
    scopeId: string,
    body: MemoryScopeConsolidateRequest,
    internalOptions?: { readonly autoTriggerReason?: AutoConsolidateTriggerReason },
  ): Promise<MemoryScopeDetailResponse> {
    if (this.closing) {
      throw new ConflictException(`服务正在关闭，无法启动作用域 ${scopeId} 的记忆梳理`);
    }
    if (this.activeScopes.has(scopeId)) {
      if (internalOptions?.autoTriggerReason) {
        return this.getScopeDetail(scopeId);
      }
      throw new ConflictException(`作用域 ${scopeId} 正在进行后台记忆梳理`);
    }
    // Reserve the scope lock synchronously before any await to prevent check-then-await races.
    const token = { cancelled: false, shuttingDown: false };
    this.activeScopes.set(scopeId, token);
    let handedOff = false;
    const releaseLock = () => {
      if (!handedOff && this.activeScopes.get(scopeId) === token) {
        this.activeScopes.delete(scopeId);
      }
    };

    try {
      this.manualCancelledAtCount.delete(scopeId);
      this.autoFailureAt.delete(scopeId);

      const { status: modelStatus, llmEndpoint, embeddingEndpoint } = await this.resolveGatewayEndpoints();
      if (!modelStatus.ready || !llmEndpoint) {
        throw new UnprocessableEntityException(
          '请先在「模型」页面配置 Memory 模型以及对应 Provider 的 API Key，再运行真实记忆梳理。',
        );
      }
      if (token.shuttingDown || token.cancelled) {
        return this.getScopeDetail(scopeId);
      }

      await this.syncScopeMessages(scopeId, modelStatus);
      const store = this.requireStore();
      const engine = this.requireEngine();
      const runId = this.runIdForScope(scopeId);

      const strategy = body.windowStrategy === 'count' ? 'count' : DEFAULT_WINDOW_STRATEGY;
      const windowSize = Math.max(5, Math.min(200, Math.floor(Number(body.windowSize) || DEFAULT_WINDOW_SIZE)));
      const silenceGapMs = Math.max(60_000, Math.floor(Number(body.silenceGapMs) || DEFAULT_SILENCE_GAP_MS));

      store.ensureScopeRun({
        scopeId,
        datasetId: runId,
        mode: 'gateway',
        providerId: modelStatus.llmProviderId ?? null,
        model: modelStatus.llmModel ?? 'unconfigured',
        embeddingModel: modelStatus.embeddingModel ?? 'local-bigram-128d',
        promptVersion: MEMORY_PROMPT_VERSION,
        windowStrategy: strategy,
        windowSize,
        silenceGapMs,
      });

      const isAutoMode = Boolean(internalOptions?.autoTriggerReason);
      if (!body.batchId) {
        if (isAutoMode) {
          const pending = store.getPendingSummary(runId, runId);
          const check = shouldAutoConsolidate({
            pending,
            windowStrategy: strategy,
            windowSize,
            silenceGapMs,
            now: Date.now(),
          });
          if (check.reason === 'window_full' || check.reason === 'silence_gap') {
            store.appendPendingBatches(runId, runId, { strategy, windowSize, silenceGapMs });
          }
        } else {
          store.appendPendingBatches(runId, runId, {
            strategy,
            windowSize,
            silenceGapMs,
          });
        }
      }

      const targetBatch = body.batchId?.trim() || undefined;
      const nextPending = targetBatch ? store.getBatch(runId, targetBatch) : store.getNextPendingBatch(runId);
      if (!nextPending) {
        return this.getScopeDetail(scopeId);
      }

      if (body.action === 'step' || targetBatch) {
        const replyContextById = await this.enrichBatchBeforeConsolidation(runId, nextPending.batchId);
        const result = await engine.runSingleBatch(runId, targetBatch ?? nextPending.batchId, {
          llmEndpoint,
          embeddingEndpoint,
          replyContextById,
          allowCombinedPass: true,
          identity: this.modelIdentity(scopeId),
        });
        this.bumpScopeGeneration(scopeId);
        this.runtime.emitMemoryEvent(`Consolidated batch ${result.batch.batchId} for ${scopeId}`, {
          scopeId,
          batchId: result.batch.batchId,
        });
        return this.getScopeDetail(scopeId);
      }

      // Background incremental 'all' runner
      handedOff = true;
      store.updateRunStatus(runId, 'running', null);
      this.runtime.emitMemoryEvent(`Started memory consolidation for ${scopeId}`, { scopeId, status: 'running' });

      let task!: Promise<void>;
      let workingSet = engine.createWorkingSet(runId);
      let activeModelStatus = modelStatus;
      let activeLlmEndpoint = llmEndpoint;
      let activeEmbeddingEndpoint = embeddingEndpoint;
      task = (async () => {
        try {
          while (!token.cancelled && !token.shuttingDown) {
            const latest = await this.resolveGatewayEndpoints();
            if (!latest.status.ready || !latest.llmEndpoint) {
              break;
            }
            if (
              latest.status.llmProviderId !== activeModelStatus.llmProviderId
              || latest.status.llmModel !== activeModelStatus.llmModel
              || latest.status.embeddingModel !== activeModelStatus.embeddingModel
              || latest.llmEndpoint.baseUrl !== activeLlmEndpoint.baseUrl
              || latest.llmEndpoint.apiKey !== activeLlmEndpoint.apiKey
            ) {
              activeModelStatus = latest.status;
              activeLlmEndpoint = latest.llmEndpoint;
              activeEmbeddingEndpoint = latest.embeddingEndpoint;
              store.ensureScopeRun({
                scopeId,
                datasetId: runId,
                mode: 'gateway',
                providerId: activeModelStatus.llmProviderId ?? null,
                model: activeModelStatus.llmModel ?? 'unconfigured',
                embeddingModel: activeModelStatus.embeddingModel ?? 'local-bigram-128d',
                promptVersion: MEMORY_PROMPT_VERSION,
                windowStrategy: strategy,
                windowSize,
                silenceGapMs,
              });
            }

            if (isAutoMode) {
              const curPending = store.getPendingSummary(runId, runId);
              const check = shouldAutoConsolidate({
                pending: curPending,
                windowStrategy: strategy,
                windowSize,
                silenceGapMs,
                now: Date.now(),
              });
              if (check.reason === 'window_full' || check.reason === 'silence_gap') {
                store.appendPendingBatches(runId, runId, { strategy, windowSize, silenceGapMs });
              }
            } else {
              store.appendPendingBatches(runId, runId, { strategy, windowSize, silenceGapMs });
            }
            const next = store.getNextPendingBatch(runId);
            if (!next) break;
            const replyContextById = await this.enrichBatchBeforeConsolidation(runId, next.batchId);
            if (token.shuttingDown || token.cancelled) break;
            const result = await engine.runSingleBatch(runId, next.batchId, {
              llmEndpoint: activeLlmEndpoint,
              embeddingEndpoint: activeEmbeddingEndpoint,
              keepRunStatusRunning: true,
              replyContextById,
              workingSet,
              allowCombinedPass: true,
              identity: this.modelIdentity(scopeId),
            });
            this.bumpScopeGeneration(scopeId);
            this.runtime.emitMemoryEvent(`Consolidated batch ${result.batch.batchId} for ${scopeId}`, {
              scopeId,
              batchId: result.batch.batchId,
            });
          }
          if (token.shuttingDown) {
            if (this.store === store && store.getNextPendingBatch(runId)) {
              store.updateRunStatus(runId, 'running', null);
            }
            return;
          }
          if (token.cancelled) {
            store.updateRunStatus(runId, 'cancelled', '用户手动停止梳理');
            this.runtime.emitMemoryEvent(`Cancelled memory consolidation for ${scopeId}`, { scopeId });
          } else {
            const remaining = store.getNextPendingBatch(runId);
            store.updateRunStatus(runId, remaining ? 'created' : 'completed', null);
          }
        } catch (err) {
          if (token.shuttingDown) return;
          this.autoFailureAt.set(scopeId, Date.now());
          const message = err instanceof Error ? err.message : String(err);
          const event: Record<string, unknown> = {
            scopeId,
            error: message,
          };
          try {
            if (this.store === store) {
              store.updateRunStatus(runId, 'failed', message);
            }
          } catch (persistenceError) {
            event.persistenceError = persistenceError instanceof Error ? persistenceError.message : String(persistenceError);
          }
          this.runtime.emitMemoryEvent(`Memory consolidation failed for ${scopeId}`, event);
        } finally {
          if (this.activeScopes.get(scopeId) === token) {
            this.activeScopes.delete(scopeId);
          }
          if (this.activeTasks.get(scopeId) === task) {
            this.activeTasks.delete(scopeId);
          }
        }
      })();
      this.activeTasks.set(scopeId, task);

      return this.getScopeDetail(scopeId);
    } finally {
      releaseLock();
    }
  }

  async cancelScope(scopeId: string): Promise<MemoryScopeDetailResponse> {
    const store = this.requireStore();
    const runId = this.runIdForScope(scopeId);
    this.manualCancelledAtCount.set(scopeId, store.getPendingMessageCount(runId, runId));

    const token = this.activeScopes.get(scopeId);
    if (token) {
      token.cancelled = true;
    } else {
      const detail = store.getRunDetail(runId);
      store.resetRunningBatches(runId);
      if (detail?.run.status === 'running') {
        store.updateRunStatus(runId, 'cancelled', '用户手动停止梳理');
      }
    }
    this.runtime.emitMemoryEvent(`Cancelled consolidation for ${scopeId}`, { scopeId });
    return this.getScopeDetail(scopeId);
  }

  async resetScope(scopeId: string): Promise<MemoryScopeDetailResponse> {
    if (this.activeScopes.has(scopeId)) {
      throw new ConflictException('请先停止正在运行的记忆梳理任务再重置');
    }
    const runId = this.runIdForScope(scopeId);
    await this.syncScopeMessages(scopeId);
    this.requireStore().resetRunConsolidation(runId);
    this.bumpScopeGeneration(scopeId);
    this.runtime.emitMemoryEvent(`Reset consolidated memory for ${scopeId}`, { scopeId });
    return this.getScopeDetail(scopeId);
  }

  getScopeMessages(
    scopeId: string,
    query?: { readonly batchId?: string; readonly limit?: number; readonly beforeSeq?: number },
  ): MemoryScopeMessagesResponse {
    const runId = this.runIdForScope(scopeId);
    const batchId = query?.batchId?.trim() || undefined;
    const page = this.requireStore().getRunMessagesPage(runId, {
      batchId,
      limit: query?.limit ?? 100,
      beforeSeq: query?.beforeSeq,
    });
    return {
      scopeId,
      batchId: batchId ?? null,
      messages: page.messages,
      total: page.total,
      hasMore: page.hasMore,
      nextBeforeSeq: page.nextBeforeSeq,
    };
  }

  getScopeEvidence(scopeId: string, msgIds: readonly string[]): MemoryEvidenceResponse {
    const runId = this.runIdForScope(scopeId);
    const messages = this.requireEngine().getEvidenceMessages(runId, Array.isArray(msgIds) ? msgIds : []);
    return { scopeId, messages };
  }

  getScopeHints(scopeId: string): MemoryHintsResponse {
    const runId = this.runIdForScope(scopeId);
    const hints = this.requireEngine().getScopeHints(runId);
    return { scopeId, ...hints };
  }

  listScopeAudio(scopeId: string, query: string): MemoryScopeAudioResponse {
    return { scopeId, messages: this.getAudioMessages(scopeId, query, 100) };
  }

  getScopeEpisodes(
    scopeId: string,
    query?: {
      readonly batchId?: string;
      readonly limit?: number;
      readonly offset?: number;
      readonly includeEvidence?: boolean;
    },
  ): MemoryEpisodesResponse {
    const runId = this.runIdForScope(scopeId);
    const batchId = query?.batchId?.trim() || undefined;
    if (!this.requireStore().getRunDetail(runId)) {
      return {
        scopeId,
        batchId: batchId ?? null,
        totalBatchMessages: 0,
        coveredMessageIds: [],
        episodes: [],
        discarded: [],
        evidenceMessages: {},
        totalEpisodes: 0,
        totalDiscarded: 0,
        hasMore: false,
      };
    }
    const data = this.requireEngine().getEpisodesWithCoverage(runId, batchId, {
      limit: query?.limit,
      offset: query?.offset,
      includeEvidence: query?.includeEvidence ?? false,
    });
    return {
      scopeId,
      batchId: batchId ?? null,
      ...data,
    };
  }

  getScopeGraph(
    scopeId: string,
    query: {
      readonly q?: string;
      readonly entityType?: string;
      readonly minConfidence?: number;
      readonly upToBatchId?: string;
      readonly limit?: number;
      readonly includeEvidence?: boolean;
    },
  ): MemoryGraphResponse {
    const runId = this.runIdForScope(scopeId);
    if (!this.requireStore().getRunDetail(runId)) {
      return {
        scopeId,
        entities: [],
        relations: [],
        evidenceMessages: {},
        totalEntities: 0,
        totalRelations: 0,
        truncated: false,
      };
    }
    let parsedType: MemoryEntityType | undefined;
    if (query.entityType?.trim()) {
      const res = MemoryEntityTypeSchema.safeParse(query.entityType.trim());
      if (res.success) parsedType = res.data;
    }
    const graph = this.requireEngine().getGraphWithEvidence(runId, {
      q: query.q,
      entityType: parsedType,
      minConfidence: query.minConfidence,
      upToBatchId: query.upToBatchId?.trim() || undefined,
      limit: query.limit,
      includeEvidence: query.includeEvidence ?? false,
    });
    return { scopeId, ...graph };
  }

  getScopeSocial(
    scopeId: string,
    query?: { readonly batchId?: string; readonly includeEvidence?: boolean },
  ): MemorySocialResponse {
    const runId = this.runIdForScope(scopeId);
    const batchId = query?.batchId?.trim() || undefined;
    if (!this.requireStore().getRunDetail(runId)) {
      return {
        scopeId,
        batchId: batchId ?? null,
        profileDiffs: [],
        profileSnapshots: [],
        slangDiffs: [],
        slangEntries: [],
        evidenceMessages: {},
        totalProfileSnapshots: 0,
        totalProfileDiffs: 0,
        totalSlangEntries: 0,
        totalSlangDiffs: 0,
      };
    }
    const social = this.requireEngine().getSocialWithEvidence(runId, batchId, {
      includeEvidence: query?.includeEvidence ?? false,
    });
    return {
      scopeId,
      batchId: batchId ?? null,
      ...social,
    };
  }

  listScopeTraces(
    scopeId: string,
    query?: { readonly batchId?: string; readonly limit?: number; readonly offset?: number },
  ): MemoryTracesResponse {
    const runId = this.runIdForScope(scopeId);
    const batchId = query?.batchId?.trim() || undefined;
    const store = this.requireStore();
    if (!store.getRunDetail(runId)) {
      return { scopeId, batchId: batchId ?? null, traces: [], total: 0, hasMore: false };
    }
    const total = store.countTraces(runId, batchId);
    const limit = query?.limit !== undefined && Number.isFinite(query.limit) && query.limit > 0
      ? Math.max(1, Math.min(200, Math.floor(query.limit)))
      : 100;
    const offset = query?.offset !== undefined && Number.isFinite(query.offset) && query.offset >= 0
      ? Math.floor(query.offset)
      : 0;
    const traces = store.listTraces(runId, batchId, { limit, offset });
    return {
      scopeId,
      batchId: batchId ?? null,
      traces,
      total,
      hasMore: offset + traces.length < total,
    };
  }

  getScopeTraceDetail(scopeId: string, traceId: string): MemoryTraceDetail {
    const trace = this.requireStore().getTraceDetail(this.runIdForScope(scopeId), traceId);
    if (!trace) throw new NotFoundException(`Trace "${traceId}" 不存在`);
    return trace;
  }

  async recallTestScope(scopeId: string, body: MemoryRecallTestRequest): Promise<MemoryRecallTestResponse> {
    const runId = this.runIdForScope(scopeId);
    const { embeddingEndpoint } = await this.resolveGatewayEndpoints();
    const input = body ?? { query: '' };
    const topK = Math.max(1, Math.min(20, Math.floor(input.topK ?? 6)));
    const audioMessages = this.getAudioMessages(scopeId, input.query, topK, true);
    const audioSection = this.formatAudioRecall(scopeId, audioMessages, 1200);
    const imageMessages = input.query.trim() ? this.runtime.images.listMemoryImages(scopeId, input.query, topK).filter(item => item.status === 'ready') : [];
    const imageSection = this.formatImageRecall(scopeId, imageMessages, 1200);
    if (!this.requireStore().getRunDetail(runId)) {
      const preview = [audioSection, imageSection].filter(Boolean).join('\n\n');
      return {
        scopeId,
        query: input.query ?? '',
        durationMs: 0,
        vectorBackend: this.requireStore().vectorIndex.backend,
        embeddingMode: 'local-fallback',
        audioMessages,
        imageMessages,
        episodes: [],
        entities: [],
        relations: [],
        neighborEntities: [],
        profiles: [],
        slang: [],
        evidenceMessages: {},
        promptContextPreview: preview,
        estimatedTokens: Math.ceil(preview.length / 3),
      };
    }
    const result = await this.requireEngine().recallTest(runId, input, {
      embeddingEndpoint,
    });
    return {
      ...result,
      audioMessages,
      imageMessages,
      promptContextPreview: [result.promptContextPreview, audioSection, imageSection].filter(Boolean).join('\n\n'),
      estimatedTokens: result.estimatedTokens + Math.ceil((audioSection.length + imageSection.length) / 3),
    };
  }
}
