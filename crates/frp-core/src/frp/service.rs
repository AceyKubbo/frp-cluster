//! Port of `server/frp/service.ts` plus node probing (`server/monitor.ts` `refreshNode` / `refreshAll`).
//!
//! Provides config read/write (HTTP API + SSH fallback), Store proxy/visitor CRUD, structured
//! `[[proxies]]` / `[[visitors]]` mutation, node actions, connection testing and cached runtime
//! refresh. Exposes [`FrpServiceProbe`] as the default [`NodeProbeTrigger`] implementation.

use std::collections::HashMap;
use std::sync::{Arc, Weak};

use futures::future::{join_all, BoxFuture, Shared};
use serde_json::{json, Map, Value};
use url::Url;

use crate::db::rows::{
    default_summary, get_node_dto, get_node_raw, get_node_state_row, insert_metric_sample, json_parse,
    row_to_conn_input, upsert_node_state,
};
use crate::db::{all_sql, get_one, run_sql, NodeConnInput};
use crate::error::{CoreError, CoreResult};
use crate::frp::adapter::{
    clear_offline_http, collect_frpc_http, collect_frps_http, create_store_proxy_http,
    create_store_visitor_http, delete_store_proxy_http, delete_store_visitor_http,
    get_store_proxies_http, get_store_visitors_http, read_config_http, reload_frpc_http,
    stop_frpc_http, test_node_http, update_store_proxy_http, update_store_visitor_http,
    write_config_http, FrpRuntimeData,
};
use crate::frp::definitions::{
    build_proxy_definition, build_visitor_definition, flatten_proxy_definition,
    flatten_visitor_definition, validate_client_toml_semantics, validate_client_toml_semantics_json,
    validate_proxy_definition, validate_visitor_definition,
};
use crate::frp::toml::{json_to_toml, parse_toml, stringify_toml, toml_to_json, validate_toml};
use crate::jsutil::{
    js_round, js_string, js_to_number, js_truthy, now_iso, now_ms, str_or_empty, to_number, uuid,
};
use crate::monitor::{cleanup_metrics, resolve_alerts_by_dedupe, upsert_active_alert};
use crate::runtime::{NodeProbeTrigger, RuntimeCore};
use crate::ssh::{
    assert_safe_config_path, assert_safe_service_name, read_remote_config, restart_remote_service,
    write_remote_config, SshConnectOptions,
};

const EXT_PROBE_SHARED: &str = "frp_service_probe_shared";

#[derive(Debug, Clone, Default)]
pub struct ConfigWriteOptions {
    pub reload: Option<bool>,
    pub restart: Option<bool>,
    pub note: Option<String>,
}

pub fn is_demo_conn(conn: &NodeConnInput) -> bool {
    conn.is_demo || conn.endpoint.starts_with("demo://")
}

fn mget<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    v.as_object().and_then(|m| m.get(key))
}

fn num_or(v: Option<&Value>, fallback: f64) -> f64 {
    match v {
        Some(val) if js_truthy(val) => js_to_number(val),
        _ => fallback,
    }
}

fn json_num(n: f64) -> Value {
    if !n.is_finite() {
        return Value::Null;
    }
    if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
        json!(n as i64)
    } else {
        json!(n)
    }
}

fn ensure_summary(raw: Option<&Value>) -> Value {
    let mut base = serde_json::to_value(default_summary()).unwrap_or_else(|_| json!({}));
    if let (Some(dst), Some(src)) = (base.as_object_mut(), raw.and_then(|v| v.as_object())) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    base
}

fn derive_runtime_status(kind: &str, proxies: &[Value], latency_ms: i64, fallback: &str) -> String {
    if kind == "frpc" {
        let bad = proxies.iter().any(|p| {
            let err = p.get("err").filter(|v| js_truthy(v)).map(js_string).unwrap_or_default();
            let st = str_or_empty(p.get("status")).to_lowercase();
            err.trim().len() > 0 || st.contains("error")
        });
        if bad {
            return "degraded".to_string();
        }
    }
    if latency_ms > 2000 {
        return "degraded".to_string();
    }
    if fallback == "degraded" {
        "degraded".to_string()
    } else {
        "online".to_string()
    }
}

pub fn get_ssh_opts(conn: &NodeConnInput) -> SshConnectOptions {
    let default_host = Url::parse(&conn.endpoint)
        .ok()
        .and_then(|u| u.host_str().map(|s| s.to_string()))
        .unwrap_or_default();
    let host = if !conn.ssh_host.is_empty() {
        conn.ssh_host.clone()
    } else if !default_host.is_empty() {
        default_host
    } else {
        "127.0.0.1".to_string()
    };
    SshConnectOptions {
        host,
        port: if conn.ssh_port != 0 { conn.ssh_port } else { 22 },
        username: if !conn.ssh_user.is_empty() { conn.ssh_user.clone() } else { "root".to_string() },
        password: conn.ssh_password.clone(),
        private_key: conn.ssh_private_key.clone(),
        passphrase: String::new(),
        timeout_ms: Some(10000),
    }
}

// ---------------------------------------------------------------------------
// Runtime collection & connection testing
// ---------------------------------------------------------------------------

pub async fn collect_node_runtime(core: &RuntimeCore, conn: &NodeConnInput) -> CoreResult<FrpRuntimeData> {
    let raw_timeout = if conn.timeout_ms > 0 { conn.timeout_ms } else { 6000 };
    let timeout_ms = raw_timeout.clamp(500, 30000) as u64;

    let fut = async {
        if is_demo_conn(conn) {
            let v = crate::demo::collect_demo_runtime(core, conn).await?;
            let proxies = v.get("proxies").and_then(|x| x.as_array()).cloned().unwrap_or_default();
            let visitors = v.get("visitors").and_then(|x| x.as_array()).cloned().unwrap_or_default();
            let clients = v.get("clients").and_then(|x| x.as_array()).cloned().unwrap_or_default();
            let store_proxies =
                v.get("storeProxies").and_then(|x| x.as_array()).cloned().unwrap_or_default();
            let summary = ensure_summary(v.get("summary"));
            let raw_status = str_or_empty(v.get("status"));
            let latency_ms = to_number(v.get("latencyMs"), 0.0) as i64;
            let status = if raw_status == "offline" {
                "offline".to_string()
            } else {
                derive_runtime_status(&conn.kind, &proxies, latency_ms, &raw_status)
            };
            let capabilities = v
                .get("capabilities")
                .cloned()
                .and_then(|c| serde_json::from_value(c).ok())
                .unwrap_or_default();
            Ok(FrpRuntimeData {
                ok: v.get("ok").map(js_truthy).unwrap_or(true),
                latency_ms,
                version: str_or_empty(v.get("version")),
                status,
                server_info: v.get("serverInfo").cloned().filter(|s| !s.is_null()),
                proxies,
                visitors,
                clients,
                store_proxies,
                capabilities,
                summary,
            })
        } else {
            let mut runtime = if conn.kind == "frps" {
                collect_frps_http(conn).await?
            } else {
                collect_frpc_http(conn).await?
            };
            runtime.summary = ensure_summary(Some(&runtime.summary));
            runtime.status = derive_runtime_status(
                &conn.kind,
                &runtime.proxies,
                runtime.latency_ms,
                &runtime.status,
            );
            Ok(runtime)
        }
    };

    match tokio::time::timeout(std::time::Duration::from_millis(timeout_ms), fut).await {
        Ok(res) => res,
        Err(_) => Err(CoreError::internal(format!("采集超时（{timeout_ms}ms）"))),
    }
}

