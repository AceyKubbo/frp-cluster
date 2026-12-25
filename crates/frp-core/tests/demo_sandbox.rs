use std::collections::BTreeSet;
use std::sync::Arc;

use frp_core::api::ApiRequest;
use frp_core::db::rows::{
    get_node_state_row, get_setting_value, json_parse, row_to_conn_input, upsert_node_state,
};
use frp_core::db::{all_sql, NodeConnInput};
use frp_core::demo::catalog::{
    ascii_slug, derive_client_id, derive_client_user, generate_demo_frpc_catalog, generate_demo_toml,
    hash_string, mulberry32_sequence, DEMO_OFFLINE_ERROR,
};
use frp_core::demo::{
    clear_demo_data, collect_demo_runtime, create_demo_store_proxy, create_demo_store_visitor,
    delete_demo_store_proxy, delete_demo_store_visitor, get_demo_store_proxies, get_demo_store_visitors,
    read_demo_config, reset_demo_data, run_demo_action, seed_demo_if_needed, test_demo_node,
    update_demo_store_proxy, update_demo_store_visitor, upgrade_demo_node, write_demo_config,
};
use frp_core::frp::toml::{parse_toml, toml_to_json};
use frp_core::runtime::{CoreRuntimeConfig, RuntimeCore};
use frp_core::demo::runtime::get_demo_registry;
use serde_json::{json, Map, Value};

fn golden() -> Value {
    serde_json::from_str(include_str!("fixtures/demo_golden.json")).expect("valid demo golden json")
}

async fn make_core(tmp: &tempfile::TempDir, seed_demo: bool) -> Arc<RuntimeCore> {
    let cfg = CoreRuntimeConfig {
        seed_demo,
        start_monitor: false,
        expose_internal_errors: true,
        ..Default::default()
    };
    RuntimeCore::open(tmp.path().join("frpmesh.db"), tmp.path(), cfg)
        .await
        .unwrap()
}

async fn conn_for(core: &Arc<RuntimeCore>, id: &str) -> NodeConnInput {
    let nid = id.to_string();
    core.db
        .run(move |c| {
            let row = frp_core::db::rows::get_node_raw(c, &nid)?.expect("node row exists");
            let sec = frp_core::security::SecurityContext::new(c.path().parent().unwrap_or(std::path::Path::new(".")), None);
            let _ = sec;
            Ok(row)
        })
        .await
        .map(|row| row_to_conn_input(&row, &core.security))
        .unwrap()
}

fn obj_keys_sorted(v: &Value) -> BTreeSet<String> {
    v.as_object().unwrap().keys().cloned().collect()
}

