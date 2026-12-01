'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  MemoryBatchSummary,
  MemoryEntityRecord,
  MemoryEntityType,
  MemoryGraphResponse,
  MemoryRawMessage,
  MemoryRelationRecord,
} from '@susuro/contracts';
import {
  Maximize2,
  RotateCcw,
  Search,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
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

const ENTITY_TYPES: readonly MemoryEntityType[] = [
  'Person',
  'Project',
  'Concept',
  'Event',
  'Place',
  'Other',
];

const TYPE_META: Record<MemoryEntityType, { readonly color: string; readonly label: string }> = {
  Person: { color: '#2563eb', label: '人物' },
  Project: { color: '#059669', label: '项目' },
  Concept: { color: '#7c3aed', label: '概念' },
  Event: { color: '#d97706', label: '事件' },
  Place: { color: '#dc2626', label: '地点' },
  Other: { color: '#64748b', label: '其他' },
};

interface SimNode {
  readonly id: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
}

function formatClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function computeForceLayout(
  entities: readonly MemoryEntityRecord[],
  relations: readonly MemoryRelationRecord[],
  width: number,
  height: number,
): Map<string, { x: number; y: number }> {
  const cx = width / 2;
  const cy = height / 2;
  const map = new Map<string, SimNode>();
  const n = Math.max(1, entities.length);
  const rx = width * 0.42;
  const ry = height * 0.4;

  // Deterministic initial placement grouped roughly by degree
  const degree = new Map<string, number>();
  for (const r of relations) {
    degree.set(r.sourceEntityId, (degree.get(r.sourceEntityId) ?? 0) + 1);
    degree.set(r.targetEntityId, (degree.get(r.targetEntityId) ?? 0) + 1);
  }
  const ordered = [...entities].sort((a, b) => (degree.get(b.entityId) ?? 0) - (degree.get(a.entityId) ?? 0));

  ordered.forEach((ent, idx) => {
    const angle = (2 * Math.PI * idx) / n;
    const ringFactor = idx === 0 && n > 4 ? 0.18 : 0.65 + ((idx % 3) * 0.16);
    map.set(ent.entityId, {
      id: ent.entityId,
      x: cx + Math.cos(angle) * rx * ringFactor,
      y: cy + Math.sin(angle) * ry * ringFactor,
      vx: 0,
      vy: 0,
    });
  });

  const nodes = [...map.values()];
  for (let iter = 0; iter < 110; iter += 1) {
    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const a = nodes[i]!;
        const b = nodes[j]!;
        const dx = b.x - a.x || 0.7;
        const dy = b.y - a.y || 0.7;
        const distSq = Math.max(600, dx * dx + dy * dy);
        const dist = Math.sqrt(distSq);
        const force = 6200 / distSq;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        a.vx -= fx;
        a.vy -= fy;
        b.vx += fx;
        b.vy += fy;
      }
    }

    for (const rel of relations) {
      const s = map.get(rel.sourceEntityId);
      const t = map.get(rel.targetEntityId);
      if (!s || !t) continue;
      const dx = t.x - s.x;
      const dy = t.y - s.y;
      const dist = Math.max(1, Math.sqrt(dx * dx + dy * dy));
      const ideal = 150;
      const pull = (dist - ideal) * 0.048;
      const fx = (dx / dist) * pull;
      const fy = (dy / dist) * pull;
      s.vx += fx;
      s.vy += fy;
      t.vx -= fx;
      t.vy -= fy;
    }

    for (const node of nodes) {
      node.vx += (cx - node.x) * 0.014;
      node.vy += (cy - node.y) * 0.014;
      node.vx *= 0.8;
      node.vy *= 0.8;
      node.x = Math.max(58, Math.min(width - 58, node.x + node.vx));
      node.y = Math.max(46, Math.min(height - 46, node.y + node.vy));
    }
  }

  return new Map(nodes.map(nd => [nd.id, { x: nd.x, y: nd.y }]));
}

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
  const [entityType, setEntityType] = useState<string>('');
  const [minConfidence, setMinConfidence] = useState(0);
  const [upToBatchId, setUpToBatchId] = useState('');
  const [graph, setGraph] = useState<MemoryGraphResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [selectedRelId, setSelectedRelId] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const [stageSize, setStageSize] = useState({ width: 960, height: 640 });
  const stageSizeRef = useRef(stageSize);
  stageSizeRef.current = stageSize;

  const [positions, setPositions] = useState<Map<string, { x: number; y: number }>>(new Map());
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const viewRef = useRef({ zoom, pan });
  viewRef.current = { zoom, pan };

  const dragRef = useRef<{
    kind: 'node' | 'pan';
    id?: string;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const updateSize = (widthRaw: number, heightRaw: number) => {
      const nextWidth = Math.max(480, Math.round(widthRaw));
      const nextHeight = Math.max(360, Math.round(heightRaw));
      setStageSize(prev => {
        if (Math.abs(prev.width - nextWidth) < 4 && Math.abs(prev.height - nextHeight) < 4) {
          return prev;
        }
        return { width: nextWidth, height: nextHeight };
      });
    };
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      updateSize(rect.width, rect.height);
    }
    const observer = new ResizeObserver(entries => {
      const entry = entries[0];
      if (!entry) return;
      updateSize(entry.contentRect.width, entry.contentRect.height);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      const { zoom: prevZoom, pan: prevPan } = viewRef.current;
      const factor = e.deltaY > 0 ? 0.9 : 1.1;
      const nextZoom = Math.max(0.45, Math.min(2.6, Number((prevZoom * factor).toFixed(2))));
      if (nextZoom === prevZoom) return;

      const rect = svg.getBoundingClientRect();
      const size = stageSizeRef.current;
      if (rect.width > 0 && rect.height > 0) {
        const svgX = ((e.clientX - rect.left) / rect.width) * size.width;
        const svgY = ((e.clientY - rect.top) / rect.height) * size.height;
        const nextPan = {
          x: svgX - ((svgX - prevPan.x) / prevZoom) * nextZoom,
          y: svgY - ((svgY - prevPan.y) / prevZoom) * nextZoom,
        };
        viewRef.current = { zoom: nextZoom, pan: nextPan };
        setPan(nextPan);
      } else {
        viewRef.current = { zoom: nextZoom, pan: prevPan };
      }
      setZoom(nextZoom);
    };

    svg.addEventListener('wheel', handleWheel, { passive: false });
    return () => svg.removeEventListener('wheel', handleWheel);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (!scopeId) return;
      setError(null);
      try {
        const params = new URLSearchParams();
        if (searchQ.trim()) params.set('q', searchQ.trim());
        if (entityType) params.set('entityType', entityType);
        if (minConfidence > 0) params.set('minConfidence', String(minConfidence));
        if (upToBatchId) params.set('upToBatchId', upToBatchId);
        const qs = params.toString();
        const res = await apiFetch<MemoryGraphResponse>(
          `/api/memory/scopes/${encodeURIComponent(scopeId)}/graph${qs ? `?${qs}` : ''}`,
        );
        if (!cancelled) {
          setGraph(res);
          const rect = stageRef.current?.getBoundingClientRect();
          const layoutWidth = rect && rect.width >= 480 ? Math.round(rect.width) : stageSizeRef.current.width;
          const layoutHeight = rect && rect.height >= 360 ? Math.round(rect.height) : stageSizeRef.current.height;
          setStageSize(prev => (
            Math.abs(prev.width - layoutWidth) < 4 && Math.abs(prev.height - layoutHeight) < 4
              ? prev
              : { width: layoutWidth, height: layoutHeight }
          ));
          setPositions(computeForceLayout(res.entities, res.relations, layoutWidth, layoutHeight));
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : '无法加载知识图谱');
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [scopeId, searchQ, entityType, minConfidence, upToBatchId, refreshVersion]);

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

  // Precompute curve offsets so parallel / reciprocal edges never collide
  const edgeCurves = useMemo(() => {
    const pairBuckets = new Map<string, string[]>();
    for (const rel of graph?.relations ?? []) {
      const pairKey = [rel.sourceEntityId, rel.targetEntityId].sort().join('::');
      const arr = pairBuckets.get(pairKey) ?? [];
      arr.push(rel.relationId);
      pairBuckets.set(pairKey, arr);
    }
    const offsets = new Map<string, number>();
    for (const rel of graph?.relations ?? []) {
      const pairKey = [rel.sourceEntityId, rel.targetEntityId].sort().join('::');
      const siblings = pairBuckets.get(pairKey) ?? [];
      if (siblings.length <= 1) {
        offsets.set(rel.relationId, 0);
      } else {
        const idx = siblings.indexOf(rel.relationId);
        const mid = (siblings.length - 1) / 2;
        offsets.set(rel.relationId, (idx - mid) * 34);
      }
    }
    return offsets;
  }, [graph]);

  // 1-hop spotlight target node
  const spotlightNodeId = hoveredNodeId ?? selectedNodeId;
  const spotlightSet = useMemo(() => {
    if (!spotlightNodeId) return null;
    const neighbors = new Set<string>([spotlightNodeId]);
    for (const r of graph?.relations ?? []) {
      if (r.sourceEntityId === spotlightNodeId) neighbors.add(r.targetEntityId);
      if (r.targetEntityId === spotlightNodeId) neighbors.add(r.sourceEntityId);
    }
    return neighbors;
  }, [spotlightNodeId, graph]);

  const selectedEntity = selectedNodeId ? entityMap.get(selectedNodeId) ?? null : null;
  const selectedRelation = selectedRelId
    ? (graph?.relations ?? []).find(r => r.relationId === selectedRelId) ?? null
    : null;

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

  const fitView = () => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  const renderEvidenceList = (ids: readonly string[]) => {
    const lookup = graph?.evidenceMessages ?? {};
    return (
      <div className="space-y-1.5">
        {ids.map(id => {
          const msg: MemoryRawMessage | undefined = lookup[id];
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
                {msg ? msg.content : '（原消息索引不可用）'}
              </p>
            </div>
          );
        })}
      </div>
    );
  };

  const inspectorOpen = Boolean(selectedEntity || selectedRelation);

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
            {graph?.entities.length ?? 0} 节点 · {graph?.relations.length ?? 0} 关系
          </span>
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

      {/* Full-width single-bordered interactive graph stage */}
      <div
        ref={stageRef}
        className="relative flex min-h-80 flex-1 flex-col overflow-clip rounded-lg border bg-background"
        style={{
          backgroundImage: 'radial-gradient(circle, hsl(var(--border)) 1px, transparent 1px)',
          backgroundSize: '20px 20px',
        }}
      >
        {/* Floating canvas controls */}
        <div className="absolute top-2.5 right-2.5 z-10 flex items-center gap-1 rounded-md border bg-background/85 p-1 backdrop-blur-xs">
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="放大"
            onClick={() => setZoom(z => Math.min(2.6, Number((z + 0.2).toFixed(2))))}
          >
            <ZoomIn className="size-3.5" />
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="缩小"
            onClick={() => setZoom(z => Math.max(0.45, Number((z - 0.2).toFixed(2))))}
          >
            <ZoomOut className="size-3.5" />
          </Button>
          <Button type="button" size="icon-xs" variant="ghost" aria-label="重置缩放" onClick={fitView}>
            <Maximize2 className="size-3.5" />
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => {
              fitView();
              if (graph) {
                const rect = stageRef.current?.getBoundingClientRect();
                const layoutWidth = rect && rect.width >= 480 ? Math.round(rect.width) : stageSize.width;
                const layoutHeight = rect && rect.height >= 360 ? Math.round(rect.height) : stageSize.height;
                setPositions(computeForceLayout(graph.entities, graph.relations, layoutWidth, layoutHeight));
              }
            }}
          >
            <RotateCcw className="size-3" aria-hidden="true" /> 重排
          </Button>
        </div>

        <svg
          ref={svgRef}
          viewBox={`0 0 ${stageSize.width} ${stageSize.height}`}
          className="block size-full min-h-0 flex-1 select-none"
          onMouseDown={e => {
            if (e.target === e.currentTarget) {
              dragRef.current = {
                kind: 'pan',
                startX: e.clientX,
                startY: e.clientY,
                origX: pan.x,
                origY: pan.y,
              };
            }
          }}
          onMouseMove={e => {
            const drag = dragRef.current;
            if (!drag) return;
            const dx = (e.clientX - drag.startX) / zoom;
            const dy = (e.clientY - drag.startY) / zoom;
            if (drag.kind === 'pan') {
              setPan({ x: drag.origX + dx * zoom, y: drag.origY + dy * zoom });
            } else if (drag.kind === 'node' && drag.id) {
              setPositions(prev => {
                const next = new Map(prev);
                next.set(drag.id!, { x: drag.origX + dx, y: drag.origY + dy });
                return next;
              });
            }
          }}
          onMouseUp={() => {
            dragRef.current = null;
          }}
          onMouseLeave={() => {
            dragRef.current = null;
          }}
        >
          <defs>
            <marker
              id="susuro-kg-arrow"
              viewBox="0 0 10 10"
              refX="20"
              refY="5"
              markerWidth="5.5"
              markerHeight="5.5"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 10 5 L 0 9 z" fill="#64748b" />
            </marker>
            <marker
              id="susuro-kg-arrow-active"
              viewBox="0 0 10 10"
              refX="20"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 10 5 L 0 9 z" fill="#2563eb" />
            </marker>
          </defs>

          <g transform={`translate(${pan.x}, ${pan.y}) scale(${zoom})`}>
            {/* Edges (curved support + pill labels) */}
            {(graph?.relations ?? []).map(rel => {
              const s = positions.get(rel.sourceEntityId);
              const t = positions.get(rel.targetEntityId);
              if (!s || !t) return null;

              const dx = t.x - s.x;
              const dy = t.y - s.y;
              const dist = Math.max(1, Math.sqrt(dx * dx + dy * dy));
              const curveOffset = edgeCurves.get(rel.relationId) ?? 0;
              const nx = -dy / dist;
              const ny = dx / dist;
              const cx = (s.x + t.x) / 2 + nx * curveOffset;
              const cy = (s.y + t.y) / 2 + ny * curveOffset;
              const labelX = 0.25 * s.x + 0.5 * cx + 0.25 * t.x;
              const labelY = 0.25 * s.y + 0.5 * cy + 0.25 * t.y;

              const isSelected = selectedRelId === rel.relationId;
              const inSpotlight = !spotlightSet
                || rel.sourceEntityId === spotlightNodeId
                || rel.targetEntityId === spotlightNodeId;

              const baseOpacity = Math.max(0.28, Math.min(0.95, rel.confidence));
              const finalOpacity = isSelected ? 1 : inSpotlight ? baseOpacity : 0.12;
              const strokeWidth = isSelected ? 3.2 : 1.1 + rel.confidence * 2.1;

              const d = curveOffset === 0
                ? `M ${s.x} ${s.y} L ${t.x} ${t.y}`
                : `M ${s.x} ${s.y} Q ${cx} ${cy} ${t.x} ${t.y}`;

              return (
                <g
                  key={rel.relationId}
                  className="cursor-pointer"
                  style={{ opacity: finalOpacity, transition: 'opacity 150ms ease' }}
                  onClick={e => {
                    e.stopPropagation();
                    setSelectedRelId(rel.relationId);
                    setSelectedNodeId(null);
                  }}
                >
                  <path
                    d={d}
                    fill="none"
                    stroke={isSelected || (spotlightNodeId && inSpotlight) ? '#2563eb' : '#64748b'}
                    strokeWidth={strokeWidth}
                    markerEnd={isSelected ? 'url(#susuro-kg-arrow-active)' : 'url(#susuro-kg-arrow)'}
                  />
                  <rect
                    x={labelX - Math.min(44, rel.predicate.length * 5 + 6)}
                    y={labelY - 8}
                    width={Math.min(88, rel.predicate.length * 10 + 12)}
                    height={15}
                    rx={4}
                    className="fill-background/90 stroke-border"
                    strokeWidth={0.7}
                  />
                  <text
                    x={labelX}
                    y={labelY + 2.5}
                    textAnchor="middle"
                    fontSize="9.5"
                    className="fill-foreground/85"
                  >
                    {rel.predicate.length > 8 ? `${rel.predicate.slice(0, 8)}…` : rel.predicate}
                  </text>
                </g>
              );
            })}

            {/* Nodes */}
            {(graph?.entities ?? []).map(ent => {
              const pos = positions.get(ent.entityId);
              if (!pos) return null;
              const meta = TYPE_META[ent.entityType] ?? TYPE_META.Other;
              const radius = Math.min(26, 12 + Math.sqrt(ent.mentionCount) * 3.2);
              const isSelected = selectedNodeId === ent.entityId;
              const isSpotlighted = !spotlightSet || spotlightSet.has(ent.entityId);

              return (
                <g
                  key={ent.entityId}
                  transform={`translate(${pos.x}, ${pos.y})`}
                  className="cursor-grab active:cursor-grabbing"
                  style={{ opacity: isSpotlighted ? 1 : 0.2, transition: 'opacity 150ms ease' }}
                  onMouseEnter={() => setHoveredNodeId(ent.entityId)}
                  onMouseLeave={() => setHoveredNodeId(prev => (prev === ent.entityId ? null : prev))}
                  onMouseDown={e => {
                    e.stopPropagation();
                    dragRef.current = {
                      kind: 'node',
                      id: ent.entityId,
                      startX: e.clientX,
                      startY: e.clientY,
                      origX: pos.x,
                      origY: pos.y,
                    };
                    setSelectedNodeId(ent.entityId);
                    setSelectedRelId(null);
                  }}
                >
                  {isSelected ? (
                    <circle
                      r={radius + 5.5}
                      fill="none"
                      stroke={meta.color}
                      strokeWidth={2.5}
                      strokeOpacity={0.65}
                    />
                  ) : null}
                  <circle
                    r={radius}
                    fill={meta.color}
                    fillOpacity={0.92}
                    stroke="#ffffff"
                    strokeWidth={2}
                  />
                  <text
                    y={3.5}
                    textAnchor="middle"
                    fontSize="10"
                    fontWeight={600}
                    fill="#ffffff"
                  >
                    {ent.mentionCount}
                  </text>
                  <text
                    y={radius + 14}
                    textAnchor="middle"
                    fontSize="11.5"
                    fontWeight={isSelected ? 700 : 500}
                    className="fill-foreground"
                  >
                    {ent.canonicalName}
                  </text>
                </g>
              );
            })}
          </g>
        </svg>

        {graph && graph.entities.length > 0 && !inspectorOpen ? (
          <div className="pointer-events-none absolute bottom-2.5 left-3 rounded bg-background/80 px-2 py-1 text-[11px] text-muted-foreground backdrop-blur-xs">
            点击节点或关系边打开溯源详情 · 滚轮缩放 / 拖拽平移
          </div>
        ) : null}

        {(!graph || graph.entities.length === 0) ? (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 p-6 text-center text-xs text-muted-foreground">
            <p className="font-medium text-foreground">当前会话尚未形成知识图谱</p>
            <p>点击顶部「增量梳理」，系统会自动从真实群聊抽取出人物、概念、地点与关系图谱。</p>
          </div>
        ) : null}
      </div>

      {/* On-demand provenance & 1-hop inspector Sheet */}
      <Sheet
        open={inspectorOpen}
        onOpenChange={open => {
          if (!open) {
            setSelectedNodeId(null);
            setSelectedRelId(null);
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
                    关联原消息溯源（{selectedEntity.evidenceIds.length}）
                  </div>
                  {renderEvidenceList(selectedEntity.evidenceIds)}
                </div>
              </div>
            </>
          ) : selectedRelation ? (
            <>
              <SheetHeader className="border-b pr-10">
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
                    关联原消息溯源（{selectedRelation.evidenceIds.length}）
                  </div>
                  {renderEvidenceList(selectedRelation.evidenceIds)}
                </div>
              </div>
            </>
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  );
}
