use crate::api::{boxed_handler, ApiRequest, ApiResponse, RequestContext};
use crate::db::rows::{
    get_settings, json_parse, row_to_conn_input, save_settings, write_audit,
};
use crate::db::{all_sql, count_row, get_one, run_sql};
use crate::error::{CoreError, CoreResult};
use crate::jsutil::{
    body_obj, js_round, js_string, js_to_number, js_truthy, json_stringify_compact, now_iso,
    parse_tags, qstr, str_nullish_empty, str_or_empty, uuid,
};
use crate::runtime::RuntimeCore;
use crate::security::SecurityContext;
use crate::services::groups::{
    is_hex_color, resolve_cluster_for_node, PALETTE,
};
use crate::services::nodes::{
    insert_node_record, js_num_to_json, safe_endpoint_or_400, update_node_record,
    validate_service_name, validate_ssh_config_path, NodeRecordOptions,
};
use chrono::{DateTime, Local};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::Arc;

pub const PANEL_CONFIG_SCHEMA: &str = "frpcluster.panel-config";
pub const PANEL_CONFIG_VERSION: i64 = 1;
pub const PANEL_CONFIG_MAX_CLUSTERS: usize = 200;
pub const PANEL_CONFIG_MAX_NODES: usize = 1000;
pub const PANEL_CONFIG_MAX_BYTES: usize = 2_000_000;

const LOCAL_IP: &str = "local";
const KEY_PASSWORD: &str = "password";
const KEY_SSH_PASSWORD: &str = "sshPassword";

#[derive(Debug, Clone)]
pub struct PanelConfigEnvelope {
    pub clusters: Vec<Value>,
    pub nodes: Vec<Value>,
    pub settings: Option<Map<String, Value>>,
}

