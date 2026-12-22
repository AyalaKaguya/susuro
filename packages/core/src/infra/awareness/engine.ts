import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  asRecord,
  numericId,
  parseMessageContent,
  parseSender,
  positiveId,
  type QQInbound,
  type QQSenderRole,
} from '../../onebot/protocol.js';
import type { EffectiveGroupConfig, SusuroConfig } from '../config/schema.js';
import { toSafeScopeKey } from '../sandbox/workspace.js';
import { GroupRosterCache, type RosterQueryClient } from './roster.js';
import { findWakeWord } from './wake-words.js';
import type {
  ActivityLevel,
  ActivityMetrics,
  AwarenessSnapshot,
  GroupConversationDigest,
  GroupSpeakerStat,
  GroupThreadSummary,
  GroupTimelineEntry,
  GroupTopicTerm,
  InterventionDecision,
  ReplyThreadEntry,
  TimelineEntryKind,
  TimelineReplyPreview,
} from './types.js';

interface AwarenessConfigProvider {
  get(): SusuroConfig;
  getEffectiveGroupConfig(scopeId: string): EffectiveGroupConfig;
}

export interface AwarenessEngineOptions {
  readonly storageDir?: string;
}

interface IndexedMessage {
  readonly messageId: string;
  readonly userId: number;
  readonly text: string;
  readonly ts: number;
  readonly replyToMsgId?: string;
}

interface StoredTimelineRecord {
  readonly id: string;
  readonly messageId?: string;
  readonly kind: TimelineEntryKind;
  readonly userId: number;
  readonly senderLabelHint?: string;
  readonly qqRoleHint?: QQSenderRole;
  readonly isBot: boolean;
  readonly text: string;
  readonly ts: number;
  readonly replyToMsgId?: string;
  readonly mentionedUserIds: readonly number[];
  readonly isAtBot: boolean;
  readonly imageCount: number;
  readonly hasForward: boolean;
  recalled?: boolean;
}

interface GroupSituationState {
  readonly messageEvents: Array<{ ts: number; userId: number }>;
  readonly recallTimestamps: number[];
  readonly pokeTimestamps: number[];
  readonly messageIndex: Map<string, IndexedMessage>;
  readonly timeline: StoredTimelineRecord[];
  lastBotReply?: { ts: number; messageId?: string; targetUserId: number };
  lastFollowUpTs: number;
  readonly ambientTimestamps: number[];
  hydratedFromDisk: boolean;
  hydratedFromGateway: boolean;
}

const MAX_INDEXED_MESSAGES = 500;
const MAX_TIMELINE_ENTRIES = 200;
const MAX_MESSAGE_EVENTS = 5000;
const PERSIST_DEBOUNCE_MS = 1500;
const QUESTION_SIGNAL_RE = /[?？]|(?:怎么|为什么|为何|如何|请问|谁知道|能不能|可以吗|是不是|帮我|报错|问题)/u;
const STOPWORDS = new Set([
  '怎么', '什么', '为什么', '为何', '如何', '请问', '谁知道', '能不能', '可以', '是不是',
  '这个', '那个', '这些', '那些', '这里', '那里', '这样', '那样', '一下', '一些', '一点',
  '已经', '如果', '现在', '今天', '明天', '昨天', '刚刚', '就是', '然后', '因为', '所以',
  '还是', '或者', '没有', '需要', '应该', '确实', '感觉', '可能', '有点', '自己', '大家',
  '我们', '你们', '他们', '咱们', '其实', '不过', '虽然', '但是', '而且', '以及', '关于',
  '看看', '试试', '知道', '觉得', '哈哈', '哈哈哈', '嗯嗯', '好的', '收到', '谢谢', '感谢',
  '图片', '表情', '引用', '合并转发', '商城表情', '戳了机器人', '撤回',
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'has', 'had', 'what',
  'when', 'where', 'which', 'your', 'you', 'are', 'was', 'were', 'not', 'but', 'can',
  'will', 'just', 'like', 'into', 'out', 'about', 'then', 'than', 'true', 'false', 'null',
  'undefined', 'http', 'https', 'com', 'cn', 'org', 'net',
]);
const CJK_PARTICLE_SPLIT_RE = /[的了着过是在有和与或但而就都也很还让被把对从到给向吗呢吧啊呀]/u;

