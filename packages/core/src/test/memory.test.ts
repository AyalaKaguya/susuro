import assert from 'node:assert/strict';
import test from 'node:test';
import { GatewayHttpError } from '../infra/gateway/client.js';
import {
  BUILTIN_SAMPLE_DATASET_ID,
  BUILTIN_SAMPLE_MESSAGES,
  MEMORY_PROMPT_VERSION,
  MemoryConsolidationEngine,
  MemoryConsolidationStore,
  applySocialDiffs,
  localDeterministicEmbed,
  mergeGraphExtraction,
  shouldAutoConsolidate,
  sliceMessagesIntoBatches,
  type MemoryChatCompletionAdapter,
  type MemoryEmbeddingAdapter,
} from '../infra/memory/index.js';

test('slicer splits batches accurately by count and silence_gap with max cap', () => {
  const countBatches = sliceMessagesIntoBatches(BUILTIN_SAMPLE_MESSAGES, {
    strategy: 'count',
    windowSize: 20,
  });
  assert.equal(countBatches.length, 4);
  assert.equal(countBatches[0]!.msgCount, 20);
  assert.equal(countBatches[3]!.msgCount, BUILTIN_SAMPLE_MESSAGES.length - 60);

  const gapBatches = sliceMessagesIntoBatches(BUILTIN_SAMPLE_MESSAGES, {
    strategy: 'silence_gap',
    windowSize: 25,
    silenceGapMs: 20 * 60_000,
  });
  assert.equal(gapBatches.length, 4);
  assert.equal(gapBatches.reduce((sum, b) => sum + b.msgCount, 0), BUILTIN_SAMPLE_MESSAGES.length);
  assert.equal(gapBatches[0]!.batchId, 'batch-001');
  assert.equal(gapBatches[3]!.batchId, 'batch-004');
});

test('embedded SQLite vector index ranks matching texts higher and isolates runs', () => {
  const store = new MemoryConsolidationStore(':memory:');
  try {
    const vecMac = localDeterministicEmbed('Mac Studio M3 Ultra 统一内存本地大模型');
    const vecFood = localDeterministicEmbed('文一路海底捞牛肉火锅聚餐');
    store.vectorIndex.upsert('run-a', 'episode', 'ep-mac', vecMac, 'Mac Studio 硬件讨论');
    store.vectorIndex.upsert('run-a', 'episode', 'ep-food', vecFood, '团队海底捞聚餐');
    store.vectorIndex.upsert('run-b', 'episode', 'ep-other', vecMac, '隔离 run-b');

    const hits = store.vectorIndex.searchTopK(
      'run-a',
      'episode',
      localDeterministicEmbed('Mac Studio 统一内存'),
      5,
      0.1,
    );
    assert.ok(hits.length >= 1);
    assert.equal(hits[0]!.itemId, 'ep-mac');
    assert.equal(hits.some(h => h.itemId === 'ep-other'), false);
  } finally {
    store.close();
  }
});

test('graph merger deduplicates cross-batch aliases, vector matches, and accumulates relation weights', () => {
  const step1 = mergeGraphExtraction({
    runId: 'run-1',
    batchId: 'batch-001',
    existingEntities: [],
    existingRelations: [],
    extracted: {
      entities: [
        {
          canonical_name: '老K',
          entity_type: 'Person',
          aliases: ['Kevin'],
          description: '后端负责人',
          evidence_ids: ['m101'],
          reason: '群聊自我介绍',
        },
        {
          canonical_name: 'Susuro',
          entity_type: 'Project',
          aliases: [],
          description: 'QQ 群聊助手',
          evidence_ids: ['m101'],
          reason: '项目名称',
        },
      ],
      relations: [
        {
          source: '老K',
          predicate: '开发/维护',
          target: 'Susuro',
          confidence: 0.8,
          evidence_ids: ['m101'],
          reason: '老K迁移了网关',
        },
      ],
    },
  });

  assert.equal(step1.entities.length, 2);
  assert.equal(step1.relations.length, 1);

  const step2 = mergeGraphExtraction({
    runId: 'run-1',
    batchId: 'batch-002',
    existingEntities: step1.entities,
    existingRelations: step1.relations,
    extracted: {
      entities: [
        {
          canonical_name: 'K总',
          entity_type: 'Person',
          aliases: ['Kevin'],
          description: 'Susuro 网关与模型控制台作者',
          evidence_ids: ['m128'],
          reason: '同指老K/Kevin',
        },
      ],
      relations: [
        {
          source: 'K总',
          predicate: '开发/维护',
          target: 'Susuro',
          confidence: 0.9,
          evidence_ids: ['m128'],
          reason: '老K更新 /models 页面',
        },
      ],
    },
  });

  assert.equal(step2.entities.length, 2);
  const kEntity = step2.entities.find(e => e.canonicalName === '老K')!;
  assert.equal(kEntity.mentionCount, 2);
  assert.ok(kEntity.aliases.includes('Kevin'));
  assert.ok(kEntity.aliases.includes('K总'));
  assert.deepEqual(kEntity.evidenceIds, ['m101', 'm128']);
  assert.equal(step2.relations.length, 1);
  assert.equal(step2.relations[0]!.weight, 2);
  assert.ok(step2.relations[0]!.confidence > 0.8);
});

