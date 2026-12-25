import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  asciiSlug,
  deriveClientId,
  deriveClientUser,
  generateDemoFrpcCatalog,
  generateDemoToml,
  hashString,
  mulberry32,
  testDemoNode,
} from '../server/demo.js';
import { ensureAdminUser, seedDemoData, seedDemoIfNeeded } from '../server/seed.js';
import { allSql, getSql, openDatabase, rowToConnInput, setSetting } from '../server/db.js';
import { configureSecurity, setDbSecurityContext } from '../server/security.js';
import { parseToml } from '../server/toml.js';

const HASH_INPUTS = [
  '',
  'a',
  'hello',
  'demo',
  'sh-web-01',
  'sh-core-frps-01',
  '华东核心分组',
  '华南门店分组 🚀',
  '🚀🔥✨',
  '上海门店（静安寺店）',
  '中文 与 spaces 123',
  'user:sh-web-01',
  'user:中文节点',
  'target-sh-web-01',
  'demo-catalog:sh-web-01',
  'demo-state:sh-prod-web-01',
  'demo-frps-sh-core-01:lat',
  'AbC-123_-' ,
  'a'.repeat(512),
  '长'.repeat(200),
  '🇨🇳🇺🇸🏳️‍🌈',
  'line1\nline2\ttab',
  'null\0byte',
  'hello world!@#$%^&*()',
  'frpc',
  'frps',
  'extra-clients:demo-frps-hz-core-02',
  'frpc-admin:demo-frps-sh-core-01cid-store-pos07-k8x2',
  'endpoint://测试/[::1]:7000',
  'ßéàüñçø',
];

const SLUG_INPUTS = [
  '',
  '   ',
  'sh-web-01',
  'Sh_Web 01',
  '华东-门店-01',
  '上海门店（静安寺店）',
  '门店 01 🚀 加速',
  '🚀🔥✨',
  '---abc---',
  '___',
  '-_-',
  'a--b__C',
  '中文',
  '!!!中文!!!',
  'HTTP Proxy #1',
  'node (1) [prod] / east',
  '0.61.1-upgrade',
  'ßÜÉ中文123',
  'x'.repeat(150),
  ' café  ',
];

const MULBERRY_SEEDS = [0, 1, 42, 0x12345678, 0xffffffff, 987654321];

const CATALOG_CASES = [
  { seedName: 'sh-web-01', opts: { storeEnabled: true, degraded: false } },
  { seedName: 'hz-pay-gw-02', opts: { storeEnabled: false, degraded: true } },
  { seedName: 'jp-game-relay-03', opts: { storeEnabled: true, degraded: true } },
];

function sortKeysDeep(v: any): any {
  if (Array.isArray(v)) return v.map(sortKeysDeep);
  if (v && typeof v === 'object') {
    const out: Record<string, any> = {};
    for (const k of Object.keys(v).sort()) out[k] = sortKeysDeep(v[k]);
    return out;
  }
  return v;
}

const hashVectors = HASH_INPUTS.map((input) => ({ input, output: hashString(input) }));
const mulberryVectors = MULBERRY_SEEDS.map((seed) => {
  const r = mulberry32(seed);
  const outputs = Array.from({ length: 10 }, () => r());
  return { seed, outputs };
});
const slugVectors = SLUG_INPUTS.map((input) => ({
  input,
  slug: asciiSlug(input),
  clientId: deriveClientId(input),
  clientUser: deriveClientUser(input),
}));

const catalogVectors = CATALOG_CASES.map((c) => {
  const cat = generateDemoFrpcCatalog(c.seedName, c.opts);
  return {
    seedName: c.seedName,
    opts: c.opts,
    catalog: cat,
  };
});

