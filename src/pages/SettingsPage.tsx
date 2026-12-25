import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Settings,
  Shield,
  RotateCcw,
  Trash2,
  Server,
  Monitor,
  Lock,
  UserPlus,
  Users,
  KeyRound,
  ShieldCheck,
  AlertTriangle,
  Copy,
  Database,
} from 'lucide-react';
import type { NodeDto, Role, SettingsDto, UserDto } from '../../shared/types';
import { get, post, put, patch } from '../api/client';
import { Tabs, Toggle, Field, Badge, CopyButton, ConfirmDialog, Spinner, EmptyState, SkeletonRows } from '../components/ui';
import { PanelConfigCard } from '../components/settings/PanelConfigCard';
import { useAuth, useToast, useUI, changePassword } from '../context/AppContext';
import { errMsg, formatTime, roleLabel } from '../utils/format';
import { syncRememberedPassword } from '../utils/rememberedLogin';

const FRPS_TOML = `bindPort = 7000
webServer.addr = "0.0.0.0"
webServer.port = 7500
webServer.user = "admin"
webServer.password = "请修改为强密码"`;

const FRPC_TOML = `serverAddr = "frps.example.com"
serverPort = 7000
clientID = "store-shanghai-001"
webServer.addr = "0.0.0.0"
webServer.port = 7400
webServer.user = "admin"
webServer.password = "请修改为强密码"

[store]
path = "./store.json"`;

type SettingsTabKey = 'general' | 'guide' | 'data' | 'account';

const SETTINGS_TAB_KEYS: SettingsTabKey[] = ['general', 'guide', 'data', 'account'];

function parseSettingsTab(raw: string | null): SettingsTabKey {
  return raw && (SETTINGS_TAB_KEYS as string[]).includes(raw) ? (raw as SettingsTabKey) : 'general';
}

function CodeBox({ code, id }: { code: string; id: string }) {
  return (
    <div className="guide-code-box">
      <div className="guide-code-bar">
        <span className="mono text-xs text-muted">{id}</span>
        <CopyButton text={code} label="复制配置" size={13} />
      </div>
      <pre className="guide-code-pre mono">{code}</pre>
    </div>
  );
}