test('social reducer preserves authoritative old_value -> new_value across add, update, and remove', () => {
  const b1 = applySocialDiffs({
    runId: 'run-1',
    batchId: 'batch-001',
    currentProfiles: [],
    currentSlang: [],
    extracted: {
      profile_diffs: [
        {
          person_id: 'u_azhe',
          person_name: '阿哲',
          field: '硬件立场',
          op: 'add',
          old_value: null,
          new_value: '坚持 4090，不买 Mac Studio',
          evidence_ids: ['m106'],
          reason: '明确反对',
        },
      ],
      slang_diffs: [
        {
          term: '非常优雅',
          op: 'add',
          old_meaning: null,
          new_meaning: '反讽代码混乱',
          examples: ['这补丁非常优雅'],
          evidence_ids: ['m109'],
          reason: '群内反讽用语',
        },
      ],
    },
  });

  assert.equal(b1.profileDiffs[0]!.op, 'add');
  assert.equal(b1.profileSnapshots.length, 1);

  const b2 = applySocialDiffs({
    runId: 'run-1',
    batchId: 'batch-004',
    currentProfiles: b1.profileSnapshots,
    currentSlang: b1.slangEntries,
    extracted: {
      profile_diffs: [
        {
          person_id: 'u_azhe',
          person_name: '阿哲',
          field: '硬件立场',
          op: 'update',
          old_value: '模型猜错的旧值',
          new_value: '真香已下单 Mac Studio',
          evidence_ids: ['m153'],
          reason: '立场反转',
        },
      ],
      slang_diffs: [
        {
          term: '非常优雅',
          op: 'remove',
          old_meaning: null,
          new_meaning: null,
          examples: [],
          evidence_ids: ['m130'],
          reason: '测试移除路径',
        },
      ],
    },
  });

  assert.equal(b2.profileDiffs[0]!.op, 'update');
  assert.equal(b2.profileDiffs[0]!.oldValue, '坚持 4090，不买 Mac Studio');
  assert.equal(b2.profileDiffs[0]!.newValue, '真香已下单 Mac Studio');
  assert.equal(b2.profileSnapshots[0]!.value, '真香已下单 Mac Studio');
  assert.equal(b2.slangDiffs[0]!.op, 'remove');
  assert.equal(b2.slangDiffs[0]!.oldMeaning, '反讽代码混乱');
  assert.equal(b2.slangEntries.length, 0);
});

test('engine retries invalid JSON and hallucinated evidence_ids and records full trace retries', async () => {
  const store = new MemoryConsolidationStore(':memory:');
  try {
    const dataset = store.createDataset({
      name: 'Retry Test',
      sourceType: 'upload',
      messages: BUILTIN_SAMPLE_MESSAGES.slice(0, 4),
    });
    const engine = new MemoryConsolidationEngine(store);
    const runDetail = engine.createRun({
      datasetId: dataset.datasetId,
      mode: 'gateway',
      model: 'stub-model',
      windowStrategy: 'count',
      windowSize: 10,
    });

    let epAttempt = 0;
    const stubAdapter: MemoryChatCompletionAdapter = {
      async complete({ stage }) {
        if (stage === 'episodes') {
          epAttempt += 1;
          if (epAttempt === 1) {
            return { content: '{broken json', durationMs: 10 };
          }
          if (epAttempt === 2) {
            return {
              content: JSON.stringify({
                episodes: [
                  {
                    title: '幻觉测试',
                    summary: '包含不存在的 ID',
                    participants: ['老K'],
                    importance: 3,
                    evidence_ids: ['non_existent_999'],
                    reason: '测试纠错重试',
                  },
                ],
                discarded: [],
              }),
              durationMs: 11,
            };
          }
          return {
            content: JSON.stringify({
              episodes: [
                {
                  title: '网关迁移 Node 24',
                  summary: '老K与阿哲讨论 Node 24 SQLite WAL 迁移',
                  participants: ['老K', '阿哲'],
                  importance: 4,
                  evidence_ids: ['m1', 'm2'],
                  reason: '前两条消息真实存在',
                },
              ],
              discarded: [
                { msg_id: 'm3', category: 'meme', evidence_ids: ['m3'], reason: '纯图片消息' },
                { msg_id: 'm4', category: 'repeat', evidence_ids: ['m4'], reason: '+1 复读' },
              ],
            }),
            durationMs: 12,
            promptTokens: 100,
            completionTokens: 80,
            totalTokens: 180,
          };
        }
        if (stage === 'graph') {
          return {
            content: JSON.stringify({
              entities: [
                {
                  canonical_name: '老K',
                  entity_type: 'Person',
                  aliases: [],
                  description: '开发者',
                  evidence_ids: ['m1'],
                  reason: 'm1 发言',
                },
              ],
              relations: [],
            }),
            durationMs: 9,
          };
        }
        return {
          content: JSON.stringify({ profile_diffs: [], slang_diffs: [] }),
          durationMs: 8,
        };
      },
    };

    await engine.runSingleBatch(runDetail.run.runId, 'batch-001', { chatAdapter: stubAdapter });
    assert.equal(epAttempt, 3);
    const traces = store.listTraces(runDetail.run.runId, 'batch-001');
    const epTraceSummary = traces.find(t => t.stage === 'episodes')!;
    assert.equal(epTraceSummary.parseStatus, 'repaired');
    assert.equal(epTraceSummary.retryCount, 2);
    const epTraceDetail = store.getTraceDetail(runDetail.run.runId, epTraceSummary.traceId)!;
    assert.equal(epTraceDetail.retries.length, 2);
    assert.match(epTraceDetail.retries[1]!.error, /zero valid evidence_ids/u);
  } finally {
    store.close();
  }
});

