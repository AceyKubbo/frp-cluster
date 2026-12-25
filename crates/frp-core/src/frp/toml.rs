//! TOML parsing, stringification, deep merge and client-config merge helpers.
//!
//! Pure Rust port of `server/toml.ts`. Uses `toml::Value` natively so TOML
//! datetimes (`Value::Datetime`) are preserved without converting through JSON.

use std::collections::HashSet;

use serde_json::Value as JsonValue;

use crate::error::{CoreError, CoreResult};

pub use crate::frp::definitions::{
    validate_client_toml_semantics, validate_client_toml_semantics_json,
};
use crate::frp::definitions::{
    normalize_proxy_new_toml, normalize_proxy_patch_toml, normalize_visitor_new_toml,
    normalize_visitor_patch_toml, num_to_value,
};

pub type NormalizeFn<'a> = dyn Fn(&toml::Value) -> toml::Value + 'a;

/// Options for `deep_merge_client_toml_with_options` (`merge_list_by_name` defaults to true).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClientMergeOptions {
    pub merge_list_by_name: bool,
}

impl Default for ClientMergeOptions {
    fn default() -> Self {
        Self {
            merge_list_by_name: true,
        }
    }
}

// ---------------------------------------------------------------------------
// Parse / validate / conversions
// ---------------------------------------------------------------------------

/// Parse TOML text into a `toml::Value::Table` (native datetime types preserved).
/// On syntax error returns `CoreError::bad_request` with the parser message
/// (mirrors TS `parseToml` throwing raw parser error message).
pub fn parse_toml(content: &str) -> CoreResult<toml::Value> {
    let parsed: toml::Value =
        toml::from_str(content).map_err(|e| CoreError::bad_request(e.to_string()))?;
    if !parsed.is_table() {
        return Err(CoreError::bad_request("TOML 内容必须为表结构"));
    }
    Ok(parsed)
}

/// Parse TOML and wrap syntax errors with `TOML 解析失败：` prefix (matches TS `validateToml`).
pub fn validate_toml(content: &str) -> CoreResult<toml::Value> {
    parse_toml(content)
        .map_err(|e| CoreError::bad_request(format!("TOML 解析失败：{}", e.message)))
}

/// `toPlainValue` for `toml::Value` (TOML itself has no null/undefined, so always `Some`,
/// arrays/tables are recursively cloned preserving `Datetime` values).
pub fn to_plain_toml(value: &toml::Value) -> Option<toml::Value> {
    match value {
        toml::Value::Array(arr) => Some(toml::Value::Array(
            arr.iter().filter_map(to_plain_toml).collect(),
        )),
        toml::Value::Table(tbl) => {
            let mut out = toml::Table::new();
            for (k, v) in tbl.iter() {
                if let Some(cv) = to_plain_toml(v) {
                    out.insert(k.clone(), cv);
                }
            }
            Some(toml::Value::Table(out))
        }
        other => Some(other.clone()),
    }
}

/// `toPlainValue` for JSON inputs (`Null` -> `None`, null object fields and array items removed).
pub fn to_plain_json(value: &JsonValue) -> Option<JsonValue> {
    match value {
        JsonValue::Null => None,
        JsonValue::Array(arr) => Some(JsonValue::Array(
            arr.iter().filter_map(to_plain_json).collect(),
        )),
        JsonValue::Object(map) => {
            let mut out = serde_json::Map::new();
            for (k, v) in map.iter() {
                if let Some(cv) = to_plain_json(v) {
                    out.insert(k.clone(), cv);
                }
            }
            Some(JsonValue::Object(out))
        }
        other => Some(other.clone()),
    }
}

/// Convert JSON value to `toml::Value`, dropping `Null` object entries and array items
/// (`toPlainValue` semantics; returns `None` for `JsonValue::Null`).
pub fn json_to_toml(value: &JsonValue) -> Option<toml::Value> {
    match value {
        JsonValue::Null => None,
        JsonValue::Bool(b) => Some(toml::Value::Boolean(*b)),
        JsonValue::Number(n) => {
            if let Some(i) = n.as_i64() {
                Some(toml::Value::Integer(i))
            } else if let Some(u) = n.as_u64() {
                if u <= i64::MAX as u64 {
                    Some(toml::Value::Integer(u as i64))
                } else {
                    Some(toml::Value::Float(u as f64))
                }
            } else {
                n.as_f64().map(toml::Value::Float)
            }
        }
        JsonValue::String(s) => Some(toml::Value::String(s.clone())),
        JsonValue::Array(arr) => Some(toml::Value::Array(
            arr.iter().filter_map(json_to_toml).collect(),
        )),
        JsonValue::Object(map) => {
            let mut out = toml::Table::new();
            for (k, v) in map.iter() {
                if let Some(tv) = json_to_toml(v) {
                    out.insert(k.clone(), tv);
                }
            }
            Some(toml::Value::Table(out))
        }
    }
}