#[derive(Debug, Clone)]
pub struct ParsedPanelConfig {
    pub format: String,
    pub document: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct PanelConfigCounts {
    pub created: i64,
    pub updated: i64,
    pub failed: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PanelConfigImportItem {
    #[serde(rename = "type")]
    pub kind: String,
    pub name: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl PanelConfigImportItem {
    fn new(kind: &str, name: &str, status: &str) -> Self {
        Self {
            kind: kind.to_string(),
            name: name.to_string(),
            status: status.to_string(),
            id: None,
            error: None,
        }
    }

    fn with_id(mut self, id: &str) -> Self {
        self.id = Some(id.to_string());
        self
    }

    fn with_error(mut self, error: &str) -> Self {
        self.error = Some(error.to_string());
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PanelConfigImportResult {
    pub dry_run: bool,
    pub format: String,
    pub clusters: PanelConfigCounts,
    pub nodes: PanelConfigCounts,
    pub settings_applied: bool,
    pub warnings: Vec<String>,
    pub items: Vec<PanelConfigImportItem>,
}

#[derive(Debug, Clone)]
pub struct ApplyImportOptions {
    pub format: String,
    pub role: String,
    pub dry_run: bool,
    pub include_settings: bool,
}

fn is_js_whitespace(c: char) -> bool {
    c.is_whitespace() || c == '\u{FEFF}'
}

fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_whitespace)
}

fn first_non_nullish<'a>(obj: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a Value> {
    for k in keys {
        if let Some(v) = obj.get(*k) {
            if !v.is_null() {
                return Some(v);
            }
        }
    }
    None
}

fn num_or_default_json(v: Option<&Value>, def: f64) -> Value {
    let n = match v.filter(|x| js_truthy(x)) {
        Some(x) => js_to_number(x),
        None => def,
    };
    js_num_to_json(n)
}

fn tags_json_value(raw: Option<&Value>) -> Value {
    let parsed = json_parse(raw, json!([]));
    if parsed.is_array() {
        parsed
    } else {
        json!([])
    }
}

/// Port of `serializePanelConfig` in `server/panelConfig.ts`.
pub fn serialize_panel_config(
    conn: &Connection,
    security: &SecurityContext,
    include_secrets: bool,
) -> CoreResult<Value> {
    let cluster_rows = all_sql(
        conn,
        "SELECT * FROM clusters ORDER BY created_at ASC, rowid ASC",
        &[],
    )?;
    let mut cluster_by_id: HashMap<String, &Map<String, Value>> = HashMap::new();
    for c in &cluster_rows {
        cluster_by_id.insert(str_or_empty(c.get("id")), c);
    }

    let mut clusters = Vec::new();
    for c in &cluster_rows {
        if c.get("is_demo").map(js_truthy).unwrap_or(false) {
            continue;
        }
        let mut obj = Map::new();
        obj.insert("name".to_string(), json!(str_or_empty(c.get("name"))));
        obj.insert("description".to_string(), json!(str_or_empty(c.get("description"))));
        obj.insert(
            "color".to_string(),
            json!(match c.get("color").filter(|v| js_truthy(v)) {
                Some(v) => js_string(v),
                None => "#35d6c1".to_string(),
            }),
        );
        obj.insert("tags".to_string(), tags_json_value(c.get("tags_json")));
        clusters.push(Value::Object(obj));
    }

    let all_node_rows = all_sql(
        conn,
        "SELECT * FROM nodes ORDER BY created_at ASC, rowid ASC",
        &[],
    )?;
    let mut node_name_by_id: HashMap<String, String> = HashMap::new();
    for n in &all_node_rows {
        node_name_by_id.insert(str_or_empty(n.get("id")), str_or_empty(n.get("name")));
    }

    let mut nodes = Vec::new();
    for row in &all_node_rows {
        let is_demo = row.get("is_demo").map(js_truthy).unwrap_or(false);
        if is_demo {
            continue;
        }
        let cluster_id = str_or_empty(row.get("cluster_id"));
        let cluster_row = cluster_by_id.get(&cluster_id).copied();
        let cluster_is_demo = cluster_row
            .and_then(|c| c.get("is_demo"))
            .map(js_truthy)
            .unwrap_or(false);
        if cluster_is_demo {
            continue;
        }

        let kind = if str_or_empty(row.get("kind")) == "frpc" {
            "frpc"
        } else {
            "frps"
        };
        let server_port = match row.get("server_port") {
            None | Some(Value::Null) => Value::Null,
            Some(v) => js_num_to_json(js_to_number(v)),
        };
        let ssh_auth_type = if str_or_empty(row.get("ssh_auth_type")) == "key" {
            "key"
        } else {
            "password"
        };

        let mut node = Map::new();
        node.insert(
            "cluster".to_string(),
            json!(cluster_row.map(|c| str_or_empty(c.get("name"))).unwrap_or_default()),
        );
        node.insert("kind".to_string(), json!(kind));
        node.insert("name".to_string(), json!(str_or_empty(row.get("name"))));
        node.insert("endpoint".to_string(), json!(str_or_empty(row.get("endpoint"))));
        node.insert("username".to_string(), json!(str_or_empty(row.get("username"))));
        node.insert(
            "tlsSkipVerify".to_string(),
            json!(row.get("tls_skip_verify").map(js_truthy).unwrap_or(false)),
        );
        node.insert("timeoutMs".to_string(), num_or_default_json(row.get("timeout_ms"), 6000.0));
        node.insert("serverAddr".to_string(), json!(str_or_empty(row.get("server_addr"))));
        node.insert("serverPort".to_string(), server_port);
        node.insert("clientId".to_string(), json!(str_or_empty(row.get("client_id"))));
        node.insert("tags".to_string(), tags_json_value(row.get("tags_json")));
        node.insert(
            "sshEnabled".to_string(),
            json!(row.get("ssh_enabled").map(js_truthy).unwrap_or(false)),
        );
        node.insert("sshHost".to_string(), json!(str_or_empty(row.get("ssh_host"))));
        node.insert("sshPort".to_string(), num_or_default_json(row.get("ssh_port"), 22.0));
        node.insert("sshUser".to_string(), json!(str_or_empty(row.get("ssh_user"))));
        node.insert("sshAuthType".to_string(), json!(ssh_auth_type));
        node.insert("configPath".to_string(), json!(str_or_empty(row.get("config_path"))));
        node.insert(
            "serviceName".to_string(),
            json!(str_or_empty(row.get("service_name"))),
        );
        node.insert(
            "useSudo".to_string(),
            json!(row.get("use_sudo").map(js_truthy).unwrap_or(false)),
        );

        let upstream_raw = row.get("upstream_node_id");
        if upstream_raw.map(js_truthy).unwrap_or(false) {
            let up_id = js_string(upstream_raw.unwrap());
            if let Some(up_name) = node_name_by_id.get(&up_id) {
                node.insert("upstreamNode".to_string(), json!(up_name));
            }
        }

        if include_secrets {
            let conn_in = row_to_conn_input(row, security);
            if !conn_in.password.is_empty() {
                node.insert(KEY_PASSWORD.to_string(), json!(conn_in.password));
            }
            if !conn_in.ssh_password.is_empty() {
                node.insert(KEY_SSH_PASSWORD.to_string(), json!(conn_in.ssh_password));
            }
            if !conn_in.ssh_private_key.is_empty() {
                node.insert("sshPrivateKey".to_string(), json!(conn_in.ssh_private_key));
            }
        }

        nodes.push(Value::Object(node));
    }

    let settings = serde_json::to_value(get_settings(conn)?)?;
    let mut doc = Map::new();
    doc.insert("schema".to_string(), json!(PANEL_CONFIG_SCHEMA));
    doc.insert("version".to_string(), json!(PANEL_CONFIG_VERSION));
    doc.insert("exportedAt".to_string(), json!(now_iso()));
    doc.insert("includeSecrets".to_string(), json!(include_secrets));
    doc.insert("clusters".to_string(), Value::Array(clusters));
    doc.insert("nodes".to_string(), Value::Array(nodes));
    doc.insert("settings".to_string(), settings);
    Ok(Value::Object(doc))
}

/// Port of `formatPanelConfig` in `server/panelConfig.ts` (`yaml` uses YAML, anything else JSON).
pub fn format_panel_config(doc: &Value, format: &str) -> CoreResult<String> {
    if format == "yaml" {
        let text = serde_yaml::to_string(doc)
            .map_err(|e| CoreError::internal(format!("YAML 序列化失败：{e}")))?;
        let without_doc_marker = text
            .strip_prefix("---\n")
            .or_else(|| text.strip_prefix("---\r\n"))
            .unwrap_or(&text);
        let trimmed = without_doc_marker.trim_end_matches('\n');
        Ok(format!("{trimmed}\n"))
    } else {
        let text = serde_json::to_string_pretty(doc)?;
        Ok(format!("{text}\n"))
    }
}

fn yaml_to_json(v: &serde_yaml::Value) -> Value {
    match v {
        serde_yaml::Value::Null => Value::Null,
        serde_yaml::Value::Bool(b) => Value::Bool(*b),
        serde_yaml::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                json!(i)
            } else if let Some(u) = n.as_u64() {
                json!(u)
            } else if let Some(f) = n.as_f64() {
                serde_json::Number::from_f64(f)
                    .map(Value::Number)
                    .unwrap_or(Value::Null)
            } else {
                Value::Null
            }
        }
        serde_yaml::Value::String(s) => Value::String(s.clone()),
        serde_yaml::Value::Sequence(seq) => {
            Value::Array(seq.iter().map(yaml_to_json).collect())
        }
        serde_yaml::Value::Mapping(map) => {
            let mut out = Map::new();
            for (k, val) in map {
                let key = match k {
                    serde_yaml::Value::String(s) => s.clone(),
                    other => js_string(&yaml_to_json(other)),
                };
                out.insert(key, yaml_to_json(val));
            }
            Value::Object(out)
        }
        serde_yaml::Value::Tagged(tagged) => yaml_to_json(&tagged.value),
    }
}

