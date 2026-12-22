import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import {
  OUTBOUND_STAGE_IDS,
  STYLE_PROFILES,
  countGroupPromptMentions,
  type FirewallEngine,
  type InboundKind,
  type QQInbound,
} from '@susuro/core';
import type {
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
} from '@susuro/contracts';
import { firewallConfigToTomlMap } from './config-toml-utils.js';
import { SusuroRuntimeService } from './susuro-runtime.service.js';

const SIMULATION_GROUP_ID = '10001';

@Injectable()
export class FirewallConsoleService {
  constructor(
    @Inject(SusuroRuntimeService)
    private readonly runtime: SusuroRuntimeService,
  ) {}

  getFirewallOverview(): FirewallOverviewResponse {
    const cfg = this.runtime.configService.get();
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
        : this.runtime.configService.getEffectiveGroupConfig(scopeId === 'private' ? 'private:0' : scopeId).firewall;
      const overrideRaw = scopeType === 'global'
        ? undefined
        : cfg.groups[scopeId]?.firewall;
      const overrideMap = firewallConfigToTomlMap(overrideRaw);
      const overrideFieldCount = Object.keys(overrideMap).length;
      const statsMap = this.runtime.firewall.getScopeStageStats(scopeId);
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
        const rosterName = this.runtime.awareness.roster.getRoster(id)?.groupName;
        return summarizeScope(id, 'group', rosterName ? `${rosterName} (${id})` : `群 ${id}`);
      }),
      summarizeScope('private', 'private', '私聊默认'),
      ...[...new Set([
        ...this.runtime.awareness.knownPrivateScopes(),
        ...Object.keys(cfg.groups).filter(id => /^private:[1-9]\d*$/u.test(id)),
      ])].map(id => summarizeScope(id, 'private', '私聊 ' + id.slice(8))),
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
      directorySummary: this.runtime.directory.getSummary(cfg),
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
    const rosterName = this.runtime.awareness.roster.getRoster(scopeId)?.groupName;
    return {
      scopeType: 'group',
      label: rosterName ? `${rosterName} (${scopeId})` : `群 ${scopeId}`,
      effectiveKey: scopeId,
      overrideKey: scopeId,
    };
  }

  getFirewallScopePipeline(scopeId: string): FirewallScopePipelineResponse {
    const cfg = this.runtime.configService.get();
    const meta = this.resolveScopeMeta(scopeId);
    const effectiveGroup = meta.scopeType === 'global'
      ? { firewall: cfg.firewall, acp: cfg.acp, humanlike: cfg.humanlike }
      : this.runtime.configService.getEffectiveGroupConfig(meta.effectiveKey);

    const fw = effectiveGroup.firewall;
    const overrideRaw = meta.overrideKey ? cfg.groups[meta.overrideKey]?.firewall : undefined;
    const overrideMap = firewallConfigToTomlMap(overrideRaw);
    const statsByStage = this.runtime.firewall.getScopeStageStats(scopeId);
    const loopStatus = meta.scopeType === 'global'
      ? { busy: false, hasPrimarySession: false, turnCount: 0 }
      : this.runtime.bridge.getLoopStatus(meta.effectiveKey);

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
      overrideFlag?: boolean,
    ): FirewallStageDescriptor => {
      const isFirewallStage = (kind === 'inbound' || kind === 'outbound')
        && stageId !== 'memory_ingest'
        && stageId !== 'humanlike';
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
        editable: isFirewallStage || stageId === 'memory_ingest' || stageId === 'humanlike',
        hasOverride: overrideFlag ?? (isFirewallStage && configKeys.some(k => overrideMap[k] !== undefined)),
        status: kind === 'upstream' || kind === 'downstream' ? kind : enabled ? 'active' : 'disabled',
        badges,
        configKeys,
        stats,
      };
    };

    const inboundActive = fw.enabled && fw.inboundEnabled;
    const outboundActive = fw.enabled && fw.outboundEnabled;
    const hl = effectiveGroup.humanlike;
    const humanlikeHasOverride = meta.scopeType === 'group'
      && Boolean(meta.overrideKey && cfg.groups[meta.overrideKey]?.humanlike !== undefined);
    const hlSnapshot = meta.scopeType === 'group'
      ? this.runtime.humanlike?.states?.getSnapshot(meta.effectiveKey)
      : undefined;
    const humanlikeEnabled = meta.scopeType !== 'private' && hl.enabled;
    const humanlikeBadges: FirewallStageBadge[] = meta.scopeType === 'private'
      ? [
          { label: '状态', value: '私聊旁路' },
          { label: '范围', value: '仅群聊生效' },
        ]
      : [
          { label: '状态', value: hl.enabled ? '开启' : '关闭', tone: hl.enabled ? 'ok' : 'default' },
          { label: '看一眼', value: hl.proactivePeekEnabled ? '开启' : '关闭', tone: hl.proactivePeekEnabled ? 'ok' : 'default' },
          { label: '防抖', value: `${hl.coalesceWindowMs}ms` },
          ...(hlSnapshot
            ? [{ label: '状态机', value: `${hlSnapshot.mode} · ${STYLE_PROFILES[hlSnapshot.styleCluster]?.label ?? hlSnapshot.styleCluster}` }]
            : []),
        ];

    const stages: FirewallStageDescriptor[] = [
      makeStage(1, 'message_source', '上游', 'upstream', true, [], []),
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
        [{ label: '黑名单', value: `${fw.blockedUsers.length} 人`, tone: fw.blockedUsers.length ? 'warn' : 'default' }],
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
        'social_media',
        '社交媒体解析',
        'inbound',
        inboundActive && fw.socialMediaEnabled,
        ['social_media_enabled'],
        [
          { label: '分享解析', value: fw.socialMediaEnabled ? '开启' : '关闭' },
          { label: '记忆摄取', value: fw.memoryIngestEnabled ? '开启' : '关闭' },
        ],
      ),
      makeStage(
        7,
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
        8,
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
        9,
        'memory_ingest',
        '记忆',
        'inbound',
        inboundActive && (fw.memoryIngestEnabled || fw.memoryRecallEnabled || fw.scheduledTaskAgentEnabled),
        ['memory_ingest_enabled', 'memory_auto_consolidate', 'memory_recall_enabled', 'scheduled_task_agent_enabled',
          ...(meta.scopeType === 'group' ? ['memory_private_recall_enabled'] : [])],
        (() => {
          const statBadges = this.runtime.getMemoryPipelineBadges(scopeId);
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
            ...(meta.scopeType === 'group' ? [{ label: '成员私聊召回', value: fw.memoryPrivateRecallEnabled ? '允许' : '关闭' }] : []),
            { label: '用户提醒', value: fw.scheduledTaskAgentEnabled ? '开启' : '关闭' },
            ...statBadges,
          ];
        })(),
      ),
      makeStage(
        10,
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
        11,
        'inbound_rewrite',
        '输入重写',
        'inbound',
        inboundActive && fw.inboundRewriteRules.length > 0,
        ['inbound_rewrite_rules'],
        [{ label: '重写规则', value: String(fw.inboundRewriteRules.length) }],
      ),
      makeStage(
        12,
        'humanlike',
        '拟人化',
        'inbound',
        humanlikeEnabled,
        ['enabled', 'bot_name', 'coalesce_window_ms', 'proactive_peek_enabled'],
        humanlikeBadges,
        humanlikeHasOverride,
      ),
      makeStage(
        13,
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
        14,
        'outbound_rewrite',
        '输出重写',
        'outbound',
        outboundActive && fw.outboundRewriteRules.length > 0,
        ['outbound_rewrite_rules'],
        [{ label: '重写规则', value: String(fw.outboundRewriteRules.length) }],
      ),
      makeStage(
        15,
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
        16,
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
        17,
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
      recentDecisions: this.runtime.firewall.getRecentDecisions(scopeId, 40),
    };
  }

  async updateFirewallScope(
    scopeId: string,
    patch: Record<string, unknown>,
  ): Promise<FirewallScopePipelineResponse> {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new BadRequestException('patch must be an object');
    }

    await this.runtime.mutateToml(current => {
      const nextConfig = { ...current };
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
      return nextConfig;
    });

    return this.getFirewallScopePipeline(scopeId);
  }

  async resetFirewallScopeOverride(scopeId: string): Promise<FirewallScopePipelineResponse> {
    if (scopeId === 'global') {
      throw new BadRequestException('Cannot reset global default firewall');
    }
    await this.runtime.mutateToml(current => {
      const nextConfig = { ...current };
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
      return nextConfig;
    });
    return this.getFirewallScopePipeline(scopeId);
  }

  simulateFirewallPipeline(input: FirewallPipelineSimulationRequest): FirewallPipelineSimulationResponse {
    const cfg = this.runtime.configService.get();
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
    const actorRole = this.runtime.permission.resolveRole({
      scopeId: effectiveScopeId,
      userId,
      privateSubType: input.privateSubType,
      sourceGroupId: input.sourceGroupId,
    });
    const actorBlocked = this.runtime.permission.isBlocked({
      scopeId: effectiveScopeId,
      userId,
      privateSubType: input.privateSubType,
      sourceGroupId: input.sourceGroupId,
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

    const inboundVerdict = this.runtime.firewall.inspectInbound(synthetic, now, {
      replyText: input.replyText,
      actorRole,
      actorBlocked,
      dryRun: true,
    });

    const effGroup = this.runtime.configService.getEffectiveGroupConfig(effectiveScopeId);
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
      stageId: 'humanlike',
      isFirewallStage: false,
      status: !inboundVerdict.allowed
        ? 'not_reached'
        : effectiveScopeId.startsWith('private:') || !effGroup.humanlike.enabled
          ? 'skipped'
          : 'pass',
      reason: !inboundVerdict.allowed
        ? 'blocked_upstream'
        : effectiveScopeId.startsWith('private:')
          ? 'private_bypass'
          : !effGroup.humanlike.enabled
            ? 'humanlike_disabled'
            : 'humanlike_active',
      durationMs: 0,
      ...(inboundVerdict.allowed && !effectiveScopeId.startsWith('private:') && effGroup.humanlike.enabled
        ? {
            detail: {
              botName: effGroup.humanlike.botName,
              proactivePeekEnabled: effGroup.humanlike.proactivePeekEnabled,
              coalesceWindowMs: effGroup.humanlike.coalesceWindowMs,
            },
          }
        : {}),
    });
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
      outboundVerdict = this.runtime.firewall.inspectOutbound({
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
}
