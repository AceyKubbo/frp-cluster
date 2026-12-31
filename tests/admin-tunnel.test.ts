import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ClientInfoDto, ProxyDto } from '../shared/types';
import {
  buildFrpcAdminCandidates,
  buildFrpcLanEndpoint,
  buildSuspectedFrpcTunnelCandidate,
  findManagedFrpcForClient,
  isLanHost,
  matchClientProxies,
  renderAdminAddressTemplate,
  resolveExclusiveCrossMatches,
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

test('疑似 frpc 隧道快捷纳管：tcp/http/https 本地端口 7400 或名称含 frpc 时给出候选', () => {
  const byName = buildSuspectedFrpcTunnelCandidate({
    proxy: tcpProxy({ name: 'my-frpc', localPort: 19000, remotePort: 29000 }),
    frpsEndpoint: 'http://frps.example.com:7500',
  });
  assert.equal(byName?.endpoint, 'http://frps.example.com:29000');
  assert.equal(byName?.matchedBy, 'name');

  const byPort = buildSuspectedFrpcTunnelCandidate({
    proxy: tcpProxy({ name: 'random', localPort: 7400, remotePort: 17400 }),
    frpsEndpoint: 'http://frps.example.com:7500',
  });
  assert.equal(byPort?.endpoint, 'http://frps.example.com:17400');
  assert.equal(byPort?.matchedBy, 'localPort');

  const http = buildSuspectedFrpcTunnelCandidate({
    proxy: tcpProxy({ name: 'anything', type: 'http', localPort: 7400, remotePort: undefined, remoteAddr: 'admin.example.com', customDomains: ['admin.example.com'] }),
    frpsEndpoint: 'http://frps.example.com:7500',
    serverInfo: { vhostHTTPPort: 8080 },
  });
  assert.equal(http?.endpoint, 'http://admin.example.com:8080');

  const https = buildSuspectedFrpcTunnelCandidate({
    proxy: tcpProxy({ name: 'frpc-web', type: 'https', localPort: 8443, remotePort: undefined, remoteAddr: 'secure.example.com', customDomains: ['secure.example.com'] }),
    frpsEndpoint: 'http://frps.example.com:7500',
    serverInfo: { vhostHTTPSPort: 8443 },
  });
  assert.equal(https?.endpoint, 'https://secure.example.com:8443');
  assert.equal(https?.tlsSkipVerify, false);

  // 普通隧道与非 tcp/http/https 协议不提供快捷入口
  assert.equal(
    buildSuspectedFrpcTunnelCandidate({ proxy: tcpProxy({ name: 'ssh', localPort: 22, remotePort: 20022 }), frpsEndpoint: 'http://frps.example.com:7500' }),
    null,
  );
  assert.equal(
    buildSuspectedFrpcTunnelCandidate({ proxy: tcpProxy({ name: 'frpc-secret', type: 'stcp', localPort: 7400, remotePort: undefined }), frpsEndpoint: 'http://frps.example.com:7500' }),
    null,
  );
  assert.equal(
    buildSuspectedFrpcTunnelCandidate({ proxy: tcpProxy({ name: 'frpc', type: 'udp', localPort: 7400, remotePort: 17400 }), frpsEndpoint: 'http://frps.example.com:7500' }),
    null,
  );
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

test('findManagedFrpcForClient 交叉匹配：同一 frps 上不同 frpc 不合并、一个 frpc 不被两个 frps 纳管、离线历史端口不参与', () => {
  const runID = '4b39c07ec5403...';
  const runB = 'run-b-frpc-on-same-host';
  const client = makeClient({ clientID: runID, key: runID, runID, user: '', hostname: 'PC-SHARED', clientIP: '120.202.181.86', online: true });
  const clientB = makeClient({ clientID: runB, key: runB, runID: runB, user: '', hostname: 'PC-SHARED', clientIP: '120.202.181.86', online: true });
  const frpsProxies: ProxyDto[] = [
    tcpProxy({ name: 'a-1', clientId: runID, user: '', localPort: 8080, remotePort: 35064 }),
    tcpProxy({ name: 'a-2', clientId: runID, user: '', localPort: 8081, remotePort: 35774 }),
    tcpProxy({ name: 'a-3', clientId: runID, user: '', localPort: 8082, remotePort: 36010 }),
    tcpProxy({ name: 'b-1', clientId: runB, user: '', localPort: 9001, remotePort: 35494 }),
    tcpProxy({ name: 'b-2', clientId: runB, user: '', localPort: 9002, remotePort: 35495 }),
  ];
  const rel = matchClientProxies(frpsProxies, client);
  assert.deepEqual(rel.map((p) => p.remotePort), [35064, 35774, 36010]);

  const managed = [
    { id: 'm-mx62', kind: 'frpc', name: 'mx62', endpoint: 'http://100.64.1.25:7400', clientId: '', clusterId: 'cl1', upstreamNodeId: 'f1', serverAddr: '121.41.123.129' },
  ];
  // mx62 缓存：3 条在线（与 frps 上的 A 一致）+ 2 条离线历史模板端口（恰好是旁边 frpc B 正在跑的 35494/35495）
  const managedProxies: Record<string, ProxyDto[]> = {
    'm-mx62': [
      tcpProxy({ name: 'a-1', remotePort: 35064, status: 'online' }),
      tcpProxy({ name: 'a-2', remotePort: 35774, status: 'online' }),
      tcpProxy({ name: 'a-3', remotePort: 36010, status: 'online' }),
      tcpProxy({ name: 'old-1', remotePort: 35494, status: 'offline' }),
      tcpProxy({ name: 'old-2', remotePort: 35495, status: 'offline' }),
    ],
  };
  const baseOpts = { frpsId: 'f1', clusterId: 'cl1', candidateEndpoints: [] };
  const crossOpts = {
    ...baseOpts,
    matchedProxies: rel,
    managedProxies,
    frpsProxies,
    frpsHosts: ['121.41.123.129', 'http://frps-a.example.com:7500'],
  };

  // 旧匹配条件（clientId/name/管理端候选地址均未命中）返回 null，解释原 BUG；传入交叉匹配证据后命中 mx62
  assert.equal(findManagedFrpcForClient(managed, client, baseOpts), null);
  assert.equal(findManagedFrpcForClient(managed, client, crossOpts)?.id, 'm-mx62');

  // 同一 frps/同一服务器上的另一 frpc B：在线端口 35494/35495 恰好是 mx62 缓存的离线历史端口 -> 绝不能并入 mx62
  const relB = matchClientProxies(frpsProxies, clientB);
  assert.equal(relB.length, 2);
  assert.equal(findManagedFrpcForClient(managed, clientB, crossOpts), null);

  // 独占分配：A -> m-mx62，B -> null；两个客户端同时认领同一节点时全部 null
  const resolved = resolveExclusiveCrossMatches(managed, [
    { key: 'a', client, opts: crossOpts },
    { key: 'b', client: clientB, opts: crossOpts },
  ]);
  assert.equal(resolved.a?.id, 'm-mx62');
  assert.equal(resolved.b, null);
  const dup = resolveExclusiveCrossMatches(managed, [
    { key: 'a1', client, opts: crossOpts },
    { key: 'a2', client, opts: crossOpts },
  ]);
  assert.equal(dup.a1, null);
  assert.equal(dup.a2, null);

  // 一个 frpc 不可能被两个 frps 纳管：f2 视角（同端口、同主机列表）不能匹配 mx62；严格解析上游为 f2 时对 f1 也排除
  assert.equal(findManagedFrpcForClient(managed, client, { ...crossOpts, frpsId: 'f2' }), null);
  assert.equal(
    findManagedFrpcForClient(managed, client, { ...crossOpts, managedUpstreamFrps: { 'm-mx62': 'f2' } }),
    null,
  );

  // 离线客户端（重启残留的历史 runID）不参与交叉匹配
  const offlineClient = makeClient({ ...client, online: false });
  assert.equal(findManagedFrpcForClient(managed, offlineClient, crossOpts), null);

  // frps 归属一致性：mx62 在线隧道里含一个在当前 frps 上属于其它 clientId 的端口（35494 属于 runB）-> 直接排除
  const conflictedProxies = {
    'm-mx62': [
      tcpProxy({ name: 'a-1', remotePort: 35064, status: 'online' }),
      tcpProxy({ name: 'b-1', remotePort: 35494, status: 'online' }),
    ],
  };
  assert.equal(findManagedFrpcForClient(managed, client, { ...crossOpts, managedProxies: conflictedProxies }), null);

  // 绑定当前 frps 的节点：单个共享端口且节点缓存在线端口数不一致（部分重叠）不匹配；2 个共享端口才匹配
  const bound = { id: 'm-bound', kind: 'frpc', name: 'bound', endpoint: 'http://10.99.99.99:7400', clientId: '', clusterId: 'cl1', upstreamNodeId: null, serverAddr: '121.41.123.129' };
  assert.equal(
    findManagedFrpcForClient([bound], client, {
      ...baseOpts,
      matchedProxies: rel.slice(0, 1),
      managedProxies: { [bound.id]: [tcpProxy({ remotePort: 35064 }), tcpProxy({ remotePort: 35774 })] },
      frpsHosts: ['121.41.123.129'],
    }),
    null,
  );
  assert.equal(
    findManagedFrpcForClient([bound], client, {
      ...baseOpts,
      matchedProxies: rel.slice(0, 2),
      managedProxies: { [bound.id]: [tcpProxy({ remotePort: 35064 }), tcpProxy({ remotePort: 35774 })] },
      frpsHosts: ['121.41.123.129'],
    })?.id,
    'm-bound',
  );
  // 仅同分组、serverAddr 不指向当前 frps：不能确认绑定 -> 不匹配
  const otherFrpsNode = { ...bound, id: 'm-other-frps', upstreamNodeId: null, serverAddr: '10.99.99.99' };
  assert.equal(
    findManagedFrpcForClient([otherFrpsNode], client, {
      ...baseOpts,
      matchedProxies: rel,
      managedProxies: { [otherFrpsNode.id]: managedProxies['m-mx62'] },
      frpsHosts: ['121.41.123.129'],
    }),
    null,
  );
  // 同分并列时不猜测，返回 null
  const bound2 = { ...bound, id: 'm-bound-2', serverAddr: 'frps-a.example.com' };
  assert.equal(
    findManagedFrpcForClient([bound, bound2], client, {
      ...baseOpts,
      matchedProxies: rel.slice(0, 2),
      managedProxies: {
        [bound.id]: [tcpProxy({ remotePort: 35064 }), tcpProxy({ remotePort: 35774 })],
        [bound2.id]: [tcpProxy({ remotePort: 35064 }), tcpProxy({ remotePort: 35774 })],
      },
      frpsHosts: ['121.41.123.129', 'http://frps-a.example.com:7500'],
    }),
    null,
  );

  // 4a：管理端 endpoint 的 host:port 直接指向当前 frps 上属于该客户端的在线隧道端口（无需 frpc 缓存隧道）
  const byEpPort = { id: 'm-ep-port', kind: 'frpc', name: 'ep-port', endpoint: 'http://frps-a.example.com:35064', clientId: '', clusterId: 'cl1', upstreamNodeId: null };
  assert.equal(
    findManagedFrpcForClient([byEpPort], client, { ...baseOpts, matchedProxies: rel, frpsHosts: ['frps-a.example.com'] })?.id,
    'm-ep-port',
  );
  assert.equal(
    findManagedFrpcForClient([{ ...byEpPort, endpoint: 'http://10.88.88.88:35064' }], client, { ...baseOpts, matchedProxies: rel, frpsHosts: ['frps-a.example.com'] }),
    null,
  );

  // 4b：HTTP 隧道 customDomains 交叉匹配（忽略大小写；http vhost 公共端口不参与端口匹配）
  const httpClient = makeClient({ clientID: runID, key: runID, user: '', hostname: 'PC-SHARED' });
  const httpRel = [
    tcpProxy({ name: 'site', type: 'http', clientId: runID, remotePort: 0, customDomains: ['App.Example.com'] }),
    tcpProxy({ name: 'site2', type: 'http', clientId: runID, remotePort: 0, customDomains: ['b.example.com'] }),
  ];
  const mHttp = { id: 'm-http', kind: 'frpc', name: 'mx62-http', endpoint: 'http://100.64.1.26:7400', clientId: '', clusterId: 'cl1', upstreamNodeId: 'f1', serverAddr: '121.41.123.129' };
  assert.equal(
    findManagedFrpcForClient([mHttp], httpClient, {
      ...baseOpts,
      matchedProxies: httpRel,
      managedProxies: {
        [mHttp.id]: [
          tcpProxy({ name: 'site', type: 'http', remotePort: 0, customDomains: ['app.example.com'] }),
          tcpProxy({ name: 'site2', type: 'http', remotePort: 0, customDomains: ['b.example.com'] }),
        ],
      },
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


test('局域网地址识别与 lanEndpoint 推导（仅私有/回环地址，公开 clientIP 不生成）', () => {
  for (const ip of ['10.0.0.8', '172.16.5.4', '172.31.255.1', '192.168.1.10', '127.0.0.1', 'fd12:3456::1', 'fe80::1', '::1']) {
    assert.equal(isLanHost(ip), true, `${ip} 应为局域网地址`);
  }
  for (const ip of ['8.8.8.8', '223.104.38.99', '172.32.0.1', '169.254.169.254', 'example.com', '']) {
    assert.equal(isLanHost(ip), false, `${ip} 不应识别为局域网地址`);
  }
  assert.equal(buildFrpcLanEndpoint({ clientIP: '10.1.1.102' }, 7400), 'http://10.1.1.102:7400');
  assert.equal(buildFrpcLanEndpoint({ clientIP: '2001:db8::10' }, 7400), '');
  assert.equal(buildFrpcLanEndpoint({ clientIP: 'fd00::10' }, 7400), 'http://[fd00::10]:7400');

  const lanRes = resolveFrpcAdminEndpoint({
    client: makeClient({ clientIP: '10.1.1.102' }),
    matchedProxies: [tcpProxy({ name: 'frpc-admin', localPort: 7400, remotePort: 17400 })],
    ...baseFrps,
  });
  assert.equal(lanRes.lanEndpoint, 'http://10.1.1.102:7400');
  assert.equal(lanRes.suggestedEndpoint, 'http://frps.example.com:17400', '推荐隧道地址保持不变，局域网地址通过 lanEndpoint 单独给出');

  const publicRes = resolveFrpcAdminEndpoint({
    client: makeClient({ clientIP: '223.104.38.99' }),
    matchedProxies: [],
    ...baseFrps,
  });
  assert.equal(publicRes.lanEndpoint, '');
  assert.equal(publicRes.suggestedEndpoint, '');

  const noTunnelLan = resolveFrpcAdminEndpoint({
    client: makeClient({ clientIP: '192.168.31.108' }),
    matchedProxies: [tcpProxy({ name: 'ssh', localPort: 22, remotePort: 20022 })],
    ...baseFrps,
  });
  assert.equal(noTunnelLan.lanEndpoint, 'http://192.168.31.108:7400');
  assert.equal(noTunnelLan.suggestedEndpoint, '');
  assert.match(noTunnelLan.adoptNote, /局域网地址/);
});
