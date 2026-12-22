export type ConsoleStreamEventType = 'connection' | 'inbound' | 'outbound' | 'config' | 'runtime' | 'memory' | 'scheduled_task' | 'agent';

export interface ConsoleStreamEvent {
  readonly id: string;
  readonly ts: string;
  readonly type: ConsoleStreamEventType;
  readonly scopeId?: string;
  readonly summary: string;
  readonly data: Record<string, unknown>;
}

export interface HealthResponse {
  readonly ok: boolean;
  readonly authRequired: boolean;
}

export interface MessageTrafficBucket {
  readonly ts: number;
  readonly inbound: number;
  readonly outbound: number;
  readonly blocked: number;
}

export interface MessageTrafficResponse {
  readonly asOf: number;
  readonly buckets: readonly MessageTrafficBucket[];
}

export const ACP_SESSION_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export const ACP_MODEL_REASONING_EFFORTS = ['none', 'minimal', ...ACP_SESSION_REASONING_EFFORTS] as const;
export type AcpModelReasoningEffort = typeof ACP_MODEL_REASONING_EFFORTS[number];

export interface AcpModelProvider {
  readonly name: string;
  readonly base_url: string;
  readonly wire_api?: 'responses';
  readonly env_key?: string;
}

export interface AcpModelConfig {
  readonly model?: string;
  readonly reasoning_effort?: AcpModelReasoningEffort;
  readonly model_provider?: string;
  readonly model_providers?: Readonly<Record<string, AcpModelProvider>>;
  readonly model_context_window?: number;
  readonly model_auto_compact_token_limit?: number;
  readonly openai_base_url?: string;
  readonly chatgpt_base_url?: string;
}

export interface ResolvedAcpModelSettings {
  readonly model?: string;
  readonly model_provider: string;
  readonly reasoning_effort?: string;
  readonly model_providers: Readonly<Record<string, AcpModelProvider>>;
  readonly model_context_window?: number;
  readonly model_auto_compact_token_limit?: number;
  readonly openai_base_url?: string;
  readonly chatgpt_base_url?: string;
  readonly sources: Readonly<Record<string, 'susuro' | 'env' | 'codex' | 'default'>>;
}

export interface AcpModelRuntime {
  readonly state: 'idle' | 'starting' | 'ready' | 'error';
  readonly pendingRestart: boolean;
  readonly activeTurns: number;
  readonly active?: ResolvedAcpModelSettings;
}

export interface AcpConfigStatusResponse {
  readonly config: AcpModelConfig;
  readonly effective: ResolvedAcpModelSettings;
  readonly runtime: AcpModelRuntime;
  readonly sourceConfig: string;
  readonly sourceAuth: string;
  readonly runtimeAuth?: string;
  readonly credential?: {
    readonly providerId: string;
    readonly baseUrl: string;
    readonly configured: boolean;
    readonly source: 'managed' | 'codex' | 'env' | 'none';
    readonly lastFour?: string;
  };
}

export interface AcpSkillsResponse {
  readonly supported: boolean;
  readonly skills: readonly {
    readonly id: string;
    readonly name: string;
    readonly description: string;
  }[];
  readonly enabled: readonly string[];
  readonly active: readonly string[];
  readonly runtime: Pick<AcpModelRuntime, 'state' | 'pendingRestart'>;
}

export interface GatewayModelSelection {
  readonly provider: string;
  readonly model: string;
}

export type GatewayReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface GatewayMemoryModelSelection extends GatewayModelSelection {
  readonly reasoning_effort?: GatewayReasoningEffort;
}

export interface GatewayModelProvider {
  readonly name: string;
  readonly base_url: string;
  readonly env_key?: string;
}

export interface GatewayModelConfig {
  readonly decision?: GatewayModelSelection;
  readonly bert?: GatewayModelSelection;
  readonly memory?: GatewayMemoryModelSelection;
  readonly vision?: GatewayModelSelection;
  readonly image_generation?: {
    readonly model: string;
    readonly provider?: string;
    readonly max_direct_images?: number;
  };
  readonly asr?: { readonly base_url: string };
  readonly tts?: { readonly base_url: string; readonly model: string; readonly voice: string };
  readonly providers?: Readonly<Record<string, GatewayModelProvider>>;
}

export interface GatewayProviderTestResponse {
  readonly ok: boolean;
  readonly providerId: string;
  readonly latencyMs: number;
  readonly models: readonly string[];
  readonly error?: string;
}

export interface GatewayModelCredentialStatus {
  readonly configured: boolean;
  readonly source: 'managed' | 'env' | 'none';
  readonly lastFour?: string;
}

export interface GatewayModelSettingsResponse {
  readonly config: GatewayModelConfig;
  readonly credentials: Readonly<Record<string, GatewayModelCredentialStatus>>;
}

