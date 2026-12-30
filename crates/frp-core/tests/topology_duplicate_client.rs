//! 回归测试：同一个 frpc 未配置固定 clientID 时，frps `/api/clients` 上报的是随机 runID，
//! 拓扑不能因为找不到 clientId 匹配就把同一个物理客户端画成「未直管 disc-* + 已纳管 node-*」两张卡片。

use frp_core::db::run_sql;
use frp_core::runtime::{CoreRuntimeConfig, RuntimeCore};
use frp_core::services::topology::build_topology_graph;
use serde_json::{json, Value};
use std::sync::Arc;

async fn make_core(tmp: &tempfile::TempDir) -> Arc<RuntimeCore> {
    let cfg = CoreRuntimeConfig {
        admin_password: "TopoAdmin123!".to_string(),
        seed_demo: false,
        start_monitor: false,
        expose_internal_errors: true,
        ..Default::default()
    };
    RuntimeCore::open(tmp.path().join("frpmesh.db"), tmp.path(), cfg)
        .await
        .unwrap()
}

fn frps_proxy(name: &str, client_id: &str, local_port: i64, remote_port: i64) -> Value {
    json!({
        "name": name,
        "type": "tcp",
        "status": "online",
        "localAddr": format!("127.0.0.1:{local_port}"),
        "remoteAddr": format!(":{remote_port}"),
        "localPort": local_port,
        "remotePort": remote_port,
        "curConns": 1,
        "clientId": client_id,
        "user": "",
    })
}

fn frpc_proxy(name: &str, remote_port: i64, online: bool) -> Value {
    json!({
        "name": name,
        "type": "tcp",
        "status": if online { "online" } else { "offline" },
        "localAddr": "127.0.0.1:8080",
        "remoteAddr": format!("121.41.123.129:{remote_port}"),
        "localPort": 8080,
        "remotePort": remote_port,
        "curConns": if online { 2 } else { 0 },
    })
}

async fn seed_screenshot_scenario(core: &Arc<RuntimeCore>) {
    let frps_clients = json!([
        {
            "key": "4b39c07ec5403...",
            "clientID": "4b39c07ec5403...",
            "runID": "4b39c07ec5403...",
            "user": "",
            "hostname": "DESKTOP-RANDOM",
            "clientIP": "120.202.181.86",
            "version": "0.61.0",
            "wireProtocol": "tcp",
            "online": true,
        },
        {
            "key": "true-unmanaged",
            "clientID": "true-unmanaged",
            "runID": "true-unmanaged",
            "user": "",
            "hostname": "other-pc",
            "clientIP": "203.0.113.50",
            "version": "0.61.0",
            "wireProtocol": "tcp",
            "online": true,
        }
    ])
    .to_string();

    // frps 侧只在线看到 3 条业务隧道（:35064 :35774 :36010），无管理隧道候选地址
    let frps_proxies = json!([
        frps_proxy("web-1", "4b39c07ec5403...", 8080, 35064),
        frps_proxy("web-2", "4b39c07ec5403...", 8081, 35774),
        frps_proxy("web-3", "4b39c07ec5403...", 8082, 36010),
        frps_proxy("other-svc", "true-unmanaged", 9000, 40001),
    ])
    .to_string();

    // frpc 自身上报 5 条隧道，其中包含共享端口 :35064 / :35774
    let frpc_proxies = json!([
        frpc_proxy("svc-1", 35064, true),
        frpc_proxy("svc-2", 35774, true),
        frpc_proxy("svc-3", 35494, false),
        frpc_proxy("svc-4", 36100, false),
        frpc_proxy("svc-5", 36101, true),
    ])
    .to_string();

    core.db
        .run(move |conn| {
            let ts = "2026-12-28T00:00:00.000Z";
            run_sql(
                conn,
                "INSERT INTO nodes (id, cluster_id, kind, name, endpoint, username, timeout_ms, server_addr, server_port, client_id, upstream_node_id, created_at, updated_at) VALUES ('f1', 'default-pool', 'frps', 'frps-prod', 'http://frps-a.example.com:7500', 'admin', 6000, '121.41.123.129', 7000, '', NULL, ?1, ?2)",
                &[json!(ts), json!(ts)],
            )?;
            run_sql(
                conn,
                "INSERT INTO nodes (id, cluster_id, kind, name, endpoint, username, timeout_ms, server_addr, server_port, client_id, upstream_node_id, created_at, updated_at) VALUES ('m-mx62', 'default-pool', 'frpc', 'mx62', 'http://100.64.1.25:7400', 'admin', 6000, '121.41.123.129', 7000, 'mx62', 'f1', ?1, ?2)",
                &[json!(ts), json!(ts)],
            )?;

            run_sql(
                conn,
                "INSERT INTO node_states (node_id, status, latency_ms, version, checked_at, summary_json, server_info_json, proxies_json, clients_json) VALUES ('f1', 'online', 12, '0.61.0', ?1, '{\"curConns\":10,\"clientCount\":2,\"onlineClientCount\":2,\"proxyOnline\":4,\"proxyTotal\":4}', '{\"bindPort\":7000,\"vhostHTTPPort\":8080,\"serverAddr\":\"121.41.123.129\"}', ?2, ?3)",
                &[json!(ts), json!(frps_proxies), json!(frps_clients)],
            )?;
            run_sql(
                conn,
                "INSERT INTO node_states (node_id, status, latency_ms, version, checked_at, summary_json, proxies_json, clients_json) VALUES ('m-mx62', 'degraded', 18, '0.61.0', ?1, '{\"curConns\":12,\"clientCount\":0,\"onlineClientCount\":0,\"proxyOnline\":3,\"proxyTotal\":5}', ?2, '[]')",
                &[json!(ts), json!(frpc_proxies)],
            )?;
            Ok(())
        })
        .await
        .unwrap();
}

