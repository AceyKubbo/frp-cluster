use frp_core::api::ApiRequest;
use frp_core::runtime::{CoreRuntimeConfig, RuntimeCore};
use serde_json::{json, Value};
use std::sync::Arc;

const TEST_ADMIN_PW: &str = "TestOnly-Admin-Pw-42";

async fn make_core(tmp: &tempfile::TempDir) -> Arc<RuntimeCore> {
    let cfg = CoreRuntimeConfig {
        admin_password: TEST_ADMIN_PW.to_string(),
        seed_demo: false,
        start_monitor: false,
        expose_internal_errors: true,
        ..Default::default()
    };
    RuntimeCore::open(tmp.path().join("frpmesh.db"), tmp.path(), cfg)
        .await
        .unwrap()
}

async fn call(core: &Arc<RuntimeCore>, method: &str, path: &str, body: Value) -> (u16, Value) {
    let resp = core.request(ApiRequest::new(method, path).with_body(body)).await;
    (resp.status, resp.body)
}

async fn login_as(core: &Arc<RuntimeCore>, username: &str, password: &str) -> (u16, Value) {
    call(
        core,
        "POST",
        "/auth/login",
        json!({ "username": username, "password": password }),
    )
    .await
}

#[tokio::test]
async fn login_logout_and_healthz_flow() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;

    let health = core.request(ApiRequest::new("GET", "/api/healthz")).await;
    assert_eq!(health.status, 200);
    assert_eq!(health.body["name"], "FrpCluster");

    assert_eq!(call(&core, "GET", "/settings", Value::Null).await.0, 401);
    assert_eq!(call(&core, "GET", "/not-a-route", Value::Null).await.0, 401);

    assert_eq!(login_as(&core, "admin", "wrong-pass").await.0, 401);
    let (st, body) = login_as(&core, "admin", TEST_ADMIN_PW).await;
    assert_eq!(st, 200, "{body}");
    assert!(body["token"].as_str().unwrap().len() >= 16);
    assert_eq!(body["user"]["username"], "admin");
    assert!(body["user"].get("passwordHash").is_none());
    assert!(body["user"].get("password_hash").is_none());

    assert_eq!(call(&core, "GET", "/auth/me", Value::Null).await.0, 200);
    assert_eq!(call(&core, "POST", "/auth/logout", Value::Null).await.0, 200);
    assert_eq!(call(&core, "GET", "/auth/me", Value::Null).await.0, 401);

    // Unknown authenticated route -> 404 with Express format.
    login_as(&core, "admin", TEST_ADMIN_PW).await;
    let (st404, b404) = call(&core, "GET", "/api/v1/no-such", Value::Null).await;
    assert_eq!(st404, 404);
    assert_eq!(b404["error"], "接口不存在：GET /api/v1/no-such");
}

#[tokio::test]
async fn rate_limit_blocks_after_ten_failures() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    for i in 1..=10 {
        let (st, _) = login_as(&core, "rate-user-nonexistent", "bad").await;
        assert_eq!(st, 401, "attempt {i}");
    }
    let (st, body) = login_as(&core, "rate-user-nonexistent", "bad").await;
    assert_eq!(st, 429);
    assert_eq!(body["error"], "登录失败次数过多，请 1 分钟后再试");
}

