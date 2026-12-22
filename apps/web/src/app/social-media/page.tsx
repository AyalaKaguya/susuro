'use client';

import { Suspense, useRef, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { ChevronDown, ExternalLink, Link2, RefreshCw, Trash2 } from 'lucide-react';
import type { SocialPlatform, SocialRecord, SocialSettings } from '@susuro/contracts';
import { NumberField, SelectField } from '@/components/ConfigFields';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { apiFetch } from '@/lib/api';
import { useLiveSync } from '@/lib/use-live-sync';
import { useConnectionState } from '@/lib/connection';

const endpoint = '/api/social-media';
type Scope = { id: string; label: string };
type Response = { config: SocialSettings; scopes: Scope[]; records: SocialRecord[]; enabled: boolean };
const names = { bilibili: '哔哩哔哩', wechat: '微信公众号', generic: '通用网页' };
const modes = [
  { value: 'off', label: '关闭' }, { value: 'identify', label: '仅识别' },
  { value: 'manual', label: '按需读取' }, { value: 'prefetch', label: '自动预取' },
] as const;
const statuses = { ready: '已读取', identified: '已识别', pending: '读取中', failed: '读取失败', restricted: '访问受限' };

function RecordRow({ item, disabled, read }: { item: SocialRecord; disabled: boolean; read: () => void }) {
  const url = item.resolvedUrl || item.url;
  return (
    <details className="group min-w-0 py-3 text-sm">
      <summary className="flex cursor-pointer list-none items-center gap-2">
        <Badge variant="outline">{names[item.platform]}</Badge>
        <span className="min-w-0 flex-1 truncate font-medium">{item.title || url}</span>
        <span className="hidden text-xs text-muted-foreground sm:inline">{new Date(item.createdAt).toLocaleString('zh-CN')}</span>
        <Badge variant={item.status === 'failed' ? 'destructive' : 'secondary'}>{statuses[item.status]}</Badge>
        <ChevronDown className="size-4 shrink-0 transition-transform group-open:rotate-180" />
      </summary>
      <div className="mt-3 space-y-2 rounded-lg bg-muted/40 p-3 [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{item.source === 'test' ? '手动测试' : item.source === 'text' ? '文本链接' : '分享卡片'}</span>
          {item.author && <span>{item.author}</span>}
          {item.duration != null && <span>{Math.floor(item.duration / 60)} 分 {item.duration % 60} 秒</span>}
          {item.elapsedMs != null && <span>{item.elapsedMs} ms</span>}
          {item.cached && <span>命中缓存</span>}
        </div>
        <a className="text-primary underline underline-offset-4" href={url} target="_blank" rel="noreferrer">
          {url} <ExternalLink className="inline size-3" />
        </a>
        {url !== item.url && <p className="text-xs text-muted-foreground">原链接 {item.url}</p>}
        {item.reason && <p className="text-destructive">{item.reason}</p>}
        {item.description && <p>{item.description}</p>}
        {item.parts?.length ? <p>分 P · {item.parts.join(' / ')}</p> : null}
        {item.content && <p className="max-h-64 overflow-auto whitespace-pre-wrap">{item.content}</p>}
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">主 Agent 读取结果预览</summary>
          <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap">{JSON.stringify({
            link_ref: item.linkRef, platform: item.platform, status: item.status, url: item.url, resolvedUrl: item.resolvedUrl,
            title: item.title, description: item.description, author: item.author, duration: item.duration, parts: item.parts,
            content: item.content, reason: item.reason,
          }, null, 2)}</pre>
        </details>
        <Button size="sm" variant="outline" onClick={read} disabled={disabled || item.status === 'pending'}>
          <RefreshCw />{item.status === 'identified' ? '读取内容' : '重新读取'}
        </Button>
      </div>
    </details>
  );
}

