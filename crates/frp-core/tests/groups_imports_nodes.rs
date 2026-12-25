use async_trait::async_trait;
use frp_core::api::{ApiRequest, ApiResponse};
use frp_core::db::rows::get_node_raw;
use frp_core::db::{run_sql, NodeConnInput};
use frp_core::error::{CoreError, CoreResult};
use frp_core::runtime::{CoreRuntimeConfig, NodeProbeTrigger, RuntimeCore};
use frp_core::security::decrypt_secret;
use frp_core::services::groups::{create_group_by_name, resolve_cluster_for_node};
use frp_core::services::imports::parse_csv_text;
use frp_core::services::nodes::{
    build_conn_input_for_test, insert_node_record, update_node_record, InsertNodeOutcome,
    NodeRecordOptions,
};
use serde_json::{json, Map, Value};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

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
    core.request(ApiRequest::new(method, path).with_body(body))
        .await
}

async fn req_q(
    core: &Arc<RuntimeCore>,
    method: &str,
    path: &str,
    query: Value,
    body: Value,
) -> ApiResponse {
    core.request(
        ApiRequest::new(method, path)
            .with_query(query)
            .with_body(body),
    )
    .await
}

async fn call(core: &Arc<RuntimeCore>, method: &str, path: &str, body: Value) -> (u16, Value) {
    let r = req(core, method, path, body).await;
    (r.status, r.body)
}

async fn login_as(core: &Arc<RuntimeCore>, username: &str, pw: &str) {
    let r = req(
        core,
        "POST",
        "/auth/login",
        json!({ "username": username, "password": pw }),
    )
    .await;
    assert_eq!(r.status, 200, "login failed: {}", r.body);
}

async fn login_admin(core: &Arc<RuntimeCore>) {
    let cred = core
        .initial_admin_credential()
        .expect("initial admin credential should exist");
    login_as(core, &cred.username, &cred.password).await;
}

fn must_obj(v: &Value) -> &Map<String, Value> {
    v.as_object().expect("expected JSON object")
}

fn default_test_trigger_fn() -> Arc<dyn Fn(&NodeConnInput) -> CoreResult<Value> + Send + Sync> {
    Arc::new(|_| {
        Ok(json!({
            "ok": true,
            "latencyMs": 7,
            "version": "0.61.0",
            "capabilities": { "api": true },
            "message": "连接成功",
        }))
    })
}

struct MockProbe {
    on_test: Arc<dyn Fn(&NodeConnInput) -> CoreResult<Value> + Send + Sync>,
    on_refresh: Arc<dyn Fn(&str) -> CoreResult<Value> + Send + Sync>,
    test_inputs: Mutex<Vec<NodeConnInput>>,
    refresh_calls: Mutex<Vec<(String, bool)>>,
}

impl MockProbe {
    fn new(
        on_test: Option<Arc<dyn Fn(&NodeConnInput) -> CoreResult<Value> + Send + Sync>>,
        on_refresh: Arc<dyn Fn(&str) -> CoreResult<Value> + Send + Sync>,
    ) -> Arc<Self> {
        Arc::new(Self {
            on_test: on_test.unwrap_or_else(default_test_trigger_fn),
            on_refresh,
            test_inputs: Mutex::new(Vec::new()),
            refresh_calls: Mutex::new(Vec::new()),
        })
    }
}

#[async_trait]
impl NodeProbeTrigger for MockProbe {
    async fn test_connection(&self, conn: &NodeConnInput) -> CoreResult<Value> {
        self.test_inputs.lock().unwrap().push(conn.clone());
        (self.on_test)(conn)
    }

    async fn refresh_node(&self, node_id: &str, broadcast: bool) -> CoreResult<Value> {
        self.refresh_calls
            .lock()
            .unwrap()
            .push((node_id.to_string(), broadcast));
        (self.on_refresh)(node_id)
    }

    async fn refresh_all(&self, _concurrency: usize) -> CoreResult<Value> {
        Ok(json!({ "ok": true }))
    }
}

fn refresh_ok_by_name(db_path: PathBuf, latency: i64) -> Arc<dyn Fn(&str) -> CoreResult<Value> + Send + Sync> {
    Arc::new(move |node_id: &str| {
        let conn = rusqlite::Connection::open(&db_path).map_err(|e| CoreError::internal(e.to_string()))?;
        let name: String = conn
            .query_row("SELECT name FROM nodes WHERE id = ?1", [node_id], |r| r.get(0))
            .unwrap_or_default();
        if name.contains("unreachable") {
            Ok(json!({
                "ok": false,
                "message": "dial tcp timeout",
                "node": { "error": "dial tcp timeout", "latencyMs": Value::Null },
            }))
        } else {
            Ok(json!({
                "ok": true,
                "message": "探测成功",
                "node": { "name": name, "latencyMs": latency, "error": "" },
            }))
        }
    })
}

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------

#[tokio::test]
async fn initial_default_pool_and_unauthenticated_guard() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;

    let unauth = req(&core, "GET", "/clusters", Value::Null).await;
    assert_eq!(unauth.status, 401);

    let bad_login = req(
        &core,
        "POST",
        "/auth/login",
        json!({ "username": "admin", "password": "wrong" }),
    )
    .await;
    assert_eq!(bad_login.status, 401);

    login_admin(&core).await;
    let (st, body) = call(&core, "GET", "/clusters", Value::Null).await;
    assert_eq!(st, 200);
    let arr = body.as_array().unwrap();
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["id"], "default-pool");
    assert_eq!(arr[0]["name"], "默认资源池");
    assert_eq!(arr[0]["isDefault"], true);
    assert_eq!(arr[0]["environment"], "");
    assert_eq!(arr[0]["region"], "");
    assert_eq!(arr[0]["nodeCount"], 0);

    let (nst, nb) = call(&core, "GET", "/nodes", Value::Null).await;
    assert_eq!(nst, 200);
    assert_eq!(nb, json!([]));
}

