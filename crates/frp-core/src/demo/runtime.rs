//! Stateful demo runtime simulation (Rust port of the stateful parts of `server/demo.ts`).
//!
//! State is kept per `RuntimeCore` in a `DemoRegistry` attached via `core.set_extension`
//! and mirrored into SQLite `node_states` via `upsert_node_state` (`persistDemoStateCache`).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{SecondsFormat, TimeZone, Utc};
use rand::Rng;
use serde_json::{json, Map, Value};

use crate::db::rows::{
    get_node_state_row, json_parse, list_node_dtos, upsert_node_state,
};
use crate::db::NodeConnInput;
use crate::error::{CoreError, CoreResult};
use crate::frp::adapter::assert_valid_store_proxy;
use crate::frp::definitions::{
    build_proxy_definition, build_visitor_definition, normalize_visitor_dto,
    proxy_dto_from_definition_with_extra, validate_proxy_definition,
    validate_visitor_definition, validate_visitor_definition_opts,
};
use crate::frp::toml::{parse_toml, toml_to_json};
use crate::jsutil::{js_round, js_string, js_to_number, js_truthy, now_ms, str_or_empty};
use crate::model::NodeDto;
use crate::runtime::RuntimeCore;

use super::catalog::{
    derive_client_id, derive_client_user, generate_demo_frpc_catalog,
    generate_demo_toml, hash_string, DEMO_OFFLINE_ERROR, DEMO_VERSION,
};

const EXT_DEMO_REGISTRY: &str = "demo_registry";

#[derive(Debug, Clone, Default)]
pub struct DemoInitHints {
    pub store_enabled: Option<bool>,
    pub offline: Option<bool>,
    pub degraded: Option<bool>,
    pub bind_port: Option<i64>,
    pub vhost_http_port: Option<i64>,
    pub vhost_https_port: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct DemoNodeState {
    pub store_enabled: bool,
    pub offline: bool,
    pub degraded: bool,
    pub store_proxies: Vec<Value>,
    pub store_visitors: Vec<Value>,
    pub proxies: Vec<Value>,
    pub config_toml: String,
    pub base_traffic_in: f64,
    pub base_traffic_out: f64,
    pub base_conns: f64,
    pub base_rate_in: f64,
    pub base_rate_out: f64,
    pub bind_port: i64,
    pub vhost_http_port: i64,
    pub vhost_https_port: i64,
    pub version: String,
    pub phase: f64,
    pub cleared_offline: bool,
}

#[derive(Debug, Default)]
pub struct DemoRegistryInner {
    pub nodes: HashMap<String, DemoNodeState>,
    pub hints: HashMap<String, DemoInitHints>,
}

pub struct DemoRegistry {
    pub inner: Mutex<DemoRegistryInner>,
    pub epoch_ms: i64,
}

impl Default for DemoRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl DemoRegistry {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(DemoRegistryInner::default()),
            epoch_ms: now_ms(),
        }
    }

    pub fn clear_nodes(&self) {
        if let Ok(mut g) = self.inner.lock() {
            g.nodes.clear();
        }
    }

    pub fn get_state(&self, node_id: &str) -> Option<DemoNodeState> {
        self.inner.lock().ok()?.nodes.get(node_id).cloned()
    }

    pub fn put_state(&self, node_id: &str, st: DemoNodeState) {
        if let Ok(mut g) = self.inner.lock() {
            g.nodes.insert(node_id.to_string(), st);
        }
    }
}

pub fn get_demo_registry(core: &RuntimeCore) -> Arc<DemoRegistry> {
    if let Some(r) = core.extension::<DemoRegistry>(EXT_DEMO_REGISTRY) {
        return r;
    }
    let reg = Arc::new(DemoRegistry::new());
    core.set_extension(EXT_DEMO_REGISTRY, reg.clone());
    core.extension::<DemoRegistry>(EXT_DEMO_REGISTRY).unwrap_or(reg)
}

pub fn set_demo_init_hint_sync(reg: &DemoRegistry, node_id: &str, hints: &DemoInitHints) {
    if let Ok(mut g) = reg.inner.lock() {
        let entry = g.hints.entry(node_id.to_string()).or_default();
        if hints.store_enabled.is_some() {
            entry.store_enabled = hints.store_enabled;
        }
        if hints.offline.is_some() {
            entry.offline = hints.offline;
        }
        if hints.degraded.is_some() {
            entry.degraded = hints.degraded;
        }
        if hints.bind_port.is_some() {
            entry.bind_port = hints.bind_port;
        }
        if hints.vhost_http_port.is_some() {
            entry.vhost_http_port = hints.vhost_http_port;
        }
        if hints.vhost_https_port.is_some() {
            entry.vhost_https_port = hints.vhost_https_port;
        }
    }
}

pub fn reset_demo_offline_flag_sync(reg: &DemoRegistry, node_id: &str, offline: bool) {
    if let Ok(mut g) = reg.inner.lock() {
        if let Some(cur) = g.hints.get_mut(node_id) {
            cur.offline = Some(offline);
        }
    }
}

fn mget<'a>(v: &'a Value, k: &str) -> Option<&'a Value> {
    v.as_object().and_then(|m| m.get(k))
}

fn iso_from_ms(ms: i64) -> String {
    Utc.timestamp_millis_opt(ms)
        .single()
        .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
        .unwrap_or_else(crate::jsutil::now_iso)
}

fn num_to_val(n: f64) -> Value {
    if !n.is_finite() {
        return Value::Null;
    }
    if n.fract() == 0.0 && n >= i64::MIN as f64 && n <= i64::MAX as f64 {
        Value::Number((n as i64).into())
    } else {
        serde_json::Number::from_f64(n).map(Value::Number).unwrap_or(Value::Null)
    }
}

fn truthy_or_num(v: Option<&Value>, default: i64) -> Value {
    match v.filter(|x| js_truthy(x)) {
        Some(val) => val.clone(),
        None => json!(default),
    }
}

fn sum_proxy_field(proxies: &[Value], key: &str) -> i64 {
    proxies
        .iter()
        .map(|p| mget(p, key).map(js_to_number).unwrap_or(0.0) as i64)
        .sum()
}

fn json_arr_col(row: Option<&Map<String, Value>>, key: &str) -> Vec<Value> {
    let raw = row.and_then(|r| r.get(key));
    json_parse(raw, json!([])).as_array().cloned().unwrap_or_default()
}

fn create_initial_demo_state(
    conn: &NodeConnInput,
    proxies: &[Value],
    store_proxies: &[Value],
    hints: &DemoInitHints,
    store_visitors: &[Value],
) -> DemoNodeState {
    let name_or_id = if !conn.name.is_empty() { conn.name.as_str() } else { conn.id.as_str() };
    let h = hash_string(&format!("demo-state:{name_or_id}"));
    let store_enabled = hints.store_enabled.unwrap_or(h % 5 != 0);
    let offline = hints.offline.unwrap_or(false);
    let degraded = hints.degraded.unwrap_or(false);
    let bind_port = hints
        .bind_port
        .filter(|p| *p != 0)
        .or_else(|| conn.server_port.filter(|p| *p != 0))
        .unwrap_or(7000);

    let st_proxies = if store_enabled { store_proxies.to_vec() } else { Vec::new() };
    let st_visitors = if store_enabled { store_visitors.to_vec() } else { Vec::new() };
    let out_proxies: Vec<Value> = proxies
        .iter()
        .map(|p| {
            let mut c = p.clone();
            if !store_enabled && mget(&c, "source").and_then(|s| s.as_str()) == Some("store") {
                if let Some(m) = c.as_object_mut() {
                    m.insert("source".to_string(), json!("file"));
                }
            }
            c
        })
        .collect();

    DemoNodeState {
        store_enabled,
        offline,
        degraded,
        store_proxies: st_proxies,
        store_visitors: st_visitors,
        proxies: out_proxies,
        config_toml: String::new(),
        base_traffic_in: 2_500_000_000.0 + f64::from(h % 18) * 700_000_000.0,
        base_traffic_out: 5_800_000_000.0 + f64::from(h % 22) * 1_100_000_000.0,
        base_conns: 40.0 + f64::from(h % 160),
        base_rate_in: 45_000.0 + f64::from(h % 120) * 950.0,
        base_rate_out: 110_000.0 + f64::from(h % 140) * 2_100.0,
        bind_port,
        vhost_http_port: hints.vhost_http_port.filter(|p| *p != 0).unwrap_or(8080),
        vhost_https_port: hints.vhost_https_port.filter(|p| *p != 0).unwrap_or(8443),
        version: DEMO_VERSION.to_string(),
        phase: f64::from(h % 628) / 100.0,
        cleared_offline: false,
    }
}

