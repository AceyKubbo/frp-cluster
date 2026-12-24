import type {
  ClientInfoDto,
  NodeCapabilities,
  ProxyDto,
  VisitorDto,
} from '../../shared/types.js';
import type { NodeConnInput } from '../db.js';
import { parseToml } from '../toml.js';
import { frpRequest, pick, toNumber } from './httpClient.js';
import {
  PROXY_TYPES,
  buildProxyDefinition,
  buildVisitorDefinition,
  extractProxyFlat,
  isProxyType,
  normalizeVisitorDto,
  proxyDtoFromDefinition,
  toStrList,
  validateProxyDefinition,
  validateVisitorDefinition,
} from './definitions.js';

export interface FrpRuntimeData {
  ok: boolean;
  latencyMs: number;
  version: string;
  status: 'online' | 'degraded' | 'offline';
  serverInfo: Record<string, unknown> | null;
  proxies: ProxyDto[];
  visitors: VisitorDto[];
  clients: ClientInfoDto[];
  storeProxies: Record<string, unknown>[];
  capabilities: NodeCapabilities;
}

const ALL_PROXY_TYPES = [...PROXY_TYPES];
const ONLINE_PROXY_STATUSES = new Set(['online', 'running', 'success']);

export function isProxyOnlineStatus(status: string): boolean {
  return ONLINE_PROXY_STATUSES.has(String(status || '').toLowerCase());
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
    'secretKey', 'secret_key', 'sk', 'allowUsers', 'allow_users',
  ]) {
    if (merged[k] === undefined && item[k] !== undefined) merged[k] = item[k];
  }
  return merged;
}

