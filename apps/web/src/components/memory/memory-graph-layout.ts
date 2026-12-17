import type { MemoryEntityRecord, MemoryRelationRecord } from '@susuro/contracts';

export type LayoutEntity = Pick<MemoryEntityRecord, 'entityId' | 'mentionCount'>;
export type LayoutRelation = Pick<MemoryRelationRecord, 'sourceEntityId' | 'targetEntityId'> & {
  readonly weight?: number;
  readonly confidence?: number;
};

export interface LayoutNodePlacement {
  readonly x: number;
  readonly y: number;
  readonly radius: number;
  readonly degree: number;
  readonly communityId: string;
  readonly importance: number;
}

export interface CoreViewportHint {
  readonly centerX: number;
  readonly centerY: number;
  readonly radius: number;
  readonly coreEntityIds: readonly string[];
}

export interface MemoryGraphLayout {
  readonly positions: ReadonlyMap<string, LayoutNodePlacement>;
  readonly communities: ReadonlyArray<{ readonly id: string; readonly entityIds: readonly string[] }>;
  readonly bounds: {
    readonly minX: number;
    readonly minY: number;
    readonly maxX: number;
    readonly maxY: number;
  };
  readonly coreRegion: CoreViewportHint;
}

export function computeNodeRadius(degree: number, mentionCount: number): number {
  const score = degree + Math.sqrt(Math.max(0, mentionCount)) * 0.5;
  return Math.min(20, 3.2 + Math.pow(score, 0.42) * 1.15);
}

interface WeightedEdge {
  readonly u: number;
  readonly v: number;
  readonly w: number;
}

interface AdjEntry {
  readonly to: number;
  readonly w: number;
}

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

function runLouvainPass(
  nodeCount: number,
  adj: ReadonlyArray<ReadonlyArray<AdjEntry>>,
  nodeTotalWeight: Float64Array,
  totalWeight2: number,
  traversalOrder: Int32Array,
  gamma: number,
  maxPasses: number,
): Int32Array {
  const comm = new Int32Array(nodeCount);
  const totWeight = new Float64Array(nodeCount);
  for (let i = 0; i < nodeCount; i += 1) {
    comm[i] = i;
    totWeight[i] = nodeTotalWeight[i]!;
  }

  if (totalWeight2 <= 0) return comm;

  const commWeights = new Float64Array(nodeCount);
  const touchedComms = new Int32Array(nodeCount);
  const minMoves = Math.max(1, Math.floor(nodeCount * 0.002));

  for (let pass = 0; pass < maxPasses; pass += 1) {
    let moves = 0;

    for (let t = 0; t < nodeCount; t += 1) {
      const i = traversalOrder[t]!;
      const kI = nodeTotalWeight[i]!;
      const neighbors = adj[i]!;
      if (kI <= 0 || neighbors.length === 0) continue;

      const oldC = comm[i]!;
      totWeight[oldC] -= kI;

      let touchedCount = 0;
      for (let e = 0; e < neighbors.length; e += 1) {
        const entry = neighbors[e]!;
        const c = comm[entry.to]!;
        if (commWeights[c] === 0) {
          touchedComms[touchedCount++] = c;
        }
        commWeights[c] += entry.w;
      }

      let hasOldC = false;
      for (let idx = 0; idx < touchedCount; idx += 1) {
        if (touchedComms[idx] === oldC) {
          hasOldC = true;
          break;
        }
      }
      if (!hasOldC) {
        touchedComms[touchedCount++] = oldC;
      }

      const kOld = commWeights[oldC]!;
      const oldScore = kOld - (gamma * kI * totWeight[oldC]!) / totalWeight2;

      let bestC = oldC;
      let bestScore = oldScore;

      for (let idx = 0; idx < touchedCount; idx += 1) {
        const c = touchedComms[idx]!;
        const score = commWeights[c]! - (gamma * kI * totWeight[c]!) / totalWeight2;
        if (score > bestScore + 1e-12 || (Math.abs(score - bestScore) <= 1e-12 && c < bestC)) {
          bestScore = score;
          bestC = c;
        }
      }

      for (let idx = 0; idx < touchedCount; idx += 1) {
        commWeights[touchedComms[idx]!] = 0;
      }

      comm[i] = bestC;
      totWeight[bestC] += kI;
      if (bestC !== oldC && bestScore > oldScore + 1e-12) {
        moves += 1;
      }
    }

    if (moves < minMoves) break;
  }

  return comm;
}

