//! Compatibility tests for `server/frp/definitions.ts` ported from `tests/protocols.test.ts`
//! plus exhaustive boundary / error-message / option parity tests.

use frp_core::frp::definitions::*;
use frp_core::frp::toml::{
    deep_merge_client_toml, deep_merge_client_toml_dyn, deep_merge_client_toml_flattening,
    deep_merge_client_toml_with, parse_toml, stringify_toml, toml_to_json, validate_toml,
};
use serde_json::{json, Value};

#[test]
fn protocols_test_all_8_proxy_types_normalize_and_validate() {
    assert_eq!(
        PROXY_TYPES,
        ["tcp", "udp", "http", "https", "tcpmux", "stcp", "sudp", "xtcp"]
    );

    // TCP / UDP
    for t in ["tcp", "udp"] {
        let input = json!({
            "name": format!("{t}-1"),
            "type": t,
            (t): { "localIP": "10.0.0.2", "localPort": 8080, "remotePort": 30080 }
        });
        let def = validate_proxy_definition(&input).unwrap();
        assert_eq!(def, input);
    }

    // STCP / SUDP / XTCP shared secret protocols: secretKey & allowUsers kept, remotePort stripped.
    for t in ["stcp", "sudp", "xtcp"] {
        let input = json!({
            "name": format!("sec-{t}"),
            "type": t,
            (t): {
                "localIP": "127.0.0.1",
                "localPort": 22,
                "remotePort": 12345,
                "secretKey": "sk-shared-1",
                "allowUsers": ["alice", "bob"]
            }
        });
        let def = validate_proxy_definition(&input).unwrap();
        let sub = &def[t];
        assert_eq!(sub["secretKey"], json!("sk-shared-1"));
        assert_eq!(sub["allowUsers"], json!(["alice", "bob"]));
        assert!(sub.get("remotePort").is_none(), "{t} must not include remotePort");
        assert!(def.get("tcp").is_none());
    }

    // Switching type keeps only matching protocol sub-block.
    let switched = validate_proxy_definition(&json!({
        "name": "switch-1",
        "type": "xtcp",
        "tcp": { "localIP": "127.0.0.1", "localPort": 22, "remotePort": 2222 },
        "xtcp": { "localPort": 3389, "secretKey": "sk-x" }
    }))
    .unwrap();
    let mut keys: Vec<&String> = switched.as_object().unwrap().keys().collect();
    keys.sort();
    assert_eq!(keys, ["name", "type", "xtcp"]);
    assert!(switched["xtcp"].get("multiplexer").is_none());

    // tcpmux default multiplexer and domain/subdomain validation.
    let mux = validate_proxy_definition(&json!({
        "name": "mux-1", "type": "tcpmux", "tcpmux": { "localPort": 8080, "subdomain": "svc" }
    }))
    .unwrap();
    assert_eq!(mux["tcpmux"]["multiplexer"], json!("httpconnect"));
    let err = validate_proxy_definition(&json!({
        "name": "bad-http", "type": "http", "http": { "localPort": 8080 }
    }))
    .unwrap_err();
    assert!(err.message.contains("customDomains") || err.message.contains("subdomain"));

    // Flat ProxyDto / comma-separated list compatibility.
    let from_dto = build_proxy_definition(
        &json!({
            "name": "flat-stcp",
            "type": "stcp",
            "localIP": "127.0.0.1",
            "localPort": 22,
            "secretKey": "abc",
            "allowUsers": "u1, u2",
            "status": "running",
            "curConns": 5
        }),
        None,
        None,
    );
    let flat_sub = &from_dto["stcp"];
    assert_eq!(flat_sub["allowUsers"], json!(["u1", "u2"]));
    assert!(flat_sub.get("status").is_none(), "status must not leak into Store params");
    assert!(flat_sub.get("curConns").is_none());

    // Flat TOML conversion.
    let toml_item = proxy_to_toml_item(&from_dto, false, None);
    assert!(toml_item.get("stcp").is_none());
    assert_eq!(toml_item["secretKey"], json!("abc"));
    assert_eq!(toml_item["allowUsers"], json!(["u1", "u2"]));

    let round_trip_dto = proxy_dto_from_definition(&flatten_proxy_definition(&from_dto));
    assert_eq!(round_trip_dto["secretKey"], json!("abc"));
    assert_eq!(round_trip_dto["allowUsers"], json!(["u1", "u2"]));
}

