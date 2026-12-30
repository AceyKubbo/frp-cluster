import { describe, expect, it } from 'vitest';
import { findManagedFrpcForClient, matchClientProxies, resolveExclusiveCrossMatches } from '../../shared/frpcAdmin';
import type { ClientInfoDto, ProxyDto } from '../../shared/types';

function tcpProxy(over: Record<string, unknown> = {}): ProxyDto {
  const remotePort = typeof over.remotePort === 'number' ? over.remotePort : 20022;
  return {
    name: 'ssh',
    type: 'tcp',
    status: 'online',
    localAddr: '127.0.0.1:8080',
    remoteAddr: `:${remotePort}`,
    curConns: 0,
    todayTrafficIn: 0,
    todayTrafficOut: 0,
    ...over,
    ...(remotePort > 0 && over.remotePort !== undefined ? { remotePort } : {}),
  } as ProxyDto;
}

describe('frpcAdmin 交叉匹配（无固定 clientID 时同一客户端只显示一个卡片）', () => {
  it('frps 上报随机 runID + 出口 IP 时，按在线共享隧道端口匹配已纳管 frpc，且不误并同一 frps 上其它 frpc', () => {
    const runID = '4b39c07ec5403...';
    const runB = 'run-b-frpc-on-same-host';
    const frpsProxies = [
      tcpProxy({ name: 'a-1', clientId: runID, user: '', localPort: 8080, remotePort: 35064 }),
      tcpProxy({ name: 'a-2', clientId: runID, user: '', localPort: 8081, remotePort: 35774 }),
      tcpProxy({ name: 'a-3', clientId: runID, user: '', localPort: 8082, remotePort: 36010 }),
      tcpProxy({ name: 'b-1', clientId: runB, user: '', localPort: 9001, remotePort: 35494 }),
      tcpProxy({ name: 'b-2', clientId: runB, user: '', localPort: 9002, remotePort: 35495 }),
    ] as ProxyDto[];
    const client = {
      key: runID,
      clientID: runID,
      runID,
      user: '',
      hostname: 'PC-SHARED',
      clientIP: '120.202.181.86',
      online: true,
    } as ClientInfoDto;
    const clientB = {
      key: runB,
      clientID: runB,
      runID: runB,
      user: '',
      hostname: 'PC-SHARED',
      clientIP: '120.202.181.86',
      online: true,
    } as ClientInfoDto;
    const rel = matchClientProxies(frpsProxies, client);
    const relB = matchClientProxies(frpsProxies, clientB);

    const mx62 = {
      id: 'mx62-node',
      kind: 'frpc',
      name: 'mx62',
      endpoint: 'http://100.64.1.25:7400',
      clientId: '',
      clusterId: 'cl1',
      upstreamNodeId: 'f1',
      serverAddr: '121.41.123.129',
    };
    const managedProxies = {
      [mx62.id]: [
        tcpProxy({ name: 'a-1', remotePort: 35064, status: 'online' }),
        tcpProxy({ name: 'a-2', remotePort: 35774, status: 'online' }),
        tcpProxy({ name: 'a-3', remotePort: 36010, status: 'online' }),
        tcpProxy({ name: 'old-1', remotePort: 35494, status: 'offline' }),
        tcpProxy({ name: 'old-2', remotePort: 35495, status: 'offline' }),
      ],
    };

    expect(findManagedFrpcForClient([mx62], client, { frpsId: 'f1', clusterId: 'cl1', candidateEndpoints: [] })).toBeNull();
    const crossOpts = {
      frpsId: 'f1',
      clusterId: 'cl1',
      candidateEndpoints: [],
      matchedProxies: rel,
      managedProxies,
      frpsProxies,
      frpsHosts: ['121.41.123.129'],
    };
    expect(findManagedFrpcForClient([mx62], client, crossOpts)?.id).toBe('mx62-node');
    // 同一 frps 上另一 frpc B：即使 B 的在线端口与 mx62 缓存的离线历史端口重合，也绝不能并入 mx62
    expect(findManagedFrpcForClient([mx62], clientB, { ...crossOpts, matchedProxies: relB })).toBeNull();
    // 独占分配：A 命中 mx62，B 为 null
    const resolved = resolveExclusiveCrossMatches([mx62], [
      { key: 'a', client, opts: crossOpts },
      { key: 'b', client: clientB, opts: { ...crossOpts, matchedProxies: relB } },
    ]);
    expect(resolved.a?.id).toBe('mx62-node');
    expect(resolved.b).toBeNull();
    // 一个 frpc 不可能被两个 frps 纳管
    expect(findManagedFrpcForClient([mx62], client, { ...crossOpts, frpsId: 'f2' })).toBeNull();
    // 离线客户端不参与
    expect(findManagedFrpcForClient([mx62], { ...client, online: false }, crossOpts)).toBeNull();
  });
});

