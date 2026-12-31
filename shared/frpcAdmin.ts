import type {
  AdminEndpointCandidate,
  ClientInfoDto,
  ProxyDto,
} from './types.js';

export const DEFAULT_FRPC_WEB_SERVER_PORT = 7400;

const ONLINE_PROXY_STATUSES = new Set(['online', 'running', 'success', 'unknown']);

const BLOCKED_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata',
  '::ffff:169.254.169.254',
  'fd00:ec2::254',
]);

/** 明确的非 Web 业务端口：避免把名字含 web/admin 的 SSH、RDP、数据库隧道误认成 frpc 管理端 */
const NON_WEB_LOCAL_PORTS = new Set([
  21, 22, 23, 25, 53, 110, 143, 465, 587, 993, 995,
  3306, 3389, 5432, 5900, 6379, 9200, 27017,
]);

/** 仅当名称明确指向 frpc 自身 webServer 时才作为非标准本地端口的兜底识别 */
const STRONG_FRPC_ADMIN_NAME_RE =
  /(^|[-_.])(frpc[-_]?(admin|web|webadmin|webserver|dashboard|mgmt|manage|console)|(admin|dashboard|web)[-_]?frpc|web[-_]?server)([-_.]|$)/i;

const FRPC_ADMIN_NAME_FOR_UNKNOWN_PORT_RE =
  /(^|[-_.])frpc[-_]?(admin|web|webadmin|webserver|dashboard|mgmt)([-_.]|$)/i;

function toPort(v: unknown): number {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : 0;
}

function portFromAddr(addr: unknown): number {
  const s = String(addr || '').trim();
  if (!s) return 0;
  const idx = s.lastIndexOf(':');
  if (idx < 0) return 0;
  return toPort(s.slice(idx + 1));
}

function isWildcardHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return !h || h === '0.0.0.0' || h === '::' || h === '::0' || h === '0:0:0:0:0:0:0:0';
}

export function isBlockedMetadataHost(host: string): boolean {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return BLOCKED_HOSTS.has(h);
}

/** 将裸主机规范化为可放入 URL 的形式（IPv6 自动补 []） */
export function formatHostForUrl(host: string): string {
  const h = String(host || '').trim().replace(/^\[|\]$/g, '');
  if (!h) return '';
  return h.includes(':') ? `[${h}]` : h;
}

/** 清理用户输入或 endpoint 中的主机（兼容带 scheme、端口、路径或 IPv6 括号） */
export function cleanHostInput(raw: string): string {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (s.includes('://')) {
    try {
      s = new URL(s).hostname;
    } catch {
      s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split('/')[0];
    }
  } else {
    s = s.split('/')[0];
  }
  s = s.trim().replace(/^\[|\]$/g, '');
  // 非 IPv6（冒号最多一个）时去掉尾部 :port
  if (s.split(':').length === 2) {
    s = s.replace(/:\d+$/, '');
  }
  return s;
}

export function resolveFrpsDialHost(opts: {
  frpsEndpoint: string;
  frpsServerAddr?: string;
  frpsHostOverride?: string;
}): string {
  const override = cleanHostInput(opts.frpsHostOverride || '');
  if (override && !isWildcardHost(override) && !isBlockedMetadataHost(override)) return override;

  let fromEndpoint = '';
  const ep = String(opts.frpsEndpoint || '').trim();
  if (ep.startsWith('demo://')) {
    fromEndpoint = ep.slice('demo://'.length).split('/')[0].split(':')[0];
  } else {
    fromEndpoint = cleanHostInput(ep);
  }
  if (fromEndpoint && !isWildcardHost(fromEndpoint) && !isBlockedMetadataHost(fromEndpoint)) return fromEndpoint;

  const serverAddr = cleanHostInput(opts.frpsServerAddr || '');
  if (serverAddr && !isWildcardHost(serverAddr) && !isBlockedMetadataHost(serverAddr)) return serverAddr;
  return '127.0.0.1';
}

function extractLocalPort(p: ProxyDto): number {
  const direct = toPort(p.localPort) || portFromAddr(p.localAddr);
  if (direct) return direct;
  const type = String(p.type || '').toLowerCase();
  const cfg = (p.config && typeof p.config === 'object' ? p.config[type] : undefined) as Record<string, unknown> | undefined;
  const raw = (p.raw && typeof p.raw === 'object' ? p.raw : {}) as Record<string, any>;
  const rawConf = raw.conf && typeof raw.conf === 'object' ? raw.conf : raw;
  return (
    toPort(cfg?.localPort) ||
    toPort(cfg?.local_port) ||
    toPort(raw.local_port) ||
    toPort(raw.localPort) ||
    toPort(rawConf.local_port) ||
    toPort(rawConf.localPort) ||
    toPort(raw[type]?.localPort)
  );
}

