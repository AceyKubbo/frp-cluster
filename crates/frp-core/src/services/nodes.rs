use crate::api::{boxed_handler, ApiRequest, ApiResponse, RequestContext};
use crate::db::rows::{
    default_capabilities, get_node_dto, get_node_raw, list_node_dtos, row_to_conn_input,
    upsert_node_state, write_audit,
};
use crate::db::{get_one, run_sql, NodeConnInput};
use crate::error::{CoreError, CoreResult};
use crate::frp::http_client::{assert_safe_endpoint, normalize_base_url};
use crate::jsutil::{
    js_round, js_string, js_to_number, js_truthy, json_stringify_compact, now_iso, parse_tags, qstr,
    str_or_empty, uuid,
};
use crate::runtime::RuntimeCore;
use crate::security::{encrypt_secret, SecurityContext};
use crate::services::groups::resolve_cluster_for_node;
use crate::ssh::{assert_safe_config_path, assert_safe_service_name};
use rusqlite::Connection;
use serde_json::{json, Map, Value};
use std::sync::Arc;
use std::time::Duration;

const LOCAL_IP: &str = "local";

#[derive(Debug, Clone)]
pub struct InsertNodeOutcome {
    pub id: String,
    pub created: bool,
}

#[derive(Debug, Clone)]
pub struct NodeRecordOptions {
    pub allow_auto_cluster: bool,
    pub fallback_cluster_id: Option<String>,
}

impl Default for NodeRecordOptions {
    fn default() -> Self {
        Self {
            allow_auto_cluster: false,
            fallback_cluster_id: None,
        }
    }
}

pub(crate) fn safe_endpoint_or_400(endpoint: &str) -> CoreResult<String> {
    normalize_base_url(endpoint).map_err(|e| CoreError::bad_request(e.message))
}

pub(crate) fn validate_ssh_config_path(cp: &str, kind: &str) -> CoreResult<String> {
    let trimmed = cp.trim();
    let target = if trimmed.is_empty() {
        format!("/etc/frp/{kind}.toml")
    } else {
        trimmed.to_string()
    };
    assert_safe_config_path(&target).map_err(|e| CoreError::bad_request(e.message))
}

pub(crate) fn validate_service_name(svc: &str, kind: &str) -> CoreResult<String> {
    let trimmed = svc.trim();
    let target = if trimmed.is_empty() {
        kind.to_string()
    } else {
        trimmed.to_string()
    };
    assert_safe_service_name(&target).map_err(|e| CoreError::bad_request(e.message))
}

pub(crate) fn js_num_to_json(n: f64) -> Value {
    if !n.is_finite() {
        return Value::Null;
    }
    if n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0 {
        json!(n as i64)
    } else {
        serde_json::Number::from_f64(n)
            .map(Value::Number)
            .unwrap_or(Value::Null)
    }
}

fn truthy_opt(v: Option<&Value>) -> bool {
    v.map(js_truthy).unwrap_or(false)
}

fn num_or_zero(n: f64) -> i64 {
    if n.is_finite() {
        n as i64
    } else {
        0
    }
}

/// JS `Math.min(30000, Math.max(1000, Math.round(Number(v || def) || def)))`.
fn timeout_ms_insert(input: &Map<String, Value>) -> i64 {
    let n1 = match input.get("timeoutMs").filter(|v| js_truthy(v)) {
        Some(v) => js_to_number(v),
        None => 6000.0,
    };
    let n2 = if n1.is_nan() || n1 == 0.0 { 6000.0 } else { n1 };
    let r = js_round(n2).max(1000.0).min(30000.0);
    num_or_zero(r)
}

fn server_port_insert(input: &Map<String, Value>) -> Value {
    match input.get("serverPort") {
        None | Some(Value::Null) => Value::Null,
        Some(Value::String(s)) if s.is_empty() => Value::Null,
        Some(v) => {
            let n = js_to_number(v);
            let n = if n.is_nan() || n == 0.0 { 7000.0 } else { n };
            js_num_to_json(js_round(n).max(1.0).min(65535.0))
        }
    }
}

