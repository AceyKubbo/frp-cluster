use frp_core::api::{ApiRequest, ApiResponse};
use frp_core::db::rows::{
    get_node_raw, get_settings, get_settings_value, list_node_dtos, row_to_conn_input,
};
use frp_core::db::{all_sql, get_one, run_sql};
use frp_core::panel_config::{
    apply_panel_config_import, format_panel_config, normalize_panel_config_envelope,
    normalize_panel_config_settings, panel_config_filename, panel_config_filename_at,
    parse_panel_config_text, serialize_panel_config, ApplyImportOptions,
    PANEL_CONFIG_MAX_BYTES, PANEL_CONFIG_SCHEMA,
};
use frp_core::runtime::{CoreRuntimeConfig, RuntimeCore};
use frp_core::security::hash_password;
use frp_core::services::overview::{build_overview_with_now};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::sync::Arc;

const ADMIN_PW: &str = "PanelAdmin123!";
const OTHER_USER_PW: &str = "OtherUser123!";
const PW_FIELD: &str = "password";

async fn make_core(tmp: &tempfile::TempDir) -> Arc<RuntimeCore> {
    let cfg = CoreRuntimeConfig {
        admin_password: ADMIN_PW.to_string(),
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
        json!({ "username": username, PW_FIELD: pw }),
    )
    .await;
    assert_eq!(r.status, 200, "login failed for {username}: {}", r.body);
}

async fn login_admin(core: &Arc<RuntimeCore>) {
    login_as(core, "admin", ADMIN_PW).await;
}

async fn create_user_sql(core: &Arc<RuntimeCore>, username: &str, role: &str) {
    let hash = hash_password(OTHER_USER_PW);
    let uname = username.to_string();
    let role_owned = role.to_string();
    core.db
        .run(move |conn| {
            let id = format!("user-{uname}");
            run_sql(
                conn,
                "INSERT INTO users (id, username, password_hash, display_name, role, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                &[
                    json!(id),
                    json!(uname),
                    json!(hash),
                    json!(uname),
                    json!(role_owned),
                    json!("2026-12-20T00:00:00.000Z"),
                ],
            )?;
            Ok(())
        })
        .await
        .unwrap();
}

async fn table_snapshot(core: &Arc<RuntimeCore>) -> Value {
    core.db
        .run(|conn| {
            let mut out = Map::new();
            for t in [
                "clusters",
                "nodes",
                "node_states",
                "settings",
                "audit_logs",
                "metric_samples",
                "batch_jobs",
                "alerts",
            ] {
                let rows = all_sql(conn, &format!("SELECT * FROM {t} ORDER BY rowid"), &[])?;
                out.insert(t.to_string(), json!(rows));
            }
            let seq = all_sql(conn, "SELECT * FROM sqlite_sequence ORDER BY rowid", &[])
                .unwrap_or_default();
            out.insert("sqlite_sequence".to_string(), json!(seq));
            Ok(Value::Object(out))
        })
        .await
        .unwrap()
}

fn hdr<'a>(resp: &'a ApiResponse, key: &str) -> &'a str {
    resp.headers
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
}

fn text_body(resp: &ApiResponse) -> String {
    resp.body
        .as_str()
        .expect("expected text body as string")
        .to_string()
}

fn unwrap_err<T: std::fmt::Debug>(r: frp_core::CoreResult<T>) -> frp_core::CoreError {
    r.expect_err("expected error")
}

// ---------------------------------------------------------------------------
// Unit tests: parse / format / envelope / settings / filename
// ---------------------------------------------------------------------------

