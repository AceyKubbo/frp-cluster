import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Plus,
  Upload,
  Cable,
  SlidersHorizontal,
  RefreshCw,
  Zap,
  Pencil,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  Server,
  ArrowDownRight,
  ArrowUpRight,
  Search,
  RotateCcw,
  Terminal,
  Trash2,
} from 'lucide-react';
import type { ClusterDto, NodeDto, NodeKind, NodeStatus } from '../../shared/types';
import type { BatchAction } from '../../shared/types';
import { get, post, del, subscribeEvents, debounce } from '../api/client';
import {
  Tabs,
  Badge,
  StatusBadge,
  ProgressBar,
  Toggle,
  CopyButton,
  EmptyState,
  SkeletonRows,
  Modal,
  StatusDot,
  ConfirmDialog,
} from '../components/ui';
import { BatchImportModal } from '../components/nodes/BatchImportModal';
import { DiscoverClientsModal } from '../components/nodes/DiscoverClientsModal';
import { SshDeployModal } from '../components/nodes/SshDeployModal';
import { BatchLaunchPanel } from '../components/batch/BatchLauncher';
import { useAuth, useToast, useUI } from '../context/AppContext';
import { errMsg, formatBps, formatBytes, timeAgo, statusLabel } from '../utils/format';

type SortKey = 'name' | 'status' | 'rate';

