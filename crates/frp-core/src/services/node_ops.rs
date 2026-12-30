use crate::api::{boxed_handler, ApiRequest, ApiResponse, RequestContext};
use crate::db::rows::{
    get_node_dto, get_node_raw, get_node_state_row, json_parse, list_node_dtos, row_to_backup_dto,
    row_to_conn_input, write_audit,
};
use crate::db::{all_sql, get_one, NodeConnInput};
use crate::error::{CoreError, CoreResult};
use crate::frp::service::{self, ConfigWriteOptions};
use crate::frpc_admin::{
    clean_host_input, match_client_proxies, resolve_exclusive_cross_matches,
    resolve_frpc_admin_endpoint, resolve_frps_dial_host,
};
use crate::jsutil::{
    body_obj, js_string, js_to_number, js_truthy, now_iso, now_ms, parse_tags, qstr,
    str_nullish_empty, str_or_empty, to_number,
};
use crate::services::nodes::{build_conn_input_for_test, insert_node_record, NodeRecordOptions};
use crate::model::NodeDto;
use crate::runtime::RuntimeCore;
use chrono::{SecondsFormat, TimeZone, Utc};
use rusqlite::Connection;
use serde_json::{json, Map, Value};
use std::sync::Arc;

const LOCAL_IP: &str = "local";

fn truthy_opt(v: Option<&Value>) -> bool {
    v.map(js_truthy).unwrap_or(false)
}

/// JS `v && typeof v === 'object'` (arrays pass, null/falsy fail).
fn is_js_object(v: Option<&Value>) -> bool {
    v.map(|x| js_truthy(x) && (x.is_object() || x.is_array()))
        .unwrap_or(false)
}

/// Same shape as `nodes::js_num_to_json`: integral floats -> integer JSON, NaN/Inf -> null.
fn num_json(n: f64) -> Value {
    if !n.is_finite() {
        return Value::Null;
    }
    if n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0 {
        json!(n as i64)
    } else {
        serde_json::Number::from_f64(n)
            .map(Value::Number)
            .unwrap_or(Value::Null)
    }
}

fn get_node_or_404(conn: &Connection, id: &str) -> CoreResult<Map<String, Value>> {
    get_node_raw(conn, id)?.ok_or_else(|| CoreError::not_found("节点不存在或已被删除"))
}

async fn load_node_conn(
    core: &Arc<RuntimeCore>,
    id: &str,
) -> CoreResult<(String, String, NodeConnInput)> {
    let id_owned = id.to_string();
    let sec = core.security.clone();
    core.db
        .run(move |conn| {
            let raw = get_node_or_404(conn, &id_owned)?;
            let raw_id = str_or_empty(raw.get("id"));
            let raw_name = str_or_empty(raw.get("name"));
            let ci = row_to_conn_input(&raw, &sec);
            Ok((raw_id, raw_name, ci))
        })
        .await
}

fn audit_entry(
    uid: &Option<String>,
    uname: &str,
    action: &str,
    resource_id: &str,
    target_name: &str,
    status: Option<&str>,
    detail: &str,
) -> Value {
    let mut v = json!({
        "username": uname,
        "action": action,
        "resourceType": "node",
        "resourceId": resource_id,
        "targetName": target_name,
        "detail": detail,
        "ip": LOCAL_IP,
    });
    if let Some(u) = uid {
        v["userId"] = json!(u);
    }
    if let Some(st) = status {
        v["status"] = json!(st);
    }
    v
}

async fn write_node_audit(core: &Arc<RuntimeCore>, entry: Value) -> CoreResult<()> {
    core.db
        .run(move |conn| {
            write_audit(conn, &entry)?;
            Ok(())
        })
        .await
}

async fn refresh_node_value(
    core: &Arc<RuntimeCore>,
    node_id: &str,
    broadcast: bool,
) -> CoreResult<Value> {
    if let Some(trigger) = core.node_probe_trigger() {
        trigger.refresh_node(node_id, broadcast).await
    } else {
        service::refresh_node_core(core, node_id, broadcast).await
    }
}

/// `body.visitor && typeof body.visitor === 'object' ? body.visitor : body` (also used for `proxy`).
fn nested_or_body(body: &Map<String, Value>, key: &str) -> Value {
    if is_js_object(body.get(key)) {
        body.get(key).cloned().unwrap_or_else(|| Value::Object(body.clone()))
    } else {
        Value::Object(body.clone())
    }
}

fn put_admin_client_fields(target: &mut Map<String, Value>, admin: &Value, keys: &[&str]) {
    for k in keys {
        target.insert((*k).to_string(), admin.get(k).cloned().unwrap_or(Value::Null));
    }
}

fn insert_managed_fields(target: &mut Map<String, Value>, managed: &Option<Value>) {
    if let Some(m) = managed {
        if let Some(idv) = m.get("id").filter(|v| !v.is_null()) {
            target.insert("managedNodeId".to_string(), idv.clone());
        }
        if let Some(nv) = m.get("name").filter(|v| !v.is_null()) {
            target.insert("managedNodeName".to_string(), nv.clone());
        }
    }
}

fn candidate_endpoints(admin: &Value) -> Value {
    let mut arr: Vec<Value> = admin
        .get("adminCandidates")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .map(|x| x.get("endpoint").cloned().unwrap_or(Value::Null))
                .collect()
        })
        .unwrap_or_default();
    if let Some(le) = admin.get("lanEndpoint").filter(|v| js_truthy(v)) {
        arr.push(le.clone());
    }
    Value::Array(arr)
}

fn frpc_managed_proxies_json(conn: &Connection, frpc_nodes: &[NodeDto]) -> CoreResult<Value> {
    let mut map = Map::new();
    for n in frpc_nodes {
        let st = get_node_state_row(conn, &n.id)?;
        let px = json_parse(st.as_ref().and_then(|s| s.get("proxies_json")), json!([]));
        if px.is_array() {
            map.insert(n.id.clone(), px);
        }
    }
    Ok(Value::Object(map))
}

// ---------------------------------------------------------------------------
// POST /nodes/discover
// ---------------------------------------------------------------------------

