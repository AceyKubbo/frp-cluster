//! FRP v1/v2 native management HTTP adapter.
//!
//! Rust port of `server/frp/adapter.ts`.
//!
//! Conventions:
//! - Pure normalizers / validators operate on `serde_json::Value` and return `serde_json::Value`
//!   objects whose keys match the TS `ProxyDto` / `VisitorDto` / `ClientInfoDto` JSON keys
//!   (`name`, `type`, `status`, `localAddr`, `remoteAddr`, `localIP`, `localPort`, `remotePort`,
//!   `customDomains`, `subdomain`, `multiplexer`, `secretKey`, `allowUsers`, `enabled`, `plugin`,
//!   `clientId`, `user`, `lastStartTime`, `lastCloseTime`, `err`, `source`, `raw`, `config`, etc.).
//! - Async HTTP functions come in pairs:
//!   - `<snake_name>(conn: &NodeConnInput, ...)` uses a shared process-wide `FrpHttpClient` pool.
//!   - `<snake_name>_with_client(client: &FrpHttpClient, conn: &NodeConnInput, ...)` reuses the
//!     caller-supplied client pool.
//! - `conn.kind` (`"frps"` vs `"frpc"`) and `conn.ssh_enabled` are read from `NodeConnInput`,
//!   matching TS `NodeConnInput`. `FrpHttpTarget::from_conn(conn)` builds the HTTP target
//!   (endpoint, username, password, `tls_skip_verify`, `timeout_ms`).
//!
//! TS export -> Rust export mapping:
//! - `isProxyOnlineStatus`         -> `is_proxy_online_status(status: &str) -> bool`
//! - `normalizeFrpsProxy`          -> `normalize_frps_proxy(item: &Value, default_type: &str) -> Value`
//! - `normalizeFrpcProxy`          -> `normalize_frpc_proxy(item: &Value, default_type: &str) -> Value`
//! - `normalizeClient`             -> `normalize_client(item: &Value) -> Value`
//! - `buildFrpsCapabilities`       -> `build_frps_capabilities(conn: &NodeConnInput) -> NodeCapabilities`
//! - `buildFrpcCapabilities`       -> `build_frpc_capabilities(conn: &NodeConnInput, store: bool, store_visitor: bool) -> NodeCapabilities`
//! - `collectFrpsHttp`             -> `collect_frps_http(conn: &NodeConnInput) -> CoreResult<FrpRuntimeData>` (+ `_with_client`)
//! - `collectFrpcHttp`             -> `collect_frpc_http(conn: &NodeConnInput) -> CoreResult<FrpRuntimeData>` (+ `_with_client`)
//! - `testNodeHttp`                -> `test_node_http(conn: &NodeConnInput) -> NodeTestResult` (+ `_with_client`; never errors, `ok=false` on failure like TS)
//! - `assertValidStoreProxy`       -> `assert_valid_store_proxy(proxy: &Value, require_type: Option<bool>) -> CoreResult<Value>`
//! - `getStoreProxiesHttp`         -> `get_store_proxies_http(conn: &NodeConnInput) -> CoreResult<StoreProxiesResult>` (+ `_with_client`)
//! - `createStoreProxyHttp`        -> `create_store_proxy_http(conn: &NodeConnInput, proxy: &Value) -> CoreResult<Value>` (+ `_with_client`)
//! - `updateStoreProxyHttp`        -> `update_store_proxy_http(conn: &NodeConnInput, name: &str, proxy: &Value) -> CoreResult<Value>` (+ `_with_client`)
//! - `deleteStoreProxyHttp`        -> `delete_store_proxy_http(conn: &NodeConnInput, name: &str) -> CoreResult<()>` (+ `_with_client`)
//! - `getStoreVisitorsHttp`        -> `get_store_visitors_http(conn: &NodeConnInput) -> CoreResult<StoreVisitorsResult>` (+ `_with_client`)
//! - `createStoreVisitorHttp`      -> `create_store_visitor_http(conn: &NodeConnInput, visitor: &Value) -> CoreResult<Value>` (+ `_with_client`)
//! - `updateStoreVisitorHttp`      -> `update_store_visitor_http(conn: &NodeConnInput, name: &str, visitor: &Value) -> CoreResult<Value>` (+ `_with_client`)
//! - `deleteStoreVisitorHttp`      -> `delete_store_visitor_http(conn: &NodeConnInput, name: &str) -> CoreResult<()>` (+ `_with_client`)
//! - `readConfigHttp`              -> `read_config_http(conn: &NodeConnInput) -> CoreResult<String>` (+ `_with_client`)
//! - `writeConfigHttp`             -> `write_config_http(conn: &NodeConnInput, content: &str) -> CoreResult<()>` (+ `_with_client`)
//! - `reloadFrpcHttp`              -> `reload_frpc_http(conn: &NodeConnInput, strict_config: bool) -> CoreResult<Value>` (+ `_with_client`)
//! - `stopFrpcHttp`                -> `stop_frpc_http(conn: &NodeConnInput) -> CoreResult<Value>` (+ `_with_client`)
//! - `clearOfflineHttp`            -> `clear_offline_http(conn: &NodeConnInput) -> CoreResult<Value>` (+ `_with_client`)
//!
//! Additional exported pure helper: `normalize_server_info(raw: &Value) -> Value` (internal in TS).

use std::collections::HashSet;
use std::sync::OnceLock;

use chrono::{SecondsFormat, TimeZone, Utc};
use futures::future::join_all;
use percent_encoding::{utf8_percent_encode, AsciiSet, CONTROLS};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Number, Value};

use crate::db::NodeConnInput;
use crate::error::{CoreError, CoreResult};
use crate::frp::definitions::{
    build_proxy_definition, build_visitor_definition, extract_proxy_flat, is_proxy_type,
    normalize_visitor_dto, proxy_dto_from_definition_with_extra, to_str_list,
    validate_proxy_definition_opts, validate_visitor_definition, validate_visitor_definition_opts,
    PROXY_TYPES,
};
use crate::frp::http_client::{pick, FrpHttpClient, FrpHttpTarget, FrpRequestOptions};
use crate::frp::toml::{parse_toml, toml_to_json};
use crate::jsutil::{js_string, js_to_number, js_truthy, now_ms, str_or_empty, to_number};
use crate::model::{NodeCapabilities, NodeSummary};

// JS encodeURIComponent leaves A-Z a-z 0-9 - _ . ! ~ * ' ( ) unescaped.
const URI_COMPONENT_SET: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'$')
    .add(b'%')
    .add(b'&')
    .add(b'+')
    .add(b',')
    .add(b'/')
    .add(b':')
    .add(b';')
    .add(b'<')
    .add(b'=')
    .add(b'>')
    .add(b'?')
    .add(b'@')
    .add(b'[')
    .add(b'\\')
    .add(b']')
    .add(b'^')
    .add(b'`')
    .add(b'{')
    .add(b'|')
    .add(b'}');

fn encode_uri_component(s: &str) -> String {
    utf8_percent_encode(s, URI_COMPONENT_SET).to_string()
}

fn default_client() -> &'static FrpHttpClient {
    static CELL: OnceLock<FrpHttpClient> = OnceLock::new();
    CELL.get_or_init(|| FrpHttpClient::new().expect("FrpHttpClient initialization failed"))
}

/// Target HTTP options for one logical request (`FrpRequestOptions` in TS).
fn req_opts(method: &str, body: Option<Value>, content_type: Option<&str>) -> FrpRequestOptions {
    FrpRequestOptions {
        method: if method.eq_ignore_ascii_case("GET") {
            None
        } else {
            Some(method.to_string())
        },
        body,
        content_type: content_type.map(str::to_string),
        timeout_ms: None,
        cancel: None,
    }
}

fn num_val(n: f64) -> Value {
    if !n.is_finite() {
        return Value::Null;
    }
    if n.fract() == 0.0 {
        if n >= 0.0 && n <= u64::MAX as f64 {
            return Value::Number(Number::from(n as u64));
        }
        if n >= i64::MIN as f64 && n <= i64::MAX as f64 {
            return Value::Number(Number::from(n as i64));
        }
    }
    Number::from_f64(n).map(Value::Number).unwrap_or(Value::Null)
}

fn mget<'a>(obj: &'a Value, key: &str) -> Option<&'a Value> {
    obj.as_object().and_then(|m| m.get(key))
}

fn is_plain_obj(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::Object(_)))
}

/// JS `x && typeof x === 'object'` (plain objects and arrays, not null).
fn is_nonnull_object(v: &Value) -> bool {
    v.is_object() || v.is_array()
}

fn truthy_str(v: Option<&Value>) -> Option<String> {
    v.filter(|x| js_truthy(x)).map(js_string)
}

/// JS `String(obj[key])` where a missing property is `undefined` -> `"undefined"`.
fn js_string_prop(obj: &Value, key: &str) -> String {
    match mget(obj, key) {
        Some(v) => js_string(v),
        None => "undefined".to_string(),
    }
}

