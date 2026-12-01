import path from 'node:path';

export function sanitizeFilenameSegment(raw: string, fallback: string): string {
  const base = path.basename(raw).replace(/[^\w.\-\u4e00-\u9fff() ]+/gu, '_').trim();
  const safe = base.replace(/^\.+/, '');
  return (safe || fallback).slice(0, 96);
}
