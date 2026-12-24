//! FRP proxy / visitor model definitions, validation, flattening and DTO helpers.
//!
//! Pure Rust port of `server/frp/definitions.ts`. Dictionaries use
//! `serde_json::Value` (`Map<String, Value>` with `preserve_order`) to preserve
//! arbitrary passthrough fields and key ordering like JS objects.

use serde::Serialize;
use serde_json::{json, Map, Number, Value};
use std::collections::HashSet;

use crate::error::{CoreError, CoreResult};
use crate::frp::toml::{json_to_toml, toml_to_json};
use crate::jsutil::{js_string, js_to_number, js_truthy, to_number};

pub const PROXY_TYPES: [&str; 8] = [
    "tcp", "udp", "http", "https", "tcpmux", "stcp", "sudp", "xtcp",
];
pub const SECRET_PROXY_TYPES: [&str; 3] = ["stcp", "sudp", "xtcp"];
pub const VISITOR_TYPES: [&str; 3] = ["stcp", "sudp", "xtcp"];

pub fn is_proxy_type(t: &str) -> bool {
    let lower = t.to_lowercase();
    PROXY_TYPES.contains(&lower.as_str())
}

pub fn is_visitor_type(t: &str) -> bool {
    let lower = t.to_lowercase();
    VISITOR_TYPES.contains(&lower.as_str())
}

pub fn is_secret_proxy_type(t: &str) -> bool {
    let lower = t.to_lowercase();
    SECRET_PROXY_TYPES.contains(&lower.as_str())
}

// ---------------------------------------------------------------------------
// Internal JS-semantics helpers
// ---------------------------------------------------------------------------

fn bad_request(msg: impl Into<String>) -> CoreError {
    CoreError::bad_request(msg.into())
}

/// TS `isPlainObj` (`Boolean(v) && typeof v === 'object' && !Array.isArray(v)`).
fn is_plain_obj(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::Object(_)))
}

/// JS property access on plain object (`obj[key]` -> undefined for missing).
fn mget<'a>(obj: &'a Value, key: &str) -> Option<&'a Value> {
    obj.as_object().and_then(|m| m.get(key))
}

fn map_get<'a>(m: &'a Map<String, Value>, key: &str) -> Option<&'a Value> {
    m.get(key)
}

/// httpClient.ts `pick(obj, ...keys)`: first key present and not null.
fn pick<'a>(obj: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    if !obj.is_object() {
        return None;
    }
    for k in keys {
        if let Some(v) = mget(obj, k) {
            if !v.is_null() {
                return Some(v);
            }
        }
    }
    None
}

/// httpClient.ts `toNumber(v, fallback)` as a JSON number Value.
pub(crate) fn to_number_value(v: Option<&Value>) -> Value {
    num_to_value(to_number(v, 0.0))
}

/// Convert an f64 produced by JS numeric helpers to `serde_json::Value` so that
/// integral values compare equal to JSON integer literals (`json!(8080)`).
pub(crate) fn num_to_value(n: f64) -> Value {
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

fn as_js_integer(v: &Value) -> Option<f64> {
    if let Value::Number(n) = v {
        let f = n.as_f64()?;
        if f.is_finite() && f.fract() == 0.0 {
            return Some(f);
        }
    }
    None
}

/// JS strict `v !== ''` (non-strings are !== '').
fn not_empty_str(v: &Value) -> bool {
    !(v.is_string() && v.as_str() == Some(""))
}

/// JS strict `v !== undefined` (in serde_json maps missing key == undefined; Null != undefined).
fn defined(v: Option<&Value>) -> bool {
    v.is_some()
}

fn js_str_of(v: &Value) -> String {
    js_string(v)
}

/// JS `String(v || '')` -> already trimmed elsewhere.
fn js_string_or_empty(v: Option<&Value>) -> String {
    match v {
        Some(val) if js_truthy(val) => js_string(val),
        _ => String::new(),
    }
}

/// `toStrList` from definitions.ts (`Option<Vec<String>>`).
pub fn to_str_list(v: Option<&Value>) -> Option<Vec<String>> {
    let v = v?;
    match v {
        Value::Array(arr) => {
            let out: Vec<String> = arr
                .iter()
                .map(|x| js_string(x).trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if out.is_empty() {
                None
            } else {
                Some(out)
            }
        }
        Value::String(s) if !s.trim().is_empty() => {
            let out: Vec<String> = s
                .split(',')
                .map(|p| p.trim().to_string())
                .filter(|p| !p.is_empty())
                .collect();
            if out.is_empty() {
                None
            } else {
                Some(out)
            }
        }
        _ => None,
    }
}

fn to_str_list_value(v: Option<&Value>) -> Option<Value> {
    to_str_list(v).map(|list| Value::Array(list.into_iter().map(Value::String).collect()))
}

fn str_list_len_positive(v: Option<&Value>) -> bool {
    v.and_then(|x| x.as_array()).map(|a| !a.is_empty()).unwrap_or(false)
}

fn set_if(out: &mut Map<String, Value>, key: &str, val: Option<&Value>) {
    if let Some(v) = val {
        if !v.is_null() && not_empty_str(v) {
            out.insert(key.to_string(), v.clone());
        }
    }
}

fn assert_valid_name(name: Option<&Value>, kind_label: &str) -> CoreResult<String> {
    let n = match name.and_then(|v| v.as_str()) {
        Some(s) => s.trim().to_string(),
        None => String::new(),
    };
    if n.is_empty() {
        return Err(bad_request(format!("{kind_label}名称 name 不能为空")));
    }
    let too_long = n.encode_utf16().count() > 128;
    let has_ctrl = n.chars().any(|c| (c as u32) <= 0x1f);
    if too_long || has_ctrl {
        return Err(bad_request(format!(
            "{kind_label}名称 name 需为 1-128 个字符且不含换行/控制字符"
        )));
    }
    Ok(n)
}

fn object_assign(out: &mut Map<String, Value>, src: Value) {
    if let Value::Object(map) = src {
        for (k, v) in map {
            out.insert(k, v);
        }
    }
}

fn get_or_null<'a>(v: Option<&'a Value>) -> &'a Value {
    static NULL: Value = Value::Null;
    v.unwrap_or(&NULL)
}

fn proxy_types_joined() -> String {
    PROXY_TYPES.join(" / ")
}

// ---------------------------------------------------------------------------
// Proxy
// ---------------------------------------------------------------------------

/// Port of `extractProxyFlat(input, type?, depth = 0)` (depth = 0 at top level).
/// Returns a flat JSON object containing only explicitly supplied fields.
pub fn extract_proxy_flat(input: &Value, proxy_type: Option<&str>) -> Value {
    extract_proxy_flat_depth(input, proxy_type, 0)
}

