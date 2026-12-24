/**
 * Generates real legacy SQLite databases produced by server/db.ts + server/security.ts
 * for Rust migration compatibility tests. Output is base64 JSON.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase, setSetting, upsertNodeState, insertMetricSample, writeAudit, uuid, nowIso } from '../server/db';
import { configureSecurity, setDbSecurityContext, encryptSecret, hashPassword } from '../server/security';

const outRoot = path.resolve(process.cwd(), 'crates/frp-core/tests/fixtures/legacy_dbs');
fs.rmSync(outRoot, { recursive: true, force: true });
fs.mkdirSync(outRoot, { recursive: true });

function saveDir(caseName: string, files: Record<string, string>, srcDir: string) {
  const dir = path.join(outRoot, caseName);
  fs.mkdirSync(dir, { recursive: true });
  for (const fileName of Object.keys(files)) {
    fs.copyFileSync(path.join(srcDir, fileName), path.join(dir, fileName));
  }
}

interface Ctx {
  dataDir: string;
  panelSecret?: string;
}

function insertNode(
  db: DatabaseSync,
  ctx: Ctx,
  opts: {
    id: string;
    clusterId: string;
    kind: string;
    name: string;
    endpoint: string;
    password: string;
    sshPassword?: string;
    sshKey?: string;
    sshEnabled?: boolean;
  },
) {
  const now = nowIso();
  const enc = (s: string) => (s ? encryptSecret(s, ctx) : '');
  db.prepare(
    `INSERT INTO nodes (
      id, cluster_id, kind, name, endpoint, username, password_enc, tls_skip_verify, timeout_ms,
      server_addr, server_port, client_id, upstream_node_id, tags_json, is_demo,
      ssh_enabled, ssh_host, ssh_port, ssh_user, ssh_auth_type, ssh_password_enc, ssh_key_enc,
      config_path, service_name, use_sudo, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 6000, '', NULL, ?, NULL, '["迁移"]', 0, ?, ?, 22, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  ).run(
    opts.id,
    opts.clusterId,
    opts.kind,
    opts.name,
    opts.endpoint,
    'admin',
    enc(opts.password),
    opts.kind === 'frpc' ? 'client-mig-01' : '',
    opts.sshEnabled ? 1 : 0,
    opts.sshEnabled ? '203.0.113.10' : '',
    'root',
    opts.sshEnabled ? 'key' : 'password',
    enc(opts.sshPassword || ''),
    enc(opts.sshKey || ''),
    opts.sshEnabled ? '/etc/frp/frpc.toml' : '',
    opts.kind,
    now,
    now,
  );
  upsertNodeState(db, opts.id, {
    status: 'online',
    latencyMs: 12,
    version: '0.62.0',
    lastSeenAt: now,
    checkedAt: now,
  });
}

// Scenario 1: .panel-key encryption + uncheckpointed WAL frames
const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), 'frp-legacy-key-'));
configureSecurity({ dataDir: tmp1, panelSecret: '' });
const db1 = openDatabase(path.join(tmp1, 'frpmesh.db'), tmp1);
setDbSecurityContext(db1, { dataDir: tmp1, panelSecret: '' });

const oldAdminPassword = 'OldAdmin_7788';
db1.prepare('INSERT INTO users (id, username, password_hash, display_name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
  uuid(), 'oldadmin', hashPassword(oldAdminPassword), '旧版管理员', 'admin', nowIso(),
);
db1.prepare('INSERT INTO users (id, username, password_hash, display_name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
  uuid(), 'oldviewer', hashPassword('Viewer_8899'), '旧版只读', 'viewer', nowIso(),
);
db1.prepare("INSERT INTO clusters (id, name, description, color, tags_json, created_at) VALUES ('grp-mig', '迁移分组', '迁移测试分组', '#62a8ff', '[\"迁移\"]', ?)").run(nowIso());

const secrets1 = {
  nodePassword: 'NodeSecret-中文-!@#-1',
  sshPassword: 'SshSecret-7788',
  sshKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nFAKE-MIGRATION-KEY-MATERIAL\n-----END OPENSSH PRIVATE KEY-----',
};
insertNode(db1, { dataDir: tmp1, panelSecret: '' }, {
  id: 'node-mig-frps-1', clusterId: 'grp-mig', kind: 'frps', name: 'mig-frps', endpoint: 'http://127.0.0.1:17500',
  password: secrets1.nodePassword, sshEnabled: true,
});
insertNode(db1, { dataDir: tmp1, panelSecret: '' }, {
  id: 'node-mig-frpc-1', clusterId: 'default-pool', kind: 'frpc', name: 'mig-frpc', endpoint: 'http://127.0.0.1:17400',
  password: '', sshPassword: secrets1.sshPassword, sshKey: secrets1.sshKey, sshEnabled: true,
});
db1.prepare("INSERT INTO config_backups (id, node_id, node_name, content, note, size, created_at) VALUES ('bak-mig-1', 'node-mig-frps-1', 'mig-frps', 'bindPort = 7000\n', '迁移前备份', 16, ?)").run(nowIso());
writeAudit(db1, { userId: null, username: 'oldadmin', action: 'node.create', resourceType: 'node', targetName: 'mig-frps', detail: '旧库历史审计', ip: '127.0.0.1' });
insertMetricSample(db1, { nodeId: 'node-mig-frps-1', ts: nowIso(), trafficIn: 1024, trafficOut: 2048, rateIn: 10, rateOut: 20, curConns: 3 });
setSetting(db1, 'panel_settings', { pollIntervalSec: 25, metricsRetentionHours: 96, allowSelfSigned: false, demoEnabled: false });

db1.exec('PRAGMA wal_autocheckpoint = 0;');
insertNode(db1, { dataDir: tmp1, panelSecret: '' }, {
  id: 'node-mig-wal-only', clusterId: 'default-pool', kind: 'frps', name: 'wal-only-frps', endpoint: 'http://127.0.0.1:17501',
  password: 'WalSecret_123', sshEnabled: false,
});

const files1: Record<string, string> = {
  'frpmesh.db': '1',
  '.panel-key': '1',
};
for (const suffix of ['-wal', '-shm']) {
  const p = path.join(tmp1, 'frpmesh.db' + suffix);
  if (fs.existsSync(p)) files1['frpmesh.db' + suffix] = '1';
}
saveDir('key_file_wal', files1, tmp1);
db1.close();

// Scenario 2: PANEL_SECRET derived key, no .panel-key file
const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'frp-legacy-secret-'));
const panelSecret = 'legacy-panel-secret-xyz-2026';
const db2 = openDatabase(path.join(tmp2, 'frpmesh.db'), tmp2);
setDbSecurityContext(db2, { dataDir: tmp2, panelSecret });
db2.prepare('INSERT INTO users (id, username, password_hash, display_name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
  uuid(), 'secadmin', hashPassword('SecAdmin_9900'), '密钥管理员', 'admin', nowIso(),
);
insertNode(db2, { dataDir: tmp2, panelSecret }, {
  id: 'node-sec-frpc', clusterId: 'default-pool', kind: 'frpc', name: 'sec-frpc', endpoint: 'http://127.0.0.1:17600',
  password: 'PanelSecretNodePw!88', sshPassword: 'PanelSecretSshPw!99', sshEnabled: true,
});
setSetting(db2, 'panel_settings', { pollIntervalSec: 12, metricsRetentionHours: 24, allowSelfSigned: true, demoEnabled: false });
db2.exec('PRAGMA wal_checkpoint(TRUNCATE);');
db2.close();
if (fs.existsSync(path.join(tmp2, '.panel-key'))) {
  throw new Error('Scenario 2 must not have .panel-key');
}
const files2: Record<string, string> = { 'frpmesh.db': '1' };
saveDir('panel_secret', files2, tmp2);

// Scenario 3: legacy schema without visitors_json column (clean db, with .panel-key)
const tmp3 = fs.mkdtempSync(path.join(os.tmpdir(), 'frp-legacy-nocol-'));
const db3 = openDatabase(path.join(tmp3, 'frpmesh.db'), tmp3);
setDbSecurityContext(db3, { dataDir: tmp3, panelSecret: '' });
encryptSecret('trigger-key-generation', { dataDir: tmp3, panelSecret: '' });
db3.exec('ALTER TABLE node_states DROP COLUMN visitors_json');
db3.close();
const files3: Record<string, string> = { 'frpmesh.db': '1', '.panel-key': '1' };
saveDir('missing_visitors', files3, tmp3);

fs.writeFileSync(
  path.join(outRoot, 'meta.json'),
  JSON.stringify(
    {
      generatedBy: 'server/db.ts + server/security.ts',
      keyFileWal: {
        dir: 'key_file_wal',
        adminUsername: 'oldadmin',
        adminPassword: oldAdminPassword,
        secrets: { ...secrets1, walOnlyPassword: 'WalSecret_123' },
      },
      panelSecretDb: {
        dir: 'panel_secret',
        panelSecret,
        adminUsername: 'secadmin',
        adminPassword: 'SecAdmin_9900',
        secrets: { nodePassword: 'PanelSecretNodePw!88', sshPassword: 'PanelSecretSshPw!99' },
      },
      missingVisitorsColumn: {
        dir: 'missing_visitors',
      },
    },
    null,
    2,
  ),
  'utf8',
);

for (const dir of [tmp1, tmp2, tmp3]) {
  fs.rmSync(dir, { recursive: true, force: true });
}
const legacyJson = path.resolve(process.cwd(), 'crates/frp-core/tests/fixtures/legacy_dbs_fixture.json');
if (fs.existsSync(legacyJson)) fs.rmSync(legacyJson);
console.log('Generated legacy DB fixture directory:', outRoot);
