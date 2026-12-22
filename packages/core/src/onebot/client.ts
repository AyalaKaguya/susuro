import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { WebSocket, type RawData } from 'ws';
import type { QQConfig } from '../config.js';
import { asRecord, normalizeOneBotEvent, numericId, positiveId } from './protocol.js';
import type { QQAction, QQInbound, RecordData } from './protocol.js';

export type { QQAction, QQInbound, QQSendSegment, QQSenderInfo, QQSenderRole } from './protocol.js';

type Role = 'universal' | 'api' | 'event';

export const ONEBOT_GROUP_FILE_LIST_TIMEOUT_MS = 20_000;

export type OneBotQueryAction =
  | 'get_group_info'
  | 'get_group_detail_info'
  | 'get_group_list'
  | 'get_group_member_list'
  | 'get_group_member_info'
  | 'get_stranger_info'
  | '_get_group_notice'
  | 'get_group_honor_info'
  | 'get_group_msg_history'
  | 'get_friend_msg_history'
  | 'get_friend_list'
  | 'get_login_info'
  | 'fetch_custom_face_detail'
  | 'get_msg'
  | 'get_forward_msg'
  | 'get_image'
  | 'get_record'
  | 'get_file'
  | 'get_group_file_url'
  | 'get_group_file_system_info'
  | 'get_group_root_files'
  | 'get_group_files_by_folder';

export interface QQObservedFileUpload {
  readonly groupId: string;
  readonly userId: number;
  readonly name: string;
  readonly fileId?: string;
  readonly busid?: number;
  readonly size?: number;
  readonly url?: string;
  readonly ts: number;
}

export interface QQObservedContact {
  kind: 'group' | 'private';
  groupId?: number;
  groupName?: string;
  userId?: number;
  nickname?: string;
  card?: string;
  privateSubType?: 'friend' | 'group' | 'other';
  sourceGroupId?: number;
  text?: string;
  ts: number;
}

export interface QQConnectionEvent {
  readonly role: Role;
  readonly state: 'open' | 'closed' | 'error';
  readonly code?: number;
}

export interface QQActionResult {
  readonly groupId: string;
  readonly action: QQAction['action'];
  readonly echo: string;
  readonly outcome: 'confirmed' | 'rejected' | 'unknown';
  readonly messageId?: string;
  readonly retcode?: number;
}

interface Pending {
  socket: WebSocket;
  finish(response?: RecordData): void;
}

interface SeenMessage {
  expiresAt: number;
  recalled: boolean;
  isOwn: boolean;
  ownUntil?: number;
}

interface OneBotEvents {
  connection: [event: QQConnectionEvent];
  observed: [contact: QQObservedContact];
  file_upload: [upload: QQObservedFileUpload];
  inbound: [event: QQInbound];
  outbound: [event: QQActionResult];
}

const recentLimit = 16_384;
const recentTtlMs = 3_600_000;
const ownTtlMs = 120_000;
const maxPending = 256;
const maxFrameBytes = 16 * 1024 * 1024;
type OneBotReadAction = OneBotQueryAction | 'get_cookies';
type CustomFaceMutation = 'add_custom_face' | 'modify_custom_face' | 'delete_custom_face';
const supportedActions: ReadonlySet<QQAction['action']> = new Set([
  'send_custom_face',
  'send_group_msg',
  'send_private_msg',
  'send_group_forward_msg',
  'send_private_forward_msg',
  'upload_group_file',
  'upload_private_file',
  'set_msg_emoji_like',
  'send_poke',
  'group_poke',
  'delete_msg',
]);
const supportedQueries: ReadonlySet<OneBotQueryAction> = new Set([
  'get_group_info',
  'get_group_detail_info',
  'get_group_list',
  'get_group_member_list',
  'get_group_member_info',
  'get_stranger_info',
  '_get_group_notice',
  'get_group_honor_info',
  'get_group_msg_history',
  'get_friend_msg_history',
  'get_friend_list',
  'get_login_info',
  'fetch_custom_face_detail',
  'get_msg',
  'get_forward_msg',
  'get_image',
  'get_record',
  'get_file',
  'get_group_file_url',
  'get_group_file_system_info',
  'get_group_root_files',
  'get_group_files_by_folder',
]);

/**
 * Standalone OneBot v11 forward WebSocket client with target validation,
 * message deduplication, read-only metadata queries, and explicit action receipts.
 */
