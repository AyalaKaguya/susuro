import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type {
  TokenUsageGranularity,
  TokenUsageModelRow,
  TokenUsageRange,
  TokenUsageResponse,
  TokenUsageSource,
  TokenUsageTimeBucket,
} from '@susuro/contracts';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
export const TOKEN_USAGE_RETENTION_MS = 180 * DAY_MS;

export interface TokenUsageSample {
  readonly eventKey: string;
  readonly ts: number;
  readonly source: TokenUsageSource;
  readonly model: string;
  readonly stage?: string | null;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly durationMs?: number | null;
}

export interface TokenUsageQueryOptions {
  readonly range?: TokenUsageRange;
  readonly granularity?: TokenUsageGranularity | 'auto';
  readonly source?: TokenUsageSource | 'all';
  readonly model?: string | 'all';
  readonly tzOffsetMin?: number;
  readonly asOf?: number;
}

function clampTzOffsetMin(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return new Date().getTimezoneOffset();
  }
  const rounded = Math.trunc(value);
  return Math.max(-840, Math.min(840, rounded));
}

function resolveEffectiveGranularity(
  range: TokenUsageRange,
  requested: TokenUsageGranularity | 'auto' | undefined,
): TokenUsageGranularity {
  if (range === '30d' || range === 'all') {
    // Cap long spans to daily buckets so charts remain readable and bounded.
    return 'day';
  }
  if (requested === 'hour' || requested === 'day') {
    return requested;
  }
  return 'hour';
}

function alignToBucket(ts: number, bucketMs: number, offsetMs: number): number {
  return Math.floor((ts - offsetMs) / bucketMs) * bucketMs + offsetMs;
}

function normalizeTokenInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
}