function extractRemotePort(p: ProxyDto): number {
  const direct = toPort(p.remotePort) || portFromAddr(p.remoteAddr);
  if (direct) return direct;
  const type = String(p.type || '').toLowerCase();
  const cfg = (p.config && typeof p.config === 'object' ? p.config[type] : undefined) as Record<string, unknown> | undefined;
  const raw = (p.raw && typeof p.raw === 'object' ? p.raw : {}) as Record<string, any>;
  const rawConf = raw.conf && typeof raw.conf === 'object' ? raw.conf : raw;
  return (
    toPort(cfg?.remotePort) ||
    toPort(cfg?.remote_port) ||
    toPort(raw.remote_port) ||
    toPort(raw.remotePort) ||
    toPort(rawConf.remote_port) ||
    toPort(rawConf.remotePort) ||
    toPort(raw[type]?.remotePort)
  );
}

function cleanDomain(raw: unknown): string {
  let d = String(raw || '').trim().toLowerCase();
  if (!d) return '';
  d = d.replace(/^https?:\/\//, '').split('/')[0].split('@').pop() || '';
  if (d.startsWith('[')) {
    const end = d.indexOf(']');
    d = end > 0 ? d.slice(0, end + 1) : '';
  } else if (d.split(':').length === 2) {
    d = d.split(':')[0];
  }
  d = d.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!d || isBlockedMetadataHost(d)) return '';
  if (/^\d+\.\d+\.\d+\.\d+$/.test(d) || d.includes(':')) return d;
  return /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(d) ? d : '';
}

function extractDomain(p: ProxyDto, serverInfo?: Record<string, unknown> | null): string {
  for (const d of p.customDomains || []) {
    const cleaned = cleanDomain(d);
    if (cleaned) return cleaned;
  }
  if (p.subdomain) {
    const subHost = cleanDomain(serverInfo?.subdomainHost ?? serverInfo?.subdomain_host);
    const sub = cleanDomain(p.subdomain);
    if (sub && subHost) {
      const full = `${sub}.${subHost}`;
      return isBlockedMetadataHost(full) ? '' : full;
    }
  }
  return '';
}

function isProxyDisabled(p: ProxyDto): boolean {
  const st = String(p.status || '').toLowerCase();
  return p.enabled === false || st === 'disabled';
}

function isProxyOnline(p: ProxyDto): boolean {
  if (isProxyDisabled(p)) return false;
  const st = String(p.status || '').toLowerCase();
  return ONLINE_PROXY_STATUSES.has(st);
}

export function isValidAdminEndpointUrl(endpoint: string): boolean {
  const s = String(endpoint || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (!u.hostname || isBlockedMetadataHost(u.hostname)) return false;
    // 模板里端口占位符为空时避免 http://host: 被 URL 静默吞掉冒号
    if (/^https?:\/\/[^/]*:(?:\/|$)/i.test(s)) return false;
    return true;
  } catch {
    return false;
  }
}

/** 判断主机是否为局域网/内网地址（私有 IPv4、回环、IPv6 ULA/link-local/loopback） */
export function isLanHost(raw: string): boolean {
  let h = String(raw || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (isBlockedMetadataHost(h)) return false;
  // IPv4-mapped IPv6（::ffff:10.0.0.1）按 IPv4 判断
  if (h.startsWith('::ffff:')) h = h.slice('::ffff:'.length);
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const parts = v4.slice(1).map((x) => Number(x));
    if (parts.some((p) => p > 255)) return false;
    const [a, b] = parts;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 127) return true;
    if (a === 169 && b === 254) return false;
    return false;
  }
  if (!h.includes(':')) return false;
  if (h === '::1') return true;
  // IPv6 ULA fc00::/7 与 link-local fe80::/10
  if (/^f[cd][0-9a-f]{0,2}:/.test(h)) return true;
  if (/^fe[89ab][0-9a-f]?:/.test(h)) return true;
  return false;
}

/** 构造 frpc 的局域网管理地址（基于 frps 上报的 clientIP，仅当其为局域网地址时） */
export function buildFrpcLanEndpoint(
  client: { clientIP?: string; hostname?: string },
  webServerPort?: number,
): string {
  const webPort = toPort(webServerPort) || DEFAULT_FRPC_WEB_SERVER_PORT;
  const ip = String(client.clientIP || '').trim();
  if (!ip || !isLanHost(ip)) return '';
  const endpoint = `http://${formatHostForUrl(ip)}:${webPort}`;
  return isValidAdminEndpointUrl(endpoint) ? endpoint : '';
}

interface FrpcCandidateContext {
  webPort: number;
  serverInfo: Record<string, unknown>;
  vhostHTTPPort: number;
  vhostHTTPSPort: number;
  frpsHostUrl: string;
}

function buildCandidateContext(opts: {
  frpsEndpoint: string;
  frpsServerAddr?: string;
  frpsHostOverride?: string;
  serverInfo?: Record<string, unknown> | null;
  webServerPort?: number;
}): FrpcCandidateContext {
  const webPort = toPort(opts.webServerPort) || DEFAULT_FRPC_WEB_SERVER_PORT;
  const serverInfo = opts.serverInfo || {};
  const vhostHTTPPort = Number(serverInfo.vhostHTTPPort ?? serverInfo.vhost_http_port ?? 0) || 0;
  const vhostHTTPSPort = Number(serverInfo.vhostHTTPSPort ?? serverInfo.vhost_https_port ?? 0) || 0;
  const frpsHost = resolveFrpsDialHost({
    frpsEndpoint: opts.frpsEndpoint,
    frpsServerAddr: opts.frpsServerAddr,
    frpsHostOverride: opts.frpsHostOverride,
  });
  return {
    webPort,
    serverInfo,
    vhostHTTPPort,
    vhostHTTPSPort,
    frpsHostUrl: formatHostForUrl(frpsHost),
  };
}