#[tokio::test]
async fn groups_crud_validation_and_default_protection() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    login_admin(&core).await;

    let (st, b) = call(&core, "POST", "/clusters", json!({ "name": "   " })).await;
    assert_eq!(st, 400);
    assert_eq!(b["error"], "分组名称不能为空");

    let (st, g1) = call(
        &core,
        "POST",
        "/clusters",
        json!({ "name": "华东骨干", "description": "desc", "color": "#112233", "tags": "a, b,a" }),
    )
    .await;
    assert_eq!(st, 200, "{g1}");
    let g1_id = g1["id"].as_str().unwrap().to_string();
    assert_eq!(g1["name"], "华东骨干");
    assert_eq!(g1["description"], "desc");
    assert_eq!(g1["color"], "#112233");
    assert_eq!(g1["tags"], json!(["a", "b"]));
    assert_eq!(g1["environment"], "");
    assert_eq!(g1["region"], "");
    assert_eq!(g1["isDefault"], false);

    let (st, b) = call(&core, "POST", "/clusters", json!({ "name": "华东骨干" })).await;
    assert_eq!(st, 409);
    assert_eq!(b["error"], "同名分组已存在");

    let (st, b) = call(&core, "POST", "/clusters", json!({ "name": "默认资源池" })).await;
    assert_eq!(st, 409);
    assert_eq!(b["error"], "默认资源池已内置，无需重复创建");

    let (_, g2) = call(
        &core,
        "POST",
        "/clusters",
        json!({ "name": "颜色默认组", "color": "not-a-color" }),
    )
    .await;
    let c2 = g2["color"].as_str().unwrap();
    assert_eq!(c2.len(), 7);
    assert!(c2.starts_with('#'));

    let (_, list) = call(&core, "GET", "/clusters", Value::Null).await;
    let list_arr = list.as_array().unwrap();
    assert_eq!(list_arr.len(), 3);
    assert_eq!(list_arr[0]["id"], "default-pool");
    assert_eq!(list_arr[1]["id"], json!(g1_id));

    // PATCH
    let (st, upd) = call(
        &core,
        "PATCH",
        &format!("/clusters/{g1_id}"),
        json!({ "name": "华东骨干-2", "tags": ["骨干"], "description": "d2", "color": "invalid" }),
    )
    .await;
    assert_eq!(st, 200, "{upd}");
    assert_eq!(upd["name"], "华东骨干-2");
    assert_eq!(upd["description"], "d2");
    assert_eq!(upd["color"], "#112233");
    assert_eq!(upd["tags"], json!(["骨干"]));

    let (st, b) = call(&core, "PATCH", &format!("/clusters/{g1_id}"), json!({ "name": "" })).await;
    assert_eq!(st, 400);
    assert_eq!(b["error"], "分组名称不能为空");

    let (st, b) = call(
        &core,
        "PATCH",
        &format!("/clusters/{g1_id}"),
        json!({ "name": "默认资源池" }),
    )
    .await;
    assert_eq!(st, 409);
    assert_eq!(b["error"], "默认资源池为系统内置分组，请使用其他名称");

    let (st, b) = call(
        &core,
        "PATCH",
        "/clusters/default-pool",
        json!({ "name": "改名" }),
    )
    .await;
    assert_eq!(st, 400);
    assert_eq!(b["error"], "默认资源池名称不可修改");

    let (st, def_upd) = call(
        &core,
        "PATCH",
        "/clusters/default-pool",
        json!({ "description": "新描述", "color": "#aabbcc", "tags": ["内置"] }),
    )
    .await;
    assert_eq!(st, 200, "{def_upd}");
    assert_eq!(def_upd["name"], "默认资源池");
    assert_eq!(def_upd["description"], "新描述");
    assert_eq!(def_upd["color"], "#aabbcc");
    assert_eq!(def_upd["tags"], json!(["内置"]));

    // Duplicate rename via PATCH -> 409
    let (_, g3) = call(&core, "POST", "/clusters", json!({ "name": "将被改名冲突" })).await;
    let g3_id = g3["id"].as_str().unwrap().to_string();
    let (st, b) = call(
        &core,
        "PATCH",
        &format!("/clusters/{g3_id}"),
        json!({ "name": "华东骨干-2" }),
    )
    .await;
    assert_eq!(st, 409);
    assert_eq!(b["error"], "同名分组已存在");

    assert_eq!(req(&core, "DELETE", "/clusters/default-pool", Value::Null).await.status, 400);
    let (st, b) = call(&core, "PATCH", "/clusters/missing-id", json!({ "description": "x" })).await;
    assert_eq!(st, 404);
    assert_eq!(b["error"], "分组不存在");
    assert_eq!(req(&core, "DELETE", "/clusters/missing-id", Value::Null).await.status, 404);

    let (st, del) = call(&core, "DELETE", &format!("/clusters/{g3_id}"), Value::Null).await;
    assert_eq!(st, 200);
    assert_eq!(del, json!({ "ok": true }));

    let audit_rows = core
        .db
        .run(|conn| {
            frp_core::db::all_sql(
                conn,
                "SELECT action, resource_type FROM audit_logs WHERE resource_type = 'cluster' ORDER BY created_at ASC",
                &[],
            )
        })
        .await
        .unwrap();
    let actions: Vec<&str> = audit_rows
        .iter()
        .filter_map(|r| r.get("action").and_then(Value::as_str))
        .collect();
    assert!(actions.contains(&"cluster.create"));
    assert!(actions.contains(&"cluster.update"));
    assert!(actions.contains(&"cluster.delete"));
}

// ---------------------------------------------------------------------------
// Nodes CRUD, filters, delete cleanup
// ---------------------------------------------------------------------------

#[tokio::test]
async fn nodes_create_group_rules_validation_and_encryption() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    login_admin(&core).await;

    let n1 = req(
        &core,
        "POST",
        "/nodes",
        json!({ "kind": "frps", "name": "pool-frps-1", "endpoint": "http://127.0.0.1:19751/" }),
    )
    .await;
    assert_eq!(n1.status, 201, "{}", n1.body);
    let n1_id = n1.body["id"].as_str().unwrap().to_string();
    assert_eq!(n1.body["clusterId"], "default-pool");
    assert_eq!(n1.body["clusterName"], "默认资源池");
    assert_eq!(n1.body["endpoint"], "http://127.0.0.1:19751");
    assert_eq!(n1.body["status"], "unknown");
    assert_eq!(n1.body["haspassword"], false);
    assert_eq!(n1.body["capabilities"]["clearOffline"], true);
    assert_eq!(n1.body["capabilities"]["configRead"], false);
    assert_eq!(n1.body["capabilities"]["storeVisitor"], false);

    let n2 = req(
        &core,
        "POST",
        "/nodes",
        json!({
            "kind": "frpc",
            "name": "pool-frpc-1",
            "endpoint": "http://127.0.0.1:19741",
            "clusterId": "",
            "upstreamNodeId": n1_id,
            "password": "admin-secret",
            "sshEnabled": true,
            "sshPassword": "ssh-secret",
            "tags": ["门店", "核心", "门店"],
        }),
    )
    .await;
    assert_eq!(n2.status, 201, "{}", n2.body);
    assert_eq!(n2.body["clusterId"], "default-pool");
    assert_eq!(n2.body["upstreamNodeId"], json!(n1_id));
    assert_eq!(n2.body["haspassword"], true);
    assert_eq!(n2.body["hasSshSecret"], true);
    assert_eq!(n2.body["tags"], json!(["门店", "核心"]));
    assert_eq!(n2.body["configPath"], "/etc/frp/frpc.toml");
    assert_eq!(n2.body["serviceName"], "frpc");
    assert_eq!(n2.body["sshAuthType"], "password");
    assert_eq!(n2.body["capabilities"]["ssh"], true);
    assert_eq!(n2.body["capabilities"]["configRead"], true);
    assert!(n2.body.get("password").is_none());

    // Verify ciphertext in DB and decryption via SecurityContext.
    let n2_id = n2.body["id"].as_str().unwrap().to_string();
    let raw = core
        .db
        .run(move |conn| get_node_raw(conn, &n2_id).map(|r| r.unwrap()))
        .await
        .unwrap();
    let pw_enc = raw["password_enc"].as_str().unwrap().to_string();
    assert!(!pw_enc.is_empty() && pw_enc != "admin-secret");
    assert_eq!(decrypt_secret(&pw_enc, &core.security).unwrap(), "admin-secret");
    let ssh_pw_enc = raw["ssh_password_enc"].as_str().unwrap();
    assert_eq!(decrypt_secret(ssh_pw_enc, &core.security).unwrap(), "ssh-secret");

    // Non-existent group on single create -> 400
    let (st, b) = call(
        &core,
        "POST",
        "/nodes",
        json!({ "kind": "frpc", "name": "bad-group-node", "endpoint": "http://127.0.0.1:19742", "group": "不存在的分组" }),
    )
    .await;
    assert_eq!(st, 400);
    assert_eq!(b["error"], "所属分组不存在：不存在的分组");

    let (st, b) = call(
        &core,
        "POST",
        "/nodes",
        json!({ "kind": "frpc", "name": "bad-gid", "endpoint": "http://127.0.0.1:19742", "groupId": "no-such-gid" }),
    )
    .await;
    assert_eq!(st, 400);
    assert_eq!(b["error"], "所属分组不存在：no-such-gid");

    // Create group then resolve by name via `group`, `clusterId` (name fallback), `groupId`.
    let (_, grp) = call(&core, "POST", "/clusters", json!({ "name": "门店接入组" })).await;
    let grp_id = grp["id"].as_str().unwrap().to_string();
    for (idx, body) in [
        json!({ "kind": "frpc", "name": "g-by-group", "endpoint": "http://127.0.0.1:19801", "group": "门店接入组" }),
        json!({ "kind": "frpc", "name": "g-by-cid-name", "endpoint": "http://127.0.0.1:19802", "clusterId": "门店接入组" }),
        json!({ "kind": "frpc", "name": "g-by-gid", "endpoint": "http://127.0.0.1:19803", "groupId": grp_id }),
    ]
    .into_iter()
    .enumerate()
    {
        let r = req(&core, "POST", "/nodes", body).await;
        assert_eq!(r.status, 201, "case {idx}: {}", r.body);
        assert_eq!(r.body["clusterId"], json!(grp_id), "case {idx}");
    }

    // Validation cases
    let cases = vec![
        (json!({ "kind": "other", "name": "x", "endpoint": "http://127.0.0.1:1" }), "节点类型 kind 必须为 frps 或 frpc"),
        (json!({ "kind": "frps", "name": "  ", "endpoint": "http://127.0.0.1:1" }), "节点名称 name 不能为空"),
        (json!({ "kind": "frps", "name": "a".repeat(121), "endpoint": "http://127.0.0.1:1" }), "节点名称过长（最多 120 字符）"),
        (json!({ "kind": "frps", "name": "x", "endpoint": "" }), "管理地址不能为空"),
        (json!({ "kind": "frps", "name": "x", "endpoint": "ftp://127.0.0.1:1" }), "仅支持 http/https 协议的管理地址"),
        (json!({ "kind": "frps", "name": "x", "endpoint": "not-a-url" }), "管理地址格式不正确"),
        (json!({ "kind": "frps", "name": "x", "endpoint": "http://169.254.169.254/latest" }), "禁止访问云元数据地址（SSRF 防护）"),
        (json!({ "kind": "frpc", "name": "x", "endpoint": "http://127.0.0.1:19001", "upstreamNodeId": "missing-up" }), "指定的上游 frps 节点（upstreamNodeId）不存在"),
        (json!({ "kind": "frpc", "name": "x", "endpoint": "http://127.0.0.1:19002", "sshEnabled": true, "configPath": "/etc/frp/../evil.toml" }), "配置文件路径不合法，必须为以 / 开头且不包含 .. 的安全绝对路径"),
        (json!({ "kind": "frpc", "name": "x", "endpoint": "http://127.0.0.1:19003", "sshEnabled": true, "serviceName": "frpc; rm -rf" }), "系统服务名称不合法"),
    ];
    for (body, expected_msg) in cases {
        let (st, b) = call(&core, "POST", "/nodes", body).await;
        assert_eq!(st, 400, "body expected {expected_msg}, got {b}");
        assert_eq!(b["error"], expected_msg);
    }

    // Duplicate (endpoint, kind) -> 409, same endpoint with other kind -> 201.
    let (st, dup) = call(
        &core,
        "POST",
        "/nodes",
        json!({ "kind": "frps", "name": "pool-frps-dup", "endpoint": "http://127.0.0.1:19751" }),
    )
    .await;
    assert_eq!(st, 409);
    assert_eq!(dup["error"], "相同类型的管理端地址（endpoint）已存在，可改用批量导入覆盖更新");

    let other_kind = req(
        &core,
        "POST",
        "/nodes",
        json!({ "kind": "frpc", "name": "same-ep-other-kind", "endpoint": "http://127.0.0.1:19751" }),
    )
    .await;
    assert_eq!(other_kind.status, 201, "{}", other_kind.body);

    // 120-char name allowed
    let ok120 = req(
        &core,
        "POST",
        "/nodes",
        json!({ "kind": "frps", "name": "b".repeat(120), "endpoint": "http://127.0.0.1:19799" }),
    )
    .await;
    assert_eq!(ok120.status, 201);
}