/// Port of `parsePanelConfigText` in `server/panelConfig.ts`.
pub fn parse_panel_config_text(
    content: &str,
    format: Option<&Value>,
    filename: Option<&Value>,
) -> CoreResult<ParsedPanelConfig> {
    let text = content.strip_prefix('\u{FEFF}').unwrap_or(content);
    if js_trim(text).is_empty() {
        return Err(CoreError::bad_request("导入内容不能为空"));
    }
    if text.encode_utf16().count() > PANEL_CONFIG_MAX_BYTES {
        return Err(CoreError::bad_request("导入内容过大（最大 2MB）"));
    }

    let fmt_raw = format
        .and_then(Value::as_str)
        .map(js_trim)
        .unwrap_or("")
        .to_lowercase();
    let fn_name = filename
        .and_then(Value::as_str)
        .map(js_trim)
        .unwrap_or("")
        .to_lowercase();

    let resolved = if fmt_raw == "json" {
        "json"
    } else if fmt_raw == "yaml" || fmt_raw == "yml" {
        "yaml"
    } else if fn_name.ends_with(".yaml") || fn_name.ends_with(".yml") {
        "yaml"
    } else if fn_name.ends_with(".json") {
        "json"
    } else {
        let head = text.trim_start_matches(is_js_whitespace);
        if head.starts_with('{') || head.starts_with('[') {
            "json"
        } else {
            "yaml"
        }
    };

    if resolved == "json" {
        let document = serde_json::from_str::<Value>(text)
            .map_err(|e| CoreError::bad_request(format!("JSON 解析失败：{e}")))?;
        Ok(ParsedPanelConfig {
            format: "json".to_string(),
            document,
        })
    } else {
        let yv = serde_yaml::from_str::<serde_yaml::Value>(text)
            .map_err(|e| CoreError::bad_request(format!("YAML 解析失败：{e}")))?;
        Ok(ParsedPanelConfig {
            format: "yaml".to_string(),
            document: yaml_to_json(&yv),
        })
    }
}

/// Port of `normalizePanelConfigEnvelope` in `server/panelConfig.ts`.
pub fn normalize_panel_config_envelope(input: &Value) -> CoreResult<PanelConfigEnvelope> {
    let doc = input
        .as_object()
        .ok_or_else(|| CoreError::bad_request("配置文件格式错误：顶层需为对象"))?;
    if doc.get("schema").and_then(Value::as_str) != Some(PANEL_CONFIG_SCHEMA) {
        return Err(CoreError::bad_request(format!(
            "配置文件 schema 不正确，应为 {PANEL_CONFIG_SCHEMA}"
        )));
    }

    let version = match doc.get("version") {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(v) => js_to_number(v),
        None => f64::NAN,
    };
    if version != PANEL_CONFIG_VERSION as f64 {
        let v_text = str_nullish_empty(doc.get("version"));
        return Err(CoreError::bad_request(format!(
            "不支持的配置版本：{v_text}（当前仅支持版本 {PANEL_CONFIG_VERSION}）"
        )));
    }

    let clusters_raw = match doc.get("clusters") {
        None | Some(Value::Null) => Vec::new(),
        Some(v) => v
            .as_array()
            .cloned()
            .ok_or_else(|| CoreError::bad_request("配置文件 clusters 字段需为数组"))?,
    };
    let nodes_raw = match doc.get("nodes") {
        None | Some(Value::Null) => Vec::new(),
        Some(v) => v
            .as_array()
            .cloned()
            .ok_or_else(|| CoreError::bad_request("配置文件 nodes 字段需为数组"))?,
    };

    if clusters_raw.len() > PANEL_CONFIG_MAX_CLUSTERS {
        return Err(CoreError::bad_request(format!(
            "单次导入集群数量最多 {PANEL_CONFIG_MAX_CLUSTERS} 个"
        )));
    }
    if nodes_raw.len() > PANEL_CONFIG_MAX_NODES {
        return Err(CoreError::bad_request(format!(
            "单次导入节点数量最多 {PANEL_CONFIG_MAX_NODES} 个"
        )));
    }

    let mut settings: Option<Map<String, Value>> = None;
    if let Some(s) = doc.get("settings") {
        if !s.is_null() {
            let obj = s
                .as_object()
                .ok_or_else(|| CoreError::bad_request("配置文件 settings 字段需为对象"))?;
            settings = Some(obj.clone());
        }
    }

    if clusters_raw.is_empty() && nodes_raw.is_empty() && settings.is_none() {
        return Err(CoreError::bad_request(
            "配置文件不包含任何集群、节点或系统设置",
        ));
    }

    Ok(PanelConfigEnvelope {
        clusters: clusters_raw,
        nodes: nodes_raw,
        settings,
    })
}

/// Port of `normalizePanelConfigSettings` in `server/panelConfig.ts`.
pub fn normalize_panel_config_settings(
    raw: &Map<String, Value>,
) -> CoreResult<Map<String, Value>> {
    let mut out = Map::new();
    if let Some(v) = raw.get("pollIntervalSec").filter(|v| !v.is_null()) {
        let n = js_to_number(v);
        if !n.is_finite() || n < 5.0 || n > 300.0 {
            return Err(CoreError::bad_request(
                "settings.pollIntervalSec 需在 5 ~ 300 秒之间",
            ));
        }
        out.insert("pollIntervalSec".to_string(), json!(js_round(n) as i64));
    }
    if let Some(v) = raw.get("metricsRetentionHours").filter(|v| !v.is_null()) {
        let n = js_to_number(v);
        if !n.is_finite() || n < 1.0 || n > 720.0 {
            return Err(CoreError::bad_request(
                "settings.metricsRetentionHours 需在 1 ~ 720 小时之间",
            ));
        }
        out.insert("metricsRetentionHours".to_string(), json!(js_round(n) as i64));
    }
    if let Some(v) = raw.get("allowSelfSigned").filter(|v| !v.is_null()) {
        let b = v
            .as_bool()
            .ok_or_else(|| CoreError::bad_request("settings.allowSelfSigned 需为布尔值"))?;
        out.insert("allowSelfSigned".to_string(), Value::Bool(b));
    }
    if let Some(v) = raw.get("demoEnabled").filter(|v| !v.is_null()) {
        let b = v
            .as_bool()
            .ok_or_else(|| CoreError::bad_request("settings.demoEnabled 需为布尔值"))?;
        out.insert("demoEnabled".to_string(), Value::Bool(b));
    }
    Ok(out)
}

/// Port of `panelConfigFilename` in `server/panelConfig.ts` using local time.
pub fn panel_config_filename(format: &str) -> String {
    panel_config_filename_at(format, Local::now())
}

