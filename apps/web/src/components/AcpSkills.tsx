'use client';

import { useCallback, useRef, useState } from 'react';
import type { AcpSkillsResponse } from '@susuro/contracts';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { apiFetch } from '@/lib/api';
import { getApiCacheScope } from '@/lib/api-cache';
import { useConnectionState } from '@/lib/connection';
import { useCachedApiState } from '@/lib/use-cached-api-state';
import { useLiveSync } from '@/lib/use-live-sync';

const ACP_SKILLS_API = '/api/config/acp/skills';

function AcpSkillsContent() {
  const [settings, setSettings] = useCachedApiState<AcpSkillsResponse>(ACP_SKILLS_API);
  const [edits, setEdits] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [loadError, setLoadError] = useState('');
  const [saveError, setSaveError] = useState('');
  const saving = useRef(false);

  const load = useCallback(async () => {
    const scope = getApiCacheScope();
    if (!scope || saving.current) return;
    try {
      await apiFetch<AcpSkillsResponse>(ACP_SKILLS_API);
      if (scope === getApiCacheScope()) setLoadError('');
    } catch {
      if (scope === getApiCacheScope()) setLoadError('无法读取全局 Skills。');
    }
  }, []);

  useLiveSync(load, { eventTypes: ['config', 'runtime'], intervalMs: 15_000 });

  const enabled = new Set(settings?.enabled);
  const active = new Set(settings?.active);
  const changed = settings?.skills.some(skill => Object.hasOwn(edits, skill.id) && edits[skill.id] !== enabled.has(skill.id));

  const save = async () => {
    const scope = getApiCacheScope();
    if (!scope || !settings?.supported || !changed || saving.current) return;
    for (const { id } of settings.skills) {
      if (edits[id] === true) enabled.add(id);
      if (edits[id] === false) enabled.delete(id);
    }
    saving.current = true;
    setBusy(true);
    setSaveError('');
    setNotice('');
    try {
      const result = await apiFetch<AcpSkillsResponse>(ACP_SKILLS_API, {
        method: 'PUT',
        body: JSON.stringify({ enabled: [...enabled] }),
      });
      if (scope !== getApiCacheScope()) return;
      setSettings(result);
      setEdits({});
      setNotice('全局 Skills 已保存。');
    } catch (error) {
      if (scope === getApiCacheScope()) setSaveError(error instanceof Error ? error.message : '保存全局 Skills 失败。');
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle>Skills</CardTitle>
          {settings?.runtime.pendingRestart ? <Badge className="status-badge-warn">等待 ACP 重载</Badge> : null}
        </div>
        <CardDescription>启用的全局 Skill 会应用于 Susuro 的群聊和私聊。</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {loadError || saveError ? (
          <Alert variant="destructive">
            <AlertDescription className="flex flex-wrap items-center gap-2">
              {saveError || loadError}
              {loadError ? <Button type="button" variant="outline" size="sm" onClick={() => void load()}>重试</Button> : null}
            </AlertDescription>
          </Alert>
        ) : null}
        {notice ? <p role="status" className="text-sm text-muted-foreground">{notice}</p> : null}
        {!settings ? !loadError ? <Skeleton className="h-16 w-full" role="status" aria-label="正在加载 Skills" /> : null
          : !settings.supported ? <p className="text-sm text-muted-foreground">当前 ACP 引擎的 Skills 由该引擎管理。</p>
            : settings.skills.length === 0 ? <p className="text-sm text-muted-foreground">暂无可用 Skill。</p>
              : (
                <ul className="divide-y rounded-lg border">
                  {settings.skills.map(skill => (
                    <li key={skill.id} className="flex items-center justify-between gap-4 p-3">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">{skill.name}</span>
                          {active.has(skill.id) ? <Badge className="status-badge-ok">已加载</Badge>
                            : enabled.has(skill.id) ? <Badge variant="outline">已启用</Badge> : null}
                        </div>
                        <p className="text-sm text-muted-foreground">{skill.description}</p>
                      </div>
                      <Switch
                        aria-label={`全局启用 ${skill.name}`}
                        checked={Object.hasOwn(edits, skill.id) ? edits[skill.id] === true : enabled.has(skill.id)}
                        disabled={busy}
                        onCheckedChange={checked => {
                          setNotice('');
                          setEdits(previous => ({ ...previous, [skill.id]: checked }));
                        }}
                      />
                    </li>
                  ))}
                </ul>
              )}
        {settings?.supported && settings.skills.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" disabled={busy || !changed} onClick={() => void save()}>保存全局 Skills</Button>
            {changed ? <Button type="button" variant="ghost" disabled={busy} onClick={() => setEdits({})}>放弃更改</Button> : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

export function AcpSkills() {
  const { version } = useConnectionState();
  return <AcpSkillsContent key={version} />;
}
