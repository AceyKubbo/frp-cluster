//! Pure Rust port of `shared/frpcAdmin.ts`.
//!
//! Public API mirrors the TypeScript module. DTO-shaped parameters and return values use
//! `serde_json::Value` so callers can pass `serde_json::to_value(&dto)` results without
//! coupling to shared struct definitions.
//!
//! Signatures (matching TS names in doc comments):
//! - `DEFAULT_FRPC_WEB_SERVER_PORT: i64` (`= 7400`)
//! - `is_blocked_metadata_host(host: &str) -> bool`
//! - `format_host_for_url(host: &str) -> String`
//! - `clean_host_input(raw: &str) -> String`
//! - `is_valid_admin_endpoint_url(endpoint: &str) -> bool`
//! - `is_lan_host(raw: &str) -> bool`
//! - `build_frpc_lan_endpoint(client: &Value, web_server_port: Option<i64>) -> String`
//! - `resolve_frps_dial_host(opts: &Value) -> String`
//!     - `opts` keys: `frpsEndpoint`, `frpsServerAddr?`, `frpsHostOverride?`
//! - `build_frpc_admin_candidates(opts: &Value) -> Vec<Value>`
//!     - `opts` keys: `proxies`, `frpsEndpoint`, `frpsServerAddr?`, `frpsHostOverride?`, `serverInfo?`, `webServerPort?`
//! - `match_client_proxies(proxies: &Value, client: &Value) -> Vec<Value>`
//!     - `proxies`: JSON array of proxy DTOs; `client` keys: `clientID?`, `key?`, `user?`
//! - `render_admin_address_template(template: &str, ctx: &Value) -> String`
//!     - `ctx` keys: `client` (`clientIP?`, `hostname?`, `clientID?`, `key?`), `frpsHost`, `webServerPort`, `adminRemotePort?`
//! - `resolve_frpc_admin_endpoint(opts: &Value) -> Value`
//!     - `opts` keys: `client`, `matchedProxies`, `frpsEndpoint`, `frpsServerAddr?`, `frpsHostOverride?`,
//!       `serverInfo?`, `webServerPort?`, `addressTemplate?`
//! - `find_managed_frpc_for_client(frpc_nodes: &Value, client: &Value, opts: &Value) -> Option<Value>`
//!     - `frpc_nodes`: JSON array of managed node DTOs; `client` keys: `clientID?`, `key?`, `hostname?`, `online?`;
//!       `opts` keys: `frpsId`, `clusterId`, `candidateEndpoints?`, `matchedProxies?`,
//!       `managedProxies?` (`{ [nodeId]: proxies }`), `frpsHosts?`, `frpsProxies?`,
//!       `managedUpstreamFrps?` (`{ [nodeId]: frpsId }`), `excludeManagedIds?`. `None` serializes to JSON `null`.
//! - `match_managed_frpc_by_tunnels(frpc_nodes: &Value, client: &Value, opts: &Value) -> Option<Value>`
//!     - 交叉匹配兜底规则（规则 4），只在双方在线隧道共享绑定且端口归属无冲突时匹配。
//! - `resolve_exclusive_cross_matches(frpc_nodes: &Value, requests: &Value) -> Value`
//!     - 批量交叉匹配并保证一个已纳管 frpc 最多匹配一个 frps 客户端（`requests` 元素：`key`、`client`、`opts`）。

use percent_encoding::{utf8_percent_encode, AsciiSet, CONTROLS};
use regex::{Captures, Regex};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;
use url::Url;

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// JS `String(value)` for JSON values.
fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                i.to_string()
            } else if let Some(u) = n.as_u64() {
                u.to_string()
            } else if let Some(f) = n.as_f64() {
                if f.is_finite() && f.fract() == 0.0 && f.abs() < 1e21 {
                    format!("{:.0}", f)
                } else {
                    f.to_string()
                }
            } else {
                n.to_string()
            }
        }
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .map(|v| match v {
                Value::Null => String::new(),
                other => js_string(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

/// Mirrors JS `String(v || '')` (missing / undefined handled as falsy).
fn str_or_empty(value: Option<&Value>) -> String {
    match value {
        None => String::new(),
        Some(v) if !js_truthy(v) => String::new(),
        Some(v) => js_string(v),
    }
}

pub const DEFAULT_FRPC_WEB_SERVER_PORT: i64 = 7400;

const ONLINE_PROXY_STATUSES: [&str; 4] = ["online", "running", "success", "unknown"];

const BLOCKED_HOSTS: [&str; 5] = [
    "169.254.169.254",
    "metadata.google.internal",
    "metadata",
    "::ffff:169.254.169.254",
    "fd00:ec2::254",
];

/// Non-web service ports that must never be auto-recognized by name alone.
const NON_WEB_LOCAL_PORTS: [i64; 18] = [
    21, 22, 23, 25, 53, 110, 143, 465, 587, 993, 995, 3306, 3389, 5432, 5900, 6379, 9200, 27017,
];

static STRONG_FRPC_ADMIN_NAME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(^|[-_.])(frpc[-_]?(admin|web|webadmin|webserver|dashboard|mgmt|manage|console)|(admin|dashboard|web)[-_]?frpc|web[-_]?server)([-_.]|$)").unwrap()
});

static FRPC_ADMIN_NAME_FOR_UNKNOWN_PORT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(^|[-_.])frpc[-_]?(admin|web|webadmin|webserver|dashboard|mgmt)([-_.]|$)").unwrap()
});

static BRACKETS_EDGE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\[|\]$").unwrap());
static SCHEME_PREFIX_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[a-z][a-z0-9+.-]*://").unwrap());
static COLON_DIGITS_END_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r":[0-9]+$").unwrap());
static EMPTY_PORT_URL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^https?://[^/]*:(?:/|$)").unwrap());

// JS `\s` also matches U+FEFF, which Rust's `\s` excludes.
static TPL_CLIENT_IP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{\{[\s\x{feff}]*clientIP[\s\x{feff}]*\}\}").unwrap());
static TPL_HOSTNAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{\{[\s\x{feff}]*hostname[\s\x{feff}]*\}\}").unwrap());
static TPL_CLIENT_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{\{[\s\x{feff}]*clientID[\s\x{feff}]*\}\}").unwrap());
static TPL_FRPS_HOST_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{\{[\s\x{feff}]*frpsHost[\s\x{feff}]*\}\}").unwrap());
static TPL_WEB_SERVER_PORT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{\{[\s\x{feff}]*webServerPort[\s\x{feff}]*\}\}").unwrap());
static TPL_ADMIN_PORT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{\{[\s\x{feff}]*adminPort[\s\x{feff}]*\}\}").unwrap());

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

/// JS `.trim()` (also trims U+FEFF, which JS treats as whitespace).
fn trim_js(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

fn is_non_web_local_port(port: i64) -> bool {
    NON_WEB_LOCAL_PORTS.contains(&port)
}

/// JS strict equality `===` for JSON values (missing/`None` acts as `undefined`).
fn js_strict_eq(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (None, Some(_)) | (Some(_), None) => false,
        (Some(Value::Null), Some(Value::Null)) => true,
        (Some(Value::Bool(x)), Some(Value::Bool(y))) => x == y,
        (Some(Value::Number(x)), Some(Value::Number(y))) => {
            match (x.as_f64(), y.as_f64()) {
                (Some(fx), Some(fy)) => fx == fy,
                _ => false,
            }
        }
        (Some(Value::String(x)), Some(Value::String(y))) => x == y,
        _ => false,
    }
}