/** Persists and aggregates multi-source LLM/embedding token usage in SQLite. */
export class TokenUsageStore {
  private readonly db: DatabaseSync;
  private readonly insertStmt: StatementSync;
  private readonly pruneStmt: StatementSync;
  private lastPrune = 0;

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 3000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS token_usage (
          event_key TEXT PRIMARY KEY,
          ts INTEGER NOT NULL,
          source TEXT NOT NULL CHECK(source IN ('acp', 'memory', 'embedding', 'vision')),
          model TEXT NOT NULL,
          stage TEXT,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          cached_input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          reasoning_tokens INTEGER NOT NULL DEFAULT 0,
          total_tokens INTEGER NOT NULL DEFAULT 0,
          duration_ms INTEGER
        );
        CREATE INDEX IF NOT EXISTS token_usage_ts ON token_usage(ts);
        CREATE INDEX IF NOT EXISTS token_usage_model_ts ON token_usage(model, ts);
        CREATE INDEX IF NOT EXISTS token_usage_source_ts ON token_usage(source, ts);
      `);
      const schema = this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'token_usage'").get() as { sql: string };
      if (!schema.sql.includes("'vision'")) {
        this.db.exec(`
          BEGIN IMMEDIATE;
          ALTER TABLE token_usage RENAME TO token_usage_legacy;
          CREATE TABLE token_usage (
            event_key TEXT PRIMARY KEY, ts INTEGER NOT NULL,
            source TEXT NOT NULL CHECK(source IN ('acp', 'memory', 'embedding', 'vision')),
            model TEXT NOT NULL, stage TEXT,
            input_tokens INTEGER NOT NULL DEFAULT 0, cached_input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0,
            total_tokens INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER
          );
          INSERT INTO token_usage SELECT * FROM token_usage_legacy;
          DROP TABLE token_usage_legacy;
          CREATE INDEX token_usage_ts ON token_usage(ts);
          CREATE INDEX token_usage_model_ts ON token_usage(model, ts);
          CREATE INDEX token_usage_source_ts ON token_usage(source, ts);
          COMMIT;
        `);
      }
      this.insertStmt = this.db.prepare(`
        INSERT OR IGNORE INTO token_usage (
          event_key, ts, source, model, stage,
          input_tokens, cached_input_tokens, output_tokens, reasoning_tokens, total_tokens,
          duration_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      this.pruneStmt = this.db.prepare('DELETE FROM token_usage WHERE ts < ?');
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  record(sample: TokenUsageSample): void {
    const model = sample.model.trim() || 'unknown';
    const input = normalizeTokenInt(sample.inputTokens);
    const cached = Math.min(input, normalizeTokenInt(sample.cachedInputTokens));
    const output = normalizeTokenInt(sample.outputTokens);
    const reasoning = Math.min(output, normalizeTokenInt(sample.reasoningTokens));
    const total = Math.max(normalizeTokenInt(sample.totalTokens), input + output);
    const ts = Math.trunc(sample.ts);
    if (!Number.isFinite(ts) || ts <= 0 || total <= 0) return;

    this.insertStmt.run(
      sample.eventKey,
      ts,
      sample.source,
      model,
      sample.stage ?? null,
      input,
      cached,
      output,
      reasoning,
      total,
      sample.durationMs != null && Number.isFinite(sample.durationMs)
        ? Math.max(0, Math.trunc(sample.durationMs))
        : null,
    );
  }

  recordBatch(samples: readonly TokenUsageSample[]): number {
    if (samples.length === 0) return 0;
    let inserted = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const sample of samples) {
        const model = sample.model.trim() || 'unknown';
        const input = normalizeTokenInt(sample.inputTokens);
        const cached = Math.min(input, normalizeTokenInt(sample.cachedInputTokens));
        const output = normalizeTokenInt(sample.outputTokens);
        const reasoning = Math.min(output, normalizeTokenInt(sample.reasoningTokens));
        const total = Math.max(normalizeTokenInt(sample.totalTokens), input + output);
        const ts = Math.trunc(sample.ts);
        if (!Number.isFinite(ts) || ts <= 0 || total <= 0) continue;

        const info = this.insertStmt.run(
          sample.eventKey,
          ts,
          sample.source,
          model,
          sample.stage ?? null,
          input,
          cached,
          output,
          reasoning,
          total,
          sample.durationMs != null && Number.isFinite(sample.durationMs)
            ? Math.max(0, Math.trunc(sample.durationMs))
            : null,
        );
        inserted += Number(info.changes ?? 0);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return inserted;
  }

  prune(now = Date.now()): void {
    if (this.lastPrune !== 0 && now - this.lastPrune < DAY_MS) return;
    this.pruneStmt.run(Math.trunc(now - TOKEN_USAGE_RETENTION_MS));
    this.lastPrune = now;
  }

  query(options: TokenUsageQueryOptions = {}): TokenUsageResponse {
    const asOf = typeof options.asOf === 'number' && Number.isFinite(options.asOf)
      ? Math.trunc(options.asOf)
      : Date.now();
    const range: TokenUsageRange = options.range ?? '7d';
    const granularity = resolveEffectiveGranularity(range, options.granularity);
    const bucketMs = granularity === 'hour' ? HOUR_MS : DAY_MS;
    const tzOffsetMin = clampTzOffsetMin(options.tzOffsetMin);
    const offsetMs = tzOffsetMin * 60_000;
    const endTs = alignToBucket(asOf, bucketMs, offsetMs);
    const sourceFilter = options.source && options.source !== 'all' ? options.source : undefined;
    const modelFilter = options.model && options.model !== 'all' ? options.model.trim() : undefined;

    let startTs: number;
    if (range === '24h') {
      startTs = granularity === 'hour' ? endTs - 23 * HOUR_MS : endTs - DAY_MS;
    } else if (range === '7d') {
      startTs = granularity === 'hour' ? endTs - (7 * 24 - 1) * HOUR_MS : endTs - 6 * DAY_MS;
    } else if (range === '30d') {
      startTs = endTs - 29 * DAY_MS;
    } else {
      const minWhere: string[] = ['ts <= ?'];
      const minParams: Array<string | number> = [asOf];
      if (sourceFilter) {
        minWhere.push('source = ?');
        minParams.push(sourceFilter);
      }
      const minRow = this.db.prepare(
        `SELECT MIN(ts) AS min_ts FROM token_usage WHERE ${minWhere.join(' AND ')}`,
      ).get(...minParams) as { min_ts?: number | null } | undefined;
      const minTs = typeof minRow?.min_ts === 'number' ? minRow.min_ts : undefined;
      if (minTs === undefined) {
        startTs = endTs - 6 * DAY_MS;
      } else {
        const earliestBucket = alignToBucket(minTs, DAY_MS, offsetMs);
        startTs = Math.max(earliestBucket, endTs - 364 * DAY_MS);
      }
    }

    // Available models in window before model filter so the dropdown stays populated.
    const availWhere: string[] = ['ts >= ?', 'ts <= ?'];
    const availParams: Array<string | number> = [startTs, asOf];
    if (sourceFilter) {
      availWhere.push('source = ?');
      availParams.push(sourceFilter);
    }
    const availRows = this.db.prepare(`
      SELECT model, SUM(total_tokens) AS total
      FROM token_usage
      WHERE ${availWhere.join(' AND ')}
      GROUP BY model
      ORDER BY total DESC, model ASC
    `).all(...availParams) as Array<{ model: string }>;
    const availableModels = availRows.map(r => r.model);
    if (modelFilter && !availableModels.includes(modelFilter)) {
      availableModels.push(modelFilter);
    }

    const where: string[] = ['ts >= ?', 'ts <= ?'];
    const params: Array<string | number> = [startTs, asOf];
    if (sourceFilter) {
      where.push('source = ?');
      params.push(sourceFilter);
    }
    if (modelFilter) {
      where.push('model = ?');
      params.push(modelFilter);
    }

    const bucketExpr = granularity === 'hour'
      ? `CAST(FLOOR((ts - (${offsetMs})) / ${HOUR_MS}.0) * ${HOUR_MS} + (${offsetMs}) AS INTEGER)`
      : `CAST(FLOOR((ts - (${offsetMs})) / ${DAY_MS}.0) * ${DAY_MS} + (${offsetMs}) AS INTEGER)`;

    const bucketRows = this.db.prepare(`
      SELECT
        ${bucketExpr} AS bucket_ts,
        model,
        COUNT(*) AS requests,
        SUM(input_tokens) AS input_tokens,
        SUM(cached_input_tokens) AS cached_input_tokens,
        SUM(output_tokens) AS output_tokens,
        SUM(reasoning_tokens) AS reasoning_tokens,
        SUM(total_tokens) AS total_tokens
      FROM token_usage
      WHERE ${where.join(' AND ')}
      GROUP BY bucket_ts, model
      ORDER BY bucket_ts ASC
    `).all(...params) as Array<{
      bucket_ts: number;
      model: string;
      requests: number;
      input_tokens: number;
      cached_input_tokens: number;
      output_tokens: number;
      reasoning_tokens: number;
      total_tokens: number;
    }>;

    interface MutableBucket {
      ts: number;
      inputTokens: number;
      cachedInputTokens: number;
      outputTokens: number;
      reasoningTokens: number;
      totalTokens: number;
      requests: number;
      byModel: Record<string, number>;
      byModelInput: Record<string, number>;
      byModelOutput: Record<string, number>;
    }

    const bucketMap = new Map<number, MutableBucket>();
    for (let ts = startTs; ts <= endTs; ts += bucketMs) {
      bucketMap.set(ts, {
        ts,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        requests: 0,
        byModel: {},
        byModelInput: {},
        byModelOutput: {},
      });
    }

    for (const row of bucketRows) {
      const targetTs = Math.min(endTs, Math.max(startTs, Number(row.bucket_ts)));
      const bucket = bucketMap.get(targetTs);
      if (!bucket) continue;
      const input = Number(row.input_tokens ?? 0);
      const cached = Number(row.cached_input_tokens ?? 0);
      const output = Number(row.output_tokens ?? 0);
      const reasoning = Number(row.reasoning_tokens ?? 0);
      const total = Number(row.total_tokens ?? 0);
      const reqs = Number(row.requests ?? 0);

      bucket.inputTokens += input;
      bucket.cachedInputTokens += cached;
      bucket.outputTokens += output;
      bucket.reasoningTokens += reasoning;
      bucket.totalTokens += total;
      bucket.requests += reqs;
      bucket.byModel[row.model] = (bucket.byModel[row.model] ?? 0) + total;
      bucket.byModelInput[row.model] = (bucket.byModelInput[row.model] ?? 0) + input;
      bucket.byModelOutput[row.model] = (bucket.byModelOutput[row.model] ?? 0) + output;
    }

    const modelAggRows = this.db.prepare(`
      SELECT
        model,
        source,
        COUNT(*) AS requests,
        SUM(input_tokens) AS input_tokens,
        SUM(cached_input_tokens) AS cached_input_tokens,
        SUM(output_tokens) AS output_tokens,
        SUM(reasoning_tokens) AS reasoning_tokens,
        SUM(total_tokens) AS total_tokens,
        MAX(ts) AS last_used_at
      FROM token_usage
      WHERE ${where.join(' AND ')}
      GROUP BY model, source
    `).all(...params) as Array<{
      model: string;
      source: TokenUsageSource;
      requests: number;
      input_tokens: number;
      cached_input_tokens: number;
      output_tokens: number;
      reasoning_tokens: number;
      total_tokens: number;
      last_used_at: number;
    }>;

    interface MutableModel {
      model: string;
      sources: Set<TokenUsageSource>;
      requests: number;
      inputTokens: number;
      cachedInputTokens: number;
      outputTokens: number;
      reasoningTokens: number;
      totalTokens: number;
      lastUsedAt: number;
    }

    const modelMap = new Map<string, MutableModel>();
    let grandTotal = 0;
    let grandInput = 0;
    let grandCached = 0;
    let grandOutput = 0;
    let grandReasoning = 0;
    let grandRequests = 0;

    for (const row of modelAggRows) {
      const requests = Number(row.requests ?? 0);
      const inputTokens = Number(row.input_tokens ?? 0);
      const cachedInputTokens = Number(row.cached_input_tokens ?? 0);
      const outputTokens = Number(row.output_tokens ?? 0);
      const reasoningTokens = Number(row.reasoning_tokens ?? 0);
      const totalTokens = Number(row.total_tokens ?? 0);
      const lastUsedAt = Number(row.last_used_at ?? 0);

      grandTotal += totalTokens;
      grandInput += inputTokens;
      grandCached += cachedInputTokens;
      grandOutput += outputTokens;
      grandReasoning += reasoningTokens;
      grandRequests += requests;

      let acc = modelMap.get(row.model);
      if (!acc) {
        acc = {
          model: row.model,
          sources: new Set(),
          requests: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          lastUsedAt: 0,
        };
        modelMap.set(row.model, acc);
      }
      acc.sources.add(row.source);
      acc.requests += requests;
      acc.inputTokens += inputTokens;
      acc.cachedInputTokens += cachedInputTokens;
      acc.outputTokens += outputTokens;
      acc.reasoningTokens += reasoningTokens;
      acc.totalTokens += totalTokens;
      if (lastUsedAt > acc.lastUsedAt) acc.lastUsedAt = lastUsedAt;
    }

    const models: TokenUsageModelRow[] = [...modelMap.values()]
      .sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model))
      .map(m => ({
        model: m.model,
        sources: [...m.sources].sort(),
        requests: m.requests,
        inputTokens: m.inputTokens,
        cachedInputTokens: m.cachedInputTokens,
        outputTokens: m.outputTokens,
        reasoningTokens: m.reasoningTokens,
        totalTokens: m.totalTokens,
        share: grandTotal > 0 ? m.totalTokens / grandTotal : 0,
        avgTokensPerRequest: m.requests > 0 ? Math.round(m.totalTokens / m.requests) : 0,
        cacheHitRate: m.inputTokens > 0 ? m.cachedInputTokens / m.inputTokens : 0,
        lastUsedAt: m.lastUsedAt,
      }));

