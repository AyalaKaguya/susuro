import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ChatContextStore } from '../bridge/chat-context-store.js';
import { ChatMcpServer } from '../bridge/chat-mcp-server.js';
import { ContextBuffer } from '../bridge/context-buffer.js';
import { OpaqueIdMapper } from '../bridge/opaque-ids.js';
import { ConfigService } from '../infra/config/service.js';
import { FirewallEngine } from '../infra/firewall/engine.js';
import { localDeterministicEmbed, MEMORY_PROMPT_VERSION, MemoryConsolidationEngine, MemoryConsolidationStore, mergeGraphExtraction } from '../infra/memory/index.js';
import type { MemoryEntityRecord, MemoryEpisodeRecord, MemoryRawMessage, MemoryRelationRecord } from '../infra/memory/types.js';
import { WorkspaceManager, toSafeScopeKey } from '../infra/sandbox/workspace.js';
import type { OneBotClient } from '../onebot/client.js';
import { parseMessageContent, type QQInbound } from '../onebot/protocol.js';

const scope = '765432109';
const runId = `scope:${scope}`;
const peerScope = '765432108';
const first = '1734502719';
const second = '1960683845';
const bot = '1744053046';
const msgA = '-1989764801';
const msgB = '1989764802';
const ts = Date.parse('2020-01-02T01:10:00+08:00');
const sensitive = [scope, peerScope, first, second, bot, msgA, msgB];
const numbers = '2026 4000 100';
const dirtyText = `群 ${scope}/${peerScope} 编号 ${first}/${second} bot ${bot} 原话 ${msgA}/${msgB} ${numbers}`;

function assertHidden(payload: unknown): void {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  for (const id of sensitive) assert.equal(text.includes(id), false, `found sensitive ID ${id}`);
}

function raw(msgId: string, senderId: string, senderName: string, content: string, time = ts, replyTo: string | null = null): MemoryRawMessage {
  return { msg_id: msgId, sender_id: senderId, sender_name: senderName, content, timestamp: time, reply_to: replyTo };
}

function seed(store: MemoryConsolidationStore, messages: readonly MemoryRawMessage[], mode: 'mock' | 'gateway' = 'mock') {
  store.createDataset({ datasetId: runId, name: '测试群', sourceType: 'live_scope', sourceRef: scope, messages });
  const run = store.ensureScopeRun({ scopeId: scope, datasetId: runId, mode, model: 'test-model',
    embeddingModel: mode === 'mock' ? 'local-bigram-128d' : 'remote-embedding', promptVersion: MEMORY_PROMPT_VERSION,
    windowStrategy: 'count', windowSize: messages.length, silenceGapMs: 60_000 });
  assert.equal(run.run.runId, runId);
  store.appendPendingBatches(runId, runId, { strategy: 'count', windowSize: messages.length });
}

function person(entityId: string, name: string, aliases: readonly string[], evidenceIds: readonly string[], externalId?: string): MemoryEntityRecord {
  return { entityId, runId, canonicalName: name, entityType: 'Person', aliases, externalId,
    description: '群友', firstBatchId: 'batch-001', lastBatchId: 'batch-001', mentionCount: evidenceIds.length,
    evidenceIds, reason: '测试', updatedAt: new Date(ts).toISOString() };
}

function edge(relationId: string, source: string, target: string, evidenceIds: readonly string[], confidence = 0.9): MemoryRelationRecord {
  return { relationId, runId, sourceEntityId: source, targetEntityId: target, predicate: '讨论', confidence, weight: evidenceIds.length,
    evidenceIds, firstBatchId: 'batch-001', lastBatchId: 'batch-001', reason: '测试', updatedAt: new Date(ts).toISOString() };
}