#[tokio::test]
async fn nodes_update_patch_semantics_and_conflicts() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    login_admin(&core).await;

    let c1 = req(
        &core,
        "POST",
        "/nodes",
        json!({ "kind": "frps", "name": "up-frps", "endpoint": "http://127.0.0.1:20101", "timeoutMs": 5000, "tags": ["a"] }),
    )
    .await;
    assert_eq!(c1.status, 201);
    let frps_id = c1.body["id"].as_str().unwrap().to_string();

    let c2 = req(
        &core,
        "POST",
        "/nodes",
        json!({
            "kind": "frpc", "name": "up-frpc", "endpoint": "http://127.0.0.1:20102",
            "password": "keep-me", "sshPassword": "keep-ssh",
            "tags": ["orig"], "serverAddr": " 1.2.3.4 ", "serverPort": 7000
        }),
    )
    .await;
    let frpc_id = c2.body["id"].as_str().unwrap().to_string();
    let before_enc = core
        .db
        .run({
            let id = frpc_id.clone();
            move |conn| Ok(get_node_raw(conn, &id)?.unwrap()["password_enc"].clone())
        })
        .await
        .unwrap();

    // Partial update keeps unspecified fields and password (empty string also keeps).
    let (st, upd) = call(
        &core,
        "PATCH",
        &format!("/nodes/{frpc_id}"),
        json!({ "name": " renamed ", "kind": "frps", "password": "", "tags": "x, y,x" }),
    )
    .await;
    assert_eq!(st, 200, "{upd}");
    assert_eq!(upd["name"], "renamed");
    assert_eq!(upd["kind"], "frpc");
    assert_eq!(upd["tags"], json!(["x", "y"]));
    assert_eq!(upd["serverAddr"], "1.2.3.4");

    let raw2 = core
        .db
        .run({
            let id = frpc_id.clone();
            move |conn| get_node_raw(conn, &id).map(|r| r.unwrap())
        })
        .await
        .unwrap();
    assert_eq!(raw2["password_enc"], before_enc);
    assert_eq!(
        decrypt_secret(raw2["ssh_password_enc"].as_str().unwrap(), &core.security).unwrap(),
        "keep-ssh"
    );

    // Change password, move group via groupName, clear upstream
    let (_, grp) = call(&core, "POST", "/clusters", json!({ "name": "移动目标组" })).await;
    let grp_id = grp["id"].as_str().unwrap().to_string();
    let (st, moved) = call(
        &core,
        "PATCH",
        &format!("/nodes/{frpc_id}"),
        json!({ "groupName": "移动目标组", "password": "new-pw", "upstreamNodeId": frps_id, "timeoutMs": 100, "serverPort": null }),
    )
    .await;
    assert_eq!(st, 200, "{moved}");
    assert_eq!(moved["clusterId"], json!(grp_id));
    assert_eq!(moved["upstreamNodeId"], json!(frps_id));
    assert_eq!(moved["timeoutMs"], 1000, "timeout clamped to min 1000");
    assert_eq!(moved["serverPort"], Value::Null);

    // Clear group via clusterId: "" -> back to default pool
    let (_, cleared) = call(&core, "PATCH", &format!("/nodes/{frpc_id}"), json!({ "clusterId": "" })).await;
    assert_eq!(cleared["clusterId"], "default-pool");

    // Update non-existent group -> 400
    let (st, b) = call(&core, "PATCH", &format!("/nodes/{frpc_id}"), json!({ "group": "不存在组" })).await;
    assert_eq!(st, 400);
    assert_eq!(b["error"], "所属分组不存在：不存在组");

    // Bad upstream on update (distinct message without （upstreamNodeId）)
    let (st, b) = call(&core, "PATCH", &format!("/nodes/{frpc_id}"), json!({ "upstreamNodeId": "nope" })).await;
    assert_eq!(st, 400);
    assert_eq!(b["error"], "指定的上游 frps 节点不存在");

    // Duplicate endpoint on update -> 409 distinct message
    let (st, b) = call(
        &core,
        "PATCH",
        &format!("/nodes/{frpc_id}"),
        json!({ "kind": "frps", "endpoint": "http://127.0.0.1:20101" }),
    )
    .await;
    assert_eq!(st, 200); // kind stays frpc so (endpoint, frpc) is still unique!
    assert_eq!(b["kind"], "frpc");

    // Create another frpc on another port then collide endpoint on PATCH.
    let c3 = req(
        &core,
        "POST",
        "/nodes",
        json!({ "kind": "frpc", "name": "other-frpc", "endpoint": "http://127.0.0.1:20103" }),
    )
    .await;
    let other_id = c3.body["id"].as_str().unwrap().to_string();
    let (st, b) = call(
        &core,
        "PATCH",
        &format!("/nodes/{other_id}"),
        json!({ "endpoint": "http://127.0.0.1:20102" }),
    )
    .await;
    assert_eq!(st, 409);
    assert_eq!(b["error"], "相同类型的管理端地址（endpoint）已被其他节点使用");

    let (st, b) = call(&core, "PATCH", &format!("/nodes/{frpc_id}"), json!({ "name": " " })).await;
    assert_eq!(st, 400);
    assert_eq!(b["error"], "节点名称不能为空");

    let (st, b) = call(&core, "PATCH", "/nodes/does-not-exist", json!({ "name": "x" })).await;
    assert_eq!(st, 404);
    assert_eq!(b["error"], "节点不存在或已被删除");
}

