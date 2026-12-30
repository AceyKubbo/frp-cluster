export type NodeKind = 'frps' | 'frpc';
export type NodeStatus = 'online' | 'offline' | 'degraded' | 'unknown';
export type Role = 'admin' | 'operator' | 'viewer';

export interface UserDto {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  createdAt?: string;
  lastLoginAt?: string;
}

export interface NodeCapabilities {
  api: boolean;
  store: boolean;
  /** 是否支持 Store Visitor 动态接口（/api/store/visitors，frp v0.61+ 部分版本/v0.62+） */
  storeVisitor?: boolean;
  ssh: boolean;
  configRead: boolean;
  configWrite: boolean;
  restart: boolean;
  clearOffline: boolean;
}

export interface NodeSummary {
  curConns: number;
  clientCount: number;
  onlineClientCount: number;
  proxyOnline: number;
  proxyTotal: number;
  trafficIn: number;
  trafficOut: number;
  todayTrafficIn: number;
  todayTrafficOut: number;
  rateIn: number;
  rateOut: number;
}

export const DEFAULT_CLUSTER_ID = 'default-pool';
export const DEFAULT_CLUSTER_NAME = '默认资源池';

/**
 * 可选分组（沿用底层 clusters 表以兼容旧数据）。
 * 不再是强制的环境/地域分类：所有节点默认归入「默认资源池」，分组仅作可选的逻辑标签。
 */
export interface ClusterDto {
  id: string;
  name: string;
  /** @deprecated 兼容字段，分组不再使用编码分类 */
  code: string;
  /** @deprecated 兼容字段，分组不再区分生产/预发/边缘等环境 */
  environment: 'production' | 'staging' | 'edge' | string;
  /** @deprecated 兼容字段，地域请使用节点标签 tags 表达 */
  region: string;
  description: string;
  color: string;
  tags: string[];
  isDemo: boolean;
  /** 是否为内置默认资源池（不可删除、不可重命名） */
  isDefault?: boolean;
  nodeCount: number;
  onlineCount: number;
  frpsCount: number;
  frpcCount: number;
  createdAt: string;
}

export interface NodeDto {
  id: string;
  clusterId: string;
  clusterName: string;
  clusterColor?: string;
  kind: NodeKind;
  name: string;
  endpoint: string;
  username: string;
  hasPassword: boolean;
  tlsSkipVerify: boolean;
  timeoutMs: number;
  serverAddr: string;
  serverPort: number | null;
  clientId: string;
  upstreamNodeId: string | null;
  tags: string[];
  isDemo: boolean;
  sshEnabled: boolean;
  sshHost: string;
  sshPort: number;
  sshUser: string;
  sshAuthType: 'password' | 'key';
  hasSshSecret: boolean;
  configPath: string;
  serviceName: string;
  useSudo: boolean;
  status: NodeStatus;
  latencyMs: number | null;
  version: string;
  lastSeenAt: string | null;
  checkedAt: string | null;
  error: string;
  capabilities: NodeCapabilities;
  summary: NodeSummary;
  createdAt: string;
  updatedAt: string;
}

