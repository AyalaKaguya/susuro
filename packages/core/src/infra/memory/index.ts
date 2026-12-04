export * from './types.js';
export type { IdentityCleanupOptions, IdentityCleanupRunReport } from './identity-cleanup.js';
export {
  personWindowStart,
  type ArchiveSearchOptions, type ArchiveSearchResult, type MemoryRecallFocus,
  type PersonDossier, type PersonDossierOptions, type PersonIdentityHint, type PersonStats,
} from './people.js';
export {
  shouldAutoConsolidate,
  sliceMessagesIntoBatches,
  type AutoConsolidateTriggerReason,
  type SliceOptions,
} from './slicer.js';
export {
  SqliteVectorIndex,
  cosineSimilarity,
  localDeterministicEmbed,
  type VectorKind,
  type VectorSearchHit,
} from './vector-index.js';
export { MemoryConsolidationStore, type MemoryPendingSummary, type TraceInput } from './store.js';
export {
  MEMORY_PROMPT_VERSION,
  MEMORY_SHARED_SYSTEM_PREFIX,
  buildCombinedPrompt,
  buildEpisodesPrompt,
  buildGraphPrompt,
  buildSharedBatchPrefix,
  buildSocialPrompt,
  formatMessagesForPrompt,
  selectScopedSocialContext,
  type MemoryBuiltPrompt,
} from './prompts.js';
export { mergeGraphExtraction, normalizeEntityKey, type VectorEntityCandidate } from './graph-merger.js';
export { applySocialDiffs } from './social-reducer.js';
export {
  runMockEpisodesStage,
  runMockGraphStage,
  runMockSocialStage,
  type MockStageCallResult,
} from './mock-provider.js';
export {
  DEFAULT_EMBEDDING_L1_MAX,
  buildEmbeddingCacheKey,
  normalizeEmbeddingCacheText,
  wrapEmbeddingAdapterWithCache,
  type EmbeddingCacheWrapOptions,
} from './embedding-cache.js';
export {
  MemoryConsolidationEngine,
  createGatewayChatAdapter,
  createGatewayEmbeddingAdapter,
  type MemoryBatchExecutionResult,
  type MemoryChatCompletionAdapter,
  type MemoryConsolidationWorkingSet,
  type MemoryEmbeddingAdapter,
  type MemoryEmbeddingEndpointConfig,
  type MemoryLlmEndpointConfig,
  type MemoryPromptRecallInput,
  type MemoryPromptRecallResult,
  type RunBatchExecutionOptions,
} from './engine.js';
export {
  BUILTIN_SAMPLE_DATASET_ID,
  BUILTIN_SAMPLE_DATASET_NAME,
  BUILTIN_SAMPLE_MESSAGES,
} from './fixtures/sample-group-chat.js';
