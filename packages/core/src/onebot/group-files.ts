import type { NormalizedGroupFilesListing } from '../bridge/qq-profile.js';
import { normalizeRawGroupFilesListing } from '../bridge/qq-profile.js';
import { asRecord, numericId } from './protocol.js';
import type { OneBotClient } from './client.js';

export const DEFAULT_GROUP_FILE_PAGE_SIZE = 20;
export const MAX_GROUP_FILE_PAGE_SIZE = 50;

const GROUP_FILE_ORIGIN = 'https://pan.qun.qq.com';
const MAX_RESPONSE_BYTES = 256 * 1024;
const SESSION_TTL_MS = 5 * 60_000;
const COOKIE_NAMES = new Set(['uin', 'skey', 'p_uin', 'p_skey']);

interface GroupFileWebSession {
  readonly cookie: string;
  readonly bkn: number;
}

export type GroupFilePageRequest = {
  readonly limit: number;
} & (
  | { readonly mode: 'list'; readonly folderId?: string; readonly startIndex: number }
  | { readonly mode: 'search'; readonly query: string; readonly searchCursor?: string }
);

export interface GroupFilePage extends NormalizedGroupFilesListing {
  readonly next?: GroupFilePageRequest;
  /** Search matches across the group. A directory's total can include other folders. */
  readonly matchCount?: number;
}

export class GroupFilePageError extends Error {}
export class GroupFilePageInputError extends GroupFilePageError {}

function parseSession(raw: string | undefined): GroupFileWebSession {
  const cookies = new Map<string, string>();
  if (raw && raw.length <= 8192 && !/[\r\n\0]/u.test(raw)) {
    for (const entry of raw.split(';')) {
      const pair = /^\s*(\w+)=([!-~]+)\s*$/u.exec(entry);
      if (pair && COOKIE_NAMES.has(pair[1]!)) cookies.set(pair[1]!, pair[2]!);
    }
  }
  const skey = cookies.get('skey');
  if (!skey || !cookies.has('uin')) throw new GroupFilePageError('QQ 群文件会话不可用，请检查 OneBot 的网页凭据支持。');
  let hash = 5381;
  for (let i = 0; i < skey.length; i += 1) hash = (Math.imul(hash, 33) + skey.charCodeAt(i)) | 0;
  return { cookie: Array.from(cookies, ([name, value]) => `${name}=${value}`).join('; '), bkn: hash & 0x7fffffff };
}

async function readPageResponse(response: Response): Promise<unknown> {
  if (!response.body || Number(response.headers.get('content-length') ?? 0) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new GroupFilePageError('QQ 群文件查询返回无效数据。');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_RESPONSE_BYTES) throw new GroupFilePageError('QQ 群文件查询返回数据过大。');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
}

/** Fetches a single directory page or a single server-side filename search page. */
export class QqGroupFileDirectory {
  private session?: { readonly value: GroupFileWebSession; readonly expires: number };
  private pendingSession?: Promise<GroupFileWebSession>;

  constructor(private readonly onebot: Pick<OneBotClient, 'getGroupFileWebCookies'>) {}

  private async getSession(): Promise<GroupFileWebSession> {
    if (this.session && Date.now() < this.session.expires) return this.session.value;
    if (!this.pendingSession) {
      this.pendingSession = this.onebot.getGroupFileWebCookies(AbortSignal.timeout(3500))
        .then(parseSession).then(value => {
          this.session = { value, expires: Date.now() + SESSION_TTL_MS };
          return value;
        }).finally(() => { this.pendingSession = undefined; });
    }
    return this.pendingSession;
  }

