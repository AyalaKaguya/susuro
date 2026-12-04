import type { MemoryEntityRecord, MemoryRelationRecord } from '@susuro/contracts';

type LayoutEntity = Pick<MemoryEntityRecord, 'entityId' | 'mentionCount'>;
type LayoutRelation = Pick<MemoryRelationRecord, 'sourceEntityId' | 'targetEntityId'>;

interface SimNode {
  readonly id: string;
  readonly radius: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
}

type Point = { x: number; y: number };

interface QuadNode {
  readonly x0: number;
  readonly y0: number;
  readonly size: number;
  mass: number;
  cx: number;
  cy: number;
  body: SimNode | null;
  children: (QuadNode | null)[] | null;
}

export function nodeRadius(entity: LayoutEntity): number {
  return Math.min(26, 12 + Math.sqrt(entity.mentionCount) * 3.2);
}

const MAX_CLUSTER_SIZE = 48;

function splitLargeCluster(
  entities: readonly LayoutEntity[],
  adj: ReadonlyMap<string, ReadonlySet<string>>,
): LayoutEntity[][] {
  if (entities.length <= MAX_CLUSTER_SIZE) return [[...entities]];
  const byId = new Map(entities.map(e => [e.entityId, e]));
  const remaining = new Set(entities.map(e => e.entityId));
  const ranked = [...entities].sort((a, b) =>
    ((adj.get(b.entityId)?.size ?? 0) + b.mentionCount) - ((adj.get(a.entityId)?.size ?? 0) + a.mentionCount)
    || a.entityId.localeCompare(b.entityId),
  );
  const chunks: LayoutEntity[][] = [];
  for (const seed of ranked) {
    if (!remaining.has(seed.entityId)) continue;
    const chunk: LayoutEntity[] = [];
    const queue = [seed.entityId];
    remaining.delete(seed.entityId);
    while (queue.length > 0 && chunk.length < MAX_CLUSTER_SIZE) {
      const current = queue.shift()!;
      const ent = byId.get(current);
      if (ent) chunk.push(ent);
      const neighbors = adj.get(current);
      if (!neighbors) continue;
      for (const next of neighbors) {
        if (chunk.length + queue.length >= MAX_CLUSTER_SIZE) break;
        if (remaining.has(next)) {
          remaining.delete(next);
          queue.push(next);
        }
      }
    }
    if (chunk.length > 0) chunks.push(chunk);
  }
  return chunks;
}

/**
 * Near-linear-time deterministic Label Propagation clustering O(k * E),
 * followed by hub-seeded splitting for oversized communities so no single
 * cluster dominates force layout or Canvas rendering.
 */
function groupByRelationships(
  entities: readonly LayoutEntity[],
  relations: readonly LayoutRelation[],
) {
  const ordered = [...entities].sort((a, b) => a.entityId.localeCompare(b.entityId));
  const adj = new Map<string, Set<string>>(ordered.map(entity => [entity.entityId, new Set<string>()]));
  for (const { sourceEntityId: source, targetEntityId: target } of relations) {
    if (source === target || !adj.has(source) || !adj.has(target)) continue;
    adj.get(source)!.add(target);
    adj.get(target)!.add(source);
  }

  const label = new Map<string, string>(ordered.map(entity => [entity.entityId, entity.entityId]));
  // Deterministic node traversal order (highest-degree / mention hubs propagate first).
  const traversal = [...ordered].sort((a, b) =>
    ((adj.get(b.entityId)?.size ?? 0) - (adj.get(a.entityId)?.size ?? 0))
    || (b.mentionCount - a.mentionCount)
    || a.entityId.localeCompare(b.entityId),
  );

  for (let iter = 0; iter < 16; iter += 1) {
    let changed = 0;
    for (const entity of traversal) {
      const neighbors = adj.get(entity.entityId)!;
      if (neighbors.size === 0) continue;
      const counts = new Map<string, number>();
      let bestLabel = label.get(entity.entityId)!;
      let bestCount = 0;
      for (const n of neighbors) {
        const l = label.get(n)!;
        const c = (counts.get(l) ?? 0) + 1;
        counts.set(l, c);
        if (c > bestCount || (c === bestCount && l < bestLabel)) {
          bestCount = c;
          bestLabel = l;
        }
      }
      if (bestLabel !== label.get(entity.entityId)) {
        label.set(entity.entityId, bestLabel);
        changed += 1;
      }
    }
    if (changed === 0) break;
  }

  const rawGroups = new Map<string, LayoutEntity[]>();
  for (const entity of ordered) {
    const groupKey = label.get(entity.entityId)!;
    const list = rawGroups.get(groupKey);
    if (list) list.push(entity);
    else rawGroups.set(groupKey, [entity]);
  }

  const finalGroups: Array<{ id: string; entities: LayoutEntity[]; relations: LayoutRelation[] }> = [];
  const membership = new Map<string, number>();

  for (const [groupKey, members] of rawGroups) {
    const splits = splitLargeCluster(members, adj);
    splits.forEach((chunk, splitIdx) => {
      const idx = finalGroups.length;
      const id = splits.length === 1 ? groupKey : `${groupKey}#${splitIdx + 1}`;
      finalGroups.push({ id, entities: chunk, relations: [] });
      for (const ent of chunk) membership.set(ent.entityId, idx);
    });
  }

  for (const relation of relations) {
    const sIdx = membership.get(relation.sourceEntityId);
    if (sIdx !== undefined && sIdx === membership.get(relation.targetEntityId)) {
      finalGroups[sIdx]!.relations.push(relation);
    }
  }
  return finalGroups;
}