fn frpc_nodes(graph: &Value) -> Vec<&Value> {
    graph["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|n| n["kind"] == "frpc")
        .collect()
}

#[tokio::test]
async fn topology_does_not_duplicate_same_frpc_when_client_id_is_random_run_id() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    seed_screenshot_scenario(&core).await;

    for client_id in ["mx62", ""] {
        core.db
            .run(move |conn| {
                run_sql(
                    conn,
                    "UPDATE nodes SET client_id = ?1 WHERE id = 'm-mx62'",
                    &[json!(client_id)],
                )
            })
            .await
            .unwrap();

        let graph = core
            .db
            .run(|conn| build_topology_graph(conn))
            .await
            .unwrap();

        let f_nodes = frpc_nodes(&graph);
        let mx62_cards: Vec<&&Value> = f_nodes.iter().filter(|n| n["label"] == "mx62").collect();
        assert_eq!(
            mx62_cards.len(),
            1,
            "mx62 应只出现一张卡片，实际节点: {:?}",
            f_nodes
                .iter()
                .map(|n| (&n["id"], &n["label"], &n["managed"]))
                .collect::<Vec<_>>()
        );
        assert_eq!(mx62_cards[0]["id"], "node-m-mx62");
        assert_eq!(mx62_cards[0]["managed"], true);
        assert_eq!(mx62_cards[0]["refId"], "m-mx62");

        // 不应再产生任何与 runID 相关的未直管卡片
        assert!(
            !f_nodes
                .iter()
                .any(|n| n["id"].as_str().unwrap_or("").contains("disc-")
                    && (n["label"] == "4b39c07ec5403..." || n["sublabel"] == "120.202.181.86")),
            "runID 客户端不应再单独生成 disc-* 卡片: {:?}",
            f_nodes.iter().map(|n| &n["id"]).collect::<Vec<_>>()
        );

        // 真正未纳管的其它客户端仍然正常显示为未直管
        assert_eq!(graph["summary"]["frpc"], 2);
        assert_eq!(graph["summary"]["discoveredOnly"], 1);
        assert_eq!(graph["summary"]["tunnels"], 2);
        let disc_nodes: Vec<&&Value> = f_nodes.iter().filter(|n| n["managed"] == false).collect();
        assert_eq!(disc_nodes.len(), 1);
        assert_eq!(disc_nodes[0]["label"], "true-unmanaged");

        // 链路从 frps 指向唯一的 mx62 卡片
        let edges = graph["edges"].as_array().unwrap();
        let mx62_edges: Vec<&Value> = edges
            .iter()
            .filter(|e| e["source"] == "node-f1" && e["target"] == "node-m-mx62")
            .collect();
        assert_eq!(mx62_edges.len(), 1);
    }
}

