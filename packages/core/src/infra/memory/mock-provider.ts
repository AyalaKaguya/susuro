import type {
  EpisodesStageOutput,
  GraphStageOutput,
  MemoryEntityType,
  MemoryProfileSnapshotRecord,
  MemoryRawMessage,
  MemorySlangEntryRecord,
  SocialStageOutput,
} from './types.js';

export interface MockStageCallResult<T> {
  readonly output: T;
  readonly rawResponse: string;
  readonly durationMs: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
}

const NOISE_PATTERNS: readonly { readonly category: string; readonly re: RegExp; readonly reason: string }[] = [
  { category: 'meme', re: /^(?:\[图片\]|\[动画表情\]|(?:\[表情:[^\]]+\]\s*)+|哈哈+\s*(?:\[表情:[^\]]+\])?|笑死|666\s*(?:\[表情:[^\]]+\])?)$/u, reason: '纯表情包、截图占位或无语义情绪附和' },
  { category: 'repeat', re: /^(?:\+?1|＋1|确实|收到|好滴|好的|嗯嗯)$/u, reason: '纯复读或简短确认应答，无独立信息增量' },
];

const KNOWN_TOPICS: readonly { readonly label: string; readonly entityType: MemoryEntityType; readonly patterns: readonly RegExp[]; readonly desc: string }[] = [
  { label: 'Susuro', entityType: 'Project', patterns: [/susuro/iu, /网关/u, /防火墙/u, /\/models/iu], desc: 'Susuro 群聊助手与控制台系统' },
  { label: 'Memory Lab', entityType: 'Project', patterns: [/memory\s*lab/iu, /图谱\s*diff/iu, /记忆/u], desc: 'Susuro 记忆梳理与测试回放模块' },
  { label: 'sqlite-vec', entityType: 'Concept', patterns: [/sqlite-?vec/iu, /向量/u, /余弦/u], desc: '嵌入式 SQLite 向量检索扩展' },
  { label: 'Node 24 / SQLite', entityType: 'Concept', patterns: [/node\s*24/iu, /node:sqlite/iu, /wal/iu], desc: 'Node 24 内置 SQLite WAL 持久化底座' },
  { label: 'Rust', entityType: 'Concept', patterns: [/\brust\b/iu, /借用检查/u], desc: 'Rust 工具链与编程语言学习' },
  { label: 'Mac Studio', entityType: 'Concept', patterns: [/mac\s*studio/iu, /m3\s*ultra/iu, /统一内存/u], desc: 'Apple Mac Studio 桌面工作站硬件' },
  { label: 'RTX 4090', entityType: 'Concept', patterns: [/4090/u], desc: 'RTX 4090 独立显卡工作站' },
  { label: '西溪湿地咖啡馆', entityType: 'Place', patterns: [/西溪湿地/u], desc: '群友约定线下碰头原型图的咖啡馆' },
  { label: '文一路海底捞', entityType: 'Event', patterns: [/海底捞/u, /聚餐/u, /潮汕牛肉火锅/u], desc: '团队研发与产品聚餐活动' },
  { label: '腾讯云广州节点', entityType: 'Project', patterns: [/广州节点/u, /ssl/iu], desc: '线上部署与 SSL 证书运维节点' },
];

const KNOWN_SLANG: readonly {
  readonly term: string;
  readonly meaning: string;
  readonly pattern: RegExp;
  readonly reason: string;
}[] = [
  { term: '非常优雅', meaning: '多用于反讽代码冗余、临时硬编码或勉强能跑（偶尔在强调好设计时声明非反话）', pattern: /非常优雅/u, reason: '群内高频出现的反讽/自嘲表达，需结合上下文区分正反语义' },
  { term: '发车', meaning: '指开始执行重要任务、正式上线代码或发起线下/线上组局拼单（非字面驾车）', pattern: /发车/u, reason: '高频将技术启动和组局统一称为“发车”' },
  { term: '赛博电子榨菜', meaning: '指摸鱼或吃饭时用来下饭的固定技术视频/博客音频内容', pattern: /赛博电子榨菜/u, reason: '群成员分享饮品时明确使用该群内梗' },
  { term: '上强度', meaning: '指施加高并发压测、严苛验收标准或密集需求压力', pattern: /上强度/u, reason: '用于描述测试压测或工作量加码的场景化黑话' },
];