fn extract_proxy_flat_depth(input: &Value, proxy_type: Option<&str>, depth: usize) -> Value {
    if !is_plain_obj(Some(input)) || depth > 3 {
        return Value::Object(Map::new());
    }
    let t = match proxy_type {
        Some(pt) if !pt.is_empty() => pt.to_string(),
        _ => js_string_or_empty(mget(input, "type")),
    }
    .to_lowercase();

    let mut out: Map<String, Value> = Map::new();

    for wrap_key in ["raw", "conf"] {
        if let Some(w) = mget(input, wrap_key).filter(|v| is_plain_obj(Some(v))) {
            let sub = extract_proxy_flat_depth(
                w,
                if t.is_empty() { None } else { Some(t.as_str()) },
                depth + 1,
            );
            object_assign(&mut out, sub);
        }
    }
    if let Some(cfg) = mget(input, "config").filter(|v| is_plain_obj(Some(v))) {
        let has_cfg_type = js_truthy(get_or_null(mget(cfg, "type")));
        let has_cfg_sub = !t.is_empty() && is_plain_obj(mget(cfg, &t));
        if has_cfg_type || has_cfg_sub {
            let sub = extract_proxy_flat_depth(
                cfg,
                if t.is_empty() { None } else { Some(t.as_str()) },
                depth + 1,
            );
            object_assign(&mut out, sub);
        }
    }

    if let Some(local_ip) = pick(input, &["localIP", "local_ip"]) {
        out.insert("localIP".to_string(), Value::String(js_str_of(local_ip)));
    }
    if let Some(local_port) = pick(input, &["localPort", "local_port"]) {
        if not_empty_str(local_port) {
            out.insert("localPort".to_string(), to_number_value(Some(local_port)));
        }
    }
    if let Some(remote_port) = pick(input, &["remotePort", "remote_port"]) {
        if not_empty_str(remote_port) {
            out.insert("remotePort".to_string(), to_number_value(Some(remote_port)));
        }
    }
    if let Some(domains) = to_str_list_value(pick(input, &["customDomains", "custom_domains"])) {
        out.insert("customDomains".to_string(), domains);
    }
    set_if(&mut out, "subdomain", pick(input, &["subdomain", "subDomain"]));
    set_if(&mut out, "multiplexer", pick(input, &["multiplexer"]));
    if let Some(sk) = pick(input, &["secretKey", "secret_key", "sk"]) {
        out.insert("secretKey".to_string(), Value::String(js_str_of(sk)));
    }
    if let Some(allow) = to_str_list_value(pick(input, &["allowUsers", "allow_users"])) {
        out.insert("allowUsers".to_string(), allow);
    }
    if let Some(enabled) = mget(input, "enabled").and_then(|v| v.as_bool()) {
        out.insert("enabled".to_string(), Value::Bool(enabled));
    }
    if let Some(plugin) = mget(input, "plugin") {
        if !plugin.is_null() && not_empty_str(plugin) {
            out.insert("plugin".to_string(), plugin.clone());
        }
    }
    if let Some(transport) = mget(input, "transport").filter(|v| is_plain_obj(Some(v))) {
        let mut tr = match out.get("transport") {
            Some(Value::Object(m)) => m.clone(),
            _ => Map::new(),
        };
        for (k, v) in transport.as_object().unwrap() {
            tr.insert(k.clone(), v.clone());
        }
        out.insert("transport".to_string(), Value::Object(tr));
    }

    // Convenience flat fields -> transport
    let mut tr = match out.get("transport") {
        Some(Value::Object(m)) => m.clone(),
        _ => Map::new(),
    };
    if let Some(v) = mget(input, "useEncryption") {
        tr.insert("useEncryption".to_string(), Value::Bool(js_truthy(v)));
    }
    if let Some(v) = mget(input, "useCompression") {
        tr.insert("useCompression".to_string(), Value::Bool(js_truthy(v)));
    }
    if let Some(v) = mget(input, "bandwidthLimit") {
        if not_empty_str(v) {
            tr.insert(
                "bandwidthLimit".to_string(),
                Value::String(js_str_of(v)),
            );
        }
    }
    if !tr.is_empty() {
        out.insert("transport".to_string(), Value::Object(tr));
    }

    for k in [
        "locations",
        "httpUser",
        "httpPassword",
        "hostHeaderRewrite",
        "routeByHTTPUser",
    ] {
        if let Some(v) = mget(input, k) {
            if !v.is_null() && not_empty_str(v) {
                out.insert(k.to_string(), v.clone());
            }
        }
    }

    if !t.is_empty() && is_plain_obj(mget(input, &t)) {
        let block = mget(input, &t).unwrap();
        let mut merged_in = block.as_object().cloned().unwrap_or_default();
        merged_in.insert("type".to_string(), Value::String(t.clone()));
        if js_truthy(get_or_null(merged_in.get("name"))) {
            let name_val = merged_in.get("name").cloned().unwrap_or(Value::Null);
            merged_in.insert("name".to_string(), name_val);
        }
        let sub = extract_proxy_flat_depth(&Value::Object(merged_in), Some(&t), depth + 1);
        object_assign(&mut out, sub);
    } else if t.is_empty() {
        for pt in PROXY_TYPES {
            if is_plain_obj(mget(input, pt)) {
                let sub = extract_proxy_flat_depth(mget(input, pt).unwrap(), Some(pt), depth + 1);
                object_assign(&mut out, sub);
                break;
            }
        }
    }

    Value::Object(out)
}