export interface OverviewSummaryData {
  readonly onebot: {
    readonly started: boolean;
    readonly state: string;
    readonly connected: boolean;
    readonly botId: number;
    readonly url?: string;
    readonly hasAccessToken?: boolean;
    readonly privateEnabled: boolean;
    readonly groupCount: number;
  };
  readonly summary: {
    readonly acp: {
      readonly preset: string;
      readonly model: string;
      readonly reasoningEffort: string;
      readonly allowedTools: readonly string[];
    };
    readonly firewall: {
      readonly enabled: boolean;
      readonly inboundEnabled: boolean;
      readonly outboundEnabled: boolean;
      readonly promptInjectionAction: string;
      readonly dlpAction: string;
    };
    readonly sandbox: {
      readonly executor: string;
      readonly maxWorkspaceBytes?: number;
      readonly networkEnabled: boolean;
    };
    readonly permissions: {
      readonly auditEnabled: boolean;
      readonly rateLimit?: {
        readonly userPerMinute: number;
        readonly groupPerMinute: number;
      };
    };
  };
}

export interface OverviewResponse extends OverviewSummaryData {
  readonly service: string;
  readonly startedAt: string;
  readonly rootDir: string;
  readonly configPath: string;
  readonly recentEvents: readonly ConsoleStreamEvent[];
}

export interface GroupActivity {
  readonly msgs1m: number;
  readonly msgs5m: number;
  readonly msgs15m: number;
  readonly activeSpeakers5m: number;
  readonly isFlooding: boolean;
  readonly level: string;
  readonly recentRecalls5m: number;
  readonly recentPokes5m: number;
}

export interface GroupTopicTerm {
  readonly term: string;
  readonly count: number;
}

export interface GroupSpeakerSummary {
  readonly userId: number;
  readonly displayName: string;
  readonly qqRole?: string;
  readonly isBot: boolean;
  readonly messageCount: number;
  readonly lastActiveAt: number;
  readonly lastMessagePreview: string;
}

export interface GroupMessagePreview {
  readonly id: string;
  readonly userId: number;
  readonly displayName: string;
  readonly isBot: boolean;
  readonly text: string;
  readonly ts: number;
}

export interface GroupTimelineReplyPreview {
  readonly messageId: string;
  readonly userId: number;
  readonly displayName: string;
  readonly text: string;
}

export interface GroupTimelineItem {
  readonly id: string;
  readonly messageId?: string;
  readonly kind: 'message' | 'bot_reply' | 'recall' | 'poke';
  readonly userId: number;
  readonly displayName: string;
  readonly qqRole?: string;
  readonly permissionRole: string;
  readonly isBot: boolean;
  readonly text: string;
  readonly ts: number;
  readonly replyToMsgId?: string;
  readonly replyPreview?: GroupTimelineReplyPreview;
  readonly mentionedUserIds: readonly number[];
  readonly mentionedLabels: readonly string[];
  readonly isAtBot: boolean;
  readonly imageCount: number;
  readonly hasForward: boolean;
  readonly recalled?: boolean;
  readonly mediaRecognition?: {
    readonly image?: { readonly status: 'pending' | 'ready' | 'failed'; readonly text?: string };
    readonly audio: readonly {
      readonly segmentIndex: number;
      readonly status: 'pending' | 'ready' | 'failed';
      readonly text?: string;
      readonly durationMs?: number;
    }[];
  };
}

export interface GroupMessageMedia {
  readonly items: readonly {
    readonly kind: 'image' | 'audio' | 'video';
    readonly index: number;
  }[];
  readonly sourceAvailable: boolean;
}

export interface GroupThreadItem {
  readonly rootMessageId: string;
  readonly rootUserId: number;
  readonly rootSpeaker: string;
  readonly rootText: string;
  readonly replyCount: number;
  readonly participants: readonly string[];
  readonly lastTs: number;
}

export interface GroupConversationDigest {
  readonly headline: string;
  readonly topics: readonly GroupTopicTerm[];
  readonly recentQuestionCount: number;
  readonly botReplyCount: number;
  readonly imageCount: number;
  readonly lastMessageAt: number | null;
}

export interface GroupSessionStatus {
  readonly hasPrimarySession: boolean;
  readonly busy: boolean;
  readonly turnCount: number;
  readonly lastUsedAt: number | null;
  readonly activeTaskCount: number;
  readonly queueLength: number;
  readonly contextMessageCount: number;
}

export interface GroupExtensionSlot {
  readonly key: string;
  readonly title: string;
  readonly kind: 'kv' | 'tags' | 'json';
  readonly items?: readonly {
    readonly label: string;
    readonly value: string;
    readonly tone?: 'default' | 'ok' | 'warn';
  }[];
  readonly tags?: readonly string[];
  readonly data?: unknown;
}

export interface GroupSummary {
  readonly scopeId: string;
  readonly groupName: string | null;
  readonly memberCount: number;
  readonly readOnly: boolean;
  readonly persona: string | null;
  readonly activity: GroupActivity;
  readonly activeSpeakerLabels: readonly string[];
  readonly activeSpeakers: readonly GroupSpeakerSummary[];
  readonly topics: readonly GroupTopicTerm[];
  readonly headline: string;
  readonly lastMessage: GroupMessagePreview | null;
  readonly timelineCount: number;
  readonly sessionBusy: boolean;
}