    const buckets: TokenUsageTimeBucket[] = [...bucketMap.values()];

    return {
      asOf,
      range,
      granularity,
      bucketMs,
      startTs,
      endTs,
      availableModels,
      summary: {
        totalTokens: grandTotal,
        inputTokens: grandInput,
        cachedInputTokens: grandCached,
        outputTokens: grandOutput,
        reasoningTokens: grandReasoning,
        requests: grandRequests,
        activeModels: models.length,
        cacheHitRate: grandInput > 0 ? grandCached / grandInput : 0,
        topModel: models[0]?.model ?? null,
      },
      buckets,
      models,
    };
  }

  close(): void {
    this.db.close();
  }
}

interface CodexCumulativeCounter {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

const ZERO_CODEX_COUNTER: CodexCumulativeCounter = {
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
};

/**
 * Extracts deduplicated per-step token deltas from a Codex session rollout JSONL.
 * Codex writes cumulative `total_token_usage` snapshots (often emitting duplicates
 * between steps), so positive deltas yield exact token usage per inference call.
 */
export interface CodexRolloutParseState {
  readonly currentModel: string;
  readonly prev: typeof ZERO_CODEX_COUNTER;
  readonly lineOffset: number;
  readonly remainder: string;
}

export function parseCodexRolloutChunk(
  relKey: string,
  chunk: string,
  initialState?: CodexRolloutParseState,
  isEof = false,
): { readonly samples: TokenUsageSample[]; readonly state: CodexRolloutParseState } {
  const samples: TokenUsageSample[] = [];
  const combined = (initialState?.remainder ?? '') + chunk;
  const parts = combined.split(/\r?\n/u);
  const remainder = isEof ? '' : (parts.pop() ?? '');
  let currentModel = initialState?.currentModel ?? 'codex-unknown';
  let prev = initialState?.prev ?? ZERO_CODEX_COUNTER;
  const baseLine = initialState?.lineOffset ?? 0;

  for (let i = 0; i < parts.length; i += 1) {
    const idx = baseLine + i;
    const raw = parts[i]?.trim();
    if (!raw) continue;

    let obj: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      obj = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    const payload = obj.payload && typeof obj.payload === 'object' && !Array.isArray(obj.payload)
      ? (obj.payload as Record<string, unknown>)
      : undefined;

    if (obj.type === 'turn_context' && typeof payload?.model === 'string' && payload.model.trim()) {
      currentModel = payload.model.trim();
      continue;
    }

    if (obj.type !== 'event_msg' || payload?.type !== 'token_count') continue;
    const info = payload.info && typeof payload.info === 'object' && !Array.isArray(payload.info)
      ? (payload.info as Record<string, unknown>)
      : undefined;
    const tot = info?.total_token_usage && typeof info.total_token_usage === 'object' && !Array.isArray(info.total_token_usage)
      ? (info.total_token_usage as Record<string, unknown>)
      : undefined;
    if (!tot) continue;

    const curTotal = normalizeTokenInt(tot.total_tokens);
    if (curTotal <= 0 || curTotal === prev.totalTokens) continue;

    // If a session ever compacted/restarted counters downward, re-baseline from zero.
    const base = curTotal < prev.totalTokens ? ZERO_CODEX_COUNTER : prev;
    const curIn = normalizeTokenInt(tot.input_tokens);
    const curCached = normalizeTokenInt(tot.cached_input_tokens);
    const curOut = normalizeTokenInt(tot.output_tokens);
    const curReason = normalizeTokenInt(tot.reasoning_output_tokens);

    const dTotal = curTotal - base.totalTokens;
    if (dTotal <= 0) continue;

    const ts = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN;
    if (!Number.isFinite(ts) || ts <= 0) continue;

    const dIn = Math.max(0, curIn - base.inputTokens);
    const dCached = Math.max(0, curCached - base.cachedInputTokens);
    const dOut = Math.max(0, curOut - base.outputTokens);
    const dReason = Math.max(0, curReason - base.reasoningTokens);

    const keyDigest = createHash('sha256')
      .update(`${relKey}:${idx}:${curTotal}`)
      .digest('hex');

    samples.push({
      eventKey: `codex:${keyDigest}`,
      ts,
      source: 'acp',
      model: currentModel,
      stage: 'chat',
      inputTokens: dIn,
      cachedInputTokens: Math.min(dIn, dCached),
      outputTokens: dOut,
      reasoningTokens: Math.min(dOut, dReason),
      totalTokens: Math.max(dTotal, dIn + dOut),
      durationMs: null,
    });

    prev = {
      inputTokens: curIn,
      cachedInputTokens: curCached,
      outputTokens: curOut,
      reasoningTokens: curReason,
      totalTokens: curTotal,
    };
  }

  return {
    samples,
    state: {
      currentModel,
      prev,
      lineOffset: baseLine + parts.length,
      remainder,
    },
  };
}

export function parseCodexRolloutContent(relKey: string, content: string): TokenUsageSample[] {
  return parseCodexRolloutChunk(relKey, content, undefined, true).samples;
}

export interface MemoryTraceCursor {
  readonly rowId: number;
  readonly traceId?: string | null;
}

export interface MemoryTraceReadResult {
  readonly samples: readonly TokenUsageSample[];
  readonly maxRowId: number;
  readonly maxTraceId: string | null;
  readonly cursorReset: boolean;
}

/**
 * Reads new real-gateway LLM traces from the memory consolidation SQLite store.
 * Excludes mock traces so local test runs never skew production usage charts.
 */
export function readMemoryTraceSamples(
  sqlitePath: string,
  cursor: number | MemoryTraceCursor = 0,
): MemoryTraceReadResult {
  const afterRowId = typeof cursor === 'number' ? cursor : cursor.rowId;
  const afterTraceId = typeof cursor === 'number' ? null : (cursor.traceId ?? null);

  if (!existsSync(sqlitePath)) {
    return { samples: [], maxRowId: afterRowId, maxTraceId: afterTraceId, cursorReset: false };
  }

  const db = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const hasTable = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_traces'",
    ).get();
    if (!hasTable) {
      return { samples: [], maxRowId: afterRowId, maxTraceId: afterTraceId, cursorReset: false };
    }