fn str_list_value(list: Vec<String>) -> Value {
    Value::Array(list.into_iter().map(Value::String).collect())
}

fn js_object_keys(v: &Value) -> Vec<String> {
    match v {
        Value::Object(m) => m.keys().cloned().collect(),
        Value::Array(arr) => (0..arr.len()).map(|i| i.to_string()).collect(),
        _ => Vec::new(),
    }
}

fn js_object_values<'a>(v: &'a Value) -> Vec<&'a Value> {
    match v {
        Value::Object(m) => m.values().collect(),
        Value::Array(arr) => arr.iter().collect(),
        _ => Vec::new(),
    }
}

fn extract_array<'a>(res: &'a Value, keys: &[&str]) -> Option<&'a Vec<Value>> {
    if let Some(arr) = res.as_array() {
        return Some(arr);
    }
    if let Some(obj) = res.as_object() {
        for k in keys {
            if let Some(Value::Array(arr)) = obj.get(*k) {
                return Some(arr);
            }
        }
    }
    None
}

fn get_map_mut(v: &mut Value) -> &mut Map<String, Value> {
    if !v.is_object() {
        *v = Value::Object(Map::new());
    }
    v.as_object_mut().expect("just ensured object")
}

/// ISO-8601 UTC string like `new Date(epochSec * 1000).toISOString()`.
fn epoch_sec_to_iso(sec: f64) -> Option<String> {
    if !sec.is_finite() {
        return None;
    }
    let ms = (sec * 1000.0).round();
    if !ms.is_finite() || ms < i64::MIN as f64 || ms > i64::MAX as f64 {
        return None;
    }
    Utc.timestamp_millis_opt(ms as i64)
        .single()
        .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

pub fn is_proxy_online_status(status: &str) -> bool {
    matches!(status.to_lowercase().as_str(), "online" | "running" | "success")
}

fn parse_addr_parts(addr: &str) -> (Option<String>, Option<f64>) {
    if addr.is_empty() {
        return (None, None);
    }
    let Some(idx) = addr.rfind(':') else {
        return (None, None);
    };
    let raw_host = &addr[..idx];
    let without_open = raw_host.strip_prefix('[').unwrap_or(raw_host);
    let host = without_open.strip_suffix(']').unwrap_or(without_open).to_string();
    let port_num = js_to_number(&Value::String(addr[idx + 1..].to_string()));
    let port = if port_num.is_finite() && port_num.fract() == 0.0 && port_num > 0.0 {
        Some(port_num)
    } else {
        None
    };
    (if host.is_empty() { None } else { Some(host) }, port)
}

fn sub_conf_for(raw_conf: &Value, type_str: &str, item: &Value) -> Map<String, Value> {
    let mut merged: Map<String, Value> = match raw_conf {
        Value::Object(m) => m.clone(),
        Value::Array(arr) => arr
            .iter()
            .enumerate()
            .map(|(i, v)| (i.to_string(), v.clone()))
            .collect(),
        _ => Map::new(),
    };
    if let Some(sub) = mget(raw_conf, type_str).filter(|v| is_plain_obj(Some(v))) {
        if let Some(sub_map) = sub.as_object() {
            for (k, v) in sub_map {
                merged.insert(k.clone(), v.clone());
            }
        }
    }
    for k in [
        "localIP",
        "local_ip",
        "localPort",
        "local_port",
        "remotePort",
        "remote_port",
        "customDomains",
        "custom_domains",
        "subdomain",
        "plugin",
        "multiplexer",
        "secretKey",
        "secret_key",
        "sk",
        "allowUsers",
        "allow_users",
    ] {
        if !merged.contains_key(k) {
            if let Some(iv) = mget(item, k) {
                merged.insert(k.to_string(), iv.clone());
            }
        }
    }
    merged
}

/// TS `normalizeFrpsProxy(item, defaultType = '')` (`default_type` pass `""` for none).
pub fn normalize_frps_proxy(item: &Value, default_type: &str) -> Value {
    let empty = json!({});
    let obj = if item.is_object() || item.is_array() {
        item
    } else {
        &empty
    };
    let spec = mget(obj, "spec").filter(|v| is_plain_obj(Some(v)));
    let status_obj = mget(obj, "status").filter(|v| is_plain_obj(Some(v)));

    let type_str = truthy_str(pick(obj, &["type"]))
        .or_else(|| truthy_str(spec.and_then(|s| mget(s, "type"))))
        .unwrap_or_else(|| default_type.to_string());

    let raw_conf: Value = if let Some(c) = mget(obj, "conf").filter(|v| js_truthy(v) && is_nonnull_object(v)) {
        c.clone()
    } else if let Some(c) = mget(obj, "config").filter(|v| js_truthy(v) && is_nonnull_object(v)) {
        c.clone()
    } else if let Some(sp) = spec {
        sp.clone()
    } else {
        json!({})
    };
    let conf = Value::Object(sub_conf_for(&raw_conf, &type_str, obj));

    let name = truthy_str(pick(obj, &["name"]))
        .or_else(|| truthy_str(mget(&conf, "name")))
        .unwrap_or_default();

    let status = if let Some(st) = status_obj {
        truthy_str(pick(st, &["phase", "state"])).unwrap_or_default()
    } else {
        truthy_str(pick(obj, &["status"])).unwrap_or_default()
    };

    let local_ip = pick(&conf, &["localIP", "local_ip"]);
    let local_port = match pick(&conf, &["localPort", "local_port"]) {
        Some(raw) => {
            let n = to_number(Some(raw), 0.0);
            if n != 0.0 && n.is_finite() {
                Some(n)
            } else {
                None
            }
        }
        None => None,
    };
    let remote_port = match pick(&conf, &["remotePort", "remote_port"]) {
        Some(raw) => {
            let n = to_number(Some(raw), 0.0);
            if n != 0.0 && n.is_finite() {
                Some(n)
            } else {
                None
            }
        }
        None => None,
    };

    let local_addr_first = str_or_empty(pick(obj, &["localAddr", "local_addr"]));
    let local_addr = if !local_addr_first.is_empty() {
        local_addr_first
    } else if local_ip.map(js_truthy).unwrap_or(false) || local_port.is_some() {
        let lip = local_ip
            .filter(|v| js_truthy(v))
            .map(js_string)
            .unwrap_or_default();
        let lp = local_port.map(|n| js_string(&num_val(n))).unwrap_or_default();
        format!("{lip}:{lp}")
    } else {
        String::new()
    };
    let remote_addr_first = str_or_empty(pick(obj, &["remoteAddr", "remote_addr"]));
    let remote_addr = if !remote_addr_first.is_empty() {
        remote_addr_first
    } else if let Some(rp) = remote_port {
        format!(":{}", js_string(&num_val(rp)))
    } else {
        String::new()
    };

    let metrics_src = status_obj.unwrap_or(obj);
    let final_status = if !status.is_empty() {
        status
    } else if raw_conf.as_object().map(|m| !m.is_empty()).unwrap_or(false) {
        "online".to_string()
    } else {
        "unknown".to_string()
    };

    let mut p = Map::new();
    p.insert("name".to_string(), Value::String(name.clone()));
    p.insert("type".to_string(), Value::String(type_str.clone()));
    p.insert("status".to_string(), Value::String(final_status));
    p.insert("localAddr".to_string(), Value::String(local_addr));
    p.insert("remoteAddr".to_string(), Value::String(remote_addr));
    p.insert(
        "curConns".to_string(),
        num_val(to_number(pick(metrics_src, &["curConns", "cur_conns"]), 0.0)),
    );
    p.insert(
        "todayTrafficIn".to_string(),
        num_val(to_number(
            pick(metrics_src, &["todayTrafficIn", "today_traffic_in"]),
            0.0,
        )),
    );
    p.insert(
        "todayTrafficOut".to_string(),
        num_val(to_number(
            pick(metrics_src, &["todayTrafficOut", "today_traffic_out"]),
            0.0,
        )),
    );
    p.insert("raw".to_string(), obj.clone());

    if let Some(lip) = local_ip {
        p.insert("localIP".to_string(), Value::String(js_string(lip)));
    }
    if let Some(lp) = local_port {
        p.insert("localPort".to_string(), num_val(lp));
    }
    if let Some(rp) = remote_port {
        p.insert("remotePort".to_string(), num_val(rp));
    }
    if let Some(domains) = to_str_list(pick(&conf, &["customDomains", "custom_domains"])) {
        p.insert("customDomains".to_string(), str_list_value(domains));
    }
    if let Some(sub) = pick(&conf, &["subdomain"]).filter(|v| js_truthy(v)) {
        p.insert("subdomain".to_string(), Value::String(js_string(sub)));
    }
    if let Some(mux) = pick(&conf, &["multiplexer"]).filter(|v| js_truthy(v)) {
        p.insert("multiplexer".to_string(), Value::String(js_string(mux)));
    }
    if let Some(sk) = pick(&conf, &["secretKey", "secret_key", "sk"]) {
        let is_empty_str = matches!(sk, Value::String(s) if s.is_empty());
        if !is_empty_str {
            p.insert("secretKey".to_string(), Value::String(js_string(sk)));
        }
    }
    if let Some(allow) = to_str_list(pick(&conf, &["allowUsers", "allow_users"])) {
        p.insert("allowUsers".to_string(), str_list_value(allow));
    }
    if let Some(en) = mget(&conf, "enabled").and_then(|v| v.as_bool()) {
        p.insert("enabled".to_string(), Value::Bool(en));
    }

    let plugin = pick(&conf, &["plugin"])
        .filter(|v| js_truthy(v))
        .or_else(|| pick(obj, &["plugin"]).filter(|v| js_truthy(v)));
    if let Some(pl) = plugin {
        let pl_str = match mget(pl, "type").filter(|v| js_truthy(v)) {
            Some(pt) => js_string(pt),
            None => js_string(pl),
        };
        p.insert("plugin".to_string(), Value::String(pl_str));
    }
    if let Some(cid) = pick(obj, &["clientId", "clientID", "client_id"]) {
        let is_empty_str = matches!(cid, Value::String(s) if s.is_empty());
        if !is_empty_str {
            p.insert("clientId".to_string(), Value::String(js_string(cid)));
        }
    }
    if let Some(user) = pick(obj, &["user"]).filter(|v| js_truthy(v)) {
        p.insert("user".to_string(), Value::String(js_string(user)));
    }

    let last_start = pick(obj, &["lastStartTime", "last_start_time"]);
    if let Some(ls) = last_start.filter(|v| !(v.is_string() && v.as_str() == Some(""))) {
        p.insert("lastStartTime".to_string(), Value::String(js_string(ls)));
    } else if let Some(st) = status_obj {
        let at = to_number(mget(st, "lastStartAt"), 0.0);
        if at > 0.0 {
            if let Some(iso) = epoch_sec_to_iso(at) {
                p.insert("lastStartTime".to_string(), Value::String(iso));
            }
        }
    }

    let last_close = pick(obj, &["lastCloseTime", "last_close_time"]);
    if let Some(lc) = last_close.filter(|v| !(v.is_string() && v.as_str() == Some(""))) {
        p.insert("lastCloseTime".to_string(), Value::String(js_string(lc)));
    } else if let Some(st) = status_obj {
        let at = to_number(mget(st, "lastCloseAt"), 0.0);
        if at > 0.0 {
            if let Some(iso) = epoch_sec_to_iso(at) {
                p.insert("lastCloseTime".to_string(), Value::String(iso));
            }
        }
    }

    if let Some(err) = pick(obj, &["err", "error"]).filter(|v| js_truthy(v)) {
        p.insert("err".to_string(), Value::String(js_string(err)));
    }
    p.insert(
        "source".to_string(),
        Value::String(truthy_str(pick(obj, &["source"])).unwrap_or_else(|| "server".to_string())),
    );

    if is_proxy_type(&type_str) {
        let mut def_in = Map::new();
        def_in.insert("name".to_string(), Value::String(name));
        def_in.insert("type".to_string(), Value::String(type_str));
        if let Some(cm) = conf.as_object() {
            for (k, v) in cm {
                def_in.insert(k.clone(), v.clone());
            }
        }
        p.insert(
            "config".to_string(),
            build_proxy_definition(&Value::Object(def_in), None, None),
        );
    }

    Value::Object(p)
}

/// TS `normalizeFrpcProxy(item, defaultType = '')` (`default_type` pass `""` for none).
pub fn normalize_frpc_proxy(item: &Value, default_type: &str) -> Value {
    let empty = json!({});
    let obj = if item.is_object() || item.is_array() {
        item
    } else {
        &empty
    };
    let type_str = truthy_str(pick(obj, &["type"])).unwrap_or_else(|| default_type.to_string());
    let local_addr = str_or_empty(pick(obj, &["localAddr", "local_addr"]));
    let remote_addr = str_or_empty(pick(obj, &["remoteAddr", "remote_addr"]));
    let (lp_host, lp_port) = parse_addr_parts(&local_addr);
    let (_, rp_port) = parse_addr_parts(&remote_addr);
    let status = str_or_empty(pick(obj, &["status"]));
    let err = pick(obj, &["err", "error"]);

    let mut p = Map::new();
    p.insert(
        "name".to_string(),
        Value::String(str_or_empty(pick(obj, &["name"]))),
    );
    p.insert("type".to_string(), Value::String(type_str.clone()));
    p.insert("status".to_string(), Value::String(status));
    p.insert("localAddr".to_string(), Value::String(local_addr.clone()));
    p.insert("remoteAddr".to_string(), Value::String(remote_addr.clone()));
    p.insert(
        "curConns".to_string(),
        num_val(to_number(pick(obj, &["curConns", "cur_conns"]), 0.0)),
    );
    p.insert(
        "todayTrafficIn".to_string(),
        num_val(to_number(
            pick(obj, &["todayTrafficIn", "today_traffic_in"]),
            0.0,
        )),
    );
    p.insert(
        "todayTrafficOut".to_string(),
        num_val(to_number(
            pick(obj, &["todayTrafficOut", "today_traffic_out"]),
            0.0,
        )),
    );
    p.insert(
        "source".to_string(),
        Value::String(
            truthy_str(pick(obj, &["source"]))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "file".to_string()),
        ),
    );
    p.insert("raw".to_string(), obj.clone());

    if let Some(h) = lp_host {
        p.insert("localIP".to_string(), Value::String(h));
    }
    if let Some(lp) = lp_port {
        p.insert("localPort".to_string(), num_val(lp));
    }
    if let Some(rp) = rp_port {
        if type_str == "tcp" || type_str == "udp" {
            p.insert("remotePort".to_string(), num_val(rp));
        }
    }
    if let Some(plugin) = pick(obj, &["plugin"]).filter(|v| js_truthy(v)) {
        let pl_str = match mget(plugin, "type").filter(|v| js_truthy(v)) {
            Some(pt) => js_string(pt),
            None => js_string(plugin),
        };
        p.insert("plugin".to_string(), Value::String(pl_str));
    }
    if let Some(e) = err.filter(|v| js_truthy(v)) {
        p.insert("err".to_string(), Value::String(js_string(e)));
    }

    let extra_flat = extract_proxy_flat(obj, Some(&type_str));
    if let Some(domains) = mget(&extra_flat, "customDomains").filter(|v| js_truthy(v)) {
        p.insert("customDomains".to_string(), domains.clone());
    } else if !remote_addr.is_empty()
        && rp_port.is_none()
        && remote_addr.contains('.')
        && (type_str == "http" || type_str == "https")
    {
        let domain = remote_addr.split(':').next().unwrap_or("").to_string();
        p.insert("customDomains".to_string(), json!([domain]));
    }
    if let Some(sd) = mget(&extra_flat, "subdomain").filter(|v| js_truthy(v)) {
        p.insert("subdomain".to_string(), sd.clone());
    }
    if let Some(sk) = mget(&extra_flat, "secretKey") {
        p.insert("secretKey".to_string(), sk.clone());
    }
    if let Some(au) = mget(&extra_flat, "allowUsers").filter(|v| js_truthy(v)) {
        p.insert("allowUsers".to_string(), au.clone());
    }
    if let Some(mux) = mget(&extra_flat, "multiplexer").filter(|v| js_truthy(v)) {
        p.insert("multiplexer".to_string(), mux.clone());
    }

    Value::Object(p)
}

