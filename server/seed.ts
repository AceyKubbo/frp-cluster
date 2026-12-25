import type { DatabaseSync } from 'node:sqlite';
import { loadConfig, type AppConfig } from './config.js';
import {
  allSql,
  getSetting,
  getSql,
  insertMetricSample,
  nowIso,
  runSql,
  setSetting,
  upsertNodeState,
  uuid,
  type NodeConnInput,
} from './db.js';
import {
  clearInitialAdminCredential,
  generateRandomPassword,
  hashPassword,
  readInitialAdminCredential,
  verifyPassword,
  writeInitialAdminCredential,
} from './security.js';
import {
  buildDemoSnapshot,
  clearDemoMemoryRegistry,
  deriveClientId,
  setDemoInitHint,
  type DemoInitHints,
} from './demo.js';

const PALETTE = ['#35d6c1', '#6aa8ff', '#ffb454', '#b58cff', '#ff7aa8', '#5ce08c'];

export function ensureAdminUser(
  db: DatabaseSync,
  cfg: { adminUser?: string; adminPassword?: string; dataDir?: string } = {},
): void {
  const count = Number(getSql<any>(db, 'SELECT COUNT(*) AS c FROM users')?.c || 0);
  if (count > 0) return;

  const adminUser = cfg.adminUser || process.env.ADMIN_USER || 'admin';
  let adminPassword = cfg.adminPassword || process.env.ADMIN_PASSWORD || '';
  const generated = !adminPassword;
  if (generated) {
    adminPassword = generateRandomPassword(20);
  }
  runSql(
    db,
    'INSERT INTO users (id, username, password_hash, display_name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    uuid(),
    adminUser,
    hashPassword(adminPassword),
    '系统管理员',
    'admin',
    nowIso(),
  );
  if (generated && cfg.dataDir) {
    writeInitialAdminCredential(cfg.dataDir, adminUser, adminPassword);
  }
}

/** Keep the on-disk initial credential file consistent with the DB on restart. */
export function reconcileInitialAdminCredential(db: DatabaseSync, dataDir: string): void {
  const cred = readInitialAdminCredential(dataDir);
  if (!cred) {
    // Remove a corrupt/empty leftover file if one exists.
    clearInitialAdminCredential(dataDir, '\u0000nonexistent\u0000');
    return;
  }
  const row = getSql<any>(db, 'SELECT password_hash FROM users WHERE username = ?', cred.username);
  if (!row || !verifyPassword(cred.password, row.password_hash)) {
    clearInitialAdminCredential(dataDir, cred.username);
  }
}

interface ClusterSeed {
  id: string;
  name: string;
  description: string;
  color: string;
  tags: string[];
}

// 演示数据预置 3 个可选分组，演示「分组筛选 / 泳道」能力；用户也可完全不建分组
const DEMO_CLUSTERS: ClusterSeed[] = [
  { id: 'demo-cl-east', name: '华东核心分组', description: '演示分组：华东核心骨干节点', color: '#35d6c1', tags: ['核心', '骨干'] },
  { id: 'demo-cl-south', name: '华南门店分组', description: '演示分组：门店与边缘接入节点', color: '#6aa8ff', tags: ['边缘', '门店'] },
  { id: 'demo-cl-global', name: '海外加速分组', description: '演示分组：跨境加速节点', color: '#ffb454', tags: ['跨境', '加速'] },
];

interface FrpsSeed {
  id: string;
  name: string;
  slug: string;
  serverAddr: string;
  clusterId: string;
  tags: string[];
}

const DEMO_FRPS: FrpsSeed[] = [
  { id: 'demo-frps-sh-core-01', name: 'sh-core-frps-01', slug: 'sh-core-01', serverAddr: '101.42.18.21', clusterId: 'demo-cl-east', tags: ['核心', '网关', '生产', '主用'] },
  { id: 'demo-frps-hz-core-02', name: 'hz-core-frps-02', slug: 'hz-core-02', serverAddr: '101.42.18.22', clusterId: 'demo-cl-east', tags: ['核心', '网关', '生产'] },
  { id: 'demo-frps-sz-edge-01', name: 'sz-edge-frps-01', slug: 'sz-edge-01', serverAddr: '119.28.66.15', clusterId: 'demo-cl-south', tags: ['边缘', '网关', '接入'] },
  { id: 'demo-frps-sg-global-01', name: 'sg-global-frps-01', slug: 'sg-global-01', serverAddr: '8.219.77.30', clusterId: 'demo-cl-global', tags: ['跨境', '骨干', '海外'] },
];

