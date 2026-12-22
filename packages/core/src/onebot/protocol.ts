import { cardLinks, MAX_SOCIAL_LINKS, textLinks } from './social-links.js';
import type { QQConfig } from '../config.js';
import { faceIdToName } from './qq-faces.js';

export type RecordData = Record<string, unknown>;
export type QQSegment = { type: string; data: RecordData };
export type QQSendSegment = { type: 'text' | 'at' | 'reply' | 'face' | 'image' | 'record'; data: Record<string, string> };

export type QQSenderRole = 'owner' | 'admin' | 'member';

export interface QQSenderInfo {
  readonly nickname?: string;
  readonly card?: string;
  readonly role?: QQSenderRole;
}

export interface QQInboundImage {
  readonly url?: string;
  readonly file?: string;
  readonly summary?: string;
}

export interface QQInboundFile {
  readonly segmentIndex?: number;
  readonly mimeType?: string;
  readonly name?: string;
  readonly file?: string;
  readonly url?: string;
  readonly size?: number;
  readonly fileId?: string;
  readonly busid?: number;
}

export interface QQInboundForward {
  readonly id?: string;
}

export type QQInboundAudio = {
  readonly segmentIndex: number;
} & (
  | { readonly kind: 'record'; readonly file?: string; readonly url?: string }
  | { readonly kind: 'file'; readonly attachment: QQInboundFile }
);

export type ForwardNode =
  | { type: 'node'; data: { id: string } }
  | { type: 'node'; data: { user_id: string; nickname: string; content: readonly QQSendSegment[] } };

export type QQAction =
  | { action: 'send_custom_face'; params: { emoji_id: string } & ({ group_id: number } | { user_id: number }) }
  | { action: 'send_group_msg'; params: { group_id: number; message: readonly QQSendSegment[] } }
  | { action: 'send_private_msg'; params: { user_id: number; message: readonly QQSendSegment[] } }
  | { action: 'send_group_forward_msg'; params: { group_id: number; messages: readonly ForwardNode[] } }
  | { action: 'send_private_forward_msg'; params: { user_id: number; messages: readonly ForwardNode[] } }
  | { action: 'upload_group_file'; params: { group_id: number; file: string; name: string } }
  | { action: 'upload_private_file'; params: { user_id: number; file: string; name: string } }
  | { action: 'set_msg_emoji_like'; params: { message_id: number; emoji_id: string; set?: boolean } }
  | { action: 'send_poke' | 'group_poke'; params: { group_id: number; user_id: number } }
  | { action: 'delete_msg'; params: { message_id: number } };

export interface QQInbound {
  kind: 'message' | 'recall' | 'poke';
  /** Decimal group ID, or private:<QQ ID> for a direct conversation. */
  groupId: string;
  userId: number;
  botId: number;
  messageId?: string;
  sender?: QQSenderInfo;
  privateSubType?: 'friend' | 'group' | 'other';
  sourceGroupId?: number;
  segments: readonly QQSegment[];
  text: string;
  directText: string;
  replyToMsgId?: string;
  mentionedUserIds: readonly number[];
  isAtBot: boolean;
  hasForward: boolean;
  imageCount: number;
  faceIds: readonly string[];
  images?: readonly QQInboundImage[];
  files?: readonly QQInboundFile[];
  forwards?: readonly QQInboundForward[];
  audios?: readonly QQInboundAudio[];
  socialLinks?: readonly QQSocialLink[];
  ts: number;
  trust: 'HIGH' | 'NORMAL';
}

export interface QQSocialLink {
  readonly platform: 'bilibili' | 'wechat' | 'generic';
  readonly url: string;
  readonly title?: string;
  readonly description?: string;
  readonly source: 'share' | 'json' | 'xml' | 'text';
}

export const ONEBOT_MAX_MESSAGE_SEGMENTS = 256;
/** Short numbers are ambiguous in prose. Explicit ID fields can use any length. */
export const MIN_BARE_ID_DIGITS = 5;
const maxSegments = ONEBOT_MAX_MESSAGE_SEGMENTS;
const maxText = 4000;

export function asRecord(value: unknown): RecordData | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as RecordData;
  return undefined;
}

export function numericId(value: unknown): number | undefined {
  if (typeof value === 'string' && /^-?(?:0|[1-9]\d{0,15})$/u.test(value)) value = Number(value);
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  return undefined;
}

export function positiveId(value: unknown): number | undefined {
  const id = numericId(value);
  if (id !== undefined && id > 0) return id;
  return undefined;
}

export function parseSender(raw: unknown): QQSenderInfo | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const nickname = typeof record.nickname === 'string' && record.nickname.trim()
    ? record.nickname.trim().slice(0, 64)
    : undefined;
  const card = typeof record.card === 'string' && record.card.trim()
    ? record.card.trim().slice(0, 64)
    : undefined;
  const role = record.role === 'owner' || record.role === 'admin' || record.role === 'member'
    ? record.role
    : undefined;
  if (!nickname && !card && !role) return undefined;
  return Object.freeze({ nickname, card, role });
}

