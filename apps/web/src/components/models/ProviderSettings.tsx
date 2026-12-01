'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type {
  GatewayModelCredentialStatus,
  GatewayModelProvider,
  GatewayProviderTestResponse,
} from '@susuro/contracts';
import { Loader2, PlugZap, Plus, Trash2 } from 'lucide-react';
import { SelectField, TextField } from '@/components/ConfigFields';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { apiFetch } from '@/lib/api';

const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;
const RESERVED_IDS = new Set(['constructor', 'prototype']);
const CREDENTIAL_LABELS: Record<GatewayModelCredentialStatus['source'], string> = {
  managed: '隔离存储',
  env: '环境变量',
  none: '未配置',
};

export function ProviderSettings({
  providers,
  savedProviders,
  usedProviderIds,
  credentials,
  discoveredModels,
  busy,
  onChange,
  onCredential,
  onModelsDiscovered,
}: {
  readonly providers: Readonly<Record<string, GatewayModelProvider>>;
  readonly savedProviders: Readonly<Record<string, GatewayModelProvider>>;
  readonly usedProviderIds: ReadonlySet<string>;
  readonly credentials: Readonly<Record<string, GatewayModelCredentialStatus>>;
  readonly discoveredModels: Readonly<Record<string, readonly string[]>>;
  readonly busy: boolean;
  readonly onChange: (providers: Record<string, GatewayModelProvider>) => void;
  readonly onCredential: (providerId: string, key: string | null) => Promise<boolean>;
  readonly onModelsDiscovered: (providerId: string, models: readonly string[]) => void;
}) {
  const [selected, setSelected] = useState('');
  const [adding, setAdding] = useState(false);
  const [nextId, setNextId] = useState('');
  const [removeCredential, setRemoveCredential] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<GatewayProviderTestResponse | null>(null);
  const secretInput = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const ids = Object.keys(providers).sort();
  const savedIds = Object.keys(savedProviders).sort();
  const providerId = Object.hasOwn(providers, selected) ? selected : ids[0] ?? '';
  const provider = providerId ? providers[providerId] : undefined;
  const savedProvider = Object.hasOwn(savedProviders, providerId) ? savedProviders[providerId] : undefined;
  const hasSavedEndpoint = Boolean(
    savedProvider
    && provider
    && savedProvider.base_url === provider.base_url.trim()
    && savedProvider.env_key === (provider.env_key?.trim() || undefined),
  );
  const credential = hasSavedEndpoint && Object.hasOwn(credentials, providerId) ? credentials[providerId] : undefined;
  const trimmedId = nextId.trim();
  const canAdd = ID_PATTERN.test(trimmedId) && !Object.hasOwn(providers, trimmedId) && !RESERVED_IDS.has(trimmedId);
  const inUse = usedProviderIds.has(providerId);
  const cachedModels = providerId ? discoveredModels[providerId] : undefined;

  useEffect(() => {
    setRemoveCredential(false);
    setTestResult(null);
  }, [providerId, hasSavedEndpoint]);

  const selectProvider = (id: string) => {
    setSelected(id);
    setRemoveCredential(false);
    setTestResult(null);
    if (secretInput.current) secretInput.current.value = '';
  };

  const addProvider = () => {
    if (!canAdd) return;
    onChange({ ...providers, [trimmedId]: { name: trimmedId, base_url: '' } });
    selectProvider(trimmedId);
    setAdding(false);
    setNextId('');
  };

  const changeProvider = (patch: Partial<GatewayModelProvider>) => {
    if (provider) onChange({ ...providers, [providerId]: { ...provider, ...patch } });
  };

  const removeProvider = () => {
    const next = { ...providers };
    delete next[providerId];
    onChange(next);
    selectProvider('');
  };

  const saveCredential = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const input = secretInput.current;
    if (!input) return;
    const key = input.value.trim();
    if (key && await onCredential(providerId, key) && secretInput.current === input) input.value = '';
  };

  const runProbe = async () => {
    if (!providerId || !hasSavedEndpoint || testing) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await apiFetch<GatewayProviderTestResponse>(
        `/api/models/providers/${encodeURIComponent(providerId)}/test`,
        { method: 'POST', body: '{}' },
      );
      setTestResult(res);
      if (res.ok && res.models.length > 0) {
        onModelsDiscovered(providerId, res.models);
      }
    } catch (error) {
      setTestResult({
        ok: false,
        providerId,
        latencyMs: 0,
        models: [],
        error: error instanceof Error ? error.message : '探测请求失败',
      });
    } finally {
      setTesting(false);
    }
  };

  return (
    <Card>
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle>Provider 与 API Key</CardTitle>
        <Button type="button" variant="outline" disabled={busy} onClick={() => setAdding(!adding)}>
          <Plus aria-hidden="true" /> 添加 Provider
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        {savedIds.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/20 px-3 py-2">
            <span className="text-xs font-medium text-muted-foreground">已保存 Provider：</span>
            {savedIds.map(id => {
              const cred = credentials[id];
              const count = discoveredModels[id]?.length;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => selectProvider(id)}
                  className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs transition-colors ${
                    id === providerId
                      ? 'border-primary bg-primary/10 text-foreground'
                      : 'border-border bg-background text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <span>{savedProviders[id]?.name || id}</span>
                  <Badge variant={cred?.configured ? 'secondary' : 'outline'} className="h-4 px-1 text-[10px]">
                    {cred ? CREDENTIAL_LABELS[cred.source] : '未知'}
                  </Badge>
                  {count ? <span className="text-[10px] text-muted-foreground">{count} 模型</span> : null}
                </button>
              );
            })}
          </div>
        ) : null}

        {adding ? (
          <fieldset disabled={busy} className="flex flex-wrap items-end gap-2 rounded-lg border p-3">
            <div className="min-w-44 flex-1">
              <TextField label="Provider ID" placeholder="gateway-local" value={nextId} onChange={setNextId} />
              {trimmedId && !canAdd ? <p className="mt-1 text-xs text-destructive">使用尚未占用的 ID，最多 64 个字母、数字、连字符或下划线。</p> : null}
            </div>
            <Button type="button" disabled={!canAdd} onClick={addProvider}>添加到配置</Button>
          </fieldset>
        ) : null}

        {provider ? (
          <>
            <fieldset disabled={busy} className="space-y-4">
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-44 flex-1">
                  <SelectField
                    label="管理 Provider"
                    value={providerId}
                    options={ids.map(id => ({ value: id, label: providers[id]?.name ? `${providers[id].name} (${id})` : id }))}
                    onChange={selectProvider}
                  />
                </div>
                <Button
                  type="button"
                  variant="outline"
                  disabled={!hasSavedEndpoint || testing || busy}
                  onClick={() => void runProbe()}
                >
                  {testing ? <Loader2 className="animate-spin" aria-hidden="true" /> : <PlugZap aria-hidden="true" />}
                  测试连接并拉取模型
                </Button>
                <Button type="button" variant="ghost" disabled={inUse} onClick={removeProvider}>
                  <Trash2 aria-hidden="true" /> 移除 Provider
                </Button>
              </div>
              {inUse ? <p className="text-xs text-muted-foreground">移除前，请解除模型对该 Provider 的绑定。</p> : null}
              {!hasSavedEndpoint ? (
                <p className="text-xs text-muted-foreground">提示：修改 Name / Base URL 后请先保存网关配置或随 API Key 一起保存，再测试连通性。</p>
              ) : null}
              {testResult ? (
                <Alert variant={testResult.ok ? 'default' : 'destructive'}>
                  <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    {testResult.ok ? (
                      <span>
                        连通成功（{testResult.latencyMs} ms），发现 <strong>{testResult.models.length}</strong> 个可用模型，已在下方模型输入框提供下拉补全。
                      </span>
                    ) : (
                      <span>
                        连通失败（{testResult.latencyMs} ms）：{testResult.error ?? '未知错误'}
                      </span>
                    )}
                  </AlertDescription>
                </Alert>
              ) : null}
              {cachedModels && cachedModels.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <span>已拉取模型（前 8 项）：</span>
                  {cachedModels.slice(0, 8).map(m => (
                    <Badge key={m} variant="outline" className="font-mono text-[11px]">{m}</Badge>
                  ))}
                  {cachedModels.length > 8 ? <span>等 {cachedModels.length} 个</span> : null}
                </div>
              ) : null}
              <div className="grid gap-3 sm:grid-cols-3">
                <TextField label="名称" value={provider.name} onChange={name => changeProvider({ name })} />
                <TextField
                  label="Base URL"
                  value={provider.base_url}
                  placeholder="https://api.example.com/v1"
                  onChange={base_url => changeProvider({ base_url })}
                />
                <TextField
                  label="凭据环境变量（可选）"
                  value={provider.env_key ?? ''}
                  placeholder="SUSURO_GATEWAY_*"
                  onChange={env_key => changeProvider({ env_key: env_key || undefined })}
                />
              </div>
            </fieldset>

            <div className="space-y-3 border-t pt-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">API Key</span>
                {credential ? (
                  <Badge variant={credential.configured ? 'secondary' : 'outline'}>
                    {CREDENTIAL_LABELS[credential.source]}{credential.lastFour ? ` · ••••${credential.lastFour}` : ''}
                  </Badge>
                ) : <Badge variant="outline">未为此地址保存凭据</Badge>}
              </div>
              <form key={providerId} onSubmit={event => void saveCredential(event)} className="flex flex-wrap items-end gap-2">
                <div className="min-w-44 flex-1 space-y-1.5">
                  <Label htmlFor={inputId}>API Key（仅写入）</Label>
                  <Input id={inputId} ref={secretInput} type="password" autoComplete="new-password"
                    placeholder="粘贴此 Provider 的密钥" required disabled={busy} />
                </div>
                <Button type="submit" disabled={busy}>
                  {hasSavedEndpoint ? '保存 API Key' : '保存 Provider 和 API Key'}
                </Button>
                {credential?.source === 'managed' && !removeCredential ? (
                  <Button type="button" variant="ghost" disabled={busy} onClick={() => setRemoveCredential(true)}>
                    移除密钥
                  </Button>
                ) : null}
              </form>
              {credential?.source === 'managed' && removeCredential ? (
                <div className="flex flex-wrap items-center gap-2" role="group" aria-label="移除托管密钥">
                  <span className="text-sm">移除 {providerId} 的托管密钥</span>
                  <Button type="button" variant="destructive" size="sm" disabled={busy} onClick={() => {
                    setRemoveCredential(false);
                    void onCredential(providerId, null);
                  }}>确认移除</Button>
                  <Button type="button" variant="ghost" size="sm" onClick={() => setRemoveCredential(false)}>取消</Button>
                </div>
              ) : null}
            </div>
          </>
        ) : <p className="text-sm text-muted-foreground">添加 Provider 后，填写 Base URL 和 API Key。模型通过所选 Provider 使用对应的密钥。</p>}
      </CardContent>
    </Card>
  );
}
