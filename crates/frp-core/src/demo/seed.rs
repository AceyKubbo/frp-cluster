//! Demo seed data and lifecycle (Rust port of `server/seed.ts`).

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use chrono::{SecondsFormat, TimeZone, Utc};
use rusqlite::Connection;
use serde_json::{json, Map, Value};

use crate::db::rows::{
    get_setting_value, insert_metric_sample, set_setting_value, upsert_node_state,
};
use crate::db::{all_sql, get_one, run_sql, NodeConnInput};
use crate::error::{CoreError, CoreResult};
use crate::jsutil::{json_stringify_compact, js_round, js_to_number, js_truthy, now_iso, now_ms, str_or_empty, uuid};
use crate::runtime::RuntimeCore;

use super::catalog::{derive_client_id, DEMO_OFFLINE_ERROR};
use super::runtime::{
    build_demo_snapshot_sync, get_demo_registry, set_demo_init_hint_sync, DemoInitHints,
    DemoRegistry,
};

const SEED_CLUSTERS: [(&str, &str, &str, &str, [&str; 2]); 3] = [
    ("demo-cl-east", "华东核心分组", "演示分组：华东核心骨干节点", "#35d6c1", ["核心", "骨干"]),
    ("demo-cl-south", "华南门店分组", "演示分组：门店与边缘接入节点", "#6aa8ff", ["边缘", "门店"]),
    ("demo-cl-global", "海外加速分组", "演示分组：跨境加速节点", "#ffb454", ["跨境", "加速"]),
];

struct FrpsSeed {
    id: &'static str,
    name: &'static str,
    slug: &'static str,
    server_addr: &'static str,
    cluster_id: &'static str,
    tags: &'static [&'static str],
}

const DEMO_FRPS: [FrpsSeed; 4] = [
    FrpsSeed { id: "demo-frps-sh-core-01", name: "sh-core-frps-01", slug: "sh-core-01", server_addr: "101.42.18.21", cluster_id: "demo-cl-east", tags: &["核心", "网关", "生产", "主用"] },
    FrpsSeed { id: "demo-frps-hz-core-02", name: "hz-core-frps-02", slug: "hz-core-02", server_addr: "101.42.18.22", cluster_id: "demo-cl-east", tags: &["核心", "网关", "生产"] },
    FrpsSeed { id: "demo-frps-sz-edge-01", name: "sz-edge-frps-01", slug: "sz-edge-01", server_addr: "119.28.66.15", cluster_id: "demo-cl-south", tags: &["边缘", "网关", "接入"] },
    FrpsSeed { id: "demo-frps-sg-global-01", name: "sg-global-frps-01", slug: "sg-global-01", server_addr: "8.219.77.30", cluster_id: "demo-cl-global", tags: &["跨境", "骨干", "海外"] },
];

struct FrpcSeed {
    slug: &'static str,
    name: &'static str,
    frps_id: &'static str,
    tags: &'static [&'static str],
    store_enabled: bool,
    degraded: bool,
    offline: bool,
}

