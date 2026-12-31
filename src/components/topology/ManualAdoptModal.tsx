import React, { useState } from 'react';
import { Cable, ShieldCheck, Zap } from 'lucide-react';
import type { NodeDto, NodeKind } from '../../../shared/types';
import { post } from '../../api/client';
import { Modal, Field, Spinner } from '../ui';
import { useToast, useUI } from '../../context/AppContext';
import { errMsg } from '../../utils/format';

export interface ManualAdoptInitial {
  kind?: NodeKind;
  name?: string;
  clusterId?: string;
  endpoint?: string;
  username?: string;
  clientId?: string;
  serverAddr?: string;
  serverPort?: number;
  upstreamNodeId?: string | null;
  tags?: string[];
  tlsSkipVerify?: boolean;
}

function normalizeEndpoint(raw: string): string {
  const s = raw.trim();
  if (!s) return '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) return s;
  return `http://${s}`;
}

function endpointDisplayName(endpoint: string): string {
  try {
    const u = new URL(endpoint);
    return u.hostname && u.port ? `${u.hostname}:${u.port}` : u.hostname || endpoint;
  } catch {
    return endpoint;
  }
}

function validateEndpoint(endpoint: string): string {
  if (!endpoint) return '请填写管理端地址';
  try {
    const u = new URL(endpoint);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '仅支持 http:// 或 https:// 地址';
    if (u.hostname === '169.254.169.254' || u.hostname === 'metadata.google.internal') {
      return '出于安全考虑，不允许接入云元数据地址';
    }
  } catch {
    return '地址格式不正确，应为类似 http://10.0.1.21:7400 的完整 URL';
  }
  return '';
}

async function detectNodeKind(
  endpoint: string,
  username: string,
  password: string,
): Promise<{ kind: NodeKind; error?: string }> {
  let lastError = '';
  for (const kind of ['frpc', 'frps'] as NodeKind[]) {
    try {
      const res = await post<{ ok: boolean; message?: string }>('/nodes/test', {
        kind,
        endpoint,
        username,
        password,
        timeoutMs: 6000,
      });
      if (res.ok) return { kind };
      lastError = res.message || lastError;
    } catch (err) {
      lastError = errMsg(err, lastError);
    }
  }
  return { kind: 'frpc', error: lastError };
}

export function ManualAdoptModal({
  initial,
  onClose,
  onDone,
}: {
  initial?: ManualAdoptInitial;
  onClose: () => void;
  onDone?: (node: NodeDto) => void;
}) {
  const toast = useToast();
  const { bumpNodesVersion } = useUI();
  const [endpoint, setEndpoint] = useState(initial?.endpoint || '');
  const [username, setUsername] = useState(initial?.username || 'admin');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const handleSubmit = async () => {
    setError('');
    const normalizedEndpoint = normalizeEndpoint(endpoint);
    const endpointError = validateEndpoint(normalizedEndpoint);
    if (endpointError) {
      setError(endpointError);
      return;
    }
    setSaving(true);
    try {
      let kind = initial?.kind;
      if (!kind) {
        const detected = await detectNodeKind(normalizedEndpoint, username.trim() || 'admin', password);
        kind = detected.kind;
      }
      const body: Record<string, unknown> = {
        kind,
        name: initial?.name?.trim() || `${kind}-${endpointDisplayName(normalizedEndpoint)}`,
        endpoint: normalizedEndpoint,
        username: username.trim() || 'admin',
        password,
        tlsSkipVerify: initial?.tlsSkipVerify ?? false,
        timeoutMs: 6000,
        tags: initial?.tags?.length ? initial.tags : ['手动纳管'],
      };
      if (initial?.clusterId) body.clusterId = initial.clusterId;
      if (kind === 'frpc') {
        if (initial?.serverAddr) body.serverAddr = initial.serverAddr;
        if (initial?.serverPort) body.serverPort = initial.serverPort;
        if (initial?.clientId) body.clientId = initial.clientId;
        if (initial?.upstreamNodeId !== undefined) body.upstreamNodeId = initial.upstreamNodeId;
      }
      const saved = await post<NodeDto>('/nodes', body);
      toast.success('节点已纳管', `${saved.name} · 已触发首次后台探测`);
      bumpNodesVersion();
      onDone?.(saved);
      onClose();
    } catch (err) {
      const message = errMsg(err, '纳管失败');
      setError(message);
      toast.error('纳管失败', message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title="手动纳管"
      subtitle={initial?.kind ? '填写管理端地址与账密即可纳管' : '输入管理端地址与账密，自动识别 frpc / frps 并纳管'}
      onClose={onClose}
      width={480}
      footer={
        <div className="modal-footer-split">
          <div className="text-xs text-muted flex items-center gap-6">
            <ShieldCheck size={13} /> 密码以 AES-256-GCM 加密存储
          </div>
          <div className="flex items-center gap-10">
            <button type="button" className="btn btn-outline" onClick={onClose} disabled={saving}>
              取消
            </button>
            <button type="button" className="btn btn-primary" onClick={() => void handleSubmit()} disabled={saving}>
              {saving ? <Spinner size={14} /> : <Cable size={14} />}
              {saving ? '正在纳管…' : '纳管'}
            </button>
          </div>
        </div>
      }
    >
      {error && <div className="inline-alert inline-alert-error mb-12">{error}</div>}
      <div className="flex flex-col gap-12">
        <Field label="管理端地址" required hint="frpc webServer 默认端口 7400，frps webServer 默认端口 7500；未填协议时默认 http://">
          <input
            className="input font-mono"
            aria-label="管理端地址"
            value={endpoint}
            onChange={(e) => {
              setEndpoint(e.target.value);
              setError('');
            }}
            placeholder="http://10.0.1.21:7400"
            autoFocus
          />
        </Field>
        <div className="grid-2">
          <Field label="用户名">
            <input
              className="input font-mono"
              aria-label="用户名"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="admin"
              autoComplete="off"
            />
          </Field>
          <Field label="密码">
            <input
              type="password"
              className="input font-mono"
              aria-label="密码"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="webServer.password"
              autoComplete="new-password"
            />
          </Field>
        </div>
      </div>
      {!initial?.kind && (
        <div className="text-xs text-muted mt-10 flex items-start gap-6">
          <Zap size={13} className="text-teal mt-2" style={{ flexShrink: 0 }} />
          <span>保存前会自动探测管理端，识别为 frpc 或 frps 后接入资源池。</span>
        </div>
      )}
    </Modal>
  );
}