test('end-to-end Mock consolidation run processes built-in 70-message dataset across 4 batches', async () => {
  const store = new MemoryConsolidationStore(':memory:');
  try {
    store.ensureBuiltinDataset();
    const engine = new MemoryConsolidationEngine(store);
    const runDetail = engine.createRun({
      datasetId: BUILTIN_SAMPLE_DATASET_ID,
      mode: 'mock',
      model: 'mock-maibot-v1',
      embeddingModel: 'local-bigram-128d',
      windowStrategy: 'silence_gap',
      windowSize: 25,
      silenceGapMs: 20 * 60_000,
    });

    assert.equal(runDetail.batches.length, 4);
    for (const b of runDetail.batches) {
      await engine.runSingleBatch(runDetail.run.runId, b.batchId);
    }

    const finalDetail = store.getRunDetail(runDetail.run.runId)!;
    assert.equal(finalDetail.run.status, 'completed');
    assert.equal(finalDetail.run.completedBatches, 4);
    assert.ok(finalDetail.stats.episodeCount >= 4);
    assert.ok(finalDetail.stats.discardedCount >= 8);
    assert.ok(finalDetail.stats.entityCount >= 6);
    assert.ok(finalDetail.stats.relationCount >= 4);
    assert.ok(finalDetail.stats.profileDiffCount >= 4);
    assert.ok(finalDetail.stats.slangDiffCount >= 4);
    assert.equal(finalDetail.stats.traceCount, 12);

    const social = engine.getSocialWithEvidence(runDetail.run.runId);
    const macUpdate = social.profileDiffs.find(d => d.personId === 'u_azhe' && d.op === 'update');
    assert.ok(macUpdate, 'Expected hardware stance reversal update diff for 阿哲');
    assert.match(macUpdate.oldValue ?? '', /4090/u);
    assert.match(macUpdate.newValue ?? '', /Mac Studio/u);

    const searchRes = await engine.searchMemory(runDetail.run.runId, 'Mac Studio 统一内存', { topK: 5, minScore: 0.1 });
    assert.ok(searchRes.episodes.length >= 1 || searchRes.entities.length >= 1);
  } finally {
    store.close();
  }
});

test('incremental scope sync, appendPendingBatches, multi-path recallTest, and resetRunConsolidation work end-to-end', async () => {
  const store = new MemoryConsolidationStore(':memory:');
  try {
    const scopeId = '100000006';
    const datasetId = `scope:${scopeId}`;
    const firstHalf = BUILTIN_SAMPLE_MESSAGES.slice(0, 35);
    const secondHalf = BUILTIN_SAMPLE_MESSAGES.slice(35);

    const upsert1 = store.upsertDatasetMessages({
      datasetId,
      name: `群 ${scopeId}`,
      sourceType: 'live_scope',
      sourceRef: scopeId,
      messages: firstHalf,
    });
    assert.equal(upsert1.insertedCount, 35);

    const run = store.ensureScopeRun({
      scopeId,
      datasetId,
      mode: 'mock',
      model: 'mock-maibot-v1',
      embeddingModel: 'local-bigram-128d',
      promptVersion: MEMORY_PROMPT_VERSION,
      windowStrategy: 'count',
      windowSize: 20,
      silenceGapMs: 20 * 60_000,
    });

    const appended1 = store.appendPendingBatches(run.run.runId, datasetId, {
      strategy: 'count',
      windowSize: 20,
    });
    assert.equal(appended1.length, 2);

    const engine = new MemoryConsolidationEngine(store);
    await engine.runSingleBatch(run.run.runId, appended1[0]!.batchId);
    await engine.runSingleBatch(run.run.runId, appended1[1]!.batchId);

    // Incrementally ingest new messages without disturbing completed batches
    const upsert2 = store.upsertDatasetMessages({
      datasetId,
      name: `群 ${scopeId}`,
      sourceType: 'live_scope',
      sourceRef: scopeId,
      messages: [...firstHalf, ...secondHalf],
    });
    assert.equal(upsert2.insertedCount, secondHalf.length);
    assert.equal(store.getPendingMessageCount(run.run.runId, datasetId), secondHalf.length);

    const appended2 = store.appendPendingBatches(run.run.runId, datasetId, {
      strategy: 'silence_gap',
      windowSize: 25,
      silenceGapMs: 20 * 60_000,
    });
    assert.ok(appended2.length >= 2);
    for (const b of appended2) {
      await engine.runSingleBatch(run.run.runId, b.batchId);
    }
    assert.equal(store.getPendingMessageCount(run.run.runId, datasetId), 0);

    const recall = await engine.recallTest(run.run.runId, {
      query: '阿哲 买 Mac Studio 还是 4090，顺便解释下发车',
      senderName: '阿哲',
      topK: 5,
      minScore: 0.1,
    });
    assert.ok(recall.episodes.length >= 1 || recall.entities.length >= 1);
    assert.ok(recall.profiles.some(p => p.personName === '阿哲'));
    assert.ok(recall.slang.some(s => s.term === '发车'));
    assert.match(recall.promptContextPreview, /Susuro 记忆召回预览/u);
    assert.ok(recall.estimatedTokens > 10);

    store.resetRunConsolidation(run.run.runId);
    const afterReset = store.getRunDetail(run.run.runId)!;
    assert.equal(afterReset.batches.length, 0);
    assert.equal(afterReset.stats.entityCount, 0);
    assert.equal(store.getPendingMessageCount(run.run.runId, datasetId), BUILTIN_SAMPLE_MESSAGES.length);
  } finally {
    store.close();
  }
});

