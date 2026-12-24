import type { ProxyDto, VisitorDto } from '../../shared/types.js';
import { pick, toNumber } from './httpClient.js';

export const PROXY_TYPES = ['tcp', 'udp', 'http', 'https', 'tcpmux', 'stcp', 'sudp', 'xtcp'] as const;
export const SECRET_PROXY_TYPES = ['stcp', 'sudp', 'xtcp'] as const;
export const VISITOR_TYPES = ['stcp', 'sudp', 'xtcp'] as const;

export type SupportedProxyType = (typeof PROXY_TYPES)[number];
export type SupportedVisitorType = (typeof VISITOR_TYPES)[number];

export function isProxyType(t: unknown): t is SupportedProxyType {
  return typeof t === 'string' && (PROXY_TYPES as readonly string[]).includes(t.toLowerCase());
}

export function isVisitorType(t: unknown): t is SupportedVisitorType {
  return typeof t === 'string' && (VISITOR_TYPES as readonly string[]).includes(t.toLowerCase());
}

export function isSecretProxyType(t: unknown): boolean {
  return typeof t === 'string' && (SECRET_PROXY_TYPES as readonly string[]).includes(t.toLowerCase());
}

function isPlainObj(v: unknown): v is Record<string, any> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function toStrList(v: unknown): string[] | undefined {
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

function badRequest(msg: string): never {
  const e = new Error(msg) as Error & { status?: number };
  e.status = 400;
  throw e;
}

function assertValidName(name: unknown, kindLabel: string): string {
  const n = typeof name === 'string' ? name.trim() : '';
  if (!n) badRequest(`${kindLabel}名称 name 不能为空`);
  if (n.length > 128 || /[\r\n\0-\x1f]/.test(n)) {
    badRequest(`${kindLabel}名称 name 需为 1-128 个字符且不含换行/控制字符`);
  }
  return n;
}

// ---------- Proxy ----------

/** 从嵌套 ProxyDefinition / 扁平 TOML / ProxyDto 中抽取显式提供的扁平字段（不注入默认值，供增量合并使用） */
export function extractProxyFlat(input: any, type?: string, depth = 0): Record<string, any> {
  if (!isPlainObj(input) || depth > 3) return {};
  const t = String(type || input.type || '').toLowerCase();
  const out: Record<string, any> = {};

  // 先读取外层可能包裹的 raw / config / conf（低优先级）
  for (const wrapKey of ['raw', 'conf']) {
    if (isPlainObj(input[wrapKey])) {
      Object.assign(out, extractProxyFlat(input[wrapKey], t || undefined, depth + 1));
    }
  }
  // config 若是归一化 ProxyDefinition（含 [type] 子块）也参与合并
  if (isPlainObj(input.config) && (input.config.type || (t && isPlainObj(input.config[t])))) {
    Object.assign(out, extractProxyFlat(input.config, t || undefined, depth + 1));
  }

  const setIf = (key: string, val: unknown) => {
    if (val !== undefined && val !== null && val !== '') out[key] = val;
  };

  const localIP = pick(input, 'localIP', 'local_ip');
  if (localIP !== undefined) out.localIP = String(localIP);
  const localPort = pick(input, 'localPort', 'local_port');
  if (localPort !== undefined && localPort !== '') out.localPort = toNumber(localPort, 0);
  const remotePort = pick(input, 'remotePort', 'remote_port');
  if (remotePort !== undefined && remotePort !== '') out.remotePort = toNumber(remotePort, 0);
  const domains = toStrList(pick(input, 'customDomains', 'custom_domains'));
  if (domains) out.customDomains = domains;
  setIf('subdomain', pick(input, 'subdomain', 'subDomain'));
  setIf('multiplexer', pick(input, 'multiplexer'));
  const sk = pick(input, 'secretKey', 'secret_key', 'sk');
  if (sk !== undefined) out.secretKey = String(sk);
  const allowUsers = toStrList(pick(input, 'allowUsers', 'allow_users'));
  if (allowUsers) out.allowUsers = allowUsers;
  if (typeof input.enabled === 'boolean') out.enabled = input.enabled;
  if (input.plugin !== undefined && input.plugin !== null && input.plugin !== '') out.plugin = input.plugin;
  if (isPlainObj(input.transport)) out.transport = { ...(isPlainObj(out.transport) ? out.transport : {}), ...input.transport };

  // 便捷扁平字段 -> transport
  const tr: Record<string, any> = isPlainObj(out.transport) ? { ...out.transport } : {};
  if (input.useEncryption !== undefined) tr.useEncryption = Boolean(input.useEncryption);
  if (input.useCompression !== undefined) tr.useCompression = Boolean(input.useCompression);
  if (input.bandwidthLimit !== undefined && input.bandwidthLimit !== '') tr.bandwidthLimit = String(input.bandwidthLimit);
  if (Object.keys(tr).length) out.transport = tr;

  for (const k of ['locations', 'httpUser', 'httpPassword', 'hostHeaderRewrite', 'routeByHTTPUser'] as const) {
    if (input[k] !== undefined && input[k] !== null && input[k] !== '') out[k] = input[k];
  }

  // 类型专属块优先级最高（Store ProxyDefinition 形态：{ name, type, tcp: {...} }）
  if (t && isPlainObj(input[t])) {
    Object.assign(out, extractProxyFlat({ ...input[t], type: t, ...(input[t].name ? { name: input[t].name } : {}) }, t, depth + 1));
    // 子块里的 enabled/secretKey 等已被上面递归抽取；但递归只认 input[t] 平铺字段，这里无需额外处理
  } else if (!t) {
    // type 未指定但只有一个已知协议子块时，自动识别该子块
    for (const pt of PROXY_TYPES) {
      if (isPlainObj(input[pt])) {
        Object.assign(out, extractProxyFlat(input[pt], pt, depth + 1));
        break;
      }
    }
  }

  return out;
}

export function buildProxyDefinition(
  input: any,
  opts: { fallbackType?: string; base?: Record<string, any> } = {},
): Record<string, any> {
  const baseFlat = opts.base ? extractProxyFlat(opts.base) : {};
  const inTypeRaw = isPlainObj(input) && typeof input.type === 'string' ? input.type.trim().toLowerCase() : '';
  const baseType = isPlainObj(opts.base) && typeof opts.base.type === 'string' ? String(opts.base.type).toLowerCase() : '';
  const rawType =
    isPlainObj(input) && isPlainObj(input.raw) && typeof input.raw.type === 'string'
      ? String(input.raw.type).toLowerCase()
      : '';
  const type = String(inTypeRaw || baseType || rawType || opts.fallbackType || 'tcp').toLowerCase();

  const typeChanged = Boolean(baseType && type !== baseType);
  const merged: Record<string, any> = {
    ...(typeChanged ? {} : baseFlat),
    ...extractProxyFlat(input, type),
  };

  const nameRaw = isPlainObj(input) && input.name !== undefined && String(input.name).trim() !== ''
    ? String(input.name)
    : opts.base?.name !== undefined
      ? String(opts.base.name)
      : isPlainObj(input?.raw) && input.raw.name !== undefined
        ? String(input.raw.name)
        : '';

  const sub: Record<string, any> = {};
  if (merged.localIP !== undefined && String(merged.localIP).trim()) sub.localIP = String(merged.localIP).trim();
  else if (!merged.plugin) sub.localIP = '127.0.0.1';
  if (merged.localPort !== undefined && merged.localPort !== '') sub.localPort = toNumber(merged.localPort, 0);

  if (type === 'tcp' || type === 'udp') {
    if (merged.remotePort !== undefined && merged.remotePort !== '' && toNumber(merged.remotePort, 0) !== 0) {
      sub.remotePort = toNumber(merged.remotePort, 0);
    }
  }
  if (type === 'http' || type === 'https' || type === 'tcpmux') {
    if (merged.customDomains?.length) sub.customDomains = merged.customDomains;
    if (merged.subdomain && String(merged.subdomain).trim()) sub.subdomain = String(merged.subdomain).trim();
  }
  if (type === 'tcpmux') {
    sub.multiplexer = String(merged.multiplexer || 'httpconnect');
  }
  if (isSecretProxyType(type)) {
    if (merged.secretKey !== undefined) sub.secretKey = String(merged.secretKey);
    if (merged.allowUsers?.length) sub.allowUsers = merged.allowUsers;
  }
  if (typeof merged.enabled === 'boolean') sub.enabled = merged.enabled;
  if (merged.plugin !== undefined) {
    if (isPlainObj(merged.plugin)) sub.plugin = merged.plugin;
  }
  if (isPlainObj(merged.transport) && Object.keys(merged.transport).length) {
    const tr = { ...merged.transport };
    if (!tr.bandwidthLimitMode) tr.bandwidthLimitMode = 'client';
    sub.transport = tr;
  }
  const httpKeys = ['locations', 'httpUser', 'httpPassword', 'hostHeaderRewrite', 'routeByHTTPUser'];
  const muxKeys = ['httpUser', 'httpPassword', 'routeByHTTPUser'];
  const allowedExtra = type === 'http' ? httpKeys : type === 'tcpmux' ? muxKeys : [];
  for (const k of allowedExtra) {
    if (merged[k] !== undefined) sub[k] = merged[k];
  }

  return { name: nameRaw.trim(), type, [type]: sub };
}

export function validateProxyDefinition(
  proxy: unknown,
  opts: { requireType?: boolean } = {},
): Record<string, any> {
  if (!isPlainObj(proxy)) badRequest('代理配置必须是 JSON 对象');
  const p = proxy as Record<string, any>;
  const name = assertValidName(p.name, '代理');

  let type = typeof p.type === 'string' ? p.type.trim().toLowerCase() : '';
  if (!type && opts.requireType === false) {
    // 更新场景允许先补齐再校验（由上层合并已有定义）
    return { ...p, name };
  }
  if (!type || type.length > 32) badRequest('proxy.type 不能为空且长度不超过 32');
  if (!isProxyType(type)) {
    badRequest(`不支持的代理类型：${type}（支持 ${PROXY_TYPES.join(' / ')}）`);
  }

  // 归一化为严格的单协议块 ProxyDefinition（frpc 要求恰好一个与 type 匹配的子块）
  const def = buildProxyDefinition({ ...p, type });
  def.name = name;
  const sub = def[type] as Record<string, any>;

  if (sub.plugin === undefined) {
    if (sub.localPort === undefined || sub.localPort === 0) badRequest(`proxy ${name} 缺少有效的 localPort（本地端口）`);
    if (!Number.isInteger(sub.localPort) || sub.localPort < 1 || sub.localPort > 65535) {
      badRequest(`proxy ${name} 的 localPort 必须是 1-65535 的整数`);
    }
  }
  if (type === 'tcp' || type === 'udp') {
    if (sub.remotePort !== undefined && (!Number.isInteger(sub.remotePort) || sub.remotePort < 0 || sub.remotePort > 65535)) {
      badRequest(`proxy ${name} 的 remotePort 必须是 0-65535 的整数`);
    }
  }
  if (type === 'http' || type === 'https' || type === 'tcpmux') {
    const hasDomains = Array.isArray(sub.customDomains) && sub.customDomains.some((d: unknown) => String(d).trim());
    const hasSub = typeof sub.subdomain === 'string' && sub.subdomain.trim().length > 0;
    if (!hasDomains && !hasSub) {
      badRequest(`${type} 代理 ${name} 必须至少填写 customDomains（自定义域名）或 subdomain（子域名）`);
    }
  }
  if (type === 'tcpmux' && sub.multiplexer !== 'httpconnect') {
    badRequest(`tcpmux 代理 ${name} 的 multiplexer 目前仅支持 httpconnect`);
  }
  return def;
}

/** 将 ProxyDefinition / 扁平对象转成 frpc.toml 中 [[proxies]] 所需的扁平表（可选是否补默认值） */
export function proxyToTomlItem(input: any, withDefaults = false, fallbackType?: string): Record<string, any> {
  if (withDefaults) {
    return flattenProxyDefinition(buildProxyDefinition(input, { fallbackType }));
  }
  const type = String(input?.type || fallbackType || 'tcp').toLowerCase();
  const flat = extractProxyFlat(input, type);
  const out: Record<string, any> = { ...flat };
  if (input?.name !== undefined) out.name = String(input.name);
  out.type = type;
  // 调整字段顺序：name/type 在前更符合阅读直觉
  const ordered: Record<string, any> = { name: out.name ?? '', type: out.type };
  delete out.name;
  delete out.type;
  for (const [k, v] of Object.entries(out)) {
    if (v !== undefined) ordered[k] = v;
  }
  return ordered;
}

export function flattenProxyDefinition(def: Record<string, any>): Record<string, any> {
  const clean = buildProxyDefinition(def);
  const type = clean.type as string;
  return { name: clean.name, type, ...(clean[type] || {}) };
}

// ---------- Visitor ----------

export function extractVisitorFlat(input: any, type?: string, depth = 0): Record<string, any> {
  if (!isPlainObj(input) || depth > 3) return {};
  const t = String(type || input.type || '').toLowerCase();
  const out: Record<string, any> = {};

  for (const wrapKey of ['raw', 'conf']) {
    if (isPlainObj(input[wrapKey])) {
      Object.assign(out, extractVisitorFlat(input[wrapKey], t || undefined, depth + 1));
    }
  }
  if (isPlainObj(input.config) && (input.config.type || (t && isPlainObj(input.config[t])))) {
    Object.assign(out, extractVisitorFlat(input.config, t || undefined, depth + 1));
  }

  const direct: Array<[string, string[]]> = [
    ['serverName', ['serverName', 'server_name']],
    ['serverUser', ['serverUser', 'server_user']],
    ['secretKey', ['secretKey', 'secret_key', 'sk']],
    ['bindAddr', ['bindAddr', 'bind_addr']],
    ['bindPort', ['bindPort', 'bind_port']],
    ['protocol', ['protocol']],
    ['keepTunnelOpen', ['keepTunnelOpen', 'keep_tunnel_open']],
    ['maxRetriesAnHour', ['maxRetriesAnHour', 'max_retries_an_hour']],
    ['minRetryInterval', ['minRetryInterval', 'min_retry_interval']],
    ['fallbackTo', ['fallbackTo', 'fallback_to']],
    ['fallbackTimeoutMs', ['fallbackTimeoutMs', 'fallback_timeout_ms']],
  ];
  for (const [key, keys] of direct) {
    const v = pick(input, ...keys);
    if (v === undefined || v === null || v === '') continue;
    if (key === 'bindPort' || key === 'maxRetriesAnHour' || key === 'minRetryInterval' || key === 'fallbackTimeoutMs') {
      out[key] = toNumber(v, 0);
    } else if (key === 'keepTunnelOpen') {
      out[key] = Boolean(v);
    } else {
      out[key] = String(v).trim();
    }
  }
  if (typeof input.enabled === 'boolean') out.enabled = input.enabled;
  if (isPlainObj(input.transport)) out.transport = { ...input.transport };

  if (t && isPlainObj(input[t])) {
    Object.assign(out, extractVisitorFlat(input[t], t, depth + 1));
  } else if (!t) {
    for (const vt of VISITOR_TYPES) {
      if (isPlainObj(input[vt])) {
        Object.assign(out, extractVisitorFlat(input[vt], vt, depth + 1));
        break;
      }
    }
  }
  return out;
}

export function buildVisitorDefinition(
  input: any,
  opts: { fallbackType?: string; base?: Record<string, any> } = {},
): Record<string, any> {
  const baseType = isPlainObj(opts.base) && opts.base.type ? String(opts.base.type).toLowerCase() : '';
  const inType = isPlainObj(input) && input.type ? String(input.type).trim().toLowerCase() : '';
  const rawType = isPlainObj(input?.raw) && input.raw.type ? String(input.raw.type).toLowerCase() : '';
  const type = inType || baseType || rawType || String(opts.fallbackType || 'stcp').toLowerCase();
  const typeChanged = Boolean(baseType && type !== baseType);

  const baseFlat = opts.base && !typeChanged ? extractVisitorFlat(opts.base) : {};
  const merged: Record<string, any> = { ...baseFlat, ...extractVisitorFlat(input, type) };

  const nameRaw = isPlainObj(input) && input.name !== undefined && String(input.name).trim() !== ''
    ? String(input.name)
    : opts.base?.name !== undefined
      ? String(opts.base.name)
      : isPlainObj(input?.raw) && input.raw.name !== undefined
        ? String(input.raw.name)
        : '';

  const sub: Record<string, any> = {};
  sub.serverName = merged.serverName !== undefined ? String(merged.serverName).trim() : '';
  if (merged.serverUser) sub.serverUser = String(merged.serverUser).trim();
  sub.bindAddr = merged.bindAddr ? String(merged.bindAddr).trim() : '127.0.0.1';
  if (merged.bindPort !== undefined && merged.bindPort !== '') sub.bindPort = toNumber(merged.bindPort, 0);
  if (merged.secretKey !== undefined) sub.secretKey = String(merged.secretKey);
  if (typeof merged.enabled === 'boolean') sub.enabled = merged.enabled;

  if (type === 'xtcp') {
    sub.protocol = merged.protocol ? String(merged.protocol).trim().toLowerCase() : 'quic';
    if (typeof merged.keepTunnelOpen === 'boolean') sub.keepTunnelOpen = merged.keepTunnelOpen;
    for (const k of ['maxRetriesAnHour', 'minRetryInterval', 'fallbackTimeoutMs'] as const) {
      if (merged[k] !== undefined && merged[k] !== '') sub[k] = toNumber(merged[k], 0);
    }
    if (merged.fallbackTo && String(merged.fallbackTo).trim()) sub.fallbackTo = String(merged.fallbackTo).trim();
  }

  return { name: String(nameRaw || '').trim(), type, [type]: sub };
}

export function validateVisitorDefinition(
  visitor: unknown,
  opts: { isUpdate?: boolean; urlName?: string } = {},
): Record<string, any> {
  if (!isPlainObj(visitor)) badRequest('Visitor 配置必须是 JSON 对象');
  const name = assertValidName((visitor as any).name, 'Visitor');
  const type = String((visitor as any).type || '').trim().toLowerCase();
  if (!isVisitorType(type)) {
    badRequest(`不支持的 Visitor 类型：${type || '(空)'}（仅支持 ${VISITOR_TYPES.join(' / ')}）`);
  }
  if (opts.isUpdate && opts.urlName && opts.urlName !== name) {
    badRequest(`URL 中的 visitor 名称（${opts.urlName}）必须与请求体中的 name（${name}）一致`);
  }

  const def = buildVisitorDefinition({ ...(visitor as any), name, type });
  def.name = name;
  const sub = def[type] as Record<string, any>;

  if (!sub.serverName) badRequest(`Visitor ${name} 必须填写要访问的目标代理名 serverName`);
  if (sub.bindPort === undefined || sub.bindPort === null || sub.bindPort === '') {
    badRequest(`Visitor ${name} 必须填写本地监听端口 bindPort`);
  }
  const bp = Number(sub.bindPort);
  if (!Number.isInteger(bp) || bp === 0 || bp < -65535 || bp > 65535) {
    badRequest(`Visitor ${name} 的 bindPort 必须是 -65535~65535 之间的非零整数（正数端口监听，负数表示不监听仅接收重定向）`);
  }
  if (type === 'sudp' && (bp < 1 || bp > 65535)) {
    badRequest(`SUDP Visitor ${name} 的 bindPort 必须是 1-65535（SUDP 不支持负数 bindPort）`);
  }
  if (type === 'xtcp' && sub.protocol && !['kcp', 'quic'].includes(sub.protocol)) {
    badRequest(`XTCP Visitor ${name} 的 protocol 只能是 quic 或 kcp`);
  }
  return def;
}

export function flattenVisitorDefinition(def: Record<string, any>): Record<string, any> {
  const clean = buildVisitorDefinition(def);
  const type = clean.type as string;
  return { name: clean.name, type, ...(clean[type] || {}) };
}

export function visitorToTomlItem(input: any, withDefaults = false, fallbackType?: string): Record<string, any> {
  const type = String(input?.type || input?.raw?.type || fallbackType || 'stcp').toLowerCase();
  const flat = extractVisitorFlat(input, type);
  const out: Record<string, any> = {};
  if (withDefaults) {
    out.serverName = flat.serverName !== undefined ? flat.serverName : '';
    if (flat.serverUser) out.serverUser = flat.serverUser;
    out.bindAddr = flat.bindAddr || '127.0.0.1';
    if (flat.bindPort !== undefined) out.bindPort = flat.bindPort;
    if (flat.secretKey !== undefined) out.secretKey = flat.secretKey;
    if (type === 'xtcp') {
      out.protocol = flat.protocol || 'quic';
      if (flat.keepTunnelOpen !== undefined) out.keepTunnelOpen = flat.keepTunnelOpen;
      for (const k of ['maxRetriesAnHour', 'minRetryInterval', 'fallbackTimeoutMs'] as const) {
        if (flat[k] !== undefined) out[k] = flat[k];
      }
      if (flat.fallbackTo) out.fallbackTo = flat.fallbackTo;
    }
    if (typeof flat.enabled === 'boolean') out.enabled = flat.enabled;
  } else {
    Object.assign(out, flat);
  }
  const ordered: Record<string, any> = { name: input?.name !== undefined ? String(input.name) : '', type };
  for (const [k, v] of Object.entries(out)) {
    if (k !== 'name' && v !== undefined) ordered[k] = v;
  }
  return ordered;
}

export function normalizeVisitorDto(input: any, defaultSource?: string): VisitorDto {
  const source = String(defaultSource || input?.source || 'file');
  const cfg = buildVisitorDefinition(input);
  const type = String(cfg.type || 'stcp');
  const sub = (cfg[type] || {}) as Record<string, any>;
  const enabled = sub.enabled !== false;
  const dto: VisitorDto = {
    name: String(cfg.name || ''),
    type,
    serverName: String(sub.serverName || ''),
    bindAddr: String(sub.bindAddr || '127.0.0.1'),
    status: !enabled ? 'disabled' : source === 'store' ? 'running' : 'configured',
    source,
    raw: isPlainObj(input?.raw) ? input.raw : isPlainObj(input) ? structuredClone(input) : {},
    config: cfg,
  };
  if (sub.serverUser) dto.serverUser = String(sub.serverUser);
  if (sub.secretKey !== undefined) dto.secretKey = String(sub.secretKey);
  if (sub.bindPort !== undefined) dto.bindPort = toNumber(sub.bindPort, 0);
  if (sub.enabled !== undefined) dto.enabled = Boolean(sub.enabled);
  if (sub.protocol) dto.protocol = String(sub.protocol);
  if (sub.keepTunnelOpen !== undefined) dto.keepTunnelOpen = Boolean(sub.keepTunnelOpen);
  for (const k of ['maxRetriesAnHour', 'minRetryInterval', 'fallbackTimeoutMs'] as const) {
    if (sub[k] !== undefined) dto[k] = toNumber(sub[k], 0);
  }
  if (sub.fallbackTo) dto.fallbackTo = String(sub.fallbackTo);
  return dto;
}

/** 校验 frpc TOML 中 proxies / visitors 数组是否符合 frp v1 扁平结构约束，提前拦截非法配置 */
export function validateClientTomlSemantics(parsed: Record<string, any>): void {
  const checkList = (key: 'proxies' | 'visitors') => {
    const arr = parsed[key];
    if (arr === undefined) return;
    if (!Array.isArray(arr)) throw new Error(`${key} 必须是数组（[[${key}]] 表数组）`);
    const seen = new Set<string>();
    arr.forEach((item, idx) => {
      if (!isPlainObj(item)) throw new Error(`${key}[${idx}] 必须是表对象`);
      const label = `${key}[${idx}]`;
      const name = String(item.name || '').trim();
      if (!name) throw new Error(`${label} 缺少 name`);
      if (seen.has(name)) throw new Error(`${key} 中存在重复名称：${name}`);
      seen.add(name);
      const type = String(item.type || '').trim().toLowerCase();
      if (key === 'proxies') {
        if (!isProxyType(type)) throw new Error(`代理 ${name} 的 type「${type}」非法（支持 ${PROXY_TYPES.join(' / ')}）`);
        if (isPlainObj(item[type])) {
          throw new Error(
            `代理 ${name} 在 TOML 中应直接平铺字段（如 localPort = 22），不要把配置嵌套在 [proxies.${type}] 子表里（嵌套块仅用于 Store HTTP API）`,
          );
        }
      } else {
        if (!isVisitorType(type)) throw new Error(`Visitor ${name} 的 type「${type}」非法（仅支持 stcp / sudp / xtcp）`);
        if (isPlainObj(item[type])) {
          throw new Error(`Visitor ${name} 在 TOML [[visitors]] 中应直接平铺 serverName / bindPort 等字段，不要嵌套 [visitors.${type}]`);
        }
        if (!String(item.serverName || '').trim()) throw new Error(`Visitor ${name} 缺少必填字段 serverName`);
        const bp = Number(item.bindPort);
        if (!Number.isInteger(bp) || bp === 0) throw new Error(`Visitor ${name} 的 bindPort 必须是非零整数`);
      }
    });
  };
  checkList('proxies');
  checkList('visitors');
}

export function proxyDtoFromDefinition(def: Record<string, any>, extra: Partial<ProxyDto> = {}): ProxyDto {
  const clean = buildProxyDefinition(def);
  const type = String(clean.type || 'tcp');
  const sub = (clean[type] || {}) as Record<string, any>;
  const localIP = sub.localIP !== undefined ? String(sub.localIP) : undefined;
  const localPort = sub.localPort !== undefined ? toNumber(sub.localPort, 0) || undefined : undefined;
  const remotePort = sub.remotePort !== undefined && toNumber(sub.remotePort, 0) > 0 ? toNumber(sub.remotePort, 0) : undefined;
  const localAddr = localIP || localPort ? `${localIP || ''}:${localPort || ''}` : '';
  const domains = toStrList(sub.customDomains);
  const p: ProxyDto = {
    name: String(clean.name || ''),
    type,
    status: sub.enabled === false ? 'disabled' : 'running',
    localAddr,
    remoteAddr: domains?.length ? domains[0] : remotePort ? `:${remotePort}` : '',
    curConns: 0,
    todayTrafficIn: 0,
    todayTrafficOut: 0,
    source: 'store',
    raw: structuredClone(def),
    config: clean,
    ...extra,
  };
  if (localIP !== undefined) p.localIP = localIP;
  if (localPort !== undefined) p.localPort = localPort;
  if (remotePort !== undefined) p.remotePort = remotePort;
  if (domains) p.customDomains = domains;
  if (sub.subdomain) p.subdomain = String(sub.subdomain);
  if (sub.multiplexer) p.multiplexer = String(sub.multiplexer);
  if (sub.secretKey !== undefined) p.secretKey = String(sub.secretKey);
  if (sub.allowUsers) p.allowUsers = sub.allowUsers;
  if (sub.enabled !== undefined) p.enabled = Boolean(sub.enabled);
  if (isPlainObj(sub.plugin) && sub.plugin.type) p.plugin = String(sub.plugin.type);
  return p;
}