  async page(groupId: number, request: GroupFilePageRequest, signal?: AbortSignal): Promise<GroupFilePage> {
    if (!Number.isSafeInteger(groupId) || groupId <= 0 || !Number.isInteger(request.limit)
      || request.limit < 1 || request.limit > MAX_GROUP_FILE_PAGE_SIZE
      || (request.mode === 'list' && (!Number.isSafeInteger(request.startIndex) || request.startIndex < 0
        || (request.folderId?.length ?? 0) > 256))
      || (request.mode === 'search' && (!request.query.trim() || request.query.length > 120
        || (request.searchCursor?.length ?? 0) > 1024))) {
      throw new GroupFilePageInputError('QQ 群文件分页参数无效。');
    }
    const endpoint = request.mode === 'list' ? 'get_file_list' : 'search_file';
    const url = new URL(`/cgi-bin/group_file/${endpoint}`, GROUP_FILE_ORIGIN);
    url.search = new URLSearchParams(request.mode === 'list' ? {
      folder_id: request.folderId ?? '/', start_index: String(request.startIndex),
      cnt: String(request.limit), filter_code: '0',
    } : {
      key_word: request.query, search_type: '0', app_id: '4', count: String(request.limit),
      ...(request.searchCursor ? { cookie: request.searchCursor } : {}),
    }).toString();
    url.searchParams.set('src', 'qpan');
    url.searchParams.set('gc', String(groupId));

    signal?.throwIfAborted();
    const session = await this.getSession().catch(() => {
      throw new GroupFilePageError('QQ 群文件会话不可用，请检查 OneBot 的网页凭据支持。');
    });
    url.searchParams.set('bkn', String(session.bkn));
    const timeout = AbortSignal.timeout(8000);
    let result;
    try {
      const response = await fetch(url, {
        headers: { cookie: session.cookie, referer: `${GROUP_FILE_ORIGIN}/clt_filetab/groupShareClientNew.html`, accept: 'application/json' },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        redirect: 'error',
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new GroupFilePageError('QQ 群文件查询暂时不可用。');
      }
      result = asRecord(await readPageResponse(response));
    } catch {
      signal?.throwIfAborted();
      throw new GroupFilePageError('QQ 群文件查询暂时不可用。');
    }
    if (!result || numericId(result.ec) !== 0 || !Array.isArray(result.file_list)) {
      if (this.session?.value === session) this.session = undefined;
      throw new GroupFilePageError('QQ 群文件查询未成功，请稍后重试。');
    }
    if (result.file_list.length > request.limit) throw new GroupFilePageError('QQ 群文件查询返回了超出请求的条目。');

    const files = [];
    const folders = [];
    for (const item of result.file_list) {
      const entry = asRecord(item);
      if (!entry || (entry.gc !== undefined && numericId(entry.gc) !== groupId)) continue;
      if (request.mode === 'list' && numericId(entry.type) === 2) {
        folders.push({
          folder_id: entry.id, folder_name: entry.name, create_time: entry.create_time,
          creator: entry.owner_uin, creator_name: entry.owner_name, total_file_count: entry.size,
        });
      } else if (request.mode === 'search' || numericId(entry.type) === 1) {
        files.push({
          file_id: entry.id, file_name: entry.name, busid: entry.bus_id, file_size: entry.size,
          upload_time: entry.upload_time ?? entry.create_time, modify_time: entry.modify_time,
          dead_time: entry.dead_time, download_times: entry.download_times,
          uploader: entry.owner_uin ?? entry.uin, uploader_name: entry.owner_name ?? entry.uin_name,
        });
      }
    }
    const listing = normalizeRawGroupFilesListing({ files, folders });
    if (request.mode === 'list') {
      const index = numericId(result.next_index);
      if (index === undefined || index < 0 || (index !== 0 && index <= request.startIndex)) {
        throw new GroupFilePageError('QQ 群文件目录返回了无效的续页位置。');
      }
      return { ...listing, ...(index ? { next: { ...request, startIndex: index } } : {}) };
    }
    const endFlag = typeof result.is_end === 'boolean' ? Number(result.is_end) : numericId(result.is_end);
    if (endFlag !== 0 && endFlag !== 1) throw new GroupFilePageError('QQ 群文件搜索返回了无效的续页位置。');
    const cursor = result.cookie;
    if (endFlag === 0 && (typeof cursor !== 'string' || !cursor || cursor.length > 1024 || cursor === request.searchCursor)) {
      throw new GroupFilePageError('QQ 群文件搜索返回了无效的续页位置。');
    }
    const count = numericId(result.total);
    return {
      ...listing,
      ...(endFlag === 0 && typeof cursor === 'string' ? { next: { ...request, searchCursor: cursor } } : {}),
      ...(count !== undefined && count >= 0 ? { matchCount: count } : {}),
    };
  }
}