interface FrpcSeed {
  slug: string;
  name: string;
  frpsId: string;
  tags: string[];
  storeEnabled: boolean;
  degraded?: boolean;
  offline?: boolean;
}

const DEMO_FRPC: FrpcSeed[] = [
  { slug: 'sh-web-01', name: 'sh-prod-web-01', frpsId: 'demo-frps-sh-core-01', tags: ['生产', '业务-A', 'Web', 'SSH'], storeEnabled: true },
  { slug: 'sh-order-svc', name: 'sh-order-svc-02', frpsId: 'demo-frps-sh-core-01', tags: ['生产', '业务-A', '订单'], storeEnabled: true },
  { slug: 'sh-db-bastion', name: 'sh-bastion-03', frpsId: 'demo-frps-sh-core-01', tags: ['数据库', '运维', 'SSH'], storeEnabled: false },
  { slug: 'hz-api-gw-01', name: 'hz-api-gw-01', frpsId: 'demo-frps-sh-core-01', tags: ['业务-B', 'API', '网关'], storeEnabled: true },
  { slug: 'sh-pay-relay', name: 'sh-pay-relay-05', frpsId: 'demo-frps-sh-core-01', tags: ['生产', '支付', '核心'], storeEnabled: true },
  { slug: 'hz-pay-gw-02', name: 'hz-pay-gw-02', frpsId: 'demo-frps-hz-core-02', tags: ['生产', '支付', '告警'], storeEnabled: false, degraded: true },
  { slug: 'hz-erp-client', name: 'hz-erp-client-07', frpsId: 'demo-frps-hz-core-02', tags: ['生产', 'ERP', '业务-B'], storeEnabled: true },
  { slug: 'hz-log-agent', name: 'hz-log-agent-08', frpsId: 'demo-frps-hz-core-02', tags: ['日志', '监控'], storeEnabled: true },
  { slug: 'sz-store-01', name: 'sz-store-01', frpsId: 'demo-frps-sz-edge-01', tags: ['门店', 'POS', '业务-A'], storeEnabled: true },
  { slug: 'sz-store-02', name: 'sz-store-02', frpsId: 'demo-frps-sz-edge-01', tags: ['门店', 'POS'], storeEnabled: true },
  { slug: 'sz-cam-nvr-03', name: 'sz-cam-nvr-03', frpsId: 'demo-frps-sz-edge-01', tags: ['门店', '监控', '视频'], storeEnabled: true },
  { slug: 'gz-store-04', name: 'gz-store-04', frpsId: 'demo-frps-sz-edge-01', tags: ['门店', '广州'], storeEnabled: false },
  { slug: 'gz-warehouse-05', name: 'gz-warehouse-05', frpsId: 'demo-frps-sz-edge-01', tags: ['仓储', 'IoT'], storeEnabled: true },
  { slug: 'gz-store-06', name: 'gz-store-06', frpsId: 'demo-frps-sz-edge-01', tags: ['门店', '广州', '离线'], storeEnabled: true, offline: true },
  { slug: 'sg-cdn-edge-01', name: 'sg-cdn-edge-01', frpsId: 'demo-frps-sg-global-01', tags: ['跨境', '加速', '新加坡'], storeEnabled: true },
  { slug: 'sg-cross-02', name: 'sg-cross-02', frpsId: 'demo-frps-sg-global-01', tags: ['跨境', '网关', '业务-A'], storeEnabled: false },
  { slug: 'jp-game-relay-03', name: 'jp-game-relay-03', frpsId: 'demo-frps-sg-global-01', tags: ['跨境', '游戏', '东京'], storeEnabled: true, degraded: true },
  { slug: 'sg-api-bridge-04', name: 'sg-api-bridge-04', frpsId: 'demo-frps-sg-global-01', tags: ['海外', 'API'], storeEnabled: true },
];

function resolveClusterIdForSeed(db: DatabaseSync, spec: ClusterSeed, createdAt: string): string {
  const byName = getSql<any>(db, 'SELECT id FROM clusters WHERE name = ?', spec.name);
  if (byName) return byName.id;
  const byId = getSql<any>(db, 'SELECT id FROM clusters WHERE id = ?', spec.id);
  const id = byId ? `demo-${spec.id}-${uuid().slice(0, 6)}` : spec.id;
  runSql(
    db,
    `INSERT INTO clusters (id, name, code, environment, region, description, color, tags_json, is_demo, created_at)
     VALUES (?, ?, '', '', '', ?, ?, ?, 1, ?)`,
    id,
    spec.name,
    spec.description,
    spec.color,
    JSON.stringify(spec.tags),
    createdAt,
  );
  return id;
}

