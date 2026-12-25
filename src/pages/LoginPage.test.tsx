import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LoginPage } from './LoginPage';
import { readRememberedLogin, writeRememberedLogin } from '../utils/rememberedLogin';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  login: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('../context/AppContext', () => ({
  useAuth: () => ({ login: mocks.login }),
}));

describe('LoginPage dynamic initial credential', () => {
  beforeEach(() => {
    window.localStorage.clear();
    mocks.invoke.mockReset();
    mocks.invoke.mockResolvedValue({
      state: 'ready',
      targetDir: '/tmp/frp',
      targetDbPath: '/tmp/frp/frpmesh.db',
      legacyCandidates: [],
      defaultUsername: 'admin',
      initialAdminCredential: null,
    });
    mocks.login.mockReset();
    mocks.login.mockResolvedValue(undefined);
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  });

  it('shows generated initial credential and fills the form without any hardcoded password', async () => {
    const generated = 'Kp7wQm2vRx9sTz4nHb8c';
    mocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === 'bootstrap_status') {
        return Promise.resolve({
          state: 'ready',
          targetDir: 'C:/data/frp',
          targetDbPath: 'C:/data/frp/frpmesh.db',
          legacyCandidates: [],
          defaultUsername: 'admin',
          initialAdminCredential: { username: 'admin', password: generated },
        });
      }
      return Promise.resolve(undefined);
    });

    render(<LoginPage />);

    await waitFor(() => {
      expect(screen.getByText('首次初始化生成的管理员凭据')).toBeInTheDocument();
    });
    expect(screen.getByText(generated)).toBeInTheDocument();
    expect(screen.queryByText('填入默认账号')).toBeNull();
    expect(screen.queryByText('admin123')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: '填入初始账号' }));

    const userInput = document.querySelector<HTMLInputElement>('#login-username')!;
    const pwInput = document.querySelector<HTMLInputElement>('#login-password')!;
    expect(userInput.value).toBe('admin');
    expect(pwInput.value).toBe(generated);

    await userEvent.click(document.querySelector<HTMLButtonElement>('.login-submit-btn')!);
    await waitFor(() => expect(mocks.login).toHaveBeenCalledWith('admin', generated));
  });

  it('renders no static credentials when no initial credential is available', async () => {
    mocks.invoke.mockResolvedValue({
      state: 'ready',
      targetDir: '/var/lib/frp',
      targetDbPath: '/var/lib/frp/frpmesh.db',
      legacyCandidates: [],
      defaultUsername: 'admin',
      initialAdminCredential: null,
    });

    render(<LoginPage />);

    await waitFor(() => {
      const cred = mocks.invoke.mock.calls[0];
      expect(cred[0]).toBe('bootstrap_status');
    });
    expect(screen.queryByText('填入默认账号')).toBeNull();
    expect(screen.queryByText('admin123')).toBeNull();
    expect(screen.queryByRole('button', { name: '填入初始账号' })).toBeNull();
    expect(screen.getByText(/initial-admin-password\.txt/)).toBeInTheDocument();
  });

  it('does not invoke desktop IPC in non-Tauri browser mode', () => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    render(<LoginPage />);
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(screen.queryByText('填入默认账号')).toBeNull();
  });

  it('remembers credentials only after successful login when checkbox is checked and pre-fills on next mount', async () => {
    const view = render(<LoginPage />);
    const userInput = document.querySelector<HTMLInputElement>('#login-username')!;
    const pwInput = document.querySelector<HTMLInputElement>('#login-password')!;
    const rememberBox = screen.getByRole('checkbox', { name: /记住密码/ }) as HTMLInputElement;

    expect(rememberBox.checked).toBe(false);
    await userEvent.type(userInput, 'admin');
    await userEvent.type(pwInput, 'MyOwnPass999');

    // Failed login must not save credentials.
    mocks.login.mockRejectedValueOnce(new Error('bad credentials'));
    await userEvent.click(rememberBox);
    expect(rememberBox.checked).toBe(true);
    await userEvent.click(document.querySelector<HTMLButtonElement>('.login-submit-btn')!);
    await waitFor(() => expect(mocks.login).toHaveBeenCalledTimes(1));
    expect(readRememberedLogin()).toBeNull();

    // Successful login saves credentials.
    await userEvent.click(document.querySelector<HTMLButtonElement>('.login-submit-btn')!);
    await waitFor(() => expect(mocks.login).toHaveBeenCalledTimes(2));
    expect(readRememberedLogin()).toEqual({ username: 'admin', password: 'MyOwnPass999' });

    // Remount simulates reopening the app.
    view.unmount();
    render(<LoginPage />);
    const userInput2 = document.querySelector<HTMLInputElement>('#login-username')!;
    const pwInput2 = document.querySelector<HTMLInputElement>('#login-password')!;
    expect(userInput2.value).toBe('admin');
    expect(pwInput2.value).toBe('MyOwnPass999');
    expect((screen.getByRole('checkbox', { name: /记住密码/ }) as HTMLInputElement).checked).toBe(true);
  });

  it('unchecking remember password clears previously saved credentials after login', async () => {
    writeRememberedLogin({ username: 'admin', password: 'OldSavedPass1' });
    render(<LoginPage />);

    const rememberBox = screen.getByRole('checkbox', { name: /记住密码/ }) as HTMLInputElement;
    expect(rememberBox.checked).toBe(true);
    await userEvent.click(rememberBox);
    expect(rememberBox.checked).toBe(false);

    await userEvent.click(document.querySelector<HTMLButtonElement>('.login-submit-btn')!);
    await waitFor(() => expect(mocks.login).toHaveBeenCalledWith('admin', 'OldSavedPass1'));
    expect(readRememberedLogin()).toBeNull();
  });
});
