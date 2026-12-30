import React, { useMemo, useState } from 'react';
import { CheckCircle2, Plus, ShieldCheck, Shuffle, XCircle } from 'lucide-react';
import type { NodeDto } from '../../../shared/types';
import { post } from '../../api/client';
import { Badge, Field, Modal, Spinner, StatusDot, Toggle } from '../ui';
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

interface OpResult {
  label: string;
  ok: boolean;
  skipped?: boolean;
  via?: DeliverChannel;
  error?: string;
}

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
  const { bumpNodesVersion } = useUI();

  const frpcNodes = useMemo(() => (nodes || []).filter((n) => n.kind === 'frpc'), [nodes]);
  const [proxyNodeId, setProxyNodeId] = useState<string>(() =>
    initialProxyNodeId && frpcNodes.some((n) => n.id === initialProxyNodeId) ? initialProxyNodeId : '',
  );
  const [visitorNodeIds, setVisitorNodeIds] = useState<string[]>([]);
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
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [progress, setProgress] = useState('');
  const [results, setResults] = useState<OpResult[]>([]);

  const proxyNode = useMemo(() => frpcNodes.find((n) => n.id === proxyNodeId), [frpcNodes, proxyNodeId]);
  const visitorNodes = useMemo(() => frpcNodes.filter((n) => n.id !== proxyNodeId), [frpcNodes, proxyNodeId]);
  const selectedVisitorNodes = useMemo(
    () => visitorNodes.filter((n) => visitorNodeIds.includes(n.id)),
    [visitorNodes, visitorNodeIds],
  );

  const secret = isSecretChannelProtocol(draft.protocol);
  const xtcpEnabled = usesXtcp(draft);
  const names = deriveChannelNames(draft.name, draft.protocol, draft.xtcpFallback);
  const previewProxyDefs = draft.name.trim() ? buildChannelProxyDefinitions(draft) : [];
  const previewVisitorDefs = draft.name.trim() && secret ? buildChannelVisitorDefinitions(draft) : [];
  const totalOps = previewProxyDefs.length + previewVisitorDefs.length * selectedVisitorNodes.length;
  const okCount = results.filter((r) => r.ok).length;
  const hasFailures = results.length > 0 && results.some((r) => !r.ok);

  const setField = <K extends keyof ChannelDraft>(key: K, value: ChannelDraft[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setError('');
  };

  const handleProtocolChange = (protocol: ChannelProtocol) => {
    setDraft((prev) => {
      const wasSecret = isSecretChannelProtocol(prev.protocol);
      const willSecret = isSecretChannelProtocol(protocol);
      const nextFallback = protocol === 'stcp' ? prev.xtcpFallback : false;
      const next: ChannelDraft = { ...prev, protocol, xtcpFallback: nextFallback };
      if (willSecret && !wasSecret && (next.localPort === '8080' || !next.localPort)) {
        next.localPort = '22';
      }
      const knownBindDefaults = ['', '13389', '13390', '15353'];
      if (willSecret) {
        const bindWasDefault =
          !prev.bindPort ||
          knownBindDefaults.includes(prev.bindPort) ||
          prev.bindPort === defaultBindPortFor(prev.protocol, prev.xtcpFallback);
        if (!wasSecret || bindWasDefault) next.bindPort = defaultBindPortFor(protocol, nextFallback);
      }
      return next;
    });
    setError('');
  };

  const handleXtcpFallbackChange = (checked: boolean) => {
    setDraft((prev) => {
      const next: ChannelDraft = { ...prev, xtcpFallback: checked };
      const oldDefault = defaultBindPortFor('stcp', prev.xtcpFallback);
      if (!prev.bindPort || prev.bindPort === oldDefault || prev.bindPort === '13389' || prev.bindPort === '13390') {
        next.bindPort = defaultBindPortFor('stcp', checked);
      }
      return next;
    });
    setError('');
  };

  const handleProxyChange = (id: string) => {
    setProxyNodeId(id);
    setVisitorNodeIds((prev) => prev.filter((x) => x !== id));
    setError('');
  };

  const toggleVisitor = (id: string) => {
    setVisitorNodeIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
    setError('');
  };

  const handleCreate = async () => {
    const validation = validateChannelDraft(draft, { proxyNodeId, visitorNodeIds });
    if (validation) {
      setError(validation);
      return;
    }
    if (!proxyNode) {
      setError('请选择 Proxy 所在 frpc 客户端');
      return;
    }
    setSaving(true);
    setError('');
    setResults([]);
    setProgress('准备创建通道…');

    const proxyDefs = buildChannelProxyDefinitions(draft);
    const visitorDefs = buildChannelVisitorDefinitions(draft);
    const total = proxyDefs.length + visitorDefs.length * selectedVisitorNodes.length;
    const opResults: OpResult[] = [];

    const pushSkippedVisitors = (reason: string) => {
      for (const vNode of selectedVisitorNodes) {
        for (const def of visitorDefs) {
          opResults.push({
            label: `Visitor · ${vNode.name} · ${String(def.name)}`,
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
        const label = `Proxy · ${proxyNode.name} · ${String(def.name)}`;
        setProgress(`正在创建 ${Math.min(opResults.length + 1, total)}/${total} · ${label}`);
        try {
          const via = await createProxyOnNode(proxyNode, def);
          opResults.push({ label, ok: true, via });
        } catch (err) {
          proxyFailed = true;
          opResults.push({ label, ok: false, error: errMsg(err, 'Proxy 创建失败') });
        }
      }

      if (proxyFailed) {
        pushSkippedVisitors('Proxy 创建失败，未继续创建 Visitor');
      } else {
        for (const vNode of selectedVisitorNodes) {
          let nodeFailed = false;
          for (const def of visitorDefs) {
            const label = `Visitor · ${vNode.name} · ${String(def.name)}`;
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
              opResults.push({ label, ok: false, error: errMsg(err, 'Visitor 创建失败') });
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

  const protocolGroups = useMemo(
    () => [
      { key: 'regular', title: '常规映射通道', items: CHANNEL_PROTOCOLS.filter((p) => p.group === '常规通道') },
      { key: 'secret', title: '加密点对点通道（自动创建 Visitor）', items: CHANNEL_PROTOCOLS.filter((p) => p.group === '加密点对点通道') },
    ],
    [],
  );

  return (
    <Modal
      title="新增通道"
      subtitle="在拓扑中快速创建代理 Proxy 与访问端 Visitor：常规 TCP/UDP/HTTP/HTTPS 映射，以及 STCP/SUDP/XTCP 加密点对点通道"
      onClose={() => {
        if (!saving) onClose();
      }}
      width={820}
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

      <div className="channel-proto-groups">
        {protocolGroups.map((group) => (
          <div key={group.key} className="channel-proto-group">
            <div className="channel-section-label">{group.title}</div>
            <div className={`channel-proto-grid channel-proto-grid-${group.key}`}>
              {group.items.map((p) => (
                <button
                  key={p.value}
                  type="button"
                  className={`channel-proto-btn${draft.protocol === p.value ? ' active' : ''}`}
                  aria-pressed={draft.protocol === p.value}
                  onClick={() => handleProtocolChange(p.value)}
                >
                  <span className="channel-proto-name mono">{p.label}</span>
                  <span className="channel-proto-desc">{p.desc}</span>
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>

      {error && (
        <div className="inline-alert inline-alert-error mb-12" role="alert">
          {error}
        </div>
      )}

      {hasFailures && (
        <div className="channel-result-panel mb-12" role="status">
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

      <div className="grid-2">
        <Field
          label="通道名称 name"
          required
          hint={
            secret
              ? draft.protocol === 'stcp' && draft.xtcpFallback
                ? `STCP Proxy：${names.proxyName || '…'} · XTCP Proxy：${names.xtcpProxyName || '…'}`
                : `Proxy 名称将作为 Visitor 的 serverName，Visitor 自动命名为 ${names.visitorName || '…'}`
              : '常规通道直接创建为单个 Proxy 代理'
          }
          className="col-span-2"
        >
          <input
            className="input font-mono"
            aria-label="通道名称"
            value={draft.name}
            onChange={(e) => setField('name', e.target.value)}
            placeholder={secret ? 'secret-ssh' : 'web-ssh-tunnel'}
          />
        </Field>

        <Field label="Proxy 所在客户端" required hint={proxyNode ? `自动下发：${modeLabel(proxyNode, 'proxy')}` : '选择承载代理端（frpc）的客户端'}>
          <select
            className="select"
            aria-label="Proxy 客户端"
            value={proxyNodeId}
            onChange={(e) => handleProxyChange(e.target.value)}
          >
            <option value="">请选择 frpc 客户端</option>
            {frpcNodes.map((n) => (
              <option key={n.id} value={n.id}>
                {n.name} · {n.clusterName || '未分组'}{n.status === 'offline' ? '（离线）' : ''}
              </option>
            ))}
          </select>
        </Field>

        <Field label="本地目标 localIP" hint="Proxy 所在 frpc 可访问的内网服务地址">
          <input
            className="input font-mono"
            aria-label="本地 IP"
            value={draft.localIP}
            onChange={(e) => setField('localIP', e.target.value)}
            placeholder="127.0.0.1"
          />
        </Field>

        <Field label="本地端口 localPort" required hint="被映射的内网服务端口">
          <input
            type="number"
            className="input font-mono"
            aria-label="本地端口"
            value={draft.localPort}
            onChange={(e) => setField('localPort', e.target.value)}
            placeholder="22"
          />
        </Field>

        {(draft.protocol === 'tcp' || draft.protocol === 'udp') && (
          <Field label="远端端口 remotePort" required hint="frps 公网监听端口">
            <input
              type="number"
              className="input font-mono"
              aria-label="远端端口"
              value={draft.remotePort}
              onChange={(e) => setField('remotePort', e.target.value)}
              placeholder="20080"
            />
          </Field>
        )}

        {(draft.protocol === 'http' || draft.protocol === 'https') && (
          <>
            <Field
              label="绑定域名 customDomains"
              hint="多个域名用英文逗号分隔；与 subdomain 至少填写一项"
              className="col-span-2"
            >
              <input
                className="input font-mono"
                aria-label="绑定域名"
                value={draft.customDomains}
                onChange={(e) => setField('customDomains', e.target.value)}
                placeholder="app.example.com, api.example.com"
              />
            </Field>
            <Field label="子域名 subdomain（可选）" hint="需 frps 已配置 subdomainHost">
              <input
                className="input font-mono"
                aria-label="子域名"
                value={draft.subdomain}
                onChange={(e) => setField('subdomain', e.target.value)}
                placeholder="shop01"
              />
            </Field>
          </>
        )}

        {secret && (
          <>
            <Field
              label="预共享密钥 secretKey"
              required
              hint="Proxy 与所有 Visitor 共用；frps 不会公开此密钥"
              className="col-span-2"
            >
              <div className="flex items-center gap-8">
                <input
                  type="text"
                  className="input font-mono flex-1"
                  aria-label="预共享密钥"
                  value={draft.secretKey}
                  onChange={(e) => setField('secretKey', e.target.value)}
                  placeholder="输入或生成强随机密钥"
                />
                <button type="button" className="btn btn-outline btn-sm" onClick={() => setField('secretKey', randomSecret())}>
                  <Shuffle size={13} /> 随机
                </button>
              </div>
            </Field>
            <Field
              label="允许访问用户 allowUsers（可选）"
              hint="逗号分隔；留空表示不限制（按 frps user 隔离时填写）"
              className="col-span-2"
            >
              <input
                className="input font-mono"
                aria-label="允许访问用户"
                value={draft.allowUsers}
                onChange={(e) => setField('allowUsers', e.target.value)}
                placeholder="alice, bob（留空不限制）"
              />
            </Field>
          </>
        )}
      </div>

      {secret && (
        <>
          {draft.protocol === 'stcp' && (
            <label className="channel-aux-check mt-12">
              <input
                type="checkbox"
                aria-label="同时创建 XTCP 打洞通道"
                checked={draft.xtcpFallback}
                onChange={(e) => handleXtcpFallbackChange(e.target.checked)}
              />
              <div>
                <div className="channel-aux-title">
                  <ShieldCheck size={14} className="text-teal" /> 同时创建 XTCP 打洞通道（辅助项）
                </div>
                <div className="field-hint">
                  Proxy 端额外创建 XTCP 代理；每台 Visitor 端同时创建 XTCP 主访问与 STCP 回退 Visitor（bindPort=-1），XTCP 默认回退到 STCP。
                </div>
              </div>
            </label>
          )}

          <div className="channel-section-label mt-14">访问端 Visitor 设置</div>
          <div className="grid-2">
            <Field label="本地绑定地址 bindAddr" hint="Visitor 所在客户端本机监听地址，默认 127.0.0.1">
              <input
                className="input font-mono"
                aria-label="Visitor 绑定地址"
                value={draft.bindAddr}
                onChange={(e) => setField('bindAddr', e.target.value)}
                placeholder="127.0.0.1"
              />
            </Field>
            <Field
              label={draft.protocol === 'stcp' && draft.xtcpFallback ? 'XTCP 访问端口 bindPort' : '本地监听端口 bindPort'}
              required
              hint={
                draft.protocol === 'stcp' && draft.xtcpFallback
                  ? '业务连接此端口；STCP 回退 Visitor 自动使用 bindPort=-1 不监听物理端口'
                  : `业务程序连接 ${draft.bindAddr.trim() || '127.0.0.1'}:${draft.bindPort || '?'} 即可访问 Proxy 端服务`
              }
            >
              <input
                type="number"
                className="input font-mono"
                aria-label="Visitor 监听端口"
                value={draft.bindPort}
                onChange={(e) => setField('bindPort', e.target.value)}
                placeholder={defaultBindPortFor(draft.protocol, draft.xtcpFallback)}
              />
            </Field>

            {xtcpEnabled && (
              <>
                <Field label="打洞协议 protocol" hint="XTCP 使用 quic 或 kcp 进行 NAT 穿透（默认 quic）">
                  <select
                    className="select font-mono"
                    aria-label="XTCP 打洞协议"
                    value={draft.xtcpProtocol}
                    onChange={(e) => setField('xtcpProtocol', e.target.value === 'kcp' ? 'kcp' : 'quic')}
                  >
                    <option value="quic">quic</option>
                    <option value="kcp">kcp</option>
                  </select>
                </Field>
                {draft.protocol === 'stcp' && draft.xtcpFallback && (
                  <Field
                    label="回退超时 fallbackTimeoutMs（毫秒）"
                    hint="打洞超时后回退 STCP；留空按 1000ms，建议按网络延迟调整"
                  >
                    <input
                      type="number"
                      className="input font-mono"
                      aria-label="XTCP 回退超时"
                      value={draft.fallbackTimeoutMs}
                      onChange={(e) => setField('fallbackTimeoutMs', e.target.value)}
                      placeholder="1000"
                    />
                  </Field>
                )}
                <div className="col-span-2 flex items-center justify-between flex-wrap gap-8">
                  <Toggle
                    checked={draft.keepTunnelOpen}
                    onChange={(v) => setField('keepTunnelOpen', v)}
                    label="保持 P2P 隧道常驻（keepTunnelOpen）"
                    description="定期检测并提前打洞，降低首次连接延迟"
                    compact
                  />
                </div>
              </>
            )}
          </div>

          <div className="channel-visitor-block mt-12">
            <div className="channel-visitor-head">
              <div>
                <div className="field-label">
                  Visitor 客户端 <span className="field-required">*</span>
                </div>
                <div className="field-hint">可同时选择多台 frpc 客户端，每台都会创建同名 Visitor 配置（各自本地生效）</div>
              </div>
              <div className="flex items-center gap-6 flex-wrap">
                <Badge variant={selectedVisitorNodes.length > 0 ? 'violet' : 'neutral'} mono>
                  已选 {selectedVisitorNodes.length} 台
                </Badge>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  disabled={visitorNodes.length === 0}
                  onClick={() => setVisitorNodeIds(visitorNodes.map((n) => n.id))}
                >
                  全选
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  disabled={visitorNodeIds.length === 0}
                  onClick={() => setVisitorNodeIds([])}
                >
                  清空
                </button>
              </div>
            </div>

            {visitorNodes.length === 0 ? (
              <div className="channel-client-empty text-xs text-muted">
                {proxyNodeId ? '暂无其他可用的 frpc 客户端作为 Visitor' : '请先选择 Proxy 客户端，随后可选择其它 frpc 作为 Visitor'}
              </div>
            ) : (
              <div className="channel-client-list" role="group" aria-label="Visitor 客户端列表">
                {visitorNodes.map((n) => {
                  const checked = visitorNodeIds.includes(n.id);
                  return (
                    <label
                      key={n.id}
                      className={`channel-client-option${checked ? ' selected' : ''}${n.status === 'offline' ? ' offline' : ''}`}
                    >
                      <input
                        type="checkbox"
                        aria-label={`选择 Visitor 客户端 ${n.name}`}
                        checked={checked}
                        onChange={() => toggleVisitor(n.id)}
                      />
                      <StatusDot status={n.status} size={7} />
                      <div className="channel-client-main">
                        <span className="channel-client-name">{n.name}</span>
                        <span className="channel-client-meta mono">
                          {n.clusterName || '未分组'} · {n.endpoint}
                        </span>
                      </div>
                      <Badge variant="neutral" mono>{modeLabel(n, 'visitor')}</Badge>
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}

      {previewProxyDefs.length > 0 && (
        <div className="channel-preview mt-14">
          <div className="channel-preview-head">
            <span className="field-label">配置预览</span>
            <span className="field-hint">
              自动下发：优先 Store 动态 API，不支持时回退 frpc.toml（{secret ? 'Proxy 与 Visitor' : 'Proxy'}）
            </span>
          </div>
          <div className="channel-preview-block">
            <div className="channel-preview-row">
              <Badge variant="blue" mono>Proxy</Badge>
              <div className="channel-preview-items">
                <div className="channel-preview-target">{proxyNode ? proxyNode.name : '未选择 Proxy 客户端'}</div>
                {previewProxyDefs.map((def) => (
                  <div key={String(def.name)} className="channel-preview-item mono" title={summarizeProxyDefinition(def)}>
                    {summarizeProxyDefinition(def)}
                  </div>
                ))}
              </div>
            </div>
            {secret && (
              <div className="channel-preview-row">
                <Badge variant="violet" mono>Visitor</Badge>
                <div className="channel-preview-items">
                  <div className="channel-preview-target">
                    {selectedVisitorNodes.length > 0
                      ? `${selectedVisitorNodes.length} 台：${selectedVisitorNodes.map((n) => n.name).join('、')}`
                      : '尚未选择 Visitor 客户端'}
                  </div>
                  {previewVisitorDefs.map((def) => (
                    <div key={String(def.name)} className="channel-preview-item mono" title={summarizeVisitorDefinition(def)}>
                      {summarizeVisitorDefinition(def)}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
          {secret && draft.protocol === 'stcp' && draft.xtcpFallback && (
            <div className="inline-alert inline-alert-info mt-10 text-xs">
              <strong>STCP + XTCP 回退链路：</strong>
              每台 Visitor 通过 XTCP 主 Visitor（{names.xtcpVisitorName || '…'}）访问 {names.xtcpProxyName || '…'}；
              打洞失败时自动回退到 STCP Visitor（{names.stcpVisitorName || '…'}）访问 {names.proxyName || '…'}。
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
