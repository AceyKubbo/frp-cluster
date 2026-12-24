use crate::api::{boxed_handler, ApiRequest, ApiResponse, RequestContext};
use crate::db::rows::{json_parse, list_clusters_dto, list_node_dtos, row_to_alert_dto, row_to_job_dto};
use crate::db::{all_sql, count_row};
use crate::error::CoreResult;
use crate::jsutil::{js_round, js_string, js_to_number, js_truthy, now_iso, now_ms, qstr};
use crate::model::{ClusterHealthDto, MetricPoint, OverviewDto, OverviewKpis};
use crate::runtime::RuntimeCore;
use chrono::{DateTime, SecondsFormat};
use rusqlite::Connection;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

const ACTIVE_JOBS_SQL: &str = "SELECT COUNT(*) AS c FROM batch_jobs WHERE status IN ('queued','running')";
const ACTIVE_ALERTS_SQL: &str = "SELECT COUNT(*) AS c FROM alerts WHERE status != 'resolved'";
const TOP_ALERTS_SQL: &str = "SELECT * FROM alerts WHERE status != 'resolved' \
     ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, \
       CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, \
       updated_at DESC LIMIT 8";
const RECENT_JOBS_SQL: &str = "SELECT * FROM batch_jobs ORDER BY created_at DESC, rowid DESC LIMIT 6";

fn iso_from_ms(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms)
        .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
        .unwrap_or_default()
}

fn parse_ts_ms(raw: &str) -> Option<i64> {
    if let Ok(dt) = DateTime::parse_from_rfc3339(raw) {
        return Some(dt.timestamp_millis());
    }
    None
}

fn num_col(row: &Map<String, Value>, key: &str) -> f64 {
    match row.get(key) {
        Some(v) if js_truthy(v) => {
            let n = js_to_number(v);
            if n.is_finite() {
                n
            } else {
                0.0
            }
        }
        _ => 0.0,
    }
}

fn sum_i64<F>(items: &[crate::model::NodeDto], f: F) -> i64
where
    F: Fn(&crate::model::NodeDto) -> i64,
{
    items.iter().map(f).fold(0_i64, |s, v| s.saturating_add(v))
}

fn sum_f64<F>(items: &[crate::model::NodeDto], f: F) -> f64
where
    F: Fn(&crate::model::NodeDto) -> f64,
{
    items
        .iter()
        .map(|n| {
            let v = f(n);
            if v.is_finite() {
                v
            } else {
                0.0
            }
        })
        .sum()
}

#[derive(Default)]
struct NodeAcc {
    count: f64,
    rate_in: f64,
    rate_out: f64,
    traffic_in: f64,
    traffic_out: f64,
    cur_conns: f64,
    client_count: f64,
    proxy_online: f64,
    proxy_total: f64,
}

