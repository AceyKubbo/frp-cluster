use frp_core::api::{session_state_for_token, ApiRequest};
use frp_core::db::{get_one, run_sql};
use frp_core::jsutil::now_iso;
use frp_core::runtime::{CoreRuntimeConfig, RuntimeCore};
use serde_json::{json, Value};
use std::sync::Arc;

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

async fn login_as_user_id(core: &Arc<RuntimeCore>, user_id: &str) {
    *core.session.write().await = Some(session_state_for_token(
        format!("test-token-{user_id}"),
        user_id.to_string(),
    ));
}

async fn login_admin(core: &Arc<RuntimeCore>) {
    let admin_id = core
        .db
        .run(|conn| {
            Ok(get_one(conn, "SELECT id FROM users WHERE username = 'admin' LIMIT 1", &[])?
                .expect("admin user seeded")
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap()
                .to_string())
        })
        .await
        .unwrap();
    login_as_user_id(core, &admin_id).await;
}

async fn create_viewer(core: &Arc<RuntimeCore>, id: &str, username: &str) {
    let id = id.to_string();
    let username = username.to_string();
    core.db
        .run(move |conn| {
            run_sql(
                conn,
                "INSERT INTO users (id, username, password_hash, display_name, role, created_at) VALUES (?1, ?2, ?3, ?4, 'viewer', ?5)",
                &[
                    json!(id),
                    json!(username),
                    json!("unused-hash"),
                    json!(username),
                    json!(now_iso()),
                ],
            )?;
            Ok(())
        })
        .await
        .unwrap();
}

async fn call(core: &Arc<RuntimeCore>, method: &str, path: &str, body: Value) -> (u16, Value) {
    let resp = core.request(ApiRequest::new(method, path).with_body(body)).await;
    (resp.status, resp.body)
}

async fn insert_alert(
    core: &Arc<RuntimeCore>,
    id: &str,
    status: &str,
    severity: &str,
    updated_at: &str,
) {
    let id = id.to_string();
    let status = status.to_string();
    let severity = severity.to_string();
    let updated_at = updated_at.to_string();
    core.db
        .run(move |conn| {
            let resolved_at = if status == "resolved" {
                json!(updated_at)
            } else {
                Value::Null
            };
            run_sql(
                conn,
                "INSERT INTO alerts (id, node_id, node_name, dedupe_key, severity, title, message, status, created_at, updated_at, resolved_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                &[
                    json!(id),
                    json!("node-1"),
                    json!("测试节点"),
                    json!(format!("dedupe-{id}")),
                    json!(severity),
                    json!(format!("告警标题 {id}")),
                    json!("告警内容"),
                    json!(status),
                    json!("2026-01-01T00:00:00.000Z"),
                    json!(updated_at),
                    resolved_at,
                ],
            )?;
            Ok(())
        })
        .await
        .unwrap();
}

async fn seed_sample_alerts(core: &Arc<RuntimeCore>) {
    // active: severity group first (critical < warning < other), then updated_at DESC.
    insert_alert(core, "a-warn-old", "active", "warning", "2026-02-01T09:00:00.000Z").await;
    insert_alert(core, "a-crit-old", "active", "critical", "2026-02-01T10:00:00.000Z").await;
    insert_alert(core, "a-crit-new", "active", "critical", "2026-02-03T10:00:00.000Z").await;
    insert_alert(core, "a-info-new", "active", "info", "2026-02-05T10:00:00.000Z").await;
    insert_alert(core, "a-warn-new", "active", "warning", "2026-02-02T10:00:00.000Z").await;
    insert_alert(core, "a-notice", "active", "notice", "2026-02-06T10:00:00.000Z").await;
    insert_alert(core, "a-info-old", "active", "info", "2026-01-31T10:00:00.000Z").await;

    // acked: included in default list, sorted after active.
    insert_alert(core, "k-crit", "acked", "critical", "2026-02-10T10:00:00.000Z").await;
    insert_alert(core, "k-info", "acked", "info", "2026-02-11T10:00:00.000Z").await;
    insert_alert(core, "k-warn", "acked", "warning", "2026-02-12T10:00:00.000Z").await;

    // resolved: excluded from default list, visible under status=resolved.
    insert_alert(core, "r-crit-old", "resolved", "critical", "2026-03-01T00:00:00.000Z").await;
    insert_alert(core, "r-info-new", "resolved", "info", "2026-03-03T00:00:00.000Z").await;
    insert_alert(core, "r-warn-mid", "resolved", "warning", "2026-03-02T00:00:00.000Z").await;
}

