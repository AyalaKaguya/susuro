'use client';

import Link from 'next/link';
import { useCallback, useRef, useState } from 'react';
import { ArrowLeft, ChevronLeft, ChevronRight, Grid2X2, Pin, RefreshCw, Search, Smile, Trash2 } from 'lucide-react';
import type { StickerChange, StickerItem, StickerLibrary } from '@susuro/contracts';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { apiFetch } from '@/lib/api';
import { useConnectionState } from '@/lib/connection';
import { useLiveSync } from '@/lib/use-live-sync';

const endpoint = '/api/humanlike/stickers';
const numbers = [1, 2, 3, 4, 5];

export default function StickersPage() {
  const { version } = useConnectionState();
  return <Library key={version} />;
}

function Library() {
  const [page, setPage] = useState(1);
  const [input, setInput] = useState('');
  const [q, setQuery] = useState('');
  const [data, setData] = useState<StickerLibrary>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [dialogError, setDialogError] = useState('');
  const [editing, setEditing] = useState<StickerItem | 'sheet'>();
  const [label, setLabel] = useState('');
  const [preview, setPreview] = useState('');
  const [removing, setRemoving] = useState(false);
  const seq = useRef(0);
  const previewSeq = useRef(0);
  const query = new URLSearchParams({ page: String(page), ...(q ? { q } : {}) }).toString();
  const load = useCallback(async () => {
    const key = ++seq.current;
    try {
      const value = await apiFetch<StickerLibrary>(endpoint + '?' + query, { cache: 'no-store' });
      if (seq.current !== key) return;
      if (page > 1 && !value.items.length) { setPage(Math.max(1, Math.ceil(value.total / 12))); return; }
      setData(value);
      setError('');
    } catch (e) {
      if (seq.current === key) setError(e instanceof Error ? e.message : '读取收藏失败');
    }
  }, [query, page]);
  useLiveSync(load, { key: query, intervalMs: 20000, eventTypes: ['config'] });
  const close = () => {
    previewSeq.current++;
    setEditing(undefined);
    setPreview('');
    setRemoving(false);
    setDialogError('');
  };
  const update = async (change: StickerChange | 'sync') => {
    if (pending) return;
    setPending(true);
    try {
      await apiFetch(change === 'sync' ? endpoint + '/sync' : endpoint, {
        method: 'PUT', body: JSON.stringify(change === 'sync' ? {} : change),
      });
      close();
      await load();
    } catch (e) {
      (editing ? setDialogError : setError)(e instanceof Error ? e.message : '更新失败');
    } finally { setPending(false); }
  };
  const open = async (row: StickerItem | 'sheet') => {
    if (!data) return;
    const key = ++previewSeq.current;
    setEditing(row);
    setPreview('');
    setRemoving(false);
    setDialogError('');
    setLabel(row === 'sheet' ? '' : row.label);
    const params = new URLSearchParams();
    if (row === 'sheet') params.set('page', String(page));
    else params.set('ref', row.ref);
    try {
      const result = await apiFetch<{ src: string | null }>(endpoint + '/preview?' + params, { cache: 'no-store' });
      if (key !== previewSeq.current) return;
      if (result.src) setPreview(result.src);
      else setDialogError('这一页暂时没有表情包。');
    } catch (e) {
      if (key === previewSeq.current) setDialogError(e instanceof Error ? e.message : '预览失败');
    }
  };
  const pages = Math.max(1, Math.ceil((data?.total ?? 0) / 12));
  const changeQuery = (value: string) => {
    setInput(value);
    setQuery(value.trim());
    setPage(1);
  };
  return (
    <div className="mx-auto flex w-full min-w-0 max-w-6xl flex-col gap-4 pb-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button nativeButton={false} variant="ghost" size="sm" render={<Link href="/humanlike" />}>
          <ArrowLeft />返回拟人化
        </Button>
        <Button nativeButton={false} variant="outline" size="sm" render={<Link href="/permissions" />}>管理互动权限</Button>
      </div>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="flex items-center gap-2 text-xl font-semibold tracking-tight"><Smile className="size-5" />表情包收藏</h1>
          <p className="text-sm text-muted-foreground">授权的群聊和私聊共用此 QQ 账号的收藏。每张表情包单独发送，普通图片仍可与文字一起发送。</p>
        </div>
        {data && <div className="flex flex-wrap items-center gap-3">
          <span className="text-xs text-muted-foreground" role="status">
            {data.sync.lastSync ? '上次同步 ' + new Date(data.sync.lastSync).toLocaleTimeString('zh-CN') : '尚未同步'}
            {data.sync.pending > 0 && ' · ' + data.sync.pending + ' 张待确认'}
          </span>
          <Button size="sm" variant="outline" disabled={pending || data.sync.syncing} onClick={() => void update('sync')}>
            <RefreshCw className={data.sync.syncing ? 'animate-spin' : undefined} />{data.sync.syncing ? '同步中…' : '同步 QQ 收藏'}
          </Button>
        </div>}
      </div>
      {data?.sync.warning && <Alert><AlertDescription>{data.sync.warning}</AlertDescription></Alert>}
      {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
      {!data ? <div className="p-6 text-center text-sm text-muted-foreground" role="status">正在读取收藏…</div>
        : (
        <>
          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <CardTitle>常用槽位</CardTitle>
                <label className="inline-flex cursor-pointer items-center gap-2 text-sm">
                  自动收藏 <Badge variant="secondary">30%</Badge>
                  <Switch aria-label="自动收藏" checked={data.autoCollect} disabled={pending}
                    onCheckedChange={enabled => void update({ action: 'collect', enabled })} />
                </label>
              </div>
              <CardDescription>每轮提供五个位置。点击图片即可固定，其余位置按全局发送次数和出现次数补齐。</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid grid-cols-5 gap-1.5 sm:gap-3">
                {numbers.map(n => {
                  const row = data.slots[n - 1];
                  return <button key={n} type="button" disabled={!row} onClick={() => row && void open(row)}
                    aria-label={n + ' 号槽位 · ' + (row?.label ?? '空位')}
                    className="relative grid min-w-0 place-items-center gap-1.5 rounded-lg border bg-muted/25 p-1.5 enabled:cursor-pointer enabled:hover:border-primary disabled:border-dashed sm:p-3">
                    <span className="absolute top-1 left-1 rounded bg-background/95 px-1.5 text-[11px] font-semibold tabular-nums">{n}</span>
                    {row?.slot && <Pin className="absolute top-2 right-2 size-3.5 text-primary" aria-label="已固定" />}
                    <div className="grid aspect-square w-full max-w-24 place-items-center">
                      {row ? <img alt="" className="size-full rounded object-contain" src={row.thumb} />
                        : <Smile className="size-6 text-muted-foreground/30 sm:size-8" />}
                    </div>
                    <span className="max-w-full truncate text-xs">{row?.label ?? '空位'}</span>
                  </button>;
                })}
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {data.visionModel ? '视觉模型 ' + data.visionModel + '。' : '尚未配置视觉模型，请到「模型」设置 Vision。'}
                抽中的新表情包会添加到 QQ 收藏，每张全局只抽一次。未抽中、手动移除或关闭自动收藏时出现的图，重复出现也不会补抽。
              </p>
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="gap-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <CardTitle>{q ? '搜索结果' : '全部收藏'} <span className="ml-1 text-sm font-normal text-muted-foreground">{data.total} 张</span></CardTitle>
                <Button size="sm" variant="outline" disabled={!!q || !data.total} onClick={() => void open('sheet')}>
                  <Grid2X2 />主模型视角 · 4 × 3
                </Button>
              </div>
              <form className="flex gap-2" onSubmit={e => { e.preventDefault(); changeQuery(input); }}>
                <Input type="search" maxLength={64} value={input} onChange={e => { setInput(e.target.value); if (!e.target.value) changeQuery(''); }}
                  aria-label="搜索标签" placeholder="按用途搜索，如 大笑、无语、晚安" />
                <Button type="submit" variant="secondary"><Search />搜索</Button>
              </form>
            </CardHeader>
            <CardContent>
              {data.items.length ? <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                {data.items.map((row, i) => <button type="button" key={row.ref} onClick={() => void open(row)}
                  className="group relative grid min-w-0 cursor-pointer gap-2 rounded-lg border p-2 text-left transition-colors hover:border-primary">
                  <img src={row.thumb} alt="" loading="lazy" className="aspect-[4/3] w-full rounded-md bg-white object-contain" />
                  <span className="absolute top-3 left-3 rounded bg-black/70 px-1.5 text-xs text-white">{i + 1}</span>
                  <span className="flex min-w-0 items-center gap-1 text-sm font-medium">{row.slot && <Pin className="size-3.5 shrink-0" />}
                    <span className="truncate">{row.label}</span></span>
                  <span className="text-xs text-muted-foreground">发送 {row.sent} 次 · 出现 {row.seen} 次</span>
                </button>)}
              </div> : <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-8 text-center">
                <Grid2X2 className="size-8 text-muted-foreground/50" />
                <p className="text-sm font-medium">{q ? '没有符合条件的标签' : '还没有收藏表情包'}</p>
                {q ? <Button variant="link" onClick={() => changeQuery('')}>清除搜索</Button>
                  : <p className="text-xs text-muted-foreground">{data.autoCollect ? '新表情包抽中后会出现在这里。' : '已暂停全局自动收藏。'}
                    {data.skipped > 0 ? '已有 ' + data.skipped + ' 张新表情包未抽中。' : ''}</p>}
              </div>}
              {pages > 1 && <div className="mt-4 flex items-center justify-center gap-4">
                <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}><ChevronLeft />上一页</Button>
                <span className="text-sm tabular-nums">{page} / {pages}</span>
                <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>下一页<ChevronRight /></Button>
              </div>}
            </CardContent>
          </Card>
        </>
      )}
      <Dialog open={!!editing} onOpenChange={value => { if (!value) close(); }}>
        <DialogContent className={editing === 'sheet' ? 'max-h-[90dvh] overflow-y-auto sm:max-w-3xl' : 'max-h-[90dvh] overflow-y-auto sm:max-w-md'}>
          <DialogHeader>
            <DialogTitle>{editing === 'sheet' ? '主模型视角' : '管理表情包'}</DialogTitle>
            <DialogDescription>{editing === 'sheet' ? '与主模型浏览时使用同一张拼图。编号按从左到右、从上到下排列。' : '修改备注、移除表情会同步到 QQ 账号。固定槽位只影响苏苏洛的排序。'}</DialogDescription>
          </DialogHeader>
          {dialogError && <Alert variant="destructive"><AlertDescription>{dialogError}</AlertDescription></Alert>}
          {preview ? <img className="mx-auto max-h-[50dvh] max-w-full rounded-lg object-contain" src={preview} alt={editing === 'sheet' ? '表情包编号拼图' : '表情包原图'} />
            : !dialogError && <div role="status" className="py-6 text-center text-sm text-muted-foreground">正在加载预览…</div>}
          {editing && editing !== 'sheet' && data && <>
            <div className="flex gap-2">
              <Input value={label} maxLength={24} aria-label="用途标签" onChange={e => setLabel(e.target.value)} />
              <Button disabled={pending || !label.trim() || label === editing.label}
                onClick={() => void update({ action: 'rename', ref: editing.ref, label: label.trim() })}>保存 QQ 备注</Button>
            </div>
            <div className="flex flex-wrap gap-2">
              {numbers.map(n => <Button key={n} size="sm" disabled={pending} variant={editing.slot === n ? 'default' : 'outline'}
                onClick={() => void update({ action: 'pin', ref: editing.ref, slot: editing.slot === n ? null : n })}>
                {editing.slot === n ? '取消固定' : '固定 ' + n}</Button>)}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
              <span className="text-xs text-muted-foreground">{removing ? '将从此 QQ 账号的收藏中删除。' : new Date(editing.added).toLocaleString('zh-CN')}</span>
              <Button variant={removing ? 'destructive' : 'outline'} size="sm" disabled={pending}
                onClick={() => removing ? void update({ action: 'remove', ref: editing.ref, confirmQQ: true }) : setRemoving(true)}>
                <Trash2 />{removing ? '确认从 QQ 删除' : '移除收藏'}</Button>
            </div>
          </>}
        </DialogContent>
      </Dialog>
    </div>
  );
}