async fn discover_clients(
    core: Arc<RuntimeCore>,
    _ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let body = body_obj(&req.body);
    let frps_node_id = str_or_empty(body.get("frpsNodeId")).trim().to_string();

    let frps_dto = {
        let nid = frps_node_id.clone();
        core.db
            .run(move |conn| {
                let raw = get_node_or_404(conn, &nid)?;
                if str_or_empty(raw.get("kind")) != "frps" {
                    return Err(CoreError::bad_request("只能从 frps 服务端节点发现客户端"));
                }
                get_node_dto(conn, &nid)?
                    .ok_or_else(|| CoreError::not_found("节点不存在或已被删除"))
            })
            .await?
    };

    let address_template = body
        .get("addressTemplate")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let wp_num = body
        .get("webServerPort")
        .map(js_to_number)
        .unwrap_or(f64::NAN);
    let wp_or = if wp_num == 0.0 || wp_num.is_nan() {
        7400.0
    } else {
        wp_num
    };
    let web_server_port = wp_or.max(1.0).min(65535.0);
    let web_port_json = num_json(web_server_port);

    let frps_host_override = {
        let raw_ov = match body.get("frpsHostOverride") {
            Some(v) if !v.is_null() => js_string(v),
            _ => match body.get("frpsHost") {
                Some(v) if !v.is_null() => js_string(v),
                _ => String::new(),
            },
        };
        raw_ov.trim().to_string()
    };

    let _ = refresh_node_value(&core, &frps_node_id, false).await;

    let (state, frpc_nodes_val, managed_proxies_val) = {
        let nid = frps_node_id.clone();
        core.db
            .run(move |conn| {
                let s = get_node_state_row(conn, &nid)?;
                let frpc_nodes: Vec<NodeDto> = list_node_dtos(conn)?
                    .into_iter()
                    .filter(|n| n.kind == "frpc")
                    .collect();
                let managed_proxies_val = frpc_managed_proxies_json(conn, &frpc_nodes)?;
                Ok((s, serde_json::to_value(frpc_nodes)?, managed_proxies_val))
            })
            .await?
    };

    let clients = json_parse(state.as_ref().and_then(|s| s.get("clients_json")), json!([]));
    let proxies = json_parse(state.as_ref().and_then(|s| s.get("proxies_json")), json!([]));
    let server_info = match state
        .as_ref()
        .and_then(|s| s.get("server_info_json"))
        .filter(|v| js_truthy(v))
    {
        Some(v) => json_parse(Some(v), Value::Null),
        None => Value::Null,
    };

    let mut out: Vec<Value> = Vec::new();
    if let Some(list) = clients.as_array() {
        // 先收集每个客户端的 admin 解析与交叉匹配请求，再一次性做独占分配，
        // 避免同一个已纳管 frpc 被同一 frps 上的多个客户端同时认领。
        let mut prepared: Vec<(&Value, Vec<Value>, Value, Value)> = Vec::new();
        let mut requests: Vec<Value> = Vec::new();
        for (idx, c) in list.iter().enumerate() {
            let matched_vec = match_client_proxies(&proxies, c);
            let matched_val = Value::Array(matched_vec.clone());

            let mut admin_opts = Map::new();
            admin_opts.insert("client".to_string(), c.clone());
            admin_opts.insert("matchedProxies".to_string(), matched_val.clone());
            admin_opts.insert("frpsEndpoint".to_string(), json!(frps_dto.endpoint));
            admin_opts.insert("frpsServerAddr".to_string(), json!(frps_dto.server_addr));
            admin_opts.insert("frpsHostOverride".to_string(), json!(frps_host_override));
            admin_opts.insert("serverInfo".to_string(), server_info.clone());
            admin_opts.insert("webServerPort".to_string(), web_port_json.clone());
            if let Some(tpl) = &address_template {
                admin_opts.insert("addressTemplate".to_string(), json!(tpl));
            }
            let admin = resolve_frpc_admin_endpoint(&Value::Object(admin_opts));

            requests.push(json!({
                "key": idx.to_string(),
                "client": c,
                "opts": {
                    "frpsId": frps_node_id,
                    "clusterId": frps_dto.cluster_id,
                    "candidateEndpoints": candidate_endpoints(&admin),
                    "matchedProxies": matched_val,
                    "managedProxies": managed_proxies_val,
                    "frpsProxies": proxies,
                    "frpsHosts": [
                        frps_dto.server_addr,
                        frps_dto.endpoint,
                        admin.get("frpsHost").cloned().unwrap_or(Value::Null),
                        server_info.get("serverAddr").cloned().unwrap_or(Value::Null),
                        server_info.get("server_addr").cloned().unwrap_or(Value::Null),
                    ],
                },
            }));
            prepared.push((c, matched_vec, admin, matched_val));
        }
        let resolved = resolve_exclusive_cross_matches(&frpc_nodes_val, &Value::Array(requests));

        for (idx, (c, matched_vec, admin, _matched_val)) in prepared.into_iter().enumerate() {
            let proxy_count = matched_vec.len();
            let managed = resolved
                .get(idx.to_string())
                .filter(|v| !v.is_null())
                .cloned();

            let mut remote_ports: Vec<f64> = Vec::new();
            for p in &matched_vec {
                let rp = to_number(p.get("remotePort"), 0.0);
                if rp > 0.0 && !remote_ports.contains(&rp) {
                    remote_ports.push(rp);
                }
            }
            let remote_ports_json: Vec<Value> = remote_ports
                .into_iter()
                .take(20)
                .map(num_json)
                .collect();

            let mut client_obj = c.as_object().cloned().unwrap_or_default();
            insert_managed_fields(&mut client_obj, &managed);

            let mut item = Map::new();
            item.insert("client".to_string(), Value::Object(client_obj));
            put_admin_client_fields(
                &mut item,
                &admin,
                &[
                    "suggestedEndpoint",
                    "lanEndpoint",
                    "endpointSource",
                    "viaFrps",
                    "directlyAdoptable",
                    "usesClientIP",
                    "adoptNote",
                    "adminCandidates",
                ],
            );
            item.insert("proxyCount".to_string(), json!(proxy_count));
            item.insert("remotePorts".to_string(), Value::Array(remote_ports_json));
            insert_managed_fields(&mut item, &managed);
            out.push(Value::Object(item));
        }
    }

    let frps_host = resolve_frps_dial_host(&json!({
        "frpsEndpoint": frps_dto.endpoint,
        "frpsServerAddr": frps_dto.server_addr,
        "frpsHostOverride": frps_host_override,
    }));

    Ok(ApiResponse::ok(json!({
        "clients": out,
        "frpsHost": frps_host,
        "webServerPort": web_port_json,
    })))
}

fn sanitize_auto_adopt_name(raw: &str, key: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in raw.trim().chars() {
        if ch.is_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch);
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        if key.is_empty() {
            "frpc".to_string()
        } else {
            format!("frpc-{key}")
        }
    } else {
        trimmed
    }
}

// ---------------------------------------------------------------------------
// POST /nodes/auto-adopt
// ---------------------------------------------------------------------------

