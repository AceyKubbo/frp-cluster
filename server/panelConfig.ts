import type { DatabaseSync } from 'node:sqlite';
import type {
  PanelConfigCluster,
  PanelConfigDocument,
  PanelConfigFormat,
  PanelConfigNode,
  SettingsDto,
} from '../shared/types.js';
import { allSql, getSettings, jsonParse, nowIso, rowToConnInput } from './db.js';
import { HttpError, errorMessage } from './errors.js';

export const PANEL_CONFIG_SCHEMA = 'frpcluster.panel-config';
export const PANEL_CONFIG_VERSION = 1;
export const PANEL_CONFIG_MAX_CLUSTERS = 200;
export const PANEL_CONFIG_MAX_NODES = 1000;
export const PANEL_CONFIG_MAX_BYTES = 2_000_000;

interface BunYamlApi {
  parse(input: string): unknown;
  stringify(value: unknown, replacer?: unknown, space?: number): string;
}

function getBunYaml(): BunYamlApi {
  const yaml = (globalThis as { Bun?: { YAML?: BunYamlApi } }).Bun?.YAML;
  if (!yaml || typeof yaml.parse !== 'function' || typeof yaml.stringify !== 'function') {
    throw new HttpError(500, '当前运行时未内置 YAML 支持，请使用 Bun >= 1.2 启动服务');
  }
  return yaml;
}

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * 生成当前面板的数据配置快照（不含演示沙箱数据、用户、审计、指标与运行态缓存）。
 * 节点密码 / SSH 凭据仅在 includeSecrets=true 时导出明文，由调用方做管理员权限校验。
 */
export function serializePanelConfig(db: DatabaseSync, opts: { includeSecrets?: boolean } = {}): PanelConfigDocument {
  const includeSecrets = Boolean(opts.includeSecrets);
  const clusterRows = allSql<any>(db, 'SELECT * FROM clusters ORDER BY created_at ASC, rowid ASC');
  const clusterById = new Map<string, any>(clusterRows.map((c) => [c.id, c]));
  const clusterDisplayName = (row: any) => String(row.name || '');
  const clusters: PanelConfigCluster[] = clusterRows
    .filter((c) => !c.is_demo)
    .map((c) => ({
      name: clusterDisplayName(c),
      description: String(c.description || ''),
      color: String(c.color || '#35d6c1'),
      tags: jsonParse<string[]>(c.tags_json, []),
    }));

  const allNodeRows = allSql<any>(db, 'SELECT * FROM nodes ORDER BY created_at ASC, rowid ASC');
  const nodeNameById = new Map<string, string>(allNodeRows.map((n) => [n.id, String(n.name || '')]));
  const nodeRows = allNodeRows.filter((n) => !n.is_demo && !clusterById.get(n.cluster_id)?.is_demo);

  const nodes: PanelConfigNode[] = nodeRows.map((row) => {
    const cluster = clusterById.get(row.cluster_id);
    const node: PanelConfigNode = {
      cluster: cluster ? clusterDisplayName(cluster) : '',
      kind: row.kind === 'frpc' ? 'frpc' : 'frps',
      name: String(row.name || ''),
      endpoint: String(row.endpoint || ''),
      username: String(row.username || ''),
      tlsSkipVerify: Boolean(row.tls_skip_verify),
      timeoutMs: Number(row.timeout_ms || 6000),
      serverAddr: String(row.server_addr || ''),
      serverPort: row.server_port === null || row.server_port === undefined ? null : Number(row.server_port),
      clientId: String(row.client_id || ''),
      tags: jsonParse<string[]>(row.tags_json, []),
      sshEnabled: Boolean(row.ssh_enabled),
      sshHost: String(row.ssh_host || ''),
      sshPort: Number(row.ssh_port || 22),
      sshUser: String(row.ssh_user || ''),
      sshAuthType: row.ssh_auth_type === 'key' ? 'key' : 'password',
      configPath: String(row.config_path || ''),
      serviceName: String(row.service_name || ''),
      useSudo: Boolean(row.use_sudo),
    };
    if (row.upstream_node_id && nodeNameById.has(row.upstream_node_id)) {
      node.upstreamNode = nodeNameById.get(row.upstream_node_id);
    }
    if (includeSecrets) {
      const conn = rowToConnInput(db, row);
      if (hasText(conn.password)) node.password = conn.password;
      if (hasText(conn.sshPassword)) node.sshPassword = conn.sshPassword;
      if (hasText(conn.sshPrivateKey)) node.sshPrivateKey = conn.sshPrivateKey;
    }
    return node;
  });

  return {
    schema: PANEL_CONFIG_SCHEMA,
    version: PANEL_CONFIG_VERSION,
    exportedAt: nowIso(),
    includeSecrets,
    clusters,
    nodes,
    settings: getSettings(db),
  };
}

