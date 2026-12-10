'use client';

import { useEffect, useState } from 'react';
import { cn } from 'cn';
import { getStoredToken } from '@/lib/api';
import { resolveApiUrl, useConnectionState } from '@/lib/connection';

export function AuthImage({
  src,
  alt,
  className,
  fallbackText = '暂无图片',
}: {
  readonly src: string | null | undefined;
  readonly alt: string;
  readonly className?: string;
  readonly fallbackText?: string;
}) {
  const connection = useConnectionState();
  const [objectUrl, setObjectUrl] = useState<string>('');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!src) {
      setObjectUrl('');
      setFailed(false);
      return;
    }

    const controller = new AbortController();
    let createdUrl = '';
    setObjectUrl('');
    setFailed(false);

    void (async () => {
      try {
        const token = getStoredToken();
        const headers = new Headers();
        if (token) headers.set('Authorization', `Bearer ${token}`);
        const res = await fetch(resolveApiUrl(src), {
          headers,
          cache: 'no-store',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        if (controller.signal.aborted) return;
        createdUrl = URL.createObjectURL(blob);
        setObjectUrl(createdUrl);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    })();

    return () => {
      controller.abort();
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [connection.version, src]);

  if (!src || failed) {
    return (
      <div
        className={cn(
          'flex items-center justify-center rounded-md border border-dashed border-border bg-muted/30 px-2 text-center text-xs text-muted-foreground',
          className,
        )}
      >
        {fallbackText}
      </div>
    );
  }

  if (!objectUrl) {
    return (
      <div
        role="status"
        className={cn(
          'flex items-center justify-center rounded-md border border-border bg-muted/20 px-2 text-center text-xs text-muted-foreground',
          className,
        )}
      >
        加载中…
      </div>
    );
  }

  return (
    // Authenticated object URL loaded via bearer fetch
    // eslint-disable-next-line @next/next/no-img-element
    <img src={objectUrl} alt={alt} className={className} />
  );
}