async fn auto_adopt_clients(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let body = body_obj(&req.body);
    let frps_node_id = str_or_empty(body.get("frpsNodeId")).trim().to_string();

    let wp_num = body
        .get("webServerPort")
        .map(js_to_number)
        .unwrap_or(f64::NAN);
    let wp_or = if wp_num == 0.0 || wp_num.is_nan() {
        7400.0
    } else {
        wp_num
    };
    let web_server_port = wp_or.max(1.0).min(65535.0);
    let wp_json = num_json(web_server_port);

    let username = match body.get("username") {
        Some(v) if !v.is_null() => js_string(v).trim().to_string(),
        _ => String::new(),
    };
    let password = match body.get("password") {
        Some(v) if !v.is_null() => js_string(v),
        _ => String::new(),
    };
    let timeout_num = match body.get("timeoutMs") {
        Some(v) if !v.is_null() => js_to_number(v),
        _ => 0.0,
    };
    let timeout_ms = if timeout_num.is_finite() && timeout_num > 0.0 {
        timeout_num.max(500.0).min(30000.0)
    } else {
        4000.0
    };
    let timeout_json = num_json(timeout_ms);
    let extra_tags = parse_tags(body.get("tags"));

    let frps_list: Vec<NodeDto> = if !frps_node_id.is_empty() {
        let nid = frps_node_id.clone();
        let nid_check = nid.clone();
        let raw = core
            .db
            .run(move |conn| {
                let raw = get_node_or_404(conn, &nid_check)?;
                if str_or_empty(raw.get("kind")) != "frps" {
                    return Err(CoreError::bad_request("只能从 frps 服务端节点发现客户端"));
                }
                Ok(raw)
            })
            .await?;
        let _ = raw;
        let dto = core
            .db
            .run(move |conn| {
                get_node_dto(conn, &nid)?
                    .ok_or_else(|| CoreError::not_found("节点不存在或已被删除"))
            })
            .await?;
        vec![dto]
    } else {
        core.db
            .run(|conn| {
                Ok(list_node_dtos(conn)?
                    .into_iter()
                    .filter(|n| n.kind == "frps")
                    .collect::<Vec<_>>())
            })
            .await?
    };

    let mut items: Vec<Value> = Vec::new();
    let mut adopted_count: usize = 0;

    for f in frps_list {
        let _ = refresh_node_value(&core, &f.id, false).await;

        let (state, frpc_nodes_val, managed_proxies_val) = {
            let nid = f.id.clone();
            core.db
                .run(move |conn| {
                    let s = get_node_state_row(conn, &nid)?;
                    let frpc_nodes: Vec<NodeDto> = list_node_dtos(conn)?
                        .into_iter()
                        .filter(|n| n.kind == "frpc")
                        .collect();
                    let mp = frpc_managed_proxies_json(conn, &frpc_nodes)?;
                    Ok((s, serde_json::to_value(frpc_nodes)?, mp))
                })
                .await?
        };

        let clients = json_parse(state.as_ref().and_then(|s| s.get("clients_json")), json!([]));
        let proxies = json_parse(state.as_ref().and_then(|s| s.get("proxies_json")), json!([]));
        let server_info = match state
            .as_ref()
            .and_then(|s| s.get("server_info_json"))
            .filter(|v| js_truthy(v))
        {
            Some(v) => json_parse(Some(v), Value::Null),
            None => Value::Null,
        };

        let mut prepared: Vec<(Value, Value, Value)> = Vec::new();
        let mut requests: Vec<Value> = Vec::new();
        if let Some(list) = clients.as_array() {
            for (idx, c) in list.iter().enumerate() {
                let matched_vec = match_client_proxies(&proxies, c);
                let matched_val = Value::Array(matched_vec.clone());
                let admin = resolve_frpc_admin_endpoint(&json!({
                    "client": c,
                    "matchedProxies": matched_val,
                    "frpsEndpoint": f.endpoint,
                    "frpsServerAddr": f.server_addr,
                    "serverInfo": server_info,
                    "webServerPort": wp_json,
                }));
                requests.push(json!({
                    "key": idx.to_string(),
                    "client": c,
                    "opts": {
                        "frpsId": f.id,
                        "clusterId": f.cluster_id,
                        "candidateEndpoints": candidate_endpoints(&admin),
                        "matchedProxies": matched_val,
                        "managedProxies": managed_proxies_val,
                        "frpsProxies": proxies,
                        "frpsHosts": [
                            f.server_addr,
                            f.endpoint,
                            admin.get("frpsHost").cloned().unwrap_or(Value::Null),
                            server_info.get("serverAddr").cloned().unwrap_or(Value::Null),
                            server_info.get("server_addr").cloned().unwrap_or(Value::Null),
                        ],
                    },
                }));
                prepared.push((c.clone(), matched_val, admin));
            }
        }
        let resolved = resolve_exclusive_cross_matches(&frpc_nodes_val, &Value::Array(requests));

        let mut bind_port = to_number(
            server_info
                .get("bindPort")
                .or_else(|| server_info.get("bind_port")),
            0.0,
        ) as i64;
        if bind_port <= 0 {
            bind_port = f.server_port.unwrap_or(7000);
        }
        if bind_port <= 0 {
            bind_port = 7000;
        }
        let fallback_server_addr = if !f.server_addr.trim().is_empty() {
            f.server_addr.clone()
        } else {
            let h = clean_host_input(&f.endpoint);
            if h.is_empty() {
                "127.0.0.1".to_string()
            } else {
                h
            }
        };

        for (idx, (c, _matched, admin)) in prepared.into_iter().enumerate() {
            if let Some(mv) = resolved.get(idx.to_string()) {
                if !mv.is_null() {
                    continue;
                }
            }
            let client_id = str_or_empty(c.get("clientID"));
            let hostname = str_or_empty(c.get("hostname"));
            let client_ip = str_or_empty(c.get("clientIP"));
            let client_key = str_or_empty(c.get("key"));
            let base_item = json!({
                "clientId": client_id,
                "hostname": hostname,
                "clientIP": client_ip,
            });

            if !c.get("online").map(js_truthy).unwrap_or(false) {
                let mut item = base_item.clone();
                item["status"] = json!("offline");
                item["message"] = json!("客户端当前离线，跳过自动纳管");
                item["attempts"] = json!([]);
                items.push(item);
                continue;
            }

            let mut candidates: Vec<(String, String, bool)> = Vec::new();
            if let Some(le) = admin.get("lanEndpoint").and_then(Value::as_str) {
                if !le.is_empty() {
                    candidates.push((le.to_string(), "frpc-lan".to_string(), false));
                }
            }
            if let Some(arr) = admin.get("adminCandidates").and_then(Value::as_array) {
                for cand in arr {
                    let ep = str_or_empty(cand.get("endpoint"));
                    if ep.is_empty() || candidates.iter().any(|x| x.0 == ep) {
                        continue;
                    }
                    let src = str_or_empty(cand.get("source"));
                    let tls = cand.get("tlsSkipVerify").map(js_truthy).unwrap_or(false);
                    candidates.push((ep, src, tls));
                }
            }
            let suggested = str_or_empty(admin.get("suggestedEndpoint"));
            if !suggested.is_empty() && !candidates.iter().any(|x| x.0 == suggested) {
                candidates.push((suggested, str_or_empty(admin.get("endpointSource")), false));
            }

            let name_source = if !client_id.is_empty() {
                client_id.clone()
            } else if !hostname.is_empty() {
                hostname.clone()
            } else {
                format!("frpc-{}", if client_key.is_empty() { "unknown" } else { client_key.as_str() })
            };

            let mut attempts: Vec<Value> = Vec::new();
            let mut adopted: Option<(String, String, String, Value)> = None;

            for (endpoint, source, tls_skip) in &candidates {
                let test_body = json!({
                    "kind": "frpc",
                    "name": name_source,
                    "endpoint": endpoint,
                    "username": username,
                    "password": password,
                    "tlsSkipVerify": tls_skip,
                    "timeoutMs": timeout_json,
                });
                let sec = core.security.clone();
                let tb = test_body.clone();
                let conn_res = core
                    .db
                    .run(move |conn| build_conn_input_for_test(conn, &tb, &sec))
                    .await;
                let conn = match conn_res {
                    Ok(c2) => c2,
                    Err(err) => {
                        attempts.push(json!({
                            "endpoint": endpoint,
                            "source": source,
                            "ok": false,
                            "message": err.message,
                            "latencyMs": Value::Null,
                        }));
                        continue;
                    }
                };
                let eff_tls = conn.tls_skip_verify;
                let r = if let Some(trigger) = core.node_probe_trigger() {
                    match trigger.test_connection(&conn).await {
                        Ok(v) => v,
                        Err(e) => json!({
                            "ok": false,
                            "latencyMs": Value::Null,
                            "message": e.message,
                        }),
                    }
                } else {
                    service::test_connection_value(&core, &conn).await
                };
                let probe_ok = truthy_opt(r.get("ok"));
                let msg = str_or_empty(r.get("message"));
                let latency = r.get("latencyMs").cloned().unwrap_or(Value::Null);
                attempts.push(json!({
                    "endpoint": endpoint,
                    "source": source,
                    "ok": probe_ok,
                    "message": msg,
                    "latencyMs": latency,
                }));
                if !probe_ok {
                    continue;
                }

                let node_name = sanitize_auto_adopt_name(&name_source, &client_key);
                let ep_norm = conn.endpoint.clone();
                let ep_check = ep_norm.clone();
                let existing_id = core
                    .db
                    .run(move |conn| {
                        let existing = get_one(
                            conn,
                            "SELECT id FROM nodes WHERE endpoint = ?1 AND kind = 'frpc'",
                            &[json!(ep_check)],
                        )?;
                        Ok(existing.map(|r| str_or_empty(r.get("id"))))
                    })
                    .await?;
                if let Some(eid) = existing_id.filter(|s| !s.is_empty()) {
                    adopted = Some((ep_norm, source.clone(), eid, latency));
                    break;
                }

                let mut tags = vec![
                    "自动拓扑".to_string(),
                    if source == "frpc-lan" {
                        "局域网直连".to_string()
                    } else {
                        "frps直连".to_string()
                    },
                ];
                for t in &extra_tags {
                    if !tags.contains(t) {
                        tags.push(t.clone());
                    }
                }
                let mut input = Map::new();
                input.insert("kind".to_string(), json!("frpc"));
                input.insert("name".to_string(), json!(node_name));
                input.insert("endpoint".to_string(), json!(ep_norm));
                input.insert("clusterId".to_string(), json!(f.cluster_id));
                input.insert("username".to_string(), json!(username));
                input.insert("password".to_string(), json!(password));
                input.insert("tlsSkipVerify".to_string(), json!(eff_tls));
                input.insert("timeoutMs".to_string(), timeout_json.clone());
                input.insert("serverAddr".to_string(), json!(fallback_server_addr));
                input.insert("serverPort".to_string(), json!(bind_port));
                input.insert("clientId".to_string(), json!(client_id));
                input.insert("upstreamNodeId".to_string(), json!(f.id));
                input.insert("tags".to_string(), json!(tags));

                let sec2 = core.security.clone();
                let inp = input.clone();
                let fallback_cluster = f.cluster_id.clone();
                let created = core
                    .db
                    .run(move |conn| {
                        insert_node_record(
                            conn,
                            &inp,
                            &NodeRecordOptions {
                                allow_auto_cluster: false,
                                fallback_cluster_id: Some(fallback_cluster),
                            },
                            &sec2,
                        )
                    })
                    .await?;
                let _ = refresh_node_value(&core, &created.id, false).await;
                adopted = Some((ep_norm, source.clone(), created.id, latency));
                break;
            }

            if let Some((endpoint, source, node_id, latency)) = adopted {
                adopted_count += 1;
                let mut item = base_item;
                item["status"] = json!("adopted");
                item["endpoint"] = json!(endpoint);
                item["source"] = json!(source);
                item["nodeId"] = json!(node_id);
                item["latencyMs"] = latency;
                item["message"] = json!(if source == "frpc-lan" {
                    format!("局域网地址 {endpoint} 可达，已自动纳管")
                } else {
                    format!("管理地址 {endpoint} 可达，已自动纳管")
                });
                item["attempts"] = Value::Array(attempts);
                items.push(item);
            } else {
                let mut item = base_item;
                item["status"] = json!("unreachable");
                item["message"] = json!(if candidates.is_empty() {
                    "未找到可用的局域网地址或 frps 管理隧道"
                } else {
                    "所有候选管理地址均不可达"
                });
                item["attempts"] = Value::Array(attempts);
                items.push(item);
            }
        }
    }

    let total = items.len();
    let unreachable = items
        .iter()
        .filter(|x| x.get("status").and_then(Value::as_str) == Some("unreachable"))
        .count();
    let failed = items
        .iter()
        .filter(|x| x.get("status").and_then(Value::as_str) == Some("failed"))
        .count();
    let result = json!({
        "ok": true,
        "total": total,
        "adopted": adopted_count,
        "unreachable": unreachable,
        "failed": failed,
        "items": items,
    });

    if adopted_count > 0 {
        let uid = ctx.user.as_ref().map(|u| u.id.clone());
        let uname = ctx.username();
        let audit = audit_entry(
            &uid,
            &uname,
            "node.autoAdopt",
            "",
            &format!("自动纳管 {adopted_count} 个客户端"),
            Some("success"),
            &format!("探测 {total} 个未纳管客户端，成功纳管 {adopted_count} 个（优先尝试 frpc 局域网地址）"),
        );
        write_node_audit(&core, audit).await?;
        core.broadcast("nodes");
        core.broadcast("overview");
    }

    Ok(ApiResponse::ok(result))
}

