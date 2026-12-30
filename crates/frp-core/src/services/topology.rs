use crate::api::{boxed_handler, ApiRequest, ApiResponse, RequestContext};
use crate::db::rows::{json_parse, list_clusters_dto, list_node_dtos};
use crate::db::all_sql;
use crate::error::CoreResult;
use crate::frp::adapter::is_proxy_online_status;
use crate::frpc_admin::{
    match_client_proxies, resolve_exclusive_cross_matches, resolve_frpc_admin_endpoint,
};
use crate::jsutil::{js_round, js_string, js_to_number, js_truthy, now_iso, str_or_empty, to_number};
use crate::model::{ClusterDto, NodeDto};
use crate::runtime::RuntimeCore;
use rusqlite::Connection;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use url::Url;

struct NodeBundle {
    proxies: Vec<Value>,
    visitors: Vec<Value>,
    clients: Vec<Value>,
    server_info: Value,
}

struct GraphAcc {
    lanes: Vec<Value>,
    graph_nodes: Vec<Value>,
    graph_edges: Vec<Value>,
    node_ids: HashSet<String>,
    edge_ids: HashSet<String>,
    connected_pairs: HashSet<String>,
    linked_frpc_targets: HashSet<String>,
}

impl GraphAcc {
    fn new() -> Self {
        Self {
            lanes: Vec::new(),
            graph_nodes: Vec::new(),
            graph_edges: Vec::new(),
            node_ids: HashSet::new(),
            edge_ids: HashSet::new(),
            connected_pairs: HashSet::new(),
            linked_frpc_targets: HashSet::new(),
        }
    }

    fn add_node(&mut self, n: Value) {
        let id = str_or_empty(n.get("id"));
        if self.node_ids.contains(&id) {
            return;
        }
        self.node_ids.insert(id);
        self.graph_nodes.push(n);
    }

    fn add_edge(&mut self, e: Value) {
        let id = str_or_empty(e.get("id"));
        let source = str_or_empty(e.get("source"));
        let target = str_or_empty(e.get("target"));
        if self.edge_ids.contains(&id)
            || !self.node_ids.contains(&source)
            || !self.node_ids.contains(&target)
        {
            return;
        }
        self.edge_ids.insert(id);
        self.graph_edges.push(e);
    }

    fn link_frps_to_frpc(&mut self, frps_id: &str, target_graph_node_id: &str, status: &str, label: &str) {
        let pair_key = format!("{frps_id}->{target_graph_node_id}");
        // 一个 frpc 只能有一个上游 frps：即使匹配结果异常也绝不画出两个 frps 指向同一个 frpc
        if self.connected_pairs.contains(&pair_key)
            || self.linked_frpc_targets.contains(target_graph_node_id)
        {
            return;
        }
        self.connected_pairs.insert(pair_key);
        self.linked_frpc_targets.insert(target_graph_node_id.to_string());
        self.add_edge(obj(vec![
            (
                "id",
                json!(format!(
                    "e-tun-{}-{}",
                    safe_id_part(frps_id),
                    safe_id_part(target_graph_node_id)
                )),
            ),
            ("source", json!(format!("node-{frps_id}"))),
            ("target", json!(target_graph_node_id)),
            ("label", json!(label)),
            ("status", json!(status)),
        ]));
    }
}

fn obj(pairs: Vec<(&str, Value)>) -> Value {
    Value::Object(map_of(pairs))
}

fn map_of(pairs: Vec<(&str, Value)>) -> Map<String, Value> {
    let mut m = Map::new();
    for (k, v) in pairs {
        m.insert(k.to_string(), v);
    }
    m
}

fn insert_opt(map: &mut Map<String, Value>, key: &str, val: Option<&Value>) {
    if let Some(v) = val {
        map.insert(key.to_string(), v.clone());
    }
}

fn json_arr(v: Value) -> Vec<Value> {
    v.as_array().cloned().unwrap_or_default()
}

fn pick<'a>(obj: Option<&'a Value>, keys: &[&str]) -> Option<&'a Value> {
    let map = obj?.as_object()?;
    for k in keys {
        if let Some(v) = map.get(*k) {
            if !v.is_null() {
                return Some(v);
            }
        }
    }
    None
}

fn num_json(n: f64) -> Value {
    if !n.is_finite() {
        return Value::Null;
    }
    if n == 0.0 {
        return json!(0);
    }
    if n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_992.0 {
        json!(n as i64)
    } else {
        serde_json::Number::from_f64(n)
            .map(Value::Number)
            .unwrap_or(Value::Null)
    }
}

/// Exact JS `Number.prototype.toFixed(1)` (round half away from zero on exact binary value).
fn js_to_fixed1(x: f64) -> String {
    if !x.is_finite() || x <= 0.0 {
        return x.to_string();
    }
    let bits = x.to_bits();
    let exp = ((bits >> 52) & 0x7ff) as i32;
    let frac = bits & ((1u64 << 52) - 1);
    let (mant, e2): (u128, i32) = if exp == 0 {
        (frac as u128, -1074)
    } else {
        ((frac | (1u64 << 52)) as u128, exp - 1075)
    };
    // x * 10 == mant * 5 * 2^(e2 + 1)
    let num = mant.saturating_mul(5);
    let k = e2 + 1;
    let scaled: u128 = if k >= 100 {
        return format!("{x:.1}");
    } else if k >= 0 {
        num << (k as u32)
    } else {
        let shift = (-k) as u32;
        if shift >= 128 {
            0
        } else {
            let q = num >> shift;
            let rem = num - (q << shift);
            let half = 1u128 << (shift - 1);
            if rem >= half {
                q + 1
            } else {
                q
            }
        }
    };
    format!("{}.{:01}", scaled / 10, scaled % 10)
}

fn endpoint_host(endpoint: &str) -> String {
    if let Ok(u) = Url::parse(endpoint) {
        if let Some(h) = u.host_str() {
            return h.to_string();
        }
    }
    let stripped = match endpoint.find("://") {
        Some(idx) if idx > 0 && !endpoint[..idx].contains(':') => &endpoint[idx + 3..],
        _ => endpoint,
    };
    stripped
        .split(':')
        .next()
        .unwrap_or("")
        .split('/')
        .next()
        .unwrap_or("")
        .to_string()
}

fn short_rate(bps: f64) -> String {
    let n = if bps != 0.0 { bps } else { 0.0 };
    if n <= 0.0 {
        return "0 KB/s".to_string();
    }
    if n >= 1024.0 * 1024.0 * 1024.0 {
        return format!("{} GB/s", js_to_fixed1(n / 1024.0 / 1024.0 / 1024.0));
    }
    if n >= 1024.0 * 1024.0 {
        return format!("{} MB/s", js_to_fixed1(n / 1024.0 / 1024.0));
    }
    let kb = js_round(n / 1024.0).max(1.0);
    format!("{} KB/s", js_string(&num_json(kb)))
}

