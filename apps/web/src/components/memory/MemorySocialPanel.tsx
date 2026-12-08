'use client';

import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type {
  MemoryEvidenceResponse,
  MemoryProfileDiffRecord,
  MemoryProfileSnapshotRecord,
  MemoryRawMessage,
  MemorySlangDiffRecord,
  MemorySocialResponse,
} from '@susuro/contracts';
import { BookText, Users } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { apiFetch } from '@/lib/api';

const OP_LABEL: Record<string, string> = {
  add: '新增',
  update: '变更',
  remove: '移除',
};

function measureVirtualRow(element: Element, entry?: ResizeObserverEntry): number {
  const box = entry?.borderBoxSize?.[0];
  if (box) return Math.ceil(box.blockSize);
  return Math.ceil(element.getBoundingClientRect().height);
}

export function MemorySocialPanel({
  scopeId,
  selectedBatchId,
  refreshVersion,
}: {
  readonly scopeId: string;
  readonly selectedBatchId: string;
  readonly refreshVersion: number;
}) {
  const [social, setSocial] = useState<MemorySocialResponse | null>(null);
  const [personFilter, setPersonFilter] = useState('');
  const deferredPersonFilter = useDeferredValue(personFilter);
  const [error, setError] = useState<string | null>(null);
  const [evidenceCache, setEvidenceCache] = useState<Record<string, MemoryRawMessage>>({});
  const evidenceCacheRef = useRef<Record<string, MemoryRawMessage>>({});
  evidenceCacheRef.current = evidenceCache;
  const fetchedEvidenceRef = useRef<Set<string>>(new Set());
  const peopleScrollRef = useRef<HTMLDivElement>(null);
  const slangScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setEvidenceCache({});
    fetchedEvidenceRef.current = new Set();
  }, [scopeId]);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (!scopeId) return;
      setError(null);
      try {
        const qs = selectedBatchId ? `?batchId=${encodeURIComponent(selectedBatchId)}` : '';
        const res = await apiFetch<MemorySocialResponse>(
          `/api/memory/scopes/${encodeURIComponent(scopeId)}/social${qs}`,
        );
        if (!cancelled) {
          setSocial(res);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : '无法加载人物画像与黑话词典');
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [scopeId, selectedBatchId, refreshVersion]);

  const peopleList = useMemo(() => {
    const map = new Map<string, {
      personName: string;
      traits: MemoryProfileSnapshotRecord[];
      diffs: MemoryProfileDiffRecord[];
    }>();

    for (const snap of social?.profileSnapshots ?? []) {
      const existing = map.get(snap.personId);
      if (existing) {
        existing.traits.push(snap);
      } else {
        map.set(snap.personId, { personName: snap.personName, traits: [snap], diffs: [] });
      }
    }

    for (const diff of social?.profileDiffs ?? []) {
      const existing = map.get(diff.personId);
      if (existing) {
        existing.diffs.push(diff);
      } else {
        map.set(diff.personId, { personName: diff.personName, traits: [], diffs: [diff] });
      }
    }

    const q = deferredPersonFilter.trim().toLowerCase();
    return [...map.entries()].filter(([personId, group]) => {
      if (!q) return true;
      return personId.toLowerCase().includes(q) || group.personName.toLowerCase().includes(q);
    });
  }, [social, deferredPersonFilter]);

  const slangDiffsByTerm = useMemo(() => {
    const map = new Map<string, MemorySlangDiffRecord[]>();
    for (const diff of social?.slangDiffs ?? []) {
      const arr = map.get(diff.term) ?? [];
      arr.push(diff);
      map.set(diff.term, arr);
    }
    return map;
  }, [social]);

  const slangEntries = social?.slangEntries ?? [];
  const evidenceLookup = useMemo(
    () => ({ ...(social?.evidenceMessages ?? {}), ...evidenceCache }),
    [social?.evidenceMessages, evidenceCache],
  );
  const totalPeople = peopleList.length;

  const loadDiffEvidence = useCallback(async (ids: readonly string[]) => {
    if (!scopeId || ids.length === 0) return;
    const inline = social?.evidenceMessages ?? {};
    const missing = [...new Set(ids)].filter(
      id => id && !inline[id] && !evidenceCacheRef.current[id] && !fetchedEvidenceRef.current.has(id),
    );
    if (missing.length === 0) return;
    for (const id of missing) fetchedEvidenceRef.current.add(id);
    const activeScope = scopeId;
    try {
      for (let offset = 0; offset < missing.length; offset += 200) {
        const chunk = missing.slice(offset, offset + 200);
        const res = await apiFetch<MemoryEvidenceResponse>(
          `/api/memory/scopes/${encodeURIComponent(activeScope)}/evidence`,
          { method: 'POST', body: JSON.stringify({ msgIds: chunk }) },
        );
        if (res.messages && activeScope === scopeId) {
          setEvidenceCache(prev => ({ ...prev, ...res.messages }));
        }
      }
    } catch {
      for (const id of missing) fetchedEvidenceRef.current.delete(id);
    }
  }, [scopeId, social?.evidenceMessages]);

  const getPersonKey = useCallback(
    (index: number) => peopleList[index]?.[0] ?? `person-idx-${index}`,
    [peopleList],
  );

  const getSlangKey = useCallback(
    (index: number) => slangEntries[index]?.term ?? `slang-idx-${index}`,
    [slangEntries],
  );

  const peopleVirtualizer = useVirtualizer({
    count: peopleList.length,
    getScrollElement: () => peopleScrollRef.current,
    getItemKey: getPersonKey,
    estimateSize: () => 180,
    measureElement: measureVirtualRow,
    overscan: 4,
  });

  const slangVirtualizer = useVirtualizer({
    count: slangEntries.length,
    getScrollElement: () => slangScrollRef.current,
    getItemKey: getSlangKey,
    estimateSize: () => 140,
    measureElement: measureVirtualRow,
    overscan: 6,
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {error ? <Alert variant="destructive" className="shrink-0"><AlertDescription>{error}</AlertDescription></Alert> : null}

      <div className="grid min-h-0 min-w-0 flex-1 grid-cols-1 divide-y overflow-clip rounded-lg border @4xl/memory:grid-cols-12 @4xl/memory:divide-x @4xl/memory:divide-y-0">
        {/* Left: Member Profiles + collapsible Diff history */}
        <div className="flex min-h-0 min-w-0 flex-col @4xl/memory:col-span-7">
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b bg-muted/20 px-3.5 py-2 text-xs">
            <span className="flex items-center gap-1.5 font-semibold text-foreground">
              <Users className="size-3.5 text-primary" aria-hidden="true" />
              人物画像（{totalPeople} 人）
            </span>
            {(social?.profileSnapshots.length ?? 0) > 5 ? (
              <Input
                type="search"
                aria-label="筛选成员画像"
                value={personFilter}
                onChange={e => setPersonFilter(e.target.value)}
                placeholder="筛选成员…"
                className="h-7 w-44 text-xs"
              />
            ) : null}
          </div>

          <div
            ref={peopleScrollRef}
            className="min-h-0 flex-1 overflow-y-auto memory-scroll max-h-[55dvh] @4xl/memory:max-h-none @4xl/memory:overscroll-contain"
          >
            {peopleList.length === 0 ? (
              <p className="p-4 text-xs text-muted-foreground">尚未沉淀群成员画像。</p>
            ) : (
              <div style={{ height: `${peopleVirtualizer.getTotalSize()}px`, position: 'relative', width: '100%' }}>
                {peopleVirtualizer.getVirtualItems().map(vRow => {
                  const [personId, group] = peopleList[vRow.index]!;
                  return (
                    <section
                      key={personId}
                      data-index={vRow.index}
                      ref={peopleVirtualizer.measureElement}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        transform: `translateY(${vRow.start}px)`,
                      }}
                      className="space-y-2 border-b p-3.5 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-sm font-semibold text-foreground">{group.personName}</span>
                        <Badge variant="outline" className="font-mono text-[10px]">{personId}</Badge>
                      </div>

                      {group.traits.length > 0 ? (
                        <div className="space-y-1.5">
                          {group.traits.map(t => (
                            <div key={t.field} className="rounded-md bg-muted/30 px-2.5 py-1.5">
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-medium text-foreground">{t.field}</span>
                                <span className="font-mono text-[10px] text-muted-foreground">{t.lastBatchId}</span>
                              </div>
                              <p className="mt-0.5 text-muted-foreground">{t.value}</p>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <p className="text-muted-foreground">当前快照中无活跃特征（仅保留历史变更记录）。</p>
                      )}

                      {group.diffs.length > 0 ? (
                        <details
                          className="pt-1"
                          onToggle={e => {
                            if (e.currentTarget.open) {
                              void loadDiffEvidence(group.diffs.flatMap(d => d.evidenceIds));
                            }
                          }}
                        >
                          <summary className="cursor-pointer select-none text-xs font-medium text-muted-foreground hover:text-foreground">
                            演化历史（{group.diffs.length} 条 Diff）
                          </summary>
                          <div className="mt-2 space-y-2 border-l-2 border-border pl-3">
                            {group.diffs.map(diff => (
                              <div key={diff.id} className="space-y-1.5">
                                <div className="flex flex-wrap items-center justify-between gap-1.5">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <Badge variant="outline" className="font-mono text-[10px]">{diff.batchId}</Badge>
                                    <Badge variant="secondary" className="text-[10px]">{diff.field}</Badge>
                                  </div>
                                  <Badge variant={diff.op === 'update' ? 'default' : diff.op === 'remove' ? 'destructive' : 'outline'} className="text-[10px]">
                                    {OP_LABEL[diff.op] ?? diff.op}
                                  </Badge>
                                </div>
                                {diff.oldValue !== null ? (
                                  <div className="rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-destructive line-through">
                                    - {diff.oldValue}
                                  </div>
                                ) : null}
                                {diff.newValue !== null ? (
                                  <div className="rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-emerald-700 dark:text-emerald-300">
                                    + {diff.newValue}
                                  </div>
                                ) : null}
                                <p className="text-muted-foreground">依据：{diff.reason}</p>
                                {diff.evidenceIds.length > 0 ? (
                                  <div className="flex-wrap-balance gap-1">
                                    {diff.evidenceIds.map(id => {
                                      const msg = evidenceLookup[id];
                                      return (
                                        <span key={id} className="rounded bg-muted px-1.5 py-0.5 text-[11px]">
                                          <strong className="font-mono">{id}</strong>
                                          {msg ? `: ${msg.content.slice(0, 42)}` : ''}
                                        </span>
                                      );
                                    })}
                                  </div>
                                ) : null}
                              </div>
                            ))}
                          </div>
                        </details>
                      ) : null}
                    </section>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Right: Group Slang + collapsible Diff history */}
        <div className="flex min-h-0 min-w-0 flex-col @4xl/memory:col-span-5">
          <div className="flex shrink-0 items-center justify-between gap-2 border-b bg-muted/20 px-3.5 py-2 text-xs">
            <span className="flex items-center gap-1.5 font-semibold text-foreground">
              <BookText className="size-3.5 text-primary" aria-hidden="true" />
              群黑话词典（{slangEntries.length}）
            </span>
          </div>

          <div
            ref={slangScrollRef}
            className="min-h-0 flex-1 overflow-y-auto memory-scroll max-h-[55dvh] @4xl/memory:max-h-none @4xl/memory:overscroll-contain"
          >
            {slangEntries.length === 0 ? (
              <p className="p-4 text-xs text-muted-foreground">尚未沉淀群内特有黑话或梗词。</p>
            ) : (
              <div style={{ height: `${slangVirtualizer.getTotalSize()}px`, position: 'relative', width: '100%' }}>
                {slangVirtualizer.getVirtualItems().map(vRow => {
                  const entry = slangEntries[vRow.index]!;
                  const diffs = slangDiffsByTerm.get(entry.term) ?? [];
                  return (
                    <section
                      key={entry.term}
                      data-index={vRow.index}
                      ref={slangVirtualizer.measureElement}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        transform: `translateY(${vRow.start}px)`,
                      }}
                      className="space-y-1.5 border-b p-3.5 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-sm font-semibold text-foreground">「{entry.term}」</span>
                        <Badge variant="outline" className="font-mono text-[10px]">
                          {entry.firstBatchId} ~ {entry.lastBatchId}
                        </Badge>
                      </div>
                      <p className="text-foreground/90">{entry.meaning}</p>
                      {entry.examples.length > 0 ? (
                        <p className="rounded bg-muted/40 p-2 text-muted-foreground">
                          原句例证：{entry.examples.join(' ｜ ')}
                        </p>
                      ) : null}
                      {diffs.length > 0 ? (
                        <details className="pt-1">
                          <summary className="cursor-pointer select-none text-xs font-medium text-muted-foreground hover:text-foreground">
                            词义演化（{diffs.length} 条 Diff）
                          </summary>
                          <div className="mt-2 space-y-2 border-l-2 border-border pl-3">
                            {diffs.map(diff => (
                              <div key={diff.id} className="space-y-1">
                                <div className="flex items-center justify-between gap-2">
                                  <Badge variant="outline" className="font-mono text-[10px]">{diff.batchId}</Badge>
                                  <Badge variant="outline" className="text-[10px]">{OP_LABEL[diff.op] ?? diff.op}</Badge>
                                </div>
                                {diff.oldMeaning !== null ? (
                                  <div className="rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-destructive line-through">
                                    - {diff.oldMeaning}
                                  </div>
                                ) : null}
                                {diff.newMeaning !== null ? (
                                  <div className="rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-emerald-700 dark:text-emerald-300">
                                    + {diff.newMeaning}
                                  </div>
                                ) : null}
                                <p className="text-muted-foreground">依据：{diff.reason}</p>
                              </div>
                            ))}
                          </div>
                        </details>
                      ) : null}
                    </section>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
