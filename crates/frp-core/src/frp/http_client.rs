use crate::error::{CoreError, CoreResult};
use crate::jsutil::{js_string, to_number};
use base64::Engine as _;
use reqwest::redirect::Policy as RedirectPolicy;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use url::Url;

fn blocked_hosts() -> HashSet<&'static str> {
    HashSet::from([
        "169.254.169.254",
        "metadata.google.internal",
        "metadata",
        "[::ffff:169.254.169.254]",
        "::ffff:169.254.169.254",
        "fd00:ec2::254",
    ])
}

pub fn assert_safe_endpoint(endpoint: &str) -> CoreResult<Url> {
    if endpoint.is_empty() {
        return Err(CoreError::bad_request("管理地址不能为空"));
    }
    let trimmed = endpoint.trim();
    let url = Url::parse(trimmed).map_err(|_| CoreError::bad_request("管理地址格式不正确"))?;
    let scheme = url.scheme();
    if scheme != "http" && scheme != "https" {
        return Err(CoreError::bad_request("仅支持 http/https 协议的管理地址"));
    }
    let raw_host = url.host_str().unwrap_or("").to_lowercase();
    let stripped = raw_host.trim_start_matches('[').trim_end_matches(']').to_string();
    let blocked = blocked_hosts();
    if blocked.contains(raw_host.as_str()) || blocked.contains(stripped.as_str()) {
        return Err(CoreError::bad_request("禁止访问云元数据地址（SSRF 防护）"));
    }
    Ok(url)
}

pub fn normalize_base_url(endpoint: &str) -> CoreResult<String> {
    assert_safe_endpoint(endpoint)?;
    Ok(endpoint.trim().trim_end_matches('/').to_string())
}

pub fn pick<'a>(obj: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    let obj = obj.as_object()?;
    for k in keys {
        if let Some(v) = obj.get(*k) {
            if !v.is_null() {
                return Some(v);
            }
        }
    }
    None
}

pub fn pick_string(obj: &Value, keys: &[&str]) -> Option<String> {
    pick(obj, keys).map(js_string)
}

pub fn to_num(value: Option<&Value>, fallback: f64) -> f64 {
    to_number(value, fallback)
}

pub fn parse_frp_response_text(text: &str) -> CoreResult<Value> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(Value::String(String::new()));
    }
    let parsed: Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(_) => return Ok(Value::String(text.to_string())),
    };
    if let Some(obj) = parsed.as_object() {
        if let Some(code_num) = obj.get("code").and_then(|v| v.as_f64()) {
            let code_str = js_string(obj.get("code").unwrap());
            if obj.contains_key("msg") {
                let msg_val = obj.get("msg").cloned().unwrap_or(Value::Null);
                if code_num != 200.0 {
                    let detail = match &msg_val {
                        Value::String(s) => s.clone(),
                        other => serde_json::to_string(other).unwrap_or_default(),
                    };
                    let detail = if detail.is_empty() {
                        "未知错误".to_string()
                    } else {
                        detail
                    };
                    let status = if code_num >= 400.0 && code_num < 600.0 {
                        code_num as u16
                    } else {
                        400
                    };
                    return Err(CoreError::new(
                        status,
                        format!("FRP 接口返回错误（code={code_str}）：{detail}"),
                    ));
                }
                return match msg_val {
                    Value::String(ref m) => {
                        let mt = m.trim();
                        if mt.starts_with('{') || mt.starts_with('[') {
                            match serde_json::from_str::<Value>(m) {
                                Ok(inner) => Ok(inner),
                                Err(_) => Ok(Value::String(m.clone())),
                            }
                        } else if mt.is_empty() {
                            Ok(Value::String(String::new()))
                        } else {
                            Ok(Value::String(m.clone()))
                        }
                    }
                    other => Ok(other),
                };
            }
            if code_num != 200.0 {
                let detail = match obj.get("message").filter(|v| crate::jsutil::js_truthy(v)) {
                    Some(v) => js_string(v),
                    None => match obj.get("error").filter(|v| crate::jsutil::js_truthy(v)) {
                        Some(v) => js_string(v),
                        None => serde_json::to_string(&parsed).unwrap_or_default(),
                    },
                };
                let status = if code_num >= 400.0 && code_num < 600.0 {
                    code_num as u16
                } else {
                    400
                };
                return Err(CoreError::new(
                    status,
                    format!("FRP 接口返回错误（code={code_str}）：{detail}"),
                ));
            }
        }
    }
    Ok(parsed)
}

