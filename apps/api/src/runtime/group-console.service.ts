import path from 'node:path';
import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  asRecord,
  buildGroupAvatarUrls,
  buildUserAvatarUrls,
  downloadQqBoundedBytes,
  fetchQqAvatarBytes,
  normalizeRawGroupFilesListing,
  normalizeRawGroupFileSystemInfo,
  normalizeRawGroupHonors,
  normalizeRawGroupInfo,
  normalizeRawGroupNotices,
  normalizeRawMemberProfile,
  positiveId,
  sanitizeFilenameSegment,
  type NormalizedGroupHonorMember,
  type QQSendSegment,
  type ResolvedMemberPersona,
} from '@susuro/core';
import type {
  GroupExtensionSlot,
  GroupFilesResponse,
  GroupHonorMember,
  GroupInfoDetail,
  GroupMemberProfileDetail,
  MemberPersonaSummary,
} from '@susuro/contracts';
import { SusuroRuntimeService } from './susuro-runtime.service.js';

const MAX_GROUP_FILE_DOWNLOAD_BYTES = 20 * 1024 * 1024;

function guessDownloadMime(fileName: string): string {
  switch (path.extname(fileName).toLowerCase()) {
    case '.txt':
    case '.log':
      return 'text/plain; charset=utf-8';
    case '.md':
    case '.markdown':
      return 'text/markdown; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.csv':
      return 'text/csv; charset=utf-8';
    case '.pdf':
      return 'application/pdf';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.gif':
      return 'image/gif';
    case '.webp':
      return 'image/webp';
    case '.zip':
      return 'application/zip';
    default:
      return 'application/octet-stream';
  }
}

function toPersonaSummary(scopeId: string, resolved: ResolvedMemberPersona): MemberPersonaSummary {
  const layer = resolved.effectiveImageLayer;
  const cacheBust = layer?.imageSha256?.slice(0, 12) ?? String(resolved.updatedAt ?? 1);
  return {
    hasCustomImage: resolved.hasCustomImage,
    hasAppearanceNote: resolved.hasAppearanceNote,
    imageSource: resolved.imageSource,
    noteSource: resolved.noteSource,
    ...(resolved.appearanceNote ? { appearanceNote: resolved.appearanceNote } : {}),
    ...(resolved.updatedAt !== undefined ? { updatedAt: resolved.updatedAt } : {}),
    ...(resolved.hasCustomImage
      ? {
          imageEndpoint: `/api/personas/${resolved.userId}/image?scope=effective&scopeId=${encodeURIComponent(scopeId)}&v=${cacheBust}`,
        }
      : {}),
  };
}

@Injectable()
export class GroupConsoleService {
  constructor(
    @Inject(SusuroRuntimeService)
    private readonly runtime: SusuroRuntimeService,
  ) {}

  listGroups() {
    const cfg = this.runtime.configService.get();
    const scopes = [
      ...cfg.qq.groupIds.map(id => String(id)),
      ...Object.keys(cfg.groups).filter(k => !cfg.qq.groupIds.includes(Number(k))),
    ];
    return scopes.map(scopeId => this.buildGroupSummary(scopeId));
  }