pub fn panel_config_filename_at(format: &str, date: DateTime<Local>) -> String {
    let stamp = date.format("%Y%m%d-%H%M%S");
    format!("frpcluster-panel-config-{stamp}.{format}")
}

// ---------------------------------------------------------------------------
// applyPanelConfigImport
// ---------------------------------------------------------------------------

fn pc_bool_field(raw: &Map<String, Value>, key: &str) -> CoreResult<Option<bool>> {
    let Some(v) = raw.get(key) else {
        return Ok(None);
    };
    if v.is_null() {
        return Ok(None);
    }
    match v {
        Value::Bool(b) => Ok(Some(*b)),
        Value::Number(n) => {
            let f = n.as_f64().unwrap_or(f64::NAN);
            if f == 1.0 {
                Ok(Some(true))
            } else if f == 0.0 {
                Ok(Some(false))
            } else {
                Err(CoreError::bad_request(format!("字段 {key} 需为布尔值")))
            }
        }
        Value::String(s) if s == "1" || s == "true" => Ok(Some(true)),
        Value::String(s) if s == "0" || s == "false" => Ok(Some(false)),
        _ => Err(CoreError::bad_request(format!("字段 {key} 需为布尔值"))),
    }
}

fn pc_num_field(
    raw: &Map<String, Value>,
    key: &str,
    allow_null: bool,
) -> CoreResult<Option<Value>> {
    let Some(v) = raw.get(key) else {
        return Ok(None);
    };
    if v.is_null() || v.as_str() == Some("") {
        if allow_null {
            return Ok(Some(Value::Null));
        }
        return Err(CoreError::bad_request(format!("字段 {key} 需为数字")));
    }
    let n = js_to_number(v);
    if !n.is_finite() {
        return Err(CoreError::bad_request(format!("字段 {key} 需为数字")));
    }
    Ok(Some(js_num_to_json(n)))
}

fn pc_str_field(raw: &Map<String, Value>, key: &str) -> Option<String> {
    let v = raw.get(key)?;
    let s = if v.is_null() {
        String::new()
    } else {
        js_string(v)
    };
    Some(js_trim(&s).to_string())
}

