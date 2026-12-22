import { parseMessageContent, positiveId, type QQInbound } from '../../onebot/protocol.js';
import type { HumanlikeConfig } from '../config/schema.js';
import { createSeededRng } from './rng.js';

export type ChatTrigger = 'auto_reaction' | 'busy_reaction' | 'repeat' | 'repeat_break';

// Keep each choice stable across retries. Breaking a chain never depends on whether we joined.
export function drawChatTrigger(scope: string, id: string, event: ChatTrigger, percent: number) {
  return createSeededRng(JSON.stringify([scope, id, event]))() * 100 < percent;
}

const reactions: ReadonlyArray<[RegExp, string]> = [
  [/(?:我|本人|本猪)(?:又|也|可|就|真|真的|竟然|居然|不小心|是|个|只|了|太|好|大|小|一|头|像|怎么|这么|又双叒叕){0,6}(?:猪|笨蛋|笨比|睡过头|忘带钥匙|吃撑了|犯迷糊|蠢到家|笨死了)|^睡醒了又想睡[！!。]*$/u, '祝'],
  [/(?:生日快乐|今天我生日|过生日啦)/u, '蛋糕'],
  [/(?:终于|成功|我)(?:上岸了|考过了|过审了|毕业了|拿到\s*offer|拿到录取通知书|修好了)|喜提.{0,8}(?:冠军|第一名)/iu, '鼓掌'],
  [/(?:谢谢大家|多谢各位|谢谢大伙|感谢大佬|爱你们)/u, '比心'],
  [/(?:有瓜|大瓜|吃瓜|前排围观|后续来了|什么瓜)/u, '吃瓜'],
  [/(?:笑不活了|绷不住了|笑死我了|笑发财了|哈{4,})/u, '笑哭'],
  [/(?:我裂开了|又崩了|白干了|又翻车了|又寄了)/u, '裂开'],
  [/(?:太强了|这也能行|大佬牛|厉害了|^6{3,}$)/u, '666'],
];

export function suggestReaction(inbound: QQInbound): string | undefined {
  const text = inbound.directText.trim();
  if (inbound.kind !== 'message' || inbound.groupId.startsWith('private:') || inbound.userId === inbound.botId
    || !text || text.length > 100 || inbound.replyToMsgId || inbound.mentionedUserIds.length
    || inbound.segments.some(s => s.type !== 'text' && s.type !== 'face')
    || /(?:别贴|别闹|别开玩笑|别笑|不要贴|不舒服|难受|抑郁|去世|生病|住院|救命|自杀|报警|事故|丧事|受伤|分手|失业|失恋|https?:\/\/)/iu.test(text)) return;
  return reactions.find(([pattern]) => pattern.test(text))?.[1];
}

type RepeatSegment =
  | { type: 'text'; data: { text: string } }
  | { type: 'face'; data: { id: string } };

type MentionNameResolver = (scope: string, userId: number) => string | undefined;

type RepeatMessage = {
  key: string;
  text: string;
  segments?: readonly RepeatSegment[];
  imageRef?: string;
  stickerFile?: string;
};

export interface RepeatRun {
  readonly message: RepeatMessage;
  readonly senders: Set<number>;
  readonly ids: Set<string>;
  lastAt: number;
  count: number;
  qualified: boolean;
  delivery: 'none' | 'pending' | 'sent' | 'failed';
}

