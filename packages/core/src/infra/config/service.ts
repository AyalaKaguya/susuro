import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import {
  DEFAULT_ROLE_POLICIES,
  AcpModelTomlSchema,
  TomlConfigSchema,
  BrowserTomlSchema,
  SocialMediaTomlSchema,
  defaultBaseDirs,
  resolveBridgeSystemPrompt,
  toPlainObject,
  type AcpConfig,
  type AwarenessConfig,
  type BridgeConfig,
  type ChatCapabilities,
  type EffectiveGroupConfig,
  type FirewallConfig,
  type GroupOverrideConfig,
  type HumanlikeConfig,
  type LegacyRoleName,
  type PermissionsConfig,
  type RoleName,
  type RolePolicy,
  type RolePolicyPatch,
  type SandboxConfig,
  type SusuroConfig,
  type TomlConfig,
} from './schema.js';

interface ConfigServiceEvents {
  change: [config: SusuroConfig];
  error: [error: Error];
}

export interface ConfigServiceOptions {
  readonly configPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly baseDir?: string;
}

export function withAcpModelSettings(base: AcpConfig, settings: unknown): AcpConfig {
  const parsed = AcpModelTomlSchema.safeParse(settings);
  if (!parsed.success) throw new Error('Invalid ACP model settings');
  const input = parsed.data;
  const fallback = base.modelEnvFallback;
  return Object.freeze({
    ...base,
    model: input.model ?? fallback?.model,
    reasoningEffort: input.reasoning_effort ?? fallback?.reasoningEffort ?? 'medium',
    modelSettingSources: Object.freeze({
      model: input.model !== undefined ? 'susuro' : fallback?.model ? 'env' : undefined,
      reasoning_effort: input.reasoning_effort !== undefined ? 'susuro' : fallback?.reasoningEffort ? 'env' : undefined,
    } as const),
    modelProvider: input.model_provider,
    modelProviders: input.model_providers && Object.freeze(Object.fromEntries(
      Object.entries(input.model_providers).map(([id, provider]) => [id, Object.freeze(provider)]),
    )),
    inheritCodex: input.inherit_codex,
    openaiBaseUrl: input.openai_base_url,
    chatgptBaseUrl: input.chatgpt_base_url,
    modelContextWindow: input.model_context_window,
    modelAutoCompactTokenLimit: input.model_auto_compact_token_limit,
  });
}

