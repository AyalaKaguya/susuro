'use client';

import { useEffect, useRef, useState } from 'react';
import type { GroupMessageMedia as MediaList, GroupTimelineItem } from '@susuro/contracts';
import { Button } from '@/components/ui/button';
import { apiFetch, getStoredToken } from '@/lib/api';
import { resolveApiUrl, useConnectionState } from '@/lib/connection';

type MediaItem = MediaList['items'][number];

const MEDIA_META_CACHE_LIMIT = 64;
const MEDIA_META_TTL_MS = 60_000;
const mediaMetaCache = new Map<string, { expiresAt: number; value: MediaList }>();

let sharedObserver: IntersectionObserver | null = null;
const observerCallbacks = new Map<Element, () => void>();

function observeVisible(el: Element, onVisible: () => void): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    onVisible();
    return () => {};
  }
  if (!sharedObserver) {
    sharedObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const cb = observerCallbacks.get(entry.target);
        if (cb) {
          observerCallbacks.delete(entry.target);
          sharedObserver?.unobserve(entry.target);
          cb();
        }
      }
    }, { rootMargin: '150px' });
  }
  observerCallbacks.set(el, onVisible);
  sharedObserver.observe(el);
  return () => {
    observerCallbacks.delete(el);
    sharedObserver?.unobserve(el);
  };
}

function getCachedMediaMeta(key: string): MediaList | null {
  const entry = mediaMetaCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    mediaMetaCache.delete(key);
    return null;
  }
  return entry.value;
}

function setCachedMediaMeta(key: string, value: MediaList): void {
  mediaMetaCache.delete(key);
  mediaMetaCache.set(key, { expiresAt: Date.now() + MEDIA_META_TTL_MS, value });
  if (mediaMetaCache.size > MEDIA_META_CACHE_LIMIT) {
    const oldest = mediaMetaCache.keys().next().value;
    if (oldest !== undefined) mediaMetaCache.delete(oldest);
  }
}

function mediaPath(scopeId: string, messageId: string): string {
  return `/api/groups/${encodeURIComponent(scopeId)}/messages/${encodeURIComponent(messageId)}/media`;
}

