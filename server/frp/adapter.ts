import type {
  ClientInfoDto,
  NodeCapabilities,
  ProxyDto,
} from '../../shared/types.js';
import type { NodeConnInput } from '../db.js';
import { frpRequest, pick, toNumber } from './httpClient.js';

export interface FrpRuntimeData {
  ok: boolean;
  latencyMs: number;
  version: string;
  status: 'online' | 'degraded' | 'offline';
  serverInfo: Record<string, unknown> | null;
  proxies: ProxyDto[];
  clients: ClientInfoDto[];
  storeProxies: Record<string, unknown>[];
  capabilities: NodeCapabilities;
}

const ALL_PROXY_TYPES = ['tcp', 'udp', 'http', 'https', 'stcp', 'sudp', 'xtcp', 'tcpmux'];
const ONLINE_PROXY_STATUSES = new Set(['online', 'running', 'success']);

export function isProxyOnlineStatus(status: string): boolean {
  return ONLINE_PROXY_STATUSES.has(String(status || '').toLowerCase());
}

function toStrArray(v: unknown): string[] | undefined {
  if (Array.isArray(v)) {
    const arr = v.map((x) => String(x).trim()).filter(Boolean);
    return arr.length ? arr : undefined;
  }
  if (typeof v === 'string' && v.trim()) {
    const arr = v.split(',').map((s) => s.trim()).filter(Boolean);
    return arr.length ? arr : undefined;
  }
  return undefined;
}

function parseAddrParts(addr: string): { host?: string; port?: number } {
  if (!addr) return {};
  const idx = addr.lastIndexOf(':');
  if (idx === -1) return {};
  const host = addr.slice(0, idx).replace(/^\[|\]$/g, '');
  const port = Number(addr.slice(idx + 1));
  return {
    host: host || undefined,
    port: Number.isInteger(port) && port > 0 ? port : undefined,
  };
}

function subConfFor(conf: Record<string, any>, type: string, item: Record<string, any>): Record<string, any> {
  const sub = conf[type];
  const merged: Record<string, any> = { ...conf };
  if (sub && typeof sub === 'object' && !Array.isArray(sub)) Object.assign(merged, sub);
  // 顶层 item 的字段作为补充（不覆盖 conf 已有的值）
  for (const k of [
    'localIP', 'local_ip', 'localPort', 'local_port', 'remotePort', 'remote_port',
    'customDomains', 'custom_domains', 'subdomain', 'plugin', 'multiplexer',
  ]) {
    if (merged[k] === undefined && item[k] !== undefined) merged[k] = item[k];
  }
  return merged;
}

