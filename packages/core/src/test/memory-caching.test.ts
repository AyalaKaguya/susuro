import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BUILTIN_SAMPLE_MESSAGES,
  MEMORY_PROMPT_VERSION,
  MEMORY_SHARED_SYSTEM_PREFIX,
  MemoryConsolidationEngine,
  MemoryConsolidationStore,
  buildEpisodesPrompt,
  buildGraphPrompt,
  buildSocialPrompt,
  createGatewayChatAdapter,
  localDeterministicEmbed,
  selectScopedSocialContext,
  type MemoryChatCompletionAdapter,
  type MemoryEmbeddingAdapter,
  type MemoryProfileSnapshotRecord,
  type MemorySlangEntryRecord,
} from '../infra/memory/index.js';

test('memory gateway sends valid Unicode when quotes truncate emoji or imported text has unpaired surrogates', async t => {
  const quoted = {
    ...BUILTIN_SAMPLE_MESSAGES[0]!,
    content: `${'中'.repeat(219)}😀后续`,
  };
  const reply = {
    ...BUILTIN_SAMPLE_MESSAGES[1]!,
    reply_to: quoted.msg_id,
    content: '中文😀 \uD800中\uDC00 \\ud800 "引号"',
  };
  const prompt = buildEpisodesPrompt('batch-unicode', [reply], { [quoted.msg_id]: quoted });
  const fetchMock = t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    const body = init?.body;
    assert.ok(typeof body === 'string');
    const payload = JSON.parse(body);
    assert.equal(payload.temperature, 0.2);
    assert.equal(payload.reasoning_effort, undefined);
    assert.match(payload.messages[1].content, /中{219}…/u);
    assert.ok(payload.messages[1].content.includes('中文😀 \uFFFD中\uFFFD \\ud800 "引号"'));
    assert.doesNotMatch(payload.messages[1].content, /[\uD800-\uDFFF]/u);
    return Response.json({ choices: [{ message: { content: '{}' } }] });
  });
  const adapter = createGatewayChatAdapter({ baseUrl: 'https://gateway.example/v1', model: 'test' });

  await adapter.complete({ ...prompt, stage: 'episodes', batchId: 'batch-unicode', model: 'test' });

  assert.equal(fetchMock.mock.callCount(), 1);
});

test('memory gateway keeps the configured reasoning effort when retrying without JSON mode', async t => {
  const payloads: Record<string, unknown>[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    const body = init?.body;
    assert.ok(typeof body === 'string');
    payloads.push(JSON.parse(body));
    return payloads.length === 1
      ? Response.json({ error: { message: 'response_format unsupported' } }, { status: 400 })
      : Response.json({ choices: [{ message: { content: '{}' } }] });
  });
  const adapter = createGatewayChatAdapter({
    baseUrl: 'https://gateway.example/v1', model: 'test', reasoningEffort: 'low',
  });

  await adapter.complete({
    stage: 'social', batchId: 'batch-test', model: 'test',
    systemPrompt: 'Return JSON.', userPrompt: 'Update the glossary.',
  });

  assert.deepEqual(payloads.map(body => body.reasoning_effort), ['low', 'low']);
  assert.ok(payloads.every(body => !Object.hasOwn(body, 'temperature')));
  assert.deepEqual(payloads[0]?.response_format, { type: 'json_object' });
  assert.equal(payloads[1]?.response_format, undefined);
});

test('memory consolidation allows slow graph completions beyond the shared gateway timeout', async t => {
  const { signal } = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => signal);
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    assert.equal(init?.signal, signal);
    return Response.json({ choices: [{ message: { content: '{"entities":[],"relations":[]}' } }] });
  });
  const adapter = createGatewayChatAdapter({ baseUrl: 'https://gateway.example/v1', model: 'test' });

  await adapter.complete({
    stage: 'graph', batchId: 'batch-test', model: 'test',
    systemPrompt: 'Return JSON.', userPrompt: 'Extract entities and relations.',
  });

  assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[150_000]]);
});