fn ssh_port_clamped(v: Option<&Value>) -> Value {
    let n1 = match v.filter(|x| js_truthy(x)) {
        Some(v) => js_to_number(v),
        None => 22.0,
    };
    let n2 = if n1.is_nan() || n1 == 0.0 { 22.0 } else { n1 };
    js_num_to_json(n2.max(1.0).min(65535.0))
}

fn enc_secret_field(input: &Map<String, Value>, key: &str, raw_val: Option<&Value>, security: &SecurityContext) -> CoreResult<Value> {
    if truthy_opt(input.get(key)) {
        Ok(json!(encrypt_secret(&js_string(&input[key]), security)?))
    } else {
        Ok(raw_val.cloned().unwrap_or(Value::String(String::new())))
    }
}

pub fn insert_node_record(
    conn: &Connection,
    input: &Map<String, Value>,
    opts: &NodeRecordOptions,
    security: &SecurityContext,
) -> CoreResult<InsertNodeOutcome> {
    let kind = match input.get("kind").and_then(Value::as_str) {
        Some("frpc") => "frpc",
        Some("frps") => "frps",
        _ => return Err(CoreError::bad_request("节点类型 kind 必须为 frps 或 frpc")),
    };
    let name = str_or_empty(input.get("name")).trim().to_string();
    if name.is_empty() {
        return Err(CoreError::bad_request("节点名称 name 不能为空"));
    }
    if name.encode_utf16().count() > 120 {
        return Err(CoreError::bad_request("节点名称过长（最多 120 字符）"));
    }
    let endpoint = safe_endpoint_or_400(&str_or_empty(input.get("endpoint")))?;
    let cluster_id = resolve_cluster_for_node(
        conn,
        input,
        opts.allow_auto_cluster,
        opts.fallback_cluster_id.as_deref(),
    )?;

    let tags = parse_tags(input.get("tags"));
    let timeout_ms = timeout_ms_insert(input);
    let server_port = server_port_insert(input);
    let upstream_node_id: Value = if truthy_opt(input.get("upstreamNodeId")) {
        json!(js_string(&input["upstreamNodeId"]))
    } else {
        Value::Null
    };
    if let Some(up_id) = upstream_node_id.as_str() {
        if !up_id.is_empty() {
            let up = get_one(
                conn,
                "SELECT id FROM nodes WHERE id = ?1 AND kind = 'frps'",
                &[json!(up_id)],
            )?;
            if up.is_none() {
                return Err(CoreError::bad_request("指定的上游 frps 节点（upstreamNodeId）不存在"));
            }
        }
    }

    let ssh_enabled = truthy_opt(input.get("sshEnabled"));
    let ssh_auth_type = if input.get("sshAuthType").and_then(Value::as_str) == Some("key") {
        "key"
    } else {
        "password"
    };
    let config_path = if ssh_enabled {
        validate_ssh_config_path(&str_or_empty(input.get("configPath")), kind)?
    } else {
        str_or_empty(input.get("configPath")).trim().to_string()
    };
    let service_name = if ssh_enabled {
        validate_service_name(&str_or_empty(input.get("serviceName")), kind)?
    } else {
        str_or_empty(input.get("serviceName")).trim().to_string()
    };

    let id = uuid();
    let now = now_iso();
    let pw_enc = if truthy_opt(input.get("password")) {
        encrypt_secret(&js_string(&input["password"]), security)?
    } else {
        String::new()
    };
    let ssh_pw_enc = if truthy_opt(input.get("sshPassword")) {
        encrypt_secret(&js_string(&input["sshPassword"]), security)?
    } else {
        String::new()
    };
    let ssh_key_enc = if truthy_opt(input.get("sshPrivateKey")) {
        encrypt_secret(&js_string(&input["sshPrivateKey"]), security)?
    } else {
        String::new()
    };

    let ins = run_sql(
        conn,
        "INSERT INTO nodes (
            id, cluster_id, kind, name, endpoint, username, password_enc, tls_skip_verify, timeout_ms,
            server_addr, server_port, client_id, upstream_node_id, tags_json, is_demo,
            ssh_enabled, ssh_host, ssh_port, ssh_user, ssh_auth_type, ssh_password_enc, ssh_key_enc,
            config_path, service_name, use_sudo, created_at, updated_at
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 0, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26)",
        &[
            json!(id),
            json!(cluster_id),
            json!(kind),
            json!(name),
            json!(endpoint),
            json!(str_or_empty(input.get("username"))),
            json!(pw_enc),
            json!(if truthy_opt(input.get("tlsSkipVerify")) { 1 } else { 0 }),
            json!(timeout_ms),
            json!(str_or_empty(input.get("serverAddr")).trim().to_string()),
            server_port,
            json!(str_or_empty(input.get("clientId")).trim().to_string()),
            upstream_node_id,
            json!(json_stringify_compact(&json!(tags))),
            json!(if ssh_enabled { 1 } else { 0 }),
            json!(str_or_empty(input.get("sshHost")).trim().to_string()),
            ssh_port_clamped(input.get("sshPort")),
            json!(str_or_empty(input.get("sshUser")).trim().to_string()),
            json!(ssh_auth_type),
            json!(ssh_pw_enc),
            json!(ssh_key_enc),
            json!(config_path),
            json!(service_name),
            json!(if truthy_opt(input.get("useSudo")) { 1 } else { 0 }),
            json!(now),
            json!(now),
        ],
    );
    if let Err(err) = ins {
        if err.message.to_uppercase().contains("UNIQUE") {
            return Err(CoreError::conflict("相同类型的管理端地址（endpoint）已存在，可改用批量导入覆盖更新"));
        }
        return Err(err);
    }

    upsert_node_state(
        conn,
        &id,
        &json!({
            "status": "unknown",
            "capabilities": default_capabilities(kind, ssh_enabled),
        }),
    )?;

    Ok(InsertNodeOutcome { id, created: true })
}

