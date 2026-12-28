//! Compatibility tests for `frp_core::frpc_admin` (`shared/frpcAdmin.ts` port).
//!
//! - Ports every test case from `tests/admin-tunnel.test.ts`.
//! - Executes golden vectors generated from real TS execution in
//!   `scripts/generate-frpcadmin-vectors.ts` (`fixtures/frpcadmin_vectors.json`).

use frp_core::frpc_admin::{
    build_frpc_admin_candidates, clean_host_input, find_managed_frpc_for_client, format_host_for_url,
    is_blocked_metadata_host, is_valid_admin_endpoint_url, match_client_proxies,
    render_admin_address_template, resolve_frpc_admin_endpoint, resolve_frps_dial_host,
    DEFAULT_FRPC_WEB_SERVER_PORT,
};
use serde_json::{json, Map, Value};

fn js_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn make_client(over: Value) -> Value {
    let mut m = json!({
        "key": "c1",
        "clientID": "client-1",
        "user": "ops",
        "runID": "run-1",
        "hostname": "store-pc-01",
        "clientIP": "223.104.38.99",
        "version": "0.61.0",
        "wireProtocol": "tcp",
        "online": true,
    });
    merge_over(&mut m, &over, false);
    m
}

/// Mirrors `tcpProxy(over)` in `tests/admin-tunnel.test.ts`.
/// `Value::Null` for `remotePort` in `over` models TS `remotePort: undefined` (omitted key).
fn tcp_proxy(over: Value) -> Value {
    let empty = Map::new();
    let over_map = over.as_object().unwrap_or(&empty);
    let nullish_or = |key: &str, def: Value| -> Value {
        match over_map.get(key) {
            None | Some(Value::Null) => def,
            Some(v) => v.clone(),
        }
    };
    let str_or = |key: &str, def: &str| -> String {
        match over_map.get(key) {
            Some(v) if js_truthy(v) => v.as_str().unwrap_or(def).to_string(),
            _ => def.to_string(),
        }
    };
    let remote_port = nullish_or("remotePort", json!(20022));
    let local_port = nullish_or("localPort", json!(22));
    let local_port_str = match &local_port {
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    };
    let remote_port_str = match &remote_port {
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    };

    let mut m = json!({
        "name": str_or("name", "ssh"),
        "type": str_or("type", "tcp"),
        "status": str_or("status", "online"),
        "localAddr": str_or("localAddr", &format!("127.0.0.1:{local_port_str}")),
        "remoteAddr": str_or("remoteAddr", &format!(":{remote_port_str}")),
        "curConns": 0,
        "todayTrafficIn": 0,
        "todayTrafficOut": 0,
        "localIP": "127.0.0.1",
        "localPort": local_port,
        "clientId": "client-1",
        "user": "ops",
    });
    if js_truthy(&remote_port) {
        m.as_object_mut()
            .unwrap()
            .insert("remotePort".to_string(), remote_port);
    }
    merge_over(&mut m, &over, true);
    m
}

fn merge_over(base: &mut Value, over: &Value, null_removes: bool) {
    if let (Some(b), Some(o)) = (base.as_object_mut(), over.as_object()) {
        for (k, v) in o {
            if null_removes && v.is_null() && k == "remotePort" {
                b.remove(k);
            } else {
                b.insert(k.clone(), v.clone());
            }
        }
    }
}

fn base_frps() -> Value {
    json!({
        "frpsEndpoint": "http://frps.example.com:7500",
        "frpsServerAddr": "frps.example.com",
        "serverInfo": { "bindPort": 7000, "vhostHTTPPort": 8080, "vhostHTTPSPort": 8443 },
    })
}

fn with_base_frps(mut extra: Value) -> Value {
    let mut m = base_frps();
    merge_over(&mut m, &extra, false);
    extra = m;
    extra
}

