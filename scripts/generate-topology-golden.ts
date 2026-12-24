import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, ensureDefaultCluster, runSql } from '../server/db.js';
import { buildTopologyGraph } from '../server/topology.js';

const FIXED_BASE = Date.parse('2026-02-03T04:05:06.000Z');
let seq = 0;
function nextTs(): string {
  seq += 1;
  return new Date(FIXED_BASE + seq * 1000).toISOString();
}
function resetTs(): void {
  seq = 0;
}

const COLS: Record<string, Array<[string, unknown]>> = {
  clusters: [
    ['id', ''],
    ['name', ''],
    ['code', ''],
    ['environment', ''],
    ['region', ''],
    ['description', ''],
    ['color', '#35d6c1'],
    ['tags_json', '[]'],
    ['is_demo', 0],
    ['created_at', '2026-01-01T00:00:00.000Z'],
  ],
  nodes: [
    ['id', ''],
    ['cluster_id', 'default-pool'],
    ['kind', 'frpc'],
    ['name', ''],
    ['endpoint', ''],
    ['username', ''],
    ['tls_skip_verify', 0],
    ['timeout_ms', 6000],
    ['server_addr', ''],
    ['server_port', null],
    ['client_id', ''],
    ['upstream_node_id', null],
    ['tags_json', '[]'],
    ['is_demo', 0],
    ['ssh_enabled', 0],
    ['created_at', ''],
    ['updated_at', ''],
  ],
  node_states: [
    ['node_id', ''],
    ['status', 'unknown'],
    ['latency_ms', null],
    ['version', ''],
    ['last_seen_at', null],
    ['checked_at', null],
    ['error', ''],
    ['capabilities_json', '{}'],
    ['summary_json', '{}'],
    ['server_info_json', null],
    ['proxies_json', '[]'],
    ['visitors_json', '[]'],
    ['clients_json', '[]'],
    ['store_proxies_json', '[]'],
  ],
};

function normRow(table: keyof typeof COLS, input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, def] of COLS[table]) {
    out[k] = input[k] !== undefined ? input[k] : def;
  }
  return out;
}

interface Scenario {
  name: string;
  seed: {
    clusters: Array<Record<string, unknown>>;
    nodes: Array<Record<string, unknown>>;
    node_states: Array<Record<string, unknown>>;
  };
}

function J(v: unknown): string {
  return JSON.stringify(v);
}

function cluster(id: string, name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return normRow('clusters', { id, name, created_at: nextTs(), ...extra });
}

function node(
  id: string,
  cluster_id: string,
  kind: string,
  name: string,
  endpoint: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return normRow('nodes', { id, cluster_id, kind, name, endpoint, created_at: nextTs(), updated_at: nextTs(), ...extra });
}

function state(node_id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const row: Record<string, unknown> = { node_id, ...extra };
  for (const k of ['capabilities', 'summary', 'server_info', 'proxies', 'visitors', 'clients', 'store_proxies']) {
    if (k in row) {
      row[`${k}_json`] = row[k] === null || row[k] === undefined ? null : J(row[k]);
      delete row[k];
    }
  }
  return normRow('node_states', row);
}

function mkScenario(name: string, clusters: any[], nodes: any[], states: any[]): Scenario {
  resetTs();
  return {
    name,
    seed: {
      clusters: clusters.map((c) => normRow('clusters', c)),
      nodes: nodes.map((n) => normRow('nodes', n)),
      node_states: states.map((s) => normRow('node_states', s)),
    },
  };
}

function proxy(name: string, clientId: string | undefined, remotePort: number | undefined, extra: Record<string, unknown> = {}) {
  const p: Record<string, unknown> = {
    name,
    type: 'tcp',
    status: 'online',
    localAddr: '127.0.0.1:' + (remotePort || 8080),
    remoteAddr: remotePort ? `:${remotePort}` : '',
    localIP: '127.0.0.1',
    localPort: 8080,
    curConns: 1,
    todayTrafficIn: 100,
    todayTrafficOut: 200,
    ...extra,
  };
  if (remotePort !== undefined) p.remotePort = remotePort;
  if (clientId !== undefined) p.clientId = clientId;
  return p;
}