/// TS `normalizeClient(item)`.
pub fn normalize_client(item: &Value) -> Value {
    let empty = json!({});
    let obj = if item.is_object() || item.is_array() {
        item
    } else {
        &empty
    };
    let client_id = str_or_empty(pick(obj, &["clientID", "clientId", "client_id"]));
    let user = str_or_empty(pick(obj, &["user"]));
    let hostname = str_or_empty(pick(obj, &["hostname"]));
    let run_id = str_or_empty(pick(obj, &["runID", "runId", "run_id"]));
    let client_ip = str_or_empty(pick(obj, &["clientIP", "clientIp", "ip"]));
    let online_raw = pick(obj, &["online"]);
    let online = match online_raw.and_then(|v| v.as_bool()) {
        Some(b) => b,
        None => {
            let st = truthy_str(mget(obj, "status")).unwrap_or_else(|| "online".to_string());
            st != "offline"
        }
    };
    let key = truthy_str(pick(obj, &["key"]))
        .or_else(|| (!client_id.is_empty()).then(|| client_id.clone()))
        .or_else(|| (!hostname.is_empty()).then(|| hostname.clone()))
        .or_else(|| (!user.is_empty()).then(|| user.clone()))
        .or_else(|| (!run_id.is_empty()).then(|| run_id.clone()))
        .unwrap_or_else(|| "client".to_string());

    let mut c = Map::new();
    c.insert("key".to_string(), Value::String(key));
    c.insert("clientID".to_string(), Value::String(client_id));
    c.insert("user".to_string(), Value::String(user));
    c.insert("runID".to_string(), Value::String(run_id));
    c.insert("hostname".to_string(), Value::String(hostname));
    c.insert("clientIP".to_string(), Value::String(client_ip));
    c.insert("version".to_string(), Value::String(str_or_empty(pick(obj, &["version"]))));
    c.insert(
        "wireProtocol".to_string(),
        Value::String(truthy_str(pick(obj, &["wireProtocol", "wire_protocol"])).unwrap_or_else(|| "tcp".to_string())),
    );
    c.insert("online".to_string(), Value::Bool(online));

    for (field, keys) in [
        ("firstConnectedAt", &["firstConnectedAt", "first_connected_at"][..]),
        ("lastConnectedAt", &["lastConnectedAt", "last_connected_at"][..]),
        ("disconnectedAt", &["disconnectedAt", "disconnected_at"][..]),
    ] {
        if let Some(v) = pick(obj, keys).filter(|v| !(v.is_string() && v.as_str() == Some(""))) {
            let n = js_to_number(v);
            if n.is_finite() {
                c.insert(field.to_string(), num_val(n));
            }
        }
    }
    Value::Object(c)
}

