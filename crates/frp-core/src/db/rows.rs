use super::{all_sql, get_one, run_sql, NodeConnInput};
use crate::db::schema::ensure_default_cluster;
use crate::error::{CoreError, CoreResult};
use crate::jsutil::{
    json_stringify_compact, js_round, js_string, js_to_number, js_truthy, now_iso, str_or_empty,
    utf16_prefix, uuid,
};
use crate::model::*;
use crate::security::{decrypt_secret, encrypt_secret, hash_password, SecurityContext};
use rusqlite::Connection;
use serde_json::{json, Map, Value};

pub fn json_parse(raw: Option<&Value>, fallback: Value) -> Value {
    let Some(Value::String(s)) = raw else {
        return fallback;
    };
    if s.is_empty() {
        return fallback;
    }
    match serde_json::from_str::<Value>(s) {
        Ok(v) if !v.is_null() => v,
        _ => fallback,
    }
}

fn s(row: &Map<String, Value>, key: &str) -> String {
    str_or_empty(row.get(key))
}

fn s_truthy_or(row: &Map<String, Value>, key: &str, default: &str) -> String {
    match row.get(key) {
        Some(v) if js_truthy(v) => js_string(v),
        _ => default.to_string(),
    }
}

fn opt_truthy_string(row: &Map<String, Value>, key: &str) -> Option<String> {
    match row.get(key) {
        Some(v) if js_truthy(v) => Some(js_string(v)),
        _ => None,
    }
}

fn opt_null_string(row: &Map<String, Value>, key: &str) -> Option<String> {
    match row.get(key) {
        None | Some(Value::Null) => None,
        Some(v) if js_truthy(v) => Some(js_string(v)),
        _ => None,
    }
}

fn num_default(row: &Map<String, Value>, key: &str, default: i64) -> i64 {
    match row.get(key) {
        None | Some(Value::Null) => default,
        Some(v) => {
            let n = js_to_number(v);
            if n.is_finite() {
                n as i64
            } else {
                default
            }
        }
    }
}

fn opt_num(row: &Map<String, Value>, key: &str) -> Option<i64> {
    match row.get(key) {
        None | Some(Value::Null) => None,
        Some(v) => {
            let n = js_to_number(v);
            if n.is_finite() {
                Some(n as i64)
            } else {
                None
            }
        }
    }
}

pub fn default_capabilities(kind: &str, ssh_enabled: bool) -> NodeCapabilities {
    NodeCapabilities {
        api: false,
        store: false,
        store_visitor: Some(false),
        ssh: ssh_enabled,
        config_read: kind == "frpc" || ssh_enabled,
        config_write: kind == "frpc" || ssh_enabled,
        restart: ssh_enabled,
        clear_offline: kind == "frps",
    }
}

pub fn default_summary() -> NodeSummary {
    NodeSummary::default()
}

pub fn is_default_cluster_row(row: &Map<String, Value>) -> bool {
    s(row, "id") == DEFAULT_CLUSTER_ID || s(row, "name") == DEFAULT_CLUSTER_NAME
}

pub const NODE_JOIN_SELECT: &str = r#"
  SELECT n.*, c.name AS cluster_name, c.color AS cluster_color,
    s.status AS st_status, s.latency_ms AS st_latency_ms, s.version AS st_version,
    s.last_seen_at AS st_last_seen_at, s.checked_at AS st_checked_at, s.error AS st_error,
    s.capabilities_json AS st_capabilities_json, s.summary_json AS st_summary_json,
    s.server_info_json AS st_server_info_json, s.proxies_json AS st_proxies_json,
    s.clients_json AS st_clients_json, s.store_proxies_json AS st_store_proxies_json
  FROM nodes n
  LEFT JOIN clusters c ON c.id = n.cluster_id
  LEFT JOIN node_states s ON s.node_id = n.id
"#;

