import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  parseCodexRolloutContent,
  readMemoryTraceSamples,
  TokenUsageStore,
} from './token-usage-store.js';

test('existing token usage database migrates without losing records', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-token-migration-'));
  const file = path.join(dir, 'usage.sqlite');
  try {
    const old = new DatabaseSync(file);
    old.exec(`
      CREATE TABLE token_usage (
        event_key TEXT PRIMARY KEY, ts INTEGER NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('acp', 'memory', 'embedding')),
        model TEXT NOT NULL, stage TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0, cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER
      );
      CREATE INDEX token_usage_ts ON token_usage(ts);
      INSERT INTO token_usage VALUES ('old', 1796280000000, 'acp', 'old-model', 'chat', 100, 20, 50, 10, 150, 5);
    `);
    old.close();
    const store = new TokenUsageStore(file);
    store.record({
      eventKey: 'vision:1', ts: 1796280001000, source: 'vision', model: 'vision-model',
      inputTokens: 500, cachedInputTokens: 10, outputTokens: 50, reasoningTokens: 0, totalTokens: 550,
    });
    const all = store.query({ range: 'all', asOf: 1796281000000 });
    assert.equal(all.summary.totalTokens, 700);
    assert.equal(store.query({ range: 'all', source: 'vision', asOf: 1796281000000 }).summary.totalTokens, 550);
    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('TokenUsageStore persists samples, deduplicates by eventKey, and aligns timezone buckets', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-tokens-'));
  const file = path.join(dir, 'token-usage.sqlite');
  try {
    // UTC+8 (tzOffsetMin = -480):
    // 2026-12-01T15:30:00Z => 2026-12-01 23:30:00 +08:00 (still Dec 1 in UTC+8)
    // 2026-12-01T16:15:00Z => 2026-12-02 00:15:00 +08:00 (Dec 2 in UTC+8)
    const tsDec1Local = Date.parse('2026-12-01T15:30:00.000Z');
    const tsDec2Local = Date.parse('2026-12-01T16:15:00.000Z');
    const asOf = Date.parse('2026-12-01T17:00:00.000Z');

    const store = new TokenUsageStore(file);
    try {
      const inserted = store.recordBatch([
        {
          eventKey: 'acp:1',
          ts: tsDec1Local,
          source: 'acp',
          model: 'gpt-6.2-sol',
          stage: 'chat',
          inputTokens: 1000,
          cachedInputTokens: 600,
          outputTokens: 200,
          reasoningTokens: 50,
          totalTokens: 1200,
        },
        // Duplicate eventKey should be ignored
        {
          eventKey: 'acp:1',
          ts: tsDec1Local,
          source: 'acp',
          model: 'gpt-6.2-sol',
          stage: 'chat',
          inputTokens: 9999,
          cachedInputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          totalTokens: 9999,
        },
        {
          eventKey: 'mem:1',
          ts: tsDec2Local,
          source: 'memory',
          model: 'deepseek-flash',
          stage: 'graph',
          inputTokens: 400,
          cachedInputTokens: 0,
          outputTokens: 100,
          reasoningTokens: 0,
          totalTokens: 500,
        },
        {
          eventKey: 'acp:2',
          ts: tsDec2Local + 60_000,
          source: 'acp',
          model: 'gpt-6.2-sol',
          stage: 'chat',
          inputTokens: 200,
          cachedInputTokens: 100,
          outputTokens: 100,
          reasoningTokens: 25,
          totalTokens: 300,
        },
      ]);
      assert.equal(inserted, 3);
    } finally {
      store.close();
    }

    const reopened = new TokenUsageStore(file);
    try {
      const dayRes = reopened.query({
        range: '7d',
        granularity: 'day',
        tzOffsetMin: -480,
        asOf,
      });

      assert.equal(dayRes.granularity, 'day');
      assert.equal(dayRes.buckets.length, 7);
      assert.equal(dayRes.summary.totalTokens, 2000);
      assert.equal(dayRes.summary.inputTokens, 1600);
      assert.equal(dayRes.summary.cachedInputTokens, 700);
      assert.equal(dayRes.summary.outputTokens, 400);
      assert.equal(dayRes.summary.reasoningTokens, 75);
      assert.equal(dayRes.summary.requests, 3);
      assert.equal(dayRes.summary.activeModels, 2);
      assert.equal(dayRes.summary.topModel, 'gpt-6.2-sol');
      assert.deepEqual(dayRes.availableModels, ['gpt-6.2-sol', 'deepseek-flash']);

      // Dec 1 local bucket = 2026-11-30T16:00:00Z, Dec 2 local bucket = 2026-12-01T16:00:00Z
      const dec1Bucket = dayRes.buckets.find(b => b.ts === Date.parse('2026-11-30T16:00:00.000Z'));
      const dec2Bucket = dayRes.buckets.find(b => b.ts === Date.parse('2026-12-01T16:00:00.000Z'));
      assert.ok(dec1Bucket);
      assert.ok(dec2Bucket);
      assert.equal(dec1Bucket.totalTokens, 1200);
      assert.equal(dec1Bucket.byModel['gpt-6.2-sol'], 1200);
      assert.equal(dec2Bucket.totalTokens, 800);
      assert.equal(dec2Bucket.byModel['deepseek-flash'], 500);
      assert.equal(dec2Bucket.byModel['gpt-6.2-sol'], 300);

      assert.equal(dayRes.models.length, 2);
      assert.equal(dayRes.models[0]?.model, 'gpt-6.2-sol');
      assert.equal(dayRes.models[0]?.totalTokens, 1500);
      assert.equal(dayRes.models[0]?.avgTokensPerRequest, 750);
      assert.equal(dayRes.models[0]?.share, 0.75);
      assert.equal(dayRes.models[1]?.model, 'deepseek-flash');
      assert.equal(dayRes.models[1]?.share, 0.25);

      // Source filter + hourly granularity
      const memoryOnly = reopened.query({
        range: '24h',
        granularity: 'hour',
        source: 'memory',
        tzOffsetMin: -480,
        asOf,
      });
      assert.equal(memoryOnly.buckets.length, 24);
      assert.equal(memoryOnly.summary.totalTokens, 500);
      assert.equal(memoryOnly.models.length, 1);
      assert.equal(memoryOnly.models[0]?.model, 'deepseek-flash');
      assert.deepEqual(memoryOnly.models[0]?.sources, ['memory']);
    } finally {
      reopened.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseCodexRolloutContent extracts step deltas, ignores duplicates, and tracks model switches', () => {
  const lines = [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-12-01T10:00:00.000Z', payload: { id: 's1' } }),
    JSON.stringify({ type: 'turn_context', timestamp: '2026-12-01T10:00:01.000Z', payload: { model: 'gpt-6.2-sol' } }),
    // Null info snapshot emitted before model returns usage
    JSON.stringify({ type: 'event_msg', timestamp: '2026-12-01T10:00:02.000Z', payload: { type: 'token_count', info: null } }),
    // Step 1
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-01T10:00:05.000Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 1000,
            cached_input_tokens: 200,
            output_tokens: 50,
            reasoning_output_tokens: 10,
            total_tokens: 1050,
          },
        },
      },
    }),
    // Duplicate snapshot of Step 1
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-01T10:00:06.000Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 1000,
            cached_input_tokens: 200,
            output_tokens: 50,
            reasoning_output_tokens: 10,
            total_tokens: 1050,
          },
        },
      },
    }),
    // Model switch mid-session
    JSON.stringify({ type: 'turn_context', timestamp: '2026-12-01T10:01:00.000Z', payload: { model: 'gpt-5.4-mini' } }),
    // Step 2 cumulative
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-01T10:01:05.000Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 2500,
            cached_input_tokens: 1200,
            output_tokens: 130,
            reasoning_output_tokens: 40,
            total_tokens: 2630,
          },
        },
      },
    }),
  ].join('\n');

  const samples = parseCodexRolloutContent('2026/12/01/rollout-test.jsonl', lines);
  assert.equal(samples.length, 2);

  assert.equal(samples[0]?.model, 'gpt-6.2-sol');
  assert.equal(samples[0]?.source, 'acp');
  assert.equal(samples[0]?.inputTokens, 1000);
  assert.equal(samples[0]?.cachedInputTokens, 200);
  assert.equal(samples[0]?.outputTokens, 50);
  assert.equal(samples[0]?.reasoningTokens, 10);
  assert.equal(samples[0]?.totalTokens, 1050);

  assert.equal(samples[1]?.model, 'gpt-5.4-mini');
  assert.equal(samples[1]?.inputTokens, 1500);
  assert.equal(samples[1]?.cachedInputTokens, 1000);
  assert.equal(samples[1]?.outputTokens, 80);
  assert.equal(samples[1]?.reasoningTokens, 30);
  assert.equal(samples[1]?.totalTokens, 1580);
});