export class OneBotClient extends EventEmitter<OneBotEvents> {
  private readonly connections = new Map<Role, WebSocket>();
  private readonly reconnects = new Set<NodeJS.Timeout>();
  private readonly reconnectAttempts = new Map<Role, number>();
  private readonly pending = new Map<string, Pending>();
  private readonly recent = new Map<string, SeenMessage>();
  private stopped = false;

  constructor(private config: QQConfig) {
    super();
  }

  updateConfig(config: QQConfig): void {
    this.config = config;
  }

  start(): void {
    this.stopped = false;
    this.reconnectAttempts.clear();
    this.connect(this.config.eventUrl ? 'api' : 'universal', this.config.url);
    if (this.config.eventUrl) this.connect('event', this.config.eventUrl);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.reconnectAttempts.clear();
    for (const timer of this.reconnects) clearTimeout(timer);
    this.reconnects.clear();
    for (const pending of this.pending.values()) pending.finish();
    await Promise.all(
      [...this.connections.values()].map(
        socket =>
          new Promise<void>(resolve => {
            if (socket.readyState === WebSocket.CLOSED) return resolve();
            socket.once('close', () => resolve());
            socket.terminate();
          }),
      ),
    );
    this.connections.clear();
    this.recent.clear();
  }

  /**
   * Returns true if messageId was sent by this bot instance within the recent cache window.
   */
  isOwnMessage(groupId: string, messageId: string): boolean {
    const entry = this.seen(`${groupId}:${messageId}`);
    return Boolean(entry && !entry.recalled && entry.isOwn);
  }

  /**
   * Execute a read-only metadata query (e.g. get_group_info, get_group_member_list).
   * Returns undefined gracefully when offline, timed out, or rejected.
   */
  async query<T = unknown>(
    action: OneBotQueryAction,
    params: RecordData = {},
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    if (!supportedQueries.has(action)) {
      throw new Error(`Unsupported read-only OneBot query: ${action}`);
    }
    return this.requestData<T>(action, params, signal);
  }

  /** The QQ group file website needs its own domain's authenticated session. */
  async getGroupFileWebCookies(signal?: AbortSignal): Promise<string | undefined> {
    const data = asRecord(await this.requestData('get_cookies', { domain: 'qun.qq.com' }, signal));
    return typeof data?.cookies === 'string' ? data.cookies : undefined;
  }

  // Account operations have no chat target. Keep them out of the read-only query allowlist.
  async addCustomFace(bytes: Buffer, signal?: AbortSignal): Promise<string | undefined> {
    if (!bytes.length || bytes.length > 8 * 1024 * 1024) throw new Error('收藏文件大小无效');
    const data = asRecord(await this.requestData('add_custom_face', { file: 'base64://' + bytes.toString('base64') }, signal));
    return typeof data?.emoji_id === 'string' && data.emoji_id.trim() ? data.emoji_id : undefined;
  }

  async modifyCustomFace(emojiId: string, desc: string, signal?: AbortSignal): Promise<boolean> {
    return (await this.requestData('modify_custom_face', { emoji_id: emojiId, desc }, signal)) !== undefined;
  }

  async deleteCustomFace(emojiId: string, signal?: AbortSignal): Promise<boolean> {
    return (await this.requestData('delete_custom_face', { emoji_id: emojiId }, signal)) !== undefined;
  }

