export interface ApiOptions {
  method?: string;
  body?: unknown;
  query?: Record<string, string | number | boolean | null | undefined>;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export class ApiError extends Error {
  status: number;
  data: unknown;
  constructor(message: string, status: number, data?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

export async function api<T = unknown>(path: string, options: ApiOptions = {}): Promise<T> {
  const { method = 'GET', body, query, headers = {}, signal } = options;
  let url = path.startsWith('/api') ? path : `/api/v1${path.startsWith('/') ? path : `/${path}`}`;
  if (query) {
    const qs = new URLSearchParams();
    Object.entries(query).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    });
    const str = qs.toString();
    if (str) url += (url.includes('?') ? '&' : '?') + str;
  }

  const upperMethod = method.toUpperCase();
  const finalHeaders: Record<string, string> = { ...headers };
  if (upperMethod !== 'GET' && upperMethod !== 'HEAD') {
    finalHeaders['X-Requested-With'] = 'XMLHttpRequest';
  }

  let payload: BodyInit | undefined;
  if (body !== undefined && body !== null) {
    if (typeof body === 'string') {
      payload = body;
      if (!finalHeaders['Content-Type']) finalHeaders['Content-Type'] = 'text/plain; charset=utf-8';
    } else if (body instanceof Blob || body instanceof FormData || body instanceof URLSearchParams || body instanceof ArrayBuffer) {
      payload = body as BodyInit;
    } else {
      payload = JSON.stringify(body);
      if (!finalHeaders['Content-Type']) finalHeaders['Content-Type'] = 'application/json';
    }
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method: upperMethod,
      credentials: 'include',
      headers: finalHeaders,
      body: payload,
      signal,
    });
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') throw err;
    throw new ApiError('无法连接到控制面服务，请检查网络或后端服务状态', 0, null);
  }

  if (res.status === 204) return undefined as T;

  const contentType = res.headers.get('content-type') || '';
  let data: unknown = null;
  if (contentType.includes('application/json')) {
    try {
      data = await res.json();
    } catch {
      data = null;
    }
  } else {
    const text = await res.text();
    data = text;
  }

  if (!res.ok) {
    const serverMsg =
      data && typeof data === 'object' && 'error' in (data as Record<string, unknown>) && typeof (data as Record<string, unknown>).error === 'string'
        ? ((data as Record<string, unknown>).error as string)
        : typeof data === 'string' && data.trim().length > 0 && data.length < 300
          ? data
          : res.statusText || `HTTP ${res.status}`;
    if (res.status === 401 && !path.includes('/auth/login') && !path.includes('/auth/me')) {
      window.dispatchEvent(new CustomEvent('frp:unauthorized'));
    }
    throw new ApiError(serverMsg, res.status, data);
  }

  return data as T;
}

export const get = <T = unknown>(path: string, query?: Record<string, string | number | boolean | null | undefined>) =>
  api<T>(path, { method: 'GET', query });
export const post = <T = unknown>(path: string, body?: unknown, query?: Record<string, string | number | boolean | null | undefined>) =>
  api<T>(path, { method: 'POST', body, query });
export const put = <T = unknown>(path: string, body?: unknown) => api<T>(path, { method: 'PUT', body });
export const patch = <T = unknown>(path: string, body?: unknown) => api<T>(path, { method: 'PATCH', body });
export const del = <T = unknown>(path: string) => api<T>(path, { method: 'DELETE' });

type EventListenerFn = (type: string) => void;
type StatusListenerFn = (status: 'online' | 'connecting') => void;

const eventListeners = new Set<EventListenerFn>();
const statusListeners = new Set<StatusListenerFn>();
let sharedSource: EventSource | null = null;
let sharedStatus: 'online' | 'connecting' = 'connecting';
let retryTimer: number | null = null;

function setSseStatus(status: 'online' | 'connecting') {
  if (sharedStatus === status) return;
  sharedStatus = status;
  statusListeners.forEach((fn) => fn(status));
  window.dispatchEvent(new CustomEvent('frp:sse-status', { detail: status }));
}

function ensureSource() {
  if (sharedSource || typeof EventSource === 'undefined') return;
  setSseStatus('connecting');
  try {
    const es = new EventSource('/api/v1/events', { withCredentials: true });
    sharedSource = es;
    es.onopen = () => setSseStatus('online');
    es.onmessage = (ev) => {
      setSseStatus('online');
      try {
        const data = JSON.parse(ev.data) as { type?: string };
        if (data && typeof data.type === 'string') {
          eventListeners.forEach((fn) => fn(data.type as string));
        }
      } catch {
        // ignore heartbeat / non-JSON frames
      }
    };
    es.onerror = () => {
      setSseStatus('connecting');
      // Native EventSource reconnects automatically; recreate if CLOSED.
      if (es.readyState === EventSource.CLOSED) {
        es.close();
        if (sharedSource === es) sharedSource = null;
        if (eventListeners.size > 0 && retryTimer === null) {
          retryTimer = window.setTimeout(() => {
            retryTimer = null;
            ensureSource();
          }, 4000);
        }
      }
    };
  } catch {
    setSseStatus('connecting');
  }
}

function teardownSourceIfIdle() {
  if (eventListeners.size === 0) {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (sharedSource) {
      sharedSource.close();
      sharedSource = null;
    }
    setSseStatus('connecting');
  }
}

export function subscribeEvents(onEvent: (type: string) => void, onStatus?: (status: 'online' | 'connecting') => void): () => void {
  eventListeners.add(onEvent);
  if (onStatus) {
    statusListeners.add(onStatus);
    onStatus(sharedStatus);
  }
  ensureSource();
  return () => {
    eventListeners.delete(onEvent);
    if (onStatus) statusListeners.delete(onStatus);
    teardownSourceIfIdle();
  };
}

export function getSseStatus(): 'online' | 'connecting' {
  return sharedStatus;
}

export function connectEvents(onEvent: (type: string) => void): () => void {
  return subscribeEvents(onEvent);
}

export function debounce<A extends unknown[]>(fn: (...args: A) => void, wait: number) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const wrapped = (...args: A) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, wait);
  };
  wrapped.cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  return wrapped;
}
