import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeDto } from '../../../shared/types';
import { ChannelCreateModal } from './ChannelCreateModal';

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

function makeNode(id: string, name: string, over: Partial<NodeDto> = {}): NodeDto {
  return {
    id,
    kind: 'frpc',
    clusterId: 'default-pool',
    clusterName: '默认资源池',
    name,
    endpoint: `http://${id}.example.com:7400`,
    username: 'admin',
    hasPassword: true,
    tlsSkipVerify: false,
    timeoutMs: 6000,
    serverAddr: 'frps.example.com',
    serverPort: 7000,
    clientId: '',
    upstreamNodeId: null,
    tags: [],
    isDemo: false,
    status: 'online',
    latencyMs: 10,
    version: '0.61.0',
    lastSeenAt: null,
    checkedAt: null,
    error: '',
    capabilities: { api: true, store: true, storeVisitor: true, ssh: false, configRead: true, configWrite: false, restart: false, clearOffline: false },
    summary: {},
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...over,
  } as unknown as NodeDto;
}

const nodes: NodeDto[] = [
  makeNode('p1', 'proxy-node'),
  makeNode('v1', 'visitor-1'),
  makeNode('v2', 'visitor-2'),
];
const TEST_SECRET_KEY = 'unit-test-key-001';

describe('ChannelCreateModal 拓扑新增通道', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.post.mockResolvedValue({ ok: true });
  });

  it('STCP 勾选 XTCP 辅助项后一次为 Proxy 端和多个 Visitor 端创建完整回退通道', async () => {
    const onClose = vi.fn();
    const onSaved = vi.fn();
    render(<ChannelCreateModal nodes={nodes} onClose={onClose} onSaved={onSaved} />);

    fireEvent.click(screen.getByRole('button', { name: /STCP/ }));
    fireEvent.click(screen.getByLabelText('同时创建 XTCP 打洞通道'));
    fireEvent.change(screen.getByLabelText('通道名称'), { target: { value: 'secret-ssh' } });
    fireEvent.change(screen.getByLabelText('Proxy 客户端'), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText('本地端口'), { target: { value: '22' } });
    fireEvent.change(screen.getByLabelText('预共享密钥'), { target: { value: TEST_SECRET_KEY } });
    fireEvent.click(screen.getByLabelText('选择 Visitor 客户端 visitor-1'));
    fireEvent.click(screen.getByLabelText('选择 Visitor 客户端 visitor-2'));
    fireEvent.change(screen.getByLabelText('Visitor 监听端口'), { target: { value: '14000' } });
    fireEvent.change(screen.getByLabelText('XTCP 回退超时'), { target: { value: '500' } });

    fireEvent.click(screen.getByRole('button', { name: /创建通道/ }));

    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(6));
    const calls = mocks.post.mock.calls.map(([path, body]) => [path, body]);
    expect(calls[0]).toEqual([
      '/nodes/p1/store/proxies',
      { proxy: { name: 'secret-ssh', type: 'stcp', stcp: { localIP: '127.0.0.1', localPort: 22, secretKey: TEST_SECRET_KEY } } },
    ]);
    expect(calls[1]).toEqual([
      '/nodes/p1/store/proxies',
      { proxy: { name: 'secret-ssh-xtcp', type: 'xtcp', xtcp: { localIP: '127.0.0.1', localPort: 22, secretKey: TEST_SECRET_KEY } } },
    ]);
    expect(calls[2]).toEqual([
      '/nodes/v1/store/visitors',
      {
        visitor: {
          name: 'secret-ssh-stcp-visitor',
          type: 'stcp',
          stcp: { serverName: 'secret-ssh', secretKey: TEST_SECRET_KEY, bindAddr: '127.0.0.1', bindPort: -1 },
        },
      },
    ]);
    expect(calls[3]).toEqual([
      '/nodes/v1/store/visitors',
      {
        visitor: {
          name: 'secret-ssh-xtcp-visitor',
          type: 'xtcp',
          xtcp: {
            serverName: 'secret-ssh-xtcp',
            secretKey: TEST_SECRET_KEY,
            bindAddr: '127.0.0.1',
            bindPort: 14000,
            protocol: 'quic',
            fallbackTimeoutMs: 500,
            fallbackTo: 'secret-ssh-stcp-visitor',
          },
        },
      },
    ]);
    expect(calls[4][0]).toBe('/nodes/v2/store/visitors');
    expect(calls[5][0]).toBe('/nodes/v2/store/visitors');
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(mocks.bumpNodesVersion).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mocks.toastSuccess).toHaveBeenCalledWith('通道已创建', expect.stringContaining('共 6 项配置'));
  });

  it('常规 TCP 通道只创建单个 Proxy，Store 不可用时自动回退写入 frpc.toml', async () => {
    const tcpNodes = [
      makeNode('p1', 'proxy-node'),
      makeNode('p2', 'config-node', {
        capabilities: { api: true, store: false, storeVisitor: false, ssh: true, configRead: true, configWrite: true, restart: true, clearOffline: false },
      }),
    ];
    mocks.post.mockRejectedValueOnce(Object.assign(new Error('Store 未开启或代理不存在（需确认 frpc 已配置 store.path）'), { status: 422 }));
    const onClose = vi.fn();
    render(<ChannelCreateModal nodes={tcpNodes} onClose={onClose} />);

    fireEvent.change(screen.getByLabelText('通道名称'), { target: { value: 'ssh-tcp' } });
    fireEvent.change(screen.getByLabelText('Proxy 客户端'), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText('本地端口'), { target: { value: '22' } });
    fireEvent.change(screen.getByLabelText('远端端口'), { target: { value: '20022' } });
    fireEvent.click(screen.getByRole('button', { name: /创建通道/ }));

    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(2));
    expect(mocks.post.mock.calls[0]).toEqual([
      '/nodes/p1/store/proxies',
      { proxy: { name: 'ssh-tcp', type: 'tcp', tcp: { localIP: '127.0.0.1', localPort: 22, remotePort: 20022 } } },
    ]);
    expect(mocks.post.mock.calls[1]).toEqual([
      '/nodes/p1/config/proxies',
      {
        proxy: { name: 'ssh-tcp', type: 'tcp', tcp: { localIP: '127.0.0.1', localPort: 22, remotePort: 20022 } },
        reload: true,
      },
    ]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