test('Iter 1: episodes / graph / social prompts share identical system & batch user prefix for KV cache', () => {
  const sample = BUILTIN_SAMPLE_MESSAGES.slice(0, 6);
  const epBuilt = buildEpisodesPrompt('batch-001', sample);
  const epStage = {
    episodes: [
      {
        title: '网关讨论',
        summary: '讨论 Node 24 网关迁移',
        participants: [sample[0]!.sender_name],
        importance: 4,
        evidence_ids: ['m1'],
        reason: 'topic',
      },
    ],
    discarded: [{ msg_id: sample[1]!.msg_id, category: 'chatter', evidence_ids: [sample[1]!.msg_id], reason: 'noise' }],
  };
  const graphBuilt = buildGraphPrompt({
    batchId: 'batch-001',
    messages: sample,
    episodesStage: epStage,
    candidateEntities: [],
  });
  const socialBuilt = buildSocialPrompt({
    batchId: 'batch-001',
    messages: sample,
    episodesStage: epStage,
    currentProfiles: [],
    currentSlang: [],
  });

  assert.equal(epBuilt.systemPrompt, MEMORY_SHARED_SYSTEM_PREFIX);
  assert.equal(graphBuilt.systemPrompt, MEMORY_SHARED_SYSTEM_PREFIX);
  assert.equal(socialBuilt.systemPrompt, MEMORY_SHARED_SYSTEM_PREFIX);

  assert.deepEqual(epBuilt.messages[0], { role: 'system', content: MEMORY_SHARED_SYSTEM_PREFIX });
  assert.deepEqual(graphBuilt.messages[0], epBuilt.messages[0]);
  assert.deepEqual(socialBuilt.messages[0], epBuilt.messages[0]);

  assert.equal(graphBuilt.messages[1]?.content, epBuilt.messages[1]?.content);
  assert.equal(socialBuilt.messages[1]?.content, epBuilt.messages[1]?.content);
  assert.ok(graphBuilt.userPrompt.startsWith(epBuilt.messages[1]!.content));
  assert.ok(socialBuilt.userPrompt.startsWith(epBuilt.messages[1]!.content));
});