function snapshots(store: MemoryConsolidationStore, id: string, name: string, count: number, evidenceId: string) {
  const insert = store.db.prepare('INSERT INTO memory_profile_snapshots VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  for (let i = 0; i < count; i += 1) insert.run(runId, id, name, `字段${i}`, `内容${i}`, 'batch-001', JSON.stringify([evidenceId]), new Date(ts + i).toISOString());
}

test('opaque handles persist across restart and ACP prompt sections, old workspace paths, and outbound text hide known IDs', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'susuro-opaque-'));
  const db = path.join(temp, 'memory.sqlite');
  const firstStore = new MemoryConsolidationStore(db);
  const firstMapper = new OpaqueIdMapper(scope, Number(bot), { persistence: firstStore });
  assert.equal(firstMapper.toUserRef(first), 'u1');
  assert.equal(firstMapper.toUserRef(second), 'u2');
  assert.equal(firstMapper.toUserRef('20'), 'u3');
  firstStore.close();
  const store = new MemoryConsolidationStore(db);
  try {
    const mapper = new OpaqueIdMapper(scope, Number(bot), { persistence: store });
    mapper.registerSensitiveGroupIds([peerScope]);
    assert.equal(mapper.toUserRef(second), 'u2');
    assert.equal(mapper.resolveUserId('u1'), Number(first));
    assert.equal(mapper.resolveUserId(first), undefined);
    assert.equal(store.listOpaqueUsers(scope).length, 3);
    assert.equal(mapper.sanitizeText(`何言(${first})(u1)`), '何言(u1)');
    assert.equal(mapper.sanitizeText(`16${first}0 ${numbers}`), `16${first}0 ${numbers}`);
    mapper.registerSensitiveUserIds(['36', '256', '2026', '4000']);
    assert.equal(mapper.sanitizeText('[03:44:20] 通常 20～40 字，戳一戳 0 次'), '[03:44:20] 通常 20～40 字，戳一戳 0 次');
    const archiveRef = mapper.toMsgRef('source-archive-msg');
    assert.equal(mapper.sanitizeText('原文 source-archive-msg.'), `原文 ${archiveRef}.`);

    const config = new ConfigService({ baseDir: temp, configPath: path.join(temp, 'config.toml'), env: {
      ONEBOT_URL: 'ws://127.0.0.1:3001/', QQ_BOT_ID: bot, QQ_GROUP_IDS: `${scope},${peerScope}`,
    } });
    const rootDir = config.get().sandbox.rootDir;
    const old = path.join(rootDir, toSafeScopeKey(scope), 'workspace');
    await mkdir(old, { recursive: true });
    await writeFile(path.join(old, 'notes.txt'), 'retained');
    const workspaces = new WorkspaceManager(() => config.get().sandbox);
    const [workspace, duplicate] = await Promise.all([workspaces.ensureWorkspace(scope), workspaces.ensureWorkspace(scope)]);
    assert.equal(workspace.workspaceDir, duplicate.workspaceDir);
    assert.equal(await readFile(path.join(workspace.workspaceDir, 'notes.txt'), 'utf8'), 'retained');
    await assert.rejects(stat(old), { code: 'ENOENT' });
    const salt = await stat(path.join(rootDir, '.scope-salt'));
    assert.equal(salt.size, 32);
    // Windows stat only models the read-only attribute, not POSIX owner/group access.
    if (process.platform !== 'win32') assert.equal(salt.mode & 0o777, 0o600);
    assert.equal(toSafeScopeKey(scope), `group_${scope}`);
    assertHidden(workspace.workspaceDir);
    assertHidden((await workspaces.ensureWorkspace(`private:${first}`)).workspaceDir);

    const parsed = parseMessageContent(dirtyText, Number(bot));
    const inbound: QQInbound = { ...parsed, kind: 'message', groupId: scope, userId: Number(first), botId: Number(bot),
      trust: 'NORMAL', ts, messageId: msgA, replyToMsgId: msgB };
    const context = new ContextBuffer(scope, Number(bot), { ...config.get().bridge, systemPrompt: dirtyText }, mapper);
    context.appendUser({ ...inbound, userId: Number(second), messageId: msgB, replyToMsgId: undefined }, `何言(${second})`);
    context.appendUser(inbound, `QQ:${first}`);
    const { prompt } = context.formatInboundPrompt(inbound, {
      fullSnapshot: true, groupPrompt: dirtyText, awarenessSection: dirtyText,
      memorySection: `何言(${second}) ${dirtyText}`, speakerLabel: `QQ:${first}`,
      audioContext: [{ transcript: dirtyText }],
      imageContext: [{ msg_ref: mapper.toMsgRef(msgA), status: 'ready', description: dirtyText }],
    });
    assertHidden(context.formatSystemPrompt(dirtyText));
    assertHidden(prompt);
    assert.ok(prompt.includes(`${mapper.toMsgRef(msgA)} 已识别，${mapper.sanitizeText(dirtyText)}`));
    assert.ok(prompt.includes(numbers));
    assertHidden(context.formatAsyncContinuation({ taskId: 'T1', outputText: dirtyText, triggerInbound: inbound, toolCalls: [], missedSinceDetach: [] }));

    const shortMessageRef = mapper.toMsgRef('-7');
    assert.equal(mapper.resolveMessageId(shortMessageRef), '-7');
    const firewall = new FirewallEngine(config, undefined, undefined, undefined,
      () => [...mapper.sensitiveIdentityIds(), ...mapper.sensitiveMessageIds()]);
    const dateAndPrice = '这批预计12月20日左右到货，256G售价13499元。18:20，端口4000，20～36字。';
    const plain = firewall.inspectOutbound({
      scopeId: scope, action: 'send_group_msg', text: dateAndPrice,
      segments: [{ type: 'text', data: { text: dateAndPrice } }], dryRun: true,
    });
    assert.equal(plain.action, 'allow');
    assert.equal(plain.segments?.[0]?.data.text, dateAndPrice);
    const explicitIds = firewall.inspectOutbound({
      scopeId: scope, action: 'send_group_msg', text: 'QQ:20、@36、[回复:-7]、{"msg_id":"-7"}', dryRun: true,
    });
    assert.equal(explicitIds.text, 'QQ:[已隐藏编号]、@[已隐藏编号]、[回复:[已隐藏编号]]、{"msg_id":"[已隐藏编号]"}');
    const result = firewall.inspectOutbound({ scopeId: scope, action: 'send_group_msg', text: dirtyText });
    assert.equal(result.action, 'redact');
    assertHidden(result.text);
    assert.ok(result.text.includes(numbers));
    assert.ok(firewall.getRecentDecisions(scope).some(record => record.rule === 'dlp_sensitive_identity'));
  } finally {
    store.close();
    await rm(temp, { recursive: true, force: true });
  }
});