  private async requestData<T>(action: OneBotReadAction | CustomFaceMutation, params: RecordData, signal?: AbortSignal): Promise<T | undefined> {
    if (signal?.aborted) return undefined;
    const socket = this.connections.get('universal') ?? this.connections.get('api');
    if (this.stopped || socket?.readyState !== WebSocket.OPEN || this.pending.size >= maxPending) {
      return undefined;
    }

    const echo = randomUUID();
    const frame = JSON.stringify({ action, params, echo });
    const timeout = action.endsWith('_custom_face') || action === 'fetch_custom_face_detail'
      ? Math.max(this.config.actionTimeoutMs, 15_000)
      : action === 'get_group_root_files' || action === 'get_group_files_by_folder'
      ? Math.max(this.config.actionTimeoutMs, ONEBOT_GROUP_FILE_LIST_TIMEOUT_MS)
      : this.config.actionTimeoutMs;

    return await new Promise<T | undefined>(resolve => {
      const abort = () => finish();
      const finish: Pending['finish'] = response => {
        if (!this.pending.delete(echo)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        const retcode = numericId(response?.retcode);
        if (response?.status === 'ok' && retcode === 0 && response.data !== undefined) {
          resolve(response.data as T);
          return;
        }
        resolve(undefined);
      };
      const timer = setTimeout(() => finish(), timeout);
      this.pending.set(echo, { socket, finish });
      signal?.addEventListener('abort', abort, { once: true });
      try {
        socket.send(frame, error => {
          if (error) finish();
        });
      } catch {
        finish();
      }
    });
  }

  private connect(role: Role, url: string): void {
    const socket = new WebSocket(url, {
      handshakeTimeout: 5000,
      maxPayload: maxFrameBytes,
      headers: this.config.accessToken ? { Authorization: `Bearer ${this.config.accessToken}` } : undefined,
    });
    this.connections.set(role, socket);
    socket.on('open', () => {
      this.reconnectAttempts.set(role, 0);
      this.emitConnection({ role, state: 'open' });
    });
    socket.on('error', () => this.emitConnection({ role, state: 'error' }));
    socket.on('message', (raw, binary) => {
      if (!binary && !this.stopped) this.receive(role, socket, raw);
    });
    socket.once('close', code => {
      this.connections.delete(role);
      for (const action of this.pending.values()) {
        if (action.socket === socket) action.finish();
      }
      this.emitConnection({ role, state: 'closed', code });
      if (this.stopped) return;
      const attempt = this.reconnectAttempts.get(role) ?? 0;
      this.reconnectAttempts.set(role, Math.min(attempt + 1, 10));
      const baseDelay = Math.max(250, this.config.reconnectMs);
      const cappedDelay = Math.min(30_000, baseDelay * (2 ** Math.min(attempt, 6)));
      const jitter = Math.floor(Math.random() * Math.min(1000, Math.max(100, cappedDelay * 0.2)));
      const timer = setTimeout(() => {
        this.reconnects.delete(timer);
        if (this.stopped) return;
        const freshUrl = role === 'event' ? (this.config.eventUrl ?? this.config.url) : this.config.url;
        this.connect(role, freshUrl);
      }, cappedDelay + jitter);
      timer.unref?.();
      this.reconnects.add(timer);
    });
  }

  private emitConnection(event: QQConnectionEvent): void {
    process.stderr.write(`[susuro:qq] ${event.role} ${event.state}\n`);
    this.emit('connection', event);
  }

  private receive(role: Role, socket: WebSocket, raw: RawData): void {
    let frame: RecordData | undefined;
    try {
      const bytes = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as ArrayBuffer);
      frame = asRecord(JSON.parse(bytes.toString('utf8')));
    } catch {
      return;
    }
    if (!frame) return;
    if (frame.post_type === undefined && typeof frame.echo === 'string') {
      const request = this.pending.get(frame.echo);
      if (role !== 'event' && request?.socket === socket) request.finish(frame);
      return;
    }
    if (role === 'api') return;
    this.emitObserved(frame);
    this.emitFileUploadIfAny(frame);
    const message = normalizeOneBotEvent(frame, this.config);
    if (!message) return;
    if (message.messageId) {
      const key = `${message.groupId}:${message.messageId}`;
      const seen = this.seen(key);
      if (seen && (message.kind !== 'recall' || seen.recalled)) return;
      this.remember(key, message.kind === 'recall', seen?.isOwn ?? false, seen?.ownUntil);
    }
    this.emit('inbound', message);
  }

