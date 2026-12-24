use crate::api::{boxed_handler, ApiRequest, ApiResponse, RequestContext};
use crate::db::rows::{get_cluster_dto, is_default_cluster_row, list_clusters_dto};
use crate::db::{ensure_default_cluster, get_one, run_sql};
use crate::error::{CoreError, CoreResult};
use crate::jsutil::{js_string, json_stringify_compact, now_iso, parse_tags, qstr, str_or_empty, utf16_prefix, uuid};
use crate::model::DEFAULT_CLUSTER_NAME;
use crate::runtime::RuntimeCore;
use rusqlite::Connection;
use serde_json::{json, Map, Value};
use std::sync::Arc;

pub(crate) const PALETTE: [&str; 6] = ["#35d6c1", "#62a8ff", "#ffb454", "#9d8cff", "#4ade80", "#f472b6"];
const LOCAL_IP: &str = "local";

pub(crate) fn is_hex_color(s: &str) -> bool {
    s.len() == 7 && s.starts_with('#') && s.as_bytes()[1..].iter().all(|b| b.is_ascii_hexdigit())
}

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

fn write_audit_entry(
    conn: &Connection,
    ctx: &RequestContext,
    action: &str,
    resource_type: &str,
    resource_id: &str,
    target_name: &Value,
) -> CoreResult<()> {
    let user_id = ctx.user.as_ref().map(|u| u.id.clone());
    let username = ctx.username();
    let mut entry = json!({
        "username": username,
        "action": action,
        "resourceType": resource_type,
        "resourceId": resource_id,
        "targetName": target_name,
        "ip": LOCAL_IP,
    });
    if let Some(uid) = user_id {
        if let Some(obj) = entry.as_object_mut() {
            obj.insert("userId".to_string(), json!(uid));
        }
    }
    crate::db::rows::write_audit(conn, &entry)?;
    Ok(())
}

pub fn create_group_by_name(conn: &Connection, raw_name: &str) -> CoreResult<String> {
    let name = utf16_prefix(raw_name.trim(), 80);
    let count = crate::db::rows::count_row(conn, "SELECT COUNT(*) AS c FROM clusters", &[])?;
    let idx = (count.max(0) as usize) % PALETTE.len();
    let color = PALETTE[idx];
    let id = uuid();
    let insert_res = run_sql(
        conn,
        "INSERT INTO clusters (id, name, code, environment, region, description, color, tags_json, is_demo, created_at)
         VALUES (?1, ?2, '', '', '', '', ?3, '[]', 0, ?4)",
        &[json!(id), json!(name), json!(color), json!(now_iso())],
    );
    match insert_res {
        Ok(_) => Ok(id),
        Err(err) => {
            if err.message.to_uppercase().contains("UNIQUE") {
                if let Some(existing) = get_one(conn, "SELECT id FROM clusters WHERE name = ?1", &[json!(name)])? {
                    if let Some(eid) = existing.get("id").and_then(|v| v.as_str()) {
                        return Ok(eid.to_string());
                    }
                }
            }
            Err(err)
        }
    }
}

pub fn resolve_cluster_for_node(
    conn: &Connection,
    body: &Map<String, Value>,
    allow_create_by_name: bool,
    fallback_cluster_id: Option<&str>,
) -> CoreResult<String> {
    let default_id = ensure_default_cluster(conn)?;

    let group_id_raw = match body.get("groupId") {
        None | Some(Value::Null) => String::new(),
        Some(v) => js_string(v),
    };
    let gid_trimmed = group_id_raw.trim().to_string();
    let cid_trimmed = str_or_empty(body.get("clusterId")).trim().to_string();
    let explicit_id = if !gid_trimmed.is_empty() { gid_trimmed } else { cid_trimmed };

    let group_text_raw = first_non_nullish(
        body,
        &["group", "groupName", "分组", "cluster", "clusterName", "集群"],
    )
    .map(js_string)
    .unwrap_or_default();
    let group_text = group_text_raw.trim().to_string();

    if !explicit_id.is_empty() {
        let found = get_one(
            conn,
            "SELECT id FROM clusters WHERE id = ?1 OR name = ?2",
            &[json!(explicit_id), json!(explicit_id)],
        )?;
        if let Some(row) = found {
            if let Some(id) = row.get("id").and_then(|v| v.as_str()) {
                return Ok(id.to_string());
            }
        }
        if !allow_create_by_name {
            return Err(CoreError::bad_request(format!("所属分组不存在：{explicit_id}")));
        }
        return create_group_by_name(conn, &explicit_id);
    }

    let fallback_trimmed = fallback_cluster_id.unwrap_or("").trim().to_string();
    let lookup = if !group_text.is_empty() { group_text.clone() } else { fallback_trimmed };
    if lookup.is_empty() {
        return Ok(default_id);
    }

    let existing = get_one(
        conn,
        "SELECT id FROM clusters WHERE id = ?1 OR name = ?2",
        &[json!(lookup), json!(lookup)],
    )?;
    if let Some(row) = existing {
        if let Some(id) = row.get("id").and_then(|v| v.as_str()) {
            return Ok(id.to_string());
        }
    }
    if !allow_create_by_name {
        if group_text.is_empty() {
            return Ok(default_id);
        }
        return Err(CoreError::bad_request(format!("所属分组不存在：{lookup}")));
    }
    create_group_by_name(conn, &lookup)
}