#[tokio::test]
async fn topology_keeps_genuinely_different_frpcs_separate() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    seed_screenshot_scenario(&core).await;

    // mx62 的隧道端口与 runID 客户端完全不同（说明确实是两台不同的 frpc），不应被误合并
    let disjoint_proxies = json!([
        frpc_proxy("a", 51001, true),
        frpc_proxy("b", 51002, true),
        frpc_proxy("c", 51003, true),
    ])
    .to_string();
    core.db
        .run(move |conn| {
            run_sql(
                conn,
                "UPDATE node_states SET proxies_json = ?1 WHERE node_id = 'm-mx62'",
                &[json!(disjoint_proxies)],
            )
        })
        .await
        .unwrap();

    let graph = core
        .db
        .run(|conn| build_topology_graph(conn))
        .await
        .unwrap();
    let f_nodes = frpc_nodes(&graph);
    assert!(f_nodes
        .iter()
        .any(|n| n["id"] == "node-m-mx62" && n["managed"] == true));
    assert!(f_nodes
        .iter()
        .any(|n| n["managed"] == false && n["label"] == "4b39c07ec5403..."));
    assert_eq!(graph["summary"]["frpc"], 3);
    assert_eq!(graph["summary"]["discoveredOnly"], 2);
}

#[tokio::test]
async fn topology_same_frps_different_frpc_with_stale_template_ports_stays_separate() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    seed_screenshot_scenario(&core).await;

    let run_b = "run-b-frpc-on-same-host";
    let frps_clients = json!([
        {
            "key": "4b39c07ec5403...",
            "clientID": "4b39c07ec5403...",
            "runID": "4b39c07ec5403...",
            "user": "",
            "hostname": "PC-SHARED",
            "clientIP": "120.202.181.86",
            "version": "0.61.0",
            "wireProtocol": "tcp",
            "online": true,
        },
        {
            "key": run_b,
            "clientID": run_b,
            "runID": run_b,
            "user": "",
            "hostname": "PC-SHARED",
            "clientIP": "120.202.181.86",
            "version": "0.61.0",
            "wireProtocol": "tcp",
            "online": true,
        },
        {
            "key": "true-unmanaged",
            "clientID": "true-unmanaged",
            "runID": "true-unmanaged",
            "user": "",
            "hostname": "other-pc",
            "clientIP": "203.0.113.50",
            "version": "0.61.0",
            "wireProtocol": "tcp",
            "online": true,
        }
    ])
    .to_string();
    let frps_proxies = json!([
        frps_proxy("web-1", "4b39c07ec5403...", 8080, 35064),
        frps_proxy("web-2", "4b39c07ec5403...", 8081, 35774),
        frps_proxy("web-3", "4b39c07ec5403...", 8082, 36010),
        frps_proxy("b-1", run_b, 9001, 35494),
        frps_proxy("b-2", run_b, 9002, 35495),
        frps_proxy("other-svc", "true-unmanaged", 9000, 40001),
    ])
    .to_string();
    // mx62 缓存：在线 3 条 + 离线 2 条历史模板端口（恰为同服务器另一 frpc B 正在跑的 35494/35495）
    let frpc_proxies = json!([
        frpc_proxy("a-1", 35064, true),
        frpc_proxy("a-2", 35774, true),
        frpc_proxy("a-3", 36010, true),
        frpc_proxy("old-1", 35494, false),
        frpc_proxy("old-2", 35495, false),
    ])
    .to_string();
    core.db
        .run(move |conn| {
            run_sql(
                conn,
                "UPDATE node_states SET clients_json = ?1, proxies_json = ?2 WHERE node_id = 'f1'",
                &[json!(frps_clients), json!(frps_proxies)],
            )?;
            run_sql(
                conn,
                "UPDATE node_states SET proxies_json = ?1 WHERE node_id = 'm-mx62'",
                &[json!(frpc_proxies)],
            )?;
            Ok(())
        })
        .await
        .unwrap();

    let graph = core
        .db
        .run(|conn| build_topology_graph(conn))
        .await
        .unwrap();
    let f_nodes = frpc_nodes(&graph);

    let mx62_cards: Vec<&&Value> = f_nodes.iter().filter(|n| n["label"] == "mx62").collect();
    assert_eq!(mx62_cards.len(), 1);
    assert_eq!(mx62_cards[0]["id"], "node-m-mx62");
    assert_eq!(mx62_cards[0]["managed"], true);

    // 同 frps 上另一 frpc B 必须保持独立未直管卡片，绝不能被并入 mx62
    let b_cards: Vec<&&Value> = f_nodes
        .iter()
        .filter(|n| n["managed"] == false && n["label"] == run_b)
        .collect();
    assert_eq!(
        b_cards.len(),
        1,
        "frpc B 应保留独立未直管卡片，实际节点: {:?}",
        f_nodes
            .iter()
            .map(|n| (&n["id"], &n["label"], &n["managed"]))
            .collect::<Vec<_>>()
    );

    // A 合并到 mx62；B 与 true-unmanaged 仍未纳管
    assert_eq!(graph["summary"]["frpc"], 3);
    assert_eq!(graph["summary"]["discoveredOnly"], 2);

    let edges = graph["edges"].as_array().unwrap();
    let into_mx62: Vec<&Value> = edges.iter().filter(|e| e["target"] == "node-m-mx62").collect();
    assert_eq!(into_mx62.len(), 1);
    assert_eq!(into_mx62[0]["source"], "node-f1");
}

