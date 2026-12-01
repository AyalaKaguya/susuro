import type {
  EpisodesStageOutput,
  MemoryEntityRecord,
  MemoryProfileSnapshotRecord,
  MemoryRawMessage,
  MemorySlangEntryRecord,
} from './types.js';

export const MEMORY_PROMPT_VERSION = 'v1';

function formatClock(ts: number): string {
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function compactQuote(text: string, maxLen = 220): string {
  const flat = text.replace(/\s+/gu, ' ').trim();
  if (flat.length <= maxLen) return flat;
  return `${flat.slice(0, maxLen)}…`;
}

export function formatMessagesForPrompt(
  messages: readonly MemoryRawMessage[],
  replyContextById?: Readonly<Record<string, MemoryRawMessage>>,
): string {
  const lookup = new Map<string, MemoryRawMessage>();
  if (replyContextById) {
    for (const [id, msg] of Object.entries(replyContextById)) {
      lookup.set(id, msg);
    }
  }
  for (const m of messages) {
    lookup.set(m.msg_id, m);
  }

  return messages
    .map(m => {
      let replyTag = '';
      let body = m.content;
      if (m.reply_to) {
        const quoted = lookup.get(m.reply_to);
        if (quoted) {
          replyTag = ` [引用回复 ${quoted.sender_name}(msg=${quoted.msg_id}): "${compactQuote(quoted.content)}"]`;
          body = body.replace(/^\s*\[引用\]\s*/u, '').trim() || body;
        } else {
          replyTag = ` reply_to=${m.reply_to}`;
        }
      }
      return `[${m.msg_id}] (${formatClock(m.timestamp)} | ts=${m.timestamp}) ${m.sender_name}(${m.sender_id})${replyTag}: ${body}`;
    })
    .join('\n');
}

export function buildEpisodesPrompt(
  batchId: string,
  messages: readonly MemoryRawMessage[],
  replyContextById?: Readonly<Record<string, MemoryRawMessage>>,
): {
  readonly systemPrompt: string;
  readonly userPrompt: string;
} {
  const systemPrompt = [
    '你是 MaiBot 风格的群聊记忆整理器（阶段 1：情景切分与噪音过滤）。',
    '请把杂乱的多人穿插群聊按真实话题聚合成若干独立 Episode，并显式列出被丢弃的纯灌水/复读/纯表情包噪音到 discarded，禁止静默丢弃消息。',
    '硬性约束：',
    '1. 只返回严格合法的 JSON 对象，不要附加 markdown 代码块或额外解释。',
    '2. 每条 Episode 和每条 Discarded 都必须包含非空 evidence_ids（只能引用本批次出现过的真实 msg_id）和 reason（决策依据）。',
    '3. importance 取值 1~5 整数（1=闲聊零散，3=日常有信息量，5=关键决策/重大状态变化）。',
    '4. 消息中的 [引用回复 ...] 与 [合并转发（...）] 仅作语义上下文理解参考，evidence_ids 必须且只能填写本批次行首方括号内的真实 msg_id。',
    '输出 Schema:',
    '{"episodes":[{"title":"string","summary":"string","participants":["string"],"start_ts":number,"end_ts":number,"importance":1..5,"evidence_ids":["msg_id"],"reason":"string"}],"discarded":[{"msg_id":"msg_id","category":"flood|meme|repeat|chatter","evidence_ids":["msg_id"],"reason":"string"}]}',
  ].join('\n');

  const userPrompt = [
    `批次: ${batchId}（共 ${messages.length} 条消息）`,
    '原始群聊流水：',
    formatMessagesForPrompt(messages, replyContextById),
  ].join('\n\n');

  return { systemPrompt, userPrompt };
}

export function buildGraphPrompt(input: {
  readonly batchId: string;
  readonly messages: readonly MemoryRawMessage[];
  readonly episodesStage: EpisodesStageOutput;
  readonly candidateEntities: readonly MemoryEntityRecord[];
  readonly replyContextById?: Readonly<Record<string, MemoryRawMessage>>;
}): { readonly systemPrompt: string; readonly userPrompt: string } {
  const systemPrompt = [
    '你是 LPMM / A_Memorix 风格的知识图谱抽取器（阶段 2：实体识别、别名对齐与三元组抽取）。',
    '任务：抽取高价值实体（Person / Project / Concept / Event / Place / Other）及关系三元组，过滤一次性琐碎寒暄。',
    '若候选已有实体与当前人物/概念指代同一对象，请优先沿用其 canonical_name 并把新称呼写入 aliases。',
    '硬性约束：',
    '1. 只返回严格合法的 JSON 对象。',
    '2. 每个实体和每条关系都必须包含非空 evidence_ids（本批真实 msg_id）与 reason。',
    '3. confidence 取值 0~1 小数。',
    '4. 消息中的 [引用回复 ...] 与 [合并转发（...）] 仅作语义上下文理解参考，evidence_ids 必须且只能填写本批次行首方括号内的真实 msg_id。',
    '输出 Schema:',
    '{"entities":[{"canonical_name":"string","entity_type":"Person|Project|Concept|Event|Place|Other","aliases":["string"],"description":"string","evidence_ids":["msg_id"],"reason":"string"}],"relations":[{"source":"entity_name","predicate":"string","target":"entity_name","confidence":0.8,"evidence_ids":["msg_id"],"reason":"string"}]}',
  ].join('\n');

  const candidateText = input.candidateEntities.length > 0
    ? input.candidateEntities
        .map(e => `- ${e.canonicalName} [${e.entityType}] aliases=[${e.aliases.join(', ')}] desc="${e.description}"`)
        .join('\n')
    : '（暂无历史候选实体）';

  const epSummary = input.episodesStage.episodes
    .map(ep => `- ${ep.title} (importance=${ep.importance}): ${ep.summary} [evidence=${ep.evidence_ids.join(',')}]`)
    .join('\n') || '（本批无有效情景）';

  const userPrompt = [
    `批次: ${input.batchId}`,
    '阶段1已识别情景摘要：\n' + epSummary,
    '向量召回的已有候选实体（用于别名对齐与去重）：\n' + candidateText,
    '本批原始群聊：\n' + formatMessagesForPrompt(input.messages, input.replyContextById),
  ].join('\n\n');

  return { systemPrompt, userPrompt };
}

export function buildSocialPrompt(input: {
  readonly batchId: string;
  readonly messages: readonly MemoryRawMessage[];
  readonly episodesStage: EpisodesStageOutput;
  readonly currentProfiles: readonly MemoryProfileSnapshotRecord[];
  readonly currentSlang: readonly MemorySlangEntryRecord[];
  readonly replyContextById?: Readonly<Record<string, MemoryRawMessage>>;
}): { readonly systemPrompt: string; readonly userPrompt: string } {
  const systemPrompt = [
    '你是社交画像与群黑话增量维护器（阶段 3：严格 Diff 模式）。',
    '任务：结合当前人物画像快照与群黑话词典，仅输出本批次新发现或发生变化的增量 Diff（add / update / remove）。',
    '特别注意：区分反话、玩笑吐槽与严肃事实，若旧观点在本批被推翻或立场反转（例如“不买”变为“已下单”），请使用 op="update" 并准确保留 old_value -> new_value。',
    '硬性约束：',
    '1. 只返回严格合法的 JSON 对象。',
    '2. 每条 profile_diffs 和 slang_diffs 都必须携带本批真实 evidence_ids 与 reason。',
    '3. 消息中的 [引用回复 ...] 与 [合并转发（...）] 仅作语义上下文理解参考，evidence_ids 必须且只能填写本批次行首方括号内的真实 msg_id。',
    '输出 Schema:',
    '{"profile_diffs":[{"person_id":"string","person_name":"string","field":"string","op":"add|update|remove","old_value":string|null,"new_value":string|null,"evidence_ids":["msg_id"],"reason":"string"}],"slang_diffs":[{"term":"string","op":"add|update|remove","old_meaning":string|null,"new_meaning":string|null,"examples":["string"],"evidence_ids":["msg_id"],"reason":"string"}]}',
  ].join('\n');

  const profileText = input.currentProfiles.length > 0
    ? input.currentProfiles.map(p => `- ${p.personName}(${p.personId}).${p.field} = ${p.value}`).join('\n')
    : '（暂无人物画像快照）';

  const slangText = input.currentSlang.length > 0
    ? input.currentSlang.map(s => `- "${s.term}": ${s.meaning}`).join('\n')
    : '（暂无群黑话词典）';

  const discardedIds = input.episodesStage.discarded.map(d => d.msg_id).join(', ') || '无';

  const userPrompt = [
    `批次: ${input.batchId}`,
    `已被阶段1标记为噪音的消息 ID: ${discardedIds}`,
    '当前人物画像快照：\n' + profileText,
    '当前群黑话词典：\n' + slangText,
    '本批原始群聊：\n' + formatMessagesForPrompt(input.messages, input.replyContextById),
  ].join('\n\n');

  return { systemPrompt, userPrompt };
}
