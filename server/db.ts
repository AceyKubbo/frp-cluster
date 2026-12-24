import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_CLUSTER_ID,
  DEFAULT_CLUSTER_NAME,
} from '../shared/types.js';
import type {
  AlertDto,
  AuditLogDto,
  BatchJobDto,
  BatchJobItemDto,
  BatchJobStatus,
  BatchItemStatus,
  BatchOptions,
  BatchAction,
  ClusterDto,
  ClientInfoDto,
  ConfigBackupDto,
  NodeCapabilities,
  NodeDto,
  NodeKind,
  NodeStatus,
  NodeSummary,
  ProxyDto,
  Role,
  SettingsDto,
  UserDto,
  VisitorDto,
} from '../shared/types.js';
import { decryptSecret, getDbSecurityContext } from './security.js';
import { loadConfig } from './config.js';

export interface NodeConnInput {
  id: string;
  kind: NodeKind;
  name?: string;
  endpoint: string;
  username?: string;
  password?: string;
  tlsSkipVerify?: boolean;
  timeoutMs?: number;
  isDemo?: boolean;
  clientId?: string;
  serverAddr?: string;
  serverPort?: number | null;
  sshEnabled?: boolean;
  sshHost?: string;
  sshPort?: number;
  sshUser?: string;
  sshPassword?: string;
  sshPrivateKey?: string;
  sshAuthType?: 'password' | 'key';
  configPath?: string;
  serviceName?: string;
  useSudo?: boolean;
}

export function sqlValue(v: unknown): null | number | bigint | string | Uint8Array {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'string') return v;
  if (v instanceof Uint8Array) return v;
  return JSON.stringify(v);
}

export function runSql(db: DatabaseSync, sql: string, ...params: unknown[]) {
  return (db.prepare(sql).run as (...args: any[]) => any)(...params.map(sqlValue));
}

export function getSql<T = any>(db: DatabaseSync, sql: string, ...params: unknown[]): T | undefined {
  return (db.prepare(sql).get as (...args: any[]) => any)(...params.map(sqlValue)) as T | undefined;
}

export function allSql<T = any>(db: DatabaseSync, sql: string, ...params: unknown[]): T[] {
  return (db.prepare(sql).all as (...args: any[]) => any)(...params.map(sqlValue)) as T[];
}

