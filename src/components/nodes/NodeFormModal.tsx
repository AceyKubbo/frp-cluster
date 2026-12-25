import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Server, Monitor, ChevronDown, ChevronRight, ShieldCheck, Terminal, Plus, Zap, CheckCircle2, XCircle, Link2 } from 'lucide-react';
import type { ClusterDto, NodeCapabilities, NodeDetailDto, NodeKind, NodeUpsertInput, NodeDto } from '../../../shared/types';
import { get, post, patch } from '../../api/client';
import { Modal, Field, Toggle, TagInput, Spinner, Badge } from '../ui';
import { useAuth, useToast, useUI } from '../../context/AppContext';
import { errMsg } from '../../utils/format';

interface TestResult {
  ok: boolean;
  latencyMs: number | null;
  version?: string;
  capabilities: Partial<NodeCapabilities>;
  message: string;
}

interface FetchFrpcConfigResult {
  ok: boolean;
  source: string;
  serverAddr: string;
  serverPort: number;
  clientId: string;
}

const TAG_SUGGESTIONS = ['生产', '核心业务', '华东', '边缘站点', '已直管', 'SSH托管'];
const FRPS_ADDR_LIST_ID = 'node-form-frps-addr-options';

function hostnameOfEndpoint(endpoint: string): string {
  try {
    return new URL(endpoint).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
}

function frpsHostOf(node: NodeDto): string {
  return (node.serverAddr || '').trim() || hostnameOfEndpoint(node.endpoint) || (node.sshEnabled ? (node.sshHost || '').trim() : '');
}

function frpsCandidateHosts(node: NodeDto): string[] {
  return [node.serverAddr, hostnameOfEndpoint(node.endpoint), node.sshEnabled ? node.sshHost : '']
    .map((x) => String(x || '').trim().toLowerCase())
    .filter(Boolean);
}

function frpsDefaultPort(node: NodeDto): number {
  return node.serverPort && node.serverPort > 0 ? node.serverPort : 7000;
}

function normalizeAddrHost(raw: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  const clean = (h: string) => h.replace(/^\[|\]$/g, '').toLowerCase();
  try {
    return clean(new URL(s.includes('://') ? s : `http://${s}`).hostname);
  } catch {
    return clean(s.split('/')[0]);
  }
}

export function NodeFormModal({
  node,
  initialValues,
  onClose,
  onSaved,
}: {
  node?: NodeDto | null;
  initialValues?: Partial<NodeUpsertInput>;
  onClose: () => void;
  onSaved?: (node: NodeDto) => void;
}) {
  const toast = useToast();
  const { hasRole } = useAuth();
  const { bumpNodesVersion } = useUI();
  const isEdit = Boolean(node);

  const [kind, setKind] = useState<NodeKind>(node?.kind || initialValues?.kind || 'frps');
  const [clusterId, setClusterId] = useState<string>(node?.clusterId || initialValues?.clusterId || '');
  const [name, setName] = useState(node?.name || initialValues?.name || '');
  const [endpoint, setEndpoint] = useState(node?.endpoint || initialValues?.endpoint || '');
  const [username, setUsername] = useState(node?.username || initialValues?.username || 'admin');
  const [password, setPassword] = useState('');
  const [tlsSkipVerify, setTlsSkipVerify] = useState(node?.tlsSkipVerify ?? initialValues?.tlsSkipVerify ?? false);
  const [timeoutMs, setTimeoutMs] = useState(String(node?.timeoutMs ?? initialValues?.timeoutMs ?? 6000));
  const [tags, setTags] = useState<string[]>(node?.tags || initialValues?.tags || []);

  const [serverAddr, setServerAddr] = useState(node?.serverAddr || initialValues?.serverAddr || '');
  const [serverPort, setServerPort] = useState(String(node?.serverPort ?? initialValues?.serverPort ?? 7000));
  const [clientId, setClientId] = useState(node?.clientId || initialValues?.clientId || '');
  const [upstreamNodeId, setUpstreamNodeId] = useState(node?.upstreamNodeId || initialValues?.upstreamNodeId || '');
  const serverPortRef = useRef(serverPort);
  const portFetchSeqRef = useRef(0);
  const [bindPortLoading, setBindPortLoading] = useState(false);
  const [configLinking, setConfigLinking] = useState(false);

  const [sshEnabled, setSshEnabled] = useState(node?.sshEnabled ?? initialValues?.sshEnabled ?? false);
  const [sshOpen, setSshOpen] = useState(Boolean(node?.sshEnabled ?? initialValues?.sshEnabled ?? false));
  const [sshHost, setSshHost] = useState(node?.sshHost || initialValues?.sshHost || '');
  const [sshPort, setSshPort] = useState(String(node?.sshPort ?? initialValues?.sshPort ?? 22));
  const [sshUser, setSshUser] = useState(node?.sshUser || initialValues?.sshUser || 'root');
  const [sshAuthType, setSshAuthType] = useState<'password' | 'key'>(node?.sshAuthType || initialValues?.sshAuthType || 'password');
  const [sshPassword, setSshPassword] = useState('');
  const [sshPrivateKey, setSshPrivateKey] = useState('');
  const [configPath, setConfigPath] = useState(node?.configPath || initialValues?.configPath || '');
  const [serviceName, setServiceName] = useState(node?.serviceName || initialValues?.serviceName || '');
  const [useSudo, setUseSudo] = useState(node?.useSudo ?? initialValues?.useSudo ?? false);

  const [clusters, setClusters] = useState<ClusterDto[]>([]);
  const [frpsNodes, setFrpsNodes] = useState<NodeDto[]>([]);
  const [newClusterOpen, setNewClusterOpen] = useState(false);
  const [newClusterName, setNewClusterName] = useState('');
  const [creatingCluster, setCreatingCluster] = useState(false);

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');

  useEffect(() => {
    let mounted = true;
    get<ClusterDto[]>('/clusters')
      .then((list) => {
        if (!mounted) return;
        setClusters(list);
        setClusterId((prev) => prev || list.find((c) => c.isDefault)?.id || list[0]?.id || '');
      })
      .catch(() => {});
    get<NodeDto[]>('/nodes', { kind: 'frps' })
      .then((list) => {
        if (mounted) setFrpsNodes(list);
      })
      .catch(() => {});
    return () => {
      mounted = false;
      portFetchSeqRef.current += 1;
    };
  }, []);

  const applyUpstreamFrps = (frpsId: string, opts?: { preserveAddr?: boolean }) => {
    const seq = ++portFetchSeqRef.current;
    setUpstreamNodeId(frpsId);
    if (!frpsId) {
      setBindPortLoading(false);
      return;
    }
    const up = frpsNodes.find((n) => n.id === frpsId);
    if (!up) return;

    const host = frpsHostOf(up);
    if (host && !opts?.preserveAddr) setServerAddr(host);

    const fallbackPort = frpsDefaultPort(up);
    const fallbackPortStr = String(fallbackPort);
    serverPortRef.current = fallbackPortStr;
    setServerPort(fallbackPortStr);

    if (!clientId.trim() && name.trim()) {
      setClientId(name.trim());
    }

    setBindPortLoading(true);
    get<NodeDetailDto>(`/nodes/${encodeURIComponent(up.id)}`)
      .then((detail) => {
        if (portFetchSeqRef.current !== seq) return;
        const si = detail?.serverInfo || {};
        const bp = Number(si.bindPort ?? si.bind_port);
        if (Number.isInteger(bp) && bp >= 1 && bp <= 65535 && serverPortRef.current === fallbackPortStr) {
          serverPortRef.current = String(bp);
          setServerPort(String(bp));
        }
      })
      .catch(() => {})
      .finally(() => {
        if (portFetchSeqRef.current === seq) setBindPortLoading(false);
      });
  };

  const handleServerAddrChange = (raw: string) => {
    setServerAddr(raw);
    portFetchSeqRef.current += 1;
    setBindPortLoading(false);

    const normalized = raw.trim().toLowerCase();
    if (!normalized) {
      if (upstreamNodeId) setUpstreamNodeId('');
      return;
    }

    const matched = frpsNodes.filter((n) => n.id !== node?.id && frpsCandidateHosts(n).includes(normalized));
    if (matched.length > 0) {
      const target = matched.find((n) => n.id === upstreamNodeId) || (matched.length === 1 ? matched[0] : null);
      if (target) {
        if (target.id !== upstreamNodeId) {
          applyUpstreamFrps(target.id, { preserveAddr: true });
        }
        return;
      }
    }

    if (upstreamNodeId) {
      const cur = frpsNodes.find((n) => n.id === upstreamNodeId);
      const curHosts = cur ? frpsCandidateHosts(cur) : [];
      if (!cur || !curHosts.includes(normalized)) {
        setUpstreamNodeId('');
      }
    }
  };

  const frpsAddrOptions = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ value: string; label: string }> = [];
    for (const n of frpsNodes) {
      if (n.id === node?.id) continue;
      const host = frpsHostOf(n);
      if (!host) continue;
      const key = host.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ value: host, label: `${n.name}（端口 ${frpsDefaultPort(n)}）` });
    }
    return list;
  }, [frpsNodes, node?.id]);

  const payload = useMemo((): Partial<NodeUpsertInput> & { nodeId?: string } => {
    const body: Partial<NodeUpsertInput> & { nodeId?: string } = {
      kind,
      clusterId,
      name: name.trim(),
      endpoint: endpoint.trim(),
      username: username.trim(),
      tlsSkipVerify,
      timeoutMs: Number(timeoutMs) || 6000,
      tags,
      sshEnabled,
    };
    if (password) body.password = password;
    if (kind === 'frpc') {
      body.serverAddr = serverAddr.trim();
      body.serverPort = serverPort ? Number(serverPort) : 7000;
      body.clientId = clientId.trim();
      body.upstreamNodeId = upstreamNodeId || null;
    } else {
      if (serverAddr.trim()) body.serverAddr = serverAddr.trim();
      if (serverPort) body.serverPort = Number(serverPort);
    }
    if (sshEnabled) {
      body.sshHost = sshHost.trim();
      body.sshPort = Number(sshPort) || 22;
      body.sshUser = sshUser.trim();
      body.sshAuthType = sshAuthType;
      if (sshAuthType === 'password' && sshPassword) body.sshPassword = sshPassword;
      if (sshAuthType === 'key' && sshPrivateKey.trim()) body.sshPrivateKey = sshPrivateKey;
      body.configPath = configPath.trim() || `/etc/frp/${kind}.toml`;
      body.serviceName = serviceName.trim() || kind;
      body.useSudo = useSudo;
    }
    if (node) body.nodeId = node.id;
    return body;
  }, [
    kind, clusterId, name, endpoint, username, password, tlsSkipVerify, timeoutMs, tags, sshEnabled,
    serverAddr, serverPort, clientId, upstreamNodeId, sshHost, sshPort, sshUser, sshAuthType,
    sshPassword, sshPrivateKey, configPath, serviceName, useSudo, node,
  ]);

  const validate = (): string => {
    if (!name.trim()) return '请填写节点名称';
    if (!endpoint.trim()) return '请填写管理端地址 endpoint';
    try {
      const u = new URL(endpoint.trim());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'endpoint 仅支持 http:// 或 https:// 协议';
      if (u.hostname === '169.254.169.254' || u.hostname === 'metadata.google.internal') return '出于安全考虑，不允许接入云元数据地址';
    } catch {
      return 'endpoint 格式不正确，应为类似 http://203.0.113.10:7500 的完整 URL';
    }
    const t = Number(timeoutMs);
    if (!Number.isFinite(t) || t < 1000 || t > 30000) return '超时时间需在 1000 ~ 30000 毫秒之间';
    if (kind === 'frpc' && serverPort && (Number(serverPort) < 1 || Number(serverPort) > 65535)) return '服务端口需在 1 ~ 65535 之间';
    if (sshEnabled) {
      if (!sshHost.trim()) return '启用 SSH 托管时需填写 SSH 主机地址';
      if (!sshUser.trim()) return '启用 SSH 托管时需填写 SSH 用户';
      const cp = configPath.trim() || `/etc/frp/${kind}.toml`;
      if (!/^\/[a-zA-Z0-9._/-]+$/.test(cp) || cp.includes('..')) return '远端配置路径必须为合法绝对路径（如 /etc/frp/frps.toml）';
      const svc = serviceName.trim() || kind;
      if (!/^[a-zA-Z0-9@._-]+$/.test(svc)) return 'systemd 服务名包含非法字符';
      if (sshPort && (Number(sshPort) < 1 || Number(sshPort) > 65535)) return 'SSH 端口需在 1 ~ 65535 之间';
    }
    return '';
  };

  const handleTest = async () => {
    setFormError('');
    if (!endpoint.trim()) {
      setFormError('请先填写管理端地址再测试连接');
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const res = await post<TestResult>('/nodes/test', payload);
      setTestResult(res);
    } catch (err) {
      setTestResult({ ok: false, latencyMs: null, capabilities: {}, message: errMsg(err) });
    } finally {
      setTesting(false);
    }
  };

  const handleFetchConfigLink = async () => {
    setFormError('');
    if (!endpoint.trim()) {
      setFormError('请先填写管理端地址再读取 frpc 配置');
      return;
    }
    if (!hasRole('operator')) {
      toast.error('当前角色为只读权限，无法读取 frpc 配置');
      return;
    }
    setConfigLinking(true);
    try {
      const res = await post<FetchFrpcConfigResult>('/nodes/fetch-config', payload);
      const cfgHost = normalizeAddrHost(res.serverAddr);
      const cfgPort = Number(res.serverPort) > 0 ? Number(res.serverPort) : 7000;

      // Invalidate in-flight bindPort lookups from earlier upstream selection so config values win.
      portFetchSeqRef.current += 1;
      setBindPortLoading(false);
      setServerAddr(res.serverAddr);
      serverPortRef.current = String(cfgPort);
      setServerPort(String(cfgPort));
      if (res.clientId && res.clientId.trim()) setClientId(res.clientId.trim());

      const candidates = frpsNodes.filter((n) => {
        if (n.id === node?.id) return false;
        return frpsCandidateHosts(n).some((h) => normalizeAddrHost(h) === cfgHost);
      });
      const samePort = candidates.filter((n) => frpsDefaultPort(n) === cfgPort);
      const pool = samePort.length > 0 ? samePort : candidates;
      const best =
        pool.find((n) => n.id === upstreamNodeId) ||
        pool.find((n) => Boolean(clusterId) && n.clusterId === clusterId) ||
        pool[0] ||
        null;

      setUpstreamNodeId(best ? best.id : '');
      if (best) {
        toast.success('已读取配置并关联上游 frps', `${best.name} · ${res.serverAddr}:${cfgPort}`);
      } else {
        toast.warning(
          '已读取 frpc 配置，未匹配到已纳管 frps',
          `目标 ${res.serverAddr}:${cfgPort}，可在「上游 frps 节点」中手动选择`,
        );
      }
    } catch (err) {
      const msg = errMsg(err);
      setFormError(msg);
      toast.error('读取 frpc 配置失败', msg);
    } finally {
      setConfigLinking(false);
    }
  };

  const handleSave = async () => {
    const err = validate();
    if (err) {
      setFormError(err);
      toast.warning('请检查表单', err);
      return;
    }
    if (!hasRole('operator')) {
      toast.error('当前角色为只读权限，无法保存节点');
      return;
    }
    setFormError('');
    setSaving(true);
    try {
      const body = { ...payload };
      delete body.nodeId;
      const saved = node
        ? await patch<NodeDto>(`/nodes/${encodeURIComponent(node.id)}`, body)
        : await post<NodeDto>('/nodes', body);
      toast.success(node ? '节点已更新' : '节点已接入', `${saved.name} · 已触发首次后台探测`);
      bumpNodesVersion();
      onSaved?.(saved);
      onClose();
    } catch (e) {
      toast.error(node ? '更新节点失败' : '接入节点失败', errMsg(e));
    } finally {
      setSaving(false);
    }
  };

  const createCluster = async () => {
    if (!newClusterName.trim()) return;
    setCreatingCluster(true);
    try {
      const c = await post<ClusterDto>('/clusters', { name: newClusterName.trim() });
      setClusters((prev) => [...prev, c]);
      setClusterId(c.id);
      setNewClusterName('');
      setNewClusterOpen(false);
      toast.success('分组已创建', c.name);
    } catch (err) {
      toast.error('创建分组失败', errMsg(err));
    } finally {
      setCreatingCluster(false);
    }
  };

  const effectiveConfigPath = configPath || `/etc/frp/${kind}.toml`;
  const effectiveServiceName = serviceName || kind;

  return (
    <Modal
      title={node ? `编辑节点 · ${node.name}` : '接入第三方节点'}
      subtitle="Agentless 直连 frps / frpc 原生 webServer API，凭据使用 AES-GCM 加密存储"
      onClose={onClose}
      width={780}
      footer={
        <div className="modal-footer-split">
          <div>
            <button type="button" className="btn btn-outline" onClick={handleTest} disabled={testing || saving}>
              {testing ? <Spinner size={14} /> : <Zap size={14} />}
              {testing ? '正在测试…' : '测试连接'}
            </button>
          </div>
          <div className="flex items-center gap-10">
            <button type="button" className="btn btn-outline" onClick={onClose} disabled={saving}>
              取消
            </button>
            <button type="button" className="btn btn-primary" onClick={handleSave} disabled={saving || testing}>
              {saving && <Spinner size={14} />}
              {node ? '保存修改' : '保存节点'}
            </button>
          </div>
        </div>
      }
    >
      {testResult && (
        <div className={`test-result-bar ${testResult.ok ? 'ok' : 'fail'}`}>
          {testResult.ok ? <CheckCircle2 size={18} /> : <XCircle size={18} />}
          <div className="test-result-main">
            <div className="test-result-title">
              {testResult.ok ? '连接成功' : '连接失败'}
              {testResult.latencyMs !== null && <span className="mono"> · 延迟 {testResult.latencyMs} ms</span>}
              {testResult.version && <span className="mono"> · FRP v{testResult.version.replace(/^v/i, '')}</span>}
            </div>
            <div className="test-result-msg">{testResult.message}</div>
            {testResult.ok && (
              <div className="flex flex-wrap gap-6 mt-6">
                {testResult.capabilities.api && <Badge variant="teal">原生 API</Badge>}
                {testResult.capabilities.store && <Badge variant="blue">Store 动态编排</Badge>}
                {testResult.capabilities.ssh && <Badge variant="amber">SSH 托管</Badge>}
                {testResult.capabilities.restart && <Badge variant="outline">可重启</Badge>}
              </div>
            )}
          </div>
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => setTestResult(null)}>
            收起
          </button>
        </div>
      )}

      {formError && <div className="inline-alert inline-alert-error mb-12">{formError}</div>}

      <div className="form-section">
        <div className="form-section-title">基础信息</div>
        {!isEdit ? (
          <div className="kind-picker">
            <button
              type="button"
              className={`kind-card${kind === 'frps' ? ' active' : ''}`}
              onClick={() => setKind('frps')}
            >
              <Server size={20} />
              <div>
                <div className="kind-card-title">frps 服务端</div>
                <div className="kind-card-desc">服务端隧道汇聚 · 客户端发现 · 代理统计</div>
              </div>
            </button>
            <button
              type="button"
              className={`kind-card kind-card-amber${kind === 'frpc' ? ' active' : ''}`}
              onClick={() => setKind('frpc')}
            >
              <Monitor size={20} />
              <div>
                <div className="kind-card-title">frpc 客户端</div>
                <div className="kind-card-desc">边缘接入端 · Store 动态代理 · 配置热加载</div>
              </div>
            </button>
          </div>
        ) : (
          <div className="mb-12">
            <Badge variant={kind === 'frps' ? 'blue' : 'amber'}>{kind === 'frps' ? 'frps 服务端' : 'frpc 客户端'}</Badge>
            <span className="field-hint" style={{ display: 'inline', marginLeft: 8 }}>节点类型创建后不可修改</span>
          </div>
        )}

        <div className="grid-2">
          <Field
            label="所属分组（可选）"
            hint={
              !newClusterOpen ? (
                <button type="button" className="link-btn" onClick={() => setNewClusterOpen(true)}>
                  + 新建分组
                </button>
              ) : undefined
            }
          >
            <select className="select" value={clusterId} onChange={(e) => setClusterId(e.target.value)}>
              {clusters.length === 0 && <option value="">默认资源池</option>}
              {clusters.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="节点名称" required>
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={kind === 'frps' ? '如：华东主 frps-01' : '如：上海门店-frpc-01'} />
          </Field>
        </div>

        {newClusterOpen && (
          <div className="inline-create-bar mb-12">
            <input
              className="input"
              value={newClusterName}
              onChange={(e) => setNewClusterName(e.target.value)}
              placeholder="输入新分组名称（可选），如：门店接入"
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void createCluster();
                }
              }}
            />
            <button type="button" className="btn btn-primary btn-sm" onClick={createCluster} disabled={creatingCluster || !newClusterName.trim()}>
              {creatingCluster ? <Spinner size={13} /> : <Plus size={13} />} 创建并选中
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setNewClusterOpen(false)}>
              取消
            </button>
          </div>
        )}

        <Field
          label="管理端地址（webServer）"
          required
          hint={`填写 ${kind} 的 webServer 地址（需在配置中开启 webServer.addr / webServer.port 与账密）。示例：${kind === 'frps' ? 'http://203.0.113.10:7500' : 'http://10.0.1.21:7400'}`}
        >
          <input
            className="input font-mono"
            value={endpoint}
            onChange={(e) => setEndpoint(e.target.value)}
            onBlur={() => {
              if (sshEnabled && !sshHost) {
                try {
                  setSshHost(new URL(endpoint).hostname);
                } catch {
                  // ignore
                }
              }
            }}
            placeholder={kind === 'frps' ? 'http://203.0.113.10:7500' : 'http://10.0.1.21:7400'}
          />
        </Field>
      </div>

      <div className="form-section">
        <div className="form-section-title">认证与安全</div>
        <div className="grid-2">
          <Field label="API 用户名">
            <input className="input font-mono" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="webServer.user" autoComplete="off" />
          </Field>
          <Field label="API 密码" hint={node?.hasPassword ? '已保存加密凭据；测试或保存时留空则沿用原密码' : undefined}>
            <input
              type="password"
              className="input font-mono"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={isEdit ? '已保存凭据，留空则不修改' : 'webServer.password'}
              autoComplete="new-password"
            />
          </Field>
          <Field label="请求超时（毫秒）">
            <input type="number" min={1000} max={30000} step={500} className="input font-mono" value={timeoutMs} onChange={(e) => setTimeoutMs(e.target.value)} />
          </Field>
          <div className="pt-20">
            <Toggle checked={tlsSkipVerify} onChange={setTlsSkipVerify} label="跳过 HTTPS 证书校验" description="自签名证书的内网管理端建议开启" />
          </div>
        </div>
        <Field label="标签" className="mt-8">
          <TagInput tags={tags} onChange={setTags} suggestions={TAG_SUGGESTIONS} />
        </Field>
      </div>

      {kind === 'frpc' && (
        <div className="form-section">
          <div className="form-section-title" style={{ justifyContent: 'space-between' }}>
            <span>拓扑关联（可选，用于精确对齐 frps）</span>
            <button
              type="button"
              className="btn btn-outline btn-xs"
              onClick={handleFetchConfigLink}
              disabled={configLinking || testing || saving || !hasRole('operator')}
              title={endpoint.trim() ? '连接 frpc 管理接口读取 config 中的 serverAddr / serverPort / clientID 并自动关联已纳管 frps' : '请先填写管理端地址 endpoint'}
            >
              {configLinking ? <Spinner size={12} /> : <Link2 size={12} />}
              {configLinking ? '正在读取 frpc 配置…' : '读取 frpc 配置自动关联'}
            </button>
          </div>
          <div className="grid-2">
            <Field label="上游 frps 节点" hint="选择已纳管 frps 后自动带出 serverAddr / serverPort，并写入拓扑关联">
              <select className="select" value={upstreamNodeId} onChange={(e) => applyUpstreamFrps(e.target.value)}>
                <option value="">手动填写 / 自动匹配</option>
                {upstreamNodeId && !frpsNodes.some((n) => n.id === upstreamNodeId) && (
                  <option value={upstreamNodeId}>已关联节点（{upstreamNodeId}）</option>
                )}
                {frpsNodes
                  .filter((n) => n.id !== node?.id)
                  .map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name}（{frpsHostOf(n) || n.endpoint}:{frpsDefaultPort(n)}）
                    </option>
                  ))}
              </select>
            </Field>
            <Field label="目标 frps 地址 serverAddr" hint={frpsNodes.length > 0 ? '可直接选择下拉候选中的已有 frps，也可手动输入地址' : undefined}>
              <input
                className="input font-mono"
                list={FRPS_ADDR_LIST_ID}
                value={serverAddr}
                onChange={(e) => handleServerAddrChange(e.target.value)}
                placeholder="frps.example.com 或内网 IP"
              />
              <datalist id={FRPS_ADDR_LIST_ID}>
                {frpsAddrOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </datalist>
            </Field>
            <Field label="服务端口 serverPort" hint={bindPortLoading ? '正在获取目标 frps 实际监听端口…' : undefined}>
              <input
                type="number"
                className="input font-mono"
                value={serverPort}
                onChange={(e) => {
                  portFetchSeqRef.current += 1;
                  setBindPortLoading(false);
                  serverPortRef.current = e.target.value;
                  setServerPort(e.target.value);
                }}
                placeholder="7000"
              />
            </Field>
            <Field label="客户端标识 clientId" hint="对应 frpc.toml 中 clientID，用于与 frps 上报客户端精确对齐">
              <input className="input font-mono" value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="store-shanghai-001" />
            </Field>
          </div>
        </div>
      )}

      <div className="form-section collapsible-section">
        <div className="form-section-title clickable" onClick={() => setSshOpen((v) => !v)}>
          <span className="flex items-center gap-8">
            {sshOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            <Terminal size={15} className="text-amber" />
            可选 SSH 托管
            <span className="field-hint" style={{ marginLeft: 4 }}>用于改 frps.toml、重启 systemd 服务与离线清理</span>
          </span>
          <Toggle checked={sshEnabled} onChange={(v) => { setSshEnabled(v); if (v) setSshOpen(true); }} compact />
        </div>
        {sshOpen && (
          <div className="ssh-panel-body">
            <div className="mb-12">
              <Toggle
                checked={sshEnabled}
                onChange={(v) => {
                  setSshEnabled(v);
                  if (v && !sshHost) {
                    try {
                      setSshHost(new URL(endpoint).hostname);
                    } catch {
                      // ignore
                    }
                  }
                }}
                label="启用 SSH 托管（用于 frps 改配置/重启与进程重启）"
                description="服务端通过 ssh2 白名单命令连接，不支持任意 shell 透传"
              />
            </div>
            <div className="grid-3">
              <Field label="SSH 主机 sshHost" required={sshEnabled}>
                <input
                  className="input font-mono"
                  value={sshHost}
                  onChange={(e) => setSshHost(e.target.value)}
                  placeholder="默认同管理地址 IP"
                />
              </Field>
              <Field label="SSH 端口">
                <input type="number" className="input font-mono" value={sshPort} onChange={(e) => setSshPort(e.target.value)} />
              </Field>
              <Field label="SSH 用户" required={sshEnabled}>
                <input className="input font-mono" value={sshUser} onChange={(e) => setSshUser(e.target.value)} />
              </Field>
            </div>
            <div className="grid-2 mt-10">
              <Field label="认证方式">
                <select className="select" value={sshAuthType} onChange={(e) => setSshAuthType(e.target.value as 'password' | 'key')}>
                  <option value="password">密码认证</option>
                  <option value="key">私钥认证 (Private Key)</option>
                </select>
              </Field>
              {sshAuthType === 'password' ? (
                <Field label="SSH 密码" hint={node?.hasSshSecret && sshAuthType === node.sshAuthType ? '已保存 SSH 凭据，留空不修改' : undefined}>
                  <input type="password" className="input font-mono" value={sshPassword} onChange={(e) => setSshPassword(e.target.value)} placeholder={isEdit ? '留空保留已保存凭据' : 'SSH 登录密码'} autoComplete="new-password" />
                </Field>
              ) : (
                <Field label="SSH 私钥 (PEM)" hint={node?.hasSshSecret && sshAuthType === node.sshAuthType ? '已保存私钥，留空不修改' : undefined}>
                  <textarea className="textarea font-mono" rows={3} value={sshPrivateKey} onChange={(e) => setSshPrivateKey(e.target.value)} placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" />
                </Field>
              )}
            </div>
            <div className="grid-2 mt-10">
              <Field label="远端配置路径 configPath" hint="仅允许绝对路径，禁止包含 ..">
                <input className="input font-mono" value={configPath} onChange={(e) => setConfigPath(e.target.value)} placeholder={effectiveConfigPath} />
              </Field>
              <Field label="systemd 服务名 serviceName">
                <input className="input font-mono" value={serviceName} onChange={(e) => setServiceName(e.target.value)} placeholder={effectiveServiceName} />
              </Field>
            </div>
            <div className="mt-10">
              <Toggle checked={useSudo} onChange={setUseSudo} label="sudo 提权" description="远端命令使用 sudo -n 免密执行（需远端用户已配置 NOPASSWD）" />
            </div>
          </div>
        )}
      </div>

      <div className="text-xs text-muted flex items-center gap-6 mt-8">
        <ShieldCheck size={13} /> 所有密码与私钥均以 AES-256-GCM 加密落库，接口与页面永不回显明文。
      </div>
    </Modal>
  );
}
