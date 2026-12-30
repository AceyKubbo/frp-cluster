use frp_core::api::router::normalize_pattern;
use frp_core::api::{handle, session_state_for_token, ApiRequest};
use frp_core::db::get_one;
use frp_core::runtime::{CoreRuntimeConfig, RuntimeCore};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

/// Authoritative list of all 62 Express `/api/v1` routes in server/app.ts.
/// `/api/healthz` is handled by a middleware short-circuit and is intentionally NOT in this table.
const EXPRESS_ROUTES: [(&str, &str); 62] = [
    ("POST", "/auth/login"),
    ("POST", "/auth/logout"),
    ("GET", "/auth/me"),
    ("POST", "/auth/password"),
    ("GET", "/overview"),
    ("GET", "/clusters"),
    ("POST", "/clusters"),
    ("PATCH", "/clusters/:id"),
    ("DELETE", "/clusters/:id"),
    ("GET", "/nodes"),
    ("POST", "/nodes/test"),
    ("POST", "/nodes/fetch-config"),
    ("GET", "/nodes/import/template"),
    ("POST", "/nodes/import"),
    ("POST", "/nodes/discover"),
    ("POST", "/nodes/auto-adopt"),
    ("POST", "/nodes/deploy/plan"),
    ("POST", "/nodes/deploy"),
    ("POST", "/nodes"),
    ("GET", "/nodes/:id"),
    ("PATCH", "/nodes/:id"),
    ("DELETE", "/nodes/:id"),
    ("POST", "/nodes/:id/probe"),
    ("GET", "/nodes/:id/metrics"),
    ("GET", "/nodes/:id/config"),
    ("PUT", "/nodes/:id/config"),
    ("GET", "/nodes/:id/config/backups"),
    ("POST", "/nodes/:id/config/restore"),
    ("GET", "/nodes/:id/store/proxies"),
    ("POST", "/nodes/:id/store/proxies"),
    ("PUT", "/nodes/:id/store/proxies/:name"),
    ("DELETE", "/nodes/:id/store/proxies/:name"),
    ("GET", "/nodes/:id/store/visitors"),
    ("POST", "/nodes/:id/store/visitors"),
    ("PUT", "/nodes/:id/store/visitors/:name"),
    ("DELETE", "/nodes/:id/store/visitors/:name"),
    ("POST", "/nodes/:id/config/visitors"),
    ("DELETE", "/nodes/:id/config/visitors/:name"),
    ("POST", "/nodes/:id/config/proxies"),
    ("DELETE", "/nodes/:id/config/proxies/:name"),
    ("POST", "/nodes/:id/actions"),
    ("GET", "/batch/actions"),
    ("POST", "/batch/preflight"),
    ("GET", "/batch/jobs"),
    ("POST", "/batch/jobs"),
    ("GET", "/batch/jobs/:id"),
    ("POST", "/batch/jobs/:id/cancel"),
    ("POST", "/batch/jobs/:id/retry"),
    ("GET", "/topology"),
    ("GET", "/audit"),
    ("GET", "/alerts"),
    ("POST", "/alerts/:id/ack"),
    ("GET", "/settings"),
    ("PUT", "/settings"),
    ("POST", "/settings/demo/reset"),
    ("POST", "/settings/demo/clear"),
    ("GET", "/panel-config/export"),
    ("POST", "/panel-config/import"),
    ("GET", "/users"),
    ("POST", "/users"),
    ("PATCH", "/users/:id"),
    ("GET", "/events"),
];

fn sample_path(pattern: &str) -> String {
    pattern
        .split('/')
        .map(|seg| match seg {
            ":id" => "nope-id".to_string(),
            ":name" => "p1".to_string(),
            s if s.starts_with(':') => "sample-param".to_string(),
            s => s.to_string(),
        })
        .collect::<Vec<_>>()
        .join("/")
}

async fn make_core(tmp: &tempfile::TempDir) -> Arc<RuntimeCore> {
    let cfg = CoreRuntimeConfig {
        seed_demo: false,
        start_monitor: false,
        expose_internal_errors: true,
        ..Default::default()
    };
    RuntimeCore::open(tmp.path().join("frpmesh.db"), tmp.path(), cfg)
        .await
        .unwrap()
}