fn pc_secret_field(raw: &Map<String, Value>, key: &str) -> Option<String> {
    let v = raw.get(key)?;
    if v.is_null() {
        return None;
    }
    let s = js_string(v);
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

fn apply_one_cluster(
    conn: &Connection,
    raw_item: &Value,
) -> CoreResult<PanelConfigImportItem> {
    let raw = raw_item
        .as_object()
        .ok_or_else(|| CoreError::bad_request("分组条目需为对象"))?;
    let name = js_trim(&str_nullish_empty(raw.get("name"))).to_string();
    if name.is_empty() {
        return Err(CoreError::bad_request("缺少分组名称 name"));
    }
    if name.encode_utf16().count() > 80 {
        return Err(CoreError::bad_request("分组名称过长（最多 80 字符）"));
    }

    let existing = get_one(conn, "SELECT * FROM clusters WHERE name = ?1", &[json!(name)])?;
    if let Some(ex) = existing {
        let description = match raw.get("description").filter(|v| !v.is_null()) {
            Some(v) => js_string(v),
            None => str_or_empty(ex.get("description")),
        };
        let color = match raw.get("color").filter(|v| !v.is_null()) {
            Some(v) if is_hex_color(&js_string(v)) => js_string(v),
            _ => str_or_empty(ex.get("color")),
        };
        let tags_json = if raw.contains_key("tags") {
            json_stringify_compact(&json!(parse_tags(raw.get("tags"))))
        } else {
            str_or_empty(ex.get("tags_json"))
        };
        let ex_id = str_or_empty(ex.get("id"));
        run_sql(
            conn,
            "UPDATE clusters SET description = ?1, color = ?2, tags_json = ?3 WHERE id = ?4",
            &[json!(description), json!(color), json!(tags_json), json!(ex_id)],
        )?;
        Ok(PanelConfigImportItem::new("cluster", &name, "updated").with_id(&ex_id))
    } else {
        let count = count_row(conn, "SELECT COUNT(*) AS c FROM clusters", &[])?;
        let id = uuid();
        let color = match raw.get("color").filter(|v| !v.is_null()) {
            Some(v) if is_hex_color(&js_string(v)) => js_string(v),
            _ => PALETTE[(count.max(0) as usize) % PALETTE.len()].to_string(),
        };
        let description = match raw.get("description").filter(|v| !v.is_null()) {
            Some(v) => js_string(v),
            None => String::new(),
        };
        let tags = parse_tags(raw.get("tags"));
        run_sql(
            conn,
            "INSERT INTO clusters (id, name, code, environment, region, description, color, tags_json, is_demo, created_at)
             VALUES (?1, ?2, '', '', '', ?3, ?4, ?5, 0, ?6)",
            &[
                json!(id),
                json!(name),
                json!(description),
                json!(color),
                json!(json_stringify_compact(&json!(tags))),
                json!(now_iso()),
            ],
        )?;
        Ok(PanelConfigImportItem::new("cluster", &name, "created").with_id(&id))
    }
}

struct PendingUpstream {
    node_id: String,
    node_name: String,
    r#ref: Option<String>,
    cluster_id: String,
}

struct NodeItemOutcome {
    nodes_created: i64,
    nodes_updated: i64,
    auto_cluster_item: Option<PanelConfigImportItem>,
    node_item: PanelConfigImportItem,
    pending: Option<PendingUpstream>,
}

fn apply_one_node(
    conn: &Connection,
    raw_item: &Value,
    security: &SecurityContext,
) -> CoreResult<NodeItemOutcome> {
    let raw = raw_item
        .as_object()
        .ok_or_else(|| CoreError::bad_request("节点条目需为对象"))?;
    let kind_raw = first_non_nullish(raw, &["kind", "type"])
        .map(js_string)
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    let kind = match kind_raw.as_str() {
        "frps" => "frps",
        "frpc" => "frpc",
        _ => return Err(CoreError::bad_request("节点类型 kind 必须为 frps 或 frpc")),
    };
    let name = js_trim(&str_nullish_empty(raw.get("name"))).to_string();
    if name.is_empty() {
        return Err(CoreError::bad_request("缺少节点名称 name"));
    }
    if name.encode_utf16().count() > 120 {
        return Err(CoreError::bad_request("节点名称过长（最多 120 字符）"));
    }
    let endpoint_raw = first_non_nullish(raw, &["endpoint", "url", "adminUrl"])
        .map(js_string)
        .unwrap_or_default()
        .trim()
        .to_string();
    if endpoint_raw.is_empty() {
        return Err(CoreError::bad_request("缺少管理地址 endpoint"));
    }
    let endpoint = safe_endpoint_or_400(&endpoint_raw)?;
    let cluster_ref = first_non_nullish(
        raw,
        &[
            "group",
            "groupName",
            "cluster",
            "clusterName",
            "clusterId",
            "groupId",
        ],
    )
    .map(js_string)
    .unwrap_or_default()
    .trim()
    .to_string();

    let username = pc_str_field(raw, "username");
    let admin_password = pc_secret_field(raw, KEY_PASSWORD);
    let tls_skip_verify = pc_bool_field(raw, "tlsSkipVerify")?;
    let timeout_ms = pc_num_field(raw, "timeoutMs", false)?;
    let server_addr = pc_str_field(raw, "serverAddr");
    let server_port = pc_num_field(raw, "serverPort", true)?;
    let client_id = pc_str_field(raw, "clientId");
    let tags: Option<Vec<String>> = if raw.contains_key("tags") {
        Some(parse_tags(raw.get("tags")))
    } else {
        None
    };
    let ssh_enabled = pc_bool_field(raw, "sshEnabled")?;
    let ssh_host = pc_str_field(raw, "sshHost");
    let ssh_port = pc_num_field(raw, "sshPort", false)?;
    let ssh_user = pc_str_field(raw, "sshUser");
    let ssh_auth_type_raw = pc_str_field(raw, "sshAuthType");
    if let Some(sat) = &ssh_auth_type_raw {
        if sat != "password" && sat != "key" {
            return Err(CoreError::bad_request(
                "sshAuthType 必须为 password 或 key",
            ));
        }
    }
    let ssh_password = pc_secret_field(raw, KEY_SSH_PASSWORD);
    let ssh_private_key = pc_secret_field(raw, "sshPrivateKey");
    let config_path = pc_str_field(raw, "configPath");
    let service_name = pc_str_field(raw, "serviceName");
    let use_sudo = pc_bool_field(raw, "useSudo")?;

    let mut cluster_row = if !cluster_ref.is_empty() {
        get_one(
            conn,
            "SELECT * FROM clusters WHERE name = ?1 OR id = ?2",
            &[json!(cluster_ref), json!(cluster_ref)],
        )?
    } else {
        None
    };
    let mut existing = get_one(
        conn,
        "SELECT * FROM nodes WHERE endpoint = ?1 AND kind = ?2",
        &[json!(endpoint), json!(kind)],
    )?;
    if existing.is_none() {
        if let Some(cr) = &cluster_row {
            let by_name = get_one(
                conn,
                "SELECT * FROM nodes WHERE cluster_id = ?1 AND name = ?2",
                &[cr.get("id").cloned().unwrap_or(Value::Null), json!(name)],
            )?;
            if let Some(bn) = by_name {
                let by_kind = str_or_empty(bn.get("kind"));
                if by_kind != kind {
                    return Err(CoreError::bad_request(format!(
                        "节点「{name}」已存在且类型为 {by_kind}，与导入配置的 {kind} 不一致"
                    )));
                }
                existing = Some(bn);
            }
        }
    }

    let eff_ssh_enabled = ssh_enabled.unwrap_or_else(|| {
        existing
            .as_ref()
            .and_then(|r| r.get("ssh_enabled"))
            .map(js_truthy)
            .unwrap_or(false)
    });
    if eff_ssh_enabled {
        let eff_cp = config_path.clone().unwrap_or_else(|| {
            existing
                .as_ref()
                .map(|r| str_or_empty(r.get("config_path")))
                .unwrap_or_default()
        });
        let eff_svc = service_name.clone().unwrap_or_else(|| {
            existing
                .as_ref()
                .map(|r| str_or_empty(r.get("service_name")))
                .unwrap_or_default()
        });
        validate_ssh_config_path(&eff_cp, kind)?;
        validate_service_name(&eff_svc, kind)?;
    }

    let mut auto_cluster_item: Option<PanelConfigImportItem> = None;
    let cluster_id: String = if !cluster_ref.is_empty() {
        if let Some(cr) = &cluster_row {
            str_or_empty(cr.get("id"))
        } else {
            let mut lookup = Map::new();
            lookup.insert("cluster".to_string(), json!(cluster_ref));
            let cid = resolve_cluster_for_node(conn, &lookup, true, None)?;
            cluster_row = get_one(conn, "SELECT * FROM clusters WHERE id = ?1", &[json!(cid)])?;
            let _ = cluster_row;
            auto_cluster_item = Some(
                PanelConfigImportItem::new("cluster", &cluster_ref, "created").with_id(&cid),
            );
            cid
        }
    } else if let Some(ex) = &existing {
        str_or_empty(ex.get("cluster_id"))
    } else {
        return Err(CoreError::bad_request("缺少所属分组 cluster"));
    };

    let (node_id, nodes_created, nodes_updated, item_status) = if let Some(ex) = &existing {
        let mut update_input = Map::new();
        update_input.insert("name".to_string(), json!(name));
        update_input.insert("endpoint".to_string(), json!(endpoint));
        update_input.insert("clusterId".to_string(), json!(cluster_id));
        if let Some(v) = &username {
            update_input.insert("username".to_string(), json!(v));
        }
        if let Some(v) = &admin_password {
            update_input.insert(KEY_PASSWORD.to_string(), json!(v));
        }
        if let Some(v) = tls_skip_verify {
            update_input.insert("tlsSkipVerify".to_string(), json!(v));
        }
        if let Some(v) = &timeout_ms {
            if !v.is_null() {
                update_input.insert("timeoutMs".to_string(), v.clone());
            }
        }
        if let Some(v) = &server_addr {
            update_input.insert("serverAddr".to_string(), json!(v));
        }
        if let Some(v) = &server_port {
            update_input.insert("serverPort".to_string(), v.clone());
        }
        if let Some(v) = &client_id {
            update_input.insert("clientId".to_string(), json!(v));
        }
        if let Some(v) = &tags {
            update_input.insert("tags".to_string(), json!(v));
        }
        if let Some(v) = ssh_enabled {
            update_input.insert("sshEnabled".to_string(), json!(v));
        }
        if let Some(v) = &ssh_host {
            update_input.insert("sshHost".to_string(), json!(v));
        }
        if let Some(v) = &ssh_port {
            if !v.is_null() {
                update_input.insert("sshPort".to_string(), v.clone());
            }
        }
        if let Some(v) = &ssh_user {
            update_input.insert("sshUser".to_string(), json!(v));
        }
        if let Some(v) = &ssh_auth_type_raw {
            update_input.insert("sshAuthType".to_string(), json!(v));
        }
        if let Some(v) = &ssh_password {
            update_input.insert(KEY_SSH_PASSWORD.to_string(), json!(v));
        }
        if let Some(v) = &ssh_private_key {
            update_input.insert("sshPrivateKey".to_string(), json!(v));
        }
        if let Some(v) = &config_path {
            update_input.insert("configPath".to_string(), json!(v));
        }
        if let Some(v) = &service_name {
            update_input.insert("serviceName".to_string(), json!(v));
        }
        if let Some(v) = use_sudo {
            update_input.insert("useSudo".to_string(), json!(v));
        }
        update_node_record(conn, ex, &update_input, security)?;
        let nid = str_or_empty(ex.get("id"));
        (nid, 0_i64, 1_i64, "updated")
    } else {
        let mut input = Map::new();
        input.insert("kind".to_string(), json!(kind));
        input.insert("name".to_string(), json!(name));
        input.insert("endpoint".to_string(), json!(endpoint));
        input.insert("clusterId".to_string(), json!(cluster_id));
        input.insert("username".to_string(), json!(username.unwrap_or_default()));
        input.insert(KEY_PASSWORD.to_string(), json!(admin_password.unwrap_or_default()));
        input.insert("tlsSkipVerify".to_string(), json!(tls_skip_verify.unwrap_or(false)));
        input.insert("timeoutMs".to_string(), timeout_ms.unwrap_or(json!(6000)));
        input.insert("serverAddr".to_string(), json!(server_addr.unwrap_or_default()));
        input.insert("serverPort".to_string(), server_port.unwrap_or(Value::Null));
        input.insert("clientId".to_string(), json!(client_id.unwrap_or_default()));
        input.insert("tags".to_string(), json!(tags.unwrap_or_default()));
        input.insert("sshEnabled".to_string(), json!(ssh_enabled.unwrap_or(false)));
        input.insert("sshHost".to_string(), json!(ssh_host.unwrap_or_default()));
        input.insert("sshPort".to_string(), ssh_port.unwrap_or(json!(22)));
        input.insert("sshUser".to_string(), json!(ssh_user.unwrap_or_default()));
        input.insert(
            "sshAuthType".to_string(),
            json!(ssh_auth_type_raw.unwrap_or_else(|| "password".to_string())),
        );
        input.insert(KEY_SSH_PASSWORD.to_string(), json!(ssh_password.unwrap_or_default()));
        input.insert(
            "sshPrivateKey".to_string(),
            json!(ssh_private_key.unwrap_or_default()),
        );
        input.insert("configPath".to_string(), json!(config_path.unwrap_or_default()));
        input.insert(
            "serviceName".to_string(),
            json!(service_name.unwrap_or_default()),
        );
        input.insert("useSudo".to_string(), json!(use_sudo.unwrap_or(false)));

        let opts = NodeRecordOptions {
            allow_auto_cluster: false,
            fallback_cluster_id: Some(cluster_id.clone()),
        };
        let created = insert_node_record(conn, &input, &opts, security)?;
        (created.id, 1_i64, 0_i64, "created")
    };

    let node_item =
        PanelConfigImportItem::new("node", &name, item_status).with_id(&node_id);

    let pending = if raw.contains_key("upstreamNode") || raw.contains_key("upstreamNodeId") {
        let src = if raw.contains_key("upstreamNode") {
            raw.get("upstreamNode")
        } else {
            raw.get("upstreamNodeId")
        };
        let r = match src {
            None | Some(Value::Null) => None,
            Some(v) => {
                let s = js_string(v).trim().to_string();
                if s.is_empty() {
                    None
                } else {
                    Some(s)
                }
            }
        };
        Some(PendingUpstream {
            node_id: node_id.clone(),
            node_name: name.clone(),
            r#ref: r,
            cluster_id: cluster_id.clone(),
        })
    } else {
        None
    };

    Ok(NodeItemOutcome {
        nodes_created,
        nodes_updated,
        auto_cluster_item,
        node_item,
        pending,
    })
}

fn resolve_pending_upstreams(
    conn: &Connection,
    pending: &[PendingUpstream],
    warnings: &mut Vec<String>,
) -> CoreResult<()> {
    for p in pending {
        match &p.r#ref {
            None => {
                let cur = get_one(
                    conn,
                    "SELECT upstream_node_id FROM nodes WHERE id = ?1",
                    &[json!(p.node_id)],
                )?;
                let has_up = cur
                    .as_ref()
                    .and_then(|r| r.get("upstream_node_id"))
                    .map(js_truthy)
                    .unwrap_or(false);
                if has_up {
                    run_sql(
                        conn,
                        "UPDATE nodes SET upstream_node_id = NULL, updated_at = ?1 WHERE id = ?2",
                        &[json!(now_iso()), json!(p.node_id)],
                    )?;
                }
            }
            Some(r) => {
                let mut target = get_one(
                    conn,
                    "SELECT id FROM nodes WHERE kind = 'frps' AND name = ?1 AND cluster_id = ?2 AND id != ?3 ORDER BY created_at ASC LIMIT 1",
                    &[json!(r), json!(p.cluster_id), json!(p.node_id)],
                )?;
                if target.is_none() {
                    target = get_one(
                        conn,
                        "SELECT id FROM nodes WHERE kind = 'frps' AND name = ?1 AND id != ?2 ORDER BY created_at ASC LIMIT 1",
                        &[json!(r), json!(p.node_id)],
                    )?;
                }
                if target.is_none() {
                    target = get_one(
                        conn,
                        "SELECT id FROM nodes WHERE kind = 'frps' AND id = ?1 AND id != ?2",
                        &[json!(r), json!(p.node_id)],
                    )?;
                }
                if let Some(t) = target {
                    let tid = str_or_empty(t.get("id"));
                    run_sql(
                        conn,
                        "UPDATE nodes SET upstream_node_id = ?1, updated_at = ?2 WHERE id = ?3",
                        &[json!(tid), json!(now_iso()), json!(p.node_id)],
                    )?;
                } else {
                    let wrong_kind = get_one(
                        conn,
                        "SELECT id, kind FROM nodes WHERE name = ?1 AND id != ?2 LIMIT 1",
                        &[json!(r), json!(p.node_id)],
                    )?;
                    if wrong_kind.is_some() {
                        warnings.push(format!(
                            "节点「{}」引用的上游节点「{r}」不是 frps 类型，已忽略",
                            p.node_name
                        ));
                    } else {
                        warnings.push(format!(
                            "节点「{}」引用的上游节点「{r}」不存在，已忽略",
                            p.node_name
                        ));
                    }
                }
            }
        }
    }
    Ok(())
}