function buildCandidateForProxy(
  p: ProxyDto,
  ctx: FrpcCandidateContext,
  matchedBy: 'localPort' | 'name',
): AdminEndpointCandidate | null {
  const type = String(p.type || '').toLowerCase();
  if (type !== 'tcp' && type !== 'http' && type !== 'https') return null;
  if (isProxyDisabled(p)) return null;
  const proxyName = String(p.name || '');
  const localPort = extractLocalPort(p);
  const proxyOnline = isProxyOnline(p);
  let endpoint = '';
  let source: AdminEndpointCandidate['source'] = 'frps-tcp-proxy';
  let remotePort: number | undefined;
  let domain: string | undefined;
  let tlsSkipVerify: boolean | undefined;

  if (type === 'tcp') {
    remotePort = extractRemotePort(p) || undefined;
    if (!remotePort) return null;
    endpoint = `http://${ctx.frpsHostUrl}:${remotePort}`;
    source = 'frps-tcp-proxy';
  } else {
    domain = extractDomain(p, ctx.serverInfo);
    if (!domain) return null;
    const domainUrl = formatHostForUrl(domain);
    if (type === 'http') {
      const portSuffix = ctx.vhostHTTPPort > 0 && ctx.vhostHTTPPort !== 80 ? `:${ctx.vhostHTTPPort}` : '';
      endpoint = `http://${domainUrl}${portSuffix}`;
      source = 'frps-http-proxy';
    } else {
      const portSuffix = ctx.vhostHTTPSPort > 0 && ctx.vhostHTTPSPort !== 443 ? `:${ctx.vhostHTTPSPort}` : '';
      endpoint = `https://${domainUrl}${portSuffix}`;
      source = 'frps-https-proxy';
      tlsSkipVerify = false;
    }
  }

  if (!isValidAdminEndpointUrl(endpoint)) return null;

  const localDesc = localPort > 0 ? `本地 :${localPort}` : (matchedBy === 'name' ? '按名称识别' : '');
  const targetDesc =
    type === 'tcp'
      ? `frps :${remotePort} → ${localDesc || 'webServer'}`
      : `${domain}${type === 'http' && ctx.vhostHTTPPort > 0 && ctx.vhostHTTPPort !== 80 ? ':' + ctx.vhostHTTPPort : ''} → ${localDesc || 'webServer'}`;
  const label = `${type.toUpperCase()} 隧道 ${proxyName}（${targetDesc}）${proxyOnline ? '' : ' · 隧道离线'}`;

  return {
    endpoint,
    source,
    viaFrps: true,
    proxyName,
    proxyType: type,
    ...(localPort > 0 ? { localPort } : {}),
    ...(remotePort ? { remotePort } : {}),
    ...(domain ? { customDomains: [domain] } : {}),
    proxyOnline,
    matchedBy,
    label,
    ...(tlsSkipVerify !== undefined ? { tlsSkipVerify } : {}),
  };
}

/**
 * 从该客户端上报到 frps 的代理中，识别可用于直连 frpc webServer 的管理隧道。
 * 只匹配 localPort == webServerPort（默认 7400）或明确命名为 frpc webServer 的管理隧道，
 * 绝不会把普通 SSH/RDP/业务 Web 隧道当成管理端。
 */
export function buildFrpcAdminCandidates(opts: {
  proxies: ProxyDto[];
  frpsEndpoint: string;
  frpsServerAddr?: string;
  frpsHostOverride?: string;
  serverInfo?: Record<string, unknown> | null;
  webServerPort?: number;
}): AdminEndpointCandidate[] {
  const ctx = buildCandidateContext(opts);
  const scored: Array<{ c: AdminEndpointCandidate; score: number; order: number }> = [];
  let order = 0;

  for (const p of opts.proxies || []) {
    const type = String(p.type || '').toLowerCase();
    if (type !== 'tcp' && type !== 'http' && type !== 'https') continue;
    if (isProxyDisabled(p)) continue;
    const proxyName = String(p.name || '');

    const localPort = extractLocalPort(p);
    const portMatched = localPort > 0 && localPort === ctx.webPort;
    let matchedBy: 'localPort' | 'name' | null = null;

    if (portMatched) {
      matchedBy = 'localPort';
    } else if (localPort === 0) {
      // 部分 frps 版本未返回 local_port 时，仅对强特征 frpc 管理命名做保守匹配
      if (FRPC_ADMIN_NAME_FOR_UNKNOWN_PORT_RE.test(proxyName)) matchedBy = 'name';
    } else if (!NON_WEB_LOCAL_PORTS.has(localPort) && STRONG_FRPC_ADMIN_NAME_RE.test(proxyName)) {
      matchedBy = 'name';
    }
    if (!matchedBy) continue;

    const candidate = buildCandidateForProxy(p, ctx, matchedBy);
    if (!candidate) continue;

    let score = 0;
    if (candidate.proxyOnline) score += 100;
    if (matchedBy === 'localPort') score += 40;
    if (type === 'tcp') score += 20;

    scored.push({ order: order++, score, c: candidate });
  }

  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  const seen = new Set<string>();
  const out: AdminEndpointCandidate[] = [];
  for (const item of scored) {
    if (seen.has(item.c.endpoint)) continue;
    seen.add(item.c.endpoint);
    out.push(item.c);
    if (out.length >= 8) break;
  }
  return out;
}