function detectCommunities(
  connectedIndices: Int32Array,
  adjGlobal: ReadonlyArray<ReadonlyArray<AdjEntry>>,
  importance: Float64Array,
): { readonly nodeCommunity: Int32Array; readonly communityCount: number } {
  const n = connectedIndices.length;
  const globalToLocal = new Map<number, number>();
  for (let i = 0; i < n; i += 1) {
    globalToLocal.set(connectedIndices[i]!, i);
  }

  const adj: AdjEntry[][] = Array.from({ length: n }, () => []);
  const nodeTotalW = new Float64Array(n);
  let totalWeight2 = 0;

  for (let li = 0; li < n; li += 1) {
    const gi = connectedIndices[li]!;
    const entries = adjGlobal[gi]!;
    for (let e = 0; e < entries.length; e += 1) {
      const targetLocal = globalToLocal.get(entries[e]!.to);
      if (targetLocal === undefined || targetLocal === li) continue;
      adj[li]!.push({ to: targetLocal, w: entries[e]!.w });
      nodeTotalW[li] += entries[e]!.w;
      totalWeight2 += entries[e]!.w;
    }
  }

  const order = new Int32Array(n);
  for (let i = 0; i < n; i += 1) order[i] = i;
  order.sort((a, b) => {
    const degDiff = adj[b]!.length - adj[a]!.length;
    if (degDiff !== 0) return degDiff;
    const impDiff = importance[connectedIndices[b]!]! - importance[connectedIndices[a]!]!;
    if (impDiff !== 0) return impDiff;
    return a - b;
  });

  const phase1Raw = runLouvainPass(n, adj, nodeTotalW, totalWeight2, order, 1.0, 20);

  const relabel = (raw: Int32Array, count: number): { mapped: Int32Array; numComms: number } => {
    const members = new Map<number, number[]>();
    for (let i = 0; i < count; i += 1) {
      const c = raw[i]!;
      const arr = members.get(c);
      if (arr) arr.push(i);
      else members.set(c, [i]);
    }
    const sorted = [...members.values()].sort((a, b) => b.length - a.length || a[0]! - b[0]!);
    const mapped = new Int32Array(count);
    sorted.forEach((group, cid) => {
      for (const member of group) mapped[member] = cid;
    });
    return { mapped, numComms: sorted.length };
  };

  let { mapped, numComms } = relabel(phase1Raw, n);

  if (numComms > 12) {
    const cAdjMap: Array<Map<number, number>> = Array.from({ length: numComms }, () => new Map<number, number>());
    const cTotal = new Float64Array(numComms);

    for (let i = 0; i < n; i += 1) {
      const ci = mapped[i]!;
      cTotal[ci] += nodeTotalW[i]!;
      for (const e of adj[i]!) {
        const cj = mapped[e.to]!;
        if (ci !== cj) {
          cAdjMap[ci]!.set(cj, (cAdjMap[ci]!.get(cj) ?? 0) + e.w);
        }
      }
    }

    const cAdj: AdjEntry[][] = cAdjMap.map(m => [...m.entries()].map(([to, w]) => ({ to, w })));
    const cOrder = new Int32Array(numComms);
    for (let c = 0; c < numComms; c += 1) cOrder[c] = c;
    cOrder.sort((a, b) => cTotal[b]! - cTotal[a]! || a - b);

    const phase2Raw = runLouvainPass(numComms, cAdj, cTotal, totalWeight2, cOrder, 0.75, 16);
    const lifted = new Int32Array(n);
    for (let i = 0; i < n; i += 1) {
      lifted[i] = phase2Raw[mapped[i]!]!;
    }
    const second = relabel(lifted, n);
    mapped = second.mapped;
    numComms = second.numComms;
  }

  return { nodeCommunity: mapped, communityCount: numComms };
}

class QuadTree {
  private cap = 0;
  private count = 0;
  private x0 = new Float64Array(0);
  private y0 = new Float64Array(0);
  private size = new Float64Array(0);
  private mass = new Float64Array(0);
  private cx = new Float64Array(0);
  private cy = new Float64Array(0);
  private body = new Int32Array(0);
  private children = new Int32Array(0);
  private stack = new Int32Array(512);

  private ensure(needed: number): void {
    if (needed <= this.cap) return;
    const nextCap = Math.max(needed, Math.max(512, this.cap * 2));
    const growF64 = (src: Float64Array) => {
      const dst = new Float64Array(nextCap);
      dst.set(src);
      return dst;
    };
    const growI32 = (src: Int32Array, mult: number) => {
      const dst = new Int32Array(nextCap * mult);
      dst.set(src);
      return dst;
    };
    this.x0 = growF64(this.x0);
    this.y0 = growF64(this.y0);
    this.size = growF64(this.size);
    this.mass = growF64(this.mass);
    this.cx = growF64(this.cx);
    this.cy = growF64(this.cy);
    this.body = growI32(this.body, 1);
    this.children = growI32(this.children, 4);
    this.cap = nextCap;
  }

  private alloc(x0: number, y0: number, size: number): number {
    const id = this.count++;
    this.ensure(this.count);
    this.x0[id] = x0;
    this.y0[id] = y0;
    this.size[id] = size;
    this.mass[id] = 0;
    this.cx[id] = 0;
    this.cy[id] = 0;
    this.body[id] = -1;
    const base = id * 4;
    this.children[base] = -1;
    this.children[base + 1] = -1;
    this.children[base + 2] = -1;
    this.children[base + 3] = -1;
    return id;
  }