/// Deterministic overview builder with injectable clock (`now_ms`) for tests / golden parity.
pub fn build_overview_with_now(
    conn: &Connection,
    hours_raw: &str,
    now_ms_value: i64,
) -> CoreResult<OverviewDto> {
    let nodes = list_node_dtos(conn)?;
    let clusters = list_clusters_dto(conn)?;

    let frps: Vec<_> = nodes.iter().filter(|n| n.kind == "frps").cloned().collect();
    let frpc: Vec<_> = nodes.iter().filter(|n| n.kind == "frpc").cloned().collect();
    let traffic_base: Vec<crate::model::NodeDto> = if !frps.is_empty() {
        frps.clone()
    } else {
        nodes.clone()
    };
    let tunnel_base: Vec<crate::model::NodeDto> = if !frpc.is_empty() {
        frpc.clone()
    } else {
        frps.clone()
    };

    let active_jobs = count_row(conn, ACTIVE_JOBS_SQL, &[])?;
    let active_alerts = count_row(conn, ACTIVE_ALERTS_SQL, &[])?;

    let alerts = all_sql(conn, TOP_ALERTS_SQL, &[])?
        .iter()
        .map(row_to_alert_dto)
        .collect::<Vec<_>>();
    let recent_jobs = all_sql(conn, RECENT_JOBS_SQL, &[])?
        .iter()
        .map(row_to_job_dto)
        .collect::<Vec<_>>();

    let mut protocol_distribution: Map<String, Value> = Map::new();
    let state_rows = all_sql(
        conn,
        "SELECT s.node_id, s.proxies_json, n.kind FROM node_states s JOIN nodes n ON n.id = s.node_id",
        &[],
    )?;
    let proxy_source_kind = if !frpc.is_empty() { "frpc" } else { "frps" };
    for r in &state_rows {
        if r.get("kind").and_then(Value::as_str) != Some(proxy_source_kind) {
            continue;
        }
        let proxies = json_parse(r.get("proxies_json"), json!([]));
        if let Some(arr) = proxies.as_array() {
            for p in arr {
                let t_raw = match p.get("type") {
                    Some(v) if js_truthy(v) => js_string(v),
                    _ => "tcp".to_string(),
                };
                let t = t_raw.to_lowercase();
                let next = protocol_distribution
                    .get(&t)
                    .and_then(Value::as_i64)
                    .unwrap_or(0)
                    + 1;
                protocol_distribution.insert(t, json!(next));
            }
        }
    }

    let mut version_distribution: Map<String, Value> = Map::new();
    for n in &nodes {
        let v = if !n.version.is_empty() {
            n.version.clone()
        } else {
            "未知".to_string()
        };
        let next = version_distribution
            .get(&v)
            .and_then(Value::as_i64)
            .unwrap_or(0)
            + 1;
        version_distribution.insert(v, json!(next));
    }

    // hours = Math.min(168, Math.max(0.5, Number(hoursRaw || 6) || 6))
    let hours_input = if hours_raw.is_empty() { "6" } else { hours_raw };
    let n0 = js_to_number(&Value::String(hours_input.to_string()));
    let n1 = if n0 == 0.0 || n0.is_nan() { 6.0 } else { n0 };
    let hours = n1.max(0.5).min(168.0);

    let since_ms = ((now_ms_value as f64) - hours * 3_600_000.0).trunc() as i64;
    let since_iso = iso_from_ms(since_ms);
    let sample_kind = if !frps.is_empty() {
        "frps"
    } else if !frpc.is_empty() {
        "frpc"
    } else {
        ""
    };
    let kind_param = if sample_kind.is_empty() {
        "frps"
    } else {
        sample_kind
    };

    let mut samples = all_sql(
        conn,
        "SELECT m.* FROM metric_samples m JOIN nodes n ON n.id = m.node_id WHERE m.ts >= ?1 AND n.kind = ?2 ORDER BY m.ts ASC",
        &[json!(since_iso), json!(kind_param)],
    )?;
    if samples.is_empty() {
        samples = all_sql(
            conn,
            "SELECT * FROM metric_samples WHERE ts >= ?1 ORDER BY ts ASC",
            &[json!(since_iso)],
        )?;
    }

    let bucket_ms = (((hours * 3_600_000.0) / 44.0 / 60_000.0).ceil() * 60_000.0).max(60_000.0) as i64;

    let mut buckets: BTreeMap<i64, HashMap<String, NodeAcc>> = BTreeMap::new();
    for s in &samples {
        let Some(ts_raw) = s.get("ts").and_then(Value::as_str) else {
            continue;
        };
        let Some(ms) = parse_ts_ms(ts_raw) else {
            continue;
        };
        let b = ms.div_euclid(bucket_ms) * bucket_ms;
        let node_id = s
            .get("node_id")
            .map(js_string)
            .unwrap_or_default();
        let by_node = buckets.entry(b).or_default();
        let acc = by_node.entry(node_id).or_default();
        acc.count += 1.0;
        acc.rate_in += num_col(s, "rate_in");
        acc.rate_out += num_col(s, "rate_out");
        acc.traffic_in += num_col(s, "traffic_in");
        acc.traffic_out += num_col(s, "traffic_out");
        acc.cur_conns += num_col(s, "cur_conns");
        acc.client_count += num_col(s, "client_count");
        acc.proxy_online += num_col(s, "proxy_online");
        acc.proxy_total += num_col(s, "proxy_total");
    }

    let bucket_vec: Vec<_> = buckets.into_iter().collect();
    let start_idx = bucket_vec.len().saturating_sub(60);
    let mut chart: Vec<MetricPoint> = Vec::with_capacity(bucket_vec.len() - start_idx);
    for (b, by_node) in &bucket_vec[start_idx..] {
        let mut rate_in = 0.0_f64;
        let mut rate_out = 0.0_f64;
        let mut traffic_in = 0.0_f64;
        let mut traffic_out = 0.0_f64;
        let mut cur_conns = 0.0_f64;
        let mut client_count = 0.0_f64;
        let mut proxy_online = 0.0_f64;
        let mut proxy_total = 0.0_f64;
        for acc in by_node.values() {
            let k = acc.count.max(1.0);
            rate_in += acc.rate_in / k;
            rate_out += acc.rate_out / k;
            traffic_in += acc.traffic_in / k;
            traffic_out += acc.traffic_out / k;
            cur_conns += acc.cur_conns / k;
            client_count += acc.client_count / k;
            proxy_online += acc.proxy_online / k;
            proxy_total += acc.proxy_total / k;
        }
        chart.push(MetricPoint {
            ts: iso_from_ms(*b),
            traffic_in: js_round(traffic_in) as i64,
            traffic_out: js_round(traffic_out) as i64,
            rate_in: js_round(rate_in),
            rate_out: js_round(rate_out),
            cur_conns: js_round(cur_conns) as i64,
            client_count: js_round(client_count) as i64,
            proxy_online: js_round(proxy_online) as i64,
            proxy_total: js_round(proxy_total) as i64,
        });
    }

    let non_empty: Vec<_> = clusters.iter().filter(|c| c.node_count > 0).cloned().collect();
    let overview_groups: Vec<_> = if !non_empty.is_empty() {
        non_empty
    } else {
        clusters
            .iter()
            .filter(|c| c.is_default.unwrap_or(false))
            .take(1)
            .cloned()
            .collect()
    };

    let mut cluster_health = Vec::with_capacity(overview_groups.len());
    for c in overview_groups {
        let members: Vec<_> = nodes
            .iter()
            .filter(|n| n.cluster_id == c.id)
            .cloned()
            .collect();
        let f_srv: Vec<_> = members
            .iter()
            .filter(|m| m.kind == "frps")
            .cloned()
            .collect();
        let f_cli: Vec<_> = members
            .iter()
            .filter(|m| m.kind == "frpc")
            .cloned()
            .collect();
        let base_t: Vec<crate::model::NodeDto> = if !f_cli.is_empty() {
            f_cli
        } else {
            f_srv.clone()
        };
        let rate_src: &[crate::model::NodeDto] = if !f_srv.is_empty() { &f_srv } else { &members };
        let degraded = members
            .iter()
            .filter(|m| m.status == "degraded")
            .count() as i64;
        let online = members.iter().filter(|m| m.status == "online").count() as i64;

        let mut cluster_dto = c.clone();
        cluster_dto.online_count = online;

        let health_score = if !members.is_empty() {
            js_round(((online as f64 + degraded as f64 * 0.5) / members.len() as f64) * 100.0) as i64
        } else {
            100
        };

        cluster_health.push(ClusterHealthDto {
            cluster: cluster_dto,
            rate_in: sum_f64(rate_src, |m| m.summary.rate_in),
            rate_out: sum_f64(rate_src, |m| m.summary.rate_out),
            proxy_online: sum_i64(&base_t, |m| m.summary.proxy_online),
            proxy_total: sum_i64(&base_t, |m| m.summary.proxy_total),
            health_score,
        });
    }

    let online_nodes = nodes.iter().filter(|n| n.status == "online").count() as i64;
    let offline_nodes = nodes.iter().filter(|n| n.status == "offline").count() as i64;
    let degraded_nodes = nodes.iter().filter(|n| n.status == "degraded").count() as i64;

    let online_clients: i64 = if !frps.is_empty() {
        sum_i64(&frps, |n| n.summary.online_client_count)
    } else {
        frpc
            .iter()
            .map(|n| if n.status == "online" { 1 } else { 0 })
            .sum()
    };
    let total_clients: i64 = if !frps.is_empty() {
        sum_i64(&frps, |n| n.summary.client_count)
    } else {
        frpc.len() as i64
    };

    let kpis = OverviewKpis {
        total_nodes: nodes.len() as i64,
        online_nodes,
        offline_nodes,
        degraded_nodes,
        frps_count: frps.len() as i64,
        frpc_count: frpc.len() as i64,
        online_proxies: sum_i64(&tunnel_base, |n| n.summary.proxy_online),
        total_proxies: sum_i64(&tunnel_base, |n| n.summary.proxy_total),
        online_clients,
        total_clients,
        active_conns: sum_i64(&traffic_base, |n| n.summary.cur_conns),
        rate_in: sum_f64(&traffic_base, |n| n.summary.rate_in),
        rate_out: sum_f64(&traffic_base, |n| n.summary.rate_out),
        total_traffic_in: sum_i64(&traffic_base, |n| n.summary.traffic_in),
        total_traffic_out: sum_i64(&traffic_base, |n| n.summary.traffic_out),
        active_jobs,
        active_alerts,
    };

    Ok(OverviewDto {
        generated_at: now_iso(),
        kpis,
        clusters: cluster_health,
        alerts,
        recent_jobs,
        protocol_distribution,
        version_distribution,
        chart,
    })
}

/// Port of `buildOverview` in `server/app.ts` using the current wall clock.
pub fn build_overview(conn: &Connection, hours_raw: &str) -> CoreResult<OverviewDto> {
    build_overview_with_now(conn, hours_raw, now_ms())
}

async fn get_overview(
    core: Arc<RuntimeCore>,
    _ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let hours_raw = qstr(req.query.get("hours"));
    let dto = core
        .db
        .run(move |conn| build_overview(conn, &hours_raw))
        .await?;
    Ok(ApiResponse::ok(serde_json::to_value(dto)?))
}

pub fn routes() -> Vec<(&'static str, &'static str, crate::api::HandlerFn)> {
    vec![("GET", "/overview", boxed_handler(get_overview))]
}
