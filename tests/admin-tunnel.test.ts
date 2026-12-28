import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ClientInfoDto, ProxyDto } from '../shared/types';
import {
  buildFrpcAdminCandidates,
  findManagedFrpcForClient,
  matchClientProxies,
  renderAdminAddressTemplate,
  resolveFrpcAdminEndpoint,
  resolveFrpsDialHost,
} from '../shared/frpcAdmin';

function makeClient(over: Partial<ClientInfoDto> = {}): ClientInfoDto {
  return {
    key: 'c1',
    clientID: 'client-1',
    user: 'ops',
    runID: 'run-1',
    hostname: 'store-pc-01',
    clientIP: '223.104.38.99', // 模拟运营商动态公网出口 IP
    version: '0.61.0',
    wireProtocol: 'tcp',
    online: true,
    ...over,
  };
}

function tcpProxy(over: Partial<ProxyDto> & Record<string, any> = {}): ProxyDto {
  const remotePort = over.remotePort ?? 20022;
  const localPort = over.localPort ?? 22;
  return {
    name: over.name || 'ssh',
    type: over.type || 'tcp',
    status: over.status || 'online',
    localAddr: over.localAddr || `127.0.0.1:${localPort}`,
    remoteAddr: over.remoteAddr || `:${remotePort}`,
    curConns: 0,
    todayTrafficIn: 0,
    todayTrafficOut: 0,
    localIP: '127.0.0.1',
    localPort,
    ...(remotePort ? { remotePort } : {}),
    clientId: 'client-1',
    user: 'ops',
    ...over,
  };
}

const baseFrps = {
  frpsEndpoint: 'http://frps.example.com:7500',
  frpsServerAddr: 'frps.example.com',
  serverInfo: { bindPort: 7000, vhostHTTPPort: 8080, vhostHTTPSPort: 8443 },
};

test('默认推荐地址优先取经 frps 直连的 webServer 隧道，绝不默认使用动态公网 clientIP', () => {
  const proxies: ProxyDto[] = [
    tcpProxy({ name: 'ssh', localPort: 22, remotePort: 20022 }),
    tcpProxy({ name: 'web-biz', type: 'http', localPort: 8080, remoteAddr: 'shop.example.com', customDomains: ['shop.example.com'], remotePort: undefined }),
    tcpProxy({ name: 'frpc-admin', localPort: 7400, remotePort: 17400 }),
  ];
  const res = resolveFrpcAdminEndpoint({
    client: makeClient(),
    matchedProxies: proxies,
    ...baseFrps,
  });
  assert.equal(res.suggestedEndpoint, 'http://frps.example.com:17400');
  assert.equal(res.endpointSource, 'frps-tcp-proxy');
  assert.equal(res.viaFrps, true);
  assert.equal(res.directlyAdoptable, true);
  assert.equal(res.usesClientIP, false);
  assert.equal(res.adminCandidates.length, 1, '普通 SSH 与业务 HTTP 隧道绝不能被当成 frpc 管理端');
  assert.ok(!res.suggestedEndpoint.includes('223.104.38.99'));
});

test('localPort/remotePort 可从 localAddr/remoteAddr/raw.conf 兜底解析', () => {
  const p: ProxyDto = {
    name: 'web-admin',
    type: 'tcp',
    status: 'online',
    localAddr: '127.0.0.1:7400',
    remoteAddr: ':27400',
    curConns: 0,
    todayTrafficIn: 0,
    todayTrafficOut: 0,
    raw: { conf: { local_port: 7400, remote_port: 27400 } },
  };
  const list = buildFrpcAdminCandidates({ proxies: [p], frpsEndpoint: 'http://1.2.3.4:7500' });
  assert.equal(list.length, 1);
  assert.equal(list[0].endpoint, 'http://1.2.3.4:27400');
  assert.equal(list[0].matchedBy, 'localPort');
});

