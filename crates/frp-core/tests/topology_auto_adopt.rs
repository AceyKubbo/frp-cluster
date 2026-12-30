use async_trait::async_trait;
use frp_core::api::{ApiRequest, ApiResponse};
use frp_core::db::{run_sql, NodeConnInput};
use frp_core::error::CoreResult;
use frp_core::runtime::{CoreRuntimeConfig, NodeProbeTrigger, RuntimeCore};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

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

async fn req(core: &Arc<RuntimeCore>, method: &str, path: &str, body: Value) -> ApiResponse {
    core.request(ApiRequest::new(method, path).with_body(body)).await
}

async fn login_admin(core: &Arc<RuntimeCore>) {
    let cred = core
        .initial_admin_credential()
        .expect("initial admin credential should exist");
    let r = req(
        core,
        "POST",
        "/auth/login",
        json!({ "username": cred.username, "password": cred.password }),
    )
    .await;
    assert_eq!(r.status, 200, "login failed: {}", r.body);
}

struct MockProbe {
    on_test: Arc<dyn Fn(&NodeConnInput) -> CoreResult<Value> + Send + Sync>,
    on_refresh: Arc<dyn Fn(&str) -> CoreResult<Value> + Send + Sync>,
    test_inputs: Mutex<Vec<NodeConnInput>>,
}

#[async_trait]
impl NodeProbeTrigger for MockProbe {
    async fn test_connection(&self, conn: &NodeConnInput) -> CoreResult<Value> {
        self.test_inputs.lock().unwrap().push(conn.clone());
        (self.on_test)(conn)
    }

    async fn refresh_node(&self, node_id: &str, _broadcast: bool) -> CoreResult<Value> {
        (self.on_refresh)(node_id)
    }

    async fn refresh_all(&self, _concurrency: usize) -> CoreResult<Value> {
        Ok(json!({ "ok": true }))
    }
}