const GENERIC_ASCII_STOP = new Set([
  'http', 'https', 'com', 'cn', 'www', 'true', 'false', 'null', 'json', 'msg',
  'reply', 'image', 'img', 'file', 'bot', 'onebot', 'group', 'user',
]);

function detectNoise(msg: MemoryRawMessage, prevContent?: string): { readonly category: string; readonly reason: string } | null {
  const trimmed = msg.content.trim();
  for (const pat of NOISE_PATTERNS) {
    if (pat.re.test(trimmed)) {
      return { category: pat.category, reason: pat.reason };
    }
  }
  if (prevContent && trimmed.length <= 8 && trimmed === prevContent.trim()) {
    return { category: 'repeat', reason: '与上一条发言内容完全重复的简短消息' };
  }
  if (trimmed.length <= 2 && !/[\u4e00-\u9fa5a-zA-Z]/u.test(trimmed)) {
    return { category: 'flood', reason: '仅含标点或数字，无有效上下文语义' };
  }
  return null;
}

function summarizeTitle(msgs: readonly MemoryRawMessage[]): string {
  const joined = msgs.map(m => m.content).join(' ');
  const matched = KNOWN_TOPICS.filter(t => t.patterns.some(p => p.test(joined))).map(t => t.label);
  if (matched.length > 0) {
    return `${matched.slice(0, 2).join(' & ')} 讨论`;
  }
  const lead = msgs.find(m => m.content.trim().length >= 8) ?? msgs[0]!;
  const clean = lead.content.replace(/\[[^\]]+\]/gu, '').trim().slice(0, 24);
  return clean ? `${lead.sender_name}：${clean}${lead.content.length > 24 ? '…' : ''}` : '群聊日常话题讨论';
}

export function runMockEpisodesStage(batchId: string, messages: readonly MemoryRawMessage[]): MockStageCallResult<EpisodesStageOutput> {
  const start = Date.now();
  const discarded: EpisodesStageOutput['discarded'] = [];
  const signalMsgs: MemoryRawMessage[] = [];

  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!;
    const prev = i > 0 ? messages[i - 1]!.content : undefined;
    const noise = detectNoise(m, prev);
    if (noise) {
      discarded.push({
        msg_id: m.msg_id,
        category: noise.category,
        evidence_ids: [m.msg_id],
        reason: noise.reason,
      });
    } else {
      signalMsgs.push(m);
    }
  }

  // Group signal messages into coherent episodes by reply linkage & topic similarity/time gap
  const msgById = new Map(signalMsgs.map(m => [m.msg_id, m]));
  const topicBuckets: MemoryRawMessage[][] = [];

  const topicTag = (text: string): string => {
    const tags: string[] = [];
    for (const t of KNOWN_TOPICS) {
      if (t.patterns.some(p => p.test(text))) tags.push(t.label);
    }
    if (/离职|涨薪|休整/u.test(text)) tags.push('职业状态');
    if (/布偶猫|猫图|年糕/u.test(text)) tags.push('宠物');
    if (/火锅|沙县|红烧肉|日料|冰美式/u.test(text)) tags.push('饮食闲聊');
    return tags[0] ?? 'general';
  };

  const bucketByTag = new Map<string, MemoryRawMessage[]>();
  for (const msg of signalMsgs) {
    let tag = topicTag(msg.content);
    if (tag === 'general' && msg.reply_to && msgById.has(msg.reply_to)) {
      tag = topicTag(msgById.get(msg.reply_to)!.content);
    }
    if (tag === 'general') {
      const list = bucketByTag.get('general') ?? [];
      const last = list[list.length - 1];
      if (last && msg.timestamp - last.timestamp > 8 * 60_000 && list.length >= 3) {
        topicBuckets.push([...list]);
        list.length = 0;
      }
      list.push(msg);
      bucketByTag.set('general', list);
      continue;
    }
    const list = bucketByTag.get(tag) ?? [];
    list.push(msg);
    bucketByTag.set(tag, list);
  }

  for (const [tag, list] of bucketByTag.entries()) {
    if (list.length === 0) continue;
    if (tag !== 'general') {
      topicBuckets.push(list);
    } else if (list.length > 0) {
      topicBuckets.push(list);
    }
  }

  topicBuckets.sort((a, b) => a[0]!.timestamp - b[0]!.timestamp);

  const episodes: EpisodesStageOutput['episodes'] = topicBuckets.map(group => {
    const joined = group.map(g => g.content).join(' ');
    const highSignal = /涨薪|离职|下单|确定|定在|重构|基准测试|完成/u.test(joined);
    const participants = [...new Set(group.map(g => g.sender_name))];
    const snippets = group.slice(0, 3).map(g => `${g.sender_name}提到「${g.content.slice(0, 36)}${g.content.length > 36 ? '…' : ''}」`);
    return {
      title: summarizeTitle(group),
      summary: `${participants.join('、')}围绕相关话题展开讨论：${snippets.join('；')}。`,
      participants,
      start_ts: group[0]!.timestamp,
      end_ts: group[group.length - 1]!.timestamp,
      importance: highSignal ? 5 : group.length >= 3 ? 4 : 3,
      evidence_ids: group.map(g => g.msg_id),
      reason: `${batchId} 内共有 ${group.length} 条围绕该议题的高信号消息，参与者包含 ${participants.join('、')}。`,
    };
  });

  if (episodes.length === 0 && messages.length > 0) {
    const first = messages[0]!;
    episodes.push({
      title: '零散群聊片段',
      summary: `记录 ${messages.length} 条群聊互动与在场情况。`,
      participants: [...new Set(messages.map(m => m.sender_name))],
      start_ts: first.timestamp,
      end_ts: messages[messages.length - 1]!.timestamp,
      importance: 2,
      evidence_ids: [first.msg_id],
      reason: '本批大部分为简短互动，保留代表消息以维持上下文连续性。',
    });
  }

  const output: EpisodesStageOutput = { episodes, discarded };
  const rawResponse = JSON.stringify(output, null, 2);
  const promptTokens = 280 + messages.length * 24;
  const completionTokens = Math.ceil(rawResponse.length / 3);
  return {
    output,
    rawResponse,
    durationMs: Math.max(12, Date.now() - start + 18),
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
  };
}

