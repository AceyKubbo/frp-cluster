use std::collections::HashMap;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use frp_core::db::NodeConnInput;
use frp_core::frp::adapter::*;
use frp_core::frp::http_client::FrpHttpClient;
use serde_json::{json, Map, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

// ---------------------------------------------------------------------------
// Async HTTP/1.1 mock server (keep-alive + Content-Length framing + concurrency tracking)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct RecordedRequest {
    method: String,
    target: String,
    path: String,
    query: HashMap<String, String>,
    headers: HashMap<String, String>,
    body: String,
}

impl RecordedRequest {
    fn header(&self, k: &str) -> &str {
        self.headers.get(&k.to_lowercase()).map(|s| s.as_str()).unwrap_or("")
    }
}

#[derive(Debug, Clone)]
struct MockResponse {
    status: u16,
    content_type: String,
    body: String,
    delay_ms: u64,
}

impl MockResponse {
    fn json(v: Value) -> Self {
        Self {
            status: 200,
            content_type: "application/json; charset=utf-8".to_string(),
            body: serde_json::to_string(&v).unwrap(),
            delay_ms: 0,
        }
    }
    fn legacy(v: Value) -> Self {
        Self::json(json!({
            "code": 200,
            "msg": serde_json::to_string(&v).unwrap(),
        }))
    }
    fn text(s: &str) -> Self {
        Self {
            status: 200,
            content_type: "text/plain; charset=utf-8".to_string(),
            body: s.to_string(),
            delay_ms: 0,
        }
    }
    fn with_status(status: u16, v: Value) -> Self {
        Self {
            status,
            ..Self::json(v)
        }
    }
    fn delay(mut self, ms: u64) -> Self {
        self.delay_ms = ms;
        self
    }
}

fn reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        409 => "Conflict",
        422 => "Unprocessable Entity",
        500 => "Internal Server Error",
        _ => "Status",
    }
}

fn pct_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(b) = u8::from_str_radix(hex, 16) {
                    out.push(b);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

struct MockServer {
    endpoint: String,
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
    max_concurrent: Arc<AtomicUsize>,
    handle: tokio::task::JoinHandle<()>,
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

impl MockServer {
    fn paths(&self) -> Vec<String> {
        self.requests.lock().unwrap().iter().map(|r| r.target.clone()).collect()
    }
    fn count_path(&self, p: &str) -> usize {
        self.requests
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.path == p || r.target == p)
            .count()
    }
}

async fn spawn_mock<F>(handler: F) -> MockServer
where
    F: Fn(&RecordedRequest) -> MockResponse + Send + Sync + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let requests: Arc<Mutex<Vec<RecordedRequest>>> = Arc::new(Mutex::new(Vec::new()));
    let max_concurrent = Arc::new(AtomicUsize::new(0));
    let in_flight = Arc::new(AtomicUsize::new(0));
    let handler = Arc::new(handler);

    let reqs_clone = Arc::clone(&requests);
    let handle = tokio::spawn(async move {
        loop {
            let Ok((sock, _)) = listener.accept().await else {
                break;
            };
            let handler = Arc::clone(&handler);
            let reqs = Arc::clone(&reqs_clone);
            let max_c = Arc::clone(&max_concurrent);
            let in_f = Arc::clone(&in_flight);
            tokio::spawn(async move {
                let (read_half, mut write_half) = tokio::io::split(sock);
                let mut reader = BufReader::new(read_half);
                loop {
                    let mut line = String::new();
                    match reader.read_line(&mut line).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                    let line = line.trim_end_matches(['\r', '\n']).to_string();
                    if line.is_empty() {
                        continue;
                    }
                    let mut parts = line.split_whitespace();
                    let method = parts.next().unwrap_or("").to_string();
                    let target = parts.next().unwrap_or("").to_string();

                    let mut headers = HashMap::new();
                    loop {
                        let mut hl = String::new();
                        match reader.read_line(&mut hl).await {
                            Ok(0) | Err(_) => return,
                            Ok(_) => {}
                        }
                        let t = hl.trim_end_matches(['\r', '\n']);
                        if t.is_empty() {
                            break;
                        }
                        if let Some((k, v)) = t.split_once(':') {
                            headers.insert(k.trim().to_lowercase(), v.trim().to_string());
                        }
                    }
                    let content_len = headers
                        .get("content-length")
                        .and_then(|v| v.parse::<usize>().ok())
                        .unwrap_or(0);
                    let mut body_buf = vec![0u8; content_len];
                    if content_len > 0 && reader.read_exact(&mut body_buf).await.is_err() {
                        break;
                    }

                    let (path_raw, query_raw) = target.split_once('?').unwrap_or((&target, ""));
                    let mut query = HashMap::new();
                    for pair in query_raw.split('&').filter(|s| !s.is_empty()) {
                        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
                        query.insert(pct_decode(k), pct_decode(v));
                    }
                    let path = pct_decode(path_raw);
                    let req = RecordedRequest {
                        method,
                        target: target.clone(),
                        path,
                        query,
                        headers,
                        body: String::from_utf8_lossy(&body_buf).into_owned(),
                    };
                    reqs.lock().unwrap().push(req.clone());

                    let cur = in_f.fetch_add(1, Ordering::SeqCst) + 1;
                    max_c.fetch_max(cur, Ordering::SeqCst);
                    let resp = handler(&req);
                    if resp.delay_ms > 0 {
                        tokio::time::sleep(Duration::from_millis(resp.delay_ms)).await;
                    }
                    in_f.fetch_sub(1, Ordering::SeqCst);

                    let out = format!(
                        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n",
                        resp.status,
                        reason_phrase(resp.status),
                        resp.content_type,
                        resp.body.len()
                    );
                    if write_half.write_all(out.as_bytes()).await.is_err()
                        || write_half.write_all(resp.body.as_bytes()).await.is_err()
                        || write_half.flush().await.is_err()
                    {
                        break;
                    }
                }
            });
        }
    });

    MockServer {
        endpoint: format!("http://{addr}"),
        requests,
        max_concurrent,
        handle,
    }
}

fn make_conn(kind: &str, endpoint: &str) -> NodeConnInput {
    NodeConnInput {
        id: "test".to_string(),
        kind: kind.to_string(),
        name: "test".to_string(),
        endpoint: endpoint.to_string(),
        username: String::new(),
        password: String::new(),
        tls_skip_verify: false,
        timeout_ms: 5000,
        ssh_enabled: false,
        ..Default::default()
    }
}

fn basic_header(user: &str, pw: &str) -> String {
    format!(
        "Basic {}",
        base64::engine::general_purpose::STANDARD.encode(format!("{user}:{pw}"))
    )
}

fn find_by_name<'a>(arr: &'a [Value], name: &str) -> &'a Value {
    arr.iter()
        .find(|v| v.get("name").and_then(|x| x.as_str()) == Some(name))
        .unwrap_or_else(|| panic!("item {name} not found in {arr:?}"))
}

fn has_by_name(arr: &[Value], name: &str) -> bool {
    arr.iter().any(|v| v.get("name").and_then(|x| x.as_str()) == Some(name))
}

// ---------------------------------------------------------------------------
// Pure function tests
// ---------------------------------------------------------------------------

#[test]
fn is_proxy_online_status_cases() {
    for s in ["online", "running", "success", "Online", "RUNNING", "Success"] {
        assert!(is_proxy_online_status(s), "{s} should be online");
    }
    for s in ["offline", "", "wait start", "disabled", "unknown", "error", " online "] {
        assert!(!is_proxy_online_status(s), "{s} should not be online");
    }
}

#[test]
fn normalize_frps_proxy_v2_and_v1_protocols() {
    let v2_stcp = normalize_frps_proxy(
        &json!({
            "name": "user1.stcp-rdp",
            "clientID": "cid-9",
            "user": "user1",
            "spec": { "type": "stcp", "stcp": { "remotePort": 0, "multiplexer": null } },
            "status": { "phase": "online", "curConns": 7, "todayTrafficIn": 111, "todayTrafficOut": 222 }
        }),
        "",
    );
    assert_eq!(v2_stcp["type"], json!("stcp"));
    assert_eq!(v2_stcp["status"], json!("online"));
    assert!(is_proxy_online_status(v2_stcp["status"].as_str().unwrap()));
    assert_eq!(v2_stcp["curConns"], json!(7));
    assert_eq!(v2_stcp["todayTrafficIn"], json!(111));
    assert_eq!(v2_stcp["todayTrafficOut"], json!(222));
    assert_eq!(v2_stcp["clientId"], json!("cid-9"));
    assert_eq!(v2_stcp["user"], json!("user1"));
    assert_eq!(v2_stcp["name"], json!("user1.stcp-rdp"));
    assert!(v2_stcp.get("remotePort").is_none(), "stcp remotePort=0 omitted");
    assert_eq!(v2_stcp["source"], json!("server"));
    assert!(v2_stcp["config"]["stcp"].is_object());

    let v2_offline = normalize_frps_proxy(
        &json!({
            "name": "old-tcp",
            "spec": { "type": "tcp", "tcp": { "remotePort": 20001 } },
            "status": { "phase": "offline", "curConns": 0 }
        }),
        "",
    );
    assert_eq!(v2_offline["status"], json!("offline"));
    assert_eq!(v2_offline["remotePort"], json!(20001));
    assert_eq!(v2_offline["remoteAddr"], json!(":20001"));

    let v1_stcp = normalize_frps_proxy(
        &json!({
            "name": "s1",
            "status": "online",
            "conf": {
                "local_port": 3389,
                "local_ip": "127.0.0.1",
                "secret_key": "legacy-sk",
                "allow_users": ["a"]
            }
        }),
        "stcp",
    );
    assert_eq!(v1_stcp["type"], json!("stcp"));
    assert_eq!(v1_stcp["localPort"], json!(3389));
    assert_eq!(v1_stcp["localIP"], json!("127.0.0.1"));
    assert_eq!(v1_stcp["localAddr"], json!("127.0.0.1:3389"));
    assert_eq!(v1_stcp["secretKey"], json!("legacy-sk"));
    assert_eq!(v1_stcp["allowUsers"], json!(["a"]));

    // Item top-level fallback, sub-table override, lastStartAt epoch -> ISO, plugin object, enabled
    let extra = normalize_frps_proxy(
        &json!({
            "name": "p2",
            "type": "tcp",
            "client_id": "cid-x",
            "local_ip": "10.0.0.9",
            "plugin": { "type": "http_proxy", "localPort": 1 },
            "conf": {
                "tcp": { "localPort": "8081", "remotePort": 19001 },
                "enabled": false,
                "custom_domains": "a.com, b.com"
            },
            "status": { "phase": "offline", "lastStartAt": 1700000000, "lastCloseAt": 1700000100 },
            "err": "dial failed"
        }),
        "",
    );
    assert_eq!(extra["localIP"], json!("10.0.0.9"), "item local_ip fallback into conf");
    assert_eq!(extra["localPort"], json!(8081));
    assert_eq!(extra["remotePort"], json!(19001));
    assert_eq!(extra["localAddr"], json!("10.0.0.9:8081"));
    assert_eq!(extra["enabled"], json!(false));
    assert_eq!(extra["customDomains"], json!(["a.com", "b.com"]));
    assert_eq!(extra["plugin"], json!("http_proxy"));
    assert_eq!(extra["clientId"], json!("cid-x"));
    assert_eq!(extra["err"], json!("dial failed"));
    assert_eq!(extra["lastStartTime"], json!("2023-11-14T22:13:20.000Z"));
    assert_eq!(extra["lastCloseTime"], json!("2023-11-14T22:15:00.000Z"));

    // Non-object item safe fallback
    let non_obj = normalize_frps_proxy(&json!(null), "");
    assert_eq!(non_obj["name"], json!(""));
    assert_eq!(non_obj["status"], json!("unknown"));
}