#[test]
fn protocols_test_visitor_build_defaults_and_validation() {
    assert_eq!(VISITOR_TYPES, ["stcp", "sudp", "xtcp"]);

    // STCP Visitor basic fields and default bindAddr.
    let stcp_v = validate_visitor_definition(&json!({
        "name": "visit-stcp",
        "type": "stcp",
        "stcp": { "serverName": "secret-ssh", "secretKey": "sk-shared-2", "bindPort": 13389 }
    }))
    .unwrap();
    assert_eq!(stcp_v["stcp"]["bindAddr"], json!("127.0.0.1"));
    assert_eq!(stcp_v["stcp"]["serverName"], json!("secret-ssh"));
    assert_eq!(stcp_v["stcp"]["bindPort"], json!(13389));

    // Flat input (TOML / DTO) supported.
    let flat_v = build_visitor_definition(
        &json!({ "name": "visit-flat", "type": "sudp", "serverName": "dns-sec", "secretKey": "k", "bindPort": 15353 }),
        None,
        None,
    );
    assert_eq!(flat_v["sudp"]["serverName"], json!("dns-sec"));
    let flat_t = flatten_visitor_definition(&validate_visitor_definition(&flat_v).unwrap());
    assert!(flat_t.get("stcp").is_none());
    assert!(flat_t.get("sudp").is_none());
    assert_eq!(flat_t["serverName"], json!("dns-sec"));

    // SUDP forbids negative bindPort, STCP allows non-zero negative.
    let sudp_err = validate_visitor_definition(&json!({
        "name": "sudp-neg", "type": "sudp", "sudp": { "serverName": "x", "bindPort": -1 }
    }))
    .unwrap_err();
    assert!(sudp_err.message.contains("SUDP"));
    let stcp_neg = validate_visitor_definition(&json!({
        "name": "stcp-neg", "type": "stcp", "stcp": { "serverName": "x", "bindPort": -1 }
    }))
    .unwrap();
    assert_eq!(stcp_neg["stcp"]["bindPort"], json!(-1));

    // XTCP default protocol=quic and only quic/kcp allowed.
    let xtcp_v = validate_visitor_definition(&json!({
        "name": "visit-xtcp", "type": "xtcp", "xtcp": { "serverName": "p2p", "bindPort": 13390 }
    }))
    .unwrap();
    assert_eq!(xtcp_v["xtcp"]["protocol"], json!("quic"));
    let proto_err = validate_visitor_definition(&json!({
        "name": "bad-x", "type": "xtcp", "xtcp": { "serverName": "p", "bindPort": 1, "protocol": "tcp" }
    }))
    .unwrap_err();
    assert!(proto_err.message.contains("quic 或 kcp"));

    // Required fields and PUT URL name consistency.
    assert!(validate_visitor_definition(&json!({
        "name": "v1", "type": "stcp", "stcp": { "bindPort": 1234 }
    }))
    .unwrap_err()
    .message
    .contains("serverName"));
    assert!(validate_visitor_definition(&json!({
        "name": "v1", "type": "stcp", "stcp": { "serverName": "s", "bindPort": 0 }
    }))
    .unwrap_err()
    .message
    .contains("bindPort"));
    assert!(validate_visitor_definition(&json!({
        "name": "v1", "type": "tcp", "tcp": { "serverName": "s", "bindPort": 1234 }
    }))
    .unwrap_err()
    .message
    .contains("Visitor 类型"));
    assert!(validate_visitor_definition_opts(
        &json!({ "name": "other", "type": "stcp", "stcp": { "serverName": "s", "bindPort": 1234 } }),
        true,
        Some("v1"),
    )
    .unwrap_err()
    .message
    .contains("一致"));

    // DTO normalization (store -> running, file -> configured, disabled -> disabled).
    let store_dto = normalize_visitor_dto(&stcp_v, Some("store"));
    assert_eq!(store_dto["status"], json!("running"));
    assert_eq!(store_dto["serverName"], json!("secret-ssh"));
    let file_dto = normalize_visitor_dto(
        &json!({ "name": "fv", "type": "stcp", "serverName": "s", "bindPort": 13389 }),
        Some("file"),
    );
    assert_eq!(file_dto["status"], json!("configured"));
    let mut disabled_flat = stcp_v["stcp"].as_object().unwrap().clone();
    disabled_flat.insert("name".to_string(), json!("dv"));
    disabled_flat.insert("type".to_string(), json!("stcp"));
    disabled_flat.insert("enabled".to_string(), json!(false));
    let disabled_dto = normalize_visitor_dto(&Value::Object(disabled_flat), Some("store"));
    assert_eq!(disabled_dto["status"], json!("disabled"));

    // TOML Visitor conversion.
    let v_toml = visitor_to_toml_item(&file_dto, true, None);
    assert_eq!(v_toml["serverName"], json!("s"));
    assert_eq!(v_toml["bindPort"], json!(13389));
    assert_eq!(v_toml["type"], json!("stcp"));
}