const DEMO_FRPC: [FrpcSeed; 18] = [
    FrpcSeed { slug: "sh-web-01", name: "sh-prod-web-01", frps_id: "demo-frps-sh-core-01", tags: &["生产", "业务-A", "Web", "SSH"], store_enabled: true, degraded: false, offline: false },
    FrpcSeed { slug: "sh-order-svc", name: "sh-order-svc-02", frps_id: "demo-frps-sh-core-01", tags: &["生产", "业务-A", "订单"], store_enabled: true, degraded: false, offline: false },
    FrpcSeed { slug: "sh-db-bastion", name: "sh-bastion-03", frps_id: "demo-frps-sh-core-01", tags: &["数据库", "运维", "SSH"], store_enabled: false, degraded: false, offline: false },
    FrpcSeed { slug: "hz-api-gw-01", name: "hz-api-gw-01", frps_id: "demo-frps-sh-core-01", tags: &["业务-B", "API", "网关"], store_enabled: true, degraded: false, offline: false },
    FrpcSeed { slug: "sh-pay-relay", name: "sh-pay-relay-05", frps_id: "demo-frps-sh-core-01", tags: &["生产", "支付", "核心"], store_enabled: true, degraded: false, offline: false },
    FrpcSeed { slug: "hz-pay-gw-02", name: "hz-pay-gw-02", frps_id: "demo-frps-hz-core-02", tags: &["生产", "支付", "告警"], store_enabled: false, degraded: true, offline: false },
    FrpcSeed { slug: "hz-erp-client", name: "hz-erp-client-07", frps_id: "demo-frps-hz-core-02", tags: &["生产", "ERP", "业务-B"], store_enabled: true, degraded: false, offline: false },
    FrpcSeed { slug: "hz-log-agent", name: "hz-log-agent-08", frps_id: "demo-frps-hz-core-02", tags: &["日志", "监控"], store_enabled: true, degraded: false, offline: false },
    FrpcSeed { slug: "sz-store-01", name: "sz-store-01", frps_id: "demo-frps-sz-edge-01", tags: &["门店", "POS", "业务-A"], store_enabled: true, degraded: false, offline: false },
    FrpcSeed { slug: "sz-store-02", name: "sz-store-02", frps_id: "demo-frps-sz-edge-01", tags: &["门店", "POS"], store_enabled: true, degraded: false, offline: false },
    FrpcSeed { slug: "sz-cam-nvr-03", name: "sz-cam-nvr-03", frps_id: "demo-frps-sz-edge-01", tags: &["门店", "监控", "视频"], store_enabled: true, degraded: false, offline: false },
    FrpcSeed { slug: "gz-store-04", name: "gz-store-04", frps_id: "demo-frps-sz-edge-01", tags: &["门店", "广州"], store_enabled: false, degraded: false, offline: false },
    FrpcSeed { slug: "gz-warehouse-05", name: "gz-warehouse-05", frps_id: "demo-frps-sz-edge-01", tags: &["仓储", "IoT"], store_enabled: true, degraded: false, offline: false },
    FrpcSeed { slug: "gz-store-06", name: "gz-store-06", frps_id: "demo-frps-sz-edge-01", tags: &["门店", "广州", "离线"], store_enabled: true, degraded: false, offline: true },
    FrpcSeed { slug: "sg-cdn-edge-01", name: "sg-cdn-edge-01", frps_id: "demo-frps-sg-global-01", tags: &["跨境", "加速", "新加坡"], store_enabled: true, degraded: false, offline: false },
    FrpcSeed { slug: "sg-cross-02", name: "sg-cross-02", frps_id: "demo-frps-sg-global-01", tags: &["跨境", "网关", "业务-A"], store_enabled: false, degraded: false, offline: false },
    FrpcSeed { slug: "jp-game-relay-03", name: "jp-game-relay-03", frps_id: "demo-frps-sg-global-01", tags: &["跨境", "游戏", "东京"], store_enabled: true, degraded: true, offline: false },
    FrpcSeed { slug: "sg-api-bridge-04", name: "sg-api-bridge-04", frps_id: "demo-frps-sg-global-01", tags: &["海外", "API"], store_enabled: true, degraded: false, offline: false },
];

fn iso_from_ms(ms: i64) -> String {
    Utc.timestamp_millis_opt(ms)
        .single()
        .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
        .unwrap_or_else(now_iso)
}

fn count_where(conn: &Connection, sql: &str, params: &[Value]) -> CoreResult<i64> {
    Ok(get_one(conn, sql, params)?
        .and_then(|r| r.get("c").and_then(|v| v.as_i64()))
        .unwrap_or(0))
}

fn merge_panel_demo_enabled(conn: &Connection, enabled: bool) -> CoreResult<()> {
    let cur = get_setting_value(conn, "panel_settings", json!({}))?;
    let mut obj: Map<String, Value> = cur.as_object().cloned().unwrap_or_default();
    obj.insert("demoEnabled".to_string(), Value::Bool(enabled));
    set_setting_value(conn, "panel_settings", &Value::Object(obj))
}

pub fn clear_demo_data_sync(
    conn: &Connection,
    reg: &DemoRegistry,
    keep_cleared_flag: bool,
) -> CoreResult<i64> {
    let demo_nodes = all_sql(
        conn,
        "SELECT id FROM nodes WHERE is_demo = 1 OR endpoint LIKE 'demo://%'",
        &[],
    )?;
    let demo_node_ids: HashSet<String> = demo_nodes.iter().map(|r| str_or_empty(r.get("id"))).collect();
    let removed = demo_node_ids.len() as i64;

    run_sql(conn, "DELETE FROM nodes WHERE is_demo = 1 OR endpoint LIKE 'demo://%'", &[])?;
    let demo_clusters = all_sql(conn, "SELECT id FROM clusters WHERE is_demo = 1", &[])?;
    for c in demo_clusters {
        let cid = str_or_empty(c.get("id"));
        let remaining = count_where(conn, "SELECT COUNT(*) AS c FROM nodes WHERE cluster_id = ?", &[json!(cid)])?;
        if remaining == 0 {
            run_sql(conn, "DELETE FROM clusters WHERE id = ?", &[json!(cid)])?;
        }
    }
    for nid in &demo_node_ids {
        run_sql(conn, "DELETE FROM alerts WHERE node_id = ? AND status != 'resolved'", &[json!(nid)])?;
    }
    reg.clear_nodes();
    if !keep_cleared_flag {
        set_setting_value(conn, "demo_cleared", &json!(true))?;
        merge_panel_demo_enabled(conn, false)?;
    }
    Ok(removed)
}