pub fn update_node_record(
    conn: &Connection,
    raw_row: &Map<String, Value>,
    input: &Map<String, Value>,
    security: &SecurityContext,
) -> CoreResult<()> {
    let kind = if raw_row.get("kind").and_then(Value::as_str) == Some("frps") {
        "frps"
    } else {
        "frpc"
    };
    let name = match input.get("name") {
        Some(v) => js_string(v).trim().to_string(),
        None => str_or_empty(raw_row.get("name")),
    };
    if name.is_empty() {
        return Err(CoreError::bad_request("节点名称不能为空"));
    }
    let endpoint = match input.get("endpoint") {
        Some(v) => safe_endpoint_or_400(&js_string(v))?,
        None => str_or_empty(raw_row.get("endpoint")),
    };
    let has_group_input = [
        "clusterId",
        "groupId",
        "group",
        "groupName",
        "cluster",
        "clusterName",
        "分组",
        "集群",
    ]
    .iter()
    .any(|k| input.get(*k).is_some());
    let cluster_id = if has_group_input {
        resolve_cluster_for_node(conn, input, false, None)?
    } else {
        str_or_empty(raw_row.get("cluster_id"))
    };

    let upstream_node_id: Value = match input.get("upstreamNodeId") {
        Some(v) => {
            if js_truthy(v) {
                json!(js_string(v))
            } else {
                Value::Null
            }
        }
        None => match raw_row.get("upstream_node_id") {
            Some(v) if js_truthy(v) => v.clone(),
            _ => Value::Null,
        },
    };
    if let Some(up_id) = upstream_node_id.as_str() {
        if !up_id.is_empty() {
            let up = get_one(
                conn,
                "SELECT id FROM nodes WHERE id = ?1 AND kind = 'frps'",
                &[json!(up_id)],
            )?;
            if up.is_none() {
                return Err(CoreError::bad_request("指定的上游 frps 节点不存在"));
            }
        }
    }

    let server_port: Value = match input.get("serverPort") {
        Some(v) => {
            if v.is_null() || (v.as_str() == Some("")) {
                Value::Null
            } else {
                let n = js_to_number(v);
                let n = if n.is_nan() || n == 0.0 { 7000.0 } else { n };
                js_num_to_json(n.max(1.0).min(65535.0))
            }
        }
        None => raw_row.get("server_port").cloned().unwrap_or(Value::Null),
    };

    let timeout_ms: Value = match input.get("timeoutMs") {
        Some(v) => {
            let n = js_to_number(v);
            let n = if n.is_nan() || n == 0.0 { 6000.0 } else { n };
            js_num_to_json(js_round(n).max(1000.0).min(30000.0))
        }
        None => raw_row.get("timeout_ms").cloned().unwrap_or(json!(6000)),
    };

    let ssh_enabled = match input.get("sshEnabled") {
        Some(v) => js_truthy(v),
        None => truthy_opt(raw_row.get("ssh_enabled")),
    };
    let config_path: String = if ssh_enabled {
        let raw_cp = match input.get("configPath") {
            Some(v) => js_string(v),
            None => str_or_empty(raw_row.get("config_path")),
        };
        validate_ssh_config_path(&raw_cp, kind)?
    } else {
        match input.get("configPath") {
            Some(v) => js_string(v),
            None => str_or_empty(raw_row.get("config_path")),
        }
    };
    let service_name: String = if ssh_enabled {
        let raw_svc = match input.get("serviceName") {
            Some(v) => js_string(v),
            None => str_or_empty(raw_row.get("service_name")),
        };
        validate_service_name(&raw_svc, kind)?
    } else {
        match input.get("serviceName") {
            Some(v) => js_string(v),
            None => str_or_empty(raw_row.get("service_name")),
        }
    };

    let pw_enc = enc_secret_field(input, "password", raw_row.get("password_enc"), security)?;
    let ssh_pw_enc = enc_secret_field(input, "sshPassword", raw_row.get("ssh_password_enc"), security)?;
    let ssh_key_enc = enc_secret_field(input, "sshPrivateKey", raw_row.get("ssh_key_enc"), security)?;

    let tls_skip_verify = match input.get("tlsSkipVerify") {
        Some(v) => js_truthy(v),
        None => truthy_opt(raw_row.get("tls_skip_verify")),
    };
    let username = match input.get("username") {
        Some(v) => js_string(v),
        None => str_or_empty(raw_row.get("username")),
    };
    let server_addr = match input.get("serverAddr") {
        Some(v) => js_string(v).trim().to_string(),
        None => str_or_empty(raw_row.get("server_addr")),
    };
    let client_id = match input.get("clientId") {
        Some(v) => js_string(v).trim().to_string(),
        None => str_or_empty(raw_row.get("client_id")),
    };
    let tags_json = match input.get("tags") {
        Some(v) => json_stringify_compact(&json!(parse_tags(Some(v)))),
        None => str_or_empty(raw_row.get("tags_json")),
    };
    let ssh_host = match input.get("sshHost") {
        Some(v) => js_string(v).trim().to_string(),
        None => str_or_empty(raw_row.get("ssh_host")),
    };
    let ssh_port = match input.get("sshPort") {
        Some(v) => ssh_port_clamped(Some(v)),
        None => raw_row.get("ssh_port").cloned().unwrap_or(json!(22)),
    };
    let ssh_user = match input.get("sshUser") {
        Some(v) => js_string(v).trim().to_string(),
        None => str_or_empty(raw_row.get("ssh_user")),
    };
    let ssh_auth_type = match input.get("sshAuthType").and_then(Value::as_str) {
        Some("key") => "key".to_string(),
        Some("password") => "password".to_string(),
        _ => str_or_empty(raw_row.get("ssh_auth_type")),
    };
    let use_sudo = match input.get("useSudo") {
        Some(v) => js_truthy(v),
        None => truthy_opt(raw_row.get("use_sudo")),
    };
    let raw_id = str_or_empty(raw_row.get("id"));

    let upd = run_sql(
        conn,
        "UPDATE nodes SET
            cluster_id = ?1, name = ?2, endpoint = ?3, username = ?4, password_enc = ?5, tls_skip_verify = ?6, timeout_ms = ?7,
            server_addr = ?8, server_port = ?9, client_id = ?10, upstream_node_id = ?11, tags_json = ?12,
            ssh_enabled = ?13, ssh_host = ?14, ssh_port = ?15, ssh_user = ?16, ssh_auth_type = ?17, ssh_password_enc = ?18, ssh_key_enc = ?19,
            config_path = ?20, service_name = ?21, use_sudo = ?22, updated_at = ?23
         WHERE id = ?24",
        &[
            json!(cluster_id),
            json!(name),
            json!(endpoint),
            json!(username),
            pw_enc,
            json!(if tls_skip_verify { 1 } else { 0 }),
            timeout_ms,
            json!(server_addr),
            server_port,
            json!(client_id),
            upstream_node_id,
            json!(tags_json),
            json!(if ssh_enabled { 1 } else { 0 }),
            json!(ssh_host),
            ssh_port,
            json!(ssh_user),
            json!(ssh_auth_type),
            ssh_pw_enc,
            ssh_key_enc,
            json!(config_path),
            json!(service_name),
            json!(if use_sudo { 1 } else { 0 }),
            json!(now_iso()),
            json!(raw_id),
        ],
    );
    if let Err(err) = upd {
        if err.message.to_uppercase().contains("UNIQUE") {
            return Err(CoreError::conflict("相同类型的管理端地址（endpoint）已被其他节点使用"));
        }
        return Err(err);
    }
    Ok(())
}