export function NodesPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();
  const { hasRole } = useAuth();
  const { openNodeForm, openNodeDetail, nodesVersion, bumpNodesVersion } = useUI();
  const canOperate = hasRole('operator');

  const [nodes, setNodes] = useState<NodeDto[]>([]);
  const [clusters, setClusters] = useState<ClusterDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');

  const [kindFilter, setKindFilter] = useState<string>(searchParams.get('kind') || 'all');
  const [clusterFilter, setClusterFilter] = useState<string>(searchParams.get('clusterId') || 'all');
  const [statusFilter, setStatusFilter] = useState<string>(searchParams.get('status') || 'all');
  const [query, setQuery] = useState<string>(searchParams.get('q') || '');
  const [autoRefresh, setAutoRefresh] = useState(true);

  const [sortKey, setSortKey] = useState<SortKey>('name');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const selectAllRef = useRef<HTMLInputElement | null>(null);

  const [importOpen, setImportOpen] = useState(false);
  const [discoverOpen, setDiscoverOpen] = useState(false);
  const [deployOpen, setDeployOpen] = useState(false);
  const [batchModal, setBatchModal] = useState<{ action?: BatchAction; targetIds: string[]; label?: string } | null>(null);
  const [probeBusy, setProbeBusy] = useState<string | null>(null);
  const [removeTargets, setRemoveTargets] = useState<NodeDto[] | null>(null);
  const [removing, setRemoving] = useState(false);

  const loadClusters = useCallback(() => {
    get<ClusterDto[]>('/clusters')
      .then(setClusters)
      .catch(() => {});
  }, []);

  const loadNodes = useCallback(
    async (silent = false) => {
      if (silent) setRefreshing(true);
      else setLoading(true);
      try {
        const list = await get<NodeDto[]>('/nodes');
        setNodes(Array.isArray(list) ? list : []);
        setError('');
      } catch (err) {
        setError(errMsg(err, '加载节点列表失败'));
        if (!silent) toast.error('节点列表加载失败', errMsg(err));
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [toast],
  );

  useEffect(() => {
    loadClusters();
    void loadNodes();
  }, [loadClusters, loadNodes]);

  // SSE + nodesVersion refresh
  useEffect(() => {
    const d = debounce(() => {
      void loadNodes(true);
    }, 1800);
    const unsub = subscribeEvents((type) => {
      if (type === 'nodes') d();
    });
    return () => {
      d.cancel();
      unsub();
    };
  }, [loadNodes]);

  useEffect(() => {
    if (nodesVersion > 0) void loadNodes(true);
  }, [nodesVersion, loadNodes]);

  useEffect(() => {
    if (!autoRefresh) return;
    const t = window.setInterval(() => {
      void loadNodes(true);
    }, 20000);
    return () => window.clearInterval(t);
  }, [autoRefresh, loadNodes]);

  // Sync URL query -> local filters when navigated from outside (or back button)
  const urlKey = JSON.stringify([
    searchParams.get('q') || '',
    searchParams.get('clusterId') || '',
    searchParams.get('kind') || '',
    searchParams.get('status') || '',
  ]);
  const lastWrittenUrlKey = useRef<string>(urlKey);

  useEffect(() => {
    const [q, c, k, s] = JSON.parse(urlKey) as string[];
    if (urlKey !== lastWrittenUrlKey.current) {
      setQuery(q);
      setClusterFilter(c || 'all');
      setKindFilter(k || 'all');
      setStatusFilter(s || 'all');
      lastWrittenUrlKey.current = urlKey;
    }
  }, [urlKey]);

  const applyFilterToUrl = (patch: Record<string, string>) => {
    const next = new URLSearchParams(searchParams);
    Object.entries(patch).forEach(([k, v]) => {
      if (v && v !== 'all') next.set(k, v);
      else next.delete(k);
    });
    const nextKey = JSON.stringify([next.get('q') || '', next.get('clusterId') || '', next.get('kind') || '', next.get('status') || '']);
    lastWrittenUrlKey.current = nextKey;
    setSearchParams(next, { replace: true });
  };

  // Handle open=<id> and create=1
  const openParam = searchParams.get('open');
  const handledOpenRef = useRef<string | null>(null);
  useEffect(() => {
    if (openParam && handledOpenRef.current !== openParam) {
      handledOpenRef.current = openParam;
      const found = nodes.find((n) => n.id === openParam);
      openNodeDetail(found || openParam, { onChanged: () => void loadNodes(true) });
    } else if (!openParam) {
      handledOpenRef.current = null;
    }
  }, [openParam, nodes, openNodeDetail, loadNodes]);

  const createParam = searchParams.get('create');
  const handledCreateRef = useRef(false);
  useEffect(() => {
    if (createParam === '1' && !handledCreateRef.current) {
      handledCreateRef.current = true;
      openNodeForm({ onSaved: () => void loadNodes(true) });
      const next = new URLSearchParams(searchParams);
      next.delete('create');
      setSearchParams(next, { replace: true });
    }
    if (!createParam) handledCreateRef.current = false;
  }, [createParam, openNodeForm, searchParams, setSearchParams, loadNodes]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = nodes.filter((n) => {
      if (kindFilter !== 'all' && n.kind !== kindFilter) return false;
      if (clusterFilter !== 'all' && n.clusterId !== clusterFilter) return false;
      if (statusFilter !== 'all' && n.status !== statusFilter) return false;
      if (q && !`${n.name} ${n.endpoint} ${n.clientId} ${n.tags.join(' ')} ${n.clusterName}`.toLowerCase().includes(q)) return false;
      return true;
    });
    const statusOrder: Record<NodeStatus, number> = { online: 0, degraded: 1, unknown: 2, offline: 3 };
    const sorted = [...list].sort((a, b) => {
      let cmp = 0;
      if (sortKey === 'name') cmp = a.name.localeCompare(b.name, 'zh-CN');
      else if (sortKey === 'status') cmp = statusOrder[a.status] - statusOrder[b.status];
      else cmp = (a.summary.rateIn + a.summary.rateOut) - (b.summary.rateIn + b.summary.rateOut);
      return sortDir === 'asc' ? cmp : -cmp;
    });
    return sorted;
  }, [nodes, kindFilter, clusterFilter, statusFilter, query, sortKey, sortDir]);

  const needPaging = filtered.length > 50;
  const totalPages = needPaging ? Math.max(1, Math.ceil(filtered.length / pageSize)) : 1;
  useEffect(() => {
    setPage(1);
  }, [kindFilter, clusterFilter, statusFilter, query, pageSize]);
  useEffect(() => {
    if (page > totalPages) setPage(totalPages);
  }, [page, totalPages]);

  const paged = useMemo(() => {
    if (!needPaging) return filtered;
    return filtered.slice((page - 1) * pageSize, page * pageSize);
  }, [filtered, needPaging, page, pageSize]);

  const counts = useMemo(() => ({
    all: nodes.length,
    frps: nodes.filter((n) => n.kind === 'frps').length,
    frpc: nodes.filter((n) => n.kind === 'frpc').length,
    online: nodes.filter((n) => n.status === 'online').length,
    degraded: nodes.filter((n) => n.status === 'degraded').length,
    offline: nodes.filter((n) => n.status === 'offline').length,
  }), [nodes]);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else {
      setSortKey(key);
      setSortDir('asc');
    }
  };

  const allVisibleSelected = paged.length > 0 && paged.every((n) => selected.has(n.id));
  useEffect(() => {
    if (selectAllRef.current) {
      const some = paged.some((n) => selected.has(n.id));
      selectAllRef.current.indeterminate = some && !allVisibleSelected;
    }
  }, [paged, selected, allVisibleSelected]);

  const toggleAllVisible = (checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      paged.forEach((n) => (checked ? next.add(n.id) : next.delete(n.id)));
      return next;
    });
  };

  const toggleOne = (id: string, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const probeNode = async (n: NodeDto) => {
    setProbeBusy(n.id);
    try {
      const res = await post<{ node: NodeDto; ok: boolean; message: string }>(`/nodes/${encodeURIComponent(n.id)}/probe`);
      setNodes((prev) => prev.map((x) => (x.id === n.id ? res.node : x)));
      if (res.ok) toast.success(`巡检正常 · ${n.name}`, `延迟 ${res.node.latencyMs ?? '-'} ms · ${res.message || '连接正常'}`);
      else toast.warning(`探测异常 · ${n.name}`, res.message || '目标不可达');
    } catch (err) {
      toast.error(`巡检失败 · ${n.name}`, errMsg(err));
    } finally {
      setProbeBusy(null);
    }
  };

  const openBatchFor = (action: BatchAction | undefined, targetIds: string[], label?: string) => {
    if (targetIds.length === 0) {
      toast.warning('当前没有可作为目标的节点');
      return;
    }
    setBatchModal({ action, targetIds, label });
  };

  const openRemoveConfirm = (ids: string[]) => {
    const idSet = new Set(ids);
    const targets = nodes.filter((n) => idSet.has(n.id));
    if (targets.length === 0) {
      toast.warning('当前没有可移除的节点');
      return;
    }
    setRemoveTargets(targets);
  };

  const handleConfirmRemove = async () => {
    if (!removeTargets || removing) return;
    const targets = removeTargets;
    setRemoving(true);
    try {
      const results = await Promise.allSettled(targets.map((n) => del(`/nodes/${encodeURIComponent(n.id)}`)));
      const succeeded = targets.filter((_, i) => results[i].status === 'fulfilled');
      const failed = targets.filter((_, i) => results[i].status === 'rejected');
      if (succeeded.length > 0) {
        bumpNodesVersion();
        setSelected((prev) => {
          const next = new Set(prev);
          succeeded.forEach((n) => next.delete(n.id));
          return next;
        });
        toast.success(`已移除 ${succeeded.length} 个节点`, succeeded.slice(0, 3).map((n) => n.name).join('、') + (succeeded.length > 3 ? ` 等 ${succeeded.length} 个` : ''));
      }
      if (failed.length > 0) {
        const firstRejected = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
        toast.error(`移除节点失败（${failed.length} 个）`, `${failed.slice(0, 3).map((n) => n.name).join('、')}${failed.length > 3 ? ' 等' : ''}：${errMsg(firstRejected?.reason)}`);
      }
      setRemoveTargets(null);
      await loadNodes(true);
    } catch (err) {
      toast.error('移除节点失败', errMsg(err));
    } finally {
      setRemoving(false);
    }
  };

  const sortIcon = (key: SortKey) => {
    if (sortKey !== key) return <span className="sort-indicator muted">⇅</span>;
    return sortDir === 'asc' ? <ChevronUp size={12} className="sort-indicator" /> : <ChevronDown size={12} className="sort-indicator" />;
  };

  return (
    <div className="page-stack page-enter">
      <div className="page-header-row">
        <div>
          <div className="eyebrow mono text-teal">FLEET RESOURCE POOL</div>
          <h1 className="page-title">节点资源池</h1>
          <p className="page-subtitle">
            共 <strong className="mono">{counts.all}</strong> 个端点 ·{' '}
            <span className="text-teal">在线 {counts.online}</span> ·{' '}
            <span className="text-amber">降级 {counts.degraded}</span> ·{' '}
            <span className="text-danger">离线 {counts.offline}</span>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-8">
          <button type="button" className="btn btn-outline" onClick={() => setDiscoverOpen(true)}>
            <Cable size={15} /> 客户端发现
          </button>
          <button type="button" className="btn btn-outline" onClick={() => setImportOpen(true)}>
            <Upload size={15} /> 批量导入
          </button>
          <button
            type="button"
            className="btn btn-outline"
            onClick={() => {
              const ids = selected.size > 0 ? Array.from(selected) : filtered.map((n) => n.id);
              openBatchFor(undefined, ids, selected.size > 0 ? '已勾选节点批量操作' : '当前筛选节点批量操作');
            }}
          >
            <SlidersHorizontal size={15} /> 批量操作{selected.size > 0 ? ` (${selected.size})` : ''}
          </button>
          <button
            type="button"
            className="btn btn-danger-outline"
            onClick={() => {
              const ids = selected.size > 0 ? Array.from(selected) : filtered.map((n) => n.id);
              openRemoveConfirm(ids);
            }}
          >
            <Trash2 size={15} /> 批量移除
          </button>
          {canOperate && (
            <>
              <button type="button" className="btn btn-outline" onClick={() => setDeployOpen(true)}>
                <Terminal size={15} /> SSH 部署
              </button>
              <button type="button" className="btn btn-primary" onClick={() => openNodeForm({ onSaved: () => void loadNodes(true) })}>
                <Plus size={15} /> 接入节点
              </button>
            </>
          )}
        </div>
      </div>

      <div className="panel-card nodes-table-panel">
        <div className="nodes-toolbar">
          <Tabs
            size="sm"
            active={kindFilter}
            onChange={(k) => {
              setKindFilter(k);
              applyFilterToUrl({ kind: k });
            }}
            items={[
              { key: 'all', label: '全部', count: counts.all },
              { key: 'frps', label: 'frps 服务端', count: counts.frps },
              { key: 'frpc', label: 'frpc 客户端', count: counts.frpc },
            ]}
          />
          <div className="nodes-toolbar-right">
            <select
              className="select select-sm"
              value={clusterFilter}
              onChange={(e) => {
                setClusterFilter(e.target.value);
                applyFilterToUrl({ clusterId: e.target.value });
              }}
            >
              <option value="all">全部分组</option>
              {clusters.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
            <select
              className="select select-sm"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                applyFilterToUrl({ status: e.target.value });
              }}
            >
              <option value="all">全部状态</option>
              <option value="online">在线</option>
              <option value="degraded">降级</option>
              <option value="offline">离线</option>
              <option value="unknown">未知</option>
            </select>
            <div className="input-icon-wrap search-box-sm">
              <Search size={14} className="input-leading-icon" />
              <input
                className="input input-sm input-with-icon"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  applyFilterToUrl({ q: e.target.value });
                }}
                placeholder="名称 / endpoint / clientId / 标签"
              />
            </div>
            <Toggle checked={autoRefresh} onChange={setAutoRefresh} label="自动刷新" compact />
            <button type="button" className="btn-icon btn-outline btn-sm" title="立即刷新" onClick={() => void loadNodes(true)}>
              <RefreshCw size={14} className={refreshing ? 'spin' : ''} />
            </button>
          </div>
        </div>

        {error && (
          <div className="inline-alert inline-alert-error m-12 flex items-center justify-between">
            <span>{error}</span>
            <button type="button" className="btn btn-outline btn-xs" onClick={() => void loadNodes()}>重试</button>
          </div>
        )}

        {loading ? (
          <div className="p-16"><SkeletonRows rows={10} height={56} /></div>
        ) : paged.length === 0 ? (
          <EmptyState
            icon={<Server size={30} />}
            title={nodes.length === 0 ? '资源池暂无纳管节点' : '没有符合筛选条件的节点'}
            description={
              nodes.length === 0
                ? '接入分散在第三方环境的 frps 或 frpc，开启 webServer 即可被控制面直接纳管。'
                : '尝试清空搜索关键词或放宽分组、类型、状态筛选条件。'
            }
            action={
              nodes.length === 0 ? (
                <div className="flex items-center gap-10">
                  <button type="button" className="btn btn-primary" onClick={() => openNodeForm({ onSaved: () => void loadNodes(true) })}>
                    <Plus size={14} /> 接入第一个第三方节点
                  </button>
                  <button type="button" className="btn btn-outline" onClick={() => setImportOpen(true)}>批量导入</button>
                </div>
              ) : (
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  onClick={() => {
                    setQuery('');
                    setKindFilter('all');
                    setClusterFilter('all');
                    setStatusFilter('all');
                    applyFilterToUrl({ q: '', kind: 'all', clusterId: 'all', status: 'all' });
                  }}
                >
                  <RotateCcw size={13} /> 重置筛选
                </button>
              )
            }
          />
        ) : (
          <>
            <div className="table-wrap">
              <table className="table nodes-table">
                <thead>
                  <tr>
                    <th style={{ width: 40 }}>
                      <input ref={selectAllRef} type="checkbox" checked={allVisibleSelected} onChange={(e) => toggleAllVisible(e.target.checked)} />
                    </th>
                    <th className="sortable-th" onClick={() => toggleSort('name')}>
                      <span>节点</span> {sortIcon('name')}
                    </th>
                    <th className="sortable-th" onClick={() => toggleSort('status')}>
                      <span>状态</span> {sortIcon('status')}
                    </th>
                    <th>所属分组</th>
                    <th>连接 / 代理摘要</th>
                    <th className="sortable-th" onClick={() => toggleSort('rate')}>
                      <span>实时速率</span> {sortIcon('rate')}
                    </th>
                    <th>能力</th>
                    <th>标签</th>
                    <th>最近在线</th>
                    <th style={{ width: 108 }}>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {paged.map((n) => (
                    <tr
                      key={n.id}
                      className={`clickable-row${selected.has(n.id) ? ' row-selected' : ''}`}
                      onClick={() => openNodeDetail(n, { onChanged: () => void loadNodes(true) })}
                    >
                      <td onClick={(e) => e.stopPropagation()}>
                        <input type="checkbox" checked={selected.has(n.id)} onChange={(e) => toggleOne(n.id, e.target.checked)} />
                      </td>
                      <td>
                        <div className="flex items-center gap-8">
                          <Badge variant={n.kind === 'frps' ? 'blue' : 'amber'} mono>{n.kind}</Badge>
                          <span className="node-name-cell">{n.name}</span>
                          {n.isDemo && <span className="demo-tag-dashed">演示</span>}
                        </div>
                        <div className="node-endpoint-row">
                          <span className="mono text-xs text-muted">{n.endpoint}</span>
                          <CopyButton text={n.endpoint} />
                        </div>
                      </td>
                      <td>
                        <StatusBadge status={n.status} label={statusLabel(n.status)} />
                        <div className="mono text-xs text-muted mt-4">{n.latencyMs !== null ? `${n.latencyMs} ms` : '-'}</div>
                      </td>
                      <td>
                        <span className="flex items-center gap-6 text-sm">
                          <span className="cluster-dot-sm" style={{ background: n.clusterColor || '#35d6c1' }} />
                          {n.clusterName || '默认资源池'}
                        </span>
                      </td>
                      <td>
                        <div className="node-summary-cell mono text-xs">
                          {n.kind === 'frps' ? (
                            <>
                              <div>客户端 <strong>{n.summary.onlineClientCount}</strong><span className="text-muted">/{n.summary.clientCount}</span></div>
                              <div>隧道 <strong className={n.summary.proxyOnline < n.summary.proxyTotal ? 'text-amber' : 'text-teal'}>{n.summary.proxyOnline}</strong>/{n.summary.proxyTotal}</div>
                            </>
                          ) : (
                            <>
                              <div>隧道 <strong className={n.summary.proxyOnline < n.summary.proxyTotal ? 'text-amber' : 'text-teal'}>{n.summary.proxyOnline}</strong>/{n.summary.proxyTotal}</div>
                              <div className="text-muted">连接 {n.summary.curConns}</div>
                            </>
                          )}
                        </div>
                      </td>
                      <td>
                        <div className="rate-cell mono text-xs">
                          <div className="text-teal flex items-center gap-2"><ArrowDownRight size={12} />{formatBps(n.summary.rateIn)}</div>
                          <div className="text-info flex items-center gap-2"><ArrowUpRight size={12} />{formatBps(n.summary.rateOut)}</div>
                          <div className="text-muted" style={{ fontSize: 10 }}>累计 {formatBytes(n.summary.trafficIn + n.summary.trafficOut)}</div>
                        </div>
                      </td>
                      <td>
                        <div className="cap-pill-group">
                          <span className={`cap-pill ${n.capabilities.api ? 'on' : ''}`} title={n.capabilities.api ? '原生 API 可用：支持实时状态采集' : '原生 API 不可用：当前状态探测失败'}>API</span>
                          <span className={`cap-pill ${n.capabilities.store ? 'on blue' : ''}`} title={n.capabilities.store ? 'Store 已开启：支持在线动态增删代理' : 'Store 未开启：仅支持静态配置'}>Store</span>
                          <span className={`cap-pill ${n.capabilities.ssh ? 'on amber' : ''}`} title={n.capabilities.ssh ? 'SSH 托管已启用：支持改文件与重启服务' : '未开启 SSH 托管'}>SSH</span>
                        </div>
                      </td>
                      <td>
                        <div className="flex flex-wrap gap-4" style={{ maxWidth: 130 }}>
                          {n.tags.slice(0, 2).map((t) => <Badge key={t} variant="outline">{t}</Badge>)}
                          {n.tags.length > 2 && <Badge variant="neutral" title={n.tags.join(', ')}>+{n.tags.length - 2}</Badge>}
                          {n.tags.length === 0 && <span className="text-xs text-muted">-</span>}
                        </div>
                      </td>
                      <td className="text-xs text-muted">{timeAgo(n.lastSeenAt)}</td>
                      <td onClick={(e) => e.stopPropagation()}>
                        <div className="row-actions">
                          <button type="button" className="btn-icon btn-ghost btn-xs" title="测试 / 立即巡检" disabled={probeBusy === n.id} onClick={() => void probeNode(n)}>
                            {probeBusy === n.id ? <span className="mini-dot-spin" /> : <Zap size={14} />}
                          </button>
                          {canOperate && (
                            <button type="button" className="btn-icon btn-ghost btn-xs" title="编辑节点" onClick={() => openNodeForm({ node: n, onSaved: () => void loadNodes(true) })}>
                              <Pencil size={14} />
                            </button>
                          )}
                          <button type="button" className="btn-icon btn-ghost btn-xs" title="查看详情" onClick={() => openNodeDetail(n, { onChanged: () => void loadNodes(true) })}>
                            <ChevronRight size={15} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {needPaging && (
              <div className="pagination-bar">
                <span className="text-xs text-muted">共 {filtered.length} 个节点 · 第 {page} / {totalPages} 页</span>
                <div className="flex items-center gap-8">
                  <select className="select select-sm" value={pageSize} onChange={(e) => setPageSize(Number(e.target.value))}>
                    <option value={20}>20 / 页</option>
                    <option value={50}>50 / 页</option>
                    <option value={100}>100 / 页</option>
                  </select>
                  <button type="button" className="btn btn-outline btn-xs" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>上一页</button>
                  <button type="button" className="btn btn-outline btn-xs" disabled={page >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))}>下一页</button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {selected.size > 0 && (
        <div className="floating-batch-dock">
          <div className="dock-count">
            <StatusDot status="online" size={7} />
            已选择 <strong className="mono text-teal">{selected.size}</strong> 个节点
          </div>
          <div className="dock-divider" />
          <div className="dock-actions">
            <button type="button" className="btn btn-outline btn-sm" onClick={() => openBatchFor('node.sync', Array.from(selected), '批量巡检同步')}>巡检/同步</button>
            <button
              type="button"
              className="btn btn-outline btn-sm"
              onClick={() => {
                const hasNonFrpc = nodes.some((n) => selected.has(n.id) && n.kind !== 'frpc');
                if (hasNonFrpc) toast.info('已选择非 frpc 节点', '能力预检会自动过滤不支持热加载的目标，仅对兼容 frpc 执行');
                openBatchFor('frpc.reload', Array.from(selected), '批量热加载');
              }}
            >
              热加载
            </button>
            <button type="button" className="btn btn-outline btn-sm" onClick={() => openBatchFor('proxy.create', Array.from(selected), '批量下发代理')}>下发代理</button>
            <button type="button" className="btn btn-outline btn-sm" onClick={() => openBatchFor('config.merge', Array.from(selected), '批量合并配置')}>合并配置</button>
            <button type="button" className="btn btn-outline btn-sm" onClick={() => openBatchFor('frp.upgrade', Array.from(selected), '批量升级 frp 版本')}>升级版本</button>
            <button type="button" className="btn btn-danger-outline btn-sm" onClick={() => openRemoveConfirm(Array.from(selected))}>
              <Trash2 size={13} /> 移除节点
            </button>
            <button type="button" className="btn btn-danger-outline btn-sm" onClick={() => openBatchFor(undefined, Array.from(selected))}>更多批量…</button>
          </div>
          <button type="button" className="btn btn-ghost btn-xs dock-clear" onClick={() => setSelected(new Set())}>清除选择</button>
        </div>
      )}

      {importOpen && <BatchImportModal onClose={() => setImportOpen(false)} onDone={() => void loadNodes(true)} />}
      {discoverOpen && <DiscoverClientsModal onClose={() => setDiscoverOpen(false)} onDone={() => void loadNodes(true)} />}
      {deployOpen && <SshDeployModal onClose={() => setDeployOpen(false)} onDone={() => void loadNodes(true)} />}

      {removeTargets && (
        <ConfirmDialog
          title={`确认移除 ${removeTargets.length} 个节点？`}
          description={
            <div>
              <p>将从面板删除所选节点的纳管记录与凭据，并清理其运行状态、指标采样与未解决告警，不会修改远端服务器或卸载 frp 进程。此操作不可恢复。</p>
              <p className="mono text-xs mt-8">
                {removeTargets.slice(0, 12).map((n) => n.name).join('、')}
                {removeTargets.length > 12 ? ` 等 ${removeTargets.length} 个节点` : ''}
              </p>
            </div>
          }
          confirmText="确认移除"
          danger
          loading={removing}
          onClose={() => {
            if (!removing) setRemoveTargets(null);
          }}
          onConfirm={handleConfirmRemove}
        />
      )}

      {batchModal && (
        <Modal
          title={batchModal.label || '批量编排下发'}
          subtitle={`已预选 ${batchModal.targetIds.length} 个目标节点，可在面板内继续调整动作、参数与预检`}
          onClose={() => setBatchModal(null)}
          width={1180}
          className="batch-launch-modal"
        >
          <BatchLaunchPanel
            compact
            initialTargetIds={batchModal.targetIds}
            initialAction={batchModal.action}
            onJobCreated={(job) => {
              setBatchModal(null);
              navigate(`/batch?tab=jobs&job=${encodeURIComponent(job.id)}`);
            }}
          />
        </Modal>
      )}
    </div>
  );
}