export type MemberPersonaScopeKind = 'global' | 'group';
export type MemberPersonaSource = 'group_override' | 'global' | 'avatar_fallback';
export type MemberPersonaNoteSource = 'group_override' | 'global' | 'none';

export interface MemberPersonaLayer {
  readonly scopeKey: string;
  readonly scopeKind: MemberPersonaScopeKind;
  readonly hasImage: boolean;
  readonly imageMimeType?: string;
  readonly imageBytes?: number;
  readonly imageSha256?: string;
  readonly appearanceNote?: string;
  readonly updatedAt: number;
  readonly updatedByUserId?: number;
  readonly updatedBySource: 'chat' | 'console';
  readonly imageEndpoint?: string;
}

export interface MemberPersonaSummary {
  readonly hasCustomImage: boolean;
  readonly hasAppearanceNote: boolean;
  readonly imageSource: MemberPersonaSource;
  readonly noteSource: MemberPersonaNoteSource;
  readonly appearanceNote?: string;
  readonly updatedAt?: number;
  readonly imageEndpoint?: string;
}

export interface MemberPersonaDetailResponse {
  readonly scopeId?: string;
  readonly userId: number;
  readonly displayName: string;
  readonly avatarEndpoint: string;
  readonly effective: MemberPersonaSummary;
  readonly global: MemberPersonaLayer | null;
  readonly groupOverride: MemberPersonaLayer | null;
}

export interface MemberPersonaListItem {
  readonly userId: number;
  readonly displayName: string;
  readonly scopeKey: string;
  readonly scopeKind: MemberPersonaScopeKind;
  readonly hasImage: boolean;
  readonly imageMimeType?: string;
  readonly imageBytes?: number;
  readonly appearanceNote?: string;
  readonly updatedAt: number;
  readonly updatedBySource: 'chat' | 'console';
  readonly imageEndpoint?: string;
  readonly avatarEndpoint: string;
}

export interface GroupMemberItem {
  readonly userId: number;
  readonly displayName: string;
  readonly nickname: string | null;
  readonly card: string | null;
  readonly role: string;
  readonly permissionRole: string;
  readonly lastActiveAt: number | null;
  readonly messageCountRecent: number;
  readonly lastMessagePreview: string | null;
  readonly isBot: boolean;
  readonly isActive5m: boolean;
  readonly persona?: MemberPersonaSummary;
}

export interface GroupDetail extends GroupSummary {
  readonly rosterUpdatedAt: number | null;
  readonly members: readonly GroupMemberItem[];
  readonly digest: GroupConversationDigest;
  readonly timeline: readonly GroupTimelineItem[];
  readonly hasMoreTimeline?: boolean;
  readonly oldestTimelineTs?: number | null;
  readonly threads: readonly GroupThreadItem[];
  readonly session: GroupSessionStatus;
  readonly awarenessConfig?: Record<string, unknown>;
  readonly firewallConfig?: Record<string, unknown>;
  readonly extensions: readonly GroupExtensionSlot[];
}

export interface GroupTestMessageResponse {
  readonly sent: boolean;
  readonly firewall: {
    readonly allowed: boolean;
    readonly reason: string;
    readonly rule?: string;
  };
}

export interface GroupMemberLocation {
  readonly display: string;
  readonly country?: string;
  readonly province?: string;
  readonly city?: string;
  readonly area?: string;
  readonly hometown?: string;
}

export interface GroupMemberProfileDetail {
  readonly scopeId: string;
  readonly scopeType: 'group' | 'private';
  readonly userId: number;
  readonly displayName: string;
  readonly nickname: string | null;
  readonly card: string | null;
  readonly role: string;
  readonly permissionRole: string;
  readonly isBot: boolean;
  readonly sex?: string;
  readonly age?: number;
  readonly birthday?: string;
  readonly signature?: string;
  readonly qqLevel?: number;
  readonly groupLevel?: string;
  readonly title?: string;
  readonly titleExpireAt?: number;
  readonly joinTime?: number;
  readonly lastSentTime?: number;
  readonly shutUpUntil?: number;
  readonly isActive5m: boolean;
  readonly lastActiveAt: number | null;
  readonly messageCountRecent: number;
  readonly location: GroupMemberLocation | null;
  readonly avatarEndpoint: string;
  readonly persona?: MemberPersonaSummary;
}

export interface GroupNoticeItem {
  readonly noticeId?: string;
  readonly senderId?: number;
  readonly senderName?: string;
  readonly publishTime?: number;
  readonly text: string;
  readonly imageCount: number;
  readonly pinned?: boolean;
}

export interface GroupHonorMember {
  readonly userId: number;
  readonly displayName: string;
  readonly description?: string;
  readonly dayCount?: number;
}

export interface GroupHonorSummary {
  readonly currentTalkative?: GroupHonorMember;
  readonly talkativeList: readonly GroupHonorMember[];
  readonly performerList: readonly GroupHonorMember[];
  readonly legendList: readonly GroupHonorMember[];
  readonly strongNewbieList: readonly GroupHonorMember[];
  readonly emotionList: readonly GroupHonorMember[];
}