fn parse_js_number_str(raw: &str) -> f64 {
    let t = trim_js(raw);
    if t.is_empty() {
        return 0.0;
    }
    match t {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    for (prefix, radix) in [("0x", 16u32), ("0X", 16), ("0b", 2), ("0B", 2), ("0o", 8), ("0O", 8)] {
        if let Some(rest) = t.strip_prefix(prefix) {
            if rest.is_empty() {
                return f64::NAN;
            }
            let mut acc = 0.0_f64;
            for c in rest.chars() {
                let Some(d) = c.to_digit(radix) else {
                    return f64::NAN;
                };
                acc = acc * radix as f64 + d as f64;
            }
            return acc;
        }
    }
    // Reject Rust-specific spellings like "inf", "infinity", "NaN" (case-insensitive).
    if t.bytes().any(|b| b.is_ascii_alphabetic() && b != b'e' && b != b'E') {
        return f64::NAN;
    }
    t.parse::<f64>().unwrap_or(f64::NAN)
}

/// Exact JS `Number(value)` for JSON values (missing -> NaN like `undefined`).
fn js_number(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => parse_js_number_str(s),
        Some(Value::Array(arr)) => {
            let s = arr
                .iter()
                .map(|item| match item {
                    Value::Null => String::new(),
                    Value::Array(inner) => inner
                        .iter()
                        .map(|x| match x {
                            Value::Null => String::new(),
                            other => js_string(other),
                        })
                        .collect::<Vec<_>>()
                        .join(","),
                    other => js_string(other),
                })
                .collect::<Vec<_>>()
                .join(",");
            parse_js_number_str(&s)
        }
        Some(Value::Object(_)) => f64::NAN,
    }
}

fn to_port(v: Option<&Value>) -> i64 {
    let n = js_number(v);
    if n.is_finite() && n.fract() == 0.0 && n > 0.0 && n <= 65535.0 {
        n as i64
    } else {
        0
    }
}

fn port_from_addr(addr: Option<&Value>) -> i64 {
    let raw_s = str_or_empty(addr);
    let s = trim_js(&raw_s);
    if s.is_empty() {
        return 0;
    }
    let Some(idx) = s.rfind(':') else {
        return 0;
    };
    to_port(Some(&Value::String(s[idx + 1..].to_string())))
}

fn js_number_to_string(n: f64) -> String {
    if n.is_nan() {
        return "NaN".to_string();
    }
    if n.is_infinite() {
        return if n.is_sign_positive() {
            "Infinity".to_string()
        } else {
            "-Infinity".to_string()
        };
    }
    if n == 0.0 {
        return "0".to_string();
    }
    if n.fract() == 0.0 && n.abs() < 1e21 {
        return format!("{:.0}", n);
    }
    n.to_string()
}

fn nullish_prop<'a>(obj: Option<&'a Value>, keys: &[&str]) -> Option<&'a Value> {
    let o = obj?;
    for key in keys {
        if let Some(v) = o.get(key) {
            if !v.is_null() {
                return Some(v);
            }
        }
    }
    None
}

fn js_number_or_zero(n: f64) -> f64 {
    if n.is_nan() || n == 0.0 {
        0.0
    } else {
        n
    }
}

fn is_wildcard_host(host: &str) -> bool {
    let lower = trim_js(host).to_lowercase();
    let h = BRACKETS_EDGE_RE.replace_all(&lower, "");
    h.is_empty() || h == "0.0.0.0" || h == "::" || h == "::0" || h == "0:0:0:0:0:0:0:0"
}

/// TS `isBlockedMetadataHost(host: string): boolean`
pub fn is_blocked_metadata_host(host: &str) -> bool {
    let lower = trim_js(host).to_lowercase();
    let h = BRACKETS_EDGE_RE.replace_all(&lower, "");
    BLOCKED_HOSTS.contains(&h.as_ref())
}

/// TS `formatHostForUrl(host: string): string`
pub fn format_host_for_url(host: &str) -> String {
    let h = BRACKETS_EDGE_RE.replace_all(&trim_js(host), "");
    if h.is_empty() {
        return String::new();
    }
    if h.contains(':') {
        format!("[{h}]")
    } else {
        h.into_owned()
    }
}

/// Implements `cleanHostInput` body given the already evaluated `raw || ''` string.
fn clean_host_input_from(raw_or_empty: &str) -> String {
    let mut s = trim_js(raw_or_empty).to_string();
    if s.is_empty() {
        return s;
    }
    if s.contains("://") {
        match Url::parse(&s) {
            Ok(u) => {
                // WHATWG URL `hostname` (IPv6 brackets are stripped by the next step either way).
                s = u.host_str().unwrap_or("").to_string();
            }
            Err(_) => {
                let stripped = SCHEME_PREFIX_RE.replace(&s, "");
                s = stripped.split('/').next().unwrap_or("").to_string();
            }
        }
    } else {
        s = s.split('/').next().unwrap_or("").to_string();
    }
    s = BRACKETS_EDGE_RE
        .replace_all(trim_js(&s), "")
        .into_owned();
    if s.matches(':').count() == 1 {
        s = COLON_DIGITS_END_RE.replace(&s, "").into_owned();
    }
    s
}

/// TS `cleanHostInput(raw: string): string`
pub fn clean_host_input(raw: &str) -> String {
    clean_host_input_from(raw)
}

/// TS `resolveFrpsDialHost(opts: { frpsEndpoint, frpsServerAddr?, frpsHostOverride? }): string`
pub fn resolve_frps_dial_host(opts: &Value) -> String {
    let override_host = clean_host_input_from(&str_or_empty(opts.get("frpsHostOverride")));
    if !override_host.is_empty()
        && !is_wildcard_host(&override_host)
        && !is_blocked_metadata_host(&override_host)
    {
        return override_host;
    }

    let ep = trim_js(&str_or_empty(opts.get("frpsEndpoint"))).to_string();
    let from_endpoint = if let Some(rest) = ep.strip_prefix("demo://") {
        rest.split('/')
            .next()
            .unwrap_or("")
            .split(':')
            .next()
            .unwrap_or("")
            .to_string()
    } else {
        clean_host_input_from(&ep)
    };
    if !from_endpoint.is_empty()
        && !is_wildcard_host(&from_endpoint)
        && !is_blocked_metadata_host(&from_endpoint)
    {
        return from_endpoint;
    }

    let server_addr = clean_host_input_from(&str_or_empty(opts.get("frpsServerAddr")));
    if !server_addr.is_empty()
        && !is_wildcard_host(&server_addr)
        && !is_blocked_metadata_host(&server_addr)
    {
        return server_addr;
    }

    "127.0.0.1".to_string()
}

fn extract_local_port(p: &Value) -> i64 {
    let direct = {
        let a = to_port(p.get("localPort"));
        if a != 0 {
            a
        } else {
            port_from_addr(p.get("localAddr"))
        }
    };
    if direct != 0 {
        return direct;
    }
    let ptype = str_or_empty(p.get("type")).to_lowercase();
    let cfg = p.get("config").and_then(|c| c.get(ptype.as_str()));
    let raw_default = Value::Object(Map::new());
    let raw = match p.get("raw") {
        Some(v) if v.is_object() => v,
        _ => &raw_default,
    };
    let raw_conf = match raw.get("conf") {
        Some(v) if v.is_object() || v.is_array() => v,
        _ => raw,
    };
    let candidates = [
        cfg.and_then(|c| c.get("localPort")),
        cfg.and_then(|c| c.get("local_port")),
        raw.get("local_port"),
        raw.get("localPort"),
        raw_conf.get("local_port"),
        raw_conf.get("localPort"),
        raw.get(ptype.as_str()).and_then(|t| t.get("localPort")),
    ];
    for c in candidates {
        let port = to_port(c);
        if port != 0 {
            return port;
        }
    }
    0
}

fn extract_remote_port(p: &Value) -> i64 {
    let direct = {
        let a = to_port(p.get("remotePort"));
        if a != 0 {
            a
        } else {
            port_from_addr(p.get("remoteAddr"))
        }
    };
    if direct != 0 {
        return direct;
    }
    let ptype = str_or_empty(p.get("type")).to_lowercase();
    let cfg = p.get("config").and_then(|c| c.get(ptype.as_str()));
    let raw_default = Value::Object(Map::new());
    let raw = match p.get("raw") {
        Some(v) if v.is_object() => v,
        _ => &raw_default,
    };
    let raw_conf = match raw.get("conf") {
        Some(v) if v.is_object() || v.is_array() => v,
        _ => raw,
    };
    let candidates = [
        cfg.and_then(|c| c.get("remotePort")),
        cfg.and_then(|c| c.get("remote_port")),
        raw.get("remote_port"),
        raw.get("remotePort"),
        raw_conf.get("remote_port"),
        raw_conf.get("remotePort"),
        raw.get(ptype.as_str()).and_then(|t| t.get("remotePort")),
    ];
    for c in candidates {
        let port = to_port(c);
        if port != 0 {
            return port;
        }
    }
    0
}