// 1. 默认推荐地址优先取经 frps 直连的 webServer 隧道，绝不默认使用动态公网 clientIP
#[test]
fn prefers_frps_tunnel_over_dynamic_client_ip() {
    let proxies = json!([
        tcp_proxy(json!({ "name": "ssh", "localPort": 22, "remotePort": 20022 })),
        tcp_proxy(json!({
            "name": "web-biz",
            "type": "http",
            "localPort": 8080,
            "remoteAddr": "shop.example.com",
            "customDomains": ["shop.example.com"],
            "remotePort": null,
        })),
        tcp_proxy(json!({ "name": "frpc-admin", "localPort": 7400, "remotePort": 17400 })),
    ]);
    let res = resolve_frpc_admin_endpoint(&with_base_frps(json!({
        "client": make_client(json!({})),
        "matchedProxies": proxies,
    })));
    assert_eq!(res["suggestedEndpoint"], "http://frps.example.com:17400");
    assert_eq!(res["endpointSource"], "frps-tcp-proxy");
    assert_eq!(res["viaFrps"], true);
    assert_eq!(res["directlyAdoptable"], true);
    assert_eq!(res["usesClientIP"], false);
    assert_eq!(res["adminCandidates"].as_array().unwrap().len(), 1);
    assert!(!res["suggestedEndpoint"]
        .as_str()
        .unwrap()
        .contains("223.104.38.99"));
}

// 2. localPort/remotePort 可从 localAddr/remoteAddr/raw.conf 兜底解析
#[test]
fn local_and_remote_ports_fallback_sources() {
    let p = json!({
        "name": "web-admin",
        "type": "tcp",
        "status": "online",
        "localAddr": "127.0.0.1:7400",
        "remoteAddr": ":27400",
        "curConns": 0,
        "todayTrafficIn": 0,
        "todayTrafficOut": 0,
        "raw": { "conf": { "local_port": 7400, "remote_port": 27400 } },
    });
    let list = build_frpc_admin_candidates(&json!({
        "proxies": [p],
        "frpsEndpoint": "http://1.2.3.4:7500",
    }));
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["endpoint"], "http://1.2.3.4:27400");
    assert_eq!(list[0]["matchedBy"], "localPort");
}

// 3. 非标准本地 webServer 端口仅在明确 frpc 管理命名时识别，且排除 SSH/RDP 等端口
#[test]
fn nonstandard_web_port_by_name_excludes_non_web_ports() {
    let proxies = json!([
        tcp_proxy(json!({ "name": "frpc-admin", "localPort": 19000, "remotePort": 29000 })),
        tcp_proxy(json!({ "name": "admin-panel", "localPort": 8080, "remotePort": 28080 })),
        tcp_proxy(json!({ "name": "frpc-remote-desktop", "localPort": 3389, "remotePort": 23389 })),
        tcp_proxy(json!({ "name": "web-server-ssh", "localPort": 22, "remotePort": 20022 })),
    ]);
    let cands = build_frpc_admin_candidates(&json!({
        "proxies": proxies,
        "frpsEndpoint": "http://frps.example.com",
    }));
    let endpoints: Vec<&str> = cands
        .iter()
        .map(|c| c["endpoint"].as_str().unwrap())
        .collect();
    assert_eq!(endpoints, vec!["http://frps.example.com:29000"]);
    assert_eq!(cands[0]["matchedBy"], "name");
}