export interface GroupInfoDetail {
  readonly scopeId: string;
  readonly groupName: string | null;
  readonly memberCount: number;
  readonly maxMemberCount?: number;
  readonly groupMemo?: string;
  readonly groupCreateTime?: number;
  readonly groupLevel?: number;
  readonly allShut?: boolean;
  readonly owner?: { readonly userId: number; readonly displayName: string };
  readonly admins: readonly { readonly userId: number; readonly displayName: string }[];
  readonly notices: readonly GroupNoticeItem[];
  readonly honors?: GroupHonorSummary;
  readonly avatarEndpoint: string;
  readonly rosterUpdatedAt: number | null;
}

export interface GroupFileSystemInfo {
  readonly fileCount?: number;
  readonly limitCount?: number;
  readonly usedSpaceBytes?: number;
  readonly totalSpaceBytes?: number;
}

export interface GroupFolderItem {
  readonly folderId: string;
  readonly folderName: string;
  readonly createTime?: number;
  readonly creatorId?: number;
  readonly creatorName?: string;
  readonly totalFileCount?: number;
}

export interface GroupFileItem {
  readonly fileId: string;
  readonly fileName: string;
  readonly busid?: number;
  readonly fileSize?: number;
  readonly uploadTime?: number;
  readonly modifyTime?: number;
  readonly deadTime?: number;
  readonly downloadTimes?: number;
  readonly uploaderId?: number;
  readonly uploaderName?: string;
}

export interface GroupFilesResponse {
  readonly scopeId: string;
  readonly folderId: string | null;
  readonly hasMore: boolean;
  readonly nextCursor?: string;
  readonly totalMatches?: number;
  readonly systemInfo?: GroupFileSystemInfo;
  readonly folders: readonly GroupFolderItem[];
  readonly files: readonly GroupFileItem[];
}

export interface ChatCapabilitiesRow {
  readonly richOutbound: boolean;
  readonly memoryAccess: boolean;
  readonly scheduledTasks: boolean;
  readonly adminActions: boolean;
}

export interface RolePolicyRow {
  readonly role: string;
  readonly canTrigger: boolean;
  readonly canProactiveTarget: boolean;
  readonly sandboxLevel: string;
  readonly allowedTools: readonly string[];
  readonly allowedMcpServers: readonly string[];
  readonly maxRequestsPerMin?: number;
  readonly chatCapabilities: ChatCapabilitiesRow;
}

export type PermissionRole = 'admin' | 'member' | 'stranger';

export interface PermissionToolGroup {
  readonly id: string;
  readonly section: string;
  readonly label: string;
  readonly tools: readonly string[];
  readonly note: string;
  readonly adminOnly?: boolean;
  readonly groupOnly?: boolean;
}

export interface PermissionToolScope {
  readonly id: string;
  readonly label: string;
  readonly roles: Readonly<Record<PermissionRole, {
    readonly grants: Readonly<Record<string, boolean>>;
    readonly overrides: Readonly<Record<string, boolean>>;
    readonly canTrigger: boolean;
  }>>;
}

export interface PermissionToolChange {
  readonly scope: string;
  readonly role: PermissionRole;
  readonly group: string;
  /** null removes just this override. */
  readonly value: boolean | null;
}

export interface PermissionsOverview {
  readonly toolGroups: readonly PermissionToolGroup[];
  readonly scopes: readonly PermissionToolScope[];
  readonly auditEnabled: boolean;
  readonly auditDir?: string;
  readonly rateLimit: {
    readonly userPerMinute: number;
    readonly groupPerMinute: number;
    readonly adminExempt: boolean;
  };
  readonly highPrivilegeIds: readonly number[];
  readonly userRoles?: Readonly<Record<string, string>>;
  readonly roles: Readonly<Record<string, Omit<RolePolicyRow, 'role'>>>;
}

export interface SandboxItem {
  readonly scopeKey: string;
  readonly scopeId: string;
  readonly workspaceDir: string;
  readonly totalBytes: number;
  readonly fileCount: number;
  readonly tmpFileCount: number;
  readonly maxBytes: number;
  readonly maxFiles: number;
  readonly quotaOk: boolean;
}

export interface SandboxResponse {
  readonly config: {
    readonly executor: string;
    readonly maxWorkspaceBytes: number;
    readonly maxWorkspaceFiles: number;
    readonly networkEnabled: boolean;
  };
  readonly items: readonly SandboxItem[];
}

export interface AuditRow {
  readonly ts: string;
  readonly kind: string;
  readonly scopeId: string;
  readonly userId?: number;
  readonly role?: string;
  readonly action: string;
  readonly allowed: boolean;
  readonly reason: string;
  readonly meta?: Record<string, unknown>;
}

export interface AuditResponse {
  readonly availableDates: readonly string[];
  readonly selectedDate: string | null;
  readonly events: readonly AuditRow[];
}