/// Port of `buildProxyDefinition(input, { fallbackType, base })`.
///
/// Infallible like TS. `fallback_type` defaults to `"tcp"` when `None` or empty;
/// `base` provides lower-priority existing fields (dropped when `type` changes).
pub fn build_proxy_definition(
    input: &Value,
    fallback_type: Option<&str>,
    base: Option<&Value>,
) -> Value {
    let base_flat = match base {
        Some(b) if js_truthy(b) => extract_proxy_flat(b, None),
        _ => Value::Object(Map::new()),
    };

    let in_type_raw = if input.is_object() {
        mget(input, "type")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_lowercase())
            .unwrap_or_default()
    } else {
        String::new()
    };
    let base_type = if is_plain_obj(base) {
        mget(get_or_null(base), "type")
            .and_then(|v| v.as_str())
            .map(|s| s.to_lowercase())
            .unwrap_or_default()
    } else {
        String::new()
    };
    let raw_type = mget(input, "raw")
        .filter(|v| is_plain_obj(Some(v)))
        .and_then(|r| mget(r, "type"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();

    let fb_type = fallback_type.filter(|s| !s.is_empty()).unwrap_or("tcp");
    let type_str = {
        let chosen = if !in_type_raw.is_empty() {
            in_type_raw.as_str()
        } else if !base_type.is_empty() {
            base_type.as_str()
        } else if !raw_type.is_empty() {
            raw_type.as_str()
        } else {
            fb_type
        };
        chosen.to_lowercase()
    };

    let type_changed = !base_type.is_empty() && type_str != base_type;
    let mut merged = Map::new();
    if !type_changed {
        if let Value::Object(m) = base_flat {
            for (k, v) in m {
                merged.insert(k, v);
            }
        }
    }
    let in_flat = extract_proxy_flat(input, Some(&type_str));
    object_assign(&mut merged, in_flat);
    let merged_val = Value::Object(merged);

    let name_raw = resolve_name_raw(input, base);
    let name = name_raw.trim().to_string();

    let mut sub: Map<String, Value> = Map::new();
    let local_ip_str = mget(&merged_val, "localIP").map(js_str_of).unwrap_or_default();
    if defined(mget(&merged_val, "localIP")) && !local_ip_str.trim().is_empty() {
        sub.insert(
            "localIP".to_string(),
            Value::String(local_ip_str.trim().to_string()),
        );
    } else if !js_truthy(get_or_null(mget(&merged_val, "plugin"))) {
        sub.insert(
            "localIP".to_string(),
            Value::String("127.0.0.1".to_string()),
        );
    }
    if let Some(lp) = mget(&merged_val, "localPort") {
        if not_empty_str(lp) {
            sub.insert("localPort".to_string(), to_number_value(Some(lp)));
        }
    }

    if type_str == "tcp" || type_str == "udp" {
        if let Some(rp) = mget(&merged_val, "remotePort") {
            let n = to_number(Some(rp), 0.0);
            if not_empty_str(rp) && n != 0.0 {
                sub.insert("remotePort".to_string(), num_to_value(n));
            }
        }
    }
    if matches!(type_str.as_str(), "http" | "https" | "tcpmux") {
        if str_list_len_positive(mget(&merged_val, "customDomains")) {
            if let Some(cd) = mget(&merged_val, "customDomains") {
                sub.insert("customDomains".to_string(), cd.clone());
            }
        }
        if let Some(sub_dom) = mget(&merged_val, "subdomain") {
            if js_truthy(sub_dom) && !js_str_of(sub_dom).trim().is_empty() {
                sub.insert(
                    "subdomain".to_string(),
                    Value::String(js_str_of(sub_dom).trim().to_string()),
                );
            }
        }
    }
    if type_str == "tcpmux" {
        let mux = mget(&merged_val, "multiplexer")
            .filter(|v| js_truthy(v))
            .map(js_str_of)
            .unwrap_or_else(|| "httpconnect".to_string());
        sub.insert("multiplexer".to_string(), Value::String(mux));
    }
    if is_secret_proxy_type(&type_str) {
        if let Some(sk) = mget(&merged_val, "secretKey") {
            sub.insert("secretKey".to_string(), Value::String(js_str_of(sk)));
        }
        if str_list_len_positive(mget(&merged_val, "allowUsers")) {
            if let Some(au) = mget(&merged_val, "allowUsers") {
                sub.insert("allowUsers".to_string(), au.clone());
            }
        }
    }
    if let Some(enabled) = mget(&merged_val, "enabled").and_then(|v| v.as_bool()) {
        sub.insert("enabled".to_string(), Value::Bool(enabled));
    }
    if let Some(plugin) = mget(&merged_val, "plugin") {
        if is_plain_obj(Some(plugin)) {
            sub.insert("plugin".to_string(), plugin.clone());
        }
    }
    if let Some(transport) = mget(&merged_val, "transport").filter(|v| is_plain_obj(Some(v))) {
        let src = transport.as_object().unwrap();
        if !src.is_empty() {
            let mut tr = src.clone();
            if !js_truthy(get_or_null(tr.get("bandwidthLimitMode"))) {
                tr.insert(
                    "bandwidthLimitMode".to_string(),
                    Value::String("client".to_string()),
                );
            }
            sub.insert("transport".to_string(), Value::Object(tr));
        }
    }
    let http_keys = [
        "locations",
        "httpUser",
        "httpPassword",
        "hostHeaderRewrite",
        "routeByHTTPUser",
    ];
    let mux_keys = ["httpUser", "httpPassword", "routeByHTTPUser"];
    let allowed: &[&str] = match type_str.as_str() {
        "http" => &http_keys,
        "tcpmux" => &mux_keys,
        _ => &[],
    };
    for k in allowed {
        if let Some(v) = mget(&merged_val, k) {
            sub.insert(k.to_string(), v.clone());
        }
    }

    let mut root = Map::new();
    root.insert("name".to_string(), Value::String(name));
    root.insert("type".to_string(), Value::String(type_str.clone()));
    root.insert(type_str, Value::Object(sub));
    Value::Object(root)
}

fn resolve_name_raw(input: &Value, base: Option<&Value>) -> String {
    if input.is_object() {
        if let Some(n) = mget(input, "name") {
            let s = js_str_of(n);
            if !s.trim().is_empty() {
                return s;
            }
        }
    }
    if let Some(b) = base {
        if let Some(n) = mget(b, "name") {
            return js_str_of(n);
        }
    }
    if let Some(raw) = mget(input, "raw").filter(|v| is_plain_obj(Some(v))) {
        if let Some(n) = raw.get("name") {
            return js_str_of(n);
        }
    }
    String::new()
}

/// Port of `validateProxyDefinition(proxy)` (strict type requirement, status 400).
pub fn validate_proxy_definition(input: &Value) -> CoreResult<Value> {
    validate_proxy_definition_opts(input, None)
}

/// Port of `validateProxyDefinition(proxy, { requireType })`.
/// `require_type == Some(false)` mirrors TS `opts.requireType === false` (update flow).
pub fn validate_proxy_definition_opts(
    input: &Value,
    require_type: Option<bool>,
) -> CoreResult<Value> {
    if !is_plain_obj(Some(input)) {
        return Err(bad_request("代理配置必须是 JSON 对象"));
    }
    let name = assert_valid_name(mget(input, "name"), "代理")?;

    let type_str = mget(input, "type")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_lowercase())
        .unwrap_or_default();
    if type_str.is_empty() && require_type == Some(false) {
        let mut p = input.as_object().cloned().unwrap_or_default();
        p.insert("name".to_string(), Value::String(name));
        return Ok(Value::Object(p));
    }
    if type_str.is_empty() || type_str.encode_utf16().count() > 32 {
        return Err(bad_request("proxy.type 不能为空且长度不超过 32"));
    }
    if !is_proxy_type(&type_str) {
        return Err(bad_request(format!(
            "不支持的代理类型：{type_str}（支持 {}）",
            proxy_types_joined()
        )));
    }

    let mut p = input.as_object().cloned().unwrap_or_default();
    p.insert("type".to_string(), Value::String(type_str.clone()));
    let mut def = build_proxy_definition(&Value::Object(p), None, None);
    if let Some(obj) = def.as_object_mut() {
        obj.insert("name".to_string(), Value::String(name.clone()));
    }

    let sub = mget(&def, &type_str).cloned().unwrap_or_else(|| json!({}));
    if mget(&sub, "plugin").is_none() {
        let lp = mget(&sub, "localPort");
        if lp.is_none() || lp.and_then(|v| v.as_f64()) == Some(0.0) {
            return Err(bad_request(format!(
                "proxy {name} 缺少有效的 localPort（本地端口）"
            )));
        }
        let lp_ok = lp.and_then(as_js_integer).map(|n| (1.0..=65535.0).contains(&n));
        if lp_ok != Some(true) {
            return Err(bad_request(format!(
                "proxy {name} 的 localPort 必须是 1-65535 的整数"
            )));
        }
    }
    if type_str == "tcp" || type_str == "udp" {
        if let Some(rp) = mget(&sub, "remotePort") {
            let ok = as_js_integer(rp).map(|n| (0.0..=65535.0).contains(&n)) == Some(true);
            if !ok {
                return Err(bad_request(format!(
                    "proxy {name} 的 remotePort 必须是 0-65535 的整数"
                )));
            }
        }
    }
    if matches!(type_str.as_str(), "http" | "https" | "tcpmux") {
        let has_domains = mget(&sub, "customDomains")
            .and_then(|v| v.as_array())
            .map(|arr| arr.iter().any(|d| !js_str_of(d).trim().is_empty()))
            .unwrap_or(false);
        let has_sub = mget(&sub, "subdomain")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        if !has_domains && !has_sub {
            return Err(bad_request(format!(
                "{type_str} 代理 {name} 必须至少填写 customDomains（自定义域名）或 subdomain（子域名）"
            )));
        }
    }
    if type_str == "tcpmux" {
        let mux = mget(&sub, "multiplexer").and_then(|v| v.as_str());
        if mux != Some("httpconnect") {
            return Err(bad_request(format!(
                "tcpmux 代理 {name} 的 multiplexer 目前仅支持 httpconnect"
            )));
        }
    }

    Ok(def)
}