for (const combined of [false, true]) {
  test(`memory ${combined ? 'combined' : 'staged'} model boundary translates evidence on repair and persists distinct people`, async () => {
    const store = new MemoryConsolidationStore(':memory:');
    try {
      const rows = [raw(msgA, first, `何言(${first})`, dirtyText, ts, msgB), raw(msgB, second, `何言 牛逼 -(${second})`, dirtyText, ts + 1)];
      seed(store, rows, 'gateway');
      snapshots(store, first, `何言(${first})`, 1, msgA);
      const engine = new MemoryConsolidationEngine(store);
      const profileDiff = { person_id: 'u1', person_name: '何言(u1)', field: '兴趣', op: 'add', new_value: '硬件', evidence_ids: ['m1'], reason: '自述' };
      const graph = { entities: [
        { canonical_name: '何言', entity_type: 'Person', person_id: 'u1', aliases: ['牢何', first, 'u1'], evidence_ids: ['m1'], reason: '发言' },
        { canonical_name: '何言', entity_type: 'Person', person_id: 'u2', aliases: [second], evidence_ids: ['m2'], reason: '同名发言' },
      ], relations: [] };
      let firstCompletion = true;
      const result = await engine.runSingleBatch(runId, undefined, {
        allowCombinedPass: combined,
        identity: { scopeId: scope, botId: Number(bot), groupIds: [Number(peerScope)], userIds: [] },
        embeddingAdapter: { async embed(texts) { assertHidden(texts); return texts.map(() => Float32Array.of(1, 0, 0)); } },
        chatAdapter: {
          async complete(request) {
            assertHidden(request);
            assert.ok(request.userPrompt.includes(numbers));
            assert.match(request.userPrompt, /\[m1\].*何言\(u1\).*msg=m2/u);
            const episodes = { episodes: [{ title: '硬件', summary: '讨论硬件', importance: 4, participants: ['何言'],
              evidence_ids: [firstCompletion ? msgA : 'm1'], reason: '有记录' }], discarded: [{ msg_id: 'm2', evidence_ids: ['m2'], reason: '测试' }] };
            const social = { profile_diffs: [profileDiff], slang_diffs: [] };
            firstCompletion = false;
            const output = combined ? { ...episodes, ...graph, ...social } : request.stage === 'episodes' ? episodes : request.stage === 'graph' ? graph : social;
            return { durationMs: 1, content: JSON.stringify(output) };
          },
        },
      });
      assert.equal(result.batch.status, 'completed');
      assert.deepEqual(store.queryEpisodesAndDiscarded(runId).episodes[0]?.evidenceIds, [msgA]);
      assert.equal(store.queryEpisodesAndDiscarded(runId).discarded[0]?.msgId, msgB);
      const people = store.queryGraph(runId).entities;
      assert.deepEqual(people.map(row => row.externalId).sort(), [first, second]);
      assert.deepEqual(people.find(row => row.externalId === first)?.aliases, ['牢何']);
      assert.equal(store.queryActiveSocial(runId).profileSnapshots.find(row => row.field === '兴趣')?.personId, first);
      assert.equal(store.queryActiveSocial(runId).profileSnapshots.find(row => row.field === '兴趣')?.personName, '何言');
      assert.equal(store.listTraces(runId).filter(row => row.parseStatus === 'repaired').length, 1);
    } finally {
      store.close();
    }
  });
}