fn apply_hints_to_state(st: &mut DemoNodeState, hints: &DemoInitHints) {
    if let Some(se) = hints.store_enabled {
        st.store_enabled = se;
        if !se {
            st.store_proxies = Vec::new();
            st.store_visitors = Vec::new();
            for p in &mut st.proxies {
                if mget(p, "source").and_then(|s| s.as_str()) == Some("store") {
                    if let Some(m) = p.as_object_mut() {
                        m.insert("source".to_string(), json!("file"));
                    }
                }
            }
        }
    }
    if let Some(o) = hints.offline {
        st.offline = o;
    }
    if let Some(d) = hints.degraded {
        st.degraded = d;
    }
    if let Some(bp) = hints.bind_port.filter(|p| *p != 0) {
        st.bind_port = bp;
    }
    if let Some(vh) = hints.vhost_http_port {
        st.vhost_http_port = vh;
    }
    if let Some(vs) = hints.vhost_https_port {
        st.vhost_https_port = vs;
    }
}

pub fn ensure_demo_state_sync(
    db: &rusqlite::Connection,
    reg: &DemoRegistry,
    conn: &NodeConnInput,
) -> CoreResult<DemoNodeState> {
    let existing = reg.get_state(&conn.id);
    if let Some(mut st) = existing {
        let hint = reg.inner.lock().ok().and_then(|mut g| g.hints.remove(&conn.id));
        if let Some(h) = hint {
            apply_hints_to_state(&mut st, &h);
            reg.put_state(&conn.id, st.clone());
        }
        // Allow external node_states offline writes to simulate connection loss on cached nodes.
        if !st.offline {
            if let Some(row) = get_node_state_row(db, &conn.id)? {
                if str_or_empty(row.get("status")) == "offline" {
                    st.offline = true;
                    reg.put_state(&conn.id, st.clone());
                }
            }
        }
        return Ok(st);
    }

    let hint = reg
        .inner
        .lock()
        .ok()
        .and_then(|mut g| g.hints.remove(&conn.id))
        .unwrap_or_default();
    let state_row = get_node_state_row(db, &conn.id)?;
    let prev_proxies = json_arr_col(state_row.as_ref(), "proxies_json");
    let prev_store = json_arr_col(state_row.as_ref(), "store_proxies_json");
    let prev_caps = json_parse(
        state_row.as_ref().and_then(|r| r.get("capabilities_json")),
        json!({}),
    );
    let prev_server_info = json_parse(
        state_row.as_ref().and_then(|r| r.get("server_info_json")),
        Value::Null,
    );
    let prev_visitors = json_arr_col(state_row.as_ref(), "visitors_json");

    let (catalog_proxies, catalog_store, catalog_file_v, catalog_store_v) =
        if !prev_proxies.is_empty() || !prev_store.is_empty() {
            let store_v: Vec<Value> = prev_visitors
                .iter()
                .filter(|v| mget(v, "source").and_then(|s| s.as_str()) == Some("store"))
                .map(|v| {
                    mget(v, "config")
                        .filter(|x| js_truthy(x))
                        .or_else(|| mget(v, "raw").filter(|x| js_truthy(x)))
                        .unwrap_or(v)
                        .clone()
                })
                .collect();
            let file_v: Vec<Value> = prev_visitors
                .iter()
                .filter(|v| mget(v, "source").and_then(|s| s.as_str()) != Some("store"))
                .map(|v| {
                    let t = mget(v, "type").and_then(|s| s.as_str()).unwrap_or("");
                    let sub = if !t.is_empty() {
                        mget(v, "raw").and_then(|r| mget(r, t)).filter(|x| x.is_object())
                    } else {
                        None
                    };
                    let base = sub.or_else(|| mget(v, "raw").filter(|x| js_truthy(x))).unwrap_or(v);
                    let mut m = base.as_object().cloned().unwrap_or_default();
                    m.insert("name".to_string(), mget(v, "name").cloned().unwrap_or(Value::Null));
                    m.insert("type".to_string(), mget(v, "type").cloned().unwrap_or(Value::Null));
                    Value::Object(m)
                })
                .collect();
            (prev_proxies.clone(), prev_store.clone(), file_v, store_v)
        } else {
            let name_or_id = if !conn.name.is_empty() { conn.name.as_str() } else { conn.id.as_str() };
            let cat = generate_demo_frpc_catalog(
                name_or_id,
                hint.degraded.unwrap_or(false),
                hint.store_enabled.unwrap_or(false),
            );
            let arr = |k: &str| mget(&cat, k).and_then(|v| v.as_array()).cloned().unwrap_or_default();
            (arr("proxies"), arr("storeProxies"), arr("fileVisitors"), arr("storeVisitors"))
        };

    let store_enabled = match hint.store_enabled {
        Some(b) => b,
        None => match mget(&prev_caps, "store").and_then(|v| v.as_bool()) {
            Some(b) => b,
            None => !catalog_store.is_empty(),
        },
    };
    let prev_status = state_row
        .as_ref()
        .map(|r| str_or_empty(r.get("status")))
        .unwrap_or_default();
    let offline = hint.offline.unwrap_or(prev_status == "offline");
    let degraded = hint.degraded.unwrap_or(prev_status == "degraded");

    let mut init_hints = hint.clone();
    init_hints.store_enabled = Some(store_enabled);
    init_hints.offline = Some(offline);
    init_hints.degraded = Some(degraded);
    let mut st = create_initial_demo_state(
        conn,
        &catalog_proxies,
        &catalog_store,
        &init_hints,
        &catalog_store_v,
    );

    if let Some(si) = prev_server_info.as_object() {
        if let Some(v) = si.get("bindPort") {
            let n = js_to_number(v);
            if n.is_finite() && n > 0.0 {
                st.bind_port = n as i64;
            }
        }
        if let Some(v) = si.get("vhostHTTPPort") {
            let n = js_to_number(v);
            if n.is_finite() && n >= 0.0 {
                st.vhost_http_port = n as i64;
            }
        }
        if let Some(v) = si.get("vhostHTTPSPort") {
            let n = js_to_number(v);
            if n.is_finite() && n >= 0.0 {
                st.vhost_https_port = n as i64;
            }
        }
    }

    st.config_toml = generate_demo_toml(
        &conn.kind,
        &json!({
            "serverAddr": conn.server_addr,
            "serverPort": conn.server_port.filter(|p| *p != 0).unwrap_or(7000),
            "bindPort": st.bind_port,
            "vhostHTTPPort": st.vhost_http_port,
            "vhostHTTPSPort": st.vhost_https_port,
            "storeEnabled": st.store_enabled,
            "proxies": st.proxies,
            "visitors": catalog_file_v,
        }),
    );
    if let Some(row) = &state_row {
        if let Some(ver) = row.get("version").filter(|v| js_truthy(v)) {
            st.version = js_string(ver);
        }
    }

    reg.put_state(&conn.id, st.clone());
    Ok(st)
}

