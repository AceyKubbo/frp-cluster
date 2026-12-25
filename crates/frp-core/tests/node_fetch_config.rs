use base64::Engine;
use std::sync::{Arc, Mutex};

use frp_core::api::{handle, session_state_for_token, ApiRequest};
use frp_core::db::get_one;
use frp_core::runtime::{CoreRuntimeConfig, RuntimeCore};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

struct MockFrpcAdmin {
    base_url: String,
    body: Arc<Mutex<String>>,
    content_type: Arc<Mutex<String>>,
    last_auth: Arc<Mutex<String>>,
}

async fn spawn_frpc_admin(initial_body: &str, content_type: &str) -> Arc<MockFrpcAdmin> {
    let body = Arc::new(Mutex::new(initial_body.to_string()));
    let ct = Arc::new(Mutex::new(content_type.to_string()));
    let last_auth = Arc::new(Mutex::new(String::new()));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let body_bg = body.clone();
    let ct_bg = ct.clone();
    let auth_bg = last_auth.clone();

    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let body_bg = body_bg.clone();
            let ct_bg = ct_bg.clone();
            let auth_bg = auth_bg.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req_text = String::from_utf8_lossy(&buf[..n]).to_string();
                if req_text.starts_with("GET /api/config ") {
                    for line in req_text.lines() {
                        if line.to_ascii_lowercase().starts_with("authorization:") {
                            *auth_bg.lock().unwrap() = line["authorization:".len()..].trim().to_string();
                        }
                    }
                    let b = body_bg.lock().unwrap().clone();
                    let c = ct_bg.lock().unwrap().clone();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: {c}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}",
                        b.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                } else {
                    let b = "{}";
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}",
                        b.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                }
                let _ = sock.shutdown().await;
            });
        }
    });

    Arc::new(MockFrpcAdmin {
        base_url: format!("http://{addr}"),
        body,
        content_type: ct,
        last_auth,
    })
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
    *core.session.write().await = Some(session_state_for_token("test-token".to_string(), admin_id));
}

async fn post_json(core: &Arc<RuntimeCore>, path: &str, body: Value) -> frp_core::api::ApiResponse {
    let req = ApiRequest::new("POST", &format!("/api/v1{path}")).with_body(body);
    handle(core.clone(), req).await
}

#[tokio::test]
async fn fetch_config_reads_unsaved_frpc_toml_and_parses_topology_fields() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    login_admin(&core).await;

    let admin = spawn_frpc_admin(
        "serverAddr = \"101.42.18.21\"\nserverPort = 17000\nclientID = \"shop-sh-01\"\n",
        "text/plain; charset=utf-8",
    )
    .await;

    let res = post_json(
        &core,
        "/nodes/fetch-config",
        json!({
            "kind": "frpc",
            "endpoint": admin.base_url,
            "username": "admin",
            "password": "admin-pw",
        }),
    )
    .await;

    assert_eq!(res.status, 200, "{}", res.body);
    assert_eq!(res.body["ok"], true);
    assert_eq!(res.body["source"], "api");
    assert_eq!(res.body["serverAddr"], "101.42.18.21");
    assert_eq!(res.body["serverPort"], 17000);
    assert_eq!(res.body["clientId"], "shop-sh-01");
    assert!(res.body.get("content").is_none(), "raw config must not be returned");
    assert!(
        !admin.last_auth.lock().unwrap().is_empty(),
        "admin credentials should be sent to frpc webServer"
    );
}

#[tokio::test]
async fn fetch_config_reuses_saved_node_password_when_node_id_given() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    login_admin(&core).await;

    let admin = spawn_frpc_admin(
        "[common]\nserver_addr = frps2.example.com\nserver_port = 31000\nclient_id = ini-cli\n",
        "text/plain",
    )
    .await;

    let created = post_json(
        &core,
        "/nodes",
        json!({
            "kind": "frpc",
            "name": "saved-frpc",
            "endpoint": admin.base_url,
            "username": "saved-user",
            "password": "saved-secret",
        }),
    )
    .await;
    assert_eq!(created.status, 201, "{}", created.body);
    let node_id = created.body["id"].as_str().unwrap().to_string();

    let res = post_json(
        &core,
        "/nodes/fetch-config",
        json!({ "kind": "frpc", "nodeId": node_id }),
    )
    .await;

    assert_eq!(res.status, 200, "{}", res.body);
    assert_eq!(res.body["serverAddr"], "frps2.example.com");
    assert_eq!(res.body["serverPort"], 31000);
    assert_eq!(res.body["clientId"], "ini-cli");

    let expected_auth = format!(
        "Basic {}",
        base64::engine::general_purpose::STANDARD.encode("saved-user:saved-secret")
    );
    assert_eq!(admin.last_auth.lock().unwrap().as_str(), expected_auth);
}

#[tokio::test]
async fn fetch_config_validates_kind_and_missing_server_addr() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    login_admin(&core).await;

    let frps_kind = post_json(
        &core,
        "/nodes/fetch-config",
        json!({ "kind": "frps", "endpoint": "http://127.0.0.1:7500" }),
    )
    .await;
    assert_eq!(frps_kind.status, 400);

    let empty_endpoint = post_json(&core, "/nodes/fetch-config", json!({ "kind": "frpc" })).await;
    assert_eq!(empty_endpoint.status, 400);

    let admin = spawn_frpc_admin("clientID = \"no-server\"\n", "text/plain").await;
    let missing_addr = post_json(
        &core,
        "/nodes/fetch-config",
        json!({ "kind": "frpc", "endpoint": admin.base_url }),
    )
    .await;
    assert_eq!(missing_addr.status, 422, "{}", missing_addr.body);

    // JSON object returned directly from /api/config is also handled.
    *admin.body.lock().unwrap() = r#"{"serverAddr":"10.9.9.9","serverPort":17001,"clientID":"json-c"}"#.to_string();
    *admin.content_type.lock().unwrap() = "application/json".to_string();
    let json_res = post_json(
        &core,
        "/nodes/fetch-config",
        json!({ "kind": "frpc", "endpoint": admin.base_url }),
    )
    .await;
    assert_eq!(json_res.status, 200, "{}", json_res.body);
    assert_eq!(json_res.body["serverAddr"], "10.9.9.9");
    assert_eq!(json_res.body["serverPort"], 17001);
    assert_eq!(json_res.body["clientId"], "json-c");
}
