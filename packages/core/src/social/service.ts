import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ConfigService } from '../infra/config/service.js';
import { managedScope } from '../infra/config/scope.js';
import type { QQSocialLink } from '../onebot/protocol.js';
import { MAX_SOCIAL_LINKS, socialLink, socialPlatform } from '../onebot/social-links.js';
import { readPublicPage, type SocialPage } from './reader.js';

export interface SocialEntry extends Omit<QQSocialLink, 'source'> {
  source: string;
  linkRef: string;
  messageId?: string;
  status: 'identified' | 'pending' | SocialPage['status'];
  createdAt: number;
  elapsedMs?: number;
  resolvedUrl?: string;
  cached?: boolean;
  author?: string;
  content?: string;
  duration?: number;
  parts?: string[];
  reason?: string;
}

export interface SocialSource {
  senderId: number;
  senderName: string;
  timestamp: number;
}

export interface SocialEvidence extends SocialSource {
  scope: string;
  messageId: string;
  link: SocialEntry;
}

interface Task {
  key: string;
  scope: string;
  url: string;
  controller: AbortController;
  refs: Set<string>;
  resolve: () => void;
  done: Promise<void>;
}

export class SocialService {
  private readonly db: DatabaseSync;
  private readonly tasks = new Map<string, Task>();
  private readonly queue: Task[] = [];
  private running = 0;
  private stopped = false;
  private readonly cleanup: NodeJS.Timeout;
  private onEvidence?: (event: SocialEvidence) => void;

