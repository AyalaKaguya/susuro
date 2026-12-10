'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { MemberPersonaDetailResponse, MemberPersonaLayer } from '@susuro/contracts';
import { Trash2, Upload } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { AuthImage } from '@/components/personas/AuthImage';
import { apiFetch, getStoredToken } from '@/lib/api';
import { invalidateApiReads, setCachedApiData } from '@/lib/api-cache';
import { resolveApiUrl } from '@/lib/connection';

const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const MAX_NOTE_CHARS = 500;

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatClock(ts?: number): string {
  if (!ts) return '-';
  return new Date(ts).toLocaleString();
}

function sourceBadgeLabel(source: MemberPersonaDetailResponse['effective']['imageSource']): {
  label: string;
  toneClass: string;
} {
  switch (source) {
    case 'group_override':
      return { label: '本群独立人设图', toneClass: 'status-badge-ok' };
    case 'global':
      return { label: '全局自定义人设图', toneClass: 'status-badge-ok' };
    case 'avatar_fallback':
      return { label: '默认回退 QQ 头像', toneClass: '' };
  }
}

export function MemberPersonaSheet({
  open,
  onOpenChange,
  userId,
  displayName,
  scopeId,
  onUpdated,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly userId: number | null;
  readonly displayName?: string;
  readonly scopeId?: string;
  readonly onUpdated?: () => void;
}) {
  const fileInputId = useId();
  const noteInputId = useId();
  const noteHintId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [editScope, setEditScope] = useState<'global' | 'group'>('global');
  const [detail, setDetail] = useState<MemberPersonaDetailResponse | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [loading, setLoading] = useState(false);
  const [savingNote, setSavingNote] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const hasGroupScope = Boolean(scopeId && /^[1-9]\d*$/u.test(scopeId));
  const detailPath = userId
    ? `/api/personas/${userId}${hasGroupScope ? `?scopeId=${encodeURIComponent(scopeId!)}` : ''}`
    : null;

  const syncNoteFromDetail = useCallback((nextDetail: MemberPersonaDetailResponse, targetScope: 'global' | 'group') => {
    const layer = targetScope === 'group' ? nextDetail.groupOverride : nextDetail.global;
    setNoteDraft(layer?.appearanceNote ?? '');
  }, []);

  const loadDetail = useCallback(async () => {
    if (!detailPath) return;
    setLoading(true);
    setError(null);
    try {
      const data = await apiFetch<MemberPersonaDetailResponse>(detailPath);
      setDetail(data);
      const preferredScope = hasGroupScope && data.groupOverride ? 'group' : 'global';
      setEditScope(preferredScope);
      syncNoteFromDetail(data, preferredScope);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [detailPath, hasGroupScope, syncNoteFromDetail]);

  useEffect(() => {
    if (!open || !userId) {
      setDetail(null);
      setError(null);
      setNotice(null);
      return;
    }
    setNotice(null);
    void loadDetail();
  }, [open, userId, loadDetail]);

  const handleScopeChange = (nextScope: 'global' | 'group') => {
    setEditScope(nextScope);
    setNotice(null);
    setError(null);
    if (detail) syncNoteFromDetail(detail, nextScope);
  };

  const applyUpdatedDetail = (updated: MemberPersonaDetailResponse, successText: string) => {
    setDetail(updated);
    if (detailPath) setCachedApiData(detailPath, updated);
    invalidateApiReads('/api/personas');
    if (hasGroupScope) invalidateApiReads(`/api/groups/${encodeURIComponent(scopeId!)}`);
    syncNoteFromDetail(updated, editScope);
    setNotice(successText);
    setError(null);
    onUpdated?.();
  };

  const handleUploadFile = async (file: File | undefined) => {
    if (!file || !userId) return;
    if (file.size <= 0 || file.size > MAX_UPLOAD_BYTES) {
      setError('图片大小须在 1B 到 8 MB 之间');
      return;
    }
    setUploading(true);
    setError(null);
    setNotice(null);
    try {
      const qs = new URLSearchParams({ scope: editScope });
      if (hasGroupScope) qs.set('scopeId', scopeId!);
      const token = getStoredToken();
      const headers = new Headers();
      if (token) headers.set('Authorization', `Bearer ${token}`);
      headers.set('Content-Type', file.type || 'application/octet-stream');
      const res = await fetch(resolveApiUrl(`/api/personas/${userId}/image?${qs.toString()}`), {
        method: 'PUT',
        headers,
        body: file,
        cache: 'no-store',
      });
      const text = await res.text();
      let parsed: unknown = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { message: text };
        }
      }
      if (!res.ok) {
        const rec = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
        throw new Error(
          (typeof rec.message === 'string' && rec.message) ||
          (typeof rec.error === 'string' && rec.error) ||
          `HTTP ${res.status}`,
        );
      }
      applyUpdatedDetail(
        parsed as MemberPersonaDetailResponse,
        editScope === 'group' ? '已保存本群独立人设图' : '已保存全局默认人设图',
      );
      if (fileInputRef.current) fileInputRef.current.value = '';
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
    }
  };

  const handleSaveNote = async () => {
    if (!userId) return;
    const trimmedChars = [...noteDraft.trim()].length;
    if (trimmedChars > MAX_NOTE_CHARS) {
      setError(`外貌文字说明不能超过 ${MAX_NOTE_CHARS} 字`);
      return;
    }
    setSavingNote(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await apiFetch<MemberPersonaDetailResponse>(`/api/personas/${userId}`, {
        method: 'PUT',
        body: JSON.stringify({
          scope: editScope,
          ...(hasGroupScope ? { scopeId } : {}),
          appearanceNote: noteDraft.trim() || null,
        }),
      });
      applyUpdatedDetail(
        updated,
        noteDraft.trim()
          ? (editScope === 'group' ? '已保存本群人设文字说明' : '已保存全局人设文字说明')
          : '已清空该层人设文字说明',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingNote(false);
    }
  };

  const handleDeleteLayer = async (opts: { clearImage: boolean; clearNote: boolean }) => {
    if (!userId) return;
    setClearing(true);
    setError(null);
    setNotice(null);
    try {
      const qs = new URLSearchParams({
        scope: editScope,
        clearImage: opts.clearImage ? '1' : '0',
        clearNote: opts.clearNote ? '1' : '0',
      });
      if (hasGroupScope) qs.set('scopeId', scopeId!);
      const updated = await apiFetch<MemberPersonaDetailResponse>(`/api/personas/${userId}?${qs.toString()}`, {
        method: 'DELETE',
      });
      applyUpdatedDetail(
        updated,
        opts.clearImage && opts.clearNote ? '已清除当前层人设并恢复默认' : '已清除当前层人设图片',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setClearing(false);
    }
  };

  const currentLayer: MemberPersonaLayer | null = detail
    ? (editScope === 'group' ? detail.groupOverride : detail.global)
    : null;
  const effectiveBadge = detail ? sourceBadgeLabel(detail.effective.imageSource) : null;
  const memberTitle = detail?.displayName ?? displayName ?? (userId ? `QQ:${userId}` : '成员人设');
  const noteChars = [...noteDraft].length;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full gap-0 p-0 sm:max-w-lg">
        <SheetHeader className="border-b border-border pr-12">
          <SheetTitle className="flex flex-wrap items-center gap-2">
            <span>{memberTitle} · 人设 Alt</span>
            {userId ? (
              <Badge variant="outline" className="font-mono text-[11px] tabular-nums">
                {userId}
              </Badge>
            ) : null}
          </SheetTitle>
          <SheetDescription>
            持久化存储于人设库（不受 7 天沙箱清理影响），未设人设图时绘图自动回退 QQ 头像。
          </SheetDescription>
        </SheetHeader>

        <ScrollArea className="min-h-0 flex-1">
          <div className="space-y-4 p-4">
            {error ? (
              <Alert variant="destructive" role="alert">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
            {notice ? (
              <Alert className="status-alert-ok" aria-live="polite">
                <AlertDescription>{notice}</AlertDescription>
              </Alert>
            ) : null}

            {loading && !detail ? (
              <div role="status" aria-label="正在加载人设详情" className="space-y-3">
                <Skeleton className="h-8 w-52" />
                <div className="grid grid-cols-2 gap-3">
                  <Skeleton className="h-44" />
                  <Skeleton className="h-44" />
                </div>
                <Skeleton className="h-24" />
              </div>
            ) : detail ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 p-3">
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <span className="text-muted-foreground">当前生图生效：</span>
                    {effectiveBadge ? (
                      <Badge className={effectiveBadge.toneClass} variant={effectiveBadge.toneClass ? 'default' : 'secondary'}>
                        {effectiveBadge.label}
                      </Badge>
                    ) : null}
                    {detail.effective.hasAppearanceNote ? (
                      <Badge variant="outline">
                        文字补充（{detail.effective.noteSource === 'group_override' ? '本群覆写' : '全局'}）
                      </Badge>
                    ) : null}
                  </div>
                </div>

                {hasGroupScope ? (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground">编辑作用域</span>
                    <ToggleGroup
                      multiple={false}
                      value={[editScope]}
                      onValueChange={val => {
                        const next = val[0] as 'global' | 'group' | undefined;
                        if (next) handleScopeChange(next);
                      }}
                      variant="outline"
                      className="*:data-[slot=toggle-group-item]:px-2.5! *:data-[slot=toggle-group-item]:text-xs"
                    >
                      <ToggleGroupItem value="global">
                        全局默认{detail.global ? ' •' : ''}
                      </ToggleGroupItem>
                      <ToggleGroupItem value="group">
                        仅本群覆写{detail.groupOverride ? ' •' : ''}
                      </ToggleGroupItem>
                    </ToggleGroup>
                  </div>
                ) : null}

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-2 rounded-lg border border-border p-3">
                    <div className="flex items-center justify-between text-xs font-medium">
                      <span>实时 QQ 头像</span>
                      <Badge variant="outline" className="text-[10px]">基线对比</Badge>
                    </div>
                    <AuthImage
                      src={detail.avatarEndpoint}
                      alt={`${memberTitle} 的当前 QQ 头像`}
                      className="h-44 w-full rounded-md border border-border object-contain bg-muted/20"
                      fallbackText="头像暂不可用"
                    />
                  </div>

                  <div
                    className={`space-y-2 rounded-lg border p-3 transition-colors ${
                      dragActive ? 'border-primary bg-primary/5' : 'border-border'
                    }`}
                    onDragOver={e => {
                      e.preventDefault();
                      setDragActive(true);
                    }}
                    onDragLeave={() => setDragActive(false)}
                    onDrop={e => {
                      e.preventDefault();
                      setDragActive(false);
                      const dropped = e.dataTransfer.files[0];
                      void handleUploadFile(dropped);
                    }}
                  >
                    <div className="flex items-center justify-between text-xs font-medium">
                      <span>{editScope === 'group' ? '本群覆写人设图' : '全局持久化人设图'}</span>
                      {currentLayer?.hasImage ? (
                        <Badge className="status-badge-ok text-[10px]">已自定义</Badge>
                      ) : (
                        <Badge variant="outline" className="text-[10px]">未设</Badge>
                      )}
                    </div>
                    <AuthImage
                      src={currentLayer?.imageEndpoint}
                      alt={`${memberTitle} 的${editScope === 'group' ? '本群覆写' : '全局'}人设图`}
                      className="h-44 w-full rounded-md border border-border object-contain bg-muted/20"
                      fallbackText={
                        editScope === 'group'
                          ? '本群未单独上传（继承全局或回退头像），可拖入图片覆盖'
                          : '未上传自定义人设图，生图默认回退 QQ 头像（可拖入图片设置）'
                      }
                    />
                    {currentLayer ? (
                      <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-muted-foreground tabular-nums">
                        <span>
                          {currentLayer.imageMimeType ?? '仅文字'}
                          {currentLayer.imageBytes ? ` · ${formatBytes(currentLayer.imageBytes)}` : ''}
                        </span>
                        <span>
                          {currentLayer.updatedBySource === 'chat' ? '来自群聊' : '来自控制台'} · {formatClock(currentLayer.updatedAt)}
                        </span>
                      </div>
                    ) : null}
                  </div>
                </div>

                <div className="space-y-2 rounded-lg border border-border p-3">
                  <Label htmlFor={fileInputId} className="text-xs font-medium">
                    <Upload className="size-3.5" aria-hidden="true" />
                    上传或替换{editScope === 'group' ? '本群覆写' : '全局默认'}人设参考图（PNG / JPEG / WebP / GIF，最大 8 MB）
                  </Label>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      ref={fileInputRef}
                      id={fileInputId}
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif"
                      disabled={uploading || clearing}
                      onChange={e => void handleUploadFile(e.target.files?.[0])}
                      className="block min-w-0 flex-1 text-xs text-muted-foreground file:mr-3 file:cursor-pointer file:rounded-md file:border file:border-input file:bg-secondary file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-secondary-foreground hover:file:bg-secondary/80 disabled:opacity-50"
                    />
                    {uploading ? <span className="text-xs text-muted-foreground">正在上传…</span> : null}
                  </div>
                </div>

                <div className="space-y-2 rounded-lg border border-border p-3">
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor={noteInputId} className="text-xs font-medium">
                      外貌与形态文字补充（可选）
                    </Label>
                    <span className={`text-[11px] tabular-nums ${noteChars > MAX_NOTE_CHARS ? 'text-destructive' : 'text-muted-foreground'}`}>
                      {noteChars} / {MAX_NOTE_CHARS}
                    </span>
                  </div>
                  <p id={noteHintId} className="text-xs text-muted-foreground">
                    例如“保持原头像双马尾特征，但画成白毛小狐娘形态”。生图时将作为角色外观补充拼入提示词。
                  </p>
                  <Textarea
                    id={noteInputId}
                    aria-describedby={noteHintId}
                    rows={3}
                    maxLength={MAX_NOTE_CHARS + 50}
                    value={noteDraft}
                    onChange={e => setNoteDraft(e.target.value)}
                    placeholder="填写角色关键服饰、发型或改版形态说明；留空并保存即清空文字补充。"
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {currentLayer?.hasImage ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={clearing || uploading}
                          onClick={() => void handleDeleteLayer({ clearImage: true, clearNote: false })}
                        >
                          仅清除图片
                        </Button>
                      ) : null}
                      {currentLayer ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="destructive"
                          disabled={clearing || uploading}
                          onClick={() => void handleDeleteLayer({ clearImage: true, clearNote: true })}
                        >
                          <Trash2 className="size-3" aria-hidden="true" />
                          重置本层
                        </Button>
                      ) : null}
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      disabled={savingNote || uploading || clearing || noteChars > MAX_NOTE_CHARS}
                      onClick={() => void handleSaveNote()}
                    >
                      {savingNote ? '保存中…' : '保存文字补充'}
                    </Button>
                  </div>
                </div>
              </>
            ) : null}
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}
