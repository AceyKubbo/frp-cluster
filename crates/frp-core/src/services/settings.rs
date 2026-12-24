use crate::api::{ApiRequest, ApiResponse, RequestContext};
use crate::db::rows::{get_settings_value, save_settings, set_setting_value, write_audit};
use crate::error::{CoreError, CoreResult};
use crate::jsutil::{body_obj, js_round, js_to_number, js_truthy};
use crate::runtime::RuntimeCore;
use serde_json::{json, Map, Value};
use std::sync::Arc;

const LOCAL_IP: &str = "local";

pub async fn get_settings(core: Arc<RuntimeCore>, _ctx: RequestContext, _req: ApiRequest) -> CoreResult<ApiResponse> {
    let val = core.db.run(|conn| get_settings_value(conn)).await?;
    Ok(ApiResponse::ok(val))
}

pub async fn put_settings(core: Arc<RuntimeCore>, ctx: RequestContext, req: ApiRequest) -> CoreResult<ApiResponse> {
    let body = body_obj(&req.body);
    let mut partial = Map::new();
    if let Some(v) = body.get("pollIntervalSec") {
        let n = js_to_number(v);
        if !n.is_finite() || n < 5.0 || n > 300.0 {
            return Err(CoreError::bad_request("采集周期需在 5 ~ 300 秒之间"));
        }
        partial.insert("pollIntervalSec".to_string(), json!(js_round(n) as i64));
    }
    if let Some(v) = body.get("metricsRetentionHours") {
        let n = js_to_number(v);
        if !n.is_finite() || n < 1.0 || n > 720.0 {
            return Err(CoreError::bad_request("指标保留时长需在 1 ~ 720 小时之间"));
        }
        partial.insert("metricsRetentionHours".to_string(), json!(js_round(n) as i64));
    }
    if let Some(v) = body.get("allowSelfSigned") {
        partial.insert("allowSelfSigned".to_string(), Value::Bool(js_truthy(v)));
    }
    if let Some(v) = body.get("demoEnabled") {
        partial.insert("demoEnabled".to_string(), Value::Bool(js_truthy(v)));
    }

    let detail = partial.keys().cloned().collect::<Vec<_>>().join(", ");
    let partial_for_db = partial.clone();
    let actor_id = ctx.user()?.id.clone();
    let actor_name = ctx.username();
    let saved = core
        .db
        .run(move |conn| {
            let saved = save_settings(conn, &Value::Object(partial_for_db))?;
            write_audit(
                conn,
                &json!({
                    "userId": actor_id,
                    "username": actor_name,
                    "action": "settings.update",
                    "resourceType": "settings",
                    "detail": detail,
                    "ip": LOCAL_IP
                }),
            )?;
            Ok(saved)
        })
        .await?;

    core.settings_notify.notify_waiters();
    Ok(ApiResponse::ok(saved))
}

pub async fn set_demo_cleared_flag(conn: &rusqlite::Connection, cleared: bool) -> CoreResult<()> {
    set_setting_value(conn, "demo_cleared", &Value::Bool(cleared))
}

pub async fn reset_demo(core: Arc<RuntimeCore>, ctx: RequestContext, _req: ApiRequest) -> CoreResult<ApiResponse> {
    let result = crate::demo::reset_demo_data(core.clone()).await?;
    core.db
        .run(|conn| {
            save_settings(conn, &json!({ "demoEnabled": true }))?;
            set_setting_value(conn, "demo_cleared", &Value::Bool(false))?;
            Ok(())
        })
        .await?;
    let nodes = result.get("nodes").and_then(|v| v.as_i64()).unwrap_or(0);
    let clusters = result.get("clusters").and_then(|v| v.as_i64()).unwrap_or(0);
    let actor_id = ctx.user_id();
    let actor_name = ctx.username();
    core.db
        .run(move |conn| {
            write_audit(
                conn,
                &json!({
                    "userId": actor_id,
                    "username": actor_name,
                    "action": "demo.reset",
                    "resourceType": "settings",
                    "detail": format!("重置演示沙箱：{nodes} 节点 / {clusters} 分组"),
                    "ip": LOCAL_IP
                }),
            )?;
            Ok(())
        })
        .await?;
    core.broadcast("nodes");
    core.broadcast("alerts");
    core.broadcast("overview");
    Ok(ApiResponse::ok(json!({ "ok": true })))
}

pub async fn clear_demo(core: Arc<RuntimeCore>, ctx: RequestContext, _req: ApiRequest) -> CoreResult<ApiResponse> {
    let removed = crate::demo::clear_demo_data(core.clone()).await?;
    core.db
        .run(|conn| {
            save_settings(conn, &json!({ "demoEnabled": false }))?;
            Ok(())
        })
        .await?;
    let actor_id = ctx.user_id();
    let actor_name = ctx.username();
    core.db
        .run(move |conn| {
            write_audit(
                conn,
                &json!({
                    "userId": actor_id,
                    "username": actor_name,
                    "action": "demo.clear",
                    "resourceType": "settings",
                    "detail": format!("移除全部演示节点（{removed} 个）"),
                    "ip": LOCAL_IP
                }),
            )?;
            Ok(())
        })
        .await?;
    core.broadcast("nodes");
    core.broadcast("alerts");
    core.broadcast("overview");
    Ok(ApiResponse::ok(json!({ "ok": true, "removed": removed })))
}

pub fn routes() -> Vec<(&'static str, &'static str, crate::api::HandlerFn)> {
    use crate::api::boxed_handler;
    vec![
        ("GET", "/settings", boxed_handler(get_settings)),
        ("PUT", "/settings", boxed_handler(put_settings)),
        ("POST", "/settings/demo/reset", boxed_handler(reset_demo)),
        ("POST", "/settings/demo/clear", boxed_handler(clear_demo)),
    ]
}
