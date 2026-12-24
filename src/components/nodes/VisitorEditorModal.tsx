import React, { useState } from 'react';
import { Shuffle, ShieldCheck, FileCode2, Zap, Cable } from 'lucide-react';
import type { NodeDto, VisitorDto, VisitorType } from '../../../shared/types';
import { post, put } from '../../api/client';
import { Modal, Field, Toggle, CodeTextarea, Spinner, Badge } from '../ui';
import { useToast, useUI } from '../../context/AppContext';
import { errMsg } from '../../utils/format';
import { randomSecret } from './ProxyEditorModal';

export const VISITOR_TYPES: VisitorType[] = ['stcp', 'sudp', 'xtcp'];

export interface VisitorFormState {
  name: string;
  type: VisitorType;
  serverName: string;
  serverUser: string;
  secretKey: string;
  bindAddr: string;
  bindPort: string;
  enabled: boolean;
  protocol: string;
  keepTunnelOpen: boolean;
  maxRetriesAnHour: string;
  minRetryInterval: string;
  fallbackTo: string;
  fallbackTimeoutMs: string;
}

type DeliverChannel = 'store' | 'config';

function defaultBindPort(type: VisitorType): string {
  if (type === 'xtcp') return '13390';
  if (type === 'sudp') return '15353';
  return '13389';
}

function extractVisitorForm(
  visitor?: VisitorDto | Record<string, unknown> | null,
  initialValues?: Record<string, any> | null,
): VisitorFormState {
  const v = (visitor || {}) as Record<string, any>;
  const raw = v.raw && typeof v.raw === 'object' ? (v.raw as Record<string, any>) : {};
  const cfg = v.config && typeof v.config === 'object' ? (v.config as Record<string, any>) : {};

  const typeRaw = String(initialValues?.type || v.type || raw.type || cfg.type || 'stcp').toLowerCase();
  const type: VisitorType = (VISITOR_TYPES as string[]).includes(typeRaw) ? (typeRaw as VisitorType) : 'stcp';

  const pickFrom = (o: Record<string, any>, keys: string[]) => {
    for (const k of keys) {
      if (o[k] !== undefined && o[k] !== null) return o[k];
    }
    return undefined;
  };
  const layers: Record<string, any>[] = [v, raw, cfg];
  const subLayers = [
    raw[type] && typeof raw[type] === 'object' ? raw[type] : {},
    cfg[type] && typeof cfg[type] === 'object' ? cfg[type] : {},
  ];
  const readField = (keys: string[]) => {
    for (const src of [...subLayers.slice().reverse(), ...layers.slice().reverse(), ...(initialValues ? [initialValues] : [])]) {
      const val = pickFrom(src, keys);
      if (val !== undefined && val !== '') return val;
    }
    return undefined;
  };
  // initialValues 最高优先级
  const readWithInit = (keys: string[]) => {
    if (initialValues) {
      const iv = pickFrom(initialValues, keys);
      if (iv !== undefined && iv !== '') return iv;
    }
    return readField(keys);
  };

  const portVal = readWithInit(['bindPort', 'bind_port']);
  const skVal = readWithInit(['secretKey', 'secret_key', 'sk']);
  return {
    name: String(initialValues?.name ?? v.name ?? ''),
    type,
    serverName: String(readWithInit(['serverName', 'server_name']) ?? ''),
    serverUser: String(readWithInit(['serverUser', 'server_user']) ?? ''),
    secretKey: skVal !== undefined ? String(skVal) : '',
    bindAddr: String(readWithInit(['bindAddr', 'bind_addr']) ?? '127.0.0.1'),
    bindPort: portVal !== undefined ? String(portVal) : defaultBindPort(type),
    enabled: readWithInit(['enabled']) !== undefined ? Boolean(readWithInit(['enabled'])) : true,
    protocol: String(readWithInit(['protocol']) ?? 'quic'),
    keepTunnelOpen: Boolean(readWithInit(['keepTunnelOpen', 'keep_tunnel_open']) ?? false),
    maxRetriesAnHour: readWithInit(['maxRetriesAnHour']) !== undefined ? String(readWithInit(['maxRetriesAnHour'])) : '',
    minRetryInterval: readWithInit(['minRetryInterval']) !== undefined ? String(readWithInit(['minRetryInterval'])) : '',
    fallbackTo: String(readWithInit(['fallbackTo']) ?? ''),
    fallbackTimeoutMs: readWithInit(['fallbackTimeoutMs']) !== undefined ? String(readWithInit(['fallbackTimeoutMs'])) : '',
  };
}