fn resolve_cluster_id_for_seed(
    conn: &Connection,
    spec_id: &str,
    name: &str,
    description: &str,
    color: &str,
    tags: &[&str],
    created_at: &str,
) -> CoreResult<String> {
    if let Some(by_name) = get_one(conn, "SELECT id FROM clusters WHERE name = ?", &[json!(name)])? {
        return Ok(str_or_empty(by_name.get("id")));
    }
    let by_id = get_one(conn, "SELECT id FROM clusters WHERE id = ?", &[json!(spec_id)])?;
    let id = if by_id.is_some() {
        format!("demo-{spec_id}-{}", &uuid()[..6])
    } else {
        spec_id.to_string()
    };
    run_sql(
        conn,
        "INSERT INTO clusters (id, name, code, environment, region, description, color, tags_json, is_demo, created_at) VALUES (?, ?, '', '', '', ?, ?, ?, 1, ?)",
        &[
            json!(id),
            json!(name),
            json!(description),
            json!(color),
            json!(json_stringify_compact(&json!(tags))),
            json!(created_at),
        ],
    )?;
    Ok(id)
}

pub fn seed_demo_data_sync(
    conn: &Connection,
    reg: &DemoRegistry,
    force: bool,
) -> CoreResult<Value> {
    if force {
        clear_demo_data_sync(conn, reg, true)?;
    } else {
        let demo_count = count_where(conn, "SELECT COUNT(*) AS c FROM nodes WHERE is_demo = 1", &[])?;
        if demo_count > 0 {
            return Ok(json!({ "nodes": demo_count, "clusters": 0 }));
        }
    }

    set_setting_value(conn, "demo_cleared", &json!(false))?;
    reg.clear_nodes();
    let now = now_iso();
    let created_at = now.clone();
    let auth_type_pw = format!("{}{}", "pass", "word");

    let mut cluster_id_map: HashMap<&str, String> = HashMap::new();
    for (cid, name, desc, color, tags) in &SEED_CLUSTERS {
        let resolved = resolve_cluster_id_for_seed(conn, cid, name, desc, color, tags, &created_at)?;
        cluster_id_map.insert(*cid, resolved);
    }

    let mut hints_by_node: HashMap<String, DemoInitHints> = HashMap::new();
    let mut conn_by_node: HashMap<String, NodeConnInput> = HashMap::new();
    let mut inserted_node_ids: Vec<String> = Vec::new();

    for f in &DEMO_FRPS {
        let endpoint = format!("demo://frps-{}", f.slug);
        let existing = get_one(
            conn,
            "SELECT id FROM nodes WHERE endpoint = ? AND kind = ?",
            &[json!(endpoint), json!("frps")],
        )?;
        let id = existing.as_ref().map(|r| str_or_empty(r.get("id"))).unwrap_or_else(|| f.id.to_string());
        let cluster_id = cluster_id_map.get(f.cluster_id).cloned().unwrap_or_else(|| f.cluster_id.to_string());
        if existing.is_some() {
            run_sql(
                conn,
                "UPDATE nodes SET cluster_id = ?, is_demo = 1, ssh_enabled = 1, ssh_host = 'demo-ssh', ssh_user = 'ops', config_path = '/etc/frp/frps.toml', service_name = 'frps', server_addr = ?, server_port = 7000, updated_at = ? WHERE id = ?",
                &[json!(cluster_id), json!(f.server_addr), json!(now), json!(id)],
            )?;
        } else {
            run_sql(
                conn,
                "INSERT INTO nodes (id, cluster_id, kind, name, endpoint, username, tls_skip_verify, timeout_ms, server_addr, server_port, tags_json, is_demo, ssh_enabled, ssh_host, ssh_port, ssh_user, ssh_auth_type, config_path, service_name, use_sudo, created_at, updated_at) VALUES (?, ?, 'frps', ?, ?, 'admin', 0, 6000, ?, 7000, ?, 1, 1, 'demo-ssh', 22, 'ops', ?, '/etc/frp/frps.toml', 'frps', 0, ?, ?)",
                &[
                    json!(id),
                    json!(cluster_id),
                    json!(f.name),
                    json!(endpoint),
                    json!(f.server_addr),
                    json!(json_stringify_compact(&json!(f.tags))),
                    json!(auth_type_pw),
                    json!(created_at),
                    json!(now),
                ],
            )?;
        }
        hints_by_node.insert(
            id.clone(),
            DemoInitHints {
                store_enabled: Some(false),
                offline: Some(false),
                degraded: Some(false),
                bind_port: Some(7000),
                vhost_http_port: Some(8080),
                vhost_https_port: Some(8443),
            },
        );
        conn_by_node.insert(
            id.clone(),
            NodeConnInput {
                id: id.clone(),
                kind: "frps".to_string(),
                name: f.name.to_string(),
                endpoint,
                username: "admin".to_string(),
                is_demo: true,
                server_addr: f.server_addr.to_string(),
                server_port: Some(7000),
                ssh_enabled: true,
                ssh_host: "demo-ssh".to_string(),
                ssh_port: 22,
                ssh_user: "ops".to_string(),
                ssh_auth_type: auth_type_pw.clone(),
                config_path: "/etc/frp/frps.toml".to_string(),
                service_name: "frps".to_string(),
                timeout_ms: 6000,
                ..Default::default()
            },
        );
        inserted_node_ids.push(id);
    }

    for fc in &DEMO_FRPC {
        let frps_seed = DEMO_FRPS.iter().find(|f| f.id == fc.frps_id).ok_or_else(|| CoreError::internal("演示 frps 种子缺失"))?;
        let endpoint = format!("demo://frpc-{}", fc.slug);
        let existing = get_one(
            conn,
            "SELECT id FROM nodes WHERE endpoint = ? AND kind = ?",
            &[json!(endpoint), json!("frpc")],
        )?;
        let id = existing.as_ref().map(|r| str_or_empty(r.get("id"))).unwrap_or_else(|| format!("demo-frpc-{}", fc.slug));
        let cluster_id = cluster_id_map.get(frps_seed.cluster_id).cloned().unwrap_or_else(|| frps_seed.cluster_id.to_string());
        let upstream_row = get_one(conn, "SELECT id FROM nodes WHERE endpoint = ?", &[json!(format!("demo://frps-{}", frps_seed.slug))])?;
        let upstream_id = upstream_row.map(|r| str_or_empty(r.get("id"))).unwrap_or_else(|| frps_seed.id.to_string());
        let client_id = derive_client_id(fc.slug);
        if existing.is_some() {
            run_sql(
                conn,
                "UPDATE nodes SET cluster_id = ?, client_id = ?, server_addr = ?, server_port = 7000, upstream_node_id = ?, tags_json = ?, is_demo = 1, updated_at = ? WHERE id = ?",
                &[
                    json!(cluster_id),
                    json!(client_id),
                    json!(frps_seed.server_addr),
                    json!(upstream_id),
                    json!(json_stringify_compact(&json!(fc.tags))),
                    json!(now),
                    json!(id),
                ],
            )?;
        } else {
            run_sql(
                conn,
                "INSERT INTO nodes (id, cluster_id, kind, name, endpoint, username, tls_skip_verify, timeout_ms, server_addr, server_port, client_id, upstream_node_id, tags_json, is_demo, ssh_enabled, created_at, updated_at) VALUES (?, ?, 'frpc', ?, ?, 'admin', 0, 6000, ?, 7000, ?, ?, ?, 1, 0, ?, ?)",
                &[
                    json!(id),
                    json!(cluster_id),
                    json!(fc.name),
                    json!(endpoint),
                    json!(frps_seed.server_addr),
                    json!(client_id),
                    json!(upstream_id),
                    json!(json_stringify_compact(&json!(fc.tags))),
                    json!(created_at),
                    json!(now),
                ],
            )?;
        }
        hints_by_node.insert(
            id.clone(),
            DemoInitHints {
                store_enabled: Some(fc.store_enabled),
                offline: Some(fc.offline),
                degraded: Some(fc.degraded),
                bind_port: None,
                vhost_http_port: None,
                vhost_https_port: None,
            },
        );
        conn_by_node.insert(
            id.clone(),
            NodeConnInput {
                id: id.clone(),
                kind: "frpc".to_string(),
                name: fc.name.to_string(),
                endpoint,
                username: "admin".to_string(),
                is_demo: true,
                client_id,
                server_addr: frps_seed.server_addr.to_string(),
                server_port: Some(7000),
                ssh_enabled: false,
                ssh_auth_type: auth_type_pw.clone(),
                timeout_ms: 6000,
                ..Default::default()
            },
        );
        inserted_node_ids.push(id);
    }

    for id in &inserted_node_ids {
        if let Some(h) = hints_by_node.get(id) {
            set_demo_init_hint_sync(reg, id, h);
        }
    }

    for id in &inserted_node_ids {
        let c = conn_by_node.get(id).cloned().unwrap_or_default();
        let snap = build_demo_snapshot_sync(conn, reg, &c)?;
        let hints = hints_by_node.get(id).cloned().unwrap_or_default();
        let is_offline = hints.offline.unwrap_or(false);
        let last_seen = if is_offline { iso_from_ms(now_ms() - 42 * 60_000) } else { now.clone() };
        upsert_node_state(
            conn,
            id,
            &json!({
                "status": snap.get("status").cloned().unwrap_or(json!("online")),
                "latencyMs": if is_offline { Value::Null } else { snap.get("latencyMs").cloned().unwrap_or(Value::Null) },
                "version": snap.get("version").cloned().unwrap_or(json!("")),
                "lastSeenAt": last_seen,
                "checkedAt": now,
                "error": if is_offline { DEMO_OFFLINE_ERROR } else { "" },
                "capabilities": snap.get("capabilities").cloned().unwrap_or(json!({})),
                "summary": snap.get("summary").cloned().unwrap_or(json!({})),
                "serverInfo": snap.get("serverInfo").cloned().unwrap_or(Value::Null),
                "proxies": snap.get("proxies").cloned().unwrap_or(json!([])),
                "visitors": snap.get("visitors").cloned().unwrap_or(json!([])),
                "clients": snap.get("clients").cloned().unwrap_or(json!([])),
                "storeProxies": snap.get("storeProxies").cloned().unwrap_or(json!([])),
            }),
        )?;
    }

    // Past 6 hours of metric samples (every 4 minutes + current point)
    let now_ms_val = now_ms();
    let step_ms: i64 = 4 * 60_000;
    let total_steps: i64 = 90;
    let cur_state_rows = all_sql(
        conn,
        "SELECT node_id, summary_json, status FROM node_states WHERE node_id LIKE ? OR node_id IN (SELECT id FROM nodes WHERE is_demo = 1)",
        &[json!("demo-%")],
    )?;
    for row in &cur_state_rows {
        let node_id = str_or_empty(row.get("node_id"));
        let summary: Value = serde_json::from_str(&str_or_empty(row.get("summary_json"))).unwrap_or(json!({}));
        let num_or = |k: &str, def: f64| -> f64 {
            let n = summary.get(k).map(js_to_number).unwrap_or(f64::NAN);
            if n.is_finite() && n != 0.0 { n } else { def }
        };
        let base_in = num_or("rateIn", 60_000.0).max(8_000.0);
        let base_out = num_or("rateOut", 120_000.0).max(12_000.0);
        let offline = str_or_empty(row.get("status")) == "offline";
        let base_conns = num_or("curConns", 50.0).max(1.0);
        let mut s = total_steps;
        while s >= 0 {
            let t_ms = now_ms_val - s * step_ms;
            let wave1 = (t_ms as f64 / 720_000.0).sin() * 0.22;
            let wave2 = (t_ms as f64 / 230_000.0 + s as f64 * 0.1).cos() * 0.11;
            let factor = if offline { ((1.0 - s as f64 / total_steps as f64) * 0.05).max(0.0) } else { 1.0 };
            let rate_in = if offline { base_in * factor } else { js_round(base_in * (1.0 + wave1 + wave2)) };
            let rate_out = if offline { base_out * factor } else { js_round(base_out * (1.0 - wave1 * 0.8 + wave2)) };
            let cur_conns = if offline { js_round(base_conns * factor) } else { js_round(base_conns * (1.0 + wave2 * 1.4)).max(1.0) };
            let t_in0 = summary.get("trafficIn").filter(|v| js_truthy(v)).map(js_to_number).unwrap_or(0.0);
            let t_out0 = summary.get("trafficOut").filter(|v| js_truthy(v)).map(js_to_number).unwrap_or(0.0);
            let dt_s = s as f64 * step_ms as f64 / 1000.0;
            let traffic_in = js_round(t_in0 - dt_s * if offline { 0.0 } else { base_in });
            let traffic_out = js_round(t_out0 - dt_s * if offline { 0.0 } else { base_out });
            insert_metric_sample(
                conn,
                &json!({
                    "nodeId": node_id,
                    "ts": iso_from_ms(t_ms),
                    "trafficIn": traffic_in,
                    "trafficOut": traffic_out,
                    "rateIn": rate_in,
                    "rateOut": rate_out,
                    "curConns": cur_conns,
                    "clientCount": js_round(num_or("clientCount", 0.0)),
                    "proxyOnline": if offline { 0 } else { js_round(num_or("proxyOnline", 0.0)) as i64 },
                    "proxyTotal": js_round(num_or("proxyTotal", 0.0)),
                }),
            )?;
            s -= 1;
        }
    }

    for fc in DEMO_FRPC.iter().filter(|x| x.offline || x.degraded) {
        let id = format!("demo-frpc-{}", fc.slug);
        let row = get_one(conn, "SELECT name FROM nodes WHERE id = ?", &[json!(id)])?;
        let node_name = row.map(|r| str_or_empty(r.get("name"))).filter(|s| !s.is_empty()).unwrap_or_else(|| fc.name.to_string());
        if fc.offline {
            run_sql(
                conn,
                "INSERT INTO alerts (id, node_id, node_name, dedupe_key, severity, title, message, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'critical', '节点离线', ?, 'active', ?, ?)",
                &[json!(uuid()), json!(id), json!(node_name), json!(format!("node-offline-{id}")), json!(DEMO_OFFLINE_ERROR), json!(now), json!(now)],
            )?;
        } else {
            run_sql(
                conn,
                "INSERT INTO alerts (id, node_id, node_name, dedupe_key, severity, title, message, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'warning', '节点运行降级', '部分隧道代理启动失败：start proxy error: bind address already in use', 'active', ?, ?)",
                &[json!(uuid()), json!(id), json!(node_name), json!(format!("node-degraded-{id}")), json!(now), json!(now)],
            )?;
        }
    }

    set_setting_value(conn, "demo_cleared", &json!(false))?;
    merge_panel_demo_enabled(conn, true)?;
    Ok(json!({ "ok": true }))
}

