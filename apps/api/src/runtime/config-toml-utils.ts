import type { FirewallConfig, HumanlikeConfig } from '@susuro/core';

export function stripUndefined(value: unknown): unknown {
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

export function firewallConfigToTomlMap(fw?: Partial<FirewallConfig>): Record<string, unknown> {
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
    social_media_enabled: fw.socialMediaEnabled,
    memory_ingest_enabled: fw.memoryIngestEnabled,
    memory_auto_consolidate: fw.memoryAutoConsolidate,
    memory_recall_enabled: fw.memoryRecallEnabled,
    memory_private_recall_enabled: fw.memoryPrivateRecallEnabled,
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

export function humanlikeConfigToTomlMap(hl?: Partial<HumanlikeConfig>): Record<string, unknown> {
  if (!hl) return {};
  return stripUndefined({
    enabled: hl.enabled,
    coalesce_window_ms: hl.coalesceWindowMs,
    coalesce_max_wait_ms: hl.coalesceMaxWaitMs,
    typing_base_pause_ms: hl.typingBasePauseMs,
    typing_jitter_ratio: hl.typingJitterRatio,
    effort_bypass_enabled: hl.effortBypassEnabled,
    postprocess_enabled: hl.postprocessEnabled,
    strip_trailing_period: hl.stripTrailingPeriod,
    typo_rate: hl.typoRate,
    few_shot_enabled: hl.fewShotEnabled,
    few_shot_count: hl.fewShotCount,
    auto_reaction_percent: hl.autoReactionPercent,
    auto_reaction_cooldown_seconds: hl.autoReactionCooldownSeconds,
    busy_reaction_percent: hl.busyReactionPercent,
    repeat_percent: hl.repeatPercent,
    repeat_break_percent: hl.repeatBreakPercent,
    repeat_threshold: hl.repeatThreshold,
    repeat_window_seconds: hl.repeatWindowSeconds,
    proactive_peek_enabled: hl.proactivePeekEnabled,
    peek_heat_enter: hl.peekHeatEnter,
    peek_heat_exit: hl.peekHeatExit,
    proactive_daily_budget: hl.proactiveDailyBudget,
    proactive_cooldown_ms: hl.proactiveCooldownMs,
    decision_log_enabled: hl.decisionLogEnabled,
    timezone_offset_hours: hl.timezoneOffsetHours,
    bot_name: hl.botName,
  }) as Record<string, unknown>;
}