fn proxy_patch_no_defaults(it: &toml::Value) -> toml::Value {
    proxy_to_toml_value(&toml_to_json(it), false, None).unwrap()
}
fn proxy_new_defaults(it: &toml::Value) -> toml::Value {
    proxy_to_toml_value(&toml_to_json(it), true, None).unwrap()
}
fn visitor_patch_no_defaults(it: &toml::Value) -> toml::Value {
    visitor_to_toml_value(&toml_to_json(it), false, None).unwrap()
}
fn visitor_new_defaults(it: &toml::Value) -> toml::Value {
    visitor_to_toml_value(&toml_to_json(it), true, None).unwrap()
}

#[test]
fn protocols_test_deep_merge_client_toml_by_name_delete_and_flatten() {
    let base = parse_toml(
        [
            "serverAddr = \"frps.example.com\"",
            "serverPort = 7000",
            "",
            "[[proxies]]",
            "name = \"keep-me\"",
            "type = \"tcp\"",
            "localPort = 22",
            "remotePort = 20022",
            "",
            "[[proxies]]",
            "name = \"update-me\"",
            "type = \"stcp\"",
            "localIP = \"192.168.1.5\"",
            "localPort = 3389",
            "secretKey = \"old-sk\"",
            "",
            "[[visitors]]",
            "name = \"old-v\"",
            "type = \"stcp\"",
            "serverName = \"remote-a\"",
            "bindPort = 13000",
            "secretKey = \"v-sk\"",
            "",
        ]
        .join("\n")
        .as_str(),
    )
    .unwrap();

    let patch = parse_toml(
        [
            "[[proxies]]",
            "name = \"update-me\"",
            "type = \"stcp\"",
            "secretKey = \"new-sk\"",
            "",
            "[[visitors]]",
            "name = \"old-v\"",
            "__delete = true",
            "",
            "[[visitors]]",
            "name = \"new-v\"",
            "type = \"xtcp\"",
            "serverName = \"xtcp-b\"",
            "secretKey = \"x-sk\"",
            "bindPort = 13390",
        ]
        .join("\n")
        .as_str(),
    )
    .unwrap();

    let f_pp: fn(&toml::Value) -> toml::Value = proxy_patch_no_defaults;
    let f_pn: fn(&toml::Value) -> toml::Value = proxy_new_defaults;
    let f_vp: fn(&toml::Value) -> toml::Value = visitor_patch_no_defaults;
    let f_vn: fn(&toml::Value) -> toml::Value = visitor_new_defaults;
    let merged = deep_merge_client_toml_with(
        &base,
        &patch,
        true,
        Some(&f_pp),
        Some(&f_pn),
        Some(&f_vp),
        Some(&f_vn),
    );
    let text = stringify_toml(&merged).unwrap();
    let reparsed = validate_toml(&text).unwrap();
    validate_client_toml_semantics(&reparsed).unwrap();
    let rj = toml_to_json(&reparsed);

    let proxies = rj["proxies"].as_array().unwrap();
    assert_eq!(proxies.len(), 2, "unmentioned keep-me proxy must be preserved");
    let upd = proxies.iter().find(|p| p["name"] == "update-me").unwrap();
    assert_eq!(upd["secretKey"], json!("new-sk"));
    assert_eq!(upd["localIP"], json!("192.168.1.5"), "partial patch must not overwrite localIP with default");
    assert_eq!(upd["localPort"], json!(3389));

    let visitors = rj["visitors"].as_array().unwrap();
    assert_eq!(visitors.len(), 1, "__delete=true visitor must be removed");
    assert_eq!(visitors[0]["name"], json!("new-v"));
    assert_eq!(visitors[0]["protocol"], json!("quic"), "new XTCP visitor gets default protocol=quic");

    // Nested Store sub-block patch auto-flattened via callbacks (JSON object patch shape).
    let nested_patch = json!({
        "proxies": [{ "name": "nested-ok", "type": "stcp", "stcp": { "localPort": 443, "secretKey": "n-sk" } }]
    });
    let nested_patch_toml = frp_core::frp::toml::json_to_toml(&nested_patch).unwrap();
    let nested_patch_merged = deep_merge_client_toml_dyn(
        &reparsed,
        &nested_patch_toml,
        true,
        Some(&proxy_patch_no_defaults),
        Some(&proxy_new_defaults),
        None,
        None,
    );
    let npm_json = toml_to_json(&nested_patch_merged);
    let nested_item = npm_json["proxies"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["name"] == "nested-ok")
        .unwrap();
    assert_eq!(nested_item["localPort"], json!(443));
    assert!(nested_item.get("stcp").is_none());
    assert!(!stringify_toml(&nested_patch_merged).unwrap().is_empty());

    // Also test the default `batch.ts config.merge` convenience wrapper produces same result here.
    let via_flattening = deep_merge_client_toml_flattening(&base, &patch, true);
    assert_eq!(via_flattening, merged);

    // mergeListByName: false preserves classic whole-array replacement.
    let replaced = deep_merge_client_toml(&base, &nested_patch_toml, false);
    // patch here has proxies array -> wholesale replace
    assert_eq!(
        toml_to_json(&replaced)["proxies"],
        json!([{ "name": "nested-ok", "type": "stcp", "stcp": { "localPort": 443, "secretKey": "n-sk" } }])
    );
    let empty_proxies_patch = frp_core::frp::toml::json_to_toml(&json!({ "proxies": [] })).unwrap();
    assert_eq!(
        toml_to_json(&deep_merge_client_toml(&base, &empty_proxies_patch, false))["proxies"],
        json!([])
    );

    assert_eq!(extract_proxy_flat(&json!({ "stcp": { "localPort": 22 } }), None)["localPort"], json!(22));
}

