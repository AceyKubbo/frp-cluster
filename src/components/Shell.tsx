import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import {
  LayoutDashboard,
  Network,
  Server,
  Workflow,
  History,
  Settings,
  Search,
  Sun,
  Moon,
  Bell,
  Plus,
  Menu,
  LogOut,
  X,
  Command,
  AlertTriangle,
  Info,
  Radio,
  ArrowRight,
  RefreshCw,
} from 'lucide-react';
import type { AlertDto, BatchJobDto, NodeDto, SettingsDto } from '../../shared/types';
import { get, post, subscribeEvents, debounce } from '../api/client';
import { BrandLogo } from './BrandLogo';
import { Badge, Modal, StatusDot } from './ui';
import { useAuth, useTheme, useToast, useUI } from '../context/AppContext';
import { errMsg, roleLabel, timeAgo } from '../utils/format';
import { GlobalOverlays } from './GlobalOverlays';

interface NavEntry {
  to: string;
  label: string;
  title: string;
  eyebrow: string;
  icon: React.ReactNode;
  group: string;
  keywords?: string;
}

const NAV_ITEMS: NavEntry[] = [
  { to: '/overview', label: '总览', title: '全局态势', eyebrow: 'OVERVIEW', icon: <LayoutDashboard size={17} />, group: '监控中心', keywords: 'overview 总览 全局 dashboard' },
  { to: '/topology', label: '网络拓扑', title: '网络拓扑', eyebrow: 'TOPOLOGY', icon: <Network size={17} />, group: '监控中心', keywords: 'topology 拓扑 链路 图' },
  { to: '/nodes', label: '节点管理', title: '节点管理', eyebrow: 'NODE FLEET', icon: <Server size={17} />, group: '资源管理', keywords: 'nodes 节点 frps frpc 接入' },
  { to: '/batch', label: '批量作业', title: '批量编排', eyebrow: 'BATCH ORCHESTRATION', icon: <Workflow size={17} />, group: '运维编排', keywords: 'batch 批量 编排 任务' },
  { to: '/audit', label: '审计日志', title: '审计日志', eyebrow: 'AUDIT TRAIL', icon: <History size={17} />, group: '运维编排', keywords: 'audit 审计 日志 留痕' },
  { to: '/settings', label: '系统设置', title: '系统设置', eyebrow: 'SYSTEM CONFIG', icon: <Settings size={17} />, group: '系统', keywords: 'settings 设置 用户 权限 沙箱 接入 导入 导出 密码' },
];

const GROUPS = ['监控中心', '资源管理', '运维编排', '系统'];

