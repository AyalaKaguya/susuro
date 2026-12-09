import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AwarenessEngine } from '../infra/awareness/engine.js';
import { MAX_GENERATED_IMAGE_BYTES, rasterImageMime, type WorkspaceRasterImage } from '../infra/gateway/images.js';
import { isIdentityAlias, normalizePersonName } from '../infra/memory/identities.js';
import type { PersonIdentityHint } from '../infra/memory/people.js';
import { sanitizeFilenameSegment } from '../infra/sandbox/filename.js';
import type { SandboxManager } from '../infra/sandbox/manager.js';
import type { OneBotClient, QQObservedFileUpload } from '../onebot/client.js';
import {
  asRecord,
  numericId,
  parseMessageContent,
  parseSender,
  positiveId,
  type QQInbound,
  type QQInboundFile,
  type QQInboundForward,
  type QQInboundImage,
  type QQSegment,
} from '../onebot/protocol.js';
import { OpaqueIdMapper, type OpaqueUserPersistence } from './opaque-ids.js';
import type { ChatVideoAsset } from './video.js';

const MAX_MESSAGES_PER_SCOPE = 500;
const MAX_ASSETS_PER_SCOPE = 300;
const MAX_IMAGE_DOWNLOAD_BYTES = 10 * 1024 * 1024;
const MAX_FILE_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const MAX_OUTBOUND_FILE_BYTES = 8 * 1024 * 1024;
const MAX_MCP_INLINE_IMAGE_BYTES = MAX_GENERATED_IMAGE_BYTES;
const MAX_TEXT_PREVIEW_BYTES = 16 * 1024;
const MAX_WORKSPACE_TEXT_BYTES = 32 * 1024;
const MAX_WORKSPACE_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_WORKSPACE_SEARCH_FILE_BYTES = 4 * 1024 * 1024;
const MAX_WORKSPACE_SEARCH_SCANNED_FILES = 400;
const GROUP_FILES_CACHE_TTL_MS = 30_000;
const ONEBOT_HISTORY_CACHE_TTL_MS = 15_000;
const ONEBOT_HISTORY_PAGE_SIZE = 50;
const ONEBOT_HISTORY_MAX_PAGES = 5;
const ONEBOT_HISTORY_TIMEOUT_MS = 8_000;
const VIDEO_RECALL_LIMIT = 1000;

export interface ChatIdentityHooks extends OpaqueUserPersistence {
  knownIds(scopeId: string): { readonly userIds: readonly string[]; readonly messageIds: readonly string[] };
}

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv', '.log',
  '.yaml', '.yml', '.toml', '.xml', '.html', '.htm', '.css', '.js', '.mjs',
  '.cjs', '.ts', '.tsx', '.jsx', '.py', '.java', '.go', '.rs', '.c', '.cpp',
  '.h', '.hpp', '.sql', '.sh', '.bat', '.ps1', '.ini', '.conf', '.env',
  '.vue', '.svelte', '.kt', '.swift', '.rb', '.php', '.r', '.tex', '.bib',
  '.diff', '.patch', '.dockerfile', '.gitignore', '.properties', '.cfg', '.srt',
  '.vtt', '.svg',
]);

function isLikelyTextBuffer(buf: Buffer, filePath: string, mimeType: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  if (mimeType.startsWith('text/') || mimeType === 'application/json' || TEXT_EXTENSIONS.has(ext)) {
    return true;
  }
  if (mimeType.startsWith('image/') || mimeType.startsWith('audio/') || mimeType.startsWith('video/')) {
    return false;
  }
  const sampleLen = Math.min(buf.byteLength, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return false;
  }
  return true;
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
    .replace(/\*/gu, '.*')
    .replace(/\?/gu, '.');
  return new RegExp(escaped, 'iu');
}

function matchesFilePattern(relPath: string, pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return true;
  const normalized = relPath.replace(/\\/gu, '/');
  if (trimmed.includes('*') || trimmed.includes('?')) {
    const re = globToRegExp(trimmed);
    return re.test(normalized) || re.test(path.posix.basename(normalized));
  }
  return normalized.toLowerCase().includes(trimmed.toLowerCase());
}

function isProtectedInboxPath(relativePath: string): boolean {
  const normalized = relativePath
    .trim()
    .replace(/\\/gu, '/')
    .replace(/^\.\/+/u, '')
    .replace(/\/+$/u, '')
    .toLowerCase();
  return normalized === 'inbox' || normalized.startsWith('inbox/');
}

function normalizeWorkspaceRelPath(workspaceDir: string, absPath: string): string {
  return path.relative(workspaceDir, absPath).replace(/\\/gu, '/');
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function forwardInspectionText(message: Pick<QQInbound, 'text' | 'segments'>): string {
  const mentions = message.segments.filter(segment => segment.type === 'at');
  if (mentions.length === 0) return message.text;
  const text = parseMessageContent(message.segments.filter(segment => segment.type !== 'at'), 0).text;
  return mentions.some(segment => segment.data.qq === 'all') ? `${text}\n@全体成员` : text;
}

function decodeStrictBase64(raw: string): Buffer {
  const withoutPrefix = raw.trim().replace(/^data:[^;,\s]+;base64,/iu, '');
  const normalized = withoutPrefix.replace(/\s+/gu, '');
  if (!normalized) return Buffer.alloc(0);
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(normalized)) {
    throw new Error('Invalid base64 payload');
  }
  return Buffer.from(normalized, 'base64');
}

export type AssetKind = 'image' | 'file' | 'forward' | 'video';

export interface ChatMessageDto {
  readonly msg_ref: string;
  readonly user_ref: string;
  readonly speaker: string;
  readonly time: string;
  readonly reply_to_ref?: string;
  readonly text: string;
  readonly mentions: readonly string[];
  readonly assets: readonly { readonly asset_ref: string; readonly kind: AssetKind; readonly name: string }[];
}

export interface ChatMemberDto {
  readonly user_ref: string;
  readonly display_name: string;
  readonly role: string;
  readonly is_active_5m: boolean;
  readonly recent_message_count: number;
  readonly aliases: readonly string[];
  readonly archive_message_count: number;
  readonly profile_count: number;
}

export interface ChatAssetDto {
  readonly asset_ref: string;
  readonly kind: AssetKind;
  readonly name: string;
  readonly sender_user_ref?: string;
  readonly sender_name?: string;
  readonly msg_ref?: string;
  readonly time: string;
  readonly size_bytes?: number;
  readonly cached_workspace_path?: string;
}

export type ReadAssetResult =
  | {
      readonly kind: 'video';
      readonly asset_ref: string;
      readonly msg_ref?: string;
    }
  | {
      readonly kind: 'forward';
      readonly asset_ref: string;
      readonly message_count: number;
      readonly messages: readonly {
        readonly user_ref: string;
        readonly speaker: string;
        readonly time: string;
        readonly text: string;
        readonly assets: readonly { readonly asset_ref: string; readonly kind: AssetKind; readonly name: string }[];
      }[];
    }
  | {
      readonly kind: 'image';
      readonly asset_ref: string;
      readonly workspace_path: string;
      readonly mime_type: string;
      readonly bytes: number;
      readonly inline_base64?: string;
    }
  | {
      readonly kind: 'file';
      readonly asset_ref: string;
      readonly name: string;
      readonly workspace_path: string;
      readonly mime_type: string;
      readonly bytes: number;
      readonly text_preview?: string;
      readonly truncated?: boolean;
    };

export interface WorkspaceFileEntry {
  readonly path: string;
  readonly type: 'file' | 'directory';
  readonly bytes?: number;
  readonly mtime?: string;
}

export interface ReadWorkspaceFileResult {
  readonly path: string;
  readonly kind: 'image' | 'text' | 'binary';
  readonly mime_type: string;
  readonly bytes: number;
  readonly content?: string;
  readonly truncated?: boolean;
  readonly inline_base64?: string;
  readonly total_lines?: number;
  readonly start_line?: number;
  readonly end_line?: number;
  readonly has_more?: boolean;
}

export interface SearchWorkspaceMatch {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly text: string;
  readonly before?: readonly string[];
  readonly after?: readonly string[];
}

export interface SearchWorkspaceResult {
  readonly query: string;
  readonly files_scanned: number;
  readonly total_matches: number;
  readonly truncated: boolean;
  readonly matches: readonly SearchWorkspaceMatch[];
}

export interface StatWorkspaceFileResult {
  readonly path: string;
  readonly type: 'file' | 'directory';
  readonly bytes: number;
  readonly mtime: string;
  readonly mime_type: string;
  readonly is_text: boolean;
  readonly line_count?: number;
  readonly sha256?: string;
}

export interface WriteWorkspaceFileResult {
  readonly path: string;
  readonly mode: 'overwrite' | 'create_only' | 'append';
  readonly encoding: 'utf8' | 'base64';
  readonly created: boolean;
  readonly bytes: number;
  readonly previous_bytes: number;
  readonly sha256: string;
}

export interface EditWorkspaceFileResult {
  readonly path: string;
  readonly replacements: number;
  readonly bytes: number;
  readonly previous_bytes: number;
  readonly sha256: string;
}

export interface DeleteWorkspaceFileResult {
  readonly path: string;
  readonly deleted: true;
  readonly previous_bytes: number;
}

export interface MakeWorkspaceDirResult {
  readonly path: string;
  readonly created: true;
}

interface StoredAsset {
  readonly assetRef: string;
  readonly assetKey: string;
  readonly kind: AssetKind;
  readonly name: string;
  readonly senderUserId?: number;
  readonly msgRef?: string;
  readonly ts: number;
  readonly url?: string;
  readonly file?: string;
  readonly fileId?: string;
  readonly busid?: number;
  readonly size?: number;
  readonly forwardId?: string;
  readonly video?: { readonly segmentIndex: number; readonly source: QQSegment['data'] };
  workspacePath?: string;
  mimeType?: string;
}

interface StoredMessage {
  readonly msgRef: string;
  readonly rawMessageId?: string;
  userId: number;
  userRef: string;
  speakerHint?: string;
  text: string;
  forwardMatchText?: string;
  ts: number;
  replyToMsgId?: string;
  readonly mentionedUserIds: number[];
  assetRefs: string[];
  isBot: boolean;
  needsHydration?: boolean;
}

interface ScopeArchive {
  readonly mapper: OpaqueIdMapper;
  readonly messages: StoredMessage[];
  readonly messageByRef: Map<string, StoredMessage>;
  readonly messageByRawId: Map<string, StoredMessage>;
  readonly assets: StoredAsset[];
  readonly assetByRef: Map<string, StoredAsset>;
  readonly assetByKey: Map<string, StoredAsset>;
  readonly recalledVideos: Set<string>;
  seededFromAwareness: boolean;
  groupFilesFetchedAt: number;
  onebotHistoryFetchedAt: number;
  syntheticSeq: number;
}

function formatClockIso(ts: number): string {
  return new Date(ts).toISOString().slice(0, 19).replace('T', ' ');
}

function guessMimeFromExt(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.gif': return 'image/gif';
    case '.webp': return 'image/webp';
    case '.svg': return 'image/svg+xml';
    case '.bmp': return 'image/bmp';
    case '.json':
    case '.jsonl': return 'application/json';
    case '.md':
    case '.markdown': return 'text/markdown';
    case '.csv': return 'text/csv';
    case '.pdf': return 'application/pdf';
    default: return TEXT_EXTENSIONS.has(ext) ? 'text/plain' : 'application/octet-stream';
  }
}