#[tokio::test]
async fn rbac_users_settings_audit_and_immediate_role_effect() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    login_as(&core, "admin", TEST_ADMIN_PW).await;

    // Create operator and viewer users.
    let (st, op) = call(
        &core,
        "POST",
        "/users",
        json!({"username": "op_user", "password": "operator-pass-1", "displayName": "运维", "role": "operator"}),
    )
    .await;
    assert_eq!(st, 200, "{op}");
    let op_id = op["id"].as_str().unwrap().to_string();

    assert_eq!(
        call(&core, "POST", "/users", json!({"username": "ab", "password": "12345678", "role": "viewer"})).await.0,
        400
    );
    assert_eq!(
        call(&core, "POST", "/users", json!({"username": "okname", "password": "short", "role": "viewer"})).await.0,
        400
    );
    assert_eq!(
        call(&core, "POST", "/users", json!({"username": "okname", "password": "12345678", "role": "boss"})).await.0,
        400
    );
    assert_eq!(
        call(&core, "POST", "/users", json!({"username": "op_user", "password": "12345678", "role": "viewer"})).await.0,
        409
    );

    // Last admin cannot be demoted.
    let (st_last, _) = call(&core, "PATCH", "/users/admin-nonexistent", json!({})).await;
    assert_eq!(st_last, 404);
    let me = call(&core, "GET", "/auth/me", Value::Null).await.1;
    let admin_id = me["user"]["id"].as_str().unwrap().to_string();
    assert_eq!(call(&core, "PATCH", &format!("/users/{admin_id}"), json!({"role": "viewer"})).await.0, 400);

    // Operator session checks.
    login_as(&core, "op_user", "operator-pass-1").await;
    assert_eq!(call(&core, "GET", "/users", Value::Null).await.0, 403);
    assert_eq!(call(&core, "GET", "/settings", Value::Null).await.0, 200);
    assert_eq!(call(&core, "PUT", "/settings", json!({"pollIntervalSec": 20})).await.0, 403);
    assert_eq!(call(&core, "POST", "/settings/demo/clear", json!({})).await.0, 200); // operator allowed by RBAC middleware
    assert_eq!(call(&core, "POST", "/auth/password", json!({"currentPassword": "wrong", "newPassword": "12345678"})).await.0, 400);

    // Settings validation messages & audit pagination under admin.
    login_as(&core, "admin", TEST_ADMIN_PW).await;
    assert_eq!(call(&core, "PUT", "/settings", json!({"pollIntervalSec": 4})).await.1["error"], "采集周期需在 5 ~ 300 秒之间");
    assert_eq!(call(&core, "PUT", "/settings", json!({"pollIntervalSec": 301})).await.1["error"], "采集周期需在 5 ~ 300 秒之间");
    let (s_ok, b_ok) = call(&core, "PUT", "/settings", json!({"pollIntervalSec": 30, "demoEnabled": false})).await;
    assert_eq!(s_ok, 200, "{b_ok}");
    assert_eq!(b_ok["pollIntervalSec"], 30);
    assert_eq!(b_ok["demoEnabled"], false);

    // Immediate role change via DB update affects next request in same session:
    // switch to operator, then demote operator to viewer in DB behind the scenes.
    login_as(&core, "op_user", "operator-pass-1").await;
    let op_id_c = op_id.clone();
    core.db
        .run(move |conn| {
            frp_core::db::run_sql(conn, "UPDATE users SET role = 'viewer' WHERE id = ?1", &[json!(op_id_c)])?;
            Ok(())
        })
        .await
        .unwrap();
    assert_eq!(call(&core, "PUT", "/settings", json!({"pollIntervalSec": 25})).await.0, 403);
    assert_eq!(call(&core, "POST", "/settings/demo/clear", json!({})).await.0, 403);

    // Viewer can still change own password.
    let (s_cp, b_cp) = call(
        &core,
        "POST",
        "/auth/password",
        json!({"currentPassword": "operator-pass-1", "newPassword": "operator-pass-2"}),
    )
    .await;
    assert_eq!(s_cp, 200, "{b_cp}");
    login_as(&core, "op_user", "operator-pass-2").await;
    assert_eq!(call(&core, "GET", "/auth/me", Value::Null).await.1["user"]["role"], "viewer");

    // Deleted user next request gets 401.
    core.db
        .run(move |conn| {
            frp_core::db::run_sql(conn, "DELETE FROM users WHERE id = ?1", &[json!(op_id)])?;
            Ok(())
        })
        .await
        .unwrap();
    assert_eq!(call(&core, "GET", "/auth/me", Value::Null).await.0, 401);

    login_as(&core, "admin", TEST_ADMIN_PW).await;
    let (sa, ba) = call(&core, "GET", "/api/v1/audit?limit=2&offset=0", Value::Null).await;
    assert_eq!(sa, 200);
    assert_eq!(ba["items"].as_array().unwrap().len(), 2);
    assert!(ba["total"].as_i64().unwrap() >= 5);
}