fn sim_metrics(reg: &DemoRegistry, st: &DemoNodeState, scale: f64) -> Value {
    let elapsed = ((now_ms() - reg.epoch_ms).max(0) as f64) / 1000.0;
    let ph = st.phase;
    let rate_in = js_round(st.base_rate_in * scale * (1.0 + 0.28 * (elapsed / 50.0 + ph).sin())).max(1000.0);
    let rate_out = js_round(st.base_rate_out * scale * (1.0 + 0.32 * (elapsed / 43.0 + ph * 1.7).sin())).max(1000.0);
    let cur_conns = js_round(st.base_conns * scale * (1.0 + 0.18 * (elapsed / 29.0 + ph).sin())).max(0.0);
    json!({
        "trafficIn": num_to_val(js_round(st.base_traffic_in * scale + elapsed * st.base_rate_in * scale + 120_000.0 * (elapsed / 300.0 + ph).sin())),
        "trafficOut": num_to_val(js_round(st.base_traffic_out * scale + elapsed * st.base_rate_out * scale + 200_000.0 * (elapsed / 270.0 + ph * 1.3).sin())),
        "rateIn": num_to_val(rate_in),
        "rateOut": num_to_val(rate_out),
        "curConns": num_to_val(cur_conns),
    })
}

fn read_demo_file_visitors(st: &DemoNodeState) -> Vec<Value> {
    let Ok(parsed) = parse_toml(&st.config_toml) else {
        return Vec::new();
    };
    let j = toml_to_json(&parsed);
    j.get("visitors")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|v| v.is_object() && mget(v, "name").map(js_truthy).unwrap_or(false))
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

fn build_demo_visitors(st: &DemoNodeState, offline: bool) -> Vec<Value> {
    let mut map: Map<String, Value> = Map::new();
    for fv in read_demo_file_visitors(st) {
        let mut dto = normalize_visitor_dto(&fv, Some("file"));
        if offline {
            if let Some(m) = dto.as_object_mut() {
                m.insert("status".to_string(), json!("offline"));
            }
        }
        let name = str_or_empty(mget(&dto, "name"));
        map.insert(name, dto);
    }
    if st.store_enabled {
        for sv in &st.store_visitors {
            let mut dto = normalize_visitor_dto(sv, Some("store"));
            if offline {
                if let Some(m) = dto.as_object_mut() {
                    m.insert("status".to_string(), json!("offline"));
                }
            }
            let name = str_or_empty(mget(&dto, "name"));
            map.insert(name, dto);
        }
    }
    let mut out: Vec<Value> = map.into_iter().map(|(_, v)| v).collect();
    out.sort_by_key(|a| str_or_empty(mget(a, "name")));
    out
}

fn endpoint_host(endpoint: &str) -> String {
    if let Some(rest) = endpoint.strip_prefix("demo://") {
        let host = rest.split('/').next().unwrap_or("");
        return host.to_string();
    }
    url::Url::parse(endpoint)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .unwrap_or_default()
}

pub fn is_demo_node_node(dto: &NodeDto) -> bool {
    dto.is_demo || dto.endpoint.starts_with("demo://")
}

pub fn is_sibling_frpc_of_frps(sib: &NodeDto, frps_id: &str, frps_endpoint: &str, bind_port: Option<i64>) -> bool {
    if sib.kind != "frpc" {
        return false;
    }
    if let Some(up) = sib.upstream_node_id.as_deref().filter(|s| !s.is_empty()) {
        if up == frps_id {
            return true;
        }
    }
    let host = endpoint_host(frps_endpoint);
    let s_addr = sib.server_addr.as_str();
    let s_port = sib.server_port.filter(|p| *p != 0).unwrap_or(7000);
    let bp_unset = bind_port.map(|b| b == 0).unwrap_or(true);
    let port_ok = s_port == 0 || bp_unset || Some(s_port) == bind_port;
    sib.upstream_node_id.as_deref().map(|s| s.is_empty()).unwrap_or(true)
        && !host.is_empty()
        && !s_addr.is_empty()
        && s_addr == host
        && port_ok
}

struct ExtraClient {
    client_id: &'static str,
    hostname: &'static str,
    user: &'static str,
    client_ip: &'static str,
    online: bool,
    run_id: String,
    first_connected_at: i64,
    last_connected_at: i64,
    disconnected_at: Option<i64>,
}

const EXTRA_ONLINE_POOL: [(&str, &str, &str, &str); 4] = [
    ("cid-store-pos07-k8x2", "store-pos-07", "retail-pos", "172.18.14.27"),
    ("cid-iot-gwb2-m3p9", "iot-gateway-b2", "iot-fleet", "172.18.22.15"),
    ("cid-branch-ap04-q7w5", "branch-ap-04", "branch-ops", "172.20.8.44"),
    ("cid-partner-gw-t2n6", "partner-edge-gw", "partner-ext", "203.0.113.58"),
];

const EXTRA_OFFLINE_POOL: [(&str, &str, &str, &str); 2] = [
    ("cid-dev-mac-b9c4", "dev-mac-tunnel", "dev-chen", "192.168.31.108"),
    ("cid-legacy-nas-z5r1", "nas-backup-legacy", "backup-svc", "10.90.3.12"),
];

fn get_extra_clients_for_frps(frps_id: &str, now: i64) -> Vec<ExtraClient> {
    let h = hash_string(&format!("extra-clients:{frps_id}"));
    let count_extra = 2 + (h % 3) as usize;
    let mut picked: Vec<(&str, &str, &str, &str, bool)> = Vec::new();
    let online_count = EXTRA_ONLINE_POOL.len().min(count_extra.saturating_sub(1).max(1));
    for i in 0..online_count {
        let c = EXTRA_ONLINE_POOL[(h as usize + i * 3) % EXTRA_ONLINE_POOL.len()];
        picked.push((c.0, c.1, c.2, c.3, true));
    }
    let off1 = EXTRA_OFFLINE_POOL[h as usize % EXTRA_OFFLINE_POOL.len()];
    picked.push((off1.0, off1.1, off1.2, off1.3, false));
    if picked.len() < count_extra {
        for c in &EXTRA_ONLINE_POOL {
            if picked.len() >= count_extra {
                break;
            }
            if !picked.iter().any(|p| p.0 == c.0) {
                picked.push((c.0, c.1, c.2, c.3, true));
            }
        }
    }

    picked
        .into_iter()
        .map(|(cid, hostname, user, ip, online)| {
            let ch = hash_string(&format!("{cid}{frps_id}"));
            ExtraClient {
                client_id: cid,
                hostname,
                user,
                client_ip: ip,
                online,
                run_id: format!("{ch:08x}ab91cd77"),
                first_connected_at: now - i64::from(2 + (ch % 50)) * 3_600_000,
                last_connected_at: if online {
                    now - i64::from(ch % 900) * 1000
                } else {
                    now - i64::from(2 + (ch % 20)) * 3_600_000
                },
                disconnected_at: if online { None } else { Some(now - i64::from(15 + (ch % 180)) * 60_000) },
            }
        })
        .collect()
}