test('incremental batches cover each message once when older messages arrive late', () => {
  const store = new MemoryConsolidationStore(':memory:');
  try {
    const scopeId = '900122';
    const datasetId = `scope:${scopeId}`;
    const base = BUILTIN_SAMPLE_MESSAGES[0]!;
    const appendMessages = (timestamps: number[], firstId: number) => store.upsertDatasetMessages({
      datasetId,
      name: 'Late messages',
      sourceType: 'live_scope',
      messages: timestamps.map((timestamp, index) => ({
        ...base,
        msg_id: String(firstId + index),
        timestamp,
      })),
    });
    appendMessages([120_000, 130_000, 140_000], 1);
    appendMessages([10_000, 135_000, 200_000], 4);
    const options = { strategy: 'silence_gap' as const, windowSize: 5, silenceGapMs: 60_000 };
    const { run } = store.ensureScopeRun({
      scopeId,
      datasetId,
      mode: 'mock',
      model: 'mock-maibot-v1',
      promptVersion: MEMORY_PROMPT_VERSION,
      windowStrategy: options.strategy,
      windowSize: options.windowSize,
      silenceGapMs: options.silenceGapMs,
    });
    const batches = store.appendPendingBatches(run.runId, datasetId, options);

    assert.deepEqual(batches.map(batch => [batch.startSeq, batch.endSeq, batch.startTs, batch.endTs]), [
      [1, 5, 10_000, 140_000],
      [6, 6, 200_000, 200_000],
    ]);
    assert.deepEqual(
      batches.flatMap(batch => store.getBatchMessages(run.runId, batch.batchId).map(message => message.msg_id)),
      ['1', '2', '3', '4', '5', '6'],
    );
    assert.deepEqual(store.appendPendingBatches(run.runId, datasetId, options), []);
  } finally {
    store.close();
  }
});

test('recoverInterruptedRuns resets partial in-flight batch artifacts and resumes cleanly after restart', async () => {
  const store = new MemoryConsolidationStore(':memory:');
  try {
    const scopeId = '900123';
    const datasetId = `scope:${scopeId}`;
    store.upsertDatasetMessages({
      datasetId,
      name: `群 ${scopeId}`,
      sourceType: 'live_scope',
      sourceRef: scopeId,
      messages: BUILTIN_SAMPLE_MESSAGES.slice(0, 40),
    });
    const run = store.ensureScopeRun({
      scopeId,
      datasetId,
      mode: 'mock',
      model: 'mock-maibot-v1',
      embeddingModel: 'local-bigram-128d',
      promptVersion: MEMORY_PROMPT_VERSION,
      windowStrategy: 'count',
      windowSize: 20,
      silenceGapMs: 20 * 60_000,
    });
    const batches = store.appendPendingBatches(run.run.runId, datasetId, { strategy: 'count', windowSize: 20 });
    assert.equal(batches.length, 2);

    const engine = new MemoryConsolidationEngine(store);
    await engine.runSingleBatch(run.run.runId, batches[0]!.batchId, { keepRunStatusRunning: true });
    assert.equal(store.getRunDetail(run.run.runId)?.run.status, 'running');

    // Simulate server crash while batch-002 was mid-flight with partial artifacts
    const b2 = batches[1]!;
    store.updateBatchStatus(run.run.runId, b2.batchId, 'running', null);
    store.updateRunStatus(run.run.runId, 'running', null);
    store.saveEpisodesStage(
      run.run.runId,
      b2.batchId,
      [{
        id: 'partial-ep-1',
        runId: run.run.runId,
        batchId: b2.batchId,
        title: '半成品情景',
        summary: '崩溃前写入的部分记录',
        participants: ['A'],
        startTs: b2.startTs,
        endTs: b2.endTs,
        importance: 2,
        evidenceIds: [BUILTIN_SAMPLE_MESSAGES[20]!.msg_id],
        reason: 'partial',
      }],
      [],
    );

    const recovered = store.recoverInterruptedRuns();
    assert.deepEqual(recovered, [run.run.runId]);

    const afterRecover = store.getRunDetail(run.run.runId)!;
    assert.equal(afterRecover.run.status, 'created');
    assert.equal(afterRecover.batches[0]?.status, 'completed');
    assert.equal(afterRecover.batches[1]?.status, 'pending');
    assert.equal(store.getNextPendingBatch(run.run.runId)?.batchId, b2.batchId);
    assert.equal(store.queryEpisodesAndDiscarded(run.run.runId, b2.batchId).episodes.length, 0);
    assert.ok(store.queryEpisodesAndDiscarded(run.run.runId, batches[0]!.batchId).episodes.length > 0);

    await engine.runSingleBatch(run.run.runId);
    const finished = store.getRunDetail(run.run.runId)!;
    assert.equal(finished.run.status, 'completed');
    assert.equal(finished.batches[1]?.status, 'completed');
  } finally {
    store.close();
  }
});