export function normalizeFrpsProxy(item: any, defaultType = ''): ProxyDto {
  const obj = item && typeof item === 'object' ? item : {};
  const rawConf = obj.conf && typeof obj.conf === 'object' ? obj.conf : obj.config && typeof obj.config === 'object' ? obj.config : {};
  const type = String(pick(obj, 'type') || defaultType || '');
  const conf = subConfFor(rawConf, type, obj);
  const name = String(pick(obj, 'name') || conf.name || '');
  const status = String(pick(obj, 'status') || '');

  const localIP = pick(conf, 'localIP', 'local_ip') ?? undefined;
  const localPortRaw = pick(conf, 'localPort', 'local_port');
  const localPort = localPortRaw !== undefined ? toNumber(localPortRaw, 0) || undefined : undefined;
  const remotePortRaw = pick(conf, 'remotePort', 'remote_port');
  const remotePort = remotePortRaw !== undefined ? toNumber(remotePortRaw, 0) || undefined : undefined;
  const localAddr =
    String(pick(obj, 'localAddr', 'local_addr') || '') ||
    (localIP || localPort ? `${localIP || ''}:${localPort || ''}` : '');
  const remoteAddr =
    String(pick(obj, 'remoteAddr', 'remote_addr') || '') || (remotePort ? `:${remotePort}` : '');

  const p: ProxyDto = {
    name,
    type,
    status: status || (rawConf && Object.keys(rawConf).length ? 'online' : 'unknown'),
    localAddr,
    remoteAddr,
    curConns: toNumber(pick(obj, 'curConns', 'cur_conns'), 0),
    todayTrafficIn: toNumber(pick(obj, 'todayTrafficIn', 'today_traffic_in'), 0),
    todayTrafficOut: toNumber(pick(obj, 'todayTrafficOut', 'today_traffic_out'), 0),
    raw: obj,
  };
  if (localIP !== undefined) p.localIP = String(localIP);
  if (localPort !== undefined) p.localPort = localPort;
  if (remotePort !== undefined) p.remotePort = remotePort;
  const domains = toStrArray(pick(conf, 'customDomains', 'custom_domains'));
  if (domains) p.customDomains = domains;
  const sub = pick(conf, 'subdomain');
  if (sub) p.subdomain = String(sub);
  const plugin = pick(conf, 'plugin') || pick(obj, 'plugin');
  if (plugin) p.plugin = String(plugin);
  const clientId = pick(obj, 'clientId', 'clientID', 'client_id');
  if (clientId !== undefined && clientId !== null && clientId !== '') p.clientId = String(clientId);
  const user = pick(obj, 'user');
  if (user) p.user = String(user);
  const lastStart = pick(obj, 'lastStartTime', 'last_start_time');
  if (lastStart !== undefined) p.lastStartTime = String(lastStart);
  const lastClose = pick(obj, 'lastCloseTime', 'last_close_time');
  if (lastClose !== undefined) p.lastCloseTime = String(lastClose);
  const err = pick(obj, 'err', 'error');
  if (err) p.err = String(err);
  p.source = String(pick(obj, 'source') || 'server');
  return p;
}

export function normalizeFrpcProxy(item: any, defaultType = ''): ProxyDto {
  const obj = item && typeof item === 'object' ? item : {};
  const type = String(pick(obj, 'type') || defaultType || '');
  const localAddr = String(pick(obj, 'localAddr', 'local_addr') || '');
  const remoteAddr = String(pick(obj, 'remoteAddr', 'remote_addr') || '');
  const lp = parseAddrParts(localAddr);
  const rp = parseAddrParts(remoteAddr);
  const status = String(pick(obj, 'status') || '');
  const err = pick(obj, 'err', 'error');

  const p: ProxyDto = {
    name: String(pick(obj, 'name') || ''),
    type,
    status,
    localAddr,
    remoteAddr,
    curConns: toNumber(pick(obj, 'curConns', 'cur_conns'), 0),
    todayTrafficIn: toNumber(pick(obj, 'todayTrafficIn', 'today_traffic_in'), 0),
    todayTrafficOut: toNumber(pick(obj, 'todayTrafficOut', 'today_traffic_out'), 0),
    source: String(pick(obj, 'source') || 'file'),
    raw: obj,
  };
  if (lp.host) p.localIP = lp.host;
  if (lp.port) p.localPort = lp.port;
  if (rp.port) p.remotePort = rp.port;
  const plugin = pick(obj, 'plugin');
  if (plugin) p.plugin = String(plugin);
  if (err) p.err = String(err);
  return p;
}

export function normalizeClient(item: any): ClientInfoDto {
  const obj = item && typeof item === 'object' ? item : {};
  const clientID = String(pick(obj, 'clientID', 'clientId', 'client_id') || '');
  const user = String(pick(obj, 'user') || '');
  const hostname = String(pick(obj, 'hostname') || '');
  const runID = String(pick(obj, 'runID', 'runId', 'run_id') || '');
  const clientIP = String(pick(obj, 'clientIP', 'clientIp', 'ip') || '');
  const onlineRaw = pick(obj, 'online');
  const online = typeof onlineRaw === 'boolean' ? onlineRaw : String(obj.status || 'online') !== 'offline';
  const key = String(pick(obj, 'key') || clientID || hostname || user || runID || 'client');

  const c: ClientInfoDto = {
    key,
    clientID,
    user,
    runID,
    hostname,
    clientIP,
    version: String(pick(obj, 'version') || ''),
    wireProtocol: String(pick(obj, 'wireProtocol', 'wire_protocol') || 'tcp'),
    online,
  };
  for (const [field, keys] of [
    ['firstConnectedAt', ['firstConnectedAt', 'first_connected_at']],
    ['lastConnectedAt', ['lastConnectedAt', 'last_connected_at']],
    ['disconnectedAt', ['disconnectedAt', 'disconnected_at']],
  ] as const) {
    const v = pick(obj, ...keys);
    if (v !== undefined && v !== null && v !== '') {
      const n = Number(v);
      if (Number.isFinite(n)) c[field] = n;
    }
  }
  return c;
}