export interface ConfigApiResponse {
  readonly ok?: boolean;
  readonly configPath?: string;
  readonly exists?: boolean;
  readonly rawToml: string;
  readonly parsed: Record<string, unknown>;
  readonly effective: Record<string, unknown>;
  readonly summary: Record<string, unknown>;
}

export type FirewallStageId =
  | 'message_source'
  | 'admission'
  | 'user_blacklist'
  | 'inbound_fulltext'
  | 'inbound_semantic'
  | 'social_media'
  | 'group_context'
  | 'protocol_match'
  | 'memory_ingest'
  | 'group_prompt'
  | 'inbound_rewrite'
  | 'humanlike'
  | 'agent_downstream'
  | 'outbound_rewrite'
  | 'outbound_fulltext'
  | 'outbound_semantic'
  | 'outbound_processing';

export type FirewallStageStatus =
  | 'pass'
  | 'block'
  | 'sanitize'
  | 'flag'
  | 'redact'
  | 'skipped'
  | 'downstream'
  | 'not_reached';

export interface FirewallStageStats {
  readonly passed: number;
  readonly blocked: number;
  readonly modified: number;
  readonly flagged: number;
  readonly lastTriggeredAt: number | null;
  readonly lastReason: string | null;
}

export interface FirewallStageTrace {
  readonly stageId: FirewallStageId;
  readonly isFirewallStage: boolean;
  readonly status: FirewallStageStatus;
  readonly reason: string;
  readonly rule?: string;
  readonly matches?: readonly { readonly rule: string; readonly target: string }[];
  readonly durationMs: number;
  readonly detail?: Record<string, unknown>;
}

export interface FirewallStageBadge {
  readonly label: string;
  readonly value: string;
  readonly tone?: 'default' | 'ok' | 'warn' | 'danger';
}

export interface FirewallStageDescriptor {
  readonly order: number;
  readonly stageId: FirewallStageId;
  readonly title: string;
  readonly kind: 'upstream' | 'inbound' | 'downstream' | 'outbound';
  readonly isFirewallStage: boolean;
  readonly enabled: boolean;
  readonly editable: boolean;
  readonly hasOverride: boolean;
  readonly status: 'active' | 'disabled' | 'upstream' | 'downstream';
  readonly badges: readonly FirewallStageBadge[];
  readonly configKeys: readonly string[];
  readonly stats: FirewallStageStats;
}

export interface FirewallScopeSummary {
  readonly scopeId: string;
  readonly scopeType: 'global' | 'group' | 'private';
  readonly label: string;
  readonly enabled: boolean;
  readonly hasOverride: boolean;
  readonly overrideFieldCount: number;
  readonly blockedCount: number;
  readonly modifiedCount: number;
  readonly flaggedCount: number;
}

export interface FirewallDecisionLogItem {
  readonly id: string;
  readonly ts: number;
  readonly direction: 'inbound' | 'outbound';
  readonly scopeId: string;
  readonly userId?: number;
  readonly stageId: FirewallStageId;
  readonly status: FirewallStageStatus;
  readonly allowed: boolean;
  readonly reason: string;
  readonly rule?: string;
  readonly preview: string;
}

export interface FirewallAgentDownstreamInfo {
  readonly preset: string;
  readonly model: string;
  readonly reasoningEffort: string;
  readonly sandboxMode: string;
  readonly allowedTools: readonly string[];
  readonly allowedMcpServers: readonly string[];
  readonly sessionBusy: boolean;
  readonly hasPrimarySession: boolean;
  readonly turnCount: number;
}

export interface FirewallScopePipelineResponse {
  readonly scopeId: string;
  readonly scopeType: 'global' | 'group' | 'private';
  readonly label: string;
  readonly hasOverride: boolean;
  readonly effectiveFirewall: Record<string, unknown>;
  readonly overrideFirewall: Record<string, unknown>;
  readonly stages: readonly FirewallStageDescriptor[];
  readonly agentDownstream: FirewallAgentDownstreamInfo;
  readonly recentDecisions: readonly FirewallDecisionLogItem[];
}

export interface DirectoryGroupItem {
  readonly groupId: number;
  readonly groupName: string;
  readonly memberCount?: number;
  readonly lastSeenAt: number;
  readonly messageCount: number;
  readonly sources: readonly string[];
  readonly isConfigured: boolean;
  readonly isAllowed: boolean;
  readonly isBlocked: boolean;
  readonly isPrivateSourceAllowed: boolean;
}

export interface DirectoryUserItem {
  readonly userId: number;
  readonly nickname?: string;
  readonly card?: string;
  readonly remark?: string;
  readonly displayName: string;
  readonly isFriend: boolean;
  readonly groups: readonly number[];
  readonly privateSubTypes: readonly ('friend' | 'group' | 'other')[];
  readonly lastSeenAt: number;
  readonly messageCount: number;
  readonly lastPreview?: string;
  readonly sources: readonly string[];
  readonly isBlocked: boolean;
  readonly isPrivateAllowed: boolean;
  readonly isPrivateBlocked: boolean;
  readonly isHighPrivilege: boolean;
}

