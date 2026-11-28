import { randomUUID } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import { WebSocket, type RawData } from 'ws';
import { asRecord, normalizeOneBotEvent, numericId, positiveId } from './onebot-v11.protocol.js';
import type { QQAction, QQInbound, RecordData } from './onebot-v11.protocol.js';
import type { QQConfig } from './qq-config.plugin.js';

export type { QQAction, QQInbound, QQSendSegment } from './onebot-v11.protocol.js';

export const name = 'civilis-onebot-v11';
export const inject = ['qqConfig'];

type Role = 'universal' | 'api' | 'event';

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

export interface QQService {
  send(groupId: string, action: QQAction, signal?: AbortSignal): Promise<QQActionResult>;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    qq: QQService;
  }

  interface Events {
    'qq/connection'(event: QQConnectionEvent): void;
    'qq/inbound/normalized'(event: QQInbound): void;
    'qq/outbound/result'(event: QQActionResult): void;
  }
}

interface Pending {
  socket: WebSocket;
  finish(response?: RecordData): void;
}

interface SeenMessage {
  expiresAt: number;
  recalled: boolean;
  ownUntil?: number;
}

const recentLimit = 16_384;
const recentTtlMs = 3_600_000;
const ownTtlMs = 120_000;
const maxPending = 256;
const maxFrameBytes = 256 * 1024;
const supportedActions: ReadonlySet<QQAction['action']> = new Set([
  'send_group_msg', 'send_private_msg', 'send_group_forward_msg', 'send_private_forward_msg',
  'upload_group_file', 'upload_private_file', 'set_msg_emoji_like', 'send_poke', 'group_poke', 'delete_msg',
]);

class OneBotClient implements QQService {
  private readonly connections = new Map<Role, WebSocket>();
  private readonly reconnects = new Set<NodeJS.Timeout>();
  private readonly pending = new Map<string, Pending>();
  private readonly recent = new Map<string, SeenMessage>();
  private stopped = false;

  constructor(private readonly ctx: Context, private readonly config: QQConfig) {}

