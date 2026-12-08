import type { EdgeData, GraphData, NodeData } from '@antv/g6';
import type { MemoryEntityType, MemoryGraphResponse, MemoryRelationRecord } from '@susuro/contracts';
import { nodeRadius, type buildMemoryGraphLayout } from './memory-graph-layout';

const GROUP_WIDTH = 140;
const GROUP_HEIGHT = 46;

function groupName(names: readonly string[]) {
  const name = names.join(' · ');
  const characters = Array.from(name);
  return characters.length > 12 ? `${characters.slice(0, 11).join('')}…` : name;
}

export function buildMemoryGraphProjection(
  graph: MemoryGraphResponse,
  layout: ReturnType<typeof buildMemoryGraphLayout>,
  expandedGroups: ReadonlySet<string>,
  colors: Record<MemoryEntityType, string>,
  isDark = false,
) {
  const palette = isDark
    ? {
        groupFill: '#1e293b',
        groupStroke: '#60a5fa',
        groupLabelFill: '#f1f5f9',
        nodeStroke: 'rgba(226, 232, 240, 0.85)',
        labelFill: '#f1f5f9',
        labelStroke: '#09090b',
        labelBgFill: 'rgba(15, 23, 42, 0.88)',
        edgeStroke: '#94a3b8',
        edgeOpacityCompact: 0.22,
        edgeOpacityNormal: 0.45,
        edgeLabelFill: '#f8fafc',
        edgeLabelBgFill: 'rgba(15, 23, 42, 0.92)',
      }
    : {
        groupFill: '#dbeafe',
        groupStroke: '#6d9bdb',
        groupLabelFill: '#183b67',
        nodeStroke: '#ffffff',
        labelFill: '#172033',
        labelStroke: '#ffffff',
        labelBgFill: '#f8fafc',
        edgeStroke: '#64748b',
        edgeOpacityCompact: 0.35,
        edgeOpacityNormal: 0.55,
        edgeLabelFill: '#172033',
        edgeLabelBgFill: '#f8fafc',
      };
  const nodes: NodeData[] = [];
  const edges: EdgeData[] = [];
  const nodeEntities = new Map<string, string>();
  const nodeGroups = new Map<string, string>();
  const edgeRelations = new Map<string, string[]>();
  const visibleNodes = new Map<string, string>();
  const entities = new Map(graph.entities.map(entity => [entity.entityId, entity]));

  let estimatedVisibleNodes = 0;
  for (const group of layout.groups) {
    estimatedVisibleNodes += group.entityIds.length > 1 && !expandedGroups.has(group.id) ? 1 : group.entityIds.length;
  }
  const compactMode = estimatedVisibleNodes > 180;

  for (const group of layout.groups) {
    const members = group.entityIds.map(id => entities.get(id)!);
    if (members.length > 1 && !expandedGroups.has(group.id)) {
      const id = `group:${group.id}`;
      const ranked = [...members].sort((a, b) => b.mentionCount - a.mentionCount || a.entityId.localeCompare(b.entityId));
      const names = ranked.slice(0, 2).map(entity => entity.canonicalName);
      const center = { x: 0, y: 0 };
      for (const entity of members) {
        const point = layout.positions.get(entity.entityId)!;
        center.x += point.x / members.length;
        center.y += point.y / members.length;
        visibleNodes.set(entity.entityId, id);
      }
      nodeGroups.set(id, group.id);
      nodes.push({
        id,
        type: 'rect',
        data: { name: names.join(' · '), count: members.length },
        style: {
          ...center,
          size: [GROUP_WIDTH, GROUP_HEIGHT],
          radius: 9,
          fill: palette.groupFill,
          stroke: palette.groupStroke,
          lineWidth: 1.5,
          labelText: `${groupName(names)}\n${members.length} 个节点`,
          labelPlacement: 'center',
          labelFill: palette.groupLabelFill,
          labelFontWeight: 600,
          labelFontSize: 11,
          labelLineHeight: 15,
          cursor: 'pointer',
        },
      });
      continue;
    }

    for (const entity of members) {
      const id = `entity:${entity.entityId}`;
      visibleNodes.set(entity.entityId, id);
      nodeEntities.set(id, entity.entityId);
      nodes.push({
        id,
        type: 'circle',
        data: { name: entity.canonicalName },
        style: {
          ...layout.positions.get(entity.entityId),
          size: nodeRadius(entity) * 2,
          fill: colors[entity.entityType],
          stroke: palette.nodeStroke,
          lineWidth: compactMode ? 1 : 2,
          labelText: compactMode && entity.mentionCount < 2 ? '' : entity.canonicalName,
          labelPlacement: 'bottom',
          labelFontSize: compactMode ? 11 : 12,
          labelFontWeight: 500,
          labelMaxWidth: 144,
          ...(compactMode
            ? {
                labelStroke: palette.labelStroke,
                labelLineWidth: 3,
              }
            : {
                labelWordWrap: true,
                labelMaxLines: 1,
                labelBackground: true,
                labelBackgroundFill: palette.labelBgFill,
                labelBackgroundRadius: 4,
                labelPadding: [1, 4],
              }),
          labelFill: palette.labelFill,
          cursor: 'pointer',
        },
      });
    }
  }

  const groupsByPair = new Map<string, { source: string; target: string; relations: MemoryRelationRecord[] }>();
  for (const relation of graph.relations) {
    const source = visibleNodes.get(relation.sourceEntityId);
    const target = visibleNodes.get(relation.targetEntityId);
    if (!source || !target) continue;
    const involvesGroup = nodeGroups.has(source) || nodeGroups.has(target);
    if (involvesGroup && source === target) continue;
    const id = involvesGroup ? `bundle:${JSON.stringify([source, target])}` : `relation:${relation.relationId}`;
    const bundle = groupsByPair.get(id);
    if (bundle) bundle.relations.push(relation);
    else groupsByPair.set(id, { source, target, relations: [relation] });
  }

  const parallel = new Map<string, EdgeData[]>();
  for (const [id, { source, target, relations }] of groupsByPair) {
    const text = relations.length === 1 ? relations[0]!.predicate : `${relations.length} 条关系`;
    const edge: EdgeData = {
      id,
      source,
      target,
      style: {
        stroke: palette.edgeStroke,
        strokeOpacity: compactMode ? palette.edgeOpacityCompact : palette.edgeOpacityNormal,
        lineWidth: Math.min(3, 1 + Math.log2(relations.length) * 0.5),
        endArrow: !compactMode || relations.length > 1,
        endArrowSize: 7,
        increasedLineWidthForHitTesting: compactMode ? 4 : 7,
        label: false,
        labelText: text,
        labelAutoRotate: false,
        labelFontSize: 11,
        labelFill: palette.edgeLabelFill,
        labelBackground: true,
        labelBackgroundFill: palette.edgeLabelBgFill,
        labelBackgroundRadius: 4,
        cursor: 'pointer',
      },
    };
    edgeRelations.set(id, relations.map(relation => relation.relationId));
    edges.push(edge);
    const pair = JSON.stringify([source, target].sort());
    const siblings = parallel.get(pair);
    if (siblings) siblings.push(edge);
    else parallel.set(pair, [edge]);
  }
  for (const siblings of parallel.values()) {
    if (siblings.length <= 1) continue;
    siblings.sort((a, b) => a.id!.localeCompare(b.id!));
    siblings.forEach((edge, index) => {
      const direction = edge.source < edge.target ? 1 : -1;
      const offset = (index - (siblings.length - 1) / 2) * 22;
      edge.type = 'quadratic';
      edge.style = { ...edge.style, curveOffset: direction * offset };
    });
  }
  const data: GraphData = { nodes, edges };
  return { data, nodeEntities, nodeGroups, edgeRelations, compactMode };
}
