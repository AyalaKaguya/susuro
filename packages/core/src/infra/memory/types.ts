import { z } from 'zod';

export type MemoryDatasetSourceType = 'builtin' | 'upload' | 'history' | 'live_scope';
export type MemoryWindowStrategy = 'count' | 'silence_gap';
export type MemoryRunMode = 'mock' | 'gateway' | 'env';
export type MemoryRunStatus = 'created' | 'running' | 'completed' | 'failed' | 'cancelled';
export type MemoryBatchStatus = 'pending' | 'running' | 'completed' | 'failed';
export type MemoryEntityType = 'Person' | 'Project' | 'Concept' | 'Event' | 'Place' | 'Other';
export type MemoryDiffOp = 'add' | 'update' | 'remove';
export type MemoryStageName = 'episodes' | 'graph' | 'social';
export type MemoryParseStatus = 'ok' | 'repaired' | 'failed';

export interface MemoryRawMessage {
  readonly msg_id: string;
  readonly timestamp: number;
  readonly sender_id: string;
  readonly sender_name: string;
  readonly content: string;
  readonly reply_to?: string | null;
}

export interface MemoryDatasetSummary {
  readonly datasetId: string;
  readonly name: string;
  readonly sourceType: MemoryDatasetSourceType;
  readonly sourceRef?: string;
  readonly messageCount: number;
  readonly speakerCount: number;
  readonly startTs: number | null;
  readonly endTs: number | null;
  readonly createdAt: string;
}

