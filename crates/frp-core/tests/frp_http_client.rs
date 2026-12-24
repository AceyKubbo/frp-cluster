use base64::Engine;
use frp_core::frp::http_client::*;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[test]
fn ssrf_and_base_url_rules() {
    assert!(assert_safe_endpoint("http://169.254.169.254/latest").is_err());
    assert!(assert_safe_endpoint("http://metadata.google.internal/").is_err());
    assert!(assert_safe_endpoint("http://metadata/foo").is_err());
    // WHATWG URL normalizes mapped IPv4-in-IPv6 to [::ffff:a9fe:a9fe], matching Node `new URL` behavior.
    assert!(assert_safe_endpoint("http://[fd00:ec2::254]/").is_err());
    assert!(assert_safe_endpoint("http://fd00:ec2::254/").is_err());
    assert!(assert_safe_endpoint("ftp://127.0.0.1:7500").is_err());
    assert!(assert_safe_endpoint("not a url").is_err());
    assert_eq!(normalize_base_url("http://127.0.0.1:7500///").unwrap(), "http://127.0.0.1:7500");
}

#[test]
fn response_envelope_parsing_matches_ts() {
    assert_eq!(parse_frp_response_text("").unwrap(), json!(""));
    assert_eq!(parse_frp_response_text("plain text").unwrap(), json!("plain text"));
    assert_eq!(parse_frp_response_text(r#"{"code":200,"msg":"{\"a\":1}"}"#).unwrap(), json!({"a":1}));
    assert_eq!(parse_frp_response_text(r#"{"code":200,"msg":"ok"}"#).unwrap(), json!("ok"));
    assert_eq!(parse_frp_response_text(r#"{"code":200,"msg":"  [1]  "}"#).unwrap(), json!([1]));
    assert_eq!(parse_frp_response_text(r#"[{"name":"x"}]"#).unwrap(), json!([{"name":"x"}]));

    let err = parse_frp_response_text(r#"{"code":404,"msg":"not found"}"#).unwrap_err();
    assert_eq!(err.status, 404);
    assert!(err.message.contains("code=404"));
    let err2 = parse_frp_response_text(r#"{"code":1001,"message":"bad"}"#).unwrap_err();
    assert_eq!(err2.status, 400);
}

async fn spawn_mock(handler: impl Fn(String) -> String + Send + 'static) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req_text = String::from_utf8_lossy(&buf[..n]).to_string();
                let out = handler(req_text);
                let _ = sock.write_all(out.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        }
    });
    format!("http://{addr}")
}

#[tokio::test]
async fn http_request_auth_redirect_non2xx_and_timeout() {
    let base = spawn_mock(|req| {
        if req.starts_with("GET /redirect ") {
            return "HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string();
        }
        if req.starts_with("GET /unauth ") {
            return "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string();
        }
        if req.starts_with("GET /slow ") {
            std::thread::sleep(std::time::Duration::from_millis(900));
        }
        let expected_auth = format!("Authorization: Basic {}", base64::engine::general_purpose::STANDARD.encode("admin:secret"));
        let auth_ok = req.to_lowercase().contains(&expected_auth.to_lowercase());
        let body = if auth_ok { r#"{"code":200,"msg":"ok"}"# } else { "no-auth" };
        format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
    })
    .await;

    let client = FrpHttpClient::new().unwrap();
    let target = FrpHttpTarget {
        endpoint: base.clone(),
        username: "admin".into(),
        password: "secret".into(),
        tls_skip_verify: false,
        timeout_ms: Some(600),
    };
    let v = client.get_json(&target, "/ok").await.unwrap();
    assert_eq!(v, json!("ok"));

    let redir = client.get_json(&target, "/redirect").await.unwrap_err();
    assert!(redir.message.contains("已禁止跟随跳转"));

    let unauth = client.get_json(&target, "/unauth").await.unwrap_err();
    assert_eq!(unauth.status, 401);
    assert!(unauth.message.contains("管理端认证失败"));

    let mut t2 = target.clone();
    t2.timeout_ms = Some(300);
    let to = client.get_json(&t2, "/slow").await.unwrap_err();
    assert!(to.message.contains("连接超时（300ms）"), "{to}");
}