export function seedDemoIfNeeded(
  db: DatabaseSync,
  seedDemo = true,
  adminCfg?: { adminUser?: string; adminPassword?: string; dataDir?: string },
): void {
  if (adminCfg) ensureAdminUser(db, adminCfg);
  if (!seedDemo) return;
  const cleared = getSetting<boolean>(db, 'demo_cleared', false);
  if (cleared) return;
  const demoCount = Number(getSql<any>(db, 'SELECT COUNT(*) AS c FROM nodes WHERE is_demo = 1')?.c || 0);
  if (demoCount > 0) return;
  seedDemoData(db, false);
}

export function seedDemoData(db: DatabaseSync, force = false): { nodes: number; clusters: number } {
  if (force) {
    clearDemoData(db, { keepClearedFlag: true });
  } else {
    const demoCount = Number(getSql<any>(db, 'SELECT COUNT(*) AS c FROM nodes WHERE is_demo = 1')?.c || 0);
    if (demoCount > 0) return { nodes: demoCount, clusters: 0 };
  }

  setSetting(db, 'demo_cleared', false);
  clearDemoMemoryRegistry(db);
  const now = nowIso();
  const createdAt = now;

  db.exec('BEGIN');
  try {
    const clusterIdMap = new Map<string, string>();
    for (const c of DEMO_CLUSTERS) {
      clusterIdMap.set(c.id, resolveClusterIdForSeed(db, c, createdAt));
    }

    const hintsByNode = new Map<string, DemoInitHints>();
    const connByNode = new Map<string, NodeConnInput>();
    const insertedNodeIds: string[] = [];

    for (const f of DEMO_FRPS) {
      const endpoint = `demo://frps-${f.slug}`;
      const existing = getSql<any>(db, 'SELECT id FROM nodes WHERE endpoint = ? AND kind = ?', endpoint, 'frps');
      const id = existing?.id || f.id;
      const clusterId = clusterIdMap.get(f.clusterId)!;
      if (existing) {
        runSql(
          db,
          `UPDATE nodes SET cluster_id = ?, is_demo = 1, ssh_enabled = 1, ssh_host = 'demo-ssh', ssh_user = 'ops',
           config_path = '/etc/frp/frps.toml', service_name = 'frps', server_addr = ?, server_port = 7000, updated_at = ? WHERE id = ?`,
          clusterId,
          f.serverAddr,
          now,
          id,
        );
      } else {
        runSql(
          db,
          `INSERT INTO nodes (
            id, cluster_id, kind, name, endpoint, username, tls_skip_verify, timeout_ms,
            server_addr, server_port, tags_json, is_demo,
            ssh_enabled, ssh_host, ssh_port, ssh_user, ssh_auth_type, config_path, service_name, use_sudo,
            created_at, updated_at
          ) VALUES (?, ?, 'frps', ?, ?, 'admin', 0, 6000, ?, 7000, ?, 1, 1, 'demo-ssh', 22, 'ops', 'password', '/etc/frp/frps.toml', 'frps', 0, ?, ?)`,
          id,
          clusterId,
          f.name,
          endpoint,
          f.serverAddr,
          JSON.stringify(f.tags),
          createdAt,
          now,
        );
      }
      hintsByNode.set(id, { storeEnabled: false, offline: false, degraded: false, bindPort: 7000, vhostHTTPPort: 8080, vhostHTTPSPort: 8443 });
      connByNode.set(id, {
        id,
        kind: 'frps',
        name: f.name,
        endpoint,
        username: 'admin',
        isDemo: true,
        serverAddr: f.serverAddr,
        serverPort: 7000,
        sshEnabled: true,
        sshHost: 'demo-ssh',
        sshUser: 'ops',
        configPath: '/etc/frp/frps.toml',
        serviceName: 'frps',
      });
      insertedNodeIds.push(id);
    }

    for (const fc of DEMO_FRPC) {
      const frpsSeed = DEMO_FRPS.find((f) => f.id === fc.frpsId)!;
      const endpoint = `demo://frpc-${fc.slug}`;
      const existing = getSql<any>(db, 'SELECT id FROM nodes WHERE endpoint = ? AND kind = ?', endpoint, 'frpc');
      const id = existing?.id || `demo-frpc-${fc.slug}`;
      const clusterId = clusterIdMap.get(frpsSeed.clusterId)!;
      const upstreamIdRow = getSql<any>(db, 'SELECT id FROM nodes WHERE endpoint = ?', `demo://frps-${frpsSeed.slug}`);
      const upstreamId = upstreamIdRow?.id || frpsSeed.id;
      const clientId = deriveClientId(fc.slug);
      if (existing) {
        runSql(
          db,
          `UPDATE nodes SET cluster_id = ?, client_id = ?, server_addr = ?, server_port = 7000,
           upstream_node_id = ?, tags_json = ?, is_demo = 1, updated_at = ? WHERE id = ?`,
          clusterId,
          clientId,
          frpsSeed.serverAddr,
          upstreamId,
          JSON.stringify(fc.tags),
          now,
          id,
        );
      } else {
        runSql(
          db,
          `INSERT INTO nodes (
            id, cluster_id, kind, name, endpoint, username, tls_skip_verify, timeout_ms,
            server_addr, server_port, client_id, upstream_node_id, tags_json, is_demo,
            ssh_enabled, created_at, updated_at
          ) VALUES (?, ?, 'frpc', ?, ?, 'admin', 0, 6000, ?, 7000, ?, ?, ?, 1, 0, ?, ?)`,
          id,
          clusterId,
          fc.name,
          endpoint,
          frpsSeed.serverAddr,
          clientId,
          upstreamId,
          JSON.stringify(fc.tags),
          createdAt,
          now,
        );
      }
      hintsByNode.set(id, {
        storeEnabled: fc.storeEnabled,
        offline: Boolean(fc.offline),
        degraded: Boolean(fc.degraded),
      });
      connByNode.set(id, {
        id,
        kind: 'frpc',
        name: fc.name,
        endpoint,
        username: 'admin',
        isDemo: true,
        clientId,
        serverAddr: frpsSeed.serverAddr,
        serverPort: 7000,
        sshEnabled: false,
      });
      insertedNodeIds.push(id);
    }

    // 先统一注册全部初始化 hints，再生成快照（保证 frps 聚合兄弟 frpc 时参数一致）
    for (const id of insertedNodeIds) {
      setDemoInitHint(db, id, hintsByNode.get(id)!);
    }
    for (const id of insertedNodeIds) {
      const c = connByNode.get(id)!;
      const snap = buildDemoSnapshot(db, c);
      const hints = hintsByNode.get(id)!;
      const lastSeen = hints.offline ? new Date(Date.now() - 42 * 60_000).toISOString() : now;
      upsertNodeState(db, id, {
        status: snap.status,
        latencyMs: hints.offline ? null : snap.latencyMs,
        version: snap.version,
        lastSeenAt: lastSeen,
        checkedAt: now,
        error: hints.offline ? '模拟连接超时：演示节点管理端口无响应（connect ETIMEDOUT demo-sandbox）' : '',
        capabilities: snap.capabilities,
        summary: snap.summary,
        serverInfo: snap.serverInfo,
        proxies: snap.proxies,
        visitors: snap.visitors || [],
        clients: snap.clients,
        storeProxies: snap.storeProxies,
      });
      void hints;
    }

    // 生成过去 6 小时平滑曲线指标样本（每 4 分钟一条 + 当前点）
    const nowMs = Date.now();
    const stepMs = 4 * 60_000;
    const totalSteps = 90;
    const curStateRows = allSql<any>(db, 'SELECT node_id, summary_json, status FROM node_states WHERE node_id LIKE ? OR node_id IN (SELECT id FROM nodes WHERE is_demo = 1)', 'demo-%');
    for (const row of curStateRows) {
      const summary = JSON.parse(row.summary_json || '{}');
      const baseIn = Math.max(8000, Number(summary.rateIn) || 60000);
      const baseOut = Math.max(12000, Number(summary.rateOut) || 120000);
      const offline = row.status === 'offline';
      const baseConns = Math.max(1, Number(summary.curConns) || 50);
      for (let s = totalSteps; s >= 0; s--) {
        const tMs = nowMs - s * stepMs;
        const wave1 = Math.sin(tMs / 720_000) * 0.22;
        const wave2 = Math.cos(tMs / 230_000 + s * 0.1) * 0.11;
        const factor = offline ? Math.max(0, (1 - s / totalSteps) * 0.05) : 1;
        const rateIn = offline ? baseIn * factor : Math.round(baseIn * (1 + wave1 + wave2));
        const rateOut = offline ? baseOut * factor : Math.round(baseOut * (1 - wave1 * 0.8 + wave2));
        const curConns = offline ? Math.round(baseConns * factor) : Math.max(1, Math.round(baseConns * (1 + wave2 * 1.4)));
        insertMetricSample(db, {
          nodeId: row.node_id,
          ts: new Date(tMs).toISOString(),
          trafficIn: Math.round((summary.trafficIn || 0) - s * stepMs / 1000 * (offline ? 0 : baseIn)),
          trafficOut: Math.round((summary.trafficOut || 0) - s * stepMs / 1000 * (offline ? 0 : baseOut)),
          rateIn,
          rateOut,
          curConns,
          clientCount: Math.round(Number(summary.clientCount) || 0),
          proxyOnline: offline ? 0 : Math.round(Number(summary.proxyOnline) || 0),
          proxyTotal: Math.round(Number(summary.proxyTotal) || 0),
        });
      }
    }

    // 初始演示告警（离线节点 critical + 降级节点 warning）
    for (const fc of DEMO_FRPC.filter((x) => x.offline || x.degraded)) {
      const id = `demo-frpc-${fc.slug}`;
      const row = getSql<any>(db, 'SELECT name FROM nodes WHERE id = ?', id);
      const nodeName = row?.name || fc.name;
      if (fc.offline) {
        const aid = uuid();
        runSql(
          db,
          `INSERT INTO alerts (id, node_id, node_name, dedupe_key, severity, title, message, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'critical', '节点离线', ?, 'active', ?, ?)`,
          aid,
          id,
          nodeName,
          `node-offline-${id}`,
          '模拟连接超时：演示节点管理端口无响应（connect ETIMEDOUT demo-sandbox）',
          now,
          now,
        );
      } else {
        runSql(
          db,
          `INSERT INTO alerts (id, node_id, node_name, dedupe_key, severity, title, message, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'warning', '节点运行降级', '部分隧道代理启动失败：start proxy error: bind address already in use', 'active', ?, ?)`,
          uuid(),
          id,
          nodeName,
          `node-degraded-${id}`,
          now,
          now,
        );
      }
    }

    setSetting(db, 'demo_cleared', false);
    const settings = getSetting<any>(db, 'panel_settings', {});
    setSetting(db, 'panel_settings', { ...settings, demoEnabled: true });
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }

  return {
    nodes: Number(getSql<any>(db, 'SELECT COUNT(*) AS c FROM nodes WHERE is_demo = 1')?.c || 0),
    clusters: Number(getSql<any>(db, 'SELECT COUNT(*) AS c FROM clusters WHERE is_demo = 1')?.c || 0),
  };
}

