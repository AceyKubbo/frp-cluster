pub mod router;
pub mod routes;

use crate::error::{CoreError, CoreResult};
use crate::jsutil::{now_iso, now_ms};
use crate::model::UserDto;
use crate::runtime::{RuntimeCore, SessionState};
use futures::FutureExt;
use router::{normalize_pattern, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::future::Future;
use std::panic::AssertUnwindSafe;
use std::sync::{Arc, OnceLock};

pub type HandlerFuture = futures::future::BoxFuture<'static, CoreResult<ApiResponse>>;
pub type HandlerFn = Arc<dyn Fn(Arc<RuntimeCore>, RequestContext, ApiRequest) -> HandlerFuture + Send + Sync>;

pub fn boxed_handler<F, Fut>(f: F) -> HandlerFn
where
    F: Fn(Arc<RuntimeCore>, RequestContext, ApiRequest) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = CoreResult<ApiResponse>> + Send + 'static,
{
    Arc::new(move |core, ctx, req| Box::pin(f(core, ctx, req)))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiRequest {
    pub method: String,
    pub path: String,
    #[serde(default)]
    pub query: Map<String, Value>,
    #[serde(default)]
    pub body: Value,
    #[serde(default)]
    pub content_type: Option<String>,
}

impl ApiRequest {
    pub fn new(method: &str, path: &str) -> Self {
        Self {
            method: method.to_uppercase(),
            path: path.to_string(),
            query: Map::new(),
            body: Value::Null,
            content_type: None,
        }
    }

    pub fn with_query(mut self, query: Value) -> Self {
        if let Some(obj) = query.as_object() {
            for (k, v) in obj {
                self.query.insert(k.clone(), v.clone());
            }
        }
        self
    }

    pub fn with_body(mut self, body: Value) -> Self {
        self.body = body;
        self
    }

    pub fn with_content_type(mut self, content_type: &str) -> Self {
        self.content_type = Some(content_type.to_string());
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiResponse {
    pub status: u16,
    pub headers: Map<String, Value>,
    pub body: Value,
}

impl ApiResponse {
    pub fn json(status: u16, value: Value) -> Self {
        let mut headers = Map::new();
        headers.insert(
            "content-type".to_string(),
            Value::String("application/json; charset=utf-8".to_string()),
        );
        Self {
            status,
            headers,
            body: value,
        }
    }

    pub fn ok(value: Value) -> Self {
        Self::json(200, value)
    }

    pub fn text(status: u16, content_type: &str, filename: Option<&str>, text: String) -> Self {
        let mut headers = Map::new();
        headers.insert(
            "content-type".to_string(),
            Value::String(content_type.to_string()),
        );
        if let Some(name) = filename {
            headers.insert(
                "content-disposition".to_string(),
                Value::String(format!("attachment; filename=\"{name}\"")),
            );
        }
        Self {
            status,
            headers,
            body: Value::String(text),
        }
    }

    pub fn from_error(err: &CoreError, expose_internal: bool) -> Self {
        let status = if err.status >= 400 && err.status <= 599 {
            err.status
        } else {
            500
        };
        Self::json(status, err.to_body(expose_internal))
    }
}

#[derive(Clone)]
pub struct RequestContext {
    pub user: Option<UserDto>,
    pub session_token: Option<String>,
    pub params: HashMap<String, String>,
}

impl RequestContext {
    pub fn anonymous() -> Self {
        Self {
            user: None,
            session_token: None,
            params: HashMap::new(),
        }
    }

    pub fn user(&self) -> CoreResult<&UserDto> {
        self.user
            .as_ref()
            .ok_or_else(|| CoreError::unauthorized("请先登录"))
    }

    pub fn user_id(&self) -> String {
        self.user.as_ref().map(|u| u.id.clone()).unwrap_or_default()
    }

    pub fn username(&self) -> String {
        self.user.as_ref().map(|u| u.username.clone()).unwrap_or_default()
    }

    pub fn role(&self) -> &str {
        self.user.as_ref().map(|u| u.role.as_str()).unwrap_or("")
    }

    pub fn is_admin(&self) -> bool {
        self.role() == "admin"
    }

    pub fn param(&self, key: &str) -> &str {
        self.params.get(key).map(|s| s.as_str()).unwrap_or("")
    }
}

pub fn global_router() -> &'static Router {
    static ROUTER: OnceLock<Router> = OnceLock::new();
    ROUTER.get_or_init(|| Router::new(routes::all_routes()))
}

fn normalize_request_path(raw_path: &str, query: &mut Map<String, Value>) -> (String, String) {
    let (path, raw_query) = match raw_path.split_once('?') {
        Some((p, q)) => (p.to_string(), Some(q.to_string())),
        None => (raw_path.to_string(), None),
    };
    if let Some(qs) = raw_query {
        for (k, v) in url::form_urlencoded::parse(qs.as_bytes()) {
            query.entry(k.into_owned()).or_insert(Value::String(v.into_owned()));
        }
    }
    let stripped = if path == "/api/v1" {
        "/".to_string()
    } else if let Some(rest) = path.strip_prefix("/api/v1/") {
        format!("/{rest}")
    } else {
        path.clone()
    };
    (stripped, path)
}

fn role_rank(role: &str) -> i32 {
    match role {
        "admin" => 3,
        "operator" => 2,
        "viewer" => 1,
        _ => 0,
    }
}

pub fn has_role_rank(role: &str, min_role: &str) -> bool {
    role_rank(role) >= role_rank(min_role)
}

pub fn require_role(ctx: &RequestContext, roles: &[&str]) -> CoreResult<()> {
    let user = ctx.user()?;
    if roles.contains(&user.role.as_str()) {
        Ok(())
    } else {
        Err(CoreError::forbidden("当前角色无权执行此操作"))
    }
}

fn check_rbac(ctx: &RequestContext, method: &str, raw_route_path: &str) -> CoreResult<()> {
    let user = ctx.user()?;
    let path = raw_route_path;
    if path.starts_with("/users") {
        if user.role != "admin" {
            return Err(CoreError::forbidden("仅管理员可管理用户"));
        }
        return Ok(());
    }
    let m = method.to_uppercase();
    if m == "GET" || m == "HEAD" || m == "OPTIONS" {
        return Ok(());
    }
    if path == "/auth/logout" || path == "/auth/password" {
        return Ok(());
    }
    if user.role == "viewer" {
        return Err(CoreError::forbidden("只读角色（viewer）仅可查看数据"));
    }
    if m == "PUT" && (path == "/settings" || path == "/settings/") && user.role != "admin" {
        return Err(CoreError::forbidden("仅管理员可修改系统设置"));
    }
    Ok(())
}

pub async fn handle(core: Arc<RuntimeCore>, mut req: ApiRequest) -> ApiResponse {
    let method = req.method.to_uppercase();
    let expose = core.expose_internal_errors;

    let (route_path, original_path) = normalize_request_path(&req.path, &mut req.query);

    // Public health check (GET /api/healthz, also accepts /healthz in core).
    if method == "GET" && (route_path == "/api/healthz" || route_path == "/healthz") {
        return ApiResponse::ok(json!({
            "ok": true,
            "name": "FrpCluster",
            "version": env!("CARGO_PKG_VERSION"),
            "time": now_iso(),
        }));
    }

    // Login is registered before auth middleware.
    if method == "POST" && normalize_pattern(&route_path) == "/auth/login" {
        return match crate::services::auth::login(core, RequestContext::anonymous(), req).await {
            Ok(resp) => resp,
            Err(err) => ApiResponse::from_error(&err, expose),
        };
    }

    // Auth middleware (session kept only in Rust memory).
    let session = { core.session.read().await.clone() };
    let Some(session) = session else {
        return ApiResponse::from_error(&CoreError::unauthorized("请先登录"), expose);
    };
    if RuntimeCore::session_expired(session.expires_at_ms) {
        *core.session.write().await = None;
        return ApiResponse::from_error(&CoreError::unauthorized("会话已过期或无效，请重新登录"), expose);
    }

    let user_row = core
        .db
        .run(move |conn| {
            crate::db::all_sql(
                conn,
                "SELECT * FROM users WHERE id = ?1 LIMIT 1",
                &[json!(session.user_id)],
            )
        })
        .await;
    let user = match user_row {
        Ok(rows) if !rows.is_empty() => crate::db::rows::row_to_user_dto(&rows[0]),
        Ok(_) => {
            return ApiResponse::from_error(&CoreError::unauthorized("用户不存在或已被删除"), expose)
        }
        Err(err) => return ApiResponse::from_error(&err, expose),
    };

    let ctx = RequestContext {
        user: Some(user),
        session_token: Some(session.token.clone()),
        params: HashMap::new(),
    };

    let rbac_path = normalize_pattern(&route_path);
    if let Err(err) = check_rbac(&ctx, &method, &rbac_path) {
        return ApiResponse::from_error(&err, expose);
    }

    let router = global_router();
    let Some((handler, params)) = router.find(&method, &route_path) else {
        return ApiResponse::from_error(
            &CoreError::not_found(format!("接口不存在：{method} {original_path}")),
            expose,
        );
    };

    let ctx = RequestContext { params, ..ctx };
    let fut = AssertUnwindSafe((handler)(core.clone(), ctx, req)).catch_unwind();
    match fut.await {
        Ok(Ok(resp)) => resp,
        Ok(Err(err)) => {
            if err.status >= 500 {
                tracing::error!(status = err.status, message = %err.message, "request handler error");
            }
            ApiResponse::from_error(&err, expose)
        }
        Err(payload) => {
            let msg = if let Some(s) = payload.downcast_ref::<&str>() {
                (*s).to_string()
            } else if let Some(s) = payload.downcast_ref::<String>() {
                s.clone()
            } else {
                "unknown panic".to_string()
            };
            tracing::error!(panic = %msg, "caught panic in request handler");
            ApiResponse::from_error(&CoreError::internal(msg), expose)
        }
    }
}

pub fn session_state_for_token(token: String, user_id: String) -> SessionState {
    let now = now_ms();
    SessionState {
        token,
        user_id,
        issued_at_ms: now,
        expires_at_ms: now + 86_400_000,
    }
}