test('semantic or exact name similarity cannot merge distinct external IDs', () => {
  const existing = person('entity-first', '何言', ['肥鸭'], [msgA], first);
  const graph = mergeGraphExtraction({
    runId, batchId: 'batch-002', existingEntities: [existing], existingRelations: [],
    extracted: { entities: [{
      canonical_name: '何言', entity_type: 'Person', person_id: second, aliases: ['肥鸭', second, 'u2'],
      description: '另一成员', evidence_ids: [msgB], reason: '同名',
    }], relations: [] },
    vectorCandidatesByName: new Map([['何言', [{ entityId: existing.entityId, score: 0.99 }]]]),
  });
  assert.deepEqual(graph.entities.map(row => row.externalId), [first, second]);
  assert.deepEqual(graph.entities[0]?.evidenceIds, [msgA]);
  assert.deepEqual(graph.entities[1]?.aliases, ['肥鸭']);
});

test('MCP returns exact full profiles, archive pages beyond 500, alias matches, and sanitized media and forwards', async () => {
  const store = new MemoryConsolidationStore(':memory:');
  const rows = [raw(msgB, second, '何言 牛逼 -', '另一个人', ts - 1000),
    ...Array.from({ length: 525 }, (_, i) => raw(i === 0 ? msgA : `archive-${i}`, first, i < 300 ? '旧名何言' : '何言',
      i < 2 ? `有一说一，[图片] [合并转发] ${dirtyText}` : `消息编号 ${i}`, ts + i * 1000, i === 0 ? msgB : null))];
  seed(store, rows);
  const engine = new MemoryConsolidationEngine(store);
  snapshots(store, first, `何言(${first})`, 28, msgA);
  snapshots(store, second, '何言 牛逼 -', 2, msgB);
  store.registerAudioMessage(scope, rows[1]!);
  store.saveGraphStage(runId, [person('one', '何言', ['牢何'], [msgA], first), person('two', '何言 牛逼 -', ['肥鸭'], [msgB], second),
    { ...person('project', 'Beacon', [], [msgA]), entityType: 'Project' }],
  [edge('one-project', 'one', 'project', [msgA]), edge('conflict', 'one', 'two', [msgA], 0.4)]);
  const episode = (id: string, evidence: string, name: string): Omit<MemoryEpisodeRecord, 'createdAt'> => ({
    id, title: name, runId, batchId: 'batch-001', summary: dirtyText, participants: ['同名'],
    startTs: ts, endTs: ts, importance: 5, evidenceIds: [evidence], reason: '测试',
  });
  store.saveEpisodesStage(runId, 'batch-001', [episode('own-episode', msgA, '当前成员参与'), episode('other-episode', msgB, '另一成员参与')], []);
  const context = new ChatContextStore({ botId: Number(bot), getManagedGroupIds: () => [Number(peerScope)], onebot: {
    async query() { return { messages: [
      { data: { user_id: first, nickname: `QQ:${first}`, content: [{ type: 'text', data: { text: dirtyText } }, { type: 'file', data: { name: `附件_${second}.txt` } }] } },
      { data: { user_id: second, nickname: `何言(${second})`, content: dirtyText } },
    ] }; },
  } as unknown as OneBotClient });
  context.setIdentityHooks({
    getOrCreateOpaqueUserRef: (scopeId, uid) => store.getOrCreateOpaqueUserRef(scopeId, uid),
    resolveOpaqueUserId: (scopeId, ref) => store.resolveOpaqueUserId(scopeId, ref),
    knownIds: scopeId => store.listDatasetIdentityIds(`scope:${scopeId}`),
  });
  const inbound = { ...parseMessageContent('[CQ:forward,id=fwd-test]', Number(bot)), kind: 'message', groupId: scope,
    userId: Number(first), botId: Number(bot), ts, trust: 'NORMAL', messageId: msgA } satisfies QQInbound;
  const { assetRefs, msgRef } = context.recordInbound(inbound, `QQ:${first}`);
  let enabled = true;
  const server = new ChatMcpServer(context, {
    canRecallMemory: value => enabled && value === scope,
    recallMemory: req => engine.recallForPrompt(runId, req, { mapper: context.getMapper(scope) }),
    getPersonMemoryHooks: () => ({
      enabled: value => enabled && value === scope,
      getPersonProfile: (_scope, uid, options) => ({
        identity: store.listPersonIdentityHints(runId).find(row => row.userId === uid),
        dossier: store.queryPersonDossier(runId, uid, { episodeLimit: options.includeEpisodes ? 8 : 0, relationLimit: options.includeRelations ? 16 : 0 }),
        stats: options.includeStats ? store.computePersonStats(runId, uid) : undefined,
        sampleMessages: options.sampleMessages ? store.searchArchiveMessages(runId, { userId: uid, limit: options.sampleMessages }).messages : [],
      }),
      listPersonIdentityHints: () => store.listPersonIdentityHints(runId),
      searchArchiveMessages: (_scope, options) => store.searchArchiveMessages(runId, options),
    }),
    canAccessAudio: () => true,
    getAudioHooks: () => ({ get: () => [{ status: 'ready', segmentIndex: 0, text: dirtyText }], async wait() {}, async download() { return undefined; } }),
    getImageHooks: () => ({ get: () => ({ status: 'ready', text: dirtyText }), async wait() {}, ingest() {}, forget() {} }),
    async sendSegments() { return { sent: false }; }, async sendForwardBundle() { return { sent: false }; }, async sendFile() { return { sent: false }; },
  });
  await server.start();
  try {
    const token = server.registerSession(scope);
    server.beginTurn(token, { actor: { scopeId: scope, userId: Number(first), displayName: '改后的名片' }, triggerInbound: inbound });
    const authorization = server.getMcpDeclaration(token).headers.find(row => row.name === 'Authorization')!.value;
    const invoke = async (name: string, args: Record<string, unknown> = {}, error = false) => {
      const response = await server.handleRpcEnvelope({ authorization, sessionToken: token,
        rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
      const result = (response.body as { result: { isError: boolean; content: Array<{ text: string }> } }).result;
      assert.equal(result.isError, error);
      assertHidden(result.content);
      return error ? result.content[0]!.text : JSON.parse(result.content[0]!.text);
    };
    const members = (await invoke('list_chat_members', { query: '何言' })).members;
    assert.equal(members.length, 2);
    assert.equal(new Set(members.map((row: { user_ref: string }) => row.user_ref)).size, 2);
    const alias = (await invoke('list_chat_members', { query: '牢何' })).members[0];
    assert.equal(alias.user_ref, 'u1');
    assert.equal(alias.archive_message_count, 525);
    const profile = await invoke('get_person_profile');
    assert.equal(profile.member.user_ref, 'u1');
    assert.match(profile.stats.first_message_time, /^2020-01-02T\d{2}:\d{2}:\d{2}\+08:00$/u);
    assert.match(profile.stats.last_message_time, /^2020-01-02T\d{2}:\d{2}:\d{2}\+08:00$/u);
    assert.equal(Object.keys(profile.profiles).length, 28);
    assert.equal(profile.stats.formats.images.count, 2);
    assert.equal(profile.stats.formats.voice.count, 1);
    assert.equal(profile.stats.formats.forwards.count, 2);
    assert.equal(profile.stats.lateNightRatio, 1);
    assert.equal(profile.stats.hourlyActivity.length, 24);
    assert.equal(profile.stats.peakHour, 1);
    assert.deepEqual(profile.stats.interactions, [{ target_user_ref: (await invoke('list_chat_members', { query: '肥鸭' })).members[0].user_ref, replyCount: 1 }]);
    assert.ok(profile.stats.frequentPhrases.some((phrase: { phrase: string }) => phrase.phrase === '有一说一'));
    assert.deepEqual(profile.episodes.map((row: { title: string }) => row.title), ['当前成员参与']);
    assert.equal(profile.relations[0].target.name, 'Beacon');
    assert.equal(profile.sample_messages.length, 8);
    assert.match(await invoke('get_person_profile', { sample_messages: 31 }, true), /sample_messages.*0～30/u);
    const search = { source: 'archive', after_date: '2020-01-02T01:00:00+08:00', before_date: '2020-01-02T02:00:00+08:00' };
    const limitError = await invoke('search_chat_messages', { ...search, limit: 100 }, true);
    assert.match(limitError, /limit.*1～50.*整数.*next_offset.*offset/u);
    const page = await invoke('search_chat_messages', { ...search, limit: 50 });
    assert.equal(page.count, 50);
    assert.equal(page.next_offset, 50);
    const next = await invoke('search_chat_messages', { ...search, limit: 1, offset: page.next_offset });
    assert.equal(next.count, 1);
    assert.equal(next.next_offset, 51);
    assert.match(await invoke('search_chat_messages', { ...search, offset: -1 }, true), /offset.*0～9007199254740991/u);
    const archived = await invoke('search_chat_messages', { source: 'archive', user_ref: 'u1', offset: 500, limit: 10,
      after_date: '2020-01-02', before_date: '2020-01-03' });
    assert.equal(archived.total, 525);
    assert.equal(archived.next_offset, 510);
    assert.equal(archived.messages.length, 10);
    assert.ok(archived.messages.every((row: { user_ref: string; msg_ref: string }) => row.user_ref === 'u1' && /^m\d+$/.test(row.msg_ref)));
    const recalled = await invoke('recall_memory', { user_ref: 'u1', focus: 'profile' });
    assert.equal(recalled.hitCount, 24);
    const automatic = await engine.recallForPrompt(runId, { query: '最近如何', senderName: '全新名片', senderId: first });
    assert.match(automatic.formattedSection, /何言\(u1\).*字段/u);
    assertHidden(automatic.formattedSection);

    const forward = await invoke('read_chat_asset', { asset_ref: assetRefs[0] });
    assert.equal(forward.messages[0].speaker, 'u1');
    assert.ok(forward.messages[0].text.includes(numbers));
    const media = await invoke('get_media_description', { msg_ref: msgRef });
    assert.ok(media.image.description.includes(numbers));
    assert.ok(media.audio[0].transcript.includes(numbers));
    await invoke('get_chat_message', { msg_ref: msgRef });
    await invoke('search_chat_messages', { source: 'archive', user_ref: first }, true);
    enabled = false;
    await invoke('get_person_profile', {}, true);
    await invoke('search_chat_messages', { source: 'archive' }, true);
  } finally {
    await server.stop();
    store.close();
  }
});

test('dry-run and failed embedding leave the graph intact, then one cleanup splits the source and rebuilds vector rows', async () => {
  const store = new MemoryConsolidationStore(':memory:');
  try {
    const unassigned = 'third-party';
    seed(store, [raw(msgA, first, '何言', '自述'), raw(msgB, second, '何言 牛逼 -', '自述', ts + 1), raw(unassigned, '1459355761', '路人', '牢何说过这件事')], 'gateway');
    snapshots(store, first, `何言(${first})`, 1, msgA);
    const source = person('ent-old', `何言(${first})`, [first, second, 'u2', '何言 牛逼 -', '牢何', '归属不明'], [msgA, msgB, unassigned]);
    const destination = { ...person('project', '项目', [second], [msgA]), entityType: 'Project' as const };
    store.saveGraphStage(runId, [source, destination], [edge('rel-old', source.entityId, destination.entityId, [msgA, msgB, unassigned])]);
    for (const entity of [source, destination]) store.vectorIndex.upsert(runId, 'entity', entity.entityId, Float32Array.of(1, 0, 0), entity.canonicalName);

    const preview = (await store.sanitizeMemoryIdentities({ dryRun: true }))[0]!;
    assert.equal(preview.splitPeople, 1);
    assert.equal(preview.removedIdAliases, 4);
    assert.equal(preview.profileNames, 1);
    assert.equal(preview.unassignedEntityEvidence, 1);
    assert.equal(preview.unassignedRelationEvidence, 1);
    const snapshot = store.queryGraph(runId);
    await assert.rejects(store.sanitizeMemoryIdentities({ async embed() { throw new Error('offline'); } }), /offline/);
    assert.deepEqual(store.queryGraph(runId), snapshot);

    const executed = await store.sanitizeMemoryIdentities({ async embed({ model, texts }) {
      assert.equal(model, 'remote-embedding');
      assertHidden(texts);
      return texts.map(text => localDeterministicEmbed(text, 3));
    } });
    assert.deepEqual(executed, [preview]);
    const graph = store.queryGraph(runId);
    for (const [uid, messageId] of [[first, msgA], [second, msgB]]) {
      const node = graph.entities.find(row => row.externalId === uid);
      assert.ok(node);
      assert.deepEqual(node.evidenceIds, [messageId]);
      assert.deepEqual(graph.relations.find(row => row.sourceEntityId === node.entityId)?.evidenceIds, [messageId]);
      assert.equal(store.db.prepare("SELECT dims FROM memory_vectors WHERE run_id = ? AND kind = 'entity' AND item_id = ?").get(runId, node.entityId)?.dims, 3);
    }
    assert.equal(store.queryActiveSocial(runId).profileSnapshots[0]?.personName, '何言');
    assert.equal(store.db.prepare('SELECT count(*) AS count FROM memory_identity_cleanup_archive').get()?.count, 2);
    store.db.prepare('UPDATE memory_profile_snapshots SET value = ?, evidence_ids_json = ? WHERE run_id = ? AND person_id = ?')
      .run('群友称其为牢何', JSON.stringify([unassigned]), runId, first);
    await store.sanitizeMemoryIdentities({ async embed({ texts }) { return texts.map(text => localDeterministicEmbed(text, 3)); } });
    const repaired = store.queryGraph(runId);
    assert.ok(repaired.entities.find(row => row.externalId === first)?.aliases.includes('牢何'));
    assert.ok(!repaired.entities.some(row => row.aliases.includes('归属不明')));
    assert.ok(!repaired.entities.find(row => row.externalId === second)?.aliases.includes('牢何'));
    const after = (await store.sanitizeMemoryIdentities())[0]!;
    assert.equal(after.removedIdAliases + after.splitPeople + after.profileNames + after.vectorsRebuilt, 0);
    assert.deepEqual(store.queryGraph(runId), repaired);
  } finally {
    store.close();
  }
});
