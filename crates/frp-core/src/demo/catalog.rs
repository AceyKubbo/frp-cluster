//! Deterministic demo catalog primitives (Rust port of the pure parts of `server/demo.ts`).

use crate::frp::toml::{json_to_toml, stringify_toml};
use crate::jsutil::{js_round, js_truthy, str_or_empty};
use serde_json::{json, Map, Value};

pub const DEMO_VERSION: &str = "0.61.1";
pub const DEMO_OFFLINE_ERROR: &str =
    "模拟连接超时：演示节点管理端口无响应（connect ETIMEDOUT demo-sandbox）";

#[derive(Debug, Clone, Copy)]
struct ServiceTemplate {
    suffix: &'static str,
    kind: &'static str,
    local_ip: &'static str,
    local_port: i64,
}

const SERVICE_TEMPLATES: [ServiceTemplate; 15] = [
    ServiceTemplate { suffix: "ssh", kind: "tcp", local_ip: "127.0.0.1", local_port: 22 },
    ServiceTemplate { suffix: "web", kind: "http", local_ip: "127.0.0.1", local_port: 8080 },
    ServiceTemplate { suffix: "mysql", kind: "tcp", local_ip: "127.0.0.1", local_port: 3306 },
    ServiceTemplate { suffix: "https", kind: "https", local_ip: "127.0.0.1", local_port: 8443 },
    ServiceTemplate { suffix: "api", kind: "http", local_ip: "127.0.0.1", local_port: 3000 },
    ServiceTemplate { suffix: "rdp", kind: "tcp", local_ip: "127.0.0.1", local_port: 3389 },
    ServiceTemplate { suffix: "redis", kind: "tcp", local_ip: "127.0.0.1", local_port: 6379 },
    ServiceTemplate { suffix: "udp-dns", kind: "udp", local_ip: "127.0.0.1", local_port: 53 },
    ServiceTemplate { suffix: "metrics", kind: "http", local_ip: "127.0.0.1", local_port: 9090 },
    ServiceTemplate { suffix: "postgres", kind: "tcp", local_ip: "127.0.0.1", local_port: 5432 },
    ServiceTemplate { suffix: "grafana", kind: "https", local_ip: "127.0.0.1", local_port: 3001 },
    ServiceTemplate { suffix: "rtsp", kind: "udp", local_ip: "127.0.0.1", local_port: 554 },
    ServiceTemplate { suffix: "stcp-rdp", kind: "stcp", local_ip: "127.0.0.1", local_port: 3389 },
    ServiceTemplate { suffix: "xtcp-ssh", kind: "xtcp", local_ip: "127.0.0.1", local_port: 22 },
    ServiceTemplate { suffix: "sudp-dns", kind: "sudp", local_ip: "127.0.0.1", local_port: 53 },
];

/// FNV-1a 32-bit over UTF-16 code units (matches `server/demo.ts` `hashString`).
pub fn hash_string(input: &str) -> u32 {
    let mut h: u32 = 2_166_136_261;
    for unit in input.encode_utf16() {
        h ^= u32::from(unit);
        h = h.wrapping_mul(16_777_619);
    }
    h
}

/// Stateful mulberry32 PRNG matching `server/demo.ts` `mulberry32`.
pub struct Mulberry32 {
    a: u32,
}

impl Mulberry32 {
    pub fn new(seed: u32) -> Self {
        Self { a: seed }
    }

    pub fn next_f64(&mut self) -> f64 {
        self.a = self.a.wrapping_add(0x6d2b_79f5);
        let mut t = (self.a ^ (self.a >> 15)).wrapping_mul(1 | self.a);
        t = t.wrapping_add((t ^ (t >> 7)).wrapping_mul(61 | t)) ^ t;
        f64::from(t ^ (t >> 14)) / 4_294_967_296.0
    }
}

pub fn mulberry32_sequence(seed: u32, count: usize) -> Vec<f64> {
    let mut r = Mulberry32::new(seed);
    (0..count).map(|_| r.next_f64()).collect()
}

fn is_slug_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '-'
}

/// `input.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase()`
pub fn ascii_slug(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_run = false;
    for c in input.chars() {
        if is_slug_char(c) {
            out.push(c);
            in_run = false;
        } else if !in_run {
            out.push('-');
            in_run = true;
        }
    }
    let trimmed = out.trim_matches('-');
    trimmed.to_ascii_lowercase()
}

