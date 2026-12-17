'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  MemoryBatchSummary,
  MemoryEntityRecord,
  MemoryEntityType,
  MemoryEvidenceResponse,
  MemoryGraphResponse,
  MemoryRawMessage,
  MemoryRelationRecord,
} from '@susuro/contracts';
import { Search } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { apiFetch } from '@/lib/api';
import { MemoryGraphStage } from './MemoryGraphStage';
import { ENTITY_TYPES, TYPE_META } from './memory-graph-style';

function formatClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

const EVIDENCE_PAGE_SIZE = 50;
const EVIDENCE_FETCH_CHUNK = 200;

export function MemoryGraphCanvas({
  scopeId,
  batches,
  refreshVersion,
}: {
  readonly scopeId: string;
  readonly batches: readonly MemoryBatchSummary[];
  readonly refreshVersion: number;
}) {
  const [searchQ, setSearchQ] = useState('');
  const [debouncedSearchQ, setDebouncedSearchQ] = useState('');
  const [entityType, setEntityType] = useState<string>('');
  const [minConfidence, setMinConfidence] = useState(0);
  const [debouncedMinConfidence, setDebouncedMinConfidence] = useState(0);
  const [upToBatchId, setUpToBatchId] = useState('');
  const [showAllNodes, setShowAllNodes] = useState(true);
  const [snapshot, setSnapshot] = useState<{
    readonly scopeId: string;
    readonly queryKey: string;
    readonly graph: MemoryGraphResponse;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedRelId, setSelectedRelId] = useState<string | null>(null);
  const [selectedBundle, setSelectedBundle] = useState<readonly string[] | null>(null);
  const [evidenceCache, setEvidenceCache] = useState<Record<string, MemoryRawMessage>>({});
  const [fetchedEvidenceIds, setFetchedEvidenceIds] = useState<ReadonlySet<string>>(() => new Set());
  const [visibleEvidenceCount, setVisibleEvidenceCount] = useState(EVIDENCE_PAGE_SIZE);
  const [loadingEvidence, setLoadingEvidence] = useState(false);
  const evidenceCacheRef = useRef<Record<string, MemoryRawMessage>>({});
  evidenceCacheRef.current = evidenceCache;
  const fetchedEvidenceRef = useRef<ReadonlySet<string>>(fetchedEvidenceIds);
  fetchedEvidenceRef.current = fetchedEvidenceIds;

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearchQ(searchQ.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [searchQ]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedMinConfidence(minConfidence), 200);
    return () => window.clearTimeout(timer);
  }, [minConfidence]);

  useEffect(() => {
    setShowAllNodes(true);
    setEvidenceCache({});
    setFetchedEvidenceIds(new Set());
    setVisibleEvidenceCount(EVIDENCE_PAGE_SIZE);
  }, [scopeId]);

  const query = useMemo(() => {
    const params = new URLSearchParams();
    if (debouncedSearchQ) params.set('q', debouncedSearchQ);
    if (entityType) params.set('entityType', entityType);
    if (debouncedMinConfidence > 0) params.set('minConfidence', String(debouncedMinConfidence));
    if (upToBatchId) params.set('upToBatchId', upToBatchId);
    if (!showAllNodes && !debouncedSearchQ) params.set('limit', '350');
    return params.toString();
  }, [debouncedSearchQ, entityType, debouncedMinConfidence, upToBatchId, showAllNodes]);

  const queryKey = JSON.stringify([scopeId, query]);
  const currentSnapshot = snapshot?.scopeId === scopeId ? snapshot : null;
  const graph = currentSnapshot?.graph ?? null;

  useEffect(() => {
    setSelectedNodeId(null);
    setSelectedRelId(null);
    setSelectedBundle(null);
  }, [queryKey]);

  useEffect(() => {
    setVisibleEvidenceCount(EVIDENCE_PAGE_SIZE);
  }, [selectedNodeId, selectedRelId, queryKey]);

  useEffect(() => {
    if (!scopeId) return;
    const request = new AbortController();
    const load = async () => {
      setError(null);
      try {
        const res = await apiFetch<MemoryGraphResponse>(
          `/api/memory/scopes/${encodeURIComponent(scopeId)}/graph${query ? `?${query}` : ''}`,
          { signal: request.signal },
        );
        if (!request.signal.aborted) {
          setSnapshot({ scopeId, graph: res, queryKey });
        }
      } catch (err) {
        if (!request.signal.aborted) setError(err instanceof Error ? err.message : '无法加载知识图谱');
      }
    };
    void load();
    return () => request.abort();
  }, [scopeId, query, queryKey, refreshVersion]);

  const entityMap = useMemo(
    () => new Map((graph?.entities ?? []).map(e => [e.entityId, e])),
    [graph],
  );

  const typeCounts = useMemo(() => {
    const counts = new Map<MemoryEntityType, number>();
    for (const e of graph?.entities ?? []) {
      counts.set(e.entityType, (counts.get(e.entityType) ?? 0) + 1);
    }
    return counts;
  }, [graph]);

  const relationMap = useMemo(() => new Map(
    (graph?.relations ?? []).map(relation => [relation.relationId, relation]),
  ), [graph]);
  const selectedEntity = selectedNodeId ? entityMap.get(selectedNodeId) : undefined;
  const selectedRelation = selectedRelId ? relationMap.get(selectedRelId) : undefined;
  const bundleRelations = selectedBundle?.flatMap(id => {
    const relation = relationMap.get(id);
    return relation ? [relation] : [];
  }) ?? [];

  const selectedNeighbors = useMemo(() => {
    if (!selectedNodeId || !graph) return [];
    const list: Array<{ rel: MemoryRelationRecord; other: MemoryEntityRecord; direction: 'out' | 'in' }> = [];
    for (const r of graph.relations) {
      if (r.sourceEntityId === selectedNodeId) {
        const other = entityMap.get(r.targetEntityId);
        if (other) list.push({ rel: r, other, direction: 'out' });
      } else if (r.targetEntityId === selectedNodeId) {
        const other = entityMap.get(r.sourceEntityId);
        if (other) list.push({ rel: r, other, direction: 'in' });
      }
    }
    return list;
  }, [selectedNodeId, graph, entityMap]);

  const completedBatches = useMemo(
    () => batches.filter(b => b.status === 'completed'),
    [batches],
  );

  const activeEvidenceIds = useMemo(
    () => Array.from(new Set(selectedEntity?.evidenceIds ?? selectedRelation?.evidenceIds ?? [])),
    [selectedEntity, selectedRelation],
  );
  const visibleEvidenceIds = useMemo(
    () => activeEvidenceIds.slice(0, visibleEvidenceCount),
    [activeEvidenceIds, visibleEvidenceCount],
  );

  useEffect(() => {
    if (!scopeId || visibleEvidenceIds.length === 0) return;
    const inlineLookup = graph?.evidenceMessages ?? {};
    const missing = visibleEvidenceIds.filter(
      id => !inlineLookup[id] && !evidenceCacheRef.current[id] && !fetchedEvidenceRef.current.has(id),
    );
    if (missing.length === 0) return;
    const controller = new AbortController();
    setLoadingEvidence(true);
    void (async () => {
      try {
        for (let offset = 0; offset < missing.length; offset += EVIDENCE_FETCH_CHUNK) {
          if (controller.signal.aborted) break;
          const chunk = missing.slice(offset, offset + EVIDENCE_FETCH_CHUNK);
          const res = await apiFetch<MemoryEvidenceResponse>(
            `/api/memory/scopes/${encodeURIComponent(scopeId)}/evidence`,
            {
              method: 'POST',
              body: JSON.stringify({ msgIds: chunk }),
              signal: controller.signal,
            },
          );
          if (controller.signal.aborted) break;
          if (res.messages) {
            setEvidenceCache(prev => ({ ...prev, ...res.messages }));
          }
          setFetchedEvidenceIds(prev => {
            const next = new Set(prev);
            for (const id of chunk) next.add(id);
            return next;
          });
        }
      } catch {
        // Ignore transient evidence load failures; fallback text is shown per item.
      } finally {
        if (!controller.signal.aborted) setLoadingEvidence(false);
      }
    })();
    return () => controller.abort();
  }, [scopeId, visibleEvidenceIds, graph]);

  const renderEvidenceList = (ids: readonly string[]) => {
    const inlineLookup = graph?.evidenceMessages ?? {};
    const uniqueIds = Array.from(new Set(ids));
    const shownIds = uniqueIds.slice(0, visibleEvidenceCount);
    const remaining = uniqueIds.length - shownIds.length;
    return (
      <div className="space-y-1.5">
        {loadingEvidence ? (
          <p className="text-[11px] text-muted-foreground">正在按需加载原消息溯源…</p>
        ) : null}
        {shownIds.map(id => {
          const msg: MemoryRawMessage | undefined = inlineLookup[id] ?? evidenceCache[id];
          return (
            <div key={id} className="rounded-md border bg-muted/30 p-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <Badge variant="outline" className="shrink-0 font-mono text-[10px]">{id}</Badge>
                  {msg ? <span className="truncate font-medium text-foreground">{msg.sender_name}</span> : null}
                </div>
                {msg ? <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{formatClock(msg.timestamp)}</span> : null}
              </div>
              <p className="mt-1 break-words text-muted-foreground">
                {msg ? msg.content : (loadingEvidence || !fetchedEvidenceIds.has(id)) ? '加载中…' : '（原消息索引不可用）'}
              </p>
            </div>
          );
        })}
        {remaining > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <span className="text-[11px] text-muted-foreground tabular-nums">
              已显示 {shownIds.length} / {uniqueIds.length} 条
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setVisibleEvidenceCount(c => Math.min(uniqueIds.length, c + EVIDENCE_PAGE_SIZE))}
              >
                加载更多 (+{Math.min(EVIDENCE_PAGE_SIZE, remaining)})
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setVisibleEvidenceCount(uniqueIds.length)}
              >
                展开全部 ({uniqueIds.length} 条)
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    );
  };

  const inspectorOpen = snapshot?.queryKey === queryKey && Boolean(selectedEntity || selectedRelation || bundleRelations.length);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      {error ? <Alert variant="destructive" className="shrink-0"><AlertDescription>{error}</AlertDescription></Alert> : null}

      {/* Inline filter toolbar (no outer Card) */}
      <div className="shrink-0 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-48 flex-1">
            <Search className="pointer-events-none absolute top-2 left-2.5 size-4 text-muted-foreground" aria-hidden="true" />
            <Input
              value={searchQ}
              onChange={e => setSearchQ(e.target.value)}
              placeholder="搜索实体名称、外号别名或描述…"
              className="h-8 pl-8 text-xs"
            />
          </div>

          {completedBatches.length > 0 ? (
            <Select
              value={upToBatchId || '__all__'}
              onValueChange={val => setUpToBatchId(!val || val === '__all__' ? '' : val)}
            >
              <SelectTrigger size="sm" aria-label="图谱批次快照" className="min-w-36 text-xs">
                <SelectValue>
                  {upToBatchId ? `截至 ${upToBatchId}` : '最新全量图谱'}
                </SelectValue>
              </SelectTrigger>
              <SelectContent align="end">
                <SelectItem value="__all__">最新全量图谱</SelectItem>
                {completedBatches.map(b => (
                  <SelectItem key={b.batchId} value={b.batchId}>
                    截至 {b.batchId}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}

          <div className="flex items-center gap-2 rounded-md border px-2.5 py-1 text-xs">
            <span className="text-muted-foreground tabular-nums">置信度 ≥ {minConfidence.toFixed(2)}</span>
            <input
              type="range"
              aria-label="最小置信度"
              min={0}
              max={0.95}
              step={0.05}
              value={minConfidence}
              onChange={e => setMinConfidence(Number(e.target.value))}
              className="w-20 accent-primary"
            />
          </div>

          <span className="text-xs text-muted-foreground tabular-nums">
            {graph?.truncated && graph.totalEntities
              ? `显示 ${graph.entities.length} / ${graph.totalEntities} 节点 · ${graph.relations.length} / ${graph.totalRelations ?? graph.relations.length} 关系`
              : `${graph?.entities.length ?? 0} 节点 · ${graph?.relations.length ?? 0} 关系`}
          </span>

          {graph?.truncated ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => setShowAllNodes(true)}
            >
              加载全部 {graph.totalEntities} 节点
            </Button>
          ) : showAllNodes && (graph?.entities.length ?? 0) > 350 ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => setShowAllNodes(false)}
            >
              恢复核心 350 节点
            </Button>
          ) : null}
        </div>

        <div className="flex-wrap-balance items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant={entityType === '' ? 'default' : 'outline'}
            onClick={() => setEntityType('')}
          >
            全部 ({graph?.entities.length ?? 0})
          </Button>
          {ENTITY_TYPES.map(t => {
            const count = typeCounts.get(t) ?? 0;
            const meta = TYPE_META[t];
            return (
              <Button
                key={t}
                type="button"
                size="xs"
                variant={entityType === t ? 'default' : 'outline'}
                onClick={() => setEntityType(prev => (prev === t ? '' : t))}
              >
                <span
                  className="mr-1 inline-block size-2 rounded-full"
                  style={{ backgroundColor: meta.color }}
                />
                {meta.label} ({count})
              </Button>
            );
          })}
        </div>
      </div>

      <MemoryGraphStage
        key={scopeId}
        graph={graph}
        selectedEntityId={selectedNodeId}
        onEntityClick={id => {
          if (snapshot?.queryKey !== queryKey) return;
          setSelectedNodeId(id);
          setSelectedRelId(null);
          setSelectedBundle(null);
        }}
        onRelationsClick={ids => {
          if (snapshot?.queryKey !== queryKey) return;
          setSelectedNodeId(null);
          setSelectedRelId(ids.length === 1 ? ids[0]! : null);
          setSelectedBundle(ids.length > 1 ? ids : null);
        }}
      />

      {/* On-demand provenance & 1-hop inspector Sheet */}
      <Sheet
        open={inspectorOpen}
        onOpenChange={open => {
          if (!open) {
            setSelectedNodeId(null);
            setSelectedRelId(null);
            setSelectedBundle(null);
          }
        }}
      >
        <SheetContent side="right" className="flex flex-col gap-0 p-0 sm:max-w-lg">
          {selectedEntity ? (
            <>
              <SheetHeader className="border-b pr-10">
                <div className="flex flex-wrap items-center gap-2">
                  <SheetTitle>{selectedEntity.canonicalName}</SheetTitle>
                  <Badge style={{ backgroundColor: TYPE_META[selectedEntity.entityType].color, color: '#fff' }}>
                    {TYPE_META[selectedEntity.entityType].label} ({selectedEntity.entityType})
                  </Badge>
                </div>
                <SheetDescription className="text-xs">
                  提及 {selectedEntity.mentionCount} 次 · 首次 {selectedEntity.firstBatchId} · 最近 {selectedEntity.lastBatchId}
                </SheetDescription>
              </SheetHeader>

              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-4 text-sm memory-scroll">
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {selectedEntity.description || '暂无补充描述'}
                </p>

                {selectedEntity.aliases.length > 0 ? (
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium">跨批对齐别名</div>
                    <div className="flex-wrap-balance gap-1">
                      {selectedEntity.aliases.map(alias => (
                        <Badge key={alias} variant="secondary" className="text-xs">{alias}</Badge>
                      ))}
                    </div>
                  </div>
                ) : null}

                {selectedNeighbors.length > 0 ? (
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium">1-Hop 关联节点（点击跳转）</div>
                    <div className="flex-wrap-balance gap-1.5">
                      {selectedNeighbors.map(({ rel, other, direction }) => (
                        <button
                          key={rel.relationId}
                          type="button"
                          onClick={() => {
                            setSelectedNodeId(other.entityId);
                            setSelectedRelId(null);
                          }}
                          className="inline-flex items-center gap-1 rounded-md border bg-muted/30 px-2 py-1 text-[11px] hover:border-primary"
                        >
                          <span className="text-muted-foreground">
                            {direction === 'out' ? `${rel.predicate} →` : `← ${rel.predicate}`}
                          </span>
                          <span className="font-medium">{other.canonicalName}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}

                <div className="rounded-md bg-muted/40 p-2.5 text-xs">
                  <span className="font-medium">抽取依据：</span>
                  {selectedEntity.reason}
                </div>

                <div className="space-y-1.5">
                  <div className="text-xs font-medium">
                    关联原消息溯源（{new Set(selectedEntity.evidenceIds).size}）
                  </div>
                  {renderEvidenceList(selectedEntity.evidenceIds)}
                </div>
              </div>
            </>
          ) : selectedRelation ? (
            <>
              <SheetHeader className="border-b pr-10">
                {bundleRelations.length > 1 ? (
                  <Button type="button" size="xs" variant="outline" className="w-fit" onClick={() => setSelectedRelId(null)}>返回关系列表</Button>
                ) : null}
                <SheetTitle className="text-sm">
                  {entityMap.get(selectedRelation.sourceEntityId)?.canonicalName ?? selectedRelation.sourceEntityId}
                  {' —['}{selectedRelation.predicate}{']→ '}
                  {entityMap.get(selectedRelation.targetEntityId)?.canonicalName ?? selectedRelation.targetEntityId}
                </SheetTitle>
                <SheetDescription className="text-xs">
                  置信度 {selectedRelation.confidence.toFixed(2)} · 权重 {selectedRelation.weight} · {selectedRelation.firstBatchId} ~ {selectedRelation.lastBatchId}
                </SheetDescription>
              </SheetHeader>

              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-4 text-sm memory-scroll">
                <div className="rounded-md bg-muted/40 p-2.5 text-xs">
                  <span className="font-medium">关系依据：</span>
                  {selectedRelation.reason}
                </div>

                <div className="space-y-1.5">
                  <div className="text-xs font-medium">
                    关联原消息溯源（{new Set(selectedRelation.evidenceIds).size}）
                  </div>
                  {renderEvidenceList(selectedRelation.evidenceIds)}
                </div>
              </div>
            </>
          ) : bundleRelations.length ? (
            <>
              <SheetHeader className="border-b pr-10">
                <SheetTitle>多重关系</SheetTitle>
                <SheetDescription>共 {bundleRelations.length} 条关系，选择一条查看原消息。</SheetDescription>
              </SheetHeader>
              <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-4 memory-scroll">
                {bundleRelations.map(relation => (
                  <Button
                    key={relation.relationId}
                    type="button"
                    variant="outline"
                    className="h-auto w-full justify-start whitespace-normal px-3 py-2 text-left"
                    onClick={() => setSelectedRelId(relation.relationId)}
                  >
                    {entityMap.get(relation.sourceEntityId)?.canonicalName ?? relation.sourceEntityId}
                    {' —['}{relation.predicate}{']→ '}
                    {entityMap.get(relation.targetEntityId)?.canonicalName ?? relation.targetEntityId}
                  </Button>
                ))}
              </div>
            </>
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  );
}