function extractArray(res: any, keys: string[]): any[] | null {
  if (Array.isArray(res)) return res;
  if (res && typeof res === 'object') {
    for (const k of keys) {
      if (Array.isArray(res[k])) return res[k];
    }
  }
  return null;
}

export function buildFrpsCapabilities(conn: NodeConnInput): NodeCapabilities {
  const ssh = Boolean(conn.sshEnabled);
  return {
    api: true,
    store: false,
    ssh,
    configRead: ssh,
    configWrite: ssh,
    restart: ssh,
    clearOffline: true,
  };
}

export function buildFrpcCapabilities(conn: NodeConnInput, store: boolean): NodeCapabilities {
  const ssh = Boolean(conn.sshEnabled);
  return {
    api: true,
    store,
    ssh,
    configRead: true,
    configWrite: true,
    restart: ssh,
    clearOffline: false,
  };
}

function normalizeServerInfo(raw: Record<string, any>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw };
  const numFields: Array<[string, string[]]> = [
    ['bindPort', ['bindPort', 'bind_port']],
    ['vhostHTTPPort', ['vhostHTTPPort', 'vhost_http_port']],
    ['vhostHTTPSPort', ['vhostHTTPSPort', 'vhost_https_port']],
    ['curConns', ['curConns', 'cur_conns']],
    ['clientCounts', ['clientCounts', 'client_counts']],
    ['totalTrafficIn', ['totalTrafficIn', 'total_traffic_in']],
    ['totalTrafficOut', ['totalTrafficOut', 'total_traffic_out']],
    ['maxPoolCount', ['maxPoolCount', 'max_pool_count']],
  ];
  for (const [camel, keys] of numFields) {
    out[camel] = toNumber(pick(raw, ...keys), 0);
  }
  out.bindAddr = pick(raw, 'bindAddr', 'bind_addr') || '';
  out.version = String(pick(raw, 'version') || '');
  out.proxyTypeCount = pick(raw, 'proxyTypeCount', 'proxy_type_count') || {};
  return out;
}

