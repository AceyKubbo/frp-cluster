import React, { useEffect, useMemo, useState } from 'react';
import {
  Server,
  Monitor,
  ShieldCheck,
  Terminal,
  CheckCircle2,
  XCircle,
  Eye,
  Rocket,
  RefreshCw,
  ChevronDown,
  ChevronRight,
  KeyRound,
} from 'lucide-react';
import type { ClusterDto, NodeDto, NodeKind, SshDeployInput, SshDeployPlan, SshDeployResult } from '../../../shared/types';
import { DEFAULT_DEPLOY_FRP_VERSION } from '../../../shared/types';
import { get, post } from '../../api/client';
import { Modal, Field, Toggle, TagInput, Spinner, Badge, CodeTextarea, CopyButton } from '../ui';
import { useAuth, useToast, useUI } from '../../context/AppContext';
import { errMsg } from '../../utils/format';

const TAG_SUGGESTIONS = ['SSH部署', '生产', '核心业务', '边缘站点', '华东', '海外'];
const ARCH_OPTIONS = [
  { value: '', label: '自动检测（uname -m）' },
  { value: 'amd64', label: 'amd64（x86_64）' },
  { value: 'arm64', label: 'arm64（aarch64）' },
  { value: 'arm', label: 'arm（armv7 / armv6）' },
  { value: '386', label: '386（i386 / i686）' },
  { value: 'riscv64', label: 'riscv64' },
  { value: 'loong64', label: 'loong64（loongarch64）' },
];