// 4. HTTP / HTTPS 代理按 customDomains + vhost 端口推导，支持 subdomainHost
#[test]
fn http_https_custom_domains_vhost_and_subdomain() {
    let proxies = json!([
        tcp_proxy(json!({
            "name": "admin-http",
            "type": "http",
            "localPort": 7400,
            "remotePort": null,
            "remoteAddr": "admin1.example.com",
            "customDomains": ["admin1.example.com"],
        })),
        tcp_proxy(json!({
            "name": "admin-https",
            "type": "https",
            "localPort": 7400,
            "remotePort": null,
            "remoteAddr": "admin2.example.com",
            "customDomains": ["admin2.example.com"],
        })),
    ]);
    let cands = build_frpc_admin_candidates(&json!({
        "proxies": proxies,
        "frpsEndpoint": "https://frps.example.com:7500",
        "serverInfo": { "vhostHTTPPort": 8080, "vhostHTTPSPort": 443 },
    }));
    let by_name = |name: &str| {
        cands
            .iter()
            .find(|c| c["proxyName"] == name)
            .unwrap_or_else(|| panic!("missing candidate {name}"))
    };
    assert_eq!(
        by_name("admin-http")["endpoint"],
        "http://admin1.example.com:8080"
    );
    assert_eq!(
        by_name("admin-https")["endpoint"],
        "https://admin2.example.com"
    );
    assert_eq!(by_name("admin-https")["tlsSkipVerify"], false);

    let sub_cands = build_frpc_admin_candidates(&json!({
        "proxies": [tcp_proxy(json!({
            "name": "sub-admin",
            "type": "http",
            "localPort": 7400,
            "remotePort": null,
            "subdomain": "edge01",
        }))],
        "frpsEndpoint": "https://frps.example.com",
        "serverInfo": { "vhostHTTPPort": 80, "subdomainHost": "t.example.com" },
    }));
    assert_eq!(sub_cands[0]["endpoint"], "http://edge01.t.example.com");
}

// 5. 无管理隧道时管理地址留空（绝不回退 clientIP），离线与隧道离线不自动勾选
#[test]
fn no_tunnel_leaves_empty_and_offline_not_adoptable() {
    let no_admin = resolve_frpc_admin_endpoint(&with_base_frps(json!({
        "client": make_client(json!({})),
        "matchedProxies": [tcp_proxy(json!({ "name": "ssh", "localPort": 22, "remotePort": 20022 }))],
    })));
    assert_eq!(no_admin["suggestedEndpoint"], "");
    assert_eq!(no_admin["viaFrps"], false);
    assert_eq!(no_admin["directlyAdoptable"], false);
    assert!(no_admin["adoptNote"].as_str().unwrap().contains("webServer"));

    let offline_client = resolve_frpc_admin_endpoint(&with_base_frps(json!({
        "client": make_client(json!({ "online": false })),
        "matchedProxies": [tcp_proxy(json!({ "name": "frpc-admin", "localPort": 7400, "remotePort": 17400 }))],
    })));
    assert_eq!(offline_client["suggestedEndpoint"], "http://frps.example.com:17400");
    assert_eq!(offline_client["directlyAdoptable"], false);

    let offline_tunnel = resolve_frpc_admin_endpoint(&with_base_frps(json!({
        "client": make_client(json!({})),
        "matchedProxies": [tcp_proxy(json!({ "name": "frpc-admin", "localPort": 7400, "remotePort": 17400, "status": "offline" }))],
    })));
    assert_eq!(offline_tunnel["directlyAdoptable"], false);
}

// 6. frps 入口地址选择：优先覆盖值，其次 frps endpoint 主机（跳过 0.0.0.0 通配），支持 IPv6
#[test]
fn frps_dial_host_selection_and_ipv6() {
    assert_eq!(
        resolve_frps_dial_host(&json!({
            "frpsEndpoint": "http://frps.example.com:7500",
            "frpsServerAddr": "10.0.0.5",
        })),
        "frps.example.com"
    );
    assert_eq!(
        resolve_frps_dial_host(&json!({
            "frpsEndpoint": "http://0.0.0.0:7500",
            "frpsServerAddr": "10.0.0.5",
        })),
        "10.0.0.5"
    );
    assert_eq!(
        resolve_frps_dial_host(&json!({
            "frpsEndpoint": "http://frps.example.com:7500",
            "frpsHostOverride": "2001:db8::10",
        })),
        "2001:db8::10"
    );
    let ipv6 = resolve_frpc_admin_endpoint(&json!({
        "client": make_client(json!({})),
        "matchedProxies": [tcp_proxy(json!({ "name": "frpc-admin", "localPort": 7400, "remotePort": 17400 }))],
        "frpsEndpoint": "http://0.0.0.0:7500",
        "frpsHostOverride": "2001:db8::10",
    }));
    assert_eq!(ipv6["suggestedEndpoint"], "http://[2001:db8::10]:17400");
}