function MediaContent({
  path,
  item,
  onMediaResize,
}: {
  readonly path: string;
  readonly item: MediaItem;
  readonly onMediaResize?: () => void;
}) {
  const [requested, setRequested] = useState(item.kind === 'image');
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const connection = useConnectionState();

  useEffect(() => {
    onMediaResize?.();
  }, [error, onMediaResize, requested, url]);

  useEffect(() => {
    if (!requested) return;
    const controller = new AbortController();
    let objectUrl = '';
    setError('');
    setUrl('');
    void (async () => {
      try {
        const token = getStoredToken();
        const headers = new Headers();
        if (token) headers.set('Authorization', `Bearer ${token}`);
        const response = await fetch(resolveApiUrl(`${path}/${item.kind}/${item.index}`), {
          headers, cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]),
        });
        if (!response.ok) throw new Error('媒体暂时无法获取，可能已失效或超过大小限制');
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      } catch {
        if (!controller.signal.aborted) setError('媒体暂时无法获取，可能已失效或超过大小限制');
      }
    })();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [connection.version, item.index, item.kind, path, requested, retry]);

  const label = item.kind === 'image' ? '图片' : item.kind === 'audio' ? '音频' : '视频';
  if (!requested) {
    return <Button type="button" variant="outline" size="sm" onClick={() => setRequested(true)}>加载{label}</Button>;
  }
  if (error) {
    return (
      <div className="inline-flex items-center gap-2 rounded-md border border-dashed border-border bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground">
        <span>{label}：{error}</span>
        <button type="button" className="underline hover:text-foreground" onClick={() => setRetry(value => value + 1)}>
          重试
        </button>
      </div>
    );
  }
  if (!url) {
    return (
      <div
        className="inline-flex items-center gap-2 rounded-md border border-dashed border-border bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground"
        role="status"
      >
        正在加载{label}…
      </div>
    );
  }
  if (item.kind === 'image') {
    return (
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        aria-label="打开原图"
        className="inline-block max-w-full overflow-hidden rounded-lg border border-border bg-muted/20 transition-opacity hover:opacity-95"
      >
        {/* The source is an authenticated object URL, fetched on demand. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={url}
          alt="群聊图片，点击查看原图"
          decoding="async"
          onLoad={() => onMediaResize?.()}
          onError={() => onMediaResize?.()}
          className="block max-h-72 max-w-full object-contain"
        />
      </a>
    );
  }
  if (item.kind === 'audio') {
    return <audio controls preload="none" src={url} className="block max-w-full" aria-label="群聊音频" />;
  }
  return (
    <video
      controls
      preload="none"
      src={url}
      onLoadedMetadata={() => onMediaResize?.()}
      className="block max-h-96 max-w-full rounded-lg border border-border bg-black/5"
      aria-label="群聊视频"
    />
  );
}

function Result({ label, result }: {
  readonly label: string;
  readonly result?: { readonly status: 'pending' | 'ready' | 'failed'; readonly text?: string };
}) {
  const text = !result ? '暂无结果' : result.status === 'pending' ? '处理中…'
    : result.status === 'failed' ? '处理失败' : result.text?.trim() || '未识别到文字';
  return <div className="rounded-md border border-border/70 bg-muted/40 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
    <span className="font-medium text-foreground">{label}：</span>
    <span className="whitespace-pre-wrap break-words">{text}</span>
  </div>;
}

export function GroupMessageMedia({
  scopeId,
  item,
  onMediaResize,
}: {
  readonly scopeId: string;
  readonly item: GroupTimelineItem;
  readonly onMediaResize?: () => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [media, setMedia] = useState<MediaList | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const connection = useConnectionState();
  const messageId = item.messageId ?? '';
  const path = mediaPath(scopeId, messageId);
  const recognition = item.mediaRecognition;
  const hasImage = item.imageCount > 0 || Boolean(recognition?.image) || /\[(?:图片|商城表情)\]/u.test(item.text);
  const hasAudio = Boolean(recognition?.audio.length) || /\[(?:语音|音频)\]|\[文件:[^\]]+\.(?:wav|mp3|ogg|opus|m4a|aac|amr|flac|silk|wma|aiff?|caf)\]/iu.test(item.text);
  const hasVideo = /\[视频\]/u.test(item.text);
  const eligible = Boolean(messageId && !item.recalled && (item.kind === 'message' || item.kind === 'bot_reply')
    && (hasImage || hasAudio || hasVideo || !item.text.trim()));

  useEffect(() => {
    if (!eligible || !hostRef.current || visible) return;
    return observeVisible(hostRef.current, () => setVisible(true));
  }, [eligible, visible]);

  useEffect(() => {
    if (!eligible || !visible) return;
    const cacheKey = `${connection.version}:${path}`;
    if (retry === 0) {
      const cached = getCachedMediaMeta(cacheKey);
      if (cached) {
        setMedia(cached);
        setError('');
        return;
      }
    }
    const controller = new AbortController();
    setError('');
    setMedia(null);
    void apiFetch<MediaList>(path, { signal: controller.signal, timeoutMs: 12_000 })
      .then(value => {
        if (!controller.signal.aborted) {
          setCachedMediaMeta(cacheKey, value);
          setMedia(value);
        }
      })
      .catch(() => { if (!controller.signal.aborted) setError('无法获取媒体信息'); });
    return () => controller.abort();
  }, [connection.version, eligible, path, retry, visible]);

  useEffect(() => {
    if (eligible) onMediaResize?.();
  }, [eligible, error, media, onMediaResize, visible]);

  if (!eligible) return null;
  const mediaItems = media?.items ?? [];
  const audioEntries = recognition?.audio ?? [];
  return <div ref={hostRef} className="space-y-2">
    {!visible ? (
      <div className="inline-flex items-center gap-2 rounded-md border border-dashed border-border bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground">
        媒体内容
      </div>
    ) : null}
    {visible && !media && !error ? (
      <div
        className="inline-flex items-center gap-2 rounded-md border border-dashed border-border bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground"
        role="status"
      >
        正在获取媒体信息…
      </div>
    ) : null}
    {error ? (
      <div className="inline-flex items-center gap-2 rounded-md border border-dashed border-border bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground">
        <span>{error}</span>
        <button type="button" className="underline hover:text-foreground" onClick={() => setRetry(value => value + 1)}>
          重试
        </button>
      </div>
    ) : null}
    {media && !mediaItems.length ? (
      <div className="inline-flex items-center gap-2 rounded-md border border-dashed border-border bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground">
        原媒体暂时无法获取，可能已失效。
      </div>
    ) : null}
    {mediaItems.map(source => <div key={`${source.kind}:${source.index}`} className="space-y-2">
      <MediaContent path={path} item={source} onMediaResize={onMediaResize} />
      {source.kind === 'audio' ? <Result label={source.index >= 256 ? '合并转发语音转写' : '语音转写'} result={audioEntries.find(entry => entry.segmentIndex === source.index)} /> : null}
      {source.kind === 'video' ? <div className="text-xs text-muted-foreground">视频转写尚未启用</div> : null}
    </div>)}
    {hasImage ? <Result label="图片识别" result={recognition?.image} /> : null}
    {audioEntries.filter(entry => !mediaItems.some(source => source.kind === 'audio' && source.index === entry.segmentIndex))
      .map(entry => <Result key={entry.segmentIndex} label={entry.segmentIndex >= 256 ? '合并转发语音转写' : '语音转写'} result={entry} />)}
  </div>;
}