pub fn build_frps_capabilities(conn: &NodeConnInput) -> NodeCapabilities {
    let ssh = conn.ssh_enabled;
    NodeCapabilities {
        api: true,
        store: false,
        store_visitor: Some(false),
        ssh,
        config_read: ssh,
        config_write: ssh,
        restart: ssh,
        clear_offline: true,
    }
}

pub fn build_frpc_capabilities(conn: &NodeConnInput, store: bool, store_visitor: bool) -> NodeCapabilities {
    let ssh = conn.ssh_enabled;
    NodeCapabilities {
        api: true,
        store,
        store_visitor: Some(store && store_visitor),
        ssh,
        config_read: true,
        config_write: true,
        restart: ssh,
        clear_offline: false,
    }
}

/// TS `normalizeServerInfo(raw)` (internal in TS, exported for tests/consumers).
pub fn normalize_server_info(raw: &Value) -> Value {
    let mut out: Map<String, Value> = raw.as_object().cloned().unwrap_or_default();
    let num_fields: [(&str, &[&str]); 8] = [
        ("bindPort", &["bindPort", "bind_port"]),
        ("vhostHTTPPort", &["vhostHTTPPort", "vhost_http_port"]),
        ("vhostHTTPSPort", &["vhostHTTPSPort", "vhost_https_port"]),
        ("curConns", &["curConns", "cur_conns"]),
        ("clientCounts", &["clientCounts", "client_counts"]),
        ("totalTrafficIn", &["totalTrafficIn", "total_traffic_in"]),
        ("totalTrafficOut", &["totalTrafficOut", "total_traffic_out"]),
        ("maxPoolCount", &["maxPoolCount", "max_pool_count"]),
    ];
    for (camel, keys) in num_fields {
        out.insert(camel.to_string(), num_val(to_number(pick(raw, keys), 0.0)));
    }
    out.insert(
        "bindAddr".to_string(),
        pick(raw, &["bindAddr", "bind_addr"])
            .filter(|v| js_truthy(v))
            .cloned()
            .unwrap_or_else(|| Value::String(String::new())),
    );
    out.insert(
        "version".to_string(),
        Value::String(str_or_empty(pick(raw, &["version"]))),
    );
    out.insert(
        "proxyTypeCount".to_string(),
        pick(raw, &["proxyTypeCount", "proxy_type_count"])
            .filter(|v| js_truthy(v))
            .cloned()
            .unwrap_or_else(|| json!({})),
    );
    Value::Object(out)
}

/// Internal in TS (`applyProxyDefinitionToRuntime`): apply store definition onto runtime DTO.
fn apply_proxy_definition_to_runtime(p: &mut Value, def: &Value, source: &str) {
    let built = build_proxy_definition(def, None, None);
    let p_type = str_or_empty(mget(p, "type"));
    let fallback_key = {
        let bt = str_or_empty(mget(&built, "type"));
        if !bt.is_empty() {
            bt
        } else if !p_type.is_empty() {
            p_type.clone()
        } else {
            "tcp".to_string()
        }
    };
    let sub = mget(&built, &p_type)
        .filter(|v| v.is_object())
        .cloned()
        .or_else(|| mget(&built, &fallback_key).filter(|v| js_truthy(v)).cloned())
        .unwrap_or_else(|| json!({}));

    {
        let m = get_map_mut(p);
        m.insert("source".to_string(), Value::String(source.to_string()));
        m.insert("raw".to_string(), def.clone());
        m.insert("config".to_string(), built);
    }

    if let Some(lip) = mget(&sub, "localIP") {
        let lip_s = js_string(lip);
        let lp_s = mget(&sub, "localPort")
            .filter(|v| !v.is_null())
            .or_else(|| mget(p, "localPort").filter(|v| !v.is_null()))
            .map(js_string)
            .unwrap_or_default();
        let m = get_map_mut(p);
        m.insert("localIP".to_string(), Value::String(lip_s.clone()));
        m.insert("localAddr".to_string(), Value::String(format!("{lip_s}:{lp_s}")));
    }
    let lp_n = to_number(mget(&sub, "localPort"), 0.0);
    if mget(&sub, "localPort").is_some() && lp_n > 0.0 {
        let m = get_map_mut(p);
        m.insert("localPort".to_string(), num_val(lp_n));
        let lip = m
            .get("localIP")
            .filter(|v| js_truthy(v))
            .map(js_string)
            .unwrap_or_else(|| "127.0.0.1".to_string());
        m.insert("localAddr".to_string(), Value::String(format!("{lip}:{}", js_string(&num_val(lp_n)))));
    }
    let rp_n = to_number(mget(&sub, "remotePort"), 0.0);
    if mget(&sub, "remotePort").is_some() && rp_n > 0.0 {
        let m = get_map_mut(p);
        m.insert("remotePort".to_string(), num_val(rp_n));
        m.insert("remoteAddr".to_string(), Value::String(format!(":{}", js_string(&num_val(rp_n)))));
    }
    if let Some(domains) = to_str_list(mget(&sub, "customDomains")) {
        let joined = domains.join(",");
        let m = get_map_mut(p);
        m.insert("customDomains".to_string(), str_list_value(domains));
        m.insert("remoteAddr".to_string(), Value::String(joined));
    }
    if let Some(sd) = mget(&sub, "subdomain").filter(|v| js_truthy(v)) {
        get_map_mut(p).insert("subdomain".to_string(), Value::String(js_string(sd)));
    }
    if let Some(mx) = mget(&sub, "multiplexer").filter(|v| js_truthy(v)) {
        get_map_mut(p).insert("multiplexer".to_string(), Value::String(js_string(mx)));
    }
    if let Some(sk) = mget(&sub, "secretKey") {
        get_map_mut(p).insert("secretKey".to_string(), Value::String(js_string(sk)));
    }
    if let Some(au) = mget(&sub, "allowUsers").filter(|v| js_truthy(v)) {
        let list: Vec<Value> = au
            .as_array()
            .map(|arr| arr.iter().map(|x| Value::String(js_string(x))).collect())
            .unwrap_or_default();
        get_map_mut(p).insert("allowUsers".to_string(), Value::Array(list));
    }
    if let Some(en) = mget(&sub, "enabled") {
        get_map_mut(p).insert("enabled".to_string(), Value::Bool(js_truthy(en)));
    }
    if mget(&sub, "enabled").and_then(|v| v.as_bool()) == Some(false) {
        get_map_mut(p).insert("status".to_string(), Value::String("disabled".to_string()));
    }
    if let Some(pl) = mget(&sub, "plugin").filter(|v| is_plain_obj(Some(v))) {
        if let Some(pt) = mget(pl, "type").filter(|v| js_truthy(v)) {
            get_map_mut(p).insert("plugin".to_string(), Value::String(js_string(pt)));
        }
    }
}

fn summary_value(
    cur_conns: f64,
    client_count: f64,
    online_client_count: f64,
    proxy_online: f64,
    proxy_total: f64,
    traffic_in: f64,
    traffic_out: f64,
    today_in: f64,
    today_out: f64,
) -> Value {
    json!({
        "curConns": num_val(cur_conns),
        "clientCount": num_val(client_count),
        "onlineClientCount": num_val(online_client_count),
        "proxyOnline": num_val(proxy_online),
        "proxyTotal": num_val(proxy_total),
        "trafficIn": num_val(traffic_in),
        "trafficOut": num_val(traffic_out),
        "todayTrafficIn": num_val(today_in),
        "todayTrafficOut": num_val(today_out),
        "rateIn": 0,
        "rateOut": 0,
    })
}

