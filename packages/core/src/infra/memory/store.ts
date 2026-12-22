import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OpaqueIdMapper } from '../../bridge/opaque-ids.js';
import { normalizeEntityKey } from './graph-merger.js';
import { entityEmbeddingText, isIdentityAlias, normalizePersonName } from './identities.js';
import { archivedPersonNames, planGraphIdentityCleanup, type IdentityCleanupOptions, type IdentityCleanupRunReport } from './identity-cleanup.js';
import {
  personWindowStart, summarizePersonMessages,
  type ArchiveSearchOptions, type ArchiveSearchResult, type PersonDossier, type PersonDossierOptions,
  type PersonIdentityHint, type PersonStats,
} from './people.js';
import {
  BUILTIN_SAMPLE_DATASET_ID,
  BUILTIN_SAMPLE_DATASET_NAME,
  BUILTIN_SAMPLE_MESSAGES,
} from './fixtures/sample-group-chat.js';
import { sliceMessagesIntoBatches, type SliceOptions } from './slicer.js';
import type {
  MemoryBatchSlice,
  MemoryBatchStatus,
  MemoryBatchSummary,
  MemoryDatasetSourceType,
  MemoryDatasetSummary,
  MemoryDiscardedRecord,
  MemoryEntityRecord,
  MemoryEntityType,
  MemoryEpisodeRecord,
  MemoryParseStatus,
  MemoryProfileDiffRecord,
  MemoryProfileSnapshotRecord,
  MemoryRawMessage,
  MemoryRelationRecord,
  MemoryRunDetailResponse,
  MemoryRunMode,
  MemoryRunStats,
  MemoryRunStatus,
  MemoryRunSummary,
  MemorySlangDiffRecord,
  MemorySlangEntryRecord,
  MemoryStageName,
  MemoryTraceDetail,
  MemoryTraceRetryEntry,
  MemoryTraceSummary,
  MemoryWindowStrategy,
} from './types.js';
import { localDeterministicEmbed, SqliteVectorIndex } from './vector-index.js';

export interface MemoryPendingSummary {
  readonly pendingMessages: number;
  readonly unbatchedMessages: number;
  readonly lastUnbatchedMessageAt: number | null;
  readonly pendingBatchCount: number;
  readonly failedBatchCount: number;
}

function parseJsonArray(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map(x => String(x)) : [];
  } catch {
    return [];
  }
}

function parseRetries(raw: unknown): MemoryTraceRetryEntry[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is MemoryTraceRetryEntry => typeof x === 'object' && x !== null && typeof (x as MemoryTraceRetryEntry).attempt === 'number')
      .map(x => ({
        attempt: x.attempt,
        error: String(x.error ?? ''),
        rawResponse: String(x.rawResponse ?? ''),
      }));
  } catch {
    return [];
  }
}

function mapRawMessage(r: Record<string, unknown>): MemoryRawMessage {
  return {
    msg_id: String(r.msg_id),
    timestamp: Number(r.timestamp),
    sender_id: String(r.sender_id),
    sender_name: String(r.sender_name),
    content: String(r.content),
    reply_to: r.reply_to === null ? null : String(r.reply_to),
  };
}

function mapEntityRow(r: Record<string, unknown>): MemoryEntityRecord {
  return {
    entityId: String(r.entity_id),
    runId: String(r.run_id),
    canonicalName: String(r.canonical_name),
    entityType: String(r.entity_type) as MemoryEntityType,
    externalId: r.external_id === null ? null : String(r.external_id),
    aliases: parseJsonArray(r.aliases_json),
    description: String(r.description),
    firstBatchId: String(r.first_batch_id),
    lastBatchId: String(r.last_batch_id),
    mentionCount: Number(r.mention_count),
    evidenceIds: parseJsonArray(r.evidence_ids_json),
    reason: String(r.reason),
    updatedAt: String(r.updated_at),
  };
}

function mapRelationRow(r: Record<string, unknown>): MemoryRelationRecord {
  return {
    relationId: String(r.relation_id),
    runId: String(r.run_id),
    sourceEntityId: String(r.source_entity_id),
    predicate: String(r.predicate),
    targetEntityId: String(r.target_entity_id),
    confidence: Number(r.confidence),
    weight: Number(r.weight),
    firstBatchId: String(r.first_batch_id),
    lastBatchId: String(r.last_batch_id),
    evidenceIds: parseJsonArray(r.evidence_ids_json),
    reason: String(r.reason),
    updatedAt: String(r.updated_at),
  };
}

function mapProfileSnapshot(r: Record<string, unknown>): MemoryProfileSnapshotRecord {
  return {
    runId: String(r.run_id),
    personId: String(r.person_id),
    personName: String(r.person_name),
    field: String(r.field),
    value: String(r.value),
    lastBatchId: String(r.last_batch_id),
    evidenceIds: parseJsonArray(r.evidence_ids_json),
    updatedAt: String(r.updated_at),
  };
}

function mapProfileDiff(r: Record<string, unknown>): MemoryProfileDiffRecord {
  return {
    id: String(r.id),
    runId: String(r.run_id),
    batchId: String(r.batch_id),
    personId: String(r.person_id),
    personName: String(r.person_name),
    field: String(r.field),
    op: String(r.op) as MemoryProfileDiffRecord['op'],
    oldValue: r.old_value === null ? null : String(r.old_value),
    newValue: r.new_value === null ? null : String(r.new_value),
    evidenceIds: parseJsonArray(r.evidence_ids_json),
    reason: String(r.reason),
    createdAt: String(r.created_at),
  };
}

export interface TraceInput {
  readonly runId: string;
  readonly batchId: string;
  readonly stage: MemoryStageName;
  readonly providerMode: MemoryRunMode;
  readonly model: string;
  readonly promptVersion: string;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly rawResponse: string;
  readonly parseStatus: MemoryParseStatus;
  readonly retryCount: number;
  readonly retries: readonly MemoryTraceRetryEntry[];
  readonly durationMs: number;
  readonly promptTokens: number | null;
  readonly cachedPromptTokens?: number | null;
  readonly completionTokens: number | null;
  readonly totalTokens: number | null;
  readonly errorMessage?: string | null;
}

export class MemoryConsolidationStore {
  readonly db: DatabaseSync;
  readonly vectorIndex: SqliteVectorIndex;