function extFromImageMime(mime: string | undefined, fallbackUrlOrFile?: string): string {
  const lower = (mime ?? '').toLowerCase();
  if (lower.includes('png')) return '.png';
  if (lower.includes('jpeg') || lower.includes('jpg')) return '.jpg';
  if (lower.includes('gif')) return '.gif';
  if (lower.includes('webp')) return '.webp';
  if (fallbackUrlOrFile) {
    const clean = fallbackUrlOrFile.split('?')[0] ?? fallbackUrlOrFile;
    const ext = path.extname(clean).toLowerCase();
    if (['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(ext)) return ext;
  }
  return '.png';
}

function isHttpUrl(url: string | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

async function downloadBoundedBytes(
  url: string,
  maxBytes: number,
  timeoutMs: number,
  qqOnly = false,
): Promise<{ buffer: Buffer; contentType?: string }> {
  if (!isHttpUrl(url)) {
    throw new Error('Only http/https media URLs are permitted');
  }
  if (qqOnly) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port
      || !/(^|\.)(qq\.com|qq\.com\.cn|qpic\.cn|gtimg\.cn)$/iu.test(parsed.hostname)) {
      throw new Error('Unsupported QQ image download host');
    }
  }
  const res = await fetch(url, {
    redirect: qqOnly ? 'error' : 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`Media download failed (${res.status})`);
  }
  const lenHeader = Number(res.headers.get('content-length') ?? 0);
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) {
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
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel();
        throw new Error(`Media exceeds ${maxBytes} byte limit`);
      }
      chunks.push(Buffer.from(value));
    }
  }
  return {
    buffer: Buffer.concat(chunks),
    contentType: res.headers.get('content-type') ?? undefined,
  };
}

/**
 * Per-conversation rich context archive, asset/media materializer, and opaque handle registry.
 */
export class ChatContextStore {
  private readonly archives = new Map<string, ScopeArchive>();
  private identityHooks?: ChatIdentityHooks;
  private readonly knownIdentities = new WeakMap<OpaqueIdMapper, ReturnType<ChatIdentityHooks['knownIds']>>();

  constructor(
    private readonly deps: {
      readonly botId: number;
      readonly awareness?: AwarenessEngine;
      readonly onebot?: OneBotClient;
      readonly sandbox?: SandboxManager;
      readonly getManagedGroupIds?: () => readonly number[];
    },
  ) {}

  getMapper(scopeId: string): OpaqueIdMapper {
    const { mapper } = this.getArchive(scopeId);
    mapper.registerSensitiveGroupIds(this.deps.getManagedGroupIds?.() ?? []);
    mapper.registerSensitiveUserIds(this.deps.awareness?.roster.getRoster(scopeId)?.members.keys() ?? []);
    const known = this.identityHooks?.knownIds(scopeId);
    if (known && known !== this.knownIdentities.get(mapper)) {
      mapper.registerSensitiveUserIds(known.userIds);
      mapper.registerSensitiveMessageIds(known.messageIds);
      this.knownIdentities.set(mapper, known);
    }
    return mapper;
  }

  setIdentityHooks(hooks?: ChatIdentityHooks): void {
    this.identityHooks = hooks;
    for (const [scopeId, archive] of this.archives) {
      archive.mapper.setUserPersistence(hooks);
      for (const msg of archive.messages) msg.userRef = archive.mapper.toUserRef(msg.userId);
      this.knownIdentities.delete(archive.mapper);
      this.getMapper(scopeId);
    }
  }

  sanitizeText(scopeId: string, text: string): string {
    return this.getMapper(scopeId).sanitizeText(text, uid => this.resolveName(scopeId, uid));
  }

  isMessageRecalled(scopeId: string, messageId: string): boolean {
    return this.archives.get(scopeId)?.recalledVideos.has(messageId) === true
      || (this.deps.awareness?.isMessageRecalled(scopeId, messageId) ?? false);
  }

  forgetDirectVideo(scopeId: string, messageId: string): void {
    const archive = this.archives.get(scopeId);
    const message = archive?.messageByRawId.get(messageId);
    if (!archive || !message || !message.assetRefs.some(ref => archive.assetByRef.get(ref)?.kind === 'video')) return;
    const recalled = archive.recalledVideos;
    recalled.add(messageId);
    if (recalled.size > VIDEO_RECALL_LIMIT) recalled.delete(recalled.values().next().value!);
  }

  hasOneBotClient(): boolean {
    return Boolean(this.deps.onebot);
  }

  private getArchive(scopeId: string): ScopeArchive {
    let archive = this.archives.get(scopeId);
    if (!archive) {
      archive = {
        mapper: new OpaqueIdMapper(scopeId, this.deps.botId, { persistence: this.identityHooks }),
        messages: [],
        messageByRef: new Map(),
        messageByRawId: new Map(),
        assets: [],
        assetByRef: new Map(),
        assetByKey: new Map(),
        recalledVideos: new Set(),
        seededFromAwareness: false,
        groupFilesFetchedAt: 0,
        onebotHistoryFetchedAt: 0,
        syntheticSeq: 0,
      };
      this.archives.set(scopeId, archive);
    }
    return archive;
  }

  private resolveName(scopeId: string, userId: number, fallback?: string): string {
    if (userId === this.deps.botId && this.deps.botId > 0) return 'Susuro(Bot)';
    const member = this.deps.awareness?.roster.getMember(scopeId, userId);
    return member?.card || member?.nickname || fallback || this.getArchive(scopeId).mapper.toUserRef(userId);
  }

  private registerAsset(
    archive: ScopeArchive,
    input: {
      assetKey: string;
      kind: AssetKind;
      name: string;
      senderUserId?: number;
      msgRef?: string;
      ts: number;
      url?: string;
      file?: string;
      fileId?: string;
      busid?: number;
      size?: number;
      forwardId?: string;
      video?: StoredAsset['video'];
    },
  ): StoredAsset {
    const existing = archive.assetByKey.get(input.assetKey);
    if (existing) return existing;

    const assetRef = archive.mapper.toAssetRef(input.assetKey);
    const entry: StoredAsset = {
      assetRef,
      assetKey: input.assetKey,
      kind: input.kind,
      name: input.name,
      senderUserId: input.senderUserId,
      msgRef: input.msgRef,
      ts: input.ts,
      url: input.url,
      file: input.file,
      fileId: input.fileId,
      busid: input.busid,
      size: input.size,
      forwardId: input.forwardId,
      video: input.video,
    };
    archive.assets.push(entry);
    archive.assetByRef.set(assetRef, entry);
    archive.assetByKey.set(input.assetKey, entry);

    while (archive.assets.length > MAX_ASSETS_PER_SCOPE) {
      const removed = archive.assets.shift();
      if (removed) {
        archive.assetByRef.delete(removed.assetRef);
        archive.assetByKey.delete(removed.assetKey);
      }
    }
    return entry;
  }

  private registerAssetsFromContent(
    archive: ScopeArchive,
    msgRef: string,
    senderUserId: number | undefined,
    ts: number,
    content: {
      images?: readonly QQInboundImage[];
      files?: readonly QQInboundFile[];
      forwards?: readonly QQInboundForward[];
    },
  ): string[] {
    const refs: string[] = [];
    (content.images ?? []).forEach((img, idx) => {
      const key = `img:${msgRef}:${img.file ?? img.url ?? idx}`;
      const name = img.summary ? `图片 (${img.summary})` : `图片 #${idx + 1}`;
      const asset = this.registerAsset(archive, {
        assetKey: key,
        kind: 'image',
        name,
        senderUserId,
        msgRef,
        ts,
        url: img.url,
        file: img.file,
      });
      refs.push(asset.assetRef);
    });

    (content.files ?? []).forEach((f, idx) => {
      const key = f.fileId ? `file:id:${f.fileId}` : `file:${msgRef}:${f.name ?? idx}`;
      const asset = this.registerAsset(archive, {
        assetKey: key,
        kind: 'file',
        name: f.name ?? `文件 #${idx + 1}`,
        senderUserId,
        msgRef,
        ts,
        url: f.url,
        file: f.file,
        fileId: f.fileId,
        busid: f.busid,
        size: f.size,
      });
      refs.push(asset.assetRef);
    });

    (content.forwards ?? []).forEach((fwd, idx) => {
      if (!fwd.id) return;
      const key = `fwd:${fwd.id}`;
      const asset = this.registerAsset(archive, {
        assetKey: key,
        kind: 'forward',
        name: `合并转发 #${idx + 1}`,
        senderUserId,
        msgRef,
        ts,
        forwardId: fwd.id,
      });
      refs.push(asset.assetRef);
    });

    return refs;
  }

  private registerDirectVideos(
    archive: ScopeArchive,
    msgRef: string,
    senderUserId: number,
    ts: number,
    segments: readonly QQSegment[],
  ): string[] {
    const refs: string[] = [];
    for (const [segmentIndex, { type, data }] of segments.entries()) {
      if (type !== 'video') continue;
      refs.push(this.registerAsset(archive, {
        assetKey: `video:${msgRef}:${segmentIndex}`,
        kind: 'video',
        name: '视频',
        senderUserId,
        msgRef,
        ts,
        video: { segmentIndex, source: data },
      }).assetRef);
    }
    return refs;
  }

  private pushMessage(archive: ScopeArchive, entry: StoredMessage): void {
    if (entry.rawMessageId && archive.messageByRawId.has(entry.rawMessageId)) {
      return;
    }
    archive.messages.push(entry);
    archive.messageByRef.set(entry.msgRef, entry);
    if (entry.rawMessageId) {
      archive.messageByRawId.set(entry.rawMessageId, entry);
    }
    while (archive.messages.length > MAX_MESSAGES_PER_SCOPE) {
      const removed = archive.messages.shift();
      if (removed) {
        archive.messageByRef.delete(removed.msgRef);
        if (removed.rawMessageId) archive.messageByRawId.delete(removed.rawMessageId);
      }
    }
  }

  recordInbound(
    inbound: QQInbound,
    displayName?: string,
    source = inbound,
  ): { msgRef: string; userRef: string; assetRefs: readonly string[] } {
    const archive = this.getArchive(inbound.groupId);
    const mapper = this.getMapper(inbound.groupId);
    mapper.registerSensitiveUserIds([inbound.userId, ...inbound.mentionedUserIds]);
    if (inbound.replyToMsgId) mapper.registerSensitiveMessageIds([inbound.replyToMsgId]);
    const rawMsgId = inbound.messageId ?? `syn-in-${++archive.syntheticSeq}-${inbound.ts}`;
    const msgRef = archive.mapper.toMsgRef(rawMsgId);
    const userRef = archive.mapper.toUserRef(inbound.userId);
    const parsedFromSegs =
      inbound.images === undefined && inbound.files === undefined && inbound.forwards === undefined && inbound.segments.length > 0
        ? parseMessageContent(inbound.segments, this.deps.botId)
        : undefined;
    const assetRefs = this.registerAssetsFromContent(archive, msgRef, inbound.userId, inbound.ts, {
      images: inbound.images ?? parsedFromSegs?.images,
      files: inbound.files ?? parsedFromSegs?.files,
      forwards: inbound.forwards ?? parsedFromSegs?.forwards,
    });
    if (inbound.messageId && !this.isMessageRecalled(inbound.groupId, inbound.messageId)) {
      assetRefs.push(...this.registerDirectVideos(archive, msgRef, inbound.userId, inbound.ts, inbound.segments));
    }
    this.pushMessage(archive, {
      msgRef,
      rawMessageId: inbound.messageId,
      userId: inbound.userId,
      userRef,
      speakerHint: displayName ?? inbound.sender?.card ?? inbound.sender?.nickname,
      text: inbound.text,
      forwardMatchText: forwardInspectionText(source),
      ts: inbound.ts,
      replyToMsgId: inbound.replyToMsgId,
      mentionedUserIds: [...inbound.mentionedUserIds],
      assetRefs,
      isBot: inbound.userId === this.deps.botId,
    });

    const stored = archive.messageByRef.get(msgRef);
    if (stored && assetRefs.length) stored.assetRefs = [...new Set([...stored.assetRefs, ...assetRefs])];

    return { msgRef, userRef, assetRefs };
  }

  recordBotOutbound(
    scopeId: string,
    text: string,
    messageId?: string,
    replyToMsgId?: string,
  ): string {
    const archive = this.getArchive(scopeId);
    const now = Date.now();
    const rawMsgId = messageId ?? `syn-bot-${++archive.syntheticSeq}-${now}`;
    const msgRef = archive.mapper.toMsgRef(rawMsgId);
    this.pushMessage(archive, {
      msgRef,
      rawMessageId: messageId,
      userId: this.deps.botId,
      userRef: 'bot',
      speakerHint: 'Susuro(Bot)',
      text,
      ts: now,
      replyToMsgId,
      mentionedUserIds: [],
      assetRefs: [],
      isBot: true,
    });
    return msgRef;
  }