function client(key: string, clientID: string, online: boolean, extra: Record<string, unknown> = {}) {
  return {
    key,
    clientID,
    user: '',
    runID: `run-${key}`,
    hostname: '',
    clientIP: '',
    version: '0.61.0',
    wireProtocol: 'tcp',
    online,
    ...extra,
  };
}

function summary(extra: Record<string, unknown> = {}) {
  return {
    curConns: 3,
    clientCount: 4,
    onlineClientCount: 2,
    proxyOnline: 5,
    proxyTotal: 6,
    trafficIn: 1000,
    trafficOut: 2000,
    todayTrafficIn: 300,
    todayTrafficOut: 400,
    rateIn: 10240,
    rateOut: 20480,
    ...extra,
  };
}

const scenarios: Scenario[] = [];

// 1. Only empty clusters (default pool + an empty custom group) -> no lanes at all.
scenarios.push(
  mkScenario(
    'empty_clusters_only',
    [
      cluster('default-pool', '默认资源池', { description: '未指定分组的节点统一归入默认资源池', created_at: '2026-01-01T00:00:00.000Z' }),
      cluster('grp-empty-1', '空分组一', { description: '空分组说明', color: '#62a8ff' }),
    ],
    [],
    [],
  ),
);

// 2. Default pool only + one frps + three managed frpc (two upstreamNodeId-linked, one unlinked in solo group)
//    plus an extra empty group that must not produce a lane.
{
  const frpsProxies = [
    proxy('ssh-a', 'clientA', 20001, { localPort: 22, curConns: 2 }),
    proxy('web-a', 'clientA', 20002, { type: 'http', localPort: 8080, customDomains: ['a.example.com'] }),
    proxy('admin-b', 'unmanaged-b', 17400, { localPort: 7400, status: 'online', curConns: 0 }),
    proxy('p-b1', 'unmanaged-b', 30001, { localPort: 3001, status: 'offline', curConns: 4 }),
    proxy('off-1', 'offline-c', 30009, { localPort: 3009, status: 'offline' }),
  ];
  const frpsClients = [
    client('key-a', 'clientA', true, { clientIP: '1.2.3.4', hostname: 'host-a', wireProtocol: 'tcp', user: 'alice' }),
    client('key-b', 'unmanaged-b', true, { clientIP: '5.6.7.8', hostname: 'host-b', wireProtocol: 'wss' }),
    client('key-off', 'offline-c', false, { clientIP: '', hostname: 'off-host', wireProtocol: 'tcp' }),
  ];
  scenarios.push(
    mkScenario(
      'default_pool_basic_and_empty_group',
      [
        cluster('default-pool', '默认资源池', { description: '', created_at: '2026-01-01T00:00:00.000Z' }),
        cluster('grp-empty-extra', '多余空分组', { description: '不该出现泳道', color: '#9d8cff' }),
        cluster('grp-solo-frpc', '仅客户端分组', { description: '', color: '#4ade80' }),
      ],
      [
        node('frps-d1', 'default-pool', 'frps', '默认池入口', 'http://frps-d1.example.com:7500', {
          server_port: 7000,
          tags_json: J(['edge', 'prod', '', 'edge']),
          ssh_enabled: 1,
        }),
        node('m-a', 'default-pool', 'frpc', '已纳管A', 'http://127.0.0.1:17401', {
          client_id: 'clientA',
          upstream_node_id: 'frps-d1',
          server_addr: 'frps-d1.example.com',
          server_port: 7000,
          tags_json: J(['web', '']),
        }),
        node('m-b', 'default-pool', 'frpc', '已纳管B', 'http://127.0.0.1:17402', {
          client_id: 'client-b-unreported',
          upstream_node_id: 'frps-d1',
          server_addr: 'frps-d1.example.com',
          server_port: 7000,
        }),
        node('m-solo', 'grp-solo-frpc', 'frpc', '孤立客户端', 'http://10.9.9.9:7500', {
          server_addr: '10.9.9.9',
          server_port: 17000,
          tags_json: J(['solo']),
        }),
      ],
      [
        state('frps-d1', {
          status: 'online',
          version: 'v0.62.0',
          capabilities: { api: true, ssh: true },
          summary: summary({ rateIn: 1572864 }),
          server_info: { bindPort: 7000, vhostHTTPPort: 8080, vhostHTTPSPort: 8443 },
          proxies: frpsProxies,
          clients: frpsClients,
        }),
        state('m-a', {
          status: 'online',
          summary: summary({ rateIn: 2048, rateOut: 1024 }),
          capabilities: { store: true, storeVisitor: true },
          visitors: [
            { name: 'v1', type: 'stcp', serverName: 's1', bindAddr: '127.0.0.1', bindPort: 10001, status: 'running' },
            { name: 'v2', type: 'xtcp', serverName: 's2', bindAddr: '127.0.0.1', bindPort: 10002, status: 'configured' },
          ],
          proxies: [
            proxy('m-a-ssh', 'clientA', 20001, { localPort: 22 }),
            proxy('m-a-rdp', 'clientA', 20003, { localPort: 3389, status: 'offline' }),
          ],
        }),
        state('m-b', {
          status: 'degraded',
          summary: summary({ proxyOnline: 1, proxyTotal: 2 }),
          proxies: [proxy('m-b-tcp', 'client-b-unreported', 21001, { localPort: 9001 })],
        }),
        state('m-solo', {
          status: 'unknown',
          summary: summary(),
          proxies: [],
        }),
      ],
    ),
  );
}

