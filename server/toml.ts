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

export function validateToml(content: string): Record<string, any> {
  try {
    return parseToml(content);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`TOML 解析失败：${msg}`);
  }
}