  build(
    indices: Int32Array,
    x: Float64Array,
    y: Float64Array,
    nodeMass: Float64Array,
  ): number {
    this.count = 0;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let k = 0; k < indices.length; k += 1) {
      const i = indices[k]!;
      const nx = x[i]!;
      const ny = y[i]!;
      if (nx < minX) minX = nx;
      if (ny < minY) minY = ny;
      if (nx > maxX) maxX = nx;
      if (ny > maxY) maxY = ny;
    }
    const span = Math.max(16, maxX - minX, maxY - minY) + 8;
    const root = this.alloc(minX - 4, minY - 4, span);
    for (let k = 0; k < indices.length; k += 1) {
      const i = indices[k]!;
      this.insert(root, i, x, y, nodeMass, 0);
    }
    return root;
  }

  private insert(
    nodeId: number,
    bodyIdx: number,
    x: Float64Array,
    y: Float64Array,
    nodeMass: Float64Array,
    depth: number,
  ): void {
    const bx = x[bodyIdx]!;
    const by = y[bodyIdx]!;
    const bm = nodeMass[bodyIdx]!;
    const curMass = this.mass[nodeId]!;

    if (curMass === 0) {
      this.body[nodeId] = bodyIdx;
      this.mass[nodeId] = bm;
      this.cx[nodeId] = bx;
      this.cy[nodeId] = by;
      return;
    }

    const nextMass = curMass + bm;
    this.cx[nodeId] = (this.cx[nodeId]! * curMass + bx * bm) / nextMass;
    this.cy[nodeId] = (this.cy[nodeId]! * curMass + by * bm) / nextMass;
    this.mass[nodeId] = nextMass;

    if (depth >= 14) return;

    const base = nodeId * 4;
    if (this.body[nodeId] !== -1) {
      const existing = this.body[nodeId]!;
      this.body[nodeId] = -1;
      this.insertChild(nodeId, base, existing, x, y, nodeMass, depth + 1);
    }
    this.insertChild(nodeId, base, bodyIdx, x, y, nodeMass, depth + 1);
  }

  private insertChild(
    parentId: number,
    base: number,
    bodyIdx: number,
    x: Float64Array,
    y: Float64Array,
    nodeMass: Float64Array,
    depth: number,
  ): void {
    const half = this.size[parentId]! * 0.5;
    const px0 = this.x0[parentId]!;
    const py0 = this.y0[parentId]!;
    const quadIdx = (x[bodyIdx]! >= px0 + half ? 1 : 0) | (y[bodyIdx]! >= py0 + half ? 2 : 0);
    let child = this.children[base + quadIdx]!;
    if (child === -1) {
      const cx0 = px0 + (quadIdx & 1 ? half : 0);
      const cy0 = py0 + (quadIdx & 2 ? half : 0);
      child = this.alloc(cx0, cy0, half);
      this.children[base + quadIdx] = child;
    }
    this.insert(child, bodyIdx, x, y, nodeMass, depth);
  }

  applyRepulsion(
    root: number,
    targetIdx: number,
    tx: number,
    ty: number,
    tMass: number,
    theta: number,
    repK: number,
    fx: Float64Array,
    fy: Float64Array,
  ): void {
    let sp = 0;
    this.stack[sp++] = root;
    while (sp > 0) {
      const q = this.stack[--sp]!;
      const qMass = this.mass[q]!;
      if (qMass === 0 || this.body[q] === targetIdx) continue;

      const dx = tx - this.cx[q]!;
      const dy = ty - this.cy[q]!;
      const distSq = dx * dx + dy * dy;
      const dist = Math.sqrt(distSq);
      const base = q * 4;
      const hasChildren =
        this.children[base] !== -1
        || this.children[base + 1] !== -1
        || this.children[base + 2] !== -1
        || this.children[base + 3] !== -1;

      if (!hasChildren || (dist > 0 && this.size[q]! / dist < theta)) {
        const f = (repK * tMass * qMass) / Math.max(180, distSq);
        if (dist > 1e-4) {
          fx[targetIdx] += (dx / dist) * f;
          fy[targetIdx] += (dy / dist) * f;
        } else {
          fx[targetIdx] += Math.cos(targetIdx * GOLDEN_ANGLE) * f;
          fy[targetIdx] += Math.sin(targetIdx * GOLDEN_ANGLE) * f;
        }
      } else {
        if (sp + 4 >= this.stack.length) {
          const next = new Int32Array(this.stack.length * 2);
          next.set(this.stack);
          this.stack = next;
        }
        for (let c = 0; c < 4; c += 1) {
          const child = this.children[base + c]!;
          if (child !== -1) this.stack[sp++] = child;
        }
      }
    }
  }
}

function computeBounds(
  x: Float64Array,
  y: Float64Array,
  radius: Float64Array,
  n: number,
): { minX: number; minY: number; maxX: number; maxY: number } {
  if (n === 0) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < n; i += 1) {
    const r = radius[i]! + 24;
    if (x[i]! - r < minX) minX = x[i]! - r;
    if (y[i]! - r < minY) minY = y[i]! - r;
    if (x[i]! + r > maxX) maxX = x[i]! + r;
    if (y[i]! + r > maxY) maxY = y[i]! + r;
  }
  return { minX, minY, maxX, maxY };
}