fn ids_of(body: &Value) -> Vec<String> {
    body.as_array()
        .unwrap_or_else(|| panic!("expected JSON array, got {body}"))
        .iter()
        .map(|v| v["id"].as_str().unwrap().to_string())
        .collect()
}

#[tokio::test]
async fn default_list_returns_only_active_and_acked_in_priority_order() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    login_admin(&core).await;
    seed_sample_alerts(&core).await;

    let expected = vec![
        "a-crit-new", "a-crit-old", // active critical by updated_at DESC
        "a-warn-new", "a-warn-old", // active warning by updated_at DESC
        "a-notice", "a-info-new", "a-info-old", // active other severities by updated_at DESC
        "k-crit", "k-warn", "k-info", // acked: critical < warning < other (not pure time order)
    ];

    let (st, body) = call(&core, "GET", "/api/v1/alerts", Value::Null).await;
    assert_eq!(st, 200, "{body}");
    assert_eq!(ids_of(&body), expected);

    // CamelCase DTO shape matches Express rowToAlertDto.
    let first = &body[0];
    assert_eq!(first["nodeId"], "node-1");
    assert_eq!(first["nodeName"], "测试节点");
    assert_eq!(first["severity"], "critical");
    assert_eq!(first["title"], "告警标题 a-crit-new");
    assert_eq!(first["status"], "active");
    assert_eq!(first["createdAt"], "2026-01-01T00:00:00.000Z");
    assert_eq!(first["updatedAt"], "2026-02-03T10:00:00.000Z");
    assert_eq!(first["resolvedAt"], Value::Null);

    // Explicit empty status (query map and URL query string) behaves like default.
    let resp = core
        .request(
            ApiRequest::new("GET", "/alerts")
                .with_query(json!({ "status": "" }))
                .with_body(Value::Null),
        )
        .await;
    assert_eq!(resp.status, 200);
    assert_eq!(ids_of(&resp.body), expected);

    let (st_qs, b_qs) = call(&core, "GET", "/api/v1/alerts?status=", Value::Null).await;
    assert_eq!(st_qs, 200);
    assert_eq!(ids_of(&b_qs), expected);
}

#[tokio::test]
async fn explicit_status_filters_by_status_and_orders_by_updated_at_desc() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    login_admin(&core).await;
    seed_sample_alerts(&core).await;

    let (st_r, b_r) = call(&core, "GET", "/api/v1/alerts?status=resolved", Value::Null).await;
    assert_eq!(st_r, 200, "{b_r}");
    assert_eq!(
        ids_of(&b_r),
        vec!["r-info-new", "r-warn-mid", "r-crit-old"],
        "status=resolved must sort purely by updated_at DESC"
    );
    for item in b_r.as_array().unwrap() {
        assert_eq!(item["status"], "resolved");
        assert_eq!(item["resolvedAt"], item["updatedAt"]);
    }

    let (st_a, b_a) = call(&core, "GET", "/api/v1/alerts?status=active", Value::Null).await;
    assert_eq!(st_a, 200, "{b_a}");
    assert_eq!(
        ids_of(&b_a),
        vec![
            "a-notice",
            "a-info-new",
            "a-crit-new",
            "a-warn-new",
            "a-crit-old",
            "a-warn-old",
            "a-info-old"
        ],
        "status=active must sort purely by updated_at DESC without severity priority"
    );

    let (st_k, b_k) = call(&core, "GET", "/api/v1/alerts?status=acked", Value::Null).await;
    assert_eq!(st_k, 200);
    assert_eq!(ids_of(&b_k), vec!["k-warn", "k-info", "k-crit"]);

    let (st_none, b_none) = call(&core, "GET", "/api/v1/alerts?status=bogus", Value::Null).await;
    assert_eq!(st_none, 200);
    assert_eq!(b_none, json!([]));
}