/**
 * 快捷纳管入口：识别单条 tcp/http/https 隧道是否为疑似 frpc 管理端。
 * 与自动发现不同，这里按需求放宽为「本地端口为 frpc webServer 端口（默认 7400）或隧道名称包含 frpc」。
 */
export function buildSuspectedFrpcTunnelCandidate(opts: {
  proxy: ProxyDto;
  frpsEndpoint: string;
  frpsServerAddr?: string;
  frpsHostOverride?: string;
  serverInfo?: Record<string, unknown> | null;
  webServerPort?: number;
}): AdminEndpointCandidate | null {
  const p = opts.proxy;
  const type = String(p.type || '').toLowerCase();
  if (type !== 'tcp' && type !== 'http' && type !== 'https') return null;
  if (isProxyDisabled(p)) return null;
  const ctx = buildCandidateContext(opts);
  const localPort = extractLocalPort(p);
  const portMatched = localPort > 0 && localPort === ctx.webPort;
  const nameMatched = /frpc/i.test(String(p.name || ''));
  if (!portMatched && !nameMatched) return null;
  return buildCandidateForProxy(p, ctx, portMatched ? 'localPort' : 'name');
}

/**
 * 匹配某客户端在 frps 上报的代理。
 * 仅在代理未显式归属其它 clientId 时才按 user 兜底，避免把 A 客户端的管理隧道算到同 user 的 B 客户端头上。
 */
export function matchClientProxies(
  proxies: ProxyDto[],
  client: { clientID?: string; key?: string; user?: string },
): ProxyDto[] {
  const cid = client.clientID || '';
  const key = client.key || '';
  const matched = (proxies || []).filter((p) => {
    const pcid = p.clientId || '';
    if (!pcid) return false;
    if (cid && pcid === cid) return true;
    if (key && pcid === key) return true;
    return false;
  });
  if (matched.length > 0) return matched;
  if (!client.user) return [];
  return (proxies || []).filter((p) => p.user && p.user === client.user && !(p.clientId && p.clientId !== cid && p.clientId !== key));
}

export interface FrpcAdminResolution {
  suggestedEndpoint: string;
  endpointSource: 'frps-tcp-proxy' | 'frps-http-proxy' | 'frps-https-proxy' | 'template' | 'none';
  /** 基于 frps 上报的 clientIP 推导出的局域网管理地址（仅当 clientIP 为局域网地址时非空） */
  lanEndpoint: string;
  viaFrps: boolean;
  directlyAdoptable: boolean;
  usesClientIP: boolean;
  adoptNote: string;
  adminCandidates: AdminEndpointCandidate[];
  frpsHost: string;
  webServerPort: number;
}

export function renderAdminAddressTemplate(
  template: string,
  ctx: {
    client: { clientIP?: string; hostname?: string; clientID?: string; key?: string };
    frpsHost: string;
    webServerPort: number;
    adminRemotePort?: number;
  },
): string {
  const cid = ctx.client.clientID || '';
  return template
    .replace(/\{\{\s*clientIP\s*\}\}/g, ctx.client.clientIP || ctx.client.hostname || '')
    .replace(/\{\{\s*hostname\s*\}\}/g, ctx.client.hostname || ctx.client.clientIP || '')
    .replace(/\{\{\s*clientID\s*\}\}/g, cid ? encodeURIComponent(cid) : ctx.client.key || '')
    .replace(/\{\{\s*frpsHost\s*\}\}/g, formatHostForUrl(ctx.frpsHost))
    .replace(/\{\{\s*webServerPort\s*\}\}/g, String(ctx.webServerPort))
    .replace(/\{\{\s*adminPort\s*\}\}/g, ctx.adminRemotePort ? String(ctx.adminRemotePort) : '');
}

/**
 * 计算推荐管理地址：
 * - 默认（不传 addressTemplate）：优先取经 frps 隧道直连的候选地址；没有则留空，绝不默认回退动态公网 clientIP。
 * - 显式传 addressTemplate：按用户模板渲染（支持 {{frpsHost}} 等占位符），并如实标注 viaFrps / usesClientIP。
 */