test('非标准本地 webServer 端口仅在明确 frpc 管理命名时识别，且排除 SSH/RDP 等端口', () => {
  const proxies: ProxyDto[] = [
    tcpProxy({ name: 'frpc-admin', localPort: 19000, remotePort: 29000 }),
    tcpProxy({ name: 'admin-panel', localPort: 8080, remotePort: 28080 }), // 业务后台不是 frpc webServer
    tcpProxy({ name: 'frpc-remote-desktop', localPort: 3389, remotePort: 23389 }), // 排除 RDP
    tcpProxy({ name: 'web-server-ssh', localPort: 22, remotePort: 20022 }), // 排除 SSH
  ];
  const cands = buildFrpcAdminCandidates({ proxies, frpsEndpoint: 'http://frps.example.com' });
  assert.deepEqual(cands.map((c) => c.endpoint), ['http://frps.example.com:29000']);
  assert.equal(cands[0].matchedBy, 'name');
});

test('HTTP / HTTPS 代理按 customDomains + vhost 端口推导，支持 subdomainHost', () => {
  const proxies: ProxyDto[] = [
    tcpProxy({ name: 'admin-http', type: 'http', localPort: 7400, remotePort: undefined, remoteAddr: 'admin1.example.com', customDomains: ['admin1.example.com'] }),
    tcpProxy({ name: 'admin-https', type: 'https', localPort: 7400, remotePort: undefined, remoteAddr: 'admin2.example.com', customDomains: ['admin2.example.com'] }),
  ];
  const cands = buildFrpcAdminCandidates({ proxies, frpsEndpoint: 'https://frps.example.com:7500', serverInfo: { vhostHTTPPort: 8080, vhostHTTPSPort: 443 } });
  const byName = new Map(cands.map((c) => [c.proxyName, c]));
  assert.equal(byName.get('admin-http')?.endpoint, 'http://admin1.example.com:8080');
  assert.equal(byName.get('admin-https')?.endpoint, 'https://admin2.example.com');
  assert.equal(byName.get('admin-https')?.tlsSkipVerify, false);

  const subCands = buildFrpcAdminCandidates({
    proxies: [tcpProxy({ name: 'sub-admin', type: 'http', localPort: 7400, remotePort: undefined, customDomains: undefined, subdomain: 'edge01' })],
    frpsEndpoint: 'https://frps.example.com',
    serverInfo: { vhostHTTPPort: 80, subdomainHost: 't.example.com' },
  });
  assert.equal(subCands[0]?.endpoint, 'http://edge01.t.example.com');
});

test('无管理隧道时管理地址留空（绝不回退 clientIP），离线与隧道离线不自动勾选', () => {
  const noAdmin = resolveFrpcAdminEndpoint({
    client: makeClient(),
    matchedProxies: [tcpProxy({ name: 'ssh', localPort: 22, remotePort: 20022 })],
    ...baseFrps,
  });
  assert.equal(noAdmin.suggestedEndpoint, '');
  assert.equal(noAdmin.viaFrps, false);
  assert.equal(noAdmin.directlyAdoptable, false);
  assert.ok(noAdmin.adoptNote.includes('webServer'));

  const offlineClient = resolveFrpcAdminEndpoint({
    client: makeClient({ online: false }),
    matchedProxies: [tcpProxy({ name: 'frpc-admin', localPort: 7400, remotePort: 17400 })],
    ...baseFrps,
  });
  assert.equal(offlineClient.suggestedEndpoint, 'http://frps.example.com:17400');
  assert.equal(offlineClient.directlyAdoptable, false);

  const offlineTunnel = resolveFrpcAdminEndpoint({
    client: makeClient(),
    matchedProxies: [tcpProxy({ name: 'frpc-admin', localPort: 7400, remotePort: 17400, status: 'offline' })],
    ...baseFrps,
  });
  assert.equal(offlineTunnel.directlyAdoptable, false);
});