test('Iter 1: multi-turn repair preserves shared prefix, records cachedPromptTokens, and reuses entity vectors', async () => {
  const store = new MemoryConsolidationStore(':memory:');
  try {
    const scopeId = '100001001';
    const sample = BUILTIN_SAMPLE_MESSAGES.slice(0, 10);
    store.upsertDatasetMessages({
      datasetId: scopeId,
      name: 'KV Test Group',
      sourceType: 'live_scope',
      sourceRef: scopeId,
      messages: sample,
    });
    const run = store.ensureScopeRun({
      scopeId,
      datasetId: scopeId,
      mode: 'gateway',
      model: 'gpt-test',
      embeddingModel: 'emb-test',
      promptVersion: MEMORY_PROMPT_VERSION,
      windowStrategy: 'count',
      windowSize: 10,
      silenceGapMs: 20 * 60_000,
    });
    store.appendPendingBatches(run.run.runId, scopeId, { strategy: 'count', windowSize: 10 });

    const engine = new MemoryConsolidationEngine(store);
    const seenMessages: Array<readonly { role: string; content: string }[] | undefined> = [];
    const seenCacheKeys: Array<string | undefined> = [];
    let epCalls = 0;

    const chatAdapter: MemoryChatCompletionAdapter = {
      async complete(req) {
        if (req.stage === 'episodes') {
          epCalls += 1;
          seenMessages.push(req.messages);
          seenCacheKeys.push(req.promptCacheKey);
          if (epCalls === 1) {
            return {
              content: '{bad',
              durationMs: 12,
              promptTokens: 200,
              cachedPromptTokens: 0,
              completionTokens: 10,
              totalTokens: 210,
            };
          }
          return {
            content: JSON.stringify({
              episodes: [
                {
                  title: '本地模型硬件配置',
                  summary: '讨论内存带宽与网关部署',
                  participants: [sample[0]!.sender_name],
                  importance: 4,
                  evidence_ids: ['m1'],
                  reason: 'valid',
                },
              ],
              discarded: [],
            }),
            durationMs: 10,
            promptTokens: 240,
            cachedPromptTokens: 180,
            completionTokens: 50,
            totalTokens: 290,
          };
        }
        if (req.stage === 'graph') {
          return {
            content: JSON.stringify({
              entities: [
                {
                  canonical_name: 'Mac Studio',
                  entity_type: 'Project',
                  aliases: ['工作站'],
                  description: '本地大模型主机',
                  evidence_ids: ['m1'],
                  reason: 'mentioned',
                },
              ],
              relations: [],
            }),
            durationMs: 11,
            promptTokens: 300,
            cachedPromptTokens: 210,
            completionTokens: 40,
            totalTokens: 340,
          };
        }
        return {
          content: JSON.stringify({ profile_diffs: [], slang_diffs: [] }),
          durationMs: 9,
          promptTokens: 280,
          cachedPromptTokens: 200,
          completionTokens: 20,
          totalTokens: 300,
        };
      },
    };

    const embedCalls: string[][] = [];
    const embedAdapter: MemoryEmbeddingAdapter = {
      async embed(inputs) {
        embedCalls.push([...inputs]);
        return inputs.map(t => localDeterministicEmbed(t));
      },
    };

    // Pre-seed 1 entity so Stage 2 runs vector dedup lookup AND upsert for the new entity.
    store.saveGraphStage(
      run.run.runId,
      [
        {
          entityId: 'ent-seed',
          runId: run.run.runId,
          canonicalName: 'SeedNode',
          entityType: 'Concept',
          aliases: [],
          description: 'seed',
          firstBatchId: 'batch-000',
          lastBatchId: 'batch-000',
          mentionCount: 1,
          evidenceIds: [sample[0]!.msg_id],
          reason: 'seed',
          updatedAt: new Date().toISOString(),
        },
      ],
      [],
    );

    await engine.runSingleBatch(run.run.runId, 'batch-001', {
      chatAdapter,
      embeddingAdapter: embedAdapter,
    });

    assert.equal(epCalls, 2);
    assert.equal(seenMessages[0]?.length, 3);
    assert.equal(seenMessages[1]?.length, 5);
    assert.equal(seenMessages[1]![0]!.content, seenMessages[0]![0]!.content);
    assert.equal(seenMessages[1]![1]!.content, seenMessages[0]![1]!.content);
    assert.equal(seenMessages[1]![2]!.content, seenMessages[0]![2]!.content);
    assert.equal(seenMessages[1]![3]!.role, 'assistant');
    assert.equal(seenMessages[1]![4]!.role, 'user');
    assert.ok(seenCacheKeys[0] && seenCacheKeys[0] === seenCacheKeys[1]);

    const traces = store.listTraces(run.run.runId, 'batch-001');
    const epTrace = traces.find(t => t.stage === 'episodes')!;
    assert.equal(epTrace.parseStatus, 'repaired');
    assert.equal(epTrace.cachedPromptTokens, 180);

    // Mac Studio was embedded during Stage 2 dedup, so updating touchedEntities should NOT embed it again.
    const macCalls = embedCalls.flat().filter(t => t.includes('Mac Studio'));
    assert.equal(macCalls.length, 1, 'same entity text should be embedded once across dedup & vector upsert');
  } finally {
    store.close();
  }
});

