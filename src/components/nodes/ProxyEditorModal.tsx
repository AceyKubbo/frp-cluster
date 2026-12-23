import React, { useState } from 'react';
import type { NodeDto, ProxyDto } from '../../../shared/types';
import { post, put } from '../../api/client';
import { Modal, Field, Toggle, CodeTextarea, Spinner, Badge } from '../ui';
import { useToast, useUI } from '../../context/AppContext';
import { errMsg } from '../../utils/format';

type StoreProxyType = 'tcp' | 'udp' | 'http' | 'https' | 'tcpmux';

interface ProxyFormState {
  name: string;
  type: StoreProxyType;
  localIP: string;
  localPort: string;
  remotePort: string;
  customDomains: string;
  subdomain: string;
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
    };
  }
  const p = proxy as Record<string, unknown>;
  const typeRaw = String(p.type || 'tcp') as StoreProxyType;
  const type: StoreProxyType = ['tcp', 'udp', 'http', 'https', 'tcpmux'].includes(typeRaw) ? typeRaw : 'tcp';
  const rawNested = (p.raw && typeof p.raw === 'object' ? p.raw : p) as Record<string, unknown>;
  const nested = (rawNested[type] && typeof rawNested[type] === 'object' ? rawNested[type] : {}) as Record<string, unknown>;
  const flat = (typeof rawNested.localIP === 'object' ? {} : rawNested) as Record<string, unknown>;

  const localIP = toStr(nested.localIP ?? nested.local_ip ?? flat.localIP ?? p.localIP, '127.0.0.1');
  const localPort = toStr(nested.localPort ?? nested.local_port ?? flat.localPort ?? p.localPort ?? (String(p.localAddr || '').split(':').pop()), '8080');
  const remotePort = toStr(nested.remotePort ?? nested.remote_port ?? flat.remotePort ?? p.remotePort, type === 'tcp' || type === 'udp' ? '20080' : '');
  let domains = '';
  const cd = nested.customDomains ?? nested.custom_domains ?? p.customDomains;
  if (Array.isArray(cd)) domains = cd.join(', ');
  else if (typeof cd === 'string') domains = cd;
  else if (p.remoteAddr && String(p.remoteAddr).includes('.')) domains = String(p.remoteAddr).split(':')[0];

  return {
    name: String(p.name || ''),
    type,
    localIP,
    localPort,
    remotePort,
    customDomains: domains,
    subdomain: toStr(nested.subdomain ?? p.subdomain),
  };
}

function buildNestedProxy(s: ProxyFormState): Record<string, unknown> {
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
    if (s.type === 'tcpmux') {
      sub.multiplexer = 'httpconnect';
      if (s.customDomains.trim()) sub.customDomains = domains;
    }
  }
  if (s.subdomain.trim()) sub.subdomain = s.subdomain.trim();
  return {
    name: s.name.trim(),
    type: s.type,
    [s.type]: sub,
  };
}

export function ProxyEditorModal({
  node,
  proxy,
  onClose,
  onSaved,
}: {
  node: Pick<NodeDto, 'id' | 'name'>;
  proxy?: ProxyDto | Record<string, unknown> | null;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const isEdit = Boolean(proxy && (proxy as ProxyDto).name);
  const proxyName = String((proxy as Record<string, unknown> | null | undefined)?.name || '');
  const [form, setForm] = useState<ProxyFormState>(() => extractInitial(proxy));
  const [advanced, setAdvanced] = useState(false);
  const [jsonText, setJsonText] = useState(() => JSON.stringify(extractInitialJson(proxy), null, 2));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const toast = useToast();
  const { bumpNodesVersion } = useUI();

  function extractInitialJson(p?: ProxyDto | Record<string, unknown> | null): Record<string, unknown> {
    if (p && (p as ProxyDto).raw && typeof (p as ProxyDto).raw === 'object') return (p as ProxyDto).raw as Record<string, unknown>;
    if (p && (p as Record<string, unknown>).tcp || (p as Record<string, unknown> | null)?.[String((p as Record<string, unknown> | null)?.type || 'tcp')]) {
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
        const t = value as StoreProxyType;
        if (t !== 'tcp' && t !== 'udp') next.remotePort = '';
        else if (!next.remotePort) next.remotePort = '20080';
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
      proxyPayload = buildNestedProxy(form);
    }

    setSaving(true);
    try {
      if (isEdit) {
        await put(`/nodes/${encodeURIComponent(node.id)}/store/proxies/${encodeURIComponent(proxyName)}`, { proxy: proxyPayload });
        toast.success('Store 代理已更新', proxyName);
      } else {
        await post(`/nodes/${encodeURIComponent(node.id)}/store/proxies`, { proxy: proxyPayload });
        toast.success('Store 代理已创建', String(proxyPayload.name || ''));
      }
      bumpNodesVersion();
      onSaved?.();
      onClose();
    } catch (err) {
      toast.error('保存 Store 代理失败', errMsg(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title={isEdit ? `编辑 Store 代理 · ${proxyName}` : `新增 Store 代理 · ${node.name}`}
      subtitle="直接调用 frpc 原生 /api/store/proxies 接口，无需重启进程即时生效"
      onClose={onClose}
      width={640}
      footer={
        <>
          <button type="button" className="btn btn-outline" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button type="button" className="btn btn-primary" onClick={handleSave} disabled={saving}>
            {saving && <Spinner size={14} />}
            {isEdit ? '保存代理' : '创建代理'}
          </button>
        </>
      }
    >
      <div className="flex items-center justify-between mb-12">
        <Badge variant="blue">Store Dynamic API</Badge>
        <Toggle checked={advanced} onChange={toggleAdvanced} label="高级 JSON 模式" compact />
      </div>

      {error && <div className="inline-alert inline-alert-error mb-12">{error}</div>}

      {advanced ? (
        <div>
          <div className="field-hint mb-8">直接编辑完整嵌套 Store Proxy JSON。字符串中的端口与地址将原样下发到 frpc。</div>
          <CodeTextarea value={jsonText} onChange={setJsonText} height={320} />
        </div>
      ) : (
        <>
          <div className="grid-2">
            <Field label="代理名称 name" required hint={isEdit ? '名称创建后不可修改（如需改名请新建后删除旧代理）' : undefined}>
              <input className="input font-mono" value={form.name} disabled={isEdit} onChange={(e) => setField('name', e.target.value)} placeholder="web-ssh-tunnel" />
            </Field>
            <Field label="代理类型 type" required>
              <select className="select font-mono" value={form.type} onChange={(e) => setField('type', e.target.value as StoreProxyType)}>
                <option value="tcp">tcp</option>
                <option value="udp">udp</option>
                <option value="http">http</option>
                <option value="https">https</option>
                <option value="tcpmux">tcpmux</option>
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
              <Field label="绑定域名 customDomains" hint="多个域名用英文逗号分隔">
                <input className="input font-mono" value={form.customDomains} onChange={(e) => setField('customDomains', e.target.value)} placeholder="app.example.com, api.example.com" />
              </Field>
            )}
            {(form.type === 'http' || form.type === 'https') && (
              <Field label="子域名 subdomain（可选）" hint="需 frps 配置 subdomainHost">
                <input className="input font-mono" value={form.subdomain} onChange={(e) => setField('subdomain', e.target.value)} placeholder="shop01" />
              </Field>
            )}
          </div>
          <div className="mt-12">
            <div className="field-label">下发结构预览</div>
            <pre className="code-preview">{JSON.stringify(buildNestedProxy(form), null, 2)}</pre>
          </div>
        </>
      )}
    </Modal>
  );
}