async fn admin_id(core: &Arc<RuntimeCore>) -> String {
    core.db
        .run(|conn| {
            Ok(get_one(conn, "SELECT id FROM users WHERE username = 'admin' LIMIT 1", &[])?
                .expect("admin user seeded")
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap()
                .to_string())
        })
        .await
        .unwrap()
}

async fn reset_admin_session(core: &Arc<RuntimeCore>, admin_id: &str) {
    *core.session.write().await = Some(session_state_for_token("test-token".to_string(), admin_id.to_string()));
}

fn is_route_miss(body: &Value) -> bool {
    body.get("error")
        .and_then(|v| v.as_str())
        .map(|s| s.starts_with("接口不存在"))
        .unwrap_or(false)
}

#[test]
fn all_62_routes_registered() {
    assert_eq!(EXPRESS_ROUTES.len(), 62, "test table must contain exactly 62 routes");

    let expected_set: HashSet<(&str, &str)> = EXPRESS_ROUTES.iter().copied().collect();
    assert_eq!(
        expected_set.len(),
        62,
        "EXPRESS_ROUTES contains duplicate (method, pattern) entries: {:?}",
        EXPRESS_ROUTES
    );

    let all_routes = frp_core::api::routes::all_routes();
    let all_len = all_routes.len();
    let router = frp_core::api::global_router();
    let patterns = router.patterns();

    let mut problems: Vec<String> = Vec::new();

    // 1. Every one of the 62 routes must be registered in global_router().patterns().
    let mut missing: Vec<String> = Vec::new();
    for (method, pattern) in EXPRESS_ROUTES {
        let found = patterns
            .iter()
            .any(|(m, p)| m == method && p == pattern);
        if !found {
            missing.push(format!("{method} {pattern}"));
        }
    }
    if !missing.is_empty() {
        problems.push(format!(
            "{} of 62 routes are NOT registered (missing):\n  - {}",
            missing.len(),
            missing.join("\n  - ")
        ));
    }

    // 2. No unexpected duplicate registrations of the same (method, normalized pattern).
    let mut counts: HashMap<(String, String), usize> = HashMap::new();
    for (m, p) in &patterns {
        *counts.entry((m.clone(), normalize_pattern(p))).or_insert(0) += 1;
    }
    let mut duplicates: Vec<String> = counts
        .iter()
        .filter(|(_, &cnt)| cnt > 1)
        .map(|((m, p), cnt)| format!("{m} {p} (x{cnt})"))
        .collect();
    if !duplicates.is_empty() {
        duplicates.sort();
        problems.push(format!(
            "duplicate route registrations detected:\n  - {}",
            duplicates.join("\n  - ")
        ));
    }

    // 3. Total route count sanity: all_routes() and global_router() match, and once all 62 are present
    //    there should be exactly 62 entries (/events is inside the 62; /api/healthz is not in router).
    let patterns_len = patterns.len();
    if patterns_len != all_len {
        problems.push(format!(
            "global_router().patterns() has {patterns_len} entries but routes::all_routes() has {all_len}"
        ));
    }
    if missing.is_empty() && all_len != 62 {
        let extras: Vec<String> = patterns
            .iter()
            .filter(|(m, p)| {
                !EXPRESS_ROUTES
                    .iter()
                    .any(|(em, ep)| *em == m.as_str() && *ep == p.as_str())
            })
            .map(|(m, p)| format!("{m} {p}"))
            .collect();
        problems.push(format!(
            "expected all_routes() to register exactly 62 routes, got {all_len}; extra entries: {extras:?}"
        ));
    }

    assert!(problems.is_empty(), "\n{}", problems.join("\n\n"));
}

