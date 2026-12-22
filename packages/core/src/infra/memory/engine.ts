import { createHash, randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { OpaqueIdMapper } from '../../bridge/opaque-ids.js';
import {
  GatewayHttpError, gatewayChatCompletion, gatewayCreateEmbeddings,
  type GatewayChatCompletionOptions, type GatewayChatMessage,
} from '../gateway/client.js';
import { wrapEmbeddingAdapterWithCache } from './embedding-cache.js';
import { entityEmbeddingText, isIdentityAlias, normalizePersonName } from './identities.js';
import { MemoryModelBoundary } from './model-boundary.js';
import type { MemoryRecallFocus } from './people.js';
import { mergeGraphExtraction, type VectorEntityCandidate } from './graph-merger.js';
import {
  runMockEpisodesStage,
  runMockGraphStage,
  runMockSocialStage,
} from './mock-provider.js';
import {
  MEMORY_PROMPT_VERSION,
  buildCombinedPrompt,
  buildEpisodesPrompt,
  buildGraphPrompt,
  buildSocialPrompt,
} from './prompts.js';
import { sliceMessagesIntoBatches } from './slicer.js';
import { applySocialDiffs } from './social-reducer.js';
import type { MemoryConsolidationStore } from './store.js';
import {
  CombinedStageOutputSchema,
  EpisodesStageOutputSchema,
  GraphStageOutputSchema,
  SocialStageOutputSchema,
  extractJsonText,
  validateEvidenceIds,
  type CombinedStageOutput,
  type EpisodesStageOutput,
  type GraphStageOutput,
  type MemoryBatchSummary,
  type MemoryDiscardedRecord,
  type MemoryEntityRecord,
  type MemoryEntityType,
  type MemoryEpisodeRecord,
  type MemoryParseStatus,
  type MemoryProfileSnapshotRecord,
  type MemoryRawMessage,
  type MemoryRecallTestInput,
  type MemoryRecallTestResult,
  type MemoryRelationRecord,
  type MemoryRunDetailResponse,
  type MemoryRunMode,
  type MemorySlangEntryRecord,
  type MemoryStageName,
  type MemoryTraceRetryEntry,
  type MemoryVectorEntityHit,
  type MemoryVectorEpisodeHit,
  type MemoryVectorSearchResponse,
  type MemoryWindowStrategy,
  type SocialStageOutput,
} from './types.js';
import { localDeterministicEmbed } from './vector-index.js';

export interface MemoryChatCompletionAdapter {
  complete(input: {
    readonly stage: MemoryStageName;
    readonly batchId: string;
    readonly model: string;
    readonly systemPrompt: string;
    readonly userPrompt: string;
    readonly messages?: readonly GatewayChatMessage[];
    readonly promptCacheKey?: string;
  }): Promise<{
    readonly content: string;
    readonly durationMs: number;
    readonly promptTokens?: number;
    readonly cachedPromptTokens?: number;
    readonly completionTokens?: number;
    readonly totalTokens?: number;
  }>;
}

export interface MemoryEmbeddingAdapter {
  embed(inputs: readonly string[]): Promise<readonly Float32Array[]>;
}

export interface MemoryLlmEndpointConfig {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly model: string;
  readonly reasoningEffort?: GatewayChatCompletionOptions['reasoningEffort'];
}

export interface MemoryEmbeddingEndpointConfig {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly model: string;
}

export interface MemoryBatchExecutionResult {
  readonly run: MemoryRunDetailResponse;
  readonly batch: MemoryBatchSummary;
}

export interface MemoryConsolidationWorkingSet {
  readonly runId: string;
  entities: MemoryEntityRecord[];
  relations: MemoryRelationRecord[];
  profileSnapshots: MemoryProfileSnapshotRecord[];
  slangEntries: MemorySlangEntryRecord[];
}

export interface RunBatchExecutionOptions {
  readonly llmEndpoint?: MemoryLlmEndpointConfig;
  readonly embeddingEndpoint?: MemoryEmbeddingEndpointConfig;
  readonly chatAdapter?: MemoryChatCompletionAdapter;
  readonly embeddingAdapter?: MemoryEmbeddingAdapter;
  readonly keepRunStatusRunning?: boolean;
  readonly replyContextById?: Readonly<Record<string, MemoryRawMessage>>;
  readonly forceRecompute?: boolean;
  readonly workingSet?: MemoryConsolidationWorkingSet;
  readonly allowCombinedPass?: boolean;
  readonly identity?: {
    readonly scopeId: string;
    readonly botId: number;
    readonly groupIds: readonly number[];
    readonly userIds: readonly string[];
    readonly messageIds?: readonly string[];
  };
}

export interface MemoryPromptRecallInput {
  readonly query: string;
  readonly senderName?: string;
  readonly recentSpeakers?: readonly string[];
  readonly senderId?: string;
  readonly recentSpeakerIds?: readonly string[];
  readonly targetUserId?: string;
  readonly focus?: MemoryRecallFocus;
  readonly includeProfiles?: boolean;
  readonly topK?: number;
  readonly minScore?: number;
  readonly maxChars?: number;
  readonly episodeTimezoneOffsetHours?: number;
}

export interface MemoryPromptRecallResult {
  readonly formattedSection: string;
  readonly hitCount: number;
  readonly degraded: boolean;
  readonly mode: 'semantic' | 'lexical-fallback' | 'empty';
  readonly durationMs: number;
}

const MEMORY_CHAT_TIMEOUT_MS = 150_000;
const MAX_JSON_RETRIES = 2;
const NON_RETRYABLE_GATEWAY_STATUSES = new Set([400, 401, 402, 403, 404]);

function extractGatewayHttpStatus(error: unknown, message: string): number | undefined {
  if (error instanceof GatewayHttpError) return error.status;
  const match = /\(HTTP (\d{3})\)/u.exec(message);
  return match ? Number(match[1]) : undefined;
}

function isNonRetryableGatewayStatus(status: number | undefined): boolean {
  return status !== undefined && NON_RETRYABLE_GATEWAY_STATUSES.has(status);
}

export function createGatewayChatAdapter(endpoint: MemoryLlmEndpointConfig): MemoryChatCompletionAdapter {
  return {
    async complete(input) {
      const res = await gatewayChatCompletion({
        baseUrl: endpoint.baseUrl,
        apiKey: endpoint.apiKey,
        model: input.model || endpoint.model,
        systemPrompt: input.systemPrompt,
        userPrompt: input.userPrompt,
        ...(input.messages && input.messages.length > 0 ? { messages: input.messages } : {}),
        ...(input.promptCacheKey ? { promptCacheKey: input.promptCacheKey } : {}),
        jsonMode: true,
        reasoningEffort: endpoint.reasoningEffort,
        timeoutMs: MEMORY_CHAT_TIMEOUT_MS,
      });
      return {
        content: res.content,
        durationMs: res.durationMs,
        promptTokens: res.usage?.promptTokens,
        ...(res.usage?.cachedPromptTokens !== undefined
          ? { cachedPromptTokens: res.usage.cachedPromptTokens }
          : {}),
        completionTokens: res.usage?.completionTokens,
        totalTokens: res.usage?.totalTokens,
      };
    },
  };
}

export function createGatewayEmbeddingAdapter(
  endpoint?: MemoryEmbeddingEndpointConfig,
  timeoutMs?: number,
): MemoryEmbeddingAdapter {
  if (!endpoint) {
    return {
      async embed(inputs) {
        return inputs.map(text => localDeterministicEmbed(text));
      },
    };
  }
  return {
    async embed(inputs) {
      if (inputs.length === 0) return [];
      const res = await gatewayCreateEmbeddings({
        baseUrl: endpoint.baseUrl,
        apiKey: endpoint.apiKey,
        model: endpoint.model,
        inputs,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      return res.vectors.map(v => Float32Array.from(v));
    },
  };
}

function extractLexicalTerms(text: string): string[] {
  const cleaned = text.trim().toLowerCase();
  if (!cleaned) return [];
  const terms: string[] = [];
  const seen = new Set<string>();
  const push = (term: string) => {
    if (!term || seen.has(term) || terms.length >= 32) return;
    seen.add(term);
    terms.push(term);
  };

  for (const m of cleaned.matchAll(/[\p{Script=Latin}\d][\p{Script=Latin}\d_.-]{1,}/gu)) {
    push(m[0]);
  }
  for (const m of cleaned.matchAll(/[\p{Script=Han}]{2,}/gu)) {
    const run = m[0];
    if (run.length <= 4) push(run);
    for (let i = 0; i + 1 < run.length; i += 1) {
      push(run.slice(i, i + 2));
    }
  }
  return terms;
}

function scoreTextLexically(haystack: string, terms: readonly string[]): number {
  if (terms.length === 0) return 0;
  const lower = haystack.toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (lower.includes(term)) {
      score += term.length >= 3 ? 2 : 1;
    }
  }
  return score;
}

function appendBudgetedBlock(
  blocks: string[],
  heading: string,
  lines: readonly string[],
  remaining: { value: number },
): number {
  if (lines.length === 0 || remaining.value <= heading.length + 4) return 0;
  const accepted: string[] = [heading];
  let used = heading.length + 1;
  for (const line of lines) {
    const cost = line.length + 1;
    if (used + cost > remaining.value) continue;
    accepted.push(line);
    used += cost;
  }
  if (accepted.length > 1) {
    const block = accepted.join('\n');
    blocks.push(block);
    remaining.value -= block.length + 2;
  }
  return accepted.length - 1;
}

function normalizeAndVerifyEpisodes(raw: EpisodesStageOutput, validIds: ReadonlySet<string>): EpisodesStageOutput {
  const episodes: EpisodesStageOutput['episodes'] = [];
  for (const ep of raw.episodes) {
    const validEv = validateEvidenceIds(ep.evidence_ids, validIds);
    if (validEv.length === 0) {
      throw new Error(`Episode "${ep.title}" contains zero valid evidence_ids from current batch`);
    }
    episodes.push({ ...ep, evidence_ids: validEv });
  }

  const discarded: EpisodesStageOutput['discarded'] = [];
  for (const d of raw.discarded) {
    if (!validIds.has(d.msg_id.trim())) {
      throw new Error(`Discarded item references unknown msg_id "${d.msg_id}"`);
    }
    const validEv = validateEvidenceIds(d.evidence_ids, validIds, d.msg_id.trim());
    if (validEv.length === 0) {
      throw new Error(`Discarded item "${d.msg_id}" has no valid evidence_ids`);
    }
    discarded.push({ ...d, msg_id: d.msg_id.trim(), evidence_ids: validEv });
  }

  if (episodes.length === 0 && discarded.length === 0) {
    throw new Error('Episodes stage returned neither episodes nor discarded items');
  }
  return { episodes, discarded };
}

function normalizeAndVerifyGraph(raw: GraphStageOutput, validIds: ReadonlySet<string>): GraphStageOutput {
  const entities = raw.entities.map(ent => {
    const validEv = validateEvidenceIds(ent.evidence_ids, validIds);
    if (validEv.length === 0) {
      throw new Error(`Entity "${ent.canonical_name}" contains zero valid evidence_ids from current batch`);
    }
    return { ...ent, evidence_ids: validEv };
  });

  const relations = raw.relations.map(rel => {
    const validEv = validateEvidenceIds(rel.evidence_ids, validIds);
    if (validEv.length === 0) {
      throw new Error(`Relation "${rel.source} -> ${rel.target}" contains zero valid evidence_ids from current batch`);
    }
    return { ...rel, evidence_ids: validEv };
  });

  return { entities, relations };
}

function normalizeAndVerifySocial(raw: SocialStageOutput, validIds: ReadonlySet<string>): SocialStageOutput {
  const profile_diffs = raw.profile_diffs.map(diff => {
    const validEv = validateEvidenceIds(diff.evidence_ids, validIds);
    if (validEv.length === 0) {
      throw new Error(`Profile diff "${diff.person_name}.${diff.field}" contains zero valid evidence_ids`);
    }
    return { ...diff, evidence_ids: validEv };
  });

  const slang_diffs = raw.slang_diffs.map(diff => {
    const validEv = validateEvidenceIds(diff.evidence_ids, validIds);
    if (validEv.length === 0) {
      throw new Error(`Slang diff "${diff.term}" contains zero valid evidence_ids`);
    }
    return { ...diff, evidence_ids: validEv };
  });

  return { profile_diffs, slang_diffs };
}

function hashStageInput(parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function normalizeAndVerifyCombined(raw: CombinedStageOutput, validIds: ReadonlySet<string>): {
  readonly episodesStage: EpisodesStageOutput;
  readonly graphStage: GraphStageOutput;
  readonly socialStage: SocialStageOutput;
} {
  return {
    episodesStage: normalizeAndVerifyEpisodes({ episodes: raw.episodes, discarded: raw.discarded }, validIds),
    graphStage: normalizeAndVerifyGraph({ entities: raw.entities, relations: raw.relations }, validIds),
    socialStage: normalizeAndVerifySocial({ profile_diffs: raw.profile_diffs, slang_diffs: raw.slang_diffs }, validIds),
  };
}

export class MemoryConsolidationEngine {
  private readonly l1EmbeddingCache = new Map<string, Float32Array>();

  constructor(readonly store: MemoryConsolidationStore) {}

  private modelMapper(datasetId: string, identity?: RunBatchExecutionOptions['identity'], messageCapacity?: number): OpaqueIdMapper {
    const scopeId = identity?.scopeId ?? (datasetId.startsWith('scope:') ? datasetId.slice(6) : datasetId);
    const mapper = new OpaqueIdMapper(scopeId, identity?.botId ?? 0, { persistence: this.store, messageCapacity });
    const known = this.store.listDatasetIdentityIds(datasetId);
    mapper.registerSensitiveUserIds(known.userIds);
    mapper.registerSensitiveUserIds(identity?.userIds ?? []);
    mapper.registerSensitiveGroupIds(identity?.groupIds ?? []);
    mapper.registerSensitiveMessageIds(known.messageIds);
    mapper.registerSensitiveMessageIds(identity?.messageIds ?? []);
    return mapper;
  }

  createWorkingSet(runId: string): MemoryConsolidationWorkingSet {
    const graph = this.store.queryGraph(runId);
    const social = this.store.querySocial(runId);
    return {
      runId,
      entities: [...graph.entities],
      relations: [...graph.relations],
      profileSnapshots: [...social.profileSnapshots],
      slangEntries: [...social.slangEntries],
    };
  }

  private getCachedEmbeddingAdapter(
    mode: MemoryRunMode,
    runEmbeddingModel: string | null | undefined,
    options?: {
      readonly embeddingEndpoint?: MemoryEmbeddingEndpointConfig;
      readonly embeddingAdapter?: MemoryEmbeddingAdapter;
      readonly embeddingTimeoutMs?: number;
    },
  ): MemoryEmbeddingAdapter {
    const rawAdapter = options?.embeddingAdapter
      ?? createGatewayEmbeddingAdapter(
        mode === 'mock' ? undefined : options?.embeddingEndpoint,
        options?.embeddingTimeoutMs,
      );
    const cacheModel = mode === 'mock' && !options?.embeddingAdapter
      ? 'local-bigram-128d'
      : (options?.embeddingEndpoint?.model ?? runEmbeddingModel ?? 'default');
    return wrapEmbeddingAdapterWithCache(rawAdapter, {
      model: cacheModel,
      store: this.store,
      l1Cache: this.l1EmbeddingCache,
    });
  }

  createRun(input: {
    readonly datasetId: string;
    readonly mode: MemoryRunMode;
    readonly providerId?: string | null;
    readonly model: string;
    readonly embeddingModel?: string | null;
    readonly windowStrategy: MemoryWindowStrategy;
    readonly windowSize: number;
    readonly silenceGapMs?: number;
  }): MemoryRunDetailResponse {
    const dataset = this.store.getDataset(input.datasetId);
    if (!dataset) {
      throw new Error(`Dataset "${input.datasetId}" not found`);
    }
    const messages = this.store.getDatasetMessages(input.datasetId);
    const silenceGapMs = input.silenceGapMs ?? 20 * 60_000;
    const batches = sliceMessagesIntoBatches(messages, {
      strategy: input.windowStrategy,
      windowSize: input.windowSize,
      silenceGapMs,
    });
    return this.store.createRunWithBatches({
      datasetId: input.datasetId,
      mode: input.mode,
      providerId: input.providerId,
      model: input.model,
      embeddingModel: input.embeddingModel,
      promptVersion: MEMORY_PROMPT_VERSION,
      windowStrategy: input.windowStrategy,
      windowSize: input.windowSize,
      silenceGapMs,
      batches,
    });
  }

  private async runJsonStageWithRetries<T>(input: {
    readonly runId: string;
    readonly batchId: string;
    readonly stage: MemoryStageName;
    readonly mode: MemoryRunMode;
    readonly model: string;
    readonly promptVersion?: string;
    readonly systemPrompt: string;
    readonly userPrompt: string;
    readonly messages?: readonly GatewayChatMessage[];
    readonly promptCacheKey?: string;
    readonly schema: z.ZodType<T>;
    readonly verify: (parsed: T) => T;
    readonly sanitizeText: (text: string) => string;
    readonly chatAdapter: MemoryChatCompletionAdapter;
  }): Promise<T> {
    const promptVersion = input.promptVersion ?? MEMORY_PROMPT_VERSION;
    const retries: MemoryTraceRetryEntry[] = [];
    let currentUserPrompt = input.userPrompt;
    let currentMessages: GatewayChatMessage[] | undefined = input.messages ? [...input.messages] : undefined;
    let totalDurationMs = 0;
    let promptTokens = 0;
    let cachedPromptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;
    let hasUsage = false;
    let hasCachedUsage = false;

    for (let attempt = 1; attempt <= 1 + MAX_JSON_RETRIES; attempt += 1) {
      let rawResponseForAttempt = '';
      let completedCall = false;
      try {
        const res = await input.chatAdapter.complete({
          stage: input.stage,
          batchId: input.batchId,
          model: input.model,
          systemPrompt: input.systemPrompt,
          userPrompt: currentUserPrompt,
          ...(currentMessages ? { messages: currentMessages } : {}),
          ...(input.promptCacheKey ? { promptCacheKey: input.promptCacheKey } : {}),
        });
        completedCall = true;
        totalDurationMs += res.durationMs;
        if (typeof res.promptTokens === 'number') {
          promptTokens += res.promptTokens;
          hasUsage = true;
        }
        if (typeof res.cachedPromptTokens === 'number') {
          cachedPromptTokens += res.cachedPromptTokens;
          hasCachedUsage = true;
        }
        if (typeof res.completionTokens === 'number') {
          completionTokens += res.completionTokens;
          hasUsage = true;
        }
        if (typeof res.totalTokens === 'number') {
          totalTokens += res.totalTokens;
          hasUsage = true;
        }

        rawResponseForAttempt = input.sanitizeText(res.content);
        const jsonText = extractJsonText(res.content);
        const parsedJson = JSON.parse(jsonText) as unknown;
        const validated = input.schema.parse(parsedJson);
        const verified = input.verify(validated);

        const parseStatus: MemoryParseStatus = attempt === 1 ? 'ok' : 'repaired';
        this.store.saveTrace({
          runId: input.runId,
          batchId: input.batchId,
          stage: input.stage,
          providerMode: input.mode,
          model: input.model,
          promptVersion,
          systemPrompt: input.systemPrompt,
          userPrompt: input.userPrompt,
          rawResponse: rawResponseForAttempt,
          parseStatus,
          retryCount: retries.length,
          retries,
          durationMs: totalDurationMs,
          promptTokens: hasUsage ? promptTokens : null,
          cachedPromptTokens: hasCachedUsage ? cachedPromptTokens : null,
          completionTokens: hasUsage ? completionTokens : null,
          totalTokens: hasUsage ? (totalTokens || promptTokens + completionTokens) : null,
          errorMessage: null,
        });

        return verified;
      } catch (error) {
        const message = input.sanitizeText(error instanceof Error ? error.message : String(error));
        retries.push({
          attempt,
          error: message,
          rawResponse: rawResponseForAttempt,
        });

        const httpStatus = !completedCall ? extractGatewayHttpStatus(error, message) : undefined;
        const stopImmediately = !completedCall
          ? (isNonRetryableGatewayStatus(httpStatus) || attempt > MAX_JSON_RETRIES)
          : attempt > MAX_JSON_RETRIES;

        if (stopImmediately) {
          this.store.saveTrace({
            runId: input.runId,
            batchId: input.batchId,
            stage: input.stage,
            providerMode: input.mode,
            model: input.model,
            promptVersion,
            systemPrompt: input.systemPrompt,
            userPrompt: input.userPrompt,
            rawResponse: rawResponseForAttempt,
            parseStatus: 'failed',
            retryCount: retries.length - 1,
            retries,
            durationMs: totalDurationMs,
            promptTokens: hasUsage ? promptTokens : null,
            cachedPromptTokens: hasCachedUsage ? cachedPromptTokens : null,
            completionTokens: hasUsage ? completionTokens : null,
            totalTokens: hasUsage ? (totalTokens || promptTokens + completionTokens) : null,
            errorMessage: message,
          });
          throw error;
        }

        if (!completedCall) {
          // Transient transport/rate-limit/5xx error: retry cleanly without sending JSON-repair instructions.
          continue;
        }

        const repairInstruction = [
          `你上一次的输出未通过 JSON/Schema 校验，具体错误：${message}`,
          '请严格修复错误并返回纯 JSON，所有 evidence_ids 必须准确来自本批次行首的 mN 消息句柄。',
        ].join('\n');
        currentUserPrompt = `${input.userPrompt}\n\n${repairInstruction}`;
        if (currentMessages) {
          currentMessages = [
            ...currentMessages,
            { role: 'assistant', content: rawResponseForAttempt || '(empty)' },
            { role: 'user', content: repairInstruction },
          ];
        }
      }
    }

    throw new Error(`Stage ${input.stage} exhausted retries`);
  }

  async runSingleBatch(
    runId: string,
    targetBatchId?: string,
    options: RunBatchExecutionOptions = {},
  ): Promise<MemoryBatchExecutionResult> {
    const detail = this.store.getRunDetail(runId);
    if (!detail) {
      throw new Error(`Run "${runId}" not found`);
    }
    const batch = targetBatchId
      ? this.store.getBatch(runId, targetBatchId)
      : this.store.getNextPendingBatch(runId);

    if (!batch) {
      throw new Error(targetBatchId ? `Batch "${targetBatchId}" not found` : 'No pending batches remaining');
    }

    const batchMessages = this.store.getBatchMessages(runId, batch.batchId);
    if (batchMessages.length === 0) {
      throw new Error(`Batch "${batch.batchId}" has 0 messages`);
    }

    const replyIds = [...new Set(
      batchMessages
        .map(m => m.reply_to)
        .filter((id): id is string => Boolean(id)),
    )];
    const localReplies = this.store.getMessagesByIds(detail.run.datasetId, replyIds);
    const replyContextById: Record<string, MemoryRawMessage> = {
      ...localReplies,
      ...(options.replyContextById ?? {}),
    };

    const mode = detail.run.mode;
    const validMsgIds = new Set(batchMessages.map(m => m.msg_id));
    const mapper = this.modelMapper(detail.run.datasetId, options.identity, Infinity);
    const boundary = new MemoryModelBoundary(mapper, batchMessages, replyContextById);
    const cachedEmbedder = this.getCachedEmbeddingAdapter(mode, detail.run.embeddingModel, {
      embeddingEndpoint: options.embeddingEndpoint,
      embeddingAdapter: options.embeddingAdapter,
    });
    const embeddingAdapter: MemoryEmbeddingAdapter = { embed: texts => cachedEmbedder.embed(texts.map(boundary.text)) };

    let chatAdapter = options.chatAdapter;
    if (!chatAdapter && mode !== 'mock') {
      if (!options.llmEndpoint) {
        throw new Error(`Run mode "${mode}" requires an LLM endpoint configuration`);
      }
      chatAdapter = createGatewayChatAdapter(options.llmEndpoint);
    }

    const promptCacheKey = `susuro:memory:${MEMORY_PROMPT_VERSION}:${hashStageInput([boundary.messages]).slice(0, 32)}`;
    const forceRecompute = Boolean(options.forceRecompute);
    const useWorkingSet = Boolean(options.workingSet && options.workingSet.runId === runId);

    this.store.updateRunStatus(runId, 'running', null);
    this.store.updateBatchStatus(runId, batch.batchId, 'running', null);

    try {
      const getGraphState = () => (
        useWorkingSet
          ? { entities: options.workingSet!.entities, relations: options.workingSet!.relations }
          : this.store.queryGraph(runId)
      );
      const getSocialState = () => (
        useWorkingSet
          ? { profileSnapshots: options.workingSet!.profileSnapshots, slangEntries: options.workingSet!.slangEntries }
          : this.store.querySocial(runId)
      );

      // Helper: persist Episode Stage + vectors + checkpoint
      const persistEpisodesStage = async (episodesStage: EpisodesStageOutput) => {
        const episodeInputs: Array<Omit<MemoryEpisodeRecord, 'createdAt'>> = episodesStage.episodes.map(ep => {
          const evMsgs = batchMessages.filter(m => ep.evidence_ids.includes(m.msg_id));
          const fallbackStart = evMsgs[0]?.timestamp ?? batch.startTs;
          const fallbackEnd = evMsgs[evMsgs.length - 1]?.timestamp ?? batch.endTs;
          return {
            id: `ep-${randomUUID().slice(0, 8)}`,
            runId,
            batchId: batch.batchId,
            title: ep.title,
            summary: ep.summary,
            participants: ep.participants.length > 0
              ? ep.participants
              : [...new Set(evMsgs.map(m => boundary.text(m.sender_name)))],
            startTs: ep.start_ts ?? fallbackStart,
            endTs: ep.end_ts ?? fallbackEnd,
            importance: ep.importance,
            evidenceIds: ep.evidence_ids,
            reason: ep.reason,
          };
        });

        const discardedInputs: Array<Omit<MemoryDiscardedRecord, 'createdAt'>> = episodesStage.discarded.map(d => ({
          id: `dis-${randomUUID().slice(0, 8)}`,
          runId,
          batchId: batch.batchId,
          msgId: d.msg_id,
          category: d.category,
          evidenceIds: d.evidence_ids && d.evidence_ids.length > 0 ? d.evidence_ids : [d.msg_id],
          reason: d.reason,
        }));

        const savedEpStage = this.store.saveEpisodesStage(runId, batch.batchId, episodeInputs, discardedInputs);
        if (savedEpStage.episodes.length > 0) {
          const texts = savedEpStage.episodes.map(e => `${e.title}\n${e.summary}`);
          const epVecs = await embeddingAdapter.embed(texts);
          savedEpStage.episodes.forEach((ep, idx) => {
            const vec = epVecs[idx];
            if (vec) {
              this.store.vectorIndex.upsert(runId, 'episode', ep.id, vec, `${ep.title}: ${ep.summary}`);
            }
          });
        }
        return savedEpStage;
      };

      const commitGraphAndSocial = async (params: {
        readonly existingGraph: { readonly entities: readonly MemoryEntityRecord[]; readonly relations: readonly MemoryRelationRecord[] };
        readonly socialSnapshot: { readonly profileSnapshots: readonly MemoryProfileSnapshotRecord[]; readonly slangEntries: readonly MemorySlangEntryRecord[] };
        readonly graphStage: GraphStageOutput;
        readonly socialStage: SocialStageOutput;
      }) => {
        const vectorCandidatesByName = new Map<string, VectorEntityCandidate[]>();
        const entityTextVectorMemo = new Map<string, Float32Array>();

        if (params.graphStage.entities.length > 0 && params.existingGraph.entities.length > 0) {
          const queryTexts = params.graphStage.entities.map(e => entityEmbeddingText(e.canonical_name, e.aliases, e.description));
          const vecs = await embeddingAdapter.embed(queryTexts);
          params.graphStage.entities.forEach((ent, idx) => {
            const qv = vecs[idx];
            if (!qv) return;
            entityTextVectorMemo.set(queryTexts[idx]!, qv);
            const hits = this.store.vectorIndex.searchTopK(runId, 'entity', qv, 3, 0.72);
            if (hits.length > 0) {
              vectorCandidatesByName.set(
                ent.canonical_name,
                hits.map(h => ({ entityId: h.itemId, score: h.score })),
              );
            }
          });
        }

        const mergedGraph = mergeGraphExtraction({
          runId,
          batchId: batch.batchId,
          existingEntities: params.existingGraph.entities,
          existingRelations: params.existingGraph.relations,
          extracted: params.graphStage,
          vectorCandidatesByName,
        });
        this.store.saveGraphStage(runId, mergedGraph.entities, mergedGraph.relations);

        const touchedEntities = mergedGraph.entities.filter(e => mergedGraph.touchedEntityIds.includes(e.entityId));
        if (touchedEntities.length > 0) {
          const entTexts = touchedEntities.map(e => entityEmbeddingText(e.canonicalName, e.aliases, e.description));
          const missingIdx: number[] = [];
          const missingTexts: string[] = [];
          const resolvedVecs: Array<Float32Array | undefined> = entTexts.map((text, idx) => {
            const memo = entityTextVectorMemo.get(text);
            if (memo) return memo;
            missingIdx.push(idx);
            missingTexts.push(text);
            return undefined;
          });
          if (missingTexts.length > 0) {
            const computed = await embeddingAdapter.embed(missingTexts);
            missingIdx.forEach((targetIdx, j) => {
              resolvedVecs[targetIdx] = computed[j];
            });
          }
          touchedEntities.forEach((ent, idx) => {
            const vec = resolvedVecs[idx];
            if (vec) {
              this.store.vectorIndex.upsert(
                runId,
                'entity',
                ent.entityId,
                vec,
                `${ent.canonicalName} [${ent.entityType}] ${ent.aliases.join('/')}`,
              );
            }
          });
        }

        const mergedSocial = applySocialDiffs({
          runId,
          batchId: batch.batchId,
          currentProfiles: params.socialSnapshot.profileSnapshots,
          currentSlang: params.socialSnapshot.slangEntries,
          extracted: params.socialStage,
        });
        this.store.saveSocialStage(
          runId,
          batch.batchId,
          mergedSocial.profileDiffs,
          mergedSocial.profileSnapshots,
          mergedSocial.slangDiffs,
          mergedSocial.slangEntries,
        );

        if (useWorkingSet && options.workingSet) {
          options.workingSet.entities = [...mergedGraph.entities];
          options.workingSet.relations = [...mergedGraph.relations];
          options.workingSet.profileSnapshots = [...mergedSocial.profileSnapshots];
          options.workingSet.slangEntries = [...mergedSocial.slangEntries];
        }
      };

      const epPrompt = buildEpisodesPrompt(batch.batchId, boundary.messages, boundary.replies);
      const checkpointInput = [batch.batchId, detail.run.model, MEMORY_PROMPT_VERSION, batchMessages.map(row => [row.msg_id, row.sender_id])];
      if (options.llmEndpoint?.reasoningEffort) checkpointInput.push(options.llmEndpoint.reasoningEffort);
      const episodesInputHash = hashStageInput([...checkpointInput, epPrompt.userPrompt]);
      const epCheckpoint = !forceRecompute ? this.store.getBatchCheckpoint(runId, batch.batchId, 'episodes') : undefined;
      const hasAnyCheckpoint = Boolean(
        epCheckpoint?.promptVersion === MEMORY_PROMPT_VERSION
        || (!forceRecompute && this.store.getBatchCheckpoint(runId, batch.batchId, 'graph')?.promptVersion === MEMORY_PROMPT_VERSION)
        || (!forceRecompute && this.store.getBatchCheckpoint(runId, batch.batchId, 'social')?.promptVersion === MEMORY_PROMPT_VERSION),
      );

      // Iter 3: Low-density single-pass combined consolidation (<= 8 messages, gateway mode, no prior partial checkpoint)
      if (
        options.allowCombinedPass
        && mode !== 'mock'
        && chatAdapter
        && batchMessages.length <= 8
        && !hasAnyCheckpoint
      ) {
        this.store.clearBatchArtifacts(runId, batch.batchId);
        const existingGraph = getGraphState();
        const socialSnapshot = getSocialState();
        const recallQuery = boundary.messages.map(m => `${m.sender_name}: ${m.content}`).join(' ').slice(0, 800);
        const [recallVec] = recallQuery ? await embeddingAdapter.embed([recallQuery]) : [];
        const recalledHits = recallVec
          ? this.store.vectorIndex.searchTopK(runId, 'entity', recallVec, 12, 0.25)
          : [];
        const candidateEntityIds = [...new Set([
          ...recalledHits.map(h => h.itemId),
          ...existingGraph.entities.slice(0, 12).map(e => e.entityId),
        ])];
        const candidateEntities = this.store.getEntitiesByIds(runId, candidateEntityIds);

        const combinedPrompt = buildCombinedPrompt({
          batchId: batch.batchId,
          messages: boundary.messages,
          candidateEntities: boundary.entities(candidateEntities),
          currentProfiles: boundary.profiles(socialSnapshot.profileSnapshots),
          currentSlang: boundary.slang(socialSnapshot.slangEntries),
          replyContextById: boundary.replies,
        });

        const combinedResult = await this.runJsonStageWithRetries({
          runId,
          batchId: batch.batchId,
          stage: 'episodes',
          mode,
          model: detail.run.model,
          promptVersion: `${MEMORY_PROMPT_VERSION}:combined`,
          systemPrompt: combinedPrompt.systemPrompt,
          userPrompt: combinedPrompt.userPrompt,
          messages: combinedPrompt.messages,
          promptCacheKey,
          schema: CombinedStageOutputSchema,
          verify: parsed => {
            const decoded = normalizeAndVerifyCombined({
              ...boundary.decodeEpisodes(parsed), ...boundary.decodeGraph(parsed), ...boundary.decodeSocial(parsed),
            }, validMsgIds);
            return { ...decoded.episodesStage, ...decoded.graphStage, ...decoded.socialStage };
          },
          sanitizeText: boundary.text,
          chatAdapter,
        });
        await persistEpisodesStage(combinedResult);
        await commitGraphAndSocial({
          existingGraph,
          socialSnapshot,
          graphStage: combinedResult,
          socialStage: combinedResult,
        });

        this.store.clearBatchCheckpoints(runId, batch.batchId);
        this.store.updateBatchStatus(runId, batch.batchId, 'completed', null);
        const nextPending = this.store.getNextPendingBatch(runId);
        const nextRunStatus = nextPending
          ? (options.keepRunStatusRunning ? 'running' : 'created')
          : 'completed';
        this.store.updateRunStatus(runId, nextRunStatus, null);

        const updatedDetail = this.store.getRunDetail(runId)!;
        const updatedBatch = updatedDetail.batches.find(b => b.batchId === batch.batchId)!;
        return { run: updatedDetail, batch: updatedBatch };
      }

      // Stage 1: Episodes & Discarded (resume from checkpoint if valid)
      let episodesStage: EpisodesStageOutput | undefined;
      let savedEpStage: { readonly episodes: MemoryEpisodeRecord[]; readonly discarded: MemoryDiscardedRecord[] } | undefined;

      if (epCheckpoint && epCheckpoint.promptVersion === MEMORY_PROMPT_VERSION && epCheckpoint.inputHash === episodesInputHash) {
        try {
          const existingSaved = this.store.queryEpisodesAndDiscarded(runId, batch.batchId);
          if (existingSaved.totalEpisodes > 0 || existingSaved.totalDiscarded > 0) {
            episodesStage = normalizeAndVerifyEpisodes(
              EpisodesStageOutputSchema.parse(JSON.parse(epCheckpoint.outputJson)),
              validMsgIds,
            );
            savedEpStage = { episodes: existingSaved.episodes, discarded: existingSaved.discarded };
          }
        } catch {
          episodesStage = undefined;
          savedEpStage = undefined;
        }
      }

      if (!episodesStage || !savedEpStage) {
        this.store.clearBatchArtifacts(runId, batch.batchId);
        if (chatAdapter) {
          episodesStage = await this.runJsonStageWithRetries({
            runId,
            batchId: batch.batchId,
            stage: 'episodes',
            mode,
            model: detail.run.model,
            systemPrompt: epPrompt.systemPrompt,
            userPrompt: epPrompt.userPrompt,
            messages: epPrompt.messages,
            promptCacheKey,
            schema: EpisodesStageOutputSchema,
            verify: parsed => normalizeAndVerifyEpisodes(boundary.decodeEpisodes(parsed), validMsgIds),
            sanitizeText: boundary.text,
            chatAdapter,
          });
        } else {
          const mockEp = runMockEpisodesStage(batch.batchId, boundary.messages);
          episodesStage = normalizeAndVerifyEpisodes(boundary.decodeEpisodes(mockEp.output), validMsgIds);
          this.store.saveTrace({
            runId,
            batchId: batch.batchId,
            stage: 'episodes',
            providerMode: 'mock',
            model: detail.run.model,
            promptVersion: MEMORY_PROMPT_VERSION,
            systemPrompt: epPrompt.systemPrompt,
            userPrompt: epPrompt.userPrompt,
            rawResponse: mockEp.rawResponse,
            parseStatus: 'ok',
            retryCount: 0,
            retries: [],
            durationMs: mockEp.durationMs,
            promptTokens: mockEp.promptTokens,
            completionTokens: mockEp.completionTokens,
            totalTokens: mockEp.totalTokens,
            errorMessage: null,
          });
        }
        savedEpStage = await persistEpisodesStage(episodesStage);
        this.store.saveBatchCheckpoint({
          runId,
          batchId: batch.batchId,
          stage: 'episodes',
          promptVersion: MEMORY_PROMPT_VERSION,
          inputHash: episodesInputHash,
          outputJson: JSON.stringify(episodesStage),
        });
      }

      // Prepare Stage 2 (Graph) and Stage 3 (Social) inputs from working set or snapshots
      const existingGraph = getGraphState();
      const socialSnapshot = getSocialState();

      const recallQuery = [
        ...savedEpStage.episodes.map(e => e.title),
        ...[...new Set(boundary.messages.map(m => m.sender_name))],
      ].join(' ');
      const [recallVec] = recallQuery ? await embeddingAdapter.embed([recallQuery]) : [];
      const recalledHits = recallVec
        ? this.store.vectorIndex.searchTopK(runId, 'entity', recallVec, 12, 0.25)
        : [];
      const candidateEntityIds = [...new Set([
        ...recalledHits.map(h => h.itemId),
        ...existingGraph.entities.slice(0, 12).map(e => e.entityId),
      ])];
      const candidateEntities = this.store.getEntitiesByIds(runId, candidateEntityIds);
      const promptEpisodes = boundary.episodesForPrompt(episodesStage);
      const promptProfiles = boundary.profiles(socialSnapshot.profileSnapshots);
      const promptSlang = boundary.slang(socialSnapshot.slangEntries);

      const graphPrompt = buildGraphPrompt({
        batchId: batch.batchId,
        messages: boundary.messages,
        episodesStage: promptEpisodes,
        candidateEntities: boundary.entities(candidateEntities),
        replyContextById: boundary.replies,
      });
      const socialPrompt = buildSocialPrompt({
        batchId: batch.batchId,
        messages: boundary.messages,
        episodesStage: promptEpisodes,
        currentProfiles: promptProfiles,
        currentSlang: promptSlang,
        replyContextById: boundary.replies,
      });

      const graphInputHash = hashStageInput([...checkpointInput, graphPrompt.userPrompt]);
      const socialInputHash = hashStageInput([...checkpointInput, socialPrompt.userPrompt]);
      const graphCheckpoint = !forceRecompute ? this.store.getBatchCheckpoint(runId, batch.batchId, 'graph') : undefined;
      const socialCheckpoint = !forceRecompute ? this.store.getBatchCheckpoint(runId, batch.batchId, 'social') : undefined;

      const [graphStage, socialStage] = await Promise.all([
        (async (): Promise<GraphStageOutput> => {
          if (graphCheckpoint && graphCheckpoint.promptVersion === MEMORY_PROMPT_VERSION && graphCheckpoint.inputHash === graphInputHash) {
            try {
              return normalizeAndVerifyGraph(
                GraphStageOutputSchema.parse(JSON.parse(graphCheckpoint.outputJson)),
                validMsgIds,
              );
            } catch {
              // Fall through to recompute
            }
          }
          let out: GraphStageOutput;
          if (chatAdapter) {
            out = await this.runJsonStageWithRetries({
              runId,
              batchId: batch.batchId,
              stage: 'graph',
              mode,
              model: detail.run.model,
              systemPrompt: graphPrompt.systemPrompt,
              userPrompt: graphPrompt.userPrompt,
              messages: graphPrompt.messages,
              promptCacheKey,
              schema: GraphStageOutputSchema,
              verify: parsed => normalizeAndVerifyGraph(boundary.decodeGraph(parsed), validMsgIds),
              sanitizeText: boundary.text,
              chatAdapter,
            });
          } else {
            const mockGraph = runMockGraphStage(batch.batchId, boundary.messages, promptEpisodes);
            out = normalizeAndVerifyGraph(boundary.decodeGraph(mockGraph.output), validMsgIds);
            this.store.saveTrace({
              runId,
              batchId: batch.batchId,
              stage: 'graph',
              providerMode: 'mock',
              model: detail.run.model,
              promptVersion: MEMORY_PROMPT_VERSION,
              systemPrompt: graphPrompt.systemPrompt,
              userPrompt: graphPrompt.userPrompt,
              rawResponse: mockGraph.rawResponse,
              parseStatus: 'ok',
              retryCount: 0,
              retries: [],
              durationMs: mockGraph.durationMs,
              promptTokens: mockGraph.promptTokens,
              completionTokens: mockGraph.completionTokens,
              totalTokens: mockGraph.totalTokens,
              errorMessage: null,
            });
          }
          this.store.saveBatchCheckpoint({
            runId,
            batchId: batch.batchId,
            stage: 'graph',
            promptVersion: MEMORY_PROMPT_VERSION,
            inputHash: graphInputHash,
            outputJson: JSON.stringify(out),
          });
          return out;
        })(),
        (async (): Promise<SocialStageOutput> => {
          if (socialCheckpoint && socialCheckpoint.promptVersion === MEMORY_PROMPT_VERSION && socialCheckpoint.inputHash === socialInputHash) {
            try {
              return normalizeAndVerifySocial(
                SocialStageOutputSchema.parse(JSON.parse(socialCheckpoint.outputJson)),
                validMsgIds,
              );
            } catch {
              // Fall through to recompute
            }
          }
          let out: SocialStageOutput;
          if (chatAdapter) {
            out = await this.runJsonStageWithRetries({
              runId,
              batchId: batch.batchId,
              stage: 'social',
              mode,
              model: detail.run.model,
              systemPrompt: socialPrompt.systemPrompt,
              userPrompt: socialPrompt.userPrompt,
              messages: socialPrompt.messages,
              promptCacheKey,
              schema: SocialStageOutputSchema,
              verify: parsed => normalizeAndVerifySocial(boundary.decodeSocial(parsed), validMsgIds),
              sanitizeText: boundary.text,
              chatAdapter,
            });
          } else {
            const mockSocial = runMockSocialStage(
              batch.batchId,
              boundary.messages,
              promptProfiles,
              promptSlang,
            );
            out = normalizeAndVerifySocial(boundary.decodeSocial(mockSocial.output), validMsgIds);
            this.store.saveTrace({
              runId,
              batchId: batch.batchId,
              stage: 'social',
              providerMode: 'mock',
              model: detail.run.model,
              promptVersion: MEMORY_PROMPT_VERSION,
              systemPrompt: socialPrompt.systemPrompt,
              userPrompt: socialPrompt.userPrompt,
              rawResponse: mockSocial.rawResponse,
              parseStatus: 'ok',
              retryCount: 0,
              retries: [],
              durationMs: mockSocial.durationMs,
              promptTokens: mockSocial.promptTokens,
              completionTokens: mockSocial.completionTokens,
              totalTokens: mockSocial.totalTokens,
              errorMessage: null,
            });
          }
          this.store.saveBatchCheckpoint({
            runId,
            batchId: batch.batchId,
            stage: 'social',
            promptVersion: MEMORY_PROMPT_VERSION,
            inputHash: socialInputHash,
            outputJson: JSON.stringify(out),
          });
          return out;
        })(),
      ]);

      await commitGraphAndSocial({
        existingGraph,
        socialSnapshot,
        graphStage,
        socialStage,
      });

      this.store.clearBatchCheckpoints(runId, batch.batchId);
      this.store.updateBatchStatus(runId, batch.batchId, 'completed', null);
      const nextPending = this.store.getNextPendingBatch(runId);
      const nextRunStatus = nextPending
        ? (options.keepRunStatusRunning ? 'running' : 'created')
        : 'completed';
      this.store.updateRunStatus(runId, nextRunStatus, null);

      const updatedDetail = this.store.getRunDetail(runId)!;
      const updatedBatch = updatedDetail.batches.find(b => b.batchId === batch.batchId)!;
      return { run: updatedDetail, batch: updatedBatch };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.store.updateBatchStatus(runId, batch.batchId, 'failed', message);
      this.store.updateRunStatus(runId, 'failed', message);
      throw error;
    }
  }

  async searchMemory(
    runId: string,
    query: string,
    options?: {
      readonly topK?: number;
      readonly minScore?: number;
      readonly embeddingEndpoint?: MemoryEmbeddingEndpointConfig;
      readonly embeddingAdapter?: MemoryEmbeddingAdapter;
      readonly mapper?: OpaqueIdMapper;
    },
  ): Promise<MemoryVectorSearchResponse> {
    const cleanQuery = query.trim();
    const detail = this.store.getRunDetail(runId);
    if (!detail) {
      throw new Error(`Run "${runId}" not found`);
    }
    if (!cleanQuery) {
      return {
        runId,
        query: cleanQuery,
        vectorBackend: this.store.vectorIndex.backend,
        episodes: [],
        entities: [],
      };
    }

    const adapter = this.getCachedEmbeddingAdapter(detail.run.mode, detail.run.embeddingModel, {
      embeddingEndpoint: options?.embeddingEndpoint,
      embeddingAdapter: options?.embeddingAdapter,
    });
    const mapper = options?.mapper ?? this.modelMapper(detail.run.datasetId);
    const [qVec] = await adapter.embed([mapper.sanitizeText(cleanQuery)]);
    if (!qVec) {
      return {
        runId,
        query: cleanQuery,
        vectorBackend: this.store.vectorIndex.backend,
        episodes: [],
        entities: [],
      };
    }

    const topK = options?.topK ?? 6;
    const minScore = options?.minScore ?? 0.2;
    const epHits = this.store.vectorIndex.searchTopK(runId, 'episode', qVec, topK, minScore);
    const entHits = this.store.vectorIndex.searchTopK(runId, 'entity', qVec, topK, minScore);

    const epMap = new Map(
      this.store.getEpisodesByIds(runId, epHits.map(h => h.itemId)).map(e => [e.id, e]),
    );
    const allEntities = this.store.queryGraph(runId).entities;
    const entById = new Map(allEntities.map(e => [e.entityId, e]));

    const episodes = epHits
      .map(hit => {
        const episode = epMap.get(hit.itemId);
        if (!episode) return null;
        const evSet = new Set(episode.evidenceIds);
        const linkedEntities = allEntities.filter(ent => ent.evidenceIds.some(id => evSet.has(id)));
        return {
          score: Number(hit.score.toFixed(4)),
          episode,
          linkedEntities: linkedEntities.slice(0, 6),
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    const entities = entHits
      .map(hit => {
        const entity = entById.get(hit.itemId);
        return entity ? { score: Number(hit.score.toFixed(4)), entity } : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    return {
      runId,
      query: cleanQuery,
      vectorBackend: this.store.vectorIndex.backend,
      episodes,
      entities,
    };
  }

  getEpisodesWithCoverage(
    runId: string,
    batchId?: string,
    options?: { readonly limit?: number; readonly offset?: number; readonly includeEvidence?: boolean },
  ): {
    readonly totalBatchMessages: number;
    readonly coveredMessageIds: string[];
    readonly episodes: MemoryEpisodeRecord[];
    readonly discarded: MemoryDiscardedRecord[];
    readonly evidenceMessages: Record<string, MemoryRawMessage>;
    readonly totalEpisodes: number;
    readonly totalDiscarded: number;
    readonly hasMore: boolean;
  } {
    const detail = this.store.getRunDetail(runId);
    if (!detail) throw new Error(`Run "${runId}" not found`);
    const result = this.store.queryEpisodesAndDiscarded(runId, batchId, options);

    const totalBatchMessages = batchId
      ? (detail.batches.find(b => b.batchId === batchId)?.msgCount ?? 0)
      : detail.batches.reduce((acc, b) => acc + (b.status === 'completed' ? b.msgCount : 0), 0);

    const covered = new Set<string>();
    for (const ep of result.episodes) {
      for (const id of ep.evidenceIds) covered.add(id);
    }
    for (const dis of result.discarded) {
      covered.add(dis.msgId);
    }

    const includeEvidence = options?.includeEvidence ?? true;
    const evidenceMessages = includeEvidence
      ? this.store.getMessagesByIds(detail.run.datasetId, [...covered])
      : {};
    return {
      totalBatchMessages,
      coveredMessageIds: [...covered],
      episodes: result.episodes,
      discarded: result.discarded,
      evidenceMessages,
      totalEpisodes: result.totalEpisodes,
      totalDiscarded: result.totalDiscarded,
      hasMore: result.hasMore,
    };
  }

  async recallTest(
    runId: string,
    input: MemoryRecallTestInput,
    options?: {
      readonly embeddingEndpoint?: MemoryEmbeddingEndpointConfig;
      readonly embeddingAdapter?: MemoryEmbeddingAdapter;
      readonly mapper?: OpaqueIdMapper;
    },
  ): Promise<MemoryRecallTestResult> {
    const started = Date.now();
    const cleanQuery = input.query.trim();
    const detail = this.store.getRunDetail(runId);
    if (!detail) {
      throw new Error(`Run "${runId}" not found`);
    }
    const scopeId = runId.startsWith('scope:') ? runId.slice('scope:'.length) : runId;
    const useGatewayEmbedding = detail.run.mode !== 'mock' && Boolean(options?.embeddingEndpoint);
    const embeddingMode: 'gateway' | 'local-fallback' = useGatewayEmbedding ? 'gateway' : 'local-fallback';

    if (!cleanQuery) {
      return {
        scopeId,
        query: cleanQuery,
        durationMs: Math.max(0, Date.now() - started),
        vectorBackend: this.store.vectorIndex.backend,
        embeddingMode,
        episodes: [],
        entities: [],
        relations: [],
        neighborEntities: [],
        profiles: [],
        slang: [],
        evidenceMessages: {},
        promptContextPreview: '（请输入查询语句以执行多路记忆召回测试）',
        estimatedTokens: 0,
      };
    }

    const includeEpisodes = input.includeEpisodes ?? true;
    const includeGraph = input.includeGraph ?? true;
    const includeProfiles = input.includeProfiles ?? true;
    const includeSlang = input.includeSlang ?? true;
    const topK = Math.max(1, Math.min(20, Math.floor(input.topK ?? 6)));
    const minScore = Math.max(0, Math.min(0.95, input.minScore ?? 0.15));

    const adapter = this.getCachedEmbeddingAdapter(
      useGatewayEmbedding ? detail.run.mode : 'mock',
      detail.run.embeddingModel,
      {
        embeddingEndpoint: useGatewayEmbedding ? options?.embeddingEndpoint : undefined,
        embeddingAdapter: options?.embeddingAdapter,
      },
    );
    const mapper = options?.mapper ?? this.modelMapper(detail.run.datasetId);
    const [qVec] = await adapter.embed([mapper.sanitizeText(cleanQuery)]);

    const { entities: allEntities, relations: allRelations } = this.store.queryGraph(runId);
    const entById = new Map(allEntities.map(e => [e.entityId, e]));

    // 1. Episode vector retrieval
    let episodeHits: MemoryVectorEpisodeHit[] = [];
    if (includeEpisodes && qVec) {
      const vecEp = this.store.vectorIndex.searchTopK(runId, 'episode', qVec, topK, minScore);
      const epMap = new Map(
        this.store.getEpisodesByIds(runId, vecEp.map(h => h.itemId)).map(e => [e.id, e]),
      );
      episodeHits = vecEp
        .map((hit): MemoryVectorEpisodeHit | null => {
          const episode = epMap.get(hit.itemId);
          if (!episode) return null;
          const evSet = new Set(episode.evidenceIds);
          const linkedEntities = allEntities.filter(ent => ent.evidenceIds.some(id => evSet.has(id))).slice(0, 6);
          return {
            score: Number(hit.score.toFixed(4)),
            episode,
            linkedEntities,
          };
        })
        .filter((x): x is MemoryVectorEpisodeHit => x !== null);
    }

    // 2. Entity vector retrieval + keyword/alias exact boost + 1-hop graph expansion
    let entityHits: MemoryVectorEntityHit[] = [];
    let matchedRelations: MemoryRelationRecord[] = [];
    let neighborEntities: MemoryEntityRecord[] = [];
    const lowerQuery = cleanQuery.toLowerCase();

    if (includeGraph) {
      const scoreByEntityId = new Map<string, number>();
      if (qVec) {
        const vecEnt = this.store.vectorIndex.searchTopK(runId, 'entity', qVec, topK, minScore);
        for (const h of vecEnt) {
          scoreByEntityId.set(h.itemId, h.score);
        }
      }
      for (const ent of allEntities) {
        const names = [ent.canonicalName, ...ent.aliases];
        const hitName = names.some(n => n.trim().length >= 2 && lowerQuery.includes(n.trim().toLowerCase()));
        if (hitName) {
          scoreByEntityId.set(ent.entityId, Math.max(scoreByEntityId.get(ent.entityId) ?? 0, 0.96));
        }
      }

      entityHits = [...scoreByEntityId.entries()]
        .map(([entityId, score]) => {
          const entity = entById.get(entityId);
          return entity ? { score: Number(score.toFixed(4)), entity } : null;
        })
        .filter((x): x is MemoryVectorEntityHit => x !== null)
        .sort((a, b) => b.score - a.score)
        .slice(0, topK);

      const seedIds = new Set(entityHits.map(h => h.entity.entityId));
      matchedRelations = allRelations
        .filter(r => seedIds.has(r.sourceEntityId) || seedIds.has(r.targetEntityId))
        .sort((a, b) => (b.confidence - a.confidence) || (b.weight - a.weight))
        .slice(0, 24);

      const neighborSet = new Map<string, MemoryEntityRecord>();
      for (const r of matchedRelations) {
        const s = entById.get(r.sourceEntityId);
        const t = entById.get(r.targetEntityId);
        if (s && !seedIds.has(s.entityId)) neighborSet.set(s.entityId, s);
        if (t && !seedIds.has(t.entityId)) neighborSet.set(t.entityId, t);
      }
      neighborEntities = [...neighborSet.values()];
    }

    // 3. Profiles & Slang matching
    const social = this.store.querySocial(runId);
    let profiles: MemoryProfileSnapshotRecord[] = [];
    if (includeProfiles) {
      const senderNeedle = input.senderName?.trim().toLowerCase();
      const matchedPersonNames = new Set<string>();
      for (const hit of entityHits) {
        if (hit.entity.entityType === 'Person') {
          matchedPersonNames.add(hit.entity.canonicalName.toLowerCase());
          for (const a of hit.entity.aliases) matchedPersonNames.add(a.toLowerCase());
        }
      }
      for (const ep of episodeHits) {
        for (const p of ep.episode.participants) matchedPersonNames.add(p.toLowerCase());
      }
      profiles = social.profileSnapshots.filter(snap => {
        const pName = snap.personName.toLowerCase();
        if (senderNeedle && pName === senderNeedle) return true;
        if (lowerQuery.includes(pName)) return true;
        if (matchedPersonNames.has(pName)) return true;
        return lowerQuery.includes(snap.field.toLowerCase()) || lowerQuery.includes(snap.value.toLowerCase().slice(0, 12));
      });
    }

    let slang: MemorySlangEntryRecord[] = [];
    if (includeSlang) {
      const epCorpus = episodeHits.map(h => `${h.episode.title} ${h.episode.summary}`).join(' ').toLowerCase();
      slang = social.slangEntries.filter(entry => {
        const term = entry.term.toLowerCase();
        return lowerQuery.includes(term) || epCorpus.includes(term);
      });
    }

    // 4. Hydrate evidence messages
    const evIds = new Set<string>();
    for (const h of episodeHits) h.episode.evidenceIds.forEach(id => evIds.add(id));
    for (const h of entityHits) h.entity.evidenceIds.forEach(id => evIds.add(id));
    for (const r of matchedRelations) r.evidenceIds.forEach(id => evIds.add(id));
    for (const p of profiles) p.evidenceIds.forEach(id => evIds.add(id));
    for (const s of slang) s.evidenceIds.forEach(id => evIds.add(id));
    const evidenceMessages = this.store.getMessagesByIds(detail.run.datasetId, [...evIds]);

    // 5. Build simulated Agent prompt context preview
    const sections: string[] = [];
    if (episodeHits.length > 0) {
      sections.push([
        '### 相关历史情景 (Episodes)',
        ...episodeHits.map(h =>
          `- [${h.score.toFixed(2)}] **${h.episode.title}**（参与：${h.episode.participants.join('、') || '未知'}）：${h.episode.summary}`,
        ),
      ].join('\n'));
    }
    if (matchedRelations.length > 0 || entityHits.length > 0) {
      const lines: string[] = [];
      for (const h of entityHits.slice(0, 6)) {
        const aliases = h.entity.aliases.length ? `（别名：${h.entity.aliases.join('/')}）` : '';
        lines.push(`- 实体 **${h.entity.canonicalName}** [${h.entity.entityType}]${aliases}：${h.entity.description || '无描述'}`);
      }
      for (const r of matchedRelations.slice(0, 10)) {
        const src = entById.get(r.sourceEntityId)?.canonicalName ?? r.sourceEntityId;
        const dst = entById.get(r.targetEntityId)?.canonicalName ?? r.targetEntityId;
        lines.push(`- 关系：${src} —[${r.predicate}]→ ${dst}（置信度 ${r.confidence.toFixed(2)}）`);
      }
      sections.push(['### 知识图谱事实 (1-Hop)', ...lines].join('\n'));
    }
    if (profiles.length > 0) {
      sections.push([
        '### 群友长期画像',
        ...profiles.slice(0, 10).map(p => `- **${p.personName}** · ${p.field}：${p.value}`),
      ].join('\n'));
    }
    if (slang.length > 0) {
      sections.push([
        '### 群内黑话与梗',
        ...slang.slice(0, 8).map(s => `- 「${s.term}」：${s.meaning}`),
      ].join('\n'));
    }

    const promptContextPreview = sections.length > 0
      ? `[Susuro 记忆召回预览 · scope=${scopeId}]\n\n${sections.join('\n\n')}`
      : `[Susuro 记忆召回预览 · scope=${scopeId}]\n（未召回高于阈值 minScore=${minScore} 的记忆片段）`;

    return {
      scopeId,
      query: cleanQuery,
      durationMs: Math.max(0, Date.now() - started),
      vectorBackend: this.store.vectorIndex.backend,
      embeddingMode,
      episodes: episodeHits,
      entities: entityHits,
      relations: matchedRelations,
      neighborEntities,
      profiles,
      slang,
      evidenceMessages,
      promptContextPreview,
      estimatedTokens: Math.ceil(promptContextPreview.length / 2.2),
    };
  }

  /**
   * Proactive MaiBot-style multi-channel memory recall for live conversation prompts.
   * Skips embedding calls when consolidated memory is absent and degrades gracefully to
   * lexical/keyword matching whenever vector retrieval or embedding fails.
   */
  async recallForPrompt(
    runId: string,
    input: MemoryPromptRecallInput,
    options?: {
      readonly embeddingEndpoint?: MemoryEmbeddingEndpointConfig;
      readonly embeddingAdapter?: MemoryEmbeddingAdapter;
      readonly embeddingTimeoutMs?: number;
      readonly mapper?: OpaqueIdMapper;
      readonly canReadEpisode?: (episode: MemoryEpisodeRecord) => boolean;
    },
  ): Promise<MemoryPromptRecallResult> {
    const started = Date.now();
    const cleanQuery = input.query.trim();
    const focus = input.focus ?? 'all';
    const targetUserId = input.targetUserId ?? (focus === 'profile' ? input.senderId : undefined);
    if (!cleanQuery && !targetUserId && !input.senderId) {
      return { formattedSection: '', hitCount: 0, degraded: false, mode: 'empty', durationMs: 0 };
    }

    const showProfiles = input.includeProfiles !== false && (focus === 'all' || focus === 'profile');
    const showEpisodes = focus === 'all' || focus === 'episodes';
    const showGraph = focus === 'all' || focus === 'graph';
    const topK = Math.max(1, Math.min(8, Math.floor(input.topK ?? 4)));
    const maxChars = Math.max(200, Math.min(targetUserId || focus === 'profile' ? 10000 : 4000,
      Math.floor(input.maxChars ?? (targetUserId || focus === 'profile' ? 6500 : 1800))));

    const detail = this.store.getRunDetail(runId);
    if (targetUserId && detail) {
      const dossier = this.store.queryPersonDossier(runId, targetUserId, {
        profileLimit: showProfiles ? 24 : 0, diffLimit: 0, episodeLimit: showEpisodes ? topK : 0, relationLimit: showGraph ? 8 : 0,
      });
      const mapper = options?.mapper ?? this.modelMapper(detail.run.datasetId);
      const blocks: string[] = [];
      const remaining = { value: maxChars };
      const append = (title: string, lines: readonly string[]) => appendBudgetedBlock(blocks, title, lines.map(line => mapper.sanitizeText(line)), remaining);
      const userRef = mapper.toUserRef(targetUserId);
      let hitCount = append('成员印象：', dossier.profiles.map(p => `- ${normalizePersonName(p.personName) || '成员'}(${userRef}) · ${p.field}：${p.value}`));
      hitCount += append('相关历史情景：', dossier.episodes.map(ep => `- ${ep.title}：${ep.summary}`));
      const byId = new Map([...dossier.personEntities, ...dossier.neighborEntities].map(entity => [entity.entityId, entity]));
      const label = (id: string) => {
        const entity = byId.get(id);
        return entity?.externalId ? `${normalizePersonName(entity.canonicalName) || '成员'}(${mapper.toUserRef(entity.externalId)})` : entity?.canonicalName ?? '实体';
      };
      hitCount += append('关联事实：', [
        ...dossier.personEntities.map(e => `- ${label(e.entityId)}：${e.description || e.entityType}`),
        ...dossier.relations.map(r => `- ${label(r.sourceEntityId)} —[${r.predicate}]→ ${label(r.targetEntityId)}`),
      ]);
      return {
        formattedSection: blocks.join('\n\n'), hitCount, degraded: false,
        mode: hitCount ? 'lexical-fallback' : 'empty', durationMs: Math.max(0, Date.now() - started),
      };
    }

    const social = detail ? this.store.queryActiveSocial(runId) : undefined;
    if (
      !detail
      || !social
      || (
        detail.stats.episodeCount === 0
        && detail.stats.entityCount === 0
        && detail.stats.relationCount === 0
        && social.profileSnapshots.length === 0
        && social.slangEntries.length === 0
      )
    ) {
      return {
        formattedSection: '',
        hitCount: 0,
        degraded: false,
        mode: 'empty',
        durationMs: Math.max(0, Date.now() - started),
      };
    }

    let degraded = false;
    let qVec: Float32Array | undefined;
    const mapper = options?.mapper ?? this.modelMapper(detail.run.datasetId);
    if (cleanQuery && (showEpisodes || showGraph) && (options?.embeddingAdapter || (detail.run.mode !== 'mock' && options?.embeddingEndpoint))) {
      try {
        const adapter = this.getCachedEmbeddingAdapter(detail.run.mode, detail.run.embeddingModel, {
          embeddingEndpoint: options?.embeddingEndpoint,
          embeddingAdapter: options?.embeddingAdapter,
          embeddingTimeoutMs: options?.embeddingTimeoutMs ?? 1500,
        });
        const [vec] = await adapter.embed([mapper.sanitizeText(cleanQuery)]);
        if (vec && vec.length > 0) {
          qVec = vec;
        } else {
          degraded = true;
          qVec = localDeterministicEmbed(cleanQuery);
        }
      } catch {
        degraded = true;
        qVec = localDeterministicEmbed(cleanQuery);
      }
    } else if (cleanQuery && (showEpisodes || showGraph)) {
      degraded = detail.run.mode !== 'mock';
      qVec = localDeterministicEmbed(cleanQuery);
    }

    const minScore = Math.max(0, Math.min(0.95, input.minScore ?? 0.22));
    const lowerQuery = cleanQuery.toLowerCase();

    const { entities: allEntities, relations: allRelations } = showGraph || showEpisodes
      ? this.store.queryGraph(runId) : { entities: [], relations: [] };
    const entById = new Map(allEntities.map(e => [e.entityId, e]));

    // 1. Episode retrieval (semantic vector first, lexical fallback when empty/degraded)
    let episodeHits: MemoryVectorEpisodeHit[] = [];
    if (showEpisodes && detail.stats.episodeCount > 0 && qVec) {
      const vecEp = this.store.vectorIndex.searchTopK(runId, 'episode', qVec, topK, minScore);
      const epMap = new Map(
        this.store.getEpisodesByIds(runId, vecEp.map(h => h.itemId)).map(e => [e.id, e]),
      );
      episodeHits = vecEp
        .map((hit): MemoryVectorEpisodeHit | null => {
          const episode = epMap.get(hit.itemId);
          if (!episode || options?.canReadEpisode?.(episode) === false) return null;
          const evSet = new Set(episode.evidenceIds);
          const linkedEntities = allEntities.filter(ent => ent.evidenceIds.some(id => evSet.has(id))).slice(0, 4);
          return { score: Number(hit.score.toFixed(4)), episode, linkedEntities };
        })
        .filter((x): x is MemoryVectorEpisodeHit => x !== null);
    }

    if (showEpisodes && episodeHits.length === 0 && detail.stats.episodeCount > 0) {
      const terms = extractLexicalTerms(cleanQuery);
      if (terms.length > 0) {
        const allEpisodes = this.store.queryEpisodesOnly(runId);
        episodeHits = allEpisodes
          .filter(episode => options?.canReadEpisode?.(episode) !== false)
          .map(episode => {
            const haystack = `${episode.title} ${episode.summary} ${episode.participants.join(' ')}`;
            const lexScore = scoreTextLexically(haystack, terms);
            return { episode, lexScore };
          })
          .filter(x => x.lexScore > 0)
          .sort((a, b) => (b.lexScore - a.lexScore) || (b.episode.importance - a.episode.importance))
          .slice(0, topK)
          .map(({ episode, lexScore }) => {
            const evSet = new Set(episode.evidenceIds);
            const linkedEntities = allEntities.filter(ent => ent.evidenceIds.some(id => evSet.has(id))).slice(0, 4);
            return {
              score: Number(Math.min(0.95, lexScore / Math.max(2, terms.length)).toFixed(4)),
              episode,
              linkedEntities,
            };
          });
      }
    }

    // 2. Entity vector + exact/alias match + 1-hop graph relations
    let entityHits: MemoryVectorEntityHit[] = [];
    let matchedRelations: MemoryRelationRecord[] = [];
    if (showGraph && allEntities.length > 0) {
      const scoreByEntityId = new Map<string, number>();
      if (qVec) {
        const vecEnt = this.store.vectorIndex.searchTopK(runId, 'entity', qVec, topK, minScore);
        for (const h of vecEnt) {
          scoreByEntityId.set(h.itemId, h.score);
        }
      }
      for (const ent of allEntities) {
        const names = [ent.canonicalName, ...ent.aliases];
        if (names.some(n => n.trim().length >= 2 && lowerQuery.includes(n.trim().toLowerCase()))) {
          scoreByEntityId.set(ent.entityId, Math.max(scoreByEntityId.get(ent.entityId) ?? 0, 0.96));
        }
      }
      entityHits = [...scoreByEntityId.entries()]
        .map(([entityId, score]) => {
          const entity = entById.get(entityId);
          return entity ? { score: Number(score.toFixed(4)), entity } : null;
        })
        .filter((x): x is MemoryVectorEntityHit => x !== null)
        .sort((a, b) => b.score - a.score)
        .slice(0, topK);

      const seedIds = new Set(entityHits.map(h => h.entity.entityId));
      matchedRelations = allRelations
        .filter(r => seedIds.has(r.sourceEntityId) || seedIds.has(r.targetEntityId))
        .sort((a, b) => (b.confidence - a.confidence) || (b.weight - a.weight))
        .slice(0, 6);
    }

    // 3. Profiles (prioritize current sender & recent speakers)
    const normalize = (name: string) => normalizePersonName(name).toLowerCase();
    const senderNeedle = input.senderName ? normalize(input.senderName) : undefined;
    const recentIds = new Set(input.recentSpeakerIds ?? []);
    const recentNeedles = new Set(
      (input.recentSpeakers ?? [])
        .map(normalize)
        .filter(s => s.length > 0),
    );
    const matchedPersonNames = new Set<string>();
    const matchedPersonIds = new Set<string>();
    for (const hit of entityHits) {
      if (hit.entity.entityType === 'Person') {
        if (hit.entity.externalId) matchedPersonIds.add(hit.entity.externalId);
        matchedPersonNames.add(normalize(hit.entity.canonicalName));
        for (const a of hit.entity.aliases) if (!isIdentityAlias(a)) matchedPersonNames.add(normalize(a));
      }
    }
    for (const ep of episodeHits) {
      for (const p of ep.episode.participants) matchedPersonNames.add(normalize(p));
    }

    const profiles = (showProfiles ? social.profileSnapshots : [])
      .map(snap => {
        const pName = normalize(snap.personName);
        let rank = 0;
        if (snap.personId === input.senderId) rank = 6;
        else if (recentIds.has(snap.personId)) rank = 5;
        else if (matchedPersonIds.has(snap.personId)) rank = 4;
        else if (senderNeedle && pName === senderNeedle) rank = 3;
        else if (recentNeedles.has(pName)) rank = 2;
        else if (
          (pName && (lowerQuery.includes(pName) || matchedPersonNames.has(pName)))
          || lowerQuery.includes(snap.field.toLowerCase())
          || (snap.value.trim().length >= 3 && lowerQuery.includes(snap.value.trim().toLowerCase().slice(0, 12)))
        ) {
          rank = 1;
        }
        return { snap, rank };
      })
      .filter(item => item.rank > 0)
      .sort((a, b) => b.rank - a.rank || b.snap.updatedAt.localeCompare(a.snap.updatedAt))
      .slice(0, focus === 'profile' ? 24 : 6)
      .map(item => item.snap);

    // 4. Group slang
    const epCorpus = episodeHits.map(h => `${h.episode.title} ${h.episode.summary}`).join(' ').toLowerCase();
    const slang = (focus === 'all' ? social.slangEntries : [])
      .filter(entry => {
        const term = entry.term.trim().toLowerCase();
        return term.length >= 1 && (lowerQuery.includes(term) || epCorpus.includes(term));
      })
      .slice(0, 5);

    // 5. Budgeted MaiBot-style section assembly
    const blocks: string[] = [];
    const remaining = { value: maxChars };

    const append = (heading: string, lines: readonly string[]) => appendBudgetedBlock(blocks, heading, lines.map(line => mapper.sanitizeText(line)), remaining);
    let hitCount = append(
      '成员印象：',
      profiles.map(p => `- ${normalizePersonName(p.personName) || '成员'}(${mapper.toUserRef(p.personId)}) · ${p.field}：${p.value}`),
    );
    hitCount += append('群内黑话与梗：', slang.map(s => `- 「${s.term}」：${s.meaning}`));
    hitCount += append(
      '相关历史情景：',
      episodeHits.map(({ episode }) => {
        const offset = input.episodeTimezoneOffsetHours;
        const date = offset === undefined ? undefined : new Date(episode.startTs + offset * 3_600_000);
        const time = date && Number.isFinite(date.getTime()) ? `${date.toISOString().slice(0, 16).replace('T', ' ')} ` : '';
        return `- ${time}${episode.title}（${episode.participants.join('、') || '群聊'}）：${episode.summary}`;
      }),
    );

    const factLines: string[] = [];
    for (const h of entityHits.slice(0, 4)) {
      const names = h.entity.aliases.filter(alias => !isIdentityAlias(alias)).slice(0, 3);
      const aliases = names.length ? `（别名：${names.join('/')}）` : '';
      factLines.push(`- ${h.entity.canonicalName}${aliases}：${h.entity.description || h.entity.entityType}`);
    }
    for (const r of matchedRelations) {
      const src = entById.get(r.sourceEntityId)?.canonicalName ?? r.sourceEntityId;
      const dst = entById.get(r.targetEntityId)?.canonicalName ?? r.targetEntityId;
      factLines.push(`- ${src} —[${r.predicate}]→ ${dst}`);
    }
    hitCount += append('关联事实：', factLines);

    const formattedSection = blocks.join('\n\n');
    if (hitCount === 0 || !formattedSection) {
      return {
        formattedSection: '',
        hitCount: 0,
        degraded,
        mode: 'empty',
        durationMs: Math.max(0, Date.now() - started),
      };
    }

    return {
      formattedSection,
      hitCount,
      degraded,
      mode: degraded ? 'lexical-fallback' : 'semantic',
      durationMs: Math.max(0, Date.now() - started),
    };
  }

  getGraphWithEvidence(
    runId: string,
    filters?: {
      readonly q?: string;
      readonly entityType?: MemoryEntityType;
      readonly minConfidence?: number;
      readonly upToBatchId?: string;
      readonly limit?: number;
      readonly includeEvidence?: boolean;
    },
  ): {
    readonly entities: MemoryEntityRecord[];
    readonly relations: ReturnType<MemoryConsolidationStore['queryGraph']>['relations'];
    readonly evidenceMessages: Record<string, MemoryRawMessage>;
    readonly totalEntities: number;
    readonly totalRelations: number;
    readonly truncated: boolean;
  } {
    const detail = this.store.getRunDetail(runId);
    if (!detail) throw new Error(`Run "${runId}" not found`);
    const { entities, relations, totalEntities, totalRelations, truncated } = this.store.queryGraph(runId, filters);
    const includeEvidence = filters?.includeEvidence ?? true;
    let evidenceMessages: Record<string, MemoryRawMessage> = {};
    if (includeEvidence) {
      const ids = new Set<string>();
      for (const e of entities) {
        for (const id of e.evidenceIds) ids.add(id);
      }
      for (const r of relations) {
        for (const id of r.evidenceIds) ids.add(id);
      }
      evidenceMessages = this.store.getMessagesByIds(detail.run.datasetId, [...ids]);
    }
    return { entities, relations, evidenceMessages, totalEntities, totalRelations, truncated };
  }

  getSocialWithEvidence(
    runId: string,
    batchId?: string,
    options?: { readonly includeEvidence?: boolean },
  ) {
    const detail = this.store.getRunDetail(runId);
    if (!detail) throw new Error(`Run "${runId}" not found`);
    const social = this.store.querySocial(runId, batchId);
    const includeEvidence = options?.includeEvidence ?? true;
    let evidenceMessages: Record<string, MemoryRawMessage> = {};
    if (includeEvidence) {
      const ids = new Set<string>();
      for (const d of social.profileDiffs) {
        for (const id of d.evidenceIds) ids.add(id);
      }
      for (const s of social.profileSnapshots) {
        for (const id of s.evidenceIds) ids.add(id);
      }
      for (const d of social.slangDiffs) {
        for (const id of d.evidenceIds) ids.add(id);
      }
      for (const e of social.slangEntries) {
        for (const id of e.evidenceIds) ids.add(id);
      }
      evidenceMessages = this.store.getMessagesByIds(detail.run.datasetId, [...ids]);
    }
    return {
      ...social,
      evidenceMessages,
      totalProfileSnapshots: social.profileSnapshots.length,
      totalProfileDiffs: social.profileDiffs.length,
      totalSlangEntries: social.slangEntries.length,
      totalSlangDiffs: social.slangDiffs.length,
    };
  }

  getEvidenceMessages(runId: string, msgIds: readonly string[]): Record<string, MemoryRawMessage> {
    const detail = this.store.getRunDetail(runId);
    if (!detail) return {};
    const bounded = [...new Set(msgIds.map(id => id.trim()).filter(Boolean))].slice(0, 400);
    return this.store.getMessagesByIds(detail.run.datasetId, bounded);
  }

  getScopeHints(runId: string): { readonly entities: string[]; readonly slang: string[] } {
    return this.store.getTopHints(runId, 8, 6);
  }
}
