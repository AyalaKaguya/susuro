import type { MemoryEntityType } from '@susuro/contracts';
import type { MemoryGraphLayout } from './memory-graph-layout';
import {
  packGridCell,
  type MemoryGraphScene,
  type RenderEdge,
  type RenderNode,
} from './memory-graph-projection';
import { ENTITY_TYPES } from './memory-graph-style';

export interface CameraState {
  x: number;
  y: number;
  zoom: number;
}

export interface RenderOptions {
  readonly isDark: boolean;
  readonly dpr: number;
  readonly hoveredNodeIdx: number | null;
  readonly selectedNodeIdx: number | null;
  readonly hoveredEdgeIdx: number | null;
  readonly selectedEdgeIdx: number | null;
}

export interface RenderStats {
  readonly visibleNodeCount: number;
  readonly visibleEdgeCount: number;
}

export function clampZoom(zoom: number): number {
  return Math.max(0.03, Math.min(5.0, zoom));
}

export function effectiveNodeRadius(baseRadius: number, zoom: number): number {
  const z = Math.max(0.03, zoom);
  const screenR = z < 1 ? baseRadius * Math.pow(z, 0.56) : baseRadius * Math.pow(z, 0.35);
  return screenR / z;
}

export function worldToScreen(
  camera: CameraState,
  wx: number,
  wy: number,
  viewportWidth: number,
  viewportHeight: number,
): { x: number; y: number } {
  return {
    x: (wx - camera.x) * camera.zoom + viewportWidth * 0.5,
    y: (wy - camera.y) * camera.zoom + viewportHeight * 0.5,
  };
}

export function screenToWorld(
  camera: CameraState,
  sx: number,
  sy: number,
  viewportWidth: number,
  viewportHeight: number,
): { x: number; y: number } {
  return {
    x: (sx - viewportWidth * 0.5) / camera.zoom + camera.x,
    y: (sy - viewportHeight * 0.5) / camera.zoom + camera.y,
  };
}

export function computeFitAllCamera(
  layout: Pick<MemoryGraphLayout, 'bounds'>,
  viewportWidth: number,
  viewportHeight: number,
): CameraState {
  const { minX, minY, maxX, maxY } = layout.bounds;
  const spanW = Math.max(80, maxX - minX);
  const spanH = Math.max(80, maxY - minY);
  const usableW = Math.max(120, viewportWidth - 88);
  const usableH = Math.max(120, viewportHeight - 88);
  const zoom = clampZoom(Math.min(1.6, Math.min(usableW / spanW, usableH / spanH)));
  return {
    x: (minX + maxX) * 0.5,
    y: (minY + maxY) * 0.5,
    zoom,
  };
}

export function computeCoreCamera(
  layout: Pick<MemoryGraphLayout, 'bounds' | 'coreRegion' | 'positions'>,
  viewportWidth: number,
  viewportHeight: number,
): CameraState {
  if (layout.positions.size <= 70) {
    return computeFitAllCamera(layout, viewportWidth, viewportHeight);
  }
  const { centerX, centerY, radius } = layout.coreRegion;
  const minSide = Math.max(180, Math.min(viewportWidth, viewportHeight));
  const rawZoom = minSide / (Math.max(80, radius) * 2.05);
  const zoom = Math.max(0.45, Math.min(2.6, rawZoom));
  return {
    x: centerX,
    y: centerY,
    zoom,
  };
}

function edgeControlPoint(
  s: RenderNode,
  t: RenderNode,
  curveOffset: number,
): { cx: number; cy: number; tangentX: number; tangentY: number } {
  const dx = t.x - s.x;
  const dy = t.y - s.y;
  const dist = Math.max(1e-4, Math.hypot(dx, dy));
  const nx = -dy / dist;
  const ny = dx / dist;
  const cx = (s.x + t.x) * 0.5 + nx * curveOffset;
  const cy = (s.y + t.y) * 0.5 + ny * curveOffset;
  return { cx, cy, tangentX: t.x - cx, tangentY: t.y - cy };
}