function decodeCQ(value: string, parameter = false): string {
  const entities: Record<string, string> = { '&amp;': '&', '&#91;': '[', '&#93;': ']', '&#44;': ',' };
  return value.replace(parameter ? /&amp;|&#91;|&#93;|&#44;/gu : /&amp;|&#91;|&#93;/gu, match => entities[match]!);
}

function parseSegments(raw: unknown): QQSegment[] {
  if (Array.isArray(raw)) {
    return raw.slice(0, maxSegments).flatMap(segment => {
      const entry = asRecord(segment);
      const data = asRecord(entry?.data);
      return typeof entry?.type === 'string' && data ? [{ type: entry.type, data }] : [];
    });
  }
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
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '')
    .replace(/\r\n?/gu, '\n')
    .slice(0, maxText)
    .trim();
}

export interface ParsedMessageContent {
  readonly segments: readonly QQSegment[];
  readonly text: string;
  readonly directText: string;
  readonly replyToMsgId?: string;
  readonly mentionedUserIds: readonly number[];
  readonly isAtBot: boolean;
  readonly hasForward: boolean;
  readonly imageCount: number;
  readonly faceIds: readonly string[];
  readonly images: readonly QQInboundImage[];
  readonly files: readonly QQInboundFile[];
  readonly forwards: readonly QQInboundForward[];
  readonly audios: readonly QQInboundAudio[];
  readonly socialLinks: readonly QQSocialLink[];
}

function cleanOptionalString(value: unknown, maxLen = 1024): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

export function parseMessageContent(raw: unknown, botId: number): ParsedMessageContent {
  const segments = parseSegments(raw);
  const rendered: string[] = [];
  const direct: string[] = [];
  const mentions = new Set<number>();
  const faceIds: string[] = [];
  const images: QQInboundImage[] = [];
  const files: QQInboundFile[] = [];
  const forwards: QQInboundForward[] = [];
  const audios: QQInboundAudio[] = [];
  const socialLinks: QQSocialLink[] = [];
  let replyToMsgId: string | undefined;
  let imageCount = 0;
  let hasForward = false;

  for (const [segmentIndex, { type, data }] of segments.entries()) {
    if (type === 'text' && typeof data.text === 'string') {
      const content = data.text.slice(0, maxText);
      rendered.push(content);
      direct.push(content);
      if (socialLinks.length < MAX_SOCIAL_LINKS) socialLinks.push(...textLinks(content));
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
          const idStr = String(face);
          faceIds.push(idStr);
          rendered.push(` [表情:${faceIdToName(idStr)}] `);
        }
        break;
      }
      case 'image':
      case 'mface': {
        imageCount++;
        if (type === 'image') {
          images.push({
            url: cleanOptionalString(data.url, 2048),
            file: cleanOptionalString(data.file ?? data.file_id, 512),
            summary: cleanOptionalString(data.summary, 256),
          });
        } else {
          const mfaceUrl = cleanOptionalString(data.url, 2048);
          if (mfaceUrl) {
            images.push({
              url: mfaceUrl,
              file: cleanOptionalString(data.emoji_id ?? data.file, 512),
              summary: cleanOptionalString(data.summary, 256) ?? '商城表情',
            });
          }
        }
        rendered.push(type === 'image' ? ' [图片] ' : ' [商城表情] ');
        break;
      }
      case 'record': {
        audios.push({
          segmentIndex,
          kind: 'record',
          file: cleanOptionalString(data.file ?? data.file_id, 2048),
          url: cleanOptionalString(data.url, 2048),
        });
        rendered.push(' [语音] ');
        break;
      }
      case 'video': {
        rendered.push(' [视频] ');
        break;
      }
      case 'file': {
        const name = cleanOptionalString(data.name ?? data.file_name, 256) ?? cleanOptionalString(data.file, 256) ?? '未命名文件';
        const sizeNum = numericId(data.file_size ?? data.size);
        const busid = numericId(data.busid);
        const mimeType = cleanOptionalString(data.mime_type, 128);
        const attachment: QQInboundFile = {
          segmentIndex,
          ...(mimeType ? { mimeType } : {}),
          name,
          file: cleanOptionalString(data.file, 512),
          url: cleanOptionalString(data.url, 2048),
          ...(sizeNum !== undefined && sizeNum >= 0 ? { size: sizeNum } : {}),
          fileId: cleanOptionalString(data.file_id ?? data.id, 256),
          ...(busid !== undefined && busid >= 0 ? { busid } : {}),
        };
        files.push(attachment);
        if (/\.(?:wav|mp3|ogg|opus|m4a|aac|amr|flac|silk|wma|aiff?|caf)$/iu.test(name)
          || cleanOptionalString(data.mime_type)?.startsWith('audio/')) {
          audios.push({ segmentIndex, kind: 'file', attachment });
        }
        rendered.push(` [文件:${name}] `);
        break;
      }
      case 'forward':
      case 'node': {
        hasForward = true;
        if (type === 'forward') {
          const fid = cleanOptionalString(data.id ?? data.resid, 256);
          forwards.push({ ...(fid ? { id: fid } : {}) });
        }
        rendered.push(' [合并转发] ');
        break;
      }
      case 'share':
      case 'json':
      case 'xml':
      case 'ark':
      case 'miniapp': {
        const links = cardLinks(type, data);
        if (socialLinks.length < MAX_SOCIAL_LINKS) socialLinks.push(...links);
        const first = links[0];
        rendered.push(first ? ` [分享] ${first.title ?? ''} ${first.url} ` : ' [分享卡片] ');
        break;
      }
    }
  }

  return {
    segments,
    text: cleanText(rendered.join('')),
    directText: cleanText(direct.join('')),
    replyToMsgId,
    mentionedUserIds: [...mentions],
    isAtBot: mentions.has(botId),
    hasForward,
    imageCount,
    faceIds,
    images,
    files,
    audios,
    forwards,
    socialLinks: [...new Map(socialLinks.map(link => [link.url, link])).values()].slice(0, MAX_SOCIAL_LINKS),
  };
}