// ---------------------------------------------------------------------------
// GET /nodes/:id
// ---------------------------------------------------------------------------

async fn get_node_detail(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    _req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    {
        let nid = id.clone();
        core.db
            .run(move |conn| {
                get_node_or_404(conn, &nid)?;
                Ok(())
            })
            .await?;
    }

    let _ = refresh_node_value(&core, &id, false).await;

    let (node, state, frpc_nodes_val, managed_proxies_val) = {
        let nid = id.clone();
        core.db
            .run(move |conn| {
                let node = get_node_dto(conn, &nid)?
                    .ok_or_else(|| CoreError::not_found("节点不存在或已被删除"))?;
                let s = get_node_state_row(conn, &nid)?;
                let (frpc_nodes_val, managed_proxies_val) = if node.kind == "frps" {
                    let frpc_nodes: Vec<NodeDto> = list_node_dtos(conn)?
                        .into_iter()
                        .filter(|n| n.kind == "frpc")
                        .collect();
                    let mp = frpc_managed_proxies_json(conn, &frpc_nodes)?;
                    (serde_json::to_value(frpc_nodes)?, mp)
                } else {
                    (Value::Array(Vec::new()), Value::Object(Map::new()))
                };
                Ok((node, s, frpc_nodes_val, managed_proxies_val))
            })
            .await?
    };

    let node_json = serde_json::to_value(&node)?;
    let capabilities = node_json
        .get("capabilities")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let config_available = node.kind == "frpc" || node.ssh_enabled || node.is_demo;

    let server_info = match state
        .as_ref()
        .and_then(|s| s.get("server_info_json"))
        .filter(|v| js_truthy(v))
    {
        Some(v) => json_parse(Some(v), Value::Null),
        None => Value::Null,
    };
    let raw_clients = json_parse(state.as_ref().and_then(|s| s.get("clients_json")), json!([]));
    let proxies = json_parse(state.as_ref().and_then(|s| s.get("proxies_json")), json!([]));
    let visitors = json_parse(state.as_ref().and_then(|s| s.get("visitors_json")), json!([]));
    let store_proxies =
        json_parse(state.as_ref().and_then(|s| s.get("store_proxies_json")), json!([]));

    let checked_at = state
        .as_ref()
        .and_then(|s| s.get("checked_at"))
        .filter(|v| js_truthy(v))
        .map(js_string)
        .or_else(|| node.checked_at.clone().filter(|s| !s.is_empty()))
        .unwrap_or_else(now_iso);

    let clients_out = if node.kind == "frps" {
        let mut enriched: Vec<Value> = Vec::new();
        if let Some(list) = raw_clients.as_array() {
            let mut prepared: Vec<(&Value, Value)> = Vec::new();
            let mut requests: Vec<Value> = Vec::new();
            for (idx, c) in list.iter().enumerate() {
                let matched_val = Value::Array(match_client_proxies(&proxies, c));
                let admin = resolve_frpc_admin_endpoint(&json!({
                    "client": c,
                    "matchedProxies": matched_val,
                    "frpsEndpoint": node.endpoint,
                    "frpsServerAddr": node.server_addr,
                    "serverInfo": server_info,
                    "webServerPort": 7400,
                }));
                requests.push(json!({
                    "key": idx.to_string(),
                    "client": c,
                    "opts": {
                        "frpsId": node.id,
                        "clusterId": node.cluster_id,
                        "candidateEndpoints": candidate_endpoints(&admin),
                        "matchedProxies": matched_val,
                        "managedProxies": managed_proxies_val,
                        "frpsProxies": proxies,
                        "frpsHosts": [
                            node.server_addr,
                            node.endpoint,
                            admin.get("frpsHost").cloned().unwrap_or(Value::Null),
                            server_info.get("serverAddr").cloned().unwrap_or(Value::Null),
                            server_info.get("server_addr").cloned().unwrap_or(Value::Null),
                        ],
                    },
                }));
                prepared.push((c, admin));
            }
            let resolved =
                resolve_exclusive_cross_matches(&frpc_nodes_val, &Value::Array(requests));
            for (idx, (c, admin)) in prepared.into_iter().enumerate() {
                let managed = resolved
                    .get(idx.to_string())
                    .filter(|v| !v.is_null())
                    .cloned();
                let mut m = c.as_object().cloned().unwrap_or_default();
                insert_managed_fields(&mut m, &managed);
                put_admin_client_fields(
                    &mut m,
                    &admin,
                    &["suggestedEndpoint", "lanEndpoint", "viaFrps", "adoptNote", "adminCandidates"],
                );
                enriched.push(Value::Object(m));
            }
        }
        Value::Array(enriched)
    } else {
        raw_clients
    };

    Ok(ApiResponse::ok(json!({
        "node": node_json,
        "serverInfo": server_info,
        "proxies": proxies,
        "visitors": visitors,
        "clients": clients_out,
        "storeProxies": store_proxies,
        "capabilities": capabilities,
        "configAvailable": config_available,
        "checkedAt": checked_at,
    })))
}