/// Approximate `String.prototype.localeCompare` (ICU default: punctuation < alnum, case-insensitive
/// primary with lowercase-first tiebreak) for deterministic Visitor name sorting.
fn locale_like_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    fn weight(c: char) -> (u8, u32) {
        if c.is_alphanumeric() {
            (1, c.to_lowercase().next().unwrap_or(c) as u32)
        } else {
            (0, c as u32)
        }
    }
    let mut ca = a.chars();
    let mut cb = b.chars();
    loop {
        match (ca.next(), cb.next()) {
            (None, None) => break,
            (Some(_), None) => return std::cmp::Ordering::Greater,
            (None, Some(_)) => return std::cmp::Ordering::Less,
            (Some(x), Some(y)) => {
                let ord = weight(x).cmp(&weight(y));
                if ord != std::cmp::Ordering::Equal {
                    return ord;
                }
            }
        }
    }
    // Tiebreak: lowercase before uppercase, then code-point order.
    for (x, y) in a.chars().zip(b.chars()) {
        if x != y {
            let lx = x.to_lowercase().next().unwrap_or(x);
            let ly = y.to_lowercase().next().unwrap_or(y);
            if lx == ly {
                let xu = x.is_uppercase();
                let yu = y.is_uppercase();
                return xu.cmp(&yu); // false (lowercase) < true (uppercase)
            }
            return x.cmp(&y);
        }
    }
    std::cmp::Ordering::Equal
}

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

/// TS `FrpRuntimeData & { summary }`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrpRuntimeData {
    pub ok: bool,
    pub latency_ms: i64,
    pub version: String,
    pub status: String,
    pub server_info: Option<Value>,
    pub proxies: Vec<Value>,
    pub visitors: Vec<Value>,
    pub clients: Vec<Value>,
    pub store_proxies: Vec<Value>,
    pub capabilities: NodeCapabilities,
    pub summary: Value,
}

impl FrpRuntimeData {
    /// Convert `summary` JSON into typed `NodeSummary` (defaults zeroed like `defaultSummary`).
    pub fn summary_typed(&self) -> NodeSummary {
        serde_json::from_value(self.summary.clone()).unwrap_or_default()
    }
}

/// TS `NodeTestResult`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeTestResult {
    pub ok: bool,
    pub latency_ms: Option<i64>,
    pub version: String,
    pub capabilities: Value,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_info_preview: Option<Value>,
}

/// TS `{ enabled: boolean; proxies: Record<string, unknown>[] }`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct StoreProxiesResult {
    pub enabled: bool,
    pub proxies: Vec<Value>,
}

/// TS `{ enabled: boolean; visitors: Record<string, unknown>[] }`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct StoreVisitorsResult {
    pub enabled: bool,
    pub visitors: Vec<Value>,
}

// ---------------------------------------------------------------------------
// Collectors
// ---------------------------------------------------------------------------

pub async fn collect_frps_http(conn: &NodeConnInput) -> CoreResult<FrpRuntimeData> {
    collect_frps_http_with_client(default_client(), conn).await
}

pub async fn collect_frps_http_with_client(
    client: &FrpHttpClient,
    conn: &NodeConnInput,
) -> CoreResult<FrpRuntimeData> {
    let target = FrpHttpTarget::from_conn(conn);
    let t0 = now_ms();
    let raw_info = client.get_json(&target, "/api/serverinfo").await?;
    let latency_ms = (now_ms() - t0).max(1);
    let raw_obj = raw_info.as_object().map(|m| Value::Object(m.clone())).unwrap_or_else(|| json!({}));
    let server_info = normalize_server_info(&raw_obj);

    let mut clients: Vec<Value> = Vec::new();
    if let Ok(c_res) = client.get_json(&target, "/api/clients").await {
        if let Some(arr) = extract_array(&c_res, &["clients", "items", "list"]) {
            clients = arr.iter().map(normalize_client).collect();
        }
    }

    let v2_result: CoreResult<Vec<Value>> = async {
        let page_size = 200usize;
        let mut collected: Vec<Value> = Vec::new();
        let mut page = 1usize;
        while page <= 10 {
            let path = format!("/api/v2/proxies?page={page}&pageSize={page_size}");
            let v2 = client.get_json(&target, &path).await?;
            let arr = extract_array(&v2, &["items", "proxies", "list"])
                .ok_or_else(|| CoreError::internal("v2 proxies 响应无 items 数组"))?;
            for item in arr {
                collected.push(normalize_frps_proxy(item, ""));
            }
            let total = to_number(v2.as_object().and_then(|m| m.get("total")), -1.0);
            if arr.len() < page_size || (total >= 0.0 && (collected.len() as f64) >= total) {
                break;
            }
            page += 1;
        }
        Ok(collected)
    }
    .await;

    let (mut proxies, v2_done) = match v2_result {
        Ok(collected) => (collected, true),
        Err(_) => (Vec::new(), false),
    };

    if !v2_done {
        let type_count = pick(&server_info, &["proxyTypeCount"]).cloned().unwrap_or_else(|| json!({}));
        let mut seen_types: HashSet<String> = HashSet::new();
        let mut types: Vec<String> = Vec::new();
        for t in js_object_keys(&type_count).into_iter().chain(PROXY_TYPES.iter().map(|s| s.to_string())) {
            if seen_types.insert(t.clone()) {
                types.push(t);
            }
        }
        let chunks: Vec<Vec<Value>> = join_all(types.iter().map(|t| {
            let target = &target;
            let client = client;
            async move {
                let path = format!("/api/proxy/{}", encode_uri_component(t));
                let Ok(r) = client.get_json(target, &path).await else {
                    return Vec::new();
                };
                let mut list: Vec<Value> = extract_array(&r, &["proxies", "items", "list"])
                    .map(|arr| arr.clone())
                    .unwrap_or_default();
                if extract_array(&r, &["proxies", "items", "list"]).is_none()
                    && r.is_object()
                    && mget(&r, "proxies").map(|p| is_nonnull_object(p) && js_truthy(p)).unwrap_or(false)
                {
                    if let Some(pm) = mget(&r, "proxies").and_then(|p| p.as_object()) {
                        list = pm.values().cloned().collect();
                    }
                }
                list.iter().map(|item| normalize_frps_proxy(item, t)).collect()
            }
        }))
        .await;

        let mut seen_names: HashSet<String> = HashSet::new();
        for chunk in chunks {
            for p in chunk {
                let name = str_or_empty(mget(&p, "name"));
                if name.is_empty() || !seen_names.insert(name) {
                    continue;
                }
                proxies.push(p);
            }
        }
    }

    let type_count = pick(&server_info, &["proxyTypeCount"]).cloned().unwrap_or_else(|| json!({}));
    let type_count_sum: f64 = js_object_values(&type_count)
        .into_iter()
        .map(|v| to_number(Some(v), 0.0))
        .sum();
    let proxy_online = if !proxies.is_empty() {
        proxies
            .iter()
            .filter(|p| is_proxy_online_status(&str_or_empty(mget(p, "status"))))
            .count() as f64
    } else {
        type_count_sum
    };
    let proxy_total = if !proxies.is_empty() {
        proxies.len() as f64
    } else {
        type_count_sum
    };
    let client_counts = to_number(mget(&server_info, "clientCounts"), clients.len() as f64);
    let online_client_count = if !clients.is_empty() {
        clients.iter().filter(|c| mget(c, "online").map(js_truthy).unwrap_or(false)).count() as f64
    } else {
        client_counts
    };
    let today_in: f64 = proxies.iter().map(|p| to_number(mget(p, "todayTrafficIn"), 0.0)).sum();
    let today_out: f64 = proxies.iter().map(|p| to_number(mget(p, "todayTrafficOut"), 0.0)).sum();

    let summary = summary_value(
        to_number(mget(&server_info, "curConns"), 0.0),
        if !clients.is_empty() { clients.len() as f64 } else { client_counts },
        online_client_count,
        proxy_online,
        proxy_total,
        to_number(mget(&server_info, "totalTrafficIn"), 0.0),
        to_number(mget(&server_info, "totalTrafficOut"), 0.0),
        today_in,
        today_out,
    );

    Ok(FrpRuntimeData {
        ok: true,
        latency_ms,
        version: str_or_empty(mget(&server_info, "version")),
        status: "online".to_string(),
        server_info: Some(server_info.clone()),
        proxies,
        visitors: Vec::new(),
        clients,
        store_proxies: Vec::new(),
        capabilities: build_frps_capabilities(conn),
        summary,
    })
}

pub async fn collect_frpc_http(conn: &NodeConnInput) -> CoreResult<FrpRuntimeData> {
    collect_frpc_http_with_client(default_client(), conn).await
}