// 3. Multi-group topology with cross-group frpc, cross-group fallback lane membership,
//    discovered clients, >50 proxy truncation and non-sliced service fallback aggregation.
{
  const manyProxies = Array.from({ length: 60 }, (_, i) =>
    proxy(`fb-${i}`, 'cid-svc-fb', 30000 + i, {
      localPort: 40000 + i,
      type: ['tcp', 'udp', 'http', 'stcp'][i % 4],
      status: i % 7 === 0 ? 'offline' : 'running',
      curConns: i % 5,
    }),
  );
  const frpsAProxies = [
    ...manyProxies,
    proxy('cross-admin', 'cid-cross', 17500, { localPort: 7400, status: 'online' }),
    proxy('po-1', 'proxy-only-cid', 28001, { localPort: 2801, status: 'online' }),
    proxy('po-2', 'proxy-only-cid', 28002, { localPort: 2802, status: 'online' }),
    proxy('po-off-1', 'proxy-only-offline', 28003, { localPort: 2803, status: 'offline' }),
    proxy('managed-only-cid-p', 'm-proxy-skip', 28004, { localPort: 2804, status: 'online' }),
  ];
  const frpsAClients = [
    client('ka-1', 'cid-svc-fb', true, { clientIP: '10.0.0.11', hostname: 'svc-host', wireProtocol: 'quic' }),
    client('ka-2', '', false, { hostname: 'offline-host', user: 'bob', clientIP: '10.0.0.12', wireProtocol: '' }),
  ];
  const frpsBProxies = [
    proxy('endpoint-admin-tun', undefined, 17600, { localPort: 7400, status: 'online' }),
    proxy('b-t1', 'ep-match-client', 27001, { localPort: 7001 }),
  ];
  const frpsBClients = [
    client('kb-ep', 'ep-match-client', true, { clientIP: '172.16.0.9', hostname: 'ep-host', wireProtocol: 'tcp' }),
    client('kb-ipv6', 'ipv6-client', true, { clientIP: '2001:db8::99', hostname: 'v6-host', wireProtocol: 'kcp' }),
  ];

  scenarios.push(
    mkScenario(
      'multi_group_cross_upstream_and_truncation',
      [
        cluster('default-pool', '默认资源池', { description: '默认池描述', created_at: '2026-01-01T00:00:00.000Z' }),
        cluster('grp-a', '生产分组', { description: '华东生产环境', color: '#62a8ff' }),
        cluster('grp-b', '跨境分组', { description: '', color: '#ffb454' }),
        cluster('grp-empty-3', '无节点空组', { description: '空' }),
      ],
      [
        node('frps-a', 'grp-a', 'frps', '生产入口A', 'http://frps-a.internal:7500', {
          server_port: 7100,
          tags_json: J(['prod']),
        }),
        node('frps-b', 'grp-b', 'frps', '跨境入口B', 'http://[2001:db8::10]:7500', {
          server_port: 7000,
          server_addr: '2001:db8::10',
        }),
        node('m-cross', 'grp-b', 'frpc', '跨组纳管', 'http://127.0.0.1:17410', {
          client_id: 'cid-cross',
          upstream_node_id: 'frps-a',
          server_addr: 'frps-a.internal',
          server_port: 7100,
        }),
        node('m-svc-fb', 'grp-a', 'frpc', '聚合回退客户端', 'http://127.0.0.1:17411', {
          client_id: 'cid-svc-fb',
          upstream_node_id: 'frps-a',
        }),
        node('m-ep', 'grp-b', 'frpc', '端点匹配客户端', 'http://10.250.0.5:17600', {
          client_id: 'different-cid',
          server_addr: 'frps-b.example.com',
          server_port: 7000,
          tags_json: J(['ep-tag']),
        }),
        node('m-proxy-skip', 'grp-a', 'frpc', '代理补充跳过项', 'http://10.250.0.6:17420', {
          client_id: 'm-proxy-skip',
          upstream_node_id: 'frps-a',
        }),
        node('m-default', 'default-pool', 'frpc', '默认池独立客户端', 'http://127.0.0.1:17430', {
          server_addr: '203.0.113.50',
          server_port: 17000,
        }),
      ].map((r) => normRow('nodes', r)),
      [
        state('frps-a', {
          status: 'online',
          version: '0.60.0',
          server_info: { bind_port: 7100, vhost_http_port: 18080 },
          proxies: frpsAProxies,
          clients: frpsAClients,
          summary: summary({ rateIn: 2.5 * 1024 * 1024 * 1024 }),
        }),
        state('frps-b', {
          status: 'degraded',
          version: 'v0.59.0',
          server_info: { bindPort: 7000 },
          proxies: frpsBProxies,
          clients: frpsBClients,
          summary: summary({ rateIn: 512, rateOut: 1536 }),
        }),
        state('m-cross', {
          status: 'online',
          capabilities: { store: true },
          proxies: [proxy('cross-ssh', 'cid-cross', 22201, { localPort: 22 })],
        }),
        state('m-svc-fb', { status: 'online', proxies: [] }),
        state('m-ep', {
          status: 'online',
          summary: summary({ rateIn: 1024, rateOut: 1024 }),
          proxies: [proxy('m-ep-ssh', 'ep-match-client', 22202, { localPort: 22 })],
        }),
        state('m-proxy-skip', {
          status: 'online',
          proxies: [proxy('m-skip-p', 'm-proxy-skip', 22203, { localPort: 22 })],
        }),
        state('m-default', {
          status: 'degraded',
          proxies: [proxy('m-def-p', '', undefined, { localPort: 8888, customDomains: ['fallback.example.org'] })],
        }),
      ],
    ),
  );
}