#[test]
fn protocols_test_client_toml_semantics_rejections() {
    let bad_nested = parse_toml("[[proxies]]\nname = \"a\"\ntype = \"stcp\"\nlocalPort = 22\n[proxies.stcp]\nsecretKey = \"x\"\n").unwrap();
    let e = validate_client_toml_semantics(&bad_nested).unwrap_err();
    assert_eq!(e.status, 400);
    assert!(e.message.contains("平铺"));

    let e2 = validate_client_toml_semantics(
        &parse_toml("[[visitors]]\nname = \"v\"\ntype = \"stcp\"\nbindPort = 13389\n").unwrap(),
    )
    .unwrap_err();
    assert!(e2.message.contains("serverName"));

    let e3 = validate_client_toml_semantics(
        &parse_toml("[[visitors]]\nname = \"v\"\ntype = \"stcp\"\nserverName = \"s\"\n").unwrap(),
    )
    .unwrap_err();
    assert!(e3.message.contains("bindPort"));

    let e4 = validate_client_toml_semantics(
        &parse_toml("[[proxies]]\nname = \"a\"\ntype = \"tcp\"\nlocalPort = 22\n[[proxies]]\nname = \"a\"\ntype = \"tcp\"\nlocalPort = 23\n").unwrap(),
    )
    .unwrap_err();
    assert!(e4.message.contains("重复名称"));

    let e5 = validate_client_toml_semantics(
        &parse_toml("[[visitors]]\nname = \"v\"\ntype = \"tcp\"\nserverName = \"s\"\nbindPort = 80\n").unwrap(),
    )
    .unwrap_err();
    assert!(e5.message.contains("非法"));

    validate_client_toml_semantics(
        &parse_toml("[[proxies]]\nname = \"ok\"\ntype = \"xtcp\"\nlocalPort = 22\nsecretKey = \"sk\"\n").unwrap(),
    )
    .unwrap();
}

// ---------------------------------------------------------------------------
// Additional exhaustive parity tests (error messages, options, DTO details)
// ---------------------------------------------------------------------------

