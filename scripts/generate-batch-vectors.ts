/**
 * Golden vectors from real server/batch.ts pure functions for Rust parity tests.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  BATCH_ACTIONS,
  renderTemplateString,
  deepMergePlain,
  buildStoreProxyFromTemplate,
  buildStoreVisitorFromTemplate,
  preflightBatch,
} from '../server/batch';
import type { NodeDto } from '../shared/types';

const outPath = path.resolve(process.cwd(), 'crates/frp-core/tests/fixtures/batch_vectors.json');
fs.mkdirSync(path.dirname(outPath), { recursive: true });

function capture(fn: () => unknown) {
  try {
    return { ok: true, value: fn() };
  } catch (err: any) {
    return { ok: false, error: err?.message || String(err) };
  }
}

const proxyCases: Array<[string, Record<string, any>, number, number | undefined]> = [
  ['tcp-basic', { nameTemplate: '{{nodeName}}-svc-{{index}}', type: 'tcp', localIP: '127.0.0.1', localPort: 22, remotePort: 20000, portStep: 3 }, 2, 1],
  ['http-domains', { nameTemplate: 'web {{nodeName}}!', type: 'http', localPort: 8080, customDomains: 'a.example.com, b.example.com' }, 1, 0],
  ['https-subdomain', { type: 'https', localPort: 443, subdomain: '{{nodeName}}' }, 3, 2],
  ['tcpmux-default', { type: 'tcpmux', localPort: 8000, customDomains: 'mux.example.com' }, 1, 0],
  ['stcp-fixed-key', { type: 'stcp', localPort: 22, secretKey: 'fixed-key', allowUsers: ['u1', 'u2'] }, 1, 0],
  ['sudp-users-str', { type: 'sudp', localPort: 53, secretKey: 'sk-{{clientId}}', allowUsers: 'alice, bob' }, 2, 1],
  ['xtcp', { type: 'xtcp', localPort: 3389, secretKey: 'k' }, 1, 0],
  ['template-json', { templateJson: '{"name":"t-{{index}}","type":"tcp","tcp":{"localIP":"127.0.0.1","localPort":8080,"remotePort":{{index}}9000}}', nameTemplate: 'fallback-{{index}}', type: 'tcp' }, 4, 3],
  ['tcp-port-overflow', { type: 'tcp', localPort: 22, remotePort: 65530, portStep: 10 }, 3, 2],
  ['http-missing-domain', { type: 'http', localPort: 8080 }, 1, 0],
  ['invalid-type', { type: 'bad', localPort: 22 }, 1, 0],
  ['bad-json', { templateJson: '{bad json' }, 1, 0],
  ['non-obj-json', { templateJson: '[1,2]' }, 1, 0],
  ['use-encrypt', { type: 'tcp', localPort: 22, remotePort: 9000, useEncryption: true, useCompression: 'false' }, 1, 0],
];

const visitorCases: Array<[string, Record<string, any>, number, number | undefined]> = [
  ['stcp-default-step', { type: 'stcp', serverName: '{{nodeName}}-svc', bindPort: 13389, secretKey: 'same-key' }, 2, 1],
  ['xtcp-quic', { type: 'xtcp', serverName: 'sec', bindPort: 7000, bindPortStep: 5, protocol: 'kcp', keepTunnelOpen: true, maxRetriesAnHour: 5, fallbackTo: 'fb' }, 3, 2],
  ['sudp-no-secret', { type: 'sudp', serverName: 's', bindPort: 9000 }, 1, 0],
  ['template-json', { templateJson: '{"name":"v-{{index}}","type":"stcp","stcp":{"serverName":"srv","bindPort":1443}}', type: 'stcp' }, 2, 1],
  ['missing-server', { type: 'stcp', bindPort: 13389 }, 1, 0],
  ['bad-type', { type: 'tcp', serverName: 'x', bindPort: 80 }, 1, 0],
  ['port-overflow', { type: 'stcp', serverName: 'x', bindPort: 65530, portStep: 10 }, 3, 2],
];

const makeNode = (i: number, overrides: Partial<NodeDto> = {}): NodeDto => ({
  id: `n${i}`,
  clusterId: i % 2 === 0 ? 'c1' : 'c2',
  clusterName: i % 2 === 0 ? '分组一' : '分组二',
  kind: i % 3 === 0 ? 'frps' : 'frpc',
  name: `node-${i}`,
  endpoint: `http://127.0.0.1:${7500 + i}`,
  username: 'admin',
  hasPassword: true,
  tlsSkipVerify: false,
  timeoutMs: 6000,
  serverAddr: '127.0.0.1',
  serverPort: 7000,
  clientId: `client-${i}`,
  upstreamNodeId: null,
  tags: [`tag${i % 2}`, 'common'],
  isDemo: false,
  sshEnabled: i % 4 !== 0,
  sshHost: '127.0.0.1',
  sshPort: 22,
  sshUser: 'root',
  sshAuthType: 'password',
  hasSshSecret: true,
  configPath: '/etc/frp/frpc.toml',
  serviceName: i % 3 === 0 ? 'frps' : 'frpc',
  useSudo: false,
  status: i % 4 === 0 ? 'offline' : 'online',
  latencyMs: 10,
  version: '0.62.0',
  lastSeenAt: null,
  checkedAt: null,
  error: '',
  capabilities: { api: true, store: i % 5 !== 0, storeVisitor: i % 5 !== 0, ssh: i % 4 !== 0, configRead: true, configWrite: true, restart: true, clearOffline: true },
  summary: { curConns: 1, clientCount: 1, onlineClientCount: 1, proxyOnline: 1, proxyTotal: 2, trafficIn: 10, trafficOut: 20, todayTrafficIn: 5, todayTrafficOut: 8, rateIn: 0, rateOut: 0 },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});
const allNodes = Array.from({ length: 6 }, (_, idx) => makeNode(idx + 1));

const preflightInputs: Array<Record<string, any>> = [
  { action: 'node.check', targetIds: ['n1', 'n2', 'n1', 'missing'] },
  { action: 'node.sync', selector: { clusterIds: ['c1'] } },
  { action: 'node.check', selector: { tags: ['tag0'], status: ['online'] } },
  { action: 'node.check', selector: {} },
  { action: 'frpc.reload', targetIds: allNodes.map((n) => n.id) },
  { action: 'frpc.stop', targetIds: allNodes.map((n) => n.id) },
  { action: 'service.restart', targetIds: allNodes.map((n) => n.id), params: { useSudo: true } },
  { action: 'frp.upgrade', targetIds: allNodes.map((n) => n.id), params: { version: 'v0.63.0' } },
  { action: 'frp.upgrade', targetIds: allNodes.map((n) => n.id), params: { version: 'latest' } },
  { action: 'frps.clearOffline', targetIds: allNodes.map((n) => n.id) },
  { action: 'proxy.create', targetIds: allNodes.map((n) => n.id), params: { type: 'stcp', localPort: 22, secretKey: 'sk-fixed', nameTemplate: '{{nodeName}}-p{{index}}' } },
  { action: 'proxy.create', targetIds: ['n2'], params: { type: 'tcp', localPort: 80 } },
  { action: 'proxy.update', targetIds: ['n2', 'n5'], params: { namePrefix: 'svc', remotePort: 30000 } },
  { action: 'proxy.update', targetIds: ['n2'], params: { namePrefix: 'svc' } },
  { action: 'proxy.update', targetIds: ['n2'], params: { names: 'a' } },
  { action: 'proxy.delete', targetIds: ['n2', 'n5'], params: { names: 'a,b' } },
  { action: 'proxy.delete', targetIds: ['n2'], params: {} },
  { action: 'visitor.create', targetIds: ['n2', 'n5'], params: { type: 'stcp', serverName: '{{nodeName}}-p', bindPort: 13389, secretKey: 'key' } },
  { action: 'visitor.update', targetIds: ['n2'], params: { names: 'v', keepTunnelOpen: false } },
  { action: 'visitor.update', targetIds: ['n2'], params: { names: 'v' } },
  { action: 'visitor.delete', targetIds: ['n2'], params: { namePrefix: 'v' } },
  { action: 'visitor.delete', targetIds: ['n2'], params: {} },
  { action: 'config.merge', targetIds: ['n1', 'n2'], params: { patchToml: '[transport]\npoolCount = 5\n[[proxies]]\nname = "a"\ntype = "tcp"\n' } },
  { action: 'config.merge', targetIds: ['n1', 'n2'], params: { patchToml: 'bad = [' } },
  { action: 'config.merge', targetIds: ['n2'], params: { patchToml: '   ' } },
  { action: 'config.replace', targetIds: ['n1', 'n2'], params: { content: 'serverPort = 7000\n' } },
  { action: 'config.replace', targetIds: ['n2'], params: { content: 'x = [' } },
  { action: 'config.replace', targetIds: ['n2'], params: { content: '' } },
  { action: 'unknown.action', targetIds: ['n1'] },
];

const templateRenderCases = [
  { s: '{{nodeName}}-{{ index }}-{{missing}}-$$&', ctx: { nodeName: 'abc', index: 2 } },
  { s: '{{ x }}|{{y}}', ctx: { x: 0, y: false } },
  { s: 'plain', ctx: {} },
];

const deepMergeCases = [
  { b: { a: 1, o: { x: 1, y: 2 }, arr: [1, 2] }, p: { o: { y: 3, z: 4 }, arr: [9] } },
  { b: { a: 1 }, p: [1, 2] },
];

const out = {
  batchActions: BATCH_ACTIONS,
  templateRender: templateRenderCases.map((c) => ({ ...c, result: renderTemplateString(c.s, c.ctx) })),
  deepMerge: deepMergeCases.map((c) => ({ ...c, result: deepMergePlain(c.b, c.p) })),
  proxies: proxyCases.map(([name, params, index, targetIndex]) => ({
    name, params, index, targetIndex,
    result: capture(() => buildStoreProxyFromTemplate(params, { name: '门店 01', clientId: 'cid-01', id: 'n1' }, index, targetIndex)),
  })),
  visitors: visitorCases.map(([name, params, index, targetIndex]) => ({
    name, params, index, targetIndex,
    result: capture(() => buildStoreVisitorFromTemplate(params, { name: '门店 01', clientId: 'cid-01', id: 'n1' }, index, targetIndex)),
  })),
  preflight: preflightInputs.map((input) => ({
    input,
    result: capture(() => preflightBatch(input as any, allNodes, 'admin')),
  })),
  preflightNodes: allNodes,
};

fs.writeFileSync(outPath, JSON.stringify(out, null, 2), 'utf8');
console.log('Generated batch vectors:', outPath, 'preflight cases=', preflightInputs.length, 'proxies=', proxyCases.length, 'visitors=', visitorCases.length);