export async function collectFrpsHttp(conn: NodeConnInput): Promise<FrpRuntimeData> {
  const t0 = Date.now();
  const rawInfo = await frpRequest(conn, '/api/serverinfo');
  const latencyMs = Math.max(1, Date.now() - t0);
  const rawObj = rawInfo && typeof rawInfo === 'object' && !Array.isArray(rawInfo) ? (rawInfo as Record<string, any>) : {};
  const serverInfo = normalizeServerInfo(rawObj);

  let clients: ClientInfoDto[] = [];
  try {
    const cRes = await frpRequest(conn, '/api/clients');
    const arr = extractArray(cRes, ['clients', 'items', 'list']) || [];
    clients = arr.map(normalizeClient);
  } catch {
    clients = [];
  }

  let proxies: ProxyDto[] = [];
  let v2Done = false;
  try {
    const v2 = await frpRequest(conn, '/api/v2/proxies?page=1&pageSize=500');
    const arr = extractArray(v2, ['items', 'proxies', 'list']);
    if (arr !== null) {
      proxies = arr.map((item) => normalizeFrpsProxy(item));
      v2Done = true;
    }
  } catch {
    v2Done = false;
  }

  if (!v2Done) {
    const typeCount = (pick(serverInfo, 'proxyTypeCount') as Record<string, unknown>) || {};
    const types = Array.from(new Set([...Object.keys(typeCount), ...ALL_PROXY_TYPES]));
    const chunks = await Promise.all(
      types.map(async (type) => {
        try {
          const r = await frpRequest(conn, `/api/proxy/${encodeURIComponent(type)}`);
          let list = extractArray(r, ['proxies', 'items', 'list']);
          if (!list && r && typeof r === 'object' && typeof r.proxies === 'object' && r.proxies) {
            list = Object.values(r.proxies);
          }
          return (list || []).map((item) => normalizeFrpsProxy(item, type));
        } catch {
          return [];
        }
      }),
    );
    const seen = new Set<string>();
    for (const chunk of chunks) {
      for (const p of chunk) {
        if (!p.name) continue;
        if (seen.has(p.name)) continue;
        seen.add(p.name);
        proxies.push(p);
      }
    }
  }

  const typeCount = (pick(serverInfo, 'proxyTypeCount') as Record<string, unknown>) || {};
  const typeCountSum = Object.values(typeCount).reduce<number>((acc, v) => acc + toNumber(v, 0), 0);
  const proxyOnline = proxies.length
    ? proxies.filter((p) => isProxyOnlineStatus(p.status)).length
    : typeCountSum;
  const proxyTotal = proxies.length || typeCountSum;
  const clientCounts = toNumber(serverInfo.clientCounts, clients.length);
  const onlineClientCount = clients.length ? clients.filter((c) => c.online).length : clientCounts;

  const summary = {
    curConns: toNumber(serverInfo.curConns, 0),
    clientCount: clients.length || clientCounts,
    onlineClientCount,
    proxyOnline,
    proxyTotal,
    trafficIn: toNumber(serverInfo.totalTrafficIn, 0),
    trafficOut: toNumber(serverInfo.totalTrafficOut, 0),
    todayTrafficIn: proxies.reduce((a, p) => a + (p.todayTrafficIn || 0), 0),
    todayTrafficOut: proxies.reduce((a, p) => a + (p.todayTrafficOut || 0), 0),
    rateIn: 0,
    rateOut: 0,
  };

  return {
    ok: true,
    latencyMs,
    version: String(serverInfo.version || ''),
    status: 'online',
    serverInfo,
    proxies,
    clients,
    storeProxies: [],
    capabilities: buildFrpsCapabilities(conn),
    ...( { summary } as any),
  } as FrpRuntimeData & { summary: typeof summary };
}