export function resolveFrpcAdminEndpoint(opts: {
  client: Partial<Pick<ClientInfoDto, 'clientIP' | 'hostname' | 'clientID' | 'key' | 'online'>>;
  matchedProxies: ProxyDto[];
  frpsEndpoint: string;
  frpsServerAddr?: string;
  frpsHostOverride?: string;
  serverInfo?: Record<string, unknown> | null;
  webServerPort?: number;
  addressTemplate?: string;
}): FrpcAdminResolution {
  const webPort = toPort(opts.webServerPort) || DEFAULT_FRPC_WEB_SERVER_PORT;
  const frpsHost = resolveFrpsDialHost({
    frpsEndpoint: opts.frpsEndpoint,
    frpsServerAddr: opts.frpsServerAddr,
    frpsHostOverride: opts.frpsHostOverride,
  });
  const adminCandidates = buildFrpcAdminCandidates({
    proxies: opts.matchedProxies,
    frpsEndpoint: opts.frpsEndpoint,
    frpsServerAddr: opts.frpsServerAddr,
    frpsHostOverride: opts.frpsHostOverride,
    serverInfo: opts.serverInfo,
    webServerPort: webPort,
  });
  const best = adminCandidates[0];
  const lanEndpoint = buildFrpcLanEndpoint(opts.client, webPort);
  const clientOnline = opts.client.online !== false;
  const template = String(opts.addressTemplate || '').trim();

  if (template) {
    const usesClientIP = /\{\{\s*clientIP\s*\}\}/.test(template);
    const usesHostname = /\{\{\s*hostname\s*\}\}/.test(template);
    const rendered = renderAdminAddressTemplate(template, {
      client: opts.client,
      frpsHost,
      webServerPort: webPort,
      adminRemotePort: best?.remotePort,
    });
    const valid = isValidAdminEndpointUrl(rendered);
    const suggestedEndpoint = valid ? rendered : '';
    const viaFrps = Boolean(valid && !usesClientIP && !usesHostname);
    const directlyAdoptable = Boolean(valid && clientOnline && viaFrps);
    const adoptNote = !valid
      ? '按当前模板生成的管理地址无效或不完整，请检查模板与端口占位符'
      : usesClientIP
        ? '当前模板使用了客户端上报 IP（clientIP 常为动态公网/NAT 出口，入站可能不可达），已按显式模板生成'
        : viaFrps
          ? '按自定义模板生成，指向 frps 入口地址（非客户端上报 IP）'
          : '按自定义模板生成（请确认该地址在面板侧可达）';
    return {
      suggestedEndpoint,
      endpointSource: valid ? 'template' : 'none',
      lanEndpoint,
      viaFrps,
      directlyAdoptable,
      usesClientIP,
      adoptNote,
      adminCandidates,
      frpsHost,
      webServerPort: webPort,
    };
  }

  if (best) {
    const directlyAdoptable = Boolean(clientOnline && best.proxyOnline);
    const adoptNote = directlyAdoptable
      ? `经 frps 隧道直连（${best.proxyName}，非客户端公网 IP）`
      : !clientOnline
        ? `客户端当前离线；已找到管理隧道 ${best.proxyName}，暂不自动勾选接入`
        : `管理隧道 ${best.proxyName} 当前未在线，暂不自动勾选接入`;
    return {
      suggestedEndpoint: best.endpoint,
      endpointSource: best.source,
      lanEndpoint,
      viaFrps: true,
      directlyAdoptable,
      usesClientIP: false,
      adoptNote,
      adminCandidates,
      frpsHost,
      webServerPort: webPort,
    };
  }

  return {
    suggestedEndpoint: '',
    endpointSource: 'none',
    lanEndpoint,
    viaFrps: false,
    directlyAdoptable: false,
    usesClientIP: false,
    adoptNote: clientOnline
      ? lanEndpoint
        ? `未发现指向本地 webServer(:${webPort}) 的 frps 隧道；检测到局域网地址 ${lanEndpoint}，自动纳管时将优先探测该地址是否可达`
        : `未发现指向本地 webServer(:${webPort}) 的 frps 隧道，默认不采用客户端上报的动态公网 IP；可手动填写内网/VPN 管理地址`
      : `客户端离线且未发现指向 webServer(:${webPort}) 的 frps 管理隧道，默认不采用其动态公网 IP`,
    adminCandidates,
    frpsHost,
    webServerPort: webPort,
  };
}

interface ManagedNodeLike {
  id: string;
  kind?: string;
  name: string;
  endpoint: string;
  clientId?: string;
  clusterId: string;
  upstreamNodeId?: string | null;
  serverAddr?: string;
}

function normEndpoint(ep: string): string {
  return String(ep || '').trim().replace(/\/+$/, '').toLowerCase();
}

/** 规范化主机地址（去 scheme/端口/IPv6 括号并转小写），空地址或通配地址返回空串 */
function hostKey(raw: unknown): string {
  const h = cleanHostInput(String(raw || '')).toLowerCase();
  if (!h || isWildcardHost(h)) return '';
  return h;
}

/** 读取 endpoint 中显式写出的端口（不用 URL.port，避免默认端口被吞掉） */
function endpointExplicitPort(endpoint: unknown): number {
  const raw = String(endpoint || '').trim();
  if (!raw) return 0;
  const s = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split('/')[0] || '';
  if (!s) return 0;
  if (s.startsWith('[')) {
    const close = s.indexOf(']');
    if (close < 0) return 0;
    const rest = s.slice(close + 1);
    return rest.startsWith(':') ? toPort(rest.slice(1)) : 0;
  }
  const firstColon = s.indexOf(':');
  const lastColon = s.lastIndexOf(':');
  if (firstColon < 0 || firstColon !== lastColon) return 0;
  return toPort(s.slice(lastColon + 1));
}