fn build_extra_proxies(frps_id: &str, extra: &[ExtraClient], cleared_offline: bool, now: i64) -> Vec<Value> {
    let mut list: Vec<Value> = Vec::new();
    let mut online_seq: i32 = 0;
    for (ci, c) in extra.iter().enumerate() {
        if cleared_offline && !c.online {
            continue;
        }
        let cur_online_seq = if c.online {
            let s = online_seq;
            online_seq += 1;
            s
        } else {
            -1
        };
        if cur_online_seq == 0 {
            let admin_port = 51_000 + i64::from(hash_string(&format!("frpc-admin:{frps_id}{}", c.client_id)) % 2000);
            list.push(json!({
                "name": "frpc-admin",
                "type": "tcp",
                "status": "online",
                "localAddr": "127.0.0.1:7400",
                "remoteAddr": format!(":{admin_port}"),
                "localIP": "127.0.0.1",
                "localPort": 7400,
                "remotePort": admin_port,
                "curConns": 1,
                "todayTrafficIn": 320_000,
                "todayTrafficOut": 860_000,
                "clientId": c.client_id,
                "user": c.user,
                "lastStartTime": iso_from_ms(now - 3_600_000 * 5),
                "source": "server",
                "raw": { "name": "frpc-admin", "type": "tcp", "local_ip": "127.0.0.1", "local_port": 7400, "remote_port": admin_port },
            }));
        } else if cur_online_seq == 1 {
            let suffix: String = {
                let chars: Vec<char> = c.client_id.chars().collect();
                let start = chars.len().saturating_sub(6);
                chars[start..].iter().collect::<String>().to_lowercase()
            };
            let domain = format!("frpc-web-{suffix}.ext.example.com");
            list.push(json!({
                "name": "frpc-webserver",
                "type": "http",
                "status": "online",
                "localAddr": "127.0.0.1:7400",
                "remoteAddr": domain,
                "localIP": "127.0.0.1",
                "localPort": 7400,
                "customDomains": [domain],
                "curConns": 0,
                "todayTrafficIn": 120_000,
                "todayTrafficOut": 260_000,
                "clientId": c.client_id,
                "user": c.user,
                "lastStartTime": iso_from_ms(now - 3_600_000 * 3),
                "source": "server",
                "raw": { "name": "frpc-webserver", "type": "http", "local_ip": "127.0.0.1", "local_port": 7400, "custom_domains": [domain] },
            }));
        }
        let cnt = 1 + hash_string(c.client_id) % 3;
        for i in 0..cnt {
            let is_http = (ci + i as usize) % 2 == 1;
            let port = 41_000 + ((i64::from(hash_string(&format!("{frps_id}{}", c.client_id)) % 3000) + (ci as i64) * 120 + i64::from(i) * 17) % 8000);
            let lp = if is_http { 8080 + i64::from(i) } else { 22 + i64::from(i) };
            let kind = if is_http { "http" } else { "tcp" };
            let name = format!("{}-{kind}-{}", c.hostname, i + 1);
            let mut p = Map::new();
            p.insert("name".to_string(), json!(name));
            p.insert("type".to_string(), json!(kind));
            p.insert("status".to_string(), json!(if c.online { "online" } else { "offline" }));
            p.insert("localAddr".to_string(), json!(format!("127.0.0.1:{lp}")));
            p.insert(
                "remoteAddr".to_string(),
                json!(if is_http { format!("{}.ext.example.com", c.hostname) } else { format!(":{port}") }),
            );
            p.insert("localIP".to_string(), json!("127.0.0.1"));
            p.insert("localPort".to_string(), json!(lp));
            if is_http {
                p.insert("customDomains".to_string(), json!([format!("{}.ext.example.com", c.hostname)]));
            } else {
                p.insert("remotePort".to_string(), json!(port));
            }
            p.insert("curConns".to_string(), json!(if c.online { 2 + i64::from(i) } else { 0 }));
            p.insert("todayTrafficIn".to_string(), json!(if c.online { 180_000_000 * (i64::from(i) + 1) } else { 12_000_000 }));
            p.insert("todayTrafficOut".to_string(), json!(if c.online { 320_000_000 * (i64::from(i) + 1) } else { 20_000_000 }));
            p.insert("clientId".to_string(), json!(c.client_id));
            p.insert("user".to_string(), json!(c.user));
            p.insert("lastStartTime".to_string(), json!(iso_from_ms(now - 3_600_000 * 5)));
            if !c.online {
                p.insert("lastCloseTime".to_string(), json!(iso_from_ms(now - 1_800_000)));
            }
            p.insert("source".to_string(), json!("server"));
            let mut raw = Map::new();
            raw.insert("name".to_string(), json!(name));
            raw.insert("type".to_string(), json!(kind));
            raw.insert("local_port".to_string(), json!(lp));
            if !is_http {
                raw.insert("remote_port".to_string(), json!(port));
            }
            p.insert("raw".to_string(), Value::Object(raw));
            list.push(Value::Object(p));
        }
    }
    list
}