export function runMockGraphStage(
  batchId: string,
  messages: readonly MemoryRawMessage[],
  episodesStage: EpisodesStageOutput,
): MockStageCallResult<GraphStageOutput> {
  const start = Date.now();
  const validSet = new Set(messages.map(m => m.msg_id));
  const discardedSet = new Set(episodesStage.discarded.map(d => d.msg_id));
  const activeMessages = messages.filter(m => !discardedSet.has(m.msg_id));
  const pool = activeMessages.length > 0 ? activeMessages : messages;

  // Group speakers by sender_id so alias names (老K / Kevin / K总) naturally merge
  const personBySenderId = new Map<string, { names: string[]; msgIds: string[] }>();
  for (const m of pool) {
    const entry = personBySenderId.get(m.sender_id) ?? { names: [], msgIds: [] };
    if (!entry.names.includes(m.sender_name)) entry.names.push(m.sender_name);
    entry.msgIds.push(m.msg_id);
    personBySenderId.set(m.sender_id, entry);
  }

  const entities: GraphStageOutput['entities'] = [];
  const primaryNameForSender = new Map<string, string>();

  for (const [senderId, info] of personBySenderId.entries()) {
    // Prefer longest/most canonical display name or known canonical name
    const canonical = info.names.find(n => n === '老K' || n === '阿哲') ?? info.names[0]!;
    primaryNameForSender.set(senderId, canonical);
    const aliases = [...info.names.filter(n => n !== canonical)];
    if (/k总|kevin/iu.test(info.names.join(' '))) {
      for (const a of ['老K', 'Kevin', 'K总']) {
        if (a !== canonical && !aliases.includes(a)) aliases.push(a);
      }
    }
    if (/哲/u.test(info.names.join(' '))) {
      for (const a of ['阿哲', '哲哥']) {
        if (a !== canonical && !aliases.includes(a)) aliases.push(a);
      }
    }
    entities.push({
      canonical_name: canonical,
      entity_type: 'Person',
      aliases,
      description: `群聊成员（sender_id=${senderId}）`,
      evidence_ids: info.msgIds.slice(0, 5),
      reason: `成员 ${canonical} 在 ${batchId} 发言 ${info.msgIds.length} 次（含别名 ${aliases.join(' / ') || '无'}）。`,
    });
  }

  const detectedTopicEntities = new Map<string, { type: MemoryEntityType; desc: string; evidenceIds: string[] }>();
  for (const m of pool) {
    for (const topic of KNOWN_TOPICS) {
      if (topic.patterns.some(p => p.test(m.content))) {
        const entry = detectedTopicEntities.get(topic.label) ?? {
          type: topic.entityType,
          desc: topic.desc,
          evidenceIds: [],
        };
        entry.evidenceIds.push(m.msg_id);
        detectedTopicEntities.set(topic.label, entry);
      }
    }

    // Also pick up capitalized technical terms for arbitrary real QQ chat history!
    const asciiMatches = m.content.match(/\b[A-Za-z][A-Za-z0-9_.-]{2,20}\b/gu) ?? [];
    for (const tok of asciiMatches) {
      if (GENERIC_ASCII_STOP.has(tok.toLowerCase())) continue;
      if (!/[A-Z]/u.test(tok) && tok.length < 5) continue;
      if (entities.some(e => e.canonical_name.toLowerCase() === tok.toLowerCase())) continue;
      const entry = detectedTopicEntities.get(tok) ?? {
        type: 'Concept',
        desc: `群聊提及的技术/产品概念 "${tok}"`,
        evidenceIds: [],
      };
      entry.evidenceIds.push(m.msg_id);
      detectedTopicEntities.set(tok, entry);
    }
  }

  for (const [name, info] of detectedTopicEntities.entries()) {
    entities.push({
      canonical_name: name,
      entity_type: info.type,
      aliases: [],
      description: info.desc,
      evidence_ids: [...new Set(info.evidenceIds)].slice(0, 6),
      reason: `实体 "${name}" 在本批消息中被明确提及 ${info.evidenceIds.length} 次。`,
    });
  }

  const relations: GraphStageOutput['relations'] = [];
  const topicEntries = [...detectedTopicEntities.entries()];
  for (const m of pool) {
    const actor = primaryNameForSender.get(m.sender_id) ?? m.sender_name;
    for (const [topicName] of topicEntries) {
      const topicMeta = KNOWN_TOPICS.find(t => t.label === topicName);
      const matched = topicMeta
        ? topicMeta.patterns.some(p => p.test(m.content))
        : new RegExp(`\\b${topicName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\b`, 'iu').test(m.content);
      if (!matched || !validSet.has(m.msg_id)) continue;

      let predicate = '关注/讨论';
      let confidence = 0.72;
      if (/下单|购买|买/u.test(m.content) && !/不买|绝不|不碰/u.test(m.content)) {
        predicate = '下单/采用';
        confidence = 0.92;
      } else if (/不买|智商税|不碰/u.test(m.content)) {
        predicate = '排斥/观望';
        confidence = 0.85;
      } else if (/负责|迁到|重做|重构|合入|联调/u.test(m.content)) {
        predicate = '开发/维护';
        confidence = 0.91;
      } else if (/压测|上强度|盯/u.test(m.content)) {
        predicate = '压测/运维';
        confidence = 0.86;
      } else if (/见|去吃|聚餐|定在/u.test(m.content)) {
        predicate = '计划前往';
        confidence = 0.84;
      }

      relations.push({
        source: actor,
        predicate,
        target: topicName,
        confidence,
        evidence_ids: [m.msg_id],
        reason: `${actor} 在 ${m.msg_id} 中明确表达与 ${topicName} 的「${predicate}」关联。`,
      });
    }

    if (m.reply_to && validSet.has(m.reply_to)) {
      const targetMsg = messages.find(x => x.msg_id === m.reply_to);
      if (targetMsg && targetMsg.sender_id !== m.sender_id) {
        const targetActor = primaryNameForSender.get(targetMsg.sender_id) ?? targetMsg.sender_name;
        relations.push({
          source: actor,
          predicate: '高频互动',
          target: targetActor,
          confidence: 0.68,
          evidence_ids: [m.reply_to, m.msg_id],
          reason: `${actor} 回复了 ${targetActor} 的消息，体现直接对话协作。`,
        });
      }
    }
  }

  const output: GraphStageOutput = {
    entities: entities.slice(0, 24),
    relations: relations.slice(0, 32),
  };
  const rawResponse = JSON.stringify(output, null, 2);
  const promptTokens = 360 + pool.length * 26;
  const completionTokens = Math.ceil(rawResponse.length / 3);
  return {
    output,
    rawResponse,
    durationMs: Math.max(15, Date.now() - start + 24),
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
  };
}