function appendArrowHead(
  ctx: CanvasRenderingContext2D,
  sx: number,
  sy: number,
  tx: number,
  ty: number,
  effTargetRadius: number,
  zoom: number,
  curveOffset: number,
): void {
  let dirX: number;
  let dirY: number;
  let spanLen: number;
  if (curveOffset !== 0) {
    const ctrl = edgeControlPoint({ x: sx, y: sy } as RenderNode, { x: tx, y: ty } as RenderNode, curveOffset);
    dirX = ctrl.tangentX;
    dirY = ctrl.tangentY;
    spanLen = Math.hypot(tx - sx, ty - sy);
  } else {
    dirX = tx - sx;
    dirY = ty - sy;
    spanLen = Math.hypot(dirX, dirY);
  }
  const dirLen = Math.hypot(dirX, dirY);
  const arrowLen = 5.5 / Math.pow(Math.max(0.4, zoom), 0.72);
  if (dirLen <= 1e-4 || spanLen <= effTargetRadius + arrowLen + 4 / Math.max(0.4, zoom)) return;

  const ux = dirX / dirLen;
  const uy = dirY / dirLen;
  const arrowHalfW = arrowLen * 0.44;
  const tipOffset = effTargetRadius + 1.2 / Math.max(0.5, zoom);
  const tipX = tx - ux * tipOffset;
  const tipY = ty - uy * tipOffset;
  const baseX = tipX - ux * arrowLen;
  const baseY = tipY - uy * arrowLen;
  const perpX = -uy * arrowHalfW;
  const perpY = ux * arrowHalfW;

  ctx.moveTo(tipX, tipY);
  ctx.lineTo(baseX + perpX, baseY + perpY);
  ctx.lineTo(baseX - perpX, baseY - perpY);
  ctx.closePath();
}