/// Convert `toml::Value` to `serde_json::Value`.
/// `Datetime` values become their native TOML string representation (`dt.to_string()`);
/// non-finite floats (`nan`, `inf`) become JSON `null` (JSON cannot represent them).
pub fn toml_to_json(value: &toml::Value) -> JsonValue {
    match value {
        toml::Value::String(s) => JsonValue::String(s.clone()),
        toml::Value::Integer(i) => JsonValue::Number((*i).into()),
        toml::Value::Float(f) => num_to_value(*f),
        toml::Value::Boolean(b) => JsonValue::Bool(*b),
        toml::Value::Datetime(dt) => JsonValue::String(dt.to_string()),
        toml::Value::Array(arr) => JsonValue::Array(arr.iter().map(toml_to_json).collect()),
        toml::Value::Table(tbl) => {
            let mut out = serde_json::Map::new();
            for (k, v) in tbl.iter() {
                out.insert(k.clone(), toml_to_json(v));
            }
            JsonValue::Object(out)
        }
    }
}

// ---------------------------------------------------------------------------
// Frpc topology fields (serverAddr / serverPort / clientID)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct FrpcTopologyConfig {
    pub server_addr: String,
    pub server_port: i64,
    pub client_id: String,
}

fn topology_str_from_toml(tbl: &toml::Table, keys: &[&str]) -> String {
    for key in keys {
        match tbl.get(*key) {
            Some(toml::Value::String(s)) => {
                let t = s.trim();
                if !t.is_empty() {
                    return t.to_string();
                }
            }
            Some(toml::Value::Integer(n)) => return n.to_string(),
            _ => {}
        }
    }
    String::new()
}

fn topology_port_from_toml(tbl: &toml::Table, keys: &[&str]) -> i64 {
    for key in keys {
        match tbl.get(*key) {
            Some(toml::Value::Integer(n)) if (1..=65535).contains(n) => return *n,
            Some(toml::Value::String(s)) => {
                if let Ok(n) = s.trim().parse::<i64>() {
                    if (1..=65535).contains(&n) {
                        return n;
                    }
                }
            }
            _ => {}
        }
    }
    0
}

fn strip_ini_comment(line: &str) -> &str {
    let bytes = line.as_bytes();
    let mut quote: Option<u8> = None;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == q {
                quote = None;
            }
        } else if b == b'"' || b == b'\'' {
            quote = Some(b);
        } else if (b == b'#' || b == b';') && (i == 0 || bytes[i - 1].is_ascii_whitespace()) {
            return line[..i].trim_end();
        }
        i += 1;
    }
    line
}

fn unquote_ini_value(v: &str) -> String {
    let t = v.trim();
    let bytes = t.as_bytes();
    if bytes.len() >= 2
        && ((bytes[0] == b'"' && bytes[bytes.len() - 1] == b'"')
            || (bytes[0] == b'\'' && bytes[bytes.len() - 1] == b'\''))
    {
        return t[1..t.len() - 1].to_string();
    }
    t.to_string()
}

fn ini_lookup<'a>(map: &'a std::collections::HashMap<String, String>, keys: &[&str]) -> &'a str {
    for key in keys {
        if let Some(v) = map.get(*key) {
            if !v.is_empty() {
                return v.as_str();
            }
        }
    }
    ""
}

fn parse_frpc_topology_ini(content: &str) -> FrpcTopologyConfig {
    let mut section = String::new();
    let mut root = std::collections::HashMap::<String, String>::new();
    let mut common = std::collections::HashMap::<String, String>::new();

    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            section = line[1..line.len() - 1].trim().to_ascii_lowercase();
            continue;
        }
        let cleaned = strip_ini_comment(line);
        let Some((raw_k, raw_v)) = cleaned.split_once('=') else {
            continue;
        };
        let key = unquote_ini_value(raw_k).to_ascii_lowercase();
        let val = unquote_ini_value(raw_v);
        if section.is_empty() {
            root.insert(key, val);
        } else if section == "common" {
            common.insert(key, val);
        }
    }

    let pick_str = |keys: &[&str]| {
        let v = ini_lookup(&root, keys);
        if !v.is_empty() {
            v.to_string()
        } else {
            ini_lookup(&common, keys).to_string()
        }
    };
    let server_addr = pick_str(&["serveraddr", "server_addr"]);
    let port_raw = {
        let v = ini_lookup(&root, &["serverport", "server_port"]);
        if v.is_empty() {
            ini_lookup(&common, &["serverport", "server_port"])
        } else {
            v
        }
    };
    let server_port = port_raw.parse::<i64>().ok().filter(|p| (1..=65535).contains(p)).unwrap_or(0);
    let client_id = pick_str(&["clientid", "client_id"]);

    FrpcTopologyConfig {
        server_addr,
        server_port,
        client_id,
    }
}