test('prompts carry cross-batch reply quotes and expanded forward bundles while preserving evidence validation', async () => {
  const store = new MemoryConsolidationStore(':memory:');
  try {
    const scopeId = '900456';
    const datasetId = `scope:${scopeId}`;
    const m1 = {
      msg_id: 'q1',
      timestamp: 1_796_100_000_000,
      sender_id: '1001',
      sender_name: 'Alice',
      content: '这是最初被引用到的服务器报错截图说明',
      reply_to: null,
    };
    const m2 = {
      msg_id: 'q2',
      timestamp: 1_796_100_300_000,
      sender_id: '1002',
      sender_name: 'Bob',
      content: '[引用] 这个报错我复现了，而且打包了日志',
      reply_to: 'q1',
    };
    const m3 = {
      msg_id: 'q3',
      timestamp: 1_796_100_600_000,
      sender_id: '1003',
      sender_name: 'Carol',
      content: '[合并转发]',
      reply_to: 'ext-quote-99',
    };
    store.upsertDatasetMessages({
      datasetId,
      name: `群 ${scopeId}`,
      sourceType: 'live_scope',
      sourceRef: scopeId,
      messages: [m1, m2, m3],
    });
    assert.equal(
      store.updateRawMessageContent(datasetId, 'q3', '[合并转发（共 2 条）]\n> Alice: 日志第1行 OOM\n> Bob: 内存上限调到 4G'),
      true,
    );

    const run = store.ensureScopeRun({
      scopeId,
      datasetId,
      mode: 'mock',
      model: 'mock-maibot-v1',
      embeddingModel: 'local-bigram-128d',
      promptVersion: MEMORY_PROMPT_VERSION,
      windowStrategy: 'silence_gap',
      windowSize: 20,
      silenceGapMs: 60_000,
    });
    const batches = store.appendPendingBatches(run.run.runId, datasetId, { strategy: 'silence_gap', windowSize: 20, silenceGapMs: 60_000 });
    assert.equal(batches.length, 3);

    const engine = new MemoryConsolidationEngine(store);
    await engine.runSingleBatch(run.run.runId, batches[0]!.batchId);
    await engine.runSingleBatch(run.run.runId, batches[1]!.batchId);
    await engine.runSingleBatch(run.run.runId, batches[2]!.batchId, {
      replyContextById: {
        'ext-quote-99': {
          msg_id: 'ext-quote-99',
          timestamp: 1_796_099_000_000,
          sender_id: '1009',
          sender_name: 'Dave',
          content: '历史外置被引用消息正文',
          reply_to: null,
        },
      },
    });

    const b2Trace = store.listTraces(run.run.runId, batches[1]!.batchId)[0]!;
    const b2Detail = store.getTraceDetail(run.run.runId, b2Trace.traceId)!;
    assert.match(b2Detail.userPrompt, /\[引用回复 Alice\(u1, msg=m2\): "这是最初被引用到的服务器报错截图说明"\]/u);
    assert.doesNotMatch(b2Detail.userPrompt, /:\s*\[引用\]\s*这个报错/u);

    const b3Trace = store.listTraces(run.run.runId, batches[2]!.batchId)[0]!;
    const b3Detail = store.getTraceDetail(run.run.runId, b3Trace.traceId)!;
    assert.match(b3Detail.userPrompt, /\[引用回复 Dave\(u\d+, msg=m2\): "历史外置被引用消息正文"\]/u);
    assert.match(b3Detail.userPrompt, /\[合并转发（共 2 条）\]/u);
    assert.match(b3Detail.userPrompt, /> Alice: 日志第1行 OOM/u);
  } finally {
    store.close();
  }
});