export interface SshFieldsInput {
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

export interface NodeUpsertInput extends SshFieldsInput {
  /** 可选分组 ID；留空或不传时归入「默认资源池」 */
  clusterId?: string;
  /** 可选分组名称或 ID（导入/批量场景兼容） */
  group?: string;
  groupId?: string;
  kind: NodeKind;
  name: string;
  endpoint: string;
  username?: string;
  password?: string;
  tlsSkipVerify?: boolean;
  timeoutMs?: number;
  serverAddr?: string;
  serverPort?: number | null;
  clientId?: string;
  upstreamNodeId?: string | null;
  tags?: string[];
}

export type ProxyType = 'tcp' | 'udp' | 'http' | 'https' | 'tcpmux' | 'stcp' | 'sudp' | 'xtcp';
export type VisitorType = 'stcp' | 'sudp' | 'xtcp';

export interface ProxyDto {
  name: string;
  type: string;
  status: string;
  localAddr: string;
  remoteAddr: string;
  localIP?: string;
  localPort?: number;
  remotePort?: number;
  customDomains?: string[];
  subdomain?: string;
  multiplexer?: string;
  /** stcp / sudp / xtcp 预共享密钥（frps 侧出于安全考虑通常不上报） */
  secretKey?: string;
  /** stcp / sudp / xtcp 允许访问的用户列表 */
  allowUsers?: string[];
  enabled?: boolean;
  plugin?: string;
  source?: 'store' | 'file' | 'server' | string;
  curConns: number;
  todayTrafficIn: number;
  todayTrafficOut: number;
  err?: string;
  clientId?: string;
  user?: string;
  lastStartTime?: string;
  lastCloseTime?: string;
  raw?: Record<string, unknown>;
  /** 归一化后的嵌套 ProxyDefinition（{ name, type, [type]: {...} }），用于回显与编辑 */
  config?: Record<string, unknown>;
}

export interface VisitorDto {
  name: string;
  type: string;
  serverName: string;
  serverUser?: string;
  secretKey?: string;
  bindAddr: string;
  bindPort?: number;
  enabled?: boolean;
  /** xtcp 打洞协议：quic | kcp */
  protocol?: string;
  /** xtcp 保持隧道常驻 */
  keepTunnelOpen?: boolean;
  maxRetriesAnHour?: number;
  minRetryInterval?: number;
  fallbackTo?: string;
  fallbackTimeoutMs?: number;
  status: string;
  source?: 'store' | 'file' | string;
  raw?: Record<string, unknown>;
  /** 归一化后的嵌套 VisitorDefinition（{ name, type, [type]: {...} }） */
  config?: Record<string, unknown>;
}

export type AdminEndpointSource =
  | 'frps-tcp-proxy'
  | 'frps-http-proxy'
  | 'frps-https-proxy'
  | 'template'
  | 'none';

export interface AdminEndpointCandidate {
  endpoint: string;
  source: 'frps-tcp-proxy' | 'frps-http-proxy' | 'frps-https-proxy';
  viaFrps: true;
  proxyName: string;
  proxyType: string;
  localPort?: number;
  remotePort?: number;
  customDomains?: string[];
  proxyOnline: boolean;
  matchedBy: 'localPort' | 'name';
  label: string;
  tlsSkipVerify?: boolean;
}

export interface ClientInfoDto {
  key: string;
  clientID: string;
  user: string;
  runID: string;
  hostname: string;
  clientIP: string;
  version: string;
  wireProtocol: string;
  online: boolean;
  firstConnectedAt?: number;
  lastConnectedAt?: number;
  disconnectedAt?: number;
  managedNodeId?: string;
  managedNodeName?: string;
  /** 推荐管理地址：优先经 frps 隧道直连；无可用隧道且未显式指定模板时为空字符串 */
  suggestedEndpoint?: string;
  /** 基于客户端上报 clientIP 推导的局域网管理地址（仅当 clientIP 为局域网地址时非空） */
  lanEndpoint?: string;
  /** 推荐地址是否经 frps 隧道入口直连 */
  viaFrps?: boolean;
  /** 自动纳管建议说明（为什么可直连 / 为什么不默认取 clientIP） */
  adoptNote?: string;
  /** 该客户端在 frps 上可用于直连 webServer 的候选隧道地址 */
  adminCandidates?: AdminEndpointCandidate[];
}

export interface NodeDetailDto {
  node: NodeDto;
  serverInfo: Record<string, unknown> | null;
  proxies: ProxyDto[];
  visitors: VisitorDto[];
  clients: ClientInfoDto[];
  storeProxies: Record<string, unknown>[];
  capabilities: NodeCapabilities;
  configAvailable: boolean;
  checkedAt: string;
}

export interface MetricPoint {
  ts: string;
  trafficIn: number;
  trafficOut: number;
  rateIn: number;
  rateOut: number;
  curConns: number;
  clientCount: number;
  proxyOnline: number;
  proxyTotal: number;
}

export interface DiscoveredClient {
  client: ClientInfoDto;
  suggestedEndpoint: string;
  /** 基于客户端上报 clientIP 推导的局域网管理地址（自动纳管时优先探测） */
  lanEndpoint: string;
  endpointSource: AdminEndpointSource;
  /** 推荐地址是否经由 frps 隧道入口直连 */
  viaFrps: boolean;
  /** 是否建议默认自动勾选纳管（在线、隧道在线且地址经 frps 直连） */
  directlyAdoptable: boolean;
  /** 模板是否引用了客户端上报的 IP（可能是动态公网出口 IP） */
  usesClientIP: boolean;
  adoptNote: string;
  adminCandidates: AdminEndpointCandidate[];
  proxyCount: number;
  remotePorts: number[];
  managedNodeId?: string;
  managedNodeName?: string;
}

export interface ImportResultItem {
  index: number;
  name: string;
  status: 'created' | 'updated' | 'failed';
  nodeId?: string;
  error?: string;
  latencyMs?: number;
}

export interface ImportResult {
  total: number;
  created: number;
  updated: number;
  failed: number;
  results: ImportResultItem[];
}

export interface AutoAdoptAttempt {
  endpoint: string;
  source: 'frpc-lan' | 'frps-tcp-proxy' | 'frps-http-proxy' | 'frps-https-proxy' | string;
  ok: boolean;
  message: string;
  latencyMs?: number | null;
}

export interface AutoAdoptItem {
  clientId: string;
  hostname: string;
  clientIP: string;
  status: 'adopted' | 'unreachable' | 'offline' | 'failed';
  endpoint?: string;
  source?: string;
  nodeId?: string;
  nodeName?: string;
  latencyMs?: number | null;
  message: string;
  attempts: AutoAdoptAttempt[];
}

export interface AutoAdoptResult {
  ok: boolean;
  total: number;
  adopted: number;
  unreachable: number;
  failed: number;
  items: AutoAdoptItem[];
}

export interface TopologyLane {
  id: string;
  clusterId: string;
  title: string;
  subtitle: string;
  /** 兼容字段：分组泳道不再携带环境属性，固定为空串 */
  environment?: string;
  color: string;
  nodeCount: number;
  unhealthyCount: number;
}

export interface TopologyNode {
  id: string;
  kind: 'entry' | 'frps' | 'frpc' | 'service';
  laneId: string;
  clusterId: string;
  label: string;
  sublabel: string;
  status: NodeStatus;
  managed: boolean;
  refId?: string;
  badges: string[];
  ports: number[];
  metrics: {
    rateIn?: number;
    rateOut?: number;
    curConns?: number;
    proxyOnline?: number;
    proxyTotal?: number;
    clientCount?: number;
  };
  proxies?: ProxyDto[];
  visitors?: VisitorDto[];
  metadata?: Record<string, unknown>;
}

export interface TopologyEdge {
  id: string;
  source: string;
  target: string;
  label: string;
  status: NodeStatus;
  proxyType?: string;
  rate?: number;
}

export interface TopologyGraph {
  generatedAt: string;
  lanes: TopologyLane[];
  nodes: TopologyNode[];
  edges: TopologyEdge[];
  summary: {
    clusters: number;
    frps: number;
    frpc: number;
    discoveredOnly: number;
    tunnels: number;
    unhealthy: number;
  };
}

export type BatchAction =
  | 'node.check'
  | 'node.sync'
  | 'frpc.reload'
  | 'frpc.stop'
  | 'proxy.create'
  | 'proxy.update'
  | 'proxy.delete'
  | 'visitor.create'
  | 'visitor.update'
  | 'visitor.delete'
  | 'config.merge'
  | 'config.replace'
  | 'service.restart'
  | 'frp.upgrade'
  | 'frps.clearOffline';

export type BatchJobStatus = 'queued' | 'running' | 'completed' | 'partial' | 'failed' | 'cancelled' | 'dry_run';
export type BatchItemStatus = 'pending' | 'running' | 'success' | 'failed' | 'skipped' | 'cancelled';

export interface BatchOptions {
  concurrency: number;
  stopOnError: boolean;
  timeoutMs: number;
  dryRun: boolean;
  retryCount: number;
}

export interface BatchSelector {
  clusterIds?: string[];
  kinds?: NodeKind[];
  status?: NodeStatus[];
  tags?: string[];
}

export interface BatchCreateInput {
  name?: string;
  action: BatchAction;
  targetIds?: string[];
  selector?: BatchSelector;
  params?: Record<string, unknown>;
  options?: Partial<BatchOptions>;
}

export interface PreflightItem {
  nodeId: string;
  nodeName: string;
  kind: NodeKind;
  eligible: boolean;
  reason?: string;
  resolvedParams?: Record<string, unknown>;
}

export interface PreflightResult {
  total: number;
  eligible: number;
  skipped: number;
  items: PreflightItem[];
}

export interface BatchJobDto {
  id: string;
  name: string;
  action: BatchAction;
  status: BatchJobStatus;
  total: number;
  completed: number;
  succeeded: number;
  failed: number;
  skipped: number;
  running: number;
  progress: number;
  options: BatchOptions;
  params: Record<string, unknown>;
  createdBy: string;
  createdAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  parentJobId?: string | null;
}

export interface BatchJobItemDto {
  id: string;
  jobId: string;
  nodeId: string;
  nodeName: string;
  kind: NodeKind;
  status: BatchItemStatus;
  attempt: number;
  durationMs?: number | null;
  message?: string;
  output?: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  backupId?: string | null;
}

export interface BatchActionMeta {
  action: BatchAction;
  label: string;
  group: string;
  description: string;
  kinds: NodeKind[];
  risk: 'low' | 'medium' | 'high';
  defaultParams: Record<string, unknown>;
}

export interface AuditLogDto {
  id: string;
  userId?: string | null;
  username: string;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  targetName?: string;
  status: 'success' | 'failed' | 'info';
  detail?: string;
  ip?: string;
  createdAt: string;
}

export interface AlertDto {
  id: string;
  nodeId?: string | null;
  nodeName?: string;
  severity: 'critical' | 'warning' | 'info';
  title: string;
  message: string;
  status: 'active' | 'acked' | 'resolved';
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string | null;
}

export interface ClusterHealthDto {
  cluster: ClusterDto;
  rateIn: number;
  rateOut: number;
  proxyOnline: number;
  proxyTotal: number;
  healthScore: number;
}

export interface OverviewDto {
  generatedAt: string;
  kpis: {
    totalNodes: number;
    onlineNodes: number;
    offlineNodes: number;
    degradedNodes: number;
    frpsCount: number;
    frpcCount: number;
    onlineProxies: number;
    totalProxies: number;
    onlineClients: number;
    totalClients: number;
    activeConns: number;
    rateIn: number;
    rateOut: number;
    totalTrafficIn: number;
    totalTrafficOut: number;
    activeJobs: number;
    activeAlerts: number;
  };
  clusters: ClusterHealthDto[];
  alerts: AlertDto[];
  recentJobs: BatchJobDto[];
  protocolDistribution: Record<string, number>;
  versionDistribution: Record<string, number>;
  chart: MetricPoint[];
}

export interface SettingsDto {
  pollIntervalSec: number;
  metricsRetentionHours: number;
  allowSelfSigned: boolean;
  demoEnabled: boolean;
}

export interface ConfigBackupDto {
  id: string;
  nodeId: string;
  nodeName: string;
  note: string;
  size: number;
  createdAt: string;
}

// ---------- 面板数据配置导入导出 ----------
export type PanelConfigFormat = 'json' | 'yaml';

export interface PanelConfigCluster {
  name: string;
  code?: string;
  environment?: string;
  region?: string;
  description?: string;
  color?: string;
  tags?: string[];
}

export interface PanelConfigNode {
  cluster: string;
  kind: NodeKind;
  name: string;
  endpoint: string;
  username?: string;
  password?: string;
  tlsSkipVerify?: boolean;
  timeoutMs?: number;
  serverAddr?: string;
  serverPort?: number | null;
  clientId?: string;
  /** 上游 frps 节点名称（可移植引用，导入时按名称解析） */
  upstreamNode?: string;
  tags?: string[];
  sshEnabled?: boolean;
  sshHost?: string;
  sshPort?: number;
  sshUser?: string;
  sshAuthType?: 'password' | 'key';
  sshPassword?: string;
  sshPrivateKey?: string;
  configPath?: string;
  serviceName?: string;
  useSudo?: boolean;
}

export interface PanelConfigDocument {
  schema: 'frpcluster.panel-config';
  version: 1;
  exportedAt: string;
  includeSecrets: boolean;
  clusters: PanelConfigCluster[];
  nodes: PanelConfigNode[];
  settings?: SettingsDto;
}

export interface PanelConfigImportItem {
  type: 'cluster' | 'node' | 'settings';
  name: string;
  status: 'created' | 'updated' | 'skipped' | 'failed';
  id?: string;
  error?: string;
}

export interface PanelConfigImportResult {
  dryRun: boolean;
  format: PanelConfigFormat;
  clusters: { created: number; updated: number; failed: number };
  nodes: { created: number; updated: number; failed: number };
  settingsApplied: boolean;
  warnings: string[];
  items: PanelConfigImportItem[];
}

/** 默认通过 SSH 部署的 frp 版本 */
export const DEFAULT_DEPLOY_FRP_VERSION = '0.62.0';

/** 通过 SSH 全新部署 frps / frpc 的请求参数 */
export interface SshDeployInput {
  kind: NodeKind;
  sshHost: string;
  sshPort?: number;
  sshUser: string;
  sshAuthType?: 'password' | 'key';
  sshPassword?: string;
  sshPrivateKey?: string;
  useSudo?: boolean;

