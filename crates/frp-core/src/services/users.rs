use crate::api::{ApiRequest, ApiResponse, RequestContext};
use crate::db::rows::{row_to_user_dto, write_audit};
use crate::db::{all_sql, get_one, run_sql};
use crate::error::{CoreError, CoreResult};
use crate::jsutil::{body_obj, js_round, js_string, js_to_number, now_iso, str_or_empty, uuid};
use crate::runtime::RuntimeCore;
use crate::security::hash_password;
use regex::Regex;
use serde_json::{json, Value};
use std::sync::{Arc, LazyLock};

static USERNAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9_.-]{3,40}$").expect("valid regex"));
const VALID_ROLES: [&str; 3] = ["admin", "operator", "viewer"];
const LOCAL_IP: &str = "local";

pub async fn list_users(core: Arc<RuntimeCore>, _ctx: RequestContext, _req: ApiRequest) -> CoreResult<ApiResponse> {
    let rows = core
        .db
        .run(|conn| all_sql(conn, "SELECT * FROM users ORDER BY created_at ASC, rowid ASC", &[]))
        .await?;
    let list: Vec<_> = rows.iter().map(row_to_user_dto).collect();
    Ok(ApiResponse::ok(serde_json::to_value(list)?))
}

pub async fn create_user(core: Arc<RuntimeCore>, ctx: RequestContext, req: ApiRequest) -> CoreResult<ApiResponse> {
    let body = body_obj(&req.body);
    let username = str_or_empty(body.get("username")).trim().to_string();
    let password = str_or_empty(body.get("password"));
    let role = match body.get("role") {
        Some(v) if crate::jsutil::js_truthy(v) => js_string(v),
        _ => "viewer".to_string(),
    };
    if !USERNAME_RE.is_match(&username) {
        return Err(CoreError::bad_request("用户名需为 3-40 位字母、数字、下划线、点或短横线"));
    }
    if password.encode_utf16().count() < 8 {
        return Err(CoreError::bad_request("初始密码长度至少 8 位"));
    }
    if !VALID_ROLES.contains(&role.as_str()) {
        return Err(CoreError::bad_request("角色必须为 admin / operator / viewer"));
    }

    let display_raw = str_or_empty(body.get("displayName")).trim().to_string();
    let display_name = if display_raw.is_empty() { username.clone() } else { display_raw };

    let hash_pw = password.clone();
    let hash = tokio::task::spawn_blocking(move || hash_password(&hash_pw))
        .await
        .map_err(|e| CoreError::internal(e.to_string()))?;

    let id = uuid();
    let id2 = id.clone();
    let actor_id = ctx.user()?.id.clone();
    let actor_name = ctx.username();
    let row = core
        .db
        .run(move |conn| {
            if get_one(conn, "SELECT id FROM users WHERE username = ?1", &[json!(username)])?.is_some() {
                return Err(CoreError::conflict("用户名已存在"));
            }
            run_sql(
                conn,
                "INSERT INTO users (id, username, password_hash, display_name, role, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                &[json!(id), json!(username), json!(hash), json!(display_name), json!(role), json!(now_iso())],
            )?;
            write_audit(
                conn,
                &json!({
                    "userId": actor_id,
                    "username": actor_name,
                    "action": "user.create",
                    "resourceType": "user",
                    "resourceId": id,
                    "targetName": username,
                    "detail": format!("创建用户，角色 {role}"),
                    "ip": LOCAL_IP
                }),
            )?;
            Ok(get_one(conn, "SELECT * FROM users WHERE id = ?1", &[json!(id2)])?.unwrap())
        })
        .await?;
    Ok(ApiResponse::ok(serde_json::to_value(row_to_user_dto(&row))?))
}