#[test]
fn normalize_frpc_proxy_fields_and_domains() {
    let p = normalize_frpc_proxy(
        &json!({
            "name": "t1",
            "status": "running",
            "local_addr": "[::1]:8080",
            "remote_addr": "1.2.3.4:9000",
            "cur_conns": 3,
            "today_traffic_in": "50",
            "plugin": { "type": "unix_domain_socket" },
            "err": "some error"
        }),
        "tcp",
    );
    assert_eq!(p["type"], json!("tcp"));
    assert_eq!(p["localIP"], json!("::1"));
    assert_eq!(p["localPort"], json!(8080));
    assert_eq!(p["remotePort"], json!(9000));
    assert_eq!(p["curConns"], json!(3));
    assert_eq!(p["todayTrafficIn"], json!(50));
    assert_eq!(p["plugin"], json!("unix_domain_socket"));
    assert_eq!(p["err"], json!("some error"));
    assert_eq!(p["source"], json!("file"));
    assert_eq!(p["status"], json!("running"));

    // http remotePort NOT set from remote_addr for http/https, but customDomains extracted
    let h = normalize_frpc_proxy(
        &json!({
            "name": "web",
            "type": "http",
            "status": "running",
            "localAddr": "127.0.0.1:80",
            "remoteAddr": "example.com",
            "customDomains": ["example.com", "www.example.com"]
        }),
        "",
    );
    assert!(h.get("remotePort").is_none());
    assert_eq!(h["customDomains"], json!(["example.com", "www.example.com"]));

    let h2 = normalize_frpc_proxy(
        &json!({ "name": "web2", "type": "http", "status": "running", "remote_addr": "sub.example.com" }),
        "",
    );
    assert_eq!(h2["customDomains"], json!(["sub.example.com"]));

    let http_port = normalize_frpc_proxy(
        &json!({ "name": "web3", "type": "http", "status": "running", "remote_addr": "example.com:8080" }),
        "",
    );
    assert!(http_port.get("remotePort").is_none());

    // UDP gets remotePort from remote_addr
    let u = normalize_frpc_proxy(
        &json!({ "name": "u1", "type": "udp", "status": "offline", "local_addr": "127.0.0.1:53", "remote_addr": ":10053" }),
        "",
    );
    assert_eq!(u["remotePort"], json!(10053));
    assert_eq!(u["source"], json!("file"));
}

#[test]
fn normalize_client_aliases_and_online_rules() {
    let c1 = normalize_client(&json!({
        "key": "k1", "user": "ops", "clientID": "client-a", "runID": "run-1",
        "hostname": "edge-host-a", "clientIP": "10.1.1.101", "online": true,
        "version": "0.61.0", "wire_protocol": "quic",
        "first_connected_at": "1700000000", "lastConnectedAt": 1700000001, "disconnected_at": "bad"
    }));
    assert_eq!(c1["clientID"], json!("client-a"));
    assert_eq!(c1["runID"], json!("run-1"));
    assert_eq!(c1["clientIP"], json!("10.1.1.101"));
    assert_eq!(c1["online"], json!(true));
    assert_eq!(c1["wireProtocol"], json!("quic"));
    assert_eq!(c1["firstConnectedAt"], json!(1700000000));
    assert_eq!(c1["lastConnectedAt"], json!(1700000001));
    assert!(c1.get("disconnectedAt").is_none());

    let c2 = normalize_client(&json!({ "clientId": "c2", "runId": "r2", "ip": "1.1.1.1", "status": "offline" }));
    assert_eq!(c2["clientID"], json!("c2"));
    assert_eq!(c2["runID"], json!("r2"));
    assert_eq!(c2["clientIP"], json!("1.1.1.1"));
    assert_eq!(c2["online"], json!(false));
    assert_eq!(c2["key"], json!("c2"));
    assert_eq!(c2["wireProtocol"], json!("tcp"));

    let c3 = normalize_client(&json!({ "client_id": "c3", "run_id": "r3", "online": false, "status": "online" }));
    assert_eq!(c3["clientID"], json!("c3"));
    assert_eq!(c3["online"], json!(false), "explicit boolean online wins");

    let c4 = normalize_client(&json!({ "user": "u-only" }));
    assert_eq!(c4["key"], json!("u-only"));
    assert_eq!(c4["online"], json!(true));
    let c5 = normalize_client(&json!({}));
    assert_eq!(c5["key"], json!("client"));
}

#[test]
fn capabilities_and_assert_valid_store_proxy() {
    let mut conn = make_conn("frps", "http://127.0.0.1:1");
    let caps = build_frps_capabilities(&conn);
    assert!(caps.api);
    assert!(!caps.store);
    assert_eq!(caps.store_visitor, Some(false));
    assert!(caps.clear_offline);
    assert!(!caps.ssh);
    assert!(!caps.config_read && !caps.config_write && !caps.restart);

    conn.ssh_enabled = true;
    let caps2 = build_frps_capabilities(&conn);
    assert!(caps2.ssh && caps2.config_read && caps2.config_write && caps2.restart);

    let c_no_store = build_frpc_capabilities(&conn, false, true);
    assert!(!c_no_store.store);
    assert_eq!(c_no_store.store_visitor, Some(false), "storeVisitor requires store=true");
    assert!(!c_no_store.clear_offline && c_no_store.config_read && c_no_store.config_write && c_no_store.restart);

    let c_both = build_frpc_capabilities(&conn, true, true);
    assert!(c_both.store && c_both.store_visitor == Some(true));
    let c_store_only = build_frpc_capabilities(&conn, true, false);
    assert!(c_store_only.store && c_store_only.store_visitor == Some(false));

    // assertValidStoreProxy
    let err = assert_valid_store_proxy(&json!("not obj"), None).unwrap_err();
    assert_eq!(err.status, 400);
    assert_eq!(err.message, "代理配置必须是 JSON 对象");

    let partial = assert_valid_store_proxy(&json!({ "name": "  p1  ", "remotePort": 9000 }), Some(false)).unwrap();
    assert_eq!(partial["name"], json!("p1"));
    assert_eq!(partial["remotePort"], json!(9000));

    // Non-string type also takes partial branch when requireType === false
    let partial2 = assert_valid_store_proxy(&json!({ "name": "p2", "type": 123 }), Some(false)).unwrap();
    assert_eq!(partial2["type"], json!(123));

    let err2 = assert_valid_store_proxy(&json!({ "remotePort": 9000 }), Some(false)).unwrap_err();
    assert_eq!(err2.status, 400);
    assert_eq!(err2.message, "proxy.name 不能为空");

    // Non-string type with requireType None -> strict validate error
    assert!(assert_valid_store_proxy(&json!({ "name": "p2", "type": 123 }), None).is_err());

    let full = assert_valid_store_proxy(
        &json!({ "name": "p3", "type": "stcp", "stcp": { "localPort": 22, "secretKey": "sk" } }),
        None,
    )
    .unwrap();
    assert_eq!(full["type"], json!("stcp"));
    assert_eq!(full["stcp"]["localPort"], json!(22));
    assert!(full.get("tcp").is_none());
}

#[test]
fn normalize_server_info_snake_and_camel() {
    let info = normalize_server_info(&json!({
        "version": "0.61.0",
        "bind_port": 7000,
        "vhost_http_port": 8080,
        "vhost_https_port": 8443,
        "total_traffic_in": 123456789,
        "total_traffic_out": 98765432,
        "cur_conns": 42,
        "client_counts": 3,
        "max_pool_count": 10,
        "proxy_type_count": { "tcp": 2 },
        "bind_addr": "0.0.0.0",
        "extra": "kept"
    }));
    assert_eq!(info["bindPort"], json!(7000));
    assert_eq!(info["vhostHTTPPort"], json!(8080));
    assert_eq!(info["vhostHTTPSPort"], json!(8443));
    assert_eq!(info["totalTrafficIn"], json!(123456789));
    assert_eq!(info["totalTrafficOut"], json!(98765432));
    assert_eq!(info["curConns"], json!(42));
    assert_eq!(info["clientCounts"], json!(3));
    assert_eq!(info["maxPoolCount"], json!(10));
    assert_eq!(info["proxyTypeCount"], json!({ "tcp": 2 }));
    assert_eq!(info["bindAddr"], json!("0.0.0.0"));
    assert_eq!(info["version"], json!("0.61.0"));
    assert_eq!(info["extra"], json!("kept"));

    let camel = normalize_server_info(&json!({ "bindPort": "7001", "proxyTypeCount": { "udp": 1 } }));
    assert_eq!(camel["bindPort"], json!(7001));
    assert_eq!(camel["bindAddr"], json!(""));
}

