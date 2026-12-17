import type { MemoryEntityType, MemoryGraphResponse, MemoryRelationRecord } from '@susuro/contracts';
import type { CoreViewportHint, MemoryGraphLayout } from './memory-graph-layout';

export interface RenderNode {
  readonly entityId: string;
  readonly canonicalName: string;
  readonly entityType: MemoryEntityType;
  readonly color: string;
  x: number;
  y: number;
  readonly radius: number;
  readonly degree: number;
  readonly mentionCount: number;
  readonly importance: number;
  readonly communityId: string;
}

export interface RenderEdge {
  readonly id: string;
  readonly sourceIdx: number;
  readonly targetIdx: number;
  readonly relationIds: readonly string[];
  readonly primaryPredicate: string;
  readonly weight: number;
  readonly curveOffset: number;
}

export interface NodeAdjacency {
  readonly neighborIndices: ReadonlySet<number>;
  readonly edgeIndices: ReadonlySet<number>;
}

export interface SpatialGrid {
  readonly cellSize: number;
  readonly cells: Map<number, number[]>;
}

export interface MemoryGraphScene {
  readonly nodes: RenderNode[];
  readonly nodeById: ReadonlyMap<string, RenderNode>;
  readonly nodeIndexById: ReadonlyMap<string, number>;
  readonly edges: RenderEdge[];
  readonly neighborsByNode: ReadonlyMap<number, NodeAdjacency>;
  readonly spatialGrid: SpatialGrid;
  readonly bounds: MemoryGraphLayout['bounds'];
  readonly coreRegion: CoreViewportHint;
}

const SPATIAL_CELL_SIZE = 120;

export function packGridCell(gx: number, gy: number): number {
  return ((gx + 32768) << 16) ^ (gy + 32768);
}

function buildSpatialGrid(nodes: readonly RenderNode[]): SpatialGrid {
  const cells = new Map<number, number[]>();
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    const gx = Math.floor(node.x / SPATIAL_CELL_SIZE);
    const gy = Math.floor(node.y / SPATIAL_CELL_SIZE);
    const key = packGridCell(gx, gy);
    const bucket = cells.get(key);
    if (bucket) bucket.push(i);
    else cells.set(key, [i]);
  }
  return { cellSize: SPATIAL_CELL_SIZE, cells };
}

export function updateSceneNodePosition(
  scene: MemoryGraphScene,
  entityId: string,
  nextX: number,
  nextY: number,
): void {
  const idx = scene.nodeIndexById.get(entityId);
  if (idx === undefined) return;
  const node = scene.nodes[idx]!;
  const oldGx = Math.floor(node.x / scene.spatialGrid.cellSize);
  const oldGy = Math.floor(node.y / scene.spatialGrid.cellSize);
  const newGx = Math.floor(nextX / scene.spatialGrid.cellSize);
  const newGy = Math.floor(nextY / scene.spatialGrid.cellSize);

  node.x = nextX;
  node.y = nextY;

  if (oldGx !== newGx || oldGy !== newGy) {
    const oldKey = packGridCell(oldGx, oldGy);
    const oldBucket = scene.spatialGrid.cells.get(oldKey);
    if (oldBucket) {
      const pos = oldBucket.indexOf(idx);
      if (pos !== -1) oldBucket.splice(pos, 1);
      if (oldBucket.length === 0) scene.spatialGrid.cells.delete(oldKey);
    }
    const newKey = packGridCell(newGx, newGy);
    const newBucket = scene.spatialGrid.cells.get(newKey);
    if (newBucket) newBucket.push(idx);
    else scene.spatialGrid.cells.set(newKey, [idx]);
  }
}