pub async fn test_connection_value(core: &RuntimeCore, conn: &NodeConnInput) -> Value {
    if is_demo_conn(conn) {
        return match crate::demo::test_demo_node(core, conn).await {
            Ok(v) => v,
            Err(e) => json!({
                "ok": false,
                "latencyMs": Value::Null,
                "version": "",
                "capabilities": {},
                "message": e.message,
            }),
        };
    }
    serde_json::to_value(test_node_http(conn).await).unwrap_or_else(|e| {
        json!({
            "ok": false,
            "latencyMs": Value::Null,
            "version": "",
            "capabilities": {},
            "message": e.to_string(),
        })
    })
}

pub async fn update_node_cache_quietly(core: &RuntimeCore, conn: &NodeConnInput) {
    let Ok(runtime) = collect_node_runtime(core, conn).await else {
        return;
    };
    let node_id = conn.id.clone();
    let _ = core
        .db
        .run(move |db| {
            let prev = get_node_state_row(db, &node_id)?;
            let prev_str = |k: &str| prev.as_ref().and_then(|p| p.get(k)).cloned();
            let status = prev_str("status")
                .filter(|v| js_truthy(v))
                .unwrap_or_else(|| json!(runtime.status));
            let latency = prev
                .as_ref()
                .and_then(|p| p.get("latency_ms"))
                .filter(|v| !v.is_null())
                .cloned()
                .unwrap_or_else(|| json!(runtime.latency_ms));
            let version = if !runtime.version.is_empty() {
                Value::String(runtime.version.clone())
            } else {
                prev_str("version").unwrap_or_else(|| json!(""))
            };
            let now = now_iso();
            let last_seen = prev_str("last_seen_at")
                .filter(|v| js_truthy(v))
                .unwrap_or_else(|| json!(now));
            let checked = prev_str("checked_at")
                .filter(|v| js_truthy(v))
                .unwrap_or_else(|| json!(now));
            upsert_node_state(
                db,
                &node_id,
                &json!({
                    "status": status,
                    "latencyMs": latency,
                    "version": version,
                    "lastSeenAt": last_seen,
                    "checkedAt": checked,
                    "capabilities": runtime.capabilities,
                    "summary": runtime.summary,
                    "serverInfo": runtime.server_info,
                    "proxies": runtime.proxies,
                    "visitors": runtime.visitors,
                    "clients": runtime.clients,
                    "storeProxies": runtime.store_proxies,
                }),
            )
        })
        .await;
}

// ---------------------------------------------------------------------------
// Store proxies
// ---------------------------------------------------------------------------

fn map_store_error(err: CoreError) -> CoreError {
    let msg = err.message.clone();
    match err.status {
        404 => CoreError::unprocessable(
            "Store 未开启或代理不存在（需确认 frpc 已配置 store.path，且代理名存在）",
        ),
        409 => CoreError::conflict(msg),
        401 | 403 => CoreError::forbidden(msg),
        _ => CoreError::bad_request(format!("Store 操作失败：{msg}")),
    }
}

fn map_visitor_store_error(err: CoreError) -> CoreError {
    let msg = err.message.clone();
    match err.status {
        404 => CoreError::unprocessable(
            "Store Visitor 接口不可用或 Visitor 不存在（需 frpc 开启 store.path 且版本支持 /api/store/visitors；也可改用 TOML 配置 Visitor）",
        ),
        409 => CoreError::conflict(msg),
        401 | 403 => CoreError::forbidden(msg),
        _ => CoreError::bad_request(format!("Store Visitor 操作失败：{msg}")),
    }
}

fn ensure_named_item(mut item: Value, name: &str, fallback: &Value) -> Value {
    if !item.is_object() {
        item = fallback.clone();
    }
    if let Some(obj) = item.as_object_mut() {
        if !obj.get("name").map(js_truthy).unwrap_or(false) {
            obj.insert("name".to_string(), json!(name));
        }
        if !obj.get("type").map(js_truthy).unwrap_or(false) {
            if let Some(t) = fallback.get("type").filter(|v| js_truthy(v)) {
                obj.insert("type".to_string(), t.clone());
            }
        }
    }
    item
}

pub async fn get_store_proxies_service(core: &RuntimeCore, conn: &NodeConnInput) -> CoreResult<Value> {
    if conn.kind != "frpc" && !is_demo_conn(conn) {
        return Ok(json!({ "enabled": false, "proxies": [] }));
    }
    if is_demo_conn(conn) {
        return crate::demo::get_demo_store_proxies(core, conn).await;
    }
    match get_store_proxies_http(conn).await {
        Ok(res) => {
            if res.enabled {
                let node_id = conn.id.clone();
                let proxies = res.proxies.clone();
                let _ = core
                    .db
                    .run(move |db| {
                        let prev = get_node_state_row(db, &node_id)?;
                        let status = prev
                            .as_ref()
                            .and_then(|p| p.get("status"))
                            .filter(|v| js_truthy(v))
                            .cloned()
                            .unwrap_or_else(|| json!("online"));
                        upsert_node_state(
                            db,
                            &node_id,
                            &json!({
                                "status": status,
                                "capabilities": { "store": true, "api": true },
                                "storeProxies": proxies,
                            }),
                        )
                    })
                    .await;
            }
            Ok(serde_json::to_value(res)?)
        }
        Err(e) if e.status == 404 => Ok(json!({ "enabled": false, "proxies": [] })),
        Err(e) => Err(e),
    }
}

pub async fn create_store_proxy_service(
    core: &RuntimeCore,
    conn: &NodeConnInput,
    proxy: &Value,
) -> CoreResult<Value> {
    if conn.kind != "frpc" && !is_demo_conn(conn) {
        return Err(CoreError::unprocessable("Store 代理下发仅适用于 frpc 节点"));
    }
    if is_demo_conn(conn) {
        return crate::demo::create_demo_store_proxy(core, conn, proxy).await;
    }
    crate::frp::adapter::assert_valid_store_proxy(proxy, Some(true))?;
    match create_store_proxy_http(conn, proxy).await {
        Ok(created) => {
            update_node_cache_quietly(core, conn).await;
            Ok(ensure_named_item(
                created,
                &str_or_empty(proxy.get("name")),
                proxy,
            ))
        }
        Err(e) => Err(map_store_error(e)),
    }
}

pub async fn update_store_proxy_service(
    core: &RuntimeCore,
    conn: &NodeConnInput,
    name: &str,
    proxy: &Value,
) -> CoreResult<Value> {
    if conn.kind != "frpc" && !is_demo_conn(conn) {
        return Err(CoreError::unprocessable("Store 代理更新仅适用于 frpc 节点"));
    }
    if is_demo_conn(conn) {
        return crate::demo::update_demo_store_proxy(core, conn, name, proxy).await;
    }
    match update_store_proxy_http(conn, name, proxy).await {
        Ok(updated) => {
            update_node_cache_quietly(core, conn).await;
            Ok(ensure_named_item(updated, name, proxy))
        }
        Err(e) => Err(map_store_error(e)),
    }
}

pub async fn delete_store_proxy_service(
    core: &RuntimeCore,
    conn: &NodeConnInput,
    name: &str,
) -> CoreResult<()> {
    if conn.kind != "frpc" && !is_demo_conn(conn) {
        return Err(CoreError::unprocessable("Store 代理删除仅适用于 frpc 节点"));
    }
    if is_demo_conn(conn) {
        crate::demo::delete_demo_store_proxy(core, conn, name).await?;
        return Ok(());
    }
    match delete_store_proxy_http(conn, name).await {
        Ok(()) => {
            update_node_cache_quietly(core, conn).await;
            Ok(())
        }
        Err(e) => Err(map_store_error(e)),
    }
}