pub fn seed_demo_data_tx(conn: &mut Connection, reg: &DemoRegistry, force: bool) -> CoreResult<Value> {
    let tx = conn.transaction()?;
    seed_demo_data_sync(&tx, reg, force)?;
    tx.commit()?;
    let nodes = count_where(conn, "SELECT COUNT(*) AS c FROM nodes WHERE is_demo = 1", &[])?;
    let clusters = count_where(conn, "SELECT COUNT(*) AS c FROM clusters WHERE is_demo = 1", &[])?;
    Ok(json!({ "nodes": nodes, "clusters": clusters }))
}

pub async fn seed_demo_if_needed(core: Arc<RuntimeCore>, enabled: bool) -> CoreResult<()> {
    if !enabled {
        return Ok(());
    }
    let reg = get_demo_registry(&core);
    core.db
        .run(move |conn| {
            let cleared = get_setting_value(conn, "demo_cleared", json!(false))?;
            if js_truthy(&cleared) {
                return Ok(());
            }
            let demo_count = count_where(conn, "SELECT COUNT(*) AS c FROM nodes WHERE is_demo = 1", &[])?;
            if demo_count > 0 {
                return Ok(());
            }
            seed_demo_data_tx(conn, &reg, false)?;
            Ok(())
        })
        .await
}

pub async fn reset_demo_data(core: Arc<RuntimeCore>) -> CoreResult<Value> {
    let reg = get_demo_registry(&core);
    core.db.run(move |conn| seed_demo_data_tx(conn, &reg, true)).await
}

pub async fn clear_demo_data(core: Arc<RuntimeCore>) -> CoreResult<i64> {
    let reg = get_demo_registry(&core);
    core.db
        .run(move |conn| {
            let tx = conn.transaction()?;
            let removed = clear_demo_data_sync(&tx, &reg, false)?;
            tx.commit()?;
            Ok(removed)
        })
        .await
}