pub fn row_to_node_dto(row: &Map<String, Value>) -> NodeDto {
    let kind = s(row, "kind");
    let ssh_enabled = row.get("ssh_enabled").map(js_truthy).unwrap_or(false);
    let caps_raw = json_parse(row.get("st_capabilities_json"), json!({}));
    let mut caps_map = serde_json::to_value(default_capabilities(&kind, ssh_enabled))
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    if let Some(obj) = caps_raw.as_object() {
        for (k, v) in obj {
            caps_map.insert(k.clone(), v.clone());
        }
    }
    let caps_ssh = ssh_enabled
        || caps_raw
            .get("ssh")
            .map(js_truthy)
            .unwrap_or(false);
    caps_map.insert("ssh".to_string(), Value::Bool(caps_ssh));
    let capabilities: NodeCapabilities =
        serde_json::from_value(Value::Object(caps_map)).unwrap_or_else(|_| default_capabilities(&kind, ssh_enabled));

    let mut sum_map = serde_json::to_value(default_summary())
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    if let Some(obj) = json_parse(row.get("st_summary_json"), json!({})).as_object() {
        for (k, v) in obj {
            sum_map.insert(k.clone(), v.clone());
        }
    }
    let summary: NodeSummary = serde_json::from_value(Value::Object(sum_map)).unwrap_or_default();
    let created_at = s(row, "created_at");

    NodeDto {
        id: s(row, "id"),
        cluster_id: s(row, "cluster_id"),
        cluster_name: s_truthy_or(row, "cluster_name", ""),
        cluster_color: opt_truthy_string(row, "cluster_color"),
        kind,
        name: s(row, "name"),
        endpoint: s(row, "endpoint"),
        username: s_truthy_or(row, "username", ""),
        has_password: row.get("password_enc").map(js_truthy).unwrap_or(false),
        tls_skip_verify: row.get("tls_skip_verify").map(js_truthy).unwrap_or(false),
        timeout_ms: num_default(row, "timeout_ms", 6000),
        server_addr: s_truthy_or(row, "server_addr", ""),
        server_port: opt_num(row, "server_port"),
        client_id: s_truthy_or(row, "client_id", ""),
        upstream_node_id: opt_truthy_string(row, "upstream_node_id"),
        tags: serde_json::from_value(json_parse(row.get("tags_json"), json!([]))).unwrap_or_default(),
        is_demo: row.get("is_demo").map(js_truthy).unwrap_or(false),
        ssh_enabled,
        ssh_host: s_truthy_or(row, "ssh_host", ""),
        ssh_port: num_default(row, "ssh_port", 22),
        ssh_user: s_truthy_or(row, "ssh_user", ""),
        ssh_auth_type: if s(row, "ssh_auth_type") == "key" {
            "key".to_string()
        } else {
            "password".to_string()
        },
        has_ssh_secret: row.get("ssh_password_enc").map(js_truthy).unwrap_or(false)
            || row.get("ssh_key_enc").map(js_truthy).unwrap_or(false),
        config_path: s_truthy_or(row, "config_path", ""),
        service_name: s_truthy_or(row, "service_name", ""),
        use_sudo: row.get("use_sudo").map(js_truthy).unwrap_or(false),
        status: s_truthy_or(row, "st_status", "unknown"),
        latency_ms: opt_num(row, "st_latency_ms"),
        version: s_truthy_or(row, "st_version", ""),
        last_seen_at: opt_null_string(row, "st_last_seen_at"),
        checked_at: opt_null_string(row, "st_checked_at"),
        error: s_truthy_or(row, "st_error", ""),
        capabilities,
        summary,
        updated_at: s_truthy_or(row, "updated_at", &created_at),
        created_at,
    }
}

pub fn get_node_dto(conn: &Connection, id: &str) -> CoreResult<Option<NodeDto>> {
    let sql = format!("{NODE_JOIN_SELECT} WHERE n.id = ?1");
    Ok(get_one(conn, &sql, &[json!(id)])?.as_ref().map(row_to_node_dto))
}

pub fn list_node_dtos(conn: &Connection) -> CoreResult<Vec<NodeDto>> {
    let sql = format!("{NODE_JOIN_SELECT} ORDER BY n.created_at ASC, n.rowid ASC");
    Ok(all_sql(conn, &sql, &[])?
        .iter()
        .map(row_to_node_dto)
        .collect())
}

pub fn get_node_raw(conn: &Connection, id: &str) -> CoreResult<Option<Map<String, Value>>> {
    get_one(conn, "SELECT * FROM nodes WHERE id = ?1", &[json!(id)])
}

pub fn get_node_state_row(conn: &Connection, node_id: &str) -> CoreResult<Option<Map<String, Value>>> {
    get_one(conn, "SELECT * FROM node_states WHERE node_id = ?1", &[json!(node_id)])
}

