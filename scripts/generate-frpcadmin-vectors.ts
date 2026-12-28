/**
 * Generate cross-language golden vectors for `shared/frpcAdmin.ts` by executing the real TS functions.
 * Run: bun scripts/generate-frpcadmin-vectors.ts
 *
 * Output JSON is an array of `{ fn, args, result }`:
 * - `args` is always an array of positional arguments.
 * - `undefined` results are serialized explicitly as `null`.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  buildFrpcAdminCandidates,
  cleanHostInput,
  findManagedFrpcForClient,
  formatHostForUrl,
  isBlockedMetadataHost,
  isValidAdminEndpointUrl,
  matchClientProxies,
  renderAdminAddressTemplate,
  resolveFrpcAdminEndpoint,
  resolveFrpsDialHost,
} from '../shared/frpcAdmin.ts';

const rootDir = path.resolve(import.meta.dir, '..');
const outPath = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(rootDir, 'crates/frp-core/tests/fixtures/frpcadmin_vectors.json');

type Vector = { fn: string; args: unknown[]; result: unknown };
const vectors: Vector[] = [];

function push(fn: string, args: unknown[], result: unknown): void {
  vectors.push({ fn, args, result: result === undefined ? null : result });
}

function makeClient(over: Record<string, any> = {}): Record<string, any> {
  return {
    key: 'c1',
    clientID: 'client-1',
    user: 'ops',
    runID: 'run-1',
    hostname: 'store-pc-01',
    clientIP: '223.104.38.99',
    version: '0.61.0',
    wireProtocol: 'tcp',
    online: true,
    ...over,
  };
}

function tcpProxy(over: Record<string, any> = {}): Record<string, any> {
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

function collectResolveScenario(opts: Record<string, any>, candidateEndpointsOverride?: string[]) {
  const frpsDialOpts = {
    frpsEndpoint: opts.frpsEndpoint,
    ...(opts.frpsServerAddr !== undefined ? { frpsServerAddr: opts.frpsServerAddr } : {}),
    ...(opts.frpsHostOverride !== undefined ? { frpsHostOverride: opts.frpsHostOverride } : {}),
  };
  push('resolveFrpsDialHost', [frpsDialOpts], resolveFrpsDialHost(frpsDialOpts));

  const candOpts: Record<string, any> = {
    proxies: opts.matchedProxies || [],
    frpsEndpoint: opts.frpsEndpoint,
  };
  if (opts.frpsServerAddr !== undefined) candOpts.frpsServerAddr = opts.frpsServerAddr;
  if (opts.frpsHostOverride !== undefined) candOpts.frpsHostOverride = opts.frpsHostOverride;
  if (opts.serverInfo !== undefined) candOpts.serverInfo = opts.serverInfo;
  if (opts.webServerPort !== undefined) candOpts.webServerPort = opts.webServerPort;
  const cands = buildFrpcAdminCandidates(candOpts);
  push('buildFrpcAdminCandidates', [candOpts], cands);

  push('resolveFrpcAdminEndpoint', [opts], resolveFrpcAdminEndpoint(opts));

  const ctxClient: Record<string, any> = {};
  const client = opts.client || {};
  if (client.clientIP !== undefined) ctxClient.clientIP = client.clientIP;
  if (client.hostname !== undefined) ctxClient.hostname = client.hostname;
  if (client.clientID !== undefined) ctxClient.clientID = client.clientID;
  if (client.key !== undefined) ctxClient.key = client.key;

  const tplInputs = [
    opts.addressTemplate,
    'http://{{ frpsHost }}:{{ webServerPort }}/x',
    'http://{{frpsHost}}:{{adminPort}}',
    'http://{{clientIP}}:{{webServerPort}}',
    'https://{{hostname}}:{{adminPort}}/{{clientID}}',
  ].filter((t) => typeof t === 'string') as string[];
  const frpsHostResolved = resolveFrpsDialHost(frpsDialOpts);
  for (const t of tplInputs) {
    const ctx = {
      client: ctxClient,
      frpsHost: frpsHostResolved,
      webServerPort: Number(opts.webServerPort) || 7400,
      ...(cands[0]?.remotePort !== undefined ? { adminRemotePort: cands[0].remotePort } : {}),
    };
    const rendered = renderAdminAddressTemplate(t, ctx);
    push('renderAdminAddressTemplate', [t, ctx], rendered);
    push('isValidAdminEndpointUrl', [rendered], isValidAdminEndpointUrl(rendered));
  }

  const matchClient = {
    ...(client.clientID !== undefined ? { clientID: client.clientID } : {}),
    ...(client.key !== undefined ? { key: client.key } : {}),
    ...(client.user !== undefined ? { user: client.user } : {}),
  };
  const proxiesForMatch = opts.matchedProxies || [];
  push('matchClientProxies', [proxiesForMatch, matchClient], matchClientProxies(proxiesForMatch, matchClient));
  // Also test against all scenario proxies (not only matched) so ownership fallback is exercised.

  const candidateEndpoints = candidateEndpointsOverride ?? cands.map((c: any) => c.endpoint);
  const managed = buildManagedPool(client, candidateEndpoints);
  const findOpts = {
    frpsId: opts.frpsIdForTest || 'f1',
    clusterId: opts.clusterIdForTest || 'cl1',
    candidateEndpoints,
  };
  const findClient: Record<string, any> = {};
  if (client.clientID !== undefined) findClient.clientID = client.clientID;
  if (client.key !== undefined) findClient.key = client.key;
  if (client.hostname !== undefined) findClient.hostname = client.hostname;
  push('findManagedFrpcForClient', [managed, findClient, findOpts], findManagedFrpcForClient(managed, findClient, findOpts));

  // Second find variant with different cluster / candidateEndpoints omitted
  const findOpts2 = { frpsId: 'other-frps', clusterId: 'cl-other' };
  push('findManagedFrpcForClient', [managed, findClient, findOpts2], findManagedFrpcForClient(managed, findClient, findOpts2));
}

function buildManagedPool(client: Record<string, any>, candidateEndpoints: string[]): any[] {
  const cid = client.clientID || 'client-1';
  const ep0 = candidateEndpoints[0] || 'http://frps.example.com:17400';
  const ep1 = candidateEndpoints[1] || 'http://frps.example.com:17401';
  return [
    { id: 'm1', kind: 'frpc', name: 'renamed-node', endpoint: ep0 + '/', clientId: '', clusterId: 'cl1', upstreamNodeId: 'f1' },
    { id: 'm2', kind: 'frpc', name: cid, endpoint: 'http://other:7400', clientId: cid, clusterId: 'cl-other', upstreamNodeId: 'other-up' },
    { id: 'm3', kind: 'frpc', name: 'by-cid-up', endpoint: ep1.toUpperCase(), clientId: cid, clusterId: 'cl1', upstreamNodeId: 'f1' },
    { id: 'm4', kind: 'frpc', name: client.hostname || 'host-x', endpoint: 'http://other2:7400', clusterId: 'cl1', upstreamNodeId: 'f2' },
    { id: 'm5', kind: 'frps', name: cid, endpoint: ep0, clientId: cid, clusterId: 'cl1', upstreamNodeId: 'f1' },
    { id: 'm6', kind: '', name: cid, endpoint: ep0, clientId: '', clusterId: 'cl1' },
  ];
}

function buildFixedScenarios() {
  // ---- Scenarios mirroring tests/admin-tunnel.test.ts ----
  {
    const proxies = [
      tcpProxy({ name: 'ssh', localPort: 22, remotePort: 20022 }),
      tcpProxy({ name: 'web-biz', type: 'http', localPort: 8080, remoteAddr: 'shop.example.com', customDomains: ['shop.example.com'], remotePort: undefined }),
      tcpProxy({ name: 'frpc-admin', localPort: 7400, remotePort: 17400 }),
    ];
    collectResolveScenario({ client: makeClient(), matchedProxies: proxies, ...baseFrps });
  }
  {
    const p = {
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
    push('buildFrpcAdminCandidates', [{ proxies: [p], frpsEndpoint: 'http://1.2.3.4:7500' }], buildFrpcAdminCandidates({ proxies: [p], frpsEndpoint: 'http://1.2.3.4:7500' }));
    collectResolveScenario({ client: makeClient(), matchedProxies: [p], frpsEndpoint: 'http://1.2.3.4:7500' });
  }
  {
    const proxies = [
      tcpProxy({ name: 'frpc-admin', localPort: 19000, remotePort: 29000 }),
      tcpProxy({ name: 'admin-panel', localPort: 8080, remotePort: 28080 }),
      tcpProxy({ name: 'frpc-remote-desktop', localPort: 3389, remotePort: 23389 }),
      tcpProxy({ name: 'web-server-ssh', localPort: 22, remotePort: 20022 }),
    ];
    collectResolveScenario({ client: makeClient(), matchedProxies: proxies, frpsEndpoint: 'http://frps.example.com' });
  }
  {
    const proxies = [
      tcpProxy({ name: 'admin-http', type: 'http', localPort: 7400, remotePort: undefined, remoteAddr: 'admin1.example.com', customDomains: ['admin1.example.com'] }),
      tcpProxy({ name: 'admin-https', type: 'https', localPort: 7400, remotePort: undefined, remoteAddr: 'admin2.example.com', customDomains: ['admin2.example.com'] }),
    ];
    collectResolveScenario({ client: makeClient(), matchedProxies: proxies, frpsEndpoint: 'https://frps.example.com:7500', serverInfo: { vhostHTTPPort: 8080, vhostHTTPSPort: 443 } });
    collectResolveScenario({
      client: makeClient(),
      matchedProxies: [tcpProxy({ name: 'sub-admin', type: 'http', localPort: 7400, remotePort: undefined, customDomains: undefined, subdomain: 'edge01' })],
      frpsEndpoint: 'https://frps.example.com',
      serverInfo: { vhostHTTPPort: 80, subdomainHost: 't.example.com' },
    });
    collectResolveScenario({
      client: makeClient(),
      matchedProxies: [tcpProxy({ name: 'sub-https', type: 'https', localPort: 7400, remotePort: undefined, customDomains: undefined, subdomain: 'edge02' })],
      frpsEndpoint: 'https://frps.example.com',
      serverInfo: { vhostHTTPPort: 80, vhost_https_port: 8443, subdomain_host: 't.example.com' },
    });
  }
  {
    collectResolveScenario({ client: makeClient(), matchedProxies: [tcpProxy({ name: 'ssh', localPort: 22, remotePort: 20022 })], ...baseFrps });
    collectResolveScenario({ client: makeClient({ online: false }), matchedProxies: [tcpProxy({ name: 'frpc-admin', localPort: 7400, remotePort: 17400 })], ...baseFrps });
    collectResolveScenario({ client: makeClient(), matchedProxies: [tcpProxy({ name: 'frpc-admin', localPort: 7400, remotePort: 17400, status: 'offline' })], ...baseFrps });
    collectResolveScenario({ client: makeClient({ online: false }), matchedProxies: [], ...baseFrps });
  }
  {
    for (const opts of [
      { frpsEndpoint: 'http://frps.example.com:7500', frpsServerAddr: '10.0.0.5' },
      { frpsEndpoint: 'http://0.0.0.0:7500', frpsServerAddr: '10.0.0.5' },
      { frpsEndpoint: 'http://frps.example.com:7500', frpsHostOverride: '2001:db8::10' },
      { frpsEndpoint: 'demo://demo-node-1:7500', frpsServerAddr: '10.0.0.9' },
      { frpsEndpoint: 'http://[::1]:7500', frpsServerAddr: '2001:db8::5' },
    ]) {
      push('resolveFrpsDialHost', [opts], resolveFrpsDialHost(opts));
    }
    collectResolveScenario({
      client: makeClient(),
      matchedProxies: [tcpProxy({ name: 'frpc-admin', localPort: 7400, remotePort: 17400 })],
      frpsEndpoint: 'http://0.0.0.0:7500',
      frpsHostOverride: '2001:db8::10',
    });
  }
  {
    const base = {
      client: makeClient({ clientID: 'cli x' }),
      matchedProxies: [tcpProxy({ name: 'frpc-admin', localPort: 7400, remotePort: 17400 })],
      ...baseFrps,
    };
    collectResolveScenario({ ...base, addressTemplate: 'http://{{clientIP}}:7400' });
    collectResolveScenario({ ...base, addressTemplate: 'http://{{frpsHost}}:{{adminPort}}' });
    collectResolveScenario({ ...base, matchedProxies: [], addressTemplate: 'http://{{frpsHost}}:{{adminPort}}' });
    const ctx = { client: {}, frpsHost: 'a.com', webServerPort: 7400 };
    push('renderAdminAddressTemplate', ['http://{{ frpsHost }}:{{ webServerPort }}/x', ctx], renderAdminAddressTemplate('http://{{ frpsHost }}:{{ webServerPort }}/x', ctx));
  }
  {
    const opts = {
      proxies: [tcpProxy({ name: 'evil-http', type: 'http', localPort: 7400, remotePort: undefined, customDomains: ['169.254.169.254'] })],
      frpsEndpoint: 'http://169.254.169.254:7500',
      frpsHostOverride: 'metadata.google.internal',
    };
    push('buildFrpcAdminCandidates', [opts], buildFrpcAdminCandidates(opts));
    collectResolveScenario({ ...opts, matchedProxies: opts.proxies, client: makeClient() });
  }
  {
    const client = makeClient({ clientID: 'A', key: 'kA', user: 'shared-user' });
    const proxies = [
      tcpProxy({ name: 'a-admin', clientId: 'A', localPort: 7400, remotePort: 17001 }),
      tcpProxy({ name: 'b-admin', clientId: 'B', user: 'shared-user', localPort: 7400, remotePort: 17002 }),
      tcpProxy({ name: 'no-cid', clientId: '', user: 'shared-user', localPort: 22, remotePort: 17003 }),
    ];
    push('matchClientProxies', [proxies, client], matchClientProxies(proxies, client));
    push('matchClientProxies', [proxies.slice(1), { clientID: 'C', key: 'kC', user: 'shared-user' }], matchClientProxies(proxies.slice(1), { clientID: 'C', key: 'kC', user: 'shared-user' }));
    const managed = [
      { id: 'm1', kind: 'frpc', name: 'renamed-node', endpoint: 'http://frps.example.com:17001/', clientId: '', clusterId: 'cl1', upstreamNodeId: 'f1' },
      { id: 'm2', kind: 'frpc', name: 'B', endpoint: 'http://other:7400', clientId: '', clusterId: 'cl1', upstreamNodeId: 'f1' },
    ];
    for (const [cl, opts] of [
      [{ clientID: 'A', key: 'kA' }, { frpsId: 'f1', clusterId: 'cl1', candidateEndpoints: ['http://frps.example.com:17001'] }],
      [{ clientID: 'B', key: 'kB' }, { frpsId: 'f1', clusterId: 'cl1', candidateEndpoints: [] }],
      [{ clientID: 'Z', key: 'kZ' }, { frpsId: 'f1', clusterId: 'cl1' }],
    ] as Array<[Record<string, any>, Record<string, any>]>) {
      push('findManagedFrpcForClient', [managed, cl, opts], findManagedFrpcForClient(managed, cl, opts));
    }
  }

  // ---- Targeted edge cases for each exported helper ----
  for (const h of [
    '169.254.169.254', ' 169.254.169.254 ', '[169.254.169.254]', 'METADATA.GOOGLE.INTERNAL', 'metadata', '[METADATA]',
    '::ffff:169.254.169.254', 'fd00:ec2::254', 'FD00:EC2::254', '[fd00:ec2::254]', '169.254.169.254:80',
    'example.com', '', '  ', '127.0.0.1', 'metadata.example.com',
  ]) {
    push('isBlockedMetadataHost', [h], isBlockedMetadataHost(h));
  }

  for (const h of [
    '2001:db8::1', '[2001:db8::1]', '  [::1]  ', '[', ']', '[]', '', 'example.com', 'EXAMPLE.com', '::', '0.0.0.0',
    '[[::1]]', '::ffff:169.254.169.254', 'fe80::1%eth0', ' host:port ',
  ]) {
    push('formatHostForUrl', [h], formatHostForUrl(h));
  }

  for (const h of [
    'http://example.com:7500', 'https://[2001:db8::1]:7500/path', 'http://0x7f.0.0.1:7500', 'http://2130706433:7500',
    'demo://Example.COM:7500/x', 'HTTP://EXAMPLE.COM:7500', 'http://例子.cn:8080/a', 'http://[::ffff:169.254.169.254]:7500',
    '[::1]:7500', 'example.com:7500/path', 'example.com:abc', 'http://user:pass@example.com:7500/',
    'http://', 'http://host/', '  http://a.b:1  ', 'foo://Bar.COM:99/z', 'foo:Bar', '', '   ', 'a:b:c', '[::1]',
    'http://0.0.0.0:7500', 'http://metadata:7500', 'http:///path', 'http://host:abc:def',
  ]) {
    push('cleanHostInput', [h], cleanHostInput(h));
  }

  for (const u of [
    'http://example.com:7400', 'https://example.com', 'ftp://example.com:21', 'ws://example.com', 'HTTP://EXAMPLE.COM:7400',
    'http://169.254.169.254:7400', 'http://metadata.google.internal/', 'http://metadata/', 'http://[fd00:ec2::254]/',
    'http://[::ffff:169.254.169.254]/', 'http://[::ffff:a9fe:a9fe]/', 'http://[::1]:7400/admin', 'http://host:', 'http://host:/',
    'http://host:/admin', 'http://host:7400/', 'http://host:abc', 'http://host:70000', 'http://host:08080', 'http:example.com:7400',
    'http:///path', 'http://user:pw@example.com:7400', 'http://user:pw@host:7400', 'http://0x7f000001:7400', 'http://例子.cn:8080',
    'http://{{ClientIP}}:7400', 'http://host:portx', 'http://[::1]:', '  http://example.com:7400  ', '', 'not a url',
  ]) {
    push('isValidAdminEndpointUrl', [u], isValidAdminEndpointUrl(u));
  }

  // `replace` special `$` patterns + encodeURIComponent behavior
  const specialClients = [
    { clientIP: '$&', hostname: '$`', clientID: 'id$&$', key: 'k$' },
    { clientIP: '', hostname: 'fallback-host', clientID: '', key: 'key/with?chars=ü中文$&' },
    { clientIP: '1.2.3.4', hostname: '', clientID: 'a b/c?d=e&f+g%h中文!', key: '' },
    { clientID: '   ', key: '   ' },
    {},
  ];
  for (const client of specialClients) {
    for (const tpl of [
      'http://{{clientIP}}:7400/{{hostname}}',
      'http://{{frpsHost}}:{{adminPort}}?id={{clientID}}&k={{webServerPort}}',
      '{{ clientIP }}{{ hostname }}{{ clientID }}{{ frpsHost }}{{ webServerPort }}{{ adminPort }}',
      '{{clientIP}}-$\'-$`-$&-$$-$1-{{clientIP}}',
      'http://{{hostname}}:{{webServerPort}}',
      'http://{{ClientIP}}:{{frpshost}}',
      'http://{{frpsHost}}:{{adminPort}}',
    ]) {
      const ctx = { client, frpsHost: '2001:db8::99', webServerPort: 7400, adminRemotePort: 0 };
      push('renderAdminAddressTemplate', [tpl, ctx], renderAdminAddressTemplate(tpl, ctx));
      const ctx2 = { client, frpsHost: '2001:db8::99', webServerPort: 7500, adminRemotePort: 17400 };
      push('renderAdminAddressTemplate', [tpl, ctx2], renderAdminAddressTemplate(tpl, ctx2));
    }
  }

  // Template resolution nuances: hostname template vs clientIP template, invalid URLs, online !== false, etc.
  const tplList = [
    'http://{{hostname}}:{{webServerPort}}',
    'http://{{hostname}}:{{adminPort}}',
    'http://{{clientIP}}:{{webServerPort}}',
    'http://{{clientIP}}',
    'http://{{frpsHost}}:{{adminPort}}',
    'http://{{frpsHost}}:',
    'https://{{frpsHost}}:{{webServerPort}}/admin',
    '  http://{{frpsHost}}:{{webServerPort}}  ',
    'ftp://{{frpsHost}}:21',
    'http://{{ clientIP }}:{{ webServerPort }}',
  ];
  for (const tpl of tplList) {
    for (const online of [true, false, undefined]) {
      for (const clientPatch of [{ clientIP: '5.6.7.8', hostname: 'h1.example.com', clientID: 'a b' }, { clientIP: '', hostname: '' }]) {
        const client = makeClient({ ...clientPatch, ...(online !== undefined ? { online } : {}) });
        if (online === undefined) delete client.online;
        const best = tcpProxy({ name: 'frpc-admin', localPort: 7400, remotePort: 17400 });
        const httpBest = tcpProxy({ name: 'h-admin', type: 'http', localPort: 7400, customDomains: ['adm.example.com'], remotePort: undefined });
        collectResolveScenario({
          client,
          matchedProxies: tpl.includes('adminPort') && tpl.includes('webServerPort') ? [best, httpBest] : tpl.includes('adminPort') ? [best] : tpl.includes('hostname') && !tpl.includes('adminPort') ? [] : [best],
          ...baseFrps,
          addressTemplate: tpl,
        });
      }
    }
  }

  for (const ctx of [
    { client: { clientIP: "$'", hostname: '$$', clientID: 'c', key: 'k' }, frpsHost: 'a.com' },
    { client: { clientIP: '1.2.3.4' }, frpsHost: 'a.com', webServerPort: null },
    { client: { clientIP: '1.2.3.4' }, frpsHost: 'a.com', webServerPort: '7400' },
  ]) {
    const t = 'http://{{clientIP}}:{{webServerPort}}/{{hostname}}';
    push('renderAdminAddressTemplate', [t, ctx], renderAdminAddressTemplate(t, ctx));
  }

  // Ownership / strict `enabled === false` / status / config+raw port fallbacks / dedup >8 candidates
  const ownershipProxies = [
    tcpProxy({ name: 'p1', clientId: '', user: 'ops', localPort: 7400 }),
    tcpProxy({ name: 'p2', clientId: 'other', user: 'ops', localPort: 7400 }),
    tcpProxy({ name: 'p3', clientId: 'key-1', user: 'other', localPort: 7400 }),
    tcpProxy({ name: 'p4', clientId: 0 as any, user: 'ops', localPort: 7400 }),
    tcpProxy({ name: 'p5', clientId: undefined, user: 'ops', localPort: 7400 }),
    tcpProxy({ name: 'p6', clientId: 'k', user: 'ops', localPort: 7400 }),
  ];
  for (const cl of [
    { clientID: 'k', key: 'key-1', user: 'ops' },
    { clientID: '', key: '', user: 'ops' },
    { clientID: '', key: 'key-1', user: 'ops' },
    { clientID: '', user: 'ops' },
    { clientID: 'none', user: '' },
    { user: 'ops' },
  ]) {
    push('matchClientProxies', [ownershipProxies, cl], matchClientProxies(ownershipProxies, cl));
  }

  const portFallbackProxies = [
    { name: 'frpc-admin', type: 'tcp', status: 'online', config: { tcp: { localPort: '7400' } }, raw: { conf: { remote_port: '18001' } } },
    { name: 'frpc-admin', type: 'tcp', status: 'online', config: { tcp: { local_port: 7400 } }, raw: { local_port: 9999, conf: { remotePort: 18002 } } },
    { name: 'frpc-admin', type: 'tcp', status: 'online', raw: { local_port: 7400, remote_port: 18003 } },
    { name: 'frpc-admin', type: 'tcp', status: 'online', raw: { localPort: 7400, remotePort: 18004 } },
    { name: 'frpc-admin', type: 'tcp', status: 'online', raw: { tcp: { localPort: 7400, remotePort: 18005 } } },
    { name: 'frpc-admin', type: 'tcp', status: 'online', raw: { conf: { local_port: 7400 }, remotePort: 18006 } }, // rawConf={local_port} shadows raw.remote_port for local but remotePort falls to raw.remotePort? trace real TS!
    { name: 'frpc-admin', type: 'tcp', status: 'online', localAddr: '127.0.0.1:7400', remoteAddr: 'http://x:18007', localPort: 0, remotePort: 0 },
    { name: 'frpc-admin', type: 'tcp', status: 'online', localAddr: '127.0.0.1:7400', remoteAddr: '[::1]:18008', localPort: 'abc', remotePort: null },
    { name: 'frpc-admin', type: 'tcp', status: 'online', localPort: 7400, remotePort: 18009, enabled: 0 as any, status2: 'x' },
    { name: 'frpc-admin', type: 'tcp', status: 'online', localPort: 7400, remotePort: 18010, enabled: false },
    { name: 'frpc-admin', type: 'tcp', status: 'disabled', localPort: 7400, remotePort: 18011 },
    { name: 'frpc-admin', type: 'tcp', status: 'unknown', localPort: 7400, remotePort: 18012 },
    { name: 'frpc-admin', type: 'tcp', status: 'running', localPort: 7400, remotePort: 18013 },
    { name: 'frpc-admin', type: 'tcp', status: 'success', localPort: 7400, remotePort: 18014 },
    { name: 'frpc-admin', type: 'tcp', status: '', localPort: 7400, remotePort: 18015 },
    { name: 'frpc-admin', type: 'TCP', status: 'ONLINE', localPort: 7400, remotePort: 18016 },
  ];
  push('buildFrpcAdminCandidates', [{ proxies: portFallbackProxies, frpsEndpoint: 'http://frps.example.com' }], buildFrpcAdminCandidates({ proxies: portFallbackProxies, frpsEndpoint: 'http://frps.example.com' }));

  // Dedup + cap at 8 + sorting priority
  const manyProxies: any[] = [];
  for (let i = 0; i < 14; i++) {
    manyProxies.push(tcpProxy({ name: `frpc-admin-${i}`, localPort: 7400, remotePort: 20000 + (i % 5), status: i % 3 === 0 ? 'offline' : 'online' }));
  }
  for (let i = 0; i < 4; i++) {
    manyProxies.push(tcpProxy({ name: `frpc-web-${i}`, localPort: 19000 + i, remotePort: 21000 + i, status: 'online' }));
  }
  push('buildFrpcAdminCandidates', [{ proxies: manyProxies, frpsEndpoint: 'http://frps.example.com' }], buildFrpcAdminCandidates({ proxies: manyProxies, frpsEndpoint: 'http://frps.example.com' }));

  // cleanDomain edge cases via http/https candidates
  const domainInputs: any[] = [
    'HTTP://Admin.Example.COM.:8080/path', 'https://u@a@sub.example.com:443/x', '[2001:db8::1]:8080', '[2001:db8::1',
    '[', ']', '[]', 'foo:bar', 'foo:bar:baz', 'a_b.example.com', '-bad.example.com', 'bad-.example.com', 'a..b.com',
    'example.com..', '.example.com', '999.999.999.999', '169.254.169.254', '[::ffff:169.254.169.254]', 'metadata',
    'a'.repeat(64) + '.com', 'a'.repeat(63) + '.com', 'a.'.repeat(130) + 'com', 'xn--fsqu00a.cn', 'UPPER.com', 'a@b@c.com',
  ];
  for (const d of domainInputs) {
    const opts = {
      proxies: [tcpProxy({ name: 'd-test', type: 'http', localPort: 7400, customDomains: [d], remotePort: undefined })],
      frpsEndpoint: 'http://frps.example.com',
    };
    push('buildFrpcAdminCandidates', [opts], buildFrpcAdminCandidates(opts));
  }

  // findManagedFrpcForClient priority cases
  const findNodes = [
    { id: 'n1', kind: 'frpc', name: 'cid-1', endpoint: 'http://a:1/', clientId: 'cid-1', clusterId: 'c1', upstreamNodeId: 'f2' },
    { id: 'n2', kind: 'frpc', name: 'renamed', endpoint: 'http://a:1/', clientId: 'cid-1', clusterId: 'c1', upstreamNodeId: 'f1' },
    { id: 'n3', kind: 'frpc', name: 'other', endpoint: 'HTTP://A:1', clientId: 'other', clusterId: 'c1', upstreamNodeId: 'f1' },
    { id: 'n4', kind: 'other', name: 'cid-1', endpoint: 'http://a:1', clientId: 'cid-1', clusterId: 'c1', upstreamNodeId: 'f1' },
    { id: 'n5', kind: '', name: 'host-h', endpoint: 'http://a:1///', clusterId: 'c2', upstreamNodeId: 'f3' },
  ];
  for (const opts of [
    { frpsId: 'f1', clusterId: 'c1', candidateEndpoints: ['http://a:1'] },
    { frpsId: 'f9', clusterId: 'c1', candidateEndpoints: ['http://a:1/'] },
    { frpsId: 'f9', clusterId: 'c9', candidateEndpoints: ['HTTP://A:1///', ''] },
    { frpsId: 'f9', clusterId: 'c9' },
  ]) {
    for (const cl of [{ clientID: 'cid-1', key: 'k' }, { clientID: '', key: '', hostname: 'host-h' }, { clientID: 'none' }]) {
      push('findManagedFrpcForClient', [findNodes, cl, opts], findManagedFrpcForClient(findNodes, cl, opts));
    }
  }
}

// Deterministic PRNG: mulberry32
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return function next(): number {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rnd = mulberry32(0x5eed2026);
function pick<T>(arr: readonly T[]): T {
  return arr[Math.floor(rnd() * arr.length)];
}
function chance(p: number): boolean {
  return rnd() < p;
}
function int(min: number, max: number): number {
  return min + Math.floor(rnd() * (max - min + 1));
}
function maybeUndefined<T>(v: T, p = 0.25): T | undefined {
  return chance(p) ? undefined : v;
}
function compactObj(obj: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

const FRPS_ENDPOINTS = [
  'http://frps.example.com:7500',
  'https://frps.example.com:7500',
  'http://0.0.0.0:7500',
  'http://[::]:7500',
  'http://[::1]:7500',
  'http://169.254.169.254:7500',
  'http://metadata.google.internal:7500',
  'http://metadata:7500',
  'demo://demo-frps-1:7500',
  'demo://127.0.0.1:7000/api',
  '',
  'not a url',
  'frps.example.com:7500/path',
  'HTTP://FRPS.EXAMPLE.COM:7500',
  'http://10.1.2.3:7500',
];

const SERVER_ADDRS = ['10.0.0.5', 'frps.example.com', '0.0.0.0', '::', '[2001:db8::5]', undefined, '', '169.254.169.254'];
const HOST_OVERRIDES = [undefined, '', '2001:db8::10', '[2001:db8::10]', '[::1]:7500', '10.1.1.1:7500', 'override.example.com', '0.0.0.0', 'metadata', '169.254.169.254', 'demo://ov.example:1'];
const WEB_PORTS: any[] = [undefined, 7400, 7500, 8080, '7500', 0, null, -5, 'abc', 65535, 65536];

const ADDRESS_TEMPLATES: Array<string | undefined> = [
  undefined,
  '',
  '   ',
  'http://{{frpsHost}}:{{adminPort}}',
  'http://{{ frpsHost }}:{{ webServerPort }}/x',
  'http://{{clientIP}}:7400',
  'https://{{hostname}}:8443',
  'http://{{frpsHost}}:{{webServerPort}}/{{clientID}}',
  'https://{{clientIP}}:{{adminPort}}',
  'ftp://{{frpsHost}}:21',
  'http://{{frpsHost}}:{{adminPort}}?id={{clientID}}',
  'http://{{clientID}}:7400',
  'http://{{ClientIP}}:7400',
  'http://{{frpsHost}}:{{webServerPort}}',
  'http://{{frpsHost}}:{{adminPort}}/{{clientIP}}',
  'https://{{frpsHost}}:{{adminPort}}/{{hostname}}',
];

const CLIENT_IPS = ['223.104.38.99', '10.0.0.5', '2001:db8::1', '::1', '169.254.169.254', 'host.example.com', '192.168.1.20', '', undefined, '$&'];
const HOSTNAMES = ['store-pc-01', 'edge-02', 'pc.local', '2001:db8::abcd', '', undefined, '主机-01', '$`'];
const CLIENT_IDS = ['client-1', 'A', 'B', 'cli x', 'cli/ü?x=1', '', undefined, 'key-1'];
const KEYS = ['k1', 'kA', 'key-1', 'c1', '', undefined];
const USERS = ['ops', 'shared-user', 'alice', '', undefined];

const PROXY_TYPES = ['tcp', 'tcp', 'http', 'https', 'udp', 'stcp', 'TCP', 'HTTPS', 'Http'];
const PROXY_STATUSES = ['online', 'running', 'success', 'unknown', 'offline', 'disabled', '', 'OFFLINE', undefined];
const LOCAL_PORTS: any[] = [7400, 22, 3389, 7500, 8080, 19000, 0, undefined, '7400', null, -1, 65536];
const REMOTE_PORTS: any[] = [20022, 17400, 0, undefined, '17401', null, 70000, 17001, 17002];
const NAMES = [
  'frpc-admin', 'frpc_web', 'webserver', 'frpc-webadmin', 'admin-frpc', 'web-server-ssh',
  'frpc-remote-desktop', 'frpc-dashboard', 'frpc-console', 'frpc-manage', 'frpc-mgmt', 'frpc-mgmt-x',
  'my-frpc-admin', 'xfrpc-admin', 'admin-panel', 'ssh', 'web-biz', 'frpc_admin_web', 'frpc-web',
  'web_frpc', 'dashboard-frpc', 'FRPC-ADMIN', 'name.with.dots-frpc', 'console-frpc',
];
const CUSTOM_DOMAINS: any[] = [
  ['admin.example.com'],
  ['https://Foo.Example.COM:8080/path'],
  ['user@sub.example.com:7400'],
  ['169.254.169.254'],
  ['metadata.google.internal'],
  ['[2001:db8::1]:8080'],
  ['2001:db8::2'],
  ['999.999.999.999'],
  ['bad domain.com'],
  ['a.example.com', 'b.example.com'],
  ['bad domain', 'good.example.com'],
  [],
  undefined,
  null,
];
const SUBDOMAINS = ['edge01', 'foo_bar', '', undefined, 'a.b', 'metadata'];

function randomProxy(): Record<string, any> {
  const type = pick(PROXY_TYPES);
  const localPort = pick(LOCAL_PORTS);
  const remotePort = pick(REMOTE_PORTS);
  const useAddr = chance(0.5);
  const useRaw = chance(0.2);
  const useConfig = chance(0.2);
  const p: Record<string, any> = {
    name: pick(NAMES),
    type,
    localPort,
    remotePort,
    localAddr: useAddr ? `127.0.0.1:${localPort ?? 7400}` : maybeUndefined(`127.0.0.1:${localPort ?? 7400}`),
    remoteAddr: useAddr ? `:${remotePort ?? 17400}` : maybeUndefined(pick([':17400', ':20022', 'shop.example.com', '', ':abc'])),
    customDomains: pick(CUSTOM_DOMAINS),
    subdomain: pick(SUBDOMAINS),
    clientId: pick(['client-1', 'client-2', 'A', 'B', 'key-1', '', undefined]),
    user: pick(USERS),
    status: pick(PROXY_STATUSES),
  };
  if (chance(0.15)) p.enabled = pick([false, true, 0, 1]);
  if (useRaw) {
    p.raw = pick([
      { conf: { local_port: 7400, remote_port: int(17000, 18000) } },
      { local_port: 7400 },
      { tcp: { localPort: 7400, remotePort: 17400 } },
      { localPort: '7400', remotePort: '17402' },
      {},
    ]);
    if (chance(0.5)) p.localPort = undefined;
    if (chance(0.5)) p.remotePort = undefined;
    if (chance(0.5)) p.localAddr = '';
  }
  if (useConfig) {
    p.config = pick([
      { tcp: { localPort: 7400, remotePort: 17405 } },
      { http: { localPort: 7400 } },
      { https: { local_port: 7400 } },
    ]);
  }
  return compactObj(p);
}

function randomServerInfo(): any {
  return pick([
    undefined,
    null,
    {},
    { vhostHTTPPort: 80, vhostHTTPSPort: 443, subdomainHost: 't.example.com' },
    { vhostHTTPPort: 8080, vhostHTTPSPort: 8443, subdomainHost: 't.example.com' },
    { vhost_http_port: 8080, vhost_https_port: 8443, subdomain_host: 'sub.example.com' },
    { vhostHTTPPort: 0, vhostHTTPSPort: 0 },
    { vhostHTTPPort: '8080', vhostHTTPSPort: 'bad', subdomainHost: '' },
    { vhostHTTPPort: null, vhost_http_port: 8088, vhostHTTPSPort: 443 },
  ]);
}

function randomManagedNodes(client: Record<string, any>, candidateEndpoints: string[], frpsId: string, clusterId: string): any[] {
  const n = int(0, 8);
  const list: any[] = [];
  for (let i = 0; i < n; i++) {
    const endpointBase = candidateEndpoints.length && chance(0.6) ? pick(candidateEndpoints) : `http://m${i}.example.com:${int(7400, 7500)}`;
    const suffix = pick(['', '/', '///', ' ']);
    list.push(compactObj({
      id: `mn-${i}`,
      kind: pick(['frpc', undefined, '', 'frps']),
      name: pick([client.clientID, client.key, client.hostname, `node-${i}`, 'renamed']),
      endpoint: endpointBase + suffix,
      clientId: pick([client.clientID, client.key, 'other-client', '', undefined]),
      clusterId: pick([clusterId, 'cl-other', undefined]),
      upstreamNodeId: pick([frpsId, 'frps-other', null, undefined, '']),
      extraField: i, // ensure returned node keeps extra properties verbatim
    }));
  }
  return list;
}

function buildRandomCases() {
  for (let i = 0; i < 300; i++) {
    const client = compactObj({
      key: pick(KEYS),
      clientID: pick(CLIENT_IDS),
      user: pick(USERS),
      hostname: pick(HOSTNAMES),
      clientIP: pick(CLIENT_IPS),
      online: chance(0.7) ? (chance(0.75) ? true : false) : undefined,
    });
    const proxyCount = int(0, 12);
    const proxies = Array.from({ length: proxyCount }, () => randomProxy());
    const frpsEndpoint = pick(FRPS_ENDPOINTS);
    const frpsServerAddr = pick(SERVER_ADDRS);
    const frpsHostOverride = pick(HOST_OVERRIDES);
    const serverInfo = randomServerInfo();
    const webServerPort = pick(WEB_PORTS);
    const addressTemplate = pick(ADDRESS_TEMPLATES);
    const frpsId = `frps-${int(1, 3)}`;
    const clusterId = pick(['cl1', 'cl2']);

    const matched = matchClientProxies(proxies, client);
    push('matchClientProxies', [proxies, client], matched);

    // Also resolve using ALL proxies (both filtered & unfiltered paths in TS callers) plus candidateEndpoint derivation
    const matchedProxiesForResolve = chance(0.5) ? matched : proxies;
    const opts = compactObj({
      client,
      matchedProxies: matchedProxiesForResolve,
      frpsEndpoint,
      frpsServerAddr,
      frpsHostOverride,
      serverInfo,
      webServerPort,
      addressTemplate,
      frpsIdForTest: frpsId,
      clusterIdForTest: clusterId,
    });

    const dialOpts = compactObj({ frpsEndpoint, frpsServerAddr, frpsHostOverride });
    push('resolveFrpsDialHost', [dialOpts], resolveFrpsDialHost(dialOpts));

    const candOpts = compactObj({ proxies: matchedProxiesForResolve, frpsEndpoint, frpsServerAddr, frpsHostOverride, serverInfo, webServerPort });
    const cands = buildFrpcAdminCandidates(candOpts);
    push('buildFrpcAdminCandidates', [candOpts], cands);

    const resolution = resolveFrpcAdminEndpoint(opts);
    push('resolveFrpcAdminEndpoint', [opts], resolution);

    // Explicit helper vectors derived from the same scenario (mirrors DiscoverClientsModal + topology + app call shapes)
    const frpsHost = resolveFrpsDialHost(dialOpts);
    const wp = Number(webServerPort) || 7400;
    const tplForRender = typeof addressTemplate === 'string' && addressTemplate.trim() ? addressTemplate : pick(ADDRESS_TEMPLATES.filter((t): t is string => typeof t === 'string' && t.length > 0));
    const renderCtx = compactObj({
      client: compactObj({ clientIP: client.clientIP, hostname: client.hostname, clientID: client.clientID, key: client.key }),
      frpsHost,
      webServerPort: wp,
      adminRemotePort: cands[0]?.remotePort,
    });
    push('renderAdminAddressTemplate', [tplForRender, renderCtx], renderAdminAddressTemplate(tplForRender, renderCtx));
    const rendered = renderAdminAddressTemplate(tplForRender, renderCtx);
    push('isValidAdminEndpointUrl', [rendered], isValidAdminEndpointUrl(rendered));

    // Host helpers exercised on scenario values
    push('cleanHostInput', [frpsEndpoint], cleanHostInput(frpsEndpoint));
    const overrideStr = frpsHostOverride ?? '';
    push('cleanHostInput', [overrideStr], cleanHostInput(overrideStr));
    push('formatHostForUrl', [frpsHost], formatHostForUrl(frpsHost));
    push('formatHostForUrl', [frpsHostOverride ?? client.clientIP ?? ''], formatHostForUrl(frpsHostOverride ?? client.clientIP ?? ''));
    for (const h of [frpsHost, overrideStr, client.clientIP ?? '', 'metadata', '169.254.169.254', '[fd00:ec2::254]']) {
      push('isBlockedMetadataHost', [h], isBlockedMetadataHost(h));
    }

    // Managed node matching with and without candidateEndpoints
    const nodes = randomManagedNodes(client, cands.map((c: any) => c.endpoint), frpsId, clusterId);
    const findClient = compactObj({ clientID: client.clientID, key: client.key, hostname: client.hostname });
    const findOpts = compactObj({ frpsId, clusterId, candidateEndpoints: cands.map((c: any) => c.endpoint) });
    push('findManagedFrpcForClient', [nodes, findClient, findOpts], findManagedFrpcForClient(nodes, findClient, findOpts));
    const findOptsNoCands = { frpsId, clusterId };
    push('findManagedFrpcForClient', [nodes, findClient, findOptsNoCands], findManagedFrpcForClient(nodes, findClient, findOptsNoCands));

    // Extra randomized webServerPort variations for buildFrpcAdminCandidates without template
    const altWp = pick([7400, 7500, 19000, '7400', 8080, 22]);
    const altCandOpts = compactObj({ proxies: proxies, frpsEndpoint, frpsServerAddr, frpsHostOverride, serverInfo, webServerPort: altWp });
    push('buildFrpcAdminCandidates', [altCandOpts], buildFrpcAdminCandidates(altCandOpts));
  }
}

buildFixedScenarios();
buildRandomCases();
buildCrossMatchCases();

function buildCrossMatchCases(): void {
  const find = (nodes: unknown, client: unknown, opts: unknown) =>
    findManagedFrpcForClient(nodes as any, client as any, opts as any);

  const frpsHosts = ['121.41.123.129', 'http://121.41.123.129:7500'];
  const runClient = { clientID: '8f3a9c12e4b74d01a2b3c4d5e6f70819', key: '8f3a9c12e4b74d01a2b3c4d5e6f70819', hostname: 'desktop-host-99', clientIP: '120.202.181.86' };

  // 4b: Screenshot scenario — managed frpc "mx62" has 5 proxies (3 online on this frps, 2 elsewhere/offline),
  // frps reports 3 online proxies tagged with ephemeral runID; endpoint is direct 127.0.0.1 (frps admin on same machine via SSH forward) or non-candidate.
  const mx62 = { id: 'mx62-node', kind: 'frpc', name: 'mx62', endpoint: 'http://192.168.31.62:7400', clientId: 'mx62', clusterId: 'cl1', upstreamNodeId: 'f1', serverAddr: '121.41.123.129' };
  const mx62FrpsProxies = [
    tcpProxy({ name: 'ssh', clientId: runClient.clientID, remotePort: 35064 }),
    tcpProxy({ name: 'rdp', clientId: runClient.clientID, remotePort: 35774 }),
    tcpProxy({ name: 'web', clientId: runClient.clientID, remotePort: 35080, localPort: 8080 }),
  ];
  const mx62AdminProxies = [
    tcpProxy({ name: 'ssh', clientId: '', localPort: 22, remotePort: 35064, remoteAddr: '121.41.123.129:35064' }),
    tcpProxy({ name: 'rdp', clientId: '', localPort: 3389, remotePort: 35774, remoteAddr: '121.41.123.129:35774' }),
    tcpProxy({ name: 'web', clientId: '', localPort: 8080, remotePort: 35080, remoteAddr: '121.41.123.129:35080' }),
    tcpProxy({ name: 'other-frps-1', clientId: '', localPort: 9001, remotePort: 35494, remoteAddr: '1.2.3.4:35494' }),
    tcpProxy({ name: 'other-frps-2', clientId: '', localPort: 9002, remotePort: 35495, status: 'error', remoteAddr: ':35495' }),
  ];
  const baseCrossOpts = { frpsId: 'f1', clusterId: 'cl1', candidateEndpoints: [] as string[], matchedProxies: mx62FrpsProxies, managedProxies: { 'mx62-node': mx62AdminProxies }, frpsHosts };

  push('findManagedFrpcForClient', [[mx62], runClient, baseCrossOpts], find([mx62], runClient, baseCrossOpts));
  // Without new opts -> null (legacy behavior preserved)
  push('findManagedFrpcForClient', [[mx62], runClient, { frpsId: 'f1', clusterId: 'cl1', candidateEndpoints: [] }], find([mx62], runClient, { frpsId: 'f1', clusterId: 'cl1', candidateEndpoints: [] }));
  // Empty matchedProxies -> null
  push('findManagedFrpcForClient', [[mx62], runClient, { ...baseCrossOpts, matchedProxies: [] }], find([mx62], runClient, { ...baseCrossOpts, matchedProxies: [] }));

  // 4a: endpoint directly points at frps host + one of the client's remotePorts (no managedProxies needed)
  const epNode = { id: 'ep1', kind: 'frpc', name: 'direct-panel', endpoint: 'http://121.41.123.129:35774/', clientId: '', clusterId: 'cl-other', upstreamNodeId: null, serverAddr: '' };
  push('findManagedFrpcForClient', [[epNode], runClient, { frpsId: 'f1', clusterId: 'cl1', candidateEndpoints: [], matchedProxies: mx62FrpsProxies, frpsHosts }], find([epNode], runClient, { frpsId: 'f1', clusterId: 'cl1', candidateEndpoints: [], matchedProxies: mx62FrpsProxies, frpsHosts }));
  // IPv6 endpoint host normalization
  const ipv6Proxies = [tcpProxy({ name: 'p1', clientId: runClient.clientID, type: 'tcp', remotePort: 24000, remoteAddr: ':24000' }), tcpProxy({ name: 'p2', clientId: runClient.clientID, type: 'tcp', remotePort: 24001, remoteAddr: ':24001' })];
  const ipv6Node = { id: 'v6', kind: 'frpc', name: 'v6node', endpoint: 'http://[2001:db8::1]:24000', clientId: '', clusterId: 'cl1', upstreamNodeId: null };
  push('findManagedFrpcForClient', [[ipv6Node], runClient, { frpsId: 'f1', clusterId: 'cl1', matchedProxies: ipv6Proxies, frpsHosts: ['2001:db8::1'] }], find([ipv6Node], runClient, { frpsId: 'f1', clusterId: 'cl1', matchedProxies: ipv6Proxies, frpsHosts: ['2001:db8::1'] }));
  // 4a must NOT match endpoint port belonging to frps itself when it is NOT in relPortSet
  const wrongEpPort = { ...epNode, endpoint: 'http://121.41.123.129:7500' };
  push('findManagedFrpcForClient', [[wrongEpPort], runClient, { frpsId: 'f1', clusterId: 'cl1', matchedProxies: mx62FrpsProxies, frpsHosts }], find([wrongEpPort], runClient, { frpsId: 'f1', clusterId: 'cl1', matchedProxies: mx62FrpsProxies, frpsHosts }));

  // 4b negative & scope cases
  const otherClientProxies = [tcpProxy({ name: 'a', clientId: 'someone-else', remotePort: 41001 }), tcpProxy({ name: 'b', clientId: 'someone-else', remotePort: 41002 })];
  push('findManagedFrpcForClient', [[mx62], runClient, { ...baseCrossOpts, matchedProxies: otherClientProxies }], find([mx62], runClient, { ...baseCrossOpts, matchedProxies: otherClientProxies }));

  // Single shared port without frps binding -> null; with upstreamNodeId/serverAddr binding -> match
  const onlyOneRel = [tcpProxy({ name: 'ssh', clientId: runClient.clientID, remotePort: 35064 })];
  const unboundMx = { ...mx62, id: 'unbound-mx', upstreamNodeId: null, clusterId: 'cl1', serverAddr: '' };
  push('findManagedFrpcForClient', [[unboundMx], runClient, { ...baseCrossOpts, matchedProxies: onlyOneRel, managedProxies: { 'unbound-mx': mx62AdminProxies } }], find([unboundMx], runClient, { ...baseCrossOpts, matchedProxies: onlyOneRel, managedProxies: { 'unbound-mx': mx62AdminProxies } }));
  push('findManagedFrpcForClient', [[{ ...unboundMx, serverAddr: '121.41.123.129' }], runClient, { ...baseCrossOpts, matchedProxies: onlyOneRel, managedProxies: { 'unbound-mx': mx62AdminProxies } }], find([{ ...unboundMx, serverAddr: '121.41.123.129' }], runClient, { ...baseCrossOpts, matchedProxies: onlyOneRel, managedProxies: { 'unbound-mx': mx62AdminProxies } }));
  // Two shared ports even when out of cluster & no upstreamNodeId -> inScope4 excludes if cluster differs; test same-cluster & different-cluster
  const diffClusterUnbound = { ...unboundMx, id: 'diff-cl', clusterId: 'cl-other', serverAddr: '' };
  push('findManagedFrpcForClient', [[diffClusterUnbound], runClient, { ...baseCrossOpts, managedProxies: { 'diff-cl': mx62AdminProxies } }], find([diffClusterUnbound], runClient, { ...baseCrossOpts, managedProxies: { 'diff-cl': mx62AdminProxies } }));
  push('findManagedFrpcForClient', [[{ ...diffClusterUnbound, serverAddr: '121.41.123.129' }], runClient, { ...baseCrossOpts, managedProxies: { 'diff-cl': mx62AdminProxies } }], find([{ ...diffClusterUnbound, serverAddr: '121.41.123.129' }], runClient, { ...baseCrossOpts, managedProxies: { 'diff-cl': mx62AdminProxies } }));

  // Ambiguity: two managed frpcs both share same ports with equal score -> null (unless narrowed by upstream/bound/cluster)
  const twinA = { ...mx62, id: 'twinA', name: 'twinA', endpoint: 'http://10.0.0.1:7400' };
  const twinB = { ...mx62, id: 'twinB', name: 'twinB', endpoint: 'http://10.0.0.2:7400' };
  const twinOpts = { ...baseCrossOpts, matchedProxies: onlyOneRel, managedProxies: { twinA: mx62AdminProxies, twinB: mx62AdminProxies } };
  push('findManagedFrpcForClient', [[twinA, twinB], runClient, twinOpts], find([twinA, twinB], runClient, twinOpts));
  push('findManagedFrpcForClient', [[twinA, twinB], runClient, baseCrossOpts], find([twinA, twinB], runClient, baseCrossOpts));
  const twinOptsUpstream = { ...twinOpts, managedProxies: { twinA: mx62AdminProxies, twinB: mx62AdminProxies } };
  push('findManagedFrpcForClient', [[{ ...twinA, clusterId: 'cl-other' }, twinB], runClient, twinOptsUpstream], find([{ ...twinA, clusterId: 'cl-other' }, twinB], runClient, twinOptsUpstream));

  // Score ordering: node with 3 shared ports beats node with 2 shared ports
  const partialNode = { ...mx62, id: 'partial', endpoint: 'http://10.0.0.3:7400' };
  const partialProxies = mx62AdminProxies.slice(0, 2);
  push('findManagedFrpcForClient', [[partialNode, mx62], runClient, { ...baseCrossOpts, managedProxies: { partial: partialProxies, 'mx62-node': mx62AdminProxies } }], find([partialNode, mx62], runClient, { ...baseCrossOpts, managedProxies: { partial: partialProxies, 'mx62-node': mx62AdminProxies } }));

  // HTTP customDomains matching (2 distinct domains)
  const httpRel = [
    tcpProxy({ name: 's1', type: 'http', remotePort: undefined, remoteAddr: 'http://a.example.com', customDomains: ['A.example.com'] }),
    tcpProxy({ name: 's2', type: 'http', remotePort: undefined, remoteAddr: 'http://b.example.com', customDomains: ['b.example.com'] }),
  ];
  const httpManaged = [
    tcpProxy({ name: 's1', type: 'http', remotePort: undefined, remoteAddr: 'http://a.example.com', customDomains: ['http://a.example.com/'] }),
    tcpProxy({ name: 's2', type: 'http', remotePort: undefined, remoteAddr: 'http://b.example.com', customDomains: ['b.example.com.'] }),
  ];
  const httpNode = { id: 'http-n', kind: 'frpc', name: 'http-node', endpoint: 'http://10.1.1.1:7400', clientId: '', clusterId: 'cl1', upstreamNodeId: 'f1' };
  push('findManagedFrpcForClient', [[httpNode], runClient, { frpsId: 'f1', clusterId: 'cl1', matchedProxies: httpRel, managedProxies: { 'http-n': httpManaged } }], find([httpNode], runClient, { frpsId: 'f1', clusterId: 'cl1', matchedProxies: httpRel, managedProxies: { 'http-n': httpManaged } }));

  // Type mismatch on same port (udp vs tcp) must not count as shared port
  const udpRel = [tcpProxy({ name: 'u1', type: 'udp', remotePort: 35064 }), tcpProxy({ name: 'u2', type: 'udp', remotePort: 35774 })];
  push('findManagedFrpcForClient', [[mx62], runClient, { ...baseCrossOpts, matchedProxies: udpRel }], find([mx62], runClient, { ...baseCrossOpts, matchedProxies: udpRel }));

  // Existing rules 1-3 take precedence over cross matching
  const cidNode = { ...mx62, id: 'cid-win', name: 'cid-win', clientId: runClient.clientID, endpoint: 'http://10.9.9.9:7400' };
  push('findManagedFrpcForClient', [[cidNode, mx62], runClient, { ...baseCrossOpts, managedProxies: { 'cid-win': [], 'mx62-node': mx62AdminProxies } }], find([cidNode, mx62], runClient, { ...baseCrossOpts, managedProxies: { 'cid-win': [], 'mx62-node': mx62AdminProxies } }));

  // Randomized cross-matching stress cases with independent PRNG so existing vectors remain unchanged
  const xrnd = mulberry32(0xbeef1234);
  const rpick = <T,>(arr: readonly T[]): T => arr[Math.floor(xrnd() * arr.length)];
  const types = ['tcp', 'udp', 'http', '', 'TCP'];
  for (let i = 0; i < 600; i++) {
    const poolPorts = Array.from({ length: 12 }, (_, k) => 20000 + k);
    const makePs = (n: number) => {
      const out: any[] = [];
      for (let k = 0; k < n; k++) {
        const rp = rpick(poolPorts);
        const t = rpick(types);
        out.push({
          name: `p${k}-${Math.floor(xrnd() * 100)}`,
          type: t,
          remotePort: xrnd() < 0.3 ? undefined : rp,
          remoteAddr: xrnd() < 0.5 ? `:${rp}` : xrnd() < 0.5 ? `1.2.3.4:${rp}` : '',
          customDomains: t === 'http' ? [`d${rp}.example.com`] : undefined,
          status: rpick(['online', 'offline', 'error']),
        });
      }
      return out;
    };
    const rel = makePs(1 + Math.floor(xrnd() * 4));
    const nCount = 1 + Math.floor(xrnd() * 4);
    const nodes: any[] = [];
    const managedProxies: Record<string, any[]> = {};
    for (let j = 0; j < nCount; j++) {
      const id = `n${j}`;
      const nType = rpick(['frpc', 'frpc', 'frpc', 'frps']);
      nodes.push({
        id,
        kind: nType,
        name: rpick(['mx62', 'other', runClient.clientID, 'third', '']),
        endpoint: rpick(['http://121.41.123.129:20003', 'http://10.0.0.1:7400', 'http://[2001:db8::9]:20004', `http://10.0.0.${j}:7400`]),
        clientId: rpick(['', 'fixed-cid', runClient.clientID]),
        clusterId: rpick(['cl1', 'cl2']),
        upstreamNodeId: rpick(['f1', 'f2', null, '']),
        serverAddr: rpick(['121.41.123.129', '8.8.8.8', '', '127.0.0.1']),
      });
      managedProxies[id] = xrnd() < 0.85 ? makePs(1 + Math.floor(xrnd() * 5)) : [];
    }
    const cl = {
      clientID: rpick([runClient.clientID, 'fixed-cid', 'unknown', '']),
      key: rpick([runClient.key, 'unknown-k']),
      hostname: rpick(['desktop-host-99', 'mx62', 'third', '']),
    };
    const opts: any = {
      frpsId: rpick(['f1', 'f2']),
      clusterId: rpick(['cl1', 'cl2']),
      candidateEndpoints: rpick([[], ['http://10.0.0.1:7400']]),
    };
    if (xrnd() < 0.9) opts.matchedProxies = rel;
    if (xrnd() < 0.9) opts.managedProxies = managedProxies;
    if (xrnd() < 0.9) opts.frpsHosts = rpick([frpsHosts, ['2001:db8::9'], ['127.0.0.1'], []]);
    push('findManagedFrpcForClient', [nodes, cl, opts], find(nodes, cl, opts));
  }
}

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(vectors, null, 2) + '\n', 'utf8');

const counts: Record<string, number> = {};
for (const v of vectors) counts[v.fn] = (counts[v.fn] || 0) + 1;
console.log(`Wrote ${vectors.length} vectors to ${outPath}`);
console.log(counts);