  recordGroupFileUpload(upload: QQObservedFileUpload): string {
    const archive = this.getArchive(upload.groupId);
    const assetKey = upload.fileId ? `file:id:${upload.fileId}` : `file:upload:${upload.ts}:${upload.name}`;
    const asset = this.registerAsset(archive, {
      assetKey,
      kind: 'file',
      name: upload.name,
      senderUserId: upload.userId,
      ts: upload.ts,
      fileId: upload.fileId,
      busid: upload.busid,
      size: upload.size,
      url: upload.url,
    });
    return asset.assetRef;
  }

  private seedFromAwarenessIfNeeded(scopeId: string): void {
    const archive = this.getArchive(scopeId);
    if (archive.seededFromAwareness || !this.deps.awareness) return;
    if (this.deps.awareness.isDiskHydrated(scopeId)) {
      archive.seededFromAwareness = true;
    }
    const timeline = this.deps.awareness.getTimeline(scopeId, 120);
    if (timeline.length === 0) return;
    const beforeLen = archive.messages.length;
    archive.mapper.registerSensitiveUserIds(timeline.map(item => item.userId));
    for (const item of timeline) {
      if (item.kind !== 'message' && item.kind !== 'bot_reply') continue;
      if (item.recalled) continue;
      const rawMsgId = item.messageId ?? `tl-${item.id}`;
      const msgRef = archive.mapper.toMsgRef(rawMsgId);
      const userRef = archive.mapper.toUserRef(item.userId);
      this.pushMessage(archive, {
        msgRef,
        rawMessageId: item.messageId,
        userId: item.userId,
        userRef,
        speakerHint: item.displayName,
        text: item.text,
        ts: item.ts,
        replyToMsgId: item.replyPreview?.messageId,
        mentionedUserIds: [],
        assetRefs: [],
        isBot: item.isBot,
        needsHydration:
          item.imageCount > 0 ||
          item.hasForward ||
          item.text.includes('[图片]') ||
          item.text.includes('[视频]') ||
          item.text.includes('[文件:') ||
          item.text.includes('[合并转发'),
      });
    }
    if (archive.messages.length > beforeLen) {
      archive.messages.sort((a, b) => a.ts - b.ts);
    }
  }

  /**
   * Hydrate a stored message (or fetch a historical message missing from memory)
   * using OneBot get_msg so its images, files, and forwards become inspectable assets.
   */
  async hydrateMessageByRawId(scopeId: string, rawMessageId: string): Promise<StoredMessage | undefined> {
    this.seedFromAwarenessIfNeeded(scopeId);
    const archive = this.getArchive(scopeId);
    const existing = archive.messageByRawId.get(rawMessageId);
    if (this.isMessageRecalled(scopeId, rawMessageId)) return undefined;
    const existingHasExpectedAsset =
      existing &&
      (!existing.needsHydration &&
        !(['image', 'video'] as const).some(kind => existing.text.includes(kind === 'image' ? '[图片]' : '[视频]')
          && !existing.assetRefs.some(ref => archive.assetByRef.get(ref)?.kind === kind)));
    if (existingHasExpectedAsset) {
      return existing;
    }
    if (!this.deps.onebot) {
      return existing;
    }

    const rawRes = asRecord(
      await this.deps.onebot
        .query('get_msg', { message_id: numericId(rawMessageId) ?? rawMessageId })
        .catch(() => undefined),
    );
    if (this.isMessageRecalled(scopeId, rawMessageId)) return undefined;
    const sourceGroup = positiveId(rawRes?.group_id);
    const parsed = rawRes ? parseMessageContent(rawRes.message ?? rawRes.raw_message, this.deps.botId) : undefined;
    const sender = rawRes ? parseSender(rawRes.sender) : undefined;
    const uid = positiveId(rawRes?.user_id ?? asRecord(rawRes?.sender)?.user_id) ?? existing?.userId ?? 0;
    const privMatch = /^private:([1-9]\d*)$/u.exec(scopeId);
    const peerUserId = privMatch ? Number(privMatch[1]) : undefined;
    const scopeMismatch = privMatch
      ? (sourceGroup !== undefined || (uid > 0 && uid !== peerUserId && uid !== this.deps.botId))
      : (sourceGroup !== undefined && String(sourceGroup) !== scopeId);
    if (!rawRes || !parsed || scopeMismatch) {
      if (existing) existing.needsHydration = false;
      return existing;
    }

    const rawTime = numericId(rawRes.time);
    const ts = rawTime !== undefined && rawTime > 0 ? rawTime * 1000 : existing?.ts ?? Date.now();
    const msgRef = existing?.msgRef ?? archive.mapper.toMsgRef(rawMessageId);
    const assetRefs = this.registerAssetsFromContent(archive, msgRef, uid > 0 ? uid : undefined, ts, parsed);
    const confirmedVideoScope = privMatch
      ? (existing?.userId === uid || (uid === peerUserId && rawRes.message_type === 'private'))
      : String(sourceGroup) === scopeId || existing?.userId === uid;
    if (uid > 0 && confirmedVideoScope) {
      assetRefs.push(...this.registerDirectVideos(archive, msgRef, uid, ts, parsed.segments));
    }

    if (existing) {
      if (uid > 0 && existing.userId <= 0) {
        existing.userId = uid;
        existing.userRef = archive.mapper.toUserRef(uid);
      }
      if (!existing.speakerHint) {
        existing.speakerHint = sender?.card || sender?.nickname;
      }
      if (parsed.text && (!existing.text || existing.text === '[图片]')) {
        existing.text = parsed.text;
      }
      if (!existing.replyToMsgId && parsed.replyToMsgId) {
        existing.replyToMsgId = parsed.replyToMsgId;
      }
      if (assetRefs.length > 0) {
        const merged = new Set([...existing.assetRefs, ...assetRefs]);
        existing.assetRefs = [...merged];
      }
      existing.needsHydration = false;
      existing.forwardMatchText ??= forwardInspectionText(parsed);
      return existing;
    }

    const created: StoredMessage = {
      msgRef,
      rawMessageId,
      userId: uid,
      userRef: uid > 0 ? archive.mapper.toUserRef(uid) : 'u0',
      speakerHint: sender?.card || sender?.nickname,
      text: parsed.text || (assetRefs.length > 0 ? '[附件消息]' : ''),
      forwardMatchText: forwardInspectionText(parsed),
      ts,
      replyToMsgId: parsed.replyToMsgId,
      mentionedUserIds: [...parsed.mentionedUserIds],
      assetRefs,
      isBot: uid === this.deps.botId && this.deps.botId > 0,
      needsHydration: false,
    };
    this.pushMessage(archive, created);
    return created;
  }

  async getMessageAsync(
    scopeId: string,
    msgRef: string,
  ): Promise<{
    readonly found: boolean;
    readonly message?: ChatMessageDto;
    readonly reply_chain?: readonly { readonly msg_ref: string; readonly user_ref: string; readonly speaker: string; readonly text: string }[];
  }> {
    this.seedFromAwarenessIfNeeded(scopeId);
    const archive = this.getArchive(scopeId);
    const rawId = archive.mapper.resolveMessageId(msgRef.trim());
    if (rawId) {
      await this.hydrateMessageByRawId(scopeId, rawId);
    }
    return this.getMessage(scopeId, msgRef);
  }

  private toMessageDto(scopeId: string, archive: ScopeArchive, msg: StoredMessage): ChatMessageDto {
    const speaker = msg.isBot
      ? 'Susuro(Bot)'
      : archive.mapper.sanitizeText(this.resolveName(scopeId, msg.userId, msg.speakerHint));
    const sanitizedText = archive.mapper.sanitizeText(msg.text, uid => this.resolveName(scopeId, uid));
    const replyToRef = msg.replyToMsgId ? archive.mapper.toMsgRef(msg.replyToMsgId) : undefined;
    const mentions = msg.mentionedUserIds.map(uid => archive.mapper.toUserRef(uid));
    const assets = msg.assetRefs
      .map(ref => archive.assetByRef.get(ref))
      .filter((a): a is StoredAsset => a !== undefined)
      .filter(a => a.kind !== 'video' || !msg.rawMessageId || !this.isMessageRecalled(scopeId, msg.rawMessageId))
      .map(a => ({ asset_ref: a.assetRef, kind: a.kind, name: archive.mapper.sanitizeText(a.name) }));

    return {
      msg_ref: msg.msgRef,
      user_ref: msg.userRef,
      speaker,
      time: formatClockIso(msg.ts),
      ...(replyToRef ? { reply_to_ref: replyToRef } : {}),
      text: sanitizedText,
      mentions,
      assets,
    };
  }

  private ingestOneBotRawMessage(scopeId: string, archive: ScopeArchive, entryRaw: unknown): StoredMessage | undefined {
    const rec = asRecord(entryRaw);
    if (!rec) return undefined;
    const rawIdVal = numericId(rec.message_id) ?? (typeof rec.message_id === 'string' && rec.message_id.trim() ? rec.message_id.trim() : undefined);
    if (rawIdVal === undefined || rawIdVal === 0) return undefined;
    const rawMessageId = String(rawIdVal);
    if (this.isMessageRecalled(scopeId, rawMessageId)) return undefined;

    const uid = positiveId(rec.user_id ?? asRecord(rec.sender)?.user_id);
    if (!uid) return undefined;

    const sourceGroup = positiveId(rec.group_id);
    const privMatch = /^private:([1-9]\d*)$/u.exec(scopeId);
    if (privMatch) {
      const peerUserId = Number(privMatch[1]);
      if (sourceGroup !== undefined || (uid !== peerUserId && uid !== this.deps.botId)) return undefined;
    } else if (/^\d+$/u.test(scopeId)) {
      if (sourceGroup !== undefined && String(sourceGroup) !== scopeId) return undefined;
    } else {
      return undefined;
    }

    const parsed = parseMessageContent(rec.message ?? rec.raw_message, this.deps.botId);
    const sender = parseSender(rec.sender);
    const rawTime = numericId(rec.time);
    const ts = rawTime !== undefined && rawTime > 0 && rawTime <= Number.MAX_SAFE_INTEGER / 1000
      ? rawTime * 1000
      : Date.now();
    const isBot = uid === this.deps.botId && this.deps.botId > 0;
    const existing = archive.messageByRawId.get(rawMessageId);
    const msgRef = existing?.msgRef ?? archive.mapper.toMsgRef(rawMessageId);
    const mapper = this.getMapper(scopeId);
    mapper.registerSensitiveUserIds([uid, ...parsed.mentionedUserIds]);
    mapper.registerSensitiveMessageIds(parsed.replyToMsgId ? [rawMessageId, parsed.replyToMsgId] : [rawMessageId]);
    if (!isBot) {
      this.deps.awareness?.roster.observeSender(scopeId, uid, sender, ts);
    }

    const assetRefs = this.registerAssetsFromContent(archive, msgRef, uid, ts, parsed);
    assetRefs.push(...this.registerDirectVideos(archive, msgRef, uid, ts, parsed.segments));
    if (!parsed.text && assetRefs.length === 0) return existing;

    if (existing) {
      if (!existing.speakerHint) {
        existing.speakerHint = isBot ? 'Susuro(Bot)' : (sender?.card || sender?.nickname);
      }
      if (parsed.text && (!existing.text || existing.text === '[图片]')) {
        existing.text = parsed.text;
      }
      if (!existing.replyToMsgId && parsed.replyToMsgId) {
        existing.replyToMsgId = parsed.replyToMsgId;
      }
      if (assetRefs.length > 0) {
        existing.assetRefs = [...new Set([...existing.assetRefs, ...assetRefs])];
      }
      existing.needsHydration = false;
      existing.forwardMatchText ??= forwardInspectionText(parsed);
      return existing;
    }

    const created: StoredMessage = {
      msgRef,
      rawMessageId,
      userId: uid,
      userRef: archive.mapper.toUserRef(uid),
      speakerHint: isBot ? 'Susuro(Bot)' : (sender?.card || sender?.nickname),
      text: parsed.text || (assetRefs.length > 0 ? '[附件消息]' : ''),
      forwardMatchText: forwardInspectionText(parsed),
      ts,
      replyToMsgId: parsed.replyToMsgId,
      mentionedUserIds: [...parsed.mentionedUserIds],
      assetRefs,
      isBot,
      needsHydration: false,
    };
    this.pushMessage(archive, created);
    return created;
  }