function buildVisitorSub(s: VisitorFormState): Record<string, unknown> {
  const sub: Record<string, unknown> = {
    serverName: s.serverName.trim(),
    bindAddr: s.bindAddr.trim() || '127.0.0.1',
    bindPort: Number(s.bindPort),
  };
  if (s.serverUser.trim()) sub.serverUser = s.serverUser.trim();
  if (s.secretKey.trim()) sub.secretKey = s.secretKey.trim();
  if (!s.enabled) sub.enabled = false;
  if (s.type === 'xtcp') {
    sub.protocol = s.protocol.trim().toLowerCase() || 'quic';
    if (s.keepTunnelOpen) sub.keepTunnelOpen = true;
    if (s.maxRetriesAnHour !== '') sub.maxRetriesAnHour = Number(s.maxRetriesAnHour);
    if (s.minRetryInterval !== '') sub.minRetryInterval = Number(s.minRetryInterval);
    if (s.fallbackTo.trim()) sub.fallbackTo = s.fallbackTo.trim();
    if (s.fallbackTimeoutMs !== '') sub.fallbackTimeoutMs = Number(s.fallbackTimeoutMs);
  }
  return sub;
}

function buildVisitorPayload(s: VisitorFormState): Record<string, unknown> {
  return {
    name: s.name.trim(),
    type: s.type,
    [s.type]: buildVisitorSub(s),
  };
}

function tomlVal(v: unknown): string {
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  return JSON.stringify(String(v));
}

function buildVisitorTomlPreview(s: VisitorFormState): string {
  const flat: Record<string, unknown> = { name: s.name.trim(), type: s.type, ...buildVisitorSub(s) };
  const lines = ['[[visitors]]'];
  for (const [k, v] of Object.entries(flat)) {
    if (v !== undefined && v !== '') lines.push(`${k} = ${tomlVal(v)}`);
  }
  return lines.join('\n');
}