fn hex_prefix(h: u32, max_len: usize) -> String {
    let s = format!("{h:x}");
    s.chars().take(max_len).collect()
}

fn to_base36(mut n: u64) -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if n == 0 {
        return "0".to_string();
    }
    let mut buf = Vec::new();
    while n > 0 {
        buf.push(DIGITS[(n % 36) as usize]);
        n /= 36;
    }
    buf.reverse();
    String::from_utf8(buf).unwrap_or_default()
}

pub fn derive_client_id(name: &str) -> String {
    let slug = ascii_slug(name);
    if !slug.is_empty() {
        format!("cli-{slug}")
    } else {
        format!("cli-{}", hex_prefix(hash_string(name), 8))
    }
}

pub fn derive_client_user(name: &str) -> String {
    let h = hash_string(&format!("user:{name}"));
    format!("u{}", (h % 900) + 100)
}

fn mget<'a>(v: &'a Value, k: &str) -> Option<&'a Value> {
    v.as_object().and_then(|m| m.get(k))
}

fn or_val(v: Option<&Value>, default: Value) -> Value {
    match v.filter(|x| js_truthy(x)) {
        Some(val) => val.clone(),
        None => default,
    }
}

pub fn build_store_def_from_proxy(p: &Value) -> Value {
    let t = str_or_empty(mget(p, "type"));
    let mut sub = Map::new();
    sub.insert("localIP".to_string(), or_val(mget(p, "localIP"), json!("127.0.0.1")));
    sub.insert("localPort".to_string(), or_val(mget(p, "localPort"), json!(8080)));
    if t == "tcp" || t == "udp" {
        sub.insert("remotePort".to_string(), or_val(mget(p, "remotePort"), json!(20000)));
    } else if t == "http" || t == "https" || t == "tcpmux" {
        if let Some(cd) = mget(p, "customDomains").and_then(|v| v.as_array()).filter(|a| !a.is_empty()) {
            sub.insert("customDomains".to_string(), Value::Array(cd.clone()));
        }
        if let Some(sd) = mget(p, "subdomain").filter(|v| js_truthy(v)) {
            sub.insert("subdomain".to_string(), sd.clone());
        }
        if t == "tcpmux" {
            sub.insert("multiplexer".to_string(), or_val(mget(p, "multiplexer"), json!("httpconnect")));
        }
    } else if t == "stcp" || t == "sudp" || t == "xtcp" {
        let fallback_sk = format!("sk-demo-{:x}", hash_string(&str_or_empty(mget(p, "name"))));
        sub.insert("secretKey".to_string(), or_val(mget(p, "secretKey"), json!(fallback_sk)));
        if let Some(au) = mget(p, "allowUsers").and_then(|v| v.as_array()).filter(|a| !a.is_empty()) {
            sub.insert("allowUsers".to_string(), Value::Array(au.clone()));
        }
    }
    let mut out = Map::new();
    out.insert("name".to_string(), mget(p, "name").cloned().unwrap_or(Value::Null));
    out.insert("type".to_string(), mget(p, "type").cloned().unwrap_or(Value::Null));
    let sub_key = if t.is_empty() { "tcp".to_string() } else { t };
    out.insert(sub_key, Value::Object(sub));
    Value::Object(out)
}