fn safe_id_part(value: &str) -> String {
    let src = if value.is_empty() { "item" } else { value };
    let mut out = String::new();
    // JS replace(/[^A-Za-z0-9_-]/g, '_') operates on UTF-16 code units (surrogate pairs -> '__').
    for unit in src.encode_utf16() {
        if out.len() >= 72 {
            break;
        }
        let ch = match unit {
            0x30..=0x39 | 0x41..=0x5A | 0x61..=0x7A | 0x2D | 0x5F => unit as u8 as char,
            _ => '_',
        };
        out.push(ch);
    }
    if out.is_empty() {
        "item".to_string()
    } else {
        out
    }
}

fn status_rank(s: &str) -> Option<i32> {
    match s {
        "online" => Some(0),
        "unknown" => Some(1),
        "degraded" => Some(2),
        "offline" => Some(3),
        _ => None,
    }
}

fn worst_status<'a>(a: &'a str, b: &'a str) -> &'a str {
    match (status_rank(a), status_rank(b)) {
        (Some(ra), Some(rb)) if ra >= rb => a,
        _ => b,
    }
}

fn client_status(c: &Value, frps_status: &str) -> &'static str {
    let online = c.get("online").map(js_truthy).unwrap_or(false);
    if !online {
        return "offline";
    }
    if frps_status == "offline" {
        "offline"
    } else {
        "online"
    }
}

fn ports_of_proxies(proxies: &[Value]) -> Vec<Value> {
    let mut seen: HashSet<u64> = HashSet::new();
    let mut out: Vec<Value> = Vec::new();
    for p in proxies {
        let rp = to_number(p.get("remotePort"), 0.0);
        if rp > 0.0 && seen.insert(rp.to_bits()) {
            out.push(num_json(rp));
            if out.len() >= 16 {
                break;
            }
        }
    }
    out
}

fn unique_strings(items: &[String], max: usize) -> Vec<String> {
    let mut seen: HashSet<&str> = HashSet::new();
    let mut out: Vec<String> = Vec::new();
    for s in items {
        if out.len() >= max {
            break;
        }
        if s.is_empty() || !seen.insert(s.as_str()) {
            continue;
        }
        out.push(s.clone());
    }
    out
}

fn proxy_online(p: &Value) -> bool {
    is_proxy_online_status(&str_or_empty(p.get("status")))
}

fn proxy_cur_conns(p: &Value) -> f64 {
    match p.get("curConns") {
        Some(v) if js_truthy(v) => js_to_number(v),
        _ => 0.0,
    }
}

fn first_truthy_str(fields: &[&Value], keys: &[&str], fallback: &str) -> String {
    for &f in fields {
        for k in keys {
            if let Some(v) = f.get(k).filter(|v| js_truthy(v)) {
                return js_string(v);
            }
        }
    }
    fallback.to_string()
}

fn frps_default_port(f: &NodeDto) -> i64 {
    match f.server_port {
        Some(p) if p != 0 => p,
        _ => 7000,
    }
}

fn frps_bind_port(f: &NodeDto, b: Option<&NodeBundle>) -> f64 {
    to_number(
        pick(b.map(|x| &x.server_info), &["bindPort", "bind_port"]),
        frps_default_port(f) as f64,
    )
}

fn frpc_graph_metadata(m: &NodeDto) -> Map<String, Value> {
    map_of(vec![
        ("clientID", json!(m.client_id)),
        ("clientId", json!(m.client_id)),
        ("serverAddr", json!(m.server_addr)),
        (
            "serverPort",
            match m.server_port {
                Some(p) => json!(p),
                None => Value::Null,
            },
        ),
        ("endpoint", json!(m.endpoint)),
        ("upstreamNodeId", json!(m.upstream_node_id.clone().unwrap_or_default())),
        ("isDemo", json!(m.is_demo)),
    ])
}

fn managed_frpc_badges(store: bool, visitor_count: usize, tags: &[String]) -> Vec<String> {
    let mut items: Vec<String> = Vec::new();
    if store {
        items.push("Store".to_string());
    }
    if visitor_count > 0 {
        items.push(format!("Visitor {visitor_count}"));
    }
    items.extend(tags.iter().cloned());
    unique_strings(&items, 6)
}

fn managed_frpc_metrics(m: &NodeDto) -> Value {
    obj(vec![
        ("rateIn", num_json(m.summary.rate_in)),
        ("rateOut", num_json(m.summary.rate_out)),
        ("curConns", json!(m.summary.cur_conns)),
        ("proxyOnline", json!(m.summary.proxy_online)),
        ("proxyTotal", json!(m.summary.proxy_total)),
    ])
}

fn slice_50(items: &[Value]) -> Value {
    Value::Array(items.iter().take(50).cloned().collect())
}

fn fb_proxies_for_managed(frps_proxies: &[Value], frpc: &NodeDto) -> Vec<Value> {
    if !frpc.client_id.is_empty() {
        let m: Vec<Value> = frps_proxies
            .iter()
            .filter(|p| p.get("clientId").and_then(|v| v.as_str()) == Some(frpc.client_id.as_str()))
            .cloned()
            .collect();
        if !m.is_empty() {
            return m;
        }
    }
    Vec::new()
}