export function Shell() {
  const { user, logout, hasRole } = useAuth();
  const { theme, toggle } = useTheme();
  const toast = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const { openNodeForm, openNodeDetail, sseStatus, nodesVersion, bumpNodesVersion } = useUI();

  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [nodeCount, setNodeCount] = useState<number | null>(null);
  const [hasRunningJobs, setHasRunningJobs] = useState(false);
  const [alerts, setAlerts] = useState<AlertDto[]>([]);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const [alertsFilter, setAlertsFilter] = useState<'active' | 'all'>('active');
  const [ackBusyId, setAckBusyId] = useState<string | null>(null);

  const [cmdOpen, setCmdOpen] = useState(false);
  const [cmdQuery, setCmdQuery] = useState('');
  const [cmdIndex, setCmdIndex] = useState(0);
  const [allNodes, setAllNodes] = useState<NodeDto[]>([]);
  const nodesFetchedAt = useRef(0);

  const [demoBanner, setDemoBanner] = useState(false);
  const [dismissedDemo, setDismissedDemo] = useState(() => {
    try {
      return localStorage.getItem('frpcluster-demo-banner-dismissed') === '1';
    } catch {
      return false;
    }
  });

  const alertsBoxRef = useRef<HTMLDivElement | null>(null);

  const currentNav = useMemo(() => {
    return NAV_ITEMS.find((n) => location.pathname.startsWith(n.to)) || NAV_ITEMS[0];
  }, [location.pathname]);

  const isTopology = location.pathname.startsWith('/topology');

  useEffect(() => {
    setMobileNavOpen(false);
  }, [location.pathname]);

  // Load settings for demo banner
  useEffect(() => {
    get<SettingsDto>('/settings')
      .then((s) => {
        if (s && s.demoEnabled !== false) setDemoBanner(true);
        else setDemoBanner(false);
      })
      .catch(() => {
        setDemoBanner(false);
      });
  }, []);

  const showDemoBanner = demoBanner && !dismissedDemo;

  // Sidebar badges (nodes count, running jobs) + SSE refresh
  const refreshSidebarMeta = useCallback(() => {
    get<NodeDto[]>('/nodes')
      .then((list) => setNodeCount(list.length))
      .catch(() => {});
    get<BatchJobDto[]>('/batch/jobs', { limit: 20 })
      .then((jobs) => setHasRunningJobs(jobs.some((j) => j.status === 'running' || j.status === 'queued')))
      .catch(() => {});
  }, []);

  const refreshAlerts = useCallback(() => {
    get<AlertDto[]>('/alerts', { status: '' })
      .then((list) => setAlerts(Array.isArray(list) ? list : []))
      .catch(() => {});
  }, []);

  useEffect(() => {
    refreshSidebarMeta();
    refreshAlerts();
    const d = debounce((type: string) => {
      if (type === 'nodes' || type === 'batch') refreshSidebarMeta();
      if (type === 'alerts' || type === 'overview' || type === 'nodes') refreshAlerts();
    }, 1200);
    const unsub = subscribeEvents((type) => d(type));
    const interval = window.setInterval(refreshAlerts, 30000);
    return () => {
      d.cancel();
      unsub();
      window.clearInterval(interval);
    };
  }, [refreshSidebarMeta, refreshAlerts]);

  useEffect(() => {
    refreshSidebarMeta();
  }, [nodesVersion, refreshSidebarMeta]);

  // Close alert dropdown on outside click
  useEffect(() => {
    if (!alertsOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (alertsBoxRef.current && !alertsBoxRef.current.contains(e.target as Node)) {
        setAlertsOpen(false);
      }
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [alertsOpen]);

  // Cmd/Ctrl K global shortcut
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((prev) => !prev);
        setCmdQuery('');
        setCmdIndex(0);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (!cmdOpen) return;
    if (Date.now() - nodesFetchedAt.current > 15000) {
      get<NodeDto[]>('/nodes')
        .then((list) => {
          setAllNodes(list);
          nodesFetchedAt.current = Date.now();
        })
        .catch(() => {});
    }
  }, [cmdOpen]);

  const cmdResults = useMemo(() => {
    const q = cmdQuery.trim().toLowerCase();
    const pages = NAV_ITEMS.filter((p) => !q || `${p.title} ${p.label} ${p.keywords || ''}`.toLowerCase().includes(q)).map((p) => ({
      kind: 'page' as const,
      key: `page-${p.to}`,
      title: p.title,
      sub: p.to,
      icon: p.icon,
      to: p.to,
    }));
    const nodes = (q
      ? allNodes.filter((n) => `${n.name} ${n.endpoint} ${n.clientId} ${n.tags.join(' ')} ${n.clusterName}`.toLowerCase().includes(q))
      : allNodes.slice(0, 5)
    )
      .slice(0, 12)
      .map((n) => ({
        kind: 'node' as const,
        key: `node-${n.id}`,
        title: n.name,
        sub: `${n.kind} · ${n.endpoint} · ${n.clusterName}`,
        node: n,
      }));
    return [...pages, ...nodes];
  }, [cmdQuery, allNodes]);

  const runCmdItem = useCallback(
    (idx: number) => {
      const item = cmdResults[idx];
      if (!item) return;
      setCmdOpen(false);
      setCmdQuery('');
      if (item.kind === 'page') {
        navigate(item.to);
      } else {
        navigate(`/nodes?q=${encodeURIComponent(item.node.name)}&open=${encodeURIComponent(item.node.id)}`);
      }
    },
    [cmdResults, navigate],
  );

  const ackAlert = async (id: string) => {
    setAckBusyId(id);
    try {
      const updated = await post<AlertDto>(`/alerts/${encodeURIComponent(id)}/ack`);
      setAlerts((prev) => prev.map((a) => (a.id === id ? updated : a)));
      toast.success('告警已确认');
      refreshSidebarMeta();
    } catch (err) {
      toast.error('确认告警失败', errMsg(err));
    } finally {
      setAckBusyId(null);
    }
  };

  const activeAlerts = useMemo(() => alerts.filter((a) => a.status === 'active'), [alerts]);
  const dropdownAlerts = useMemo(() => {
    const base = alertsFilter === 'active' ? activeAlerts : alerts.filter((a) => a.status !== 'resolved');
    return base.slice(0, 8);
  }, [alerts, activeAlerts, alertsFilter]);

  const dismissBanner = () => {
    setDismissedDemo(true);
    try {
      localStorage.setItem('frpcluster-demo-banner-dismissed', '1');
    } catch {
      // ignore
    }
  };

  const renderNavItem = (item: NavEntry) => (
    <NavLink
      key={item.to}
      to={item.to}
      className={({ isActive }) => `nav-item${isActive ? ' active' : ''}`}
    >
      <span className="nav-icon">{item.icon}</span>
      <span className="nav-label">{item.label}</span>
      {item.to === '/nodes' && nodeCount !== null && <span className="nav-badge mono">{nodeCount}</span>}
      {item.to === '/batch' && hasRunningJobs && <span className="nav-live-dot" title="有正在执行的批量任务" />}
    </NavLink>
  );

  return (
    <div
      className="shell"
      style={{ ['--demo-banner-h' as string]: showDemoBanner ? '32px' : '0px' }}
    >
      {mobileNavOpen && <div className="sidebar-mask" onClick={() => setMobileNavOpen(false)} />}

      <aside className={`sidebar${mobileNavOpen ? ' open' : ''}`}>
        <div className="sidebar-brand">
          <BrandLogo size={32} />
          <div className="sidebar-brand-text">
            <div className="sidebar-brand-name">FrpCluster</div>
            <div className="sidebar-brand-sub mono">FRP CONTROL PLANE</div>
          </div>
          <button type="button" className="btn-icon btn-ghost sidebar-close-mobile" onClick={() => setMobileNavOpen(false)} aria-label="关闭菜单">
            <X size={18} />
          </button>
        </div>

        <nav className="sidebar-nav">
          {GROUPS.map((g) => {
            const items = NAV_ITEMS.filter((n) => n.group === g);
            return (
              <div key={g} className="nav-group">
                <div className="nav-group-title">{g}</div>
                {items.map(renderNavItem)}
              </div>
            );
          })}
        </nav>

        <div className="sidebar-bottom">
          <div className="sse-card">
            <div className="sse-card-row">
              <span className="flex items-center gap-6">
                <Radio size={13} className={sseStatus === 'online' ? 'text-teal' : 'text-amber'} />
                <span>实时事件通道</span>
              </span>
              <span className={`sse-state ${sseStatus === 'online' ? 'online' : 'connecting'}`}>
                <StatusDot status={sseStatus === 'online' ? 'online' : 'degraded'} size={6} />
                {sseStatus === 'online' ? '实时同步' : '连接中'}
              </span>
            </div>
            <div className="sse-card-foot">
              <span>权限角色</span>
              <Badge variant={user?.role === 'admin' ? 'amber' : user?.role === 'operator' ? 'teal' : 'neutral'}>
                {roleLabel(user?.role)}
              </Badge>
            </div>
          </div>

          <div className="user-card">
            <div className="user-avatar">{(user?.displayName || user?.username || 'A').slice(0, 1).toUpperCase()}</div>
            <div className="user-meta">
              <div className="user-name">{user?.displayName || user?.username}</div>
              <div className="user-role">{user?.username} · {roleLabel(user?.role)}</div>
            </div>
            <button
              type="button"
              className="btn-icon btn-ghost logout-btn"
              title="退出登录"
              onClick={async () => {
                await logout();
                toast.info('已安全退出');
              }}
            >
              <LogOut size={16} />
            </button>
          </div>
        </div>
      </aside>

      <div className="shell-main">
        <header className="topbar">
          <div className="topbar-left">
            <button type="button" className="btn-icon btn-ghost mobile-menu-btn" onClick={() => setMobileNavOpen(true)} aria-label="打开导航">
              <Menu size={20} />
            </button>
            <div className="topbar-title-wrap">
              <div className="topbar-eyebrow mono">{currentNav.eyebrow} / FRPCLUSTER</div>
              <div className="topbar-title">{currentNav.title}</div>
            </div>
          </div>

          <div className="topbar-right">
            <button type="button" className="topbar-search-btn" onClick={() => { setCmdOpen(true); setCmdQuery(''); setCmdIndex(0); }}>
              <Search size={14} />
              <span className="topbar-search-placeholder">搜索节点或跳转…</span>
              <kbd className="kbd-hint mono">Ctrl K</kbd>
            </button>

            <button type="button" className="btn-icon btn-outline topbar-icon-btn" onClick={toggle} title={theme === 'dark' ? '切换为浅色主题' : '切换为深色主题'}>
              {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            </button>

            <div className="alerts-bell-wrap" ref={alertsBoxRef}>
              <button
                type="button"
                className={`btn-icon btn-outline topbar-icon-btn${alertsOpen ? ' active' : ''}`}
                title="告警通知"
                onClick={() => {
                  setAlertsOpen((v) => !v);
                  if (!alertsOpen) refreshAlerts();
                }}
              >
                <Bell size={16} />
                {activeAlerts.length > 0 && (
                  <span className="alerts-count-badge mono">{activeAlerts.length > 99 ? '99+' : activeAlerts.length}</span>
                )}
              </button>

              {alertsOpen && (
                <div className="alerts-dropdown">
                  <div className="alerts-dropdown-head">
                    <div className="font-semibold">活动告警</div>
                    <div className="flex items-center gap-8">
                      <div className="mini-segmented">
                        <button type="button" className={alertsFilter === 'active' ? 'active' : ''} onClick={() => setAlertsFilter('active')}>活动 {activeAlerts.length}</button>
                        <button type="button" className={alertsFilter === 'all' ? 'active' : ''} onClick={() => setAlertsFilter('all')}>最近</button>
                      </div>
                      <button type="button" className="btn-icon btn-ghost btn-xs" title="刷新" onClick={refreshAlerts}>
                        <RefreshCw size={13} />
                      </button>
                    </div>
                  </div>
                  <div className="alerts-dropdown-list">
                    {dropdownAlerts.length === 0 ? (
                      <div className="alerts-empty">当前无活动告警，运行平稳</div>
                    ) : (
                      dropdownAlerts.map((a) => (
                        <div key={a.id} className={`alert-pop-item severity-${a.severity}`}>
                          <div className="alert-pop-icon">
                            {a.severity === 'info' ? <Info size={15} /> : <AlertTriangle size={15} />}
                          </div>
                          <div className="alert-pop-body">
                            <div className="alert-pop-title-row">
                              <span className="alert-pop-title">{a.title}</span>
                              <span className="text-xs text-muted mono">{timeAgo(a.createdAt)}</span>
                            </div>
                            <div className="alert-pop-msg">{a.message}</div>
                            <div className="alert-pop-foot">
                              <span className="text-xs text-muted">{a.nodeName || '全局'}</span>
                              <div className="flex items-center gap-8">
                                {a.status === 'acked' && <Badge variant="outline">已确认</Badge>}
                                {a.status === 'active' && hasRole('operator') && (
                                  <button
                                    type="button"
                                    className="btn btn-outline btn-xs"
                                    disabled={ackBusyId === a.id}
                                    onClick={() => void ackAlert(a.id)}
                                  >
                                    确认
                                  </button>
                                )}
                                {a.nodeId && (
                                  <button
                                    type="button"
                                    className="btn btn-ghost btn-xs"
                                    onClick={() => {
                                      setAlertsOpen(false);
                                      openNodeDetail(a.nodeId!);
                                    }}
                                  >
                                    节点
                                  </button>
                                )}
                              </div>
                            </div>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                  <div className="alerts-dropdown-foot">
                    <button type="button" className="btn btn-ghost btn-sm w-full justify-between" onClick={() => { setAlertsOpen(false); navigate('/overview'); }}>
                      查看全部与运行概况 <ArrowRight size={14} />
                    </button>
                  </div>
                </div>
              )}
            </div>

            {hasRole('operator') && (
              <button type="button" className="btn btn-primary topbar-cta" onClick={() => openNodeForm()}>
                <Plus size={15} />
                <span>接入节点</span>
              </button>
            )}
          </div>
        </header>

        {showDemoBanner && (
          <div className="demo-banner">
            <div className="demo-banner-text">
              <span className="demo-banner-badge mono">DEMO</span>
              <span className="demo-banner-desc">
                演示沙箱正在运行 — 当前内置多分组模拟节点，可直接体验拓扑、批量编排与配置下发；接入真实第三方节点无需改造。
              </span>
            </div>
            <div className="demo-banner-actions">
              <button type="button" className="demo-banner-link" onClick={() => navigate('/topology')}>探索网络拓扑</button>
              <span className="demo-banner-sep">·</span>
              <button type="button" className="demo-banner-link" onClick={() => navigate('/settings')}>管理演示数据</button>
              <button type="button" className="demo-banner-dismiss" onClick={dismissBanner}>知道了</button>
            </div>
          </div>
        )}

        <main className={`main-content${isTopology ? ' full-bleed' : ''}`}>
          <Outlet />
        </main>
      </div>

      <GlobalOverlays />

      {cmdOpen && (
        <Modal
          title={
            <span className="flex items-center gap-8">
              <Command size={16} className="text-teal" /> 快速跳转与节点搜索
            </span>
          }
          onClose={() => setCmdOpen(false)}
          width={600}
          className="command-backdrop"
          footer={
            <div className="command-footer-hints mono text-xs text-muted">
              <span>↑↓ 选择</span><span>Enter 打开</span><span>Esc 关闭</span>
            </div>
          }
        >
          <div className="command-input-wrap">
            <Search size={16} className="text-teal" />
            <input
              className="command-input"
              value={cmdQuery}
              autoFocus
              placeholder="搜索页面、节点名称、IP、endpoint、clientId 或标签…"
              onChange={(e) => {
                setCmdQuery(e.target.value);
                setCmdIndex(0);
              }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setCmdIndex((i) => (cmdResults.length ? (i + 1) % cmdResults.length : 0));
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setCmdIndex((i) => (cmdResults.length ? (i - 1 + cmdResults.length) % cmdResults.length : 0));
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  runCmdItem(cmdIndex);
                }
              }}
            />
          </div>
          <div className="command-list">
            {cmdResults.length === 0 ? (
              <div className="command-empty">未找到匹配的页面或节点</div>
            ) : (
              cmdResults.map((item, idx) => (
                <button
                  key={item.key}
                  type="button"
                  className={`command-item${idx === cmdIndex ? ' active' : ''}`}
                  onMouseEnter={() => setCmdIndex(idx)}
                  onClick={() => runCmdItem(idx)}
                >
                  {item.kind === 'page' ? (
                    <span className="command-item-icon">{item.icon}</span>
                  ) : (
                    <span className="command-item-icon"><Server size={16} /></span>
                  )}
                  <div className="command-item-text">
                    <div className="command-item-title">{item.title}</div>
                    <div className="command-item-sub mono">{item.sub}</div>
                  </div>
                  <Badge variant={item.kind === 'page' ? 'outline' : 'teal'}>{item.kind === 'page' ? '页面' : item.node.kind}</Badge>
                </button>
              ))
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}
