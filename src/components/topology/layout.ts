import * as dagre from '@dagrejs/dagre';
import type { Node, Edge } from '@xyflow/react';
import type { TopologyGraph, TopologyNode, TopologyEdge, TopologyLane } from '../../../shared/types';

export const NODE_DIM: Record<TopologyNode['kind'], { width: number; height: number }> = {
  entry: { width: 196, height: 78 },
  frps: { width: 236, height: 108 },
  frpc: { width: 222, height: 98 },
  service: { width: 208, height: 82 },
};

export interface LayoutOptions {
  clusterFilter: string;
  hideServices: boolean;
  savedPositions: Map<string, { x: number; y: number }>;
}

export interface LayoutResult {
  baseNodes: Node[];
  visibleTopoNodes: TopologyNode[];
  visibleEdges: TopologyEdge[];
}

function matchesCluster(n: TopologyNode, filter: string): boolean {
  if (filter === 'all') return true;
  return n.clusterId === filter || n.laneId === filter || `lane-${n.clusterId}` === filter;
}

export function computeTopologyLayout(graph: TopologyGraph, opts: LayoutOptions): LayoutResult {
  const { clusterFilter, hideServices, savedPositions } = opts;

  const visibleTopoNodes = graph.nodes.filter((n) => {
    if (!matchesCluster(n, clusterFilter)) return false;
    if (hideServices && n.kind === 'service') return false;
    return true;
  });
  const visibleIds = new Set(visibleTopoNodes.map((n) => n.id));
  const visibleEdges = graph.edges.filter((e) => visibleIds.has(e.source) && visibleIds.has(e.target));

  const laneMap = new Map<string, TopologyLane>();
  graph.lanes.forEach((l) => laneMap.set(l.id, l));

  const groups = new Map<string, TopologyNode[]>();
  for (const n of visibleTopoNodes) {
    const lid = n.laneId || `lane-${n.clusterId}`;
    if (!groups.has(lid)) groups.set(lid, []);
    groups.get(lid)!.push(n);
  }

  const orderedLaneIds: string[] = [];
  graph.lanes.forEach((l) => {
    if (groups.has(l.id)) orderedLaneIds.push(l.id);
  });
  groups.forEach((_, lid) => {
    if (!orderedLaneIds.includes(lid)) orderedLaneIds.push(lid);
  });

  const rfNodes: Node[] = [];
  let cursorY = 0;

  for (const lid of orderedLaneIds) {
    const children = groups.get(lid)!;
    const lane = laneMap.get(lid) || {
      id: lid,
      clusterId: children[0]?.clusterId || '',
      title: children[0]?.label || '集群泳道',
      subtitle: '',
      environment: '',
      color: '#35d6c1',
      nodeCount: children.length,
      unhealthyCount: 0,
    };

    const g = new dagre.graphlib.Graph();
    g.setGraph({ rankdir: 'LR', nodesep: 26, ranksep: 95, marginx: 24, marginy: 24, edgesep: 16 });
    g.setDefaultEdgeLabel(() => ({}));

    const childIds = new Set(children.map((c) => c.id));
    children.forEach((c) => {
      const dim = NODE_DIM[c.kind] || NODE_DIM.frpc;
      g.setNode(c.id, { width: dim.width, height: dim.height });
    });
    visibleEdges.forEach((e) => {
      if (childIds.has(e.source) && childIds.has(e.target)) g.setEdge(e.source, e.target);
    });

    dagre.layout(g);

    const dagrePos = new Map<string, { x: number; y: number }>();
    children.forEach((c) => {
      const p = g.node(c.id) as { x: number; y: number } | undefined;
      const dim = NODE_DIM[c.kind] || NODE_DIM.frpc;
      if (p) dagrePos.set(c.id, { x: p.x - dim.width / 2, y: p.y - dim.height / 2 });
      else dagrePos.set(c.id, { x: 24, y: 24 });
    });

    let minDagreY = Infinity;
    children.forEach((c) => {
      const dp = dagrePos.get(c.id)!;
      if (dp.y < minDagreY) minDagreY = dp.y;
    });
    const targetTopY = cursorY + 72;
    const shiftY = targetTopY - minDagreY;

    const finalPositions = new Map<string, { x: number; y: number }>();
    children.forEach((c) => {
      const dp = dagrePos.get(c.id)!;
      const saved = savedPositions.get(c.id);
      finalPositions.set(c.id, saved ? { x: saved.x, y: saved.y } : { x: dp.x, y: dp.y + shiftY });
    });

    // Compute lane bounding box from final positions
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    children.forEach((c) => {
      const pos = finalPositions.get(c.id)!;
      const dim = NODE_DIM[c.kind] || NODE_DIM.frpc;
      if (pos.x < minX) minX = pos.x;
      if (pos.x + dim.width > maxX) maxX = pos.x + dim.width;
      if (pos.y < minY) minY = pos.y;
      if (pos.y + dim.height > maxY) maxY = pos.y + dim.height;
    });
    if (!Number.isFinite(minX)) {
      minX = 0;
      maxX = 600;
      minY = targetTopY;
      maxY = targetTopY + 120;
    }

    const laneX = minX - 36;
    const laneY = cursorY;
    const laneW = Math.max(480, maxX - minX + 72);
    const laneH = maxY - laneY - 34 + 34 + 0; // top offset 72 + content + bottom padding 34
    const computedLaneH = maxY - laneY + 34;

    rfNodes.push({
      id: lane.id,
      type: 'lane',
      position: { x: laneX, y: laneY },
      width: laneW,
      height: computedLaneH,
      style: { width: laneW, height: computedLaneH, zIndex: 0 },
      zIndex: 0,
      draggable: false,
      selectable: false,
      focusable: false,
      data: {
        label: lane.title,
        sublabel: lane.subtitle,
        laneTitle: lane.title,
        laneSubtitle: `${lane.environment ? lane.environment.toUpperCase() + ' · ' : ''}${lane.subtitle || ''}`,
        laneEnv: lane.environment,
        laneColor: lane.color,
        laneUnhealthy: lane.unhealthyCount,
        kind: 'lane',
        status: lane.unhealthyCount > 0 ? 'degraded' : 'online',
      },
    });

    children.forEach((c) => {
      const pos = finalPositions.get(c.id)!;
      const dim = NODE_DIM[c.kind] || NODE_DIM.frpc;
      rfNodes.push({
        id: c.id,
        type: c.kind,
        position: { x: pos.x, y: pos.y },
        style: { width: dim.width, height: dim.height, zIndex: 2 },
        zIndex: 2,
        data: {
          ...c.metrics,
          label: c.label,
          sublabel: c.sublabel,
          status: c.status,
          kind: c.kind,
          badges: c.badges || [],
          ports: c.ports || [],
          metrics: c.metrics || {},
          managed: c.managed,
          laneColor: lane.color,
          proxiesCount: c.proxies?.length || 0,
        },
      });
    });

    void laneH;
    cursorY = Math.max(laneY + computedLaneH + 46, maxY + 34 + 46);
  }

  return { baseNodes: rfNodes, visibleTopoNodes, visibleEdges };
}

export function computeBfsFocus(
  selectedNodeId: string | null,
  edges: Array<{ id: string; source: string; target: string }>,
): { nodes: Set<string>; edges: Set<string> } {
  const nodes = new Set<string>();
  const edgeSet = new Set<string>();
  if (!selectedNodeId) return { nodes, edges: edgeSet };
  nodes.add(selectedNodeId);
  const queue = [selectedNodeId];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const e of edges) {
      if (e.source === cur && !nodes.has(e.target)) {
        nodes.add(e.target);
        edgeSet.add(e.id);
        queue.push(e.target);
      } else if (e.target === cur && !nodes.has(e.source)) {
        nodes.add(e.source);
        edgeSet.add(e.id);
        queue.push(e.source);
      } else if (e.source === cur || e.target === cur) {
        edgeSet.add(e.id);
      }
    }
  }
  return { nodes, edges: edgeSet };
}