fn resolve_upstream(
    frpc: &NodeDto,
    frps_nodes: &[NodeDto],
    bundles: &HashMap<String, NodeBundle>,
) -> Option<NodeDto> {
    let mut found: Option<NodeDto> = None;

    if let Some(uid) = frpc.upstream_node_id.as_deref().filter(|s| !s.is_empty()) {
        found = frps_nodes.iter().find(|f| f.id == uid).cloned();
    }

    if found.is_none() && !frpc.server_addr.is_empty() {
        let port = match frpc.server_port {
            Some(p) if p != 0 => p as f64,
            _ => 7000.0,
        };
        let candidates: Vec<&NodeDto> = frps_nodes
            .iter()
            .filter(|f| {
                let b = bundles.get(&f.id);
                let f_port = frps_bind_port(f, b);
                let f_host = endpoint_host(&f.endpoint);
                let server_info_addr = pick(b.map(|x| &x.server_info), &["serverAddr"])
                    .and_then(|v| v.as_str());
                let addr_match = f.server_addr == frpc.server_addr
                    || f_host == frpc.server_addr
                    || server_info_addr == Some(frpc.server_addr.as_str());
                addr_match && f_port == port
            })
            .collect();
        if candidates.len() == 1 {
            found = Some(candidates[0].clone());
        } else if candidates.len() > 1 {
            found = Some(
                candidates
                    .iter()
                    .find(|c| c.cluster_id == frpc.cluster_id)
                    .copied()
                    .unwrap_or(candidates[0])
                    .clone(),
            );
        }
    }

    if found.is_none() && !frpc.client_id.is_empty() {
        let reporting: Vec<&NodeDto> = frps_nodes
            .iter()
            .filter(|f| {
                let clients: &[Value] = bundles
                    .get(&f.id)
                    .map(|b| b.clients.as_slice())
                    .unwrap_or(&[]);
                clients.iter().any(|c| {
                    c.get("clientID").and_then(|v| v.as_str()) == Some(frpc.client_id.as_str())
                        || c.get("key").and_then(|v| v.as_str()) == Some(frpc.client_id.as_str())
                })
            })
            .collect();
        if reporting.len() == 1 {
            found = Some(reporting[0].clone());
        } else if reporting.len() > 1 {
            found = Some(
                reporting
                    .iter()
                    .find(|r| r.cluster_id == frpc.cluster_id)
                    .copied()
                    .unwrap_or(reporting[0])
                    .clone(),
            );
        }
    }

    if found.is_none() {
        let same_cluster: Vec<&NodeDto> = frps_nodes
            .iter()
            .filter(|f| f.cluster_id == frpc.cluster_id)
            .collect();
        if same_cluster.len() == 1 {
            found = Some(same_cluster[0].clone());
        } else if same_cluster.len() > 1 {
            let port = match frpc.server_port {
                Some(p) if p != 0 => p as f64,
                _ => 7000.0,
            };
            found = same_cluster
                .iter()
                .find(|f| f.server_port.map(|p| p as f64).unwrap_or(7000.0) == port)
                .or_else(|| same_cluster.iter().find(|f| f.status == "online"))
                .copied()
                .map(|f| f.clone());
        }
    }

    found
}

fn build_admin_resolution(
    client: Value,
    matched_proxies: &[Value],
    f: &NodeDto,
    server_info: &Value,
) -> Value {
    resolve_frpc_admin_endpoint(&json!({
        "client": client,
        "matchedProxies": Value::Array(matched_proxies.to_vec()),
        "frpsEndpoint": f.endpoint,
        "frpsServerAddr": f.server_addr,
        "serverInfo": server_info,
        "webServerPort": 7400,
    }))
}

