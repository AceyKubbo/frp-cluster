export type ChannelProtocol = 'tcp' | 'udp' | 'http' | 'https' | 'stcp' | 'sudp' | 'xtcp';

export interface ChannelProtocolMeta {
  value: ChannelProtocol;
  label: string;
  group: '常规通道' | '加密点对点通道';
  desc: string;
}

export const CHANNEL_PROTOCOLS: ChannelProtocolMeta[] = [
  { value: 'tcp', label: 'TCP', group: '常规通道', desc: '端口转发' },
  { value: 'udp', label: 'UDP', group: '常规通道', desc: 'UDP 转发' },
  { value: 'http', label: 'HTTP', group: '常规通道', desc: '域名映射' },
  { value: 'https', label: 'HTTPS', group: '常规通道', desc: 'HTTPS 域名' },
  { value: 'stcp', label: 'STCP', group: '加密点对点通道', desc: '加密共享' },
  { value: 'sudp', label: 'SUDP', group: '加密点对点通道', desc: 'UDP 加密共享' },
  { value: 'xtcp', label: 'XTCP', group: '加密点对点通道', desc: 'P2P 打洞' },
];

export interface ChannelDraft {
  name: string;
  protocol: ChannelProtocol;
  xtcpFallback: boolean;
  localIP: string;
  localPort: string;
  remotePort: string;
  customDomains: string;
  subdomain: string;
  secretKey: string;
  allowUsers: string;
  bindAddr: string;
  bindPort: string;
  xtcpProtocol: 'quic' | 'kcp';
  keepTunnelOpen: boolean;
  fallbackTimeoutMs: string;
}

export interface ChannelNames {
  proxyName: string;
  xtcpProxyName: string;
  visitorName: string;
  stcpVisitorName: string;
  xtcpVisitorName: string;
}

export type ChannelPayload = Record<string, unknown>;

export function isSecretChannelProtocol(protocol: string): boolean {
  return protocol === 'stcp' || protocol === 'sudp' || protocol === 'xtcp';
}

export function usesXtcp(draft: Pick<ChannelDraft, 'protocol' | 'xtcpFallback'>): boolean {
  return draft.protocol === 'xtcp' || (draft.protocol === 'stcp' && draft.xtcpFallback);
}

export function defaultBindPortFor(protocol: ChannelProtocol, xtcpFallback = false): string {
  if (protocol === 'sudp') return '15353';
  if (protocol === 'xtcp' || (protocol === 'stcp' && xtcpFallback)) return '13390';
  return '13389';
}

export function deriveChannelNames(rawName: string, protocol: ChannelProtocol, xtcpFallback: boolean): ChannelNames {
  const name = String(rawName || '').trim();
  if (protocol === 'stcp' && xtcpFallback) {
    return {
      proxyName: name,
      xtcpProxyName: `${name}-xtcp`,
      visitorName: `${name}-xtcp-visitor`,
      stcpVisitorName: `${name}-stcp-visitor`,
      xtcpVisitorName: `${name}-xtcp-visitor`,
    };
  }
  const secret = isSecretChannelProtocol(protocol);
  return {
    proxyName: name,
    xtcpProxyName: '',
    visitorName: secret ? `${name}-visitor` : '',
    stcpVisitorName: '',
    xtcpVisitorName: '',
  };
}

function splitList(raw: string): string[] {
  return String(raw || '')
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function secretProxySub(draft: ChannelDraft): ChannelPayload {
  const sub: ChannelPayload = {
    localIP: draft.localIP.trim() || '127.0.0.1',
    localPort: Number(draft.localPort),
    secretKey: draft.secretKey.trim(),
  };
  const users = splitList(draft.allowUsers);
  if (users.length) sub.allowUsers = users;
  return sub;
}

export function buildChannelProxyDefinitions(draft: ChannelDraft): ChannelPayload[] {
  const names = deriveChannelNames(draft.name, draft.protocol, draft.xtcpFallback);
  if (!isSecretChannelProtocol(draft.protocol)) {
    const sub: ChannelPayload = {
      localIP: draft.localIP.trim() || '127.0.0.1',
      localPort: Number(draft.localPort),
    };
    if (draft.protocol === 'tcp' || draft.protocol === 'udp') {
      sub.remotePort = Number(draft.remotePort);
    } else {
      const domains = splitList(draft.customDomains);
      const subdomain = draft.subdomain.trim();
      if (domains.length) sub.customDomains = domains;
      if (subdomain) sub.subdomain = subdomain;
    }
    return [{ name: names.proxyName, type: draft.protocol, [draft.protocol]: sub }];
  }

  if (draft.protocol === 'stcp' && draft.xtcpFallback) {
    return [
      { name: names.proxyName, type: 'stcp', stcp: secretProxySub(draft) },
      { name: names.xtcpProxyName, type: 'xtcp', xtcp: secretProxySub(draft) },
    ];
  }

  return [{ name: names.proxyName, type: draft.protocol, [draft.protocol]: secretProxySub(draft) }];
}

export function buildChannelVisitorDefinitions(draft: ChannelDraft): ChannelPayload[] {
  if (!isSecretChannelProtocol(draft.protocol)) return [];
  const names = deriveChannelNames(draft.name, draft.protocol, draft.xtcpFallback);
  const secretKey = draft.secretKey.trim();
  const bindAddr = draft.bindAddr.trim() || '127.0.0.1';
  const bindPort = Number(draft.bindPort);

  if (draft.protocol === 'stcp' && draft.xtcpFallback) {
    const fallbackVisitor: ChannelPayload = {
      name: names.stcpVisitorName,
      type: 'stcp',
      stcp: {
        serverName: names.proxyName,
        secretKey,
        bindAddr,
        bindPort: -1,
      },
    };
    const xtcpSub: ChannelPayload = {
      serverName: names.xtcpProxyName,
      secretKey,
      bindAddr,
      bindPort,
      protocol: draft.xtcpProtocol === 'kcp' ? 'kcp' : 'quic',
    };
    if (draft.keepTunnelOpen) xtcpSub.keepTunnelOpen = true;
    const rawTimeout = draft.fallbackTimeoutMs.trim();
    const timeoutMs = rawTimeout === '' ? 1000 : Number(rawTimeout);
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) xtcpSub.fallbackTimeoutMs = Math.trunc(timeoutMs);
    xtcpSub.fallbackTo = names.stcpVisitorName;
    return [
      fallbackVisitor,
      { name: names.xtcpVisitorName, type: 'xtcp', xtcp: xtcpSub },
    ];
  }

  if (draft.protocol === 'xtcp') {
    const xtcpSub: ChannelPayload = {
      serverName: names.proxyName,
      secretKey,
      bindAddr,
      bindPort,
      protocol: draft.xtcpProtocol === 'kcp' ? 'kcp' : 'quic',
    };
    if (draft.keepTunnelOpen) xtcpSub.keepTunnelOpen = true;
    return [{ name: names.visitorName, type: 'xtcp', xtcp: xtcpSub }];
  }

  return [
    {
      name: names.visitorName,
      type: draft.protocol,
      [draft.protocol]: {
        serverName: names.proxyName,
        secretKey,
        bindAddr,
        bindPort,
      },
    },
  ];
}