#[tokio::test]
async fn topology_never_links_one_frpc_to_two_frps() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;

    let ts = "2026-12-28T00:00:00.000Z";
    let run_f1 = "run-id-on-f1";
    let run_f2 = "run-id-on-f2";
    let f1_clients = json!([{
        "key": run_f1, "clientID": run_f1, "runID": run_f1, "user": "",
        "hostname": "PC-SAME", "clientIP": "120.202.181.86",
        "version": "0.61.0", "wireProtocol": "tcp", "online": true,
    }])
    .to_string();
    let f2_clients = json!([{
        "key": run_f2, "clientID": run_f2, "runID": run_f2, "user": "",
        "hostname": "PC-OTHER", "clientIP": "120.202.181.99",
        "version": "0.61.0", "wireProtocol": "tcp", "online": true,
    }])
    .to_string();
    // 两台 frps（同一分组 default-pool）上都监听相同端口（不同服务器互不冲突）
    let f1_proxies = json!([
        frps_proxy("f1-a", run_f1, 8080, 35064),
        frps_proxy("f1-b", run_f1, 8081, 35774),
        frps_proxy("f1-c", run_f1, 8082, 36010),
    ])
    .to_string();
    let f2_proxies = json!([
        frps_proxy("f2-a", run_f2, 8080, 35064),
        frps_proxy("f2-b", run_f2, 8081, 35774),
        frps_proxy("f2-c", run_f2, 8082, 36010),
    ])
    .to_string();
    let mx62_proxies = json!([
        frpc_proxy("x-1", 35064, true),
        frpc_proxy("x-2", 35774, true),
        frpc_proxy("x-3", 36010, true),
    ])
    .to_string();

    core.db
        .run(move |conn| {
            run_sql(
                conn,
                "INSERT INTO nodes (id, cluster_id, kind, name, endpoint, username, timeout_ms, server_addr, server_port, client_id, upstream_node_id, created_at, updated_at) VALUES ('f1', 'default-pool', 'frps', 'frps-1', 'http://frps1.example.com:7500', 'admin', 6000, '10.0.0.1', 7000, '', NULL, ?1, ?2)",
                &[json!(ts), json!(ts)],
            )?;
            run_sql(
                conn,
                "INSERT INTO nodes (id, cluster_id, kind, name, endpoint, username, timeout_ms, server_addr, server_port, client_id, upstream_node_id, created_at, updated_at) VALUES ('f2', 'default-pool', 'frps', 'frps-2', 'http://frps2.example.com:7500', 'admin', 6000, '10.0.0.2', 7000, '', NULL, ?1, ?2)",
                &[json!(ts), json!(ts)],
            )?;
            // 已纳管 frpc mx62 只属于 f2（serverAddr 指向 f2），但与 f1 上客户端端口完全重合
            run_sql(
                conn,
                "INSERT INTO nodes (id, cluster_id, kind, name, endpoint, username, timeout_ms, server_addr, server_port, client_id, upstream_node_id, created_at, updated_at) VALUES ('m-mx62', 'default-pool', 'frpc', 'mx62', 'http://100.64.1.25:7400', 'admin', 6000, '10.0.0.2', 7000, 'mx62', ?1, ?2, ?3)",
                &[json!("f2"), json!(ts), json!(ts)],
            )?;
            run_sql(
                conn,
                "INSERT INTO node_states (node_id, status, latency_ms, version, checked_at, summary_json, server_info_json, proxies_json, clients_json) VALUES ('f1', 'online', 10, '0.61.0', ?1, '{\"curConns\":5,\"clientCount\":1,\"onlineClientCount\":1,\"proxyOnline\":3,\"proxyTotal\":3}', '{\"bindPort\":7000,\"serverAddr\":\"10.0.0.1\"}', ?2, ?3)",
                &[json!(ts), json!(f1_proxies), json!(f1_clients)],
            )?;
            run_sql(
                conn,
                "INSERT INTO node_states (node_id, status, latency_ms, version, checked_at, summary_json, server_info_json, proxies_json, clients_json) VALUES ('f2', 'online', 10, '0.61.0', ?1, '{\"curConns\":5,\"clientCount\":1,\"onlineClientCount\":1,\"proxyOnline\":3,\"proxyTotal\":3}', '{\"bindPort\":7000,\"serverAddr\":\"10.0.0.2\"}', ?2, ?3)",
                &[json!(ts), json!(f2_proxies), json!(f2_clients)],
            )?;
            run_sql(
                conn,
                "INSERT INTO node_states (node_id, status, latency_ms, version, checked_at, summary_json, proxies_json, clients_json) VALUES ('m-mx62', 'online', 15, '0.61.0', ?1, '{\"curConns\":4,\"clientCount\":0,\"onlineClientCount\":0,\"proxyOnline\":3,\"proxyTotal\":3}', ?2, '[]')",
                &[json!(ts), json!(mx62_proxies)],
            )?;
            Ok(())
        })
        .await
        .unwrap();

    // upstream_node_id 显式为 f2，或为空时由精确 serverAddr+serverPort 严格解析到 f2
    for upstream in [Some("f2"), None] {
        core.db
            .run(move |conn| {
                run_sql(
                    conn,
                    "UPDATE nodes SET upstream_node_id = ?1 WHERE id = 'm-mx62'",
                    &[json!(upstream)],
                )
            })
            .await
            .unwrap();

        let graph = core
            .db
            .run(|conn| build_topology_graph(conn))
            .await
            .unwrap();
        let f_nodes = frpc_nodes(&graph);

        // f2 上的客户端（run_f2）命中 mx62，不再单独生成 disc-*
        assert!(f_nodes
            .iter()
            .all(|n| !(n["managed"] == false && n["label"] == run_f2)));
        // f1 上的客户端（run_f1）即便端口完全重合，也绝不能被错误并入属于 f2 的 mx62
        let f1_disc: Vec<&&Value> = f_nodes
            .iter()
            .filter(|n| n["managed"] == false && n["label"] == run_f1)
            .collect();
        assert_eq!(
            f1_disc.len(),
            1,
            "f1 的未纳管客户端必须保持独立，实际节点: {:?}",
            f_nodes
                .iter()
                .map(|n| (&n["id"], &n["label"], &n["managed"]))
                .collect::<Vec<_>>()
        );
        assert_eq!(graph["summary"]["frpc"], 2);
        assert_eq!(graph["summary"]["discoveredOnly"], 1);

        // 一个 frpc 只能被一个 frps 纳管：mx62 仅有一条来自 f2 的边
        let edges = graph["edges"].as_array().unwrap();
        let into_mx62: Vec<&Value> =
            edges.iter().filter(|e| e["target"] == "node-m-mx62").collect();
        assert_eq!(into_mx62.len(), 1, "mx62 应只有一条上游链路: {:?}", into_mx62);
        assert_eq!(into_mx62[0]["source"], "node-f2");
        assert!(edges
            .iter()
            .all(|e| !(e["source"] == "node-f1" && e["target"] == "node-m-mx62")));
    }
}