pub fn build_conn_input_for_test(
    conn: &Connection,
    body: &Value,
    security: &SecurityContext,
) -> CoreResult<NodeConnInput> {
    let empty = Map::new();
    let obj = body.as_object().unwrap_or(&empty);
    let node_id = str_or_empty(obj.get("nodeId")).trim().to_string();

    if !node_id.is_empty() {
        let raw = get_node_raw(conn, &node_id)?
            .ok_or_else(|| CoreError::not_found("要测试的节点不存在"))?;
        let base = row_to_conn_input(&raw, security);
        let kind = match obj.get("kind").and_then(Value::as_str) {
            Some("frpc") => "frpc".to_string(),
            Some("frps") => "frps".to_string(),
            _ => base.kind.clone(),
        };
        let endpoint_raw = match obj.get("endpoint") {
            None | Some(Value::Null) => base.endpoint.clone(),
            Some(v) => js_string(v),
        }
        .trim()
        .to_string();
        if !base.is_demo || (!endpoint_raw.is_empty() && !endpoint_raw.starts_with("demo://")) {
            assert_safe_endpoint(&endpoint_raw)?;
        }

        let username = match obj.get("username") {
            Some(v) => js_string(v),
            None => base.username.clone(),
        };
        let pw = if truthy_opt(obj.get("password")) {
            js_string(&obj["password"])
        } else {
            base.password.clone()
        };
        let tls_skip_verify = match obj.get("tlsSkipVerify") {
            Some(v) => js_truthy(v),
            None => base.tls_skip_verify,
        };
        let timeout_ms = match obj.get("timeoutMs") {
            Some(v) => num_or_zero(js_to_number(v)),
            None => base.timeout_ms,
        };
        let client_id = match obj.get("clientId") {
            Some(v) => js_string(v),
            None => base.client_id.clone(),
        };
        let ssh_enabled = match obj.get("sshEnabled") {
            Some(v) => js_truthy(v),
            None => base.ssh_enabled,
        };
        let ssh_host = match obj.get("sshHost") {
            Some(v) => js_string(v),
            None => base.ssh_host.clone(),
        };
        let ssh_port = match obj.get("sshPort") {
            Some(v) => num_or_zero(js_to_number(v)),
            None => base.ssh_port,
        };
        let ssh_user = match obj.get("sshUser") {
            Some(v) => js_string(v),
            None => base.ssh_user.clone(),
        };
        let ssh_auth_type = match obj.get("sshAuthType").and_then(Value::as_str) {
            Some("key") => "key".to_string(),
            Some("password") => "password".to_string(),
            _ => base.ssh_auth_type.clone(),
        };
        let ssh_pw = if truthy_opt(obj.get("sshPassword")) {
            js_string(&obj["sshPassword"])
        } else {
            base.ssh_password.clone()
        };
        let ssh_private_key = if truthy_opt(obj.get("sshPrivateKey")) {
            js_string(&obj["sshPrivateKey"])
        } else {
            base.ssh_private_key.clone()
        };
        let config_path = match obj.get("configPath") {
            Some(v) => js_string(v),
            None => base.config_path.clone(),
        };
        let service_name = match obj.get("serviceName") {
            Some(v) => js_string(v),
            None => base.service_name.clone(),
        };
        let use_sudo = match obj.get("useSudo") {
            Some(v) => js_truthy(v),
            None => base.use_sudo,
        };

        return Ok(NodeConnInput {
            kind,
            endpoint: endpoint_raw,
            username,
            password: pw,
            tls_skip_verify,
            timeout_ms,
            client_id,
            ssh_enabled,
            ssh_host,
            ssh_port,
            ssh_user,
            ssh_auth_type,
            ssh_password: ssh_pw,
            ssh_private_key,
            config_path,
            service_name,
            use_sudo,
            ..base
        });
    }

    let kind = if obj.get("kind").and_then(Value::as_str) == Some("frpc") {
        "frpc"
    } else {
        "frps"
    };
    let endpoint_in = str_or_empty(obj.get("endpoint")).trim().to_string();
    assert_safe_endpoint(&endpoint_in)?;
    let endpoint = normalize_base_url(&endpoint_in).map_err(|e| CoreError::bad_request(e.message))?;

    let timeout_ms_raw = match obj.get("timeoutMs") {
        Some(v) => js_to_number(v),
        None => 6000.0,
    };
    let timeout_ms = if timeout_ms_raw.is_finite() {
        num_or_zero(timeout_ms_raw.max(500.0).min(30000.0))
    } else {
        6000
    };
    let name_raw = str_or_empty(obj.get("name"));
    let name = if name_raw.is_empty() {
        "待接入节点".to_string()
    } else {
        name_raw
    };
    let server_port = if truthy_opt(obj.get("serverPort")) {
        let n = js_to_number(&obj["serverPort"]);
        if n.is_finite() {
            Some(n as i64)
        } else {
            None
        }
    } else {
        None
    };
    let ssh_port = if truthy_opt(obj.get("sshPort")) {
        num_or_zero(js_to_number(&obj["sshPort"]))
    } else {
        22
    };

    Ok(NodeConnInput {
        id: if node_id.is_empty() { "preview".to_string() } else { node_id },
        kind: kind.to_string(),
        name,
        endpoint,
        username: str_or_empty(obj.get("username")),
        password: str_or_empty(obj.get("password")),
        tls_skip_verify: truthy_opt(obj.get("tlsSkipVerify")),
        timeout_ms,
        is_demo: false,
        client_id: str_or_empty(obj.get("clientId")),
        server_addr: str_or_empty(obj.get("serverAddr")),
        server_port,
        ssh_enabled: truthy_opt(obj.get("sshEnabled")),
        ssh_host: str_or_empty(obj.get("sshHost")),
        ssh_port,
        ssh_user: str_or_empty(obj.get("sshUser")),
        ssh_password: str_or_empty(obj.get("sshPassword")),
        ssh_private_key: str_or_empty(obj.get("sshPrivateKey")),
        ssh_auth_type: if obj.get("sshAuthType").and_then(Value::as_str) == Some("key") {
            "key".to_string()
        } else {
            "password".to_string()
        },
        config_path: str_or_empty(obj.get("configPath")),
        service_name: str_or_empty(obj.get("serviceName")),
        use_sudo: truthy_opt(obj.get("useSudo")),
    })
}