  private async fetchOneBotHistoryPage(
    scopeId: string,
    opts: { readonly beforeRawMessageId?: string; readonly count?: number; readonly signal?: AbortSignal } = {},
  ): Promise<StoredMessage[]> {
    if (!this.deps.onebot) return [];
    const archive = this.getArchive(scopeId);
    const count = Math.max(1, Math.min(ONEBOT_HISTORY_PAGE_SIZE, Math.trunc(opts.count ?? ONEBOT_HISTORY_PAGE_SIZE)));
    const cursorParam = opts.beforeRawMessageId
      ? (numericId(opts.beforeRawMessageId) ?? opts.beforeRawMessageId)
      : undefined;

    let raw: unknown;
    if (/^\d+$/u.test(scopeId)) {
      raw = await this.deps.onebot.query('get_group_msg_history', {
        group_id: Number(scopeId),
        count,
        ...(cursorParam !== undefined ? { message_id: cursorParam } : {}),
      }, opts.signal);
    } else {
      const priv = /^private:([1-9]\d*)$/u.exec(scopeId);
      if (!priv) return [];
      raw = await this.deps.onebot.query('get_friend_msg_history', {
        user_id: Number(priv[1]),
        count,
        ...(cursorParam !== undefined ? { message_id: cursorParam } : {}),
      }, opts.signal);
    }

    const rec = asRecord(raw);
    const list = Array.isArray(raw)
      ? raw
      : Array.isArray(rec?.messages)
        ? rec.messages
        : [];
    if (list.length === 0) return [];

    const beforeLen = archive.messages.length;
    const byRef = new Map<string, StoredMessage>();
    for (const item of list) {
      const stored = this.ingestOneBotRawMessage(scopeId, archive, item);
      if (stored && !byRef.has(stored.msgRef)) {
        byRef.set(stored.msgRef, stored);
      }
    }
    if (archive.messages.length > beforeLen) {
      archive.messages.sort((a, b) => a.ts - b.ts);
    }
    return [...byRef.values()].sort((a, b) => a.ts - b.ts);
  }

  async syncRecentOneBotHistoryIfNeeded(scopeId: string, force = false): Promise<void> {
    if (!this.deps.onebot) return;
    const archive = this.getArchive(scopeId);
    if (!force && Date.now() - archive.onebotHistoryFetchedAt < ONEBOT_HISTORY_CACHE_TTL_MS) return;
    archive.onebotHistoryFetchedAt = Date.now();
    try {
      await this.fetchOneBotHistoryPage(scopeId, {
        count: ONEBOT_HISTORY_PAGE_SIZE,
        signal: AbortSignal.timeout(3_000),
      });
    } catch {
      // Optional OneBot endpoint
    }
  }

  private matchMessageDto(
    scopeId: string,
    archive: ScopeArchive,
    msg: StoredMessage,
    opts: {
      readonly targetUserRef?: string;
      readonly afterTs?: number;
      readonly beforeTs?: number;
      readonly kind: 'all' | 'text' | 'image' | 'file' | 'forward' | 'reply';
      readonly term: string;
    },
  ): ChatMessageDto | undefined {
    if (opts.targetUserRef && msg.userRef !== opts.targetUserRef) return undefined;
    if (opts.afterTs !== undefined && msg.ts < opts.afterTs) return undefined;
    if (opts.beforeTs !== undefined && msg.ts >= opts.beforeTs) return undefined;
    if (opts.kind === 'reply' && !msg.replyToMsgId) return undefined;
    if (opts.kind === 'image' || opts.kind === 'file' || opts.kind === 'forward') {
      const hasKind = msg.assetRefs.some(ref => archive.assetByRef.get(ref)?.kind === opts.kind);
      if (!hasKind) return undefined;
    }
    if (opts.kind === 'text' && msg.assetRefs.length > 0 && !msg.text.trim()) return undefined;
    const dto = this.toMessageDto(scopeId, archive, msg);
    if (opts.term) {
      const hay = `${dto.speaker}\n${dto.text}\n${dto.assets.map(a => a.name).join(' ')}`.toLowerCase();
      if (!hay.includes(opts.term)) return undefined;
    }
    return dto;
  }

  searchMessages(
    scopeId: string,
    opts: {
      readonly query?: string;
      readonly user_ref?: string;
      readonly kind?: 'all' | 'text' | 'image' | 'file' | 'forward' | 'reply';
      readonly before_msg_ref?: string;
      readonly limit?: number;
      readonly afterTs?: number;
      readonly beforeTs?: number;
      readonly offset?: number;
    } = {},
  ): ChatMessageDto[] {
    this.seedFromAwarenessIfNeeded(scopeId);
    const archive = this.getArchive(scopeId);
    const term = opts.query?.trim().toLowerCase() ?? '';
    const targetUserRef = opts.user_ref?.trim();
    const kind = opts.kind ?? 'all';
    const limit = Math.max(1, Math.min(50, Math.trunc(opts.limit ?? 20)));

    let upperIdx = archive.messages.length;
    if (opts.before_msg_ref) {
      const target = archive.messageByRef.get(opts.before_msg_ref.trim());
      if (target) {
        const idx = archive.messages.indexOf(target);
        if (idx >= 0) upperIdx = idx;
      }
    }

    const matched: ChatMessageDto[] = [];
    let skip = opts.offset ?? 0;
    for (let i = upperIdx - 1; i >= 0; i--) {
      const dto = this.matchMessageDto(scopeId, archive, archive.messages[i]!, {
        targetUserRef,
        afterTs: opts.afterTs,
        beforeTs: opts.beforeTs,
        kind,
        term,
      });
      if (!dto) continue;
      if (skip > 0) {
        skip -= 1;
        continue;
      }
      matched.push(dto);
      if (matched.length >= limit) break;
    }

    matched.reverse();
    return matched;
  }

  async searchMessagesAsync(
    scopeId: string,
    opts: {
      readonly query?: string;
      readonly user_ref?: string;
      readonly kind?: 'all' | 'text' | 'image' | 'file' | 'forward' | 'reply';
      readonly before_msg_ref?: string;
      readonly limit?: number;
      readonly afterTs?: number;
      readonly beforeTs?: number;
      readonly offset?: number;
    } = {},
  ): Promise<ChatMessageDto[]> {
    this.seedFromAwarenessIfNeeded(scopeId);
    await this.syncRecentOneBotHistoryIfNeeded(scopeId);
    const archive = this.getArchive(scopeId);
    if (opts.before_msg_ref && this.deps.onebot) {
      const rawId = archive.mapper.resolveMessageId(opts.before_msg_ref.trim());
      const target = archive.messageByRef.get(opts.before_msg_ref.trim());
      const idx = target ? archive.messages.indexOf(target) : -1;
      if (rawId && (idx === -1 || idx <= 1)) {
        await this.fetchOneBotHistoryPage(scopeId, {
          beforeRawMessageId: rawId,
          count: ONEBOT_HISTORY_PAGE_SIZE,
          signal: AbortSignal.timeout(3_000),
        }).catch(() => []);
      }
    }
    return this.searchMessages(scopeId, opts);
  }

  async searchMessagesFromOneBot(
    scopeId: string,
    opts: {
      readonly query?: string;
      readonly user_ref?: string;
      readonly kind?: 'all' | 'text' | 'image' | 'file' | 'forward' | 'reply';
      readonly before_msg_ref?: string;
      readonly limit?: number;
      readonly afterTs?: number;
      readonly beforeTs?: number;
      readonly offset?: number;
      readonly maxPages?: number;
    } = {},
  ): Promise<{
    readonly source: 'onebot';
    readonly count: number;
    readonly scanned: number;
    readonly pages: number;
    readonly hasMore: boolean;
    readonly next_before_msg_ref?: string;
    readonly messages: ChatMessageDto[];
  }> {
    if (!this.deps.onebot) {
      throw new Error('当前 OneBot 连接不可用，无法实时查询 QQ 历史记录');
    }
    this.seedFromAwarenessIfNeeded(scopeId);
    const archive = this.getArchive(scopeId);
    const term = opts.query?.trim().toLowerCase() ?? '';
    const targetUserRef = opts.user_ref?.trim();
    const kind = opts.kind ?? 'all';
    const limit = Math.max(1, Math.min(50, Math.trunc(opts.limit ?? 20)));
    const maxPages = Math.max(1, Math.min(ONEBOT_HISTORY_MAX_PAGES, Math.trunc(opts.maxPages ?? ONEBOT_HISTORY_MAX_PAGES)));
    let skip = Math.max(0, Math.trunc(opts.offset ?? 0));

    let cursorRawId = opts.before_msg_ref
      ? archive.mapper.resolveMessageId(opts.before_msg_ref.trim())
      : undefined;
    if (opts.before_msg_ref && !cursorRawId) {
      throw new Error('消息游标无效');
    }

    const visitedRawIds = new Set<string>(cursorRawId ? [cursorRawId] : []);
    const matched: ChatMessageDto[] = [];
    const signal = AbortSignal.timeout(ONEBOT_HISTORY_TIMEOUT_MS);
    let pages = 0;
    let scanned = 0;
    let exhausted = false;
    let lastOldestRawId: string | undefined;

    for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
      const page = await this.fetchOneBotHistoryPage(scopeId, {
        beforeRawMessageId: cursorRawId,
        count: ONEBOT_HISTORY_PAGE_SIZE,
        signal,
      });
      const fresh = page.filter(msg => !msg.rawMessageId || !visitedRawIds.has(msg.rawMessageId));
      if (fresh.length === 0) {
        exhausted = true;
        break;
      }
      for (const msg of fresh) {
        if (msg.rawMessageId) visitedRawIds.add(msg.rawMessageId);
      }
      pages += 1;
      scanned += fresh.length;

      for (let i = fresh.length - 1; i >= 0; i--) {
        const dto = this.matchMessageDto(scopeId, archive, fresh[i]!, {
          targetUserRef,
          afterTs: opts.afterTs,
          beforeTs: opts.beforeTs,
          kind,
          term,
        });
        if (!dto) continue;
        if (skip > 0) {
          skip -= 1;
          continue;
        }
        matched.push(dto);
        if (matched.length >= limit) break;
      }

      const oldestFresh = fresh[0];
      lastOldestRawId = oldestFresh?.rawMessageId;
      if (matched.length >= limit) break;
      if (opts.afterTs !== undefined && oldestFresh && oldestFresh.ts < opts.afterTs) {
        exhausted = true;
        break;
      }
      if (!lastOldestRawId || page.length < 2) {
        exhausted = true;
        break;
      }
      cursorRawId = lastOldestRawId;
    }