export function formatPanelConfig(doc: PanelConfigDocument, format: PanelConfigFormat): string {
  if (format === 'yaml') {
    const text = getBunYaml().stringify(doc, null, 2);
    return `${String(text).replace(/\n*$/, '')}\n`;
  }
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export function parsePanelConfigText(
  content: string,
  format?: unknown,
  filename?: unknown,
): { format: PanelConfigFormat; document: unknown } {
  const text = typeof content === 'string' ? content.replace(/^\uFEFF/, '') : '';
  if (!text.trim()) throw new HttpError(400, '导入内容不能为空');
  if (text.length > PANEL_CONFIG_MAX_BYTES) throw new HttpError(400, '导入内容过大（最大 2MB）');

  const fmtRaw = typeof format === 'string' ? format.trim().toLowerCase() : '';
  const fn = typeof filename === 'string' ? filename.trim().toLowerCase() : '';
  let resolved: PanelConfigFormat;
  if (fmtRaw === 'json') resolved = 'json';
  else if (fmtRaw === 'yaml' || fmtRaw === 'yml') resolved = 'yaml';
  else if (fn.endsWith('.yaml') || fn.endsWith('.yml')) resolved = 'yaml';
  else if (fn.endsWith('.json')) resolved = 'json';
  else {
    const head = text.trimStart();
    resolved = head.startsWith('{') || head.startsWith('[') ? 'json' : 'yaml';
  }

  try {
    const document = resolved === 'json' ? JSON.parse(text) : getBunYaml().parse(text);
    return { format: resolved, document };
  } catch (err) {
    throw new HttpError(400, `${resolved === 'json' ? 'JSON' : 'YAML'} 解析失败：${errorMessage(err)}`);
  }
}

export interface PanelConfigEnvelope {
  clusters: unknown[];
  nodes: unknown[];
  settings?: Record<string, unknown>;
}

export function normalizePanelConfigEnvelope(input: unknown): PanelConfigEnvelope {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, '配置文件格式错误：顶层需为对象');
  }
  const doc = input as Record<string, unknown>;
  if (doc.schema !== PANEL_CONFIG_SCHEMA) {
    throw new HttpError(400, `配置文件 schema 不正确，应为 ${PANEL_CONFIG_SCHEMA}`);
  }
  const version = typeof doc.version === 'number' ? doc.version : Number(doc.version);
  if (version !== PANEL_CONFIG_VERSION) {
    throw new HttpError(400, `不支持的配置版本：${String(doc.version ?? '')}（当前仅支持版本 ${PANEL_CONFIG_VERSION}）`);
  }

  const clustersRaw = doc.clusters === undefined || doc.clusters === null ? [] : doc.clusters;
  const nodesRaw = doc.nodes === undefined || doc.nodes === null ? [] : doc.nodes;
  if (!Array.isArray(clustersRaw)) throw new HttpError(400, '配置文件 clusters 字段需为数组');
  if (!Array.isArray(nodesRaw)) throw new HttpError(400, '配置文件 nodes 字段需为数组');
  if (clustersRaw.length > PANEL_CONFIG_MAX_CLUSTERS) {
    throw new HttpError(400, `单次导入集群数量最多 ${PANEL_CONFIG_MAX_CLUSTERS} 个`);
  }
  if (nodesRaw.length > PANEL_CONFIG_MAX_NODES) {
    throw new HttpError(400, `单次导入节点数量最多 ${PANEL_CONFIG_MAX_NODES} 个`);
  }

  let settings: Record<string, unknown> | undefined;
  if (doc.settings !== undefined && doc.settings !== null) {
    if (typeof doc.settings !== 'object' || Array.isArray(doc.settings)) {
      throw new HttpError(400, '配置文件 settings 字段需为对象');
    }
    settings = doc.settings as Record<string, unknown>;
  }

  if (clustersRaw.length === 0 && nodesRaw.length === 0 && !settings) {
    throw new HttpError(400, '配置文件不包含任何集群、节点或系统设置');
  }
  return { clusters: clustersRaw, nodes: nodesRaw, settings };
}

export function normalizePanelConfigSettings(raw: Record<string, unknown>): Partial<SettingsDto> {
  const out: Partial<SettingsDto> = {};
  if (raw.pollIntervalSec !== undefined && raw.pollIntervalSec !== null) {
    const n = Number(raw.pollIntervalSec);
    if (!Number.isFinite(n) || n < 5 || n > 300) {
      throw new HttpError(400, 'settings.pollIntervalSec 需在 5 ~ 300 秒之间');
    }
    out.pollIntervalSec = Math.round(n);
  }
  if (raw.metricsRetentionHours !== undefined && raw.metricsRetentionHours !== null) {
    const n = Number(raw.metricsRetentionHours);
    if (!Number.isFinite(n) || n < 1 || n > 720) {
      throw new HttpError(400, 'settings.metricsRetentionHours 需在 1 ~ 720 小时之间');
    }
    out.metricsRetentionHours = Math.round(n);
  }
  if (raw.allowSelfSigned !== undefined && raw.allowSelfSigned !== null) {
    if (typeof raw.allowSelfSigned !== 'boolean') {
      throw new HttpError(400, 'settings.allowSelfSigned 需为布尔值');
    }
    out.allowSelfSigned = raw.allowSelfSigned;
  }
  if (raw.demoEnabled !== undefined && raw.demoEnabled !== null) {
    if (typeof raw.demoEnabled !== 'boolean') {
      throw new HttpError(400, 'settings.demoEnabled 需为布尔值');
    }
    out.demoEnabled = raw.demoEnabled;
  }
  return out;
}

export function panelConfigFilename(format: PanelConfigFormat, date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `frpcluster-panel-config-${stamp}.${format}`;
}