pub fn row_to_conn_input(row: &Map<String, Value>, security: &SecurityContext) -> NodeConnInput {
    let dec = |key: &str| -> String {
        let v = s(row, key);
        if v.is_empty() {
            return String::new();
        }
        decrypt_secret(&v, security).unwrap_or_default()
    };
    let endpoint = s(row, "endpoint");
    NodeConnInput {
        id: s(row, "id"),
        kind: s(row, "kind"),
        name: s(row, "name"),
        endpoint: endpoint.clone(),
        username: s_truthy_or(row, "username", ""),
        password: dec("password_enc"),
        tls_skip_verify: row.get("tls_skip_verify").map(js_truthy).unwrap_or(false),
        timeout_ms: row.get("timeout_ms").filter(|v| js_truthy(v)).map(js_to_number).unwrap_or(6000.0) as i64,
        is_demo: row.get("is_demo").map(js_truthy).unwrap_or(false) || endpoint.starts_with("demo://"),
        client_id: s_truthy_or(row, "client_id", ""),
        server_addr: s_truthy_or(row, "server_addr", ""),
        server_port: opt_num(row, "server_port"),
        ssh_enabled: row.get("ssh_enabled").map(js_truthy).unwrap_or(false),
        ssh_host: s_truthy_or(row, "ssh_host", ""),
        ssh_port: {
            let p = num_default(row, "ssh_port", 22);
            if p == 0 { 22 } else { p }
        },
        ssh_user: s_truthy_or(row, "ssh_user", ""),
        ssh_password: dec("ssh_password_enc"),
        ssh_private_key: dec("ssh_key_enc"),
        ssh_auth_type: if s(row, "ssh_auth_type") == "key" {
            "key".to_string()
        } else {
            "password".to_string()
        },
        config_path: s_truthy_or(row, "config_path", ""),
        service_name: s_truthy_or(row, "service_name", ""),
        use_sudo: row.get("use_sudo").map(js_truthy).unwrap_or(false),
    }
}

fn val_or(prev: &Map<String, Value>, patch: &Map<String, Value>, patch_key: &str, prev_key: &str, default: Value) -> Value {
    match patch.get(patch_key) {
        None => prev.get(prev_key).cloned().unwrap_or(default),
        Some(Value::Null) => Value::Null,
        Some(v) => v.clone(),
    }
}

fn val_or_string(prev: &Map<String, Value>, patch: &Map<String, Value>, patch_key: &str, prev_key: &str, default: &str) -> Value {
    match patch.get(patch_key) {
        None => Value::String(prev.get(prev_key).map(str_or_empty).filter(|s| !s.is_empty()).unwrap_or_else(|| default.to_string())),
        Some(Value::Null) => Value::Null,
        Some(v) => v.clone(),
    }
}