#[tokio::test]
async fn topology_same_named_frpcs_each_link_only_their_own_frps() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    let ts = "2026-12-28T00:00:00.000Z";
    let f1_clients = json!([{
        "key": "c1", "clientID": "c1", "runID": "c1", "user": "",
        "hostname": "同名节点", "clientIP": "10.0.0.11", "version": "0.61.0",
        "wireProtocol": "tcp", "online": true,
    }])
    .to_string();
    let f2_clients = json!([{
        "key": "c2", "clientID": "c2", "runID": "c2", "user": "",
        "hostname": "同名节点", "clientIP": "10.0.0.12", "version": "0.61.0",
        "wireProtocol": "tcp", "online": true,
    }])
    .to_string();

    core.db
        .run(move |conn| {
            run_sql(
                conn,
                "INSERT INTO nodes (id, cluster_id, kind, name, endpoint, username, timeout_ms, server_addr, server_port, client_id, upstream_node_id, created_at, updated_at) VALUES ('f1', 'default-pool', 'frps', 'frps-1', 'http://frps1.example.com:7500', 'admin', 6000, '10.0.0.1', 7000, '', NULL, ?1, ?2)",
                &[json!(ts), json!(ts)],
            )?;
            run_sql(
                conn,
                "INSERT INTO nodes (id, cluster_id, kind, name, endpoint, username, timeout_ms, server_addr, server_port, client_id, upstream_node_id, created_at, updated_at) VALUES ('f2', 'default-pool', 'frps', 'frps-2', 'http://frps2.example.com:7500', 'admin', 6000, '10.0.0.2', 7000, '', NULL, ?1, ?2)",
                &[json!(ts), json!(ts)],
            )?;
            run_sql(
                conn,
                "INSERT INTO nodes (id, cluster_id, kind, name, endpoint, username, timeout_ms, server_addr, server_port, client_id, upstream_node_id, created_at, updated_at) VALUES ('m1', 'default-pool', 'frpc', '同名节点', 'http://10.0.0.21:7400', 'admin', 6000, '10.0.0.1', 7000, '', 'f1', ?1, ?2)",
                &[json!(ts), json!(ts)],
            )?;
            run_sql(
                conn,
                "INSERT INTO nodes (id, cluster_id, kind, name, endpoint, username, timeout_ms, server_addr, server_port, client_id, upstream_node_id, created_at, updated_at) VALUES ('m2', 'default-pool', 'frpc', '同名节点', 'http://10.0.0.22:7400', 'admin', 6000, '10.0.0.2', 7000, '', 'f2', ?1, ?2)",
                &[json!(ts), json!(ts)],
            )?;
            for (node_id, clients) in [("f1", f1_clients), ("f2", f2_clients)] {
                run_sql(
                    conn,
                    "INSERT INTO node_states (node_id, status, latency_ms, version, checked_at, summary_json, server_info_json, proxies_json, clients_json) VALUES (?1, 'online', 10, '0.61.0', ?2, '{}', '{\"bindPort\":7000}', '[]', ?3)",
                    &[json!(node_id), json!(ts), json!(clients)],
                )?;
            }
            for (node_id, addr) in [("m1", "10.0.0.1"), ("m2", "10.0.0.2")] {
                let info = format!("{{\"bindPort\":7000,\"serverAddr\":\"{addr}\"}}");
                run_sql(
                    conn,
                    "INSERT INTO node_states (node_id, status, latency_ms, version, checked_at, summary_json, server_info_json, proxies_json, clients_json) VALUES (?1, 'online', 10, '0.61.0', ?2, '{}', ?3, '[]', '[]')",
                    &[json!(node_id), json!(ts), json!(info)],
                )?;
            }
            Ok(())
        })
        .await
        .unwrap();

    let graph = core
        .db
        .run(|conn| build_topology_graph(conn))
        .await
        .unwrap();
    let edges = graph["edges"].as_array().unwrap();
    let into = |target: &str| -> Vec<Value> {
        edges
            .iter()
            .filter(|e| e["target"] == target)
            .cloned()
            .collect()
    };

    let into_m1 = into("node-m1");
    assert_eq!(into_m1.len(), 1, "m1 应只有一条上游链路: {:?}", into_m1);
    assert_eq!(into_m1[0]["source"], "node-f1");
    let into_m2 = into("node-m2");
    assert_eq!(into_m2.len(), 1, "m2 应只有一条上游链路: {:?}", into_m2);
    assert_eq!(into_m2[0]["source"], "node-f2");
    assert!(edges
        .iter()
        .all(|e| !(e["source"] == "node-f2" && e["target"] == "node-m1")));
    assert!(edges
        .iter()
        .all(|e| !(e["source"] == "node-f1" && e["target"] == "node-m2")));
    assert_eq!(graph["summary"]["frpc"], 2);
    assert_eq!(graph["summary"]["discoveredOnly"], 0);
}