// ---------------------------------------------------------------------------
// POST /nodes/:id/probe
// ---------------------------------------------------------------------------

async fn probe_node(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    _req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    {
        let nid = id.clone();
        core.db
            .run(move |conn| {
                get_node_or_404(conn, &nid)?;
                Ok(())
            })
            .await?;
    }

    let r = refresh_node_value(&core, &id, true).await?;
    let node_val = r.get("node").cloned().unwrap_or(Value::Null);
    let ok = truthy_opt(r.get("ok"));
    let message = r.get("message").cloned().unwrap_or(Value::Null);

    let uid = ctx.user.as_ref().map(|u| u.id.clone());
    let uname = ctx.username();
    let audit = audit_entry(
        &uid,
        &uname,
        "node.probe",
        &str_or_empty(node_val.get("id")),
        &str_or_empty(node_val.get("name")),
        Some(if ok { "success" } else { "failed" }),
        &str_or_empty(r.get("message")),
    );
    write_node_audit(&core, audit).await?;

    Ok(ApiResponse::ok(json!({
        "node": node_val,
        "ok": ok,
        "message": message,
    })))
}

// ---------------------------------------------------------------------------
// GET /nodes/:id/metrics
// ---------------------------------------------------------------------------

async fn get_node_metrics(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let hours_raw = qstr(req.query.get("hours"));
    let n_num = if hours_raw.is_empty() {
        24.0
    } else {
        js_to_number(&Value::String(hours_raw))
    };
    let n_or = if n_num == 0.0 || n_num.is_nan() {
        24.0
    } else {
        n_num
    };
    let hours = n_or.max(0.2).min(720.0);

    let since_ms = now_ms() - (hours * 3_600_000.0) as i64;
    let since = Utc
        .timestamp_millis_opt(since_ms)
        .single()
        .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
        .unwrap_or_else(now_iso);

    let points = core
        .db
        .run(move |conn| {
            get_node_or_404(conn, &id)?;
            let rows = all_sql(
                conn,
                "SELECT * FROM metric_samples WHERE node_id = ?1 AND ts >= ?2 ORDER BY ts ASC, id ASC LIMIT 2000",
                &[json!(id), json!(since)],
            )?;
            let mapped: Vec<Value> = rows
                .iter()
                .map(|r| {
                    let num_col = |k: &str| -> Value {
                        let n = match r.get(k) {
                            Some(v) if js_truthy(v) => js_to_number(v),
                            _ => 0.0,
                        };
                        num_json(n)
                    };
                    json!({
                        "ts": r.get("ts").cloned().unwrap_or(Value::Null),
                        "trafficIn": num_col("traffic_in"),
                        "trafficOut": num_col("traffic_out"),
                        "rateIn": num_col("rate_in"),
                        "rateOut": num_col("rate_out"),
                        "curConns": num_col("cur_conns"),
                        "clientCount": num_col("client_count"),
                        "proxyOnline": num_col("proxy_online"),
                        "proxyTotal": num_col("proxy_total"),
                    })
                })
                .collect();
            Ok(Value::Array(mapped))
        })
        .await?;

    Ok(ApiResponse::ok(points))
}