test('Iter 2: two-tier SQLite embedding cache persists across engine restarts and stage checkpoints resume cleanly', async () => {
  const store = new MemoryConsolidationStore(':memory:');
  try {
    const scopeId = '100001002';
    const sample = BUILTIN_SAMPLE_MESSAGES.slice(0, 12);
    store.upsertDatasetMessages({
      datasetId: scopeId,
      name: 'Checkpoint Group',
      sourceType: 'live_scope',
      sourceRef: scopeId,
      messages: sample,
    });
    const run = store.ensureScopeRun({
      scopeId,
      datasetId: scopeId,
      mode: 'gateway',
      model: 'gpt-test',
      embeddingModel: 'qwen-emb',
      promptVersion: MEMORY_PROMPT_VERSION,
      windowStrategy: 'count',
      windowSize: 12,
      silenceGapMs: 20 * 60_000,
    });
    store.appendPendingBatches(run.run.runId, scopeId, { strategy: 'count', windowSize: 12 });

    let epCalls = 0;
    let graphCalls = 0;
    let socialCalls = 0;
    let failSocial = true;
    const rawEmbedTexts: string[] = [];

    const chatAdapter: MemoryChatCompletionAdapter = {
      async complete({ stage }) {
        if (stage === 'episodes') {
          epCalls += 1;
          return {
            durationMs: 5,
            content: JSON.stringify({
              episodes: [
                {
                  title: '断点续跑讨论',
                  summary: '讨论缓存与断点恢复',
                  participants: [sample[0]!.sender_name],
                  importance: 3,
                  evidence_ids: ['m1'],
                  reason: 'ok',
                },
              ],
              discarded: [],
            }),
          };
        }
        if (stage === 'graph') {
          graphCalls += 1;
          return {
            durationMs: 5,
            content: JSON.stringify({
              entities: [
                {
                  canonical_name: 'SQLiteCache',
                  entity_type: 'Concept',
                  aliases: [],
                  description: '持久化向量缓存',
                  evidence_ids: ['m1'],
                  reason: 'ok',
                },
              ],
              relations: [],
            }),
          };
        }
        socialCalls += 1;
        if (failSocial) {
          throw new Error('Transient 429 rate limit');
        }
        return {
          durationMs: 5,
          content: JSON.stringify({ profile_diffs: [], slang_diffs: [] }),
        };
      },
    };

    const embedAdapter: MemoryEmbeddingAdapter = {
      async embed(inputs) {
        rawEmbedTexts.push(...inputs);
        return inputs.map(t => localDeterministicEmbed(t));
      },
    };

    const engine1 = new MemoryConsolidationEngine(store);
    await assert.rejects(
      () => engine1.runSingleBatch(run.run.runId, 'batch-001', { chatAdapter, embeddingAdapter: embedAdapter }),
      /Transient 429/,
    );
    assert.equal(epCalls, 1);
    assert.equal(graphCalls, 1);
    assert.equal(socialCalls, 3);
    assert.ok(store.getBatchCheckpoint(run.run.runId, 'batch-001', 'episodes'));
    assert.ok(store.getBatchCheckpoint(run.run.runId, 'batch-001', 'graph'));
    assert.equal(store.getBatchCheckpoint(run.run.runId, 'batch-001', 'social'), undefined);

    const embedsAfterAttempt1 = rawEmbedTexts.length;
    assert.ok(store.getEmbeddingCacheStats().entries > 0);

    // Retry using a brand-new engine instance (empty L1 cache) -> must hit L2 SQLite embedding cache
    // AND skip already-checkpointed episodes + graph LLM calls.
    failSocial = false;
    const engine2 = new MemoryConsolidationEngine(store);
    const res = await engine2.runSingleBatch(run.run.runId, 'batch-001', {
      chatAdapter,
      embeddingAdapter: embedAdapter,
    });
    assert.equal(res.batch.status, 'completed');
    assert.equal(epCalls, 1, 'episodes stage must resume from checkpoint without re-calling LLM');
    assert.equal(graphCalls, 1, 'graph stage must resume from checkpoint without re-calling LLM');
    assert.equal(socialCalls, 4);
    // Only the new touched entity embedding (if not already embedded) can miss; recallQuery & episode vectors hit L2.
    assert.ok(rawEmbedTexts.length - embedsAfterAttempt1 <= 1);
  } finally {
    store.close();
  }
});

test('Iter 2: selectScopedSocialContext scopes active members and stabilizes slang ordering', () => {
  const sample = BUILTIN_SAMPLE_MESSAGES.slice(0, 2);
  const profiles: MemoryProfileSnapshotRecord[] = Array.from({ length: 120 }, (_, i) => ({
    runId: 'scope:1',
    personId: i === 0 ? sample[0]!.sender_id : `u-${String(120 - i).padStart(3, '0')}`,
    personName: i === 0 ? sample[0]!.sender_name : `Member${i}`,
    field: '兴趣',
    value: `Hobby ${i}`,
    lastBatchId: `batch-${String((i % 5) + 1).padStart(3, '0')}`,
    evidenceIds: [sample[0]!.msg_id],
    updatedAt: `2026-12-04T00:00:${String(i % 60).padStart(2, '0')}Z`,
  }));
  const slang: MemorySlangEntryRecord[] = [
    {
      runId: 'scope:1',
      term: '后来词',
      meaning: 'new',
      examples: [],
      firstBatchId: 'batch-005',
      lastBatchId: 'batch-010',
      evidenceIds: ['m2'],
      updatedAt: '2026-12-04T01:00:00Z',
    },
    {
      runId: 'scope:1',
      term: '早期词',
      meaning: 'old',
      examples: [],
      firstBatchId: 'batch-001',
      lastBatchId: 'batch-009',
      evidenceIds: [sample[0]!.msg_id],
      updatedAt: '2026-12-04T00:00:00Z',
    },
  ];

  const scoped = selectScopedSocialContext(sample, undefined, profiles, slang);
  assert.ok(scoped.profiles.length <= 80);
  assert.ok(scoped.profiles.some(p => p.personId === sample[0]!.sender_id));
  assert.equal(scoped.slang[0]!.term, '早期词', 'slang should sort by append-only firstBatchId');
});