// ---------------------------------------------------------------------------
// frps HTTP integration tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn frps_collect_v2_pagination_and_summary() {
    let srv = spawn_mock(|req| {
        match req.path.as_str() {
            "/api/serverinfo" => MockResponse::json(json!({
                "version": "0.72.1", "bindPort": 7000, "proxyTypeCount": { "stcp": 1, "tcp": 201 }
            })),
            "/api/clients" => MockResponse::json(json!([])),
            "/api/v2/proxies" => {
                let page: i64 = req.query.get("page").and_then(|s| s.parse().ok()).unwrap_or(1);
                let page_size: usize = req.query.get("pageSize").and_then(|s| s.parse().ok()).unwrap_or(0);
                assert!(page_size <= 200, "V2 pageSize must be <= 200");
                if page == 1 {
                    let items: Vec<Value> = (0..page_size)
                        .map(|i| {
                            json!({
                                "name": format!("tcp-{i}"), "clientID": "c1",
                                "spec": { "type": "tcp", "tcp": { "remotePort": 20000 + i } },
                                "status": { "phase": "online", "curConns": 1, "todayTrafficIn": 10, "todayTrafficOut": 20 }
                            })
                        })
                        .collect();
                    MockResponse::json(json!({ "total": 201, "page": 1, "pageSize": page_size, "items": items }))
                } else if page == 2 {
                    MockResponse::json(json!({
                        "total": 201, "page": 2, "pageSize": page_size,
                        "items": [{
                            "name": "s1", "clientID": "c1",
                            "spec": { "type": "stcp", "stcp": {} },
                            "status": { "phase": "online", "curConns": 1, "todayTrafficIn": 10, "todayTrafficOut": 20 }
                        }]
                    }))
                } else {
                    MockResponse::json(json!({ "total": 201, "page": page, "pageSize": page_size, "items": [] }))
                }
            }
            _ => MockResponse::with_status(404, json!({ "error": "not found" })),
        }
    })
    .await;

    let client = FrpHttpClient::new().unwrap();
    let conn = make_conn("frps", &srv.endpoint);
    let rt = collect_frps_http_with_client(&client, &conn).await.unwrap();

    let paths = srv.paths();
    assert!(paths.iter().any(|p| p.starts_with("/api/v2/proxies") && p.contains("pageSize=200")));
    assert!(paths.iter().any(|p| p.starts_with("/api/v2/proxies?page=2")));
    assert!(!paths.iter().any(|p| p.starts_with("/api/proxy/")), "V2 success must not call V1");

    assert!(rt.ok);
    assert_eq!(rt.status, "online");
    assert_eq!(rt.version, "0.72.1");
    assert_eq!(rt.proxies.len(), 201);
    let s1 = find_by_name(&rt.proxies, "s1");
    assert_eq!(s1["type"], json!("stcp"));
    assert_eq!(s1["status"], json!("online"));
    assert!(rt.visitors.is_empty() && rt.store_proxies.is_empty());
    assert!(rt.capabilities.api && !rt.capabilities.store && rt.capabilities.store_visitor == Some(false));
    let sinfo = rt.server_info.as_ref().unwrap();
    assert_eq!(sinfo["bindPort"], json!(7000));
    assert_eq!(sinfo["version"], json!("0.72.1"));
    assert_eq!(rt.summary["proxyTotal"], json!(201));
    assert_eq!(rt.summary["proxyOnline"], json!(201));
    assert_eq!(rt.summary["todayTrafficIn"], json!(2010));
    assert_eq!(rt.summary["todayTrafficOut"], json!(4020));
    assert_eq!(rt.summary_typed().proxy_total, 201);
}

#[tokio::test]
async fn frps_collect_v2_ten_page_cap() {
    let srv = spawn_mock(|req| {
        if req.path == "/api/serverinfo" {
            return MockResponse::json(json!({ "version": "0.72.1", "proxyTypeCount": {} }));
        }
        if req.path == "/api/v2/proxies" {
            let page: usize = req.query.get("page").and_then(|s| s.parse().ok()).unwrap_or(1);
            let items: Vec<Value> = (0..200)
                .map(|i| {
                    json!({
                        "name": format!("p-{}-{i}", (page - 1) * 200),
                        "spec": { "type": "tcp", "tcp": {} },
                        "status": { "phase": "online" }
                    })
                })
                .collect();
            return MockResponse::json(json!({ "total": 100000, "items": items }));
        }
        MockResponse::with_status(404, json!({}))
    })
    .await;

    let client = FrpHttpClient::new().unwrap();
    let conn = make_conn("frps", &srv.endpoint);
    let rt = collect_frps_http_with_client(&client, &conn).await.unwrap();
    assert_eq!(rt.proxies.len(), 2000, "10 pages x 200 items max");
    assert_eq!(srv.count_path("/api/v2/proxies"), 10);
    assert!(srv.paths().iter().all(|p| !p.starts_with("/api/proxy/")));
}

#[tokio::test]
async fn frps_collect_v1_fallback_concurrent_dedup_snake_case() {
    let proxies = Arc::new(Mutex::new(vec![
        json!({ "name": "tcp-ssh-a", "type": "tcp", "status": "online", "cur_conns": 4, "today_traffic_in": 1000, "today_traffic_out": 2000, "client_id": "client-a", "user": "ops", "conf": { "remote_port": 20022, "local_ip": "127.0.0.1" } }),
        json!({ "name": "web-http", "type": "http", "status": "online", "cur_conns": 2, "today_traffic_in": 500, "today_traffic_out": 800, "client_id": "unmanaged-b", "user": "web", "conf": { "custom_domains": ["a.example.com"] } }),
        json!({ "name": "b-frpc-admin", "type": "tcp", "status": "online", "cur_conns": 1, "today_traffic_in": 100, "today_traffic_out": 200, "client_id": "unmanaged-b", "user": "web", "conf": { "remote_port": 17400, "local_port": 7400, "local_ip": "127.0.0.1" } }),
        json!({ "name": "dead-old-proxy", "type": "tcp", "status": "offline", "cur_conns": 0, "today_traffic_in": 0, "today_traffic_out": 0, "client_id": "client-old", "user": "old", "conf": { "remote_port": 29999 } }),
        // duplicate name reported under another type key to verify V1 dedup by name
        json!({ "name": "web-http", "type": "stcp", "status": "offline", "conf": { "local_port": 1 } }),
    ]));
    let state_proxies = Arc::clone(&proxies);
    let expected_auth = basic_header("admin", "pass-word");

    let srv = spawn_mock(move |req| {
        if req.header("authorization") != expected_auth {
            return MockResponse::with_status(401, json!({ "code": 401, "msg": "unauthorized" }));
        }
        if req.path == "/api/serverinfo" {
            return MockResponse::legacy(json!({
                "version": "0.61.0",
                "bind_port": 7000,
                "vhost_http_port": 8080,
                "total_traffic_in": 123456789,
                "total_traffic_out": 98765432,
                "cur_conns": 42,
                "client_counts": 3,
                "proxy_type_count": { "tcp": 2, "http": 1 }
            }));
        }
        if req.path == "/api/clients" {
            return MockResponse::json(json!([
                { "key": "k1", "user": "ops", "clientID": "client-a", "runID": "run-1", "hostname": "edge-host-a", "clientIP": "10.1.1.101", "online": true },
                { "key": "k2", "user": "web", "clientID": "unmanaged-b", "runID": "run-2", "hostname": "branch-b", "clientIP": "10.1.1.102", "online": true },
                { "client_id": "offline-c", "run_id": "run-3", "ip": "10.1.1.103", "status": "offline" }
            ]));
        }
        if req.path == "/api/v2/proxies" {
            return MockResponse::with_status(404, json!({ "code": 404, "msg": "not found" }));
        }
        if let Some(t) = req.path.strip_prefix("/api/proxy/") {
            let filtered: Vec<Value> = state_proxies
                .lock()
                .unwrap()
                .iter()
                .filter(|p| p["type"].as_str() == Some(t))
                .cloned()
                .collect();
            return MockResponse::legacy(json!({ "proxies": filtered })).delay(80);
        }
        if req.path == "/api/proxies" && req.method == "DELETE" {
            if req.query.get("status").map(|s| s.as_str()) != Some("offline") {
                return MockResponse::with_status(400, json!({ "code": 400, "msg": "only offline" }));
            }
            state_proxies.lock().unwrap().retain(|p| p["status"].as_str() != Some("offline"));
            return MockResponse::json(json!({ "code": 200, "msg": "success" }));
        }
        MockResponse::with_status(404, json!({ "code": 404, "msg": "not found" }))
    })
    .await;

    let client = FrpHttpClient::new().unwrap();
    let mut conn = make_conn("frps", &srv.endpoint);
    conn.username = "admin".to_string();
    conn.password = "pass-word".to_string();
    conn.ssh_enabled = true;

    let rt = collect_frps_http_with_client(&client, &conn).await.unwrap();
    assert_eq!(rt.version, "0.61.0");
    assert_eq!(rt.proxies.len(), 4, "V1 dedup by name + merge across types");
    assert!(srv.max_concurrent.load(Ordering::SeqCst) >= 3, "V1 types must be fetched concurrently");
    // Check order of types: Object.keys(proxyTypeCount) first ("tcp", "http"), then remaining PROXY_TYPES
    let v1_types_requested: Vec<String> = srv
        .requests
        .lock()
        .unwrap()
        .iter()
        .filter(|r| r.path.starts_with("/api/proxy/"))
        .map(|r| r.path.trim_start_matches("/api/proxy/").to_string())
        .collect();
    assert_eq!(&v1_types_requested[..2], &["tcp".to_string(), "http".to_string()]);
    assert!(v1_types_requested.contains(&"stcp".to_string()));
    assert!(v1_types_requested.contains(&"xtcp".to_string()));

    let si = rt.server_info.as_ref().unwrap();
    assert_eq!(si["bindPort"], json!(7000));
    assert_eq!(si["vhostHTTPPort"], json!(8080));
    assert_eq!(si["totalTrafficIn"], json!(123456789));
    assert_eq!(si["totalTrafficOut"], json!(98765432));
    assert_eq!(si["curConns"], json!(42));
    assert_eq!(si["clientCounts"], json!(3));

    let ssh_a = find_by_name(&rt.proxies, "tcp-ssh-a");
    assert_eq!(ssh_a["curConns"], json!(4));
    assert_eq!(ssh_a["todayTrafficIn"], json!(1000));
    assert_eq!(ssh_a["todayTrafficOut"], json!(2000));
    assert_eq!(ssh_a["remotePort"], json!(20022));
    assert_eq!(ssh_a["localIP"], json!("127.0.0.1"));
    assert_eq!(ssh_a["localAddr"], json!("127.0.0.1:"));
    assert!(ssh_a.get("localPort").is_none());
    assert_eq!(ssh_a["clientId"], json!("client-a"));
    assert_eq!(ssh_a["source"], json!("server"));
    assert_eq!(ssh_a["config"]["tcp"]["remotePort"], json!(20022));

    let web = find_by_name(&rt.proxies, "web-http");
    assert_eq!(web["status"], json!("online"), "first seen tcp/http wins dedup");
    assert_eq!(web["customDomains"], json!(["a.example.com"]));

    assert_eq!(rt.clients.len(), 3);
    assert_eq!(rt.clients[2]["clientID"], json!("offline-c"));
    assert_eq!(rt.clients[2]["online"], json!(false));
    assert_eq!(rt.summary["clientCount"], json!(3));
    assert_eq!(rt.summary["onlineClientCount"], json!(2));
    assert_eq!(rt.summary["proxyOnline"], json!(3));
    assert_eq!(rt.summary["proxyTotal"], json!(4));
    assert_eq!(rt.summary["curConns"], json!(42));
    assert_eq!(rt.summary["trafficIn"], json!(123456789));
    assert_eq!(rt.summary["todayTrafficIn"], json!(1600));
    assert!(rt.capabilities.ssh && rt.capabilities.config_read && rt.capabilities.restart);

    // clearOfflineHttp
    let cleared = clear_offline_http_with_client(&client, &conn).await.unwrap();
    assert_eq!(cleared["msg"], json!("success"));
    assert!(!has_by_name(&state_proxies.lock().unwrap(), "dead-old-proxy"));
    assert!(srv.requests.lock().unwrap().iter().any(|r| r.method == "DELETE" && r.target == "/api/proxies?status=offline"));

    // Default-client wrapper also works
    let rt2 = collect_frps_http(&conn).await.unwrap();
    assert_eq!(rt2.proxies.len(), 3, "offline proxy removed after clearOffline");
}