export async function collectFrpcHttp(conn: NodeConnInput): Promise<FrpRuntimeData> {
  const t0 = Date.now();
  const statusRes = await frpRequest(conn, '/api/status');
  const latencyMs = Math.max(1, Date.now() - t0);

  const proxies: ProxyDto[] = [];
  if (Array.isArray(statusRes)) {
    for (const item of statusRes) proxies.push(normalizeFrpcProxy(item));
  } else if (statusRes && typeof statusRes === 'object') {
    for (const [type, arr] of Object.entries(statusRes as Record<string, any>)) {
      if (Array.isArray(arr)) {
        for (const item of arr) proxies.push(normalizeFrpcProxy(item, type));
      }
    }
  }

  let store = false;
  let storeProxies: Record<string, unknown>[] = [];
  try {
    const sRes = await frpRequest(conn, '/api/store/proxies');
    store = true;
    const arr = extractArray(sRes, ['proxies', 'items', 'list']);
    storeProxies = (arr || []).filter((x) => x && typeof x === 'object');
  } catch {
    store = false;
    storeProxies = [];
  }

  if (store && storeProxies.length) {
    const storeMap = new Map<string, Record<string, any>>();
    for (const sp of storeProxies) {
      if (sp.name) storeMap.set(String(sp.name), sp);
    }
    for (const p of proxies) {
      const sp = storeMap.get(p.name);
      if (!sp) continue;
      p.source = 'store';
      p.raw = sp;
      const type = p.type || String(sp.type || '');
      const sub = sp[type] && typeof sp[type] === 'object' ? (sp[type] as Record<string, any>) : sp;
      const lip = pick(sub, 'localIP', 'local_ip');
      const lport = pick(sub, 'localPort', 'local_port');
      const rport = pick(sub, 'remotePort', 'remote_port');
      if (lip !== undefined) p.localIP = String(lip);
      if (lport !== undefined && toNumber(lport) > 0) p.localPort = toNumber(lport);
      if (rport !== undefined && toNumber(rport) > 0) p.remotePort = toNumber(rport);
      const domains = toStrArray(pick(sub, 'customDomains', 'custom_domains'));
      if (domains) p.customDomains = domains;
      const subDomain = pick(sub, 'subdomain');
      if (subDomain) p.subdomain = String(subDomain);
    }
  }

  const proxyOnline = proxies.filter((p) => ['running', 'online'].includes(p.status.toLowerCase())).length;
  const summary = {
    curConns: 0,
    clientCount: 0,
    onlineClientCount: 0,
    proxyOnline,
    proxyTotal: proxies.length,
    trafficIn: 0,
    trafficOut: 0,
    todayTrafficIn: 0,
    todayTrafficOut: 0,
    rateIn: 0,
    rateOut: 0,
  };

  return {
    ok: true,
    latencyMs,
    version: '',
    status: 'online',
    serverInfo: null,
    proxies,
    clients: [],
    storeProxies,
    capabilities: buildFrpcCapabilities(conn, store),
    ...( { summary } as any),
  } as FrpRuntimeData & { summary: typeof summary };
}

export interface NodeTestResult {
  ok: boolean;
  latencyMs: number | null;
  version?: string;
  capabilities: Partial<NodeCapabilities>;
  message: string;
  serverInfoPreview?: Record<string, unknown>;
}

