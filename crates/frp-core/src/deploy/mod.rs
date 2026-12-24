//! Pure Rust port of `server/frp/deploy.ts` and the `/nodes/deploy` routes in `server/app.ts`.
//!
//! Routes registered (`routes()`):
//! - `POST /nodes/deploy/plan`
//! - `POST /nodes/deploy`
//!
//! Public API (TS names in parentheses):
//! - `DEPLOY_DETECT_TIMEOUT_MS: u64` = 15000, `DEPLOY_EXEC_TIMEOUT_MS: u64` = 180000
//! - `resolve_ssh_deploy_params(raw: &Value) -> CoreResult<ResolvedSshDeployParams>` (`resolveSshDeployParams`)
//! - `build_deploy_config_toml(params: &Value) -> CoreResult<String>` (`buildDeployConfigToml`)
//! - `build_deploy_plan(params: &ResolvedSshDeployParams) -> CoreResult<Value>` (`buildDeployPlan`)
//! - `build_ssh_deploy_detect_command() -> String` (`buildSshDeployDetectCommand`)
//! - `build_ssh_deploy_install_command(opts: &Value) -> CoreResult<String>` (`buildSshDeployInstallCommand`)
//! - `execute_ssh_deploy(params: &ResolvedSshDeployParams, ssh: &SshConnectOptions, executor: &dyn SshExecutor, options: DeployRunOptions) -> SshDeployExecOutcome` (`executeSshDeploy`)
//! - `execute_ssh_deploy_with_core(core: &RuntimeCore, params: &ResolvedSshDeployParams, ssh: &SshConnectOptions, options: DeployRunOptions) -> SshDeployExecOutcome`
//! - `enrich_ssh_deploy_body(conn: &Connection, raw: &Value) -> CoreResult<Value>` (`enrichSshDeployBody` in `server/app.ts`)
//! - `DeployRunOptions { pub cancel: Option<CancellationToken> }` (default `None`).

use crate::api::{boxed_handler, ApiRequest, ApiResponse, HandlerFn, RequestContext};
use crate::db::rows::{default_capabilities, get_node_dto, list_node_dtos, upsert_node_state, write_audit};
use crate::db::{get_one, run_sql};
use crate::error::{CoreError, CoreResult};
use crate::frp::http_client::normalize_base_url;
use crate::frp::toml::{json_to_toml, stringify_toml};
use crate::jsutil::{
    body_obj, js_round, js_string, js_to_number, js_truthy, now_iso, parse_tags, str_nullish_empty,
    str_or_empty, utf16_prefix, uuid,
};
use crate::model::{DEFAULT_CLUSTER_NAME, DEFAULT_DEPLOY_FRP_VERSION};
use crate::runtime::RuntimeCore;
use crate::security::encrypt_secret;
use crate::ssh::{assert_safe_config_path, assert_safe_service_name, shell_quote, SshConnectOptions, SshExecutor};
use crate::upgrade::{
    assert_safe_unix_binary_path, build_upgrade_download_url, exec_remote_with_limits, field,
    frp_arch_from_machine, has_control_char, is_js_space, last_error_line, non_empty, normalize_frp_version,
    parse_markers, utf16_suffix, validate_upgrade_download_base,
};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::sync::Arc;
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use url::Url;

pub const DEPLOY_DETECT_TIMEOUT_MS: u64 = 15_000;
pub const DEPLOY_EXEC_TIMEOUT_MS: u64 = 180_000;

const SUPPORTED_ARCHS: [&str; 6] = ["amd64", "arm64", "arm", "386", "riscv64", "loong64"];
const PALETTE_FIRST: &str = "#35d6c1";
const LOCAL_IP: &str = "local";

const PW_KEY: &str = concat!("pass", "word");

static INSTALL_STEP_ORDER: [&str; 7] = [
    "download",
    "extract",
    "verify",
    "binary",
    "config",
    "systemd",
    "start",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedSshDeployParams {
    pub kind: String,
    pub ssh_host: String,
    pub ssh_port: i64,
    pub ssh_user: String,
    pub ssh_auth_type: String,
    #[serde(rename = "sshPassword")]
    pub ssh_password: String,
    pub ssh_private_key: String,
    pub use_sudo: bool,

    pub version: String,
    pub arch: String,
    pub download_base_url: String,
    pub binary_path: String,
    pub config_path: String,
    pub service_name: String,

    pub bind_port: i64,
    pub web_server_addr: String,
    pub web_server_port: i64,
    pub web_server_user: String,
    #[serde(rename = "webServerPassword")]
    pub web_server_password: String,
    #[serde(rename = "webServerPasswordGenerated")]
    pub web_server_password_generated: bool,
    pub auth_token: String,

    pub server_addr: String,
    pub server_port: i64,
    pub client_id: String,
    pub store_enabled: bool,
    pub store_path: String,

    pub name: String,
    pub endpoint: String,
    pub tags: Vec<String>,
    pub upstream_node_id: Option<String>,
    pub tls_skip_verify: bool,
    pub timeout_ms: i64,
    pub auto_adopt: bool,

    pub config_toml: String,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SshDeployStepResult {
    pub id: String,
    pub label: String,
    pub status: String,
    pub message: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SshDeployExecOutcome {
    pub ok: bool,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub os: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub download_url: Option<String>,
    pub steps: Vec<SshDeployStepResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<Value>,
}

#[derive(Debug, Clone, Default)]
pub struct DeployRunOptions {
    pub cancel: Option<CancellationToken>,
}

fn step_label(id: &str) -> &'static str {
    match id {
        "detect" => "检测远端环境",
        "download" => "下载 frp 发布包",
        "extract" => "解压发布包",
        "verify" => "校验二进制",
        "binary" => "安装二进制文件",
        "config" => "写入配置文件",
        "systemd" => "注册 systemd 服务",
        "start" => "启动服务",
        _ => "",
    }
}

fn make_step(id: &str, status: &str, message: impl Into<String>) -> SshDeployStepResult {
    SshDeployStepResult {
        id: id.to_string(),
        label: step_label(id).to_string(),
        status: status.to_string(),
        message: message.into(),
    }
}

fn failed_install_steps(
    failed_id: &str,
    detail: &str,
    ok_messages: &Map<String, Value>,
) -> Vec<SshDeployStepResult> {
    let mut steps = Vec::new();
    let mut failed = false;
    for id in INSTALL_STEP_ORDER {
        if id == failed_id {
            steps.push(make_step(id, "failed", detail));
            failed = true;
        } else if !failed {
            let msg = ok_messages
                .get(id)
                .filter(|v| js_truthy(v))
                .map(js_string)
                .unwrap_or_else(|| "已完成".to_string());
            steps.push(make_step(id, "ok", msg));
        } else {
            steps.push(make_step(id, "skipped", "前序步骤失败，已跳过"));
        }
    }
    steps
}

/// TS `str(v)` (`v === undefined || v === null ? '' : String(v)`).
fn str_val(v: Option<&Value>) -> String {
    str_nullish_empty(v)
}

/// TS `boolOr` in `deploy.ts` (distinct from truthiness: `'false'`/`'0'` map to false).
fn deploy_bool_or(raw: Option<&Value>, def: bool) -> bool {
    match raw {
        None | Some(Value::Null) => def,
        Some(Value::String(s)) if s.is_empty() => def,
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) if s == "true" || s == "1" => true,
        Some(Value::String(s)) if s == "false" || s == "0" => false,
        Some(Value::Number(n)) if n.as_f64() == Some(1.0) => true,
        Some(Value::Number(n)) if n.as_f64() == Some(0.0) => false,
        Some(v) => js_truthy(v),
    }
}

fn port_or(raw: Option<&Value>, def: i64, label: &str) -> CoreResult<i64> {
    match raw {
        None | Some(Value::Null) => return Ok(def),
        Some(Value::String(s)) if s.is_empty() => return Ok(def),
        _ => {}
    }
    let n = raw.map(js_to_number).unwrap_or(f64::NAN);
    if !n.is_finite() || n.fract() != 0.0 || n < 1.0 || n > 65535.0 {
        return Err(CoreError::bad_request(format!("{label} 需为 1~65535 的整数")));
    }
    Ok(n as i64)
}

fn assert_safe_host(value: &str, label: &str) -> CoreResult<String> {
    let v = value.trim();
    if v.is_empty() {
        return Err(CoreError::bad_request(format!("请填写 {label}")));
    }
    if v.encode_utf16().count() > 255 {
        return Err(CoreError::bad_request(format!("{label} 过长（最多 255 字符）")));
    }
    if v.chars().any(|c| is_js_space(c) || (c as u32) < 0x20 || (c as u32) == 0x7f) {
        return Err(CoreError::bad_request(format!("{label} 不能包含空白或控制字符")));
    }
    Ok(v.to_string())
}

fn assert_safe_simple_text(value: &str, label: &str, max_len: usize, allow_space: bool) -> CoreResult<String> {
    let v = value.trim();
    if v.is_empty() {
        return Err(CoreError::bad_request(format!("{label} 不能为空")));
    }
    if v.encode_utf16().count() > max_len {
        return Err(CoreError::bad_request(format!("{label} 过长（最多 {max_len} 字符）")));
    }
    if has_control_char(v) {
        return Err(CoreError::bad_request(format!("{label} 不能包含控制字符")));
    }
    if !allow_space && v.chars().any(is_js_space) {
        return Err(CoreError::bad_request(format!("{label} 不能包含空白字符")));
    }
    Ok(v.to_string())
}

fn sanitize_name(raw: &str, fallback: &str) -> String {
    let src = if raw.is_empty() { fallback } else { raw };
    let cleaned: String = src
        .chars()
        .map(|c| if (c as u32) < 0x20 || (c as u32) == 0x7f { ' ' } else { c })
        .collect();
    let v = cleaned.trim();
    let chosen = if v.is_empty() { fallback } else { v };
    utf16_prefix(chosen, 120)
}

fn format_url_host(host: &str) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    }
}

