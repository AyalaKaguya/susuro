'use client';

import { useCallback, useRef, useState } from 'react';
import type {
  GatewayModelConfig,
  GatewayModelSelection,
  GatewayModelSettingsResponse,
  GatewayReasoningEffort,
} from '@susuro/contracts';
import { SelectField, TextField } from '@/components/ConfigFields';
import { ProviderSettings } from '@/components/models/ProviderSettings';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ApiError, apiFetch } from '@/lib/api';
import { getApiCacheScope } from '@/lib/api-cache';
import { useConnectionState } from '@/lib/connection';
import { useCachedApiState } from '@/lib/use-cached-api-state';
import { useLiveSync } from '@/lib/use-live-sync';

const MODELS_API = '/api/models';
const MAIN_IMAGE_PROVIDER = '__acp__';

const ROLES = [
  { id: 'decision', name: 'Decision', purpose: '判断是否介入对话' },
  { id: 'bert', name: 'BERT', purpose: '防火墙语义匹配与记忆向量编码共用' },
  { id: 'memory', name: 'Memory', purpose: '记忆梳理、情景聚类与图谱抽取' },
  { id: 'vision', name: 'Vision', purpose: '异步提取聊天图片内容' },
] as const;

type ModelRole = (typeof ROLES)[number]['id'];