#[tokio::test]
async fn nodes_list_filters_and_delete_cleanup_and_groups_dissolve() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    login_admin(&core).await;

    let mut rx = core.subscribe();

    let frps = req(
        &core,
        "POST",
        "/nodes",
        json!({ "kind": "frps", "name": "hk-frps-main", "endpoint": "http://127.0.0.1:21001", "tags": ["海外", "骨干"], "serverAddr": "hk.example.com" }),
    )
    .await;
    let frps_id = frps.body["id"].as_str().unwrap().to_string();

    let frpc = req(
        &core,
        "POST",
        "/nodes",
        json!({
            "kind": "frpc", "name": "shop-sh-01", "endpoint": "http://127.0.0.1:21002",
            "group": "门店组", "clientId": "client-shop-01", "serverAddr": "10.0.0.8", "tags": ["门店"],
            "upstreamNodeId": frps_id
        }),
    )
    .await;
    assert_eq!(frpc.status, 201);
    let frpc_id = frpc.body["id"].as_str().unwrap().to_string();
    let shop_group_id = frpc.body["clusterId"].as_str().unwrap().to_string();
    assert_ne!(shop_group_id, "default-pool");

    // GET /nodes filters
    let all = req(&core, "GET", "/nodes", Value::Null).await.body;
    assert_eq!(all.as_array().unwrap().len(), 2);
    assert_eq!(all[0]["id"], json!(frps_id)); // ordered by created_at ASC

    let by_kind = req_q(&core, "GET", "/nodes", json!({ "kind": "frpc" }), Value::Null).await.body;
    assert_eq!(by_kind.as_array().unwrap().len(), 1);
    assert_eq!(by_kind[0]["id"], json!(frpc_id));

    let by_group_name = req_q(
        &core,
        "GET",
        "/nodes",
        json!({ "clusterId": "门店组" }),
        Value::Null,
    )
    .await
    .body;
    assert_eq!(by_group_name.as_array().unwrap().len(), 1);
    assert_eq!(by_group_name[0]["id"], json!(frpc_id));

    let by_group_id_param = req_q(
        &core,
        "GET",
        "/nodes",
        json!({ "groupId": shop_group_id }),
        Value::Null,
    )
    .await
    .body;
    assert_eq!(by_group_id_param.as_array().unwrap().len(), 1);

    let by_tag = req_q(&core, "GET", "/nodes", json!({ "tag": "骨干" }), Value::Null).await.body;
    assert_eq!(by_tag.as_array().unwrap().len(), 1);
    assert_eq!(by_tag[0]["id"], json!(frps_id));

    for q in ["SHOP-SH", "client-shop", "10.0.0.8", "hk.example.com", "门店组"] {
        let res = req_q(&core, "GET", "/nodes", json!({ "q": q }), Value::Null).await.body;
        assert!(!res.as_array().unwrap().is_empty(), "q={q} should match");
    }

    // Move frpc into non-empty group -> DELETE group without moveToDefault -> 409, with moveToDefault -> 200.
    let (st, b) = call(&core, "DELETE", &format!("/clusters/{shop_group_id}"), Value::Null).await;
    assert_eq!(st, 409);
    assert_eq!(
        b["error"],
        "分组内仍有 1 个节点，请先迁移节点；如需解散分组并将节点归入默认资源池，请使用 moveToDefault=true"
    );

    let diss = req(
        &core,
        "DELETE",
        &format!("/clusters/{shop_group_id}?moveToDefault=true"),
        Value::Null,
    )
    .await;
    assert_eq!(diss.status, 200, "{}", diss.body);
    let updated_frpc = req_q(&core, "GET", "/nodes", json!({ "q": "shop-sh-01" }), Value::Null).await.body;
    assert_eq!(updated_frpc[0]["clusterId"], "default-pool");
    let clusters_now = req(&core, "GET", "/clusters", Value::Null).await.body;
    assert!(!clusters_now.as_array().unwrap().iter().any(|c| c["id"] == json!(shop_group_id)));

    // Delete node cleans node_states, metric_samples, unresolved alerts.
    core.db
        .run({
            let fid = frpc_id.clone();
            move |conn| {
                run_sql(
                    conn,
                    "INSERT INTO metric_samples (node_id, ts, traffic_in) VALUES (?1, '2026-01-01T00:00:00.000Z', 10)",
                    &[json!(fid)],
                )?;
                run_sql(
                    conn,
                    "INSERT INTO alerts (id, node_id, node_name, severity, title, status, created_at, updated_at) VALUES ('al-1', ?1, 'n', 'info', 't', 'active', '2026-01-01', '2026-01-01')",
                    &[json!(fid)],
                )?;
                Ok(())
            }
        })
        .await
        .unwrap();

    let del = req(&core, "DELETE", &format!("/nodes/{frpc_id}"), Value::Null).await;
    assert_eq!(del.status, 200);
    assert_eq!(del.body, json!({ "ok": true }));

    let remaining = core
        .db
        .run({
            let fid = frpc_id.clone();
            move |conn| {
                let st = frp_core::db::rows::get_node_state_row(conn, &fid)?;
                let metrics = frp_core::db::all_sql(conn, "SELECT * FROM metric_samples WHERE node_id = ?1", &[json!(fid)])?;
                let alerts = frp_core::db::all_sql(conn, "SELECT * FROM alerts WHERE id = 'al-1'", &[])?;
                Ok((st, metrics.len(), alerts.len()))
            }
        })
        .await
        .unwrap();
    assert!(remaining.0.is_none());
    assert_eq!(remaining.1, 0);
    assert_eq!(remaining.2, 0);

    assert_eq!(req(&core, "DELETE", &format!("/nodes/{frpc_id}"), Value::Null).await.status, 404);

    // Broadcast events observed: nodes/overview/alerts received.
    let mut kinds = Vec::new();
    while let Ok(Ok(ev)) = tokio::time::timeout(Duration::from_millis(50), rx.recv()).await {
        kinds.push(ev.kind);
    }
    assert!(kinds.contains(&"nodes".to_string()), "kinds={kinds:?}");
    assert!(kinds.contains(&"overview".to_string()));
    assert!(kinds.contains(&"alerts".to_string()));
}

// ---------------------------------------------------------------------------
// Node connection test + post-create background probe
// ---------------------------------------------------------------------------