  private emitObserved(frame: RecordData): void {
    const postType = typeof frame.post_type === 'string' ? frame.post_type : '';
    if (postType !== 'message' && postType !== 'notice') return;
    const sender = asRecord(frame.sender);
    const rawGroupId = positiveId(frame.group_id);
    const rawUserId = positiveId(frame.user_id);
    const userId = rawUserId && rawUserId !== this.config.botId ? rawUserId : undefined;
    const isPrivate = frame.message_type === 'private' || (!rawGroupId && postType === 'message');
    if (!rawGroupId && !userId) return;

    const rawSubType = typeof frame.sub_type === 'string' ? frame.sub_type : '';
    const privateSubType: QQObservedContact['privateSubType'] = isPrivate
      ? rawSubType === 'friend' || rawSubType === 'group'
        ? rawSubType
        : 'other'
      : undefined;
    const sourceGroupId = isPrivate
      ? (positiveId(sender?.group_id) ?? rawGroupId ?? positiveId(frame.temp_source))
      : undefined;
    const nickname = typeof sender?.nickname === 'string' && sender.nickname.trim() ? sender.nickname.trim() : undefined;
    const card = typeof sender?.card === 'string' && sender.card.trim() ? sender.card.trim() : undefined;
    const groupName = typeof frame.group_name === 'string' && frame.group_name.trim() ? frame.group_name.trim() : undefined;
    const rawText = typeof frame.raw_message === 'string'
      ? frame.raw_message
      : typeof frame.message === 'string'
        ? frame.message
        : Array.isArray(frame.message)
          ? frame.message
              .map((seg) => {
                const rec = asRecord(seg);
                const data = asRecord(rec?.data);
                return rec?.type === 'text' && typeof data?.text === 'string' ? data.text : '';
              })
              .join('')
          : '';
    const text = rawText.replace(/\s+/gu, ' ').trim().slice(0, 120) || undefined;
    const t = numericId(frame.time);
    const ts = t !== undefined && t >= 0 && t <= Number.MAX_SAFE_INTEGER / 1000 ? t * 1000 : Date.now();

    this.emit('observed', {
      kind: isPrivate ? 'private' : 'group',
      groupId: isPrivate ? undefined : rawGroupId,
      groupName: isPrivate ? undefined : groupName,
      userId,
      nickname,
      card,
      privateSubType,
      sourceGroupId,
      text,
      ts,
    });
  }

  private emitFileUploadIfAny(frame: RecordData): void {
    if (frame.post_type !== 'notice' || frame.notice_type !== 'group_upload') return;
    if (positiveId(frame.self_id) !== this.config.botId) return;
    const rawGroupId = positiveId(frame.group_id);
    const rawUserId = positiveId(frame.user_id);
    if (!rawGroupId || !rawUserId || !this.config.groupIds.includes(rawGroupId)) return;
    const fileRec = asRecord(frame.file);
    if (!fileRec) return;
    const name = typeof fileRec.name === 'string' && fileRec.name.trim() ? fileRec.name.trim().slice(0, 256) : undefined;
    if (!name) return;
    const size = numericId(fileRec.size);
    const busid = numericId(fileRec.busid);
    const fileId = typeof fileRec.id === 'string' && fileRec.id.trim() ? fileRec.id.trim().slice(0, 256) : undefined;
    const url = typeof fileRec.url === 'string' && fileRec.url.trim() ? fileRec.url.trim().slice(0, 2048) : undefined;
    const t = numericId(frame.time);
    const ts = t !== undefined && t >= 0 && t <= Number.MAX_SAFE_INTEGER / 1000 ? t * 1000 : Date.now();
    this.emit('file_upload', {
      groupId: String(rawGroupId),
      userId: rawUserId,
      name,
      ...(fileId ? { fileId } : {}),
      ...(busid !== undefined && busid >= 0 ? { busid } : {}),
      ...(size !== undefined && size >= 0 ? { size } : {}),
      ...(url ? { url } : {}),
      ts,
    });
  }

  private seen(key: string): SeenMessage | undefined {
    const entry = this.recent.get(key);
    if (entry && entry.expiresAt > Date.now()) return entry;
    this.recent.delete(key);
    return undefined;
  }

  private remember(key: string, recalled: boolean, isOwn: boolean, ownUntil?: number): void {
    this.recent.delete(key);
    this.recent.set(key, { expiresAt: Date.now() + recentTtlMs, recalled, isOwn, ownUntil });
    if (this.recent.size > recentLimit) {
      const oldest = this.recent.keys().next().value;
      if (oldest !== undefined) this.recent.delete(oldest);
    }
  }

