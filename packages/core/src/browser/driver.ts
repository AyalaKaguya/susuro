import { createHash, randomUUID } from 'node:crypto';
import { constants, accessSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext } from 'playwright-core';
import { fetchPublicResource, validateTarget } from '../infra/web/transport.js';

const PAGE_CHARS = 8000;
const MAX_CHARS = 250_000;
const MAX_LINKS = 40;
const MAX_REQUESTS = 32;
const MAX_BYTES = 8 * 1024 * 1024;
const IDLE_MS = 90_000;

export interface BrowserInput {
  readonly action: 'open' | 'read' | 'follow' | 'back';
  readonly url?: string;
  readonly index?: number;
  readonly offset?: number;
}

type Origins = Awaited<ReturnType<BrowserContext['storageState']>>['origins'];
interface BrowserState {
  history: string[];
  origins: Origins;
  title: string;
  text: string;
  links: { index: number; text: string; url: string }[];
}

function executable() {
  const candidates = process.env.SUSURO_BROWSER_EXECUTABLE ? [process.env.SUSURO_BROWSER_EXECUTABLE]
    : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', chromium.executablePath()];
  return candidates.find(file => {
    try { accessSync(file, constants.X_OK); return true; } catch { return false; }
  });
}

export function browserAvailable(): boolean {
  return !!executable();
}

function target(raw: string, base?: URL): URL {
  const url = URL.parse(raw, base);
  if (!url || !raw.trim()) throw new Error('请提供有效的公网 HTTPS 网址');
  validateTarget(url);
  for (const key of url.searchParams.keys()) {
    if (/token|password|secret|session|cookie|auth|api[_-]?key|signature/iu.test(key)) {
      throw new Error('请使用不含敏感参数的公开链接');
    }
  }
  url.hash = '';
  return url;
}

// Run a single sandboxed browser. Keep only per-scope history, the current snapshot and
// bounded local storage on disk. No page, script or site network activity survives the call.
export class ScopedBrowser {
  private instance?: Promise<Browser>;
  private readonly locks = new Map<string, Promise<void>>();
  private readonly shutdown = new AbortController();
  private idle?: NodeJS.Timeout;
  private active = 0;

  constructor(private readonly directory: string, private readonly fetchResource = fetchPublicResource) {}

  private launch(): Promise<Browser> {
    if (this.instance) return this.instance;
    const executablePath = executable();
    if (!executablePath) throw new Error('未安装可用的 Chromium 浏览器');
    // Deny direct browser traffic, even when a request evades Playwright interception.
    const launching = chromium.launch({
      executablePath, headless: true, chromiumSandbox: true, timeout: 10_000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG },
      args: ['--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=<-loopback>',
        '--host-resolver-rules=MAP * ~NOTFOUND', '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
    }).then(browser => {
      browser.once('disconnected', () => { if (this.instance === launching) this.instance = undefined; });
      return browser;
    }).catch(() => {
      this.instance = undefined;
      throw new Error('无法启动 Chromium 沙箱，请检查浏览器安装和系统权限');
    });
    this.instance = launching;
    return launching;
  }

  private async closeIdle(): Promise<void> {
    const browser = this.instance;
    this.instance = undefined;
    await browser?.then(handle => handle.close()).catch(() => {});
  }

  private async serialize<T>(scope: string, task: (file: string) => Promise<T>): Promise<T> {
    this.shutdown.signal.throwIfAborted();
    if (!scope.trim() || scope.length > 256) throw new Error('浏览器会话无效');
    const key = createHash('sha256').update(scope).digest('hex');
    const prior = this.locks.get(key) ?? Promise.resolve();
    const work = prior.then(() => task(path.join(this.directory, key + '.json')));
    const settled = work.then(() => {}, () => {});
    this.locks.set(key, settled);
    try { return await work; } finally { if (this.locks.get(key) === settled) this.locks.delete(key); }
  }