fn is_ipv4_like(s: &str) -> bool {
    let mut count = 0;
    for part in s.split('.') {
        count += 1;
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
    }
    count == 4
}

fn is_domain_label(s: &str) -> bool {
    let b = s.as_bytes();
    if b.is_empty() || b.len() > 63 {
        return false;
    }
    let is_alnum = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    if !is_alnum(b[0]) || !is_alnum(b[b.len() - 1]) {
        return false;
    }
    b.iter()
        .all(|&c| is_alnum(c) || c == b'-')
}

fn clean_domain(raw: Option<&Value>) -> String {
    let mut d = trim_js(&str_or_empty(raw)).to_lowercase();
    if d.is_empty() {
        return String::new();
    }
    if let Some(rest) = d.strip_prefix("https://") {
        d = rest.to_string();
    } else if let Some(rest) = d.strip_prefix("http://") {
        d = rest.to_string();
    }
    let before_slash = d.split('/').next().unwrap_or("");
    d = before_slash.rsplit('@').next().unwrap_or("").to_string();

    if d.starts_with('[') {
        match d.find(']') {
            Some(end) if end > 0 => d = d[..end + 1].to_string(),
            _ => d = String::new(),
        }
    } else if d.matches(':').count() == 1 {
        d = d.split(':').next().unwrap_or("").to_string();
    }

    d = BRACKETS_EDGE_RE.replace_all(&d, "").into_owned();
    if let Some(stripped) = d.strip_suffix('.') {
        d = stripped.to_string();
    }

    if d.is_empty() || is_blocked_metadata_host(&d) {
        return String::new();
    }
    if is_ipv4_like(&d) || d.contains(':') {
        return d;
    }
    let len_units = d.encode_utf16().count();
    if !(1..=253).contains(&len_units) {
        return String::new();
    }
    if d.split('.').all(is_domain_label) {
        d
    } else {
        String::new()
    }
}

fn extract_domain(p: &Value, server_info: Option<&Value>) -> String {
    if let Some(cd) = p.get("customDomains").filter(|v| js_truthy(v)) {
        match cd {
            Value::Array(items) => {
                for item in items {
                    let cleaned = clean_domain(Some(item));
                    if !cleaned.is_empty() {
                        return cleaned;
                    }
                }
            }
            Value::String(s) => {
                // JS `for (const d of string)` iterates code points.
                for ch in s.chars() {
                    let s_val = Value::String(ch.to_string());
                    let cleaned = clean_domain(Some(&s_val));
                    if !cleaned.is_empty() {
                        return cleaned;
                    }
                }
            }
            _ => {}
        }
    }
    if let Some(sub_val) = p.get("subdomain").filter(|v| js_truthy(v)) {
        let sub_host = clean_domain(nullish_prop(server_info, &["subdomainHost", "subdomain_host"]));
        let sub = clean_domain(Some(sub_val));
        if !sub.is_empty() && !sub_host.is_empty() {
            let full = format!("{sub}.{sub_host}");
            return if is_blocked_metadata_host(&full) {
                String::new()
            } else {
                full
            };
        }
    }
    String::new()
}

fn is_proxy_disabled(p: &Value) -> bool {
    let st = str_or_empty(p.get("status")).to_lowercase();
    p.get("enabled") == Some(&Value::Bool(false)) || st == "disabled"
}

fn is_proxy_online(p: &Value) -> bool {
    if is_proxy_disabled(p) {
        return false;
    }
    let st = str_or_empty(p.get("status")).to_lowercase();
    ONLINE_PROXY_STATUSES.contains(&st.as_str())
}

/// TS `isValidAdminEndpointUrl(endpoint: string): boolean`
pub fn is_valid_admin_endpoint_url(endpoint: &str) -> bool {
    let s = trim_js(endpoint);
    if s.is_empty() {
        return false;
    }
    let Ok(u) = Url::parse(s) else {
        return false;
    };
    let scheme = u.scheme();
    if scheme != "http" && scheme != "https" {
        return false;
    }
    match u.host_str() {
        Some(h) if !h.is_empty() && !is_blocked_metadata_host(h) => {}
        _ => return false,
    }
    if EMPTY_PORT_URL_RE.is_match(s) {
        return false;
    }
    true
}

/// TS `isLanHost(raw: string): boolean`
pub fn is_lan_host(raw: &str) -> bool {
    let mut h = trim_js(raw).to_lowercase();
    h = BRACKETS_EDGE_RE.replace_all(&h, "").into_owned();
    if h.is_empty() || is_blocked_metadata_host(&h) {
        return false;
    }
    if let Some(rest) = h.strip_prefix("::ffff:") {
        h = rest.to_string();
    }
    let parts: Vec<&str> = h.split('.').collect();
    if parts.len() == 4 && parts.iter().all(|x| x.chars().all(|c| c.is_ascii_digit())) {
        let nums: Vec<u32> = parts.iter().map(|x| x.parse::<u32>().unwrap_or(999)).collect();
        if nums.iter().any(|n| *n > 255) {
            return false;
        }
        let (a, b) = (nums[0], nums[1]);
        if a == 10 {
            return true;
        }
        if a == 172 && (16..=31).contains(&b) {
            return true;
        }
        if a == 192 && b == 168 {
            return true;
        }
        if a == 127 {
            return true;
        }
        return false;
    }
    if !h.contains(':') {
        return false;
    }
    if h == "::1" {
        return true;
    }
    // IPv6 ULA fc00::/7 与 link-local fe80::/10（与 TS 正则保持一致）
    if let Some(head) = h.split(':').next() {
        let hb = head.as_bytes();
        if (2..=4).contains(&hb.len())
            && hb.iter().all(|b| b.is_ascii_hexdigit())
            && hb[0] == b'f'
            && (hb[1] == b'c' || hb[1] == b'd')
        {
            return true;
        }
        if (3..=4).contains(&hb.len())
            && hb.iter().all(|b| b.is_ascii_hexdigit())
            && hb[0] == b'f'
            && hb[1] == b'e'
            && matches!(hb[2], b'8' | b'9' | b'a' | b'b')
        {
            return true;
        }
    }
    false
}

/// TS `buildFrpcLanEndpoint(client, webServerPort): string`
pub fn build_frpc_lan_endpoint(client: &Value, web_server_port: Option<i64>) -> String {
    let web_port = match web_server_port {
        Some(p) if p > 0 => p,
        _ => DEFAULT_FRPC_WEB_SERVER_PORT,
    };
    let ip_val = client.get("clientIP");
    let ip_raw = match ip_val {
        Some(v) if js_truthy(v) => js_string(v),
        _ => String::new(),
    };
    let ip = trim_js(&ip_raw).to_string();
    if ip.is_empty() || !is_lan_host(&ip) {
        return String::new();
    }
    let endpoint = format!("http://{}:{}", format_host_for_url(&ip), web_port);
    if is_valid_admin_endpoint_url(&endpoint) {
        endpoint
    } else {
        String::new()
    }
}

fn obj_or_empty(v: Option<&Value>) -> Value {
    match v {
        Some(v) if js_truthy(v) => v.clone(),
        _ => Value::Object(Map::new()),
    }
}