// ---------------------------------------------------------------------------
// Store visitors
// ---------------------------------------------------------------------------

pub async fn get_store_visitors_service(core: &RuntimeCore, conn: &NodeConnInput) -> CoreResult<Value> {
    if conn.kind != "frpc" && !is_demo_conn(conn) {
        return Ok(json!({ "enabled": false, "visitors": [] }));
    }
    if is_demo_conn(conn) {
        return crate::demo::get_demo_store_visitors(core, conn).await;
    }
    match get_store_visitors_http(conn).await {
        Ok(res) => {
            let node_id = conn.id.clone();
            let enabled = res.enabled;
            let _ = core
                .db
                .run(move |db| {
                    let prev = get_node_state_row(db, &node_id)?;
                    let status = prev
                        .as_ref()
                        .and_then(|p| p.get("status"))
                        .filter(|v| js_truthy(v))
                        .cloned()
                        .unwrap_or_else(|| json!("online"));
                    upsert_node_state(
                        db,
                        &node_id,
                        &json!({
                            "status": status,
                            "capabilities": { "storeVisitor": enabled },
                        }),
                    )
                })
                .await;
            Ok(serde_json::to_value(res)?)
        }
        Err(e) if e.status == 404 => Ok(json!({ "enabled": false, "visitors": [] })),
        Err(e) => Err(e),
    }
}

pub async fn create_store_visitor_service(
    core: &RuntimeCore,
    conn: &NodeConnInput,
    visitor: &Value,
) -> CoreResult<Value> {
    if conn.kind != "frpc" && !is_demo_conn(conn) {
        return Err(CoreError::unprocessable("Store Visitor 下发仅适用于 frpc 节点"));
    }
    let clean = validate_visitor_definition(visitor)?;
    if is_demo_conn(conn) {
        return crate::demo::create_demo_store_visitor(core, conn, &clean).await;
    }
    match create_store_visitor_http(conn, &clean).await {
        Ok(created) => {
            update_node_cache_quietly(core, conn).await;
            Ok(ensure_named_item(created, &str_or_empty(clean.get("name")), &clean))
        }
        Err(e) => Err(map_visitor_store_error(e)),
    }
}

pub async fn update_store_visitor_service(
    core: &RuntimeCore,
    conn: &NodeConnInput,
    name: &str,
    visitor: &Value,
) -> CoreResult<Value> {
    if conn.kind != "frpc" && !is_demo_conn(conn) {
        return Err(CoreError::unprocessable("Store Visitor 更新仅适用于 frpc 节点"));
    }
    let empty = json!({});
    let v = if visitor.is_null() { &empty } else { visitor };
    if is_demo_conn(conn) {
        return crate::demo::update_demo_store_visitor(core, conn, name, v).await;
    }
    match update_store_visitor_http(conn, name, v).await {
        Ok(updated) => {
            update_node_cache_quietly(core, conn).await;
            Ok(ensure_named_item(updated, name, v))
        }
        Err(e) => Err(map_visitor_store_error(e)),
    }
}

pub async fn delete_store_visitor_service(
    core: &RuntimeCore,
    conn: &NodeConnInput,
    name: &str,
) -> CoreResult<()> {
    if conn.kind != "frpc" && !is_demo_conn(conn) {
        return Err(CoreError::unprocessable("Store Visitor 删除仅适用于 frpc 节点"));
    }
    if is_demo_conn(conn) {
        crate::demo::delete_demo_store_visitor(core, conn, name).await?;
        return Ok(());
    }
    match delete_store_visitor_http(conn, name).await {
        Ok(()) => {
            update_node_cache_quietly(core, conn).await;
            Ok(())
        }
        Err(e) => Err(map_visitor_store_error(e)),
    }
}

// ---------------------------------------------------------------------------
// Config read / write
// ---------------------------------------------------------------------------

pub async fn read_node_config_service(core: &RuntimeCore, conn: &NodeConnInput) -> CoreResult<Value> {
    if is_demo_conn(conn) {
        let content = crate::demo::read_demo_config(core, conn).await?;
        return Ok(json!({ "content": content, "source": "demo", "editable": true }));
    }

    if conn.kind == "frpc" {
        let http_err = match read_config_http(conn).await {
            Ok(content) => {
                return Ok(json!({ "content": content, "source": "api", "editable": true }));
            }
            Err(e) => e,
        };
        if conn.ssh_enabled && !conn.config_path.is_empty() {
            let opts = get_ssh_opts(conn);
            let executor = core.ssh_executor();
            let ssh_res = async {
                assert_safe_config_path(&conn.config_path)?;
                read_remote_config(executor.as_ref(), &opts, &conn.config_path, conn.use_sudo).await
            }
            .await;
            return match ssh_res {
                Ok(content) => Ok(json!({ "content": content, "source": "ssh", "editable": true })),
                Err(se) => Err(CoreError::new(
                    502,
                    format!(
                        "读取 frpc 配置失败：API（{}）；SSH（{}）",
                        if http_err.message.is_empty() { "未知" } else { &http_err.message },
                        se.message
                    ),
                )),
            };
        }
        return Err(CoreError::new(
            502,
            format!(
                "读取 frpc 配置失败：{}",
                if http_err.message.is_empty() { "未知错误" } else { &http_err.message }
            ),
        ));
    }

    // frps 仅通过 SSH 读写
    if !conn.ssh_enabled || conn.config_path.is_empty() {
        return Err(CoreError::unprocessable(
            "frps 配置管理需要启用 SSH 托管并填写配置文件路径（configPath）",
        ));
    }
    assert_safe_config_path(&conn.config_path)?;
    let opts = get_ssh_opts(conn);
    let executor = core.ssh_executor();
    match read_remote_config(executor.as_ref(), &opts, &conn.config_path, conn.use_sudo).await {
        Ok(content) => Ok(json!({ "content": content, "source": "ssh", "editable": true })),
        Err(e) => Err(CoreError::new(502, format!("通过 SSH 读取 frps 配置失败：{}", e.message))),
    }
}

async fn save_config_backup(
    core: &RuntimeCore,
    conn: &NodeConnInput,
    content: &str,
    note: &str,
) -> CoreResult<String> {
    let id = uuid();
    let node_id = conn.id.clone();
    let node_name = if conn.name.is_empty() { conn.id.clone() } else { conn.name.clone() };
    let body = content.to_string();
    let note_s = note.to_string();
    let size = content.as_bytes().len() as i64;
    let id_for_return = id.clone();
    core.db
        .run(move |db| {
            run_sql(
                db,
                "INSERT INTO config_backups (id, node_id, node_name, content, note, size, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                &[json!(id), json!(node_id), json!(node_name), json!(body), json!(note_s), json!(size), json!(now_iso())],
            )?;
            Ok(())
        })
        .await?;
    Ok(id_for_return)
}

