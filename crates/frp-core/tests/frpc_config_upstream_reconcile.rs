use frp_core::db::{get_one, run_sql, NodeConnInput};
use frp_core::frp::service::reconcile_frpc_upstream_from_config;
use frp_core::runtime::{CoreRuntimeConfig, RuntimeCore};
use serde_json::json;
use std::sync::Arc;

async fn make_core(tmp: &tempfile::TempDir) -> Arc<RuntimeCore> {
    let cfg = CoreRuntimeConfig {
        admin_password: String::new(),
        seed_demo: false,
        start_monitor: false,
        expose_internal_errors: true,
        ..Default::default()
    };
    RuntimeCore::open(tmp.path().join("frpmesh.db"), tmp.path(), cfg)
        .await
        .unwrap()
}

async fn spawn_config_server(content: &'static str) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf).await;
                let body = serde_json::to_string(&json!({ "content": content })).unwrap();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });
    format!("http://127.0.0.1:{}", addr.port())
}

#[tokio::test]
async fn reconcile_updates_frpc_to_frps_from_its_config_file() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    let endpoint = spawn_config_server(
        "serverAddr = \"frps-b.example.com\"\nserverPort = 7001\nclientID = \"new-client\"\n",
    )
    .await;

    core.db
        .run(|conn| {
            let ts = "2026-12-30T00:00:00.000Z";
            for (id, name, addr, port) in [
                ("f1", "frps-a", "frps-a.example.com", 7000),
                ("f2", "frps-b", "frps-b.example.com", 7001),
            ] {
                run_sql(
                    conn,
                    "INSERT INTO nodes (id, cluster_id, kind, name, endpoint, username, timeout_ms, server_addr, server_port, created_at, updated_at) VALUES (?1, 'default-pool', 'frps', ?2, ?3, 'admin', 6000, ?4, ?5, ?6, ?6)",
                    &[json!(id), json!(name), json!(format!("http://{addr}:7500")), json!(addr), json!(port), json!(ts)],
                )?;
            }
            run_sql(
                conn,
                "INSERT INTO nodes (id, cluster_id, kind, name, endpoint, username, timeout_ms, server_addr, server_port, client_id, upstream_node_id, created_at, updated_at) VALUES ('m1', 'default-pool', 'frpc', 'm1', ?1, 'admin', 6000, 'frps-a.example.com', 7000, 'old-client', 'f1', ?2, ?2)",
                &[json!("http://127.0.0.1:7400"), json!(ts)],
            )?;
            Ok(())
        })
        .await
        .unwrap();

    let conn = NodeConnInput {
        id: "m1".to_string(),
        kind: "frpc".to_string(),
        name: "m1".to_string(),
        endpoint,
        username: "admin".to_string(),
        timeout_ms: 2000,
        ..Default::default()
    };

    let changed = reconcile_frpc_upstream_from_config(&core, "m1", &conn)
        .await
        .unwrap();
    assert!(changed);

    let row = core
        .db
        .run(|db| {
            Ok(get_one(db, "SELECT * FROM nodes WHERE id = 'm1'", &[])?.unwrap())
        })
        .await
        .unwrap();
    assert_eq!(row.get("upstream_node_id"), Some(&json!("f2")));
    assert_eq!(row.get("server_addr"), Some(&json!("frps-b.example.com")));
    assert_eq!(row.get("server_port"), Some(&json!(7001)));
    assert_eq!(row.get("client_id"), Some(&json!("new-client")));

    // 配置与当前上游一致后不再重复写入
    let changed_again = reconcile_frpc_upstream_from_config(&core, "m1", &conn)
        .await
        .unwrap();
    assert!(!changed_again);

    // 配置指向未纳管 frps 时不改动现有拓扑关系
    let conn_unmanaged = NodeConnInput {
        endpoint: spawn_config_server("serverAddr = \"unknown.example.com\"\nserverPort = 7000\n").await,
        ..conn.clone()
    };
    let changed_unknown = reconcile_frpc_upstream_from_config(&core, "m1", &conn_unmanaged)
        .await
        .unwrap();
    assert!(!changed_unknown);
}