async fn list_clusters(
    core: Arc<RuntimeCore>,
    _ctx: RequestContext,
    _req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let dtos = core.db.run(move |conn| list_clusters_dto(conn)).await?;
    Ok(ApiResponse::ok(serde_json::to_value(dtos)?))
}

async fn create_cluster(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let body = crate::jsutil::body_obj(&req.body);
    let dto = core
        .db
        .run(move |conn| {
            let tx = conn.transaction()?;
            let name = str_or_empty(body.get("name")).trim().to_string();
            if name.is_empty() {
                return Err(CoreError::bad_request("分组名称不能为空"));
            }
            let exists = get_one(&tx, "SELECT id FROM clusters WHERE name = ?1", &[json!(name)])?;
            if exists.is_some() {
                if name == DEFAULT_CLUSTER_NAME {
                    return Err(CoreError::conflict("默认资源池已内置，无需重复创建"));
                }
                return Err(CoreError::conflict("同名分组已存在"));
            }
            let id = uuid();
            let count = crate::db::rows::count_row(&tx, "SELECT COUNT(*) AS c FROM clusters", &[])?;
            let color_raw = str_or_empty(body.get("color"));
            let color = if is_hex_color(&color_raw) {
                color_raw
            } else {
                PALETTE[(count.max(0) as usize) % PALETTE.len()].to_string()
            };
            let tags_json = json_stringify_compact(&json!(parse_tags(body.get("tags"))));
            let desc = str_or_empty(body.get("description"));
            run_sql(
                &tx,
                "INSERT INTO clusters (id, name, code, environment, region, description, color, tags_json, is_demo, created_at)
                 VALUES (?1, ?2, '', '', '', ?3, ?4, ?5, 0, ?6)",
                &[
                    json!(id),
                    json!(utf16_prefix(&name, 80)),
                    json!(desc),
                    json!(color),
                    json!(tags_json),
                    json!(now_iso()),
                ],
            )?;
            write_audit_entry(&tx, &ctx, "cluster.create", "cluster", &id, &json!(name))?;
            let dto = get_cluster_dto(&tx, &id)?;
            tx.commit()?;
            dto.ok_or_else(|| CoreError::internal("分组创建后读取失败"))
        })
        .await?;
    Ok(ApiResponse::ok(serde_json::to_value(dto)?))
}

