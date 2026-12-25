import { parse as tomlParse, stringify as tomlStringify } from '@iarna/toml';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object') return false;
  if (Array.isArray(v) || v instanceof Date) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export function toPlainValue(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (value instanceof Date) return value;
  if (Array.isArray(value)) {
    return value
      .map((item) => toPlainValue(item))
      .filter((item) => item !== undefined);
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined || v === null) continue;
      const converted = toPlainValue(v);
      if (converted !== undefined) out[k] = converted;
    }
    return out;
  }
  return value;
}

export function parseToml(content: string): Record<string, any> {
  if (typeof content !== 'string') throw new Error('TOML 内容必须为字符串');
  const parsed = tomlParse(content);
  return (toPlainValue(parsed) as Record<string, any>) || {};
}

export function stringifyToml(data: Record<string, any>): string {
  const cleaned = (toPlainValue(data ?? {}) as Record<string, any>) || {};
  return tomlStringify(cleaned as any);
}

export function deepMergeToml(
  base: Record<string, any>,
  patch: Record<string, any>,
): Record<string, any> {
  const result: Record<string, any> = isPlainObject(base)
    ? { ...(toPlainValue(base) as Record<string, any>) }
    : {};
  if (!isPlainObject(patch)) return result;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(result[key])) {
      result[key] = deepMergeToml(result[key] as Record<string, any>, value);
    } else {
      result[key] = toPlainValue(value);
    }
  }
  return result;
}

/**
 * 客户端配置深合并：普通字段沿用 deepMergeToml，但 proxies / visitors 默认按 name 逐项合并，
 * 避免 patch 中只写一个 [[proxies]] 就把原有隧道全部覆盖丢失。
 * - 数组项中 __delete: true（或 _remove: true）表示按 name 删除对应项
 * - normalizePatchItem 用于把用户误写的嵌套 Store 子块拍平成 TOML 扁平表
 */
export function deepMergeClientToml(
  base: Record<string, any>,
  patch: Record<string, any>,
  opts: {
    mergeListByName?: boolean;
    normalizeProxyPatch?: (item: Record<string, any>) => Record<string, any>;
    normalizeProxyNew?: (item: Record<string, any>) => Record<string, any>;
    normalizeVisitorPatch?: (item: Record<string, any>) => Record<string, any>;
    normalizeVisitorNew?: (item: Record<string, any>) => Record<string, any>;
  } = {},
): Record<string, any> {
  const mergeListByName = opts.mergeListByName !== false;
  const mergeNamedArray = (
    baseArr: unknown,
    patchArr: unknown,
    normalizePatch: ((item: Record<string, any>) => Record<string, any>) | undefined,
    normalizeNew: ((item: Record<string, any>) => Record<string, any>) | undefined,
  ): any[] => {
    const list: Record<string, any>[] = Array.isArray(baseArr)
      ? baseArr.filter(isPlainObject).map((x) => ({ ...(toPlainValue(x) as Record<string, any>) }))
      : [];
    if (!Array.isArray(patchArr)) return list;
    for (const rawItem of patchArr) {
      if (!isPlainObject(rawItem)) continue;
      const isDelete = rawItem.__delete === true || rawItem._remove === true;
      const name = String(rawItem.name || '').trim();
      if (!name) continue;
      const idx = list.findIndex((x) => String(x.name || '') === name);
      if (isDelete) {
        if (idx >= 0) list.splice(idx, 1);
        continue;
      }
      const item = idx >= 0
        ? (normalizePatch ? normalizePatch(rawItem) : { ...(toPlainValue(rawItem) as Record<string, any>) })
        : (normalizeNew ? normalizeNew(rawItem) : (normalizePatch ? normalizePatch(rawItem) : { ...(toPlainValue(rawItem) as Record<string, any>) }));
      delete item.__delete;
      delete item._remove;
      if (idx >= 0) {
        list[idx] = deepMergeToml(list[idx], item);
      } else {
        list.push(item);
      }
    }
    return list;
  };

  const out: Record<string, any> = {};
  const allKeys = new Set([...Object.keys(base || {}), ...Object.keys(patch || {})]);
  for (const key of allKeys) {
    if (key === 'proxies' && mergeListByName && patch && patch.proxies !== undefined) {
      out.proxies = mergeNamedArray(base?.proxies, patch.proxies, opts.normalizeProxyPatch, opts.normalizeProxyNew);
    } else if (key === 'visitors' && mergeListByName && patch && patch.visitors !== undefined) {
      out.visitors = mergeNamedArray(base?.visitors, patch.visitors, opts.normalizeVisitorPatch, opts.normalizeVisitorNew);
    } else if (patch && key in patch && patch[key] !== undefined) {
      if (isPlainObject(patch[key]) && isPlainObject(base?.[key])) {
        out[key] = deepMergeClientToml(base[key], patch[key], opts);
      } else {
        out[key] = toPlainValue(patch[key]);
      }
    } else if (base && key in base && base[key] !== undefined) {
      out[key] = toPlainValue(base[key]);
    }
  }
  return out;
}

