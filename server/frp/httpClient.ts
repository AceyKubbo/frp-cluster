import { Agent } from 'undici';

export interface FrpHttpTarget {
  endpoint: string;
  username?: string;
  password?: string;
  tlsSkipVerify?: boolean;
  timeoutMs?: number;
}

export interface FrpRequestOptions {
  method?: string;
  body?: unknown;
  contentType?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

let insecureAgent: Agent | null = null;
function getInsecureAgent(): Agent {
  if (!insecureAgent) {
    insecureAgent = new Agent({
      connect: { rejectUnauthorized: false },
      keepAliveTimeout: 5000,
    });
  }
  return insecureAgent;
}

export function closeHttpAgents(): void {
  if (insecureAgent) {
    void insecureAgent.close().catch(() => {});
    insecureAgent = null;
  }
}

const BLOCKED_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata',
  '[::ffff:169.254.169.254]',
  '::ffff:169.254.169.254',
  'fd00:ec2::254',
]);

export function assertSafeEndpoint(endpoint: string): URL {
  if (!endpoint || typeof endpoint !== 'string') {
    throw new Error('管理地址不能为空');
  }
  let url: URL;
  try {
    url = new URL(endpoint.trim());
  } catch {
    throw new Error('管理地址格式不正确');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('仅支持 http/https 协议的管理地址');
  }
  const host = url.hostname.toLowerCase();
  if (BLOCKED_HOSTS.has(host) || BLOCKED_HOSTS.has(host.replace(/^\[|\]$/g, ''))) {
    throw new Error('禁止访问云元数据地址（SSRF 防护）');
  }
  return url;
}

export function normalizeBaseUrl(endpoint: string): string {
  assertSafeEndpoint(endpoint);
  return endpoint.trim().replace(/\/+$/, '');
}

export function pick(obj: any, ...keys: string[]): any {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  }
  return undefined;
}

export function toNumber(v: unknown, fallback = 0): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

export function parseFrpResponseText(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, any>;
      if (typeof obj.code === 'number') {
        if ('msg' in obj) {
          if (obj.code !== 200) {
            const detail = typeof obj.msg === 'string' ? obj.msg : JSON.stringify(obj.msg);
            const err = new Error(`FRP 接口返回错误（code=${obj.code}）：${detail || '未知错误'}`) as Error & { status?: number };
            err.status = obj.code >= 400 && obj.code < 600 ? obj.code : 400;
            throw err;
          }
          if (typeof obj.msg === 'string') {
            const m = obj.msg.trim();
            if (m.startsWith('{') || m.startsWith('[')) {
              try {
                return JSON.parse(obj.msg);
              } catch {
                return obj.msg;
              }
            }
            if (m === '') return '';
            return obj.msg;
          }
          return obj.msg === undefined ? null : obj.msg;
        }
        if (obj.code !== 200) {
          const detail = obj.message || obj.error || JSON.stringify(obj);
          const err = new Error(`FRP 接口返回错误（code=${obj.code}）：${detail}`) as Error & { status?: number };
          err.status = obj.code >= 400 && obj.code < 600 ? obj.code : 400;
          throw err;
        }
      }
    }
    return parsed;
  } catch (err) {
    if (err instanceof SyntaxError) return text;
    throw err;
  }
}

export async function frpRequest(
  target: FrpHttpTarget,
  path: string,
  options: FrpRequestOptions = {},
): Promise<any> {
  const base = normalizeBaseUrl(target.endpoint);
  const url = path.startsWith('http://') || path.startsWith('https://') ? path : `${base}${path.startsWith('/') ? path : `/${path}`}`;
  assertSafeEndpoint(url);

  const timeoutMs = Math.min(30000, Math.max(300, options.timeoutMs ?? target.timeoutMs ?? 6000));
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`请求超时（${timeoutMs}ms）`));
  }, timeoutMs);
  timer.unref?.();

  const external = options.signal;
  const onExternalAbort = () => {
    controller.abort(external?.reason || new Error('请求已取消'));
  };
  if (external) {
    if (external.aborted) controller.abort(external.reason || new Error('请求已取消'));
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }

  const headers: Record<string, string> = {
    Accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
  };
  if ((target.username && target.username !== '') || (target.password && target.password !== '')) {
    const token = Buffer.from(`${target.username || ''}:${target.password || ''}`, 'utf8').toString('base64');
    headers.Authorization = `Basic ${token}`;
  }

  let body: string | undefined;
  if (options.body !== undefined && options.body !== null) {
    if (typeof options.body === 'string' && options.contentType?.startsWith('text/plain')) {
      body = options.body;
      headers['Content-Type'] = options.contentType;
    } else if (typeof options.body === 'string' && !options.contentType) {
      body = options.body;
      headers['Content-Type'] = 'text/plain; charset=utf-8';
    } else {
      body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
      headers['Content-Type'] = options.contentType || 'application/json; charset=utf-8';
    }
  } else if (options.contentType) {
    headers['Content-Type'] = options.contentType;
  }

  const method = (options.method || 'GET').toUpperCase();
  const fetchInit: Record<string, unknown> = {
    method,
    headers,
    redirect: 'manual',
    signal: controller.signal,
  };
  if (body !== undefined) fetchInit.body = body;

  if (target.tlsSkipVerify) {
    if ((process.versions as any).bun) {
      fetchInit.tls = { rejectUnauthorized: false };
    } else {
      fetchInit.dispatcher = getInsecureAgent();
    }
  }

  try {
    const res = await (globalThis.fetch as any)(url, fetchInit);
    const status = res.status;
    if (status >= 300 && status < 400) {
      const err = new Error(`管理端返回重定向（HTTP ${status}），已禁止跟随跳转`) as Error & { status?: number };
      err.status = status;
      throw err;
    }
    const text = await res.text();
    if (status === 401 || status === 403) {
      const err = new Error(`管理端认证失败（HTTP ${status}），请检查 webServer 用户名/密码`) as Error & { status?: number };
      err.status = status;
      throw err;
    }
    if (status < 200 || status >= 300) {
      const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 300);
      const err = new Error(`管理端接口 ${path} 返回 HTTP ${status}${snippet ? `：${snippet}` : ''}`) as Error & { status?: number };
      err.status = status;
      throw err;
    }
    return parseFrpResponseText(text);
  } catch (err: any) {
    if (timedOut) {
      const e = new Error(`连接超时（${timeoutMs}ms）：${base}`) as Error & { code?: string };
      e.code = 'ETIMEDOUT';
      throw e;
    }
    if (external?.aborted) {
      throw new Error('请求已取消');
    }
    if (err && typeof err.status === 'number') throw err;
    const cause = err?.cause?.message || err?.cause?.code;
    const msg = err?.message || String(err);
    const full = cause && !msg.includes(cause) ? `${msg}（${cause}）` : msg;
    throw new Error(`连接管理端失败：${full}`);
  } finally {
    clearTimeout(timer);
    if (external) external.removeEventListener('abort', onExternalAbort);
  }
}