async fn list_nodes(
    core: Arc<RuntimeCore>,
    _ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let kind = qstr(req.query.get("kind"));
    let status = qstr(req.query.get("status"));
    let cluster_q = qstr(req.query.get("clusterId"));
    let cluster_id = if cluster_q.is_empty() {
        qstr(req.query.get("groupId"))
    } else {
        cluster_q
    };
    let tag = qstr(req.query.get("tag"));
    let q = qstr(req.query.get("q")).to_lowercase();

    let list = core
        .db
        .run(move |conn| {
            let all = list_node_dtos(conn)?;
            Ok(all
                .into_iter()
                .filter(|n| {
                    if !kind.is_empty() && n.kind != kind {
                        return false;
                    }
                    if !status.is_empty() && n.status != status {
                        return false;
                    }
                    if !cluster_id.is_empty() && n.cluster_id != cluster_id && n.cluster_name != cluster_id {
                        return false;
                    }
                    if !tag.is_empty() && !n.tags.iter().any(|t| *t == tag) {
                        return false;
                    }
                    if !q.is_empty() {
                        let hay = format!(
                            "{} {} {} {} {} {}",
                            n.name,
                            n.endpoint,
                            n.client_id,
                            n.server_addr,
                            n.tags.join(" "),
                            n.cluster_name
                        )
                        .to_lowercase();
                        if !hay.contains(&q) {
                            return false;
                        }
                    }
                    true
                })
                .collect::<Vec<_>>())
        })
        .await?;
    Ok(ApiResponse::ok(serde_json::to_value(list)?))
}

