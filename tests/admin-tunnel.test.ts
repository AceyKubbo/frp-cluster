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