/// Port of `applyPanelConfigImport` in `server/app.ts`. Runs in a transaction on `conn`;
/// per-item savepoints isolate failed items; `dry_run` rolls back the outer transaction.
pub fn apply_panel_config_import(
    conn: &Connection,
    envelope: &PanelConfigEnvelope,
    opts: &ApplyImportOptions,
    security: &SecurityContext,
) -> CoreResult<PanelConfigImportResult> {
    let mut tx = conn.unchecked_transaction()?;
    let mut result = PanelConfigImportResult {
        dry_run: opts.dry_run,
        format: opts.format.clone(),
        clusters: PanelConfigCounts::default(),
        nodes: PanelConfigCounts::default(),
        settings_applied: false,
        warnings: Vec::new(),
        items: Vec::new(),
    };
    let mut pending_upstream: Vec<PendingUpstream> = Vec::new();

    for (i, raw_item) in envelope.clusters.iter().enumerate() {
        let fallback_name = match raw_item.as_object() {
            Some(obj) => {
                let n = js_trim(&str_nullish_empty(obj.get("name"))).to_string();
                if !n.is_empty() {
                    n
                } else {
                    format!("分组 #{}", i + 1)
                }
            }
            None => format!("分组 #{}", i + 1),
        };

        let mut sp = tx.savepoint()?;
        let res = apply_one_cluster(&sp, raw_item);
        match res {
            Ok(item) => {
                sp.commit()?;
                if item.status == "created" {
                    result.clusters.created += 1;
                } else if item.status == "updated" {
                    result.clusters.updated += 1;
                }
                result.items.push(item);
            }
            Err(err) => {
                let _ = sp.rollback();
                result.clusters.failed += 1;
                result.items.push(
                    PanelConfigImportItem::new("cluster", &fallback_name, "failed")
                        .with_error(&err.message),
                );
            }
        }
    }

    for (i, raw_item) in envelope.nodes.iter().enumerate() {
        let raw_name = match raw_item.as_object() {
            Some(obj) => js_trim(&str_nullish_empty(obj.get("name"))).to_string(),
            None => String::new(),
        };
        let fallback = if !raw_name.is_empty() {
            raw_name
        } else {
            format!("节点 #{}", i + 1)
        };

        let mut sp = tx.savepoint()?;
        let res = apply_one_node(&sp, raw_item, security);
        match res {
            Ok(out) => {
                sp.commit()?;
                if let Some(ac_item) = out.auto_cluster_item {
                    result.clusters.created += 1;
                    result.items.push(ac_item);
                }
                result.nodes.created += out.nodes_created;
                result.nodes.updated += out.nodes_updated;
                result.items.push(out.node_item);
                if let Some(p) = out.pending {
                    pending_upstream.push(p);
                }
            }
            Err(err) => {
                let _ = sp.rollback();
                result.nodes.failed += 1;
                result.items.push(
                    PanelConfigImportItem::new("node", &fallback, "failed")
                        .with_error(&err.message),
                );
            }
        }
    }

    resolve_pending_upstreams(&tx, &pending_upstream, &mut result.warnings)?;

    if let Some(settings_raw) = &envelope.settings {
        if !opts.include_settings {
            result.items.push(
                PanelConfigImportItem::new("settings", "系统设置", "skipped")
                    .with_error("已选择不导入系统设置"),
            );
        } else if opts.role != "admin" {
            result.items.push(
                PanelConfigImportItem::new("settings", "系统设置", "skipped")
                    .with_error("仅管理员可导入系统设置，已跳过"),
            );
            result
                .warnings
                .push("当前账号非管理员，系统设置未导入".to_string());
        } else {
            match normalize_panel_config_settings(settings_raw) {
                Ok(partial) => {
                    if partial.is_empty() {
                        result.items.push(
                            PanelConfigImportItem::new("settings", "系统设置", "skipped")
                                .with_error("未包含可识别的系统设置字段"),
                        );
                    } else {
                        save_settings(&tx, &Value::Object(partial))?;
                        result.settings_applied = true;
                        result.items.push(PanelConfigImportItem::new(
                            "settings",
                            "系统设置",
                            "updated",
                        ));
                    }
                }
                Err(err) => {
                    result.items.push(
                        PanelConfigImportItem::new("settings", "系统设置", "failed")
                            .with_error(&err.message),
                    );
                    result
                        .warnings
                        .push(format!("系统设置导入失败：{}", err.message));
                }
            }
        }
    }

    if opts.dry_run {
        tx.rollback()?;
    } else {
        tx.commit()?;
    }
    Ok(result)
}