/// Upsert node state. `patch` is a JSON object using camelCase fields matching TS `NodeStateWrite`:
/// missing key means undefined (keep previous); explicit null clears nullable fields.
pub fn upsert_node_state(conn: &Connection, node_id: &str, patch: &Value) -> CoreResult<()> {
    let empty = Map::new();
    let patch = patch.as_object().unwrap_or(&empty);
    let prev = get_node_state_row(conn, node_id)?.unwrap_or_default();
    let prev_caps = json_parse(prev.get("capabilities_json"), json!({}));
    let prev_sum = json_parse(prev.get("summary_json"), json!({}));

    let mut caps = serde_json::Map::new();
    for k in ["api", "store", "ssh", "configRead", "configWrite", "restart", "clearOffline"] {
        caps.insert(k.to_string(), Value::Bool(false));
    }
    if let Some(obj) = prev_caps.as_object() {
        for (k, v) in obj {
            caps.insert(k.clone(), v.clone());
        }
    }
    if let Some(obj) = patch.get("capabilities").and_then(|v| v.as_object()) {
        for (k, v) in obj {
            caps.insert(k.clone(), v.clone());
        }
    }

    let mut summary = serde_json::to_value(default_summary())
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    if let Some(obj) = prev_sum.as_object() {
        for (k, v) in obj {
            summary.insert(k.clone(), v.clone());
        }
    }
    if let Some(obj) = patch.get("summary").and_then(|v| v.as_object()) {
        for (k, v) in obj {
            summary.insert(k.clone(), v.clone());
        }
    }

    let status = s_truthy_or_in_map(patch, "status", "unknown");
    let server_info = match patch.get("serverInfo") {
        None => prev.get("server_info_json").cloned().unwrap_or(Value::Null),
        Some(Value::Null) => Value::Null,
        Some(v) => Value::String(json_stringify_compact(v)),
    };
    let proxies = patch_str_or_prev(patch, &prev, "proxies", "proxies_json", "[]");
    let clients = patch_str_or_prev(patch, &prev, "clients", "clients_json", "[]");
    let store_proxies = patch_str_or_prev(patch, &prev, "storeProxies", "store_proxies_json", "[]");
    let visitors = patch_str_or_prev(patch, &prev, "visitors", "visitors_json", "[]");

    run_sql(
        conn,
        "INSERT OR REPLACE INTO node_states (
          node_id, status, latency_ms, version, last_seen_at, checked_at, error,
          capabilities_json, summary_json, server_info_json, proxies_json, clients_json, store_proxies_json, visitors_json
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
        &[
            json!(node_id),
            json!(status),
            val_or(&prev, patch, "latencyMs", "latency_ms", Value::Null),
            val_or_string(&prev, patch, "version", "version", ""),
            val_or(&prev, patch, "lastSeenAt", "last_seen_at", Value::Null),
            val_or(&prev, patch, "checkedAt", "checked_at", Value::Null),
            val_or_string(&prev, patch, "error", "error", ""),
            Value::String(json_stringify_compact(&Value::Object(caps))),
            Value::String(json_stringify_compact(&Value::Object(summary))),
            server_info,
            proxies,
            clients,
            store_proxies,
            visitors,
        ],
    )?;
    Ok(())
}

fn s_truthy_or_in_map(map: &Map<String, Value>, key: &str, def: &str) -> String {
    map.get(key)
        .filter(|v| js_truthy(v))
        .map(js_string)
        .unwrap_or_else(|| def.to_string())
}

fn patch_str_or_prev(
    patch: &Map<String, Value>,
    prev: &Map<String, Value>,
    key: &str,
    prev_key: &str,
    default: &str,
) -> Value {
    match patch.get(key) {
        None => Value::String(prev.get(prev_key).map(str_or_empty).filter(|s| !s.is_empty()).unwrap_or_else(|| default.to_string())),
        Some(v) => Value::String(json_stringify_compact(v)),
    }
}

pub fn insert_metric_sample(conn: &Connection, m: &Value) -> CoreResult<()> {
    let empty = Map::new();
    let m = m.as_object().unwrap_or(&empty);
    let round_field = |k: &str| -> i64 {
        let n = m.get(k).filter(|v| js_truthy(v)).map(js_to_number).unwrap_or(0.0);
        js_round(n) as i64
    };
    let rate_field = |k: &str| -> f64 {
        m.get(k).filter(|v| js_truthy(v)).map(js_to_number).unwrap_or(0.0)
    };
    run_sql(
        conn,
        "INSERT INTO metric_samples (
          node_id, ts, traffic_in, traffic_out, rate_in, rate_out, cur_conns, client_count, proxy_online, proxy_total
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        &[
            Value::String(m.get("nodeId").map(js_string).unwrap_or_default()),
            Value::String(m.get("ts").map(js_string).unwrap_or_default()),
            json!(round_field("trafficIn")),
            json!(round_field("trafficOut")),
            json!(rate_field("rateIn")),
            json!(rate_field("rateOut")),
            json!(round_field("curConns")),
            json!(round_field("clientCount")),
            json!(round_field("proxyOnline")),
            json!(round_field("proxyTotal")),
        ],
    )?;
    Ok(())
}

pub fn get_setting_value(conn: &Connection, key: &str, fallback: Value) -> CoreResult<Value> {
    Ok(get_one(conn, "SELECT value_json FROM settings WHERE key = ?1", &[json!(key)])?
        .and_then(|r| r.get("value_json").cloned())
        .map(|v| json_parse(Some(&v), fallback.clone()))
        .unwrap_or(fallback))
}