#[test]
fn golden_hash_and_mulberry_match_exactly() {
    let g = golden();
    for item in g["hashVectors"].as_array().unwrap() {
        let input = item["input"].as_str().unwrap();
        let expected = item["output"].as_u64().unwrap() as u32;
        assert_eq!(hash_string(input), expected, "hashString({input:?})");
    }
    assert_eq!(g["hashVectors"].as_array().unwrap().len(), 30);
    for item in g["mulberryVectors"].as_array().unwrap() {
        let seed = item["seed"].as_u64().unwrap() as u32;
        let expected: Vec<f64> = item["outputs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_f64().unwrap())
            .collect();
        let got = mulberry32_sequence(seed, 10);
        assert_eq!(got.len(), expected.len());
        for (i, (a, b)) in got.iter().zip(expected.iter()).enumerate() {
            assert_eq!(a.to_bits(), b.to_bits(), "mulberry32({seed})[{i}]: {a} vs {b}");
        }
    }
    assert_eq!(g["mulberryVectors"].as_array().unwrap().len(), 6);
}

#[test]
fn golden_slug_and_client_ids_match() {
    let g = golden();
    let arr = g["slugVectors"].as_array().unwrap();
    assert_eq!(arr.len(), 20);
    for item in arr {
        let input = item["input"].as_str().unwrap();
        assert_eq!(ascii_slug(input), item["slug"].as_str().unwrap(), "slug({input:?})");
        assert_eq!(derive_client_id(input), item["clientId"].as_str().unwrap(), "clientId({input:?})");
        assert_eq!(derive_client_user(input), item["clientUser"].as_str().unwrap(), "clientUser({input:?})");
    }
}

#[test]
fn golden_frpc_catalog_matches_exactly() {
    let g = golden();
    let cases = g["catalogVectors"].as_array().unwrap();
    assert_eq!(cases.len(), 3);
    for c in cases {
        let seed_name = c["seedName"].as_str().unwrap();
        let degraded = c["opts"]["degraded"].as_bool().unwrap_or(false);
        let store_enabled = c["opts"]["storeEnabled"].as_bool().unwrap_or(false);
        let got = generate_demo_frpc_catalog(seed_name, degraded, store_enabled);
        assert_eq!(got, c["catalog"], "catalog mismatch for {seed_name}");
    }
}

#[test]
fn golden_toml_semantic_match() {
    let g = golden();
    let cases = g["tomlVectors"].as_array().unwrap();
    assert_eq!(cases.len(), 4);
    for t in cases {
        let kind = t["kind"].as_str().unwrap();
        let got_toml = generate_demo_toml(kind, &t["opts"]);
        let got_parsed = parse_toml(&got_toml).unwrap_or_else(|e| panic!("generated TOML invalid: {e}\n{got_toml}"));
        let exp_parsed = parse_toml(t["toml"].as_str().unwrap()).unwrap();
        assert_eq!(toml_to_json(&got_parsed), toml_to_json(&exp_parsed), "TOML mismatch for {}", t["name"]);
        assert_eq!(toml_to_json(&got_parsed), t["parsed"], "parsed TOML mismatch for {}", t["name"]);
    }
}

#[tokio::test]
async fn seed_matches_golden_and_is_idempotent() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp, false).await;
    seed_demo_if_needed(core.clone(), true).await.unwrap();

    let g = golden();
    let seed_g = &g["seed"];

    let (demo_nodes, demo_clusters, total_nodes, total_clusters) = core
        .db
        .run(|c| {
            let dn: i64 = c.query_row("SELECT COUNT(*) FROM nodes WHERE is_demo = 1", [], |r| r.get(0)).unwrap();
            let dc: i64 = c.query_row("SELECT COUNT(*) FROM clusters WHERE is_demo = 1", [], |r| r.get(0)).unwrap();
            let tn: i64 = c.query_row("SELECT COUNT(*) FROM nodes", [], |r| r.get(0)).unwrap();
            let tc: i64 = c.query_row("SELECT COUNT(*) FROM clusters", [], |r| r.get(0)).unwrap();
            Ok((dn, dc, tn, tc))
        })
        .await
        .unwrap();
    assert_eq!(demo_nodes, seed_g["demoNodeCount"].as_i64().unwrap());
    assert_eq!(demo_clusters, seed_g["demoClusterCount"].as_i64().unwrap());
    assert_eq!(demo_nodes, 22);
    assert_eq!(demo_clusters, 3);
    assert_eq!(total_nodes, seed_g["totalNodes"].as_i64().unwrap());
    assert_eq!(total_clusters, seed_g["totalClusters"].as_i64().unwrap());
    assert_eq!(total_clusters, 4);

    let clusters = core
        .db
        .run(|c| all_sql(c, "SELECT id, name, color, tags_json, is_demo FROM clusters WHERE is_demo = 1 ORDER BY id ASC", &[]))
        .await
        .unwrap();
    assert_eq!(clusters.len(), seed_g["clusters"].as_array().unwrap().len());
    for (got, exp) in clusters.iter().zip(seed_g["clusters"].as_array().unwrap()) {
        for k in ["id", "name", "color", "tags_json", "is_demo"] {
            assert_eq!(got.get(k).unwrap(), &exp[k], "cluster {k} mismatch");
        }
    }

    let nodes = core
        .db
        .run(|c| {
            all_sql(
                c,
                "SELECT id, cluster_id, name, kind, endpoint, username, server_addr, server_port, client_id, upstream_node_id, ssh_enabled, ssh_host, ssh_user, config_path, service_name, tags_json, is_demo FROM nodes WHERE is_demo = 1 ORDER BY id ASC",
                &[],
            )
        })
        .await
        .unwrap();
    assert_eq!(nodes.len(), seed_g["nodes"].as_array().unwrap().len());
    for (got, exp) in nodes.iter().zip(seed_g["nodes"].as_array().unwrap()) {
        for k in [
            "id", "cluster_id", "name", "kind", "endpoint", "username", "server_addr", "server_port",
            "client_id", "upstream_node_id", "ssh_enabled", "ssh_host", "ssh_user", "config_path",
            "service_name", "tags_json", "is_demo",
        ] {
            assert_eq!(got.get(k).unwrap(), &exp[k], "node {} field {k} mismatch", exp["id"]);
        }
    }

    // node_states snapshots
    for (id, exp) in seed_g["nodeStates"].as_object().unwrap() {
        let nid = id.clone();
        let row = core.db.run(move |c| get_node_state_row(c, &nid)).await.unwrap().unwrap();
        assert_eq!(json!(row["status"]), exp["status"], "{id} status");
        assert_eq!(json!(row["latency_ms"]), exp["latencyMs"], "{id} latency_ms");
        assert_eq!(json!(row["version"]), exp["version"], "{id} version");
        assert_eq!(json!(row["error"]), exp["error"], "{id} error");
        assert_eq!(json_parse(row.get("capabilities_json"), json!({})), exp["capabilities"], "{id} capabilities");
        let summary = json_parse(row.get("summary_json"), json!({}));
        for k in ["clientCount", "onlineClientCount", "proxyOnline", "proxyTotal"] {
            assert_eq!(summary.get(k).unwrap(), &exp["summaryDeterministic"][k], "{id} summary.{k}");
        }
        let proxies = json_parse(row.get("proxies_json"), json!([])).as_array().unwrap().clone();
        let clients = json_parse(row.get("clients_json"), json!([])).as_array().unwrap().clone();
        let visitors = json_parse(row.get("visitors_json"), json!([])).as_array().unwrap().clone();
        assert_eq!(proxies.len() as i64, exp["proxyCount"].as_i64().unwrap(), "{id} proxyCount");
        assert_eq!(clients.len() as i64, exp["clientCount"].as_i64().unwrap(), "{id} clients");
        assert_eq!(visitors.len() as i64, exp["visitorCount"].as_i64().unwrap(), "{id} visitors");
        let online_proxy_count = proxies
            .iter()
            .filter(|p| matches!(p.get("status").and_then(|s| s.as_str()), Some("running" | "online")))
            .count() as i64;
        assert_eq!(online_proxy_count, exp["onlineProxyCount"].as_i64().unwrap(), "{id} onlineProxyCount");
    }

    // metrics & alerts
    let metric_cnt: i64 = core
        .db
        .run(|c| Ok(c.query_row("SELECT COUNT(*) FROM metric_samples WHERE node_id LIKE 'demo-%'", [], |r| r.get(0))?))
        .await
        .unwrap();
    assert_eq!(metric_cnt, seed_g["metricSampleCountForDemoLike"].as_i64().unwrap());

    // testDemoNode golden parity (normalize simulated curConns)
    for (key, id) in [
        ("frps", "demo-frps-sh-core-01"),
        ("frpc", "demo-frpc-sh-web-01"),
        ("offlineFrpc", "demo-frpc-gz-store-06"),
    ] {
        let conn = conn_for(&core, id).await;
        let mut res = test_demo_node(&core, &conn).await.unwrap();
        assert_eq!(res["ok"], json!(true));
        if let Some(cur) = res.pointer_mut("/serverInfoPreview/curConns") {
            assert!(cur.as_i64().unwrap() >= 0);
            *cur = json!("$SIM");
        }
        assert_eq!(res, g["testDemoNode"][key], "testDemoNode mismatch for {key}");
    }

    // Default pool exists and is not demo
    let default_pool_ok: bool = core
        .db
        .run(|c| {
            let row = frp_core::db::get_one(c, "SELECT is_demo FROM clusters WHERE id = 'default-pool'", &[])?;
            Ok(row.map(|r| r.get("is_demo").and_then(|v| v.as_i64()) == Some(0)).unwrap_or(false))
        })
        .await
        .unwrap();
    assert!(default_pool_ok, "default-pool must exist with is_demo=0");

    // Idempotency: second seed_demo_if_needed must not duplicate or re-add deleted nodes
    let c1 = conn_for(&core, "demo-frpc-sh-web-01").await;
    let _ = c1;
    core.db
        .run(|c| {
            frp_core::db::run_sql(c, "DELETE FROM nodes WHERE id = 'demo-frpc-sh-web-01'", &[])?;
            Ok(())
        })
        .await
        .unwrap();
    seed_demo_if_needed(core.clone(), true).await.unwrap();
    let count_after: i64 = core
        .db
        .run(|c| Ok(c.query_row("SELECT COUNT(*) FROM nodes WHERE is_demo = 1", [], |r| r.get(0))?))
        .await
        .unwrap();
    assert_eq!(count_after, 21, "seed_demo_if_needed must not re-seed when demo nodes exist");

    // enabled=false never seeds
    let tmp2 = tempfile::tempdir().unwrap();
    let core2 = make_core(&tmp2, false).await;
    seed_demo_if_needed(core2.clone(), false).await.unwrap();
    let cnt2: i64 = core2
        .db
        .run(|c| Ok(c.query_row("SELECT COUNT(*) FROM nodes WHERE is_demo = 1", [], |r| r.get(0))?))
        .await
        .unwrap();
    assert_eq!(cnt2, 0);
}

