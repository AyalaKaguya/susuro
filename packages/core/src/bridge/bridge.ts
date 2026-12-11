import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import type { AcpDriver } from '../acp/client.js';
import { resolveAcpProviderEndpoint } from '../acp/codex-home.js';
import type { ConfigService } from '../infra/config/service.js';
import { TomlConfigSchema, toPlainObject, type HumanlikeConfig } from '../infra/config/schema.js';
import type { AwarenessEngine } from '../infra/awareness/engine.js';
import { findWakeWord } from '../infra/awareness/wake-words.js';
import { ImageGenerationError, MAX_GENERATED_IMAGE_BYTES, imageReferenceKey, requestGeneratedImage, type ImageGenerationRequest, type ImageReferenceInput } from '../infra/gateway/images.js';
import { MAX_REFERENCE_IMAGES, ReferenceCollageCache, defaultDirectEditImages, maxReferenceImagesForSlots, packReferenceImages } from '../infra/gateway/image-compose.js';
import { resolveGatewayProviderEndpoint } from '../infra/gateway/models.js';
import { FirewallEngine } from '../infra/firewall/engine.js';
import type { HumanlikeEngine } from '../infra/humanlike/engine.js';
import type { HumanlikeTriggerMode } from '../infra/humanlike/types.js';
import type { PermissionEngine } from '../infra/permission/engine.js';
import type { ActorIdentity } from '../infra/permission/types.js';
import type { MemberPersonaStore } from '../infra/personas/store.js';
import type { SandboxManager } from '../infra/sandbox/manager.js';
import type { OneBotClient, QQAction, QQActionResult, QQObservedFileUpload } from '../onebot/client.js';
import type { ForwardNode, QQInbound, QQSendSegment } from '../onebot/protocol.js';
import { numericId, parseMessageContent, positiveId } from '../onebot/protocol.js';
import type { ChatAudioHooks, ChatImageHooks } from './audio.js';
import { ChatContextStore, type ChatIdentityHooks } from './chat-context-store.js';
import { ChatMcpServer, type GroupModePatchInput } from './chat-mcp-server.js';
import type { PersonMemoryHooks } from './person-memory.js';
import type { ScheduledTaskHooks, ScheduledTaskWake, ScheduledTaskWakeResult } from './scheduled-tasks.js';
import { parseScheduledScope } from './scheduled-cron.js';
import type { ChatVideoHooks } from './video.js';
import { countVisibleChars } from './reply-format.js';
import {
  ConversationLoop,
  type InboundTurnMeta,
  type LoopInspectionSnapshot,
  type LoopStatus,
  type LoopTrackedSessionInfo,
  type MemoryRecallProvider,
} from './conversation-loop.js';

// QQ face ID reported by OneBot for the hourglass sent in the group.
const PENDING_REACTION_EMOJI_ID = '481';
const TYPING_CHARS_PER_SECOND = 8;
const TEXT_SEND_PAUSE_MS = 3000;
const BURST_FOLLOWUP_WINDOW_MS = 12_000;
const MAX_PENDING_AUDIO_WAKES = 500;
const MAX_LOOPS = 200;
const MAX_ACTIVE_IMAGE_GENERATIONS = 3;
const MAX_IMAGE_REFERENCE_SETS = 256;
const WORKSPACE_CLEANUP_STARTUP_DELAY_MS = 30_000;
const WORKSPACE_CLEANUP_CHECK_INTERVAL_MS = 6 * 3_600_000;

function isSameTtsConfig(
  first: { readonly base_url: string; readonly model: string; readonly voice: string },
  second: { readonly base_url: string; readonly model: string; readonly voice: string } | undefined,
): boolean {
  return first.base_url === second?.base_url && first.model === second.model && first.voice === second.voice;
}

function splitMessageChunks(text: string, maxChars: number): string[] {
  const normalized = text.trim();
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];

  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < normalized.length) {
    let end = Math.min(cursor + maxChars, normalized.length);
    if (end < normalized.length) {
      const lastNewline = normalized.lastIndexOf('\n', end);
      if (lastNewline > cursor + Math.floor(maxChars / 2)) {
        end = lastNewline;
      }
    }
    const piece = normalized.slice(cursor, end).trim();
    if (piece) chunks.push(piece);
    cursor = end;
  }
  return chunks;
}

/**
 * Bridges OneBot v11 conversations to independent per-conversation ACP loops,
 * backed by ConfigService, AwarenessEngine, PermissionEngine, and SandboxManager.
 * Contains ZERO slash-command interception.
 */
interface PendingCoalesceTurn {
  timer: NodeJS.Timeout;
  firstEnqueuedAt: number;
}

interface ImageReferenceSet {
  readonly ownerUserId: number;
  readonly references: readonly ImageReferenceInput[];
}

export class AcpBridge {
  private readonly loops = new Map<string, ConversationLoop>();
  private readonly activePendingReactions = new Set<string>();
  private readonly pendingReactionSetOps = new Map<string, Promise<void>>();
  private readonly inboundHandler: (inbound: QQInbound) => void;
  private readonly fileUploadHandler: (upload: QQObservedFileUpload) => void;
  private readonly firewall: FirewallEngine;
  private readonly textSendQueues = new Map<string, Promise<void>>();
  private readonly voiceSendQueues = new Map<string, Promise<void>>();
  private readonly lastBotTextSendAt = new Map<string, number>();
  private readonly coalescePending = new Map<string, PendingCoalesceTurn>();
  private readonly activeHumanlikeTurns = new Set<Promise<void>>();
  private readonly imageReferenceSets = new Map<string, ImageReferenceSet>();
  private readonly imageCollages = new ReferenceCollageCache();
  private activeImageGenerations = 0;
  private sendLifetime = new AbortController();
  private memoryRecallProvider?: MemoryRecallProvider;
  private personMemoryHooks?: PersonMemoryHooks;
  private scheduledTaskHooks?: ScheduledTaskHooks;
  private audioHooks?: ChatAudioHooks;
  private imageHooks?: ChatImageHooks;
  private videoHooks?: ChatVideoHooks;
  private groupModeUpdater?: (scopeId: string, patch: GroupModePatchInput) => Promise<Record<string, unknown>>;
  private sessionLifecycleListener?: (info: LoopTrackedSessionInfo) => void;
  private workspaceCleanupStartupTimer?: NodeJS.Timeout;
  private workspaceCleanupInterval?: NodeJS.Timeout;
  private readonly pendingAudioWakes = new Map<string, {
    readonly inbound: QQInbound;
    readonly meta: InboundTurnMeta;
  }>();
  readonly contextStore: ChatContextStore;
  readonly chatMcp: ChatMcpServer;