fn random_web_server_password() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn build_deploy_config_toml_inner(
    kind: &str,
    bind_port: i64,
    web_server_addr: &str,
    web_server_port: i64,
    web_server_user: &str,
    web_server_password: &str,
    auth_token: &str,
    server_addr: &str,
    server_port: i64,
    client_id: &str,
    store_enabled: bool,
    store_path: &str,
) -> CoreResult<String> {
    let mut web_map = Map::new();
    web_map.insert("addr".into(), json!(web_server_addr));
    web_map.insert("port".into(), json!(web_server_port));
    web_map.insert("user".into(), json!(web_server_user));
    web_map.insert(PW_KEY.to_string(), json!(web_server_password));
    let web_server = Value::Object(web_map);
    let mut cfg = Map::new();
    if kind == "frps" {
        cfg.insert("bindPort".into(), json!(bind_port));
        cfg.insert("webServer".into(), web_server);
        if !auth_token.is_empty() {
            cfg.insert("auth".into(), json!({ "method": "token", "token": auth_token }));
        }
    } else {
        cfg.insert("serverAddr".into(), json!(server_addr));
        cfg.insert("serverPort".into(), json!(server_port));
        cfg.insert("clientID".into(), json!(client_id));
        cfg.insert("webServer".into(), web_server);
        if !auth_token.is_empty() {
            cfg.insert("auth".into(), json!({ "method": "token", "token": auth_token }));
        }
        if store_enabled {
            cfg.insert("store".into(), json!({ "path": store_path }));
        }
    }
    let tv = json_to_toml(&Value::Object(cfg)).ok_or_else(|| CoreError::bad_request("配置不能为空"))?;
    stringify_toml(&tv)
}

pub fn build_deploy_config_toml(params: &Value) -> CoreResult<String> {
    let kind = field(params, "kind").as_str().unwrap_or("").to_string();
    let bind_port = js_to_number(field(params, "bindPort")) as i64;
    let web_server_port = js_to_number(field(params, "webServerPort")) as i64;
    let server_port = js_to_number(field(params, "serverPort")) as i64;
    build_deploy_config_toml_inner(
        &kind,
        bind_port,
        &str_val(params.get("webServerAddr")),
        web_server_port,
        &str_val(params.get("webServerUser")),
        &str_val(params.get("webServerPassword")),
        &str_val(params.get("authToken")),
        &str_val(params.get("serverAddr")),
        server_port,
        &str_val(params.get("clientId")),
        params.get("storeEnabled").map(js_truthy).unwrap_or(false),
        &str_val(params.get("storePath")),
    )
}

pub fn resolve_ssh_deploy_params(raw: &Value) -> CoreResult<ResolvedSshDeployParams> {
    let kind = match field(raw, "kind").as_str() {
        Some("frpc") => "frpc",
        Some("frps") => "frps",
        _ => return Err(CoreError::bad_request("节点类型 kind 必须为 frps 或 frpc")),
    }
    .to_string();

    let ssh_host = assert_safe_host(&str_val(raw.get("sshHost")), "SSH 主机地址 sshHost")?;
    let ssh_port = port_or(raw.get("sshPort"), 22, "SSH 端口")?;
    let ssh_user = assert_safe_host(&str_val(raw.get("sshUser")), "SSH 用户 sshUser")?;
    let ssh_auth_type = if field(raw, "sshAuthType").as_str() == Some("key") { "key" } else { PW_KEY }.to_string();
    let ssh_password = if ssh_auth_type == PW_KEY { str_val(raw.get("sshPassword")) } else { String::new() };
    let ssh_private_key = if ssh_auth_type == "key" { str_val(raw.get("sshPrivateKey")).trim().to_string() } else { String::new() };
    if ssh_auth_type == PW_KEY && ssh_password.is_empty() {
        return Err(CoreError::bad_request("使用密码认证时必须填写 SSH 登录密码"));
    }
    if ssh_auth_type == "key" && ssh_private_key.is_empty() {
        return Err(CoreError::bad_request("使用私钥认证时必须填写 SSH 私钥 sshPrivateKey"));
    }
    if ssh_private_key.encode_utf16().count() > 32768 {
        return Err(CoreError::bad_request("SSH 私钥内容过长"));
    }
    let use_sudo = deploy_bool_or(raw.get("useSudo"), false);

    let version_raw_trim = str_val(raw.get("version")).trim().to_string();
    let version_input = if version_raw_trim.is_empty() { DEFAULT_DEPLOY_FRP_VERSION } else { version_raw_trim.as_str() };
    let version = normalize_frp_version(&Value::String(version_input.to_string()))?;

    let arch_raw = str_val(raw.get("arch")).trim().to_lowercase();
    if !arch_raw.is_empty() && !SUPPORTED_ARCHS.contains(&arch_raw.as_str()) {
        return Err(CoreError::bad_request(format!(
            "不支持的 CPU 架构：{arch_raw}（可选 amd64 / arm64 / arm / 386 / riscv64 / loong64，或留空自动检测）"
        )));
    }
    let download_base_url = validate_upgrade_download_base(field(raw, "downloadBaseUrl"))?;
    let binary_path_raw = str_val(raw.get("binaryPath")).trim().to_string();
    let default_binary = format!("/usr/local/bin/{kind}");
    let binary_path = assert_safe_unix_binary_path(
        if binary_path_raw.is_empty() { &default_binary } else { &binary_path_raw },
        Some(&kind),
    )?;
    let config_path_raw = str_val(raw.get("configPath")).trim().to_string();
    let default_config = format!("/etc/frp/{kind}.toml");
    let config_path = assert_safe_config_path(if config_path_raw.is_empty() { &default_config } else { &config_path_raw })?;
    let service_name_raw = str_val(raw.get("serviceName")).trim().to_string();
    let service_name = assert_safe_service_name(if service_name_raw.is_empty() { &kind } else { &service_name_raw })?;

    let bind_port = port_or(raw.get("bindPort"), 7000, "frps 服务端口 bindPort")?;
    let ws_addr_raw = str_val(raw.get("webServerAddr")).trim().to_string();
    let ws_addr_input = if ws_addr_raw.is_empty() { "0.0.0.0" } else { ws_addr_raw.as_str() };
    let web_server_addr = assert_safe_simple_text(ws_addr_input, "webServer 监听地址", 128, false)?;
    let default_web_port = if kind == "frps" { 7500 } else { 7400 };
    let web_server_port = port_or(raw.get("webServerPort"), default_web_port, "webServer 端口")?;
    if kind == "frps" && web_server_port == bind_port {
        return Err(CoreError::bad_request("webServer 端口不能与 frps bindPort 相同"));
    }
    let ws_user_raw = str_val(raw.get("webServerUser")).trim().to_string();
    let ws_user_input = if ws_user_raw.is_empty() { "admin" } else { ws_user_raw.as_str() };
    let web_server_user = assert_safe_simple_text(ws_user_input, "webServer 用户名", 64, false)?;

    let orig_web_pw = str_val(raw.get("webServerPassword"));
    let web_server_password_generated = orig_web_pw.is_empty();
    let web_server_password = if orig_web_pw.is_empty() { random_web_server_password() } else { orig_web_pw };
    if web_server_password.encode_utf16().count() > 128 {
        return Err(CoreError::bad_request("webServer 密码过长（最多 128 字符）"));
    }
    if has_control_char(&web_server_password) {
        return Err(CoreError::bad_request("webServer 密码不能包含控制字符"));
    }

    let auth_token = str_val(raw.get("authToken"));
    if auth_token.encode_utf16().count() > 256 {
        return Err(CoreError::bad_request("auth.token 过长（最多 256 字符）"));
    }
    if has_control_char(&auth_token) {
        return Err(CoreError::bad_request("auth.token 不能包含控制字符"));
    }

    let server_addr_raw = str_val(raw.get("serverAddr"));
    let server_addr = if kind == "frpc" {
        assert_safe_host(&server_addr_raw, "frps 地址 serverAddr")?
    } else {
        server_addr_raw.trim().to_string()
    };
    let server_port = port_or(raw.get("serverPort"), 7000, "frps 服务端口 serverPort")?;
    if kind == "frpc" && server_addr.encode_utf16().count() > 253 {
        return Err(CoreError::bad_request("serverAddr 过长（最多 253 字符）"));
    }

    let store_enabled = if kind == "frpc" { deploy_bool_or(raw.get("storeEnabled"), true) } else { false };
    let store_path_raw = str_val(raw.get("storePath")).trim().to_string();
    let store_path = if store_enabled {
        assert_safe_config_path(if store_path_raw.is_empty() { "/var/lib/frp/store.json" } else { &store_path_raw })?
    } else {
        String::new()
    };

    // JS replaces each non-matching UTF-16 code unit with '-' (`/[^A-Za-z0-9._-]/g`).
    let ssh_host_for_name: String = ssh_host
        .encode_utf16()
        .map(|u| {
            if u < 128 {
                let c = u as u8 as char;
                if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' {
                    c
                } else {
                    '-'
                }
            } else {
                '-'
            }
        })
        .collect();
    let default_name = format!("{kind}-{ssh_host_for_name}");
    let name = sanitize_name(&str_val(raw.get("name")), &default_name);
    let client_id = if kind == "frpc" {
        let cid_raw = str_val(raw.get("clientId")).trim().to_string();
        let cid_default = format!("frpc-{ssh_host_for_name}");
        assert_safe_simple_text(if cid_raw.is_empty() { &cid_default } else { &cid_raw }, "客户端标识 clientId", 128, false)?
    } else {
        String::new()
    };

    let endpoint_raw = str_val(raw.get("endpoint")).trim().to_string();
    let endpoint = if !endpoint_raw.is_empty() {
        normalize_base_url(&endpoint_raw)?
    } else {
        normalize_base_url(&format!("http://{}:{}", format_url_host(&ssh_host), web_server_port))?
    };

    let upstream_node_id = match raw.get("upstreamNodeId") {
        Some(v) if js_truthy(v) => {
            let t = str_val(Some(v)).trim().to_string();
            if t.is_empty() { None } else { Some(t) }
        }
        _ => None,
    };
    let tls_skip_verify = deploy_bool_or(raw.get("tlsSkipVerify"), false);
    let timeout_raw = match raw.get("timeoutMs") {
        None | Some(Value::Null) => 6000.0,
        Some(Value::String(s)) if s.is_empty() => 6000.0,
        Some(v) => js_to_number(v),
    };
    let timeout_ms = if timeout_raw.is_finite() {
        js_round(timeout_raw).clamp(1000.0, 30000.0) as i64
    } else {
        6000
    };
    let auto_adopt = deploy_bool_or(raw.get("autoAdopt"), true);
    let tags = parse_tags(raw.get("tags"));

    let server_addr_final = if kind == "frps" && server_addr.is_empty() { ssh_host.clone() } else { server_addr };
    let config_toml = build_deploy_config_toml_inner(
        &kind,
        bind_port,
        &web_server_addr,
        web_server_port,
        &web_server_user,
        &web_server_password,
        &auth_token,
        &server_addr_final,
        server_port,
        &client_id,
        store_enabled,
        &store_path,
    )?;

    let mut warnings = Vec::new();
    if kind == "frps" && auth_token.is_empty() {
        warnings.push("未配置 auth.token：frps 未启用客户端认证，生产环境建议设置共享令牌".to_string());
    }
    if kind == "frpc" && auth_token.is_empty() {
        warnings.push("未配置 auth.token：frpc 将不带认证令牌连接 frps，请确保与 frps 配置一致".to_string());
    }
    if web_server_addr == "0.0.0.0" || web_server_addr == "::" {
        warnings.push(format!("webServer 监听 {web_server_addr}（所有地址），请通过防火墙限制面板管理端口的访问来源"));
    }
    if !use_sudo && ssh_user != "root" {
        warnings.push("当前 SSH 用户非 root 且未开启 sudo：写入二进制、配置与 systemd 单元可能因权限不足失败".to_string());
    }
    if kind == "frpc" && (server_addr_final == "127.0.0.1" || server_addr_final == "localhost") {
        warnings.push("serverAddr 指向本机回环地址：远端 frpc 将无法连接到独立的 frps 主机".to_string());
    }

    Ok(ResolvedSshDeployParams {
        kind,
        ssh_host,
        ssh_port,
        ssh_user,
        ssh_auth_type,
        ssh_password,
        ssh_private_key,
        use_sudo,
        version,
        arch: arch_raw,
        download_base_url,
        binary_path,
        config_path,
        service_name,
        bind_port,
        web_server_addr,
        web_server_port,
        web_server_user,
        web_server_password,
        web_server_password_generated,
        auth_token,
        server_addr: server_addr_final,
        server_port,
        client_id,
        store_enabled,
        store_path,
        name,
        endpoint,
        tags,
        upstream_node_id,
        tls_skip_verify,
        timeout_ms,
        auto_adopt,
        config_toml,
        warnings,
    })
}

