use crate::api::{session_state_for_token, ApiRequest, ApiResponse, RequestContext};
use crate::db::rows::{row_to_user_dto, write_audit};
use crate::db::run_sql;
use crate::error::{CoreError, CoreResult};
use crate::jsutil::{now_iso, str_or_empty};
use crate::runtime::RuntimeCore;
use crate::security::{hash_password, verify_password};
use serde_json::{json, Value};
use std::sync::Arc;
use uuid::Uuid;

const LOCAL_IP: &str = "local";

pub async fn login(core: Arc<RuntimeCore>, _ctx: RequestContext, req: ApiRequest) -> CoreResult<ApiResponse> {
    let body = crate::jsutil::body_obj(&req.body);
    let username = str_or_empty(body.get("username")).trim().to_string();
    let password = str_or_empty(body.get("password"));
    if username.is_empty() || password.is_empty() {
        return Err(CoreError::bad_request("请输入用户名和密码"));
    }

    core.limiter.assert_allowed(LOCAL_IP, &username)?;

    let core_db = core.db.clone();
    let username_q = username.clone();
    let row_opt = core_db
        .run(move |conn| {
            Ok(crate::db::get_one(
                conn,
                "SELECT * FROM users WHERE username = ?1 LIMIT 1",
                &[json!(username_q)],
            )?)
        })
        .await?;

    let Some(row) = row_opt else {
        let uname_audit = username.clone();
        core.db
            .run(move |conn| {
                write_audit(
                    conn,
                    &json!({
                        "username": uname_audit,
                        "action": "auth.login",
                        "resourceType": "auth",
                        "status": "failed",
                        "detail": "登录失败：用户名或密码错误",
                        "ip": LOCAL_IP
                    }),
                )?;
                Ok(())
            })
            .await?;
        core.limiter.record_failure(LOCAL_IP, &username);
        return Err(CoreError::unauthorized("用户名或密码错误"));
    };

    let stored_hash_str = match row.get("password_hash") {
        Some(Value::String(s)) => s.clone(),
        _ => String::new(),
    };
    let pw_check = password.clone();
    let ok = tokio::task::spawn_blocking(move || verify_password(&pw_check, &stored_hash_str))
        .await
        .unwrap_or(false);

    if !ok {
        let uname_audit = username.clone();
        core.db
            .run(move |conn| {
                write_audit(
                    conn,
                    &json!({
                        "username": uname_audit,
                        "action": "auth.login",
                        "resourceType": "auth",
                        "status": "failed",
                        "detail": "登录失败：用户名或密码错误",
                        "ip": LOCAL_IP
                    }),
                )?;
                Ok(())
            })
            .await?;
        core.limiter.record_failure(LOCAL_IP, &username);
        return Err(CoreError::unauthorized("用户名或密码错误"));
    }

    core.limiter.reset(LOCAL_IP, &username);
    let user_id = row.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let now = now_iso();
    let uid2 = user_id.clone();
    let fresh = core
        .db
        .run(move |conn| {
            run_sql(conn, "UPDATE users SET last_login_at = ?1 WHERE id = ?2", &[json!(now), json!(uid2)])?;
            Ok(crate::db::get_one(conn, "SELECT * FROM users WHERE id = ?1", &[json!(uid2)])?)
        })
        .await?;
    let fresh_user = fresh
        .as_ref()
        .map(row_to_user_dto)
        .ok_or_else(|| CoreError::unauthorized("用户不存在或已被删除"))?;

    let token = Uuid::new_v4().simple().to_string();
    *core.session.write().await = Some(session_state_for_token(token.clone(), user_id.clone()));

    let u_audit = fresh_user.clone();
    core.db
        .run(move |conn| {
            write_audit(
                conn,
                &json!({
                    "userId": u_audit.id,
                    "username": u_audit.username,
                    "action": "auth.login",
                    "resourceType": "auth",
                    "resourceId": u_audit.id,
                    "targetName": if !u_audit.display_name.is_empty() { u_audit.display_name.clone() } else { u_audit.username.clone() },
                    "detail": "登录成功",
                    "ip": LOCAL_IP
                }),
            )?;
            Ok(())
        })
        .await?;

    Ok(ApiResponse::ok(json!({ "user": fresh_user, "token": token })))
}

pub async fn logout(core: Arc<RuntimeCore>, _ctx: RequestContext, _req: ApiRequest) -> CoreResult<ApiResponse> {
    *core.session.write().await = None;
    Ok(ApiResponse::ok(json!({ "ok": true })))
}

pub async fn me(_core: Arc<RuntimeCore>, ctx: RequestContext, _req: ApiRequest) -> CoreResult<ApiResponse> {
    Ok(ApiResponse::ok(json!({ "user": ctx.user()? })))
}

pub async fn change_password(
    core: Arc<RuntimeCore>,
    ctx: RequestContext,
    req: ApiRequest,
) -> CoreResult<ApiResponse> {
    let body = crate::jsutil::body_obj(&req.body);
    let current_pw = str_or_empty(body.get("currentPassword"));
    let new_pw = str_or_empty(body.get("newPassword"));
    if new_pw.encode_utf16().count() < 8 {
        return Err(CoreError::bad_request("新密码长度至少 8 位"));
    }
    let uid = ctx.user()?.id.clone();
    let cur_check = current_pw.clone();
    let new_hash = hash_password(&new_pw);

    let found = core
        .db
        .run(move |conn| {
            let row = crate::db::get_one(conn, "SELECT * FROM users WHERE id = ?1", &[json!(uid)])?;
            Ok(row.and_then(|r| r.get("password_hash").and_then(|v| v.as_str()).map(|s| s.to_string())))
        })
        .await?;

    let Some(stored) = found else {
        return Err(CoreError::bad_request("当前密码不正确"));
    };
    let stored2 = stored.clone();
    let valid = tokio::task::spawn_blocking(move || verify_password(&cur_check, &stored2))
        .await
        .unwrap_or(false);
    if !valid {
        return Err(CoreError::bad_request("当前密码不正确"));
    }

    let uid2 = ctx.user()?.id.clone();
    let uname = ctx.username();
    core.db
        .run(move |conn| {
            run_sql(conn, "UPDATE users SET password_hash = ?1 WHERE id = ?2", &[json!(new_hash), json!(uid2)])?;
            write_audit(
                conn,
                &json!({
                    "userId": uid2,
                    "username": uname,
                    "action": "auth.change_password",
                    "resourceType": "user",
                    "resourceId": uid2,
                    "targetName": uname,
                    "detail": "修改本人登录密码",
                    "ip": LOCAL_IP
                }),
            )?;
            Ok(())
        })
        .await?;

    core.clear_initial_admin_credential(&ctx.username());
    Ok(ApiResponse::ok(json!({ "ok": true })))
}

pub fn routes() -> Vec<(&'static str, &'static str, crate::api::HandlerFn)> {
    use crate::api::boxed_handler;
    vec![
        ("POST", "/auth/login", boxed_handler(login)),
        ("POST", "/auth/logout", boxed_handler(logout)),
        ("GET", "/auth/me", boxed_handler(me)),
        ("POST", "/auth/password", boxed_handler(change_password)),
    ]
}