  private validateTarget(groupId: string, action: QQAction): void {
    const group = positiveId(groupId);
    const peer = /^private:([1-9]\d*)$/u.exec(groupId)?.[1];
    const params = action.params;
    if (action.action === 'send_custom_face') {
      const face = action.params;
      if (typeof face.emoji_id !== 'string' || !face.emoji_id.trim() || Object.keys(face).length !== 2
          || (peer ? !('user_id' in face) || face.user_id !== Number(peer)
            : !('group_id' in face) || face.group_id !== group)) {
        throw new Error('OneBot sticker requires exactly one matching target and one emoji ID');
      }
    }
    if (peer) {
      const user = positiveId(peer);
      if (!this.config.privateEnabled || !user || 'group_id' in params || ('user_id' in params && params.user_id !== user)) {
        throw new Error('OneBot private conversation is unavailable');
      }
    } else if (
      !group ||
      String(group) !== groupId ||
      !this.config.groupIds.includes(group) ||
      this.config.readOnlyGroupIds.includes(group) ||
      ('group_id' in params && params.group_id !== group) ||
      ('user_id' in params && !('group_id' in params))
    ) {
      throw new Error('OneBot group is unavailable for this action');
    }
    if (action.action === 'delete_msg' || action.action === 'set_msg_emoji_like') {
      const target = this.seen(`${groupId}:${action.params.message_id}`);
      if (!target || target.recalled || (action.action === 'delete_msg' && (target.ownUntil ?? 0) <= Date.now())) {
        throw new Error('OneBot action requires a current message in the same conversation');
      }
    } else if ('message' in params) {
      for (const segment of params.message) {
        if (segment.type === 'reply') this.validateReference(groupId, segment.data.id);
      }
    } else if ('messages' in params) {
      for (const node of params.messages) {
        if ('id' in node.data) {
          this.validateReference(groupId, node.data.id);
        } else if ('content' in node.data && Array.isArray(node.data.content)) {
          for (const segment of node.data.content) {
            if (segment.type === 'reply') this.validateReference(groupId, segment.data.id);
          }
        }
      }
    }
  }

  private validateReference(groupId: string, id: string | undefined): void {
    const value = numericId(id);
    const target = value !== undefined ? this.seen(`${groupId}:${value}`) : undefined;
    if (!target || target.recalled) throw new Error('OneBot reference is unavailable in this conversation');
  }

  async send(groupId: string, requested: QQAction, signal?: AbortSignal): Promise<QQActionResult> {
    signal?.throwIfAborted();
    if (!supportedActions.has(requested.action)) throw new Error('Unsupported OneBot action');
    this.validateTarget(groupId, requested);
    const socket = this.connections.get('universal') ?? this.connections.get('api');
    if (this.stopped || socket?.readyState !== WebSocket.OPEN || this.pending.size >= maxPending) {
      throw new Error('OneBot action socket is unavailable');
    }
    const action =
      requested.action === 'send_poke' || requested.action === 'group_poke'
        ? this.config.pokeAction
        : requested.action;
    const params =
      requested.action === 'set_msg_emoji_like'
        ? { ...requested.params, set: requested.params.set ?? true }
        : requested.params;
    const echo = randomUUID();
    const frame = JSON.stringify({ action, params, echo });
    const isMessage = action === 'send_group_msg' || action === 'send_private_msg' || action === 'send_custom_face';

    return await new Promise<QQActionResult>(resolve => {
      const abort = () => finish();
      const finish: Pending['finish'] = response => {
        if (!this.pending.delete(echo)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        const id = numericId(asRecord(response?.data)?.message_id);
        const messageId = id !== undefined ? String(id) : undefined;
        const retcode = numericId(response?.retcode);
        const confirmed = response?.status === 'ok' && retcode === 0 && (!isMessage || messageId !== undefined);
        const rejected = response?.status === 'failed' || (retcode !== undefined && retcode !== 0);
        const result: QQActionResult = {
          groupId,
          action,
          echo,
          outcome: confirmed ? 'confirmed' : rejected ? 'rejected' : 'unknown',
          messageId: confirmed ? messageId : undefined,
          retcode,
        };
        if (confirmed && isMessage && messageId) {
          const key = `${groupId}:${messageId}`;
          if (!this.seen(key)?.recalled) this.remember(key, false, true, Date.now() + ownTtlMs);
        } else if (confirmed && requested.action === 'delete_msg') {
          this.remember(`${groupId}:${requested.params.message_id}`, true, false);
        }
        resolve(result);
        this.emit('outbound', result);
      };
      const timer = setTimeout(() => finish(), this.config.actionTimeoutMs);
      this.pending.set(echo, { socket, finish });
      signal?.addEventListener('abort', abort, { once: true });
      try {
        socket.send(frame, error => {
          if (error) finish();
        });
      } catch {
        finish();
      }
    });
  }
}