pub fn set_setting_value(conn: &Connection, key: &str, value: &Value) -> CoreResult<()> {
    let val = if value.is_null() { Value::Null } else { value.clone() };
    run_sql(
        conn,
        "INSERT OR REPLACE INTO settings (key, value_json) VALUES (?1, ?2)",
        &[json!(key), Value::String(json_stringify_compact(&val))],
    )?;
    Ok(())
}

pub fn default_settings() -> SettingsDto {
    SettingsDto {
        poll_interval_sec: env_i64("POLL_INTERVAL_SEC", 15),
        metrics_retention_hours: env_i64("METRICS_RETENTION_HOURS", 72),
        allow_self_signed: env_bool("ALLOW_SELF_SIGNED", true),
        demo_enabled: true,
    }
}

fn env_i64(key: &str, def: i64) -> i64 {
    std::env::var(key)
        .ok()
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|f| f.is_finite())
        .map(|f| f as i64)
        .unwrap_or(def)
}

fn env_bool(key: &str, def: bool) -> bool {
    match std::env::var(key) {
        Ok(v) if !v.is_empty() => !(v == "false" || v == "0" || v == "no"),
        _ => def,
    }
}

pub fn get_settings(conn: &Connection) -> CoreResult<SettingsDto> {
    let def = default_settings();
    let saved = get_setting_value(conn, "panel_settings", json!({}))?;
    let mut obj = serde_json::to_value(&def)?.as_object().cloned().unwrap_or_default();
    if let Some(m) = saved.as_object() {
        for (k, v) in m {
            obj.insert(k.clone(), v.clone());
        }
    }
    Ok(serde_json::from_value(Value::Object(obj)).unwrap_or(def))
}

pub fn get_settings_value(conn: &Connection) -> CoreResult<Value> {
    let def = serde_json::to_value(default_settings())?;
    let saved = get_setting_value(conn, "panel_settings", json!({}))?;
    let mut obj = def.as_object().cloned().unwrap_or_default();
    if let Some(m) = saved.as_object() {
        for (k, v) in m {
            obj.insert(k.clone(), v.clone());
        }
    }
    Ok(Value::Object(obj))
}

pub fn save_settings(conn: &Connection, partial: &Value) -> CoreResult<Value> {
    let mut obj = get_settings_value(conn)?.as_object().cloned().unwrap_or_default();
    if let Some(m) = partial.as_object() {
        for (k, v) in m {
            obj.insert(k.clone(), v.clone());
        }
    }
    let next = Value::Object(obj);
    set_setting_value(conn, "panel_settings", &next)?;
    Ok(next)
}

pub fn row_to_user_dto(row: &Map<String, Value>) -> UserDto {
    UserDto {
        id: s(row, "id"),
        username: s(row, "username"),
        display_name: s(row, "display_name"),
        role: s(row, "role"),
        created_at: opt_truthy_string(row, "created_at"),
        last_login_at: opt_truthy_string(row, "last_login_at"),
    }
}

const CLUSTER_SELECT: &str = r#"
  SELECT c.*,
    (SELECT COUNT(*) FROM nodes n WHERE n.cluster_id = c.id) AS node_count,
    (SELECT COUNT(*) FROM nodes n JOIN node_states s ON s.node_id = n.id WHERE n.cluster_id = c.id AND s.status = 'online') AS online_count,
    (SELECT COUNT(*) FROM nodes n WHERE n.cluster_id = c.id AND n.kind = 'frps') AS frps_count,
    (SELECT COUNT(*) FROM nodes n WHERE n.cluster_id = c.id AND n.kind = 'frpc') AS frpc_count
  FROM clusters c
"#;

pub fn list_clusters_dto(conn: &Connection) -> CoreResult<Vec<ClusterDto>> {
    ensure_default_cluster(conn)?;
    let sql = format!(
        "{CLUSTER_SELECT} ORDER BY CASE WHEN c.id = ?1 OR c.name = ?2 THEN 0 ELSE 1 END, c.created_at ASC, c.rowid ASC"
    );
    Ok(all_sql(conn, &sql, &[json!(DEFAULT_CLUSTER_ID), json!(DEFAULT_CLUSTER_NAME)])?
        .iter()
        .map(row_to_cluster_dto)
        .collect())
}

pub fn get_cluster_dto(conn: &Connection, id: &str) -> CoreResult<Option<ClusterDto>> {
    let sql = format!("{CLUSTER_SELECT} WHERE c.id = ?1");
    Ok(get_one(conn, &sql, &[json!(id)])?.as_ref().map(row_to_cluster_dto))
}