function createQuad(x0: number, y0: number, size: number): QuadNode {
  return { x0, y0, size, mass: 0, cx: 0, cy: 0, body: null, children: null };
}

function quadIndex(node: QuadNode, x: number, y: number): number {
  const half = node.size * 0.5;
  return (x >= node.x0 + half ? 1 : 0) | (y >= node.y0 + half ? 2 : 0);
}

function insertBody(root: QuadNode, body: SimNode, depth = 0): void {
  if (root.mass === 0) {
    root.body = body;
    root.mass = 1;
    root.cx = body.x;
    root.cy = body.y;
    return;
  }
  const nextMass = root.mass + 1;
  root.cx = (root.cx * root.mass + body.x) / nextMass;
  root.cy = (root.cy * root.mass + body.y) / nextMass;
  root.mass = nextMass;

  if (depth >= 12) return;

  if (!root.children) {
    const existing = root.body;
    root.body = null;
    root.children = [null, null, null, null];
    if (existing) insertIntoChild(root, existing, depth + 1);
  }
  insertIntoChild(root, body, depth + 1);
}

function insertIntoChild(parent: QuadNode, body: SimNode, depth: number): void {
  const idx = quadIndex(parent, body.x, body.y);
  const half = parent.size * 0.5;
  let child = parent.children![idx];
  if (!child) {
    const cx0 = parent.x0 + (idx & 1 ? half : 0);
    const cy0 = parent.y0 + (idx & 2 ? half : 0);
    child = createQuad(cx0, cy0, half);
    parent.children![idx] = child;
  }
  insertBody(child, body, depth);
}

function applyBarnesHutRepulsion(quad: QuadNode, target: SimNode, theta: number): void {
  if (quad.mass === 0 || quad.body === target) return;
  const dx = quad.cx - target.x || 0.7;
  const dy = quad.cy - target.y || 0.7;
  const distSq = dx * dx + dy * dy;
  const dist = Math.sqrt(distSq);

  if (!quad.children || (quad.size / dist < theta)) {
    const force = (24_000 * quad.mass) / Math.max(600, distSq);
    target.vx -= (dx / dist) * force;
    target.vy -= (dy / dist) * force;
    return;
  }

  for (let i = 0; i < 4; i += 1) {
    const child = quad.children[i];
    if (child) applyBarnesHutRepulsion(child, target, theta);
  }
}

/**
 * O(n log n) Barnes-Hut force layout with spatial-grid collision avoidance.
 */