pub async fn write_node_config_service(
    core: &RuntimeCore,
    conn: &NodeConnInput,
    content: &str,
    opts: ConfigWriteOptions,
) -> CoreResult<Value> {
    if content.trim().is_empty() {
        return Err(CoreError::bad_request("配置内容不能为空"));
    }
    let parsed = validate_toml(content).map_err(|e| CoreError::bad_request(e.message))?;
    if conn.kind == "frpc" {
        validate_client_toml_semantics(&parsed).map_err(|e| CoreError::bad_request(e.message))?;
    }

    if !is_demo_conn(conn) && conn.kind == "frps" && (!conn.ssh_enabled || conn.config_path.is_empty()) {
        return Err(CoreError::unprocessable("frps 修改配置需要启用 SSH 托管"));
    }
    if !is_demo_conn(conn) && !conn.config_path.is_empty() {
        assert_safe_config_path(&conn.config_path).map_err(|e| CoreError::bad_request(e.message))?;
    }

    // 读取写入前的旧配置用于本地备份
    let mut backup_note = opts
        .note
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            if conn.kind == "frps" {
                "frps 配置写入前备份".to_string()
            } else {
                "frpc 配置写入前备份".to_string()
            }
        });
    let old_content = match read_node_config_service(core, conn).await {
        Ok(v) => str_or_empty(v.get("content")),
        Err(read_err) => {
            backup_note = format!(
                "{backup_note}（警告：写入前读取旧配置失败，本地备份内容为空；{}）",
                read_err.message
            );
            String::new()
        }
    };
    let backup_id = save_config_backup(core, conn, &old_content, &backup_note).await?;

    let message = if is_demo_conn(conn) {
        crate::demo::runtime::write_demo_config_opts(core, conn, content, opts.reload, opts.restart)
            .await?;
        let extra = if opts.restart.unwrap_or(false) {
            "并已模拟重启服务"
        } else if opts.reload.unwrap_or(true) && conn.kind == "frpc" {
            "并已触发热加载"
        } else {
            ""
        };
        format!("演示配置已保存{extra}，旧配置已备份（模拟成功）")
    } else if conn.kind == "frpc" {
        let mut wrote_via_ssh = false;
        if let Err(e) = write_config_http(conn, content).await {
            if conn.ssh_enabled && !conn.config_path.is_empty() {
                let opts_ssh = get_ssh_opts(conn);
                let executor = core.ssh_executor();
                match write_remote_config(
                    executor.as_ref(),
                    &opts_ssh,
                    &conn.config_path,
                    content,
                    conn.use_sudo,
                )
                .await
                {
                    Ok(_) => wrote_via_ssh = true,
                    Err(se) => {
                        return Err(CoreError::new(
                            502,
                            format!(
                                "写入 frpc 配置失败：API（{}）；SSH（{}）",
                                if e.message.is_empty() { "未知" } else { &e.message },
                                se.message
                            ),
                        ));
                    }
                }
            } else {
                let status_code = if e.status == 404 || e.status == 405 { 422 } else { 502 };
                return Err(CoreError::new(
                    status_code,
                    format!(
                        "写入 frpc 配置失败：{}",
                        if e.message.is_empty() { "未知错误" } else { &e.message }
                    ),
                ));
            }
        }

        let mut messages: Vec<String> = vec![
            if wrote_via_ssh {
                "配置已通过 SSH 写入并生成远端 .bak 备份".to_string()
            } else {
                "配置已通过 API 写入".to_string()
            },
        ];
        if opts.reload.unwrap_or(true) {
            match reload_frpc_http(conn, true).await {
                Ok(_) => messages.push("热加载成功".to_string()),
                Err(re) => messages.push(format!("热加载失败：{}", re.message)),
            }
        }
        if opts.restart.unwrap_or(false) && conn.ssh_enabled {
            let service_name = if conn.service_name.is_empty() {
                "frpc"
            } else {
                conn.service_name.as_str()
            };
            let res = match assert_safe_service_name(service_name) {
                Ok(safe_name) => {
                    let opts_ssh = get_ssh_opts(conn);
                    let executor = core.ssh_executor();
                    restart_remote_service(executor.as_ref(), &opts_ssh, &safe_name, conn.use_sudo)
                        .await
                        .map(|_| ())
                }
                Err(ee) => Err(ee),
            };
            match res {
                Ok(()) => messages.push("SSH 重启服务成功".to_string()),
                Err(re) => messages.push(format!("SSH 重启失败：{}", re.message)),
            }
        }
        messages.join("，")
    } else {
        // frps via SSH
        let path = if conn.config_path.is_empty() {
            "/etc/frp/frps.toml"
        } else {
            conn.config_path.as_str()
        };
        let opts_ssh = get_ssh_opts(conn);
        let executor = core.ssh_executor();
        write_remote_config(executor.as_ref(), &opts_ssh, path, content, conn.use_sudo)
            .await
            .map_err(|e| CoreError::new(502, format!("通过 SSH 写入 frps 配置失败：{}", e.message)))?;

        let should_restart = opts
            .restart
            .unwrap_or_else(|| opts.reload.unwrap_or(true));
        if should_restart {
            let service_name = if conn.service_name.is_empty() {
                "frps"
            } else {
                conn.service_name.as_str()
            };
            let res = match assert_safe_service_name(service_name) {
                Ok(safe_name) => {
                    restart_remote_service(executor.as_ref(), &opts_ssh, &safe_name, conn.use_sudo)
                        .await
                        .map(|_| ())
                }
                Err(ee) => Err(ee),
            };
            match res {
                Ok(()) => {
                    "frps 配置已写入远端（含 .bak 备份）并重启服务成功".to_string()
                }
                Err(re) => format!("frps 配置已写入远端，但重启服务失败：{}", re.message),
            }
        } else {
            "frps 配置已写入远端（含 .bak 备份），未重启服务".to_string()
        }
    };

    Ok(json!({ "ok": true, "message": message, "backupId": backup_id }))
}

// ---------------------------------------------------------------------------
// Structured [[proxies]] / [[visitors]] mutation in frpc.toml
// ---------------------------------------------------------------------------