// 4. Status precedence (entry & worstStatus & clientStatus & service status), rates and sublabel fallbacks.
{
  const proxiesByCase = {
    ports10: Array.from({ length: 10 }, (_, i) =>
      proxy(`p10-${i}`, 'c-ports10', 41000 + i, { localPort: 50000 + i, type: i % 2 === 0 ? 'tcp' : 'udp' }),
    ),
    domain: [proxy('dom-1', 'c-dom', undefined, { type: 'https', customDomains: ['first.example.com', 'second.example.com'] })],
    remoteAddr: [proxy('ra-1', 'c-ra', undefined, { type: 'http', remoteAddr: 'relay.example.com:9000', customDomains: [] })],
    localEnc: [
      proxy('le-1', 'c-le', undefined, { type: 'stcp', localPort: 2222, remoteAddr: ':0', customDomains: [] }),
      proxy('le-2', 'c-le', undefined, { type: 'sudp', localPort: 2223, remoteAddr: ':0' }),
      proxy('le-3', 'c-le', undefined, { type: 'xtcp', localPort: 2224, remoteAddr: ':0' }),
      proxy('le-4', 'c-le', undefined, { type: 'stcp', localPort: 2225, remoteAddr: ':0' }),
    ],
    stcpOnly: [proxy('st-1', 'c-st', undefined, { type: 'stcp', localPort: 0, remotePort: 0, remoteAddr: ':0', customDomains: [] })],
    errText: [proxy('er-1', 'c-er', 43001, { status: 'running', err: '  dial tcp timeout  ' })],
    errStatus: [proxy('es-1', 'c-es', 43002, { status: 'Error_Backoff', err: '' })],
    allOffline: [
      proxy('ao-1', 'c-ao', 43003, { status: 'stopped' }),
      proxy('ao-2', 'c-ao', 43004, { status: 'unknown' }),
    ],
    protoTie: [
      proxy('pt-1', 'c-pt', 44001, { type: 'http' }),
      proxy('pt-2', 'c-pt', 44002, { type: 'http' }),
      proxy('pt-3', 'c-pt', 44003, { type: 'udp' }),
      proxy('pt-4', 'c-pt', 44004, { type: 'udp' }),
      proxy('pt-5', 'c-pt', 44005, { type: 'tcp' }),
      proxy('pt-6', 'c-pt', 44006, { type: 'tcp' }),
      proxy('pt-7', 'c-pt', 44007, { type: 'tcp' }),
      proxy('pt-8', 'c-pt', 44008, { type: 'stcp' }),
    ],
    allOnline: [proxy('ao-on-1', 'c-deg-on', 44009, { status: 'running' })],
  };

  const mkFrps = (id: string, grp: string, st: string, bindPort: unknown, sp: number, rateIn: number) =>
    node(id, grp, 'frps', `入口-${id}`, `http://${id}.example.com:${sp + 500}`, {
      server_port: sp,
      tags_json: J(Array.from({ length: 9 }, (_, i) => `tag${i}`)),
    });
  const mkFrpsState = (id: string, st: string, bindPort: unknown, rateIn: number) =>
    state(id, {
      status: st,
      server_info: bindPort === undefined ? {} : { bindPort },
      summary: summary({ rateIn, rateOut: rateIn / 2 }),
      clients: [],
      proxies: [],
    });

  const mCases: Array<[string, string, string, string, unknown[]]> = [
    ['c-ports10', 'online', 'online', 'ports10', []],
    ['c-dom', 'online', 'online', 'domain', []],
    ['c-ra', 'online', 'online', 'remoteAddr', []],
    ['c-le', 'online', 'online', 'localEnc', []],
    ['c-st', 'online', 'online', 'stcpOnly', []],
    ['c-er', 'online', 'online', 'errText', []],
    ['c-es', 'online', 'online', 'errStatus', []],
    ['c-ao', 'online', 'online', 'allOffline', []],
    ['c-pt', 'online', 'online', 'protoTie', []],
    ['c-deg-on', 'degraded', 'online', 'allOnline', []],
    ['c-deg-empty', 'degraded', 'online', '', []],
    ['c-mng-off', 'offline', 'online', 'allOnline', []],
  ];
  const managedNodes = mCases.map(([cid, mst, online, pk, tags], idx) =>
    node(`m-${cid}`, 'grp-st-off', 'frpc', `节点-${cid}`, `http://10.60.0.${idx + 1}:7500`, {
      client_id: cid,
      upstream_node_id: 'frps-off-1',
      tags_json: J(tags),
    }),
  );
  const managedStates = mCases.map(([cid, mst, _on, pk]) =>
    state(`m-${cid}`, { status: mst, proxies: pk ? (proxiesByCase as any)[pk] || [] : [], summary: summary() }),
  );
  const clientsOff = mCases.map(([cid, _m, online]) =>
    client(`k-${cid}`, cid, Boolean(online), { clientIP: `10.70.0.${cid.length}`, hostname: `h-${cid}` }),
  );

  scenarios.push(
    mkScenario(
      'status_rates_and_service_sublabels',
      [
        cluster('default-pool', '默认资源池', { created_at: '2026-01-01T00:00:00.000Z' }),
        cluster('grp-st-on', '混合在线组', { description: '有在线即在线' }),
        cluster('grp-st-deg', '混合降级组', { description: '降级优先于离线' }),
        cluster('grp-st-off', '离线组', { description: '仅离线或未知' }),
      ],
      [
        mkFrps('frps-on-1', 'grp-st-on', 'online', 7000, 7000, 10240),
        mkFrps('frps-on-2', 'grp-st-on', 'offline', 7000, 7000, 0),
        mkFrps('frps-on-3', 'grp-st-on', 'degraded', '0', 7001, 1536),
        mkFrps('frps-deg-1', 'grp-st-deg', 'degraded', 7002, 7002, 2.5 * 1024 * 1024 * 1024),
        mkFrps('frps-deg-2', 'grp-st-deg', 'unknown', undefined, 7003, 0),
        mkFrps('frps-off-1', 'grp-st-off', 'offline', 7000, 7000, 0),
        ...managedNodes,
      ],
      [
        mkFrpsState('frps-on-1', 'online', 7000, 10240),
        mkFrpsState('frps-on-2', 'offline', 7000, 0),
        mkFrpsState('frps-on-3', 'degraded', '0', 1536),
        mkFrpsState('frps-deg-1', 'degraded', 7002, 2.5 * 1024 * 1024 * 1024),
        mkFrpsState('frps-deg-2', 'unknown', undefined, 0),
        state('frps-off-1', {
          status: 'offline',
          server_info: { bindPort: 7000 },
          summary: summary({ rateIn: 0 }),
          clients: clientsOff,
          proxies: [
            proxy('off-proxy-deg', '', 49999, { status: 'offline' }),
          ],
        }),
        ...managedStates,
      ],
    ),
  );
}

