import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ManualAdoptModal } from './ManualAdoptModal';

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  bumpNodesVersion: vi.fn(),
}));

vi.mock('../../api/client', () => ({
  post: mocks.post,
}));

vi.mock('../../context/AppContext', () => ({
  useToast: () => ({
    success: mocks.toastSuccess,
    error: mocks.toastError,
    warning: vi.fn(),
    info: vi.fn(),
  }),
  useUI: () => ({ bumpNodesVersion: mocks.bumpNodesVersion }),
}));

describe('ManualAdoptModal 手动纳管弹窗', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('仅展示地址、用户名、密码三个输入，并带入拓扑上下文保存', async () => {
    mocks.post.mockResolvedValue({ id: 'n1', name: 'macmini' });
    const onClose = vi.fn();
    const onDone = vi.fn();
    render(
      <ManualAdoptModal
        initial={{
          kind: 'frpc',
          name: 'macmini',
          clusterId: 'default-pool',
          endpoint: 'http://10.0.1.21:7400',
          serverAddr: 'frps.example.com',
          serverPort: 7000,
          upstreamNodeId: 'f1',
          tags: ['拓扑发现'],
        }}
        onClose={onClose}
        onDone={onDone}
      />,
    );

    expect(screen.getByLabelText('管理端地址')).toHaveValue('http://10.0.1.21:7400');
    expect(screen.getByLabelText('用户名')).toHaveValue('admin');
    expect(screen.getByLabelText('密码')).toHaveValue('');
    expect(document.querySelectorAll('input')).toHaveLength(3);

    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'secret' } });
    fireEvent.click(screen.getByRole('button', { name: /^纳管$/ }));

    await waitFor(() =>
      expect(mocks.post).toHaveBeenCalledWith('/nodes', {
        kind: 'frpc',
        name: 'macmini',
        endpoint: 'http://10.0.1.21:7400',
        username: 'admin',
        password: 'secret',
        tlsSkipVerify: false,
        timeoutMs: 6000,
        tags: ['拓扑发现'],
        clusterId: 'default-pool',
        serverAddr: 'frps.example.com',
        serverPort: 7000,
        upstreamNodeId: 'f1',
      }),
    );
    expect(onDone).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('无上下文时自动探测管理端类型后纳管', async () => {
    mocks.post
      .mockResolvedValueOnce({ ok: false, message: 'frpc 不可用' })
      .mockResolvedValueOnce({ ok: true, message: '连接成功' })
      .mockResolvedValueOnce({ id: 'n2', name: 'frps-1' });
    render(<ManualAdoptModal onClose={vi.fn()} />);

    fireEvent.change(screen.getByLabelText('管理端地址'), { target: { value: '10.0.1.10:7500' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'pwd' } });
    fireEvent.click(screen.getByRole('button', { name: /^纳管$/ }));

    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(3));
    expect(mocks.post.mock.calls[0][0]).toBe('/nodes/test');
    expect(mocks.post.mock.calls[1][1]).toMatchObject({ kind: 'frps', endpoint: 'http://10.0.1.10:7500' });
    expect(mocks.post.mock.calls[2]).toEqual([
      '/nodes',
      expect.objectContaining({ kind: 'frps', endpoint: 'http://10.0.1.10:7500', username: 'admin' }),
    ]);
  });
});
