'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { MemoryGraphResponse } from '@susuro/contracts';
import type { Graph, IElementEvent } from '@antv/g6';
import { Maximize2, Minimize2, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { buildMemoryGraphLayout } from './memory-graph-layout';
import { buildMemoryGraphProjection } from './memory-graph-projection';
import { TYPE_META } from './memory-graph-style';

type Layout = ReturnType<typeof buildMemoryGraphLayout>;
type Projection = ReturnType<typeof buildMemoryGraphProjection>;
const COLORS = {
  Person: TYPE_META.Person.color,
  Project: TYPE_META.Project.color,
  Concept: TYPE_META.Concept.color,
  Event: TYPE_META.Event.color,
  Place: TYPE_META.Place.color,
  Other: TYPE_META.Other.color,
};
const EMPTY_GROUPS = new Set<string>();
const AUTO_COLLAPSE_THRESHOLD = 120;
const MAIN_THREAD_FALLBACK_LIMIT = 150;

function detectDarkMode(): boolean {
  if (typeof window === 'undefined') return false;
  return document.documentElement.classList.contains('dark')
    || window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function measureContainer(container: HTMLElement): { width: number; height: number } | null {
  const rect = container.getBoundingClientRect();
  const width = Math.floor(rect.width);
  const height = Math.floor(rect.height);
  if (width < 16 || height < 16) return null;
  return { width, height };
}

function syncCanvasSize(
  instance: Graph,
  container: HTMLElement,
): { changed: boolean; prevWidth: number; prevHeight: number; width: number; height: number } | null {
  if (instance.destroyed) return null;
  const measured = measureContainer(container);
  if (!measured) return null;
  const [prevWidth, prevHeight] = instance.getSize();
  const changed = Math.abs(prevWidth - measured.width) >= 1 || Math.abs(prevHeight - measured.height) >= 1;
  if (changed) {
    instance.setSize(measured.width, measured.height);
  }
  return {
    changed,
    prevWidth,
    prevHeight,
    width: measured.width,
    height: measured.height,
  };
}

export function MemoryGraphStage({
  graph,
  onEntityClick,
  onRelationsClick,
}: {
  readonly graph: MemoryGraphResponse | null;
  readonly onEntityClick: (id: string) => void;
  readonly onRelationsClick: (ids: readonly string[]) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const visibleProjection = useRef<Projection | null>(null);
  const lastRenderedSignature = useRef<string | null>(null);
  const actions = useRef({ onEntityClick, onRelationsClick });
  actions.current = { onEntityClick, onRelationsClick };
  const [renderer, setRenderer] = useState<Graph | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [layoutVersion, setLayoutVersion] = useState(0);
  const [viewportVersion, setViewportVersion] = useState(0);
  const [isDark, setIsDark] = useState(detectDarkMode);
  const [expanded, setExpanded] = useState<ReadonlySet<string> | 'auto' | 'all'>('auto');
  const [layoutResult, setLayoutResult] = useState<{ key: string; layout: Layout } | null>(null);
  const layoutRequest = useRef<string | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const queue = useRef(Promise.resolve());
  const fitRequested = useRef(true);
  const focusRequested = useRef<string | null>(null);
  const wasHiddenRef = useRef(false);
  const dragging = useRef(false);
  const draggedPositions = useRef(new Map<string, { x: number; y: number }>());

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let disposed = false;
    let instance: Graph | undefined;
    let resizeRaf = 0;
    const colors = window.matchMedia('(prefers-color-scheme: dark)');
    const scheduleResize = () => {
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        if (disposed || !instance || instance.destroyed) return;
        const measured = measureContainer(container);
        if (!measured) {
          wasHiddenRef.current = true;
          return;
        }
        const recoveredFromHidden = wasHiddenRef.current;
        wasHiddenRef.current = false;
        if (!instance.rendered) {
          instance.setSize(measured.width, measured.height);
          setViewportVersion(v => v + 1);
          return;
        }
        queue.current = queue.current.then(async () => {
          if (disposed || !instance || instance.destroyed) return;
          const resized = syncCanvasSize(instance, container);
          if (recoveredFromHidden) {
            if (lastRenderedSignature.current === null) {
              setViewportVersion(v => v + 1);
            }
            if (resized?.changed || fitRequested.current) {
              fitRequested.current = false;
              await instance.fitView({ when: 'always' }, false);
            } else {
              await instance.translateBy([0, 0], false);
            }
            return;
          }
          if (resized?.changed) {
            if (
              Math.abs(resized.height - resized.prevHeight) > 40
              || Math.abs(resized.width - resized.prevWidth) > 40
            ) {
              await instance.fitView({ when: 'always' }, false);
            } else {
              await instance.translateBy([0, 0], false);
            }
          }
        }).catch(() => {
          // Ignore transient resize errors if graph is mid-teardown.
        });
      });
    };
    const resize = new ResizeObserver(scheduleResize);
    const updateTheme = () => {
      const dark = detectDarkMode();
      setIsDark(dark);
      instance?.setTheme(dark ? 'dark' : 'light');
    };
    const classObserver = new MutationObserver(updateTheme);
    classObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    setIsDark(detectDarkMode());

    void import('@antv/g6').then(({ EdgeEvent, Graph, NodeEvent }) => {
      if (disposed) return;
      const dark = detectDarkMode();
      const initialSize = measureContainer(container);
      if (!initialSize) wasHiddenRef.current = true;
      instance = new Graph({
        container,
        ...(initialSize ? { width: initialSize.width, height: initialSize.height } : {}),
        padding: [52, 24, 40, 24],
        zoomRange: [0.02, 4],
        animation: false,
        theme: dark ? 'dark' : 'light',
        devicePixelRatio: Math.min(window.devicePixelRatio || 1, 2),
        node: {
          style: {
            cursor: 'pointer',
            labelFill: dark ? '#f8fafc' : '#172033',
            labelFontSize: 13,
            labelOffsetY: 6,
            labelMaxWidth: 164,
          },
          state: { active: { halo: true, haloStroke: '#3b82f6', haloLineWidth: 6 } },
        },
        edge: {
          style: { cursor: 'pointer', label: false, increasedLineWidthForHitTesting: 6 },
          state: {
            active: { stroke: '#3b82f6', strokeOpacity: 1 },
            'edge-hover': { label: true, stroke: '#3b82f6', strokeOpacity: 1 },
          },
        },
        behaviors: [
          'drag-canvas',
          { type: 'zoom-canvas', preventDefault: true },
          {
            type: 'drag-element',
            enable: (event: IElementEvent) => visibleProjection.current?.nodeEntities.has(event.target.id) ?? false,
          },
          {
            type: 'hover-activate',
            key: 'highlight-neighbors',
            degree: 1,
            animation: false,
            enable: (event: IElementEvent) => event.targetType === 'node',
          },
          {
            type: 'hover-activate',
            key: 'show-edge-label',
            state: 'edge-hover',
            animation: false,
            enable: (event: IElementEvent) => event.targetType === 'edge',
          },
          { type: 'optimize-viewport-transform', shapes: { node: ['key'] } },
          { type: 'auto-adapt-label', padding: 2, throttle: 80 },
        ],
      });
      instance.on(NodeEvent.DRAG_START, () => { dragging.current = true; });
      instance.on(NodeEvent.DRAG_END, (event: IElementEvent) => {
        const id = event.target.id;
        if (!instance || !visibleProjection.current?.nodeEntities.has(id)) return;
        const [x, y] = instance.getElementPosition(id);
        draggedPositions.current.set(id, { x, y });
      });
      instance.on(NodeEvent.POINTER_DOWN, () => { dragging.current = false; });
      instance.on(NodeEvent.CLICK, (event: IElementEvent) => {
        if (dragging.current) return;
        const id = event.target.id;
        const group = visibleProjection.current?.nodeGroups.get(id);
        if (group) {
          focusRequested.current = group;
          setExpanded(previous => {
            if (previous === 'all') return 'all';
            if (previous === 'auto') {
              return new Set([group]);
            }
            return new Set([...previous, group]);
          });
          return;
        }
        const entity = visibleProjection.current?.nodeEntities.get(id);
        if (entity) actions.current.onEntityClick(entity);
      });
      instance.on(EdgeEvent.CLICK, (event: IElementEvent) => {
        const relations = visibleProjection.current?.edgeRelations.get(event.target.id);
        if (relations?.length) actions.current.onRelationsClick(relations);
      });
      resize.observe(container);
      colors.addEventListener('change', updateTheme);
      setRenderer(instance);
    }).catch(() => {
      if (!disposed) setError('无法初始化图谱画布');
    });

    return () => {
      disposed = true;
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      resize.disconnect();
      classObserver.disconnect();
      colors.removeEventListener('change', updateTheme);
      instance?.destroy();
    };
  }, []);

  useEffect(() => () => {
    workerRef.current?.terminate();
    workerRef.current = null;
    layoutRequest.current = null;
  }, []);

  const topology = useMemo(() => graph ? JSON.stringify([
    graph.entities.map(entity => entity.entityId).sort(),
    graph.relations.map(relation => JSON.stringify([relation.sourceEntityId, relation.targetEntityId])).sort(),
  ]) : null, [graph]);
  const layoutKey = topology === null ? null : JSON.stringify([layoutVersion, topology]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !graph || layoutKey === null || layoutRequest.current === layoutKey) return;
    layoutRequest.current = layoutKey;
    draggedPositions.current.clear();
    const args: Parameters<typeof buildMemoryGraphLayout> = [
      graph.entities.map(({ entityId, mentionCount }) => ({ entityId, mentionCount })),
      graph.relations.map(({ sourceEntityId, targetEntityId }) => ({ sourceEntityId, targetEntityId })),
      container.clientWidth || 960,
      container.clientHeight || 640,
    ];
    const fallback = () => {
      if (layoutRequest.current !== layoutKey) return;
      if (graph.entities.length > MAIN_THREAD_FALLBACK_LIMIT) {
        setError('图谱布局工作线程不可用，已跳过主线程计算以避免页面卡顿');
        return;
      }
      setLayoutResult({ key: layoutKey, layout: buildMemoryGraphLayout(...args) });
    };
    try {
      const worker = workerRef.current ?? new Worker(new URL('./memory-graph-layout.worker.ts', import.meta.url));
      workerRef.current = worker;
      worker.onmessage = ({ data }: MessageEvent<{ key: string; layout: Layout }>) => {
        if (data.key === layoutRequest.current) setLayoutResult(data);
      };
      worker.onerror = () => {
        worker.terminate();
        workerRef.current = null;
        fallback();
      };
      worker.postMessage({ key: layoutKey, args });
    } catch {
      fallback();
    }
  }, [graph, layoutKey]);

  const layout = layoutResult?.key === layoutKey ? layoutResult.layout : null;
  const groups = useMemo(() => layout?.groups.filter(group => group.entityIds.length > 1) ?? [], [layout]);
  const entityCount = graph?.entities.length ?? 0;
  const expandedGroups = useMemo(() => {
    if (expanded === 'all') return new Set(groups.map(group => group.id));
    if (expanded === 'auto') {
      // Large graphs default to collapsed community cards for instant initial render.
      return entityCount > AUTO_COLLAPSE_THRESHOLD ? EMPTY_GROUPS : new Set(groups.map(group => group.id));
    }
    return expanded;
  }, [groups, expanded, entityCount]);
  const projection = useMemo(
    () => graph && layout ? buildMemoryGraphProjection(graph, layout, expandedGroups, COLORS, isDark) : null,
    [graph, layout, expandedGroups, isDark],
  );
  const projectionSignature = useMemo(() => {
    if (!projection || !layoutKey) return null;
    const nodeIds = (projection.data.nodes ?? []).map(n => n.id).join(',');
    const edgeCount = projection.data.edges?.length ?? 0;
    return `${layoutKey}|${isDark ? 'dark' : 'light'}|${projection.compactMode ? 1 : 0}|${nodeIds}|${edgeCount}`;
  }, [projection, layoutKey, isDark]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !renderer || !projection || !layout || !projectionSignature) return;
    if (!measureContainer(container)) {
      wasHiddenRef.current = true;
      fitRequested.current = true;
      return;
    }
    if (lastRenderedSignature.current === projectionSignature) {
      visibleProjection.current = projection;
      return;
    }
    let outdated = false;
    queue.current = queue.current.then(async () => {
      if (outdated || renderer.destroyed) return;
      if (!measureContainer(container)) {
        wasHiddenRef.current = true;
        fitRequested.current = true;
        return;
      }
      const wasInitialRender = !renderer.rendered;
      const nodes = projection.data.nodes?.map(node => {
        const position = draggedPositions.current.get(node.id);
        return position ? { ...node, style: { ...node.style, ...position } } : node;
      });
      syncCanvasSize(renderer, container);
      renderer.setData({ ...projection.data, nodes });
      if (renderer.rendered) await renderer.draw();
      else await renderer.render();
      if (renderer.destroyed) return;
      visibleProjection.current = projection;
      lastRenderedSignature.current = projectionSignature;
      if (outdated) return;
      syncCanvasSize(renderer, container);
      if (fitRequested.current) {
        fitRequested.current = false;
        if (projection.data.nodes?.length) await renderer.fitView({ when: 'always' }, false);
      }
      if (wasInitialRender && !renderer.destroyed && !outdated) {
        requestAnimationFrame(() => {
          if (outdated || renderer.destroyed) return;
          const postPaint = syncCanvasSize(renderer, container);
          if (postPaint?.changed && projection.data.nodes?.length) {
            queue.current = queue.current.then(async () => {
              if (!outdated && !renderer.destroyed) {
                await renderer.fitView({ when: 'always' }, false);
              }
            }).catch(() => {});
          }
        });
      }
      const group = focusRequested.current;
      focusRequested.current = null;
      if (group && !renderer.destroyed) {
        const members = new Set(layout.groups.find(item => item.id === group)?.entityIds);
        const ids = [...projection.nodeEntities].filter(([, id]) => members.has(id)).map(([id]) => id);
        if (ids.length) {
          if (renderer.getZoom() < 0.65) await renderer.zoomTo(0.65, false);
          if (!renderer.destroyed) await renderer.focusElement(ids, false);
        }
      }
      if (!renderer.destroyed && !outdated) setError(null);
    }).catch(() => {
      if (!renderer.destroyed && !outdated) setError('无法绘制当前图谱');
    });
    return () => { outdated = true; };
  }, [renderer, projection, layout, projectionSignature, viewportVersion]);

  const runViewAction = (action: (instance: Graph) => Promise<void>) => {
    queue.current = queue.current.then(async () => {
      if (renderer?.rendered && !renderer.destroyed) await action(renderer);
    }).catch(() => {
      if (renderer && !renderer.destroyed) setError('无法更新图谱视图');
    });
  };

  const hasNodes = Boolean(graph?.entities.length);
  const hasExpandedGroups = groups.some(group => expandedGroups.has(group.id));

  return (
    <div className="relative min-h-80 flex-1 overflow-hidden rounded-lg border bg-background bg-[radial-gradient(circle,var(--border)_1px,transparent_1px)] bg-size-[20px_20px]">
      <div ref={containerRef} className="absolute inset-0 touch-none" aria-label="知识图谱画布" />
      {hasNodes ? (
        <div className="absolute top-2.5 right-2.5 z-10 flex flex-wrap items-center justify-end gap-1 rounded-md border bg-background/90 p-1 backdrop-blur-xs">
          <Button type="button" size="icon-xs" variant="ghost" aria-label="放大" onClick={() => runViewAction(instance => instance.zoomBy(1.25, false))}>
            <ZoomIn className="size-3.5" />
          </Button>
          <Button type="button" size="icon-xs" variant="ghost" aria-label="缩小" onClick={() => runViewAction(instance => instance.zoomBy(0.8, false))}>
            <ZoomOut className="size-3.5" />
          </Button>
          <Button type="button" size="icon-xs" variant="ghost" aria-label="适应全部节点" title="适应全部节点" onClick={() => runViewAction(instance => instance.fitView({ when: 'always' }, false))}>
            <Maximize2 className="size-3.5" />
          </Button>
          {hasExpandedGroups ? (
            <Button type="button" size="xs" variant="ghost" onClick={() => {
              fitRequested.current = true;
              focusRequested.current = null;
              setExpanded(EMPTY_GROUPS);
            }}>
              <Minimize2 className="size-3" aria-hidden="true" /> 收起分组
            </Button>
          ) : groups.length > 0 ? (
            <Button type="button" size="xs" variant="ghost" onClick={() => {
              fitRequested.current = true;
              focusRequested.current = null;
              setExpanded('all');
            }}>
              展开全部
            </Button>
          ) : null}
          <Button type="button" size="xs" variant="ghost" onClick={() => {
            fitRequested.current = true;
            setLayoutVersion(version => version + 1);
          }}>
            <RotateCcw className="size-3" aria-hidden="true" /> 重排
          </Button>
        </div>
      ) : null}
      {error ? (
        <Alert variant="destructive" className="absolute inset-x-3 bottom-3 max-w-sm"><AlertDescription>{error}</AlertDescription></Alert>
      ) : hasNodes ? (
        <p className="pointer-events-none absolute bottom-2.5 left-3 rounded bg-background/90 px-2 py-1 text-[11px] text-muted-foreground">
          点击分组展开 · 点击节点或连线查看详情 · 滚轮缩放 / 拖拽平移
        </p>
      ) : (
        <div className="pointer-events-none absolute inset-0 grid place-items-center p-6 text-center text-xs text-muted-foreground">
          {graph ? '没有符合当前条件的图谱节点' : '正在加载知识图谱…'}
        </div>
      )}
    </div>
  );
}
