'use client';

import { useRef, useState } from 'react';
import type { BrowserSettings as Settings } from '@susuro/contracts';
import { Globe2, Trash2 } from 'lucide-react';
import { SelectField, SwitchField } from '@/components/ConfigFields';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { apiFetch } from '@/lib/api';
import { useLiveSync } from '@/lib/use-live-sync';
import { useConnectionState } from '@/lib/connection';

type Scope = { id: string; label: string };
type Status = { config: Settings; available: boolean; scopes: Scope[] };

function ScopeAccess({ scopes, values, change }: {
  scopes: Scope[]; values: string[]; change: (values: string[]) => void;
}) {
  const wildcard = (id: string) => id.startsWith('private:') ? 'private:*' : '*';
  const choices = [{ id: '*', label: '全部群聊' }, { id: 'private:*', label: '全部私聊' }, ...scopes];
  function toggle(id: string) {
    const all = wildcard(id);
    const next = new Set(values);
    if (id === all) {
      for (const item of values) if (wildcard(item) === all) next.delete(item);
      if (!values.includes(all)) next.add(all);
    } else {
      if (next.delete(all)) for (const scope of scopes) if (wildcard(scope.id) === all) next.add(scope.id);
      if (!next.delete(id)) next.add(id);
    }
    change([...next]);
  }
  return <div className="flex flex-wrap gap-2">
    {choices.map(item => {
      const selected = values.includes(item.id) || values.includes(wildcard(item.id));
      return (
        <Button key={item.id} type="button" size="sm" className="max-w-full"
          variant={selected ? 'default' : 'outline'} aria-pressed={selected} onClick={() => toggle(item.id)}>
          <span className="truncate">{item.label}</span>
        </Button>
      );
    })}
  </div>;
}

function BrowserPanel() {
  const [data, setData] = useState<Status>();
  const [draft, setDraft] = useState<Settings>();
  const [scope, setScope] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const generation = useRef(0);

  useLiveSync(async () => {
    if (busy) return;
    const id = ++generation.current;
    try {
      const status = await apiFetch<Status>('/api/browser');
      if (id === generation.current) setData(status);
    } catch {
      if (id === generation.current) setError('无法读取浏览器设置');
    }
  }, { eventTypes: ['config'], intervalMs: 30000 });

  const current = data?.scopes.find(item => item.id === scope) ?? data?.scopes[0];
  const settings = draft ?? data?.config;
  async function update(clear: boolean) {
    if (busy) return;
    ++generation.current;
    setBusy(true);
    setError('');
    setNotice('');
    setConfirm(false);
    try {
      if (clear && current) {
        await apiFetch('/api/browser/clear', { method: 'POST', body: JSON.stringify({ scope: current.id }), timeoutMs: 30000 });
        setNotice('已清理当前会话的浏览器状态。');
      } else if (draft) {
        const config = await apiFetch<Settings>('/api/browser/config', { method: 'PUT', body: JSON.stringify(draft) });
        setData(old => old && { ...old, config });
        setDraft(undefined);
        setNotice('浏览器设置已保存。');
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作失败');
    } finally {
      setBusy(false);
    }
  }

  return <Card id="browser">
    <CardHeader>
      <CardTitle className="flex flex-wrap items-center gap-2">
        <Globe2 className="size-4" />主 Agent 浏览器
        {data && <Badge variant="secondary">{data.available ? 'Chrome 已安装' : '未检测到 Chrome'}</Badge>}
      </CardTitle>
      <CardDescription>
        Codex 通过苏苏洛的只读浏览器工具打开公开 HTTPS 网页、跟随链接、续读和回退。仅有网页读取权限的成员可用。
      </CardDescription>
    </CardHeader>
    <CardContent className="space-y-4">
      {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
      {settings && data ? <fieldset disabled={busy} className="space-y-4">
        <SwitchField label="启用只读浏览器" checked={settings.enabled} onChange={enabled => setDraft({ ...settings, enabled })} />
        <ScopeAccess scopes={data.scopes} values={settings.allowed_scopes}
          change={allowed_scopes => setDraft({ ...settings, allowed_scopes })} />
        <p className="text-sm text-muted-foreground">
          同群共用浏览记录，每个群和私聊单独保存页面快照、历史和站点本地存储。重启后可续读，不携带登录凭据。
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={!draft} onClick={() => void update(false)}>保存浏览器设置</Button>
          {draft && <Button variant="ghost" onClick={() => setDraft(undefined)}>放弃更改</Button>}
          {!draft && notice && <span role="status" className="text-sm text-muted-foreground">{notice}</span>}
        </div>
        {current && <div className="flex flex-wrap items-end gap-2 border-t pt-4">
          <div className="w-52">
            <SelectField label="清理指定会话" value={current.id} options={data.scopes.map(s => ({ value: s.id, label: s.label }))}
              onChange={id => { setScope(id); setConfirm(false); }} />
          </div>
          <Button variant="outline" onClick={() => setConfirm(true)}><Trash2 />清理浏览器状态</Button>
          {confirm && <Alert><AlertDescription className="flex flex-wrap items-center gap-2">
            确认清理「{current.label}」的浏览记录和站点数据？
            <Button size="sm" variant="destructive" onClick={() => void update(true)}>确认清理</Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>取消</Button>
          </AlertDescription></Alert>}
        </div>}
      </fieldset> : !error && <p className="text-sm text-muted-foreground">正在读取浏览器设置…</p>}
    </CardContent>
  </Card>;
}

export function BrowserSettings() {
  const { version } = useConnectionState();
  return <BrowserPanel key={version} />;
}
