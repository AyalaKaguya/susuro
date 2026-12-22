import { load } from 'cheerio';
import type { SocialSettings } from '../infra/config/schema.js';
import type { QQInbound, QQSocialLink, RecordData } from './protocol.js';

export const MAX_SOCIAL_LINKS = 8;

export function socialPlatform(url: URL): QQSocialLink['platform'] {
  if (['b23.tv', 'bilibili.com', 'www.bilibili.com', 'm.bilibili.com'].includes(url.hostname)) return 'bilibili';
  if (url.hostname === 'mp.weixin.qq.com') return 'wechat';
  return 'generic';
}

export function socialLink(value: unknown, source: QQSocialLink['source']): QQSocialLink | undefined {
  if (typeof value !== 'string' || value.length > 2048) return;
  const url = URL.parse(value);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.port || url.username || url.password) return;
  const platform = socialPlatform(url);
  if (platform === 'wechat' && !/^\/s(?:\/|$)/u.test(url.pathname)) return;
  if (platform !== 'generic') url.protocol = 'https:';
  url.hash = '';
  for (const key of new Set(url.searchParams.keys())) {
    if (/^(?:access_token|token|api_key|authorization|cookie|password|secret|session|signature)$/iu.test(key)) return;
    if (platform === 'wechat' && !['__biz', 'mid', 'idx', 'sn', 'chksm'].includes(key)
      || platform === 'bilibili' && (url.hostname === 'b23.tv' || /^\/video\//u.test(url.pathname)) && !['p', 't'].includes(key)
      || /^(?:utm_|spm_id_from|share_source)/iu.test(key)) url.searchParams.delete(key);
  }
  return { platform, url: url.href, source };
}

export function textLinks(text: string): QQSocialLink[] {
  const links: QQSocialLink[] = [];
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'，。！？；、【】（）「」《》]+|\bBV[a-zA-Z0-9]{10}\b/giu)) {
    // Chinese prose often follows a pasted platform link without an intervening space.
    const value = match[0]
      .replace(/^(https?:\/\/(?:b23\.tv|(?:www\.|m\.)?bilibili\.com|mp\.weixin\.qq\.com)\/[^\p{Script=Han}]*?)\p{Script=Han}.*$/iu, '$1')
      .replace(/[),.?!;\]]+$/u, '');
    const link = socialLink(value.startsWith('BV') ? `https://www.bilibili.com/video/${value}/` : value, 'text');
    if (link) links.push(link);
    if (links.length >= MAX_SOCIAL_LINKS) break;
  }
  return links;
}

export function eligibleSocialLinks(
  message: Pick<QQInbound, 'text' | 'socialLinks'>,
  platforms: SocialSettings['platforms'],
): QQSocialLink[] {
  const visible = new Map(textLinks(message.text).map(link => [link.url, link]));
  // Do not resurrect removed URLs or unfiltered card text from the original segments.
  const candidates = message.socialLinks ?? [...visible.values()];
  return candidates.flatMap(link => {
    if (platforms[link.platform] === 'off' || !visible.has(link.url)) return [];
    return [{ ...link, title: link.title && message.text.includes(link.title) ? link.title : undefined,
      description: link.description && message.text.includes(link.description) ? link.description : undefined }];
  }).slice(0, MAX_SOCIAL_LINKS);
}

const label = (value: unknown) => typeof value === 'string'
  ? value.replace(/[\s\u0000-\u001f\u007f\u202a-\u202e]/gu, ' ').trim().slice(0, 256) || undefined : undefined;

function object(raw: unknown): RecordData {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as RecordData : {};
}

/** Only read known destination fields. Card icons, preview images and tracking URLs aren't destinations. */
export function cardLinks(type: string, data: RecordData): QQSocialLink[] {
  let payload: unknown = data.data ?? data.json ?? data;
  if (typeof payload === 'string' && payload.length > 65_536) return [];
  try {
    if (type === 'xml') {
      if (typeof payload !== 'string' || /<!DOCTYPE|<!ENTITY/iu.test(payload)) return [];
      const $ = load(payload, { xml: true });
      const link = socialLink($('msg').attr('url') || $('item').attr('url') || $('url').first().text(), 'xml');
      return link ? [{ ...link, title: label($('title').first().text()), description: label($('summary').first().text()) }] : [];
    }
    if (typeof payload === 'string') payload = JSON.parse(payload);
    const card = object(payload);
    const meta = object(card.meta);
    const links: QQSocialLink[] = [];
    for (const item of [meta.detail_1, meta.news, meta.detail, meta.music, meta, card]) {
      const d = object(item);
      for (const key of ['qqdocurl', 'qqdocUrl', 'jumpUrl', 'jump_url', 'webUrl', 'shareUrl', 'contentUrl', 'url']) {
        const link = socialLink(d[key], type === 'share' ? 'share' : 'json');
        if (!link) continue;
        const description = label(d.desc ?? d.description ?? d.content ?? d.summary);
        const title = label(d.title);
        const appTitle = link.platform === 'bilibili' && /^(哔哩哔哩(?:动画)?|bilibili)$/iu.test(title ?? '');
        links.push({ ...link, title: appTitle ? description || title : title || description || label(card.prompt),
          description: appTitle || !title ? undefined : description });
        break;
      }
    }
    return links;
  } catch { return []; }
}