pub fn build_demo_snapshot_sync(
    db: &rusqlite::Connection,
    reg: &DemoRegistry,
    conn: &NodeConnInput,
) -> CoreResult<Value> {
    let st = ensure_demo_state_sync(db, reg, conn)?;
    let now = now_ms();
    let latency_ms = 3 + i64::from(hash_string(&format!("{}:lat", conn.id)) % 19);

    if conn.kind == "frpc" {
        let mut proxies = st.proxies.clone();
        if st.offline {
            for p in &mut proxies {
                if mget(p, "status").and_then(|s| s.as_str()) == Some("running") {
                    if let Some(m) = p.as_object_mut() {
                        m.insert("status".to_string(), json!("offline"));
                    }
                }
            }
        }
        let has_err = st.degraded
            || proxies.iter().any(|p| {
                mget(p, "err").map(js_truthy).unwrap_or(false)
                    || str_or_empty(mget(p, "status")).to_lowercase().contains("error")
            });
        let sim = sim_metrics(reg, &st, 0.6);
        let proxy_online = proxies
            .iter()
            .filter(|p| matches!(str_or_empty(mget(p, "status")).to_lowercase().as_str(), "running" | "online"))
            .count();
        let store_proxies = if st.store_enabled { st.store_proxies.clone() } else { Vec::new() };
        let visitors = build_demo_visitors(&st, st.offline);
        let summary = json!({
            "curConns": sum_proxy_field(&proxies, "curConns"),
            "clientCount": 0,
            "onlineClientCount": 0,
            "proxyOnline": proxy_online,
            "proxyTotal": proxies.len(),
            "trafficIn": sim.get("trafficIn").cloned().unwrap_or(json!(0)),
            "trafficOut": sim.get("trafficOut").cloned().unwrap_or(json!(0)),
            "todayTrafficIn": sum_proxy_field(&proxies, "todayTrafficIn"),
            "todayTrafficOut": sum_proxy_field(&proxies, "todayTrafficOut"),
            "rateIn": sim.get("rateIn").cloned().unwrap_or(json!(0)),
            "rateOut": sim.get("rateOut").cloned().unwrap_or(json!(0)),
        });
        let status = if st.offline {
            "offline"
        } else if has_err {
            "degraded"
        } else {
            "online"
        };
        return Ok(json!({
            "ok": true,
            "latencyMs": latency_ms,
            "version": st.version,
            "status": status,
            "serverInfo": Value::Null,
            "proxies": proxies,
            "visitors": visitors,
            "clients": [],
            "storeProxies": store_proxies,
            "capabilities": {
                "api": true,
                "store": st.store_enabled,
                "storeVisitor": st.store_enabled,
                "ssh": conn.ssh_enabled,
                "configRead": true,
                "configWrite": true,
                "restart": conn.ssh_enabled,
                "clearOffline": false,
            },
            "summary": summary,
        }));
    }

    // frps snapshot
    let all_nodes = list_node_dtos(db)?;
    let frps_dto = all_nodes.iter().find(|n| n.id == conn.id);
    let frps_bind_port = if st.bind_port != 0 {
        st.bind_port
    } else {
        frps_dto.and_then(|n| n.server_port).filter(|p| *p != 0).unwrap_or(7000)
    };
    let siblings: Vec<&NodeDto> = all_nodes
        .iter()
        .filter(|n| {
            n.kind == "frpc"
                && (is_demo_node_node(n) || !n.endpoint.starts_with("http"))
                && is_sibling_frpc_of_frps(n, &conn.id, &conn.endpoint, Some(frps_bind_port))
        })
        .collect();

    let mut clients: Vec<Value> = Vec::new();
    let mut proxies: Vec<Value> = Vec::new();

    for sib in &siblings {
        let sib_conn = NodeConnInput {
            id: sib.id.clone(),
            kind: "frpc".to_string(),
            name: sib.name.clone(),
            endpoint: sib.endpoint.clone(),
            is_demo: true,
            client_id: sib.client_id.clone(),
            server_addr: sib.server_addr.clone(),
            server_port: sib.server_port,
            ssh_enabled: sib.ssh_enabled,
            ..Default::default()
        };
        let sib_state = ensure_demo_state_sync(db, reg, &sib_conn)?;
        let cid = if !sib.client_id.is_empty() { sib.client_id.clone() } else { derive_client_id(&sib.name) };
        let user = derive_client_user(&sib.name);
        let sib_offline = sib_state.offline || sib.status == "offline";
        let h = hash_string(&format!("{cid}{}", conn.id));
        let mut client = json!({
            "key": cid,
            "clientID": cid,
            "user": user,
            "runID": format!("{h:08x}9900eef1"),
            "hostname": sib.name,
            "clientIP": format!("10.{}.{}.{}", 20 + (h % 25), (h as i32 >> 5) % 250, (h % 240) + 2),
            "version": DEMO_VERSION,
            "wireProtocol": "tcp",
            "online": !sib_offline,
            "firstConnectedAt": now - i64::from(3 + (h % 72)) * 3_600_000,
            "lastConnectedAt": if sib_offline { now - 1_800_000 } else { now - i64::from(h % 300) * 1000 },
        });
        if sib_offline {
            if let Some(m) = client.as_object_mut() {
                m.insert("disconnectedAt".to_string(), json!(now - 900_000));
            }
        }
        clients.push(client);

        for p in &sib_state.proxies {
            let p_status = str_or_empty(mget(p, "status"));
            if st.cleared_offline && p_status != "running" {
                continue;
            }
            let mut c = p.clone();
            if let Some(m) = c.as_object_mut() {
                m.insert("clientId".to_string(), json!(cid));
                m.insert("user".to_string(), json!(user));
                let next_status = if sib_offline || p_status != "running" { "offline" } else { "online" };
                m.insert("status".to_string(), json!(next_status));
                if !sib_offline && p_status == "running" {
                    m.remove("err");
                }
                m.insert("source".to_string(), json!("server"));
                if let Some(raw) = mget(p, "raw").filter(|r| js_truthy(r)) {
                    m.insert("raw".to_string(), raw.clone());
                } else {
                    m.remove("raw");
                }
                m.remove("secretKey");
                m.remove("allowUsers");
                m.remove("config");
            }
            proxies.push(c);
        }
    }

    let extra_clients = get_extra_clients_for_frps(&conn.id, now);
    for ec in &extra_clients {
        let mut client = json!({
            "key": ec.client_id,
            "clientID": ec.client_id,
            "user": ec.user,
            "runID": ec.run_id,
            "hostname": ec.hostname,
            "clientIP": ec.client_ip,
            "version": DEMO_VERSION,
            "wireProtocol": "tcp",
            "online": ec.online,
            "firstConnectedAt": ec.first_connected_at,
            "lastConnectedAt": ec.last_connected_at,
        });
        if let Some(d) = ec.disconnected_at {
            if let Some(m) = client.as_object_mut() {
                m.insert("disconnectedAt".to_string(), json!(d));
            }
        }
        clients.push(client);
    }
    proxies.extend(build_extra_proxies(&conn.id, &extra_clients, st.cleared_offline, now));

    let mut proxy_type_count = Map::new();
    for p in &proxies {
        if mget(p, "status").and_then(|s| s.as_str()) == Some("online") {
            let t = str_or_empty(mget(p, "type"));
            let cur = proxy_type_count.get(&t).map(js_to_number).unwrap_or(0.0) as i64;
            proxy_type_count.insert(t, json!(cur + 1));
        }
    }
    let online_clients = clients.iter().filter(|c| mget(c, "online").map(js_truthy).unwrap_or(false)).count();
    let scale = 1.0 + siblings.len() as f64 * 0.75 + extra_clients.len() as f64 * 0.2;
    let sim = sim_metrics(reg, &st, scale);
    let sim_conns = mget(&sim, "curConns").map(js_to_number).unwrap_or(0.0);
    let online_proxy_conns: i64 = proxies
        .iter()
        .filter(|p| mget(p, "status").and_then(|s| s.as_str()) == Some("online"))
        .map(|p| mget(p, "curConns").map(js_to_number).unwrap_or(0.0) as i64)
        .sum();
    let cur_conns = online_proxy_conns + js_round(sim_conns * 0.3) as i64;

    let server_info = json!({
        "version": st.version,
        "bindAddr": "0.0.0.0",
        "bindPort": frps_bind_port,
        "vhostHTTPPort": st.vhost_http_port,
        "vhostHTTPSPort": st.vhost_https_port,
        "maxPoolCount": 50,
        "curConns": cur_conns,
        "clientCounts": online_clients,
        "totalTrafficIn": sim.get("trafficIn").cloned().unwrap_or(json!(0)),
        "totalTrafficOut": sim.get("trafficOut").cloned().unwrap_or(json!(0)),
        "proxyTypeCount": Value::Object(proxy_type_count),
    });

    let summary = json!({
        "curConns": cur_conns,
        "clientCount": clients.len(),
        "onlineClientCount": online_clients,
        "proxyOnline": proxies.iter().filter(|p| mget(p, "status").and_then(|s| s.as_str()) == Some("online")).count(),
        "proxyTotal": proxies.len(),
        "trafficIn": sim.get("trafficIn").cloned().unwrap_or(json!(0)),
        "trafficOut": sim.get("trafficOut").cloned().unwrap_or(json!(0)),
        "todayTrafficIn": sum_proxy_field(&proxies, "todayTrafficIn"),
        "todayTrafficOut": sum_proxy_field(&proxies, "todayTrafficOut"),
        "rateIn": sim.get("rateIn").cloned().unwrap_or(json!(0)),
        "rateOut": sim.get("rateOut").cloned().unwrap_or(json!(0)),
    });

    Ok(json!({
        "ok": true,
        "latencyMs": latency_ms,
        "version": st.version,
        "status": "online",
        "serverInfo": server_info,
        "proxies": proxies,
        "visitors": [],
        "clients": clients,
        "storeProxies": [],
        "capabilities": {
            "api": true,
            "store": false,
            "storeVisitor": false,
            "ssh": conn.ssh_enabled,
            "configRead": conn.ssh_enabled,
            "configWrite": conn.ssh_enabled,
            "restart": conn.ssh_enabled,
            "clearOffline": true,
        },
        "summary": summary,
    }))
}

pub fn persist_demo_state_cache_sync(
    db: &rusqlite::Connection,
    reg: &DemoRegistry,
    node_id: &str,
) -> CoreResult<()> {
    let Some(st) = reg.get_state(node_id) else {
        return Ok(());
    };
    let prev = get_node_state_row(db, node_id)?;
    let prev_summary = json_parse(prev.as_ref().and_then(|r| r.get("summary_json")), json!({}));
    let proxy_online = st
        .proxies
        .iter()
        .filter(|p| matches!(str_or_empty(mget(p, "status")).to_lowercase().as_str(), "running" | "online"))
        .count();
    let has_err = st.proxies.iter().any(|p| {
        mget(p, "err").map(js_truthy).unwrap_or(false)
            || str_or_empty(mget(p, "status")).to_lowercase().contains("error")
    });
    let status = if st.offline {
        "offline"
    } else if st.degraded || has_err {
        "degraded"
    } else {
        "online"
    };
    let summary = json!({
        "curConns": truthy_or_num(mget(&prev_summary, "curConns"), 0),
        "clientCount": truthy_or_num(mget(&prev_summary, "clientCount"), 0),
        "onlineClientCount": truthy_or_num(mget(&prev_summary, "onlineClientCount"), 0),
        "proxyOnline": proxy_online,
        "proxyTotal": st.proxies.len(),
        "trafficIn": truthy_or_num(mget(&prev_summary, "trafficIn"), 0),
        "trafficOut": truthy_or_num(mget(&prev_summary, "trafficOut"), 0),
        "todayTrafficIn": sum_proxy_field(&st.proxies, "todayTrafficIn"),
        "todayTrafficOut": sum_proxy_field(&st.proxies, "todayTrafficOut"),
        "rateIn": truthy_or_num(mget(&prev_summary, "rateIn"), 0),
        "rateOut": truthy_or_num(mget(&prev_summary, "rateOut"), 0),
    });
    let store_proxies = if st.store_enabled { st.store_proxies.clone() } else { Vec::new() };
    upsert_node_state(
        db,
        node_id,
        &json!({
            "status": status,
            "version": st.version,
            "storeProxies": store_proxies,
            "proxies": st.proxies,
            "visitors": build_demo_visitors(&st, st.offline),
            "summary": summary,
            "capabilities": {
                "store": st.store_enabled,
                "storeVisitor": st.store_enabled,
                "configRead": true,
                "configWrite": true,
                "api": true,
            },
        }),
    )
}