function SocialPanel({ initialScope, messageId }: { initialScope: string; messageId: string }) {
  const [data, setData] = useState<Response | null>(null);
  const [scope, setScope] = useState(initialScope);
  const [draft, setDraft] = useState<SocialSettings | null>(null);
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [focus, setFocus] = useState<string[]>([]);
  const pendingImport = useRef(messageId);
  const request = useRef(0);
  const loading = useRef(false);

  const load = async (target = scope) => {
    if (loading.current) return;
    const id = ++request.current;
    try {
      const result = await apiFetch<Response>(endpoint + (target ? '?scope=' + encodeURIComponent(target) : ''));
      if (request.current !== id) return;
      const selected = target || result.scopes[0]?.id || '';
      setData(result);
      setScope(selected);
      if (pendingImport.current && selected && selected === initialScope) {
        const message = pendingImport.current;
        pendingImport.current = '';
        await run('read', { scope: selected, messageId: message });
      }
    } catch (cause) {
      if (request.current === id) setError(cause instanceof Error ? cause.message : '无法加载分享记录');
    }
  };
  useLiveSync(() => load(), { eventTypes: ['config', 'inbound'], intervalMs: 12000, minGapMs: 5000 });

  async function run(action: 'config' | 'read' | 'clear', payload: object) {
    if (loading.current) return;
    loading.current = true;
    ++request.current;
    setBusy(true);
    setError('');
    setNotice('');
    setConfirm(false);
    try {
      const result = await apiFetch<SocialSettings | { records: SocialRecord[] } | { ok: true }>(endpoint + '/' + action, {
        method: action === 'config' ? 'PUT' : 'POST', body: JSON.stringify(payload), timeoutMs: 40_000,
      });
      if ('records' in result) {
        const refs = result.records.map(r => r.linkRef);
        setFocus(refs);
        setData(old => old && ({ ...old, records: [...result.records, ...old.records.filter(r => !refs.includes(r.linkRef))] }));
        setNotice(refs.length ? '已将选中的链接置顶，展开记录可查看详情。' : '该消息没有可解析的链接，或对应平台未启用。');
      } else if ('platforms' in result) {
        setData(old => old && ({ ...old, config: result }));
        setDraft(null);
        setNotice('平台设置已保存。');
      } else {
        setFocus([]);
        setNotice('已清理当前会话。');
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作失败');
    } finally {
      loading.current = false;
      setBusy(false);
    }
    await load('scope' in payload ? String(payload.scope) : scope);
  }

  const settings = draft ?? data?.config;
  const patch = (values: Partial<SocialSettings>) => settings && setDraft({ ...settings, ...values });
  if (!data || !settings) return <div className="space-y-3 text-sm">
    <p>{error || '正在加载社交媒体设置…'}</p>
    {error && <Button onClick={() => void load('')}>返回默认会话</Button>}
  </div>;
  const scopes = data.scopes;
  const active = scopes.find(item => item.id === scope);
  const records = [...data.records].sort((a, b) => Number(focus.includes(b.linkRef)) - Number(focus.includes(a.linkRef)));
  const limits = [
    ['max_chars', '正文上限（字）', 500, 20000], ['timeout_ms', '读取超时（毫秒）', 1000, 30000],
    ['cache_hours', '缓存时长（小时）', 1, 168], ['concurrency', '并发读取数', 1, 6],
  ] as const;
  const invalid = limits.find(([key, , min, max]) => settings[key] < min || settings[key] > max);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold">社交媒体增强</h1>
        <div className="flex gap-2">
          {draft && <Button variant="ghost" disabled={busy} onClick={() => setDraft(null)}>放弃更改</Button>}
          <Button disabled={!draft || busy || !!invalid} onClick={() => void run('config', settings)}>保存设置</Button>
        </div>
      </div>
      {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
      {notice && !draft && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
      <fieldset disabled={busy} className="min-w-0">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><Link2 className="size-4" />分享解析</CardTitle>
            <CardDescription>按需读取由主 Agent 发起，自动预取会在消息通过检查后访问网站。已开启记忆摄取的会话会归档成功读取的分享资料。</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-3">
              {(Object.keys(names) as SocialPlatform[]).map(platform =>
                <SelectField key={platform} label={names[platform]} options={modes} value={settings.platforms[platform]}
                  onChange={mode => patch({ platforms: { ...settings.platforms, [platform]: mode } })} />
              )}
            </div>
            <details>
              <summary className="cursor-pointer text-sm text-muted-foreground">读取与缓存限制</summary>
              <div className="mt-3 grid grid-cols-2 gap-3">
                {limits.map(([key, label, min, max]) =>
                  <NumberField key={key} label={label} value={settings[key]} min={min} max={max}
                    onChange={value => patch({ [key]: value })} />
                )}
              </div>
            </details>
            {invalid && <p className="text-sm text-destructive">{invalid[1]}的范围为 {invalid[2]}～{invalid[3]}</p>}
          </CardContent>
        </Card>
      </fieldset>
      <Card>
        <CardHeader className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <CardTitle>解析记录与测试</CardTitle>
            <CardDescription>粘贴网址进行测试不会写入聊天上下文和长期记忆。</CardDescription>
          </div>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void load()}><RefreshCw />刷新</Button>
        </CardHeader>
        <CardContent className="space-y-4">
          {!active ? <p className="text-sm text-muted-foreground">暂无可用会话。</p> : <>
            <div className="flex flex-wrap items-center gap-3">
              <Badge variant={data.enabled ? 'secondary' : 'outline'}>{data.enabled ? '当前会话已开启' : '当前会话未开启'}</Badge>
              <Link className="text-sm text-primary underline-offset-4 hover:underline"
                href={`/firewall/social_media?scope=${encodeURIComponent(scope)}`}>前往防火墙 06 设置会话范围</Link>
            </div>
            <fieldset disabled={busy} className="flex min-w-0 flex-wrap items-end gap-3">
              <div className="w-full sm:w-52">
                <SelectField label="当前会话" value={scope} options={scopes.map(s => ({ value: s.id, label: s.label }))}
                  onChange={next => {
                    ++request.current;
                    setConfirm(false); setFocus([]); setError(''); setNotice(''); setScope(next);
                    setData({ ...data, enabled: false, records: [] });
                    void load(next);
                  }} />
              </div>
              <form className="flex min-w-0 flex-1 gap-2" onSubmit={event => {
                event.preventDefault();
                if (url.trim()) void run('read', { scope, url: url.trim(), refresh: true });
              }}>
                <Input aria-label="测试链接" type="url" required placeholder="粘贴公开 HTTPS 链接" value={url} onChange={e => setUrl(e.target.value)} />
                <Button type="submit" disabled={!data.enabled || !!draft || !url.trim()}>解析链接</Button>
              </form>
            </fieldset>
            {draft && <p className="text-sm text-muted-foreground">请先保存设置，再测试新规则。</p>}
            <div className="divide-y">
              {!records.length && <p className="py-4 text-sm text-muted-foreground">暂无解析记录。可粘贴网址，或从「消息源」选择一条分享。</p>}
              {records.map(item => <RecordRow key={item.linkRef} item={item}
                disabled={busy || !!draft || settings.platforms[item.platform] === 'identify'}
                read={() => void run('read', { scope, linkRef: item.linkRef, refresh: item.status !== 'identified' })} />)}
            </div>
            <div className="flex flex-wrap gap-2 border-t pt-3">
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setConfirm(true)}>
                <Trash2 />清理链接缓存
              </Button>
            </div>
            {confirm && <Alert><AlertDescription className="flex flex-wrap items-center gap-2">
              确认清理「{active.label}」的链接缓存和解析记录？已归档的记忆会保留。
              <Button size="sm" variant="destructive" disabled={busy} onClick={() => void run('clear', { scope, target: 'links' })}>确认清理</Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>取消</Button>
            </AlertDescription></Alert>}
          </>}
        </CardContent>
      </Card>
    </div>
  );
}

function SocialPageClient() {
  const params = useSearchParams();
  const { version } = useConnectionState();
  const scope = params.get('scope') ?? '';
  const message = params.get('messageId') ?? '';
  return <SocialPanel key={JSON.stringify([version, scope, message])} initialScope={scope} messageId={message} />;
}

export default function SocialPage() {
  return <Suspense fallback={<p>正在加载社交媒体设置…</p>}><SocialPageClient /></Suspense>;
}