#[tokio::test]
async fn unauthenticated_returns_401_not_404() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;

    // Health check is public and never requires login.
    let health = handle(core.clone(), ApiRequest::new("GET", "/api/healthz")).await;
    assert_eq!(health.status, 200, "GET /api/healthz must return 200: {}", health.body);
    assert_eq!(health.body["ok"], json!(true));

    let mut failures: Vec<String> = Vec::new();
    for (method, pattern) in EXPRESS_ROUTES {
        let full_path = format!("/api/v1{}", sample_path(pattern));
        let req = ApiRequest::new(method, &full_path).with_body(json!(null));
        let resp = handle(core.clone(), req).await;

        if method == "POST" && pattern == "/auth/login" {
            if resp.status == 401 || resp.status == 404 || resp.status != 400 {
                failures.push(format!(
                    "{method} {full_path} (login, unauthenticated): expected 400, got {} body={}",
                    resp.status, resp.body
                ));
            }
        } else if resp.status != 401 {
            failures.push(format!(
                "{method} {full_path} (unauthenticated): expected 401, got {} body={}{}",
                resp.status,
                resp.body,
                if resp.status == 404 { " [ROUTE NOT REGISTERED or 404 before auth!]" } else { "" }
            ));
        }
    }

    assert!(
        failures.is_empty(),
        "unauthenticated requests returned unexpected statuses ({} issues):\n  - {}",
        failures.len(),
        failures.join("\n  - ")
    );
}

#[tokio::test]
async fn authenticated_empty_body_never_route_miss_404() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    let admin_id = admin_id(&core).await;

    let mut failures: Vec<String> = Vec::new();

    for (method, pattern) in EXPRESS_ROUTES {
        // Reset session before every request so handlers like POST /auth/logout never affect later cases.
        reset_admin_session(&core, &admin_id).await;

        let full_path = format!("/api/v1{}", sample_path(pattern));
        let mut req = ApiRequest::new(method, &full_path);
        req.body = Value::Null;

        let result = tokio::time::timeout(Duration::from_secs(15), handle(core.clone(), req)).await;
        match result {
            Ok(resp) => {
                if is_route_miss(&resp.body) {
                    failures.push(format!(
                        "{method} {full_path}: route miss -> {} {}",
                        resp.status, resp.body
                    ));
                }
            }
            Err(_) => {
                failures.push(format!("{method} {full_path}: handler timed out after 15s"));
            }
        }
    }

    assert!(
        failures.is_empty(),
        "authenticated empty-body requests hit route misses or timeouts ({} issues):\n  - {}",
        failures.len(),
        failures.join("\n  - ")
    );
}

#[tokio::test]
async fn api_prefix_and_path_normalization_work() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    reset_admin_session(&core, &admin_id(&core).await).await;

    for (method, path) in [
        ("GET", "/auth/me"),
        ("GET", "/api/v1/auth/me"),
        ("GET", "/alerts"),
        ("GET", "/api/v1/alerts"),
        ("GET", "/api/v1/alerts/"),
        ("GET", "/alerts?status=resolved"),
        ("GET", "/api/v1/alerts?status=resolved"),
        ("GET", "/settings"),
        ("GET", "/api/v1/settings"),
        ("GET", "/audit"),
        ("GET", "/api/v1/audit?limit=5"),
    ] {
        let resp = handle(core.clone(), ApiRequest::new(method, path)).await;
        assert_eq!(
            resp.status, 200,
            "{method} {path} should return 200 with or without /api/v1 prefix, got {} {}",
            resp.status, resp.body
        );
        assert!(!is_route_miss(&resp.body), "{method} {path} unexpectedly missed router");
    }

    // Unregistered paths still produce Express-style route-miss 404 under both forms.
    for path in ["/api/v1/no-such-endpoint", "/no-such-endpoint"] {
        let resp = handle(core.clone(), ApiRequest::new("GET", path)).await;
        assert_eq!(resp.status, 404, "{path}");
        assert!(is_route_miss(&resp.body), "{path} -> {}", resp.body);
    }
}