pub async fn mutate_config_list_service(
    core: &RuntimeCore,
    conn: &NodeConnInput,
    kind: &str,
    action: &str,
    payload: &Value,
    reload: bool,
    restart: bool,
) -> CoreResult<Value> {
    if conn.kind != "frpc" {
        return Err(CoreError::unprocessable(
            "仅 frpc 支持在配置文件中管理 proxies / visitors",
        ));
    }
    let current = read_node_config_service(core, conn).await?;
    let content_str = str_or_empty(current.get("content"));
    let parsed_toml = parse_toml(&content_str).map_err(|e| {
        CoreError::bad_request(format!("当前配置不是有效 TOML，无法结构化修改：{}", e.message))
    })?;
    let mut cfg = toml_to_json(&parsed_toml);

    let mut arr: Vec<Value> = cfg
        .get(kind)
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let label = if kind == "visitors" { "Visitor" } else { "代理" };
    let mut saved_item: Option<Value> = None;

    if action == "upsert" {
        let name = payload
            .get("name")
            .map(js_string)
            .unwrap_or_default()
            .trim()
            .to_string();
        if name.is_empty() {
            return Err(CoreError::bad_request(format!("{label}名称 name 不能为空")));
        }
        let idx = arr
            .iter()
            .position(|x| x.get("name").map(js_string).unwrap_or_default() == name);

        let flat = if kind == "visitors" {
            let base_type = idx
                .and_then(|i| arr[i].get("type"))
                .filter(|v| js_truthy(v))
                .map(js_string)
                .unwrap_or_else(|| "stcp".to_string());
            let base = idx.map(|i| {
                let t = arr[i]
                    .get("type")
                    .map(js_string)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "stcp".to_string());
                json!({
                    "name": arr[i].get("name").cloned().unwrap_or(Value::Null),
                    "type": arr[i].get("type").cloned().unwrap_or(Value::Null),
                    t: arr[i].clone(),
                })
            });
            let mut b = build_visitor_definition(payload, Some(&base_type), base.as_ref());
            if let Some(m) = b.as_object_mut() {
                m.insert("name".to_string(), json!(name));
            }
            let c = validate_visitor_definition(&b)
                .map_err(|e| CoreError::new(if (400..600).contains(&e.status) { e.status } else { 400 }, e.message))?;
            flatten_visitor_definition(&c)
        } else {
            let base_type = idx
                .and_then(|i| arr[i].get("type"))
                .filter(|v| js_truthy(v))
                .map(js_string)
                .unwrap_or_else(|| "tcp".to_string());
            let base = idx.map(|i| {
                let t = arr[i]
                    .get("type")
                    .map(js_string)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "tcp".to_string());
                json!({
                    "name": arr[i].get("name").cloned().unwrap_or(Value::Null),
                    "type": arr[i].get("type").cloned().unwrap_or(Value::Null),
                    t: arr[i].clone(),
                })
            });
            let mut b = build_proxy_definition(payload, Some(&base_type), base.as_ref());
            if let Some(m) = b.as_object_mut() {
                m.insert("name".to_string(), json!(name));
            }
            let c = validate_proxy_definition(&b)
                .map_err(|e| CoreError::new(if (400..600).contains(&e.status) { e.status } else { 400 }, e.message))?;
            flatten_proxy_definition(&c)
        };

        match idx {
            Some(i) => arr[i] = flat.clone(),
            None => arr.push(flat.clone()),
        }
        saved_item = Some(flat);
    } else {
        let name = payload
            .get("name")
            .map(js_string)
            .unwrap_or_default()
            .trim()
            .to_string();
        if name.is_empty() {
            return Err(CoreError::bad_request("缺少要删除的名称 name"));
        }
        let idx = arr
            .iter()
            .position(|x| x.get("name").map(js_string).unwrap_or_default() == name);
        let Some(i) = idx else {
            return Err(CoreError::not_found(format!(
                "frpc.toml 的 [[{kind}]] 中不存在名为 {name} 的{label}"
            )));
        };
        arr.remove(i);
    }

    if let Some(map) = cfg.as_object_mut() {
        map.insert(kind.to_string(), Value::Array(arr));
    }
    validate_client_toml_semantics_json(&cfg).map_err(|e| CoreError::bad_request(e.message))?;
    let toml_val = json_to_toml(&cfg).ok_or_else(|| CoreError::bad_request("配置内容无效"))?;
    let toml_text = stringify_toml(&toml_val)?;

    let res = write_node_config_service(
        core,
        conn,
        &toml_text,
        ConfigWriteOptions {
            reload: Some(reload),
            restart: Some(restart),
            note: Some(format!(
                "{label} {}前自动备份",
                if action == "upsert" { "写入" } else { "删除" }
            )),
        },
    )
    .await?;
    update_node_cache_quietly(core, conn).await;

    let mut out = Map::new();
    out.insert("ok".to_string(), json!(true));
    out.insert(
        "message".to_string(),
        res.get("message").cloned().unwrap_or(Value::Null),
    );
    out.insert(
        "backupId".to_string(),
        res.get("backupId").cloned().unwrap_or(Value::Null),
    );
    if let Some(item) = saved_item {
        out.insert("item".to_string(), item);
    }
    Ok(Value::Object(out))
}

// ---------------------------------------------------------------------------
// Node actions
// ---------------------------------------------------------------------------

fn action_ok(message: &str) -> Value {
    json!({ "ok": true, "message": message })
}

fn action_err(message: &str) -> Value {
    json!({ "ok": false, "message": message })
}

pub async fn run_node_action_service(
    core: &RuntimeCore,
    conn: &NodeConnInput,
    action: &str,
    params: &Value,
) -> CoreResult<Value> {
    if is_demo_conn(conn) {
        return crate::demo::run_demo_action(core, conn, action, params).await;
    }

    let inner: CoreResult<Value> = async {
        match action {
            "reload" => {
                if conn.kind != "frpc" {
                    return Ok(action_err("仅 frpc 支持 /api/reload 热加载"));
                }
                let strict = params
                    .get("strictConfig")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                reload_frpc_http(conn, strict).await?;
                Ok(action_ok("frpc 配置热加载指令执行成功"))
            }
            "stop" => {
                if conn.kind != "frpc" {
                    return Ok(action_err("仅 frpc 支持 /api/stop 停止接口"));
                }
                match stop_frpc_http(conn).await {
                    Ok(out) => Ok(json!({
                        "ok": true,
                        "message": "frpc 优雅停止指令已下发",
                        "output": out,
                    })),
                    Err(e) => {
                        let lower = e.message.to_lowercase();
                        if lower.contains("socket")
                            || lower.contains("hang up")
                            || lower.contains("econnreset")
                            || lower.contains("closed")
                        {
                            Ok(action_ok("停止指令已送达，frpc 已主动断开管理连接"))
                        } else {
                            Err(e)
                        }
                    }
                }
            }
            "restart" => {
                if !conn.ssh_enabled {
                    return Ok(action_err("未启用 SSH 托管，无法重启系统服务"));
                }
                let service_name = if !conn.service_name.is_empty() {
                    conn.service_name.clone()
                } else if conn.kind == "frps" {
                    "frps".to_string()
                } else {
                    "frpc".to_string()
                };
                assert_safe_service_name(&service_name)?;
                let use_sudo = params
                    .get("useSudo")
                    .map(js_truthy)
                    .unwrap_or(conn.use_sudo);
                let opts = get_ssh_opts(conn);
                let executor = core.ssh_executor();
                restart_remote_service(executor.as_ref(), &opts, &service_name, use_sudo).await?;
                Ok(action_ok(&format!("已通过 SSH 重启系统服务 {service_name}")))
            }
            "clearOffline" => {
                if conn.kind != "frps" {
                    return Ok(action_err("仅 frps 支持清理离线代理"));
                }
                let out = clear_offline_http(conn).await?;
                Ok(json!({
                    "ok": true,
                    "message": "frps 离线代理清理指令执行成功",
                    "output": out,
                }))
            }
            _ => Ok(action_err(&format!("不支持的操作：{action}"))),
        }
    }
    .await;

    match inner {
        Ok(v) => Ok(v),
        Err(e) => Ok(action_err(&e.message)),
    }
}

// ---------------------------------------------------------------------------
// Node probing (port of server/monitor.ts doRefreshNode / refreshAll)
// ---------------------------------------------------------------------------

type SharedNodeFut = Shared<BoxFuture<'static, CoreResult<Value>>>;

#[derive(Default)]
struct ProbeShared {
    in_flight_nodes: std::sync::Mutex<HashMap<String, SharedNodeFut>>,
    in_flight_all: std::sync::Mutex<Option<SharedNodeFut>>,
}

fn get_probe_shared(core: &RuntimeCore) -> Arc<ProbeShared> {
    if let Some(s) = core.extension::<ProbeShared>(EXT_PROBE_SHARED) {
        return s;
    }
    let s = Arc::new(ProbeShared::default());
    core.set_extension(EXT_PROBE_SHARED, s.clone());
    s
}

pub async fn refresh_node_core(
    core: &Arc<RuntimeCore>,
    node_id: &str,
    broadcast: bool,
) -> CoreResult<Value> {
    let shared = get_probe_shared(core);
    let existing = {
        let g = shared.in_flight_nodes.lock().unwrap_or_else(|e| e.into_inner());
        g.get(node_id).cloned()
    };
    if let Some(fut) = existing {
        return fut.await;
    }

    let core_c = core.clone();
    let shared_c = shared.clone();
    let nid = node_id.to_string();
    let fut: BoxFuture<'static, CoreResult<Value>> = Box::pin(async move {
        let res = do_refresh_node(&core_c, &nid, broadcast).await;
        let mut g = shared_c.in_flight_nodes.lock().unwrap_or_else(|e| e.into_inner());
        g.remove(&nid);
        res
    });
    let shared_fut = futures::future::FutureExt::shared(fut);

    // Double-check after acquiring lock to avoid duplicate registration.
    let dup = {
        let mut g = shared.in_flight_nodes.lock().unwrap_or_else(|e| e.into_inner());
        match g.get(node_id).cloned() {
            Some(ex) => Some(ex),
            None => {
                g.insert(node_id.to_string(), shared_fut.clone());
                None
            }
        }
    };
    match dup {
        Some(ex) => ex.await,
        None => shared_fut.await,
    }
}