// ---------------------------------------------------------------------------
// Config read / write / backups / restore
// ---------------------------------------------------------------------------

async fn get_node_config(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    _req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let (_, _, conn_input) = load_node_conn(&core, &id).await?;
    let result = service::read_node_config_service(&core, &conn_input).await?;
    Ok(ApiResponse::ok(result))
}

async fn put_node_config(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let body = body_obj(&req.body);
    let content = match &req.body {
        Value::String(s) => s.clone(),
        _ => str_nullish_empty(body.get("content")),
    };
    let note = match body.get("note").filter(|v| js_truthy(v)) {
        Some(v) => js_string(v),
        None => "Web 面板保存配置".to_string(),
    };
    let opts = ConfigWriteOptions {
        reload: body.get("reload").map(js_truthy),
        restart: body.get("restart").map(js_truthy),
        note: Some(note),
    };

    let (raw_id, raw_name, conn_input) = load_node_conn(&core, &id).await?;
    let result = service::write_node_config_service(&core, &conn_input, &content, opts).await?;

    let uid = ctx.user.as_ref().map(|u| u.id.clone());
    let uname = ctx.username();
    let audit = audit_entry(
        &uid,
        &uname,
        "config.write",
        &raw_id,
        &raw_name,
        None,
        &str_or_empty(result.get("message")),
    );
    write_node_audit(&core, audit).await?;
    core.broadcast("nodes");

    let mut out = Map::new();
    out.insert("ok".to_string(), json!(true));
    out.insert(
        "message".to_string(),
        result.get("message").cloned().unwrap_or(Value::Null),
    );
    if let Some(bid) = result.get("backupId") {
        out.insert("backupId".to_string(), bid.clone());
    }
    Ok(ApiResponse::ok(Value::Object(out)))
}

async fn get_config_backups(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    _req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let dtos = core
        .db
        .run(move |conn| {
            get_node_or_404(conn, &id)?;
            let rows = all_sql(
                conn,
                "SELECT * FROM config_backups WHERE node_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT 100",
                &[json!(id)],
            )?;
            Ok(rows.iter().map(row_to_backup_dto).collect::<Vec<_>>())
        })
        .await?;
    Ok(ApiResponse::ok(serde_json::to_value(dtos)?))
}

async fn restore_config(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let body = body_obj(&req.body);
    let backup_id_param = str_or_empty(body.get("backupId"));

    let sec = core.security.clone();
    let id_for_db = id.clone();
    let (raw_id, raw_name, kind, conn_input, backup) = core
        .db
        .run(move |conn| {
            let raw = get_node_or_404(conn, &id_for_db)?;
            let backup = get_one(
                conn,
                "SELECT * FROM config_backups WHERE id = ?1",
                &[json!(backup_id_param)],
            )?
            .ok_or_else(|| CoreError::not_found("指定的配置备份不存在"))?;
            let raw_id = str_or_empty(raw.get("id"));
            if str_or_empty(backup.get("node_id")) != raw_id {
                return Err(CoreError::bad_request("该备份记录不属于当前节点"));
            }
            let raw_name = str_or_empty(raw.get("name"));
            let kind = str_or_empty(raw.get("kind"));
            let ci = row_to_conn_input(&raw, &sec);
            Ok((raw_id, raw_name, kind, ci, backup))
        })
        .await?;

    let backup_id = str_or_empty(backup.get("id"));
    let content = str_or_empty(backup.get("content"));
    let reload = match body.get("reload") {
        Some(v) => js_truthy(v),
        None => kind == "frpc",
    };
    let restart = match body.get("restart") {
        Some(v) => js_truthy(v),
        None => kind == "frps",
    };
    let short_id: String = backup_id.chars().take(8).collect();
    let opts = ConfigWriteOptions {
        reload: Some(reload),
        restart: Some(restart),
        note: Some(format!("回滚自备份 {short_id}")),
    };

    let res_write = service::write_node_config_service(&core, &conn_input, &content, opts).await?;

    let uid = ctx.user.as_ref().map(|u| u.id.clone());
    let uname = ctx.username();
    let detail = format!(
        "从备份 {} 回滚：{}",
        backup_id,
        res_write.get("message").map(js_string).unwrap_or_default()
    );
    let audit = audit_entry(
        &uid,
        &uname,
        "config.restore",
        &raw_id,
        &raw_name,
        None,
        &detail,
    );
    write_node_audit(&core, audit).await?;
    core.broadcast("nodes");

    let mut out = Map::new();
    out.insert("ok".to_string(), json!(true));
    out.insert(
        "message".to_string(),
        res_write.get("message").cloned().unwrap_or(Value::Null),
    );
    if let Some(bid) = res_write.get("backupId") {
        out.insert("backupId".to_string(), bid.clone());
    }
    Ok(ApiResponse::ok(Value::Object(out)))
}

// ---------------------------------------------------------------------------
// Store proxies CRUD
// ---------------------------------------------------------------------------

async fn get_store_proxies(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    _req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let (_, _, conn_input) = load_node_conn(&core, &id).await?;
    let result = service::get_store_proxies_service(&core, &conn_input).await?;
    Ok(ApiResponse::ok(result))
}

async fn create_store_proxy(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let body = body_obj(&req.body);
    if !is_js_object(body.get("proxy")) {
        return Err(CoreError::bad_request("请求体必须包含 proxy 对象"));
    }
    let proxy = body.get("proxy").cloned().unwrap_or(Value::Null);
    let (raw_id, raw_name, conn_input) = load_node_conn(&core, &id).await?;
    let created = service::create_store_proxy_service(&core, &conn_input, &proxy).await?;

    let uid = ctx.user.as_ref().map(|u| u.id.clone());
    let uname = ctx.username();
    let detail = format!("新增 Store 代理 {}", str_or_empty(proxy.get("name")));
    let audit = audit_entry(
        &uid,
        &uname,
        "proxy.store.create",
        &raw_id,
        &raw_name,
        None,
        &detail,
    );
    write_node_audit(&core, audit).await?;
    core.broadcast("nodes");

    Ok(ApiResponse::ok(json!({ "ok": true, "proxy": created })))
}