function cleanPreview(text: string, maxLen = 72): string {
  const oneLine = text.replace(/\s+/gu, ' ').trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 1)}…`;
}

function tokenizeTopicTerms(text: string): Set<string> {
  const terms = new Set<string>();
  const cleaned = text
    .replace(/\[(?:图片|引用|合并转发|商城表情|表情:[^\]]+|文件:[^\]]+|戳了机器人)\]/gu, ' ')
    .replace(/@\d+/gu, ' ')
    .replace(/https?:\/\/\S+/gu, ' ');

  for (const match of cleaned.matchAll(/[a-zA-Z][a-zA-Z0-9_.-]{1,31}/gu)) {
    const token = match[0].toLowerCase().replace(/^[._-]+|[._-]+$/gu, '');
    if (token.length >= 2 && !STOPWORDS.has(token)) {
      terms.add(token);
    }
  }

  for (const runMatch of cleaned.matchAll(/[\u4e00-\u9fff]{2,}/gu)) {
    const clauses = runMatch[0].split(CJK_PARTICLE_SPLIT_RE).filter(c => c.length >= 2);
    for (const clause of clauses) {
      if (clause.length <= 5) {
        if (!STOPWORDS.has(clause)) terms.add(clause);
        continue;
      }
      for (let i = 0; i <= clause.length - 2; i++) {
        const bi = clause.slice(i, i + 2);
        if (!STOPWORDS.has(bi)) terms.add(bi);
      }
    }
  }

  return terms;
}

/**
 * Group situational awareness engine: maintains multi-window activity metrics,
 * reply-chain threads, group roster profiles, live conversation timelines,
 * and controlled proactive intervention.
 */
export class AwarenessEngine {
  readonly roster: GroupRosterCache;
  private readonly states = new Map<string, GroupSituationState>();
  private readonly storageDir?: string;
  private readonly persistTimers = new Map<string, NodeJS.Timeout>();
  private readonly inflightPersist = new Map<string, Promise<void>>();
  private readonly dirtyScopes = new Set<string>();
  private readonly inflightDiskHydrate = new Map<string, Promise<void>>();
  private readonly inflightHydrate = new Map<string, Promise<void>>();
  private timelineSeq = 0;

  constructor(
    private readonly configProvider: AwarenessConfigProvider,
    private readonly queryClient?: RosterQueryClient,
    options?: AwarenessEngineOptions,
  ) {
    this.storageDir = options?.storageDir;
    this.roster = new GroupRosterCache(
      queryClient,
      () => this.configProvider.get().awareness.rosterTtlMs,
    );
  }

  private getState(scopeId: string): GroupSituationState {
    let state = this.states.get(scopeId);
    if (!state) {
      state = {
        messageEvents: [],
        recallTimestamps: [],
        pokeTimestamps: [],
        messageIndex: new Map(),
        timeline: [],
        lastFollowUpTs: 0,
        ambientTimestamps: [],
        hydratedFromDisk: false,
        hydratedFromGateway: false,
      };
      this.states.set(scopeId, state);
    }
    return state;
  }

  private indexMessage(state: GroupSituationState, item: IndexedMessage): void {
    state.messageIndex.delete(item.messageId);
    state.messageIndex.set(item.messageId, item);
    if (state.messageIndex.size > MAX_INDEXED_MESSAGES) {
      const oldest = state.messageIndex.keys().next().value;
      if (oldest !== undefined) state.messageIndex.delete(oldest);
    }
  }

  private appendTimelineRecord(state: GroupSituationState, record: StoredTimelineRecord): void {
    if (record.messageId && (record.kind === 'message' || record.kind === 'bot_reply')) {
      const existingIdx = state.timeline.findIndex(
        item => item.messageId === record.messageId && item.kind === record.kind,
      );
      if (existingIdx >= 0) {
        const existing = state.timeline[existingIdx]!;
        state.timeline[existingIdx] = {
          ...record,
          recalled: existing.recalled || record.recalled,
        };
        return;
      }
    }

    state.timeline.push(record);
    if (state.timeline.length > 1 && state.timeline[state.timeline.length - 2]!.ts > record.ts) {
      state.timeline.sort((a, b) => a.ts - b.ts);
    }
    while (state.timeline.length > MAX_TIMELINE_ENTRIES) {
      state.timeline.shift();
    }
  }

  private timelineFilePath(scopeId: string): string | null {
    if (!this.storageDir) return null;
    return path.join(this.storageDir, `${toSafeScopeKey(scopeId)}.json`);
  }

  private schedulePersist(scopeId: string): void {
    if (!this.storageDir) return;
    this.dirtyScopes.add(scopeId);
    if (this.persistTimers.has(scopeId)) return;
    const timer = setTimeout(() => {
      this.persistTimers.delete(scopeId);
      void this.persistState(scopeId).catch(() => {
        process.stderr.write('[susuro:awareness] could not persist message timeline\n');
      });
    }, PERSIST_DEBOUNCE_MS);
    timer.unref?.();
    this.persistTimers.set(scopeId, timer);
  }

  async flush(): Promise<void> {
    for (;;) {
      for (const timer of this.persistTimers.values()) clearTimeout(timer);
      this.persistTimers.clear();
      const scopes = new Set([...this.dirtyScopes, ...this.inflightPersist.keys()]);
      if (scopes.size === 0) return;
      const results = await Promise.allSettled([...scopes].map(scopeId => this.persistState(scopeId)));
      if (results.some(result => result.status === 'rejected')) {
        throw new Error('Could not persist all message timelines');
      }
    }
  }

  private async persistState(scopeId: string): Promise<void> {
    const existing = this.inflightPersist.get(scopeId);
    if (existing) return existing;
    if (!this.dirtyScopes.has(scopeId)) return;

    const filePath = this.timelineFilePath(scopeId);
    const state = this.states.get(scopeId);
    if (!filePath || !state) return;

    const task = (async () => {
      await this.hydrateDiskHistory(scopeId, state);
      await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
      while (this.dirtyScopes.delete(scopeId)) {
        const temporary = `${filePath}.${randomUUID()}.tmp`;
        try {
          await writeFile(temporary, JSON.stringify({ timeline: state.timeline }), {
            encoding: 'utf8',
            mode: 0o600,
            flag: 'wx',
            flush: true,
          });
          await rename(temporary, filePath);
        } catch (error) {
          this.dirtyScopes.add(scopeId);
          throw error;
        } finally {
          await rm(temporary, { force: true }).catch(() => {});
        }
      }
    })().finally(() => {
      if (this.inflightPersist.get(scopeId) === task) {
        this.inflightPersist.delete(scopeId);
      }
    });

    this.inflightPersist.set(scopeId, task);
    await task;
  }

  isDiskHydrated(scopeId: string): boolean {
    return Boolean(this.states.get(scopeId)?.hydratedFromDisk);
  }

  async ensureDiskHydrated(scopeId: string): Promise<void> {
    const state = this.getState(scopeId);
    await this.hydrateDiskHistory(scopeId, state).catch(() => {});
  }

  async hydrateGroupHistory(scopeId: string, count = 40): Promise<void> {
    const pending = this.inflightHydrate.get(scopeId);
    if (pending) {
      await pending;
      return;
    }

    const task = this.runHydration(scopeId, count).finally(() => {
      this.inflightHydrate.delete(scopeId);
    });
    this.inflightHydrate.set(scopeId, task);
    await task;
  }

  private hydrateDiskHistory(scopeId: string, state: GroupSituationState): Promise<void> {
    if (state.hydratedFromDisk) return Promise.resolve();
    const pending = this.inflightDiskHydrate.get(scopeId);
    if (pending) return pending;
    const task = this.readDiskHistory(scopeId, state)
      .then(() => { state.hydratedFromDisk = true; })
      .finally(() => { this.inflightDiskHydrate.delete(scopeId); });
    this.inflightDiskHydrate.set(scopeId, task);
    return task;
  }

  private async readDiskHistory(scopeId: string, state: GroupSituationState): Promise<void> {
    const filePath = this.timelineFilePath(scopeId);
    if (!filePath) return;

    let raw: string;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }

    let timeline: unknown;
    try {
      timeline = asRecord(JSON.parse(raw))?.timeline;
    } catch {
      return;
    }
    if (!Array.isArray(timeline)) return;

    // Messages can arrive while the snapshot is being read. Replay them last so
    // their current text, metadata, and recall state take priority.
    const liveTimeline = state.timeline.splice(0);
    const liveIndex = [...state.messageIndex.values()];
    state.messageIndex.clear();
    const recalledIds = new Set(liveTimeline.filter(item => item.kind === 'recall').map(item => item.messageId));
    const botId = this.configProvider.get().qq.botId;
    for (const item of timeline) {
      const rec = asRecord(item);
      const uid = positiveId(rec?.userId);
      const text = rec?.text;
      const ts = rec?.ts;
      const kind = rec?.kind;
      if (!rec || !uid || typeof text !== 'string' || typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0 ||
        (kind !== 'message' && kind !== 'bot_reply' && kind !== 'recall' && kind !== 'poke')) continue;

      const messageId = typeof rec.messageId === 'string' ? rec.messageId : undefined;
      const entry: StoredTimelineRecord = {
        id: typeof rec.id === 'string' ? rec.id : `disk-${++this.timelineSeq}`,
        messageId,
        kind,
        userId: uid,
        senderLabelHint: typeof rec.senderLabelHint === 'string' ? rec.senderLabelHint : undefined,
        qqRoleHint: rec.qqRoleHint === 'owner' || rec.qqRoleHint === 'admin' || rec.qqRoleHint === 'member'
          ? rec.qqRoleHint : undefined,
        isBot: Boolean(rec.isBot) || uid === botId,
        text,
        ts,
        replyToMsgId: typeof rec.replyToMsgId === 'string' ? rec.replyToMsgId : undefined,
        mentionedUserIds: Array.isArray(rec.mentionedUserIds)
          ? rec.mentionedUserIds.map(v => positiveId(v)).filter((v): v is number => v !== undefined)
          : [],
        isAtBot: Boolean(rec.isAtBot),
        imageCount: typeof rec.imageCount === 'number' ? rec.imageCount : 0,
        hasForward: Boolean(rec.hasForward),
        recalled: Boolean(rec.recalled) || (messageId !== undefined && recalledIds.has(messageId)),
      };
      this.appendTimelineRecord(state, entry);
      if (messageId && (kind === 'message' || kind === 'bot_reply')) {
        this.indexMessage(state, { messageId, userId: uid, text, ts, replyToMsgId: entry.replyToMsgId });
      }
    }
    for (const item of liveTimeline) this.appendTimelineRecord(state, item);
    state.timeline.sort((a, b) => a.ts - b.ts);
    for (const entry of liveIndex) this.indexMessage(state, entry);
  }

  private ingestGatewayHistoryList(
    scopeId: string,
    state: GroupSituationState,
    list: readonly unknown[],
    botId: number,
  ): boolean {
    let added = false;
    const isPrivate = scopeId.startsWith('private:');
    for (const entryRaw of list) {
      const msgRec = asRecord(entryRaw);
      const uid = positiveId(msgRec?.user_id);
      const msgId = numericId(msgRec?.message_id);
      if (!uid || msgId === undefined || msgId === 0) continue;
      const timeSec = numericId(msgRec?.time);
      const ts =
        timeSec !== undefined && timeSec > 0 && timeSec <= Number.MAX_SAFE_INTEGER / 1000
          ? timeSec * 1000
          : Date.now();
      const parsedContent = parseMessageContent(msgRec?.message ?? msgRec?.raw_message, botId);
      const text = parsedContent.text;
      if (!text) continue;
      const senderInfo = parseSender(msgRec?.sender);
      const isBot = uid === botId;
      if (!isBot) {
        this.roster.observeSender(scopeId, uid, senderInfo, ts);
      }
      const messageId = String(msgId);
      const kind: TimelineEntryKind = isBot ? 'bot_reply' : 'message';
      const existingIndex = state.timeline.findIndex(item => item.messageId === messageId && item.kind === kind);
      if (existingIndex >= 0) {
        const existing = state.timeline[existingIndex]!;
        if (!existing.recalled) {
          // Older timeline records can have lost media markers while retaining their text.
          const markers = ['[图片]', '[商城表情]', '[语音]', '[视频]', '[合并转发]']
            .filter(marker => text.includes(marker) && !existing.text.includes(marker));
          if (parsedContent.audios.length && !text.includes('[语音]')
            && !/\[(?:语音|音频|文件:)/u.test(existing.text)) markers.push('[音频]');
          if ((!existing.text.trim() || existing.text === '[链接卡片]') && parsedContent.socialLinks.some(link => link.source !== 'text')) {
            markers.push(text);
          }
          const imageCount = Math.max(existing.imageCount, parsedContent.imageCount);
          if (markers.length || imageCount !== existing.imageCount || (parsedContent.hasForward && !existing.hasForward)) {
            const updatedText = [existing.text, ...markers].filter(Boolean).join(' ');
            state.timeline[existingIndex] = { ...existing, text: updatedText, imageCount, hasForward: existing.hasForward || parsedContent.hasForward };
            this.indexMessage(state, {
              messageId, userId: existing.userId, text: updatedText, ts: existing.ts,
              replyToMsgId: existing.replyToMsgId,
            });
            added = true;
          }
        }
        continue;
      }
      this.appendTimelineRecord(state, {
        id: `hist-${messageId}`,
        messageId,
        kind,
        userId: uid,
        senderLabelHint: isBot ? 'Susuro(Bot)' : (senderInfo?.card || senderInfo?.nickname),
        qqRoleHint: isPrivate ? undefined : senderInfo?.role,
        isBot,
        text,
        ts,
        replyToMsgId: parsedContent.replyToMsgId,
        mentionedUserIds: parsedContent.mentionedUserIds,
        isAtBot: parsedContent.isAtBot,
        imageCount: parsedContent.imageCount,
        hasForward: parsedContent.hasForward,
      });
      this.indexMessage(state, {
        messageId,
        userId: uid,
        text,
        ts,
        replyToMsgId: parsedContent.replyToMsgId,
      });
      added = true;
    }
    return added;
  }

  private async runHydration(scopeId: string, count: number): Promise<void> {
    const state = this.getState(scopeId);
    await this.hydrateDiskHistory(scopeId, state).catch(() => {});
    const botId = this.configProvider.get().qq.botId;

    if (!state.hydratedFromGateway && this.queryClient) {
      if (/^\d+$/.test(scopeId)) {
        const numericGroup = positiveId(scopeId);
        if (!numericGroup) return;
        try {
          const raw = await this.queryClient.query<unknown>('get_group_msg_history', {
            group_id: numericGroup,
            count,
          });
          const rec = asRecord(raw);
          const list = Array.isArray(raw)
            ? raw
            : Array.isArray(rec?.messages)
              ? rec.messages
              : undefined;
          if (list) {
            state.hydratedFromGateway = true;
            if (this.ingestGatewayHistoryList(scopeId, state, list, botId)) {
              this.schedulePersist(scopeId);
            }
          }
        } catch {
          // Optional OneBot extension; ignore unsupported/offline errors
        }
        return;
      }

      const priv = /^private:([1-9]\d*)$/u.exec(scopeId);
      if (priv) {
        const numericUser = positiveId(priv[1]);
        if (!numericUser) return;
        try {
          const raw = await this.queryClient.query<unknown>('get_friend_msg_history', {
            user_id: numericUser,
            count,
          });
          const rec = asRecord(raw);
          const list = Array.isArray(raw)
            ? raw
            : Array.isArray(rec?.messages)
              ? rec.messages
              : undefined;
          if (list) {
            state.hydratedFromGateway = true;
            if (this.ingestGatewayHistoryList(scopeId, state, list, botId)) {
              this.schedulePersist(scopeId);
            }
          }
        } catch {
          // Optional OneBot extension; ignore unsupported/offline errors
        }
      }
    }
  }

  ingest(inbound: QQInbound): void {
    this.roster.observeInbound(inbound);
    const state = this.getState(inbound.groupId);
    const botId = this.configProvider.get().qq.botId;
    const now = inbound.ts;

    if (inbound.kind === 'message') {
      state.messageEvents.push({ ts: now, userId: inbound.userId });
      if (inbound.messageId) {
        this.indexMessage(state, {
          messageId: inbound.messageId,
          userId: inbound.userId,
          text: inbound.text,
          ts: now,
          replyToMsgId: inbound.replyToMsgId,
        });
      }
      this.appendTimelineRecord(state, {
        id: inbound.messageId ?? `in-${now}-${++this.timelineSeq}`,
        messageId: inbound.messageId,
        kind: 'message',
        userId: inbound.userId,
        senderLabelHint: inbound.sender?.card || inbound.sender?.nickname,
        qqRoleHint: inbound.sender?.role,
        isBot: inbound.userId === botId,
        text: inbound.text,
        ts: now,
        replyToMsgId: inbound.replyToMsgId,
        mentionedUserIds: [...inbound.mentionedUserIds],
        isAtBot: inbound.isAtBot,
        imageCount: inbound.imageCount,
        hasForward: inbound.hasForward,
      });
    } else if (inbound.kind === 'recall') {
      state.recallTimestamps.push(now);
      if (inbound.messageId) {
        for (const item of state.timeline) {
          if (item.messageId === inbound.messageId) {
            item.recalled = true;
          }
        }
      }
      this.appendTimelineRecord(state, {
        id: `recall-${inbound.messageId ?? now}-${++this.timelineSeq}`,
        messageId: inbound.messageId,
        kind: 'recall',
        userId: inbound.userId,
        senderLabelHint: inbound.sender?.card || inbound.sender?.nickname,
        qqRoleHint: inbound.sender?.role,
        isBot: inbound.userId === botId,
        text: '[撤回了一条消息]',
        ts: now,
        mentionedUserIds: [],
        isAtBot: false,
        imageCount: 0,
        hasForward: false,
      });
    } else if (inbound.kind === 'poke') {
      state.pokeTimestamps.push(now);
      this.appendTimelineRecord(state, {
        id: `poke-${now}-${++this.timelineSeq}`,
        kind: 'poke',
        userId: inbound.userId,
        senderLabelHint: inbound.sender?.card || inbound.sender?.nickname,
        qqRoleHint: inbound.sender?.role,
        isBot: inbound.userId === botId,
        text: '[戳了机器人]',
        ts: now,
        mentionedUserIds: [],
        isAtBot: false,
        imageCount: 0,
        hasForward: false,
      });
    }

    this.pruneWindows(inbound.groupId, state, now);
    this.schedulePersist(inbound.groupId);
  }

  recordBotReply(scopeId: string, messageId: string | undefined, targetUserId: number, text?: string, now = Date.now()): void {
    const state = this.getState(scopeId);
    state.lastBotReply = { ts: now, messageId, targetUserId };
    const clean = text?.trim();
    if (!clean) return;

    const botId = this.configProvider.get().qq.botId;
    if (messageId) {
      this.indexMessage(state, {
        messageId,
        userId: botId,
        text: clean,
        ts: now,
      });
    }
    this.appendTimelineRecord(state, {
      id: messageId ? `bot-${messageId}` : `bot-${now}-${++this.timelineSeq}`,
      messageId,
      kind: 'bot_reply',
      userId: botId,
      senderLabelHint: 'Susuro(Bot)',
      isBot: true,
      text: clean,
      ts: now,
      mentionedUserIds: targetUserId > 0 ? [targetUserId] : [],
      isAtBot: false,
      imageCount: 0,
      hasForward: false,
    });
    this.schedulePersist(scopeId);
  }

  private resolveMemberName(
    scopeId: string,
    userId: number,
    fallbackName?: string,
    isBot = false,
  ): string {
    const botId = this.configProvider.get().qq.botId;
    if (isBot || userId === botId) return 'Susuro(Bot)';
    const profile = this.roster.getMember(scopeId, userId);
    return profile?.card || profile?.nickname || fallbackName || `QQ:${userId}`;
  }

  private resolveReplyPreview(
    scopeId: string,
    state: GroupSituationState,
    replyToMsgId: string | undefined,
  ): TimelineReplyPreview | undefined {
    if (!replyToMsgId) return undefined;
    const indexed = state.messageIndex.get(replyToMsgId);
    if (indexed) {
      return {
        messageId: indexed.messageId,
        userId: indexed.userId,
        displayName: this.resolveMemberName(scopeId, indexed.userId),
        text: cleanPreview(indexed.text, 64),
      };
    }
    for (let i = state.timeline.length - 1; i >= 0; i--) {
      const item = state.timeline[i]!;
      if (item.messageId === replyToMsgId && (item.kind === 'message' || item.kind === 'bot_reply')) {
        return {
          messageId: replyToMsgId,
          userId: item.userId,
          displayName: this.resolveMemberName(scopeId, item.userId, item.senderLabelHint, item.isBot),
          text: cleanPreview(item.text, 64),
        };
      }
    }
    return undefined;
  }

  knownPrivateScopes(): string[] {
    return [...this.states.keys()].filter(scope => /^private:[1-9]\d*$/u.test(scope));
  }

  getTimelineCount(scopeId: string): number {
    return this.states.get(scopeId)?.timeline.length ?? 0;
  }

  isMessageRecalled(scopeId: string, messageId: string): boolean {
    const state = this.states.get(scopeId);
    return state?.timeline.some(item => item.messageId === messageId && (item.recalled || item.kind === 'recall')) ?? false;
  }

  getTimeline(scopeId: string, limit = 80): GroupTimelineEntry[] {
    const state = this.states.get(scopeId);
    if (!state || state.timeline.length === 0) return [];
    const safeLimit = Math.max(1, Math.min(MAX_TIMELINE_ENTRIES, limit));
    const slice = state.timeline.slice(-safeLimit);

    return slice.map(item => ({
      id: item.id,
      messageId: item.messageId,
      kind: item.kind,
      userId: item.userId,
      displayName: this.resolveMemberName(scopeId, item.userId, item.senderLabelHint, item.isBot),
      qqRole: this.roster.getMember(scopeId, item.userId)?.role ?? item.qqRoleHint,
      isBot: item.isBot,
      text: item.text,
      ts: item.ts,
      replyToMsgId: item.replyToMsgId,
      replyPreview: this.resolveReplyPreview(scopeId, state, item.replyToMsgId),
      mentionedUserIds: [...item.mentionedUserIds],
      mentionedLabels: item.mentionedUserIds.map(uid => this.resolveMemberName(scopeId, uid)),
      isAtBot: item.isAtBot,
      imageCount: item.imageCount,
      hasForward: item.hasForward,
      recalled: item.recalled,
    }));
  }

  getSpeakerStats(scopeId: string): GroupSpeakerStat[] {
    const state = this.states.get(scopeId);
    if (!state || state.timeline.length === 0) return [];

    const byUser = new Map<
      number,
      {
        userId: number;
        fallbackName?: string;
        qqRoleHint?: QQSenderRole;
        isBot: boolean;
        messageCount: number;
        lastActiveAt: number;
        lastMessagePreview: string;
      }
    >();

    for (const item of state.timeline) {
      if (item.kind !== 'message' && item.kind !== 'bot_reply') continue;
      const existing = byUser.get(item.userId);
      if (!existing) {
        byUser.set(item.userId, {
          userId: item.userId,
          fallbackName: item.senderLabelHint,
          qqRoleHint: item.qqRoleHint,
          isBot: item.isBot,
          messageCount: 1,
          lastActiveAt: item.ts,
          lastMessagePreview: cleanPreview(item.text, 56),
        });
      } else {
        existing.messageCount += 1;
        if (item.ts >= existing.lastActiveAt) {
          existing.lastActiveAt = item.ts;
          existing.lastMessagePreview = cleanPreview(item.text, 56);
        }
        if (item.senderLabelHint && !existing.fallbackName) {
          existing.fallbackName = item.senderLabelHint;
        }
      }
    }

    return [...byUser.values()]
      .map(s => ({
        userId: s.userId,
        displayName: this.resolveMemberName(scopeId, s.userId, s.fallbackName, s.isBot),
        qqRole: this.roster.getMember(scopeId, s.userId)?.role ?? s.qqRoleHint,
        isBot: s.isBot,
        messageCount: s.messageCount,
        lastActiveAt: s.lastActiveAt,
        lastMessagePreview: s.lastMessagePreview,
      }))
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  extractTopics(scopeId: string, maxTopics = 6): GroupTopicTerm[] {
    const state = this.states.get(scopeId);
    if (!state || state.timeline.length === 0) return [];

    const pool = state.timeline
      .filter(item => (item.kind === 'message' || item.kind === 'bot_reply') && !item.recalled)
      .slice(-60);
    if (pool.length === 0) return [];

    const counts = new Map<string, { count: number; latestTs: number }>();
    for (const item of pool) {
      const uniqueTerms = tokenizeTopicTerms(item.text);
      for (const term of uniqueTerms) {
        const cur = counts.get(term);
        if (!cur) {
          counts.set(term, { count: 1, latestTs: item.ts });
        } else {
          cur.count += 1;
          if (item.ts > cur.latestTs) cur.latestTs = item.ts;
        }
      }
    }

    const sorted = [...counts.entries()]
      .map(([term, meta]) => ({ term, count: meta.count, latestTs: meta.latestTs }))
      .sort((a, b) => b.count - a.count || b.latestTs - a.latestTs || a.term.localeCompare(b.term));

    const repeated = sorted.filter(item => item.count >= 2);
    const chosen = repeated.length >= 2 ? repeated : sorted;
    return chosen.slice(0, maxTopics).map(({ term, count }) => ({ term, count }));
  }

  extractThreads(scopeId: string, limit = 8): GroupThreadSummary[] {
    const state = this.states.get(scopeId);
    if (!state || state.timeline.length === 0) return [];

    const findParentId = (msgId: string): string | undefined => {
      const idx = state.messageIndex.get(msgId);
      if (idx) return idx.replyToMsgId;
      for (let i = state.timeline.length - 1; i >= 0; i--) {
        if (state.timeline[i]!.messageId === msgId) return state.timeline[i]!.replyToMsgId;
      }
      return undefined;
    };

    const resolveRoot = (startId: string): string => {
      let cur = startId;
      const seen = new Set<string>([cur]);
      for (let i = 0; i < 8; i++) {
        const next = findParentId(cur);
        if (!next || seen.has(next)) break;
        seen.add(next);
        cur = next;
      }
      return cur;
    };

    const threads = new Map<
      string,
      {
        rootMessageId: string;
        rootUserId: number;
        rootSpeaker: string;
        rootText: string;
        replyCount: number;
        participants: Set<string>;
        lastTs: number;
      }
    >();

    for (const item of state.timeline) {
      if (!item.replyToMsgId || (item.kind !== 'message' && item.kind !== 'bot_reply')) continue;
      const rootId = resolveRoot(item.replyToMsgId);
      const speaker = this.resolveMemberName(scopeId, item.userId, item.senderLabelHint, item.isBot);
      let group = threads.get(rootId);
      if (!group) {
        const rootIdx = state.messageIndex.get(rootId);
        const rootRecord = rootIdx
          ? undefined
          : state.timeline.find(t => t.messageId === rootId && (t.kind === 'message' || t.kind === 'bot_reply'));
        const rootUserId = rootIdx?.userId ?? rootRecord?.userId ?? 0;
        const rootSpeaker = rootUserId > 0
          ? this.resolveMemberName(scopeId, rootUserId, rootRecord?.senderLabelHint, rootRecord?.isBot)
          : '原消息';
        const rootText = cleanPreview(rootIdx?.text ?? rootRecord?.text ?? '(历史消息)', 64);
        group = {
          rootMessageId: rootId,
          rootUserId,
          rootSpeaker,
          rootText,
          replyCount: 0,
          participants: new Set(rootUserId > 0 ? [rootSpeaker] : []),
          lastTs: rootIdx?.ts ?? rootRecord?.ts ?? item.ts,
        };
        threads.set(rootId, group);
      }
      group.replyCount += 1;
      group.participants.add(speaker);
      if (item.ts > group.lastTs) group.lastTs = item.ts;
    }

    return [...threads.values()]
      .sort((a, b) => b.lastTs - a.lastTs)
      .slice(0, limit)
      .map(t => ({
        rootMessageId: t.rootMessageId,
        rootUserId: t.rootUserId,
        rootSpeaker: t.rootSpeaker,
        rootText: t.rootText,
        replyCount: t.replyCount,
        participants: [...t.participants],
        lastTs: t.lastTs,
      }));
  }

  buildConversationDigest(scopeId: string): GroupConversationDigest {
    const state = this.states.get(scopeId);
    const topics = this.extractTopics(scopeId, 5);
    if (!state || state.timeline.length === 0) {
      return {
        headline: '',
        topics,
        recentQuestionCount: 0,
        botReplyCount: 0,
        imageCount: 0,
        lastMessageAt: null,
      };
    }

    const recent = state.timeline.slice(-60);
    let recentQuestionCount = 0;
    let botReplyCount = 0;
    let imageCount = 0;
    let latestMsg: StoredTimelineRecord | undefined;

    for (const item of recent) {
      if (item.kind === 'message') {
        latestMsg = item;
        if (QUESTION_SIGNAL_RE.test(item.text)) recentQuestionCount += 1;
        imageCount += item.imageCount;
      } else if (item.kind === 'bot_reply') {
        latestMsg = item;
        botReplyCount += 1;
      }
    }

    const headline = topics.length > 0
      ? topics.slice(0, 3).map(t => t.term).join(' · ')
      : latestMsg
        ? `${this.resolveMemberName(scopeId, latestMsg.userId, latestMsg.senderLabelHint, latestMsg.isBot)}: ${cleanPreview(latestMsg.text, 40)}`
        : '';

    return {
      headline,
      topics,
      recentQuestionCount,
      botReplyCount,
      imageCount,
      lastMessageAt: state.timeline.at(-1)?.ts ?? null,
    };
  }

  recordProactiveTriggered(scopeId: string, mode: 'follow_up' | 'ambient', now = Date.now()): void {
    const state = this.getState(scopeId);
    if (mode === 'follow_up') {
      state.lastFollowUpTs = now;
    } else {
      state.ambientTimestamps.push(now);
      const cutoff = now - 600_000;
      while (state.ambientTimestamps.length > 0 && state.ambientTimestamps[0]! <= cutoff) {
        state.ambientTimestamps.shift();
      }
    }
  }

  async refreshRosterIfNeeded(scopeId: string, now = Date.now()): Promise<void> {
    await this.roster.ensureFresh(scopeId, false, now);
  }

  /**
   * Read-only view of recent non-recalled human messages for few-shot sampling.
   */
  getRecentHumanMessages(
    scopeId: string,
    limit = 60,
  ): Array<{ readonly userId: number; readonly displayName?: string; readonly text: string; readonly ts: number }> {
    const state = this.states.get(scopeId);
    if (!state || state.timeline.length === 0) return [];
    const out: Array<{ readonly userId: number; readonly displayName?: string; readonly text: string; readonly ts: number }> = [];
    for (let i = state.timeline.length - 1; i >= 0 && out.length < limit; i--) {
      const item = state.timeline[i]!;
      if (item.kind !== 'message' || item.isBot || item.recalled || !item.text.trim()) continue;
      out.push({
        userId: item.userId,
        displayName: this.resolveMemberName(scopeId, item.userId, item.senderLabelHint, false),
        text: item.text,
        ts: item.ts,
      });
    }
    out.reverse();
    return out;
  }

  getActivityMetrics(scopeId: string, now = Date.now()): ActivityMetrics {
    const state = this.getState(scopeId);
    const effective = this.configProvider.getEffectiveGroupConfig(scopeId).awareness;
    this.pruneWindows(scopeId, state, now);

    const cut1m = now - effective.activityWindow1mMs;
    const cut5m = now - effective.activityWindow5mMs;
    const cut15m = now - effective.activityWindow15mMs;

    let msgs1m = 0;
    let msgs5m = 0;
    let msgs15m = 0;
    let lastTs = 0;
    const speakers5m = new Set<number>();

    for (const ev of state.messageEvents) {
      if (ev.ts > lastTs) lastTs = ev.ts;
      if (ev.ts >= cut15m) msgs15m++;
      if (ev.ts >= cut5m) {
        msgs5m++;
        speakers5m.add(ev.userId);
      }
      if (ev.ts >= cut1m) msgs1m++;
    }

    const recentRecalls5m = state.recallTimestamps.filter(ts => ts >= cut5m).length;
    const recentPokes5m = state.pokeTimestamps.filter(ts => ts >= cut5m).length;
    const idleMs = lastTs > 0 ? Math.max(0, now - lastTs) : Number.MAX_SAFE_INTEGER;
    const isFlooding = msgs1m >= effective.floodMsgsPerMin;

    let level: ActivityLevel;
    if (isFlooding) {
      level = 'flooding';
    } else if (msgs1m >= Math.max(6, Math.floor(effective.floodMsgsPerMin / 2)) || msgs5m >= 20) {
      level = 'heated';
    } else if (msgs5m >= 2) {
      level = 'normal';
    } else {
      level = 'quiet';
    }

    return {
      msgs1m,
      msgs5m,
      msgs15m,
      activeSpeakers5m: speakers5m.size,
      idleMs,
      isFlooding,
      level,
      recentRecalls5m,
      recentPokes5m,
    };
  }

  extractReplyChain(scopeId: string, replyToMsgId: string | undefined, maxDepth?: number): ReplyThreadEntry[] {
    if (!replyToMsgId) return [];
    const state = this.states.get(scopeId);
    if (!state) return [];

    const limit = maxDepth ?? this.configProvider.getEffectiveGroupConfig(scopeId).awareness.maxReplyChainDepth;
    const chain: ReplyThreadEntry[] = [];
    const visited = new Set<string>();
    let currentId: string | undefined = replyToMsgId;

    while (currentId && chain.length < limit && !visited.has(currentId)) {
      visited.add(currentId);
      const item = state.messageIndex.get(currentId);
      if (!item) break;
      const botId = this.configProvider.get().qq.botId;
      const speakerLabel = item.userId === botId
        ? 'Susuro(Bot)'
        : this.roster.getDisplayLabel(scopeId, item.userId);
      chain.push({
        messageId: item.messageId,
        userId: item.userId,
        speakerLabel,
        text: item.text.slice(0, 240),
        ts: item.ts,
      });
      currentId = item.replyToMsgId;
    }

    chain.reverse();
    return chain;
  }

  buildSnapshot(scopeId: string, triggerInbound?: QQInbound, now = Date.now()): AwarenessSnapshot {
    const activity = this.getActivityMetrics(scopeId, now);
    const roster = this.roster.getRoster(scopeId);
    const state = this.getState(scopeId);
    const effective = this.configProvider.getEffectiveGroupConfig(scopeId).awareness;
    const cut5m = now - effective.activityWindow5mMs;

    const speakerIds: number[] = [];
    const seenSpeakers = new Set<number>();
    for (let i = state.messageEvents.length - 1; i >= 0; i--) {
      const ev = state.messageEvents[i]!;
      if (ev.ts < cut5m) break;
      if (!seenSpeakers.has(ev.userId)) {
        seenSpeakers.add(ev.userId);
        speakerIds.push(ev.userId);
        if (speakerIds.length >= 8) break;
      }
    }

    const activeSpeakerLabels = speakerIds.map(uid => this.roster.getDisplayLabel(scopeId, uid));
    const replyChain = triggerInbound?.replyToMsgId
      ? this.extractReplyChain(scopeId, triggerInbound.replyToMsgId, effective.maxReplyChainDepth)
      : [];

    const levelLabelMap: Record<ActivityLevel, string> = {
      quiet: '安静',
      normal: '正常',
      heated: '热烈',
      flooding: '刷屏告警',
    };

    const lines: string[] = [];
    if (scopeId.startsWith('private:')) {
      lines.push(`会话类型: 私聊 (${scopeId})`);
    } else {
      const namePart = roster?.groupName ? `${roster.groupName} (${scopeId})` : scopeId;
      const countPart = roster?.memberCount !== undefined ? ` | 群成员数: ${roster.memberCount}` : '';
      lines.push(`群聊: ${namePart}${countPart}`);
      lines.push(
        `活跃度: ${levelLabelMap[activity.level]} (1分钟 ${activity.msgs1m} 条 / 5分钟 ${activity.msgs5m} 条 / 活跃 ${activity.activeSpeakers5m} 人)`,
      );
      if (activeSpeakerLabels.length > 0) {
        lines.push(`近期发言成员: ${activeSpeakerLabels.join('、')}`);
      }
      if (activity.recentRecalls5m > 0 || activity.recentPokes5m > 0) {
        lines.push(`近期事件: 撤回 ${activity.recentRecalls5m} 次 / 戳一戳 ${activity.recentPokes5m} 次`);
      }
    }

    if (replyChain.length > 0) {
      lines.push('引用回复链:');
      for (const entry of replyChain) {
        lines.push(`- ${entry.speakerLabel}: ${entry.text}`);
      }
    }

    return {
      scopeId,
      groupName: roster?.groupName,
      memberCount: roster?.memberCount,
      activity,
      activeSpeakerLabels,
      replyChain,
      formattedSection: lines.join('\n'),
    };
  }

  /**
   * Evaluate whether an inbound message should trigger the agent.
   * Contains ZERO slash-command handling.
   */
  evaluateIntervention(
    inbound: QQInbound,
    options: { readonly isReplyToBot: boolean; readonly now?: number },
  ): InterventionDecision {
    if (inbound.kind !== 'message') {
      return { trigger: false, mode: 'none', reason: 'non_message_event', allowSilentSkip: false };
    }

    const rootCfg = this.configProvider.get();
    const now = options.now ?? inbound.ts;

    if (inbound.groupId.startsWith('private:')) {
      if (!rootCfg.qq.privateEnabled) {
        return { trigger: false, mode: 'none', reason: 'private_disabled', allowSilentSkip: false };
      }
      if (rootCfg.bridge.privateHighPrivOnly && inbound.trust !== 'HIGH') {
        return { trigger: false, mode: 'none', reason: 'private_high_priv_only', allowSilentSkip: false };
      }
      return { trigger: true, mode: 'explicit', reason: 'private_direct', allowSilentSkip: false };
    }

    const effectiveGroup = this.configProvider.getEffectiveGroupConfig(inbound.groupId);
    if (effectiveGroup.readOnly) {
      return { trigger: false, mode: 'none', reason: 'read_only_group', allowSilentSkip: false };
    }

    const explicitReason = inbound.isAtBot ? 'at_bot'
      : rootCfg.bridge.groupReplyToBotTriggers && options.isReplyToBot ? 'reply_to_bot' : undefined;
    if (explicitReason) {
      const wakeWord = findWakeWord(inbound.directText, effectiveGroup.awareness);
      return { trigger: true, mode: 'explicit', reason: explicitReason, allowSilentSkip: false,
        ...(wakeWord?.persona ? { wakeWord } : {}) };
    }

    const state = this.getState(inbound.groupId);
    const activity = this.getActivityMetrics(inbound.groupId, now);
    if (activity.isFlooding) {
      return { trigger: false, mode: 'none', reason: 'flood_suppressed', allowSilentSkip: false };
    }

    const awarenessCfg = effectiveGroup.awareness;
    const wakeWord = findWakeWord(inbound.directText, awarenessCfg);
    if (wakeWord) {
      return { trigger: true, mode: 'name_mention', reason: wakeWord.persona ? 'persona_wake_word' : 'wake_word',
        allowSilentSkip: true, wakeWord };
    }

    const mentionsOtherUser = inbound.mentionedUserIds.some(uid => uid !== rootCfg.qq.botId);
    if (mentionsOtherUser) {
      return { trigger: false, mode: 'none', reason: 'mentions_other_member', allowSilentSkip: false };
    }

    const body = (inbound.directText || inbound.text).trim();

    // 1) Short post-reply follow-up window
    if (
      awarenessCfg.followUpWindowMs > 0 &&
      state.lastBotReply &&
      now - state.lastBotReply.ts <= awarenessCfg.followUpWindowMs &&
      now - state.lastFollowUpTs >= awarenessCfg.followUpCooldownMs &&
      (inbound.userId === state.lastBotReply.targetUserId || QUESTION_SIGNAL_RE.test(body))
    ) {
      return {
        trigger: true,
        mode: 'follow_up',
        reason: 'post_reply_follow_up',
        allowSilentSkip: true,
      };
    }

    // 2) Opt-in ambient proactive intervention
    if (awarenessCfg.ambientEnabled) {
      const cutoff10m = now - 600_000;
      const recentAmbientCount = state.ambientTimestamps.filter(ts => ts > cutoff10m).length;
      const lastAmbientTs = state.ambientTimestamps.at(-1) ?? 0;
      const hitsKeyword = awarenessCfg.ambientKeywords.some(kw => kw && body.includes(kw));
      const looksQuestion = QUESTION_SIGNAL_RE.test(body);

      if (
        recentAmbientCount < awarenessCfg.ambientMaxPer10m &&
        now - lastAmbientTs >= awarenessCfg.ambientCooldownMs &&
        (hitsKeyword || looksQuestion)
      ) {
        return {
          trigger: true,
          mode: 'ambient',
          reason: hitsKeyword ? 'ambient_keyword' : 'ambient_question',
          allowSilentSkip: true,
        };
      }
    }

    return { trigger: false, mode: 'none', reason: 'passive', allowSilentSkip: false };
  }

  private pruneWindows(scopeId: string, state: GroupSituationState, now: number): void {
    const awarenessCfg = this.configProvider.getEffectiveGroupConfig(scopeId).awareness;
    const cut15m = now - awarenessCfg.activityWindow15mMs;
    let dropMsgs = 0;
    while (dropMsgs < state.messageEvents.length && state.messageEvents[dropMsgs]!.ts < cut15m) {
      dropMsgs++;
    }
    if (dropMsgs > 0) {
      state.messageEvents.splice(0, dropMsgs);
    }
    if (state.messageEvents.length > MAX_MESSAGE_EVENTS) {
      state.messageEvents.splice(0, state.messageEvents.length - MAX_MESSAGE_EVENTS);
    }

    const cut5m = now - awarenessCfg.activityWindow5mMs;
    let dropRecalls = 0;
    while (dropRecalls < state.recallTimestamps.length && state.recallTimestamps[dropRecalls]! < cut5m) {
      dropRecalls++;
    }
    if (dropRecalls > 0) {
      state.recallTimestamps.splice(0, dropRecalls);
    }

    let dropPokes = 0;
    while (dropPokes < state.pokeTimestamps.length && state.pokeTimestamps[dropPokes]! < cut5m) {
      dropPokes++;
    }
    if (dropPokes > 0) {
      state.pokeTimestamps.splice(0, dropPokes);
    }
  }
}
