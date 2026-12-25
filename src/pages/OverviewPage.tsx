import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  RefreshCw,
  Play,
  ArrowDownRight,
  ArrowUpRight,
  Server,
  Boxes,
  Zap,
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Network,
  Workflow,
  Clock,
} from 'lucide-react';
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from 'recharts';
import type { AlertDto, OverviewDto } from '../../shared/types';
import { get, post, subscribeEvents, debounce } from '../api/client';
import { Badge, StatusDot, ProgressBar, EmptyState, SkeletonRows, PageLoading } from '../components/ui';
import { useAuth, useToast } from '../context/AppContext';
import {
  errMsg,
  formatBps,
  formatBytes,
  formatNumber,
  formatClock,
  formatTime,
  formatChartTime,
  timeAgo,
  jobStatusMeta,
  actionLabel,
} from '../utils/format';

const PROTO_COLORS = ['#35d6c1', '#62a8ff', '#ffb454', '#8b7cf6', '#4ade80', '#f472b6', '#94a3b8'];

function ScoreRing({ score }: { score: number }) {
  const r = 19;
  const c = 2 * Math.PI * r;
  const value = Math.round(Math.max(0, Math.min(100, score)));
  const text = String(value);
  const fontSize = text.length >= 3 ? 14 : text.length === 2 ? 16 : 17;
  const color = score >= 90 ? '#35d6c1' : score >= 70 ? '#ffb454' : '#ff647c';
  return (
    <div className="score-ring-wrap" title={`健康分 ${value}`}>
      <svg className="score-ring-svg" width="50" height="50" viewBox="0 0 50 50" aria-hidden="true">
        <circle cx="25" cy="25" r={r} fill="none" stroke="var(--border)" strokeWidth="3.5" />
        <circle
          cx="25"
          cy="25"
          r={r}
          fill="none"
          stroke={color}
          strokeWidth="3.5"
          strokeLinecap="round"
          strokeDasharray={`${(value / 100) * c} ${c}`}
          transform="rotate(-90 25 25)"
        />
      </svg>
      <div className="score-ring-text">
        <span className="score-ring-num" style={{ color, fontSize }}>{text}</span>
      </div>
    </div>
  );
}