describe('frpcAdmin 重名节点与规则 1–3 独占', () => {
  const baseOpts = { clusterId: 'cl1', candidateEndpoints: [] };
  const clientNamed = (hostname: string, clientID = '') =>
    ({ clientID, key: '', hostname, online: true }) as ClientInfoDto;

  it('多个同名已纳管 frpc：按显式 upstreamNodeId 唯一消歧，不同 frps 各自命中自己的节点', () => {
    const m1 = { id: 'm1', kind: 'frpc', name: '同名节点', endpoint: 'http://10.0.0.1:7400', clientId: '', clusterId: 'cl1', upstreamNodeId: 'f1' };
    const m2 = { id: 'm2', kind: 'frpc', name: '同名节点', endpoint: 'http://10.0.0.2:7400', clientId: '', clusterId: 'cl1', upstreamNodeId: 'f2' };

    expect(findManagedFrpcForClient([m1, m2], clientNamed('同名节点'), { ...baseOpts, frpsId: 'f1' })?.id).toBe('m1');
    expect(findManagedFrpcForClient([m1, m2], clientNamed('同名节点'), { ...baseOpts, frpsId: 'f2' })?.id).toBe('m2');

    const resolved = resolveExclusiveCrossMatches([m1, m2], [
      { key: 'a', client: clientNamed('同名节点'), opts: { ...baseOpts, frpsId: 'f1' } },
      { key: 'b', client: clientNamed('同名节点'), opts: { ...baseOpts, frpsId: 'f2' } },
    ]);
    expect(resolved.a?.id).toBe('m1');
    expect(resolved.b?.id).toBe('m2');
  });

  it('同名节点无法消歧时不猜测；未绑定上游的同名节点不被两台 frps 同时认领', () => {
    const ambiguous = [
      { id: 'm1', kind: 'frpc', name: '同名节点', endpoint: 'http://10.0.0.1:7400', clientId: '', clusterId: 'cl1' },
      { id: 'm2', kind: 'frpc', name: '同名节点', endpoint: 'http://10.0.0.2:7400', clientId: '', clusterId: 'cl1' },
    ];
    expect(findManagedFrpcForClient(ambiguous, clientNamed('同名节点'), { ...baseOpts, frpsId: 'f1' })).toBeNull();

    const unbound = [{ id: 'm1', kind: 'frpc', name: '同名节点', endpoint: 'http://10.0.0.1:7400', clientId: '', clusterId: 'cl1' }];
    const both = resolveExclusiveCrossMatches(unbound, [
      { key: 'a', client: clientNamed('同名节点'), opts: { ...baseOpts, frpsId: 'f1' } },
      { key: 'b', client: clientNamed('同名节点'), opts: { ...baseOpts, frpsId: 'f2' } },
    ]);
    expect(both.a).toBeNull();
    expect(both.b).toBeNull();

    const bound = [{ ...unbound[0], upstreamNodeId: 'f1' }];
    expect(findManagedFrpcForClient(bound, clientNamed('同名节点'), { ...baseOpts, frpsId: 'f2' })).toBeNull();
    const resolved = resolveExclusiveCrossMatches(bound, [
      { key: 'a', client: clientNamed('同名节点'), opts: { ...baseOpts, frpsId: 'f1' } },
      { key: 'b', client: clientNamed('同名节点'), opts: { ...baseOpts, frpsId: 'f2' } },
    ]);
    expect(resolved.a?.id).toBe('m1');
    expect(resolved.b).toBeNull();
  });
});