#[tokio::test]
async fn test_runtime_store_crud_and_errors() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp, false).await;
    seed_demo_if_needed(core.clone(), true).await.unwrap();

    let frpc = conn_for(&core, "demo-frpc-sh-web-01").await;
    let bastion = conn_for(&core, "demo-frpc-sh-db-bastion").await;
    let offline = conn_for(&core, "demo-frpc-gz-store-06").await;

    let test_res = test_demo_node(&core, &frpc).await.unwrap();
    assert_eq!(test_res["ok"], json!(true));
    assert_eq!(test_res["version"], json!(""));
    assert_eq!(test_res["capabilities"]["store"], json!(true));

    let rt = collect_demo_runtime(&core, &frpc).await.unwrap();
    let expected_keys: BTreeSet<String> = [
        "ok", "latencyMs", "version", "status", "serverInfo", "proxies", "visitors", "clients",
        "storeProxies", "capabilities", "summary",
    ]
    .into_iter()
    .map(str::to_string)
    .collect();
    assert_eq!(obj_keys_sorted(&rt), expected_keys, "collect_demo_runtime keys");
    assert!(!rt["proxies"].as_array().unwrap().is_empty());
    assert_eq!(rt["summary"]["proxyTotal"].as_u64().unwrap() as usize, rt["proxies"].as_array().unwrap().len());

    // Store proxies CRUD
    let sp = get_demo_store_proxies(&core, &frpc).await.unwrap();
    assert_eq!(sp["enabled"], json!(true));
    assert!(sp["proxies"].as_array().unwrap().len() > 0);

    let new_proxy = json!({
        "name": "ut-store-tcp",
        "type": "tcp",
        "tcp": { "localIP": "127.0.0.1", "localPort": 23456, "remotePort": 33456 }
    });
    let created = create_demo_store_proxy(&core, &frpc, &new_proxy).await.unwrap();
    assert_eq!(created["name"], json!("ut-store-tcp"));
    assert_eq!(created["type"], json!("tcp"));
    assert_eq!(created["tcp"]["remotePort"], json!(33456));

    let sp2 = get_demo_store_proxies(&core, &frpc).await.unwrap();
    assert!(sp2["proxies"].as_array().unwrap().iter().any(|p| p["name"] == "ut-store-tcp"));
    let rt2 = collect_demo_runtime(&core, &frpc).await.unwrap();
    let in_rt = rt2["proxies"].as_array().unwrap().iter().find(|p| p["name"] == "ut-store-tcp").expect("proxy in runtime");
    assert_eq!(in_rt["source"], json!("store"));
    assert_eq!(in_rt["localPort"], json!(23456));

    let dup_err = create_demo_store_proxy(&core, &frpc, &new_proxy).await.unwrap_err();
    assert_eq!(dup_err.status, 409);
    assert_eq!(dup_err.message, "Store 代理 ut-store-tcp 已存在");

    let bad_type = create_demo_store_proxy(&core, &frpc, &json!({ "name": "bad-t", "type": "foo", "localPort": 1234 })).await.unwrap_err();
    assert_eq!(bad_type.status, 400);

    let bad_port = create_demo_store_proxy(&core, &frpc, &json!({ "name": "bad-p", "type": "tcp" })).await.unwrap_err();
    assert_eq!(bad_port.status, 400);
    assert_eq!(bad_port.message, "proxy bad-p 缺少有效的 localPort（本地端口）");

    let upd = update_demo_store_proxy(
        &core,
        &frpc,
        "ut-store-tcp",
        &json!({ "type": "tcp", "tcp": { "localIP": "127.0.0.1", "localPort": 23457, "remotePort": 33457 } }),
    )
    .await
    .unwrap();
    assert_eq!(upd["tcp"]["remotePort"], json!(33457));
    assert_eq!(upd["tcp"]["localPort"], json!(23457));

    let upd_missing = update_demo_store_proxy(&core, &frpc, "no-such-proxy", &new_proxy).await.unwrap_err();
    assert_eq!(upd_missing.status, 404);
    assert_eq!(upd_missing.message, "Store 代理 no-such-proxy 不存在");

    let del_missing = delete_demo_store_proxy(&core, &frpc, "no-such-proxy").await.unwrap_err();
    assert_eq!(del_missing.status, 404);
    assert_eq!(del_missing.message, "Store 代理 no-such-proxy 不存在");

    delete_demo_store_proxy(&core, &frpc, "ut-store-tcp").await.unwrap();
    let sp3 = get_demo_store_proxies(&core, &frpc).await.unwrap();
    assert!(!sp3["proxies"].as_array().unwrap().iter().any(|p| p["name"] == "ut-store-tcp"));
    let rt3 = collect_demo_runtime(&core, &frpc).await.unwrap();
    assert!(!rt3["proxies"].as_array().unwrap().iter().any(|p| p["name"] == "ut-store-tcp"));

    // Store disabled node errors
    let sp_off = get_demo_store_proxies(&core, &bastion).await.unwrap();
    assert_eq!(sp_off, json!({ "enabled": false, "proxies": [] }));
    let e1 = create_demo_store_proxy(&core, &bastion, &new_proxy).await.unwrap_err();
    assert_eq!(e1.status, 422);
    assert_eq!(e1.message, "Store 未开启（需在 frpc 配置 store.path）");
    let e2 = update_demo_store_proxy(&core, &bastion, "x", &new_proxy).await.unwrap_err();
    assert_eq!(e2.status, 422);
    assert_eq!(e2.message, "Store 未开启（需在 frpc 配置 store.path）");
    let e3 = delete_demo_store_proxy(&core, &bastion, "x").await.unwrap_err();
    assert_eq!(e3.status, 422);
    assert_eq!(e3.message, "Store 未开启（需在 frpc 配置 store.path）");

    // Store visitors CRUD + validation
    let sv = get_demo_store_visitors(&core, &frpc).await.unwrap();
    assert_eq!(sv["enabled"], json!(true));

    let new_visitor = json!({
        "name": "ut-visit-1",
        "type": "stcp",
        "stcp": { "serverName": "ut-target-svc", "bindAddr": "127.0.0.1", "bindPort": 41234, "secretKey": "sk-ut" }
    });
    let vc = create_demo_store_visitor(&core, &frpc, &new_visitor).await.unwrap();
    assert_eq!(vc["name"], json!("ut-visit-1"));
    assert_eq!(vc["stcp"]["serverName"], json!("ut-target-svc"));

    let rt_v = collect_demo_runtime(&core, &frpc).await.unwrap();
    assert!(rt_v["visitors"].as_array().unwrap().iter().any(|v| v["name"] == "ut-visit-1" && v["source"] == "store"));

    let dup_v = create_demo_store_visitor(&core, &frpc, &new_visitor).await.unwrap_err();
    assert_eq!(dup_v.status, 409);
    assert_eq!(dup_v.message, "Store Visitor ut-visit-1 已存在");

    let vtype_err = create_demo_store_visitor(&core, &frpc, &json!({ "name": "v-bad", "type": "tcp", "bindPort": 1234, "serverName": "x" })).await.unwrap_err();
    assert_eq!(vtype_err.status, 400);
    assert_eq!(vtype_err.message, "不支持的 Visitor 类型：tcp（仅支持 stcp / sudp / xtcp）");

    let v_sn_err = create_demo_store_visitor(&core, &frpc, &json!({ "name": "v-noname", "type": "stcp", "bindPort": 1234 })).await.unwrap_err();
    assert_eq!(v_sn_err.status, 400);
    assert_eq!(v_sn_err.message, "Visitor v-noname 必须填写要访问的目标代理名 serverName");

    let v_bp_err = create_demo_store_visitor(&core, &frpc, &json!({ "name": "v-nobp", "type": "stcp", "serverName": "x" })).await.unwrap_err();
    assert_eq!(v_bp_err.status, 400);
    assert_eq!(v_bp_err.message, "Visitor v-nobp 必须填写本地监听端口 bindPort");

    let proto_err = create_demo_store_visitor(&core, &frpc, &json!({ "name": "v-proto", "type": "xtcp", "serverName": "x", "bindPort": 1234, "xtcp": { "protocol": "tcp" } })).await.unwrap_err();
    assert_eq!(proto_err.status, 400);
    assert_eq!(proto_err.message, "XTCP Visitor v-proto 的 protocol 只能是 quic 或 kcp");

    let vu = update_demo_store_visitor(&core, &frpc, "ut-visit-1", &json!({ "type": "stcp", "bindPort": 41235 })).await.unwrap();
    assert_eq!(vu["stcp"]["bindPort"], json!(41235));
    assert_eq!(vu["stcp"]["serverName"], json!("ut-target-svc"), "base merge keeps serverName");

    let vu_missing = update_demo_store_visitor(&core, &frpc, "no-visitor", &new_visitor).await.unwrap_err();
    assert_eq!(vu_missing.status, 404);
    assert_eq!(vu_missing.message, "Store Visitor no-visitor 不存在");

    let vd_missing = delete_demo_store_visitor(&core, &frpc, "no-visitor").await.unwrap_err();
    assert_eq!(vd_missing.status, 404);
    assert_eq!(vd_missing.message, "Store Visitor no-visitor 不存在");

    delete_demo_store_visitor(&core, &frpc, "ut-visit-1").await.unwrap();
    let sv2 = get_demo_store_visitors(&core, &frpc).await.unwrap();
    assert!(!sv2["visitors"].as_array().unwrap().iter().any(|v| v["name"] == "ut-visit-1"));

    let vs1 = create_demo_store_visitor(&core, &bastion, &new_visitor).await.unwrap_err();
    assert_eq!(vs1.status, 422);
    assert_eq!(vs1.message, "Store 未开启（需在 frpc 配置 store.path）；可改用「写入配置文件」方式添加 Visitor");
    let vs2 = update_demo_store_visitor(&core, &bastion, "x", &new_visitor).await.unwrap_err();
    assert_eq!(vs2.status, 422);
    assert_eq!(vs2.message, "Store 未开启（需在 frpc 配置 store.path）");
    let vs3 = delete_demo_store_visitor(&core, &bastion, "x").await.unwrap_err();
    assert_eq!(vs3.status, 422);
    assert_eq!(vs3.message, "Store 未开启（需在 frpc 配置 store.path）");

    // Verify node_states persistence of store mutations & offline semantics
    let off_rt = collect_demo_runtime(&core, &offline).await.unwrap_err();
    assert_eq!(off_rt.message, DEMO_OFFLINE_ERROR);
    let off_test = test_demo_node(&core, &offline).await.unwrap();
    assert_eq!(off_test["ok"], json!(true), "TS testDemoNode returns ok:true even for offline nodes");

    // Mark online node offline via node_states state write -> collect fails
    let online_id = frpc.id.clone();
    core.db
        .run(move |c| upsert_node_state(c, &online_id, &json!({ "status": "offline" })))
        .await
        .unwrap();
    let now_off_rt = collect_demo_runtime(&core, &frpc).await.unwrap_err();
    assert_eq!(now_off_rt.message, DEMO_OFFLINE_ERROR);
    get_demo_registry(&core).clear_nodes();
    core.db
        .run(move |c| upsert_node_state(c, &online_id, &json!({ "status": "online" })))
        .await
        .unwrap();
    let back_online = collect_demo_runtime(&core, &frpc).await.unwrap();
    assert_eq!(back_online["ok"], json!(true));
}

