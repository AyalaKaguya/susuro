'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MemoryGraphResponse } from '@susuro/contracts';
import { Crosshair, Maximize2, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { buildMemoryGraphLayout, type MemoryGraphLayout } from './memory-graph-layout';
import {
  buildMemoryGraphScene,
  updateSceneNodePosition,
  type MemoryGraphScene,
} from './memory-graph-projection';
import {
  clampZoom,
  computeCoreCamera,
  computeFitAllCamera,
  hitTestEdge,
  hitTestNode,
  renderMemoryGraph,
  screenToWorld,
  type CameraState,
} from './memory-graph-renderer';
import { TYPE_META } from './memory-graph-style';

const COLORS = {
  Person: TYPE_META.Person.color,
  Project: TYPE_META.Project.color,
  Concept: TYPE_META.Concept.color,
  Event: TYPE_META.Event.color,
  Place: TYPE_META.Place.color,
  Other: TYPE_META.Other.color,
};

const MAIN_THREAD_FALLBACK_LIMIT = 600;
const CAMERA_ANIMATION_MS = 240;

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

function easeOutCubic(t: number): number {
  const inv = 1 - t;
  return 1 - inv * inv * inv;
}

export function MemoryGraphStage({
  graph,
  selectedEntityId = null,
  onEntityClick,
  onRelationsClick,
}: {
  readonly graph: MemoryGraphResponse | null;
  readonly selectedEntityId?: string | null;
  readonly onEntityClick: (id: string) => void;
  readonly onRelationsClick: (ids: readonly string[]) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const actionsRef = useRef({ onEntityClick, onRelationsClick });
  actionsRef.current = { onEntityClick, onRelationsClick };

  const [error, setError] = useState<string | null>(null);
  const [layoutVersion, setLayoutVersion] = useState(0);
  const [isDark, setIsDark] = useState(detectDarkMode);
  const [layoutResult, setLayoutResult] = useState<{ key: string; layout: MemoryGraphLayout } | null>(null);
  const [visibleNodeCount, setVisibleNodeCount] = useState(0);

  const layoutRequestRef = useRef<string | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const sizeRef = useRef<{ width: number; height: number; dpr: number }>({ width: 960, height: 640, dpr: 1 });
  const cameraRef = useRef<CameraState>({ x: 0, y: 0, zoom: 1 });
  const animRef = useRef<{
    start: CameraState;
    target: CameraState;
    startTime: number;
    duration: number;
  } | null>(null);
  const cameraInitializedLayoutRef = useRef<string | null>(null);
  const wasHiddenRef = useRef(false);
  const renderRafRef = useRef(0);
  const lastStatusUpdateRef = useRef(0);
  const lastReportedVisibleRef = useRef(-1);

  const sceneRef = useRef<MemoryGraphScene | null>(null);
  const layoutRef = useRef<MemoryGraphLayout | null>(null);
  const isDarkRef = useRef(isDark);
  isDarkRef.current = isDark;

  const hoveredNodeIdxRef = useRef<number | null>(null);
  const hoveredEdgeIdxRef = useRef<number | null>(null);
  const selectedNodeIdxRef = useRef<number | null>(null);
  const selectedEdgeIdxRef = useRef<number | null>(null);
  const draggedPositionsRef = useRef(new Map<string, { x: number; y: number }>());

  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
    mode: 'pan' | 'node';
    nodeIdx: number | null;
  } | null>(null);

  const scheduleDraw = useCallback(() => {
    if (renderRafRef.current) return;
    renderRafRef.current = requestAnimationFrame(() => {
      renderRafRef.current = 0;
      const canvas = canvasRef.current;
      const scene = sceneRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const { width, height, dpr } = sizeRef.current;
      if (width < 16 || height < 16) return;

      const anim = animRef.current;
      if (anim) {
        const elapsed = performance.now() - anim.startTime;
        const progress = Math.min(1, elapsed / anim.duration);
        const eased = easeOutCubic(progress);
        cameraRef.current = {
          x: anim.start.x + (anim.target.x - anim.start.x) * eased,
          y: anim.start.y + (anim.target.y - anim.start.y) * eased,
          zoom: anim.start.zoom + (anim.target.zoom - anim.start.zoom) * eased,
        };
        if (progress >= 1) {
          animRef.current = null;
        }
      }

      if (!scene) {
        ctx.save();
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, width, height);
        ctx.restore();
        if (lastReportedVisibleRef.current !== 0) {
          lastReportedVisibleRef.current = 0;
          setVisibleNodeCount(0);
        }
        return;
      }

      const stats = renderMemoryGraph(ctx, scene, cameraRef.current, width, height, {
        isDark: isDarkRef.current,
        dpr,
        hoveredNodeIdx: hoveredNodeIdxRef.current,
        selectedNodeIdx: selectedNodeIdxRef.current,
        hoveredEdgeIdx: hoveredEdgeIdxRef.current,
        selectedEdgeIdx: selectedEdgeIdxRef.current,
      });

      const now = performance.now();
      if (
        stats.visibleNodeCount !== lastReportedVisibleRef.current
        && (animRef.current === null || now - lastStatusUpdateRef.current > 90)
      ) {
        lastReportedVisibleRef.current = stats.visibleNodeCount;
        lastStatusUpdateRef.current = now;
        setVisibleNodeCount(stats.visibleNodeCount);
      }

      if (animRef.current) {
        scheduleDraw();
      }
    });
  }, []);

  const animateCameraTo = useCallback((target: CameraState, duration = CAMERA_ANIMATION_MS) => {
    animRef.current = {
      start: { ...cameraRef.current },
      target: { x: target.x, y: target.y, zoom: clampZoom(target.zoom) },
      startTime: performance.now(),
      duration,
    };
    scheduleDraw();
  }, [scheduleDraw]);

  // Theme & ResizeObserver setup.
  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    const applySize = () => {
      const measured = measureContainer(container);
      if (!measured) {
        wasHiddenRef.current = true;
        return;
      }
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const changed =
        sizeRef.current.width !== measured.width
        || sizeRef.current.height !== measured.height
        || sizeRef.current.dpr !== dpr;
      sizeRef.current = { width: measured.width, height: measured.height, dpr };
      if (changed) {
        canvas.width = Math.max(1, Math.floor(measured.width * dpr));
        canvas.height = Math.max(1, Math.floor(measured.height * dpr));
      }
      if (wasHiddenRef.current) {
        wasHiddenRef.current = false;
        if (layoutRef.current && cameraInitializedLayoutRef.current !== layoutRequestRef.current) {
          cameraRef.current = computeCoreCamera(layoutRef.current, measured.width, measured.height);
          cameraInitializedLayoutRef.current = layoutRequestRef.current;
        }
      }
      scheduleDraw();
    };

    applySize();
    const resize = new ResizeObserver(() => {
      requestAnimationFrame(applySize);
    });
    resize.observe(container);

    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const updateTheme = () => {
      const dark = detectDarkMode();
      setIsDark(dark);
      isDarkRef.current = dark;
      scheduleDraw();
    };
    const classObserver = new MutationObserver(updateTheme);
    classObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    media.addEventListener('change', updateTheme);
    updateTheme();

    return () => {
      resize.disconnect();
      classObserver.disconnect();
      media.removeEventListener('change', updateTheme);
      if (renderRafRef.current) {
        cancelAnimationFrame(renderRafRef.current);
        renderRafRef.current = 0;
      }
    };
  }, [scheduleDraw]);

  // Cleanup worker on unmount.
  useEffect(() => () => {
    workerRef.current?.terminate();
    workerRef.current = null;
    layoutRequestRef.current = null;
  }, []);

  const topology = useMemo(() => graph ? JSON.stringify([
    graph.entities.map(entity => entity.entityId).sort(),
    graph.relations.map(relation => JSON.stringify([relation.sourceEntityId, relation.targetEntityId])).sort(),
  ]) : null, [graph]);
  const layoutKey = topology === null ? null : JSON.stringify([layoutVersion, topology]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !graph || layoutKey === null || layoutRequestRef.current === layoutKey) return;
    layoutRequestRef.current = layoutKey;
    draggedPositionsRef.current.clear();
    hoveredNodeIdxRef.current = null;
    hoveredEdgeIdxRef.current = null;
    selectedEdgeIdxRef.current = null;

    const measured = measureContainer(container);
    const args: Parameters<typeof buildMemoryGraphLayout> = [
      graph.entities.map(({ entityId, mentionCount }) => ({ entityId, mentionCount })),
      graph.relations.map(({ sourceEntityId, targetEntityId, weight, confidence }) => ({
        sourceEntityId,
        targetEntityId,
        weight,
        confidence,
      })),
      measured?.width ?? 960,
      measured?.height ?? 640,
    ];

    const fallback = () => {
      if (layoutRequestRef.current !== layoutKey) return;
      if (graph.entities.length > MAIN_THREAD_FALLBACK_LIMIT) {
        setError('图谱布局工作线程不可用，已跳过主线程计算以避免页面卡顿');
        return;
      }
      setError(null);
      setLayoutResult({ key: layoutKey, layout: buildMemoryGraphLayout(...args) });
    };

    try {
      const worker = workerRef.current ?? new Worker(new URL('./memory-graph-layout.worker.ts', import.meta.url));
      workerRef.current = worker;
      worker.onmessage = ({ data }: MessageEvent<{ key: string; layout: MemoryGraphLayout }>) => {
        if (data.key === layoutRequestRef.current) {
          setError(null);
          setLayoutResult(data);
        }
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

  const activeLayout = layoutResult?.key === layoutKey ? layoutResult.layout : null;
  layoutRef.current = activeLayout;

  const scene = useMemo(() => {
    if (!graph || !activeLayout) return null;
    return buildMemoryGraphScene(graph, activeLayout, COLORS, draggedPositionsRef.current);
  }, [graph, activeLayout]);

  useEffect(() => {
    sceneRef.current = scene;
    if (!scene || !activeLayout || !layoutKey) {
      scheduleDraw();
      return;
    }

    selectedNodeIdxRef.current = selectedEntityId
      ? (scene.nodeIndexById.get(selectedEntityId) ?? null)
      : null;

    if (cameraInitializedLayoutRef.current !== layoutKey) {
      const container = containerRef.current;
      const measured = container ? measureContainer(container) : null;
      if (measured) {
        animRef.current = null;
        cameraRef.current = computeCoreCamera(activeLayout, measured.width, measured.height);
        cameraInitializedLayoutRef.current = layoutKey;
      } else {
        wasHiddenRef.current = true;
      }
    }
    scheduleDraw();
  }, [scene, activeLayout, layoutKey, selectedEntityId, scheduleDraw]);

  // Sync external entity selection (e.g. clicking 1-hop neighbor in Sheet) & bring off-screen nodes into view.
  useEffect(() => {
    const currentScene = sceneRef.current;
    if (!currentScene) {
      selectedNodeIdxRef.current = null;
      return;
    }
    if (!selectedEntityId) {
      selectedNodeIdxRef.current = null;
      scheduleDraw();
      return;
    }
    const idx = currentScene.nodeIndexById.get(selectedEntityId) ?? null;
    selectedNodeIdxRef.current = idx;
    selectedEdgeIdxRef.current = null;

    if (idx !== null) {
      const node = currentScene.nodes[idx]!;
      const { width, height } = sizeRef.current;
      const cam = cameraRef.current;
      const halfW = (width * 0.5) / cam.zoom;
      const halfH = (height * 0.5) / cam.zoom;
      const marginX = halfW * 0.12;
      const marginY = halfH * 0.12;
      const inView =
        node.x >= cam.x - halfW + marginX
        && node.x <= cam.x + halfW - marginX
        && node.y >= cam.y - halfH + marginY
        && node.y <= cam.y + halfH - marginY;

      if (!inView || cam.zoom < 0.45) {
        animateCameraTo({
          x: node.x,
          y: node.y,
          zoom: Math.max(cam.zoom, 1.1),
        });
        return;
      }
    }
    scheduleDraw();
  }, [selectedEntityId, animateCameraTo, scheduleDraw]);

  // Native non-passive wheel zoom anchored to pointer position.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (event: WheelEvent) => {
      if (!sceneRef.current) return;
      event.preventDefault();
      animRef.current = null;

      const rect = canvas.getBoundingClientRect();
      const sx = event.clientX - rect.left;
      const sy = event.clientY - rect.top;
      const { width, height } = sizeRef.current;
      const cam = cameraRef.current;
      const worldBefore = screenToWorld(cam, sx, sy, width, height);

      const factor = Math.exp(-event.deltaY * 0.0014);
      const nextZoom = clampZoom(cam.zoom * factor);
      const nextX = worldBefore.x - (sx - width * 0.5) / nextZoom;
      const nextY = worldBefore.y - (sy - height * 0.5) / nextZoom;
      cameraRef.current = { x: nextX, y: nextY, zoom: nextZoom };
      scheduleDraw();
    };

    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [scheduleDraw]);

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const currentScene = sceneRef.current;
    const canvas = canvasRef.current;
    if (!currentScene || !canvas || event.button !== 0) return;

    const rect = canvas.getBoundingClientRect();
    const sx = event.clientX - rect.left;
    const sy = event.clientY - rect.top;
    const { width, height } = sizeRef.current;
    const world = screenToWorld(cameraRef.current, sx, sy, width, height);
    const hitNode = hitTestNode(currentScene, world.x, world.y, cameraRef.current.zoom);

    animRef.current = null;
    canvas.setPointerCapture(event.pointerId);
    dragStateRef.current = {
      pointerId: event.pointerId,
      startX: sx,
      startY: sy,
      lastX: sx,
      lastY: sy,
      moved: false,
      mode: hitNode !== null ? 'node' : 'pan',
      nodeIdx: hitNode,
    };
    canvas.style.cursor = 'grabbing';
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const currentScene = sceneRef.current;
    const canvas = canvasRef.current;
    if (!currentScene || !canvas) return;

    const rect = canvas.getBoundingClientRect();
    const sx = event.clientX - rect.left;
    const sy = event.clientY - rect.top;
    const { width, height } = sizeRef.current;
    const drag = dragStateRef.current;

    if (drag && drag.pointerId === event.pointerId) {
      const dxScreen = sx - drag.lastX;
      const dyScreen = sy - drag.lastY;
      drag.lastX = sx;
      drag.lastY = sy;
      if (Math.hypot(sx - drag.startX, sy - drag.startY) >= 4) {
        drag.moved = true;
      }

      if (drag.mode === 'node' && drag.nodeIdx !== null && drag.moved) {
        const world = screenToWorld(cameraRef.current, sx, sy, width, height);
        const node = currentScene.nodes[drag.nodeIdx]!;
        updateSceneNodePosition(currentScene, node.entityId, world.x, world.y);
        draggedPositionsRef.current.set(node.entityId, { x: world.x, y: world.y });
        scheduleDraw();
      } else if (drag.mode === 'pan') {
        const cam = cameraRef.current;
        cameraRef.current = {
          x: cam.x - dxScreen / cam.zoom,
          y: cam.y - dyScreen / cam.zoom,
          zoom: cam.zoom,
        };
        scheduleDraw();
      }
      return;
    }

    // Hover hit-testing.
    const world = screenToWorld(cameraRef.current, sx, sy, width, height);
    const hitNode = hitTestNode(currentScene, world.x, world.y, cameraRef.current.zoom);
    const hitEdge = hitNode === null
      ? hitTestEdge(currentScene, world.x, world.y, cameraRef.current.zoom)
      : null;

    const changed = hoveredNodeIdxRef.current !== hitNode || hoveredEdgeIdxRef.current !== hitEdge;
    hoveredNodeIdxRef.current = hitNode;
    hoveredEdgeIdxRef.current = hitEdge;
    canvas.style.cursor = (hitNode !== null || hitEdge !== null) ? 'pointer' : 'grab';
    if (changed) scheduleDraw();
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    const currentScene = sceneRef.current;
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;

    dragStateRef.current = null;
    if (canvas?.hasPointerCapture(event.pointerId)) {
      canvas.releasePointerCapture(event.pointerId);
    }

    if (!currentScene) return;
    const rect = canvas?.getBoundingClientRect();
    const sx = rect ? event.clientX - rect.left : drag.lastX;
    const sy = rect ? event.clientY - rect.top : drag.lastY;
    const { width, height } = sizeRef.current;
    const world = screenToWorld(cameraRef.current, sx, sy, width, height);

    if (!drag.moved) {
      if (drag.nodeIdx !== null) {
        const node = currentScene.nodes[drag.nodeIdx];
        if (node) {
          selectedNodeIdxRef.current = drag.nodeIdx;
          selectedEdgeIdxRef.current = null;
          actionsRef.current.onEntityClick(node.entityId);
          scheduleDraw();
        }
      } else {
        const hitEdge = hitTestEdge(currentScene, world.x, world.y, cameraRef.current.zoom);
        if (hitEdge !== null) {
          const edge = currentScene.edges[hitEdge];
          if (edge?.relationIds.length) {
            selectedEdgeIdxRef.current = hitEdge;
            selectedNodeIdxRef.current = null;
            actionsRef.current.onRelationsClick(edge.relationIds);
            scheduleDraw();
          }
        }
      }
    }

    if (canvas) {
      const hoverN = hitTestNode(currentScene, world.x, world.y, cameraRef.current.zoom);
      const hoverE = hoverN === null ? hitTestEdge(currentScene, world.x, world.y, cameraRef.current.zoom) : null;
      canvas.style.cursor = (hoverN !== null || hoverE !== null) ? 'pointer' : 'grab';
    }
  };

  const handlePointerLeave = () => {
    if (dragStateRef.current) return;
    const changed = hoveredNodeIdxRef.current !== null || hoveredEdgeIdxRef.current !== null;
    hoveredNodeIdxRef.current = null;
    hoveredEdgeIdxRef.current = null;
    if (canvasRef.current) canvasRef.current.style.cursor = 'grab';
    if (changed) scheduleDraw();
  };

  const totalNodes = graph?.entities.length ?? 0;
  const hasNodes = totalNodes > 0;
  const isComputingLayout = Boolean(graph && layoutKey && layoutResult?.key !== layoutKey && !error);

  return (
    <div className="relative min-h-80 flex-1 overflow-hidden rounded-lg border bg-background">
      <div ref={containerRef} className="absolute inset-0">
        <canvas
          ref={canvasRef}
          className="block size-full touch-none select-none"
          aria-label="知识图谱画布"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onPointerLeave={handlePointerLeave}
        />
      </div>

      {hasNodes ? (
        <div className="absolute top-2.5 right-2.5 z-10 flex flex-wrap items-center justify-end gap-1 rounded-md border bg-background/90 p-1 backdrop-blur-xs">
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="放大"
            onClick={() => {
              const cam = cameraRef.current;
              animateCameraTo({ ...cam, zoom: cam.zoom * 1.35 }, 180);
            }}
          >
            <ZoomIn className="size-3.5" />
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="缩小"
            onClick={() => {
              const cam = cameraRef.current;
              animateCameraTo({ ...cam, zoom: cam.zoom * 0.74 }, 180);
            }}
          >
            <ZoomOut className="size-3.5" />
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            title="回到核心区域"
            onClick={() => {
              const layout = layoutRef.current;
              if (!layout) return;
              const { width, height } = sizeRef.current;
              animateCameraTo(computeCoreCamera(layout, width, height));
            }}
          >
            <Crosshair className="size-3" aria-hidden="true" /> 核心区域
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            title="查看全部节点"
            onClick={() => {
              const layout = layoutRef.current;
              if (!layout) return;
              const { width, height } = sizeRef.current;
              animateCameraTo(computeFitAllCamera(layout, width, height));
            }}
          >
            <Maximize2 className="size-3" aria-hidden="true" /> 全景概览
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => {
              cameraInitializedLayoutRef.current = null;
              draggedPositionsRef.current.clear();
              setLayoutVersion(v => v + 1);
            }}
          >
            <RotateCcw className="size-3" aria-hidden="true" /> 重排
          </Button>
        </div>
      ) : null}

      {isComputingLayout ? (
        <div className="pointer-events-none absolute top-2.5 left-3 z-10 rounded-md border bg-background/90 px-2.5 py-1 text-[11px] text-muted-foreground backdrop-blur-xs">
          正在聚类与计算布局…
        </div>
      ) : null}

      {error ? (
        <Alert variant="destructive" className="absolute inset-x-3 bottom-3 max-w-sm">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : hasNodes ? (
        <p className="pointer-events-none absolute bottom-2.5 left-3 rounded bg-background/90 px-2 py-1 text-[11px] text-muted-foreground tabular-nums backdrop-blur-xs">
          当前视野 {visibleNodeCount} / {totalNodes} 节点 · 拖拽平移探索周边 · 滚轮缩放查看全景
        </p>
      ) : (
        <div className="pointer-events-none absolute inset-0 grid place-items-center p-6 text-center text-xs text-muted-foreground">
          {graph ? '没有符合当前条件的图谱节点' : '正在加载知识图谱…'}
        </div>
      )}
    </div>
  );
}
