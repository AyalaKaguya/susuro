'use client';

import { useCallback, useId, useRef, useState } from 'react';
import type { AcpConfigStatusResponse, AcpModelConfig } from '@susuro/contracts';
import { RotateCw } from 'lucide-react';
import { NumberField, SelectField, TextField } from '@/components/ConfigFields';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { apiFetch } from '@/lib/api';
import { useConnectionState } from '@/lib/connection';
import { useCachedApiState } from '@/lib/use-cached-api-state';
import { useLiveSync } from '@/lib/use-live-sync';

const ACP_CONFIG_API = '/api/config/acp';
const RUNTIME_META = {
  idle: { label: '等待会话', style: 'status-badge-warn' },
  starting: { label: '正在启动', style: 'status-badge-warn' },
  ready: { label: '运行中', style: 'status-badge-ok' },
  error: { label: '启动失败', style: 'status-badge-danger' },
};
const REASONING_OPTIONS = [
  { value: '', label: '由 Codex 决定' },
  ...(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'ultra'] as const).map(value => ({ value, label: value })),
] as const;

type AcpCredential = NonNullable<AcpConfigStatusResponse['credential']>;
const CREDENTIAL_SOURCE: Record<AcpCredential['source'], string> = {
  managed: '隔离存储',
  codex: 'Codex 原生配置',
  env: '环境变量',
  none: '未配置 API Key',
};

function AcpCredentialEditor({ credential, busy, changed, onSave }: {
  readonly credential: AcpCredential;
  readonly busy: boolean;
  readonly changed: boolean;
  readonly onSave: (key: string | null) => Promise<boolean>;
}) {
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [confirmRemoval, setConfirmRemoval] = useState(false);

  return (
    <section className="space-y-3 border-t pt-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium">ACP API Key</h3>
        <Badge variant={credential.configured ? 'secondary' : 'outline'}>
          {CREDENTIAL_SOURCE[credential.source]}{credential.lastFour ? ` · ••••${credential.lastFour}` : ''}
        </Badge>
      </div>
      <p className="break-all text-sm text-muted-foreground">
        {credential.providerId} · {credential.baseUrl}
      </p>
      {changed ? <p className="text-sm text-muted-foreground">请先保存 ACP 模型配置，再更新密钥。</p> : null}
      <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
        event.preventDefault();
        const field = input.current;
        const key = field?.value.trim();
        if (!field || !key || busy || changed) return;
        void onSave(key).then(saved => {
          if (saved && input.current === field) field.value = '';
        });
      }}>
        <div className="min-w-44 flex-1 space-y-1.5">
          <Label htmlFor={inputId}>新 API Key（仅写入）</Label>
          <Input id={inputId} ref={input} type="password" autoComplete="new-password"
            placeholder="粘贴当前 ACP Provider 的密钥" required disabled={busy || changed} />
        </div>
        <Button type="submit" disabled={busy || changed}>保存 ACP API Key</Button>
        {credential.source === 'managed' && !confirmRemoval ? (
          <Button type="button" variant="ghost" disabled={busy || changed} onClick={() => setConfirmRemoval(true)}>
            移除托管密钥
          </Button>
        ) : null}
      </form>
      {credential.source === 'managed' && confirmRemoval && !changed ? (
        <div role="group" aria-label="移除 ACP 托管密钥" className="flex flex-wrap items-center gap-2">
          <span className="text-sm">移除 {credential.providerId} 的托管密钥？</span>
          <Button type="button" variant="destructive" size="sm" disabled={busy} onClick={() => {
            void onSave(null).then(saved => { if (saved) setConfirmRemoval(false); });
          }}>确认移除</Button>
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setConfirmRemoval(false)}>取消</Button>
        </div>
      ) : null}
    </section>
  );
}

function editableSettings(config: AcpModelConfig) {
  return {
    model: config.model,
    model_provider: config.model_provider,
    reasoning_effort: config.reasoning_effort,
    model_context_window: config.model_context_window,
    model_auto_compact_token_limit: config.model_auto_compact_token_limit,
    openai_base_url: config.openai_base_url,
    chatgpt_base_url: config.chatgpt_base_url,
  };
}