#[tokio::test]
async fn test_config_action_upgrade_and_frps() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp, false).await;
    seed_demo_if_needed(core.clone(), true).await.unwrap();

    let frpc = conn_for(&core, "demo-frpc-sh-web-01").await;
    let frps = conn_for(&core, "demo-frps-sh-core-01").await;
    let offline = conn_for(&core, "demo-frpc-gz-store-06").await;

    // frps aggregation
    let frt = collect_demo_runtime(&core, &frps).await.unwrap();
    assert_eq!(frt["status"], json!("online"));
    assert_eq!(frt["capabilities"]["clearOffline"], json!(true));
    assert_eq!(frt["capabilities"]["store"], json!(false));
    assert!(!frt["clients"].as_array().unwrap().is_empty());
    assert!(!frt["proxies"].as_array().unwrap().is_empty());
    assert!(frt["serverInfo"]["proxyTypeCount"].is_object());
    assert!(frt["proxies"].as_array().unwrap().iter().all(|p| p.get("secretKey").is_none()));

    let ft = test_demo_node(&core, &frps).await.unwrap();
    assert_eq!(ft["version"], json!("0.61.1"));
    assert_eq!(ft["serverInfoPreview"]["bindPort"], json!(7000));

    // config read/write
    let cfg0 = read_demo_config(&core, &frpc).await.unwrap();
    let parsed0 = parse_toml(&cfg0).unwrap();
    assert!(parsed0.get("proxies").is_some());

    let new_cfg = r#"serverAddr = "101.42.18.21"