const tomlVectors = [
  {
    name: 'frps-default',
    kind: 'frps',
    opts: { bindPort: 7000, vhostHTTPPort: 8080, vhostHTTPSPort: 8443 },
  },
  ...CATALOG_CASES.map((c, i) => {
    const cat = generateDemoFrpcCatalog(c.seedName, c.opts);
    return {
      name: `frpc-${i}`,
      kind: 'frpc',
      opts: {
        serverAddr: '101.42.18.21',
        serverPort: 7000,
        bindPort: 7000,
        vhostHTTPPort: 8080,
        vhostHTTPSPort: 8443,
        storeEnabled: Boolean(c.opts.storeEnabled),
        proxies: cat.proxies,
        visitors: cat.fileVisitors,
      },
    };
  }),
].map((t) => {
  const toml = generateDemoToml(t.kind as 'frps' | 'frpc', t.opts as any);
  return { name: t.name, kind: t.kind, opts: t.opts, toml, parsed: parseToml(toml) };
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'frp-demo-golden-'));
let seedSnapshot: any;
let testResults: any;
try {
  configureSecurity({ dataDir: tmp, panelSecret: '' });
  const dbPath = path.join(tmp, 'demo-golden.db');
  const db = openDatabase(dbPath, tmp);
  setDbSecurityContext(db, { dataDir: tmp, panelSecret: '' });
  try {
    setSetting(db, 'demo_cleared', false);
    ensureAdminUser(db, { dataDir: tmp });
    seedDemoIfNeeded(db, true);

    const clusters = allSql<any>(
      db,
      'SELECT id, name, color, tags_json, is_demo FROM clusters WHERE is_demo = 1 ORDER BY id ASC',
    );
    const nodes = allSql<any>(
      db,
      `SELECT id, cluster_id, name, kind, endpoint, username, server_addr, server_port, client_id,
              upstream_node_id, ssh_enabled, ssh_host, ssh_user, config_path, service_name, tags_json, is_demo
       FROM nodes WHERE is_demo = 1 ORDER BY id ASC`,
    );
    const totalNodes = Number(getSql<any>(db, 'SELECT COUNT(*) AS c FROM nodes')?.c || 0);
    const totalClusters = Number(getSql<any>(db, 'SELECT COUNT(*) AS c FROM clusters')?.c || 0);
    const defaultPool = getSql<any>(db, "SELECT id, name, is_demo FROM clusters WHERE is_demo = 0 ORDER BY created_at ASC LIMIT 1");

    const stateSummaries: Record<string, any> = {};
    for (const id of ['demo-frps-sh-core-01', 'demo-frpc-sh-web-01', 'demo-frpc-gz-store-06']) {
      const st = getSql<any>(db, 'SELECT * FROM node_states WHERE node_id = ?', id);
      const summary = JSON.parse(st?.summary_json || '{}');
      const proxies = JSON.parse(st?.proxies_json || '[]');
      const clients = JSON.parse(st?.clients_json || '[]');
      const visitors = JSON.parse(st?.visitors_json || '[]');
      stateSummaries[id] = {
        status: st?.status,
        latencyMs: st?.latency_ms,
        version: st?.version,
        lastSeenAt: '$TS',
        checkedAt: '$TS',
        error: st?.error,
        capabilities: JSON.parse(st?.capabilities_json || '{}'),
        summaryDeterministic: {
          clientCount: summary.clientCount,
          onlineClientCount: summary.onlineClientCount,
          proxyOnline: summary.proxyOnline,
          proxyTotal: summary.proxyTotal,
        },
        proxyCount: proxies.length,
        clientCount: clients.length,
        visitorCount: visitors.length,
        onlineProxyCount: proxies.filter((p: any) => p.status === 'running' || p.status === 'online').length,
      };
    }

    const frpsRow = getSql<any>(db, 'SELECT * FROM nodes WHERE id = ?', 'demo-frps-sh-core-01');
    const frpcRow = getSql<any>(db, 'SELECT * FROM nodes WHERE id = ?', 'demo-frpc-sh-web-01');
    const offRow = getSql<any>(db, 'SELECT * FROM nodes WHERE id = ?', 'demo-frpc-gz-store-06');
    const tFrps = await testDemoNode(db, rowToConnInput(db, frpsRow));
    const tFrpc = await testDemoNode(db, rowToConnInput(db, frpcRow));
    const tOff = await testDemoNode(db, rowToConnInput(db, offRow));
    const normTest = (r: any) => {
      const c = JSON.parse(JSON.stringify(r));
      if (c.serverInfoPreview && 'curConns' in c.serverInfoPreview) c.serverInfoPreview.curConns = '$SIM';
      return c;
    };
    testResults = {
      frps: normTest(tFrps),
      frpc: normTest(tFrpc),
      offlineFrpc: normTest(tOff),
    };

    const metricCountRow = getSql<any>(db, "SELECT COUNT(*) AS c FROM metric_samples WHERE node_id LIKE 'demo-%'");
    const alertRows = allSql<any>(db, 'SELECT node_id, severity, title, status FROM alerts WHERE node_id LIKE ? ORDER BY node_id ASC', 'demo-frpc-%');

    // Verify seedDemoIfNeeded idempotency and clear/reset contracts on a clean re-seed.
    seedDemoIfNeeded(db, true);
    const countAfterSecondSeed = Number(getSql<any>(db, 'SELECT COUNT(*) AS c FROM nodes WHERE is_demo = 1')?.c || 0);
    const forceReseed = seedDemoData(db, true);
    ensureAdminUser(db);

    seedSnapshot = {
      seedIfNeededResult: { nodes: nodes.length, clusters: clusters.length },
      forceReseedResult: forceReseed,
      countAfterSecondSeed,
      demoNodeCount: nodes.length,
      demoClusterCount: clusters.length,
      totalNodes,
      totalClusters,
      defaultPool: defaultPool || null,
      clusters,
      nodes,
      nodeStates: stateSummaries,
      metricSampleCountForDemoLike: Number(metricCountRow?.c || 0),
      alerts: alertRows,
      demoClearedAfterSeed: false,
    };
    void sortKeysDeep;
  } finally {
    db.close();
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const outPath = path.resolve(process.cwd(), 'crates/frp-core/tests/fixtures/demo_golden.json');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
const fixture = {
  hashVectors,
  mulberryVectors,
  slugVectors,
  catalogVectors,
  tomlVectors,
  seed: seedSnapshot,
  testDemoNode: testResults,
};
fs.writeFileSync(outPath, JSON.stringify(fixture, null, 2) + '\n', 'utf8');
console.log(`Wrote ${outPath}`);
console.log(`seed nodes=${seedSnapshot.demoNodeCount} clusters=${seedSnapshot.demoClusterCount} totalNodes=${seedSnapshot.totalNodes}`);