#[tokio::test]
async fn path_matching_conflicts() {
    let router = frp_core::api::global_router();
    let mut checks = 0usize;
    let mut failures: Vec<String> = Vec::new();

    let mut check_find = |label: &str, method: &str, path: &str, expected_params: &[(&str, &str)]| {
        checks += 1;
        match router.find(method, path) {
            None => {
                failures.push(format!("[{label}] {method} {path}: expected route match, got None"));
            }
            Some((_handler, params)) => {
                if params.len() != expected_params.len() {
                    failures.push(format!(
                        "[{label}] {method} {path}: expected {} params, got {} params ({params:?})",
                        expected_params.len(),
                        params.len()
                    ));
                }
                for (k, v) in expected_params {
                    match params.get(*k) {
                        Some(actual) if actual == v => {}
                        other => failures.push(format!(
                            "[{label}] {method} {path}: params[{k:?}] expected {v:?}, got {other:?}"
                        )),
                    }
                }
            }
        }
    };

    check_find("static before param", "GET", "/nodes/import/template", &[]);
    check_find("static /nodes/test", "POST", "/nodes/test", &[]);
    check_find("static /nodes/fetch-config", "POST", "/nodes/fetch-config", &[]);
    check_find("static /nodes/deploy/plan", "POST", "/nodes/deploy/plan", &[]);
    check_find("static /nodes/deploy", "POST", "/nodes/deploy", &[]);
    // Note: Express only registers PUT and DELETE on `/nodes/:id/store/proxies/:name` (no GET on the
    // `:name` sub-path), so `:name` conflict/encoding checks use PUT/DELETE just like Express.
    check_find("encoded slash in proxy name (PUT)", "PUT", "/nodes/abc/store/proxies/a%2Fb", &[("id", "abc"), ("name", "a/b")]);
    check_find("encoded slash in proxy name (DELETE)", "DELETE", "/nodes/abc/store/proxies/a%2Fb", &[("id", "abc"), ("name", "a/b")]);
    check_find("plus sign stays plus in path param", "PUT", "/nodes/n1/store/proxies/a+b", &[("id", "n1"), ("name", "a+b")]);
    check_find("percent-encoded UTF-8 param", "PUT", "/nodes/n1/store/visitors/%E4%B8%AD%E6%96%87", &[("id", "n1"), ("name", "中文")]);
    check_find("raw UTF-8 param", "PUT", "/nodes/n1/store/visitors/中文", &[("id", "n1"), ("name", "中文")]);
    check_find("encoded space in id", "GET", "/nodes/abc%20def/config", &[("id", "abc def")]);
    check_find("trailing slash normalized", "GET", "/nodes/", &[]);
    check_find("batch cancel 4 segments", "POST", "/batch/jobs/job1/cancel", &[("id", "job1")]);
    check_find("batch retry 4 segments", "POST", "/batch/jobs/job1/retry", &[("id", "job1")]);
    check_find("batch job detail 3 segments", "GET", "/batch/jobs/job1", &[("id", "job1")]);
    check_find("static /nodes/import (POST)", "POST", "/nodes/import", &[]);
    check_find("static /batch/actions", "GET", "/batch/actions", &[]);
    check_find("store visitor name param", "DELETE", "/nodes/n1/store/visitors/v1", &[("id", "n1"), ("name", "v1")]);
    check_find("config proxy name encoded slash", "DELETE", "/nodes/n1/config/proxies/p%2Fq", &[("id", "n1"), ("name", "p/q")]);

    assert!(checks >= 12, "expected at least 12 path-matching assertions, ran {checks}");

    // Query strings in the URL must be stripped before router matching by api::handle.
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    reset_admin_session(&core, &admin_id(&core).await).await;
    let resp = handle(
        core.clone(),
        ApiRequest::new("GET", "/api/v1/nodes?kind=frps&status=online"),
    )
    .await;
    if resp.status != 200 || is_route_miss(&resp.body) {
        failures.push(format!(
            "GET /api/v1/nodes?kind=frps&status=online via api::handle: expected 200, got {} {}",
            resp.status, resp.body
        ));
    } else {
        checks += 1;
    }

    assert!(
        failures.is_empty(),
        "path_matching_conflicts failed ({} failures across {} checks):\n  - {}",
        failures.len(),
        checks,
        failures.join("\n  - ")
    );
}
