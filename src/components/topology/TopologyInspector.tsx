import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  X,
  Crosshair,
  ExternalLink,
  RefreshCw,
  RotateCcw,
  Trash2,
  Plus,
  Cable,
  Server,
  Monitor,
  Globe,
  Boxes,
  Info,
  AlertTriangle,
  GitBranch,
} from 'lucide-react';
import type { AdminEndpointCandidate, NodeDetailDto, NodeDto, ProxyDto, TopologyEdge, TopologyGraph, TopologyNode } from '../../../shared/types';
import { buildSuspectedFrpcTunnelCandidate, cleanHostInput } from '../../../shared/frpcAdmin';
import { get, post } from '../../api/client';
import { Badge, StatusBadge, StatusDot, ProgressBar, CopyButton, EmptyState, Spinner, ConfirmDialog } from '../ui';
import { ProxyEditorModal, isSecretType } from '../nodes/ProxyEditorModal';
import { VisitorEditorModal } from '../nodes/VisitorEditorModal';
import { ManualAdoptModal, type ManualAdoptInitial } from './ManualAdoptModal';
import { useAuth, useToast, useUI } from '../../context/AppContext';
import { errMsg, formatBps, formatNumber, statusLabel } from '../../utils/format';

export type TopoSelection = { type: 'node' | 'edge'; id: string } | null;

function kindText(kind: TopologyNode['kind']): string {
  switch (kind) {
    case 'entry':
      return '公网访问入口';
    case 'frps':
      return 'frps 服务端';
    case 'frpc':
      return 'frpc 客户端';
    case 'service':
      return '内网映射服务';
    default:
      return kind;
  }
}

function KindIcon({ kind, size = 16 }: { kind: TopologyNode['kind']; size?: number }) {
  if (kind === 'entry') return <Globe size={size} />;
  if (kind === 'frps') return <Server size={size} />;
  if (kind === 'service') return <Boxes size={size} />;
  return <Monitor size={size} />;
}