function proxyDomains(p: ProxyDto): string[] {
  const out: string[] = [];
  const doms: unknown[] = Array.isArray(p.customDomains) ? p.customDomains : [];
  for (const d of doms) {
    const c = cleanDomain(d);
    if (c && !out.includes(c)) out.push(c);
  }
  return out;
}

interface CrossMatchOptions {
  frpsId: string;
  clusterId?: string;
  /** 该客户端在当前 frps 上的隧道（matchClientProxies 结果） */
  matchedProxies?: ProxyDto[];
  /** 已纳管 frpc 节点缓存的 frpc admin 隧道列表（key 为节点 id） */
  managedProxies?: Record<string, ProxyDto[]>;
  /** 当前 frps 的已知地址（serverAddr、endpoint 主机、管理面板拨号地址等） */
  frpsHosts?: string[];
  /** 当前 frps 上的全部隧道，用于校验端口归属，防止把属于其它 frpc 的端口算到该节点上 */
  frpsProxies?: ProxyDto[];
  /** 已纳管 frpc 严格解析出的上游 frps id（只含 upstreamNodeId / 精确 serverAddr:port 命中，不含同分组兜底） */
  managedUpstreamFrps?: Record<string, string>;
  /** 交叉匹配中禁止占用的节点 id（如已被规则 1–3 匹配的节点） */
  excludeManagedIds?: string[];
}

type ClientMatchInfo = Partial<Pick<ClientInfoDto, 'clientID' | 'key' | 'hostname' | 'online'>>;

function crossPortType(p: ProxyDto): string {
  const t = String(p.type || 'tcp').toLowerCase();
  return t || 'tcp';
}

function isVhostProxyType(t: string): boolean {
  return t === 'http' || t === 'https';
}

/**
 * 交叉匹配（仅在前置规则都未命中后作为兜底）：
 * - 一个 frpc 只连一个上游 frps：必须能确认候选节点绑定到当前 frps，且上游不是另一个 frps；
 * - 离线客户端（online === false，重启残留的历史 runID）不参与交叉匹配；
 * - 只使用双方都 online 的隧道端口/域名，且 http/https 不使用 vhost 端口做依据；
 * - frps 归属一致性校验：候选节点在线隧道中若某个端口在当前 frps 上属于别的 clientId，则直接排除，
 *   避免把同一服务器/同一 frps 上的另一个 frpc 识别成已纳管节点；
 * - 匹配强度不足或多个候选无法区分时返回 null，绝不猜测合并。
 */