/// Port of `proxyToTomlItem(input, withDefaults = false, fallbackType?)` as a JSON object.
pub fn proxy_to_toml_item(
    input: &Value,
    with_defaults: bool,
    fallback_type: Option<&str>,
) -> Value {
    if with_defaults {
        let built = build_proxy_definition(input, fallback_type, None);
        return flatten_proxy_definition(&built);
    }
    let type_str = {
        let from_input = mget(input, "type").filter(|v| js_truthy(v)).map(js_str_of);
        let chosen = match from_input {
            Some(s) => s,
            None => fallback_type
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .unwrap_or_else(|| "tcp".to_string()),
        };
        chosen.to_lowercase()
    };
    let flat = extract_proxy_flat(input, Some(&type_str));
    let mut out = flat.as_object().cloned().unwrap_or_default();
    if let Some(n) = mget(input, "name") {
        out.insert("name".to_string(), Value::String(js_str_of(n)));
    }
    out.insert("type".to_string(), Value::String(type_str.clone()));

    let mut ordered = Map::new();
    ordered.insert("name".to_string(), map_get(&out, "name").cloned().unwrap_or_else(|| json!("")));
    ordered.insert("type".to_string(), Value::String(type_str));
    for (k, v) in &out {
        if k != "name" && k != "type" {
            ordered.insert(k.clone(), v.clone());
        }
    }
    Value::Object(ordered)
}

/// TOML-ready `toml::Value::Table` version of [`proxy_to_toml_item`].
pub fn proxy_to_toml_value(
    input: &Value,
    with_defaults: bool,
    fallback_type: Option<&str>,
) -> CoreResult<toml::Value> {
    json_to_toml(&proxy_to_toml_item(input, with_defaults, fallback_type))
        .ok_or_else(|| CoreError::internal("代理 TOML 项转换失败"))
}

/// Port of `flattenProxyDefinition(def)` (infallible like TS).
pub fn flatten_proxy_definition(def: &Value) -> Value {
    let clean = build_proxy_definition(def, None, None);
    let type_str = mget(&clean, "type")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let name = mget(&clean, "name").cloned().unwrap_or_else(|| json!(""));
    let mut out = Map::new();
    out.insert("name".to_string(), name);
    out.insert("type".to_string(), Value::String(type_str.clone()));
    if let Some(sub) = mget(&clean, &type_str).and_then(|v| v.as_object()) {
        for (k, v) in sub {
            out.insert(k.clone(), v.clone());
        }
    }
    Value::Object(out)
}

/// Port of `proxyDtoFromDefinition(def)` (empty `extra`).
pub fn proxy_dto_from_definition(def: &Value) -> Value {
    proxy_dto_from_definition_with_extra(def, None)
}

/// Port of `proxyDtoFromDefinition(def, extra)` (`extra` spread before derived field assignments).
pub fn proxy_dto_from_definition_with_extra(def: &Value, extra: Option<&Value>) -> Value {
    let clean = build_proxy_definition(def, None, None);
    let type_str = mget(&clean, "type")
        .filter(|v| js_truthy(v))
        .map(js_str_of)
        .unwrap_or_else(|| "tcp".to_string());
    let sub = mget(&clean, &type_str)
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));

    let local_ip: Option<String> = mget(&sub, "localIP").map(js_str_of);
    let local_port: Option<Value> = mget(&sub, "localPort").and_then(|lp| {
        let n = to_number(Some(lp), 0.0);
        if n != 0.0 {
            Some(num_to_value(n))
        } else {
            None
        }
    });
    let remote_port: Option<Value> = mget(&sub, "remotePort").and_then(|rp| {
        let n = to_number(Some(rp), 0.0);
        if n > 0.0 {
            Some(num_to_value(n))
        } else {
            None
        }
    });

    let has_lip = local_ip.as_deref().map(|s| !s.is_empty()).unwrap_or(false);
    let has_lp = local_port.as_ref().map(js_truthy).unwrap_or(false);
    let local_addr = if has_lip || has_lp {
        let lip = local_ip.clone().unwrap_or_default();
        let lp = local_port
            .as_ref()
            .filter(|v| js_truthy(v))
            .map(js_str_of)
            .unwrap_or_default();
        format!("{lip}:{lp}")
    } else {
        String::new()
    };

    let domains = to_str_list(mget(&sub, "customDomains"));
    let remote_addr = domains
        .as_ref()
        .filter(|d| !d.is_empty())
        .map(|d| d[0].clone())
        .or_else(|| remote_port.as_ref().map(|rp| format!(":{}", js_str_of(rp))))
        .unwrap_or_default();

    let enabled_false = mget(&sub, "enabled").and_then(|v| v.as_bool()) == Some(false);
    let mut p = Map::new();
    p.insert(
        "name".to_string(),
        Value::String(mget(&clean, "name").filter(|v| js_truthy(v)).map(js_str_of).unwrap_or_default()),
    );
    p.insert("type".to_string(), Value::String(type_str));
    p.insert(
        "status".to_string(),
        Value::String(if enabled_false { "disabled" } else { "running" }.to_string()),
    );
    p.insert("localAddr".to_string(), Value::String(local_addr));
    p.insert("remoteAddr".to_string(), Value::String(remote_addr));
    p.insert("curConns".to_string(), json!(0));
    p.insert("todayTrafficIn".to_string(), json!(0));
    p.insert("todayTrafficOut".to_string(), json!(0));
    p.insert("source".to_string(), Value::String("store".to_string()));
    p.insert("raw".to_string(), def.clone());
    p.insert("config".to_string(), clean);

    if let Some(Value::Object(extra_map)) = extra {
        for (k, v) in extra_map {
            p.insert(k.clone(), v.clone());
        }
    }

    if let Some(lip) = local_ip {
        p.insert("localIP".to_string(), Value::String(lip));
    }
    if let Some(lp) = local_port {
        p.insert("localPort".to_string(), lp);
    }
    if let Some(rp) = remote_port {
        p.insert("remotePort".to_string(), rp);
    }
    if let Some(dom) = domains {
        p.insert(
            "customDomains".to_string(),
            Value::Array(dom.into_iter().map(Value::String).collect()),
        );
    }
    if let Some(sd) = mget(&sub, "subdomain").filter(|v| js_truthy(v)) {
        p.insert("subdomain".to_string(), Value::String(js_str_of(sd)));
    }
    if let Some(mux) = mget(&sub, "multiplexer").filter(|v| js_truthy(v)) {
        p.insert("multiplexer".to_string(), Value::String(js_str_of(mux)));
    }
    if let Some(sk) = mget(&sub, "secretKey") {
        p.insert("secretKey".to_string(), Value::String(js_str_of(sk)));
    }
    if let Some(au) = mget(&sub, "allowUsers").filter(|v| js_truthy(v)) {
        p.insert("allowUsers".to_string(), au.clone());
    }
    if let Some(en) = mget(&sub, "enabled") {
        p.insert("enabled".to_string(), Value::Bool(js_truthy(en)));
    }
    if let Some(plugin) = mget(&sub, "plugin").filter(|v| is_plain_obj(Some(v))) {
        if let Some(pt) = mget(plugin, "type").filter(|v| js_truthy(v)) {
            p.insert("plugin".to_string(), Value::String(js_str_of(pt)));
        }
    }

    Value::Object(p)
}

