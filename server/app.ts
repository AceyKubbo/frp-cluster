import express, { type Express, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import cors from 'cors';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_CLUSTER_NAME } from '../shared/types.js';
import type {
  BatchCreateInput,
  ClientInfoDto,
  DiscoveredClient,
  ImportResult,
  ImportResultItem,
  MetricPoint,
  NodeKind,
  NodeUpsertInput,
  OverviewDto,
  PanelConfigFormat,
  PanelConfigImportItem,
  PanelConfigImportResult,
  ProxyDto,
  VisitorDto,
  Role,
  SshDeployResult,
  SshDeployStepResult,
} from '../shared/types.js';
import { loadConfig, type AppConfig } from './config.js';
import {
  allSql,
  defaultCapabilities,
  ensureDefaultCluster,
  getClusterDto,
  getJobDto,
  getNodeDto,
  getNodeRaw,
  getNodeStateRow,
  getSettings,
  getSql,
  isDefaultClusterRow,
  jsonParse,
  listClustersDto,
  listNodeDtos,
  nowIso,
  openDatabase as openDb,
  rowToAlertDto,
  rowToAuditDto,
  rowToBackupDto,
  rowToConnInput,
  rowToJobDto,
  rowToJobItemDto,
  rowToUserDto,
  runSql,
  saveSettings,
  setSetting,
  upsertNodeState,
  uuid,
  writeAudit,
  type NodeConnInput,
} from './db.js';
import {
  clearInitialAdminCredential,
  configureSecurity,
  decryptSecret,
  encryptSecret,
  getDbSecurityContext,
  hashPassword,
  setDbSecurityContext,
  signToken,
  verifyPassword,
} from './security.js';
import {
  clearSessionCookie,
  createAuthMiddleware,
  createRbacMiddleware,
  loginRateLimiter,
  setSessionCookie,
} from './auth.js';
import { HttpError, asyncHandler, errorMessage } from './errors.js';
import { extractFrpcTopologyFromConfig } from './toml.js';
import { SseHub } from './events.js';
import { MonitorService } from './monitor.js';
import { BatchRunner, BATCH_ACTIONS, preflightBatch } from './batch.js';
import { buildTopologyGraph } from './topology.js';
import {
  matchClientProxies,
  resolveExclusiveCrossMatches,
  resolveFrpcAdminEndpoint,
  resolveFrpsDialHost,
} from '../shared/frpcAdmin.js';
import { ensureAdminUser, reconcileInitialAdminCredential, resetDemoData, seedDemoData, seedDemoIfNeeded, clearDemoData } from './seed.js';
import {
  formatPanelConfig,
  normalizePanelConfigEnvelope,
  normalizePanelConfigSettings,
  panelConfigFilename,
  parsePanelConfigText,
  serializePanelConfig,
  type PanelConfigEnvelope,
} from './panelConfig.js';
import { assertSafeConfigPath, assertSafeServiceName, type SshConnectOptions } from './ssh.js';
import {
  assertSafeEndpoint,
  closeHttpAgents,
  normalizeBaseUrl,
  pick,
  toNumber,
} from './frp/httpClient.js';
import {
  buildDeployPlan,
  executeSshDeploy,
  resolveSshDeployParams,
  type ResolvedSshDeployParams,
} from './frp/deploy.js';
import {
  collectNodeRuntime,
  createStoreProxyService,
  createStoreVisitorService,
  deleteStoreProxyService,
  deleteStoreVisitorService,
  getStoreProxiesService,
  getStoreVisitorsService,
  mutateConfigListService,
  readNodeConfigService,
  runNodeActionService,
  testConnectionForNode,
  updateStoreProxyService,
  updateStoreVisitorService,
  writeNodeConfigService,
} from './frp/service.js';

void decryptSecret;

export interface CreateAppOptions {
  dbPath?: string;
  dataDir?: string;
  seedDemo?: boolean;
  startMonitor?: boolean;
  adminUser?: string;
  adminPassword?: string;
}

export interface AppHandle {
  app: Express;
  db: DatabaseSync;
  close: () => Promise<void>;
  monitor: MonitorService;
  batchRunner: BatchRunner;
}

const PALETTE = ['#35d6c1', '#62a8ff', '#ffb454', '#9d8cff', '#4ade80', '#f472b6'];
const VALID_ROLES: Role[] = ['admin', 'operator', 'viewer'];

function qstr(v: unknown): string {
  if (Array.isArray(v)) return String(v[0] ?? '').trim();
  return String(v ?? '').trim();
}

function bodyObj(req: Request): Record<string, any> {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, any>) : {};
}

function parseTags(v: unknown): string[] {
  const arr = Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(',') : [];
  return Array.from(new Set(arr.map((s) => s.trim()).filter(Boolean))).slice(0, 30);
}