test('getPendingSummary and shouldAutoConsolidate detect window_full, silence_gap, pending_batch, and waiting states', () => {
  const store = new MemoryConsolidationStore(':memory:');
  try {
    const scopeId = '900789';
    const datasetId = `scope:${scopeId}`;
    const baseTs = 1_796_200_000_000;
    const msgs = Array.from({ length: 5 }, (_, idx) => ({
      msg_id: `a-${idx + 1}`,
      timestamp: baseTs + idx * 10_000,
      sender_id: '2001',
      sender_name: 'Tester',
      content: `自动梳理测试消息 ${idx + 1}`,
      reply_to: null,
    }));
    store.upsertDatasetMessages({
      datasetId,
      name: `群 ${scopeId}`,
      sourceType: 'live_scope',
      sourceRef: scopeId,
      messages: msgs,
    });
    const run = store.ensureScopeRun({
      scopeId,
      datasetId,
      mode: 'mock',
      model: 'mock-maibot-v1',
      embeddingModel: 'local-bigram-128d',
      promptVersion: MEMORY_PROMPT_VERSION,
      windowStrategy: 'silence_gap',
      windowSize: 10,
      silenceGapMs: 20 * 60_000,
    });

    const p1 = store.getPendingSummary(run.run.runId, datasetId);
    assert.equal(p1.pendingMessages, 5);
    assert.equal(p1.unbatchedMessages, 5);
    assert.equal(p1.pendingBatchCount, 0);
    assert.equal(p1.lastUnbatchedMessageAt, baseTs + 40_000);

    // Waiting: under window threshold (5 < 10) and within silence window (2 min < 20 min)
    assert.deepEqual(
      shouldAutoConsolidate({
        pending: p1,
        windowStrategy: 'silence_gap',
        windowSize: 10,
        silenceGapMs: 20 * 60_000,
        now: baseTs + 160_000,
      }),
      { shouldRun: false, reason: 'waiting' },
    );

    // Window full when windowSize <= unbatchedMessages
    assert.deepEqual(
      shouldAutoConsolidate({
        pending: p1,
        windowStrategy: 'count',
        windowSize: 5,
        silenceGapMs: 20 * 60_000,
        now: baseTs + 45_000,
      }),
      { shouldRun: true, reason: 'window_full' },
    );

    // Silence gap when idle >= 20 min
    assert.deepEqual(
      shouldAutoConsolidate({
        pending: p1,
        windowStrategy: 'silence_gap',
        windowSize: 24,
        silenceGapMs: 20 * 60_000,
        now: baseTs + 40_000 + 21 * 60_000,
      }),
      { shouldRun: true, reason: 'silence_gap' },
    );

    // Pending batch already sliced triggers immediately
    const [batch] = store.appendPendingBatches(run.run.runId, datasetId, { strategy: 'count', windowSize: 10 });
    const p2 = store.getPendingSummary(run.run.runId, datasetId);
    assert.equal(p2.unbatchedMessages, 0);
    assert.equal(p2.pendingBatchCount, 1);
    assert.deepEqual(
      shouldAutoConsolidate({
        pending: p2,
        windowStrategy: 'count',
        windowSize: 24,
        silenceGapMs: 20 * 60_000,
        now: baseTs + 41_000,
      }),
      { shouldRun: true, reason: 'pending_batch' },
    );

    store.updateBatchStatus(run.run.runId, batch!.batchId, 'failed', 'Temporary failure');
    const failed = store.getPendingSummary(run.run.runId, datasetId);
    assert.equal(failed.pendingBatchCount, 0);
    assert.equal(failed.failedBatchCount, 1);
    assert.deepEqual(
      shouldAutoConsolidate({
        pending: failed,
        windowStrategy: 'count',
        windowSize: 24,
        silenceGapMs: 20 * 60_000,
        now: baseTs + 41_000,
      }),
      { shouldRun: true, reason: 'pending_batch' },
    );
  } finally {
    store.close();
  }
});