test('readMemoryTraceSamples filters to gateway mode and increments by rowid', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-memtrace-'));
  const file = path.join(dir, 'consolidation.sqlite');
  try {
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE memory_traces (
        trace_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        batch_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        provider_mode TEXT NOT NULL,
        model TEXT NOT NULL,
        prompt_tokens INTEGER,
        completion_tokens INTEGER,
        total_tokens INTEGER,
        duration_ms INTEGER,
        created_at TEXT NOT NULL
      );
    `);
    const insert = db.prepare(`
      INSERT INTO memory_traces (
        trace_id, run_id, batch_id, stage, provider_mode, model,
        prompt_tokens, completion_tokens, total_tokens, duration_ms, created_at
      ) VALUES (?, 'run-1', 'batch-1', ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run('tr-mock', 'episodes', 'mock', 'mock-model', 200, 100, 300, 12, '2026-12-01T12:00:00.000Z');
    insert.run('tr-gw-1', 'episodes', 'gateway', 'deepseek-flash', 400, 200, 600, 1500, '2026-12-01T12:01:00.000Z');
    db.close();

    const first = readMemoryTraceSamples(file, 0);
    assert.equal(first.samples.length, 1);
    assert.equal(first.samples[0]?.eventKey, 'memory-trace:tr-gw-1');
    assert.equal(first.samples[0]?.model, 'deepseek-flash');
    assert.equal(first.samples[0]?.totalTokens, 600);
    assert.equal(first.maxRowId, 2);

    const db2 = new DatabaseSync(file);
    db2.prepare(`
      INSERT INTO memory_traces (
        trace_id, run_id, batch_id, stage, provider_mode, model,
        prompt_tokens, completion_tokens, total_tokens, duration_ms, created_at
      ) VALUES ('tr-gw-2', 'run-1', 'batch-2', 'graph', 'gateway', 'deepseek-flash', 500, 300, 800, 2000, '2026-12-01T12:02:00.000Z')
    `).run();
    db2.close();

    const second = readMemoryTraceSamples(file, first.maxRowId);
    assert.equal(second.samples.length, 1);
    assert.equal(second.samples[0]?.eventKey, 'memory-trace:tr-gw-2');
    assert.equal(second.maxRowId, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('readMemoryTraceSamples does not advance cursor on zero-token failed traces', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-memtrace-zero-'));
  const file = path.join(dir, 'consolidation.sqlite');
  try {
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE memory_traces (
        trace_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        batch_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        provider_mode TEXT NOT NULL,
        model TEXT NOT NULL,
        prompt_tokens INTEGER,
        completion_tokens INTEGER,
        total_tokens INTEGER,
        duration_ms INTEGER,
        created_at TEXT NOT NULL
      );
    `);
    const insert = db.prepare(`
      INSERT INTO memory_traces (
        trace_id, run_id, batch_id, stage, provider_mode, model,
        prompt_tokens, completion_tokens, total_tokens, duration_ms, created_at
      ) VALUES (?, 'run-1', 'batch-1', ?, 'gateway', ?, ?, ?, ?, 100, ?)
    `);
    insert.run('tr-ok-1', 'episodes', 'deepseek-flash', 400, 200, 600, '2026-12-08T03:00:00.000Z');
    insert.run('tr-fail-1', 'episodes', 'deepseek-flash', null, null, null, '2026-12-08T04:00:00.000Z');
    insert.run('tr-fail-2', 'graph', 'deepseek-flash', null, null, null, '2026-12-08T05:00:00.000Z');
    db.close();

    const first = readMemoryTraceSamples(file, { rowId: 0, traceId: null });
    assert.equal(first.samples.length, 1);
    assert.equal(first.maxRowId, 1);
    assert.equal(first.maxTraceId, 'tr-ok-1');
    assert.equal(first.cursorReset, false);

    // Simulate auto-recovery deleting failed zero-token traces and inserting gpt-6.1-terra at reused rowids.
    const db2 = new DatabaseSync(file);
    db2.prepare("DELETE FROM memory_traces WHERE trace_id IN ('tr-fail-1', 'tr-fail-2')").run();
    db2.prepare(`
      INSERT INTO memory_traces (
        trace_id, run_id, batch_id, stage, provider_mode, model,
        prompt_tokens, completion_tokens, total_tokens, duration_ms, created_at
      ) VALUES ('tr-terra-1', 'run-1', 'batch-2', 'episodes', 'gateway', 'gpt-6.1-terra', 1100, 500, 1600, 1500, '2026-12-08T07:41:00.000Z')
    `).run();
    db2.close();

    const second = readMemoryTraceSamples(file, { rowId: first.maxRowId, traceId: first.maxTraceId });
    assert.equal(second.cursorReset, false);
    assert.equal(second.samples.length, 1);
    assert.equal(second.samples[0]?.model, 'gpt-6.1-terra');
    assert.equal(second.samples[0]?.totalTokens, 1600);
    assert.equal(second.maxRowId, 2);
    assert.equal(second.maxTraceId, 'tr-terra-1');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('readMemoryTraceSamples resets cursor when watermark trace is deleted and rowids are reused', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-memtrace-reset-'));
  const file = path.join(dir, 'consolidation.sqlite');
  try {
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE memory_traces (
        trace_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        batch_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        provider_mode TEXT NOT NULL,
        model TEXT NOT NULL,
        prompt_tokens INTEGER,
        completion_tokens INTEGER,
        total_tokens INTEGER,
        duration_ms INTEGER,
        created_at TEXT NOT NULL
      );
    `);
    const insert = db.prepare(`
      INSERT INTO memory_traces (
        trace_id, run_id, batch_id, stage, provider_mode, model,
        prompt_tokens, completion_tokens, total_tokens, duration_ms, created_at
      ) VALUES (?, 'run-1', ?, ?, 'gateway', ?, ?, ?, ?, 100, ?)
    `);
    insert.run('tr-old-1', 'batch-1', 'episodes', 'deepseek-flash', 300, 100, 400, '2026-12-08T03:00:00.000Z');
    insert.run('tr-old-2', 'batch-2', 'episodes', 'deepseek-flash', 400, 100, 500, '2026-12-08T03:01:00.000Z');
    db.close();

    const first = readMemoryTraceSamples(file, { rowId: 0, traceId: null });
    assert.equal(first.samples.length, 2);
    assert.equal(first.maxRowId, 2);
    assert.equal(first.maxTraceId, 'tr-old-2');

    // Delete the watermark row (e.g., batch retry / reset) and insert 3 new rows so MAX(rowid) >= previous maxRowId.
    const db2 = new DatabaseSync(file);
    db2.prepare("DELETE FROM memory_traces WHERE trace_id = 'tr-old-2'").run();
    const insert2 = db2.prepare(`
      INSERT INTO memory_traces (
        trace_id, run_id, batch_id, stage, provider_mode, model,
        prompt_tokens, completion_tokens, total_tokens, duration_ms, created_at
      ) VALUES (?, 'run-1', 'batch-2', ?, 'gateway', 'gpt-6.1-terra', ?, ?, ?, 200, ?)
    `);
    insert2.run('tr-terra-a', 'episodes', 1000, 200, 1200, '2026-12-08T07:41:00.000Z');
    insert2.run('tr-terra-b', 'graph', 1500, 300, 1800, '2026-12-08T07:42:00.000Z');
    insert2.run('tr-terra-c', 'social', 2000, 400, 2400, '2026-12-08T07:43:00.000Z');
    db2.close();

    const second = readMemoryTraceSamples(file, { rowId: first.maxRowId, traceId: first.maxTraceId });
    assert.equal(second.cursorReset, true);
    assert.deepEqual(
      second.samples.map(s => s.eventKey),
      [
        'memory-trace:tr-old-1',
        'memory-trace:tr-terra-a',
        'memory-trace:tr-terra-b',
        'memory-trace:tr-terra-c',
      ],
    );
    assert.equal(second.maxRowId, 4);
    assert.equal(second.maxTraceId, 'tr-terra-c');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
