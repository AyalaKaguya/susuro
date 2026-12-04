export interface MemoryRawMessage {
  readonly msg_id: string;
  readonly timestamp: number;
  readonly sender_id: string;
  readonly sender_name: string;
  readonly content: string;
  readonly reply_to?: string | null;
}

export type MemoryDatasetSourceType = 'builtin' | 'upload' | 'history' | 'live_scope';
export type MemoryWindowStrategy = 'count' | 'silence_gap';
export type MemoryRunMode = 'mock' | 'gateway' | 'env';
export type MemoryRunStatus = 'created' | 'running' | 'completed' | 'failed' | 'cancelled';
export type MemoryBatchStatus = 'pending' | 'running' | 'completed' | 'failed';
export type MemoryEntityType = 'Person' | 'Project' | 'Concept' | 'Event' | 'Place' | 'Other';
export type MemoryDiffOp = 'add' | 'update' | 'remove';
export type MemoryStageName = 'episodes' | 'graph' | 'social';
export type MemoryParseStatus = 'ok' | 'repaired' | 'failed';

export interface MemoryModelStatus {
  readonly ready: boolean;
  readonly llmProviderId?: string | null;
  readonly llmProviderName?: string | null;
  readonly llmModel?: string | null;
  readonly llmSourceRole?: 'memory' | null;
  readonly llmCredentialConfigured: boolean;
  readonly embeddingModel?: string | null;
  readonly embeddingUsingFallback: boolean;
  readonly vectorBackend: 'sqlite-vec' | 'cosine-fallback';
}

export interface MemoryScopeSummary {
  readonly scopeId: string;
  readonly label: string;
  readonly kind: 'group' | 'private';
  readonly ingestEnabled: boolean;
  readonly autoConsolidate: boolean;
  readonly recallEnabled: boolean;
  readonly totalMessages: number;
  readonly consolidatedMessages: number;
  readonly pendingMessages: number;
  readonly speakerCount: number;
  readonly lastMessageAt: number | null;
  readonly status: 'idle' | 'running' | 'failed';
  readonly errorMessage?: string | null;
  readonly episodeCount: number;
  readonly discardedCount: number;
  readonly entityCount: number;
  readonly relationCount: number;
  readonly profileCount: number;
  readonly slangCount: number;
  readonly updatedAt: string | null;
}

export interface MemoryBatchSummary {
  readonly runId: string;
  readonly batchId: string;
  readonly batchIndex: number;
  readonly startSeq: number;
  readonly endSeq: number;
  readonly msgCount: number;
  readonly startTs: number;
  readonly endTs: number;
  readonly status: MemoryBatchStatus;
  readonly errorMessage?: string | null;
  readonly startedAt?: string | null;
  readonly finishedAt?: string | null;
}

export interface MemoryScopeDetailResponse {
  readonly scope: MemoryScopeSummary;
  readonly modelStatus: MemoryModelStatus;
  readonly batches: readonly MemoryBatchSummary[];
  readonly settings: {
    readonly windowStrategy: MemoryWindowStrategy;
    readonly windowSize: number;
    readonly silenceGapMs: number;
  };
}

export interface MemoryScopeListResponse {
  readonly scopes: readonly MemoryScopeSummary[];
  readonly modelStatus: MemoryModelStatus;
}

export interface MemoryScopeConsolidateRequest {
  readonly action: 'step' | 'all';
  readonly batchId?: string;
  readonly windowStrategy?: MemoryWindowStrategy;
  readonly windowSize?: number;
  readonly silenceGapMs?: number;
}

export interface MemoryScopeMessagesResponse {
  readonly scopeId: string;
  readonly batchId?: string | null;
  readonly messages: readonly (MemoryRawMessage & { readonly seq: number; readonly batchId?: string | null })[];
  readonly total?: number;
  readonly hasMore?: boolean;
  readonly nextBeforeSeq?: number | null;
}

export interface MemoryEvidenceRequest {
  readonly msgIds: readonly string[];
}

export interface MemoryEvidenceResponse {
  readonly scopeId: string;
  readonly messages: Readonly<Record<string, MemoryRawMessage>>;
}