fn parse_frpc_topology_toml_value(val: &toml::Value) -> Option<FrpcTopologyConfig> {
    let tbl = val.as_table()?;
    let common = tbl.get("common").and_then(|v| v.as_table());
    let pick_str = |keys: &[&str]| {
        let v = topology_str_from_toml(tbl, keys);
        if !v.is_empty() {
            v
        } else {
            common.map(|c| topology_str_from_toml(c, keys)).unwrap_or_default()
        }
    };
    let pick_port = |keys: &[&str]| {
        let p = topology_port_from_toml(tbl, keys);
        if p != 0 {
            p
        } else {
            common.map(|c| topology_port_from_toml(c, keys)).unwrap_or(0)
        }
    };
    let server_addr = pick_str(&["serverAddr", "server_addr"]);
    let server_port = pick_port(&["serverPort", "server_port"]);
    let client_id = pick_str(&["clientID", "clientId", "client_id"]);
    if server_addr.is_empty() && server_port == 0 && client_id.is_empty() {
        return None;
    }
    Some(FrpcTopologyConfig {
        server_addr,
        server_port,
        client_id,
    })
}

/// Parse `serverAddr`, `serverPort` and `clientID` from frpc TOML (or legacy INI / JSON) config text.
/// Mirrors `extractFrpcTopologyFromConfig` in `server/toml.ts`.
pub fn parse_frpc_topology_config(content: &str) -> FrpcTopologyConfig {
    let trimmed = content.trim();
    if trimmed.starts_with('{') {
        if let Ok(json_val) = serde_json::from_str::<JsonValue>(trimmed) {
            if let Some(inner) = json_val.get("content").and_then(|v| v.as_str()) {
                if let Some(nested) = parse_frpc_topology_config(inner).into_non_empty() {
                    return nested;
                }
            }
            if let Some(tbl_val) = json_to_toml(&json_val) {
                if let Some(cfg) = parse_frpc_topology_toml_value(&tbl_val) {
                    return cfg;
                }
            }
        }
    }
    if let Ok(val) = parse_toml(content) {
        if let Some(cfg) = parse_frpc_topology_toml_value(&val) {
            return cfg;
        }
    }
    parse_frpc_topology_ini(content)
}

impl FrpcTopologyConfig {
    fn into_non_empty(self) -> Option<Self> {
        if self.server_addr.is_empty() && self.server_port == 0 && self.client_id.is_empty() {
            None
        } else {
            Some(self)
        }
    }
}

// ---------------------------------------------------------------------------
// Merge
// ---------------------------------------------------------------------------

/// Port of `deepMergeToml(base, patch)` on native `toml::Value`.
/// Non-table `base` starts from `{}`; non-table `patch` leaves base unchanged.
/// Recursively merges tables, otherwise overwrites with `toPlainValue(patch[key])`.
/// Datetime values are preserved natively (never converted to strings).
pub fn deep_merge_toml(base: &toml::Value, patch: &toml::Value) -> toml::Value {
    let mut result = match base {
        toml::Value::Table(t) => toml::Value::Table(t.clone()),
        _ => toml::Value::Table(toml::Table::new()),
    };
    let pt = match patch.as_table() {
        Some(t) => t,
        None => return result,
    };
    let rt = result.as_table_mut().unwrap();
    for (key, value) in pt.iter() {
        let both_tables = value.is_table() && rt.get(key).map(|v| v.is_table()).unwrap_or(false);
        if both_tables {
            let merged = deep_merge_toml(rt.get(key).unwrap(), value);
            rt.insert(key.clone(), merged);
        } else if let Some(plain) = to_plain_toml(value) {
            rt.insert(key.clone(), plain);
        }
    }
    result
}

/// JSON counterpart of `deep_merge_toml` for callers holding JSON objects (e.g. `params.patch`)
/// where explicit JSON `null` removes a key (`toPlainValue` drops the resulting `undefined`).
pub fn deep_merge_toml_json(base: &JsonValue, patch: &JsonValue) -> JsonValue {
    let mut out = match to_plain_json(base) {
        Some(JsonValue::Object(m)) => m,
        _ => serde_json::Map::new(),
    };
    let pm = match patch.as_object() {
        Some(m) => m,
        None => return JsonValue::Object(out),
    };
    for (key, value) in pm.iter() {
        if value.is_null() {
            out.remove(key);
            continue;
        }
        if value.is_object() && out.get(key).map(|v| v.is_object()).unwrap_or(false) {
            let merged = deep_merge_toml_json(out.get(key).unwrap(), value);
            out.insert(key.clone(), merged);
        } else if let Some(pv) = to_plain_json(value) {
            out.insert(key.clone(), pv);
        }
    }
    JsonValue::Object(out)
}

fn tget<'a>(v: &'a toml::Value, key: &str) -> Option<&'a toml::Value> {
    v.as_table().and_then(|t| t.get(key))
}

fn toml_truthy(v: &toml::Value) -> bool {
    match v {
        toml::Value::Boolean(b) => *b,
        toml::Value::Integer(i) => *i != 0,
        toml::Value::Float(f) => *f != 0.0 && !f.is_nan(),
        toml::Value::String(s) => !s.is_empty(),
        toml::Value::Datetime(_) | toml::Value::Array(_) | toml::Value::Table(_) => true,
    }
}

fn toml_js_string(v: &toml::Value) -> String {
    match v {
        toml::Value::String(s) => s.clone(),
        toml::Value::Integer(i) => i.to_string(),
        toml::Value::Float(f) => {
            if f.is_finite() && f.fract() == 0.0 {
                format!("{f:.0}")
            } else {
                f.to_string()
            }
        }
        toml::Value::Boolean(b) => b.to_string(),
        toml::Value::Datetime(dt) => dt.to_string(),
        toml::Value::Array(arr) => arr
            .iter()
            .map(toml_js_string)
            .collect::<Vec<_>>()
            .join(","),
        toml::Value::Table(_) => "[object Object]".to_string(),
    }
}

