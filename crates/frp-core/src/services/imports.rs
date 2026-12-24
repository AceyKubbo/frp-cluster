use crate::api::{boxed_handler, ApiRequest, ApiResponse, RequestContext};
use crate::db::rows::{default_capabilities, get_node_state_row, upsert_node_state, write_audit};
use crate::db::{get_one, run_sql};
use crate::error::{CoreError, CoreResult};
use crate::jsutil::{js_string, js_to_number, js_truthy, parse_tags, qstr, str_or_empty};
use crate::runtime::RuntimeCore;
use crate::services::groups::resolve_cluster_for_node;
use crate::services::nodes::{
    insert_node_record, js_num_to_json, safe_endpoint_or_400, update_node_record, NodeRecordOptions,
};
use futures::StreamExt;
use serde_json::{json, Map, Value};
use std::sync::Arc;

const LOCAL_IP: &str = "local";

fn first_non_nullish<'a>(obj: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a Value> {
    for k in keys {
        if let Some(v) = obj.get(*k) {
            if !v.is_null() {
                return Some(v);
            }
        }
    }
    None
}

fn first_defined_string(obj: &Map<String, Value>, keys: &[&str]) -> String {
    for k in keys {
        if let Some(v) = obj.get(*k) {
            return js_string(v);
        }
    }
    String::new()
}

fn truthy_opt(v: Option<&Value>) -> bool {
    v.map(js_truthy).unwrap_or(false)
}

pub(crate) fn map_aliases(item: &Map<String, Value>, default_cluster: &str) -> Map<String, Value> {
    let raw_kind = first_non_nullish(item, &["kind", "type", "节点类型", "类型"])
        .map(js_string)
        .unwrap_or_default()
        .to_lowercase()
        .trim()
        .to_string();
    let kind = match raw_kind.as_str() {
        "frpc" | "客户端" => "frpc".to_string(),
        "frps" | "服务端" => "frps".to_string(),
        _ => raw_kind,
    };

    let tags_raw = first_non_nullish(item, &["tags", "标签"]);
    let group_val = match first_non_nullish(
        item,
        &["group", "groupName", "分组", "cluster", "clusterName", "集群", "clusterId"],
    ) {
        Some(v) => v.clone(),
        None => Value::String(default_cluster.to_string()),
    };
    let group_str = if js_truthy(&group_val) {
        js_string(&group_val)
    } else {
        String::new()
    }
    .trim()
    .to_string();

    let server_port = match item.get("serverPort") {
        Some(v) if !(v.as_str() == Some("")) => js_num_to_json(js_to_number(v)),
        _ => Value::Null,
    };

    let upstream_node_id = if truthy_opt(item.get("upstreamNodeId")) {
        let s = js_string(item.get("upstreamNodeId").unwrap()).trim().to_string();
        json!(s)
    } else {
        Value::Null
    };

    let tls_skip_verify = match item.get("tlsSkipVerify") {
        Some(v) => {
            v == &Value::Bool(true) || v.as_str() == Some("true") || v.as_str() == Some("1")
        }
        None => false,
    };

    let timeout_ms = if truthy_opt(item.get("timeoutMs")) {
        js_num_to_json(js_to_number(item.get("timeoutMs").unwrap()))
    } else {
        json!(6000)
    };

    let ssh_enabled = truthy_opt(item.get("sshHost")) || item.get("sshEnabled") == Some(&Value::Bool(true));
    let ssh_port = {
        let n = match item.get("sshPort").filter(|v| js_truthy(v)) {
            Some(v) => js_to_number(v),
            None => 22.0,
        };
        js_num_to_json(n)
    };

    let mut out = Map::new();
    out.insert("kind".to_string(), json!(kind));
    out.insert(
        "name".to_string(),
        json!(first_non_nullish(item, &["name", "名称"]).map(js_string).unwrap_or_default().trim().to_string()),
    );
    out.insert(
        "endpoint".to_string(),
        json!(first_non_nullish(item, &["endpoint", "url", "adminUrl", "管理地址"]).map(js_string).unwrap_or_default().trim().to_string()),
    );
    out.insert("username".to_string(), json!(first_defined_string(item, &["username", "user", "用户名"])));
    out.insert("password".to_string(), json!(first_defined_string(item, &["password", "密码"])));
    out.insert("group".to_string(), json!(group_str));
    out.insert("cluster".to_string(), json!(group_str));
    out.insert("clusterId".to_string(), json!(""));
    out.insert("serverAddr".to_string(), json!(first_defined_string(item, &["serverAddr", "服务端地址"])));
    out.insert("serverPort".to_string(), server_port);
    out.insert(
        "clientId".to_string(),
        json!(first_non_nullish(item, &["clientId", "clientID"]).map(js_string).unwrap_or_default().trim().to_string()),
    );
    out.insert("upstreamNodeId".to_string(), upstream_node_id);
    out.insert("tags".to_string(), json!(parse_tags(tags_raw)));
    out.insert("tlsSkipVerify".to_string(), json!(tls_skip_verify));
    out.insert("timeoutMs".to_string(), timeout_ms);
    out.insert("sshEnabled".to_string(), json!(ssh_enabled));
    out.insert("sshHost".to_string(), json!(str_or_empty(item.get("sshHost")).trim().to_string()));
    out.insert("sshPort".to_string(), ssh_port);
    out.insert("sshUser".to_string(), json!(str_or_empty(item.get("sshUser")).trim().to_string()));
    if truthy_opt(item.get("sshPassword")) {
        out.insert("sshPassword".to_string(), json!(js_string(item.get("sshPassword").unwrap())));
    }
    if truthy_opt(item.get("sshPrivateKey")) {
        out.insert("sshPrivateKey".to_string(), json!(js_string(item.get("sshPrivateKey").unwrap())));
    }
    out.insert("configPath".to_string(), json!(str_or_empty(item.get("configPath")).trim().to_string()));
    out.insert("serviceName".to_string(), json!(str_or_empty(item.get("serviceName")).trim().to_string()));
    out
}