#[test]
fn proxy_validate_exact_error_messages_and_status() {
    let cases: Vec<(Value, &str)> = vec![
        (json!(5), "代理配置必须是 JSON 对象"),
        (json!({ "type": "tcp", "localPort": 1 }), "代理名称 name 不能为空"),
        (
            json!({ "name": "a".repeat(129), "type": "tcp", "localPort": 1 }),
            "代理名称 name 需为 1-128 个字符且不含换行/控制字符",
        ),
        (
            json!({ "name": "a\nb", "type": "tcp", "localPort": 1 }),
            "代理名称 name 需为 1-128 个字符且不含换行/控制字符",
        ),
        (json!({ "name": "a", "localPort": 1 }), "proxy.type 不能为空且长度不超过 32"),
        (
            json!({ "name": "a", "type": "a".repeat(33), "localPort": 1 }),
            "proxy.type 不能为空且长度不超过 32",
        ),
        (
            json!({ "name": "a", "type": "foo", "localPort": 1 }),
            "不支持的代理类型：foo（支持 tcp / udp / http / https / tcpmux / stcp / sudp / xtcp）",
        ),
        (json!({ "name": "a", "type": "tcp" }), "proxy a 缺少有效的 localPort（本地端口）"),
        (json!({ "name": "a", "type": "tcp", "localPort": 0 }), "proxy a 缺少有效的 localPort（本地端口）"),
        (json!({ "name": "a", "type": "tcp", "localPort": 80.5 }), "proxy a 的 localPort 必须是 1-65535 的整数"),
        (
            json!({ "name": "a", "type": "tcp", "localPort": 80, "remotePort": 99999 }),
            "proxy a 的 remotePort 必须是 0-65535 的整数",
        ),
        (
            json!({ "name": "a", "type": "tcpmux", "localPort": 80, "customDomains": "a.com", "multiplexer": "other" }),
            "tcpmux 代理 a 的 multiplexer 目前仅支持 httpconnect",
        ),
    ];
    for (input, expected) in cases {
        let err = validate_proxy_definition(&input).unwrap_err();
        assert_eq!(err.status, 400);
        assert_eq!(err.message, expected, "input={input}");
    }

    // String localPort accepted via toNumber; plugin bypasses localPort requirement.
    let s = validate_proxy_definition(&json!({ "name": "a", "type": "tcp", "localPort": "8080" })).unwrap();
    assert_eq!(s["tcp"]["localPort"], json!(8080));
    let p = validate_proxy_definition(&json!({
        "name": "p", "type": "tcp", "plugin": { "type": "unix_domain_socket" }
    }))
    .unwrap();
    assert_eq!(p["tcp"], json!({ "plugin": { "type": "unix_domain_socket" } }));

    // requireType === false returns shallow copy with trimmed name.
    let partial = validate_proxy_definition_opts(
        &json!({ "name": " a ", "localPort": 22, "custom": "keep" }),
        Some(false),
    )
    .unwrap();
    assert_eq!(partial, json!({ "name": "a", "localPort": 22, "custom": "keep" }));

    // 128-char name accepted (UTF-16 code units check).
    let max_name = "a".repeat(128);
    assert!(validate_proxy_definition(&json!({ "name": max_name, "type": "udp", "localPort": 1 })).is_ok());
}

#[test]
fn visitor_validate_exact_error_messages_and_status() {
    let cases: Vec<(Value, &str)> = vec![
        (Value::Null, "Visitor 配置必须是 JSON 对象"),
        (json!({ "type": "stcp" }), "Visitor名称 name 不能为空"),
        (json!({ "name": "v" }), "不支持的 Visitor 类型：(空)（仅支持 stcp / sudp / xtcp）"),
        (json!({ "name": "v", "type": "http" }), "不支持的 Visitor 类型：http（仅支持 stcp / sudp / xtcp）"),
        (json!({ "name": "v", "type": "stcp", "bindPort": 1 }), "Visitor v 必须填写要访问的目标代理名 serverName"),
        (json!({ "name": "v", "type": "stcp", "serverName": "s" }), "Visitor v 必须填写本地监听端口 bindPort"),
        (
            json!({ "name": "v", "type": "stcp", "serverName": "s", "bindPort": 0 }),
            "Visitor v 的 bindPort 必须是 -65535~65535 之间的非零整数（正数端口监听，负数表示不监听仅接收重定向）",
        ),
        (
            json!({ "name": "v", "type": "stcp", "serverName": "s", "bindPort": 70000 }),
            "Visitor v 的 bindPort 必须是 -65535~65535 之间的非零整数（正数端口监听，负数表示不监听仅接收重定向）",
        ),
        (
            json!({ "name": "v", "type": "sudp", "serverName": "s", "bindPort": -1 }),
            "SUDP Visitor v 的 bindPort 必须是 1-65535（SUDP 不支持负数 bindPort）",
        ),
        (
            json!({ "name": "v", "type": "xtcp", "serverName": "s", "bindPort": 1, "protocol": "tcp" }),
            "XTCP Visitor v 的 protocol 只能是 quic 或 kcp",
        ),
    ];
    for (input, expected) in cases {
        let err = validate_visitor_definition(&input).unwrap_err();
        assert_eq!(err.status, 400);
        assert_eq!(err.message, expected, "input={input}");
    }

    let url_err = validate_visitor_definition_opts(
        &json!({ "name": "v", "type": "stcp", "serverName": "s", "bindPort": 1 }),
        true,
        Some("u"),
    )
    .unwrap_err();
    assert_eq!(
        url_err.message,
        "URL 中的 visitor 名称（u）必须与请求体中的 name（v）一致"
    );
}