function truncateLabel(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  const chars = Array.from(text);
  let lo = 1;
  let hi = chars.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const candidate = `${chars.slice(0, mid).join('')}…`;
    if (ctx.measureText(candidate).width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return `${chars.slice(0, lo).join('')}…`;
}

export function renderMemoryGraph(
  ctx: CanvasRenderingContext2D,
  scene: MemoryGraphScene,
  camera: CameraState,
  viewportWidth: number,
  viewportHeight: number,
  options: RenderOptions,
): RenderStats {
  const { isDark, dpr, hoveredNodeIdx, selectedNodeIdx, hoveredEdgeIdx, selectedEdgeIdx } = options;

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, viewportWidth, viewportHeight);

  if (scene.nodes.length === 0) {
    ctx.restore();
    return { visibleNodeCount: 0, visibleEdgeCount: 0 };
  }

  ctx.translate(viewportWidth * 0.5, viewportHeight * 0.5);
  ctx.scale(camera.zoom, camera.zoom);
  ctx.translate(-camera.x, -camera.y);

  const halfW = (viewportWidth * 0.5) / camera.zoom;
  const halfH = (viewportHeight * 0.5) / camera.zoom;
  const cullPad = 80 / camera.zoom;
  const viewMinX = camera.x - halfW;
  const viewMaxX = camera.x + halfW;
  const viewMinY = camera.y - halfH;
  const viewMaxY = camera.y + halfH;
  const minX = viewMinX - cullPad;
  const maxX = viewMaxX + cullPad;
  const minY = viewMinY - cullPad;
  const maxY = viewMaxY + cullPad;

  const focusNodeIdx = hoveredNodeIdx ?? selectedNodeIdx;
  const focusEdgeIdx = focusNodeIdx === null ? (hoveredEdgeIdx ?? selectedEdgeIdx) : null;
  const hasActiveFocus = focusNodeIdx !== null || focusEdgeIdx !== null;

  const activeNodeSet = new Set<number>();
  const activeEdgeSet = new Set<number>();
  if (focusNodeIdx !== null) {
    activeNodeSet.add(focusNodeIdx);
    const adj = scene.neighborsByNode.get(focusNodeIdx);
    if (adj) {
      for (const nIdx of adj.neighborIndices) activeNodeSet.add(nIdx);
      for (const eIdx of adj.edgeIndices) activeEdgeSet.add(eIdx);
    }
  } else if (focusEdgeIdx !== null) {
    const edge = scene.edges[focusEdgeIdx];
    if (edge) {
      activeEdgeSet.add(focusEdgeIdx);
      activeNodeSet.add(edge.sourceIdx);
      activeNodeSet.add(edge.targetIdx);
    }
  }
  if (selectedNodeIdx !== null) activeNodeSet.add(selectedNodeIdx);

  // 1. Collect visible edges & draw in minimal batched paths.
  const visibleEdges: number[] = [];
  const straightEdges: RenderEdge[] = [];
  const curvedEdges: RenderEdge[] = [];
  const activeEdges: RenderEdge[] = [];

  for (let i = 0; i < scene.edges.length; i += 1) {
    const edge = scene.edges[i]!;
    const s = scene.nodes[edge.sourceIdx]!;
    const t = scene.nodes[edge.targetIdx]!;
    const pad = Math.abs(edge.curveOffset);
    const eMinX = Math.min(s.x, t.x) - pad;
    const eMaxX = Math.max(s.x, t.x) + pad;
    const eMinY = Math.min(s.y, t.y) - pad;
    const eMaxY = Math.max(s.y, t.y) + pad;
    if (eMaxX < minX || eMinX > maxX || eMaxY < minY || eMinY > maxY) continue;

    visibleEdges.push(i);
    if (hasActiveFocus && activeEdgeSet.has(i)) {
      activeEdges.push(edge);
    } else if (edge.curveOffset === 0) {
      straightEdges.push(edge);
    } else {
      curvedEdges.push(edge);
    }
  }

  const baseEdgeColor = isDark ? '148, 163, 184' : '155, 162, 175';
  const baseEdgeAlpha = hasActiveFocus
    ? (isDark ? 0.06 : 0.08)
    : camera.zoom < 0.32
      ? (isDark ? 0.14 : 0.15)
      : (isDark ? 0.18 : 0.24);

  ctx.lineWidth = Math.max(0.65, 0.9 / Math.sqrt(Math.max(0.25, camera.zoom)));
  ctx.strokeStyle = `rgba(${baseEdgeColor}, ${baseEdgeAlpha})`;

  if (straightEdges.length > 0) {
    ctx.beginPath();
    for (let i = 0; i < straightEdges.length; i += 1) {
      const edge = straightEdges[i]!;
      const s = scene.nodes[edge.sourceIdx]!;
      const t = scene.nodes[edge.targetIdx]!;
      ctx.moveTo(s.x, s.y);
      ctx.lineTo(t.x, t.y);
    }
    ctx.stroke();
  }

  if (curvedEdges.length > 0) {
    ctx.beginPath();
    for (let i = 0; i < curvedEdges.length; i += 1) {
      const edge = curvedEdges[i]!;
      const s = scene.nodes[edge.sourceIdx]!;
      const t = scene.nodes[edge.targetIdx]!;
      const ctrl = edgeControlPoint(s, t, edge.curveOffset);
      ctx.moveTo(s.x, s.y);
      ctx.quadraticCurveTo(ctrl.cx, ctrl.cy, t.x, t.y);
    }
    ctx.stroke();
  }

  // Batched miniature crisp arrowheads around target nodes.
  if (!hasActiveFocus && camera.zoom >= 0.45 && visibleEdges.length > 0) {
    ctx.fillStyle = isDark ? 'rgba(180, 195, 215, 0.52)' : 'rgba(90, 100, 118, 0.62)';
    ctx.beginPath();
    for (let i = 0; i < visibleEdges.length; i += 1) {
      const edge = scene.edges[visibleEdges[i]!]!;
      const s = scene.nodes[edge.sourceIdx]!;
      const t = scene.nodes[edge.targetIdx]!;
      const effTargetR = effectiveNodeRadius(t.radius, camera.zoom);
      appendArrowHead(ctx, s.x, s.y, t.x, t.y, effTargetR, camera.zoom, edge.curveOffset);
    }
    ctx.fill();
  }

  // Active 1-hop edges highlighted in accent blue.
  if (activeEdges.length > 0) {
    ctx.strokeStyle = '#3b82f6';
    ctx.lineWidth = Math.max(1.25, 1.7 / Math.sqrt(Math.max(0.3, camera.zoom)));
    ctx.beginPath();
    for (let i = 0; i < activeEdges.length; i += 1) {
      const edge = activeEdges[i]!;
      const s = scene.nodes[edge.sourceIdx]!;
      const t = scene.nodes[edge.targetIdx]!;
      ctx.moveTo(s.x, s.y);
      if (edge.curveOffset === 0) {
        ctx.lineTo(t.x, t.y);
      } else {
        const ctrl = edgeControlPoint(s, t, edge.curveOffset);
        ctx.quadraticCurveTo(ctrl.cx, ctrl.cy, t.x, t.y);
      }
    }
    ctx.stroke();

    if (camera.zoom >= 0.22) {
      ctx.fillStyle = '#3b82f6';
      ctx.beginPath();
      for (let i = 0; i < activeEdges.length; i += 1) {
        const edge = activeEdges[i]!;
        const s = scene.nodes[edge.sourceIdx]!;
        const t = scene.nodes[edge.targetIdx]!;
        const effTargetR = effectiveNodeRadius(t.radius, camera.zoom);
        appendArrowHead(ctx, s.x, s.y, t.x, t.y, effTargetR, camera.zoom, edge.curveOffset);
      }
      ctx.fill();
    }
  }

  // 2. Collect visible nodes & track exact in-viewport count using effective radii.
  const culledNodeIndices: number[] = [];
  let visibleNodeCount = 0;
  for (let i = 0; i < scene.nodes.length; i += 1) {
    const node = scene.nodes[i]!;
    const effR = effectiveNodeRadius(node.radius, camera.zoom);
    if (
      node.x + effR >= viewMinX
      && node.x - effR <= viewMaxX
      && node.y + effR >= viewMinY
      && node.y - effR <= viewMaxY
    ) {
      visibleNodeCount += 1;
    }
    if (
      node.x + effR < minX
      || node.x - effR > maxX
      || node.y + effR < minY
      || node.y - effR > maxY
    ) {
      continue;
    }
    culledNodeIndices.push(i);
  }

  const nodeStrokeColor = isDark ? '#0f172a' : '#ffffff';

  if (camera.zoom < 0.36 && !hasActiveFocus) {
    // Macro overview batching: 6 fill() calls by entity type with sub-linear radius scaling.
    const byType = new Map<MemoryEntityType, number[]>();
    for (const t of ENTITY_TYPES) byType.set(t, []);
    for (let k = 0; k < culledNodeIndices.length; k += 1) {
      const idx = culledNodeIndices[k]!;
      byType.get(scene.nodes[idx]!.entityType)!.push(idx);
    }
    for (const t of ENTITY_TYPES) {
      const bucket = byType.get(t)!;
      if (bucket.length === 0) continue;
      ctx.fillStyle = scene.nodes[bucket[0]!]!.color;
      ctx.beginPath();
      for (let k = 0; k < bucket.length; k += 1) {
        const node = scene.nodes[bucket[k]!]!;
        const effR = effectiveNodeRadius(node.radius, camera.zoom);
        ctx.moveTo(node.x + effR, node.y);
        ctx.arc(node.x, node.y, effR, 0, Math.PI * 2);
      }
      ctx.fill();
    }
  } else {
    ctx.lineWidth = 1.15 / camera.zoom;
    ctx.strokeStyle = nodeStrokeColor;
    for (let k = 0; k < culledNodeIndices.length; k += 1) {
      const idx = culledNodeIndices[k]!;
      const node = scene.nodes[idx]!;
      const effR = effectiveNodeRadius(node.radius, camera.zoom);
      const dimmed = hasActiveFocus && !activeNodeSet.has(idx);
      ctx.globalAlpha = dimmed ? 0.22 : 1;
      ctx.fillStyle = node.color;
      ctx.beginPath();
      ctx.arc(node.x, node.y, effR, 0, Math.PI * 2);
      ctx.fill();
      if (effR * camera.zoom >= 2.2) {
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
  }

  // Highlight ring on hovered / selected node.
  const highlightRings = [selectedNodeIdx, hoveredNodeIdx].filter(
    (idx): idx is number => idx !== null && idx >= 0 && idx < scene.nodes.length,
  );
  if (highlightRings.length > 0) {
    ctx.strokeStyle = '#3b82f6';
    ctx.lineWidth = 2.6 / camera.zoom;
    for (const idx of new Set(highlightRings)) {
      const node = scene.nodes[idx]!;
      const effR = effectiveNodeRadius(node.radius, camera.zoom);
      ctx.beginPath();
      ctx.arc(node.x, node.y, effR + 3.5 / camera.zoom, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  // 3. Switch to crisp screen space for borderless haloed labels & active edge predicate pills.
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  if (activeEdges.length > 0 && camera.zoom >= 0.28) {
    const labelEdges = activeEdges.slice(0, 24);
    ctx.font = '500 11px system-ui, -apple-system, "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const pillBg = isDark ? 'rgba(15, 23, 42, 0.92)' : 'rgba(255, 255, 255, 0.94)';
    const pillStroke = isDark ? 'rgba(59, 130, 246, 0.5)' : 'rgba(59, 130, 246, 0.45)';
    const pillText = isDark ? '#f8fafc' : '#1e293b';

    for (const edge of labelEdges) {
      const s = scene.nodes[edge.sourceIdx]!;
      const t = scene.nodes[edge.targetIdx]!;
      let wx = (s.x + t.x) * 0.5;
      let wy = (s.y + t.y) * 0.5;
      if (edge.curveOffset !== 0) {
        const ctrl = edgeControlPoint(s, t, edge.curveOffset);
        wx = 0.25 * s.x + 0.5 * ctrl.cx + 0.25 * t.x;
        wy = 0.25 * s.y + 0.5 * ctrl.cy + 0.25 * t.y;
      }
      const pos = worldToScreen(camera, wx, wy, viewportWidth, viewportHeight);
      if (pos.x < -60 || pos.x > viewportWidth + 60 || pos.y < -24 || pos.y > viewportHeight + 24) continue;
      const text = truncateLabel(ctx, edge.primaryPredicate, 130);
      const metrics = ctx.measureText(text);
      const pw = metrics.width + 10;
      const ph = 18;
      ctx.fillStyle = pillBg;
      ctx.strokeStyle = pillStroke;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(pos.x - pw * 0.5, pos.y - ph * 0.5, pw, ph, 4);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = pillText;
      ctx.fillText(text, pos.x, pos.y);
    }
  }

  if (camera.zoom >= 0.36 || hasActiveFocus) {
    const labelCandidates: number[] = [];
    for (let k = 0; k < culledNodeIndices.length; k += 1) {
      const idx = culledNodeIndices[k]!;
      if (camera.zoom >= 0.36 || activeNodeSet.has(idx)) {
        labelCandidates.push(idx);
      }
    }

    labelCandidates.sort((a, b) => {
      const aSel = a === hoveredNodeIdx || a === selectedNodeIdx ? 2 : activeNodeSet.has(a) ? 1 : 0;
      const bSel = b === hoveredNodeIdx || b === selectedNodeIdx ? 2 : activeNodeSet.has(b) ? 1 : 0;
      if (aSel !== bSel) return bSel - aSel;
      return scene.nodes[b]!.importance - scene.nodes[a]!.importance || a - b;
    });

    const placedBoxes: Array<{ l: number; t: number; r: number; b: number }> = [];
    const haloStyle = isDark ? 'rgba(11, 15, 25, 0.94)' : 'rgba(255, 255, 255, 0.94)';
    const textFill = isDark ? '#f1f5f9' : '#1f2937';
    const baseLabelAlpha = camera.zoom >= 0.52
      ? 1
      : Math.max(0, Math.min(1, (camera.zoom - 0.36) / 0.16));

    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.lineJoin = 'round';
    ctx.miterLimit = 2;

    for (let k = 0; k < labelCandidates.length; k += 1) {
      const idx = labelCandidates[k]!;
      const node = scene.nodes[idx]!;
      const isFocused = idx === hoveredNodeIdx || idx === selectedNodeIdx || activeNodeSet.has(idx);
      if (hasActiveFocus && !isFocused) continue;

      const alpha = isFocused ? 1 : baseLabelAlpha;
      if (alpha <= 0.02) continue;

      const screenPos = worldToScreen(camera, node.x, node.y, viewportWidth, viewportHeight);
      const effR = effectiveNodeRadius(node.radius, camera.zoom);
      const screenR = effR * camera.zoom;
      if (
        screenPos.x < -80
        || screenPos.x > viewportWidth + 80
        || screenPos.y < -30
        || screenPos.y > viewportHeight + 30
      ) {
        continue;
      }

      const isHubOrActive = isFocused || node.radius >= 11;
      const fontSize = Math.round(Math.max(10.5, Math.min(13.5, 9.8 + screenR * 0.17)) * 10) / 10;
      ctx.font = `${isHubOrActive ? 600 : 500} ${fontSize}px system-ui, -apple-system, "Segoe UI", sans-serif`;

      const label = truncateLabel(ctx, node.canonicalName, 148);
      const textWidth = ctx.measureText(label).width;
      const lx = screenPos.x;
      const ly = screenPos.y + screenR + 3;

      const box = {
        l: lx - textWidth * 0.5 - 1,
        t: ly,
        r: lx + textWidth * 0.5 + 1,
        b: ly + fontSize,
      };

      if (idx !== hoveredNodeIdx && idx !== selectedNodeIdx) {
        let overlaps = false;
        for (let p = 0; p < placedBoxes.length; p += 1) {
          const other = placedBoxes[p]!;
          if (box.l < other.r && box.r > other.l && box.t < other.b && box.b > other.t) {
            overlaps = true;
            break;
          }
        }
        if (overlaps) continue;
      }

      placedBoxes.push(box);
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = haloStyle;
      ctx.lineWidth = 2.6;
      ctx.strokeText(label, lx, ly);
      ctx.fillStyle = textFill;
      ctx.fillText(label, lx, ly);
    }
    ctx.globalAlpha = 1;
  }

  ctx.restore();
  return { visibleNodeCount, visibleEdgeCount: visibleEdges.length };
}

export function hitTestNode(
  scene: MemoryGraphScene,
  worldX: number,
  worldY: number,
  zoom: number,
): number | null {
  const cellSize = scene.spatialGrid.cellSize;
  const maxEffR = effectiveNodeRadius(20, zoom);
  const searchPad = maxEffR + 8 + 6 / Math.max(0.05, zoom);
  const minGx = Math.floor((worldX - searchPad) / cellSize);
  const maxGx = Math.floor((worldX + searchPad) / cellSize);
  const minGy = Math.floor((worldY - searchPad) / cellSize);
  const maxGy = Math.floor((worldY + searchPad) / cellSize);
  const hitSlop = Math.max(4 / Math.max(0.05, zoom), 2);

  let bestIdx: number | null = null;
  for (let gx = minGx; gx <= maxGx; gx += 1) {
    for (let gy = minGy; gy <= maxGy; gy += 1) {
      const bucket = scene.spatialGrid.cells.get(packGridCell(gx, gy));
      if (!bucket) continue;
      for (let i = 0; i < bucket.length; i += 1) {
        const idx = bucket[i]!;
        const node = scene.nodes[idx]!;
        const hitR = effectiveNodeRadius(node.radius, zoom) + hitSlop;
        const dx = worldX - node.x;
        const dy = worldY - node.y;
        if (dx * dx + dy * dy <= hitR * hitR) {
          if (bestIdx === null || idx > bestIdx) bestIdx = idx;
        }
      }
    }
  }
  return bestIdx;
}

function distToSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-6) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function distToQuadCurve(
  px: number,
  py: number,
  s: RenderNode,
  t: RenderNode,
  curveOffset: number,
): number {
  const ctrl = edgeControlPoint(s, t, curveOffset);
  let minD = Infinity;
  let prevX = s.x;
  let prevY = s.y;
  const STEPS = 6;
  for (let step = 1; step <= STEPS; step += 1) {
    const u = step / STEPS;
    const inv = 1 - u;
    const nx = inv * inv * s.x + 2 * inv * u * ctrl.cx + u * u * t.x;
    const ny = inv * inv * s.y + 2 * inv * u * ctrl.cy + u * u * t.y;
    const d = distToSegment(px, py, prevX, prevY, nx, ny);
    if (d < minD) minD = d;
    prevX = nx;
    prevY = ny;
  }
  return minD;
}

export function hitTestEdge(
  scene: MemoryGraphScene,
  worldX: number,
  worldY: number,
  zoom: number,
): number | null {
  const maxDist = 6 / Math.max(0.1, zoom);
  const aabbPad = 8 / Math.max(0.1, zoom);
  let bestIdx: number | null = null;
  let bestDist = maxDist;

  for (let i = 0; i < scene.edges.length; i += 1) {
    const edge = scene.edges[i]!;
    const s = scene.nodes[edge.sourceIdx]!;
    const t = scene.nodes[edge.targetIdx]!;
    const pad = aabbPad + Math.abs(edge.curveOffset);
    if (
      worldX < Math.min(s.x, t.x) - pad
      || worldX > Math.max(s.x, t.x) + pad
      || worldY < Math.min(s.y, t.y) - pad
      || worldY > Math.max(s.y, t.y) + pad
    ) {
      continue;
    }
    const d = edge.curveOffset === 0
      ? distToSegment(worldX, worldY, s.x, s.y, t.x, t.y)
      : distToQuadCurve(worldX, worldY, s, t, edge.curveOffset);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return bestIdx;
}