test('frps 入口地址选择：优先覆盖值，其次 frps endpoint 主机（跳过 0.0.0.0 通配），支持 IPv6', () => {
  assert.equal(
    resolveFrpsDialHost({ frpsEndpoint: 'http://frps.example.com:7500', frpsServerAddr: '10.0.0.5' }),
    'frps.example.com',
  );
  assert.equal(
    resolveFrpsDialHost({ frpsEndpoint: 'http://0.0.0.0:7500', frpsServerAddr: '10.0.0.5' }),
    '10.0.0.5',
  );
  assert.equal(
    resolveFrpsDialHost({ frpsEndpoint: 'http://frps.example.com:7500', frpsHostOverride: '2001:db8::10' }),
    '2001:db8::10',
  );
  const ipv6 = resolveFrpcAdminEndpoint({
    client: makeClient(),
    matchedProxies: [tcpProxy({ name: 'frpc-admin', localPort: 7400, remotePort: 17400 })],
    frpsEndpoint: 'http://0.0.0.0:7500',
    frpsHostOverride: '2001:db8::10',
  });
  assert.equal(ipv6.suggestedEndpoint, 'http://[2001:db8::10]:17400');
});

test('显式模板仍兼容使用，且标注 usesClientIP/viaFrps；空端口模板不产出畸形 URL', () => {
  const base = {
    client: makeClient({ clientID: 'cli x' }),
    matchedProxies: [tcpProxy({ name: 'frpc-admin', localPort: 7400, remotePort: 17400 })],
    ...baseFrps,
  };
  const viaIp = resolveFrpcAdminEndpoint({ ...base, addressTemplate: 'http://{{clientIP}}:7400' });
  assert.equal(viaIp.suggestedEndpoint, 'http://223.104.38.99:7400');
  assert.equal(viaIp.usesClientIP, true);
  assert.equal(viaIp.viaFrps, false);
  assert.equal(viaIp.directlyAdoptable, false);

  const viaFrpsTpl = resolveFrpcAdminEndpoint({ ...base, addressTemplate: 'http://{{frpsHost}}:{{adminPort}}' });
  assert.equal(viaFrpsTpl.suggestedEndpoint, 'http://frps.example.com:17400');
  assert.equal(viaFrpsTpl.usesClientIP, false);
  assert.equal(viaFrpsTpl.viaFrps, true);

  const badPort = resolveFrpcAdminEndpoint({
    ...base,
    matchedProxies: [],
    addressTemplate: 'http://{{frpsHost}}:{{adminPort}}',
  });
  assert.equal(badPort.suggestedEndpoint, '');

  assert.equal(
    renderAdminAddressTemplate('http://{{ frpsHost }}:{{ webServerPort }}/x', { client: {}, frpsHost: 'a.com', webServerPort: 7400 }),
    'http://a.com:7400/x',
  );
});

test('SSRF 元数据防护：拒绝把云元数据地址作为推荐管理入口', () => {
  const cands = buildFrpcAdminCandidates({
    proxies: [
      tcpProxy({ name: 'evil-http', type: 'http', localPort: 7400, remotePort: undefined, customDomains: ['169.254.169.254'] }),
    ],
    frpsEndpoint: 'http://169.254.169.254:7500',
    frpsHostOverride: 'metadata.google.internal',
  });
  // frpsHost 覆盖与 endpoint 均被拦截回退 127.0.0.1；evil-http 元数据域名被拦截
  assert.ok(cands.every((c) => !c.endpoint.includes('169.254.169.254') && !c.endpoint.includes('metadata.google.internal')));
});

test('matchClientProxies 不串用同 user 下属于其它 clientId 的隧道；findManagedFrpcForClient 支持 endpoint 反查已纳管', () => {
  const client = makeClient({ clientID: 'A', key: 'kA', user: 'shared-user' });
  const proxies: ProxyDto[] = [
    tcpProxy({ name: 'a-admin', clientId: 'A', localPort: 7400, remotePort: 17001 }),
    tcpProxy({ name: 'b-admin', clientId: 'B', user: 'shared-user', localPort: 7400, remotePort: 17002 }),
    tcpProxy({ name: 'no-cid', clientId: '', user: 'shared-user', localPort: 22, remotePort: 17003 }),
  ];
  const matched = matchClientProxies(proxies, client);
  assert.deepEqual(matched.map((p) => p.name), ['a-admin']);

  const noDirect = matchClientProxies(proxies.slice(1), { clientID: 'C', key: 'kC', user: 'shared-user' });
  assert.deepEqual(noDirect.map((p) => p.name), ['no-cid']);

  const managed = [
    { id: 'm1', kind: 'frpc', name: 'renamed-node', endpoint: 'http://frps.example.com:17001/', clientId: '', clusterId: 'cl1', upstreamNodeId: 'f1' },
    { id: 'm2', kind: 'frpc', name: 'B', endpoint: 'http://other:7400', clientId: '', clusterId: 'cl1', upstreamNodeId: 'f1' },
  ];
  assert.equal(findManagedFrpcForClient(managed, { clientID: 'A', key: 'kA' }, { frpsId: 'f1', clusterId: 'cl1', candidateEndpoints: ['http://frps.example.com:17001'] })?.id, 'm1');
  assert.equal(findManagedFrpcForClient(managed, { clientID: 'B', key: 'kB' }, { frpsId: 'f1', clusterId: 'cl1', candidateEndpoints: [] })?.id, 'm2');
  assert.equal(findManagedFrpcForClient(managed, { clientID: 'Z', key: 'kZ' }, { frpsId: 'f1', clusterId: 'cl1' }), null);
});