fn store_def_to_runtime_proxy(def: &Value, prev: Option<&Value>) -> Value {
    let base = prev.and_then(|p| {
        mget(p, "config").filter(|v| js_truthy(v)).or_else(|| mget(p, "raw").filter(|v| js_truthy(v)))
    });
    let clean = build_proxy_definition(def, None, base);
    let type_str = mget(&clean, "type").filter(|v| js_truthy(v)).map(js_string).unwrap_or_else(|| "tcp".to_string());
    let prev_status_ok = prev
        .and_then(|p| mget(p, "status").and_then(|s| s.as_str()))
        .map(|s| s == "running" || s == "online")
        .unwrap_or(false);
    let status = if prev_status_ok {
        prev.and_then(|p| mget(p, "status")).cloned().unwrap_or(json!("running"))
    } else if mget(&clean, &type_str).and_then(|sub| mget(sub, "enabled")).and_then(|v| v.as_bool()) == Some(false) {
        json!("disabled")
    } else {
        json!("running")
    };
    let mut extra = Map::new();
    extra.insert("source".to_string(), json!("store"));
    extra.insert("status".to_string(), status);
    extra.insert("curConns".to_string(), prev.map(|p| truthy_or_num(mget(p, "curConns"), 0)).unwrap_or(json!(0)));
    extra.insert("todayTrafficIn".to_string(), prev.map(|p| truthy_or_num(mget(p, "todayTrafficIn"), 0)).unwrap_or(json!(0)));
    extra.insert("todayTrafficOut".to_string(), prev.map(|p| truthy_or_num(mget(p, "todayTrafficOut"), 0)).unwrap_or(json!(0)));
    if let Some(err) = prev.and_then(|p| mget(p, "err")).filter(|v| !v.is_null()) {
        extra.insert("err".to_string(), err.clone());
    }
    proxy_dto_from_definition_with_extra(&clean, Some(&Value::Object(extra)))
}