export function validateChannelDraft(
  draft: ChannelDraft,
  opts: { proxyNodeId: string; visitorNodeIds: string[] },
): string | null {
  const name = draft.name.trim();
  if (!name) return '请填写通道名称 name';
  if (name.length > 100) return '通道名称最多 100 个字符';
  if (/[\r\n\0-\x1f]/.test(name)) return '通道名称不能包含换行或控制字符';
  if (!opts.proxyNodeId) return '请选择 Proxy 所在 frpc 客户端';

  const localPort = Number(draft.localPort);
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
    return '本地端口 localPort 必须是 1~65535 的整数';
  }
  if (draft.protocol === 'tcp' || draft.protocol === 'udp') {
    const remotePort = Number(draft.remotePort);
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
      return `${draft.protocol.toUpperCase()} 通道必须填写 1~65535 的远端端口 remotePort`;
    }
  }
  if (draft.protocol === 'http' || draft.protocol === 'https') {
    if (!splitList(draft.customDomains).length && !draft.subdomain.trim()) {
      return `${draft.protocol.toUpperCase()} 通道至少需要填写 customDomains（绑定域名）或 subdomain（子域名）`;
    }
  }

  if (isSecretChannelProtocol(draft.protocol)) {
    if (!draft.secretKey.trim()) return '请填写预共享密钥 secretKey（可点击随机生成）';
    const bindPort = Number(draft.bindPort);
    if (!Number.isInteger(bindPort) || bindPort < 1 || bindPort > 65535) {
      return 'Visitor 本地监听端口 bindPort 必须是 1~65535 的整数';
    }
    if (!opts.visitorNodeIds.length) return '请至少选择一台 Visitor 客户端';
    if (opts.visitorNodeIds.includes(opts.proxyNodeId)) return 'Visitor 客户端不能与 Proxy 客户端相同';
    if (usesXtcp(draft)) {
      if (draft.xtcpProtocol !== 'quic' && draft.xtcpProtocol !== 'kcp') {
        return 'XTCP 打洞协议 protocol 仅支持 quic 或 kcp';
      }
      if (draft.protocol === 'stcp' && draft.xtcpFallback && draft.fallbackTimeoutMs.trim() !== '') {
        const ms = Number(draft.fallbackTimeoutMs);
        if (!Number.isInteger(ms) || ms < 1 || ms > 60000) {
          return 'XTCP 回退超时 fallbackTimeoutMs 必须是 1~60000 的整数（毫秒）';
        }
      }
    }
  }
  return null;
}

export function summarizeProxyDefinition(def: ChannelPayload): string {
  const type = String(def.type || '');
  const name = String(def.name || '');
  const sub = (def[type] && typeof def[type] === 'object' ? def[type] : {}) as ChannelPayload;
  const target = `${String(sub.localIP || '127.0.0.1')}:${String(sub.localPort ?? '?')}`;
  const remote = sub.remotePort !== undefined ? ` → 远端 :${String(sub.remotePort)}` : '';
  const domain = Array.isArray(sub.customDomains)
    ? sub.customDomains.join(', ')
    : String(sub.subdomain || '');
  let tail = remote;
  if (domain) tail = ` → ${domain}`;
  if (sub.secretKey !== undefined) tail = ' · 加密共享';
  return `${name} [${type.toUpperCase()}] ${target}${tail}`;
}

export function summarizeVisitorDefinition(def: ChannelPayload): string {
  const type = String(def.type || '');
  const name = String(def.name || '');
  const sub = (def[type] && typeof def[type] === 'object' ? def[type] : {}) as ChannelPayload;
  const parts = [`${name} [${type.toUpperCase()}]`];
  parts.push(`serverName=${String(sub.serverName || '')}`);
  parts.push(`bindPort=${String(sub.bindPort ?? '')}`);
  if (sub.fallbackTo) parts.push(`fallbackTo=${String(sub.fallbackTo)}`);
  if (sub.protocol && type === 'xtcp') parts.push(`protocol=${String(sub.protocol)}`);
  return parts.join(' · ');
}