function generatePassword(): string {
  const bytes = new Uint8Array(12);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let bin = '';
  bytes.forEach((b) => {
    bin += String.fromCharCode(b);
  });
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function formatUrlHost(host: string): string {
  const h = host.trim();
  if (!h) return '<SSH 主机>';
  if (h.includes(':') && !h.startsWith('[')) return `[${h}]`;
  return h;
}

function hostnameOfEndpoint(endpoint: string): string {
  try {
    return new URL(endpoint).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
}

export function SshDeployModal({
  onClose,
  onDone,
}: {
  onClose: () => void;
  onDone?: () => void;
}) {
  const toast = useToast();
  const { hasRole } = useAuth();
  const { bumpNodesVersion } = useUI();

  const [kind, setKind] = useState<NodeKind>('frps');
  const [clusters, setClusters] = useState<ClusterDto[]>([]);
  const [frpsNodes, setFrpsNodes] = useState<NodeDto[]>([]);
  const [clusterId, setClusterId] = useState('');
  const [name, setName] = useState('');
  const [tags, setTags] = useState<string[]>(['SSH部署']);

  const [sshHost, setSshHost] = useState('');
  const [sshPort, setSshPort] = useState('22');
  const [sshUser, setSshUser] = useState('root');
  const [sshAuthType, setSshAuthType] = useState<'password' | 'key'>('password');
  const [sshPassword, setSshPassword] = useState('');
  const [sshPrivateKey, setSshPrivateKey] = useState('');
  const [useSudo, setUseSudo] = useState(false);

  const [version, setVersion] = useState(DEFAULT_DEPLOY_FRP_VERSION);
  const [arch, setArch] = useState('');
  const [binaryPath, setBinaryPath] = useState('/usr/local/bin/frps');
  const [configPath, setConfigPath] = useState('/etc/frp/frps.toml');
  const [serviceName, setServiceName] = useState('frps');
  const [downloadBaseUrl, setDownloadBaseUrl] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [bindPort, setBindPort] = useState('7000');
  const [webServerAddr, setWebServerAddr] = useState('0.0.0.0');
  const [webServerPort, setWebServerPort] = useState('7500');
  const [webServerUser, setWebServerUser] = useState('admin');
  const [webServerPassword, setWebServerPassword] = useState(generatePassword());
  const [authToken, setAuthToken] = useState('');

  const [serverAddr, setServerAddr] = useState('');
  const [serverPort, setServerPort] = useState('7000');
  const [clientId, setClientId] = useState('');
  const [upstreamNodeId, setUpstreamNodeId] = useState('');
  const [storeEnabled, setStoreEnabled] = useState(true);
  const [storePath, setStorePath] = useState('/var/lib/frp/store.json');

  const [endpoint, setEndpoint] = useState('');
  const [tlsSkipVerify, setTlsSkipVerify] = useState(false);
  const [autoAdopt, setAutoAdopt] = useState(true);

  const [plan, setPlan] = useState<SshDeployPlan | null>(null);
  const [planning, setPlanning] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const [result, setResult] = useState<SshDeployResult | null>(null);
  const [formError, setFormError] = useState('');

  useEffect(() => {
    let mounted = true;
    get<ClusterDto[]>('/clusters')
      .then((list) => {
        if (!mounted) return;
        setClusters(list);
        setClusterId((prev) => prev || list.find((c) => c.name === '默认资源池')?.id || list[0]?.id || '');
      })
      .catch(() => {});
    get<NodeDto[]>('/nodes', { kind: 'frps' })
      .then((list) => {
        if (mounted) setFrpsNodes(list);
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, []);

  const switchKind = (next: NodeKind) => {
    if (next === kind) return;
    setKind(next);
    setBinaryPath(`/usr/local/bin/${next}`);
    setConfigPath(`/etc/frp/${next}.toml`);
    setServiceName(next);
    setWebServerPort(next === 'frps' ? '7500' : '7400');
    setPlan(null);
    setFormError('');
  };

  const selectUpstream = (id: string) => {
    setUpstreamNodeId(id);
    if (!id) return;
    const up = frpsNodes.find((n) => n.id === id);
    if (!up) return;
    const host = up.serverAddr || hostnameOfEndpoint(up.endpoint);
    if (host) setServerAddr(host);
    if (up.serverPort) setServerPort(String(up.serverPort));
    if (!clientId.trim() && name.trim()) setClientId(name.trim());
  };

  const effectiveEndpoint = useMemo(() => {
    if (endpoint.trim()) return endpoint.trim();
    return `http://${formatUrlHost(sshHost)}:${webServerPort || (kind === 'frps' ? '7500' : '7400')}`;
  }, [endpoint, sshHost, webServerPort, kind]);

  const buildPayload = (): SshDeployInput => {
    const body: SshDeployInput = {
      kind,
      sshHost: sshHost.trim(),
      sshPort: Number(sshPort) || 22,
      sshUser: sshUser.trim(),
      sshAuthType,
      useSudo,
      version: version.trim(),
      arch: arch.trim() || undefined,
      binaryPath: binaryPath.trim(),
      configPath: configPath.trim(),
      serviceName: serviceName.trim(),
      downloadBaseUrl: downloadBaseUrl.trim() || undefined,
      bindPort: Number(bindPort) || 7000,
      webServerAddr: webServerAddr.trim(),
      webServerPort: Number(webServerPort) || (kind === 'frps' ? 7500 : 7400),
      webServerUser: webServerUser.trim(),
      webServerPassword,
      authToken,
      name: name.trim() || undefined,
      clusterId: clusterId || undefined,
      tags,
      endpoint: endpoint.trim() || undefined,
      tlsSkipVerify,
      autoAdopt,
    };
    if (kind === 'frpc') {
      body.serverAddr = serverAddr.trim();
      body.serverPort = Number(serverPort) || 7000;
      body.clientId = clientId.trim() || undefined;
      body.upstreamNodeId = upstreamNodeId || null;
      body.storeEnabled = storeEnabled;
      body.storePath = storeEnabled ? storePath.trim() || undefined : undefined;
    } else if (serverAddr.trim()) {
      body.serverAddr = serverAddr.trim();
    }
    if (sshAuthType === 'password') body.sshPassword = sshPassword;
    else body.sshPrivateKey = sshPrivateKey;
    return body;
  };

  const validate = (): string => {
    if (!sshHost.trim()) return '请填写 SSH 主机地址';
    if (!sshUser.trim()) return '请填写 SSH 登录用户';
    const sp = Number(sshPort);
    if (!Number.isInteger(sp) || sp < 1 || sp > 65535) return 'SSH 端口需为 1 ~ 65535 的整数';
    if (sshAuthType === 'password' && !sshPassword) return '请填写 SSH 登录密码，或切换为私钥认证';
    if (sshAuthType === 'key' && !sshPrivateKey.trim()) return '请粘贴 SSH 私钥';
    if (!version.trim()) return '请填写 frp 版本号';
    const wp = Number(webServerPort);
    if (!Number.isInteger(wp) || wp < 1 || wp > 65535) return 'webServer 端口需为 1 ~ 65535 的整数';
    if (kind === 'frps') {
      const bp = Number(bindPort);
      if (!Number.isInteger(bp) || bp < 1 || bp > 65535) return 'frps bindPort 需为 1 ~ 65535 的整数';
      if (bp === wp) return 'webServer 端口不能与 frps bindPort 相同';
    }
    if (kind === 'frpc') {
      if (!serverAddr.trim()) return '请填写 frps 地址 serverAddr（或选择已纳管的上游 frps 节点自动带出）';
      const cp = Number(serverPort);
      if (!Number.isInteger(cp) || cp < 1 || cp > 65535) return 'frps 服务端口 serverPort 需为 1 ~ 65535 的整数';
    }
    if (endpoint.trim()) {
      try {
        const u = new URL(endpoint.trim());
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return '纳管 endpoint 仅支持 http:// 或 https:// 协议';
      } catch {
        return '纳管 endpoint 格式不正确，应为类似 http://203.0.113.10:7500 的完整 URL';
      }
    }
    return '';
  };

  const handlePlan = async () => {
    setFormError('');
    const err = validate();
    if (err) {
      setFormError(err);
      toast.warning('请检查表单', err);
      return;
    }
    setPlanning(true);
    try {
      const p = await post<SshDeployPlan>('/nodes/deploy/plan', buildPayload());
      setPlan(p);
    } catch (e) {
      toast.error('生成配置预览失败', errMsg(e));
    } finally {
      setPlanning(false);
    }
  };

  const handleDeploy = async () => {
    setFormError('');
    const err = validate();
    if (err) {
      setFormError(err);
      toast.warning('请检查表单', err);
      return;
    }
    if (!hasRole('operator')) {
      toast.error('当前角色为只读权限，无法执行 SSH 部署');
      return;
    }
    setDeploying(true);
    setResult(null);
    setPlan(null);
    try {
      const res = await post<SshDeployResult>('/nodes/deploy', buildPayload());
      setResult(res);
      if (res.ok) {
        if (res.probe && !res.probe.ok) {
          toast.warning('部署完成，但管理接口未探测通过', res.message);
        } else {
          toast.success('SSH 部署成功', res.message);
        }
        bumpNodesVersion();
        onDone?.();
      } else {
        toast.error('SSH 部署失败', res.message);
        if (res.node) {
          bumpNodesVersion();
          onDone?.();
        }
      }
    } catch (e) {
      toast.error('SSH 部署请求失败', errMsg(e));
    } finally {
      setDeploying(false);
    }
  };

  const resetForAnother = () => {
    setResult(null);
    setPlan(null);
    setFormError('');
    setSshPassword('');
    setSshPrivateKey('');
    setWebServerPassword(generatePassword());
  };

  const footer = result ? (
    <div className="modal-footer-split">
      <div>
        <button type="button" className="btn btn-outline" onClick={resetForAnother}>
          <RefreshCw size={14} /> 再部署一台
        </button>
      </div>
      <div className="flex items-center gap-10">
        <button type="button" className="btn btn-primary" onClick={onClose}>
          完成
        </button>
      </div>
    </div>
  ) : (
    <div className="modal-footer-split">
      <div>
        <button type="button" className="btn btn-outline" onClick={handlePlan} disabled={planning || deploying}>
          {planning ? <Spinner size={14} /> : <Eye size={14} />}
          {planning ? '正在生成预览…' : '预览配置'}
        </button>
      </div>
      <div className="flex items-center gap-10">
        <button type="button" className="btn btn-outline" onClick={onClose} disabled={deploying}>
          取消
        </button>
        <button type="button" className="btn btn-primary" onClick={handleDeploy} disabled={deploying || planning}>
          {deploying ? <Spinner size={14} /> : <Rocket size={14} />}
          {deploying ? '正在 SSH 部署…' : autoAdopt ? '部署并纳管' : '仅部署'}
        </button>
      </div>
    </div>
  );

  return (
    <Modal
      title="SSH 一键部署 frps / frpc"
      subtitle="远程安装官方发布包、生成配置、注册 systemd 服务并自动纳入面板管理"
      onClose={onClose}
      width={880}
      closeOnMask={!deploying}
      footer={footer}
    >
      {result ? (
        <div className="deploy-result-wrap">
          <div className={`test-result-bar ${result.ok ? 'ok' : 'fail'}`}>
            {result.ok ? <CheckCircle2 size={20} /> : <XCircle size={20} />}
            <div className="test-result-main">
              <div className="test-result-title">
                {result.ok ? '部署完成' : '部署失败'}
                <span className="mono"> · {result.kind} v{result.version}</span>
                {result.arch && <span className="mono"> · {result.arch}</span>}
              </div>
              <div className="test-result-msg">{result.message}</div>
              <div className="flex flex-wrap gap-6 mt-8">
                <Badge variant={result.kind === 'frps' ? 'blue' : 'amber'}>{result.kind}</Badge>
                {result.adopted && <Badge variant="teal">{result.adopted === 'created' ? '已新接入面板' : '已更新面板节点'}</Badge>}
                {result.probe && (
                  <Badge variant={result.probe.ok ? 'teal' : 'outline'}>
                    {result.probe.ok ? `管理接口可达${result.probe.latencyMs !== null ? ` · ${result.probe.latencyMs} ms` : ''}` : '管理接口未探测通过'}
                  </Badge>
                )}
              </div>
            </div>
          </div>

          {result.generatedWebServerPassword && (
            <div className="inline-alert inline-alert-info mt-12">
              <div className="flex items-center justify-between gap-10 flex-wrap">
                <div>
                  已自动生成 webServer 管理密码：
                  <code className="mono">{result.generatedWebServerPassword}</code>
                  <div className="field-hint">仅本次显示；面板已使用 AES-256-GCM 加密保存，可在节点详情中使用。</div>
                </div>
                <CopyButton text={result.generatedWebServerPassword} label="复制密码" />
              </div>
            </div>
          )}

          {result.probe && !result.probe.ok && (
            <div className="inline-alert inline-alert-warning mt-12">
              远端服务已安装并启动，但面板暂时无法访问管理接口：{result.probe.message || '连接失败'}。
              请检查远端防火墙是否放行管理端口，以及纳管 endpoint 是否填写正确（当前：{result.endpoint}）。
            </div>
          )}

          {result.node && (
            <div className="deploy-node-card mt-12">
              <div className="deploy-node-card-title">已纳入面板管理</div>
              <div className="deploy-kv-grid">
                <div><span className="text-muted">节点名称</span><span>{result.node.name}</span></div>
                <div><span className="text-muted">管理地址</span><span className="mono">{result.node.endpoint}</span></div>
                <div><span className="text-muted">管理账号</span><span className="mono">{result.node.username}</span></div>
                <div><span className="text-muted">SSH 托管</span><span className="mono">{result.node.sshUser}@{result.node.sshHost}:{result.node.sshPort}</span></div>
                <div><span className="text-muted">二进制路径</span><span className="mono">{result.binaryPath}</span></div>
                <div><span className="text-muted">配置文件</span><span className="mono">{result.configPath}</span></div>
                <div><span className="text-muted">systemd 服务</span><span className="mono">{result.serviceName}.service</span></div>
                <div><span className="text-muted">部署版本</span><span className="mono">v{result.version}{result.arch ? ` · ${result.arch}` : ''}</span></div>
              </div>
            </div>
          )}

          <div className="form-section mt-12">
            <div className="form-section-title">执行步骤</div>
            <div className="deploy-steps">
              {result.steps.map((s) => (
                <div key={s.id} className={`deploy-step deploy-step-${s.status}`}>
                  <div className="deploy-step-icon">
                    {s.status === 'ok' && <CheckCircle2 size={16} />}
                    {s.status === 'failed' && <XCircle size={16} />}
                    {s.status === 'skipped' && <span className="deploy-step-skip">–</span>}
                  </div>
                  <div className="deploy-step-main">
                    <div className="deploy-step-label">{s.label}</div>
                    <div className="deploy-step-msg">{s.message}</div>
                  </div>
                  <Badge variant={s.status === 'ok' ? 'teal' : s.status === 'failed' ? 'red' : 'outline'}>
                    {s.status === 'ok' ? '成功' : s.status === 'failed' ? '失败' : '跳过'}
                  </Badge>
                </div>
              ))}
            </div>
          </div>

          {result.output && (result.output.stderr || result.output.stdout) && (
            <details className="deploy-output mt-12">
              <summary>查看远程命令输出（排障用）</summary>
              <pre className="guide-code-pre">{result.output.stderr || result.output.stdout}</pre>
            </details>
          )}
        </div>
      ) : (
        <>
          {formError && <div className="inline-alert inline-alert-error mb-12">{formError}</div>}
          {deploying && (
            <div className="inline-alert inline-alert-info mb-12">
              正在通过 SSH 在远端下载安装包、写入配置并重启服务，通常需要 10~60 秒，请勿关闭弹窗…
            </div>
          )}

          <div className="form-section">
            <div className="form-section-title">部署目标</div>
            <div className="kind-picker">
              <button
                type="button"
                className={`kind-card${kind === 'frps' ? ' active' : ''}`}
                onClick={() => switchKind('frps')}
                disabled={deploying}
              >
                <Server size={20} />
                <div>
                  <div className="kind-card-title">frps 服务端</div>
                  <div className="kind-card-desc">监听 bindPort · 提供 webServer 管理端 · 汇聚客户端</div>
                </div>
              </button>
              <button
                type="button"
                className={`kind-card kind-card-amber${kind === 'frpc' ? ' active' : ''}`}
                onClick={() => switchKind('frpc')}
                disabled={deploying}
              >
                <Monitor size={20} />
                <div>
                  <div className="kind-card-title">frpc 客户端</div>
                  <div className="kind-card-desc">连接指定 frps · 开启 Store 动态编排 · 可选自动关联上游</div>
                </div>
              </button>
            </div>

            <div className="grid-2 mt-10">
              <Field label="所属分组（可选）">
                <select className="select" value={clusterId} onChange={(e) => setClusterId(e.target.value)} disabled={deploying}>
                  {clusters.length === 0 && <option value="">默认资源池</option>}
                  {clusters.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="节点名称（可选）" hint={`留空自动命名为 ${kind}-<SSH 主机>`}>
                <input
                  className="input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={kind === 'frps' ? '如：华东主 frps-01' : '如：上海门店-frpc-01'}
                  disabled={deploying}
                />
              </Field>
            </div>
            <Field label="标签" className="mt-8">
              <TagInput tags={tags} onChange={setTags} suggestions={TAG_SUGGESTIONS} />
            </Field>
          </div>

          <div className="form-section">
            <div className="form-section-title flex items-center gap-8">
              <Terminal size={15} className="text-amber" /> SSH 连接
            </div>
            <div className="grid-3">
              <Field label="SSH 主机地址" required>
                <input
                  className="input font-mono"
                  value={sshHost}
                  onChange={(e) => setSshHost(e.target.value)}
                  placeholder="如：203.0.113.10 或 node.example.com"
                  disabled={deploying}
                />
              </Field>
              <Field label="SSH 端口">
                <input
                  type="number"
                  className="input font-mono"
                  value={sshPort}
                  onChange={(e) => setSshPort(e.target.value)}
                  disabled={deploying}
                />
              </Field>
              <Field label="SSH 用户" required>
                <input
                  className="input font-mono"
                  value={sshUser}
                  onChange={(e) => setSshUser(e.target.value)}
                  placeholder="root"
                  disabled={deploying}
                />
              </Field>
            </div>
            <div className="grid-2 mt-10">
              <Field label="认证方式">
                <select
                  className="select"
                  value={sshAuthType}
                  onChange={(e) => setSshAuthType(e.target.value as 'password' | 'key')}
                  disabled={deploying}
                >
                  <option value="password">密码认证</option>
                  <option value="key">私钥认证 (Private Key)</option>
                </select>
              </Field>
              {sshAuthType === 'password' ? (
                <Field label="SSH 登录密码" required hint="仅用于本次 SSH 部署；部署成功后加密保存到节点 SSH 托管凭据">
                  <input
                    type="password"
                    className="input font-mono"
                    value={sshPassword}
                    onChange={(e) => setSshPassword(e.target.value)}
                    placeholder="SSH 登录密码"
                    autoComplete="new-password"
                    disabled={deploying}
                  />
                </Field>
              ) : (
                <Field label="SSH 私钥 (PEM)" required hint="支持 OpenSSH / RSA PEM 私钥，部署后加密保存">
                  <textarea
                    className="textarea font-mono"
                    rows={4}
                    value={sshPrivateKey}
                    onChange={(e) => setSshPrivateKey(e.target.value)}
                    placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                    disabled={deploying}
                  />
                </Field>
              )}
            </div>
            <div className="mt-10">
              <Toggle
                checked={useSudo}
                onChange={setUseSudo}
                disabled={deploying}
                label="sudo 提权"
                description="非 root 用户需要开启：远端命令使用 sudo -n 免密执行（需配置 NOPASSWD）"
              />
            </div>
          </div>

          <div className="form-section">
            <div className="form-section-title">管理端（webServer）与认证</div>
            <div className="grid-3">
              <Field label="监听地址 webServer.addr" hint="0.0.0.0 表示监听所有网卡">
                <input
                  className="input font-mono"
                  value={webServerAddr}
                  onChange={(e) => setWebServerAddr(e.target.value)}
                  placeholder="0.0.0.0"
                  disabled={deploying}
                />
              </Field>
              <Field label="管理端口 webServer.port" required>
                <input
                  type="number"
                  className="input font-mono"
                  value={webServerPort}
                  onChange={(e) => setWebServerPort(e.target.value)}
                  disabled={deploying}
                />
              </Field>
              <Field label="管理用户名 webServer.user" required>
                <input
                  className="input font-mono"
                  value={webServerUser}
                  onChange={(e) => setWebServerUser(e.target.value)}
                  disabled={deploying}
                />
              </Field>
            </div>
            <div className="grid-2 mt-10">
              <Field
                label="管理密码 webServer.password"
                required
                hint="用于面板直连管理端；留空时服务端也会自动生成随机强密码"
              >
                <div className="flex items-center gap-6">
                  <input
                    className="input font-mono"
                    value={webServerPassword}
                    onChange={(e) => setWebServerPassword(e.target.value)}
                    placeholder="留空自动生成"
                    autoComplete="new-password"
                    disabled={deploying}
                  />
                  <button
                    type="button"
                    className="btn btn-outline btn-sm"
                    onClick={() => setWebServerPassword(generatePassword())}
                    disabled={deploying}
                    title="重新生成随机密码"
                  >
                    <RefreshCw size={13} /> 随机
                  </button>
                </div>
              </Field>
              <Field label="客户端认证令牌 auth.token（可选）" hint="frps 与 frpc 需填写一致的令牌；留空则不启用 token 认证">
                <input
                  className="input font-mono"
                  value={authToken}
                  onChange={(e) => setAuthToken(e.target.value)}
                  placeholder="留空表示不启用"
                  autoComplete="off"
                  disabled={deploying}
                />
              </Field>
            </div>
          </div>

          {kind === 'frps' ? (
            <div className="form-section">
              <div className="form-section-title">frps 服务端配置</div>
              <div className="grid-2">
                <Field label="服务监听端口 bindPort" required hint="frpc 将连接此端口，需在防火墙放行">
                  <input
                    type="number"
                    className="input font-mono"
                    value={bindPort}
                    onChange={(e) => setBindPort(e.target.value)}
                    disabled={deploying}
                  />
                </Field>
                <Field label="frp 版本" required hint="从官方 GitHub Releases 下载对应架构发布包">
                  <input
                    className="input font-mono"
                    value={version}
                    onChange={(e) => setVersion(e.target.value)}
                    placeholder={DEFAULT_DEPLOY_FRP_VERSION}
                    disabled={deploying}
                  />
                </Field>
              </div>
            </div>
          ) : (
            <div className="form-section">
              <div className="form-section-title">frpc 客户端配置</div>
              <div className="grid-2">
                <Field label="上游 frps 节点（可选）" hint="选择已纳管 frps 后自动带出 serverAddr / serverPort，并写入拓扑关联">
                  <select
                    className="select"
                    value={upstreamNodeId}
                    onChange={(e) => selectUpstream(e.target.value)}
                    disabled={deploying}
                  >
                    <option value="">不关联 / 手动填写</option>
                    {frpsNodes.map((n) => (
                      <option key={n.id} value={n.id}>
                        {n.name}（{n.serverAddr || hostnameOfEndpoint(n.endpoint) || n.endpoint}）
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="frps 地址 serverAddr" required>
                  <input
                    className="input font-mono"
                    value={serverAddr}
                    onChange={(e) => setServerAddr(e.target.value)}
                    placeholder="frps.example.com 或公网 IP"
                    disabled={deploying}
                  />
                </Field>
              </div>
              <div className="grid-3 mt-10">
                <Field label="frps 服务端口 serverPort" required>
                  <input
                    type="number"
                    className="input font-mono"
                    value={serverPort}
                    onChange={(e) => setServerPort(e.target.value)}
                    disabled={deploying}
                  />
                </Field>
                <Field label="客户端标识 clientID" hint="留空自动生成 frpc-<SSH 主机>">
                  <input
                    className="input font-mono"
                    value={clientId}
                    onChange={(e) => setClientId(e.target.value)}
                    placeholder="如：shop-sh-01"
                    disabled={deploying}
                  />
                </Field>
                <Field label="frp 版本" required>
                  <input
                    className="input font-mono"
                    value={version}
                    onChange={(e) => setVersion(e.target.value)}
                    placeholder={DEFAULT_DEPLOY_FRP_VERSION}
                    disabled={deploying}
                  />
                </Field>
              </div>
              <div className="grid-2 mt-10">
                <div className="pt-8">
                  <Toggle
                    checked={storeEnabled}
                    onChange={setStoreEnabled}
                    disabled={deploying}
                    label="启用 Store 动态配置"
                    description="写入 [store] path，用于在面板中动态增删代理与 Visitor"
                  />
                </div>
                {storeEnabled && (
                  <Field label="Store 数据文件路径" hint="必须为绝对路径，部署时自动创建所在目录">
                    <input
                      className="input font-mono"
                      value={storePath}
                      onChange={(e) => setStorePath(e.target.value)}
                      placeholder="/var/lib/frp/store.json"
                      disabled={deploying}
                    />
                  </Field>
                )}
              </div>
            </div>
          )}

          <div className="form-section">
            <div className="form-section-title">纳管设置</div>
            <Toggle
              checked={autoAdopt}
              onChange={setAutoAdopt}
              disabled={deploying}
              label="部署成功后自动纳入面板管理"
              description="写入节点表并加密保存管理密码与 SSH 凭据；若同类型同 endpoint 节点已存在则自动覆盖更新"
            />
            {autoAdopt && (
              <div className="grid-2 mt-10">
                <Field
                  label="纳管管理地址 endpoint（可选）"
                  hint={`留空按 SSH 主机与 webServer 端口自动拼接，当前：${effectiveEndpoint}`}
                >
                  <input
                    className="input font-mono"
                    value={endpoint}
                    onChange={(e) => setEndpoint(e.target.value)}
                    placeholder={effectiveEndpoint}
                    disabled={deploying}
                  />
                </Field>
                <div className="pt-20">
                  <Toggle
                    checked={tlsSkipVerify}
                    onChange={setTlsSkipVerify}
                    disabled={deploying}
                    label="跳过 HTTPS 证书校验"
                    description="管理地址使用自签名 HTTPS 时开启"
                  />
                </div>
              </div>
            )}
          </div>

          <div className="form-section collapsible-section">
            <div className="form-section-title clickable" onClick={() => setAdvancedOpen((v) => !v)}>
              <span className="flex items-center gap-8">
                {advancedOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                高级部署选项
                <span className="field-hint" style={{ marginLeft: 4 }}>架构、安装路径、systemd 服务名与下载源</span>
              </span>
            </div>
            {advancedOpen && (
              <div className="ssh-panel-body">
                <div className="grid-3">
                  <Field label="CPU 架构" hint="默认自动检测远端 uname -m">
                    <select className="select" value={arch} onChange={(e) => setArch(e.target.value)} disabled={deploying}>
                      {ARCH_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="二进制安装路径" hint="以 / 开头且文件名以 frps / frpc 开头">
                    <input
                      className="input font-mono"
                      value={binaryPath}
                      onChange={(e) => setBinaryPath(e.target.value)}
                      placeholder={`/usr/local/bin/${kind}`}
                      disabled={deploying}
                    />
                  </Field>
                  <Field label="systemd 服务名" hint="将注册为 <serviceName>.service">
                    <input
                      className="input font-mono"
                      value={serviceName}
                      onChange={(e) => setServiceName(e.target.value)}
                      placeholder={kind}
                      disabled={deploying}
                    />
                  </Field>
                </div>
                <div className="grid-2 mt-10">
                  <Field label="配置文件路径" hint="必须为安全绝对路径，禁止包含 ..；已存在时自动备份">
                    <input
                      className="input font-mono"
                      value={configPath}
                      onChange={(e) => setConfigPath(e.target.value)}
                      placeholder={`/etc/frp/${kind}.toml`}
                      disabled={deploying}
                    />
                  </Field>
                  <Field
                    label="下载地址模板（可选）"
                    hint="默认 https://github.com/fatedier/frp/releases/download/v{{version}}；支持 {{version}} / {{arch}} / {{kind}} / {{asset}}"
                  >
                    <input
                      className="input font-mono"
                      value={downloadBaseUrl}
                      onChange={(e) => setDownloadBaseUrl(e.target.value)}
                      placeholder="留空使用官方 GitHub Releases"
                      disabled={deploying}
                    />
                  </Field>
                </div>
              </div>
            )}
          </div>

          {plan && (
            <div className="form-section">
              <div className="form-section-title flex items-center justify-between">
                <span>配置预览</span>
                <Badge variant="teal">部署前确认</Badge>
              </div>
              <div className="deploy-plan-meta">
                <div><span className="text-muted">目标</span><span className="mono">{plan.nodeName}</span></div>
                <div><span className="text-muted">版本 / 架构</span><span className="mono">v{plan.version} · {plan.arch === 'auto' ? '自动检测' : plan.arch}</span></div>
                <div><span className="text-muted">安装路径</span><span className="mono">{plan.binaryPath}</span></div>
                <div><span className="text-muted">配置文件</span><span className="mono">{plan.configPath}</span></div>
                <div><span className="text-muted">systemd 服务</span><span className="mono">{plan.serviceName}.service</span></div>
                <div><span className="text-muted">纳管地址</span><span className="mono">{plan.endpoint}</span></div>
              </div>
              {plan.warnings.length > 0 && (
                <div className="inline-alert inline-alert-warning mt-10">
                  <div className="font-semibold mb-4">注意事项</div>
                  <ul className="deploy-plan-warnings">
                    {plan.warnings.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="mt-10">
                <div className="field-hint mb-6">将写入 {plan.configPath} 的 TOML 配置（敏感字段仅用于本次预览，不会在日志中输出）：</div>
                <CodeTextarea value={plan.configToml} onChange={() => {}} readOnly height={220} />
              </div>
            </div>
          )}

          <div className="text-xs text-muted flex items-center gap-6 mt-8">
            <ShieldCheck size={13} /> 部署通过 SSH 白名单命令完成：下载并校验官方发布包 → 安装二进制 → 写入配置 → 注册 systemd 服务并启动 → 自动纳管探测。
            <KeyRound size={13} /> 所有密码与私钥均以 AES-256-GCM 加密落库，接口与页面永不回显明文。
          </div>
        </>
      )}
    </Modal>
  );
}