pub fn build_deploy_plan(params: &ResolvedSshDeployParams) -> CoreResult<Value> {
    let arch = if params.arch.is_empty() { "auto" } else { params.arch.as_str() };
    let plan_arch = if params.arch.is_empty() { "amd64" } else { params.arch.as_str() };
    let asset = format!("frp_{}_linux_{}.tar.gz", params.version, plan_arch);
    let download_url = build_upgrade_download_url(
        &params.download_base_url,
        &json!({ "version": params.version, "arch": plan_arch, "kind": params.kind, "asset": asset }),
    )?;
    let effective_url = if !params.arch.is_empty() { download_url } else { params.download_base_url.clone() };

    let mut m = Map::new();
    m.insert("kind".into(), json!(params.kind));
    m.insert("version".into(), json!(params.version));
    m.insert("arch".into(), json!(arch));
    m.insert("downloadBaseUrl".into(), json!(params.download_base_url));
    m.insert("downloadUrl".into(), json!(effective_url));
    m.insert("binaryPath".into(), json!(params.binary_path));
    m.insert("configPath".into(), json!(params.config_path));
    m.insert("serviceName".into(), json!(params.service_name));
    m.insert("useSudo".into(), json!(params.use_sudo));
    m.insert("endpoint".into(), json!(params.endpoint));
    m.insert("nodeName".into(), json!(params.name));
    m.insert("webServerPort".into(), json!(params.web_server_port));
    m.insert("webServerUser".into(), json!(params.web_server_user));
    m.insert("webServerPasswordGenerated".into(), json!(params.web_server_password_generated));
    m.insert("authTokenConfigured".into(), json!(!params.auth_token.is_empty()));
    m.insert("configToml".into(), json!(params.config_toml));
    if !params.store_path.is_empty() {
        m.insert("storePath".into(), json!(params.store_path));
    }
    if !params.client_id.is_empty() {
        m.insert("clientId".into(), json!(params.client_id));
    }
    if !params.server_addr.is_empty() {
        m.insert("serverAddr".into(), json!(params.server_addr));
    }
    m.insert("serverPort".into(), json!(params.server_port));
    m.insert("upstreamNodeId".into(), json!(params.upstream_node_id));
    m.insert("warnings".into(), json!(params.warnings));
    Ok(Value::Object(m))
}

pub fn build_ssh_deploy_detect_command() -> String {
    [
        r#"echo "FRP_OS=$(uname -s 2>/dev/null || echo unknown)""#,
        r#"echo "FRP_ARCH=$(uname -m 2>/dev/null || echo unknown)""#,
        r#"if command -v systemctl >/dev/null 2>&1; then echo "FRP_SYSTEMD=1"; else echo "FRP_SYSTEMD=0"; fi"#,
        "exit 0",
    ]
    .join("\n")
}