pub fn close_http_agents() {
    // reqwest clients own their pools; dropping cached instances is enough.
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FrpHttpTarget {
    pub endpoint: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub tls_skip_verify: bool,
    #[serde(default)]
    pub timeout_ms: Option<i64>,
}

impl FrpHttpTarget {
    pub fn from_conn(conn: &crate::db::NodeConnInput) -> Self {
        Self {
            endpoint: conn.endpoint.clone(),
            username: conn.username.clone(),
            password: conn.password.clone(),
            tls_skip_verify: conn.tls_skip_verify,
            timeout_ms: Some(conn.timeout_ms),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct FrpRequestOptions {
    pub method: Option<String>,
    pub body: Option<Value>,
    pub content_type: Option<String>,
    pub timeout_ms: Option<i64>,
    pub cancel: Option<CancellationToken>,
}

#[derive(Clone)]
pub struct FrpHttpClient {
    strict: reqwest::Client,
    insecure: reqwest::Client,
}

impl FrpHttpClient {
    pub fn new() -> CoreResult<Self> {
        let strict = reqwest::Client::builder()
            .no_proxy()
            .redirect(RedirectPolicy::none())
            .connect_timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| CoreError::internal(format!("HTTP 客户端初始化失败：{e}")))?;
        let insecure = reqwest::Client::builder()
            .no_proxy()
            .redirect(RedirectPolicy::none())
            .danger_accept_invalid_certs(true)
            .connect_timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| CoreError::internal(format!("HTTP 客户端初始化失败：{e}")))?;
        Ok(Self { strict, insecure })
    }

    pub async fn request(&self, target: &FrpHttpTarget, path: &str, options: &FrpRequestOptions) -> CoreResult<Value> {
        let base = normalize_base_url(&target.endpoint)?;
        let url = if path.starts_with("http://") || path.starts_with("https://") {
            path.to_string()
        } else if path.starts_with('/') {
            format!("{base}{path}")
        } else {
            format!("{base}/{path}")
        };
        assert_safe_endpoint(&url)?;

        let raw_timeout = options.timeout_ms.or(target.timeout_ms).unwrap_or(6000);
        let timeout_ms = raw_timeout.clamp(300, 30000) as u64;

        let method_str = options.method.as_deref().unwrap_or("GET").to_uppercase();
        let method = Method::from_bytes(method_str.as_bytes()).unwrap_or(Method::GET);

        let client = if target.tls_skip_verify { &self.insecure } else { &self.strict };
        let mut builder = client.request(method, &url).header("Accept", "application/json, text/plain;q=0.9, */*;q=0.8");

        if !target.username.is_empty() || !target.password.is_empty() {
            let basic = base64::engine::general_purpose::STANDARD
                .encode(format!("{}:{}", target.username, target.password).as_bytes());
            builder = builder.header("Authorization", format!("Basic {basic}"));
        }

        let mut explicit_content_type: Option<String> = options.content_type.clone();
        let mut body_bytes: Option<String> = None;
        if let Some(b) = &options.body {
            if !b.is_null() {
                match b {
                    Value::String(s)
                        if options
                            .content_type
                            .as_deref()
                            .map(|ct| ct.starts_with("text/plain"))
                            .unwrap_or(false) =>
                    {
                        body_bytes = Some(s.clone());
                    }
                    Value::String(s) if options.content_type.is_none() => {
                        body_bytes = Some(s.clone());
                        explicit_content_type = Some("text/plain; charset=utf-8".to_string());
                    }
                    other => {
                        if let Some(ct) = &options.content_type {
                            if let Value::String(s) = other {
                                body_bytes = Some(s.clone());
                            } else {
                                body_bytes = Some(serde_json::to_string(other).unwrap_or_default());
                            }
                            explicit_content_type = Some(ct.clone());
                        } else {
                            body_bytes = Some(serde_json::to_string(other).unwrap_or_default());
                            explicit_content_type = Some("application/json; charset=utf-8".to_string());
                        }
                    }
                }
            }
        }
        if let Some(ct) = &explicit_content_type {
            builder = builder.header("Content-Type", ct.clone());
        }
        if let Some(body) = body_bytes {
            builder = builder.body(body);
        }

        let exec = async {
            let resp = builder.send().await.map_err(|e| {
                if e.is_timeout() {
                    CoreError::new(500, format!("连接超时（{timeout_ms}ms）：{base}")).with_details(json!({"code":"ETIMEDOUT"}))
                } else {
                    CoreError::internal(format!("连接管理端失败：{e}"))
                }
            })?;
            let status = resp.status().as_u16();
            let text = resp.text().await.map_err(|e| CoreError::internal(format!("连接管理端失败：{e}")))?;
            if (300..400).contains(&status) {
                return Err(CoreError::new(status, format!("管理端返回重定向（HTTP {status}），已禁止跟随跳转")));
            }
            if status == 401 || status == 403 {
                return Err(CoreError::new(status, format!("管理端认证失败（HTTP {status}），请检查 webServer 用户名/密码")));
            }
            if !(200..300).contains(&status) {
                let snippet = {
                    let collapsed: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
                    let chars: Vec<char> = collapsed.chars().take(300).collect();
                    chars.into_iter().collect::<String>()
                };
                let suffix = if snippet.is_empty() { String::new() } else { format!("：{snippet}") };
                return Err(CoreError::new(status, format!("管理端接口 {path} 返回 HTTP {status}{suffix}")));
            }
            parse_frp_response_text(&text)
        };

        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(timeout_ms)) => {
                Err(CoreError::internal(format!("连接超时（{timeout_ms}ms）：{base}")))
            }
            _ = async {
                match &options.cancel {
                    Some(token) => token.cancelled().await,
                    None => std::future::pending::<()>().await,
                }
            } => {
                Err(CoreError::internal("请求已取消"))
            }
            res = exec => res,
        }
    }

    pub async fn get_json(&self, target: &FrpHttpTarget, path: &str) -> CoreResult<Value> {
        self.request(target, path, &FrpRequestOptions::default()).await
    }
}

impl Default for FrpHttpClient {
    fn default() -> Self {
        Self::new().expect("reqwest client builds")
    }
}

pub fn empty_map() -> Map<String, Value> {
    Map::new()
}