// ---------------------------------------------------------------------------
// Visitor
// ---------------------------------------------------------------------------

/// Port of `extractVisitorFlat(input, type?)` (depth = 0 at top level).
pub fn extract_visitor_flat(input: &Value, visitor_type: Option<&str>) -> Value {
    extract_visitor_flat_depth(input, visitor_type, 0)
}

fn extract_visitor_flat_depth(input: &Value, visitor_type: Option<&str>, depth: usize) -> Value {
    if !is_plain_obj(Some(input)) || depth > 3 {
        return Value::Object(Map::new());
    }
    let t = match visitor_type {
        Some(vt) if !vt.is_empty() => vt.to_string(),
        _ => js_string_or_empty(mget(input, "type")),
    }
    .to_lowercase();

    let mut out = Map::new();
    for wrap_key in ["raw", "conf"] {
        if let Some(w) = mget(input, wrap_key).filter(|v| is_plain_obj(Some(v))) {
            let sub = extract_visitor_flat_depth(
                w,
                if t.is_empty() { None } else { Some(t.as_str()) },
                depth + 1,
            );
            object_assign(&mut out, sub);
        }
    }
    if let Some(cfg) = mget(input, "config").filter(|v| is_plain_obj(Some(v))) {
        let has_cfg_type = js_truthy(get_or_null(mget(cfg, "type")));
        let has_cfg_sub = !t.is_empty() && is_plain_obj(mget(cfg, &t));
        if has_cfg_type || has_cfg_sub {
            let sub = extract_visitor_flat_depth(
                cfg,
                if t.is_empty() { None } else { Some(t.as_str()) },
                depth + 1,
            );
            object_assign(&mut out, sub);
        }
    }

    let direct: &[(&str, &[&str])] = &[
        ("serverName", &["serverName", "server_name"]),
        ("serverUser", &["serverUser", "server_user"]),
        ("secretKey", &["secretKey", "secret_key", "sk"]),
        ("bindAddr", &["bindAddr", "bind_addr"]),
        ("bindPort", &["bindPort", "bind_port"]),
        ("protocol", &["protocol"]),
        ("keepTunnelOpen", &["keepTunnelOpen", "keep_tunnel_open"]),
        ("maxRetriesAnHour", &["maxRetriesAnHour", "max_retries_an_hour"]),
        ("minRetryInterval", &["minRetryInterval", "min_retry_interval"]),
        ("fallbackTo", &["fallbackTo", "fallback_to"]),
        ("fallbackTimeoutMs", &["fallbackTimeoutMs", "fallback_timeout_ms"]),
    ];
    for (key, keys) in direct {
        if let Some(v) = pick(input, keys) {
            if v.is_null() || !not_empty_str(v) {
                continue;
            }
            let out_v = match *key {
                "bindPort" | "maxRetriesAnHour" | "minRetryInterval" | "fallbackTimeoutMs" => {
                    to_number_value(Some(v))
                }
                "keepTunnelOpen" => Value::Bool(js_truthy(v)),
                _ => Value::String(js_str_of(v).trim().to_string()),
            };
            out.insert(key.to_string(), out_v);
        }
    }
    if let Some(enabled) = mget(input, "enabled").and_then(|v| v.as_bool()) {
        out.insert("enabled".to_string(), Value::Bool(enabled));
    }
    if let Some(transport) = mget(input, "transport").filter(|v| is_plain_obj(Some(v))) {
        out.insert("transport".to_string(), transport.clone());
    }

    if !t.is_empty() && is_plain_obj(mget(input, &t)) {
        let sub = extract_visitor_flat_depth(mget(input, &t).unwrap(), Some(&t), depth + 1);
        object_assign(&mut out, sub);
    } else if t.is_empty() {
        for vt in VISITOR_TYPES {
            if is_plain_obj(mget(input, vt)) {
                let sub = extract_visitor_flat_depth(mget(input, vt).unwrap(), Some(vt), depth + 1);
                object_assign(&mut out, sub);
                break;
            }
        }
    }

    Value::Object(out)
}

