import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp, type AppHandle } from '../server/app';

const FIXED_NOW = 1_798_000_000_000;

function iso(offsetMs: number): string {
  return new Date(FIXED_NOW + offsetMs).toISOString();
}

function sqlStr(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

function insertCluster(row: {
  id: string;
  name: string;
  description?: string;
  color?: string;
  tags?: string[];
  isDemo?: number;
  env?: string;
  createdAt: string;
}): string {
  const desc = sqlStr(row.description ?? '');
  const color = sqlStr(row.color ?? '#35d6c1');
  const tags = sqlStr(JSON.stringify(row.tags ?? []));
  const env = sqlStr(row.env ?? '');
  const isDemo = row.isDemo ?? 0;
  return `INSERT INTO clusters (id, name, code, environment, region, description, color, tags_json, is_demo, created_at) VALUES (${sqlStr(row.id)}, ${sqlStr(row.name)}, '', ${env}, '', ${desc}, ${color}, ${tags}, ${isDemo}, ${sqlStr(row.createdAt)});`;
}

function insertNode(row: {
  id: string;
  clusterId: string;
  kind: 'frps' | 'frpc';
  name: string;
  endpoint: string;
  username?: string;
  pw?: string;
  upstreamId?: string | null;
  tags?: string[];
  isDemo?: number;
  sshEnabled?: number;
  createdAt: string;
}): string {
  const pwEnc = sqlStr(row.pw ? `enc:${row.pw}` : '');
  const up = row.upstreamId === null || row.upstreamId === undefined ? 'NULL' : sqlStr(row.upstreamId);
  return `INSERT INTO nodes (id, cluster_id, kind, name, endpoint, username, password_enc, tls_skip_verify, timeout_ms, server_addr, server_port, client_id, upstream_node_id, tags_json, is_demo, ssh_enabled, ssh_host, ssh_port, ssh_user, ssh_auth_type, ssh_password_enc, ssh_key_enc, config_path, service_name, use_sudo, created_at, updated_at) VALUES (${sqlStr(row.id)}, ${sqlStr(row.clusterId)}, '${row.kind}', ${sqlStr(row.name)}, ${sqlStr(row.endpoint)}, ${sqlStr(row.username ?? 'admin')}, ${pwEnc}, 0, 6000, '', NULL, '', ${up}, ${sqlStr(JSON.stringify(row.tags ?? []))}, ${row.isDemo ?? 0}, ${row.sshEnabled ?? 0}, '', 22, '', 'password', '', '', '', '', 0, ${sqlStr(row.createdAt)}, ${sqlStr(row.createdAt)});`;
}

function summaryJson(s: Partial<Record<string, number>>): string {
  const full = {
    curConns: 0,
    clientCount: 0,
    onlineClientCount: 0,
    proxyOnline: 0,
    proxyTotal: 0,
    trafficIn: 0,
    trafficOut: 0,
    todayTrafficIn: 0,
    todayTrafficOut: 0,
    rateIn: 0,
    rateOut: 0,
    ...s,
  };
  return JSON.stringify(full);
}

function insertState(row: {
  nodeId: string;
  status: string;
  version?: string;
  summary?: Record<string, number>;
  proxies?: Array<Record<string, unknown>>;
}): string {
  const ver = sqlStr(row.version ?? '');
  const sum = sqlStr(summaryJson(row.summary ?? {}));
  const proxies = sqlStr(JSON.stringify(row.proxies ?? []));
  const caps = sqlStr(JSON.stringify({ api: true, store: false, ssh: false, configRead: true, configWrite: false, restart: false, clearOffline: row.status === 'offline' }));
  return `INSERT INTO node_states (node_id, status, latency_ms, version, last_seen_at, checked_at, error, capabilities_json, summary_json, server_info_json, proxies_json, clients_json, store_proxies_json, visitors_json) VALUES (${sqlStr(row.nodeId)}, ${sqlStr(row.status)}, 12, ${ver}, ${sqlStr(iso(-120_000))}, ${sqlStr(iso(-60_000))}, '', ${caps}, ${sum}, NULL, ${proxies}, '[]', '[]', '[]');`;
}

function insertAlert(row: {
  id: string;
  nodeId?: string | null;
  nodeName?: string | null;
  severity: string;
  status: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}): string {
  const nodeId = row.nodeId ? sqlStr(row.nodeId) : 'NULL';
  const nodeName = row.nodeName ? sqlStr(row.nodeName) : 'NULL';
  const resolvedAt = row.status === 'resolved' ? sqlStr(row.updatedAt) : 'NULL';
  return `INSERT INTO alerts (id, node_id, node_name, dedupe_key, severity, title, message, status, created_at, updated_at, resolved_at) VALUES (${sqlStr(row.id)}, ${nodeId}, ${nodeName}, ${sqlStr('dedupe-' + row.id)}, ${sqlStr(row.severity)}, ${sqlStr(row.title)}, ${sqlStr('detail of ' + row.id)}, ${sqlStr(row.status)}, ${sqlStr(row.createdAt)}, ${sqlStr(row.updatedAt)}, ${resolvedAt});`;
}

function insertJob(row: {
  id: string;
  name: string;
  status: string;
  total: number;
  completed: number;
  createdAt: string;
}): string {
  const options = JSON.stringify({ concurrency: 5, stopOnError: false, timeoutMs: 15000, dryRun: false, retryCount: 0 });
  const params = JSON.stringify({ targetIds: ['n-srv-1'], force: row.status === 'running' });
  return `INSERT INTO batch_jobs (id, name, action, status, target_ids_json, params_json, options_json, total, completed, succeeded, failed, skipped, running, created_by, created_at, started_at, finished_at, parent_job_id) VALUES (${sqlStr(row.id)}, ${sqlStr(row.name)}, 'restart', ${sqlStr(row.status)}, '["n-srv-1"]', ${sqlStr(params)}, ${sqlStr(options)}, ${row.total}, ${row.completed}, ${Math.max(0, row.completed - 1)}, ${row.completed > 0 ? 1 : 0}, 0, ${row.status === 'running' ? 1 : 0}, 'admin', ${sqlStr(row.createdAt)}, ${sqlStr(row.createdAt)}, NULL, NULL);`;
}

function insertSample(row: {
  nodeId: string;
  ts: string;
  rateIn?: number;
  rateOut?: number;
  trafficIn?: number;
  trafficOut?: number;
  curConns?: number;
  clientCount?: number;
  proxyOnline?: number;
  proxyTotal?: number;
}): string {
  return `INSERT INTO metric_samples (node_id, ts, traffic_in, traffic_out, rate_in, rate_out, cur_conns, client_count, proxy_online, proxy_total) VALUES (${sqlStr(row.nodeId)}, ${sqlStr(row.ts)}, ${row.trafficIn ?? 0}, ${row.trafficOut ?? 0}, ${row.rateIn ?? 0}, ${row.rateOut ?? 0}, ${row.curConns ?? 0}, ${row.clientCount ?? 0}, ${row.proxyOnline ?? 0}, ${row.proxyTotal ?? 0});`;
}

const DEFAULT_CLUSTER_SQL = insertCluster({
  id: 'default-pool',
  name: '默认资源池',
  description: '未指定分组的节点统一归入默认资源池',
  createdAt: '2026-12-20T00:00:00.000Z',
});

const MIN = 60_000;
const HOUR = 3_600_000;

// Align sample timestamps to exact 1-minute boundaries relative to FIXED_NOW so buckets are stable.
function minAgo(minutes: number, extraMs = 0): string {
  const base = Math.floor(FIXED_NOW / MIN) * MIN;
  return new Date(base - minutes * MIN + extraMs).toISOString();
}

const scenarios: Array<{ name: string; sql: string[]; queries: Array<{ label: string; query: string | null }>; expected?: Record<string, unknown> }> = [
  {
    name: 'empty_seed_demo_false',
    sql: [DEFAULT_CLUSTER_SQL],
    queries: [
      { label: 'no_query', query: null },
      { label: 'hours_6', query: '6' },
      { label: 'hours_1', query: '1' },
      { label: 'hours_24', query: '24' },
      { label: 'hours_empty', query: '' },
      { label: 'hours_0', query: '0' },
      { label: 'hours_abc', query: 'abc' },
      { label: 'hours_1000', query: '1000' },
      { label: 'hours_0_25', query: '0.25' },
    ],
  },
  {
    name: 'populated_clusters_metrics_jobs_alerts',
    sql: [
      DEFAULT_CLUSTER_SQL,
      insertCluster({ id: 'c-east', name: '华东分组', description: '生产核心', color: '#62a8ff', tags: ['核心', '华东'], createdAt: '2026-12-20T01:00:00.000Z' }),
      insertCluster({ id: 'c-north', name: '华北分组', color: '#ffb454', tags: ['门店'], env: 'staging', createdAt: '2026-12-20T02:00:00.000Z' }),
      insertCluster({ id: 'c-empty', name: '空分组', description: '无节点分组', color: '#4ade80', createdAt: '2026-12-20T03:00:00.000Z' }),
      insertCluster({ id: 'c-demo', name: '演示分组', isDemo: 1, createdAt: '2026-12-20T04:00:00.000Z' }),

      insertNode({ id: 'n-srv-1', clusterId: 'c-east', kind: 'frps', name: 'frps-east-1', endpoint: 'http://10.0.0.1:7500', pw: 'pw1', createdAt: '2026-12-20T10:00:00.000Z', tags: ['入口'] }),
      insertNode({ id: 'n-srv-2', clusterId: 'c-north', kind: 'frps', name: 'frps-north-1', endpoint: 'http://10.0.0.2:7500', createdAt: '2026-12-20T10:01:00.000Z' }),
      insertNode({ id: 'n-cli-1', clusterId: 'c-east', kind: 'frpc', name: 'frpc-a', endpoint: 'http://10.0.1.1:7400', upstreamId: 'n-srv-1', createdAt: '2026-12-20T10:02:00.000Z' }),
      insertNode({ id: 'n-cli-2', clusterId: 'c-east', kind: 'frpc', name: 'frpc-b', endpoint: 'http://10.0.1.2:7400', upstreamId: 'n-srv-1', createdAt: '2026-12-20T10:03:00.000Z', sshEnabled: 1 }),
      insertNode({ id: 'n-cli-3', clusterId: 'c-north', kind: 'frpc', name: 'frpc-c', endpoint: 'http://10.0.1.3:7400', upstreamId: 'n-srv-2', createdAt: '2026-12-20T10:04:00.000Z' }),
      insertNode({ id: 'n-demo-1', clusterId: 'default-pool', kind: 'frpc', name: 'demo-node', endpoint: 'demo://demo-node', isDemo: 1, createdAt: '2026-12-20T10:05:00.000Z' }),
      insertNode({ id: 'n-def-1', clusterId: 'default-pool', kind: 'frpc', name: 'def-client', endpoint: 'http://10.0.9.9:7400', createdAt: '2026-12-20T10:06:00.000Z' }),
      insertNode({ id: 'n-def-2', clusterId: 'default-pool', kind: 'frps', name: 'def-server', endpoint: 'http://10.0.9.10:7500', createdAt: '2026-12-20T10:07:00.000Z' }),

      insertState({ nodeId: 'n-srv-1', status: 'online', version: '0.62.0', summary: { curConns: 120, clientCount: 8, onlineClientCount: 6, proxyOnline: 30, proxyTotal: 32, trafficIn: 10000, trafficOut: 20000, rateIn: 123.5, rateOut: 456.25 }, proxies: [{ type: 'tcp' }, { type: 'udp' }] }),
      insertState({ nodeId: 'n-srv-2', status: 'degraded', version: '0.61.0', summary: { curConns: 30, clientCount: 4, onlineClientCount: 3, proxyOnline: 10, proxyTotal: 14, trafficIn: 4000, trafficOut: 8000, rateIn: 44.4, rateOut: 55.5 }, proxies: [{ type: 'http' }] }),
      insertState({ nodeId: 'n-cli-1', status: 'online', version: '0.62.0', summary: { curConns: 11, proxyOnline: 9, proxyTotal: 10, rateIn: 10.5, rateOut: 20.5 }, proxies: [{ type: 'tcp' }, { type: 'udp' }, { type: 'TCP' }, { name: 'no-type' }] }),
      insertState({ nodeId: 'n-cli-2', status: 'degraded', version: '', summary: { curConns: 5, proxyOnline: 4, proxyTotal: 7, rateIn: 2, rateOut: 3 }, proxies: [{ type: 'http' }, { type: 'https' }, { type: '' }, { type: 'stcp' }] }),
      insertState({ nodeId: 'n-cli-3', status: 'offline', version: '0.60.1', summary: { curConns: 0, proxyOnline: 0, proxyTotal: 6 }, proxies: [{ type: 'sudp' }] }),
      insertState({ nodeId: 'n-demo-1', status: 'online', version: '0.62.0', summary: { proxyOnline: 2, proxyTotal: 3 }, proxies: [{ type: 'tcp' }] }),
      insertState({ nodeId: 'n-def-1', status: 'offline', version: '0.61.0', summary: { proxyOnline: 1, proxyTotal: 4 }, proxies: [{ type: 'xtcp' }] }),
      // n-def-2 has no node_states row -> status 'unknown', version '' -> 未知

      insertAlert({ id: 'al-1', nodeId: 'n-srv-1', nodeName: 'frps-east-1', severity: 'warning', status: 'active', title: 'warn srv1', createdAt: iso(-10 * HOUR), updatedAt: iso(-30 * MIN) }),
      insertAlert({ id: 'al-2', nodeId: 'n-cli-1', nodeName: 'frpc-a', severity: 'critical', status: 'active', title: 'crit cli1', createdAt: iso(-9 * HOUR), updatedAt: iso(-60 * MIN) }),
      insertAlert({ id: 'al-3', nodeId: 'n-srv-2', nodeName: 'frps-north-1', severity: 'critical', status: 'active', title: 'crit srv2 newer', createdAt: iso(-8 * HOUR), updatedAt: iso(-10 * MIN) }),
      insertAlert({ id: 'al-4', nodeId: 'n-cli-2', nodeName: 'frpc-b', severity: 'info', status: 'active', title: 'info cli2', createdAt: iso(-7 * HOUR), updatedAt: iso(-20 * MIN) }),
      insertAlert({ id: 'al-5', nodeId: 'n-cli-3', nodeName: 'frpc-c', severity: 'critical', status: 'acknowledged', title: 'ack crit', createdAt: iso(-6 * HOUR), updatedAt: iso(-5 * MIN) }),
      insertAlert({ id: 'al-6', nodeId: 'n-srv-1', nodeName: 'frps-east-1', severity: 'warning', status: 'acknowledged', title: 'ack warn', createdAt: iso(-6 * HOUR), updatedAt: iso(-40 * MIN) }),
      ...Array.from({ length: 7 }, (_, i) => insertAlert({
        id: `al-extra-${i + 1}`,
        severity: i % 2 === 0 ? 'critical' : 'warning',
        status: 'active',
        title: `extra ${i + 1}`,
        createdAt: iso(-(20 - i) * MIN),
        updatedAt: iso(-(i + 1) * MIN),
      })),
      insertAlert({ id: 'al-res-1', severity: 'critical', status: 'resolved', title: 'resolved crit', createdAt: iso(-3 * HOUR), updatedAt: iso(-1 * MIN) }),
      insertAlert({ id: 'al-res-2', severity: 'warning', status: 'resolved', title: 'resolved warn', createdAt: iso(-4 * HOUR), updatedAt: iso(-2 * MIN) }),

      insertJob({ id: 'job-1', name: 'job 1', status: 'succeeded', total: 10, completed: 10, createdAt: iso(-5 * HOUR) }),
      insertJob({ id: 'job-2', name: 'job 2', status: 'running', total: 10, completed: 4, createdAt: iso(-4 * HOUR) }),
      insertJob({ id: 'job-3', name: 'job 3', status: 'queued', total: 3, completed: 0, createdAt: iso(-3 * HOUR) }),
      // Same created_at as job-3 to exercise rowid DESC tie-break
      insertJob({ id: 'job-4', name: 'job 4 tie', status: 'failed', total: 5, completed: 3, createdAt: iso(-3 * HOUR) }),
      insertJob({ id: 'job-5', name: 'job 5', status: 'succeeded', total: 2, completed: 2, createdAt: iso(-2 * HOUR) }),
      insertJob({ id: 'job-6', name: 'job 6', status: 'queued', total: 8, completed: 1, createdAt: iso(-1 * HOUR) }),
      insertJob({ id: 'job-7', name: 'job 7', status: 'running', total: 6, completed: 5, createdAt: iso(-30 * MIN) }),
      insertJob({ id: 'job-8', name: 'job 8', status: 'succeeded', total: 1, completed: 1, createdAt: iso(-10 * MIN) }),

      // frps metrics inside windows (both within 1h and older than 1h but within 24h)
      insertSample({ nodeId: 'n-srv-1', ts: minAgo(5, 10_000), rateIn: 100.3, rateOut: 200.2, trafficIn: 1000, trafficOut: 2000, curConns: 10, clientCount: 2, proxyOnline: 5, proxyTotal: 6 }),
      // Two samples for same node in same 1-min bucket (minAgo(6, 5s) and minAgo(6, 25s) share floor minute) -> averages rounded
      insertSample({ nodeId: 'n-srv-1', ts: minAgo(6, 5_000), rateIn: 101.0, rateOut: 201.0, trafficIn: 100, trafficOut: 200, curConns: 11, clientCount: 3, proxyOnline: 6, proxyTotal: 7 }),
      insertSample({ nodeId: 'n-srv-1', ts: minAgo(6, 25_000), rateIn: 202.0, rateOut: 302.0, trafficIn: 200, trafficOut: 400, curConns: 12, clientCount: 4, proxyOnline: 7, proxyTotal: 8 }),
      insertSample({ nodeId: 'n-srv-2', ts: minAgo(6, 15_000), rateIn: 50.5, rateOut: 60.5, trafficIn: 50, trafficOut: 60, curConns: 4, clientCount: 1, proxyOnline: 2, proxyTotal: 3 }),
      insertSample({ nodeId: 'n-srv-1', ts: minAgo(45, 30_000), rateIn: 77.7, rateOut: 88.8, trafficIn: 700, trafficOut: 800, curConns: 7, clientCount: 7, proxyOnline: 7, proxyTotal: 7 }),
      insertSample({ nodeId: 'n-srv-1', ts: minAgo(90), rateIn: 90, rateOut: 90, trafficIn: 900, trafficOut: 900, curConns: 9, clientCount: 9, proxyOnline: 9, proxyTotal: 9 }),
      insertSample({ nodeId: 'n-srv-1', ts: minAgo(300), rateIn: 30, rateOut: 30, trafficIn: 300, trafficOut: 300, curConns: 3, clientCount: 3, proxyOnline: 3, proxyTotal: 3 }),
      insertSample({ nodeId: 'n-srv-1', ts: minAgo(20 * 60), rateIn: 20, rateOut: 20, trafficIn: 200, trafficOut: 200, curConns: 2, clientCount: 2, proxyOnline: 2, proxyTotal: 2 }),
      // Old sample outside 6h window but inside 24h/168h window
      insertSample({ nodeId: 'n-srv-2', ts: iso(-10 * HOUR), rateIn: 999, rateOut: 999, trafficIn: 999, trafficOut: 999, curConns: 99 }),
      // frpc samples (ignored when frps samples exist in window, used in fallback scenario if inserted there)
      insertSample({ nodeId: 'n-cli-1', ts: minAgo(4), rateIn: 555, rateOut: 666, trafficIn: 555, trafficOut: 666, curConns: 55, proxyOnline: 55, proxyTotal: 66 }),
      insertSample({ nodeId: 'n-cli-2', ts: minAgo(15), rateIn: 333, rateOut: 444, trafficIn: 333, trafficOut: 444, curConns: 33 }),
    ],
    queries: [
      { label: 'hours_1', query: '1' },
      { label: 'hours_6', query: '6' },
      { label: 'hours_24', query: '24' },
      { label: 'hours_0_5', query: '0.5' },
      { label: 'hours_12_5', query: '12.5' },
      { label: 'hours_neg', query: '-5' },
      { label: 'hours_999', query: '999' },
      { label: 'no_query', query: null },
    ],
  },
  {
    name: 'metrics_fallback_and_frpc_only',
    sql: [
      DEFAULT_CLUSTER_SQL,
      insertCluster({ id: 'c-f', name: '纯客户端分组', createdAt: '2026-12-20T05:00:00.000Z' }),
      insertNode({ id: 'f-cli-1', clusterId: 'c-f', kind: 'frpc', name: 'only-frpc-1', endpoint: 'http://10.20.0.1:7400', createdAt: '2026-12-20T10:00:00.000Z' }),
      insertNode({ id: 'f-cli-2', clusterId: 'c-f', kind: 'frpc', name: 'only-frpc-2', endpoint: 'http://10.20.0.2:7400', createdAt: '2026-12-20T10:01:00.000Z' }),
      insertNode({ id: 'f-cli-3', clusterId: 'default-pool', kind: 'frpc', name: 'only-frpc-3', endpoint: 'http://10.20.0.3:7400', createdAt: '2026-12-20T10:02:00.000Z' }),
      insertState({ nodeId: 'f-cli-1', status: 'online', version: '0.62.0', summary: { curConns: 9, proxyOnline: 5, proxyTotal: 8, rateIn: 12.5, rateOut: 30.5 }, proxies: [{ type: 'http' }, { type: 'udp' }] }),
      insertState({ nodeId: 'f-cli-2', status: 'offline', version: '0.62.0', summary: { curConns: 0, proxyOnline: 0, proxyTotal: 8 }, proxies: [{ type: 'tcp' }] }),
      // f-cli-3 has no node_states row -> status unknown -> onlineClients excludes it
      insertSample({ nodeId: 'f-cli-1', ts: minAgo(3), rateIn: 10, rateOut: 20, trafficIn: 100, trafficOut: 200, curConns: 1, proxyOnline: 2, proxyTotal: 3 }),
      insertSample({ nodeId: 'f-cli-2', ts: minAgo(3, 10_000), rateIn: 30, rateOut: 40, trafficIn: 300, trafficOut: 400, curConns: 3, proxyOnline: 4, proxyTotal: 5 }),
      insertSample({ nodeId: 'f-cli-3', ts: minAgo(70), rateIn: 70, rateOut: 80, trafficIn: 700, trafficOut: 800, curConns: 7 }),
    ],
    queries: [
      { label: 'hours_1', query: '1' },
      { label: 'hours_24', query: '24' },
    ],
  },
  {
    name: 'frps_without_recent_samples_triggers_fallback',
    sql: [
      DEFAULT_CLUSTER_SQL,
      insertNode({ id: 'fb-srv-1', clusterId: 'default-pool', kind: 'frps', name: 'fb-srv-1', endpoint: 'http://10.30.0.1:7500', createdAt: '2026-12-20T10:00:00.000Z' }),
      insertNode({ id: 'fb-cli-1', clusterId: 'default-pool', kind: 'frpc', name: 'fb-cli-1', endpoint: 'http://10.30.0.2:7400', createdAt: '2026-12-20T10:01:00.000Z' }),
      insertState({ nodeId: 'fb-srv-1', status: 'online', version: '0.62.0', summary: { rateIn: 1, rateOut: 2, proxyOnline: 1, proxyTotal: 2, clientCount: 3, onlineClientCount: 2, curConns: 4 } }),
      insertState({ nodeId: 'fb-cli-1', status: 'online', version: '0.61.0', summary: { rateIn: 5, rateOut: 6, proxyOnline: 2, proxyTotal: 4 } }),
      // frps sample only far in past (> 1h); frpc sample inside 1h -> sampleKind='frps' finds none within 1h -> fallback picks frpc sample!
      insertSample({ nodeId: 'fb-srv-1', ts: minAgo(180), rateIn: 111, rateOut: 222, trafficIn: 111, trafficOut: 222, curConns: 11 }),
      insertSample({ nodeId: 'fb-cli-1', ts: minAgo(10), rateIn: 55.5, rateOut: 66.5, trafficIn: 55, trafficOut: 66, curConns: 5, proxyOnline: 1, proxyTotal: 2 }),
    ],
    queries: [
      { label: 'hours_1', query: '1' },
      { label: 'hours_6', query: '6' },
    ],
  },
];

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'frp-overview-golden-'));
  const handle: AppHandle = createApp({
    dbPath: path.join(tmp, 'ov.db'),
    dataDir: tmp,
    seedDemo: false,
    startMonitor: false,
    adminPassword: 'GoldenPass123!',
  });

  const server = handle.app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}/api/v1`;

  try {
    const loginRes = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'GoldenPass123!' }),
    });
    if (loginRes.status !== 200) {
      throw new Error(`login failed: ${loginRes.status} ${await loginRes.text()}`);
    }
    const setCookie = loginRes.headers.get('set-cookie') || '';
    const m = setCookie.match(/frp_session=[^;]+/);
    if (!m) throw new Error('no session cookie');
    const cookie = m[0];

    const realDateNow = Date.now.bind(Date);
    Date.now = () => FIXED_NOW;

    for (const sc of scenarios) {
      handle.db.exec(`
        DELETE FROM metric_samples;
        DELETE FROM alerts;
        DELETE FROM batch_job_items;
        DELETE FROM batch_jobs;
        DELETE FROM config_backups;
        DELETE FROM node_states;
        DELETE FROM nodes;
        DELETE FROM clusters;
        DELETE FROM settings;
      `);
      for (const stmt of sc.sql) {
        handle.db.exec(stmt);
      }
      const expected: Record<string, unknown> = {};
      for (const q of sc.queries) {
        const url = q.query === null ? `${base}/overview` : `${base}/overview?hours=${encodeURIComponent(q.query)}`;
        const r = await fetch(url, { headers: { Cookie: cookie } });
        if (r.status !== 200) {
          throw new Error(`overview failed (${sc.name}/${q.label}): ${r.status} ${await r.text()}`);
        }
        const body = (await r.json()) as Record<string, unknown>;
        delete body.generatedAt;
        expected[q.label] = body;
      }
      sc.expected = expected;
    }

    Date.now = realDateNow;

    const out = {
      fixedNow: FIXED_NOW,
      scenarios: scenarios.map((s) => ({ name: s.name, sql: s.sql, queries: s.queries, expected: s.expected })),
    };
    const dest = path.resolve('crates/frp-core/tests/fixtures/overview_golden.json');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, `${JSON.stringify(out, null, 2)}\n`, 'utf8');
    console.log(`Wrote golden overview fixtures to ${dest} (${scenarios.length} scenarios, ${scenarios.reduce((n, s) => n + s.queries.length, 0)} cases)`);
  } finally {
    try {
      (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => server.close(() => resolve())).catch(() => {});
    await handle.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
