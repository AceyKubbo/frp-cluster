use frp_core::db::{all_sql, get_one, rows::*, run_sql, DbHandle};
use serde_json::json;
use std::sync::Arc;

#[tokio::test]
async fn schema_creates_eleven_tables_and_default_pool() {
    let tmp = tempfile::tempdir().unwrap();
    let db = DbHandle::open(tmp.path().join("test.db")).unwrap();
    let tables = db
        .run(|conn| {
            all_sql(
                conn,
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
                &[],
            )
        })
        .await
        .unwrap();
    let names: Vec<String> = tables
        .iter()
        .filter_map(|r| r.get("name").and_then(|v| v.as_str()).map(|s| s.to_string()))
        .collect();
    for expected in [
        "alerts",
        "audit_logs",
        "batch_job_items",
        "batch_jobs",
        "clusters",
        "config_backups",
        "metric_samples",
        "node_states",
        "nodes",
        "settings",
        "users",
    ] {
        assert!(names.iter().any(|n| n == expected), "missing table {expected}");
    }
    let clusters = db.run(|conn| list_clusters_dto(conn)).await.unwrap();
    assert_eq!(clusters.len(), 1);
    assert_eq!(clusters[0].id, "default-pool");
    assert_eq!(clusters[0].name, "默认资源池");
    assert_eq!(clusters[0].is_default, Some(true));

    // Reopen is idempotent.
    drop(db);
    let db2 = DbHandle::open(tmp.path().join("test.db")).unwrap();
    let clusters2 = db2.run(|conn| list_clusters_dto(conn)).await.unwrap();
    assert_eq!(clusters2.len(), 1);
}

#[tokio::test]
async fn concurrent_jobs_and_transactions_are_atomic() {
    let tmp = tempfile::tempdir().unwrap();
    let db = DbHandle::open(tmp.path().join("conc.db")).unwrap();
    let mut handles = Vec::new();
    for i in 0..32 {
        let db = db.clone();
        handles.push(tokio::spawn(async move {
            db.run(move |conn| {
                run_sql(
                    conn,
                    "INSERT INTO settings (key, value_json) VALUES (?1, ?2)",
                    &[json!(format!("k{i}")), json!(i.to_string())],
                )?;
                get_one(conn, "SELECT value_json FROM settings WHERE key = ?1", &[json!(format!("k{i}"))])
            })
            .await
            .unwrap()
            .unwrap()
        }));
    }
    for (i, h) in handles.into_iter().enumerate() {
        let row = h.await.unwrap();
        assert_eq!(row["value_json"], json!(i.to_string()));
    }

    let res: frp_core::CoreResult<()> = db
        .run(|conn| {
            let tx = conn.transaction()?;
            run_sql(&tx, "INSERT INTO settings (key, value_json) VALUES ('tx-a', '1')", &[])?;
            return Err(frp_core::CoreError::internal("force rollback"));
            #[allow(unreachable_code)]
            tx.commit()?;
            Ok(())
        })
        .await;
    assert!(res.is_err());
    let row = db
        .run(|conn| get_one(conn, "SELECT * FROM settings WHERE key = 'tx-a'", &[]))
        .await
        .unwrap();
    assert!(row.is_none());

    // Dry-run style rollback returning computed value.
    let val = db
        .run(|conn| {
            let tx = conn.transaction()?;
            run_sql(&tx, "INSERT INTO settings (key, value_json) VALUES ('dry-1', 'x')", &[])?;
            tx.rollback()?;
            Ok("computed".to_string())
        })
        .await
        .unwrap();
    assert_eq!(val, "computed");
    let absent = db
        .run(|conn| get_one(conn, "SELECT * FROM settings WHERE key = 'dry-1'", &[]))
        .await
        .unwrap();
    assert!(absent.is_none());
}

#[tokio::test]
async fn node_row_mapping_and_state_upsert_preserve_optional_semantics() {
    let tmp = tempfile::tempdir().unwrap();
    let db = DbHandle::open(tmp.path().join("nodes.db")).unwrap();
    let sec = frp_core::security::SecurityContext::for_data_dir(tmp.path());
    db.run({
        let sec = sec.clone();
        move |conn| {
            let enc = frp_core::security::encrypt_secret("pw-中文", &sec)?;
            run_sql(
                conn,
                "INSERT INTO nodes (id, cluster_id, kind, name, endpoint, username, password_enc, timeout_ms, ssh_port, created_at, updated_at)
                 VALUES ('n1', 'default-pool', 'frps', 'node1', 'http://127.0.0.1:7500', 'admin', ?1, 6000, 22, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
                &[json!(enc)],
            )?;
            upsert_node_state(
                conn,
                "n1",
                &json!({"status": "online", "latencyMs": 15, "capabilities": {"api": true}}),
            )?;
            Ok(())
        }
    })
    .await
    .unwrap();

    let n1 = db.run(|conn| get_node_dto(conn, "n1")).await.unwrap().unwrap();
    assert_eq!(n1.status, "online");
    assert_eq!(n1.latency_ms, Some(15));
    assert_eq!(n1.capabilities.store_visitor, Some(false));
    assert_eq!(n1.capabilities.api, true);
    assert_eq!(n1.has_password, true);
    assert!(n1.upstream_node_id.is_none());

    let dto_json = serde_json::to_value(&n1).unwrap();
    assert_eq!(dto_json.get("clusterColor"), Some(&json!("#35d6c1")), "default pool color flows to clusterColor");
    assert!(dto_json.get("serverPort").is_some(), "serverPort must be serialized as null");
    assert!(dto_json.get("upstreamNodeId").is_some());
    assert!(dto_json.get("capabilities").unwrap().get("storeVisitor").is_some());

    // Partial update without latencyMs keeps 15; explicit null clears to null.
    db.run(|conn| upsert_node_state(conn, "n1", &json!({"status": "offline"})))
        .await
        .unwrap();
    let n2 = db.run(|conn| get_node_dto(conn, "n1")).await.unwrap().unwrap();
    assert_eq!(n2.latency_ms, Some(15));
    assert_eq!(n2.capabilities.api, true);

    db.run(|conn| upsert_node_state(conn, "n1", &json!({"status": "offline", "latencyMs": null})))
        .await
        .unwrap();
    let n3 = db.run(|conn| get_node_dto(conn, "n1")).await.unwrap().unwrap();
    assert_eq!(n3.latency_ms, None);

    let conn_input = db
        .run({
            let sec = sec.clone();
            move |conn| {
                let raw = get_node_raw(conn, "n1")?.unwrap();
                Ok(row_to_conn_input(&raw, &sec))
            }
        })
        .await
        .unwrap();
    assert_eq!(conn_input.password, "pw-中文");

    let _ = Arc::new(db);
}