/// Port of `buildVisitorDefinition(input, { fallbackType, base })`.
///
/// Infallible like TS. `fallback_type` defaults to `"stcp"` when `None` or empty.
pub fn build_visitor_definition(
    input: &Value,
    fallback_type: Option<&str>,
    base: Option<&Value>,
) -> Value {
    let base_type = if is_plain_obj(base) {
        mget(get_or_null(base), "type")
            .filter(|v| js_truthy(v))
            .map(js_str_of)
            .map(|s| s.to_lowercase())
            .unwrap_or_default()
    } else {
        String::new()
    };
    let in_type = if input.is_object() {
        mget(input, "type")
            .filter(|v| js_truthy(v))
            .map(js_str_of)
            .map(|s| s.trim().to_lowercase())
            .unwrap_or_default()
    } else {
        String::new()
    };
    let raw_type = mget(input, "raw")
        .filter(|v| is_plain_obj(Some(v)))
        .and_then(|r| mget(r, "type"))
        .filter(|v| js_truthy(v))
        .map(js_str_of)
        .map(|s| s.to_lowercase())
        .unwrap_or_default();

    let fb_type = fallback_type
        .filter(|s| !s.is_empty())
        .map(|s| s.to_lowercase())
        .unwrap_or_else(|| "stcp".to_string());
    let type_str = if !in_type.is_empty() {
        in_type
    } else if !base_type.is_empty() {
        base_type.clone()
    } else if !raw_type.is_empty() {
        raw_type
    } else {
        fb_type
    };

    let type_changed = !base_type.is_empty() && type_str != base_type;
    let base_flat = match base {
        Some(b) if js_truthy(b) && !type_changed => extract_visitor_flat(b, None),
        _ => Value::Object(Map::new()),
    };
    let mut merged = base_flat.as_object().cloned().unwrap_or_default();
    let in_flat = extract_visitor_flat(input, Some(&type_str));
    object_assign(&mut merged, in_flat);
    let merged_val = Value::Object(merged);

    let name_raw = resolve_name_raw(input, base);
    let name = name_raw.trim().to_string();

    let mut sub = Map::new();
    let server_name = mget(&merged_val, "serverName")
        .map(js_str_of)
        .unwrap_or_default();
    sub.insert(
        "serverName".to_string(),
        Value::String(server_name.trim().to_string()),
    );
    if let Some(su) = mget(&merged_val, "serverUser").filter(|v| js_truthy(v)) {
        sub.insert(
            "serverUser".to_string(),
            Value::String(js_str_of(su).trim().to_string()),
        );
    }
    let bind_addr = mget(&merged_val, "bindAddr")
        .filter(|v| js_truthy(v))
        .map(|v| js_str_of(v).trim().to_string())
        .unwrap_or_else(|| "127.0.0.1".to_string());
    sub.insert("bindAddr".to_string(), Value::String(bind_addr));
    if let Some(bp) = mget(&merged_val, "bindPort") {
        if not_empty_str(bp) {
            sub.insert("bindPort".to_string(), to_number_value(Some(bp)));
        }
    }
    if let Some(sk) = mget(&merged_val, "secretKey") {
        sub.insert("secretKey".to_string(), Value::String(js_str_of(sk)));
    }
    if let Some(enabled) = mget(&merged_val, "enabled").and_then(|v| v.as_bool()) {
        sub.insert("enabled".to_string(), Value::Bool(enabled));
    }

    if type_str == "xtcp" {
        let proto = mget(&merged_val, "protocol")
            .filter(|v| js_truthy(v))
            .map(|v| js_str_of(v).trim().to_lowercase())
            .unwrap_or_else(|| "quic".to_string());
        sub.insert("protocol".to_string(), Value::String(proto));
        if let Some(kto) = mget(&merged_val, "keepTunnelOpen").and_then(|v| v.as_bool()) {
            sub.insert("keepTunnelOpen".to_string(), Value::Bool(kto));
        }
        for k in ["maxRetriesAnHour", "minRetryInterval", "fallbackTimeoutMs"] {
            if let Some(v) = mget(&merged_val, k) {
                if not_empty_str(v) {
                    sub.insert(k.to_string(), to_number_value(Some(v)));
                }
            }
        }
        if let Some(ft) = mget(&merged_val, "fallbackTo") {
            if js_truthy(ft) && !js_str_of(ft).trim().is_empty() {
                sub.insert(
                    "fallbackTo".to_string(),
                    Value::String(js_str_of(ft).trim().to_string()),
                );
            }
        }
    }

    let mut root = Map::new();
    root.insert("name".to_string(), Value::String(name));
    root.insert("type".to_string(), Value::String(type_str.clone()));
    root.insert(type_str, Value::Object(sub));
    Value::Object(root)
}

/// Port of `validateVisitorDefinition(visitor)` (default opts).
pub fn validate_visitor_definition(input: &Value) -> CoreResult<Value> {
    validate_visitor_definition_opts(input, false, None)
}

/// Port of `validateVisitorDefinition(visitor, { isUpdate, urlName })`.
pub fn validate_visitor_definition_opts(
    input: &Value,
    is_update: bool,
    url_name: Option<&str>,
) -> CoreResult<Value> {
    if !is_plain_obj(Some(input)) {
        return Err(bad_request("Visitor 配置必须是 JSON 对象"));
    }
    let name = assert_valid_name(mget(input, "name"), "Visitor")?;
    let type_str = js_string_or_empty(mget(input, "type")).trim().to_lowercase();
    if !is_visitor_type(&type_str) {
        let shown = if type_str.is_empty() { "(空)" } else { type_str.as_str() };
        return Err(bad_request(format!(
            "不支持的 Visitor 类型：{shown}（仅支持 {}）",
            VISITOR_TYPES.join(" / ")
        )));
    }
    if is_update {
        if let Some(un) = url_name.filter(|s| !s.is_empty()) {
            if un != name {
                return Err(bad_request(format!(
                    "URL 中的 visitor 名称（{un}）必须与请求体中的 name（{name}）一致"
                )));
            }
        }
    }

    let mut obj = input.as_object().cloned().unwrap_or_default();
    obj.insert("name".to_string(), Value::String(name.clone()));
    obj.insert("type".to_string(), Value::String(type_str.clone()));
    let mut def = build_visitor_definition(&Value::Object(obj), None, None);
    if let Some(m) = def.as_object_mut() {
        m.insert("name".to_string(), Value::String(name.clone()));
    }

    let sub = mget(&def, &type_str).cloned().unwrap_or_else(|| json!({}));
    if !js_truthy(get_or_null(mget(&sub, "serverName"))) {
        return Err(bad_request(format!(
            "Visitor {name} 必须填写要访问的目标代理名 serverName"
        )));
    }
    let bp_val = mget(&sub, "bindPort");
    if bp_val.is_none() || bp_val.map(|v| v.is_null() || !not_empty_str(v)).unwrap_or(true) {
        return Err(bad_request(format!(
            "Visitor {name} 必须填写本地监听端口 bindPort"
        )));
    }
    let bp = js_to_number(get_or_null(bp_val));
    let is_int = bp.is_finite() && bp.fract() == 0.0;
    if !is_int || bp == 0.0 || !(-65535.0..=65535.0).contains(&bp) {
        return Err(bad_request(format!(
            "Visitor {name} 的 bindPort 必须是 -65535~65535 之间的非零整数（正数端口监听，负数表示不监听仅接收重定向）"
        )));
    }
    if type_str == "sudp" && !(1.0..=65535.0).contains(&bp) {
        return Err(bad_request(format!(
            "SUDP Visitor {name} 的 bindPort 必须是 1-65535（SUDP 不支持负数 bindPort）"
        )));
    }
    if type_str == "xtcp" {
        if let Some(proto) = mget(&sub, "protocol").filter(|v| js_truthy(v)) {
            let ok = proto
                .as_str()
                .map(|s| matches!(s, "kcp" | "quic"))
                .unwrap_or(false);
            if !ok {
                return Err(bad_request(format!(
                    "XTCP Visitor {name} 的 protocol 只能是 quic 或 kcp"
                )));
            }
        }
    }

    Ok(def)
}