export function normalizeFrpsProxy(item: any, defaultType = ''): ProxyDto {
  const obj = item && typeof item === 'object' ? item : {};
  const spec = obj.spec && typeof obj.spec === 'object' && !Array.isArray(obj.spec) ? obj.spec : null;
  const rawStatus = obj.status;
  const statusObj = rawStatus && typeof rawStatus === 'object' && !Array.isArray(rawStatus) ? rawStatus : null;

  const type = String(pick(obj, 'type') || spec?.type || defaultType || '');
  const rawConf =
    obj.conf && typeof obj.conf === 'object'
      ? obj.conf
      : obj.config && typeof obj.config === 'object'
        ? obj.config
        : spec
          ? spec
          : {};
  const conf = subConfFor(rawConf, type, obj);
  const name = String(pick(obj, 'name') || conf.name || '');
  const status = statusObj
    ? String(pick(statusObj, 'phase', 'state') || '')
    : String(pick(obj, 'status') || '');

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

  const metricsSrc = statusObj || obj;
  const p: ProxyDto = {
    name,
    type,
    status: status || (Object.keys(rawConf).length ? 'online' : 'unknown'),
    localAddr,
    remoteAddr,
    curConns: toNumber(pick(metricsSrc, 'curConns', 'cur_conns'), 0),
    todayTrafficIn: toNumber(pick(metricsSrc, 'todayTrafficIn', 'today_traffic_in'), 0),
    todayTrafficOut: toNumber(pick(metricsSrc, 'todayTrafficOut', 'today_traffic_out'), 0),
    raw: obj,
  };
  if (localIP !== undefined) p.localIP = String(localIP);
  if (localPort !== undefined) p.localPort = localPort;
  if (remotePort !== undefined) p.remotePort = remotePort;
  const domains = toStrList(pick(conf, 'customDomains', 'custom_domains'));
  if (domains) p.customDomains = domains;
  const sub = pick(conf, 'subdomain');
  if (sub) p.subdomain = String(sub);
  const mux = pick(conf, 'multiplexer');
  if (mux) p.multiplexer = String(mux);
  const sk = pick(conf, 'secretKey', 'secret_key', 'sk');
  if (sk !== undefined && sk !== null && sk !== '') p.secretKey = String(sk);
  const allowUsers = toStrList(pick(conf, 'allowUsers', 'allow_users'));
  if (allowUsers) p.allowUsers = allowUsers;
  if (typeof conf.enabled === 'boolean') p.enabled = conf.enabled;

  const plugin = pick(conf, 'plugin') || pick(obj, 'plugin');
  if (plugin) p.plugin = typeof plugin === 'object' && plugin.type ? String(plugin.type) : String(plugin);
  const clientId = pick(obj, 'clientId', 'clientID', 'client_id');
  if (clientId !== undefined && clientId !== null && clientId !== '') p.clientId = String(clientId);
  const user = pick(obj, 'user');
  if (user) p.user = String(user);
  const lastStart = pick(obj, 'lastStartTime', 'last_start_time');
  if (lastStart !== undefined && lastStart !== '') p.lastStartTime = String(lastStart);
  else if (statusObj && toNumber(statusObj.lastStartAt, 0) > 0) p.lastStartTime = new Date(toNumber(statusObj.lastStartAt) * 1000).toISOString();
  const lastClose = pick(obj, 'lastCloseTime', 'last_close_time');
  if (lastClose !== undefined && lastClose !== '') p.lastCloseTime = String(lastClose);
  else if (statusObj && toNumber(statusObj.lastCloseAt, 0) > 0) p.lastCloseTime = new Date(toNumber(statusObj.lastCloseAt) * 1000).toISOString();
  const err = pick(obj, 'err', 'error');
  if (err) p.err = String(err);
  p.source = String(pick(obj, 'source') || 'server');
  if (isProxyType(type)) p.config = buildProxyDefinition({ name, type, ...conf });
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
    source: String(pick(obj, 'source') || 'file') || 'file',
    raw: obj,
  };
  if (lp.host) p.localIP = lp.host;
  if (lp.port) p.localPort = lp.port;
  if (rp.port && (type === 'tcp' || type === 'udp')) p.remotePort = rp.port;
  const plugin = pick(obj, 'plugin');
  if (plugin) p.plugin = typeof plugin === 'object' && plugin.type ? String(plugin.type) : String(plugin);
  if (err) p.err = String(err);

  // 若上游直接返回了扁平/嵌套配置字段（部分版本或代理扩展），一并提取
  const extraFlat = extractProxyFlat(obj, type);
  if (extraFlat.customDomains) p.customDomains = extraFlat.customDomains;
  else if (remoteAddr && !rp.port && remoteAddr.includes('.') && (type === 'http' || type === 'https')) {
    p.customDomains = [remoteAddr.split(':')[0]];
  }
  if (extraFlat.subdomain) p.subdomain = extraFlat.subdomain;
  if (extraFlat.secretKey !== undefined) p.secretKey = extraFlat.secretKey;
  if (extraFlat.allowUsers) p.allowUsers = extraFlat.allowUsers;
  if (extraFlat.multiplexer) p.multiplexer = extraFlat.multiplexer;
  return p;
}

function applyProxyDefinitionToRuntime(p: ProxyDto, def: Record<string, any>, source: string): void {
  const built = buildProxyDefinition(def);
  const sub = built[p.type] && typeof built[p.type] === 'object' ? built[p.type] : built[String(built.type || p.type) || 'tcp'] || {};
  p.source = source;
  p.raw = structuredClone(def);
  p.config = built;
  if (sub.localIP !== undefined) {
    p.localIP = String(sub.localIP);
    p.localAddr = `${p.localIP}:${sub.localPort ?? p.localPort ?? ''}`;
  }
  if (sub.localPort !== undefined && toNumber(sub.localPort) > 0) {
    p.localPort = toNumber(sub.localPort);
    p.localAddr = `${p.localIP || '127.0.0.1'}:${p.localPort}`;
  }
  if (sub.remotePort !== undefined && toNumber(sub.remotePort) > 0) {
    p.remotePort = toNumber(sub.remotePort);
    p.remoteAddr = `:${p.remotePort}`;
  }
  const domains = toStrList(sub.customDomains);
  if (domains) {
    p.customDomains = domains;
    p.remoteAddr = domains.join(',');
  }
  if (sub.subdomain) p.subdomain = String(sub.subdomain);
  if (sub.multiplexer) p.multiplexer = String(sub.multiplexer);
  if (sub.secretKey !== undefined) p.secretKey = String(sub.secretKey);
  if (sub.allowUsers) p.allowUsers = sub.allowUsers.map(String);
  if (sub.enabled !== undefined) p.enabled = Boolean(sub.enabled);
  if (sub.enabled === false) p.status = 'disabled';
  if (isPlainObjLocal(sub.plugin) && sub.plugin.type) p.plugin = String(sub.plugin.type);
}

