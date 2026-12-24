import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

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

export interface ApiEnvelope<T = unknown> {
  status: number;
  headers: Record<string, string>;
  body: T;
}

/** Tauri 2 WebView exposes window.__TAURI_INTERNALS__. Plain browsers use legacy HTTP fallback. */
export function isTauriRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as Record<string, unknown>;
  return Boolean(w.__TAURI_INTERNALS__ || w.__TAURI__);
}

function buildRequestParts(path: string, options: ApiOptions) {
  const { method = 'GET', body, query, headers = {} } = options;
  const rawPath = path || '/';
  const qIdx = rawPath.indexOf('?');
  let rawBase = qIdx >= 0 ? rawPath.slice(0, qIdx) : rawPath;
  const inlineQuery = qIdx >= 0 ? rawPath.slice(qIdx + 1) : '';
  if (rawBase.startsWith('/api/v1')) rawBase = rawBase.slice('/api/v1'.length) || '/';
  if (!rawBase.startsWith('/')) rawBase = `/${rawBase}`;

  const queryRecord: Record<string, string> = {};
  if (inlineQuery) {
    const sp = new URLSearchParams(inlineQuery);
    sp.forEach((v, k) => {
      queryRecord[k] = v;
    });
  }
  if (query) {
    Object.entries(query).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') queryRecord[k] = String(v);
    });
  }

  const upperMethod = method.toUpperCase();
  const finalHeaders: Record<string, string> = { ...headers };
  let payloadBody: unknown = null;
  let contentType: string | null = null;

  if (body !== undefined && body !== null) {
    if (typeof body === 'string') {
      payloadBody = body;
      contentType =
        finalHeaders['Content-Type'] ||
        finalHeaders['content-type'] ||
        'text/plain; charset=utf-8';
    } else if (body instanceof ArrayBuffer) {
      const bytes = new Uint8Array(body);
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      payloadBody = btoa(binary);
      contentType = finalHeaders['Content-Type'] || finalHeaders['content-type'] || 'application/octet-stream';
    } else {
      payloadBody = body;
      contentType = finalHeaders['Content-Type'] || finalHeaders['content-type'] || 'application/json';
    }
  }

  return {
    method: upperMethod,
    path: rawBase,
    query: queryRecord,
    body: payloadBody,
    contentType,
  };
}

function handleUnauthorized(path: string, status: number) {
  if (status === 401 && !path.includes('/auth/login') && !path.includes('/auth/me')) {
    window.dispatchEvent(new CustomEvent('frp:unauthorized'));
  }
}

async function httpApiResponse<T>(path: string, options: ApiOptions): Promise<ApiEnvelope<T>> {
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

  if (res.status === 204) return { status: 204, headers: {}, body: undefined as T };

  const headersObj: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    headersObj[k.toLowerCase()] = v;
  });

  const contentType = res.headers.get('content-type') || '';
  let data: unknown = null;
  if (contentType.includes('application/json')) {
    try {
      data = await res.json();
    } catch {
      data = null;
    }
  } else {
    data = await res.text();
  }

  if (!res.ok) {
    const serverMsg =
      data && typeof data === 'object' && 'error' in (data as Record<string, unknown>) && typeof (data as Record<string, unknown>).error === 'string'
        ? ((data as Record<string, unknown>).error as string)
        : typeof data === 'string' && data.trim().length > 0 && data.length < 300
          ? data
          : res.statusText || `HTTP ${res.status}`;
    handleUnauthorized(path, res.status);
    throw new ApiError(serverMsg, res.status, data);
  }

  return { status: res.status, headers: headersObj, body: data as T };
}

export async function apiResponse<T = unknown>(path: string, options: ApiOptions = {}): Promise<ApiEnvelope<T>> {
  if (!isTauriRuntime()) {
    return httpApiResponse<T>(path, options);
  }

  const request = buildRequestParts(path, options);
  let res: ApiEnvelope<unknown>;
  try {
    res = await invoke<ApiEnvelope<unknown>>('core_request', { request });
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') throw err;
    if (err && typeof err === 'object' && 'status' in (err as Record<string, unknown>)) {
      const rec = err as Record<string, unknown>;
      const status = Number(rec.status || 500);
      const msg = typeof rec.message === 'string' && rec.message ? rec.message : `核心调用失败（HTTP ${status}）`;
      throw new ApiError(msg, status, err);
    }
    throw new ApiError('无法连接到桌面核心服务，请重启应用后重试', 0, null);
  }

  const status = Number(res.status || 0);
  const data = status === 204 ? undefined : res.body;

  if (!(status >= 200 && status < 300)) {
    const serverMsg =
      data && typeof data === 'object' && 'error' in (data as Record<string, unknown>) && typeof (data as Record<string, unknown>).error === 'string'
        ? ((data as Record<string, unknown>).error as string)
        : typeof data === 'string' && data.trim().length > 0 && data.length < 300
          ? data
          : `HTTP ${status}`;
    handleUnauthorized(path, status);
    throw new ApiError(serverMsg, status, data);
  }

  return { status, headers: res.headers || {}, body: data as T };
}