function computeCoreRegion(
  n: number,
  orderedIds: readonly string[],
  x: Float64Array,
  y: Float64Array,
  importance: Float64Array,
  degree: Int32Array,
  bounds: { minX: number; minY: number; maxX: number; maxY: number },
  largestComponentSet: ReadonlySet<number> | null,
): CoreViewportHint {
  if (n === 0) {
    return { centerX: 0, centerY: 0, radius: 120, coreEntityIds: [] };
  }

  if (n <= 70) {
    const centerX = (bounds.minX + bounds.maxX) * 0.5;
    const centerY = (bounds.minY + bounds.maxY) * 0.5;
    let maxDist = 80;
    for (let i = 0; i < n; i += 1) {
      const d = Math.hypot(x[i]! - centerX, y[i]! - centerY) + 28;
      if (d > maxDist) maxDist = d;
    }
    return {
      centerX,
      centerY,
      radius: maxDist,
      coreEntityIds: [...orderedIds],
    };
  }

  const candidates: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (largestComponentSet && !largestComponentSet.has(i)) continue;
    if (degree[i]! > 0 || !largestComponentSet) candidates.push(i);
  }
  if (candidates.length === 0) {
    for (let i = 0; i < n; i += 1) candidates.push(i);
  }
  candidates.sort((a, b) => importance[b]! - importance[a]! || a - b);
  const topCandidates = candidates.slice(0, 25);

  const probeRadius = 500;
  let bestSeed = topCandidates[0]!;
  let bestScore = -1;
  for (const seed of topCandidates) {
    const sx = x[seed]!;
    const sy = y[seed]!;
    let q0 = 0;
    let q1 = 0;
    let q2 = 0;
    let q3 = 0;
    let localImp = 0;
    for (let i = 0; i < n; i += 1) {
      const dx = x[i]! - sx;
      const dy = y[i]! - sy;
      const d2 = dx * dx + dy * dy;
      if (d2 <= probeRadius * probeRadius) {
        localImp += importance[i]! / (1 + Math.sqrt(d2) * 0.003);
        if (dx >= 0 && dy >= 0) q0 += 1;
        else if (dx < 0 && dy >= 0) q1 += 1;
        else if (dx < 0 && dy < 0) q2 += 1;
        else q3 += 1;
      }
    }
    const quadrantBalance = Math.min(q0, q1, q2, q3) / Math.max(1, Math.max(q0, q1, q2, q3));
    const total = localImp * (0.4 + 0.6 * quadrantBalance);
    if (total > bestScore) {
      bestScore = total;
      bestSeed = seed;
    }
  }

  // Refine slightly toward the local importance-weighted centroid within 300 world units.
  const sx = x[bestSeed]!;
  const sy = y[bestSeed]!;
  let sumW = 0;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = x[i]! - sx;
    const dy = y[i]! - sy;
    if (dx * dx + dy * dy <= 300 * 300) {
      const w = Math.max(1, importance[i]!);
      sumW += w;
      sumX += x[i]! * w;
      sumY += y[i]! * w;
    }
  }
  const coreX = sumW > 0 ? sx * 0.4 + (sumX / sumW) * 0.6 : sx;
  const coreY = sumW > 0 ? sy * 0.4 + (sumY / sumW) * 0.6 : sy;

  const dists = new Float64Array(n);
  const indicesByDist = new Int32Array(n);
  for (let i = 0; i < n; i += 1) {
    dists[i] = Math.hypot(x[i]! - coreX, y[i]! - coreY);
    indicesByDist[i] = i;
  }
  indicesByDist.sort((a, b) => dists[a]! - dists[b]! || a - b);

  const targetInCircle = Math.min(n, Math.max(55, Math.min(90, Math.round(n * 0.22))));
  const kthDist = dists[indicesByDist[targetInCircle - 1]!]!;
  const clampedRadius = Math.max(95, Math.min(620, kthDist));

  const coreEntityIds: string[] = [];
  for (let k = 0; k < n; k += 1) {
    const idx = indicesByDist[k]!;
    if (dists[idx]! <= clampedRadius || coreEntityIds.length < Math.min(n, 48)) {
      coreEntityIds.push(orderedIds[idx]!);
    }
  }

  return {
    centerX: coreX,
    centerY: coreY,
    radius: clampedRadius,
    coreEntityIds,
  };
}

