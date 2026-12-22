export {
  AcpGroupModelTomlSchema,
  AcpModelTomlSchema,
  GatewayModelTomlSchema,
  ConfigService,
  DEFAULT_ROLE_POLICIES,
  TomlConfigSchema,
  buildSusuroConfig,
  readAppConfig,
  toPlainObject,
  type AcpConfig,
  type AcpModelProvider,
  type AppConfig,
  type AwarenessConfig,
  type BridgeConfig,
  type ChatCapabilities,
  type EffectiveGroupConfig,
  type FirewallConfig,
  type GatewayModelConfig,
  type GroupOverrideConfig,
  type HumanlikeConfig,
  type InboundKind,
  type InboundOversizeAction,
  type PersonaWakeWord,
  type PermissionsConfig,
  type PromptInjectionAction,
  type QQConfig,
  type RateLimitConfig,
  type RoleName,
  type RolePolicy,
  type RolePolicyPatch,
  type SandboxConfig,
  type SandboxExecutorType,
  type SandboxLevel,
  type SemanticAction,
  type SusuroConfig,
  type DlpAction,
  withAcpModelSettings,
} from './config.js';
export type { SocialEvidence } from './social/service.js';
export { SUSURO_IDENTITY, BrowserTomlSchema, type BrowserSettings, SocialMediaTomlSchema, type SocialSettings } from './infra/config/schema.js';
export { OneBotClient, ONEBOT_GROUP_FILE_LIST_TIMEOUT_MS } from './onebot/client.js';
export { GroupFilePageError, GroupFilePageInputError, MAX_GROUP_FILE_PAGE_SIZE } from './onebot/group-files.js';
export type {
  OneBotQueryAction,
  QQActionResult,
  QQConnectionEvent,
  QQObservedContact,
  QQObservedFileUpload,
} from './onebot/client.js';
export { ONEBOT_MAX_MESSAGE_SEGMENTS, asRecord, normalizeOneBotEvent, parseMessageContent, parseSender, positiveId } from './onebot/protocol.js';
export type {
  ForwardNode,
  ParsedMessageContent,
  QQAction,
  QQInbound,
  QQInboundAudio,
  QQInboundFile,
  QQInboundForward,
  QQInboundImage,
  QQSegment,
  QQSendSegment,
  QQSenderInfo,
  QQSenderRole,
  RecordData,
} from './onebot/protocol.js';
export { faceIdToName, faceNameToId, listKnownFaces, replaceFaceIdsInText } from './onebot/qq-faces.js';
export {
  buildSanitizedCodexConfig,
  collectRuntimeAllowedMcpServers,
  collectRuntimeAllowedTools,
  inspectCodexNativeSettings,
  prepareIsolatedCodexHome,
  updateAcpProviderApiKey,
  updateCodexNativeSettings,
  type ResolvedAcpModelSettings,
} from './acp/codex-home.js';
export { buildClientCapabilities, evaluatePermission } from './acp/policy.js';
export { mergePermissionToolCall, StdioAcpClient } from './acp/client.js';
export type {
  AcpCapabilitiesInfo,
  AcpDriver,
  AcpForkSessionOptions,
  AcpForkedSessionResult,
  AcpLoadSessionOptions,
  AcpLoadedSessionResult,
  AcpMcpServerDeclaration,
  AcpObservedEvent,
  AcpPermissionEvaluator,
  AcpPromptCallbacks,
  AcpPromptImage,
  AcpPromptOptions,
  AcpPromptResult,
  AcpSessionCreateOptions,
  AcpSessionHandle,
  AcpToolCallInfo,
  CachedToolCallMeta,
  StdioAcpClientOptions,
} from './acp/client.js';
export { AuditLogger } from './infra/permission/audit.js';
export { SlidingWindowRateLimiter } from './infra/permission/rate-limiter.js';
export { PermissionEngine, type GroupMembershipResolver } from './infra/permission/engine.js';
export type { ActorIdentity, AuditEvent, EffectivePermissions, TriggerCheckResult } from './infra/permission/types.js';
export { GroupRosterCache } from './infra/awareness/roster.js';
export {
  ContactDirectory,
  type DirectoryGroupRecord,
  type DirectoryPageResult,
  type DirectoryQueryOptions,
  type DirectorySummaryRecord,
  type DirectoryUserRecord,
} from './infra/directory/directory.js';
export { AwarenessEngine, type AwarenessEngineOptions } from './infra/awareness/engine.js';
export type {
  ActivityLevel,
  ActivityMetrics,
  AwarenessSnapshot,
  GroupConversationDigest,
  GroupRoster,
  GroupSpeakerStat,
  GroupThreadSummary,
  GroupTimelineEntry,
  GroupTopicTerm,
  InterventionDecision,
  MemberProfile,
  ReplyThreadEntry,
  TimelineEntryKind,
  TimelineReplyPreview,
  TriggerMode,
  WakeWordMatch,
} from './infra/awareness/types.js';
export { sanitizeFilenameSegment } from './infra/sandbox/filename.js';
export {
  DEFAULT_WORKSPACE_CLEANUP_INTERVAL_DAYS,
  DEFAULT_WORKSPACE_RETENTION_DAYS,
  WorkspaceManager,
  toOpaqueSandboxKey,
  toSafeScopeKey,
  type WorkspaceCleanupReport,
} from './infra/sandbox/workspace.js';
export {
  CodexSandboxExecutor,
  DockerSandboxExecutor,
  NodePermissionExecutor,
  NoopSandboxExecutor,
  createSandboxExecutor,
} from './infra/sandbox/executors.js';
export { SandboxManager } from './infra/sandbox/manager.js';
export type {
  QuotaStatus,
  SandboxExecRequest,
  SandboxExecResult,
  SandboxExecutor,
  SandboxWorkspace,
} from './infra/sandbox/types.js';
export { FirewallEngine, OUTBOUND_STAGE_IDS, type FirewallMessageBlock } from './infra/firewall/engine.js';
export {
  BUILTIN_DLP_RULES,
  BUILTIN_OUTBOUND_SEMANTIC_RULES,
  BUILTIN_PROMPT_INJECTION_RULES,
  BUILTIN_SEMANTIC_TEXT_RULES,
} from './infra/firewall/rules.js';
export type {
  FirewallDecisionRecord,
  FirewallMatch,
  FirewallStageId,
  FirewallStageStats,
  FirewallStageStatus,
  FirewallStageTrace,
  InboundFirewallAction,
  InboundFirewallVerdict,
  InboundInspectOptions,
  OutboundFirewallAction,
  OutboundFirewallRequest,
  OutboundFirewallVerdict,
} from './infra/firewall/types.js';
export { OpaqueIdMapper } from './bridge/opaque-ids.js';
export {
  ChatContextStore,
  type AssetKind,
  type ChatAssetDto,
  type ChatAvatarDto,
  type ChatGroupFileDto,
  type ChatGroupFilesDto,
  type ChatGroupFileSystemDto,
  type ChatGroupFolderDto,
  type ChatGroupHonorMemberDto,
  type ChatGroupInfoDto,
  type ChatGroupInfoResult,
  type ChatGroupNoticeDto,
  type ChatMemberDto,
  type ChatMemberLocationDto,
  type ChatMemberPersonaDto,
  type ChatMemberPersonaResult,
  type ChatMemberProfileDto,
  type ChatMemberProfileResult,
  type ChatMessageDto,
  type ReadAssetResult,
  type ReadWorkspaceFileResult,
  type WorkspaceFileEntry,
} from './bridge/chat-context-store.js';
export {
  MAX_QQ_AVATAR_BYTES,
  buildGroupAvatarUrls,
  buildUserAvatarUrls,
  detectAvatarImageMime,
  downloadQqBoundedBytes,
  extractMemberLocation,
  fetchQqAvatarBytes,
  formatEpochClock,
  isAllowedQqMediaUrl,
  normalizeRawGroupFilesListing,
  normalizeRawGroupFileSystemInfo,
  normalizeRawGroupHonors,
  normalizeRawGroupInfo,
  normalizeRawGroupNotices,
  normalizeRawMemberProfile,
  type NormalizedGroupFile,
  type NormalizedGroupFileSystemInfo,
  type NormalizedGroupFilesListing,
  type NormalizedGroupFolder,
  type NormalizedGroupHonorMember,
  type NormalizedGroupHonors,
  type NormalizedGroupInfo,
  type NormalizedGroupNotice,
  type NormalizedMemberProfile,
  type RawMemberLocation,
} from './bridge/qq-profile.js';
export {
  ChatMcpServer,
  type AdminAuditRecord,
  type ChatMcpOutboundCallbacks,
  type GroupModePatchInput,
  type McpSessionMode,
  type McpToolCallObservedEvent,
  type VirtualDeliveryRecord,
} from './bridge/chat-mcp-server.js';
export type { PersonMemoryHooks, PersonProfileOptions, PersonProfileResult } from './bridge/person-memory.js';
export { ContextBuffer, type ContextBufferSnapshot, type ContextMessage } from './bridge/context-buffer.js';
export {
  ConversationLoop,
  type LoopInfraHooks,
  type LoopInspectionSnapshot,
  type LoopStatus,
  type LoopTrackedSessionInfo,
  type MemoryRecallContextRequest,
  type MemoryRecallContextResult,
  type MemoryRecallProvider,
  type PrivateGroupMemoryResult,
} from './bridge/conversation-loop.js';
export { AcpBridge } from './bridge/bridge.js';
export type {
  AdminScheduledTaskSummary,
  ScheduleTaskInput,
  ScheduledTaskHooks,
  ScheduledTaskMode,
  ScheduledTaskSummary,
  ScheduledTaskWake,
  ScheduledTaskWakeResult,
} from './bridge/scheduled-tasks.js';
export {
  DEFAULT_SCHEDULED_TIMEZONE,
  MIN_CRON_INTERVAL_MS,
  computeNextCronRun,
  isValidTimeZone,
  normalizeCronExpression,
  parseCronExpression,
  parseScheduledScope,
  validateCronSchedule,
  type ParsedCronExpression,
  type ScheduledScopeTarget,
} from './bridge/scheduled-cron.js';
export {
  QQ_SINGLE_MESSAGE_MAX_CHARS,
  countGroupPromptMentions,
  countVisibleChars,
  formatMarkdownKindsZh,
  resolveGroupPromptMentions,
  stripMarkdownFormatting,
  type MarkdownStripResult,
  type ResolvedGroupPromptMention,
} from './bridge/reply-format.js';
export { getGlobalAcpSkillCatalog } from './acp/global-skills.js';
export type { ChatImageHooks } from './bridge/audio.js';
export {
  inspectGatewayModelSettings,
  resolveGatewayProviderEndpoint,
  resolveGatewayRoleEndpoint,
  updateGatewayProviderCredential,
  type GatewayModelCredentialStatus,
  type GatewayModelRole,
  type ResolvedGatewayProviderEndpoint,
  type ResolvedGatewayRoleEndpoint,
} from './infra/gateway/models.js';
export {
  GatewayHttpError,
  gatewayChatCompletion,
  gatewayCreateEmbeddings,
  normalizeOpenAiUrl,
  probeGatewayProvider,
  setGatewayEmbeddingUsageListener,
  type GatewayChatCompletionOptions,
  type GatewayChatCompletionResult,
  type GatewayChatMessage,
  type GatewayEmbeddingUsageEvent,
  type GatewayEmbeddingUsageListener,
  type GatewayEmbeddingsOptions,
  type GatewayEmbeddingsResult,
  type GatewayProviderProbeResult,
  type GatewayTokenUsage,
} from './infra/gateway/client.js';
export {
  IMAGE_SIZES,
  ImageGenerationError,
  MAX_GENERATED_IMAGE_BYTES,
  rasterImageMime,
  requestGeneratedImage,
  type ImageGenerationEndpoint,
  type ImageGenerationOutcome,
  type ImageGenerationRequest,
  type ImageReferenceInput,
  type WorkspaceRasterImage,
} from './infra/gateway/images.js';
export {
  MAX_DIRECT_EDIT_IMAGES,
  MAX_REFERENCE_IMAGES,
  buildMergedReferencePromptNote,
  composeCollageWithFfmpeg,
  convertGifFirstFrameToPng,
  isGifBuffer,
  packReferenceImages,
  planReferenceImageSlots,
  type CollageCompositor,
  type NamedRasterReference,
  type PackedReferenceImages,
} from './infra/gateway/image-compose.js';
export {
  MemberPersonaStore,
  GLOBAL_PERSONA_SCOPE_KEY,
  MAX_PERSONA_IMAGE_BYTES,
  MAX_PERSONA_NOTE_CHARS,
  assertValidPersonaUserId,
  normalizeAppearanceNote,
  normalizePersonaScopeKey,
  type PersonaImageSource,
  type PersonaNoteSource,
  type PersonaScopeKind,
  type PersonaUpdatedSource,
  type ResolvedMemberPersona,
  type StoredPersonaLayer,
  type UpsertMemberPersonaInput,
} from './infra/personas/store.js';
export {
  DomainEventBus,
  type CoreDomainEvent,
  type CoreDomainEventOf,
  type CoreDomainEventType,
} from './infra/events/domain-event-bus.js';
export { MAX_VIDEO_BYTES, VIDEO_MAX_WINDOW_SECONDS, detectVideoMime, downloadVideo, videoFileMime,
  type ChatVideoAsset, type ChatVideoEvidence, type ChatVideoRequest, type ChatVideoResult, type LocalVideoFile } from './bridge/video.js';
export {
  createCoreRuntime,
  type CoreRuntimeBundle,
  type CoreRuntimeOptions,
} from './runtime-factory.js';
export * from './infra/memory/index.js';
export * from './infra/humanlike/index.js';

export { TOOL_GROUPS, TOOL_GROUP_IDS, canUseGroup, roleToolGroups, type ToolGroup, type ToolGroupFlags } from './infra/permission/tool-groups.js';
export type { StickerHooks, StickerRef } from './bridge/stickers.js';