fn test_failure_body(message: &str) -> Value {
    json!({
        "ok": false,
        "latencyMs": Value::Null,
        "version": "",
        "capabilities": {},
        "message": message,
    })
}

async fn test_node(
    core: Arc<RuntimeCore>,
    _ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let sec = core.security.clone();
    let body = req.body.clone();
    let conn_res = core
        .db
        .run(move |conn| build_conn_input_for_test(conn, &body, &sec))
        .await;
    let conn_input = match conn_res {
        Ok(c) => c,
        Err(err) => return Ok(ApiResponse::ok(test_failure_body(&err.message))),
    };

    let Some(trigger) = core.node_probe_trigger() else {
        return Ok(ApiResponse::ok(test_failure_body("节点探测服务未就绪")));
    };
    match trigger.test_connection(&conn_input).await {
        Ok(v) => Ok(ApiResponse::ok(v)),
        Err(err) => Ok(ApiResponse::ok(test_failure_body(&err.message))),
    }
}

fn audit_user_fields(ctx: &RequestContext) -> (Option<String>, String) {
    let uid = ctx.user.as_ref().map(|u| u.id.clone());
    let uname = ctx.username();
    (uid, uname)
}

async fn create_node(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let body = crate::jsutil::body_obj(&req.body);
    let mut input = body.clone();
    input.insert(
        "tags".to_string(),
        json!(parse_tags(body.get("tags"))),
    );
    let sec = core.security.clone();
    let (uid, uname) = audit_user_fields(&ctx);

    let dto = core
        .db
        .run(move |conn| {
            let tx = conn.transaction()?;
            let outcome = insert_node_record(&tx, &input, &NodeRecordOptions::default(), &sec)?;
            let mut audit = json!({
                "username": uname,
                "action": "node.create",
                "resourceType": "node",
                "resourceId": outcome.id,
                "targetName": input.get("name").cloned().unwrap_or(Value::Null),
                "detail": format!(
                    "接入 {} 节点 {}",
                    str_or_empty(input.get("kind")),
                    str_or_empty(input.get("endpoint"))
                ),
                "ip": LOCAL_IP,
            });
            if let Some(uid) = uid {
                audit["userId"] = json!(uid);
            }
            write_audit(&tx, &audit)?;
            let dto = get_node_dto(&tx, &outcome.id)?;
            tx.commit()?;
            dto.ok_or_else(|| CoreError::internal("节点创建后读取失败"))
        })
        .await?;

    core.broadcast("nodes");
    core.broadcast("overview");

    if let Some(trigger) = core.node_probe_trigger() {
        let id = dto.id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            let _ = trigger.refresh_node(&id, true).await;
        });
    }

    Ok(ApiResponse::json(201, serde_json::to_value(dto)?))
}