export function buildMemoryGraphLayout(
  entities: readonly LayoutEntity[],
  relations: readonly LayoutRelation[],
  width: number,
  height: number,
): MemoryGraphLayout {
  void width;
  void height;

  const n = entities.length;
  if (n === 0) {
    return {
      positions: new Map(),
      communities: [],
      bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
      coreRegion: { centerX: 0, centerY: 0, radius: 120, coreEntityIds: [] },
    };
  }

  const ordered = [...entities].sort((a, b) => a.entityId.localeCompare(b.entityId));
  const orderedIds = ordered.map(e => e.entityId);
  const idToIdx = new Map<string, number>();
  for (let i = 0; i < n; i += 1) idToIdx.set(orderedIds[i]!, i);

  const pairWeights = new Map<string, { u: number; v: number; w: number }>();
  const degree = new Int32Array(n);
  for (const rel of relations) {
    const u = idToIdx.get(rel.sourceEntityId);
    const v = idToIdx.get(rel.targetEntityId);
    if (u === undefined || v === undefined || u === v) continue;
    const a = u < v ? u : v;
    const b = u < v ? v : u;
    const key = `${a}:${b}`;
    const ew = 1 + Math.log1p(Math.max(0, (rel.weight ?? 1) - 1)) * 0.4;
    const existing = pairWeights.get(key);
    if (existing) {
      pairWeights.set(key, { u: a, v: b, w: existing.w + ew });
    } else {
      pairWeights.set(key, { u: a, v: b, w: ew });
    }
  }

  const edges: WeightedEdge[] = [...pairWeights.values()];
  const adj: AdjEntry[][] = Array.from({ length: n }, () => []);
  for (const e of edges) {
    adj[e.u]!.push({ to: e.v, w: e.w });
    adj[e.v]!.push({ to: e.u, w: e.w });
    degree[e.u] += 1;
    degree[e.v] += 1;
  }

  const radius = new Float64Array(n);
  const importance = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const mc = ordered[i]!.mentionCount;
    radius[i] = computeNodeRadius(degree[i]!, mc);
    importance[i] = degree[i]! * 1.8 + Math.sqrt(Math.max(1, mc));
  }

  const x = new Float64Array(n);
  const y = new Float64Array(n);
  const communityNames = new Array<string>(n);

  const connectedList: number[] = [];
  const isolatedList: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (degree[i]! > 0) connectedList.push(i);
    else isolatedList.push(i);
  }

  // Case 1: All nodes isolated -> deterministic golden-angle sunflower spiral.
  if (connectedList.length === 0) {
    const sorted = Array.from({ length: n }, (_, i) => i).sort(
      (a, b) => importance[b]! - importance[a]! || a - b,
    );
    for (let rank = 0; rank < sorted.length; rank += 1) {
      const idx = sorted[rank]!;
      if (rank === 0) {
        x[idx] = 0;
        y[idx] = 0;
      } else {
        const dist = 28 + Math.sqrt(rank) * 32;
        const angle = rank * GOLDEN_ANGLE;
        x[idx] = Math.cos(angle) * dist;
        y[idx] = Math.sin(angle) * dist;
      }
      communityNames[idx] = `community:isolated-${idx}`;
    }

    for (let pass = 0; pass < 8; pass += 1) {
      for (let a = 0; a < sorted.length; a += 1) {
        const i = sorted[a]!;
        for (let b = a + 1; b < sorted.length; b += 1) {
          const j = sorted[b]!;
          const dx = x[j]! - x[i]!;
          const dy = y[j]! - y[i]!;
          const d = Math.hypot(dx, dy);
          const minDist = radius[i]! + radius[j]! + 16;
          if (d < minDist) {
            const push = (minDist - d) * 0.5;
            const ux = d > 1e-4 ? dx / d : Math.cos(b * GOLDEN_ANGLE);
            const uy = d > 1e-4 ? dy / d : Math.sin(b * GOLDEN_ANGLE);
            x[i] -= ux * push;
            y[i] -= uy * push;
            x[j] += ux * push;
            y[j] += uy * push;
          }
        }
      }
    }

    const bounds = computeBounds(x, y, radius, n);
    const coreRegion = computeCoreRegion(n, orderedIds, x, y, importance, degree, bounds, null);
    const positions = new Map<string, LayoutNodePlacement>();
    const communities: Array<{ id: string; entityIds: string[] }> = [];
    for (let i = 0; i < n; i += 1) {
      positions.set(orderedIds[i]!, {
        x: x[i]!,
        y: y[i]!,
        radius: radius[i]!,
        degree: degree[i]!,
        communityId: communityNames[i]!,
        importance: importance[i]!,
      });
      communities.push({ id: communityNames[i]!, entityIds: [orderedIds[i]!] });
    }
    return { positions, communities, bounds, coreRegion };
  }

  // Connected components.
  const compId = new Int32Array(n).fill(-1);
  const compSizes: number[] = [];
  for (const start of connectedList) {
    if (compId[start] !== -1) continue;
    const cid = compSizes.length;
    const stack = [start];
    compId[start] = cid;
    let sz = 0;
    while (stack.length > 0) {
      const u = stack.pop()!;
      sz += 1;
      for (const e of adj[u]!) {
        if (compId[e.to] === -1) {
          compId[e.to] = cid;
          stack.push(e.to);
        }
      }
    }
    compSizes.push(sz);
  }
  let mainCompId = 0;
  for (let c = 1; c < compSizes.length; c += 1) {
    if (compSizes[c]! > compSizes[mainCompId]!) mainCompId = c;
  }
  const largestComponentSet = new Set<number>();
  for (const i of connectedList) {
    if (compId[i] === mainCompId) largestComponentSet.add(i);
  }

  // Louvain macro-community detection on connected nodes.
  const connectedArr = Int32Array.from(connectedList);
  const { nodeCommunity, communityCount } = detectCommunities(connectedArr, adj, importance);

  const globalComm = new Int32Array(n).fill(-1);
  const commMembers: number[][] = Array.from({ length: communityCount }, () => []);
  const commImp = new Float64Array(communityCount);
  for (let li = 0; li < connectedArr.length; li += 1) {
    const gi = connectedArr[li]!;
    const c = nodeCommunity[li]!;
    globalComm[gi] = c;
    commMembers[c]!.push(gi);
    commImp[c] += importance[gi]!;
    communityNames[gi] = `community:${c}`;
  }

  // Community-seeded super-graph initialization (organic multi-lobe placement).
  const superEdges = new Map<string, { u: number; v: number; w: number }>();
  for (const e of edges) {
    const cu = globalComm[e.u]!;
    const cv = globalComm[e.v]!;
    if (cu === cv) continue;
    const a = cu < cv ? cu : cv;
    const b = cu < cv ? cv : cu;
    const key = `${a}:${b}`;
    const prev = superEdges.get(key);
    if (prev) superEdges.set(key, { u: a, v: b, w: prev.w + e.w });
    else superEdges.set(key, { u: a, v: b, w: e.w });
  }

  const sx = new Float64Array(communityCount);
  const sy = new Float64Array(communityCount);
  const sRadius = new Float64Array(communityCount);
  const commOrder = Array.from({ length: communityCount }, (_, c) => c).sort(
    (a, b) => commImp[b]! - commImp[a]! || a - b,
  );
  for (let rank = 0; rank < communityCount; rank += 1) {
    const c = commOrder[rank]!;
    sRadius[c] = Math.max(40, Math.sqrt(commMembers[c]!.length) * 44);
    if (rank === 0) {
      sx[c] = 0;
      sy[c] = 0;
    } else {
      const dist = 180 + Math.sqrt(rank) * 200;
      const angle = rank * GOLDEN_ANGLE;
      sx[c] = Math.cos(angle) * dist;
      sy[c] = Math.sin(angle) * dist;
    }
  }

  const superEdgeList = [...superEdges.values()];
  const sfx = new Float64Array(communityCount);
  const sfy = new Float64Array(communityCount);
  for (let iter = 0; iter < 100 && communityCount > 1; iter += 1) {
    sfx.fill(0);
    sfy.fill(0);
    for (let i = 0; i < communityCount; i += 1) {
      for (let j = i + 1; j < communityCount; j += 1) {
        const dx = sx[i]! - sx[j]!;
        const dy = sy[i]! - sy[j]!;
        const d = Math.hypot(dx, dy) || 1;
        const minD = sRadius[i]! + sRadius[j]! + 40;
        if (d < minD) {
          const f = (minD - d) * 0.28;
          const ux = dx / d;
          const uy = dy / d;
          sfx[i] += ux * f;
          sfy[i] += uy * f;
          sfx[j] -= ux * f;
          sfy[j] -= uy * f;
        }
      }
    }
    for (const se of superEdgeList) {
      const dx = sx[se.v]! - sx[se.u]!;
      const dy = sy[se.v]! - sy[se.u]!;
      const d = Math.hypot(dx, dy) || 1;
      const pull = d * 0.012 * Math.min(3.5, 1 + Math.log1p(se.w) * 0.45);
      const fx = (dx / d) * pull;
      const fy = (dy / d) * pull;
      sfx[se.u] += fx;
      sfy[se.u] += fy;
      sfx[se.v] -= fx;
      sfy[se.v] -= fy;
    }
    const anchor = commOrder[0]!;
    for (let c = 0; c < communityCount; c += 1) {
      sfx[c] -= sx[c]! * 0.006;
      sfy[c] -= sy[c]! * 0.006;
      if (c === anchor) continue;
      sx[c] += Math.max(-60, Math.min(60, sfx[c]!));
      sy[c] += Math.max(-60, Math.min(60, sfy[c]!));
    }
  }

  for (let c = 0; c < communityCount; c += 1) {
    const members = [...commMembers[c]!].sort((a, b) => importance[b]! - importance[a]! || a - b);
    const cx = sx[c]!;
    const cy = sy[c]!;
    const diskR = sRadius[c]! * 0.92;
    for (let rank = 0; rank < members.length; rank += 1) {
      const idx = members[rank]!;
      if (rank === 0) {
        x[idx] = cx;
        y[idx] = cy;
      } else {
        const frac = Math.sqrt(rank / members.length);
        const angle = rank * GOLDEN_ANGLE;
        x[idx] = cx + Math.cos(angle) * diskR * frac;
        y[idx] = cy + Math.sin(angle) * diskR * frac;
      }
    }
  }

  // Uniform-mass Barnes-Hut 1/d^2 repulsion + linear spring attraction + simulated annealing.
  const connCount = connectedArr.length;
  const mass = new Float64Array(n);
  const fx = new Float64Array(n);
  const fy = new Float64Array(n);
  for (let k = 0; k < connCount; k += 1) {
    const i = connectedArr[k]!;
    mass[i] = degree[i] === 1 ? 0.78 : 1 + Math.sqrt(degree[i]!) * 0.14;
  }

  const iters = n <= 300 ? 140 : n <= 1200 ? 115 : 110;
  const quadTree = new QuadTree();
  const kIdeal = 80;
  const repK = kIdeal * kIdeal * 1.45;

  for (let iter = 0; iter < iters && connCount > 1; iter += 1) {
    for (let k = 0; k < connCount; k += 1) {
      const i = connectedArr[k]!;
      fx[i] = 0;
      fy[i] = 0;
    }

    // 1. Barnes-Hut 1/d^2 repulsion (uniform-ish mass keeps hubs inside communities).
    const root = quadTree.build(connectedArr, x, y, mass);
    for (let k = 0; k < connCount; k += 1) {
      const i = connectedArr[k]!;
      quadTree.applyRepulsion(root, i, x[i]!, y[i]!, mass[i]!, 1.0, repK, fx, fy);
    }

    // 2. Linear spring attraction with gentle hub attenuation & leaf tethering.
    for (let eIdx = 0; eIdx < edges.length; eIdx += 1) {
      const e = edges[eIdx]!;
      const dx = x[e.v]! - x[e.u]!;
      const dy = y[e.v]! - y[e.u]!;
      const dist = Math.hypot(dx, dy);
      if (dist <= 1e-4) continue;
      const sameComm = globalComm[e.u] === globalComm[e.v];
      const maxDeg = Math.max(degree[e.u]!, degree[e.v]!);
      const hasLeaf = degree[e.u] === 1 || degree[e.v] === 1;
      const baseAtt = sameComm ? 0.22 : 0.038;
      const leafBoost = hasLeaf ? 1.45 : 1.0;
      const att = (baseAtt * leafBoost * e.w * dist) / Math.pow(Math.max(1, maxDeg), 0.16);
      const ax = (dx / dist) * att;
      const ay = (dy / dist) * att;
      fx[e.u] += ax;
      fy[e.u] += ay;
      fx[e.v] -= ax;
      fy[e.v] -= ay;
    }

    // 3. Gentle central gravity (stronger for disconnected minor components).
    for (let k = 0; k < connCount; k += 1) {
      const i = connectedArr[k]!;
      const px = x[i]!;
      const py = y[i]!;
      const d = Math.hypot(px, py);
      if (d > 1e-4) {
        const g = (compId[i] === mainCompId ? 0.020 : 0.085) * d;
        fx[i] -= (px / d) * g;
        fy[i] -= (py / d) * g;
      }
    }

    // 4. Simulated annealing temperature cooling.
    const temp = 150 * Math.pow(1 - iter / iters, 1.45) + 3;
    for (let k = 0; k < connCount; k += 1) {
      const i = connectedArr[k]!;
      const fLen = Math.hypot(fx[i]!, fy[i]!);
      if (fLen > 1e-6) {
        const step = Math.min(temp, fLen * 0.42);
        x[i] += (fx[i]! / fLen) * step;
        y[i] += (fy[i]! / fLen) * step;
      }
    }
  }

  // Uniform breathable anti-overlap relaxation (40 passes; final 18 passes pure anti-overlap).
  const cellSize = 112;
  const grid = new Map<number, number[]>();
  const packCell = (gx: number, gy: number) => ((gx + 32768) << 16) ^ (gy + 32768);
  const dispX = new Float64Array(n);
  const dispY = new Float64Array(n);

  for (let pass = 0; pass < 40 && connCount > 1; pass += 1) {
    grid.clear();
    for (let k = 0; k < connCount; k += 1) {
      const i = connectedArr[k]!;
      dispX[i] = 0;
      dispY[i] = 0;
      const gx = Math.floor(x[i]! / cellSize);
      const gy = Math.floor(y[i]! / cellSize);
      const key = packCell(gx, gy);
      const bucket = grid.get(key);
      if (bucket) bucket.push(i);
      else grid.set(key, [i]);
    }

    for (let k = 0; k < connCount; k += 1) {
      const i = connectedArr[k]!;
      const gx = Math.floor(x[i]! / cellSize);
      const gy = Math.floor(y[i]! / cellSize);
      for (let ox = -1; ox <= 1; ox += 1) {
        for (let oy = -1; oy <= 1; oy += 1) {
          const bucket = grid.get(packCell(gx + ox, gy + oy));
          if (!bucket) continue;
          for (let b = 0; b < bucket.length; b += 1) {
            const j = bucket[b]!;
            if (j <= i) continue;
            const dx = x[j]! - x[i]!;
            const dy = y[j]! - y[i]!;
            const dSq = dx * dx + dy * dy;
            const minDist = radius[i]! + radius[j]! + 44;
            if (dSq >= minDist * minDist) continue;
            const d = Math.sqrt(dSq);
            const push = (minDist - d) * 0.42;
            const ux = d > 1e-4 ? dx / d : Math.cos((i + j) * GOLDEN_ANGLE);
            const uy = d > 1e-4 ? dy / d : Math.sin((i + j) * GOLDEN_ANGLE);
            dispX[i] -= ux * push;
            dispY[i] -= uy * push;
            dispX[j] += ux * push;
            dispY[j] += uy * push;
          }
        }
      }
    }

    if (pass < 22) {
      for (let eIdx = 0; eIdx < edges.length; eIdx += 1) {
        const e = edges[eIdx]!;
        const dx = x[e.v]! - x[e.u]!;
        const dy = y[e.v]! - y[e.u]!;
        const d = Math.hypot(dx, dy);
        const targetD = radius[e.u]! + radius[e.v]! + 54;
        if (d > targetD) {
          const pull = (d - targetD) * 0.012;
          const ux = dx / d;
          const uy = dy / d;
          dispX[e.u] += ux * pull;
          dispY[e.u] += uy * pull;
          dispX[e.v] -= ux * pull;
          dispY[e.v] -= uy * pull;
        }
      }
    }

    for (let k = 0; k < connCount; k += 1) {
      const i = connectedArr[k]!;
      x[i] += Math.max(-44, Math.min(44, dispX[i]!));
      y[i] += Math.max(-44, Math.min(44, dispY[i]!));
    }
  }

  // Re-center connected cloud around (0, 0).
  let meanX = 0;
  let meanY = 0;
  for (let k = 0; k < connCount; k += 1) {
    const i = connectedArr[k]!;
    meanX += x[i]!;
    meanY += y[i]!;
  }
  meanX /= connCount;
  meanY /= connCount;
  for (let k = 0; k < connCount; k += 1) {
    const i = connectedArr[k]!;
    x[i] -= meanX;
    y[i] -= meanY;
  }

  // Tight organic perimeter placement for isolated nodes along 48-sector boundary.
  if (isolatedList.length > 0) {
    const SECTORS = 48;
    const sectorMaxR = new Float64Array(SECTORS).fill(100);
    for (let k = 0; k < connCount; k += 1) {
      const i = connectedArr[k]!;
      const d = Math.hypot(x[i]!, y[i]!) + radius[i]!;
      let ang = Math.atan2(y[i]!, x[i]!);
      if (ang < 0) ang += Math.PI * 2;
      const sector = Math.min(SECTORS - 1, Math.floor((ang / (Math.PI * 2)) * SECTORS));
      if (d > sectorMaxR[sector]!) sectorMaxR[sector] = d;
    }
    const smoothR = new Float64Array(SECTORS);
    for (let s = 0; s < SECTORS; s += 1) {
      const prev = sectorMaxR[(s - 1 + SECTORS) % SECTORS]!;
      const cur = sectorMaxR[s]!;
      const next = sectorMaxR[(s + 1) % SECTORS]!;
      smoothR[s] = Math.max(cur, (prev + cur * 2 + next) * 0.25);
    }

    isolatedList.sort((a, b) => importance[b]! - importance[a]! || a - b);
    for (let k = 0; k < isolatedList.length; k += 1) {
      const idx = isolatedList[k]!;
      const ang = (k * GOLDEN_ANGLE) % (Math.PI * 2);
      const sector = Math.min(SECTORS - 1, Math.floor((ang / (Math.PI * 2)) * SECTORS));
      const baseR = smoothR[sector]! + 12 + Math.floor(k / 48) * 30;
      x[idx] = Math.cos(ang) * baseR;
      y[idx] = Math.sin(ang) * baseR;
      communityNames[idx] = `community:isolated-${idx}`;
    }
  }

  const bounds = computeBounds(x, y, radius, n);
  const coreRegion = computeCoreRegion(
    n,
    orderedIds,
    x,
    y,
    importance,
    degree,
    bounds,
    largestComponentSet,
  );

  const positions = new Map<string, LayoutNodePlacement>();
  const commIdToEntities = new Map<string, string[]>();
  for (let i = 0; i < n; i += 1) {
    const cid = communityNames[i]!;
    positions.set(orderedIds[i]!, {
      x: x[i]!,
      y: y[i]!,
      radius: radius[i]!,
      degree: degree[i]!,
      communityId: cid,
      importance: importance[i]!,
    });
    const list = commIdToEntities.get(cid);
    if (list) list.push(orderedIds[i]!);
    else commIdToEntities.set(cid, [orderedIds[i]!]);
  }

  const communities = [...commIdToEntities.entries()]
    .map(([id, entityIds]) => ({ id, entityIds }))
    .sort((a, b) => b.entityIds.length - a.entityIds.length || a.id.localeCompare(b.id));

  return { positions, communities, bounds, coreRegion };
}