export interface MemoryHintsResponse {
  readonly scopeId: string;
  readonly entities: readonly string[];
  readonly slang: readonly string[];
}

export interface MemoryAudioMessage {
  readonly message: MemoryRawMessage;
  readonly status: 'pending' | 'ready' | 'failed';
  readonly audioText: string;
  readonly audio: readonly {
    readonly segmentIndex: number;
    readonly status: 'pending' | 'ready' | 'failed';
    readonly text?: string;
    readonly tags?: readonly string[];
    readonly durationMs?: number;
  }[];
}

export interface MemoryScopeAudioResponse {
  readonly scopeId: string;
  readonly messages: readonly MemoryAudioMessage[];
}

export interface MemoryImageMessage {
  readonly message: MemoryRawMessage;
  readonly status: 'pending' | 'ready' | 'failed';
  readonly imageText: string;
  readonly imageCount: number;
}

export interface MemoryScopeImagesResponse {
  readonly scopeId: string;
  readonly messages: readonly MemoryImageMessage[];
}

export interface MemoryEpisodeRecord {
  readonly id: string;
  readonly runId: string;
  readonly batchId: string;
  readonly title: string;
  readonly summary: string;
  readonly participants: readonly string[];
  readonly startTs: number;
  readonly endTs: number;
  readonly importance: number;
  readonly evidenceIds: readonly string[];
  readonly reason: string;
  readonly createdAt: string;
}

export interface MemoryDiscardedRecord {
  readonly id: string;
  readonly runId: string;
  readonly batchId: string;
  readonly msgId: string;
  readonly category: string;
  readonly evidenceIds: readonly string[];
  readonly reason: string;
  readonly createdAt: string;
}

export interface MemoryEpisodesResponse {
  readonly scopeId: string;
  readonly batchId?: string | null;
  readonly totalBatchMessages: number;
  readonly coveredMessageIds: readonly string[];
  readonly episodes: readonly MemoryEpisodeRecord[];
  readonly discarded: readonly MemoryDiscardedRecord[];
  readonly evidenceMessages: Readonly<Record<string, MemoryRawMessage>>;
  readonly totalEpisodes?: number;
  readonly totalDiscarded?: number;
  readonly hasMore?: boolean;
}

export interface MemoryEntityRecord {
  readonly entityId: string;
  readonly runId: string;
  readonly canonicalName: string;
  readonly entityType: MemoryEntityType;
  readonly externalId?: string | null;
  readonly aliases: readonly string[];
  readonly description: string;
  readonly firstBatchId: string;
  readonly lastBatchId: string;
  readonly mentionCount: number;
  readonly evidenceIds: readonly string[];
  readonly reason: string;
  readonly updatedAt: string;
}

export interface MemoryRelationRecord {
  readonly relationId: string;
  readonly runId: string;
  readonly sourceEntityId: string;
  readonly predicate: string;
  readonly targetEntityId: string;
  readonly confidence: number;
  readonly weight: number;
  readonly firstBatchId: string;
  readonly lastBatchId: string;
  readonly evidenceIds: readonly string[];
  readonly reason: string;
  readonly updatedAt: string;
}

export interface MemoryGraphResponse {
  readonly scopeId: string;
  readonly entities: readonly MemoryEntityRecord[];
  readonly relations: readonly MemoryRelationRecord[];
  readonly evidenceMessages: Readonly<Record<string, MemoryRawMessage>>;
  readonly totalEntities?: number;
  readonly totalRelations?: number;
  readonly truncated?: boolean;
}

export interface MemoryProfileDiffRecord {
  readonly id: string;
  readonly runId: string;
  readonly batchId: string;
  readonly personId: string;
  readonly personName: string;
  readonly field: string;
  readonly op: MemoryDiffOp;
  readonly oldValue: string | null;
  readonly newValue: string | null;
  readonly evidenceIds: readonly string[];
  readonly reason: string;
  readonly createdAt: string;
}

export interface MemoryProfileSnapshotRecord {
  readonly runId: string;
  readonly personId: string;
  readonly personName: string;
  readonly field: string;
  readonly value: string;
  readonly lastBatchId: string;
  readonly evidenceIds: readonly string[];
  readonly updatedAt: string;
}