pub async fn collect_frpc_http_with_client(
    client: &FrpHttpClient,
    conn: &NodeConnInput,
) -> CoreResult<FrpRuntimeData> {
    let target = FrpHttpTarget::from_conn(conn);
    let t0 = now_ms();
    let status_res = client.get_json(&target, "/api/status").await?;
    let latency_ms = (now_ms() - t0).max(1);

    let mut proxies: Vec<Value> = Vec::new();
    if let Some(arr) = status_res.as_array() {
        for item in arr {
            proxies.push(normalize_frpc_proxy(item, ""));
        }
    } else if let Some(obj) = status_res.as_object() {
        for (type_key, arr_val) in obj {
            if let Some(arr) = arr_val.as_array() {
                for item in arr {
                    proxies.push(normalize_frpc_proxy(item, type_key));
                }
            }
        }
    }

    let mut store = false;
    let mut store_proxies: Vec<Value> = Vec::new();
    match client.get_json(&target, "/api/store/proxies").await {
        Ok(s_res) => {
            store = true;
            if let Some(arr) = extract_array(&s_res, &["proxies", "items", "list"]) {
                store_proxies = arr.iter().filter(|x| js_truthy(x) && is_nonnull_object(x)).cloned().collect();
            }
        }
        Err(_) => {
            store = false;
            store_proxies = Vec::new();
        }
    }

    let mut cfg_obj = json!({});
    if let Ok(toml_text) = read_config_http_with_client(client, conn).await {
        if let Ok(parsed) = parse_toml(&toml_text) {
            cfg_obj = toml_to_json(&parsed);
            if !cfg_obj.is_object() {
                cfg_obj = json!({});
            }
        }
    }

    let cfg_proxies: Vec<Value> = mget(&cfg_obj, "proxies")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|x| is_plain_obj(Some(x)) && js_truthy(mget(x, "name").unwrap_or(&Value::Null)))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    let cfg_visitors: Vec<Value> = mget(&cfg_obj, "visitors")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|x| is_plain_obj(Some(x)) && js_truthy(mget(x, "name").unwrap_or(&Value::Null)))
                .cloned()
                .collect()
        })
        .unwrap_or_default();

    let mut store_map: Map<String, Value> = Map::new();
    if store {
        for sp in &store_proxies {
            if mget(sp, "name").map(js_truthy).unwrap_or(false) {
                store_map.insert(js_string(mget(sp, "name").unwrap()), sp.clone());
            }
        }
    }
    let mut cfg_map: Map<String, Value> = Map::new();
    for cp in &cfg_proxies {
        cfg_map.insert(js_string(mget(cp, "name").unwrap()), cp.clone());
    }

    for p in &mut proxies {
        let p_name = str_or_empty(mget(p, "name"));
        if let Some(sp) = store_map.get(&p_name) {
            apply_proxy_definition_to_runtime(p, sp, "store");
            continue;
        }
        if let Some(cp) = cfg_map.get(&p_name) {
            let p_type = str_or_empty(mget(p, "type"));
            let type_str = if !p_type.is_empty() { p_type } else { str_or_empty(mget(cp, "type")) };
            let flat = extract_proxy_flat(cp, Some(&type_str));

            if let Some(lip) = mget(&flat, "localIP").filter(|v| js_truthy(v)) {
                if !mget(p, "localIP").map(js_truthy).unwrap_or(false) {
                    get_map_mut(p).insert("localIP".to_string(), Value::String(js_string(lip)));
                }
            }
            if let Some(lp) = mget(&flat, "localPort").filter(|v| js_truthy(v)) {
                if !mget(p, "localPort").map(js_truthy).unwrap_or(false) {
                    get_map_mut(p).insert("localPort".to_string(), num_val(to_number(Some(lp), 0.0)));
                }
            }
            if let Some(rp) = mget(&flat, "remotePort").filter(|v| js_truthy(v)) {
                if !mget(p, "remotePort").map(js_truthy).unwrap_or(false) {
                    let n = to_number(Some(rp), 0.0);
                    let m = get_map_mut(p);
                    m.insert("remotePort".to_string(), num_val(n));
                    let ra_missing = m.get("remoteAddr").map(js_truthy) != Some(true);
                    if ra_missing {
                        m.insert("remoteAddr".to_string(), Value::String(format!(":{}", js_string(&num_val(n)))));
                    }
                }
            }
            if let Some(dom) = mget(&flat, "customDomains").and_then(|v| v.as_array()).filter(|a| !a.is_empty()) {
                get_map_mut(p).insert("customDomains".to_string(), Value::Array(dom.clone()));
            }
            if let Some(sd) = mget(&flat, "subdomain").filter(|v| js_truthy(v)) {
                get_map_mut(p).insert("subdomain".to_string(), sd.clone());
            }
            if let Some(mx) = mget(&flat, "multiplexer").filter(|v| js_truthy(v)) {
                get_map_mut(p).insert("multiplexer".to_string(), mx.clone());
            }
            if let Some(sk) = mget(&flat, "secretKey") {
                get_map_mut(p).insert("secretKey".to_string(), Value::String(js_string(sk)));
            }
            if let Some(au) = mget(&flat, "allowUsers").filter(|v| js_truthy(v)) {
                get_map_mut(p).insert("allowUsers".to_string(), au.clone());
            }
            if let Some(en) = mget(&flat, "enabled") {
                get_map_mut(p).insert("enabled".to_string(), en.clone());
            }
            let mut merged = cp.as_object().cloned().unwrap_or_default();
            let p_name_now = str_or_empty(mget(p, "name"));
            merged.insert("name".to_string(), Value::String(p_name_now));
            merged.insert("type".to_string(), Value::String(type_str));
            get_map_mut(p).insert("config".to_string(), build_proxy_definition(&Value::Object(merged), None, None));
        } else {
            let p_type = str_or_empty(mget(p, "type"));
            if is_proxy_type(&p_type) {
                let m_ref = p.as_object().cloned().unwrap_or_default();
                let mut def_in = Map::new();
                def_in.insert("name".to_string(), Value::String(p_type_name(&m_ref)));
                def_in.insert("type".to_string(), Value::String(p_type));
                for k in ["localIP", "localPort", "remotePort", "customDomains"] {
                    if let Some(v) = m_ref.get(k).filter(|v| js_truthy(v)) {
                        def_in.insert(k.to_string(), v.clone());
                    }
                }
                if let Some(sk) = m_ref.get("secretKey") {
                    def_in.insert("secretKey".to_string(), sk.clone());
                }
                if let Some(au) = m_ref.get("allowUsers").filter(|v| js_truthy(v)) {
                    def_in.insert("allowUsers".to_string(), au.clone());
                }
                get_map_mut(p).insert("config".to_string(), build_proxy_definition(&Value::Object(def_in), None, None));
            }
        }
    }

    let mut present_names: HashSet<String> = proxies.iter().map(|p| str_or_empty(mget(p, "name"))).collect();
    for (name, sp) in &store_map {
        if present_names.contains(name) {
            continue;
        }
        let type_str = truthy_str(mget(sp, "type")).unwrap_or_else(|| "tcp".to_string());
        let enabled = mget(sp, &type_str)
            .and_then(|sub| mget(sub, "enabled"))
            .and_then(|v| v.as_bool())
            != Some(false);
        let extra = json!({
            "source": "store",
            "status": if enabled { "wait start" } else { "disabled" },
        });
        proxies.push(proxy_dto_from_definition_with_extra(sp, Some(&extra)));
        present_names.insert(name.clone());
    }

    for cp in &cfg_proxies {
        let name = js_string(mget(cp, "name").unwrap());
        if present_names.contains(&name) || store_map.contains_key(&name) {
            continue;
        }
        let type_str = truthy_str(mget(cp, "type")).unwrap_or_else(|| "tcp".to_string());
        let enabled = mget(cp, "enabled").and_then(|v| v.as_bool()) != Some(false);
        let mut def_in = Map::new();
        def_in.insert("name".to_string(), Value::String(name.clone()));
        def_in.insert("type".to_string(), Value::String(type_str));
        if let Some(cm) = cp.as_object() {
            for (k, v) in cm {
                def_in.insert(k.clone(), v.clone());
            }
        }
        let extra = json!({
            "source": "file",
            "status": if enabled { "offline" } else { "disabled" },
        });
        let mut dto = proxy_dto_from_definition_with_extra(&Value::Object(def_in), Some(&extra));
        get_map_mut(&mut dto).insert("raw".to_string(), cp.clone());
        proxies.push(dto);
        present_names.insert(name);
    }

    let mut visitor_store_supported = false;
    let mut raw_store_visitors: Vec<Value> = Vec::new();
    if store {
        match client.get_json(&target, "/api/store/visitors").await {
            Ok(v_res) => {
                visitor_store_supported = true;
                if let Some(arr) = extract_array(&v_res, &["visitors", "items", "list"]) {
                    raw_store_visitors = arr.iter().filter(|x| is_plain_obj(Some(x))).cloned().collect();
                }
            }
            Err(_) => {
                visitor_store_supported = false;
                raw_store_visitors = Vec::new();
            }
        }
    }

    // Ordered map like JS Map<string, VisitorDto> (insertion order kept on overwrite).
    let mut visitor_map: Map<String, Value> = Map::new();
    for v in &cfg_visitors {
        let dto = normalize_visitor_dto(v, Some("file"));
        let key = str_or_empty(mget(&dto, "name"));
        visitor_map.insert(key, dto);
    }
    for sv in &raw_store_visitors {
        let dto = normalize_visitor_dto(sv, Some("store"));
        let key = str_or_empty(mget(&dto, "name"));
        visitor_map.insert(key, dto);
    }
    let mut visitors: Vec<Value> = visitor_map.into_iter().map(|(_, v)| v).collect();
    visitors.sort_by(|a, b| {
        locale_like_cmp(&str_or_empty(mget(a, "name")), &str_or_empty(mget(b, "name")))
    });

    let proxy_online = proxies
        .iter()
        .filter(|p| is_proxy_online_status(&str_or_empty(mget(p, "status"))))
        .count() as f64;
    let summary = summary_value(0.0, 0.0, 0.0, proxy_online, proxies.len() as f64, 0.0, 0.0, 0.0, 0.0);

    Ok(FrpRuntimeData {
        ok: true,
        latency_ms,
        version: String::new(),
        status: "online".to_string(),
        server_info: None,
        proxies,
        visitors,
        clients: Vec::new(),
        store_proxies,
        capabilities: build_frpc_capabilities(conn, store, visitor_store_supported),
        summary,
    })
}