  constructor(
    private readonly configService: ConfigService,
    private readonly onebot: OneBotClient,
    private readonly acp: AcpDriver,
    private readonly awareness: AwarenessEngine,
    private readonly permission: PermissionEngine,
    private readonly sandbox: SandboxManager,
    firewall?: FirewallEngine,
    private readonly waitBeforeTextSend = (ms: number, signal: AbortSignal) => wait(ms, undefined, { signal }),
    private readonly humanlike?: HumanlikeEngine,
    personas?: MemberPersonaStore,
  ) {
    this.firewall = firewall ?? new FirewallEngine(configService, permission.audit);
    this.contextStore = new ChatContextStore({
      botId: configService.get().qq.botId,
      awareness,
      onebot,
      sandbox,
      personas,
      getManagedGroupIds: () => this.configService.get().qq.groupIds,
    });
    this.firewall.setSensitiveIdentityProvider(scopeId => {
      const mapper = this.contextStore.getMapper(scopeId);
      return [...mapper.sensitiveIdentityIds(), ...mapper.sensitiveMessageIds()];
    });
    this.chatMcp = new ChatMcpServer(this.contextStore, {
      resolvePermissions: (_scopeId, actor) => (actor ? this.permission.resolvePermissions(actor) : undefined),
      canSendVoice: scopeId => Boolean(this.resolveOneBotTarget(scopeId))
        && Boolean(this.configService.get().gatewayModels.tts)
        && !this.sendLifetime.signal.aborted,
      sendVoice: params => this.sendVoiceReply(params),
      getAudioHooks: () => this.audioHooks,
      getImageHooks: () => this.imageHooks,
      getVideoHooks: () => this.videoHooks,
      canGenerateImage: (scopeId, actor) => this.canGenerateImage(scopeId, actor),
      canAccessAudio: (scopeId, actor, download) => {
        if (!actor || actor.scopeId !== scopeId || this.sendLifetime.signal.aborted) return false;
        const access = this.permission.resolvePermissions(actor);
        return !access.isBlocked
          && access.chatCapabilities.memoryAccess
          && (!download || access.sandboxLevel !== 'none');
      },
      canRecallMemory: scopeId => Boolean(this.memoryRecallProvider)
        && this.configService.getEffectiveGroupConfig(scopeId).firewall.memoryRecallEnabled,
      recallMemory: req => this.memoryRecallProvider?.(req) ?? Promise.resolve(null),
      getPersonMemoryHooks: () => this.personMemoryHooks,
      getScheduledTaskHooks: () => this.scheduledTaskHooks,
      execSandboxCommand: async ({ scopeId, actor, command, args, stdin, writable, timeoutMs }) => {
        const perms = this.permission.resolvePermissions(actor);
        return await this.sandbox.execute(
          scopeId,
          perms.sandboxLevel,
          { command, args, stdin, writable, timeoutMs },
          actor.userId,
        );
      },
      getRuntimeStatus: async ({ scopeId, actor }) => {
        const effective = this.configService.getEffectiveGroupConfig(scopeId);
        const quota = await this.sandbox.workspaces.checkQuota(scopeId);
        const perms = this.permission.resolvePermissions(actor);
        return {
          scopeType: scopeId.startsWith('private:') ? 'private' : 'group',
          role: perms.role,
          sandboxLevel: perms.sandboxLevel,
          sandboxExecutor: effective.sandbox.executor,
          sandboxNetworkEnabled: effective.sandbox.networkEnabled,
          workspaceQuota: {
            ok: quota.ok,
            totalBytes: quota.totalBytes,
            maxBytes: quota.maxBytes,
            fileCount: quota.fileCount,
            maxFiles: quota.maxFiles,
          },
          switches: {
            readOnly: effective.readOnly,
            humanlikeEnabled: effective.humanlike.enabled,
            proactivePeekEnabled: effective.humanlike.proactivePeekEnabled,
            memoryRecallEnabled: effective.firewall.memoryRecallEnabled,
            scheduledTaskAgentEnabled: effective.firewall.scheduledTaskAgentEnabled,
          },
          model: {
            name: effective.acp.model ?? 'default',
            reasoningEffort: effective.acp.reasoningEffort,
          },
          loop: this.getLoopStatus(scopeId),
        };
      },
      manageGroupMode: async ({ scopeId, patch }) => await this.applyGroupModePatch(scopeId, patch),
      recallBotMessage: async ({ scopeId, messageId }) => {
        if (!this.onebot.isOwnMessage(scopeId, messageId)) {
          return { recalled: false, reason: 'not_own_or_expired_message' };
        }
        const messageNum = numericId(messageId);
        if (messageNum === undefined) {
          return { recalled: false, reason: 'invalid_message_id' };
        }
        try {
          const receipt = await this.onebot.send(scopeId, {
            action: 'delete_msg',
            params: { message_id: messageNum },
          });
          return {
            recalled: receipt.outcome === 'confirmed',
            ...(receipt.outcome !== 'confirmed' ? { reason: `onebot_${receipt.outcome}` } : {}),
          };
        } catch (error) {
          return { recalled: false, reason: error instanceof Error ? error.message : String(error) };
        }
      },
      sendSegments: params => this.sendRichSegments(params),
      sendForwardBundle: params => this.sendForwardBundle(params),
      sendFile: params => this.uploadConversationFile(params),
      canWriteWorkspace: ({ actor }) => {
        if (!actor) {
          return { allowed: false, reason: 'missing_actor' };
        }
        const perms = this.permission.resolvePermissions(actor);
        if (perms.isBlocked) {
          return { allowed: false, role: perms.role, sandboxLevel: perms.sandboxLevel, reason: 'role_blocked' };
        }
        if (perms.sandboxLevel !== 'workspace-rw' && perms.sandboxLevel !== 'exec-sandboxed') {
          return { allowed: false, role: perms.role, sandboxLevel: perms.sandboxLevel, reason: `sandbox_${perms.sandboxLevel}_readonly` };
        }
        return { allowed: true, role: perms.role, sandboxLevel: perms.sandboxLevel, reason: 'ok' };
      },
      recordWorkspaceAudit: event => {
        const role = event.actor ? this.permission.resolveRole(event.actor) : undefined;
        this.permission.audit.record({
          kind: event.kind,
          scopeId: event.scopeId,
          userId: event.actor?.userId,
          role,
          action: event.action,
          allowed: event.allowed,
          reason: event.reason,
          meta: event.meta,
        });
      },
      recordAdminAudit: event => {
        const role = event.actor ? this.permission.resolveRole(event.actor) : undefined;
        this.permission.audit.record({
          kind: 'admin_action',
          scopeId: event.scopeId,
          userId: event.actor?.userId,
          role,
          action: event.action,
          allowed: event.allowed,
          reason: event.reason,
          meta: event.meta,
        });
      },
    });
    this.inboundHandler = inbound => this.handleInbound(inbound);
    this.fileUploadHandler = upload => {
      this.contextStore.recordGroupFileUpload(upload);
      if (!this.audioHooks) return;
      const cfg = this.configService.get();
      const group = positiveId(upload.groupId);
      if (!group || !cfg.qq.groupIds.includes(group) || upload.userId === cfg.qq.botId) return;
      const content = parseMessageContent([{ type: 'file', data: {
        name: upload.name, file_id: upload.fileId, busid: upload.busid, size: upload.size, url: upload.url,
      } }], cfg.qq.botId);
      if (!content.audios.length) return;
      const uploadID = createHash('sha256')
        .update(JSON.stringify([upload.groupId, upload.fileId ?? upload.url ?? [upload.userId, upload.name, upload.ts]]))
        .digest('hex').slice(0, 24);
      this.handleInbound({
        ...content,
        kind: 'message',
        groupId: upload.groupId,
        messageId: `upload-${uploadID}`,
        userId: upload.userId,
        botId: cfg.qq.botId,
        ts: upload.ts,
        trust: 'NORMAL',
      }, true);
    };
  }

