import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '../../shared/types';

const api = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  changePassword: vi.fn(),
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
  currentRole: 'admin' as Role,
}));

vi.mock('../api/client', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../api/client')>();
  return {
    ...orig,
    get: api.get,
    post: api.post,
    put: api.put,
    patch: api.patch,
  };
});

vi.mock('../context/AppContext', () => ({
  useAuth: () => ({
    user: { id: 'u1', username: 'admin', displayName: '管理员', role: api.currentRole },
    hasRole: (r: Role | Role[]) => {
      const rank: Record<Role, number> = { viewer: 1, operator: 2, admin: 3 };
      if (Array.isArray(r)) return r.includes(api.currentRole);
      return rank[api.currentRole] >= rank[r];
    },
  }),
  useToast: () => api.toast,
  useUI: () => ({ bumpNodesVersion: vi.fn() }),
  changePassword: api.changePassword,
}));

import { SettingsPage } from './SettingsPage';

const mockUsers = [
  { id: 'u1', username: 'admin', displayName: '管理员', role: 'admin', lastLoginAt: null },
  { id: 'u2', username: 'ops', displayName: '运维', role: 'operator', lastLoginAt: null },
];

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="location-search">{loc.search}</div>;
}

function renderPage(initialEntry = '/settings') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <LocationProbe />
      <Routes>
        <Route path="/settings" element={<SettingsPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  api.currentRole = 'admin';
  vi.clearAllMocks();
  api.get.mockImplementation((path: string) => {
    if (path === '/settings') {
      return Promise.resolve({ pollIntervalSec: 20, metricsRetentionHours: 48, allowSelfSigned: true, demoEnabled: true });
    }
    if (path === '/nodes') return Promise.resolve([]);
    if (path === '/users') return Promise.resolve(mockUsers);
    return Promise.resolve({});
  });
});

describe('SettingsPage tab categorization', () => {
  it('renders category tabs and shows general settings (collection + sandbox) by default', async () => {
    renderPage();

    expect(screen.getByRole('tab', { name: '基础设置' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: '接入指南' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '配置导入导出' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /账户与权限/ })).toBeInTheDocument();

    expect(screen.getByText('采集与存储策略')).toBeInTheDocument();
    expect(screen.getByText('演示沙箱管理')).toBeInTheDocument();
    expect(screen.queryByText('第三方 frp 接入指南')).toBeNull();
    expect(screen.queryByText('面板数据配置导入导出')).toBeNull();
    expect(screen.queryByText('账户安全与权限')).toBeNull();
    expect(screen.queryByText('用户与角色管理')).toBeNull();

    await waitFor(() => expect(screen.getByDisplayValue('20')).toBeInTheDocument());
    expect(screen.getByTestId('location-search').textContent).toBe('');
  });

  it('switches between tabs, syncs ?tab= URL param, and preserves unsaved form input', async () => {
    const user = userEvent.setup();
    renderPage();

    const intervalInput = await screen.findByDisplayValue('20');
    await user.clear(intervalInput);
    await user.type(intervalInput, '30');

    await user.click(screen.getByRole('tab', { name: '接入指南' }));
    expect(screen.getByText('第三方 frp 接入指南')).toBeInTheDocument();
    expect(screen.queryByText('采集与存储策略')).toBeNull();
    expect(screen.getByTestId('location-search').textContent).toContain('tab=guide');

    // Inner frps/frpc sub-tabs still work inside the guide tab
    await user.click(screen.getByRole('tab', { name: 'frpc 客户端' }));
    expect(screen.getByText('frpc.toml')).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: '配置导入导出' }));
    expect(screen.getByText('面板数据配置导入导出')).toBeInTheDocument();
    expect(screen.queryByText('第三方 frp 接入指南')).toBeNull();
    expect(screen.getByTestId('location-search').textContent).toContain('tab=data');

    await user.click(screen.getByRole('tab', { name: /账户与权限/ }));
    expect(screen.getByText('账户安全与权限')).toBeInTheDocument();
    expect(screen.getByText('用户与角色管理')).toBeInTheDocument();
    expect(screen.queryByText('面板数据配置导入导出')).toBeNull();
    expect(screen.getByTestId('location-search').textContent).toContain('tab=account');

    await user.click(screen.getByRole('tab', { name: '基础设置' }));
    expect(screen.getByTestId('location-search').textContent).toBe('');
    expect(await screen.findByDisplayValue('30')).toBeInTheDocument();
  });

  it('opens the tab specified by ?tab= in the URL and falls back to general for unknown values', () => {
    const { unmount } = renderPage('/settings?tab=data');
    expect(screen.getByRole('tab', { name: '配置导入导出' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('面板数据配置导入导出')).toBeInTheDocument();
    unmount();

    renderPage('/settings?tab=unknown');
    expect(screen.getByRole('tab', { name: '基础设置' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('采集与存储策略')).toBeInTheDocument();
  });

  it('hides user management from non-admin roles while keeping password change available', async () => {
    api.currentRole = 'viewer';
    renderPage('/settings?tab=account');

    expect(screen.getByText('账户安全与权限')).toBeInTheDocument();
    expect(screen.getByText('修改我的登录密码')).toBeInTheDocument();
    expect(screen.queryByText('用户与角色管理')).toBeNull();
    expect(api.get).not.toHaveBeenCalledWith('/users');
  });
});