#[tokio::test]
async fn nodes_test_endpoint_contract_and_conn_input_merge() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    login_admin(&core).await;

    // Without trigger -> 200 ok:false
    let no_trigger = req(
        &core,
        "POST",
        "/nodes/test",
        json!({ "kind": "frps", "endpoint": "http://127.0.0.1:22001" }),
    )
    .await;
    assert_eq!(no_trigger.status, 200);
    assert_eq!(no_trigger.body["ok"], false);

    // Build a saved node with credentials to test nodeId merge.
    let saved = req(
        &core,
        "POST",
        "/nodes",
        json!({
            "kind": "frpc", "name": "saved-node", "endpoint": "http://127.0.0.1:22002",
            "username": "saved-user", "password": "saved-pw",
            "sshEnabled": true, "sshHost": "10.0.0.5", "sshPassword": "saved-sshpw",
            "timeoutMs": 8000
        }),
    )
    .await;
    assert_eq!(saved.status, 201);
    let saved_id = saved.body["id"].as_str().unwrap().to_string();

    // Invalid endpoint returns HTTP 200 with ok:false (caught in route), not 400!
    let (st, bad) = call(&core, "POST", "/nodes/test", json!({ "kind": "frps", "endpoint": "bad-url" })).await;
    assert_eq!(st, 200);
    assert_eq!(bad["ok"], false);
    assert_eq!(bad["latencyMs"], Value::Null);
    assert_eq!(bad["version"], "");
    assert_eq!(bad["capabilities"], json!({}));
    assert_eq!(bad["message"], "管理地址格式不正确");

    // Missing nodeId -> HTTP 200 ok:false with exact message
    let (st, missing) = call(&core, "POST", "/nodes/test", json!({ "nodeId": "not-there" })).await;
    assert_eq!(st, 200);
    assert_eq!(missing["ok"], false);
    assert_eq!(missing["message"], "要测试的节点不存在");

    let mock = MockProbe::new(None, Arc::new(|_| Ok(json!({ "ok": true }))));
    core.set_node_probe_trigger(mock.clone());

    // Test existing node without supplying password -> reuses stored decrypted password.
    let ok_res = req(
        &core,
        "POST",
        "/nodes/test",
        json!({ "nodeId": saved_id, "timeoutMs": 1500, "sshUser": "ubuntu" }),
    )
    .await;
    assert_eq!(ok_res.status, 200);
    assert_eq!(ok_res.body["ok"], true);
    assert_eq!(ok_res.body["latencyMs"], 7);

    {
        let captured = mock.test_inputs.lock().unwrap();
        assert_eq!(captured.len(), 1);
        assert_eq!(captured[0].id, saved_id);
        assert_eq!(captured[0].kind, "frpc");
        assert_eq!(captured[0].endpoint, "http://127.0.0.1:22002");
        assert_eq!(captured[0].username, "saved-user");
        assert_eq!(captured[0].password, "saved-pw");
        assert_eq!(captured[0].ssh_password, "saved-sshpw");
        assert_eq!(captured[0].timeout_ms, 1500);
        assert_eq!(captured[0].ssh_user, "ubuntu");
        assert!(captured[0].ssh_enabled);
    }

    // Override password via sshPassword when non-empty.
    let _ = req(
        &core,
        "POST",
        "/nodes/test",
        json!({ "nodeId": saved_id, "password": "override-pw", "sshAuthType": "key", "sshPrivateKey": "KEY" }),
    )
    .await;
    {
        let captured = mock.test_inputs.lock().unwrap();
        assert_eq!(captured[1].password, "override-pw");
        assert_eq!(captured[1].ssh_auth_type, "key");
        assert_eq!(captured[1].ssh_private_key, "KEY");
    }

    // Preview (no nodeId): clamps timeoutMs to [500, 30000], default name '待接入节点', id 'preview'.
    let _ = req(
        &core,
        "POST",
        "/nodes/test",
        json!({ "kind": "frpc", "endpoint": "http://127.0.0.1:22009/", "timeoutMs": 10, "tlsSkipVerify": true }),
    )
    .await;
    {
        let captured = mock.test_inputs.lock().unwrap();
        let last = captured.last().unwrap();
        assert_eq!(last.id, "preview");
        assert_eq!(last.kind, "frpc");
        assert_eq!(last.name, "待接入节点");
        assert_eq!(last.endpoint, "http://127.0.0.1:22009");
        assert_eq!(last.timeout_ms, 500);
        assert!(last.tls_skip_verify);
    }
    let _ = req(
        &core,
        "POST",
        "/nodes/test",
        json!({ "endpoint": "http://127.0.0.1:22009", "timeoutMs": 999999 }),
    )
    .await;
    {
        let captured = mock.test_inputs.lock().unwrap();
        assert_eq!(captured.last().unwrap().timeout_ms, 30000);
        assert_eq!(captured.last().unwrap().kind, "frps");
    }

    // Trigger Err -> HTTP 200 ok:false fallback object.
    let err_mock = MockProbe::new(
        Some(Arc::new(|_| Err(CoreError::bad_request("模拟连接异常")))),
        Arc::new(|_| Ok(json!({}))),
    );
    core.set_node_probe_trigger(err_mock);
    let (st, eb) = call(
        &core,
        "POST",
        "/nodes/test",
        json!({ "endpoint": "http://127.0.0.1:22009" }),
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(eb["ok"], false);
    assert_eq!(eb["message"], "模拟连接异常");
    assert_eq!(eb["latencyMs"], Value::Null);
}

#[tokio::test]
async fn post_node_schedules_async_probe_only_when_trigger_present() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    login_admin(&core).await;

    let mock = MockProbe::new(None, Arc::new(|nid| Ok(json!({ "ok": true, "nodeId": nid }))));
    core.set_node_probe_trigger(mock.clone());

    let created = req(
        &core,
        "POST",
        "/nodes",
        json!({ "kind": "frps", "name": "auto-probed", "endpoint": "http://127.0.0.1:23001" }),
    )
    .await;
    assert_eq!(created.status, 201);
    let nid = created.body["id"].as_str().unwrap().to_string();

    for _ in 0..30 {
        if mock
            .refresh_calls
            .lock()
            .unwrap()
            .iter()
            .any(|(id, bcast)| id == &nid && *bcast)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    let calls = mock.refresh_calls.lock().unwrap().clone();
    assert!(calls.iter().any(|(id, bcast)| id == &nid && *bcast), "calls={calls:?}");

    // PATCH does not schedule another probe in source.
    let before = mock.refresh_calls.lock().unwrap().len();
    let _ = req(&core, "PATCH", &format!("/nodes/{nid}"), json!({ "name": "renamed" })).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(mock.refresh_calls.lock().unwrap().len(), before);
}

// ---------------------------------------------------------------------------
// Import templates & import behavior
// ---------------------------------------------------------------------------

#[tokio::test]
async fn import_templates_csv_bom_headers_and_json_body() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    login_admin(&core).await;

    let csv_res = req_q(&core, "GET", "/nodes/import/template", json!({ "format": "csv" }), Value::Null).await;
    assert_eq!(csv_res.status, 200);
    assert_eq!(
        csv_res.headers.get("content-type").and_then(Value::as_str),
        Some("text/csv; charset=utf-8")
    );
    assert_eq!(
        csv_res.headers.get("content-disposition").and_then(Value::as_str),
        Some("attachment; filename=\"frpcluster-nodes-template.csv\"")
    );
    let csv_text = csv_res.body.as_str().unwrap();
    assert!(csv_text.starts_with('\u{feff}'), "CSV must begin with UTF-8 BOM");
    let rows = parse_csv_text(csv_text).expect("template CSV should parse cleanly");
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["kind"], "frps");
    assert_eq!(rows[0]["tags"], "海外,骨干");
    assert_eq!(rows[0]["group"], "海外加速");
    assert_eq!(rows[1]["kind"], "frpc");
    assert_eq!(rows[1]["serverPort"], "7000");
    assert_eq!(rows[1]["clientId"], "edge-01");

    // Default format is CSV; unknown format falls back to CSV.
    let def_fmt = req(&core, "GET", "/nodes/import/template", Value::Null).await;
    assert_eq!(def_fmt.headers.get("content-type").and_then(Value::as_str), Some("text/csv; charset=utf-8"));

    let json_res = req_q(&core, "GET", "/nodes/import/template", json!({ "format": "JSON" }), Value::Null).await;
    assert_eq!(json_res.status, 200);
    assert_eq!(
        json_res.headers.get("content-type").and_then(Value::as_str),
        Some("application/json; charset=utf-8")
    );
    assert_eq!(
        json_res.headers.get("content-disposition").and_then(Value::as_str),
        Some("attachment; filename=\"frpcluster-nodes-template.json\"")
    );
    let sample: Value = serde_json::from_str(json_res.body.as_str().unwrap()).unwrap();
    assert_eq!(sample.as_array().unwrap().len(), 2);
    assert_eq!(sample[0]["password"], "your-dashboard-password");
    assert_eq!(sample[0]["group"], "海外加速");
    assert_eq!(sample[1]["serverPort"], 7000);
    assert!(sample[1].get("group").is_none());
}