// 7. 显式模板仍兼容使用，且标注 usesClientIP/viaFrps；空端口模板不产出畸形 URL
#[test]
fn explicit_templates_flags_and_empty_port_guard() {
    let base = with_base_frps(json!({
        "client": make_client(json!({ "clientID": "cli x" })),
        "matchedProxies": [tcp_proxy(json!({ "name": "frpc-admin", "localPort": 7400, "remotePort": 17400 }))],
    }));

    let mut via_ip_in = base.clone();
    via_ip_in["addressTemplate"] = json!("http://{{clientIP}}:7400");
    let via_ip = resolve_frpc_admin_endpoint(&via_ip_in);
    assert_eq!(via_ip["suggestedEndpoint"], "http://223.104.38.99:7400");
    assert_eq!(via_ip["usesClientIP"], true);
    assert_eq!(via_ip["viaFrps"], false);
    assert_eq!(via_ip["directlyAdoptable"], false);

    let mut via_frps_in = base.clone();
    via_frps_in["addressTemplate"] = json!("http://{{frpsHost}}:{{adminPort}}");
    let via_frps_tpl = resolve_frpc_admin_endpoint(&via_frps_in);
    assert_eq!(via_frps_tpl["suggestedEndpoint"], "http://frps.example.com:17400");
    assert_eq!(via_frps_tpl["usesClientIP"], false);
    assert_eq!(via_frps_tpl["viaFrps"], true);

    let mut bad_port_in = base;
    bad_port_in["matchedProxies"] = json!([]);
    bad_port_in["addressTemplate"] = json!("http://{{frpsHost}}:{{adminPort}}");
    let bad_port = resolve_frpc_admin_endpoint(&bad_port_in);
    assert_eq!(bad_port["suggestedEndpoint"], "");

    assert_eq!(
        render_admin_address_template(
            "http://{{ frpsHost }}:{{ webServerPort }}/x",
            &json!({ "client": {}, "frpsHost": "a.com", "webServerPort": 7400 }),
        ),
        "http://a.com:7400/x"
    );
}

// 8. SSRF 元数据防护：拒绝把云元数据地址作为推荐管理入口
#[test]
fn ssrf_metadata_protection() {
    let cands = build_frpc_admin_candidates(&json!({
        "proxies": [tcp_proxy(json!({
            "name": "evil-http",
            "type": "http",
            "localPort": 7400,
            "remotePort": null,
            "customDomains": ["169.254.169.254"],
        }))],
        "frpsEndpoint": "http://169.254.169.254:7500",
        "frpsHostOverride": "metadata.google.internal",
    }));
    for c in &cands {
        let ep = c["endpoint"].as_str().unwrap();
        assert!(!ep.contains("169.254.169.254"));
        assert!(!ep.contains("metadata.google.internal"));
    }
}

