'use client';

import { useCallback, useEffect, useState } from 'react';
import type { MemoryScopeAudioResponse, MemoryScopeImagesResponse } from '@susuro/contracts';
import { apiFetch } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

const statusLabels = { pending: '处理中', ready: '已完成', failed: '处理失败' } as const;

export function MemoryMediaPanel({ scopeId, refreshVersion }: { readonly scopeId: string; readonly refreshVersion: number }) {
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [audio, setAudio] = useState<MemoryScopeAudioResponse['messages']>([]);
  const [images, setImages] = useState<MemoryScopeImagesResponse['messages']>([]);
  const [error, setError] = useState('');

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const scope = encodeURIComponent(scopeId);
      const q = encodeURIComponent(search);
      const [a, i] = await Promise.all([
        apiFetch<MemoryScopeAudioResponse>(`/api/memory/scopes/${scope}/audio?q=${q}`, { signal }),
        apiFetch<MemoryScopeImagesResponse>(`/api/memory/scopes/${scope}/images?q=${q}`, { signal }),
      ]);
      if (signal?.aborted) return;
      setAudio(a.messages);
      setImages(i.messages);
      setError('');
    } catch (err) {
      if (!signal?.aborted) setError(err instanceof Error ? err.message : '无法读取处理结果');
    }
  }, [scopeId, search]);

  useEffect(() => {
    const controller = new AbortController();
    setAudio([]);
    setImages([]);
    void load(controller.signal);
    const timer = setInterval(() => void load(controller.signal), 10000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [load, refreshVersion]);

  const items = [
    ...audio.map(item => ({ kind: '音频', message: item.message, status: item.status, text: item.audioText })),
    ...images.map(item => ({ kind: '图片', message: item.message, status: item.status, text: item.imageText })),
  ].sort((a, b) => b.message.timestamp - a.message.timestamp);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <form className="flex gap-2" onSubmit={event => { event.preventDefault(); setSearch(query.trim()); }}>
        <Input aria-label="搜索图片和音频结果" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索识别结果或转写" />
        <Button type="submit">搜索</Button>
        <Button type="button" variant="outline" onClick={() => void load()}>刷新</Button>
      </form>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto">
        {items.length === 0 ? <p className="p-3 text-sm text-muted-foreground">暂无匹配的处理记录。</p> : items.map(item => (
          <article key={`${item.kind}:${item.message.msg_id}`} className="space-y-2 rounded-lg border p-3 text-sm">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span className="font-medium text-foreground">{item.kind}</span>
              <span>{statusLabels[item.status]}</span>
              <span>{item.message.sender_name}</span>
              <span>{new Date(item.message.timestamp).toLocaleString()}</span>
            </div>
            {item.text ? <p className="whitespace-pre-wrap break-words">{item.text}</p> : null}
            <p className="break-all text-xs text-muted-foreground">原消息 {item.message.msg_id}</p>
          </article>
        ))}
      </div>
    </div>
  );
}