#[tokio::test]
async fn ack_active_alert_sets_acked_persists_and_broadcasts() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    login_admin(&core).await;
    insert_alert(&core, "alert-active-1", "active", "critical", "2026-01-01T00:00:00.000Z").await;

    let mut rx = core.subscribe();
    let (st, body) = call(&core, "POST", "/api/v1/alerts/alert-active-1/ack", Value::Null).await;
    assert_eq!(st, 200, "{body}");
    assert_eq!(body["id"], "alert-active-1");
    assert_eq!(body["status"], "acked");
    assert_ne!(body["updatedAt"], "2026-01-01T00:00:00.000Z");
    assert_eq!(body["resolvedAt"], Value::Null);

    let db_row = core
        .db
        .run(|conn| get_one(conn, "SELECT * FROM alerts WHERE id = 'alert-active-1'", &[]))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(db_row["status"], json!("acked"));
    assert_eq!(db_row["updated_at"], body["updatedAt"]);

    let ev = rx.try_recv().expect("ack must broadcast an alerts event");
    assert_eq!(ev.kind, "alerts");
}

#[tokio::test]
async fn ack_resolved_alert_keeps_resolved_status_but_updates_timestamp() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    login_admin(&core).await;
    insert_alert(&core, "alert-res-1", "resolved", "warning", "2026-01-02T00:00:00.000Z").await;

    let (st, body) = call(&core, "POST", "/alerts/alert-res-1/ack", Value::Null).await;
    assert_eq!(st, 200, "{body}");
    assert_eq!(body["status"], "resolved");
    assert_eq!(body["resolvedAt"], "2026-01-02T00:00:00.000Z");
    assert_ne!(body["updatedAt"], "2026-01-02T00:00:00.000Z");

    let db_row = core
        .db
        .run(|conn| get_one(conn, "SELECT * FROM alerts WHERE id = 'alert-res-1'", &[]))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(db_row["status"], json!("resolved"));
    assert_eq!(db_row["updated_at"], body["updatedAt"]);
}

#[tokio::test]
async fn ack_missing_alert_returns_404_with_expected_message() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    login_admin(&core).await;

    let (st, body) = call(&core, "POST", "/api/v1/alerts/does-not-exist/ack", Value::Null).await;
    assert_eq!(st, 404, "{body}");
    assert_eq!(body["error"], "告警不存在");
}

#[tokio::test]
async fn alerts_require_auth_and_viewer_cannot_ack() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    insert_alert(&core, "a1", "active", "critical", "2026-01-01T00:00:00.000Z").await;

    // Unauthenticated.
    assert_eq!(call(&core, "GET", "/api/v1/alerts", Value::Null).await.0, 401);
    let (st_unauth_ack, _) = call(&core, "POST", "/api/v1/alerts/a1/ack", Value::Null).await;
    assert_eq!(st_unauth_ack, 401);

    // Viewer: can read, cannot ack (global RBAC returns 403 before handler runs).
    create_viewer(&core, "viewer-user-1", "viewer1").await;
    login_as_user_id(&core, "viewer-user-1").await;
    let (st_v_get, b_v_get) = call(&core, "GET", "/api/v1/alerts", Value::Null).await;
    assert_eq!(st_v_get, 200, "{b_v_get}");
    assert_eq!(ids_of(&b_v_get), vec!["a1"]);

    let (st_v_ack, b_v_ack) = call(&core, "POST", "/api/v1/alerts/a1/ack", Value::Null).await;
    assert_eq!(st_v_ack, 403, "{b_v_ack}");

    let status_in_db = core
        .db
        .run(|conn| {
            Ok(get_one(conn, "SELECT status FROM alerts WHERE id = 'a1'", &[])?
                .unwrap()["status"]
                .as_str()
                .unwrap()
                .to_string())
        })
        .await
        .unwrap();
    assert_eq!(status_in_db, "active", "failed ack attempts must not mutate DB");
}
