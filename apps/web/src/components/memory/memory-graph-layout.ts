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

export function nodeRadius(entity: LayoutEntity): number {
  return Math.min(26, 12 + Math.sqrt(entity.mentionCount) * 3.2);
}

// Merge connected groups only when their shared links exceed the expected
// number given their degrees. Count each undirected entity pair once.
function groupByRelationships(
  entities: readonly LayoutEntity[],
  relations: readonly LayoutRelation[],
) {
  const ordered = [...entities].sort((a, b) => a.entityId.localeCompare(b.entityId));
  const neighbors = new Map(ordered.map(entity => [entity.entityId, new Map<string, number>()]));
  for (const { sourceEntityId: source, targetEntityId: target } of relations) {
    if (source === target || !neighbors.has(source) || !neighbors.has(target)) continue;
    neighbors.get(source)!.set(target, 1);
    neighbors.get(target)!.set(source, 1);
  }
  const totals = new Map([...neighbors].map(([id, links]) => [id, links.size]));
  const totalDegree = [...totals.values()].reduce((sum, degree) => sum + degree, 0);
  const members = new Map(ordered.map(entity => [entity.entityId, [entity.entityId]]));

  while (true) {
    let best: { source: string; target: string } | undefined;
    let bestScore = 1e-9;
    for (const [source, links] of neighbors) {
      for (const [target, shared] of links) {
        if (source >= target) continue;
        const score = shared - totals.get(source)! * totals.get(target)! / totalDegree;
        if (score > bestScore || (score === bestScore && best?.source === source && target < best.target)) {
          best = { source, target };
          bestScore = score;
        }
      }
    }
    if (!best) break;

    const { source, target } = best;
    const links = neighbors.get(source)!;
    links.delete(target);
    for (const [neighbor, shared] of neighbors.get(target)!) {
      if (neighbor === source) continue;
      const combined = (links.get(neighbor) ?? 0) + shared;
      links.set(neighbor, combined);
      const reverse = neighbors.get(neighbor)!;
      reverse.delete(target);
      reverse.set(source, combined);
    }
    neighbors.delete(target);
    totals.set(source, totals.get(source)! + totals.get(target)!);
    members.get(source)!.push(...members.get(target)!);
    members.delete(target);
  }

  const membership = new Map<string, string>();
  for (const [group, ids] of members) {
    for (const id of ids) membership.set(id, group);
  }
  const groups = new Map<string, { entities: LayoutEntity[]; relations: LayoutRelation[] }>();
  for (const entity of ordered) {
    const group = membership.get(entity.entityId)!;
    if (!groups.has(group)) groups.set(group, { entities: [], relations: [] });
    groups.get(group)!.entities.push(entity);
  }
  for (const relation of relations) {
    const group = membership.get(relation.sourceEntityId);
    if (group !== undefined && group === membership.get(relation.targetEntityId)) {
      groups.get(group)!.relations.push(relation);
    }
  }
  return [...groups].map(([id, group]) => ({ id, ...group }));
}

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
  for (let iter = 0; iter < 90 && nodes.length > 1; iter += 1) {
    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const a = nodes[i]!;
        const b = nodes[j]!;
        const dx = b.x - a.x || 0.7;
        const dy = b.y - a.y || 0.7;
        const distSq = dx * dx + dy * dy;
        const dist = Math.sqrt(distSq);
        const collision = Math.max(0, a.radius + b.radius + 22 - dist);
        const force = 24_000 / Math.max(600, distSq) + collision * 0.28;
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