// ---------------------------------------------------------------------------
// HTTP handlers
// ---------------------------------------------------------------------------

pub async fn export_panel_config(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let mut format_raw = qstr(req.query.get("format")).to_lowercase();
    if format_raw.is_empty() {
        format_raw = "json".to_string();
    }
    if format_raw != "json" && format_raw != "yaml" && format_raw != "yml" {
        return Err(CoreError::bad_request("导出格式仅支持 json 或 yaml"));
    }
    let format = if format_raw == "json" { "json" } else { "yaml" };

    let secrets_raw = qstr(req.query.get("includeSecrets")).to_lowercase();
    let include_secrets = secrets_raw == "true" || secrets_raw == "1";
    if include_secrets && ctx.role() != "admin" {
        return Err(CoreError::forbidden(
            "仅管理员可导出包含密码/SSH 凭据的配置",
        ));
    }

    let sec = core.security.clone();
    let fmt_owned = format.to_string();
    let (doc, content, filename) = core
        .db
        .run(move |conn| {
            let doc = serialize_panel_config(conn, &sec, include_secrets)?;
            let content = format_panel_config(&doc, &fmt_owned)?;
            let filename = panel_config_filename(&fmt_owned);
            Ok((doc, content, filename))
        })
        .await?;

    let clusters_len = doc
        .get("clusters")
        .and_then(Value::as_array)
        .map(|a| a.len())
        .unwrap_or(0);
    let nodes_len = doc
        .get("nodes")
        .and_then(Value::as_array)
        .map(|a| a.len())
        .unwrap_or(0);

    let detail = format!(
        "导出 {} 面板数据配置：{} 个分组 / {} 个节点{}",
        format.to_uppercase(),
        clusters_len,
        nodes_len,
        if include_secrets {
            "（含凭据明文）"
        } else {
            "（不含凭据）"
        }
    );
    let user_id = ctx.user.as_ref().map(|u| u.id.clone());
    let username = ctx.username();
    let target_name = filename.clone();
    core.db
        .run(move |conn| {
            let mut audit = json!({
                "username": username,
                "action": "panel_config.export",
                "resourceType": "panel_config",
                "targetName": target_name,
                "detail": detail,
                "ip": LOCAL_IP,
            });
            if let Some(uid) = user_id {
                audit["userId"] = json!(uid);
            }
            write_audit(conn, &audit)?;
            Ok(())
        })
        .await?;

    let content_type = if format == "json" {
        "application/json; charset=utf-8"
    } else {
        "application/yaml; charset=utf-8"
    };
    Ok(ApiResponse::text(
        200,
        content_type,
        Some(&filename),
        content,
    ))
}