function isPlainObjLocal(v: unknown): v is Record<string, any> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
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
    storeVisitor: false,
    ssh,
    configRead: ssh,
    configWrite: ssh,
    restart: ssh,
    clearOffline: true,
  };
}

export function buildFrpcCapabilities(conn: NodeConnInput, store: boolean, storeVisitor = false): NodeCapabilities {
  const ssh = Boolean(conn.sshEnabled);
  return {
    api: true,
    store,
    storeVisitor: Boolean(store && storeVisitor),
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
    // frps v2 接口 pageSize 上限为 200；分页拉取直到取完（上限 10 页防止异常死循环）
    const pageSize = 200;
    const collected: ProxyDto[] = [];
    let page = 1;
    while (page <= 10) {
      const v2 = await frpRequest(conn, `/api/v2/proxies?page=${page}&pageSize=${pageSize}`);
      const arr = extractArray(v2, ['items', 'proxies', 'list']);
      if (arr === null) throw new Error('v2 proxies 响应无 items 数组');
      collected.push(...arr.map((item) => normalizeFrpsProxy(item)));
      const total = toNumber(v2 && typeof v2 === 'object' ? v2.total : undefined, -1);
      if (arr.length < pageSize || (total >= 0 && collected.length >= total)) break;
      page += 1;
    }
    proxies = collected;
    v2Done = true;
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
    visitors: [],
    clients,
    storeProxies: [],
    capabilities: buildFrpsCapabilities(conn),
    ...({ summary } as any),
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

  // 读取 frpc.toml（尽力而为）：补齐文件代理的 secretKey/allowUsers/customDomains 等状态接口不返回的字段，并提取文件 visitors
  let cfgObj: Record<string, any> = {};
  try {
    const tomlText = await readConfigHttp(conn);
    cfgObj = parseToml(tomlText);
  } catch {
    cfgObj = {};
  }
  const cfgProxies: Record<string, any>[] = Array.isArray(cfgObj.proxies)
    ? cfgObj.proxies.filter((x: unknown) => isPlainObjLocal(x) && (x as any).name)
    : [];
  const cfgVisitors: Record<string, any>[] = Array.isArray(cfgObj.visitors)
    ? cfgObj.visitors.filter((x: unknown) => isPlainObjLocal(x) && (x as any).name)
    : [];

  const storeMap = new Map<string, Record<string, any>>();
  if (store) {
    for (const sp of storeProxies) {
      if (sp.name) storeMap.set(String(sp.name), sp);
    }
  }
  const cfgMap = new Map<string, Record<string, any>>();
  for (const cp of cfgProxies) cfgMap.set(String(cp.name), cp);

  for (const p of proxies) {
    const sp = storeMap.get(p.name);
    if (sp) {
      applyProxyDefinitionToRuntime(p, sp, 'store');
      continue;
    }
    const cp = cfgMap.get(p.name);
    if (cp) {
      const type = p.type || String(cp.type || '');
      const flat = extractProxyFlat(cp, type);
      if (flat.localIP && !p.localIP) p.localIP = String(flat.localIP);
      if (flat.localPort && !p.localPort) p.localPort = Number(flat.localPort);
      if (flat.remotePort && !p.remotePort) {
        p.remotePort = Number(flat.remotePort);
        if (!p.remoteAddr) p.remoteAddr = `:${p.remotePort}`;
      }
      if (flat.customDomains?.length) p.customDomains = flat.customDomains;
      if (flat.subdomain) p.subdomain = flat.subdomain;
      if (flat.multiplexer) p.multiplexer = flat.multiplexer;
      if (flat.secretKey !== undefined) p.secretKey = String(flat.secretKey);
      if (flat.allowUsers) p.allowUsers = flat.allowUsers;
      if (flat.enabled !== undefined) p.enabled = flat.enabled;
      p.config = buildProxyDefinition({ ...cp, name: p.name, type });
    } else if (isProxyType(p.type)) {
      p.config = buildProxyDefinition({ name: p.name, type: p.type, ...(p.localIP ? { localIP: p.localIP } : {}), ...(p.localPort ? { localPort: p.localPort } : {}), ...(p.remotePort ? { remotePort: p.remotePort } : {}), ...(p.customDomains ? { customDomains: p.customDomains } : {}), ...(p.secretKey !== undefined ? { secretKey: p.secretKey } : {}), ...(p.allowUsers ? { allowUsers: p.allowUsers } : {}) });
    }
  }

  // Store 中存在但因禁用/未启动而未出现在 /api/status 中的代理，补充进列表（Store 覆盖同名文件代理）
  const presentNames = new Set(proxies.map((p) => p.name));
  for (const [name, sp] of storeMap) {
    if (presentNames.has(name)) continue;
    const type = String(sp.type || 'tcp');
    const enabled = sp[type]?.enabled !== false;
    const dto = proxyDtoFromDefinition(sp, {
      source: 'store',
      status: enabled ? 'wait start' : 'disabled',
    });
    proxies.push(dto);
    presentNames.add(name);
  }

  // TOML 中存在但未运行的文件代理（例如启动后新增尚未 reload、或被同名 Store 覆盖之外的禁用项）
  for (const cp of cfgProxies) {
    const name = String(cp.name);
    if (presentNames.has(name) || storeMap.has(name)) continue;
    const type = String(cp.type || 'tcp');
    const enabled = cp.enabled !== false;
    const dto = proxyDtoFromDefinition(
      { name, type, ...cp },
      { source: 'file', status: enabled ? 'offline' : 'disabled' },
    );
    dto.raw = structuredClone(cp);
    proxies.push(dto);
    presentNames.add(name);
  }

  // Store Visitors（仅当 Store 开启时探测；旧版无该路由则 404 -> storeVisitor=false）
  let visitorStoreSupported = false;
  let rawStoreVisitors: Record<string, any>[] = [];
  if (store) {
    try {
      const vRes = await frpRequest(conn, '/api/store/visitors');
      const arr = extractArray(vRes, ['visitors', 'items', 'list']);
      visitorStoreSupported = true;
      rawStoreVisitors = (arr || []).filter((x) => isPlainObjLocal(x));
    } catch {
      visitorStoreSupported = false;
      rawStoreVisitors = [];
    }
  }

  // Visitors 合并：与 frp Aggregator 一致，Store 同名覆盖文件配置
  const visitorMap = new Map<string, VisitorDto>();
  for (const v of cfgVisitors) {
    const dto = normalizeVisitorDto(v, 'file');
    visitorMap.set(dto.name, dto);
  }
  for (const sv of rawStoreVisitors) {
    const dto = normalizeVisitorDto(sv, 'store');
    visitorMap.set(dto.name, dto);
  }
  const visitors = Array.from(visitorMap.values()).sort((a, b) => a.name.localeCompare(b.name));

  const proxyOnline = proxies.filter((p) => isProxyOnlineStatus(p.status)).length;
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
    visitors,
    clients: [],
    storeProxies,
    capabilities: buildFrpcCapabilities(conn, store, visitorStoreSupported),
    ...({ summary } as any),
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
    let storeVisitor = false;
    try {
      await frpRequest(conn, '/api/store/proxies');
      store = true;
    } catch {
      store = false;
    }
    if (store) {
      try {
        await frpRequest(conn, '/api/store/visitors');
        storeVisitor = true;
      } catch {
        storeVisitor = false;
      }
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
      capabilities: buildFrpcCapabilities(conn, store, storeVisitor),
      message: store
        ? storeVisitor
          ? '连接成功（Store 与 Store Visitor 已开启）'
          : '连接成功（Store 已开启，Visitor Store 接口不可用，可改用 TOML 配置 Visitor）'
        : '连接成功',
      serverInfoPreview: { proxyCount: count, proxyTypes: types, storeEnabled: store, storeVisitorEnabled: storeVisitor },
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
  if (!isPlainObjLocal(proxy)) {
    const e = new Error('代理配置必须是 JSON 对象') as Error & { status?: number };
    e.status = 400;
    throw e;
  }
  const p = proxy as Record<string, any>;
  if (opts.requireType === false && (!p.type || typeof p.type !== 'string')) {
    // 部分更新仅给局部字段时交给上层合并 base 后再严格校验
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    if (!name) {
      const e = new Error('proxy.name 不能为空') as Error & { status?: number };
      e.status = 400;
      throw e;
    }
    return { ...p, name };
  }
  return validateProxyDefinition(p, opts);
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
  const clean = validateProxyDefinition(proxy, { requireType: true });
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
  let base: Record<string, any> | undefined;
  if (!proxy || (proxy as any).type === undefined || (proxy as any).localPort === undefined) {
    try {
      const { proxies } = await getStoreProxiesHttp(conn);
      base = proxies.find((x) => String(x.name) === name) as Record<string, any> | undefined;
    } catch {
      base = undefined;
    }
  }
  const merged = buildProxyDefinition(
    { ...(proxy || {}), name },
    { base, fallbackType: (proxy as any)?.type || base?.type },
  );
  merged.name = name;
  const clean = validateProxyDefinition(merged, { requireType: true });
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

// ---------- Store Visitors (/api/store/visitors) ----------

export async function getStoreVisitorsHttp(
  conn: NodeConnInput,
): Promise<{ enabled: boolean; visitors: Record<string, unknown>[] }> {
  try {
    const res = await frpRequest(conn, '/api/store/visitors');
    const list = extractArray(res, ['visitors', 'items', 'list']) || [];
    return {
      enabled: true,
      visitors: list.filter((x) => x && typeof x === 'object') as Record<string, unknown>[],
    };
  } catch (err: any) {
    if (err && err.status === 404) return { enabled: false, visitors: [] };
    throw err;
  }
}

export async function createStoreVisitorHttp(
  conn: NodeConnInput,
  visitor: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const clean = validateVisitorDefinition(visitor);
  await frpRequest(conn, '/api/store/visitors', { method: 'POST', body: clean });
  return clean;
}

export async function updateStoreVisitorHttp(
  conn: NodeConnInput,
  name: string,
  visitor: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!name) {
    const e = new Error('Visitor 名称不能为空') as Error & { status?: number };
    e.status = 400;
    throw e;
  }
  let base: Record<string, any> | undefined;
  try {
    const { visitors } = await getStoreVisitorsHttp(conn);
    base = visitors.find((x) => String(x.name) === name) as Record<string, any> | undefined;
  } catch {
    base = undefined;
  }
  const merged = buildVisitorDefinition(
    { ...(visitor || {}), name },
    { base, fallbackType: (visitor as any)?.type || base?.type || 'stcp' },
  );
  merged.name = name;
  const clean = validateVisitorDefinition(merged, { isUpdate: true, urlName: name });
  await frpRequest(conn, `/api/store/visitors/${encodeURIComponent(name)}`, {
    method: 'PUT',
    body: clean,
  });
  return clean;
}

export async function deleteStoreVisitorHttp(conn: NodeConnInput, name: string): Promise<void> {
  if (!name) {
    const e = new Error('Visitor 名称不能为空') as Error & { status?: number };
    e.status = 400;
    throw e;
  }
  await frpRequest(conn, `/api/store/visitors/${encodeURIComponent(name)}`, { method: 'DELETE' });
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