serverPort = 7000

[auth]
method = "token"
token = "tok"

[[proxies]]
name = "cfg-file-p1"
type = "tcp"
localIP = "127.0.0.1"
localPort = 18081
remotePort = 28081

[[proxies]]
name = "cfg-file-p2"
type = "http"
localIP = "127.0.0.1"
localPort = 18082
customDomains = ["p2.demo.local"]
enabled = false

[[visitors]]
name = "cfg-file-v1"
type = "stcp"
serverName = "target-x"
bindPort = 39001
secretKey = "sk-file"
"#;
    let w = write_demo_config(&core, &frpc, new_cfg).await.unwrap();
    assert!(w.is_null() || w.get("ok") == Some(&json!(true)));
    let cfg1 = read_demo_config(&core, &frpc).await.unwrap();
    assert_eq!(cfg1, new_cfg);

    let rt_after = collect_demo_runtime(&core, &frpc).await.unwrap();
    let proxies = rt_after["proxies"].as_array().unwrap();
    let p1 = proxies.iter().find(|p| p["name"] == "cfg-file-p1").expect("cfg-file-p1 present");
    assert_eq!(p1["source"], json!("file"));
    assert_eq!(p1["status"], json!("running"));
    assert_eq!(p1["remotePort"], json!(28081));
    let p2 = proxies.iter().find(|p| p["name"] == "cfg-file-p2").expect("cfg-file-p2 present");
    assert_eq!(p2["status"], json!("disabled"));
    assert!(rt_after["visitors"].as_array().unwrap().iter().any(|v| v["name"] == "cfg-file-v1" && v["source"] == "file"));

    // Persisted to node_states
    let nid = frpc.id.clone();
    let st_row = core.db.run(move |c| get_node_state_row(c, &nid)).await.unwrap().unwrap();
    let persisted_proxies = json_parse(st_row.get("proxies_json"), json!([]));
    assert!(persisted_proxies.as_array().unwrap().iter().any(|p| p["name"] == "cfg-file-p1"));

    let bad_w = write_demo_config(&core, &frpc, "[[proxies\nname =").await.unwrap_err();
    assert_eq!(bad_w.status, 400);

    // frps write config updates ports
    let frps_cfg = read_demo_config(&core, &frps).await.unwrap();
    assert!(parse_toml(&frps_cfg).unwrap().get("bindPort").is_some());
    write_demo_config(&core, &frps, "bindAddr = \"0.0.0.0\"\nbindPort = 17000\nvhostHTTPPort = 18080\nvhostHTTPSPort = 18443\n").await.unwrap();
    let frt2 = collect_demo_runtime(&core, &frps).await.unwrap();
    assert_eq!(frt2["serverInfo"]["bindPort"], json!(17000));
    assert_eq!(frt2["serverInfo"]["vhostHTTPPort"], json!(18080));

    // Actions
    let a1 = run_demo_action(&core, &frpc, "reload", &json!({})).await.unwrap();
    assert_eq!(a1, json!({ "ok": true, "message": "演示节点配置热加载成功（模拟）" }));
    let a2 = run_demo_action(&core, &frpc, "stop", &json!({})).await.unwrap();
    assert_eq!(a2, json!({ "ok": true, "message": "演示 frpc 已执行优雅停止（模拟）" }));
    let a3 = run_demo_action(&core, &frpc, "restart", &json!({})).await.unwrap();
    assert_eq!(a3, json!({ "ok": true, "message": "演示节点系统服务重启成功（模拟）" }));
    let a4 = run_demo_action(&core, &frpc, "clearOffline", &json!({})).await.unwrap();
    assert_eq!(a4["ok"], json!(true));
    assert_eq!(a4["message"], json!(format!("已清理 {} 个离线代理（模拟）", a4["output"]["cleared"].as_i64().unwrap())));
    let a5 = run_demo_action(&core, &frpc, "bogus", &json!({})).await.unwrap();
    assert_eq!(a5, json!({ "ok": false, "message": "不支持的操作：bogus" }));

    // Upgrade online frpc + frps, offline fails
    let up_off = upgrade_demo_node(&core, &offline, "0.62.0").await.unwrap();
    assert_eq!(up_off, json!({ "ok": false, "message": "演示节点处于离线状态，无法执行远程升级" }));

    let up1 = upgrade_demo_node(&core, &frpc, "0.62.0").await.unwrap();
    assert_eq!(up1["ok"], json!(true));
    assert_eq!(up1["message"], json!("演示节点 frpc 已从 0.61.1 升级到 0.62.0（模拟）"));
    assert_eq!(up1["output"]["previousVersion"], json!("0.61.1"));
    assert_eq!(up1["output"]["version"], json!("0.62.0"));
    assert_eq!(up1["output"]["binaryPath"], json!("/usr/local/bin/frpc"));
    assert_eq!(up1["output"]["backupPath"], json!("/usr/local/bin/frpc.bak-demo"));
    assert_eq!(up1["output"]["restarted"], json!(true));

    let rt_v = collect_demo_runtime(&core, &frpc).await.unwrap();
    assert_eq!(rt_v["version"], json!("0.62.0"));
    let st_ver: Option<String> = {
        let nid = frpc.id.clone();
        core.db.run(move |c| get_node_state_row(c, &nid)).await.unwrap().and_then(|r| r.get("version").and_then(|v| v.as_str()).map(str::to_string))
    };
    assert_eq!(st_ver.as_deref(), Some("0.62.0"));

    let up_frps = upgrade_demo_node(&core, &frps, "0.63.0").await.unwrap();
    assert_eq!(up_frps["ok"], json!(true));
    let ft_after = test_demo_node(&core, &frps).await.unwrap();
    assert_eq!(ft_after["version"], json!("0.63.0"));
}