#[tokio::test]
async fn import_validation_limits_aliases_and_upsert_rules() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    login_admin(&core).await;

    // Empty items
    for body in [json!({}), json!({ "items": [] }), json!({ "items": "not-array" })] {
        let (st, b) = call(&core, "POST", "/nodes/import", body).await;
        assert_eq!(st, 400);
        assert_eq!(b["error"], "导入列表 items 不能为空");
    }

    // Over 200 limit
    let too_many: Vec<Value> = (0..201)
        .map(|i| json!({ "kind": "frps", "name": format!("n-{i}"), "endpoint": format!("http://127.0.0.1:{}", 30000 + i) }))
        .collect();
    let (st, b) = call(&core, "POST", "/nodes/import", json!({ "items": too_many })).await;
    assert_eq!(st, 400);
    assert_eq!(b["error"], "单次批量导入最多 200 条记录");

    // Chinese & English aliases, group auto-create, defaultGroup/defaultCluster fallback, default pool.
    let imp = req(
        &core,
        "POST",
        "/nodes/import",
        json!({
            "autoProbe": false,
            "defaultGroup": "默认兜底组",
            "items": [
                { "type": "服务端", "名称": "cn-frps-1", "管理地址": "http://127.0.0.1:24001/", "用户名": "u1", "密码": "pw1", "分组": "海外组", "标签": "海外, 骨干", "节点类型": "frpc" },
                { "节点类型": "客户端", "name": "cn-frpc-1", "url": "http://127.0.0.1:24002", "user": "u2", "password": "pw2", "集群": "海外组", "clientID": " cli-1 ", "服务端地址": " srv.example.com ", "serverPort": "7000" },
                { "kind": "frpc", "name": "fallback-group", "endpoint": "http://127.0.0.1:24003" },
                { "kind": "frpc", "name": "explicit-row-group", "endpoint": "http://127.0.0.1:24004", "group": "行内组" },
            ]
        }),
    )
    .await;
    assert_eq!(imp.status, 200, "{}", imp.body);
    assert_eq!(imp.body["total"], 4);
    assert_eq!(imp.body["created"], 4);
    assert_eq!(imp.body["updated"], 0);
    assert_eq!(imp.body["failed"], 0);
    assert_eq!(imp.body["results"][0]["index"], 0);
    assert_eq!(imp.body["results"][0]["status"], "created");
    assert!(imp.body["results"][0]["nodeId"].is_string());
    assert!(imp.body["results"][0].get("error").is_none());
    assert!(imp.body["results"][0].get("latencyMs").is_none());

    // Item 0: `kind` is absent, `type` = "服务端" wins before `节点类型` ("frpc") per `kind ?? type ?? 节点类型`.
    let nodes = req(&core, "GET", "/nodes", Value::Null).await.body;
    let arr = nodes.as_array().unwrap();
    let n0 = arr.iter().find(|n| n["name"] == "cn-frps-1").unwrap();
    assert_eq!(n0["kind"], "frps");
    assert_eq!(n0["endpoint"], "http://127.0.0.1:24001");
    assert_eq!(n0["username"], "u1");
    assert_eq!(n0["haspassword"], true);
    assert_eq!(n0["tags"], json!(["海外", "骨干"]));

    let n1 = arr.iter().find(|n| n["name"] == "cn-frpc-1").unwrap();
    assert_eq!(n1["kind"], "frpc");
    assert_eq!(n1["username"], "u2");
    assert_eq!(n1["clientId"], "cli-1");
    assert_eq!(n1["serverAddr"], "srv.example.com");
    assert_eq!(n1["serverPort"], 7000);
    assert_eq!(n1["clusterId"], n0["clusterId"]);

    let n2 = arr.iter().find(|n| n["name"] == "fallback-group").unwrap();
    assert_eq!(n2["clusterName"], "默认兜底组");
    let n3 = arr.iter().find(|n| n["name"] == "explicit-row-group").unwrap();
    assert_eq!(n3["clusterName"], "行内组");

    let clusters = req(&core, "GET", "/clusters", Value::Null).await.body;
    assert_eq!(clusters[0]["id"], "default-pool");
    let oversea = clusters.as_array().unwrap().iter().find(|c| c["name"] == "海外组").unwrap();
    assert_eq!(oversea["nodeCount"], 2);
    assert_eq!(oversea["environment"], "");
    assert_eq!(oversea["isDefault"], false);

    // Per-item errors don't abort batch; exact messages & fallback row name `第 N 行`.
    let mixed = req(
        &core,
        "POST",
        "/nodes/import",
        json!({
            "items": [
                { "kind": "badkind", "name": "bad-k", "endpoint": "http://127.0.0.1:25001" },
                { "kind": "frps", "endpoint": "http://127.0.0.1:25002" },
                { "kind": "frpc", "name": "no-endpoint" },
                { "kind": "frps", "name": "ssrf", "endpoint": "http://169.254.169.254:80" },
                "not-an-object",
                null,
            ]
        }),
    )
    .await;
    assert_eq!(mixed.status, 200);
    assert_eq!(mixed.body["failed"], 6);
    assert_eq!(mixed.body["created"], 0);
    let rs = mixed.body["results"].as_array().unwrap();
    assert_eq!(rs[0]["error"], "kind 必须为 frps 或 frpc");
    assert_eq!(rs[0]["name"], "bad-k");
    assert_eq!(rs[1]["error"], "缺少节点名称 name");
    assert_eq!(rs[1]["name"], "第 2 行");
    assert_eq!(rs[2]["error"], "缺少管理地址 endpoint");
    assert_eq!(rs[2]["name"], "no-endpoint");
    assert_eq!(rs[3]["error"], "禁止访问云元数据地址（SSRF 防护）");
    assert_eq!(rs[4]["name"], "第 5 行");
    assert_eq!(rs[4]["error"], "kind 必须为 frps 或 frpc");
    assert_eq!(rs[5]["name"], "第 6 行");
    assert!(rs[0].get("nodeId").is_none());

    // Upsert default (true): match by (endpoint, kind) with new name -> update existing, keep password when omitted/empty.
    let up1 = req(
        &core,
        "POST",
        "/nodes/import",
        json!({
            "items": [
                { "kind": "frps", "name": "renamed-via-upsert", "endpoint": "http://127.0.0.1:24001", "密码": "" },
            ]
        }),
    )
    .await;
    assert_eq!(up1.body["updated"], 1, "{}", up1.body);
    assert_eq!(up1.body["created"], 0);
    let n0_id = up1.body["results"][0]["nodeId"].as_str().unwrap().to_string();
    assert_eq!(up1.body["results"][0]["status"], "updated");
    assert_eq!(up1.body["results"][0]["name"], "renamed-via-upsert");
    assert!(up1.body["results"][0].get("nodeId").is_some());

    // Match by (cluster_id, name) when endpoint differs -> updates endpoint on existing node.
    let n0_cluster_id = n0["clusterId"].as_str().unwrap().to_string();
    let _ = n0_cluster_id;
    let up2 = req(
        &core,
        "POST",
        "/nodes/import",
        json!({
            "items": [
                { "kind": "frps", "name": "renamed-via-upsert", "endpoint": "http://127.0.0.1:24099" },
            ]
        }),
    )
    .await;
    assert_eq!(up2.body["updated"], 1, "{}", up2.body);
    assert_eq!(up2.body["results"][0]["nodeId"], json!(n0_id));

    // Password preserved from original (`pw1`) because import passed `""` for 密码.
    let raw_n0 = core
        .db
        .run({
            let id = n0_id.clone();
            move |conn| get_node_raw(conn, &id).map(|r| r.unwrap())
        })
        .await
        .unwrap();
    assert_eq!(
        decrypt_secret(raw_n0["password_enc"].as_str().unwrap(), &core.security).unwrap(),
        "pw1"
    );

    // New non-empty 密码 updates stored password.
    let _ = req(
        &core,
        "POST",
        "/nodes/import",
        json!({
            "items": [
                { "kind": "frps", "name": "renamed-via-upsert", "endpoint": "http://127.0.0.1:24099", "密码": "brand-new-pw" },
            ]
        }),
    )
    .await;
    let raw_n0b = core
        .db
        .run({
            let id = n0_id.clone();
            move |conn| get_node_raw(conn, &id).map(|r| r.unwrap())
        })
        .await
        .unwrap();
    assert_eq!(
        decrypt_secret(raw_n0b["password_enc"].as_str().unwrap(), &core.security).unwrap(),
        "brand-new-pw"
    );

    // upsert: false -> duplicate fails per item without failing request; upsert: 0 (not false) still upserts.
    let up_false = req(
        &core,
        "POST",
        "/nodes/import",
        json!({
            "upsert": false,
            "items": [{ "kind": "frps", "name": "dup-no-upsert", "endpoint": "http://127.0.0.1:24099" }]
        }),
    )
    .await;
    assert_eq!(up_false.body["failed"], 1);
    assert_eq!(
        up_false.body["results"][0]["error"],
        "相同类型的管理端地址（endpoint）已存在，可改用批量导入覆盖更新"
    );

    let up_zero = req(
        &core,
        "POST",
        "/nodes/import",
        json!({
            "upsert": 0,
            "items": [{ "kind": "frps", "name": "dup-zero-upsert", "endpoint": "http://127.0.0.1:24099" }]
        }),
    )
    .await;
    assert_eq!(up_zero.body["updated"], 1);

    // Audit entry for import written with status info when failures existed.
    let audit_import: Vec<Map<String, Value>> = core
        .db
        .run(|conn| {
            frp_core::db::all_sql(
                conn,
                "SELECT * FROM audit_logs WHERE action = 'node.import' ORDER BY rowid ASC",
                &[],
            )
        })
        .await
        .unwrap();
    assert!(!audit_import.is_empty());
    assert!(audit_import.iter().any(|r| r["status"] == "info"));
    assert!(audit_import.iter().any(|r| r["status"] == "success"));
}