export function TopologyInspector({
  selection,
  graph,
  visibleEdges,
  nodesMap,
  chainFocus,
  onToggleChainFocus,
  onSelectNode,
  onClearSelection,
  onRefreshTopology,
  onRemoveNode,
}: {
  selection: TopoSelection;
  graph: TopologyGraph | null;
  visibleEdges: TopologyEdge[];
  nodesMap: Map<string, NodeDto>;
  chainFocus: boolean;
  onToggleChainFocus: (v: boolean) => void;
  onSelectNode: (graphNodeId: string) => void;
  onClearSelection: () => void;
  onRefreshTopology: () => void;
  onRemoveNode?: (refId: string) => void;
}) {
  const toast = useToast();
  const { hasRole } = useAuth();
  const { openNodeDetail, bumpNodesVersion } = useUI();
  const canOperate = hasRole('operator');

  const [detail, setDetail] = useState<NodeDetailDto | null>(null);
  const [upstreamFrpsDetail, setUpstreamFrpsDetail] = useState<NodeDetailDto | null>(null);
  const [manualAdoptInitial, setManualAdoptInitial] = useState<ManualAdoptInitial | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailTick, setDetailTick] = useState(0);
  const [actionBusy, setActionBusy] = useState<string>('');
  const [proxyModalOpen, setProxyModalOpen] = useState(false);
  const [visitorModalOpen, setVisitorModalOpen] = useState(false);
  const [confirmClearOffline, setConfirmClearOffline] = useState(false);
  const [adoptChoice, setAdoptChoice] = useState<string | null>(null);

  const topoNode: TopologyNode | undefined = useMemo(() => {
    if (!selection || selection.type !== 'node' || !graph) return undefined;
    return graph.nodes.find((n) => n.id === selection.id);
  }, [selection, graph]);

  const topoEdge: TopologyEdge | undefined = useMemo(() => {
    if (!selection || selection.type !== 'edge') return undefined;
    return visibleEdges.find((e) => e.id === selection.id) || graph?.edges.find((e) => e.id === selection.id);
  }, [selection, visibleEdges, graph]);

  const managedNodeDto: NodeDto | undefined = topoNode?.refId ? nodesMap.get(topoNode.refId) : undefined;
  const storeEnabled = Boolean(
    detail?.capabilities.store || managedNodeDto?.capabilities.store || detail?.node.capabilities.store,
  );

  const loadDetail = useCallback(async () => {
    const refId = topoNode?.refId;
    if (!topoNode?.managed || !refId || topoNode.kind === 'entry' || topoNode.kind === 'service') {
      setDetail(null);
      return;
    }
    setDetailLoading(true);
    try {
      const res = await get<NodeDetailDto>(`/nodes/${encodeURIComponent(refId)}`);
      setDetail(res);
    } catch (err) {
      setDetail(null);
      toast.warning('实时详情获取失败', errMsg(err));
    } finally {
      setDetailLoading(false);
    }
  }, [topoNode?.id, topoNode?.refId, topoNode?.managed, topoNode?.kind, detailTick, toast]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail]);

  useEffect(() => {
    setAdoptChoice(null);
  }, [topoNode?.id]);

  const adminCandidates: AdminEndpointCandidate[] = useMemo(() => {
    const raw = topoNode?.metadata?.adminCandidates;
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (x): x is AdminEndpointCandidate =>
        Boolean(x) && typeof (x as AdminEndpointCandidate).endpoint === 'string' && Boolean((x as AdminEndpointCandidate).endpoint),
    );
  }, [topoNode?.metadata]);

  const handleProbe = async () => {
    if (!topoNode?.refId) return;
    setActionBusy('probe');
    try {
      const res = await post<{ ok: boolean; message: string }>(`/nodes/${encodeURIComponent(topoNode.refId)}/probe`);
      if (res.ok) toast.success('巡检成功', res.message);
      else toast.warning('巡检未通过', res.message);
      setDetailTick((t) => t + 1);
      onRefreshTopology();
      bumpNodesVersion();
    } catch (err) {
      toast.error('巡检失败', errMsg(err));
    } finally {
      setActionBusy('');
    }
  };

  const handleAction = async (action: 'reload' | 'clearOffline') => {
    if (!topoNode?.refId) return;
    setActionBusy(action);
    try {
      const res = await post<{ ok: boolean; message: string }>(`/nodes/${encodeURIComponent(topoNode.refId)}/actions`, { action });
      if (res.ok) toast.success('操作成功', res.message);
      else toast.warning('操作未完成', res.message);
      setConfirmClearOffline(false);
      setDetailTick((t) => t + 1);
      onRefreshTopology();
      bumpNodesVersion();
    } catch (err) {
      toast.error('操作失败', errMsg(err));
    } finally {
      setActionBusy('');
    }
  };

  const upstreamFrps = useMemo(() => {
    if (!topoNode || !graph) return undefined;
    const incoming = graph.edges.filter((e) => e.target === topoNode.id);
    for (const e of incoming) {
      const src = graph.nodes.find((n) => n.id === e.source) || graph.nodes.find((n) => n.refId === e.source);
      if (src && src.kind === 'frps') return src;
    }
    return undefined;
  }, [topoNode, graph]);

  const upstreamFrpsRefId =
    topoNode?.kind === 'frpc' && !topoNode.managed ? upstreamFrps?.refId || '' : '';

  useEffect(() => {
    if (!upstreamFrpsRefId) {
      setUpstreamFrpsDetail(null);
      return;
    }
    let cancelled = false;
    get<NodeDetailDto>(`/nodes/${encodeURIComponent(upstreamFrpsRefId)}`)
      .then((res) => {
        if (!cancelled) setUpstreamFrpsDetail(res);
      })
      .catch(() => {
        if (!cancelled) setUpstreamFrpsDetail(null);
      });
    return () => {
      cancelled = true;
    };
  }, [upstreamFrpsRefId]);

  if (!selection || !graph) return null;

  // Edge inspector
  if (selection.type === 'edge') {
    const findEndpoint = (id: string) => graph.nodes.find((n) => n.id === id) || graph.nodes.find((n) => n.refId === id);
    const srcNode = topoEdge ? findEndpoint(topoEdge.source) : undefined;
    const tgtNode = topoEdge ? findEndpoint(topoEdge.target) : undefined;
    return (
      <div className="topology-inspector topology-floating-ui">
        <div className="insp-head">
          <div className="insp-kind-row"><GitBranch size={14} className="text-teal" /> <span>链路连接详情</span></div>
          <button type="button" className="btn-icon btn-ghost btn-xs" onClick={onClearSelection}><X size={15} /></button>
        </div>
        {topoEdge ? (
          <div className="insp-body">
            <div className="insp-edge-flow">
              <button type="button" className="insp-endpoint-box" onClick={() => srcNode && onSelectNode(srcNode.id)}>
                <div className="text-xs text-muted mb-4">源节点 source</div>
                <div className="font-semibold">{srcNode?.label || topoEdge.source}</div>
              </button>
              <div className="insp-edge-arrow">→</div>
              <button type="button" className="insp-endpoint-box" onClick={() => tgtNode && onSelectNode(tgtNode.id)}>
                <div className="text-xs text-muted mb-4">目标节点 target</div>
                <div className="font-semibold">{tgtNode?.label || topoEdge.target}</div>
              </button>
            </div>
            <div className="kv-table mt-12">
              <div className="kv-row"><span className="kv-key">链路状态</span><span><StatusBadge status={topoEdge.status} label={statusLabel(topoEdge.status)} /></span></div>
              <div className="kv-row"><span className="kv-key">链路说明</span><span className="kv-val mono">{topoEdge.label || '-'}</span></div>
              {topoEdge.proxyType && <div className="kv-row"><span className="kv-key">代理类型</span><span className="kv-val mono">{topoEdge.proxyType}</span></div>}
              {topoEdge.rate !== undefined && <div className="kv-row"><span className="kv-key">链路速率</span><span className="kv-val mono text-teal">{formatBps(topoEdge.rate)}</span></div>}
            </div>
            <div className="mt-14 flex flex-col gap-8">
              {srcNode && <button type="button" className="btn btn-outline btn-sm" onClick={() => onSelectNode(srcNode.id)}>查看源节点：{srcNode.label}</button>}
              {tgtNode && <button type="button" className="btn btn-outline btn-sm" onClick={() => onSelectNode(tgtNode.id)}>查看目标节点：{tgtNode.label}</button>}
            </div>
          </div>
        ) : (
          <EmptyState compact title="该链路已被隐藏或不在当前筛选中" />
        )}
      </div>
    );
  }

  if (!topoNode) return null;

  const lane = graph.lanes.find((l) => l.id === topoNode.laneId);
  const rateIn = detail?.node.summary.rateIn ?? topoNode.metrics.rateIn ?? 0;
  const rateOut = detail?.node.summary.rateOut ?? topoNode.metrics.rateOut ?? 0;
  const curConns = detail?.node.summary.curConns ?? topoNode.metrics.curConns ?? 0;
  const proxyOnline = detail?.node.summary.proxyOnline ?? topoNode.metrics.proxyOnline ?? 0;
  const proxyTotal = detail?.node.summary.proxyTotal ?? topoNode.metrics.proxyTotal ?? 0;
  const clientCount = detail?.node.summary.clientCount ?? topoNode.metrics.clientCount ?? 0;

  const proxyPreview = topoNode.kind === 'service'
    ? (topoNode.proxies || [])
    : (detail?.proxies ? detail.proxies : (topoNode.proxies || []));
  const visitorPreview = detail?.visitors || topoNode.visitors || [];

  const metaClientId = String(topoNode.metadata?.clientID ?? topoNode.metadata?.clientId ?? '');
  const suggestedEndpointRaw = topoNode.metadata?.suggestedEndpoint ? String(topoNode.metadata.suggestedEndpoint) : '';
  const lanEndpointRaw = topoNode.metadata?.lanEndpoint ? String(topoNode.metadata.lanEndpoint) : '';
  // 优先尝试 frpc 局域网地址，其次经 frps 隧道直连的管理地址，最后才手动填写
  const defaultAdoptEndpoint = lanEndpointRaw || adminCandidates[0]?.endpoint || suggestedEndpointRaw || '';
  const adoptEndpoint = adoptChoice === null ? defaultAdoptEndpoint : adoptChoice;
  const activeCandidate = adminCandidates.find((c) => c.endpoint === adoptEndpoint);
  const viaLanAdopt = Boolean(adoptEndpoint && lanEndpointRaw && adoptEndpoint === lanEndpointRaw);
  const viaFrpsAdopt = Boolean(adoptEndpoint && !viaLanAdopt && (activeCandidate || topoNode.metadata?.viaFrps));
  const adoptNote = topoNode.metadata?.adoptNote ? String(topoNode.metadata.adoptNote) : '';
  const tunnelFrpsNode = topoNode.kind === 'frps' ? topoNode : topoNode.kind === 'frpc' ? upstreamFrps : undefined;
  const tunnelFrpsDto = tunnelFrpsNode?.refId ? nodesMap.get(tunnelFrpsNode.refId) : undefined;
  const tunnelFrpsDetail = topoNode.kind === 'frps' ? detail : upstreamFrpsDetail;
  const frpsEndpoint =
    tunnelFrpsDetail?.node.endpoint ||
    tunnelFrpsDto?.endpoint ||
    String(tunnelFrpsNode?.metadata?.endpoint || '');
  const frpsServerAddr =
    tunnelFrpsDetail?.node.serverAddr ||
    tunnelFrpsDto?.serverAddr ||
    '';
  const frpsServerPort =
    Number(
      tunnelFrpsDetail?.serverInfo?.bindPort ??
        tunnelFrpsDetail?.serverInfo?.bind_port ??
        tunnelFrpsDto?.serverPort ??
        tunnelFrpsNode?.metadata?.bindPort ??
        7000,
    ) || 7000;

  const tunnelAdoptCandidateFor = (p: ProxyDto): AdminEndpointCandidate | null => {
    const allowed = topoNode.kind === 'frps' || (topoNode.kind === 'frpc' && !topoNode.managed);
    if (!allowed || !tunnelFrpsNode) return null;
    return buildSuspectedFrpcTunnelCandidate({
      proxy: p,
      frpsEndpoint,
      frpsServerAddr,
      serverInfo: tunnelFrpsDetail?.serverInfo,
    });
  };

  const openTunnelAdoptModal = (p: ProxyDto, cand: AdminEndpointCandidate) => {
    const cid = p.clientId || metaClientId || '';
    const name =
      topoNode.kind === 'frpc'
        ? metaClientId || topoNode.label
        : cid || p.name || `frpc-${topoNode.label}`;
    setManualAdoptInitial({
      kind: 'frpc',
      name,
      clientId: cid,
      clusterId: topoNode.clusterId,
      endpoint: cand.endpoint,
      ...(cand.tlsSkipVerify !== undefined ? { tlsSkipVerify: cand.tlsSkipVerify } : {}),
      serverAddr: frpsServerAddr || cleanHostInput(frpsEndpoint),
      serverPort: frpsServerPort,
      upstreamNodeId: tunnelFrpsNode?.refId || null,
      tags: ['拓扑发现', '隧道纳管'],
    });
  };

  const openAdoptModal = () => {
    let upstreamHost = '';
    let upstreamPort = upstreamFrps?.ports?.[0] || 7000;
    if (upstreamFrps?.refId && nodesMap.get(upstreamFrps.refId)) {
      const nd = nodesMap.get(upstreamFrps.refId)!;
      upstreamHost = nd.serverAddr || '';
      upstreamPort = nd.serverPort || upstreamPort;
      if (!upstreamHost) {
        try { upstreamHost = new URL(nd.endpoint).hostname; } catch { upstreamHost = ''; }
      }
    }
    if (!upstreamHost && upstreamFrps) {
      const m = upstreamFrps.sublabel.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/);
      upstreamHost = m ? m[1] : '';
    }
    const initialTags = ['拓扑发现'];
    if (viaLanAdopt) initialTags.push('局域网直连');
    else if (viaFrpsAdopt) initialTags.push('frps直连');
    setManualAdoptInitial({
      kind: 'frpc',
      name: metaClientId || topoNode.label,
      clientId: metaClientId,
      clusterId: topoNode.clusterId,
      endpoint: adoptEndpoint,
      ...(activeCandidate?.tlsSkipVerify !== undefined ? { tlsSkipVerify: activeCandidate.tlsSkipVerify } : {}),
      serverAddr: upstreamHost,
      serverPort: upstreamPort || 7000,
      upstreamNodeId: upstreamFrps?.refId || null,
      tags: initialTags,
    });
  };

  return (
    <>
      <div className="topology-inspector topology-floating-ui">
        <div className="insp-head">
          <div className="insp-kind-row">
            <KindIcon kind={topoNode.kind} size={14} />
            <span>{kindText(topoNode.kind)}</span>
            {topoNode.kind !== 'entry' && lane && <span className="insp-lane-tag" style={{ color: lane.color }}>{lane.title}</span>}
          </div>
          <div className="flex items-center gap-4">
            {topoNode.managed && topoNode.refId && canOperate && (
              <button
                type="button"
                className="btn-icon btn-ghost btn-xs"
                onClick={() => void handleProbe()}
                disabled={actionBusy === 'probe'}
                title="刷新该节点数据"
                aria-label="刷新该节点数据"
              >
                {actionBusy === 'probe' ? <Spinner size={12} /> : <RefreshCw size={13} />}
              </button>
            )}
            <button type="button" className="btn-icon btn-ghost btn-xs" onClick={onClearSelection} title="关闭并取消聚焦">
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="insp-body">
          <div className="insp-title-row">
            <div className="insp-node-title" title={topoNode.label}>{topoNode.label}</div>
            {topoNode.kind !== 'service' && topoNode.kind !== 'entry' && (
              <StatusBadge status={detail?.node.status || topoNode.status} />
            )}
          </div>
          {topoNode.sublabel && (
            <div className="insp-sublabel mono">
              <span>{topoNode.sublabel}</span>
              <CopyButton text={topoNode.sublabel} />
            </div>
          )}

          <div className="flex flex-wrap gap-6 mt-8">
            {topoNode.managed ? <Badge variant="teal">已纳管</Badge> : <Badge variant="amber">仅发现未直管</Badge>}
            {managedNodeDto?.isDemo && <Badge variant="outline">演示沙箱</Badge>}
            {topoNode.badges.slice(0, 5).map((b, i) => <Badge key={`${b}-${i}`} variant="outline">{b}</Badge>)}
          </div>

          {topoNode.kind !== 'entry' && (
            <div className="insp-metrics-grid mt-12">
              <div className="insp-metric-box">
                <span className="insp-metric-label">实时入向</span>
                <span className="insp-metric-val mono text-teal">{formatBps(rateIn)}</span>
              </div>
              <div className="insp-metric-box">
                <span className="insp-metric-label">实时出向</span>
                <span className="insp-metric-val mono text-info">{formatBps(rateOut)}</span>
              </div>
              <div className="insp-metric-box">
                <span className="insp-metric-label">当前连接</span>
                <span className="insp-metric-val mono">{formatNumber(curConns)}</span>
              </div>
              <div className="insp-metric-box">
                <span className="insp-metric-label">{topoNode.kind === 'frps' ? '接入客户端' : '在线隧道'}</span>
                <span className="insp-metric-val mono">
                  {topoNode.kind === 'frps' ? formatNumber(clientCount) : `${proxyOnline}/${proxyTotal}`}
                </span>
              </div>
            </div>
          )}

          {topoNode.ports.length > 0 && (
            <div className="mt-12">
              <div className="insp-section-label">端口清单（点击复制）</div>
              <div className="flex flex-wrap gap-6 mt-6">
                {topoNode.ports.slice(0, 18).map((p) => (
                  <button
                    key={p}
                    type="button"
                    className="insp-port-chip mono"
                    onClick={() => {
                      void navigator.clipboard?.writeText(String(p)).catch(() => {});
                      toast.info('已复制端口', String(p));
                    }}
                    title={`复制端口 ${p}`}
                  >
                    :{p}
                  </button>
                ))}
                {topoNode.ports.length > 18 && <span className="text-xs text-muted">+{topoNode.ports.length - 18}</span>}
              </div>
            </div>
          )}

          {!topoNode.managed && topoNode.kind === 'frpc' && (
            <div
              className="insp-adopt-card mt-14"
              style={viaFrpsAdopt ? { background: 'var(--teal-soft)', borderColor: 'var(--teal-border)' } : undefined}
            >
              <div className="flex items-start gap-8">
                <Info size={15} className={viaLanAdopt || viaFrpsAdopt ? 'text-teal mt-2' : 'text-amber mt-2'} />
                <p className="text-xs text-secondary" style={{ lineHeight: 1.6, margin: 0 }}>
                  {adoptEndpoint
                    ? viaLanAdopt
                      ? '检测到 frpc 局域网地址（clientIP），自动纳管时将优先探测该地址，网络可达即纳入管理。'
                      : viaFrpsAdopt
                        ? '已识别到经 frps 直连的管理隧道，无需使用客户端的动态公网 IP。'
                        : '未使用 frps 管理隧道；请确认下方地址可从面板直连。'
                    : adoptNote || '未发现指向 webServer(7400) 的 frps 管理隧道，默认不采用客户端动态公网 IP。'}
                </p>
              </div>
              {(lanEndpointRaw || adminCandidates.length > 0) && (
                <div className="mt-10">
                  <div className="insp-section-label mb-4">选择管理地址（优先尝试 frpc 局域网地址）</div>
                  <select
                    className="select select-sm font-mono w-full"
                    value={activeCandidate || viaLanAdopt ? adoptEndpoint : '__manual'}
                    onChange={(e) => setAdoptChoice(e.target.value === '__manual' ? '' : e.target.value)}
                  >
                    {lanEndpointRaw && (
                      <option value={lanEndpointRaw}>局域网直连 · {lanEndpointRaw}</option>
                    )}
                    {adminCandidates.map((cand) => (
                      <option key={cand.endpoint} value={cand.endpoint}>
                        {cand.endpoint}{cand.proxyOnline ? '' : '（隧道离线）'}
                      </option>
                    ))}
                    <option value="__manual">手动填写其它地址…</option>
                  </select>
                  {activeCandidate && (
                    <div className="text-xs text-muted mono mt-4" style={{ wordBreak: 'break-all' }}>
                      {activeCandidate.proxyName} · {activeCandidate.endpoint}
                    </div>
                  )}
                  {viaLanAdopt && (
                    <div className="text-xs text-muted mono mt-4" style={{ wordBreak: 'break-all' }}>
                      frpc 局域网地址 · {lanEndpointRaw}
                    </div>
                  )}
                </div>
              )}
              {canOperate && (
                <button type="button" className="btn btn-primary btn-sm w-full mt-10" onClick={openAdoptModal}>
                  <Cable size={14} /> {adoptEndpoint ? '纳管此客户端' : '手动填写地址纳管'}
                </button>
              )}
            </div>
          )}

          <div className="insp-actions-grid mt-14">
            <button
              type="button"
              className={`btn btn-sm ${chainFocus ? 'btn-outline active-teal' : 'btn-outline'}`}
              onClick={() => onToggleChainFocus(!chainFocus)}
            >
              <Crosshair size={13} /> {chainFocus ? '链路聚焦：开' : '链路聚焦：关'}
            </button>

            {topoNode.managed && topoNode.refId && (
              <>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => openNodeDetail(topoNode.refId!, { node: managedNodeDto, onChanged: onRefreshTopology })}>
                  <ExternalLink size={13} /> 打开完整节点详情
                </button>
                {canOperate && (
                  <button type="button" className="btn btn-outline btn-sm" disabled={actionBusy === 'probe'} onClick={() => void handleProbe()}>
                    {actionBusy === 'probe' ? <Spinner size={12} /> : <RefreshCw size={13} />} 立即巡检
                  </button>
                )}
                {topoNode.kind === 'frpc' && canOperate && (
                  <button type="button" className="btn btn-outline btn-sm" disabled={actionBusy === 'reload'} onClick={() => void handleAction('reload')}>
                    <RotateCcw size={13} /> 热加载配置
                  </button>
                )}
                {topoNode.kind === 'frps' && canOperate && (
                  <button type="button" className="btn btn-outline btn-sm" disabled={!canOperate} onClick={() => setConfirmClearOffline(true)}>
                    <Trash2 size={13} /> 清理离线代理
                  </button>
                )}
                {topoNode.kind === 'frpc' && storeEnabled && canOperate && (
                  <button type="button" className="btn btn-outline btn-sm" onClick={() => setProxyModalOpen(true)}>
                    <Plus size={13} /> 快速新增映射
                  </button>
                )}
                {canOperate && onRemoveNode && (
                  <button
                    type="button"
                    className="btn btn-danger-outline btn-sm"
                    onClick={() => onRemoveNode(topoNode.refId!)}
                  >
                    <Trash2 size={13} /> 移除节点
                  </button>
                )}
              </>
            )}
          </div>

          {topoNode.kind !== 'entry' && (
            <div className="mt-16">
              <div className="insp-section-label flex items-center justify-between">
                <span>代理隧道预览 {proxyPreview.length > 0 ? `(${proxyPreview.length})` : ''}</span>
                {detailLoading && <Spinner size={12} className="text-teal" />}
              </div>
              {proxyPreview.length === 0 ? (
                <div className="insp-empty-proxies text-xs text-muted mt-8">
                  {detailLoading ? '正在拉取代理明细…' : '暂无隧道映射数据'}
                </div>
              ) : (
                <div className="insp-proxy-list mt-8">
                  {proxyPreview.map((p) => {
                    const tunnelCand = tunnelAdoptCandidateFor(p);
                    return (
                      <div key={`${p.type}-${p.name}`} className="insp-proxy-item">
                        <div className="insp-proxy-top">
                          <span className="insp-proxy-name" title={p.name}>{p.name}</span>
                          <Badge variant="blue" mono>{p.type}</Badge>
                          <StatusDot status={p.status} size={7} />
                          {tunnelCand && canOperate && (
                            <button
                              type="button"
                              className="btn btn-outline btn-xs insp-proxy-adopt"
                              title={`快捷纳管 frpc：${tunnelCand.label}`}
                              onClick={() => openTunnelAdoptModal(p, tunnelCand)}
                            >
                              <Cable size={11} /> 纳管 frpc
                            </button>
                          )}
                        </div>
                        <div className="insp-proxy-addr mono" title={`${p.localAddr} -> ${p.remoteAddr}`}>
                          {p.localAddr || '-'} → {p.customDomains?.length ? p.customDomains[0] : p.remoteAddr || (isSecretType(p.type) ? '加密共享（需 Visitor）' : '-')}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {topoNode.kind === 'frpc' && topoNode.managed && topoNode.refId && (
            <div className="mt-16">
              <div className="insp-section-label flex items-center justify-between">
                <span>Visitor 访问端（{visitorPreview.length}）</span>
                {canOperate && (
                  <button type="button" className="btn btn-ghost btn-xs text-teal" onClick={() => setVisitorModalOpen(true)}>
                    <Plus size={12} /> 新增 Visitor
                  </button>
                )}
              </div>
              {visitorPreview.length === 0 ? (
                <div className="insp-empty-proxies text-xs text-muted mt-8">暂无 Visitor 配置（可通过 Visitor 访问远端 stcp/sudp/xtcp 代理）</div>
              ) : (
                <div className="insp-proxy-list mt-8">
                  {visitorPreview.map((v) => (
                    <div key={`${v.type}-${v.name}`} className="insp-proxy-item">
                      <div className="insp-proxy-top">
                        <span className="insp-proxy-name mono" title={v.name}>{v.name}</span>
                        <Badge variant="violet" mono>{v.type}</Badge>
                        <StatusDot status={v.status} size={7} />
                      </div>
                      <div className="insp-proxy-addr mono" title={`${v.bindAddr}:${v.bindPort} -> ${v.serverName}`}>
                        {v.bindAddr}:{v.bindPort} → {v.serverUser ? `${v.serverUser}.` : ''}{v.serverName}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {manualAdoptInitial && (
        <ManualAdoptModal
          initial={manualAdoptInitial}
          onClose={() => setManualAdoptInitial(null)}
          onDone={() => {
            toast.success('客户端纳管完成，正在刷新拓扑');
            onRefreshTopology();
          }}
        />
      )}

      {proxyModalOpen && topoNode.refId && (
        <ProxyEditorModal
          node={{ id: topoNode.refId, name: topoNode.label, capabilities: detail?.capabilities || managedNodeDto?.capabilities }}
          onClose={() => setProxyModalOpen(false)}
          onSaved={() => {
            setDetailTick((t) => t + 1);
            onRefreshTopology();
            bumpNodesVersion();
          }}
        />
      )}

      {visitorModalOpen && topoNode.refId && (
        <VisitorEditorModal
          node={{ id: topoNode.refId, name: topoNode.label, capabilities: detail?.capabilities || managedNodeDto?.capabilities }}
          onClose={() => setVisitorModalOpen(false)}
          onSaved={() => {
            setDetailTick((t) => t + 1);
            onRefreshTopology();
            bumpNodesVersion();
          }}
        />
      )}

      {confirmClearOffline && topoNode.refId && (
        <ConfirmDialog
          title={`清理 ${topoNode.label} 的离线代理统计？`}
          description="调用 frps DELETE /api/proxies?status=offline 清理离线状态的代理统计，不会中断在线隧道。"
          confirmText="确认清理"
          onClose={() => setConfirmClearOffline(false)}
          loading={actionBusy === 'clearOffline'}
          onConfirm={() => handleAction('clearOffline')}
        />
      )}
    </>
  );
}