#[tokio::test]
async fn frps_v2_page2_error_discards_partial_and_clients_failure_tolerated() {
    let srv = spawn_mock(|req| {
        match req.path.as_str() {
            "/api/serverinfo" => MockResponse::json(json!({
                "version": "0.70.0", "clientCounts": 7, "proxyTypeCount": { "tcp": 5 }
            })),
            "/api/clients" => MockResponse::with_status(500, json!({ "msg": "boom" })),
            "/api/v2/proxies" => {
                let page = req.query.get("page").cloned().unwrap_or_default();
                if page == "1" {
                    let items: Vec<Value> = (0..200)
                        .map(|i| json!({ "name": format!("v2-{i}"), "spec": { "type": "tcp" }, "status": { "phase": "online" } }))
                        .collect();
                    MockResponse::json(json!({ "total": 201, "items": items }))
                } else {
                    MockResponse::with_status(500, json!({ "error": "page2 failed" }))
                }
            }
            p if p.starts_with("/api/proxy/") => {
                // Also exercises `proxies` as an object map (Object.values fallback)
                let map = serde_json::Map::from_iter([(
                    "only".to_string(),
                    json!({ "name": "from-v1-map", "status": "online", "conf": { "remotePort": 1234 } }),
                )]);
                MockResponse::json(json!({ "proxies": map }))
            }
            _ => MockResponse::with_status(404, json!({})),
        }
    })
    .await;

    let client = FrpHttpClient::new().unwrap();
    let conn = make_conn("frps", &srv.endpoint);
    let rt = collect_frps_http_with_client(&client, &conn).await.unwrap();
    assert_eq!(rt.proxies.len(), 1, "partial V2 page 1 discarded on page 2 failure");
    assert_eq!(rt.proxies[0]["name"], json!("from-v1-map"));
    assert_eq!(rt.proxies[0]["type"], json!("tcp"), "defaultType supplied by V1 type");
    assert!(rt.clients.is_empty(), "/api/clients 500 tolerated");
    assert_eq!(rt.summary["clientCount"], json!(7), "falls back to clientCounts");
    assert_eq!(rt.summary["onlineClientCount"], json!(7));

    // serverinfo required -> error propagates with upstream status
    let srv401 = spawn_mock(|_| MockResponse::with_status(401, json!({ "msg": "bad auth" }))).await;
    let mut conn2 = make_conn("frps", &srv401.endpoint);
    conn2.username = "u".to_string();
    conn2.password = "bad".to_string();
    let err = collect_frps_http_with_client(&client, &conn2).await.unwrap_err();
    assert_eq!(err.status, 401);
}

#[tokio::test]
async fn frps_v2_v1_all_fail_and_timeout_behavior() {
    let srv = spawn_mock(|req| {
        match req.path.as_str() {
            "/api/serverinfo" => MockResponse::json(json!({ "version": "0.50.0", "proxyTypeCount": { "tcp": 5, "udp": 2 } })),
            "/api/clients" => MockResponse::with_status(404, json!({})),
            p if p.starts_with("/api/proxy/") || p == "/api/v2/proxies" => MockResponse::with_status(500, json!({})),
            _ => MockResponse::with_status(404, json!({})),
        }
    })
    .await;
    let client = FrpHttpClient::new().unwrap();
    let conn = make_conn("frps", &srv.endpoint);
    let rt = collect_frps_http_with_client(&client, &conn).await.unwrap();
    assert!(rt.proxies.is_empty());
    assert_eq!(rt.summary["proxyTotal"], json!(7), "fallback to proxyTypeCount sum");
    assert_eq!(rt.summary["proxyOnline"], json!(7), "fallback proxyOnline to typeCountSum");

    let slow = spawn_mock(|_| MockResponse::json(json!({ "version": "1" })).delay(1000)).await;
    let mut sc = make_conn("frps", &slow.endpoint);
    sc.timeout_ms = 300;
    let err = collect_frps_http_with_client(&client, &sc).await.unwrap_err();
    assert!(err.message.contains("连接超时"), "timeout message expected: {}", err.message);
    let t = test_node_http(&sc).await;
    assert!(!t.ok);
    assert!(t.message.contains("连接超时"));
}

