import { fetchPublicResource, MAX_READ_MS, ReadError, REDIRECTS, validateTarget } from '../infra/web/transport.js';
import { load, type CheerioAPI } from 'cheerio';
import { asRecord } from '../onebot/protocol.js';
import { socialLink, socialPlatform } from '../onebot/social-links.js';

export interface SocialPage {
  url: string;
  status: 'ready' | 'restricted' | 'failed';
  title?: string;
  author?: string;
  description?: string;
  content?: string;
  duration?: number;
  parts?: string[];
  reason?: string;
}

const MAX_HTML_BYTES = 2 * 1024 * 1024;

function clean(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b\u202a-\u202e\u2066-\u2069]/gu, '')
    .replace(/[^\S\n]+/gu, ' ').replace(/ *\n(?: *\n)* */gu, '\n').trim().slice(0, max).trim() || undefined;
}

function bilibiliData($: CheerioAPI) {
  // Read the public page's serialized data only. Never evaluate page scripts.
  for (const element of $('script:not([src])').toArray()) {
    const script = $(element).text().trim();
    const assignment = /^(?:window\.)?__INITIAL_STATE__\s*=\s*/u.exec(script);
    if (!assignment) continue;
    const data = script.slice(assignment[0].length).split(/;\s*(?:\(function|!function|$)/u, 1)[0];
    if (data) {
      try {
        return asRecord(asRecord(JSON.parse(data))?.videoData);
      } catch { /* Fall back to page metadata when the format changes. */ }
    }
  }
  return undefined;
}

function publicUrl(url: URL): string {
  const id = /^\/video\/(BV[a-zA-Z0-9]{10}|av\d+)\/?$/u.exec(url.pathname)?.[1];
  if (id && /^(?:(?:www|m)\.)?bilibili\.com$/u.test(url.hostname)) {
    const direct = new URL(`https://www.bilibili.com/video/${id}/`);
    for (const key of ['p', 't']) {
      const value = url.searchParams.get(key);
      if (value && /^\d{1,9}$/u.test(value)) direct.searchParams.set(key, value);
    }
    return direct.href;
  }
  const link = socialLink(url.href, 'text');
  if (!link) throw new ReadError('链接已失效或包含不适合公开的参数');
  return link.url;
}

function parseHtml(url: URL, html: string, maxChars: number): SocialPage {
  const $ = load(html);
  const pageUrl = publicUrl(url);
  const meta = (key: string) => $(`meta[property="${key}"],meta[name="${key}"]`).first().attr('content');
  const title = clean(meta('og:title') || $('title').first().text() || $('h1').first().text(), 256);
  const description = clean(meta('og:description') || meta('description'), Math.min(maxChars, 1200));
  const author = clean(meta('author') || meta('article:author'), 128);
  if (/^(?:安全验证|访问受限|环境异常|访问验证|请完成验证|Just a moment)/iu.test(title ?? '')) {
    return { url: pageUrl, status: 'restricted', reason: '页面需要验证，未读取正文' };
  }

  if (/^(?:(?:www|m)\.)?bilibili\.com$/u.test(url.hostname)) {
    const video = bilibiliData($);
    const videoTitle = clean(video?.title, 256) ?? title;
    if (!videoTitle || (!video && !meta('og:title')) || /^(?:出错啦|视频不见了|视频已失效|视频已删除)/u.test(videoTitle)) {
      return { url: pageUrl, status: 'failed', reason: '无法获取视频信息，视频可能已失效或不可访问' };
    }
    const parts = Array.isArray(video?.pages)
      ? video.pages.slice(0, 24).flatMap(item => clean(asRecord(item)?.part, 100) ?? []) : [];
    return {
      url: pageUrl, status: 'ready', title: videoTitle,
      author: clean(asRecord(video?.owner)?.name, 128) ?? author,
      description: clean(video?.desc, Math.min(maxChars, 1200)) ?? description,
      ...(typeof video?.duration === 'number' && Number.isFinite(video.duration) ? { duration: video.duration } : {}),
      ...(parts.length ? { parts } : {}),
    };
  }

  $('script,style,noscript,template,iframe,svg,form,nav,footer,[hidden],[aria-hidden="true"]').remove();
  $('br,p,li,h1,h2,h3,h4,h5,h6,div,section,tr').append('\n');
  const wechat = url.hostname === 'mp.weixin.qq.com';
  const root = wechat ? $('#js_content') : $('article,main,[role="main"]').first();
  const content = clean((!wechat && !root.length ? $('body') : root).text(), maxChars);
  if (wechat && !content) {
    const challenge = /环境异常|安全验证|访问受限|访问频繁|验证码|完成验证|请在微信/u.test($('body').text());
    return { url: pageUrl, status: challenge ? 'restricted' : 'failed',
      reason: challenge ? '微信要求验证，未读取文章正文' : '公众号文章不可用或没有可读取的正文' };
  }
  if (!content && !title && !description) return { url: pageUrl, status: 'failed', reason: '页面没有可读取的内容' };
  return {
    url: pageUrl, status: 'ready',
    title: wechat ? clean($('#activity-name').text(), 256) ?? title : title,
    author: wechat ? clean($('#js_name').text(), 128) ?? author : author,
    description, content,
  };
}

export async function readPublicPage(url: string, options: {
  signal: AbortSignal;
  maxChars: number;
  allowed: (url: URL) => boolean;
}): Promise<SocialPage> {
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(MAX_READ_MS)]);
  const maxChars = Math.min(100_000, Math.max(1, Math.trunc(options.maxChars)));
  let current = URL.parse(url);
  const originalPlatform = current && socialPlatform(current);
  let lastUrl = '';
  const visited = new Set<string>();
  try {
    for (let hop = 0; current && hop < 5; hop++) {
      validateTarget(current);
      if (current.hostname === 'mp.weixin.qq.com' && /verify|captcha|wappoc|wappage/iu.test(current.pathname)) {
        return { url: lastUrl, status: 'restricted', reason: '微信要求验证，未读取文章正文' };
      }
      if (socialPlatform(current) !== originalPlatform || !options.allowed(current)) {
        return { url: lastUrl, status: 'restricted', reason: '页面或跳转目标未获授权' };
      }
      if (visited.has(current.href)) break;
      visited.add(current.href);
      lastUrl = publicUrl(current);
      const { status, headers, body } = await fetchPublicResource(current, {
        signal, maxBytes: MAX_HTML_BYTES,
        headers: { accept: 'text/html,application/xhtml+xml,text/plain;q=0.9', 'accept-language': 'zh-CN,zh;q=0.9' },
      });
      if (REDIRECTS.has(status)) {
        current = headers.location ? URL.parse(headers.location, current) : null;
        continue;
      }
      if ([401, 403, 412, 429, 451].includes(status)) {
        return { url: lastUrl, status: 'restricted', reason: `访问受限（HTTP ${status}）` };
      }
      if (status !== 200) return { url: lastUrl, status: 'failed', reason: `页面不可用（HTTP ${status}）` };
      if (current.hostname === 'b23.tv') return { url: lastUrl, status: 'failed', reason: 'B 站短链未跳转，可能已失效' };
      const mime = headers['content-type']?.split(';')[0]?.trim().toLowerCase();
      const text = body.toString('utf8');
      if (mime === 'text/html' || mime === 'application/xhtml+xml') return parseHtml(current, text, maxChars);
      if (mime === 'text/plain' && current.hostname !== 'mp.weixin.qq.com') {
        const content = clean(text, maxChars);
        if (content) return { url: lastUrl, status: 'ready', content };
      }
      return { url: lastUrl, status: 'failed', reason: '未获得可读取的网页或文本' };
    }
    return { url: lastUrl, status: 'failed', reason: '地址无效或跳转次数过多' };
  } catch (error) {
    options.signal.throwIfAborted();
    return { url: lastUrl, status: 'failed', reason: signal.aborted ? '读取超时'
      : error instanceof ReadError ? error.message : '网页读取失败' };
  }
}
