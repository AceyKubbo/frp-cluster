import React, { useMemo, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  Globe,
  Laptop,
  Link2,
  Plus,
  Server,
  Settings2,
  ShieldCheck,
  Shuffle,
  X,
  XCircle,
} from 'lucide-react';
import type { NodeDto } from '../../../shared/types';
import { post } from '../../api/client';
import { Badge, CopyButton, Modal, Spinner, Toggle } from '../ui';
import { useToast, useUI } from '../../context/AppContext';
import { errMsg } from '../../utils/format';
import { randomSecret } from '../nodes/ProxyEditorModal';
import {
  CHANNEL_PROTOCOLS,
  buildChannelProxyDefinitions,
  buildChannelVisitorDefinitions,
  defaultBindPortFor,
  deriveChannelNames,
  isSecretChannelProtocol,
  summarizeProxyDefinition,
  summarizeVisitorDefinition,
  usesXtcp,
  validateChannelDraft,
  type ChannelDraft,
  type ChannelPayload,
  type ChannelProtocol,
} from './channelSetup';

type DeliverChannel = 'store' | 'config';

interface VisitorEntry {
  key: string;
  clientId: string;
  bindAddr: string;
  bindPort: string;
}

let visitorKeySeq = 0;
function nextVisitorKey(): string {
  visitorKeySeq += 1;
  return `ve-${visitorKeySeq}`;
}

const KNOWN_DEFAULT_BIND_PORTS = ['', '13389', '13390', '15353'];

function mergeVisitorEntries(list: VisitorEntry[], additions: Array<{ clientId: string; bindAddr: string; bindPort: string }>): VisitorEntry[] {
  const next = list.map((e) => ({ ...e }));
  const remaining: typeof additions = [];
  for (const item of additions) {
    const emptyIdx = next.findIndex((e) => !e.clientId);
    if (emptyIdx >= 0) {
      next[emptyIdx] = { ...next[emptyIdx], ...item };
    } else {
      remaining.push(item);
    }
  }
  for (const item of remaining) {
    next.push({ key: nextVisitorKey(), ...item });
  }
  return next;
}

interface OpResult {
  label: string;
  ok: boolean;
  skipped?: boolean;
  via?: DeliverChannel;
  error?: string;
}

const PROTOCOL_FLOW_DESC: Record<ChannelProtocol, string> = {
  tcp: 'TCP 端口映射：代理端内网端口 → frps 公网端口，只需在代理端创建配置',
  udp: 'UDP 端口映射：代理端 UDP 服务 → frps 公网端口，只需在代理端创建配置',
  http: 'HTTP 域名映射：通过域名经 frps 访问内网 Web 服务，只需在代理端创建配置',
  https: 'HTTPS 域名映射：通过域名经 frps 安全访问内网 Web 服务，只需在代理端创建配置',
  stcp: 'STCP 加密共享：代理端共享内网服务，访客端凭同一密钥从本机端口访问（不占 frps 公网端口）',
  sudp: 'SUDP 加密共享（UDP）：代理端共享 UDP 服务，访客端凭同一密钥从本机端口访问（不占公网端口）',
  xtcp: 'XTCP 点对点打洞：访客端与代理端优先 NAT 穿透直连，不经 frps 中转流量（凭密钥访问）',
};

function preferredChannel(node: NodeDto, role: 'proxy' | 'visitor'): DeliverChannel | 'auto' {
  const storeAvailable = node.capabilities ? Boolean(node.capabilities.store) : true;
  if (!storeAvailable) return 'config';
  if (role === 'visitor' && node.capabilities?.storeVisitor === false) return 'config';
  return 'auto';
}

function shouldFallbackToConfig(err: unknown): boolean {
  const status = Number((err as { status?: unknown } | null)?.status || 0);
  if (status === 404 || status === 405 || status === 501) return true;
  const message = err instanceof Error ? err.message : errMsg(err, '');
  return status === 422 && /store/i.test(message);
}

async function createProxyOnNode(node: NodeDto, proxy: ChannelPayload): Promise<DeliverChannel> {
  const preferStore = preferredChannel(node, 'proxy') === 'auto';
  if (preferStore) {
    try {
      await post(`/nodes/${encodeURIComponent(node.id)}/store/proxies`, { proxy });
      return 'store';
    } catch (err) {
      if (!shouldFallbackToConfig(err)) throw err;
    }
  }
  await post(`/nodes/${encodeURIComponent(node.id)}/config/proxies`, { proxy, reload: true });
  return 'config';
}

async function createVisitorOnNode(node: NodeDto, visitor: ChannelPayload): Promise<DeliverChannel> {
  const preferStore = preferredChannel(node, 'visitor') === 'auto';
  if (preferStore) {
    try {
      await post(`/nodes/${encodeURIComponent(node.id)}/store/visitors`, { visitor });
      return 'store';
    } catch (err) {
      if (!shouldFallbackToConfig(err)) throw err;
    }
  }
  await post(`/nodes/${encodeURIComponent(node.id)}/config/visitors`, { visitor, reload: true });
  return 'config';
}

function modeLabel(node: NodeDto, role: 'proxy' | 'visitor'): string {
  return preferredChannel(node, role) === 'config' ? 'TOML' : 'Store';
}