/// Port of `buildTopologyGraph` in `server/topology.ts`.
pub fn build_topology_graph(conn: &Connection) -> CoreResult<Value> {
    let state_rows = all_sql(conn, "SELECT * FROM node_states", &[])?;
    let mut state_map: HashMap<String, Map<String, Value>> = HashMap::new();
    for r in state_rows {
        state_map.insert(str_or_empty(r.get("node_id")), r);
    }

    let all_nodes = list_node_dtos(conn)?;
    let mut bundles: HashMap<String, NodeBundle> = HashMap::new();
    for n in &all_nodes {
        let s = state_map.get(&n.id);
        let server_info = s
            .map(|r| json_parse(r.get("server_info_json"), Value::Null))
            .unwrap_or(Value::Null);
        bundles.insert(
            n.id.clone(),
            NodeBundle {
                proxies: s
                    .map(|r| json_arr(json_parse(r.get("proxies_json"), json!([]))))
                    .unwrap_or_default(),
                visitors: s
                    .map(|r| json_arr(json_parse(r.get("visitors_json"), json!([]))))
                    .unwrap_or_default(),
                clients: s
                    .map(|r| json_arr(json_parse(r.get("clients_json"), json!([]))))
                    .unwrap_or_default(),
                server_info,
            },
        );
    }

    let all_clusters = list_clusters_dto(conn)?;
    let clusters: Vec<&ClusterDto> = all_clusters
        .iter()
        .filter(|c| all_nodes.iter().any(|n| &n.cluster_id == &c.id))
        .collect();

    let frps_nodes: Vec<NodeDto> = all_nodes
        .iter()
        .filter(|n| n.kind == "frps")
        .cloned()
        .collect();
    let frpc_nodes: Vec<NodeDto> = all_nodes
        .iter()
        .filter(|n| n.kind == "frpc")
        .cloned()
        .collect();
    let frpc_nodes_val = serde_json::to_value(&frpc_nodes)?;

    let mut acc = GraphAcc::new();

    let mut upstream_by_frpc: HashMap<String, Option<NodeDto>> = HashMap::new();
    for frpc in &frpc_nodes {
        if !upstream_by_frpc.contains_key(&frpc.id) {
            let found = resolve_upstream(frpc, &frps_nodes, &bundles);
            upstream_by_frpc.insert(frpc.id.clone(), found);
        }
    }

    // 泳道与 frps / entry 节点
    for cluster in &clusters {
        let cluster_frps: Vec<&NodeDto> = frps_nodes
            .iter()
            .filter(|f| f.cluster_id == cluster.id)
            .collect();
        let cluster_managed_frpc: Vec<&NodeDto> = frpc_nodes
            .iter()
            .filter(|f| f.cluster_id == cluster.id)
            .collect();
        if cluster_frps.is_empty()
            && cluster_managed_frpc.is_empty()
            && !all_nodes.iter().any(|n| n.cluster_id == cluster.id)
        {
            continue;
        }

        let lane_id = format!("lane-{}", cluster.id);
        let is_default = cluster.is_default.unwrap_or(false);
        let subtitle = if is_default {
            "未分组节点统一资源池".to_string()
        } else if !cluster.description.is_empty() {
            cluster.description.clone()
        } else {
            "自定义分组".to_string()
        };
        acc.lanes.push(obj(vec![
            ("id", json!(lane_id)),
            ("clusterId", json!(cluster.id)),
            ("title", json!(cluster.name)),
            ("subtitle", json!(subtitle)),
            ("environment", json!("")),
            ("color", json!(cluster.color)),
            ("nodeCount", json!(0)),
            ("unhealthyCount", json!(0)),
        ]));

        let mut entry_status = "unknown";
        if !cluster_frps.is_empty() {
            entry_status = if cluster_frps.iter().any(|f| f.status == "online") {
                "online"
            } else if cluster_frps.iter().any(|f| f.status == "degraded") {
                "degraded"
            } else {
                "offline"
            };
        }
        let entry_id = format!("entry-{}", cluster.id);
        let port_strs: Vec<String> = cluster_frps
            .iter()
            .map(|f| {
                let p = frps_bind_port(f, bundles.get(&f.id));
                js_string(&num_json(p))
            })
            .collect();
        let entry_ports: Vec<Value> = unique_strings(&port_strs, 6)
            .into_iter()
            .map(|s| js_to_number(&Value::String(s)))
            .filter(|p| *p > 0.0)
            .take(6)
            .map(num_json)
            .collect();

        let rate_in_sum: f64 = cluster_frps
            .iter()
            .map(|f| {
                let r = f.summary.rate_in;
                if r != 0.0 {
                    r
                } else {
                    0.0
                }
            })
            .sum();
        let rate_out_sum: f64 = cluster_frps
            .iter()
            .map(|f| {
                let r = f.summary.rate_out;
                if r != 0.0 {
                    r
                } else {
                    0.0
                }
            })
            .sum();
        let cur_conns_sum: i64 = cluster_frps.iter().map(|f| f.summary.cur_conns).sum();

        acc.add_node(obj(vec![
            ("id", json!(entry_id)),
            ("kind", json!("entry")),
            ("laneId", json!(lane_id)),
            ("clusterId", json!(cluster.id)),
            ("label", json!("公网访问入口")),
            ("sublabel", json!("外部业务访问")),
            ("status", json!(entry_status)),
            ("managed", json!(true)),
            ("badges", json!([format!("{} frps", cluster_frps.len())])),
            ("ports", Value::Array(entry_ports)),
            (
                "metrics",
                obj(vec![
                    ("rateIn", num_json(rate_in_sum)),
                    ("rateOut", num_json(rate_out_sum)),
                    ("curConns", json!(cur_conns_sum)),
                ]),
            ),
        ]));

        for f in &cluster_frps {
            let b = bundles.get(&f.id);
            let bind_port = frps_bind_port(f, b);
            let raw_ports = [
                bind_port,
                to_number(
                    pick(b.map(|x| &x.server_info), &["vhostHTTPPort", "vhost_http_port"]),
                    0.0,
                ),
                to_number(
                    pick(b.map(|x| &x.server_info), &["vhostHTTPSPort", "vhost_https_port"]),
                    0.0,
                ),
            ];
            let pos_strs: Vec<String> = raw_ports
                .iter()
                .filter(|p| **p > 0.0)
                .map(|p| js_string(&num_json(*p)))
                .collect();
            let ports: Vec<Value> = unique_strings(&pos_strs, 6)
                .into_iter()
                .map(|s| num_json(js_to_number(&Value::String(s))))
                .collect();

            let frps_graph_id = format!("node-{}", f.id);
            let bind_label = if bind_port != 0.0 && bind_port.is_finite() {
                format!("bind :{}", js_string(&num_json(bind_port)))
            } else {
                f.endpoint.clone()
            };
            let ver_suffix = if !f.version.is_empty() {
                format!(" · {}", f.version.strip_prefix('v').unwrap_or(&f.version))
            } else {
                String::new()
            };
            let sublabel = format!("{bind_label}{ver_suffix}");

            let mut badge_items: Vec<String> = Vec::new();
            if f.capabilities.ssh {
                badge_items.push("SSH".to_string());
            }
            badge_items.extend(f.tags.iter().cloned());
            let badges = unique_strings(&badge_items, 6);

            let client_count = if f.summary.online_client_count != 0 {
                f.summary.online_client_count
            } else {
                f.summary.client_count
            };

            acc.add_node(obj(vec![
                ("id", json!(frps_graph_id)),
                ("kind", json!("frps")),
                ("laneId", json!(lane_id)),
                ("clusterId", json!(cluster.id)),
                ("label", json!(f.name)),
                ("sublabel", json!(sublabel)),
                ("status", json!(f.status)),
                ("managed", json!(true)),
                ("refId", json!(f.id)),
                ("badges", json!(badges)),
                ("ports", Value::Array(ports)),
                (
                    "metrics",
                    obj(vec![
                        ("rateIn", num_json(f.summary.rate_in)),
                        ("rateOut", num_json(f.summary.rate_out)),
                        ("curConns", json!(f.summary.cur_conns)),
                        ("clientCount", json!(client_count)),
                        ("proxyOnline", json!(f.summary.proxy_online)),
                        ("proxyTotal", json!(f.summary.proxy_total)),
                    ]),
                ),
                (
                    "proxies",
                    slice_50(b.map(|x| x.proxies.as_slice()).unwrap_or(&[])),
                ),
                (
                    "metadata",
                    obj(vec![
                        ("bindPort", num_json(bind_port)),
                        ("endpoint", json!(f.endpoint)),
                        ("isDemo", json!(f.is_demo)),
                        ("sshEnabled", json!(f.ssh_enabled)),
                    ]),
                ),
            ]));

            let port_prefix = if bind_port != 0.0 && bind_port.is_finite() {
                format!(":{} · ", js_string(&num_json(bind_port)))
            } else {
                String::new()
            };
            let edge_label = format!("{port_prefix}↓ {}", short_rate(f.summary.rate_in));
            acc.add_edge(obj(vec![
                ("id", json!(format!("e-entry-{}", f.id))),
                ("source", json!(entry_id)),
                ("target", json!(frps_graph_id)),
                ("label", json!(edge_label)),
                ("status", json!(f.status)),
            ]));
        }
    }

    let mut graph_id_by_frpc_id: HashMap<String, String> = HashMap::new();

    // 已纳管 frpc 自身缓存的隧道列表（key 为节点 id），供无固定 clientID 时交叉匹配同一物理客户端
    let mut managed_proxies_map = Map::new();
    for m in &frpc_nodes {
        if let Some(b) = bundles.get(&m.id) {
            managed_proxies_map.insert(m.id.clone(), Value::Array(b.proxies.clone()));
        }
    }
    let managed_proxies_val = Value::Object(managed_proxies_map);

    // 已纳管 frpc 的严格上游 frps：只看 upstreamNodeId 或精确 serverAddr(+serverPort) 命中，
    // 不含同分组兜底；用于交叉匹配时阻止把属于另一台 frps 的 frpc 误认成当前 frps 的客户端。
    let mut managed_upstream_frps_map = Map::new();
    for m in &frpc_nodes {
        let explicit_uid = m
            .upstream_node_id
            .as_deref()
            .filter(|s| !s.is_empty())
            .filter(|uid| frps_nodes.iter().any(|f| f.id == *uid));
        let strict_upstream = if let Some(uid) = explicit_uid {
            Some(uid.to_string())
        } else if !m.server_addr.is_empty() {
            let port = match m.server_port {
                Some(p) if p != 0 => p as f64,
                _ => 7000.0,
            };
            let candidates: Vec<&NodeDto> = frps_nodes
                .iter()
                .filter(|f| {
                    let b = bundles.get(&f.id);
                    let f_port = frps_bind_port(f, b);
                    let f_host = endpoint_host(&f.endpoint);
                    let server_info_addr = pick(b.map(|x| &x.server_info), &["serverAddr"])
                        .and_then(|v| v.as_str());
                    let addr_match = f.server_addr == m.server_addr
                        || f_host == m.server_addr
                        || server_info_addr == Some(m.server_addr.as_str());
                    addr_match && f_port == port
                })
                .collect();
            if candidates.len() == 1 {
                Some(candidates[0].id.clone())
            } else {
                None
            }
        } else {
            None
        };
        if let Some(uid) = strict_upstream {
            managed_upstream_frps_map.insert(m.id.clone(), Value::String(uid));
        }
    }
    let managed_upstream_frps_val = Value::Object(managed_upstream_frps_map);

    // 先批量解析每个 (frps, client) 的纳管匹配：规则 1–3 优先，规则 4 交叉匹配按
    // 「一个已纳管 frpc 至多对应一个 frps 客户端」独占分配，避免同一 frps 上不同 frpc 或跨 frps 被合并成一个。
    let mut match_requests: Vec<Value> = Vec::new();
    for (f_idx, f) in frps_nodes.iter().enumerate() {
        let fb = bundles.get(&f.id);
        let fb_proxies: &[Value] = fb.map(|b| b.proxies.as_slice()).unwrap_or(&[]);
        let fb_clients: &[Value] = fb.map(|b| b.clients.as_slice()).unwrap_or(&[]);
        let fb_server_info = fb.map(|b| &b.server_info).unwrap_or(&Value::Null);
        let fb_proxies_val = Value::Array(fb_proxies.to_vec());
        for (c_idx, c) in fb_clients.iter().enumerate() {
            let rel = match_client_proxies(&fb_proxies_val, c);
            let admin = build_admin_resolution(c.clone(), &rel, f, fb_server_info);
            let candidate_endpoints: Vec<Value> = admin
                .get("adminCandidates")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .map(|x| x.get("endpoint").cloned().unwrap_or(Value::Null))
                        .collect()
                })
                .unwrap_or_default();
            let frps_hosts = json!([
                f.server_addr,
                endpoint_host(&f.endpoint),
                admin.get("frpsHost").cloned().unwrap_or(Value::Null),
                fb_server_info.get("serverAddr").cloned().unwrap_or(Value::Null),
                fb_server_info.get("server_addr").cloned().unwrap_or(Value::Null),
            ]);
            match_requests.push(json!({
                "key": format!("{}:{}", f_idx, c_idx),
                "client": c,
                "opts": {
                    "frpsId": f.id,
                    "clusterId": f.cluster_id,
                    "candidateEndpoints": candidate_endpoints,
                    "matchedProxies": rel,
                    "managedProxies": managed_proxies_val,
                    "frpsProxies": fb_proxies_val,
                    "frpsHosts": frps_hosts,
                    "managedUpstreamFrps": managed_upstream_frps_val,
                },
            }));
        }
    }
    let precomputed_matches = resolve_exclusive_cross_matches(
        &frpc_nodes_val,
        &Value::Array(match_requests),
    );

    // 1) 基于各 frps 的 clients / proxies 创建发现客户端并连接已纳管 frpc
    for (f_idx, f) in frps_nodes.iter().enumerate() {
        let fb = bundles.get(&f.id);
        let fb_proxies: &[Value] = fb.map(|b| b.proxies.as_slice()).unwrap_or(&[]);
        let fb_clients: &[Value] = fb.map(|b| b.clients.as_slice()).unwrap_or(&[]);
        let fb_server_info = fb.map(|b| &b.server_info).unwrap_or(&Value::Null);
        let lane_id = format!("lane-{}", f.cluster_id);

        for (c_idx, c) in fb_clients.iter().enumerate() {
            let rel = match_client_proxies(&Value::Array(fb_proxies.to_vec()), c);
            let admin = build_admin_resolution(c.clone(), &rel, f, fb_server_info);
            let matched_managed_val = precomputed_matches
                .get(format!("{}:{}", f_idx, c_idx))
                .filter(|v| !v.is_null())
                .cloned();

            let matched_m_node = matched_managed_val
                .as_ref()
                .and_then(|mv| mv.get("id"))
                .and_then(|v| v.as_str())
                .and_then(|mid| frpc_nodes.iter().find(|n| n.id == mid));

            if let Some(m_node) = matched_m_node {
                let m_bundle = bundles.get(&m_node.id);
                let m_proxies: &[Value] = m_bundle.map(|b| b.proxies.as_slice()).unwrap_or(&[]);
                let m_visitors: &[Value] = m_bundle.map(|b| b.visitors.as_slice()).unwrap_or(&[]);
                let frpc_graph_id = format!("node-{}", m_node.id);

                let mut meta = frpc_graph_metadata(m_node);
                let client_id_val = c
                    .get("clientID")
                    .filter(|v| js_truthy(v))
                    .cloned()
                    .unwrap_or_else(|| json!(m_node.client_id));
                meta.insert("clientID".to_string(), client_id_val);
                insert_opt(&mut meta, "clientIP", c.get("clientIP"));
                let hostname_val = c
                    .get("hostname")
                    .filter(|v| js_truthy(v))
                    .cloned()
                    .unwrap_or_else(|| json!(m_node.name));
                meta.insert("hostname".to_string(), hostname_val);
                insert_opt(&mut meta, "user", c.get("user"));
                insert_opt(&mut meta, "wireProtocol", c.get("wireProtocol"));
                meta.insert("visitorCount".to_string(), json!(m_visitors.len()));

                let sublabel = match c.get("clientID").filter(|v| js_truthy(v)) {
                    Some(cid) => {
                        let cip = c
                            .get("clientIP")
                            .filter(|v| js_truthy(v))
                            .map(js_string)
                            .unwrap_or_default();
                        if cip.is_empty() {
                            js_string(cid)
                        } else {
                            format!("{} · {}", js_string(cid), cip)
                        }
                    }
                    None => m_node.endpoint.clone(),
                };
                let st = worst_status(&m_node.status, client_status(c, &f.status)).to_string();

                acc.add_node(obj(vec![
                    ("id", json!(frpc_graph_id)),
                    ("kind", json!("frpc")),
                    ("laneId", json!(lane_id)),
                    ("clusterId", json!(f.cluster_id)),
                    ("label", json!(m_node.name)),
                    ("sublabel", json!(sublabel)),
                    ("status", json!(st)),
                    ("managed", json!(true)),
                    ("refId", json!(m_node.id)),
                    (
                        "badges",
                        json!(managed_frpc_badges(
                            m_node.capabilities.store,
                            m_visitors.len(),
                            &m_node.tags,
                        )),
                    ),
                    ("ports", Value::Array(ports_of_proxies(m_proxies))),
                    ("metrics", managed_frpc_metrics(m_node)),
                    ("proxies", slice_50(m_proxies)),
                    ("visitors", slice_50(m_visitors)),
                    ("metadata", Value::Object(meta)),
                ]));
                graph_id_by_frpc_id.insert(m_node.id.clone(), frpc_graph_id.clone());

                let link_rel = if !m_proxies.is_empty() {
                    m_proxies.to_vec()
                } else {
                    match_client_proxies(&Value::Array(fb_proxies.to_vec()), c)
                };
                let edge_st = worst_status(&f.status, client_status(c, &f.status)).to_string();
                acc.link_frps_to_frpc(
                    &f.id,
                    &frpc_graph_id,
                    &edge_st,
                    &format!("{} 条隧道", link_rel.len()),
                );
            } else {
                let disc_base = first_truthy_str(&[c], &["clientID", "key", "hostname", "user"], "client");
                let disc_id = format!("disc-{}-{}", f.id, safe_id_part(&disc_base));
                let rports = ports_of_proxies(&rel);
                let st = client_status(c, &f.status);

                let mut badge_items: Vec<String> = Vec::new();
                if let Some(wp) = c.get("wireProtocol").filter(|v| js_truthy(v)) {
                    badge_items.push(js_string(wp).to_uppercase());
                }
                badge_items.push("未直管".to_string());
                if admin.get("viaFrps").map(js_truthy).unwrap_or(false) {
                    badge_items.push("隧道可直连".to_string());
                }
                let badges = unique_strings(&badge_items, 6);

                let online_count = rel.iter().filter(|p| proxy_online(p)).count();
                let cur_conns_sum: f64 = rel.iter().map(proxy_cur_conns).sum();
                let mut metrics = map_of(vec![("proxyOnline", json!(online_count))]);
                if !rel.is_empty() {
                    metrics.insert("proxyTotal".to_string(), json!(rel.len()));
                }
                metrics.insert("curConns".to_string(), num_json(cur_conns_sum));

                let mut meta = Map::new();
                for k in ["clientID", "clientIP", "hostname", "user", "version", "wireProtocol", "online"] {
                    insert_opt(&mut meta, k, c.get(k));
                }
                meta.insert("upstreamNodeId".to_string(), json!(f.id));
                meta.insert("upstreamName".to_string(), json!(f.name));
                for k in ["suggestedEndpoint", "lanEndpoint", "viaFrps", "adoptNote", "adminCandidates"] {
                    insert_opt(&mut meta, k, admin.get(k));
                }

                let label = first_truthy_str(&[c], &["clientID", "hostname", "user"], "未命名客户端");
                let sublabel =
                    first_truthy_str(&[c], &["clientIP", "hostname"], "由 frps 客户端列表上报");

                acc.add_node(obj(vec![
                    ("id", json!(disc_id)),
                    ("kind", json!("frpc")),
                    ("laneId", json!(lane_id)),
                    ("clusterId", json!(f.cluster_id)),
                    ("label", json!(label)),
                    ("sublabel", json!(sublabel)),
                    ("status", json!(st)),
                    ("managed", json!(false)),
                    ("badges", json!(badges)),
                    ("ports", Value::Array(rports)),
                    ("metrics", Value::Object(metrics)),
                    ("proxies", slice_50(&rel)),
                    ("metadata", Value::Object(meta)),
                ]));
                acc.link_frps_to_frpc(
                    &f.id,
                    &disc_id,
                    st,
                    &format!("{} 条隧道", rel.len()),
                );
            }
        }

        // 若 frps 没有 /api/clients，从代理 clientId 字段补充发现的客户端
        let mut known_client_ids: HashSet<String> = HashSet::new();
        for c in fb_clients {
            let cid = first_truthy_str(&[c], &["clientID", "key"], "");
            known_client_ids.insert(cid);
        }
        let proxy_cid_strs: Vec<String> = fb_proxies
            .iter()
            .map(|p| str_or_empty(p.get("clientId")))
            .filter(|cid| !cid.is_empty() && !known_client_ids.contains(cid))
            .collect();
        let proxy_only_client_ids = unique_strings(&proxy_cid_strs, 200);

        for cid in proxy_only_client_ids {
            if frpc_nodes.iter().any(|m| m.client_id == cid) {
                continue;
            }
            let disc_id = format!("disc-{}-{}", f.id, safe_id_part(&cid));
            let rel: Vec<Value> = fb_proxies
                .iter()
                .filter(|p| p.get("clientId").and_then(|v| v.as_str()) == Some(cid.as_str()))
                .cloned()
                .collect();
            let st = if rel.iter().any(|p| proxy_online(p)) {
                "online"
            } else {
                "offline"
            };
            let admin = build_admin_resolution(
                json!({ "clientID": cid, "key": cid, "online": st != "offline" }),
                &rel,
                f,
                fb_server_info,
            );
            let mut badge_items = vec!["未直管".to_string()];
            if admin.get("viaFrps").map(js_truthy).unwrap_or(false) {
                badge_items.push("隧道可直连".to_string());
            }
            let badges = unique_strings(&badge_items, 6);
            let online_count = rel.iter().filter(|p| proxy_online(p)).count();

            let mut meta = map_of(vec![("clientID", json!(cid))]);
            meta.insert("upstreamNodeId".to_string(), json!(f.id));
            meta.insert("upstreamName".to_string(), json!(f.name));
            for k in ["suggestedEndpoint", "lanEndpoint", "viaFrps", "adoptNote", "adminCandidates"] {
                insert_opt(&mut meta, k, admin.get(k));
            }

            acc.add_node(obj(vec![
                ("id", json!(disc_id)),
                ("kind", json!("frpc")),
                ("laneId", json!(lane_id)),
                ("clusterId", json!(f.cluster_id)),
                ("label", json!(cid)),
                ("sublabel", json!("由 frps 代理统计推导")),
                ("status", json!(st)),
                ("managed", json!(false)),
                ("badges", json!(badges)),
                ("ports", Value::Array(ports_of_proxies(&rel))),
                (
                    "metrics",
                    obj(vec![
                        ("proxyOnline", json!(online_count)),
                        ("proxyTotal", json!(rel.len())),
                    ]),
                ),
                ("proxies", slice_50(&rel)),
                ("metadata", Value::Object(meta)),
            ]));
            acc.link_frps_to_frpc(
                &f.id,
                &disc_id,
                st,
                &format!("{} 条隧道", rel.len()),
            );
        }
    }

    // 2) 为尚未上图的纳管 frpc 补节点与上游连接
    for m in &frpc_nodes {
        let b = bundles.get(&m.id);
        let b_proxies: &[Value] = b.map(|x| x.proxies.as_slice()).unwrap_or(&[]);
        let b_visitors: &[Value] = b.map(|x| x.visitors.as_slice()).unwrap_or(&[]);
        let upstream = upstream_by_frpc.get(&m.id).cloned().flatten();
        let target_cluster_id = upstream
            .as_ref()
            .map(|u| u.cluster_id.clone())
            .unwrap_or_else(|| m.cluster_id.clone());
        let lane_id = format!("lane-{target_cluster_id}");

        let lane_exists = acc
            .lanes
            .iter()
            .any(|l| l.get("id").and_then(|v| v.as_str()) == Some(lane_id.as_str()));
        if !lane_exists {
            let owner = all_clusters.iter().find(|c| c.id == target_cluster_id);
            let title = owner
                .map(|o| o.name.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| {
                    if !m.cluster_name.is_empty() {
                        m.cluster_name.as_str()
                    } else {
                        "关联分组"
                    }
                });
            let subtitle = if owner.map(|o| o.is_default.unwrap_or(false)).unwrap_or(false) {
                "未分组节点统一资源池".to_string()
            } else {
                owner.map(|o| o.description.clone()).unwrap_or_default()
            };
            let color = owner
                .map(|o| o.color.as_str())
                .filter(|s| !s.is_empty())
                .or(m.cluster_color.as_deref().filter(|s| !s.is_empty()))
                .unwrap_or("#35d6c1");
            acc.lanes.push(obj(vec![
                ("id", json!(lane_id)),
                ("clusterId", json!(target_cluster_id)),
                ("title", json!(title)),
                ("subtitle", json!(subtitle)),
                ("environment", json!("")),
                ("color", json!(color)),
                ("nodeCount", json!(0)),
                ("unhealthyCount", json!(0)),
            ]));
        }

        let frpc_graph_id = graph_id_by_frpc_id
            .get(&m.id)
            .cloned()
            .unwrap_or_else(|| format!("node-{}", m.id));
        if !acc.node_ids.contains(&frpc_graph_id) {
            let sublabel = if !m.client_id.is_empty() || !m.server_addr.is_empty() {
                let left = if !m.client_id.is_empty() {
                    m.client_id.clone()
                } else {
                    m.name.clone()
                };
                let right = if !m.server_addr.is_empty() {
                    m.server_addr.clone()
                } else if let Some(sp) = m.server_port.filter(|&p| p != 0) {
                    js_string(&num_json(sp as f64))
                } else {
                    String::new()
                };
                format!("{left} · {right}")
            } else {
                m.endpoint.clone()
            };

            let mut meta = frpc_graph_metadata(m);
            meta.insert("visitorCount".to_string(), json!(b_visitors.len()));

            acc.add_node(obj(vec![
                ("id", json!(frpc_graph_id)),
                ("kind", json!("frpc")),
                ("laneId", json!(lane_id)),
                ("clusterId", json!(target_cluster_id)),
                ("label", json!(m.name)),
                ("sublabel", json!(sublabel)),
                ("status", json!(m.status)),
                ("managed", json!(true)),
                ("refId", json!(m.id)),
                (
                    "badges",
                    json!(managed_frpc_badges(
                        m.capabilities.store,
                        b_visitors.len(),
                        &m.tags,
                    )),
                ),
                ("ports", Value::Array(ports_of_proxies(b_proxies))),
                ("metrics", managed_frpc_metrics(m)),
                ("proxies", slice_50(b_proxies)),
                ("visitors", slice_50(b_visitors)),
                ("metadata", Value::Object(meta)),
            ]));
            graph_id_by_frpc_id.insert(m.id.clone(), frpc_graph_id.clone());
        }

        let already_linked = acc.linked_frpc_targets.contains(&frpc_graph_id);
        if !already_linked {
            if let Some(upstream) = &upstream {
                let rel = if !b_proxies.is_empty() {
                    b_proxies.to_vec()
                } else {
                    let up_proxies: &[Value] = bundles
                        .get(&upstream.id)
                        .map(|ub| ub.proxies.as_slice())
                        .unwrap_or(&[]);
                    fb_proxies_for_managed(up_proxies, m)
                };
                let st = worst_status(&upstream.status, &m.status);
                acc.link_frps_to_frpc(
                    &upstream.id,
                    &frpc_graph_id,
                    st,
                    &format!("{} 条隧道", rel.len()),
                );
            }
        }
    }

    // 3) 为每个 frpc 图节点挂载聚合内网服务节点
    let frpc_graph_nodes: Vec<Value> = acc
        .graph_nodes
        .iter()
        .filter(|n| n.get("kind").and_then(|v| v.as_str()) == Some("frpc"))
        .cloned()
        .collect();

    for fn_node in &frpc_graph_nodes {
        let fn_id = str_or_empty(fn_node.get("id"));
        let fn_lane_id = str_or_empty(fn_node.get("laneId"));
        let fn_cluster_id = str_or_empty(fn_node.get("clusterId"));
        let fn_status = str_or_empty(fn_node.get("status"));
        let fn_managed = fn_node.get("managed").map(js_truthy).unwrap_or(false);

        let mut service_proxies: Vec<Value> = fn_node
            .get("proxies")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        let lane_frps_ids: Vec<String> = acc
            .graph_edges
            .iter()
            .filter(|e| {
                e.get("target").and_then(|v| v.as_str()) == Some(fn_id.as_str())
                    && !fn_lane_id.is_empty()
                    && acc.node_ids.contains(&str_or_empty(e.get("source")))
            })
            .map(|e| {
                let src = str_or_empty(e.get("source"));
                src.strip_prefix("node-").unwrap_or(&src).to_string()
            })
            .collect();

        if service_proxies.is_empty() && !lane_frps_ids.is_empty() {
            let frps_proxies: &[Value] = bundles
                .get(&lane_frps_ids[0])
                .map(|b| b.proxies.as_slice())
                .unwrap_or(&[]);
            let meta_ref = fn_node.get("metadata").unwrap_or(&Value::Null);
            let cid = first_truthy_str(&[meta_ref], &["clientID", "clientId"], "");
            if !cid.is_empty() {
                service_proxies = frps_proxies
                    .iter()
                    .filter(|p| p.get("clientId").and_then(|v| v.as_str()) == Some(cid.as_str()))
                    .cloned()
                    .collect();
            }
        }

        let port_list: Vec<Value> = ports_of_proxies(&service_proxies)
            .into_iter()
            .take(8)
            .collect();

        let mut proto_counts: Vec<(String, usize)> = Vec::new();
        for p in &service_proxies {
            let t_raw = str_or_empty(p.get("type"));
            let t = if t_raw.is_empty() {
                "TCP".to_string()
            } else {
                t_raw.to_uppercase()
            };
            if let Some(entry) = proto_counts.iter_mut().find(|(k, _)| k == &t) {
                entry.1 += 1;
            } else {
                proto_counts.push((t, 1));
            }
        }
        proto_counts.sort_by(|a, b| b.1.cmp(&a.1));
        let proto_badges: Vec<String> = proto_counts
            .iter()
            .take(3)
            .map(|(t, c)| format!("{t} {c}"))
            .collect();

        let mut local_seen: HashSet<u64> = HashSet::new();
        let mut local_port_list: Vec<Value> = Vec::new();
        for p in &service_proxies {
            let lp = to_number(p.get("localPort"), 0.0);
            if lp > 0.0 && local_seen.insert(lp.to_bits()) {
                local_port_list.push(num_json(lp));
                if local_port_list.len() >= 4 {
                    break;
                }
            }
        }

        let online_count = service_proxies.iter().filter(|p| proxy_online(p)).count();
        let has_err = service_proxies.iter().any(|p| {
            let err_nonblank = p
                .get("err")
                .filter(|v| js_truthy(v))
                .map(js_string)
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false);
            let status_err = str_or_empty(p.get("status")).to_lowercase().contains("error");
            err_nonblank || status_err
        });
        let svc_status = if fn_status == "offline" {
            "offline"
        } else if has_err {
            "degraded"
        } else if fn_status == "degraded" && service_proxies.is_empty() {
            "degraded"
        } else if !service_proxies.is_empty() && online_count == 0 {
            "degraded"
        } else {
            "online"
        };

        let sublabel = if !port_list.is_empty() {
            port_list
                .iter()
                .take(4)
                .map(|p| format!(":{}", js_string(p)))
                .collect::<Vec<_>>()
                .join(" · ")
        } else {
            let tail = || -> String {
                if !local_port_list.is_empty() {
                    let joined = local_port_list
                        .iter()
                        .take(3)
                        .map(js_string)
                        .collect::<Vec<_>>()
                        .join(" · :");
                    format!("本地 :{joined}（加密）")
                } else if !service_proxies.is_empty() {
                    "STCP/加密访问".to_string()
                } else {
                    "无活跃端口映射".to_string()
                }
            };
            let p0 = service_proxies.first();
            let cd0 = p0
                .and_then(|p| p.get("customDomains"))
                .and_then(|v| v.as_array())
                .and_then(|a| a.first())
                .filter(|v| js_truthy(v))
                .map(js_string);
            if let Some(d) = cd0 {
                d
            } else {
                let ra_match = p0
                    .and_then(|p| p.get("remoteAddr"))
                    .filter(|v| js_truthy(v))
                    .map(js_string);
                if let Some(ra) = ra_match {
                    let expected_ra = format!(
                        ":{}",
                        js_string(&num_json(to_number(
                            p0.and_then(|p| p.get("remotePort")),
                            0.0
                        )))
                    );
                    if ra != expected_ra {
                        ra
                    } else {
                        tail()
                    }
                } else {
                    tail()
                }
            }
        };

        let svc_id = format!("svc-{fn_id}");
        let mut node_map = map_of(vec![
            ("id", json!(svc_id)),
            ("kind", json!("service")),
            ("laneId", json!(fn_lane_id)),
            ("clusterId", json!(fn_cluster_id)),
            ("label", json!(format!("{} 个内网映射", service_proxies.len()))),
            ("sublabel", json!(sublabel)),
            ("status", json!(svc_status)),
            ("managed", json!(fn_managed)),
        ]);
        insert_opt(&mut node_map, "refId", fn_node.get("refId"));
        node_map.insert("badges".to_string(), json!(proto_badges));
        node_map.insert("ports".to_string(), Value::Array(port_list));
        node_map.insert(
            "metrics".to_string(),
            obj(vec![
                ("proxyOnline", json!(online_count)),
                ("proxyTotal", json!(service_proxies.len())),
            ]),
        );
        node_map.insert("proxies".to_string(), slice_50(&service_proxies));
        node_map.insert(
            "metadata".to_string(),
            obj(vec![("parentNodeId", json!(fn_id))]),
        );
        acc.add_node(Value::Object(node_map));

        acc.add_edge(obj(vec![
            ("id", json!(format!("e-svc-{}", safe_id_part(&fn_id)))),
            ("source", json!(fn_id)),
            ("target", json!(svc_id)),
            ("label", json!(format!("{} 隧道", service_proxies.len()))),
            ("status", json!(svc_status)),
        ]));
    }

    // 汇总每个泳道统计
    for lane in acc.lanes.iter_mut() {
        let lane_id = str_or_empty(lane.get("id"));
        let members: Vec<&Value> = acc
            .graph_nodes
            .iter()
            .filter(|n| {
                let k = str_or_empty(n.get("kind"));
                str_or_empty(n.get("laneId")) == lane_id && (k == "frps" || k == "frpc")
            })
            .collect();
        let unhealthy = members
            .iter()
            .filter(|n| {
                let s = str_or_empty(n.get("status"));
                s == "offline" || s == "degraded"
            })
            .count();
        if let Some(m) = lane.as_object_mut() {
            m.insert("nodeCount".to_string(), json!(members.len()));
            m.insert("unhealthyCount".to_string(), json!(unhealthy));
        }
    }

    let kind_by_id: HashMap<String, String> = acc
        .graph_nodes
        .iter()
        .map(|n| (str_or_empty(n.get("id")), str_or_empty(n.get("kind"))))
        .collect();

    let mut count_frps = 0usize;
    let mut count_frpc = 0usize;
    let mut discovered_only = 0usize;
    let mut unhealthy_total = 0usize;
    for n in &acc.graph_nodes {
        let kind = str_or_empty(n.get("kind"));
        let status = str_or_empty(n.get("status"));
        let managed = n.get("managed").map(js_truthy).unwrap_or(false);
        if kind == "frps" {
            count_frps += 1;
        } else if kind == "frpc" {
            count_frpc += 1;
            if !managed {
                discovered_only += 1;
            }
        }
        if (kind == "frps" || kind == "frpc") && (status == "offline" || status == "degraded") {
            unhealthy_total += 1;
        }
    }
    let tunnels = acc
        .graph_edges
        .iter()
        .filter(|e| {
            let src_kind = kind_by_id.get(&str_or_empty(e.get("source"))).map(String::as_str);
            let dst_kind = kind_by_id.get(&str_or_empty(e.get("target"))).map(String::as_str);
            src_kind == Some("frps") && dst_kind == Some("frpc")
        })
        .count();

    let summary = obj(vec![
        ("clusters", json!(acc.lanes.len())),
        ("frps", json!(count_frps)),
        ("frpc", json!(count_frpc)),
        ("discoveredOnly", json!(discovered_only)),
        ("tunnels", json!(tunnels)),
        ("unhealthy", json!(unhealthy_total)),
    ]);

    Ok(obj(vec![
        ("generatedAt", json!(now_iso())),
        ("lanes", Value::Array(acc.lanes)),
        ("nodes", Value::Array(acc.graph_nodes)),
        ("edges", Value::Array(acc.graph_edges)),
        ("summary", summary),
    ]))
}

async fn get_topology(
    core: Arc<RuntimeCore>,
    _ctx: RequestContext,
    _req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let graph = core.db.run(|conn| build_topology_graph(conn)).await?;
    Ok(ApiResponse::ok(graph))
}

pub fn routes() -> Vec<(&'static str, &'static str, crate::api::HandlerFn)> {
    vec![("GET", "/topology", boxed_handler(get_topology))]
}