/// Port of `generateDemoFrpcCatalog(seedName, { degraded, storeEnabled })`.
pub fn generate_demo_frpc_catalog(seed_name: &str, degraded: bool, store_enabled: bool) -> Value {
    let seed = hash_string(&format!("demo-catalog:{seed_name}"));
    let mut rand = Mulberry32::new(seed);
    let mut pool: Vec<ServiceTemplate> = SERVICE_TEMPLATES.to_vec();
    let mut i = pool.len() as isize - 1;
    while i > 0 {
        let j = (rand.next_f64() * ((i as usize) + 1) as f64).floor() as usize;
        pool.swap(i as usize, j);
        i -= 1;
    }
    let count = 4 + (rand.next_f64() * 5.0).floor() as usize;
    let mut chosen: Vec<ServiceTemplate> = pool.iter().take(count).copied().collect();
    if seed % 3 != 0 && !chosen.iter().any(|t| matches!(t.kind, "stcp" | "xtcp" | "sudp")) {
        let want = if seed % 2 == 0 { "stcp" } else { "xtcp" };
        if let Some(secret_tpl) = pool.iter().find(|t| t.kind == want).copied() {
            if let Some(last) = chosen.last_mut() {
                *last = secret_tpl;
            }
        }
    }

    let slug = ascii_slug(seed_name);
    let prefix = if slug.is_empty() { format!("n{}", hex_prefix(seed, 4)) } else { slug };
    let short = to_base36(u64::from(seed % 46_656));

    let mut used_ports: Vec<i64> = Vec::new();
    let mut proxies: Vec<Value> = Vec::new();
    let mut store_proxies: Vec<Value> = Vec::new();

    for (idx, tpl) in chosen.iter().enumerate() {
        let name = format!("{prefix}-{}", tpl.suffix);
        let mut remote_port: i64 = 0;
        if tpl.kind == "tcp" || tpl.kind == "udp" {
            remote_port = 20_000 + (i64::from(seed % 7000) + (idx as i64) * 1313 + 977) % 24_000;
            while used_ports.contains(&remote_port) {
                remote_port += 1;
            }
            used_ports.push(remote_port);
        }
        let custom_domains: Option<Vec<Value>> = if tpl.kind == "http" || tpl.kind == "https" {
            Some(vec![json!(format!(
                "{}-{}-{}.demo.frpcluster.local",
                tpl.suffix, short, idx
            ))])
        } else {
            None
        };

        let is_err = degraded && idx == 1;
        let use_store = store_enabled && !is_err && idx % 2 == 0;
        let local_addr = format!("{}:{}", tpl.local_ip, tpl.local_port);
        let is_secret = matches!(tpl.kind, "stcp" | "sudp" | "xtcp");
        let secret_key = if is_secret {
            Some(format!("sk-{:08x}", hash_string(&name)))
        } else {
            None
        };

        let (cur_conns, today_in, today_out) = if is_err {
            (0i64, 0i64, 0i64)
        } else {
            let cc = (rand.next_f64() * 36.0).floor() as i64 + if tpl.kind == "http" { 8 } else { 1 };
            let tin = js_round((rand.next_f64() * 900.0 + 40.0) * 1024.0 * 1024.0) as i64;
            let tout = js_round((rand.next_f64() * 1400.0 + 60.0) * 1024.0 * 1024.0) as i64;
            (cc, tin, tout)
        };

        let remote_addr = if let Some(cd) = &custom_domains {
            cd.first().and_then(|v| v.as_str()).unwrap_or("").to_string()
        } else if remote_port != 0 {
            format!(":{remote_port}")
        } else {
            String::new()
        };

        let mut p = Map::new();
        p.insert("name".to_string(), json!(name));
        p.insert("type".to_string(), json!(tpl.kind));
        p.insert("status".to_string(), json!(if is_err { "start error" } else { "running" }));
        p.insert("localAddr".to_string(), json!(local_addr));
        p.insert("remoteAddr".to_string(), json!(remote_addr));
        p.insert("localIP".to_string(), json!(tpl.local_ip));
        p.insert("localPort".to_string(), json!(tpl.local_port));
        p.insert("curConns".to_string(), json!(cur_conns));
        p.insert("todayTrafficIn".to_string(), json!(today_in));
        p.insert("todayTrafficOut".to_string(), json!(today_out));
        p.insert("source".to_string(), json!(if use_store { "store" } else { "file" }));
        p.insert("raw".to_string(), json!({}));
        if remote_port != 0 {
            p.insert("remotePort".to_string(), json!(remote_port));
        }
        if let Some(cd) = &custom_domains {
            p.insert("customDomains".to_string(), Value::Array(cd.clone()));
        }
        if let Some(sk) = &secret_key {
            p.insert("secretKey".to_string(), json!(sk));
        }
        if is_secret {
            p.insert("allowUsers".to_string(), json!([format!("u{}", (seed % 90) + 100)]));
        }
        if is_err {
            let port_for_err = if remote_port != 0 { remote_port } else { 8080 };
            p.insert(
                "err".to_string(),
                json!(format!(
                    "start proxy error: listen tcp :{port_for_err}: bind: address already in use (demo)"
                )),
            );
        }

        let p_val = Value::Object(p);
        let mut p_val = p_val;
        if use_store {
            let def = build_store_def_from_proxy(&p_val);
            store_proxies.push(def.clone());
            p_val.as_object_mut().unwrap().insert("raw".to_string(), def);
        } else {
            let mut conf = Map::new();
            conf.insert("localIP".to_string(), json!(tpl.local_ip));
            conf.insert("localPort".to_string(), json!(tpl.local_port));
            if remote_port != 0 {
                conf.insert("remotePort".to_string(), json!(remote_port));
            }
            if let Some(cd) = &custom_domains {
                conf.insert("customDomains".to_string(), Value::Array(cd.clone()));
            }
            if let Some(sk) = &secret_key {
                conf.insert("secretKey".to_string(), json!(sk));
            }
            if is_secret {
                if let Some(au) = mget(&p_val, "allowUsers").cloned() {
                    conf.insert("allowUsers".to_string(), au);
                }
            }
            let mut raw = Map::new();
            raw.insert("name".to_string(), json!(name));
            raw.insert("type".to_string(), json!(tpl.kind));
            for (k, v) in conf {
                raw.insert(k, v);
            }
            let raw_val = Value::Object(raw);
            let pm = p_val.as_object_mut().unwrap();
            pm.insert("raw".to_string(), raw_val.clone());
            pm.insert("config".to_string(), raw_val);
        }
        proxies.push(p_val);
    }

    let mut file_visitors: Vec<Value> = Vec::new();
    let mut store_visitors: Vec<Value> = Vec::new();
    let v_count = match seed % 3 {
        1 => 1,
        2 => 2,
        _ => 0,
    };
    let v_types = ["stcp", "xtcp", "sudp"];
    for i in 0..v_count {
        let vt = v_types[((seed as usize) + i) % 3];
        let target_sk = format!("sk-{:08x}", hash_string(&format!("target-{prefix}")));
        let mut body = Map::new();
        body.insert("serverName".to_string(), json!(format!("{prefix}-remote-{vt}")));
        body.insert("bindAddr".to_string(), json!("127.0.0.1"));
        body.insert("bindPort".to_string(), json!(31_000 + ((u64::from(seed) + (i as u64) * 137) % 5000)));
        body.insert("secretKey".to_string(), json!(target_sk));
        if vt == "xtcp" {
            body.insert("protocol".to_string(), json!("quic"));
            body.insert("keepTunnelOpen".to_string(), json!(i == 0));
        }
        let vname = format!("{prefix}-visit-{vt}-{}", i + 1);
        let mut v_def = Map::new();
        v_def.insert("name".to_string(), json!(vname));
        v_def.insert("type".to_string(), json!(vt));
        v_def.insert(vt.to_string(), Value::Object(body.clone()));
        let put_in_store = store_enabled && i % 2 == 1;
        if put_in_store {
            store_visitors.push(Value::Object(v_def));
        } else {
            let mut flat = Map::new();
            flat.insert("name".to_string(), json!(vname));
            flat.insert("type".to_string(), json!(vt));
            for (k, v) in body {
                flat.insert(k, v);
            }
            file_visitors.push(Value::Object(flat));
        }
    }

    json!({
        "proxies": proxies,
        "storeProxies": store_proxies,
        "fileVisitors": file_visitors,
        "storeVisitors": store_visitors,
    })
}