// 5. Upstream resolution tie-breaks, safeIdPart sanitization/truncation/dedupe, matchClientProxies fallbacks.
{
  const sharedPrefix = 'client-😀-中文-' + 'x'.repeat(80);
  scenarios.push(
    mkScenario(
      'upstream_resolution_and_safe_ids',
      [
        cluster('default-pool', '默认资源池', { created_at: '2026-01-01T00:00:00.000Z' }),
        cluster('g1', '一组', { color: '#111111' }),
        cluster('g2', '二组', { color: '#222222' }),
      ],
      [
        node('frps-g1-a', 'g1', 'frps', 'G1-A', 'http://host-g1a.example.com:7500', { server_port: 7000, server_addr: '10.1.1.1' }),
        node('frps-g1-b', 'g1', 'frps', 'G1-B', 'http://10.1.1.2:7500', { server_port: 7001, server_addr: '10.1.1.2' }),
        node('frps-g2-a', 'g2', 'frps', 'G2-A', 'http://host-g2a.example.com:7500', { server_port: 7000, server_addr: '10.2.1.1' }),
        // upstreamNodeId dangling -> serverAddr + port candidates tie broken by clusterId (g2 over g1)
        node('u-by-addr-grp', 'g2', 'frpc', '地址端口同组优先', 'http://10.20.0.1:7500', {
          upstream_node_id: 'nonexistent-frps',
          server_addr: '10.1.1.1',
          server_port: 7000,
          client_id: '',
        }),
        // serverAddr matches serverInfo.serverAddr or frps endpointHost
        node('u-by-endpoint-host', 'g2', 'frpc', 'endpointHost匹配', 'http://10.20.0.2:7500', {
          server_addr: '10.1.1.2',
          server_port: 7001,
        }),
        // clientId reported by multiple frps (via key), pick same cluster
        node('u-by-client-key', 'g2', 'frpc', 'clientKey同组优先', 'http://10.20.0.3:7500', {
          client_id: 'reported-shared-key',
          server_addr: '203.0.113.200',
          server_port: 19999,
        }),
        // sameCluster multiple: serverPort match first (port 7001 in g1 -> frps-g1-b), cross-cluster clientId kept
        node('u-by-same-cluster-port', 'g1', 'frpc', '同组端口优先', 'http://10.20.0.4:7500', {
          server_addr: '198.51.100.99',
          server_port: 7001,
          client_id: 'nobody-reports-this',
        }),
        // sameCluster multiple: online fallback when port doesn't match
        node('u-by-same-cluster-online', 'g2', 'frpc', '同组在线回退', 'http://10.20.0.5:7500', {
          server_addr: '198.51.100.98',
          server_port: 65535,
        }),
        // two managed with same clientId: upstreamNodeId preference in findManagedFrpcForClient
        node('m-dup-1', 'g1', 'frpc', '重名候选1', 'http://10.20.1.1:7500', {
          client_id: 'dup-cid',
          upstream_node_id: 'frps-g1-b',
        }),
        node('m-dup-2', 'g2', 'frpc', '重名候选2', 'http://10.20.1.2:7500', {
          client_id: 'dup-cid',
          upstream_node_id: 'frps-g2-a',
        }),
        // frpc only in g2 without upstream found? (g2 has frps so sameCluster finds one); frpc in g1 matching by endpoint fallback
        node('m-long-1', 'g1', 'frpc', '长ID纳管1', 'http://10.20.2.1:7500', { client_id: 'unmatched-cid-1' }),
      ],
      [
        state('frps-g1-a', {
          status: 'online',
          server_info: { bindPort: 7000, serverAddr: 'advertised-g1a.example.com' },
          clients: [
            client('reported-shared-key', 'other-id-1', true, { hostname: 'rep1' }),
            client('key-dup', 'dup-cid', true, { clientIP: '10.99.0.1' }),
            client('k-trunc-1', sharedPrefix + '-A', true, { hostname: 'truncA' }),
            client('k-trunc-2', sharedPrefix + '-B', true, { hostname: 'truncB' }),
            client('k-sym', '!!!', true, { hostname: 'sym-host' }),
            client('only-key-match', '', true, { hostname: 'h-only-key', clientIP: '10.99.0.2' }),
          ],
          proxies: [
            proxy('by-user-no-cid', undefined, 51001, { user: 'fallback-user', status: 'online' }),
            proxy('by-user-2', undefined, 51002, { user: 'fallback-user', status: 'offline' }),
          ],
        }),
        state('frps-g1-b', {
          status: 'offline',
          server_info: { bindPort: 7001 },
          clients: [],
          proxies: [proxy('g1b-p', 'unmatched-cid-1', 51003, { status: 'online' })],
        }),
        state('frps-g2-a', {
          status: 'online',
          server_info: { bindPort: 7000 },
          clients: [client('reported-shared-key', 'other-id-2', true, { hostname: 'rep2' })],
          proxies: [],
        }),
        state('u-by-addr-grp', { status: 'online', proxies: [] }),
        state('u-by-endpoint-host', { status: 'online', proxies: [] }),
        state('u-by-client-key', { status: 'online', proxies: [] }),
        state('u-by-same-cluster-port', { status: 'online', proxies: [] }),
        state('u-by-same-cluster-online', { status: 'online', proxies: [] }),
        state('m-dup-1', { status: 'online', proxies: [proxy('dup1-p', 'dup-cid', 51010, {})] }),
        state('m-dup-2', { status: 'degraded', proxies: [proxy('dup2-p', 'dup-cid', 51011, {})] }),
        state('m-long-1', { status: 'online', proxies: [] }),
      ],
    ),
  );
}