  start(): void {
    this.connect(this.config.eventUrl ? 'api' : 'universal', this.config.url);
    if (this.config.eventUrl) this.connect('event', this.config.eventUrl);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.reconnects) clearTimeout(timer);
    this.reconnects.clear();
    for (const pending of this.pending.values()) pending.finish();
    await Promise.all([...this.connections.values()].map(socket => new Promise<void>(resolve => {
      if (socket.readyState === WebSocket.CLOSED) return resolve();
      socket.once('close', resolve);
      socket.terminate();
    })));
    this.connections.clear();
    this.recent.clear();
  }

  private connect(role: Role, url: string): void {
    const socket = new WebSocket(url, {
      handshakeTimeout: 5000,
      maxPayload: maxFrameBytes,
      headers: this.config.accessToken ? { Authorization: `Bearer ${this.config.accessToken}` } : undefined,
    });
    this.connections.set(role, socket);
    socket.on('open', () => this.connection({ role, state: 'open' }));
    socket.on('error', () => this.connection({ role, state: 'error' }));
    socket.on('message', (raw, binary) => {
      if (!binary && !this.stopped) this.receive(role, socket, raw);
    });
    socket.once('close', code => {
      this.connections.delete(role);
      for (const action of this.pending.values()) {
        if (action.socket === socket) action.finish();
      }
      this.connection({ role, state: 'closed', code });
      if (this.stopped) return;
      const timer = setTimeout(() => {
        this.reconnects.delete(timer);
        if (!this.stopped) this.connect(role, url);
      }, this.config.reconnectMs);
      this.reconnects.add(timer);
    });
  }

  private connection(event: QQConnectionEvent): void {
    // SDK stdout is reserved for the upstream protocol.
    process.stderr.write(`[civilis:qq] ${event.role} ${event.state}\n`);
    this.ctx.emit('qq/connection', event);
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
    const message = normalizeOneBotEvent(frame, this.config);
    if (!message) return;
    if (message.messageId) {
      const key = `${message.groupId}:${message.messageId}`;
      const seen = this.seen(key);
      if (seen && (message.kind !== 'recall' || seen.recalled)) return;
      this.remember(key, message.kind === 'recall');
    }
    this.ctx.emit('qq/inbound/normalized', message);
  }

  private seen(key: string): SeenMessage | undefined {
    const entry = this.recent.get(key);
    if (entry && entry.expiresAt > Date.now()) return entry;
    this.recent.delete(key);
  }

  private remember(key: string, recalled: boolean, ownUntil?: number): void {
    this.recent.delete(key);
    this.recent.set(key, { expiresAt: Date.now() + recentTtlMs, recalled, ownUntil });
    if (this.recent.size > recentLimit) this.recent.delete(this.recent.keys().next().value!);
  }

  private validateTarget(groupId: string, action: QQAction): void {
    const group = positiveId(groupId);
    const peer = /^private:([1-9]\d*)$/u.exec(groupId)?.[1];
    const params = action.params;
    if (peer) {
      const user = positiveId(peer);
      if (!this.config.privateEnabled || !user || !('user_id' in params) || 'group_id' in params || params.user_id !== user) {
        throw new Error('OneBot private conversation is unavailable');
      }
    } else if (!group || String(group) !== groupId || !this.config.groupIds.includes(group)
      || this.config.readOnlyGroupIds.includes(group) || ('group_id' in params && params.group_id !== group)
      || ('user_id' in params && !('group_id' in params))) {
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
      for (const node of params.messages) this.validateReference(groupId, node.data.id);
    }
  }

  private validateReference(groupId: string, id: string | undefined): void {
    const value = numericId(id);
    const target = value && this.seen(`${groupId}:${value}`);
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
    const action = requested.action === 'send_poke' || requested.action === 'group_poke'
      ? this.config.pokeAction : requested.action;
    const params = action === 'set_msg_emoji_like' ? { ...requested.params, set: true } : requested.params;
    const echo = randomUUID();
    const frame = JSON.stringify({ action, params, echo });
    const isMessage = action === 'send_group_msg' || action === 'send_private_msg';
    return await new Promise<QQActionResult>(resolve => {
      const abort = () => finish();
      const finish: Pending['finish'] = response => {
        if (!this.pending.delete(echo)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        const id = numericId(asRecord(response?.data)?.message_id);
        const messageId = id ? String(id) : undefined;
        const retcode = numericId(response?.retcode);
        const confirmed = response?.status === 'ok' && retcode === 0 && (!isMessage || messageId !== undefined);
        const rejected = response?.status === 'failed' || (retcode !== undefined && retcode !== 0);
        const result: QQActionResult = { groupId, action, echo,
          outcome: confirmed ? 'confirmed' : rejected ? 'rejected' : 'unknown',
          messageId: confirmed ? messageId : undefined, retcode,
        };
        if (confirmed && isMessage && messageId) {
          const key = `${groupId}:${messageId}`;
          if (!this.seen(key)?.recalled) this.remember(key, false, Date.now() + ownTtlMs);
        } else if (confirmed && requested.action === 'delete_msg') {
          this.remember(`${groupId}:${requested.params.message_id}`, true);
        }
        resolve(result);
        this.ctx.emit('qq/outbound/result', result);
      };
      const timer = setTimeout(finish, this.config.actionTimeoutMs);
      this.pending.set(echo, { socket, finish });
      signal?.addEventListener('abort', abort, { once: true });
      try {
        socket.send(frame, error => { if (error) finish(); });
      } catch {
        finish();
      }
    });
  }
}

export function apply(ctx: Context): void {
  const client = new OneBotClient(ctx, ctx.qqConfig);
  ctx.provide('qq', { send: (scope, action, signal) => client.send(scope, action, signal) });
  ctx.effect(() => {
    client.start();
    return () => client.stop();
  }, 'onebot-v11');
}