    matched.reverse();
    const nextBeforeRef = !exhausted && lastOldestRawId ? archive.mapper.toMsgRef(lastOldestRawId) : undefined;
    return {
      source: 'onebot',
      count: matched.length,
      scanned,
      pages,
      hasMore: !exhausted && Boolean(nextBeforeRef),
      ...(nextBeforeRef ? { next_before_msg_ref: nextBeforeRef } : {}),
      messages: matched,
    };
  }

  getMessage(
    scopeId: string,
    msgRef: string,
  ): {
    readonly found: boolean;
    readonly message?: ChatMessageDto;
    readonly reply_chain?: readonly { readonly msg_ref: string; readonly user_ref: string; readonly speaker: string; readonly text: string }[];
  } {
    this.seedFromAwarenessIfNeeded(scopeId);
    const archive = this.getArchive(scopeId);
    const msg = archive.messageByRef.get(msgRef.trim());
    if (!msg) return { found: false };

    const chain: Array<{ msg_ref: string; user_ref: string; speaker: string; text: string }> = [];
    if (msg.replyToMsgId && this.deps.awareness) {
      const rawChain = this.deps.awareness.extractReplyChain(scopeId, msg.replyToMsgId, 8);
      for (const item of rawChain) {
        chain.push({
          msg_ref: archive.mapper.toMsgRef(item.messageId),
          user_ref: archive.mapper.toUserRef(item.userId),
          speaker: archive.mapper.sanitizeText(item.speakerLabel),
          text: archive.mapper.sanitizeText(item.text, uid => this.resolveName(scopeId, uid)),
        });
      }
    }

    return {
      found: true,
      message: this.toMessageDto(scopeId, archive, msg),
      ...(chain.length > 0 ? { reply_chain: chain } : {}),
    };
  }

  getForwardReferenceText(scopeId: string, msgRef: string): string | undefined {
    this.seedFromAwarenessIfNeeded(scopeId);
    const message = this.getArchive(scopeId).messageByRef.get(msgRef);
    return message?.forwardMatchText ?? message?.text;
  }

  getVideoAsset(scopeId: string, assetRef: string): ChatVideoAsset | undefined {
    const archive = this.getArchive(scopeId);
    const asset = archive.assetByRef.get(assetRef);
    if (!asset?.video || !asset.msgRef) return undefined;
    const message = archive.messageByRef.get(asset.msgRef);
    if (!message?.rawMessageId || this.isMessageRecalled(scopeId, message.rawMessageId)) return undefined;
    return {
      messageId: message.rawMessageId,
      segmentIndex: asset.video.segmentIndex,
      senderId: message.userId,
      senderName: this.resolveName(scopeId, message.userId, message.speakerHint),
      timestamp: message.ts,
      source: asset.video.source,
    };
  }

  getVideoRefs(scopeId: string, messageId: string): string[] {
    const archive = this.getArchive(scopeId);
    if (this.isMessageRecalled(scopeId, messageId)) return [];
    return (archive.messageByRawId.get(messageId)?.assetRefs ?? [])
      .filter(ref => archive.assetByRef.get(ref)?.kind === 'video');
}

  getCurrentMemberName(scopeId: string, userId: string): string | undefined {
    const uid = Number(userId);
    const member = this.deps.awareness?.roster.getMember(scopeId, uid);
    const latest = this.getArchive(scopeId).messages.findLast(message => message.userId === uid && message.speakerHint);
    return member?.card || member?.nickname || latest?.speakerHint;
  }

  async listMembers(
    scopeId: string,
    opts: { readonly query?: string; readonly only_active?: boolean; readonly limit?: number; readonly include_aliases?: boolean } = {},
    history: readonly PersonIdentityHint[] = [],
  ): Promise<ChatMemberDto[]> {
    const archive = this.getArchive(scopeId);
    if (this.deps.awareness && /^\d+$/u.test(scopeId)) {
      await this.deps.awareness.roster.ensureFresh(scopeId, false).catch(() => {});
    } else if (scopeId.startsWith('private:') && archive.messages.length === 0) {
      await this.syncRecentOneBotHistoryIfNeeded(scopeId);
    }

    const roster = this.deps.awareness?.roster.getRoster(scopeId);
    const stats = this.deps.awareness?.getSpeakerStats(scopeId) ?? [];
    const statsMap = new Map(stats.map(s => [s.userId, s]));
    const hints = new Map(history.map(hint => [Number(hint.userId), hint]));
    const ids = new Set<number>();
    if (roster) {
      for (const uid of roster.members.keys()) ids.add(uid);
    }
    for (const s of stats) ids.add(s.userId);
    for (const m of archive.messages) ids.add(m.userId);
    for (const uid of hints.keys()) if (Number.isSafeInteger(uid) && uid > 0) ids.add(uid);
    this.getMapper(scopeId).registerSensitiveUserIds(ids);

    const now = Date.now();
    const cutoff5m = now - 300_000;
    const term = opts.query?.trim().toLowerCase() ?? '';
    const targetByRef = term ? archive.mapper.resolveUserId(term) : undefined;
    const limit = Math.max(1, Math.min(100, Math.trunc(opts.limit ?? 50)));

    const sortedIds = [...ids].filter(id => id > 0).sort((a, b) => a - b);
    const out: ChatMemberDto[] = [];
    for (const uid of sortedIds) {
      const m = roster?.members.get(uid);
      const statItem = statsMap.get(uid);
      const identity = hints.get(uid);
      const isBot = uid === this.deps.botId && this.deps.botId > 0;
      const lastActiveAt = Math.max(statItem?.lastActiveAt ?? 0, m?.lastActiveAt ?? 0, identity?.lastMessageAt ?? 0);
      const isActive5m = lastActiveAt >= cutoff5m;
      if (opts.only_active && !isActive5m && (statItem?.messageCount ?? 0) === 0) continue;

      const label = isBot
        ? 'Susuro(Bot)'
        : normalizePersonName(m?.card || m?.nickname || statItem?.displayName || '') || identity?.names[0] || '';
      const displayName = archive.mapper.sanitizeText(label);
      const aliases = [...new Set([m?.card, m?.nickname, ...(identity?.names ?? []), ...(identity?.aliases ?? [])]
        .flatMap(name => name ? [archive.mapper.sanitizeText(normalizePersonName(name))] : []))]
        .filter(name => name && name !== displayName && !isIdentityAlias(name));
      const role = isBot ? 'bot' : (m?.role ?? statItem?.qqRole ?? 'member');
      if (term && uid !== targetByRef) {
        const hay = `${displayName} ${aliases.join(' ')} ${role}`.toLowerCase();
        if (!hay.includes(term)) continue;
      }
      const userRef = archive.mapper.toUserRef(uid);
      out.push({
        user_ref: userRef,
        display_name: displayName || userRef,
        role,
        is_active_5m: isActive5m,
        recent_message_count: statItem?.messageCount ?? 0,
        aliases: opts.include_aliases === false ? [] : aliases,
        archive_message_count: identity?.archiveMessageCount ?? 0,
        profile_count: identity?.profileCount ?? 0,
      });
      if (out.length >= limit) break;
    }

    return out;
  }

  private async refreshGroupRootFilesIfNeeded(scopeId: string, archive: ScopeArchive): Promise<void> {
    if (!this.deps.onebot || !/^\d+$/u.test(scopeId)) return;
    if (Date.now() - archive.groupFilesFetchedAt < GROUP_FILES_CACHE_TTL_MS) return;
    archive.groupFilesFetchedAt = Date.now();
    try {
      const res = await this.deps.onebot.query('get_group_root_files', { group_id: Number(scopeId) });
      const rec = asRecord(res);
      const rawFiles = Array.isArray(rec?.files) ? rec.files : [];
      for (const rawFile of rawFiles) {
        const f = asRecord(rawFile);
        const fileId = typeof f?.file_id === 'string' && f.file_id.trim() ? f.file_id.trim() : undefined;
        const name = typeof f?.file_name === 'string' && f.file_name.trim() ? f.file_name.trim() : undefined;
        if (!fileId || !name) continue;
        const busid = numericId(f?.busid);
        const size = numericId(f?.file_size);
        const uploader = positiveId(f?.uploader);
        const uploadSec = numericId(f?.upload_time);
        this.registerAsset(archive, {
          assetKey: `file:id:${fileId}`,
          kind: 'file',
          name,
          senderUserId: uploader,
          ts: uploadSec !== undefined && uploadSec > 0 ? uploadSec * 1000 : Date.now(),
          fileId,
          ...(busid !== undefined && busid >= 0 ? { busid } : {}),
          ...(size !== undefined && size >= 0 ? { size } : {}),
        });
      }
    } catch {
      // Optional OneBot endpoint
    }
  }

  async listAssets(
    scopeId: string,
    opts: { readonly kind?: 'all' | AssetKind; readonly user_ref?: string; readonly query?: string; readonly limit?: number } = {},
  ): Promise<ChatAssetDto[]> {
    this.seedFromAwarenessIfNeeded(scopeId);
    const archive = this.getArchive(scopeId);
    const kind = opts.kind ?? 'all';
    await this.syncRecentOneBotHistoryIfNeeded(scopeId);
    if (kind === 'all' || kind === 'file') {
      await this.refreshGroupRootFilesIfNeeded(scopeId, archive);
    }

    const term = opts.query?.trim().toLowerCase() ?? '';
    const targetUserId = opts.user_ref ? archive.mapper.resolveUserId(opts.user_ref) : undefined;
    if (opts.user_ref && targetUserId === undefined) return [];
    const limit = Math.max(1, Math.min(50, Math.trunc(opts.limit ?? 20)));
    const out: ChatAssetDto[] = [];

    for (let i = archive.assets.length - 1; i >= 0; i--) {
      const a = archive.assets[i]!;
      if (kind !== 'all' && a.kind !== kind) continue;
      if (a.kind === 'video' && !this.getVideoAsset(scopeId, a.assetRef)) continue;
      if (targetUserId !== undefined && a.senderUserId !== targetUserId) continue;
      const senderUserRef = a.senderUserId ? archive.mapper.toUserRef(a.senderUserId) : undefined;
      const senderName = a.senderUserId ? this.resolveName(scopeId, a.senderUserId) : undefined;
      if (term) {
        const hay = `${a.assetRef} ${a.name} ${senderName ?? ''}`.toLowerCase();
        if (!hay.includes(term)) continue;
      }
      out.push({
        asset_ref: a.assetRef,
        kind: a.kind,
        name: a.name,
        ...(senderUserRef ? { sender_user_ref: senderUserRef } : {}),
        ...(senderName ? { sender_name: senderName } : {}),
        ...(a.msgRef ? { msg_ref: a.msgRef } : {}),
        time: formatClockIso(a.ts),
        ...(a.size !== undefined ? { size_bytes: a.size } : {}),
        ...(a.workspacePath ? { cached_workspace_path: a.workspacePath } : {}),
      });
      if (out.length >= limit) break;
    }

    out.reverse();
    return out;
  }

  private async ensureWorkspaceInboxPath(scopeId: string, relFileName: string): Promise<{ absPath: string; relPath: string }> {
    const relPath = `inbox/${sanitizeFilenameSegment(relFileName, 'asset.bin')}`;
    if (!this.deps.sandbox) {
      throw new Error('Sandbox workspace manager is unavailable');
    }
    const absPath = await this.deps.sandbox.resolveSafePath(scopeId, relPath);
    await mkdir(path.dirname(absPath), { recursive: true });
    return { absPath, relPath };
  }

  async stageChatAudio(
    scopeId: string,
    filename: string,
    bytes: Buffer,
  ): Promise<{ readonly workspace_path: string; readonly bytes: number }> {
    const sandbox = this.deps.sandbox;
    if (!sandbox) throw new Error('Sandbox workspace manager is unavailable');
    if (!bytes.byteLength || bytes.byteLength > MAX_FILE_DOWNLOAD_BYTES) {
      throw new Error('Audio is empty or exceeds the attachment limit');
    }
    const target = await this.ensureWorkspaceInboxPath(scopeId, filename);
    const existing = await lstat(target.absPath).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return undefined;
    });
    if (existing) {
      if (!existing.isFile() || existing.size !== bytes.byteLength
          || !(await readFile(target.absPath)).equals(bytes)) {
        throw new Error('Audio inbox target already contains different data');
      }
    } else {
      const quota = await sandbox.workspaces.checkQuota(scopeId);
      if (quota.fileCount >= quota.maxFiles || quota.totalBytes + bytes.byteLength > quota.maxBytes) {
        throw new Error('Audio exceeds the workspace quota');
      }
      await writeFile(target.absPath, bytes, { flag: 'wx', mode: 0o400 });
    }
    return { workspace_path: target.relPath, bytes: bytes.byteLength };
  }

  private async fetchMediaBytesFromAsset(scopeId: string, asset: StoredAsset, maxBytes: number, qqOnly = false): Promise<{ buffer: Buffer; contentType?: string }> {
    let failedUrl: string | undefined;
    let lastError: unknown;

    if (asset.url) {
      try {
        return await downloadBoundedBytes(asset.url, maxBytes, 15_000, qqOnly);
      } catch (err) {
        failedUrl = asset.url;
        lastError = err;
      }
    }

    if (this.deps.onebot) {
      let freshUrl: string | undefined;
      if (asset.kind === 'image') {
        if (asset.file) {
          const res = asRecord(await this.deps.onebot.query('get_image', { file: asset.file }).catch(() => undefined));
          if (typeof res?.base64 === 'string' && res.base64) {
            if (qqOnly && res.base64.length > Math.ceil(maxBytes / 3) * 4) throw new Error('Image exceeds size limit');
            const buf = Buffer.from(res.base64, 'base64');
            if (buf.byteLength > maxBytes) throw new Error('Image exceeds size limit');
            return { buffer: buf, contentType: 'image/png' };
          }
          if (typeof res?.url === 'string' && res.url !== failedUrl) {
            freshUrl = res.url;
          }
        }
        if (!freshUrl && asset.msgRef) {
          const rawMsgId = this.getArchive(scopeId).mapper.resolveMessageId(asset.msgRef);
          if (rawMsgId) {
            const msgRes = asRecord(
              await this.deps.onebot
                .query('get_msg', { message_id: numericId(rawMsgId) ?? rawMsgId })
                .catch(() => undefined),
            );
            const parsed = msgRes ? parseMessageContent(msgRes.message ?? msgRes.raw_message, this.deps.botId) : undefined;
            const matchedImg = parsed?.images.find(img =>
              (asset.file && img.file === asset.file && img.url && img.url !== failedUrl) ||
              (img.url && img.url !== failedUrl),
            );
            if (matchedImg?.url) {
              freshUrl = matchedImg.url;
            }
          }
        }
      } else if (asset.kind === 'file') {
        if (/^\d+$/u.test(scopeId) && asset.fileId) {
          const res = asRecord(
            await this.deps.onebot.query('get_group_file_url', {
              group_id: Number(scopeId),
              file_id: asset.fileId,
              ...(asset.busid !== undefined ? { busid: asset.busid } : {}),
            }).catch(() => undefined),
          );
          if (typeof res?.url === 'string' && res.url !== failedUrl) freshUrl = res.url;
        }
        if (!freshUrl && asset.fileId) {
          const res = asRecord(
            await this.deps.onebot.query('get_file', { file_id: asset.fileId }).catch(() => undefined),
          );
          if (typeof res?.base64 === 'string' && res.base64) {
            const buf = Buffer.from(res.base64, 'base64');
            if (buf.byteLength > maxBytes) throw new Error('File exceeds size limit');
            return { buffer: buf };
          }
          if (typeof res?.url === 'string' && res.url !== failedUrl) freshUrl = res.url;
        }
      }

      if (freshUrl) {
        try {
          return await downloadBoundedBytes(freshUrl, maxBytes, 15_000, qqOnly);
        } catch (err) {
          lastError = err;
        }
      }
    }

    if (lastError) {
      const detail = lastError instanceof Error ? lastError.message : String(lastError);
      throw new Error(`Failed to fetch media for ${asset.assetRef}: ${detail}`);
    }
    throw new Error(`No downloadable URL available for ${asset.assetRef}`);
  }

  async readAsset(scopeId: string, assetRef: string): Promise<ReadAssetResult> {
    const archive = this.getArchive(scopeId);
    const asset = archive.assetByRef.get(assetRef.trim());
    if (!asset) {
      throw new Error('Unknown asset_ref');
    }

    if (asset.kind === 'video') {
      if (!this.getVideoAsset(scopeId, assetRef)) throw new Error('视频不存在或已撤回');
      return { kind: 'video', asset_ref: asset.assetRef, msg_ref: asset.msgRef };
    }

    if (asset.kind === 'forward') {
      if (!this.deps.onebot || !asset.forwardId) {
        throw new Error('Forward message payload cannot be queried');
      }
      let raw = await this.deps.onebot.query('get_forward_msg', { id: asset.forwardId });
      if (!raw) {
        raw = await this.deps.onebot.query('get_forward_msg', { message_id: asset.forwardId });
      }
      const rec = asRecord(raw);
      const rawNodes = (Array.isArray(rec?.messages) ? rec.messages : Array.isArray(raw) ? raw : []).slice(0, 40)
        .flatMap(node => {
          const record = asRecord(node);
          const data = asRecord(record?.data) ?? record;
          if (!data) return [];
          const uid = positiveId(asRecord(data.sender)?.user_id ?? data.user_id ?? data.uin) ?? 0;
          return [{ data, uid }];
        });
      const mapper = this.getMapper(scopeId);
      mapper.registerSensitiveUserIds(rawNodes.map(node => node.uid));
      mapper.registerSensitiveMessageIds(rawNodes.flatMap(({ data }) => data.message_id == null ? [] : [String(data.message_id)]));
      const outMsgs: Array<{
        user_ref: string;
        speaker: string;
        time: string;
        text: string;
        assets: Array<{ asset_ref: string; kind: AssetKind; name: string }>;
      }> = [];

      for (const { data: nodeData, uid } of rawNodes) {
        const sender = parseSender(nodeData.sender);
        const userRef = uid > 0 ? archive.mapper.toUserRef(uid) : 'u0';
        const speaker = sender?.card || sender?.nickname || (typeof nodeData.nickname === 'string' && nodeData.nickname.trim()) || (uid > 0 ? this.resolveName(scopeId, uid) : '未知成员');
        const rawTime = numericId(nodeData.time);
        const ts = rawTime !== undefined && rawTime > 0 ? rawTime * 1000 : asset.ts;
        const parsed = parseMessageContent(nodeData.content ?? nodeData.message ?? nodeData.raw_message, this.deps.botId);
        const nestedRefs = this.registerAssetsFromContent(
          archive,
          asset.msgRef ?? asset.assetRef,
          uid > 0 ? uid : undefined,
          ts,
          parsed,
        );
        const nestedAssets = nestedRefs
          .map(ref => archive.assetByRef.get(ref))
          .filter((a): a is StoredAsset => a !== undefined)
          .map(a => ({ asset_ref: a.assetRef, kind: a.kind, name: mapper.sanitizeText(a.name) }));
        outMsgs.push({
          user_ref: userRef,
          speaker: mapper.sanitizeText(speaker, id => this.resolveName(scopeId, id)),
          time: formatClockIso(ts),
          text: archive.mapper.sanitizeText(parsed.text, id => this.resolveName(scopeId, id)),
          assets: nestedAssets,
        });
      }

      return {
        kind: 'forward',
        asset_ref: asset.assetRef,
        message_count: outMsgs.length,
        messages: outMsgs,
      };
    }

    if (asset.kind === 'image') {
      let buf: Buffer;
      let mimeType = asset.mimeType ?? 'image/png';
      if (asset.workspacePath && this.deps.sandbox) {
        const abs = await this.deps.sandbox.resolveSafePath(scopeId, asset.workspacePath);
        buf = await readFile(abs);
      } else {
        const downloaded = await this.fetchMediaBytesFromAsset(scopeId, asset, MAX_IMAGE_DOWNLOAD_BYTES);
        buf = downloaded.buffer;
        mimeType = downloaded.contentType?.split(';')[0]?.trim() || guessMimeFromExt(extFromImageMime(downloaded.contentType, asset.url ?? asset.file));
        const ext = extFromImageMime(mimeType, asset.url ?? asset.file);
        const target = await this.ensureWorkspaceInboxPath(scopeId, `${asset.assetRef}${ext}`);
        await writeFile(target.absPath, buf);
        asset.workspacePath = target.relPath;
        asset.mimeType = mimeType;
      }

      return {
        kind: 'image',
        asset_ref: asset.assetRef,
        workspace_path: asset.workspacePath ?? `inbox/${asset.assetRef}.png`,
        mime_type: mimeType,
        bytes: buf.byteLength,
        ...(buf.byteLength <= MAX_MCP_INLINE_IMAGE_BYTES ? { inline_base64: buf.toString('base64') } : {}),
      };
    }

    // kind === 'file'
    let buf: Buffer;
    let relPath = asset.workspacePath;
    if (relPath && this.deps.sandbox) {
      const abs = await this.deps.sandbox.resolveSafePath(scopeId, relPath);
      buf = await readFile(abs);
    } else {
      const downloaded = await this.fetchMediaBytesFromAsset(scopeId, asset, MAX_FILE_DOWNLOAD_BYTES);
      buf = downloaded.buffer;
      const target = await this.ensureWorkspaceInboxPath(scopeId, `${asset.assetRef}_${archive.mapper.sanitizeText(asset.name)}`);
      await writeFile(target.absPath, buf);
      relPath = target.relPath;
      asset.workspacePath = relPath;
      asset.mimeType = guessMimeFromExt(asset.name);
    }

    const mimeType = asset.mimeType ?? guessMimeFromExt(asset.name);
    const isText = mimeType.startsWith('text/') || mimeType === 'application/json' || TEXT_EXTENSIONS.has(path.extname(asset.name).toLowerCase());
    if (isText) {
      const preview = archive.mapper.sanitizeText(buf.toString('utf8')).slice(0, MAX_TEXT_PREVIEW_BYTES);
      return {
        kind: 'file',
        asset_ref: asset.assetRef,
        name: asset.name,
        workspace_path: relPath,
        mime_type: mimeType,
        bytes: buf.byteLength,
        text_preview: preview,
        truncated: buf.byteLength > MAX_TEXT_PREVIEW_BYTES,
      };
    }

    return {
      kind: 'file',
      asset_ref: asset.assetRef,
      name: asset.name,
      workspace_path: relPath,
      mime_type: mimeType,
      bytes: buf.byteLength,
    };
  }

  async listWorkspaceFiles(scopeId: string, subdir = '.'): Promise<WorkspaceFileEntry[]> {
    if (!this.deps.sandbox) return [];
    const targetDir = await this.deps.sandbox.resolveSafePath(scopeId, subdir || '.');
    const entries = await readdir(targetDir, { withFileTypes: true }).catch(() => []);
    const out: WorkspaceFileEntry[] = [];
    const ws = await this.deps.sandbox.workspaces.ensureWorkspace(scopeId);

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(targetDir, entry.name);
      const rel = path.relative(ws.workspaceDir, fullPath).replace(/\\/gu, '/');
      if (entry.isDirectory()) {
        out.push({ path: rel, type: 'directory' });
      } else if (entry.isFile()) {
        const st = await stat(fullPath).catch(() => undefined);
        out.push({ path: rel, type: 'file', ...(st ? { bytes: st.size } : {}) });
      }
      if (out.length >= 100) break;
    }

    out.sort((a, b) => a.path.localeCompare(b.path));
    return out;
  }

  async readWorkspaceFile(
    scopeId: string,
    relativePath: string,
    options?: { readonly startLine?: number; readonly maxLines?: number },
  ): Promise<ReadWorkspaceFileResult> {
    if (!this.deps.sandbox) {
      throw new Error('Sandbox workspace manager is unavailable');
    }
    const absPath = await this.deps.sandbox.resolveSafePath(scopeId, relativePath);
    const st = await stat(absPath);
    if (!st.isFile()) {
      throw new Error('Target path is not a regular file');
    }
    if (st.size > MAX_FILE_DOWNLOAD_BYTES) {
      throw new Error(`File exceeds ${MAX_FILE_DOWNLOAD_BYTES} byte read limit`);
    }
    const buf = await readFile(absPath);
    const mimeType = guessMimeFromExt(absPath);
    const cleanPath = relativePath.replace(/\\/gu, '/');
    if (mimeType.startsWith('image/')) {
      return {
        path: cleanPath,
        kind: 'image',
        mime_type: mimeType,
        bytes: buf.byteLength,
        ...(buf.byteLength <= MAX_MCP_INLINE_IMAGE_BYTES ? { inline_base64: buf.toString('base64') } : {}),
      };
    }
    if (isLikelyTextBuffer(buf, absPath, mimeType)) {
      const fullText = buf.toString('utf8');
      const lines = fullText.split(/\r?\n/u);
      const totalLines = lines.length;
      const startLine = options?.startLine !== undefined ? Math.max(1, Math.trunc(options.startLine)) : 1;
      const useLineSlice = options?.startLine !== undefined || options?.maxLines !== undefined;
      const maxLines = options?.maxLines !== undefined
        ? Math.max(1, Math.min(500, Math.trunc(options.maxLines)))
        : useLineSlice
          ? 200
          : totalLines;

      let sliceLines = lines.slice(startLine - 1, startLine - 1 + maxLines);
      let slicedText = sliceLines.join('\n');
      let truncated = false;
      const slicedBuf = Buffer.from(slicedText, 'utf8');
      if (slicedBuf.byteLength > MAX_WORKSPACE_TEXT_BYTES) {
        slicedText = slicedBuf.subarray(0, MAX_WORKSPACE_TEXT_BYTES).toString('utf8');
        sliceLines = slicedText.split(/\r?\n/u);
        truncated = true;
      }
      const endLine = sliceLines.length > 0 ? startLine + sliceLines.length - 1 : startLine - 1;
      const hasMore = truncated || endLine < totalLines;
      return {
        path: cleanPath,
        kind: 'text',
        mime_type: mimeType,
        bytes: buf.byteLength,
        content: slicedText,
        truncated: truncated || hasMore,
        total_lines: totalLines,
        start_line: startLine,
        end_line: endLine,
        has_more: hasMore,
      };
    }
    return {
      path: cleanPath,
      kind: 'binary',
      mime_type: mimeType,
      bytes: buf.byteLength,
    };
  }

  async findWorkspaceFiles(
    scopeId: string,
    options: {
      readonly subdir?: string;
      readonly pattern?: string;
      readonly extension?: string;
      readonly maxDepth?: number;
      readonly limit?: number;
    } = {},
  ): Promise<WorkspaceFileEntry[]> {
    if (!this.deps.sandbox) {
      throw new Error('Sandbox workspace manager is unavailable');
    }
    const targetDir = await this.deps.sandbox.resolveSafePath(scopeId, options.subdir || '.');
    const ws = await this.deps.sandbox.workspaces.ensureWorkspace(scopeId);
    const maxDepth = Math.max(1, Math.min(8, Math.trunc(options.maxDepth ?? 5)));
    const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 80)));
    const extFilter = options.extension?.trim()
      ? (options.extension.trim().startsWith('.') ? options.extension.trim().toLowerCase() : `.${options.extension.trim().toLowerCase()}`)
      : '';
    const pattern = options.pattern?.trim() ?? '';
    const out: WorkspaceFileEntry[] = [];

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (out.length >= limit || depth > maxDepth) return;
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (out.length >= limit) break;
        if (entry.isSymbolicLink()) continue;
        const fullPath = path.join(dir, entry.name);
        const rel = normalizeWorkspaceRelPath(ws.workspaceDir, fullPath);
        if (entry.isDirectory()) {
          if (!extFilter && (!pattern || matchesFilePattern(rel, pattern))) {
            const st = await stat(fullPath).catch(() => undefined);
            out.push({
              path: rel,
              type: 'directory',
              ...(st ? { mtime: st.mtime.toISOString() } : {}),
            });
          }
          if (depth < maxDepth) {
            await walk(fullPath, depth + 1);
          }
        } else if (entry.isFile()) {
          if (extFilter && path.extname(entry.name).toLowerCase() !== extFilter) continue;
          if (pattern && !matchesFilePattern(rel, pattern)) continue;
          const st = await stat(fullPath).catch(() => undefined);
          out.push({
            path: rel,
            type: 'file',
            ...(st ? { bytes: st.size, mtime: st.mtime.toISOString() } : {}),
          });
        }
      }
    };

    await walk(targetDir, 1);
    out.sort((a, b) => a.path.localeCompare(b.path));
    return out;
  }

  async searchWorkspaceFiles(
    scopeId: string,
    options: {
      readonly query: string;
      readonly subdir?: string;
      readonly filePattern?: string;
      readonly isRegex?: boolean;
      readonly caseSensitive?: boolean;
      readonly contextLines?: number;
      readonly limit?: number;
    },
  ): Promise<SearchWorkspaceResult> {
    if (!this.deps.sandbox) {
      throw new Error('Sandbox workspace manager is unavailable');
    }
    const query = options.query.trim();
    if (!query || query.length > 200) {
      throw new Error('query must be 1..200 characters');
    }

    let matcher: RegExp | undefined;
    if (options.isRegex) {
      try {
        matcher = new RegExp(query, options.caseSensitive ? 'u' : 'iu');
      } catch (err) {
        throw new Error(`Invalid regex pattern: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const targetDir = await this.deps.sandbox.resolveSafePath(scopeId, options.subdir || '.');
    const ws = await this.deps.sandbox.workspaces.ensureWorkspace(scopeId);
    const contextLines = Math.max(0, Math.min(5, Math.trunc(options.contextLines ?? 1)));
    const limit = Math.max(1, Math.min(100, Math.trunc(options.limit ?? 30)));
    const filePattern = options.filePattern?.trim() ?? '';
    const needle = options.caseSensitive ? query : query.toLowerCase();

    const matches: SearchWorkspaceMatch[] = [];
    let filesScanned = 0;
    let totalMatches = 0;
    let truncated = false;

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 8 || filesScanned >= MAX_WORKSPACE_SEARCH_SCANNED_FILES || matches.length >= limit) {
        if (filesScanned >= MAX_WORKSPACE_SEARCH_SCANNED_FILES || matches.length >= limit) {
          truncated = true;
        }
        return;
      }
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (filesScanned >= MAX_WORKSPACE_SEARCH_SCANNED_FILES || matches.length >= limit) {
          truncated = true;
          break;
        }
        if (entry.isSymbolicLink()) continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(fullPath, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        const rel = normalizeWorkspaceRelPath(ws.workspaceDir, fullPath);
        if (filePattern && !matchesFilePattern(rel, filePattern)) continue;
        const st = await stat(fullPath).catch(() => undefined);
        if (!st || st.size > MAX_WORKSPACE_SEARCH_FILE_BYTES) continue;

        filesScanned += 1;
        const buf = await readFile(fullPath).catch(() => undefined);
        if (!buf) continue;
        const mimeType = guessMimeFromExt(fullPath);
        if (!isLikelyTextBuffer(buf, fullPath, mimeType)) continue;

        const lines = buf.toString('utf8').split(/\r?\n/u);
        for (let i = 0; i < lines.length; i += 1) {
          const lineText = lines[i]!;
          let col = -1;
          if (matcher) {
            const m = matcher.exec(lineText);
            if (m) col = (m.index ?? 0) + 1;
          } else {
            const hay = options.caseSensitive ? lineText : lineText.toLowerCase();
            const pos = hay.indexOf(needle);
            if (pos !== -1) col = pos + 1;
          }
          if (col === -1) continue;

          totalMatches += 1;
          if (matches.length < limit) {
            const before = contextLines > 0 ? lines.slice(Math.max(0, i - contextLines), i) : undefined;
            const after = contextLines > 0 ? lines.slice(i + 1, i + 1 + contextLines) : undefined;
            matches.push({
              path: rel,
              line: i + 1,
              column: col,
              text: lineText.slice(0, 400),
              ...(before && before.length > 0 ? { before } : {}),
              ...(after && after.length > 0 ? { after } : {}),
            });
          } else {
            truncated = true;
            break;
          }
        }
      }
    };

    await walk(targetDir, 1);
    return {
      query,
      files_scanned: filesScanned,
      total_matches: totalMatches,
      truncated,
      matches,
    };
  }

  async statWorkspaceFile(scopeId: string, relativePath: string): Promise<StatWorkspaceFileResult> {
    if (!this.deps.sandbox) {
      throw new Error('Sandbox workspace manager is unavailable');
    }
    const absPath = await this.deps.sandbox.resolveSafePath(scopeId, relativePath);
    const st = await stat(absPath);
    const ws = await this.deps.sandbox.workspaces.ensureWorkspace(scopeId);
    const rel = normalizeWorkspaceRelPath(ws.workspaceDir, absPath) || '.';
    if (st.isDirectory()) {
      return {
        path: rel,
        type: 'directory',
        bytes: 0,
        mtime: st.mtime.toISOString(),
        mime_type: 'inode/directory',
        is_text: false,
      };
    }
    if (!st.isFile()) {
      throw new Error('Target path is neither regular file nor directory');
    }

    const mimeType = guessMimeFromExt(absPath);
    let isText = mimeType.startsWith('text/') || mimeType === 'application/json' || TEXT_EXTENSIONS.has(path.extname(absPath).toLowerCase());
    let lineCount: number | undefined;
    let sha256: string | undefined;

    if (st.size <= MAX_FILE_DOWNLOAD_BYTES) {
      const buf = await readFile(absPath);
      isText = isLikelyTextBuffer(buf, absPath, mimeType);
      sha256 = sha256Hex(buf);
      if (isText && st.size <= MAX_WORKSPACE_SEARCH_FILE_BYTES) {
        lineCount = buf.toString('utf8').split(/\r?\n/u).length;
      }
    }

    return {
      path: rel,
      type: 'file',
      bytes: st.size,
      mtime: st.mtime.toISOString(),
      mime_type: mimeType,
      is_text: isText,
      ...(lineCount !== undefined ? { line_count: lineCount } : {}),
      ...(sha256 !== undefined ? { sha256 } : {}),
    };
  }

  private async checkWriteQuota(scopeId: string, deltaBytes: number, newFiles: number): Promise<void> {
    if (!this.deps.sandbox) {
      throw new Error('Sandbox workspace manager is unavailable');
    }
    const quota = await this.deps.sandbox.workspaces.checkQuota(scopeId);
    if (quota.totalBytes + deltaBytes > quota.maxBytes || quota.fileCount + newFiles > quota.maxFiles) {
      throw new Error('Sandbox workspace quota exceeded');
    }
  }

  private async ensureWritablePath(scopeId: string, relativePath: string): Promise<{ absPath: string; relPath: string }> {
    if (!this.deps.sandbox) {
      throw new Error('Sandbox workspace manager is unavailable');
    }
    const clean = relativePath.trim();
    if (!clean || clean === '.') {
      throw new Error('Target workspace path is required');
    }
    if (isProtectedInboxPath(clean)) {
      throw new Error('inbox/ is read-only and cannot be modified or deleted');
    }
    const absPath = await this.deps.sandbox.resolveSafePath(scopeId, clean);
    const ws = await this.deps.sandbox.workspaces.ensureWorkspace(scopeId);
    const relPath = normalizeWorkspaceRelPath(ws.workspaceDir, absPath);
    if (!relPath || isProtectedInboxPath(relPath)) {
      throw new Error('Target path is protected inside workspace');
    }
    return { absPath, relPath };
  }

  async writeWorkspaceFile(
    scopeId: string,
    input: {
      readonly path: string;
      readonly content: string;
      readonly mode?: 'overwrite' | 'create_only' | 'append';
      readonly encoding?: 'utf8' | 'base64';
    },
  ): Promise<WriteWorkspaceFileResult> {
    const mode = input.mode ?? 'overwrite';
    const encoding = input.encoding ?? 'utf8';
    if (typeof input.content !== 'string') {
      throw new Error('content must be a string');
    }
    const contentBuf = encoding === 'base64'
      ? decodeStrictBase64(input.content)
      : Buffer.from(input.content, 'utf8');
    if (contentBuf.byteLength > MAX_WORKSPACE_WRITE_BYTES) {
      throw new Error(`Write payload exceeds ${MAX_WORKSPACE_WRITE_BYTES} byte limit`);
    }

    const { absPath, relPath } = await this.ensureWritablePath(scopeId, input.path);
    let existingBuf: Buffer | undefined;
    try {
      const st = await stat(absPath);
      if (!st.isFile()) {
        throw new Error('Target path exists and is not a regular file');
      }
      existingBuf = await readFile(absPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    const existed = existingBuf !== undefined;
    if (mode === 'create_only' && existed) {
      throw new Error(`File already exists: ${relPath}`);
    }

    const finalBuf = mode === 'append' && existingBuf
      ? Buffer.concat([existingBuf, contentBuf])
      : contentBuf;
    if (finalBuf.byteLength > MAX_WORKSPACE_WRITE_BYTES) {
      throw new Error(`Final file size exceeds ${MAX_WORKSPACE_WRITE_BYTES} byte limit`);
    }

    const previousBytes = existingBuf?.byteLength ?? 0;
    const deltaBytes = Math.max(0, finalBuf.byteLength - previousBytes);
    await this.checkWriteQuota(scopeId, deltaBytes, existed ? 0 : 1);

    await mkdir(path.dirname(absPath), { recursive: true });
    await writeFile(absPath, finalBuf);

    return {
      path: relPath,
      mode,
      encoding,
      created: !existed,
      bytes: finalBuf.byteLength,
      previous_bytes: previousBytes,
      sha256: sha256Hex(finalBuf),
    };
  }

  async editWorkspaceFile(
    scopeId: string,
    input: {
      readonly path: string;
      readonly target: string;
      readonly replacement: string;
      readonly replaceAll?: boolean;
    },
  ): Promise<EditWorkspaceFileResult> {
    if (!input.target) {
      throw new Error('target must be a non-empty string');
    }
    if (typeof input.replacement !== 'string') {
      throw new Error('replacement must be a string');
    }

    const { absPath, relPath } = await this.ensureWritablePath(scopeId, input.path);
    const st = await stat(absPath);
    if (!st.isFile()) {
      throw new Error('Target path is not a regular file');
    }
    if (st.size > MAX_WORKSPACE_WRITE_BYTES) {
      throw new Error(`File exceeds ${MAX_WORKSPACE_WRITE_BYTES} byte edit limit`);
    }

    const prevBuf = await readFile(absPath);
    const mimeType = guessMimeFromExt(absPath);
    if (!isLikelyTextBuffer(prevBuf, absPath, mimeType)) {
      throw new Error('Cannot edit binary file');
    }

    const prevText = prevBuf.toString('utf8');
    const occurrences = prevText.split(input.target).length - 1;
    if (occurrences === 0) {
      throw new Error('Target text not found in file');
    }
    if (!input.replaceAll && occurrences > 1) {
      throw new Error('Target string matched multiple locations; provide more context or set replace_all=true');
    }

    const nextText = input.replaceAll
      ? prevText.split(input.target).join(input.replacement)
      : prevText.replace(input.target, () => input.replacement);
    const nextBuf = Buffer.from(nextText, 'utf8');
    if (nextBuf.byteLength > MAX_WORKSPACE_WRITE_BYTES) {
      throw new Error(`Edited file size exceeds ${MAX_WORKSPACE_WRITE_BYTES} byte limit`);
    }

    const deltaBytes = Math.max(0, nextBuf.byteLength - prevBuf.byteLength);
    await this.checkWriteQuota(scopeId, deltaBytes, 0);
    await writeFile(absPath, nextBuf);

    return {
      path: relPath,
      replacements: input.replaceAll ? occurrences : 1,
      bytes: nextBuf.byteLength,
      previous_bytes: prevBuf.byteLength,
      sha256: sha256Hex(nextBuf),
    };
  }

  async deleteWorkspaceFile(scopeId: string, relativePath: string): Promise<DeleteWorkspaceFileResult> {
    const { absPath, relPath } = await this.ensureWritablePath(scopeId, relativePath);
    const st = await stat(absPath);
    if (!st.isFile()) {
      throw new Error('Target path is not a regular file (directory deletion is disabled)');
    }
    await rm(absPath, { force: false });
    return {
      path: relPath,
      deleted: true,
      previous_bytes: st.size,
    };
  }

  async makeWorkspaceDir(scopeId: string, relativePath: string): Promise<MakeWorkspaceDirResult> {
    const { absPath, relPath } = await this.ensureWritablePath(scopeId, relativePath);
    await mkdir(absPath, { recursive: true });
    return {
      path: relPath,
      created: true,
    };
  }

  /**
   * Collect and materialize inbound images (direct attachments and quoted-message images)
   * so the ACP prompt can attach them natively as multimodal image blocks.
   */
  async collectPromptImages(
    scopeId: string,
    opts: {
      readonly inboundAssetRefs?: readonly string[];
      readonly replyToMsgId?: string;
      readonly maxImages?: number;
    },
  ): Promise<Array<{ readonly assetRef: string; readonly workspacePath: string; readonly mimeType: string; readonly data: string }>> {
    this.seedFromAwarenessIfNeeded(scopeId);
    const archive = this.getArchive(scopeId);
    const candidateRefs: string[] = [];

    for (const ref of opts.inboundAssetRefs ?? []) {
      if (archive.assetByRef.get(ref)?.kind === 'image') {
        candidateRefs.push(ref);
      }
    }

    if (opts.replyToMsgId) {
      const quotedMsg = await this.hydrateMessageByRawId(scopeId, opts.replyToMsgId);
      for (const ref of quotedMsg?.assetRefs ?? []) {
        if (archive.assetByRef.get(ref)?.kind === 'image') {
          candidateRefs.push(ref);
        }
      }
    }

    const maxImages = Math.max(1, Math.min(8, Math.trunc(opts.maxImages ?? 4)));
    const uniqueRefs = [...new Set(candidateRefs)].slice(0, maxImages);
    const out: Array<{ assetRef: string; workspacePath: string; mimeType: string; data: string }> = [];

    for (const assetRef of uniqueRefs) {
      try {
        const res = await this.readAsset(scopeId, assetRef);
        if (res.kind === 'image' && res.inline_base64) {
          out.push({
            assetRef: res.asset_ref,
            workspacePath: res.workspace_path,
            mimeType: res.mime_type,
            data: res.inline_base64,
          });
        }
      } catch (err) {
        process.stderr.write(
          `[susuro:chat] failed to preload prompt image ${assetRef}: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }

    return out;
  }

  /** Read one image for the asynchronous vision service without writing a workspace file. */
  async readImageForVision(scopeId: string, assetRef: string): Promise<{ readonly mimeType: string; readonly data: string }> {
    const asset = this.getArchive(scopeId).assetByRef.get(assetRef);
    if (!asset || asset.kind !== 'image') throw new Error('Image asset is unavailable');
    if (asset.workspacePath && this.deps.sandbox) {
      const abs = await this.deps.sandbox.resolveSafePath(scopeId, asset.workspacePath);
      const buffer = await readFile(abs);
      if (!buffer.length || buffer.length > MAX_IMAGE_DOWNLOAD_BYTES) throw new Error('Image exceeds size limit');
      return { mimeType: asset.mimeType ?? guessMimeFromExt(asset.workspacePath), data: buffer.toString('base64') };
    }
    const downloaded = await this.fetchMediaBytesFromAsset(scopeId, asset, MAX_IMAGE_DOWNLOAD_BYTES, true);
    if (!downloaded.buffer.length) throw new Error('Image is empty');
    const bytes = downloaded.buffer;
    const mimeType = rasterImageMime(bytes)
      ?? (['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii')) ? 'image/gif' : undefined);
    if (!mimeType) throw new Error('Unsupported image format');
    return { mimeType, data: downloaded.buffer.toString('base64') };
  }

  async readWorkspaceRasterImage(scopeId: string, relativePath: string): Promise<WorkspaceRasterImage> {
    if (!this.deps.sandbox) throw new Error('工作区不可用');
    const absPath = await this.deps.sandbox.resolveSafePath(scopeId, relativePath);
    const info = await stat(absPath);
    if (!info.isFile() || info.size <= 0 || info.size > MAX_GENERATED_IMAGE_BYTES) {
      throw new Error('工作区图片为空或超过 4 MiB');
    }
    const bytes = await readFile(absPath);
    const mimeType = rasterImageMime(bytes);
    if (!mimeType || bytes.byteLength > MAX_GENERATED_IMAGE_BYTES) throw new Error('工作区图片需为 PNG、JPEG 或 WebP');
    return { bytes, mimeType };
  }

  async stageGeneratedImage(scopeId: string, image: WorkspaceRasterImage, signal: AbortSignal): Promise<string> {
    const { bytes, mimeType } = image;
    if (!bytes.length || bytes.byteLength > MAX_GENERATED_IMAGE_BYTES || rasterImageMime(bytes) !== mimeType) {
      throw new Error('生成图片格式无效或超过 4 MiB');
    }
    const extension = mimeType === 'image/jpeg' ? 'jpg' : mimeType.split('/')[1];
    const { absPath, relPath } = await this.ensureWritablePath(scopeId, `outbox/generated-${randomUUID()}.${extension}`);
    await this.checkWriteQuota(scopeId, bytes.byteLength, 1);
    signal.throwIfAborted();
    await mkdir(path.dirname(absPath), { recursive: true });
    await writeFile(absPath, bytes, { flag: 'wx', mode: 0o600, signal })
      .catch(async error => {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') await rm(absPath, { force: true }).catch(() => {});
        throw error;
      });
    return relPath;
  }

  async resolveOutboundImage(
    scopeId: string,
    input: { readonly assetRef?: string; readonly workspacePath?: string; readonly base64?: string },
  ): Promise<{ readonly base64DataUri: string; readonly label: string }> {
    if (input.base64 !== undefined) {
      const buf = decodeStrictBase64(input.base64);
      if (buf.byteLength === 0) throw new Error('Inline base64 image cannot be empty');
      if (buf.byteLength > MAX_WORKSPACE_WRITE_BYTES) {
        throw new Error(`Inline base64 image exceeds ${MAX_WORKSPACE_WRITE_BYTES} byte limit`);
      }
      return {
        base64DataUri: `base64://${buf.toString('base64')}`,
        label: `inline-image-${buf.byteLength}B`,
      };
    }
    if (input.workspacePath) {
      if (!this.deps.sandbox) throw new Error('Sandbox workspace unavailable');
      const absPath = await this.deps.sandbox.resolveSafePath(scopeId, input.workspacePath);
      const buf = await readFile(absPath);
      if (buf.byteLength > MAX_IMAGE_DOWNLOAD_BYTES) throw new Error('Outbound image exceeds size limit');
      return {
        base64DataUri: `base64://${buf.toString('base64')}`,
        label: path.basename(absPath),
      };
    }
    if (input.assetRef) {
      const res = await this.readAsset(scopeId, input.assetRef);
      if (res.kind !== 'image') throw new Error(`Asset ${input.assetRef} is not an image`);
      if (!this.deps.sandbox) throw new Error('Sandbox workspace unavailable');
      const absPath = await this.deps.sandbox.resolveSafePath(scopeId, res.workspace_path);
      const buf = await readFile(absPath);
      return {
        base64DataUri: `base64://${buf.toString('base64')}`,
        label: res.asset_ref,
      };
    }
    throw new Error('Image requires workspace_path, asset_ref, or base64');
  }

  async resolveOutboundFile(
    scopeId: string,
    input: { readonly assetRef?: string; readonly workspacePath?: string; readonly name?: string },
  ): Promise<{ readonly base64DataUri: string; readonly fileName: string; readonly bytes: number }> {
    if (!this.deps.sandbox) throw new Error('Sandbox workspace unavailable');
    let relPath = input.workspacePath;
    let defaultName = input.workspacePath ? path.basename(input.workspacePath) : undefined;
    if (!relPath && input.assetRef) {
      const res = await this.readAsset(scopeId, input.assetRef);
      if (res.kind !== 'file') throw new Error(`Asset ${input.assetRef} is not a file`);
      relPath = res.workspace_path;
      defaultName = res.name;
    }
    if (!relPath) {
      throw new Error('send_file requires workspace_path or asset_ref');
    }
    const absPath = await this.deps.sandbox.resolveSafePath(scopeId, relPath);
    const st = await stat(absPath);
    if (!st.isFile()) throw new Error('Target path is not a file');
    if (st.size <= 0 || st.size > MAX_OUTBOUND_FILE_BYTES) {
      throw new Error(`File size must be between 1 byte and ${MAX_OUTBOUND_FILE_BYTES} bytes`);
    }
    const buf = await readFile(absPath);
    const fileName = sanitizeFilenameSegment(input.name ?? defaultName ?? 'attachment.bin', 'attachment.bin');
    return {
      base64DataUri: `base64://${buf.toString('base64')}`,
      fileName,
      bytes: buf.byteLength,
    };
  }
}