test('Iter 3: write-through workingSet avoids per-batch SQLite snapshot scans and combined pass consolidates <=8 msgs in 1 call', async () => {
  const store = new MemoryConsolidationStore(':memory:');
  try {
    const scopeId = '100001003';
    const sample = BUILTIN_SAMPLE_MESSAGES.slice(0, 12);
    store.upsertDatasetMessages({
      datasetId: scopeId,
      name: 'WorkingSet Group',
      sourceType: 'live_scope',
      sourceRef: scopeId,
      messages: sample,
    });
    const run = store.ensureScopeRun({
      scopeId,
      datasetId: scopeId,
      mode: 'gateway',
      model: 'gpt-test',
      embeddingModel: 'qwen-emb',
      promptVersion: MEMORY_PROMPT_VERSION,
      windowStrategy: 'count',
      windowSize: 6,
      silenceGapMs: 20 * 60_000,
    });
    store.appendPendingBatches(run.run.runId, scopeId, { strategy: 'count', windowSize: 6 });

    let queryGraphCalls = 0;
    let querySocialCalls = 0;
    const origQueryGraph = store.queryGraph.bind(store);
    const origQuerySocial = store.querySocial.bind(store);
    store.queryGraph = (...args) => {
      queryGraphCalls += 1;
      return origQueryGraph(...args);
    };
    store.querySocial = (...args) => {
      querySocialCalls += 1;
      return origQuerySocial(...args);
    };

    const engine = new MemoryConsolidationEngine(store);
    const workingSet = engine.createWorkingSet(run.run.runId);
    assert.equal(queryGraphCalls, 1);
    assert.equal(querySocialCalls, 1);

    let llmCalls = 0;
    const combinedAdapter: MemoryChatCompletionAdapter = {
      async complete({ batchId }) {
        llmCalls += 1;
        const msgs = store.getBatchMessages(run.run.runId, batchId);
        const first = msgs[0]!;
        return {
          durationMs: 6,
          promptTokens: 150,
          cachedPromptTokens: llmCalls > 1 ? 80 : 0,
          completionTokens: 60,
          totalTokens: 210,
          content: JSON.stringify({
            episodes: [
              {
                title: `情景-${batchId}`,
                summary: `摘要-${batchId}`,
                participants: [first.sender_name],
                importance: 3,
                evidence_ids: ['m1'],
                reason: 'combined',
              },
            ],
            discarded: [],
            entities: [
              {
                canonical_name: batchId === 'batch-001' ? 'PostgreSQL' : 'Kubernetes',
                entity_type: 'Concept',
                aliases: [],
                description: batchId === 'batch-001' ? '关系型数据库引擎' : '容器编排调度平台',
                evidence_ids: ['m1'],
                reason: 'combined',
              },
            ],
            relations: [],
            profile_diffs: [],
            slang_diffs: [],
          }),
        };
      },
    };

    const embedAdapter: MemoryEmbeddingAdapter = {
      async embed(inputs) {
        return inputs.map(t => localDeterministicEmbed(t));
      },
    };

    await engine.runSingleBatch(run.run.runId, 'batch-001', {
      chatAdapter: combinedAdapter,
      embeddingAdapter: embedAdapter,
      workingSet,
      allowCombinedPass: true,
    });
    await engine.runSingleBatch(run.run.runId, 'batch-002', {
      chatAdapter: combinedAdapter,
      embeddingAdapter: embedAdapter,
      workingSet,
      allowCombinedPass: true,
    });

    // Only the initial createWorkingSet() call queried SQLite for graph/social snapshots!
    assert.equal(queryGraphCalls, 1);
    assert.equal(querySocialCalls, 1);
    // 2 batches of 6 msgs each ran via combined single-pass -> 2 LLM calls instead of 6.
    assert.equal(llmCalls, 2);
    assert.equal(workingSet.entities.length, 2);
    const detail = store.getRunDetail(run.run.runId)!;
    assert.equal(detail.stats.episodeCount, 2);
    assert.equal(detail.stats.entityCount, 2);
  } finally {
    store.close();
  }
});