  version?: string;
  /** 留空自动检测远端 uname -m */
  arch?: string;
  binaryPath?: string;
  configPath?: string;
  serviceName?: string;
  downloadBaseUrl?: string;

  bindPort?: number;
  webServerAddr?: string;
  webServerPort?: number;
  webServerUser?: string;
  webServerPassword?: string;
  authToken?: string;

  serverAddr?: string;
  serverPort?: number;
  clientId?: string;
  storeEnabled?: boolean;
  storePath?: string;

  /** 纳管信息 */
  name?: string;
  clusterId?: string;
  group?: string;
  tags?: string[];
  endpoint?: string;
  upstreamNodeId?: string | null;
  tlsSkipVerify?: boolean;
  timeoutMs?: number;
  /** 部署成功后是否自动写入面板纳管，默认 true */
  autoAdopt?: boolean;
}

export interface SshDeployPlan {
  kind: NodeKind;
  version: string;
  arch: string;
  downloadBaseUrl: string;
  downloadUrl: string;
  binaryPath: string;
  configPath: string;
  serviceName: string;
  useSudo: boolean;
  endpoint: string;
  nodeName: string;
  webServerPort: number;
  webServerUser: string;
  webServerPasswordGenerated: boolean;
  authTokenConfigured: boolean;
  configToml: string;
  storePath?: string;
  clientId?: string;
  serverAddr?: string;
  serverPort?: number;
  upstreamNodeId?: string | null;
  warnings: string[];
}

export type SshDeployStepId =
  | 'detect'
  | 'download'
  | 'extract'
  | 'verify'
  | 'binary'
  | 'config'
  | 'systemd'
  | 'start'
  | 'adopt'
  | 'probe';

export interface SshDeployStepResult {
  id: SshDeployStepId;
  label: string;
  status: 'ok' | 'failed' | 'skipped';
  message: string;
}

export interface SshDeployResult {
  ok: boolean;
  message: string;
  kind: NodeKind;
  version: string;
  arch?: string;
  os?: string;
  machine?: string;
  binaryPath: string;
  configPath: string;
  serviceName: string;
  downloadUrl?: string;
  webServerPort: number;
  webServerUser: string;
  endpoint: string;
  generatedWebServerPassword?: string;
  steps: SshDeployStepResult[];
  node?: NodeDto;
  adopted?: 'created' | 'updated';
  probe?: { ok: boolean; message: string; latencyMs: number | null };
  output?: { code?: number; stdout?: string; stderr?: string };
}