/// TS `buildFrpcAdminCandidates(opts): AdminEndpointCandidate[]`
pub fn build_frpc_admin_candidates(opts: &Value) -> Vec<Value> {
    let web_port = match to_port(opts.get("webServerPort")) {
        p if p > 0 => p,
        _ => DEFAULT_FRPC_WEB_SERVER_PORT,
    };
    let server_info = obj_or_empty(opts.get("serverInfo"));
    let vhost_http_port = js_number_or_zero(
        nullish_prop(Some(&server_info), &["vhostHTTPPort", "vhost_http_port"])
            .map(|v| js_number(Some(v)))
            .unwrap_or(0.0),
    );
    let vhost_https_port = js_number_or_zero(
        nullish_prop(Some(&server_info), &["vhostHTTPSPort", "vhost_https_port"])
            .map(|v| js_number(Some(v)))
            .unwrap_or(0.0),
    );

    let mut dial_map = Map::new();
    for k in ["frpsEndpoint", "frpsServerAddr", "frpsHostOverride"] {
        if let Some(v) = opts.get(k) {
            dial_map.insert(k.to_string(), v.clone());
        }
    }
    let dial_opts = Value::Object(dial_map);
    let frps_host = resolve_frps_dial_host(&dial_opts);
    let frps_host_url = format_host_for_url(&frps_host);

    struct Scored {
        order: usize,
        score: i32,
        c: Value,
    }

    let mut scored: Vec<Scored> = Vec::new();
    let empty_proxies = Vec::new();
    let proxies: &[Value] = opts
        .get("proxies")
        .filter(|v| js_truthy(v))
        .and_then(|v| v.as_array())
        .map(|v| v.as_slice())
        .unwrap_or(&empty_proxies);

    for (order, p) in proxies.iter().enumerate() {
        let ptype = str_or_empty(p.get("type")).to_lowercase();
        if ptype != "tcp" && ptype != "http" && ptype != "https" {
            continue;
        }
        if is_proxy_disabled(p) {
            continue;
        }
        let proxy_name = str_or_empty(p.get("name"));
        let local_port = extract_local_port(p);
        let port_matched = local_port > 0 && local_port == web_port;
        let matched_by: &str = if port_matched {
            "localPort"
        } else if local_port == 0 {
            if FRPC_ADMIN_NAME_FOR_UNKNOWN_PORT_RE.is_match(&proxy_name) {
                "name"
            } else {
                continue;
            }
        } else if !is_non_web_local_port(local_port) && STRONG_FRPC_ADMIN_NAME_RE.is_match(&proxy_name) {
            "name"
        } else {
            continue;
        };

        let proxy_online = is_proxy_online(p);
        let endpoint: String;
        let source: &str;
        let mut remote_port: Option<i64> = None;
        let mut domain: Option<String> = None;
        let mut tls_skip_verify: Option<bool> = None;

        if ptype == "tcp" {
            let rp = extract_remote_port(p);
            if rp == 0 {
                continue;
            }
            remote_port = Some(rp);
            endpoint = format!("http://{frps_host_url}:{rp}");
            source = "frps-tcp-proxy";
        } else {
            let d = extract_domain(p, Some(&server_info));
            if d.is_empty() {
                continue;
            }
            let domain_url = format_host_for_url(&d);
            if ptype == "http" {
                let port_suffix = if vhost_http_port > 0.0 && vhost_http_port != 80.0 {
                    format!(":{}", js_number_to_string(vhost_http_port))
                } else {
                    String::new()
                };
                endpoint = format!("http://{domain_url}{port_suffix}");
                source = "frps-http-proxy";
            } else {
                let port_suffix = if vhost_https_port > 0.0 && vhost_https_port != 443.0 {
                    format!(":{}", js_number_to_string(vhost_https_port))
                } else {
                    String::new()
                };
                endpoint = format!("https://{domain_url}{port_suffix}");
                source = "frps-https-proxy";
                tls_skip_verify = Some(false);
            }
            domain = Some(d);
        }

        if !is_valid_admin_endpoint_url(&endpoint) {
            continue;
        }

        let local_desc = if local_port > 0 {
            format!("本地 :{local_port}")
        } else if matched_by == "name" {
            "按名称识别".to_string()
        } else {
            String::new()
        };
        let local_desc_or_default = if local_desc.is_empty() {
            "webServer"
        } else {
            local_desc.as_str()
        };
        let target_desc = if ptype == "tcp" {
            format!(
                "frps :{} → {}",
                remote_port.unwrap_or(0),
                local_desc_or_default
            )
        } else {
            let http_suffix = if ptype == "http" && vhost_http_port > 0.0 && vhost_http_port != 80.0 {
                format!(":{}", js_number_to_string(vhost_http_port))
            } else {
                String::new()
            };
            format!(
                "{}{http_suffix} → {local_desc_or_default}",
                domain.as_deref().unwrap_or("")
            )
        };
        let type_upper = ptype.to_uppercase();
        let offline_suffix = if proxy_online { "" } else { " · 隧道离线" };
        let label = format!("{type_upper} 隧道 {proxy_name}（{target_desc}）{offline_suffix}");

        let mut score = 0;
        if proxy_online {
            score += 100;
        }
        if matched_by == "localPort" {
            score += 40;
        }
        if ptype == "tcp" {
            score += 20;
        }

        let mut c = Map::new();
        c.insert("endpoint".to_string(), Value::String(endpoint));
        c.insert("source".to_string(), Value::String(source.to_string()));
        c.insert("viaFrps".to_string(), Value::Bool(true));
        c.insert("proxyName".to_string(), Value::String(proxy_name));
        c.insert("proxyType".to_string(), Value::String(ptype));
        if local_port > 0 {
            c.insert("localPort".to_string(), json!(local_port));
        }
        if let Some(rp) = remote_port {
            if rp != 0 {
                c.insert("remotePort".to_string(), json!(rp));
            }
        }
        if let Some(d) = &domain {
            if !d.is_empty() {
                c.insert("customDomains".to_string(), json!([d]));
            }
        }
        c.insert("proxyOnline".to_string(), Value::Bool(proxy_online));
        c.insert("matchedBy".to_string(), Value::String(matched_by.to_string()));
        c.insert("label".to_string(), Value::String(label));
        if let Some(tls) = tls_skip_verify {
            c.insert("tlsSkipVerify".to_string(), Value::Bool(tls));
        }

        scored.push(Scored {
            order,
            score,
            c: Value::Object(c),
        });
    }

    scored.sort_by(|a, b| b.score.cmp(&a.score).then(a.order.cmp(&b.order)));
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in scored {
        let ep = item.c.get("endpoint").and_then(|v| v.as_str()).unwrap_or("");
        if !seen.insert(ep.to_string()) {
            continue;
        }
        out.push(item.c);
        if out.len() >= 8 {
            break;
        }
    }
    out
}

/// TS `matchClientProxies(proxies: ProxyDto[], client): ProxyDto[]`
pub fn match_client_proxies(proxies: &Value, client: &Value) -> Vec<Value> {
    let empty_str_val = Value::String(String::new());
    let cid_val = client
        .get("clientID")
        .filter(|v| js_truthy(v))
        .unwrap_or(&empty_str_val);
    let key_val = client
        .get("key")
        .filter(|v| js_truthy(v))
        .unwrap_or(&empty_str_val);

    let empty = Vec::new();
    let list: &[Value] = proxies.as_array().map(|v| v.as_slice()).unwrap_or(&empty);

    let mut matched: Vec<Value> = Vec::new();
    for p in list {
        let Some(pcid_val) = p.get("clientId").filter(|v| js_truthy(v)) else {
            continue;
        };
        if js_truthy(cid_val) && js_strict_eq(Some(pcid_val), Some(cid_val)) {
            matched.push(p.clone());
        } else if js_truthy(key_val) && js_strict_eq(Some(pcid_val), Some(key_val)) {
            matched.push(p.clone());
        }
    }
    if !matched.is_empty() {
        return matched;
    }
    if !client.get("user").is_some_and(js_truthy) {
        return Vec::new();
    }
    list.iter()
        .filter(|p| {
            let p_user = p.get("user");
            if !p_user.is_some_and(js_truthy) {
                return false;
            }
            if !js_strict_eq(p_user, client.get("user")) {
                return false;
            }
            match p.get("clientId").filter(|v| js_truthy(v)) {
                None => true,
                Some(pc) => {
                    js_strict_eq(Some(pc), Some(cid_val))
                        || js_strict_eq(Some(pc), Some(key_val))
                }
            }
        })
        .cloned()
        .collect()
}

