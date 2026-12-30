import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  ReactFlow,
  Background,
  BackgroundVariant,
  MiniMap,
  Controls,
  Panel,
  ReactFlowProvider,
  useReactFlow,
  useNodesState,
  type Node,
  type Edge,
  type OnNodeDrag,
  type NodeMouseHandler,
  type EdgeMouseHandler,
} from '@xyflow/react';
import { toPng } from 'html-to-image';
import {
  Search,
  Download,
  GitBranch,
  Layers,
  Zap,
  AlertTriangle,
  EyeOff,
  ChevronDown,
  ChevronUp,
  Network,
  RefreshCw,
  Plus,
  Cable,
} from 'lucide-react';
import type { NodeDto, TopologyGraph, TopologyNode, TopologyEdge } from '../../shared/types';
import { get, post, del, subscribeEvents, debounce } from '../api/client';
import { nodeTypes } from '../components/topology/TopologyNodes';
import { edgeTypes } from '../components/topology/TopologyEdge';
import { computeTopologyLayout, computeBfsFocus, NODE_DIM, type LayoutResult } from '../components/topology/layout';
import { TopologyInspector, type TopoSelection } from '../components/topology/TopologyInspector';
import { ChannelCreateModal } from '../components/topology/ChannelCreateModal';
import { AutoAdoptModal } from '../components/topology/AutoAdoptModal';
import { ManualAdoptModal } from '../components/topology/ManualAdoptModal';
import { ConfirmDialog } from '../components/ui';
import { useAuth, useTheme, useToast, useUI } from '../context/AppContext';
import { errMsg, dateStamp, downloadBlob } from '../utils/format';

function nodeColorForMiniMap(n: Node): string {
  const kind = (n.data?.kind as string) || n.type || '';
  const status = (n.data?.status as string) || 'unknown';
  if (kind === 'lane') return 'transparent';
  if (kind === 'entry') return '#62a8ff';
  if (kind === 'service') return '#5d7088';
  if (status === 'offline') return '#ff647c';
  if (status === 'degraded') return '#ffb454';
  if (kind === 'frps') return '#35d6c1';
  return '#4aa3ff';
}