function computeGroupLayout(
  entities: readonly LayoutEntity[],
  relations: readonly LayoutRelation[],
): Map<string, Point> {
  const map = new Map<string, SimNode>();
  const n = entities.length;
  const spread = n === 1 ? 0 : Math.max(55, Math.sqrt(n) * 36);

  entities.forEach((ent, idx) => {
    const angle = (2 * Math.PI * idx) / n;
    const ringFactor = idx === 0 && n > 4 ? 0.18 : 0.65 + ((idx % 3) * 0.16);
    map.set(ent.entityId, {
      id: ent.entityId,
      radius: nodeRadius(ent),
      x: Math.cos(angle) * spread * ringFactor,
      y: Math.sin(angle) * spread * ringFactor,
      vx: 0,
      vy: 0,
    });
  });

  const nodes = [...map.values()];
  const iterations = n <= 40 ? 60 : n <= 150 ? 40 : 25;
  const cellSize = 76;

  for (let iter = 0; iter < iterations && nodes.length > 1; iter += 1) {
    // 1. Build bounding square and Barnes-Hut quadtree for O(n log n) repulsion.
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const node of nodes) {
      if (node.x < minX) minX = node.x;
      if (node.y < minY) minY = node.y;
      if (node.x > maxX) maxX = node.x;
      if (node.y > maxY) maxY = node.y;
    }
    const size = Math.max(10, maxX - minX, maxY - minY) + 4;
    const root = createQuad(minX - 2, minY - 2, size);
    for (const node of nodes) insertBody(root, node);
    for (const node of nodes) applyBarnesHutRepulsion(root, node, 0.85);

    // 2. Local spatial-grid collision resolution O(n).
    const grid = new Map<string, SimNode[]>();
    for (const node of nodes) {
      const gx = Math.floor(node.x / cellSize);
      const gy = Math.floor(node.y / cellSize);
      const key = `${gx},${gy}`;
      const bucket = grid.get(key);
      if (bucket) bucket.push(node);
      else grid.set(key, [node]);
    }
    for (const node of nodes) {
      const gx = Math.floor(node.x / cellSize);
      const gy = Math.floor(node.y / cellSize);
      for (let ox = -1; ox <= 1; ox += 1) {
        for (let oy = -1; oy <= 1; oy += 1) {
          const bucket = grid.get(`${gx + ox},${gy + oy}`);
          if (!bucket) continue;
          for (const other of bucket) {
            if (other === node || other.id < node.id) continue;
            const dx = other.x - node.x || 0.7;
            const dy = other.y - node.y || 0.7;
            const distSq = dx * dx + dy * dy;
            const minDist = node.radius + other.radius + 22;
            if (distSq >= minDist * minDist) continue;
            const dist = Math.sqrt(distSq);
            const push = (minDist - dist) * 0.28;
            const fx = (dx / dist) * push;
            const fy = (dy / dist) * push;
            node.vx -= fx;
            node.vy -= fy;
            other.vx += fx;
            other.vy += fy;
          }
        }
      }
    }

    // 3. Spring attraction along edges O(E).
    for (const rel of relations) {
      const s = map.get(rel.sourceEntityId);
      const t = map.get(rel.targetEntityId);
      if (!s || !t || s === t) continue;
      const dx = t.x - s.x;
      const dy = t.y - s.y;
      const dist = Math.max(1, Math.sqrt(dx * dx + dy * dy));
      const ideal = 105;
      const pull = (dist - ideal) * 0.035;
      const fx = (dx / dist) * pull;
      const fy = (dy / dist) * pull;
      s.vx += fx;
      s.vy += fy;
      t.vx -= fx;
      t.vy -= fy;
    }

    for (const node of nodes) {
      node.vx -= node.x * 0.014;
      node.vy -= node.y * 0.014;
      node.vx *= 0.8;
      node.vy *= 0.8;
      node.x += node.vx;
      node.y += node.vy;
    }
  }

  return new Map(nodes.map(nd => [nd.id, { x: nd.x, y: nd.y }]));
}

export function buildMemoryGraphLayout(
  entities: readonly LayoutEntity[],
  relations: readonly LayoutRelation[],
  width: number,
  height: number,
) {
  const groups = groupByRelationships(entities, relations).map(group => {
    const positions = computeGroupLayout(group.entities, group.relations);
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    for (const { x, y } of positions.values()) {
      left = Math.min(left, x - 32);
      top = Math.min(top, y - 32);
      right = Math.max(right, x + 32);
      bottom = Math.max(bottom, y + 32);
    }
    return {
      id: 'memory-group:' + group.id,
      entityIds: group.entities.map(entity => entity.entityId),
      positions,
      left,
      top,
      width: right - left,
      height: bottom - top,
    };
  }).sort((a, b) => b.positions.size - a.positions.size);
  const gap = 64;
  const area = groups.reduce((sum, group) => sum + (group.width + gap) * (group.height + gap), 0);
  const rowWidth = Math.sqrt(area * Math.max(1, Math.min(2.5, width / height)));
  const result = new Map<string, Point>();
  let x = 0;
  let y = 0;
  let rowHeight = 0;
  for (const group of groups) {
    if (x > 0 && x + group.width > rowWidth) {
      x = 0;
      y += rowHeight + gap;
      rowHeight = 0;
    }
    for (const [id, point] of group.positions) {
      result.set(id, { x: x + point.x - group.left, y: y + point.y - group.top });
    }
    x += group.width + gap;
    rowHeight = Math.max(rowHeight, group.height);
  }
  return { positions: result, groups: groups.map(({ id, entityIds }) => ({ id, entityIds })) };
}