export function OverviewPage() {
  const [hours, setHours] = useState<number>(6);
  const [data, setData] = useState<OverviewDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [ackBusy, setAckBusy] = useState<string | null>(null);
  const navigate = useNavigate();
  const toast = useToast();
  const { hasRole } = useAuth();
  const hoursRef = useRef(hours);
  hoursRef.current = hours;

  const load = useCallback(async (silent = false) => {
    if (silent) setRefreshing(true);
    else setLoading(true);
    try {
      const res = await get<OverviewDto>('/overview', { hours: hoursRef.current });
      setData(res);
      setError('');
    } catch (err) {
      setError(errMsg(err, '加载总览数据失败'));
      if (!silent) toast.error('总览数据加载失败', errMsg(err));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [toast]);

  useEffect(() => {
    hoursRef.current = hours;
    void load(false);
  }, [hours, load]);

  useEffect(() => {
    const d = debounce((type: string) => {
      if (['overview', 'nodes', 'alerts', 'batch'].includes(type)) void load(true);
    }, 1500);
    const unsub = subscribeEvents((type) => d(type));
    const interval = window.setInterval(() => {
      void load(true);
    }, 20000);
    return () => {
      d.cancel();
      unsub();
      window.clearInterval(interval);
    };
  }, [load]);

  const ackAlert = async (id: string) => {
    setAckBusy(id);
    try {
      const updated = await post<AlertDto>(`/alerts/${encodeURIComponent(id)}/ack`);
      setData((prev) =>
        prev
          ? {
              ...prev,
              alerts: prev.alerts.map((a) => (a.id === id ? updated : a)),
              kpis: {
                ...prev.kpis,
                activeAlerts: Math.max(0, prev.kpis.activeAlerts - (updated.status !== 'active' ? 1 : 0)),
              },
            }
          : prev,
      );
      toast.success('告警已确认');
    } catch (err) {
      toast.error('确认告警失败', errMsg(err));
    } finally {
      setAckBusy(null);
    }
  };

  const protocols = useMemo(() => {
    const entries = Object.entries(data?.protocolDistribution || {})
      .map(([k, v]) => ({ name: k, value: Number(v) || 0 }))
      .filter((e) => e.value > 0)
      .sort((a, b) => b.value - a.value);
    const total = entries.reduce((s, e) => s + e.value, 0);
    return { entries, total };
  }, [data?.protocolDistribution]);

  if (loading && !data) {
    return (
      <div className="page-stack">
        <SkeletonRows rows={1} height={86} />
        <div className="kpi-grid">
          {Array.from({ length: 5 }, (_, i) => <SkeletonRows key={i} rows={1} height={138} />)}
        </div>
        <SkeletonRows rows={2} height={320} />
      </div>
    );
  }

  const k = data?.kpis;
  const kpis = k || {
    totalNodes: 0, onlineNodes: 0, offlineNodes: 0, degradedNodes: 0, frpsCount: 0, frpcCount: 0,
    onlineProxies: 0, totalProxies: 0, onlineClients: 0, totalClients: 0, activeConns: 0,
    rateIn: 0, rateOut: 0, totalTrafficIn: 0, totalTrafficOut: 0, activeJobs: 0, activeAlerts: 0,
  };
  const proxyPct = kpis.totalProxies > 0 ? Math.round((kpis.onlineProxies / kpis.totalProxies) * 100) : 100;
  const clientPct = kpis.totalClients > 0 ? Math.round((kpis.onlineClients / kpis.totalClients) * 100) : 100;
  const chart = data?.chart || [];
  const customGroupCount = (data?.clusters || []).filter((c) => !c.cluster.isDefault).length;

  // Donut calculations
  const donutR = 54;
  const donutC = 2 * Math.PI * donutR;
  let offsetAcc = 0;
  const donutSegments = protocols.entries.map((e, idx) => {
    const frac = protocols.total > 0 ? e.value / protocols.total : 0;
    const seg = { ...e, color: PROTO_COLORS[idx % PROTO_COLORS.length], dash: `${frac * donutC} ${donutC}`, offset: -offsetAcc * donutC };
    offsetAcc += frac;
    return seg;
  });

  return (
    <div className="page-stack page-enter">
      <div className="overview-hero">
        <div>
          <div className="eyebrow mono text-teal">GLOBAL FABRIC STATUS</div>
          <h1 className="page-title hero-title">全局隧道态势</h1>
          <p className="page-subtitle">
            最后同步 <span className="mono text-secondary">{formatClock(data?.generatedAt || new Date())}</span>
            {customGroupCount > 0 && (
              <>
                <span className="sep-dot">·</span><strong className="mono text-secondary">{customGroupCount}</strong> 个自定义分组
              </>
            )}
            <span className="sep-dot">·</span><strong className="mono text-secondary">{kpis.totalNodes}</strong> 个接入端点
          </p>
        </div>
        <div className="flex items-center gap-10 flex-wrap">
          <div className="range-switch">
            {[{ h: 1, label: '近 1 小时' }, { h: 6, label: '近 6 小时' }, { h: 24, label: '近 24 小时' }].map((r) => (
              <button key={r.h} type="button" className={`range-btn${hours === r.h ? ' active' : ''}`} onClick={() => setHours(r.h)}>
                {r.label}
              </button>
            ))}
          </div>
          <button type="button" className="btn btn-outline" onClick={() => void load(true)} disabled={refreshing}>
            <RefreshCw size={15} className={refreshing ? 'spin' : ''} /> 刷新
          </button>
          <button type="button" className="btn btn-primary" onClick={() => navigate('/batch')}>
            <Play size={14} /> 发起批量任务
          </button>
        </div>
      </div>

      {error && (
        <div className="inline-alert inline-alert-error flex items-center justify-between">
          <span>数据同步异常：{error}</span>
          <button type="button" className="btn btn-outline btn-xs" onClick={() => void load()}>重试</button>
        </div>
      )}

      <div className="kpi-grid">
        <div className="kpi-card accent-teal">
          <div className="kpi-head">
            <span className="kpi-label">纳管节点</span>
            <Server size={16} className="text-teal" />
          </div>
          <div className="kpi-body-row">
            <div className="kpi-value mono">{formatNumber(kpis.totalNodes)}</div>
          </div>
          <div className="kpi-compose-bar" title="状态构成">
            {kpis.totalNodes > 0 ? (
              <>
                <span style={{ flex: kpis.onlineNodes, background: '#35d6c1' }} />
                <span style={{ flex: kpis.degradedNodes, background: '#ffb454' }} />
                <span style={{ flex: kpis.offlineNodes, background: '#ff647c' }} />
              </>
            ) : (
              <span style={{ flex: 1, background: 'var(--border)' }} />
            )}
          </div>
          <div className="kpi-sub-stats">
            <span className="text-teal">在线 {kpis.onlineNodes}</span>
            <span className="text-amber">降级 {kpis.degradedNodes}</span>
            <span className="text-danger">离线 {kpis.offlineNodes}</span>
          </div>
          <div className="kpi-foot-note mono">frps {kpis.frpsCount} · frpc {kpis.frpcCount}</div>
        </div>

        <div className="kpi-card accent-blue">
          <div className="kpi-head">
            <span className="kpi-label">在线隧道</span>
            <Boxes size={16} className="text-info" />
          </div>
          <div className="kpi-value mono">
            {formatNumber(kpis.onlineProxies)}
            <span className="kpi-denom"> / {formatNumber(kpis.totalProxies)}</span>
          </div>
          <div className="kpi-progress-row">
            <ProgressBar value={proxyPct} status={proxyPct >= 95 ? 'teal' : proxyPct >= 80 ? 'amber' : 'red'} />
            <span className="mono text-xs text-secondary">{proxyPct}%</span>
          </div>
          <div className="kpi-foot-note">代理隧道实时可用率</div>
        </div>

        <div className="kpi-card accent-teal-soft">
          <div className="kpi-head">
            <span className="kpi-label">实时吞吐</span>
            <Zap size={16} className="text-teal" />
          </div>
          <div className="kpi-rate-lines mono">
            <div className="kpi-rate-line">
              <span className="kpi-rate-tag in"><ArrowDownRight size={14} /> IN</span>
              <span className="kpi-rate-val text-teal">{formatBps(kpis.rateIn)}</span>
            </div>
            <div className="kpi-rate-line">
              <span className="kpi-rate-tag out"><ArrowUpRight size={14} /> OUT</span>
              <span className="kpi-rate-val text-info">{formatBps(kpis.rateOut)}</span>
            </div>
          </div>
          <div className="kpi-foot-note mono">累计 ↓ {formatBytes(kpis.totalTrafficIn)} · ↑ {formatBytes(kpis.totalTrafficOut)}</div>
        </div>

        <div className="kpi-card accent-amber">
          <div className="kpi-head">
            <span className="kpi-label">活跃连接与客户端</span>
            <Activity size={16} className="text-amber" />
          </div>
          <div className="kpi-value mono">{formatNumber(kpis.activeConns)}</div>
          <div className="kpi-sub-line">在线客户端 <strong className="mono text-primary">{formatNumber(kpis.onlineClients)}</strong> / {formatNumber(kpis.totalClients)}</div>
          <div className="kpi-progress-row">
            <ProgressBar value={clientPct} status="amber" height={4} />
            <span className="mono text-xs text-muted">{clientPct}%</span>
          </div>
        </div>

        <div className="kpi-card accent-red">
          <div className="kpi-head">
            <span className="kpi-label">作业与告警</span>
            <AlertTriangle size={16} className={kpis.activeAlerts > 0 ? 'text-danger' : 'text-muted'} />
          </div>
          <div className="kpi-split-two">
            <button type="button" className="kpi-mini-block clickable" onClick={() => navigate('/batch?tab=jobs')}>
              <span className="kpi-split-num mono text-info">{kpis.activeJobs}</span>
              <span className="kpi-split-label">进行中批量</span>
            </button>
            <button type="button" className="kpi-mini-block clickable" onClick={() => document.getElementById('overview-alerts')?.scrollIntoView({ behavior: 'smooth' })}>
              <span className={`kpi-split-num mono ${kpis.activeAlerts > 0 ? 'text-danger' : 'text-muted'}`}>{kpis.activeAlerts}</span>
              <span className="kpi-split-label">活动告警</span>
            </button>
          </div>
          <div className="kpi-foot-note">点击指标快速定位处理</div>
        </div>
      </div>

      <div className="overview-mid-grid">
        <div className="panel-card chart-panel">
          <div className="panel-card-head">
            <div>
              <div className="panel-card-title">流量吞吐趋势</div>
              <div className="panel-card-sub">全部节点聚合入向 / 出向带宽速率</div>
            </div>
            <div className="chart-legend">
              <span className="legend-item"><span className="legend-dot" style={{ background: '#35d6c1' }} /> 入向速率</span>
              <span className="legend-item"><span className="legend-dot" style={{ background: '#62a8ff' }} /> 出向速率</span>
            </div>
          </div>
          <div className="chart-fixed-box" style={{ height: 300, width: '100%' }}>
            {chart.length === 0 ? (
              <EmptyState compact icon={<Activity size={24} />} title="该时间范围内暂无采样点" description="后台指标轮询运行后将自动绘制趋势曲线" />
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={chart} margin={{ top: 12, right: 16, left: 4, bottom: 4 }}>
                  <defs>
                    <linearGradient id="ovGradIn" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#35d6c1" stopOpacity={0.34} />
                      <stop offset="100%" stopColor="#35d6c1" stopOpacity={0.01} />
                    </linearGradient>
                    <linearGradient id="ovGradOut" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#62a8ff" stopOpacity={0.28} />
                      <stop offset="100%" stopColor="#62a8ff" stopOpacity={0.01} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid stroke="var(--border)" strokeDasharray="3 4" vertical={false} />
                  <XAxis
                    dataKey="ts"
                    tickFormatter={(v) => formatChartTime(String(v), hours)}
                    tick={{ fill: 'var(--text-muted)', fontSize: 11 }}
                    minTickGap={42}
                    tickLine={false}
                    axisLine={{ stroke: 'var(--border)' }}
                  />
                  <YAxis
                    tickFormatter={(v) => formatBytes(Number(v))}
                    tick={{ fill: 'var(--text-muted)', fontSize: 11 }}
                    tickLine={false}
                    axisLine={false}
                    width={78}
                  />
                  <Tooltip
                    cursor={{ stroke: 'var(--border-strong)', strokeDasharray: '4 4' }}
                    content={({ active, payload, label }) => {
                      if (!active || !payload || !payload.length) return null;
                      return (
                        <div className="chart-tooltip">
                          <div className="chart-tooltip-time mono"><Clock size={11} /> {formatTime(String(label))}</div>
                          <div className="chart-tooltip-row">
                            <span className="legend-dot" style={{ background: '#35d6c1' }} />
                            <span className="text-secondary">入向速率</span>
                            <strong className="mono text-teal ml-auto">{formatBps(Number(payload[0]?.value || 0))}</strong>
                          </div>
                          <div className="chart-tooltip-row">
                            <span className="legend-dot" style={{ background: '#62a8ff' }} />
                            <span className="text-secondary">出向速率</span>
                            <strong className="mono text-info ml-auto">{formatBps(Number(payload[1]?.value ?? payload[0]?.value ?? 0))}</strong>
                          </div>
                        </div>
                      );
                    }}
                  />
                  <Area type="monotone" dataKey="rateIn" stroke="#35d6c1" strokeWidth={2.2} fill="url(#ovGradIn)" dot={chart.length < 6 ? { r: 3, fill: '#35d6c1' } : false} isAnimationActive={false} />
                  <Area type="monotone" dataKey="rateOut" stroke="#62a8ff" strokeWidth={2} fill="url(#ovGradOut)" dot={chart.length < 6 ? { r: 3, fill: '#62a8ff' } : false} isAnimationActive={false} />
                </AreaChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>

        <div className="panel-card">
          <div className="panel-card-head">
            <div>
              <div className="panel-card-title">代理协议分布</div>
              <div className="panel-card-sub">按 frps 聚合的隧道协议构成</div>
            </div>
          </div>
          {protocols.entries.length === 0 ? (
            <EmptyState compact icon={<Boxes size={24} />} title="暂无协议统计数据" />
          ) : (
            <div className="proto-dist-layout">
              <div className="proto-bars">
                {protocols.entries.slice(0, 6).map((p, idx) => {
                  const pct = protocols.total ? (p.value / protocols.total) * 100 : 0;
                  return (
                    <div key={p.name} className="proto-bar-item">
                      <div className="proto-bar-head">
                        <span className="proto-name mono">
                          <span className="legend-dot" style={{ background: PROTO_COLORS[idx % PROTO_COLORS.length] }} /> {p.name}
                        </span>
                        <span className="mono text-xs text-secondary">{p.value} <span className="text-muted">({Math.round(pct)}%)</span></span>
                      </div>
                      <div className="proto-bar-track">
                        <div className="proto-bar-fill" style={{ width: `${Math.max(pct, 2)}%`, background: PROTO_COLORS[idx % PROTO_COLORS.length] }} />
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className="proto-donut-wrap">
                <svg width="156" height="156" viewBox="0 0 156 156">
                  <circle cx="78" cy="78" r={donutR} fill="none" stroke="var(--border)" strokeWidth="18" opacity={0.5} />
                  {donutSegments.map((s) => (
                    <circle
                      key={s.name}
                      cx="78"
                      cy="78"
                      r={donutR}
                      fill="none"
                      stroke={s.color}
                      strokeWidth="18"
                      strokeDasharray={s.dash}
                      strokeDashoffset={s.offset}
                      transform="rotate(-90 78 78)"
                    />
                  ))}
                </svg>
                <div className="proto-donut-center">
                  <div className="proto-donut-num mono">{formatNumber(protocols.total)}</div>
                  <div className="proto-donut-label">条隧道</div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="section-head-row">
        <div>
          <h2 className="section-title">资源池与分组</h2>
          <span className="section-sub">所有节点默认统一归入默认资源池；也可按可选分组查看节点与隧道健康度</span>
        </div>
        <Badge variant="outline">{data?.clusters.length || 1} 个分组</Badge>
      </div>

      {!data || data.clusters.length === 0 ? (
        <div className="panel-card"><EmptyState compact title="暂无节点" action={<button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/nodes')}>前往接入节点</button>} /></div>
      ) : (
        <div className="cluster-health-grid">
          {data.clusters.map(({ cluster, rateIn, rateOut, proxyOnline, proxyTotal, healthScore }) => (
            <div key={cluster.id} className="panel-card cluster-health-card" style={{ ['--cluster-accent' as string]: cluster.color || '#35d6c1' }}>
              <div className="cluster-card-top">
                <div className="cluster-card-title-wrap">
                  <span className="cluster-color-bar" style={{ background: cluster.color || '#35d6c1' }} />
                  <div>
                    <div className="cluster-card-name">{cluster.name}</div>
                    <div className="cluster-card-region">{cluster.isDefault ? '未指定分组的节点统一归入此处' : (cluster.description || '自定义分组')}</div>
                  </div>
                </div>
                <div className="flex items-center gap-10">
                  <Badge variant={cluster.isDefault ? 'blue' : 'outline'}>{cluster.isDefault ? '默认池' : '分组'}</Badge>
                  <ScoreRing score={healthScore} />
                </div>
              </div>

              <div className="cluster-mini-metrics">
                <div className="cmm-item">
                  <span className="cmm-label">节点</span>
                  <span className="cmm-val mono"><span className="text-teal">{cluster.onlineCount}</span>/{cluster.nodeCount}</span>
                </div>
                <div className="cmm-item">
                  <span className="cmm-label">frps</span>
                  <span className="cmm-val mono">{cluster.frpsCount}</span>
                </div>
                <div className="cmm-item">
                  <span className="cmm-label">frpc</span>
                  <span className="cmm-val mono">{cluster.frpcCount}</span>
                </div>
                <div className="cmm-item">
                  <span className="cmm-label">隧道</span>
                  <span className="cmm-val mono"><span className="text-teal">{proxyOnline}</span>/{proxyTotal}</span>
                </div>
              </div>

              <div className="cluster-card-bottom">
                <div className="cluster-rates mono">
                  <span className="text-teal flex items-center gap-2"><ArrowDownRight size={13} />{formatBps(rateIn)}</span>
                  <span className="text-info flex items-center gap-2"><ArrowUpRight size={13} />{formatBps(rateOut)}</span>
                </div>
                <div className="cluster-links">
                  <button type="button" className="link-btn" onClick={() => navigate(`/topology?cluster=${encodeURIComponent(cluster.id)}`)}>查看拓扑</button>
                  <span className="text-muted">·</span>
                  <button type="button" className="link-btn" onClick={() => navigate(`/nodes?clusterId=${encodeURIComponent(cluster.id)}`)}>查看节点</button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="overview-bottom-grid">
        <div className="panel-card" id="overview-alerts">
          <div className="panel-card-head">
            <div className="flex items-center gap-8">
              <AlertTriangle size={16} className="text-amber" />
              <span className="panel-card-title">活动告警</span>
              {(data?.alerts.length || 0) > 0 && <Badge variant="amber">{data?.alerts.filter((a) => a.status === 'active').length || 0}</Badge>}
            </div>
          </div>
          {!data || data.alerts.length === 0 ? (
            <EmptyState compact icon={<CheckCircle2 size={26} className="text-teal" />} title="一切运行平稳" description="当前没有待处理的活动告警" />
          ) : (
            <div className="feed-list">
              {data.alerts.slice(0, 6).map((a) => (
                <div key={a.id} className="feed-item">
                  <StatusDot status={a.severity === 'critical' ? 'offline' : a.severity === 'warning' ? 'degraded' : 'unknown'} />
                  <div className="feed-body">
                    <div className="feed-title-row">
                      <span className="feed-title">{a.title}</span>
                      {a.status === 'acked' && <Badge variant="outline">已确认</Badge>}
                      <span className="feed-time mono">{timeAgo(a.createdAt)}</span>
                    </div>
                    <div className="feed-desc">{a.message}</div>
                    <div className="feed-meta">
                      {a.nodeId ? (
                        <button type="button" className="link-btn text-xs" onClick={() => navigate(`/nodes?open=${encodeURIComponent(a.nodeId!)}`)}>
                          {a.nodeName || a.nodeId}
                        </button>
                      ) : (
                        <span className="text-xs text-muted">系统级告警</span>
                      )}
                      {a.status === 'active' && hasRole('operator') && (
                        <button type="button" className="btn btn-outline btn-xs" disabled={ackBusy === a.id} onClick={() => void ackAlert(a.id)}>
                          确认告警
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="panel-card">
          <div className="panel-card-head">
            <div className="flex items-center gap-8">
              <Workflow size={16} className="text-info" />
              <span className="panel-card-title">最近批量作业</span>
            </div>
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => navigate('/batch?tab=jobs')}>
              全部作业 <ChevronRight size={13} />
            </button>
          </div>
          {!data || data.recentJobs.length === 0 ? (
            <EmptyState compact icon={<Network size={24} />} title="尚未执行批量作业" action={<button type="button" className="btn btn-outline btn-sm" onClick={() => navigate('/batch')}>发起第一个任务</button>} />
          ) : (
            <div className="job-feed-list">
              {data.recentJobs.slice(0, 6).map((j) => {
                const meta = jobStatusMeta(j.status);
                return (
                  <div key={j.id} className="job-feed-item clickable-row" onClick={() => navigate(`/batch?job=${encodeURIComponent(j.id)}`)}>
                    <div className="job-feed-main">
                      <div className="job-feed-name">{j.name || actionLabel(j.action)}</div>
                      <div className="job-feed-sub mono">{actionLabel(j.action)} · {timeAgo(j.createdAt)}</div>
                    </div>
                    <div className="job-feed-right">
                      <div className="flex items-center gap-8 justify-end">
                        <Badge variant={meta.variant}>{meta.label}</Badge>
                        <span className="mono text-xs text-muted">{j.succeeded}/{j.total}</span>
                      </div>
                      <div className="job-feed-bar">
                        <ProgressBar
                          value={j.progress}
                          status={j.status === 'failed' || j.status === 'partial' ? 'amber' : j.status === 'dry_run' ? 'blue' : 'teal'}
                          height={4}
                          animated={j.status === 'running'}
                        />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
      {refreshing && !loading && <div className="sr-only">后台同步中</div>}
    </div>
  );
}