// ---------------------------------------------------------------------------
// frpc HTTP integration tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn frpc_collect_store_toml_visitors_merge() {
    let toml_text = [
        "serverAddr = \"127.0.0.1\"",
        "serverPort = 7000",
        "",
        "[[proxies]]",
        "name = \"overridden\"",
        "type = \"tcp\"",
        "localPort = 80",
        "remotePort = 9000",
        "",
        "[[proxies]]",
        "name = \"run-stcp\"",
        "type = \"stcp\"",
        "localPort = 22",
        "secretKey = \"run-sk\"",
        "allowUsers = [\"u1\"]",
        "",
        "[[proxies]]",
        "name = \"file-only\"",
        "type = \"tcp\"",
        "localIP = \"10.0.0.2\"",
        "localPort = 3306",
        "remotePort = 13306",
        "",
        "[[proxies]]",
        "name = \"file-disabled\"",
        "type = \"tcp\"",
        "localPort = 3307",
        "enabled = false",
        "",
        "[[visitors]]",
        "name = \"shared-v\"",
        "type = \"stcp\"",
        "serverName = \"from-file\"",
        "bindPort = 15000",
        "[[visitors]]",
        "name = \"only-file-v\"",
        "type = \"sudp\"",
        "serverName = \"sudp-svc\"",
        "bindPort = 15002",
        "[[visitors]]",
        "name = \"off-file-v\"",
        "type = \"stcp\"",
        "serverName = \"off-svc\"",
        "bindPort = 15003",
        "enabled = false",
    ]
    .join("\n");

    let srv = spawn_mock(move |req| match req.path.as_str() {
        "/api/status" => MockResponse::json(json!({
            "tcp": [{ "name": "overridden", "type": "tcp", "status": "running", "local_addr": "127.0.0.1:80", "remote_addr": ":9000" }],
            "stcp": [{ "name": "run-stcp", "type": "stcp", "status": "running", "local_addr": "127.0.0.1:22", "remote_addr": "" }],
            "custom": [{ "name": "custom-raw", "type": "custom", "status": "running", "local_addr": "127.0.0.1:1" }]
        })),
        "/api/store/proxies" => MockResponse::json(json!({
            "proxies": [
                { "name": "overridden", "type": "tcp", "tcp": { "localIP": "10.1.1.5", "localPort": 8080, "remotePort": 19000 } },
                { "name": "disabled-store", "type": "stcp", "stcp": { "localIP": "127.0.0.1", "localPort": 443, "secretKey": "sk", "enabled": false } },
                { "name": "enabled-not-running", "type": "tcp", "tcp": { "localIP": "127.0.0.1", "localPort": 80, "remotePort": 8088 } }
            ]
        })),
        "/api/store/visitors" => MockResponse::json(json!({
            "visitors": [{ "name": "shared-v", "type": "stcp", "stcp": { "serverName": "from-store", "secretKey": "store-k", "bindPort": 15001 } }]
        })),
        "/api/config" => MockResponse::text(&toml_text),
        _ => MockResponse::with_status(404, json!({ "error": "not found" })),
    })
    .await;

    let client = FrpHttpClient::new().unwrap();
    let conn = make_conn("frpc", &srv.endpoint);
    let rt = collect_frpc_http_with_client(&client, &conn).await.unwrap();

    assert!(rt.ok && rt.status == "online");
    assert!(rt.server_info.is_none());
    assert_eq!(rt.version, "");
    assert!(rt.clients.is_empty());
    assert!(rt.capabilities.store && rt.capabilities.store_visitor == Some(true));
    assert!(rt.capabilities.config_read && rt.capabilities.config_write);
    assert!(!rt.capabilities.restart && !rt.capabilities.clear_offline);
    assert_eq!(rt.store_proxies.len(), 3);

    let over = find_by_name(&rt.proxies, "overridden");
    assert_eq!(over["source"], json!("store"));
    assert_eq!(over["localPort"], json!(8080));
    assert_eq!(over["remotePort"], json!(19000));
    assert_eq!(over["localIP"], json!("10.1.1.5"));
    assert_eq!(over["localAddr"], json!("10.1.1.5:8080"));
    assert_eq!(over["remoteAddr"], json!(":19000"));
    assert_eq!(over["status"], json!("running"), "running store override keeps runtime status");
    assert_eq!(over["raw"]["tcp"]["localPort"], json!(8080), "raw holds store definition");
    assert_eq!(over["config"]["tcp"]["remotePort"], json!(19000), "config holds built definition");

    let run_stcp = find_by_name(&rt.proxies, "run-stcp");
    assert_eq!(run_stcp["secretKey"], json!("run-sk"));
    assert_eq!(run_stcp["allowUsers"], json!(["u1"]));
    assert_eq!(run_stcp["config"]["stcp"]["secretKey"], json!("run-sk"));
    assert_eq!(run_stcp["source"], json!("file"));
    assert_eq!(run_stcp["status"], json!("running"));

    let disabled_store = find_by_name(&rt.proxies, "disabled-store");
    assert_eq!(disabled_store["status"], json!("disabled"));
    assert_eq!(disabled_store["source"], json!("store"));
    assert_eq!(disabled_store["secretKey"], json!("sk"));

    let enabled_nr = find_by_name(&rt.proxies, "enabled-not-running");
    assert_eq!(enabled_nr["status"], json!("wait start"));
    assert_eq!(enabled_nr["source"], json!("store"));

    let file_only = find_by_name(&rt.proxies, "file-only");
    assert_eq!(file_only["status"], json!("offline"));
    assert_eq!(file_only["source"], json!("file"));
    assert_eq!(file_only["localIP"], json!("10.0.0.2"));
    assert_eq!(file_only["localPort"], json!(3306));
    assert_eq!(file_only["remotePort"], json!(13306));
    assert_eq!(file_only["raw"]["name"], json!("file-only"));
    assert!(file_only["raw"].get("tcp").is_none(), "raw is flat TOML cp");

    let file_disabled = find_by_name(&rt.proxies, "file-disabled");
    assert_eq!(file_disabled["status"], json!("disabled"));

    let custom = find_by_name(&rt.proxies, "custom-raw");
    assert!(custom.get("config").is_none(), "non-standard type has no config");

    let vnames: Vec<&str> = rt.visitors.iter().map(|v| v["name"].as_str().unwrap()).collect();
    assert_eq!(vnames.len(), 3);
    assert_eq!(vnames, {
        let mut s = vnames.clone();
        s.sort();
        s
    }, "visitors sorted by name");
    let shared_v = find_by_name(&rt.visitors, "shared-v");
    assert_eq!(shared_v["source"], json!("store"));
    assert_eq!(shared_v["serverName"], json!("from-store"));
    assert_eq!(shared_v["secretKey"], json!("store-k"));
    assert_eq!(shared_v["bindPort"], json!(15001));
    assert_eq!(shared_v["status"], json!("running"));

    let only_file = find_by_name(&rt.visitors, "only-file-v");
    assert_eq!(only_file["source"], json!("file"));
    assert_eq!(only_file["status"], json!("configured"));
    assert_eq!(find_by_name(&rt.visitors, "off-file-v")["status"], json!("disabled"));

    assert_eq!(rt.summary["proxyTotal"], json!(rt.proxies.len()));
    let expected_online = rt.proxies.iter().filter(|p| is_proxy_online_status(p["status"].as_str().unwrap_or(""))).count();
    assert_eq!(rt.summary["proxyOnline"], json!(expected_online));
}

#[tokio::test]
async fn frpc_status_array_store_disabled_and_toml_backfill() {
    let toml_text = "[[proxies]]\nname = \"http1\"\ntype = \"http\"\nlocalIP = \"127.0.0.1\"\nlocalPort = 8080\nsecretKey = \"\"\ncustomDomains = [\"a.com\", \"b.com\"]\nsubdomain = \"sub\"\n";
    let srv = spawn_mock(move |req| match req.path.as_str() {
        "/api/status" => MockResponse::json(json!([
            { "name": "http1", "type": "http", "status": "running", "local_addr": "127.0.0.1:8080", "remote_addr": "" }
        ])),
        "/api/store/proxies" => MockResponse::with_status(404, json!({ "code": 404, "msg": "store disabled" })),
        "/api/config" => MockResponse::text(toml_text),
        _ => MockResponse::with_status(404, json!({})),
    })
    .await;

    let client = FrpHttpClient::new().unwrap();
    let conn = make_conn("frpc", &srv.endpoint);
    let rt = collect_frpc_http_with_client(&client, &conn).await.unwrap();
    assert!(!rt.capabilities.store);
    assert_eq!(rt.capabilities.store_visitor, Some(false));
    assert!(!srv.paths().iter().any(|p| p.starts_with("/api/store/visitors")), "visitor store not probed when store off");

    assert_eq!(rt.proxies.len(), 1);
    let h = &rt.proxies[0];
    assert_eq!(h["customDomains"], json!(["a.com", "b.com"]));
    assert_eq!(h["subdomain"], json!("sub"));
    assert_eq!(h["config"]["http"]["customDomains"], json!(["a.com", "b.com"]));
    assert_eq!(h["source"], json!("file"));
}

#[tokio::test]
async fn frpc_config_fallback_and_store_error_semantics() {
    // Running proxy with no TOML match builds config from runtime fields (incl secretKey if provided)
    let srv = spawn_mock(|req| match req.path.as_str() {
        "/api/status" => MockResponse::json(json!({
            "tcp": [
                { "name": "no-cfg", "type": "tcp", "status": "running", "local_addr": "10.0.0.1:1234", "remote_addr": ":5678", "secretKey": "rk" },
                { "name": "stcp-x", "type": "stcp", "status": "running", "local_addr": "127.0.0.1:22", "secretKey": "stcp-sk", "allowUsers": ["a", "b"] }
            ]
        })),
        "/api/store/proxies" => MockResponse::text("store ok"),
        "/api/store/visitors" => MockResponse::with_status(404, json!({ "code": 404 })),
        "/api/config" => MockResponse::with_status(500, json!({ "error": "no config" })),
        _ => MockResponse::with_status(404, json!({})),
    })
    .await;
    let client = FrpHttpClient::new().unwrap();
    let conn = make_conn("frpc", &srv.endpoint);
    let rt = collect_frpc_http_with_client(&client, &conn).await.unwrap();
    assert!(rt.capabilities.store, "non-404 store success sets store=true");
    assert_eq!(rt.capabilities.store_visitor, Some(false));
    let no_cfg = find_by_name(&rt.proxies, "no-cfg");
    assert_eq!(no_cfg["config"]["tcp"]["localIP"], json!("10.0.0.1"));
    assert_eq!(no_cfg["config"]["tcp"]["localPort"], json!(1234));
    assert_eq!(no_cfg["config"]["tcp"]["remotePort"], json!(5678));
    assert_eq!(no_cfg["config"]["tcp"]["secretKey"], json!("rk"));
    let stcp_x = find_by_name(&rt.proxies, "stcp-x");
    assert_eq!(stcp_x["config"]["stcp"]["secretKey"], json!("stcp-sk"));
    assert_eq!(stcp_x["allowUsers"], json!(["a", "b"]));

    // Direct store getters: 404 vs 200-with-code-404 vs 500
    let srv_cases = spawn_mock(|req| match req.path.as_str() {
        "/api/store/proxies" => MockResponse::with_status(404, json!({})),
        _ => MockResponse::json(json!({})),
    })
    .await;
    let r404 = get_store_proxies_http_with_client(&client, &make_conn("frpc", &srv_cases.endpoint)).await.unwrap();
    assert!(!r404.enabled && r404.proxies.is_empty());

    let srv_env404 = spawn_mock(|_| MockResponse::json(json!({ "code": 404, "msg": "store disabled" }))).await;
    let c_env = make_conn("frpc", &srv_env404.endpoint);
    let r_env = get_store_proxies_http_with_client(&client, &c_env).await.unwrap();
    assert!(!r_env.enabled, "HTTP 200 with {code:404} envelope treated as 404");
    let r_env_v = get_store_visitors_http_with_client(&client, &c_env).await.unwrap();
    assert!(!r_env_v.enabled);

    let srv_500 = spawn_mock(|_| MockResponse::with_status(500, json!({ "error": "boom" }))).await;
    let c500 = make_conn("frpc", &srv_500.endpoint);
    let e = get_store_proxies_http_with_client(&client, &c500).await.unwrap_err();
    assert_eq!(e.status, 500);
    let ev = get_store_visitors_http_with_client(&client, &c500).await.unwrap_err();
    assert_eq!(ev.status, 500);

    // collect_frpc_http swallows store 500 into store=false
    let srv_col500 = spawn_mock(|req| match req.path.as_str() {
        "/api/status" => MockResponse::json(json!([])),
        "/api/store/proxies" => MockResponse::with_status(500, json!({})),
        _ => MockResponse::with_status(404, json!({})),
    })
    .await;
    let rt500 = collect_frpc_http_with_client(&client, &make_conn("frpc", &srv_col500.endpoint)).await.unwrap();
    assert!(!rt500.capabilities.store && rt500.store_proxies.is_empty());
}

// ---------------------------------------------------------------------------
// Store CRUD tests (stateful mock)
// ---------------------------------------------------------------------------