// 6. Advertised serverAddr match + frpc empty clientId matched by user fallback + >72 truncation edge ID collisions.
{
  const veryLongA = 'a'.repeat(100);
  const veryLongB = 'a'.repeat(72) + 'b'.repeat(28);
  scenarios.push(
    mkScenario(
      'advertised_addr_and_dedupe_edges',
      [
        cluster('default-pool', '默认资源池', { created_at: '2026-01-01T00:00:00.000Z' }),
        cluster('ga', 'A组', { description: '' }),
      ],
      [
        node('frps-adv', 'ga', 'frps', '广播地址入口', 'http://public-adv.example.com:17500', { server_port: 17000 }),
        node('m-adv-user', 'ga', 'frpc', '用户回退匹配纳管', 'http://127.0.0.1:17450', {
          client_id: '',
          server_addr: 'adv.internal.example.com',
          server_port: 17000,
        }),
      ],
      [
        state('frps-adv', {
          status: 'online',
          server_info: { bindPort: 17000, serverAddr: 'adv.internal.example.com' },
          clients: [
            client('uk-1', '', true, { user: 'fallback-user', hostname: '', clientIP: '' }),
            client('uk-long-1', veryLongA, true, { hostname: 'long1' }),
            client('uk-long-2', veryLongB, true, { hostname: 'long2' }),
          ],
          proxies: [
            proxy('u1', undefined, 52001, { user: 'fallback-user', status: 'online', clientId: undefined }),
            proxy('u2', undefined, 52002, { user: 'fallback-user', status: 'offline' }),
          ],
        }),
        state('m-adv-user', {
          status: 'online',
          proxies: [],
        }),
      ],
    ),
  );
}