async fn update_node(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let body = crate::jsutil::body_obj(&req.body);
    let sec = core.security.clone();
    let (uid, uname) = audit_user_fields(&ctx);

    let dto = core
        .db
        .run(move |conn| {
            let tx = conn.transaction()?;
            let raw = get_node_raw(&tx, &id)?
                .ok_or_else(|| CoreError::not_found("节点不存在或已被删除"))?;
            update_node_record(&tx, &raw, &body, &sec)?;
            let target_name = {
                let n = str_or_empty(body.get("name"));
                if n.is_empty() {
                    str_or_empty(raw.get("name"))
                } else {
                    n
                }
            };
            let mut audit = json!({
                "username": uname,
                "action": "node.update",
                "resourceType": "node",
                "resourceId": raw.get("id").cloned().unwrap_or(Value::Null),
                "targetName": target_name,
                "detail": "更新节点连接/托管配置",
                "ip": LOCAL_IP,
            });
            if let Some(uid) = uid {
                audit["userId"] = json!(uid);
            }
            write_audit(&tx, &audit)?;
            let dto = get_node_dto(&tx, &id)?;
            tx.commit()?;
            dto.ok_or_else(|| CoreError::internal("节点更新后读取失败"))
        })
        .await?;

    core.broadcast("nodes");
    core.broadcast("overview");
    Ok(ApiResponse::ok(serde_json::to_value(dto)?))
}

