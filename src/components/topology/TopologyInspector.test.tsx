import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeDetailDto, NodeDto, TopologyGraph } from '../../../shared/types';
import { TopologyInspector } from './TopologyInspector';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  onRefreshTopology: vi.fn(),
  onRemoveNode: vi.fn(),
  bumpNodesVersion: vi.fn(),
}));

vi.mock('../../api/client', () => ({
  get: mocks.get,
  post: mocks.post,
}));

vi.mock('../../context/AppContext', () => ({
  useToast: () => ({
    success: mocks.toastSuccess,
    error: mocks.toastError,
    warning: mocks.toastWarning,
    info: vi.fn(),
  }),
  useAuth: () => ({ hasRole: () => true, user: { role: 'admin' } }),
  useUI: () => ({
    openNodeDetail: vi.fn(),
    openNodeForm: vi.fn(),
    bumpNodesVersion: mocks.bumpNodesVersion,
  }),
}));

function makeNodeDto(): NodeDto {
  return {
    id: 'n1',
    clusterId: 'default-pool',
    clusterName: '默认资源池',
    kind: 'frpc',
    name: 'macmini',
    endpoint: 'http://100.64.1.25:7400',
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
    sshEnabled: false,
    sshHost: '',
    sshPort: 22,
    sshUser: 'root',
    sshAuthType: 'password',
    hasSshSecret: false,
    configPath: '',
    serviceName: '',
    useSudo: false,
    status: 'online',
    latencyMs: 10,
    version: '0.61.0',
    lastSeenAt: null,
    checkedAt: null,
    error: '',
    capabilities: { api: true, store: true, storeVisitor: true, ssh: false, configRead: true, configWrite: false, restart: false, clearOffline: false },
    summary: { curConns: 3, clientCount: 0, onlineClientCount: 0, proxyOnline: 11, proxyTotal: 11, trafficIn: 0, trafficOut: 0, todayTrafficIn: 0, todayTrafficOut: 0, rateIn: 0, rateOut: 0 },
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  } as NodeDto;
}

const graph = {
  generatedAt: '2026-12-30T00:00:00Z',
  lanes: [{ id: 'lane-default-pool', clusterId: 'default-pool', title: '默认资源池', subtitle: '', environment: '', color: '#35d6c1', nodeCount: 1, unhealthyCount: 0 }],
  nodes: [
    {
      id: 'node-n1',
      kind: 'frpc',
      laneId: 'lane-default-pool',
      clusterId: 'default-pool',
      label: 'macmini',
      sublabel: '100.64.1.25:7400',
      status: 'online',
      managed: true,
      refId: 'n1',
      badges: [],
      ports: [],
      metrics: { curConns: 3, proxyOnline: 11, proxyTotal: 11 },
      metadata: {},
    },
  ],
  edges: [],
  summary: { clusters: 1, frps: 0, frpc: 1, discoveredOnly: 0, tunnels: 0, unhealthy: 0 },
} as unknown as TopologyGraph;