pub fn row_to_cluster_dto(row: &Map<String, Value>) -> ClusterDto {
    let is_default = is_default_cluster_row(row);
    let default_desc = "未指定分组的节点统一归入默认资源池";
    let desc_raw = s(row, "description");
    ClusterDto {
        id: s(row, "id"),
        name: if is_default { DEFAULT_CLUSTER_NAME.to_string() } else { s(row, "name") },
        code: s_truthy_or(row, "code", ""),
        environment: if is_default { String::new() } else { s_truthy_or(row, "environment", "") },
        region: if is_default { String::new() } else { s_truthy_or(row, "region", "") },
        description: if !desc_raw.is_empty() {
            desc_raw
        } else if is_default {
            default_desc.to_string()
        } else {
            String::new()
        },
        color: s_truthy_or(row, "color", "#35d6c1"),
        tags: serde_json::from_value(json_parse(row.get("tags_json"), json!([]))).unwrap_or_default(),
        is_demo: row.get("is_demo").map(js_truthy).unwrap_or(false),
        is_default: Some(is_default),
        node_count: num_default(row, "node_count", 0),
        online_count: num_default(row, "online_count", 0),
        frps_count: num_default(row, "frps_count", 0),
        frpc_count: num_default(row, "frpc_count", 0),
        created_at: s(row, "created_at"),
    }
}

pub fn row_to_job_dto(row: &Map<String, Value>) -> BatchJobDto {
    let total = num_default(row, "total", 0);
    let completed = num_default(row, "completed", 0);
    let progress = if total > 0 {
        (js_round((completed as f64 / total as f64) * 100.0) as i64).min(100)
    } else {
        100
    };
    let options: BatchOptions = serde_json::from_value(json_parse(
        row.get("options_json"),
        serde_json::to_value(BatchOptions::default()).unwrap(),
    ))
    .unwrap_or_default();
    let params: Map<String, Value> = json_parse(row.get("params_json"), json!({}))
        .as_object()
        .cloned()
        .unwrap_or_default();
    BatchJobDto {
        id: s(row, "id"),
        name: s(row, "name"),
        action: s(row, "action"),
        status: s(row, "status"),
        total,
        completed,
        succeeded: num_default(row, "succeeded", 0),
        failed: num_default(row, "failed", 0),
        skipped: num_default(row, "skipped", 0),
        running: num_default(row, "running", 0),
        progress,
        options,
        params,
        created_by: s(row, "created_by"),
        created_at: s(row, "created_at"),
        started_at: opt_null_string(row, "started_at"),
        finished_at: opt_null_string(row, "finished_at"),
        parent_job_id: opt_null_string(row, "parent_job_id"),
    }
}

pub fn get_job_dto(conn: &Connection, id: &str) -> CoreResult<Option<BatchJobDto>> {
    Ok(get_one(conn, "SELECT * FROM batch_jobs WHERE id = ?1", &[json!(id)])?
        .as_ref()
        .map(row_to_job_dto))
}

pub fn row_to_job_item_dto(row: &Map<String, Value>) -> BatchJobItemDto {
    BatchJobItemDto {
        id: s(row, "id"),
        job_id: s(row, "job_id"),
        node_id: s(row, "node_id"),
        node_name: s(row, "node_name"),
        kind: s(row, "kind"),
        status: s(row, "status"),
        attempt: num_default(row, "attempt", 1),
        duration_ms: opt_num(row, "duration_ms"),
        message: s_truthy_or(row, "message", ""),
        output: s_truthy_or(row, "output", ""),
        started_at: opt_null_string(row, "started_at"),
        finished_at: opt_null_string(row, "finished_at"),
        backup_id: opt_null_string(row, "backup_id"),
    }
}

pub fn row_to_alert_dto(row: &Map<String, Value>) -> AlertDto {
    AlertDto {
        id: s(row, "id"),
        node_id: opt_null_string(row, "node_id"),
        node_name: opt_truthy_string(row, "node_name"),
        severity: s_truthy_or(row, "severity", "info"),
        title: s(row, "title"),
        message: s_truthy_or(row, "message", ""),
        status: s_truthy_or(row, "status", "active"),
        created_at: s(row, "created_at"),
        updated_at: s(row, "updated_at"),
        resolved_at: opt_null_string(row, "resolved_at"),
    }
}