fn normalize_match_host(raw: &str) -> String {
    crate::frpc_admin::clean_host_input(raw)
        .trim()
        .trim_end_matches('.')
        .to_lowercase()
}

fn frps_bind_port_from_row(row: &Map<String, Value>, server_info: &Value) -> i64 {
    let from_info = mget(server_info, "bindPort")
        .or_else(|| mget(server_info, "bind_port"))
        .map(js_to_number)
        .filter(|n| n.is_finite() && *n > 0.0);
    if let Some(p) = from_info {
        return p as i64;
    }
    match row.get("server_port") {
        Some(v) if js_truthy(v) => {
            let n = js_to_number(v);
            if n.is_finite() && n > 0.0 {
                n as i64
            } else {
                7000
            }
        }
        _ => 7000,
    }
}

fn frps_matches_config_endpoint(row: &Map<String, Value>, server_info: &Value, host: &str, port: i64) -> bool {
    if host.is_empty() || frps_bind_port_from_row(row, server_info) != port {
        return false;
    }
    let mut candidates = vec![
        normalize_match_host(&str_or_empty(row.get("server_addr"))),
        normalize_match_host(&str_or_empty(row.get("endpoint"))),
    ];
    if row.get("ssh_enabled").map(js_truthy).unwrap_or(false) {
        candidates.push(normalize_match_host(&str_or_empty(row.get("ssh_host"))));
    }
    if let Some(si) = mget(server_info, "serverAddr") {
        candidates.push(normalize_match_host(&js_string(si)));
    }
    if let Some(si) = mget(server_info, "server_addr") {
        candidates.push(normalize_match_host(&js_string(si)));
    }
    candidates.iter().any(|c| !c.is_empty() && c == host)
}

/// Best-effort reconcile of an frpc node's upstream frps against its own config file.
/// Returns `Ok(true)` when the node record was updated.
pub async fn reconcile_frpc_upstream_from_config(
    core: &Arc<RuntimeCore>,
    node_id: &str,
    conn: &NodeConnInput,
) -> CoreResult<bool> {
    if conn.kind != "frpc" {
        return Ok(false);
    }
    let cfg = match read_node_config_service(core, conn).await {
        Ok(v) => v,
        Err(_) => return Ok(false),
    };
    let content = str_or_empty(cfg.get("content"));
    if content.trim().is_empty() {
        return Ok(false);
    }
    let info = crate::frp::toml::parse_frpc_topology_config(&content);
    let cfg_addr = info.server_addr.trim().to_string();
    let cfg_host = normalize_match_host(&cfg_addr);
    if cfg_host.is_empty() {
        return Ok(false);
    }
    let cfg_port = if info.server_port >= 1 && info.server_port <= 65535 {
        info.server_port
    } else {
        7000
    };
    let cfg_client_id = info.client_id.trim().to_string();

    let nid = node_id.to_string();
    let nid_match = node_id.to_string();
    let cfg_addr_c = cfg_addr.clone();
    let cfg_host_c = cfg_host.clone();
    let cfg_client_id_c = cfg_client_id.clone();
    let changed = core
        .db
        .run(move |db| {
            let Some(node_row) = get_one(db, "SELECT * FROM nodes WHERE id = ?1", &[json!(nid)])? else {
                return Ok(false);
            };
            let frps_rows = all_sql(
                db,
                "SELECT n.*, s.server_info_json AS st_server_info_json, s.status AS st_status
                 FROM nodes n LEFT JOIN node_states s ON s.node_id = n.id
                 WHERE n.kind = 'frps'",
                &[],
            )?;

            let mut matched: Vec<(String, String, String)> = Vec::new();
            for row in &frps_rows {
                let server_info = json_parse(row.get("st_server_info_json"), json!({}));
                if frps_matches_config_endpoint(row, &server_info, &cfg_host_c, cfg_port) {
                    matched.push((
                        str_or_empty(row.get("id")),
                        str_or_empty(row.get("cluster_id")),
                        str_or_empty(row.get("st_status")),
                    ));
                }
            }
            if matched.is_empty() {
                return Ok(false);
            }
            let current_upstream = str_or_empty(node_row.get("upstream_node_id"));
            let node_cluster = str_or_empty(node_row.get("cluster_id"));
            let chosen = if matched.len() == 1 {
                matched[0].clone()
            } else {
                matched
                    .iter()
                    .find(|(id, _, _)| !current_upstream.is_empty() && *id == current_upstream)
                    .or_else(|| matched.iter().find(|(_, cluster, _)| *cluster == node_cluster))
                    .or_else(|| matched.iter().find(|(_, _, status)| status == "online"))
                    .unwrap_or(&matched[0])
                    .clone()
            };
            let target_upstream = chosen.0;

            let cur_addr = str_or_empty(node_row.get("server_addr"));
            let cur_port = match node_row.get("server_port") {
                Some(v) if js_truthy(v) => Some(js_to_number(v) as i64),
                _ => None,
            };
            let cur_client = str_or_empty(node_row.get("client_id"));
            let target_client = if cfg_client_id_c.is_empty() { cur_client.clone() } else { cfg_client_id_c.clone() };
            let changed = current_upstream != target_upstream
                || cur_addr != cfg_addr_c
                || cur_port != Some(cfg_port)
                || cur_client != target_client;
            if !changed {
                return Ok(false);
            }
            run_sql(
                db,
                "UPDATE nodes SET upstream_node_id = ?1, server_addr = ?2, server_port = ?3, client_id = ?4, updated_at = ?5 WHERE id = ?6",
                &[
                    json!(target_upstream),
                    json!(cfg_addr_c),
                    json!(cfg_port),
                    json!(target_client),
                    json!(now_iso()),
                    json!(nid_match),
                ],
            )?;
            Ok(true)
        })
        .await?;
    if changed {
        tracing::info!(node_id = %node_id, "frpc 上游 frps 已按配置文件校正");
    }
    Ok(changed)
}