/// JS `String(v || '')`.
fn toml_string_or_empty(v: Option<&toml::Value>) -> String {
    match v {
        Some(val) if toml_truthy(val) => toml_js_string(val),
        _ => String::new(),
    }
}

fn plain_toml_table(v: &toml::Value) -> toml::Value {
    to_plain_toml(v).unwrap_or_else(|| toml::Value::Table(toml::Table::new()))
}

fn merge_named_array(
    base_arr: Option<&toml::Value>,
    patch_arr: Option<&toml::Value>,
    normalize_patch: Option<&NormalizeFn<'_>>,
    normalize_new: Option<&NormalizeFn<'_>>,
) -> toml::Value {
    let mut list: Vec<toml::Value> = match base_arr.and_then(|v| v.as_array()) {
        Some(arr) => arr
            .iter()
            .filter(|x| x.is_table())
            .map(plain_toml_table)
            .collect(),
        None => Vec::new(),
    };

    let parr = match patch_arr.and_then(|v| v.as_array()) {
        Some(arr) => arr,
        None => return toml::Value::Array(list),
    };

    for raw_item in parr.iter() {
        if !raw_item.is_table() {
            continue;
        }
        let is_delete = tget(raw_item, "__delete").and_then(|v| v.as_bool()) == Some(true)
            || tget(raw_item, "_remove").and_then(|v| v.as_bool()) == Some(true);
        let name = toml_string_or_empty(tget(raw_item, "name")).trim().to_string();
        if name.is_empty() {
            continue;
        }
        let idx = list
            .iter()
            .position(|x| toml_string_or_empty(tget(x, "name")) == name);

        if is_delete {
            if let Some(i) = idx {
                list.remove(i);
            }
            continue;
        }

        let mut item = match idx {
            Some(_) => match normalize_patch {
                Some(f) => plain_toml_table(&f(raw_item)),
                None => plain_toml_table(raw_item),
            },
            None => {
                if let Some(f) = normalize_new {
                    plain_toml_table(&f(raw_item))
                } else if let Some(f) = normalize_patch {
                    plain_toml_table(&f(raw_item))
                } else {
                    plain_toml_table(raw_item)
                }
            }
        };
        if let Some(t) = item.as_table_mut() {
            t.remove("__delete");
            t.remove("_remove");
        }
        match idx {
            Some(i) => {
                list[i] = deep_merge_toml(&list[i], &item);
            }
            None => {
                list.push(item);
            }
        }
    }

    toml::Value::Array(list)
}

/// Simple client-config deep merge (`deepMergeClientToml` with `mergeListByName` and no normalize hooks).
pub fn deep_merge_client_toml(
    base: &toml::Value,
    patch: &toml::Value,
    merge_list_by_name: bool,
) -> toml::Value {
    deep_merge_client_toml_dyn(base, patch, merge_list_by_name, None, None, None, None)
}

/// Convenience wrapper taking `ClientMergeOptions`.
pub fn deep_merge_client_toml_with_options(
    base: &toml::Value,
    patch: &toml::Value,
    opts: &ClientMergeOptions,
) -> toml::Value {
    deep_merge_client_toml(base, patch, opts.merge_list_by_name)
}