  private async render(url: URL, origins: Origins, cancel: AbortSignal) {
    const job = new AbortController();
    const signal = AbortSignal.any([cancel, job.signal, AbortSignal.timeout(20_000)]);
    let requests = 0;
    let remaining = MAX_BYTES;
    const get = async (page: URL, headers?: Record<string, string>) => {
      signal.throwIfAborted();
      if (++requests > MAX_REQUESTS || remaining <= 0) throw new Error('网页资源超过读取上限');
      // Reserve before awaiting network IO so parallel subrequests share one byte budget.
      const maxBytes = Math.min(2 * 1024 * 1024, remaining);
      remaining -= maxBytes;
      const resource = await this.fetchResource(page, { signal, maxBytes, headers });
      remaining += maxBytes - resource.body.byteLength;
      return resource;
    };
    let main: Awaited<ReturnType<typeof get>> | undefined;
    // Never send a 3xx response to Chromium. Validate each destination here instead.
    for (let hop = 0; hop < 5; hop++) {
      const page = await get(url, { accept: 'text/html,application/xhtml+xml,text/plain;q=0.9' });
      if ([301, 302, 303, 307, 308].includes(page.status) && page.headers.location) {
        url = target(page.headers.location, url);
        continue;
      }
      main = page;
      break;
    }
    if (!main || main.status !== 200 || !/^(?:text\/(?:html|plain)|application\/xhtml\+xml)(?:;|$)/iu.test(main.headers['content-type'] ?? '')) {
      throw new Error('网页不可访问或不支持该内容格式');
    }
    const browser = await this.launch();
    signal.throwIfAborted();
    const context = await browser.newContext({
      acceptDownloads: false, serviceWorkers: 'block', permissions: [], viewport: { width: 1280, height: 900 },
      storageState: { cookies: [], origins: origins.filter(entry => entry.origin === url.origin) },
    });
    const abort = () => { void context.close().catch(() => {}); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      signal.throwIfAborted();
      const page = await context.newPage();
      context.on('page', popup => { void popup.close().catch(() => {}); });
      await context.routeWebSocket('**/*', socket => socket.close());
      let mainResponse: typeof main | undefined = main;
      await context.route('**/*', async route => {
        try {
          const request = route.request();
          const resource = target(request.url());
          if (signal.aborted || request.method() !== 'GET' || resource.origin !== url.origin
            || request.frame() !== page.mainFrame()) throw new Error();
          let result;
          if (request.isNavigationRequest()) {
            if (!mainResponse || resource.href !== url.href) throw new Error();
            result = mainResponse;
            mainResponse = undefined;
          } else {
            if (!['script', 'stylesheet', 'xhr', 'fetch'].includes(request.resourceType())) throw new Error();
            result = await get(resource, request.headers());
          }
          if (result.status !== 200 || signal.aborted) throw new Error();
          const headers: Record<string, string> = {};
          for (const key of ['content-type', 'content-security-policy', 'x-content-type-options']) {
            const value = result.headers[key];
            if (typeof value === 'string') headers[key] = value;
          }
          await route.fulfill({ status: 200, headers, body: result.body });
        } catch { await route.abort('blockedbyclient').catch(() => {}); }
      });
      await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 15_000 });
      await page.waitForLoadState('networkidle', { timeout: 1500 }).catch(() => {});
      signal.throwIfAborted();
      if (new URL(page.url()).origin !== url.origin) throw new Error('页面已变更');
      const snapshot = await page.evaluate(({ maxChars, maxLinks }) => ({
        title: document.title.slice(0, 256),
        text: (document.body?.innerText ?? '').trim().slice(0, maxChars),
        links: Array.from(document.links).slice(0, maxLinks * 3).map(link => ({
          url: link.href.slice(0, 2049), text: (link.textContent ?? '').trim().slice(0, 120),
        })),
      }), { maxChars: MAX_CHARS, maxLinks: MAX_LINKS });
      const links: BrowserState['links'] = [];
      let linkChars = 0;
      for (const link of snapshot.links) {
        if (link.url.length > 2048 || !link.text) continue;
        try {
          const href = target(link.url).href;
          if (href !== url.href && !links.some(item => item.url === href)) {
            linkChars += href.length + link.text.length;
            if (linkChars > PAGE_CHARS) break;
            links.push({ index: links.length, url: href, text: link.text });
          }
        } catch { /* Hide non-public and credential-bearing links. */ }
        if (links.length >= MAX_LINKS) break;
      }
      const saved = (await context.storageState()).origins.find(item => item.origin === url.origin);
      const next = origins.filter(item => item.origin !== url.origin).slice(-7);
      if (saved && JSON.stringify(saved).length <= 64_000) next.push(saved);
      signal.throwIfAborted();
      return { url: url.href, title: snapshot.title, text: snapshot.text, links, origins: next };
    } finally {
      signal.removeEventListener('abort', abort);
      job.abort();
      await context.close().catch(() => {});
    }
  }

  async run(scope: string, input: BrowserInput, signal: AbortSignal) {
    const cancel = AbortSignal.any([signal, this.shutdown.signal]);
    const offset = input.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_CHARS) throw new Error('offset 必须是 0～250000 的整数');
    if (input.action === 'follow' && (input.index === undefined || !Number.isSafeInteger(input.index)
      || input.index < 0 || input.index >= MAX_LINKS)) throw new Error('index 必须是 0～39 的整数');
    return this.serialize(scope, async file => {
      cancel.throwIfAborted();
      let state: BrowserState = { history: [], origins: [], title: '', text: '', links: [] };
      try { state = JSON.parse(await readFile(file, 'utf8')); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('浏览器状态不可读，请重置当前会话');
      }
      if (input.action !== 'read') {
        const history = state.history.slice();
        let requested: string | undefined;
        if (input.action === 'open') requested = input.url;
        else if (input.action === 'follow') requested = state.links[input.index!]?.url;
        else if (input.action === 'back' && history.length > 1) { history.pop(); requested = history.pop(); }
        if (!requested) throw new Error('缺少网址、对应链接或上一页，请先用 open 打开网页');
        const url = target(requested);
        if (this.active >= 3) throw new Error('浏览器繁忙，请稍后重试');
        clearTimeout(this.idle);
        this.active++;
        try {
          const { url: finalUrl, ...result } = await this.render(url, state.origins, cancel);
          cancel.throwIfAborted();
          if (history.at(-1) !== finalUrl) history.push(finalUrl);
          state = { history: history.slice(-20), ...result };
          await mkdir(this.directory, { recursive: true, mode: 0o700 });
          const temp = file + '.' + randomUUID();
          try {
            await writeFile(temp, JSON.stringify(state), { mode: 0o600, flag: 'wx', signal: cancel });
            await rename(temp, file);
          } finally { await rm(temp, { force: true }).catch(() => {}); }
        } catch (error) {
          cancel.throwIfAborted();
          if (error instanceof Error && error.message.startsWith('无法启动 Chromium')) throw error;
          throw new Error('浏览器无法读取此公开页面，可能访问受限、超时或资源超限');
        } finally {
          this.active--;
          if (!this.active && !this.shutdown.signal.aborted) {
            this.idle = setTimeout(() => { void this.closeIdle(); }, IDLE_MS);
            this.idle.unref();
          }
        }
      }
      cancel.throwIfAborted();
      const url = state.history.at(-1);
      if (!url) throw new Error('当前会话还没有网页，请先用 open 打开');
      const text = state.text.slice(offset, offset + PAGE_CHARS);
      const next = offset + text.length;
      return {
        url, title: state.title, text, links: state.links, can_back: state.history.length > 1,
        ...(next < state.text.length ? { next_offset: next } : {}),
        truncated: state.text.length === MAX_CHARS,
      };
    });
  }

  async clear(scope: string): Promise<void> {
    await this.serialize(scope, file => rm(file, { force: true }));
  }

  async stop(): Promise<void> {
    this.shutdown.abort();
    clearTimeout(this.idle);
    await Promise.all(this.locks.values());
    await this.closeIdle();
  }
}
