import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BootstrapStatus } from './api/bootstrap';
import App from './App';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: mocks.listen }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function readyStatus(): BootstrapStatus {
  return {
    state: 'ready',
    targetDir: 'D:/frp-data',
    targetDbPath: 'D:/frp-data/frpmesh.db',
    legacyCandidates: [],
    defaultUsername: 'admin',
  };
}

describe('App entry loading screen', () => {
  beforeEach(() => {
    mocks.invoke.mockReset();
    mocks.listen.mockReset();
    mocks.listen.mockResolvedValue(() => {});
  });

  it('keeps the boot screen visible while core status is pending and for a minimum duration, then reaches login', async () => {
    const pendingStatus = deferred<BootstrapStatus>();
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'bootstrap_status') return pendingStatus.promise;
      if (cmd === 'core_request') {
        return { status: 401, headers: {}, body: { error: '请先登录' } };
      }
      return { status: 200, headers: {}, body: {} };
    });

    render(<App />);

    const splash = screen.getByTestId('brand-boot-screen');
    expect(splash).toHaveAttribute('role', 'status');
    expect(splash).toHaveTextContent('正在启动，请稍候…');
    expect(mocks.invoke).toHaveBeenCalledWith('bootstrap_status');

    pendingStatus.resolve(readyStatus());
    await new Promise((r) => setTimeout(r, 100));
    expect(screen.getByTestId('brand-boot-screen')).toBeInTheDocument();

    await waitFor(
      () => expect(screen.getByRole('heading', { name: '登录控制台' })).toBeInTheDocument(),
      { timeout: 2000 },
    );
    expect(screen.queryByTestId('brand-boot-screen')).not.toBeInTheDocument();
  });

  it('routes uninitialized desktops to the bootstrap page instead of login', async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'bootstrap_status') {
        return { ...readyStatus(), state: 'bootstrap' };
      }
      return { status: 200, headers: {}, body: {} };
    });

    render(<App />);
    expect(screen.getByTestId('brand-boot-screen')).toBeInTheDocument();

    await waitFor(
      () => expect(screen.getByRole('heading', { name: '初始化本地数据' })).toBeInTheDocument(),
      { timeout: 2000 },
    );
    expect(mocks.invoke).not.toHaveBeenCalledWith('core_request', expect.anything());
  });
});