  start(): void {
    if (this.sendLifetime.signal.aborted) this.sendLifetime = new AbortController();
    this.onebot.on('inbound', this.inboundHandler);
    this.onebot.on('file_upload', this.fileUploadHandler);
    void this.chatMcp.start().catch(err => {
      process.stderr.write(
        `[susuro:bridge] failed to start chat MCP server: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    });
    if (!this.workspaceCleanupStartupTimer) {
      this.workspaceCleanupStartupTimer = setTimeout(() => {
        this.workspaceCleanupStartupTimer = undefined;
        void this.runWorkspaceMaintenance();
      }, WORKSPACE_CLEANUP_STARTUP_DELAY_MS);
      this.workspaceCleanupStartupTimer.unref?.();
    }
    if (!this.workspaceCleanupInterval) {
      this.workspaceCleanupInterval = setInterval(() => {
        void this.runWorkspaceMaintenance();
      }, WORKSPACE_CLEANUP_CHECK_INTERVAL_MS);
      this.workspaceCleanupInterval.unref?.();
    }
  }

  private async runWorkspaceMaintenance(): Promise<void> {
    if (this.sendLifetime.signal.aborted) return;
    try {
      const report = await this.sandbox.workspaces.runScheduledCleanupIfDue();
      if (report && report.removedFiles > 0) {
        const freedMb = (report.freedBytes / (1024 * 1024)).toFixed(2);
        process.stderr.write(
          `[susuro:sandbox] weekly cleanup pruned ${report.removedFiles} expired files (${freedMb} MiB) across ${report.scannedScopes} workspaces\n`,
        );
      }
    } catch (err) {
      process.stderr.write(
        `[susuro:sandbox] weekly cleanup failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  async stop(): Promise<void> {
    if (this.workspaceCleanupStartupTimer) {
      clearTimeout(this.workspaceCleanupStartupTimer);
      this.workspaceCleanupStartupTimer = undefined;
    }
    if (this.workspaceCleanupInterval) {
      clearInterval(this.workspaceCleanupInterval);
      this.workspaceCleanupInterval = undefined;
    }
    this.sendLifetime.abort();
    for (const pending of this.coalescePending.values()) {
      clearTimeout(pending.timer);
    }
    this.coalescePending.clear();
    if (this.activeHumanlikeTurns.size > 0) {
      await Promise.allSettled([...this.activeHumanlikeTurns]);
    }
    this.textSendQueues.clear();
    this.voiceSendQueues.clear();
    this.lastBotTextSendAt.clear();
    this.pendingAudioWakes.clear();
    this.onebot.off('inbound', this.inboundHandler);
    this.onebot.off('file_upload', this.fileUploadHandler);
    await Promise.all([...this.loops.values()].map(loop => loop.stop()));
    this.loops.clear();
    this.imageReferenceSets.clear();
    this.imageCollages.clear();
    this.activePendingReactions.clear();
    this.pendingReactionSetOps.clear();
    await this.humanlike?.flush();
    await this.chatMcp.stop();
  }

  setMemoryRecallProvider(provider?: MemoryRecallProvider): void {
    this.memoryRecallProvider = provider;
  }

  setChatIdentityHooks(hooks?: ChatIdentityHooks): void {
    this.contextStore.setIdentityHooks(hooks);
  }

  setPersonMemoryHooks(hooks?: PersonMemoryHooks): void {
    this.personMemoryHooks = hooks;
  }

  setAudioHooks(hooks?: ChatAudioHooks): void {
    this.audioHooks = hooks;
    this.pendingAudioWakes.clear();
  }

  setImageHooks(hooks?: ChatImageHooks): void {
    this.imageHooks = hooks;
  }

  setVideoHooks(hooks?: ChatVideoHooks): void {
    this.videoHooks = hooks;
  }

  private canGenerateImage(scopeId: string, actor: ActorIdentity): boolean {
    const config = this.configService.get();
    const selection = config.gatewayModels.image_generation;
    if (!selection || this.sendLifetime.signal.aborted || actor.scopeId !== scopeId || !this.resolveOneBotTarget(scopeId)
      || this.configService.getEffectiveGroupConfig(scopeId).readOnly) return false;
    const access = this.permission.resolvePermissions(actor);
    return !access.isBlocked && access.canTrigger && access.chatCapabilities.richOutbound
      && (access.sandboxLevel === 'workspace-rw' || access.sandboxLevel === 'exec-sandboxed')
      && Boolean(selection.provider || (config.acp.preset === 'codex' && !config.acp.command));
  }

  private async generateImage(actor: ActorIdentity, request: ImageGenerationRequest, signal: AbortSignal): Promise<string> {
    const { scopeId } = actor;
    const config = this.configService.get();
    const selection = config.gatewayModels.image_generation;
    if (!selection || !this.canGenerateImage(scopeId, actor)) throw new ImageGenerationError('当前会话的生图权限已关闭');
    if (this.activeImageGenerations >= MAX_ACTIVE_IMAGE_GENERATIONS) throw new ImageGenerationError('生图任务较多，请稍后重试');
    ++this.activeImageGenerations;
    try {
      const prompt = this.firewall.filterDerivedText(scopeId, request.prompt);
      if (!prompt?.trim()) throw new ImageGenerationError('图片描述未通过会话防火墙');
      const endpoint = await (selection.provider
        ? resolveGatewayProviderEndpoint(config.gatewayModels, selection.provider)
        : resolveAcpProviderEndpoint(config.acp)).catch(() => undefined);
      if (!endpoint) throw new ImageGenerationError('生图供应商配置不可用');
      const source: ImageReferenceInput | undefined = request.sourcePath
        ? { type: 'workspace_path', path: request.sourcePath, label: '编辑底图', priority: 'primary' }
        : undefined;
      // Resolve references afresh on every round so OneBot recalls, updated
      // personas, and revocations still take effect. The record holds handles only.
      const sourceReferences = request.sourcePath
        ? this.imageReferenceSets.get(JSON.stringify([scopeId, path.posix.normalize(request.sourcePath)]))
        : undefined;
      const inherited = request.inheritReferences !== false && sourceReferences?.ownerUserId === actor.userId
        ? sourceReferences.references : [];
      const refs = new Map<string, ImageReferenceInput>();
      for (const ref of [...(source ? [source] : []), ...(request.referenceImages ?? []), ...inherited]) {
        const key = imageReferenceKey(ref);
        if (!refs.has(key)) refs.set(key, ref);
      }
      const refInputs = [...refs.values()].sort((left, right) =>
        Number(right.priority === 'primary') - Number(left.priority === 'primary'));
      const access = this.permission.resolvePermissions(actor);
      if (refInputs.some(ref => ref.type !== 'workspace_path' && (!access.chatCapabilities.memoryAccess
        || (access.role === 'stranger' && ref.type !== 'chat_asset')))) {
        throw new ImageGenerationError('当前会话无法使用人物或群聊图片参考');
      }
      const maxDirectImages = selection.max_direct_images ?? defaultDirectEditImages(selection.model);
      const maxRefs = maxReferenceImagesForSlots(maxDirectImages, Boolean(source));
      if (refInputs.length > maxRefs) {
        const detail = source ? '（含独立编辑底图）' : '';
        const adjustment = inherited.length ? '，或关闭 inherit_references 并指定要保留的原图' : '';
        throw new ImageGenerationError(`当前最多可使用 ${maxRefs} 张输入图${detail}。请分图绘制${adjustment}`);
      }

      let quota = await this.sandbox.workspaces.checkQuota(scopeId);
      if (quota.totalBytes + MAX_GENERATED_IMAGE_BYTES > quota.maxBytes || quota.fileCount + 1 > quota.maxFiles) {
        await this.sandbox.workspaces.cleanupExpiredFiles(scopeId).catch(() => ({ removedFiles: 0, freedBytes: 0 }));
        quota = await this.sandbox.workspaces.checkQuota(scopeId);
      }
      if (quota.totalBytes >= quota.maxBytes || quota.fileCount >= quota.maxFiles) {
        throw new ImageGenerationError('当前会话工作区配额已满，请先清理旧文件后再试');
      }

      const resolvedRefs = await Promise.all(refInputs.map(async ref => ({
        ...await this.contextStore.resolveReferenceImage(scopeId, ref, { signal, actorUserId: actor.userId }),
        priority: ref.priority,
      })));
      signal.throwIfAborted();
      const packed = await packReferenceImages(resolvedRefs, {
        maxSlots: maxDirectImages,
        hasEditBase: Boolean(source),
        signal,
        compose: (images, abort, layout) => this.imageCollages.compose(scopeId, images, abort, layout),
      });
      signal.throwIfAborted();
      if (!this.canGenerateImage(scopeId, actor)) throw new ImageGenerationError('当前会话的生图权限已关闭');

      const personaNoteLines = resolvedRefs.flatMap((item, idx) => {
        const note = item.personaNote?.trim();
        return note ? [`- 参考${idx + 1}${item.label ? `(${item.label})` : ''}: ${note}`] : [];
      });
      const personaNotesBlock = personaNoteLines.length > 0
        ? `【成员人设外观补充】\n${personaNoteLines.join('\n')}`
        : undefined;
      const editNote = source && resolvedRefs.length > 1
        ? '第一张输入图是编辑底图。保留其构图、文字及未要求改动的部分，其他输入只用来校对对应角色或元素。'
        : undefined;
      const combinedExtras = [editNote, personaNotesBlock, packed.promptNote].filter(Boolean).join('\n');
      const filteredPrompt = combinedExtras
        ? this.firewall.filterDerivedText(scopeId, `${request.prompt}\n${combinedExtras}`)
        : prompt;
      const finalPrompt = filteredPrompt && this.contextStore.sanitizeText(scopeId, filteredPrompt);
      if (!finalPrompt?.trim()) throw new ImageGenerationError('图片描述未通过会话防火墙');
      const image = await requestGeneratedImage({ ...endpoint, model: selection.model }, {
        ...request,
        prompt: finalPrompt,
      }, packed.images, signal);
      signal.throwIfAborted();
      if (!this.canGenerateImage(scopeId, actor)) throw new ImageGenerationError('当前会话的生图权限已关闭');
      const saved = await this.contextStore.stageGeneratedImage(scopeId, image, signal)
        .catch(() => { throw new ImageGenerationError('无法保存生成的图片，请检查会话工作区配额'); });
      this.imageReferenceSets.set(JSON.stringify([scopeId, saved]), {
        ownerUserId: actor.userId,
        references: refInputs.filter(ref => ref !== source || !sourceReferences),
      });
      if (this.imageReferenceSets.size > MAX_IMAGE_REFERENCE_SETS) {
        this.imageReferenceSets.delete(this.imageReferenceSets.keys().next().value!);
      }
      this.permission.audit.record({
        kind: 'workspace_write', scopeId, userId: actor.userId, role: this.permission.resolveRole(actor),
        action: 'generate_image', allowed: true, reason: 'ok',
        meta: {
          bytes: image.bytes.byteLength,
          edited: resolvedRefs.length > 0,
          referenceCount: resolvedRefs.length,
          apiImageCount: packed.images.length,
          merged: packed.merged,
        },
      });
      return saved;
    } finally {
      --this.activeImageGenerations;
    }
  }

  filterAudioText(scopeId: string, text: string): string | undefined {
    return this.firewall.filterDerivedText(scopeId, text);
  }

  handleAudioTranscript(inbound: QQInbound, text: string, final = true): void {
    if (!inbound.messageId) return;
    const key = `${inbound.groupId}:${inbound.messageId}`;
    const pending = this.pendingAudioWakes.get(key);
    if (final) this.pendingAudioWakes.delete(key);
    if (!pending || !text.trim() || this.sendLifetime.signal.aborted
        || this.contextStore.isMessageRecalled(inbound.groupId, inbound.messageId)) return;

    const cfg = this.configService.get();
    const group = positiveId(pending.inbound.groupId);
    if (!group || !cfg.qq.groupIds.includes(group)) return;
    const effective = this.configService.getEffectiveGroupConfig(pending.inbound.groupId);
    if (!findWakeWord(text, effective.awareness)) return;
    this.pendingAudioWakes.delete(key);
    const now = Date.now();
    const verdict = this.awareness.evaluateIntervention(
      { ...pending.inbound, directText: text },
      { isReplyToBot: false, now },
    );
    if (verdict.mode !== 'name_mention' || !pending.meta.actor
        || !this.permission.checkTrigger(pending.meta.actor, verdict.mode, now).allowed) return;
    const limit = Math.min(4000, effective.firewall.maxInboundChars);
    let excerpt = text;
    if (text.length > limit) {
      const wakeIndex = text.toLowerCase().indexOf(verdict.wakeWord?.word.toLowerCase() ?? '');
      const start = Math.max(0, Math.min(wakeIndex - Math.floor(limit / 3), text.length - limit));
      excerpt = `${start > 0 ? '…' : ''}${text.slice(start, start + limit)}${start + limit < text.length ? '…' : ''}`;
    }
    const trigger = { ...pending.inbound, directText: excerpt, text: excerpt };
    this.getOrCreateLoop(trigger.groupId).enqueueInbound(trigger, {
      ...pending.meta,
      allowSilentSkip: verdict.allowSilentSkip,
      nameMention: true,
      wakeWord: verdict.wakeWord,
      spokenTrigger: true,
      alreadyRecorded: true,
    });
  }

  setScheduledTaskHooks(hooks?: ScheduledTaskHooks): void {
    this.scheduledTaskHooks = hooks;
  }

  setGroupModeUpdater(
    updater?: (scopeId: string, patch: GroupModePatchInput) => Promise<Record<string, unknown>>,
  ): void {
    this.groupModeUpdater = updater;
  }

  private async applyGroupModePatch(scopeId: string, patch: GroupModePatchInput): Promise<Record<string, unknown>> {
    if (this.groupModeUpdater) {
      return await this.groupModeUpdater(scopeId, patch);
    }
    const cfgPath = this.configService.configPath;
    let rawObj: Record<string, unknown> = {};
    try {
      const content = await readFile(cfgPath, 'utf8');
      rawObj = (content.trim() ? toPlainObject(parseToml(content)) : {}) as Record<string, unknown>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error(`无法读取配置文件: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const groups = (rawObj.groups && typeof rawObj.groups === 'object' && !Array.isArray(rawObj.groups)
      ? { ...(rawObj.groups as Record<string, unknown>) }
      : {}) as Record<string, Record<string, unknown>>;
    const group = { ...(groups[scopeId] ?? {}) };
    if (patch.readOnly !== undefined) group.read_only = patch.readOnly;
    if (patch.humanlikeEnabled !== undefined || patch.proactivePeekEnabled !== undefined) {
      const hl = { ...((group.humanlike as Record<string, unknown> | undefined) ?? {}) };
      if (patch.humanlikeEnabled !== undefined) hl.enabled = patch.humanlikeEnabled;
      if (patch.proactivePeekEnabled !== undefined) hl.proactive_peek_enabled = patch.proactivePeekEnabled;
      group.humanlike = hl;
    }
    if (patch.memoryRecallEnabled !== undefined || patch.scheduledTaskAgentEnabled !== undefined) {
      const fw = { ...((group.firewall as Record<string, unknown> | undefined) ?? {}) };
      if (patch.memoryRecallEnabled !== undefined) fw.memory_recall_enabled = patch.memoryRecallEnabled;
      if (patch.scheduledTaskAgentEnabled !== undefined) fw.scheduled_task_agent_enabled = patch.scheduledTaskAgentEnabled;
      group.firewall = fw;
    }
    groups[scopeId] = group;
    const nextRaw = { ...rawObj, groups };
    const validated = TomlConfigSchema.safeParse(nextRaw);
    if (!validated.success) {
      throw new Error('群配置变更未通过校验');
    }
    const rendered = `${stringifyToml(nextRaw as Record<string, unknown>)}\n`;
    const tempPath = path.join(path.dirname(cfgPath), `.${path.basename(cfgPath)}.${randomUUID()}.tmp`);
    try {
      await writeFile(tempPath, rendered, 'utf8');
      await rename(tempPath, cfgPath);
    } finally {
      await rm(tempPath, { force: true }).catch(() => {});
    }
    const reloaded = this.configService.reload();
    if (!reloaded.ok) {
      throw reloaded.error;
    }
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
  }

  async wakeScheduledTask(event: ScheduledTaskWake, canDeliver: () => boolean = () => true): Promise<ScheduledTaskWakeResult> {
    const { scopeId, userId } = event;
    const target = parseScheduledScope(scopeId);
    if (!target || !Number.isSafeInteger(userId) || userId <= 0) return 'unavailable';
    if (target.kind === 'private' && target.userId !== userId) return 'unavailable';
    const canRun = () => {
      const config = this.configService.get();
      if (this.sendLifetime.signal.aborted || config.qq.botId === userId) return false;
      if (target.kind === 'group') {
        if (!config.qq.groupIds.includes(target.groupId)) return false;
      } else {
        if (!config.qq.privateEnabled) return false;
        if (config.bridge.privateHighPrivOnly && !config.qq.highPrivilegeIds.includes(userId)) return false;
      }
      if (this.configService.getEffectiveGroupConfig(scopeId).readOnly
          || !this.scheduledTaskHooks?.enabled(scopeId)
          || (event.expiresAt !== undefined && Date.now() >= event.expiresAt)
          || !canDeliver()) return false;
      const role = target.kind === 'group' ? this.awareness.roster.getMember(scopeId, userId)?.role : undefined;
      const permissions = this.permission.resolvePermissions({ scopeId, userId, qqRole: role });
      return !permissions.isBlocked && permissions.canTrigger && permissions.chatCapabilities.scheduledTasks;
    };
    if (!canRun()) return 'unavailable';
    const role = target.kind === 'group' ? this.awareness.roster.getMember(scopeId, userId)?.role : undefined;
    return this.getOrCreateLoop(scopeId).enqueueScheduledTask(event, { scopeId, userId, qqRole: role }, canRun);
  }

  setSessionLifecycleListener(listener?: (info: LoopTrackedSessionInfo) => void): void {
    this.sessionLifecycleListener = listener;
  }

  getLoopStatus(scopeId: string): LoopStatus {
    const loop = this.loops.get(scopeId);
    if (!loop) {
      return {
        hasPrimarySession: false,
        busy: false,
        turnCount: 0,
        lastUsedAt: null,
        activeTaskCount: 0,
        queueLength: 0,
        contextMessageCount: 0,
      };
    }
    return loop.getStatus();
  }

  getLoopInspection(scopeId: string, contextLimit = 60): LoopInspectionSnapshot {
    const loop = this.loops.get(scopeId);
    if (!loop) {
      return {
        scopeId,
        status: this.getLoopStatus(scopeId),
        activeTasks: [],
        primaryDeliveredSeq: 0,
        contextMessages: [],
      };
    }
    return loop.getInspectionSnapshot(contextLimit);
  }

  listLoopInspections(contextLimit = 40): LoopInspectionSnapshot[] {
    return [...this.loops.values()].map(loop => loop.getInspectionSnapshot(contextLimit));
  }

  async cancelScopeTurn(scopeId: string): Promise<boolean> {
    const loop = this.loops.get(scopeId);
    if (!loop) return false;
    return await loop.cancelActiveTurn();
  }

  async resetScopeSession(scopeId: string): Promise<boolean> {
    const loop = this.loops.get(scopeId);
    if (!loop) return false;
    return await loop.resetPrimarySession();
  }

  getScopeUserRefLabels(scopeId: string): Record<string, string> {
    const labels: Record<string, string> = {};
    const mapper = this.contextStore.getMapper(scopeId);
    for (const [ref, uid] of mapper.listUserRefs()) {
      const label = this.awareness.roster.getDisplayLabel(scopeId, uid, ref);
      if (label) {
        labels[ref] = label;
      }
    }
    const cfg = this.configService.getEffectiveGroupConfig(scopeId);
    labels.bot = cfg.humanlike.enabled ? cfg.humanlike.botName : 'Susuro(Bot)';
    return labels;
  }

  private getOrCreateLoop(scopeId: string): ConversationLoop {
    let loop = this.loops.get(scopeId);
    if (!loop) {
      const cfg = this.configService.get();
      loop = new ConversationLoop(
        scopeId,
        cfg.qq.botId,
        this.acp,
        cfg.bridge,
        (targetScope, text, replyToMessageId) => this.sendReply(targetScope, text, replyToMessageId),
        {
          awareness: this.awareness,
          permission: this.permission,
          sandbox: this.sandbox,
          mapper: this.contextStore.getMapper(scopeId),
          chatMcp: this.chatMcp,
          contextStore: this.contextStore,
          getAudioHooks: () => this.audioHooks,
          getImageHooks: () => this.imageHooks,
          getVideoHooks: () => this.videoHooks,
          imageGeneration: {
            enabled: actor => this.canGenerateImage(scopeId, actor),
            generate: (actor, request, signal) => this.generateImage(actor, request, signal),
          },
          recallMemory: req => (this.memoryRecallProvider ? this.memoryRecallProvider(req) : Promise.resolve(null)),
          getEffectiveConfig: scope => this.configService.getEffectiveGroupConfig(scope),
          getSessionModelOverrides: scope => this.configService.get().groups[scope]?.acp,
          setPendingReaction: (scope, msgId, active) => this.setPendingReaction(scope, msgId, active),
          onSessionTracked: info => this.sessionLifecycleListener?.(info),
          isScheduledTasksEnabled: () => Boolean(this.scheduledTaskHooks?.enabled(scopeId)),
        },
      );
      this.loops.set(scopeId, loop);
      this.evictIdlePrivateLoopsIfNeeded(scopeId);
    }
    return loop;
  }

  private evictIdlePrivateLoopsIfNeeded(activeScopeId: string): void {
    if (this.loops.size <= MAX_LOOPS) return;
    let oldestScope: string | undefined;
    let oldestUsedAt = Number.POSITIVE_INFINITY;
    for (const [scope, candidate] of this.loops.entries()) {
      if (scope === activeScopeId || !scope.startsWith('private:')) continue;
      const status = candidate.getStatus();
      if (status.busy || status.activeTaskCount > 0 || status.queueLength > 0) continue;
      const usedAt = status.lastUsedAt ?? 0;
      if (usedAt < oldestUsedAt) {
        oldestUsedAt = usedAt;
        oldestScope = scope;
      }
    }
    if (oldestScope) {
      const evicted = this.loops.get(oldestScope);
      this.loops.delete(oldestScope);
      void evicted?.stop().catch(() => undefined);
    }
  }

  private handleInbound(rawInbound: QQInbound, uploadedAudio = false): void {
    if (rawInbound.kind === 'recall' && rawInbound.messageId) {
      this.contextStore.forgetDirectVideo(rawInbound.groupId, rawInbound.messageId);
      this.pendingAudioWakes.delete(`${rawInbound.groupId}:${rawInbound.messageId}`);
      this.audioHooks?.forget?.(rawInbound);
      this.imageHooks?.forget(rawInbound);
    }
    const replyText = rawInbound.replyToMsgId
      ? this.awareness.extractReplyChain(rawInbound.groupId, rawInbound.replyToMsgId, 1)[0]?.text
      : undefined;
    const rawMemberProfile = this.awareness.roster.getMember(rawInbound.groupId, rawInbound.userId);
    const rawActor: ActorIdentity = {
      scopeId: rawInbound.groupId,
      userId: rawInbound.userId,
      qqRole: rawInbound.sender?.role ?? rawMemberProfile?.role,
      privateSubType: rawInbound.privateSubType,
      sourceGroupId: rawInbound.sourceGroupId,
    };
    const actorRole = this.permission.resolveRole(rawActor);
    const actorBlocked = this.permission.isBlocked(rawActor);
    const fwVerdict = this.firewall.inspectInbound(rawInbound, Date.now(), {
      replyText,
      actorRole,
      actorBlocked,
    });
    if (!fwVerdict.allowed) {
      process.stderr.write(
        `[susuro:firewall] blocked inbound (${rawInbound.groupId}, user=${rawInbound.userId}, reason=${fwVerdict.reason}, rule=${fwVerdict.rule ?? 'none'})\n`,
      );
      return;
    }

    const inbound = fwVerdict.inbound;
    this.awareness.ingest(inbound);
    if (inbound.kind !== 'message') return;

    const mapper = this.contextStore.getMapper(inbound.groupId);
    const displayName = this.awareness.roster.getDisplayLabel(inbound.groupId, inbound.userId, mapper.toUserRef(inbound.userId));
    const recorded = this.contextStore.recordInbound(inbound, displayName, rawInbound);
    if (!actorBlocked && inbound.messageId && inbound.images?.length) this.imageHooks?.ingest(inbound);
    const loop = this.getOrCreateLoop(inbound.groupId);
    const isReplyToBot = Boolean(
      inbound.replyToMsgId && this.onebot.isOwnMessage(inbound.groupId, inbound.replyToMsgId),
    );
    const intervention = uploadedAudio
      ? { trigger: false, mode: 'none' as const, reason: 'audio_upload', allowSilentSkip: false, wakeWord: undefined }
      : this.awareness.evaluateIntervention(inbound, { isReplyToBot });

    const memberProfile = this.awareness.roster.getMember(inbound.groupId, inbound.userId);
    const actor: ActorIdentity = {
      scopeId: inbound.groupId,
      userId: inbound.userId,
      qqRole: inbound.sender?.role ?? memberProfile?.role,
      displayName,
      privateSubType: inbound.privateSubType,
      sourceGroupId: inbound.sourceGroupId,
    };

    if (this.audioHooks && !actorBlocked && inbound.messageId && inbound.audios?.length) {
      if (!uploadedAudio && !intervention.trigger && !inbound.groupId.startsWith('private:')) {
        const key = `${inbound.groupId}:${inbound.messageId}`;
        this.pendingAudioWakes.set(key, {
          inbound,
          meta: { actor, assetRefs: recorded.assetRefs, riskNote: fwVerdict.riskNote, groupPrompt: fwVerdict.groupPrompt },
        });
        if (this.pendingAudioWakes.size > MAX_PENDING_AUDIO_WAKES) {
          const oldest = this.pendingAudioWakes.keys().next().value;
          if (oldest !== undefined) this.pendingAudioWakes.delete(oldest);
        }
      }
      this.audioHooks.ingest?.(inbound);
    }

    const effectiveGroup = this.configService.getEffectiveGroupConfig(inbound.groupId);
    const hlCfg = effectiveGroup.humanlike;
    const isGroupScope = !inbound.groupId.startsWith('private:');

    if (hlCfg.enabled && this.humanlike && isGroupScope) {
      const textBody = inbound.directText || inbound.text;
      void this.humanlike.recordInboundMessage(inbound.groupId, inbound.userId, textBody, inbound.ts, hlCfg.timezoneOffsetHours)
        .catch(() => {});
    }

    if (!intervention.trigger || intervention.mode === 'none') {
      loop.recordPassiveMessage(inbound, displayName);
      if (
        !uploadedAudio
        && hlCfg.enabled
        && hlCfg.proactivePeekEnabled
        && isGroupScope
        && this.humanlike
        && !this.coalescePending.has(inbound.groupId)
        && !actorBlocked
        && !effectiveGroup.readOnly
      ) {
        const activity = this.awareness.getActivityMetrics(inbound.groupId, inbound.ts);
        const track = this.runTrackedHumanlike(async () => {
          const shouldPeek = await this.humanlike!.evaluateProactivePeek({
            scopeId: inbound.groupId,
            activity,
            cfg: hlCfg,
            now: inbound.ts,
          });
          if (!shouldPeek || this.sendLifetime.signal.aborted) return;
          if (!this.permission.checkTrigger(actor, 'ambient', inbound.ts).allowed) return;
          this.coalesceHumanlikeTurn({
            inbound,
            triggerMode: 'peek_hot_chat',
            cfg: hlCfg,
            meta: {
              allowSilentSkip: true,
              nameMention: false,
              actor,
              riskNote: fwVerdict.riskNote,
              groupPrompt: fwVerdict.groupPrompt,
              assetRefs: recorded.assetRefs,
              alreadyRecorded: true,
            },
          });
        });
        void track;
      }
      return;
    }

    const permCheck = this.permission.checkTrigger(actor, intervention.mode, inbound.ts);
    if (!permCheck.allowed) {
      process.stderr.write(
        `[susuro:perm] blocked trigger (${inbound.groupId}, user=${inbound.userId}, reason=${permCheck.reason})\n`,
      );
      loop.recordPassiveMessage(inbound, displayName);
      return;
    }

    if (intervention.mode === 'follow_up' || intervention.mode === 'ambient') {
      this.awareness.recordProactiveTriggered(inbound.groupId, intervention.mode, inbound.ts);
    }

    const turnMeta: InboundTurnMeta = {
      allowSilentSkip: intervention.allowSilentSkip,
      wakeWord: intervention.wakeWord,
      nameMention: intervention.mode === 'name_mention',
      actor,
      riskNote: fwVerdict.riskNote,
      groupPrompt: fwVerdict.groupPrompt,
      assetRefs: recorded.assetRefs,
    };

    if (intervention.mode === 'explicit') {
      // The main agent handles direct requests with the context already recorded for this group.
      const pending = this.coalescePending.get(inbound.groupId);
      if (pending) {
        clearTimeout(pending.timer);
        this.coalescePending.delete(inbound.groupId);
      }
      loop.enqueueInbound(inbound, turnMeta);
      return;
    }

    if (hlCfg.enabled && isGroupScope && this.humanlike) {
      loop.recordPassiveMessage(inbound, displayName);
      this.coalesceHumanlikeTurn({
        inbound,
        triggerMode: intervention.mode,
        cfg: hlCfg,
        meta: { ...turnMeta, alreadyRecorded: true },
      });
      return;
    }

    loop.enqueueInbound(inbound, turnMeta);
  }

  private runTrackedHumanlike(fn: () => Promise<void>): Promise<void> {
    const p = fn().catch(err => {
      process.stderr.write(`[susuro:humanlike] turn error: ${err instanceof Error ? err.message : String(err)}\n`);
    });
    this.activeHumanlikeTurns.add(p);
    void p.finally(() => {
      this.activeHumanlikeTurns.delete(p);
    });
    return p;
  }

  private coalesceHumanlikeTurn(params: {
    readonly inbound: QQInbound;
    readonly triggerMode: HumanlikeTriggerMode;
    readonly meta: InboundTurnMeta;
    readonly cfg: HumanlikeConfig;
  }): void {
    const scopeId = params.inbound.groupId;
    const baseWindow = params.cfg.coalesceWindowMs;

    if (baseWindow <= 0) {
      void this.runTrackedHumanlike(() => this.executeHumanlikeTurn(params.inbound, params.triggerMode, params.meta, params.cfg));
      return;
    }

    const now = Date.now();
    const existing = this.coalescePending.get(scopeId);
    const firstEnqueuedAt = existing?.firstEnqueuedAt ?? now;
    if (existing) {
      clearTimeout(existing.timer);
    }

    const remainingCap = Math.max(0, params.cfg.coalesceMaxWaitMs - (now - firstEnqueuedAt));
    const delayMs = Math.min(baseWindow, remainingCap);

    const timer = setTimeout(() => {
      this.coalescePending.delete(scopeId);
      if (this.sendLifetime.signal.aborted) return;
      void this.runTrackedHumanlike(() => this.executeHumanlikeTurn(params.inbound, params.triggerMode, params.meta, params.cfg));
    }, delayMs);
    timer.unref?.();

    this.coalescePending.set(scopeId, {
      timer,
      firstEnqueuedAt,
    });
  }

  private async executeHumanlikeTurn(
    inbound: QQInbound,
    triggerMode: HumanlikeTriggerMode,
    meta: InboundTurnMeta,
    cfg: HumanlikeConfig,
  ): Promise<void> {
    const humanlike = this.humanlike;
    if (!humanlike || this.sendLifetime.signal.aborted) return;
    const scopeId = inbound.groupId;
    const mapper = this.contextStore.getMapper(scopeId);
    const activity = this.awareness.getActivityMetrics(scopeId, inbound.ts);
    const hasAttachments = Boolean(
      (inbound.images && inbound.images.length > 0)
      || (inbound.audios && inbound.audios.length > 0)
      || (inbound.files && inbound.files.length > 0)
      || (meta.assetRefs && meta.assetRefs.length > 0),
    );

    const plan = await humanlike.planTurn({
      scopeId,
      inbound,
      triggerMode,
      config: cfg,
      activity,
      mapper,
      now: Date.now(),
      hasAttachments,
      allowSilentSkip: meta.allowSilentSkip,
      nameMention: meta.nameMention,
    });

    if (this.sendLifetime.signal.aborted) return;

    if (plan.effort === 'L0') {
      humanlike.logDecision({ cfg, scopeId, plan, bypass: 'l0_drop' });
      return;
    }

    const isProactive = triggerMode === 'ambient' || triggerMode === 'peek_hot_chat';
    if (isProactive) humanlike.recordProactiveTrigger(scopeId, cfg);
    humanlike.logDecision({ cfg, scopeId, plan, bypass: 'none' });
    this.getOrCreateLoop(scopeId).enqueueInbound(inbound, {
      ...meta,
      alreadyRecorded: true,
      onFirstDelivery: isProactive ? () => humanlike.recordProactiveReply(scopeId, cfg) : undefined,
      humanlikeContext: {
        enabled: true,
        botName: cfg.botName,
        effort: plan.effort,
        styleId: plan.style.id,
        stateFacts: plan.stateFacts,
        fewShotSection: plan.fewShotSection,
        seed: plan.seed,
      },
    });
  }

  private async setPendingReaction(scopeId: string, messageId: string, active: boolean): Promise<void> {
    if (scopeId.startsWith('private:')) return;
    const msgNum = numericId(messageId);
    if (msgNum === undefined) return;
    const key = `${scopeId}:${msgNum}`;

    if (active) {
      if (this.activePendingReactions.has(key) || this.pendingReactionSetOps.has(key)) return;
      const op = (async () => {
        try {
          const receipt = await this.onebot.send(scopeId, {
            action: 'set_msg_emoji_like',
            params: { message_id: msgNum, emoji_id: PENDING_REACTION_EMOJI_ID, set: true },
          });
          if (receipt.outcome === 'confirmed') {
            this.activePendingReactions.add(key);
          }
        } catch (err) {
          process.stderr.write(
            `[susuro:bridge] pending reaction failed (${scopeId}, msg=${msgNum}): ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      })();
      this.pendingReactionSetOps.set(key, op);
      try {
        await op;
      } finally {
        if (this.pendingReactionSetOps.get(key) === op) {
          this.pendingReactionSetOps.delete(key);
        }
      }
      return;
    }

    const inflightSet = this.pendingReactionSetOps.get(key);
    if (inflightSet) {
      await inflightSet;
    }
    if (!this.activePendingReactions.delete(key)) return;
    try {
      await this.onebot.send(scopeId, {
        action: 'set_msg_emoji_like',
        params: { message_id: msgNum, emoji_id: PENDING_REACTION_EMOJI_ID, set: false },
      });
    } catch (err) {
      process.stderr.write(
        `[susuro:bridge] clear pending reaction failed (${scopeId}, msg=${msgNum}): ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  private resolveOneBotTarget(scopeId: string): { isPrivate: true; userId: number } | { isPrivate: false; groupId: number } | undefined {
    if (scopeId.startsWith('private:')) {
      const userId = positiveId(scopeId.slice('private:'.length));
      return userId ? { isPrivate: true, userId } : undefined;
    }
    const groupId = positiveId(scopeId);
    return groupId ? { isPrivate: false, groupId } : undefined;
  }

  private recordBotMessageEverywhere(
    scopeId: string,
    text: string,
    messageId?: string,
    replyToMsgId?: string,
    targetUserId = 0,
  ): void {
    const hlCfg = this.configService.getEffectiveGroupConfig(scopeId).humanlike;
    const botLabel = hlCfg.enabled ? hlCfg.botName : 'Susuro(Bot)';
    this.contextStore.recordBotOutbound(scopeId, text, messageId, replyToMsgId);
    this.awareness.recordBotReply(scopeId, messageId, targetUserId, text);
    this.loops.get(scopeId)?.context.appendAssistant(text, messageId, botLabel);
    if (hlCfg.enabled && this.humanlike) {
      this.humanlike.recordBotSent(scopeId, hlCfg);
    }
  }

  private async sendMessageWithPacing(
    scopeId: string,
    action: QQAction,
    segments: readonly QQSendSegment[],
    canSend?: () => boolean,
  ): Promise<QQActionResult> {
    const text = segments.map(segment => segment.type === 'text' ? String(segment.data.text ?? '') : '').join('');
    const chars = countVisibleChars(text);
    if (chars === 0 || segments.some(segment => segment.type === 'image')) {
      return this.onebot.send(scopeId, action);
    }

    const hlCfg = this.configService.getEffectiveGroupConfig(scopeId).humanlike;

    const { signal } = this.sendLifetime;
    const previous = this.textSendQueues.get(scopeId) ?? Promise.resolve();
    const sending = previous.then(async () => {
      signal.throwIfAborted();
      const lastSentAt = this.lastBotTextSendAt.get(scopeId) ?? 0;
      const isBurstFollowUp = lastSentAt > 0 && (Date.now() - lastSentAt) <= BURST_FOLLOWUP_WINDOW_MS;
      const pauseMs = hlCfg.enabled && this.humanlike
        ? this.humanlike.computeTypingDelayMs(scopeId, chars, hlCfg, undefined, { isBurstFollowUp })
        : isBurstFollowUp
          ? Math.min(1800, 600 + Math.ceil((Math.min(chars, 50) * 1000) / 22))
          : TEXT_SEND_PAUSE_MS + Math.ceil(chars * 1000 / TYPING_CHARS_PER_SECOND);
      await this.waitBeforeTextSend(pauseMs, signal);
      if (canSend && !canSend()) throw new Error('定时提醒已停用、取消或过期');
      const receipt = await this.onebot.send(scopeId, action, signal);
      if (receipt.outcome === 'confirmed') {
        this.lastBotTextSendAt.set(scopeId, Date.now());
      }
      return receipt;
    });
    const tail = sending.then(() => undefined, () => undefined);
    this.textSendQueues.set(scopeId, tail);
    try {
      return await sending;
    } finally {
      if (this.textSendQueues.get(scopeId) === tail) this.textSendQueues.delete(scopeId);
    }
  }

  private async sendRichSegments(params: {
    readonly scopeId: string;
    readonly segments: readonly QQSendSegment[];
    readonly summaryText: string;
    readonly replyToMsgId?: string;
    readonly replyToText?: string;
    readonly targetUserId?: number;
    readonly canSend?: () => boolean;
    readonly strictReminderPayload?: boolean;
  }): Promise<{ readonly sent: boolean; readonly messageId?: string; readonly reason?: string }> {
    const target = this.resolveOneBotTarget(params.scopeId);
    if (!target) return { sent: false, reason: 'invalid_scope' };

    let effectiveSegments = params.segments;
    let effectiveSummaryText = params.summaryText;
    const outboundAction = target.isPrivate ? 'send_private_msg' : 'send_group_msg';
    const hlCfg = this.configService.getEffectiveGroupConfig(params.scopeId).humanlike;
    const isPlainTextOnly = params.segments.length > 0 && params.segments.every(seg => seg.type === 'text');
    if (
      !params.canSend
      && !target.isPrivate
      && hlCfg.enabled
      && hlCfg.postprocessEnabled
      && this.humanlike
      && isPlainTextOnly
    ) {
      const joined = params.segments.map(seg => String(seg.data.text ?? '')).join('');
      const processedParts = this.humanlike.postProcessText({
        scopeId: params.scopeId,
        text: joined,
        cfg: hlCfg,
        allowDestructiveTransforms: false,
      });
      if (processedParts.length > 1) {
        let firstMsgId: string | undefined;
        let lastReason: string | undefined;
        for (let i = 0; i < processedParts.length; i++) {
          const partText = processedParts[i]!;
          const partSegs: QQSendSegment[] = [];
          if (i === 0 && params.replyToMsgId) {
            partSegs.push({ type: 'reply', data: { id: params.replyToMsgId } });
          }
          partSegs.push({ type: 'text', data: { text: partText } });
          const verdict = this.firewall.inspectOutbound({
            scopeId: params.scopeId,
            action: outboundAction,
            text: partText,
            segments: partSegs,
          });
          if (!verdict.allowed) {
            lastReason = `firewall_${verdict.reason}`;
            continue;
          }
          const finalSegs = verdict.segments;
          if (!finalSegs?.some(seg => seg.type !== 'reply')) continue;
          const receipt = await this.sendMessageWithPacing(params.scopeId, {
            action: 'send_group_msg',
            params: { group_id: target.groupId, message: finalSegs },
          }, finalSegs);
          if (receipt.outcome === 'confirmed') {
            if (!firstMsgId) firstMsgId = receipt.messageId;
            this.recordBotMessageEverywhere(
              params.scopeId,
              this.contextStore.getMapper(params.scopeId).sanitizeText(verdict.text),
              receipt.messageId,
              i === 0 ? params.replyToMsgId : undefined,
              params.targetUserId ?? 0,
            );
          } else {
            lastReason = `onebot_${receipt.outcome}`;
          }
        }
        return firstMsgId ? { sent: true, messageId: firstMsgId } : { sent: false, reason: lastReason ?? 'empty_payload' };
      }
      if (processedParts.length === 1) {
        effectiveSegments = [{ type: 'text', data: { text: processedParts[0]! } }];
        effectiveSummaryText = processedParts[0]!;
      }
    }

    const segments: QQSendSegment[] = [];
    if (!target.isPrivate && params.replyToMsgId) {
      segments.push({ type: 'reply', data: { id: params.replyToMsgId } });
    }
    segments.push(...effectiveSegments);
    const outVerdict = this.firewall.inspectOutbound({
      scopeId: params.scopeId,
      action: outboundAction,
      text: effectiveSummaryText,
      segments,
    });
    if (!outVerdict.allowed) {
      return { sent: false, reason: `firewall_${outVerdict.reason}` };
    }
    const finalSegments = outVerdict.segments;
    if (!finalSegments?.some(segment => segment.type !== 'reply')) {
      return { sent: false, reason: 'empty_payload' };
    }
    if (params.canSend && !params.canSend()) {
      return { sent: false, reason: 'scheduled_target_unavailable' };
    }
    if (params.strictReminderPayload && (
      (!target.isPrivate && !finalSegments.some(segment => segment.type === 'at' && String(segment.data.qq) === String(params.targetUserId)))
      || finalSegments.some(segment => segment.type !== 'text'
        && (target.isPrivate || segment.type !== 'at' || String(segment.data.qq) !== String(params.targetUserId)))
      || !finalSegments.some(segment => segment.type === 'text' && String(segment.data.text ?? '').trim())
    )) {
      return { sent: false, reason: 'scheduled_target_unavailable' };
    }

    const receipt = target.isPrivate
      ? await this.sendMessageWithPacing(params.scopeId, {
          action: 'send_private_msg',
          params: { user_id: target.userId, message: finalSegments },
        }, finalSegments, params.canSend)
      : await this.sendMessageWithPacing(params.scopeId, {
          action: 'send_group_msg',
          params: { group_id: target.groupId, message: finalSegments },
        }, finalSegments, params.canSend);

    if (receipt.outcome === 'confirmed') {
      this.recordBotMessageEverywhere(
        params.scopeId,
        this.contextStore.getMapper(params.scopeId).sanitizeText(outVerdict.text),
        receipt.messageId,
        params.replyToMsgId,
        params.targetUserId ?? 0,
      );
      return { sent: true, messageId: receipt.messageId };
    }
    return { sent: false, reason: `onebot_${receipt.outcome}` };
  }

  private async sendVoiceReply(params: {
    readonly scopeId: string;
    readonly text: string;
    readonly targetUserId?: number;
    readonly canSend: () => boolean;
  }): Promise<{ readonly sent: boolean; readonly messageId?: string; readonly reason?: string }> {
    const signal = this.sendLifetime.signal;
    const previous = this.voiceSendQueues.get(params.scopeId) ?? Promise.resolve();
    const sending = previous.then(() => this.deliverVoiceReply(params, signal));
    const tail = sending.then(() => undefined, () => undefined);
    this.voiceSendQueues.set(params.scopeId, tail);
    try {
      return await sending;
    } finally {
      if (this.voiceSendQueues.get(params.scopeId) === tail) this.voiceSendQueues.delete(params.scopeId);
    }
  }

  private async deliverVoiceReply(params: {
    readonly scopeId: string;
    readonly text: string;
    readonly targetUserId?: number;
    readonly canSend: () => boolean;
  }, signal: AbortSignal): Promise<{ readonly sent: boolean; readonly messageId?: string; readonly reason?: string }> {
    const target = this.resolveOneBotTarget(params.scopeId);
    const config = this.configService.get().gatewayModels.tts;
    if (!target || !config || signal.aborted || !params.canSend()) {
      return { sent: false, reason: '语音合成未配置或当前会话不支持语音回复' };
    }
    const request = { scopeId: params.scopeId, action: target.isPrivate ? 'send_private_msg' as const : 'send_group_msg' as const, text: params.text };
    const preview = this.firewall.inspectOutbound({ ...request, dryRun: true });
    if (!preview.allowed) return { sent: false, reason: `firewall_${preview.reason}` };
    const text = preview.text.trim();
    if (!text) return { sent: false, reason: '防火墙处理后的语音文字为空' };
    let audio: Buffer;
    try {
      const response = await fetch(new URL('/v1/audio/speech', config.base_url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: config.model, voice: config.voice, input: text, language: 'Chinese', response_format: 'wav' }),
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
      });
      if (!response.ok || !response.body) return { sent: false, reason: '语音合成服务请求失败' };
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.byteLength;
        if (bytes > 4 * 1024 * 1024) return { sent: false, reason: '合成音频过大' };
        chunks.push(Buffer.from(chunk));
      }
      audio = Buffer.concat(chunks, bytes);
      if (audio.length < 44 || audio.toString('ascii', 0, 4) !== 'RIFF' || audio.toString('ascii', 8, 12) !== 'WAVE') {
        return { sent: false, reason: '语音合成服务返回的音频无效' };
      }
    } catch {
      return { sent: false, reason: '语音合成服务不可用' };
    }
    if (signal.aborted || !params.canSend() || !isSameTtsConfig(config, this.configService.get().gatewayModels.tts)) {
      return { sent: false, reason: '语音配置已更改或服务正在停止' };
    }
    const verdict = this.firewall.inspectOutbound(request);
    if (!verdict.allowed || verdict.text.trim() !== text) {
      return { sent: false, reason: `firewall_${verdict.reason}` };
    }
    const message: QQSendSegment[] = [{ type: 'record', data: { file: `base64://${audio.toString('base64')}` } }];
    const receipt = await this.onebot.send(params.scopeId, target.isPrivate
      ? { action: 'send_private_msg', params: { user_id: target.userId, message } }
      : { action: 'send_group_msg', params: { group_id: target.groupId, message } }, signal);
    if (receipt.outcome !== 'confirmed') return { sent: false, reason: `onebot_${receipt.outcome}` };
    this.recordBotMessageEverywhere(params.scopeId, `[语音] ${text}`, receipt.messageId, undefined, params.targetUserId ?? 0);
    return { sent: true, messageId: receipt.messageId };
  }

  private async sendForwardBundle(params: {
    readonly scopeId: string;
    readonly nodes: readonly ForwardNode[];
    readonly summaryText: string;
    readonly forwardReferenceTexts?: Readonly<Record<string, string>>;
    readonly targetUserId?: number;
  }): Promise<{ readonly sent: boolean; readonly messageId?: string; readonly reason?: string }> {
    const target = this.resolveOneBotTarget(params.scopeId);
    if (!target) return { sent: false, reason: 'invalid_scope' };

    const outboundAction = target.isPrivate ? 'send_private_forward_msg' : 'send_group_forward_msg';
    const outVerdict = this.firewall.inspectOutbound({
      scopeId: params.scopeId,
      action: outboundAction,
      text: params.summaryText,
      forwardNodes: params.nodes,
      forwardReferenceTexts: params.forwardReferenceTexts,
    });
    if (!outVerdict.allowed) {
      return { sent: false, reason: `firewall_${outVerdict.reason}` };
    }

    const safeNodes = outVerdict.forwardNodes;
    if (!safeNodes?.length) return { sent: false, reason: 'empty_payload' };

    const receipt = target.isPrivate
      ? await this.onebot.send(params.scopeId, {
          action: 'send_private_forward_msg',
          params: { user_id: target.userId, messages: safeNodes },
        })
      : await this.onebot.send(params.scopeId, {
          action: 'send_group_forward_msg',
          params: { group_id: target.groupId, messages: safeNodes },
        });

    if (receipt.outcome === 'confirmed') {
      const summary = this.contextStore.getMapper(params.scopeId).sanitizeText(outVerdict.text);
      this.recordBotMessageEverywhere(
        params.scopeId,
        `[合并转发 x${safeNodes.length}] ${summary.slice(0, 120)}`,
        receipt.messageId,
        undefined,
        params.targetUserId ?? 0,
      );
      return { sent: true, messageId: receipt.messageId };
    }
    return { sent: false, reason: `onebot_${receipt.outcome}` };
  }

  private async uploadConversationFile(params: {
    readonly scopeId: string;
    readonly fileDataUri: string;
    readonly fileName: string;
    readonly bytes: number;
    readonly targetUserId?: number;
  }): Promise<{ readonly sent: boolean; readonly fileName?: string; readonly reason?: string }> {
    const target = this.resolveOneBotTarget(params.scopeId);
    if (!target) return { sent: false, reason: 'invalid_scope' };

    const outboundAction = target.isPrivate ? 'upload_private_file' : 'upload_group_file';
    const outVerdict = this.firewall.inspectOutbound({
      scopeId: params.scopeId,
      action: outboundAction,
      text: params.fileName,
    });
    if (!outVerdict.allowed) {
      return { sent: false, reason: `firewall_${outVerdict.reason}` };
    }
    const fileName = outVerdict.text;
    if (!fileName) return { sent: false, reason: 'empty_payload' };

    const receipt = target.isPrivate
      ? await this.onebot.send(params.scopeId, {
          action: 'upload_private_file',
          params: { user_id: target.userId, file: params.fileDataUri, name: fileName },
        })
      : await this.onebot.send(params.scopeId, {
          action: 'upload_group_file',
          params: { group_id: target.groupId, file: params.fileDataUri, name: fileName },
        });

    if (receipt.outcome === 'confirmed') {
      this.recordBotMessageEverywhere(
        params.scopeId,
        `[文件:${fileName}]`,
        receipt.messageId,
        undefined,
        params.targetUserId ?? 0,
      );
      return { sent: true, fileName };
    }
    return { sent: false, reason: `onebot_${receipt.outcome}` };
  }

  private async sendReply(
    scopeId: string,
    text: string,
    replyToMessageId?: string,
  ): Promise<string | undefined> {
    const outboundAction = scopeId.startsWith('private:') ? 'send_private_msg' : 'send_group_msg';
    const hlCfg = this.configService.getEffectiveGroupConfig(scopeId).humanlike;
    let candidateText = text;
    if (hlCfg.enabled && hlCfg.postprocessEnabled && this.humanlike && !scopeId.startsWith('private:')) {
      const parts = this.humanlike.postProcessText({
        scopeId,
        text,
        cfg: hlCfg,
        allowDestructiveTransforms: true,
      });
      if (parts.length === 0) return undefined;
      candidateText = parts.join('\n');
    }

    const outVerdict = this.firewall.inspectOutbound({
      scopeId,
      action: outboundAction,
      text: candidateText,
    });
    if (!outVerdict.allowed) {
      process.stderr.write(
        `[susuro:firewall] blocked outbound (${scopeId}, reason=${outVerdict.reason}, rule=${outVerdict.rule ?? 'none'})\n`,
      );
      return undefined;
    }

    const replyMaxChars = this.configService.get().bridge.replyMaxChars;
    const chunks = (hlCfg.enabled && hlCfg.postprocessEnabled && outVerdict.text.includes('\n') && outVerdict.text.length <= replyMaxChars)
      ? outVerdict.text.split('\n').map(line => line.trim()).filter(Boolean)
      : splitMessageChunks(outVerdict.text, replyMaxChars);
    let firstSentId: string | undefined;

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      const segments: QQSendSegment[] = [];
      if (i === 0 && !scopeId.startsWith('private:') && replyToMessageId) {
        segments.push({ type: 'reply', data: { id: replyToMessageId } });
      }
      segments.push({ type: 'text', data: { text: chunk } });

      try {
        let result;
        if (scopeId.startsWith('private:')) {
          const userId = positiveId(scopeId.slice('private:'.length));
          if (!userId) return firstSentId;
          result = await this.sendMessageWithPacing(scopeId, {
            action: 'send_private_msg',
            params: { user_id: userId, message: segments },
          }, segments);
        } else {
          const groupId = positiveId(scopeId);
          if (!groupId) return firstSentId;
          result = await this.sendMessageWithPacing(scopeId, {
            action: 'send_group_msg',
            params: { group_id: groupId, message: segments },
          }, segments);
        }

        if (i === 0 && result.outcome === 'confirmed') {
          firstSentId = result.messageId;
        }
        if (result.outcome !== 'confirmed') {
          process.stderr.write(
            `[susuro:bridge] outbound ${result.outcome} (${scopeId}, retcode=${result.retcode ?? 'none'})\n`,
          );
          if (result.outcome === 'unknown') break;
        }
      } catch (error) {
        process.stderr.write(
          `[susuro:bridge] failed to send reply (${scopeId}): ${error instanceof Error ? error.message : String(error)}\n`,
        );
        break;
      }
    }

    if (firstSentId) {
      this.contextStore.recordBotOutbound(scopeId, outVerdict.text, firstSentId, replyToMessageId);
      if (hlCfg.enabled && this.humanlike) {
        this.humanlike.recordBotSent(scopeId, hlCfg);
      }
    }
    return firstSentId;
  }
}