export function clearDemoData(
  db: DatabaseSync,
  opts: { keepClearedFlag?: boolean } = {},
): { removed: number } {
  const demoNodes = allSql<{ id: string }>(db, "SELECT id FROM nodes WHERE is_demo = 1 OR endpoint LIKE 'demo://%'");
  const demoNodeIds = new Set(demoNodes.map((n) => n.id));
  const removed = demoNodeIds.size;

  db.exec('BEGIN');
  try {
    runSql(db, "DELETE FROM nodes WHERE is_demo = 1 OR endpoint LIKE 'demo://%'");
    // 删除不再有任何节点的演示分组（内置默认资源池 is_demo=0，不会被误删）
    const demoClusters = allSql<{ id: string }>(db, 'SELECT id FROM clusters WHERE is_demo = 1');
    for (const c of demoClusters) {
      const remaining = Number(getSql<any>(db, 'SELECT COUNT(*) AS c FROM nodes WHERE cluster_id = ?', c.id)?.c || 0);
      if (remaining === 0) {
        runSql(db, 'DELETE FROM clusters WHERE id = ?', c.id);
      }
    }
    // 清理演示节点的活跃离线/降级告警，避免残留指向已删除节点
    for (const nid of demoNodeIds) {
      runSql(db, "DELETE FROM alerts WHERE node_id = ? AND status != 'resolved'", nid);
    }
    clearDemoMemoryRegistry(db);
    if (!opts.keepClearedFlag) {
      setSetting(db, 'demo_cleared', true);
      const settings = getSetting<any>(db, 'panel_settings', {});
      setSetting(db, 'panel_settings', { ...settings, demoEnabled: false });
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }
  return { removed };
}

export function resetDemoData(db: DatabaseSync, cfg?: AppConfig): { nodes: number; clusters: number } {
  const c = cfg || loadConfig();
  void c;
  clearDemoData(db, { keepClearedFlag: true });
  return seedDemoData(db, true);
}