test('recallForPrompt formats MaiBot-style context and degrades gracefully on missing/empty runs or embedding failures', async () => {
  const store = new MemoryConsolidationStore(':memory:');
  try {
    const engine = new MemoryConsolidationEngine(store);
    let embedCalls = 0;
    const countingEmbedder: MemoryEmbeddingAdapter = {
      async embed(inputs) {
        embedCalls += 1;
        return inputs.map(t => localDeterministicEmbed(t));
      },
    };

    // 1. Missing run: fast empty without invoking embedder
    const missing = await engine.recallForPrompt(
      'scope:nonexistent',
      { query: '大家好' },
      { embeddingAdapter: countingEmbedder },
    );
    assert.equal(missing.mode, 'empty');
    assert.equal(missing.hitCount, 0);
    assert.equal(missing.formattedSection, '');
    assert.equal(embedCalls, 0);

    // 2. Empty unconsolidated scope run: fast empty without invoking embedder
    const emptyScopeId = 'empty-scope-1';
    store.upsertDatasetMessages({
      datasetId: emptyScopeId,
      name: 'Empty Group',
      sourceType: 'live_scope',
      sourceRef: emptyScopeId,
      messages: [{
        msg_id: 'm1',
        timestamp: Date.now(),
        sender_id: '1001',
        sender_name: 'Tester',
        content: '刚来的第一条消息',
        reply_to: null,
      }],
    });
    const emptyRun = store.ensureScopeRun({
      scopeId: emptyScopeId,
      datasetId: emptyScopeId,
      mode: 'gateway',
      model: 'deepseek-flash',
      embeddingModel: 'qwen-emb',
      promptVersion: MEMORY_PROMPT_VERSION,
      windowStrategy: 'count',
      windowSize: 24,
      silenceGapMs: 20 * 60_000,
    });
    const emptyRes = await engine.recallForPrompt(
      emptyRun.run.runId,
      { query: '刚来的消息' },
      { embeddingAdapter: countingEmbedder },
    );
    assert.equal(emptyRes.mode, 'empty');
    assert.equal(emptyRes.hitCount, 0);
    assert.equal(embedCalls, 0);

    // 3. Consolidated mock run produces budgeted MaiBot-style formatted block
    store.ensureBuiltinDataset();
    const mockRun = engine.createRun({
      datasetId: BUILTIN_SAMPLE_DATASET_ID,
      mode: 'mock',
      model: 'mock-maibot-v1',
      windowStrategy: 'count',
      windowSize: 20,
    });
    await engine.runSingleBatch(mockRun.run.runId);
    const firstMsg = BUILTIN_SAMPLE_MESSAGES[0]!;
    const semanticRes = await engine.recallForPrompt(mockRun.run.runId, {
      query: firstMsg.content,
      senderName: firstMsg.sender_name,
      maxChars: 600,
      minScore: 0.05,
    });
    assert.equal(semanticRes.degraded, false);
    assert.equal(semanticRes.mode, 'semantic');
    assert.ok(semanticRes.hitCount > 0);
    assert.ok(semanticRes.formattedSection.length > 0 && semanticRes.formattedSection.length <= 600);
    assert.match(semanticRes.formattedSection, /相关历史情景：|成员印象：|群内黑话与梗：|关联事实：/u);

    // 4. Consolidated gateway run with throwing embedding adapter degrades to lexical-fallback
    const scopeId = '757063999';
    store.upsertDatasetMessages({
      datasetId: scopeId,
      name: 'Fallback Group',
      sourceType: 'live_scope',
      sourceRef: scopeId,
      messages: BUILTIN_SAMPLE_MESSAGES.slice(0, 12),
    });
    const gwRun = store.ensureScopeRun({
      scopeId,
      datasetId: scopeId,
      mode: 'gateway',
      model: 'deepseek-flash',
      embeddingModel: 'qwen-emb',
      promptVersion: MEMORY_PROMPT_VERSION,
      windowStrategy: 'count',
      windowSize: 12,
      silenceGapMs: 20 * 60_000,
    });
    store.appendPendingBatches(gwRun.run.runId, scopeId, { strategy: 'count', windowSize: 12 });
    const sampleEvIds = ['m1'];
    const mockChat: MemoryChatCompletionAdapter = {
      async complete({ stage }) {
        if (stage === 'episodes') {
          return {
            durationMs: 1,
            content: JSON.stringify({
              episodes: [{
                title: 'ESP32 硬件与黑话讨论',
                summary: `${BUILTIN_SAMPLE_MESSAGES[0]!.sender_name} 在群里测试 ESP32-S3 开发板并提到黑话「折腾党」。`,
                participants: [BUILTIN_SAMPLE_MESSAGES[0]!.sender_name],
                importance: 4,
                evidence_ids: sampleEvIds,
                reason: '主题明确',
              }],
              discarded: [],
            }),
          };
        }
        if (stage === 'graph') {
          return {
            durationMs: 1,
            content: JSON.stringify({
              entities: [{
                canonical_name: 'ESP32-S3',
                entity_type: 'Project',
                aliases: ['S3板子'],
                description: '群友常讨论的嵌入式开发板',
                evidence_ids: sampleEvIds,
                reason: '硬件实体',
              }],
              relations: [],
            }),
          };
        }
        return {
          durationMs: 1,
          content: JSON.stringify({
            profile_diffs: [{
              person_id: 'u1',
              person_name: BUILTIN_SAMPLE_MESSAGES[0]!.sender_name,
              field: '关注方向',
              op: 'add',
              old_value: null,
              new_value: '喜欢研究 ESP32 硬件',
              evidence_ids: sampleEvIds,
              reason: '发言体现',
            }],
            slang_diffs: [{
              term: '折腾党',
              op: 'add',
              old_meaning: null,
              new_meaning: '热衷自己动手改硬件和写固件的群友',
              examples: ['咱们群都是折腾党'],
              evidence_ids: sampleEvIds,
              reason: '语境推断',
            }],
          }),
        };
      },
    };
    const fake1024Embedder: MemoryEmbeddingAdapter = {
      async embed(inputs) {
        return inputs.map(() => new Float32Array(1024).fill(0.03125));
      },
    };
    await engine.runSingleBatch(gwRun.run.runId, undefined, {
      chatAdapter: mockChat,
      embeddingAdapter: fake1024Embedder,
    });

    const failingEmbedder: MemoryEmbeddingAdapter = {
      async embed() {
        throw new Error('BERT embedding HTTP 503');
      },
    };
    const degradedRes = await engine.recallForPrompt(
      gwRun.run.runId,
      {
        query: '最近 ESP32-S3 开发板怎么样，折腾党怎么看？',
        senderName: BUILTIN_SAMPLE_MESSAGES[0]!.sender_name,
      },
      { embeddingAdapter: failingEmbedder },
    );
    assert.equal(degradedRes.degraded, true);
    assert.equal(degradedRes.mode, 'lexical-fallback');
    assert.ok(degradedRes.hitCount >= 3);
    assert.match(degradedRes.formattedSection, /折腾党/u);
    assert.match(degradedRes.formattedSection, /ESP32/u);
  } finally {
    store.close();
  }
});