  constructor(filePath: string) {
    if (filePath !== ':memory:') {
      mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(filePath, { allowExtension: true });
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 3000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA temp_store = MEMORY;
        PRAGMA cache_size = -16000;
        PRAGMA foreign_keys = ON;
      `);
      this.initSchema();
      this.vectorIndex = new SqliteVectorIndex(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_datasets (
        dataset_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        source_type TEXT NOT NULL CHECK(source_type IN ('builtin', 'upload', 'history', 'live_scope')),
        source_ref TEXT,
        message_count INTEGER NOT NULL,
        speaker_count INTEGER NOT NULL,
        start_ts INTEGER,
        end_ts INTEGER,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memory_raw_messages (
        dataset_id TEXT NOT NULL REFERENCES memory_datasets(dataset_id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        msg_id TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        sender_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        content TEXT NOT NULL,
        reply_to TEXT,
        PRIMARY KEY (dataset_id, msg_id)
      );
      CREATE INDEX IF NOT EXISTS idx_raw_messages_seq ON memory_raw_messages(dataset_id, seq);
      CREATE INDEX IF NOT EXISTS idx_raw_messages_sender_ts ON memory_raw_messages(dataset_id, sender_id, timestamp DESC);

      CREATE TABLE IF NOT EXISTS memory_opaque_users (
        scope_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        user_ref TEXT NOT NULL,
        PRIMARY KEY (scope_id, user_id),
        UNIQUE (scope_id, user_ref)
      );

      CREATE TABLE IF NOT EXISTS memory_audio_messages (
        scope_id TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        sender_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        content TEXT NOT NULL,
        reply_to TEXT,
        status TEXT NOT NULL CHECK(status IN ('pending', 'ready', 'failed')),
        audio_text TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (scope_id, msg_id)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_audio_scope_time ON memory_audio_messages(scope_id, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_memory_audio_pending ON memory_audio_messages(status) WHERE status = 'pending';

      CREATE TABLE IF NOT EXISTS memory_runs (
        run_id TEXT PRIMARY KEY,
        dataset_id TEXT NOT NULL REFERENCES memory_datasets(dataset_id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK(status IN ('created', 'running', 'completed', 'failed', 'cancelled')),
        mode TEXT NOT NULL CHECK(mode IN ('mock', 'gateway', 'env')),
        provider_id TEXT,
        model TEXT NOT NULL,
        embedding_model TEXT,
        prompt_version TEXT NOT NULL,
        window_strategy TEXT NOT NULL CHECK(window_strategy IN ('count', 'silence_gap')),
        window_size INTEGER NOT NULL,
        silence_gap_ms INTEGER NOT NULL,
        total_batches INTEGER NOT NULL,
        completed_batches INTEGER NOT NULL,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memory_batches (
        run_id TEXT NOT NULL REFERENCES memory_runs(run_id) ON DELETE CASCADE,
        batch_id TEXT NOT NULL,
        batch_index INTEGER NOT NULL,
        start_seq INTEGER NOT NULL,
        end_seq INTEGER NOT NULL,
        msg_count INTEGER NOT NULL,
        start_ts INTEGER NOT NULL,
        end_ts INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'running', 'completed', 'failed')),
        error_message TEXT,
        started_at TEXT,
        finished_at TEXT,
        PRIMARY KEY (run_id, batch_id)
      );
      CREATE INDEX IF NOT EXISTS idx_batches_order ON memory_batches(run_id, batch_index);
      CREATE INDEX IF NOT EXISTS idx_batches_run_status_seq ON memory_batches(run_id, status, start_seq, end_seq);

      CREATE TABLE IF NOT EXISTS memory_episodes (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES memory_runs(run_id) ON DELETE CASCADE,
        batch_id TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        participants_json TEXT NOT NULL,
        start_ts INTEGER NOT NULL,
        end_ts INTEGER NOT NULL,
        importance INTEGER NOT NULL,
        evidence_ids_json TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_episodes_run_batch ON memory_episodes(run_id, batch_id);
      CREATE INDEX IF NOT EXISTS idx_episodes_run_importance ON memory_episodes(run_id, importance DESC, end_ts DESC, id);

      CREATE TABLE IF NOT EXISTS memory_discarded (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES memory_runs(run_id) ON DELETE CASCADE,
        batch_id TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        category TEXT NOT NULL,
        evidence_ids_json TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_discarded_run_batch ON memory_discarded(run_id, batch_id);

      CREATE TABLE IF NOT EXISTS memory_entities (
        run_id TEXT NOT NULL REFERENCES memory_runs(run_id) ON DELETE CASCADE,
        entity_id TEXT NOT NULL,
        canonical_name TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        external_id TEXT,
        aliases_json TEXT NOT NULL,
        description TEXT NOT NULL,
        first_batch_id TEXT NOT NULL,
        last_batch_id TEXT NOT NULL,
        mention_count INTEGER NOT NULL,
        evidence_ids_json TEXT NOT NULL,
        reason TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (run_id, entity_id)
      );
      CREATE INDEX IF NOT EXISTS idx_entities_run ON memory_entities(run_id, last_batch_id);

      CREATE TABLE IF NOT EXISTS memory_relations (
        run_id TEXT NOT NULL REFERENCES memory_runs(run_id) ON DELETE CASCADE,
        relation_id TEXT NOT NULL,
        source_entity_id TEXT NOT NULL,
        predicate TEXT NOT NULL,
        target_entity_id TEXT NOT NULL,
        confidence REAL NOT NULL,
        weight INTEGER NOT NULL,
        first_batch_id TEXT NOT NULL,
        last_batch_id TEXT NOT NULL,
        evidence_ids_json TEXT NOT NULL,
        reason TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (run_id, relation_id)
      );
      CREATE INDEX IF NOT EXISTS idx_relations_run ON memory_relations(run_id, last_batch_id);
      CREATE INDEX IF NOT EXISTS idx_relations_run_source ON memory_relations(run_id, source_entity_id);
      CREATE INDEX IF NOT EXISTS idx_relations_run_target ON memory_relations(run_id, target_entity_id);

      CREATE TABLE IF NOT EXISTS memory_profile_snapshots (
        run_id TEXT NOT NULL REFERENCES memory_runs(run_id) ON DELETE CASCADE,
        person_id TEXT NOT NULL,
        person_name TEXT NOT NULL,
        field TEXT NOT NULL,
        value TEXT NOT NULL,
        last_batch_id TEXT NOT NULL,
        evidence_ids_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (run_id, person_id, field)
      );

      CREATE TABLE IF NOT EXISTS memory_profile_diffs (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES memory_runs(run_id) ON DELETE CASCADE,
        batch_id TEXT NOT NULL,
        person_id TEXT NOT NULL,
        person_name TEXT NOT NULL,
        field TEXT NOT NULL,
        op TEXT NOT NULL CHECK(op IN ('add', 'update', 'remove')),
        old_value TEXT,
        new_value TEXT,
        evidence_ids_json TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_profiles_run_person ON memory_profile_snapshots(run_id, person_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_profile_diffs_run_batch ON memory_profile_diffs(run_id, batch_id);
      CREATE INDEX IF NOT EXISTS idx_profile_diffs_run_person ON memory_profile_diffs(run_id, person_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS memory_slang_entries (
        run_id TEXT NOT NULL REFERENCES memory_runs(run_id) ON DELETE CASCADE,
        term TEXT NOT NULL,
        meaning TEXT NOT NULL,
        examples_json TEXT NOT NULL,
        first_batch_id TEXT NOT NULL,
        last_batch_id TEXT NOT NULL,
        evidence_ids_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (run_id, term)
      );

      CREATE TABLE IF NOT EXISTS memory_slang_diffs (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES memory_runs(run_id) ON DELETE CASCADE,
        batch_id TEXT NOT NULL,
        term TEXT NOT NULL,
        op TEXT NOT NULL CHECK(op IN ('add', 'update', 'remove')),
        old_meaning TEXT,
        new_meaning TEXT,
        examples_json TEXT NOT NULL,
        evidence_ids_json TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_slang_diffs_run_batch ON memory_slang_diffs(run_id, batch_id);

      CREATE TABLE IF NOT EXISTS memory_traces (
        trace_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES memory_runs(run_id) ON DELETE CASCADE,
        batch_id TEXT NOT NULL,
        stage TEXT NOT NULL CHECK(stage IN ('episodes', 'graph', 'social')),
        provider_mode TEXT NOT NULL,
        model TEXT NOT NULL,
        prompt_version TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        user_prompt TEXT NOT NULL,
        raw_response TEXT NOT NULL,
        parse_status TEXT NOT NULL CHECK(parse_status IN ('ok', 'repaired', 'failed')),
        retry_count INTEGER NOT NULL,
        retries_json TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        prompt_tokens INTEGER,
        cached_prompt_tokens INTEGER,
        completion_tokens INTEGER,
        total_tokens INTEGER,
        error_message TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_traces_run_batch ON memory_traces(run_id, batch_id);

      CREATE TABLE IF NOT EXISTS memory_embedding_cache (
        cache_key TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        dims INTEGER NOT NULL,
        vector BLOB NOT NULL,
        last_used_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_embedding_cache_lru ON memory_embedding_cache(last_used_at ASC);

      CREATE TABLE IF NOT EXISTS memory_batch_checkpoints (
        run_id TEXT NOT NULL REFERENCES memory_runs(run_id) ON DELETE CASCADE,
        batch_id TEXT NOT NULL,
        stage TEXT NOT NULL CHECK(stage IN ('episodes', 'graph', 'social')),
        prompt_version TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        output_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (run_id, batch_id, stage)
      );
    `);

    const traceCols = (this.db.prepare('PRAGMA table_info(memory_traces)').all() as Array<{ name?: unknown }>)
      .map(col => String(col.name));
    if (!traceCols.includes('cached_prompt_tokens')) {
      this.db.exec('ALTER TABLE memory_traces ADD COLUMN cached_prompt_tokens INTEGER');
    }
    if (!this.db.prepare('PRAGMA table_info(memory_entities)').all().some(col => col.name === 'external_id')) {
      this.db.exec('ALTER TABLE memory_entities ADD COLUMN external_id TEXT');
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_entities_run_external ON memory_entities(run_id, external_id)');
  }

  getOrCreateOpaqueUserRef(scopeId: string, userId: string): string {
    const lookup = this.db.prepare('SELECT user_ref FROM memory_opaque_users WHERE scope_id = ? AND user_id = ?');
    const existing = lookup.get(scopeId, userId)?.user_ref;
    if (typeof existing === 'string') return existing;
    const inserted = this.db.prepare(`
      INSERT INTO memory_opaque_users (scope_id, user_id, user_ref)
      SELECT ?, ?, 'u' || (COALESCE(MAX(CAST(substr(user_ref, 2) AS INTEGER)), 0) + 1)
      FROM memory_opaque_users WHERE scope_id = ?
      ON CONFLICT(scope_id, user_id) DO NOTHING
      RETURNING user_ref
    `).get(scopeId, userId, scopeId)?.user_ref;
    return String(inserted ?? lookup.get(scopeId, userId)!.user_ref);
  }

  resolveOpaqueUserId(scopeId: string, userRef: string): string | undefined {
    const id = this.db.prepare('SELECT user_id FROM memory_opaque_users WHERE scope_id = ? AND user_ref = ?')
      .get(scopeId, userRef)?.user_id;
    return typeof id === 'string' ? id : undefined;
  }

  listOpaqueUsers(scopeId: string): Array<{ userId: string; userRef: string }> {
    return this.db.prepare('SELECT user_id, user_ref FROM memory_opaque_users WHERE scope_id = ? ORDER BY CAST(substr(user_ref, 2) AS INTEGER)')
      .all(scopeId).map(row => ({ userId: String(row.user_id), userRef: String(row.user_ref) }));
  }

  listDatasetIdentityIds(datasetId: string): { userIds: string[]; messageIds: string[] } {
    const ids = this.db.prepare('SELECT sender_id, msg_id, reply_to FROM memory_raw_messages WHERE dataset_id = ?').all(datasetId);
    return {
      userIds: [...new Set(ids.map(row => String(row.sender_id)))],
      messageIds: ids.flatMap(row => row.reply_to ? [String(row.msg_id), String(row.reply_to)] : [String(row.msg_id)]),
    };
  }

  private archiveDatasetId(runId: string): string {
    const datasetId = this.db.prepare('SELECT dataset_id FROM memory_runs WHERE run_id = ?').get(runId)?.dataset_id;
    return typeof datasetId === 'string' ? datasetId : runId;
  }

  searchArchiveMessages(runId: string, opts: ArchiveSearchOptions = {}): ArchiveSearchResult {
    const datasetId = this.archiveDatasetId(runId);
    const conditions = ['dataset_id = ?'];
    const args: Array<string | number> = [datasetId];
    if (opts.userId !== undefined) {
      conditions.push('sender_id = ?');
      args.push(opts.userId);
    }
    const query = opts.query?.trim().toLowerCase();
    if (query) {
      conditions.push('(instr(lower(content), ?) > 0 OR instr(lower(sender_name), ?) > 0)');
      args.push(query, query);
    }
    if (opts.afterTs !== undefined) {
      conditions.push('timestamp >= ?');
      args.push(opts.afterTs);
    }
    if (opts.beforeTs !== undefined) {
      conditions.push('timestamp < ?');
      args.push(opts.beforeTs);
    }
    if (opts.beforeMessageId) {
      const cursor = this.db.prepare('SELECT timestamp, seq FROM memory_raw_messages WHERE dataset_id = ? AND msg_id = ?')
        .get(datasetId, opts.beforeMessageId);
      if (!cursor) return { messages: [], total: 0, hasMore: false };
      conditions.push('(timestamp, seq) < (?, ?)');
      args.push(Number(cursor.timestamp), Number(cursor.seq));
    }
    const kindCondition = {
      all: '', text: "content <> ''", image: "instr(content, '[图片') > 0", file: "instr(content, '[文件') > 0",
      forward: "instr(content, '[合并转发') > 0", reply: 'reply_to IS NOT NULL',
    }[opts.kind ?? 'all'];
    if (kindCondition) conditions.push(kindCondition);
    const afterWhere = `FROM memory_raw_messages WHERE ${conditions.join(' AND ')}`;
    const total = Number(this.db.prepare(`SELECT count(*) AS total ${afterWhere}`).get(...args)?.total ?? 0);
    const limit = Math.min(50, Math.max(1, Math.trunc(opts.limit ?? 20)));
    const offset = Math.max(0, Math.trunc(opts.offset ?? 0));
    const messages = this.db.prepare(`
      SELECT msg_id, timestamp, sender_id, sender_name, content, reply_to
      ${afterWhere} ORDER BY timestamp DESC, seq DESC LIMIT ? OFFSET ?
    `).all(...args, limit, offset).map(mapRawMessage);
    return { total, hasMore: offset + messages.length < total, messages };
  }

  getArchiveMessage(runId: string, messageId: string): MemoryRawMessage | undefined {
    return this.getMessagesByIds(this.archiveDatasetId(runId), [messageId])[messageId];
  }

  queryPersonDossier(runId: string, userId: string, opts: PersonDossierOptions = {}): PersonDossier {
    const profileLimit = Math.max(0, Math.min(500, Math.trunc(opts.profileLimit ?? 80)));
    const profiles = profileLimit ? this.db.prepare(`
      SELECT * FROM (
        SELECT *, row_number() OVER (PARTITION BY lower(trim(field)) ORDER BY updated_at DESC, field ASC) AS field_rank
        FROM memory_profile_snapshots WHERE run_id = ? AND person_id = ?
      ) WHERE field_rank = 1 ORDER BY updated_at DESC, field ASC LIMIT ?
    `).all(runId, userId, profileLimit).map(mapProfileSnapshot) : [];
    const diffLimit = Math.max(0, Math.min(50, Math.trunc(opts.diffLimit ?? 10)));
    const profileDiffs = diffLimit ? this.db.prepare(`
      SELECT * FROM memory_profile_diffs WHERE run_id = ? AND person_id = ? ORDER BY created_at DESC, id LIMIT ?
    `).all(runId, userId, diffLimit).map(mapProfileDiff) : [];
    const episodeLimit = Math.max(0, Math.min(50, Math.trunc(opts.episodeLimit ?? 8)));
    const episodes = episodeLimit ? this.db.prepare(`
      SELECT ep.* FROM memory_episodes ep
      WHERE ep.run_id = ? ${opts.afterTs !== undefined ? 'AND ep.end_ts >= ?' : ''} AND EXISTS (
        SELECT 1 FROM json_each(ep.evidence_ids_json) evidence
        CROSS JOIN memory_raw_messages m ON m.dataset_id = ? AND m.msg_id = evidence.value
        WHERE m.sender_id = ? ${opts.afterTs !== undefined ? 'AND m.timestamp >= ?' : ''}
      ) ORDER BY ep.importance DESC, ep.end_ts DESC, ep.id LIMIT ?
    `).all(runId, ...(opts.afterTs !== undefined ? [opts.afterTs] : []), this.archiveDatasetId(runId), userId,
      ...(opts.afterTs !== undefined ? [opts.afterTs] : []), episodeLimit).map(row => this.mapEpisodeRow(row)) : [];

    const relationLimit = Math.max(0, Math.min(100, Math.trunc(opts.relationLimit ?? 16)));
    const personEntities = relationLimit ? this.db.prepare(`
      SELECT * FROM memory_entities WHERE run_id = ? AND external_id = ? AND entity_type = 'Person'
      ORDER BY mention_count DESC, entity_id
    `).all(runId, userId).map(mapEntityRow) : [];
    const personIds = new Set(personEntities.map(entity => entity.entityId));
    const boundIds = [...personIds];
    const placeholders = boundIds.map(() => '?').join(',');
    const relationRows = personIds.size ? this.db.prepare(`
      SELECT * FROM memory_relations WHERE run_id = ? AND source_entity_id IN (${placeholders}) AND confidence >= 0.65
      UNION
      SELECT * FROM memory_relations WHERE run_id = ? AND target_entity_id IN (${placeholders}) AND confidence >= 0.65
      ORDER BY confidence DESC, weight DESC, relation_id
    `)
      .all(runId, ...boundIds, runId, ...boundIds).map(mapRelationRow) : [];
    const otherId = (relation: MemoryRelationRecord) => personIds.has(relation.sourceEntityId) ? relation.targetEntityId : relation.sourceEntityId;
    const neighborIds = [...new Set(relationRows.map(otherId))];
    const targetNames = new Set(personEntities.flatMap(entity => [entity.canonicalName, ...entity.aliases])
      .filter(name => !isIdentityAlias(name)).map(normalizeEntityKey));
    const byId = new Map(this.getEntitiesByIds(runId, neighborIds).filter(entity => entity.entityType !== 'Person'
      || entity.externalId === userId
      || ![entity.canonicalName, ...entity.aliases].some(name => targetNames.has(normalizeEntityKey(name))))
      .map(entity => [entity.entityId, entity]));
    const relations = relationRows.filter(relation => byId.has(otherId(relation))).slice(0, relationLimit);
    const neighborEntities = [...new Set(relations.map(otherId))].flatMap(id => byId.get(id) ?? []);
    return { profiles, profileDiffs, personEntities, neighborEntities, relations, episodes };
  }

  computePersonStats(runId: string, userId: string, windowDays?: number): PersonStats {
    const afterTs = personWindowStart(windowDays);
    const datasetId = this.archiveDatasetId(runId);
    const scopeId = datasetId.replace(/^scope:/u, '');
    const rows = this.db.prepare(`
      SELECT m.timestamp, m.content, m.reply_to, quoted.sender_id AS reply_user, a.msg_id IS NOT NULL AS audio
      FROM memory_raw_messages m
      LEFT JOIN memory_raw_messages quoted ON quoted.dataset_id = m.dataset_id AND quoted.msg_id = m.reply_to
      LEFT JOIN memory_audio_messages a ON a.scope_id = ? AND a.msg_id = m.msg_id
      WHERE m.dataset_id = ? AND m.sender_id = ? ${afterTs !== undefined ? 'AND m.timestamp >= ?' : ''}
        AND NOT (substr(m.msg_id, 1, 6) = 'video:' OR substr(m.msg_id, 1, 7) = 'social:' OR (substr(m.msg_id, 1, 7) = 'vision:' AND quoted.msg_id IS NOT NULL))
    `).all(scopeId, datasetId, userId, ...(afterTs !== undefined ? [afterTs] : []));
    return summarizePersonMessages(rows.map(row => ({
      timestamp: Number(row.timestamp), content: String(row.content), replyTo: row.reply_to === null ? null : String(row.reply_to),
      replyUser: row.reply_user === null ? null : String(row.reply_user), audio: row.audio === 1,
    })), userId);
  }

  listPersonIdentityHints(runId: string, userId?: string): PersonIdentityHint[] {
    const grouped = new Map<string, {
      names: Set<string>; aliases: Set<string>; archiveMessageCount: number; lastMessageAt: number | null; profileCount: number;
    }>();
    const get = (userId: string) => {
      let hint = grouped.get(userId);
      if (!hint) grouped.set(userId, hint = { names: new Set(), aliases: new Set(), archiveMessageCount: 0, lastMessageAt: null, profileCount: 0 });
      return hint;
    };
    const addName = (names: Set<string>, raw: string) => {
      const name = normalizePersonName(raw);
      if (name && name !== '成员' && name !== '未知成员' && !isIdentityAlias(name)) names.add(name);
    };
    const exact = userId === undefined ? [] : [userId];
    const rawNames = this.db.prepare(`
      SELECT sender_id, sender_name, count(*) AS count, max(timestamp) AS last_at
      FROM memory_raw_messages WHERE dataset_id = ? AND substr(msg_id, 1, 6) <> 'video:' AND substr(msg_id, 1, 7) <> 'social:' ${exact.length ? 'AND sender_id = ?' : ''}
      GROUP BY sender_id, sender_name ORDER BY last_at DESC, sender_name
    `).all(this.archiveDatasetId(runId), ...exact);
    for (const row of rawNames) {
      const hint = get(String(row.sender_id));
      addName(hint.names, String(row.sender_name));
      hint.archiveMessageCount += Number(row.count);
      hint.lastMessageAt ??= Number(row.last_at);
    }
    for (const row of this.db.prepare(`
      SELECT person_id, person_name, count(*) AS count, max(updated_at) AS last_update
      FROM memory_profile_snapshots WHERE run_id = ? ${exact.length ? 'AND person_id = ?' : ''}
      GROUP BY person_id, person_name ORDER BY last_update DESC, person_name
    `).all(runId, ...exact)) {
      const hint = get(String(row.person_id));
      hint.profileCount += Number(row.count);
      addName(hint.names, String(row.person_name));
    }
    for (const row of this.db.prepare(`
      SELECT external_id, canonical_name, aliases_json FROM memory_entities
      WHERE run_id = ? AND entity_type = 'Person' AND external_id IS NOT NULL ${exact.length ? 'AND external_id = ?' : ''}
      ORDER BY mention_count DESC, entity_id
    `).all(runId, ...exact)) {
      const hint = get(String(row.external_id));
      for (const name of [String(row.canonical_name), ...parseJsonArray(row.aliases_json)]) addName(hint.aliases, name);
    }
    return [...grouped].filter(([userId]) => userId !== 'unknown' && userId !== '0').map(([userId, hint]) => ({
      ...hint, userId, names: [...hint.names], aliases: [...hint.aliases],
    }));
  }

  close(): void {
    this.db.close();
  }

  async sanitizeMemoryIdentities(options: IdentityCleanupOptions = {}): Promise<IdentityCleanupRunReport[]> {
    const dataVersion = () => Number(this.db.prepare('PRAGMA data_version').get()?.data_version);
    const totalChanges = () => Number(this.db.prepare('SELECT total_changes() AS count').get()?.count);
    const startingVersion = dataVersion();
    const startingChanges = totalChanges();
    const runs = this.listRuns();
    if (options.runId && !runs.some(run => run.runId === options.runId)) throw new Error('Memory run was not found');
    const groups = runs.flatMap(run => /^scope:[1-9]\d*$/u.test(run.runId) ? [run.runId.slice(6)] : []);
    const now = new Date().toISOString();
    const plans = runs.filter(run => !options.runId || run.runId === options.runId).map(run => {
      const { runId } = run;
      const messages = this.getDatasetMessages(run.datasetId);
      const names = archivedPersonNames(messages);
      const entities = this.db.prepare('SELECT * FROM memory_entities WHERE run_id = ? ORDER BY entity_id').all(runId).map(mapEntityRow);
      const relations = this.db.prepare('SELECT * FROM memory_relations WHERE run_id = ? ORDER BY relation_id').all(runId).map(mapRelationRow);
      const profileSnapshots = this.db.prepare('SELECT * FROM memory_profile_snapshots WHERE run_id = ?').all(runId).map(mapProfileSnapshot);
      const hasArchivedConflicts = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'memory_identity_cleanup_archive'").get();
      const previousConflicts = hasArchivedConflicts ? this.db.prepare(`
        SELECT payload_json FROM memory_identity_cleanup_archive WHERE run_id = ? AND kind = 'entity'
      `).all(runId).flatMap(row => {
        const payload = JSON.parse(String(row.payload_json)) as { original?: MemoryEntityRecord; unassignedIds?: string[] };
        return payload.original && payload.unassignedIds ? [payload.original] : [];
      }) : [];
      const graph = planGraphIdentityCleanup({ entities, relations, messages, namesByUser: names, profileSnapshots, previousConflicts, now });
      const nameFix = (row: Record<string, unknown>) => {
        const old = String(row.person_name);
        const cleaned = normalizePersonName(old);
        return (cleaned && !isIdentityAlias(cleaned) ? cleaned : undefined) ?? names.get(String(row.person_id))?.[0] ?? '成员';
      };
      const profiles = profileSnapshots.flatMap(row => {
        const name = nameFix({ person_name: row.personName, person_id: row.personId });
        return name !== row.personName ? [{ personId: row.personId, field: row.field, name }] : [];
      });
      const diffs = this.db.prepare('SELECT id, person_id, person_name FROM memory_profile_diffs WHERE run_id = ?').all(runId)
        .flatMap(row => {
          const name = nameFix(row);
          return name !== row.person_name ? [{ id: String(row.id), name }] : [];
        });
      const vectors = this.db.prepare("SELECT item_id, dims FROM memory_vectors WHERE run_id = ? AND kind = 'entity'").all(runId);
      const dimensions = new Map<number, number>();
      const indexed = new Set(vectors.map(row => String(row.item_id)));
      for (const row of vectors) {
        const dims = Number(row.dims);
        dimensions.set(dims, (dimensions.get(dims) ?? 0) + 1);
      }
      const expectedDims = [...dimensions].sort((a, b) => b[1] - a[1])[0]?.[0];
      const changed = new Set(graph.vectorEntities.map(row => row.entityId));
      const oldById = new Map(entities.map(row => [row.entityId, row]));
      const reindex = graph.entities.filter(row => changed.has(row.entityId) || (!indexed.has(row.entityId) && oldById.get(row.entityId) !== row));
      const dropVectors = graph.removedEntityIds.filter(id => indexed.has(id));
      const mapper = new OpaqueIdMapper(runId.replace(/^scope:/u, ''), 0);
      mapper.registerSensitiveGroupIds(groups);
      mapper.registerSensitiveUserIds(messages.map(row => row.sender_id));
      mapper.registerSensitiveMessageIds(messages.flatMap(row => row.reply_to ? [row.msg_id, row.reply_to] : [row.msg_id]));
      const report: IdentityCleanupRunReport = {
        runId, ...graph.report,
        profileNames: profiles.length, profileDiffNames: diffs.length,
        vectorsRebuilt: reindex.length, vectorsRemoved: dropVectors.length,
        personEntitiesBefore: entities.filter(row => row.entityType === 'Person').length,
        personEntitiesAfter: graph.entities.filter(row => row.entityType === 'Person').length,
      };
      return { run, profiles, diffs, graph, reindex, expectedDims, dropVectors, mapper, report,
        graphChanged: graph.entities.some(row => oldById.get(row.entityId) !== row) || graph.removedEntityIds.length > 0 };
    });
    const report = plans.map(plan => plan.report);
    const changedPlans = plans.filter(plan => plan.graphChanged || plan.profiles.length || plan.diffs.length);
    if (options.dryRun || !changedPlans.length) return report;

    const results = await Promise.all(changedPlans.map(async plan => {
      const model = plan.run.embeddingModel ?? 'local-bigram-128d';
      const texts = plan.reindex.map(row => plan.mapper.sanitizeText(entityEmbeddingText(row.canonicalName, row.aliases, row.description)));
      const vectors: Float32Array[] = [];
      for (let offset = 0; offset < texts.length; offset += 8) {
        const inputs = texts.slice(offset, offset + 8);
        const batch = model === 'local-bigram-128d' || plan.run.mode === 'mock'
          ? inputs.map(value => localDeterministicEmbed(value, plan.expectedDims ?? 128))
          : await options.embed?.({ model, texts: inputs });
        if (!batch || batch.length !== inputs.length || batch.some(vec => !vec.length
          || vec.length !== (plan.expectedDims ?? batch[0]!.length) || !vec.every(Number.isFinite))) {
          throw new Error(`Identity cleanup requires valid ${model} vectors matching the run index`);
        }
        vectors.push(...batch);
      }
      return { plan, vectors };
    }));

    this.runInTransaction(() => {
      if (dataVersion() !== startingVersion || totalChanges() !== startingChanges) {
        throw new Error('Memory changed while cleanup was preparing. Stop writers and rerun the dry-run.');
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS memory_identity_cleanup_archive (
          run_id TEXT NOT NULL REFERENCES memory_runs(run_id) ON DELETE CASCADE,
          kind TEXT NOT NULL CHECK(kind IN ('entity', 'relation')),
          item_id TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          archived_at TEXT NOT NULL,
          PRIMARY KEY (run_id, kind, item_id)
        );
      `);
      const updateSnapshot = this.db.prepare('UPDATE memory_profile_snapshots SET person_name = ? WHERE run_id = ? AND person_id = ? AND field = ?');
      const updateDiff = this.db.prepare('UPDATE memory_profile_diffs SET person_name = ? WHERE run_id = ? AND id = ?');
      const archive = this.db.prepare('INSERT OR IGNORE INTO memory_identity_cleanup_archive VALUES (?, ?, ?, ?, ?)');
      for (const { plan, vectors } of results) {
        const { runId } = plan.run;
        for (const row of plan.profiles) updateSnapshot.run(row.name, runId, row.personId, row.field);
        for (const row of plan.diffs) updateDiff.run(row.name, runId, row.id);
        if (plan.graphChanged) this.writeGraphStage(runId, plan.graph.entities, plan.graph.relations);
        for (const row of plan.graph.archived) archive.run(runId, row.kind, row.id, JSON.stringify(row.payload), now);
        for (const entityId of plan.dropVectors) this.vectorIndex.deleteItem(runId, 'entity', entityId);
        for (const [index, row] of plan.reindex.entries()) {
          const preview = plan.mapper.sanitizeText(`${row.canonicalName} [${row.entityType}] ${row.aliases.join('/')}`);
          this.vectorIndex.upsert(runId, 'entity', row.entityId, vectors[index]!, preview);
        }
      }
    });
    return report;
  }

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  ensureBuiltinDataset(): MemoryDatasetSummary {
    const existing = this.getDataset(BUILTIN_SAMPLE_DATASET_ID);
    if (existing) return existing;
    return this.createDataset({
      datasetId: BUILTIN_SAMPLE_DATASET_ID,
      name: BUILTIN_SAMPLE_DATASET_NAME,
      sourceType: 'builtin',
      sourceRef: 'builtin-v1',
      messages: BUILTIN_SAMPLE_MESSAGES,
    });
  }

  createDataset(input: {
    readonly datasetId?: string;
    readonly name: string;
    readonly sourceType: MemoryDatasetSourceType;
    readonly sourceRef?: string;
    readonly messages: readonly MemoryRawMessage[];
  }): MemoryDatasetSummary {
    if (input.messages.length === 0) {
      throw new Error('Dataset must contain at least one message');
    }

    const sorted = input.messages
      .map((m, idx) => ({ m, idx }))
      .sort((a, b) => (a.m.timestamp - b.m.timestamp) || (a.idx - b.idx))
      .map(x => x.m);

    const datasetId = input.datasetId ?? `ds-${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const speakers = new Set(sorted.map(m => m.sender_id)).size;
    const startTs = sorted[0]?.timestamp ?? null;
    const endTs = sorted[sorted.length - 1]?.timestamp ?? null;

    this.runInTransaction(() => {
      this.db.prepare(`
        INSERT INTO memory_datasets (dataset_id, name, source_type, source_ref, message_count, speaker_count, start_ts, end_ts, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        datasetId,
        input.name.trim(),
        input.sourceType,
        input.sourceRef ?? null,
        sorted.length,
        speakers,
        startTs,
        endTs,
        now,
      );

      const insertMsg = this.db.prepare(`
        INSERT OR REPLACE INTO memory_raw_messages (dataset_id, seq, msg_id, timestamp, sender_id, sender_name, content, reply_to)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      sorted.forEach((m, index) => {
        insertMsg.run(
          datasetId,
          index + 1,
          m.msg_id,
          m.timestamp,
          m.sender_id,
          m.sender_name,
          m.content,
          m.reply_to ?? null,
        );
      });
    });

    return {
      datasetId,
      name: input.name.trim(),
      sourceType: input.sourceType,
      sourceRef: input.sourceRef,
      messageCount: sorted.length,
      speakerCount: speakers,
      startTs,
      endTs,
      createdAt: now,
    };
  }

  listDatasets(): MemoryDatasetSummary[] {
    const rows = this.db.prepare(`
      SELECT dataset_id, name, source_type, source_ref, message_count, speaker_count, start_ts, end_ts, created_at
      FROM memory_datasets
      ORDER BY CASE WHEN source_type = 'builtin' THEN 0 ELSE 1 END, created_at DESC
    `).all() as Record<string, unknown>[];

    return rows.map(row => ({
      datasetId: String(row.dataset_id),
      name: String(row.name),
      sourceType: String(row.source_type) as MemoryDatasetSourceType,
      ...(row.source_ref ? { sourceRef: String(row.source_ref) } : {}),
      messageCount: Number(row.message_count),
      speakerCount: Number(row.speaker_count),
      startTs: row.start_ts === null ? null : Number(row.start_ts),
      endTs: row.end_ts === null ? null : Number(row.end_ts),
      createdAt: String(row.created_at),
    }));
  }

  getDataset(datasetId: string): MemoryDatasetSummary | undefined {
    const row = this.db.prepare(`
      SELECT dataset_id, name, source_type, source_ref, message_count, speaker_count, start_ts, end_ts, created_at
      FROM memory_datasets
      WHERE dataset_id = ?
    `).get(datasetId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      datasetId: String(row.dataset_id),
      name: String(row.name),
      sourceType: String(row.source_type) as MemoryDatasetSourceType,
      ...(row.source_ref ? { sourceRef: String(row.source_ref) } : {}),
      messageCount: Number(row.message_count),
      speakerCount: Number(row.speaker_count),
      startTs: row.start_ts === null ? null : Number(row.start_ts),
      endTs: row.end_ts === null ? null : Number(row.end_ts),
      createdAt: String(row.created_at),
    };
  }

  deleteDataset(datasetId: string): boolean {
    const existing = this.getDataset(datasetId);
    if (!existing || existing.sourceType === 'builtin') return false;
    let deleted = false;
    this.runInTransaction(() => {
      const runRows = this.db.prepare('SELECT run_id FROM memory_runs WHERE dataset_id = ?').all(datasetId) as Array<{ run_id: string }>;
      for (const row of runRows) {
        this.vectorIndex.clearRun(String(row.run_id));
      }
      const res = this.db.prepare('DELETE FROM memory_datasets WHERE dataset_id = ?').run(datasetId);
      deleted = Number(res.changes) > 0;
    });
    return deleted;
  }

  /**
   * Incrementally appends new real messages into an existing or new dataset without
   * altering the `seq` ordering of already-ingested messages (essential for batch stability).
   */
  upsertDatasetMessages(input: {
    readonly datasetId: string;
    readonly name: string;
    readonly sourceType: MemoryDatasetSourceType;
    readonly sourceRef?: string;
    readonly messages: readonly MemoryRawMessage[];
  }): { readonly dataset: MemoryDatasetSummary; readonly insertedCount: number } {
    const now = new Date().toISOString();
    let insertedCount = 0;

    const sorted = input.messages
      .map((m, idx) => ({ m, idx }))
      .sort((a, b) => (a.m.timestamp - b.m.timestamp) || (a.idx - b.idx))
      .map(x => x.m);

    this.runInTransaction(() => {
      const existingDs = this.getDataset(input.datasetId);
      if (!existingDs) {
        this.db.prepare(`
          INSERT INTO memory_datasets (dataset_id, name, source_type, source_ref, message_count, speaker_count, start_ts, end_ts, created_at)
          VALUES (?, ?, ?, ?, 0, 0, NULL, NULL, ?)
        `).run(input.datasetId, input.name.trim(), input.sourceType, input.sourceRef ?? null, now);
      } else if (existingDs.name !== input.name.trim()) {
        this.db.prepare('UPDATE memory_datasets SET name = ? WHERE dataset_id = ?').run(input.name.trim(), input.datasetId);
      }

      if (sorted.length > 0) {
        // Check existence only for incoming msg_ids instead of loading the entire dataset into memory.
        const existingIds = new Set<string>();
        const incomingUniqueIds = [...new Set(sorted.map(m => m.msg_id))];
        for (let offset = 0; offset < incomingUniqueIds.length; offset += 400) {
          const chunk = incomingUniqueIds.slice(offset, offset + 400);
          const placeholders = chunk.map(() => '?').join(',');
          const rows = this.db.prepare(
            `SELECT msg_id FROM memory_raw_messages WHERE dataset_id = ? AND msg_id IN (${placeholders})`,
          ).all(input.datasetId, ...chunk) as Array<{ msg_id: string }>;
          for (const r of rows) existingIds.add(String(r.msg_id));
        }

        const maxSeqRow = this.db.prepare(
          'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM memory_raw_messages WHERE dataset_id = ?',
        ).get(input.datasetId) as { max_seq: number };
        let nextSeq = Number(maxSeqRow.max_seq);

        const insertMsg = this.db.prepare(`
          INSERT OR IGNORE INTO memory_raw_messages (dataset_id, seq, msg_id, timestamp, sender_id, sender_name, content, reply_to)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const m of sorted) {
          if (existingIds.has(m.msg_id)) continue;
          existingIds.add(m.msg_id);
          nextSeq += 1;
          const res = insertMsg.run(
            input.datasetId,
            nextSeq,
            m.msg_id,
            m.timestamp,
            m.sender_id,
            m.sender_name,
            m.content,
            m.reply_to ?? null,
          );
          if (Number(res.changes) > 0) {
            insertedCount += 1;
          }
        }
      }

      if (insertedCount > 0 || !existingDs) {
        const stats = this.db.prepare(`
          SELECT COUNT(*) AS cnt, COUNT(DISTINCT sender_id) AS speakers, MIN(timestamp) AS min_ts, MAX(timestamp) AS max_ts
          FROM memory_raw_messages
          WHERE dataset_id = ?
        `).get(input.datasetId) as { cnt: number; speakers: number; min_ts: number | null; max_ts: number | null };
        this.db.prepare(`
          UPDATE memory_datasets
          SET message_count = ?, speaker_count = ?, start_ts = ?, end_ts = ?
          WHERE dataset_id = ?
        `).run(Number(stats.cnt), Number(stats.speakers), stats.min_ts, stats.max_ts, input.datasetId);
      }
    });

    const dataset = this.getDataset(input.datasetId)!;
    return { dataset, insertedCount };
  }

  ensureScopeRun(input: {
    readonly scopeId: string;
    readonly datasetId: string;
    readonly mode: MemoryRunMode;
    readonly providerId?: string | null;
    readonly model: string;
    readonly embeddingModel?: string | null;
    readonly promptVersion: string;
    readonly windowStrategy: MemoryWindowStrategy;
    readonly windowSize: number;
    readonly silenceGapMs: number;
  }): MemoryRunDetailResponse {
    const runId = `scope:${input.scopeId}`;
    const existing = this.getRunDetail(runId);
    const now = new Date().toISOString();
    if (!existing) {
      this.db.prepare(`
        INSERT INTO memory_runs (
          run_id, dataset_id, status, mode, provider_id, model, embedding_model,
          prompt_version, window_strategy, window_size, silence_gap_ms,
          total_batches, completed_batches, error_message, created_at, updated_at
        ) VALUES (?, ?, 'created', ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, ?, ?)
      `).run(
        runId,
        input.datasetId,
        input.mode,
        input.providerId ?? null,
        input.model,
        input.embeddingModel ?? null,
        input.promptVersion,
        input.windowStrategy,
        input.windowSize,
        input.silenceGapMs,
        now,
        now,
      );
      return this.getRunDetail(runId)!;
    }

    this.db.prepare(`
      UPDATE memory_runs
      SET mode = ?, provider_id = ?, model = ?, embedding_model = ?,
          window_strategy = ?, window_size = ?, silence_gap_ms = ?, updated_at = ?
      WHERE run_id = ?
    `).run(
      input.mode,
      input.providerId ?? null,
      input.model,
      input.embeddingModel ?? null,
      input.windowStrategy,
      input.windowSize,
      input.silenceGapMs,
      now,
      runId,
    );
    return this.getRunDetail(runId)!;
  }

  getMaxBatchedSeq(runId: string): number {
    const row = this.db.prepare(
      'SELECT COALESCE(MAX(end_seq), 0) AS max_seq FROM memory_batches WHERE run_id = ?',
    ).get(runId) as { max_seq: number };
    return Number(row.max_seq);
  }

  getPendingMessageCount(runId: string, datasetId: string): number {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS cnt
      FROM memory_raw_messages m
      WHERE m.dataset_id = ?
        AND NOT EXISTS (
          SELECT 1 FROM memory_batches b
          WHERE b.run_id = ? AND b.status = 'completed' AND m.seq >= b.start_seq AND m.seq <= b.end_seq
        )
    `).get(datasetId, runId) as { cnt: number };
    return Number(row.cnt);
  }

  getPendingSummary(runId: string, datasetId: string): MemoryPendingSummary {
    const pendingMessages = this.getPendingMessageCount(runId, datasetId);
    const maxBatchedSeq = this.getMaxBatchedSeq(runId);
    const unbatchedRow = this.db.prepare(`
      SELECT COUNT(*) AS cnt, MAX(timestamp) AS last_ts
      FROM memory_raw_messages
      WHERE dataset_id = ? AND seq > ?
    `).get(datasetId, maxBatchedSeq) as { cnt: number; last_ts: number | null };

    const batchRows = this.db.prepare(`
      SELECT status, COUNT(*) AS cnt
      FROM memory_batches
      WHERE run_id = ? AND status IN ('pending', 'failed')
      GROUP BY status
    `).all(runId) as Array<{ status: string; cnt: number }>;

    let pendingBatchCount = 0;
    let failedBatchCount = 0;
    for (const r of batchRows) {
      if (r.status === 'pending') pendingBatchCount = Number(r.cnt);
      else if (r.status === 'failed') failedBatchCount = Number(r.cnt);
    }

    return {
      pendingMessages,
      unbatchedMessages: Number(unbatchedRow.cnt),
      lastUnbatchedMessageAt: unbatchedRow.last_ts === null ? null : Number(unbatchedRow.last_ts),
      pendingBatchCount,
      failedBatchCount,
    };
  }

  appendPendingBatches(runId: string, datasetId: string, options: SliceOptions): MemoryBatchSummary[] {
    const maxBatchedSeq = this.getMaxBatchedSeq(runId);
    const maxBatchIdxRow = this.db.prepare(
      'SELECT COALESCE(MAX(batch_index), 0) AS max_idx FROM memory_batches WHERE run_id = ?',
    ).get(runId) as { max_idx: number };
    let nextBatchIdx = Number(maxBatchIdxRow.max_idx);

    const rows = this.db.prepare(`
      SELECT seq, msg_id, timestamp, sender_id, sender_name, content, reply_to
      FROM memory_raw_messages
      WHERE dataset_id = ? AND seq > ?
      ORDER BY seq ASC
    `).all(datasetId, maxBatchedSeq) as Record<string, unknown>[];

    if (rows.length === 0) return [];

    const unbatched: Array<MemoryRawMessage & { readonly seq: number }> = rows.map(r => ({
      seq: Number(r.seq),
      msg_id: String(r.msg_id),
      timestamp: Number(r.timestamp),
      sender_id: String(r.sender_id),
      sender_name: String(r.sender_name),
      content: String(r.content),
      reply_to: r.reply_to === null ? null : String(r.reply_to),
    }));

    // Batch membership is read back as a contiguous seq range. A late message can
    // have an earlier timestamp, so retain the sequence order from the query.
    const slices = sliceMessagesIntoBatches(unbatched, { ...options, preserveInputOrder: true });
    const created: MemoryBatchSummary[] = [];
    const now = new Date().toISOString();

    this.runInTransaction(() => {
      const insertBatch = this.db.prepare(`
        INSERT INTO memory_batches (
          run_id, batch_id, batch_index, start_seq, end_seq, msg_count,
          start_ts, end_ts, status, error_message, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL)
      `);
      for (const slice of slices) {
        nextBatchIdx += 1;
        const batchId = `batch-${String(nextBatchIdx).padStart(3, '0')}`;
        const realStartSeq = slice.messages[0]!.seq;
        const realEndSeq = slice.messages[slice.messages.length - 1]!.seq;
        insertBatch.run(
          runId,
          batchId,
          nextBatchIdx,
          realStartSeq,
          realEndSeq,
          slice.msgCount,
          slice.startTs,
          slice.endTs,
        );
        created.push({
          runId,
          batchId,
          batchIndex: nextBatchIdx,
          startSeq: realStartSeq,
          endSeq: realEndSeq,
          msgCount: slice.msgCount,
          startTs: slice.startTs,
          endTs: slice.endTs,
          status: 'pending',
          errorMessage: null,
          startedAt: null,
          finishedAt: null,
        });
      }

      const totalRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM memory_batches WHERE run_id = ?').get(runId) as { cnt: number };
      this.db.prepare('UPDATE memory_runs SET total_batches = ?, updated_at = ? WHERE run_id = ?')
        .run(Number(totalRow.cnt), now, runId);
    });

    return created;
  }

  updateRunModelMetadata(
    runId: string,
    mode: MemoryRunMode,
    providerId: string | null,
    model: string,
    embeddingModel: string | null,
  ): void {
    this.db.prepare(`
      UPDATE memory_runs SET mode = ?, provider_id = ?, model = ?, embedding_model = ?, updated_at = ?
      WHERE run_id = ?
    `).run(mode, providerId, model, embeddingModel, new Date().toISOString(), runId);
  }

  resetRunConsolidation(runId: string): void {
    const now = new Date().toISOString();
    this.runInTransaction(() => {
      this.db.prepare('DELETE FROM memory_episodes WHERE run_id = ?').run(runId);
      this.db.prepare('DELETE FROM memory_discarded WHERE run_id = ?').run(runId);
      this.db.prepare('DELETE FROM memory_entities WHERE run_id = ?').run(runId);
      this.db.prepare('DELETE FROM memory_relations WHERE run_id = ?').run(runId);
      this.db.prepare('DELETE FROM memory_profile_snapshots WHERE run_id = ?').run(runId);
      this.db.prepare('DELETE FROM memory_profile_diffs WHERE run_id = ?').run(runId);
      this.db.prepare('DELETE FROM memory_slang_entries WHERE run_id = ?').run(runId);
      this.db.prepare('DELETE FROM memory_slang_diffs WHERE run_id = ?').run(runId);
      this.db.prepare('DELETE FROM memory_traces WHERE run_id = ?').run(runId);
      this.db.prepare('DELETE FROM memory_batch_checkpoints WHERE run_id = ?').run(runId);
      this.db.prepare('DELETE FROM memory_batches WHERE run_id = ?').run(runId);
      this.vectorIndex.clearRun(runId);
      this.db.prepare(`
        UPDATE memory_runs
        SET status = 'created', total_batches = 0, completed_batches = 0, error_message = NULL, updated_at = ?
        WHERE run_id = ?
      `).run(now, runId);
    });
  }

  getRunMessagesPage(
    runId: string,
    options?: {
      readonly batchId?: string;
      readonly limit?: number;
      readonly beforeSeq?: number;
    },
  ): {
    readonly messages: Array<MemoryRawMessage & { readonly seq: number; readonly batchId?: string | null }>;
    readonly total: number;
    readonly hasMore: boolean;
    readonly nextBeforeSeq: number | null;
  } {
    if (options?.batchId) {
      const messages = this.getBatchMessages(runId, options.batchId);
      return {
        messages,
        total: messages.length,
        hasMore: false,
        nextBeforeSeq: null,
      };
    }
    const detail = this.getRunDetail(runId);
    if (!detail) {
      return { messages: [], total: 0, hasMore: false, nextBeforeSeq: null };
    }
    const safeLimit = Math.max(10, Math.min(500, Math.floor(options?.limit ?? 100)));
    const beforeSeq = options?.beforeSeq !== undefined && Number.isFinite(options.beforeSeq) && options.beforeSeq > 0
      ? Math.floor(options.beforeSeq)
      : undefined;
    const totalRow = this.db.prepare(
      'SELECT COUNT(*) AS cnt FROM memory_raw_messages WHERE dataset_id = ?',
    ).get(detail.run.datasetId) as { cnt: number };
    const total = Number(totalRow.cnt);

    const rows = (beforeSeq !== undefined
      ? this.db.prepare(`
          SELECT seq, msg_id, timestamp, sender_id, sender_name, content, reply_to
          FROM memory_raw_messages
          WHERE dataset_id = ? AND seq < ?
          ORDER BY seq DESC
          LIMIT ?
        `).all(detail.run.datasetId, beforeSeq, safeLimit + 1)
      : this.db.prepare(`
          SELECT seq, msg_id, timestamp, sender_id, sender_name, content, reply_to
          FROM memory_raw_messages
          WHERE dataset_id = ?
          ORDER BY seq DESC
          LIMIT ?
        `).all(detail.run.datasetId, safeLimit + 1)) as Record<string, unknown>[];

    const hasMore = rows.length > safeLimit;
    const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;
    pageRows.reverse();

    const batches = detail.batches;
    const messages = pageRows.map(r => {
      const seq = Number(r.seq);
      const ownerBatch = batches.find(b => seq >= b.startSeq && seq <= b.endSeq)?.batchId ?? null;
      return {
        seq,
        msg_id: String(r.msg_id),
        timestamp: Number(r.timestamp),
        sender_id: String(r.sender_id),
        sender_name: String(r.sender_name),
        content: String(r.content),
        reply_to: r.reply_to === null ? null : String(r.reply_to),
        batchId: ownerBatch,
      };
    });

    return {
      messages,
      total,
      hasMore,
      nextBeforeSeq: hasMore && messages.length > 0 ? messages[0]!.seq : null,
    };
  }

  getRunMessages(
    runId: string,
    batchId?: string,
    limit = 300,
  ): Array<MemoryRawMessage & { readonly seq: number; readonly batchId?: string | null }> {
    if (batchId) {
      return this.getBatchMessages(runId, batchId);
    }
    const detail = this.getRunDetail(runId);
    if (!detail) return [];
    const safeLimit = Math.max(10, Math.min(2000, Math.floor(limit)));
    const batches = detail.batches;
    const rows = this.db.prepare(`
      SELECT seq, msg_id, timestamp, sender_id, sender_name, content, reply_to
      FROM memory_raw_messages
      WHERE dataset_id = ?
      ORDER BY seq DESC
      LIMIT ?
    `).all(detail.run.datasetId, safeLimit) as Record<string, unknown>[];

    rows.reverse();
    return rows.map(r => {
      const seq = Number(r.seq);
      const ownerBatch = batches.find(b => seq >= b.startSeq && seq <= b.endSeq)?.batchId ?? null;
      return {
        seq,
        msg_id: String(r.msg_id),
        timestamp: Number(r.timestamp),
        sender_id: String(r.sender_id),
        sender_name: String(r.sender_name),
        content: String(r.content),
        reply_to: r.reply_to === null ? null : String(r.reply_to),
        batchId: ownerBatch,
      };
    });
  }

  getDatasetMessages(datasetId: string): Array<MemoryRawMessage & { readonly seq: number }> {
    const rows = this.db.prepare(`
      SELECT seq, msg_id, timestamp, sender_id, sender_name, content, reply_to
      FROM memory_raw_messages
      WHERE dataset_id = ?
      ORDER BY seq ASC
    `).all(datasetId) as Record<string, unknown>[];

    return rows.map(r => ({
      seq: Number(r.seq),
      msg_id: String(r.msg_id),
      timestamp: Number(r.timestamp),
      sender_id: String(r.sender_id),
      sender_name: String(r.sender_name),
      content: String(r.content),
      reply_to: r.reply_to === null ? null : String(r.reply_to),
    }));
  }

  getMessagesByIds(datasetId: string, msgIds: readonly string[]): Record<string, MemoryRawMessage> {
    if (msgIds.length === 0) return {};
    const unique = [...new Set(msgIds)];
    const out: Record<string, MemoryRawMessage> = Object.create(null);
    for (let offset = 0; offset < unique.length; offset += 400) {
      const chunk = unique.slice(offset, offset + 400);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db.prepare(`
        SELECT msg_id, timestamp, sender_id, sender_name, content, reply_to
        FROM memory_raw_messages
        WHERE dataset_id = ? AND msg_id IN (${placeholders})
      `).all(datasetId, ...chunk) as Record<string, unknown>[];

      for (const r of rows) {
        const id = String(r.msg_id);
        out[id] = mapRawMessage(r);
      }
    }
    return out;
  }

  getAudioMessageIds(scopeId: string, msgIds: readonly string[]): Set<string> {
    const found = new Set<string>();
    if (msgIds.length === 0) return found;
    const unique = [...new Set(msgIds)];
    for (let offset = 0; offset < unique.length; offset += 400) {
      const chunk = unique.slice(offset, offset + 400);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db.prepare(
        `SELECT msg_id FROM memory_audio_messages WHERE scope_id = ? AND msg_id IN (${placeholders})`,
      ).all(scopeId, ...chunk) as Array<{ msg_id: string }>;
      for (const r of rows) found.add(String(r.msg_id));
    }
    return found;
  }

  updateRawMessageContent(datasetId: string, msgId: string, content: string): boolean {
    const cleaned = content.trim();
    if (!cleaned) return false;
    const res = this.db.prepare(
      'UPDATE memory_raw_messages SET content = ? WHERE dataset_id = ? AND msg_id = ?',
    ).run(cleaned, datasetId, msgId);
    return Number(res.changes) > 0;
  }

  markSocialEvidenceRecalled(datasetId: string, msgId: string): boolean {
    const marker = '[分享已撤回]';
    const result = this.db.prepare(`
      UPDATE memory_raw_messages SET content = ?
      WHERE dataset_id = ? AND reply_to = ? AND substr(msg_id, 1, 7) = 'social:' AND content <> ?
    `).run(marker, datasetId, msgId, marker);
    return Number(result.changes) > 0;
  }

  markVideoEvidenceRecalled(datasetId: string, msgId: string): boolean {
    const marker = '[视频已撤回]';
    const result = this.db.prepare(`
      UPDATE memory_raw_messages SET content = ?
      WHERE dataset_id = ? AND reply_to = ? AND substr(msg_id, 1, 6) = 'video:' AND content <> ?
    `).run(marker, datasetId, msgId, marker);
    return Number(result.changes) > 0;
  }

  registerAudioMessage(scopeId: string, message: MemoryRawMessage): void {
    this.db.prepare(`
      INSERT INTO memory_audio_messages (scope_id, msg_id, timestamp, sender_id, sender_name, content, reply_to, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')
      ON CONFLICT(scope_id, msg_id) DO NOTHING
    `).run(
      scopeId, message.msg_id, message.timestamp, message.sender_id, message.sender_name,
      message.content, message.reply_to ?? null,
    );
  }

  private mapAudioMessage(row: Record<string, unknown>) {
    return {
      scopeId: String(row.scope_id),
      message: {
        msg_id: String(row.msg_id),
        timestamp: Number(row.timestamp),
        sender_id: String(row.sender_id),
        sender_name: String(row.sender_name),
        content: String(row.content),
        reply_to: row.reply_to === null ? null : String(row.reply_to),
      },
      status: String(row.status) as 'pending' | 'ready' | 'failed',
      audioText: String(row.audio_text),
    };
  }

  getAudioMessage(scopeId: string, msgId: string) {
    const row = this.db.prepare(
      'SELECT * FROM memory_audio_messages WHERE scope_id = ? AND msg_id = ?',
    ).get(scopeId, msgId);
    return row ? this.mapAudioMessage(row) : undefined;
  }

  listPendingAudioMessages() {
    return this.db.prepare(
      "SELECT * FROM memory_audio_messages WHERE status = 'pending' ORDER BY timestamp ASC",
    ).all().map(row => this.mapAudioMessage(row));
  }

  finishAudioMessage(scopeId: string, msgId: string, status: 'ready' | 'failed', audioText: string): void {
    this.db.prepare(`
      UPDATE memory_audio_messages SET status = ?, audio_text = ? WHERE scope_id = ? AND msg_id = ?
    `).run(status, audioText, scopeId, msgId);
  }

  forgetAudioMessage(scopeId: string, msgId: string): void {
    this.db.prepare('DELETE FROM memory_audio_messages WHERE scope_id = ? AND msg_id = ?').run(scopeId, msgId);
  }

  listAudioMessages(scopeId: string, query: string, limit: number) {
    const normalized = query.trim().toLowerCase();
    const terms = [...new Set(normalized.split(/\s+/u))].filter(Boolean).slice(0, 8);
    const conditions = terms.map(() => 'instr(lower(audio_text), ?) > 0').join(' AND ');
    return this.db.prepare(`
      SELECT * FROM memory_audio_messages WHERE scope_id = ? ${conditions ? `AND (${conditions})` : ''}
      ORDER BY timestamp DESC LIMIT ?
    `).all(scopeId, ...terms, limit).map(row => this.mapAudioMessage(row));
  }

  createRunWithBatches(input: {
    readonly datasetId: string;
    readonly mode: MemoryRunMode;
    readonly providerId?: string | null;
    readonly model: string;
    readonly embeddingModel?: string | null;
    readonly promptVersion: string;
    readonly windowStrategy: MemoryWindowStrategy;
    readonly windowSize: number;
    readonly silenceGapMs: number;
    readonly batches: readonly MemoryBatchSlice[];
  }): MemoryRunDetailResponse {
    if (input.batches.length === 0) {
      throw new Error('Cannot create run with 0 batches');
    }
    const runId = `run-${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();

    this.runInTransaction(() => {
      this.db.prepare(`
        INSERT INTO memory_runs (
          run_id, dataset_id, status, mode, provider_id, model, embedding_model,
          prompt_version, window_strategy, window_size, silence_gap_ms,
          total_batches, completed_batches, error_message, created_at, updated_at
        ) VALUES (?, ?, 'created', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)
      `).run(
        runId,
        input.datasetId,
        input.mode,
        input.providerId ?? null,
        input.model,
        input.embeddingModel ?? null,
        input.promptVersion,
        input.windowStrategy,
        input.windowSize,
        input.silenceGapMs,
        input.batches.length,
        now,
        now,
      );

      const insertBatch = this.db.prepare(`
        INSERT INTO memory_batches (
          run_id, batch_id, batch_index, start_seq, end_seq, msg_count,
          start_ts, end_ts, status, error_message, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL)
      `);
      for (const b of input.batches) {
        insertBatch.run(
          runId,
          b.batchId,
          b.batchIndex,
          b.startSeq,
          b.endSeq,
          b.msgCount,
          b.startTs,
          b.endTs,
        );
      }
    });

    const detail = this.getRunDetail(runId);
    if (!detail) throw new Error('Run creation failed');
    return detail;
  }

  listRuns(datasetId?: string): MemoryRunSummary[] {
    const sql = `
      SELECT r.*, d.name AS dataset_name
      FROM memory_runs r
      JOIN memory_datasets d ON d.dataset_id = r.dataset_id
      ${datasetId ? 'WHERE r.dataset_id = ?' : ''}
      ORDER BY r.created_at DESC
    `;
    const rows = (datasetId ? this.db.prepare(sql).all(datasetId) : this.db.prepare(sql).all()) as Record<string, unknown>[];
    return rows.map(row => this.mapRunRow(row));
  }

  private mapRunRow(row: Record<string, unknown>): MemoryRunSummary {
    return {
      runId: String(row.run_id),
      datasetId: String(row.dataset_id),
      datasetName: String(row.dataset_name ?? row.dataset_id),
      status: String(row.status) as MemoryRunStatus,
      mode: String(row.mode) as MemoryRunMode,
      providerId: row.provider_id === null ? null : String(row.provider_id),
      model: String(row.model),
      embeddingModel: row.embedding_model === null ? null : String(row.embedding_model),
      promptVersion: String(row.prompt_version),
      windowStrategy: String(row.window_strategy) as MemoryWindowStrategy,
      windowSize: Number(row.window_size),
      silenceGapMs: Number(row.silence_gap_ms),
      totalBatches: Number(row.total_batches),
      completedBatches: Number(row.completed_batches),
      errorMessage: row.error_message === null ? null : String(row.error_message),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapBatchRow(row: Record<string, unknown>): MemoryBatchSummary {
    return {
      runId: String(row.run_id),
      batchId: String(row.batch_id),
      batchIndex: Number(row.batch_index),
      startSeq: Number(row.start_seq),
      endSeq: Number(row.end_seq),
      msgCount: Number(row.msg_count),
      startTs: Number(row.start_ts),
      endTs: Number(row.end_ts),
      status: String(row.status) as MemoryBatchStatus,
      errorMessage: row.error_message === null ? null : String(row.error_message),
      startedAt: row.started_at === null ? null : String(row.started_at),
      finishedAt: row.finished_at === null ? null : String(row.finished_at),
    };
  }

  getRunDetail(runId: string): MemoryRunDetailResponse | undefined {
    const row = this.db.prepare(`
      SELECT r.*, d.name AS dataset_name
      FROM memory_runs r
      JOIN memory_datasets d ON d.dataset_id = r.dataset_id
      WHERE r.run_id = ?
    `).get(runId) as Record<string, unknown> | undefined;
    if (!row) return undefined;

    const batchRows = this.db.prepare(`
      SELECT * FROM memory_batches WHERE run_id = ? ORDER BY batch_index ASC
    `).all(runId) as Record<string, unknown>[];

    const countScalar = (table: string): number => {
      const res = this.db.prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE run_id = ?`).get(runId) as { cnt: number };
      return Number(res.cnt);
    };

    const stats: MemoryRunStats = {
      episodeCount: countScalar('memory_episodes'),
      discardedCount: countScalar('memory_discarded'),
      entityCount: countScalar('memory_entities'),
      relationCount: countScalar('memory_relations'),
      profileDiffCount: countScalar('memory_profile_diffs'),
      slangDiffCount: countScalar('memory_slang_diffs'),
      traceCount: countScalar('memory_traces'),
      vectorBackend: this.vectorIndex.backend,
    };

    return {
      run: this.mapRunRow(row),
      batches: batchRows.map(b => this.mapBatchRow(b)),
      stats,
    };
  }

  getNextPendingBatch(runId: string): MemoryBatchSummary | undefined {
    const row = this.db.prepare(`
      SELECT * FROM memory_batches
      WHERE run_id = ? AND status IN ('pending', 'failed')
      ORDER BY batch_index ASC
      LIMIT 1
    `).get(runId) as Record<string, unknown> | undefined;
    return row ? this.mapBatchRow(row) : undefined;
  }

  getBatch(runId: string, batchId: string): MemoryBatchSummary | undefined {
    const row = this.db.prepare(`
      SELECT * FROM memory_batches WHERE run_id = ? AND batch_id = ?
    `).get(runId, batchId) as Record<string, unknown> | undefined;
    return row ? this.mapBatchRow(row) : undefined;
  }

  getBatchMessages(runId: string, batchId: string): Array<MemoryRawMessage & { readonly seq: number; readonly batchId: string }> {
    const run = this.getRunDetail(runId)?.run;
    const batch = this.getBatch(runId, batchId);
    if (!run || !batch) return [];
    const rows = this.db.prepare(`
      SELECT seq, msg_id, timestamp, sender_id, sender_name, content, reply_to
      FROM memory_raw_messages
      WHERE dataset_id = ? AND seq >= ? AND seq <= ?
      ORDER BY seq ASC
    `).all(run.datasetId, batch.startSeq, batch.endSeq) as Record<string, unknown>[];

    return rows.map(r => ({
      seq: Number(r.seq),
      msg_id: String(r.msg_id),
      timestamp: Number(r.timestamp),
      sender_id: String(r.sender_id),
      sender_name: String(r.sender_name),
      content: String(r.content),
      reply_to: r.reply_to === null ? null : String(r.reply_to),
      batchId,
    }));
  }

  updateRunStatus(runId: string, status: MemoryRunStatus, errorMessage?: string | null): void {
    const now = new Date().toISOString();
    const completed = this.db.prepare(
      `SELECT COUNT(*) AS cnt FROM memory_batches WHERE run_id = ? AND status = 'completed'`,
    ).get(runId) as { cnt: number };

    this.db.prepare(`
      UPDATE memory_runs
      SET status = ?, completed_batches = ?, error_message = ?, updated_at = ?
      WHERE run_id = ?
    `).run(status, Number(completed.cnt), errorMessage ?? null, now, runId);
  }

  updateBatchStatus(runId: string, batchId: string, status: MemoryBatchStatus, errorMessage?: string | null): void {
    const now = new Date().toISOString();
    if (status === 'running') {
      this.db.prepare(`
        UPDATE memory_batches SET status = 'running', error_message = NULL, started_at = ?, finished_at = NULL
        WHERE run_id = ? AND batch_id = ?
      `).run(now, runId, batchId);
    } else {
      this.db.prepare(`
        UPDATE memory_batches SET status = ?, error_message = ?, finished_at = ?
        WHERE run_id = ? AND batch_id = ?
      `).run(status, errorMessage ?? null, now, runId, batchId);
    }
    const completed = this.db.prepare(
      `SELECT COUNT(*) AS cnt FROM memory_batches WHERE run_id = ? AND status = 'completed'`,
    ).get(runId) as { cnt: number };
    this.db.prepare('UPDATE memory_runs SET completed_batches = ?, updated_at = ? WHERE run_id = ?')
      .run(Number(completed.cnt), now, runId);
  }

  private deleteBatchEpisodeVectorsInTx(runId: string, batchId: string): void {
    const rows = this.db.prepare('SELECT id FROM memory_episodes WHERE run_id = ? AND batch_id = ?')
      .all(runId, batchId) as Array<{ id: string }>;
    for (const row of rows) {
      this.vectorIndex.deleteItem(runId, 'episode', String(row.id));
    }
  }

  private clearBatchArtifactsInTx(runId: string, batchId: string): void {
    this.deleteBatchEpisodeVectorsInTx(runId, batchId);
    this.db.prepare('DELETE FROM memory_episodes WHERE run_id = ? AND batch_id = ?').run(runId, batchId);
    this.db.prepare('DELETE FROM memory_discarded WHERE run_id = ? AND batch_id = ?').run(runId, batchId);
    this.db.prepare('DELETE FROM memory_traces WHERE run_id = ? AND batch_id = ?').run(runId, batchId);
    this.db.prepare('DELETE FROM memory_profile_diffs WHERE run_id = ? AND batch_id = ?').run(runId, batchId);
    this.db.prepare('DELETE FROM memory_slang_diffs WHERE run_id = ? AND batch_id = ?').run(runId, batchId);
    this.db.prepare('DELETE FROM memory_batch_checkpoints WHERE run_id = ? AND batch_id = ?').run(runId, batchId);
  }

  private resetRunningBatchesInTx(runId: string): number {
    const runningBatches = this.db.prepare(`
      SELECT batch_id FROM memory_batches WHERE run_id = ? AND status = 'running'
    `).all(runId) as Array<{ batch_id: string }>;

    if (runningBatches.length === 0) return 0;

    const resetStmt = this.db.prepare(`
      UPDATE memory_batches
      SET status = 'pending', error_message = NULL, started_at = NULL, finished_at = NULL
      WHERE run_id = ? AND batch_id = ?
    `);
    const hasEpisodesCheckpointStmt = this.db.prepare(`
      SELECT 1 FROM memory_batch_checkpoints WHERE run_id = ? AND batch_id = ? AND stage = 'episodes'
    `);
    for (const row of runningBatches) {
      const batchId = String(row.batch_id);
      if (hasEpisodesCheckpointStmt.get(runId, batchId)) {
        // Preserve already-completed stage checkpoints and committed episodes for fast resume.
        this.db.prepare('DELETE FROM memory_profile_diffs WHERE run_id = ? AND batch_id = ?').run(runId, batchId);
        this.db.prepare('DELETE FROM memory_slang_diffs WHERE run_id = ? AND batch_id = ?').run(runId, batchId);
      } else {
        this.clearBatchArtifactsInTx(runId, batchId);
      }
      resetStmt.run(runId, batchId);
    }

    const now = new Date().toISOString();
    const completed = this.db.prepare(
      `SELECT COUNT(*) AS cnt FROM memory_batches WHERE run_id = ? AND status = 'completed'`,
    ).get(runId) as { cnt: number };
    this.db.prepare('UPDATE memory_runs SET completed_batches = ?, updated_at = ? WHERE run_id = ?')
      .run(Number(completed.cnt), now, runId);

    return runningBatches.length;
  }

  resetRunningBatches(runId: string): number {
    return this.runInTransaction(() => this.resetRunningBatchesInTx(runId));
  }

  recoverInterruptedRuns(): string[] {
    return this.runInTransaction(() => {
      const rows = this.db.prepare(`
        SELECT DISTINCT run_id FROM memory_runs
        WHERE status = 'running'
           OR EXISTS (
             SELECT 1 FROM memory_batches b
             WHERE b.run_id = memory_runs.run_id AND b.status = 'running'
           )
      `).all() as Array<{ run_id: string }>;

      if (rows.length === 0) return [];

      const now = new Date().toISOString();
      const recovered: string[] = [];
      const updateRun = this.db.prepare(`
        UPDATE memory_runs
        SET status = 'created', error_message = NULL, updated_at = ?
        WHERE run_id = ?
      `);

      for (const row of rows) {
        const runId = String(row.run_id);
        this.resetRunningBatchesInTx(runId);
        updateRun.run(now, runId);
        recovered.push(runId);
      }

      return recovered;
    });
  }

  clearBatchArtifacts(runId: string, batchId: string): void {
    this.runInTransaction(() => {
      this.clearBatchArtifactsInTx(runId, batchId);
    });
  }

  saveEpisodesStage(
    runId: string,
    batchId: string,
    episodes: readonly Omit<MemoryEpisodeRecord, 'createdAt'>[],
    discarded: readonly Omit<MemoryDiscardedRecord, 'createdAt'>[],
  ): { readonly episodes: MemoryEpisodeRecord[]; readonly discarded: MemoryDiscardedRecord[] } {
    const now = new Date().toISOString();
    const savedEpisodes: MemoryEpisodeRecord[] = [];
    const savedDiscarded: MemoryDiscardedRecord[] = [];

    this.runInTransaction(() => {
      this.deleteBatchEpisodeVectorsInTx(runId, batchId);
      this.db.prepare('DELETE FROM memory_episodes WHERE run_id = ? AND batch_id = ?').run(runId, batchId);
      this.db.prepare('DELETE FROM memory_discarded WHERE run_id = ? AND batch_id = ?').run(runId, batchId);

      const insEp = this.db.prepare(`
        INSERT INTO memory_episodes (
          id, run_id, batch_id, title, summary, participants_json,
          start_ts, end_ts, importance, evidence_ids_json, reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const ep of episodes) {
        insEp.run(
          ep.id,
          runId,
          batchId,
          ep.title,
          ep.summary,
          JSON.stringify(ep.participants),
          ep.startTs,
          ep.endTs,
          ep.importance,
          JSON.stringify(ep.evidenceIds),
          ep.reason,
          now,
        );
        savedEpisodes.push({ ...ep, createdAt: now });
      }

      const insDis = this.db.prepare(`
        INSERT INTO memory_discarded (
          id, run_id, batch_id, msg_id, category, evidence_ids_json, reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const d of discarded) {
        insDis.run(
          d.id,
          runId,
          batchId,
          d.msgId,
          d.category,
          JSON.stringify(d.evidenceIds),
          d.reason,
          now,
        );
        savedDiscarded.push({ ...d, createdAt: now });
      }
    });

    return { episodes: savedEpisodes, discarded: savedDiscarded };
  }

  saveGraphStage(
    runId: string,
    entities: readonly MemoryEntityRecord[],
    relations: readonly MemoryRelationRecord[],
  ): void {
    this.runInTransaction(() => this.writeGraphStage(runId, entities, relations));
  }

  private writeGraphStage(
    runId: string,
    entities: readonly MemoryEntityRecord[],
    relations: readonly MemoryRelationRecord[],
  ): void {
    const upsertEnt = this.db.prepare(`
      INSERT INTO memory_entities (
        run_id, entity_id, canonical_name, entity_type, external_id, aliases_json, description,
        first_batch_id, last_batch_id, mention_count, evidence_ids_json, reason, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, entity_id) DO UPDATE SET
        canonical_name = excluded.canonical_name,
        entity_type = excluded.entity_type,
        external_id = excluded.external_id,
        aliases_json = excluded.aliases_json,
        description = excluded.description,
        first_batch_id = excluded.first_batch_id,
        last_batch_id = excluded.last_batch_id,
        mention_count = excluded.mention_count,
        evidence_ids_json = excluded.evidence_ids_json,
        reason = excluded.reason,
        updated_at = excluded.updated_at
    `);
    const nextEntityIds = new Set<string>();
    for (const e of entities) {
      nextEntityIds.add(e.entityId);
      upsertEnt.run(
        runId,
        e.entityId,
        e.canonicalName,
        e.entityType,
        e.externalId ?? null,
        JSON.stringify(e.aliases),
        e.description,
        e.firstBatchId,
        e.lastBatchId,
        e.mentionCount,
        JSON.stringify(e.evidenceIds),
        e.reason,
        e.updatedAt,
      );
    }
    const existingEntityIds = (this.db.prepare('SELECT entity_id FROM memory_entities WHERE run_id = ?').all(runId) as Array<{ entity_id: string }>)
      .map(r => String(r.entity_id));
    const delEnt = this.db.prepare('DELETE FROM memory_entities WHERE run_id = ? AND entity_id = ?');
    for (const id of existingEntityIds) {
      if (!nextEntityIds.has(id)) delEnt.run(runId, id);
    }

    const upsertRel = this.db.prepare(`
      INSERT INTO memory_relations (
        run_id, relation_id, source_entity_id, predicate, target_entity_id,
        confidence, weight, first_batch_id, last_batch_id, evidence_ids_json, reason, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, relation_id) DO UPDATE SET
        source_entity_id = excluded.source_entity_id,
        predicate = excluded.predicate,
        target_entity_id = excluded.target_entity_id,
        confidence = excluded.confidence,
        weight = excluded.weight,
        first_batch_id = excluded.first_batch_id,
        last_batch_id = excluded.last_batch_id,
        evidence_ids_json = excluded.evidence_ids_json,
        reason = excluded.reason,
        updated_at = excluded.updated_at
    `);
    const nextRelationIds = new Set<string>();
    for (const r of relations) {
      nextRelationIds.add(r.relationId);
      upsertRel.run(
        runId,
        r.relationId,
        r.sourceEntityId,
        r.predicate,
        r.targetEntityId,
        r.confidence,
        r.weight,
        r.firstBatchId,
        r.lastBatchId,
        JSON.stringify(r.evidenceIds),
        r.reason,
        r.updatedAt,
      );
    }
    const existingRelIds = (this.db.prepare('SELECT relation_id FROM memory_relations WHERE run_id = ?').all(runId) as Array<{ relation_id: string }>)
      .map(r => String(r.relation_id));
    const delRel = this.db.prepare('DELETE FROM memory_relations WHERE run_id = ? AND relation_id = ?');
    for (const id of existingRelIds) {
      if (!nextRelationIds.has(id)) delRel.run(runId, id);
    }
  }

  saveSocialStage(
    runId: string,
    batchId: string,
    profileDiffs: readonly MemoryProfileDiffRecord[],
    profileSnapshots: readonly MemoryProfileSnapshotRecord[],
    slangDiffs: readonly MemorySlangDiffRecord[],
    slangEntries: readonly MemorySlangEntryRecord[],
  ): void {
    this.runInTransaction(() => {
      this.db.prepare('DELETE FROM memory_profile_diffs WHERE run_id = ? AND batch_id = ?').run(runId, batchId);
      this.db.prepare('DELETE FROM memory_slang_diffs WHERE run_id = ? AND batch_id = ?').run(runId, batchId);

      const insPDiff = this.db.prepare(`
        INSERT INTO memory_profile_diffs (
          id, run_id, batch_id, person_id, person_name, field, op,
          old_value, new_value, evidence_ids_json, reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const d of profileDiffs) {
        insPDiff.run(
          d.id,
          runId,
          batchId,
          d.personId,
          d.personName,
          d.field,
          d.op,
          d.oldValue,
          d.newValue,
          JSON.stringify(d.evidenceIds),
          d.reason,
          d.createdAt,
        );
      }

      const upsertPSnap = this.db.prepare(`
        INSERT INTO memory_profile_snapshots (
          run_id, person_id, person_name, field, value, last_batch_id, evidence_ids_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id, person_id, field) DO UPDATE SET
          person_name = excluded.person_name,
          value = excluded.value,
          last_batch_id = excluded.last_batch_id,
          evidence_ids_json = excluded.evidence_ids_json,
          updated_at = excluded.updated_at
      `);
      const nextSnapKeys = new Set<string>();
      for (const s of profileSnapshots) {
        nextSnapKeys.add(`${s.personId}\0${s.field}`);
        upsertPSnap.run(
          runId,
          s.personId,
          s.personName,
          s.field,
          s.value,
          s.lastBatchId,
          JSON.stringify(s.evidenceIds),
          s.updatedAt,
        );
      }
      const existingSnaps = this.db.prepare('SELECT person_id, field FROM memory_profile_snapshots WHERE run_id = ?')
        .all(runId) as Array<{ person_id: string; field: string }>;
      const delSnap = this.db.prepare('DELETE FROM memory_profile_snapshots WHERE run_id = ? AND person_id = ? AND field = ?');
      for (const row of existingSnaps) {
        if (!nextSnapKeys.has(`${row.person_id}\0${row.field}`)) {
          delSnap.run(runId, row.person_id, row.field);
        }
      }

      const insSDiff = this.db.prepare(`
        INSERT INTO memory_slang_diffs (
          id, run_id, batch_id, term, op, old_meaning, new_meaning,
          examples_json, evidence_ids_json, reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const d of slangDiffs) {
        insSDiff.run(
          d.id,
          runId,
          batchId,
          d.term,
          d.op,
          d.oldMeaning,
          d.newMeaning,
          JSON.stringify(d.examples),
          JSON.stringify(d.evidenceIds),
          d.reason,
          d.createdAt,
        );
      }

      const upsertSEntry = this.db.prepare(`
        INSERT INTO memory_slang_entries (
          run_id, term, meaning, examples_json, first_batch_id, last_batch_id, evidence_ids_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id, term) DO UPDATE SET
          meaning = excluded.meaning,
          examples_json = excluded.examples_json,
          first_batch_id = excluded.first_batch_id,
          last_batch_id = excluded.last_batch_id,
          evidence_ids_json = excluded.evidence_ids_json,
          updated_at = excluded.updated_at
      `);
      const nextTerms = new Set<string>();
      for (const e of slangEntries) {
        nextTerms.add(e.term);
        upsertSEntry.run(
          runId,
          e.term,
          e.meaning,
          JSON.stringify(e.examples),
          e.firstBatchId,
          e.lastBatchId,
          JSON.stringify(e.evidenceIds),
          e.updatedAt,
        );
      }
      const existingTerms = (this.db.prepare('SELECT term FROM memory_slang_entries WHERE run_id = ?').all(runId) as Array<{ term: string }>)
        .map(r => String(r.term));
      const delTerm = this.db.prepare('DELETE FROM memory_slang_entries WHERE run_id = ? AND term = ?');
      for (const term of existingTerms) {
        if (!nextTerms.has(term)) delTerm.run(runId, term);
      }
    });
  }

  saveTrace(input: TraceInput): MemoryTraceDetail {
    const traceId = `tr-${randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();
    const cachedPromptTokens = input.cachedPromptTokens ?? null;
    if (input.parseStatus === 'failed' && input.totalTokens === null) {
      // Avoid flooding trace history on repeated zero-token failures (e.g. HTTP 402) for the same model.
      this.db.prepare(`
        DELETE FROM memory_traces
        WHERE run_id = ? AND batch_id = ? AND stage = ? AND model = ?
          AND parse_status = 'failed' AND total_tokens IS NULL
      `).run(input.runId, input.batchId, input.stage, input.model);
    }
    this.db.prepare(`
      INSERT INTO memory_traces (
        trace_id, run_id, batch_id, stage, provider_mode, model, prompt_version,
        system_prompt, user_prompt, raw_response, parse_status, retry_count, retries_json,
        duration_ms, prompt_tokens, cached_prompt_tokens, completion_tokens, total_tokens, error_message, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      traceId,
      input.runId,
      input.batchId,
      input.stage,
      input.providerMode,
      input.model,
      input.promptVersion,
      input.systemPrompt,
      input.userPrompt,
      input.rawResponse,
      input.parseStatus,
      input.retryCount,
      JSON.stringify(input.retries),
      input.durationMs,
      input.promptTokens,
      cachedPromptTokens,
      input.completionTokens,
      input.totalTokens,
      input.errorMessage ?? null,
      now,
    );

    return {
      traceId,
      runId: input.runId,
      batchId: input.batchId,
      stage: input.stage,
      providerMode: input.providerMode,
      model: input.model,
      promptVersion: input.promptVersion,
      systemPrompt: input.systemPrompt,
      userPrompt: input.userPrompt,
      rawResponse: input.rawResponse,
      parseStatus: input.parseStatus,
      retryCount: input.retryCount,
      retries: input.retries,
      durationMs: input.durationMs,
      promptTokens: input.promptTokens,
      cachedPromptTokens,
      completionTokens: input.completionTokens,
      totalTokens: input.totalTokens,
      errorMessage: input.errorMessage ?? null,
      createdAt: now,
    };
  }

  queryEpisodesOnly(runId: string, batchId?: string): MemoryEpisodeRecord[] {
    const epSql = `
      SELECT * FROM memory_episodes
      WHERE run_id = ? ${batchId ? 'AND batch_id = ?' : ''}
      ORDER BY batch_id ASC, importance DESC, start_ts ASC
    `;
    const epRows = (batchId ? this.db.prepare(epSql).all(runId, batchId) : this.db.prepare(epSql).all(runId)) as Record<string, unknown>[];
    return epRows.map(r => this.mapEpisodeRow(r));
  }

  queryEpisodesAndDiscarded(
    runId: string,
    batchId?: string,
    options?: { readonly limit?: number; readonly offset?: number },
  ): {
    readonly episodes: MemoryEpisodeRecord[];
    readonly discarded: MemoryDiscardedRecord[];
    readonly totalEpisodes: number;
    readonly totalDiscarded: number;
    readonly hasMore: boolean;
  } {
    const epCountRow = (batchId
      ? this.db.prepare('SELECT COUNT(*) AS cnt FROM memory_episodes WHERE run_id = ? AND batch_id = ?').get(runId, batchId)
      : this.db.prepare('SELECT COUNT(*) AS cnt FROM memory_episodes WHERE run_id = ?').get(runId)) as { cnt: number };
    const disCountRow = (batchId
      ? this.db.prepare('SELECT COUNT(*) AS cnt FROM memory_discarded WHERE run_id = ? AND batch_id = ?').get(runId, batchId)
      : this.db.prepare('SELECT COUNT(*) AS cnt FROM memory_discarded WHERE run_id = ?').get(runId)) as { cnt: number };
    const totalEpisodes = Number(epCountRow.cnt);
    const totalDiscarded = Number(disCountRow.cnt);

    const hasPaging = options?.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0;
    const limit = hasPaging ? Math.max(1, Math.min(500, Math.floor(options!.limit!))) : undefined;
    const offset = hasPaging ? Math.max(0, Math.floor(options?.offset ?? 0)) : 0;

    const epSql = `
      SELECT * FROM memory_episodes
      WHERE run_id = ? ${batchId ? 'AND batch_id = ?' : ''}
      ORDER BY batch_id DESC, importance DESC, start_ts DESC
      ${limit !== undefined ? 'LIMIT ? OFFSET ?' : ''}
    `;
    const disSql = `
      SELECT * FROM memory_discarded
      WHERE run_id = ? ${batchId ? 'AND batch_id = ?' : ''}
      ORDER BY batch_id DESC, msg_id DESC
      ${limit !== undefined ? 'LIMIT ? OFFSET ?' : ''}
    `;
    const epParams = [
      runId,
      ...(batchId ? [batchId] : []),
      ...(limit !== undefined ? [limit, offset] : []),
    ];
    const disParams = [
      runId,
      ...(batchId ? [batchId] : []),
      ...(limit !== undefined ? [limit, offset] : []),
    ];
    const epRows = this.db.prepare(epSql).all(...epParams) as Record<string, unknown>[];
    const disRows = this.db.prepare(disSql).all(...disParams) as Record<string, unknown>[];

    return {
      episodes: epRows.map(r => this.mapEpisodeRow(r)),
      discarded: disRows.map(r => ({
        id: String(r.id),
        runId: String(r.run_id),
        batchId: String(r.batch_id),
        msgId: String(r.msg_id),
        category: String(r.category),
        evidenceIds: parseJsonArray(r.evidence_ids_json),
        reason: String(r.reason),
        createdAt: String(r.created_at),
      })),
      totalEpisodes,
      totalDiscarded,
      hasMore: limit !== undefined && (offset + epRows.length < totalEpisodes || offset + disRows.length < totalDiscarded),
    };
  }

  private mapEpisodeRow(r: Record<string, unknown>): MemoryEpisodeRecord {
    return {
      id: String(r.id),
      runId: String(r.run_id),
      batchId: String(r.batch_id),
      title: String(r.title),
      summary: String(r.summary),
      participants: parseJsonArray(r.participants_json),
      startTs: Number(r.start_ts),
      endTs: Number(r.end_ts),
      importance: Number(r.importance),
      evidenceIds: parseJsonArray(r.evidence_ids_json),
      reason: String(r.reason),
      createdAt: String(r.created_at),
    };
  }

  getEpisodesByIds(runId: string, ids: readonly string[]): MemoryEpisodeRecord[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db.prepare(`
      SELECT * FROM memory_episodes WHERE run_id = ? AND id IN (${placeholders})
    `).all(runId, ...ids) as Record<string, unknown>[];
    return rows.map(r => this.mapEpisodeRow(r));
  }

  queryGraph(
    runId: string,
    filters?: {
      readonly q?: string;
      readonly entityType?: MemoryEntityType;
      readonly minConfidence?: number;
      readonly upToBatchId?: string;
      readonly limit?: number;
    },
  ): {
    readonly entities: MemoryEntityRecord[];
    readonly relations: MemoryRelationRecord[];
    readonly totalEntities: number;
    readonly totalRelations: number;
    readonly truncated: boolean;
  } {
    const entityRows = this.db.prepare(`
      SELECT * FROM memory_entities WHERE run_id = ? ORDER BY mention_count DESC, canonical_name ASC
    `).all(runId) as Record<string, unknown>[];
    const relationRows = this.db.prepare(`
      SELECT * FROM memory_relations WHERE run_id = ? ORDER BY confidence DESC, weight DESC
    `).all(runId) as Record<string, unknown>[];

    let entities: MemoryEntityRecord[] = entityRows.map(mapEntityRow);

    if (filters?.upToBatchId) {
      entities = entities.filter(e => e.firstBatchId <= filters.upToBatchId!);
    }
    if (filters?.entityType) {
      entities = entities.filter(e => e.entityType === filters.entityType);
    }
    if (filters?.q?.trim()) {
      const needle = filters.q.trim().toLowerCase();
      entities = entities.filter(e =>
        e.canonicalName.toLowerCase().includes(needle)
        || e.description.toLowerCase().includes(needle)
        || e.aliases.some(a => a.toLowerCase().includes(needle)),
      );
    }

    const totalEntities = entities.length;
    const minConfidence = filters?.minConfidence ?? 0;

    let allFilteredRelations: MemoryRelationRecord[] = relationRows
      .map(mapRelationRow)
      .filter(rel => rel.confidence >= minConfidence);

    if (filters?.upToBatchId) {
      allFilteredRelations = allFilteredRelations.filter(rel => rel.firstBatchId <= filters.upToBatchId!);
    }

    const fullAllowedIds = new Set(entities.map(e => e.entityId));
    const fullRelations = allFilteredRelations.filter(
      rel => fullAllowedIds.has(rel.sourceEntityId) && fullAllowedIds.has(rel.targetEntityId),
    );
    const totalRelations = fullRelations.length;

    let truncated = false;
    const limit = filters?.limit !== undefined && Number.isFinite(filters.limit) && filters.limit > 0
      ? Math.max(10, Math.min(2000, Math.floor(filters.limit)))
      : undefined;

    if (limit !== undefined && entities.length > limit) {
      const degree = new Map<string, number>();
      for (const rel of fullRelations) {
        degree.set(rel.sourceEntityId, (degree.get(rel.sourceEntityId) ?? 0) + 1);
        degree.set(rel.targetEntityId, (degree.get(rel.targetEntityId) ?? 0) + 1);
      }
      entities = [...entities]
        .sort((a, b) => (b.mentionCount * 2 + (degree.get(b.entityId) ?? 0)) - (a.mentionCount * 2 + (degree.get(a.entityId) ?? 0))
          || b.mentionCount - a.mentionCount
          || a.canonicalName.localeCompare(b.canonicalName))
        .slice(0, limit);
      truncated = true;
    }

    const allowedIds = truncated ? new Set(entities.map(e => e.entityId)) : fullAllowedIds;
    const relations = truncated
      ? fullRelations.filter(rel => allowedIds.has(rel.sourceEntityId) && allowedIds.has(rel.targetEntityId))
      : fullRelations;

    return { entities, relations, totalEntities, totalRelations, truncated };
  }

  getSocialCounts(runId: string): { readonly profileCount: number; readonly slangCount: number } {
    const p = this.db.prepare('SELECT COUNT(*) AS cnt FROM memory_profile_snapshots WHERE run_id = ?').get(runId) as { cnt: number };
    const s = this.db.prepare('SELECT COUNT(*) AS cnt FROM memory_slang_entries WHERE run_id = ?').get(runId) as { cnt: number };
    return { profileCount: Number(p.cnt), slangCount: Number(s.cnt) };
  }

  getTopHints(runId: string, entityLimit = 8, slangLimit = 6): {
    readonly entities: string[];
    readonly slang: string[];
  } {
    const eRows = this.db.prepare(
      'SELECT canonical_name FROM memory_entities WHERE run_id = ? ORDER BY mention_count DESC, canonical_name ASC LIMIT ?',
    ).all(runId, Math.max(1, Math.min(30, entityLimit))) as Array<{ canonical_name: string }>;
    const sRows = this.db.prepare(
      'SELECT term FROM memory_slang_entries WHERE run_id = ? ORDER BY last_batch_id DESC, term ASC LIMIT ?',
    ).all(runId, Math.max(1, Math.min(30, slangLimit))) as Array<{ term: string }>;
    return {
      entities: eRows.map(r => String(r.canonical_name)),
      slang: sRows.map(r => String(r.term)),
    };
  }

  queryActiveSocial(runId: string): {
    readonly profileSnapshots: MemoryProfileSnapshotRecord[];
    readonly slangEntries: MemorySlangEntryRecord[];
  } {
    const psRows = this.db.prepare('SELECT * FROM memory_profile_snapshots WHERE run_id = ? ORDER BY person_name ASC, field ASC').all(runId) as Record<string, unknown>[];
    const seRows = this.db.prepare('SELECT * FROM memory_slang_entries WHERE run_id = ? ORDER BY last_batch_id DESC, term ASC').all(runId) as Record<string, unknown>[];
    return {
      profileSnapshots: psRows.map(mapProfileSnapshot),
      slangEntries: seRows.map(r => ({
        runId: String(r.run_id),
        term: String(r.term),
        meaning: String(r.meaning),
        examples: parseJsonArray(r.examples_json),
        firstBatchId: String(r.first_batch_id),
        lastBatchId: String(r.last_batch_id),
        evidenceIds: parseJsonArray(r.evidence_ids_json),
        updatedAt: String(r.updated_at),
      })),
    };
  }

  getEntitiesByIds(runId: string, ids: readonly string[]): MemoryEntityRecord[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db.prepare(`
      SELECT * FROM memory_entities WHERE run_id = ? AND entity_id IN (${placeholders})
    `).all(runId, ...ids) as Record<string, unknown>[];

    return rows.map(mapEntityRow);
  }

  querySocial(runId: string, batchId?: string): {
    readonly profileDiffs: MemoryProfileDiffRecord[];
    readonly profileSnapshots: MemoryProfileSnapshotRecord[];
    readonly slangDiffs: MemorySlangDiffRecord[];
    readonly slangEntries: MemorySlangEntryRecord[];
  } {
    const pdSql = `
      SELECT * FROM memory_profile_diffs WHERE run_id = ? ${batchId ? 'AND batch_id = ?' : ''}
      ORDER BY batch_id ASC, created_at ASC
    `;
    const sdSql = `
      SELECT * FROM memory_slang_diffs WHERE run_id = ? ${batchId ? 'AND batch_id = ?' : ''}
      ORDER BY batch_id ASC, created_at ASC
    `;
    const pdRows = (batchId ? this.db.prepare(pdSql).all(runId, batchId) : this.db.prepare(pdSql).all(runId)) as Record<string, unknown>[];
    const sdRows = (batchId ? this.db.prepare(sdSql).all(runId, batchId) : this.db.prepare(sdSql).all(runId)) as Record<string, unknown>[];
    const psRows = this.db.prepare('SELECT * FROM memory_profile_snapshots WHERE run_id = ? ORDER BY person_name ASC, field ASC').all(runId) as Record<string, unknown>[];
    const seRows = this.db.prepare('SELECT * FROM memory_slang_entries WHERE run_id = ? ORDER BY last_batch_id DESC, term ASC').all(runId) as Record<string, unknown>[];

    return {
      profileDiffs: pdRows.map(mapProfileDiff),
      profileSnapshots: psRows.map(mapProfileSnapshot),
      slangDiffs: sdRows.map(r => ({
        id: String(r.id),
        runId: String(r.run_id),
        batchId: String(r.batch_id),
        term: String(r.term),
        op: String(r.op) as MemorySlangDiffRecord['op'],
        oldMeaning: r.old_meaning === null ? null : String(r.old_meaning),
        newMeaning: r.new_meaning === null ? null : String(r.new_meaning),
        examples: parseJsonArray(r.examples_json),
        evidenceIds: parseJsonArray(r.evidence_ids_json),
        reason: String(r.reason),
        createdAt: String(r.created_at),
      })),
      slangEntries: seRows.map(r => ({
        runId: String(r.run_id),
        term: String(r.term),
        meaning: String(r.meaning),
        examples: parseJsonArray(r.examples_json),
        firstBatchId: String(r.first_batch_id),
        lastBatchId: String(r.last_batch_id),
        evidenceIds: parseJsonArray(r.evidence_ids_json),
        updatedAt: String(r.updated_at),
      })),
    };
  }

  countTraces(runId: string, batchId?: string): number {
    const row = (batchId
      ? this.db.prepare('SELECT COUNT(*) AS cnt FROM memory_traces WHERE run_id = ? AND batch_id = ?').get(runId, batchId)
      : this.db.prepare('SELECT COUNT(*) AS cnt FROM memory_traces WHERE run_id = ?').get(runId)) as { cnt: number };
    return Number(row.cnt);
  }

  listTraces(
    runId: string,
    batchId?: string,
    options?: { readonly limit?: number; readonly offset?: number },
  ): MemoryTraceSummary[] {
    const hasPaging = options?.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0;
    const limit = hasPaging ? Math.max(1, Math.min(500, Math.floor(options!.limit!))) : undefined;
    const offset = hasPaging ? Math.max(0, Math.floor(options?.offset ?? 0)) : 0;
    const sql = `
      SELECT trace_id, run_id, batch_id, stage, provider_mode, model, prompt_version,
             parse_status, retry_count, duration_ms, prompt_tokens, cached_prompt_tokens,
             completion_tokens, total_tokens, error_message, created_at
      FROM memory_traces
      WHERE run_id = ? ${batchId ? 'AND batch_id = ?' : ''}
      ORDER BY created_at DESC
      ${limit !== undefined ? 'LIMIT ? OFFSET ?' : ''}
    `;
    const params = [
      runId,
      ...(batchId ? [batchId] : []),
      ...(limit !== undefined ? [limit, offset] : []),
    ];
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map(r => ({
      traceId: String(r.trace_id),
      runId: String(r.run_id),
      batchId: String(r.batch_id),
      stage: String(r.stage) as MemoryStageName,
      providerMode: String(r.provider_mode) as MemoryRunMode,
      model: String(r.model),
      promptVersion: String(r.prompt_version),
      parseStatus: String(r.parse_status) as MemoryParseStatus,
      retryCount: Number(r.retry_count),
      durationMs: Number(r.duration_ms),
      promptTokens: r.prompt_tokens === null ? null : Number(r.prompt_tokens),
      cachedPromptTokens: r.cached_prompt_tokens === null || r.cached_prompt_tokens === undefined
        ? null
        : Number(r.cached_prompt_tokens),
      completionTokens: r.completion_tokens === null ? null : Number(r.completion_tokens),
      totalTokens: r.total_tokens === null ? null : Number(r.total_tokens),
      errorMessage: r.error_message === null ? null : String(r.error_message),
      createdAt: String(r.created_at),
    }));
  }

  getTraceDetail(runId: string, traceId: string): MemoryTraceDetail | undefined {
    const r = this.db.prepare(`
      SELECT * FROM memory_traces WHERE run_id = ? AND trace_id = ?
    `).get(runId, traceId) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      traceId: String(r.trace_id),
      runId: String(r.run_id),
      batchId: String(r.batch_id),
      stage: String(r.stage) as MemoryStageName,
      providerMode: String(r.provider_mode) as MemoryRunMode,
      model: String(r.model),
      promptVersion: String(r.prompt_version),
      systemPrompt: String(r.system_prompt),
      userPrompt: String(r.user_prompt),
      rawResponse: String(r.raw_response),
      parseStatus: String(r.parse_status) as MemoryParseStatus,
      retryCount: Number(r.retry_count),
      retries: parseRetries(r.retries_json),
      durationMs: Number(r.duration_ms),
      promptTokens: r.prompt_tokens === null ? null : Number(r.prompt_tokens),
      cachedPromptTokens: r.cached_prompt_tokens === null || r.cached_prompt_tokens === undefined
        ? null
        : Number(r.cached_prompt_tokens),
      completionTokens: r.completion_tokens === null ? null : Number(r.completion_tokens),
      totalTokens: r.total_tokens === null ? null : Number(r.total_tokens),
      errorMessage: r.error_message === null ? null : String(r.error_message),
      createdAt: String(r.created_at),
    };
  }

  getCachedEmbeddings(keys: readonly string[]): Map<string, Float32Array> {
    const out = new Map<string, Float32Array>();
    if (keys.length === 0) return out;
    const unique = [...new Set(keys)];
    const hitKeys: string[] = [];
    for (let offset = 0; offset < unique.length; offset += 400) {
      const chunk = unique.slice(offset, offset + 400);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db.prepare(`
        SELECT cache_key, dims, vector
        FROM memory_embedding_cache
        WHERE cache_key IN (${placeholders})
      `).all(...chunk) as Array<{ cache_key: string; dims: number; vector: Uint8Array }>;

      for (const row of rows) {
        const bytes = row.vector;
        if (!bytes || bytes.byteLength === 0 || bytes.byteLength % 4 !== 0) continue;
        const vec = new Float32Array(bytes.byteLength / 4);
        new Uint8Array(vec.buffer).set(bytes);
        if (vec.length === Number(row.dims)) {
          const key = String(row.cache_key);
          out.set(key, vec);
          hitKeys.push(key);
        }
      }
    }

    if (hitKeys.length > 0) {
      const now = Date.now();
      for (let offset = 0; offset < hitKeys.length; offset += 400) {
        const chunk = hitKeys.slice(offset, offset + 400);
        const placeholders = chunk.map(() => '?').join(',');
        this.db.prepare(
          `UPDATE memory_embedding_cache SET last_used_at = ? WHERE cache_key IN (${placeholders})`,
        ).run(now, ...chunk);
      }
    }

    return out;
  }

  putCachedEmbeddings(
    entries: readonly { readonly key: string; readonly model: string; readonly vector: Float32Array }[],
  ): void {
    if (entries.length === 0) return;
    const now = Date.now();
    this.runInTransaction(() => {
      const upsert = this.db.prepare(`
        INSERT INTO memory_embedding_cache (cache_key, model, dims, vector, last_used_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET
          model = excluded.model,
          dims = excluded.dims,
          vector = excluded.vector,
          last_used_at = excluded.last_used_at
      `);
      for (const entry of entries) {
        const bytes = new Uint8Array(
          entry.vector.buffer,
          entry.vector.byteOffset,
          entry.vector.byteLength,
        );
        upsert.run(entry.key, entry.model, entry.vector.length, bytes, now);
      }

      const countRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM memory_embedding_cache').get() as { cnt: number };
      const total = Number(countRow.cnt);
      if (total > 20_000) {
        const toDelete = total - 16_000;
        this.db.prepare(`
          DELETE FROM memory_embedding_cache
          WHERE cache_key IN (
            SELECT cache_key FROM memory_embedding_cache
            ORDER BY last_used_at ASC
            LIMIT ?
          )
        `).run(toDelete);
      }
    });
  }

  getEmbeddingCacheStats(): { readonly entries: number } {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM memory_embedding_cache').get() as { cnt: number };
    return { entries: Number(row.cnt) };
  }

  saveBatchCheckpoint(input: {
    readonly runId: string;
    readonly batchId: string;
    readonly stage: MemoryStageName;
    readonly promptVersion: string;
    readonly inputHash: string;
    readonly outputJson: string;
  }): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO memory_batch_checkpoints (
        run_id, batch_id, stage, prompt_version, input_hash, output_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, batch_id, stage) DO UPDATE SET
        prompt_version = excluded.prompt_version,
        input_hash = excluded.input_hash,
        output_json = excluded.output_json,
        updated_at = excluded.updated_at
    `).run(
      input.runId,
      input.batchId,
      input.stage,
      input.promptVersion,
      input.inputHash,
      input.outputJson,
      now,
    );
  }

  getBatchCheckpoint(
    runId: string,
    batchId: string,
    stage: MemoryStageName,
  ): { readonly promptVersion: string; readonly inputHash: string; readonly outputJson: string } | undefined {
    const row = this.db.prepare(`
      SELECT prompt_version, input_hash, output_json
      FROM memory_batch_checkpoints
      WHERE run_id = ? AND batch_id = ? AND stage = ?
    `).get(runId, batchId, stage) as
      | { prompt_version: string; input_hash: string; output_json: string }
      | undefined;
    if (!row) return undefined;
    return {
      promptVersion: String(row.prompt_version),
      inputHash: String(row.input_hash),
      outputJson: String(row.output_json),
    };
  }

  clearBatchCheckpoints(runId: string, batchId?: string): void {
    if (batchId) {
      this.db.prepare('DELETE FROM memory_batch_checkpoints WHERE run_id = ? AND batch_id = ?').run(runId, batchId);
    } else {
      this.db.prepare('DELETE FROM memory_batch_checkpoints WHERE run_id = ?').run(runId);
    }
  }
}
