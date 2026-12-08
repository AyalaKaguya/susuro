import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import type { QQSendSegment } from '@susuro/core';
import type { GroupExtensionSlot } from '@susuro/contracts';
import { SusuroRuntimeService } from './susuro-runtime.service.js';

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
          permissionRole: this.runtime.permission.resolveRole({ scopeId, userId, qqRole }),
          lastActiveAt,
          messageCountRecent: stat?.messageCount ?? 0,
          lastMessagePreview: stat?.lastMessagePreview ?? null,
          isBot,
          isActive5m: lastActiveAt !== null && lastActiveAt >= cutoff5m,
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
}