async fn delete_node(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    _req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let (uid, uname) = audit_user_fields(&ctx);

    core.db
        .run(move |conn| {
            let tx = conn.transaction()?;
            let raw = get_node_raw(&tx, &id)?
                .ok_or_else(|| CoreError::not_found("节点不存在或已被删除"))?;
            let raw_id = str_or_empty(raw.get("id"));
            run_sql(&tx, "DELETE FROM nodes WHERE id = ?1", &[json!(raw_id)])?;
            run_sql(&tx, "DELETE FROM node_states WHERE node_id = ?1", &[json!(raw_id)])?;
            run_sql(&tx, "DELETE FROM metric_samples WHERE node_id = ?1", &[json!(raw_id)])?;
            run_sql(
                &tx,
                "DELETE FROM alerts WHERE node_id = ?1 AND status != 'resolved'",
                &[json!(raw_id)],
            )?;
            let mut audit = json!({
                "username": uname,
                "action": "node.delete",
                "resourceType": "node",
                "resourceId": raw.get("id").cloned().unwrap_or(Value::Null),
                "targetName": raw.get("name").cloned().unwrap_or(Value::Null),
                "detail": format!("移除节点 {}", str_or_empty(raw.get("endpoint"))),
                "ip": LOCAL_IP,
            });
            if let Some(uid) = uid {
                audit["userId"] = json!(uid);
            }
            write_audit(&tx, &audit)?;
            tx.commit()?;
            Ok(())
        })
        .await?;

    core.broadcast("nodes");
    core.broadcast("alerts");
    core.broadcast("overview");
    Ok(ApiResponse::ok(json!({ "ok": true })))
}

async fn fetch_node_config(
    core: Arc<RuntimeCore>,
    _ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let sec = core.security.clone();
    let body = req.body.clone();
    let conn_input = core
        .db
        .run(move |conn| build_conn_input_for_test(conn, &body, &sec))
        .await?;
    if conn_input.kind != "frpc" {
        return Err(CoreError::bad_request("仅支持读取 frpc 配置进行拓扑关联"));
    }

    let cfg = crate::frp::service::read_node_config_service(&core, &conn_input).await?;
    let content = str_or_empty(cfg.get("content")).to_string();
    let source = str_or_empty(cfg.get("source")).to_string();
    let info = crate::frp::toml::parse_frpc_topology_config(&content);
    if info.server_addr.trim().is_empty() {
        return Err(CoreError::unprocessable(
            "frpc 配置中未找到 serverAddr（server_addr），无法自动关联上游 frps",
        ));
    }
    let server_port = if info.server_port >= 1 && info.server_port <= 65535 {
        info.server_port
    } else {
        7000
    };

    Ok(ApiResponse::ok(json!({
        "ok": true,
        "source": source,
        "serverAddr": info.server_addr,
        "serverPort": server_port,
        "clientId": info.client_id,
    })))
}

pub fn routes() -> Vec<(&'static str, &'static str, crate::api::HandlerFn)> {
    vec![
        ("GET", "/nodes", boxed_handler(list_nodes)),
        ("POST", "/nodes/test", boxed_handler(test_node)),
        ("POST", "/nodes/fetch-config", boxed_handler(fetch_node_config)),
        ("POST", "/nodes", boxed_handler(create_node)),
        ("PATCH", "/nodes/:id", boxed_handler(update_node)),
        ("DELETE", "/nodes/:id", boxed_handler(delete_node)),
    ]
}
