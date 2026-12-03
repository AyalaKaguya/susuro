'use client';

import { useEffect, useState } from 'react';
import type {
  MemoryEntityRecord,
  MemoryProfileSnapshotRecord,
  MemoryRecallTestResponse,
} from '@susuro/contracts';
import { Check, Copy, Loader2, SlidersHorizontal, Sparkles } from 'lucide-react';
import { SelectField, SwitchField } from '@/components/ConfigFields';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { apiFetch } from '@/lib/api';

export function MemoryRecallTestPanel({
  scopeId,
  refreshVersion,
}: {
  readonly scopeId: string;
  readonly refreshVersion: number;
}) {
  const [query, setQuery] = useState('');
  const [senderName, setSenderName] = useState('');
  const [topK, setTopK] = useState('5');
  const [minScore, setMinScore] = useState(0.15);
  const [includeEpisodes, setIncludeEpisodes] = useState(true);
  const [includeGraph, setIncludeGraph] = useState(true);
  const [includeProfiles, setIncludeProfiles] = useState(true);
  const [includeSlang, setIncludeSlang] = useState(true);

  const [quickEntities, setQuickEntities] = useState<readonly MemoryEntityRecord[]>([]);
  const [speakerOptions, setSpeakerOptions] = useState<readonly string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<MemoryRecallTestResponse | null>(null);
  const [copied, setCopied] = useState(false);

  // Hydrate quick suggestion entities & known speakers for test convenience
  useEffect(() => {
    let cancelled = false;
    const loadHints = async () => {
      if (!scopeId) return;
      try {
        const [graphRes, socialRes] = await Promise.all([
          apiFetch<{ readonly entities: readonly MemoryEntityRecord[] }>(
            `/api/memory/scopes/${encodeURIComponent(scopeId)}/graph`,
          ),
          apiFetch<{ readonly profileSnapshots: readonly MemoryProfileSnapshotRecord[] }>(
            `/api/memory/scopes/${encodeURIComponent(scopeId)}/social`,
          ),
        ]);
        if (cancelled) return;
        setQuickEntities(graphRes.entities.slice(0, 8));
        const speakers = [...new Set(socialRes.profileSnapshots.map(p => p.personName))];
        setSpeakerOptions(speakers);
      } catch {
        // ignore hint load failure
      }
    };
    void loadHints();
    return () => {
      cancelled = true;
    };
  }, [scopeId, refreshVersion]);

  const executeRecall = async (overrideQuery?: string) => {
    const q = (overrideQuery ?? query).trim();
    if (!q || !scopeId) return;
    if (overrideQuery) setQuery(overrideQuery);
    setBusy(true);
    setError(null);
    try {
      const res = await apiFetch<MemoryRecallTestResponse>(
        `/api/memory/scopes/${encodeURIComponent(scopeId)}/recall-test`,
        {
          method: 'POST',
          body: JSON.stringify({
            query: q,
            senderName: senderName || undefined,
            topK: Math.max(1, Math.min(20, Number(topK) || 5)),
            minScore,
            includeEpisodes,
            includeGraph,
            includeProfiles,
            includeSlang,
          }),
        },
      );
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : '召回测试请求失败');
    } finally {
      setBusy(false);
    }
  };

  const copyPreview = async () => {
    if (!result) return;
    try {
      await navigator.clipboard.writeText(result.promptContextPreview);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  const enabledChannels = [includeEpisodes, includeGraph, includeProfiles, includeSlang].filter(Boolean).length;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {/* Compact query bar + Popover params (no Card wrapper) */}
      <div className="shrink-0 space-y-2">
        <form
          onSubmit={e => {
            e.preventDefault();
            void executeRecall();
          }}
          className="flex flex-wrap items-center gap-2"
        >
          <div className="relative min-w-60 flex-1">
            <Sparkles className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-primary" aria-hidden="true" />
            <Input
              id="memory-recall-query"
              aria-label="模拟群聊提问或检索语句"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="输入自然语言测试多路召回（例如：大家之前对某个项目或硬件怎么看？）"
              className="pl-8"
            />
          </div>

          <Popover>
            <PopoverTrigger
              render={
                <Button type="button" size="sm" variant="outline" className="gap-1.5" />
              }
            >
              <SlidersHorizontal className="size-3.5" aria-hidden="true" />
              <span>参数 · Top-{topK}</span>
              <Badge variant="secondary" className="px-1.5 text-[10px] tabular-nums">
                {enabledChannels}/4
              </Badge>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-80 space-y-3 p-3 text-xs">
              <SelectField
                label="模拟提问人（可选）"
                value={senderName}
                options={[
                  { value: '', label: '不限成员' },
                  ...speakerOptions.map(s => ({ value: s, label: s })),
                ]}
                onChange={setSenderName}
              />
              <SelectField
                label="Top-K"
                value={topK}
                options={[
                  { value: '3', label: '3' },
                  { value: '5', label: '5' },
                  { value: '8', label: '8' },
                  { value: '12', label: '12' },
                ]}
                onChange={setTopK}
              />
              <div className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2">
                <span className="tabular-nums">最低相似度 {minScore.toFixed(2)}</span>
                <input
                  type="range"
                  aria-label="最低余弦相似度"
                  min={0}
                  max={0.85}
                  step={0.05}
                  value={minScore}
                  onChange={e => setMinScore(Number(e.target.value))}
                  className="w-28 accent-primary"
                />
              </div>
              <div className="space-y-1.5">
                <div className="font-medium text-muted-foreground">召回通道</div>
                <div className="grid grid-cols-2 gap-1.5">
                  <SwitchField label="情景向量" checked={includeEpisodes} onChange={setIncludeEpisodes} />
                  <SwitchField label="1-Hop 图谱" checked={includeGraph} onChange={setIncludeGraph} />
                  <SwitchField label="人物画像" checked={includeProfiles} onChange={setIncludeProfiles} />
                  <SwitchField label="群黑话" checked={includeSlang} onChange={setIncludeSlang} />
                </div>
              </div>
            </PopoverContent>
          </Popover>

          <Button type="submit" size="sm" disabled={busy || !query.trim()}>
            {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
            执行召回测试
          </Button>
        </form>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>调试评测与实时主动召回共用同一多路检索引擎（可在顶部或防火墙 08 切换主动召回开关）</span>
          {senderName ? <span>模拟提问人：{senderName}</span> : null}
        </div>

        {quickEntities.length > 0 ? (
          <div className="flex-wrap-balance items-center gap-1.5 text-xs">
            <span className="text-muted-foreground">快速测试：</span>
            {quickEntities.map(e => (
              <button
                key={e.entityId}
                type="button"
                onClick={() => void executeRecall(`关于 ${e.canonicalName} 群里之前聊过什么？`)}
                className="rounded-md border bg-muted/30 px-2 py-0.5 hover:border-primary hover:bg-accent"
              >
                {e.canonicalName}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {error ? <Alert variant="destructive" className="shrink-0"><AlertDescription>{error}</AlertDescription></Alert> : null}

      {result ? (
        <div className="flex min-h-0 flex-1 flex-col gap-2">
          <div className="flex shrink-0 flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
            <Badge variant="secondary">耗时 {result.durationMs} ms</Badge>
            <Badge variant="outline">向量引擎：{result.vectorBackend}</Badge>
            <Badge variant="outline">
              编码：{result.embeddingMode === 'gateway' ? '网关 BERT 向量模型' : '本地 128d 确定性回退'}
            </Badge>
          </div>

          <div className="grid min-h-0 min-w-0 flex-1 grid-cols-1 divide-y overflow-clip rounded-lg border @4xl/memory:grid-cols-12 @4xl/memory:divide-x @4xl/memory:divide-y-0">
            {/* Left: Multi-path recall hits */}
            <div className="min-h-0 min-w-0 divide-y overflow-y-auto memory-scroll max-h-[55dvh] @4xl/memory:col-span-7 @4xl/memory:max-h-none @4xl/memory:overscroll-contain">
              {result.audioMessages?.length ? (
                <section className="space-y-2.5 p-3.5 text-xs">
                  <div className="font-semibold text-foreground">命中音频 ({result.audioMessages.length})</div>
                  {result.audioMessages.map(hit => (
                    <div key={hit.message.msg_id} className="space-y-1.5 rounded-md border bg-muted/15 p-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-foreground">{hit.message.sender_name}</span>
                        <span className="text-muted-foreground">{new Date(hit.message.timestamp).toLocaleString()}</span>
                      </div>
                      <p className="whitespace-pre-wrap break-words">{hit.audioText}</p>
                      <div className="break-all text-muted-foreground">原消息 {hit.message.msg_id}</div>
                    </div>
                  ))}
                </section>
              ) : null}
              {result.imageMessages?.length ? (
                <section className="space-y-2.5 p-3.5 text-xs">
                  <div className="font-semibold text-foreground">命中图片 ({result.imageMessages.length})</div>
                  {result.imageMessages.map(hit => (
                    <div key={hit.message.msg_id} className="space-y-1.5 rounded-md border bg-muted/15 p-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-foreground">{hit.message.sender_name}</span>
                        <span className="text-muted-foreground">{new Date(hit.message.timestamp).toLocaleString()}</span>
                      </div>
                      <p className="whitespace-pre-wrap break-words">{hit.imageText}</p>
                      <div className="break-all text-muted-foreground">原消息 {hit.message.msg_id}</div>
                    </div>
                  ))}
                </section>
              ) : null}

              <section className="space-y-2.5 p-3.5">
                <div className="flex items-center justify-between text-xs font-semibold text-foreground">
                  <span>命中情景 Episodes ({result.episodes.length})</span>
                </div>
                {result.episodes.length === 0 ? (
                  <p className="text-xs text-muted-foreground">未命中高于阈值的历史情景（如刚采集消息请先在顶部梳理生成情景与向量）。</p>
                ) : (
                  <div className="space-y-2.5">
                    {result.episodes.map(hit => (
                      <div key={hit.episode.id} className="space-y-1.5 rounded-md border bg-muted/15 p-2.5 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-foreground">{hit.episode.title}</span>
                          <Badge variant="secondary" className="font-mono text-[10px] tabular-nums">
                            cos {hit.score.toFixed(3)}
                          </Badge>
                        </div>
                        <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
                          <div
                            className="h-full bg-emerald-500"
                            style={{ width: `${Math.min(100, Math.max(8, Math.round(hit.score * 100)))}%` }}
                          />
                        </div>
                        <p className="leading-relaxed text-muted-foreground">{hit.episode.summary}</p>
                        <div className="flex-wrap-balance gap-1">
                          {hit.episode.evidenceIds.map(id => {
                            const msg = result.evidenceMessages[id];
                            return (
                              <span key={id} className="rounded bg-muted px-1.5 py-0.5 text-[11px]">
                                <strong className="font-mono">{id}</strong>
                                {msg ? `: ${msg.sender_name}: ${msg.content.slice(0, 32)}` : ''}
                              </span>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section className="space-y-2.5 p-3.5 text-xs">
                <div className="font-semibold text-foreground">
                  图谱 1-Hop 扩散 ({result.entities.length} 种子实体 · {result.relations.length} 条关系)
                </div>
                {result.entities.length === 0 && result.relations.length === 0 ? (
                  <p className="text-muted-foreground">未命中图谱实体或关系。</p>
                ) : (
                  <>
                    <div className="flex-wrap-balance gap-1.5">
                      {result.entities.map(h => (
                        <Badge key={h.entity.entityId} variant="secondary">
                          {h.entity.canonicalName} · {h.score.toFixed(2)}
                        </Badge>
                      ))}
                      {result.neighborEntities.map(n => (
                        <Badge key={n.entityId} variant="outline">
                          1-Hop 邻居: {n.canonicalName}
                        </Badge>
                      ))}
                    </div>
                    {result.relations.length > 0 ? (() => {
                      const nameById = new Map<string, string>();
                      for (const h of result.entities) nameById.set(h.entity.entityId, h.entity.canonicalName);
                      for (const n of result.neighborEntities) nameById.set(n.entityId, n.canonicalName);
                      return (
                        <ul className="space-y-1">
                          {result.relations.map(r => (
                            <li key={r.relationId} className="rounded border bg-muted/20 px-2.5 py-1.5">
                              <strong>{nameById.get(r.sourceEntityId) ?? r.sourceEntityId}</strong>
                              {' —['}{r.predicate}{']→ '}
                              <strong>{nameById.get(r.targetEntityId) ?? r.targetEntityId}</strong>
                              <span className="ml-2 text-muted-foreground">({r.reason})</span>
                            </li>
                          ))}
                        </ul>
                      );
                    })() : null}
                  </>
                )}
              </section>

              {(result.profiles.length > 0 || result.slang.length > 0) ? (
                <section className="space-y-2 p-3.5 text-xs">
                  <div className="font-semibold text-foreground">
                    命中画像与黑话 ({result.profiles.length + result.slang.length})
                  </div>
                  {result.profiles.map(p => (
                    <div key={`${p.personId}-${p.field}`} className="rounded border px-2.5 py-1.5">
                      <strong>{p.personName}</strong> · {p.field}：{p.value}
                    </div>
                  ))}
                  {result.slang.map(s => (
                    <div key={s.term} className="rounded border px-2.5 py-1.5">
                      <strong>「{s.term}」</strong>：{s.meaning}
                    </div>
                  ))}
                </section>
              ) : null}
            </div>

            {/* Right: Simulated Prompt Context Preview */}
            <div className="flex min-h-0 min-w-0 flex-col bg-muted/15 @4xl/memory:col-span-5">
              <div className="flex shrink-0 items-center justify-between gap-2 border-b px-3.5 py-2.5">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-foreground">拟注入 Prompt 上下文预览</div>
                  <div className="text-[11px] text-muted-foreground tabular-nums">
                    ≈ {result.estimatedTokens} tokens · 仅供调试观察
                  </div>
                </div>
                <Button type="button" size="xs" variant="outline" onClick={() => void copyPreview()}>
                  {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                  复制
                </Button>
              </div>
              <pre className="min-h-0 flex-1 overflow-auto p-3.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words memory-scroll max-h-[50dvh] @4xl/memory:max-h-none @4xl/memory:overscroll-contain">
                {result.promptContextPreview}
              </pre>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex min-h-48 flex-1 flex-col items-center justify-center gap-1 rounded-lg border border-dashed bg-muted/10 p-8 text-center text-xs text-muted-foreground">
          <p className="font-medium text-foreground">多路记忆召回调试台</p>
          <p>输入自然语言提问或点击上方快速测试实体，即可验证向量检索、图谱 1-Hop 扩散与拟注入 Prompt 上下文。</p>
        </div>
      )}
    </div>
  );
}