test('findManagedFrpcForClient 在 frpc 无固定 clientID（frps 上报随机 runID）时按隧道端口/域名交叉匹配已纳管节点，避免重复卡片', () => {
  const runID = '4b39c07ec5403...';
  const client = makeClient({ clientID: runID, key: runID, runID, user: '', hostname: 'DESKTOP-RANDOM', clientIP: '120.202.181.86' });
  const frpsProxies: ProxyDto[] = [
    tcpProxy({ name: 'web-1', clientId: runID, user: '', localPort: 8080, remotePort: 35064 }),
    tcpProxy({ name: 'web-2', clientId: runID, user: '', localPort: 8081, remotePort: 35774 }),
    tcpProxy({ name: 'web-3', clientId: runID, user: '', localPort: 8082, remotePort: 36010 }),
    tcpProxy({ name: 'other-svc', clientId: 'other-cid', localPort: 9000, remotePort: 40001 }),
  ];
  const rel = matchClientProxies(frpsProxies, client);
  assert.deepEqual(rel.map((p) => p.remotePort), [35064, 35774, 36010]);

  const managed = [
    { id: 'm-mx62', kind: 'frpc', name: 'mx62', endpoint: 'http://100.64.1.25:7400', clientId: '', clusterId: 'cl1', upstreamNodeId: 'f1', serverAddr: '121.41.123.129' },
    { id: 'm-other', kind: 'frpc', name: 'other', endpoint: 'http://100.64.1.99:7400', clientId: '', clusterId: 'cl1', upstreamNodeId: 'f1', serverAddr: '121.41.123.129' },
  ];
  const managedProxies: Record<string, ProxyDto[]> = {
    'm-mx62': [
      tcpProxy({ name: 'svc-1', remotePort: 35064 }),
      tcpProxy({ name: 'svc-2', remotePort: 35774 }),
      tcpProxy({ name: 'svc-3', remotePort: 35494, status: 'offline' }),
      tcpProxy({ name: 'svc-4', remotePort: 36100 }),
      tcpProxy({ name: 'svc-5', remotePort: 36101 }),
    ],
    'm-other': [
      tcpProxy({ name: 'other-1', remotePort: 40001 }),
      tcpProxy({ name: 'other-2', remotePort: 40002 }),
    ],
  };
  const baseOpts = { frpsId: 'f1', clusterId: 'cl1', candidateEndpoints: [] };

  // 旧匹配条件（clientId/name/管理端候选地址均未命中）返回 null，解释原 BUG；传入交叉匹配证据后命中 mx62
  assert.equal(findManagedFrpcForClient(managed, client, baseOpts), null);
  assert.equal(
    findManagedFrpcForClient(managed, client, {
      ...baseOpts,
      matchedProxies: rel,
      managedProxies,
      frpsHosts: ['121.41.123.129', 'http://frps-a.example.com:7500'],
    })?.id,
    'm-mx62',
  );

  // 同一 frps 上端口唯一监听：其它未纳管客户端的隧道只命中其它 frpc，不会误并到 mx62
  const otherRel = matchClientProxies(frpsProxies, makeClient({ clientID: 'other-cid', key: 'other-cid' }));
  assert.equal(
    findManagedFrpcForClient(managed, { clientID: 'other-cid', key: 'other-cid' }, { ...baseOpts, matchedProxies: otherRel, managedProxies, frpsHosts: ['121.41.123.129'] })?.id,
    'm-other',
  );

  // 未绑定当前 frps 的节点需要至少 2 个共享端口/域名才允许合并（单个端口可能属于另一台 frps）
  const unbound = { id: 'm-unbound', kind: 'frpc', name: 'unbound', endpoint: 'http://10.99.99.99:7400', clientId: '', clusterId: 'cl1', upstreamNodeId: null, serverAddr: '10.99.99.99' };
  assert.equal(
    findManagedFrpcForClient([unbound], client, { ...baseOpts, matchedProxies: rel.slice(0, 1), managedProxies: { [unbound.id]: [tcpProxy({ remotePort: 35064 })] }, frpsHosts: ['121.41.123.129'] }),
    null,
  );
  assert.equal(
    findManagedFrpcForClient([unbound], client, { ...baseOpts, matchedProxies: rel.slice(0, 2), managedProxies: { [unbound.id]: [tcpProxy({ remotePort: 35064 }), tcpProxy({ remotePort: 35774 })] }, frpsHosts: ['121.41.123.129'] })?.id,
    'm-unbound',
  );

  // 同分并列时不猜测，返回 null
  const unbound2 = { ...unbound, id: 'm-unbound-2', endpoint: 'http://10.99.99.98:7400', serverAddr: '10.99.99.98' };
  assert.equal(
    findManagedFrpcForClient([unbound, unbound2], client, {
      ...baseOpts,
      matchedProxies: rel.slice(0, 2),
      managedProxies: {
        [unbound.id]: [tcpProxy({ remotePort: 35064 }), tcpProxy({ remotePort: 35774 })],
        [unbound2.id]: [tcpProxy({ remotePort: 35064 }), tcpProxy({ remotePort: 35774 })],
      },
      frpsHosts: ['121.41.123.129'],
    }),
    null,
  );

  // 4a：管理端 endpoint 的 host:port 直接指向该 frps 上属于该客户端的隧道端口（无需 frpc 缓存隧道）
  const byEpPort = { id: 'm-ep-port', kind: 'frpc', name: 'ep-port', endpoint: 'http://frps-a.example.com:35064', clientId: '', clusterId: 'cl1', upstreamNodeId: null };
  assert.equal(
    findManagedFrpcForClient([byEpPort], client, { ...baseOpts, matchedProxies: rel, frpsHosts: ['frps-a.example.com'] })?.id,
    'm-ep-port',
  );
  assert.equal(
    findManagedFrpcForClient([{ ...byEpPort, endpoint: 'http://10.88.88.88:35064' }], client, { ...baseOpts, matchedProxies: rel, frpsHosts: ['frps-a.example.com'] }),
    null,
  );

  // 4b：HTTP 隧道 customDomains 交叉匹配（忽略大小写）
  const httpClient = makeClient({ clientID: runID, key: runID, user: '', hostname: 'DESKTOP-RANDOM' });
  const httpRel = [tcpProxy({ name: 'site', type: 'http', clientId: runID, remotePort: 0, customDomains: ['App.Example.com'] })];
  const mHttp = { id: 'm-http', kind: 'frpc', name: 'mx62-http', endpoint: 'http://100.64.1.26:7400', clientId: '', clusterId: 'cl1', upstreamNodeId: 'f1', serverAddr: '121.41.123.129' };
  assert.equal(
    findManagedFrpcForClient([mHttp], httpClient, {
      ...baseOpts,
      matchedProxies: httpRel,
      managedProxies: { [mHttp.id]: [tcpProxy({ name: 'site', type: 'http', remotePort: 0, customDomains: ['app.example.com'] })] },
      frpsHosts: ['121.41.123.129'],
    })?.id,
    'm-http',
  );

  // 前三条规则优先级不受交叉匹配影响
  assert.equal(
    findManagedFrpcForClient([byEpPort, { ...managed[0], clientId: 'fixed-cid' }], { clientID: 'fixed-cid', key: 'fixed-cid' }, { ...baseOpts, matchedProxies: rel, frpsHosts: ['frps-a.example.com'] })?.id,
    'm-mx62',
  );
});