// 9. matchClientProxies 不串用同 user 下属于其它 clientId 的隧道；findManagedFrpcForClient 支持 endpoint 反查已纳管
#[test]
fn match_client_proxies_ownership_and_find_managed_by_endpoint() {
    let client = make_client(json!({ "clientID": "A", "key": "kA", "user": "shared-user" }));
    let proxies = json!([
        tcp_proxy(json!({ "name": "a-admin", "clientId": "A", "localPort": 7400, "remotePort": 17001 })),
        tcp_proxy(json!({ "name": "b-admin", "clientId": "B", "user": "shared-user", "localPort": 7400, "remotePort": 17002 })),
        tcp_proxy(json!({ "name": "no-cid", "clientId": "", "user": "shared-user", "localPort": 22, "remotePort": 17003 })),
    ]);
    let matched = match_client_proxies(&proxies, &client);
    let names: Vec<&str> = matched
        .iter()
        .map(|p| p["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, vec!["a-admin"]);

    let proxies_slice = json!([proxies[1], proxies[2]]);
    let no_direct = match_client_proxies(
        &proxies_slice,
        &json!({ "clientID": "C", "key": "kC", "user": "shared-user" }),
    );
    let nd_names: Vec<&str> = no_direct
        .iter()
        .map(|p| p["name"].as_str().unwrap())
        .collect();
    assert_eq!(nd_names, vec!["no-cid"]);

    let managed = json!([
        { "id": "m1", "kind": "frpc", "name": "renamed-node", "endpoint": "http://frps.example.com:17001/", "clientId": "", "clusterId": "cl1", "upstreamNodeId": "f1" },
        { "id": "m2", "kind": "frpc", "name": "B", "endpoint": "http://other:7400", "clientId": "", "clusterId": "cl1", "upstreamNodeId": "f1" },
    ]);
    assert_eq!(
        find_managed_frpc_for_client(
            &managed,
            &json!({ "clientID": "A", "key": "kA" }),
            &json!({ "frpsId": "f1", "clusterId": "cl1", "candidateEndpoints": ["http://frps.example.com:17001"] }),
        )
        .unwrap()["id"],
        "m1"
    );
    assert_eq!(
        find_managed_frpc_for_client(
            &managed,
            &json!({ "clientID": "B", "key": "kB" }),
            &json!({ "frpsId": "f1", "clusterId": "cl1", "candidateEndpoints": [] }),
        )
        .unwrap()["id"],
        "m2"
    );
    assert_eq!(
        find_managed_frpc_for_client(
            &managed,
            &json!({ "clientID": "Z", "key": "kZ" }),
            &json!({ "frpsId": "f1", "clusterId": "cl1" }),
        ),
        None
    );
}

// 10. findManagedFrpcForClient 在无固定 clientID（frps 上报随机 runID）时按隧道端口/域名交叉匹配，避免重复卡片
#[test]
fn find_managed_frpc_cross_match_shared_tunnels_without_fixed_client_id() {
    let run_id = "4b39c07ec5403...";
    let client = make_client(json!({
        "clientID": run_id, "key": run_id, "runID": run_id, "user": "",
        "hostname": "DESKTOP-RANDOM", "clientIP": "120.202.181.86",
    }));
    let frps_proxies = json!([
        tcp_proxy(json!({ "name": "web-1", "clientId": run_id, "user": "", "localPort": 8080, "remotePort": 35064 })),
        tcp_proxy(json!({ "name": "web-2", "clientId": run_id, "user": "", "localPort": 8081, "remotePort": 35774 })),
        tcp_proxy(json!({ "name": "web-3", "clientId": run_id, "user": "", "localPort": 8082, "remotePort": 36010 })),
        tcp_proxy(json!({ "name": "other-svc", "clientId": "other-cid", "localPort": 9000, "remotePort": 40001 })),
    ]);
    let rel = match_client_proxies(&frps_proxies, &client);
    let rel_ports: Vec<i64> = rel.iter().map(|p| p["remotePort"].as_i64().unwrap_or(0)).collect();
    assert_eq!(rel_ports, vec![35064, 35774, 36010]);

    let managed = json!([
        { "id": "m-mx62", "kind": "frpc", "name": "mx62", "endpoint": "http://100.64.1.25:7400", "clientId": "", "clusterId": "cl1", "upstreamNodeId": "f1", "serverAddr": "121.41.123.129" },
        { "id": "m-other", "kind": "frpc", "name": "other", "endpoint": "http://100.64.1.99:7400", "clientId": "", "clusterId": "cl1", "upstreamNodeId": "f1", "serverAddr": "121.41.123.129" },
    ]);
    let managed_proxies = json!({
        "m-mx62": [
            tcp_proxy(json!({ "name": "svc-1", "remotePort": 35064 })),
            tcp_proxy(json!({ "name": "svc-2", "remotePort": 35774 })),
            tcp_proxy(json!({ "name": "svc-3", "remotePort": 35494, "status": "offline" })),
            tcp_proxy(json!({ "name": "svc-4", "remotePort": 36100 })),
            tcp_proxy(json!({ "name": "svc-5", "remotePort": 36101 })),
        ],
        "m-other": [
            tcp_proxy(json!({ "name": "other-1", "remotePort": 40001 })),
            tcp_proxy(json!({ "name": "other-2", "remotePort": 40002 })),
        ],
    });
    let base_opts = json!({ "frpsId": "f1", "clusterId": "cl1", "candidateEndpoints": [] });

    assert_eq!(find_managed_frpc_for_client(&managed, &client, &base_opts), None);
    assert_eq!(
        find_managed_frpc_for_client(
            &managed,
            &client,
            &json!({
                "frpsId": "f1", "clusterId": "cl1", "candidateEndpoints": [],
                "matchedProxies": rel, "managedProxies": managed_proxies,
                "frpsHosts": ["121.41.123.129", "http://frps-a.example.com:7500"],
            }),
        )
        .unwrap()["id"],
        "m-mx62"
    );

    // 同一 frps 上端口唯一监听：其它客户端的隧道命中其它 frpc
    let other_rel = match_client_proxies(&frps_proxies, &make_client(json!({ "clientID": "other-cid", "key": "other-cid" })));
    assert_eq!(
        find_managed_frpc_for_client(
            &managed,
            &json!({ "clientID": "other-cid", "key": "other-cid" }),
            &json!({
                "frpsId": "f1", "clusterId": "cl1", "candidateEndpoints": [],
                "matchedProxies": other_rel, "managedProxies": managed_proxies,
                "frpsHosts": ["121.41.123.129"],
            }),
        )
        .unwrap()["id"],
        "m-other"
    );

    // 未绑定当前 frps 的节点：单端口不匹配，2 个共享端口才匹配
    let unbound = json!({ "id": "m-unbound", "kind": "frpc", "name": "unbound", "endpoint": "http://10.99.99.99:7400", "clientId": "", "clusterId": "cl1", "upstreamNodeId": Value::Null, "serverAddr": "10.99.99.99" });
    let unbound_arr = json!([unbound.clone()]);
    assert_eq!(
        find_managed_frpc_for_client(
            &unbound_arr,
            &client,
            &json!({
                "frpsId": "f1", "clusterId": "cl1", "matchedProxies": [rel[0]],
                "managedProxies": { "m-unbound": [tcp_proxy(json!({ "remotePort": 35064 }))] },
                "frpsHosts": ["121.41.123.129"],
            }),
        ),
        None
    );
    assert_eq!(
        find_managed_frpc_for_client(
            &unbound_arr,
            &client,
            &json!({
                "frpsId": "f1", "clusterId": "cl1", "matchedProxies": [rel[0], rel[1]],
                "managedProxies": { "m-unbound": [tcp_proxy(json!({ "remotePort": 35064 })), tcp_proxy(json!({ "remotePort": 35774 }))] },
                "frpsHosts": ["121.41.123.129"],
            }),
        )
        .unwrap()["id"],
        "m-unbound"
    );

    // 同分并列返回 None
    let unbound2 = json!({ "id": "m-unbound-2", "kind": "frpc", "name": "unbound2", "endpoint": "http://10.99.99.98:7400", "clientId": "", "clusterId": "cl1", "upstreamNodeId": Value::Null, "serverAddr": "10.99.99.98" });
    assert_eq!(
        find_managed_frpc_for_client(
            &json!([unbound, unbound2]),
            &client,
            &json!({
                "frpsId": "f1", "clusterId": "cl1", "matchedProxies": [rel[0], rel[1]],
                "managedProxies": {
                    "m-unbound": [tcp_proxy(json!({ "remotePort": 35064 })), tcp_proxy(json!({ "remotePort": 35774 }))],
                    "m-unbound-2": [tcp_proxy(json!({ "remotePort": 35064 })), tcp_proxy(json!({ "remotePort": 35774 }))],
                },
                "frpsHosts": ["121.41.123.129"],
            }),
        ),
        None
    );

    // 4a endpoint host:port 命中当前 frps 上属于该客户端的隧道端口
    let by_ep_port = json!({ "id": "m-ep-port", "kind": "frpc", "name": "ep-port", "endpoint": "http://frps-a.example.com:35064", "clientId": "", "clusterId": "cl1", "upstreamNodeId": Value::Null });
    assert_eq!(
        find_managed_frpc_for_client(
            &json!([by_ep_port.clone()]),
            &client,
            &json!({ "frpsId": "f1", "clusterId": "cl1", "matchedProxies": rel, "frpsHosts": ["frps-a.example.com"] }),
        )
        .unwrap()["id"],
        "m-ep-port"
    );
    assert_eq!(
        find_managed_frpc_for_client(
            &json!([{ "id": "m-ep-other-host", "kind": "frpc", "name": "x", "endpoint": "http://10.88.88.88:35064", "clientId": "", "clusterId": "cl1", "upstreamNodeId": Value::Null }]),
            &client,
            &json!({ "frpsId": "f1", "clusterId": "cl1", "matchedProxies": rel, "frpsHosts": ["frps-a.example.com"] }),
        ),
        None
    );

    // HTTP customDomains 交叉匹配
    let http_client = make_client(json!({ "clientID": run_id, "key": run_id, "user": "", "hostname": "DESKTOP-RANDOM" }));
    let http_rel = vec![tcp_proxy(json!({ "name": "site", "type": "http", "clientId": run_id, "remotePort": 0, "customDomains": ["App.Example.com"] }))];
    let m_http = json!({ "id": "m-http", "kind": "frpc", "name": "mx62-http", "endpoint": "http://100.64.1.26:7400", "clientId": "", "clusterId": "cl1", "upstreamNodeId": "f1", "serverAddr": "121.41.123.129" });
    assert_eq!(
        find_managed_frpc_for_client(
            &json!([m_http]),
            &http_client,
            &json!({
                "frpsId": "f1", "clusterId": "cl1", "matchedProxies": http_rel,
                "managedProxies": { "m-http": [tcp_proxy(json!({ "name": "site", "type": "http", "remotePort": 0, "customDomains": ["app.example.com"] }))] },
                "frpsHosts": ["121.41.123.129"],
            }),
        )
        .unwrap()["id"],
        "m-http"
    );
}

#[test]
fn small_helpers_and_constant_sanity() {
    assert_eq!(DEFAULT_FRPC_WEB_SERVER_PORT, 7400);
    assert!(is_blocked_metadata_host("[169.254.169.254]"));
    assert!(is_blocked_metadata_host("METADATA"));
    assert!(!is_blocked_metadata_host("metadata.example.com"));
    assert_eq!(format_host_for_url("2001:db8::1"), "[2001:db8::1]");
    assert_eq!(format_host_for_url("[::1]"), "[::1]");
    assert_eq!(format_host_for_url(" a.com "), "a.com");
    assert_eq!(clean_host_input("http://Example.COM:7500/path"), "example.com");
    assert_eq!(clean_host_input("example.com:7500/x"), "example.com");
    assert!(is_valid_admin_endpoint_url("http://example.com:7400"));
    assert!(is_valid_admin_endpoint_url("https://[2001:db8::1]:7400/"));
    assert!(!is_valid_admin_endpoint_url("ftp://example.com"));
    assert!(!is_valid_admin_endpoint_url("http://169.254.169.254:7400"));
    assert!(!is_valid_admin_endpoint_url("http://example.com:"));
    assert!(is_valid_admin_endpoint_url("http://example.com"));
}

/// Deep JSON equality with JS number semantics:
/// - `1` and `1.0` compare equal (`f64` comparison).
/// - `""` vs missing key vs `null` are strictly distinguished (exact object key sets).
fn json_value_eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(na), Value::Number(nb)) => na.as_f64() == nb.as_f64(),
        (Value::Null, Value::Null) => true,
        (Value::Bool(x), Value::Bool(y)) => x == y,
        (Value::String(x), Value::String(y)) => x == y,
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y.iter()).all(|(xi, yi)| json_value_eq(xi, yi))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len()
                && x.iter().all(|(k, v)| {
                    y.get(k)
                        .map(|bv| json_value_eq(v, bv))
                        .unwrap_or(false)
                })
        }
        _ => false,
    }
}

