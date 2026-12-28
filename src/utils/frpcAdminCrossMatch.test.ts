import { describe, expect, it } from 'vitest';
import { findManagedFrpcForClient, matchClientProxies } from '../../shared/frpcAdmin';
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
    ...(remotePort > 0 ? { remotePort } : {}),
  } as ProxyDto;
}

describe('frpcAdmin 交叉匹配（无固定 clientID 时同一客户端只显示一个卡片）', () => {
  it('frps 上报随机 runID + 出口 IP 时，按共享隧道端口匹配已纳管 frpc，且不误并其它客户端', () => {
    const runID = '4b39c07ec5403...';
    const frpsProxies = [
      tcpProxy({ name: 'web-1', clientId: runID, user: '', localPort: 8080, remotePort: 35064 }),
      tcpProxy({ name: 'web-2', clientId: runID, user: '', localPort: 8081, remotePort: 35774 }),
      tcpProxy({ name: 'web-3', clientId: runID, user: '', localPort: 8082, remotePort: 36010 }),
      tcpProxy({ name: 'other', clientId: 'other-cid', localPort: 9000, remotePort: 40001 }),
    ] as ProxyDto[];
    const client = {
      key: runID,
      clientID: runID,
      runID,
      user: '',
      hostname: 'DESKTOP-RANDOM',
      clientIP: '120.202.181.86',
    } as ClientInfoDto;
    const rel = matchClientProxies(frpsProxies, client);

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
        tcpProxy({ name: 'svc-1', remotePort: 35064 }),
        tcpProxy({ name: 'svc-2', remotePort: 35774 }),
        tcpProxy({ name: 'svc-3', remotePort: 35494, status: 'offline' }),
        tcpProxy({ name: 'svc-4', remotePort: 36100 }),
        tcpProxy({ name: 'svc-5', remotePort: 36101 }),
      ],
    };

    expect(findManagedFrpcForClient([mx62], client, { frpsId: 'f1', clusterId: 'cl1', candidateEndpoints: [] })).toBeNull();
    expect(
      findManagedFrpcForClient([mx62], client, {
        frpsId: 'f1',
        clusterId: 'cl1',
        candidateEndpoints: [],
        matchedProxies: rel,
        managedProxies,
        frpsHosts: ['121.41.123.129'],
      })?.id,
    ).toBe('mx62-node');
  });
});