export function matchManagedFrpcByTunnels<T extends ManagedNodeLike>(
  frpcNodes: T[],
  client: ClientMatchInfo,
  opts: CrossMatchOptions,
): T | null {
  if (client && client.online === false) return null;
  const list = (frpcNodes || []).filter((n) => !n.kind || n.kind === 'frpc');
  const frpsId = typeof opts.frpsId === 'string' ? opts.frpsId : '';
  const cid = client.clientID || '';
  const key = client.key || '';

  const excludeSet = new Set<string>();
  for (const id of opts.excludeManagedIds || []) {
    if (typeof id === 'string' && id) excludeSet.add(id);
  }

  const frpsHostsSet = new Set<string>();
  for (const h of opts.frpsHosts || []) {
    const hk = hostKey(h);
    if (hk) frpsHostsSet.add(hk);
  }

  const relPortKeys: string[] = [];
  const relPortValues: number[] = [];
  const relDomains: string[] = [];
  const matched = Array.isArray(opts.matchedProxies) ? opts.matchedProxies : [];
  for (const p of matched) {
    if (!isProxyOnline(p)) continue;
    const t = crossPortType(p);
    if (!isVhostProxyType(t)) {
      const rp = extractRemotePort(p);
      const pk = `${t}:${rp}`;
      if (rp > 0 && !relPortKeys.includes(pk)) {
        relPortKeys.push(pk);
        if (!relPortValues.includes(rp)) relPortValues.push(rp);
      }
    }
    for (const d of proxyDomains(p)) {
      if (!relDomains.includes(d)) relDomains.push(d);
    }
  }
  if (relPortKeys.length === 0 && relDomains.length === 0) return null;

  const hasFrpsProxies = Array.isArray(opts.frpsProxies);
  const frpsOwnersByPort = new Map<number, string[]>();
  if (hasFrpsProxies) {
    for (const p of opts.frpsProxies || []) {
      if (!isProxyOnline(p)) continue;
      const t = crossPortType(p);
      if (isVhostProxyType(t)) continue;
      const rp = extractRemotePort(p);
      if (rp <= 0) continue;
      const owner = typeof p.clientId === 'string' ? p.clientId : '';
      if (!owner) continue;
      const arr = frpsOwnersByPort.get(rp) || [];
      if (!arr.includes(owner)) arr.push(owner);
      frpsOwnersByPort.set(rp, arr);
    }
  }

  const upId = (m: T): string => (typeof m.upstreamNodeId === 'string' ? m.upstreamNodeId : '');
  const muUpId = (m: T): string => {
    if (!opts.managedUpstreamFrps || typeof opts.managedUpstreamFrps !== 'object') return '';
    const v = opts.managedUpstreamFrps[m.id];
    return typeof v === 'string' ? v : '';
  };
  const upstreamMatches = (m: T) => upId(m) !== '' && upId(m) === frpsId;
  const serverAddrKey = (m: T) => hostKey(m.serverAddr || '');
  const boundToFrps = (m: T) =>
    upstreamMatches(m) ||
    (muUpId(m) !== '' && muUpId(m) === frpsId) ||
    (serverAddrKey(m) !== '' && frpsHostsSet.has(serverAddrKey(m)));
  const noUpstreamConflict = (m: T) => {
    if (excludeSet.has(m.id)) return false;
    if (upId(m) !== '' && upId(m) !== frpsId) return false;
    if (muUpId(m) !== '' && muUpId(m) !== frpsId) return false;
    return true;
  };
  const inCandidateScope = (m: T) => noUpstreamConflict(m) && boundToFrps(m);
  const narrowUnique = (arr: T[]): T | null => {
    const byUp = arr.filter((m) => upstreamMatches(m));
    const top = byUp.length > 0 ? byUp : arr;
    return top.length === 1 ? top[0] : null;
  };

  // 4a) 管理端地址直接指向当前 frps 上属于该客户端的在线隧道端口（endpoint 本身即证明经由当前 frps 隧道）
  const byTunnelEndpoint = list.filter((m) => {
    if (!noUpstreamConflict(m)) return false;
    const epPort = endpointExplicitPort(m.endpoint);
    const epHost = hostKey(m.endpoint);
    return epPort > 0 && epHost !== '' && frpsHostsSet.has(epHost) && relPortValues.includes(epPort);
  });
  if (byTunnelEndpoint.length > 0) {
    return narrowUnique(byTunnelEndpoint);
  }

  // 4b) 双方在线隧道共享绑定 + frps 端口归属一致性校验
  const managedProxiesMap = opts.managedProxies && typeof opts.managedProxies === 'object'
    ? opts.managedProxies
    : null;
  if (!managedProxiesMap) return null;

  const scored: Array<{ m: T; score: number }> = [];
  for (const m of list) {
    if (!inCandidateScope(m)) continue;
    const mProxies = managedProxiesMap[m.id];
    if (!Array.isArray(mProxies) || mProxies.length === 0) continue;
    const mOnline = mProxies.filter((mp) => isProxyOnline(mp));
    if (mOnline.length === 0) continue;

    if (hasFrpsProxies) {
      let conflict = false;
      for (const mp of mOnline) {
        if (isVhostProxyType(crossPortType(mp))) continue;
        const rp = extractRemotePort(mp);
        if (rp <= 0) continue;
        const owners = frpsOwnersByPort.get(rp);
        if (owners && owners.length > 0 && !owners.some((o) => o === cid || (key !== '' && o === key))) {
          conflict = true;
          break;
        }
      }
      if (conflict) continue;
    }

    const mPortKeys: string[] = [];
    const mDomains: string[] = [];
    for (const mp of mOnline) {
      const t = crossPortType(mp);
      if (!isVhostProxyType(t)) {
        const rp = extractRemotePort(mp);
        const pk = `${t}:${rp}`;
        if (rp > 0 && !mPortKeys.includes(pk)) mPortKeys.push(pk);
      }
      for (const d of proxyDomains(mp)) {
        if (!mDomains.includes(d)) mDomains.push(d);
      }
    }

    const sharedPorts = relPortKeys.filter((k) => mPortKeys.includes(k)).length;
    const sharedDomains = relDomains.filter((d) => mDomains.includes(d)).length;
    const qualifies =
      sharedPorts >= 2 ||
      (sharedPorts === 1 && relPortKeys.length === 1 && mPortKeys.length === 1) ||
      sharedDomains >= 2 ||
      (sharedDomains >= 1 && sharedPorts >= 1);
    if (qualifies) scored.push({ m, score: sharedPorts + sharedDomains });
  }

  if (scored.length === 0) return null;
  const maxScore = Math.max(...scored.map((s) => s.score));
  return narrowUnique(scored.filter((s) => s.score === maxScore).map((s) => s.m));
}

/**
 * 判断某个 frps 上报的客户端是否已被纳管：
 * 1) clientId 精确匹配；2) 已纳管节点 endpoint 命中该客户端的任一管理隧道候选地址；3) 同集群/上游下名称匹配；
 * 4) 隧道交叉匹配（frpc 未配置固定 clientID 时 frps 上报的是每次启动变化的 runID），见 matchManagedFrpcByTunnels。
 */
