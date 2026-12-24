import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: mocks.listen }));

async function loadClient() {
  vi.resetModules();
  return import('./client');
}

beforeEach(() => {
  mocks.invoke.mockReset();
  mocks.listen.mockReset();
});

describe('api client over Tauri IPC', () => {
  it('normalizes /api/v1 paths, query params and JSON bodies', async () => {
    mocks.invoke.mockResolvedValueOnce({ status: 200, headers: {}, body: [{ id: 'n1' }] });
    const { api } = await loadClient();
    const res = await api('/api/v1/nodes?kind=frps', {
      method: 'POST',
      body: { name: '节点A', tags: ['a'] },
      query: { status: 'online', empty: '', nil: null },
    });
    expect(res).toEqual([{ id: 'n1' }]);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    const [cmd, args] = mocks.invoke.mock.calls[0];
    expect(cmd).toBe('core_request');
    expect(args.request.path).toBe('/nodes');
    expect(args.request.query).toEqual({ kind: 'frps', status: 'online' });
    expect(args.request.method).toBe('POST');
    expect(args.request.body).toEqual({ name: '节点A', tags: ['a'] });
    expect(args.request.contentType).toBe('application/json');
  });

  it('passes raw string bodies with text content type and handles 204', async () => {
    mocks.invoke.mockResolvedValueOnce({ status: 204, headers: {}, body: null });
    const { api } = await loadClient();
    const res = await api('/nodes/n1/config', { method: 'PUT', body: 'bindPort = 7000\n' });
    expect(res).toBeUndefined();
    expect(mocks.invoke.mock.calls[0][1].request.body).toBe('bindPort = 7000\n');
    expect(mocks.invoke.mock.calls[0][1].request.contentType).toContain('text/plain');
  });

  it('constructs ApiError with payload and dispatches unauthorized except for login/me', async () => {
    mocks.invoke
      .mockResolvedValueOnce({ status: 401, headers: {}, body: { error: '请先登录' } })
      .mockResolvedValueOnce({ status: 401, headers: {}, body: { error: '用户名或密码错误' } })
      .mockResolvedValueOnce({ status: 400, headers: {}, body: { error: '预检失败', preflight: { eligible: 0 } } });
    const { api, ApiError } = await loadClient();
    const unauthSpy = vi.fn();
    window.addEventListener('frp:unauthorized', unauthSpy);

    await expect(api('/nodes')).rejects.toBeInstanceOf(ApiError);
    expect(unauthSpy).toHaveBeenCalledTimes(1);

    await expect(api('/auth/login', { method: 'POST', body: {} })).rejects.toMatchObject({ status: 401, message: '用户名或密码错误' });
    expect(unauthSpy).toHaveBeenCalledTimes(1);

    await expect(api('/batch/jobs', { method: 'POST', body: {} })).rejects.toMatchObject({
      status: 400,
      message: '预检失败',
      data: { error: '预检失败', preflight: { eligible: 0 } },
    });
    window.removeEventListener('frp:unauthorized', unauthSpy);
  });

  it('wraps invoke rejections into ApiError', async () => {
    mocks.invoke.mockRejectedValueOnce(new Error('bridge gone'));
    const { api, ApiError } = await loadClient();
    await expect(api('/nodes')).rejects.toBeInstanceOf(ApiError);
  });

  it('falls back to HTTP fetch when not running inside Tauri WebView', async () => {
    const w = window as unknown as Record<string, unknown>;
    const saved = w.__TAURI_INTERNALS__;
    delete w.__TAURI_INTERNALS__;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ user: { id: 'u1', username: 'admin', role: 'admin' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }),
    );
    try {
      const { api } = await loadClient();
      const res = await api<{ user: { username: string } }>('/auth/me');
      expect(res.user.username).toBe('admin');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0][0])).toBe('/api/v1/auth/me');
      expect(mocks.invoke).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      w.__TAURI_INTERNALS__ = saved;
    }
  });
});

describe('native event subscription', () => {
  it('delivers events, reports online after health check, and unlistens when last subscriber leaves', async () => {
    let captured: ((ev: { payload: { type: string } }) => void) | undefined;
    const unlisten = vi.fn();
    mocks.listen.mockImplementationOnce(async (_channel, cb) => {
      captured = cb as typeof captured;
      return unlisten;
    });
    mocks.invoke.mockResolvedValueOnce({ status: 200, headers: {}, body: { ok: true } });

    const { subscribeEvents, getSseStatus } = await loadClient();
    const events: string[] = [];
    const statuses: string[] = [];
    const unsub = subscribeEvents((t) => events.push(t), (s) => statuses.push(s));

    await vi.waitFor(() => expect(getSseStatus()).toBe('online'));
    captured?.({ payload: { type: 'nodes' } });
    expect(events).toEqual(['nodes']);
    expect(statuses).toContain('online');

    unsub();
    expect(unlisten).toHaveBeenCalledTimes(1);
    expect(getSseStatus()).toBe('connecting');
  });

  it('unsubscribes immediately if listener unsubscribes before listen promise resolves', async () => {
    let resolveListen: ((fn: () => void) => void) | undefined;
    const unlisten = vi.fn();
    mocks.listen.mockImplementationOnce(
      () =>
        new Promise<() => void>((resolve) => {
          resolveListen = resolve;
        }),
    );
    const { subscribeEvents } = await loadClient();
    const unsub = subscribeEvents(() => {});
    unsub();
    resolveListen?.(unlisten);
    await vi.waitFor(() => expect(unlisten).toHaveBeenCalledTimes(1));
  });
});