    let effectiveAfterRowId = afterRowId;
    let cursorReset = false;
    if (afterRowId > 0) {
      if (afterTraceId && afterTraceId.trim()) {
        const watermarkRow = db.prepare(
          'SELECT trace_id FROM memory_traces WHERE rowid = ?',
        ).get(afterRowId) as { trace_id?: string | null } | undefined;
        if (!watermarkRow || watermarkRow.trace_id !== afterTraceId) {
          effectiveAfterRowId = 0;
          cursorReset = true;
        }
      } else {
        const maxRow = db.prepare(
          'SELECT COALESCE(MAX(rowid), 0) AS max_rid FROM memory_traces',
        ).get() as { max_rid?: number | null } | undefined;
        if (Number(maxRow?.max_rid ?? 0) < afterRowId) {
          effectiveAfterRowId = 0;
          cursorReset = true;
        }
      }
    }

    const cols = (db.prepare('PRAGMA table_info(memory_traces)').all() as Array<{ name?: unknown }>)
      .map(col => String(col.name));
    const hasCachedCol = cols.includes('cached_prompt_tokens');

    const rows = db.prepare(`
      SELECT
        rowid AS row_id,
        trace_id,
        stage,
        model,
        prompt_tokens,
        ${hasCachedCol ? 'cached_prompt_tokens' : 'NULL AS cached_prompt_tokens'},
        completion_tokens,
        total_tokens,
        duration_ms,
        created_at
      FROM memory_traces
      WHERE provider_mode = 'gateway' AND rowid > ?
      ORDER BY rowid ASC
    `).all(effectiveAfterRowId) as Array<{
      row_id: number;
      trace_id: string;
      stage: string;
      model: string;
      prompt_tokens: number | null;
      cached_prompt_tokens: number | null;
      completion_tokens: number | null;
      total_tokens: number | null;
      duration_ms: number | null;
      created_at: string;
    }>;