  buildGroupSummary(scopeId: string) {
    const effective = this.runtime.configService.getEffectiveGroupConfig(scopeId);
    const snapshot = this.runtime.awareness.buildSnapshot(scopeId);
    const roster = this.runtime.awareness.roster.getRoster(scopeId);
    const digest = this.runtime.awareness.buildConversationDigest(scopeId);
    const activeSpeakers = this.runtime.awareness.getSpeakerStats(scopeId).slice(0, 6);
    const latest = this.runtime.awareness.getTimeline(scopeId, 1).at(-1);
    const session = this.runtime.bridge.getLoopStatus(scopeId);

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
      timelineCount: this.runtime.awareness.getTimelineCount(scopeId),
      sessionBusy: session.busy || session.activeTaskCount > 0,
      awarenessConfig: effective.awareness,
      firewallConfig: effective.firewall,
    };
  }

  getGroupDetail(scopeId: string, timelineLimit = 80, beforeTs?: number) {
    const effective = this.runtime.configService.getEffectiveGroupConfig(scopeId);
    const cfg = this.runtime.configService.get();
    const summary = this.buildGroupSummary(scopeId);
    const roster = this.runtime.awareness.roster.getRoster(scopeId);
    const speakerStats = this.runtime.awareness.getSpeakerStats(scopeId);
    const statsMap = new Map(speakerStats.map(s => [s.userId, s]));
    const cutoff5m = Date.now() - effective.awareness.activityWindow5mMs;

    const mergedIds = new Set<number>([
      ...(roster ? [...roster.members.keys()] : []),
      ...speakerStats.map(s => s.userId),
    ]);
    const personaMap = this.runtime.personas?.resolveEffectiveBatch(scopeId, [...mergedIds]);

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
        const resolvedPersona = personaMap?.get(userId);
        return {
          userId,
          displayName: isBot
            ? 'Susuro(Bot)'
            : (m?.card || m?.nickname || stat?.displayName || `QQ:${userId}`),
          nickname: m?.nickname ?? null,
          card: m?.card ?? null,
          role: qqRole ?? (isBot ? 'bot' : 'member'),
          permissionRole: this.runtime.permission.resolveRole({ scopeId, userId, qqRole }),
          lastActiveAt,
          messageCountRecent: stat?.messageCount ?? 0,
          lastMessagePreview: stat?.lastMessagePreview ?? null,
          isBot,
          isActive5m: lastActiveAt !== null && lastActiveAt >= cutoff5m,
          ...(resolvedPersona ? { persona: toPersonaSummary(scopeId, resolvedPersona) } : {}),
        };
      })
      .sort((a, b) => a.userId - b.userId);

    const allTimeline = this.runtime.awareness.getTimeline(scopeId, 200);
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
    const imageMap = this.runtime.images.getMany(scopeId, imageMsgIds);
    const audioMap = this.runtime.audio.getMany(scopeId, audioMsgIds);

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
        permissionRole: this.runtime.permission.resolveRole({
          scopeId,
          userId: item.userId,
          qqRole: item.qqRole,
        }),
      };
    });

    const digest = this.runtime.awareness.buildConversationDigest(scopeId);
    const threads = this.runtime.awareness.extractThreads(scopeId, 8);
    const session = this.runtime.bridge.getLoopStatus(scopeId);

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
            value: scopeId.startsWith('private:')
              ? `${cfg.bridge.privateContextMaxMessages} 条 / ${Math.round(cfg.bridge.privateContextWindowMs / 3_600_000)}h`
              : `${cfg.bridge.contextMaxMessages} 条`,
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
    await this.runtime.awareness.roster.ensureFresh(scopeId, true);
    const roster = this.runtime.awareness.roster.getRoster(scopeId);
    if (roster) this.runtime.directory.observeRoster(roster);
    await this.runtime.awareness.hydrateGroupHistory(scopeId, 40).catch(() => {});
    return this.getGroupDetail(scopeId);
  }

  async sendTestMessage(scopeId: string, text: string) {
    const cleanText = text?.trim();
    if (!cleanText) {
      throw new BadRequestException('text is required');
    }

    const action = scopeId.startsWith('private:') ? 'send_private_msg' : 'send_group_msg';
    const verdict = this.runtime.firewall.inspectOutbound({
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

    if (!this.runtime.isOneBotConnected()) {
      throw new BadRequestException('OneBot gateway is not connected');
    }

    const segments: QQSendSegment[] = [{ type: 'text', data: { text: verdict.text } }];
    if (scopeId.startsWith('private:')) {
      const userId = Number(scopeId.slice('private:'.length));
      if (!Number.isSafeInteger(userId) || userId <= 0) {
        throw new BadRequestException('Invalid private scopeId');
      }
      const receipt = await this.runtime.onebot.send(scopeId, {
        action: 'send_private_msg',
        params: { user_id: userId, message: segments },
      });
      if (receipt.outcome === 'confirmed') {
        this.runtime.awareness.recordBotReply(scopeId, receipt.messageId, userId, verdict.text);
      }
      return { sent: receipt.outcome === 'confirmed', firewall: verdict, receipt };
    }

    const groupId = Number(scopeId);
    if (!Number.isSafeInteger(groupId) || groupId <= 0) {
      throw new BadRequestException('Invalid group scopeId');
    }
    const receipt = await this.runtime.onebot.send(scopeId, {
      action: 'send_group_msg',
      params: { group_id: groupId, message: segments },
    });
    if (receipt.outcome === 'confirmed') {
      this.runtime.awareness.recordBotReply(scopeId, receipt.messageId, 0, verdict.text);
    }
    return { sent: receipt.outcome === 'confirmed', firewall: verdict, receipt };
  }

  private assertManagedGroupScope(scopeId: string): number {
    if (!/^[1-9]\d*$/u.test(scopeId)) {
      throw new NotFoundException('受管群聊不存在');
    }
    const groupId = Number(scopeId);
    const cfg = this.runtime.configService.get();
    if (!cfg.qq.groupIds.includes(groupId) && !Object.prototype.hasOwnProperty.call(cfg.groups, scopeId)) {
      throw new NotFoundException('受管群聊不存在');
    }
    return groupId;
  }

  private assertMemberScope(scopeId: string, rawUserId: string): {
    readonly scopeType: 'group' | 'private';
    readonly groupId?: number;
    readonly userId: number;
  } {
    const userId = positiveId(rawUserId);
    if (!userId) {
      throw new BadRequestException('Invalid userId');
    }
    const cfg = this.runtime.configService.get();
    if (scopeId.startsWith('private:')) {
      const peerId = positiveId(scopeId.slice('private:'.length));
      if (!cfg.qq.privateEnabled || !peerId) {
        throw new NotFoundException('私聊会话不存在或未启用');
      }
      if (userId !== peerId && userId !== cfg.qq.botId) {
        throw new NotFoundException('成员不属于当前私聊会话');
      }
      return { scopeType: 'private', userId };
    }
    const groupId = this.assertManagedGroupScope(scopeId);
    return { scopeType: 'group', groupId, userId };
  }

  private resolveMemberName(scopeId: string, userId: number, fallback?: string): string {
    const cfg = this.runtime.configService.get();
    if (userId === cfg.qq.botId && cfg.qq.botId > 0) return 'Susuro(Bot)';
    const member = this.runtime.awareness.roster.getMember(scopeId, userId);
    return member?.card || member?.nickname || fallback || `QQ:${userId}`;
  }

  async getGroupInfo(
    scopeId: string,
    opts: { readonly includeNotices?: boolean; readonly includeHonors?: boolean; readonly noCache?: boolean } = {},
  ): Promise<GroupInfoDetail> {
    const groupId = this.assertManagedGroupScope(scopeId);
    const includeNotices = opts.includeNotices !== false;
    const includeHonors = opts.includeHonors === true;
    const noCache = opts.noCache === true;
    const connected = this.runtime.isOneBotConnected();

    if (connected) {
      await this.runtime.awareness.roster.ensureFresh(scopeId, noCache).catch(() => {});
    }
    const roster = this.runtime.awareness.roster.getRoster(scopeId);
    const signal = AbortSignal.timeout(6_000);
    const [rawInfo, rawDetail, rawNotices, rawHonors] = connected
      ? await Promise.all([
          this.runtime.onebot.query('get_group_info', { group_id: groupId, no_cache: noCache }, signal).catch(() => undefined),
          this.runtime.onebot.query('get_group_detail_info', { group_id: groupId }, signal).catch(() => undefined),
          includeNotices
            ? this.runtime.onebot.query('_get_group_notice', { group_id: groupId }, signal).catch(() => undefined)
            : Promise.resolve(undefined),
          includeHonors
            ? this.runtime.onebot.query('get_group_honor_info', { group_id: groupId, type: 'all' }, signal).catch(() => undefined)
            : Promise.resolve(undefined),
        ])
      : [undefined, undefined, undefined, undefined];

    const normalized = normalizeRawGroupInfo(groupId, asRecord(rawInfo), asRecord(rawDetail), roster);
    const notices = includeNotices
      ? normalizeRawGroupNotices(rawNotices).map(n => ({
          ...(n.noticeId ? { noticeId: n.noticeId } : {}),
          ...(n.senderId !== undefined
            ? { senderId: n.senderId, senderName: this.resolveMemberName(scopeId, n.senderId) }
            : {}),
          ...(n.publishTimeMs !== undefined ? { publishTime: n.publishTimeMs } : {}),
          text: n.text,
          imageCount: n.imageCount,
          ...(n.pinned !== undefined ? { pinned: n.pinned } : {}),
        }))
      : [];
    const parsedHonors = includeHonors ? normalizeRawGroupHonors(rawHonors) : undefined;
    const mapHonor = (item: NormalizedGroupHonorMember): GroupHonorMember => ({
      userId: item.userId,
      displayName: this.resolveMemberName(scopeId, item.userId, item.nickname),
      ...(item.description ? { description: item.description } : {}),
      ...(item.dayCount !== undefined ? { dayCount: item.dayCount } : {}),
    });

    let owner: { userId: number; displayName: string } | undefined;
    const admins: Array<{ userId: number; displayName: string }> = [];
    if (roster) {
      for (const m of roster.members.values()) {
        if (m.role === 'owner' && !owner) {
          owner = { userId: m.userId, displayName: this.resolveMemberName(scopeId, m.userId) };
        } else if (m.role === 'admin') {
          admins.push({ userId: m.userId, displayName: this.resolveMemberName(scopeId, m.userId) });
        }
      }
    }
    admins.sort((a, b) => a.userId - b.userId);

    return {
      scopeId,
      groupName: normalized.groupName ?? null,
      memberCount: normalized.memberCount ?? roster?.members.size ?? 0,
      ...(normalized.maxMemberCount !== undefined ? { maxMemberCount: normalized.maxMemberCount } : {}),
      ...(normalized.groupMemo ? { groupMemo: normalized.groupMemo } : {}),
      ...(normalized.groupCreateTimeMs !== undefined ? { groupCreateTime: normalized.groupCreateTimeMs } : {}),
      ...(normalized.groupLevel !== undefined ? { groupLevel: normalized.groupLevel } : {}),
      ...(normalized.allShut !== undefined ? { allShut: normalized.allShut } : {}),
      ...(owner ? { owner } : {}),
      admins,
      notices,
      ...(parsedHonors
        ? {
            honors: {
              ...(parsedHonors.currentTalkative ? { currentTalkative: mapHonor(parsedHonors.currentTalkative) } : {}),
              talkativeList: parsedHonors.talkativeList.map(mapHonor),
              performerList: parsedHonors.performerList.map(mapHonor),
              legendList: parsedHonors.legendList.map(mapHonor),
              strongNewbieList: parsedHonors.strongNewbieList.map(mapHonor),
              emotionList: parsedHonors.emotionList.map(mapHonor),
            },
          }
        : {}),
      avatarEndpoint: `/api/groups/${scopeId}/avatar`,
      rosterUpdatedAt: roster?.updatedAt ?? null,
    };
  }

  async getGroupAvatar(scopeId: string): Promise<{ readonly bytes: Buffer; readonly mimeType: string }> {
    const groupId = this.assertManagedGroupScope(scopeId);
    let explicitUrl: string | undefined;
    if (this.runtime.isOneBotConnected()) {
      const signal = AbortSignal.timeout(4_000);
      const [rawInfo, rawDetail] = await Promise.all([
        this.runtime.onebot.query('get_group_info', { group_id: groupId }, signal).catch(() => undefined),
        this.runtime.onebot.query('get_group_detail_info', { group_id: groupId }, signal).catch(() => undefined),
      ]);
      explicitUrl = normalizeRawGroupInfo(groupId, asRecord(rawInfo), asRecord(rawDetail)).avatarUrl;
    }
    try {
      const fetched = await fetchQqAvatarBytes(buildGroupAvatarUrls(groupId, explicitUrl));
      return { bytes: fetched.buffer, mimeType: fetched.mimeType };
    } catch {
      throw new NotFoundException('群头像暂时无法获取');
    }
  }

  async getMemberProfile(
    scopeId: string,
    rawUserId: string,
    opts: { readonly noCache?: boolean } = {},
  ): Promise<GroupMemberProfileDetail> {
    const target = this.assertMemberScope(scopeId, rawUserId);
    const { userId, scopeType, groupId } = target;
    const cfg = this.runtime.configService.get();
    const effective = this.runtime.configService.getEffectiveGroupConfig(scopeId);
    const noCache = opts.noCache === true;
    const connected = this.runtime.isOneBotConnected();

    if (scopeType === 'group' && connected && !this.runtime.awareness.roster.getMember(scopeId, userId)) {
      await this.runtime.awareness.roster.ensureFresh(scopeId, false).catch(() => {});
    }
    const rosterMember = scopeType === 'group' ? this.runtime.awareness.roster.getMember(scopeId, userId) : undefined;
    const statItem = this.runtime.awareness.getSpeakerStats(scopeId).find(s => s.userId === userId);

    const signal = AbortSignal.timeout(6_000);
    const [rawMember, rawStranger] = connected
      ? await Promise.all([
          groupId !== undefined
            ? this.runtime.onebot.query('get_group_member_info', { group_id: groupId, user_id: userId, no_cache: noCache }, signal).catch(() => undefined)
            : Promise.resolve(undefined),
          this.runtime.onebot.query('get_stranger_info', { user_id: userId, no_cache: noCache }, signal).catch(() => undefined),
        ])
      : [undefined, undefined];

    const memberRec = asRecord(rawMember);
    const strangerRec = asRecord(rawStranger);
    if (groupId !== undefined && memberRec) {
      const reportedGroup = positiveId(memberRec.group_id);
      if (reportedGroup !== undefined && reportedGroup !== groupId) {
        throw new NotFoundException('成员不属于当前群聊');
      }
    }
    if (scopeType === 'group' && !memberRec && !rosterMember && !statItem && userId !== cfg.qq.botId) {
      throw new NotFoundException('未在当前群聊中找到该成员');
    }

    const normalized = normalizeRawMemberProfile(userId, memberRec, strangerRec, rosterMember);
    const isBot = userId === cfg.qq.botId || Boolean(statItem?.isBot);
    const qqRole = normalized.role ?? statItem?.qqRole;
    const cutoff5m = Date.now() - effective.awareness.activityWindow5mMs;
    const candidates = [statItem?.lastActiveAt, rosterMember?.lastActiveAt, normalized.lastSentTimeMs].filter(
      (v): v is number => v !== undefined && Number.isFinite(v),
    );
    const lastActiveAt = candidates.length > 0 ? Math.max(...candidates) : null;

    return {
      scopeId,
      scopeType,
      userId,
      displayName: isBot
        ? 'Susuro(Bot)'
        : (normalized.card || normalized.nickname || statItem?.displayName || `QQ:${userId}`),
      nickname: normalized.nickname ?? null,
      card: normalized.card ?? null,
      role: qqRole ?? (isBot ? 'bot' : 'member'),
      permissionRole: this.runtime.permission.resolveRole({ scopeId, userId, qqRole }),
      isBot,
      ...(normalized.sex ? { sex: normalized.sex } : {}),
      ...(normalized.age !== undefined ? { age: normalized.age } : {}),
      ...(normalized.birthday ? { birthday: normalized.birthday } : {}),
      ...(normalized.signature ? { signature: normalized.signature } : {}),
      ...(normalized.qqLevel !== undefined ? { qqLevel: normalized.qqLevel } : {}),
      ...(normalized.groupLevel ? { groupLevel: normalized.groupLevel } : {}),
      ...(normalized.title ? { title: normalized.title } : {}),
      ...(normalized.titleExpireAtMs !== undefined ? { titleExpireAt: normalized.titleExpireAtMs } : {}),
      ...(normalized.joinTimeMs !== undefined ? { joinTime: normalized.joinTimeMs } : {}),
      ...(normalized.lastSentTimeMs !== undefined ? { lastSentTime: normalized.lastSentTimeMs } : {}),
      ...(normalized.shutUpUntilMs !== undefined ? { shutUpUntil: normalized.shutUpUntilMs } : {}),
      isActive5m: lastActiveAt !== null && lastActiveAt >= cutoff5m,
      lastActiveAt,
      messageCountRecent: statItem?.messageCount ?? 0,
      location: normalized.location,
      avatarEndpoint: `/api/groups/${encodeURIComponent(scopeId)}/members/${userId}/avatar`,
      ...(this.runtime.personas
        ? { persona: toPersonaSummary(scopeId, this.runtime.personas.resolveEffective(scopeId, userId)) }
        : {}),
    };
  }

  async getMemberAvatar(scopeId: string, rawUserId: string): Promise<{ readonly bytes: Buffer; readonly mimeType: string }> {
    const target = this.assertMemberScope(scopeId, rawUserId);
    const { userId, scopeType, groupId } = target;
    const cfg = this.runtime.configService.get();
    const rosterMember = scopeType === 'group' ? this.runtime.awareness.roster.getMember(scopeId, userId) : undefined;
    const statItem = this.runtime.awareness.getSpeakerStats(scopeId).find(s => s.userId === userId);
    let explicitUrl: string | undefined;

    if (this.runtime.isOneBotConnected()) {
      const signal = AbortSignal.timeout(4_000);
      const [rawMember, rawStranger] = await Promise.all([
        groupId !== undefined
          ? this.runtime.onebot.query('get_group_member_info', { group_id: groupId, user_id: userId }, signal).catch(() => undefined)
          : Promise.resolve(undefined),
        this.runtime.onebot.query('get_stranger_info', { user_id: userId }, signal).catch(() => undefined),
      ]);
      const memberRec = asRecord(rawMember);
      const strangerRec = asRecord(rawStranger);
      const reportedGroup = positiveId(memberRec?.group_id);
      if (groupId !== undefined && reportedGroup !== undefined && reportedGroup !== groupId) {
        throw new NotFoundException('成员不属于当前群聊');
      }
      if (scopeType === 'group' && !memberRec && !rosterMember && !statItem && userId !== cfg.qq.botId) {
        throw new NotFoundException('未在当前群聊中找到该成员');
      }
      explicitUrl = normalizeRawMemberProfile(userId, memberRec, strangerRec, rosterMember).avatarUrl;
    } else if (scopeType === 'group' && !rosterMember && !statItem && userId !== cfg.qq.botId) {
      throw new NotFoundException('未在当前群聊中找到该成员');
    }

    try {
      const fetched = await fetchQqAvatarBytes(buildUserAvatarUrls(userId, explicitUrl));
      return { bytes: fetched.buffer, mimeType: fetched.mimeType };
    } catch {
      throw new NotFoundException('成员头像暂时无法获取');
    }
  }

  async listGroupFiles(
    scopeId: string,
    opts: { readonly folderId?: string; readonly includeSystemInfo?: boolean } = {},
  ): Promise<GroupFilesResponse> {
    const groupId = this.assertManagedGroupScope(scopeId);
    if (!this.runtime.isOneBotConnected()) {
      throw new BadRequestException('OneBot gateway is not connected');
    }
    const folderId = opts.folderId?.trim() || undefined;
    const includeSystemInfo = opts.includeSystemInfo !== false;
    const signal = AbortSignal.timeout(8_000);
    const [rawListing, rawSysInfo] = await Promise.all([
      folderId
        ? this.runtime.onebot.query('get_group_files_by_folder', { group_id: groupId, folder_id: folderId }, signal)
        : this.runtime.onebot.query('get_group_root_files', { group_id: groupId }, signal),
      includeSystemInfo
        ? this.runtime.onebot.query('get_group_file_system_info', { group_id: groupId }, signal).catch(() => undefined)
        : Promise.resolve(undefined),
    ]);

    const listing = normalizeRawGroupFilesListing(rawListing);
    const sysInfo = includeSystemInfo ? normalizeRawGroupFileSystemInfo(rawSysInfo) : undefined;
    return {
      scopeId,
      folderId: folderId ?? null,
      ...(sysInfo ? { systemInfo: sysInfo } : {}),
      folders: listing.folders.map(f => ({
        folderId: f.folderId,
        folderName: f.folderName,
        ...(f.createTimeMs !== undefined ? { createTime: f.createTimeMs } : {}),
        ...(f.creatorId !== undefined ? { creatorId: f.creatorId } : {}),
        ...(f.creatorId !== undefined || f.creatorName
          ? { creatorName: f.creatorId !== undefined ? this.resolveMemberName(scopeId, f.creatorId, f.creatorName) : f.creatorName }
          : {}),
        ...(f.totalFileCount !== undefined ? { totalFileCount: f.totalFileCount } : {}),
      })),
      files: listing.files.map(f => ({
        fileId: f.fileId,
        fileName: f.fileName,
        ...(f.busid !== undefined ? { busid: f.busid } : {}),
        ...(f.fileSize !== undefined ? { fileSize: f.fileSize } : {}),
        ...(f.uploadTimeMs !== undefined ? { uploadTime: f.uploadTimeMs } : {}),
        ...(f.modifyTimeMs !== undefined ? { modifyTime: f.modifyTimeMs } : {}),
        ...(f.deadTimeMs !== undefined && f.deadTimeMs > 0 ? { deadTime: f.deadTimeMs } : {}),
        ...(f.downloadTimes !== undefined ? { downloadTimes: f.downloadTimes } : {}),
        ...(f.uploaderId !== undefined ? { uploaderId: f.uploaderId } : {}),
        ...(f.uploaderId !== undefined || f.uploaderName
          ? { uploaderName: f.uploaderId !== undefined ? this.resolveMemberName(scopeId, f.uploaderId, f.uploaderName) : f.uploaderName }
          : {}),
      })),
    };
  }

  private async isListedGroupFile(groupId: number, fileId: string, signal: AbortSignal): Promise<boolean> {
    const folders = new Set<string | undefined>([undefined]);
    for (const folderId of folders) {
      if (signal.aborted) return false;
      const rawListing = await (folderId === undefined
        ? this.runtime.onebot.query('get_group_root_files', { group_id: groupId }, signal)
        : this.runtime.onebot.query('get_group_files_by_folder', { group_id: groupId, folder_id: folderId }, signal)
      ).catch(() => undefined);
      const listing = normalizeRawGroupFilesListing(rawListing);
      if (listing.files.some(file => file.fileId === fileId)) return true;
      for (const folder of listing.folders) folders.add(folder.folderId);
    }
    return false;
  }

  async downloadGroupFile(
    scopeId: string,
    rawFileId: string,
    opts: { readonly busid?: number; readonly name?: string } = {},
  ): Promise<{ readonly bytes: Buffer; readonly mimeType: string; readonly fileName: string }> {
    const groupId = this.assertManagedGroupScope(scopeId);
    const fileId = rawFileId.trim();
    if (!fileId || fileId.length > 256) {
      throw new BadRequestException('Invalid fileId');
    }
    if (!this.runtime.isOneBotConnected()) {
      throw new BadRequestException('OneBot gateway is not connected');
    }
    const signal = AbortSignal.timeout(8_000);
    const busid = opts.busid !== undefined && Number.isSafeInteger(opts.busid) && opts.busid >= 0 ? opts.busid : undefined;

    const groupUrlRes = asRecord(
      await this.runtime.onebot.query('get_group_file_url', {
        group_id: groupId,
        file_id: fileId,
        ...(busid !== undefined ? { busid } : {}),
      }, signal).catch(() => undefined),
    );
    let url = typeof groupUrlRes?.url === 'string' && groupUrlRes.url.trim() ? groupUrlRes.url.trim() : undefined;
    let fallbackName = opts.name;

    if (!url) {
      if (!await this.isListedGroupFile(groupId, fileId, signal)) {
        throw new NotFoundException('未在当前群聊中找到该文件');
      }
      const fileRes = asRecord(
        await this.runtime.onebot.query('get_file', { file_id: fileId }, signal).catch(() => undefined),
      );
      if (typeof fileRes?.file_name === 'string' && !fallbackName) {
        fallbackName = fileRes.file_name;
      }
      if (typeof fileRes?.base64 === 'string' && fileRes.base64) {
        const bytes = Buffer.from(fileRes.base64, 'base64');
        if (bytes.byteLength > MAX_GROUP_FILE_DOWNLOAD_BYTES) {
          throw new NotFoundException('群文件超过下载大小限制');
        }
        const fileName = sanitizeFilenameSegment(fallbackName ?? fileId, 'group-file.bin');
        return { bytes, mimeType: guessDownloadMime(fileName), fileName };
      }
      if (typeof fileRes?.url === 'string' && fileRes.url.trim()) {
        url = fileRes.url.trim();
      }
    }

    if (!url) {
      throw new NotFoundException('群文件下载链接不可用');
    }
    try {
      const { buffer, contentType } = await downloadQqBoundedBytes(url, MAX_GROUP_FILE_DOWNLOAD_BYTES, 15_000, true);
      const fileName = sanitizeFilenameSegment(fallbackName ?? fileId, 'group-file.bin');
      const mimeType = contentType?.split(';')[0]?.trim() || guessDownloadMime(fileName);
      return { bytes: buffer, mimeType, fileName };
    } catch {
      throw new NotFoundException('群文件暂时无法下载或超过大小限制');
    }
  }
}