#[test]
fn build_proxy_definition_base_fallback_type_change_and_transport() {
    let base = json!({
        "name": "old-name",
        "type": "tcp",
        "localIP": "10.1.1.1",
        "localPort": 22,
        "remotePort": 2222
    });
    // Partial update with same type keeps base fields.
    let updated = build_proxy_definition(
        &json!({ "localPort": 2222 }),
        Some("tcp"),
        Some(&base),
    );
    assert_eq!(updated["name"], json!("old-name"));
    assert_eq!(updated["type"], json!("tcp"));
    assert_eq!(updated["tcp"]["localIP"], json!("10.1.1.1"));
    assert_eq!(updated["tcp"]["localPort"], json!(2222));
    assert_eq!(updated["tcp"]["remotePort"], json!(2222));

    // Type change drops base protocol fields (localPort comes from patch).
    let changed = build_proxy_definition(
        &json!({ "type": "http", "customDomains": "a.com" }),
        None,
        Some(&base),
    );
    assert_eq!(changed["type"], json!("http"));
    assert_eq!(
        changed["http"],
        json!({ "localIP": "127.0.0.1", "customDomains": ["a.com"] })
    );

    // fallbackType used when input/base/raw lack type (HTTPS falls back to lowercase https; https has no domains/subdomain here so sub omits them).
    let fb = build_proxy_definition(&json!({ "name": "x", "localPort": 80 }), Some("HTTPS"), None);
    assert_eq!(fb["type"], json!("https"));
    assert_eq!(fb["https"]["localIP"], json!("127.0.0.1"));
    assert_eq!(fb["https"]["localPort"], json!(80));
    assert!(fb["https"].get("subdomain").is_none());
}

