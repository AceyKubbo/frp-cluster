use super::{boxed_handler, ApiResponse, HandlerFn, RequestContext};
use crate::error::CoreResult;
use crate::runtime::RuntimeCore;
use crate::{panel_config, services};
use std::sync::Arc;

/// Central route registry. Each module owns its own `routes()` list so parallel edits never collide.
pub fn all_routes() -> Vec<(&'static str, &'static str, HandlerFn)> {
    let mut out: Vec<(&'static str, &'static str, HandlerFn)> = Vec::new();
    out.extend(services::auth::routes());
    out.extend(services::users::routes());
    out.extend(services::audit::routes());
    out.extend(services::settings::routes());
    out.extend(services::groups::routes());
    out.extend(services::nodes::routes());
    out.extend(services::imports::routes());
    out.extend(services::node_ops::routes());
    out.extend(services::overview::routes());
    out.extend(services::topology::routes());
    out.extend(services::alerts::routes());
    out.extend(crate::batch::routes());
    out.extend(crate::deploy::routes());
    out.extend(panel_config::routes());
    out.push(("GET", "/events", boxed_handler(events_placeholder)));
    out
}

async fn events_placeholder(
    _core: Arc<RuntimeCore>,
    _ctx: RequestContext,
    _req: super::ApiRequest,
) -> CoreResult<ApiResponse> {
    Ok(ApiResponse::ok(serde_json::json!({ "ok": true, "channel": "frp:event" })))
}