describe('TopologyInspector 隧道列表与节点刷新', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const proxies = Array.from({ length: 11 }, (_, i) => ({
      name: `proxy-${i + 1}`,
      type: i < 6 ? 'stcp' : 'tcp',
      status: 'online',
      localAddr: '127.0.0.1:8080',
      remoteAddr: i < 6 ? ':0' : `:${12000 + i}`,
      curConns: 0,
      todayTrafficIn: 0,
      todayTrafficOut: 0,
    }));
    const node = makeNodeDto();
    const detail = {
      node,
      serverInfo: null,
      proxies,
      visitors: [],
      clients: [],
      storeProxies: [],
      capabilities: node.capabilities,
      configAvailable: true,
      checkedAt: '2026-12-30T00:00:00Z',
    } as unknown as NodeDetailDto;
    mocks.get.mockResolvedValue(detail);
    mocks.post.mockResolvedValue({ ok: true, message: '节点探测成功' });
  });

  it('展示全部 11 条隧道并支持在隧道列表内部滚动', async () => {
    render(
      <TopologyInspector
        selection={{ type: 'node', id: 'node-n1' }}
        graph={graph}
        visibleEdges={[]}
        nodesMap={new Map([['n1', makeNodeDto()]])}
        chainFocus={false}
        onToggleChainFocus={vi.fn()}
        onSelectNode={vi.fn()}
        onClearSelection={vi.fn()}
        onRefreshTopology={mocks.onRefreshTopology}
      />,
    );

    expect(await screen.findByText('代理隧道预览 (11)')).toBeInTheDocument();
    const list = document.querySelector('.insp-proxy-list');
    expect(list).toBeTruthy();
    expect(list!.querySelectorAll('.insp-proxy-item').length).toBe(11);
    for (let i = 1; i <= 11; i += 1) {
      expect(screen.getByText(`proxy-${i}`)).toBeInTheDocument();
    }
  });

  it('节点标题栏刷新按钮调用该节点 probe 并刷新节点数据', async () => {
    render(
      <TopologyInspector
        selection={{ type: 'node', id: 'node-n1' }}
        graph={graph}
        visibleEdges={[]}
        nodesMap={new Map([['n1', makeNodeDto()]])}
        chainFocus={false}
        onToggleChainFocus={vi.fn()}
        onSelectNode={vi.fn()}
        onClearSelection={vi.fn()}
        onRefreshTopology={mocks.onRefreshTopology}
      />,
    );

    fireEvent.click(screen.getByLabelText('刷新该节点数据'));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/nodes/n1/probe'));
    expect(mocks.toastSuccess).toHaveBeenCalledWith('巡检成功', '节点探测成功');
    expect(mocks.onRefreshTopology).toHaveBeenCalledTimes(1);
  });

  it('frps 隧道列表中疑似 frpc 的 tcp/http/https 隧道右侧展示快捷纳管入口', async () => {
    const frps = {
      ...makeNodeDto(),
      id: 'f1',
      kind: 'frps',
      name: 'frps-1',
      endpoint: 'http://frps.example.com:7500',
      serverAddr: 'frps.example.com',
      serverPort: 7000,
    } as NodeDto;
    const baseProxy = { status: 'online', curConns: 0, todayTrafficIn: 0, todayTrafficOut: 0 };
    const detail = {
      node: frps,
      serverInfo: { bindPort: 7000, vhostHTTPPort: 8080 },
      proxies: [
        { ...baseProxy, name: 'frpc-admin', type: 'tcp', localAddr: '127.0.0.1:7400', remoteAddr: ':17400', localPort: 7400, remotePort: 17400, clientId: 'cid-1' },
        { ...baseProxy, name: 'office-frpc-web', type: 'http', localAddr: '127.0.0.1:9000', remoteAddr: 'frpc.example.com', customDomains: ['frpc.example.com'] },
        { ...baseProxy, name: 'ssh', type: 'tcp', localAddr: '127.0.0.1:22', remoteAddr: ':20022', localPort: 22, remotePort: 20022 },
      ],
      visitors: [],
      clients: [],
      storeProxies: [],
      capabilities: frps.capabilities,
      configAvailable: true,
      checkedAt: '2026-12-30T00:00:00Z',
    } as unknown as NodeDetailDto;
    mocks.get.mockResolvedValue(detail);
    const frpsGraph = {
      ...graph,
      nodes: [
        {
          id: 'node-f1',
          kind: 'frps',
          laneId: 'lane-default-pool',
          clusterId: 'default-pool',
          label: 'frps-1',
          sublabel: 'bind :7000',
          status: 'online',
          managed: true,
          refId: 'f1',
          badges: [],
          ports: [7000],
          metrics: {},
          metadata: { endpoint: 'http://frps.example.com:7500' },
        },
      ],
    } as unknown as TopologyGraph;
    render(
      <TopologyInspector
        selection={{ type: 'node', id: 'node-f1' }}
        graph={frpsGraph}
        visibleEdges={[]}
        nodesMap={new Map([['f1', frps]])}
        chainFocus={false}
        onToggleChainFocus={vi.fn()}
        onSelectNode={vi.fn()}
        onClearSelection={vi.fn()}
        onRefreshTopology={mocks.onRefreshTopology}
      />,
    );

    const adoptButtons = await screen.findAllByRole('button', { name: /纳管 frpc/ });
    expect(adoptButtons).toHaveLength(2);
    fireEvent.click(adoptButtons[0]);
    expect(screen.getByLabelText('管理端地址')).toHaveValue('http://frps.example.com:17400');
  });

  it('未纳管 frpc 节点下名称含 frpc 的隧道也展示快捷纳管入口', async () => {
    const frps = {
      ...makeNodeDto(),
      id: 'f1',
      kind: 'frps',
      name: 'frps-1',
      endpoint: 'http://frps.example.com:7500',
      serverAddr: 'frps.example.com',
      serverPort: 7000,
    } as NodeDto;
    const frpsDetail = {
      node: frps,
      serverInfo: { bindPort: 7000 },
      proxies: [],
      visitors: [],
      clients: [],
      storeProxies: [],
      capabilities: frps.capabilities,
      configAvailable: true,
      checkedAt: '2026-12-30T00:00:00Z',
    } as unknown as NodeDetailDto;
    mocks.get.mockImplementation((url: string) =>
      Promise.resolve(url === '/nodes/f1' ? frpsDetail : null),
    );
    const discoveredGraph = {
      ...graph,
      nodes: [
        {
          id: 'node-f1',
          kind: 'frps',
          laneId: 'lane-default-pool',
          clusterId: 'default-pool',
          label: 'frps-1',
          sublabel: 'bind :7000',
          status: 'online',
          managed: true,
          refId: 'f1',
          badges: [],
          ports: [7000],
          metrics: {},
          metadata: { endpoint: 'http://frps.example.com:7500', bindPort: 7000 },
        },
        {
          id: 'disc-f1-nas',
          kind: 'frpc',
          laneId: 'lane-default-pool',
          clusterId: 'default-pool',
          label: 'nas-frpc-client',
          sublabel: '192.168.1.10',
          status: 'online',
          managed: false,
          badges: ['未直管'],
          ports: [35410],
          metrics: { proxyOnline: 1, proxyTotal: 1 },
          proxies: [
            {
              name: 'nas_frpc',
              type: 'tcp',
              status: 'online',
              localAddr: '127.0.0.1:',
              remoteAddr: ':35410',
              curConns: 0,
              todayTrafficIn: 0,
              todayTrafficOut: 0,
            },
          ],
          metadata: { clientID: 'nas-frpc-client', clientId: 'nas-frpc-client', upstreamNodeId: 'f1' },
        },
      ],
      edges: [
        { id: 'e-tun-f1-disc', source: 'node-f1', target: 'disc-f1-nas', label: '1 条隧道', status: 'online' },
      ],
    } as unknown as TopologyGraph;
    render(
      <TopologyInspector
        selection={{ type: 'node', id: 'disc-f1-nas' }}
        graph={discoveredGraph}
        visibleEdges={discoveredGraph.edges}
        nodesMap={new Map([['f1', frps]])}
        chainFocus={false}
        onToggleChainFocus={vi.fn()}
        onSelectNode={vi.fn()}
        onClearSelection={vi.fn()}
        onRefreshTopology={mocks.onRefreshTopology}
      />,
    );

    const adoptButtons = await screen.findAllByRole('button', { name: /纳管 frpc/ });
    expect(adoptButtons).toHaveLength(1);
    fireEvent.click(adoptButtons[0]);
    expect(screen.getByLabelText('管理端地址')).toHaveValue('http://frps.example.com:35410');
  });

  it('已纳管节点展示移除节点按钮并回调节点 ID', async () => {
    render(
      <TopologyInspector
        selection={{ type: 'node', id: 'node-n1' }}
        graph={graph}
        visibleEdges={[]}
        nodesMap={new Map([['n1', makeNodeDto()]])}
        chainFocus={false}
        onToggleChainFocus={vi.fn()}
        onSelectNode={vi.fn()}
        onClearSelection={vi.fn()}
        onRefreshTopology={mocks.onRefreshTopology}
        onRemoveNode={mocks.onRemoveNode}
      />,
    );

    const removeBtn = await screen.findByRole('button', { name: /移除节点/ });
    expect(removeBtn).toHaveClass('btn-danger-outline');
    fireEvent.click(removeBtn);
    expect(mocks.onRemoveNode).toHaveBeenCalledWith('n1');
  });
});
