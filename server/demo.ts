import type { DatabaseSync } from 'node:sqlite';
import type {
  ClientInfoDto,
  NodeDto,
  NodeSummary,
  ProxyDto,
  VisitorDto,
} from '../shared/types.js';
import { HttpError } from './errors.js';
import {
  allSql,
  getNodeStateRow,
  jsonParse,
  listNodeDtos,
  runSql,
  upsertNodeState,
  type NodeConnInput,
} from './db.js';
import { parseToml, stringifyToml } from './toml.js';
import {
  assertValidStoreProxy,
  type FrpRuntimeData,
} from './frp/adapter.js';
import {
  buildProxyDefinition,
  buildVisitorDefinition,
  normalizeVisitorDto,
  proxyDtoFromDefinition,
  validateProxyDefinition,
  validateVisitorDefinition,
} from './frp/definitions.js';

export interface DemoRuntime extends FrpRuntimeData {
  summary: NodeSummary;
}

interface DemoNodeState {
  storeEnabled: boolean;
  offline: boolean;
  degraded: boolean;
  storeProxies: Record<string, any>[];
  storeVisitors: Record<string, any>[];
  proxies: ProxyDto[];
  configToml: string;
  baseTrafficIn: number;
  baseTrafficOut: number;
  baseConns: number;
  baseRateIn: number;
  baseRateOut: number;
  bindPort: number;
  vhostHTTPPort: number;
  vhostHTTPSPort: number;
  version: string;
  phase: number;
  clearedOffline: boolean;
}

interface DemoRegistry {
  nodes: Map<string, DemoNodeState>;
}

const registries = new WeakMap<DatabaseSync, DemoRegistry>();
const DEMO_EPOCH_MS = Date.now();
const DEMO_VERSION = '0.61.1';

function getRegistry(db: DatabaseSync): DemoRegistry {
  let r = registries.get(db);
  if (!r) {
    r = { nodes: new Map() };
    registries.set(db, r);
  }
  return r;
}