#[test]
fn build_and_extract_extra_fields_and_precedence() {
    // Extractor precedence: raw/conf < outer flat < config (conditional) < protocol sub-block.
    let ex = extract_proxy_flat(
        &json!({
            "type": "tcp",
            "raw": { "localPort": 1000, "localIP": "1.1.1.1" },
            "localPort": 2000,
            "tcp": { "localPort": 3000, "remotePort": 9000 }
        }),
        None,
    );
    assert_eq!(ex["localPort"], json!(3000));
    assert_eq!(ex["localIP"], json!("1.1.1.1"));
    assert_eq!(ex["remotePort"], json!(9000));

    // HTTP-specific vs tcpmux-specific extra keys and transport mapping.
    let http_built = build_proxy_definition(
        &json!({
            "name": "h", "type": "http", "localPort": 8080, "subDomain": "app",
            "locations": ["/a"], "httpUser": "u", "httpPassword": "p", "hostHeaderRewrite": "r", "routeByHTTPUser": "ru",
            "useEncryption": "yes", "useCompression": false, "bandwidthLimit": "1MB"
        }),
        None,
        None,
    );
    assert_eq!(http_built["http"]["subdomain"], json!("app"));
    assert_eq!(http_built["http"]["locations"], json!(["/a"]));
    assert_eq!(
        http_built["http"]["transport"],
        json!({
            "useEncryption": true,
            "useCompression": false,
            "bandwidthLimit": "1MB",
            "bandwidthLimitMode": "client"
        })
    );
    let tcp_built = build_proxy_definition(
        &json!({ "name": "t", "type": "tcp", "localPort": 22, "httpUser": "u", "locations": ["/"] }),
        None,
        None,
    );
    assert!(tcp_built["tcp"].get("httpUser").is_none());
    assert!(tcp_built["tcp"].get("locations").is_none());

    // Visitor snake_case extraction and keepTunnelOpen / xtcp fields.
    let vf = extract_visitor_flat(
        &json!({
            "server_name": " remote-svc ", "bind_port": "13389", "bind_addr": "0.0.0.0",
            "secret_key": "sk", "keep_tunnel_open": 1
        }),
        Some("xtcp"),
    );
    assert_eq!(vf["serverName"], json!("remote-svc"));
    assert_eq!(vf["bindPort"], json!(13389));
    assert_eq!(vf["bindAddr"], json!("0.0.0.0"));
    assert_eq!(vf["keepTunnelOpen"], json!(true));

    let xtcp_vb = build_visitor_definition(
        &json!({
            "name": "xv", "type": "XTCP", "serverName": "s", "bindPort": 1,
            "protocol": "KCP", "keepTunnelOpen": true, "maxRetriesAnHour": 5,
            "minRetryInterval": 10, "fallbackTimeoutMs": 200, "fallbackTo": "fb-proxy"
        }),
        None,
        None,
    );
    assert_eq!(
        xtcp_vb["xtcp"],
        json!({
            "serverName": "s", "bindAddr": "127.0.0.1", "bindPort": 1, "protocol": "kcp",
            "keepTunnelOpen": true, "maxRetriesAnHour": 5, "minRetryInterval": 10,
            "fallbackTimeoutMs": 200, "fallbackTo": "fb-proxy"
        })
    );

    assert!(is_proxy_type("TCP"));
    assert!(is_visitor_type("SUDP"));
    assert!(is_secret_proxy_type("xTcp"));
    assert!(!is_proxy_type("foo"));
    assert_eq!(to_str_list(Some(&json!([" a ", 2, "", null]))), Some(vec!["a".into(), "2".into(), "null".into()]));
    assert_eq!(to_str_list(Some(&json!(" a, , b "))), Some(vec!["a".into(), "b".into()]));
    assert_eq!(to_str_list(Some(&json!("   "))), None);
    assert_eq!(to_str_list(Some(&json!([]))), None);
}

#[test]
fn toml_item_helpers_defaults_and_ordering() {
    // proxy_to_toml_item with missing name/type and fallbackType.
    let item = proxy_to_toml_item(&json!({ "localPort": 22 }), false, Some("UDP"));
    let keys: Vec<&String> = item.as_object().unwrap().keys().collect();
    assert_eq!(keys[0], "name");
    assert_eq!(keys[1], "type");
    assert_eq!(item["name"], json!(""));
    assert_eq!(item["type"], json!("udp"));
    assert_eq!(item["localPort"], json!(22));

    let defaults_item = proxy_to_toml_item(
        &json!({ "name": "s1", "type": "tcpmux", "localPort": 8080, "subdomain": "svc" }),
        true,
        None,
    );
    assert_eq!(
        defaults_item,
        json!({
            "name": "s1", "type": "tcpmux", "localIP": "127.0.0.1", "localPort": 8080,
            "subdomain": "svc", "multiplexer": "httpconnect"
        })
    );

    // visitor_to_toml_item withDefaults true xtcp defaults and fallback raw.type.
    let vt = visitor_to_toml_item(
        &json!({ "name": "vx", "raw": { "type": "xtcp" }, "serverName": "s", "bindPort": 99 }),
        true,
        None,
    );
    assert_eq!(vt["type"], json!("xtcp"));
    assert_eq!(vt["protocol"], json!("quic"));
    assert_eq!(vt["bindAddr"], json!("127.0.0.1"));
    assert_eq!(vt["serverName"], json!("s"));
    assert_eq!(vt["bindPort"], json!(99));

    // TOML-ready helpers produce Value::Table.
    assert!(proxy_to_toml_value(&json!({ "type": "tcp", "localPort": 1 }), false, None)
        .unwrap()
        .is_table());
    assert!(visitor_to_toml_value(&json!({ "type": "stcp", "serverName": "s", "bindPort": 2 }), false, None)
        .unwrap()
        .is_table());
}