function clientIp(req: Request): string {
  return String(req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
}

function safeEndpointOr400(endpoint: string): string {
  try {
    return normalizeBaseUrl(endpoint);
  } catch (err) {
    throw new HttpError(400, errorMessage(err));
  }
}

function validateSshConfigPath(cp: string, kind: NodeKind): string {
  const target = cp.trim() || `/etc/frp/${kind}.toml`;
  try {
    return assertSafeConfigPath(target);
  } catch (err) {
    throw new HttpError(400, errorMessage(err));
  }
}

function validateServiceName(svc: string, kind: NodeKind): string {
  const target = svc.trim() || kind;
  try {
    return assertSafeServiceName(target);
  } catch (err) {
    throw new HttpError(400, errorMessage(err));
  }
}

function hostnameOfEndpoint(endpoint: string): string {
  try {
    return new URL(endpoint).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
}

/** 解析 frpc 的上游 frps 节点，并在未填写 serverAddr / serverPort 时自动补齐 */
function enrichSshDeployBody(db: DatabaseSync, raw: Record<string, any>): Record<string, any> {
  const body: Record<string, any> = { ...raw };
  const kind: NodeKind = raw.kind === 'frpc' ? 'frpc' : raw.kind === 'frps' ? 'frps' : (() => {
    throw new HttpError(400, '节点类型 kind 必须为 frps 或 frpc');
  })();
  body.kind = kind;
  if (kind !== 'frpc') {
    delete body.upstreamNodeId;
    return body;
  }

  let upstreamId = String(raw.upstreamNodeId || '').trim();
  if (upstreamId) {
    const upRaw = getSql<any>(db, "SELECT * FROM nodes WHERE id = ? AND kind = 'frps'", upstreamId);
    if (!upRaw) throw new HttpError(400, '指定的上游 frps 节点（upstreamNodeId）不存在');
    const upDto = getNodeDto(db, upstreamId);
    if (!String(body.serverAddr || '').trim()) {
      const host = String(upDto?.serverAddr || '').trim() || hostnameOfEndpoint(String(upRaw.endpoint || ''));
      if (host) body.serverAddr = host;
    }
    if (body.serverPort === undefined || body.serverPort === null || body.serverPort === '') {
      body.serverPort = upDto?.serverPort ?? 7000;
    }
  } else {
    const serverAddr = String(raw.serverAddr || '').trim().toLowerCase();
    if (serverAddr) {
      const frpsNodes = listNodeDtos(db).filter((n) => n.kind === 'frps');
      const matched = frpsNodes.find((n) => {
        const candidates = [n.serverAddr, hostnameOfEndpoint(n.endpoint), n.sshEnabled ? n.sshHost : '']
          .map((x) => String(x || '').trim().toLowerCase())
          .filter(Boolean);
        return candidates.includes(serverAddr);
      });
      if (matched) upstreamId = matched.id;
    }
  }
  body.upstreamNodeId = upstreamId || null;
  return body;
}

function getNodeOr404(db: DatabaseSync, id: string) {
  const raw = getNodeRaw(db, id);
  if (!raw) throw new HttpError(404, '节点不存在或已被删除');
  return raw;
}

function createGroupByName(db: DatabaseSync, rawName: string): string {
  const name = rawName.trim().slice(0, 80);
  const count = Number(getSql<any>(db, 'SELECT COUNT(*) AS c FROM clusters')?.c || 0);
  const color = PALETTE[count % PALETTE.length];
  const id = uuid();
  try {
    runSql(
      db,
      `INSERT INTO clusters (id, name, code, environment, region, description, color, tags_json, is_demo, created_at)
       VALUES (?, ?, '', '', '', '', ?, '[]', 0, ?)`,
      id,
      name,
      color,
      nowIso(),
    );
    return id;
  } catch (err) {
    if (/UNIQUE/i.test(errorMessage(err))) {
      const existing = getSql<{ id: string }>(db, 'SELECT id FROM clusters WHERE name = ?', name);
      if (existing) return existing.id;
    }
    throw err;
  }
}

function resolveClusterForNode(
  db: DatabaseSync,
  body: Record<string, any>,
  opts: { allowCreateByName?: boolean; fallbackClusterId?: string } = {},
): string {
  const defaultId = ensureDefaultCluster(db);
  const explicitId = String(body.groupId ?? '').trim() || String(body.clusterId || '').trim();
  const groupText = String(
    body.group ?? body.groupName ?? body['分组'] ?? body.cluster ?? body.clusterName ?? body['集群'] ?? '',
  ).trim();

  // 显式分组 ID（也兼容误把分组名放进 clusterId 的调用）
  if (explicitId) {
    const found = getSql<{ id: string }>(db, 'SELECT id FROM clusters WHERE id = ? OR name = ?', explicitId, explicitId);
    if (found) return found.id;
    if (!opts.allowCreateByName) throw new HttpError(400, `所属分组不存在：${explicitId}`);
    return createGroupByName(db, explicitId);
  }

  // 分组名称或兜底分组
  const lookup = groupText || String(opts.fallbackClusterId || '').trim();
  if (!lookup) return defaultId;

  const existing = getSql<{ id: string }>(db, 'SELECT id FROM clusters WHERE id = ? OR name = ?', lookup, lookup);
  if (existing) return existing.id;
  if (!opts.allowCreateByName) {
    // 仅兜底参数缺失时回退默认资源池；用户明确填了不存在的分组名则报错提示
    if (!groupText) return defaultId;
    throw new HttpError(400, `所属分组不存在：${lookup}`);
  }
  return createGroupByName(db, lookup);
}

function buildConnInputForTest(db: DatabaseSync, body: Record<string, any>): NodeConnInput {
  const nodeId = String(body.nodeId || '').trim();
  if (nodeId) {
    const raw = getNodeRaw(db, nodeId);
    if (!raw) throw new HttpError(404, '要测试的节点不存在');
    const base = rowToConnInput(db, raw);
    const kind: NodeKind = body.kind === 'frpc' || body.kind === 'frps' ? body.kind : base.kind;
    const endpointRaw = String(body.endpoint ?? base.endpoint).trim();
    if (!base.isDemo || (endpointRaw && !endpointRaw.startsWith('demo://'))) {
      assertSafeEndpoint(endpointRaw);
    }
    return {
      ...base,
      kind,
      endpoint: endpointRaw,
      username: body.username !== undefined ? String(body.username) : base.username,
      password: body.password ? String(body.password) : base.password,
      tlsSkipVerify: body.tlsSkipVerify !== undefined ? Boolean(body.tlsSkipVerify) : base.tlsSkipVerify,
      timeoutMs: body.timeoutMs !== undefined ? Number(body.timeoutMs) : base.timeoutMs,
      clientId: body.clientId !== undefined ? String(body.clientId) : base.clientId,
      sshEnabled: body.sshEnabled !== undefined ? Boolean(body.sshEnabled) : base.sshEnabled,
      sshHost: body.sshHost !== undefined ? String(body.sshHost) : base.sshHost,
      sshPort: body.sshPort !== undefined ? Number(body.sshPort) : base.sshPort,
      sshUser: body.sshUser !== undefined ? String(body.sshUser) : base.sshUser,
      sshAuthType: body.sshAuthType === 'key' ? 'key' : body.sshAuthType === 'password' ? 'password' : base.sshAuthType,
      sshPassword: body.sshPassword ? String(body.sshPassword) : base.sshPassword,
      sshPrivateKey: body.sshPrivateKey ? String(body.sshPrivateKey) : base.sshPrivateKey,
      configPath: body.configPath !== undefined ? String(body.configPath) : base.configPath,
      serviceName: body.serviceName !== undefined ? String(body.serviceName) : base.serviceName,
      useSudo: body.useSudo !== undefined ? Boolean(body.useSudo) : base.useSudo,
    };
  }

  const kind: NodeKind = body.kind === 'frpc' ? 'frpc' : 'frps';
  const endpoint = String(body.endpoint || '').trim();
  assertSafeEndpoint(endpoint);
  const timeoutMs = body.timeoutMs !== undefined ? Number(body.timeoutMs) : 6000;
  return {
    id: nodeId || 'preview',
    kind,
    name: String(body.name || '待接入节点'),
    endpoint: normalizeBaseUrl(endpoint),
    username: String(body.username || ''),
    password: String(body.password || ''),
    tlsSkipVerify: Boolean(body.tlsSkipVerify),
    timeoutMs: Number.isFinite(timeoutMs) ? Math.min(30000, Math.max(500, timeoutMs)) : 6000,
    clientId: String(body.clientId || ''),
    serverAddr: String(body.serverAddr || ''),
    serverPort: body.serverPort ? Number(body.serverPort) : null,
    sshEnabled: Boolean(body.sshEnabled),
    sshHost: String(body.sshHost || ''),
    sshPort: Number(body.sshPort || 22),
    sshUser: String(body.sshUser || ''),
    sshAuthType: body.sshAuthType === 'key' ? 'key' : 'password',
    sshPassword: String(body.sshPassword || ''),
    sshPrivateKey: String(body.sshPrivateKey || ''),
    configPath: String(body.configPath || ''),
    serviceName: String(body.serviceName || ''),
    useSudo: Boolean(body.useSudo),
  };
}

function insertNodeRecord(
  db: DatabaseSync,
  input: NodeUpsertInput & Record<string, any>,
  opts: { allowAutoCluster?: boolean; fallbackClusterId?: string } = {},
): { id: string; created: boolean } {
  const kind: NodeKind = input.kind === 'frpc' ? 'frpc' : input.kind === 'frps' ? 'frps' : (() => { throw new HttpError(400, '节点类型 kind 必须为 frps 或 frpc'); })();
  const name = String(input.name || '').trim();
  if (!name) throw new HttpError(400, '节点名称 name 不能为空');
  if (name.length > 120) throw new HttpError(400, '节点名称过长（最多 120 字符）');
  const endpoint = safeEndpointOr400(String(input.endpoint || ''));
  const clusterId = resolveClusterForNode(db, input as Record<string, any>, {
    allowCreateByName: Boolean(opts.allowAutoCluster),
    fallbackClusterId: opts.fallbackClusterId,
  });

  const tags = parseTags(input.tags);
  const timeoutMs = Math.min(30000, Math.max(1000, Math.round(Number(input.timeoutMs || 6000) || 6000)));
  const rawServerPort: unknown = input.serverPort;
  const serverPort = rawServerPort === null || rawServerPort === undefined || rawServerPort === ''
    ? null
    : Math.min(65535, Math.max(1, Math.round(Number(input.serverPort) || 7000)));
  const upstreamNodeId = input.upstreamNodeId ? String(input.upstreamNodeId) : null;
  if (upstreamNodeId) {
    const up = getSql<any>(db, "SELECT id FROM nodes WHERE id = ? AND kind = 'frps'", upstreamNodeId);
    if (!up) throw new HttpError(400, '指定的上游 frps 节点（upstreamNodeId）不存在');
  }

  const sshEnabled = Boolean(input.sshEnabled);
  const sshAuthType = input.sshAuthType === 'key' ? 'key' : 'password';
  const configPath = sshEnabled ? validateSshConfigPath(String(input.configPath || ''), kind) : String(input.configPath || '').trim();
  const serviceName = sshEnabled ? validateServiceName(String(input.serviceName || ''), kind) : String(input.serviceName || '').trim();

  const id = uuid();
  const now = nowIso();
  try {
    runSql(
      db,
      `INSERT INTO nodes (
        id, cluster_id, kind, name, endpoint, username, password_enc, tls_skip_verify, timeout_ms,
        server_addr, server_port, client_id, upstream_node_id, tags_json, is_demo,
        ssh_enabled, ssh_host, ssh_port, ssh_user, ssh_auth_type, ssh_password_enc, ssh_key_enc,
        config_path, service_name, use_sudo, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      clusterId,
      kind,
      name,
      endpoint,
      String(input.username || ''),
      input.password ? encryptSecret(String(input.password), getDbSecurityContext(db)) : '',
      input.tlsSkipVerify ? 1 : 0,
      timeoutMs,
      String(input.serverAddr || '').trim(),
      serverPort,
      String(input.clientId || '').trim(),
      upstreamNodeId,
      JSON.stringify(tags),
      sshEnabled ? 1 : 0,
      String(input.sshHost || '').trim(),
      Math.min(65535, Math.max(1, Number(input.sshPort || 22) || 22)),
      String(input.sshUser || '').trim(),
      sshAuthType,
      input.sshPassword ? encryptSecret(String(input.sshPassword), getDbSecurityContext(db)) : '',
      input.sshPrivateKey ? encryptSecret(String(input.sshPrivateKey), getDbSecurityContext(db)) : '',
      configPath,
      serviceName,
      input.useSudo ? 1 : 0,
      now,
      now,
    );
  } catch (err) {
    if (/UNIQUE constraint failed/i.test(errorMessage(err))) {
      throw new HttpError(409, '相同类型的管理端地址（endpoint）已存在，可改用批量导入覆盖更新');
    }
    throw err;
  }

  upsertNodeState(db, id, { status: 'unknown', capabilities: defaultCapabilities(kind, sshEnabled) });
  return { id, created: true };
}

function updateNodeRecord(
  db: DatabaseSync,
  raw: any,
  input: Record<string, any>,
): void {
  const kind: NodeKind = raw.kind === 'frps' ? 'frps' : 'frpc';
  const name = input.name !== undefined ? String(input.name).trim() : String(raw.name);
  if (!name) throw new HttpError(400, '节点名称不能为空');
  const endpoint = input.endpoint !== undefined ? safeEndpointOr400(String(input.endpoint)) : raw.endpoint;
  const hasGroupInput =
    input.clusterId !== undefined || input.groupId !== undefined || input.group !== undefined ||
    input.groupName !== undefined || input.cluster !== undefined || input.clusterName !== undefined ||
    input['分组'] !== undefined || input['集群'] !== undefined;
  const clusterId = hasGroupInput
    ? resolveClusterForNode(db, input)
    : raw.cluster_id;

  let upstreamNodeId: string | null = input.upstreamNodeId !== undefined ? (input.upstreamNodeId ? String(input.upstreamNodeId) : null) : (raw.upstream_node_id || null);
  if (upstreamNodeId) {
    const up = getSql<any>(db, "SELECT id FROM nodes WHERE id = ? AND kind = 'frps'", upstreamNodeId);
    if (!up) throw new HttpError(400, '指定的上游 frps 节点不存在');
  }

  const serverPort = input.serverPort !== undefined
    ? (input.serverPort === null || input.serverPort === '' ? null : Math.min(65535, Math.max(1, Number(input.serverPort) || 7000)))
    : raw.server_port;
  const timeoutMs = input.timeoutMs !== undefined ? Math.min(30000, Math.max(1000, Math.round(Number(input.timeoutMs) || 6000))) : raw.timeout_ms;
  const sshEnabled = input.sshEnabled !== undefined ? Boolean(input.sshEnabled) : Boolean(raw.ssh_enabled);
  const configPath = sshEnabled
    ? validateSshConfigPath(input.configPath !== undefined ? String(input.configPath) : String(raw.config_path || ''), kind)
    : (input.configPath !== undefined ? String(input.configPath) : raw.config_path);
  const serviceName = sshEnabled
    ? validateServiceName(input.serviceName !== undefined ? String(input.serviceName) : String(raw.service_name || ''), kind)
    : (input.serviceName !== undefined ? String(input.serviceName) : raw.service_name);

  const passwordEnc = input.password ? encryptSecret(String(input.password), getDbSecurityContext(db)) : raw.password_enc;
  const sshPassEnc = input.sshPassword ? encryptSecret(String(input.sshPassword), getDbSecurityContext(db)) : raw.ssh_password_enc;
  const sshKeyEnc = input.sshPrivateKey ? encryptSecret(String(input.sshPrivateKey), getDbSecurityContext(db)) : raw.ssh_key_enc;

  try {
    runSql(
      db,
      `UPDATE nodes SET
        cluster_id = ?, name = ?, endpoint = ?, username = ?, password_enc = ?, tls_skip_verify = ?, timeout_ms = ?,
        server_addr = ?, server_port = ?, client_id = ?, upstream_node_id = ?, tags_json = ?,
        ssh_enabled = ?, ssh_host = ?, ssh_port = ?, ssh_user = ?, ssh_auth_type = ?, ssh_password_enc = ?, ssh_key_enc = ?,
        config_path = ?, service_name = ?, use_sudo = ?, updated_at = ?
       WHERE id = ?`,
      clusterId,
      name,
      endpoint,
      input.username !== undefined ? String(input.username) : raw.username,
      passwordEnc,
      (input.tlsSkipVerify !== undefined ? Boolean(input.tlsSkipVerify) : Boolean(raw.tls_skip_verify)) ? 1 : 0,
      timeoutMs,
      input.serverAddr !== undefined ? String(input.serverAddr).trim() : (raw.server_addr || ''),
      serverPort,
      input.clientId !== undefined ? String(input.clientId).trim() : (raw.client_id || ''),
      upstreamNodeId,
      input.tags !== undefined ? JSON.stringify(parseTags(input.tags)) : raw.tags_json,
      sshEnabled ? 1 : 0,
      input.sshHost !== undefined ? String(input.sshHost).trim() : raw.ssh_host,
      input.sshPort !== undefined ? Math.min(65535, Math.max(1, Number(input.sshPort) || 22)) : raw.ssh_port,
      input.sshUser !== undefined ? String(input.sshUser).trim() : raw.ssh_user,
      input.sshAuthType === 'key' ? 'key' : input.sshAuthType === 'password' ? 'password' : raw.ssh_auth_type,
      sshPassEnc,
      sshKeyEnc,
      configPath || '',
      serviceName || '',
      (input.useSudo !== undefined ? Boolean(input.useSudo) : Boolean(raw.use_sudo)) ? 1 : 0,
      nowIso(),
      raw.id,
    );
  } catch (err) {
    if (/UNIQUE constraint failed/i.test(errorMessage(err))) {
      throw new HttpError(409, '相同类型的管理端地址（endpoint）已被其他节点使用');
    }
    throw err;
  }
}

function mapAliases(item: Record<string, any>, defaultCluster?: string): NodeUpsertInput & Record<string, any> {
  const rawKind = String(item.kind ?? item.type ?? item['节点类型'] ?? item['类型'] ?? '').toLowerCase().trim();
  const kind: NodeKind = rawKind === 'frpc' || rawKind === '客户端' ? 'frpc' : rawKind === 'frps' || rawKind === '服务端' ? 'frps' : (rawKind as NodeKind);
  const tagsRaw = item.tags ?? item['标签'];
  const groupVal = item.group ?? item.groupName ?? item['分组'] ?? item.cluster ?? item.clusterName ?? item['集群'] ?? item.clusterId ?? defaultCluster ?? '';
  const groupStr = String(groupVal || '').trim();
  return {
    kind,
    name: String(item.name ?? item['名称'] ?? '').trim(),
    endpoint: String(item.endpoint ?? item.url ?? item.adminUrl ?? item['管理地址'] ?? '').trim(),
    username: item.username !== undefined ? String(item.username) : item.user !== undefined ? String(item.user) : item['用户名'] !== undefined ? String(item['用户名']) : '',
    password: item.password !== undefined ? String(item.password) : item['密码'] !== undefined ? String(item['密码']) : '',
    group: groupStr,
    cluster: groupStr,
    clusterId: '',
    serverAddr: item.serverAddr !== undefined ? String(item.serverAddr) : item['服务端地址'] !== undefined ? String(item['服务端地址']) : '',
    serverPort: item.serverPort !== undefined && item.serverPort !== '' ? Number(item.serverPort) : null,
    clientId: String(item.clientId ?? item.clientID ?? '').trim(),
    upstreamNodeId: item.upstreamNodeId ? String(item.upstreamNodeId).trim() : null,
    tags: parseTags(tagsRaw),
    tlsSkipVerify: item.tlsSkipVerify === true || item.tlsSkipVerify === 'true' || item.tlsSkipVerify === '1',
    timeoutMs: item.timeoutMs ? Number(item.timeoutMs) : 6000,
    sshEnabled: Boolean(item.sshHost) || item.sshEnabled === true,
    sshHost: String(item.sshHost || '').trim(),
    sshPort: Number(item.sshPort || 22),
    sshUser: String(item.sshUser || '').trim(),
    sshPassword: item.sshPassword ? String(item.sshPassword) : undefined,
    sshPrivateKey: item.sshPrivateKey ? String(item.sshPrivateKey) : undefined,
    configPath: String(item.configPath || '').trim(),
    serviceName: String(item.serviceName || '').trim(),
  } as NodeUpsertInput & Record<string, any>;
}

function panelConfigBoolField(raw: Record<string, any>, key: string): boolean | undefined {
  if (!Object.prototype.hasOwnProperty.call(raw, key) || raw[key] === undefined || raw[key] === null) return undefined;
  const v = raw[key];
  if (typeof v === 'boolean') return v;
  if (v === 1 || v === '1' || v === 'true') return true;
  if (v === 0 || v === '0' || v === 'false') return false;
  throw new HttpError(400, `字段 ${key} 需为布尔值`);
}

function panelConfigNumberField(raw: Record<string, any>, key: string, allowNull = false): number | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(raw, key) || raw[key] === undefined) return undefined;
  const v = raw[key];
  if (v === null || v === '') {
    if (allowNull) return null;
    throw new HttpError(400, `字段 ${key} 需为数字`);
  }
  const n = Number(v);
  if (!Number.isFinite(n)) throw new HttpError(400, `字段 ${key} 需为数字`);
  return n;
}

function panelConfigStringField(raw: Record<string, any>, key: string): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(raw, key) || raw[key] === undefined) return undefined;
  const v = raw[key];
  return (v === null ? '' : String(v)).trim();
}

function panelConfigSecretField(raw: Record<string, any>, key: string): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(raw, key) || raw[key] === undefined || raw[key] === null) return undefined;
  const v = String(raw[key]);
  return v ? v : undefined;
}

function applyPanelConfigImport(
  db: DatabaseSync,
  envelope: PanelConfigEnvelope,
  opts: { format: PanelConfigFormat; role: Role; dryRun: boolean; includeSettings: boolean },
): PanelConfigImportResult {
  const result: PanelConfigImportResult = {
    dryRun: opts.dryRun,
    format: opts.format,
    clusters: { created: 0, updated: 0, failed: 0 },
    nodes: { created: 0, updated: 0, failed: 0 },
    settingsApplied: false,
    warnings: [],
    items: [],
  };

  db.exec('BEGIN IMMEDIATE');
  try {
    // ---------- 分组（clusters 表） ----------
    for (let i = 0; i < envelope.clusters.length; i++) {
      const rawItem = envelope.clusters[i];
      const fallbackName = rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem) && String((rawItem as any).name ?? '').trim()
        ? String((rawItem as any).name).trim()
        : `分组 #${i + 1}`;
      try {
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) throw new HttpError(400, '分组条目需为对象');
        const raw = rawItem as Record<string, any>;
        const name = String(raw.name ?? '').trim();
        if (!name) throw new HttpError(400, '缺少分组名称 name');
        if (name.length > 80) throw new HttpError(400, '分组名称过长（最多 80 字符）');
        const existing = getSql<any>(db, 'SELECT * FROM clusters WHERE name = ?', name);
        if (existing) {
          const description = raw.description !== undefined && raw.description !== null ? String(raw.description) : existing.description;
          const color = raw.color !== undefined && raw.color !== null && /^#[0-9a-fA-F]{6}$/.test(String(raw.color)) ? String(raw.color) : existing.color;
          const tagsJson = raw.tags !== undefined ? JSON.stringify(parseTags(raw.tags)) : existing.tags_json;
          runSql(
            db,
            'UPDATE clusters SET description = ?, color = ?, tags_json = ? WHERE id = ?',
            description,
            color,
            tagsJson,
            existing.id,
          );
          result.clusters.updated++;
          result.items.push({ type: 'cluster', name, status: 'updated', id: existing.id });
        } else {
          const count = Number(getSql<any>(db, 'SELECT COUNT(*) AS c FROM clusters')?.c || 0);
          const id = uuid();
          const color = raw.color !== undefined && raw.color !== null && /^#[0-9a-fA-F]{6}$/.test(String(raw.color)) ? String(raw.color) : PALETTE[count % PALETTE.length];
          const description = raw.description !== undefined && raw.description !== null ? String(raw.description) : '';
          const tags = parseTags(raw.tags);
          runSql(
            db,
            `INSERT INTO clusters (id, name, code, environment, region, description, color, tags_json, is_demo, created_at)
             VALUES (?, ?, '', '', '', ?, ?, ?, 0, ?)`,
            id,
            name,
            description,
            color,
            JSON.stringify(tags),
            nowIso(),
          );
          result.clusters.created++;
          result.items.push({ type: 'cluster', name, status: 'created', id });
        }
      } catch (err) {
        result.clusters.failed++;
        result.items.push({ type: 'cluster', name: fallbackName, status: 'failed', error: errorMessage(err) });
      }
    }

    // ---------- 节点 ----------
    const pendingUpstream: Array<{ nodeId: string; nodeName: string; ref: string | null; clusterId: string }> = [];
    for (let i = 0; i < envelope.nodes.length; i++) {
      const rawItem = envelope.nodes[i];
      const rawName = rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem) ? String((rawItem as any).name ?? '').trim() : '';
      const fallback = rawName || `节点 #${i + 1}`;
      const sp = `panel_node_${i}`;
      let autoCreatedClusterItem: PanelConfigImportItem | null = null;
      try {
        db.exec(`SAVEPOINT ${sp}`);
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) throw new HttpError(400, '节点条目需为对象');
        const raw = rawItem as Record<string, any>;
        const kindRaw = String(raw.kind ?? raw.type ?? '').trim().toLowerCase();
        const kind: NodeKind | null = kindRaw === 'frps' ? 'frps' : kindRaw === 'frpc' ? 'frpc' : null;
        if (!kind) throw new HttpError(400, '节点类型 kind 必须为 frps 或 frpc');
        const name = String(raw.name ?? '').trim();
        if (!name) throw new HttpError(400, '缺少节点名称 name');
        if (name.length > 120) throw new HttpError(400, '节点名称过长（最多 120 字符）');
        const endpointRaw = String(raw.endpoint ?? raw.url ?? raw.adminUrl ?? '').trim();
        if (!endpointRaw) throw new HttpError(400, '缺少管理地址 endpoint');
        const endpoint = safeEndpointOr400(endpointRaw);
        const clusterRef = String(raw.group ?? raw.groupName ?? raw.cluster ?? raw.clusterName ?? raw.clusterId ?? raw.groupId ?? '').trim();

        const username = panelConfigStringField(raw, 'username');
        const adminPassword = panelConfigSecretField(raw, 'password');
        const tlsSkipVerify = panelConfigBoolField(raw, 'tlsSkipVerify');
        const timeoutMs = panelConfigNumberField(raw, 'timeoutMs');
        const serverAddr = panelConfigStringField(raw, 'serverAddr');
        const serverPort = panelConfigNumberField(raw, 'serverPort', true);
        const clientId = panelConfigStringField(raw, 'clientId');
        const tags = raw.tags !== undefined ? parseTags(raw.tags) : undefined;
        const sshEnabled = panelConfigBoolField(raw, 'sshEnabled');
        const sshHost = panelConfigStringField(raw, 'sshHost');
        const sshPort = panelConfigNumberField(raw, 'sshPort');
        const sshUser = panelConfigStringField(raw, 'sshUser');
        const sshAuthTypeRaw = panelConfigStringField(raw, 'sshAuthType');
        let sshAuthType: 'password' | 'key' | undefined;
        if (sshAuthTypeRaw !== undefined) {
          if (sshAuthTypeRaw !== 'password' && sshAuthTypeRaw !== 'key') throw new HttpError(400, 'sshAuthType 必须为 password 或 key');
          sshAuthType = sshAuthTypeRaw;
        }
        const sshPassword = panelConfigSecretField(raw, 'sshPassword');
        const sshPrivateKey = panelConfigSecretField(raw, 'sshPrivateKey');
        const configPath = panelConfigStringField(raw, 'configPath');
        const serviceName = panelConfigStringField(raw, 'serviceName');
        const useSudo = panelConfigBoolField(raw, 'useSudo');

        // 查找已有节点：优先按 (endpoint, kind)，其次按 (分组, 名称)
        let clusterRow = clusterRef ? getSql<any>(db, 'SELECT * FROM clusters WHERE name = ? OR id = ?', clusterRef, clusterRef) : undefined;
        let existing = getSql<any>(db, 'SELECT * FROM nodes WHERE endpoint = ? AND kind = ?', endpoint, kind);
        if (!existing && clusterRow) {
          const byName = getSql<any>(db, 'SELECT * FROM nodes WHERE cluster_id = ? AND name = ?', clusterRow.id, name);
          if (byName) {
            if (byName.kind !== kind) throw new HttpError(400, `节点「${name}」已存在且类型为 ${byName.kind}，与导入配置的 ${kind} 不一致`);
            existing = byName;
          }
        }

        // 在自动创建分组前先校验 SSH 路径/服务名，避免失败后遗留空分组
        const effectiveSshEnabled = sshEnabled !== undefined ? sshEnabled : existing ? Boolean(existing.ssh_enabled) : false;
        if (effectiveSshEnabled) {
          const effectiveConfigPath = configPath !== undefined ? configPath : existing ? String(existing.config_path || '') : '';
          const effectiveServiceName = serviceName !== undefined ? serviceName : existing ? String(existing.service_name || '') : '';
          validateSshConfigPath(effectiveConfigPath, kind);
          validateServiceName(effectiveServiceName, kind);
        }

        let clusterId: string;
        if (clusterRef) {
          if (clusterRow) {
            clusterId = clusterRow.id;
          } else {
            clusterId = resolveClusterForNode(db, { cluster: clusterRef }, { allowCreateByName: true });
            clusterRow = getSql<any>(db, 'SELECT * FROM clusters WHERE id = ?', clusterId);
            result.clusters.created++;
            autoCreatedClusterItem = { type: 'cluster', name: clusterRef, status: 'created', id: clusterId };
            result.items.push(autoCreatedClusterItem);
          }
        } else if (existing) {
          clusterId = existing.cluster_id;
        } else {
          throw new HttpError(400, '缺少所属分组 cluster');
        }

        let nodeId: string;
        if (existing) {
          const updateInput: Record<string, any> = { name, endpoint, clusterId };
          if (username !== undefined) updateInput.username = username;
          if (adminPassword !== undefined) updateInput.password = adminPassword;
          if (tlsSkipVerify !== undefined) updateInput.tlsSkipVerify = tlsSkipVerify;
          if (timeoutMs !== undefined && timeoutMs !== null) updateInput.timeoutMs = timeoutMs;
          if (serverAddr !== undefined) updateInput.serverAddr = serverAddr;
          if (serverPort !== undefined) updateInput.serverPort = serverPort;
          if (clientId !== undefined) updateInput.clientId = clientId;
          if (tags !== undefined) updateInput.tags = tags;
          if (sshEnabled !== undefined) updateInput.sshEnabled = sshEnabled;
          if (sshHost !== undefined) updateInput.sshHost = sshHost;
          if (sshPort !== undefined && sshPort !== null) updateInput.sshPort = sshPort;
          if (sshUser !== undefined) updateInput.sshUser = sshUser;
          if (sshAuthType !== undefined) updateInput.sshAuthType = sshAuthType;
          if (sshPassword !== undefined) updateInput.sshPassword = sshPassword;
          if (sshPrivateKey !== undefined) updateInput.sshPrivateKey = sshPrivateKey;
          if (configPath !== undefined) updateInput.configPath = configPath;
          if (serviceName !== undefined) updateInput.serviceName = serviceName;
          if (useSudo !== undefined) updateInput.useSudo = useSudo;
          updateNodeRecord(db, existing, updateInput);
          nodeId = existing.id;
          result.nodes.updated++;
          result.items.push({ type: 'node', name, status: 'updated', id: nodeId });
        } else {
          const created = insertNodeRecord(
            db,
            {
              kind,
              name,
              endpoint,
              clusterId,
              username: username ?? '',
              password: adminPassword ?? '',
              tlsSkipVerify: tlsSkipVerify ?? false,
              timeoutMs: timeoutMs ?? 6000,
              serverAddr: serverAddr ?? '',
              serverPort: serverPort ?? null,
              clientId: clientId ?? '',
              tags: tags ?? [],
              sshEnabled: sshEnabled ?? false,
              sshHost: sshHost ?? '',
              sshPort: sshPort ?? 22,
              sshUser: sshUser ?? '',
              sshAuthType: sshAuthType ?? 'password',
              sshPassword: sshPassword ?? '',
              sshPrivateKey: sshPrivateKey ?? '',
              configPath: configPath ?? '',
              serviceName: serviceName ?? '',
              useSudo: useSudo ?? false,
            },
            { allowAutoCluster: false, fallbackClusterId: clusterId },
          );
          nodeId = created.id;
          result.nodes.created++;
          result.items.push({ type: 'node', name, status: 'created', id: nodeId });
        }

        if (Object.prototype.hasOwnProperty.call(raw, 'upstreamNode') || Object.prototype.hasOwnProperty.call(raw, 'upstreamNodeId')) {
          const src = Object.prototype.hasOwnProperty.call(raw, 'upstreamNode') ? raw.upstreamNode : raw.upstreamNodeId;
          const ref = src === null || src === undefined ? null : String(src).trim() || null;
          pendingUpstream.push({ nodeId, nodeName: name, ref, clusterId });
        }
        db.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch (err) {
        try {
          db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
          db.exec(`RELEASE SAVEPOINT ${sp}`);
        } catch {
          // ignore savepoint rollback failure
        }
        if (autoCreatedClusterItem) {
          const idx = result.items.indexOf(autoCreatedClusterItem);
          if (idx >= 0) result.items.splice(idx, 1);
          result.clusters.created = Math.max(0, result.clusters.created - 1);
        }
        result.nodes.failed++;
        result.items.push({ type: 'node', name: fallback, status: 'failed', error: errorMessage(err) });
      }
    }

    // 解析上游 frps 引用（同名优先同分组）
    for (const pending of pendingUpstream) {
      if (pending.ref === null) {
        const cur = getSql<any>(db, 'SELECT upstream_node_id FROM nodes WHERE id = ?', pending.nodeId);
        if (cur?.upstream_node_id) runSql(db, 'UPDATE nodes SET upstream_node_id = NULL, updated_at = ? WHERE id = ?', nowIso(), pending.nodeId);
        continue;
      }
      let target = getSql<any>(db, "SELECT id FROM nodes WHERE kind = 'frps' AND name = ? AND cluster_id = ? AND id != ? ORDER BY created_at ASC LIMIT 1", pending.ref, pending.clusterId, pending.nodeId);
      if (!target) target = getSql<any>(db, "SELECT id FROM nodes WHERE kind = 'frps' AND name = ? AND id != ? ORDER BY created_at ASC LIMIT 1", pending.ref, pending.nodeId);
      if (!target) target = getSql<any>(db, "SELECT id FROM nodes WHERE kind = 'frps' AND id = ? AND id != ?", pending.ref, pending.nodeId);
      if (!target) {
        const wrongKind = getSql<any>(db, 'SELECT id, kind FROM nodes WHERE name = ? AND id != ? LIMIT 1', pending.ref, pending.nodeId);
        result.warnings.push(
          wrongKind
            ? `节点「${pending.nodeName}」引用的上游节点「${pending.ref}」不是 frps 类型，已忽略`
            : `节点「${pending.nodeName}」引用的上游节点「${pending.ref}」不存在，已忽略`,
        );
        continue;
      }
      runSql(db, 'UPDATE nodes SET upstream_node_id = ?, updated_at = ? WHERE id = ?', target.id, nowIso(), pending.nodeId);
    }

    // ---------- 系统设置 ----------
    if (envelope.settings) {
      if (!opts.includeSettings) {
        result.items.push({ type: 'settings', name: '系统设置', status: 'skipped', error: '已选择不导入系统设置' });
      } else if (opts.role !== 'admin') {
        result.items.push({ type: 'settings', name: '系统设置', status: 'skipped', error: '仅管理员可导入系统设置，已跳过' });
        result.warnings.push('当前账号非管理员，系统设置未导入');
      } else {
        try {
          const partial = normalizePanelConfigSettings(envelope.settings);
          if (Object.keys(partial).length === 0) {
            result.items.push({ type: 'settings', name: '系统设置', status: 'skipped', error: '未包含可识别的系统设置字段' });
          } else {
            saveSettings(db, partial);
            result.settingsApplied = true;
            result.items.push({ type: 'settings', name: '系统设置', status: 'updated' });
          }
        } catch (err) {
          result.items.push({ type: 'settings', name: '系统设置', status: 'failed', error: errorMessage(err) });
          result.warnings.push(`系统设置导入失败：${errorMessage(err)}`);
        }
      }
    }

    if (opts.dryRun) db.exec('ROLLBACK');
    else db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback failure
    }
    throw err;
  }
  return result;
}

