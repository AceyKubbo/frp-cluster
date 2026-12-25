use crate::api::{boxed_handler, ApiRequest, ApiResponse, RequestContext};
use crate::db::rows::row_to_alert_dto;
use crate::db::{all_sql, get_one, run_sql};
use crate::error::{CoreError, CoreResult};
use crate::jsutil::{now_iso, qstr};
use crate::runtime::RuntimeCore;
use serde_json::json;
use std::sync::Arc;

pub async fn list_alerts(core: Arc<RuntimeCore>, _ctx: RequestContext, req: ApiRequest) -> CoreResult<ApiResponse> {
    let status = qstr(req.query.get("status"));
    let rows = core
        .db
        .run(move |conn| {
            if !status.is_empty() {
                all_sql(
                    conn,
                    "SELECT * FROM alerts WHERE status = ?1 ORDER BY updated_at DESC LIMIT 200",
                    &[json!(status)],
                )
            } else {
                all_sql(
                    conn,
                    "SELECT * FROM alerts WHERE status IN ('active','acked') \
                     ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, \
                     CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, \
                     updated_at DESC LIMIT 200",
                    &[],
                )
            }
        })
        .await?;
    let list: Vec<_> = rows.iter().map(row_to_alert_dto).collect();
    Ok(ApiResponse::ok(serde_json::to_value(list)?))
}

pub async fn ack_alert(core: Arc<RuntimeCore>, ctx: RequestContext, _req: ApiRequest) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let row = core
        .db
        .run(move |conn| {
            get_one(conn, "SELECT * FROM alerts WHERE id = ?1", &[json!(id)])?
                .ok_or_else(|| CoreError::not_found("告警不存在"))?;
            run_sql(
                conn,
                "UPDATE alerts SET status = CASE WHEN status = 'resolved' THEN status ELSE 'acked' END, updated_at = ?1 WHERE id = ?2",
                &[json!(now_iso()), json!(id)],
            )?;
            get_one(conn, "SELECT * FROM alerts WHERE id = ?1", &[json!(id)])
        })
        .await?
        .ok_or_else(|| CoreError::not_found("告警不存在"))?;

    core.broadcast("alerts");
    Ok(ApiResponse::ok(serde_json::to_value(row_to_alert_dto(&row))?))
}

pub fn routes() -> Vec<(&'static str, &'static str, crate::api::HandlerFn)> {
    vec![
        ("GET", "/alerts", boxed_handler(list_alerts)),
        ("POST", "/alerts/:id/ack", boxed_handler(ack_alert)),
    ]
}