export interface MemorySlangDiffRecord {
  readonly id: string;
  readonly runId: string;
  readonly batchId: string;
  readonly term: string;
  readonly op: MemoryDiffOp;
  readonly oldMeaning: string | null;
  readonly newMeaning: string | null;
  readonly examples: readonly string[];
  readonly evidenceIds: readonly string[];
  readonly reason: string;
  readonly createdAt: string;
}

export interface MemorySlangEntryRecord {
  readonly runId: string;
  readonly term: string;
  readonly meaning: string;
  readonly examples: readonly string[];
  readonly firstBatchId: string;
  readonly lastBatchId: string;
  readonly evidenceIds: readonly string[];
  readonly updatedAt: string;
}

export interface MemorySocialResponse {
  readonly scopeId: string;
  readonly batchId?: string | null;
  readonly profileDiffs: readonly MemoryProfileDiffRecord[];
  readonly profileSnapshots: readonly MemoryProfileSnapshotRecord[];
  readonly slangDiffs: readonly MemorySlangDiffRecord[];
  readonly slangEntries: readonly MemorySlangEntryRecord[];
  readonly evidenceMessages: Readonly<Record<string, MemoryRawMessage>>;
  readonly totalProfileSnapshots?: number;
  readonly totalProfileDiffs?: number;
  readonly totalSlangEntries?: number;
  readonly totalSlangDiffs?: number;
}

export interface MemoryTraceRetryEntry {
  readonly attempt: number;
  readonly error: string;
  readonly rawResponse: string;
}

export interface MemoryTraceSummary {
  readonly traceId: string;
  readonly runId: string;
  readonly batchId: string;
  readonly stage: MemoryStageName;
  readonly providerMode: MemoryRunMode;
  readonly model: string;
  readonly promptVersion: string;
  readonly parseStatus: MemoryParseStatus;
  readonly retryCount: number;
  readonly durationMs: number;
  readonly promptTokens: number | null;
  readonly cachedPromptTokens?: number | null;
  readonly completionTokens: number | null;
  readonly totalTokens: number | null;
  readonly errorMessage?: string | null;
  readonly createdAt: string;
}

export interface MemoryTraceDetail extends MemoryTraceSummary {
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly rawResponse: string;
  readonly retries: readonly MemoryTraceRetryEntry[];
}

export interface MemoryTracesResponse {
  readonly scopeId: string;
  readonly batchId?: string | null;
  readonly traces: readonly MemoryTraceSummary[];
  readonly total?: number;
  readonly hasMore?: boolean;
}

export interface MemoryVectorEpisodeHit {
  readonly score: number;
  readonly episode: MemoryEpisodeRecord;
  readonly linkedEntities: readonly MemoryEntityRecord[];
}

export interface MemoryVectorEntityHit {
  readonly score: number;
  readonly entity: MemoryEntityRecord;
}

export interface MemoryRecallTestRequest {
  readonly query: string;
  readonly senderName?: string;
  readonly topK?: number;
  readonly minScore?: number;
  readonly includeEpisodes?: boolean;
  readonly includeGraph?: boolean;
  readonly includeProfiles?: boolean;
  readonly includeSlang?: boolean;
}

export interface MemoryRecallTestResponse {
  readonly scopeId: string;
  readonly query: string;
  readonly durationMs: number;
  readonly vectorBackend: 'sqlite-vec' | 'cosine-fallback';
  readonly embeddingMode: 'gateway' | 'local-fallback';
  readonly audioMessages?: readonly MemoryAudioMessage[];
  readonly imageMessages?: readonly MemoryImageMessage[];
  readonly episodes: readonly MemoryVectorEpisodeHit[];
  readonly entities: readonly MemoryVectorEntityHit[];
  readonly relations: readonly MemoryRelationRecord[];
  readonly neighborEntities: readonly MemoryEntityRecord[];
  readonly profiles: readonly MemoryProfileSnapshotRecord[];
  readonly slang: readonly MemorySlangEntryRecord[];
  readonly evidenceMessages: Readonly<Record<string, MemoryRawMessage>>;
  readonly promptContextPreview: string;
  readonly estimatedTokens: number;
}