test('non-retryable HTTP 402 fails fast, preserves/cleans checkpoints cleanly across same-model recovery and model switch', async () => {
  const store = new MemoryConsolidationStore(':memory:');
  try {
    const dataset = store.createDataset({
      name: 'Recovery Test',
      sourceType: 'upload',
      messages: BUILTIN_SAMPLE_MESSAGES.slice(0, 6),
    });
    const engine = new MemoryConsolidationEngine(store);
    const runDetail = engine.createRun({
      datasetId: dataset.datasetId,
      mode: 'gateway',
      providerId: 'deepseek',
      model: 'model-a',
      windowStrategy: 'count',
      windowSize: 3,
    });
    const runId = runDetail.run.runId;
    const batches = store.getRunDetail(runId)!.batches;
    assert.equal(batches.length, 2);

    let failGraph = true;
    const calls = { episodes: 0, graph: 0, social: 0 };

    const adapter: MemoryChatCompletionAdapter = {
      async complete({ stage, batchId, model }) {
        calls[stage] += 1;
        const batchMsgs = store.getBatchMessages(runId, batchId);
        const ev = ['m1'];
        if (stage === 'episodes') {
          return {
            durationMs: 2,
            promptTokens: 100,
            completionTokens: 50,
            totalTokens: 150,
            content: JSON.stringify({
              episodes: [{
                title: `片段-${model}`,
                summary: '讨论设备与配置细节',
                participants: [batchMsgs[0]!.sender_name],
                importance: 3,
                evidence_ids: ev,
                reason: '主题明确',
              }],
              discarded: [],
            }),
          };
        }
        if (stage === 'graph') {
          if (failGraph) {
            throw new GatewayHttpError(
              402,
              'Chat completion failed (HTTP 402): {"error":{"message":"Insufficient Balance","type":"insufficient_balance_error"}}',
            );
          }
          return {
            durationMs: 2,
            promptTokens: 80,
            completionTokens: 40,
            totalTokens: 120,
            content: JSON.stringify({
              entities: [{
                canonical_name: `实体-${model}`,
                entity_type: 'Project',
                aliases: [],
                description: '测试实体',
                evidence_ids: ev,
                reason: '测试',
              }],
              relations: [],
            }),
          };
        }
        return {
          durationMs: 2,
          promptTokens: 60,
          completionTokens: 30,
          totalTokens: 90,
          content: JSON.stringify({
            profile_diffs: [],
            slang_diffs: [],
          }),
        };
      },
    };

    // 1) First failure on batch-001: episodes succeeds & checkpoints, graph fails 402 fast (1 call, no 3x repair retries)
    await assert.rejects(
      () => engine.runSingleBatch(runId, 'batch-001', { chatAdapter: adapter }),
      /HTTP 402/u,
    );
    assert.equal(calls.episodes, 1);
    assert.equal(calls.graph, 1);
    assert.equal(store.getBatch(runId, 'batch-001')?.status, 'failed');
    assert.ok(store.getBatchCheckpoint(runId, 'batch-001', 'episodes'));

    // Re-failing with the same model deduplicates zero-token failed traces instead of flooding rows
    await assert.rejects(
      () => engine.runSingleBatch(runId, 'batch-001', { chatAdapter: adapter }),
      /HTTP 402/u,
    );
    assert.equal(calls.episodes, 1, 'episodes checkpoint reused on retry');
    assert.equal(calls.graph, 2, 'second 402 still takes only 1 graph call');
    const failedGraphTraces = store.listTraces(runId, 'batch-001')
      .filter(t => t.stage === 'graph' && t.parseStatus === 'failed');
    assert.equal(failedGraphTraces.length, 1);
    assert.equal(failedGraphTraces[0]!.retryCount, 0);

    // 2) Same-model recovery: balance topped up, batch-001 reuses episodes checkpoint and finishes completed
    failGraph = false;
    const recovered = await engine.runSingleBatch(runId, 'batch-001', { chatAdapter: adapter });
    assert.equal(recovered.batch.status, 'completed');
    assert.equal(calls.episodes, 1, 'episodes checkpoint still reused upon recovery');
    assert.equal(calls.graph, 3);
    assert.equal(
      shouldAutoConsolidate({
        pending: { pendingMessages: 3, unbatchedMessages: 0, lastUnbatchedMessageAt: null, pendingBatchCount: 0, failedBatchCount: 1 },
        windowStrategy: 'silence_gap',
        windowSize: 20,
        silenceGapMs: 60_000,
        now: Date.now(),
      }).shouldRun,
      true,
    );

    // 3) Model-switch recovery on batch-002: fail with model-a (saving an episode vector), switch to model-b, re-run cleanly
    failGraph = true;
    await assert.rejects(
      () => engine.runSingleBatch(runId, 'batch-002', { chatAdapter: adapter }),
      /HTTP 402/u,
    );
    const oldBatch2Episodes = store.queryEpisodesOnly(runId, 'batch-002');
    assert.equal(oldBatch2Episodes.length, 1);
    const oldEpId = oldBatch2Episodes[0]!.id;

    store.updateRunModelMetadata(runId, 'gateway', 'openai', 'model-b', 'local-bigram-128d');
    failGraph = false;
    const switched = await engine.runSingleBatch(runId, 'batch-002', { chatAdapter: adapter });
    assert.equal(switched.batch.status, 'completed');
    const newBatch2Episodes = store.queryEpisodesOnly(runId, 'batch-002');
    assert.equal(newBatch2Episodes.length, 1);
    assert.notEqual(newBatch2Episodes[0]!.id, oldEpId);
    // Ensure old episode vector from model-a was removed when batch artifacts cleared
    const vecHits = store.vectorIndex.searchTopK(runId, 'episode', localDeterministicEmbed('讨论设备与配置细节'), 20, 0.01);
    assert.equal(vecHits.some(h => h.itemId === oldEpId), false);
    assert.equal(vecHits.some(h => h.itemId === newBatch2Episodes[0]!.id), true);
  } finally {
    store.close();
  }
});
