import React, { useState } from 'react';
import { Shuffle, ShieldCheck, FileCode2, Zap } from 'lucide-react';
import type { NodeCapabilities, NodeDto, ProxyDto, ProxyType } from '../../../shared/types';
import { post, put } from '../../api/client';
import { Modal, Field, Toggle, CodeTextarea, Spinner, Badge } from '../ui';
import { useToast, useUI } from '../../context/AppContext';
import { errMsg } from '../../utils/format';

export const ALL_PROXY_TYPES: ProxyType[] = ['tcp', 'udp', 'http', 'https', 'tcpmux', 'stcp', 'sudp', 'xtcp'];

interface ProxyFormState {
  name: string;
  type: ProxyType;
  localIP: string;
  localPort: string;
  remotePort: string;
  customDomains: string;
  subdomain: string;
  multiplexer: string;
  secretKey: string;
  allowUsers: string;
}

type DeliverChannel = 'store' | 'config';

export function isSecretType(t: string): boolean {
  return t === 'stcp' || t === 'sudp' || t === 'xtcp';
}

export function randomSecret(): string {
  const arr = new Uint8Array(12);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(arr);
  else for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
  return 'sk-' + Array.from(arr).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function toStr(v: unknown, fallback = ''): string {
  if (v === undefined || v === null || v === '') return fallback;
  return String(v);
}

function extractInitial(proxy?: Partial<ProxyDto> | Record<string, unknown> | null): ProxyFormState {
  if (!proxy) {
    return {
      name: '',
      type: 'tcp',
      localIP: '127.0.0.1',
      localPort: '8080',
      remotePort: '20080',
      customDomains: '',
      subdomain: '',
      multiplexer: 'httpconnect',
      secretKey: '',
      allowUsers: '',
    };
  }
  const p = proxy as Record<string, any>;
  const raw = p.raw && typeof p.raw === 'object' ? (p.raw as Record<string, any>) : {};
  const cfg = p.config && typeof p.config === 'object' ? (p.config as Record<string, any>) : {};
  const typeRaw = String(p.type || raw.type || cfg.type || 'tcp').toLowerCase();
  const type: ProxyType = (ALL_PROXY_TYPES as string[]).includes(typeRaw) ? (typeRaw as ProxyType) : 'tcp';

  const subRaw = raw[type] && typeof raw[type] === 'object' ? raw[type] : {};
  const subCfg = cfg[type] && typeof cfg[type] === 'object' ? cfg[type] : {};
  const flatPick = (o: Record<string, any>) => ({
    localIP: o.localIP ?? o.local_ip,
    localPort: o.localPort ?? o.local_port,
    remotePort: o.remotePort ?? o.remote_port,
    customDomains: o.customDomains ?? o.custom_domains,
    subdomain: o.subdomain,
    multiplexer: o.multiplexer,
    secretKey: o.secretKey ?? o.secret_key ?? o.sk,
    allowUsers: o.allowUsers ?? o.allow_users,
  });
  const merged: Record<string, any> = {
    ...flatPick(p),
    ...flatPick(raw),
    ...flatPick(cfg),
    ...flatPick(subRaw),
    ...flatPick(subCfg),
  };
  // 清除 undefined 覆盖
  for (const k of Object.keys(merged)) if (merged[k] === undefined) delete merged[k];

  const addrLast = String(p.localAddr || '').includes(':') ? String(p.localAddr).split(':').pop()! : '';
  const localPort = toStr(merged.localPort ?? p.localPort, addrLast || (type === 'tcp' || type === 'udp' || isSecretType(type) ? '8080' : '8080'));
  const defaultRemote = type === 'tcp' || type === 'udp' ? (proxy ? '' : '20080') : '';
  const remotePort = toStr(merged.remotePort ?? p.remotePort, defaultRemote);

  let domains = '';
  const cd = merged.customDomains ?? p.customDomains;
  if (Array.isArray(cd)) domains = cd.join(', ');
  else if (typeof cd === 'string') domains = cd;

  let allowUsers = '';
  const au = merged.allowUsers ?? p.allowUsers;
  if (Array.isArray(au)) allowUsers = au.join(', ');
  else if (typeof au === 'string') allowUsers = au;

  return {
    name: String(p.name || raw.name || ''),
    type,
    localIP: toStr(merged.localIP ?? p.localIP, '127.0.0.1'),
    localPort,
    remotePort,
    customDomains: domains,
    subdomain: toStr(merged.subdomain ?? p.subdomain),
    multiplexer: toStr(merged.multiplexer, 'httpconnect') || 'httpconnect',
    secretKey: toStr(merged.secretKey ?? p.secretKey),
    allowUsers,
  };
}

function buildSubBlock(s: ProxyFormState): Record<string, unknown> {
  const sub: Record<string, unknown> = {
    localIP: s.localIP.trim() || '127.0.0.1',
    localPort: Number(s.localPort),
  };
  if ((s.type === 'tcp' || s.type === 'udp') && s.remotePort.trim()) {
    sub.remotePort = Number(s.remotePort);
  }
  if (s.type === 'http' || s.type === 'https' || s.type === 'tcpmux') {
    const domains = s.customDomains
      .split(',')
      .map((d) => d.trim())
      .filter(Boolean);
    if (domains.length) sub.customDomains = domains;
    if (s.subdomain.trim()) sub.subdomain = s.subdomain.trim();
    if (s.type === 'tcpmux') sub.multiplexer = s.multiplexer.trim() || 'httpconnect';
  }
  if (isSecretType(s.type)) {
    if (s.secretKey.trim()) sub.secretKey = s.secretKey.trim();
    const users = s.allowUsers.split(',').map((u) => u.trim()).filter(Boolean);
    if (users.length) sub.allowUsers = users;
  }
  return sub;
}

function buildNestedProxy(s: ProxyFormState): Record<string, unknown> {
  return {
    name: s.name.trim(),
    type: s.type,
    [s.type]: buildSubBlock(s),
  };
}

function tomlVal(v: unknown): string {
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (Array.isArray(v)) return `[${v.map((x) => tomlVal(x)).join(', ')}]`;
  return JSON.stringify(String(v));
}

export function buildProxyTomlPreview(s: ProxyFormState): string {
  const flat: Record<string, unknown> = { name: s.name.trim(), type: s.type, ...buildSubBlock(s) };
  const lines = ['[[proxies]]'];
  for (const [k, v] of Object.entries(flat)) {
    if (v !== undefined && v !== '') lines.push(`${k} = ${tomlVal(v)}`);
  }
  return lines.join('\n');
}

export function ProxyEditorModal({
  node,
  proxy,
  onClose,
  onSaved,
}: {
  node: Pick<NodeDto, 'id' | 'name'> & Partial<Pick<NodeDto, 'capabilities'>>;
  proxy?: ProxyDto | Record<string, unknown> | null;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const isEdit = Boolean(proxy && (proxy as ProxyDto).name);
  const proxyName = String((proxy as Record<string, unknown> | null | undefined)?.name || '');
  const source = String((proxy as ProxyDto | null | undefined)?.source || '');
  const storeAvailable = node.capabilities ? Boolean(node.capabilities.store) : true;

  const [channel, setChannel] = useState<DeliverChannel>(() => {
    if (source === 'store') return 'store';
    if (source === 'file') return 'config';
    return storeAvailable ? 'store' : 'config';
  });
  const [form, setForm] = useState<ProxyFormState>(() => extractInitial(proxy));
  const [advanced, setAdvanced] = useState(false);
  const [jsonText, setJsonText] = useState(() => JSON.stringify(extractInitialJson(proxy), null, 2));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const toast = useToast();
  const { bumpNodesVersion } = useUI();

  function extractInitialJson(p?: ProxyDto | Record<string, unknown> | null): Record<string, unknown> {
    const pp = p as ProxyDto | undefined;
    if (pp?.config && typeof pp.config === 'object' && pp.config.type) return pp.config;
    if (pp?.raw && typeof pp.raw === 'object') {
      const r = pp.raw as Record<string, unknown>;
      if (r.type && r[String(r.type)] && typeof r[String(r.type)] === 'object') return r;
      if (r.conf && typeof r.conf === 'object') return buildNestedProxy(extractInitial(p));
      if (r.tcp || r.udp || r.http || r.https || r.tcpmux || r.stcp || r.sudp || r.xtcp) return r;
    }
    if (p && ((p as Record<string, unknown>)[String((p as Record<string, unknown>).type || 'tcp')])) {
      return p as Record<string, unknown>;
    }
    return buildNestedProxy(extractInitial(p));
  }

  const toggleAdvanced = (next: boolean) => {
    if (next) {
      setJsonText(JSON.stringify(buildNestedProxy(form), null, 2));
      setAdvanced(true);
      setError('');
    } else {
      try {
        const obj = JSON.parse(jsonText) as Record<string, unknown>;
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('JSON 根节点必须是对象');
        const nextForm = extractInitial(obj);
        setForm(nextForm);
        setAdvanced(false);
        setError('');
      } catch (err) {
        setError(`JSON 解析失败，无法切回表单模式：${errMsg(err)}`);
      }
    }
  };

  const setField = <K extends keyof ProxyFormState>(key: K, value: ProxyFormState[K]) => {
    setForm((prev) => {
      const next = { ...prev, [key]: value };
      if (key === 'type') {
        const t = value as ProxyType;
        if (t !== 'tcp' && t !== 'udp') next.remotePort = '';
        else if (!next.remotePort) next.remotePort = '20080';
        if (isSecretType(t) && !next.secretKey) next.secretKey = randomSecret();
        if (isSecretType(t) && next.localPort === '8080') next.localPort = '3389';
      }
      return next;
    });
  };

  const handleSave = async () => {
    setError('');
    let proxyPayload: Record<string, unknown>;
    if (advanced) {
      try {
        const obj = JSON.parse(jsonText) as Record<string, unknown>;
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('必须是 JSON 对象');
        if (!obj.name || !obj.type) throw new Error('代理必须包含 name 与 type 字段');
        proxyPayload = obj;
      } catch (err) {
        setError(`JSON 格式错误：${errMsg(err)}`);
        return;
      }
    } else {
      if (!form.name.trim()) {
        setError('请填写代理名称 name');
        return;
      }
      if (!form.localPort || Number(form.localPort) < 1 || Number(form.localPort) > 65535) {
        setError('请填写合法的本地端口 localPort（1~65535）');
        return;
      }
      if ((form.type === 'tcp' || form.type === 'udp') && (!form.remotePort || Number(form.remotePort) < 1 || Number(form.remotePort) > 65535)) {
        setError('tcp/udp 类型必须填写合法的远端端口 remotePort');
        return;
      }
      if (form.type === 'http' || form.type === 'https' || form.type === 'tcpmux') {
        if (!form.customDomains.trim() && !form.subdomain.trim()) {
          setError(`${form.type.toUpperCase()} 代理至少需要填写 customDomains（绑定域名）或 subdomain（子域名）之一`);
          return;
        }
      }
      if (isSecretType(form.type) && !form.secretKey.trim()) {
        setError(`${form.type} 代理需要填写 secretKey 预共享密钥（可点击右侧「随机」生成）`);
        return;
      }
      proxyPayload = buildNestedProxy(form);
    }

    setSaving(true);
    try {
      if (channel === 'store') {
        if (isEdit && source === 'store') {
          await put(`/nodes/${encodeURIComponent(node.id)}/store/proxies/${encodeURIComponent(proxyName)}`, { proxy: proxyPayload });
        } else if (isEdit && source !== 'store' && source !== '') {
          // 编辑文件代理但选择 Store 下发：同名 Store 优先（Store 会覆盖同名文件配置）
          try {
            await post(`/nodes/${encodeURIComponent(node.id)}/store/proxies`, { proxy: proxyPayload });
          } catch (err: any) {
            if (String(errMsg(err, '')).includes('已存在') || err?.status === 409) {
              await put(`/nodes/${encodeURIComponent(node.id)}/store/proxies/${encodeURIComponent(String(proxyPayload.name || proxyName))}`, { proxy: proxyPayload });
            } else throw err;
          }
        } else if (isEdit) {
          // 未知来源编辑优先 PUT，失败回退 POST
          try {
            await put(`/nodes/${encodeURIComponent(node.id)}/store/proxies/${encodeURIComponent(String(proxyPayload.name || proxyName))}`, { proxy: proxyPayload });
          } catch (err: any) {
            if (err?.status === 422 || err?.status === 404) {
              await post(`/nodes/${encodeURIComponent(node.id)}/store/proxies`, { proxy: proxyPayload });
            } else throw err;
          }
        } else {
          await post(`/nodes/${encodeURIComponent(node.id)}/store/proxies`, { proxy: proxyPayload });
        }
        toast.success(isEdit ? 'Store 代理已更新' : 'Store 代理已创建', String(proxyPayload.name || ''));
      } else {
        await post(`/nodes/${encodeURIComponent(node.id)}/config/proxies`, { proxy: proxyPayload, reload: true });
        toast.success('已写入 frpc.toml 并热加载', `${String(proxyPayload.name || '')}（原配置已自动备份）`);
      }
      bumpNodesVersion();
      onSaved?.();
      onClose();
    } catch (err) {
      toast.error('保存代理失败', errMsg(err));
    } finally {
      setSaving(false);
    }
  };

  const channelBadge = channel === 'store' ? (
    <Badge variant="teal"><Zap size={11} /> Store Dynamic API</Badge>
  ) : (
    <Badge variant="amber"><FileCode2 size={11} /> frpc.toml [[proxies]]</Badge>
  );

  return (
    <Modal
      title={isEdit ? `编辑代理 · ${proxyName}` : `新增代理 · ${node.name}`}
      subtitle={
        channel === 'store'
          ? '调用 frpc /api/store/proxies 接口，无需重载或重启即时生效（同名 Store 配置优先于文件配置）'
          : '结构化写入 frpc.toml 的 [[proxies]]，写入前自动备份并调用 /api/reload 热加载，支持未开启 Store 的 frpc'
      }
      onClose={onClose}
      width={680}
      footer={
        <>
          <button type="button" className="btn btn-outline" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button type="button" className="btn btn-primary" onClick={handleSave} disabled={saving}>
            {saving && <Spinner size={14} />}
            {channel === 'store' ? (isEdit ? '保存 Store 代理' : '创建 Store 代理') : '写入配置并热加载'}
          </button>
        </>
      }
    >
      <div className="flex items-center justify-between mb-12 flex-wrap gap-8">
        <div className="flex items-center gap-6 flex-wrap">
          {channelBadge}
          {isSecretType(form.type) && <Badge variant="violet"><ShieldCheck size={11} /> 加密访问协议</Badge>}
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
              Store 动态下发（免重启）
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
        {channel === 'store' && node.capabilities && !storeAvailable && (
          <div className="field-hint mt-6 text-amber">当前节点探测到 Store 未开启，下发可能被拒绝（需 frpc.toml 配置 store.path）。可改用右侧「写入配置文件」。</div>
        )}
        {channel === 'config' && (
          <div className="field-hint mt-6">适用于 stcp / xtcp / 普通代理的持久化配置；同名条目会被更新，其余原有代理与 Visitor 保持不变。</div>
        )}
      </div>

      {error && <div className="inline-alert inline-alert-error mb-12">{error}</div>}

      {advanced ? (
        <div>
          <div className="field-hint mb-8">直接编辑完整嵌套 ProxyDefinition JSON（Store 与配置文件模式均支持）。</div>
          <CodeTextarea value={jsonText} onChange={setJsonText} height={320} />
        </div>
      ) : (
        <>
          <div className="grid-2">
            <Field label="代理名称 name" required hint={isEdit ? '名称创建后不可修改（如需改名请新建后删除旧代理）' : 'stcp/sudp/xtcp 的名称将用于 Visitor 的 serverName'}>
              <input className="input font-mono" value={form.name} disabled={isEdit} onChange={(e) => setField('name', e.target.value)} placeholder={isSecretType(form.type) ? 'secret-ssh' : 'web-ssh-tunnel'} />
            </Field>
            <Field label="代理类型 type" required>
              <select className="select font-mono" value={form.type} onChange={(e) => setField('type', e.target.value as ProxyType)}>
                {ALL_PROXY_TYPES.map((t) => (
                  <option key={t} value={t}>{t}{isSecretType(t) ? '（加密共享）' : ''}</option>
                ))}
              </select>
            </Field>
            <Field label="本地 IP localIP">
              <input className="input font-mono" value={form.localIP} onChange={(e) => setField('localIP', e.target.value)} placeholder="127.0.0.1" />
            </Field>
            <Field label="本地端口 localPort" required>
              <input type="number" className="input font-mono" value={form.localPort} onChange={(e) => setField('localPort', e.target.value)} />
            </Field>
            {(form.type === 'tcp' || form.type === 'udp') && (
              <Field label="远端端口 remotePort" required>
                <input type="number" className="input font-mono" value={form.remotePort} onChange={(e) => setField('remotePort', e.target.value)} />
              </Field>
            )}
            {(form.type === 'http' || form.type === 'https' || form.type === 'tcpmux') && (
              <Field label="绑定域名 customDomains" required={form.type === 'tcpmux'} hint={form.type === 'tcpmux' ? '与 subdomain 至少填一项' : '多个域名用英文逗号分隔；与 subdomain 至少填一项'}>
                <input className="input font-mono" value={form.customDomains} onChange={(e) => setField('customDomains', e.target.value)} placeholder="app.example.com, api.example.com" />
              </Field>
            )}
            {(form.type === 'http' || form.type === 'https' || form.type === 'tcpmux') && (
              <Field label="子域名 subdomain（可选）" hint="需 frps 配置 subdomainHost">
                <input className="input font-mono" value={form.subdomain} onChange={(e) => setField('subdomain', e.target.value)} placeholder="shop01" />
              </Field>
            )}
            {form.type === 'tcpmux' && (
              <Field label="复用器 multiplexer" hint="当前仅支持 httpconnect">
                <select className="select font-mono" value={form.multiplexer} onChange={(e) => setField('multiplexer', e.target.value)}>
                  <option value="httpconnect">httpconnect</option>
                </select>
              </Field>
            )}
            {isSecretType(form.type) && (
              <>
                <Field
                  label="预共享密钥 secretKey"
                  required
                  className="col-span-2"
                  hint="访问端 Visitor 必须使用完全相同的 secretKey；frps 不会对外公开此密钥"
                >
                  <div className="flex items-center gap-8">
                    <input type="text" className="input font-mono flex-1" value={form.secretKey} onChange={(e) => setField('secretKey', e.target.value)} placeholder="输入强随机密钥" />
                    <button type="button" className="btn btn-outline btn-sm" onClick={() => setField('secretKey', randomSecret())}>
                      <Shuffle size={13} /> 随机
                    </button>
                  </div>
                </Field>
                <Field label="允许访问用户 allowUsers（可选）" hint="逗号分隔；留空表示不限制（若服务端有 user 隔离场景按需填写）" className="col-span-2">
                  <input className="input font-mono" value={form.allowUsers} onChange={(e) => setField('allowUsers', e.target.value)} placeholder="alice, bob（留空不限制）" />
                </Field>
              </>
            )}
          </div>
          {isSecretType(form.type) && (
            <div className="inline-alert inline-alert-info mt-12 text-xs">
              <strong>{form.type.toUpperCase()}</strong> 不占用 frps 公网端口。创建后请在访问方的 frpc 上配置类型为 <code className="mono">{form.type}</code> 的 <strong>Visitor</strong>（serverName 填「{form.name.trim() || '此代理名称'}」），通过 Visitor 的 <code className="mono">bindAddr:bindPort</code> 访问。
            </div>
          )}
          <div className="mt-12">
            <div className="field-label">{channel === 'store' ? '下发结构预览（Store ProxyDefinition）' : 'frpc.toml 片段预览（保存时按名称合并）'}</div>
            <pre className="code-preview">
              {channel === 'store' ? JSON.stringify(buildNestedProxy(form), null, 2) : buildProxyTomlPreview(form)}
            </pre>
          </div>
        </>
      )}
    </Modal>
  );
}