#[tokio::test]
async fn topology_one_unbound_frpc_same_name_clients_never_merges_both_frps() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core(&tmp).await;
    let ts = "2026-12-28T00:00:00.000Z";
    let f1_clients = json!([{
        "key": "c1", "clientID": "c1", "runID": "c1", "user": "",
        "hostname": "共享节点", "clientIP": "10.0.0.11", "version": "0.61.0",
        "wireProtocol": "tcp", "online": true,
    }])
    .to_string();
    let f2_clients = json!([{
        "key": "c2", "clientID": "c2", "runID": "c2", "user": "",
        "hostname": "共享节点", "clientIP": "10.0.0.12", "version": "0.61.0",
        "wireProtocol": "tcp", "online": true,
    }])
    .to_string();

    core.db
        .run(move |conn| {
            run_sql(
                conn,
                "INSERT INTO nodes (id, cluster_id, kind, name, endpoint, username, timeout_ms, server_addr, server_port, client_id, upstream_node_id, created_at, updated_at) VALUES ('f1', 'default-pool', 'frps', 'frps-1', 'http://frps1.example.com:7500', 'admin', 6000, '10.0.0.1', 7000, '', NULL, ?1, ?2)",
                &[json!(ts), json!(ts)],
            )?;
            run_sql(
                conn,
                "INSERT INTO nodes (id, cluster_id, kind, name, endpoint, username, timeout_ms, server_addr, server_port, client_id, upstream_node_id, created_at, updated_at) VALUES ('f2', 'default-pool', 'frps', 'frps-2', 'http://frps2.example.com:7500', 'admin', 6000, '10.0.0.2', 7000, '', NULL, ?1, ?2)",
                &[json!(ts), json!(ts)],
            )?;
            run_sql(
                conn,
                "INSERT INTO nodes (id, cluster_id, kind, name, endpoint, username, timeout_ms, server_addr, server_port, client_id, upstream_node_id, created_at, updated_at) VALUES ('m1', 'default-pool', 'frpc', '共享节点', 'http://10.0.0.21:7400', 'admin', 6000, '', 7000, '', NULL, ?1, ?2)",
                &[json!(ts), json!(ts)],
            )?;
            for (node_id, clients) in [("f1", f1_clients), ("f2", f2_clients)] {
                run_sql(
                    conn,
                    "INSERT INTO node_states (node_id, status, latency_ms, version, checked_at, summary_json, server_info_json, proxies_json, clients_json) VALUES (?1, 'online', 10, '0.61.0', ?2, '{}', '{\"bindPort\":7000}', '[]', ?3)",
                    &[json!(node_id), json!(ts), json!(clients)],
                )?;
            }
            run_sql(
                conn,
                "INSERT INTO node_states (node_id, status, latency_ms, version, checked_at, summary_json, server_info_json, proxies_json, clients_json) VALUES ('m1', 'online', 10, '0.61.0', ?1, '{}', '{\"bindPort\":7000}', '[]', '[]')",
                &[json!(ts)],
            )?;
            Ok(())
        })
        .await
        .unwrap();

    let graph = core
        .db
        .run(|conn| build_topology_graph(conn))
        .await
        .unwrap();
    let nodes = graph["nodes"].as_array().unwrap();
    let discovered = nodes
        .iter()
        .filter(|n| n["kind"] == "frpc" && n["managed"] == false)
        .count();
    assert_eq!(discovered, 2, "两台 frps 的客户端都应与同名已纳管节点保持独立: {:?}", nodes);
    let edges = graph["edges"].as_array().unwrap();
    let into_m1: Vec<&Value> = edges.iter().filter(|e| e["target"] == "node-m1").collect();
    assert_eq!(into_m1.len(), 1, "m1 应只有一条上游链路: {:?}", into_m1);
}