async fn update_cluster(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let body = crate::jsutil::body_obj(&req.body);
    let dto = core
        .db
        .run(move |conn| {
            let tx = conn.transaction()?;
            let existing = get_one(&tx, "SELECT * FROM clusters WHERE id = ?1", &[json!(id)])?
                .ok_or_else(|| CoreError::not_found("分组不存在"))?;
            let is_default = is_default_cluster_row(&existing);
            let name = match body.get("name") {
                Some(v) => js_string(v).trim().to_string(),
                None => str_or_empty(existing.get("name")),
            };
            if name.is_empty() {
                return Err(CoreError::bad_request("分组名称不能为空"));
            }
            if is_default && name != DEFAULT_CLUSTER_NAME {
                return Err(CoreError::bad_request("默认资源池名称不可修改"));
            }
            if !is_default && name == DEFAULT_CLUSTER_NAME {
                return Err(CoreError::conflict("默认资源池为系统内置分组，请使用其他名称"));
            }

            let description = match body.get("description") {
                Some(v) => js_string(v),
                None => str_or_empty(existing.get("description")),
            };
            let color = match body.get("color") {
                Some(v) => {
                    let cs = js_string(v);
                    if is_hex_color(&cs) {
                        cs
                    } else {
                        str_or_empty(existing.get("color"))
                    }
                }
                None => str_or_empty(existing.get("color")),
            };
            let tags_json = match body.get("tags") {
                Some(v) => json_stringify_compact(&json!(parse_tags(Some(v)))),
                None => str_or_empty(existing.get("tags_json")),
            };
            let existing_id = str_or_empty(existing.get("id"));
            let upd = run_sql(
                &tx,
                "UPDATE clusters SET name = ?1, description = ?2, color = ?3, tags_json = ?4 WHERE id = ?5",
                &[
                    json!(utf16_prefix(&name, 80)),
                    json!(description),
                    json!(color),
                    json!(tags_json),
                    json!(existing_id),
                ],
            );
            if let Err(err) = upd {
                if err.message.to_uppercase().contains("UNIQUE") {
                    return Err(CoreError::conflict("同名分组已存在"));
                }
                return Err(err);
            }
            write_audit_entry(&tx, &ctx, "cluster.update", "cluster", &existing_id, &json!(name))?;
            let dto = get_cluster_dto(&tx, &existing_id)?;
            tx.commit()?;
            dto.ok_or_else(|| CoreError::internal("分组更新后读取失败"))
        })
        .await?;
    Ok(ApiResponse::ok(serde_json::to_value(dto)?))
}

async fn delete_cluster(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let move_to_default = {
        let m = qstr(req.query.get("moveToDefault")).to_lowercase() == "true";
        let f = qstr(req.query.get("force")).to_lowercase() == "true";
        m || f
    };
    core.db
        .run(move |conn| {
            let tx = conn.transaction()?;
            let existing = get_one(&tx, "SELECT * FROM clusters WHERE id = ?1", &[json!(id)])?
                .ok_or_else(|| CoreError::not_found("分组不存在"))?;
            if is_default_cluster_row(&existing) {
                return Err(CoreError::bad_request("默认资源池为内置资源池，不可删除"));
            }
            let existing_id = str_or_empty(existing.get("id"));
            let node_count = crate::db::rows::count_row(
                &tx,
                "SELECT COUNT(*) AS c FROM nodes WHERE cluster_id = ?1",
                &[json!(existing_id)],
            )?;
            if node_count > 0 && !move_to_default {
                return Err(CoreError::conflict(format!(
                    "分组内仍有 {node_count} 个节点，请先迁移节点；如需解散分组并将节点归入默认资源池，请使用 moveToDefault=true"
                )));
            }
            if node_count > 0 {
                let def_id = ensure_default_cluster(&tx)?;
                run_sql(
                    &tx,
                    "UPDATE nodes SET cluster_id = ?1, updated_at = ?2 WHERE cluster_id = ?3",
                    &[json!(def_id), json!(now_iso()), json!(existing_id)],
                )?;
            }
            run_sql(&tx, "DELETE FROM clusters WHERE id = ?1", &[json!(existing_id)])?;
            let target_name = existing.get("name").cloned().unwrap_or(Value::Null);
            write_audit_entry(&tx, &ctx, "cluster.delete", "cluster", &existing_id, &target_name)?;
            tx.commit()?;
            Ok(())
        })
        .await?;
    core.broadcast("nodes");
    core.broadcast("overview");
    Ok(ApiResponse::ok(json!({ "ok": true })))
}

pub fn routes() -> Vec<(&'static str, &'static str, crate::api::HandlerFn)> {
    vec![
        ("GET", "/clusters", boxed_handler(list_clusters)),
        ("POST", "/clusters", boxed_handler(create_cluster)),
        ("PATCH", "/clusters/:id", boxed_handler(update_cluster)),
        ("DELETE", "/clusters/:id", boxed_handler(delete_cluster)),
    ]
}