async fn do_refresh_node(core: &Arc<RuntimeCore>, node_id: &str, broadcast: bool) -> CoreResult<Value> {
    let sec = core.security.clone();
    let nid_c = node_id.to_string();
    let conn = core
        .db
        .run(move |db| {
            let raw = get_node_raw(db, &nid_c)?
                .ok_or_else(|| CoreError::not_found("节点不存在"))?;
            Ok(row_to_conn_input(&raw, &sec))
        })
        .await?;

    match collect_node_runtime(core, &conn).await {
        Ok(runtime) => {
            if conn.kind == "frpc" {
                let _ = reconcile_frpc_upstream_from_config(core, node_id, &conn).await;
            }
            let now_ms_v = now_ms();
            let now = now_iso();
            let data = serde_json::to_value(&runtime).unwrap_or(Value::Null);
            let node_id_c = node_id.to_string();
            let (node_val, status, alerts_changed) = core
                .db
                .run(move |db| {
                    let prev_state = get_node_state_row(db, &node_id_c)?;
                    let mut summary = ensure_summary(Some(&runtime.summary));
                    let (traffic_in, traffic_out, rate_in, rate_out) =
                        compute_rates(db, &conn, &summary, now_ms_v)?;
                    if let Some(m) = summary.as_object_mut() {
                        m.insert("trafficIn".to_string(), json_num(traffic_in));
                        m.insert("trafficOut".to_string(), json_num(traffic_out));
                        m.insert("rateIn".to_string(), json_num(rate_in));
                        m.insert("rateOut".to_string(), json_num(rate_out));
                    }

                    let prev_ver = prev_state
                        .as_ref()
                        .and_then(|s| s.get("version"))
                        .cloned()
                        .unwrap_or_else(|| json!(""));
                    let version = if !runtime.version.is_empty() {
                        Value::String(runtime.version.clone())
                    } else {
                        prev_ver
                    };
                    let status = if runtime.status == "offline" {
                        "offline".to_string()
                    } else {
                        runtime.status.clone()
                    };

                    upsert_node_state(
                        db,
                        &node_id_c,
                        &json!({
                            "status": status,
                            "latencyMs": runtime.latency_ms,
                            "version": version,
                            "lastSeenAt": now,
                            "checkedAt": now,
                            "error": "",
                            "capabilities": runtime.capabilities,
                            "summary": summary,
                            "serverInfo": runtime.server_info,
                            "proxies": runtime.proxies,
                            "visitors": runtime.visitors,
                            "clients": runtime.clients,
                            "storeProxies": runtime.store_proxies,
                        }),
                    )?;

                    insert_metric_sample(
                        db,
                        &json!({
                            "nodeId": node_id_c,
                            "ts": now,
                            "trafficIn": traffic_in,
                            "trafficOut": traffic_out,
                            "rateIn": rate_in,
                            "rateOut": rate_out,
                            "curConns": mget(&summary, "curConns").map(js_to_number).unwrap_or(0.0),
                            "clientCount": mget(&summary, "clientCount").map(js_to_number).unwrap_or(0.0),
                            "proxyOnline": mget(&summary, "proxyOnline").map(js_to_number).unwrap_or(0.0),
                            "proxyTotal": mget(&summary, "proxyTotal").map(js_to_number).unwrap_or(0.0),
                        }),
                    )?;

                    let offline_key = format!("node-offline-{node_id_c}");
                    let degraded_key = format!("node-degraded-{node_id_c}");
                    let mut alerts_changed = false;
                    if status == "online" {
                        alerts_changed = resolve_alerts_by_dedupe(
                            db,
                            &[offline_key, degraded_key],
                        )?;
                    } else if status == "degraded" {
                        alerts_changed =
                            resolve_alerts_by_dedupe(db, &[offline_key])?;
                        let err_proxies: Vec<&Value> = runtime
                            .proxies
                            .iter()
                            .filter(|p| {
                                p.get("err").map(js_truthy).unwrap_or(false)
                                    || str_or_empty(p.get("status"))
                                        .to_lowercase()
                                        .contains("error")
                            })
                            .collect();
                        let mut parts: Vec<String> = Vec::new();
                        if !err_proxies.is_empty() {
                            let sample = err_proxies
                                .iter()
                                .take(3)
                                .map(|p| {
                                    let nm = str_or_empty(p.get("name"));
                                    let err = p
                                        .get("err")
                                        .filter(|v| js_truthy(v))
                                        .map(js_string)
                                        .unwrap_or_else(|| {
                                            str_or_empty(p.get("status"))
                                        });
                                    format!("{nm}({err})")
                                })
                                .collect::<Vec<_>>()
                                .join("；");
                            parts.push(format!(
                                "{} 个代理异常：{sample}",
                                err_proxies.len()
                            ));
                        }
                        if runtime.latency_ms > 2000 {
                            parts.push(format!(
                                "管理接口延迟偏高（{}ms）",
                                runtime.latency_ms
                            ));
                        }
                        let message = if parts.is_empty() {
                            "节点部分指标异常，请检查代理状态".to_string()
                        } else {
                            parts.join("；")
                        };
                        let r = upsert_active_alert(
                            db,
                            &json!({
                                "nodeId": node_id_c,
                                "nodeName": if conn.name.is_empty() { &node_id_c } else { &conn.name },
                                "dedupeKey": degraded_key,
                                "severity": "warning",
                                "title": "节点运行降级",
                                "message": message,
                            }),
                        )?;
                        if r.get("changed").map(js_truthy).unwrap_or(false) {
                            alerts_changed = true;
                        }
                    }

                    let node_dto = get_node_dto(db, &node_id_c)?;
                    Ok((serde_json::to_value(node_dto)?, status, alerts_changed))
                })
                .await?;

            if broadcast {
                core.broadcast("nodes");
                core.broadcast("overview");
                if alerts_changed {
                    core.broadcast("alerts");
                }
            }
            let msg = if status == "degraded" {
                "探测成功（节点存在降级代理）"
            } else {
                "探测成功"
            };
            Ok(json!({
                "node": node_val,
                "ok": true,
                "message": msg,
                "data": data,
            }))
        }
        Err(err) => {
            let msg = if err.message.is_empty() {
                "未知连接错误".to_string()
            } else {
                err.message
            };
            let node_id_c = node_id.to_string();
            let msg_c = msg.clone();
            let node_val = core
                .db
                .run(move |db| {
                    let prev_state = get_node_state_row(db, &node_id_c)?;
                    let mut prev_summary = json_parse(
                        prev_state.as_ref().and_then(|s| s.get("summary_json")),
                        json!({}),
                    );
                    if let Some(m) = prev_summary.as_object_mut() {
                        m.insert("rateIn".to_string(), json!(0));
                        m.insert("rateOut".to_string(), json!(0));
                        m.insert("curConns".to_string(), json!(0));
                    }
                    let now = now_iso();
                    upsert_node_state(
                        db,
                        &node_id_c,
                        &json!({
                            "status": "offline",
                            "latencyMs": Value::Null,
                            "checkedAt": now,
                            "error": msg_c,
                            "summary": prev_summary,
                        }),
                    )?;

                    let prev_sample = get_one(
                        db,
                        "SELECT traffic_in, traffic_out FROM metric_samples WHERE node_id = ?1 ORDER BY ts DESC, id DESC LIMIT 1",
                        &[json!(node_id_c)],
                    )?;
                    let t_in = prev_sample
                        .as_ref()
                        .and_then(|r| r.get("traffic_in"))
                        .map(js_to_number)
                        .unwrap_or(0.0);
                    let t_out = prev_sample
                        .as_ref()
                        .and_then(|r| r.get("traffic_out"))
                        .map(js_to_number)
                        .unwrap_or(0.0);
                    insert_metric_sample(
                        db,
                        &json!({
                            "nodeId": node_id_c,
                            "ts": now,
                            "trafficIn": t_in,
                            "trafficOut": t_out,
                            "rateIn": 0,
                            "rateOut": 0,
                            "curConns": 0,
                            "proxyOnline": 0,
                            "proxyTotal": 0,
                        }),
                    )?;

                    upsert_active_alert(
                        db,
                        &json!({
                            "nodeId": node_id_c,
                            "nodeName": if conn.name.is_empty() { &node_id_c } else { &conn.name },
                            "dedupeKey": format!("node-offline-{node_id_c}"),
                            "severity": "critical",
                            "title": "节点离线",
                            "message": msg_c,
                        }),
                    )?;
                    let node_dto = get_node_dto(db, &node_id_c)?;
                    Ok(serde_json::to_value(node_dto)?)
                })
                .await?;

            if broadcast {
                core.broadcast("nodes");
                core.broadcast("alerts");
                core.broadcast("overview");
            }
            Ok(json!({
                "node": node_val,
                "ok": false,
                "message": msg,
            }))
        }
    }
}