export function buildMemoryGraphScene(
  graph: MemoryGraphResponse,
  layout: MemoryGraphLayout,
  colors: Record<MemoryEntityType, string>,
  draggedPositions?: ReadonlyMap<string, { readonly x: number; readonly y: number }>,
): MemoryGraphScene {
  const nodes: RenderNode[] = [];

  for (const entity of graph.entities) {
    const placement = layout.positions.get(entity.entityId);
    if (!placement) continue;
    const override = draggedPositions?.get(entity.entityId);
    nodes.push({
      entityId: entity.entityId,
      canonicalName: entity.canonicalName,
      entityType: entity.entityType,
      color: colors[entity.entityType],
      x: override ? override.x : placement.x,
      y: override ? override.y : placement.y,
      radius: placement.radius,
      degree: placement.degree,
      mentionCount: entity.mentionCount,
      importance: placement.importance,
      communityId: placement.communityId,
    });
  }

  // Sort ascending by importance so prominent hubs paint on top of peripheral leaves.
  nodes.sort((a, b) => a.importance - b.importance || a.entityId.localeCompare(b.entityId));

  const nodeById = new Map<string, RenderNode>();
  const nodeIndexById = new Map<string, number>();
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    nodeById.set(node.entityId, node);
    nodeIndexById.set(node.entityId, i);
  }

  const directedBundles = new Map<string, {
    sourceIdx: number;
    targetIdx: number;
    relations: MemoryRelationRecord[];
    weight: number;
    bestRel: MemoryRelationRecord;
  }>();

  for (const rel of graph.relations) {
    const sIdx = nodeIndexById.get(rel.sourceEntityId);
    const tIdx = nodeIndexById.get(rel.targetEntityId);
    if (sIdx === undefined || tIdx === undefined || sIdx === tIdx) continue;
    const dirKey = `${sIdx}->${tIdx}`;
    const existing = directedBundles.get(dirKey);
    if (existing) {
      existing.relations.push(rel);
      existing.weight += rel.weight;
      if (
        rel.confidence > existing.bestRel.confidence
        || (rel.confidence === existing.bestRel.confidence && rel.weight > existing.bestRel.weight)
      ) {
        existing.bestRel = rel;
      }
    } else {
      directedBundles.set(dirKey, {
        sourceIdx: sIdx,
        targetIdx: tIdx,
        relations: [rel],
        weight: rel.weight,
        bestRel: rel,
      });
    }
  }

  const edges: RenderEdge[] = [];
  const adjTemp = new Map<number, { neighborIndices: Set<number>; edgeIndices: Set<number> }>();
  const getAdj = (idx: number) => {
    let entry = adjTemp.get(idx);
    if (!entry) {
      entry = { neighborIndices: new Set<number>(), edgeIndices: new Set<number>() };
      adjTemp.set(idx, entry);
    }
    return entry;
  };

  for (const [dirKey, bundle] of directedBundles) {
    const hasReverse = directedBundles.has(`${bundle.targetIdx}->${bundle.sourceIdx}`);
    const edgeIdx = edges.length;
    const relationIds = bundle.relations.map(r => r.relationId);
    const primaryPredicate = bundle.relations.length === 1
      ? bundle.bestRel.predicate
      : `${bundle.bestRel.predicate} (+${bundle.relations.length - 1})`;

    edges.push({
      id: bundle.relations.length === 1 ? bundle.bestRel.relationId : `bundle:${dirKey}`,
      sourceIdx: bundle.sourceIdx,
      targetIdx: bundle.targetIdx,
      relationIds,
      primaryPredicate,
      weight: bundle.weight,
      // Positive offset bends right of travel direction, separating A->B and B->A symmetrically.
      curveOffset: hasReverse ? 16 : 0,
    });

    const sAdj = getAdj(bundle.sourceIdx);
    sAdj.neighborIndices.add(bundle.targetIdx);
    sAdj.edgeIndices.add(edgeIdx);

    const tAdj = getAdj(bundle.targetIdx);
    tAdj.neighborIndices.add(bundle.sourceIdx);
    tAdj.edgeIndices.add(edgeIdx);
  }

  const spatialGrid = buildSpatialGrid(nodes);

  return {
    nodes,
    nodeById,
    nodeIndexById,
    edges,
    neighborsByNode: adjTemp,
    spatialGrid,
    bounds: layout.bounds,
    coreRegion: layout.coreRegion,
  };
}