#[test]
fn proxy_dto_from_definition_and_visitor_dto_details() {
    let def = json!({
        "name": "web",
        "type": "http",
        "http": {
            "localIP": "10.0.0.5", "localPort": 8080, "customDomains": ["a.com", "b.com"],
            "enabled": false, "plugin": { "type": "http_proxy" }
        }
    });
    let dto = proxy_dto_from_definition_with_extra(
        &def,
        Some(&json!({ "status": "custom-status", "localIP": "9.9.9.9", "clientId": "c1" })),
    );
    assert_eq!(dto["name"], json!("web"));
    assert_eq!(dto["type"], json!("http"));
    assert_eq!(dto["status"], json!("custom-status"), "extra overrides base status");
    assert_eq!(dto["localIP"], json!("10.0.0.5"), "derived localIP assigned after extra");
    assert_eq!(dto["localPort"], json!(8080));
    assert_eq!(dto["localAddr"], json!("10.0.0.5:8080"));
    assert_eq!(dto["remoteAddr"], json!("a.com"));
    assert_eq!(dto["source"], json!("store"));
    assert_eq!(dto["raw"], def, "raw is original def, not clean");
    assert_eq!(dto["plugin"], json!("http_proxy"));
    assert_eq!(dto["clientId"], json!("c1"));
    assert_eq!(dto["enabled"], json!(false));

    // localPort = 0 omitted; remoteAddr = :remotePort when no domains.
    let tcp_dto = proxy_dto_from_definition(&json!({
        "name": "t", "type": "tcp", "localPort": 0, "remotePort": 6000
    }));
    assert!(tcp_dto.get("localPort").is_none());
    assert_eq!(tcp_dto["remoteAddr"], json!(":6000"));
    assert_eq!(tcp_dto["status"], json!("running"));

    // normalize_visitor_dto raw/source defaults and xtcp passthrough fields.
    let v = normalize_visitor_dto(
        &json!({
            "name": "vx", "type": "xtcp", "serverName": "s", "bindPort": 1234,
            "source": "store", "secretKey": "k", "fallbackTo": "fb",
            "maxRetriesAnHour": 3, "minRetryInterval": 4, "fallbackTimeoutMs": 500
        }),
        None,
    );
    assert_eq!(v["source"], json!("store"));
    assert_eq!(v["status"], json!("running"), "input.source used when defaultSource omitted");
    assert_eq!(v["protocol"], json!("quic"));
    assert_eq!(v["fallbackTo"], json!("fb"));
    assert_eq!(v["maxRetriesAnHour"], json!(3));
    assert_eq!(v["minRetryInterval"], json!(4));
    assert_eq!(v["fallbackTimeoutMs"], json!(500));
    assert_eq!(v["raw"]["name"], json!("vx"));

    let v_default_source = normalize_visitor_dto(&json!({ "name": "n", "type": "stcp", "raw": { "custom": 1 } }), None);
    assert_eq!(v_default_source["source"], json!("file"));
    assert_eq!(v_default_source["status"], json!("configured"));
    assert_eq!(v_default_source["raw"], json!({ "custom": 1 }));
}

#[test]
fn client_toml_semantics_additional_edges() {
    assert_eq!(
        validate_client_toml_semantics(&json!({ "proxies": "not-array" }))
            .unwrap_err()
            .message,
        "proxies 必须是数组（[[proxies]] 表数组）"
    );
    assert_eq!(
        validate_client_toml_semantics(&json!({ "proxies": [1] }))
            .unwrap_err()
            .message,
        "proxies[0] 必须是表对象"
    );
    assert_eq!(
        validate_client_toml_semantics(&json!({ "visitors": [{}] }))
            .unwrap_err()
            .message,
        "visitors[0] 缺少 name"
    );
    let v_nested = validate_client_toml_semantics(&json!({
        "visitors": [{ "name": "v", "type": "stcp", "serverName": "s", "bindPort": 1, "stcp": {} }]
    }))
    .unwrap_err();
    assert_eq!(
        v_nested.message,
        "Visitor v 在 TOML [[visitors]] 中应直接平铺 serverName / bindPort 等字段，不要嵌套 [visitors.stcp]"
    );

    // Also works with toml::Value via generic Serialize.
    let tv = parse_toml("[[proxies]]\nname = \"ok\"\ntype = \"tcp\"\nlocalPort = 22\n").unwrap();
    validate_client_toml_semantics(&tv).unwrap();
}