async fn spawn_stateful_frpc_mock(
    store_enabled: bool,
) -> (MockServer, Arc<Mutex<HashMap<String, Value>>>, Arc<Mutex<HashMap<String, Value>>>) {
    let store: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let visitors: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let store_c = Arc::clone(&store);
    let visitors_c = Arc::clone(&visitors);

    let srv = spawn_mock(move |req| {
        if req.path == "/api/status" {
            let mut grouped: Map<String, Value> = Map::new();
            for p in store_c.lock().unwrap().values() {
                let t = p["type"].as_str().unwrap_or("tcp");
                let sub = p.get(t).cloned().unwrap_or_else(|| json!({}));
                let local_ip = sub["localIP"].as_str().unwrap_or("127.0.0.1");
                let local_port = sub["localPort"].as_f64().unwrap_or(0.0);
                let item = json!({
                    "name": p["name"], "type": t, "status": "running",
                    "local_addr": format!("{local_ip}:{local_port}"), "remote_addr": ""
                });
                grouped.entry(t.to_string()).or_insert_with(|| json!([]));
                grouped.get_mut(t).unwrap().as_array_mut().unwrap().push(item);
            }
            return MockResponse::json(Value::Object(grouped));
        }
        if req.path == "/api/config" {
            return MockResponse::text("serverAddr = \"127.0.0.1\"\n");
        }
        if req.path == "/api/store/proxies" {
            if !store_enabled {
                return MockResponse::with_status(404, json!({ "code": 404, "msg": "store disabled" }));
            }
            if req.method == "GET" {
                let vals: Vec<Value> = store_c.lock().unwrap().values().cloned().collect();
                return MockResponse::json(json!({ "proxies": vals }));
            }
            if req.method == "POST" {
                let body: Value = serde_json::from_str(&req.body).unwrap_or(json!({}));
                let name = body["name"].as_str().unwrap_or("").to_string();
                if name.is_empty() || store_c.lock().unwrap().contains_key(&name) {
                    return MockResponse::with_status(409, json!({ "error": "proxy exists or invalid" }));
                }
                store_c.lock().unwrap().insert(name, body.clone());
                return MockResponse::json(body);
            }
        }
        if let Some(raw_name) = req.path.strip_prefix("/api/store/proxies/") {
            if !store_enabled {
                return MockResponse::with_status(404, json!({ "code": 404 }));
            }
            if req.method == "PUT" {
                let body: Value = serde_json::from_str(&req.body).unwrap_or(json!({}));
                if body["name"].as_str() != Some(raw_name) {
                    return MockResponse::with_status(400, json!({ "error": "name mismatch" }));
                }
                if !store_c.lock().unwrap().contains_key(raw_name) {
                    return MockResponse::with_status(404, json!({ "error": "not found" }));
                }
                store_c.lock().unwrap().insert(raw_name.to_string(), body.clone());
                return MockResponse::json(body);
            }
            if req.method == "DELETE" {
                if store_c.lock().unwrap().remove(raw_name).is_none() {
                    return MockResponse::with_status(404, json!({ "error": "not found" }));
                }
                return MockResponse::json(json!({}));
            }
        }
        if req.path == "/api/store/visitors" {
            if !store_enabled {
                return MockResponse::with_status(404, json!({ "code": 404, "msg": "store disabled" }));
            }
            if req.method == "GET" {
                let vals: Vec<Value> = visitors_c.lock().unwrap().values().cloned().collect();
                return MockResponse::json(json!({ "visitors": vals }));
            }
            if req.method == "POST" {
                let body: Value = serde_json::from_str(&req.body).unwrap_or(json!({}));
                let name = body["name"].as_str().unwrap_or("").to_string();
                visitors_c.lock().unwrap().insert(name, body.clone());
                return MockResponse::json(body);
            }
        }
        if let Some(raw_name) = req.path.strip_prefix("/api/store/visitors/") {
            if req.method == "PUT" {
                let body: Value = serde_json::from_str(&req.body).unwrap_or(json!({}));
                if body["name"].as_str() != Some(raw_name) {
                    return MockResponse::with_status(400, json!({ "error": "name mismatch" }));
                }
                if !visitors_c.lock().unwrap().contains_key(raw_name) {
                    return MockResponse::with_status(404, json!({ "error": "not found" }));
                }
                visitors_c.lock().unwrap().insert(raw_name.to_string(), body.clone());
                return MockResponse::json(body);
            }
            if req.method == "DELETE" {
                visitors_c.lock().unwrap().remove(raw_name);
                return MockResponse::json(json!({}));
            }
        }
        MockResponse::with_status(404, json!({}))
    })
    .await;
    (srv, store, visitors)
}

#[tokio::test]
async fn store_proxy_crud_lifecycle_partial_merge_and_404() {
    let (srv, store, _visitors) = spawn_stateful_frpc_mock(true).await;
    let client = FrpHttpClient::new().unwrap();
    let conn = make_conn("frpc", &srv.endpoint);

    let created = create_store_proxy_http(
        &conn,
        &json!({ "name": "stcp-ssh-sec", "type": "stcp", "stcp": { "localIP": "127.0.0.1", "localPort": 22, "secretKey": "sk-sec", "allowUsers": ["ops"] } }),
    )
    .await
    .unwrap();
    assert_eq!(created["type"], json!("stcp"));
    assert_eq!(created["stcp"]["secretKey"], json!("sk-sec"));
    assert!(created.get("tcp").is_none());

    // Conflict on duplicate create -> status 409 preserved for service mapStoreError
    let dup_err = create_store_proxy_http_with_client(
        &client,
        &conn,
        &json!({ "name": "stcp-ssh-sec", "type": "tcp", "tcp": { "localPort": 80 } }),
    )
    .await
    .unwrap_err();
    assert_eq!(dup_err.status, 409);

    // Type switch stcp -> sudp removes stale stcp block
    let switched = update_store_proxy_http(
        &conn,
        "stcp-ssh-sec",
        &json!({
            "name": "stcp-ssh-sec", "type": "sudp",
            "stcp": { "secretKey": "stale" },
            "sudp": { "localIP": "127.0.0.1", "localPort": 53, "secretKey": "sudp-key" }
        }),
    )
    .await
    .unwrap();
    assert!(switched.get("stcp").is_none());
    assert_eq!(switched["sudp"]["secretKey"], json!("sudp-key"));
    let stored = store.lock().unwrap().get("stcp-ssh-sec").unwrap().clone();
    assert!(stored.get("stcp").is_none(), "stored object must not keep stale stcp");

    // Create TCP and do partial update (top-level localPort/type missing -> fetch base from store)
    create_store_proxy_http_with_client(
        &client,
        &conn,
        &json!({ "name": "web-p", "type": "tcp", "tcp": { "localIP": "127.0.0.1", "localPort": 3306, "remotePort": 23306 } }),
    )
    .await
    .unwrap();

    let updated = update_store_proxy_http_with_client(
        &client,
        &conn,
        "web-p",
        &json!({ "tcp": { "remotePort": 23307 } }),
    )
    .await
    .unwrap();
    assert_eq!(updated["type"], json!("tcp"));
    assert_eq!(updated["tcp"]["localPort"], json!(3306), "partial update keeps base localPort");
    assert_eq!(updated["tcp"]["remotePort"], json!(23307));
    assert!(srv.paths().iter().any(|p| p == "/api/store/proxies"), "base fetched from store list");

    // URL encoding of special name
    let special = "a b/c%中";
    let enc = encode_expected(special);
    update_store_proxy_http_with_client(
        &client,
        &conn,
        special,
        &json!({ "name": special, "type": "tcp", "localPort": 8080 }),
    )
    .await
    .ok(); // mock returns 404 since `special` not in store (fetched base -> None), verify error status below
    let err_missing = update_store_proxy_http_with_client(
        &client,
        &conn,
        special,
        &json!({ "name": special, "type": "tcp", "localPort": 8080 }),
    )
    .await
    .unwrap_err();
    assert_eq!(err_missing.status, 404);
    let encoded_target = format!("/api/store/proxies/{enc}");
    assert!(srv.requests.lock().unwrap().iter().any(|r| r.method == "PUT" && r.target == encoded_target), "expected PUT {encoded_target}, got {:?}", srv.paths());

    delete_store_proxy_http_with_client(&client, &conn, special).await.unwrap_err(); // mock 404 for missing
    let del_err_404 = delete_store_proxy_http_with_client(&client, &conn, special).await.unwrap_err();
    assert_eq!(del_err_404.status, 404);

    // Empty name local validation
    assert_eq!(update_store_proxy_http_with_client(&client, &conn, "", &json!({})).await.unwrap_err().status, 400);
    assert_eq!(update_store_proxy_http_with_client(&client, &conn, "", &json!({})).await.unwrap_err().message, "代理名称不能为空");
    assert_eq!(delete_store_proxy_http_with_client(&client, &conn, "").await.unwrap_err().message, "代理名称不能为空");

    // Delete existing
    delete_store_proxy_http_with_client(&client, &conn, "web-p").await.unwrap();
    assert!(!store.lock().unwrap().contains_key("web-p"));

    // Local validation rejects missing localPort without sending POST
    let before_posts = srv.requests.lock().unwrap().iter().filter(|r| r.method == "POST").count();
    let v_err = create_store_proxy_http_with_client(&client, &conn, &json!({ "name": "bad", "type": "tcp" })).await.unwrap_err();
    assert_eq!(v_err.status, 400);
    let after_posts = srv.requests.lock().unwrap().iter().filter(|r| r.method == "POST").count();
    assert_eq!(before_posts, after_posts, "invalid body never sent to frpc");

    // collect_frpc_http merges Store proxies from this live state
    let rt = collect_frpc_http_with_client(&client, &conn).await.unwrap();
    assert!(rt.capabilities.store);
    let st = find_by_name(&rt.proxies, "stcp-ssh-sec");
    assert_eq!(st["source"], json!("store"));
}

fn encode_expected(s: &str) -> String {
    use percent_encoding::{utf8_percent_encode, AsciiSet, CONTROLS};
    const SET: &AsciiSet = &CONTROLS
        .add(b' ').add(b'"').add(b'#').add(b'$').add(b'%').add(b'&').add(b'+').add(b',').add(b'/')
        .add(b':').add(b';').add(b'<').add(b'=').add(b'>').add(b'?').add(b'@').add(b'[').add(b'\\')
        .add(b']').add(b'^').add(b'`').add(b'{').add(b'|').add(b'}');
    utf8_percent_encode(s, SET).to_string()
}