type AcpModelDraft = ReturnType<typeof editableSettings>;

function normalize(draft: AcpModelDraft): AcpModelDraft {
  const trim = (value: string | undefined) => value?.trim() || undefined;
  return {
    ...draft,
    model: trim(draft.model),
    model_provider: trim(draft.model_provider),
    openai_base_url: trim(draft.openai_base_url),
    chatgpt_base_url: trim(draft.chatgpt_base_url),
  };
}

function AcpModelSettingsContent({ customAgent }: { readonly customAgent: boolean }) {
  const [status, setStatus] = useCachedApiState<AcpConfigStatusResponse>(ACP_CONFIG_API);
  const [draft, setDraft] = useState<AcpModelDraft | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const updating = useRef(false);
  const requestId = useRef(0);

  const load = useCallback(async () => {
    if (updating.current) return;
    const current = ++requestId.current;
    try {
      await apiFetch<AcpConfigStatusResponse>(ACP_CONFIG_API);
      if (current === requestId.current) {
        setLoadError(null);
      }
    } catch {
      if (current === requestId.current) setLoadError('无法读取 ACP 模型配置');
    }
  }, []);

  useLiveSync(load, { eventTypes: ['config', 'runtime'], intervalMs: 10_000 });

  const runUpdate = async (action: () => Promise<AcpConfigStatusResponse>, saved: string, onSuccess?: () => void) => {
    if (updating.current) return false;
    updating.current = true;
    ++requestId.current;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await action();
      setStatus(result);
      onSuccess?.();
      setNotice(result.runtime.pendingRestart ? `${saved}当前任务结束后重载。` : saved);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'ACP 操作失败');
      return false;
    } finally {
      updating.current = false;
      setBusy(false);
    }
  };
  const saveModel = () => draft && runUpdate(
    () => apiFetch<AcpConfigStatusResponse>(ACP_CONFIG_API, { method: 'PUT', body: JSON.stringify(normalize(draft)) }),
    '已保存到 Codex 配置文件。',
    () => setDraft(null),
  );
  const reload = () => runUpdate(
    () => apiFetch<AcpConfigStatusResponse>(`${ACP_CONFIG_API}/reload`, { method: 'POST' }),
    '已提交 ACP 重载。',
  );

  const config = status ? editableSettings(status.config) : undefined;
  const values = draft ?? config;
  const changed = draft !== null && JSON.stringify(normalize(draft)) !== JSON.stringify(config);
  const update = (patch: Partial<AcpModelDraft>) => {
    if (config) setDraft(previous => ({ ...(previous ?? config), ...patch }));
  };
  const runtime = status?.runtime;
  const running = runtime && RUNTIME_META[runtime.state];
  const effective = status?.effective;
  const credential = status?.credential;

  const saveCredential = (key: string | null) => {
    if (!credential || changed) return Promise.resolve(false);
    return runUpdate(
      () => apiFetch<AcpConfigStatusResponse>(`${ACP_CONFIG_API}/credential`, {
        method: 'PUT',
        body: JSON.stringify({ providerId: credential.providerId, baseUrl: credential.baseUrl, key }),
      }),
      key === null ? 'ACP 托管密钥已移除。' : 'ACP API Key 已保存到隔离存储。',
    );
  };

  return (
    <Card>
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle>ACP 模型与 Provider</CardTitle>
          {running ? <Badge className={running.style}>{running.label}</Badge> : null}
          {runtime?.pendingRestart ? <Badge className="status-badge-warn">等待空闲重载</Badge> : null}
          {runtime && runtime.activeTurns > 0 ? <Badge variant="outline">{runtime.activeTurns} 个活跃任务</Badge> : null}
        </div>
        <Button type="button" variant="outline" disabled={busy || !status} onClick={() => void reload()}>
          <RotateCw aria-hidden="true" /> 重载 ACP
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        {error || loadError ? (
          <Alert variant="destructive">
            <AlertDescription className="flex flex-wrap items-center gap-2">
              {error ?? loadError}
              {loadError ? <Button type="button" size="sm" variant="outline" onClick={() => void load()}>重试</Button> : null}
            </AlertDescription>
          </Alert>
        ) : null}
        {notice ? <Alert role="status"><AlertDescription>{notice}</AlertDescription></Alert> : null}

        {status && effective && values ? (
          <>
            {customAgent ? <p className="text-sm text-muted-foreground">当前使用自定义 ACP 引擎。模型由该引擎配置。</p> : (
              <>
                <dl className="grid gap-3 text-sm sm:grid-cols-2">
                  <div>
                    <dt className="text-muted-foreground">Codex 配置</dt>
                    <dd className="break-all"><code>{status.sourceConfig}</code></dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Codex 源认证文件</dt>
                    <dd className="break-all"><code>{status.sourceAuth}</code></dd>
                  </div>
                  {status.runtimeAuth ? (
                    <div className="sm:col-span-2">
                      <dt className="text-muted-foreground">隔离登录文件</dt>
                      <dd className="break-all"><code>{status.runtimeAuth}</code></dd>
                    </div>
                  ) : null}
                  <div>
                    <dt className="text-muted-foreground">当前进程</dt>
                    <dd>{runtime?.active ? [runtime.active.model, runtime.active.model_provider, runtime.active.reasoning_effort].filter(Boolean).join(' · ') : '尚未启动'}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">已保存的有效配置</dt>
                    <dd>{[effective.model, effective.model_provider, effective.reasoning_effort].filter(Boolean).join(' · ') || '由 Codex 决定'}</dd>
                  </div>
                </dl>
                <fieldset disabled={busy} className="grid gap-3 border-t pt-4 sm:grid-cols-2 lg:grid-cols-3">
                  <TextField label="模型" value={values.model ?? ''} placeholder={effective.model} onChange={model => update({ model })} />
                  <TextField label="Provider ID" value={values.model_provider ?? ''} placeholder={effective.model_provider} onChange={model_provider => update({ model_provider })} />
                  <SelectField
                    label="推理档位" options={REASONING_OPTIONS} value={values.reasoning_effort ?? ''}
                    onChange={value => update({ reasoning_effort: value || undefined })}
                  />
                  <NumberField
                    label="上下文窗口（tokens）" min={1} allowEmpty value={values.model_context_window}
                    onChange={model_context_window => update({ model_context_window })}
                  />
                  <NumberField
                    label="自动压缩阈值（tokens）" min={1} allowEmpty value={values.model_auto_compact_token_limit}
                    onChange={model_auto_compact_token_limit => update({ model_auto_compact_token_limit })}
                  />
                  <TextField label="OpenAI Base URL" value={values.openai_base_url ?? ''} placeholder={effective.openai_base_url} onChange={openai_base_url => update({ openai_base_url })} />
                  <TextField label="ChatGPT Base URL" value={values.chatgpt_base_url ?? ''} placeholder={effective.chatgpt_base_url} onChange={chatgpt_base_url => update({ chatgpt_base_url })} />
                </fieldset>
                {Object.keys(effective.model_providers).length > 0 ? (
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="text-muted-foreground">Codex 文件中的 Provider</span>
                    {Object.entries(effective.model_providers).map(([id, provider]) => (
                      <Badge key={id} variant="outline">{provider.name} · {id}</Badge>
                    ))}
                  </div>
                ) : null}
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" disabled={busy || !changed} onClick={() => void saveModel()}>保存 ACP 模型配置</Button>
                  {changed ? <Button type="button" variant="ghost" disabled={busy} onClick={() => setDraft(null)}>放弃更改</Button> : null}
                </div>
                {credential ? (
                  <AcpCredentialEditor key={JSON.stringify([credential.providerId, credential.baseUrl])}
                    credential={credential} busy={busy} changed={changed} onSave={saveCredential} />
                ) : (
                  <p className="border-t pt-4 text-sm text-muted-foreground">当前 ACP Provider 的认证通过 Codex 配置管理。</p>
                )}
              </>
            )}
          </>
        ) : !loadError ? <p className="text-sm text-muted-foreground">正在读取 ACP 模型配置…</p> : null}
      </CardContent>
    </Card>
  );
}

export function AcpModelSettings({ customAgent }: { readonly customAgent: boolean }) {
  const { version } = useConnectionState();
  return <AcpModelSettingsContent key={version} customAgent={customAgent} />;
}