#[tokio::test]
async fn import_auto_probe_skip_unreachable_and_latency_results() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    login_admin(&core).await;

    // Pre-existing node that will be updated by import and fail probe -> must be KEPT.
    let pre = req(
        &core,
        "POST",
        "/nodes",
        json!({ "kind": "frpc", "name": "existing-unreachable", "endpoint": "http://127.0.0.1:26001" }),
    )
    .await;
    assert_eq!(pre.status, 201);
    let pre_id = pre.body["id"].as_str().unwrap().to_string();

    let mock = MockProbe::new(None, refresh_ok_by_name(core.db.path.clone(), 42));
    core.set_node_probe_trigger(mock.clone());

    // Case A: skipUnreachable = true
    let imp = req(
        &core,
        "POST",
        "/nodes/import",
        json!({
            "autoProbe": true,
            "skipUnreachable": true,
            "items": [
                { "kind": "frpc", "name": "new-unreachable-a", "endpoint": "http://127.0.0.1:26002" },
                { "kind": "frpc", "name": "new-reachable-a", "endpoint": "http://127.0.0.1:26003" },
                { "kind": "frpc", "name": "existing-unreachable", "endpoint": "http://127.0.0.1:26001" },
            ]
        }),
    )
    .await;
    assert_eq!(imp.status, 200, "{}", imp.body);
    assert_eq!(imp.body["total"], 3);
    assert_eq!(imp.body["created"], 1, "skipped new node must not count as created: {}", imp.body);
    assert_eq!(imp.body["updated"], 1);
    assert_eq!(imp.body["failed"], 1);

    let r0 = &imp.body["results"][0];
    assert_eq!(r0["status"], "failed");
    assert_eq!(r0["error"], "连接测试未通过，已跳过：dial tcp timeout");
    assert!(r0.get("nodeId").is_none());

    let r1 = &imp.body["results"][1];
    assert_eq!(r1["status"], "created");
    assert_eq!(r1["latencyMs"], 42);
    assert!(r1.get("error").is_none());

    let r2 = &imp.body["results"][2];
    assert_eq!(r2["status"], "updated");
    assert_eq!(r2["nodeId"], json!(pre_id));
    assert!(r2.get("error").is_none(), "updated node keeps error undefined (omitted)");

    let nodes_after = req(&core, "GET", "/nodes", Value::Null).await.body;
    let names: Vec<&str> = nodes_after.as_array().unwrap().iter().filter_map(|n| n["name"].as_str()).collect();
    assert!(!names.contains(&"new-unreachable-a"));
    assert!(names.contains(&"new-reachable-a"));
    assert!(names.contains(&"existing-unreachable"));

    // Audit detail mentions （已自动探测） and status info since failed > 0.
    let audit_rows = core
        .db
        .run(|conn| {
            frp_core::db::all_sql(
                conn,
                "SELECT detail, status FROM audit_logs WHERE action = 'node.import' ORDER BY rowid DESC LIMIT 1",
                &[],
            )
        })
        .await
        .unwrap();
    assert_eq!(audit_rows[0]["status"], "info");
    assert_eq!(audit_rows[0]["detail"], "新增 1，更新 1，失败 1（已自动探测）");

    // Case B: skipUnreachable = false -> failed new node KEPT with error prefix and still status created.
    let imp_b = req(
        &core,
        "POST",
        "/nodes/import",
        json!({
            "autoProbe": true,
            "skipUnreachable": false,
            "items": [{ "kind": "frpc", "name": "new-unreachable-b", "endpoint": "http://127.0.0.1:26004" }]
        }),
    )
    .await;
    assert_eq!(imp_b.body["created"], 1);
    assert_eq!(imp_b.body["failed"], 0);
    assert_eq!(imp_b.body["results"][0]["status"], "created");
    assert_eq!(
        imp_b.body["results"][0]["error"],
        "节点已保存，但当前不可达：dial tcp timeout"
    );
    let kept = core
        .db
        .run(|conn| {
            frp_core::db::get_one(conn, "SELECT id FROM nodes WHERE name = 'new-unreachable-b'", &[])
        })
        .await
        .unwrap();
    assert!(kept.is_some());

    // Case C: autoProbe false -> no refresh calls for that import.
    let before_calls = mock.refresh_calls.lock().unwrap().len();
    let _ = req(
        &core,
        "POST",
        "/nodes/import",
        json!({
            "autoProbe": false,
            "items": [{ "kind": "frps", "name": "no-probe-node", "endpoint": "http://127.0.0.1:26005" }]
        }),
    )
    .await;
    assert_eq!(mock.refresh_calls.lock().unwrap().len(), before_calls);

    // Case D: refresh_node Err from trigger treated as failed probe; message fallback from node.error or default.
    let err_mock = MockProbe::new(
        None,
        Arc::new(|_| Err(CoreError::internal("trigger threw"))),
    );
    core.set_node_probe_trigger(err_mock);
    let imp_d = req(
        &core,
        "POST",
        "/nodes/import",
        json!({
            "autoProbe": true,
            "skipUnreachable": true,
            "items": [{ "kind": "frps", "name": "err-probe-node", "endpoint": "http://127.0.0.1:26006" }]
        }),
    )
    .await;
    assert_eq!(imp_d.body["failed"], 1);
    assert_eq!(imp_d.body["results"][0]["error"], "连接测试未通过，已跳过：trigger threw");

    let empty_msg_mock = MockProbe::new(None, Arc::new(|_| Ok(json!({ "ok": false }))));
    core.set_node_probe_trigger(empty_msg_mock);
    let imp_e = req(
        &core,
        "POST",
        "/nodes/import",
        json!({
            "autoProbe": true,
            "skipUnreachable": false,
            "items": [{ "kind": "frps", "name": "empty-msg-node", "endpoint": "http://127.0.0.1:26007" }]
        }),
    )
    .await;
    assert_eq!(
        imp_e.body["results"][0]["error"],
        "节点已保存，但当前不可达：连接测试未通过"
    );
}