/// RFC-style CSV parser ported from `src/components/nodes/BatchImportModal.tsx` (`parseCsvText`).
/// Handles UTF-8 BOM, quoted fields with `""` escapes, CRLF/LF, and skips blank rows.
pub fn parse_csv_text(text: &str) -> Result<Vec<Value>, String> {
    let src = text.strip_prefix('\u{feff}').unwrap_or(text);
    let chars: Vec<char> = src.chars().collect();
    let mut matrix: Vec<(Vec<String>, usize)> = Vec::new();
    let mut cur: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut in_quotes = false;
    let mut line = 1usize;
    let mut row_start_line = 1usize;

    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if in_quotes {
            if ch == '"' {
                if i + 1 < chars.len() && chars[i + 1] == '"' {
                    field.push('"');
                    i += 1;
                } else {
                    in_quotes = false;
                }
            } else {
                if ch == '\n' {
                    line += 1;
                }
                field.push(ch);
            }
        } else if ch == '"' {
            in_quotes = true;
        } else if ch == ',' {
            cur.push(std::mem::take(&mut field));
        } else if ch == '\n' || ch == '\r' {
            if ch == '\r' && i + 1 < chars.len() && chars[i + 1] == '\n' {
                i += 1;
            }
            cur.push(std::mem::take(&mut field));
            if cur.iter().any(|c| !c.trim().is_empty()) {
                matrix.push((cur.clone(), row_start_line));
            }
            cur.clear();
            line += 1;
            row_start_line = line;
        } else {
            field.push(ch);
        }
        i += 1;
    }
    if in_quotes {
        return Err(format!("第 {row_start_line} 行存在未闭合的双引号字段"));
    }
    cur.push(field);
    if cur.iter().any(|c| !c.trim().is_empty()) {
        matrix.push((cur, row_start_line));
    }

    let mut out = Vec::new();
    if matrix.is_empty() {
        return Ok(out);
    }
    let headers: Vec<String> = matrix[0].0.iter().map(|h| h.trim().to_string()).collect();
    for (cells, row_line) in matrix.iter().skip(1) {
        let mut obj = Map::new();
        obj.insert("__line".to_string(), json!(row_line));
        for (idx, h) in headers.iter().enumerate() {
            if !h.is_empty() {
                let cell = cells.get(idx).cloned().unwrap_or_default().trim().to_string();
                obj.insert(h.clone(), json!(cell));
            }
        }
        out.push(Value::Object(obj));
    }
    Ok(out)
}

struct ProbeJob {
    index: usize,
    node_id: String,
    was_new: bool,
    name: String,
}