  constructor(directory: string, private readonly config: Pick<ConfigService, 'get' | 'getEffectiveGroupConfig'>,
    private readonly readPage = readPublicPage,
    private readonly filter: (scope: string, text: string) => string | undefined = (_, text) => text) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path.join(directory, 'links.sqlite'));
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=2000;
      CREATE TABLE IF NOT EXISTS links (
        ref TEXT PRIMARY KEY, scope TEXT NOT NULL, msg TEXT NOT NULL, url TEXT NOT NULL,
        source TEXT NOT NULL, created INTEGER NOT NULL, metadata TEXT NOT NULL,
        result TEXT, updated INTEGER, cached INTEGER, elapsed INTEGER, queued INTEGER DEFAULT 0,
        UNIQUE(scope,msg,url)
      );
      CREATE INDEX IF NOT EXISTS recent_links ON links(scope,created DESC);
      CREATE INDEX IF NOT EXISTS cached_links ON links(scope,url,updated DESC);
    `);
    this.prune();
    this.cleanup = setInterval(() => this.prune(), 3600_000);
    this.cleanup.unref();
    const pending = this.db.prepare('SELECT scope,ref FROM links WHERE queued=1 LIMIT 100').all();
    this.db.exec('UPDATE links SET queued=0 WHERE queued=1');
    for (const row of pending) {
      const entry = this.entry(String(row.scope), String(row.ref));
      if (entry && this.settings.platforms[entry.platform] === 'prefetch') this.prefetch(String(row.scope), entry);
    }
  }

  get settings() { return this.config.get().socialMedia; }

  enabled(scope: string) {
    if (this.stopped || !managedScope(scope, this.config.get().qq)) return false;
    const fw = this.config.getEffectiveGroupConfig(scope).firewall;
    return fw.enabled && fw.inboundEnabled && fw.socialMediaEnabled;
  }

  // Only accepted messages carry a source. Imports and pasted URLs cannot opt into ingestion.
  subscribeEvidence(listener: (event: SocialEvidence) => void) {
    this.onEvidence = listener;
    // A resumed prefetch may have finished before the memory store was opened.
    const rows = this.db.prepare(`SELECT * FROM links WHERE result IS NOT NULL
      AND json_extract(metadata,'$.memory') IS NOT NULL AND created>=? ORDER BY created`).all(this.cutoff);
    for (const row of rows) this.publish(row);
    return () => { if (this.onEvidence === listener) this.onEvidence = undefined; };
  }

  private publish(row: Record<string, unknown>) {
    const { memory } = JSON.parse(String(row.metadata)) as { memory?: SocialSource };
    if (!memory || !row.msg) return;
    const scope = String(row.scope);
    const link = this.unpack(row);
    if (!link || link.status !== 'ready') return;
    if (this.config.getEffectiveGroupConfig(scope).firewall.memoryIngestEnabled) {
      if (!this.onEvidence) return;
      try {
        this.onEvidence({ ...memory, scope, messageId: String(row.msg), link });
      } catch {
        process.stderr.write('[susuro:social] unable to archive link evidence\n');
        return;
      }
    }
    // A re-read must not add a second copy or re-ingest after memory was disabled.
    this.db.prepare("UPDATE links SET metadata=json_remove(metadata,'$.memory') WHERE ref=?").run(link.linkRef);
  }

  private get cutoff() { return Date.now() - this.settings.cache_hours * 3600_000; }
  private prune() {
    this.db.prepare('DELETE FROM links WHERE queued=0 AND created < ?').run(this.cutoff);
  }
  private unpack(row: Record<string, unknown>): SocialEntry | undefined {
    const { memory: _source, ...link } = JSON.parse(String(row.metadata)) as QQSocialLink & { memory?: SocialSource };
    const mode = this.settings.platforms[link.platform];
    if (mode === 'off' || !this.enabled(String(row.scope))) return;
    let result: SocialPage | undefined = mode !== 'identify' && row.result && Number(row.updated) >= this.cutoff
      ? JSON.parse(String(row.result)) : undefined;
    if (result?.status === 'ready' && row.msg) {
      const scope = String(row.scope);
      const safe = (value?: string) => value ? this.filter(scope, value) : undefined;
      const content = safe(result.content);
      const title = safe(result.title);
      const description = safe(result.description);
      if (result.content && !content || result.title && !title || result.description && !description
        || result.url && safe(result.url) !== result.url) {
        result = { url: '', status: 'restricted', reason: '解析结果未通过入站内容检查' };
      } else {
        result = { ...result, title, description, content, author: safe(result.author),
          parts: result.parts?.flatMap(part => safe(part) ?? []) };
      }
    }
    return {
      ...link, source: String(row.source), linkRef: String(row.ref), createdAt: Number(row.created),
      ...(row.msg ? { messageId: String(row.msg) } : {}),
      status: row.queued && mode !== 'identify' ? 'pending' : result?.status ?? 'identified',
      ...(result && {
        resolvedUrl: result.url || undefined, title: result.title || link.title,
        description: result.description || link.description, content: result.content?.slice(0, this.settings.max_chars),
        author: result.author, duration: result.duration, parts: result.parts, reason: result.reason,
        elapsedMs: Number(row.elapsed), cached: !!row.cached,
      }),
    };
  }
  entry(scope: string, ref: string) {
    if (!this.enabled(scope)) return;
    const row = this.db.prepare('SELECT * FROM links WHERE scope=? AND ref=? AND created>=?').get(scope, ref, this.cutoff);
    return row && this.unpack(row);
  }
  list(scope: string, messageId?: string, limit = 50, agent = false): SocialEntry[] {
    if (!this.enabled(scope)) return [];
    const condition = messageId ? 'AND msg=?' : agent ? "AND msg<>''" : '';
    const rows = this.db.prepare(`SELECT * FROM links WHERE scope=? AND created>=? ${condition} ORDER BY created DESC, rowid DESC LIMIT ?`)
      .all(scope, this.cutoff, ...(messageId ? [messageId] : []), limit);
    return rows.flatMap(row => this.unpack(row) ?? []);
  }
  register(scope: string, messageId: string, links: readonly QQSocialLink[], prefetch = false, memory?: SocialSource) {
    if (!this.enabled(scope) || !links.length) return [];
    const result: SocialEntry[] = [];
    for (const raw of links.slice(0, MAX_SOCIAL_LINKS)) {
      const link = socialLink(raw.url, raw.source);
      if (!link || this.settings.platforms[link.platform] === 'off') continue;
      const metadata = { ...link, title: raw.title, description: raw.description,
        ...(messageId && memory && this.config.getEffectiveGroupConfig(scope).firewall.memoryIngestEnabled ? { memory } : {}) };
      const now = Date.now();
      const row = this.db.prepare(`INSERT INTO links (ref,scope,msg,url,source,created,metadata) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(scope,msg,url) DO UPDATE SET created=excluded.created RETURNING *`).get(
          'l' + randomBytes(9).toString('hex'), scope, messageId, link.url,
          messageId ? link.source : 'test', now, JSON.stringify(metadata));
      const entry = row && this.unpack(row);
      if (!entry) continue;
      result.push(entry);
      if (prefetch && this.settings.platforms[link.platform] === 'prefetch' && entry.status === 'identified') {
        this.prefetch(scope, entry);
      }
    }
    this.db.prepare('DELETE FROM links WHERE rowid IN (SELECT rowid FROM links WHERE scope=? AND queued=0 ORDER BY created DESC LIMIT -1 OFFSET 500)').run(scope);
    return result;
  }
  private prefetch(scope: string, entry: SocialEntry) {
    void this.read(scope, entry.linkRef).catch(() => {});
  }
  async probe(scope: string, value: string) {
    const link = socialLink(value, 'text');
    if (!link || !link.url.startsWith('https://')) throw new Error('请使用公开的 HTTPS 网址');
    const [entry] = this.register(scope, '', [link]);
    if (!entry) throw new Error('请先启用当前会话和对应平台');
    if (this.settings.platforms[entry.platform] === 'identify') return entry;
    return this.read(scope, entry.linkRef, true);
  }

  async read(scope: string, ref: string, refresh = false): Promise<SocialEntry> {
    const entry = this.entry(scope, ref);
    if (!entry) throw new Error('链接已过期、已撤回或当前会话未启用此平台');
    if (this.settings.platforms[entry.platform] === 'identify') throw new Error('当前平台仅识别链接，未启用网页读取');
    if (!refresh && entry.status === 'ready') return { ...entry, cached: true };
    const key = JSON.stringify([scope, entry.url, !!entry.messageId]);
    let task = this.tasks.get(key);
    if (!task && !refresh) {
      const cached = this.db.prepare(`SELECT result,updated FROM links WHERE scope=? AND url=? AND (msg<>'')=? AND updated>=?
        AND json_extract(result,'$.status')='ready' ORDER BY updated DESC LIMIT 1`).get(scope, entry.url, entry.messageId ? 1 : 0, this.cutoff);
      if (cached) {
        const row = this.db.prepare('UPDATE links SET result=?,updated=?,cached=1,elapsed=0 WHERE ref=? RETURNING *')
          .get(String(cached.result), Number(cached.updated), ref)!;
        this.publish(row);
        return this.unpack(row)!;
      }
    }
    if (!task) {
      if (this.tasks.size >= 100) throw new Error('读取队列已满，请稍后重试');
      let resolve!: () => void;
      const promise = new Promise<void>(done => { resolve = done; });
      task = { key, scope, url: entry.url, refs: new Set(), controller: new AbortController(), done: promise, resolve };
      this.tasks.set(key, task);
      this.queue.push(task);
    }
    task.refs.add(ref);
    this.db.prepare('UPDATE links SET queued=1 WHERE ref=?').run(ref);
    this.pump();
    await task.done;
    const updated = this.entry(scope, ref);
    if (!updated) throw new Error('链接已撤回或读取已取消');
    return updated;
  }

  private pump() {
    while (!this.stopped && this.running < this.settings.concurrency && this.queue.length) {
      const next = this.queue.shift()!;
      if (next.controller.signal.aborted) continue;
      this.running++;
      void this.execute(next).catch(() => {
        process.stderr.write('[susuro:social] failed to persist link result\n');
      }).finally(() => {
        this.running--;
        const key = next.key;
        if (this.tasks.get(key) === next) this.tasks.delete(key);
        next.resolve();
        this.pump();
      });
    }
  }
  private async execute(task: Task) {
    const { scope, url, controller } = task;
    const start = Date.now();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(this.settings.timeout_ms)]);
    const platform = socialPlatform(new URL(url));
    const allowed = (u: URL) => this.enabled(scope) && socialPlatform(u) === platform
      && ['manual', 'prefetch'].includes(this.settings.platforms[platform]);
    let page: SocialPage;
    try {
      page = await this.readPage(url, { signal, maxChars: this.settings.max_chars, allowed });
    } catch {
      page = { url, status: 'failed', reason: signal.aborted ? '读取超时' : '网页读取失败' };
    }
    if (this.stopped || controller.signal.aborted) return;
    if (!allowed(new URL(url))) page = { url, status: 'restricted', reason: '平台读取已关闭' };
    const update = this.db.prepare('UPDATE links SET result=?,updated=?,elapsed=?,cached=0,queued=0 WHERE scope=? AND ref=? RETURNING *');
    for (const ref of task.refs) {
      const row = update.get(JSON.stringify(page), Date.now(), Date.now() - start, scope, ref);
      if (row) this.publish(row);
    }
  }

  async waitForCurrent(scope: string, ids: (string | undefined)[], timeoutMs: number) {
    if (!this.enabled(scope) || !this.tasks.size) return;
    const refs = new Set(ids.flatMap(id => id ? this.list(scope, id).map(item => item.linkRef) : []));
    const pending = [...this.tasks.values()].filter(task => task.scope === scope && [...task.refs].some(ref => refs.has(ref)));
    if (!pending.length) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([Promise.all(pending.map(task => task.done)), new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs);
      })]);
    } finally { clearTimeout(timer); }
  }

  forget(scope: string, messageId?: string) {
    if (this.stopped) return;
    const rows = messageId === undefined
      ? this.db.prepare('DELETE FROM links WHERE scope=? RETURNING ref').all(scope)
      : this.db.prepare('DELETE FROM links WHERE scope=? AND msg=? RETURNING ref').all(scope, messageId);
    for (const [key, task] of this.tasks) {
      if (task.scope !== scope) continue;
      for (const row of rows) task.refs.delete(String(row.ref));
      if (!task.refs.size) {
        task.controller.abort();
        this.tasks.delete(key);
        task.resolve();
      }
    }
  }
  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.cleanup);
    for (const task of this.tasks.values()) { task.controller.abort(); task.resolve(); }
    this.db.close();
  }
}