export function runMockSocialStage(
  batchId: string,
  messages: readonly MemoryRawMessage[],
  currentProfiles: readonly MemoryProfileSnapshotRecord[],
  currentSlang: readonly MemorySlangEntryRecord[],
): MockStageCallResult<SocialStageOutput> {
  const start = Date.now();
  const profileDiffs: SocialStageOutput['profile_diffs'] = [];
  const slangDiffs: SocialStageOutput['slang_diffs'] = [];
  const findSnapshot = (personId: string, field: string) =>
    currentProfiles.find(p => p.personId === personId && p.field === field);

  for (const m of messages) {
    const text = m.content;
    if (/4090.*不买\s*Mac\s*Studio|绝对不碰\s*Mac\s*Studio/iu.test(text)) {
      const prev = findSnapshot(m.sender_id, '硬件立场');
      profileDiffs.push({
        person_id: m.sender_id,
        person_name: m.sender_name,
        field: '硬件立场',
        op: prev ? 'update' : 'add',
        old_value: prev?.value ?? null,
        new_value: '坚持 4090 Linux 工作站，明确拒绝购买 Mac Studio',
        evidence_ids: [m.msg_id],
        reason: `${m.sender_name} 在群聊中公开表态坚持 4090 并称 Mac Studio 为智商税。`,
      });
    } else if (/下单.*Mac\s*Studio|M3\s*Ultra.*Mac\s*Studio/iu.test(text)) {
      const prev = findSnapshot(m.sender_id, '硬件立场');
      profileDiffs.push({
        person_id: m.sender_id,
        person_name: m.sender_name,
        field: '硬件立场',
        op: prev ? 'update' : 'add',
        old_value: prev?.value ?? null,
        new_value: '立场反转：已下单 M3 Ultra 顶配 Mac Studio，计划出掉 4090',
        evidence_ids: [m.msg_id],
        reason: `${m.sender_name} 自嘲打脸并确认下单 Mac Studio，较前期立场发生明显反转。`,
      });
    }

    if (/准备下个月提离职/u.test(text)) {
      const prev = findSnapshot(m.sender_id, '职业状态');
      profileDiffs.push({
        person_id: m.sender_id,
        person_name: m.sender_name,
        field: '职业状态',
        op: prev ? 'update' : 'add',
        old_value: prev?.value ?? null,
        new_value: '因需求高压打算下个月提离职回杭州休整三个月',
        evidence_ids: [m.msg_id],
        reason: `${m.sender_name} 明确表达近期焦虑与离职规划。`,
      });
    } else if (/涨薪\s*25%.*不离职/u.test(text)) {
      const prev = findSnapshot(m.sender_id, '职业状态');
      profileDiffs.push({
        person_id: m.sender_id,
        person_name: m.sender_name,
        field: '职业状态',
        op: prev ? 'update' : 'add',
        old_value: prev?.value ?? null,
        new_value: '留任并升任 Memory Lab 架构负责人（涨薪 25%，取消离职）',
        evidence_ids: [m.msg_id],
        reason: `${m.sender_name} 宣布与老板沟通后涨薪留任，直接推翻前期离职计划。`,
      });
    }

    if (/养了一只布偶猫叫“([^”]+)”/u.test(text)) {
      const cat = /叫“([^”]+)”/u.exec(text)?.[1] ?? '猫咪';
      const prev = findSnapshot(m.sender_id, '生活爱好');
      profileDiffs.push({
        person_id: m.sender_id,
        person_name: m.sender_name,
        field: '生活爱好',
        op: prev ? 'update' : 'add',
        old_value: prev?.value ?? null,
        new_value: `新养了一只布偶猫「${cat}」`,
        evidence_ids: [m.msg_id],
        reason: `${m.sender_name} 在闲聊中明确提到近期新养宠物细节。`,
      });
    }

    if (/还在跟借用检查器搏斗/u.test(text)) {
      const prev = findSnapshot(m.sender_id, '技术栈动态');
      profileDiffs.push({
        person_id: m.sender_id,
        person_name: m.sender_name,
        field: '技术栈动态',
        op: prev ? 'update' : 'add',
        old_value: prev?.value ?? null,
        new_value: '正在学习 Rust（与借用检查器磨合中）',
        evidence_ids: [m.msg_id],
        reason: `${m.sender_name} 回应提问说明正在学习 Rust。`,
      });
    }

    if (/迁到\s*Node\s*24|负责\s*Memory\s*Lab/iu.test(text) && !findSnapshot(m.sender_id, '核心职责')) {
      profileDiffs.push({
        person_id: m.sender_id,
        person_name: m.sender_name,
        field: '核心职责',
        op: 'add',
        old_value: null,
        new_value: text.includes('网关') ? '负责 Susuro 网关与基础设施架构' : '负责 Memory Lab 梳理架构联调',
        evidence_ids: [m.msg_id],
        reason: `${m.sender_name} 主动同步个人承担的核心工程职责。`,
      });
    }
  }

  // Fallback generic observation for real QQ history chats where domain-specific sample phrases don't match
  if (profileDiffs.length === 0 && messages.length > 0) {
    const counts = new Map<string, { name: string; count: number; sampleIds: string[]; sampleText: string }>();
    for (const m of messages) {
      if (m.content.trim().length < 4) continue;
      const cur = counts.get(m.sender_id) ?? { name: m.sender_name, count: 0, sampleIds: [], sampleText: m.content };
      cur.count += 1;
      if (cur.sampleIds.length < 3) cur.sampleIds.push(m.msg_id);
      if (m.content.length > cur.sampleText.length) cur.sampleText = m.content;
      counts.set(m.sender_id, cur);
    }
    const topSpeaker = [...counts.entries()].sort((a, b) => b[1].count - a[1].count)[0];
    if (topSpeaker) {
      const [pid, info] = topSpeaker;
      const prev = findSnapshot(pid, '活跃关注点');
      const nextVal = `${batchId} 期间发言 ${info.count} 条（关注：${info.sampleText.slice(0, 28)}）`;
      profileDiffs.push({
        person_id: pid,
        person_name: info.name,
        field: '活跃关注点',
        op: prev ? 'update' : 'add',
        old_value: prev?.value ?? null,
        new_value: nextVal,
        evidence_ids: info.sampleIds,
        reason: `Mock 引擎根据本批历史消息统计 ${info.name} 为最活跃成员之一。`,
      });
    }
  }

  // Slang extraction
  for (const s of KNOWN_SLANG) {
    const hits = messages.filter(m => s.pattern.test(m.content));
    if (hits.length === 0) continue;
    const existing = currentSlang.find(e => e.term === s.term);
    if (!existing) {
      slangDiffs.push({
        term: s.term,
        op: 'add',
        old_meaning: null,
        new_meaning: s.meaning,
        examples: hits.slice(0, 2).map(h => h.content.slice(0, 60)),
        evidence_ids: hits.map(h => h.msg_id),
        reason: s.reason,
      });
    } else if (hits.some(h => /特指|专门指|这次不是反话/u.test(h.content))) {
      slangDiffs.push({
        term: s.term,
        op: 'update',
        old_meaning: existing.meaning,
        new_meaning: `${s.meaning}（群员补充了明确使用边界与例证）`,
        examples: hits.slice(0, 2).map(h => h.content.slice(0, 60)),
        evidence_ids: hits.map(h => h.msg_id),
        reason: '群成员在本批进一步明确了该黑话的具体语境与触发边界。',
      });
    }
  }

  // Generic quoted slang discovery for real QQ history
  if (slangDiffs.length === 0) {
    for (const m of messages) {
      const quoted = /[「“]([^」”]{2,10})[」”]/u.exec(m.content)?.[1];
      if (!quoted) continue;
      if (currentSlang.some(e => e.term === quoted)) continue;
      slangDiffs.push({
        term: quoted,
        op: 'add',
        old_meaning: null,
        new_meaning: `群聊引号强调词汇（语境：${m.content.slice(0, 36)}）`,
        examples: [m.content.slice(0, 60)],
        evidence_ids: [m.msg_id],
        reason: '检测到成员在群聊中使用引号强调特定梗词或表达。',
      });
      break;
    }
  }

  const output: SocialStageOutput = { profile_diffs: profileDiffs, slang_diffs: slangDiffs };
  const rawResponse = JSON.stringify(output, null, 2);
  const promptTokens = 320 + messages.length * 20;
  const completionTokens = Math.ceil(rawResponse.length / 3);
  return {
    output,
    rawResponse,
    durationMs: Math.max(10, Date.now() - start + 21),
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
  };
}