fn p_type_name(m: &Map<String, Value>) -> String {
    m.get("name").map(js_string).unwrap_or_default()
}

// ---------------------------------------------------------------------------
// Node connectivity test
// ---------------------------------------------------------------------------

pub async fn test_node_http(conn: &NodeConnInput) -> NodeTestResult {
    test_node_http_with_client(default_client(), conn).await
}

pub async fn test_node_http_with_client(client: &FrpHttpClient, conn: &NodeConnInput) -> NodeTestResult {
    let target = FrpHttpTarget::from_conn(conn);
    let result: CoreResult<NodeTestResult> = async {
        if conn.kind == "frps" {
            let t0 = now_ms();
            let raw = client.get_json(&target, "/api/serverinfo").await?;
            let latency_ms = (now_ms() - t0).max(1);
            let raw_obj = if raw.is_object() { raw } else { json!({}) };
            let info = normalize_server_info(&raw_obj);
            let caps = build_frps_capabilities(conn);
            let preview = json!({
                "version": mget(&info, "version").cloned().unwrap_or(Value::Null),
                "bindPort": mget(&info, "bindPort").cloned().unwrap_or(Value::Null),
                "vhostHTTPPort": mget(&info, "vhostHTTPPort").cloned().unwrap_or(Value::Null),
                "curConns": mget(&info, "curConns").cloned().unwrap_or(Value::Null),
                "clientCounts": mget(&info, "clientCounts").cloned().unwrap_or(Value::Null),
                "proxyTypeCount": mget(&info, "proxyTypeCount").cloned().unwrap_or(Value::Null),
            });
            return Ok(NodeTestResult {
                ok: true,
                latency_ms: Some(latency_ms),
                version: str_or_empty(mget(&info, "version")),
                capabilities: serde_json::to_value(caps).unwrap_or_else(|_| json!({})),
                message: "连接成功".to_string(),
                server_info_preview: Some(preview),
            });
        }

        let t0 = now_ms();
        let st = client.get_json(&target, "/api/status").await?;
        let latency_ms = (now_ms() - t0).max(1);
        let mut store = false;
        let mut store_visitor = false;
        if client.get_json(&target, "/api/store/proxies").await.is_ok() {
            store = true;
        }
        if store && client.get_json(&target, "/api/store/visitors").await.is_ok() {
            store_visitor = true;
        }
        let mut types: Vec<Value> = Vec::new();
        let mut count: i64 = 0;
        if let Some(arr) = st.as_array() {
            count = arr.len() as i64;
        } else if let Some(obj) = st.as_object() {
            for (k, v) in obj {
                types.push(Value::String(k.clone()));
                if let Some(arr) = v.as_array() {
                    count += arr.len() as i64;
                }
            }
        }
        let message = if store {
            if store_visitor {
                "连接成功（Store 与 Store Visitor 已开启）"
            } else {
                "连接成功（Store 已开启，Visitor Store 接口不可用，可改用 TOML 配置 Visitor）"
            }
        } else {
            "连接成功"
        };
        let caps = build_frpc_capabilities(conn, store, store_visitor);
        Ok(NodeTestResult {
            ok: true,
            latency_ms: Some(latency_ms),
            version: String::new(),
            capabilities: serde_json::to_value(caps).unwrap_or_else(|_| json!({})),
            message: message.to_string(),
            server_info_preview: Some(json!({
                "proxyCount": count,
                "proxyTypes": types,
                "storeEnabled": store,
                "storeVisitorEnabled": store_visitor,
            })),
        })
    }
    .await;

    match result {
        Ok(r) => r,
        Err(err) => NodeTestResult {
            ok: false,
            latency_ms: None,
            version: String::new(),
            capabilities: json!({}),
            message: err.message,
            server_info_preview: None,
        },
    }
}

// ---------------------------------------------------------------------------
// Store proxies
// ---------------------------------------------------------------------------

pub fn assert_valid_store_proxy(proxy: &Value, require_type: Option<bool>) -> CoreResult<Value> {
    if !is_plain_obj(Some(proxy)) {
        return Err(CoreError::bad_request("代理配置必须是 JSON 对象"));
    }
    let p = proxy.as_object().unwrap();
    let type_ok = p.get("type").map(|v| v.is_string() && js_truthy(v)).unwrap_or(false);
    if require_type == Some(false) && !type_ok {
        let name = p
            .get("name")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        if name.is_empty() {
            return Err(CoreError::bad_request("proxy.name 不能为空"));
        }
        let mut out = p.clone();
        out.insert("name".to_string(), Value::String(name));
        return Ok(Value::Object(out));
    }
    validate_proxy_definition_opts(proxy, require_type)
}

pub async fn get_store_proxies_http(conn: &NodeConnInput) -> CoreResult<StoreProxiesResult> {
    get_store_proxies_http_with_client(default_client(), conn).await
}

pub async fn get_store_proxies_http_with_client(
    client: &FrpHttpClient,
    conn: &NodeConnInput,
) -> CoreResult<StoreProxiesResult> {
    let target = FrpHttpTarget::from_conn(conn);
    match client.get_json(&target, "/api/store/proxies").await {
        Ok(res) => {
            let list = extract_array(&res, &["proxies", "items", "list"]);
            let proxies = list
                .map(|arr| {
                    arr.iter()
                        .filter(|x| js_truthy(x) && is_nonnull_object(x))
                        .cloned()
                        .collect()
                })
                .unwrap_or_default();
            Ok(StoreProxiesResult { enabled: true, proxies })
        }
        Err(err) => {
            if err.status == 404 {
                Ok(StoreProxiesResult { enabled: false, proxies: Vec::new() })
            } else {
                Err(err)
            }
        }
    }
}

pub async fn create_store_proxy_http(conn: &NodeConnInput, proxy: &Value) -> CoreResult<Value> {
    create_store_proxy_http_with_client(default_client(), conn, proxy).await
}

pub async fn create_store_proxy_http_with_client(
    client: &FrpHttpClient,
    conn: &NodeConnInput,
    proxy: &Value,
) -> CoreResult<Value> {
    let clean = validate_proxy_definition_opts(proxy, Some(true))?;
    let target = FrpHttpTarget::from_conn(conn);
    client
        .request(
            &target,
            "/api/store/proxies",
            &req_opts("POST", Some(clean.clone()), None),
        )
        .await?;
    Ok(clean)
}

pub async fn update_store_proxy_http(
    conn: &NodeConnInput,
    name: &str,
    proxy: &Value,
) -> CoreResult<Value> {
    update_store_proxy_http_with_client(default_client(), conn, name, proxy).await
}