export async function testNodeHttp(conn: NodeConnInput): Promise<NodeTestResult> {
  try {
    if (conn.kind === 'frps') {
      const t0 = Date.now();
      const raw = await frpRequest(conn, '/api/serverinfo');
      const latencyMs = Math.max(1, Date.now() - t0);
      const info = normalizeServerInfo(raw && typeof raw === 'object' ? (raw as Record<string, any>) : {});
      return {
        ok: true,
        latencyMs,
        version: String(info.version || ''),
        capabilities: buildFrpsCapabilities(conn),
        message: '连接成功',
        serverInfoPreview: {
          version: info.version,
          bindPort: info.bindPort,
          vhostHTTPPort: info.vhostHTTPPort,
          curConns: info.curConns,
          clientCounts: info.clientCounts,
          proxyTypeCount: info.proxyTypeCount,
        },
      };
    }
    const t0 = Date.now();
    const st = await frpRequest(conn, '/api/status');
    const latencyMs = Math.max(1, Date.now() - t0);
    let store = false;
    try {
      await frpRequest(conn, '/api/store/proxies');
      store = true;
    } catch {
      store = false;
    }
    const types = st && typeof st === 'object' && !Array.isArray(st) ? Object.keys(st) : [];
    let count = 0;
    if (Array.isArray(st)) count = st.length;
    else if (st && typeof st === 'object') {
      for (const arr of Object.values(st)) if (Array.isArray(arr)) count += arr.length;
    }
    return {
      ok: true,
      latencyMs,
      version: '',
      capabilities: buildFrpcCapabilities(conn, store),
      message: store ? '连接成功（Store 已开启）' : '连接成功',
      serverInfoPreview: { proxyCount: count, proxyTypes: types, storeEnabled: store },
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: null,
      version: '',
      capabilities: {},
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export function assertValidStoreProxy(
  proxy: unknown,
  opts: { requireType?: boolean } = {},
): Record<string, any> {
  if (!proxy || typeof proxy !== 'object' || Array.isArray(proxy)) {
    const e = new Error('代理配置必须是 JSON 对象') as Error & { status?: number };
    e.status = 400;
    throw e;
  }
  const p = proxy as Record<string, any>;
  const name = typeof p.name === 'string' ? p.name.trim() : '';
  if (!name) {
    const e = new Error('proxy.name 不能为空') as Error & { status?: number };
    e.status = 400;
    throw e;
  }
  if (name.length > 128 || /[\r\n\0-\x1f]/.test(name)) {
    const e = new Error('proxy.name 长度或字符合法（1-128 个字符且不能含换行/控制字符）') as Error & { status?: number };
    e.status = 400;
    throw e;
  }
  if (opts.requireType !== false) {
    const type = typeof p.type === 'string' ? p.type.trim() : '';
    if (!type || type.length > 32) {
      const e = new Error('proxy.type 不能为空且长度不超过 32') as Error & { status?: number };
      e.status = 400;
      throw e;
    }
  }
  return { ...p, name };
}

export async function getStoreProxiesHttp(
  conn: NodeConnInput,
): Promise<{ enabled: boolean; proxies: Record<string, unknown>[] }> {
  try {
    const res = await frpRequest(conn, '/api/store/proxies');
    const list = extractArray(res, ['proxies', 'items', 'list']) || [];
    return {
      enabled: true,
      proxies: list.filter((x) => x && typeof x === 'object') as Record<string, unknown>[],
    };
  } catch (err: any) {
    if (err && err.status === 404) return { enabled: false, proxies: [] };
    throw err;
  }
}

export async function createStoreProxyHttp(
  conn: NodeConnInput,
  proxy: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const clean = assertValidStoreProxy(proxy, { requireType: true });
  await frpRequest(conn, '/api/store/proxies', { method: 'POST', body: clean });
  return clean;
}

export async function updateStoreProxyHttp(
  conn: NodeConnInput,
  name: string,
  proxy: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!name) {
    const e = new Error('代理名称不能为空') as Error & { status?: number };
    e.status = 400;
    throw e;
  }
  const body: Record<string, any> = { ...(proxy || {}) };
  if (!body.name) body.name = name;
  const clean = assertValidStoreProxy(body, { requireType: false });
  await frpRequest(conn, `/api/store/proxies/${encodeURIComponent(name)}`, {
    method: 'PUT',
    body: clean,
  });
  return clean;
}

export async function deleteStoreProxyHttp(conn: NodeConnInput, name: string): Promise<void> {
  if (!name) {
    const e = new Error('代理名称不能为空') as Error & { status?: number };
    e.status = 400;
    throw e;
  }
  await frpRequest(conn, `/api/store/proxies/${encodeURIComponent(name)}`, { method: 'DELETE' });
}

export async function readConfigHttp(conn: NodeConnInput): Promise<string> {
  const res = await frpRequest(conn, '/api/config');
  if (typeof res === 'string') return res;
  if (res && typeof res === 'object') {
    const c = pick(res, 'content', 'config', 'data');
    if (typeof c === 'string') return c;
    if (c && typeof c === 'object' && typeof (c as any).content === 'string') return (c as any).content;
    return JSON.stringify(res, null, 2);
  }
  return res === null || res === undefined ? '' : String(res);
}

export async function writeConfigHttp(conn: NodeConnInput, content: string): Promise<void> {
  await frpRequest(conn, '/api/config', {
    method: 'PUT',
    body: content,
    contentType: 'text/plain; charset=utf-8',
  });
}

export async function reloadFrpcHttp(conn: NodeConnInput, strictConfig = true): Promise<unknown> {
  return frpRequest(conn, `/api/reload?strictConfig=${strictConfig ? 'true' : 'false'}`);
}

export async function stopFrpcHttp(conn: NodeConnInput): Promise<unknown> {
  return frpRequest(conn, '/api/stop', { method: 'POST' });
}

export async function clearOfflineHttp(conn: NodeConnInput): Promise<unknown> {
  return frpRequest(conn, '/api/proxies?status=offline', { method: 'DELETE' });
}