fn compute_rates(
    db: &rusqlite::Connection,
    conn: &NodeConnInput,
    summary: &Value,
    now_ms_v: i64,
) -> CoreResult<(f64, f64, f64, f64)> {
    let t_in_src = mget(summary, "trafficIn").filter(|v| js_truthy(v));
    let traffic_in = js_round(t_in_src.map(js_to_number).unwrap_or_else(|| {
        num_or(mget(summary, "todayTrafficIn"), 0.0)
    }));
    let t_out_src = mget(summary, "trafficOut").filter(|v| js_truthy(v));
    let traffic_out = js_round(t_out_src.map(js_to_number).unwrap_or_else(|| {
        num_or(mget(summary, "todayTrafficOut"), 0.0)
    }));

    let prev_sample = get_one(
        db,
        "SELECT ts, traffic_in, traffic_out FROM metric_samples WHERE node_id = ?1 ORDER BY ts DESC, id DESC LIMIT 1",
        &[json!(conn.id)],
    )?;
    let mut rate_in = 0.0;
    let mut rate_out = 0.0;
    if let Some(prev) = prev_sample {
        let prev_ms = str_or_empty(prev.get("ts"))
            .parse::<chrono::DateTime<chrono::Utc>>()
            .ok()
            .map(|dt| dt.timestamp_millis())
            .or_else(|| {
                chrono::DateTime::parse_from_rfc3339(&str_or_empty(prev.get("ts")))
                    .ok()
                    .map(|dt| dt.timestamp_millis())
            });
        if let Some(prev_ms) = prev_ms {
            let dt_sec = (now_ms_v - prev_ms) as f64 / 1000.0;
            if dt_sec.is_finite() && dt_sec >= 1.0 {
                let d_in = traffic_in - prev.get("traffic_in").map(js_to_number).unwrap_or(0.0);
                let d_out = traffic_out - prev.get("traffic_out").map(js_to_number).unwrap_or(0.0);
                rate_in = if d_in >= 0.0 { js_round(d_in / dt_sec) } else { 0.0 };
                rate_out = if d_out >= 0.0 { js_round(d_out / dt_sec) } else { 0.0 };
                if (d_in < 0.0 || d_out < 0.0) && is_demo_conn(conn) {
                    rate_in = mget(summary, "rateIn")
                        .filter(|v| js_truthy(v))
                        .map(js_to_number)
                        .unwrap_or(rate_in);
                    rate_out = mget(summary, "rateOut")
                        .filter(|v| js_truthy(v))
                        .map(js_to_number)
                        .unwrap_or(rate_out);
                }
                return Ok((traffic_in, traffic_out, rate_in, rate_out));
            }
        }
    }
    if is_demo_conn(conn) {
        rate_in = mget(summary, "rateIn")
            .filter(|v| js_truthy(v))
            .map(js_to_number)
            .unwrap_or_else(|| js_round(traffic_in / 86400.0));
        rate_out = mget(summary, "rateOut")
            .filter(|v| js_truthy(v))
            .map(js_to_number)
            .unwrap_or_else(|| js_round(traffic_out / 86400.0));
    }
    Ok((traffic_in, traffic_out, rate_in, rate_out))
}

pub async fn refresh_all_core(core: &Arc<RuntimeCore>, concurrency: usize) -> CoreResult<Value> {
    let shared = get_probe_shared(core);
    let existing = {
        let g = shared.in_flight_all.lock().unwrap_or_else(|e| e.into_inner());
        g.clone()
    };
    if let Some(fut) = existing {
        return fut.await;
    }

    let core_c = core.clone();
    let shared_c = shared.clone();
    let fut: BoxFuture<'static, CoreResult<Value>> = Box::pin(async move {
        let res = do_refresh_all(&core_c, concurrency).await;
        let mut g = shared_c.in_flight_all.lock().unwrap_or_else(|e| e.into_inner());
        *g = None;
        res
    });
    let shared_fut = futures::future::FutureExt::shared(fut);

    let dup = {
        let mut g = shared.in_flight_all.lock().unwrap_or_else(|e| e.into_inner());
        match g.clone() {
            Some(ex) => Some(ex),
            None => {
                *g = Some(shared_fut.clone());
                None
            }
        }
    };
    match dup {
        Some(ex) => ex.await,
        None => shared_fut.await,
    }
}

async fn do_refresh_all(core: &Arc<RuntimeCore>, concurrency: usize) -> CoreResult<Value> {
    let ids: Vec<String> = core
        .db
        .run(|db| {
            let rows = all_sql(
                db,
                "SELECT id FROM nodes ORDER BY created_at ASC, rowid ASC",
                &[],
            )?;
            Ok(rows.iter().map(|r| str_or_empty(r.get("id"))).collect())
        })
        .await?;

    let total = ids.len();
    let mut ok_count = 0usize;
    let mut failed_count = 0usize;
    let workers = concurrency.max(1).min(total.max(1));
    let cursor = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let ids_arc = std::sync::Arc::new(ids);

    let results = join_all((0..workers).map(|_| {
        let cursor = cursor.clone();
        let ids_ref = ids_arc.clone();
        async move {
            let mut ok = 0usize;
            let mut failed = 0usize;
            loop {
                let i = cursor.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                if i >= ids_ref.len() {
                    break;
                }
                match refresh_node_core(core, &ids_ref[i], false).await {
                    Ok(r) if r.get("ok").map(js_truthy).unwrap_or(false) => ok += 1,
                    _ => failed += 1,
                }
            }
            (ok, failed)
        }
    }))
    .await;
    for (o, f) in results {
        ok_count += o;
        failed_count += f;
    }

    let _ = core.db.run(|db| cleanup_metrics(db)).await;
    core.broadcast("nodes");
    core.broadcast("overview");
    core.broadcast("alerts");

    Ok(json!({ "total": total, "ok": ok_count, "failed": failed_count }))
}

// ---------------------------------------------------------------------------
// Default NodeProbeTrigger implementation
// ---------------------------------------------------------------------------

pub struct FrpServiceProbe {
    core: Weak<RuntimeCore>,
}

impl FrpServiceProbe {
    pub fn new(core: &Arc<RuntimeCore>) -> Self {
        Self { core: Arc::downgrade(core) }
    }
}

#[async_trait::async_trait]
impl NodeProbeTrigger for FrpServiceProbe {
    async fn test_connection(&self, conn: &NodeConnInput) -> CoreResult<Value> {
        match self.core.upgrade() {
            Some(core) => Ok(test_connection_value(&core, conn).await),
            None => Ok(json!({
                "ok": false,
                "latencyMs": Value::Null,
                "version": "",
                "capabilities": {},
                "message": "核心运行时已关闭",
            })),
        }
    }

    async fn refresh_node(&self, node_id: &str, broadcast: bool) -> CoreResult<Value> {
        let core = self
            .core
            .upgrade()
            .ok_or_else(|| CoreError::internal("核心运行时已关闭"))?;
        refresh_node_core(&core, node_id, broadcast).await
    }

    async fn refresh_all(&self, concurrency: usize) -> CoreResult<Value> {
        let core = self
            .core
            .upgrade()
            .ok_or_else(|| CoreError::internal("核心运行时已关闭"))?;
        refresh_all_core(&core, concurrency).await
    }
}

/// Install the real probe trigger (if not overridden) and wire `start_services` to start the monitor.
pub fn install_default_services(core: &Arc<RuntimeCore>) {
    if core.node_probe_trigger().is_none() {
        core.set_node_probe_trigger(Arc::new(FrpServiceProbe::new(core)));
    }
    let _ = core.set_services_starter(|rt| async move {
        crate::monitor::attach_monitor(&rt);
        Ok(())
    });
}