function TopologyInner() {
  const [searchParams, setSearchParams] = useSearchParams();
  const toast = useToast();
  const { theme } = useTheme();
  const { bumpNodesVersion } = useUI();
  const { hasRole } = useAuth();
  const canOperate = hasRole('operator');
  const { fitView, setCenter, getZoom, getNode } = useReactFlow();

  const [graph, setGraph] = useState<TopologyGraph | null>(null);
  const [nodesCache, setNodesCache] = useState<NodeDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  const [clusterFilter, setClusterFilter] = useState<string>(() => searchParams.get('cluster') || 'all');
  const [hideServices, setHideServices] = useState(false);
  const [onlyAnomaly, setOnlyAnomaly] = useState(false);
  const [showLabels, setShowLabels] = useState(true);
  const [animatedFlow, setAnimatedFlow] = useState(true);
  const [chainFocus, setChainFocus] = useState(true);
  const [selection, setSelection] = useState<TopoSelection>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const [legendOpen, setLegendOpen] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [channelModalOpen, setChannelModalOpen] = useState(false);
  const [autoAdoptOpen, setAutoAdoptOpen] = useState(false);
  const [manualAdoptOpen, setManualAdoptOpen] = useState(false);
  const [refreshingNodeIds, setRefreshingNodeIds] = useState<Set<string>>(() => new Set());
  const [removingNodeId, setRemovingNodeId] = useState<string | null>(null);
  const [removingBusy, setRemovingBusy] = useState(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const savedPositionsRef = useRef<Map<string, { x: number; y: number }>>(new Map());

  const [rfNodes, setRfNodes, onNodesChange] = useNodesState([] as Node[]);
  const [rfEdgesState, setRfEdgesState] = useState<Edge[]>([]);

  const loadData = useCallback(
    async (silent = false) => {
      if (silent) setRefreshing(true);
      else setLoading(true);
      try {
        const [g, ns] = await Promise.all([
          get<TopologyGraph>('/topology'),
          get<NodeDto[]>('/nodes').catch(() => [] as NodeDto[]),
        ]);
        setGraph(g);
        setNodesCache(ns);
        setError('');
      } catch (err) {
        setError(errMsg(err, '加载拓扑数据失败'));
        if (!silent) toast.error('拓扑加载失败', errMsg(err));
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [toast],
  );

  const handleRefreshNode = useCallback(
    async (nodeId: string) => {
      if (!nodeId) return;
      setRefreshingNodeIds((prev) => {
        const next = new Set(prev);
        next.add(nodeId);
        return next;
      });
      try {
        const res = await post<{ ok: boolean; message: string }>(`/nodes/${encodeURIComponent(nodeId)}/probe`);
        if (res?.ok) toast.success('节点数据已刷新', res.message || '已重新采集该节点数据');
        else toast.warning('节点刷新未通过', res?.message || '未获取到最新节点数据');
        await loadData(true);
      } catch (err) {
        toast.error('刷新节点失败', errMsg(err));
      } finally {
        setRefreshingNodeIds((prev) => {
          const next = new Set(prev);
          next.delete(nodeId);
          return next;
        });
      }
    },
    [loadData, toast],
  );

  const handleRequestRemoveNode = useCallback((nodeId: string) => {
    if (!nodeId) return;
    setRemovingNodeId(nodeId);
  }, []);

  const handleConfirmRemoveNode = useCallback(async () => {
    if (!removingNodeId) return;
    setRemovingBusy(true);
    try {
      await del(`/nodes/${encodeURIComponent(removingNodeId)}`);
      const removedName = graph?.nodes.find((n) => n.refId === removingNodeId)?.label || nodesCache.find((n) => n.id === removingNodeId)?.name || removingNodeId;
      toast.success('节点已移除', `已从面板移除节点 ${removedName}`);
      bumpNodesVersion();
      setRemovingNodeId(null);
      setSelection((prev) => {
        if (prev?.type !== 'node') return prev;
        return graph?.nodes.find((n) => n.id === prev.id)?.refId === removingNodeId ? null : prev;
      });
      await loadData(true);
    } catch (err) {
      toast.error('移除节点失败', errMsg(err));
    } finally {
      setRemovingBusy(false);
    }
  }, [removingNodeId, graph, nodesCache, toast, loadData, bumpNodesVersion]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    const d = debounce(() => {
      void loadData(true);
    }, 3000);
    const unsub = subscribeEvents((type) => {
      if (type === 'nodes') d();
    });
    return () => {
      d.cancel();
      unsub();
    };
  }, [loadData]);

  // 首次打开未指定 ?cluster= 时默认聚焦第一条泳道（默认资源池或第一个分组），保证节点可读；用户可点“全部分组”切换总览
  const autoPickedClusterRef = useRef(false);
  useEffect(() => {
    if (!graph || autoPickedClusterRef.current) return;
    if (searchParams.get('cluster')) {
      autoPickedClusterRef.current = true;
      return;
    }
    const first = graph.lanes[0]?.clusterId;
    autoPickedClusterRef.current = true;
    if (first) {
      const next = new URLSearchParams(searchParams);
      next.set('cluster', first);
      setSearchParams(next, { replace: true });
      setClusterFilter(first);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph]);

  // Sync URL ?cluster=
  useEffect(() => {
    const c = searchParams.get('cluster') || 'all';
    if (c !== clusterFilter) setClusterFilter(c);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  const handleClusterChange = (val: string) => {
    setClusterFilter(val);
    const next = new URLSearchParams(searchParams);
    if (val === 'all') next.delete('cluster');
    else next.set('cluster', val);
    setSearchParams(next, { replace: true });
    window.setTimeout(() => {
      void fitView({ padding: 0.14, duration: 450 });
    }, 80);
  };

  const layoutResult = useMemo<LayoutResult>(() => {
    if (!graph) return { baseNodes: [], visibleTopoNodes: [], visibleEdges: [] as TopologyEdge[] };
    return computeTopologyLayout(graph, {
      clusterFilter,
      hideServices,
      savedPositions: savedPositionsRef.current,
    });
    // positionsRef mutations intentionally don't trigger relayout; user drags handled by React Flow
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph, clusterFilter, hideServices]);

  const nodesMap = useMemo(() => {
    const m = new Map<string, NodeDto>();
    nodesCache.forEach((n) => m.set(n.id, n));
    return m;
  }, [nodesCache]);

  const selectedNodeId = selection?.type === 'node' ? selection.id : null;
  const initialChannelProxyId = useMemo(() => {
    if (!selectedNodeId || !graph) return undefined;
    const selected = graph.nodes.find((n) => n.id === selectedNodeId);
    if (selected?.kind !== 'frpc' || !selected.managed) return undefined;
    return selected.refId;
  }, [selectedNodeId, graph]);
  const focusBfs = useMemo(() => computeBfsFocus(selectedNodeId, layoutResult.visibleEdges), [selectedNodeId, layoutResult.visibleEdges]);

  const anomalyIds = useMemo(() => {
    if (!onlyAnomaly || !graph) return null;
    const ids = new Set<string>();
    layoutResult.visibleTopoNodes.forEach((n) => {
      if (n.status === 'offline' || n.status === 'degraded') {
        ids.add(n.id);
        layoutResult.visibleEdges.forEach((e) => {
          if (e.source === n.id) ids.add(e.target);
          if (e.target === n.id) ids.add(e.source);
        });
      }
    });
    return ids;
  }, [onlyAnomaly, graph, layoutResult.visibleTopoNodes, layoutResult.visibleEdges]);

  useEffect(() => {
    const focusActive = Boolean(selectedNodeId) && chainFocus;
    const computed = layoutResult.baseNodes.map((n) => {
      if (n.type === 'lane') return { ...n, style: { ...n.style, opacity: 1 } };
      let opacity = 1;
      let dimmed = false;
      if (focusActive) {
        if (!focusBfs.nodes.has(n.id)) {
          opacity = onlyAnomaly ? 0.12 : 0.2;
          dimmed = true;
        }
      }
      if (anomalyIds && !anomalyIds.has(n.id)) {
        opacity = Math.min(opacity, 0.12);
        dimmed = true;
      }
      const refId = n.data?.refId ? String(n.data.refId) : '';
      return {
        ...n,
        selected: n.id === selectedNodeId,
        style: { ...n.style, opacity, transition: 'opacity 200ms ease' },
        data: {
          ...n.data,
          dimmed,
          onRefreshNode: handleRefreshNode,
          onRemoveNode: handleRequestRemoveNode,
          refreshing: Boolean(refId && refreshingNodeIds.has(refId)),
        },
      };
    });

    const rfEdges: Edge[] = layoutResult.visibleEdges.map((e) => {
      let dimmed = false;
      if (focusActive && !focusBfs.edges.has(e.id)) dimmed = true;
      if (anomalyIds && (!anomalyIds.has(e.source) || !anomalyIds.has(e.target))) dimmed = true;
      const highlight = Boolean(focusActive && selectedNodeId && (e.source === selectedNodeId || e.target === selectedNodeId) && focusBfs.edges.has(e.id));
      return {
        id: e.id,
        source: e.source,
        target: e.target,
        type: 'topo',
        selected: selection?.type === 'edge' && selection.id === e.id,
        data: {
          label: e.label || (e.proxyType ? e.proxyType.toUpperCase() : ''),
          status: e.status,
          proxyType: e.proxyType,
          rate: e.rate,
          showLabel: showLabels,
          dimmed,
          animatedFlow,
          highlight,
        },
      };
    });

    setRfNodes(computed);
    setRfEdgesState(rfEdges);
  }, [
    layoutResult,
    selectedNodeId,
    chainFocus,
    onlyAnomaly,
    focusBfs,
    anomalyIds,
    showLabels,
    animatedFlow,
    selection,
    setRfNodes,
    handleRefreshNode,
    handleRequestRemoveNode,
    refreshingNodeIds,
  ]);

  // 拓扑结构或可见位置变化时执行 fitView；用位置签名做 key，避免普通 setRfNodes 重渲染取消待执行的 fitView
  const layoutFitKey = useMemo(
    () =>
      `${clusterFilter}|${hideServices ? 'h' : 's'}|` +
      layoutResult.baseNodes
        .filter((n) => n.type !== 'lane')
        .map((n) => `${n.id}:${Math.round(n.position.x)}:${Math.round(n.position.y)}`)
        .join(','),
    [layoutResult.baseNodes, clusterFilter, hideServices],
  );
  const hasLayoutNodes = layoutResult.baseNodes.length > 0;
  useEffect(() => {
    if (!hasLayoutNodes) return;
    let cancelled = false;
    let retryTimer: number | undefined;
    const t = window.setTimeout(() => {
      if (cancelled) return;
      void fitView({ padding: 0.12, duration: 400 })
        .then((ok) => {
          if (!ok && !cancelled) {
            retryTimer = window.setTimeout(() => {
              if (!cancelled) void fitView({ padding: 0.12, duration: 400 });
            }, 150);
          }
        })
        .catch(() => {});
    }, 80);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    };
  }, [layoutFitKey, hasLayoutNodes, fitView]);

  // Clear stale selection if hidden by filter
  useEffect(() => {
    if (selection?.type === 'node' && graph && !layoutResult.visibleTopoNodes.some((n) => n.id === selection.id)) {
      setSelection(null);
    }
  }, [selection, graph, layoutResult.visibleTopoNodes]);

  const handleNodeDragStop = useCallback<OnNodeDrag<Node>>((_, node) => {
    savedPositionsRef.current.set(node.id, { x: node.position.x, y: node.position.y });
  }, []);

  const handleNodeClick = useCallback<NodeMouseHandler>((_, node) => {
    if (node.type === 'lane') return;
    setSelection({ type: 'node', id: node.id });
  }, []);

  const handleEdgeClick = useCallback<EdgeMouseHandler>((_, edge) => {
    setSelection({ type: 'edge', id: edge.id });
  }, []);

  const handleRelayout = useCallback(() => {
    savedPositionsRef.current.clear();
    // Trigger re-layout even if graph reference unchanged by re-setting a cloned graph object
    setGraph((prev) => (prev ? { ...prev } : prev));
    window.setTimeout(() => {
      void fitView({ padding: 0.12, duration: 500 });
    }, 80);
    toast.info('已重新自动布局');
  }, [fitView, toast]);

  const searchMatches = useMemo(() => {
    if (!graph || !searchQuery.trim()) return [];
    const q = searchQuery.trim().toLowerCase();
    return graph.nodes
      .filter((n) => {
        if (clusterFilter !== 'all' && !(n.clusterId === clusterFilter || n.laneId === clusterFilter || `lane-${n.clusterId}` === clusterFilter)) return false;
        if (hideServices && n.kind === 'service') return false;
        return `${n.label} ${n.sublabel} ${n.badges.join(' ')} ${n.ports.join(' ')}`.toLowerCase().includes(q);
      })
      .slice(0, 8);
  }, [graph, searchQuery, clusterFilter, hideServices]);

  const focusGraphNode = useCallback(
    (graphNodeId: string) => {
      setSelection({ type: 'node', id: graphNodeId });
      const rfNode = getNode(graphNodeId);
      if (rfNode) {
        const dim = NODE_DIM[(rfNode.type as TopologyNode['kind']) || 'frpc'] || { width: 220, height: 98 };
        const cx = rfNode.position.x + (rfNode.measured?.width || dim.width) / 2;
        const cy = rfNode.position.y + (rfNode.measured?.height || dim.height) / 2;
        void setCenter(cx, cy, { zoom: Math.max(getZoom(), 1.05), duration: 500 });
      }
    },
    [getNode, setCenter, getZoom],
  );

  const handleExportPng = async () => {
    const root = stageRef.current?.querySelector('.react-flow') as HTMLElement | null;
    if (!root || exporting) return;
    setExporting(true);
    try {
      await fitView({ padding: 0.1, duration: 0 });
      await new Promise((r) => setTimeout(r, 160));
      const bgHex = getComputedStyle(document.documentElement).getPropertyValue('--canvas-bg').trim() || (theme === 'dark' ? '#0b1017' : '#eef3f8');
      const dataUrl = await toPng(root, {
        backgroundColor: bgHex,
        pixelRatio: 2,
        cacheBust: true,
        filter: (el) => {
          if (el instanceof HTMLElement) {
            if (
              el.classList.contains('topology-floating-ui') ||
              el.classList.contains('react-flow__minimap') ||
              el.classList.contains('react-flow__controls') ||
              el.classList.contains('react-flow__attribution')
            ) {
              return false;
            }
          }
          return true;
        },
      });
      const saved = await downloadBlob(`frpcluster-topology-${dateStamp()}.png`, dataUrl, 'image/png');
      if (saved) toast.success('拓扑高清图已导出', 'PNG · 2x 像素比');
    } catch (err) {
      toast.error('导出 PNG 失败', errMsg(err));
    } finally {
      setExporting(false);
    }
  };

  const summaryText = useMemo(() => {
    if (!graph) return '';
    return `${graph.summary.frps} frps · ${graph.summary.frpc} 客户端 · ${graph.summary.discoveredOnly} 未直管`;
  }, [graph]);

  return (
    <div className="topology-page">
      <div className="topology-toolbar">
        <div className="topo-toolbar-left">
          <div className="topo-title-block">
            <Network size={17} className="text-teal" />
            <span className="topo-toolbar-title">网络拓扑</span>
            {summaryText && <span className="topo-summary-text mono">{summaryText}</span>}
          </div>

          <div className="cluster-pills-strip">
            <button type="button" className={`cluster-pill${clusterFilter === 'all' ? ' active' : ''}`} onClick={() => handleClusterChange('all')}>
              全部分组
            </button>
            {graph?.lanes.map((l) => {
              const active = clusterFilter === l.clusterId || clusterFilter === l.id;
              return (
                <button
                  key={l.id}
                  type="button"
                  className={`cluster-pill${active ? ' active' : ''}`}
                  onClick={() => handleClusterChange(l.clusterId || l.id)}
                  title={l.subtitle}
                >
                  <span className="cluster-dot-sm" style={{ background: l.color || '#35d6c1' }} />
                  {l.title}
                  {l.unhealthyCount > 0 && <span className="cluster-pill-warn mono">{l.unhealthyCount}</span>}
                </button>
              );
            })}
          </div>
        </div>

        <div className="topo-toolbar-right">
          <button
            type="button"
            className="btn btn-outline btn-sm"
            onClick={() => setManualAdoptOpen(true)}
            disabled={!canOperate || !graph}
            title={!canOperate ? '需要操作员或管理员权限' : '输入管理地址与账密即可纳管节点'}
          >
            <Cable size={14} /> 手动纳管
          </button>

          <button
            type="button"
            className="btn btn-outline btn-sm topo-auto-adopt-btn"
            onClick={() => setAutoAdoptOpen(true)}
            disabled={!canOperate || !graph}
            title={
              !canOperate
                ? '需要操作员或管理员权限'
                : '自动探测未纳管 frpc 的局域网地址，网络可达即自动纳管'
            }
          >
            <Zap size={14} /> 自动纳管
          </button>

          <button
            type="button"
            className="btn btn-primary btn-sm topo-channel-btn"
            onClick={() => setChannelModalOpen(true)}
            disabled={!canOperate || !graph}
            title={
              !canOperate
                ? '需要操作员或管理员权限'
                : '快速创建 TCP/UDP/HTTP/HTTPS 代理或 STCP/SUDP/XTCP 加密点对点通道'
            }
          >
            <Plus size={14} /> 新增通道
          </button>

          <div className="topo-search-wrap">
            <div className="input-icon-wrap">
              <Search size={13} className="input-leading-icon" />
              <input
                className="input input-sm input-with-icon"
                value={searchQuery}
                placeholder="搜索节点 / IP / 端口…"
                onChange={(e) => setSearchQuery(e.target.value)}
                onFocus={() => setSearchFocused(true)}
                onBlur={() => window.setTimeout(() => setSearchFocused(false), 180)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && searchMatches[0]) {
                    focusGraphNode(searchMatches[0].id);
                    setSearchQuery('');
                  }
                }}
              />
            </div>
            {searchFocused && searchQuery.trim() && (
              <div className="topo-search-dropdown">
                {searchMatches.length === 0 ? (
                  <div className="text-xs text-muted p-12">未找到匹配的拓扑节点</div>
                ) : (
                  searchMatches.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className="topo-search-item"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        focusGraphNode(m.id);
                        setSearchQuery('');
                        setSearchFocused(false);
                      }}
                    >
                      <span className={`topo-search-kind mono kind-${m.kind}`}>{m.kind}</span>
                      <div className="topo-search-text">
                        <div className="text-sm font-medium">{m.label}</div>
                        <div className="text-xs text-muted mono">{m.sublabel || m.badges.slice(0, 3).join(' · ')}</div>
                      </div>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>

          <div className="topo-toggles">
            <button
              type="button"
              className={`tool-chip${hideServices ? ' active' : ''}`}
              onClick={() => setHideServices((v) => !v)}
              title="隐藏内网映射聚合服务节点，让链路更清爽"
            >
              <EyeOff size={13} /> 隐藏服务
            </button>
            <button
              type="button"
              className={`tool-chip warn-toggle${onlyAnomaly ? ' active' : ''}`}
              onClick={() => setOnlyAnomaly((v) => !v)}
              title="仅高亮离线/降级节点及其直接上下游"
            >
              <AlertTriangle size={13} /> 仅看异常
            </button>
            <button
              type="button"
              className={`tool-chip${showLabels ? ' active' : ''}`}
              onClick={() => setShowLabels((v) => !v)}
            >
              <Layers size={13} /> 标签
            </button>
            <button
              type="button"
              className={`tool-chip${animatedFlow ? ' active' : ''}`}
              onClick={() => setAnimatedFlow((v) => !v)}
            >
              <Zap size={13} /> 流动
            </button>
            <button type="button" className="tool-chip" onClick={handleRelayout} title="清空手动拖动坐标并重新 dagre 布局">
              <GitBranch size={13} /> 重排
            </button>
            <button type="button" className="tool-chip export-chip" onClick={() => void handleExportPng()} disabled={exporting}>
              <Download size={13} /> {exporting ? '导出中…' : 'PNG'}
            </button>
            <button type="button" className="btn-icon btn-ghost btn-xs" title="刷新拓扑数据" onClick={() => void loadData(true)}>
              <RefreshCw size={14} className={refreshing ? 'spin' : ''} />
            </button>
          </div>
        </div>
      </div>

      <div className="topology-stage" ref={stageRef}>
        {loading && !graph ? (
          <div className="topology-loading-overlay">
            <div className="topology-radar-loader">
              <span /><span /><span />
              <Network size={28} className="text-teal" />
            </div>
            <div className="text-sm text-secondary mt-12">正在测绘全网隧道与客户端拓扑…</div>
          </div>
        ) : error && !graph ? (
          <div className="topology-loading-overlay">
            <AlertTriangle size={32} className="text-danger mb-12" />
            <div className="font-semibold mb-6">拓扑数据加载失败</div>
            <div className="text-sm text-muted mb-16">{error}</div>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void loadData()}>重新加载</button>
          </div>
        ) : (
          <ReactFlow
            nodes={rfNodes}
            edges={rfEdgesState}
            onNodesChange={onNodesChange}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            onNodeClick={handleNodeClick}
            onEdgeClick={handleEdgeClick}
            onPaneClick={() => setSelection(null)}
            onNodeDragStop={handleNodeDragStop}
            nodesConnectable={false}
            deleteKeyCode={null}
            minZoom={0.15}
            maxZoom={2}
            proOptions={{ hideAttribution: true }}
            colorMode={theme}
          >
            <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="var(--topo-dot-color)" />

            <Panel position="bottom-left" className="topology-floating-ui topo-left-dock">
              <div className="topo-legend-card">
                <div className="topo-legend-head">
                  <span>图例</span>
                  <button type="button" className="btn-icon btn-ghost btn-xs" onClick={() => setLegendOpen((v) => !v)} title={legendOpen ? '折叠图例' : '展开图例'}>
                    {legendOpen ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
                  </button>
                </div>
                {legendOpen && (
                  <div className="topo-legend-body">
                    <div className="legend-row"><span className="legend-swatch swatch-frps" /> frps 服务端</div>
                    <div className="legend-row"><span className="legend-swatch swatch-frpc" /> frpc 已纳管客户端</div>
                    <div className="legend-row"><span className="legend-swatch swatch-unmanaged" /> 发现的未直管客户端</div>
                    <div className="legend-row"><span className="legend-swatch swatch-service" /> 内网映射服务</div>
                    <div className="legend-sep" />
                    <div className="legend-row"><span className="legend-line-solid" /> 在线链路 · 流动为数据包</div>
                    <div className="legend-row"><span className="legend-line-dash" /> 离线 / 中断链路</div>
                    {(selectedNodeId && chainFocus) || onlyAnomaly ? (
                      <button type="button" className="btn btn-outline btn-xs w-full mt-6" onClick={() => { setSelection(null); if (onlyAnomaly) setOnlyAnomaly(false); }}>
                        取消聚焦 / 显示全部
                      </button>
                    ) : null}
                  </div>
                )}
              </div>

              <div className="topo-minimap-row">
                <MiniMap
                  nodeColor={nodeColorForMiniMap}
                  maskColor={theme === 'dark' ? 'rgba(11, 16, 23, 0.74)' : 'rgba(238, 243, 248, 0.76)'}
                  pannable
                  zoomable
                  className="topo-minimap"
                />
                <Controls className="topo-controls" showInteractive={false} position="bottom-left" />
              </div>
            </Panel>

            {selection && graph && (
              <Panel position="top-right" className="topo-inspector-panel">
                <TopologyInspector
                  selection={selection}
                  graph={graph}
                  visibleEdges={layoutResult.visibleEdges}
                  nodesMap={nodesMap}
                  chainFocus={chainFocus}
                  onToggleChainFocus={setChainFocus}
                  onSelectNode={focusGraphNode}
                  onClearSelection={() => setSelection(null)}
                  onRefreshTopology={() => void loadData(true)}
                  onRemoveNode={handleRequestRemoveNode}
                />
              </Panel>
            )}
          </ReactFlow>
        )}
      </div>

      {removingNodeId && (
        <ConfirmDialog
          title={`从面板移除节点 ${graph?.nodes.find((n) => n.refId === removingNodeId)?.label || nodesCache.find((n) => n.id === removingNodeId)?.name || removingNodeId}？`}
          description="仅从 FrpCluster 控制面删除该节点的纳管记录与凭据，并清理其运行状态、指标采样与未解决告警，不会修改远端服务器或卸载 frp 进程。"
          confirmText="确认移除"
          danger
          loading={removingBusy}
          onClose={() => {
            if (!removingBusy) setRemovingNodeId(null);
          }}
          onConfirm={handleConfirmRemoveNode}
        />
      )}

      {manualAdoptOpen && (
        <ManualAdoptModal
          onClose={() => setManualAdoptOpen(false)}
          onDone={() => {
            bumpNodesVersion();
            void loadData(true);
          }}
        />
      )}

      {autoAdoptOpen && (
        <AutoAdoptModal
          nodes={nodesCache}
          onClose={() => setAutoAdoptOpen(false)}
          onDone={() => {
            bumpNodesVersion();
            void loadData(true);
          }}
        />
      )}

      {channelModalOpen && (
        <ChannelCreateModal
          nodes={nodesCache}
          initialProxyNodeId={initialChannelProxyId}
          onClose={() => setChannelModalOpen(false)}
          onSaved={() => {
            void loadData(true);
          }}
        />
      )}
    </div>
  );
}

export function TopologyPage() {
  return (
    <ReactFlowProvider>
      <TopologyInner />
    </ReactFlowProvider>
  );
}