export interface DirectorySummary {
  readonly groupCount: number;
  readonly userCount: number;
  readonly friendCount: number;
  readonly lastSyncedAt: number | null;
}

export interface DirectoryOverviewResponse {
  readonly summary: DirectorySummary;
  readonly groups: readonly DirectoryGroupItem[];
  readonly users: readonly DirectoryUserItem[];
  readonly totalGroups: number;
  readonly totalUsers: number;
  readonly groupPage: number;
  readonly userPage: number;
  readonly pageSize: number;
  readonly query: string;
}

export interface DirectorySearchResponse {
  readonly query: string;
  readonly groups: readonly DirectoryGroupItem[];
  readonly users: readonly DirectoryUserItem[];
}

export interface FirewallOverviewResponse {
  readonly scopes: readonly FirewallScopeSummary[];
  readonly defaultScopeId: string;
  readonly global: Record<string, unknown>;
  readonly groupOverrides: Record<string, Record<string, unknown>>;
  readonly directorySummary: DirectorySummary;
}

export interface FirewallPipelineSimulationRequest {
  readonly scopeId: string;
  readonly userId?: number;
  readonly privateSubType?: 'friend' | 'group' | 'other';
  readonly sourceGroupId?: number;
  readonly kind?: 'message' | 'recall' | 'poke';
  readonly text: string;
  readonly imageCount?: number;
  readonly mentionedCount?: number;
  readonly hasForward?: boolean;
  readonly replyText?: string;
  readonly eventSkewSec?: number;
  readonly isAtBot?: boolean;
  readonly outboundAction?: 'send_group_msg' | 'send_private_msg' | 'upload_group_file';
  readonly outboundText?: string;
  readonly contextMessages?: readonly string[];
}

export interface FirewallPipelineSimulationResponse {
  readonly scopeId: string;
  readonly inboundAllowed: boolean;
  readonly outboundAllowed: boolean | null;
  readonly overallAllowed: boolean;
  readonly blockedAtStage?: FirewallStageId;
  readonly stages: readonly FirewallStageTrace[];
  readonly inboundVerdict: {
    readonly allowed: boolean;
    readonly action: string;
    readonly reason: string;
    readonly rule?: string;
    readonly stageId?: FirewallStageId;
    readonly riskNote?: string;
    readonly textAfter: string;
  };
  readonly outboundVerdict: {
    readonly allowed: boolean;
    readonly action: string;
    readonly reason: string;
    readonly rule?: string;
    readonly stageId?: FirewallStageId;
    readonly textAfter: string;
  } | null;
}

export * from './memory.js';

export type TokenUsageSource = 'acp' | 'memory' | 'embedding' | 'vision';
export type TokenUsageRange = '24h' | '7d' | '30d' | 'all';
export type TokenUsageGranularity = 'hour' | 'day';

export interface TokenUsageSummary {
  readonly totalTokens: number;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly requests: number;
  readonly activeModels: number;
  readonly cacheHitRate: number;
  readonly topModel: string | null;
}

export interface TokenUsageTimeBucket {
  readonly ts: number;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly requests: number;
  readonly byModel: Readonly<Record<string, number>>;
  readonly byModelInput: Readonly<Record<string, number>>;
  readonly byModelOutput: Readonly<Record<string, number>>;
}

export interface TokenUsageModelRow {
  readonly model: string;
  readonly sources: readonly TokenUsageSource[];
  readonly requests: number;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly share: number;
  readonly avgTokensPerRequest: number;
  readonly cacheHitRate: number;
  readonly lastUsedAt: number;
}

export interface TokenUsageResponse {
  readonly asOf: number;
  readonly range: TokenUsageRange;
  readonly granularity: TokenUsageGranularity;
  readonly bucketMs: number;
  readonly startTs: number;
  readonly endTs: number;
  readonly availableModels: readonly string[];
  readonly summary: TokenUsageSummary;
  readonly buckets: readonly TokenUsageTimeBucket[];
  readonly models: readonly TokenUsageModelRow[];
}

export type ScheduledTaskStatus = 'pending' | 'running' | 'sent' | 'cancelled' | 'expired' | 'failed';
export type ScheduledTaskMode = 'reminder' | 'agent_turn';

export interface ScheduledTask {
  readonly id: string;
  readonly scopeId: string;
  readonly userId: number;
  readonly title: string;
  readonly mode: ScheduledTaskMode;
  readonly prompt: string | null;
  readonly cronExpr: string | null;
  readonly timezone: string;
  readonly dueAt: number;
  readonly expiresAt: number | null;
  readonly status: ScheduledTaskStatus;
  readonly runCount: number;
  readonly maxRuns: number | null;
  readonly lastRunAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly result: string | null;
}

export interface ScheduledTaskScopeSetting {
  readonly scopeId: string;
  readonly scopeType: 'global' | 'group' | 'private';
  readonly label: string;
  readonly enabled: boolean;
  readonly hasOverride: boolean;
  readonly readOnly: boolean;
  readonly available: boolean;
  readonly unavailableReason?: string;
}

