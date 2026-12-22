import type { BrowserService } from '../browser/service.js';
import type { SocialService } from '../social/service.js';
import { textLinks } from '../onebot/social-links.js';
import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AwarenessEngine } from '../infra/awareness/engine.js';
import {
  GLOBAL_PERSONA_SCOPE_KEY,
  type MemberPersonaStore,
  type PersonaImageSource,
  type PersonaNoteSource,
  type ResolvedMemberPersona,
} from '../infra/personas/store.js';
import {
  ImageGenerationError,
  MAX_GENERATED_IMAGE_BYTES,
  rasterImageMime,
  type ImageReferenceInput,
  type WorkspaceRasterImage,
} from '../infra/gateway/images.js';
import {
  convertGifFirstFrameToPng,
  isGifBuffer,
  type NamedRasterReference,
} from '../infra/gateway/image-compose.js';
import { isIdentityAlias, normalizePersonName } from '../infra/memory/identities.js';
import type { PersonIdentityHint } from '../infra/memory/people.js';
import { sanitizeFilenameSegment } from '../infra/sandbox/filename.js';
import type { SandboxManager } from '../infra/sandbox/manager.js';
import type { OneBotClient, QQObservedFileUpload } from '../onebot/client.js';
import {
  DEFAULT_GROUP_FILE_PAGE_SIZE, GroupFilePageError, GroupFilePageInputError, QqGroupFileDirectory,
  type GroupFilePage, type GroupFilePageRequest,
} from '../onebot/group-files.js';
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
import {
  MAX_QQ_AVATAR_BYTES,
  buildGroupAvatarUrls,
  buildUserAvatarUrls,
  detectAvatarImageMime,
  downloadQqBoundedBytes,
  fetchQqAvatarBytes,
  formatEpochClock,
  normalizeQqImageUrl,
  normalizeRawGroupFileSystemInfo,
  normalizeRawGroupHonors,
  normalizeRawGroupInfo,
  normalizeRawGroupNotices,
  normalizeRawMemberProfile,
  type NormalizedGroupFile,
  type NormalizedGroupHonorMember,
} from './qq-profile.js';
import { MAX_INLINE_FILE_BYTES } from './reply-format.js';
import {
  MAX_VIDEO_BYTES, detectVideoMime, downloadVideo, videoFileMime,
  type ChatVideoAsset, type ChatVideoEvidence, type LocalVideoFile,
} from './video.js';

const MAX_MESSAGES_PER_SCOPE = 500;
const MAX_ASSETS_PER_SCOPE = 300;
const MAX_GROUP_FILE_ASSETS_PER_SCOPE = 2000;
const MAX_IMAGE_DOWNLOAD_BYTES = 10 * 1024 * 1024;
const MAX_FILE_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const MAX_OUTBOUND_FILE_BYTES = 8 * 1024 * 1024;
const MAX_MCP_INLINE_IMAGE_BYTES = MAX_GENERATED_IMAGE_BYTES;
const MAX_TEXT_PREVIEW_BYTES = 16 * 1024;
const MAX_WORKSPACE_TEXT_BYTES = 32 * 1024;
const MAX_WORKSPACE_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_WORKSPACE_SEARCH_FILE_BYTES = 4 * 1024 * 1024;
const MAX_WORKSPACE_SEARCH_SCANNED_FILES = 400;
const GROUP_FILE_CURSOR_TTL_MS = 15 * 60_000;
const MAX_GROUP_FILE_CURSORS = 2048;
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
  readonly assets: readonly { readonly asset_ref: string; readonly kind: AssetKind; readonly name: string; readonly video_inspectable?: boolean }[];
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

export interface ChatAvatarDto {
  readonly available: boolean;
  readonly workspace_path?: string;
  readonly mime_type?: string;
  readonly bytes?: number;
  readonly error?: string;
}

export interface ChatMemberLocationDto {
  readonly display: string;
  readonly country?: string;
  readonly province?: string;
  readonly city?: string;
  readonly area?: string;
  readonly hometown?: string;
}

export interface ChatMemberPersonaDto {
  readonly scope_type: 'group' | 'private';
  readonly user_ref: string;
  readonly display_name: string;
  readonly has_custom_image: boolean;
  readonly has_appearance_note: boolean;
  readonly image_source: PersonaImageSource;
  readonly note_source: PersonaNoteSource;
  readonly appearance_note?: string;
  readonly mime_type?: string;
  readonly bytes?: number;
  readonly updated_at?: string;
  readonly has_global_override: boolean;
  readonly has_group_override: boolean;
}

export interface ChatMemberPersonaResult {
  readonly persona: ChatMemberPersonaDto;
  readonly personaImage?: { readonly data: string; readonly mimeType: string };
}

export interface ChatMemberProfileDto {
  readonly user_ref: string;
  readonly scope_type: 'group' | 'private';
  readonly display_name: string;
  readonly nickname?: string;
  readonly card?: string;
  readonly role: string;
  readonly sex?: string;
  readonly age?: number;
  readonly birthday?: string;
  readonly signature?: string;
  readonly qq_level?: number;
  readonly group_level?: string;
  readonly title?: string;
  readonly title_expire_time?: string;
  readonly join_time?: string;
  readonly last_sent_time?: string;
  readonly shut_up_until?: string;
  readonly is_active_5m: boolean;
  readonly recent_message_count: number;
  readonly location: ChatMemberLocationDto | null;
  readonly avatar?: ChatAvatarDto;
  readonly returned_image_source?: 'custom_persona' | 'qq_avatar';
  readonly persona?: ChatMemberPersonaDto;
}

export interface ChatMemberProfileResult {
  readonly profile: ChatMemberProfileDto;
  readonly avatarImage?: { readonly data: string; readonly mimeType: string };
}

export interface ChatGroupNoticeDto {
  readonly notice_id?: string;
  readonly sender_user_ref?: string;
  readonly sender_name?: string;
  readonly publish_time?: string;
  readonly text: string;
  readonly image_count: number;
  readonly pinned?: boolean;
}

export interface ChatGroupHonorMemberDto {
  readonly user_ref: string;
  readonly display_name: string;
  readonly description?: string;
  readonly day_count?: number;
}

export interface ChatGroupInfoDto {
  readonly scope_type: 'group';
  readonly group_name?: string;
  readonly member_count?: number;
  readonly max_member_count?: number;
  readonly group_memo?: string;
  readonly group_create_time?: string;
  readonly group_level?: number;
  readonly all_shut?: boolean;
  readonly owner?: { readonly user_ref: string; readonly display_name: string };
  readonly admins: readonly { readonly user_ref: string; readonly display_name: string }[];
  readonly notices: readonly ChatGroupNoticeDto[];
  readonly honors?: {
    readonly current_talkative?: ChatGroupHonorMemberDto;
    readonly talkative_list: readonly ChatGroupHonorMemberDto[];
    readonly performer_list: readonly ChatGroupHonorMemberDto[];
    readonly legend_list: readonly ChatGroupHonorMemberDto[];
    readonly strong_newbie_list: readonly ChatGroupHonorMemberDto[];
    readonly emotion_list: readonly ChatGroupHonorMemberDto[];
  };
  readonly avatar?: ChatAvatarDto;
}

export interface ChatGroupInfoResult {
  readonly group: ChatGroupInfoDto;
  readonly avatarImage?: { readonly data: string; readonly mimeType: string };
}

export interface ChatGroupFileSystemDto {
  readonly file_count?: number;
  readonly limit_count?: number;
  readonly used_space_bytes?: number;
  readonly total_space_bytes?: number;
}

export interface ChatGroupFolderDto {
  readonly folder_ref: string;
  readonly folder_name: string;
  readonly create_time?: string;
  readonly creator_user_ref?: string;
  readonly creator_name?: string;
  readonly total_file_count?: number;
}

export interface ChatGroupFileDto {
  readonly asset_ref: string;
  readonly name: string;
  readonly video_inspectable?: boolean;
  readonly size_bytes?: number;
  readonly upload_time?: string;
  readonly modify_time?: string;
  readonly dead_time?: string;
  readonly download_times?: number;
  readonly uploader_user_ref?: string;
  readonly uploader_name?: string;
  readonly cached_workspace_path?: string;
}

export interface ChatGroupFilesDto {
  readonly folder_ref?: string;
  readonly query?: string;
  readonly has_more: boolean;
  readonly next_cursor?: string;
  readonly total_matches?: number;
  readonly system_info?: ChatGroupFileSystemDto;
  readonly folder_count: number;
  readonly file_count: number;
  readonly folders: readonly ChatGroupFolderDto[];
  readonly files: readonly ChatGroupFileDto[];
}