pub fn row_to_audit_dto(row: &Map<String, Value>) -> AuditLogDto {
    AuditLogDto {
        id: s(row, "id"),
        user_id: opt_null_string(row, "user_id"),
        username: s(row, "username"),
        action: s(row, "action"),
        resource_type: s(row, "resource_type"),
        resource_id: opt_null_string(row, "resource_id"),
        target_name: opt_truthy_string(row, "target_name"),
        status: s_truthy_or(row, "status", "info"),
        detail: s_truthy_or(row, "detail", ""),
        ip: s_truthy_or(row, "ip", ""),
        created_at: s(row, "created_at"),
    }
}

pub fn row_to_backup_dto(row: &Map<String, Value>) -> ConfigBackupDto {
    ConfigBackupDto {
        id: s(row, "id"),
        node_id: s(row, "node_id"),
        node_name: s(row, "node_name"),
        note: s_truthy_or(row, "note", ""),
        size: num_default(row, "size", 0),
        created_at: s(row, "created_at"),
    }
}

/// Write an audit log row from a camelCase JSON object mirroring TS `AuditEntry`.
pub fn write_audit(conn: &Connection, entry: &Value) -> CoreResult<String> {
    let empty = Map::new();
    let e = entry.as_object().unwrap_or(&empty);
    let id = uuid();
    let username = e.get("username").filter(|v| js_truthy(v)).map(js_string).unwrap_or_else(|| "system".to_string());
    let detail = utf16_prefix(&str_or_empty(e.get("detail")), 1000);
    let status = e.get("status").filter(|v| js_truthy(v)).map(js_string).unwrap_or_else(|| "success".to_string());
    run_sql(
        conn,
        "INSERT INTO audit_logs (
          id, user_id, username, action, resource_type, resource_id, target_name, status, detail, ip, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        &[
            json!(id),
            e.get("userId").filter(|v| js_truthy(v)).cloned().unwrap_or(Value::Null),
            json!(username),
            Value::String(str_or_empty(e.get("action"))),
            Value::String(str_or_empty(e.get("resourceType"))),
            e.get("resourceId").filter(|v| js_truthy(v)).cloned().unwrap_or(Value::Null),
            e.get("targetName").filter(|v| js_truthy(v)).cloned().unwrap_or(Value::Null),
            json!(status),
            json!(detail),
            Value::String(str_or_empty(e.get("ip"))),
            json!(now_iso()),
        ],
    )?;
    Ok(id)
}

/// Ensure an admin account exists on an empty `users` table.
/// Returns `Some(generated_password)` when a new admin was created with a randomly generated password,
/// `None` when an account already existed or an explicit password was supplied.
pub fn ensure_admin_user(
    conn: &Connection,
    admin_user: &str,
    admin_password: &str,
) -> CoreResult<Option<String>> {
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))?;
    if count > 0 {
        return Ok(None);
    }
    let generated = admin_password.is_empty();
    let plain_pw = if generated {
        crate::security::generate_random_password(20)
    } else {
        admin_password.to_string()
    };
    run_sql(
        conn,
        "INSERT INTO users (id, username, password_hash, display_name, role, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        &[
            json!(uuid()),
            json!(admin_user),
            json!(hash_password(&plain_pw)),
            json!("系统管理员"),
            json!("admin"),
            json!(now_iso()),
        ],
    )?;
    Ok(if generated { Some(plain_pw) } else { None })
}

/// Encrypt non-empty secret into ciphertext string, empty string -> "".
pub fn enc_or_empty(plain: &str, ctx: &SecurityContext) -> CoreResult<String> {
    if plain.is_empty() {
        Ok(String::new())
    } else {
        encrypt_secret(plain, ctx)
    }
}

pub fn count_row(conn: &Connection, sql: &str, params: &[Value]) -> CoreResult<i64> {
    let row = get_one(conn, sql, params)?;
    Ok(row
        .and_then(|r| r.values().next().cloned())
        .map(|v| js_to_number(&v) as i64)
        .unwrap_or(0))
}

pub fn err_unique_conflict(err: &CoreError) -> bool {
    err.message.to_uppercase().contains("UNIQUE") || err.message.contains("constraint")
}
