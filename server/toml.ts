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