export function validateToml(content: string): Record<string, any> {
  try {
    return parseToml(content);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`TOML 解析失败：${msg}`);
  }
}

export interface FrpcTopologyConfigInfo {
  serverAddr: string;
  serverPort: number;
  clientId: string;
}

function topologyStrFromObj(obj: Record<string, any> | undefined, keys: string[]): string {
  if (!obj) return '';
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return '';
}

function topologyPortFromObj(obj: Record<string, any> | undefined, keys: string[]): number {
  if (!obj) return 0;
  for (const key of keys) {
    const v = obj[key];
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v.trim()) : NaN;
    if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
  }
  return 0;
}

function stripIniComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if ((ch === '#' || ch === ';') && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line;
}

function unquoteIniValue(v: string): string {
  const t = v.trim();
  if (t.length >= 2 && ((t[0] === '"' && t.endsWith('"')) || (t[0] === "'" && t.endsWith("'")))) {
    return t.slice(1, -1);
  }
  return t;
}

function iniLookup(map: Map<string, string>, keys: string[]): string {
  for (const key of keys) {
    const v = map.get(key);
    if (v) return v;
  }
  return '';
}

function parseFrpcTopologyIni(content: string): FrpcTopologyConfigInfo {
  let section = '';
  const root = new Map<string, string>();
  const common = new Map<string, string>();
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      section = line.slice(1, -1).trim().toLowerCase();
      continue;
    }
    const cleaned = stripIniComment(line);
    const eq = cleaned.indexOf('=');
    if (eq < 0) continue;
    const key = unquoteIniValue(cleaned.slice(0, eq)).toLowerCase();
    const val = unquoteIniValue(cleaned.slice(eq + 1));
    if (!section) root.set(key, val);
    else if (section === 'common') common.set(key, val);
  }
  const pickStr = (keys: string[]) => iniLookup(root, keys) || iniLookup(common, keys);
  const serverAddr = pickStr(['serveraddr', 'server_addr']);
  const portRaw = iniLookup(root, ['serverport', 'server_port']) || iniLookup(common, ['serverport', 'server_port']);
  const portNum = Number(portRaw);
  const serverPort = portRaw && Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : 0;
  return { serverAddr, serverPort, clientId: pickStr(['clientid', 'client_id']) };
}

function extractFrpcTopologyFromPlainObject(obj: Record<string, any>): FrpcTopologyConfigInfo | null {
  if (!isPlainObject(obj)) return null;
  const common = isPlainObject(obj.common) ? obj.common : undefined;
  const pickStr = (keys: string[]) => topologyStrFromObj(obj, keys) || topologyStrFromObj(common, keys);
  const serverAddr = pickStr(['serverAddr', 'server_addr']);
  const serverPort =
    topologyPortFromObj(obj, ['serverPort', 'server_port']) || topologyPortFromObj(common, ['serverPort', 'server_port']);
  const clientId = pickStr(['clientID', 'clientId', 'client_id']);
  return serverAddr || serverPort || clientId ? { serverAddr, serverPort, clientId } : null;
}

export function extractFrpcTopologyFromConfig(content: string): FrpcTopologyConfigInfo {
  const raw = String(content || '');
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const jsonObj = JSON.parse(trimmed);
      if (isPlainObject(jsonObj)) {
        if (typeof jsonObj.content === 'string') {
          const nested = extractFrpcTopologyFromConfig(jsonObj.content);
          if (nested.serverAddr || nested.serverPort || nested.clientId) return nested;
        }
        const direct = extractFrpcTopologyFromPlainObject(jsonObj);
        if (direct) return direct;
      }
    } catch {
      // not valid JSON, fall through to TOML / INI
    }
  }
  try {
    const direct = extractFrpcTopologyFromPlainObject(parseToml(raw));
    if (direct) return direct;
  } catch {
    // fall back to legacy INI parsing
  }
  return parseFrpcTopologyIni(raw);
}