export async function api<T = unknown>(path: string, options: ApiOptions = {}): Promise<T> {
  const res = await apiResponse<T>(path, options);
  return res.body;
}

export const get = <T = unknown>(path: string, query?: Record<string, string | number | boolean | null | undefined>) =>
  api<T>(path, { method: 'GET', query });
export const post = <T = unknown>(path: string, body?: unknown, query?: Record<string, string | number | boolean | null | undefined>) =>
  api<T>(path, { method: 'POST', body, query });
export const put = <T = unknown>(path: string, body?: unknown) => api<T>(path, { method: 'PUT', body });
export const patch = <T = unknown>(path: string, body?: unknown) => api<T>(path, { method: 'PATCH', body });
export const del = <T = unknown>(path: string) => api<T>(path, { method: 'DELETE' });

// ---------------- Realtime events (Tauri events or SSE in browser mode) ----------------

type EventListenerFn = (type: string) => void;
type StatusListenerFn = (status: 'online' | 'connecting') => void;

const eventListeners = new Set<EventListenerFn>();
const statusListeners = new Set<StatusListenerFn>();
let sharedStatus: 'online' | 'connecting' = 'connecting';
let activeUnlisten: UnlistenFn | null = null;
let listenInFlight = false;
let generation = 0;
let retryTimer: number | null = null;
let sharedSource: EventSource | null = null;

function setSseStatus(status: 'online' | 'connecting') {
  if (sharedStatus === status) return;
  sharedStatus = status;
  statusListeners.forEach((fn) => fn(status));
  window.dispatchEvent(new CustomEvent('frp:sse-status', { detail: status }));
}

function clearRetryTimer() {
  if (retryTimer !== null) {
    window.clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function cleanupActiveListener() {
  if (activeUnlisten) {
    try {
      activeUnlisten();
    } catch {
      // ignore
    }
    activeUnlisten = null;
  }
  if (sharedSource) {
    sharedSource.close();
    sharedSource = null;
  }
}

function scheduleRetry() {
  clearRetryTimer();
  if (eventListeners.size === 0) return;
  retryTimer = window.setTimeout(() => {
    retryTimer = null;
    ensureSource();
  }, 4000);
}

function ensureHttpSource() {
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
        if (data && typeof data.type === 'string') eventListeners.forEach((fn) => fn(data.type!));
      } catch {
        // ignore heartbeat
      }
    };
    es.onerror = () => {
      setSseStatus('connecting');
      if (es.readyState === EventSource.CLOSED) {
        es.close();
        if (sharedSource === es) sharedSource = null;
        scheduleRetry();
      }
    };
  } catch {
    setSseStatus('connecting');
    scheduleRetry();
  }
}

function ensureSource() {
  if (!isTauriRuntime()) {
    ensureHttpSource();
    return;
  }
  if (eventListeners.size === 0 || listenInFlight || activeUnlisten) return;
  listenInFlight = true;
  setSseStatus('connecting');
  const gen = ++generation;

  listen<{ type?: string }>('frp:event', (ev) => {
    const kind = ev.payload?.type;
    if (typeof kind === 'string') eventListeners.forEach((fn) => fn(kind));
  })
    .then(async (unlisten) => {
      listenInFlight = false;
      if (gen !== generation || eventListeners.size === 0) {
        try { unlisten(); } catch {}
        return;
      }
      activeUnlisten = unlisten;
      try {
        await invoke<ApiEnvelope>('core_request', {
          request: { method: 'GET', path: '/api/healthz', query: {}, body: null, contentType: null },
        });
        if (activeUnlisten === unlisten) setSseStatus('online');
      } catch {
        if (activeUnlisten === unlisten) setSseStatus('connecting');
      }
    })
    .catch(() => {
      listenInFlight = false;
      setSseStatus('connecting');
      scheduleRetry();
    });
}

function teardownSourceIfIdle() {
  if (eventListeners.size !== 0) return;
  generation += 1;
  listenInFlight = false;
  clearRetryTimer();
  cleanupActiveListener();
  setSseStatus('connecting');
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