pub async fn import_panel_config(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let body = body_obj(&req.body);
    let dry_run = body.get("dryRun") == Some(&json!(true))
        || body.get("dryRun").and_then(Value::as_str) == Some("true");
    let include_settings = body.get("includeSettings") != Some(&Value::Bool(false));

    let has_content = match body.get("content") {
        None | Some(Value::Null) => false,
        Some(Value::String(s)) if s.is_empty() => false,
        Some(_) => true,
    };

    let parsed = if has_content {
        let content_str = body.get("content").and_then(Value::as_str).unwrap_or("");
        parse_panel_config_text(content_str, body.get("format"), body.get("filename"))?
    } else if body.contains_key("document") || body.contains_key("data") {
        let format_raw = match body.get("format").filter(|v| js_truthy(v)) {
            Some(v) => js_string(v),
            None => "json".to_string(),
        };
        let format_raw = format_raw.trim().to_lowercase();
        if !format_raw.is_empty()
            && format_raw != "json"
            && format_raw != "yaml"
            && format_raw != "yml"
        {
            return Err(CoreError::bad_request("导入格式仅支持 json 或 yaml"));
        }
        let format = if format_raw == "yaml" || format_raw == "yml" {
            "yaml"
        } else {
            "json"
        };
        let document = match body.get("document") {
            None | Some(Value::Null) => body.get("data").cloned().unwrap_or(Value::Null),
            Some(v) => v.clone(),
        };
        ParsedPanelConfig {
            format: format.to_string(),
            document,
        }
    } else {
        return Err(CoreError::bad_request(
            "请提供导入配置内容 content 或 document",
        ));
    };

    let envelope = normalize_panel_config_envelope(&parsed.document)?;
    let opts = ApplyImportOptions {
        format: parsed.format.clone(),
        role: ctx.role().to_string(),
        dry_run,
        include_settings,
    };
    let sec = core.security.clone();

    let result = core
        .db
        .run(move |conn| apply_panel_config_import(conn, &envelope, &opts, &sec))
        .await?;

    if !dry_run {
        let changed_nodes = result.nodes.created + result.nodes.updated;
        let changed_clusters = result.clusters.created + result.clusters.updated;
        let failed = result.nodes.failed + result.clusters.failed;
        let fmt_upper = result.format.to_uppercase();
        let detail = format!(
            "分组 新增 {}/更新 {}/失败 {}；节点 新增 {}/更新 {}/失败 {}{}",
            result.clusters.created,
            result.clusters.updated,
            result.clusters.failed,
            result.nodes.created,
            result.nodes.updated,
            result.nodes.failed,
            if result.settings_applied {
                "；已导入系统设置"
            } else {
                ""
            }
        );
        let target_name = format!("导入面板数据配置（{fmt_upper}）");
        let status = if failed > 0 { "info" } else { "success" };
        let user_id = ctx.user.as_ref().map(|u| u.id.clone());
        let username = ctx.username();

        core.db
            .run(move |conn| {
                let mut audit = json!({
                    "username": username,
                    "action": "panel_config.import",
                    "resourceType": "panel_config",
                    "targetName": target_name,
                    "status": status,
                    "detail": detail,
                    "ip": LOCAL_IP,
                });
                if let Some(uid) = user_id {
                    audit["userId"] = json!(uid);
                }
                write_audit(conn, &audit)?;
                Ok(())
            })
            .await?;

        if changed_nodes > 0 || changed_clusters > 0 {
            core.broadcast("nodes");
        }
        if changed_nodes > 0 || changed_clusters > 0 || result.settings_applied {
            core.broadcast("overview");
        }
    }

    Ok(ApiResponse::ok(serde_json::to_value(&result)?))
}

pub fn routes() -> Vec<(&'static str, &'static str, crate::api::HandlerFn)> {
    vec![
        ("GET", "/panel-config/export", boxed_handler(export_panel_config)),
        ("POST", "/panel-config/import", boxed_handler(import_panel_config)),
    ]
}