pub async fn update_store_proxy_http_with_client(
    client: &FrpHttpClient,
    conn: &NodeConnInput,
    name: &str,
    proxy: &Value,
) -> CoreResult<Value> {
    if name.is_empty() {
        return Err(CoreError::bad_request("代理名称不能为空"));
    }
    let mut base: Option<Value> = None;
    if proxy.is_null() || mget(proxy, "type").is_none() || mget(proxy, "localPort").is_none() {
        if let Ok(res) = get_store_proxies_http_with_client(client, conn).await {
            base = res.proxies.iter().find(|x| js_string_prop(x, "name") == name).cloned();
        }
    }

    let mut input_map = proxy.as_object().cloned().unwrap_or_default();
    input_map.insert("name".to_string(), Value::String(name.to_string()));
    let fb_type = truthy_str(mget(proxy, "type"))
        .or_else(|| base.as_ref().and_then(|b| truthy_str(mget(b, "type"))));

    let mut merged = build_proxy_definition(&Value::Object(input_map), fb_type.as_deref(), base.as_ref());
    get_map_mut(&mut merged).insert("name".to_string(), Value::String(name.to_string()));
    let clean = validate_proxy_definition_opts(&merged, Some(true))?;
    let target = FrpHttpTarget::from_conn(conn);
    let path = format!("/api/store/proxies/{}", encode_uri_component(name));
    client
        .request(&target, &path, &req_opts("PUT", Some(clean.clone()), None))
        .await?;
    Ok(clean)
}

pub async fn delete_store_proxy_http(conn: &NodeConnInput, name: &str) -> CoreResult<()> {
    delete_store_proxy_http_with_client(default_client(), conn, name).await
}

pub async fn delete_store_proxy_http_with_client(
    client: &FrpHttpClient,
    conn: &NodeConnInput,
    name: &str,
) -> CoreResult<()> {
    if name.is_empty() {
        return Err(CoreError::bad_request("代理名称不能为空"));
    }
    let target = FrpHttpTarget::from_conn(conn);
    let path = format!("/api/store/proxies/{}", encode_uri_component(name));
    client.request(&target, &path, &req_opts("DELETE", None, None)).await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Store visitors
// ---------------------------------------------------------------------------

pub async fn get_store_visitors_http(conn: &NodeConnInput) -> CoreResult<StoreVisitorsResult> {
    get_store_visitors_http_with_client(default_client(), conn).await
}

pub async fn get_store_visitors_http_with_client(
    client: &FrpHttpClient,
    conn: &NodeConnInput,
) -> CoreResult<StoreVisitorsResult> {
    let target = FrpHttpTarget::from_conn(conn);
    match client.get_json(&target, "/api/store/visitors").await {
        Ok(res) => {
            let list = extract_array(&res, &["visitors", "items", "list"]);
            let visitors = list
                .map(|arr| {
                    arr.iter()
                        .filter(|x| js_truthy(x) && is_nonnull_object(x))
                        .cloned()
                        .collect()
                })
                .unwrap_or_default();
            Ok(StoreVisitorsResult { enabled: true, visitors })
        }
        Err(err) => {
            if err.status == 404 {
                Ok(StoreVisitorsResult { enabled: false, visitors: Vec::new() })
            } else {
                Err(err)
            }
        }
    }
}

pub async fn create_store_visitor_http(conn: &NodeConnInput, visitor: &Value) -> CoreResult<Value> {
    create_store_visitor_http_with_client(default_client(), conn, visitor).await
}

pub async fn create_store_visitor_http_with_client(
    client: &FrpHttpClient,
    conn: &NodeConnInput,
    visitor: &Value,
) -> CoreResult<Value> {
    let clean = validate_visitor_definition(visitor)?;
    let target = FrpHttpTarget::from_conn(conn);
    client
        .request(
            &target,
            "/api/store/visitors",
            &req_opts("POST", Some(clean.clone()), None),
        )
        .await?;
    Ok(clean)
}

pub async fn update_store_visitor_http(
    conn: &NodeConnInput,
    name: &str,
    visitor: &Value,
) -> CoreResult<Value> {
    update_store_visitor_http_with_client(default_client(), conn, name, visitor).await
}

pub async fn update_store_visitor_http_with_client(
    client: &FrpHttpClient,
    conn: &NodeConnInput,
    name: &str,
    visitor: &Value,
) -> CoreResult<Value> {
    if name.is_empty() {
        return Err(CoreError::bad_request("Visitor 名称不能为空"));
    }
    let mut base: Option<Value> = None;
    if let Ok(res) = get_store_visitors_http_with_client(client, conn).await {
        base = res.visitors.iter().find(|x| js_string_prop(x, "name") == name).cloned();
    }
    let mut input_map = visitor.as_object().cloned().unwrap_or_default();
    input_map.insert("name".to_string(), Value::String(name.to_string()));
    let fb_type = truthy_str(mget(visitor, "type"))
        .or_else(|| base.as_ref().and_then(|b| truthy_str(mget(b, "type"))))
        .unwrap_or_else(|| "stcp".to_string());

    let mut merged = build_visitor_definition(&Value::Object(input_map), Some(&fb_type), base.as_ref());
    get_map_mut(&mut merged).insert("name".to_string(), Value::String(name.to_string()));
    let clean = validate_visitor_definition_opts(&merged, true, Some(name))?;
    let target = FrpHttpTarget::from_conn(conn);
    let path = format!("/api/store/visitors/{}", encode_uri_component(name));
    client
        .request(&target, &path, &req_opts("PUT", Some(clean.clone()), None))
        .await?;
    Ok(clean)
}

pub async fn delete_store_visitor_http(conn: &NodeConnInput, name: &str) -> CoreResult<()> {
    delete_store_visitor_http_with_client(default_client(), conn, name).await
}

pub async fn delete_store_visitor_http_with_client(
    client: &FrpHttpClient,
    conn: &NodeConnInput,
    name: &str,
) -> CoreResult<()> {
    if name.is_empty() {
        return Err(CoreError::bad_request("Visitor 名称不能为空"));
    }
    let target = FrpHttpTarget::from_conn(conn);
    let path = format!("/api/store/visitors/{}", encode_uri_component(name));
    client.request(&target, &path, &req_opts("DELETE", None, None)).await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Config & actions
// ---------------------------------------------------------------------------

pub async fn read_config_http(conn: &NodeConnInput) -> CoreResult<String> {
    read_config_http_with_client(default_client(), conn).await
}

pub async fn read_config_http_with_client(client: &FrpHttpClient, conn: &NodeConnInput) -> CoreResult<String> {
    let target = FrpHttpTarget::from_conn(conn);
    let res = client.get_json(&target, "/api/config").await?;
    Ok(match &res {
        Value::String(s) => s.clone(),
        Value::Object(_) | Value::Array(_) => {
            if let Some(c) = pick(&res, &["content", "config", "data"]) {
                if let Some(s) = c.as_str() {
                    return Ok(s.to_string());
                }
                if is_nonnull_object(c) {
                    if let Some(inner) = mget(c, "content").and_then(|v| v.as_str()) {
                        return Ok(inner.to_string());
                    }
                }
            }
            serde_json::to_string_pretty(&res).unwrap_or_else(|_| "{}".to_string())
        }
        Value::Null => String::new(),
        other => js_string(other),
    })
}

pub async fn write_config_http(conn: &NodeConnInput, content: &str) -> CoreResult<()> {
    write_config_http_with_client(default_client(), conn, content).await
}

pub async fn write_config_http_with_client(
    client: &FrpHttpClient,
    conn: &NodeConnInput,
    content: &str,
) -> CoreResult<()> {
    let target = FrpHttpTarget::from_conn(conn);
    client
        .request(
            &target,
            "/api/config",
            &req_opts(
                "PUT",
                Some(Value::String(content.to_string())),
                Some("text/plain; charset=utf-8"),
            ),
        )
        .await?;
    Ok(())
}

pub async fn reload_frpc_http(conn: &NodeConnInput, strict_config: bool) -> CoreResult<Value> {
    reload_frpc_http_with_client(default_client(), conn, strict_config).await
}

pub async fn reload_frpc_http_with_client(
    client: &FrpHttpClient,
    conn: &NodeConnInput,
    strict_config: bool,
) -> CoreResult<Value> {
    let target = FrpHttpTarget::from_conn(conn);
    let path = format!(
        "/api/reload?strictConfig={}",
        if strict_config { "true" } else { "false" }
    );
    client.request(&target, &path, &FrpRequestOptions::default()).await
}

pub async fn stop_frpc_http(conn: &NodeConnInput) -> CoreResult<Value> {
    stop_frpc_http_with_client(default_client(), conn).await
}

pub async fn stop_frpc_http_with_client(client: &FrpHttpClient, conn: &NodeConnInput) -> CoreResult<Value> {
    let target = FrpHttpTarget::from_conn(conn);
    client
        .request(&target, "/api/stop", &req_opts("POST", None, None))
        .await
}

pub async fn clear_offline_http(conn: &NodeConnInput) -> CoreResult<Value> {
    clear_offline_http_with_client(default_client(), conn).await
}

pub async fn clear_offline_http_with_client(
    client: &FrpHttpClient,
    conn: &NodeConnInput,
) -> CoreResult<Value> {
    let target = FrpHttpTarget::from_conn(conn);
    client
        .request(&target, "/api/proxies?status=offline", &req_opts("DELETE", None, None))
        .await
}