export interface ScheduledTaskSettingsResponse {
  readonly asOf: number;
  readonly globalEnabled: boolean;
  readonly privateEnabled: boolean;
  readonly scopes: readonly ScheduledTaskScopeSetting[];
}

export interface ScheduledTasksResponse {
  readonly asOf: number;
  readonly tasks: readonly ScheduledTask[];
  readonly settings?: ScheduledTaskSettingsResponse;
}

export interface HumanlikeBypassCounts {
  readonly interaction: number;
  readonly total: number;
  readonly l0_drop: number;
  readonly l1_pool: number;
  readonly l2_fast_reply: number;
  readonly none: number;
}

export interface HumanlikeScopeStatusItem {
  readonly scopeId: string;
  readonly groupName: string | null;
  readonly enabled: boolean;
  readonly hasGroupOverride: boolean;
  readonly proactivePeekEnabled: boolean;
  readonly mode: 'sleeping' | 'busy' | 'lurking' | 'chatting' | 'peeking' | 'cooldown';
  readonly styleCluster: 'sleepy_slacker' | 'casual' | 'hyper_talker' | 'cold' | 'sarcastic';
  readonly styleLabel: string;
  readonly energy: number;
  readonly valence: number;
  readonly socialBattery: number;
  readonly proactiveCountToday: number;
  readonly proactiveDailyBudget: number;
  readonly peekArmed: boolean;
  readonly lastSpokeAt: number;
}

export interface HumanlikeStatusResponse {
  readonly asOf: number;
  readonly globalEnabled: boolean;
  readonly botName: string;
  readonly enabledGroupCount: number;
  readonly totalGroupCount: number;
  readonly todaySummary: HumanlikeBypassCounts;
  readonly scopes: readonly HumanlikeScopeStatusItem[];
}

export interface HumanlikeDecisionRow {
  readonly ts: number;
  readonly scopeId: string;
  readonly seed: string;
  readonly triggerMode: string;
  readonly mode: string;
  readonly style: string;
  readonly effort: string;
  readonly intention: string | null;
  readonly utility: number | null;
  readonly bypass: 'interaction' | 'none' | 'l0_drop' | 'l1_pool' | 'l2_fast_reply';
  readonly delayMs: number;
  readonly note?: string;
}

export interface HumanlikeDecisionsResponse {
  readonly availableDates: readonly string[];
  readonly selectedDate: string | null;
  readonly summary: HumanlikeBypassCounts;
  readonly items: readonly HumanlikeDecisionRow[];
}

export interface AcpCapabilitiesSummary {
  readonly loadSession: boolean;
  readonly listSessions: boolean;
  readonly forkSession: boolean;
  readonly resumeSession: boolean;
  readonly closeSession: boolean;
}

export type AgentSessionKind =
  | 'primary'
  | 'admin_isolated'
  | 'ephemeral'
  | 'scheduled'
  | 'console_direct'
  | 'console_shadow'
  | 'replay_fork';

export type AgentSessionVirtualMode = 'live' | 'virtual' | 'replay_readonly';

export interface AgentSessionRecord {
  readonly sessionId: string;
  readonly scopeId: string;
  readonly scopeLabel?: string;
  readonly kind: AgentSessionKind;
  readonly virtualMode: AgentSessionVirtualMode;
  readonly title?: string;
  readonly cwd?: string;
  readonly role?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly mode?: string;
  readonly parentSessionId?: string;
  readonly forkCursorId?: string;
  readonly createdAt: number;
  readonly lastActiveAt: number;
  readonly turnCount: number;
  readonly live: boolean;
  readonly busy: boolean;
  readonly fromAcpDiscovery?: boolean;
}

export type AgentTraceEventKind =
  | 'acp_update'
  | 'prompt_started'
  | 'prompt_finished'
  | 'permission_decision'
  | 'mcp_tool_call'
  | 'virtual_delivery'
  | 'session_lifecycle'
  | 'error';

export interface AgentTraceEvent {
  readonly seq: number;
  readonly ts: number;
  readonly sessionId: string;
  readonly scopeId?: string;
  readonly turnId?: string;
  readonly kind: AgentTraceEventKind;
  readonly payload: Record<string, unknown>;
}

export interface AgentContextMessageItem {
  readonly seq: number;
  readonly messageId?: string;
  readonly userId: number;
  readonly displayName?: string;
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly ts: number;
  readonly replyToMsgId?: string;
  readonly directedAtBot?: boolean;
  readonly deliveredToPrimary: boolean;
}

export interface AgentActiveTaskItem {
  readonly taskId: string;
  readonly startedAt: number;
  readonly messageId?: string;
  readonly userId: number;
  readonly textPreview: string;
}