/// Client deep merge with generic normalize closures. All four closures share type `F`
/// (e.g. all function pointers `fn(&toml::Value) -> toml::Value`, or use
/// `deep_merge_client_toml_dyn` for heterogeneous closures).
pub fn deep_merge_client_toml_with<F>(
    base: &toml::Value,
    patch: &toml::Value,
    merge_list_by_name: bool,
    normalize_proxy_patch: Option<&F>,
    normalize_proxy_new: Option<&F>,
    normalize_visitor_patch: Option<&F>,
    normalize_visitor_new: Option<&F>,
) -> toml::Value
where
    F: Fn(&toml::Value) -> toml::Value,
{
    deep_merge_client_toml_dyn(
        base,
        patch,
        merge_list_by_name,
        normalize_proxy_patch.map(|f| f as &NormalizeFn<'_>),
        normalize_proxy_new.map(|f| f as &NormalizeFn<'_>),
        normalize_visitor_patch.map(|f| f as &NormalizeFn<'_>),
        normalize_visitor_new.map(|f| f as &NormalizeFn<'_>),
    )
}

/// Client deep merge accepting independent `dyn Fn` normalize hooks (heterogeneous closures OK).
#[allow(clippy::too_many_arguments)]
pub fn deep_merge_client_toml_dyn(
    base: &toml::Value,
    patch: &toml::Value,
    merge_list_by_name: bool,
    normalize_proxy_patch: Option<&NormalizeFn<'_>>,
    normalize_proxy_new: Option<&NormalizeFn<'_>>,
    normalize_visitor_patch: Option<&NormalizeFn<'_>>,
    normalize_visitor_new: Option<&NormalizeFn<'_>>,
) -> toml::Value {
    let base_map = base.as_table();
    let patch_map = patch.as_table();

    let mut all_keys: Vec<&String> = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    if let Some(bm) = base_map {
        for k in bm.keys() {
            if seen.insert(k.as_str()) {
                all_keys.push(k);
            }
        }
    }
    if let Some(pm) = patch_map {
        for k in pm.keys() {
            if seen.insert(k.as_str()) {
                all_keys.push(k);
            }
        }
    }

    let mut out = toml::Table::new();
    for key in all_keys {
        let pv = patch_map.and_then(|pm| pm.get(key.as_str()));
        let bv = base_map.and_then(|bm| bm.get(key.as_str()));

        if key == "proxies"
            && merge_list_by_name
            && pv.is_some()
        {
            let merged = merge_named_array(
                bv,
                pv,
                normalize_proxy_patch,
                normalize_proxy_new,
            );
            out.insert(key.clone(), merged);
        } else if key == "visitors" && merge_list_by_name && pv.is_some() {
            let merged = merge_named_array(
                bv,
                pv,
                normalize_visitor_patch,
                normalize_visitor_new,
            );
            out.insert(key.clone(), merged);
        } else if let Some(pv_val) = pv {
            if pv_val.is_table() && bv.map(|b| b.is_table()).unwrap_or(false) {
                let merged = deep_merge_client_toml_dyn(
                    bv.unwrap(),
                    pv_val,
                    merge_list_by_name,
                    normalize_proxy_patch,
                    normalize_proxy_new,
                    normalize_visitor_patch,
                    normalize_visitor_new,
                );
                out.insert(key.clone(), merged);
            } else if let Some(plain) = to_plain_toml(pv_val) {
                out.insert(key.clone(), plain);
            }
        } else if let Some(bv_val) = bv {
            if let Some(plain) = to_plain_toml(bv_val) {
                out.insert(key.clone(), plain);
            }
        }
    }

    toml::Value::Table(out)
}

/// Standard `config.merge` behavior from `server/batch.ts`: merges by name using
/// `proxyToTomlItem(item, false/true)` and `visitorToTomlItem(item, false/true)` normalizers.
pub fn deep_merge_client_toml_flattening(
    base: &toml::Value,
    patch: &toml::Value,
    merge_list_by_name: bool,
) -> toml::Value {
    let f_pp: fn(&toml::Value) -> toml::Value = normalize_proxy_patch_toml;
    let f_pn: fn(&toml::Value) -> toml::Value = normalize_proxy_new_toml;
    let f_vp: fn(&toml::Value) -> toml::Value = normalize_visitor_patch_toml;
    let f_vn: fn(&toml::Value) -> toml::Value = normalize_visitor_new_toml;
    deep_merge_client_toml_dyn(
        base,
        patch,
        merge_list_by_name,
        Some(&f_pp),
        Some(&f_pn),
        Some(&f_vp),
        Some(&f_vn),
    )
}

// ---------------------------------------------------------------------------
// JSON deep merge for callers holding JSON `params.patch` (supports `null` deletion)
// ---------------------------------------------------------------------------

fn is_json_plain_obj(v: &JsonValue) -> bool {
    v.is_object()
}

fn json_truthy_str(v: Option<&JsonValue>) -> String {
    match v {
        Some(val) if crate::jsutil::js_truthy(val) => crate::jsutil::js_string(val),
        _ => String::new(),
    }
}

fn merge_named_json_array(
    base_arr: Option<&JsonValue>,
    patch_arr: Option<&JsonValue>,
    normalize_patch: Option<&dyn Fn(&JsonValue) -> JsonValue>,
    normalize_new: Option<&dyn Fn(&JsonValue) -> JsonValue>,
) -> Vec<JsonValue> {
    let mut list: Vec<JsonValue> = match base_arr.and_then(|v| v.as_array()) {
        Some(arr) => arr
            .iter()
            .filter(|x| is_json_plain_obj(x))
            .filter_map(|x| to_plain_json(x))
            .collect(),
        None => Vec::new(),
    };
    let parr = match patch_arr.and_then(|v| v.as_array()) {
        Some(arr) => arr,
        None => return list,
    };

    for raw_item in parr.iter() {
        if !is_json_plain_obj(raw_item) {
            continue;
        }
        let is_delete = raw_item.get("__delete").and_then(|v| v.as_bool()) == Some(true)
            || raw_item.get("_remove").and_then(|v| v.as_bool()) == Some(true);
        let name = json_truthy_str(raw_item.get("name")).trim().to_string();
        if name.is_empty() {
            continue;
        }
        let idx = list.iter().position(|x| {
            let n = json_truthy_str(x.get("name"));
            n == name
        });

        if is_delete {
            if let Some(i) = idx {
                list.remove(i);
            }
            continue;
        }

        let mut item = match idx {
            Some(_) => match normalize_patch {
                Some(f) => f(raw_item),
                None => to_plain_json(raw_item).unwrap_or_else(|| JsonValue::Object(serde_json::Map::new())),
            },
            None => {
                if let Some(f) = normalize_new {
                    f(raw_item)
                } else if let Some(f) = normalize_patch {
                    f(raw_item)
                } else {
                    to_plain_json(raw_item)
                        .unwrap_or_else(|| JsonValue::Object(serde_json::Map::new()))
                }
            }
        };
        if let Some(m) = item.as_object_mut() {
            m.remove("__delete");
            m.remove("_remove");
        }
        match idx {
            Some(i) => list[i] = deep_merge_toml_json(&list[i], &item),
            None => {
                if let Some(clean) = to_plain_json(&item) {
                    list.push(clean);
                }
            }
        }
    }
    list
}

/// JSON counterpart of `deepMergeClientToml` for callers holding JSON `params.patch`
/// (supports explicit `null` field deletion just like TS `toPlainValue` + `stringifyToml`).
pub fn deep_merge_client_toml_json(
    base: &JsonValue,
    patch: &JsonValue,
    merge_list_by_name: bool,
) -> JsonValue {
    deep_merge_client_toml_json_dyn(base, patch, merge_list_by_name, None, None, None, None)
}

/// JSON `deep_merge_client_toml` with independent JSON normalize hooks
/// (hooks receive and return `serde_json::Value` objects, e.g. `proxy_to_toml_item`).
#[allow(clippy::too_many_arguments)]
pub fn deep_merge_client_toml_json_dyn(
    base: &JsonValue,
    patch: &JsonValue,
    merge_list_by_name: bool,
    normalize_proxy_patch: Option<&dyn Fn(&JsonValue) -> JsonValue>,
    normalize_proxy_new: Option<&dyn Fn(&JsonValue) -> JsonValue>,
    normalize_visitor_patch: Option<&dyn Fn(&JsonValue) -> JsonValue>,
    normalize_visitor_new: Option<&dyn Fn(&JsonValue) -> JsonValue>,
) -> JsonValue {
    let base_map = base.as_object();
    let patch_map = patch.as_object();

    let mut all_keys: Vec<String> = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    if let Some(bm) = base_map {
        for k in bm.keys() {
            if seen.insert(k.as_str()) {
                all_keys.push(k.clone());
            }
        }
    }
    if let Some(pm) = patch_map {
        for k in pm.keys() {
            if seen.insert(k.as_str()) {
                all_keys.push(k.clone());
            }
        }
    }

    let mut out = serde_json::Map::new();
    for key in all_keys {
        let pv = patch_map.and_then(|pm| pm.get(key.as_str()));
        let bv = base_map.and_then(|bm| bm.get(key.as_str()));

        if key == "proxies" && merge_list_by_name && pv.is_some() {
            out.insert(
                key,
                JsonValue::Array(merge_named_json_array(
                    bv,
                    pv,
                    normalize_proxy_patch,
                    normalize_proxy_new,
                )),
            );
        } else if key == "visitors" && merge_list_by_name && pv.is_some() {
            out.insert(
                key,
                JsonValue::Array(merge_named_json_array(
                    bv,
                    pv,
                    normalize_visitor_patch,
                    normalize_visitor_new,
                )),
            );
        } else if let Some(pv_val) = pv {
            // TS `patch[key] !== undefined`: explicit null is not undefined and becomes `undefined` via toPlainValue (removed from output).
            if is_json_plain_obj(pv_val) && bv.map(is_json_plain_obj).unwrap_or(false) {
                let merged = deep_merge_client_toml_json_dyn(
                    bv.unwrap(),
                    pv_val,
                    merge_list_by_name,
                    normalize_proxy_patch,
                    normalize_proxy_new,
                    normalize_visitor_patch,
                    normalize_visitor_new,
                );
                out.insert(key, merged);
            } else if let Some(plain) = to_plain_json(pv_val) {
                out.insert(key, plain);
            }
            // When pv_val is Null: out has no entry -> omitted on stringify (exact TS behavior).
        } else if let Some(bv_val) = bv {
            if let Some(plain) = to_plain_json(bv_val) {
                out.insert(key, plain);
            }
        }
    }
    JsonValue::Object(out)
}

/// JSON `config.merge` equivalent from `server/batch.ts` when `params.patch` is a JSON object
/// (or pre-parsed TOML object): uses `proxyToTomlItem`/`visitorToTomlItem` normalize hooks.
pub fn deep_merge_client_toml_json_flattening(
    base: &JsonValue,
    patch: &JsonValue,
    merge_list_by_name: bool,
) -> JsonValue {
    use crate::frp::definitions::{proxy_to_toml_item, visitor_to_toml_item};
    let f_pp = |it: &JsonValue| proxy_to_toml_item(it, false, None);
    let f_pn = |it: &JsonValue| proxy_to_toml_item(it, true, None);
    let f_vp = |it: &JsonValue| visitor_to_toml_item(it, false, None);
    let f_vn = |it: &JsonValue| visitor_to_toml_item(it, true, None);
    deep_merge_client_toml_json_dyn(
        base,
        patch,
        merge_list_by_name,
        Some(&f_pp),
        Some(&f_pn),
        Some(&f_vp),
        Some(&f_vn),
    )
}

// ---------------------------------------------------------------------------
// Stringify (clean, valid TOML with native [[table]] / [[array-of-tables]] headers)
// ---------------------------------------------------------------------------

/// Serialize `toml::Value::Table` to valid TOML text equivalent to `@iarna/toml` stringify
/// semantics: double-quoted strings, plain integers, unquoted native datetimes,
/// `[section]` headers, `[[proxies]]` / `[[visitors]]` array-of-tables headers.
/// Top-level must be a table (same restriction as TS `stringifyToml`).
pub fn stringify_toml(value: &toml::Value) -> CoreResult<String> {
    let cleaned = to_plain_toml(value).ok_or_else(|| CoreError::bad_request("配置不能为空"))?;
    let root = cleaned
        .as_table()
        .ok_or_else(|| CoreError::bad_request("Can only stringify objects, not non-table"))?;
    let mut chunks: Vec<String> = Vec::new();
    collect_table_chunks(&mut chunks, &[], root, true)?;
    if chunks.is_empty() {
        Ok(String::new())
    } else {
        Ok(format!("{}\n", chunks.join("\n\n")))
    }
}

fn is_array_of_tables(arr: &[toml::Value]) -> bool {
    !arr.is_empty() && arr.iter().all(|v| v.is_table())
}

fn is_inline_value(v: &toml::Value) -> bool {
    match v {
        toml::Value::Array(arr) => !is_array_of_tables(arr),
        toml::Value::Table(t) => t.is_empty(),
        _ => true,
    }
}

fn format_key(key: &str) -> String {
    if !key.is_empty()
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        key.to_string()
    } else {
        let mut s = String::new();
        write_basic_string(key, &mut s);
        s
    }
}

fn format_path(path: &[String]) -> String {
    path.iter()
        .map(|k| format_key(k))
        .collect::<Vec<_>>()
        .join(".")
}

fn escape_basic_char(c: char, out: &mut String) {
    match c {
        '\\' => out.push_str("\\\\"),
        '"' => out.push_str("\\\""),
        '\u{8}' => out.push_str("\\b"),
        '\t' => out.push_str("\\t"),
        '\n' => out.push_str("\\n"),
        '\u{c}' => out.push_str("\\f"),
        '\r' => out.push_str("\\r"),
        c if (c as u32) < 0x20 || (c as u32) == 0x7f => {
            out.push_str(&format!("\\u{:04X}", c as u32));
        }
        c => out.push(c),
    }
}

fn write_basic_string(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        escape_basic_char(c, out);
    }
    out.push('"');
}

fn write_inline_value(v: &toml::Value, out: &mut String) -> CoreResult<()> {
    match v {
        toml::Value::String(s) => write_basic_string(s, out),
        toml::Value::Integer(i) => out.push_str(&i.to_string()),
        toml::Value::Float(f) => {
            if f.is_nan() {
                out.push_str("nan");
            } else if *f == f64::INFINITY {
                out.push_str("inf");
            } else if *f == f64::NEG_INFINITY {
                out.push_str("-inf");
            } else {
                let s = f.to_string();
                out.push_str(&s);
                if !s.contains('.') && !s.contains('e') && !s.contains('E') {
                    out.push_str(".0");
                }
            }
        }
        toml::Value::Boolean(b) => out.push_str(if *b { "true" } else { "false" }),
        toml::Value::Datetime(dt) => out.push_str(&dt.to_string()),
        toml::Value::Array(arr) => {
            out.push('[');
            for (idx, item) in arr.iter().enumerate() {
                if idx > 0 {
                    out.push_str(", ");
                }
                write_inline_value(item, out)?;
            }
            out.push(']');
        }
        toml::Value::Table(t) => {
            if t.is_empty() {
                out.push_str("{ }");
            } else {
                out.push_str("{ ");
                let mut first = true;
                for (k, val) in t.iter() {
                    if !first {
                        out.push_str(", ");
                    }
                    first = false;
                    out.push_str(&format_key(k));
                    out.push_str(" = ");
                    write_inline_value(val, out)?;
                }
                out.push_str(" }");
            }
        }
    }
    Ok(())
}

fn build_inline_lines(table: &toml::Table) -> CoreResult<Vec<String>> {
    let mut lines = Vec::new();
    for (k, v) in table.iter() {
        if is_inline_value(v) {
            let mut line = format!("{} = ", format_key(k));
            write_inline_value(v, &mut line)?;
            lines.push(line);
        }
    }
    Ok(lines)
}

fn collect_table_chunks(
    chunks: &mut Vec<String>,
    path: &[String],
    table: &toml::Table,
    is_root: bool,
) -> CoreResult<()> {
    let inline_lines = build_inline_lines(table)?;
    if is_root {
        if !inline_lines.is_empty() {
            chunks.push(inline_lines.join("\n"));
        }
    } else {
        // Emit explicit table header (valid TOML even when table only has complex children).
        let mut block = format!("[{}]", format_path(path));
        if !inline_lines.is_empty() {
            block.push('\n');
            block.push_str(&inline_lines.join("\n"));
        }
        chunks.push(block);
    }

    for (k, v) in table.iter() {
        if is_inline_value(v) {
            continue;
        }
        let mut child_path = path.to_vec();
        child_path.push(k.clone());
        match v {
            toml::Value::Table(sub_t) => {
                collect_table_chunks(chunks, &child_path, sub_t, false)?;
            }
            toml::Value::Array(arr) if is_array_of_tables(arr) => {
                for item in arr.iter() {
                    collect_aot_element_chunks(
                        chunks,
                        &child_path,
                        item.as_table().unwrap(),
                    )?;
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn collect_aot_element_chunks(
    chunks: &mut Vec<String>,
    path: &[String],
    elem: &toml::Table,
) -> CoreResult<()> {
    let lines = build_inline_lines(elem)?;
    let mut block = format!("[[{}]]", format_path(path));
    if !lines.is_empty() {
        block.push('\n');
        block.push_str(&lines.join("\n"));
    }
    chunks.push(block);
    for (sub_k, sub_v) in elem.iter() {
        if is_inline_value(sub_v) {
            continue;
        }
        let mut sub_path = path.to_vec();
        sub_path.push(sub_k.clone());
        match sub_v {
            toml::Value::Table(st) => {
                collect_table_chunks(chunks, &sub_path, st, false)?;
            }
            toml::Value::Array(a) if is_array_of_tables(a) => {
                for e in a.iter() {
                    collect_aot_element_chunks(chunks, &sub_path, e.as_table().unwrap())?;
                }
            }
            _ => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod frpc_topology_tests {
    use super::{parse_frpc_topology_config, FrpcTopologyConfig};

    #[test]
    fn parses_toml_server_fields_and_client_id() {
        let cfg = parse_frpc_topology_config(
            "serverAddr = \"101.42.18.21\"\nserverPort = 31000\nclientID = \"store-sh-01\"\n\n[[proxies]]\nname = \"ssh\"\n",
        );
        assert_eq!(
            cfg,
            FrpcTopologyConfig {
                server_addr: "101.42.18.21".into(),
                server_port: 31000,
                client_id: "store-sh-01".into(),
            }
        );
    }

    #[test]
    fn defaults_port_and_supports_snake_case_keys() {
        let cfg = parse_frpc_topology_config("server_addr = 'frps.example.com'\n");
        assert_eq!(cfg.server_addr, "frps.example.com");
        assert_eq!(cfg.server_port, 0);
        assert_eq!(cfg.client_id, "");

        let legacy_keys = parse_frpc_topology_config("server_addr = \"10.0.0.8\"\nserver_port = 8000\nclient_id = \"c-legacy\"\n");
        assert_eq!(legacy_keys.server_addr, "10.0.0.8");
        assert_eq!(legacy_keys.server_port, 8000);
        assert_eq!(legacy_keys.client_id, "c-legacy");
    }

    #[test]
    fn parses_unquoted_legacy_ini_with_common_section_and_comments() {
        let ini = "# frpc legacy ini\n[common]\nserver_addr = frps2.example.com ; inline comment\nserver_port = 7000 # bind port\nclient_id = ini-client\nuser = ignored-user\n\n[[proxies]]\nname = web\n";
        // Note: [[proxies]] isn't INI [common] — keys after section stay in that section; common keys already collected.
        let cfg = parse_frpc_topology_config(ini);
        assert_eq!(cfg.server_addr, "frps2.example.com");
        assert_eq!(cfg.server_port, 7000);
        assert_eq!(cfg.client_id, "ini-client");
    }

    #[test]
    fn parses_root_level_unquoted_ini_without_section() {
        let ini = "serverAddr = 192.168.1.50\nserverPort = \"32000\"\nclientID = root-client # comment\n";
        let cfg = parse_frpc_topology_config(ini);
        assert_eq!(
            cfg,
            FrpcTopologyConfig {
                server_addr: "192.168.1.50".into(),
                server_port: 32000,
                client_id: "root-client".into(),
            }
        );
    }

    #[test]
    fn invalid_port_falls_back_and_json_config_also_supported() {
        let cfg = parse_frpc_topology_config("serverAddr = \"1.2.3.4\"\nserverPort = 99999\n");
        assert_eq!(cfg.server_addr, "1.2.3.4");
        assert_eq!(cfg.server_port, 0);

        let json_cfg = parse_frpc_topology_config(
            r#"{"content":"serverAddr = \"10.1.1.1\"\nserverPort = 17000\nclientID = \"jc\""}"#,
        );
        assert_eq!(
            json_cfg,
            FrpcTopologyConfig {
                server_addr: "10.1.1.1".into(),
                server_port: 17000,
                client_id: "jc".into(),
            }
        );

        let direct_json = parse_frpc_topology_config(r#"{"serverAddr":"10.2.2.2","serverPort":27000,"clientId":"j2"}"#);
        assert_eq!(direct_json.server_addr, "10.2.2.2");
        assert_eq!(direct_json.server_port, 27000);
        assert_eq!(direct_json.client_id, "j2");
    }

    #[test]
    fn ignores_frps_bind_addr_and_user_only_fields() {
        let cfg = parse_frpc_topology_config("bindAddr = \"0.0.0.0\"\nuser = \"only-user\"\n");
        assert_eq!(cfg, FrpcTopologyConfig::default());
    }
}