export function hashString(input: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function asciiSlug(input: string): string {
  return input
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}

export function deriveClientId(name: string): string {
  const slug = asciiSlug(name);
  return slug ? `cli-${slug}` : `cli-${hashString(name).toString(16).slice(0, 8)}`;
}

export function deriveClientUser(name: string): string {
  return `u${(hashString('user:' + name) % 900) + 100}`;
}

interface ServiceTemplate {
  suffix: string;
  type: string;
  localIP: string;
  localPort: number;
}

const SERVICE_TEMPLATES: ServiceTemplate[] = [
  { suffix: 'ssh', type: 'tcp', localIP: '127.0.0.1', localPort: 22 },
  { suffix: 'web', type: 'http', localIP: '127.0.0.1', localPort: 8080 },
  { suffix: 'mysql', type: 'tcp', localIP: '127.0.0.1', localPort: 3306 },
  { suffix: 'https', type: 'https', localIP: '127.0.0.1', localPort: 8443 },
  { suffix: 'api', type: 'http', localIP: '127.0.0.1', localPort: 3000 },
  { suffix: 'rdp', type: 'tcp', localIP: '127.0.0.1', localPort: 3389 },
  { suffix: 'redis', type: 'tcp', localIP: '127.0.0.1', localPort: 6379 },
  { suffix: 'udp-dns', type: 'udp', localIP: '127.0.0.1', localPort: 53 },
  { suffix: 'metrics', type: 'http', localIP: '127.0.0.1', localPort: 9090 },
  { suffix: 'postgres', type: 'tcp', localIP: '127.0.0.1', localPort: 5432 },
  { suffix: 'grafana', type: 'https', localIP: '127.0.0.1', localPort: 3001 },
  { suffix: 'rtsp', type: 'udp', localIP: '127.0.0.1', localPort: 554 },
  { suffix: 'stcp-rdp', type: 'stcp', localIP: '127.0.0.1', localPort: 3389 },
  { suffix: 'xtcp-ssh', type: 'xtcp', localIP: '127.0.0.1', localPort: 22 },
  { suffix: 'sudp-dns', type: 'sudp', localIP: '127.0.0.1', localPort: 53 },
];

export function buildStoreDefFromProxy(p: ProxyDto): Record<string, any> {
  const sub: Record<string, any> = {
    localIP: p.localIP || '127.0.0.1',
    localPort: p.localPort || 8080,
  };
  if (p.type === 'tcp' || p.type === 'udp') {
    sub.remotePort = p.remotePort || 20000;
  } else if (p.type === 'http' || p.type === 'https' || p.type === 'tcpmux') {
    if (p.customDomains?.length) sub.customDomains = [...p.customDomains];
    if (p.subdomain) sub.subdomain = p.subdomain;
    if (p.type === 'tcpmux') sub.multiplexer = p.multiplexer || 'httpconnect';
  } else if (p.type === 'stcp' || p.type === 'sudp' || p.type === 'xtcp') {
    sub.secretKey = p.secretKey || `sk-demo-${hashString(p.name).toString(16)}`;
    if (p.allowUsers?.length) sub.allowUsers = [...p.allowUsers];
  }
  return { name: p.name, type: p.type, [p.type || 'tcp']: sub };
}

export function generateDemoFrpcCatalog(
  seedName: string,
  opts: { degraded?: boolean; storeEnabled?: boolean } = {},
): {
  proxies: ProxyDto[];
  storeProxies: Record<string, any>[];
  fileVisitors: Record<string, any>[];
  storeVisitors: Record<string, any>[];
} {
  const seed = hashString('demo-catalog:' + seedName);
  const rand = mulberry32(seed);
  const pool = [...SERVICE_TEMPLATES];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const count = 4 + Math.floor(rand() * 5); // 4 ~ 8 个代理
  const chosen = pool.slice(0, count);
  // 确保一部分节点拥有 stcp / xtcp 等加密代理示例，便于展示与测试协议兼容
  if (seed % 3 !== 0 && !chosen.some((t) => t.type === 'stcp' || t.type === 'xtcp' || t.type === 'sudp')) {
    const secretTpl = pool.find((t) => t.type === (seed % 2 === 0 ? 'stcp' : 'xtcp'))!;
    chosen[chosen.length - 1] = secretTpl;
  }
  const prefix = asciiSlug(seedName) || `n${seed.toString(16).slice(0, 4)}`;
  const short = (seed % 46656).toString(36);
  const usedPorts = new Set<number>();
  const proxies: ProxyDto[] = [];
  const storeProxies: Record<string, any>[] = [];

  chosen.forEach((tpl, idx) => {
    const name = `${prefix}-${tpl.suffix}`;
    let remotePort = 0;
    if (tpl.type === 'tcp' || tpl.type === 'udp') {
      remotePort = 20000 + ((seed % 7000) + idx * 1313 + 977) % 24000;
      while (usedPorts.has(remotePort)) remotePort++;
      usedPorts.add(remotePort);
    }
    const customDomains =
      tpl.type === 'http' || tpl.type === 'https'
        ? [`${tpl.suffix}-${short}-${idx}.demo.frpcluster.local`]
        : undefined;

    const isErr = Boolean(opts.degraded && idx === 1);
    const useStore = Boolean(opts.storeEnabled) && !isErr && idx % 2 === 0;
    const localAddr = `${tpl.localIP}:${tpl.localPort}`;
    const isSecret = tpl.type === 'stcp' || tpl.type === 'sudp' || tpl.type === 'xtcp';
    const secretKey = isSecret ? `sk-${hashString(name).toString(16).padStart(8, '0')}` : undefined;
    const p: ProxyDto = {
      name,
      type: tpl.type,
      status: isErr ? 'start error' : 'running',
      localAddr,
      remoteAddr: customDomains
        ? customDomains[0]
        : remotePort
          ? `:${remotePort}`
          : '',
      localIP: tpl.localIP,
      localPort: tpl.localPort,
      curConns: isErr ? 0 : Math.floor(rand() * 36) + (tpl.type === 'http' ? 8 : 1),
      todayTrafficIn: isErr ? 0 : Math.round((rand() * 900 + 40) * 1024 * 1024),
      todayTrafficOut: isErr ? 0 : Math.round((rand() * 1400 + 60) * 1024 * 1024),
      source: useStore ? 'store' : 'file',
      raw: {},
    };
    if (remotePort) p.remotePort = remotePort;
    if (customDomains) p.customDomains = customDomains;
    if (secretKey) p.secretKey = secretKey;
    if (isSecret) p.allowUsers = [`u${(seed % 90) + 100}`];
    if (isErr) p.err = `start proxy error: listen tcp :${remotePort || 8080}: bind: address already in use (demo)`;

    if (useStore) {
      const def = buildStoreDefFromProxy(p);
      storeProxies.push(def);
      p.raw = def;
    } else {
      const conf: Record<string, any> = { localIP: tpl.localIP, localPort: tpl.localPort };
      if (remotePort) conf.remotePort = remotePort;
      if (customDomains) conf.customDomains = customDomains;
      if (secretKey) conf.secretKey = secretKey;
      if (isSecret && p.allowUsers) conf.allowUsers = [...p.allowUsers];
      p.raw = { name, type: tpl.type, ...conf };
      p.config = structuredClone(p.raw);
    }
    proxies.push(p);
  });

  // 演示 Visitor（stcp / xtcp / sudp），部分存 Store、部分写文件
  const fileVisitors: Record<string, any>[] = [];
  const storeVisitors: Record<string, any>[] = [];
  const vCount = seed % 3 === 1 ? 1 : seed % 3 === 2 ? 2 : 0;
  const vTypes = ['stcp', 'xtcp', 'sudp'];
  for (let i = 0; i < vCount; i++) {
    const vt = vTypes[(seed + i) % 3];
    const targetSk = `sk-${hashString(`target-${prefix}`).toString(16).padStart(8, '0')}`;
    const body: Record<string, any> = {
      serverName: `${prefix}-remote-${vt}`,
      bindAddr: '127.0.0.1',
      bindPort: 31000 + ((seed + i * 137) % 5000),
      secretKey: targetSk,
    };
    if (vt === 'xtcp') {
      body.protocol = 'quic';
      body.keepTunnelOpen = i === 0;
    }
    const vDef = { name: `${prefix}-visit-${vt}-${i + 1}`, type: vt, [vt]: body };
    const putInStore = Boolean(opts.storeEnabled) && i % 2 === 1;
    if (putInStore) storeVisitors.push(vDef);
    else fileVisitors.push({ name: vDef.name, type: vt, ...body });
  }

  return { proxies, storeProxies, fileVisitors, storeVisitors };
}

export function generateDemoToml(
  kind: 'frps' | 'frpc',
  opts: {
    serverAddr?: string;
    serverPort?: number;
    bindPort?: number;
    vhostHTTPPort?: number;
    vhostHTTPSPort?: number;
    storeEnabled?: boolean;
    proxies?: ProxyDto[];
    visitors?: Record<string, any>[];
  } = {},
): string {
  if (kind === 'frps') {
    const obj = {
      bindAddr: '0.0.0.0',
      bindPort: opts.bindPort || 7000,
      vhostHTTPPort: opts.vhostHTTPPort || 8080,
      vhostHTTPSPort: opts.vhostHTTPSPort || 8443,
      maxPoolCount: 50,
      auth: { method: 'token', token: 'frpmesh-demo-token-2026' },
      webServer: { addr: '0.0.0.0', port: 7500, user: 'admin', password: 'demo-web-7500' },
      log: { to: './frps.log', level: 'info', maxDays: 7 },
    };
    return stringifyToml(obj as any);
  }
  const proxies = (opts.proxies || [])
    .filter((p) => p.source !== 'store')
    .map((p) => {
      const item: Record<string, any> = {
        name: p.name,
        type: p.type,
        localIP: p.localIP || '127.0.0.1',
        localPort: p.localPort || 8080,
      };
      if (p.type === 'tcp' || p.type === 'udp') item.remotePort = p.remotePort || 20000;
      if (p.customDomains?.length) item.customDomains = p.customDomains;
      if (p.subdomain) item.subdomain = p.subdomain;
      if (p.type === 'tcpmux') item.multiplexer = p.multiplexer || 'httpconnect';
      if (p.secretKey !== undefined) item.secretKey = p.secretKey;
      if (p.allowUsers?.length) item.allowUsers = [...p.allowUsers];
      return item;
    });
  const obj: Record<string, any> = {
    serverAddr: opts.serverAddr || 'demo-frps.internal',
    serverPort: opts.serverPort || 7000,
    auth: { method: 'token', token: 'frpmesh-demo-token-2026' },
    webServer: { addr: '0.0.0.0', port: 7400, user: 'admin', password: 'demo-frpc-7400' },
  };
  if (opts.storeEnabled) obj.store = { path: './frpc-store.json' };
  obj.proxies = proxies;
  if (opts.visitors && opts.visitors.length) obj.visitors = opts.visitors.map((v) => structuredClone(v));
  return stringifyToml(obj);
}

export interface DemoInitHints {
  storeEnabled?: boolean;
  offline?: boolean;
  degraded?: boolean;
  bindPort?: number;
  vhostHTTPPort?: number;
  vhostHTTPSPort?: number;
}

const demoHintsByKey = new WeakMap<DatabaseSync, Map<string, DemoInitHints>>();

export function setDemoInitHint(db: DatabaseSync, nodeId: string, hints: DemoInitHints): void {
  let m = demoHintsByKey.get(db);
  if (!m) {
    m = new Map();
    demoHintsByKey.set(db, m);
  }
  m.set(nodeId, { ...(m.get(nodeId) || {}), ...hints });
}

function createInitialDemoState(
  conn: NodeConnInput,
  proxies: ProxyDto[],
  storeProxies: Record<string, any>[],
  hints: DemoInitHints = {},
  storeVisitors: Record<string, any>[] = [],
): DemoNodeState {
  const h = hashString('demo-state:' + (conn.name || conn.id));
  const storeEnabled =
    hints.storeEnabled !== undefined
      ? Boolean(hints.storeEnabled)
      : h % 5 !== 0;
  const offline = Boolean(hints.offline);
  const degraded = Boolean(hints.degraded);
  const bindPort = hints.bindPort || conn.serverPort || 7000;

  return {
    storeEnabled,
    offline,
    degraded,
    storeProxies: storeEnabled ? storeProxies.map((s) => structuredClone(s)) : [],
    storeVisitors: storeEnabled ? storeVisitors.map((s) => structuredClone(s)) : [],
    proxies: proxies.map((p) => {
      const c = structuredClone(p);
      if (!storeEnabled && c.source === 'store') c.source = 'file';
      return c;
    }),
    configToml: '',
    baseTrafficIn: 2_500_000_000 + (h % 18) * 700_000_000,
    baseTrafficOut: 5_800_000_000 + (h % 22) * 1_100_000_000,
    baseConns: 40 + (h % 160),
    baseRateIn: 45_000 + (h % 120) * 950,
    baseRateOut: 110_000 + (h % 140) * 2_100,
    bindPort,
    vhostHTTPPort: hints.vhostHTTPPort || 8080,
    vhostHTTPSPort: hints.vhostHTTPSPort || 8443,
    version: DEMO_VERSION,
    phase: (h % 628) / 100,
    clearedOffline: false,
  };
}

function ensureDemoState(db: DatabaseSync, conn: NodeConnInput): DemoNodeState {
  const reg = getRegistry(db);
  const existing = reg.nodes.get(conn.id);
  if (existing) {
    const hints = demoHintsByKey.get(db)?.get(conn.id);
    if (hints) {
      applyHintsToState(existing, hints);
      demoHintsByKey.get(db)!.delete(conn.id);
    }
    return existing;
  }

  const hints = demoHintsByKey.get(db)?.get(conn.id) || {};
  demoHintsByKey.get(db)?.delete(conn.id);
  const stateRow = getNodeStateRow(db, conn.id);
  const prevProxies = stateRow ? jsonParse<ProxyDto[]>(stateRow.proxies_json, []) : [];
  const prevStore = stateRow ? jsonParse<Record<string, any>[]>(stateRow.store_proxies_json, []) : [];
  const prevCaps = stateRow ? jsonParse<Record<string, any>>(stateRow.capabilities_json, {}) : {};
  const prevServerInfo = stateRow ? jsonParse<Record<string, any> | null>(stateRow.server_info_json, null) : null;

  const prevVisitors = stateRow ? jsonParse<VisitorDto[]>(stateRow.visitors_json || '[]', []) : [];
  let catalog:
    | { proxies: ProxyDto[]; storeProxies: Record<string, any>[]; fileVisitors: Record<string, any>[]; storeVisitors: Record<string, any>[] }
    | undefined;
  if (prevProxies.length > 0 || prevStore.length > 0) {
    const storeV = prevVisitors
      .filter((v) => v.source === 'store')
      .map((v) => structuredClone((v.config || v.raw || v) as Record<string, any>));
    const fileV = prevVisitors
      .filter((v) => v.source !== 'store')
      .map((v) => {
        const sub = v.type && isObj(v.raw?.[v.type]) ? (v.raw as any)[v.type] : v.raw || v;
        return { ...structuredClone(sub as Record<string, any>), name: v.name, type: v.type };
      });
    catalog = { proxies: prevProxies, storeProxies: prevStore, fileVisitors: fileV, storeVisitors: storeV };
  } else {
    catalog = generateDemoFrpcCatalog(conn.name || conn.id, {
      degraded: Boolean(hints.degraded),
      storeEnabled: hints.storeEnabled,
    });
  }

  const storeEnabled =
    hints.storeEnabled !== undefined
      ? Boolean(hints.storeEnabled)
      : typeof prevCaps.store === 'boolean'
        ? prevCaps.store
        : catalog.storeProxies.length > 0;

  const st = createInitialDemoState(conn, catalog.proxies, catalog.storeProxies, {
    ...hints,
    storeEnabled,
    offline: hints.offline !== undefined ? hints.offline : stateRow?.status === 'offline',
    degraded:
      hints.degraded !== undefined
        ? hints.degraded
        : stateRow?.status === 'degraded' || hints.degraded,
  }, catalog.storeVisitors);
  if (prevServerInfo) {
    if (Number(prevServerInfo.bindPort) > 0) st.bindPort = Number(prevServerInfo.bindPort);
    if (Number(prevServerInfo.vhostHTTPPort) >= 0) st.vhostHTTPPort = Number(prevServerInfo.vhostHTTPPort);
    if (Number(prevServerInfo.vhostHTTPSPort) >= 0) st.vhostHTTPSPort = Number(prevServerInfo.vhostHTTPSPort);
  }
  st.configToml = generateDemoToml(conn.kind, {
    serverAddr: conn.serverAddr,
    serverPort: conn.serverPort || 7000,
    bindPort: st.bindPort,
    vhostHTTPPort: st.vhostHTTPPort,
    vhostHTTPSPort: st.vhostHTTPSPort,
    storeEnabled: st.storeEnabled,
    proxies: st.proxies,
    visitors: catalog.fileVisitors,
  });
  if (stateRow?.version) st.version = String(stateRow.version);
  reg.nodes.set(conn.id, st);
  return st;
}

function applyHintsToState(st: DemoNodeState, hints: DemoInitHints): void {
  if (hints.storeEnabled !== undefined) {
    st.storeEnabled = Boolean(hints.storeEnabled);
    if (!st.storeEnabled) {
      st.storeProxies = [];
      st.storeVisitors = [];
      for (const p of st.proxies) if (p.source === 'store') p.source = 'file';
    }
  }
  if (hints.offline !== undefined) st.offline = Boolean(hints.offline);
  if (hints.degraded !== undefined) st.degraded = Boolean(hints.degraded);
  if (hints.bindPort) st.bindPort = hints.bindPort;
  if (hints.vhostHTTPPort !== undefined) st.vhostHTTPPort = hints.vhostHTTPPort;
  if (hints.vhostHTTPSPort !== undefined) st.vhostHTTPSPort = hints.vhostHTTPSPort;
}

function simMetrics(st: DemoNodeState, scale = 1): { trafficIn: number; trafficOut: number; rateIn: number; rateOut: number; curConns: number } {
  const elapsed = Math.max(0, (Date.now() - DEMO_EPOCH_MS) / 1000);
  const ph = st.phase;
  return {
    trafficIn: Math.round(st.baseTrafficIn * scale + elapsed * st.baseRateIn * scale + 120_000 * Math.sin(elapsed / 300 + ph)),
    trafficOut: Math.round(st.baseTrafficOut * scale + elapsed * st.baseRateOut * scale + 200_000 * Math.sin(elapsed / 270 + ph * 1.3)),
    rateIn: Math.max(1000, Math.round(st.baseRateIn * scale * (1 + 0.28 * Math.sin(elapsed / 50 + ph)))),
    rateOut: Math.max(1000, Math.round(st.baseRateOut * scale * (1 + 0.32 * Math.sin(elapsed / 43 + ph * 1.7)))),
    curConns: Math.max(0, Math.round(st.baseConns * scale * (1 + 0.18 * Math.sin(elapsed / 29 + ph)))),
  };
}

function isObj(v: unknown): v is Record<string, any> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function readDemoFileVisitors(st: DemoNodeState): Record<string, any>[] {
  try {
    const parsed = parseToml(st.configToml || '');
    return Array.isArray(parsed.visitors)
      ? parsed.visitors.filter((v: unknown) => isObj(v) && (v as any).name)
      : [];
  } catch {
    return [];
  }
}

function buildDemoVisitors(st: DemoNodeState, offline = false): VisitorDto[] {
  const map = new Map<string, VisitorDto>();
  for (const fv of readDemoFileVisitors(st)) {
    const dto = normalizeVisitorDto(fv, 'file');
    if (offline) dto.status = 'offline';
    map.set(dto.name, dto);
  }
  if (st.storeEnabled) {
    for (const sv of st.storeVisitors) {
      const dto = normalizeVisitorDto(sv, 'store');
      if (offline) dto.status = 'offline';
      map.set(dto.name, dto);
    }
  }
  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function endpointHost(endpoint: string): string {
  try {
    if (endpoint.startsWith('demo://')) return endpoint.slice('demo://'.length).replace(/\/.*$/, '');
    return new URL(endpoint).hostname;
  } catch {
    return '';
  }
}

function isDemoNodeNode(dto: NodeDto): boolean {
  return dto.isDemo || dto.endpoint.startsWith('demo://');
}

export function isSiblingFrpcOfFrps(sib: NodeDto, frps: NodeConnInput | NodeDto, bindPort?: number): boolean {
  if (sib.kind !== 'frpc') return false;
  if (sib.upstreamNodeId && sib.upstreamNodeId === frps.id) return true;
  const host = endpointHost(frps.endpoint);
  const sAddr = sib.serverAddr || '';
  const sPort = sib.serverPort || 7000;
  if (!sib.upstreamNodeId && host && sAddr && sAddr === host && (!sPort || !bindPort || sPort === bindPort)) {
    return true;
  }
  return false;
}

interface ExtraClientSpec {
  clientID: string;
  hostname: string;
  user: string;
  clientIP: string;
  online: boolean;
}

const EXTRA_ONLINE_POOL: ExtraClientSpec[] = [
  { clientID: 'cid-store-pos07-k8x2', hostname: 'store-pos-07', user: 'retail-pos', clientIP: '172.18.14.27', online: true },
  { clientID: 'cid-iot-gwb2-m3p9', hostname: 'iot-gateway-b2', user: 'iot-fleet', clientIP: '172.18.22.15', online: true },
  { clientID: 'cid-branch-ap04-q7w5', hostname: 'branch-ap-04', user: 'branch-ops', clientIP: '172.20.8.44', online: true },
  { clientID: 'cid-partner-gw-t2n6', hostname: 'partner-edge-gw', user: 'partner-ext', clientIP: '203.0.113.58', online: true },
];

const EXTRA_OFFLINE_POOL: ExtraClientSpec[] = [
  { clientID: 'cid-dev-mac-b9c4', hostname: 'dev-mac-tunnel', user: 'dev-chen', clientIP: '192.168.31.108', online: false },
  { clientID: 'cid-legacy-nas-z5r1', hostname: 'nas-backup-legacy', user: 'backup-svc', clientIP: '10.90.3.12', online: false },
];

function getExtraClientsForFrps(frpsId: string): Array<ExtraClientSpec & { firstConnectedAt: number; lastConnectedAt: number; disconnectedAt?: number; runID: string }> {
  const h = hashString('extra-clients:' + frpsId);
  const countExtra = 2 + (h % 3); // 2 ~ 4 个额外客户端
  const picked: ExtraClientSpec[] = [];
  const onlineCount = Math.min(EXTRA_ONLINE_POOL.length, Math.max(1, countExtra - 1));
  const off1 = EXTRA_OFFLINE_POOL[h % EXTRA_OFFLINE_POOL.length];
  for (let i = 0; i < onlineCount; i++) {
    picked.push(EXTRA_ONLINE_POOL[(h + i * 3) % EXTRA_ONLINE_POOL.length]);
  }
  picked.push(off1);
  if (picked.length < countExtra) {
    for (const c of EXTRA_ONLINE_POOL) {
      if (picked.length >= countExtra) break;
      if (!picked.some((p) => p.clientID === c.clientID)) picked.push(c);
    }
  }

  const now = Date.now();
  return picked.map((c, idx) => {
    const ch = hashString(c.clientID + frpsId);
    return {
      ...c,
      runID: ch.toString(16).padStart(8, '0') + 'ab91cd77',
      firstConnectedAt: now - (2 + (ch % 50)) * 3600_000,
      lastConnectedAt: c.online ? now - (ch % 900) * 1000 : now - (2 + (ch % 20)) * 3600_000,
      ...(c.online ? {} : { disconnectedAt: now - (15 + (ch % 180)) * 60_000 }),
    };
  });
}

function buildExtraProxies(frpsId: string, extraClients: ReturnType<typeof getExtraClientsForFrps>, clearedOffline: boolean): ProxyDto[] {
  const list: ProxyDto[] = [];
  let onlineSeq = 0;
  extraClients.forEach((c, ci) => {
    if (clearedOffline && !c.online) return;
    const curOnlineSeq = c.online ? onlineSeq++ : -1;
    // 为部分在线未纳管客户端模拟“把本地 webServer(7400) 通过隧道暴露到 frps”的常见做法
    if (curOnlineSeq === 0) {
      const adminPort = 51000 + (hashString('frpc-admin:' + frpsId + c.clientID) % 2000);
      list.push({
        name: 'frpc-admin',
        type: 'tcp',
        status: 'online',
        localAddr: '127.0.0.1:7400',
        remoteAddr: `:${adminPort}`,
        localIP: '127.0.0.1',
        localPort: 7400,
        remotePort: adminPort,
        curConns: 1,
        todayTrafficIn: 320_000,
        todayTrafficOut: 860_000,
        clientId: c.clientID,
        user: c.user,
        lastStartTime: new Date(Date.now() - 3600_000 * 5).toISOString(),
        source: 'server',
        raw: { name: 'frpc-admin', type: 'tcp', local_ip: '127.0.0.1', local_port: 7400, remote_port: adminPort },
      });
    } else if (curOnlineSeq === 1) {
      const domain = `frpc-web-${c.clientID.slice(-6).toLowerCase()}.ext.example.com`;
      list.push({
        name: 'frpc-webserver',
        type: 'http',
        status: 'online',
        localAddr: '127.0.0.1:7400',
        remoteAddr: domain,
        localIP: '127.0.0.1',
        localPort: 7400,
        customDomains: [domain],
        curConns: 0,
        todayTrafficIn: 120_000,
        todayTrafficOut: 260_000,
        clientId: c.clientID,
        user: c.user,
        lastStartTime: new Date(Date.now() - 3600_000 * 3).toISOString(),
        source: 'server',
        raw: { name: 'frpc-webserver', type: 'http', local_ip: '127.0.0.1', local_port: 7400, custom_domains: [domain] },
      });
    }
    const cnt = 1 + (hashString(c.clientID) % 3);
    for (let i = 0; i < cnt; i++) {
      const isHttp = (ci + i) % 2 === 1;
      const port = 41000 + ((hashString(frpsId + c.clientID) % 3000) + ci * 120 + i * 17) % 8000;
      const lp = isHttp ? 8080 + i : 22 + i;
      const name = `${c.hostname}-${isHttp ? 'web' : 'tcp'}-${i + 1}`;
      list.push({
        name,
        type: isHttp ? 'http' : 'tcp',
        status: c.online ? 'online' : 'offline',
        localAddr: `127.0.0.1:${lp}`,
        remoteAddr: isHttp ? `${c.hostname}.ext.example.com` : `:${port}`,
        localIP: '127.0.0.1',
        localPort: lp,
        ...(isHttp ? { customDomains: [`${c.hostname}.ext.example.com`] } : { remotePort: port }),
        curConns: c.online ? 2 + i : 0,
        todayTrafficIn: c.online ? 180_000_000 * (i + 1) : 12_000_000,
        todayTrafficOut: c.online ? 320_000_000 * (i + 1) : 20_000_000,
        clientId: c.clientID,
        user: c.user,
        lastStartTime: new Date(Date.now() - 3600_000 * 5).toISOString(),
        ...(c.online ? {} : { lastCloseTime: new Date(Date.now() - 1800_000).toISOString() }),
        source: 'server',
        raw: { name, type: isHttp ? 'http' : 'tcp', local_port: lp, ...(isHttp ? {} : { remote_port: port }) },
      });
    }
  });
  return list;
}

export function buildDemoSnapshot(db: DatabaseSync, conn: NodeConnInput): DemoRuntime {
  const st = ensureDemoState(db, conn);
  const latencyMs = 3 + (hashString(conn.id + ':lat') % 19);

  if (conn.kind === 'frpc') {
    const proxies = st.proxies.map((p) => ({ ...p, raw: p.raw ? { ...(p.raw as any) } : undefined }));
    if (st.offline) {
      for (const p of proxies) p.status = p.status === 'running' ? 'offline' : p.status;
    }
    const hasErr = st.degraded || proxies.some((p) => p.err || p.status.toLowerCase().includes('error'));
    const sim = simMetrics(st, 0.6);
    const proxyOnline = proxies.filter((p) => ['running', 'online'].includes(p.status.toLowerCase())).length;
    const storeProxies = st.storeEnabled ? st.storeProxies.map((s) => structuredClone(s)) : [];
    const visitors = buildDemoVisitors(st, st.offline);
    const summary: NodeSummary = {
      curConns: proxies.reduce((a, p) => a + (p.curConns || 0), 0),
      clientCount: 0,
      onlineClientCount: 0,
      proxyOnline,
      proxyTotal: proxies.length,
      trafficIn: sim.trafficIn,
      trafficOut: sim.trafficOut,
      todayTrafficIn: proxies.reduce((a, p) => a + (p.todayTrafficIn || 0), 0),
      todayTrafficOut: proxies.reduce((a, p) => a + (p.todayTrafficOut || 0), 0),
      rateIn: sim.rateIn,
      rateOut: sim.rateOut,
    };
    return {
      ok: true,
      latencyMs,
      version: st.version,
      status: st.offline ? 'offline' : hasErr ? 'degraded' : 'online',
      serverInfo: null,
      proxies,
      visitors,
      clients: [],
      storeProxies,
      capabilities: {
        api: true,
        store: st.storeEnabled,
        storeVisitor: st.storeEnabled,
        ssh: Boolean(conn.sshEnabled),
        configRead: true,
        configWrite: true,
        restart: Boolean(conn.sshEnabled),
        clearOffline: false,
      },
      summary,
    };
  }

  // frps
  const allNodes = listNodeDtos(db);
  const frpsDto = allNodes.find((n) => n.id === conn.id);
  const frpsBindPort = st.bindPort || frpsDto?.serverPort || 7000;
  const siblings = allNodes.filter(
    (n) =>
      n.kind === 'frpc' &&
      (isDemoNodeNode(n) || !n.endpoint.startsWith('http')) &&
      isSiblingFrpcOfFrps(n, conn, frpsBindPort),
  );

  const clients: ClientInfoDto[] = [];
  const proxies: ProxyDto[] = [];

  for (const sib of siblings) {
    const sibConn: NodeConnInput = {
      id: sib.id,
      kind: 'frpc',
      name: sib.name,
      endpoint: sib.endpoint,
      isDemo: true,
      clientId: sib.clientId,
      serverAddr: sib.serverAddr,
      serverPort: sib.serverPort,
      sshEnabled: sib.sshEnabled,
    };
    const sibState = ensureDemoState(db, sibConn);
    const cid = sib.clientId || deriveClientId(sib.name);
    const user = deriveClientUser(sib.name);
    const sibOffline = sibState.offline || sib.status === 'offline';
    const h = hashString(cid + conn.id);
    clients.push({
      key: cid,
      clientID: cid,
      user,
      runID: h.toString(16).padStart(8, '0') + '9900eef1',
      hostname: sib.name,
      clientIP: `10.${20 + (h % 25)}.${(h >> 5) % 250}.${(h % 240) + 2}`,
      version: DEMO_VERSION,
      wireProtocol: 'tcp',
      online: !sibOffline,
      firstConnectedAt: Date.now() - (3 + (h % 72)) * 3600_000,
      lastConnectedAt: sibOffline ? Date.now() - 1800_000 : Date.now() - (h % 300) * 1000,
      ...(sibOffline ? { disconnectedAt: Date.now() - 900_000 } : {}),
    });

    for (const p of sibState.proxies) {
      if (st.clearedOffline && p.status !== 'running') continue;
      const c = structuredClone(p);
      c.clientId = cid;
      c.user = user;
      c.status = sibOffline || p.status !== 'running' ? (p.err ? 'offline' : 'offline') : 'online';
      if (!sibOffline && p.status === 'running') c.err = undefined;
      c.source = 'server';
      c.raw = p.raw ? { ...(p.raw as any) } : undefined;
      delete c.secretKey;
      delete c.allowUsers;
      delete c.config;
      proxies.push(c);
    }
  }

  const extraClients = getExtraClientsForFrps(conn.id);
  for (const ec of extraClients) {
    clients.push({
      key: ec.clientID,
      clientID: ec.clientID,
      user: ec.user,
      runID: ec.runID,
      hostname: ec.hostname,
      clientIP: ec.clientIP,
      version: DEMO_VERSION,
      wireProtocol: 'tcp',
      online: ec.online,
      firstConnectedAt: ec.firstConnectedAt,
      lastConnectedAt: ec.lastConnectedAt,
      ...(ec.disconnectedAt ? { disconnectedAt: ec.disconnectedAt } : {}),
    });
  }
  proxies.push(...buildExtraProxies(conn.id, extraClients, st.clearedOffline));

  const proxyTypeCount: Record<string, number> = {};
  for (const p of proxies) {
    if (p.status === 'online') proxyTypeCount[p.type] = (proxyTypeCount[p.type] || 0) + 1;
  }
  const onlineClients = clients.filter((c) => c.online).length;
  const scale = 1 + siblings.length * 0.75 + extraClients.length * 0.2;
  const sim = simMetrics(st, scale);
  const curConns = proxies
    .filter((p) => p.status === 'online')
    .reduce((a, p) => a + (p.curConns || 0), 0) + Math.round(sim.curConns * 0.3);

  const serverInfo: Record<string, unknown> = {
    version: st.version,
    bindAddr: '0.0.0.0',
    bindPort: frpsBindPort,
    vhostHTTPPort: st.vhostHTTPPort,
    vhostHTTPSPort: st.vhostHTTPSPort,
    maxPoolCount: 50,
    curConns,
    clientCounts: onlineClients,
    totalTrafficIn: sim.trafficIn,
    totalTrafficOut: sim.trafficOut,
    proxyTypeCount,
  };

  const summary: NodeSummary = {
    curConns,
    clientCount: clients.length,
    onlineClientCount: onlineClients,
    proxyOnline: proxies.filter((p) => p.status === 'online').length,
    proxyTotal: proxies.length,
    trafficIn: sim.trafficIn,
    trafficOut: sim.trafficOut,
    todayTrafficIn: proxies.reduce((a, p) => a + (p.todayTrafficIn || 0), 0),
    todayTrafficOut: proxies.reduce((a, p) => a + (p.todayTrafficOut || 0), 0),
    rateIn: sim.rateIn,
    rateOut: sim.rateOut,
  };

  return {
    ok: true,
    latencyMs,
    version: st.version,
    status: 'online',
    serverInfo,
    proxies,
    visitors: [],
    clients,
    storeProxies: [],
    capabilities: {
      api: true,
      store: false,
      storeVisitor: false,
      ssh: Boolean(conn.sshEnabled),
      configRead: Boolean(conn.sshEnabled),
      configWrite: Boolean(conn.sshEnabled),
      restart: Boolean(conn.sshEnabled),
      clearOffline: true,
    },
    summary,
  };
}

export function persistDemoStateCache(db: DatabaseSync, nodeId: string): void {
  const reg = getRegistry(db);
  const st = reg.nodes.get(nodeId);
  if (!st) return;
  const prev = getNodeStateRow(db, nodeId);
  const prevSummary = prev ? jsonParse<NodeSummary>(prev.summary_json, {} as NodeSummary) : ({} as NodeSummary);
  const proxyOnline = st.proxies.filter((p) => ['running', 'online'].includes(p.status.toLowerCase())).length;
  const summary: NodeSummary = {
    curConns: prevSummary.curConns || 0,
    clientCount: prevSummary.clientCount || 0,
    onlineClientCount: prevSummary.onlineClientCount || 0,
    proxyOnline,
    proxyTotal: st.proxies.length,
    trafficIn: prevSummary.trafficIn || 0,
    trafficOut: prevSummary.trafficOut || 0,
    todayTrafficIn: st.proxies.reduce((a, p) => a + (p.todayTrafficIn || 0), 0),
    todayTrafficOut: st.proxies.reduce((a, p) => a + (p.todayTrafficOut || 0), 0),
    rateIn: prevSummary.rateIn || 0,
    rateOut: prevSummary.rateOut || 0,
  };
  upsertNodeState(db, nodeId, {
    status: st.offline ? 'offline' : st.degraded || st.proxies.some((p) => p.err || p.status.toLowerCase().includes('error')) ? 'degraded' : 'online',
    version: st.version,
    storeProxies: st.storeEnabled ? st.storeProxies : [],
    proxies: st.proxies,
    visitors: buildDemoVisitors(st, st.offline),
    summary,
    capabilities: {
      store: st.storeEnabled,
      storeVisitor: st.storeEnabled,
      configRead: true,
      configWrite: true,
      api: true,
    },
  });
}

export async function collectDemoRuntime(db: DatabaseSync, conn: NodeConnInput): Promise<DemoRuntime> {
  const st = ensureDemoState(db, conn);
  if (st.offline) {
    await sleep(12);
    throw new Error('模拟连接超时：演示节点管理端口无响应（connect ETIMEDOUT demo-sandbox）');
  }
  return buildDemoSnapshot(db, conn);
}

export async function testDemoNode(db: DatabaseSync, conn: NodeConnInput) {
  const snap = buildDemoSnapshot(db, conn);
  if (conn.kind === 'frps') {
    return {
      ok: true,
      latencyMs: snap.latencyMs,
      version: snap.version,
      capabilities: snap.capabilities,
      message: '演示沙箱连接成功（模拟 frps）',
      serverInfoPreview: {
        version: snap.version,
        bindPort: snap.serverInfo?.bindPort,
        vhostHTTPPort: snap.serverInfo?.vhostHTTPPort,
        curConns: snap.summary.curConns,
        clientCounts: snap.summary.onlineClientCount,
        proxyTypeCount: snap.serverInfo?.proxyTypeCount,
      },
    };
  }
  return {
    ok: true,
    latencyMs: snap.latencyMs,
    version: '',
    capabilities: snap.capabilities,
    message: snap.capabilities.store ? '演示沙箱连接成功（Store 已开启）' : '演示沙箱连接成功',
    serverInfoPreview: {
      proxyCount: snap.summary.proxyTotal,
      storeEnabled: snap.capabilities.store,
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function simWriteDelay(): Promise<void> {
  await sleep(300 + Math.floor(Math.random() * 700));
}

export async function getDemoStoreProxies(db: DatabaseSync, conn: NodeConnInput) {
  const st = ensureDemoState(db, conn);
  return {
    enabled: st.storeEnabled,
    proxies: st.storeEnabled ? st.storeProxies.map((s) => structuredClone(s)) : [],
  };
}

function storeDefToRuntimeProxy(def: Record<string, any>, prev?: ProxyDto): ProxyDto {
  const clean = buildProxyDefinition(def, { base: prev ? prev.config || prev.raw : undefined });
  return proxyDtoFromDefinition(clean, {
    source: 'store',
    status: prev && ['running', 'online'].includes(prev.status) ? prev.status : clean[clean.type]?.enabled === false ? 'disabled' : 'running',
    curConns: prev?.curConns || 0,
    todayTrafficIn: prev?.todayTrafficIn || 0,
    todayTrafficOut: prev?.todayTrafficOut || 0,
    err: prev?.err,
  });
}

export async function getDemoStoreVisitors(db: DatabaseSync, conn: NodeConnInput) {
  const st = ensureDemoState(db, conn);
  return {
    enabled: st.storeEnabled,
    visitors: st.storeEnabled ? st.storeVisitors.map((s) => structuredClone(s)) : [],
  };
}

export async function createDemoStoreVisitor(
  db: DatabaseSync,
  conn: NodeConnInput,
  visitor: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const st = ensureDemoState(db, conn);
  if (!st.storeEnabled) throw new HttpError(422, 'Store 未开启（需在 frpc 配置 store.path）；可改用「写入配置文件」方式添加 Visitor');
  const clean = validateVisitorDefinition(visitor);
  if (st.storeVisitors.some((s) => String(s.name) === clean.name)) {
    throw new HttpError(409, `Store Visitor ${clean.name} 已存在`);
  }
  await simWriteDelay();
  st.storeVisitors.push(structuredClone(clean));
  persistDemoStateCache(db, conn.id);
  return structuredClone(clean);
}

export async function updateDemoStoreVisitor(
  db: DatabaseSync,
  conn: NodeConnInput,
  name: string,
  visitor: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const st = ensureDemoState(db, conn);
  if (!st.storeEnabled) throw new HttpError(422, 'Store 未开启（需在 frpc 配置 store.path）');
  const idx = st.storeVisitors.findIndex((s) => String(s.name) === name);
  if (idx < 0) throw new HttpError(404, `Store Visitor ${name} 不存在`);
  const merged = buildVisitorDefinition({ ...(visitor || {}), name }, { base: st.storeVisitors[idx] });
  merged.name = name;
  const clean = validateVisitorDefinition(merged, { isUpdate: true, urlName: name });
  await simWriteDelay();
  st.storeVisitors[idx] = structuredClone(clean);
  persistDemoStateCache(db, conn.id);
  return structuredClone(clean);
}

export async function deleteDemoStoreVisitor(
  db: DatabaseSync,
  conn: NodeConnInput,
  name: string,
): Promise<void> {
  const st = ensureDemoState(db, conn);
  if (!st.storeEnabled) throw new HttpError(422, 'Store 未开启（需在 frpc 配置 store.path）');
  const idx = st.storeVisitors.findIndex((s) => String(s.name) === name);
  if (idx < 0) throw new HttpError(404, `Store Visitor ${name} 不存在`);
  await simWriteDelay();
  st.storeVisitors.splice(idx, 1);
  persistDemoStateCache(db, conn.id);
}

export async function createDemoStoreProxy(
  db: DatabaseSync,
  conn: NodeConnInput,
  proxy: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const st = ensureDemoState(db, conn);
  if (!st.storeEnabled) throw new HttpError(422, 'Store 未开启（需在 frpc 配置 store.path）');
  const clean = assertValidStoreProxy(proxy, { requireType: true });
  if (st.storeProxies.some((s) => String(s.name) === clean.name)) {
    throw new HttpError(409, `Store 代理 ${clean.name} 已存在`);
  }
  await simWriteDelay();
  st.storeProxies.push(structuredClone(clean));
  const idx = st.proxies.findIndex((p) => p.name === clean.name);
  const runtime = storeDefToRuntimeProxy(clean, idx >= 0 ? st.proxies[idx] : undefined);
  if (idx >= 0) st.proxies[idx] = runtime;
  else st.proxies.push(runtime);
  persistDemoStateCache(db, conn.id);
  return structuredClone(clean);
}

export async function updateDemoStoreProxy(
  db: DatabaseSync,
  conn: NodeConnInput,
  name: string,
  proxy: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const st = ensureDemoState(db, conn);
  if (!st.storeEnabled) throw new HttpError(422, 'Store 未开启（需在 frpc 配置 store.path）');
  const idx = st.storeProxies.findIndex((s) => String(s.name) === name);
  if (idx < 0) throw new HttpError(404, `Store 代理 ${name} 不存在`);
  await simWriteDelay();
  const built = buildProxyDefinition({ ...(proxy || {}), name }, { base: st.storeProxies[idx] });
  built.name = name;
  const merged = validateProxyDefinition(built);
  st.storeProxies[idx] = merged;
  const pIdx = st.proxies.findIndex((p) => p.name === name);
  const runtime = storeDefToRuntimeProxy(merged, pIdx >= 0 ? st.proxies[pIdx] : undefined);
  if (pIdx >= 0) {
    st.proxies[pIdx] = runtime;
  } else {
    st.proxies.push(runtime);
  }
  persistDemoStateCache(db, conn.id);
  return structuredClone(merged);
}

export async function deleteDemoStoreProxy(
  db: DatabaseSync,
  conn: NodeConnInput,
  name: string,
): Promise<void> {
  const st = ensureDemoState(db, conn);
  if (!st.storeEnabled) throw new HttpError(422, 'Store 未开启（需在 frpc 配置 store.path）');
  const idx = st.storeProxies.findIndex((s) => String(s.name) === name);
  if (idx < 0) throw new HttpError(404, `Store 代理 ${name} 不存在`);
  await simWriteDelay();
  st.storeProxies.splice(idx, 1);
  st.proxies = st.proxies.filter((p) => p.name !== name);
  persistDemoStateCache(db, conn.id);
}

export function readDemoConfig(db: DatabaseSync, conn: NodeConnInput): string {
  const st = ensureDemoState(db, conn);
  if (!st.configToml) {
    st.configToml = generateDemoToml(conn.kind, {
      serverAddr: conn.serverAddr,
      serverPort: conn.serverPort || 7000,
      bindPort: st.bindPort,
      vhostHTTPPort: st.vhostHTTPPort,
      vhostHTTPSPort: st.vhostHTTPSPort,
      storeEnabled: st.storeEnabled,
      proxies: st.proxies,
      visitors: readDemoFileVisitors(st),
    });
  }
  return st.configToml;
}

export async function writeDemoConfig(
  db: DatabaseSync,
  conn: NodeConnInput,
  content: string,
  opts: { reload?: boolean; restart?: boolean } = {},
): Promise<void> {
  const st = ensureDemoState(db, conn);
  const parsed = parseToml(content);
  await simWriteDelay();
  st.configToml = content;

  if (opts.restart || (opts.reload !== false && conn.kind === 'frpc')) {
    await sleep(200);
  }

  if (conn.kind === 'frpc' && Array.isArray(parsed.proxies)) {
    const existingStore = st.storeProxies.map((s) => storeDefToRuntimeProxy(s));
    const fileProxies: ProxyDto[] = [];
    for (const raw of parsed.proxies as Array<Record<string, any>>) {
      if (!raw || typeof raw !== 'object' || !raw.name) continue;
      const type = String(raw.type || 'tcp');
      const item = proxyDtoFromDefinition(
        { ...raw, name: raw.name, type },
        { source: 'file', status: raw.enabled === false ? 'disabled' : 'running' },
      );
      item.raw = structuredClone(raw);
      fileProxies.push(item);
    }
    const storeNames = new Set(existingStore.map((p) => p.name));
    st.proxies = [...fileProxies.filter((p) => !storeNames.has(p.name)), ...existingStore];
  } else if (conn.kind === 'frps' && typeof parsed.bindPort === 'number') {
    st.bindPort = parsed.bindPort;
    if (typeof parsed.vhostHTTPPort === 'number') st.vhostHTTPPort = parsed.vhostHTTPPort;
    if (typeof parsed.vhostHTTPSPort === 'number') st.vhostHTTPSPort = parsed.vhostHTTPSPort;
  }
  persistDemoStateCache(db, conn.id);
}

export async function runDemoAction(
  db: DatabaseSync,
  conn: NodeConnInput,
  action: 'reload' | 'stop' | 'restart' | 'clearOffline',
  _params: Record<string, unknown> = {},
): Promise<{ ok: boolean; message: string; output?: unknown }> {
  const st = ensureDemoState(db, conn);
  await simWriteDelay();
  if (action === 'reload') {
    if (conn.kind === 'frpc') await writeDemoConfig(db, conn, st.configToml, { reload: false });
    return { ok: true, message: '演示节点配置热加载成功（模拟）' };
  }
  if (action === 'stop') {
    return { ok: true, message: '演示 frpc 已执行优雅停止（模拟）' };
  }
  if (action === 'restart') {
    return { ok: true, message: '演示节点系统服务重启成功（模拟）' };
  }
  if (action === 'clearOffline') {
    st.clearedOffline = true;
    const before = st.proxies.length;
    st.proxies = st.proxies.filter((p) => p.status !== 'offline');
    persistDemoStateCache(db, conn.id);
    return { ok: true, message: `已清理 ${Math.max(0, before - st.proxies.length)} 个离线代理（模拟）`, output: { cleared: Math.max(0, before - st.proxies.length) } };
  }
  return { ok: false, message: `不支持的操作：${action}` };
}

export async function upgradeDemoNode(
  db: DatabaseSync,
  conn: NodeConnInput,
  version: string,
): Promise<{ ok: boolean; message: string; output?: unknown }> {
  const st = ensureDemoState(db, conn);
  await simWriteDelay();
  if (st.offline) {
    return { ok: false, message: '演示节点处于离线状态，无法执行远程升级' };
  }
  const previousVersion = st.version;
  st.version = version;
  persistDemoStateCache(db, conn.id);
  return {
    ok: true,
    message: `演示节点 ${conn.kind} 已从 ${previousVersion} 升级到 ${version}（模拟）`,
    output: {
      simulated: true,
      kind: conn.kind,
      previousVersion,
      version,
      binaryPath: `/usr/local/bin/${conn.kind}`,
      backupPath: `/usr/local/bin/${conn.kind}.bak-demo`,
      serviceName: conn.serviceName || conn.kind,
      restarted: true,
    },
  };
}

export function clearDemoMemoryRegistry(db: DatabaseSync): void {
  const r = registries.get(db);
  if (r) r.nodes.clear();
}

export function listDemoNodeIdsWithState(db: DatabaseSync): string[] {
  return allSql<{ node_id: string }>(db, 'SELECT node_id FROM node_states').map((r) => r.node_id);
}

export function resetDemoOfflineFlag(db: DatabaseSync, nodeId: string, offline: boolean): void {
  const m = demoHintsByKey.get(db);
  const cur = m?.get(nodeId);
  if (cur) cur.offline = offline;
}