export interface AgentScopeRuntimeSnapshot {
  readonly scopeId: string;
  readonly scopeLabel: string;
  readonly scopeType: 'group' | 'private' | 'console';
  readonly hasPrimarySession: boolean;
  readonly primarySessionId?: string;
  readonly primaryModel?: string;
  readonly primaryReasoningEffort?: string;
  readonly primaryBoundRole?: string;
  readonly busy: boolean;
  readonly turnCount: number;
  readonly lastUsedAt: number | null;
  readonly activeTaskCount: number;
  readonly queueLength: number;
  readonly contextMessageCount: number;
  readonly primaryDeliveredSeq: number;
  readonly activeTasks: readonly AgentActiveTaskItem[];
  readonly contextMessages: readonly AgentContextMessageItem[];
  readonly userRefLabels: Readonly<Record<string, string>>;
}

export interface AgentSessionConfigOptionDto {
  readonly id: string;
  readonly name?: string;
  readonly currentValue?: string;
  readonly options?: ReadonlyArray<{ readonly value: string; readonly name?: string }>;
}

export interface AgentWorkbenchOverviewResponse {
  readonly acp: {
    readonly state: string;
    readonly pendingRestart: boolean;
    readonly activeTurns: number;
    readonly activeModel?: string;
    readonly activeReasoningEffort?: string;
    readonly globalSkills?: readonly string[];
    readonly capabilities: AcpCapabilitiesSummary;
  };
  readonly scopes: readonly AgentScopeRuntimeSnapshot[];
  readonly recentSessions: readonly AgentSessionRecord[];
}

export interface AgentSessionHistoryResponse {
  readonly session: AgentSessionRecord;
  readonly source: 'live_buffer' | 'acp_load' | 'merged';
  readonly events: readonly AgentTraceEvent[];
  readonly configOptions: readonly AgentSessionConfigOptionDto[];
  readonly modes?: {
    readonly currentModeId?: string;
    readonly availableModes?: ReadonlyArray<{ readonly id: string; readonly name?: string }>;
  };
  readonly cursors: ReadonlyArray<{
    readonly cursorId: string;
    readonly eventSeq: number;
    readonly label?: string;
  }>;
  readonly userRefLabels: Readonly<Record<string, string>>;
}

export interface CreateAgentSessionRequest {
  readonly mode: 'console_direct' | 'console_shadow';
  readonly targetScopeId?: string;
  readonly title?: string;
  readonly role?: 'admin' | 'member' | 'stranger';
  readonly attachChatMcp?: boolean;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly initialMode?: string;
}

export interface ForkAgentSessionRequest {
  readonly cursorId?: string;
  readonly replayMode?: 'virtual' | 'replay_readonly';
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly initialMode?: string;
  readonly title?: string;
  readonly prompt?: string;
}

export interface PromptAgentSessionRequest {
  readonly text: string;
  readonly role?: 'admin' | 'member' | 'stranger';
  readonly images?: ReadonlyArray<{ readonly data: string; readonly mimeType: string }>;
  readonly async?: boolean;
}

export interface UpdateAgentSessionConfigRequest {
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly mode?: string;
}

export interface AgentSessionActionResponse {
  readonly session: AgentSessionRecord;
  readonly configOptions?: readonly AgentSessionConfigOptionDto[];
  readonly modes?: AgentSessionHistoryResponse['modes'];
}

export interface PromptAgentSessionResponse {
  readonly accepted: boolean;
  readonly sessionId: string;
  readonly turnId: string;
  readonly outputText?: string;
  readonly stopReason?: string;
}

export type SocialPlatform = 'bilibili' | 'wechat' | 'generic';
export interface BrowserSettings {
  enabled: boolean;
  allowed_scopes: string[];
}
export interface SocialSettings {
  platforms: Record<SocialPlatform, 'off' | 'identify' | 'manual' | 'prefetch'>;
  max_chars: number;
  timeout_ms: number;
  cache_hours: number;
  concurrency: number;
}
export interface SocialRecord {
  linkRef: string;
  messageId?: string;
  source: string;
  platform: SocialPlatform;
  url: string;
  resolvedUrl?: string;
  title?: string;
  description?: string;
  author?: string;
  duration?: number;
  parts?: string[];
  content?: string;
  reason?: string;
  status: 'identified' | 'pending' | 'ready' | 'restricted' | 'failed';
  createdAt: number;
  elapsedMs?: number;
  cached?: boolean;
}

export interface StickerItem {
  readonly ref: string;
  readonly label: string;
  readonly thumb: string;
  readonly slot: number | null;
  readonly sent: number;
  readonly seen: number;
  readonly added: number;
  readonly mime: string;
}

export interface StickerLibrary {
  readonly sync: { lastSync: number; syncing: boolean; pending: number; warning?: string };
  readonly autoCollect: boolean;
  readonly visionModel?: string;
  readonly total: number;
  readonly skipped: number;
  readonly page: number;
  readonly items: readonly StickerItem[];
  readonly slots: readonly (StickerItem | null)[];
}

export type StickerChange =
  | { action: 'collect'; enabled: boolean }
  | { action: 'pin'; ref: string; slot: number | null }
  | { action: 'remove'; ref: string; confirmQQ?: boolean }
  | { action: 'rename'; ref: string; label: string };