#[tokio::test]
async fn auto_adopt_prefers_lan_address_then_falls_back_to_tunnel() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    login_admin(&core).await;

    let frps_clients = json!([
        {
            "key": "kb-lan",
            "clientID": "unmanaged-b",
            "runID": "unmanaged-b",
            "user": "",
            "hostname": "branch-b",
            "clientIP": "10.1.1.102",
            "version": "0.61.0",
            "wireProtocol": "tcp",
            "online": true,
        },
        {
            "key": "kc-lan-fail",
            "clientID": "unmanaged-c",
            "runID": "unmanaged-c",
            "user": "",
            "hostname": "branch-c",
            "clientIP": "10.1.1.103",
            "version": "0.61.0",
            "wireProtocol": "tcp",
            "online": true,
        },
        {
            "key": "kd-tunnel",
            "clientID": "unmanaged-d",
            "runID": "unmanaged-d",
            "user": "",
            "hostname": "branch-d",
            "clientIP": "203.0.113.9",
            "version": "0.61.0",
            "wireProtocol": "tcp",
            "online": true,
        },
        {
            "key": "k-off",
            "clientID": "offline-c",
            "runID": "offline-c",
            "user": "",
            "hostname": "off-host",
            "clientIP": "10.1.1.104",
            "version": "0.61.0",
            "wireProtocol": "tcp",
            "online": false,
        }
    ])
    .to_string();

    let proxy = |name: &str, cid: &str, remote: i64| {
        json!({
            "name": name,
            "type": "tcp",
            "status": "online",
            "localAddr": "127.0.0.1:7400",
            "remoteAddr": format!(":{remote}"),
            "localPort": 7400,
            "remotePort": remote,
            "curConns": 0,
            "clientId": cid,
            "user": "",
        })
    };
    let frps_proxies = json!([
        proxy("frpc-admin", "unmanaged-b", 17400),
        proxy("frpc-admin", "unmanaged-c", 17401),
        proxy("frpc-admin", "unmanaged-d", 17402),
    ])
    .to_string();

    core.db
        .run(move |conn| {
            let ts = "2026-12-30T00:00:00.000Z";
            run_sql(
                conn,
                "INSERT INTO nodes (id, cluster_id, kind, name, endpoint, username, timeout_ms, server_addr, server_port, client_id, upstream_node_id, created_at, updated_at) VALUES ('f1', 'default-pool', 'frps', 'frps-prod', 'http://127.0.0.1:7500', 'admin', 6000, 'frps-a.example.com', 7000, '', NULL, ?1, ?2)",
                &[json!(ts), json!(ts)],
            )?;
            run_sql(
                conn,
                "INSERT INTO node_states (node_id, status, latency_ms, version, checked_at, summary_json, server_info_json, proxies_json, clients_json) VALUES ('f1', 'online', 12, '0.61.0', ?1, '{}', '{\"bindPort\":7000,\"serverAddr\":\"frps-a.example.com\"}', ?2, ?3)",
                &[json!(ts), json!(frps_proxies), json!(frps_clients)],
            )?;
            Ok(())
        })
        .await
        .unwrap();

    let mock = Arc::new(MockProbe {
        on_test: Arc::new(|conn| {
            let ok = conn.endpoint == "http://10.1.1.102:7400"
                || conn.endpoint == "http://127.0.0.1:17402";
            Ok(json!({
                "ok": ok,
                "latencyMs": if ok { json!(8) } else { Value::Null },
                "message": if ok { "连接成功" } else { "dial timeout" },
            }))
        }),
        on_refresh: Arc::new(|_| Ok(json!({ "ok": true }))),
        test_inputs: Mutex::new(Vec::new()),
    });
    core.set_node_probe_trigger(mock.clone());

    let res = req(
        &core,
        "POST",
        "/nodes/auto-adopt",
        json!({
            "frpsNodeId": "f1",
            "webServerPort": 7400,
            "username": "admin",
            "password": "pw",
        }),
    )
    .await;
    assert_eq!(res.status, 200, "{}", res.body);
    assert_eq!(res.body["total"], 4);
    assert_eq!(res.body["adopted"], 2);
    assert_eq!(res.body["unreachable"], 1);

    let items = res.body["items"].as_array().unwrap();
    let b = items.iter().find(|x| x["clientId"] == "unmanaged-b").unwrap();
    assert_eq!(b["status"], "adopted");
    assert_eq!(b["source"], "frpc-lan");
    assert_eq!(b["endpoint"], "http://10.1.1.102:7400");
    let b_attempts = b["attempts"].as_array().unwrap();
    assert_eq!(b_attempts.len(), 1, "局域网地址可达时不应再探测隧道");
    assert_eq!(b_attempts[0]["source"], "frpc-lan");

    let c = items.iter().find(|x| x["clientId"] == "unmanaged-c").unwrap();
    assert_eq!(c["status"], "unreachable");
    let c_attempts = c["attempts"].as_array().unwrap();
    assert_eq!(c_attempts.len(), 2, "局域网不可达后应回退探测 frps 管理隧道");
    assert_eq!(c_attempts[0]["source"], "frpc-lan");
    assert_eq!(c_attempts[0]["ok"], false);
    assert_eq!(c_attempts[1]["source"], "frps-tcp-proxy");

    let d = items.iter().find(|x| x["clientId"] == "unmanaged-d").unwrap();
    assert_eq!(d["status"], "adopted");
    assert_eq!(d["source"], "frps-tcp-proxy");
    assert_eq!(d["endpoint"], "http://127.0.0.1:17402");
    let d_attempts = d["attempts"].as_array().unwrap();
    assert_eq!(d_attempts.len(), 1, "公网 clientIP 不应作为局域网地址尝试");

    let off = items.iter().find(|x| x["clientId"] == "offline-c").unwrap();
    assert_eq!(off["status"], "offline");

    // 新节点已纳管，包含上游、局域网标签与凭据
    let nodes = req(&core, "GET", "/nodes", Value::Null).await;
    let list = nodes.body.as_array().unwrap();
    assert_eq!(list.len(), 3, "1 frps + 2 自动纳管 frpc");
    let nb = list.iter().find(|n| n["clientId"] == "unmanaged-b").unwrap();
    assert_eq!(nb["endpoint"], "http://10.1.1.102:7400");
    assert_eq!(nb["upstreamNodeId"], "f1");
    assert_eq!(nb["serverAddr"], "frps-a.example.com");
    assert_eq!(nb["serverPort"], 7000);
    assert_eq!(nb["hasPassword"], true);
    let tags = nb["tags"].as_array().unwrap();
    assert!(tags.iter().any(|t| t == "自动拓扑"));
    assert!(tags.iter().any(|t| t == "局域网直连"));
    let nd = list.iter().find(|n| n["clientId"] == "unmanaged-d").unwrap();
    let d_tags = nd["tags"].as_array().unwrap();
    assert!(d_tags.iter().any(|t| t == "frps直连"));

    // 已纳管客户端不再重复自动纳管
    let res2 = req(
        &core,
        "POST",
        "/nodes/auto-adopt",
        json!({ "frpsNodeId": "f1", "username": "admin", "password": "pw" }),
    )
    .await;
    assert_eq!(res2.status, 200, "{}", res2.body);
    assert_eq!(res2.body["adopted"], 0);
    assert_eq!(res2.body["total"], 2, "只剩不可达客户端与离线客户端未纳管");

    // 验证测试输入携带统一凭据与局域网候选地址
    let inputs = mock.test_inputs.lock().unwrap();
    assert!(inputs
        .iter()
        .any(|i| i.endpoint == "http://10.1.1.102:7400" && i.username == "admin" && i.password == "pw"));
    assert!(inputs
        .iter()
        .any(|i| i.endpoint == "http://10.1.1.103:7400" && i.kind == "frpc"));
}