/**
 * Normalize a raw OneBot v11 event frame into a validated QQInbound object.
 */
export function normalizeOneBotEvent(event: RecordData, config: QQConfig): QQInbound | undefined {
  if (positiveId(event.self_id) !== config.botId) return undefined;
  const userId = positiveId(event.user_id);
  if (!userId) return undefined;

  const privateMessage = event.post_type === 'message' && event.message_type === 'private';
  const privateRecall = event.post_type === 'notice' && event.notice_type === 'friend_recall';
  const privateScope = privateMessage || privateRecall;
  const group = positiveId(event.group_id);
  if (privateScope ? !config.privateEnabled : !group || !config.groupIds.includes(group)) return undefined;

  const senderRecord = asRecord(event.sender);
  const rawSubType = typeof event.sub_type === 'string' ? event.sub_type : '';
  const privateSubType: QQInbound['privateSubType'] = privateMessage
    ? rawSubType === 'friend' || rawSubType === 'group'
      ? rawSubType
      : 'other'
    : undefined;
  const sourceGroupId = privateMessage
    ? (positiveId(senderRecord?.group_id) ?? group ?? positiveId(event.temp_source))
    : undefined;

  const id = numericId(event.message_id);
  let kind: QQInbound['kind'];
  if (
    event.post_type === 'message' &&
    (privateMessage || event.message_type === 'group') &&
    userId !== config.botId &&
    id !== undefined &&
    id !== 0 &&
    (Array.isArray(event.message) || typeof event.message === 'string')
  ) {
    kind = 'message';
  } else if ((privateRecall || (event.post_type === 'notice' && event.notice_type === 'group_recall'))
    && id !== undefined && id !== 0) {
    kind = 'recall';
  } else if (
    event.post_type === 'notice' &&
    event.notice_type === 'notify' &&
    event.sub_type === 'poke' &&
    positiveId(event.target_id) === config.botId &&
    userId !== config.botId
  ) {
    kind = 'poke';
  } else {
    return undefined;
  }

  const parsed = kind === 'message'
    ? parseMessageContent(event.message, config.botId)
    : parseMessageContent([], config.botId);

  const time = numericId(event.time);
  return {
    kind,
    groupId: privateScope ? `private:${userId}` : String(group),
    userId,
    botId: config.botId,
    messageId: kind !== 'poke' ? String(id) : undefined,
    sender: kind === 'message' ? parseSender(event.sender) : undefined,
    privateSubType,
    sourceGroupId,
    segments: parsed.segments,
    text: kind === 'poke' ? '[戳了机器人]' : parsed.text,
    directText: parsed.directText,
    replyToMsgId: parsed.replyToMsgId,
    mentionedUserIds: parsed.mentionedUserIds,
    isAtBot: parsed.isAtBot,
    hasForward: parsed.hasForward,
    imageCount: parsed.imageCount,
    faceIds: parsed.faceIds,
    images: parsed.images,
    files: parsed.files,
    ...(parsed.audios.length ? { audios: parsed.audios } : {}),
    forwards: parsed.forwards,
    socialLinks: parsed.socialLinks,
    ts: time !== undefined && time >= 0 && time <= Number.MAX_SAFE_INTEGER / 1000 ? time * 1000 : Date.now(),
    trust: typeof event.user_id === 'number' && config.highPrivilegeIds.includes(userId) ? 'HIGH' : 'NORMAL',
  };
}