export function jsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    const v = JSON.parse(raw);
    return (v === null || v === undefined ? fallback : v) as T;
  } catch {
    return fallback;
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function uuid(): string {
  return crypto.randomUUID();
}

export function openDatabase(dbPath?: string, dataDir?: string): DatabaseSync {
  const resolved =
    dbPath ||
    process.env.DB_PATH ||
    path.join(path.resolve(dataDir || process.env.DATA_DIR || './data'), 'frpmesh.db');
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const db = new DatabaseSync(resolved);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  initSchema(db);
  return db;
}

export function initSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_login_at TEXT
    );

    CREATE TABLE IF NOT EXISTS clusters (
      id TEXT PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      code TEXT DEFAULT '',
      environment TEXT DEFAULT 'production',
      region TEXT DEFAULT '',
      description TEXT DEFAULT '',
      color TEXT DEFAULT '#35d6c1',
      tags_json TEXT DEFAULT '[]',
      is_demo INTEGER DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS nodes (
      id TEXT PRIMARY KEY,
      cluster_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      username TEXT DEFAULT '',
      password_enc TEXT DEFAULT '',
      tls_skip_verify INTEGER DEFAULT 0,
      timeout_ms INTEGER DEFAULT 6000,
      server_addr TEXT DEFAULT '',
      server_port INTEGER,
      client_id TEXT DEFAULT '',
      upstream_node_id TEXT,
      tags_json TEXT DEFAULT '[]',
      is_demo INTEGER DEFAULT 0,
      ssh_enabled INTEGER DEFAULT 0,
      ssh_host TEXT DEFAULT '',
      ssh_port INTEGER DEFAULT 22,
      ssh_user TEXT DEFAULT '',
      ssh_auth_type TEXT DEFAULT 'password',
      ssh_password_enc TEXT DEFAULT '',
      ssh_key_enc TEXT DEFAULT '',
      config_path TEXT DEFAULT '',
      service_name TEXT DEFAULT '',
      use_sudo INTEGER DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(endpoint, kind),
      FOREIGN KEY(cluster_id) REFERENCES clusters(id)
    );

    CREATE TABLE IF NOT EXISTS node_states (
      node_id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'unknown',
      latency_ms INTEGER,
      version TEXT DEFAULT '',
      last_seen_at TEXT,
      checked_at TEXT,
      error TEXT DEFAULT '',
      capabilities_json TEXT DEFAULT '{}',
      summary_json TEXT DEFAULT '{}',
      server_info_json TEXT,
      proxies_json TEXT DEFAULT '[]',
      visitors_json TEXT DEFAULT '[]',
      clients_json TEXT DEFAULT '[]',
      store_proxies_json TEXT DEFAULT '[]',
      FOREIGN KEY(node_id) REFERENCES nodes(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS metric_samples (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id TEXT NOT NULL,
      ts TEXT NOT NULL,
      traffic_in INTEGER DEFAULT 0,
      traffic_out INTEGER DEFAULT 0,
      rate_in REAL DEFAULT 0,
      rate_out REAL DEFAULT 0,
      cur_conns INTEGER DEFAULT 0,
      client_count INTEGER DEFAULT 0,
      proxy_online INTEGER DEFAULT 0,
      proxy_total INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_metric_samples_node_ts ON metric_samples(node_id, ts);
    CREATE INDEX IF NOT EXISTS idx_metric_samples_ts ON metric_samples(ts);

    CREATE TABLE IF NOT EXISTS batch_jobs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      action TEXT NOT NULL,
      status TEXT NOT NULL,
      target_ids_json TEXT NOT NULL DEFAULT '[]',
      params_json TEXT NOT NULL DEFAULT '{}',
      options_json TEXT NOT NULL DEFAULT '{}',
      total INTEGER DEFAULT 0,
      completed INTEGER DEFAULT 0,
      succeeded INTEGER DEFAULT 0,
      failed INTEGER DEFAULT 0,
      skipped INTEGER DEFAULT 0,
      running INTEGER DEFAULT 0,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      parent_job_id TEXT
    );

    CREATE TABLE IF NOT EXISTS batch_job_items (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      node_name TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      attempt INTEGER DEFAULT 1,
      duration_ms INTEGER,
      message TEXT DEFAULT '',
      output TEXT DEFAULT '',
      resolved_params_json TEXT DEFAULT '{}',
      backup_id TEXT,
      started_at TEXT,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_batch_items_job ON batch_job_items(job_id);

    CREATE TABLE IF NOT EXISTS config_backups (
      id TEXT PRIMARY KEY,
      node_id TEXT NOT NULL,
      node_name TEXT NOT NULL,
      content TEXT NOT NULL,
      note TEXT DEFAULT '',
      size INTEGER DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_config_backups_node ON config_backups(node_id);

    CREATE TABLE IF NOT EXISTS alerts (
      id TEXT PRIMARY KEY,
      node_id TEXT,
      node_name TEXT,
      dedupe_key TEXT,
      severity TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      resolved_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_alerts_dedupe ON alerts(dedupe_key);

    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      username TEXT NOT NULL,
      action TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT,
      target_name TEXT,
      status TEXT NOT NULL,
      detail TEXT DEFAULT '',
      ip TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    );
  `);

  // 轻量列迁移：兼容已存在的旧库
  const cols = db.prepare('PRAGMA table_info(node_states)').all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'visitors_json')) {
    db.exec("ALTER TABLE node_states ADD COLUMN visitors_json TEXT DEFAULT '[]'");
  }

  // 确保内置「默认资源池」存在（未分组节点统一归入此处）
  ensureDefaultCluster(db);
}

export function isDefaultClusterRow(row: { id: string; name?: string | null }): boolean {
  return row.id === DEFAULT_CLUSTER_ID || row.name === DEFAULT_CLUSTER_NAME;
}

export function ensureDefaultCluster(db: DatabaseSync): string {
  const existing = getSql<{ id: string }>(
    db,
    `SELECT id FROM clusters WHERE id = ? OR name = ?
     ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END LIMIT 1`,
    DEFAULT_CLUSTER_ID,
    DEFAULT_CLUSTER_NAME,
    DEFAULT_CLUSTER_ID,
  );
  if (existing) return existing.id;

  runSql(
    db,
    `INSERT OR IGNORE INTO clusters (id, name, code, environment, region, description, color, tags_json, is_demo, created_at)
     VALUES (?, ?, '', '', '', ?, '#35d6c1', '[]', 0, ?)`,
    DEFAULT_CLUSTER_ID,
    DEFAULT_CLUSTER_NAME,
    '未指定分组的节点统一归入默认资源池',
    nowIso(),
  );
  const row = getSql<{ id: string }>(
    db,
    `SELECT id FROM clusters WHERE id = ? OR name = ?
     ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END LIMIT 1`,
    DEFAULT_CLUSTER_ID,
    DEFAULT_CLUSTER_NAME,
    DEFAULT_CLUSTER_ID,
  );
  return row ? row.id : DEFAULT_CLUSTER_ID;
}

export function defaultCapabilities(kind: NodeKind, sshEnabled = false): NodeCapabilities {
  return {
    api: false,
    store: false,
    storeVisitor: false,
    ssh: sshEnabled,
    configRead: kind === 'frpc' || sshEnabled,
    configWrite: kind === 'frpc' || sshEnabled,
    restart: sshEnabled,
    clearOffline: kind === 'frps',
  };
}

export function defaultSummary(): NodeSummary {
  return {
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
  };
}

const NODE_JOIN_SELECT = `
  SELECT n.*, c.name AS cluster_name, c.color AS cluster_color,
    s.status AS st_status, s.latency_ms AS st_latency_ms, s.version AS st_version,
    s.last_seen_at AS st_last_seen_at, s.checked_at AS st_checked_at, s.error AS st_error,
    s.capabilities_json AS st_capabilities_json, s.summary_json AS st_summary_json,
    s.server_info_json AS st_server_info_json, s.proxies_json AS st_proxies_json,
    s.clients_json AS st_clients_json, s.store_proxies_json AS st_store_proxies_json
  FROM nodes n
  LEFT JOIN clusters c ON c.id = n.cluster_id
  LEFT JOIN node_states s ON s.node_id = n.id
`;

export function rowToNodeDto(row: any): NodeDto {
  const sshEnabled = Boolean(row.ssh_enabled);
  const capsRaw = jsonParse<Partial<NodeCapabilities>>(row.st_capabilities_json, {});
  const capabilities: NodeCapabilities = {
    ...defaultCapabilities(row.kind, sshEnabled),
    ...capsRaw,
    ssh: sshEnabled || Boolean(capsRaw.ssh),
  };
  const summary: NodeSummary = {
    ...defaultSummary(),
    ...jsonParse<Partial<NodeSummary>>(row.st_summary_json, {}),
  };
  return {
    id: row.id,
    clusterId: row.cluster_id,
    clusterName: row.cluster_name || '',
    clusterColor: row.cluster_color || undefined,
    kind: row.kind,
    name: row.name,
    endpoint: row.endpoint,
    username: row.username || '',
    hasPassword: Boolean(row.password_enc),
    tlsSkipVerify: Boolean(row.tls_skip_verify),
    timeoutMs: row.timeout_ms ?? 6000,
    serverAddr: row.server_addr || '',
    serverPort: row.server_port === null || row.server_port === undefined ? null : Number(row.server_port),
    clientId: row.client_id || '',
    upstreamNodeId: row.upstream_node_id || null,
    tags: jsonParse<string[]>(row.tags_json, []),
    isDemo: Boolean(row.is_demo),
    sshEnabled,
    sshHost: row.ssh_host || '',
    sshPort: row.ssh_port ?? 22,
    sshUser: row.ssh_user || '',
    sshAuthType: row.ssh_auth_type === 'key' ? 'key' : 'password',
    hasSshSecret: Boolean(row.ssh_password_enc || row.ssh_key_enc),
    configPath: row.config_path || '',
    serviceName: row.service_name || '',
    useSudo: Boolean(row.use_sudo),
    status: (row.st_status as NodeStatus) || 'unknown',
    latencyMs: row.st_latency_ms === null || row.st_latency_ms === undefined ? null : Number(row.st_latency_ms),
    version: row.st_version || '',
    lastSeenAt: row.st_last_seen_at || null,
    checkedAt: row.st_checked_at || null,
    error: row.st_error || '',
    capabilities,
    summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at || row.created_at,
  };
}

export function getNodeDto(db: DatabaseSync, id: string): NodeDto | null {
  const row = getSql<any>(db, `${NODE_JOIN_SELECT} WHERE n.id = ?`, id);
  return row ? rowToNodeDto(row) : null;
}

export function listNodeDtos(db: DatabaseSync): NodeDto[] {
  return allSql<any>(db, `${NODE_JOIN_SELECT} ORDER BY n.created_at ASC, n.rowid ASC`).map(rowToNodeDto);
}

export function getNodeRaw(db: DatabaseSync, id: string): any | undefined {
  return getSql<any>(db, 'SELECT * FROM nodes WHERE id = ?', id);
}

export function getNodeStateRow(db: DatabaseSync, nodeId: string): any | undefined {
  return getSql<any>(db, 'SELECT * FROM node_states WHERE node_id = ?', nodeId);
}

export function rowToConnInput(db: DatabaseSync, row: any): NodeConnInput {
  const ctx = getDbSecurityContext(db);
  const dec = (v: string) => {
    if (!v) return '';
    try {
      return decryptSecret(v, ctx);
    } catch {
      return '';
    }
  };
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    endpoint: row.endpoint,
    username: row.username || '',
    password: dec(row.password_enc),
    tlsSkipVerify: Boolean(row.tls_skip_verify),
    timeoutMs: row.timeout_ms || 6000,
    isDemo: Boolean(row.is_demo) || String(row.endpoint).startsWith('demo://'),
    clientId: row.client_id || '',
    serverAddr: row.server_addr || '',
    serverPort: row.server_port ?? null,
    sshEnabled: Boolean(row.ssh_enabled),
    sshHost: row.ssh_host || '',
    sshPort: row.ssh_port || 22,
    sshUser: row.ssh_user || '',
    sshPassword: dec(row.ssh_password_enc),
    sshPrivateKey: dec(row.ssh_key_enc),
    sshAuthType: row.ssh_auth_type === 'key' ? 'key' : 'password',
    configPath: row.config_path || '',
    serviceName: row.service_name || '',
    useSudo: Boolean(row.use_sudo),
  };
}

export interface NodeStateWrite {
  status: NodeStatus;
  latencyMs?: number | null;
  version?: string;
  lastSeenAt?: string | null;
  checkedAt?: string | null;
  error?: string;
  capabilities?: Partial<NodeCapabilities>;
  summary?: Partial<NodeSummary>;
  serverInfo?: Record<string, unknown> | null;
  proxies?: ProxyDto[];
  visitors?: VisitorDto[];
  clients?: ClientInfoDto[];
  storeProxies?: Record<string, unknown>[];
}

export function upsertNodeState(db: DatabaseSync, nodeId: string, patch: NodeStateWrite): void {
  const prev = getNodeStateRow(db, nodeId) || {};
  const prevCaps = jsonParse<Partial<NodeCapabilities>>(prev.capabilities_json, {});
  const prevSummary = jsonParse<Partial<NodeSummary>>(prev.summary_json, {});
  const caps: NodeCapabilities = {
    api: false,
    store: false,
    ssh: false,
    configRead: false,
    configWrite: false,
    restart: false,
    clearOffline: false,
    ...prevCaps,
    ...(patch.capabilities || {}),
  };
  const summary: NodeSummary = { ...defaultSummary(), ...prevSummary, ...(patch.summary || {}) };
  runSql(
    db,
    `INSERT OR REPLACE INTO node_states (
      node_id, status, latency_ms, version, last_seen_at, checked_at, error,
      capabilities_json, summary_json, server_info_json, proxies_json, clients_json, store_proxies_json, visitors_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    nodeId,
    patch.status,
    patch.latencyMs === undefined ? prev.latency_ms ?? null : patch.latencyMs,
    patch.version === undefined ? prev.version || '' : patch.version,
    patch.lastSeenAt === undefined ? prev.last_seen_at ?? null : patch.lastSeenAt,
    patch.checkedAt === undefined ? prev.checked_at ?? null : patch.checkedAt,
    patch.error === undefined ? prev.error || '' : patch.error,
    JSON.stringify(caps),
    JSON.stringify(summary),
    patch.serverInfo === undefined
      ? prev.server_info_json ?? null
      : patch.serverInfo === null
        ? null
        : JSON.stringify(patch.serverInfo),
    patch.proxies === undefined ? prev.proxies_json || '[]' : JSON.stringify(patch.proxies),
    patch.clients === undefined ? prev.clients_json || '[]' : JSON.stringify(patch.clients),
    patch.storeProxies === undefined
      ? prev.store_proxies_json || '[]'
      : JSON.stringify(patch.storeProxies),
    patch.visitors === undefined
      ? prev.visitors_json || '[]'
      : JSON.stringify(patch.visitors),
  );
}

export function insertMetricSample(
  db: DatabaseSync,
  m: {
    nodeId: string;
    ts: string;
    trafficIn?: number;
    trafficOut?: number;
    rateIn?: number;
    rateOut?: number;
    curConns?: number;
    clientCount?: number;
    proxyOnline?: number;
    proxyTotal?: number;
  },
): void {
  runSql(
    db,
    `INSERT INTO metric_samples (
      node_id, ts, traffic_in, traffic_out, rate_in, rate_out, cur_conns, client_count, proxy_online, proxy_total
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    m.nodeId,
    m.ts,
    Math.round(m.trafficIn || 0),
    Math.round(m.trafficOut || 0),
    Number(m.rateIn || 0),
    Number(m.rateOut || 0),
    Math.round(m.curConns || 0),
    Math.round(m.clientCount || 0),
    Math.round(m.proxyOnline || 0),
    Math.round(m.proxyTotal || 0),
  );
}

export function getSetting<T>(db: DatabaseSync, key: string, fallback: T): T {
  const row = getSql<any>(db, 'SELECT value_json FROM settings WHERE key = ?', key);
  if (!row) return fallback;
  return jsonParse<T>(row.value_json, fallback);
}

export function setSetting(db: DatabaseSync, key: string, value: unknown): void {
  runSql(
    db,
    'INSERT OR REPLACE INTO settings (key, value_json) VALUES (?, ?)',
    key,
    JSON.stringify(value ?? null),
  );
}

export function getSettings(db: DatabaseSync): SettingsDto {
  const cfg = loadConfig();
  const def: SettingsDto = {
    pollIntervalSec: cfg.pollIntervalSec,
    metricsRetentionHours: cfg.metricsRetentionHours,
    allowSelfSigned: cfg.allowSelfSigned,
    demoEnabled: true,
  };
  const saved = getSetting<Partial<SettingsDto>>(db, 'panel_settings', {});
  return { ...def, ...saved };
}

export function saveSettings(db: DatabaseSync, partial: Partial<SettingsDto>): SettingsDto {
  const next = { ...getSettings(db), ...partial };
  setSetting(db, 'panel_settings', next);
  return next;
}

export function rowToUserDto(row: any): UserDto {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role as Role,
    createdAt: row.created_at || undefined,
    lastLoginAt: row.last_login_at || undefined,
  };
}

export function listClustersDto(db: DatabaseSync): ClusterDto[] {
  ensureDefaultCluster(db);
  return allSql<any>(
    db,
    `SELECT c.*,
      (SELECT COUNT(*) FROM nodes n WHERE n.cluster_id = c.id) AS node_count,
      (SELECT COUNT(*) FROM nodes n JOIN node_states s ON s.node_id = n.id WHERE n.cluster_id = c.id AND s.status = 'online') AS online_count,
      (SELECT COUNT(*) FROM nodes n WHERE n.cluster_id = c.id AND n.kind = 'frps') AS frps_count,
      (SELECT COUNT(*) FROM nodes n WHERE n.cluster_id = c.id AND n.kind = 'frpc') AS frpc_count
    FROM clusters c
    ORDER BY CASE WHEN c.id = '${DEFAULT_CLUSTER_ID}' OR c.name = '${DEFAULT_CLUSTER_NAME}' THEN 0 ELSE 1 END, c.created_at ASC, c.rowid ASC`,
  ).map(rowToClusterDto);
}

export function getClusterDto(db: DatabaseSync, id: string): ClusterDto | null {
  const row = getSql<any>(
    db,
    `SELECT c.*,
      (SELECT COUNT(*) FROM nodes n WHERE n.cluster_id = c.id) AS node_count,
      (SELECT COUNT(*) FROM nodes n JOIN node_states s ON s.node_id = n.id WHERE n.cluster_id = c.id AND s.status = 'online') AS online_count,
      (SELECT COUNT(*) FROM nodes n WHERE n.cluster_id = c.id AND n.kind = 'frps') AS frps_count,
      (SELECT COUNT(*) FROM nodes n WHERE n.cluster_id = c.id AND n.kind = 'frpc') AS frpc_count
    FROM clusters c WHERE c.id = ?`,
    id,
  );
  return row ? rowToClusterDto(row) : null;
}

export function rowToClusterDto(row: any): ClusterDto {
  const isDefault = isDefaultClusterRow(row);
  return {
    id: row.id,
    name: isDefault ? DEFAULT_CLUSTER_NAME : row.name,
    code: row.code || '',
    environment: isDefault ? '' : (row.environment || ''),
    region: isDefault ? '' : (row.region || ''),
    description: row.description || (isDefault ? '未指定分组的节点统一归入默认资源池' : ''),
    color: row.color || '#35d6c1',
    tags: jsonParse<string[]>(row.tags_json, []),
    isDemo: Boolean(row.is_demo),
    isDefault,
    nodeCount: Number(row.node_count || 0),
    onlineCount: Number(row.online_count || 0),
    frpsCount: Number(row.frps_count || 0),
    frpcCount: Number(row.frpc_count || 0),
    createdAt: row.created_at,
  };
}

export function rowToJobDto(row: any): BatchJobDto {
  const total = Number(row.total || 0);
  const completed = Number(row.completed || 0);
  return {
    id: row.id,
    name: row.name,
    action: row.action as BatchAction,
    status: row.status as BatchJobStatus,
    total,
    completed,
    succeeded: Number(row.succeeded || 0),
    failed: Number(row.failed || 0),
    skipped: Number(row.skipped || 0),
    running: Number(row.running || 0),
    progress: total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 100,
    options: jsonParse<BatchOptions>(row.options_json, {
      concurrency: 5,
      stopOnError: false,
      timeoutMs: 15000,
      dryRun: false,
      retryCount: 0,
    }),
    params: jsonParse<Record<string, unknown>>(row.params_json, {}),
    createdBy: row.created_by,
    createdAt: row.created_at,
    startedAt: row.started_at || null,
    finishedAt: row.finished_at || null,
    parentJobId: row.parent_job_id || null,
  };
}

export function getJobDto(db: DatabaseSync, id: string): BatchJobDto | null {
  const row = getSql<any>(db, 'SELECT * FROM batch_jobs WHERE id = ?', id);
  return row ? rowToJobDto(row) : null;
}

export function rowToJobItemDto(row: any): BatchJobItemDto {
  return {
    id: row.id,
    jobId: row.job_id,
    nodeId: row.node_id,
    nodeName: row.node_name,
    kind: row.kind as NodeKind,
    status: row.status as BatchItemStatus,
    attempt: Number(row.attempt || 1),
    durationMs: row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms),
    message: row.message || '',
    output: row.output || '',
    startedAt: row.started_at || null,
    finishedAt: row.finished_at || null,
    backupId: row.backup_id || null,
  };
}

export function rowToAlertDto(row: any): AlertDto {
  return {
    id: row.id,
    nodeId: row.node_id || null,
    nodeName: row.node_name || undefined,
    severity: row.severity || 'info',
    title: row.title,
    message: row.message || '',
    status: row.status || 'active',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at || null,
  };
}

export function rowToAuditDto(row: any): AuditLogDto {
  return {
    id: row.id,
    userId: row.user_id || null,
    username: row.username,
    action: row.action,
    resourceType: row.resource_type,
    resourceId: row.resource_id || null,
    targetName: row.target_name || undefined,
    status: row.status || 'info',
    detail: row.detail || '',
    ip: row.ip || '',
    createdAt: row.created_at,
  };
}

export function rowToBackupDto(row: any): ConfigBackupDto {
  return {
    id: row.id,
    nodeId: row.node_id,
    nodeName: row.node_name,
    note: row.note || '',
    size: Number(row.size || 0),
    createdAt: row.created_at,
  };
}

export interface AuditEntry {
  userId?: string | null;
  username: string;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  targetName?: string;
  status?: 'success' | 'failed' | 'info';
  detail?: string;
  ip?: string;
}

export function writeAudit(db: DatabaseSync, entry: AuditEntry): void {
  const cleanDetail = String(entry.detail || '').slice(0, 1000);
  runSql(
    db,
    `INSERT INTO audit_logs (
      id, user_id, username, action, resource_type, resource_id, target_name, status, detail, ip, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    uuid(),
    entry.userId || null,
    entry.username || 'system',
    entry.action,
    entry.resourceType,
    entry.resourceId || null,
    entry.targetName || null,
    entry.status || 'success',
    cleanDetail,
    entry.ip || '',
    nowIso(),
  );
}