function buildOverview(db: DatabaseSync, hoursRaw: string): OverviewDto {
  const nodes = listNodeDtos(db);
  const clusters = listClustersDto(db);
  const frps = nodes.filter((n) => n.kind === 'frps');
  const frpc = nodes.filter((n) => n.kind === 'frpc');
  const trafficBase = frps.length ? frps : nodes;
  const tunnelBase = frpc.length ? frpc : frps;

  const activeJobs = Number(getSql<any>(db, "SELECT COUNT(*) AS c FROM batch_jobs WHERE status IN ('queued','running')")?.c || 0);
  const activeAlerts = Number(getSql<any>(db, "SELECT COUNT(*) AS c FROM alerts WHERE status != 'resolved'")?.c || 0);

  const alerts = allSql<any>(
    db,
    `SELECT * FROM alerts WHERE status != 'resolved'
     ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END,
       CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END,
       updated_at DESC LIMIT 8`,
  ).map(rowToAlertDto);

  const recentJobs = allSql<any>(db, 'SELECT * FROM batch_jobs ORDER BY created_at DESC, rowid DESC LIMIT 6').map(rowToJobDto);

  const protocolDistribution: Record<string, number> = {};
  const stateRows = allSql<any>(
    db,
    `SELECT s.node_id, s.proxies_json, n.kind FROM node_states s JOIN nodes n ON n.id = s.node_id`,
  );
  const proxySourceKind = frpc.length ? 'frpc' : 'frps';
  for (const r of stateRows) {
    if (r.kind !== proxySourceKind) continue;
    for (const p of jsonParse<ProxyDto[]>(r.proxies_json, [])) {
      const t = String(p.type || 'tcp').toLowerCase();
      protocolDistribution[t] = (protocolDistribution[t] || 0) + 1;
    }
  }
  const versionDistribution: Record<string, number> = {};
  for (const n of nodes) {
    const v = n.version || '未知';
    versionDistribution[v] = (versionDistribution[v] || 0) + 1;
  }

  // 聚合历史指标：避免 frps/frpc 重复计数，按桶内每个节点的均值再跨节点求和
  const hours = Math.min(168, Math.max(0.5, Number(hoursRaw || 6) || 6));
  const sinceMs = Date.now() - hours * 3600_000;
  const sinceIso = new Date(sinceMs).toISOString();
  const sampleKind = frps.length ? 'frps' : frpc.length ? 'frpc' : '';
  let samples = allSql<any>(
    db,
    `SELECT m.* FROM metric_samples m JOIN nodes n ON n.id = m.node_id WHERE m.ts >= ? AND n.kind = ? ORDER BY m.ts ASC`,
    sinceIso,
    sampleKind || 'frps',
  );
  if (samples.length === 0) {
    samples = allSql<any>(db, `SELECT * FROM metric_samples WHERE ts >= ? ORDER BY ts ASC`, sinceIso);
  }

  const bucketMs = Math.max(60_000, Math.ceil((hours * 3600_000) / 44 / 60_000) * 60_000);
  const buckets = new Map<number, Map<string, { count: number; rateIn: number; rateOut: number; trafficIn: number; trafficOut: number; curConns: number; clientCount: number; proxyOnline: number; proxyTotal: number }>>();
  for (const s of samples) {
    const ms = Date.parse(s.ts);
    if (!Number.isFinite(ms)) continue;
    const b = Math.floor(ms / bucketMs) * bucketMs;
    let byNode = buckets.get(b);
    if (!byNode) {
      byNode = new Map();
      buckets.set(b, byNode);
    }
    const acc = byNode.get(s.node_id) || { count: 0, rateIn: 0, rateOut: 0, trafficIn: 0, trafficOut: 0, curConns: 0, clientCount: 0, proxyOnline: 0, proxyTotal: 0 };
    acc.count += 1;
    acc.rateIn += Number(s.rate_in || 0);
    acc.rateOut += Number(s.rate_out || 0);
    acc.trafficIn += Number(s.traffic_in || 0);
    acc.trafficOut += Number(s.traffic_out || 0);
    acc.curConns += Number(s.cur_conns || 0);
    acc.clientCount += Number(s.client_count || 0);
    acc.proxyOnline += Number(s.proxy_online || 0);
    acc.proxyTotal += Number(s.proxy_total || 0);
    byNode.set(s.node_id, acc);
  }
  const chart: MetricPoint[] = Array.from(buckets.entries())
    .sort((a, b) => a[0] - b[0])
    .slice(-60)
    .map(([b, byNode]) => {
      const out: MetricPoint = { ts: new Date(b).toISOString(), trafficIn: 0, trafficOut: 0, rateIn: 0, rateOut: 0, curConns: 0, clientCount: 0, proxyOnline: 0, proxyTotal: 0 };
      for (const acc of byNode.values()) {
        const k = Math.max(1, acc.count);
        out.rateIn += acc.rateIn / k;
        out.rateOut += acc.rateOut / k;
        out.trafficIn += acc.trafficIn / k;
        out.trafficOut += acc.trafficOut / k;
        out.curConns += acc.curConns / k;
        out.clientCount += acc.clientCount / k;
        out.proxyOnline += acc.proxyOnline / k;
        out.proxyTotal += acc.proxyTotal / k;
      }
      out.rateIn = Math.round(out.rateIn);
      out.rateOut = Math.round(out.rateOut);
      out.curConns = Math.round(out.curConns);
      out.clientCount = Math.round(out.clientCount);
      out.proxyOnline = Math.round(out.proxyOnline);
      out.proxyTotal = Math.round(out.proxyTotal);
      return out;
    });

  // 总览只展示实际有节点的分组（或默认资源池）；没有任何分组时仅展示整体默认资源池卡片
  const nonEmptyClusters = clusters.filter((c) => c.nodeCount > 0);
  const overviewGroups = nonEmptyClusters.length > 0 ? nonEmptyClusters : clusters.filter((c) => c.isDefault).slice(0, 1);
  const clusterHealth = overviewGroups.map((c) => {
    const members = nodes.filter((n) => n.clusterId === c.id);
    const fSrv = members.filter((m) => m.kind === 'frps');
    const fCli = members.filter((m) => m.kind === 'frpc');
    const baseT = fCli.length ? fCli : fSrv;
    const degraded = members.filter((m) => m.status === 'degraded').length;
    const online = members.filter((m) => m.status === 'online').length;
    return {
      cluster: { ...c, onlineCount: online },
      rateIn: (fSrv.length ? fSrv : members).reduce((s, m) => s + (m.summary.rateIn || 0), 0),
      rateOut: (fSrv.length ? fSrv : members).reduce((s, m) => s + (m.summary.rateOut || 0), 0),
      proxyOnline: baseT.reduce((s, m) => s + (m.summary.proxyOnline || 0), 0),
      proxyTotal: baseT.reduce((s, m) => s + (m.summary.proxyTotal || 0), 0),
      healthScore: members.length ? Math.round(((online + degraded * 0.5) / members.length) * 100) : 100,
    };
  });

  return {
    generatedAt: nowIso(),
    kpis: {
      totalNodes: nodes.length,
      onlineNodes: nodes.filter((n) => n.status === 'online').length,
      offlineNodes: nodes.filter((n) => n.status === 'offline').length,
      degradedNodes: nodes.filter((n) => n.status === 'degraded').length,
      frpsCount: frps.length,
      frpcCount: frpc.length,
      onlineProxies: tunnelBase.reduce((s, n) => s + (n.summary.proxyOnline || 0), 0),
      totalProxies: tunnelBase.reduce((s, n) => s + (n.summary.proxyTotal || 0), 0),
      onlineClients: (frps.length ? frps : frpc).reduce((s, n) => s + (frps.length ? n.summary.onlineClientCount || 0 : n.status === 'online' ? 1 : 0), 0),
      totalClients: frps.length ? frps.reduce((s, n) => s + (n.summary.clientCount || 0), 0) : frpc.length,
      activeConns: trafficBase.reduce((s, n) => s + (n.summary.curConns || 0), 0),
      rateIn: trafficBase.reduce((s, n) => s + (n.summary.rateIn || 0), 0),
      rateOut: trafficBase.reduce((s, n) => s + (n.summary.rateOut || 0), 0),
      totalTrafficIn: trafficBase.reduce((s, n) => s + (n.summary.trafficIn || 0), 0),
      totalTrafficOut: trafficBase.reduce((s, n) => s + (n.summary.trafficOut || 0), 0),
      activeJobs,
      activeAlerts,
    },
    clusters: clusterHealth,
    alerts,
    recentJobs,
    protocolDistribution,
    versionDistribution,
    chart,
  };
}