export function VisitorEditorModal({
  node,
  visitor,
  initialValues,
  onClose,
  onSaved,
}: {
  node: Pick<NodeDto, 'id' | 'name'> & Partial<Pick<NodeDto, 'capabilities'>>;
  visitor?: VisitorDto | Record<string, unknown> | null;
  initialValues?: Record<string, any> | null;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const isEdit = Boolean(visitor && (visitor as VisitorDto).name);
  const visitorName = String((visitor as Record<string, unknown> | null | undefined)?.name || '');
  const source = String((visitor as VisitorDto | null | undefined)?.source || '');
  const storeAvailable = node.capabilities ? Boolean(node.capabilities.store) : true;
  const storeVisitorSupported = node.capabilities?.storeVisitor;

  const [channel, setChannel] = useState<DeliverChannel>(() => {
    if (source === 'store') return 'store';
    if (source === 'file') return 'config';
    if (storeVisitorSupported === false) return 'config';
    return storeAvailable ? 'store' : 'config';
  });
  const [form, setForm] = useState<VisitorFormState>(() => extractVisitorForm(visitor, initialValues));
  const [advanced, setAdvanced] = useState(false);
  const [jsonText, setJsonText] = useState(() =>
    JSON.stringify(buildVisitorPayload(extractVisitorForm(visitor, initialValues)), null, 2),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const toast = useToast();
  const { bumpNodesVersion } = useUI();

  const toggleAdvanced = (next: boolean) => {
    if (next) {
      setJsonText(JSON.stringify(buildVisitorPayload(form), null, 2));
      setAdvanced(true);
      setError('');
    } else {
      try {
        const obj = JSON.parse(jsonText) as Record<string, unknown>;
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('JSON 根节点必须是对象');
        setForm(extractVisitorForm(obj));
        setAdvanced(false);
        setError('');
      } catch (err) {
        setError(`JSON 解析失败，无法切回表单模式：${errMsg(err)}`);
      }
    }
  };

  const setField = <K extends keyof VisitorFormState>(key: K, value: VisitorFormState[K]) => {
    setForm((prev) => {
      const next = { ...prev, [key]: value };
      if (key === 'type') {
        const t = value as VisitorType;
        if (!next.bindPort || ['13389', '13390', '15353'].includes(next.bindPort)) next.bindPort = defaultBindPort(t);
      }
      return next;
    });
  };

  const handleSave = async () => {
    setError('');
    let payload: Record<string, unknown>;
    if (advanced) {
      try {
        const obj = JSON.parse(jsonText) as Record<string, unknown>;
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('必须是 JSON 对象');
        if (!obj.name || !obj.type) throw new Error('Visitor 必须包含 name 与 type 字段');
        payload = obj;
      } catch (err) {
        setError(`JSON 格式错误：${errMsg(err)}`);
        return;
      }
    } else {
      if (!form.name.trim()) {
        setError('请填写 Visitor 名称 name');
        return;
      }
      if (!form.serverName.trim()) {
        setError('请填写要访问的目标代理名 serverName（对端 stcp / sudp / xtcp 代理的名称）');
        return;
      }
      const bp = Number(form.bindPort);
      if (!Number.isInteger(bp) || bp < 1 || bp > 65535) {
        setError('本地监听端口 bindPort 必须是 1~65535 的整数（如需负数特殊模式请用高级 JSON）');
        return;
      }
      if (!form.secretKey.trim()) {
        setError('请填写 secretKey 密钥（必须与对端代理一致，可点击「随机」生成）');
        return;
      }
      if (form.type === 'xtcp' && !['quic', 'kcp'].includes(form.protocol.trim().toLowerCase())) {
        setError('XTCP 的打洞协议 protocol 仅支持 quic 或 kcp');
        return;
      }
      payload = buildVisitorPayload(form);
    }

    setSaving(true);
    try {
      if (channel === 'store') {
        if (isEdit && source !== 'file') {
          try {
            await put(`/nodes/${encodeURIComponent(node.id)}/store/visitors/${encodeURIComponent(visitorName)}`, { visitor: payload });
          } catch (err: any) {
            if (err?.status === 422 || err?.status === 404) {
              await post(`/nodes/${encodeURIComponent(node.id)}/store/visitors`, { visitor: payload });
            } else throw err;
          }
        } else {
          try {
            await post(`/nodes/${encodeURIComponent(node.id)}/store/visitors`, { visitor: payload });
          } catch (err: any) {
            if (err?.status === 409) {
              await put(`/nodes/${encodeURIComponent(node.id)}/store/visitors/${encodeURIComponent(String(payload.name || visitorName))}`, { visitor: payload });
            } else throw err;
          }
        }
        toast.success(isEdit ? 'Store Visitor 已更新' : 'Store Visitor 已创建', `${String(payload.name)} · 本地监听已即时生效`);
      } else {
        await post(`/nodes/${encodeURIComponent(node.id)}/config/visitors`, { visitor: payload, reload: true });
        toast.success('Visitor 已写入 frpc.toml', `${String(payload.name)}（已自动备份原配置并触发热加载）`);
      }
      bumpNodesVersion();
      onSaved?.();
      onClose();
    } catch (err) {
      toast.error('保存 Visitor 失败', errMsg(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title={isEdit ? `编辑 Visitor · ${visitorName}` : `配置 Visitor · ${node.name}`}
      subtitle={
        channel === 'store'
          ? '调用 frpc 原生 /api/store/visitors 接口，无需重载/重启即时生效'
          : '写入 frpc.toml 的 [[visitors]] 配置段，写入前自动备份原文件并调用 /api/reload 热加载'
      }
      onClose={onClose}
      width={700}
      footer={
        <>
          <button type="button" className="btn btn-outline" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button type="button" className="btn btn-primary" onClick={handleSave} disabled={saving}>
            {saving && <Spinner size={14} />}
            {channel === 'store' ? (isEdit ? '保存 Store Visitor' : '创建 Store Visitor') : '写入配置并热加载'}
          </button>
        </>
      }
    >
      <div className="flex items-center justify-between mb-12 flex-wrap gap-8">
        <div className="flex items-center gap-6 flex-wrap">
          {channel === 'store' ? (
            <Badge variant="teal"><Zap size={11} /> Store Visitor API</Badge>
          ) : (
            <Badge variant="amber"><FileCode2 size={11} /> frpc.toml [[visitors]]</Badge>
          )}
          <Badge variant="violet"><ShieldCheck size={11} /> {form.type.toUpperCase()} 访问端</Badge>
        </div>
        <Toggle checked={advanced} onChange={toggleAdvanced} label="高级 JSON 模式" compact />
      </div>

      <div className="sub-panel mb-12" style={{ padding: '10px 12px' }}>
        <div className="flex items-center gap-12 flex-wrap">
          <span className="text-xs text-secondary font-medium">下发方式：</span>
          <div className="flex items-center gap-6 flex-wrap">
            <button
              type="button"
              className={`btn btn-xs ${channel === 'store' ? 'btn-primary' : 'btn-outline'}`}
              onClick={() => setChannel('store')}
            >
              Store 动态下发（免重载）
            </button>
            <button
              type="button"
              className={`btn btn-xs ${channel === 'config' ? 'btn-primary' : 'btn-outline'}`}
              onClick={() => setChannel('config')}
            >
              写入配置文件 TOML（自动备份）
            </button>
          </div>
        </div>
        {channel === 'store' && (!storeAvailable || storeVisitorSupported === false) && (
          <div className="field-hint mt-6 text-amber">
            {!storeAvailable
              ? '当前节点未开启 Store（需在 frpc.toml 配置 store.path），Store Visitor 下发可能失败；可改用「写入配置文件 TOML」。'
              : '当前 frpc 探测到不支持 /api/store/visitors（较旧版本），建议改用「写入配置文件 TOML」方式配置 Visitor。'}
          </div>
        )}
        {channel === 'config' && (
          <div className="field-hint mt-6">
            不依赖 Store，适合所有版本 frpc 及需要持久化到 frpc.toml 的 Visitor；同名 Visitor 会被合并更新，其余配置保持不变。
          </div>
        )}
      </div>

      {error && <div className="inline-alert inline-alert-error mb-12">{error}</div>}

      {advanced ? (
        <div>
          <div className="field-hint mb-8">编辑嵌套 VisitorDefinition JSON（支持 xtcp 的 natTraversal 等全部原生字段）。</div>
          <CodeTextarea value={jsonText} onChange={setJsonText} height={330} />
        </div>
      ) : (
        <>
          <div className="grid-2">
            <Field label="Visitor 名称 name" required hint="当前 frpc 本地标识，不可与同实例其他代理/Visitor 冲突">
              <input className="input font-mono" value={form.name} disabled={isEdit} onChange={(e) => setField('name', e.target.value)} placeholder="visit-secret-ssh" />
            </Field>
            <Field label="协议类型 type" required hint="需与对端代理的协议类型一致">
              <select className="select font-mono" value={form.type} onChange={(e) => setField('type', e.target.value as VisitorType)}>
                <option value="stcp">stcp（TCP 加密点对点）</option>
                <option value="sudp">sudp（UDP 加密点对点）</option>
                <option value="xtcp">xtcp（P2P 打洞穿透）</option>
              </select>
            </Field>
            <Field label="目标代理名 serverName" required hint="对端 frpc 上的 stcp/sudp/xtcp 代理名称">
              <input className="input font-mono" value={form.serverName} onChange={(e) => setField('serverName', e.target.value)} placeholder="对端 stcp 代理名称" />
            </Field>
            <Field label="目标所属用户 serverUser（可选）" hint="若对端代理带 user 前缀，填写该 user；留空默认与当前 frpc 同 user">
              <input className="input font-mono" value={form.serverUser} onChange={(e) => setField('serverUser', e.target.value)} placeholder="留空使用当前客户端 user" />
            </Field>
            <Field label="本地绑定地址 bindAddr" hint="Visitor 在本机监听的地址，默认 127.0.0.1">
              <input className="input font-mono" value={form.bindAddr} onChange={(e) => setField('bindAddr', e.target.value)} placeholder="127.0.0.1" />
            </Field>
            <Field label="本地监听端口 bindPort" required hint="业务程序连接此本地端口即可访问对端内网服务">
              <input type="number" className="input font-mono" value={form.bindPort} onChange={(e) => setField('bindPort', e.target.value)} placeholder="13389" />
            </Field>
            <Field label="预共享密钥 secretKey" required hint="必须与对端代理 secretKey 完全一致" className="col-span-2">
              <div className="flex items-center gap-8">
                <input type="text" className="input font-mono flex-1" value={form.secretKey} onChange={(e) => setField('secretKey', e.target.value)} placeholder="与对端代理一致的密钥" />
                <button type="button" className="btn btn-outline btn-sm" onClick={() => setField('secretKey', randomSecret())}>
                  <Shuffle size={13} /> 随机
                </button>
              </div>
            </Field>

            {form.type === 'xtcp' && (
              <>
                <Field label="打洞协议 protocol" hint="XTCP 使用 quic 或 kcp 进行 NAT 穿透（默认 quic）">
                  <select className="select font-mono" value={form.protocol} onChange={(e) => setField('protocol', e.target.value)}>
                    <option value="quic">quic</option>
                    <option value="kcp">kcp</option>
                  </select>
                </Field>
                <Field label="失败回退 Visitor fallbackTo（可选）" hint="P2P 打洞失败后回退到的备用 Visitor 名称（需已存在）">
                  <input className="input font-mono" value={form.fallbackTo} onChange={(e) => setField('fallbackTo', e.target.value)} placeholder="如 visit-stcp-fallback" />
                </Field>
                <Field label="每小时最大重试 maxRetriesAnHour（可选）">
                  <input type="number" className="input font-mono" value={form.maxRetriesAnHour} onChange={(e) => setField('maxRetriesAnHour', e.target.value)} placeholder="默认 8" />
                </Field>
                <Field label="最小重试间隔秒 minRetryInterval（可选）">
                  <input type="number" className="input font-mono" value={form.minRetryInterval} onChange={(e) => setField('minRetryInterval', e.target.value)} placeholder="默认 90" />
                </Field>
                {form.fallbackTo.trim() && (
                  <Field label="回退触发超时 fallbackTimeoutMs（毫秒，可选）">
                    <input type="number" className="input font-mono" value={form.fallbackTimeoutMs} onChange={(e) => setField('fallbackTimeoutMs', e.target.value)} placeholder="默认 1000" />
                  </Field>
                )}
              </>
            )}
          </div>

          <div className="mt-10 flex items-center justify-between flex-wrap gap-8">
            <Toggle checked={form.enabled} onChange={(v) => setField('enabled', v)} label="启用此 Visitor（enabled）" compact />
            {form.type === 'xtcp' && (
              <Toggle checked={form.keepTunnelOpen} onChange={(v) => setField('keepTunnelOpen', v)} label="保持 P2P 隧道常驻（keepTunnelOpen）" compact />
            )}
          </div>

          <div className="inline-alert inline-alert-info mt-12 text-xs flex items-start gap-8">
            <Cable size={15} className="text-teal" style={{ flexShrink: 0, marginTop: 1 }} />
            <div>
              生效后，业务程序连接 <code className="mono font-semibold">{form.bindAddr.trim() || '127.0.0.1'}:{form.bindPort || '?'}</code>，即可经 frps 中转/打洞访问对端加密代理 <code className="mono font-semibold">{form.serverName.trim() || '?'}</code> 对应的内网服务。
            </div>
          </div>

          <div className="mt-12">
            <div className="field-label">{channel === 'store' ? '下发结构预览（Store VisitorDefinition）' : 'frpc.toml 片段预览（保存时按名称合并）'}</div>
            <pre className="code-preview">
              {channel === 'store' ? JSON.stringify(buildVisitorPayload(form), null, 2) : buildVisitorTomlPreview(form)}
            </pre>
          </div>
        </>
      )}
    </Modal>
  );
}