async fn update_store_proxy(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let name = ctx.param("name").to_string();
    let body = body_obj(&req.body);
    if !is_js_object(body.get("proxy")) {
        return Err(CoreError::bad_request("请求体必须包含 proxy 对象"));
    }
    let proxy = body.get("proxy").cloned().unwrap_or(Value::Null);
    let (raw_id, raw_name, conn_input) = load_node_conn(&core, &id).await?;
    let updated = service::update_store_proxy_service(&core, &conn_input, &name, &proxy).await?;

    let uid = ctx.user.as_ref().map(|u| u.id.clone());
    let uname = ctx.username();
    let audit = audit_entry(
        &uid,
        &uname,
        "proxy.store.update",
        &raw_id,
        &raw_name,
        None,
        &format!("更新 Store 代理 {name}"),
    );
    write_node_audit(&core, audit).await?;
    core.broadcast("nodes");

    Ok(ApiResponse::ok(json!({ "ok": true, "proxy": updated })))
}

async fn delete_store_proxy(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    _req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let name = ctx.param("name").to_string();
    let (raw_id, raw_name, conn_input) = load_node_conn(&core, &id).await?;
    service::delete_store_proxy_service(&core, &conn_input, &name).await?;

    let uid = ctx.user.as_ref().map(|u| u.id.clone());
    let uname = ctx.username();
    let audit = audit_entry(
        &uid,
        &uname,
        "proxy.store.delete",
        &raw_id,
        &raw_name,
        None,
        &format!("删除 Store 代理 {name}"),
    );
    write_node_audit(&core, audit).await?;
    core.broadcast("nodes");

    Ok(ApiResponse::ok(json!({ "ok": true })))
}

// ---------------------------------------------------------------------------
// Store visitors CRUD
// ---------------------------------------------------------------------------

async fn get_store_visitors(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    _req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let (_, _, conn_input) = load_node_conn(&core, &id).await?;
    let result = service::get_store_visitors_service(&core, &conn_input).await?;
    Ok(ApiResponse::ok(result))
}

async fn create_store_visitor(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let body = body_obj(&req.body);
    let visitor = nested_or_body(&body, "visitor");
    let (raw_id, raw_name, conn_input) = load_node_conn(&core, &id).await?;
    let created = service::create_store_visitor_service(&core, &conn_input, &visitor).await?;

    let c_name = str_or_empty(created.get("name"));
    let c_type = str_or_empty(created.get("type"));
    let srv_direct = visitor
        .get("serverName")
        .filter(|v| js_truthy(v))
        .map(js_string);
    let srv_sub = visitor
        .get(&c_type)
        .and_then(|sub| sub.get("serverName"))
        .filter(|v| js_truthy(v))
        .map(js_string);
    let srv = srv_direct.or(srv_sub).unwrap_or_default();

    let uid = ctx.user.as_ref().map(|u| u.id.clone());
    let uname = ctx.username();
    let detail = format!("新增 Store Visitor {c_name} ({c_type} -> {srv})");
    let audit = audit_entry(
        &uid,
        &uname,
        "visitor.store.create",
        &raw_id,
        &raw_name,
        None,
        &detail,
    );
    write_node_audit(&core, audit).await?;
    core.broadcast("nodes");
    core.broadcast("topology");

    Ok(ApiResponse::ok(json!({ "ok": true, "visitor": created })))
}

async fn update_store_visitor(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let name = ctx.param("name").to_string();
    let body = body_obj(&req.body);
    let visitor = nested_or_body(&body, "visitor");
    let (raw_id, raw_name, conn_input) = load_node_conn(&core, &id).await?;
    let updated = service::update_store_visitor_service(&core, &conn_input, &name, &visitor).await?;

    let uid = ctx.user.as_ref().map(|u| u.id.clone());
    let uname = ctx.username();
    let audit = audit_entry(
        &uid,
        &uname,
        "visitor.store.update",
        &raw_id,
        &raw_name,
        None,
        &format!("更新 Store Visitor {name}"),
    );
    write_node_audit(&core, audit).await?;
    core.broadcast("nodes");
    core.broadcast("topology");

    Ok(ApiResponse::ok(json!({ "ok": true, "visitor": updated })))
}

async fn delete_store_visitor(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    _req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let name = ctx.param("name").to_string();
    let (raw_id, raw_name, conn_input) = load_node_conn(&core, &id).await?;
    service::delete_store_visitor_service(&core, &conn_input, &name).await?;

    let uid = ctx.user.as_ref().map(|u| u.id.clone());
    let uname = ctx.username();
    let audit = audit_entry(
        &uid,
        &uname,
        "visitor.store.delete",
        &raw_id,
        &raw_name,
        None,
        &format!("删除 Store Visitor {name}"),
    );
    write_node_audit(&core, audit).await?;
    core.broadcast("nodes");
    core.broadcast("topology");

    Ok(ApiResponse::ok(json!({ "ok": true })))
}

// ---------------------------------------------------------------------------
// Config visitors / proxies structured management
// ---------------------------------------------------------------------------

async fn upsert_config_visitor(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let body = body_obj(&req.body);
    let visitor = nested_or_body(&body, "visitor");
    let reload = body.get("reload").map(js_truthy).unwrap_or(true);
    let restart = truthy_opt(body.get("restart"));

    let (raw_id, raw_name, conn_input) = load_node_conn(&core, &id).await?;
    let result = service::mutate_config_list_service(
        &core,
        &conn_input,
        "visitors",
        "upsert",
        &visitor,
        reload,
        restart,
    )
    .await?;

    let uid = ctx.user.as_ref().map(|u| u.id.clone());
    let uname = ctx.username();
    let detail = format!("配置文件写入 Visitor {}", str_or_empty(visitor.get("name")));
    let audit = audit_entry(
        &uid,
        &uname,
        "visitor.config.upsert",
        &raw_id,
        &raw_name,
        None,
        &detail,
    );
    write_node_audit(&core, audit).await?;
    core.broadcast("nodes");
    core.broadcast("topology");

    let mut out = Map::new();
    out.insert("ok".to_string(), json!(true));
    if let Some(v) = result.get("message") {
        out.insert("message".to_string(), v.clone());
    }
    if let Some(v) = result.get("backupId") {
        out.insert("backupId".to_string(), v.clone());
    }
    if let Some(v) = result.get("item") {
        out.insert("visitor".to_string(), v.clone());
    }
    Ok(ApiResponse::ok(Value::Object(out)))
}