function configPayload(draft: GatewayModelConfig): string {
  const providers = Object.fromEntries(
    Object.entries(draft.providers ?? {}).map(([id, provider]) => {
      const name = provider.name.trim();
      const base_url = provider.base_url.trim();
      const env_key = provider.env_key?.trim() || undefined;
      const url = URL.parse(base_url);

      if (!name || name.length > 100) throw new Error(`请填写 Provider ${id} 的名称，最多 100 个字符。`);
      if (!url || base_url.length > 2048 || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || /[?#]/u.test(base_url)) {
        throw new Error(`Provider ${id} 的 Base URL 需要使用 HTTP(S)，且不包含凭据、查询参数或片段。`);
      }
      if (env_key && !/^SUSURO_GATEWAY_[A-Z0-9_]{1,48}$/u.test(env_key)) {
        throw new Error(`Provider ${id} 的凭据环境变量需要使用 SUSURO_GATEWAY_ 前缀。`);
      }

      return [id, { name, base_url, env_key }];
    }),
  );
  const models: Partial<Record<ModelRole, GatewayModelSelection>> = {};
  for (const role of ROLES) {
    const selection = draft[role.id];
    if (!selection) continue;
    const model = selection.model.trim();
    if (!Object.hasOwn(providers, selection.provider)) throw new Error(`请选择 ${role.name} 的 Provider。`);
    if (!/^[\w./:@-]{1,256}$/u.test(model)) throw new Error(`请填写有效的 ${role.name} 模型标识。`);
    models[role.id] = { ...selection, model };
  }
  const asrUrl = draft.asr?.base_url.trim();
  const tts = draft.tts;
  const imageGeneration = draft.image_generation;
  const imageModel = imageGeneration?.model.trim();
  if (imageGeneration && (!imageModel || !/^[\w./:@-]{1,256}$/u.test(imageModel)
    || (imageGeneration.provider && !Object.hasOwn(providers, imageGeneration.provider)))) {
    throw new Error('请填写有效的生图模型标识和 Provider。');
  }
  if (tts && (!tts.base_url.trim() || !tts.model.trim() || !tts.voice.trim())) {
    throw new Error('请填写语音合成服务地址、模型标识和音色名称。');
  }
  return JSON.stringify({
    ...models,
    ...(imageGeneration ? { image_generation: { ...imageGeneration, model: imageModel } } : {}),
    ...(asrUrl ? { asr: { base_url: asrUrl } } : {}),
    ...(tts ? { tts: { base_url: tts.base_url.trim(), model: tts.model.trim(), voice: tts.voice.trim() } } : {}),
    ...(Object.keys(providers).length ? { providers } : {}),
  });
}

function ModelPreview({ settings }: { readonly settings: GatewayModelSettingsResponse }) {
  return (
    <dl className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
      {ROLES.map(role => {
        const selection = settings.config[role.id];
        const provider = selection && settings.config.providers?.[selection.provider];
        return (
          <div key={role.id} className="rounded-lg border p-3">
            <dt className="font-medium">{role.name}</dt>
            <dd className="mt-1 break-all text-muted-foreground">{selection?.model ?? '未配置'}</dd>
            {provider ? <dd className="mt-1 break-all">{provider.name} · {provider.base_url}</dd> : null}
          </div>
        );
      })}
      <div className="rounded-lg border p-3">
        <dt className="font-medium">生图与编辑</dt>
        <dd className="mt-1 break-all text-muted-foreground">{settings.config.image_generation?.model ?? '未配置'}</dd>
        {settings.config.image_generation ? <dd className="mt-1 break-all">
          {settings.config.image_generation.provider
            ? settings.config.providers?.[settings.config.image_generation.provider]?.name
            : '主模型供应商'}
        </dd> : null}
      </div>
      <div className="rounded-lg border p-3">
        <dt className="font-medium">音频理解（ASR）</dt>
        <dd className="mt-1 break-all text-muted-foreground">{settings.config.asr?.base_url ?? '未配置'}</dd>
      </div>
      <div className="rounded-lg border p-3">
        <dt className="font-medium">语音合成（TTS）</dt>
        <dd className="mt-1 break-all text-muted-foreground">{settings.config.tts?.model ?? '未配置'}</dd>
        {settings.config.tts ? <dd className="mt-1 break-all">{settings.config.tts.voice} · {settings.config.tts.base_url}</dd> : null}
      </div>
    </dl>
  );
}

function ModelsContent() {
  const [settings, setSettings] = useCachedApiState<GatewayModelSettingsResponse>(MODELS_API);
  const [draft, setDraft] = useState<GatewayModelConfig | null>(null);
  const [preview, setPreview] = useState<GatewayModelSettingsResponse | null>(null);
  const [discoveredModels, setDiscoveredModels] = useState<Record<string, readonly string[]>>({});
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const mutation = useRef(false);
  const requestId = useRef(0);

  const load = useCallback(async () => {
    if (mutation.current) return;
    const current = ++requestId.current;
    try {
      await apiFetch<GatewayModelSettingsResponse>(MODELS_API);
      if (current === requestId.current) {
        setLoadError(null);
      }
    } catch {
      if (current === requestId.current) setLoadError('无法读取网关模型配置');
    }
  }, []);

  useLiveSync(load, { eventTypes: ['config'], intervalMs: 15_000 });

  const run = async (action: () => Promise<void>, errorMessage?: string) => {
    if (mutation.current) return false;
    mutation.current = true;
    ++requestId.current;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
      return true;
    } catch (err) {
      setError(errorMessage ?? (err instanceof Error ? err.message : '操作失败'));
      return false;
    } finally {
      mutation.current = false;
      setBusy(false);
    }
  };

  if (!settings) {
    return loadError ? (
      <Alert variant="destructive">
        <AlertDescription className="flex flex-wrap items-center gap-2">
          {loadError}
          <Button type="button" variant="outline" size="sm" onClick={() => void load()}>重试</Button>
        </AlertDescription>
      </Alert>
    ) : <p className="text-sm text-muted-foreground">正在读取网关模型配置…</p>;
  }

  const values = draft ?? settings.config;
  const providers = values.providers ?? {};
  const imageGeneration = values.image_generation;
  const savedProviders = settings.config.providers ?? {};
  const hasChanges = draft !== null && JSON.stringify(draft) !== JSON.stringify(settings.config);
  const change = (patch: Partial<GatewayModelConfig>) => setDraft(previous => ({ ...(previous ?? settings.config), ...patch }));
  const changeSelection = (role: ModelRole, selection: GatewayModelSelection | undefined) => change({ [role]: selection });
  const usedProviderIds = new Set(ROLES.flatMap(role => {
    const provider = values[role.id]?.provider;
    return provider ? [provider] : [];
  }));
  if (imageGeneration?.provider) usedProviderIds.add(imageGeneration.provider);

  const save = () => void run(async () => {
    const next = await apiFetch<GatewayModelSettingsResponse>(MODELS_API, {
      method: 'PUT', body: configPayload(values),
    });
    setSettings(next);
    setDraft(null);
    setNotice('网关模型配置已保存。');
  });

  const requestPreview = () => void run(async () => {
    const next = await apiFetch<GatewayModelSettingsResponse>(`${MODELS_API}/preview`, {
      method: 'POST', body: configPayload(values),
    });
    setPreview(next);
  });

  const updateCredential = (id: string, key: string | null) => run(async () => {
    const scope = getApiCacheScope();
    if (!scope) return;
    const provider = providers[id];
    if (!provider) return;
    const saved = savedProviders[id];
    const endpointChanged = !saved || saved.base_url !== provider.base_url.trim()
      || saved.env_key !== (provider.env_key?.trim() || undefined);
    if (key !== null && endpointChanged) {
      const next = await apiFetch<GatewayModelSettingsResponse>(`${MODELS_API}/providers/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify({
          name: provider.name.trim(),
          base_url: provider.base_url.trim(),
          env_key: provider.env_key?.trim() || undefined,
        }),
      });
      if (scope !== getApiCacheScope()) return;
      setSettings(next);
      const savedProvider = next.config.providers?.[id];
      if (savedProvider) {
        setDraft(previous => previous && ({
          ...previous,
          providers: { ...previous.providers, [id]: savedProvider },
        }));
      }
      setNotice('Provider 已保存。');
    }
    let next: GatewayModelSettingsResponse;
    try {
      next = await apiFetch<GatewayModelSettingsResponse>(`${MODELS_API}/providers/${encodeURIComponent(id)}/credential`, {
        method: 'PUT', body: JSON.stringify({ key, base_url: provider.base_url.trim() }),
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        throw new Error('Provider 的 Base URL 已更改，请刷新配置后重试。');
      }
      throw new Error('无法更新 API Key，请检查密钥格式后重试。');
    }
    if (scope !== getApiCacheScope()) return;
    setSettings(next);
    setNotice(key === null ? '托管密钥已移除。' : 'API Key 已保存到隔离存储。');
  });

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h2 className="text-lg font-semibold">网关模型与凭据配置</h2>
        <p className="text-sm text-muted-foreground">统一配置网关侧模型与受保护 API Key（主对话 Agent 模型请在「功用」页面配置 ACP）。</p>
      </div>
      {error || loadError ? <Alert variant="destructive"><AlertDescription>{error ?? loadError}</AlertDescription></Alert> : null}
      {notice ? <Alert role="status"><AlertDescription>{notice}</AlertDescription></Alert> : null}

      <ProviderSettings
        providers={providers}
        savedProviders={savedProviders}
        usedProviderIds={usedProviderIds}
        credentials={settings.credentials}
        discoveredModels={discoveredModels}
        busy={busy}
        onChange={nextProviders => change({ providers: nextProviders })}
        onCredential={updateCredential}
        onModelsDiscovered={(providerId, models) => setDiscoveredModels(prev => ({ ...prev, [providerId]: models }))}
      />

      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
        {ROLES.map(role => {
          const selection = values[role.id];
          const memorySelection = role.id === 'memory' ? values.memory : undefined;
          const savedSelection = settings.config[role.id];
          const credStatus = selection?.provider ? settings.credentials[selection.provider] : undefined;
          const providerMissingKey = Boolean(selection?.provider && credStatus && !credStatus.configured);
          const isOptionalKey = role.id === 'bert'
            || Boolean(selection?.provider && values.providers?.[selection.provider]?.base_url.trim().startsWith('http://'));
          const suggestions = selection?.provider ? discoveredModels[selection.provider] : undefined;

          return (
            <Card key={role.id}>
              <CardHeader className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle>{role.name}</CardTitle>
                <div className="flex flex-wrap items-center gap-1.5">
                  {providerMissingKey ? (
                    <Badge variant={isOptionalKey ? 'outline' : 'destructive'}>
                      {isOptionalKey ? '免密钥直连（未填 Key）' : 'Provider 未配置密钥'}
                    </Badge>
                  ) : null}
                  <Badge variant={savedSelection ? 'secondary' : 'outline'}>
                    {savedSelection ? '已保存' : '未配置'}
                  </Badge>
                </div>
              </CardHeader>
              <CardContent>
                <fieldset disabled={busy} className="space-y-3">
                  <p className="text-sm text-muted-foreground">{role.purpose}</p>
                  <SelectField
                    label={`${role.name} Provider`}
                    value={selection?.provider ?? ''}
                    options={[
                      { value: '', label: '未配置' },
                      ...Object.entries(providers).map(([id, provider]) => ({ value: id, label: provider.name || id })),
                    ]}
                    onChange={provider => changeSelection(role.id, provider ? { provider, model: selection?.model ?? '' } : undefined)}
                  />
                  {selection ? (
                    <TextField
                      label={`${role.name} 模型标识`}
                      value={selection.model}
                      placeholder={role.id === 'bert' ? 'Qwen/Qwen3-Embedding-0.6B' : 'gpt-4o-mini'}
                      suggestions={suggestions}
                      onChange={model => changeSelection(role.id, { ...selection, model })}
                    />
                  ) : null}
                  {memorySelection ? (
                    <SelectField<GatewayReasoningEffort | ''>
                      label="思考强度"
                      value={memorySelection.reasoning_effort ?? ''}
                      options={[
                        { value: '', label: '供应商默认' },
                        { value: 'low', label: '低' },
                        { value: 'medium', label: '中' },
                        { value: 'high', label: '高' },
                        { value: 'xhigh', label: '很高' },
                        { value: 'max', label: '最高' },
                      ]}
                      onChange={effort => change({ memory: { ...memorySelection, reasoning_effort: effort || undefined } })}
                    />
                  ) : null}
                </fieldset>
              </CardContent>
            </Card>
          );
        })}
        <Card>
          <CardHeader className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle>生图与编辑</CardTitle>
            <Badge variant={settings.config.image_generation ? 'secondary' : 'outline'}>
              {settings.config.image_generation ? '已保存' : '未配置'}
            </Badge>
          </CardHeader>
          <CardContent>
            <fieldset disabled={busy} className="space-y-3">
              <SelectField
                label="生图 Provider"
                value={imageGeneration ? imageGeneration.provider ?? MAIN_IMAGE_PROVIDER : ''}
                options={[
                  { value: '', label: '未配置' },
                  { value: MAIN_IMAGE_PROVIDER, label: '主模型供应商' },
                  ...Object.entries(providers).map(([id, provider]) => ({ value: id, label: provider.name || id })),
                ]}
                onChange={provider => change({ image_generation: provider ? {
                  model: imageGeneration?.model || 'gpt-image-2',
                  ...(provider !== MAIN_IMAGE_PROVIDER ? { provider } : {}),
                } : undefined })}
              />
              {imageGeneration ? <TextField
                label="生图模型标识"
                value={imageGeneration.model}
                placeholder="gpt-image-2"
                suggestions={imageGeneration.provider ? discoveredModels[imageGeneration.provider] : undefined}
                onChange={model => change({ image_generation: { ...imageGeneration, model, max_direct_images: undefined } })}
              /> : null}
              {imageGeneration ? <SelectField
                label="参考图直传上限"
                value={imageGeneration.max_direct_images?.toString() ?? ''}
                options={[
                  { value: '', label: '按模型默认' },
                  ...Array.from({ length: 16 }, (_, index) => ({ value: String(index + 1), label: `${index + 1} 张` })),
                ]}
                onChange={value => change({ image_generation: {
                  ...imageGeneration, max_direct_images: value ? Number(value) : undefined,
                } })}
              /> : null}
              <p className="text-sm text-muted-foreground">需要有 Images 接口权限的凭据。图片生成和编辑均在后台完成。</p>
            </fieldset>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle>音频理解（ASR）</CardTitle>
            <Badge variant={settings.config.asr ? 'secondary' : 'outline'}>
              {settings.config.asr ? '已保存' : '未配置'}
            </Badge>
          </CardHeader>
          <CardContent>
            <fieldset disabled={busy} className="space-y-3">
              <TextField
                label="ASR 服务地址"
                value={values.asr?.base_url ?? ''}
                placeholder="http://127.0.0.1:18082"
                onChange={base_url => change({ asr: base_url ? { base_url } : undefined })}
              />
              <p className="text-sm text-muted-foreground">
                填写提供 POST /transcribe 的本机 HTTP 地址，用于 QQ 语音和音频附件转写。留空可关闭。
              </p>
            </fieldset>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle>语音合成（TTS）</CardTitle>
            <Badge variant={settings.config.tts ? 'secondary' : 'outline'}>
              {settings.config.tts ? '已保存' : '未配置'}
            </Badge>
          </CardHeader>
          <CardContent>
            <fieldset disabled={busy} className="space-y-3">
              <TextField
                label="TTS 服务地址"
                value={values.tts?.base_url ?? ''}
                placeholder="http://127.0.0.1:18085"
                onChange={base_url => change({ tts: base_url
                  ? { model: '', voice: '', ...values.tts, base_url }
                  : undefined })}
              />
              {values.tts ? (
                <>
                  <TextField
                    label="TTS 模型标识"
                    value={values.tts.model}
                    placeholder="Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice"
                    onChange={model => change({ tts: { ...values.tts!, model } })}
                  />
                  <TextField
                    label="音色名称"
                    value={values.tts.voice}
                    placeholder="susuro"
                    onChange={voice => change({ tts: { ...values.tts!, voice } })}
                  />
                </>
              ) : null}
              <p className="text-sm text-muted-foreground">填写提供 /v1/audio/speech 的本机 HTTP 服务。清空地址可关闭语音回复。</p>
            </fieldset>
          </CardContent>
        </Card>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" disabled={busy || !hasChanges} onClick={save}>保存网关模型</Button>
        <Button type="button" variant="outline" disabled={busy} onClick={requestPreview}>预览配置</Button>
        {hasChanges ? <Button type="button" variant="ghost" disabled={busy} onClick={() => setDraft(null)}>放弃更改</Button> : null}
      </div>

      <Dialog open={preview !== null} onOpenChange={open => { if (!open) setPreview(null); }}>
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader><DialogTitle>网关模型配置预览</DialogTitle></DialogHeader>
          {preview ? <ModelPreview settings={preview} /> : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default function ModelsPage() {
  const { version } = useConnectionState();
  return <ModelsContent key={version} />;
}