#[test]
fn unit_panel_config_json_yaml_parse_format_and_validation() {
    let doc = json!({
        "schema": "frpcluster.panel-config",
        "version": 1,
        "exportedAt": "2026-12-24T00:00:00.000Z",
        "includeSecrets": false,
        "clusters": [{ "name": "华东分组", "description": "生产: 核心", "color": "#35d6c1", "tags": ["核心", "x"] }],
        "nodes": [
            {
                "cluster": "华东分组",
                "kind": "frps",
                "name": "frps-1",
                "endpoint": "http://203.0.113.10:7500",
                "username": "admin",
                "tags": ["入口"],
                "timeoutMs": 6000,
                "serverPort": null,
            }
        ],
        "settings": { "pollIntervalSec": 20, "metricsRetentionHours": 48, "allowSelfSigned": true, "demoEnabled": false },
    });

    let json_text = format_panel_config(&doc, "json").unwrap();
    let yaml_text = format_panel_config(&doc, "yaml").unwrap();
    assert!(json_text.ends_with('\n'));
    assert!(yaml_text.ends_with('\n'));
    assert!(!yaml_text.ends_with("\n\n"));
    assert!(yaml_text.contains("schema: frpcluster.panel-config"), "{yaml_text}");
    assert!(yaml_text.contains("华东分组"), "{yaml_text}");

    let parsed_json = parse_panel_config_text(&json_text, None, None).unwrap();
    assert_eq!(parsed_json.format, "json");
    assert_eq!(parsed_json.document, doc);

    let parsed_yaml = parse_panel_config_text(&yaml_text, None, Some(&json!("panel.yaml"))).unwrap();
    assert_eq!(parsed_yaml.format, "yaml");
    assert_eq!(parsed_yaml.document, doc, "YAML round-trip must preserve document");
    let env = normalize_panel_config_envelope(&parsed_yaml.document).unwrap();
    assert_eq!(env.nodes.len(), 1);

    // Cross-check YAML produced by Rust is valid YAML for serde_yaml itself.
    let direct_yaml: serde_yaml::Value = serde_yaml::from_str(&yaml_text).unwrap();
    assert_eq!(
        serde_json::to_value(direct_yaml).unwrap(),
        doc,
        "serde_yaml direct roundtrip"
    );

    // Format resolution rules.
    assert_eq!(
        parse_panel_config_text("\u{FEFF}{\"schema\":\"x\"}", None, None)
            .unwrap()
            .format,
        "json"
    );
    assert_eq!(
        parse_panel_config_text("schema: x\nversion: 1", None, None)
            .unwrap()
            .format,
        "yaml"
    );
    assert_eq!(
        parse_panel_config_text("{\"a\":1}", Some(&json!("yml")), None)
            .unwrap()
            .format,
        "yaml"
    );
    assert_eq!(
        parse_panel_config_text("schema: x", Some(&json(" JSON ".to_string())), None)
            .unwrap()
            .format,
        "json"
    );
    assert_eq!(
        parse_panel_config_text("schema: x", None, Some(&json!("backup.YAML")))
            .unwrap()
            .format,
        "yaml"
    );
    assert_eq!(
        parse_panel_config_text("  [1, 2]", None, None).unwrap().format,
        "json"
    );
    assert_eq!(
        parse_panel_config_text("a: 1", None, Some(&json!("conf.json")))
            .unwrap_err()
            .status,
        400
    );

    // Errors.
    assert_eq!(
        unwrap_err(parse_panel_config_text("", None, None)).message,
        "导入内容不能为空"
    );
    assert_eq!(
        unwrap_err(parse_panel_config_text("   \n  ", None, None)).message,
        "导入内容不能为空"
    );
    assert_eq!(
        unwrap_err(parse_panel_config_text("\u{FEFF}", None, None)).status,
        400
    );
    assert!(unwrap_err(parse_panel_config_text("{bad json", Some(&json!("json")), None))
        .message
        .contains("JSON 解析失败"));
    assert!(unwrap_err(parse_panel_config_text("a: [unclosed", Some(&json!("yaml")), None))
        .message
        .contains("YAML 解析失败"));

    assert!(unwrap_err(normalize_panel_config_envelope(&json!(null)))
        .message
        .contains("顶层需为对象"));
    assert!(unwrap_err(normalize_panel_config_envelope(&json!([])))
        .message
        .contains("顶层需为对象"));
    assert!(unwrap_err(normalize_panel_config_envelope(
        &json!({ "schema": "wrong", "version": 1 })
    ))
    .message
    .contains("schema 不正确"));
    assert_eq!(
        unwrap_err(normalize_panel_config_envelope(
            &json!({ "schema": "frpcluster.panel-config", "version": 2 })
        ))
        .message,
        "不支持的配置版本：2（当前仅支持版本 1）"
    );
    assert_eq!(
        unwrap_err(normalize_panel_config_envelope(
            &json!({ "schema": "frpcluster.panel-config", "version": null })
        ))
        .message,
        "不支持的配置版本：（当前仅支持版本 1）"
    );
    assert!(unwrap_err(normalize_panel_config_envelope(
        &json!({ "schema": "frpcluster.panel-config", "version": 1 })
    ))
    .message
    .contains("不包含任何"));
    assert!(unwrap_err(normalize_panel_config_envelope(&json!({
        "schema": "frpcluster.panel-config",
        "version": 1,
        "clusters": "bad"
    })))
    .message
    .contains("clusters 字段需为数组"));
    assert!(unwrap_err(normalize_panel_config_envelope(&json!({
        "schema": "frpcluster.panel-config",
        "version": 1,
        "nodes": "bad"
    })))
    .message
    .contains("nodes 字段需为数组"));
    assert!(unwrap_err(normalize_panel_config_envelope(&json!({
        "schema": "frpcluster.panel-config",
        "version": 1,
        "settings": []
    })))
    .message
    .contains("settings 字段需为对象"));

    // version string "1" accepted via Number(); null clusters/nodes treated as [].
    let env_str_ver = normalize_panel_config_envelope(&json!({
        "schema": "frpcluster.panel-config",
        "version": "1",
        "clusters": null,
        "nodes": null,
        "settings": {},
    }))
    .unwrap();
    assert!(env_str_ver.clusters.is_empty());
    assert_eq!(env_str_ver.settings, Some(Map::new()));

    // Size and count limits.
    let too_big = "a".repeat(PANEL_CONFIG_MAX_BYTES + 1);
    assert_eq!(
        unwrap_err(parse_panel_config_text(&too_big, None, None)).message,
        "导入内容过大（最大 2MB）"
    );
    let emoji_too_big = "😀".repeat(PANEL_CONFIG_MAX_BYTES / 2 + 1);
    assert_eq!(
        unwrap_err(parse_panel_config_text(&emoji_too_big, None, None)).message,
        "导入内容过大（最大 2MB）"
    );
    let clusters_201: Vec<Value> = (0..201).map(|i| json!({"name": format!("c{i}")})).collect();
    assert_eq!(
        unwrap_err(normalize_panel_config_envelope(&json!({
            "schema": "frpcluster.panel-config",
            "version": 1,
            "clusters": clusters_201,
        })))
        .message,
        "单次导入集群数量最多 200 个"
    );
    let nodes_1001: Vec<Value> = (0..1001).map(|i| json!({"name": format!("n{i}")})).collect();
    assert_eq!(
        unwrap_err(normalize_panel_config_envelope(&json!({
            "schema": "frpcluster.panel-config",
            "version": 1,
            "nodes": nodes_1001,
        })))
        .message,
        "单次导入节点数量最多 1000 个"
    );

    // Settings normalization.
    assert_eq!(
        normalize_panel_config_settings(
            json!({ "pollIntervalSec": 30, "allowSelfSigned": false })
                .as_object()
                .unwrap()
        )
        .unwrap(),
        json!({ "pollIntervalSec": 30, "allowSelfSigned": false })
            .as_object()
            .unwrap()
            .clone()
    );
    assert_eq!(
        normalize_panel_config_settings(
            json!({ "pollIntervalSec": 25.5, "metricsRetentionHours": "48" })
                .as_object()
                .unwrap()
        )
        .unwrap(),
        json!({ "pollIntervalSec": 26, "metricsRetentionHours": 48 })
            .as_object()
            .unwrap()
            .clone()
    );
    assert!(unwrap_err(normalize_panel_config_settings(
        json!({ "pollIntervalSec": 1 }).as_object().unwrap()
    ))
    .message
    .contains("pollIntervalSec"));
    assert!(unwrap_err(normalize_panel_config_settings(
        json!({ "metricsRetentionHours": 9999 }).as_object().unwrap()
    ))
    .message
    .contains("metricsRetentionHours"));
    assert!(unwrap_err(normalize_panel_config_settings(
        json!({ "allowSelfSigned": "yes" }).as_object().unwrap()
    ))
    .message
    .contains("allowSelfSigned"));
    assert!(unwrap_err(normalize_panel_config_settings(
        json!({ "demoEnabled": 1 }).as_object().unwrap()
    ))
    .message
    .contains("demoEnabled"));

    // Filename format.
    let fname = panel_config_filename("yaml");
    assert!(fname.starts_with("frpcluster-panel-config-"), "{fname}");
    assert!(fname.ends_with(".yaml"), "{fname}");
    let fixed_dt = chrono::DateTime::parse_from_rfc3339("2026-12-24T03:04:05Z")
        .unwrap()
        .with_timezone(&chrono::Local);
    assert_eq!(
        panel_config_filename_at("json", fixed_dt),
        format!("frpcluster-panel-config-{}.json", fixed_dt.format("%Y%m%d-%H%M%S"))
    );
}