/// Port of `flattenVisitorDefinition(def)` (infallible like TS).
pub fn flatten_visitor_definition(def: &Value) -> Value {
    let clean = build_visitor_definition(def, None, None);
    let type_str = mget(&clean, "type")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let name = mget(&clean, "name").cloned().unwrap_or_else(|| json!(""));
    let mut out = Map::new();
    out.insert("name".to_string(), name);
    out.insert("type".to_string(), Value::String(type_str.clone()));
    if let Some(sub) = mget(&clean, &type_str).and_then(|v| v.as_object()) {
        for (k, v) in sub {
            out.insert(k.clone(), v.clone());
        }
    }
    Value::Object(out)
}

/// Port of `visitorToTomlItem(input, withDefaults = false, fallbackType?)` as a JSON object.
pub fn visitor_to_toml_item(
    input: &Value,
    with_defaults: bool,
    fallback_type: Option<&str>,
) -> Value {
    let type_str = {
        let chosen = mget(input, "type")
            .filter(|v| js_truthy(v))
            .map(js_str_of)
            .or_else(|| {
                mget(input, "raw")
                    .and_then(|r| mget(r, "type"))
                    .filter(|v| js_truthy(v))
                    .map(js_str_of)
            })
            .or_else(|| fallback_type.filter(|s| !s.is_empty()).map(|s| s.to_string()))
            .unwrap_or_else(|| "stcp".to_string());
        chosen.to_lowercase()
    };
    let flat = extract_visitor_flat(input, Some(&type_str));
    let mut out = Map::new();

    if with_defaults {
        out.insert(
            "serverName".to_string(),
            mget(&flat, "serverName").cloned().unwrap_or_else(|| json!("")),
        );
        if let Some(su) = mget(&flat, "serverUser").filter(|v| js_truthy(v)) {
            out.insert("serverUser".to_string(), su.clone());
        }
        out.insert(
            "bindAddr".to_string(),
            mget(&flat, "bindAddr")
                .filter(|v| js_truthy(v))
                .cloned()
                .unwrap_or_else(|| json!("127.0.0.1")),
        );
        if defined(mget(&flat, "bindPort")) {
            out.insert("bindPort".to_string(), mget(&flat, "bindPort").unwrap().clone());
        }
        if defined(mget(&flat, "secretKey")) {
            out.insert("secretKey".to_string(), mget(&flat, "secretKey").unwrap().clone());
        }
        if type_str == "xtcp" {
            out.insert(
                "protocol".to_string(),
                mget(&flat, "protocol")
                    .filter(|v| js_truthy(v))
                    .cloned()
                    .unwrap_or_else(|| json!("quic")),
            );
            if defined(mget(&flat, "keepTunnelOpen")) {
                out.insert(
                    "keepTunnelOpen".to_string(),
                    mget(&flat, "keepTunnelOpen").unwrap().clone(),
                );
            }
            for k in ["maxRetriesAnHour", "minRetryInterval", "fallbackTimeoutMs"] {
                if defined(mget(&flat, k)) {
                    out.insert(k.to_string(), mget(&flat, k).unwrap().clone());
                }
            }
            if let Some(ft) = mget(&flat, "fallbackTo").filter(|v| js_truthy(v)) {
                out.insert("fallbackTo".to_string(), ft.clone());
            }
        }
        if let Some(en) = mget(&flat, "enabled").and_then(|v| v.as_bool()) {
            out.insert("enabled".to_string(), Value::Bool(en));
        }
    } else {
        object_assign(&mut out, flat);
    }

    let name = mget(input, "name")
        .map(js_str_of)
        .unwrap_or_default();
    let mut ordered = Map::new();
    ordered.insert("name".to_string(), Value::String(name));
    ordered.insert("type".to_string(), Value::String(type_str));
    for (k, v) in &out {
        if k != "name" {
            ordered.insert(k.clone(), v.clone());
        }
    }
    Value::Object(ordered)
}

/// TOML-ready `toml::Value::Table` version of [`visitor_to_toml_item`].
pub fn visitor_to_toml_value(
    input: &Value,
    with_defaults: bool,
    fallback_type: Option<&str>,
) -> CoreResult<toml::Value> {
    json_to_toml(&visitor_to_toml_item(input, with_defaults, fallback_type))
        .ok_or_else(|| CoreError::internal("Visitor TOML 项转换失败"))
}

/// Port of `normalizeVisitorDto(input, defaultSource?)`.
pub fn normalize_visitor_dto(input: &Value, default_source: Option<&str>) -> Value {
    let source = default_source
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .or_else(|| {
            mget(input, "source")
                .filter(|v| js_truthy(v))
                .map(js_str_of)
        })
        .unwrap_or_else(|| "file".to_string());
    let cfg = build_visitor_definition(input, None, None);
    let type_str = mget(&cfg, "type")
        .filter(|v| js_truthy(v))
        .map(js_str_of)
        .unwrap_or_else(|| "stcp".to_string());
    let sub = mget(&cfg, &type_str)
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));
    let enabled = mget(&sub, "enabled").and_then(|v| v.as_bool()) != Some(false);
    let status = if !enabled {
        "disabled"
    } else if source == "store" {
        "running"
    } else {
        "configured"
    };

    let raw = if let Some(r) = mget(input, "raw").filter(|v| is_plain_obj(Some(v))) {
        r.clone()
    } else if input.is_object() {
        input.clone()
    } else {
        json!({})
    };

    let mut dto = Map::new();
    dto.insert(
        "name".to_string(),
        Value::String(mget(&cfg, "name").filter(|v| js_truthy(v)).map(js_str_of).unwrap_or_default()),
    );
    dto.insert("type".to_string(), Value::String(type_str));
    dto.insert(
        "serverName".to_string(),
        Value::String(mget(&sub, "serverName").filter(|v| js_truthy(v)).map(js_str_of).unwrap_or_default()),
    );
    dto.insert(
        "bindAddr".to_string(),
        Value::String(
            mget(&sub, "bindAddr")
                .filter(|v| js_truthy(v))
                .map(js_str_of)
                .unwrap_or_else(|| "127.0.0.1".to_string()),
        ),
    );
    dto.insert("status".to_string(), Value::String(status.to_string()));
    dto.insert("source".to_string(), Value::String(source));
    dto.insert("raw".to_string(), raw);
    dto.insert("config".to_string(), cfg);

    if let Some(su) = mget(&sub, "serverUser").filter(|v| js_truthy(v)) {
        dto.insert("serverUser".to_string(), Value::String(js_str_of(su)));
    }
    if let Some(sk) = mget(&sub, "secretKey") {
        dto.insert("secretKey".to_string(), Value::String(js_str_of(sk)));
    }
    if let Some(bp) = mget(&sub, "bindPort") {
        dto.insert("bindPort".to_string(), to_number_value(Some(bp)));
    }
    if let Some(en) = mget(&sub, "enabled") {
        dto.insert("enabled".to_string(), Value::Bool(js_truthy(en)));
    }
    if let Some(p) = mget(&sub, "protocol").filter(|v| js_truthy(v)) {
        dto.insert("protocol".to_string(), Value::String(js_str_of(p)));
    }
    if let Some(k) = mget(&sub, "keepTunnelOpen") {
        dto.insert("keepTunnelOpen".to_string(), Value::Bool(js_truthy(k)));
    }
    for k in ["maxRetriesAnHour", "minRetryInterval", "fallbackTimeoutMs"] {
        if let Some(v) = mget(&sub, k) {
            dto.insert(k.to_string(), to_number_value(Some(v)));
        }
    }
    if let Some(ft) = mget(&sub, "fallbackTo").filter(|v| js_truthy(v)) {
        dto.insert("fallbackTo".to_string(), Value::String(js_str_of(ft)));
    }

    Value::Object(dto)
}