async fn sim_write_delay() {
    let ms: u64 = 300 + rand::thread_rng().gen_range(0..700);
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

pub async fn ensure_demo_state(core: &RuntimeCore, conn: &NodeConnInput) -> CoreResult<DemoNodeState> {
    let reg = get_demo_registry(core);
    let c = conn.clone();
    core.db.run(move |db| ensure_demo_state_sync(db, &reg, &c)).await
}

pub async fn build_demo_snapshot(core: &RuntimeCore, conn: &NodeConnInput) -> CoreResult<Value> {
    let reg = get_demo_registry(core);
    let c = conn.clone();
    core.db.run(move |db| build_demo_snapshot_sync(db, &reg, &c)).await
}

pub async fn collect_demo_runtime(core: &RuntimeCore, conn: &NodeConnInput) -> CoreResult<Value> {
    let st = ensure_demo_state(core, conn).await?;
    if st.offline {
        tokio::time::sleep(Duration::from_millis(12)).await;
        return Err(CoreError::internal(DEMO_OFFLINE_ERROR));
    }
    build_demo_snapshot(core, conn).await
}

pub async fn test_demo_node(core: &RuntimeCore, conn: &NodeConnInput) -> CoreResult<Value> {
    let snap = build_demo_snapshot(core, conn).await?;
    let caps = mget(&snap, "capabilities").cloned().unwrap_or(json!({}));
    let summary = mget(&snap, "summary").cloned().unwrap_or(json!({}));
    let ver = mget(&snap, "version").cloned().unwrap_or(json!(DEMO_VERSION));
    let lat = mget(&snap, "latencyMs").cloned().unwrap_or(json!(0));
    if conn.kind == "frps" {
        let si = mget(&snap, "serverInfo").cloned().unwrap_or(json!({}));
        Ok(json!({
            "ok": true,
            "latencyMs": lat,
            "version": ver,
            "capabilities": caps,
            "message": "演示沙箱连接成功（模拟 frps）",
            "serverInfoPreview": {
                "version": ver,
                "bindPort": si.get("bindPort").cloned().unwrap_or(Value::Null),
                "vhostHTTPPort": si.get("vhostHTTPPort").cloned().unwrap_or(Value::Null),
                "curConns": summary.get("curConns").cloned().unwrap_or(json!(0)),
                "clientCounts": summary.get("onlineClientCount").cloned().unwrap_or(json!(0)),
                "proxyTypeCount": si.get("proxyTypeCount").cloned().unwrap_or(json!({})),
            },
        }))
    } else {
        let store_on = mget(&caps, "store").map(js_truthy).unwrap_or(false);
        Ok(json!({
            "ok": true,
            "latencyMs": lat,
            "version": "",
            "capabilities": caps,
            "message": if store_on { "演示沙箱连接成功（Store 已开启）" } else { "演示沙箱连接成功" },
            "serverInfoPreview": {
                "proxyCount": summary.get("proxyTotal").cloned().unwrap_or(json!(0)),
                "storeEnabled": mget(&caps, "store").cloned().unwrap_or(json!(false)),
            },
        }))
    }
}

pub async fn get_demo_store_proxies(core: &RuntimeCore, conn: &NodeConnInput) -> CoreResult<Value> {
    let st = ensure_demo_state(core, conn).await?;
    let proxies = if st.store_enabled { st.store_proxies } else { Vec::new() };
    Ok(json!({ "enabled": st.store_enabled, "proxies": proxies }))
}

pub async fn create_demo_store_proxy(core: &RuntimeCore, conn: &NodeConnInput, proxy: &Value) -> CoreResult<Value> {
    let st = ensure_demo_state(core, conn).await?;
    if !st.store_enabled {
        return Err(CoreError::unprocessable("Store 未开启（需在 frpc 配置 store.path）"));
    }
    let clean = assert_valid_store_proxy(proxy, Some(true))?;
    let clean_name = str_or_empty(mget(&clean, "name"));
    if st.store_proxies.iter().any(|s| str_or_empty(mget(s, "name")) == clean_name) {
        return Err(CoreError::conflict(format!("Store 代理 {clean_name} 已存在")));
    }
    sim_write_delay().await;
    let reg = get_demo_registry(core);
    let c = conn.clone();
    core.db
        .run(move |db| {
            let mut cur = ensure_demo_state_sync(db, &reg, &c)?;
            cur.store_proxies.push(clean.clone());
            let idx = cur.proxies.iter().position(|p| mget(p, "name") == mget(&clean, "name"));
            let prev = idx.and_then(|i| cur.proxies.get(i)).cloned();
            let runtime = store_def_to_runtime_proxy(&clean, prev.as_ref());
            match idx {
                Some(i) => cur.proxies[i] = runtime,
                None => cur.proxies.push(runtime),
            }
            reg.put_state(&c.id, cur);
            persist_demo_state_cache_sync(db, &reg, &c.id)?;
            Ok(clean)
        })
        .await
}

pub async fn update_demo_store_proxy(
    core: &RuntimeCore,
    conn: &NodeConnInput,
    name: &str,
    proxy: &Value,
) -> CoreResult<Value> {
    let st = ensure_demo_state(core, conn).await?;
    if !st.store_enabled {
        return Err(CoreError::unprocessable("Store 未开启（需在 frpc 配置 store.path）"));
    }
    if !st.store_proxies.iter().any(|s| str_or_empty(mget(s, "name")) == name) {
        return Err(CoreError::not_found(format!("Store 代理 {name} 不存在")));
    }
    sim_write_delay().await;
    let reg = get_demo_registry(core);
    let c = conn.clone();
    let name_owned = name.to_string();
    let proxy_owned = proxy.clone();
    core.db
        .run(move |db| {
            let mut cur = ensure_demo_state_sync(db, &reg, &c)?;
            let idx = cur
                .store_proxies
                .iter()
                .position(|s| str_or_empty(mget(s, "name")) == name_owned)
                .ok_or_else(|| CoreError::not_found(format!("Store 代理 {name_owned} 不存在")))?;
            let mut merged_in = proxy_owned.as_object().cloned().unwrap_or_default();
            merged_in.insert("name".to_string(), json!(name_owned));
            let mut built = build_proxy_definition(&Value::Object(merged_in), None, Some(&cur.store_proxies[idx]));
            if let Some(m) = built.as_object_mut() {
                m.insert("name".to_string(), json!(name_owned));
            }
            let merged = validate_proxy_definition(&built)?;
            cur.store_proxies[idx] = merged.clone();
            let p_idx = cur.proxies.iter().position(|p| str_or_empty(mget(p, "name")) == name_owned);
            let prev = p_idx.and_then(|i| cur.proxies.get(i)).cloned();
            let runtime = store_def_to_runtime_proxy(&merged, prev.as_ref());
            match p_idx {
                Some(i) => cur.proxies[i] = runtime,
                None => cur.proxies.push(runtime),
            }
            reg.put_state(&c.id, cur);
            persist_demo_state_cache_sync(db, &reg, &c.id)?;
            Ok(merged)
        })
        .await
}

pub async fn delete_demo_store_proxy(core: &RuntimeCore, conn: &NodeConnInput, name: &str) -> CoreResult<()> {
    let st = ensure_demo_state(core, conn).await?;
    if !st.store_enabled {
        return Err(CoreError::unprocessable("Store 未开启（需在 frpc 配置 store.path）"));
    }
    if !st.store_proxies.iter().any(|s| str_or_empty(mget(s, "name")) == name) {
        return Err(CoreError::not_found(format!("Store 代理 {name} 不存在")));
    }
    sim_write_delay().await;
    let reg = get_demo_registry(core);
    let c = conn.clone();
    let name_owned = name.to_string();
    core.db
        .run(move |db| {
            let mut cur = ensure_demo_state_sync(db, &reg, &c)?;
            let idx = cur
                .store_proxies
                .iter()
                .position(|s| str_or_empty(mget(s, "name")) == name_owned)
                .ok_or_else(|| CoreError::not_found(format!("Store 代理 {name_owned} 不存在")))?;
            cur.store_proxies.remove(idx);
            cur.proxies.retain(|p| str_or_empty(mget(p, "name")) != name_owned);
            reg.put_state(&c.id, cur);
            persist_demo_state_cache_sync(db, &reg, &c.id)
        })
        .await
}

pub async fn get_demo_store_visitors(core: &RuntimeCore, conn: &NodeConnInput) -> CoreResult<Value> {
    let st = ensure_demo_state(core, conn).await?;
    let visitors = if st.store_enabled { st.store_visitors } else { Vec::new() };
    Ok(json!({ "enabled": st.store_enabled, "visitors": visitors }))
}

pub async fn create_demo_store_visitor(core: &RuntimeCore, conn: &NodeConnInput, visitor: &Value) -> CoreResult<Value> {
    let st = ensure_demo_state(core, conn).await?;
    if !st.store_enabled {
        return Err(CoreError::unprocessable(
            "Store 未开启（需在 frpc 配置 store.path）；可改用「写入配置文件」方式添加 Visitor",
        ));
    }
    let clean = validate_visitor_definition(visitor)?;
    let clean_name = str_or_empty(mget(&clean, "name"));
    if st.store_visitors.iter().any(|s| str_or_empty(mget(s, "name")) == clean_name) {
        return Err(CoreError::conflict(format!("Store Visitor {clean_name} 已存在")));
    }
    sim_write_delay().await;
    let reg = get_demo_registry(core);
    let c = conn.clone();
    core.db
        .run(move |db| {
            let mut cur = ensure_demo_state_sync(db, &reg, &c)?;
            cur.store_visitors.push(clean.clone());
            reg.put_state(&c.id, cur);
            persist_demo_state_cache_sync(db, &reg, &c.id)?;
            Ok(clean)
        })
        .await
}

pub async fn update_demo_store_visitor(
    core: &RuntimeCore,
    conn: &NodeConnInput,
    name: &str,
    visitor: &Value,
) -> CoreResult<Value> {
    let st = ensure_demo_state(core, conn).await?;
    if !st.store_enabled {
        return Err(CoreError::unprocessable("Store 未开启（需在 frpc 配置 store.path）"));
    }
    let idx = st
        .store_visitors
        .iter()
        .position(|s| str_or_empty(mget(s, "name")) == name)
        .ok_or_else(|| CoreError::not_found(format!("Store Visitor {name} 不存在")))?;
    let base = st.store_visitors[idx].clone();
    let mut merged_in = visitor.as_object().cloned().unwrap_or_default();
    merged_in.insert("name".to_string(), json!(name));
    let mut merged = build_visitor_definition(&Value::Object(merged_in), None, Some(&base));
    if let Some(m) = merged.as_object_mut() {
        m.insert("name".to_string(), json!(name));
    }
    let clean = validate_visitor_definition_opts(&merged, true, Some(name))?;
    sim_write_delay().await;
    let reg = get_demo_registry(core);
    let c = conn.clone();
    let name_owned = name.to_string();
    core.db
        .run(move |db| {
            let mut cur = ensure_demo_state_sync(db, &reg, &c)?;
            let i = cur
                .store_visitors
                .iter()
                .position(|s| str_or_empty(mget(s, "name")) == name_owned)
                .unwrap_or(idx.min(cur.store_visitors.len().saturating_sub(1)));
            if !cur.store_visitors.is_empty() {
                cur.store_visitors[i] = clean.clone();
            }
            reg.put_state(&c.id, cur);
            persist_demo_state_cache_sync(db, &reg, &c.id)?;
            Ok(clean)
        })
        .await
}

pub async fn delete_demo_store_visitor(core: &RuntimeCore, conn: &NodeConnInput, name: &str) -> CoreResult<()> {
    let st = ensure_demo_state(core, conn).await?;
    if !st.store_enabled {
        return Err(CoreError::unprocessable("Store 未开启（需在 frpc 配置 store.path）"));
    }
    if !st.store_visitors.iter().any(|s| str_or_empty(mget(s, "name")) == name) {
        return Err(CoreError::not_found(format!("Store Visitor {name} 不存在")));
    }
    sim_write_delay().await;
    let reg = get_demo_registry(core);
    let c = conn.clone();
    let name_owned = name.to_string();
    core.db
        .run(move |db| {
            let mut cur = ensure_demo_state_sync(db, &reg, &c)?;
            let idx = cur
                .store_visitors
                .iter()
                .position(|s| str_or_empty(mget(s, "name")) == name_owned)
                .ok_or_else(|| CoreError::not_found(format!("Store Visitor {name_owned} 不存在")))?;
            cur.store_visitors.remove(idx);
            reg.put_state(&c.id, cur);
            persist_demo_state_cache_sync(db, &reg, &c.id)
        })
        .await
}

pub async fn read_demo_config(core: &RuntimeCore, conn: &NodeConnInput) -> CoreResult<String> {
    let reg = get_demo_registry(core);
    let c = conn.clone();
    core.db
        .run(move |db| {
            let mut st = ensure_demo_state_sync(db, &reg, &c)?;
            if st.config_toml.is_empty() {
                st.config_toml = generate_demo_toml(
                    &c.kind,
                    &json!({
                        "serverAddr": c.server_addr,
                        "serverPort": c.server_port.filter(|p| *p != 0).unwrap_or(7000),
                        "bindPort": st.bind_port,
                        "vhostHTTPPort": st.vhost_http_port,
                        "vhostHTTPSPort": st.vhost_https_port,
                        "storeEnabled": st.store_enabled,
                        "proxies": st.proxies,
                        "visitors": read_demo_file_visitors(&st),
                    }),
                );
                reg.put_state(&c.id, st.clone());
            }
            Ok(st.config_toml)
        })
        .await
}

pub async fn write_demo_config_opts(
    core: &RuntimeCore,
    conn: &NodeConnInput,
    content: &str,
    reload: Option<bool>,
    restart: Option<bool>,
) -> CoreResult<Value> {
    let parsed_toml = parse_toml(content)?;
    let parsed = toml_to_json(&parsed_toml);
    sim_write_delay().await;
    let do_restart = restart.unwrap_or(false);
    let reload_on = reload.unwrap_or(true);
    if do_restart || (reload_on && conn.kind == "frpc") {
        tokio::time::sleep(Duration::from_millis(200)).await;
    }

    let reg = get_demo_registry(core);
    let c = conn.clone();
    let text = content.to_string();
    core.db
        .run(move |db| {
            let mut st = ensure_demo_state_sync(db, &reg, &c)?;
            st.config_toml = text;
            let proxies_val = mget(&parsed, "proxies").and_then(|v| v.as_array()).cloned();
            if c.kind == "frpc" && proxies_val.is_some() {
                let existing_store: Vec<Value> = st.store_proxies.iter().map(|s| store_def_to_runtime_proxy(s, None)).collect();
                let mut file_proxies: Vec<Value> = Vec::new();
                for raw in proxies_val.unwrap_or_default() {
                    if !raw.is_object() || !mget(&raw, "name").map(js_truthy).unwrap_or(false) {
                        continue;
                    }
                    let type_str = mget(&raw, "type").filter(|v| js_truthy(v)).map(js_string).unwrap_or_else(|| "tcp".to_string());
                    let mut def_in = raw.as_object().cloned().unwrap_or_default();
                    def_in.insert("name".to_string(), mget(&raw, "name").cloned().unwrap_or(Value::Null));
                    def_in.insert("type".to_string(), json!(type_str));
                    let st_val = if mget(&raw, "enabled").and_then(|v| v.as_bool()) == Some(false) {
                        "disabled"
                    } else {
                        "running"
                    };
                    let mut item = proxy_dto_from_definition_with_extra(
                        &Value::Object(def_in),
                        Some(&json!({ "source": "file", "status": st_val })),
                    );
                    if let Some(m) = item.as_object_mut() {
                        m.insert("raw".to_string(), raw.clone());
                    }
                    file_proxies.push(item);
                }
                let store_names: Vec<String> = existing_store.iter().map(|p| str_or_empty(mget(p, "name"))).collect();
                let mut next_proxies: Vec<Value> = file_proxies
                    .into_iter()
                    .filter(|p| !store_names.contains(&str_or_empty(mget(p, "name"))))
                    .collect();
                next_proxies.extend(existing_store);
                st.proxies = next_proxies;
            } else if c.kind == "frps" {
                if let Some(bp) = mget(&parsed, "bindPort").filter(|v| v.is_number()) {
                    st.bind_port = js_to_number(bp) as i64;
                    if let Some(vh) = mget(&parsed, "vhostHTTPPort").filter(|v| v.is_number()) {
                        st.vhost_http_port = js_to_number(vh) as i64;
                    }
                    if let Some(vs) = mget(&parsed, "vhostHTTPSPort").filter(|v| v.is_number()) {
                        st.vhost_https_port = js_to_number(vs) as i64;
                    }
                }
            }
            reg.put_state(&c.id, st);
            persist_demo_state_cache_sync(db, &reg, &c.id)
        })
        .await?;
    Ok(Value::Null)
}

pub async fn write_demo_config(core: &RuntimeCore, conn: &NodeConnInput, content: &str) -> CoreResult<Value> {
    write_demo_config_opts(core, conn, content, None, None).await
}

pub async fn run_demo_action(
    core: &RuntimeCore,
    conn: &NodeConnInput,
    action: &str,
    _params: &Value,
) -> CoreResult<Value> {
    let st = ensure_demo_state(core, conn).await?;
    sim_write_delay().await;
    match action {
        "reload" => {
            if conn.kind == "frpc" {
                let cur_toml = get_demo_registry(core).get_state(&conn.id).map(|s| s.config_toml).unwrap_or(st.config_toml);
                write_demo_config_opts(core, conn, &cur_toml, Some(false), None).await?;
            }
            Ok(json!({ "ok": true, "message": "演示节点配置热加载成功（模拟）" }))
        }
        "stop" => Ok(json!({ "ok": true, "message": "演示 frpc 已执行优雅停止（模拟）" })),
        "restart" => Ok(json!({ "ok": true, "message": "演示节点系统服务重启成功（模拟）" })),
        "clearOffline" => {
            let reg = get_demo_registry(core);
            let c = conn.clone();
            let (msg, cleared) = core
                .db
                .run(move |db| {
                    let mut cur = ensure_demo_state_sync(db, &reg, &c)?;
                    cur.cleared_offline = true;
                    let before = cur.proxies.len();
                    cur.proxies.retain(|p| mget(p, "status").and_then(|s| s.as_str()) != Some("offline"));
                    let after = cur.proxies.len();
                    let cleared = before.saturating_sub(after) as i64;
                    reg.put_state(&c.id, cur);
                    persist_demo_state_cache_sync(db, &reg, &c.id)?;
                    Ok((format!("已清理 {cleared} 个离线代理（模拟）"), cleared))
                })
                .await?;
            Ok(json!({ "ok": true, "message": msg, "output": { "cleared": cleared } }))
        }
        other => Ok(json!({ "ok": false, "message": format!("不支持的操作：{other}") })),
    }
}

pub async fn upgrade_demo_node(core: &RuntimeCore, conn: &NodeConnInput, version: &str) -> CoreResult<Value> {
    let st = ensure_demo_state(core, conn).await?;
    sim_write_delay().await;
    if st.offline {
        return Ok(json!({ "ok": false, "message": "演示节点处于离线状态，无法执行远程升级" }));
    }
    let reg = get_demo_registry(core);
    let c = conn.clone();
    let target = version.to_string();
    core.db
        .run(move |db| {
            let mut cur = ensure_demo_state_sync(db, &reg, &c)?;
            cur.version = target;
            reg.put_state(&c.id, cur);
            persist_demo_state_cache_sync(db, &reg, &c.id)
        })
        .await?;
    let prev_ver = st.version;
    Ok(json!({
        "ok": true,
        "message": format!("演示节点 {} 已从 {} 升级到 {}（模拟）", conn.kind, prev_ver, version),
        "output": {
            "simulated": true,
            "kind": conn.kind,
            "previousVersion": prev_ver,
            "version": version,
            "binaryPath": format!("/usr/local/bin/{}", conn.kind),
            "backupPath": format!("/usr/local/bin/{}.bak-demo", conn.kind),
            "serviceName": if conn.service_name.is_empty() { &conn.kind } else { &conn.service_name },
            "restarted": true,
        },
    }))
}