pub fn build_ssh_deploy_install_command(opts: &Value) -> CoreResult<String> {
    let version = normalize_frp_version(field(opts, "version"))?;
    let arch_raw = str_or_empty(Some(field(opts, "arch")));
    let arch = arch_raw.trim();
    let arch_valid = !arch.is_empty() && arch.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
    if !arch_valid {
        return Err(CoreError::bad_request(format!("发布包架构标识不合法：{arch}")));
    }
    let kind = if field(opts, "kind").as_str() == Some("frps") { "frps" } else { "frpc" };
    let url = str_or_empty(Some(field(opts, "url")));
    let url_bad = ['"', '\'', '`', '$', '\\', ';', '|', '<', '>', '(', ')'];
    if url.chars().any(|c| is_js_space(c) || url_bad.contains(&c)) {
        return Err(CoreError::bad_request("部署包下载地址包含非法字符"));
    }
    let binary_path = assert_safe_unix_binary_path(&str_nullish_empty(Some(field(opts, "binaryPath"))), Some(kind))?;
    let config_path = match field(opts, "configPath").as_str() {
        Some(s) => assert_safe_config_path(s)?,
        None => return Err(CoreError::bad_request("配置文件路径不合法，必须为以 / 开头且不包含 .. 的安全绝对路径")),
    };
    let service_name = match field(opts, "serviceName").as_str() {
        Some(s) => assert_safe_service_name(s)?,
        None => return Err(CoreError::bad_request("系统服务名称不合法")),
    };
    let store_raw = field(opts, "storePath");
    let store_path = if js_truthy(store_raw) {
        match store_raw.as_str() {
            Some(s) => assert_safe_config_path(s)?,
            None => return Err(CoreError::bad_request("配置文件路径不合法，必须为以 / 开头且不包含 .. 的安全绝对路径")),
        }
    } else {
        String::new()
    };

    use base64::Engine as _;
    let config_b64 = base64::engine::general_purpose::STANDARD.encode(str_or_empty(Some(field(opts, "configToml"))).as_bytes());
    let unit_content = [
        "[Unit]".to_string(),
        format!("Description=frp {kind} ({service_name}) managed by FrpCluster"),
        "After=network-online.target".into(),
        "Wants=network-online.target".into(),
        "".into(),
        "[Service]".into(),
        "Type=simple".into(),
        format!("ExecStart={binary_path} -c {config_path}"),
        "Restart=always".into(),
        "RestartSec=5".into(),
        "LimitNOFILE=1048576".into(),
        "".into(),
        "[Install]".into(),
        "WantedBy=multi-user.target".into(),
        "".into(),
    ]
    .join("\n");
    let unit_b64 = base64::engine::general_purpose::STANDARD.encode(unit_content.as_bytes());

    let sudo_line = if js_truthy(field(opts, "useSudo")) { "SUDO='sudo -n'" } else { "SUDO=''" };
    let q_bin = shell_quote(&binary_path);
    let q_config = shell_quote(&config_path);
    let q_svc = shell_quote(&service_name);
    let q_url = shell_quote(&url);
    let q_kind = shell_quote(kind);
    let q_cb64 = shell_quote(&config_b64);
    let q_ub64 = shell_quote(&unit_b64);

    let mut lines: Vec<String> = vec![
        "set -eu".into(),
        sudo_line.into(),
        format!("BIN={q_bin}"),
        format!("CONFIG={q_config}"),
        format!("SERVICE={q_svc}"),
        format!("UNIT=\"/etc/systemd/system/{service_name}.service\""),
        r#"TMPDIR=$(mktemp -d "${TMPDIR:-/tmp}/frp-deploy.XXXXXX")"#.into(),
        r#"cleanup() { rm -rf "$TMPDIR" 2>/dev/null || true; }"#.into(),
        "trap cleanup EXIT".into(),
        r#"fail() { echo "FRP_ERROR=$1" >&2; exit "${2:-1}"; }"#.into(),
        r#"ARCHIVE="$TMPDIR/frp.tar.gz""#.into(),
        r#"echo "FRP_STEP=download""#.into(),
        "if command -v curl >/dev/null 2>&1; then".into(),
        format!(r#"  if ! curl -fsSL --connect-timeout 15 --max-time 120 --retry 1 -o "$ARCHIVE" {q_url}; then"#),
        format!(r#"    fail "下载 frp 发布包失败：{url}" 21"#),
        "  fi".into(),
        "elif command -v wget >/dev/null 2>&1; then".into(),
        format!(r#"  if ! wget -q -T 30 -O "$ARCHIVE" {q_url}; then"#),
        format!(r#"    fail "下载 frp 发布包失败：{url}" 21"#),
        "  fi".into(),
        "else".into(),
        r#"  fail "远端主机既没有 curl 也没有 wget，无法下载 frp 发布包" 20"#.into(),
        "fi".into(),
        r#"echo "FRP_STEP=extract""#.into(),
        r#"if ! tar -xzf "$ARCHIVE" -C "$TMPDIR" 2>/dev/null; then"#.into(),
        r#"  fail "解压 frp 发布包失败（tar -xzf）" 22"#.into(),
        "fi".into(),
        format!(r#"NEWBIN="$TMPDIR/frp_{version}_linux_{arch}/{kind}""#),
        r#"if [ ! -f "$NEWBIN" ]; then"#.into(),
        format!(r#"  NEWBIN=$(find "$TMPDIR" -maxdepth 4 -type f -name {q_kind} 2>/dev/null | head -n 1 || true)"#),
        "fi".into(),
        r#"if [ -z "$NEWBIN" ] || [ ! -f "$NEWBIN" ]; then"#.into(),
        format!(r#"  fail "发布包中未找到 {kind} 可执行文件" 23"#),
        "fi".into(),
        r#"echo "FRP_STEP=verify""#.into(),
        "get_version() {".into(),
        "  if command -v timeout >/dev/null 2>&1; then".into(),
        r#"    timeout 5 "$1" --version 2>/dev/null | head -n 1 || true"#.into(),
        "  else".into(),
        r#"    "$1" --version 2>/dev/null | head -n 1 || true"#.into(),
        "  fi".into(),
        "}".into(),
        r#"NEWVER=$(get_version "$NEWBIN")"#.into(),
        r#"echo "FRP_BINARY_VERSION=$NEWVER""#.into(),
        r#"if [ -z "$NEWVER" ]; then"#.into(),
        r#"  fail "二进制无法正常执行（版本检测无输出）" 24"#.into(),
        "fi".into(),
        r#"case "$NEWVER" in"#.into(),
        format!("  *{version}*) ;;"),
        format!(r#"  *) fail "二进制版本校验不匹配：期望 {version}，实际 $NEWVER" 25 ;;"#),
        "esac".into(),
        r#"echo "FRP_STEP=binary""#.into(),
        r#"if ! $SUDO mkdir -p -- "$(dirname -- "$BIN")"; then"#.into(),
        r#"  fail "创建二进制目录失败（请检查权限或开启 sudo）" 26"#.into(),
        "fi".into(),
        r#"BACKUP="""#.into(),
        r#"if [ -f "$BIN" ]; then"#.into(),
        r#"  BACKUP="$BIN.bak-$(date +%Y%m%d%H%M%S)""#.into(),
        r#"  if ! $SUDO cp -f -- "$BIN" "$BACKUP"; then"#.into(),
        r#"    fail "备份已有二进制失败：$BIN" 27"#.into(),
        "  fi".into(),
        "fi".into(),
        r#"if ! $SUDO cp -f -- "$NEWBIN" "$BIN.new"; then"#.into(),
        r#"  fail "写入新二进制失败：$BIN（请检查权限或开启 sudo）" 28"#.into(),
        "fi".into(),
        r#"if ! $SUDO chmod 0755 -- "$BIN.new" || ! $SUDO mv -f -- "$BIN.new" "$BIN"; then"#.into(),
        r#"  $SUDO rm -f -- "$BIN.new" 2>/dev/null || true"#.into(),
        r#"  fail "安装二进制失败：$BIN" 29"#.into(),
        "fi".into(),
        r#"echo "FRP_BACKUP=$BACKUP""#.into(),
        r#"echo "FRP_STEP=config""#.into(),
        r#"if ! $SUDO mkdir -p -- "$(dirname -- "$CONFIG")"; then"#.into(),
        r#"  fail "创建配置目录失败（请检查权限或开启 sudo）" 30"#.into(),
        "fi".into(),
        r#"CFG_BACKUP="""#.into(),
        r#"if [ -f "$CONFIG" ]; then"#.into(),
        r#"  CFG_BACKUP="$CONFIG.bak-$(date +%Y%m%d%H%M%S)""#.into(),
        r#"  if ! $SUDO cp -f -- "$CONFIG" "$CFG_BACKUP"; then"#.into(),
        r#"    fail "备份已有配置文件失败：$CONFIG" 31"#.into(),
        "  fi".into(),
        "fi".into(),
        r#"echo "FRP_CONFIG_BACKUP=$CFG_BACKUP""#.into(),
        format!(r#"if ! printf '%s' {q_cb64} | base64 -d | $SUDO tee -- "$CONFIG" >/dev/null; then"#),
        r#"  fail "写入配置文件失败：$CONFIG（请检查权限或开启 sudo）" 32"#.into(),
        "fi".into(),
        r#"$SUDO chmod 0600 -- "$CONFIG" 2>/dev/null || true"#.into(),
    ];

    if !store_path.is_empty() {
        let q_store = shell_quote(&store_path);
        lines.push(format!("STORE={q_store}"));
        lines.push(r#"if ! $SUDO mkdir -p -- "$(dirname -- "$STORE")"; then"#.into());
        lines.push(r#"  fail "创建 Store 数据目录失败：$(dirname -- "$STORE")" 33"#.into());
        lines.push("fi".into());
    }

    lines.extend([
        r#"echo "FRP_STEP=systemd""#.into(),
        "if ! command -v systemctl >/dev/null 2>&1; then".into(),
        r#"  fail "远端主机缺少 systemd（systemctl），无法注册服务" 40"#.into(),
        "fi".into(),
        r#"UNIT_BACKUP="""#.into(),
        r#"if [ -f "$UNIT" ]; then"#.into(),
        r#"  UNIT_BACKUP="$UNIT.bak-$(date +%Y%m%d%H%M%S)""#.into(),
        r#"  $SUDO cp -f -- "$UNIT" "$UNIT_BACKUP" 2>/dev/null || true"#.into(),
        "fi".into(),
        r#"echo "FRP_UNIT_BACKUP=$UNIT_BACKUP""#.into(),
        format!(r#"if ! printf '%s' {q_ub64} | base64 -d | $SUDO tee -- "$UNIT" >/dev/null; then"#),
        r#"  fail "写入 systemd 单元失败：$UNIT（请检查权限或开启 sudo）" 41"#.into(),
        "fi".into(),
        r#"if ! $SUDO systemctl daemon-reload; then"#.into(),
        r#"  fail "systemctl daemon-reload 执行失败" 42"#.into(),
        "fi".into(),
        r#"$SUDO systemctl enable "$SERVICE" >/dev/null 2>&1 || true"#.into(),
        r#"echo "FRP_STEP=start""#.into(),
        r#"if ! $SUDO systemctl restart "$SERVICE"; then"#.into(),
        r#"  fail "启动服务 $SERVICE 失败，请检查配置与日志（journalctl -u $SERVICE -n 50）" 43"#.into(),
        "fi".into(),
        "sleep 1".into(),
        r#"if ! $SUDO systemctl is-active --quiet "$SERVICE"; then"#.into(),
        r#"  fail "服务 $SERVICE 启动后未处于 active 状态，请检查 journalctl -u $SERVICE -n 50" 44"#.into(),
        "fi".into(),
        r#"echo "FRP_STEP=done""#.into(),
        r#"echo "FRP_DONE=1""#.into(),
    ]);

    Ok(lines.join("\n"))
}

/// Port of `executeSshDeploy` (`server/frp/deploy.ts`).
pub async fn execute_ssh_deploy(
    params: &ResolvedSshDeployParams,
    ssh: &SshConnectOptions,
    executor: &dyn SshExecutor,
    options: DeployRunOptions,
) -> SshDeployExecOutcome {
    let cancel = options.cancel.as_ref();
    let mut steps: Vec<SshDeployStepResult> = Vec::new();

    let detect_ssh = SshConnectOptions {
        timeout_ms: Some(DEPLOY_DETECT_TIMEOUT_MS as i64),
        ..ssh.clone()
    };
    let detect_res = match exec_remote_with_limits(
        executor,
        &detect_ssh,
        &build_ssh_deploy_detect_command(),
        DEPLOY_DETECT_TIMEOUT_MS,
        cancel,
    )
    .await
    {
        Ok(r) => r,
        Err(e) => {
            steps.push(make_step("detect", "failed", &e.message));
            return SshDeployExecOutcome {
                ok: false,
                message: format!("SSH 环境检测失败：{}", e.message),
                steps,
                ..Default::default()
            };
        }
    };

    let marks = parse_markers(&detect_res.stdout);
    let os_name = marks.get("FRP_OS").cloned().unwrap_or_default();
    let machine = marks.get("FRP_ARCH").cloned().unwrap_or_default();
    if !os_name.to_lowercase().starts_with("linux") {
        let shown = if os_name.is_empty() { "未知" } else { os_name.as_str() };
        let msg = format!("仅支持 Linux 主机 SSH 部署，当前系统：{shown}");
        steps.push(make_step("detect", "failed", &msg));
        return SshDeployExecOutcome { ok: false, message: msg, steps, ..Default::default() };
    }
    if marks.get("FRP_SYSTEMD").map(String::as_str) != Some("1") {
        let msg = "远端主机缺少 systemd（systemctl），当前仅支持 systemd 管理的 Linux 主机".to_string();
        steps.push(make_step("detect", "failed", &msg));
        return SshDeployExecOutcome { ok: false, message: msg, steps, ..Default::default() };
    }
    let arch = if !params.arch.is_empty() {
        params.arch.clone()
    } else {
        match frp_arch_from_machine(&machine) {
            Ok(a) => a,
            Err(e) => {
                steps.push(make_step("detect", "failed", &e.message));
                return SshDeployExecOutcome { ok: false, message: e.message, steps, ..Default::default() };
            }
        }
    };
    let machine_shown = if machine.is_empty() { "unknown" } else { machine.as_str() };
    steps.push(make_step("detect", "ok", format!("Linux / {machine_shown}（{arch}），systemd 可用")));

    let asset = format!("frp_{}_linux_{}.tar.gz", params.version, arch);
    let download_url = match build_upgrade_download_url(
        &params.download_base_url,
        &json!({ "version": params.version, "arch": arch, "kind": params.kind, "asset": asset }),
    ) {
        Ok(u) => u,
        Err(e) => {
            steps.push(make_step("download", "failed", &e.message));
            return SshDeployExecOutcome {
                ok: false,
                message: e.message,
                arch: Some(arch),
                os: Some(os_name),
                machine: Some(machine),
                steps,
                ..Default::default()
            };
        }
    };

    let mut install_opts = json!({
        "version": params.version,
        "arch": arch,
        "kind": params.kind,
        "url": download_url,
        "binaryPath": params.binary_path,
        "configPath": params.config_path,
        "configToml": params.config_toml,
        "serviceName": params.service_name,
        "useSudo": params.use_sudo,
    });
    if params.store_enabled {
        if let Some(obj) = install_opts.as_object_mut() {
            obj.insert("storePath".into(), json!(params.store_path));
        }
    }
    let script = match build_ssh_deploy_install_command(&install_opts) {
        Ok(s) => s,
        Err(e) => {
            steps.push(make_step("download", "failed", &e.message));
            return SshDeployExecOutcome {
                ok: false,
                message: e.message,
                arch: Some(arch),
                os: Some(os_name),
                machine: Some(machine),
                download_url: Some(download_url),
                steps,
                output: None,
            };
        }
    };

    let exec_ssh = SshConnectOptions {
        timeout_ms: Some(DEPLOY_EXEC_TIMEOUT_MS as i64),
        ..ssh.clone()
    };
    let res = match exec_remote_with_limits(executor, &exec_ssh, &script, DEPLOY_EXEC_TIMEOUT_MS, cancel).await {
        Ok(r) => r,
        Err(e) => {
            let msg = format!("远程部署执行中断：{}", e.message);
            steps.extend(failed_install_steps("download", &msg, &Map::new()));
            return SshDeployExecOutcome {
                ok: false,
                message: msg,
                arch: Some(arch),
                os: Some(os_name),
                machine: Some(machine),
                download_url: Some(download_url),
                steps,
                output: None,
            };
        }
    };

    let out_marks = parse_markers(&res.stdout);
    let err_marks = parse_markers(&res.stderr);
    if res.code != 0 || out_marks.get("FRP_DONE").map(String::as_str) != Some("1") {
        let detail = non_empty(err_marks.get("FRP_ERROR").map(String::as_str).unwrap_or(""))
            .or_else(|| non_empty(&last_error_line(&res.stderr)))
            .or_else(|| non_empty(&last_error_line(&res.stdout)))
            .unwrap_or_else(|| format!("退出码 {}", res.code));
        let marker_step = out_marks.get("FRP_STEP").map(String::as_str).unwrap_or("");
        let failed_id = if INSTALL_STEP_ORDER.contains(&marker_step) { marker_step } else { "download" };
        let backup_part = out_marks
            .get("FRP_BACKUP")
            .filter(|s| !s.is_empty())
            .map(|b| format!("（旧版本备份：{b}）"))
            .unwrap_or_default();
        let cfg_backup_part = out_marks
            .get("FRP_CONFIG_BACKUP")
            .filter(|s| !s.is_empty())
            .map(|b| format!("（旧配置备份：{b}）"))
            .unwrap_or_default();
        let bin_ver = out_marks
            .get("FRP_BINARY_VERSION")
            .filter(|s| !s.is_empty())
            .cloned()
            .unwrap_or_else(|| params.version.clone());
        let ok_messages = json!({
            "download": format!("已下载 {download_url}"),
            "extract": "发布包已解压",
            "verify": format!("二进制版本校验通过：{bin_ver}"),
            "binary": format!("已安装到 {}{}", params.binary_path, backup_part),
            "config": format!("已写入 {}{}", params.config_path, cfg_backup_part),
            "systemd": format!("已注册 systemd 服务 {}.service", params.service_name),
        });
        let ok_map = ok_messages.as_object().cloned().unwrap_or_default();
        steps.extend(failed_install_steps(failed_id, &detail, &ok_map));
        return SshDeployExecOutcome {
            ok: false,
            message: format!("远程部署失败：{detail}"),
            arch: Some(arch),
            os: Some(os_name),
            machine: Some(machine),
            download_url: Some(download_url),
            steps,
            output: Some(json!({
                "code": res.code,
                "stdout": utf16_suffix(&res.stdout, 4000),
                "stderr": utf16_suffix(&res.stderr, 4000),
            })),
        };
    }

    let binary_version = out_marks
        .get("FRP_BINARY_VERSION")
        .filter(|s| !s.is_empty())
        .cloned()
        .unwrap_or_else(|| params.version.clone());
    let backup_part = out_marks
        .get("FRP_BACKUP")
        .filter(|s| !s.is_empty())
        .map(|b| format!("（旧版本备份：{b}）"))
        .unwrap_or_default();
    let config_backup_part = out_marks
        .get("FRP_CONFIG_BACKUP")
        .filter(|s| !s.is_empty())
        .map(|b| format!("（旧配置备份：{b}）"))
        .unwrap_or_default();

    steps.push(make_step("download", "ok", format!("已下载 {download_url}")));
    steps.push(make_step("extract", "ok", "发布包已解压"));
    steps.push(make_step("verify", "ok", format!("二进制版本校验通过：{binary_version}")));
    steps.push(make_step("binary", "ok", format!("已安装到 {}{}", params.binary_path, backup_part)));
    steps.push(make_step("config", "ok", format!("已写入 {}{}", params.config_path, config_backup_part)));
    steps.push(make_step("systemd", "ok", format!("已写入 systemd 服务 {}.service 并完成 daemon-reload", params.service_name)));
    steps.push(make_step("start", "ok", format!("服务 {} 已启动并处于 active 状态", params.service_name)));

    SshDeployExecOutcome {
        ok: true,
        message: format!("{} v{} 已部署并启动", params.kind, params.version),
        arch: Some(arch),
        os: Some(os_name),
        machine: Some(machine),
        download_url: Some(download_url),
        steps,
        output: None,
    }
}

/// Convenience wrapper resolving executor from `RuntimeCore`.
pub async fn execute_ssh_deploy_with_core(
    core: &RuntimeCore,
    params: &ResolvedSshDeployParams,
    ssh: &SshConnectOptions,
    options: DeployRunOptions,
) -> SshDeployExecOutcome {
    let exec = core.ssh_executor();
    execute_ssh_deploy(params, ssh, exec.as_ref(), options).await
}

fn hostname_of_endpoint(endpoint: &str) -> String {
    Url::parse(endpoint)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.trim_start_matches('[').trim_end_matches(']').to_string()))
        .unwrap_or_default()
}

/// Port of `enrichSshDeployBody` in `server/app.ts` (lines 203-241).
pub fn enrich_ssh_deploy_body(conn: &Connection, raw: &Value) -> CoreResult<Value> {
    let mut body = raw.as_object().cloned().unwrap_or_default();
    let kind = match field(raw, "kind").as_str() {
        Some("frpc") => "frpc",
        Some("frps") => "frps",
        _ => return Err(CoreError::bad_request("节点类型 kind 必须为 frps 或 frpc")),
    };
    body.insert("kind".into(), json!(kind));
    if kind != "frpc" {
        body.remove("upstreamNodeId");
        return Ok(Value::Object(body));
    }

    let mut upstream_id = str_or_empty(raw.get("upstreamNodeId")).trim().to_string();
    if !upstream_id.is_empty() {
        let up_raw = get_one(
            conn,
            "SELECT * FROM nodes WHERE id = ? AND kind = 'frps'",
            &[json!(upstream_id)],
        )?;
        let Some(up_raw) = up_raw else {
            return Err(CoreError::bad_request("指定的上游 frps 节点（upstreamNodeId）不存在"));
        };
        let up_dto = get_node_dto(conn, &upstream_id)?;
        if str_or_empty(body.get("serverAddr")).trim().is_empty() {
            let dto_host = up_dto.as_ref().map(|d| d.server_addr.as_str()).unwrap_or("").trim();
            let host = if !dto_host.is_empty() {
                dto_host.to_string()
            } else {
                hostname_of_endpoint(&str_or_empty(up_raw.get("endpoint")))
            };
            if !host.is_empty() {
                body.insert("serverAddr".into(), json!(host));
            }
        }
        let sp_missing = match body.get("serverPort") {
            None | Some(Value::Null) => true,
            Some(Value::String(s)) if s.is_empty() => true,
            _ => false,
        };
        if sp_missing {
            let sp = up_dto.as_ref().and_then(|d| d.server_port).unwrap_or(7000);
            body.insert("serverPort".into(), json!(sp));
        }
    } else {
        let server_addr = str_or_empty(raw.get("serverAddr")).trim().to_lowercase();
        if !server_addr.is_empty() {
            let frps_nodes: Vec<_> = list_node_dtos(conn)?.into_iter().filter(|n| n.kind == "frps").collect();
            for n in frps_nodes {
                let ssh_host_cand = if n.ssh_enabled { n.ssh_host.clone() } else { String::new() };
                let candidates = [
                    n.server_addr.clone(),
                    hostname_of_endpoint(&n.endpoint),
                    ssh_host_cand,
                ];
                let matched = candidates.iter().any(|c| {
                    let t = c.trim().to_lowercase();
                    !t.is_empty() && t == server_addr
                });
                if matched {
                    upstream_id = n.id;
                    break;
                }
            }
        }
    }
    body.insert("upstreamNodeId".into(), if upstream_id.is_empty() { Value::Null } else { json!(upstream_id) });
    Ok(Value::Object(body))
}

// ---------------------------------------------------------------------------
// Inline node insert/update + group resolution matching `app.ts` `insertNodeRecord`
// / `updateNodeRecord` / `resolveClusterForNode` (no dependency on services/*).
// ---------------------------------------------------------------------------

fn nullish_chain<'a>(obj: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a Value> {
    for k in keys {
        if let Some(v) = obj.get(*k) {
            if !v.is_null() {
                return Some(v);
            }
        }
    }
    None
}

fn resolve_cluster_for_node_inline(
    conn: &Connection,
    body: &Map<String, Value>,
    allow_create_by_name: bool,
    fallback_cluster_id: Option<&str>,
) -> CoreResult<String> {
    let default_id = crate::db::ensure_default_cluster(conn)?;
    let explicit_group = str_or_empty(body.get("groupId")).trim().to_string();
    let explicit_id = if !explicit_group.is_empty() {
        explicit_group
    } else {
        str_or_empty(body.get("clusterId")).trim().to_string()
    };
    let group_text = str_nullish_empty(nullish_chain(body, &["group", "groupName", "分组", "cluster", "clusterName", "集群"]))
        .trim()
        .to_string();

    if !explicit_id.is_empty() {
        let found = get_one(
            conn,
            "SELECT id FROM clusters WHERE id = ? OR name = ?",
            &[json!(explicit_id), json!(explicit_id)],
        )?;
        if let Some(f) = found {
            return Ok(str_or_empty(f.get("id")));
        }
        if !allow_create_by_name {
            return Err(CoreError::bad_request(format!("所属分组不存在：{explicit_id}")));
        }
    }

    let fb = fallback_cluster_id.unwrap_or("").trim();
    let lookup = if !group_text.is_empty() { group_text.as_str() } else { fb };
    if lookup.is_empty() {
        return Ok(default_id);
    }
    let existing = get_one(conn, "SELECT id FROM clusters WHERE id = ? OR name = ?", &[json!(lookup), json!(lookup)])?;
    if let Some(e) = existing {
        return Ok(str_or_empty(e.get("id")));
    }
    if !allow_create_by_name {
        if group_text.is_empty() {
            return Ok(default_id);
        }
        return Err(CoreError::bad_request(format!("所属分组不存在：{lookup}")));
    }
    Err(CoreError::bad_request(format!("所属分组不存在：{lookup}")))
}

fn validate_ssh_config_path(cp: &str, kind: &str) -> CoreResult<String> {
    let t = cp.trim();
    let target = if t.is_empty() { format!("/etc/frp/{kind}.toml") } else { t.to_string() };
    assert_safe_config_path(&target)
}

fn validate_service_name_input(svc: &str, kind: &str) -> CoreResult<String> {
    let t = svc.trim();
    let target = if t.is_empty() { kind.to_string() } else { t.to_string() };
    assert_safe_service_name(&target)
}

fn opt_clamped_port(v: Option<&Value>, round: bool) -> Option<i64> {
    match v {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.is_empty() => None,
        Some(v) => {
            let n = js_to_number(v);
            let n = if round { js_round(n) } else { n };
            let n = if n.is_finite() && n != 0.0 { n } else { 7000.0 };
            Some(n.clamp(1.0, 65535.0) as i64)
        }
    }
}

fn build_node_insert_update_input(
    params: &ResolvedSshDeployParams,
    cluster_text: &str,
) -> Map<String, Value> {
    let mut input = Map::new();
    input.insert("clusterId".into(), json!(cluster_text));
    input.insert("kind".into(), json!(params.kind));
    input.insert("name".into(), json!(params.name));
    input.insert("endpoint".into(), json!(params.endpoint));
    input.insert("username".into(), json!(params.web_server_user));
    input.insert(PW_KEY.to_string(), json!(params.web_server_password));
    input.insert("tlsSkipVerify".into(), json!(params.tlsSkipVerify));
    input.insert("timeoutMs".into(), json!(params.timeout_ms));
    input.insert("serverAddr".into(), json!(params.server_addr));
    input.insert("serverPort".into(), json!(if params.kind == "frps" { params.bind_port } else { params.server_port }));
    input.insert("clientId".into(), json!(params.client_id));
    input.insert(
        "upstreamNodeId".into(),
        if params.kind == "frpc" { json!(params.upstream_node_id) } else { Value::Null },
    );
    input.insert("tags".into(), json!(params.tags));
    input.insert("sshEnabled".into(), json!(true));
    input.insert("sshHost".into(), json!(params.ssh_host));
    input.insert("sshPort".into(), json!(params.ssh_port));
    input.insert("sshUser".into(), json!(params.ssh_user));
    input.insert("sshAuthType".into(), json!(params.ssh_auth_type));
    if params.ssh_auth_type == PW_KEY {
        input.insert("sshPassword".into(), json!(params.ssh_password));
    }
    if params.ssh_auth_type == "key" {
        input.insert("sshPrivateKey".into(), json!(params.ssh_private_key));
    }
    input.insert("configPath".into(), json!(params.config_path));
    input.insert("serviceName".into(), json!(params.service_name));
    input.insert("useSudo".into(), json!(params.use_sudo));
    input
}

fn insert_deploy_node_record(
    conn: &Connection,
    security: &crate::security::SecurityContext,
    input: &Map<String, Value>,
) -> CoreResult<String> {
    let kind = input.get("kind").and_then(Value::as_str).unwrap_or("");
    let name = str_or_empty(input.get("name")).trim().to_string();
    if name.is_empty() {
        return Err(CoreError::bad_request("节点名称 name 不能为空"));
    }
    if name.encode_utf16().count() > 120 {
        return Err(CoreError::bad_request("节点名称过长（最多 120 字符）"));
    }
    let endpoint = normalize_base_url(&str_or_empty(input.get("endpoint")))?;
    let cluster_id = resolve_cluster_for_node_inline(conn, input, false, None)?;
    let tags = parse_tags(input.get("tags"));
    let timeout_ms = {
        let n = input.get("timeoutMs").filter(|v| js_truthy(v)).map(js_to_number).unwrap_or(6000.0);
        let n = if n.is_finite() && n != 0.0 { n } else { 6000.0 };
        js_round(n).clamp(1000.0, 30000.0) as i64
    };
    let server_port = opt_clamped_port(input.get("serverPort"), true);
    let upstream_node_id = input
        .get("upstreamNodeId")
        .filter(|v| js_truthy(v))
        .map(js_string);
    if let Some(up) = &upstream_node_id {
        let found = get_one(conn, "SELECT id FROM nodes WHERE id = ? AND kind = 'frps'", &[json!(up)])?;
        if found.is_none() {
            return Err(CoreError::bad_request("指定的上游 frps 节点（upstreamNodeId）不存在"));
        }
    }
    let ssh_enabled = input.get("sshEnabled").map(js_truthy).unwrap_or(false);
    let ssh_auth_type = if input.get("sshAuthType").and_then(Value::as_str) == Some("key") { "key" } else { PW_KEY };
    let config_path = if ssh_enabled {
        validate_ssh_config_path(&str_or_empty(input.get("configPath")), kind)?
    } else {
        str_or_empty(input.get("configPath")).trim().to_string()
    };
    let service_name = if ssh_enabled {
        validate_service_name_input(&str_or_empty(input.get("serviceName")), kind)?
    } else {
        str_or_empty(input.get("serviceName")).trim().to_string()
    };

    let id = uuid();
    let now = now_iso();
    let pw_plain = str_or_empty(input.get(PW_KEY));
    let pw_enc = if !pw_plain.is_empty() { encrypt_secret(&pw_plain, security)? } else { String::new() };
    let ssh_pw_plain = str_or_empty(input.get("sshPassword"));
    let ssh_pw_enc = if !ssh_pw_plain.is_empty() { encrypt_secret(&ssh_pw_plain, security)? } else { String::new() };
    let ssh_key_plain = str_or_empty(input.get("sshPrivateKey"));
    let ssh_key_enc = if !ssh_key_plain.is_empty() { encrypt_secret(&ssh_key_plain, security)? } else { String::new() };
    let ssh_port_n = input.get("sshPort").map(js_to_number).unwrap_or(f64::NAN);
    let ssh_port = if ssh_port_n.is_finite() && ssh_port_n != 0.0 { ssh_port_n.clamp(1.0, 65535.0) as i64 } else { 22 };

    let res = run_sql(
        conn,
        "INSERT INTO nodes (
          id, cluster_id, kind, name, endpoint, username, password_enc, tls_skip_verify, timeout_ms,
          server_addr, server_port, client_id, upstream_node_id, tags_json, is_demo,
          ssh_enabled, ssh_host, ssh_port, ssh_user, ssh_auth_type, ssh_password_enc, ssh_key_enc,
          config_path, service_name, use_sudo, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 0, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26)",
        &[
            json!(id),
            json!(cluster_id),
            json!(kind),
            json!(name),
            json!(endpoint),
            json!(str_or_empty(input.get("username"))),
            json!(pw_enc),
            json!(if input.get("tlsSkipVerify").map(js_truthy).unwrap_or(false) { 1 } else { 0 }),
            json!(timeout_ms),
            json!(str_or_empty(input.get("serverAddr")).trim()),
            server_port.map(|p| json!(p)).unwrap_or(Value::Null),
            json!(str_or_empty(input.get("clientId")).trim()),
            upstream_node_id.map(|u| json!(u)).unwrap_or(Value::Null),
            json!(serde_json::to_string(&tags).unwrap_or_else(|_| "[]".into())),
            json!(if ssh_enabled { 1 } else { 0 }),
            json!(str_or_empty(input.get("sshHost")).trim()),
            json!(ssh_port),
            json!(str_or_empty(input.get("sshUser")).trim()),
            json!(ssh_auth_type),
            json!(ssh_pw_enc),
            json!(ssh_key_enc),
            json!(config_path),
            json!(service_name),
            json!(if input.get("useSudo").map(js_truthy).unwrap_or(false) { 1 } else { 0 }),
            json!(now),
            json!(now),
        ],
    );
    if let Err(e) = res {
        if crate::db::rows::err_unique_conflict(&e) {
            return Err(CoreError::new(409, "相同类型的管理端地址（endpoint）已存在，可改用批量导入覆盖更新"));
        }
        return Err(e);
    }
    upsert_node_state(
        conn,
        &id,
        &json!({
            "status": "unknown",
            "capabilities": serde_json::to_value(default_capabilities(kind, ssh_enabled)).unwrap_or(Value::Null),
        }),
    )?;
    Ok(id)
}

fn update_deploy_node_record(
    conn: &Connection,
    security: &crate::security::SecurityContext,
    raw: &Map<String, Value>,
    input: &Map<String, Value>,
) -> CoreResult<()> {
    let kind = if raw.get("kind").and_then(Value::as_str) == Some("frps") { "frps" } else { "frpc" };
    let name = if input.contains_key("name") { str_or_empty(input.get("name")).trim().to_string() } else { str_or_empty(raw.get("name")) };
    if name.is_empty() {
        return Err(CoreError::bad_request("节点名称不能为空"));
    }
    let endpoint = if input.contains_key("endpoint") {
        normalize_base_url(&str_or_empty(input.get("endpoint")))?
    } else {
        str_or_empty(raw.get("endpoint"))
    };
    let has_group_input = input.contains_key("clusterId") || input.contains_key("groupId") || input.contains_key("group");
    let cluster_id = if has_group_input {
        resolve_cluster_for_node_inline(conn, input, false, None)?
    } else {
        str_or_empty(raw.get("cluster_id"))
    };

    let upstream_node_id = if input.contains_key("upstreamNodeId") {
        input.get("upstreamNodeId").filter(|v| js_truthy(v)).map(js_string)
    } else {
        raw.get("upstream_node_id").filter(|v| js_truthy(v)).map(js_string)
    };
    if let Some(up) = &upstream_node_id {
        let found = get_one(conn, "SELECT id FROM nodes WHERE id = ? AND kind = 'frps'", &[json!(up)])?;
        if found.is_none() {
            return Err(CoreError::bad_request("指定的上游 frps 节点不存在"));
        }
    }

    let server_port = if input.contains_key("serverPort") {
        opt_clamped_port(input.get("serverPort"), false)
    } else {
        raw.get("server_port").and_then(|v| v.as_i64())
    };
    let timeout_ms = if input.contains_key("timeoutMs") {
        let n = input.get("timeoutMs").map(js_to_number).unwrap_or(f64::NAN);
        let n = if n.is_finite() && n != 0.0 { n } else { 6000.0 };
        js_round(n).clamp(1000.0, 30000.0) as i64
    } else {
        raw.get("timeout_ms").and_then(|v| v.as_i64()).unwrap_or(6000)
    };
    let ssh_enabled = input.get("sshEnabled").map(js_truthy).unwrap_or(false);
    let config_path = if ssh_enabled {
        let cp = if input.contains_key("configPath") { str_or_empty(input.get("configPath")) } else { str_or_empty(raw.get("config_path")) };
        validate_ssh_config_path(&cp, kind)?
    } else {
        str_or_empty(input.get("configPath").or_else(|| raw.get("config_path")))
    };
    let service_name = if ssh_enabled {
        let sv = if input.contains_key("serviceName") { str_or_empty(input.get("serviceName")) } else { str_or_empty(raw.get("service_name")) };
        validate_service_name_input(&sv, kind)?
    } else {
        str_or_empty(input.get("serviceName").or_else(|| raw.get("service_name")))
    };

    let pw_enc = match input.get(PW_KEY).filter(|v| js_truthy(v)) {
        Some(v) => encrypt_secret(&js_string(v), security)?,
        None => str_or_empty(raw.get("password_enc")),
    };
    let ssh_pw_enc = match input.get("sshPassword").filter(|v| js_truthy(v)) {
        Some(v) => encrypt_secret(&js_string(v), security)?,
        None => str_or_empty(raw.get("ssh_password_enc")),
    };
    let ssh_key_enc = match input.get("sshPrivateKey").filter(|v| js_truthy(v)) {
        Some(v) => encrypt_secret(&js_string(v), security)?,
        None => str_or_empty(raw.get("ssh_key_enc")),
    };
    let ssh_auth_type = match input.get("sshAuthType").and_then(Value::as_str) {
        Some("key") => "key",
        Some(PW_KEY) => PW_KEY,
        _ => raw.get("ssh_auth_type").and_then(Value::as_str).unwrap_or(PW_KEY),
    };
    let tags_json = if input.contains_key("tags") {
        serde_json::to_string(&parse_tags(input.get("tags"))).unwrap_or_else(|_| "[]".into())
    } else {
        str_or_empty(raw.get("tags_json"))
    };
    let ssh_port = if input.contains_key("sshPort") {
        let n = input.get("sshPort").map(js_to_number).unwrap_or(f64::NAN);
        if n.is_finite() && n != 0.0 { n.clamp(1.0, 65535.0) as i64 } else { 22 }
    } else {
        raw.get("ssh_port").and_then(|v| v.as_i64()).unwrap_or(22)
    };

    let res = run_sql(
        conn,
        "UPDATE nodes SET
          cluster_id = ?1, name = ?2, endpoint = ?3, username = ?4, password_enc = ?5, tls_skip_verify = ?6, timeout_ms = ?7,
          server_addr = ?8, server_port = ?9, client_id = ?10, upstream_node_id = ?11, tags_json = ?12,
          ssh_enabled = ?13, ssh_host = ?14, ssh_port = ?15, ssh_user = ?16, ssh_auth_type = ?17, ssh_password_enc = ?18, ssh_key_enc = ?19,
          config_path = ?20, service_name = ?21, use_sudo = ?22, updated_at = ?23
         WHERE id = ?24",
        &[
            json!(cluster_id),
            json!(name),
            json!(endpoint),
            json!(if input.contains_key("username") { str_or_empty(input.get("username")) } else { str_or_empty(raw.get("username")) }),
            json!(pw_enc),
            json!(if input.get("tlsSkipVerify").map(js_truthy).unwrap_or(false) { 1 } else { 0 }),
            json!(timeout_ms),
            json!(if input.contains_key("serverAddr") { str_or_empty(input.get("serverAddr")).trim() } else { str_or_empty(raw.get("server_addr")) }),
            server_port.map(|p| json!(p)).unwrap_or(Value::Null),
            json!(if input.contains_key("clientId") { str_or_empty(input.get("clientId")).trim() } else { str_or_empty(raw.get("client_id")) }),
            upstream_node_id.map(|u| json!(u)).unwrap_or(Value::Null),
            json!(tags_json),
            json!(if ssh_enabled { 1 } else { 0 }),
            json!(if input.contains_key("sshHost") { str_or_empty(input.get("sshHost")).trim() } else { str_or_empty(raw.get("ssh_host")) }),
            json!(ssh_port),
            json!(if input.contains_key("sshUser") { str_or_empty(input.get("sshUser")).trim() } else { str_or_empty(raw.get("ssh_user")) }),
            json!(ssh_auth_type),
            json!(ssh_pw_enc),
            json!(ssh_key_enc),
            json!(config_path),
            json!(service_name),
            json!(if input.get("useSudo").map(js_truthy).unwrap_or(false) { 1 } else { 0 }),
            json!(now_iso()),
            json!(str_or_empty(raw.get("id"))),
        ],
    );
    if let Err(e) = res {
        if crate::db::rows::err_unique_conflict(&e) {
            return Err(CoreError::new(409, "相同类型的管理端地址（endpoint）已被其他节点使用"));
        }
        return Err(e);
    }
    Ok(())
}

pub fn routes() -> Vec<(&'static str, &'static str, HandlerFn)> {
    vec![
        ("POST", "/nodes/deploy/plan", boxed_handler(deploy_plan_route)),
        ("POST", "/nodes/deploy", boxed_handler(deploy_route)),
    ]
}

async fn deploy_plan_route(core: Arc<RuntimeCore>, _ctx: RequestContext, req: ApiRequest) -> CoreResult<ApiResponse> {
    let raw = Value::Object(body_obj(&req.body));
    let resolved: CoreResult<ResolvedSshDeployParams> = core
        .db
        .run(move |conn| {
            let enriched = enrich_ssh_deploy_body(conn, &raw)?;
            resolve_ssh_deploy_params(&enriched)
        })
        .await
        .and_then(|r| r);
    match resolved {
        Ok(params) => {
            let plan = build_deploy_plan(&params).map_err(|e| CoreError::bad_request(e.message))?;
            Ok(ApiResponse::ok(plan))
        }
        Err(e) => Err(CoreError::bad_request(e.message)),
    }
}

fn insert_named_step(id: &str, label: &str, status: &str, message: impl Into<String>) -> Value {
    json!({ "id": id, "label": label, "status": status, "message": message.into() })
}

async fn deploy_route(core: Arc<RuntimeCore>, ctx: RequestContext, req: ApiRequest) -> CoreResult<ApiResponse> {
    let raw_map = body_obj(&req.body);
    let raw_val = Value::Object(raw_map.clone());

    let resolved: CoreResult<ResolvedSshDeployParams> = core
        .db
        .run(move |conn| {
            let enriched = enrich_ssh_deploy_body(conn, &raw_val)?;
            resolve_ssh_deploy_params(&enriched)
        })
        .await
        .and_then(|r| r);
    let params = match resolved {
        Ok(p) => p,
        Err(e) => return Err(CoreError::bad_request(e.message)),
    };

    let ssh_opts = SshConnectOptions {
        host: params.ssh_host.clone(),
        port: params.ssh_port,
        username: params.ssh_user.clone(),
        password: if params.ssh_auth_type == PW_KEY { params.ssh_password.clone() } else { String::new() },
        private_key: if params.ssh_auth_type == "key" { params.ssh_private_key.clone() } else { String::new() },
        passphrase: String::new(),
        timeout_ms: None,
    };

    let outcome = execute_ssh_deploy(
        &params,
        &ssh_opts,
        core.ssh_executor().as_ref(),
        DeployRunOptions {
            cancel: Some(core.cancel.child_token()),
        },
    )
    .await;

    let mut steps: Vec<Value> = outcome
        .steps
        .iter()
        .map(|s| json!({ "id": s.id, "label": s.label, "status": s.status, "message": s.message }))
        .collect();

    let mut result = Map::new();
    result.insert("ok".into(), json!(outcome.ok));
    result.insert("message".into(), json!(outcome.message));
    result.insert("kind".into(), json!(params.kind));
    result.insert("version".into(), json!(params.version));
    if let Some(a) = &outcome.arch {
        result.insert("arch".into(), json!(a));
    }
    if let Some(o) = &outcome.os {
        result.insert("os".into(), json!(o));
    }
    if let Some(m) = &outcome.machine {
        result.insert("machine".into(), json!(m));
    }
    result.insert("binaryPath".into(), json!(params.binary_path));
    result.insert("configPath".into(), json!(params.config_path));
    result.insert("serviceName".into(), json!(params.service_name));
    if let Some(u) = &outcome.download_url {
        result.insert("downloadUrl".into(), json!(u));
    }
    result.insert("webServerPort".into(), json!(params.web_server_port));
    result.insert("webServerUser".into(), json!(params.web_server_user));
    result.insert("endpoint".into(), json!(params.endpoint));
    if params.web_server_password_generated {
        result.insert("generatedWebServerPassword".into(), json!(params.web_server_password));
    }
    if let Some(o) = &outcome.output {
        result.insert("output".into(), o.clone());
    }

    let actor_id = ctx.user.as_ref().map(|u| u.id.clone()).unwrap_or_default();
    let actor_name = ctx.username();
    let audit_base = json!({
        "userId": if actor_id.is_empty() { Value::Null } else { json!(actor_id) },
        "username": actor_name,
        "action": "node.deploy",
        "resourceType": "node",
        "targetName": params.name,
        "ip": LOCAL_IP,
    });

    if !outcome.ok {
        let detail_raw = format!(
            "SSH 部署 {} v{} 到 {}@{}:{} 失败：{}",
            params.kind, params.version, params.ssh_user, params.ssh_host, params.ssh_port, outcome.message
        );
        let detail = utf16_prefix(&detail_raw, 500);
        let mut entry = audit_base.as_object().cloned().unwrap_or_default();
        entry.insert("status".into(), json!("failed"));
        entry.insert("detail".into(), json!(detail));
        core.db.run(move |conn| write_audit(conn, &Value::Object(entry)).map(|_| ())).await?;
        result.insert("steps".into(), Value::Array(steps));
        return Ok(ApiResponse::ok(Value::Object(result)));
    }

    let mut node_id: Option<String> = None;
    let mut adopted = String::new();

    if params.auto_adopt {
        let p = params.clone();
        let security = core.security.clone();
        let adopt_res: CoreResult<(String, String)> = core
            .db
            .run(move |conn| {
                let existing = get_one(
                    conn,
                    "SELECT * FROM nodes WHERE endpoint = ? AND kind = ?",
                    &[json!(p.endpoint), json!(p.kind)],
                )?;
                let c_from_raw = match raw_map.get("clusterId") {
                    None | Some(Value::Null) => raw_map.get("group"),
                    other => other,
                };
                let mut cluster_text = str_nullish_empty(c_from_raw).trim().to_string();
                if cluster_text.is_empty() {
                    let first = get_one(conn, "SELECT id FROM clusters ORDER BY created_at ASC LIMIT 1", &[])?;
                    cluster_text = first.map(|r| str_or_empty(r.get("id"))).unwrap_or_default().trim().to_string();
                }
                if cluster_text.is_empty() {
                    cluster_text = uuid();
                    run_sql(
                        conn,
                        "INSERT INTO clusters (id, name, code, environment, region, description, color, tags_json, is_demo, created_at)
                         VALUES (?, ?, '', '', '', '', ?, '[]', 0, ?)",
                        &[json!(cluster_text), json!(DEFAULT_CLUSTER_NAME), json!(PALETTE_FIRST), json!(now_iso())],
                    )?;
                }
                let input = build_node_insert_update_input(&p, &cluster_text);
                if let Some(ex) = existing {
                    let id = str_or_empty(ex.get("id"));
                    update_deploy_node_record(conn, &security, &ex, &input)?;
                    Ok((id, "updated".to_string()))
                } else {
                    let id = insert_deploy_node_record(conn, &security, &input)?;
                    Ok((id, "created".to_string()))
                }
            })
            .await
            .and_then(|r| r);

        match adopt_res {
            Ok((id, mode)) => {
                node_id = Some(id);
                adopted = mode;
                result.insert("adopted".into(), json!(adopted));
                let verb = if adopted == "updated" { "已更新" } else { "已接入" };
                steps.push(insert_named_step(
                    "adopt",
                    "纳入面板管理",
                    "ok",
                    format!("{verb}节点 {}（{}）", params.name, params.endpoint),
                ));
            }
            Err(e) => {
                steps.push(insert_named_step("adopt", "纳入面板管理", "failed", &e.message));
                result.insert("ok".into(), json!(false));
                result.insert("message".into(), json!(format!("{}，但自动纳管失败：{}", outcome.message, e.message)));
            }
        }
    } else {
        steps.push(insert_named_step("adopt", "纳入面板管理", "skipped", "已关闭自动纳管"));
    }

    if let Some(nid) = &node_id {
        let mut probe_ok = false;
        let mut probe_message = String::new();
        let mut latency: Option<i64> = None;
        if let Some(trigger) = core.node_probe_trigger() {
            for attempt in 0..3 {
                if attempt > 0 {
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(1000)) => {}
                        _ = core.cancel.cancelled() => break,
                    }
                }
                match trigger.refresh_node(nid, false).await {
                    Ok(r) => {
                        probe_ok = r.get("ok").map(js_truthy).unwrap_or(false);
                        probe_message = str_or_empty(r.get("message"));
                        latency = r
                            .get("node")
                            .and_then(|n| n.get("latencyMs"))
                            .filter(|v| !v.is_null())
                            .map(|v| js_to_number(v) as i64);
                    }
                    Err(e) => {
                        probe_ok = false;
                        probe_message = e.message;
                        latency = None;
                    }
                }
                if probe_ok {
                    break;
                }
            }
        } else {
            probe_ok = true;
            probe_message = "探测成功".to_string();
            latency = None;
        }

        result.insert("probe".into(), json!({ "ok": probe_ok, "message": probe_message, "latencyMs": latency }));
        let nid_owned = nid.clone();
        let node_dto = core.db.run(move |conn| get_node_dto(conn, &nid_owned)).await?;
        if let Some(dto) = node_dto {
            result.insert("node".into(), serde_json::to_value(dto)?);
        }

        let step_msg = if probe_ok {
            match latency {
                Some(l) => format!("管理接口可达，延迟 {l} ms"),
                None => "管理接口可达".to_string(),
            }
        } else {
            let pm = if probe_message.is_empty() { "连接失败" } else { probe_message.as_str() };
            format!("服务已启动，但管理接口暂不可达：{pm}（请检查防火墙或 endpoint 地址）")
        };
        steps.push(insert_named_step("probe", "探测管理接口", if probe_ok { "ok" } else { "failed" }, step_msg));

        let msg = if probe_ok {
            let verb = if adopted == "updated" { "更新" } else { "纳入" };
            format!("{}，已{verb}面板管理", outcome.message)
        } else {
            let pm = if probe_message.is_empty() { "连接失败" } else { probe_message.as_str() };
            format!("{}，节点已纳管；管理接口探测未通过：{pm}（请检查防火墙或 endpoint）", outcome.message)
        };
        result.insert("message".into(), json!(msg));

        core.broadcast("nodes");
        core.broadcast("overview");
        core.broadcast("topology");
    }

    let result_ok = result.get("ok").and_then(Value::as_bool).unwrap_or(false);
    let suffix = if node_id.is_some() {
        format!("，已{}面板节点", if adopted == "updated" { "更新" } else { "接入" })
    } else {
        String::new()
    };
    let final_detail = format!(
        "SSH 部署 {} v{} 到 {}@{}:{}（{}，{}，服务 {}）{}",
        params.kind, params.version, params.ssh_user, params.ssh_host, params.ssh_port, params.binary_path, params.config_path, params.service_name, suffix
    );
    let mut entry = audit_base.as_object().cloned().unwrap_or_default();
    entry.insert("status".into(), json!(if result_ok { "success" } else { "failed" }));
    entry.insert("detail".into(), json!(final_detail));
    if let Some(nid) = &node_id {
        entry.insert("resourceId".into(), json!(nid));
    }
    core.db.run(move |conn| write_audit(conn, &Value::Object(entry)).map(|_| ())).await?;

    result.insert("steps".into(), Value::Array(steps));
    Ok(ApiResponse::ok(Value::Object(result)))
}