#[tokio::test]
async fn store_visitor_crud_partial_merge_and_local_validation() {
    let (srv, _store, visitors) = spawn_stateful_frpc_mock(true).await;
    let client = FrpHttpClient::new().unwrap();
    let conn = make_conn("frpc", &srv.endpoint);

    let created = create_store_visitor_http_with_client(
        &client,
        &conn,
        &json!({
            "name": "visit-xtcp-1", "type": "xtcp",
            "xtcp": { "serverName": "remote-xtcp", "secretKey": "xkey", "bindAddr": "127.0.0.1", "bindPort": 13390, "protocol": "quic" }
        }),
    )
    .await
    .unwrap();
    assert_eq!(created["xtcp"]["serverName"], json!("remote-xtcp"));

    // Invalid protocol rejected locally (400) without sending POST
    let before_posts = srv.requests.lock().unwrap().iter().filter(|r| r.method == "POST").count();
    let bad = create_store_visitor_http_with_client(
        &client,
        &conn,
        &json!({ "name": "bad-v", "type": "xtcp", "xtcp": { "serverName": "s", "bindPort": 1234, "protocol": "tcp" } }),
    )
    .await
    .unwrap_err();
    assert_eq!(bad.status, 400);
    let after_posts = srv.requests.lock().unwrap().iter().filter(|r| r.method == "POST").count();
    assert_eq!(before_posts, after_posts);

    // Partial update preserves serverName and secretKey from base
    let updated = update_store_visitor_http_with_client(
        &client,
        &conn,
        "visit-xtcp-1",
        &json!({ "xtcp": { "bindPort": 23390 } }),
    )
    .await
    .unwrap();
    assert_eq!(updated["xtcp"]["serverName"], json!("remote-xtcp"), "partial Visitor PUT keeps base serverName");
    assert_eq!(updated["xtcp"]["secretKey"], json!("xkey"), "partial Visitor PUT keeps base secretKey");
    assert_eq!(updated["xtcp"]["bindPort"], json!(23390));
    assert_eq!(updated["type"], json!("xtcp"), "fallbackType/type resolved from base");
    assert_eq!(visitors.lock().unwrap().get("visit-xtcp-1").unwrap()["xtcp"]["bindPort"], json!(23390));

    // list + collect merge
    let list = get_store_visitors_http_with_client(&client, &conn).await.unwrap();
    assert!(list.enabled && list.visitors.len() == 1);
    let rt = collect_frpc_http_with_client(&client, &conn).await.unwrap();
    assert_eq!(rt.capabilities.store_visitor, Some(true));
    assert!(has_by_name(&rt.visitors, "visit-xtcp-1"));

    // update non-existent -> upstream 404 -> err.status == 404
    let e404 = update_store_visitor_http_with_client(&client, &conn, "nope", &json!({ "bindPort": 1 })).await.unwrap_err();
    assert_eq!(e404.status, 404);

    // Empty name checks
    assert_eq!(update_store_visitor_http_with_client(&client, &conn, "", &json!({})).await.unwrap_err().message, "Visitor 名称不能为空");
    assert_eq!(delete_store_visitor_http_with_client(&client, &conn, "").await.unwrap_err().message, "Visitor 名称不能为空");

    // delete
    delete_store_visitor_http_with_client(&client, &conn, "visit-xtcp-1").await.unwrap();
    assert!(!visitors.lock().unwrap().contains_key("visit-xtcp-1"));

    // Store disabled on server -> getStoreVisitors 404 -> enabled false
    let (srv_off, _, _) = spawn_stateful_frpc_mock(false).await;
    let off_list = get_store_visitors_http_with_client(&client, &make_conn("frpc", &srv_off.endpoint)).await.unwrap();
    assert!(!off_list.enabled && off_list.visitors.is_empty());
}

// ---------------------------------------------------------------------------
// Config / reload / stop / read variants
// ---------------------------------------------------------------------------

#[tokio::test]
async fn config_read_variants_write_text_and_actions() {
    let stored_cfg = Arc::new(Mutex::new(String::from("serverAddr = \"127.0.0.1\"\n[transport]\npoolCount = 3\n")));
    let stored_c = Arc::clone(&stored_cfg);
    let reload_count = Arc::new(AtomicUsize::new(0));
    let reload_c = Arc::clone(&reload_count);

    let srv = spawn_mock(move |req| match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/api/config") => MockResponse::text(&stored_c.lock().unwrap()),
        ("PUT", "/api/config") => {
            *stored_c.lock().unwrap() = req.body.clone();
            MockResponse::json(json!({}))
        }
        ("GET", "/api/reload") => {
            reload_c.fetch_add(1, Ordering::SeqCst);
            MockResponse::legacy(json!(""))
        }
        ("POST", "/api/stop") => MockResponse::json(json!({})),
        _ => MockResponse::with_status(404, json!({})),
    })
    .await;

    let client = FrpHttpClient::new().unwrap();
    let conn = make_conn("frpc", &srv.endpoint);

    let txt = read_config_http_with_client(&client, &conn).await.unwrap();
    assert!(txt.contains("poolCount = 3"));
    assert_eq!(read_config_http(&conn).await.unwrap(), txt);

    let new_cfg = txt.replace("poolCount = 3", "poolCount = 9");
    write_config_http_with_client(&client, &conn, &new_cfg).await.unwrap();
    assert_eq!(&*stored_cfg.lock().unwrap(), &new_cfg, "raw TOML string body written verbatim");
    let put_req = srv.requests.lock().unwrap().iter().rev().find(|r| r.method == "PUT").unwrap().clone();
    assert!(put_req.header("content-type").starts_with("text/plain"), "content-type is text/plain: {}", put_req.header("content-type"));
    assert!(!put_req.body.starts_with('"'), "body must not be JSON-quoted");

    let r1 = reload_frpc_http_with_client(&client, &conn, true).await.unwrap();
    assert_eq!(r1, json!(""), "legacy {code:200,msg:''} envelope unwraps to ''");
    reload_frpc_http(&conn, false).await.unwrap();
    assert_eq!(reload_count.load(Ordering::SeqCst), 2);
    let paths = srv.paths();
    assert!(paths.iter().any(|p| p == "/api/reload?strictConfig=true"));
    assert!(paths.iter().any(|p| p == "/api/reload?strictConfig=false"));

    let st = stop_frpc_http_with_client(&client, &conn).await.unwrap();
    assert_eq!(st, json!({}));
    stop_frpc_http(&conn).await.unwrap();
    assert!(srv.requests.lock().unwrap().iter().any(|r| r.method == "POST" && r.path == "/api/stop"));

    // Test readConfigHttp shape variants (readConfigHttp calls fixed /api/config)
    for (body, ct, expected) in [
        (r#"{"content":"abc"}"#, "application/json", "abc".to_string()),
        (r#"{"config":"def"}"#, "application/json", "def".to_string()),
        (r#"{"data":"ghi"}"#, "application/json", "ghi".to_string()),
        (r#"{"data":{"content":"jkl"}}"#, "application/json", "jkl".to_string()),
        (r#"{"a":1}"#, "application/json", "{\n  \"a\": 1\n}".to_string()),
        (r#"{"code":200,"msg":"mno"}"#, "application/json", "mno".to_string()),
        ("", "text/plain", String::new()),
        ("null", "application/json", String::new()),
        ("123", "application/json", "123".to_string()),
    ] {
        let b = body.to_string();
        let ct_s = ct.to_string();
        let s = spawn_mock(move |_| MockResponse {
            status: 200,
            content_type: ct_s.clone(),
            body: b.clone(),
            delay_ms: 0,
        })
        .await;
        let got = read_config_http_with_client(&client, &make_conn("frpc", &s.endpoint)).await.unwrap();
        assert_eq!(got, expected, "for body {body}");
    }
}

// ---------------------------------------------------------------------------
// testNodeHttp
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_node_http_frps_and_frpc_success_and_previews() {
    let srv = spawn_mock(|req| match req.path.as_str() {
        "/api/serverinfo" => MockResponse::json(json!({
            "version": "0.61.0", "bind_port": 7000, "vhost_http_port": 8080, "cur_conns": 42,
            "client_counts": 3, "proxy_type_count": { "tcp": 2 }
        })),
        "/api/status" => MockResponse::json(json!({
            "tcp": [{ "name": "a" }, { "name": "b" }], "stcp": [{ "name": "c" }], "meta": "not-array"
        })),
        "/api/store/proxies" => MockResponse::json(json!({ "proxies": [] })),
        "/api/store/visitors" => MockResponse::json(json!({ "visitors": [] })),
        _ => MockResponse::with_status(404, json!({})),
    })
    .await;
    let client = FrpHttpClient::new().unwrap();

    let frps_conn = make_conn("frps", &srv.endpoint);
    let t_frps = test_node_http_with_client(&client, &frps_conn).await;
    assert!(t_frps.ok);
    assert_eq!(t_frps.version, "0.61.0");
    assert_eq!(t_frps.message, "连接成功");
    assert!(t_frps.latency_ms.unwrap_or(0) >= 1);
    assert_eq!(t_frps.capabilities["store"], json!(false));
    assert_eq!(t_frps.capabilities["clearOffline"], json!(true));
    let prev = t_frps.server_info_preview.as_ref().unwrap();
    let prev_obj = prev.as_object().unwrap();
    let mut keys: Vec<&str> = prev_obj.keys().map(|s| s.as_str()).collect();
    keys.sort();
    assert_eq!(keys, vec!["bindPort", "clientCounts", "curConns", "proxyTypeCount", "version", "vhostHTTPPort"]);
    assert_eq!(prev["bindPort"], json!(7000));
    assert_eq!(prev["vhostHTTPPort"], json!(8080));

    let frpc_conn = make_conn("frpc", &srv.endpoint);
    let t_frpc = test_node_http(&frpc_conn).await;
    assert!(t_frpc.ok);
    assert_eq!(t_frpc.message, "连接成功（Store 与 Store Visitor 已开启）");
    assert_eq!(t_frpc.capabilities["store"], json!(true));
    assert_eq!(t_frpc.capabilities["storeVisitor"], json!(true));
    let pv = t_frpc.server_info_preview.as_ref().unwrap();
    assert_eq!(pv["proxyCount"], json!(3));
    assert_eq!(pv["storeEnabled"], json!(true));
    assert_eq!(pv["storeVisitorEnabled"], json!(true));
    assert_eq!(pv["proxyTypes"], json!(["tcp", "stcp", "meta"]));
}

#[tokio::test]
async fn test_node_http_frpc_store_messages_and_failures() {
    // store true, visitor store false
    let srv1 = spawn_mock(|req| match req.path.as_str() {
        "/api/status" => MockResponse::json(json!([{ "name": "a" }, { "name": "b" }])),
        "/api/store/proxies" => MockResponse::json(json!({ "proxies": [] })),
        "/api/store/visitors" => MockResponse::with_status(404, json!({})),
        _ => MockResponse::with_status(404, json!({})),
    })
    .await;
    let client = FrpHttpClient::new().unwrap();
    let c1 = make_conn("frpc", &srv1.endpoint);
    let t1 = test_node_http_with_client(&client, &c1).await;
    assert!(t1.ok);
    assert_eq!(t1.message, "连接成功（Store 已开启，Visitor Store 接口不可用，可改用 TOML 配置 Visitor）");
    assert_eq!(t1.capabilities["store"], json!(true));
    assert_eq!(t1.capabilities["storeVisitor"], json!(false));
    assert_eq!(t1.server_info_preview.as_ref().unwrap()["proxyCount"], json!(2));

    // store false
    let srv2 = spawn_mock(|req| match req.path.as_str() {
        "/api/status" => MockResponse::json(json!([])),
        _ => MockResponse::with_status(404, json!({})),
    })
    .await;
    let c2 = make_conn("frpc", &srv2.endpoint);
    let t2 = test_node_http_with_client(&client, &c2).await;
    assert!(t2.ok && t2.message == "连接成功");
    assert_eq!(t2.capabilities["store"], json!(false));
    assert_eq!(t2.capabilities["storeVisitor"], json!(false));

    // bad auth 401 -> ok false, latencyMs null, capabilities {}
    let srv_auth = spawn_mock(|req| {
        if req.header("authorization") != basic_header("admin", "right") {
            return MockResponse::with_status(401, json!({ "code": 401, "msg": "unauthorized" }));
        }
        MockResponse::json(json!({}))
    })
    .await;
    let mut ca = make_conn("frpc", &srv_auth.endpoint);
    ca.username = "admin".to_string();
    ca.password = "wrong".to_string();
    let ta = test_node_http_with_client(&client, &ca).await;
    assert!(!ta.ok);
    assert!(ta.latency_ms.is_none());
    assert_eq!(ta.version, "");
    assert_eq!(ta.capabilities, json!({}));
    assert!(ta.message.contains("认证失败") || ta.message.contains("401"), "{}", ta.message);
    assert!(ta.server_info_preview.is_none());
    let j = serde_json::to_value(&ta).unwrap();
    assert!(j.get("latencyMs") == Some(&Value::Null), "latencyMs serialized as null");
    assert!(j.get("serverInfoPreview").is_none(), "no serverInfoPreview on error");

    // SSRF blocked
    let cssrf = make_conn("frpc", "http://169.254.169.254/latest");
    let ts = test_node_http_with_client(&client, &cssrf).await;
    assert!(!ts.ok && ts.message.contains("云元数据"));
    let cftp = make_conn("frpc", "ftp://127.0.0.1:21");
    let tf = test_node_http_with_client(&client, &cftp).await;
    assert!(!tf.ok && tf.message.contains("http/https"));

    // Unreachable endpoint -> ok false with connection error message
    let cun = make_conn("frpc", "http://127.0.0.1:1");
    let tu = test_node_http(&cun).await;
    assert!(!tu.ok && !tu.message.is_empty());
}

// ---------------------------------------------------------------------------
// Self-signed HTTPS (Bun child process + tests/fixtures/selfsigned-pfx.ts PFX)
// ---------------------------------------------------------------------------

const BUN_HTTPS_SCRIPT: &str = r#"
import https from 'node:https';
import fs from 'node:fs';
const mod = await import(process.env.PFX_MODULE_URL);
const expectedAuth = process.env.EXPECTED_AUTH || '';
const server = https.createServer(
  { pfx: Buffer.from(mod.TEST_PFX_BASE64, 'base64'), passphrase: mod.TEST_PFX_PASSPHRASE },
  (req, res) => {
    if (expectedAuth && (req.headers.authorization || '') !== expectedAuth) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 401, msg: 'unauthorized' }));
      return;
    }
    const send = (v, code = 200) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(v));
    };
    const u = (req.url || '').split('?')[0];
    if (u === '/api/serverinfo') return send({ version: '0.61.0', bindPort: 7000, proxyTypeCount: { tcp: 1 } });
    if (u === '/api/clients') return send([]);
    if (u === '/api/status') return send({ tcp: [{ name: 'https-p', type: 'tcp', status: 'running', local_addr: '127.0.0.1:80', remote_addr: ':9000' }] });
    if (u === '/api/store/proxies') return send({ proxies: [{ name: 'store-https', type: 'tcp', tcp: { localIP: '127.0.0.1', localPort: 8081, remotePort: 19001 } }] });
    if (u === '/api/store/visitors') return send({ visitors: [{ name: 'v-https', type: 'stcp', stcp: { serverName: 's', bindPort: 13389 } }] });
    if (u === '/api/config') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('serverAddr = "127.0.0.1"\n');
      return;
    }
    return send({ code: 404, msg: 'not found' }, 404);
  }
);
server.listen(0, '127.0.0.1', () => {
  fs.writeFileSync(process.env.PORT_FILE, String(server.address().port));
});
"#;

