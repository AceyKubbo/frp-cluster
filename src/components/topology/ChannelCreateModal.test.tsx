import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeDto } from '../../../shared/types';
import { ChannelCreateModal } from './ChannelCreateModal';

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  bumpNodesVersion: vi.fn(),
  openNodeForm: vi.fn(),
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
  useUI: () => ({ bumpNodesVersion: mocks.bumpNodesVersion, openNodeForm: mocks.openNodeForm }),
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

    fireEvent.change(screen.getByLabelText('访客客户端 1'), { target: { value: 'v1' } });
    fireEvent.change(screen.getByLabelText('访客监听端口 1'), { target: { value: '14000' } });
    fireEvent.click(screen.getByRole('button', { name: '添加访客端' }));
    fireEvent.change(screen.getByLabelText('访客客户端 2'), { target: { value: 'v2' } });
    fireEvent.change(screen.getByLabelText('访客监听端口 2'), { target: { value: '14000' } });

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

  it('代理端与访客端分区清晰，提供显式添加访客端入口，高级项与配置明细默认折叠', () => {
    render(<ChannelCreateModal nodes={nodes} onClose={vi.fn()} />);

    const tcpProxy = screen.getByRole('region', { name: '代理端' });
    expect(screen.getByText('服务提供方', { exact: false })).toBeInTheDocument();
    expect(within(tcpProxy).getByLabelText('Proxy 客户端')).toBeInTheDocument();
    expect(within(tcpProxy).getByLabelText('远端端口')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '访客端' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'STCP' }));

    const proxyCard = screen.getByRole('region', { name: '代理端' });
    const visitorCard = screen.getByRole('region', { name: '访客端' });
    expect(proxyCard.parentElement).toBe(visitorCard.parentElement);
    expect(proxyCard.parentElement).toHaveClass('channel-role-layout', 'has-visitor');
    expect(Boolean(proxyCard.compareDocumentPosition(visitorCard) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(within(proxyCard).getByText('服务提供方', { exact: false })).toBeInTheDocument();
    expect(within(proxyCard).getByLabelText('预共享密钥')).toBeInTheDocument();
    expect(within(proxyCard).queryByLabelText('访客监听端口 1')).not.toBeInTheDocument();

    expect(within(visitorCard).getByText('服务访问方', { exact: false })).toBeInTheDocument();
    expect(within(visitorCard).getByRole('button', { name: '添加访客端' })).toBeInTheDocument();
    expect(within(visitorCard).getByRole('button', { name: '再添加一个访客端' })).toBeInTheDocument();
    expect(within(visitorCard).getByLabelText('访客客户端 1')).toBeInTheDocument();
    expect(within(visitorCard).getByLabelText('访客监听端口 1')).toBeInTheDocument();
    expect(within(visitorCard).queryByLabelText('预共享密钥')).not.toBeInTheDocument();
    expect(within(visitorCard).queryByLabelText('Proxy 客户端')).not.toBeInTheDocument();

    // 移除唯一访客端行后，可通过底部入口重新添加
    fireEvent.click(screen.getByLabelText('移除访客端 1'));
    expect(screen.queryByLabelText('访客客户端 1')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '再添加一个访客端' }));
    expect(screen.getByLabelText('访客客户端 1')).toBeInTheDocument();

    // 默认折叠不常用字段与配置明细，保持表单简洁
    expect(screen.queryByLabelText('允许访问用户')).not.toBeInTheDocument();
    expect(screen.queryByText(/serverName=/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /更多选项/ }));
    expect(screen.getByLabelText('允许访问用户')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('通道名称'), { target: { value: 'sec-ssh' } });
    fireEvent.click(screen.getByRole('button', { name: /配置明细/ }));
    expect(screen.getAllByText(/serverName=sec-ssh/).length).toBeGreaterThan(0);
  });

  it('1:N 多个访客端支持各自不同的监听端口，且禁止重复选择同一客户端', async () => {
    const onClose = vi.fn();
    render(<ChannelCreateModal nodes={nodes} onClose={onClose} />);

    fireEvent.click(screen.getByRole('button', { name: 'STCP' }));
    fireEvent.change(screen.getByLabelText('通道名称'), { target: { value: 'multi-ssh' } });
    fireEvent.change(screen.getByLabelText('Proxy 客户端'), { target: { value: 'p1' } });

    fireEvent.change(screen.getByLabelText('访客客户端 1'), { target: { value: 'v1' } });
    fireEvent.change(screen.getByLabelText('访客监听端口 1'), { target: { value: '14001' } });

    fireEvent.click(screen.getByRole('button', { name: '添加访客端' }));
    fireEvent.change(screen.getByLabelText('访客客户端 2'), { target: { value: 'v2' } });
    fireEvent.change(screen.getByLabelText('访客监听端口 2'), { target: { value: '24001' } });

    // 已在访客端 1 使用的客户端，在访客端 2 下拉中不可重复选；代理端本身不在候选中
    const select2 = screen.getByLabelText('访客客户端 2') as HTMLSelectElement;
    const dupOption = Array.from(select2.options).find((o) => o.value === 'v1');
    expect(dupOption?.disabled).toBe(true);
    expect(Array.from(select2.options).some((o) => o.value === 'p1')).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: /创建通道/ }));

    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(3));
    expect(mocks.post.mock.calls[0][0]).toBe('/nodes/p1/store/proxies');
    expect(mocks.post.mock.calls[1]).toEqual([
      '/nodes/v1/store/visitors',
      {
        visitor: {
          name: 'multi-ssh-visitor',
          type: 'stcp',
          stcp: { serverName: 'multi-ssh', secretKey: expect.any(String), bindAddr: '127.0.0.1', bindPort: 14001 },
        },
      },
    ]);
    expect(mocks.post.mock.calls[2]).toEqual([
      '/nodes/v2/store/visitors',
      {
        visitor: {
          name: 'multi-ssh-visitor',
          type: 'stcp',
          stcp: { serverName: 'multi-ssh', secretKey: expect.any(String), bindAddr: '127.0.0.1', bindPort: 24001 },
        },
      },
    ]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('批量快速添加访客客户端自动排除代理端，更多选项 allowUsers 正确下发', async () => {
    const onClose = vi.fn();
    render(<ChannelCreateModal nodes={nodes} onClose={onClose} />);

    fireEvent.click(screen.getByRole('button', { name: 'SUDP' }));
    fireEvent.change(screen.getByLabelText('通道名称'), { target: { value: 'dns-sudp' } });
    fireEvent.change(screen.getByLabelText('Proxy 客户端'), { target: { value: 'p1' } });

    fireEvent.change(screen.getByLabelText('快速添加访客客户端'), { target: { value: '__all__' } });
    expect((screen.getByLabelText('访客客户端 1') as HTMLSelectElement).value).toBe('v1');
    expect((screen.getByLabelText('访客客户端 2') as HTMLSelectElement).value).toBe('v2');

    fireEvent.click(screen.getByRole('button', { name: /更多选项/ }));
    fireEvent.change(screen.getByLabelText('允许访问用户'), { target: { value: 'alice, bob' } });
    fireEvent.change(screen.getByLabelText('本地端口'), { target: { value: '53' } });

    fireEvent.click(screen.getByRole('button', { name: /创建通道/ }));

    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(3));
    expect(mocks.post.mock.calls[0]).toEqual([
      '/nodes/p1/store/proxies',
      {
        proxy: {
          name: 'dns-sudp',
          type: 'sudp',
          sudp: { localIP: '127.0.0.1', localPort: 53, secretKey: expect.any(String), allowUsers: ['alice', 'bob'] },
        },
      },
    ]);
    expect(mocks.post.mock.calls[1][0]).toBe('/nodes/v1/store/visitors');
    expect(mocks.post.mock.calls[2][0]).toBe('/nodes/v2/store/visitors');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('支持从弹窗内接入新 frpc 客户端并自动加入访客端列表下发', async () => {
    const onClose = vi.fn();
    render(<ChannelCreateModal nodes={nodes} onClose={onClose} />);

    fireEvent.click(screen.getByRole('button', { name: 'STCP' }));
    fireEvent.change(screen.getByLabelText('通道名称'), { target: { value: 'new-visitor-ssh' } });
    fireEvent.change(screen.getByLabelText('Proxy 客户端'), { target: { value: 'p1' } });

    fireEvent.click(screen.getByRole('button', { name: '+ 接入新客户端' }));
    expect(mocks.openNodeForm).toHaveBeenCalledTimes(1);
    const openArgs = mocks.openNodeForm.mock.calls[0][0];
    expect(openArgs.initialValues.kind).toBe('frpc');
    expect(openArgs.initialValues.serverAddr).toBe('frps.example.com');

    const newNode = makeNode('v-new', 'newly-onboarded-pc');
    act(() => {
      openArgs.onSaved(newNode);
    });

    expect((screen.getByLabelText('访客客户端 1') as HTMLSelectElement).value).toBe('v-new');
    fireEvent.change(screen.getByLabelText('访客监听端口 1'), { target: { value: '15555' } });

    fireEvent.click(screen.getByRole('button', { name: /创建通道/ }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(2));
    expect(mocks.post.mock.calls[0][0]).toBe('/nodes/p1/store/proxies');
    expect(mocks.post.mock.calls[1]).toEqual([
      '/nodes/v-new/store/visitors',
      {
        visitor: {
          name: 'new-visitor-ssh-visitor',
          type: 'stcp',
          stcp: { serverName: 'new-visitor-ssh', secretKey: expect.any(String), bindAddr: '127.0.0.1', bindPort: 15555 },
        },
      },
    ]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('未选访客端时校验失败在弹窗底部展示错误且不发起请求', () => {
    render(<ChannelCreateModal nodes={nodes} onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'STCP' }));
    fireEvent.change(screen.getByLabelText('通道名称'), { target: { value: 'sec-ssh' } });
    fireEvent.change(screen.getByLabelText('Proxy 客户端'), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText('访客客户端 1'), { target: { value: 'v1' } });

    // 切换代理端为已选访客时，自动清空该访客条目里的客户端选择
    fireEvent.change(screen.getByLabelText('Proxy 客户端'), { target: { value: 'v1' } });
    expect((screen.getByLabelText('访客客户端 1') as HTMLSelectElement).value).toBe('');

    fireEvent.click(screen.getByRole('button', { name: /创建通道/ }));
    expect(screen.getByRole('alert').textContent).toContain('访客端');
    expect(mocks.post).not.toHaveBeenCalled();
  });
});