function CompactField({
  label,
  note,
  required,
  children,
  className = '',
}: {
  label: React.ReactNode;
  note?: React.ReactNode;
  required?: boolean;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={`field channel-field ${className}`}>
      <div className="field-label channel-field-label">
        <span className="channel-field-title">
          {label}
          {required && <span className="field-required">*</span>}
        </span>
        {note && <span className="channel-field-note">{note}</span>}
      </div>
      {children}
    </div>
  );
}

export function ChannelCreateModal({
  nodes,
  initialProxyNodeId,
  onClose,
  onSaved,
}: {
  nodes: NodeDto[];
  initialProxyNodeId?: string;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const toast = useToast();
  const { bumpNodesVersion, openNodeForm } = useUI();

  const [addedNodes, setAddedNodes] = useState<NodeDto[]>([]);
  const frpcNodes = useMemo(() => {
    const map = new Map<string, NodeDto>();
    (nodes || []).forEach((n) => {
      if (n.kind === 'frpc') map.set(n.id, n);
    });
    addedNodes.forEach((n) => {
      if (n.kind === 'frpc') map.set(n.id, n);
    });
    return Array.from(map.values());
  }, [nodes, addedNodes]);
  const [proxyNodeId, setProxyNodeId] = useState<string>(() =>
    initialProxyNodeId && frpcNodes.some((n) => n.id === initialProxyNodeId) ? initialProxyNodeId : '',
  );
  const [visitorEntries, setVisitorEntries] = useState<VisitorEntry[]>(() => [
    { key: nextVisitorKey(), clientId: '', bindAddr: '127.0.0.1', bindPort: defaultBindPortFor('tcp') },
  ]);
  const [draft, setDraft] = useState<ChannelDraft>(() => ({
    name: '',
    protocol: 'tcp',
    xtcpFallback: false,
    localIP: '127.0.0.1',
    localPort: '8080',
    remotePort: '20080',
    customDomains: '',
    subdomain: '',
    secretKey: randomSecret(),
    allowUsers: '',
    bindAddr: '127.0.0.1',
    bindPort: defaultBindPortFor('tcp'),
    xtcpProtocol: 'quic',
    keepTunnelOpen: false,
    fallbackTimeoutMs: '1000',
  }));
  const [showMore, setShowMore] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [progress, setProgress] = useState('');
  const [results, setResults] = useState<OpResult[]>([]);

  const proxyNode = useMemo(() => frpcNodes.find((n) => n.id === proxyNodeId), [frpcNodes, proxyNodeId]);
  const visitorNodes = useMemo(() => frpcNodes.filter((n) => n.id !== proxyNodeId), [frpcNodes, proxyNodeId]);

  const secret = isSecretChannelProtocol(draft.protocol);
  const xtcpEnabled = usesXtcp(draft);
  const isHttpLike = draft.protocol === 'http' || draft.protocol === 'https';
  const hasMoreOptions = secret || isHttpLike;
  const names = deriveChannelNames(draft.name, draft.protocol, draft.xtcpFallback);
  const previewProxyDefs = draft.name.trim() ? buildChannelProxyDefinitions(draft) : [];

  const visitorNodeIds = useMemo(() => {
    const set = new Set<string>();
    visitorEntries.forEach((e) => {
      if (e.clientId) set.add(e.clientId);
    });
    return Array.from(set);
  }, [visitorEntries]);
  const selectedVisitorNodes = useMemo(
    () => visitorNodeIds.map((id) => frpcNodes.find((n) => n.id === id)).filter((n): n is NodeDto => Boolean(n)),
    [visitorNodeIds, frpcNodes],
  );
  const remainingVisitorOptions = useMemo(
    () => visitorNodes.filter((n) => !visitorNodeIds.includes(n.id)),
    [visitorNodes, visitorNodeIds],
  );

  const buildVisitorDefsFor = (bindAddr: string, bindPort: string) =>
    buildChannelVisitorDefinitions({ ...draft, bindAddr, bindPort });
  const entryVisitorPreviews = secret
    ? visitorEntries.map((entry) => ({ entry, defs: buildVisitorDefsFor(entry.bindAddr, entry.bindPort) }))
    : [];
  const visitorDefsPerClientCount = secret ? buildChannelVisitorDefinitions(draft).length : 0;
  const totalOps = previewProxyDefs.length + visitorDefsPerClientCount * visitorNodeIds.length;
  const okCount = results.filter((r) => r.ok).length;
  const hasFailures = results.length > 0 && results.some((r) => !r.ok);

  const visitorPortsPreview = (() => {
    if (visitorEntries.length === 0) return '';
    const ports = Array.from(new Set(visitorEntries.map((e) => e.bindPort.trim() || '?')));
    return ports.slice(0, 3).join(', ') + (ports.length > 3 ? ` +${ports.length - 3}` : '');
  })();

  const publicAccessText = (() => {
    if (draft.protocol === 'tcp' || draft.protocol === 'udp') {
      return `${proxyNode?.serverAddr || 'frps地址'}:${draft.remotePort.trim() || '?'}`;
    }
    const domains = draft.customDomains
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (domains.length) return domains[0];
    if (draft.subdomain.trim()) return draft.subdomain.trim();
    return '';
  })();

  const moreSummary = (() => {
    const parts: string[] = [];
    if (draft.allowUsers.trim()) parts.push(`用户 ${draft.allowUsers.trim()}`);
    if (draft.subdomain.trim()) parts.push(`子域名 ${draft.subdomain.trim()}`);
    return parts.length ? parts.join(' · ') : '可选参数，一般无需修改';
  })();

  const connectorLabel = (() => {
    if (draft.protocol === 'stcp' && draft.xtcpFallback) return '打洞 + 回退';
    if (draft.protocol === 'xtcp') return 'P2P 打洞';
    return '加密隧道';
  })();

  const connectorSub = (() => {
    if (draft.protocol === 'stcp' && draft.xtcpFallback) return '失败回退 STCP';
    if (draft.protocol === 'xtcp') return '点对点直连';
    return '经 frps 中转';
  })();

  const setField = <K extends keyof ChannelDraft>(key: K, value: ChannelDraft[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setError('');
  };

  const handleProtocolChange = (protocol: ChannelProtocol) => {
    const wasSecret = isSecretChannelProtocol(draft.protocol);
    const willSecret = isSecretChannelProtocol(protocol);
    const nextFallback = protocol === 'stcp' ? draft.xtcpFallback : false;
    const next: ChannelDraft = { ...draft, protocol, xtcpFallback: nextFallback };
    if (willSecret && !wasSecret && (next.localPort === '8080' || !next.localPort)) {
      next.localPort = '22';
    }
    const oldDraftDefault = defaultBindPortFor(draft.protocol, draft.xtcpFallback);
    if (willSecret) {
      const bindWasDefault = KNOWN_DEFAULT_BIND_PORTS.includes(draft.bindPort) || draft.bindPort === oldDraftDefault;
      if (!wasSecret || bindWasDefault) next.bindPort = defaultBindPortFor(protocol, nextFallback);
    }
    setDraft(next);
    setVisitorEntries((prev) =>
      prev.map((e) => {
        const portIsDefault = KNOWN_DEFAULT_BIND_PORTS.includes(e.bindPort) || e.bindPort === oldDraftDefault;
        if (willSecret && (!wasSecret || portIsDefault)) {
          return { ...e, bindPort: defaultBindPortFor(protocol, nextFallback) };
        }
        return e;
      }),
    );
    setError('');
  };

  const handleXtcpFallbackChange = (checked: boolean) => {
    const oldDefault = defaultBindPortFor('stcp', draft.xtcpFallback);
    const nextDefault = defaultBindPortFor('stcp', checked);
    if (!draft.bindPort || draft.bindPort === oldDefault || draft.bindPort === '13389' || draft.bindPort === '13390') {
      setDraft((prev) => ({ ...prev, xtcpFallback: checked, bindPort: nextDefault }));
    } else {
      setDraft((prev) => ({ ...prev, xtcpFallback: checked }));
    }
    setVisitorEntries((prev) =>
      prev.map((e) => (!e.bindPort || e.bindPort === oldDefault || e.bindPort === '13389' || e.bindPort === '13390' ? { ...e, bindPort: nextDefault } : e)),
    );
    setError('');
  };

  const handleProxyChange = (id: string) => {
    setProxyNodeId(id);
    setVisitorEntries((prev) => prev.map((e) => (e.clientId === id ? { ...e, clientId: '' } : e)));
    setError('');
  };

  const updateVisitorEntry = (key: string, patch: Partial<Omit<VisitorEntry, 'key'>>) => {
    setVisitorEntries((prev) => prev.map((e) => (e.key === key ? { ...e, ...patch } : e)));
    setError('');
  };

  const addVisitorEntry = () => {
    setVisitorEntries((prev) => [
      ...prev,
      {
        key: nextVisitorKey(),
        clientId: '',
        bindAddr: draft.bindAddr || '127.0.0.1',
        bindPort: defaultBindPortFor(draft.protocol, draft.xtcpFallback),
      },
    ]);
    setError('');
  };

  const removeVisitorEntry = (key: string) => {
    setVisitorEntries((prev) => prev.filter((e) => e.key !== key));
    setError('');
  };

  const handleQuickAddVisitor = (val: string) => {
    if (!val) return;
    const currentIds = new Set(visitorNodeIds);
    const ids =
      val === '__all__'
        ? remainingVisitorOptions.map((n) => n.id)
        : !currentIds.has(val) && val !== proxyNodeId
          ? [val]
          : [];
    if (!ids.length) return;
    const additions = ids.map((clientId) => ({
      clientId,
      bindAddr: draft.bindAddr || '127.0.0.1',
      bindPort: defaultBindPortFor(draft.protocol, draft.xtcpFallback),
    }));
    setVisitorEntries((prev) => mergeVisitorEntries(prev, additions));
    setError('');
  };

  const handleOnboardVisitor = () => {
    if (!openNodeForm) return;
    openNodeForm({
      initialValues: {
        kind: 'frpc',
        serverAddr: proxyNode?.serverAddr || undefined,
        serverPort: proxyNode?.serverPort ?? undefined,
        clusterId: proxyNode?.clusterId || undefined,
      },
      onSaved: (saved) => {
        if (!saved || saved.kind !== 'frpc') return;
        setAddedNodes((prev) => (prev.some((n) => n.id === saved.id) ? prev : [...prev, saved]));
        setVisitorEntries((prev) =>
          mergeVisitorEntries(prev, [
            {
              clientId: saved.id,
              bindAddr: draft.bindAddr || '127.0.0.1',
              bindPort: defaultBindPortFor(draft.protocol, draft.xtcpFallback),
            },
          ]),
        );
        bumpNodesVersion();
        toast.success('已接入访客客户端', `${saved.name} 已添加为访客端`);
      },
    });
  };

  const validateVisitorEntries = (): string | null => {
    if (visitorEntries.length === 0) return '请至少添加一个访客端 Visitor（点击「添加访客端」）';
    for (let i = 0; i < visitorEntries.length; i++) {
      const e = visitorEntries[i];
      if (!e.clientId) return `请选择第 ${i + 1} 个访客端的目标客户端（多余的空行可点击右侧 × 移除）`;
      if (e.clientId === proxyNodeId) return `第 ${i + 1} 个访客端不能与代理端客户端相同`;
      if (visitorEntries.some((o, j) => j < i && o.clientId === e.clientId)) {
        return `第 ${i + 1} 个访客端与其他访客端重复选择了同一台客户端，请移除重复项`;
      }
      const bp = Number(e.bindPort);
      if (!Number.isInteger(bp) || bp < 1 || bp > 65535) {
        return `第 ${i + 1} 个访客端的本地监听端口 bindPort 必须是 1~65535 的整数`;
      }
    }
    return null;
  };

  const handleCreate = async () => {
    if (secret) {
      const entryError = validateVisitorEntries();
      if (entryError) {
        setError(entryError);
        return;
      }
    }
    const validation = validateChannelDraft(draft, { proxyNodeId, visitorNodeIds });
    if (validation) {
      setError(validation);
      return;
    }
    if (!proxyNode) {
      setError('请选择代理端所在 frpc 客户端');
      return;
    }
    setSaving(true);
    setError('');
    setResults([]);
    setProgress('准备创建通道…');

    const proxyDefs = buildChannelProxyDefinitions(draft);
    const visitorTasks = secret
      ? visitorEntries.map((e) => {
          const vNode = frpcNodes.find((n) => n.id === e.clientId)!;
          return { vNode, defs: buildVisitorDefsFor(e.bindAddr, e.bindPort) };
        })
      : [];
    const total = proxyDefs.length + visitorTasks.reduce((sum, t) => sum + t.defs.length, 0);
    const opResults: OpResult[] = [];

    const pushSkippedVisitors = (reason: string) => {
      for (const task of visitorTasks) {
        for (const def of task.defs) {
          opResults.push({
            label: `访客端 · ${task.vNode.name} · ${String(def.name)}`,
            ok: false,
            skipped: true,
            error: reason,
          });
        }
      }
    };

    try {
      let proxyFailed = false;
      for (const def of proxyDefs) {
        const label = `代理端 · ${proxyNode.name} · ${String(def.name)}`;
        setProgress(`正在创建 ${Math.min(opResults.length + 1, total)}/${total} · ${label}`);
        try {
          const via = await createProxyOnNode(proxyNode, def);
          opResults.push({ label, ok: true, via });
        } catch (err) {
          proxyFailed = true;
          opResults.push({ label, ok: false, error: errMsg(err, '代理端创建失败') });
        }
      }

      if (proxyFailed) {
        pushSkippedVisitors('代理端创建失败，未继续创建访客端 Visitor');
      } else {
        for (const { vNode, defs: visitorDefs } of visitorTasks) {
          let nodeFailed = false;
          for (const def of visitorDefs) {
            const label = `访客端 · ${vNode.name} · ${String(def.name)}`;
            if (nodeFailed) {
              opResults.push({
                label,
                ok: false,
                skipped: true,
                error: '同客户端前置 Visitor 创建失败，已跳过',
              });
              continue;
            }
            setProgress(`正在创建 ${Math.min(opResults.length + 1, total)}/${total} · ${label}`);
            try {
              const via = await createVisitorOnNode(vNode, def);
              opResults.push({ label, ok: true, via });
            } catch (err) {
              nodeFailed = true;
              opResults.push({ label, ok: false, error: errMsg(err, '访客端 Visitor 创建失败') });
            }
          }
        }
      }
    } finally {
      setProgress('');
      setResults(opResults);
      setSaving(false);
    }

    const succeeded = opResults.filter((r) => r.ok).length;
    if (succeeded > 0) {
      bumpNodesVersion();
      onSaved?.();
    }
    if (opResults.length > 0 && opResults.every((r) => r.ok)) {
      toast.success('通道已创建', `${draft.name.trim()} · 共 ${opResults.length} 项配置已下发`);
      onClose();
    } else {
      toast.error(
        '通道创建未全部成功',
        `成功 ${succeeded}/${opResults.length} 项，请查看创建结果明细`,
      );
    }
  };

  const regularProtocols = useMemo(() => CHANNEL_PROTOCOLS.filter((p) => p.group === '常规通道'), []);
  const secretProtocols = useMemo(() => CHANNEL_PROTOCOLS.filter((p) => p.group === '加密点对点通道'), []);

  const renderProtoPills = (items: typeof CHANNEL_PROTOCOLS) =>
    items.map((p) => (
      <button
        key={p.value}
        type="button"
        className={`channel-proto-pill${draft.protocol === p.value ? ' active' : ''}`}
        aria-pressed={draft.protocol === p.value}
        aria-label={p.label}
        title={p.desc}
        onClick={() => handleProtocolChange(p.value)}
      >
        {p.label}
      </button>
    ));

  return (
    <Modal
      title="新增通道"
      subtitle="常规协议映射到 frps 公网入口；STCP / SUDP / XTCP 同时下发代理端与访客端配置"
      onClose={() => {
        if (!saving) onClose();
      }}
      width={960}
      footer={
        <>
          {saving && progress && (
            <span className="channel-footer-progress text-xs text-muted mr-auto">
              <Spinner size={12} /> {progress}
            </span>
          )}
          <button type="button" className="btn btn-outline" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void handleCreate()}
            disabled={saving || frpcNodes.length === 0}
          >
            {saving ? <Spinner size={14} /> : <Plus size={14} />}
            {saving ? '创建中…' : `创建通道${totalOps > 0 ? `（${totalOps} 项）` : ''}`}
          </button>
        </>
      }
    >
      {frpcNodes.length === 0 && (
        <div className="inline-alert inline-alert-error mb-12">
          暂无已纳管 frpc 客户端，请先到「节点」页接入 frpc 后再创建通道。
        </div>
      )}

      <div className="channel-proto-bar" role="group" aria-label="通道协议">
        <div className="channel-proto-segment">
          <span className="channel-proto-seg-label">公网映射</span>
          <div className="channel-proto-pills">{renderProtoPills(regularProtocols)}</div>
        </div>
        <div className="channel-proto-segment channel-proto-segment-secret">
          <span className="channel-proto-seg-label">加密点对点</span>
          <div className="channel-proto-pills">{renderProtoPills(secretProtocols)}</div>
        </div>
      </div>
      <div className={`channel-proto-summary${secret ? ' secret' : ''}`}>
        {secret ? <ShieldCheck size={13} /> : <Globe size={13} />}
        <span>{PROTOCOL_FLOW_DESC[draft.protocol]}</span>
      </div>

      <div className={`channel-role-layout mt-12${secret ? ' has-visitor' : ''}`}>
      {/* 代理端：服务提供方 */}
      <section className="channel-role-card channel-role-proxy" aria-label="代理端">
        <div className="channel-role-head">
          <div className="channel-role-head-main">
            <span className="channel-role-icon">
              <Server size={15} />
            </span>
            <span className="channel-role-title">
              代理端 <span className="channel-role-sub">· 服务提供方</span>
            </span>
            <Badge variant="teal" mono>Proxy</Badge>
          </div>
          <div className="channel-role-head-side">
            <span>运行被访问内网服务的机器</span>
          </div>
        </div>

        <div className="channel-role-body">
          <div className={secret ? 'channel-role-stack' : 'channel-grid-2'}>
            <CompactField label="通道名称" required note={draft.name.trim() ? `代理名 ${names.proxyName}` : undefined}>
              <input
                className="input font-mono"
                aria-label="通道名称"
                value={draft.name}
                onChange={(e) => setField('name', e.target.value)}
                placeholder={secret ? '如 secret-ssh' : '如 ssh-tcp'}
              />
            </CompactField>

            <CompactField
              label="所在客户端"
              required
              note={proxyNode ? `自动下发 ${modeLabel(proxyNode, 'proxy')}` : 'frpc 客户端'}
            >
              <select
                className="select"
                aria-label="Proxy 客户端"
                value={proxyNodeId}
                onChange={(e) => handleProxyChange(e.target.value)}
              >
                <option value="">请选择代理端 frpc</option>
                {frpcNodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name} · {n.clusterName || '未分组'}{n.status === 'offline' ? '（离线）' : ''}
                  </option>
                ))}
              </select>
            </CompactField>

            <CompactField label="本地服务地址" required note="内网服务 IP : 端口">
              <div className="channel-addr-input">
                <input
                  className="input font-mono"
                  aria-label="本地 IP"
                  value={draft.localIP}
                  onChange={(e) => setField('localIP', e.target.value)}
                  placeholder="127.0.0.1"
                />
                <span className="channel-addr-sep mono">:</span>
                <input
                  type="number"
                  className="input font-mono channel-port-input"
                  aria-label="本地端口"
                  value={draft.localPort}
                  onChange={(e) => setField('localPort', e.target.value)}
                  placeholder="22"
                />
              </div>
            </CompactField>

            {(draft.protocol === 'tcp' || draft.protocol === 'udp') && (
              <CompactField label="远端端口 remotePort" required note="frps 公网监听端口">
                <input
                  type="number"
                  className="input font-mono"
                  aria-label="远端端口"
                  value={draft.remotePort}
                  onChange={(e) => setField('remotePort', e.target.value)}
                  placeholder="20080"
                />
              </CompactField>
            )}

            {isHttpLike && (
              <CompactField label="绑定域名 customDomains" note="多个用逗号分隔">
                <input
                  className="input font-mono"
                  aria-label="绑定域名"
                  value={draft.customDomains}
                  onChange={(e) => setField('customDomains', e.target.value)}
                  placeholder="app.example.com"
                />
              </CompactField>
            )}

            {secret && (
              <CompactField label="预共享密钥 secretKey" required note="访客端自动共用">
                <div className="channel-key-input">
                  <input
                    type="text"
                    className="input font-mono"
                    aria-label="预共享密钥"
                    value={draft.secretKey}
                    onChange={(e) => setField('secretKey', e.target.value)}
                    placeholder="输入或随机生成密钥"
                  />
                  <button
                    type="button"
                    className="btn btn-outline btn-sm"
                    title="随机生成强密钥"
                    onClick={() => setField('secretKey', randomSecret())}
                  >
                    <Shuffle size={13} /> 随机
                  </button>
                  <CopyButton text={draft.secretKey} />
                </div>
              </CompactField>
            )}
          </div>

          {!secret && (
            <div className="channel-public-bar">
              <div className="channel-public-main">
                <Globe size={13} className="text-teal" />
                <span className="channel-public-label">{draft.protocol === 'tcp' || draft.protocol === 'udp' ? '公网访问入口' : '域名访问入口'}</span>
                <span className="mono channel-public-value">
                  {publicAccessText || '填写绑定域名或子域名后生成'}
                </span>
              </div>
              {publicAccessText && <CopyButton text={publicAccessText} />}
            </div>
          )}

          {draft.protocol === 'stcp' && (
            <label
              className="channel-inline-check"
              title="代理端额外创建 XTCP 代理；每台访客端同时创建 XTCP 主 Visitor 与 STCP 回退 Visitor（bindPort=-1）"
            >
              <input
                type="checkbox"
                aria-label="同时创建 XTCP 打洞通道"
                checked={draft.xtcpFallback}
                onChange={(e) => handleXtcpFallbackChange(e.target.checked)}
              />
              <span className="channel-inline-check-text">
                <ShieldCheck size={13} className="text-violet" />
                <strong>同时开启 XTCP 打洞加速</strong>
                <span className="channel-inline-check-sub">打洞失败自动回退 STCP（额外下发 XTCP 配置）</span>
              </span>
            </label>
          )}
        </div>
      </section>

      {secret && (
        <>
          {/* 左右连接指示：两端通过 serverName 与同一密钥互通 */}
          <div className="channel-role-connector" aria-label={`通过 serverName ${names.proxyName || '通道名称'} 关联两端`}>
            <span className="channel-connector-badge">
              <Link2 size={15} />
            </span>
            <span className="channel-connector-label">{connectorLabel}</span>
            <span className="channel-connector-sub">{connectorSub}</span>
            <span className="channel-connector-server" title={`访客端通过 serverName = ${names.proxyName || '通道名称'} 找到该代理端`}>
              <span className="channel-connector-server-key">serverName</span>
              <span className="mono channel-connector-server-val">{names.proxyName || '…'}</span>
            </span>
          </div>

          {/* 访客端：服务访问方 */}
          <section className="channel-role-card channel-role-visitor" aria-label="访客端">
            <div className="channel-role-head">
              <div className="channel-role-head-main">
                <span className="channel-role-icon">
                  <Laptop size={15} />
                </span>
                <span className="channel-role-title">
                  访客端 <span className="channel-role-sub">· 服务访问方</span>
                </span>
                <Badge variant="violet" mono>Visitor</Badge>
              </div>
              <div className="channel-role-head-side">
                <span className="channel-visitor-count-tag">{visitorEntries.length} 个访客端</span>
                <button type="button" className="btn btn-outline btn-xs channel-visitor-add-top-btn" onClick={addVisitorEntry}>
                  <Plus size={12} /> 添加访客端
                </button>
              </div>
            </div>

            <div className="channel-role-body">
              <div className="channel-visitor-1n-hint">
                <span>1 个代理端对应 N 个访客端，每条独立下发到对应客户端</span>
                <span className="channel-1n-key-tag">密钥已共用</span>
              </div>

              {visitorEntries.length === 0 ? (
                <div className="channel-client-empty mt-8">尚未添加访客端，点击下方「添加访客端」添加访问机器</div>
              ) : (
                <div className="channel-visitor-entries" role="group" aria-label="访客端列表">
                  {visitorEntries.map((entry, idx) => {
                    const targetNode = entry.clientId ? frpcNodes.find((n) => n.id === entry.clientId) : undefined;
                    const epAddr = entry.bindAddr.trim() || '127.0.0.1';
                    const epPreview = `${epAddr}:${entry.bindPort.trim() || '?'}`;
                    return (
                      <div key={entry.key} className={`channel-visitor-entry${!entry.clientId ? ' unassigned' : ''}`}>
                        <div className="channel-visitor-entry-head">
                          <span className="channel-visitor-entry-no">访客端 {idx + 1}</span>
                          <span className={`channel-visitor-entry-target${targetNode ? '' : ' muted'}`} title={targetNode?.endpoint}>
                            {targetNode ? targetNode.name : '未选择客户端'}
                          </span>
                          <span className="channel-visitor-entry-addr" title={`业务程序在该机器访问 ${epPreview}`}>
                            <span className="mono">{epPreview}</span>
                            <CopyButton text={epPreview} size={11} />
                          </span>
                          <button
                            type="button"
                            className="channel-entry-remove"
                            aria-label={`移除访客端 ${idx + 1}`}
                            title="移除此访客端"
                            onClick={() => removeVisitorEntry(entry.key)}
                          >
                            <X size={13} />
                          </button>
                        </div>
                        <div className="channel-visitor-entry-fields">
                          <select
                            className="select"
                            aria-label={`访客客户端 ${idx + 1}`}
                            value={entry.clientId}
                            onChange={(e) => updateVisitorEntry(entry.key, { clientId: e.target.value })}
                          >
                            <option value="">选择目标客户端</option>
                            {visitorNodes.map((n) => {
                              const usedByOther = visitorEntries.some((o) => o.key !== entry.key && o.clientId === n.id);
                              return (
                                <option key={n.id} value={n.id} disabled={usedByOther}>
                                  {n.name} · {n.clusterName || '未分组'}
                                  {n.status === 'offline' ? '（离线）' : ''}
                                  {usedByOther ? '（已添加）' : ''}
                                </option>
                              );
                            })}
                          </select>
                          <div className="channel-addr-input" title="此访客端在本机监听的 IP 与端口">
                            <input
                              className="input font-mono"
                              aria-label={`访客绑定地址 ${idx + 1}`}
                              value={entry.bindAddr}
                              onChange={(e) => updateVisitorEntry(entry.key, { bindAddr: e.target.value })}
                              placeholder="127.0.0.1"
                            />
                            <span className="channel-addr-sep mono">:</span>
                            <input
                              type="number"
                              className="input font-mono channel-port-input"
                              aria-label={`访客监听端口 ${idx + 1}`}
                              value={entry.bindPort}
                              onChange={(e) => updateVisitorEntry(entry.key, { bindPort: e.target.value })}
                              placeholder={defaultBindPortFor(draft.protocol, draft.xtcpFallback)}
                            />
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="channel-visitor-add-bar">
                <button type="button" className="channel-add-visitor-dashed" aria-label="再添加一个访客端" onClick={addVisitorEntry}>
                  <Plus size={13} /> 继续添加访客端
                </button>
                <select
                  className="select"
                  aria-label="快速添加访客客户端"
                  value=""
                  disabled={remainingVisitorOptions.length === 0}
                  onChange={(e) => {
                    handleQuickAddVisitor(e.target.value);
                    e.target.value = '';
                  }}
                >
                  <option value="">批量添加…</option>
                  {remainingVisitorOptions.length > 1 && (
                    <option value="__all__">全部未选（{remainingVisitorOptions.length} 台）</option>
                  )}
                  {remainingVisitorOptions.map((n) => (
                    <option key={n.id} value={n.id}>{n.name}</option>
                  ))}
                </select>
              </div>

              <div className="channel-visitor-onboard-line">
                <span>列表里没有要用的机器？现场接入新 frpc 后会自动加为访客端</span>
                <button type="button" className="btn btn-ghost btn-xs" onClick={handleOnboardVisitor}>
                  + 接入新客户端
                </button>
              </div>

              {xtcpEnabled && (
                <div className="channel-xtcp-row mt-10">
                  <div className="channel-xtcp-item">
                    <span className="channel-xtcp-label">打洞协议</span>
                    <select
                      className="select select-sm font-mono"
                      aria-label="XTCP 打洞协议"
                      value={draft.xtcpProtocol}
                      onChange={(e) => setField('xtcpProtocol', e.target.value === 'kcp' ? 'kcp' : 'quic')}
                    >
                      <option value="quic">quic</option>
                      <option value="kcp">kcp</option>
                    </select>
                  </div>
                  {draft.protocol === 'stcp' && draft.xtcpFallback && (
                    <div className="channel-xtcp-item">
                      <span className="channel-xtcp-label">回退超时 ms</span>
                      <input
                        type="number"
                        className="input input-sm font-mono"
                        aria-label="XTCP 回退超时"
                        value={draft.fallbackTimeoutMs}
                        onChange={(e) => setField('fallbackTimeoutMs', e.target.value)}
                        placeholder="1000"
                      />
                    </div>
                  )}
                  <div className="channel-xtcp-toggle" title="定期检测并提前打洞，降低首次连接延迟（keepTunnelOpen）">
                    <Toggle
                      checked={draft.keepTunnelOpen}
                      onChange={(v) => setField('keepTunnelOpen', v)}
                      label="保持隧道常驻"
                      compact
                    />
                  </div>
                </div>
              )}
            </div>
          </section>
        </>
      )}
      </div>

      {(error || hasFailures) && (
        <div className="mt-12">
          {error && (
            <div className="inline-alert inline-alert-error" role="alert">
              {error}
            </div>
          )}
          {hasFailures && (
            <div className={`channel-result-panel${error ? ' mt-8' : ''}`} role="status">
              <div className="channel-result-head">
                <strong>创建结果</strong>
                <span className="mono">成功 {okCount} / {results.length}</span>
              </div>
              <div className="channel-result-list">
                {results.map((r, idx) => (
                  <div key={`${idx}-${r.label}`} className={`channel-result-row ${r.ok ? 'ok' : 'fail'}`}>
                    {r.ok ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                    <span className="channel-result-label">{r.label}</span>
                    {r.via && <span className="channel-result-via mono">{r.via === 'store' ? 'Store' : 'TOML'}</span>}
                    {!r.ok && <span className="channel-result-err">{r.error}</span>}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* 链路速览 + 按需展开配置明细 */}
      <div className="channel-flow-strip mt-12">
        <div className="channel-flow-main">
          <Badge variant={secret ? 'violet' : 'teal'} mono>{draft.protocol.toUpperCase()}</Badge>
          <span className="channel-flow-node proxy mono" title={proxyNode ? `代理端 ${proxyNode.name}` : '未选择代理端客户端'}>
            <Server size={11} />
            {proxyNode ? proxyNode.name : '未选代理端'} {draft.localIP.trim() || '127.0.0.1'}:{draft.localPort || '?'}
          </span>
          <span className="channel-flow-arrow">
            <span>{secret ? (xtcpEnabled ? '打洞/加密' : '加密') : 'frps'}</span>
            <ArrowRight size={13} />
          </span>
          {secret ? (
            <span className="channel-flow-node visitor mono">
              <Laptop size={11} />
              {visitorNodeIds.length > 0 ? `${visitorNodeIds.length} 台访客端` : '未选访客端'}
              {visitorPortsPreview ? ` · 端口 ${visitorPortsPreview}` : ''}
            </span>
          ) : (
            <span className="channel-flow-node public mono">
              <Globe size={11} />
              {publicAccessText || '未填域名/子域名'}
            </span>
          )}
        </div>
        <div className="channel-flow-foot">
          <span>
            优先 Store 下发，不支持自动写 frpc.toml · 共 {totalOps} 项配置
            {secret && names.visitorName ? ` · 访客名 ${names.visitorName}` : ''}
          </span>
          <div className="channel-flow-actions">
            {hasMoreOptions && (
              <button
                type="button"
                className={`channel-utility-btn${showMore ? ' active' : ''}`}
                aria-expanded={showMore}
                title={moreSummary}
                onClick={() => setShowMore((v) => !v)}
              >
                <Settings2 size={12} />
                更多选项
                {(draft.allowUsers.trim() || draft.subdomain.trim()) && <span className="channel-more-dot" aria-hidden="true" />}
              </button>
            )}
            <button
              type="button"
              className={`channel-utility-btn${showDetails ? ' active' : ''}`}
              aria-expanded={showDetails}
              onClick={() => setShowDetails((v) => !v)}
            >
              配置明细 <ChevronDown size={12} className={`channel-chevron${showDetails ? ' open' : ''}`} />
            </button>
          </div>
        </div>

        {hasMoreOptions && showMore && (
          <div className="channel-more-inline">
            <div className="channel-grid-2">
              {secret && (
                <CompactField
                  label="允许访问用户 allowUsers"
                  note="逗号分隔 · 留空不限制"
                  className={isHttpLike ? '' : 'col-span-2'}
                >
                  <input
                    className="input font-mono"
                    aria-label="允许访问用户"
                    value={draft.allowUsers}
                    onChange={(e) => setField('allowUsers', e.target.value)}
                    placeholder="alice, bob（留空不限制）"
                  />
                </CompactField>
              )}
              {isHttpLike && (
                <CompactField
                  label="子域名 subdomain（可选）"
                  note="需 frps 配置 subdomainHost"
                  className={secret ? '' : 'col-span-2'}
                >
                  <input
                    className="input font-mono"
                    aria-label="子域名"
                    value={draft.subdomain}
                    onChange={(e) => setField('subdomain', e.target.value)}
                    placeholder="shop01"
                  />
                </CompactField>
              )}
            </div>
          </div>
        )}

        {showDetails && (
          <div className="channel-detail-body">
            <div className="channel-preview-block">
              <div className="channel-preview-row">
                <Badge variant="teal" mono>代理端</Badge>
                <div className="channel-preview-items">
                  <div className="channel-preview-target">{proxyNode ? proxyNode.name : '未选择代理端客户端'}</div>
                  {(previewProxyDefs.length ? previewProxyDefs : [{ name: '(填写名称后生成)', type: draft.protocol }]).map((def, i) => (
                    <div
                      key={`${String(def.name)}-${i}`}
                      className="channel-preview-item mono"
                      title={previewProxyDefs.length ? summarizeProxyDefinition(def) : undefined}
                    >
                      {previewProxyDefs.length ? summarizeProxyDefinition(def) : '填写通道名称后自动生成代理端定义'}
                    </div>
                  ))}
                </div>
              </div>
              {secret && (
                <div className="channel-preview-row">
                  <Badge variant="violet" mono>访客端</Badge>
                  <div className="channel-preview-items">
                    {entryVisitorPreviews.length === 0 ? (
                      <div className="channel-preview-target">尚未添加访客端</div>
                    ) : (
                      entryVisitorPreviews.map(({ entry, defs }, idx) => {
                        const targetNode = entry.clientId ? frpcNodes.find((n) => n.id === entry.clientId) : undefined;
                        return (
                          <div key={entry.key} className="channel-preview-group">
                            <div className="channel-preview-target">
                              #{idx + 1} {targetNode ? targetNode.name : '（未选择客户端）'}
                            </div>
                            {defs.map((def, i) => (
                              <div key={`${String(def.name)}-${i}`} className="channel-preview-item mono" title={summarizeVisitorDefinition(def)}>
                                {summarizeVisitorDefinition(def)}
                              </div>
                            ))}
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              )}
            </div>
            {secret && draft.protocol === 'stcp' && draft.xtcpFallback && (
              <div className="inline-alert inline-alert-info mt-8 text-xs">
                <strong>STCP + XTCP 回退链路：</strong>
                每台访客端通过 XTCP 主 Visitor（{names.xtcpVisitorName || '…'}）访问 {names.xtcpProxyName || '…'}；
                打洞失败时自动回退到 STCP Visitor（{names.stcpVisitorName || '…'}）访问 {names.proxyName || '…'}。
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