#[tokio::test]
async fn import_optional_csv_string_input_and_parser_errors() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    login_admin(&core).await;

    // RFC-style CSV with BOM, quoted commas, escaped quotes, CRLF, blank lines.
    let csv = "\u{feff}kind,name,endpoint,password,group,tags\r\n\
               frps,csv-frps-1,http://127.0.0.1:27001,\"sec\"\"ret1\",\"CSV 组\",\"a,b\"\r\n\
               \r\n\
               frpc,\"csv,frpc-2\",http://127.0.0.1:27002,,\r\n";
    let rows = parse_csv_text(csv).unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["password"], "sec\"ret1");
    assert_eq!(rows[0]["group"], "CSV 组");
    assert_eq!(rows[1]["name"], "csv,frpc-2");

    let res = req(&core, "POST", "/nodes/import", json!({ "csv": csv })).await;
    assert_eq!(res.status, 200, "{}", res.body);
    assert_eq!(res.body["created"], 2);
}

#[tokio::test]
async fn direct_db_helper_signatures_and_cross_module_exports() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    let sec = core.security.clone();

    let (created_id, group_id) = core
        .db
        .run(move |conn| {
            let gid = create_group_by_name(conn, "  直接分组  ")?;
            let gid2 = resolve_cluster_for_node(conn, must_obj(&json!({ "group": "直接分组" })), false, None)?;
            assert_eq!(gid, gid2);

            let mut input = Map::new();
            input.insert("kind".to_string(), json!("frpc"));
            input.insert("name".to_string(), json!("helper-frpc"));
            input.insert("endpoint".to_string(), json!("http://127.0.0.1:28001/"));
            input.insert("password".to_string(), json!("hpw"));
            input.insert("groupId".to_string(), json!(gid));

            let opts = NodeRecordOptions {
                allow_auto_cluster: false,
                fallback_cluster_id: Some(gid.clone()),
            };
            let outcome: InsertNodeOutcome = insert_node_record(conn, &input, &opts, &sec)?;
            assert!(outcome.created);
            let raw = get_node_raw(conn, &outcome.id)?.unwrap();

            let mut patch = Map::new();
            patch.insert("name".to_string(), json!("helper-renamed"));
            update_node_record(conn, &raw, &patch, &sec)?;

            let tinput = json!({ "nodeId": outcome.id });
            let conn_in = build_conn_input_for_test(conn, &tinput, &sec)?;
            assert_eq!(conn_in.name, "helper-renamed");
            assert_eq!(conn_in.endpoint, "http://127.0.0.1:28001");
            assert_eq!(conn_in.password, "hpw");
            assert_eq!(conn_in.timeout_ms, 6000);

            // resolve_cluster_for_node with allow_create_by_name = true and fallback
            let cid_new = resolve_cluster_for_node(
                conn,
                must_obj(&json!({})),
                true,
                Some("兜底自动建组"),
            )?;
            assert_ne!(cid_new, "default-pool");

            Ok((outcome.id, gid))
        })
        .await
        .unwrap();
    assert_ne!(created_id, "");
    assert_ne!(group_id, "");
}

// ---------------------------------------------------------------------------
// RBAC for groups / nodes / import routes
// ---------------------------------------------------------------------------

#[tokio::test]
async fn rbac_viewer_readonly_operator_full_access() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    login_admin(&core).await;

    let op = req(
        &core,
        "POST",
        "/users",
        json!({ "username": "op_user", "password": "operator-pw-123", "displayName": "运维", "role": "operator" }),
    )
    .await;
    assert_eq!(op.status, 200, "{}", op.body);
    let vw = req(
        &core,
        "POST",
        "/users",
        json!({ "username": "view_user", "password": "viewer-pw-1234", "displayName": "只读", "role": "viewer" }),
    )
    .await;
    assert_eq!(vw.status, 200, "{}", vw.body);

    // Seed a node & group for viewer GET checks.
    let g = req(&core, "POST", "/clusters", json!({ "name": "RBAC组" })).await;
    let gid = g.body["id"].as_str().unwrap().to_string();
    let n = req(
        &core,
        "POST",
        "/nodes",
        json!({ "kind": "frps", "name": "rbac-frps", "endpoint": "http://127.0.0.1:29001" }),
    )
    .await;
    let nid = n.body["id"].as_str().unwrap().to_string();

    login_as(&core, "view_user", "viewer-pw-1234").await;
    assert_eq!(req(&core, "GET", "/clusters", Value::Null).await.status, 200);
    assert_eq!(req(&core, "GET", "/nodes", Value::Null).await.status, 200);
    assert_eq!(req(&core, "GET", "/nodes/import/template", Value::Null).await.status, 200);

    let viewer_forbidden = vec![
        ("POST", "/clusters".to_string(), json!({ "name": "viewer-group" })),
        ("PATCH", format!("/clusters/{gid}"), json!({ "description": "x" })),
        ("DELETE", format!("/clusters/{gid}"), Value::Null),
        ("POST", "/nodes".to_string(), json!({ "kind": "frps", "name": "v-n", "endpoint": "http://127.0.0.1:29002" })),
        ("POST", "/nodes/test".to_string(), json!({ "kind": "frps", "endpoint": "http://127.0.0.1:29001" })),
        ("POST", "/nodes/fetch-config".to_string(), json!({ "kind": "frpc", "endpoint": "http://127.0.0.1:29001" })),
        ("PATCH", format!("/nodes/{nid}"), json!({ "name": "v-renamed" })),
        ("DELETE", format!("/nodes/{nid}"), Value::Null),
        ("POST", "/nodes/import".to_string(), json!({ "items": [{ "kind": "frps", "name": "vi", "endpoint": "http://127.0.0.1:29003" }] })),
    ];
    for (m, path, body) in viewer_forbidden {
        let r = req(&core, m, &path, body).await;
        assert_eq!(r.status, 403, "{m} {path} should be 403 for viewer, got {}", r.body);
        assert_eq!(r.body["error"], "只读角色（viewer）仅可查看数据");
    }

    login_as(&core, "op_user", "operator-pw-123").await;
    assert_eq!(req(&core, "GET", "/clusters", Value::Null).await.status, 200);
    let og = req(&core, "POST", "/clusters", json!({ "name": "运维新建组" })).await;
    assert_eq!(og.status, 200);
    let ogid = og.body["id"].as_str().unwrap().to_string();
    assert_eq!(
        req(&core, "PATCH", &format!("/clusters/{ogid}"), json!({ "description": "op改" })).await.status,
        200
    );

    let on = req(
        &core,
        "POST",
        "/nodes",
        json!({ "kind": "frps", "name": "op-node", "endpoint": "http://127.0.0.1:29010" }),
    )
    .await;
    assert_eq!(on.status, 201);
    let onid = on.body["id"].as_str().unwrap().to_string();
    assert_eq!(
        req(&core, "PATCH", &format!("/nodes/{onid}"), json!({ "name": "op-node-2" })).await.status,
        200
    );
    assert_eq!(
        req(&core, "POST", "/nodes/test", json!({ "kind": "frps", "endpoint": "http://127.0.0.1:29010" })).await.status,
        200
    );
    let oimp = req(
        &core,
        "POST",
        "/nodes/import",
        json!({ "items": [{ "kind": "frpc", "name": "op-imp", "endpoint": "http://127.0.0.1:29011" }] }),
    )
    .await;
    assert_eq!(oimp.status, 200);
    assert_eq!(oimp.body["created"], 1);
    assert_eq!(req(&core, "DELETE", &format!("/nodes/{onid}"), Value::Null).await.status, 200);
    assert_eq!(req(&core, "DELETE", &format!("/clusters/{ogid}"), Value::Null).await.status, 200);
}

#[test]
fn csv_parser_handles_escaped_quotes_multiline_and_unclosed_error() {
    let src = "\u{feff}name,endpoint,note\r\n\"a\"\"b\",http://x:1,\"line1\nline2\"\r\n";
    let rows = parse_csv_text(src).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["name"], "a\"b");
    assert_eq!(rows[0]["note"], "line1\nline2");
    assert_eq!(rows[0]["__line"], 2);

    let err = parse_csv_text("name,endpoint\n\"unclosed,http://x").unwrap_err();
    assert!(err.contains("未闭合的双引号字段"), "{err}");
    assert!(err.starts_with("第 2 行"), "{err}");
}