export interface GroupFileListingOptions {
  readonly folderId?: string;
  readonly query?: string;
  readonly cursor?: string;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export interface ScopedGroupFilePage extends Omit<GroupFilePage, 'next'> {
  readonly folderId?: string;
  readonly query?: string;
  readonly nextCursor?: string;
}

export interface ChatAssetDto {
  readonly asset_ref: string;
  readonly kind: AssetKind;
  readonly name: string;
  readonly video_inspectable?: boolean;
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
      readonly workspace_path: string;
      readonly mime_type: string;
      readonly bytes: number;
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
      readonly video_inspectable?: boolean;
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

interface StoredImageSource {
  readonly messageId?: string;
  readonly position?: { readonly index: number; readonly count: number };
  urls: string[];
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
  readonly image?: StoredImageSource;
  readonly video?: { readonly segmentIndex: number; readonly source: QQSegment['data'] };
  readonly videoFileSegment?: number;
  readonly videoMessageId?: string;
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
  readonly groupFileAssets: StoredAsset[];
  readonly assetByRef: Map<string, StoredAsset>;
  readonly assetByKey: Map<string, StoredAsset>;
  readonly recalledVideos: Set<string>;
  seededFromAwareness: boolean;
  onebotHistoryFetchedAt: number;
  syntheticSeq: number;
}

function formatClockIso(ts: number): string {
  return new Date(ts).toISOString().slice(0, 19).replace('T', ' ');
}

function guessMimeFromExt(filePath: string): string {
  const videoMime = videoFileMime(filePath);
  if (videoMime) return videoMime;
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

function rememberImageUrl(image: StoredImageSource, url: string): void {
  image.urls = [url, ...image.urls.filter(known => known !== url)].slice(0, 2);
}

const AVATAR_CACHE_TTL_MS = 600_000;
const AVATAR_EXTS = ['.jpg', '.png', '.webp', '.gif'] as const;

/**
 * Per-conversation rich context archive, asset/media materializer, and opaque handle registry.
 */
export class ChatContextStore {
  private videoFileCache?: { readonly asset: StoredAsset; readonly scopeId: string; readonly bytes: Buffer; readonly expires: number };
  private videoFileCacheTimer?: NodeJS.Timeout;
  private readonly archives = new Map<string, ScopeArchive>();
  private readonly groupFileDirectory?: QqGroupFileDirectory;
  private readonly groupFileCursors = new Map<string, {
    readonly scopeId: string;
    readonly request: GroupFilePageRequest;
    readonly expires: number;
  }>();
  private identityHooks?: ChatIdentityHooks;
  private readonly knownIdentities = new WeakMap<OpaqueIdMapper, ReturnType<ChatIdentityHooks['knownIds']>>();

  constructor(
    private readonly deps: {
      readonly botId: number;
      readonly awareness?: AwarenessEngine;
      readonly onebot?: OneBotClient;
      readonly sandbox?: SandboxManager;
      readonly personas?: MemberPersonaStore;
      readonly getManagedGroupIds?: () => readonly number[];
      readonly social?: SocialService;
      readonly browser?: BrowserService;
    },
  ) {
    if (deps.onebot) this.groupFileDirectory = new QqGroupFileDirectory(deps.onebot);
  }

  get browser() { return this.deps.browser; }
  get social() { return this.deps.social; }

  /** Resolve a known chat message only. Older timelines can lack the original card segment. */
  async socialForMessage(scope: string, id: string) {
    const service = this.social;
    if (!service?.enabled(scope) || this.isMessageRecalled(scope, id)) return [];
    const known = service.list(scope, id);
    if (known.length) return known;
    this.seedFromAwarenessIfNeeded(scope);
    const stored = this.getArchive(scope).messageByRawId.get(id);
    let links = textLinks(stored?.text ?? '');
    if ((!stored || !stored.text.trim() || stored.text === '[分享卡片]' || stored.text === '[链接卡片]') && this.deps.onebot) {
      const raw = asRecord(await this.deps.onebot.query('get_msg', { message_id: numericId(id) ?? id }, AbortSignal.timeout(5000)));
      const belongs = scope.startsWith('private:')
        ? raw?.message_type === 'private' && String(raw.user_id ?? asRecord(raw.sender)?.user_id) === scope.slice(8)
        : String(raw?.group_id) === scope;
      if (raw && belongs && String(raw.message_id) === id) {
        links = [...parseMessageContent(raw.message ?? raw.raw_message, this.deps.botId).socialLinks];
      }
    }
    if (this.isMessageRecalled(scope, id)) return [];
    return service.register(scope, id, links);
  }

  hasPersonaStore(): boolean {
    return Boolean(this.deps.personas);
  }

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
    if (!archive) return;
    const downloads = archive.assets.filter(asset => asset.videoMessageId === messageId);
    if (!downloads.length) return;
    const recalled = archive.recalledVideos;
    recalled.add(messageId);
    if (this.videoFileCache?.scopeId === scopeId) {
      clearTimeout(this.videoFileCacheTimer);
      this.videoFileCache = undefined;
      this.videoFileCacheTimer = undefined;
    }
    if (recalled.size > VIDEO_RECALL_LIMIT) recalled.delete(recalled.values().next().value!);
    for (const item of downloads) {
      if (item.workspacePath && this.deps.sandbox) {
        void this.deps.sandbox.resolveSafePath(scopeId, item.workspacePath)
          .then(filePath => rm(filePath, { force: true })).catch(() => {});
      }
    }
  }

  hasOneBotClient(): boolean {
    return Boolean(this.deps.onebot);
  }

  private getArchive(scopeId: string): ScopeArchive {
    let archive = this.archives.get(scopeId);
    if (!archive) {
      archive = {
        mapper: new OpaqueIdMapper(scopeId, this.deps.botId, {
          persistence: this.identityHooks, assetCapacity: MAX_ASSETS_PER_SCOPE + MAX_GROUP_FILE_ASSETS_PER_SCOPE,
        }),
        messages: [],
        messageByRef: new Map(),
        messageByRawId: new Map(),
        assets: [],
        groupFileAssets: [],
        assetByRef: new Map(),
        assetByKey: new Map(),
        recalledVideos: new Set(),
        seededFromAwareness: false,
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
      image?: StoredAsset['image'];
      video?: StoredAsset['video'];
      videoFileSegment?: number;
      videoMessageId?: string;
      groupDirectory?: boolean;
    },
  ): StoredAsset {
    const existing = archive.assetByKey.get(input.assetKey);
    if (existing) {
      const url = input.image?.urls[0];
      if (url && existing.image && !existing.image.urls.includes(url)) rememberImageUrl(existing.image, url);
      return existing;
    }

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
      image: input.image,
      video: input.video,
      videoFileSegment: input.videoFileSegment,
      videoMessageId: input.videoMessageId,
    };
    const assets = input.groupDirectory ? archive.groupFileAssets : archive.assets;
    const limit = input.groupDirectory ? MAX_GROUP_FILE_ASSETS_PER_SCOPE : MAX_ASSETS_PER_SCOPE;
    assets.push(entry);
    archive.assetByRef.set(assetRef, entry);
    archive.assetByKey.set(input.assetKey, entry);

    while (assets.length > limit) {
      const removed = assets.shift();
      if (removed) {
        archive.assetByRef.delete(removed.assetRef);
        archive.assetByKey.delete(removed.assetKey);
      }
    }
    return entry;
  }

  private registerGroupFile(archive: ScopeArchive, file: NormalizedGroupFile): StoredAsset {
    return this.registerAsset(archive, {
      assetKey: `group-file:${file.fileId}`,
      kind: 'file',
      name: file.fileName,
      senderUserId: file.uploaderId,
      ts: file.uploadTimeMs ?? file.modifyTimeMs ?? Date.now(),
      fileId: file.fileId,
      busid: file.busid,
      size: file.fileSize,
      groupDirectory: true,
    });
  }

  /** Shared readers and senders must check the original source, including cached inbox paths. */
  assetPermission(scopeId: string, ref?: string, relativePath?: string) {
    const archive = this.archives.get(scopeId);
    if (ref) return archive?.assetByRef.get(ref)?.assetKey.startsWith('group-file:') ? 'group_files' : 'chat_assets';
    if (!relativePath) return undefined;
    const file = path.posix.normalize(relativePath.replaceAll('\\', '/'));
    if (!file.startsWith('inbox/')) return undefined;
    if (file.startsWith('inbox/avatar_group.')) return 'group_info';
    if (file.startsWith('inbox/avatar_')) return 'member_info';
    if (/^inbox\/m\d+-audio-/u.test(file)) return 'media';
    if (archive?.groupFileAssets.some(item => item.workspacePath === file)) return 'group_files';
    return 'chat_assets';
  }

  hasObservedGroupFile(scopeId: string, fileId: string): boolean {
    return this.archives.get(scopeId)?.assetByKey.has(`group-file:${fileId}`) === true;
  }

  private registerAssetsFromContent(
    archive: ScopeArchive,
    msgRef: string,
    senderUserId: number | undefined,
    ts: number,
    content: {
      imageCount?: number;
      images?: readonly QQInboundImage[];
      files?: readonly QQInboundFile[];
      forwards?: readonly QQInboundForward[];
    },
    source?: { readonly messageId: string; readonly videoFileEvidence?: boolean },
  ): string[] {
    const refs: string[] = [];
    const images = content.images ?? [];
    const imageCount = content.imageCount ?? images.length;
    images.forEach((img, idx) => {
      const position = source && imageCount === images.length ? { index: idx, count: imageCount } : undefined;
      const key = position
        ? `img-slot:${msgRef}:${position.count}:${position.index}:${img.file ?? ''}`
        : `img:${msgRef}:${img.file ?? img.url ?? idx}`;
      const name = img.summary ? `图片 (${img.summary})` : `图片 #${idx + 1}`;
      const asset = this.registerAsset(archive, {
        assetKey: key,
        kind: 'image',
        name,
        senderUserId,
        msgRef,
        ts,
        file: img.file,
        image: { messageId: source?.messageId, position, urls: img.url ? [normalizeQqImageUrl(img.url)] : [] },
      });
      refs.push(asset.assetRef);
    });

    const directVideoMessageId = source?.videoFileEvidence === false ? undefined : source?.messageId;
    (content.files ?? []).forEach((f, idx) => {
      const isVideo = Boolean(videoFileMime(f.name) || f.mimeType?.startsWith('video/'));
      const key = isVideo
        ? `video-file:${directVideoMessageId ?? msgRef}:${f.segmentIndex ?? idx}:${f.fileId ?? f.name ?? ''}`
        : f.fileId ? `file:id:${f.fileId}` : `file:${msgRef}:${f.name ?? idx}`;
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
        ...(isVideo && directVideoMessageId ? { videoFileSegment: f.segmentIndex ?? idx, videoMessageId: directVideoMessageId } : {}),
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
    messageId: string,
    senderUserId: number,
    ts: number,
    segments: readonly QQSegment[],
  ): string[] {
    const refs: string[] = [];
    for (const [segmentIndex, { type, data }] of segments.entries()) {
      if (type !== 'video') continue;
      refs.push(this.registerAsset(archive, {
        assetKey: `video:${messageId}:${segmentIndex}`,
        kind: 'video',
        name: '视频',
        senderUserId,
        msgRef,
        ts,
        video: { segmentIndex, source: data },
        videoMessageId: messageId,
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
      imageCount: parsedFromSegs?.imageCount ?? inbound.imageCount,
      images: inbound.images ?? parsedFromSegs?.images,
      files: inbound.files ?? parsedFromSegs?.files,
      forwards: inbound.forwards ?? parsedFromSegs?.forwards,
    }, inbound.messageId ? { messageId: inbound.messageId } : undefined);
    if (inbound.messageId && !this.isMessageRecalled(inbound.groupId, inbound.messageId)) {
      assetRefs.push(...this.registerDirectVideos(archive, msgRef, inbound.messageId, inbound.userId, inbound.ts, inbound.segments));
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
        !(['image', 'video', 'file'] as const).some(kind => existing.text.includes(kind === 'image' ? '[图片]' : kind === 'video' ? '[视频]' : '[文件:')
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
    const confirmedVideoScope = privMatch
      ? (existing?.userId === uid || (uid === peerUserId && rawRes.message_type === 'private'))
      : String(sourceGroup) === scopeId || existing?.userId === uid;
    const assetRefs = this.registerAssetsFromContent(archive, msgRef, uid > 0 ? uid : undefined, ts, parsed, {
      messageId: rawMessageId, videoFileEvidence: uid > 0 && confirmedVideoScope,
    });
    if (confirmedVideoScope && parsed.socialLinks.length && !existing?.text.trim()) {
      this.social?.register(scopeId, rawMessageId, parsed.socialLinks);
    }
    if (uid > 0 && confirmedVideoScope) {
      assetRefs.push(...this.registerDirectVideos(archive, msgRef, rawMessageId, uid, ts, parsed.segments));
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
      .filter(a => (a.kind !== 'video' && a.videoFileSegment === undefined)
        || !msg.rawMessageId || !this.isMessageRecalled(scopeId, msg.rawMessageId))
      .map(a => ({
        asset_ref: a.assetRef, kind: a.kind, name: archive.mapper.sanitizeText(a.name),
        ...(this.getVideoAsset(scopeId, a.assetRef) ? { video_inspectable: true } : {}),
      }));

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

    const assetRefs = this.registerAssetsFromContent(archive, msgRef, uid, ts, parsed, { messageId: rawMessageId });
    assetRefs.push(...this.registerDirectVideos(archive, msgRef, rawMessageId, uid, ts, parsed.segments));
    if (!parsed.text && assetRefs.length === 0) return existing;
    if (parsed.socialLinks.length && !existing?.text.trim()) {
      this.social?.register(scopeId, rawMessageId, parsed.socialLinks);
    }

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
    // A full result may end partway through the fetched page. Resume at the oldest returned match.
    const nextBeforeRef = matched.length === limit
      ? matched[0]?.msg_ref
      : !exhausted && lastOldestRawId ? archive.mapper.toMsgRef(lastOldestRawId) : undefined;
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
    if (!asset) return undefined;
    const isFileVideo = asset.kind === 'file' && (asset.videoFileSegment !== undefined || Boolean(videoFileMime(asset.name)));
    if (isFileVideo && !asset.msgRef && asset.fileId && /^[1-9]\d*$/u.test(scopeId)) {
      return { kind: 'file', assetRef };
    }
    const segmentIndex = asset.video?.segmentIndex ?? asset.videoFileSegment;
    if (segmentIndex === undefined || !asset.msgRef) return undefined;
    const message = archive.messageByRef.get(asset.msgRef);
    if (!message?.rawMessageId || !message.assetRefs.includes(assetRef)
      || this.isMessageRecalled(scopeId, message.rawMessageId)) return undefined;
    const evidence = {
      messageId: message.rawMessageId,
      segmentIndex,
      senderId: message.userId,
      senderName: this.resolveName(scopeId, message.userId, message.speakerHint),
      timestamp: message.ts,
    };
    if (asset.video) return { kind: 'video', assetRef, evidence, source: asset.video.source };
    return isFileVideo ? { kind: 'file', assetRef, evidence } : undefined;
  }

  getVideoRefs(scopeId: string, messageId: string): string[] {
    const archive = this.getArchive(scopeId);
    if (this.isMessageRecalled(scopeId, messageId)) return [];
    return (archive.messageByRawId.get(messageId)?.assetRefs ?? [])
      .filter(ref => this.getVideoAsset(scopeId, ref) !== undefined);
}

  async readVideoFile(scopeId: string, assetRef: string, signal: AbortSignal): Promise<LocalVideoFile> {
    const asset = this.getArchive(scopeId).assetByRef.get(assetRef);
    if (!asset || this.getVideoAsset(scopeId, assetRef)?.kind !== 'file') throw new Error('视频文件不存在或已撤回');
    if (asset.size !== undefined && asset.size > MAX_VIDEO_BYTES) throw new Error('视频文件超过 64 MiB 大小限制');
    signal.throwIfAborted();
    const workspacePath = asset.workspacePath;
    const cached = workspacePath ? await this.readWorkspaceVideo(scopeId, workspacePath, signal).catch(() => undefined) : undefined;
    const previous = this.videoFileCache;
    const hit = previous?.scopeId === scopeId && previous.asset === asset && previous.expires > Date.now();
    const cachedBytes = cached && (!asset.videoMessageId || cached.evidence?.messageId === asset.videoMessageId)
      ? cached.bytes : undefined;
    const bytes = cachedBytes ?? (hit ? previous.bytes : (await this.fetchFileBytesFromAsset(scopeId, asset, MAX_VIDEO_BYTES, signal)).buffer);
    signal.throwIfAborted();
    if (this.getVideoAsset(scopeId, assetRef)?.kind !== 'file') throw new Error('视频文件不存在或已撤回');
    const mimeType = detectVideoMime(bytes);
    if (!mimeType) throw new Error('视频文件格式无法识别');
    if (!cachedBytes) {
      const ttl = 5 * 60_000;
      clearTimeout(this.videoFileCacheTimer);
      this.videoFileCache = { asset, scopeId, bytes, expires: Date.now() + ttl };
      this.videoFileCacheTimer = setTimeout(() => {
        this.videoFileCache = undefined;
        this.videoFileCacheTimer = undefined;
      }, ttl);
      this.videoFileCacheTimer.unref();
    }
    return { bytes, mimeType };
  }

  private async downloadChatVideo(scopeId: string, video: ChatVideoAsset, signal: AbortSignal): Promise<LocalVideoFile> {
    if (video.kind === 'file') return this.readVideoFile(scopeId, video.assetRef, signal);
    try {
      return await downloadVideo(video.source, signal);
    } catch {
      signal.throwIfAborted();
      const { messageId, segmentIndex, senderId } = video.evidence;
      if (!this.deps.onebot || this.isMessageRecalled(scopeId, messageId)) throw new Error('原视频暂时无法获取或已撤回');
      const reply = asRecord(await this.deps.onebot.query('get_msg', {
        message_id: numericId(messageId) ?? messageId,
      }, signal).catch(() => undefined));
      const group = positiveId(reply?.group_id);
      const sender = positiveId(reply?.user_id ?? asRecord(reply?.sender)?.user_id);
      const segment = parseMessageContent(reply?.message ?? reply?.raw_message, this.deps.botId).segments[segmentIndex];
      if (this.isMessageRecalled(scopeId, messageId) || (group !== undefined && String(group) !== scopeId)
        || (sender !== undefined && sender !== senderId) || segment?.type !== 'video') throw new Error('原视频暂时无法获取或已撤回');
      return downloadVideo(segment.data, signal);
    }
  }

  private async materializeVideoAsset(scopeId: string, asset: StoredAsset, video: ChatVideoAsset, signal: AbortSignal): Promise<{
    bytes: number; relPath: string; mimeType: LocalVideoFile['mimeType'];
  }> {
    if (!this.deps.sandbox) throw new Error('工作区不可用');
    const cachePath = asset.workspacePath;
    if (cachePath) {
      const cached = await this.readWorkspaceVideo(scopeId, cachePath, signal).catch(() => undefined);
      signal.throwIfAborted();
      if (video.evidence && this.isMessageRecalled(scopeId, video.evidence.messageId)) throw new Error('视频已撤回');
      if (cached && (!video.evidence || cached.evidence?.messageId === video.evidence.messageId)) {
        return { bytes: cached.bytes.length, relPath: cached.workspacePath, mimeType: cached.mimeType };
      }
      asset.workspacePath = undefined;
    }
    const download = await this.downloadChatVideo(scopeId, video, signal);
    const digest = sha256Hex(download.bytes);
    const extension = download.mimeType === 'video/mp4' ? 'mp4' : 'webm';
    const key = sha256Hex(Buffer.from(asset.assetKey)).slice(0, 24);
    const { tmpDir } = await this.deps.sandbox.workspaces.ensureWorkspace(scopeId);
    const target = await this.ensureWorkspaceInboxPath(scopeId, `video-${key}-${digest.slice(0, 16)}.${extension}`);
    if (video.evidence && this.isMessageRecalled(scopeId, video.evidence.messageId)) throw new Error('视频已撤回');
    const existing = await lstat(target.absPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    signal.throwIfAborted();
    if (existing) {
      if (!existing.isFile() || existing.size !== download.bytes.length || !(await readFile(target.absPath)).equals(download.bytes)) {
        throw new Error('工作区视频已被修改，请重新下载');
      }
    } else {
      await this.checkWriteQuota(scopeId, download.bytes.length, 1);
      const temp = path.join(tmpDir, `video-${randomUUID()}.tmp`);
      try {
        await writeFile(temp, download.bytes, { flag: 'wx', mode: 0o400, signal });
        signal.throwIfAborted();
        await link(temp, target.absPath).catch(async (error: NodeJS.ErrnoException) => {
          if (error.code === 'EEXIST' && (await lstat(target.absPath)).isFile()
            && (await readFile(target.absPath)).equals(download.bytes)) return;
          throw error;
        });
      } finally {
        await rm(temp, { force: true }).catch(() => {});
      }
    }
    asset.workspacePath = target.relPath;
    asset.mimeType = download.mimeType;
    if (video.evidence && this.isMessageRecalled(scopeId, video.evidence.messageId)) {
      await rm(target.absPath, { force: true }).catch(() => {});
      throw new Error('视频已撤回');
    }
    return { bytes: download.bytes.length, relPath: target.relPath, mimeType: download.mimeType };
  }

  async readWorkspaceVideo(scopeId: string, relativePath: string, signal?: AbortSignal): Promise<
    LocalVideoFile & { readonly workspacePath: string; readonly sourceMessageId?: string; readonly evidence?: ChatVideoEvidence }
  > {
    if (!this.deps.sandbox) throw new Error('工作区不可用');
    signal?.throwIfAborted();
    if (/(?:^[a-z][a-z0-9+.-]*:|(?:^|[\\/])\.\.(?:[\\/]|$))/iu.test(relativePath)) {
      throw new Error('请使用当前会话工作区内的相对路径');
    }
    const absPath = await this.deps.sandbox.resolveSafePath(scopeId, relativePath);
    const ws = await this.deps.sandbox.workspaces.ensureWorkspace(scopeId);
    const filePath = await realpath(absPath).catch(() => { throw new Error('工作区视频文件不存在'); });
    const workspacePath = normalizeWorkspaceRelPath(ws.workspaceDir, filePath);
    if (!workspacePath || workspacePath === '..' || workspacePath.startsWith('../') || path.isAbsolute(workspacePath)) {
      throw new Error('视频路径超出会话工作区');
    }
    const archive = this.getArchive(scopeId);
    const stored = /^inbox\/video-([a-f0-9]{24})-([a-f0-9]{16})\.(?:mp4|webm)$/u.exec(workspacePath);
    const source = stored ? archive.assets.find(item => item.videoMessageId && sha256Hex(Buffer.from(item.assetKey)).startsWith(stored[1]!)) : undefined;
    const sourceMessageId = source?.videoMessageId;
    const canRead = () => !sourceMessageId || !this.isMessageRecalled(scopeId, sourceMessageId);
    if (!canRead()) throw new Error('视频已撤回');
    const file = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    let bytes: Buffer;
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new Error('工作区视频需为普通文件');
      if (info.size === 0 || info.size > MAX_VIDEO_BYTES) throw new Error('视频文件为空或超过 64 MiB');
      bytes = Buffer.allocUnsafe(info.size);
      let offset = 0;
      while (offset < bytes.length) {
        signal?.throwIfAborted();
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw new Error('工作区视频在读取期间发生变化');
        offset += bytesRead;
      }
    } finally {
      await file.close();
    }
    const mimeType = detectVideoMime(bytes);
    if (!mimeType) throw new Error('视频容器格式无法识别');
    signal?.throwIfAborted();
    if (!canRead()) throw new Error('视频已撤回');
    const evidence = source && stored && sha256Hex(bytes).startsWith(stored[2]!)
      ? this.getVideoAsset(scopeId, source.assetRef)?.evidence : undefined;
    return { bytes, mimeType, workspacePath, sourceMessageId, evidence };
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

  async listAssets(
    scopeId: string,
    opts: { readonly include_group_files?: boolean; readonly kind?: 'all' | AssetKind; readonly user_ref?: string; readonly query?: string; readonly limit?: number } = {},
  ): Promise<ChatAssetDto[]> {
    this.seedFromAwarenessIfNeeded(scopeId);
    const archive = this.getArchive(scopeId);
    const kind = opts.kind ?? 'all';
    await this.syncRecentOneBotHistoryIfNeeded(scopeId);

    const term = opts.query?.trim().toLowerCase() ?? '';
    const targetUserId = opts.user_ref ? archive.mapper.resolveUserId(opts.user_ref) : undefined;
    if (opts.user_ref && targetUserId === undefined) return [];
    const limit = Math.max(1, Math.min(50, Math.trunc(opts.limit ?? 20)));
    const out: ChatAssetDto[] = [];
    const assets = opts.include_group_files !== false && archive.groupFileAssets.length && (kind === 'all' || kind === 'file' || kind === 'video')
      ? [...archive.assets, ...archive.groupFileAssets].sort((left, right) => left.ts - right.ts)
      : archive.assets;

    for (let i = assets.length - 1; i >= 0; i--) {
      const a = assets[i]!;
      const canInspectVideo = this.getVideoAsset(scopeId, a.assetRef) !== undefined;
      if (kind === 'video' ? !canInspectVideo : kind !== 'all' && a.kind !== kind) continue;
      if ((a.kind === 'video' || a.videoFileSegment !== undefined) && !canInspectVideo) continue;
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
        name: archive.mapper.sanitizeText(a.name),
        ...(canInspectVideo ? { video_inspectable: true } : {}),
        ...(senderUserRef ? { sender_user_ref: senderUserRef } : {}),
        ...(senderName ? { sender_name: archive.mapper.sanitizeText(senderName) } : {}),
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
    const { workspaceDir } = await this.deps.sandbox.workspaces.ensureWorkspace(scopeId);
    if (await lstat(path.join(workspaceDir, 'inbox')).then(info => !info.isDirectory(), (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return false;
    })) throw new Error('工作区 inbox 不可用');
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

  private async readCachedAsset(scopeId: string, asset: StoredAsset, maxBytes?: number, signal?: AbortSignal): Promise<{ buffer: Buffer; relPath: string } | undefined> {
    const relPath = asset.workspacePath;
    if (!relPath || !this.deps.sandbox) return undefined;
    try {
      const absPath = await this.deps.sandbox.resolveSafePath(scopeId, relPath);
      if (maxBytes !== undefined) {
        const info = await stat(absPath);
        if (!info.isFile() || info.size > maxBytes) throw new Error('文件超过读取大小限制');
      }
      const buffer = await readFile(absPath, { signal });
      if (maxBytes !== undefined && buffer.byteLength > maxBytes) throw new Error('文件超过读取大小限制');
      return { buffer, relPath };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      if (asset.workspacePath === relPath) asset.workspacePath = undefined;
      return undefined;
    }
  }

  private async fetchImageBytesFromAsset(scopeId: string, asset: StoredAsset, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const image = asset.image;
    if (!image) throw new Error('Image asset is unavailable');
    const onebot = this.deps.onebot;
    const tried = new Set<string>();
    let lastError: unknown;

    const inspect = (buffer: Buffer) => {
      if (!buffer.byteLength) throw new Error('Image is empty');
      if (buffer.byteLength > MAX_IMAGE_DOWNLOAD_BYTES) throw new Error('Image exceeds size limit');
      const format = detectAvatarImageMime(buffer);
      if (!format) throw new Error('Unsupported image format');
      return { buffer, ...format };
    };

    const fromUrl = async (rawUrl: string | undefined) => {
      signal?.throwIfAborted();
      if (!rawUrl) return;
      const url = normalizeQqImageUrl(rawUrl);
      if (tried.has(url)) return;
      tried.add(url);
      try {
        const { buffer } = await downloadQqBoundedBytes(url, MAX_IMAGE_DOWNLOAD_BYTES, 15_000, true, signal);
        signal?.throwIfAborted();
        const result = inspect(buffer);
        rememberImageUrl(image, url);
        return result;
      } catch (err) {
        signal?.throwIfAborted();
        lastError = err;
      }
    };

    const fromFile = async (file: string | undefined) => {
      if (!file || !onebot) return;
      signal?.throwIfAborted();
      const response = asRecord(await onebot.query('get_image', { file }, signal).catch(() => undefined));
      signal?.throwIfAborted();
      if (typeof response?.base64 === 'string' && response.base64) {
        try {
          if (response.base64.length > Math.ceil(MAX_IMAGE_DOWNLOAD_BYTES / 3) * 4) throw new Error('Image exceeds size limit');
          return inspect(Buffer.from(response.base64, 'base64'));
        } catch (err) {
          lastError = err;
        }
      }
      return fromUrl(typeof response?.url === 'string' ? response.url : undefined);
    };

    for (const url of image.urls) {
      const result = await fromUrl(url);
      if (result) return result;
    }
    const byFile = await fromFile(asset.file);
    if (byFile) return byFile;

    if (onebot && image.messageId) {
      signal?.throwIfAborted();
      const messageId = image.messageId;
      const message = asRecord(await onebot.query('get_msg', {
        message_id: numericId(messageId) ?? messageId,
      }, signal).catch(() => undefined));
      signal?.throwIfAborted();
      const group = positiveId(message?.group_id);
      const otherMessageType = scopeId.startsWith('private:') ? 'group' : 'private';
      if (message && message.message_type !== otherMessageType && (group === undefined || String(group) === scopeId)
        && (message.message_id == null || String(message.message_id) === messageId)) {
        const parsed = parseMessageContent(message.message ?? message.raw_message, this.deps.botId);
        const position = image.position;
        const byPosition = position?.count === parsed.imageCount && parsed.images.length === parsed.imageCount
          ? parsed.images[position.index] : undefined;
        const matches = asset.file ? parsed.images.filter(candidate => candidate.file === asset.file) : [];
        // A stable file ID can survive reordered segments. Position is safe only in a complete list without a conflicting ID.
        let matched = matches.length === 1 ? matches[0] : undefined;
        if (!matched && byPosition && (matches.includes(byPosition) || (!matches.length && (!asset.file || !byPosition.file)))) {
          matched = byPosition;
        }
        if (matched) {
          const result = await fromUrl(matched.url);
          if (result) return result;
          if (matched.file !== asset.file) {
            const resolved = await fromFile(matched.file);
            if (resolved) return resolved;
          }
        }
      }
    }

    signal?.throwIfAborted();
    if (lastError instanceof Error) throw new Error(`Failed to fetch media for ${asset.assetRef}: ${lastError.message}`);
    throw new Error(`No downloadable URL available for ${asset.assetRef}`);
  }

  private async fetchFileBytesFromAsset(
    scopeId: string, asset: StoredAsset, maxBytes: number, signal?: AbortSignal,
  ): Promise<{ buffer: Buffer; contentType?: string }> {
    signal?.throwIfAborted();
    const download = (url: string) => downloadQqBoundedBytes(url, maxBytes, maxBytes > MAX_FILE_DOWNLOAD_BYTES ? 30_000 : 15_000, true, signal);
    let failedUrl: string | undefined;
    let lastError: unknown;

    if (asset.url) {
      try {
        return await download(asset.url);
      } catch (err) {
        failedUrl = asset.url;
        lastError = err;
      }
    }

    if (this.deps.onebot) {
      signal?.throwIfAborted();
      if (/^\d+$/u.test(scopeId) && asset.fileId) {
        const res = asRecord(await this.deps.onebot.query('get_group_file_url', {
          group_id: Number(scopeId),
          file_id: asset.fileId,
          ...(asset.busid !== undefined ? { busid: asset.busid } : {}),
        }, signal).catch(() => undefined));
        if (typeof res?.url === 'string' && res.url !== failedUrl) {
          try { return await download(res.url); }
          catch (error) {
            signal?.throwIfAborted();
            failedUrl = res.url;
            lastError = error;
          }
        }
      }
      const fileId = asset.fileId ?? (asset.videoFileSegment !== undefined ? asset.file : undefined);
      if (fileId) {
        signal?.throwIfAborted();
        const res = asRecord(await this.deps.onebot.query('get_file', { file_id: fileId }, signal).catch(() => undefined));
        if (typeof res?.base64 === 'string' && res.base64) {
          if (res.base64.length > Math.ceil(maxBytes / 3) * 4) throw new Error('File exceeds size limit');
          const buf = decodeStrictBase64(res.base64);
          if (buf.byteLength > maxBytes) throw new Error('File exceeds size limit');
          return { buffer: buf };
        }
        if (typeof res?.url === 'string' && res.url !== failedUrl) {
          try { return await download(res.url); }
          catch (err) { lastError = err; }
        }
      }
    }

    signal?.throwIfAborted();
    if (lastError) {
      const detail = lastError instanceof Error ? lastError.message : String(lastError);
      throw new Error(`Failed to fetch media for ${asset.assetRef}: ${detail}`);
    }
    throw new Error(`No downloadable URL available for ${asset.assetRef}`);
  }

  async readAsset(scopeId: string, assetRef: string, signal = AbortSignal.timeout(85_000)): Promise<ReadAssetResult> {
    const archive = this.getArchive(scopeId);
    const asset = archive.assetByRef.get(assetRef.trim());
    if (!asset) {
      throw new Error('Unknown asset_ref');
    }

    const video = this.getVideoAsset(scopeId, asset.assetRef);
    if ((asset.kind === 'video' || asset.videoFileSegment !== undefined) && !video) throw new Error('视频不存在或已撤回');
    if (video) {
      const { bytes, relPath, mimeType } = await this.materializeVideoAsset(scopeId, asset, video, signal);
      if (video.kind === 'video') return {
        kind: 'video', asset_ref: asset.assetRef, msg_ref: asset.msgRef,
        workspace_path: relPath, mime_type: mimeType, bytes,
      };
      return {
        kind: 'file', asset_ref: asset.assetRef, name: asset.name,
        workspace_path: relPath, mime_type: mimeType, bytes, video_inspectable: true,
      };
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
        const parentId = asset.msgRef && mapper.resolveMessageId(asset.msgRef);
        if (parentId && parsed.socialLinks.length && !this.isMessageRecalled(scopeId, parentId)) {
          this.social?.register(scopeId, parentId, parsed.socialLinks);
        }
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

    let cached = await this.readCachedAsset(scopeId, asset, asset.kind === 'image' ? MAX_IMAGE_DOWNLOAD_BYTES : MAX_FILE_DOWNLOAD_BYTES, signal);
    if (asset.kind === 'image') {
      let mimeType = asset.mimeType ?? 'image/png';
      if (!cached) {
        const downloaded = await this.fetchImageBytesFromAsset(scopeId, asset, signal);
        mimeType = downloaded.mimeType;
        const target = await this.ensureWorkspaceInboxPath(scopeId, `${asset.assetRef}${downloaded.ext}`);
        await writeFile(target.absPath, downloaded.buffer);
        cached = { buffer: downloaded.buffer, relPath: target.relPath };
        asset.workspacePath = target.relPath;
        asset.mimeType = mimeType;
      }

      const { buffer, relPath } = cached;
      return {
        kind: 'image',
        asset_ref: asset.assetRef,
        workspace_path: relPath,
        mime_type: mimeType,
        bytes: buffer.byteLength,
        ...(buffer.byteLength <= MAX_MCP_INLINE_IMAGE_BYTES ? { inline_base64: buffer.toString('base64') } : {}),
      };
    }

    // kind === 'file'
    if (!cached) {
      const downloaded = await this.fetchFileBytesFromAsset(scopeId, asset, MAX_FILE_DOWNLOAD_BYTES, signal);
      const target = await this.ensureWorkspaceInboxPath(scopeId, `${asset.assetRef}_${archive.mapper.sanitizeText(asset.name)}`);
      await writeFile(target.absPath, downloaded.buffer);
      cached = { buffer: downloaded.buffer, relPath: target.relPath };
      asset.workspacePath = target.relPath;
      asset.mimeType = guessMimeFromExt(asset.name);
    }

    const { buffer: buf, relPath } = cached;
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

  private async ensureWritablePath(scopeId: string, relativePath: string, requiredSubdir?: 'outbox'): Promise<{ absPath: string; relPath: string }> {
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
    const absPath = await this.deps.sandbox.resolveSafePath(scopeId, clean, requiredSubdir);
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
      readonly outboxOnly?: boolean;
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

    const { absPath, relPath } = await this.ensureWritablePath(scopeId, input.path, input.outboxOnly ? 'outbox' : undefined);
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
  async readImageForVision(scopeId: string, assetRef: string, signal?: AbortSignal): Promise<{ readonly mimeType: string; readonly data: string }> {
    const asset = this.getArchive(scopeId).assetByRef.get(assetRef);
    if (!asset || asset.kind !== 'image') throw new Error('Image asset is unavailable');
    const cached = await this.readCachedAsset(scopeId, asset, MAX_IMAGE_DOWNLOAD_BYTES, signal);
    if (cached) {
      const { buffer, relPath } = cached;
      if (!buffer.length || buffer.length > MAX_IMAGE_DOWNLOAD_BYTES) throw new Error('Image exceeds size limit');
      return { mimeType: asset.mimeType ?? guessMimeFromExt(relPath), data: buffer.toString('base64') };
    }
    const { buffer, mimeType } = await this.fetchImageBytesFromAsset(scopeId, asset, signal);
    return { mimeType, data: buffer.toString('base64') };
  }

  async readWorkspaceRasterImage(scopeId: string, relativePath: string): Promise<WorkspaceRasterImage> {
    if (!this.deps.sandbox) throw new Error('工作区不可用');
    const maxMb = Math.round(MAX_GENERATED_IMAGE_BYTES / (1024 * 1024));
    const absPath = await this.deps.sandbox.resolveSafePath(scopeId, relativePath);
    const info = await stat(absPath);
    if (!info.isFile() || info.size <= 0 || info.size > MAX_GENERATED_IMAGE_BYTES) {
      throw new Error(`工作区图片为空或超过 ${maxMb} MiB`);
    }
    const bytes = await readFile(absPath);
    const mimeType = rasterImageMime(bytes);
    if (!mimeType || bytes.byteLength > MAX_GENERATED_IMAGE_BYTES) throw new Error('工作区图片需为 PNG、JPEG 或 WebP');
    return { bytes, mimeType };
  }

  async resolveReferenceImage(
    scopeId: string,
    ref: ImageReferenceInput,
    opts?: { readonly signal?: AbortSignal; readonly actorUserId?: number },
  ): Promise<NamedRasterReference> {
    const toRaster = async (bytes: Buffer, fallbackError: string): Promise<WorkspaceRasterImage> => {
      if (!bytes.byteLength || bytes.byteLength > MAX_GENERATED_IMAGE_BYTES) {
        throw new ImageGenerationError(fallbackError);
      }
      if (isGifBuffer(bytes)) {
        return convertGifFirstFrameToPng(bytes, opts?.signal);
      }
      const mimeType = rasterImageMime(bytes);
      if (!mimeType) throw new ImageGenerationError(fallbackError);
      return { bytes, mimeType };
    };

    switch (ref.type) {
      case 'workspace_path': {
        if (!this.deps.sandbox) throw new ImageGenerationError('工作区不可用');
        const absPath = await this.deps.sandbox.resolveSafePath(scopeId, ref.path)
          .catch(() => { throw new ImageGenerationError('无法读取工作区参考图，请使用本会话的图片路径'); });
        const info = await stat(absPath)
          .catch(() => { throw new ImageGenerationError('工作区参考图不存在或无法读取'); });
        if (!info.isFile() || info.size <= 0 || info.size > MAX_GENERATED_IMAGE_BYTES) {
          throw new ImageGenerationError('工作区参考图为空或超过大小限制');
        }
        const bytes = await readFile(absPath);
        const image = await toRaster(bytes, '工作区参考图需为 PNG、JPEG、WebP 或 GIF 文件');
        const label = ref.label ?? this.sanitizeText(scopeId, path.basename(ref.path));
        return { image, ...(label ? { label } : {}) };
      }

      case 'member_persona': {
        const { uid, userRef } = this.resolveScopeMemberUid(scopeId, {
          user_ref: ref.userRef,
          actorUserId: opts?.actorUserId,
        });
        const sanitize = (text: string) => this.sanitizeText(scopeId, text);
        const resolvedPersona = this.deps.personas?.resolveEffective(scopeId, uid);
        const personaNote = resolvedPersona?.appearanceNote
          ? sanitize(resolvedPersona.appearanceNote)
          : undefined;
        const customImg = resolvedPersona?.effectiveImageLayer && this.deps.personas
          ? await this.deps.personas.readPersonaImage(resolvedPersona.effectiveImageLayer).catch(() => null)
          : null;
        if (customImg) {
          const displayName = sanitize(this.resolveName(scopeId, uid));
          const defaultLabel = `${displayName}(${userRef})人设`;
          const label = ref.label ?? sanitize(defaultLabel);
          return {
            image: customImg,
            ...(label ? { label } : {}),
            ...(personaNote ? { personaNote } : {}),
          };
        }
        const res = await this.getMemberProfile(scopeId, {
          user_ref: ref.userRef,
          actorUserId: opts?.actorUserId,
          include_avatar: true,
          image_source: 'avatar',
          cache_in_workspace: Boolean(this.deps.sandbox),
        }).catch(() => { throw new ImageGenerationError(`无法获取成员 ${ref.userRef} 的头像或人设`); });
        if (!res.avatarImage?.data) {
          throw new ImageGenerationError(`无法获取成员 ${ref.userRef} 的头像或人设`);
        }
        const bytes = Buffer.from(res.avatarImage.data, 'base64');
        const image = await toRaster(bytes, `成员 ${ref.userRef} 头像格式不受支持或超过大小限制`);
        const defaultLabel = `${res.profile.display_name}(${res.profile.user_ref})头像`;
        const label = ref.label ?? sanitize(defaultLabel);
        return {
          image,
          ...(label ? { label } : {}),
          ...(personaNote ? { personaNote } : {}),
        };
      }

      case 'user_avatar': {
        const res = await this.getMemberProfile(scopeId, {
          user_ref: ref.userRef,
          actorUserId: opts?.actorUserId,
          include_avatar: true,
          image_source: 'avatar',
          cache_in_workspace: Boolean(this.deps.sandbox),
        }).catch(() => { throw new ImageGenerationError(`无法获取成员 ${ref.userRef} 的头像`); });
        if (!res.avatarImage?.data) {
          throw new ImageGenerationError(`无法获取成员 ${ref.userRef} 的头像`);
        }
        const bytes = Buffer.from(res.avatarImage.data, 'base64');
        const image = await toRaster(bytes, `成员 ${ref.userRef} 头像格式不受支持或超过大小限制`);
        const defaultLabel = `${res.profile.display_name}(${res.profile.user_ref})头像`;
        const label = ref.label ?? this.sanitizeText(scopeId, defaultLabel);
        return { image, ...(label ? { label } : {}) };
      }

      case 'chat_asset': {
        const archive = this.getArchive(scopeId);
        const asset = archive.assetByRef.get(ref.assetRef.trim());
        if (!asset || asset.kind !== 'image') {
          throw new ImageGenerationError(`图片资源 ${ref.assetRef} 不存在或不是图片`);
        }
        if (asset.msgRef) {
          const msg = archive.messageByRef.get(asset.msgRef);
          if (msg?.rawMessageId && this.isMessageRecalled(scopeId, msg.rawMessageId)) {
            throw new ImageGenerationError(`图片资源 ${ref.assetRef} 所在消息已撤回`);
          }
        }
        const read = await this.readImageForVision(scopeId, asset.assetRef, opts?.signal)
          .catch(() => { throw new ImageGenerationError(`无法读取群图片 ${ref.assetRef}`); });
        const bytes = Buffer.from(read.data, 'base64');
        const image = await toRaster(bytes, `群图片 ${ref.assetRef} 格式不受支持或超过大小限制`);
        const label = ref.label ?? `群图片(${asset.assetRef})`;
        return { image, ...(label ? { label } : {}) };
      }
    }
  }

  async stageGeneratedImage(scopeId: string, image: WorkspaceRasterImage, signal: AbortSignal): Promise<string> {
    const { bytes, mimeType } = image;
    const maxMb = Math.round(MAX_GENERATED_IMAGE_BYTES / (1024 * 1024));
    if (!bytes.length || bytes.byteLength > MAX_GENERATED_IMAGE_BYTES || rasterImageMime(bytes) !== mimeType) {
      throw new Error(`生成图片格式无效或超过 ${maxMb} MiB`);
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
    input: {
      readonly assetRef?: string;
      readonly workspacePath?: string;
      readonly name?: string;
      readonly content?: string;
      readonly encoding?: 'utf8' | 'base64';
    },
  ): Promise<{ readonly base64DataUri: string; readonly fileName: string; readonly bytes: number; readonly attachmentText?: string }> {
    // Inline exports have no filesystem path, even when the display name matches an existing file.
    if (input.content !== undefined) {
      if (!input.name || /[/\\]/u.test(input.name)) throw new Error('生成附件时请用 name 指定文件名，不含路径。');
      const fileName = sanitizeFilenameSegment(input.name, '');
      if (!fileName) throw new Error('请提供有效的附件文件名。');
      const buf = input.encoding === 'base64' ? decodeStrictBase64(input.content) : Buffer.from(input.content, 'utf8');
      if (!buf.length) throw new Error('附件内容不能为空。');
      if (buf.length > MAX_INLINE_FILE_BYTES) {
        throw new Error(`内联附件解码后最多 ${MAX_INLINE_FILE_BYTES} 字节。请先用 write_workspace_file 写入 outbox/，再调用 send_file 并传入 workspace_path。`);
      }
      return {
        base64DataUri: `base64://${buf.toString('base64')}`,
        fileName,
        bytes: buf.length,
        attachmentText: input.encoding !== 'base64' ? input.content : isUtf8(buf) ? buf.toString('utf8') : undefined,
      };
    }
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
    const sizeError = `File size must be between 1 byte and ${MAX_OUTBOUND_FILE_BYTES} bytes`;
    if (st.size > MAX_OUTBOUND_FILE_BYTES) throw new Error(sizeError);
    const buf = await readFile(absPath);
    if (!buf.byteLength || buf.byteLength > MAX_OUTBOUND_FILE_BYTES) throw new Error(sizeError);
    const fileName = sanitizeFilenameSegment(input.name ?? defaultName ?? 'attachment.bin', 'attachment.bin');
    return {
      base64DataUri: `base64://${buf.toString('base64')}`,
      fileName,
      bytes: buf.byteLength,
      attachmentText: isUtf8(buf) ? buf.toString('utf8') : undefined,
    };
  }

  private async materializeQqAvatar(
    scopeId: string,
    cacheFilenameBase: string,
    urls: readonly string[],
    opts: { readonly cacheInWorkspace: boolean; readonly noCache: boolean },
  ): Promise<{
    readonly avatar: ChatAvatarDto;
    readonly avatarImage?: { readonly data: string; readonly mimeType: string };
  }> {
    const canCache = opts.cacheInWorkspace && Boolean(this.deps.sandbox);
    if (canCache && !opts.noCache && this.deps.sandbox) {
      for (const ext of AVATAR_EXTS) {
        const relPath = `inbox/${sanitizeFilenameSegment(`${cacheFilenameBase}${ext}`, 'avatar.jpg')}`;
        const absPath = await this.deps.sandbox.resolveSafePath(scopeId, relPath).catch(() => undefined);
        if (!absPath) continue;
        const st = await stat(absPath).catch(() => undefined);
        if (!st?.isFile() || st.size <= 0 || st.size > MAX_QQ_AVATAR_BYTES) continue;
        if (Date.now() - st.mtimeMs >= AVATAR_CACHE_TTL_MS) continue;
        const buf = await readFile(absPath).catch(() => undefined);
        const detected = buf ? detectAvatarImageMime(buf) : undefined;
        if (!buf || !detected) continue;
        return {
          avatar: {
            available: true,
            workspace_path: relPath,
            mime_type: detected.mimeType,
            bytes: buf.byteLength,
          },
          avatarImage: {
            data: buf.toString('base64'),
            mimeType: detected.mimeType,
          },
        };
      }
    }

    try {
      const fetched = await fetchQqAvatarBytes(urls, MAX_QQ_AVATAR_BYTES, 8_000);
      let workspacePath: string | undefined;
      if (canCache && this.deps.sandbox) {
        try {
          const target = await this.ensureWorkspaceInboxPath(scopeId, `${cacheFilenameBase}${fetched.ext}`);
          const prevSt = await stat(target.absPath).catch(() => undefined);
          const prevBytes = prevSt?.isFile() ? prevSt.size : 0;
          const deltaBytes = Math.max(0, fetched.buffer.byteLength - prevBytes);
          const quota = await this.deps.sandbox.workspaces.checkQuota(scopeId);
          if (quota.totalBytes + deltaBytes <= quota.maxBytes && quota.fileCount + (prevSt ? 0 : 1) <= quota.maxFiles) {
            await writeFile(target.absPath, fetched.buffer, { mode: 0o600 });
            workspacePath = target.relPath;
            for (const ext of AVATAR_EXTS) {
              if (ext === fetched.ext) continue;
              const sibling = `inbox/${sanitizeFilenameSegment(`${cacheFilenameBase}${ext}`, 'avatar.jpg')}`;
              const siblingPath = await this.deps.sandbox.resolveSafePath(scopeId, sibling).catch(() => undefined);
              if (siblingPath) await rm(siblingPath, { force: true }).catch(() => {});
            }
          }
        } catch {
          // Best-effort workspace cache; still return the avatar inline image.
        }
      }
      return {
        avatar: {
          available: true,
          ...(workspacePath ? { workspace_path: workspacePath } : {}),
          mime_type: fetched.mimeType,
          bytes: fetched.buffer.byteLength,
        },
        avatarImage: {
          data: fetched.buffer.toString('base64'),
          mimeType: fetched.mimeType,
        },
      };
    } catch {
      return {
        avatar: {
          available: false,
          error: '头像暂时无法获取',
        },
      };
    }
  }

  private resolveScopeMemberUid(
    scopeId: string,
    opts: { readonly user_ref?: string; readonly actorUserId?: number },
  ): {
    readonly uid: number;
    readonly userRef: string;
    readonly isGroupScope: boolean;
    readonly scopeType: 'group' | 'private';
  } {
    this.seedFromAwarenessIfNeeded(scopeId);
    const mapper = this.getMapper(scopeId);

    let uid: number | undefined;
    if (opts.user_ref) {
      uid = mapper.resolveUserId(opts.user_ref);
      if (!uid) throw new Error('未知成员句柄');
    } else if (opts.actorUserId && Number.isSafeInteger(opts.actorUserId) && opts.actorUserId > 0) {
      uid = opts.actorUserId;
    } else {
      throw new Error('请提供当前会话的成员句柄 user_ref');
    }

    const privMatch = /^private:([1-9]\d*)$/u.exec(scopeId);
    const isGroupScope = /^[1-9]\d*$/u.test(scopeId);
    if (privMatch) {
      const peerId = Number(privMatch[1]);
      if (uid !== peerId && uid !== this.deps.botId) {
        throw new Error('该成员不属于当前私聊会话');
      }
    } else if (!isGroupScope) {
      throw new Error('当前会话不支持成员资料与人设操作');
    }

    mapper.registerSensitiveUserIds([uid]);
    return {
      uid,
      userRef: mapper.toUserRef(uid),
      isGroupScope,
      scopeType: privMatch ? 'private' : 'group',
    };
  }

  private assertCanModifyPersona(
    targetUid: number,
    opts: { readonly actorUserId?: number; readonly canModifyOthers?: boolean },
  ): number {
    if (!opts.actorUserId || !Number.isSafeInteger(opts.actorUserId) || opts.actorUserId <= 0) {
      throw new Error('缺少当前发言者身份，无法修改人设');
    }
    if (!opts.canModifyOthers && (targetUid !== opts.actorUserId || (this.deps.botId > 0 && targetUid === this.deps.botId))) {
      throw new Error('普通成员仅可修改或重置自己的人设，无法修改其他成员人设');
    }
    return opts.actorUserId;
  }

  private buildMemberPersonaDto(
    scopeId: string,
    scopeType: 'group' | 'private',
    userRef: string,
    displayName: string,
    resolved: ResolvedMemberPersona,
  ): ChatMemberPersonaDto {
    const mapper = this.getMapper(scopeId);
    const sanitize = (text: string) => mapper.sanitizeText(text, id => this.resolveName(scopeId, id));
    const layer = resolved.effectiveImageLayer;
    const updatedAtClock = resolved.updatedAt ? formatEpochClock(resolved.updatedAt) : undefined;
    return {
      scope_type: scopeType,
      user_ref: userRef,
      display_name: displayName || userRef,
      has_custom_image: resolved.hasCustomImage,
      has_appearance_note: resolved.hasAppearanceNote,
      image_source: resolved.imageSource,
      note_source: resolved.noteSource,
      ...(resolved.appearanceNote ? { appearance_note: sanitize(resolved.appearanceNote) } : {}),
      ...(layer?.imageMime ? { mime_type: layer.imageMime } : {}),
      ...(layer?.imageBytes !== undefined ? { bytes: layer.imageBytes } : {}),
      ...(updatedAtClock ? { updated_at: updatedAtClock } : {}),
      has_global_override: Boolean(resolved.global),
      has_group_override: Boolean(resolved.groupOverride),
    };
  }

  async getMemberPersona(
    scopeId: string,
    opts: {
      readonly user_ref?: string;
      readonly actorUserId?: number;
      readonly include_image?: boolean;
    } = {},
  ): Promise<ChatMemberPersonaResult> {
    if (!this.deps.personas) {
      throw new Error('人设存储未启用');
    }
    const { uid, userRef, isGroupScope, scopeType } = this.resolveScopeMemberUid(scopeId, opts);
    if (isGroupScope && this.deps.awareness && !this.deps.awareness.roster.getMember(scopeId, uid)) {
      await this.deps.awareness.roster.ensureFresh(scopeId, false).catch(() => {});
    }
    const mapper = this.getMapper(scopeId);
    const displayName = mapper.sanitizeText(this.resolveName(scopeId, uid), id => this.resolveName(scopeId, id));
    const resolved = this.deps.personas.resolveEffective(scopeId, uid);
    const persona = this.buildMemberPersonaDto(scopeId, scopeType, userRef, displayName, resolved);
    let personaImage: { readonly data: string; readonly mimeType: string } | undefined;
    if (opts.include_image !== false && resolved.effectiveImageLayer) {
      const img = await this.deps.personas.readPersonaImage(resolved.effectiveImageLayer).catch(() => null);
      if (img) {
        personaImage = {
          data: img.bytes.toString('base64'),
          mimeType: img.mimeType,
        };
      }
    }
    return {
      persona,
      ...(personaImage ? { personaImage } : {}),
    };
  }

  async setMemberPersona(
    scopeId: string,
    opts: {
      readonly user_ref?: string;
      readonly actorUserId?: number;
      readonly canModifyOthers?: boolean;
      readonly scope?: 'global' | 'group';
      readonly asset_ref?: string;
      readonly workspace_path?: string;
      readonly appearance_note?: string | null;
      readonly signal?: AbortSignal;
    },
  ): Promise<ChatMemberPersonaResult & { readonly saved_scope: 'global' | 'group' }> {
    if (!this.deps.personas) {
      throw new Error('人设存储未启用');
    }
    const { uid, userRef, isGroupScope } = this.resolveScopeMemberUid(scopeId, opts);
    const actorUserId = this.assertCanModifyPersona(uid, opts);

    const targetScope = opts.scope ?? 'global';
    if (targetScope !== 'global' && targetScope !== 'group') {
      throw new Error('scope 必须是 global 或 group');
    }
    if (targetScope === 'group' && !isGroupScope) {
      throw new Error('仅群聊支持设置单群人设覆写');
    }
    if (opts.asset_ref && opts.workspace_path) {
      throw new Error('不能同时传入 asset_ref 与 workspace_path');
    }

    let imageBytes: Buffer | undefined;
    if (opts.asset_ref) {
      const archive = this.getArchive(scopeId);
      const asset = archive.assetByRef.get(opts.asset_ref.trim());
      if (!asset || asset.kind !== 'image') {
        throw new Error(`图片资源 ${opts.asset_ref} 不存在或不是图片`);
      }
      if (asset.msgRef) {
        const msg = archive.messageByRef.get(asset.msgRef);
        if (msg?.rawMessageId && this.isMessageRecalled(scopeId, msg.rawMessageId)) {
          throw new Error(`图片资源 ${opts.asset_ref} 所在消息已撤回`);
        }
      }
      const read = await this.readImageForVision(scopeId, asset.assetRef);
      imageBytes = Buffer.from(read.data, 'base64');
    } else if (opts.workspace_path) {
      if (!this.deps.sandbox) {
        throw new Error('当前会话工作区不可用');
      }
      const absPath = await this.deps.sandbox.resolveSafePath(scopeId, opts.workspace_path);
      const st = await stat(absPath);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_GENERATED_IMAGE_BYTES) {
        throw new Error('工作区人设图片不存在或超过大小限制');
      }
      imageBytes = await readFile(absPath);
    }

    if (imageBytes === undefined && opts.appearance_note === undefined) {
      throw new Error('请至少提供 asset_ref / workspace_path 或 appearance_note');
    }

    const sanitizedNote = opts.appearance_note === undefined || opts.appearance_note === null
      ? opts.appearance_note
      : this.sanitizeText(scopeId, opts.appearance_note);

    await this.deps.personas.upsertPersona({
      scopeKey: targetScope === 'group' ? scopeId : GLOBAL_PERSONA_SCOPE_KEY,
      userId: uid,
      imageBytes,
      appearanceNote: sanitizedNote,
      updatedByUserId: actorUserId,
      updatedBySource: 'chat',
      signal: opts.signal,
    });

    const result = await this.getMemberPersona(scopeId, {
      user_ref: userRef,
      actorUserId,
      include_image: Boolean(imageBytes),
    });
    return {
      saved_scope: targetScope,
      ...result,
    };
  }

  async clearMemberPersona(
    scopeId: string,
    opts: {
      readonly user_ref?: string;
      readonly actorUserId?: number;
      readonly canModifyOthers?: boolean;
      readonly scope?: 'auto' | 'group' | 'global' | 'all';
      readonly clear_image?: boolean;
      readonly clear_note?: boolean;
    },
  ): Promise<{
    readonly cleared_scopes: readonly ('group' | 'global')[];
    readonly persona: ChatMemberPersonaDto;
  }> {
    if (!this.deps.personas) {
      throw new Error('人设存储未启用');
    }
    const { uid, userRef, isGroupScope } = this.resolveScopeMemberUid(scopeId, opts);
    const actorUserId = this.assertCanModifyPersona(uid, opts);

    const clearImage = opts.clear_image !== false;
    const clearNote = opts.clear_note !== false;
    if (!clearImage && !clearNote) {
      throw new Error('clear_image 与 clear_note 不能同时为 false');
    }

    const scopeMode = opts.scope ?? 'auto';
    if (scopeMode !== 'auto' && scopeMode !== 'group' && scopeMode !== 'global' && scopeMode !== 'all') {
      throw new Error('scope 必须是 auto、group、global 或 all');
    }
    if (scopeMode === 'group' && !isGroupScope) {
      throw new Error('仅群聊支持清除单群人设覆写');
    }

    const clearOpts = {
      clearImage,
      clearNote,
      updatedByUserId: actorUserId,
      updatedBySource: 'chat' as const,
    };
    const clearedScopes: Array<'group' | 'global'> = [];

    if (scopeMode === 'auto') {
      const current = this.deps.personas.resolveEffective(scopeId, uid);
      if (isGroupScope && current.groupOverride) {
        if (await this.deps.personas.clearPersona(scopeId, uid, clearOpts)) {
          clearedScopes.push('group');
        }
      } else if (await this.deps.personas.clearPersona(GLOBAL_PERSONA_SCOPE_KEY, uid, clearOpts)) {
        clearedScopes.push('global');
      }
    } else if (scopeMode === 'group') {
      if (await this.deps.personas.clearPersona(scopeId, uid, clearOpts)) {
        clearedScopes.push('group');
      }
    } else if (scopeMode === 'global') {
      if (await this.deps.personas.clearPersona(GLOBAL_PERSONA_SCOPE_KEY, uid, clearOpts)) {
        clearedScopes.push('global');
      }
    } else {
      if (isGroupScope && await this.deps.personas.clearPersona(scopeId, uid, clearOpts)) {
        clearedScopes.push('group');
      }
      if (await this.deps.personas.clearPersona(GLOBAL_PERSONA_SCOPE_KEY, uid, clearOpts)) {
        clearedScopes.push('global');
      }
    }

    const latest = await this.getMemberPersona(scopeId, {
      user_ref: userRef,
      actorUserId,
      include_image: false,
    });
    return {
      cleared_scopes: clearedScopes,
      persona: latest.persona,
    };
  }

  async getMemberProfile(
    scopeId: string,
    opts: {
      readonly user_ref?: string;
      readonly actorUserId?: number;
      readonly include_avatar?: boolean;
      readonly include_persona?: boolean;
      readonly image_source?: 'persona' | 'avatar';
      readonly no_cache?: boolean;
      readonly cache_in_workspace?: boolean;
    } = {},
  ): Promise<ChatMemberProfileResult> {
    const { uid, userRef, isGroupScope, scopeType } = this.resolveScopeMemberUid(scopeId, opts);
    const archive = this.getArchive(scopeId);
    const mapper = this.getMapper(scopeId);
    const noCache = opts.no_cache === true;
    const includeAvatar = opts.include_avatar !== false;
    const cacheInWorkspace = opts.cache_in_workspace !== false;

    if (isGroupScope && this.deps.awareness && !this.deps.awareness.roster.getMember(scopeId, uid)) {
      await this.deps.awareness.roster.ensureFresh(scopeId, false).catch(() => {});
    }
    const rosterMember = isGroupScope ? this.deps.awareness?.roster.getMember(scopeId, uid) : undefined;

    const signal = AbortSignal.timeout(6_000);
    const [rawMember, rawStranger] = await Promise.all([
      isGroupScope && this.deps.onebot
        ? this.deps.onebot.query('get_group_member_info', { group_id: Number(scopeId), user_id: uid, no_cache: noCache }, signal).catch(() => undefined)
        : Promise.resolve(undefined),
      this.deps.onebot
        ? this.deps.onebot.query('get_stranger_info', { user_id: uid, no_cache: noCache }, signal).catch(() => undefined)
        : Promise.resolve(undefined),
    ]);

    const memberRec = asRecord(rawMember);
    const strangerRec = asRecord(rawStranger);
    if (isGroupScope && memberRec) {
      const reportedGroup = positiveId(memberRec.group_id);
      if (reportedGroup !== undefined && String(reportedGroup) !== scopeId) {
        throw new Error('未在当前群聊中找到该成员');
      }
    }
    const speakerStats = this.deps.awareness?.getSpeakerStats(scopeId) ?? [];
    const statItem = speakerStats.find(s => s.userId === uid);
    if (isGroupScope && !memberRec && !rosterMember) {
      const knownInGroup = uid === this.deps.botId
        || uid === opts.actorUserId
        || Boolean(statItem)
        || archive.messages.some(m => m.userId === uid)
        || Boolean(this.identityHooks?.resolveOpaqueUserId(scopeId, userRef));
      if (!knownInGroup) {
        throw new Error('未在当前群聊中找到该成员');
      }
    }

    const normalized = normalizeRawMemberProfile(uid, memberRec, strangerRec, rosterMember);
    const isBot = uid === this.deps.botId && this.deps.botId > 0;
    const sanitize = (text: string) => mapper.sanitizeText(text, id => this.resolveName(scopeId, id));
    const displayName = isBot
      ? 'Susuro(Bot)'
      : sanitize(normalized.card || normalized.nickname || this.resolveName(scopeId, uid));
    const lastActiveAt = Math.max(statItem?.lastActiveAt ?? 0, rosterMember?.lastActiveAt ?? 0, normalized.lastSentTimeMs ?? 0);
    const isActive5m = lastActiveAt >= Date.now() - 300_000;

    const location: ChatMemberLocationDto | null = normalized.location
      ? {
          display: sanitize(normalized.location.display),
          ...(normalized.location.country ? { country: sanitize(normalized.location.country) } : {}),
          ...(normalized.location.province ? { province: sanitize(normalized.location.province) } : {}),
          ...(normalized.location.city ? { city: sanitize(normalized.location.city) } : {}),
          ...(normalized.location.area ? { area: sanitize(normalized.location.area) } : {}),
          ...(normalized.location.hometown ? { hometown: sanitize(normalized.location.hometown) } : {}),
        }
      : null;

    const resolvedPersona = opts.include_persona === false ? undefined : this.deps.personas?.resolveEffective(scopeId, uid);
    const personaDto = resolvedPersona
      ? this.buildMemberPersonaDto(scopeId, scopeType, userRef, displayName, resolvedPersona)
      : undefined;

    let avatarOutcome: {
      readonly avatar: ChatAvatarDto;
      readonly avatarImage?: { readonly data: string; readonly mimeType: string };
    } | undefined;
    let customPersonaImage: { readonly data: string; readonly mimeType: string } | undefined;
    let returnedImageSource: 'custom_persona' | 'qq_avatar' | undefined;

    if (includeAvatar) {
      if (opts.image_source !== 'avatar' && resolvedPersona?.effectiveImageLayer && this.deps.personas) {
        const customImg = await this.deps.personas.readPersonaImage(resolvedPersona.effectiveImageLayer).catch(() => null);
        if (customImg) {
          customPersonaImage = {
            data: customImg.bytes.toString('base64'),
            mimeType: customImg.mimeType,
          };
          returnedImageSource = 'custom_persona';
        }
      }
      if (!customPersonaImage) {
        avatarOutcome = await this.materializeQqAvatar(scopeId, `avatar_${userRef}`, buildUserAvatarUrls(uid, normalized.avatarUrl), {
          cacheInWorkspace,
          noCache,
        });
        if (avatarOutcome.avatarImage) {
          returnedImageSource = 'qq_avatar';
        }
      }
    }

    const joinTime = formatEpochClock(normalized.joinTimeMs);
    const lastSentTime = formatEpochClock(normalized.lastSentTimeMs);
    const titleExpireTime = formatEpochClock(normalized.titleExpireAtMs);
    const shutUpUntil = formatEpochClock(normalized.shutUpUntilMs);

    const profile: ChatMemberProfileDto = {
      user_ref: userRef,
      scope_type: scopeType,
      display_name: displayName || userRef,
      ...(normalized.nickname ? { nickname: sanitize(normalized.nickname) } : {}),
      ...(normalized.card ? { card: sanitize(normalized.card) } : {}),
      role: isBot ? 'bot' : (normalized.role ?? statItem?.qqRole ?? 'member'),
      ...(normalized.sex ? { sex: normalized.sex } : {}),
      ...(normalized.age !== undefined ? { age: normalized.age } : {}),
      ...(normalized.birthday ? { birthday: normalized.birthday } : {}),
      ...(normalized.signature ? { signature: sanitize(normalized.signature) } : {}),
      ...(normalized.qqLevel !== undefined ? { qq_level: normalized.qqLevel } : {}),
      ...(normalized.groupLevel ? { group_level: normalized.groupLevel } : {}),
      ...(normalized.title ? { title: sanitize(normalized.title) } : {}),
      ...(titleExpireTime ? { title_expire_time: titleExpireTime } : {}),
      ...(joinTime ? { join_time: joinTime } : {}),
      ...(lastSentTime ? { last_sent_time: lastSentTime } : {}),
      ...(shutUpUntil ? { shut_up_until: shutUpUntil } : {}),
      is_active_5m: isActive5m,
      recent_message_count: statItem?.messageCount ?? 0,
      location,
      ...(avatarOutcome ? { avatar: avatarOutcome.avatar } : {}),
      ...(returnedImageSource ? { returned_image_source: returnedImageSource } : {}),
      ...(personaDto ? { persona: personaDto } : {}),
    };

    return {
      profile,
      ...((customPersonaImage ?? avatarOutcome?.avatarImage) ? { avatarImage: customPersonaImage ?? avatarOutcome?.avatarImage } : {}),
    };
  }

  async getGroupInfo(
    scopeId: string,
    opts: {
      readonly include_avatar?: boolean;
      readonly include_notices?: boolean;
      readonly include_honors?: boolean;
      readonly no_cache?: boolean;
      readonly cache_in_workspace?: boolean;
    } = {},
  ): Promise<ChatGroupInfoResult> {
    if (!/^[1-9]\d*$/u.test(scopeId)) {
      throw new Error('仅群聊支持查询群信息');
    }
    this.seedFromAwarenessIfNeeded(scopeId);
    const mapper = this.getMapper(scopeId);
    const groupId = Number(scopeId);
    const noCache = opts.no_cache === true;
    const includeNotices = opts.include_notices !== false;
    const includeHonors = opts.include_honors === true;
    const includeAvatar = opts.include_avatar === true;
    const cacheInWorkspace = opts.cache_in_workspace !== false;

    if (this.deps.awareness) {
      await this.deps.awareness.roster.ensureFresh(scopeId, noCache).catch(() => {});
    }
    const roster = this.deps.awareness?.roster.getRoster(scopeId);

    const signal = AbortSignal.timeout(6_000);
    const [rawInfo, rawDetail, rawNotices, rawHonors] = await Promise.all([
      this.deps.onebot
        ? this.deps.onebot.query('get_group_info', { group_id: groupId, no_cache: noCache }, signal).catch(() => undefined)
        : Promise.resolve(undefined),
      this.deps.onebot
        ? this.deps.onebot.query('get_group_detail_info', { group_id: groupId }, signal).catch(() => undefined)
        : Promise.resolve(undefined),
      includeNotices && this.deps.onebot
        ? this.deps.onebot.query('_get_group_notice', { group_id: groupId }, signal).catch(() => undefined)
        : Promise.resolve(undefined),
      includeHonors && this.deps.onebot
        ? this.deps.onebot.query('get_group_honor_info', { group_id: groupId, type: 'all' }, signal).catch(() => undefined)
        : Promise.resolve(undefined),
    ]);

    const normalizedInfo = normalizeRawGroupInfo(groupId, asRecord(rawInfo), asRecord(rawDetail), roster);
    const parsedNotices = includeNotices ? normalizeRawGroupNotices(rawNotices) : [];
    const parsedHonors = includeHonors ? normalizeRawGroupHonors(rawHonors) : undefined;

    let ownerId: number | undefined;
    const adminIds: number[] = [];
    if (roster) {
      for (const member of roster.members.values()) {
        if (member.role === 'owner' && ownerId === undefined) ownerId = member.userId;
        else if (member.role === 'admin') adminIds.push(member.userId);
      }
    }
    adminIds.sort((a, b) => a - b);

    const honorUserIds = parsedHonors
      ? [
          ...(parsedHonors.currentTalkative ? [parsedHonors.currentTalkative.userId] : []),
          ...parsedHonors.talkativeList.map(h => h.userId),
          ...parsedHonors.performerList.map(h => h.userId),
          ...parsedHonors.legendList.map(h => h.userId),
          ...parsedHonors.strongNewbieList.map(h => h.userId),
          ...parsedHonors.emotionList.map(h => h.userId),
        ]
      : [];
    mapper.registerSensitiveUserIds([
      ...(ownerId !== undefined ? [ownerId] : []),
      ...adminIds,
      ...parsedNotices.flatMap(n => (n.senderId !== undefined ? [n.senderId] : [])),
      ...honorUserIds,
    ]);

    const sanitize = (text: string) => mapper.sanitizeText(text, id => this.resolveName(scopeId, id));
    const toMemberTag = (uid: number, fallback?: string) => ({
      user_ref: mapper.toUserRef(uid),
      display_name: sanitize(this.resolveName(scopeId, uid, fallback)),
    });

    const projectHonor = (item: NormalizedGroupHonorMember): ChatGroupHonorMemberDto => ({
      ...toMemberTag(item.userId, item.nickname),
      ...(item.description ? { description: sanitize(item.description) } : {}),
      ...(item.dayCount !== undefined ? { day_count: item.dayCount } : {}),
    });

    const notices: ChatGroupNoticeDto[] = parsedNotices.map(n => {
      const publishTime = formatEpochClock(n.publishTimeMs);
      return {
        ...(n.noticeId ? { notice_id: n.noticeId } : {}),
        ...(n.senderId !== undefined ? { sender_user_ref: mapper.toUserRef(n.senderId), sender_name: sanitize(this.resolveName(scopeId, n.senderId)) } : {}),
        ...(publishTime ? { publish_time: publishTime } : {}),
        text: sanitize(n.text),
        image_count: n.imageCount,
        ...(n.pinned !== undefined ? { pinned: n.pinned } : {}),
      };
    });

    const avatarOutcome = includeAvatar
      ? await this.materializeQqAvatar(scopeId, 'avatar_group', buildGroupAvatarUrls(groupId, normalizedInfo.avatarUrl), {
          cacheInWorkspace,
          noCache,
        })
      : undefined;

    const createTime = formatEpochClock(normalizedInfo.groupCreateTimeMs);
    const group: ChatGroupInfoDto = {
      scope_type: 'group',
      ...(normalizedInfo.groupName ? { group_name: sanitize(normalizedInfo.groupName) } : {}),
      ...(normalizedInfo.memberCount !== undefined ? { member_count: normalizedInfo.memberCount } : {}),
      ...(normalizedInfo.maxMemberCount !== undefined ? { max_member_count: normalizedInfo.maxMemberCount } : {}),
      ...(normalizedInfo.groupMemo ? { group_memo: sanitize(normalizedInfo.groupMemo) } : {}),
      ...(createTime ? { group_create_time: createTime } : {}),
      ...(normalizedInfo.groupLevel !== undefined ? { group_level: normalizedInfo.groupLevel } : {}),
      ...(normalizedInfo.allShut !== undefined ? { all_shut: normalizedInfo.allShut } : {}),
      ...(ownerId !== undefined ? { owner: toMemberTag(ownerId) } : {}),
      admins: adminIds.map(id => toMemberTag(id)),
      notices,
      ...(parsedHonors
        ? {
            honors: {
              ...(parsedHonors.currentTalkative ? { current_talkative: projectHonor(parsedHonors.currentTalkative) } : {}),
              talkative_list: parsedHonors.talkativeList.map(projectHonor),
              performer_list: parsedHonors.performerList.map(projectHonor),
              legend_list: parsedHonors.legendList.map(projectHonor),
              strong_newbie_list: parsedHonors.strongNewbieList.map(projectHonor),
              emotion_list: parsedHonors.emotionList.map(projectHonor),
            },
          }
        : {}),
      ...(avatarOutcome ? { avatar: avatarOutcome.avatar } : {}),
    };

    return {
      group,
      ...(avatarOutcome?.avatarImage ? { avatarImage: avatarOutcome.avatarImage } : {}),
    };
  }

  async listGroupFilePage(scopeId: string, opts: GroupFileListingOptions = {}): Promise<ScopedGroupFilePage> {
    const groupId = this.requireGroupFileScope(scopeId);
    if (!this.groupFileDirectory) throw new GroupFilePageError('当前 OneBot 连接不可用，无法查询群文件。');

    const query = opts.query?.trim();
    if (query && opts.folderId) throw new GroupFilePageInputError('按名搜索覆盖当前群，浏览指定目录时请单独传入文件夹。');
    let request: GroupFilePageRequest;
    if (opts.cursor) {
      const state = this.groupFileCursors.get(opts.cursor);
      if (!state || state.scopeId !== scopeId || state.expires <= Date.now()) {
        throw new GroupFilePageInputError('群文件分页游标无效或已过期，请重新查询。');
      }
      if ((query !== undefined && (state.request.mode !== 'search' || query !== state.request.query))
        || (opts.folderId !== undefined && (state.request.mode !== 'list' || opts.folderId !== state.request.folderId))
        || (opts.limit !== undefined && opts.limit !== state.request.limit)) {
        throw new GroupFilePageInputError('续页请使用原查询条件和页大小。');
      }
      request = state.request;
    } else {
      const limit = opts.limit ?? DEFAULT_GROUP_FILE_PAGE_SIZE;
      request = query ? { mode: 'search', query, limit } : { mode: 'list', folderId: opts.folderId, startIndex: 0, limit };
    }

    const { next, ...page } = await this.groupFileDirectory.page(groupId, request, opts.signal);
    const archive = this.getArchive(scopeId);
    for (const file of page.files) this.registerGroupFile(archive, file);
    let nextCursor: string | undefined;
    if (next) {
      nextCursor = `gfc_${randomUUID().replaceAll('-', '')}`;
      this.groupFileCursors.set(nextCursor, { scopeId, request: next, expires: Date.now() + GROUP_FILE_CURSOR_TTL_MS });
      if (this.groupFileCursors.size > MAX_GROUP_FILE_CURSORS) this.groupFileCursors.delete(this.groupFileCursors.keys().next().value!);
    }
    return { ...page, nextCursor, ...(request.mode === 'search' ? { query: request.query } : { folderId: request.folderId }) };
  }

  private requireGroupFileScope(scopeId: string): number {
    const groupId = positiveId(scopeId);
    const managed = this.deps.getManagedGroupIds?.();
    if (!groupId || (managed && !managed.includes(groupId))) throw new GroupFilePageInputError('当前群聊无法查询群文件。');
    return groupId;
  }

  async listGroupFiles(
    scopeId: string,
    opts: {
      readonly folder_ref?: string;
      readonly query?: string;
      readonly cursor?: string;
      readonly include_system_info?: boolean;
      readonly limit?: number;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<ChatGroupFilesDto> {
    const groupId = this.requireGroupFileScope(scopeId);
    const archive = this.getArchive(scopeId);
    const mapper = this.getMapper(scopeId);
    this.seedFromAwarenessIfNeeded(scopeId);
    const folderRef = opts.folder_ref?.trim();
    const folderId = folderRef ? mapper.resolveFolderId(folderRef) : undefined;
    if (folderRef && !folderId) {
      throw new Error('未知群文件夹句柄');
    }

    const listing = await this.listGroupFilePage(scopeId, {
      folderId, query: opts.query, cursor: opts.cursor, limit: opts.limit, signal: opts.signal,
    });
    const rawSysInfo = opts.include_system_info === true
      ? await this.deps.onebot?.query('get_group_file_system_info', { group_id: groupId }, opts.signal ?? AbortSignal.timeout(3000)).catch(() => undefined)
      : undefined;
    const sysInfo = normalizeRawGroupFileSystemInfo(rawSysInfo);

    mapper.registerSensitiveUserIds([
      ...listing.folders.flatMap(f => (f.creatorId !== undefined ? [f.creatorId] : [])),
      ...listing.files.flatMap(f => (f.uploaderId !== undefined ? [f.uploaderId] : [])),
    ]);

    const sanitize = (text: string) => mapper.sanitizeText(text, id => this.resolveName(scopeId, id));

    const folders: ChatGroupFolderDto[] = [];
    for (const folder of listing.folders) {
      const ref = mapper.toFolderRef(folder.folderId);
      const creatorName = folder.creatorId !== undefined
        ? sanitize(this.resolveName(scopeId, folder.creatorId, folder.creatorName))
        : (folder.creatorName ? sanitize(folder.creatorName) : undefined);
      const folderName = sanitize(folder.folderName);
      const createTime = formatEpochClock(folder.createTimeMs);
      folders.push({
        folder_ref: ref,
        folder_name: folderName,
        ...(createTime ? { create_time: createTime } : {}),
        ...(folder.creatorId !== undefined ? { creator_user_ref: mapper.toUserRef(folder.creatorId) } : {}),
        ...(creatorName ? { creator_name: creatorName } : {}),
        ...(folder.totalFileCount !== undefined ? { total_file_count: folder.totalFileCount } : {}),
      });
    }

    const files: ChatGroupFileDto[] = [];
    for (const file of listing.files) {
      const uploaderName = file.uploaderId !== undefined
        ? sanitize(this.resolveName(scopeId, file.uploaderId, file.uploaderName))
        : (file.uploaderName ? sanitize(file.uploaderName) : undefined);
      const fileName = sanitize(file.fileName);
      const registered = this.registerGroupFile(archive, file);
      const uploadTime = formatEpochClock(file.uploadTimeMs);
      const modifyTime = formatEpochClock(file.modifyTimeMs);
      const deadTime = file.deadTimeMs !== undefined && file.deadTimeMs > 0 ? formatEpochClock(file.deadTimeMs) : undefined;
      files.push({
        asset_ref: registered.assetRef,
        name: fileName,
        ...(videoFileMime(file.fileName) ? { video_inspectable: true } : {}),
        ...(file.fileSize !== undefined ? { size_bytes: file.fileSize } : {}),
        ...(uploadTime ? { upload_time: uploadTime } : {}),
        ...(modifyTime ? { modify_time: modifyTime } : {}),
        ...(deadTime ? { dead_time: deadTime } : {}),
        ...(file.downloadTimes !== undefined ? { download_times: file.downloadTimes } : {}),
        ...(file.uploaderId !== undefined ? { uploader_user_ref: mapper.toUserRef(file.uploaderId) } : {}),
        ...(uploaderName ? { uploader_name: uploaderName } : {}),
        ...(registered.workspacePath ? { cached_workspace_path: registered.workspacePath } : {}),
      });
    }

    return {
      ...(listing.folderId ? { folder_ref: mapper.toFolderRef(listing.folderId) } : {}),
      ...(listing.query ? { query: sanitize(listing.query) } : {}),
      has_more: Boolean(listing.nextCursor),
      ...(listing.nextCursor ? { next_cursor: listing.nextCursor } : {}),
      ...(listing.matchCount !== undefined ? { total_matches: listing.matchCount } : {}),
      ...(sysInfo
        ? {
            system_info: {
              ...(sysInfo.fileCount !== undefined ? { file_count: sysInfo.fileCount } : {}),
              ...(sysInfo.limitCount !== undefined ? { limit_count: sysInfo.limitCount } : {}),
              ...(sysInfo.usedSpaceBytes !== undefined ? { used_space_bytes: sysInfo.usedSpaceBytes } : {}),
              ...(sysInfo.totalSpaceBytes !== undefined ? { total_space_bytes: sysInfo.totalSpaceBytes } : {}),
            },
          }
        : {}),
      folder_count: folders.length,
      file_count: files.length,
      folders,
      files,
    };
  }
}