/// JS `String.prototype.replace(regex, stringReplacement)` global replacement semantics,
/// including `$$`, `$&`, `` $` ``, `$'` substitution patterns (no capture groups in these regexes).
fn js_replace_all(re: &Regex, text: &str, replacement: &str) -> String {
    if !replacement.contains('$') {
        return re
            .replace_all(text, |_: &Captures<'_>| replacement.to_string())
            .into_owned();
    }
    let mut out = String::with_capacity(text.len());
    let mut last_end = 0;
    for caps in re.captures_iter(text) {
        let m = caps.get(0).unwrap();
        out.push_str(&text[last_end..m.start()]);
        let mut chars = replacement.chars().peekable();
        while let Some(ch) = chars.next() {
            if ch != '$' {
                out.push(ch);
                continue;
            }
            match chars.peek().copied() {
                Some('$') => {
                    chars.next();
                    out.push('$');
                }
                Some('&') => {
                    chars.next();
                    out.push_str(m.as_str());
                }
                Some('`') => {
                    chars.next();
                    out.push_str(&text[..m.start()]);
                }
                Some('\'') => {
                    chars.next();
                    out.push_str(&text[m.end()..]);
                }
                _ => out.push('$'),
            }
        }
        last_end = m.end();
    }
    out.push_str(&text[last_end..]);
    out
}

fn truthy_string_chain(vals: &[Option<&Value>]) -> String {
    for v in vals.iter().flatten() {
        if js_truthy(v) {
            return js_string(v);
        }
    }
    String::new()
}

/// TS `renderAdminAddressTemplate(template: string, ctx): string`
pub fn render_admin_address_template(template: &str, ctx: &Value) -> String {
    let client = ctx.get("client");
    let cid_val = client
        .and_then(|c| c.get("clientID"))
        .filter(|v| js_truthy(v));
    let cid_str = cid_val.map(js_string).unwrap_or_default();

    let client_ip_rep = truthy_string_chain(&[
        client.and_then(|c| c.get("clientIP")),
        client.and_then(|c| c.get("hostname")),
    ]);
    let hostname_rep = truthy_string_chain(&[
        client.and_then(|c| c.get("hostname")),
        client.and_then(|c| c.get("clientIP")),
    ]);
    let client_id_rep = if cid_val.is_some() && !cid_str.is_empty() {
        utf8_percent_encode(&cid_str, URI_COMPONENT_SET).to_string()
    } else {
        truthy_string_chain(&[client.and_then(|c| c.get("key"))])
    };
    let frps_host_rep = format_host_for_url(&str_or_empty(ctx.get("frpsHost")));
    // TS uses String(ctx.webServerPort) (NOT `|| ''`), so undefined -> "undefined".
    let web_server_port_rep = match ctx.get("webServerPort") {
        None => "undefined".to_string(),
        Some(v) => js_string(v),
    };
    let admin_port_rep = match ctx.get("adminRemotePort").filter(|v| js_truthy(v)) {
        Some(v) => js_string(v),
        None => String::new(),
    };

    let s1 = js_replace_all(&TPL_CLIENT_IP_RE, template, &client_ip_rep);
    let s2 = js_replace_all(&TPL_HOSTNAME_RE, &s1, &hostname_rep);
    let s3 = js_replace_all(&TPL_CLIENT_ID_RE, &s2, &client_id_rep);
    let s4 = js_replace_all(&TPL_FRPS_HOST_RE, &s3, &frps_host_rep);
    let s5 = js_replace_all(&TPL_WEB_SERVER_PORT_RE, &s4, &web_server_port_rep);
    js_replace_all(&TPL_ADMIN_PORT_RE, &s5, &admin_port_rep)
}

/// TS `resolveFrpcAdminEndpoint(opts): FrpcAdminResolution`
pub fn resolve_frpc_admin_endpoint(opts: &Value) -> Value {
    let web_port = match to_port(opts.get("webServerPort")) {
        p if p > 0 => p,
        _ => DEFAULT_FRPC_WEB_SERVER_PORT,
    };
    let mut dial_map = Map::new();
    for k in ["frpsEndpoint", "frpsServerAddr", "frpsHostOverride"] {
        if let Some(v) = opts.get(k) {
            dial_map.insert(k.to_string(), v.clone());
        }
    }
    let frps_host = resolve_frps_dial_host(&Value::Object(dial_map));

    let mut cand_opts = Map::new();
    cand_opts.insert(
        "proxies".to_string(),
        opts.get("matchedProxies").cloned().unwrap_or(Value::Null),
    );
    for k in [
        "frpsEndpoint",
        "frpsServerAddr",
        "frpsHostOverride",
        "serverInfo",
    ] {
        if let Some(v) = opts.get(k) {
            cand_opts.insert(k.to_string(), v.clone());
        }
    }
    cand_opts.insert("webServerPort".to_string(), json!(web_port));
    let admin_candidates = build_frpc_admin_candidates(&Value::Object(cand_opts));
    let best = admin_candidates.first();
    let client = opts.get("client");
    let lan_endpoint = build_frpc_lan_endpoint(
        client.unwrap_or(&Value::Null),
        Some(web_port),
    );
    let client_online = client.and_then(|c| c.get("online")) != Some(&Value::Bool(false));
    let template = trim_js(&str_or_empty(opts.get("addressTemplate"))).to_string();

    if !template.is_empty() {
        let uses_client_ip = TPL_CLIENT_IP_RE.is_match(&template);
        let uses_hostname = TPL_HOSTNAME_RE.is_match(&template);

        let mut render_client = Map::new();
        if let Some(cobj) = client.and_then(|c| c.as_object()) {
            for (k, v) in cobj {
                render_client.insert(k.clone(), v.clone());
            }
        }
        let mut render_ctx = Map::new();
        render_ctx.insert("client".to_string(), Value::Object(render_client));
        render_ctx.insert("frpsHost".to_string(), Value::String(frps_host.clone()));
        render_ctx.insert("webServerPort".to_string(), json!(web_port));
        if let Some(rp) = best.and_then(|b| b.get("remotePort")) {
            if !rp.is_null() {
                render_ctx.insert("adminRemotePort".to_string(), rp.clone());
            }
        }
        let rendered = render_admin_address_template(&template, &Value::Object(render_ctx));
        let valid = is_valid_admin_endpoint_url(&rendered);
        let suggested_endpoint = if valid { rendered } else { String::new() };
        let via_frps = valid && !uses_client_ip && !uses_hostname;
        let directly_adoptable = valid && client_online && via_frps;
        let adopt_note = if !valid {
            "按当前模板生成的管理地址无效或不完整，请检查模板与端口占位符"
        } else if uses_client_ip {
            "当前模板使用了客户端上报 IP（clientIP 常为动态公网/NAT 出口，入站可能不可达），已按显式模板生成"
        } else if via_frps {
            "按自定义模板生成，指向 frps 入口地址（非客户端上报 IP）"
        } else {
            "按自定义模板生成（请确认该地址在面板侧可达）"
        };

        return json!({
            "suggestedEndpoint": suggested_endpoint,
            "endpointSource": if valid { "template" } else { "none" },
            "lanEndpoint": lan_endpoint,
            "viaFrps": via_frps,
            "directlyAdoptable": directly_adoptable,
            "usesClientIP": uses_client_ip,
            "adoptNote": adopt_note,
            "adminCandidates": admin_candidates,
            "frpsHost": frps_host,
            "webServerPort": web_port,
        });
    }

    if let Some(best) = best {
        let best_online = best.get("proxyOnline").and_then(|v| v.as_bool()).unwrap_or(false);
        let proxy_name = best
            .get("proxyName")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let directly_adoptable = client_online && best_online;
        let adopt_note = if directly_adoptable {
            format!("经 frps 隧道直连（{proxy_name}，非客户端公网 IP）")
        } else if !client_online {
            format!("客户端当前离线；已找到管理隧道 {proxy_name}，暂不自动勾选接入")
        } else {
            format!("管理隧道 {proxy_name} 当前未在线，暂不自动勾选接入")
        };
        return json!({
            "suggestedEndpoint": best.get("endpoint").cloned().unwrap_or(Value::String(String::new())),
            "endpointSource": best.get("source").cloned().unwrap_or(Value::String("none".to_string())),
            "lanEndpoint": lan_endpoint,
            "viaFrps": true,
            "directlyAdoptable": directly_adoptable,
            "usesClientIP": false,
            "adoptNote": adopt_note,
            "adminCandidates": admin_candidates,
            "frpsHost": frps_host,
            "webServerPort": web_port,
        });
    }

    let adopt_note = if client_online {
        if lan_endpoint.is_empty() {
            format!("未发现指向本地 webServer(:{web_port}) 的 frps 隧道，默认不采用客户端上报的动态公网 IP；可手动填写内网/VPN 管理地址")
        } else {
            format!("未发现指向本地 webServer(:{web_port}) 的 frps 隧道；检测到局域网地址 {lan_endpoint}，自动纳管时将优先探测该地址是否可达")
        }
    } else {
        format!("客户端离线且未发现指向 webServer(:{web_port}) 的 frps 管理隧道，默认不采用其动态公网 IP")
    };

    json!({
        "suggestedEndpoint": "",
        "endpointSource": "none",
        "lanEndpoint": lan_endpoint,
        "viaFrps": false,
        "directlyAdoptable": false,
        "usesClientIP": false,
        "adoptNote": adopt_note,
        "adminCandidates": admin_candidates,
        "frpsHost": frps_host,
        "webServerPort": web_port,
    })
}

fn norm_endpoint(ep: Option<&Value>) -> String {
    trim_js(&str_or_empty(ep))
        .trim_end_matches('/')
        .to_lowercase()
}

fn host_key(raw: Option<&Value>) -> String {
    let h = clean_host_input(&str_or_empty(raw)).to_lowercase();
    if h.is_empty() || is_wildcard_host(&h) {
        String::new()
    } else {
        h
    }
}

fn endpoint_explicit_port(endpoint: Option<&Value>) -> i64 {
    let raw_s = str_or_empty(endpoint);
    let raw = trim_js(&raw_s);
    if raw.is_empty() {
        return 0;
    }
    let stripped = SCHEME_PREFIX_RE.replace(raw, "");
    let s = stripped.split('/').next().unwrap_or("");
    if s.is_empty() {
        return 0;
    }
    if s.starts_with('[') {
        let Some(close) = s.find(']') else {
            return 0;
        };
        let rest = &s[close + 1..];
        return if let Some(after) = rest.strip_prefix(':') {
            to_port(Some(&Value::String(after.to_string())))
        } else {
            0
        };
    }
    let (Some(first_colon), Some(last_colon)) = (s.find(':'), s.rfind(':')) else {
        return 0;
    };
    if first_colon != last_colon {
        return 0;
    }
    to_port(Some(&Value::String(s[last_colon + 1..].to_string())))
}

fn proxy_domains(p: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(arr) = p.get("customDomains").and_then(|v| v.as_array()) {
        for d in arr {
            let c = clean_domain(Some(d));
            if !c.is_empty() && !out.contains(&c) {
                out.push(c);
            }
        }
    }
    out
}

/// TS `findManagedFrpcForClient(frpcNodes, client, opts): T | null`
/// Returns the matching original node value (`None` corresponds to JSON `null`).
pub fn find_managed_frpc_for_client(
    frpc_nodes: &Value,
    client: &Value,
    opts: &Value,
) -> Option<Value> {
    let empty = Vec::new();
    let nodes: &[Value] = frpc_nodes
        .as_array()
        .map(|v| v.as_slice())
        .unwrap_or(&empty);
    let list: Vec<&Value> = nodes
        .iter()
        .filter(|n| {
            let k = n.get("kind");
            !k.is_some_and(js_truthy) || js_strict_eq(k, Some(&Value::String("frpc".to_string())))
        })
        .collect();

    let empty_str_val = Value::String(String::new());
    let cid_val = client
        .get("clientID")
        .filter(|v| js_truthy(v))
        .unwrap_or(&empty_str_val);
    let key_val = client
        .get("key")
        .filter(|v| js_truthy(v))
        .unwrap_or(&empty_str_val);

    let by_client_id: Vec<&&Value> = list
        .iter()
        .filter(|m| {
            let mc = m.get("clientId");
            mc.is_some_and(js_truthy)
                && (js_strict_eq(mc, Some(cid_val)) || js_strict_eq(mc, Some(key_val)))
        })
        .collect();
    if !by_client_id.is_empty() {
        let frps_id = opts.get("frpsId");
        let cluster_id = opts.get("clusterId");
        if let Some(m) = by_client_id.iter().find(|m| {
            m.get("upstreamNodeId").is_some_and(js_truthy)
                && js_strict_eq(m.get("upstreamNodeId"), frps_id)
        }) {
            return Some((***m).clone());
        }
        if let Some(m) = by_client_id
            .iter()
            .find(|m| js_strict_eq(m.get("clusterId"), cluster_id))
        {
            return Some((***m).clone());
        }
        return Some((*by_client_id[0]).clone());
    }

    let mut cand_set: HashSet<String> = HashSet::new();
    if let Some(endpoints) = opts
        .get("candidateEndpoints")
        .filter(|v| js_truthy(v))
        .and_then(|v| v.as_array())
    {
        for ep in endpoints.iter().filter(|e| js_truthy(e)) {
            cand_set.insert(norm_endpoint(Some(ep)));
        }
    }

    if !cand_set.is_empty() {
        let by_endpoint: Vec<&&Value> = list
            .iter()
            .filter(|m| cand_set.contains(&norm_endpoint(m.get("endpoint"))))
            .collect();
        if !by_endpoint.is_empty() {
            let frps_id = opts.get("frpsId");
            let cluster_id = opts.get("clusterId");
            if let Some(m) = by_endpoint
                .iter()
                .find(|m| js_strict_eq(m.get("upstreamNodeId"), frps_id))
            {
                return Some((***m).clone());
            }
            if let Some(m) = by_endpoint
                .iter()
                .find(|m| js_strict_eq(m.get("clusterId"), cluster_id))
            {
                return Some((***m).clone());
            }
            return Some((*by_endpoint[0]).clone());
        }
    }

    let frps_id = opts.get("frpsId");
    let cluster_id = opts.get("clusterId");
    let cid_truthy = js_truthy(cid_val);
    let hostname_truthy = client.get("hostname").is_some_and(js_truthy);
    let mut by_name: Vec<Value> = Vec::new();
    for m in &list {
        let upstream = m.get("upstreamNodeId");
        let same_upstream = js_strict_eq(upstream, frps_id);
        if !(same_upstream || js_strict_eq(m.get("clusterId"), cluster_id)) {
            continue;
        }
        // 显式绑定到其它 frps 的节点不能按名称被当前 frps 认领
        if upstream.is_some_and(js_truthy) && !same_upstream {
            continue;
        }
        let name = m.get("name");
        let cid_match = cid_truthy && js_strict_eq(name, Some(cid_val));
        let hostname_match =
            hostname_truthy && js_strict_eq(name, client.get("hostname"));
        if cid_match || hostname_match {
            by_name.push((*m).clone());
        }
    }
    if by_name.len() == 1 {
        return Some(by_name[0].clone());
    }
    if by_name.len() > 1 {
        // 多个同名已纳管节点：仅在能由显式 upstreamNodeId 唯一消歧时匹配，否则视为歧义不猜测
        let bound: Vec<&Value> = by_name
            .iter()
            .filter(|m| {
                m.get("upstreamNodeId").is_some_and(js_truthy)
                    && js_strict_eq(m.get("upstreamNodeId"), frps_id)
            })
            .collect();
        if bound.len() == 1 {
            return Some(bound[0].clone());
        }
    }

    // 4) 隧道交叉匹配（frpc 未配置固定 clientID 时 frps 上报的 clientID 为 runID）
    match_managed_frpc_by_tunnels(frpc_nodes, client, opts)
}

fn cross_port_type(p: &Value) -> String {
    let t = str_or_empty(p.get("type")).to_lowercase();
    if t.is_empty() {
        "tcp".to_string()
    } else {
        t
    }
}

fn is_vhost_proxy_type(t: &str) -> bool {
    t == "http" || t == "https"
}

/// TS `matchManagedFrpcByTunnels(frpcNodes, client, opts): T | null`
/// 交叉匹配（仅在前置规则都未命中后作为兜底）：
/// - 一个 frpc 只连一个上游 frps：候选节点必须确认绑定到当前 frps，且上游不是另一个 frps；
/// - 离线客户端（online === false，重启残留的历史 runID）不参与交叉匹配；
/// - 只使用双方都 online 的隧道端口/域名，http/https 不使用 vhost 端口做依据；
/// - frps 归属一致性校验：候选节点在线隧道中若某个端口在当前 frps 上属于别的 clientId，直接排除；
/// - 匹配强度不足或多个候选无法区分时返回 None，绝不猜测合并。
pub fn match_managed_frpc_by_tunnels(
    frpc_nodes: &Value,
    client: &Value,
    opts: &Value,
) -> Option<Value> {
    if client.get("online").and_then(|v| v.as_bool()) == Some(false) {
        return None;
    }
    let empty = Vec::new();
    let nodes: &[Value] = frpc_nodes
        .as_array()
        .map(|v| v.as_slice())
        .unwrap_or(&empty);
    let list: Vec<&Value> = nodes
        .iter()
        .filter(|n| {
            let k = n.get("kind");
            !k.is_some_and(js_truthy) || js_strict_eq(k, Some(&Value::String("frpc".to_string())))
        })
        .collect();
    let frps_id_str = str_or_empty(opts.get("frpsId"));
    let empty_str_val = Value::String(String::new());
    let cid_val = client
        .get("clientID")
        .filter(|v| js_truthy(v))
        .unwrap_or(&empty_str_val);
    let key_val = client
        .get("key")
        .filter(|v| js_truthy(v))
        .unwrap_or(&empty_str_val);
    let cid = str_or_empty(Some(cid_val));
    let key = str_or_empty(Some(key_val));

    let mut exclude_set: HashSet<String> = HashSet::new();
    if let Some(arr) = opts.get("excludeManagedIds").and_then(|v| v.as_array()) {
        for id in arr {
            if let Some(s) = id.as_str() {
                if !s.is_empty() {
                    exclude_set.insert(s.to_string());
                }
            }
        }
    }

    let mut frps_hosts_set: HashSet<String> = HashSet::new();
    if let Some(hosts) = opts.get("frpsHosts").and_then(|v| v.as_array()) {
        for h in hosts {
            let hk = host_key(Some(h));
            if !hk.is_empty() {
                frps_hosts_set.insert(hk);
            }
        }
    }

    let empty_arr = Vec::new();
    let matched: &[Value] = opts
        .get("matchedProxies")
        .and_then(|v| v.as_array())
        .map(|a| a.as_slice())
        .unwrap_or(&empty_arr);
    let mut rel_port_keys: Vec<String> = Vec::new();
    let mut rel_port_values: Vec<i64> = Vec::new();
    let mut rel_domains: Vec<String> = Vec::new();
    for p in matched {
        if !is_proxy_online(p) {
            continue;
        }
        let t = cross_port_type(p);
        if !is_vhost_proxy_type(&t) {
            let rp = extract_remote_port(p);
            let pk = format!("{}:{}", t, rp);
            if rp > 0 && !rel_port_keys.contains(&pk) {
                rel_port_keys.push(pk);
                if !rel_port_values.contains(&rp) {
                    rel_port_values.push(rp);
                }
            }
        }
        for d in proxy_domains(p) {
            if !rel_domains.contains(&d) {
                rel_domains.push(d);
            }
        }
    }
    if rel_port_keys.is_empty() && rel_domains.is_empty() {
        return None;
    }

    let frps_proxies_opt = opts.get("frpsProxies").and_then(|v| v.as_array());
    let has_frps_proxies = frps_proxies_opt.is_some();
    let mut frps_owners_by_port: HashMap<i64, Vec<String>> = HashMap::new();
    if let Some(frps_proxies) = frps_proxies_opt {
        for p in frps_proxies {
            if !is_proxy_online(p) {
                continue;
            }
            let t = cross_port_type(p);
            if is_vhost_proxy_type(&t) {
                continue;
            }
            let rp = extract_remote_port(p);
            if rp <= 0 {
                continue;
            }
            let owner = str_or_empty(p.get("clientId"));
            if owner.is_empty() {
                continue;
            }
            let entry = frps_owners_by_port.entry(rp).or_default();
            if !entry.contains(&owner) {
                entry.push(owner);
            }
        }
    }

    let up_id = |m: &Value| str_or_empty(m.get("upstreamNodeId"));
    let mu_up_id = |m: &Value| -> String {
        let Some(map) = opts.get("managedUpstreamFrps").and_then(|v| v.as_object()) else {
            return String::new();
        };
        let Some(mid) = m.get("id").and_then(|v| v.as_str()) else {
            return String::new();
        };
        map.get(mid)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let upstream_matches = |m: &Value| {
        let u = up_id(m);
        !u.is_empty() && u == frps_id_str
    };
    let server_addr_key = |m: &Value| host_key(m.get("serverAddr"));
    let bound_to_frps = |m: &Value| {
        if upstream_matches(m) {
            return true;
        }
        let mu = mu_up_id(m);
        if !mu.is_empty() && mu == frps_id_str {
            return true;
        }
        let sak = server_addr_key(m);
        !sak.is_empty() && frps_hosts_set.contains(&sak)
    };
    let no_upstream_conflict = |m: &Value| {
        if let Some(mid) = m.get("id").and_then(|v| v.as_str()) {
            if exclude_set.contains(mid) {
                return false;
            }
        }
        let u = up_id(m);
        if !u.is_empty() && u != frps_id_str {
            return false;
        }
        let mu = mu_up_id(m);
        if !mu.is_empty() && mu != frps_id_str {
            return false;
        }
        true
    };
    let in_candidate_scope = |m: &Value| no_upstream_conflict(m) && bound_to_frps(m);
    let narrow_unique = |arr: Vec<&Value>| -> Option<Value> {
        let by_up: Vec<&Value> = arr.iter().copied().filter(|m| upstream_matches(m)).collect();
        let top = if !by_up.is_empty() { by_up } else { arr };
        if top.len() == 1 {
            Some(top[0].clone())
        } else {
            None
        }
    };

    // 4a) 管理端地址直接指向当前 frps 上属于该客户端的在线隧道端口（endpoint 本身即证明经由当前 frps 隧道）
    let by_tunnel_endpoint: Vec<&Value> = list
        .iter()
        .filter(|m| {
            if !no_upstream_conflict(m) {
                return false;
            }
            let ep_port = endpoint_explicit_port(m.get("endpoint"));
            let ep_host = host_key(m.get("endpoint"));
            ep_port > 0
                && !ep_host.is_empty()
                && frps_hosts_set.contains(&ep_host)
                && rel_port_values.contains(&ep_port)
        })
        .copied()
        .collect();
    if !by_tunnel_endpoint.is_empty() {
        return narrow_unique(by_tunnel_endpoint);
    }

    // 4b) 双方在线隧道共享绑定 + frps 端口归属一致性校验
    let Some(managed_proxies_map) = opts.get("managedProxies").and_then(|v| v.as_object()) else {
        return None;
    };
    let mut scored: Vec<(&Value, i64)> = Vec::new();
    for m in &list {
        if !in_candidate_scope(m) {
            continue;
        }
        let Some(m_id) = m.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(m_proxies) = managed_proxies_map
            .get(m_id)
            .and_then(|v| v.as_array())
            .filter(|a| !a.is_empty())
        else {
            continue;
        };
        let m_online: Vec<&Value> = m_proxies.iter().filter(|mp| is_proxy_online(mp)).collect();
        if m_online.is_empty() {
            continue;
        }

        if has_frps_proxies {
            let mut conflict = false;
            for mp in &m_online {
                let t = cross_port_type(mp);
                if is_vhost_proxy_type(&t) {
                    continue;
                }
                let rp = extract_remote_port(mp);
                if rp <= 0 {
                    continue;
                }
                if let Some(owners) = frps_owners_by_port.get(&rp) {
                    if !owners.is_empty()
                        && !owners
                            .iter()
                            .any(|o| o.as_str() == cid || (!key.is_empty() && o.as_str() == key))
                    {
                        conflict = true;
                        break;
                    }
                }
            }
            if conflict {
                continue;
            }
        }

        let mut m_port_keys: Vec<String> = Vec::new();
        let mut m_domains: Vec<String> = Vec::new();
        for mp in &m_online {
            let t = cross_port_type(mp);
            if !is_vhost_proxy_type(&t) {
                let rp = extract_remote_port(mp);
                let pk = format!("{}:{}", t, rp);
                if rp > 0 && !m_port_keys.contains(&pk) {
                    m_port_keys.push(pk);
                }
            }
            for d in proxy_domains(mp) {
                if !m_domains.contains(&d) {
                    m_domains.push(d);
                }
            }
        }

        let shared_ports = rel_port_keys.iter().filter(|k| m_port_keys.contains(k)).count() as i64;
        let shared_domains = rel_domains.iter().filter(|d| m_domains.contains(d)).count() as i64;
        let qualifies = shared_ports >= 2
            || (shared_ports == 1 && rel_port_keys.len() == 1 && m_port_keys.len() == 1)
            || shared_domains >= 2
            || (shared_domains >= 1 && shared_ports >= 1);
        if qualifies {
            scored.push((*m, shared_ports + shared_domains));
        }
    }

    if scored.is_empty() {
        return None;
    }
    let max_score = scored.iter().map(|(_, s)| *s).max().unwrap_or(0);
    let top: Vec<&Value> = scored
        .iter()
        .filter(|(_, s)| *s == max_score)
        .map(|(m, _)| *m)
        .collect();
    narrow_unique(top)
}

/// TS `resolveExclusiveCrossMatches(frpcNodes, requests): Record<string, T | null>`
/// 批量解析交叉匹配并保证一对一独占：
/// - 已被规则 1–3 匹配的已纳管节点先保留，不再参与其它客户端的交叉匹配；
/// - 同一已纳管 frpc 最多匹配一个 frps 客户端（绝不被两台 frps / 两个不同 frpc 同时认领）；
/// - 若多个客户端同时交叉匹配到同一个已纳管节点，说明存在歧义，则这些客户端全部不做交叉匹配。
pub fn resolve_exclusive_cross_matches(frpc_nodes: &Value, requests: &Value) -> Value {
    let empty = Vec::new();
    let reqs: &[Value] = requests.as_array().map(|v| v.as_slice()).unwrap_or(&empty);
    let mut results = Map::new();
    let mut reserved_ids: Vec<String> = Vec::new();
    let mut pending: Vec<&Value> = Vec::new();
    let mut early_claims: Vec<(&Value, Value)> = Vec::new();

    for req in reqs {
        let client = req.get("client").cloned().unwrap_or(Value::Null);
        let mut opts_obj = req
            .get("opts")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        opts_obj.insert("matchedProxies".to_string(), Value::Array(Vec::new()));
        if !opts_obj.get("clusterId").is_some_and(js_truthy) {
            opts_obj.insert("clusterId".to_string(), Value::String(String::new()));
        }
        if !opts_obj.get("candidateEndpoints").is_some_and(|v| v.is_array()) {
            opts_obj.insert("candidateEndpoints".to_string(), Value::Array(Vec::new()));
        }
        let m = find_managed_frpc_for_client(frpc_nodes, &client, &Value::Object(opts_obj));
        let mut claimed = false;
        if let Some(mv) = m {
            let explicit_upstream = mv
                .get("upstreamNodeId")
                .filter(|v| js_truthy(v))
                .cloned();
            let req_frps_id = req
                .get("opts")
                .and_then(|o| o.get("frpsId"))
                .filter(|v| js_truthy(v))
                .cloned();
            let upstream_conflict = match (&explicit_upstream, &req_frps_id) {
                (Some(up), Some(fid)) => !js_strict_eq(Some(up), Some(fid)),
                _ => false,
            };
            if !upstream_conflict {
                early_claims.push((req, mv));
                claimed = true;
            }
        }
        if !claimed {
            pending.push(req);
        }
    }

    // 规则 1–3 的早期命中同样必须满足一对一独占：同一已纳管节点被多个请求认领时视为歧义，
    // 仅在能由显式上游唯一归属时保留一个，其余放回隧道交叉匹配继续裁决。
    let mut group_index: HashMap<String, usize> = HashMap::new();
    let mut groups: Vec<Vec<usize>> = Vec::new();
    for (i, (_req, mv)) in early_claims.iter().enumerate() {
        let id = mv
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if let Some(&gi) = group_index.get(&id) {
            groups[gi].push(i);
        } else {
            group_index.insert(id, groups.len());
            groups.push(vec![i]);
        }
    }
    let mut accepted_claim = vec![false; early_claims.len()];
    for group in groups {
        if group.len() == 1 {
            accepted_claim[group[0]] = true;
            continue;
        }
        let bound_winners: Vec<usize> = group
            .iter()
            .copied()
            .filter(|&i| {
                let (req, mv) = &early_claims[i];
                let upstream = mv.get("upstreamNodeId").filter(|v| js_truthy(v));
                let req_frps = req
                    .get("opts")
                    .and_then(|o| o.get("frpsId"))
                    .filter(|v| js_truthy(v));
                upstream.is_some_and(|up| {
                    req_frps.is_some_and(|fid| js_strict_eq(Some(up), Some(fid)))
                })
            })
            .collect();
        if bound_winners.len() == 1 {
            accepted_claim[bound_winners[0]] = true;
        }
    }
    for (i, (req, mv)) in early_claims.into_iter().enumerate() {
        if accepted_claim[i] {
            let key = str_or_empty(req.get("key"));
            if let Some(id) = mv.get("id").and_then(|v| v.as_str()) {
                if !id.is_empty() && !reserved_ids.iter().any(|x| x == id) {
                    reserved_ids.push(id.to_string());
                }
            }
            results.insert(key, mv);
        } else {
            pending.push(req);
        }
    }

    let mut proposals: Vec<(String, Option<Value>)> = Vec::new();
    let mut counts: HashMap<String, usize> = HashMap::new();
    let reserved_val: Vec<Value> = reserved_ids
        .iter()
        .map(|id| Value::String(id.clone()))
        .collect();
    for req in pending {
        let key = str_or_empty(req.get("key"));
        let client = req.get("client").cloned().unwrap_or(Value::Null);
        let mut opts_obj = req
            .get("opts")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        opts_obj.insert(
            "excludeManagedIds".to_string(),
            Value::Array(reserved_val.clone()),
        );
        let m = match_managed_frpc_by_tunnels(frpc_nodes, &client, &Value::Object(opts_obj));
        if let Some(mv) = &m {
            if let Some(id) = mv.get("id").and_then(|v| v.as_str()) {
                *counts.entry(id.to_string()).or_insert(0) += 1;
            }
        }
        proposals.push((key, m));
    }

    for (key, m) in proposals {
        let accepted = match &m {
            Some(mv) => mv
                .get("id")
                .and_then(|v| v.as_str())
                .is_some_and(|id| counts.get(id).copied().unwrap_or(0) == 1),
            None => false,
        };
        if accepted {
            results.insert(key, m.unwrap_or(Value::Null));
        } else {
            results.insert(key, Value::Null);
        }
    }
    Value::Object(results)
}