async fn import_template(
    _core: Arc<RuntimeCore>,
    _ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let mut format = qstr(req.query.get("format")).to_lowercase();
    if format.is_empty() {
        format = "csv".to_string();
    }
    if format == "json" {
        let mut s1 = Map::new();
        s1.insert("kind".to_string(), json!("frps"));
        s1.insert("name".to_string(), json!("hk-frps-01"));
        s1.insert("endpoint".to_string(), json!("http://203.0.113.10:7500"));
        s1.insert("username".to_string(), json!("admin"));
        s1.insert("password".to_string(), json!("your-dashboard-password"));
        s1.insert("group".to_string(), json!("海外加速"));
        s1.insert("tags".to_string(), json!(["海外", "骨干"]));

        let mut s2 = Map::new();
        s2.insert("kind".to_string(), json!("frpc"));
        s2.insert("name".to_string(), json!("shop-sh-01"));
        s2.insert("endpoint".to_string(), json!("http://10.1.1.11:7400"));
        s2.insert("username".to_string(), json!("admin"));
        s2.insert("password".to_string(), json!("your-admin-password"));
        s2.insert("serverAddr".to_string(), json!("hk-frps.example.com"));
        s2.insert("serverPort".to_string(), json!(7000));
        s2.insert("clientId".to_string(), json!("shop-sh-01"));
        s2.insert("tags".to_string(), json!(["门店"]));

        let text = serde_json::to_string_pretty(&Value::Array(vec![
            Value::Object(s1),
            Value::Object(s2),
        ]))?;
        return Ok(ApiResponse::text(
            200,
            "application/json; charset=utf-8",
            Some("frpcluster-nodes-template.json"),
            text,
        ));
    }

    let header = "kind,name,endpoint,username,password,group,serverAddr,serverPort,clientId,tags,tlsSkipVerify,sshHost,sshPort,sshUser,sshPassword,configPath,serviceName";
    let rows = [
        "frps,hk-frps-01,http://203.0.113.10:7500,admin,pass123,海外加速,,,,\"海外,骨干\",false,,,,,",
        "frpc,hk-edge-01,http://10.1.1.11:7400,admin,pass123,,hk-frps.example.com,7000,edge-01,\"门店,业务\",false,,,,,",
    ];
    let text = format!("\u{feff}{}", [header, rows[0], rows[1]].join("\r\n"));
    Ok(ApiResponse::text(
        200,
        "text/csv; charset=utf-8",
        Some("frpcluster-nodes-template.csv"),
        text,
    ))
}