function applySeed(db: any, seed: Scenario['seed']): void {
  ensureDefaultCluster(db);
  const tables: Array<keyof typeof COLS> = ['clusters', 'nodes', 'node_states'];
  for (const t of tables) {
    for (const row of seed[t]) {
      const cols = COLS[t].map(([k]) => k);
      const vals = cols.map((c) => (row[c] === undefined ? null : row[c]));
      const sql = `INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})
        ON CONFLICT(${t === 'clusters' ? 'id' : t === 'nodes' ? 'id' : 'node_id'}) DO UPDATE SET ${cols
        .map((c) => `${c}=excluded.${c}`)
        .join(', ')}`;
      runSql(db, sql, ...vals);
    }
  }
}

const outScenarios: any[] = [];
for (const sc of scenarios) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'frp-topo-golden-'));
  try {
    const dbPath = path.join(tmp, 'golden.db');
    const db = openDatabase(dbPath, tmp);
    try {
      applySeed(db, sc.seed);
      const topo = JSON.parse(JSON.stringify(buildTopologyGraph(db)));
      topo.generatedAt = '$TS';
      outScenarios.push({
        name: sc.name,
        seed: sc.seed,
        expected: topo,
      });
      const s = topo.summary;
      console.log(
        `${sc.name}: lanes=${topo.lanes.length} nodes=${topo.nodes.length} edges=${topo.edges.length} summary=${JSON.stringify(s)}`,
      );
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const outPath = path.resolve(process.cwd(), 'crates/frp-core/tests/fixtures/topology_golden.json');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify({ scenarios: outScenarios }, null, 2) + '\n', 'utf8');
console.log(`Wrote ${outPath} (${outScenarios.length} scenarios)`);