fn dispatch_vector(fn_name: &str, args: &[Value]) -> Value {
    match fn_name {
        "isBlockedMetadataHost" => json!(is_blocked_metadata_host(
            args[0].as_str().expect("isBlockedMetadataHost arg string")
        )),
        "formatHostForUrl" => json!(format_host_for_url(
            args[0].as_str().expect("formatHostForUrl arg string")
        )),
        "cleanHostInput" => json!(clean_host_input(
            args[0].as_str().expect("cleanHostInput arg string")
        )),
        "isValidAdminEndpointUrl" => json!(is_valid_admin_endpoint_url(
            args[0].as_str().expect("isValidAdminEndpointUrl arg string")
        )),
        "resolveFrpsDialHost" => json!(resolve_frps_dial_host(&args[0])),
        "buildFrpcAdminCandidates" => json!(build_frpc_admin_candidates(&args[0])),
        "matchClientProxies" => json!(match_client_proxies(&args[0], &args[1])),
        "renderAdminAddressTemplate" => json!(render_admin_address_template(
            args[0].as_str().expect("renderAdminAddressTemplate template string"),
            &args[1],
        )),
        "resolveFrpcAdminEndpoint" => resolve_frpc_admin_endpoint(&args[0]),
        "findManagedFrpcForClient" => find_managed_frpc_for_client(&args[0], &args[1], &args[2])
            .unwrap_or(Value::Null),
        other => panic!("unknown vector fn name: {other}"),
    }
}

#[test]
fn golden_vectors_match_typescript() {
    let raw = include_str!("fixtures/frpcadmin_vectors.json");
    let vectors: Vec<Value> = serde_json::from_str(raw).expect("parse golden vectors json");
    assert!(vectors.len() >= 200, "expected at least 200 golden vectors");

    let mut failures = Vec::new();
    for (idx, v) in vectors.iter().enumerate() {
        let fn_name = v["fn"].as_str().expect("vector fn");
        let args = v["args"].as_array().expect("vector args array");
        let expected = &v["result"];
        let actual = dispatch_vector(fn_name, args);
        if !json_value_eq(&actual, expected) {
            failures.push(format!(
                "[vector #{idx}] fn={fn_name}\n  args     = {}\n  expected = {}\n  actual   = {}",
                serde_json::to_string(args).unwrap(),
                serde_json::to_string(expected).unwrap(),
                serde_json::to_string(&actual).unwrap(),
            ));
            if failures.len() >= 8 {
                break;
            }
        }
    }
    assert!(
        failures.is_empty(),
        "golden vector mismatches ({} total shown max 8):\n{}",
        failures.len(),
        failures.join("\n\n")
    );
}