export function findManagedFrpcForClient<T extends ManagedNodeLike>(
  frpcNodes: T[],
  client: ClientMatchInfo,
  opts: CrossMatchOptions & { clusterId: string; candidateEndpoints?: string[] },
): T | null {
  const list = (frpcNodes || []).filter((n) => !n.kind || n.kind === 'frpc');
  const cid = client.clientID || '';
  const key = client.key || '';

  const byClientId = list.filter((m) => m.clientId && (m.clientId === cid || m.clientId === key));
  if (byClientId.length > 0) {
    return (
      byClientId.find((m) => m.upstreamNodeId && m.upstreamNodeId === opts.frpsId) ||
      byClientId.find((m) => m.clusterId === opts.clusterId) ||
      byClientId[0]
    );
  }

  const candSet = new Set((opts.candidateEndpoints || []).filter(Boolean).map(normEndpoint));
  if (candSet.size > 0) {
    const byEndpoint = list.filter((m) => candSet.has(normEndpoint(m.endpoint)));
    if (byEndpoint.length > 0) {
      return (
        byEndpoint.find((m) => m.upstreamNodeId === opts.frpsId) ||
        byEndpoint.find((m) => m.clusterId === opts.clusterId) ||
        byEndpoint[0]
      );
    }
  }

  const inScope = list.filter(
    (m) =>
      (m.upstreamNodeId === opts.frpsId || m.clusterId === opts.clusterId) &&
      (!m.upstreamNodeId || m.upstreamNodeId === opts.frpsId),
  );
  const byName = inScope.filter(
    (m) => (cid && m.name === cid) || (client.hostname && m.name === client.hostname),
  );
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    // 多个同名已纳管节点：仅在能由显式 upstreamNodeId 唯一消歧时匹配，否则视为歧义不猜测
    const bound = byName.filter((m) => m.upstreamNodeId && m.upstreamNodeId === opts.frpsId);
    if (bound.length === 1) return bound[0];
  }

  return matchManagedFrpcByTunnels(frpcNodes, client, opts);
}

/**
 * 批量解析交叉匹配并保证一对一独占：
 * - 已被规则 1–3 匹配的已纳管节点先保留，不再参与其它客户端的交叉匹配；
 * - 同一已纳管 frpc 最多匹配一个 frps 客户端（绝不被两台 frps / 两个不同 frpc 同时认领）；
 * - 若多个客户端同时交叉匹配到同一个已纳管节点，说明存在歧义，则这些客户端全部不做交叉匹配。
 */
export function resolveExclusiveCrossMatches<T extends ManagedNodeLike>(
  frpcNodes: T[],
  requests: Array<{
    key: string;
    client: ClientMatchInfo;
    opts: CrossMatchOptions & { clusterId?: string; candidateEndpoints?: string[] };
  }>,
): Record<string, T | null> {
  const results: Record<string, T | null> = {};
  const reservedIds: string[] = [];
  const pending: typeof requests = [];
  const earlyClaims: Array<{ req: (typeof requests)[number]; m: T }> = [];

  for (const req of requests) {
    const m = findManagedFrpcForClient(frpcNodes, req.client, {
      ...req.opts,
      clusterId: req.opts.clusterId || '',
      candidateEndpoints: req.opts.candidateEndpoints || [],
      matchedProxies: [],
    });
    const explicitUpstream = m && typeof m.upstreamNodeId === 'string' ? m.upstreamNodeId : '';
    if (m && !(explicitUpstream && req.opts.frpsId && explicitUpstream !== req.opts.frpsId)) {
      earlyClaims.push({ req, m });
    } else {
      pending.push(req);
    }
  }

  // 规则 1–3 的早期命中同样必须满足一对一独占：同一已纳管节点被多个请求认领时视为歧义，
  // 仅在能由显式上游唯一归属时保留一个，其余放回隧道交叉匹配继续裁决。
  const claimsByNode = new Map<string, Array<{ req: (typeof requests)[number]; m: T }>>();
  for (const claim of earlyClaims) {
    const id = claim.m.id || '';
    const group = claimsByNode.get(id);
    if (group) group.push(claim);
    else claimsByNode.set(id, [claim]);
  }
  const acceptedClaims = new Set<{ req: (typeof requests)[number]; m: T }>();
  for (const group of claimsByNode.values()) {
    if (group.length === 1) {
      acceptedClaims.add(group[0]);
      continue;
    }
    const boundWinners = group.filter(
      ({ req, m }) => m.upstreamNodeId && req.opts.frpsId && m.upstreamNodeId === req.opts.frpsId,
    );
    if (boundWinners.length === 1) acceptedClaims.add(boundWinners[0]);
  }
  for (const claim of earlyClaims) {
    if (acceptedClaims.has(claim)) {
      results[claim.req.key] = claim.m;
      if (claim.m.id && !reservedIds.includes(claim.m.id)) reservedIds.push(claim.m.id);
    } else {
      pending.push(claim.req);
    }
  }

  const proposals: Array<{ key: string; m: T | null }> = [];
  const counts: Record<string, number> = {};
  for (const req of pending) {
    const m = matchManagedFrpcByTunnels(frpcNodes, req.client, {
      ...req.opts,
      excludeManagedIds: reservedIds,
    });
    proposals.push({ key: req.key, m });
    if (m && m.id) counts[m.id] = (counts[m.id] || 0) + 1;
  }

  for (const p of proposals) {
    results[p.key] = p.m && counts[p.m.id] === 1 ? p.m : null;
  }
  return results;
}