struct HttpsChildGuard {
    child: Child,
    port_file: PathBuf,
}

impl Drop for HttpsChildGuard {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_file(&self.port_file);
    }
}

async fn spawn_self_signed_https(expected_auth: &str) -> (HttpsChildGuard, String) {
    let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/fixtures/selfsigned-pfx.ts");
    let canonical = fixture.canonicalize().expect("selfsigned-pfx.ts fixture exists");
    let mut s = canonical.to_string_lossy().replace('\\', "/");
    if let Some(rest) = s.strip_prefix("//?/") {
        s = rest.to_string();
    }
    let module_url = format!("file:///{s}");

    static SEQ: AtomicUsize = AtomicUsize::new(0);
    let seq = SEQ.fetch_add(1, Ordering::SeqCst);
    let port_file = std::env::temp_dir().join(format!(
        "frp-adapter-pfx-{}-{seq}.txt",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&port_file);

    let child = Command::new("bun")
        .args(["-e", BUN_HTTPS_SCRIPT])
        .env("PFX_MODULE_URL", &module_url)
        .env("PORT_FILE", &port_file)
        .env("EXPECTED_AUTH", expected_auth)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn bun https helper (bun must be on PATH)");

    let mut guard = HttpsChildGuard { child, port_file: port_file.clone() };
    let mut port: Option<u16> = None;
    for _ in 0..200 {
        if let Ok(txt) = std::fs::read_to_string(&port_file) {
            if let Ok(p) = txt.trim().parse::<u16>() {
                port = Some(p);
                break;
            }
        }
        if let Ok(Some(status)) = guard.child.try_wait() {
            panic!("bun https helper exited early: {status}");
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let port = port.expect("timed out waiting for self-signed https port file");
    let endpoint = format!("https://127.0.0.1:{port}");
    (guard, endpoint)
}

#[tokio::test]
async fn self_signed_https_tls_skip_verify_behavior() {
    let expected = basic_header("admin", "tls-pass");
    let (_guard, endpoint) = spawn_self_signed_https(&expected).await;
    let client = FrpHttpClient::new().unwrap();

    // 1. tls_skip_verify = true -> succeeds, incl. Basic auth + store capabilities
    let mut ok_conn = make_conn("frpc", &endpoint);
    ok_conn.username = "admin".to_string();
    ok_conn.password = "tls-pass".to_string();
    ok_conn.tls_skip_verify = true;

    let t_ok = test_node_http_with_client(&client, &ok_conn).await;
    assert!(t_ok.ok, "self-signed skip verify should succeed: {}", t_ok.message);
    assert_eq!(t_ok.capabilities["store"], json!(true));
    assert_eq!(t_ok.capabilities["storeVisitor"], json!(true));

    let rt_ok = collect_frpc_http_with_client(&client, &ok_conn).await.unwrap();
    assert!(has_by_name(&rt_ok.proxies, "store-https"));
    assert!(has_by_name(&rt_ok.visitors, "v-https"));

    // frps kind over same HTTPS server
    let mut frps_tls = make_conn("frps", &endpoint);
    frps_tls.username = "admin".to_string();
    frps_tls.password = "tls-pass".to_string();
    frps_tls.tls_skip_verify = true;
    let t_frps_tls = test_node_http_with_client(&client, &frps_tls).await;
    assert!(t_frps_tls.ok && t_frps_tls.version == "0.61.0");
    let rt_frps_tls = collect_frps_http_with_client(&client, &frps_tls).await.unwrap();
    assert_eq!(rt_frps_tls.version, "0.61.0");

    // 2. tls_skip_verify = false -> rejects self-signed certificate
    let mut strict_conn = ok_conn.clone();
    strict_conn.tls_skip_verify = false;
    let t_strict = test_node_http_with_client(&client, &strict_conn).await;
    assert!(!t_strict.ok, "strict TLS must reject self-signed certificate");
    assert!(!t_strict.message.is_empty());
    let err_col = collect_frpc_http_with_client(&client, &strict_conn).await.unwrap_err();
    assert!(!err_col.message.is_empty());

    // 3. skip verify true but wrong password -> auth failure surfaced
    let mut bad_pw = ok_conn.clone();
    bad_pw.password = "wrong".to_string();
    let t_auth = test_node_http_with_client(&client, &bad_pw).await;
    assert!(!t_auth.ok && t_auth.message.contains("认证失败"));
}