pub async fn update_user(core: Arc<RuntimeCore>, ctx: RequestContext, req: ApiRequest) -> CoreResult<ApiResponse> {
    let target_id = ctx.param("id").to_string();
    let body = body_obj(&req.body);
    let actor_id = ctx.user()?.id.clone();
    let actor_name = ctx.username();

    let existing = core
        .db
        .run(move |conn| get_one(conn, "SELECT * FROM users WHERE id = ?1", &[json!(target_id)]))
        .await?
        .ok_or_else(|| CoreError::not_found("用户不存在"))?;

    let mut role = existing.get("role").map(str_or_empty).unwrap_or_default();
    if let Some(rv) = body.get("role") {
        let rv_str = rv.as_str().unwrap_or("");
        if !VALID_ROLES.contains(&rv_str) {
            return Err(CoreError::bad_request("角色必须为 admin / operator / viewer"));
        }
        role = rv_str.to_string();
    }

    let old_role = existing.get("role").map(str_or_empty).unwrap_or_default();
    if old_role == "admin" && role != "admin" {
        let role_check = role.clone();
        let admins = core
            .db
            .run(|conn| {
                let row = get_one(conn, "SELECT COUNT(*) AS c FROM users WHERE role = 'admin'", &[])?;
                Ok(row
                    .and_then(|r| r.get("c").cloned())
                    .map(|v| js_to_number(&v) as i64)
                    .unwrap_or(0))
            })
            .await?;
        let _ = role_check;
        if admins <= 1 {
            return Err(CoreError::bad_request("系统至少需要保留一个管理员账号"));
        }
    }

    let old_display = existing.get("display_name").map(str_or_empty).unwrap_or_default();
    let display_name = match body.get("displayName") {
        Some(v) => {
            let s = js_string(v).trim().to_string();
            if s.is_empty() { old_display } else { s }
        }
        None => old_display,
    };

    let existing_hash = existing.get("password_hash").map(str_or_empty).unwrap_or_default();
    let mut new_hash = existing_hash;
    let mut password_changed = false;
    if let Some(pv) = body.get("password") {
        if *pv != Value::String(String::new()) {
            let pwd = js_string(pv);
            if pwd.encode_utf16().count() < 8 {
                return Err(CoreError::bad_request("密码长度至少 8 位"));
            }
            new_hash = tokio::task::spawn_blocking(move || hash_password(&pwd))
                .await
                .map_err(|e| CoreError::internal(e.to_string()))?;
            password_changed = true;
        }
    }

    let row_id = existing.get("id").map(str_or_empty).unwrap_or_default();
    let row_username = existing.get("username").map(str_or_empty).unwrap_or_default();
    let target_username = row_username.clone();
    let row = core
        .db
        .run(move |conn| {
            run_sql(
                conn,
                "UPDATE users SET role = ?1, display_name = ?2, password_hash = ?3 WHERE id = ?4",
                &[json!(role), json!(display_name), json!(new_hash), json!(row_id)],
            )?;
            write_audit(
                conn,
                &json!({
                    "userId": actor_id,
                    "username": actor_name,
                    "action": "user.update",
                    "resourceType": "user",
                    "resourceId": row_id,
                    "targetName": row_username,
                    "detail": format!("更新用户资料/角色（{role}）"),
                    "ip": LOCAL_IP
                }),
            )?;
            Ok(get_one(conn, "SELECT * FROM users WHERE id = ?1", &[json!(row_id)])?.unwrap())
        })
        .await?;
    if password_changed {
        core.clear_initial_admin_credential(&target_username);
    }
    Ok(ApiResponse::ok(serde_json::to_value(row_to_user_dto(&row))?))
}

pub async fn list_audit(core: Arc<RuntimeCore>, _ctx: RequestContext, req: ApiRequest) -> CoreResult<ApiResponse> {
    let q = |k: &str| crate::jsutil::qstr(req.query.get(k));
    let limit_raw = js_to_number(&Value::String(q("limit").if_empty_then("50")));
    let limit = (js_round(if limit_raw.is_finite() && limit_raw != 0.0 { limit_raw } else { 50.0 }) as i64).clamp(1, 1000);
    let offset_raw = js_to_number(&Value::String(q("offset").if_empty_then("0")));
    let offset = (js_round(if offset_raw.is_finite() && offset_raw != 0.0 { offset_raw } else { 0.0 }) as i64).max(0);
    let status = q("status");
    let action = q("action");
    let search = q("q");

    let mut wheres: Vec<String> = Vec::new();
    let mut args: Vec<Value> = Vec::new();
    if !status.is_empty() {
        wheres.push("status = ?".to_string());
        args.push(json!(status));
    }
    if !action.is_empty() {
        wheres.push("action LIKE ?".to_string());
        args.push(json!(format!("%{action}%")));
    }
    if !search.is_empty() {
        wheres.push("(detail LIKE ? OR target_name LIKE ? OR username LIKE ? OR action LIKE ?)".to_string());
        let like = format!("%{search}%");
        for _ in 0..4 {
            args.push(json!(like));
        }
    }
    let cond = if wheres.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", wheres.join(" AND "))
    };
    let mut page_args = args.clone();
    page_args.push(json!(limit));
    page_args.push(json!(offset));

    let (total, items) = core
        .db
        .run(move |conn| {
            let cnt_row = get_one(conn, &format!("SELECT COUNT(*) AS c FROM audit_logs {cond}"), &args)?;
            let total = cnt_row
                .and_then(|r| r.get("c").cloned())
                .map(|v| js_to_number(&v) as i64)
                .unwrap_or(0);
            let rows = all_sql(
                conn,
                &format!("SELECT * FROM audit_logs {cond} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?"),
                &page_args,
            )?;
            let list: Vec<_> = rows.iter().map(crate::db::rows::row_to_audit_dto).collect();
            Ok((total, serde_json::to_value(list)?))
        })
        .await?;
    Ok(ApiResponse::ok(json!({ "items": items, "total": total })))
}

pub fn routes() -> Vec<(&'static str, &'static str, crate::api::HandlerFn)> {
    use crate::api::boxed_handler;
    vec![
        ("GET", "/users", boxed_handler(list_users)),
        ("POST", "/users", boxed_handler(create_user)),
        ("PATCH", "/users/:id", boxed_handler(update_user)),
    ]
}

trait EmptyFallback {
    fn if_empty_then(self, fallback: &str) -> String;
}
impl EmptyFallback for String {
    fn if_empty_then(self, fallback: &str) -> String {
        if self.is_empty() { fallback.to_string() } else { self }
    }
}