export interface MemoryBatchSlice {
  readonly batchId: string;
  readonly batchIndex: number;
  readonly startSeq: number;
  readonly endSeq: number;
  readonly msgCount: number;
  readonly startTs: number;
  readonly endTs: number;
  readonly messages: readonly (MemoryRawMessage & { readonly seq: number })[];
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

export interface MemoryRunSummary {
  readonly runId: string;
  readonly datasetId: string;
  readonly datasetName: string;
  readonly status: MemoryRunStatus;
  readonly mode: MemoryRunMode;
  readonly providerId?: string | null;
  readonly model: string;
  readonly embeddingModel?: string | null;
  readonly promptVersion: string;
  readonly windowStrategy: MemoryWindowStrategy;
  readonly windowSize: number;
  readonly silenceGapMs: number;
  readonly totalBatches: number;
  readonly completedBatches: number;
  readonly errorMessage?: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MemoryRunStats {
  readonly episodeCount: number;
  readonly discardedCount: number;
  readonly entityCount: number;
  readonly relationCount: number;
  readonly profileDiffCount: number;
  readonly slangDiffCount: number;
  readonly traceCount: number;
  readonly vectorBackend: 'sqlite-vec' | 'cosine-fallback';
}

export interface MemoryRunDetailResponse {
  readonly run: MemoryRunSummary;
  readonly batches: readonly MemoryBatchSummary[];
  readonly stats: MemoryRunStats;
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

export interface MemoryVectorEpisodeHit {
  readonly score: number;
  readonly episode: MemoryEpisodeRecord;
  readonly linkedEntities: readonly MemoryEntityRecord[];
}

export interface MemoryVectorEntityHit {
  readonly score: number;
  readonly entity: MemoryEntityRecord;
}

export interface MemoryVectorSearchResponse {
  readonly runId: string;
  readonly query: string;
  readonly vectorBackend: 'sqlite-vec' | 'cosine-fallback';
  readonly episodes: readonly MemoryVectorEpisodeHit[];
  readonly entities: readonly MemoryVectorEntityHit[];
}

export interface MemoryRecallTestInput {
  readonly query: string;
  readonly senderName?: string;
  readonly topK?: number;
  readonly minScore?: number;
  readonly includeEpisodes?: boolean;
  readonly includeGraph?: boolean;
  readonly includeProfiles?: boolean;
  readonly includeSlang?: boolean;
}

export interface MemoryRecallTestResult {
  readonly scopeId: string;
  readonly query: string;
  readonly durationMs: number;
  readonly vectorBackend: 'sqlite-vec' | 'cosine-fallback';
  readonly embeddingMode: 'gateway' | 'local-fallback';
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

// --- LLM Stage Schemas ---

const EvidenceIdsSchema = z.array(z.string().trim().min(1)).min(1);
const ReasonSchema = z.string().trim().min(1);

export const MemoryEntityTypeSchema = z.enum([
  'Person',
  'Project',
  'Concept',
  'Event',
  'Place',
  'Other',
]);

export const MemoryDiffOpSchema = z.enum(['add', 'update', 'remove']);

export const EpisodesStageOutputSchema = z.object({
  episodes: z.array(
    z.object({
      title: z.string().trim().min(1).max(120),
      summary: z.string().trim().min(1).max(1000),
      participants: z.array(z.string().trim().min(1)).default([]),
      start_ts: z.number().finite().optional(),
      end_ts: z.number().finite().optional(),
      importance: z.coerce.number().int().min(1).max(5).default(3),
      evidence_ids: EvidenceIdsSchema,
      reason: ReasonSchema,
    }),
  ),
  discarded: z.array(
    z.object({
      msg_id: z.string().trim().min(1),
      category: z.string().trim().min(1).max(64).default('noise'),
      evidence_ids: EvidenceIdsSchema.optional(),
      reason: ReasonSchema,
    }),
  ).default([]),
});

export type EpisodesStageOutput = z.infer<typeof EpisodesStageOutputSchema>;

export const GraphStageOutputSchema = z.object({
  entities: z.array(
    z.object({
      canonical_name: z.string().trim().min(1).max(120),
      entity_type: MemoryEntityTypeSchema.default('Other'),
      person_id: z.string().trim().min(1).max(80).nullish(),
      aliases: z.array(z.string().trim().min(1)).default([]),
      description: z.string().trim().max(500).default(''),
      evidence_ids: EvidenceIdsSchema,
      reason: ReasonSchema,
    }),
  ),
  relations: z.array(
    z.object({
      source: z.string().trim().min(1).max(120),
      predicate: z.string().trim().min(1).max(80),
      target: z.string().trim().min(1).max(120),
      source_person_id: z.string().trim().min(1).max(80).nullish(),
      target_person_id: z.string().trim().min(1).max(80).nullish(),
      confidence: z.coerce.number().min(0).max(1).default(0.75),
      evidence_ids: EvidenceIdsSchema,
      reason: ReasonSchema,
    }),
  ).default([]),
});

export type GraphStageOutput = z.infer<typeof GraphStageOutputSchema>;

export const SocialStageOutputSchema = z.object({
  profile_diffs: z.array(
    z.object({
      person_id: z.string().trim().min(1).max(80),
      person_name: z.string().trim().min(1).max(120),
      field: z.string().trim().min(1).max(80),
      op: MemoryDiffOpSchema,
      old_value: z.string().nullable().optional().default(null),
      new_value: z.string().nullable().optional().default(null),
      evidence_ids: EvidenceIdsSchema,
      reason: ReasonSchema,
    }),
  ).default([]),
  slang_diffs: z.array(
    z.object({
      term: z.string().trim().min(1).max(80),
      op: MemoryDiffOpSchema,
      old_meaning: z.string().nullable().optional().default(null),
      new_meaning: z.string().nullable().optional().default(null),
      examples: z.array(z.string().trim().min(1)).default([]),
      evidence_ids: EvidenceIdsSchema,
      reason: ReasonSchema,
    }),
  ).default([]),
});

export type SocialStageOutput = z.infer<typeof SocialStageOutputSchema>;

export const CombinedStageOutputSchema = z.object({
  episodes: EpisodesStageOutputSchema.shape.episodes,
  discarded: EpisodesStageOutputSchema.shape.discarded,
  entities: GraphStageOutputSchema.shape.entities,
  relations: GraphStageOutputSchema.shape.relations,
  profile_diffs: SocialStageOutputSchema.shape.profile_diffs,
  slang_diffs: SocialStageOutputSchema.shape.slang_diffs,
});

export type CombinedStageOutput = z.infer<typeof CombinedStageOutputSchema>;

export const RawMessageImportSchema = z.object({
  msg_id: z.union([z.string(), z.number()]).transform(v => String(v).trim()).refine(v => v.length > 0),
  timestamp: z.union([z.number(), z.string()]).transform((value, ctx) => {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
        const num = Number(trimmed);
        return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
      }
      const parsed = Date.parse(trimmed);
      if (Number.isFinite(parsed)) return parsed;
    }
    ctx.addIssue({ code: 'custom', message: 'Invalid message timestamp' });
    return z.NEVER;
  }),
  sender_id: z.union([z.string(), z.number()]).transform(v => String(v).trim()).refine(v => v.length > 0),
  sender_name: z.string().trim().min(1).default('未知成员'),
  content: z.string().trim().min(1),
  reply_to: z.union([z.string(), z.number(), z.null()]).optional().transform(v => {
    if (v === undefined || v === null) return null;
    const text = String(v).trim();
    return text.length > 0 ? text : null;
  }),
});

export function extractJsonText(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/iu.exec(trimmed);
  if (fenced?.[1]) {
    return fenced[1].trim();
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

export function validateEvidenceIds(
  ids: readonly string[] | undefined,
  validMsgIds: ReadonlySet<string>,
  fallbackId?: string,
): string[] {
  const source = ids && ids.length > 0 ? ids : fallbackId ? [fallbackId] : [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const id of source) {
    const clean = id.trim();
    if (validMsgIds.has(clean) && !seen.has(clean)) {
      seen.add(clean);
      unique.push(clean);
    }
  }
  return unique;
}