function isRepeatableText(text: string): boolean {
  return text.length > 0 && [...text].length <= 100 && !/(?:https?:\/\/|www\.|\[CQ:|@全体成员|^[/!！#]|\d{7,})/iu.test(text);
}

function repeatMessage(inbound: QQInbound, imageRef?: string, getMentionName?: MentionNameResolver): RepeatMessage | undefined {
  if (inbound.replyToMsgId || inbound.hasForward
    || inbound.socialLinks?.length || inbound.audios?.length || inbound.files?.length) return;
  if (inbound.imageCount) {
    // Placeholder text such as [图片] alone cannot establish image equality.
    const fileKey = inbound.images?.[0]?.file?.match(/^([a-f\d]{32})(?:\.\w+)?$/iu)?.[1];
    if (!isRepeatableText(inbound.text.trim()) || inbound.imageCount !== 1 || !imageRef || !fileKey
      || inbound.directText.trim() || inbound.faceIds.length || inbound.mentionedUserIds.length
      || inbound.segments.some(s => !['text', 'image', 'mface'].includes(s.type))) return;
    const sticker = inbound.segments.some(s => s.type === 'mface' || (s.type === 'image' && Number(s.data.sub_type) === 1));
    return sticker ? { key: 'sticker:' + fileKey.toLowerCase(), text: '[同一张表情包]', stickerFile: fileKey.toLowerCase() }
      : { key: 'image:' + fileKey.toLowerCase(), text: '[同一张图片]', imageRef };
  }
  const hasMentions = inbound.mentionedUserIds.length > 0;
  const hasFaces = inbound.faceIds.length > 0;
  if (!hasMentions && !hasFaces) {
    const text = inbound.text.trim();
    if (isRepeatableText(text) && inbound.segments.every(s => s.type === 'text')) {
      return { key: 'text:' + text, text, segments: [{ type: 'text', data: { text } }] };
    }
    return;
  }
  if (inbound.segments.length > 30) return;
  const segments: RepeatSegment[] = [];
  const unnamedMentions: number[] = [];
  for (const { type, data } of inbound.segments) {
    if (type === 'face' && /^\d{1,5}$/u.test(String(data.id))) {
      segments.push({ type, data: { id: String(data.id) } });
      continue;
    }
    let text: string;
    if (type === 'text' && typeof data.text === 'string') text = data.text;
    else if (type === 'at') {
      const userId = positiveId(data.qq);
      if (!userId) return;
      const name = getMentionName?.(inbound.groupId, userId)?.trim();
      if (!name) unnamedMentions.push(userId);
      text = `@${name || '群友'}`;
    } else return;

    // A copied mention and the rendered mention may have different text segment boundaries.
    const previous = segments.at(-1);
    if (previous?.type === 'text') previous.data.text += text;
    else segments.push({ type: 'text', data: { text } });
  }
  const text = hasMentions ? parseMessageContent(segments, inbound.botId).text : inbound.text.trim();
  if (!isRepeatableText(text)) return;
  const contentKey = hasFaces ? JSON.stringify(segments) : 'text:' + text;
  return {
    key: unnamedMentions.length ? JSON.stringify([contentKey, unnamedMentions]) : contentKey,
    text,
    segments: hasFaces ? segments : [{ type: 'text', data: { text } }],
  };
}

export class GroupChatTriggers {
  private readonly runs = new Map<string, RepeatRun>();
  private readonly lastReaction = new Map<string, number>();

  constructor(private readonly getMentionName?: MentionNameResolver) {}

  clear() {
    this.runs.clear();
    this.lastReaction.clear();
  }

  reset(scope: string, recalledId?: string) {
    if (!recalledId || this.runs.get(scope)?.ids.has(recalledId)) this.runs.delete(scope);
  }

  current(scope: string, run: RepeatRun) {
    return this.runs.get(scope) === run;
  }

  reaction(inbound: QQInbound, cfg: HumanlikeConfig, now = Date.now()) {
    const scope = inbound.groupId;
    if (!cfg.enabled || !inbound.messageId || now - (this.lastReaction.get(scope) ?? -Infinity) < cfg.autoReactionCooldownSeconds * 1000) return;
    const face = suggestReaction(inbound);
    if (!face || !drawChatTrigger(scope, inbound.messageId, 'auto_reaction', cfg.autoReactionPercent)) return;
    this.lastReaction.set(scope, now);
    return face;
  }

  observe(inbound: QQInbound, cfg: HumanlikeConfig, imageRef?: string): {
    repeated?: RepeatRun; join?: boolean; broken?: RepeatRun;
  } {
    const { groupId: scope, messageId: id, userId, ts } = inbound;
    if (inbound.kind === 'recall') { if (id) this.reset(scope, id); return {}; }
    if (inbound.kind !== 'message' || userId === inbound.botId || scope.startsWith('private:')) return {};
    if (!cfg.enabled || !id || (!cfg.repeatPercent && !cfg.repeatBreakPercent)) {
      this.reset(scope);
      return {};
    }
    const prev = this.runs.get(scope);
    const live = prev && ts >= prev.lastAt && ts - prev.lastAt <= cfg.repeatWindowSeconds * 1000 ? prev : undefined;
    if (live?.ids.has(id)) return {};
    const message = repeatMessage(inbound, imageRef, this.getMentionName);
    if (message && live && live.message.key === message.key) {
      live.lastAt = ts;
      live.count++;
      // Bound the live window even for a group that never stops repeating.
      if (live.ids.size >= 512) live.ids.delete(live.ids.values().next().value!);
      live.senders.add(userId);
      live.ids.add(id);
      if (live.qualified) return { repeated: live };
      if (live.count >= cfg.repeatThreshold && live.senders.size >= 2) {
        live.qualified = true;
        return { repeated: live, join: drawChatTrigger(scope, id, 'repeat', cfg.repeatPercent) };
      }
      return {};
    }
    if (message) {
      this.runs.set(scope, {
        message, count: 1, senders: new Set([userId]), ids: new Set([id]), lastAt: ts, qualified: false, delivery: 'none',
      });
    } else this.reset(scope);
    if (live?.qualified && drawChatTrigger(scope, id, 'repeat_break', cfg.repeatBreakPercent)) return { broken: live };
    return {};
  }
}