async fn import_nodes(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let body = crate::jsutil::body_obj(&req.body);

    let raw_items: Vec<Value> = if let Some(Value::Array(arr)) = body.get("items") {
        arr.clone()
    } else {
        let csv_str = body
            .get("csv")
            .and_then(Value::as_str)
            .or_else(|| body.get("csvText").and_then(Value::as_str));
        match csv_str {
            Some(text) => parse_csv_text(text).map_err(CoreError::bad_request)?,
            None => Vec::new(),
        }
    };

    if raw_items.is_empty() {
        return Err(CoreError::bad_request("导入列表 items 不能为空"));
    }
    if raw_items.len() > 200 {
        return Err(CoreError::bad_request("单次批量导入最多 200 条记录"));
    }

    let auto_probe = truthy_opt(body.get("autoProbe"));
    let skip_unreachable = truthy_opt(body.get("skipUnreachable"));
    let upsert = !matches!(body.get("upsert"), Some(Value::Bool(false)));
    let default_cluster = {
        let mut found = String::new();
        for k in ["defaultGroup", "defaultCluster", "defaultGroupId", "group", "cluster"] {
            if let Some(v) = body.get(k).filter(|v| js_truthy(v)) {
                found = js_string(v);
                break;
            }
        }
        found.trim().to_string()
    };

    let sec = core.security.clone();
    let raw_count = raw_items.len();
    let (mut results, probe_queue) = core
        .db
        .run(move |conn| {
            let mut results: Vec<Value> = Vec::with_capacity(raw_count);
            let mut probe_queue: Vec<ProbeJob> = Vec::new();

            for (i, raw_item) in raw_items.iter().enumerate() {
                let empty = Map::new();
                let item_map = raw_item.as_object().unwrap_or(&empty);
                let mapped = map_aliases(item_map, &default_cluster);
                let mapped_name = str_or_empty(mapped.get("name"));
                let kind_s = str_or_empty(mapped.get("kind"));

                let step: CoreResult<(String, bool, &'static str)> = (|| {
                    if kind_s != "frps" && kind_s != "frpc" {
                        return Err(CoreError::bad_request("kind 必须为 frps 或 frpc"));
                    }
                    if mapped_name.is_empty() {
                        return Err(CoreError::bad_request("缺少节点名称 name"));
                    }
                    let endpoint_in = str_or_empty(mapped.get("endpoint"));
                    if endpoint_in.is_empty() {
                        return Err(CoreError::bad_request("缺少管理地址 endpoint"));
                    }
                    let endpoint = safe_endpoint_or_400(&endpoint_in)?;
                    let cluster_id = resolve_cluster_for_node(conn, &mapped, true, None)?;

                    let mut existing = None;
                    if upsert {
                        existing = get_one(
                            conn,
                            "SELECT * FROM nodes WHERE endpoint = ?1 AND kind = ?2",
                            &[json!(endpoint), json!(kind_s)],
                        )?;
                        if existing.is_none() {
                            existing = get_one(
                                conn,
                                "SELECT * FROM nodes WHERE cluster_id = ?1 AND name = ?2",
                                &[json!(cluster_id), json!(mapped_name)],
                            )?;
                        }
                    }

                    if let Some(existing_row) = existing {
                        let existing_id = str_or_empty(existing_row.get("id"));
                        let mut upd_input = mapped.clone();
                        upd_input.insert("clusterId".to_string(), json!(cluster_id));

                        let pw_keep = match item_map.get("password") {
                            Some(v) if v.as_str() != Some("") => Some(v.clone()),
                            _ => None,
                        };
                        match pw_keep {
                            Some(v) => {
                                upd_input.insert("password".to_string(), v);
                            }
                            None => {
                                upd_input.remove("password");
                            }
                        }
                        if truthy_opt(item_map.get("sshPassword")) {
                            upd_input.insert(
                                "sshPassword".to_string(),
                                item_map.get("sshPassword").cloned().unwrap_or(Value::Null),
                            );
                        } else {
                            upd_input.remove("sshPassword");
                        }
                        if truthy_opt(item_map.get("sshPrivateKey")) {
                            upd_input.insert(
                                "sshPrivateKey".to_string(),
                                item_map.get("sshPrivateKey").cloned().unwrap_or(Value::Null),
                            );
                        } else {
                            upd_input.remove("sshPrivateKey");
                        }

                        update_node_record(conn, &existing_row, &upd_input, &sec)?;
                        let st = get_node_state_row(conn, &existing_id)?;
                        if st.is_none() {
                            upsert_node_state(
                                conn,
                                &existing_id,
                                &json!({
                                    "status": "unknown",
                                    "capabilities": default_capabilities(&kind_s, truthy_opt(mapped.get("sshEnabled"))),
                                }),
                            )?;
                        }
                        Ok((existing_id, false, "updated"))
                    } else {
                        let mut ins_input = mapped.clone();
                        ins_input.insert("clusterId".to_string(), json!(cluster_id.clone()));
                        let created = insert_node_record(
                            conn,
                            &ins_input,
                            &NodeRecordOptions {
                                allow_auto_cluster: false,
                                fallback_cluster_id: Some(cluster_id),
                            },
                            &sec,
                        )?;
                        Ok((created.id, true, "created"))
                    }
                })();

                match step {
                    Ok((node_id, was_new, status)) => {
                        results.push(json!({
                            "index": i,
                            "name": mapped_name,
                            "status": status,
                            "nodeId": node_id,
                        }));
                        probe_queue.push(ProbeJob {
                            index: i,
                            node_id,
                            was_new,
                            name: mapped_name,
                        });
                    }
                    Err(err) => {
                        let name_field = if mapped_name.is_empty() {
                            format!("第 {} 行", i + 1)
                        } else {
                            mapped_name
                        };
                        results.push(json!({
                            "index": i,
                            "name": name_field,
                            "status": "failed",
                            "error": err.message,
                        }));
                    }
                }
            }

            Ok((results, probe_queue))
        })
        .await?;

    if auto_probe && !probe_queue.is_empty() {
        if let Some(trigger) = core.node_probe_trigger() {
            struct ProbeOutcome {
                index: usize,
                node_id: String,
                was_new: bool,
                name: String,
                ok: bool,
                latency: Option<Value>,
                msg: String,
            }

            let outcomes: Vec<ProbeOutcome> = futures::stream::iter(
                probe_queue.into_iter().map(|job| {
                    let trigger = trigger.clone();
                    async move {
                        match trigger.refresh_node(&job.node_id, false).await {
                            Ok(v) => {
                                let ok = truthy_opt(v.get("ok"));
                                let msg = if truthy_opt(v.get("message")) {
                                    js_string(v.get("message").unwrap())
                                } else if let Some(err_v) = v.get("node").and_then(|n| n.get("error")).filter(|e| js_truthy(e)) {
                                    js_string(err_v)
                                } else if truthy_opt(v.get("error")) {
                                    js_string(v.get("error").unwrap())
                                } else {
                                    "连接测试未通过".to_string()
                                };
                                let node_lat = v.get("node").and_then(|n| n.get("latencyMs"));
                                let latency = node_lat
                                    .filter(|l| !l.is_null())
                                    .cloned()
                                    .or_else(|| v.get("latencyMs").filter(|l| !l.is_null()).cloned());
                                ProbeOutcome {
                                    index: job.index,
                                    node_id: job.node_id,
                                    was_new: job.was_new,
                                    name: job.name,
                                    ok,
                                    latency,
                                    msg,
                                }
                            }
                            Err(err) => ProbeOutcome {
                                index: job.index,
                                node_id: job.node_id,
                                was_new: job.was_new,
                                name: job.name,
                                ok: false,
                                latency: None,
                                msg: err.message,
                            },
                        }
                    }
                }),
            )
            .buffer_unordered(5)
            .collect()
            .await;

            let to_delete: Vec<String> = outcomes
                .iter()
                .filter(|o| !o.ok && skip_unreachable && o.was_new)
                .map(|o| o.node_id.clone())
                .collect();
            if !to_delete.is_empty() {
                core.db
                    .run(move |conn| {
                        let tx = conn.transaction()?;
                        for id in &to_delete {
                            run_sql(&tx, "DELETE FROM nodes WHERE id = ?1", &[json!(id)])?;
                        }
                        tx.commit()?;
                        Ok(())
                    })
                    .await?;
            }

            for o in outcomes {
                if o.ok {
                    if let Some(lat) = o.latency {
                        if let Some(obj) = results.get_mut(o.index).and_then(Value::as_object_mut) {
                            obj.insert("latencyMs".to_string(), lat);
                        }
                    }
                } else if skip_unreachable && o.was_new {
                    results[o.index] = json!({
                        "index": o.index,
                        "name": o.name,
                        "status": "failed",
                        "error": format!("连接测试未通过，已跳过：{}", o.msg),
                    });
                } else {
                    let is_created = results
                        .get(o.index)
                        .and_then(|r| r.get("status"))
                        .and_then(Value::as_str)
                        == Some("created");
                    if is_created {
                        if let Some(obj) = results.get_mut(o.index).and_then(Value::as_object_mut) {
                            obj.insert(
                                "error".to_string(),
                                json!(format!("节点已保存，但当前不可达：{}", o.msg)),
                            );
                        }
                    }
                }
            }
        }
    }

    let total = results.len();
    let created = results
        .iter()
        .filter(|r| r.get("status").and_then(Value::as_str) == Some("created"))
        .count();
    let updated = results
        .iter()
        .filter(|r| r.get("status").and_then(Value::as_str) == Some("updated"))
        .count();
    let failed = results
        .iter()
        .filter(|r| r.get("status").and_then(Value::as_str) == Some("failed"))
        .count();

    let uid = ctx.user.as_ref().map(|u| u.id.clone());
    let uname = ctx.username();
    let audit_status = if failed > 0 { "info" } else { "success" };
    let audit_detail = format!(
        "新增 {created}，更新 {updated}，失败 {failed}{}",
        if auto_probe { "（已自动探测）" } else { "" }
    );
    core.db
        .run(move |conn| {
            let mut entry = json!({
                "username": uname,
                "action": "node.import",
                "resourceType": "node",
                "targetName": format!("批量导入 {total} 条"),
                "status": audit_status,
                "detail": audit_detail,
                "ip": LOCAL_IP,
            });
            if let Some(uid) = uid {
                entry["userId"] = json!(uid);
            }
            write_audit(conn, &entry)?;
            Ok(())
        })
        .await?;

    core.broadcast("nodes");
    core.broadcast("overview");

    Ok(ApiResponse::ok(json!({
        "total": total,
        "created": created,
        "updated": updated,
        "failed": failed,
        "results": results,
    })))
}

pub fn routes() -> Vec<(&'static str, &'static str, crate::api::HandlerFn)> {
    vec![
        ("GET", "/nodes/import/template", boxed_handler(import_template)),
        ("POST", "/nodes/import", boxed_handler(import_nodes)),
    ]
}