// ---------------------------------------------------------------------------
// Client TOML semantic validation
// ---------------------------------------------------------------------------

/// Port of `validateClientTomlSemantics(parsed)`.
/// Accepts either `&toml::Value` or `&serde_json::Value` (anything `Serialize`).
pub fn validate_client_toml_semantics<T: Serialize + ?Sized>(parsed: &T) -> CoreResult<()> {
    let json = serde_json::to_value(parsed).map_err(|e| bad_request(e.to_string()))?;
    validate_client_toml_semantics_json(&json)
}

/// Non-generic `serde_json::Value` entry point for `validateClientTomlSemantics`.
pub fn validate_client_toml_semantics_json(parsed: &Value) -> CoreResult<()> {
    for key in ["proxies", "visitors"] {
        let arr_val = match parsed.get(key) {
            Some(v) => v,
            None => continue,
        };
        let arr = arr_val
            .as_array()
            .ok_or_else(|| bad_request(format!("{key} 必须是数组（[[{key}]] 表数组）")))?;
        let mut seen: HashSet<String> = HashSet::new();
        for (idx, item) in arr.iter().enumerate() {
            if !item.is_object() {
                return Err(bad_request(format!("{key}[{idx}] 必须是表对象")));
            }
            let label = format!("{key}[{idx}]");
            let name = js_string_or_empty(mget(item, "name")).trim().to_string();
            if name.is_empty() {
                return Err(bad_request(format!("{label} 缺少 name")));
            }
            if seen.contains(&name) {
                return Err(bad_request(format!("{key} 中存在重复名称：{name}")));
            }
            seen.insert(name.clone());

            let type_str = js_string_or_empty(mget(item, "type")).trim().to_lowercase();
            if key == "proxies" {
                if !is_proxy_type(&type_str) {
                    return Err(bad_request(format!(
                        "代理 {name} 的 type「{type_str}」非法（支持 {}）",
                        proxy_types_joined()
                    )));
                }
                if is_plain_obj(mget(item, &type_str)) {
                    return Err(bad_request(format!(
                        "代理 {name} 在 TOML 中应直接平铺字段（如 localPort = 22），不要把配置嵌套在 [proxies.{type_str}] 子表里（嵌套块仅用于 Store HTTP API）"
                    )));
                }
            } else {
                if !is_visitor_type(&type_str) {
                    return Err(bad_request(format!(
                        "Visitor {name} 的 type「{type_str}」非法（仅支持 stcp / sudp / xtcp）"
                    )));
                }
                if is_plain_obj(mget(item, &type_str)) {
                    return Err(bad_request(format!(
                        "Visitor {name} 在 TOML [[visitors]] 中应直接平铺 serverName / bindPort 等字段，不要嵌套 [visitors.{type_str}]"
                    )));
                }
                if js_string_or_empty(mget(item, "serverName")).trim().is_empty() {
                    return Err(bad_request(format!(
                        "Visitor {name} 缺少必填字段 serverName"
                    )));
                }
                let bp = match mget(item, "bindPort") {
                    Some(v) => js_to_number(v),
                    None => f64::NAN,
                };
                if !bp.is_finite() || bp.fract() != 0.0 || bp == 0.0 {
                    return Err(bad_request(format!(
                        "Visitor {name} 的 bindPort 必须是非零整数"
                    )));
                }
            }
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Normalize hooks for `toml::deep_merge_client_toml` (batch.ts config.merge style)
// ---------------------------------------------------------------------------

fn toml_item_to_toml(item: &toml::Value, is_proxy: bool, with_defaults: bool) -> toml::Value {
    let json = toml_to_json(item);
    let out = if is_proxy {
        proxy_to_toml_item(&json, with_defaults, None)
    } else {
        visitor_to_toml_item(&json, with_defaults, None)
    };
    json_to_toml(&out).unwrap_or_else(|| toml::Value::Table(toml::Table::new()))
}

/// `(item) => proxyToTomlItem(item, false)` as a `toml::Value -> toml::Value` hook.
pub fn normalize_proxy_patch_toml(item: &toml::Value) -> toml::Value {
    toml_item_to_toml(item, true, false)
}

/// `(item) => proxyToTomlItem(item, true)` as a `toml::Value -> toml::Value` hook.
pub fn normalize_proxy_new_toml(item: &toml::Value) -> toml::Value {
    toml_item_to_toml(item, true, true)
}

/// `(item) => visitorToTomlItem(item, false)` as a `toml::Value -> toml::Value` hook.
pub fn normalize_visitor_patch_toml(item: &toml::Value) -> toml::Value {
    toml_item_to_toml(item, false, false)
}

/// `(item) => visitorToTomlItem(item, true)` as a `toml::Value -> toml::Value` hook.
pub fn normalize_visitor_new_toml(item: &toml::Value) -> toml::Value {
    toml_item_to_toml(item, false, true)
}

/// Closure-friendly fn-item constructors for `deep_merge_client_toml_dyn` callers.
pub fn default_proxy_patch_hook() -> fn(&toml::Value) -> toml::Value {
    normalize_proxy_patch_toml
}
pub fn default_proxy_new_hook() -> fn(&toml::Value) -> toml::Value {
    normalize_proxy_new_toml
}
pub fn default_visitor_patch_hook() -> fn(&toml::Value) -> toml::Value {
    normalize_visitor_patch_toml
}
pub fn default_visitor_new_hook() -> fn(&toml::Value) -> toml::Value {
    normalize_visitor_new_toml
}