export function createApp(options: CreateAppOptions = {}): AppHandle {
  const cfg: AppConfig = loadConfig({
    dbPath: options.dbPath,
    dataDir: options.dataDir,
    adminUser: options.adminUser,
    adminPassword: options.adminPassword,
  });
  const dbPath = path.resolve(options.dbPath || cfg.dbPath || path.join(cfg.dataDir, 'frpmesh.db'));
  const dataDir = path.resolve(options.dataDir || path.dirname(dbPath));
  const securityDataDir = path.dirname(dbPath);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  // 使用内置 node:sqlite（同步导入见顶部 openDatabase）
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const db = openDb(dbPath, dataDir);
  configureSecurity({ dataDir: securityDataDir, panelSecret: cfg.panelSecret || undefined });
  setDbSecurityContext(db, { dataDir: securityDataDir, panelSecret: cfg.panelSecret || undefined });

  ensureAdminUser(db, { adminUser: cfg.adminUser, adminPassword: cfg.adminPassword, dataDir: securityDataDir });
  reconcileInitialAdminCredential(db, securityDataDir);
  const shouldSeedDemo = options.seedDemo !== undefined ? options.seedDemo : cfg.seedDemo;
  seedDemoIfNeeded(db, shouldSeedDemo);
  // 若外部已关闭演示开关但库内已有演示节点，尊重持久化 settings.demoEnabled
  if (!getSettings(db).demoEnabled) {
    // 保留用户已有演示节点，只让横幅根据 demoEnabled 控制
  }

  const hub = new SseHub();
  const monitor = new MonitorService(db, hub);
  const batchRunner = new BatchRunner({ db, monitor, hub });
  const startMonitor = options.startMonitor !== false;
  if (startMonitor) monitor.start();

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(
    cors({
      origin: true,
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    }),
  );
  app.use(express.json({ limit: '8mb' }));
  app.use(express.text({ type: ['text/plain', 'application/toml'], limit: '8mb' }));

  app.get('/api/healthz', (_req, res) => {
    res.json({ ok: true, name: 'FrpCluster', version: '1.0.0', time: nowIso() });
  });

  const api = express.Router();

  // ---------- 认证（登录接口在认证中间件之前） ----------
  api.post(
    '/auth/login',
    asyncHandler((req, res) => {
      const body = bodyObj(req);
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      if (!username || !password) throw new HttpError(400, '请输入用户名和密码');
      const ip = clientIp(req);
      loginRateLimiter.assertAllowed(ip, username);
      const row = getSql<any>(db, 'SELECT * FROM users WHERE username = ?', username);
      if (!row || !verifyPassword(password, row.password_hash)) {
        loginRateLimiter.recordFailure(ip, username);
        writeAudit(db, { username, action: 'auth.login', resourceType: 'auth', status: 'failed', detail: '登录失败：用户名或密码错误', ip });
        throw new HttpError(401, '用户名或密码错误');
      }
      loginRateLimiter.reset(ip, username);
      runSql(db, 'UPDATE users SET last_login_at = ? WHERE id = ?', nowIso(), row.id);
      const freshRow = getSql<any>(db, 'SELECT * FROM users WHERE id = ?', row.id)!;
      const token = signToken({ userId: row.id, username: row.username, role: row.role }, 86400, getDbSecurityContext(db));
      setSessionCookie(req, res, token);
      writeAudit(db, { userId: row.id, username: row.username, action: 'auth.login', resourceType: 'auth', resourceId: row.id, targetName: row.display_name || row.username, detail: '登录成功', ip });
      res.json({ user: rowToUserDto(freshRow), token });
    }),
  );

  api.use(createAuthMiddleware(db), createRbacMiddleware());

  api.post('/auth/logout', (req, res) => {
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  api.get('/auth/me', (req, res) => {
    res.json({ user: req.authUser });
  });

  api.post(
    '/auth/password',
    asyncHandler((req, res) => {
      const body = bodyObj(req);
      const currentPassword = String(body.currentPassword || '');
      const newPassword = String(body.newPassword || '');
      if (newPassword.length < 8) throw new HttpError(400, '新密码长度至少 8 位');
      const row = getSql<any>(db, 'SELECT * FROM users WHERE id = ?', req.authUser!.id);
      if (!row || !verifyPassword(currentPassword, row.password_hash)) {
        throw new HttpError(400, '当前密码不正确');
      }
      runSql(db, 'UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(newPassword), row.id);
      clearInitialAdminCredential(securityDataDir, row.username);
      writeAudit(db, { userId: row.id, username: row.username, action: 'auth.change_password', resourceType: 'user', resourceId: row.id, targetName: row.username, detail: '修改本人登录密码', ip: clientIp(req) });
      res.json({ ok: true });
    }),
  );

  // ---------- 总览 ----------
  api.get('/overview', (req, res) => {
    res.json(buildOverview(db, qstr(req.query.hours)));
  });

  // ---------- 可选分组（沿用 /clusters 路由；内置「默认资源池」） ----------
  api.get('/clusters', (_req, res) => {
    res.json(listClustersDto(db));
  });

  api.post(
    '/clusters',
    asyncHandler((req, res) => {
      const body = bodyObj(req);
      const name = String(body.name || '').trim();
      if (!name) throw new HttpError(400, '分组名称不能为空');
      if (getSql(db, 'SELECT id FROM clusters WHERE name = ?', name)) {
        throw new HttpError(409, name === DEFAULT_CLUSTER_NAME ? '默认资源池已内置，无需重复创建' : '同名分组已存在');
      }
      const id = uuid();
      const count = Number(getSql<any>(db, 'SELECT COUNT(*) AS c FROM clusters')?.c || 0);
      const color = /^#[0-9a-fA-F]{6}$/.test(String(body.color || '')) ? String(body.color) : PALETTE[count % PALETTE.length];
      runSql(
        db,
        `INSERT INTO clusters (id, name, code, environment, region, description, color, tags_json, is_demo, created_at)
         VALUES (?, ?, '', '', '', ?, ?, ?, 0, ?)`,
        id,
        name.slice(0, 80),
        String(body.description || ''),
        color,
        JSON.stringify(parseTags(body.tags)),
        nowIso(),
      );
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'cluster.create', resourceType: 'cluster', resourceId: id, targetName: name, ip: clientIp(req) });
      res.json(getClusterDto(db, id));
    }),
  );

  api.patch(
    '/clusters/:id',
    asyncHandler((req, res) => {
      const existing = getSql<any>(db, 'SELECT * FROM clusters WHERE id = ?', req.params.id);
      if (!existing) throw new HttpError(404, '分组不存在');
      const body = bodyObj(req);
      const isDefault = isDefaultClusterRow(existing);
      const name = body.name !== undefined ? String(body.name).trim() : existing.name;
      if (!name) throw new HttpError(400, '分组名称不能为空');
      if (isDefault && name !== DEFAULT_CLUSTER_NAME) throw new HttpError(400, '默认资源池名称不可修改');
      if (!isDefault && name === DEFAULT_CLUSTER_NAME) throw new HttpError(409, '默认资源池为系统内置分组，请使用其他名称');
      try {
        runSql(
          db,
          `UPDATE clusters SET name = ?, description = ?, color = ?, tags_json = ? WHERE id = ?`,
          name.slice(0, 80),
          body.description !== undefined ? String(body.description) : existing.description,
          body.color !== undefined && /^#[0-9a-fA-F]{6}$/.test(String(body.color)) ? String(body.color) : existing.color,
          body.tags !== undefined ? JSON.stringify(parseTags(body.tags)) : existing.tags_json,
          existing.id,
        );
      } catch (err) {
        if (/UNIQUE/i.test(errorMessage(err))) throw new HttpError(409, '同名分组已存在');
        throw err;
      }
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'cluster.update', resourceType: 'cluster', resourceId: existing.id, targetName: name, ip: clientIp(req) });
      res.json(getClusterDto(db, existing.id));
    }),
  );

  api.delete(
    '/clusters/:id',
    asyncHandler((req, res) => {
      const existing = getSql<any>(db, 'SELECT * FROM clusters WHERE id = ?', req.params.id);
      if (!existing) throw new HttpError(404, '分组不存在');
      if (isDefaultClusterRow(existing)) throw new HttpError(400, '默认资源池为内置资源池，不可删除');
      const nodeCount = Number(getSql<any>(db, 'SELECT COUNT(*) AS c FROM nodes WHERE cluster_id = ?', existing.id)?.c || 0);
      const moveToDefault = qstr(req.query.moveToDefault).toLowerCase() === 'true' || qstr(req.query.force).toLowerCase() === 'true';
      if (nodeCount > 0 && !moveToDefault) {
        throw new HttpError(409, `分组内仍有 ${nodeCount} 个节点，请先迁移节点；如需解散分组并将节点归入默认资源池，请使用 moveToDefault=true`);
      }
      if (nodeCount > 0) {
        const defId = ensureDefaultCluster(db);
        runSql(db, 'UPDATE nodes SET cluster_id = ?, updated_at = ? WHERE cluster_id = ?', defId, nowIso(), existing.id);
      }
      runSql(db, 'DELETE FROM clusters WHERE id = ?', existing.id);
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'cluster.delete', resourceType: 'cluster', resourceId: existing.id, targetName: existing.name, ip: clientIp(req) });
      hub.broadcast('nodes');
      hub.broadcast('overview');
      res.json({ ok: true });
    }),
  );

  // ---------- 节点（固定路径在 :id 之前注册） ----------
  api.get('/nodes', (req, res) => {
    const kind = qstr(req.query.kind);
    const status = qstr(req.query.status);
    const clusterId = qstr(req.query.clusterId) || qstr(req.query.groupId);
    const tag = qstr(req.query.tag);
    const q = qstr(req.query.q).toLowerCase();
    const list = listNodeDtos(db).filter((n) => {
      if (kind && n.kind !== kind) return false;
      if (status && n.status !== status) return false;
      if (clusterId && n.clusterId !== clusterId && n.clusterName !== clusterId) return false;
      if (tag && !n.tags.includes(tag)) return false;
      if (q) {
        const hay = `${n.name} ${n.endpoint} ${n.clientId} ${n.serverAddr} ${n.tags.join(' ')} ${n.clusterName}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    res.json(list);
  });

  api.post(
    '/nodes/test',
    asyncHandler(async (req, res) => {
      try {
        const conn = buildConnInputForTest(db, bodyObj(req));
        const result = await testConnectionForNode(db, conn);
        res.json(result);
      } catch (err) {
        res.json({
          ok: false,
          latencyMs: null,
          version: '',
          capabilities: {},
          message: errorMessage(err),
        });
      }
    }),
  );

  api.post(
    '/nodes/fetch-config',
    asyncHandler(async (req, res) => {
      const conn = buildConnInputForTest(db, bodyObj(req));
      if (conn.kind !== 'frpc') throw new HttpError(400, '仅支持读取 frpc 配置进行拓扑关联');
      const cfg = await readNodeConfigService(db, conn);
      const info = extractFrpcTopologyFromConfig(cfg.content);
      if (!info.serverAddr) {
        throw new HttpError(422, 'frpc 配置中未找到 serverAddr（server_addr），无法自动关联上游 frps');
      }
      const port = info.serverPort >= 1 && info.serverPort <= 65535 ? info.serverPort : 7000;
      res.json({ ok: true, source: cfg.source, serverAddr: info.serverAddr, serverPort: port, clientId: info.clientId });
    }),
  );

  api.get('/nodes/import/template', (req, res) => {
    const format = qstr(req.query.format).toLowerCase() || 'csv';
    if (format === 'json') {
      const sample = [
        { kind: 'frps', name: 'hk-frps-01', endpoint: 'http://203.0.113.10:7500', username: 'admin', password: 'your-dashboard-password', group: '海外加速', tags: ['海外', '骨干'] },
        { kind: 'frpc', name: 'shop-sh-01', endpoint: 'http://10.1.1.11:7400', username: 'admin', password: 'your-admin-password', serverAddr: 'hk-frps.example.com', serverPort: 7000, clientId: 'shop-sh-01', tags: ['门店'] },
      ];
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="frpcluster-nodes-template.json"');
      res.send(JSON.stringify(sample, null, 2));
      return;
    }
    const header = 'kind,name,endpoint,username,password,group,serverAddr,serverPort,clientId,tags,tlsSkipVerify,sshHost,sshPort,sshUser,sshPassword,configPath,serviceName';
    const rows = [
      'frps,hk-frps-01,http://203.0.113.10:7500,admin,pass123,海外加速,,,,"海外,骨干",false,,,,,',
      'frpc,hk-edge-01,http://10.1.1.11:7400,admin,pass123,,hk-frps.example.com,7000,edge-01,"门店,业务",false,,,,,',
    ];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="frpcluster-nodes-template.csv"');
    res.send(String.fromCharCode(0xfeff) + [header, ...rows].join('\r\n'));
  });

  api.post(
    '/nodes/import',
    asyncHandler(async (req, res) => {
      const body = bodyObj(req);
      const rawItems = Array.isArray(body.items) ? body.items : [];
      if (rawItems.length === 0) throw new HttpError(400, '导入列表 items 不能为空');
      if (rawItems.length > 200) throw new HttpError(400, '单次批量导入最多 200 条记录');

      const autoProbe = Boolean(body.autoProbe);
      const skipUnreachable = Boolean(body.skipUnreachable);
      const upsert = body.upsert !== false;
      const defaultCluster = String(body.defaultGroup || body.defaultCluster || body.defaultGroupId || body.group || body.cluster || '').trim();

      const results: ImportResultItem[] = new Array(rawItems.length);
      const probeQueue: Array<{ index: number; nodeId: string; wasNew: boolean; name: string }> = [];

      for (let i = 0; i < rawItems.length; i++) {
        const item = (rawItems[i] && typeof rawItems[i] === 'object' ? rawItems[i] : {}) as Record<string, any>;
        const mapped = mapAliases(item, defaultCluster);
        try {
          if (mapped.kind !== 'frps' && mapped.kind !== 'frpc') throw new HttpError(400, 'kind 必须为 frps 或 frpc');
          if (!mapped.name) throw new HttpError(400, '缺少节点名称 name');
          if (!mapped.endpoint) throw new HttpError(400, '缺少管理地址 endpoint');
          const endpoint = safeEndpointOr400(mapped.endpoint);
          const clusterId = resolveClusterForNode(db, mapped, { allowCreateByName: true });

          let existing: any | undefined;
          if (upsert) {
            existing = getSql<any>(db, 'SELECT * FROM nodes WHERE endpoint = ? AND kind = ?', endpoint, mapped.kind);
            if (!existing) existing = getSql<any>(db, 'SELECT * FROM nodes WHERE cluster_id = ? AND name = ?', clusterId, mapped.name);
          }

          if (existing) {
            updateNodeRecord(db, existing, {
              ...mapped,
              clusterId,
              // 更新时若未显式传非空密码则保留旧密码
              password: item.password !== undefined && item.password !== '' ? item.password : (item.password ? item.password : undefined),
              sshPassword: item.sshPassword ? item.sshPassword : undefined,
              sshPrivateKey: item.sshPrivateKey ? item.sshPrivateKey : undefined,
            });
            const st = getNodeStateRow(db, existing.id);
            if (!st) upsertNodeState(db, existing.id, { status: 'unknown', capabilities: defaultCapabilities(mapped.kind, Boolean(mapped.sshEnabled)) });
            results[i] = { index: i, name: mapped.name, status: 'updated', nodeId: existing.id };
            probeQueue.push({ index: i, nodeId: existing.id, wasNew: false, name: mapped.name });
          } else {
            const created = insertNodeRecord(
              db,
              { ...mapped, clusterId } as any,
              { allowAutoCluster: false, fallbackClusterId: clusterId },
            );
            results[i] = { index: i, name: mapped.name, status: 'created', nodeId: created.id };
            probeQueue.push({ index: i, nodeId: created.id, wasNew: true, name: mapped.name });
          }
        } catch (err) {
          results[i] = { index: i, name: mapped.name || `第 ${i + 1} 行`, status: 'failed', error: errorMessage(err) };
        }
      }

      if (autoProbe && probeQueue.length > 0) {
        let cursor = 0;
        const workers = Array.from({ length: Math.min(5, probeQueue.length) }, async () => {
          while (cursor < probeQueue.length) {
            const job = probeQueue[cursor++];
            const r = await monitor.refreshNode(job.nodeId, { broadcast: false });
            const current = results[job.index];
            if (r.ok) {
              if (r.node.latencyMs !== null && r.node.latencyMs !== undefined) current.latencyMs = r.node.latencyMs;
            } else {
              const msg = r.message || r.node.error || '连接测试未通过';
              if (skipUnreachable && job.wasNew) {
                runSql(db, 'DELETE FROM nodes WHERE id = ?', job.nodeId);
                results[job.index] = { index: job.index, name: job.name, status: 'failed', error: `连接测试未通过，已跳过：${msg}` };
              } else {
                results[job.index] = { ...current, error: current.status === 'created' ? `节点已保存，但当前不可达：${msg}` : current.error };
              }
            }
          }
        });
        await Promise.all(workers);
      }

      const summary: ImportResult = {
        total: rawItems.length,
        created: results.filter((r) => r?.status === 'created').length,
        updated: results.filter((r) => r?.status === 'updated').length,
        failed: results.filter((r) => r?.status === 'failed').length,
        results,
      };
      writeAudit(db, {
        userId: req.authUser?.id,
        username: req.authUser!.username,
        action: 'node.import',
        resourceType: 'node',
        targetName: `批量导入 ${summary.total} 条`,
        status: summary.failed > 0 ? 'info' : 'success',
        detail: `新增 ${summary.created}，更新 ${summary.updated}，失败 ${summary.failed}${autoProbe ? '（已自动探测）' : ''}`,
        ip: clientIp(req),
      });
      hub.broadcast('nodes');
      hub.broadcast('overview');
      res.json(summary);
    }),
  );

  api.post(
    '/nodes/discover',
    asyncHandler(async (req, res) => {
      const body = bodyObj(req);
      const frpsNodeId = String(body.frpsNodeId || '').trim();
      const raw = getNodeOr404(db, frpsNodeId);
      if (raw.kind !== 'frps') throw new HttpError(400, '只能从 frps 服务端节点发现客户端');
      const frpsDto = getNodeDto(db, frpsNodeId)!;
      // 默认不再使用 clientIP 模板：未显式传 addressTemplate 时按 frps 上的管理隧道自动推导直连地址
      const addressTemplate = typeof body.addressTemplate === 'string' && body.addressTemplate.trim()
        ? body.addressTemplate.trim()
        : undefined;
      const webServerPort = Math.min(65535, Math.max(1, Number(body.webServerPort) || 7400));
      const frpsHostOverride = String(body.frpsHostOverride ?? body.frpsHost ?? '').trim();

      // 触发一次采集更新缓存（失败时 monitor 保留旧快照并回写错误状态）
      await monitor.refreshNode(frpsNodeId, { broadcast: false }).catch(() => undefined);
      const state = getNodeStateRow(db, frpsNodeId);
      const clients = jsonParse<ClientInfoDto[]>(state?.clients_json, []);
      const proxies = jsonParse<ProxyDto[]>(state?.proxies_json, []);
      const serverInfo = state?.server_info_json
        ? jsonParse<Record<string, unknown> | null>(state.server_info_json, null)
        : null;
      const allNodes = listNodeDtos(db);
      const frpcNodes = allNodes.filter((n) => n.kind === 'frpc');

      const managedProxies = Object.fromEntries(
        frpcNodes.map((n) => [n.id, jsonParse<ProxyDto[]>(getNodeStateRow(db, n.id)?.proxies_json, [])]),
      );
      const prepared = clients.map((c, idx) => {
        const matchedProxies = matchClientProxies(proxies, c);
        const admin = resolveFrpcAdminEndpoint({
          client: c,
          matchedProxies,
          frpsEndpoint: frpsDto.endpoint,
          frpsServerAddr: frpsDto.serverAddr,
          frpsHostOverride,
          serverInfo,
          webServerPort,
          addressTemplate,
        });
        return { idx, c, matchedProxies, admin };
      });
      const crossMatched = resolveExclusiveCrossMatches(
        frpcNodes,
        prepared.map(({ idx, c, matchedProxies, admin }) => ({
          key: String(idx),
          client: c,
          opts: {
            frpsId: frpsNodeId,
            clusterId: frpsDto.clusterId,
            candidateEndpoints: [...admin.adminCandidates.map((x) => x.endpoint), ...(admin.lanEndpoint ? [admin.lanEndpoint] : [])],
            matchedProxies,
            managedProxies,
            frpsProxies: proxies,
            frpsHosts: [frpsDto.serverAddr, frpsDto.endpoint, admin.frpsHost, serverInfo?.serverAddr, serverInfo?.server_addr].filter(Boolean) as string[],
          },
        })),
      );
      const out: DiscoveredClient[] = prepared.map(({ idx, c, matchedProxies, admin }) => {
        const managed = crossMatched[String(idx)] || null;
        const remotePorts = Array.from(new Set(matchedProxies.map((p) => toNumber(p.remotePort, 0)).filter((p) => p > 0))).slice(0, 20);

        return {
          client: { ...c, managedNodeId: managed?.id, managedNodeName: managed?.name },
          suggestedEndpoint: admin.suggestedEndpoint,
          lanEndpoint: admin.lanEndpoint,
          endpointSource: admin.endpointSource,
          viaFrps: admin.viaFrps,
          directlyAdoptable: admin.directlyAdoptable,
          usesClientIP: admin.usesClientIP,
          adoptNote: admin.adoptNote,
          adminCandidates: admin.adminCandidates,
          proxyCount: matchedProxies.length,
          remotePorts,
          managedNodeId: managed?.id,
          managedNodeName: managed?.name,
        };
      });

      res.json({
        clients: out,
        frpsHost: resolveFrpsDialHost({
          frpsEndpoint: frpsDto.endpoint,
          frpsServerAddr: frpsDto.serverAddr,
          frpsHostOverride,
        }),
        webServerPort,
      });
    }),
  );

  api.post(
    '/nodes/auto-adopt',
    asyncHandler(async (req, res) => {
      const body = bodyObj(req);
      const frpsNodeId = String(body.frpsNodeId || '').trim();
      const webServerPort = Math.min(65535, Math.max(1, Number(body.webServerPort) || 7400));
      const username = String(body.username ?? '').trim();
      const password = String(body.password ?? '');
      const timeoutRaw = Number(body.timeoutMs);
      const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? Math.min(30000, Math.max(500, timeoutRaw)) : 4000;
      const extraTags = parseTags(body.tags);
      const frpsNodes = frpsNodeId
        ? (() => {
            const raw = getNodeOr404(db, frpsNodeId);
            if (raw.kind !== 'frps') throw new HttpError(400, '只能从 frps 服务端节点发现客户端');
            return [getNodeDto(db, frpsNodeId)!];
          })()
        : listNodeDtos(db).filter((n) => n.kind === 'frps');

      const items: Array<Record<string, unknown>> = [];
      let adoptedCount = 0;

      for (const f of frpsNodes) {
        await monitor.refreshNode(f.id, { broadcast: false }).catch(() => undefined);
        const state = getNodeStateRow(db, f.id);
        const clients = jsonParse<ClientInfoDto[]>(state?.clients_json, []);
        const proxies = jsonParse<ProxyDto[]>(state?.proxies_json, []);
        const serverInfo = state?.server_info_json
          ? jsonParse<Record<string, unknown> | null>(state.server_info_json, null)
          : null;
        const allNodes = listNodeDtos(db);
        const frpcNodes = allNodes.filter((n) => n.kind === 'frpc');
        const managedProxies = Object.fromEntries(
          frpcNodes.map((n) => [n.id, jsonParse<ProxyDto[]>(getNodeStateRow(db, n.id)?.proxies_json, [])]),
        );
        const prepared = clients.map((c, idx) => {
          const matchedProxies = matchClientProxies(proxies, c);
          const admin = resolveFrpcAdminEndpoint({
            client: c,
            matchedProxies,
            frpsEndpoint: f.endpoint,
            frpsServerAddr: f.serverAddr,
            serverInfo,
            webServerPort,
          });
          return { idx, c, matchedProxies, admin };
        });
        const crossMatched = resolveExclusiveCrossMatches(
          frpcNodes,
          prepared.map(({ idx, c, matchedProxies, admin }) => ({
            key: String(idx),
            client: c,
            opts: {
              frpsId: f.id,
              clusterId: f.clusterId,
              candidateEndpoints: [
                ...admin.adminCandidates.map((x) => x.endpoint),
                ...(admin.lanEndpoint ? [admin.lanEndpoint] : []),
              ],
              matchedProxies,
              managedProxies,
              frpsProxies: proxies,
              frpsHosts: [f.serverAddr, f.endpoint, admin.frpsHost, serverInfo?.serverAddr, serverInfo?.server_addr].filter(Boolean) as string[],
            },
          })),
        );
        const bindPort = Number(serverInfo?.bindPort ?? serverInfo?.bind_port) || f.serverPort || 7000;
        const fallbackServerAddr = String(f.serverAddr || '').trim() || hostnameOfEndpoint(f.endpoint) || '127.0.0.1';

        for (const { idx, c, admin } of prepared) {
          if (crossMatched[String(idx)]) continue;
          const baseItem: Record<string, unknown> = {
            clientId: c.clientID || '',
            hostname: c.hostname || '',
            clientIP: c.clientIP || '',
          };
          if (!c.online) {
            items.push({
              ...baseItem,
              status: 'offline',
              message: '客户端当前离线，跳过自动纳管',
              attempts: [],
            });
            continue;
          }

          const candidates: Array<{ endpoint: string; source: string; tlsSkipVerify?: boolean }> = [];
          if (admin.lanEndpoint) {
            candidates.push({ endpoint: admin.lanEndpoint, source: 'frpc-lan' });
          }
          for (const cand of admin.adminCandidates) {
            if (cand.endpoint && !candidates.some((x) => x.endpoint === cand.endpoint)) {
              candidates.push({
                endpoint: cand.endpoint,
                source: cand.source,
                ...(cand.tlsSkipVerify !== undefined ? { tlsSkipVerify: cand.tlsSkipVerify } : {}),
              });
            }
          }
          if (admin.suggestedEndpoint && !candidates.some((x) => x.endpoint === admin.suggestedEndpoint)) {
            candidates.push({ endpoint: admin.suggestedEndpoint, source: admin.endpointSource });
          }

          const attempts: Array<Record<string, unknown>> = [];
          let adopted: { endpoint: string; source: string; tlsSkipVerify: boolean; nodeId: string; latencyMs: number | null } | null = null;
          for (const cand of candidates) {
            let probeOk = false;
            let message = '';
            let latencyMs: number | null = null;
            let tlsSkipVerify = Boolean(cand.tlsSkipVerify);
            try {
              const conn = buildConnInputForTest(db, {
                kind: 'frpc',
                name: c.clientID || c.hostname || `frpc-${c.key}`,
                endpoint: cand.endpoint,
                username,
                password,
                tlsSkipVerify,
                timeoutMs,
              });
              if (cand.endpoint.startsWith('https://')) tlsSkipVerify = Boolean(conn.tlsSkipVerify);
              const r = await testConnectionForNode(db, conn);
              probeOk = Boolean(r.ok);
              message = r.message || (probeOk ? '探测成功' : '探测失败');
              latencyMs = r.latencyMs ?? null;
              if (!probeOk) {
                attempts.push({ endpoint: cand.endpoint, source: cand.source, ok: false, message, latencyMs });
                continue;
              }
              attempts.push({ endpoint: cand.endpoint, source: cand.source, ok: true, message, latencyMs });

              const nameSource = c.clientID || c.hostname || `frpc-${c.key}`;
              const nodeName = String(nameSource).trim().replace(/[^\w\-一-龥]+/g, '-').replace(/^-+|-+$/g, '') || `frpc-${c.key}`;
              const existing = getSql<any>(db, 'SELECT id FROM nodes WHERE endpoint = ? AND kind = ?', conn.endpoint, 'frpc');
              if (existing) {
                adopted = { endpoint: conn.endpoint, source: cand.source, tlsSkipVerify, nodeId: existing.id, latencyMs };
                break;
              }
              const tags = Array.from(new Set([
                '自动拓扑',
                cand.source === 'frpc-lan' ? '局域网直连' : 'frps直连',
                ...extraTags,
              ]));
              const created = insertNodeRecord(db, {
                kind: 'frpc',
                name: nodeName,
                endpoint: conn.endpoint,
                clusterId: f.clusterId,
                username,
                password,
                tlsSkipVerify,
                timeoutMs,
                serverAddr: fallbackServerAddr,
                serverPort: bindPort,
                clientId: c.clientID || '',
                upstreamNodeId: f.id,
                tags,
              });
              adopted = { endpoint: conn.endpoint, source: cand.source, tlsSkipVerify, nodeId: created.id, latencyMs };
              await monitor.refreshNode(created.id, { broadcast: false }).catch(() => undefined);
              break;
            } catch (err) {
              const msg = errorMessage(err);
              attempts.push({ endpoint: cand.endpoint, source: cand.source, ok: false, message: msg, latencyMs });
            }
          }

          if (adopted) {
            adoptedCount++;
            items.push({
              ...baseItem,
              status: 'adopted',
              endpoint: adopted.endpoint,
              source: adopted.source,
              nodeId: adopted.nodeId,
              latencyMs: adopted.latencyMs,
              message: adopted.source === 'frpc-lan'
                ? `局域网地址 ${adopted.endpoint} 可达，已自动纳管`
                : `管理地址 ${adopted.endpoint} 可达，已自动纳管`,
              attempts,
            });
          } else {
            items.push({
              ...baseItem,
              status: 'unreachable',
              message: candidates.length === 0
                ? '未找到可用的局域网地址或 frps 管理隧道'
                : '所有候选管理地址均不可达',
              attempts,
            });
          }
        }
      }

      const result = {
        ok: true,
        total: items.length,
        adopted: adoptedCount,
        unreachable: items.filter((x) => x.status === 'unreachable').length,
        failed: items.filter((x) => x.status === 'failed').length,
        items,
      };
      if (adoptedCount > 0) {
        writeAudit(db, {
          userId: req.authUser?.id,
          username: req.authUser!.username,
          action: 'node.autoAdopt',
          resourceType: 'node',
          targetName: `自动纳管 ${adoptedCount} 个客户端`,
          status: 'success',
          detail: `探测 ${items.length} 个未纳管客户端，成功纳管 ${adoptedCount} 个（优先尝试 frpc 局域网地址）`,
          ip: clientIp(req),
        });
        hub.broadcast('nodes');
        hub.broadcast('overview');
      }
      res.json(result);
    }),
  );

  api.post(
    '/nodes/deploy/plan',
    asyncHandler((req, res) => {
      const raw = bodyObj(req);
      try {
        const params = resolveSshDeployParams(enrichSshDeployBody(db, raw));
        res.json(buildDeployPlan(params));
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(400, errorMessage(err));
      }
    }),
  );

  api.post(
    '/nodes/deploy',
    asyncHandler(async (req, res) => {
      const raw = bodyObj(req);
      let params: ResolvedSshDeployParams;
      try {
        params = resolveSshDeployParams(enrichSshDeployBody(db, raw));
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(400, errorMessage(err));
      }

      const sshOpts: SshConnectOptions = {
        host: params.sshHost,
        port: params.sshPort,
        username: params.sshUser,
        password: params.sshAuthType === 'password' ? params.sshPassword : undefined,
        privateKey: params.sshAuthType === 'key' ? params.sshPrivateKey : undefined,
      };

      const outcome = await executeSshDeploy(params, sshOpts);
      const steps: SshDeployStepResult[] = [...outcome.steps];
      const result: SshDeployResult = {
        ok: outcome.ok,
        message: outcome.message,
        kind: params.kind,
        version: params.version,
        arch: outcome.arch,
        os: outcome.os,
        machine: outcome.machine,
        binaryPath: params.binaryPath,
        configPath: params.configPath,
        serviceName: params.serviceName,
        downloadUrl: outcome.downloadUrl,
        webServerPort: params.webServerPort,
        webServerUser: params.webServerUser,
        endpoint: params.endpoint,
        generatedWebServerPassword: params.webServerPasswordGenerated ? params.webServerPassword : undefined,
        steps,
        output: outcome.output,
      };

      const auditBase = {
        userId: req.authUser?.id,
        username: req.authUser!.username,
        action: 'node.deploy',
        resourceType: 'node',
        targetName: params.name,
        ip: clientIp(req),
      };

      if (!outcome.ok) {
        writeAudit(db, {
          ...auditBase,
          status: 'failed',
          detail: `SSH 部署 ${params.kind} v${params.version} 到 ${params.sshUser}@${params.sshHost}:${params.sshPort} 失败：${outcome.message}`.slice(0, 500),
        });
        res.json(result);
        return;
      }

      let nodeId: string | null = null;
      if (params.autoAdopt) {
        try {
          const existing = getSql<any>(db, 'SELECT * FROM nodes WHERE endpoint = ? AND kind = ?', params.endpoint, params.kind);
          let clusterText = String(raw.clusterId ?? raw.group ?? '').trim();
          if (!clusterText) {
            const firstCluster = getSql<any>(db, 'SELECT id FROM clusters ORDER BY created_at ASC LIMIT 1');
            clusterText = String(firstCluster?.id || '').trim();
          }
          if (!clusterText) {
            clusterText = uuid();
            runSql(
              db,
              `INSERT INTO clusters (id, name, code, environment, region, description, color, tags_json, is_demo, created_at)
               VALUES (?, ?, '', '', '', '', ?, '[]', 0, ?)`,
              clusterText,
              '默认资源池',
              PALETTE[0],
              nowIso(),
            );
          }
          const nodeInput: NodeUpsertInput & Record<string, any> = {
            clusterId: clusterText,
            kind: params.kind,
            name: params.name,
            endpoint: params.endpoint,
            username: params.webServerUser,
            password: params.webServerPassword,
            tlsSkipVerify: params.tlsSkipVerify,
            timeoutMs: params.timeoutMs,
            serverAddr: params.serverAddr,
            serverPort: params.kind === 'frps' ? params.bindPort : params.serverPort,
            clientId: params.clientId,
            upstreamNodeId: params.kind === 'frpc' ? params.upstreamNodeId : null,
            tags: params.tags,
            sshEnabled: true,
            sshHost: params.sshHost,
            sshPort: params.sshPort,
            sshUser: params.sshUser,
            sshAuthType: params.sshAuthType,
            sshPassword: params.sshAuthType === 'password' ? params.sshPassword : undefined,
            sshPrivateKey: params.sshAuthType === 'key' ? params.sshPrivateKey : undefined,
            configPath: params.configPath,
            serviceName: params.serviceName,
            useSudo: params.useSudo,
          };
          if (existing) {
            updateNodeRecord(db, existing, nodeInput);
            nodeId = existing.id;
            result.adopted = 'updated';
          } else {
            const created = insertNodeRecord(db, nodeInput);
            nodeId = created.id;
            result.adopted = 'created';
          }
          steps.push({
            id: 'adopt',
            label: '纳入面板管理',
            status: 'ok',
            message: `${result.adopted === 'updated' ? '已更新' : '已接入'}节点 ${params.name}（${params.endpoint}）`,
          });
        } catch (err) {
          const msg = errorMessage(err);
          steps.push({ id: 'adopt', label: '纳入面板管理', status: 'failed', message: msg });
          result.ok = false;
          result.message = `${outcome.message}，但自动纳管失败：${msg}`;
        }
      } else {
        steps.push({ id: 'adopt', label: '纳入面板管理', status: 'skipped', message: '已关闭自动纳管' });
      }

      if (nodeId) {
        let probeOk = false;
        let probeMessage = '';
        let latency: number | null = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1000));
          try {
            const r = await monitor.refreshNode(nodeId, { broadcast: false });
            probeOk = Boolean(r.ok);
            probeMessage = String(r.message || '');
            latency = r.node?.latencyMs ?? null;
          } catch (err) {
            probeOk = false;
            probeMessage = errorMessage(err);
            latency = null;
          }
          if (probeOk) break;
        }
        result.probe = { ok: probeOk, message: probeMessage, latencyMs: latency };
        result.node = getNodeDto(db, nodeId) || undefined;
        steps.push({
          id: 'probe',
          label: '探测管理接口',
          status: probeOk ? 'ok' : 'failed',
          message: probeOk
            ? `管理接口可达${latency !== null ? `，延迟 ${latency} ms` : ''}`
            : `服务已启动，但管理接口暂不可达：${probeMessage || '连接失败'}（请检查防火墙或 endpoint 地址）`,
        });
        result.message = probeOk
          ? `${outcome.message}，已${result.adopted === 'updated' ? '更新' : '纳入'}面板管理`
          : `${outcome.message}，节点已纳管；管理接口探测未通过：${probeMessage || '连接失败'}（请检查防火墙或 endpoint）`;
        hub.broadcast('nodes');
        hub.broadcast('overview');
        hub.broadcast('topology');
      }

      writeAudit(db, {
        ...auditBase,
        resourceId: nodeId || undefined,
        status: result.ok ? 'success' : 'failed',
        detail: `SSH 部署 ${params.kind} v${params.version} 到 ${params.sshUser}@${params.sshHost}:${params.sshPort}（${params.binaryPath}，${params.configPath}，服务 ${params.serviceName}）${nodeId ? `，已${result.adopted === 'updated' ? '更新' : '接入'}面板节点` : ''}`,
      });
      res.json(result);
    }),
  );

  api.post(
    '/nodes',
    asyncHandler((req, res) => {
      const body = bodyObj(req);
      const input = { ...body, tags: parseTags(body.tags) } as NodeUpsertInput & Record<string, any>;
      const { id } = insertNodeRecord(db, input);
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'node.create', resourceType: 'node', resourceId: id, targetName: input.name, detail: `接入 ${input.kind} 节点 ${input.endpoint}`, ip: clientIp(req) });
      hub.broadcast('nodes');
      hub.broadcast('overview');
      if (startMonitor) {
        setTimeout(() => {
          void monitor.refreshNode(id, { broadcast: true }).catch(() => {});
        }, 30).unref?.();
      }
      res.status(201).json(getNodeDto(db, id));
    }),
  );

  api.get(
    '/nodes/:id',
    asyncHandler(async (req, res) => {
      const raw = getNodeOr404(db, req.params.id);
      // 实时采集并写缓存；离线/失败时 monitor 保留旧快照并返回 HTTP 200
      await monitor.refreshNode(req.params.id, { broadcast: false }).catch(() => undefined);
      const node = getNodeDto(db, req.params.id)!;
      const s = getNodeStateRow(db, req.params.id);
      const serverInfo = s?.server_info_json ? jsonParse<Record<string, unknown> | null>(s.server_info_json, null) : null;
      const rawClients = jsonParse<ClientInfoDto[]>(s?.clients_json, []);
      let enrichedClients = rawClients;
      if (node.kind === 'frps') {
        const proxies = jsonParse<ProxyDto[]>(s?.proxies_json, []);
        const frpcNodes = listNodeDtos(db).filter((n) => n.kind === 'frpc');
        const managedProxies = Object.fromEntries(
          frpcNodes.map((n) => [n.id, jsonParse<ProxyDto[]>(getNodeStateRow(db, n.id)?.proxies_json, [])]),
        );
        const prepared = rawClients.map((c, idx) => {
          const matchedProxies = matchClientProxies(proxies, c);
          const admin = resolveFrpcAdminEndpoint({
            client: c,
            matchedProxies,
            frpsEndpoint: node.endpoint,
            frpsServerAddr: node.serverAddr,
            serverInfo,
            webServerPort: 7400,
          });
          return { idx, c, matchedProxies, admin };
        });
        const crossMatched = resolveExclusiveCrossMatches(
          frpcNodes,
          prepared.map(({ idx, c, matchedProxies, admin }) => ({
            key: String(idx),
            client: c,
            opts: {
              frpsId: node.id,
              clusterId: node.clusterId,
              candidateEndpoints: [...admin.adminCandidates.map((x) => x.endpoint), ...(admin.lanEndpoint ? [admin.lanEndpoint] : [])],
              matchedProxies,
              managedProxies,
              frpsProxies: proxies,
              frpsHosts: [node.serverAddr, node.endpoint, admin.frpsHost, serverInfo?.serverAddr, serverInfo?.server_addr].filter(Boolean) as string[],
            },
          })),
        );
        enrichedClients = prepared.map(({ idx, c, admin }) => {
          const managed = crossMatched[String(idx)] || null;
          return {
            ...c,
            managedNodeId: managed?.id,
            managedNodeName: managed?.name,
            suggestedEndpoint: admin.suggestedEndpoint,
            lanEndpoint: admin.lanEndpoint,
            viaFrps: admin.viaFrps,
            adoptNote: admin.adoptNote,
            adminCandidates: admin.adminCandidates,
          };
        });
      }
      const detail = {
        node,
        serverInfo,
        proxies: jsonParse<ProxyDto[]>(s?.proxies_json, []),
        visitors: jsonParse<VisitorDto[]>(s?.visitors_json || '[]', []),
        clients: enrichedClients,
        storeProxies: jsonParse<Record<string, unknown>[]>(s?.store_proxies_json, []),
        capabilities: node.capabilities,
        configAvailable: Boolean(node.kind === 'frpc' || node.sshEnabled || node.isDemo),
        checkedAt: s?.checked_at || node.checkedAt || nowIso(),
      };
      void raw;
      res.json(detail);
    }),
  );

  api.patch(
    '/nodes/:id',
    asyncHandler((req, res) => {
      const raw = getNodeOr404(db, req.params.id);
      updateNodeRecord(db, raw, bodyObj(req));
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'node.update', resourceType: 'node', resourceId: raw.id, targetName: String(bodyObj(req).name || raw.name), detail: '更新节点连接/托管配置', ip: clientIp(req) });
      hub.broadcast('nodes');
      hub.broadcast('overview');
      res.json(getNodeDto(db, raw.id));
    }),
  );

  api.delete(
    '/nodes/:id',
    asyncHandler((req, res) => {
      const raw = getNodeOr404(db, req.params.id);
      runSql(db, 'DELETE FROM nodes WHERE id = ?', raw.id);
      runSql(db, 'DELETE FROM node_states WHERE node_id = ?', raw.id);
      runSql(db, 'DELETE FROM metric_samples WHERE node_id = ?', raw.id);
      runSql(db, "DELETE FROM alerts WHERE node_id = ? AND status != 'resolved'", raw.id);
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'node.delete', resourceType: 'node', resourceId: raw.id, targetName: raw.name, detail: `移除节点 ${raw.endpoint}`, ip: clientIp(req) });
      hub.broadcast('nodes');
      hub.broadcast('alerts');
      hub.broadcast('overview');
      res.json({ ok: true });
    }),
  );

  api.post(
    '/nodes/:id/probe',
    asyncHandler(async (req, res) => {
      getNodeOr404(db, req.params.id);
      const r = await monitor.refreshNode(req.params.id, { broadcast: true });
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'node.probe', resourceType: 'node', resourceId: r.node.id, targetName: r.node.name, status: r.ok ? 'success' : 'failed', detail: r.message, ip: clientIp(req) });
      res.json({ node: r.node, ok: r.ok, message: r.message });
    }),
  );

  api.get('/nodes/:id/metrics', (req, res) => {
    getNodeOr404(db, req.params.id);
    const hours = Math.min(720, Math.max(0.2, Number(qstr(req.query.hours) || 24) || 24));
    const since = new Date(Date.now() - hours * 3600_000).toISOString();
    const rows = allSql<any>(db, 'SELECT * FROM metric_samples WHERE node_id = ? AND ts >= ? ORDER BY ts ASC, id ASC LIMIT 2000', req.params.id, since);
    const points: MetricPoint[] = rows.map((r) => ({
      ts: r.ts,
      trafficIn: Number(r.traffic_in || 0),
      trafficOut: Number(r.traffic_out || 0),
      rateIn: Number(r.rate_in || 0),
      rateOut: Number(r.rate_out || 0),
      curConns: Number(r.cur_conns || 0),
      clientCount: Number(r.client_count || 0),
      proxyOnline: Number(r.proxy_online || 0),
      proxyTotal: Number(r.proxy_total || 0),
    }));
    res.json(points);
  });

  api.get(
    '/nodes/:id/config',
    asyncHandler(async (req, res) => {
      const raw = getNodeOr404(db, req.params.id);
      const conn = rowToConnInput(db, raw);
      const result = await readNodeConfigService(db, conn);
      res.json(result);
    }),
  );

  api.put(
    '/nodes/:id/config',
    asyncHandler(async (req, res) => {
      const raw = getNodeOr404(db, req.params.id);
      const body = bodyObj(req);
      const content = typeof req.body === 'string' ? req.body : String(body.content ?? '');
      const opts: Record<string, any> = { note: String(body.note || 'Web 面板保存配置'), auditUser: { userId: req.authUser?.id || null, username: req.authUser!.username, ip: clientIp(req) } };
      if (body.reload !== undefined) opts.reload = Boolean(body.reload);
      if (body.restart !== undefined) opts.restart = Boolean(body.restart);
      const result = await writeNodeConfigService(db, rowToConnInput(db, raw), content, opts);
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'config.write', resourceType: 'node', resourceId: raw.id, targetName: raw.name, detail: result.message, ip: clientIp(req) });
      hub.broadcast('nodes');
      res.json({ ok: true, message: result.message, backupId: result.backupId });
    }),
  );

  api.get('/nodes/:id/config/backups', (req, res) => {
    getNodeOr404(db, req.params.id);
    const rows = allSql<any>(db, 'SELECT * FROM config_backups WHERE node_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 100', req.params.id);
    res.json(rows.map(rowToBackupDto));
  });

  api.post(
    '/nodes/:id/config/restore',
    asyncHandler(async (req, res) => {
      const raw = getNodeOr404(db, req.params.id);
      const body = bodyObj(req);
      const backup = getSql<any>(db, 'SELECT * FROM config_backups WHERE id = ?', String(body.backupId || ''));
      if (!backup) throw new HttpError(404, '指定的配置备份不存在');
      if (backup.node_id !== raw.id) throw new HttpError(400, '该备份记录不属于当前节点');
      const resWrite = await writeNodeConfigService(db, rowToConnInput(db, raw), String(backup.content || ''), {
        reload: body.reload !== undefined ? Boolean(body.reload) : raw.kind === 'frpc',
        restart: body.restart !== undefined ? Boolean(body.restart) : raw.kind === 'frps',
        note: `回滚自备份 ${backup.id.slice(0, 8)}`,
      });
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'config.restore', resourceType: 'node', resourceId: raw.id, targetName: raw.name, detail: `从备份 ${backup.id} 回滚：${resWrite.message}`, ip: clientIp(req) });
      hub.broadcast('nodes');
      res.json({ ok: true, message: resWrite.message, backupId: resWrite.backupId });
    }),
  );

  api.get(
    '/nodes/:id/store/proxies',
    asyncHandler(async (req, res) => {
      const raw = getNodeOr404(db, req.params.id);
      const result = await getStoreProxiesService(db, rowToConnInput(db, raw));
      res.json(result);
    }),
  );

  api.post(
    '/nodes/:id/store/proxies',
    asyncHandler(async (req, res) => {
      const raw = getNodeOr404(db, req.params.id);
      const proxy = bodyObj(req).proxy;
      if (!proxy || typeof proxy !== 'object') throw new HttpError(400, '请求体必须包含 proxy 对象');
      const created = await createStoreProxyService(db, rowToConnInput(db, raw), proxy as Record<string, unknown>);
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'proxy.store.create', resourceType: 'node', resourceId: raw.id, targetName: raw.name, detail: `新增 Store 代理 ${(proxy as any).name || ''}`, ip: clientIp(req) });
      hub.broadcast('nodes');
      res.json({ ok: true, proxy: created });
    }),
  );

  api.put(
    '/nodes/:id/store/proxies/:name',
    asyncHandler(async (req, res) => {
      const raw = getNodeOr404(db, req.params.id);
      const proxy = bodyObj(req).proxy;
      if (!proxy || typeof proxy !== 'object') throw new HttpError(400, '请求体必须包含 proxy 对象');
      const updated = await updateStoreProxyService(db, rowToConnInput(db, raw), req.params.name, proxy as Record<string, unknown>);
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'proxy.store.update', resourceType: 'node', resourceId: raw.id, targetName: raw.name, detail: `更新 Store 代理 ${req.params.name}`, ip: clientIp(req) });
      hub.broadcast('nodes');
      res.json({ ok: true, proxy: updated });
    }),
  );

  api.delete(
    '/nodes/:id/store/proxies/:name',
    asyncHandler(async (req, res) => {
      const raw = getNodeOr404(db, req.params.id);
      await deleteStoreProxyService(db, rowToConnInput(db, raw), req.params.name);
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'proxy.store.delete', resourceType: 'node', resourceId: raw.id, targetName: raw.name, detail: `删除 Store 代理 ${req.params.name}`, ip: clientIp(req) });
      hub.broadcast('nodes');
      res.json({ ok: true });
    }),
  );

  // ---------- Store Visitor 动态管理（frpc /api/store/visitors） ----------
  api.get(
    '/nodes/:id/store/visitors',
    asyncHandler(async (req, res) => {
      const raw = getNodeOr404(db, req.params.id);
      const result = await getStoreVisitorsService(db, rowToConnInput(db, raw));
      res.json(result);
    }),
  );

  api.post(
    '/nodes/:id/store/visitors',
    asyncHandler(async (req, res) => {
      const raw = getNodeOr404(db, req.params.id);
      const body = bodyObj(req);
      const visitor = body.visitor && typeof body.visitor === 'object' ? body.visitor : body;
      const created = await createStoreVisitorService(db, rowToConnInput(db, raw), visitor as Record<string, unknown>);
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'visitor.store.create', resourceType: 'node', resourceId: raw.id, targetName: raw.name, detail: `新增 Store Visitor ${String(created.name || '')} (${String(created.type || '')} -> ${String((visitor as any).serverName || (visitor as any)[String(created.type || '')]?.serverName || '')})`, ip: clientIp(req) });
      hub.broadcast('nodes');
      hub.broadcast('topology');
      res.json({ ok: true, visitor: created });
    }),
  );

  api.put(
    '/nodes/:id/store/visitors/:name',
    asyncHandler(async (req, res) => {
      const raw = getNodeOr404(db, req.params.id);
      const body = bodyObj(req);
      const visitor = body.visitor && typeof body.visitor === 'object' ? body.visitor : body;
      const updated = await updateStoreVisitorService(db, rowToConnInput(db, raw), req.params.name, visitor as Record<string, unknown>);
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'visitor.store.update', resourceType: 'node', resourceId: raw.id, targetName: raw.name, detail: `更新 Store Visitor ${req.params.name}`, ip: clientIp(req) });
      hub.broadcast('nodes');
      hub.broadcast('topology');
      res.json({ ok: true, visitor: updated });
    }),
  );

  api.delete(
    '/nodes/:id/store/visitors/:name',
    asyncHandler(async (req, res) => {
      const raw = getNodeOr404(db, req.params.id);
      await deleteStoreVisitorService(db, rowToConnInput(db, raw), req.params.name);
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'visitor.store.delete', resourceType: 'node', resourceId: raw.id, targetName: raw.name, detail: `删除 Store Visitor ${req.params.name}`, ip: clientIp(req) });
      hub.broadcast('nodes');
      hub.broadcast('topology');
      res.json({ ok: true });
    }),
  );

  // ---------- 配置文件（frpc.toml）结构化 Visitor / 代理管理（不依赖 Store） ----------
  api.post(
    '/nodes/:id/config/visitors',
    asyncHandler(async (req, res) => {
      const raw = getNodeOr404(db, req.params.id);
      const body = bodyObj(req);
      const visitor = body.visitor && typeof body.visitor === 'object' ? body.visitor : body;
      const result = await mutateConfigListService(db, rowToConnInput(db, raw), 'visitors', 'upsert', visitor as Record<string, unknown>, {
        reload: body.reload !== undefined ? Boolean(body.reload) : true,
        restart: Boolean(body.restart),
      });
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'visitor.config.upsert', resourceType: 'node', resourceId: raw.id, targetName: raw.name, detail: `配置文件写入 Visitor ${String(visitor.name || '')}`, ip: clientIp(req) });
      hub.broadcast('nodes');
      hub.broadcast('topology');
      res.json({ ok: true, message: result.message, backupId: result.backupId, visitor: result.item });
    }),
  );

  api.delete(
    '/nodes/:id/config/visitors/:name',
    asyncHandler(async (req, res) => {
      const raw = getNodeOr404(db, req.params.id);
      const reload = req.query.reload !== 'false';
      const result = await mutateConfigListService(db, rowToConnInput(db, raw), 'visitors', 'delete', { name: req.params.name }, { reload });
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'visitor.config.delete', resourceType: 'node', resourceId: raw.id, targetName: raw.name, detail: `配置文件删除 Visitor ${req.params.name}`, ip: clientIp(req) });
      hub.broadcast('nodes');
      hub.broadcast('topology');
      res.json(result);
    }),
  );

  api.post(
    '/nodes/:id/config/proxies',
    asyncHandler(async (req, res) => {
      const raw = getNodeOr404(db, req.params.id);
      const body = bodyObj(req);
      const proxy = body.proxy && typeof body.proxy === 'object' ? body.proxy : body;
      const result = await mutateConfigListService(db, rowToConnInput(db, raw), 'proxies', 'upsert', proxy as Record<string, unknown>, {
        reload: body.reload !== undefined ? Boolean(body.reload) : true,
        restart: Boolean(body.restart),
      });
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'proxy.config.upsert', resourceType: 'node', resourceId: raw.id, targetName: raw.name, detail: `配置文件写入代理 ${String(proxy.name || '')}`, ip: clientIp(req) });
      hub.broadcast('nodes');
      hub.broadcast('topology');
      res.json({ ok: true, message: result.message, backupId: result.backupId, proxy: result.item });
    }),
  );

  api.delete(
    '/nodes/:id/config/proxies/:name',
    asyncHandler(async (req, res) => {
      const raw = getNodeOr404(db, req.params.id);
      const reload = req.query.reload !== 'false';
      const result = await mutateConfigListService(db, rowToConnInput(db, raw), 'proxies', 'delete', { name: req.params.name }, { reload });
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'proxy.config.delete', resourceType: 'node', resourceId: raw.id, targetName: raw.name, detail: `配置文件删除代理 ${req.params.name}`, ip: clientIp(req) });
      hub.broadcast('nodes');
      hub.broadcast('topology');
      res.json(result);
    }),
  );

  api.post(
    '/nodes/:id/actions',
    asyncHandler(async (req, res) => {
      const raw = getNodeOr404(db, req.params.id);
      const body = bodyObj(req);
      const action = String(body.action || '') as 'reload' | 'stop' | 'restart' | 'clearOffline';
      if (!['reload', 'stop', 'restart', 'clearOffline'].includes(action)) {
        throw new HttpError(400, '不支持的节点动作（支持 reload / stop / restart / clearOffline）');
      }
      const result = await runNodeActionService(db, rowToConnInput(db, raw), action, body.params || {});
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: `node.${action}`, resourceType: 'node', resourceId: raw.id, targetName: raw.name, status: result.ok ? 'success' : 'failed', detail: result.message, ip: clientIp(req) });
      hub.broadcast('nodes');
      res.json(result);
    }),
  );

  // ---------- 批量作业 ----------
  api.get('/batch/actions', (_req, res) => {
    res.json(BATCH_ACTIONS);
  });

  api.post(
    '/batch/preflight',
    asyncHandler((req, res) => {
      const body = bodyObj(req) as BatchCreateInput;
      res.json(preflightBatch(body, db, req.authUser?.role || 'viewer'));
    }),
  );

  api.get('/batch/jobs', (req, res) => {
    const limit = Math.min(500, Math.max(1, Math.round(Number(qstr(req.query.limit) || 50) || 50)));
    const status = qstr(req.query.status);
    let rows: any[];
    if (status) {
      const statuses = status.split(',').map((s) => s.trim()).filter(Boolean);
      if (statuses.length) {
        const placeholders = statuses.map(() => '?').join(',');
        rows = allSql<any>(db, `SELECT * FROM batch_jobs WHERE status IN (${placeholders}) ORDER BY created_at DESC, rowid DESC LIMIT ?`, ...statuses, limit);
      } else {
        rows = allSql<any>(db, 'SELECT * FROM batch_jobs ORDER BY created_at DESC, rowid DESC LIMIT ?', limit);
      }
    } else {
      rows = allSql<any>(db, 'SELECT * FROM batch_jobs ORDER BY created_at DESC, rowid DESC LIMIT ?', limit);
    }
    res.json(rows.map(rowToJobDto));
  });

  api.post(
    '/batch/jobs',
    asyncHandler((req, res) => {
      const body = bodyObj(req) as BatchCreateInput;
      if (!body.action) throw new HttpError(400, '缺少批量动作 action');
      const job = batchRunner.startJob(body, req.authUser!.username, { userId: req.authUser?.id || null, ip: clientIp(req) });
      res.json({ job });
    }),
  );

  api.get('/batch/jobs/:id', (req, res) => {
    const job = getJobDto(db, req.params.id);
    if (!job) throw new HttpError(404, '批量任务不存在');
    const items = allSql<any>(db, 'SELECT * FROM batch_job_items WHERE job_id = ? ORDER BY rowid ASC', job.id).map(rowToJobItemDto);
    res.json({ job, items });
  });

  api.post(
    '/batch/jobs/:id/cancel',
    asyncHandler((req, res) => {
      const job = batchRunner.cancelJob(req.params.id, req.authUser?.username);
      res.json({ job });
    }),
  );

  api.post(
    '/batch/jobs/:id/retry',
    asyncHandler((req, res) => {
      const job = batchRunner.retryJob(req.params.id, req.authUser!.username, { userId: req.authUser?.id || null, ip: clientIp(req) });
      res.json({ job });
    }),
  );

  // ---------- 拓扑 ----------
  api.get('/topology', (_req, res) => {
    res.json(buildTopologyGraph(db));
  });

  // ---------- 审计 ----------
  api.get('/audit', (req, res) => {
    const limit = Math.min(1000, Math.max(1, Math.round(Number(qstr(req.query.limit) || 50) || 50)));
    const offset = Math.max(0, Math.round(Number(qstr(req.query.offset) || 0) || 0));
    const status = qstr(req.query.status);
    const action = qstr(req.query.action);
    const q = qstr(req.query.q);
    const where: string[] = [];
    const args: any[] = [];
    if (status) {
      where.push('status = ?');
      args.push(status);
    }
    if (action) {
      where.push('action LIKE ?');
      args.push(`%${action}%`);
    }
    if (q) {
      where.push('(detail LIKE ? OR target_name LIKE ? OR username LIKE ? OR action LIKE ?)');
      const like = `%${q}%`;
      args.push(like, like, like, like);
    }
    const cond = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number(getSql<any>(db, `SELECT COUNT(*) AS c FROM audit_logs ${cond}`, ...args)?.c || 0);
    const rows = allSql<any>(db, `SELECT * FROM audit_logs ${cond} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`, ...args, limit, offset);
    res.json({ items: rows.map(rowToAuditDto), total });
  });

  // ---------- 告警 ----------
  api.get('/alerts', (req, res) => {
    const status = qstr(req.query.status);
    let rows: any[];
    if (status) {
      rows = allSql<any>(db, 'SELECT * FROM alerts WHERE status = ? ORDER BY updated_at DESC LIMIT 200', status);
    } else {
      rows = allSql<any>(
        db,
        `SELECT * FROM alerts WHERE status IN ('active','acked')
         ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END,
           CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END,
           updated_at DESC LIMIT 200`,
      );
    }
    res.json(rows.map(rowToAlertDto));
  });

  api.post('/alerts/:id/ack', (req, res) => {
    const row = getSql<any>(db, 'SELECT * FROM alerts WHERE id = ?', req.params.id);
    if (!row) throw new HttpError(404, '告警不存在');
    runSql(db, "UPDATE alerts SET status = CASE WHEN status = 'resolved' THEN status ELSE 'acked' END, updated_at = ? WHERE id = ?", nowIso(), row.id);
    hub.broadcast('alerts');
    res.json(rowToAlertDto(getSql<any>(db, 'SELECT * FROM alerts WHERE id = ?', row.id)));
  });

  // ---------- 设置与演示沙箱 ----------
  api.get('/settings', (_req, res) => {
    res.json(getSettings(db));
  });

  api.put(
    '/settings',
    asyncHandler((req, res) => {
      const body = bodyObj(req);
      const partial: Record<string, any> = {};
      if (body.pollIntervalSec !== undefined) {
        const n = Number(body.pollIntervalSec);
        if (!Number.isFinite(n) || n < 5 || n > 300) throw new HttpError(400, '采集周期需在 5 ~ 300 秒之间');
        partial.pollIntervalSec = Math.round(n);
      }
      if (body.metricsRetentionHours !== undefined) {
        const n = Number(body.metricsRetentionHours);
        if (!Number.isFinite(n) || n < 1 || n > 720) throw new HttpError(400, '指标保留时长需在 1 ~ 720 小时之间');
        partial.metricsRetentionHours = Math.round(n);
      }
      if (body.allowSelfSigned !== undefined) partial.allowSelfSigned = Boolean(body.allowSelfSigned);
      if (body.demoEnabled !== undefined) partial.demoEnabled = Boolean(body.demoEnabled);
      const saved = saveSettings(db, partial);
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'settings.update', resourceType: 'settings', detail: Object.keys(partial).join(', '), ip: clientIp(req) });
      res.json(saved);
    }),
  );

  api.post(
    '/settings/demo/reset',
    asyncHandler((req, res) => {
      const result = resetDemoData(db, cfg);
      saveSettings(db, { demoEnabled: true });
      setSetting(db, 'demo_cleared', false);
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'demo.reset', resourceType: 'settings', detail: `重置演示沙箱：${result.nodes} 节点 / ${result.clusters} 分组`, ip: clientIp(req) });
      hub.broadcast('nodes');
      hub.broadcast('alerts');
      hub.broadcast('overview');
      res.json({ ok: true });
    }),
  );

  api.post(
    '/settings/demo/clear',
    asyncHandler((req, res) => {
      const result = clearDemoData(db);
      saveSettings(db, { demoEnabled: false });
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'demo.clear', resourceType: 'settings', detail: `移除全部演示节点（${result.removed} 个）`, ip: clientIp(req) });
      hub.broadcast('nodes');
      hub.broadcast('alerts');
      hub.broadcast('overview');
      res.json({ ok: true, removed: result.removed });
    }),
  );

  // ---------- 面板数据配置导入导出（JSON / YAML） ----------
  api.get('/panel-config/export', (req, res) => {
    const formatRaw = qstr(req.query.format).toLowerCase() || 'json';
    if (formatRaw !== 'json' && formatRaw !== 'yaml' && formatRaw !== 'yml') {
      throw new HttpError(400, '导出格式仅支持 json 或 yaml');
    }
    const format: PanelConfigFormat = formatRaw === 'json' ? 'json' : 'yaml';
    const secretsRaw = qstr(req.query.includeSecrets).toLowerCase();
    const includeSecrets = secretsRaw === 'true' || secretsRaw === '1';
    if (includeSecrets && req.authUser?.role !== 'admin') {
      throw new HttpError(403, '仅管理员可导出包含密码/SSH 凭据的配置');
    }
    const doc = serializePanelConfig(db, { includeSecrets });
    const content = formatPanelConfig(doc, format);
    const filename = panelConfigFilename(format);
    writeAudit(db, {
      userId: req.authUser?.id,
      username: req.authUser!.username,
      action: 'panel_config.export',
      resourceType: 'panel_config',
      targetName: filename,
      detail: `导出 ${format.toUpperCase()} 面板数据配置：${doc.clusters.length} 个分组 / ${doc.nodes.length} 个节点${includeSecrets ? '（含凭据明文）' : '（不含凭据）'}`,
      ip: clientIp(req),
    });
    res.setHeader('Content-Type', format === 'json' ? 'application/json; charset=utf-8' : 'application/yaml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(content);
  });

  api.post(
    '/panel-config/import',
    asyncHandler((req, res) => {
      const body = bodyObj(req);
      const dryRun = body.dryRun === true || body.dryRun === 'true';
      const includeSettings = body.includeSettings !== false;

      let parsed: { format: PanelConfigFormat; document: unknown };
      if (body.content !== undefined && body.content !== null && body.content !== '') {
        parsed = parsePanelConfigText(body.content, body.format, body.filename);
      } else if (body.document !== undefined || body.data !== undefined) {
        const formatRaw = String(body.format || 'json').trim().toLowerCase();
        if (formatRaw && formatRaw !== 'json' && formatRaw !== 'yaml' && formatRaw !== 'yml') {
          throw new HttpError(400, '导入格式仅支持 json 或 yaml');
        }
        parsed = { format: formatRaw === 'yaml' || formatRaw === 'yml' ? 'yaml' : 'json', document: body.document ?? body.data };
      } else {
        throw new HttpError(400, '请提供导入配置内容 content 或 document');
      }

      const envelope = normalizePanelConfigEnvelope(parsed.document);
      const result = applyPanelConfigImport(db, envelope, {
        format: parsed.format,
        role: req.authUser!.role,
        dryRun,
        includeSettings,
      });

      if (!dryRun) {
        const changedNodes = result.nodes.created + result.nodes.updated;
        const changedClusters = result.clusters.created + result.clusters.updated;
        const failed = result.nodes.failed + result.clusters.failed;
        writeAudit(db, {
          userId: req.authUser?.id,
          username: req.authUser!.username,
          action: 'panel_config.import',
          resourceType: 'panel_config',
          targetName: `导入面板数据配置（${parsed.format.toUpperCase()}）`,
          status: failed > 0 ? 'info' : 'success',
          detail: `分组 新增 ${result.clusters.created}/更新 ${result.clusters.updated}/失败 ${result.clusters.failed}；节点 新增 ${result.nodes.created}/更新 ${result.nodes.updated}/失败 ${result.nodes.failed}${result.settingsApplied ? '；已导入系统设置' : ''}`,
          ip: clientIp(req),
        });
        if (changedNodes > 0 || changedClusters > 0) hub.broadcast('nodes');
        if (changedNodes > 0 || changedClusters > 0 || result.settingsApplied) hub.broadcast('overview');
      }
      res.json(result);
    }),
  );

  // ---------- 用户管理（RBAC 中间件已强制 admin） ----------
  api.get('/users', (_req, res) => {
    const rows = allSql<any>(db, 'SELECT * FROM users ORDER BY created_at ASC, rowid ASC');
    res.json(rows.map(rowToUserDto));
  });

  api.post(
    '/users',
    asyncHandler((req, res) => {
      const body = bodyObj(req);
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      const role = String(body.role || 'viewer') as Role;
      if (!/^[a-zA-Z0-9_.-]{3,40}$/.test(username)) throw new HttpError(400, '用户名需为 3-40 位字母、数字、下划线、点或短横线');
      if (password.length < 8) throw new HttpError(400, '初始密码长度至少 8 位');
      if (!VALID_ROLES.includes(role)) throw new HttpError(400, '角色必须为 admin / operator / viewer');
      if (getSql(db, 'SELECT id FROM users WHERE username = ?', username)) throw new HttpError(409, '用户名已存在');
      const id = uuid();
      runSql(
        db,
        'INSERT INTO users (id, username, password_hash, display_name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        id,
        username,
        hashPassword(password),
        String(body.displayName || username).trim() || username,
        role,
        nowIso(),
      );
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'user.create', resourceType: 'user', resourceId: id, targetName: username, detail: `创建用户，角色 ${role}`, ip: clientIp(req) });
      res.json(rowToUserDto(getSql(db, 'SELECT * FROM users WHERE id = ?', id)));
    }),
  );

  api.patch(
    '/users/:id',
    asyncHandler((req, res) => {
      const row = getSql<any>(db, 'SELECT * FROM users WHERE id = ?', req.params.id);
      if (!row) throw new HttpError(404, '用户不存在');
      const body = bodyObj(req);
      let role: Role = row.role;
      if (body.role !== undefined) {
        if (!VALID_ROLES.includes(body.role)) throw new HttpError(400, '角色必须为 admin / operator / viewer');
        role = body.role;
      }
      if (row.role === 'admin' && role !== 'admin') {
        const admins = Number(getSql<any>(db, "SELECT COUNT(*) AS c FROM users WHERE role = 'admin'")?.c || 0);
        if (admins <= 1) throw new HttpError(400, '系统至少需要保留一个管理员账号');
      }
      const displayName = body.displayName !== undefined ? String(body.displayName).trim() || row.display_name : row.display_name;
      let hash = row.password_hash;
      let passwordChanged = false;
      if (body.password !== undefined && body.password !== '') {
        const pwd = String(body.password);
        if (pwd.length < 8) throw new HttpError(400, '密码长度至少 8 位');
        hash = hashPassword(pwd);
        passwordChanged = true;
      }
      runSql(db, 'UPDATE users SET role = ?, display_name = ?, password_hash = ? WHERE id = ?', role, displayName, hash, row.id);
      if (passwordChanged) clearInitialAdminCredential(securityDataDir, row.username);
      writeAudit(db, { userId: req.authUser?.id, username: req.authUser!.username, action: 'user.update', resourceType: 'user', resourceId: row.id, targetName: row.username, detail: `更新用户资料/角色（${role}）`, ip: clientIp(req) });
      res.json(rowToUserDto(getSql(db, 'SELECT * FROM users WHERE id = ?', row.id)));
    }),
  );

  // ---------- SSE 实时事件 ----------
  api.get('/events', (req, res) => {
    hub.addClient(res, req);
  });

  app.use('/api/v1', api);

  // API 404 必须在 SPA fallback 之前
  app.use('/api', (req, res) => {
    res.status(404).json({ error: `接口不存在：${req.method} ${req.originalUrl}` });
  });

  // 生产/单端口模式托管前端构建产物
  const staticCandidates = [path.resolve(process.cwd(), 'dist/client'), path.resolve(process.cwd(), 'dist')];
  const staticDir = staticCandidates.find((dir) => fs.existsSync(path.join(dir, 'index.html')));
  if (staticDir) {
    app.use(express.static(staticDir, { index: false }));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      res.sendFile(path.join(staticDir, 'index.html'));
    });
  }

  // 统一错误处理（Express 4 通过 asyncHandler 捕获 async 异常）
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    void _next;
    let status = Number(err?.status || err?.statusCode || 500);
    let message = errorMessage(err);
    if (err instanceof SyntaxError && 'body' in err) {
      status = 400;
      message = '请求体 JSON 格式不正确';
    }
    if (!Number.isInteger(status) || status < 400 || status > 599) status = 500;
    const preflight = err?.preflight || err?.details?.preflight;
    const details = err instanceof HttpError ? err.details : undefined;
    if (status >= 500) {
      console.error(`[FrpCluster] 未处理服务异常: ${message}`);
    }
    const payload: Record<string, unknown> = { error: status === 500 && process.env.NODE_ENV === 'production' ? '服务器内部错误' : message };
    if (details !== undefined) payload.details = details;
    if (preflight) payload.preflight = preflight;
    res.status(status).json(payload);
  });

  let closed = false;
  return {
    app,
    db,
    monitor,
    batchRunner,
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        monitor.stop();
      } catch {
        // ignore
      }
      await batchRunner.close().catch(() => {});
      hub.close();
      closeHttpAgents();
      try {
        db.close();
      } catch {
        // ignore
      }
    },
  };
}

