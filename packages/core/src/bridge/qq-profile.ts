import { BlockList, isIP } from 'node:net';
import type { MemberProfile } from '../infra/awareness/types.js';
import { rasterImageMime } from '../infra/gateway/images.js';
import { asRecord, numericId, positiveId, type QQSenderRole, type RecordData } from '../onebot/protocol.js';

export const MAX_QQ_AVATAR_BYTES = 2 * 1024 * 1024;
const ALLOWED_QQ_MEDIA_HOST_RE = /(^|\.)(qq\.com|qq\.com\.cn|qpic\.cn|gtimg\.cn|qlogo\.cn)$/iu;
const PLACEHOLDER_LOCATION_RE = /^(?:0+(?:-0+)*|未知|unknown|null|undefined|-)$/iu;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NON_PUBLIC_MEDIA_HOST_RE = /(^|\.)(localhost|localdomain|local|internal|lan|home\.arpa)$/iu;
const NON_PUBLIC_MEDIA_IPS = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) {
  NON_PUBLIC_MEDIA_IPS.addSubnet(network, prefix);
}
for (const [network, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) {
  NON_PUBLIC_MEDIA_IPS.addSubnet(network, prefix, 'ipv6');
}

export interface RawMemberLocation {
  readonly display: string;
  readonly country?: string;
  readonly province?: string;
  readonly city?: string;
  readonly area?: string;
  readonly hometown?: string;
}

export interface NormalizedMemberProfile {
  readonly userId: number;
  readonly nickname?: string;
  readonly card?: string;
  readonly role?: QQSenderRole;
  readonly sex?: string;
  readonly age?: number;
  readonly birthday?: string;
  readonly signature?: string;
  readonly qqLevel?: number;
  readonly groupLevel?: string;
  readonly title?: string;
  readonly titleExpireAtMs?: number;
  readonly joinTimeMs?: number;
  readonly lastSentTimeMs?: number;
  readonly shutUpUntilMs?: number;
  readonly location: RawMemberLocation | null;
  readonly avatarUrl?: string;
}

export interface NormalizedGroupInfo {
  readonly groupId: number;
  readonly groupName?: string;
  readonly memberCount?: number;
  readonly maxMemberCount?: number;
  readonly groupMemo?: string;
  readonly groupCreateTimeMs?: number;
  readonly groupLevel?: number;
  readonly allShut?: boolean;
  readonly avatarUrl?: string;
}

export interface NormalizedGroupNotice {
  readonly noticeId?: string;
  readonly senderId?: number;
  readonly publishTimeMs?: number;
  readonly text: string;
  readonly imageCount: number;
  readonly pinned?: boolean;
}

export interface NormalizedGroupHonorMember {
  readonly userId: number;
  readonly nickname?: string;
  readonly description?: string;
  readonly dayCount?: number;
}

export interface NormalizedGroupHonors {
  readonly currentTalkative?: NormalizedGroupHonorMember;
  readonly talkativeList: readonly NormalizedGroupHonorMember[];
  readonly performerList: readonly NormalizedGroupHonorMember[];
  readonly legendList: readonly NormalizedGroupHonorMember[];
  readonly strongNewbieList: readonly NormalizedGroupHonorMember[];
  readonly emotionList: readonly NormalizedGroupHonorMember[];
}

export interface NormalizedGroupFileSystemInfo {
  readonly fileCount?: number;
  readonly limitCount?: number;
  readonly usedSpaceBytes?: number;
  readonly totalSpaceBytes?: number;
}

export interface NormalizedGroupFolder {
  readonly folderId: string;
  readonly folderName: string;
  readonly createTimeMs?: number;
  readonly creatorId?: number;
  readonly creatorName?: string;
  readonly totalFileCount?: number;
}

export interface NormalizedGroupFile {
  readonly fileId: string;
  readonly fileName: string;
  readonly busid?: number;
  readonly fileSize?: number;
  readonly uploadTimeMs?: number;
  readonly modifyTimeMs?: number;
  readonly deadTimeMs?: number;
  readonly downloadTimes?: number;
  readonly uploaderId?: number;
  readonly uploaderName?: string;
}

export interface NormalizedGroupFilesListing {
  readonly folders: readonly NormalizedGroupFolder[];
  readonly files: readonly NormalizedGroupFile[];
}

function cleanText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

function firstCleanText(maxLen: number, ...values: unknown[]): string | undefined {
  for (const value of values) {
    const text = cleanText(value, maxLen);
    if (text !== undefined) return text;
  }
  return undefined;
}

function firstValidAge(...values: unknown[]): number | undefined {
  for (const value of values) {
    const age = positiveId(value);
    if (age !== undefined && age < 200) return age;
  }
  return undefined;
}

function normalizeFlag(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  const num = numericId(value);
  return num === undefined ? undefined : num !== 0;
}

function cleanScalarString(value: unknown, maxLen: number): string | undefined {
  if (typeof value === 'string') return cleanText(value, maxLen);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function cleanLocationField(value: unknown, maxLen = 64): string | undefined {
  const cleaned = cleanText(value, maxLen);
  if (!cleaned || PLACEHOLDER_LOCATION_RE.test(cleaned)) return undefined;
  return cleaned;
}

function toEpochMs(value: unknown): number | undefined {
  const num = numericId(value);
  if (num === undefined || num <= 0) return undefined;
  return num < 1_000_000_000_000 ? num * 1000 : num;
}

function firstEpochMs(...values: unknown[]): number | undefined {
  for (const value of values) {
    const ms = toEpochMs(value);
    if (ms !== undefined) return ms;
  }
  return undefined;
}

export function formatEpochClock(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return undefined;
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

export function isHttpUrl(url: string | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Validates that a URL targets a trusted QQ media/avatar HTTPS origin with no credentials or custom port.
 */
export function isAllowedQqMediaUrl(rawUrl: string | undefined): URL | undefined {
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol !== 'https:'
      || parsed.username
      || parsed.password
      || parsed.port
      || !ALLOWED_QQ_MEDIA_HOST_RE.test(parsed.hostname)
    ) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

export function normalizeQqImageUrl(rawUrl: string): string {
  const url = URL.parse(rawUrl);
  if (!url) return rawUrl;
  // OneBot can report an HTTP address for a picture that the same QQ origin serves over HTTPS.
  if (url.protocol === 'http:' && !url.username && !url.password && !url.port && ALLOWED_QQ_MEDIA_HOST_RE.test(url.hostname)) {
    url.protocol = 'https:';
  }
  return url.href;
}

function isPublicMediaUrl(url: URL): boolean {
  if (url.username || url.password) return false;
  const hostname = url.hostname.replace(/\.$/u, '');
  if (hostname.startsWith('[')) {
    const ip = hostname.slice(1, -1);
    // URL normalizes IPv6 literals. Allow global unicast and check mapped IPv4 against the same block list.
    return /^(?:[23][0-9a-f]{3}:|::ffff:)/u.test(ip) && !NON_PUBLIC_MEDIA_IPS.check(ip, 'ipv6');
  }
  if (isIP(hostname) === 4) return !NON_PUBLIC_MEDIA_IPS.check(hostname);
  return hostname.includes('.') && !NON_PUBLIC_MEDIA_HOST_RE.test(hostname);
}

/**
 * Downloads bounded binary content, validating the origin and each redirect target.
 */
export async function downloadQqBoundedBytes(
  url: string,
  maxBytes: number,
  timeoutMs: number,
  qqOnly = true,
  cancellation?: AbortSignal,
): Promise<{ buffer: Buffer; contentType?: string }> {
  let currentUrl = URL.parse(url);
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = cancellation ? AbortSignal.any([timeout, cancellation]) : timeout;
  let res: Response | undefined;
  for (let hop = 0; hop < 3; hop += 1) {
    if (!currentUrl || (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:')) {
      throw new Error('Only http/https media URLs are permitted');
    }
    if (qqOnly ? !isAllowedQqMediaUrl(currentUrl.href) : !isPublicMediaUrl(currentUrl)) {
      throw new Error(`Unsupported ${qqOnly ? 'QQ ' : ''}media ${hop === 0 ? 'download' : 'redirect'} host`);
    }
    res = await fetch(currentUrl.href, { redirect: 'manual', signal }).catch(() => {
      throw new Error('Media download request failed');
    });
    if (!REDIRECT_STATUSES.has(res.status)) {
      break;
    }
    const location = res.headers.get('location');
    await res.body?.cancel().catch(() => {});
    if (!location || hop === 2) {
      throw new Error('Media redirect rejected');
    }
    currentUrl = URL.parse(location, currentUrl);
  }

  if (!res || !res.ok) {
    await res?.body?.cancel().catch(() => {});
    throw new Error(`Media download failed (${res?.status ?? 'unknown'})`);
  }

  const lenHeader = Number(res.headers.get('content-length') ?? 0);
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Media exceeds ${maxBytes} byte limit`);
  }

  const reader = res.body?.getReader();
  if (!reader) {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) throw new Error(`Media exceeds ${maxBytes} byte limit`);
    return {
      buffer: Buffer.from(ab),
      contentType: res.headers.get('content-type') ?? undefined,
    };
  }

  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) throw new Error(`Media exceeds ${maxBytes} byte limit`);
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return {
    buffer: Buffer.concat(chunks, total),
    contentType: res.headers.get('content-type') ?? undefined,
  };
}

export function detectAvatarImageMime(bytes: Buffer): {
  readonly mimeType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';
  readonly ext: '.jpg' | '.png' | '.webp' | '.gif';
} | undefined {
  const raster = rasterImageMime(bytes);
  if (raster === 'image/png') return { mimeType: 'image/png', ext: '.png' };
  if (raster === 'image/jpeg') return { mimeType: 'image/jpeg', ext: '.jpg' };
  if (raster === 'image/webp') return { mimeType: 'image/webp', ext: '.webp' };
  const ascii6 = bytes.subarray(0, 6).toString('ascii');
  if (ascii6 === 'GIF87a' || ascii6 === 'GIF89a') {
    return { mimeType: 'image/gif', ext: '.gif' };
  }
  return undefined;
}

export function buildUserAvatarUrls(userId: number, explicitUrl?: string): string[] {
  const urls: string[] = [];
  if (isAllowedQqMediaUrl(explicitUrl)) {
    urls.push(explicitUrl!);
  }
  urls.push(`https://q1.qlogo.cn/g?b=qq&nk=${userId}&s=640`);
  urls.push(`https://q.qlogo.cn/headimg_dl?dst_uin=${userId}&spec=640&img_type=jpg`);
  return [...new Set(urls)];
}

export function buildGroupAvatarUrls(groupId: number, explicitUrl?: string): string[] {
  const urls: string[] = [];
  if (isAllowedQqMediaUrl(explicitUrl)) {
    urls.push(explicitUrl!);
  }
  urls.push(`https://p.qlogo.cn/gh/${groupId}/${groupId}/640/`);
  return [...new Set(urls)];
}

export async function fetchQqAvatarBytes(
  urls: readonly string[],
  maxBytes = MAX_QQ_AVATAR_BYTES,
  timeoutMs = 8_000,
): Promise<{ readonly buffer: Buffer; readonly mimeType: string; readonly ext: string }> {
  let lastError: unknown;
  for (const url of urls) {
    try {
      const { buffer } = await downloadQqBoundedBytes(url, maxBytes, timeoutMs, true);
      const detected = detectAvatarImageMime(buffer);
      if (!detected) {
        throw new Error('Avatar payload is not a supported image format');
      }
      return { buffer, mimeType: detected.mimeType, ext: detected.ext };
    } catch (error) {
      lastError = error;
    }
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError ?? 'no candidates');
  throw new Error(`Avatar unavailable: ${detail}`);
}

export function extractMemberLocation(
  memberRec?: RecordData,
  strangerRec?: RecordData,
  fallbackArea?: string,
): RawMemberLocation | null {
  const pick = (...values: unknown[]) => {
    for (const val of values) {
      const cleaned = cleanLocationField(val);
      if (cleaned) return cleaned;
    }
    return undefined;
  };

  const country = pick(strangerRec?.country, memberRec?.country);
  const province = pick(strangerRec?.province, memberRec?.province);
  const city = pick(strangerRec?.city, memberRec?.city);
  const area = pick(memberRec?.area, strangerRec?.area, fallbackArea);
  const hometown = pick(
    strangerRec?.homeTown,
    strangerRec?.home_town,
    strangerRec?.hometown,
    memberRec?.homeTown,
    memberRec?.home_town,
    memberRec?.hometown,
  );

  const orderedParts: string[] = [];
  const seen = new Set<string>();
  for (const rawPart of [country, province, city, area]) {
    if (!rawPart) continue;
    const subParts = rawPart.split(/[-·/\s,]+/u).filter(seg => Boolean(seg) && !PLACEHOLDER_LOCATION_RE.test(seg));
    if (subParts.length > 0 && subParts.every(seg => seen.has(seg.toLowerCase()))) continue;
    const key = rawPart.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    for (const seg of subParts) seen.add(seg.toLowerCase());
    orderedParts.push(rawPart);
  }
  if (orderedParts.length === 0 && hometown) {
    orderedParts.push(hometown);
  }
  const display = orderedParts.join(' · ');
  if (!display) return null;

  return {
    display,
    ...(country ? { country } : {}),
    ...(province ? { province } : {}),
    ...(city ? { city } : {}),
    ...(area ? { area } : {}),
    ...(hometown ? { hometown } : {}),
  };
}

function normalizeSex(raw: unknown): string | undefined {
  const s = cleanText(raw, 16)?.toLowerCase();
  if (!s || s === 'unknown') return undefined;
  return s;
}

function normalizeBirthday(rec?: RecordData): string | undefined {
  if (!rec) return undefined;
  const year = numericId(rec.birthday_year ?? rec.birthdayYear);
  const month = numericId(rec.birthday_month ?? rec.birthdayMonth);
  const day = numericId(rec.birthday_day ?? rec.birthdayDay);
  if (month === undefined || month < 1 || month > 12 || day === undefined || day < 1 || day > 31) {
    return undefined;
  }
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return year !== undefined && year > 1900 && year < 2200 ? `${year}-${mm}-${dd}` : `${mm}-${dd}`;
}

export function normalizeRawMemberProfile(
  userId: number,
  memberRec?: RecordData,
  strangerRec?: RecordData,
  rosterMember?: MemberProfile,
): NormalizedMemberProfile {
  const nickname = firstCleanText(64, memberRec?.nickname, memberRec?.nick, strangerRec?.nickname, strangerRec?.nick, rosterMember?.nickname);
  const card = firstCleanText(64, memberRec?.card, rosterMember?.card);
  const roleRaw = firstCleanText(16, memberRec?.role, rosterMember?.role);
  const role: QQSenderRole | undefined = roleRaw === 'owner' || roleRaw === 'admin' || roleRaw === 'member'
    ? roleRaw
    : undefined;
  const sex = normalizeSex(memberRec?.sex) ?? normalizeSex(strangerRec?.sex) ?? normalizeSex(rosterMember?.sex);
  const age = firstValidAge(memberRec?.age, strangerRec?.age, rosterMember?.age);
  const birthday = normalizeBirthday(strangerRec) ?? normalizeBirthday(memberRec);
  const signature = firstCleanText(
    256,
    strangerRec?.longNick, strangerRec?.long_nick, strangerRec?.sign, strangerRec?.signature,
    memberRec?.longNick, memberRec?.long_nick, memberRec?.sign, memberRec?.signature,
  );
  const rawQqLevel = numericId(strangerRec?.qqLevel) ?? numericId(strangerRec?.qq_level)
    ?? numericId(memberRec?.qqLevel) ?? numericId(memberRec?.qq_level);
  const qqLevel = rawQqLevel !== undefined && rawQqLevel >= 0 ? rawQqLevel : undefined;
  const groupLevel = cleanScalarString(memberRec?.level, 32) ?? cleanScalarString(rosterMember?.level, 32);
  const title = firstCleanText(64, memberRec?.title, rosterMember?.title);
  const titleExpireAtMs = toEpochMs(memberRec?.title_expire_time);
  const joinTimeMs = toEpochMs(memberRec?.join_time) ?? rosterMember?.joinTime;
  const lastSentTimeMs = toEpochMs(memberRec?.last_sent_time) ?? rosterMember?.lastSentTime;
  const shutUpUntilMs = toEpochMs(memberRec?.shut_up_timestamp);
  const location = extractMemberLocation(memberRec, strangerRec, rosterMember?.area);
  const rawAvatar = firstCleanText(2048, memberRec?.avatar, memberRec?.avatar_url, strangerRec?.avatar, strangerRec?.avatar_url);
  const avatarUrl = isAllowedQqMediaUrl(rawAvatar)?.toString();

  return {
    userId,
    ...(nickname ? { nickname } : {}),
    ...(card ? { card } : {}),
    ...(role ? { role } : {}),
    ...(sex ? { sex } : {}),
    ...(age !== undefined ? { age } : {}),
    ...(birthday ? { birthday } : {}),
    ...(signature ? { signature } : {}),
    ...(qqLevel !== undefined ? { qqLevel } : {}),
    ...(groupLevel ? { groupLevel } : {}),
    ...(title ? { title } : {}),
    ...(titleExpireAtMs !== undefined ? { titleExpireAtMs } : {}),
    ...(joinTimeMs !== undefined ? { joinTimeMs } : {}),
    ...(lastSentTimeMs !== undefined ? { lastSentTimeMs } : {}),
    ...(shutUpUntilMs !== undefined && shutUpUntilMs > Date.now() ? { shutUpUntilMs } : {}),
    location,
    ...(avatarUrl ? { avatarUrl } : {}),
  };
}

export function normalizeRawGroupInfo(
  groupId: number,
  infoRec?: RecordData,
  detailRec?: RecordData,
  rosterFallback?: {
    readonly groupName?: string;
    readonly memberCount?: number;
    readonly maxMemberCount?: number;
    readonly groupMemo?: string;
    readonly groupCreateTime?: number;
    readonly groupLevel?: number;
  },
): NormalizedGroupInfo {
  const groupName = firstCleanText(80, detailRec?.group_name, infoRec?.group_name, rosterFallback?.groupName);
  const memberCount = numericId(detailRec?.member_count) ?? numericId(infoRec?.member_count) ?? rosterFallback?.memberCount;
  const maxMemberCount = numericId(detailRec?.max_member_count) ?? numericId(infoRec?.max_member_count) ?? rosterFallback?.maxMemberCount;
  const groupMemo = firstCleanText(1000, detailRec?.group_memo, infoRec?.group_memo, rosterFallback?.groupMemo);
  const groupCreateTimeMs = firstEpochMs(detailRec?.group_create_time, infoRec?.group_create_time) ?? rosterFallback?.groupCreateTime;
  const groupLevel = numericId(detailRec?.group_level) ?? numericId(infoRec?.group_level) ?? rosterFallback?.groupLevel;
  const allShut = normalizeFlag(detailRec?.group_all_shut) ?? normalizeFlag(infoRec?.group_all_shut);
  const rawAvatar = firstCleanText(2048, detailRec?.avatar, detailRec?.group_avatar, infoRec?.avatar, infoRec?.group_avatar);
  const avatarUrl = isAllowedQqMediaUrl(rawAvatar)?.toString();

  return {
    groupId,
    ...(groupName ? { groupName } : {}),
    ...(memberCount !== undefined && memberCount >= 0 ? { memberCount } : {}),
    ...(maxMemberCount !== undefined && maxMemberCount >= 0 ? { maxMemberCount } : {}),
    ...(groupMemo ? { groupMemo } : {}),
    ...(groupCreateTimeMs !== undefined ? { groupCreateTimeMs } : {}),
    ...(groupLevel !== undefined && groupLevel >= 0 ? { groupLevel } : {}),
    ...(allShut !== undefined ? { allShut } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
  };
}

export function normalizeRawGroupNotices(raw: unknown): NormalizedGroupNotice[] {
  const rec = asRecord(raw);
  const items = Array.isArray(raw)
    ? raw
    : Array.isArray(rec?.notices)
      ? rec.notices
      : Array.isArray(rec?.feeds)
        ? rec.feeds
        : [];
  const out: NormalizedGroupNotice[] = [];
  for (const item of items.slice(0, 10)) {
    const entry = asRecord(item);
    if (!entry) continue;
    const msg = asRecord(entry.message);
    const text = firstCleanText(500, msg?.text, entry.text, entry.content) ?? '';
    const images = Array.isArray(msg?.images) ? msg.images : Array.isArray(entry.images) ? entry.images : [];
    if (!text && images.length === 0) continue;
    const noticeId = cleanScalarString(entry.notice_id, 128) ?? cleanScalarString(entry.id, 128);
    const senderId = positiveId(entry.sender_id) ?? positiveId(entry.user_id) ?? positiveId(entry.uin);
    const publishTimeMs = firstEpochMs(entry.publish_time, entry.pub_time, entry.time);
    const pinned = normalizeFlag(entry.pinned) ?? normalizeFlag(entry.is_pinned);
    out.push({
      ...(noticeId ? { noticeId } : {}),
      ...(senderId !== undefined ? { senderId } : {}),
      ...(publishTimeMs !== undefined ? { publishTimeMs } : {}),
      text,
      imageCount: images.length,
      ...(pinned !== undefined ? { pinned } : {}),
    });
  }
  return out;
}

function parseHonorMember(raw: unknown): NormalizedGroupHonorMember | undefined {
  const rec = asRecord(raw);
  const userId = positiveId(rec?.user_id ?? rec?.uin);
  if (!userId) return undefined;
  const nickname = cleanText(rec?.nickname ?? rec?.nick, 64);
  const description = cleanText(rec?.description ?? rec?.desc, 160);
  const dayCount = numericId(rec?.day_count);
  return {
    userId,
    ...(nickname ? { nickname } : {}),
    ...(description ? { description } : {}),
    ...(dayCount !== undefined && dayCount >= 0 ? { dayCount } : {}),
  };
}

function parseHonorList(raw: unknown): NormalizedGroupHonorMember[] {
  if (!Array.isArray(raw)) return [];
  const out: NormalizedGroupHonorMember[] = [];
  for (const item of raw.slice(0, 20)) {
    const parsed = parseHonorMember(item);
    if (parsed) out.push(parsed);
  }
  return out;
}

export function normalizeRawGroupHonors(raw: unknown): NormalizedGroupHonors | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  return {
    ...(parseHonorMember(rec.current_talkative) ? { currentTalkative: parseHonorMember(rec.current_talkative) } : {}),
    talkativeList: parseHonorList(rec.talkative_list),
    performerList: parseHonorList(rec.performer_list),
    legendList: parseHonorList(rec.legend_list),
    strongNewbieList: parseHonorList(rec.strong_newbie_list),
    emotionList: parseHonorList(rec.emotion_list),
  };
}

export function normalizeRawGroupFileSystemInfo(raw: unknown): NormalizedGroupFileSystemInfo | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const fileCount = numericId(rec.file_count);
  const limitCount = numericId(rec.limit_count);
  const usedSpaceBytes = numericId(rec.used_space);
  const totalSpaceBytes = numericId(rec.total_space);
  if (
    fileCount === undefined
    && limitCount === undefined
    && usedSpaceBytes === undefined
    && totalSpaceBytes === undefined
  ) {
    return undefined;
  }
  return {
    ...(fileCount !== undefined && fileCount >= 0 ? { fileCount } : {}),
    ...(limitCount !== undefined && limitCount >= 0 ? { limitCount } : {}),
    ...(usedSpaceBytes !== undefined && usedSpaceBytes >= 0 ? { usedSpaceBytes } : {}),
    ...(totalSpaceBytes !== undefined && totalSpaceBytes >= 0 ? { totalSpaceBytes } : {}),
  };
}

export function normalizeRawGroupFilesListing(raw: unknown): NormalizedGroupFilesListing {
  const rec = asRecord(raw);
  const rawFolders = Array.isArray(rec?.folders) ? rec.folders : [];
  const rawFiles = Array.isArray(rec?.files) ? rec.files : [];

  const folders: NormalizedGroupFolder[] = [];
  for (const item of rawFolders) {
    const f = asRecord(item);
    const folderId = cleanScalarString(f?.folder_id, 256);
    const folderName = cleanText(f?.folder_name, 256);
    if (!folderId || !folderName) continue;
    const createTimeMs = toEpochMs(f?.create_time);
    const creatorId = positiveId(f?.creator);
    const creatorName = cleanText(f?.creator_name, 64);
    const totalFileCount = numericId(f?.total_file_count);
    folders.push({
      folderId,
      folderName,
      ...(createTimeMs !== undefined ? { createTimeMs } : {}),
      ...(creatorId !== undefined ? { creatorId } : {}),
      ...(creatorName ? { creatorName } : {}),
      ...(totalFileCount !== undefined && totalFileCount >= 0 ? { totalFileCount } : {}),
    });
  }

  const files: NormalizedGroupFile[] = [];
  for (const item of rawFiles) {
    const f = asRecord(item);
    const fileId = cleanScalarString(f?.file_id, 256);
    const fileName = cleanText(f?.file_name, 256);
    if (!fileId || !fileName) continue;
    const busid = numericId(f?.busid);
    const fileSize = numericId(f?.file_size);
    const uploadTimeMs = toEpochMs(f?.upload_time);
    const modifyTimeMs = toEpochMs(f?.modify_time);
    const deadTimeMs = toEpochMs(f?.dead_time);
    const downloadTimes = numericId(f?.download_times);
    const uploaderId = positiveId(f?.uploader);
    const uploaderName = cleanText(f?.uploader_name, 64);
    files.push({
      fileId,
      fileName,
      ...(busid !== undefined && busid >= 0 ? { busid } : {}),
      ...(fileSize !== undefined && fileSize >= 0 ? { fileSize } : {}),
      ...(uploadTimeMs !== undefined ? { uploadTimeMs } : {}),
      ...(modifyTimeMs !== undefined ? { modifyTimeMs } : {}),
      ...(deadTimeMs !== undefined ? { deadTimeMs } : {}),
      ...(downloadTimes !== undefined && downloadTimes >= 0 ? { downloadTimes } : {}),
      ...(uploaderId !== undefined ? { uploaderId } : {}),
      ...(uploaderName ? { uploaderName } : {}),
    });
  }

  return { folders, files };
}