function integer(key: string, raw: string, min: number, max: number): number {
  const value = /^[0-9]+$/u.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${key}`);
  }
  return value;
}

function ids(key: string, raw = ''): readonly number[] {
  const entries = raw.split(',').map(value => value.trim()).filter(Boolean);
  return Object.freeze([...new Set(entries.map(value => integer(key, value, 1, Number.MAX_SAFE_INTEGER)))]);
}

function csvList(raw = ''): readonly string[] {
  const entries = raw.split(',').map(value => value.trim()).filter(Boolean);
  return Object.freeze([...new Set(entries)]);
}

function booleanFlag(key: string, raw: string | undefined, fallback: '0' | '1'): boolean {
  const value = (raw ?? fallback).trim();
  if (value !== '0' && value !== '1') {
    throw new Error(`${key} must be 0 or 1`);
  }
  return value === '1';
}

function websocketUrl(key: string, raw: string | undefined): string {
  const url = raw ? URL.parse(raw) : null;
  if (!url || (url.protocol !== 'ws:' && url.protocol !== 'wss:') || url.username || url.password || url.hash) {
    throw new Error(`Invalid ${key}. Use a WebSocket URL and supply credentials separately.`);
  }
  return url.href;
}

function parseArgs(raw: string | undefined): readonly string[] {
  const trimmed = raw?.trim();
  if (!trimmed) return Object.freeze([]);
  if (trimmed.startsWith('[')) {
    const parsed: unknown = JSON.parse(trimmed);
    if (!Array.isArray(parsed) || parsed.some(item => typeof item !== 'string')) {
      throw new Error('ACP_AGENT_ARGS JSON array must contain strings only');
    }
    return Object.freeze([...parsed]);
  }
  return Object.freeze(trimmed.split(/\s+/u).filter(Boolean));
}

type TomlRolePolicyPatch = {
  can_trigger?: boolean;
  can_proactive_target?: boolean;
  sandbox_level?: RolePolicy['sandboxLevel'];
  allowed_tools?: readonly string[];
  allowed_mcp_servers?: readonly string[];
  max_requests_per_min?: number;
  tool_groups?: RolePolicy['toolGroups'];
  chat_capabilities?: {
    rich_outbound?: boolean;
    memory_access?: boolean;
    scheduled_tasks?: boolean;
    admin_actions?: boolean;
  };
};

function mergeChatCapabilities(
  base: ChatCapabilities,
  patch?: TomlRolePolicyPatch['chat_capabilities'] | Partial<ChatCapabilities>,
): ChatCapabilities {
  if (!patch) return base;
  const raw = patch as Record<string, boolean | undefined>;
  return Object.freeze({
    richOutbound: raw.richOutbound ?? raw.rich_outbound ?? base.richOutbound,
    memoryAccess: raw.memoryAccess ?? raw.memory_access ?? base.memoryAccess,
    scheduledTasks: raw.scheduledTasks ?? raw.scheduled_tasks ?? base.scheduledTasks,
    adminActions: raw.adminActions ?? raw.admin_actions ?? base.adminActions,
  });
}

function mergeRolePolicy(base: RolePolicy, patch?: TomlRolePolicyPatch): RolePolicy {
  if (!patch) return base;
  return Object.freeze({
    canTrigger: patch.can_trigger ?? base.canTrigger,
    canProactiveTarget: patch.can_proactive_target ?? base.canProactiveTarget,
    sandboxLevel: patch.sandbox_level ?? base.sandboxLevel,
    allowedTools: patch.allowed_tools ? Object.freeze([...patch.allowed_tools]) : base.allowedTools,
    allowedMcpServers: patch.allowed_mcp_servers ? Object.freeze([...patch.allowed_mcp_servers]) : base.allowedMcpServers,
    maxRequestsPerMin: patch.max_requests_per_min ?? base.maxRequestsPerMin,
    chatCapabilities: mergeChatCapabilities(base.chatCapabilities, patch.chat_capabilities),
    toolGroups: Object.freeze({ ...base.toolGroups, ...patch.tool_groups }),
  });
}

function toRolePolicyPatch(patch: TomlRolePolicyPatch): RolePolicyPatch {
  return {
    ...(patch.can_trigger !== undefined ? { canTrigger: patch.can_trigger } : {}),
    ...(patch.can_proactive_target !== undefined ? { canProactiveTarget: patch.can_proactive_target } : {}),
    ...(patch.sandbox_level !== undefined ? { sandboxLevel: patch.sandbox_level } : {}),
    ...(patch.allowed_tools !== undefined ? { allowedTools: Object.freeze([...patch.allowed_tools]) } : {}),
    ...(patch.allowed_mcp_servers !== undefined
      ? { allowedMcpServers: Object.freeze([...patch.allowed_mcp_servers]) }
      : {}),
    ...(patch.max_requests_per_min !== undefined ? { maxRequestsPerMin: patch.max_requests_per_min } : {}),
    ...(patch.tool_groups ? { toolGroups: Object.freeze({ ...patch.tool_groups }) } : {}),
    ...(patch.chat_capabilities
      ? {
          chatCapabilities: {
            ...(patch.chat_capabilities.rich_outbound !== undefined
              ? { richOutbound: patch.chat_capabilities.rich_outbound }
              : {}),
            ...(patch.chat_capabilities.memory_access !== undefined
              ? { memoryAccess: patch.chat_capabilities.memory_access }
              : {}),
            ...(patch.chat_capabilities.scheduled_tasks !== undefined
              ? { scheduledTasks: patch.chat_capabilities.scheduled_tasks }
              : {}),
            ...(patch.chat_capabilities.admin_actions !== undefined
              ? { adminActions: patch.chat_capabilities.admin_actions }
              : {}),
          },
        }
      : {}),
  };
}

function normalizeUserRolesMap(raw?: Readonly<Record<string, LegacyRoleName>>): {
  userRoles: Record<string, RoleName>;
  legacyBlockedUsers: number[];
} {
  const userRoles: Record<string, RoleName> = {};
  const blocked = new Set<number>();
  if (!raw) return { userRoles, legacyBlockedUsers: [] };
  for (const [uid, role] of Object.entries(raw)) {
    if (role === 'blocked') {
      const numeric = Number(uid);
      if (Number.isSafeInteger(numeric) && numeric > 0) blocked.add(numeric);
      continue;
    }
    if (role === 'superadmin' || role === 'admin') {
      userRoles[uid] = 'admin';
      continue;
    }
    if (role === 'stranger') {
      userRoles[uid] = 'stranger';
      continue;
    }
    // Legacy 'group_owner' | 'group_admin' | 'trusted' | 'member'
    userRoles[uid] = 'member';
  }
  return { userRoles, legacyBlockedUsers: [...blocked].sort((a, b) => a - b) };
}

function mapAwarenessSection(raw?: NonNullable<TomlConfig['awareness']>): Partial<AwarenessConfig> {
  if (!raw) return {};
  return {
    ...(raw.roster_ttl_ms !== undefined ? { rosterTtlMs: raw.roster_ttl_ms } : {}),
    ...(raw.activity_window_1m_ms !== undefined ? { activityWindow1mMs: raw.activity_window_1m_ms } : {}),
    ...(raw.activity_window_5m_ms !== undefined ? { activityWindow5mMs: raw.activity_window_5m_ms } : {}),
    ...(raw.activity_window_15m_ms !== undefined ? { activityWindow15mMs: raw.activity_window_15m_ms } : {}),
    ...(raw.flood_msgs_per_min !== undefined ? { floodMsgsPerMin: raw.flood_msgs_per_min } : {}),
    ...(raw.max_reply_chain_depth !== undefined ? { maxReplyChainDepth: raw.max_reply_chain_depth } : {}),
    ...(raw.follow_up_window_ms !== undefined ? { followUpWindowMs: raw.follow_up_window_ms } : {}),
    ...(raw.follow_up_cooldown_ms !== undefined ? { followUpCooldownMs: raw.follow_up_cooldown_ms } : {}),
    ...(raw.ambient_enabled !== undefined ? { ambientEnabled: raw.ambient_enabled } : {}),
    ...(raw.ambient_cooldown_ms !== undefined ? { ambientCooldownMs: raw.ambient_cooldown_ms } : {}),
    ...(raw.ambient_max_per_10m !== undefined ? { ambientMaxPer10m: raw.ambient_max_per_10m } : {}),
    ...(raw.ambient_keywords !== undefined ? { ambientKeywords: Object.freeze([...raw.ambient_keywords]) } : {}),
    ...(raw.wake_words !== undefined ? { wakeWords: Object.freeze([...raw.wake_words]) } : {}),
    ...(raw.persona_wake_words !== undefined
      ? { personaWakeWords: Object.freeze(raw.persona_wake_words.map(entry => Object.freeze(entry))) }
      : {}),
  };
}

function mapHumanlikeSection(raw?: NonNullable<TomlConfig['humanlike']>): Partial<HumanlikeConfig> {
  if (!raw) return {};
  return {
    ...(raw.enabled !== undefined ? { enabled: raw.enabled } : {}),
    ...(raw.coalesce_window_ms !== undefined ? { coalesceWindowMs: raw.coalesce_window_ms } : {}),
    ...(raw.coalesce_max_wait_ms !== undefined ? { coalesceMaxWaitMs: raw.coalesce_max_wait_ms } : {}),
    ...(raw.typing_base_pause_ms !== undefined ? { typingBasePauseMs: raw.typing_base_pause_ms } : {}),
    ...(raw.typing_jitter_ratio !== undefined ? { typingJitterRatio: raw.typing_jitter_ratio } : {}),
    ...(raw.effort_bypass_enabled !== undefined ? { effortBypassEnabled: raw.effort_bypass_enabled } : {}),
    ...(raw.postprocess_enabled !== undefined ? { postprocessEnabled: raw.postprocess_enabled } : {}),
    ...(raw.strip_trailing_period !== undefined ? { stripTrailingPeriod: raw.strip_trailing_period } : {}),
    ...(raw.typo_rate !== undefined ? { typoRate: raw.typo_rate } : {}),
    ...(raw.few_shot_enabled !== undefined ? { fewShotEnabled: raw.few_shot_enabled } : {}),
    ...(raw.few_shot_count !== undefined ? { fewShotCount: raw.few_shot_count } : {}),
    ...(raw.auto_reaction_percent !== undefined ? { autoReactionPercent: raw.auto_reaction_percent } : {}),
    ...(raw.auto_reaction_cooldown_seconds !== undefined ? { autoReactionCooldownSeconds: raw.auto_reaction_cooldown_seconds } : {}),
    ...(raw.busy_reaction_percent !== undefined ? { busyReactionPercent: raw.busy_reaction_percent } : {}),
    ...(raw.repeat_percent !== undefined ? { repeatPercent: raw.repeat_percent } : {}),
    ...(raw.repeat_break_percent !== undefined ? { repeatBreakPercent: raw.repeat_break_percent } : {}),
    ...(raw.repeat_threshold !== undefined ? { repeatThreshold: raw.repeat_threshold } : {}),
    ...(raw.repeat_window_seconds !== undefined ? { repeatWindowSeconds: raw.repeat_window_seconds } : {}),
    ...(raw.proactive_peek_enabled !== undefined ? { proactivePeekEnabled: raw.proactive_peek_enabled } : {}),
    ...(raw.peek_heat_enter !== undefined ? { peekHeatEnter: raw.peek_heat_enter } : {}),
    ...(raw.peek_heat_exit !== undefined ? { peekHeatExit: raw.peek_heat_exit } : {}),
    ...(raw.proactive_daily_budget !== undefined ? { proactiveDailyBudget: raw.proactive_daily_budget } : {}),
    ...(raw.proactive_cooldown_ms !== undefined ? { proactiveCooldownMs: raw.proactive_cooldown_ms } : {}),
    ...(raw.decision_log_enabled !== undefined ? { decisionLogEnabled: raw.decision_log_enabled } : {}),
    ...(raw.timezone_offset_hours !== undefined ? { timezoneOffsetHours: raw.timezone_offset_hours } : {}),
    ...(raw.bot_name !== undefined ? { botName: raw.bot_name } : {}),
  };
}

function mapSandboxSection(raw?: NonNullable<TomlConfig['sandbox']>): Partial<Omit<SandboxConfig, 'rootDir'>> {
  if (!raw) return {};
  return {
    ...(raw.executor !== undefined ? { executor: raw.executor } : {}),
    ...(raw.max_workspace_bytes !== undefined ? { maxWorkspaceBytes: raw.max_workspace_bytes } : {}),
    ...(raw.max_workspace_files !== undefined ? { maxWorkspaceFiles: raw.max_workspace_files } : {}),
    ...(raw.exec_timeout_ms !== undefined ? { execTimeoutMs: raw.exec_timeout_ms } : {}),
    ...(raw.max_output_bytes !== undefined ? { maxOutputBytes: raw.max_output_bytes } : {}),
    ...(raw.network_enabled !== undefined ? { networkEnabled: raw.network_enabled } : {}),
    ...(raw.docker_image !== undefined ? { dockerImage: raw.docker_image } : {}),
    ...(raw.cleanup_enabled !== undefined ? { cleanupEnabled: raw.cleanup_enabled } : {}),
    ...(raw.file_retention_days !== undefined ? { fileRetentionDays: raw.file_retention_days } : {}),
    ...(raw.cleanup_interval_days !== undefined ? { cleanupIntervalDays: raw.cleanup_interval_days } : {}),
  };
}

function mapFirewallSection(raw?: NonNullable<TomlConfig['firewall']>): Partial<FirewallConfig> {
  if (!raw) return {};
  return {
    ...(raw.enabled !== undefined ? { enabled: raw.enabled } : {}),
    ...(raw.inbound_enabled !== undefined ? { inboundEnabled: raw.inbound_enabled } : {}),
    ...(raw.outbound_enabled !== undefined ? { outboundEnabled: raw.outbound_enabled } : {}),
    ...(raw.allowed_groups !== undefined ? { allowedGroups: Object.freeze([...raw.allowed_groups]) } : {}),
    ...(raw.allow_private !== undefined ? { allowPrivate: raw.allow_private } : {}),
    ...(raw.allow_friend_private !== undefined ? { allowFriendPrivate: raw.allow_friend_private } : {}),
    ...(raw.allow_group_temp_private !== undefined ? { allowGroupTempPrivate: raw.allow_group_temp_private } : {}),
    ...(raw.allow_stranger_private !== undefined ? { allowStrangerPrivate: raw.allow_stranger_private } : {}),
    ...(raw.private_allowed_groups !== undefined
      ? { privateAllowedGroups: Object.freeze([...raw.private_allowed_groups]) }
      : {}),
    ...(raw.private_allowed_users !== undefined
      ? { privateAllowedUsers: Object.freeze([...raw.private_allowed_users]) }
      : {}),
    ...(raw.private_blocked_users !== undefined
      ? { privateBlockedUsers: Object.freeze([...raw.private_blocked_users]) }
      : {}),
    ...(raw.blocked_groups !== undefined ? { blockedGroups: Object.freeze([...raw.blocked_groups]) } : {}),
    ...(raw.blocked_users !== undefined ? { blockedUsers: Object.freeze([...raw.blocked_users]) } : {}),
    ...(raw.max_inbound_chars !== undefined ? { maxInboundChars: raw.max_inbound_chars } : {}),
    ...(raw.inbound_oversize_action !== undefined ? { inboundOversizeAction: raw.inbound_oversize_action } : {}),
    ...(raw.max_inbound_mentions !== undefined ? { maxInboundMentions: raw.max_inbound_mentions } : {}),
    ...(raw.block_inbound_forward !== undefined ? { blockInboundForward: raw.block_inbound_forward } : {}),
    ...(raw.inbound_dedup_window_ms !== undefined ? { inboundDedupWindowMs: raw.inbound_dedup_window_ms } : {}),
    ...(raw.inbound_max_per_minute !== undefined ? { inboundMaxPerMinute: raw.inbound_max_per_minute } : {}),
    ...(raw.validate_reply_content !== undefined ? { validateReplyContent: raw.validate_reply_content } : {}),
    ...(raw.builtin_prompt_injection_guard !== undefined
      ? { builtinPromptInjectionGuard: raw.builtin_prompt_injection_guard }
      : {}),
    ...(raw.prompt_injection_action !== undefined ? { promptInjectionAction: raw.prompt_injection_action } : {}),
    ...(raw.inbound_deny_patterns !== undefined
      ? { inboundDenyPatterns: Object.freeze([...raw.inbound_deny_patterns]) }
      : {}),
    ...(raw.semantic_enabled !== undefined ? { semanticEnabled: raw.semantic_enabled } : {}),
    ...(raw.semantic_text_enabled !== undefined ? { semanticTextEnabled: raw.semantic_text_enabled } : {}),
    ...(raw.semantic_image_enabled !== undefined ? { semanticImageEnabled: raw.semantic_image_enabled } : {}),
    ...(raw.semantic_action !== undefined ? { semanticAction: raw.semantic_action } : {}),
    ...(raw.semantic_deny_topics !== undefined
      ? { semanticDenyTopics: Object.freeze([...raw.semantic_deny_topics]) }
      : {}),
    ...(raw.block_inbound_images !== undefined ? { blockInboundImages: raw.block_inbound_images } : {}),
    ...(raw.max_inbound_images !== undefined ? { maxInboundImages: raw.max_inbound_images } : {}),
    ...(raw.max_event_skew_sec !== undefined ? { maxEventSkewSec: raw.max_event_skew_sec } : {}),
    ...(raw.allowed_time_windows !== undefined
      ? { allowedTimeWindows: Object.freeze([...raw.allowed_time_windows]) }
      : {}),
    ...(raw.allowed_inbound_kinds !== undefined
      ? { allowedInboundKinds: Object.freeze([...raw.allowed_inbound_kinds]) }
      : {}),
    ...(raw.social_media_enabled !== undefined ? { socialMediaEnabled: raw.social_media_enabled } : {}),
    ...(raw.memory_ingest_enabled !== undefined ? { memoryIngestEnabled: raw.memory_ingest_enabled } : {}),
    ...(raw.memory_auto_consolidate !== undefined ? { memoryAutoConsolidate: raw.memory_auto_consolidate } : {}),
    ...(raw.memory_recall_enabled !== undefined ? { memoryRecallEnabled: raw.memory_recall_enabled } : {}),
    ...(raw.memory_private_recall_enabled !== undefined ? { memoryPrivateRecallEnabled: raw.memory_private_recall_enabled } : {}),
    ...(raw.scheduled_task_agent_enabled !== undefined ? { scheduledTaskAgentEnabled: raw.scheduled_task_agent_enabled } : {}),
    ...(raw.group_prompt_enabled !== undefined ? { groupPromptEnabled: raw.group_prompt_enabled } : {}),
    ...(raw.group_prompt !== undefined ? { groupPrompt: raw.group_prompt } : {}),
    ...(raw.inbound_rewrite_rules !== undefined
      ? { inboundRewriteRules: Object.freeze(raw.inbound_rewrite_rules.map(rule => Object.freeze(rule))) }
      : {}),
    ...(raw.max_outbound_chars !== undefined ? { maxOutboundChars: raw.max_outbound_chars } : {}),
    ...(raw.max_outbound_per_minute !== undefined ? { maxOutboundPerMinute: raw.max_outbound_per_minute } : {}),
    ...(raw.outbound_dedup_window_ms !== undefined ? { outboundDedupWindowMs: raw.outbound_dedup_window_ms } : {}),
    ...(raw.allow_outbound_at_all !== undefined ? { allowOutboundAtAll: raw.allow_outbound_at_all } : {}),
    ...(raw.block_outbound_urls !== undefined ? { blockOutboundUrls: raw.block_outbound_urls } : {}),
    ...(raw.builtin_dlp_guard !== undefined ? { builtinDlpGuard: raw.builtin_dlp_guard } : {}),
    ...(raw.dlp_action !== undefined ? { dlpAction: raw.dlp_action } : {}),
    ...(raw.outbound_deny_patterns !== undefined
      ? { outboundDenyPatterns: Object.freeze([...raw.outbound_deny_patterns]) }
      : {}),
    ...(raw.allowed_outbound_actions !== undefined
      ? { allowedOutboundActions: Object.freeze([...raw.allowed_outbound_actions]) }
      : {}),
    ...(raw.outbound_allowed_time_windows !== undefined
      ? { outboundAllowedTimeWindows: Object.freeze([...raw.outbound_allowed_time_windows]) }
      : {}),
    ...(raw.outbound_semantic_enabled !== undefined
      ? { outboundSemanticEnabled: raw.outbound_semantic_enabled }
      : {}),
    ...(raw.outbound_semantic_action !== undefined
      ? { outboundSemanticAction: raw.outbound_semantic_action }
      : {}),
    ...(raw.outbound_semantic_deny_topics !== undefined
      ? { outboundSemanticDenyTopics: Object.freeze([...raw.outbound_semantic_deny_topics]) }
      : {}),
    ...(raw.outbound_context_window_size !== undefined
      ? { outboundContextWindowSize: raw.outbound_context_window_size }
      : {}),
    ...(raw.outbound_rewrite_rules !== undefined
      ? { outboundRewriteRules: Object.freeze(raw.outbound_rewrite_rules.map(rule => Object.freeze(rule))) }
      : {}),
    ...(raw.outbound_trim_whitespace !== undefined ? { outboundTrimWhitespace: raw.outbound_trim_whitespace } : {}),
    ...(raw.outbound_drop_empty !== undefined ? { outboundDropEmpty: raw.outbound_drop_empty } : {}),
  };
}

/**
 * Parse and combine susuro.toml + .env environment overrides into a validated SusuroConfig.
 */
export function buildSusuroConfig(options: ConfigServiceOptions = {}): SusuroConfig {
  const env = options.env ?? process.env;
  const baseDir = path.resolve(options.baseDir ?? process.cwd());
  const defaults = defaultBaseDirs(baseDir);
  const configPath = options.configPath
    ? path.resolve(options.configPath)
    : path.resolve(baseDir, env.SUSURO_CONFIG?.trim() || 'susuro.toml');

  let toml: TomlConfig = {};
  if (existsSync(configPath)) {
    const rawToml = readFileSync(configPath, 'utf8');
    try {
      const parsed = rawToml.trim() ? toPlainObject(parseToml(rawToml)) : {};
      toml = TomlConfigSchema.parse(parsed);
    } catch {
      throw new Error('Invalid susuro.toml configuration');
    }
  }

  if (env.ONEBOT_MODE && env.ONEBOT_MODE !== 'client') {
    throw new Error('ONEBOT_MODE must be client');
  }

  const groupIds = toml.qq?.group_ids !== undefined
    ? Object.freeze([...new Set(toml.qq.group_ids)])
    : env.QQ_GROUP_IDS !== undefined
      ? ids('QQ_GROUP_IDS', env.QQ_GROUP_IDS)
      : Object.freeze([]);
  const readOnlyGroupIds = (() => {
    if (toml.qq?.read_only_group_ids !== undefined) {
      return Object.freeze([...new Set(toml.qq.read_only_group_ids)].filter(id => groupIds.includes(id)));
    }
    if (env.QQ_READ_ONLY_GROUP_IDS !== undefined) {
      const envRo = ids('QQ_READ_ONLY_GROUP_IDS', env.QQ_READ_ONLY_GROUP_IDS);
      if (toml.qq?.group_ids !== undefined) {
        return Object.freeze(envRo.filter(id => groupIds.includes(id)));
      }
      if (envRo.some(id => !groupIds.includes(id))) {
        throw new Error('QQ_READ_ONLY_GROUP_IDS must be listed in QQ_GROUP_IDS');
      }
      return envRo;
    }
    return Object.freeze([]);
  })();

  const accessToken = env.ONEBOT_ACCESS_TOKEN?.trim() || undefined;
  if (accessToken && !/^[\x21-\x7e]+$/u.test(accessToken)) {
    throw new Error('Invalid ONEBOT_ACCESS_TOKEN');
  }

  const pokeAction = env.ONEBOT_POKE_ACTION ?? toml.qq?.poke_action ?? 'send_poke';
  if (pokeAction !== 'send_poke' && pokeAction !== 'group_poke') {
    throw new Error('Invalid ONEBOT_POKE_ACTION');
  }

  const botId = env.QQ_BOT_ID !== undefined
    ? integer('QQ_BOT_ID', env.QQ_BOT_ID, 1, Number.MAX_SAFE_INTEGER)
    : toml.qq?.bot_id ?? integer('QQ_BOT_ID', '', 1, Number.MAX_SAFE_INTEGER);

  const privateEnabled = toml.qq?.private_enabled !== undefined
    ? toml.qq.private_enabled
    : env.QQ_PRIVATE_ENABLED !== undefined
      ? booleanFlag('QQ_PRIVATE_ENABLED', env.QQ_PRIVATE_ENABLED, '0')
      : false;

  const highPrivilegeIds = env.HIGH_PRIV_QQ_SET !== undefined
    ? ids('HIGH_PRIV_QQ_SET', env.HIGH_PRIV_QQ_SET)
    : Object.freeze([...new Set(toml.qq?.high_priv_qq_set ?? [])]);

  const preset = (env.ACP_AGENT_PRESET ?? toml.acp?.preset ?? 'codex').trim();
  if (preset !== 'codex' && preset !== 'custom') {
    throw new Error('ACP_AGENT_PRESET must be codex or custom');
  }

  const command = env.ACP_AGENT_COMMAND?.trim() || toml.acp?.command;
  if (preset === 'custom' && !command) {
    throw new Error('ACP_AGENT_COMMAND is required when ACP_AGENT_PRESET=custom');
  }

  const effort = AcpModelTomlSchema.shape.reasoning_effort.safeParse(env.ACP_CODEX_REASONING_EFFORT?.trim());
  if (!effort.success) throw new Error('Invalid ACP_CODEX_REASONING_EFFORT');
  const reasoningEffort = effort.data;

  const sandboxMode = (env.ACP_CODEX_SANDBOX_MODE ?? toml.acp?.sandbox_mode ?? 'read-only').trim();
  if (sandboxMode !== 'read-only' && sandboxMode !== 'workspace-write') {
    throw new Error('ACP_CODEX_SANDBOX_MODE must be read-only or workspace-write');
  }

  const asyncMode = (env.ACP_ASYNC_MODE ?? toml.bridge?.async_mode ?? 'tool').trim();
  if (asyncMode !== 'tool' && asyncMode !== 'turn') {
    throw new Error('ACP_ASYNC_MODE must be tool or turn');
  }

  const allowedTools = env.ACP_ALLOWED_TOOLS !== undefined
    ? csvList(env.ACP_ALLOWED_TOOLS)
    : Object.freeze([...new Set(toml.acp?.allowed_tools ?? [])]);
  const allowedMcpServers = env.ACP_ALLOWED_MCP_SERVERS !== undefined
    ? csvList(env.ACP_ALLOWED_MCP_SERVERS)
    : Object.freeze([...new Set(toml.acp?.allowed_mcp_servers ?? [])]);

  const roleNames: RoleName[] = ['admin', 'member', 'stranger'];
  const roles = {} as Record<RoleName, RolePolicy>;
  for (const roleName of roleNames) {
    let policy = DEFAULT_ROLE_POLICIES[roleName];
    if (roleName === 'admin' && toml.permissions?.roles?.superadmin) {
      policy = mergeRolePolicy(policy, toml.permissions.roles.superadmin);
    }
    policy = mergeRolePolicy(policy, toml.permissions?.roles?.[roleName]);
    roles[roleName] = policy;
  }

  const awareness: AwarenessConfig = Object.freeze({
    rosterTtlMs: 600_000,
    activityWindow1mMs: 60_000,
    activityWindow5mMs: 300_000,
    activityWindow15mMs: 900_000,
    floodMsgsPerMin: 25,
    maxReplyChainDepth: 5,
    followUpWindowMs: 45_000,
    followUpCooldownMs: 15_000,
    ambientEnabled: false,
    ambientCooldownMs: 120_000,
    ambientMaxPer10m: 3,
    ambientKeywords: Object.freeze([]),
    wakeWords: Object.freeze(['苏苏洛', 'susuro']),
    personaWakeWords: Object.freeze([]),
    ...mapAwarenessSection(toml.awareness),
  });

  const humanlike: HumanlikeConfig = Object.freeze({
    enabled: false,
    coalesceWindowMs: 2800,
    coalesceMaxWaitMs: 6000,
    typingBasePauseMs: 2400,
    typingJitterRatio: 0.35,
    effortBypassEnabled: true,
    postprocessEnabled: true,
    stripTrailingPeriod: true,
    typoRate: 0.02,
    fewShotEnabled: true,
    fewShotCount: 6,
    autoReactionPercent: 20,
    autoReactionCooldownSeconds: 60,
    busyReactionPercent: 20,
    repeatPercent: 50,
    repeatBreakPercent: 50,
    repeatThreshold: 3,
    repeatWindowSeconds: 60,
    proactivePeekEnabled: false,
    peekHeatEnter: 8,
    peekHeatExit: 4,
    proactiveDailyBudget: 6,
    proactiveCooldownMs: 1_800_000,
    decisionLogEnabled: true,
    timezoneOffsetHours: 8,
    botName: '苏苏洛',
    ...mapHumanlikeSection(toml.humanlike),
  });

  const sandbox: SandboxConfig = Object.freeze({
    rootDir: path.resolve(baseDir, toml.sandbox?.root_dir ?? defaults.sandboxRootDir),
    executor: toml.sandbox?.executor ?? 'none',
    maxWorkspaceBytes: 268_435_456,
    maxWorkspaceFiles: 500,
    execTimeoutMs: 10_000,
    maxOutputBytes: 65_536,
    networkEnabled: false,
    dockerImage: 'node:24-alpine',
    cleanupEnabled: true,
    fileRetentionDays: 7,
    cleanupIntervalDays: 7,
    ...mapSandboxSection(toml.sandbox),
  });

  const firewall: FirewallConfig = Object.freeze({
    enabled: true,
    inboundEnabled: true,
    outboundEnabled: true,
    allowedGroups: Object.freeze([]),
    allowPrivate: true,
    allowFriendPrivate: true,
    allowGroupTempPrivate: false,
    allowStrangerPrivate: false,
    privateAllowedGroups: Object.freeze([]),
    privateAllowedUsers: Object.freeze([]),
    privateBlockedUsers: Object.freeze([]),
    blockedGroups: Object.freeze([]),
    blockedUsers: Object.freeze([]),
    maxInboundChars: 2000,
    inboundOversizeAction: 'truncate',
    maxInboundMentions: 10,
    blockInboundForward: false,
    inboundDedupWindowMs: 5000,
    inboundMaxPerMinute: 0,
    validateReplyContent: true,
    builtinPromptInjectionGuard: true,
    promptInjectionAction: 'block',
    inboundDenyPatterns: Object.freeze([]),
    semanticEnabled: true,
    semanticTextEnabled: true,
    semanticImageEnabled: true,
    semanticAction: 'flag',
    semanticDenyTopics: Object.freeze([]),
    blockInboundImages: false,
    maxInboundImages: 12,
    maxEventSkewSec: 0,
    allowedTimeWindows: Object.freeze([]),
    allowedInboundKinds: Object.freeze(['message', 'recall', 'poke'] as const),
    socialMediaEnabled: true,
    memoryIngestEnabled: true,
    memoryAutoConsolidate: false,
    memoryRecallEnabled: true,
    memoryPrivateRecallEnabled: false,
    scheduledTaskAgentEnabled: false,
    groupPromptEnabled: true,
    groupPrompt: '',
    inboundRewriteRules: Object.freeze([]),
    maxOutboundChars: 4000,
    maxOutboundPerMinute: 12,
    outboundDedupWindowMs: 10_000,
    allowOutboundAtAll: false,
    blockOutboundUrls: false,
    builtinDlpGuard: true,
    dlpAction: 'block',
    outboundDenyPatterns: Object.freeze([]),
    allowedOutboundActions: Object.freeze([
      'send_group_msg',
      'send_private_msg',
      'send_custom_face',
      'send_poke',
      'group_poke',
      'set_msg_emoji_like',
      'send_group_forward_msg',
      'send_private_forward_msg',
      'upload_group_file',
      'upload_private_file',
    ]),
    outboundAllowedTimeWindows: Object.freeze([]),
    outboundSemanticEnabled: true,
    outboundSemanticAction: 'block',
    outboundSemanticDenyTopics: Object.freeze([]),
    outboundContextWindowSize: 4,
    outboundRewriteRules: Object.freeze([]),
    outboundTrimWhitespace: false,
    outboundDropEmpty: false,
    ...mapFirewallSection(toml.firewall),
  });

  const rootNormalizedUsers = normalizeUserRolesMap(toml.permissions?.user_roles);
  const permissions: PermissionsConfig = Object.freeze({
    auditEnabled: toml.permissions?.audit_enabled ?? true,
    auditDir: path.resolve(baseDir, toml.permissions?.audit_dir ?? defaults.auditDir),
    rateLimit: Object.freeze({
      userPerMinute: toml.permissions?.rate_limit?.user_per_minute ?? 8,
      groupPerMinute: toml.permissions?.rate_limit?.group_per_minute ?? 24,
      adminExempt: toml.permissions?.rate_limit?.admin_exempt
        ?? toml.permissions?.rate_limit?.superadmin_exempt
        ?? true,
    }),
    roles: Object.freeze(roles),
    userRoles: Object.freeze(rootNormalizedUsers.userRoles),
    legacyBlockedUsers: Object.freeze(rootNormalizedUsers.legacyBlockedUsers),
  });

  const groups: Record<string, GroupOverrideConfig> = {};
  if (toml.groups) {
    for (const [scopeKey, rawGroup] of Object.entries(toml.groups)) {
      const groupRoles: Partial<Record<RoleName, RolePolicyPatch>> = {};
      if (rawGroup.permissions?.roles) {
        if (rawGroup.permissions.roles.superadmin) {
          groupRoles.admin = toRolePolicyPatch(rawGroup.permissions.roles.superadmin);
        }
        for (const roleName of roleNames) {
          const patch = rawGroup.permissions.roles[roleName];
          if (patch) {
            groupRoles[roleName] = toRolePolicyPatch(patch);
          }
        }
      }
      const groupNormalizedUsers = normalizeUserRolesMap(rawGroup.permissions?.user_roles);

      groups[scopeKey] = Object.freeze({
        ...(rawGroup.read_only !== undefined ? { readOnly: rawGroup.read_only } : {}),
        ...(rawGroup.persona !== undefined ? { persona: rawGroup.persona } : {}),
        ...(rawGroup.awareness ? { awareness: mapAwarenessSection(rawGroup.awareness) } : {}),
        ...(rawGroup.humanlike ? { humanlike: mapHumanlikeSection(rawGroup.humanlike) } : {}),
        ...(rawGroup.permissions
          ? {
              permissions: Object.freeze({
                ...(rawGroup.permissions.rate_limit
                  ? {
                      rateLimit: {
                        ...(rawGroup.permissions.rate_limit.user_per_minute !== undefined
                          ? { userPerMinute: rawGroup.permissions.rate_limit.user_per_minute }
                          : {}),
                        ...(rawGroup.permissions.rate_limit.group_per_minute !== undefined
                          ? { groupPerMinute: rawGroup.permissions.rate_limit.group_per_minute }
                          : {}),
                        ...((rawGroup.permissions.rate_limit.admin_exempt ?? rawGroup.permissions.rate_limit.superadmin_exempt) !== undefined
                          ? {
                              adminExempt:
                                rawGroup.permissions.rate_limit.admin_exempt
                                ?? rawGroup.permissions.rate_limit.superadmin_exempt,
                            }
                          : {}),
                      },
                    }
                  : {}),
                ...(Object.keys(groupRoles).length > 0 ? { roles: Object.freeze(groupRoles) } : {}),
                ...(Object.keys(groupNormalizedUsers.userRoles).length > 0
                  ? { userRoles: Object.freeze(groupNormalizedUsers.userRoles) }
                  : {}),
                ...(groupNormalizedUsers.legacyBlockedUsers.length > 0
                  ? { legacyBlockedUsers: Object.freeze(groupNormalizedUsers.legacyBlockedUsers) }
                  : {}),
              }),
            }
          : {}),
        ...(rawGroup.sandbox ? { sandbox: mapSandboxSection(rawGroup.sandbox) } : {}),
        ...(rawGroup.firewall ? { firewall: mapFirewallSection(rawGroup.firewall) } : {}),
        ...(rawGroup.acp
          ? {
              acp: Object.freeze({
                ...(rawGroup.acp.model !== undefined ? { model: rawGroup.acp.model } : {}),
                ...(rawGroup.acp.reasoning_effort !== undefined
                  ? { reasoningEffort: rawGroup.acp.reasoning_effort }
                  : {}),
                ...(rawGroup.acp.allowed_tools !== undefined
                  ? { allowedTools: Object.freeze([...rawGroup.acp.allowed_tools]) }
                  : {}),
                ...(rawGroup.acp.allowed_mcp_servers !== undefined
                  ? { allowedMcpServers: Object.freeze([...rawGroup.acp.allowed_mcp_servers]) }
                  : {}),
              }),
            }
          : {}),
      });
    }
  }

  return Object.freeze({
    qq: Object.freeze({
      url: websocketUrl('ONEBOT_URL', env.ONEBOT_URL ?? toml.qq?.url),
      eventUrl: (env.ONEBOT_EVENT_URL ?? toml.qq?.event_url)
        ? websocketUrl('ONEBOT_EVENT_URL', env.ONEBOT_EVENT_URL ?? toml.qq?.event_url)
        : undefined,
      accessToken,
      botId,
      groupIds,
      readOnlyGroupIds,
      highPrivilegeIds,
      privateEnabled,
      reconnectMs: env.ONEBOT_RECONNECT_MS !== undefined
        ? integer('ONEBOT_RECONNECT_MS', env.ONEBOT_RECONNECT_MS, 250, 60_000)
        : (toml.qq?.reconnect_ms ?? 1500),
      actionTimeoutMs: env.ONEBOT_ACTION_TIMEOUT_MS !== undefined
        ? integer('ONEBOT_ACTION_TIMEOUT_MS', env.ONEBOT_ACTION_TIMEOUT_MS, 100, 30_000)
        : (toml.qq?.action_timeout_ms ?? 3000),
      pokeAction,
    }),
    acp: withAcpModelSettings({
      preset,
      command,
      args: env.ACP_AGENT_ARGS !== undefined
        ? parseArgs(env.ACP_AGENT_ARGS)
        : Object.freeze([...(toml.acp?.args ?? [])]),
      cwd: path.resolve(baseDir, env.ACP_CWD?.trim() || toml.acp?.cwd || defaults.cwd),
      codexSourceHome: path.resolve(baseDir, env.ACP_CODEX_SOURCE_HOME?.trim() || toml.acp?.codex_source_home || defaults.codexSourceHome),
      codexIsolatedHome: path.resolve(baseDir, env.ACP_CODEX_HOME?.trim() || toml.acp?.codex_isolated_home || defaults.codexIsolatedHome),
      codexPath: env.ACP_CODEX_PATH?.trim() || toml.acp?.codex_path,
      globalSkills: Object.freeze([...new Set(toml.acp?.global_skills ?? [])]),
      modelEnvFallback: Object.freeze({ model: env.ACP_MODEL?.trim() || undefined, reasoningEffort }),
      reasoningEffort: 'medium',
      sandboxMode,
      initialMode: env.ACP_INITIAL_MODE?.trim() || toml.acp?.initial_mode || 'read-only',
      allowedTools,
      allowedMcpServers,
      requestTimeoutMs: env.ACP_REQUEST_TIMEOUT_MS !== undefined
        ? integer('ACP_REQUEST_TIMEOUT_MS', env.ACP_REQUEST_TIMEOUT_MS, 5000, 1_800_000)
        : (toml.acp?.request_timeout_ms ?? 120_000),
    }, Object.fromEntries(Object.keys(AcpModelTomlSchema.shape).flatMap(key => {
      const value = toml.acp?.[key as keyof typeof AcpModelTomlSchema.shape];
      return value === undefined ? [] : [[key, value]];
    }))),
    gatewayModels: Object.freeze(toml.gateway_models ?? {}),
    browser: Object.freeze(toml.browser ?? BrowserTomlSchema.parse({})),
    socialMedia: Object.freeze(toml.social_media ?? SocialMediaTomlSchema.parse({})),
    bridge: Object.freeze({
      systemPrompt: env.ACP_SYSTEM_PROMPT?.trim() || resolveBridgeSystemPrompt(toml.bridge?.system_prompt),
      contextMaxMessages: env.ACP_CONTEXT_MAX_MESSAGES !== undefined
        ? integer('ACP_CONTEXT_MAX_MESSAGES', env.ACP_CONTEXT_MAX_MESSAGES, 1, 200)
        : (toml.bridge?.context_max_messages ?? 20),
      contextMaxChars: env.ACP_CONTEXT_MAX_CHARS !== undefined
        ? integer('ACP_CONTEXT_MAX_CHARS', env.ACP_CONTEXT_MAX_CHARS, 500, 100_000)
        : (toml.bridge?.context_max_chars ?? 6000),
      contextWindowMs: env.ACP_CONTEXT_WINDOW_MS !== undefined
        ? integer('ACP_CONTEXT_WINDOW_MS', env.ACP_CONTEXT_WINDOW_MS, 0, 30 * 86_400_000)
        : (toml.bridge?.context_window_ms ?? 0),
      privateContextWindowMs: env.ACP_PRIVATE_CONTEXT_WINDOW_MS !== undefined
        ? integer('ACP_PRIVATE_CONTEXT_WINDOW_MS', env.ACP_PRIVATE_CONTEXT_WINDOW_MS, 0, 30 * 86_400_000)
        : (toml.bridge?.private_context_window_ms ?? 172_800_000),
      privateContextMaxMessages: env.ACP_PRIVATE_CONTEXT_MAX_MESSAGES !== undefined
        ? integer('ACP_PRIVATE_CONTEXT_MAX_MESSAGES', env.ACP_PRIVATE_CONTEXT_MAX_MESSAGES, 1, 200)
        : (toml.bridge?.private_context_max_messages ?? 40),
      privateContextMinMessages: env.ACP_PRIVATE_CONTEXT_MIN_MESSAGES !== undefined
        ? integer('ACP_PRIVATE_CONTEXT_MIN_MESSAGES', env.ACP_PRIVATE_CONTEXT_MIN_MESSAGES, 0, 200)
        : (toml.bridge?.private_context_min_messages ?? 12),
      privateContextMaxChars: env.ACP_PRIVATE_CONTEXT_MAX_CHARS !== undefined
        ? integer('ACP_PRIVATE_CONTEXT_MAX_CHARS', env.ACP_PRIVATE_CONTEXT_MAX_CHARS, 500, 100_000)
        : (toml.bridge?.private_context_max_chars ?? 10_000),
      sessionIdleMs: env.ACP_SESSION_IDLE_MS !== undefined
        ? integer('ACP_SESSION_IDLE_MS', env.ACP_SESSION_IDLE_MS, 30_000, 86_400_000)
        : (toml.bridge?.session_idle_ms ?? 1_800_000),
      privateSessionIdleMs: env.ACP_PRIVATE_SESSION_IDLE_MS !== undefined
        ? integer('ACP_PRIVATE_SESSION_IDLE_MS', env.ACP_PRIVATE_SESSION_IDLE_MS, 30_000, 86_400_000)
        : (toml.bridge?.private_session_idle_ms ?? 14_400_000),
      sessionMaxTurns: env.ACP_SESSION_MAX_TURNS !== undefined
        ? integer('ACP_SESSION_MAX_TURNS', env.ACP_SESSION_MAX_TURNS, 1, 1000)
        : (toml.bridge?.session_max_turns ?? 40),
      asyncThresholdMs: env.ACP_ASYNC_THRESHOLD_MS !== undefined
        ? integer('ACP_ASYNC_THRESHOLD_MS', env.ACP_ASYNC_THRESHOLD_MS, 50, 60_000)
        : (toml.bridge?.async_threshold_ms ?? 3000),
      asyncMode,
      asyncMaxMs: env.ACP_ASYNC_MAX_MS !== undefined
        ? integer('ACP_ASYNC_MAX_MS', env.ACP_ASYNC_MAX_MS, 1000, 3_600_000)
        : (toml.bridge?.async_max_ms ?? 300_000),
      asyncNoticeEnabled: env.ACP_ASYNC_NOTICE !== undefined
        ? booleanFlag('ACP_ASYNC_NOTICE', env.ACP_ASYNC_NOTICE, '1')
        : (toml.bridge?.async_notice ?? true),
      replyMaxChars: env.BRIDGE_REPLY_MAX_CHARS !== undefined
        ? integer('BRIDGE_REPLY_MAX_CHARS', env.BRIDGE_REPLY_MAX_CHARS, 200, 4000)
        : (toml.bridge?.reply_max_chars ?? 1500),
      privateHighPrivOnly: env.BRIDGE_PRIVATE_HIGH_PRIV_ONLY !== undefined
        ? booleanFlag('BRIDGE_PRIVATE_HIGH_PRIV_ONLY', env.BRIDGE_PRIVATE_HIGH_PRIV_ONLY, '0')
        : (toml.bridge?.private_high_priv_only ?? false),
      groupReplyToBotTriggers: env.BRIDGE_GROUP_REPLY_TRIGGERS !== undefined
        ? booleanFlag('BRIDGE_GROUP_REPLY_TRIGGERS', env.BRIDGE_GROUP_REPLY_TRIGGERS, '1')
        : (toml.bridge?.group_reply_triggers ?? true),
    }),
    permissions,
    awareness,
    humanlike,
    sandbox,
    firewall,
    groups: Object.freeze(groups),
  });
}

/**
 * Stateful configuration manager with per-group effective resolution and safe hot-reload.
 */
export class ConfigService extends EventEmitter<ConfigServiceEvents> {
  private readonly options: ConfigServiceOptions;
  private readonly resolvedConfigPath: string;
  private current: SusuroConfig;
  private readonly effectiveGroupCache = new Map<string, EffectiveGroupConfig>();
  private watcher: FSWatcher | undefined;
  private debounceTimer: NodeJS.Timeout | undefined;

  constructor(options: ConfigServiceOptions = {}) {
    super();
    this.options = options;
    const env = options.env ?? process.env;
    const baseDir = path.resolve(options.baseDir ?? process.cwd());
    this.resolvedConfigPath = options.configPath
      ? path.resolve(options.configPath)
      : path.resolve(baseDir, env.SUSURO_CONFIG?.trim() || 'susuro.toml');
    this.current = buildSusuroConfig({ ...options, configPath: this.resolvedConfigPath, baseDir, env });
  }

  get configPath(): string {
    return this.resolvedConfigPath;
  }

  get(): SusuroConfig {
    return this.current;
  }

  getEffectiveGroupConfig(scopeId: string): EffectiveGroupConfig {
    const cached = this.effectiveGroupCache.get(scopeId);
    if (cached) return cached;

    const cfg = this.current;
    const override = cfg.groups[scopeId];
    const numericGroup = /^[1-9]\d*$/u.test(scopeId) ? Number(scopeId) : undefined;
    const readOnly = override?.readOnly
      ?? (numericGroup !== undefined && cfg.qq.readOnlyGroupIds.includes(numericGroup));

    const mergedRoles = { ...cfg.permissions.roles } as Record<RoleName, RolePolicy>;
    const roleLayers = scopeId.startsWith('private:') ? [cfg.groups.private, override] : [override];
    for (const layer of roleLayers) {
      for (const [roleKey, patch] of Object.entries(layer?.permissions?.roles ?? {})) {
        if (!patch) continue;
        const role = roleKey as RoleName;
        const base = mergedRoles[role];
        mergedRoles[role] = Object.freeze({
          canTrigger: patch.canTrigger ?? base.canTrigger,
          canProactiveTarget: patch.canProactiveTarget ?? base.canProactiveTarget,
          sandboxLevel: patch.sandboxLevel ?? base.sandboxLevel,
          allowedTools: patch.allowedTools ?? base.allowedTools,
          allowedMcpServers: patch.allowedMcpServers ?? base.allowedMcpServers,
          maxRequestsPerMin: patch.maxRequestsPerMin ?? base.maxRequestsPerMin,
          chatCapabilities: mergeChatCapabilities(base.chatCapabilities, patch.chatCapabilities),
          toolGroups: Object.freeze({ ...base.toolGroups, ...patch.toolGroups }),
        });
      }
    }

    const mergedUserRoles = {
      ...cfg.permissions.userRoles,
      ...(override?.permissions?.userRoles ?? {}),
    };
    const mergedLegacyBlocked = Object.freeze([
      ...new Set([
        ...cfg.permissions.legacyBlockedUsers,
        ...(override?.permissions?.legacyBlockedUsers ?? []),
      ]),
    ]);

    const effectivePermissions: PermissionsConfig = Object.freeze({
      auditEnabled: cfg.permissions.auditEnabled,
      auditDir: cfg.permissions.auditDir,
      rateLimit: Object.freeze({
        ...cfg.permissions.rateLimit,
        ...(override?.permissions?.rateLimit ?? {}),
      }),
      roles: Object.freeze(mergedRoles),
      userRoles: Object.freeze(mergedUserRoles),
      legacyBlockedUsers: mergedLegacyBlocked,
    });

    const effectiveAwareness: AwarenessConfig = Object.freeze({
      ...cfg.awareness,
      ...(override?.awareness ?? {}),
    });

    const effectiveHumanlike: HumanlikeConfig = Object.freeze({
      ...cfg.humanlike,
      ...(override?.humanlike ?? {}),
    });

    const effectiveSandbox: SandboxConfig = Object.freeze({
      ...cfg.sandbox,
      ...(override?.sandbox ?? {}),
    });

    const effectiveFirewall: FirewallConfig = Object.freeze({
      ...cfg.firewall,
      ...(scopeId.startsWith('private:') ? cfg.groups.private?.firewall : undefined),
      ...(override?.firewall ?? {}),
    });

    const effectiveAcp: AcpConfig = Object.freeze({
      ...cfg.acp,
      ...(override?.acp ?? {}),
    });

    const resolved: EffectiveGroupConfig = Object.freeze({
      scopeId,
      readOnly,
      persona: override?.persona,
      awareness: effectiveAwareness,
      humanlike: effectiveHumanlike,
      permissions: effectivePermissions,
      sandbox: effectiveSandbox,
      firewall: effectiveFirewall,
      acp: effectiveAcp,
    });
    if (this.effectiveGroupCache.size >= 512) {
      const oldestKey = this.effectiveGroupCache.keys().next().value;
      if (oldestKey !== undefined) this.effectiveGroupCache.delete(oldestKey);
    }
    this.effectiveGroupCache.set(scopeId, resolved);
    return resolved;
  }

  reload(): { ok: true; config: SusuroConfig } | { ok: false; error: Error } {
    try {
      const next = buildSusuroConfig({ ...this.options, configPath: this.resolvedConfigPath });
      this.current = next;
      this.effectiveGroupCache.clear();
      this.emit('change', next);
      return { ok: true, config: next };
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      process.stderr.write(`[susuro:config] reload rejected, keeping previous config: ${error.message}\n`);
      if (this.listenerCount('error') > 0) this.emit('error', error);
      return { ok: false, error };
    }
  }

  startWatch(): void {
    if (this.watcher) return;
    const dir = path.dirname(this.resolvedConfigPath);
    const baseName = path.basename(this.resolvedConfigPath);
    if (!existsSync(dir)) return;

    this.watcher = watch(dir, (_eventType, filename) => {
      if (filename && filename.toString() !== baseName) return;
      if (this.debounceTimer) clearTimeout(this.debounceTimer);
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = undefined;
        this.reload();
      }, 200);
      this.debounceTimer.unref?.();
    });
    this.watcher.on('error', err => {
      process.stderr.write(`[susuro:config] file watcher error: ${err.message}\n`);
    });
  }

  stopWatch(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    this.watcher?.close();
    this.watcher = undefined;
  }

  getRedactedSummary(): Record<string, unknown> {
    const cfg = this.current;
    return {
      qq: {
        url: cfg.qq.url,
        hasAccessToken: Boolean(cfg.qq.accessToken),
        botId: cfg.qq.botId,
        groupIds: cfg.qq.groupIds,
        readOnlyGroupIds: cfg.qq.readOnlyGroupIds,
        privateEnabled: cfg.qq.privateEnabled,
      },
      acp: {
        preset: cfg.acp.preset,
        model: cfg.acp.model ?? 'from-codex-config',
        reasoningEffort: cfg.acp.reasoningEffort,
        allowedTools: cfg.acp.allowedTools,
        allowedMcpServers: cfg.acp.allowedMcpServers,
      },
      awareness: {
        followUpWindowMs: cfg.awareness.followUpWindowMs,
        ambientEnabled: cfg.awareness.ambientEnabled,
        floodMsgsPerMin: cfg.awareness.floodMsgsPerMin,
      },
      sandbox: {
        rootDir: cfg.sandbox.rootDir,
        executor: cfg.sandbox.executor,
        maxWorkspaceBytes: cfg.sandbox.maxWorkspaceBytes,
        networkEnabled: cfg.sandbox.networkEnabled,
      },
      firewall: {
        enabled: cfg.firewall.enabled,
        inboundEnabled: cfg.firewall.inboundEnabled,
        outboundEnabled: cfg.firewall.outboundEnabled,
        promptInjectionAction: cfg.firewall.promptInjectionAction,
        dlpAction: cfg.firewall.dlpAction,
      },
      permissions: {
        auditEnabled: cfg.permissions.auditEnabled,
        rateLimit: cfg.permissions.rateLimit,
      },
    };
  }
}
