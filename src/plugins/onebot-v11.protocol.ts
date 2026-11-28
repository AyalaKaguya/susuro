import type { QQConfig } from './qq-config.plugin.js';

export type RecordData = Record<string, unknown>;
export type QQSegment = { type: string; data: RecordData };
export type QQSendSegment = { type: 'text' | 'at' | 'reply' | 'face' | 'image'; data: Record<string, string> };

export type QQAction =
  | { action: 'send_group_msg'; params: { group_id: number; message: readonly QQSendSegment[] } }
  | { action: 'send_private_msg'; params: { user_id: number; message: readonly QQSendSegment[] } }
  | { action: 'send_group_forward_msg'; params: { group_id: number; messages: readonly ForwardNode[] } }
  | { action: 'send_private_forward_msg'; params: { user_id: number; messages: readonly ForwardNode[] } }
  | { action: 'upload_group_file'; params: { group_id: number; file: string; name: string } }
  | { action: 'upload_private_file'; params: { user_id: number; file: string; name: string } }
  | { action: 'set_msg_emoji_like'; params: { message_id: number; emoji_id: string } }
  | { action: 'send_poke' | 'group_poke'; params: { group_id: number; user_id: number } }
  | { action: 'delete_msg'; params: { message_id: number } };

type ForwardNode = { type: 'node'; data: { id: string } };

export interface QQInbound {
  kind: 'message' | 'recall' | 'poke';
  /** Decimal group ID, or private:<QQ ID> for a direct conversation. */
  groupId: string;
  userId: number;
  botId: number;
  messageId?: string;
  segments: readonly QQSegment[];
  text: string;
  directText: string;
  replyToMsgId?: string;
  mentionedUserIds: readonly number[];
  isAtBot: boolean;
  hasForward: boolean;
  imageCount: number;
  faceIds: readonly string[];
  ts: number;
  trust: 'HIGH' | 'NORMAL';
}

const maxSegments = 256;
const maxText = 4000;

export function asRecord(value: unknown): RecordData | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as RecordData;
}

export function numericId(value: unknown): number | undefined {
  if (typeof value === 'string' && /^-?(?:0|[1-9]\d{0,15})$/u.test(value)) value = Number(value);
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
}

export function positiveId(value: unknown): number | undefined {
  const id = numericId(value);
  if (id !== undefined && id > 0) return id;
}

function decodeCQ(value: string, parameter = false): string {
  const entities: Record<string, string> = { '&amp;': '&', '&#91;': '[', '&#93;': ']', '&#44;': ',' };
  return value.replace(parameter ? /&amp;|&#91;|&#93;|&#44;/gu : /&amp;|&#91;|&#93;/gu, match => entities[match]!);
}

function parseSegments(raw: unknown): QQSegment[] {
  if (Array.isArray(raw)) return raw.slice(0, maxSegments).flatMap(segment => {
    const entry = asRecord(segment);
    const data = asRecord(entry?.data);
    return typeof entry?.type === 'string' && data ? [{ type: entry.type, data }] : [];
  });
  if (typeof raw !== 'string') return [];
  const segments: QQSegment[] = [];
  let end = 0;
  for (const match of raw.matchAll(/\[CQ:([a-zA-Z][a-zA-Z0-9_]*)(?:,([^\]\r\n]*))?\]/gu)) {
    if (match.index > end) segments.push({ type: 'text', data: { text: decodeCQ(raw.slice(end, match.index)) } });
    const params = new Map<string, string>();
    for (const pair of (match[2] ?? '').split(',')) {
      const separator = pair.indexOf('=');
      if (separator > 0) params.set(pair.slice(0, separator), decodeCQ(pair.slice(separator + 1), true));
    }
    segments.push({ type: match[1]!, data: Object.fromEntries(params) });
    end = match.index + match[0].length;
    if (segments.length >= maxSegments) return segments.slice(0, maxSegments);
  }
  if (end < raw.length) segments.push({ type: 'text', data: { text: decodeCQ(raw.slice(end)) } });
  return segments;
}

function cleanText(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '')
    .replace(/\r\n?/gu, '\n').slice(0, maxText).trim();
}

export function normalizeOneBotEvent(event: RecordData, config: QQConfig): QQInbound | undefined {
  if (positiveId(event.self_id) !== config.botId) return;
  const userId = positiveId(event.user_id);
  if (!userId) return;

  const privateMessage = event.post_type === 'message' && event.message_type === 'private';
  const group = positiveId(event.group_id);
  if (privateMessage ? !config.privateEnabled : !group || !config.groupIds.includes(group)) return;

  const id = numericId(event.message_id);
  let kind: QQInbound['kind'];
  if (event.post_type === 'message' && (privateMessage || event.message_type === 'group')
    && userId !== config.botId && id !== undefined && id !== 0 && (Array.isArray(event.message) || typeof event.message === 'string')) {
    kind = 'message';
  } else if (event.post_type === 'notice' && event.notice_type === 'group_recall' && id !== undefined && id !== 0) {
    kind = 'recall';
  } else if (event.post_type === 'notice' && event.notice_type === 'notify' && event.sub_type === 'poke'
    && positiveId(event.target_id) === config.botId && userId !== config.botId) {
    kind = 'poke';
  } else return;

  const segments = kind === 'message' ? parseSegments(event.message) : [];
  const rendered: string[] = [];
  const direct: string[] = [];
  const mentions = new Set<number>();
  const faceIds: string[] = [];
  let replyToMsgId: string | undefined;
  let imageCount = 0;
  let hasForward = false;
  for (const { type, data } of segments) {
    if (type === 'text' && typeof data.text === 'string') {
      const content = data.text.slice(0, maxText);
      rendered.push(content);
      direct.push(content);
      continue;
    }
    direct.push(' ');
    switch (type) {
      case 'at': {
        const qq = positiveId(data.qq);
        if (qq) {
          mentions.add(qq);
          rendered.push(` @${qq} `);
        }
        break;
      }
      case 'reply': {
        const reply = numericId(data.id);
        if (reply) replyToMsgId ??= String(reply);
        rendered.push(' [引用] ');
        break;
      }
      case 'face': {
        const face = numericId(data.id);
        if (face !== undefined && face >= 0) {
          faceIds.push(String(face));
          rendered.push(` [表情:${face}] `);
        }
        break;
      }
      case 'image':
      case 'mface':
        imageCount++;
        rendered.push(type === 'image' ? ' [图片] ' : ' [商城表情] ');
        break;
      case 'forward':
      case 'node':
        hasForward = true;
        rendered.push(' [合并转发] ');
        break;
    }
  }
  const time = numericId(event.time);
  return {
    kind, groupId: privateMessage ? `private:${userId}` : String(group),
    botId: config.botId, userId, messageId: kind !== 'poke' ? String(id) : undefined,
    segments, text: kind === 'poke' ? '[戳了机器人]' : cleanText(rendered.join('')),
    directText: cleanText(direct.join('')), replyToMsgId, mentionedUserIds: [...mentions],
    isAtBot: mentions.has(config.botId), hasForward, imageCount, faceIds,
    ts: time !== undefined && time >= 0 && time <= Number.MAX_SAFE_INTEGER / 1000 ? time * 1000 : Date.now(),
    trust: typeof event.user_id === 'number' && config.highPrivilegeIds.includes(userId) ? 'HIGH' : 'NORMAL',
  };
}