export function SettingsPage() {
  const { user, hasRole } = useAuth();
  const toast = useToast();
  const { bumpNodesVersion } = useUI();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const isAdmin = hasRole('admin');
  const canOperate = hasRole('operator');

  // Top-level settings category tab (synced with ?tab=...)
  const urlTab = searchParams.get('tab');
  const [tab, setTab] = useState<SettingsTabKey>(() => parseSettingsTab(urlTab));

  // Settings form
  const [pollIntervalSec, setPollIntervalSec] = useState(15);
  const [metricsRetentionHours, setMetricsRetentionHours] = useState(72);
  const [allowSelfSigned, setAllowSelfSigned] = useState(true);
  const [demoEnabled, setDemoEnabled] = useState(true);
  const [settingsLoading, setSettingsLoading] = useState(true);
  const [settingsSaving, setSettingsSaving] = useState(false);

  // Demo sandbox
  const [nodes, setNodes] = useState<NodeDto[]>([]);
  const [demoConfirm, setDemoConfirm] = useState<'reset' | 'clear' | null>(null);
  const [demoBusy, setDemoBusy] = useState(false);

  // Guide
  const [guideTab, setGuideTab] = useState<'frps' | 'frpc'>('frps');

  // Password change
  const [curPwd, setCurPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [pwdSaving, setPwdSaving] = useState(false);

  // Users management (admin)
  const [users, setUsers] = useState<UserDto[]>([]);
  const [usersLoading, setUsersLoading] = useState(false);
  const [newUser, setNewUser] = useState({ username: '', displayName: '', password: '', role: 'operator' as Role });
  const [creatingUser, setCreatingUser] = useState(false);
  const [resetPwdUser, setResetPwdUser] = useState<UserDto | null>(null);
  const [resetPwdVal, setResetPwdVal] = useState('');
  const [resetPwdBusy, setResetPwdBusy] = useState(false);

  const loadSettings = useCallback(() => {
    setSettingsLoading(true);
    get<SettingsDto>('/settings')
      .then((s) => {
        setPollIntervalSec(s.pollIntervalSec ?? 15);
        setMetricsRetentionHours(s.metricsRetentionHours ?? 72);
        setAllowSelfSigned(Boolean(s.allowSelfSigned));
        setDemoEnabled(s.demoEnabled !== false);
      })
      .catch(() => {
        // non-admin 403 expected: read-only defaults shown
      })
      .finally(() => setSettingsLoading(false));
  }, []);

  const loadNodes = useCallback(() => {
    get<NodeDto[]>('/nodes')
      .then(setNodes)
      .catch(() => {});
  }, []);

  const loadUsers = useCallback(() => {
    if (!isAdmin) return;
    setUsersLoading(true);
    get<UserDto[]>('/users')
      .then((list) => setUsers(list))
      .catch((err) => toast.error('加载用户列表失败', errMsg(err)))
      .finally(() => setUsersLoading(false));
  }, [isAdmin, toast]);

  useEffect(() => {
    loadSettings();
    loadNodes();
    loadUsers();
  }, [loadSettings, loadNodes, loadUsers]);

  useEffect(() => {
    setTab(parseSettingsTab(urlTab));
  }, [urlTab]);

  const switchTab = (key: string) => {
    const nextTab = parseSettingsTab(key);
    setTab(nextTab);
    const next = new URLSearchParams(searchParams);
    if (nextTab === 'general') next.delete('tab');
    else next.set('tab', nextTab);
    setSearchParams(next, { replace: true });
  };

  const demoStats = useMemo(() => {
    const demoNodes = nodes.filter((n) => n.isDemo);
    return {
      total: demoNodes.length,
      frps: demoNodes.filter((n) => n.kind === 'frps').length,
      frpc: demoNodes.filter((n) => n.kind === 'frpc').length,
    };
  }, [nodes]);

  const saveSettings = async () => {
    if (pollIntervalSec < 5 || pollIntervalSec > 300) {
      toast.warning('采集周期需在 5 ~ 300 秒之间');
      return;
    }
    if (metricsRetentionHours < 1 || metricsRetentionHours > 720) {
      toast.warning('指标保留时长需在 1 ~ 720 小时之间');
      return;
    }
    setSettingsSaving(true);
    try {
      const res = await put<SettingsDto>('/settings', {
        pollIntervalSec,
        metricsRetentionHours,
        allowSelfSigned,
        demoEnabled,
      });
      setPollIntervalSec(res.pollIntervalSec);
      setMetricsRetentionHours(res.metricsRetentionHours);
      setAllowSelfSigned(res.allowSelfSigned);
      setDemoEnabled(res.demoEnabled);
      toast.success('系统设置已保存');
      // Settings affect demo banner and polling cadence
      window.setTimeout(() => window.location.reload(), 600);
    } catch (err) {
      toast.error('保存设置失败', errMsg(err));
    } finally {
      setSettingsSaving(false);
    }
  };

  const handleDemoAction = async () => {
    if (!demoConfirm) return;
    setDemoBusy(true);
    try {
      if (demoConfirm === 'reset') {
        await post('/settings/demo/reset');
        toast.success('演示数据已重置', '模拟沙箱状态已恢复初始场景');
      } else {
        const res = await post<{ ok: boolean; removed: number }>('/settings/demo/clear');
        toast.success('演示节点已移除', `共清理 ${res.removed} 个演示节点及其所属演示分组`);
      }
      setDemoConfirm(null);
      loadNodes();
      loadSettings();
      bumpNodesVersion();
    } catch (err) {
      toast.error('操作失败', errMsg(err));
    } finally {
      setDemoBusy(false);
    }
  };

  const submitPasswordChange = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!curPwd || !newPwd) {
      toast.warning('请填写当前密码与新密码');
      return;
    }
    if (newPwd.length < 8) {
      toast.warning('新密码长度至少 8 位');
      return;
    }
    if (newPwd !== confirmPwd) {
      toast.warning('两次输入的新密码不一致');
      return;
    }
    setPwdSaving(true);
    try {
      await changePassword(curPwd, newPwd);
      if (user?.username) syncRememberedPassword(user.username, newPwd);
      toast.success('登录密码已修改', '下次登录请使用新密码');
      setCurPwd('');
      setNewPwd('');
      setConfirmPwd('');
    } catch (err) {
      toast.error('修改密码失败', errMsg(err));
    } finally {
      setPwdSaving(false);
    }
  };

  const createUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newUser.username.trim() || !newUser.displayName.trim() || newUser.password.length < 8) {
      toast.warning('请填写完整信息', '用户名、姓名必填，初始密码至少 8 位');
      return;
    }
    setCreatingUser(true);
    try {
      await post('/users', {
        username: newUser.username.trim(),
        displayName: newUser.displayName.trim(),
        password: newUser.password,
        role: newUser.role,
      });
      toast.success('用户已创建', newUser.username);
      setNewUser({ username: '', displayName: '', password: '', role: 'operator' });
      loadUsers();
    } catch (err) {
      toast.error('创建用户失败', errMsg(err));
    } finally {
      setCreatingUser(false);
    }
  };

  const changeUserRole = async (u: UserDto, role: Role) => {
    try {
      const updated = await patch<UserDto>(`/users/${encodeURIComponent(u.id)}`, { role });
      setUsers((prev) => prev.map((x) => (x.id === u.id ? updated : x)));
      toast.success('用户角色已更新', `${u.username} -> ${roleLabel(role)}`);
    } catch (err) {
      toast.error('更新角色失败', errMsg(err));
    }
  };

  const submitResetUserPwd = async () => {
    if (!resetPwdUser) return;
    if (resetPwdVal.length < 8) {
      toast.warning('新密码至少 8 位');
      return;
    }
    setResetPwdBusy(true);
    try {
      await patch(`/users/${encodeURIComponent(resetPwdUser.id)}`, { password: resetPwdVal });
      toast.success('已重置用户密码', resetPwdUser.username);
      setResetPwdUser(null);
      setResetPwdVal('');
    } catch (err) {
      toast.error('重置密码失败', errMsg(err));
    } finally {
      setResetPwdBusy(false);
    }
  };

  return (
    <div className="page-stack page-enter">
      <div className="page-header-row">
        <div>
          <div className="eyebrow mono text-teal">SYSTEM CONFIGURATION</div>
          <h1 className="page-title">系统设置与接入指引</h1>
          <p className="page-subtitle">控制面采集策略、演示沙箱生命周期、第三方接入与账户权限</p>
        </div>
      </div>

      <Tabs
        active={tab}
        onChange={switchTab}
        items={[
          { key: 'general', label: '基础设置', icon: <Settings size={15} /> },
          { key: 'guide', label: '接入指南', icon: <Server size={15} /> },
          { key: 'data', label: '配置导入导出', icon: <Database size={15} /> },
          { key: 'account', label: '账户与权限', count: isAdmin ? users.length : undefined, icon: <Users size={15} /> },
        ]}
      />

      {tab === 'general' && (
      <div className="settings-grid">
        {/* 1. Collection & Storage */}
        <div className="panel-card">
          <div className="panel-card-head">
            <div className="flex items-center gap-8">
              <Settings size={17} className="text-teal" />
              <span className="panel-card-title">采集与存储策略</span>
            </div>
            {!isAdmin && <Badge variant="outline">只读</Badge>}
          </div>
          <div className="card-body">
          {settingsLoading ? (
            <SkeletonRows rows={4} height={40} />
          ) : (
            <>
              <Field label="全局采集周期（秒）" hint="后台并发采集全部节点状态的间隔，范围 5 ~ 300 秒">
                <input type="number" min={5} max={300} disabled={!isAdmin} className="input font-mono" value={pollIntervalSec} onChange={(e) => setPollIntervalSec(Number(e.target.value))} />
              </Field>
              <Field label="指标保留时长（小时）" hint="超期的历史采样点将被自动清理，范围 1 ~ 720 小时" className="mt-10">
                <input type="number" min={1} max={720} disabled={!isAdmin} className="input font-mono" value={metricsRetentionHours} onChange={(e) => setMetricsRetentionHours(Number(e.target.value))} />
              </Field>
              <div className="mt-12">
                <Toggle
                  checked={allowSelfSigned}
                  onChange={setAllowSelfSigned}
                  disabled={!isAdmin}
                  label="允许自签名 TLS 证书"
                  description="节点级「跳过证书校验」设置优先于此处全局兜底配置"
                />
              </div>
              <div className="mt-10">
                <Toggle
                  checked={demoEnabled}
                  onChange={setDemoEnabled}
                  disabled={!isAdmin}
                  label="演示沙箱启用标记"
                  description="记录演示数据开关状态；顶部演示提示条同步联动"
                />
              </div>
              <div className="mt-14">
                <button type="button" className="btn btn-primary btn-sm" disabled={!isAdmin || settingsSaving} onClick={() => void saveSettings()}>
                  {settingsSaving && <Spinner size={13} />} 保存设置
                </button>
              </div>
            </>
          )}
          </div>
        </div>

        {/* 2. Demo sandbox */}
        <div className="panel-card">
          <div className="panel-card-head">
            <div className="flex items-center gap-8">
              <Database size={17} className="text-amber" />
              <span className="panel-card-title">演示沙箱管理</span>
            </div>
            <Badge variant="blue">内置模拟器</Badge>
          </div>
          <div className="card-body">
          <p className="text-sm text-secondary" style={{ lineHeight: 1.7 }}>
            控制面内置多分组模拟拓扑与可写 Store / 配置模拟器，无需任何真实机器即可完整体验拓扑发现、批量编排、配置备份回滚与告警恢复流程。
          </p>

          <div className="demo-stat-row mt-12">
            <div className="demo-stat-box">
              <span className="demo-stat-num mono">{demoStats.frps}</span>
              <span className="demo-stat-label">模拟 frps</span>
            </div>
            <div className="demo-stat-box">
              <span className="demo-stat-num mono">{demoStats.frpc}</span>
              <span className="demo-stat-label">模拟 frpc</span>
            </div>
            <div className="demo-stat-box">
              <span className="demo-stat-num mono text-amber">{demoStats.total}</span>
              <span className="demo-stat-label">演示节点总数</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-8 mt-14">
            <button type="button" className="btn btn-outline btn-sm" disabled={!canOperate || demoBusy} onClick={() => setDemoConfirm('reset')}>
              <RotateCcw size={13} /> 重置演示数据
            </button>
            <button type="button" className="btn btn-danger-outline btn-sm" disabled={!canOperate || demoBusy} onClick={() => setDemoConfirm('clear')}>
              <Trash2 size={13} /> 移除全部演示节点
            </button>
          </div>

          <div className="divider my-14" />
          <div className="flex items-center justify-between flex-wrap gap-10">
            <span className="text-xs text-muted">准备接入真实第三方节点？先清除演示数据让拓扑更清爽。</span>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/nodes')}>批量接入真实节点 →</button>
          </div>
          </div>
        </div>
      </div>
      )}

      {tab === 'guide' && (
        /* 3. Guide card */
        <div className="panel-card settings-guide-card">
          <div className="panel-card-head">
            <div className="flex items-center gap-8">
              <Server size={17} className="text-info" />
              <span className="panel-card-title">第三方 frp 接入指南</span>
            </div>
            <Tabs
              size="sm"
              active={guideTab}
              onChange={(k) => setGuideTab(k as 'frps' | 'frpc')}
              items={[
                { key: 'frps', label: 'frps 服务端', icon: <Server size={13} /> },
                { key: 'frpc', label: 'frpc 客户端', icon: <Monitor size={13} /> },
              ]}
            />
          </div>

          <div className="card-body">
          <div className="steps-strip mb-14">
            <div className="step-strip-item"><span className="step-strip-num mono">1</span> 远端开启 webServer 并设置账密</div>
            <div className="step-strip-item"><span className="step-strip-num mono">2</span> 点击「接入节点」填写管理地址</div>
            <div className="step-strip-item"><span className="step-strip-num mono">3</span> 测试连接通过后保存纳管</div>
          </div>

          {guideTab === 'frps' ? (
            <div>
              <p className="text-sm text-secondary mb-10">
                直接接入 frps 只需开启 Dashboard <code className="mono">webServer</code>，即可获得：<strong>只读监控、客户端发现（/api/clients）、代理隧道统计与清理离线代理</strong>。若还需在线修改 <code className="mono">frps.toml</code> 并重启服务，请在接入时开启该节点的 <strong>SSH 托管</strong>。
              </p>
              <CodeBox code={FRPS_TOML} id="frps.toml" />
              <div className="inline-alert inline-alert-warning mt-12">
                <Shield size={15} />
                <div>
                  <strong>安全提示：</strong>公网环境不要将 7500 / 7400 端口直接暴露到互联网，建议仅监听内网 IP、通过 VPN 访问或配置安全组白名单。本控制面由后端服务直接发起 HTTP 请求采集数据，<strong>不受浏览器跨域（CORS）限制</strong>。
                </div>
              </div>
            </div>
          ) : (
            <div>
              <p className="text-sm text-secondary mb-10">
                frpc 开启 <code className="mono">webServer</code> 后可读取实时状态与流量；额外开启 <code className="mono">[store].path</code> 后即可在面板<strong>在线批量增删改动态代理而无需重启</strong>。填写 <code className="mono">clientID</code> 可让拓扑精确对齐 frps 上报的客户端。
              </p>
              <CodeBox code={FRPC_TOML} id="frpc.toml" />
              <div className="grid-3 mt-12 guide-notes-grid">
                <div className="guide-note-item">
                  <div className="font-semibold text-xs mb-4 text-teal">Store 动态编排</div>
                  <p className="text-xs text-muted mb-0">写入 <code className="mono">[store].path</code> 后需重启一次 frpc 使其生效，后续新增/修改/删除代理即刻生效。</p>
                </div>
                <div className="guide-note-item">
                  <div className="font-semibold text-xs mb-4 text-teal">clientID 精确关联</div>
                  <p className="text-xs text-muted mb-0">建议每个客户端配置唯一 <code className="mono">clientID</code>，面板据此将 frps 上报客户端与已纳管 frpc 合并为同一节点。</p>
                </div>
                <div className="guide-note-item">
                  <div className="font-semibold text-xs mb-4 text-amber">内网穿透自身管理端口</div>
                  <p className="text-xs text-muted mb-0">内网 frpc 的 7400 也可通过 frp 映射到公网供面板接入，但务必设置强密码并配合 frps 端口白名单。</p>
                </div>
              </div>
            </div>
          )}
          </div>
        </div>
      )}

      {tab === 'data' && (
        <PanelConfigCard
          onImported={() => {
            loadSettings();
            loadNodes();
          }}
        />
      )}

      {tab === 'account' && (
        <>
        <div className="settings-grid">
        {/* 4. Change own password + role card */}
        <div className="panel-card">
          <div className="panel-card-head">
            <div className="flex items-center gap-8">
              <Lock size={17} className="text-teal" />
              <span className="panel-card-title">账户安全与权限</span>
            </div>
            <Badge variant={user?.role === 'admin' ? 'amber' : user?.role === 'operator' ? 'teal' : 'neutral'}>{roleLabel(user?.role)}</Badge>
          </div>

          <div className="card-body">
          <div className="role-desc-box mb-14">
            <ShieldCheck size={15} className="text-teal" />
            <span className="text-xs text-secondary">
              {user?.role === 'admin'
                ? 'admin 管理员：拥有全部权限，包括用户管理、系统参数修改、节点接入与批量运维。'
                : user?.role === 'operator'
                  ? 'operator 运维：可接入/编辑节点、修改配置、管理 Store 代理与发起批量任务；不可管理用户与系统参数。'
                  : 'viewer 只读：仅可查看监控、拓扑、节点详情与审计日志，以及修改本人密码。'}
            </span>
          </div>

          <form onSubmit={submitPasswordChange}>
            <div className="form-section-title">修改我的登录密码</div>
            <Field label="当前密码">
              <input type="password" className="input font-mono" value={curPwd} onChange={(e) => setCurPwd(e.target.value)} autoComplete="current-password" />
            </Field>
            <Field label="新密码（至少 8 位）" className="mt-10">
              <input type="password" className="input font-mono" value={newPwd} onChange={(e) => setNewPwd(e.target.value)} autoComplete="new-password" />
            </Field>
            <Field label="确认新密码" className="mt-10">
              <input type="password" className="input font-mono" value={confirmPwd} onChange={(e) => setConfirmPwd(e.target.value)} autoComplete="new-password" />
            </Field>
            <button type="submit" className="btn btn-primary btn-sm mt-12" disabled={pwdSaving}>
              {pwdSaving ? <Spinner size={13} /> : <KeyRound size={13} />} 更新密码
            </button>
          </form>
          </div>
        </div>
        </div>

        {/* 5. User management (admin only) */}
        {isAdmin && (
        <div className="panel-card">
          <div className="panel-card-head">
            <div className="flex items-center gap-8">
              <Users size={17} className="text-teal" />
              <span className="panel-card-title">用户与角色管理</span>
            </div>
            <Badge variant="outline">{users.length} 个账号</Badge>
          </div>

          <div className="card-body">
          <form className="new-user-row" onSubmit={createUser}>
            <input className="input input-sm" placeholder="登录用户名" value={newUser.username} onChange={(e) => setNewUser((p) => ({ ...p, username: e.target.value }))} />
            <input className="input input-sm" placeholder="显示姓名" value={newUser.displayName} onChange={(e) => setNewUser((p) => ({ ...p, displayName: e.target.value }))} />
            <input type="password" className="input input-sm font-mono" placeholder="初始密码（≥8位）" value={newUser.password} onChange={(e) => setNewUser((p) => ({ ...p, password: e.target.value }))} autoComplete="new-password" />
            <select className="select select-sm" value={newUser.role} onChange={(e) => setNewUser((p) => ({ ...p, role: e.target.value as Role }))}>
              <option value="operator">运维 operator</option>
              <option value="viewer">只读 viewer</option>
              <option value="admin">管理员 admin</option>
            </select>
            <button type="submit" className="btn btn-primary btn-sm" disabled={creatingUser}>
              {creatingUser ? <Spinner size={13} /> : <UserPlus size={14} />} 新建用户
            </button>
          </form>

          {usersLoading && users.length === 0 ? (
            <SkeletonRows rows={3} height={40} />
          ) : users.length === 0 ? (
            <EmptyState compact title="暂无用户数据" />
          ) : (
            <div className="table-wrap mt-12">
              <table className="table compact-table">
                <thead>
                  <tr><th>用户名</th><th>姓名</th><th>角色</th><th>调整角色</th><th>最后登录</th><th>操作</th></tr>
                </thead>
                <tbody>
                  {users.map((u) => (
                    <tr key={u.id}>
                      <td>
                        <div className="flex items-center gap-8">
                          <span className="user-avatar sm">{(u.displayName || u.username).slice(0, 1).toUpperCase()}</span>
                          <span className="mono font-medium">{u.username}</span>
                          {u.id === user?.id && <Badge variant="teal">当前</Badge>}
                        </div>
                      </td>
                      <td>{u.displayName}</td>
                      <td>
                        <Badge variant={u.role === 'admin' ? 'amber' : u.role === 'operator' ? 'teal' : 'neutral'}>{roleLabel(u.role)}</Badge>
                      </td>
                      <td>
                        <select className="select select-sm" style={{ width: 150 }} value={u.role} onChange={(e) => void changeUserRole(u, e.target.value as Role)}>
                          <option value="admin">管理员 admin</option>
                          <option value="operator">运维 operator</option>
                          <option value="viewer">只读 viewer</option>
                        </select>
                      </td>
                      <td className="mono text-xs text-muted">{u.lastLoginAt ? formatTime(u.lastLoginAt) : '从未登录'}</td>
                      <td>
                        <button type="button" className="btn btn-outline btn-xs" onClick={() => { setResetPwdUser(u); setResetPwdVal(''); }}>
                          <KeyRound size={12} /> 重置密码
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
        </>
      )}

      <div className="about-bar">
        <div className="flex items-center gap-10">
          <ShieldCheck size={15} className="text-teal" />
          <span className="mono text-xs">FrpCluster v1.0.0</span>
          <span className="text-muted">·</span>
          <span className="text-xs text-secondary">SQLite WAL 持久化</span>
          <span className="text-muted">·</span>
          <span className="text-xs text-secondary">Agentless 原生 API + SSH 混合控制面</span>
        </div>
        <span className="mono text-xs text-muted">TUNNEL MESH CONTROL PLANE</span>
      </div>

      {demoConfirm && (
        <ConfirmDialog
          title={demoConfirm === 'reset' ? '重置演示数据？' : '移除全部演示节点？'}
          description={
            demoConfirm === 'reset'
              ? '将重建演示分组与模拟隧道状态（对真实节点无任何影响），重置后相关视图自动刷新。'
              : '将从数据库中删除全部 isDemo 演示节点及不再使用的演示分组。如需恢复可稍后使用「重置演示数据」或重新启用种子。'
          }
          confirmText={demoConfirm === 'reset' ? '确认重置' : '确认清除演示数据'}
          danger={demoConfirm === 'clear'}
          requireText={demoConfirm === 'clear' ? '清除演示' : undefined}
          loading={demoBusy}
          onClose={() => setDemoConfirm(null)}
          onConfirm={handleDemoAction}
        />
      )}

      {resetPwdUser && (
        <ConfirmDialog
          title={`重置 ${resetPwdUser.username} 的密码`}
          confirmText="确认重置密码"
          loading={resetPwdBusy}
          onClose={() => setResetPwdUser(null)}
          onConfirm={submitResetUserPwd}
        >
          <Field label="新密码（至少 8 位）" required>
            <input type="password" className="input font-mono" value={resetPwdVal} onChange={(e) => setResetPwdVal(e.target.value)} placeholder="输入新密码" autoFocus />
          </Field>
        </ConfirmDialog>
      )}
    </div>
  );
}