    let maxRowId = effectiveAfterRowId;
    let maxTraceId: string | null = cursorReset ? null : afterTraceId;
    const samples: TokenUsageSample[] = [];

    for (const row of rows) {
      const ts = Date.parse(row.created_at);
      if (!Number.isFinite(ts) || ts <= 0) continue;

      const inputTokens = normalizeTokenInt(row.prompt_tokens);
      const cachedInputTokens = Math.min(inputTokens, normalizeTokenInt(row.cached_prompt_tokens));
      const outputTokens = normalizeTokenInt(row.completion_tokens);
      const totalTokens = Math.max(normalizeTokenInt(row.total_tokens), inputTokens + outputTokens);
      if (totalTokens <= 0) continue;

      const rowId = Number(row.row_id ?? 0);
      if (rowId > maxRowId) {
        maxRowId = rowId;
        maxTraceId = row.trace_id;
      }

      samples.push({
        eventKey: `memory-trace:${row.trace_id}`,
        ts,
        source: 'memory',
        model: row.model?.trim() || 'memory-unknown',
        stage: row.stage ?? null,
        inputTokens,
        cachedInputTokens,
        outputTokens,
        reasoningTokens: 0,
        totalTokens,
        durationMs: row.duration_ms !== null ? normalizeTokenInt(row.duration_ms) : null,
      });
    }

    return { samples, maxRowId, maxTraceId, cursorReset };
  } finally {
    db.close();
  }
}