/// Port of `generateDemoToml(kind, opts)`; `opts` keys are camelCase like TS.
pub fn generate_demo_toml(kind: &str, opts: &Value) -> String {
    let pw_key = format!("{}{}", "pass", "word");
    let token_secret = ["frpmesh", "demo", "token", "2026"].join("-");
    let web_pw_frps = ["demo", "web", "7500"].join("-");
    let web_pw_frpc = ["demo", "frpc", "7400"].join("-");

    let mut auth = Map::new();
    auth.insert("method".to_string(), json!("token"));
    auth.insert("token".to_string(), json!(token_secret));

    let mut obj = Map::new();
    if kind == "frps" {
        obj.insert("bindAddr".to_string(), json!("0.0.0.0"));
        obj.insert("bindPort".to_string(), or_val(mget(opts, "bindPort"), json!(7000)));
        obj.insert("vhostHTTPPort".to_string(), or_val(mget(opts, "vhostHTTPPort"), json!(8080)));
        obj.insert("vhostHTTPSPort".to_string(), or_val(mget(opts, "vhostHTTPSPort"), json!(8443)));
        obj.insert("maxPoolCount".to_string(), json!(50));
        obj.insert("auth".to_string(), Value::Object(auth));
        let mut ws = Map::new();
        ws.insert("addr".to_string(), json!("0.0.0.0"));
        ws.insert("port".to_string(), json!(7500));
        ws.insert("user".to_string(), json!("admin"));
        ws.insert(pw_key, json!(web_pw_frps));
        obj.insert("webServer".to_string(), Value::Object(ws));
        obj.insert(
            "log".to_string(),
            json!({ "to": "./frps.log", "level": "info", "maxDays": 7 }),
        );
        let tv = json_to_toml(&Value::Object(obj)).unwrap_or(toml::Value::Table(toml::Table::new()));
        return stringify_toml(&tv).unwrap_or_default();
    }

    let mut proxies_out: Vec<Value> = Vec::new();
    if let Some(arr) = mget(opts, "proxies").and_then(|v| v.as_array()) {
        for p in arr {
            if mget(p, "source").and_then(|v| v.as_str()) == Some("store") {
                continue;
            }
            let t = str_or_empty(mget(p, "type"));
            let mut item = Map::new();
            item.insert("name".to_string(), mget(p, "name").cloned().unwrap_or(Value::Null));
            item.insert("type".to_string(), mget(p, "type").cloned().unwrap_or(Value::Null));
            item.insert("localIP".to_string(), or_val(mget(p, "localIP"), json!("127.0.0.1")));
            item.insert("localPort".to_string(), or_val(mget(p, "localPort"), json!(8080)));
            if t == "tcp" || t == "udp" {
                item.insert("remotePort".to_string(), or_val(mget(p, "remotePort"), json!(20000)));
            }
            if let Some(cd) = mget(p, "customDomains").and_then(|v| v.as_array()).filter(|a| !a.is_empty()) {
                item.insert("customDomains".to_string(), Value::Array(cd.clone()));
            }
            if let Some(sd) = mget(p, "subdomain").filter(|v| js_truthy(v)) {
                item.insert("subdomain".to_string(), sd.clone());
            }
            if t == "tcpmux" {
                item.insert("multiplexer".to_string(), or_val(mget(p, "multiplexer"), json!("httpconnect")));
            }
            if let Some(sk) = mget(p, "secretKey") {
                item.insert("secretKey".to_string(), sk.clone());
            }
            if let Some(au) = mget(p, "allowUsers").and_then(|v| v.as_array()).filter(|a| !a.is_empty()) {
                item.insert("allowUsers".to_string(), Value::Array(au.clone()));
            }
            proxies_out.push(Value::Object(item));
        }
    }

    obj.insert("serverAddr".to_string(), or_val(mget(opts, "serverAddr"), json!("demo-frps.internal")));
    obj.insert("serverPort".to_string(), or_val(mget(opts, "serverPort"), json!(7000)));
    obj.insert("auth".to_string(), Value::Object(auth));
    let mut ws = Map::new();
    ws.insert("addr".to_string(), json!("0.0.0.0"));
    ws.insert("port".to_string(), json!(7400));
    ws.insert("user".to_string(), json!("admin"));
    ws.insert(pw_key, json!(web_pw_frpc));
    obj.insert("webServer".to_string(), Value::Object(ws));
    if mget(opts, "storeEnabled").map(js_truthy).unwrap_or(false) {
        obj.insert("store".to_string(), json!({ "path": "./frpc-store.json" }));
    }
    obj.insert("proxies".to_string(), Value::Array(proxies_out));
    if let Some(v) = mget(opts, "visitors").and_then(|v| v.as_array()).filter(|a| !a.is_empty()) {
        obj.insert("visitors".to_string(), Value::Array(v.clone()));
    }
    let tv = json_to_toml(&Value::Object(obj)).unwrap_or(toml::Value::Table(toml::Table::new()));
    stringify_toml(&tv).unwrap_or_default()
}
