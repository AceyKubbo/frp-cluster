import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  RefreshCw,
  Pencil,
  Zap,
  Activity,
  Boxes,
  Network,
  FileCode2,
  LineChart,
  Plus,
  Trash2,
  RotateCcw,
  Power,
  Square,
  Download,
  ShieldCheck,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Copy,
  Link2,
  History,
  KeyRound,
  Eye,
  EyeOff,
  Cable,
} from 'lucide-react';
import {
  AreaChart,
  Area,
  LineChart as RLineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from 'recharts';
import type {
  AdminEndpointCandidate,
  ConfigBackupDto,
  MetricPoint,
  NodeCapabilities,
  NodeDetailDto,
  NodeDto,
  ProxyDto,
  VisitorDto,
} from '../../../shared/types';
import { buildSuspectedFrpcTunnelCandidate, cleanHostInput } from '../../../shared/frpcAdmin';
import { get, post, put, del } from '../../api/client';
import {
  Drawer,
  Tabs,
  Badge,
  StatusBadge,
  StatusDot,
  CopyText,
  ProgressBar,
  EmptyState,
  Spinner,
  SkeletonRows,
  ConfirmDialog,
  CodeTextarea,
  normalizeStatus,
  CopyButton,
} from '../ui';
import { ProxyEditorModal, isSecretType } from './ProxyEditorModal';
import { VisitorEditorModal } from './VisitorEditorModal';
import { DiscoverClientsModal } from './DiscoverClientsModal';
import { ManualAdoptModal, type ManualAdoptInitial } from '../topology/ManualAdoptModal';
import { useAuth, useToast, useUI } from '../../context/AppContext';
import {
  errMsg,
  formatBytes,
  formatBps,
  formatNumber,
  formatTime,
  formatChartTime,
  timeAgo,
  formatTimestampSec,
  downloadBlob,
} from '../../utils/format';

type DetailTab = 'overview' | 'proxies' | 'visitors' | 'clients' | 'config' | 'metrics';

interface NodeConfigResp {
  content: string;
  source: 'api' | 'ssh' | 'demo' | string;
  editable: boolean;
  reason?: string;
}

function proxyStatusLabel(s: string): string {
  const v = s.toLowerCase();
  if (v === 'running' || v === 'online') return '运行中';
  if (v === 'start error' || v === 'failed' || v === 'error') return '启动失败';
  if (v === 'wait start') return '等待启动';
  if (v === 'closed') return '已关闭';
  if (v === 'offline') return '离线';
  if (v === 'disabled') return '已禁用';
  if (v === 'configured') return '配置生效';
  return s || '未知';
}

function renderVal(v: unknown): string {
  if (v === null || v === undefined || v === '') return '-';
  if (typeof v === 'boolean') return v ? '是' : '否';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

const SERVER_INFO_KEYS: Array<{ keys: string[]; label: string }> = [
  { keys: ['bindPort', 'bind_port'], label: '绑定端口 (bindPort)' },
  { keys: ['vhostHTTPPort', 'vhost_http_port'], label: 'HTTP 端口 (vhostHTTPPort)' },
  { keys: ['vhostHTTPSPort', 'vhost_https_port'], label: 'HTTPS 端口 (vhostHTTPSPort)' },
  { keys: ['tcpmuxHTTPConnectPort', 'tcpmux_http_connect_port'], label: 'HTTPConnect 端口' },
  { keys: ['subdomainHost', 'subdomain_host'], label: '子域名后缀' },
  { keys: ['maxPoolCount', 'max_pool_count'], label: '连接池上限' },
  { keys: ['maxPortsPerClient', 'max_ports_per_client'], label: '单客户端端口上限' },
  { keys: ['heartBeatTimeout', 'heartbeat_timeout'], label: '心跳超时（秒）' },
  { keys: ['tlsForce', 'tls_force'], label: '强制 TLS' },
  { keys: ['allowPortsStr', 'allow_ports'], label: '允许端口范围' },
  { keys: ['version'], label: '版本' },
];

const CAPABILITY_ITEMS: Array<{ key: keyof NodeCapabilities; label: string; onText: string; offText: string }> = [
  { key: 'api', label: '原生 API 状态采集', onText: '直连 webServer API 获取实时状态', offText: '未检测到可用的原生管理 API' },
  { key: 'store', label: 'Store 动态代理', onText: '支持在线增删改代理无需重启', offText: 'frpc 需开启 [store].path 并重启进程' },
  { key: 'ssh', label: 'SSH 主机托管', onText: '已通过 SSH 托管远端主机', offText: '未开启 SSH 托管，改配置/重启受限' },
  { key: 'configRead', label: '配置文件读取', onText: '可读取远端 TOML 配置内容', offText: '当前无法读取配置文件' },
  { key: 'configWrite', label: '配置文件写入', onText: '支持写入 TOML 并自动备份', offText: '当前节点配置只读' },
  { key: 'restart', label: '服务重启', onText: '支持通过 systemctl 重启服务', offText: '不支持远程重启服务' },
  { key: 'clearOffline', label: '离线代理清理', onText: '支持清理 frps 离线代理统计', offText: '不支持该操作（通常为 frpc 节点）' },
  { key: 'storeVisitor', label: 'Store Visitor 动态接口', onText: '支持 /api/store/visitors 在线增删改 Visitor', offText: '未开启 Store 或 frpc 版本不支持 Visitor Store API（可用 TOML 配置）' },
];

function SecretCell({ value }: { value?: string }) {
  const [show, setShow] = useState(false);
  if (!value) return <span className="text-xs text-muted">-</span>;
  return (
    <span className="flex items-center gap-4 mono text-xs">
      <span title={show ? value : '密钥已隐藏（点击眼睛图标显示）'}>{show ? value : '••••••••'}</span>
      <button type="button" className="btn-icon btn-ghost btn-xs" title={show ? '隐藏密钥' : '显示密钥'} onClick={() => setShow((v) => !v)}>
        {show ? <EyeOff size={12} /> : <Eye size={12} />}
      </button>
      <CopyButton text={value} size={12} />
    </span>
  );
}

export function NodeDetailDrawer({
  nodeId,
  initialNode,
  onClose,
  onChanged,
}: {
  nodeId: string;
  initialNode?: NodeDto | null;
  onClose: () => void;
  onChanged?: () => void;
}) {
  const toast = useToast();
  const { hasRole } = useAuth();
  const { openNodeForm, bumpNodesVersion, openNodeDetail } = useUI();
  const canOperate = hasRole('operator');

  const [node, setNode] = useState<NodeDto | null>(initialNode || null);
  const [detail, setDetail] = useState<NodeDetailDto | null>(null);
  const [detailLoading, setDetailLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [probing, setProbing] = useState(false);
  const [tab, setTab] = useState<DetailTab>('overview');

  // proxies tab
  const [proxyQ, setProxyQ] = useState('');
  const [proxyType, setProxyType] = useState('all');
  const [proxyStatus, setProxyStatus] = useState('all');
  const [proxyEditor, setProxyEditor] = useState<{ proxy?: ProxyDto | null } | null>(null);
  const [deleteProxyTarget, setDeleteProxyTarget] = useState<ProxyDto | null>(null);
  const [visitorQ, setVisitorQ] = useState('');
  const [visitorType, setVisitorType] = useState('all');
  const [visitorEditor, setVisitorEditor] = useState<{ visitor?: VisitorDto | null; initial?: Record<string, any> | null } | null>(null);
  const [deleteVisitorTarget, setDeleteVisitorTarget] = useState<VisitorDto | null>(null);
  const [busyAction, setBusyAction] = useState<string>('');

  // discover & confirm dialogs
  const [discoverOpen, setDiscoverOpen] = useState(false);
  const [tunnelAdoptInitial, setTunnelAdoptInitial] = useState<ManualAdoptInitial | null>(null);
  const [confirmCfg, setConfirmCfg] = useState<{ mode: 'save' | 'reload' | 'restart' } | null>(null);
  const [confirmAction, setConfirmAction] = useState<'restart' | 'stop' | 'clearOffline' | 'reload' | 'deleteNode' | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<ConfigBackupDto | null>(null);

  // config tab
  const [configInfo, setConfigInfo] = useState<NodeConfigResp | null>(null);
  const [configText, setConfigText] = useState('');
  const [configLoading, setConfigLoading] = useState(false);
  const [configError, setConfigError] = useState('');
  const [backups, setBackups] = useState<ConfigBackupDto[] | null>(null);
  const [backupsLoading, setBackupsLoading] = useState(false);

  // metrics tab
  const [metricHours, setMetricHours] = useState<number>(6);
  const [metrics, setMetrics] = useState<MetricPoint[]>([]);
  const [metricsLoading, setMetricsLoading] = useState(false);

  const loadDetail = useCallback(
    async (silent = false) => {
      if (!silent) setDetailLoading(true);
      try {
        const res = await get<NodeDetailDto>(`/nodes/${encodeURIComponent(nodeId)}`);
        setDetail(res);
        setNode(res.node);
        setLoadError('');
      } catch (err) {
        const msg = errMsg(err, '获取节点详情失败');
        setLoadError(msg);
        if (!silent) toast.error('加载节点详情失败', msg);
      } finally {
        setDetailLoading(false);
      }
    },
    [nodeId, toast],
  );

  const loadConfig = useCallback(async () => {
    setConfigLoading(true);
    setConfigError('');
    try {
      const res = await get<NodeConfigResp>(`/nodes/${encodeURIComponent(nodeId)}/config`);
      setConfigInfo(res);
      setConfigText(res.content || '');
    } catch (err) {
      setConfigError(errMsg(err, '读取配置失败'));
    } finally {
      setConfigLoading(false);
    }
  }, [nodeId]);

  const loadBackups = useCallback(async () => {
    setBackupsLoading(true);
    try {
      const list = await get<ConfigBackupDto[]>(`/nodes/${encodeURIComponent(nodeId)}/config/backups`);
      setBackups(list);
    } catch {
      setBackups([]);
    } finally {
      setBackupsLoading(false);
    }
  }, [nodeId]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail]);

  useEffect(() => {
    const onChangedEvt = () => {
      void loadDetail(true);
    };
    window.addEventListener('frp:nodes-changed', onChangedEvt);
    return () => window.removeEventListener('frp:nodes-changed', onChangedEvt);
  }, [loadDetail]);

  useEffect(() => {
    if (tab === 'config' && configInfo === null && !configLoading) {
      void loadConfig();
      void loadBackups();
    }
  }, [tab, configInfo, configLoading, loadConfig, loadBackups]);

  useEffect(() => {
    if (tab !== 'metrics') return;
    let cancelled = false;
    setMetricsLoading(true);
    get<MetricPoint[]>(`/nodes/${encodeURIComponent(nodeId)}/metrics`, { hours: metricHours })
      .then((list) => {
        if (!cancelled) setMetrics(list || []);
      })
      .catch((err) => {
        if (!cancelled) toast.error('加载指标失败', errMsg(err));
      })
      .finally(() => {
        if (!cancelled) setMetricsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, metricHours, nodeId, toast]);

  const notifyChanged = useCallback(() => {
    bumpNodesVersion();
    onChanged?.();
    void loadDetail(true);
  }, [bumpNodesVersion, onChanged, loadDetail]);

  const handleProbe = async () => {
    setProbing(true);
    try {
      const res = await post<{ node: NodeDto; ok: boolean; message: string }>(`/nodes/${encodeURIComponent(nodeId)}/probe`);
      setNode(res.node);
      if (res.ok) toast.success('节点巡检成功', `${res.node.name} · 延迟 ${res.node.latencyMs ?? '-'} ms`);
      else toast.warning('节点巡检未通过', res.message || '目标不可达');
      await loadDetail(true);
      onChanged?.();
      bumpNodesVersion();
    } catch (err) {
      toast.error('巡检请求失败', errMsg(err));
    } finally {
      setProbing(false);
    }
  };

  const runNodeAction = async (action: 'reload' | 'stop' | 'restart' | 'clearOffline') => {
    setBusyAction(action);
    try {
      const res = await post<{ ok: boolean; message: string }>(`/nodes/${encodeURIComponent(nodeId)}/actions`, { action });
      if (res.ok) toast.success('操作已执行', res.message || action);
      else toast.warning('操作返回异常', res.message || '请查看详情');
      setConfirmAction(null);
      notifyChanged();
    } catch (err) {
      toast.error('执行动作失败', errMsg(err));
    } finally {
      setBusyAction('');
    }
  };

  const saveConfig = async (mode: 'save' | 'reload' | 'restart') => {
    setBusyAction('saveConfig');
    try {
      const res = await put<{ ok: boolean; message: string; backupId: string }>(`/nodes/${encodeURIComponent(nodeId)}/config`, {
        content: configText,
        reload: mode === 'reload',
        restart: mode === 'restart',
        note: 'Web 面板手动保存',
      });
      toast.success('配置已写入', res.message);
      setConfirmCfg(null);
      await loadConfig();
      void loadBackups();
      notifyChanged();
    } catch (err) {
      toast.error('写入配置失败', errMsg(err));
    } finally {
      setBusyAction('');
    }
  };

  const restoreBackup = async (b: ConfigBackupDto) => {
    if (!node) return;
    setBusyAction('restore');
    try {
      const res = await post<{ ok: boolean; message: string }>(`/nodes/${encodeURIComponent(nodeId)}/config/restore`, {
        backupId: b.id,
        reload: node.kind === 'frpc',
        restart: node.kind === 'frps' && node.sshEnabled,
      });
      toast.success('配置回滚成功', res.message);
      setRestoreTarget(null);
      await loadConfig();
      void loadBackups();
      notifyChanged();
    } catch (err) {
      toast.error('回滚失败', errMsg(err));
    } finally {
      setBusyAction('');
    }
  };

  const removeNode = async () => {
    setBusyAction('deleteNode');
    try {
      await del(`/nodes/${encodeURIComponent(nodeId)}`);
      toast.success('节点已移除', node?.name);
      setConfirmAction(null);
      bumpNodesVersion();
      onChanged?.();
      onClose();
    } catch (err) {
      toast.error('移除节点失败', errMsg(err));
    } finally {
      setBusyAction('');
    }
  };

  const filteredProxies = useMemo(() => {
    const list = detail?.proxies || [];
    return list.filter((p) => {
      if (proxyType !== 'all' && p.type.toLowerCase() !== proxyType) return false;
      if (proxyStatus !== 'all' && normalizeStatus(p.status) !== proxyStatus) return false;
      if (proxyQ.trim()) {
        const q = proxyQ.trim().toLowerCase();
        const hay = `${p.name} ${p.localAddr} ${p.remoteAddr} ${(p.customDomains || []).join(' ')} ${p.secretKey || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [detail?.proxies, proxyType, proxyStatus, proxyQ]);

  const filteredVisitors = useMemo(() => {
    const list = detail?.visitors || [];
    return list.filter((v) => {
      if (visitorType !== 'all' && v.type.toLowerCase() !== visitorType) return false;
      if (visitorQ.trim()) {
        const q = visitorQ.trim().toLowerCase();
        const hay = `${v.name} ${v.serverName} ${v.serverUser || ''} ${v.bindAddr}:${v.bindPort} ${(v.config ? JSON.stringify(v.config) : '')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [detail?.visitors, visitorType, visitorQ]);

  const openTunnelAdopt = (p: ProxyDto, cand: AdminEndpointCandidate) => {
    if (!node) return;
    const cid = p.clientId || '';
    const bindPort = Number(detail?.serverInfo?.bindPort ?? detail?.serverInfo?.bind_port ?? node.serverPort ?? 7000) || 7000;
    setTunnelAdoptInitial({
      kind: 'frpc',
      name: cid || p.name || `frpc-${node.name}`,
      clientId: cid,
      clusterId: node.clusterId,
      endpoint: cand.endpoint,
      ...(cand.tlsSkipVerify !== undefined ? { tlsSkipVerify: cand.tlsSkipVerify } : {}),
      serverAddr: node.serverAddr || cleanHostInput(node.endpoint),
      serverPort: bindPort,
      upstreamNodeId: node.id,
      tags: ['隧道纳管'],
    });
  };

  const openVisitorForProxy = (p: ProxyDto) => {
    let serverName = p.name;
    let serverUser = '';
    if (p.user && serverName.startsWith(`${p.user}.`)) {
      serverUser = p.user;
      serverName = serverName.slice(p.user.length + 1);
    }
    const defaultPort = p.localPort && p.localPort > 0 ? String(p.localPort) : p.type === 'xtcp' ? '13390' : '13389';
    setVisitorEditor({
      visitor: null,
      initial: {
        type: (p.type === 'sudp' || p.type === 'xtcp' ? p.type : 'stcp') as 'stcp' | 'sudp' | 'xtcp',
        serverName,
        ...(serverUser ? { serverUser } : {}),
        ...(p.secretKey ? { secretKey: p.secretKey } : {}),
        bindAddr: '127.0.0.1',
        bindPort: defaultPort,
        ...(p.type === 'xtcp' ? { protocol: 'quic' } : {}),
      },
    });
  };

  const tabs = useMemo(() => {
    const list: Array<{ key: string; label: string; count?: number; icon?: React.ReactNode }> = [
      { key: 'overview', label: '运行概览', icon: <Activity size={14} /> },
      { key: 'proxies', label: '代理隧道', count: detail?.proxies.length ?? (node ? node.summary.proxyTotal : undefined), icon: <Boxes size={14} /> },
    ];
    if (node?.kind === 'frpc') list.push({ key: 'visitors', label: 'Visitor 访问端', count: detail?.visitors?.length ?? 0, icon: <KeyRound size={14} /> });
    if (node?.kind === 'frps') list.push({ key: 'clients', label: '客户端', count: detail?.clients.length, icon: <Network size={14} /> });
    list.push({ key: 'config', label: '配置文件', icon: <FileCode2 size={14} /> });
    list.push({ key: 'metrics', label: '指标趋势', icon: <LineChart size={14} /> });
    return list;
  }, [node, detail]);

  const summary = detail?.node.summary || node?.summary;
  const isFrps = node?.kind === 'frps';
  const serverInfo = detail?.serverInfo || null;

  const serverInfoRows = useMemo(() => {
    if (!serverInfo) return [] as Array<{ label: string; value: string }>;
    const rows: Array<{ label: string; value: string }> = [];
    const used = new Set<string>();
    for (const item of SERVER_INFO_KEYS) {
      for (const k of item.keys) {
        used.add(k);
        if (serverInfo[k] !== undefined && serverInfo[k] !== null && serverInfo[k] !== '') {
          rows.push({ label: item.label, value: renderVal(serverInfo[k]) });
          break;
        }
      }
    }
    for (const [k, v] of Object.entries(serverInfo)) {
      if (rows.length >= 18) break;
      if (used.has(k)) continue;
      if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        rows.push({ label: k, value: renderVal(v) });
      }
    }
    return rows;
  }, [serverInfo]);

  const upstreamServerAddr = useMemo(() => {
    if (!node) return '';
    if (node.serverAddr) return node.serverAddr;
    try {
      return new URL(node.endpoint).hostname;
    } catch {
      return node.endpoint;
    }
  }, [node]);

  return (
    <Drawer
      title={
        node ? (
          <div className="flex items-center gap-10 flex-wrap">
            <Badge variant={isFrps ? 'blue' : 'amber'} mono>{isFrps ? 'frps' : 'frpc'}</Badge>
            <span>{node.name}</span>
            <StatusBadge status={node.status} />
            {node.isDemo && <Badge variant="outline">演示沙箱</Badge>}
          </div>
        ) : (
          <span className="flex items-center gap-8"><Spinner size={16} /> 加载节点详情…</span>
        )
      }
      subtitle={
        node ? (
          <div className="flex items-center gap-12 flex-wrap mt-4">
            <CopyText text={node.endpoint} />
            <span className="text-muted">分组：<span className="text-secondary">{node.clusterName || '默认资源池'}</span></span>
            {node.version && <span className="mono">FRP {node.version}</span>}
            {node.latencyMs !== null && <span className="mono">延迟 {node.latencyMs} ms</span>}
            <span>最近在线 {timeAgo(node.lastSeenAt)}</span>
          </div>
        ) : undefined
      }
      onClose={onClose}
      width={900}
      className="node-detail-drawer"
      actions={
        node ? (
          <>
            <button type="button" className="btn btn-outline btn-sm" onClick={handleProbe} disabled={probing}>
              {probing ? <Spinner size={13} /> : <Zap size={13} />}
              立即巡检
            </button>
            {canOperate && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() =>
                  openNodeForm({
                    node,
                    onSaved: (saved) => {
                      setNode(saved);
                      void loadDetail(true);
                      onChanged?.();
                    },
                  })
                }
              >
                <Pencil size={13} /> 编辑节点
              </button>
            )}
          </>
        ) : undefined
      }
      footer={
        node ? (
          <div className="drawer-footer-split">
            <div>
              {canOperate && (
                <button type="button" className="btn btn-ghost btn-danger-text btn-sm" onClick={() => setConfirmAction('deleteNode')}>
                  <Trash2 size={13} /> 移除节点
                </button>
              )}
            </div>
            <div className="flex items-center gap-8 flex-wrap">
              {node.kind === 'frpc' && (
                <button type="button" className="btn btn-outline btn-sm" disabled={!canOperate || busyAction === 'reload'} onClick={() => void runNodeAction('reload')}>
                  {busyAction === 'reload' ? <Spinner size={13} /> : <RotateCcw size={13} />} 重载配置
                </button>
              )}
              {(node.capabilities.restart || node.sshEnabled) && (
                <button type="button" className="btn btn-amber btn-sm" disabled={!canOperate} onClick={() => setConfirmAction('restart')}>
                  <Power size={13} /> SSH 重启
                </button>
              )}
              {node.kind === 'frpc' && (
                <button type="button" className="btn btn-danger btn-sm" disabled={!canOperate} onClick={() => setConfirmAction('stop')}>
                  <Square size={12} /> 停止 frpc
                </button>
              )}
            </div>
          </div>
        ) : undefined
      }
    >
      {!node && detailLoading && <SkeletonRows rows={8} height={54} />}

      {node && (
        <>
          {node.error && (node.status === 'offline' || node.status === 'degraded') && (
            <div className={`inline-alert ${node.status === 'offline' ? 'inline-alert-error' : 'inline-alert-warning'} mb-12 flex items-start gap-8`}>
              <AlertTriangle size={16} />
              <div>
                <strong>{node.status === 'offline' ? '节点当前离线' : '节点状态异常'}：</strong>
                <span>{node.error}</span>
              </div>
            </div>
          )}
          {loadError && (
            <div className="inline-alert inline-alert-error mb-12 flex items-center justify-between">
              <span>实时采集失败：{loadError}（当前展示缓存数据）</span>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => void loadDetail()}>
                <RefreshCw size={12} /> 重试
              </button>
            </div>
          )}

          <div className="mb-14 overflow-x-auto">
            <Tabs items={tabs} active={tab} onChange={(k) => setTab(k as DetailTab)} size="sm" />
          </div>

          {tab === 'overview' && summary && (
            <div className="tab-pane-enter">
              <div className="metric-tile-grid">
                <div className="metric-tile">
                  <div className="metric-tile-label">当前连接 curConns</div>
                  <div className="metric-tile-value mono">{formatNumber(summary.curConns)}</div>
                  <div className="metric-tile-sub">活跃 TCP/转发会话</div>
                </div>
                <div className="metric-tile">
                  <div className="metric-tile-label">客户端在线</div>
                  <div className="metric-tile-value mono">{formatNumber(summary.onlineClientCount)}<span className="metric-tile-denom"> / {formatNumber(summary.clientCount)}</span></div>
                  <div className="metric-tile-sub">{isFrps ? '接入该 frps 的客户端' : '所属客户端统计'}</div>
                </div>
                <div className="metric-tile">
                  <div className="metric-tile-label">隧道在线</div>
                  <div className="metric-tile-value mono text-teal">{formatNumber(summary.proxyOnline)}<span className="metric-tile-denom"> / {formatNumber(summary.proxyTotal)}</span></div>
                  <div className="metric-tile-sub">代理在线率 {summary.proxyTotal ? Math.round((summary.proxyOnline / summary.proxyTotal) * 100) : 100}%</div>
                </div>
                <div className="metric-tile">
                  <div className="metric-tile-label">实时入向速率</div>
                  <div className="metric-tile-value mono text-teal">{formatBps(summary.rateIn)}</div>
                  <div className="metric-tile-sub">累计下行 {formatBytes(summary.trafficIn)}</div>
                </div>
                <div className="metric-tile">
                  <div className="metric-tile-label">实时出向速率</div>
                  <div className="metric-tile-value mono text-info">{formatBps(summary.rateOut)}</div>
                  <div className="metric-tile-sub">累计上行 {formatBytes(summary.trafficOut)}</div>
                </div>
                <div className="metric-tile">
                  <div className="metric-tile-label">累计总流量</div>
                  <div className="metric-tile-value mono">{formatBytes((summary.trafficIn || 0) + (summary.trafficOut || 0))}</div>
                  <div className="metric-tile-sub">检查时间 {detail?.checkedAt ? formatTime(detail.checkedAt) : timeAgo(node.checkedAt)}</div>
                </div>
              </div>

              <div className="grid-2 mt-14 items-start">
                <div className="sub-panel">
                  <div className="sub-panel-title">
                    <span>{isFrps ? '服务端运行参数 serverInfo' : '运行参数摘要'}</span>
                    {detailLoading && <Spinner size={13} />}
                  </div>
                  {isFrps ? (
                    serverInfoRows.length > 0 ? (
                      <div className="kv-table">
                        {serverInfoRows.map((r) => (
                          <div key={r.label} className="kv-row">
                            <span className="kv-key">{r.label}</span>
                            <span className="kv-val mono">{r.value}</span>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="text-sm text-muted py-16">暂无 serverInfo 数据（节点离线时仅保留缓存）。</div>
                    )
                  ) : (
                    <div className="kv-table">
                      <div className="kv-row"><span className="kv-key">上游 frps 地址</span><span className="kv-val mono">{node.serverAddr ? `${node.serverAddr}:${node.serverPort || 7000}` : '-'}</span></div>
                      <div className="kv-row"><span className="kv-key">clientID</span><span className="kv-val mono">{node.clientId || '-'}</span></div>
                      <div className="kv-row"><span className="kv-key">API 用户名</span><span className="kv-val mono">{node.username || '-'}</span></div>
                      <div className="kv-row"><span className="kv-key">跳过 TLS 校验</span><span className="kv-val">{node.tlsSkipVerify ? '是' : '否'}</span></div>
                      <div className="kv-row"><span className="kv-key">请求超时</span><span className="kv-val mono">{node.timeoutMs} ms</span></div>
                      <div className="kv-row"><span className="kv-key">systemd 服务</span><span className="kv-val mono">{node.serviceName || 'frpc'}</span></div>
                      <div className="kv-row"><span className="kv-key">配置文件路径</span><span className="kv-val mono">{node.configPath || '/etc/frp/frpc.toml'}</span></div>
                    </div>
                  )}
                </div>

                <div className="sub-panel">
                  <div className="sub-panel-title">
                    <span className="flex items-center gap-6"><ShieldCheck size={15} className="text-teal" /> 管理能力矩阵</span>
                    <span className="text-xs text-muted mono">{node.sshEnabled ? `SSH: ${node.sshHost}:${node.sshPort}` : 'Agentless'}</span>
                  </div>
                  <div className="cap-list">
                    {CAPABILITY_ITEMS.filter((c) => c.key !== 'storeVisitor' || node.kind === 'frpc').map((c) => {
                      const enabled = Boolean((detail?.capabilities || node.capabilities)?.[c.key]);
                      return (
                        <div key={c.key} className={`cap-row${enabled ? ' enabled' : ''}`}>
                          {enabled ? <CheckCircle2 size={15} className="text-teal" /> : <XCircle size={15} className="text-muted" />}
                          <div className="cap-text">
                            <div className="cap-label">{c.label}</div>
                            <div className="cap-desc">{enabled ? c.onText : c.offText}</div>
                          </div>
                          <Badge variant={enabled ? 'teal' : 'outline'}>{enabled ? '开启' : '未开启'}</Badge>
                        </div>
                      );
                    })}
                  </div>
                  {node.kind === 'frpc' && !node.capabilities.store && (
                    <div className="inline-alert inline-alert-info mt-12 text-xs">
                      <div>Store 未开启时无法在线增删代理。可在「配置文件」标签中合并 <code className="mono">[store]</code> 配置后热加载（Store 生效通常需重启进程，取决于 frp 版本）。</div>
                      <button type="button" className="btn btn-outline btn-xs mt-8" onClick={() => setTab('config')}>
                        前往配置文件标签
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {tab === 'proxies' && (
            <div className="tab-pane-enter">
              <div className="flex flex-wrap items-center justify-between gap-10 mb-12">
                <div className="flex flex-wrap items-center gap-8">
                  <input className="input input-sm search-input-sm" style={{ width: 230, flex: '0 1 230px' }} placeholder="搜索名称 / 地址 / 域名…" value={proxyQ} onChange={(e) => setProxyQ(e.target.value)} />
                  <select className="select select-sm" style={{ width: 125, flexShrink: 0 }} value={proxyType} onChange={(e) => setProxyType(e.target.value)}>
                    <option value="all">全部类型</option>
                    {['tcp', 'udp', 'http', 'https', 'tcpmux', 'stcp', 'sudp', 'xtcp'].map((t) => (
                      <option key={t} value={t}>{t}</option>
                    ))}
                  </select>
                  <select className="select select-sm" style={{ width: 120, flexShrink: 0 }} value={proxyStatus} onChange={(e) => setProxyStatus(e.target.value)}>
                    <option value="all">全部状态</option>
                    <option value="online">运行中</option>
                    <option value="offline">等待/离线</option>
                    <option value="degraded">异常</option>
                  </select>
                  <span className="text-xs text-muted" style={{ whiteSpace: 'nowrap' }}>共 {filteredProxies.length} / {(detail?.proxies || []).length} 条</span>
                </div>
                <div className="flex items-center gap-8">
                  {node.kind === 'frpc' && canOperate && (
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => setProxyEditor({ proxy: null })}>
                      <Plus size={14} /> 新增代理
                    </button>
                  )}
                  {node.kind === 'frps' && (
                    <button
                      type="button"
                      className="btn btn-outline btn-sm"
                      disabled={!canOperate || !(detail?.capabilities.clearOffline ?? node.capabilities.clearOffline)}
                      title={!(detail?.capabilities.clearOffline ?? node.capabilities.clearOffline) ? '当前节点不支持或角色只读' : undefined}
                      onClick={() => setConfirmAction('clearOffline')}
                    >
                      <Trash2 size={13} /> 清理离线代理
                    </button>
                  )}
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => void loadDetail()} disabled={detailLoading}>
                    <RefreshCw size={13} className={detailLoading ? 'spin' : ''} />
                  </button>
                </div>
              </div>

              {detailLoading && !detail ? (
                <SkeletonRows rows={6} height={44} />
              ) : filteredProxies.length === 0 ? (
                <EmptyState
                  compact
                  icon={<Boxes size={24} />}
                  title={proxyQ || proxyType !== 'all' || proxyStatus !== 'all' ? '没有符合筛选条件的代理' : '暂无隧道代理'}
                  description={node.kind === 'frpc' ? '点击右上角「新增代理」通过 Store 动态接口或 frpc.toml 配置文件创建 TCP/HTTP/STCP 等隧道映射。' : undefined}
                  action={
                    node.kind === 'frpc' && canOperate ? (
                      <button type="button" className="btn btn-primary btn-sm" onClick={() => setProxyEditor({ proxy: null })}>新增代理</button>
                    ) : undefined
                  }
                />
              ) : (
                <div className="table-wrap">
                  <table className="table compact-table">
                    <thead>
                      <tr>
                        <th>名称</th>
                        <th>类型</th>
                        <th>本地 → 远端</th>
                        <th>连接</th>
                        <th>今日流量 ↓ / ↑</th>
                        <th>状态</th>
                        <th>来源</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredProxies.map((p) => {
                        const isStore = node.kind === 'frpc' && p.source === 'store';
                        const isSecret = isSecretType(p.type);
                        const errInfo = p.err || (p.status === 'start error' ? '启动失败' : '');
                        const tunnelCand =
                          isFrps && node
                            ? buildSuspectedFrpcTunnelCandidate({
                                proxy: p,
                                frpsEndpoint: node.endpoint,
                                frpsServerAddr: node.serverAddr,
                                serverInfo: detail?.serverInfo,
                              })
                            : null;
                        return (
                          <tr key={`${p.type}-${p.name}`}>
                            <td>
                              <div className="font-medium">{p.name}</div>
                              {p.plugin && <Badge variant="violet" size="sm" className="mt-4">plugin: {p.plugin}</Badge>}
                              {isSecret && p.secretKey && <div className="mt-4"><SecretCell value={p.secretKey} /></div>}
                            </td>
                            <td><Badge variant={isSecret ? 'violet' : 'blue'} mono>{p.type}</Badge></td>
                            <td className="mono text-xs">
                              <div>{p.localAddr || '-'}</div>
                              <div className="text-muted">
                                → {isSecret
                                  ? (p.allowUsers?.length ? `加密共享 · 限用户 ${p.allowUsers.join(',')}` : '加密共享（无公网端口）')
                                  : p.customDomains?.length ? p.customDomains.join(', ') : p.remoteAddr || (p.remotePort ? `:${p.remotePort}` : '-')}
                              </div>
                            </td>
                            <td className="mono">{formatNumber(p.curConns)}</td>
                            <td className="mono text-xs">
                              <div>↓ {formatBytes(p.todayTrafficIn)}</div>
                              <div className="text-muted">↑ {formatBytes(p.todayTrafficOut)}</div>
                            </td>
                            <td>
                              <StatusBadge status={p.status} label={proxyStatusLabel(p.status)} />
                              {errInfo && <div className="text-danger text-xs mt-4" title={errInfo} style={{ maxWidth: 150, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{errInfo}</div>}
                            </td>
                            <td>
                              {p.source === 'store' ? <Badge variant="teal">Store</Badge> : isFrps || p.source === 'server' ? <Badge variant="neutral">服务端</Badge> : <Badge variant="outline">文件配置</Badge>}
                            </td>
                            <td>
                              {node.kind === 'frpc' && canOperate ? (
                                <div className="row-actions">
                                  {isSecret && (
                                    <button type="button" className="btn-icon btn-ghost btn-xs text-teal" title={`基于此 ${p.type} 代理生成 Visitor 配置`} onClick={() => openVisitorForProxy(p)}>
                                      <KeyRound size={14} />
                                    </button>
                                  )}
                                  <button type="button" className="btn-icon btn-ghost btn-xs" title={isStore ? '编辑 Store 代理' : '编辑代理（写入 frpc.toml 并热加载）'} onClick={() => setProxyEditor({ proxy: p })}>
                                    <Pencil size={14} />
                                  </button>
                                  {(isStore || p.source === 'file') && (
                                    <button type="button" className="btn-icon btn-ghost btn-xs text-danger" title={isStore ? '删除 Store 代理' : '从 frpc.toml 中删除此代理并热加载'} onClick={() => setDeleteProxyTarget(p)}>
                                      <Trash2 size={14} />
                                    </button>
                                  )}
                                </div>
                              ) : tunnelCand && canOperate ? (
                                <button
                                  type="button"
                                  className="btn btn-outline btn-xs"
                                  title={`快捷纳管 frpc：${tunnelCand.label}`}
                                  onClick={() => openTunnelAdopt(p, tunnelCand)}
                                >
                                  <Cable size={12} /> 纳管 frpc
                                </button>
                              ) : (
                                <span className="text-xs text-muted" title={node.kind === 'frps' ? 'frps 端代理为服务端聚合视图' : undefined}>{isFrps ? '服务端只读' : '只读'}</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {tab === 'visitors' && node.kind === 'frpc' && (
            <div className="tab-pane-enter">
              <div className="flex flex-wrap items-center justify-between gap-10 mb-12">
                <div className="flex flex-wrap items-center gap-8">
                  <input className="input input-sm search-input-sm" style={{ width: 240, flex: '0 1 240px' }} placeholder="搜索名称 / serverName / 监听地址…" value={visitorQ} onChange={(e) => setVisitorQ(e.target.value)} />
                  <select className="select select-sm" style={{ width: 125, flexShrink: 0 }} value={visitorType} onChange={(e) => setVisitorType(e.target.value)}>
                    <option value="all">全部协议</option>
                    {['stcp', 'sudp', 'xtcp'].map((t) => (
                      <option key={t} value={t}>{t}</option>
                    ))}
                  </select>
                  <span className="text-xs text-muted" style={{ whiteSpace: 'nowrap' }}>共 {filteredVisitors.length} / {(detail?.visitors || []).length} 条</span>
                </div>
                <div className="flex items-center gap-8">
                  {canOperate && (
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => setVisitorEditor({ visitor: null })}>
                      <Plus size={14} /> 新增 Visitor
                    </button>
                  )}
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => void loadDetail()} disabled={detailLoading} title="刷新 Visitor 列表">
                    <RefreshCw size={13} className={detailLoading ? 'spin' : ''} />
                  </button>
                </div>
              </div>

              <div className="inline-alert inline-alert-info mb-12 text-xs">
                <div>
                  <strong>Visitor（访问端）</strong>用于连接远端 <code className="mono">stcp / sudp / xtcp</code> 加密代理。支持两种下发方式：
                  <strong>Store 动态下发</strong>（frpc 开启 Store 且支持 <code className="mono">/api/store/visitors</code> 时免重载即时生效）与
                  <strong>写入 frpc.toml</strong>（自动备份原配置并触发热加载，适用于所有 frpc 版本）。文件中的 Visitor 在列表中标为「配置文件」。
                </div>
              </div>

              {detailLoading && !detail ? (
                <SkeletonRows rows={5} height={44} />
              ) : filteredVisitors.length === 0 ? (
                <EmptyState
                  compact
                  icon={<KeyRound size={24} />}
                  title={visitorQ || visitorType !== 'all' ? '没有符合筛选条件的 Visitor' : '暂无 Visitor 访问端配置'}
                  description={canOperate ? '点击右上角「新增 Visitor」配置 stcp / sudp / xtcp 访问入口；也可在「代理隧道」页点击加密代理行的钥匙图标一键生成。' : undefined}
                  action={
                    canOperate ? (
                      <button type="button" className="btn btn-primary btn-sm" onClick={() => setVisitorEditor({ visitor: null })}>新增 Visitor</button>
                    ) : undefined
                  }
                />
              ) : (
                <div className="table-wrap">
                  <table className="table compact-table">
                    <thead>
                      <tr>
                        <th>名称</th>
                        <th>类型</th>
                        <th>目标代理 serverName</th>
                        <th>本地监听 bind</th>
                        <th>密钥 secretKey</th>
                        <th>来源</th>
                        <th>状态</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredVisitors.map((v) => {
                        const isStore = v.source === 'store';
                        return (
                          <tr key={`${v.type}-${v.name}`}>
                            <td>
                              <div className="font-medium mono">{v.name}</div>
                              {v.type === 'xtcp' && <div className="text-xs text-muted mt-4">protocol: {v.protocol || 'quic'}{v.keepTunnelOpen ? ' · 常驻' : ''}</div>}
                            </td>
                            <td><Badge variant="violet" mono>{v.type}</Badge></td>
                            <td className="mono text-xs">
                              <div>{v.serverUser ? `${v.serverUser}.` : ''}{v.serverName || '-'}</div>
                            </td>
                            <td className="mono text-xs">
                              {v.bindAddr || '127.0.0.1'}:{v.bindPort ?? '-'}
                              <CopyButton text={`${v.bindAddr || '127.0.0.1'}:${v.bindPort ?? ''}`} size={11} />
                            </td>
                            <td><SecretCell value={v.secretKey} /></td>
                            <td>{isStore ? <Badge variant="teal">Store</Badge> : <Badge variant="outline">配置文件</Badge>}</td>
                            <td>
                              <StatusBadge
                                status={v.status}
                                label={v.status === 'running' ? '运行中' : v.status === 'configured' ? '配置生效' : v.status === 'disabled' ? '已禁用' : v.status === 'offline' ? '节点离线' : v.status}
                              />
                            </td>
                            <td>
                              {canOperate ? (
                                <div className="row-actions">
                                  <button type="button" className="btn-icon btn-ghost btn-xs" title="编辑 Visitor" onClick={() => setVisitorEditor({ visitor: v })}>
                                    <Pencil size={14} />
                                  </button>
                                  <button type="button" className="btn-icon btn-ghost btn-xs text-danger" title={isStore ? '删除 Store Visitor' : '从 frpc.toml 删除此 Visitor 并热加载'} onClick={() => setDeleteVisitorTarget(v)}>
                                    <Trash2 size={14} />
                                  </button>
                                </div>
                              ) : (
                                <span className="text-xs text-muted">只读</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {tab === 'clients' && isFrps && (
            <div className="tab-pane-enter">
              <div className="flex items-center justify-between mb-12 flex-wrap gap-8">
                <span className="text-sm text-muted">由 frps <code className="mono">/api/clients</code> 上报，共 {detail?.clients.length ?? 0} 个客户端</span>
                <div className="flex items-center gap-8">
                  {canOperate && (
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => setDiscoverOpen(true)}>
                      <Link2 size={13} /> 批量纳管客户端
                    </button>
                  )}
                  <button type="button" className="btn btn-outline btn-sm" onClick={() => void loadDetail()} disabled={detailLoading}>
                    <RefreshCw size={13} /> 刷新
                  </button>
                </div>
              </div>
              {!detail || detail.clients.length === 0 ? (
                <EmptyState compact icon={<Network size={24} />} title={detailLoading ? '正在拉取客户端列表…' : '暂无客户端上报记录'} />
              ) : (
                <div className="table-wrap">
                  <table className="table compact-table">
                    <thead>
                      <tr><th>状态</th><th>clientID</th><th>主机 / IP</th><th>用户</th><th>版本 / 协议</th><th>最近连接</th><th>纳管状态</th></tr>
                    </thead>
                    <tbody>
                      {detail.clients.map((c) => (
                        <tr key={c.key || c.clientID}>
                          <td><StatusBadge status={c.online ? 'online' : 'offline'} label={c.online ? '在线' : '离线'} /></td>
                          <td className="mono font-medium">{c.clientID || '-'}</td>
                          <td>
                            <div>{c.hostname || '-'}</div>
                            <div className="mono text-xs text-muted">{c.clientIP || '-'}</div>
                          </td>
                          <td className="mono text-xs">{c.user || '-'}</td>
                          <td className="mono text-xs">{c.version || '-'} {c.wireProtocol ? `/ ${c.wireProtocol}` : ''}</td>
                          <td className="mono text-xs">{formatTimestampSec(c.lastConnectedAt)}</td>
                          <td>
                            {c.managedNodeId ? (
                              <button type="button" className="link-badge-btn" onClick={() => openNodeDetail(c.managedNodeId!, { node: undefined })} title="打开已纳管节点详情">
                                <Badge variant="teal">{c.managedNodeName || '已纳管'}</Badge>
                              </button>
                            ) : (
                              <div className="flex items-center gap-6">
                                <Badge variant="amber">未直管</Badge>
                                {canOperate && (
                                  <button
                                    type="button"
                                    className="btn btn-ghost btn-xs"
                                    title={
                                      c.adoptNote ||
                                      (c.suggestedEndpoint ? '经 frps 隧道直连纳管' : '未发现管理隧道，请手动填写可达的内网/VPN 地址（不默认使用动态公网 IP）')
                                    }
                                    onClick={() => {
                                      const ep = c.suggestedEndpoint || '';
                                      const cand = (c.adminCandidates || []).find((x) => x.endpoint === ep);
                                      openNodeForm({
                                        initialValues: {
                                          kind: 'frpc',
                                          name: c.clientID || c.hostname || `frpc-${c.key}`,
                                          clientId: c.clientID,
                                          clusterId: node.clusterId,
                                          serverAddr: node.serverAddr || upstreamServerAddr,
                                          serverPort: Number(serverInfo?.bindPort || serverInfo?.bind_port || 7000),
                                          upstreamNodeId: node.id,
                                          endpoint: ep,
                                          ...(cand?.tlsSkipVerify !== undefined ? { tlsSkipVerify: cand.tlsSkipVerify } : {}),
                                          tags: ep && c.viaFrps ? ['客户端发现', 'frps直连'] : ['客户端发现'],
                                        },
                                        onSaved: () => notifyChanged(),
                                      });
                                    }}
                                  >
                                    {c.suggestedEndpoint && c.viaFrps ? '隧道纳管' : '纳管'}
                                  </button>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {tab === 'config' && (
            <div className="tab-pane-enter">
              <div className="flex items-center justify-between flex-wrap gap-10 mb-12">
                <div className="flex items-center gap-8 flex-wrap">
                  <Badge variant={configInfo?.source === 'ssh' ? 'amber' : configInfo?.source === 'demo' ? 'blue' : 'teal'}>
                    来源：{configInfo?.source === 'ssh' ? 'SSH 托管' : configInfo?.source === 'demo' ? '演示沙箱' : configInfo?.source === 'api' ? '原生 API' : '加载中'}
                  </Badge>
                  {configInfo && <Badge variant={configInfo.editable ? 'teal' : 'outline'}>{configInfo.editable ? '可编辑' : '只读'}</Badge>}
                </div>
                <div className="flex items-center gap-8">
                  <button
                    type="button"
                    className="btn btn-outline btn-sm"
                    onClick={() => { void loadConfig(); void loadBackups(); }}
                    disabled={configLoading}
                  >
                    <RefreshCw size={13} className={configLoading ? 'spin' : ''} /> 重新拉取
                  </button>
                  <button
                    type="button"
                    className="btn btn-outline btn-sm"
                    disabled={!configText}
                    onClick={() => {
                      void downloadBlob(`${node.name}.toml`, configText, 'text/plain;charset=utf-8')
                        .then((saved) => { if (saved) toast.success('配置已导出'); })
                        .catch((e) => toast.error('导出失败', errMsg(e)));
                    }}
                  >
                    <Download size={13} /> 下载 .toml
                  </button>
                </div>
              </div>

              {configInfo && !configInfo.editable && (
                <div className="inline-alert inline-alert-warning mb-12">
                  当前配置不可直接写入{configInfo.reason ? `：${configInfo.reason}` : '（frps 修改配置需开启 SSH 托管，frpc 原生 API 需支持 PUT /api/config）'}
                </div>
              )}
              {configError && (
                <div className="inline-alert inline-alert-error mb-12 flex items-center justify-between">
                  <span>{configError}</span>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => void loadConfig()}>重试</button>
                </div>
              )}

              {configLoading && !configInfo ? (
                <SkeletonRows rows={10} height={24} />
              ) : (
                <CodeTextarea value={configText} onChange={setConfigText} height={400} readOnly={!configInfo?.editable || !canOperate} />
              )}

              <div className="flex flex-wrap items-center gap-8 mt-12">
                <button
                  type="button"
                  className="btn btn-outline"
                  disabled={!configInfo?.editable || !canOperate || busyAction === 'saveConfig'}
                  onClick={() => setConfirmCfg({ mode: 'save' })}
                >
                  保存配置
                </button>
                {node.kind === 'frpc' && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!configInfo?.editable || !canOperate || busyAction === 'saveConfig'}
                    onClick={() => setConfirmCfg({ mode: 'reload' })}
                  >
                    保存并热加载
                  </button>
                )}
                {(node.kind === 'frps' || node.sshEnabled) && (
                  <button
                    type="button"
                    className="btn btn-amber"
                    disabled={!configInfo?.editable || !canOperate || busyAction === 'saveConfig'}
                    onClick={() => setConfirmCfg({ mode: 'restart' })}
                  >
                    <Power size={14} /> 保存并重启服务
                  </button>
                )}
                <span className="text-xs text-muted ml-auto">写入前服务端自动校验 TOML 并备份原配置</span>
              </div>

              <div className="mt-18">
                <div className="flex items-center justify-between mb-8">
                  <div className="form-section-title mb-0"><History size={14} /> 历史配置备份</div>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => void loadBackups()} disabled={backupsLoading}>
                    {backupsLoading ? <Spinner size={12} /> : <RefreshCw size={12} />} 刷新列表
                  </button>
                </div>
                {backupsLoading && !backups ? (
                  <SkeletonRows rows={2} height={36} />
                ) : !backups || backups.length === 0 ? (
                  <div className="empty-inline-note">暂无备份记录。每次通过面板修改配置前会自动生成一份回滚备份。</div>
                ) : (
                  <div className="table-wrap" style={{ maxHeight: 240, overflow: 'auto' }}>
                    <table className="table compact-table">
                      <thead><tr><th>备份时间</th><th>备注</th><th>大小</th><th>操作</th></tr></thead>
                      <tbody>
                        {backups.map((b) => (
                          <tr key={b.id}>
                            <td className="mono text-xs">{formatTime(b.createdAt)}</td>
                            <td className="text-xs">{b.note || '-'}</td>
                            <td className="mono text-xs">{formatBytes(b.size)}</td>
                            <td>
                              <button type="button" className="btn btn-outline btn-xs" disabled={!canOperate} onClick={() => setRestoreTarget(b)}>
                                <RotateCcw size={12} /> 回滚
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'metrics' && (
            <div className="tab-pane-enter">
              <div className="flex items-center justify-between mb-12">
                <span className="text-sm text-muted">节点性能历史采样曲线</span>
                <div className="range-switch">
                  {[{ h: 1, l: '近 1 小时' }, { h: 6, l: '近 6 小时' }, { h: 24, l: '近 24 小时' }].map((r) => (
                    <button key={r.h} type="button" className={`range-btn${metricHours === r.h ? ' active' : ''}`} onClick={() => setMetricHours(r.h)}>
                      {r.l}
                    </button>
                  ))}
                </div>
              </div>
              {metricsLoading && metrics.length === 0 ? (
                <SkeletonRows rows={2} height={230} />
              ) : metrics.length === 0 ? (
                <EmptyState compact icon={<Activity size={24} />} title="暂无历史指标采样" description="后台轮询会持续积累时序样本，请稍后再查看。" />
              ) : (
                <>
                  <div className="chart-card mb-12">
                    <div className="chart-card-title">入 / 出向吞吐速率</div>
                    <div style={{ height: 230, width: '100%' }}>
                      <ResponsiveContainer>
                        <AreaChart data={metrics} margin={{ top: 10, right: 16, left: 0, bottom: 0 }}>
                          <defs>
                            <linearGradient id="ndRateIn" x1="0" y1="0" x2="0" y2="1">
                              <stop offset="0%" stopColor="#35d6c1" stopOpacity={0.35} />
                              <stop offset="100%" stopColor="#35d6c1" stopOpacity={0.02} />
                            </linearGradient>
                            <linearGradient id="ndRateOut" x1="0" y1="0" x2="0" y2="1">
                              <stop offset="0%" stopColor="#62a8ff" stopOpacity={0.3} />
                              <stop offset="100%" stopColor="#62a8ff" stopOpacity={0.02} />
                            </linearGradient>
                          </defs>
                          <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
                          <XAxis dataKey="ts" tickFormatter={(v) => formatChartTime(String(v), metricHours)} tick={{ fill: 'var(--text-muted)', fontSize: 11 }} minTickGap={40} axisLine={{ stroke: 'var(--border)' }} tickLine={false} />
                          <YAxis tickFormatter={(v) => formatBytes(Number(v))} tick={{ fill: 'var(--text-muted)', fontSize: 11 }} width={76} axisLine={false} tickLine={false} />
                          <Tooltip
                            contentStyle={{ background: 'var(--bg-elevated)', border: '1px solid var(--border-strong)', borderRadius: 8, fontSize: 12 }}
                            labelStyle={{ color: 'var(--text-secondary)' }}
                            formatter={(value, name) => [formatBps(Number(value)), name === 'rateIn' ? '入向速率' : '出向速率']}
                            labelFormatter={(label) => formatTime(String(label))}
                          />
                          <Area type="monotone" dataKey="rateIn" stroke="#35d6c1" strokeWidth={2} fill="url(#ndRateIn)" isAnimationActive={false} />
                          <Area type="monotone" dataKey="rateOut" stroke="#62a8ff" strokeWidth={2} fill="url(#ndRateOut)" isAnimationActive={false} />
                        </AreaChart>
                      </ResponsiveContainer>
                    </div>
                  </div>

                  <div className="chart-card">
                    <div className="chart-card-title">连接数与在线隧道数</div>
                    <div style={{ height: 230, width: '100%' }}>
                      <ResponsiveContainer>
                        <RLineChart data={metrics} margin={{ top: 10, right: 16, left: 0, bottom: 0 }}>
                          <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
                          <XAxis dataKey="ts" tickFormatter={(v) => formatChartTime(String(v), metricHours)} tick={{ fill: 'var(--text-muted)', fontSize: 11 }} minTickGap={40} axisLine={{ stroke: 'var(--border)' }} tickLine={false} />
                          <YAxis tick={{ fill: 'var(--text-muted)', fontSize: 11 }} width={48} axisLine={false} tickLine={false} allowDecimals={false} />
                          <Tooltip
                            contentStyle={{ background: 'var(--bg-elevated)', border: '1px solid var(--border-strong)', borderRadius: 8, fontSize: 12 }}
                            labelFormatter={(label) => formatTime(String(label))}
                            formatter={(value, name) => [formatNumber(Number(value)), name === 'curConns' ? '当前连接' : name === 'proxyOnline' ? '在线隧道' : String(name)]}
                          />
                          <Line type="monotone" dataKey="curConns" stroke="#ffb454" strokeWidth={2} dot={false} isAnimationActive={false} />
                          <Line type="monotone" dataKey="proxyOnline" stroke="#35d6c1" strokeWidth={2} dot={false} isAnimationActive={false} />
                        </RLineChart>
                      </ResponsiveContainer>
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </>
      )}

      {proxyEditor && node && (
        <ProxyEditorModal
          node={node}
          proxy={proxyEditor.proxy}
          onClose={() => setProxyEditor(null)}
          onSaved={() => notifyChanged()}
        />
      )}

      {visitorEditor && node && (
        <VisitorEditorModal
          node={node}
          visitor={visitorEditor.visitor}
          initialValues={visitorEditor.initial}
          onClose={() => setVisitorEditor(null)}
          onSaved={() => notifyChanged()}
        />
      )}

      {discoverOpen && node && (
        <DiscoverClientsModal defaultFrpsId={node.id} onClose={() => setDiscoverOpen(false)} onDone={() => notifyChanged()} />
      )}

      {tunnelAdoptInitial && (
        <ManualAdoptModal
          initial={tunnelAdoptInitial}
          onClose={() => setTunnelAdoptInitial(null)}
          onDone={() => {
            toast.success('客户端纳管完成，正在刷新节点数据');
            notifyChanged();
          }}
        />
      )}

      {deleteProxyTarget && (
        <ConfirmDialog
          title={`删除${deleteProxyTarget.source === 'store' ? ' Store ' : '配置文件 '}代理 ${deleteProxyTarget.name}？`}
          description={
            deleteProxyTarget.source === 'store'
              ? '该代理将从目标 frpc 的 Store 中移除并立即断开对应映射，操作不可撤销。'
              : '将从目标 frpc.toml 的 [[proxies]] 中移除该条目，自动备份原配置并热加载 frpc。'
          }
          confirmText="确认删除"
          danger
          loading={busyAction === 'deleteProxy'}
          onClose={() => setDeleteProxyTarget(null)}
          onConfirm={async () => {
            setBusyAction('deleteProxy');
            try {
              const basePath = deleteProxyTarget.source === 'store' ? 'store/proxies' : 'config/proxies';
              await del(`/nodes/${encodeURIComponent(nodeId)}/${basePath}/${encodeURIComponent(deleteProxyTarget.name)}`);
              toast.success('代理已删除', deleteProxyTarget.name);
              setDeleteProxyTarget(null);
              notifyChanged();
            } catch (err) {
              toast.error('删除代理失败', errMsg(err));
            } finally {
              setBusyAction('');
            }
          }}
        />
      )}

      {deleteVisitorTarget && (
        <ConfirmDialog
          title={`删除 Visitor ${deleteVisitorTarget.name}？`}
          description={
            deleteVisitorTarget.source === 'store'
              ? '该 Visitor 将从目标 frpc 的 Store 中移除，对应的本地监听端口会立即停止监听。'
              : '将从目标 frpc.toml 的 [[visitors]] 中移除该 Visitor，自动备份原配置并热加载 frpc。'
          }
          confirmText="确认删除"
          danger
          loading={busyAction === 'deleteVisitor'}
          onClose={() => setDeleteVisitorTarget(null)}
          onConfirm={async () => {
            setBusyAction('deleteVisitor');
            try {
              const basePath = deleteVisitorTarget.source === 'store' ? 'store/visitors' : 'config/visitors';
              await del(`/nodes/${encodeURIComponent(nodeId)}/${basePath}/${encodeURIComponent(deleteVisitorTarget.name)}`);
              toast.success('Visitor 已删除', deleteVisitorTarget.name);
              setDeleteVisitorTarget(null);
              notifyChanged();
            } catch (err) {
              toast.error('删除 Visitor 失败', errMsg(err));
            } finally {
              setBusyAction('');
            }
          }}
        />
      )}

      {confirmCfg && node && (
        <ConfirmDialog
          title={confirmCfg.mode === 'save' ? '保存并覆盖节点配置？' : confirmCfg.mode === 'reload' ? '保存配置并执行热加载？' : '保存配置并重启服务？'}
          description={
            confirmCfg.mode === 'restart'
              ? '将覆盖远端配置文件，并在写入前自动备份后通过 systemctl 重启服务（可能造成短暂隧道重连）。'
              : confirmCfg.mode === 'reload'
                ? '将覆盖远端 TOML 配置并调用 frpc /api/reload 热加载。写入前会自动保存备份，可随时回滚。'
                : '将覆盖节点当前配置文件，写入前自动备份。仅保存不热加载，部分配置需下次重载后生效。'
          }
          confirmText={confirmCfg.mode === 'restart' ? '确认重启并写入' : '确认写入'}
          danger={confirmCfg.mode !== 'reload'}
          requireText={confirmCfg.mode === 'restart' ? '重启' : undefined}
          loading={busyAction === 'saveConfig'}
          onClose={() => setConfirmCfg(null)}
          onConfirm={() => saveConfig(confirmCfg.mode)}
        />
      )}

      {restoreTarget && (
        <ConfirmDialog
          title="回滚到此历史配置？"
          description={`将使用 ${formatTime(restoreTarget.createdAt)} 的备份覆盖当前配置（回滚前同样会先备份当前内容）。`}
          confirmText="确认回滚"
          loading={busyAction === 'restore'}
          onClose={() => setRestoreTarget(null)}
          onConfirm={() => restoreBackup(restoreTarget)}
        />
      )}

      {confirmAction && node && (
        <ConfirmDialog
          title={
            confirmAction === 'restart'
              ? `重启 ${node.name} 服务？`
              : confirmAction === 'stop'
                ? `停止 ${node.name} 进程？`
                : confirmAction === 'clearOffline'
                  ? '清理 frps 离线代理统计？'
                  : confirmAction === 'deleteNode'
                    ? `从面板移除节点 ${node.name}？`
                    : `重载 ${node.name} 配置？`
          }
          description={
            confirmAction === 'restart'
              ? '通过 SSH systemctl 重启远端服务，隧道将短暂中断。'
              : confirmAction === 'stop'
                ? '调用 frpc /api/stop 停止客户端进程。进程退出后所有隧道断开，需人工或通过 SSH 拉起！'
                : confirmAction === 'clearOffline'
                  ? '调用 frps DELETE /api/proxies?status=offline 清理离线状态的代理统计，不会中断在线隧道。'
                  : confirmAction === 'deleteNode'
                    ? '仅从 FrpCluster 控制面删除该节点的纳管记录与凭据，不会修改远端服务器。'
                    : '调用 frpc 原生接口热加载最新磁盘配置。'
          }
          confirmText={
            confirmAction === 'stop' ? '停止进程' : confirmAction === 'restart' ? '确认重启' : confirmAction === 'deleteNode' ? '确认移除' : '确认执行'
          }
          danger={confirmAction === 'stop' || confirmAction === 'restart' || confirmAction === 'deleteNode'}
          requireText={confirmAction === 'stop' ? '停止' : confirmAction === 'restart' ? '重启' : undefined}
          loading={busyAction === 'deleteNode' || busyAction === 'restart' || busyAction === 'stop'}
          onClose={() => setConfirmAction(null)}
          onConfirm={() => {
            if (confirmAction === 'deleteNode') return removeNode();
            return runNodeAction(confirmAction as 'reload' | 'stop' | 'restart' | 'clearOffline');
          }}
        />
      )}
    </Drawer>
  );
}