// ---------------------------------------------------------------------------
// Full integration flow translated from tests/panel-config.test.ts
// ---------------------------------------------------------------------------

fn build_main_import_yaml() -> String {
    [
        "schema: frpcluster.panel-config",
        "version: 1",
        "clusters:",
        "  - name: 导入分组",
        "    description: 来自 YAML 导入",
        "    color: \"#62a8ff\"",
        "    tags: [导入, yaml]",
        "nodes:",
        "  - cluster: 导入分组",
        "    kind: frps",
        "    name: import-frps-1",
        "    endpoint: http://198.51.100.10:7500",
        "    username: admin",
        "    password: \"ImportFrpsPass!\"",
        "    timeoutMs: 8000",
        "    tags: [导入, 入口]",
        "  - cluster: 导入分组",
        "    kind: frpc",
        "    name: import-frpc-1",
        "    endpoint: http://10.9.9.9:7400",
        "    username: admin",
        "    password: \"ImportFrpcPass!\"",
        "    serverAddr: 198.51.100.10",
        "    serverPort: 7000",
        "    clientId: import-edge-01",
        "    upstreamNode: import-frps-1",
        "    sshEnabled: true",
        "    sshHost: 10.9.9.9",
        "    sshUser: root",
        "    sshAuthType: key",
        "    sshPrivateKey: |",
        "      -----BEGIN KEY-----",
        "      test-key-material",
        "      -----END KEY-----",
        "    configPath: /etc/frp/frpc.toml",
        "    serviceName: frpc",
        "    tags: [导入]",
        "  - cluster: 华东分组",
        "    kind: frpc",
        "    name: frpc-1",
        "    endpoint: http://10.1.1.11:7400",
        "    username: admin-updated",
        "    tags: [门店, 已更新]",
        "    upstreamNode: frps-1",
        "settings:",
        "  pollIntervalSec: 30",
        "  metricsRetentionHours: 48",
        "  allowSelfSigned: false",
        "  demoEnabled: true",
        "",
    ]
    .join("\n")
}

