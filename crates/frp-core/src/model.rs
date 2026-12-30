use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub const DEFAULT_CLUSTER_ID: &str = "default-pool";
pub const DEFAULT_CLUSTER_NAME: &str = "默认资源池";
pub const DEFAULT_DEPLOY_FRP_VERSION: &str = "0.62.0";

fn default_timeout() -> i64 {
    6000
}
fn default_ssh_port() -> i64 {
    22
}
fn default_auth_type() -> String {
    "password".to_string()
}
fn default_status() -> String {
    "unknown".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UserDto {
    pub id: String,
    pub username: String,
    pub display_name: String,
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_login_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NodeCapabilities {
    #[serde(default)]
    pub api: bool,
    #[serde(default)]
    pub store: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub store_visitor: Option<bool>,
    #[serde(default)]
    pub ssh: bool,
    #[serde(default)]
    pub config_read: bool,
    #[serde(default)]
    pub config_write: bool,
    #[serde(default)]
    pub restart: bool,
    #[serde(default)]
    pub clear_offline: bool,
}

impl Default for NodeCapabilities {
    fn default() -> Self {
        Self {
            api: false,
            store: false,
            store_visitor: Some(false),
            ssh: false,
            config_read: false,
            config_write: false,
            restart: false,
            clear_offline: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct NodeSummary {
    #[serde(default)]
    pub cur_conns: i64,
    #[serde(default)]
    pub client_count: i64,
    #[serde(default)]
    pub online_client_count: i64,
    #[serde(default)]
    pub proxy_online: i64,
    #[serde(default)]
    pub proxy_total: i64,
    #[serde(default)]
    pub traffic_in: i64,
    #[serde(default)]
    pub traffic_out: i64,
    #[serde(default)]
    pub today_traffic_in: i64,
    #[serde(default)]
    pub today_traffic_out: i64,
    #[serde(default)]
    pub rate_in: f64,
    #[serde(default)]
    pub rate_out: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClusterDto {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub code: String,
    #[serde(default)]
    pub environment: String,
    #[serde(default)]
    pub region: String,
    #[serde(default)]
    pub description: String,
    pub color: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub is_demo: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_default: Option<bool>,
    #[serde(default)]
    pub node_count: i64,
    #[serde(default)]
    pub online_count: i64,
    #[serde(default)]
    pub frps_count: i64,
    #[serde(default)]
    pub frpc_count: i64,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NodeDto {
    pub id: String,
    pub cluster_id: String,
    #[serde(default)]
    pub cluster_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cluster_color: Option<String>,
    pub kind: String,
    pub name: String,
    pub endpoint: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub has_password: bool,
    #[serde(default)]
    pub tls_skip_verify: bool,
    #[serde(default = "default_timeout")]
    pub timeout_ms: i64,
    #[serde(default)]
    pub server_addr: String,
    #[serde(default)]
    pub server_port: Option<i64>,
    #[serde(default)]
    pub client_id: String,
    #[serde(default)]
    pub upstream_node_id: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub is_demo: bool,
    #[serde(default)]
    pub ssh_enabled: bool,
    #[serde(default)]
    pub ssh_host: String,
    #[serde(default = "default_ssh_port")]
    pub ssh_port: i64,
    #[serde(default)]
    pub ssh_user: String,
    #[serde(default = "default_auth_type")]
    pub ssh_auth_type: String,
    #[serde(default)]
    pub has_ssh_secret: bool,
    #[serde(default)]
    pub config_path: String,
    #[serde(default)]
    pub service_name: String,
    #[serde(default)]
    pub use_sudo: bool,
    #[serde(default = "default_status")]
    pub status: String,
    #[serde(default)]
    pub latency_ms: Option<i64>,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub last_seen_at: Option<String>,
    #[serde(default)]
    pub checked_at: Option<String>,
    #[serde(default)]
    pub error: String,
    #[serde(default)]
    pub capabilities: NodeCapabilities,
    #[serde(default)]
    pub summary: NodeSummary,
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProxyDto {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub r#type: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub local_addr: String,
    #[serde(default)]
    pub remote_addr: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_ip: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_port: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_port: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_domains: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subdomain: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub multiplexer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_users: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default)]
    pub cur_conns: i64,
    #[serde(default)]
    pub today_traffic_in: i64,
    #[serde(default)]
    pub today_traffic_out: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub err: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_start_time: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_close_time: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw: Option<Map<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config: Option<Map<String, Value>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct VisitorDto {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub r#type: String,
    #[serde(default)]
    pub server_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_user: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_key: Option<String>,
    #[serde(default)]
    pub bind_addr: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bind_port: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keep_tunnel_open: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_retries_an_hour: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_retry_interval: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_timeout_ms: Option<i64>,
    #[serde(default)]
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw: Option<Map<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config: Option<Map<String, Value>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AdminEndpointCandidate {
    pub endpoint: String,
    pub source: String,
    pub via_frps: bool,
    pub proxy_name: String,
    pub proxy_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_port: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_port: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_domains: Option<Vec<String>>,
    pub proxy_online: bool,
    pub matched_by: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tls_skip_verify: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClientInfoDto {
    #[serde(default)]
    pub key: String,
    #[serde(default, rename = "clientID")]
    pub client_id_camel: String,
    #[serde(default)]
    pub user: String,
    #[serde(default, rename = "runID")]
    pub run_id_upper: String,
    #[serde(default)]
    pub hostname: String,
    #[serde(default)]
    pub client_ip: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub wire_protocol: String,
    #[serde(default)]
    pub online: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_connected_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_connected_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disconnected_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub managed_node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub managed_node_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggested_endpoint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lan_endpoint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via_frps: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adopt_note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub admin_candidates: Option<Vec<AdminEndpointCandidate>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NodeDetailDto {
    pub node: NodeDto,
    pub server_info: Option<Map<String, Value>>,
    pub proxies: Vec<ProxyDto>,
    pub visitors: Vec<VisitorDto>,
    pub clients: Vec<ClientInfoDto>,
    pub store_proxies: Vec<Map<String, Value>>,
    pub capabilities: NodeCapabilities,
    pub config_available: bool,
    pub checked_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MetricPoint {
    pub ts: String,
    pub traffic_in: i64,
    pub traffic_out: i64,
    pub rate_in: f64,
    pub rate_out: f64,
    pub cur_conns: i64,
    pub client_count: i64,
    pub proxy_online: i64,
    pub proxy_total: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredClient {
    pub client: ClientInfoDto,
    pub suggested_endpoint: String,
    pub lan_endpoint: String,
    pub endpoint_source: String,
    pub via_frps: bool,
    pub directly_adoptable: bool,
    pub uses_client_ip: bool,
    pub adopt_note: String,
    pub admin_candidates: Vec<AdminEndpointCandidate>,
    pub proxy_count: i64,
    pub remote_ports: Vec<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub managed_node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub managed_node_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImportResultItem {
    pub index: i64,
    pub name: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub total: i64,
    pub created: i64,
    pub updated: i64,
    pub failed: i64,
    pub results: Vec<ImportResultItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TopologyLane {
    pub id: String,
    pub cluster_id: String,
    pub title: String,
    pub subtitle: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<String>,
    pub color: String,
    pub node_count: i64,
    pub unhealthy_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct TopologyNodeMetrics {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rate_in: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rate_out: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cur_conns: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_online: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_total: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_count: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TopologyNode {
    pub id: String,
    pub kind: String,
    pub lane_id: String,
    pub cluster_id: String,
    pub label: String,
    pub sublabel: String,
    pub status: String,
    pub managed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ref_id: Option<String>,
    pub badges: Vec<String>,
    pub ports: Vec<i64>,
    pub metrics: TopologyNodeMetrics,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxies: Option<Vec<ProxyDto>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visitors: Option<Vec<VisitorDto>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Map<String, Value>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TopologyEdge {
    pub id: String,
    pub source: String,
    pub target: String,
    pub label: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rate: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct TopologySummary {
    pub clusters: i64,
    pub frps: i64,
    pub frpc: i64,
    pub discovered_only: i64,
    pub tunnels: i64,
    pub unhealthy: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TopologyGraph {
    pub generated_at: String,
    pub lanes: Vec<TopologyLane>,
    pub nodes: Vec<TopologyNode>,
    pub edges: Vec<TopologyEdge>,
    pub summary: TopologySummary,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BatchOptions {
    pub concurrency: i64,
    pub stop_on_error: bool,
    pub timeout_ms: i64,
    pub dry_run: bool,
    pub retry_count: i64,
}

impl Default for BatchOptions {
    fn default() -> Self {
        Self {
            concurrency: 5,
            stop_on_error: false,
            timeout_ms: 15000,
            dry_run: false,
            retry_count: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BatchJobDto {
    pub id: String,
    pub name: String,
    pub action: String,
    pub status: String,
    pub total: i64,
    pub completed: i64,
    pub succeeded: i64,
    pub failed: i64,
    pub skipped: i64,
    pub running: i64,
    pub progress: i64,
    pub options: BatchOptions,
    pub params: Map<String, Value>,
    pub created_by: String,
    pub created_at: String,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    pub parent_job_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BatchJobItemDto {
    pub id: String,
    pub job_id: String,
    pub node_id: String,
    pub node_name: String,
    pub kind: String,
    pub status: String,
    pub attempt: i64,
    pub duration_ms: Option<i64>,
    pub message: String,
    pub output: String,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    pub backup_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BatchActionMeta {
    pub action: String,
    pub label: String,
    pub group: String,
    pub description: String,
    pub kinds: Vec<String>,
    pub risk: String,
    pub default_params: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PreflightItem {
    pub node_id: String,
    pub node_name: String,
    pub kind: String,
    pub eligible: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_params: Option<Map<String, Value>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PreflightResult {
    pub total: i64,
    pub eligible: i64,
    pub skipped: i64,
    pub items: Vec<PreflightItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AuditLogDto {
    pub id: String,
    pub user_id: Option<String>,
    pub username: String,
    pub action: String,
    pub resource_type: String,
    pub resource_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_name: Option<String>,
    pub status: String,
    pub detail: String,
    pub ip: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AlertDto {
    pub id: String,
    pub node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_name: Option<String>,
    pub severity: String,
    pub title: String,
    pub message: String,
    pub status: String,
    pub created_at: String,
    pub updated_at: String,
    pub resolved_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SettingsDto {
    pub poll_interval_sec: i64,
    pub metrics_retention_hours: i64,
    pub allow_self_signed: bool,
    pub demo_enabled: bool,
}

impl Default for SettingsDto {
    fn default() -> Self {
        Self {
            poll_interval_sec: 15,
            metrics_retention_hours: 72,
            allow_self_signed: true,
            demo_enabled: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigBackupDto {
    pub id: String,
    pub node_id: String,
    pub node_name: String,
    pub note: String,
    pub size: i64,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClusterHealthDto {
    pub cluster: ClusterDto,
    pub rate_in: f64,
    pub rate_out: f64,
    pub proxy_online: i64,
    pub proxy_total: i64,
    pub health_score: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OverviewKpis {
    pub total_nodes: i64,
    pub online_nodes: i64,
    pub offline_nodes: i64,
    pub degraded_nodes: i64,
    pub frps_count: i64,
    pub frpc_count: i64,
    pub online_proxies: i64,
    pub total_proxies: i64,
    pub online_clients: i64,
    pub total_clients: i64,
    pub active_conns: i64,
    pub rate_in: f64,
    pub rate_out: f64,
    pub total_traffic_in: i64,
    pub total_traffic_out: i64,
    pub active_jobs: i64,
    pub active_alerts: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OverviewDto {
    pub generated_at: String,
    pub kpis: OverviewKpis,
    pub clusters: Vec<ClusterHealthDto>,
    pub alerts: Vec<AlertDto>,
    pub recent_jobs: Vec<BatchJobDto>,
    pub protocol_distribution: Map<String, Value>,
    pub version_distribution: Map<String, Value>,
    pub chart: Vec<MetricPoint>,
}