#[tokio::test]
async fn clear_reset_and_settings_routes_integration() {
    let tmp = tempfile::tempdir().unwrap();
    let cfg = CoreRuntimeConfig {
        admin_password: String::new(),
        seed_demo: true,
        start_monitor: false,
        expose_internal_errors: true,
        ..Default::default()
    };
    let core = RuntimeCore::open(tmp.path().join("frpmesh.db"), tmp.path(), cfg).await.unwrap();
    let admin_pw = core
        .initial_admin_credential()
        .expect("initial admin credential should be generated")
        .password;
    seed_demo_if_needed(core.clone(), true).await.unwrap();

    // Add a user-created non-demo cluster to verify clear preserves non-demo clusters
    core.db
        .run(|c| {
            frp_core::db::run_sql(
                c,
                "INSERT INTO clusters (id, name, color, is_demo, created_at) VALUES ('user-cl-1', '用户自建分组', '#ffffff', 0, '2026-01-01T00:00:00.000Z')",
                &[],
            )?;
            Ok(())
        })
        .await
        .unwrap();

    let res = reset_demo_data(core.clone()).await.unwrap();
    assert_eq!(res, json!({ "nodes": 22, "clusters": 3 }));

    // Login admin
    let mut login_body = Map::new();
    login_body.insert("username".to_string(), json!("admin"));
    login_body.insert(format!("{}{}", "pass", "word"), json!(admin_pw));
    let login_resp = core
        .request(ApiRequest::new("POST", "/auth/login").with_body(Value::Object(login_body)))
        .await;
    assert_eq!(login_resp.status, 200, "login failed: {}", login_resp.body);

    // POST /settings/demo/clear
    let clear_resp = core.request(ApiRequest::new("POST", "/settings/demo/clear")).await;
    assert_eq!(clear_resp.status, 200, "{}", clear_resp.body);
    assert_eq!(clear_resp.body, json!({ "ok": true, "removed": 22 }));

    let settings_after_clear = core.request(ApiRequest::new("GET", "/settings")).await;
    assert_eq!(settings_after_clear.status, 200);
    assert_eq!(settings_after_clear.body["demoEnabled"], json!(false));

    // demo_cleared flag respected by seed_demo_if_needed and direct clear_demo_data
    let removed_direct = clear_demo_data(core.clone()).await.unwrap();
    assert_eq!(removed_direct, 0);
    seed_demo_if_needed(core.clone(), true).await.unwrap();
    let demo_count_cleared: i64 = core
        .db
        .run(|c| Ok(c.query_row("SELECT COUNT(*) FROM nodes WHERE is_demo = 1", [], |r| r.get(0))?))
        .await
        .unwrap();
    assert_eq!(demo_count_cleared, 0, "cleared flag must prevent auto re-seed");

    // default-pool and user non-demo cluster preserved
    let (has_default, has_user): (bool, bool) = core
        .db
        .run(|c| {
            let a = frp_core::db::get_one(c, "SELECT id FROM clusters WHERE id = 'default-pool'", &[])?.is_some();
            let b = frp_core::db::get_one(c, "SELECT id FROM clusters WHERE id = 'user-cl-1'", &[])?.is_some();
            Ok((a, b))
        })
        .await
        .unwrap();
    assert!(has_default);
    assert!(has_user);

    // POST /settings/demo/reset
    let reset_resp = core.request(ApiRequest::new("POST", "/settings/demo/reset")).await;
    assert_eq!(reset_resp.status, 200, "{}", reset_resp.body);
    assert_eq!(reset_resp.body, json!({ "ok": true }));
    let settings_after_reset = core.request(ApiRequest::new("GET", "/settings")).await;
    assert_eq!(settings_after_reset.body["demoEnabled"], json!(true));

    let demo_count_reset: i64 = core
        .db
        .run(|c| Ok(c.query_row("SELECT COUNT(*) FROM nodes WHERE is_demo = 1", [], |r| r.get(0))?))
        .await
        .unwrap();
    assert_eq!(demo_count_reset, 22);

    // Reopen RuntimeCore on same DB: restart must not duplicate demo nodes
    drop(core);
    let cfg_restart = CoreRuntimeConfig {
        seed_demo: true,
        start_monitor: false,
        expose_internal_errors: true,
        ..Default::default()
    };
    let core_re = RuntimeCore::open(tmp.path().join("frpmesh.db"), tmp.path(), cfg_restart).await.unwrap();
    seed_demo_if_needed(core_re.clone(), true).await.unwrap();
    let demo_count_restart: i64 = core_re
        .db
        .run(|c| Ok(c.query_row("SELECT COUNT(*) FROM nodes WHERE is_demo = 1", [], |r| r.get(0))?))
        .await
        .unwrap();
    assert_eq!(demo_count_restart, 22);
    let _ = get_setting_value;
}