async fn decrypted_password(core: &Arc<RuntimeCore>, node_id: &str) -> String {
    let sec = core.security.clone();
    let id = node_id.to_string();
    core.db
        .run(move |conn| {
            let raw = get_node_raw(conn, &id)?.expect("node raw exists");
            Ok(row_to_conn_input(&raw, &sec).password)
        })
        .await
        .unwrap()
}

async fn find_node_by_name(core: &Arc<RuntimeCore>, name: &str) -> Option<frp_core::model::NodeDto> {
    let name = name.to_string();
    core.db
        .run(move |conn| Ok(list_node_dtos(conn)?.into_iter().find(|n| n.name == name)))
        .await
        .unwrap()
}

#[tokio::test]
async fn api_panel_config_full_lifecycle_and_rbac() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;

    // Unauthenticated requests rejected.
    assert_eq!(
        call(&core, "GET", "/panel-config/export", Value::Null).await.0,
        401
    );
    assert_eq!(
        call(&core, "POST", "/panel-config/import", json!({})).await.0,
        401
    );
    assert_eq!(call(&core, "GET", "/overview", Value::Null).await.0, 401);

    login_admin(&core).await;

    // Create operator and viewer users via POST /users like TS test.
    for (username, role) in [("operator1", "operator"), ("viewer1", "viewer")] {
        let (st, body) = call(
            &core,
            "POST",
            "/users",
            json!({ "username": username, "displayName": username, PW_FIELD: OTHER_USER_PW, "role": role }),
        )
        .await;
        assert_eq!(st, 200, "{body}");
    }

    // Groups & nodes seed data.
    let (st, g) = call(
        &core,
        "POST",
        "/clusters",
        json!({ "name": "华东分组", "description": "生产核心", "color": "#35d6c1", "tags": ["核心"] }),
    )
    .await;
    assert_eq!(st, 200, "{g}");

    let (st, frps) = call(
        &core,
        "POST",
        "/nodes",
        json!({
            "kind": "frps",
            "name": "frps-1",
            "endpoint": "http://203.0.113.10:7500",
            "username": "admin",
            PW_FIELD: "frpsSecret1",
            "cluster": "华东分组",
            "tags": ["入口"],
            "sshEnabled": true,
            "sshHost": "203.0.113.10",
            "sshPort": 22,
            "sshUser": "root",
            "sshAuthType": "password",
            "sshpassword": "sshSecret1",
            "configPath": "/etc/frp/frps.toml",
            "serviceName": "frps",
        }),
    )
    .await;
    assert!(st == 200 || st == 201, "{frps}");
    let frps_id = frps["id"].as_str().unwrap().to_string();

    let (st, frpc) = call(
        &core,
        "POST",
        "/nodes",
        json!({
            "kind": "frpc",
            "name": "frpc-1",
            "endpoint": "http://10.1.1.11:7400",
            "username": "admin",
            PW_FIELD: "frpcSecret1",
            "cluster": "华东分组",
            "serverAddr": "203.0.113.10",
            "serverPort": 7000,
            "clientId": "edge-01",
            "upstreamNodeId": frps_id,
            "tags": ["门店"],
        }),
    )
    .await;
    assert!(st == 200 || st == 201, "{frpc}");

    // 1. Export JSON without secrets (no SSE broadcast on export).
    let mut rx = core.subscribe();
    let exp_json_resp = req_q(
        &core,
        "GET",
        "/panel-config/export",
        json!({ "format": "json" }),
        Value::Null,
    )
    .await;
    assert_eq!(exp_json_resp.status, 200, "{}", exp_json_resp.body);
    assert!(hdr(&exp_json_resp, "content-type").contains("application/json"));
    let cd = hdr(&exp_json_resp, "content-disposition");
    assert!(cd.starts_with("attachment; filename=\"frpcluster-panel-config-"), "{cd}");
    assert!(cd.ends_with(".json\""), "{cd}");
    assert!(rx.try_recv().is_err(), "export must not broadcast events");

    let exp_json_text = text_body(&exp_json_resp);
    let json_doc: Value = serde_json::from_str(&exp_json_text).unwrap();
    assert_eq!(json_doc["schema"], PANEL_CONFIG_SCHEMA);
    assert_eq!(json_doc["version"], 1);
    assert_eq!(json_doc["includeSecrets"], false);
    assert!(json_doc["clusters"].as_array().unwrap().iter().any(|c| c["name"] == "华东分组"));
    let nodes_arr = json_doc["nodes"].as_array().unwrap();
    let exp_frps = nodes_arr.iter().find(|n| n["name"] == "frps-1").unwrap();
    let exp_frpc = nodes_arr.iter().find(|n| n["name"] == "frpc-1").unwrap();
    assert_eq!(exp_frpc["upstreamNode"], "frps-1");
    assert_eq!(exp_frpc["cluster"], "华东分组");
    assert!(exp_frps.get(PW_FIELD).is_none(), "default export must omit password");
    assert!(exp_frps.get("sshpassword").is_none(), "default export must omit ssh password");
    assert!(json_doc["settings"]["pollIntervalSec"].as_i64().is_some());

    // Default format (missing format query) is json.
    let exp_default = req(&core, "GET", "/panel-config/export", Value::Null).await;
    assert_eq!(exp_default.status, 200);
    assert!(text_body(&exp_default).starts_with("{\n"));

    // 2. Export YAML (yml alias also -> yaml extension and content-type).
    let exp_yaml_resp = req(
        &core,
        "GET",
        "/panel-config/export?format=yml",
        Value::Null,
    )
    .await;
    assert_eq!(exp_yaml_resp.status, 200);
    assert_eq!(hdr(&exp_yaml_resp, "content-type"), "application/yaml; charset=utf-8");
    assert!(hdr(&exp_yaml_resp, "content-disposition").ends_with(".yaml\""));
    let exp_yaml_text = text_body(&exp_yaml_resp);
    let yaml_parsed = parse_panel_config_text(&exp_yaml_text, None, None).unwrap();
    assert_eq!(yaml_parsed.format, "yaml");
    let ydoc = yaml_parsed.document;
    assert_eq!(ydoc["schema"], "frpcluster.panel-config");
    let ynodes = ydoc["nodes"].as_array().unwrap();
    assert!(ynodes.iter().find(|n| n["name"] == "frps-1").unwrap().get(PW_FIELD).is_none());
    assert_eq!(
        ynodes.iter().find(|n| n["name"] == "frpc-1").unwrap()["upstreamNode"],
        "frps-1"
    );

    // 3. includeSecrets RBAC: operator/viewer 403, viewer plain 200, admin 200 with secrets.
    login_as(&core, "operator1", OTHER_USER_PW).await;
    let op_secret = req(
        &core,
        "GET",
        "/panel-config/export?format=json&includeSecrets=true",
        Value::Null,
    )
    .await;
    assert_eq!(op_secret.status, 403);
    assert_eq!(
        op_secret.body["error"],
        "仅管理员可导出包含密码/SSH 凭据的配置"
    );
    // Operator cannot import viewer check later; operator CAN plain export.
    assert_eq!(
        req(&core, "GET", "/panel-config/export?includeSecrets=false", Value::Null)
            .await
            .status,
        200
    );

    login_as(&core, "viewer1", OTHER_USER_PW).await;
    let viewer_secret = req(
        &core,
        "GET",
        "/panel-config/export?format=yaml&includeSecrets=1",
        Value::Null,
    )
    .await;
    assert_eq!(viewer_secret.status, 403);
    assert_eq!(
        req(&core, "GET", "/panel-config/export?format=json", Value::Null)
            .await
            .status,
        200
    );

    login_admin(&core).await;
    let admin_secret = req(
        &core,
        "GET",
        "/panel-config/export?format=json&includeSecrets=TRUE",
        Value::Null,
    )
    .await;
    assert_eq!(admin_secret.status, 200);
    let secret_doc: Value = serde_json::from_str(&text_body(&admin_secret)).unwrap();
    assert_eq!(secret_doc["includeSecrets"], true);
    let s_nodes = secret_doc["nodes"].as_array().unwrap();
    assert_eq!(
        s_nodes.iter().find(|n| n["name"] == "frps-1").unwrap()[PW_FIELD],
        "frpsSecret1"
    );
    assert_eq!(
        s_nodes.iter().find(|n| n["name"] == "frps-1").unwrap()["sshpassword"],
        "sshSecret1"
    );
    assert_eq!(
        s_nodes.iter().find(|n| n["name"] == "frpc-1").unwrap()[PW_FIELD],
        "frpcSecret1"
    );

    assert_eq!(
        req(&core, "GET", "/panel-config/export?format=toml", Value::Null)
            .await
            .status,
        400
    );

    // 5. dryRun preview: exact stats, zero DB mutations (all tables), zero audit, zero broadcasts.
    let import_yaml = build_main_import_yaml();
    let before_dry = table_snapshot(&core).await;
    let mut dry_rx = core.subscribe();
    let (st, dry) = call(
        &core,
        "POST",
        "/panel-config/import",
        json!({ "content": import_yaml, "format": "yaml", "dryRun": true }),
    )
    .await;
    assert_eq!(st, 200, "{dry}");
    assert_eq!(dry["dryRun"], true);
    assert_eq!(dry["format"], "yaml");
    assert_eq!(dry["clusters"]["created"], 1);
    assert_eq!(dry["clusters"]["updated"], 0);
    assert_eq!(dry["nodes"]["created"], 2);
    assert_eq!(dry["nodes"]["updated"], 1);
    assert_eq!(dry["nodes"]["failed"], 0);
    assert_eq!(dry["settingsApplied"], true);
    assert_eq!(dry["warnings"].as_array().unwrap().len(), 0, "{dry}");
    assert!(dry_rx.try_recv().is_err(), "dryRun must emit no broadcasts");
    let after_dry = table_snapshot(&core).await;
    assert_eq!(before_dry, after_dry, "dryRun must leave all DB tables unchanged");
    assert_eq!(
        find_node_by_name(&core, "import-frps-1").await,
        None
    );
    assert_eq!(find_node_by_name(&core, "frpc-1").await.unwrap().username, "admin");

    // Also dryRun with partial failures + skipped settings leaves DB & audit unchanged.
    let partial_fail_doc = json!({
        "schema": PANEL_CONFIG_SCHEMA,
        "version": 1,
        "nodes": [
            { "cluster": "导入分组", "kind": "frps", "name": "will-fail", "endpoint": "ftp://10.0.0.1:7500" },
            { "cluster": "dryRollBackGroup", "kind": "frps", "name": "dry-new", "endpoint": "http://10.0.0.2:7500" }
        ],
        "settings": { "pollIntervalSec": 99 }
    });
    let before_dry2 = table_snapshot(&core).await;
    let (st, dry2) = call(
        &core,
        "POST",
        "/panel-config/import",
        json!({ "document": partial_fail_doc, "dryRun": "true" }),
    )
    .await;
    assert_eq!(st, 200, "{dry2}");
    assert_eq!(dry2["dryRun"], true, "string 'true' must trigger dryRun");
    assert_eq!(dry2["nodes"]["failed"], 1);
    assert_eq!(table_snapshot(&core).await, before_dry2);

    // 6. Real import.
    let mut imp_rx = core.subscribe();
    let (st, imp) = call(
        &core,
        "POST",
        "/panel-config/import",
        json!({ "content": import_yaml, "format": "yaml", "dryRun": false }),
    )
    .await;
    assert_eq!(st, 200, "{imp}");
    assert_eq!(imp["dryRun"], false);
    assert_eq!(imp["clusters"]["created"], 1);
    assert_eq!(imp["nodes"]["created"], 2);
    assert_eq!(imp["nodes"]["updated"], 1);
    assert_eq!(imp["nodes"]["failed"], 0);
    assert_eq!(imp["settingsApplied"], true);
    let mut imp_events = Vec::new();
    while let Ok(ev) = imp_rx.try_recv() {
        imp_events.push(ev.kind);
    }
    assert_eq!(imp_events, vec!["nodes".to_string(), "overview".to_string()]);

    // Verify audit written for real import with exact detail/status.
    let import_audits = core
        .db
        .run(|conn| {
            all_sql(
                conn,
                "SELECT * FROM audit_logs WHERE action = 'panel_config.import' ORDER BY created_at ASC, rowid ASC",
                &[],
            )
        })
        .await
        .unwrap();
    assert_eq!(import_audits.len(), 1, "dryRuns must not write import audit rows");
    assert_eq!(import_audits[0]["status"], "success");
    assert_eq!(import_audits[0]["target_name"], "导入面板数据配置（YAML）");
    assert_eq!(
        import_audits[0]["detail"],
        "分组 新增 1/更新 0/失败 0；节点 新增 2/更新 1/失败 0；已导入系统设置"
    );

    let clusters_after = call(&core, "GET", "/clusters", Value::Null).await.1;
    let imported_group = clusters_after
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "导入分组")
        .unwrap();
    assert_eq!(imported_group["color"], "#62a8ff");
    assert_eq!(imported_group["description"], "来自 YAML 导入");

    let new_frps = find_node_by_name(&core, "import-frps-1").await.unwrap();
    let new_frpc = find_node_by_name(&core, "import-frpc-1").await.unwrap();
    let updated_frpc = find_node_by_name(&core, "frpc-1").await.unwrap();
    assert_eq!(new_frps.cluster_name, "导入分组");
    assert_eq!(new_frps.timeout_ms, 8000);
    assert!(new_frps.has_password);
    assert!(!new_frps.has_ssh_secret);
    assert_eq!(new_frpc.upstream_node_id.as_deref(), Some(new_frps.id.as_str()));
    assert!(new_frpc.ssh_enabled);
    assert_eq!(new_frpc.ssh_auth_type, "key");
    assert!(new_frpc.has_ssh_secret);
    assert!(new_frpc.has_password);
    assert_eq!(updated_frpc.username, "admin-updated");
    assert_eq!(updated_frpc.tags, vec!["门店".to_string(), "已更新".to_string()]);
    assert_eq!(updated_frpc.upstream_node_id.as_deref(), Some(frps_id.as_str()));
    assert!(updated_frpc.has_password);

    assert_eq!(
        decrypted_password(&core, &new_frps.id).await,
        "ImportFrpsPass!"
    );
    assert_eq!(
        decrypted_password(&core, &new_frpc.id).await,
        "ImportFrpcPass!"
    );
    assert_eq!(
        decrypted_password(&core, &updated_frpc.id).await,
        "frpcSecret1",
        "omitted password must preserve original password"
    );
    let ssh_key_dec = core
        .db
        .run({
            let id = new_frpc.id.clone();
            let sec = core.security.clone();
            move |conn| {
                let raw = get_node_raw(conn, &id)?.unwrap();
                Ok(row_to_conn_input(&raw, &sec).ssh_private_key)
            }
        })
        .await
        .unwrap();
    assert!(ssh_key_dec.contains("test-key-material"), "{ssh_key_dec}");

    let settings_after = call(&core, "GET", "/settings", Value::Null).await.1;
    assert_eq!(settings_after["pollIntervalSec"], 30);
    assert_eq!(settings_after["metricsRetentionHours"], 48);
    assert_eq!(settings_after["allowSelfSigned"], false);
    assert_eq!(settings_after["demoEnabled"], true);

    // 7. Idempotent re-import.
    let (st, again) = call(
        &core,
        "POST",
        "/panel-config/import",
        json!({ "content": import_yaml, "format": "yaml" }),
    )
    .await;
    assert_eq!(st, 200, "{again}");
    assert_eq!(again["clusters"]["created"], 0);
    assert_eq!(again["clusters"]["updated"], 1);
    assert_eq!(again["nodes"]["created"], 0);
    assert_eq!(again["nodes"]["updated"], 3);
    assert_eq!(again["nodes"]["failed"], 0);
    let all_nodes = call(&core, "GET", "/nodes", Value::Null).await.1;
    let arr = all_nodes.as_array().unwrap();
    assert_eq!(arr.iter().filter(|n| n["name"] == "import-frps-1").count(), 1);
    assert_eq!(arr.iter().filter(|n| n["name"] == "import-frpc-1").count(), 1);

    // 8. JSON roundtrip import + includeSettings=false.
    let mut rt_doc = json_doc.clone();
    rt_doc["settings"]["pollIntervalSec"] = json!(25);
    let (st, imp_json) = call(
        &core,
        "POST",
        "/panel-config/import",
        json!({ "content": serde_json::to_string(&rt_doc).unwrap(), "format": "json", "includeSettings": false }),
    )
    .await;
    assert_eq!(st, 200, "{imp_json}");
    assert_eq!(imp_json["format"], "json");
    assert_eq!(imp_json["settingsApplied"], false);
    assert!(imp_json["items"].as_array().unwrap().iter().any(|it| it["type"] == "settings" && it["status"] == "skipped"));
    assert_eq!(call(&core, "GET", "/settings", Value::Null).await.1["pollIntervalSec"], 30);
    assert!(imp_json["nodes"]["updated"].as_i64().unwrap() >= 2);

    // 9. Non-admin operator import: nodes imported, settings skipped + warning.
    login_as(&core, "operator1", OTHER_USER_PW).await;
    let op_import_yaml = [
        "schema: frpcluster.panel-config",
        "version: 1",
        "clusters: []",
        "nodes:",
        "  - cluster: 导入分组",
        "    kind: frps",
        "    name: operator-import-frps",
        "    endpoint: http://198.51.100.20:7500",
        "settings:",
        "  pollIntervalSec: 60",
        "",
    ]
    .join("\n");
    let (st, op_import) = call(
        &core,
        "POST",
        "/panel-config/import",
        json!({ "content": op_import_yaml, "format": "yaml" }),
    )
    .await;
    assert_eq!(st, 200, "{op_import}");
    assert_eq!(op_import["nodes"]["created"], 1);
    assert_eq!(op_import["settingsApplied"], false);
    assert!(op_import["warnings"].as_array().unwrap().iter().any(|w| w.as_str().unwrap().contains("非管理员")));
    assert!(op_import["items"].as_array().unwrap().iter().any(|it| it["type"] == "settings" && it["status"] == "skipped"));
    assert_eq!(call(&core, "GET", "/settings", Value::Null).await.1["pollIntervalSec"], 30);

    // 10. Viewer cannot import (403 from RBAC middleware).
    login_as(&core, "viewer1", OTHER_USER_PW).await;
    let (st_view, _) = call(
        &core,
        "POST",
        "/panel-config/import",
        json!({ "content": op_import_yaml, "format": "yaml" }),
    )
    .await;
    assert_eq!(st_view, 403);

    login_admin(&core).await;
    // 11. Error handling & partial failures.
    assert_eq!(
        call(&core, "POST", "/panel-config/import", json!({ "content": "{bad", "format": "json" })).await.0,
        400
    );
    assert_eq!(
        call(
            &core,
            "POST",
            "/panel-config/import",
            json!({ "document": { "schema": "x", "version": 1, "nodes": [] } }),
        )
        .await
        .0,
        400
    );
    assert_eq!(call(&core, "POST", "/panel-config/import", json!({})).await.0, 400);
    assert_eq!(
        call(
            &core,
            "POST",
            "/panel-config/import",
            json!({ "document": { "schema": PANEL_CONFIG_SCHEMA, "version": 1, "settings": { "pollIntervalSec": 30 } }, "format": "toml" }),
        )
        .await
        .1["error"],
        "导入格式仅支持 json 或 yaml"
    );

    let partial_yaml = [
        "schema: frpcluster.panel-config",
        "version: 1",
        "clusters: []",
        "nodes:",
        "  - cluster: 导入分组",
        "    kind: frps",
        "    name: bad-node",
        "    endpoint: ftp://198.51.100.30:7500",
        "  - cluster: 导入分组",
        "    kind: frps",
        "    name: good-node",
        "    endpoint: http://198.51.100.31:7500",
        "    upstreamNode: missing-upstream",
        "",
    ]
    .join("\n");
    let mut part_rx = core.subscribe();
    let (st, partial) = call(
        &core,
        "POST",
        "/panel-config/import",
        json!({ "content": partial_yaml, "format": "yaml" }),
    )
    .await;
    assert_eq!(st, 200, "{partial}");
    assert_eq!(partial["clusters"]["created"], 0);
    assert_eq!(partial["nodes"]["created"], 1);
    assert_eq!(partial["nodes"]["failed"], 1);
    assert!(partial["warnings"].as_array().unwrap().iter().any(|w| w.as_str().unwrap().contains("missing-upstream")));
    assert!(partial["items"].as_array().unwrap().iter().any(|it| it["status"] == "failed" && it["name"] == "bad-node" && it.get("id").is_none()));
    assert!(find_node_by_name(&core, "bad-node").await.is_none());
    assert!(find_node_by_name(&core, "good-node").await.is_some());
    let mut part_events = Vec::new();
    while let Ok(ev) = part_rx.try_recv() {
        part_events.push(ev.kind);
    }
    assert_eq!(part_events, vec!["nodes".to_string(), "overview".to_string()]);
    let last_audit = core
        .db
        .run(|conn| {
            Ok(get_one(
                conn,
                "SELECT * FROM audit_logs WHERE action = 'panel_config.import' ORDER BY rowid DESC LIMIT 1",
                &[],
            )?
            .unwrap())
        })
        .await
        .unwrap();
    assert_eq!(last_audit["status"], "info");
    assert_eq!(
        last_audit["detail"],
        "分组 新增 0/更新 0/失败 0；节点 新增 1/更新 0/失败 1"
    );

    // 12. Audit rows exist via direct query.
    let export_count = core
        .db
        .run(|conn| {
            frp_core::db::count_row(
                conn,
                "SELECT COUNT(*) FROM audit_logs WHERE action = 'panel_config.export'",
                &[],
            )
        })
        .await
        .unwrap();
    assert!(export_count >= 5);
}

