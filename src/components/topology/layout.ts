import * as dagre from '@dagrejs/dagre';
import type { Node } from '@xyflow/react';
import type { TopologyGraph, TopologyNode, TopologyEdge, TopologyLane } from '../../../shared/types';

export const NODE_DIM: Record<TopologyNode['kind'], { width: number; height: number }> = {
  entry: { width: 212, height: 88 },
  frps: { width: 252, height: 120 },
  frpc: { width: 238, height: 110 },
  service: { width: 224, height: 92 },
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

interface LanePrepared {
  lane: TopologyLane;
  children: TopologyNode[];
  offsets: Map<string, { x: number; y: number }>;
  contentW: number;
  contentH: number;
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

  // 先逐泳道计算紧凑的 dagre 局部坐标
  const prepared: LanePrepared[] = orderedLaneIds.map((lid) => {
    const children = groups.get(lid)!;
    const lane: TopologyLane = laneMap.get(lid) || {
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
    g.setGraph({ rankdir: 'LR', nodesep: 18, ranksep: 80, marginx: 20, marginy: 20, edgesep: 12 });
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

    let minX = Infinity;
    let minY = Infinity;
    const raw = new Map<string, { x: number; y: number }>();
    children.forEach((c) => {
      const p = g.node(c.id) as { x: number; y: number } | undefined;
      const dim = NODE_DIM[c.kind] || NODE_DIM.frpc;
      const pos = p ? { x: p.x - dim.width / 2, y: p.y - dim.height / 2 } : { x: 24, y: 24 };
      raw.set(c.id, pos);
      if (pos.x < minX) minX = pos.x;
      if (pos.y < minY) minY = pos.y;
    });
    if (!Number.isFinite(minX)) minX = 0;
    if (!Number.isFinite(minY)) minY = 0;

    let contentW = 400;
    let contentH = 160;
    const offsets = new Map<string, { x: number; y: number }>();
    children.forEach((c) => {
      const r = raw.get(c.id)!;
      const dim = NODE_DIM[c.kind] || NODE_DIM.frpc;
      const ox = r.x - minX;
      const oy = r.y - minY;
      offsets.set(c.id, { x: ox, y: oy });
      contentW = Math.max(contentW, ox + dim.width);
      contentH = Math.max(contentH, oy + dim.height);
    });

    return { lane, children, offsets, contentW, contentH };
  });

  // 多集群总览时采用双列泳道网格排布，避免纵向拉成一条过细的长条导致缩放极小
  const cols = clusterFilter === 'all' && prepared.length >= 2 ? 2 : 1;
  const colW = Math.max(760, ...prepared.map((p) => p.contentW + 72));
  const colGap = 56;
  const rowGap = 44;
  const laneTopPad = 72;
  const laneBottomPad = 34;
  const laneSidePad = 36;

  const rowHeights: number[] = [];
  prepared.forEach((p, i) => {
    const r = Math.floor(i / cols);
    rowHeights[r] = Math.max(rowHeights[r] || 0, p.contentH + laneTopPad + laneBottomPad);
  });
  const rowY: number[] = [];
  let runningY = 0;
  for (let r = 0; r < rowHeights.length; r++) {
    rowY[r] = runningY;
    runningY += rowHeights[r] + rowGap;
  }

  const rfNodes: Node[] = [];
  prepared.forEach((p, i) => {
    const cIdx = i % cols;
    const rIdx = Math.floor(i / cols);
    const laneBaseX = cIdx * (colW + colGap);
    const laneBaseY = rowY[rIdx] || 0;

    const finalPositions = new Map<string, { x: number; y: number }>();
    let minChildX = Infinity;
    let maxChildX = -Infinity;
    let maxChildY = -Infinity;
    p.children.forEach((c) => {
      const dim = NODE_DIM[c.kind] || NODE_DIM.frpc;
      const offset = p.offsets.get(c.id)!;
      const saved = savedPositions.get(c.id);
      const pos = saved ? { x: saved.x, y: saved.y } : { x: laneBaseX + laneSidePad + offset.x, y: laneBaseY + laneTopPad + offset.y };
      finalPositions.set(c.id, pos);
      if (pos.x < minChildX) minChildX = pos.x;
      if (pos.x + dim.width > maxChildX) maxChildX = pos.x + dim.width;
      if (pos.y + dim.height > maxChildY) maxChildY = pos.y + dim.height;
    });
    if (!Number.isFinite(minChildX)) minChildX = laneBaseX + laneSidePad;
    if (!Number.isFinite(maxChildX)) maxChildX = minChildX + 600;
    if (!Number.isFinite(maxChildY)) maxChildY = laneBaseY + laneTopPad + 120;

    const laneX = Math.min(laneBaseX, minChildX - laneSidePad);
    const laneW = Math.max(colW, maxChildX - laneX + laneSidePad);
    const computedLaneH = Math.max(laneTopPad + 80 + laneBottomPad, maxChildY - laneBaseY + laneBottomPad);

    rfNodes.push({
      id: p.lane.id,
      type: 'lane',
      position: { x: laneX, y: laneBaseY },
      width: laneW,
      height: computedLaneH,
      style: { width: laneW, height: computedLaneH, zIndex: 0 },
      zIndex: 0,
      draggable: false,
      selectable: false,
      focusable: false,
      data: {
        label: p.lane.title,
        sublabel: p.lane.subtitle,
        laneTitle: p.lane.title,
        laneSubtitle: `${p.lane.environment ? p.lane.environment.toUpperCase() + ' · ' : ''}${p.lane.subtitle || ''}`,
        laneEnv: p.lane.environment,
        laneColor: p.lane.color,
        laneUnhealthy: p.lane.unhealthyCount,
        kind: 'lane',
        status: p.lane.unhealthyCount > 0 ? 'degraded' : 'online',
      },
    });

    p.children.forEach((c) => {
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
          laneColor: p.lane.color,
          proxiesCount: c.proxies?.length || 0,
          refId: c.refId,
          metadata: c.metadata,
          proxies: c.proxies,
        },
      });
    });
  });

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