async fn delete_config_visitor(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let name = ctx.param("name").to_string();
    let reload = qstr(req.query.get("reload")) != "false";
    let payload = json!({ "name": name });

    let (raw_id, raw_name, conn_input) = load_node_conn(&core, &id).await?;
    let result = service::mutate_config_list_service(
        &core,
        &conn_input,
        "visitors",
        "delete",
        &payload,
        reload,
        false,
    )
    .await?;

    let uid = ctx.user.as_ref().map(|u| u.id.clone());
    let uname = ctx.username();
    let audit = audit_entry(
        &uid,
        &uname,
        "visitor.config.delete",
        &raw_id,
        &raw_name,
        None,
        &format!("配置文件删除 Visitor {name}"),
    );
    write_node_audit(&core, audit).await?;
    core.broadcast("nodes");
    core.broadcast("topology");

    Ok(ApiResponse::ok(result))
}

async fn upsert_config_proxy(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let body = body_obj(&req.body);
    let proxy = nested_or_body(&body, "proxy");
    let reload = body.get("reload").map(js_truthy).unwrap_or(true);
    let restart = truthy_opt(body.get("restart"));

    let (raw_id, raw_name, conn_input) = load_node_conn(&core, &id).await?;
    let result = service::mutate_config_list_service(
        &core,
        &conn_input,
        "proxies",
        "upsert",
        &proxy,
        reload,
        restart,
    )
    .await?;

    let uid = ctx.user.as_ref().map(|u| u.id.clone());
    let uname = ctx.username();
    let detail = format!("配置文件写入代理 {}", str_or_empty(proxy.get("name")));
    let audit = audit_entry(
        &uid,
        &uname,
        "proxy.config.upsert",
        &raw_id,
        &raw_name,
        None,
        &detail,
    );
    write_node_audit(&core, audit).await?;
    core.broadcast("nodes");
    core.broadcast("topology");

    let mut out = Map::new();
    out.insert("ok".to_string(), json!(true));
    if let Some(v) = result.get("message") {
        out.insert("message".to_string(), v.clone());
    }
    if let Some(v) = result.get("backupId") {
        out.insert("backupId".to_string(), v.clone());
    }
    if let Some(v) = result.get("item") {
        out.insert("proxy".to_string(), v.clone());
    }
    Ok(ApiResponse::ok(Value::Object(out)))
}

async fn delete_config_proxy(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let name = ctx.param("name").to_string();
    let reload = qstr(req.query.get("reload")) != "false";
    let payload = json!({ "name": name });

    let (raw_id, raw_name, conn_input) = load_node_conn(&core, &id).await?;
    let result = service::mutate_config_list_service(
        &core,
        &conn_input,
        "proxies",
        "delete",
        &payload,
        reload,
        false,
    )
    .await?;

    let uid = ctx.user.as_ref().map(|u| u.id.clone());
    let uname = ctx.username();
    let audit = audit_entry(
        &uid,
        &uname,
        "proxy.config.delete",
        &raw_id,
        &raw_name,
        None,
        &format!("配置文件删除代理 {name}"),
    );
    write_node_audit(&core, audit).await?;
    core.broadcast("nodes");
    core.broadcast("topology");

    Ok(ApiResponse::ok(result))
}

// ---------------------------------------------------------------------------
// POST /nodes/:id/actions
// ---------------------------------------------------------------------------

async fn run_node_action(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let body = body_obj(&req.body);
    let action = str_or_empty(body.get("action"));

    let (raw_id, raw_name, conn_input) = load_node_conn(&core, &id).await?;

    if !["reload", "stop", "restart", "clearOffline"].contains(&action.as_str()) {
        return Err(CoreError::bad_request(
            "不支持的节点动作（支持 reload / stop / restart / clearOffline）",
        ));
    }

    let params = body
        .get("params")
        .filter(|v| js_truthy(v))
        .cloned()
        .unwrap_or_else(|| json!({}));

    let result = service::run_node_action_service(&core, &conn_input, &action, &params).await?;

    let uid = ctx.user.as_ref().map(|u| u.id.clone());
    let uname = ctx.username();
    let audit = audit_entry(
        &uid,
        &uname,
        &format!("node.{action}"),
        &raw_id,
        &raw_name,
        Some(if truthy_opt(result.get("ok")) {
            "success"
        } else {
            "failed"
        }),
        &str_or_empty(result.get("message")),
    );
    write_node_audit(&core, audit).await?;
    core.broadcast("nodes");

    Ok(ApiResponse::ok(result))
}

pub fn routes() -> Vec<(&'static str, &'static str, crate::api::HandlerFn)> {
    vec![
        ("POST", "/nodes/discover", boxed_handler(discover_clients)),
        ("POST", "/nodes/auto-adopt", boxed_handler(auto_adopt_clients)),
        ("GET", "/nodes/:id", boxed_handler(get_node_detail)),
        ("POST", "/nodes/:id/probe", boxed_handler(probe_node)),
        ("GET", "/nodes/:id/metrics", boxed_handler(get_node_metrics)),
        ("GET", "/nodes/:id/config", boxed_handler(get_node_config)),
        ("PUT", "/nodes/:id/config", boxed_handler(put_node_config)),
        ("GET", "/nodes/:id/config/backups", boxed_handler(get_config_backups)),
        ("POST", "/nodes/:id/config/restore", boxed_handler(restore_config)),
        ("GET", "/nodes/:id/store/proxies", boxed_handler(get_store_proxies)),
        ("POST", "/nodes/:id/store/proxies", boxed_handler(create_store_proxy)),
        ("PUT", "/nodes/:id/store/proxies/:name", boxed_handler(update_store_proxy)),
        (
            "DELETE",
            "/nodes/:id/store/proxies/:name",
            boxed_handler(delete_store_proxy),
        ),
        ("GET", "/nodes/:id/store/visitors", boxed_handler(get_store_visitors)),
        (
            "POST",
            "/nodes/:id/store/visitors",
            boxed_handler(create_store_visitor),
        ),
        (
            "PUT",
            "/nodes/:id/store/visitors/:name",
            boxed_handler(update_store_visitor),
        ),
        (
            "DELETE",
            "/nodes/:id/store/visitors/:name",
            boxed_handler(delete_store_visitor),
        ),
        ("POST", "/nodes/:id/config/visitors", boxed_handler(upsert_config_visitor)),
        (
            "DELETE",
            "/nodes/:id/config/visitors/:name",
            boxed_handler(delete_config_visitor),
        ),
        ("POST", "/nodes/:id/config/proxies", boxed_handler(upsert_config_proxy)),
        (
            "DELETE",
            "/nodes/:id/config/proxies/:name",
            boxed_handler(delete_config_proxy),
        ),
        ("POST", "/nodes/:id/actions", boxed_handler(run_node_action)),
    ]
}
