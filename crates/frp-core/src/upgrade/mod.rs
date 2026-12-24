//! Pure Rust port of `server/frp/upgrade.ts`.
//!
//! Signatures (TS names in parentheses):
//! - `DEFAULT_UPGRADE_DOWNLOAD_BASE: &str` (`DEFAULT_UPGRADE_DOWNLOAD_BASE`)
//! - `UPGRADE_EXEC_TIMEOUT_MS: u64` (`UPGRADE_EXEC_TIMEOUT_MS`)
//! - `normalize_frp_version(raw: &Value) -> CoreResult<String>` (`normalizeFrpVersion`)
//! - `assert_safe_unix_binary_path(file_path: &str, kind: Option<&str>) -> CoreResult<String>` (`assertSafeUnixBinaryPath`)
//! - `validate_upgrade_download_base(raw: &Value) -> CoreResult<String>` (`validateUpgradeDownloadBase`)
//! - `build_upgrade_download_url(template: &str, ctx: &Value) -> CoreResult<String>` (`buildUpgradeDownloadUrl`)
//! - `frp_arch_from_machine(machine: &str) -> CoreResult<String>` (`frpArchFromMachine`)
//! - `extract_binary_from_exec_start(exec_start_line: &str, kind: &str) -> String` (`extractBinaryFromExecStart`)
//! - `build_upgrade_detect_command(kind: &str, service_name: &str, use_sudo: bool) -> CoreResult<String>` (`buildUpgradeDetectCommand`)
//! - `build_upgrade_install_command(opts: &Value) -> CoreResult<String>` (`buildUpgradeInstallCommand`)
//! - `resolve_upgrade_params(params: &Value, node: &Value) -> CoreResult<ResolvedUpgradeParams>` (`resolveUpgradeParams`)
//! - `upgrade_node_service(db: &DbHandle, conn: &NodeConnInput, params: &Value, executor: &dyn SshExecutor, options: UpgradeRunOptions) -> UpgradeNodeResult` (`upgradeNodeService`)
//! - `upgrade_node_service_with_core(core: &RuntimeCore, conn: &NodeConnInput, params: &Value, options: UpgradeRunOptions) -> UpgradeNodeResult`
//!
//! Demo branch: `upgradeNodeService` in `server/frp/upgrade.ts` dispatches demo nodes
//! (`conn.isDemo || conn.endpoint.startsWith("demo://")`) to `upgradeDemoNode`. That demo simulation
//! is implemented inline in `upgrade_node_service` (`upgrade_demo_node_simulated`) and persists the
//! new version to `node_states` via `upsert_node_state` (demo runtime in-memory registry lives in
//! `demo/runtime.rs`; persistent state and offline flag come from `node_states`).

use crate::db::rows::{get_node_state_row, upsert_node_state};
use crate::db::{DbHandle, NodeConnInput};
use crate::error::{CoreError, CoreResult};
use crate::jsutil::{js_truthy, str_nullish_empty, str_or_empty, utf16_prefix};
use crate::runtime::RuntimeCore;
use crate::ssh::{assert_safe_service_name, shell_quote, ExecResult, SshConnectOptions, SshExecutor};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::future;
use std::sync::LazyLock;
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use url::Url;

pub const DEFAULT_UPGRADE_DOWNLOAD_BASE: &str = "https://github.com/fatedier/frp/releases/download/v{{version}}";
pub const UPGRADE_EXEC_TIMEOUT_MS: u64 = 115_000;

/// Default simulated version in `server/demo.ts` (`DEMO_VERSION`) when node_states has no version.
const DEMO_DEFAULT_VERSION: &str = "0.61.1";

static VERSION_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$").expect("version regex")
});
static UNIX_BINARY_PATH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/[A-Za-z0-9._/-]+$").expect("binary path regex"));
static BINARY_BASE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^frp[cs](?:[._-].*)?$").expect("binary base regex"));
static DOWNLOAD_URL_TEMPLATE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{\{[\s\u{feff}]*(version|arch|kind|asset)[\s\u{feff}]*\}\}").expect("template regex"));
static ASSET_PLACEHOLDER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{\{[\s\u{feff}]*asset[\s\u{feff}]*\}\}").expect("asset regex"));
static ARCH_IDENT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z0-9]+$").expect("arch regex"));
static MARKER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(FRP_[A-Z_]+)=(.*)$").expect("marker regex"));

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedUpgradeParams {
    pub version: String,
    pub binary_path: String,
    pub download_base_url: String,
    pub restart: bool,
    pub use_sudo: bool,
    pub service_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct UpgradeNodeResult {
    pub ok: bool,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<Value>,
}

impl UpgradeNodeResult {
    fn fail(message: impl Into<String>) -> Self {
        Self {
            ok: false,
            message: message.into(),
            output: None,
        }
    }
}

/// Options controlling timeout and cooperative cancellation of `upgrade_node_service`.
/// `timeout_ms == 0` uses `UPGRADE_EXEC_TIMEOUT_MS` for the install step (detect stays 15000 ms).
#[derive(Debug, Clone, Default)]
pub struct UpgradeRunOptions {
    pub timeout_ms: u64,
    pub cancel: Option<CancellationToken>,
}

pub(crate) fn field<'a>(obj: &'a Value, key: &str) -> &'a Value {
    obj.get(key).unwrap_or(&Value::Null)
}

/// JS whitespace (`\s`) including BOM; used for regex character classes.
pub(crate) fn is_js_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}'
}

pub(crate) fn has_js_space_or_control(s: &str) -> bool {
    s.chars().any(|c| is_js_space(c) || (c as u32) < 0x20 || (c as u32) == 0x7f)
}

pub(crate) fn has_control_char(s: &str) -> bool {
    s.chars().any(|c| (c as u32) < 0x20 || (c as u32) == 0x7f)
}

/// UTF-16 code-unit slice from the end, matching JS `str.slice(-max_units)`.
pub(crate) fn utf16_suffix(s: &str, max_units: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().collect();
    let start = units.len().saturating_sub(max_units);
    String::from_utf16_lossy(&units[start..])
}

pub(crate) fn parse_markers(output: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for line in output.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if let Some(cap) = MARKER_RE.captures(line) {
            out.insert(cap[1].to_string(), cap[2].trim().to_string());
        }
    }
    out
}

pub(crate) fn last_error_line(text: &str) -> String {
    let lines: Vec<&str> = text
        .split('\n')
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect();
    match lines.last() {
        Some(last) => utf16_prefix(last, 300),
        None => String::new(),
    }
}

pub(crate) fn non_empty(s: &str) -> Option<String> {
    if s.is_empty() {
        None
    } else {
        Some(s.to_string())
    }
}

pub fn normalize_frp_version(raw: &Value) -> CoreResult<String> {
    let s = str_nullish_empty(Some(raw));
    let trimmed = s.trim();
    let v = if let Some(rest) = trimmed.strip_prefix('v').or_else(|| trimmed.strip_prefix('V')) {
        rest
    } else {
        trimmed
    };
    if v.is_empty() {
        return Err(CoreError::bad_request("请填写目标版本号 version（例如 0.61.0）"));
    }
    if !VERSION_RE.is_match(v) {
        return Err(CoreError::bad_request(format!(
            "版本号格式不合法：{v}（需为 0.61.0 形式的语义化版本号，不支持 latest）"
        )));
    }
    Ok(v.to_string())
}

pub fn assert_safe_unix_binary_path(file_path: &str, kind: Option<&str>) -> CoreResult<String> {
    let p = file_path.trim();
    if !UNIX_BINARY_PATH_RE.is_match(p) || p.contains("..") || p.ends_with('/') || p.contains("//") {
        return Err(CoreError::bad_request(
            "二进制文件路径不合法：必须为以 / 开头、不包含 .. 的安全绝对路径",
        ));
    }
    let base = p.rsplit('/').next().unwrap_or("");
    if !BINARY_BASE_RE.is_match(base) {
        let shown = if base.is_empty() { "(空)" } else { base };
        return Err(CoreError::bad_request(format!(
            "二进制文件名不合法：{shown}（文件名需为 frpc / frps，可带版本后缀）"
        )));
    }
    if let Some(k) = kind.filter(|k| !k.is_empty()) {
        if !base.starts_with(k) {
            return Err(CoreError::bad_request(format!(
                "二进制文件路径与节点类型不匹配：{k} 节点不能使用 {base}"
            )));
        }
    }
    Ok(p.to_string())
}

pub fn validate_upgrade_download_base(raw: &Value) -> CoreResult<String> {
    let s = str_nullish_empty(Some(raw));
    let st = s.trim();
    let t = if st.is_empty() { DEFAULT_UPGRADE_DOWNLOAD_BASE } else { st };
    if t.encode_utf16().count() > 600 {
        return Err(CoreError::bad_request("下载地址模板过长（最多 600 字符）"));
    }
    let forbidden = ['"', '\'', '`', '$', '\\', ';', '|', '<', '>', '(', ')'];
    if t
        .chars()
        .any(|c| is_js_space(c) || forbidden.contains(&c) || (c as u32) < 0x20 || (c as u32) == 0x7f)
    {
        return Err(CoreError::bad_request(
            "下载地址模板不能包含空白、引号或 shell 特殊字符",
        ));
    }
    let sample = DOWNLOAD_URL_TEMPLATE_RE.replace_all(t, |caps: &regex::Captures<'_>| match &caps[1] {
        "asset" => "frp_0.61.0_linux_amd64.tar.gz",
        "arch" => "amd64",
        "kind" => "frpc",
        _ => "0.61.0",
    });
    if sample.contains("{{") || sample.contains("}}") {
        return Err(CoreError::bad_request(
            "下载地址模板包含不支持的占位符（仅支持 {{version}} / {{arch}} / {{kind}} / {{asset}}）",
        ));
    }
    let parsed = Url::parse(&sample).map_err(|_| CoreError::bad_request("下载地址模板不是合法的 URL"))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(CoreError::bad_request("下载地址仅支持 http / https 协议"));
    }
    if parsed.host_str().unwrap_or("").is_empty() {
        return Err(CoreError::bad_request("下载地址模板缺少主机名"));
    }
    Ok(t.to_string())
}

pub fn build_upgrade_download_url(template: &str, ctx: &Value) -> CoreResult<String> {
    let t = validate_upgrade_download_base(&Value::String(template.to_string()))?;
    let rendered = DOWNLOAD_URL_TEMPLATE_RE.replace_all(&t, |caps: &regex::Captures<'_>| {
        str_nullish_empty(ctx.get(&caps[1]))
    });
    if ASSET_PLACEHOLDER_RE.is_match(&t) {
        return Ok(rendered.into_owned());
    }
    let asset = str_nullish_empty(ctx.get("asset"));
    Ok(format!("{}/{}", rendered.trim_end_matches('/'), asset))
}

pub fn resolve_upgrade_params(params: &Value, node: &Value) -> CoreResult<ResolvedUpgradeParams> {
    if !node.get("sshEnabled").map(js_truthy).unwrap_or(false) {
        return Err(CoreError::bad_request(
            "未开启 SSH 托管：仅支持已纳管且开启 SSH 的 frps / frpc 节点远程升级（未纳管节点无法处理）",
        ));
    }
    let version = normalize_frp_version(field(params, "version"))?;
    let binary_path_raw = str_nullish_empty(Some(field(params, "binaryPath")));
    let binary_path_trim = binary_path_raw.trim();
    let kind_str = node.get("kind").and_then(Value::as_str);
    let binary_path = if !binary_path_trim.is_empty() {
        assert_safe_unix_binary_path(binary_path_trim, kind_str)?
    } else {
        String::new()
    };
    let download_base_url = validate_upgrade_download_base(field(params, "downloadBaseUrl"))?;
    let restart = match params.get("restart") {
        None | Some(Value::Null) => true,
        Some(Value::String(s)) if s.is_empty() => true,
        Some(Value::Bool(false)) => false,
        Some(Value::String(s)) if s == "false" || s == "0" => false,
        Some(Value::Number(n)) if n.as_f64() == Some(0.0) => false,
        Some(_) => true,
    };
    let use_sudo = match params.get("useSudo") {
        None | Some(Value::Null) => node.get("useSudo").map(js_truthy).unwrap_or(false),
        Some(Value::String(s)) if s.is_empty() => node.get("useSudo").map(js_truthy).unwrap_or(false),
        Some(Value::Bool(true)) => true,
        Some(Value::String(s)) if s == "true" => true,
        Some(_) => false,
    };
    let svc_raw = str_or_empty(node.get("serviceName"));
    let svc_trim = svc_raw.trim();
    let service_name_raw = if !svc_trim.is_empty() { svc_trim } else { node.get("kind").and_then(Value::as_str).unwrap_or("") };
    let service_name = assert_safe_service_name(service_name_raw)?;

    Ok(ResolvedUpgradeParams {
        version,
        binary_path,
        download_base_url,
        restart,
        use_sudo,
        service_name,
    })
}

pub fn frp_arch_from_machine(machine: &str) -> CoreResult<String> {
    let m = machine.trim().to_lowercase();
    let arch = match m.as_str() {
        "x86_64" | "amd64" => "amd64",
        "aarch64" | "arm64" => "arm64",
        "armv7l" | "armv7" | "armv6l" | "arm" => "arm",
        "i386" | "i686" | "386" => "386",
        "riscv64" => "riscv64",
        "loongarch64" | "loong64" => "loong64",
        _ => {
            let shown = if machine.is_empty() { "未知" } else { machine };
            return Err(CoreError::bad_request(format!(
                "不支持的 CPU 架构：{shown}（无法匹配 frp 官方发布包）"
            )));
        }
    };
    Ok(arch.to_string())
}

pub fn extract_binary_from_exec_start(exec_start_line: &str, kind: &str) -> String {
    if exec_start_line.is_empty() {
        return String::new();
    }
    let trimmed = exec_start_line.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let no_prefix = trimmed.trim_start_matches(|c| matches!(c, '-' | '@' | ':' | '+' | '!'));
    let line = no_prefix.trim();
    if line.is_empty() {
        return String::new();
    }
    let mut token = String::new();
    if let Some(first) = line.chars().next().filter(|c| *c == '"' || *c == '\'') {
        let rest = &line[first.len_utf8()..];
        if let Some(end) = rest.find(first) {
            token = rest[..end].to_string();
        }
    } else if let Some(first_tok) = line.split_whitespace().next() {
        token = first_tok.to_string();
    }
    if !token.starts_with('/') {
        return String::new();
    }
    let base = token.rsplit('/').next().unwrap_or("");
    if !base.starts_with(kind) {
        return String::new();
    }
    assert_safe_unix_binary_path(&token, Some(kind)).unwrap_or_default()
}

pub fn build_upgrade_detect_command(kind: &str, service_name: &str, use_sudo: bool) -> CoreResult<String> {
    let svc = assert_safe_service_name(service_name)?;
    let sudo = if use_sudo { "sudo -n " } else { "" };
    Ok([
        r#"echo "FRP_OS=$(uname -s 2>/dev/null || echo unknown)""#.to_string(),
        r#"echo "FRP_ARCH=$(uname -m 2>/dev/null || echo unknown)""#.to_string(),
        "if command -v systemctl >/dev/null 2>&1; then".to_string(),
        format!("  {sudo}systemctl cat {} 2>/dev/null | sed -n 's/^ExecStart=//p' | tail -n 1 | sed 's/^/FRP_EXEC=/'", shell_quote(&svc)),
        "fi".to_string(),
        format!("for cand in \"$(command -v {kind} 2>/dev/null || true)\" /usr/local/bin/{kind} /usr/bin/{kind} /usr/local/sbin/{kind} /usr/sbin/{kind} /opt/frp/{kind} /usr/local/frp/{kind} /opt/frp/bin/{kind} /usr/lib/frp/{kind}; do"),
        r#"  if [ -n "$cand" ] && [ -f "$cand" ] && [ -x "$cand" ]; then echo "FRP_BIN=$cand"; break; fi"#.to_string(),
        "done".to_string(),
        "exit 0".to_string(),
    ]
    .join("\n"))
}

pub fn build_upgrade_install_command(opts: &Value) -> CoreResult<String> {
    let version = normalize_frp_version(field(opts, "version"))?;
    let arch_raw = str_or_empty(Some(field(opts, "arch")));
    let arch = arch_raw.trim();
    if !ARCH_IDENT_RE.is_match(arch) {
        return Err(CoreError::bad_request(format!("发布包架构标识不合法：{arch}")));
    }
    let kind = if field(opts, "kind").as_str() == Some("frps") { "frps" } else { "frpc" };
    let url = str_or_empty(Some(field(opts, "url")));
    let url_bad = ['"', '\'', '`', '$', '\\'];
    if url.chars().any(|c| is_js_space(c) || url_bad.contains(&c)) {
        return Err(CoreError::bad_request("升级包下载地址包含非法字符"));
    }
    let binary_path = assert_safe_unix_binary_path(&str_nullish_empty(Some(field(opts, "binaryPath"))), Some(kind))?;
    let service_name = match field(opts, "serviceName").as_str() {
        Some(s) => assert_safe_service_name(s)?,
        None => return Err(CoreError::bad_request("系统服务名称不合法")),
    };
    let restart_flag = if js_truthy(field(opts, "restart")) { "1" } else { "0" };
    let sudo_line = if js_truthy(field(opts, "useSudo")) { "SUDO='sudo -n'" } else { "SUDO=''" };
    let q_url = shell_quote(&url);
    let q_bin = shell_quote(&binary_path);
    let q_kind = shell_quote(kind);
    let q_svc = shell_quote(&service_name);

    let lines: Vec<String> = vec![
        "set -eu".into(),
        sudo_line.into(),
        format!("BIN={q_bin}"),
        r#"TMPDIR=$(mktemp -d "${TMPDIR:-/tmp}/frp-upgrade.XXXXXX")"#.into(),
        r#"cleanup() { rm -rf "$TMPDIR" 2>/dev/null || true; }"#.into(),
        "trap cleanup EXIT".into(),
        r#"fail() { echo "FRP_ERROR=$1" >&2; exit "${2:-1}"; }"#.into(),
        r#"ARCHIVE="$TMPDIR/frp.tar.gz""#.into(),
        r#"echo "FRP_STEP=download""#.into(),
        "if command -v curl >/dev/null 2>&1; then".into(),
        format!(r#"  if ! curl -fsSL --connect-timeout 15 --max-time 90 --retry 1 -o "$ARCHIVE" {q_url}; then"#),
        format!(r#"    fail "下载升级包失败：{url}" 21"#),
        "  fi".into(),
        "elif command -v wget >/dev/null 2>&1; then".into(),
        format!(r#"  if ! wget -q -T 30 -O "$ARCHIVE" {q_url}; then"#),
        format!(r#"    fail "下载升级包失败：{url}" 21"#),
        "  fi".into(),
        "else".into(),
        r#"  fail "远端主机既没有 curl 也没有 wget，无法下载升级包" 20"#.into(),
        "fi".into(),
        r#"echo "FRP_STEP=extract""#.into(),
        r#"if ! tar -xzf "$ARCHIVE" -C "$TMPDIR" 2>/dev/null; then"#.into(),
        r#"  fail "解压升级包失败（tar -xzf）" 22"#.into(),
        "fi".into(),
        format!(r#"NEWBIN="$TMPDIR/frp_{version}_linux_{arch}/{kind}""#),
        r#"if [ ! -f "$NEWBIN" ]; then"#.into(),
        format!(r#"  NEWBIN=$(find "$TMPDIR" -maxdepth 4 -type f -name {q_kind} 2>/dev/null | head -n 1 || true)"#),
        "fi".into(),
        r#"if [ -z "$NEWBIN" ] || [ ! -f "$NEWBIN" ]; then"#.into(),
        format!(r#"  fail "升级包中未找到 {kind} 可执行文件" 23"#),
        "fi".into(),
        r#"if [ ! -f "$BIN" ]; then"#.into(),
        r#"  fail "目标二进制文件不存在：$BIN（可通过 binaryPath 参数显式指定）" 24"#.into(),
        "fi".into(),
        r#"cleanup_new() { $SUDO rm -f -- "$NEWTARGET" 2>/dev/null || true; }"#.into(),
        r#"echo "FRP_STEP=stage""#.into(),
        r#"NEWTARGET="$BIN.new""#.into(),
        r#"if ! $SUDO cp -f -- "$NEWBIN" "$NEWTARGET"; then"#.into(),
        r#"  fail "写入新二进制失败（请检查目标目录写权限与 sudo 权限）" 25"#.into(),
        "fi".into(),
        r#"if ! $SUDO chmod 0755 -- "$NEWTARGET"; then"#.into(),
        "  cleanup_new".into(),
        r#"  fail "设置新二进制执行权限失败" 26"#.into(),
        "fi".into(),
        "get_version() {".into(),
        "  if command -v timeout >/dev/null 2>&1; then".into(),
        r#"    timeout 5 "$1" --version 2>/dev/null | head -n 1 || true"#.into(),
        "  else".into(),
        r#"    "$1" --version 2>/dev/null | head -n 1 || true"#.into(),
        "  fi".into(),
        "}".into(),
        r#"NEWVER=$(get_version "$NEWTARGET")"#.into(),
        r#"echo "FRP_NEW_VERSION=$NEWVER""#.into(),
        r#"if [ -z "$NEWVER" ]; then"#.into(),
        "  cleanup_new".into(),
        r#"  fail "新版二进制无法正常执行（版本检测无输出），已放弃替换" 27"#.into(),
        "fi".into(),
        r#"case "$NEWVER" in"#.into(),
        format!("  *{version}*) ;;"),
        "  *)".into(),
        "    cleanup_new".into(),
        format!(r#"    fail "新版二进制版本校验不匹配：期望 {version}，实际 $NEWVER" 28"#),
        "    ;;".into(),
        "esac".into(),
        r#"echo "FRP_STEP=backup""#.into(),
        r#"OLDVER=$(get_version "$BIN")"#.into(),
        r#"echo "FRP_OLD_VERSION=$OLDVER""#.into(),
        r#"BACKUP="$BIN.bak-$(date +%Y%m%d%H%M%S)""#.into(),
        r#"if ! $SUDO cp -f -- "$BIN" "$BACKUP"; then"#.into(),
        "  cleanup_new".into(),
        r#"  fail "备份旧二进制失败，已放弃替换" 29"#.into(),
        "fi".into(),
        r#"echo "FRP_BACKUP=$BACKUP""#.into(),
        "rollback() {".into(),
        r#"  $SUDO cp -f -- "$BACKUP" "$BIN" 2>/dev/null || true"#.into(),
        r#"  $SUDO chmod 0755 -- "$BIN" 2>/dev/null || true"#.into(),
        format!(r#"  if [ "{restart_flag}" = "1" ]; then"#),
        format!("    $SUDO systemctl restart {q_svc} >/dev/null 2>&1 || true"),
        "  fi".into(),
        "}".into(),
        r#"echo "FRP_STEP=replace""#.into(),
        r#"if ! $SUDO mv -f -- "$NEWTARGET" "$BIN"; then"#.into(),
        "  cleanup_new".into(),
        r#"  fail "替换二进制失败，旧版本保持不变" 30"#.into(),
        "fi".into(),
        r#"AFTERVER=$(get_version "$BIN")"#.into(),
        r#"echo "FRP_AFTER_VERSION=$AFTERVER""#.into(),
        r#"case "$AFTERVER" in"#.into(),
        format!("  *{version}*) ;;"),
        "  *)".into(),
        "    rollback".into(),
        r#"    fail "替换后版本校验失败，已自动回滚旧版本二进制" 31"#.into(),
        "    ;;".into(),
        "esac".into(),
        format!(r#"if [ "{restart_flag}" = "1" ]; then"#),
        r#"  echo "FRP_STEP=restart""#.into(),
        format!("  if ! $SUDO systemctl restart {q_svc}; then"),
        "    rollback".into(),
        format!(r#"    fail "重启服务 {service_name} 失败，已自动回滚旧版本二进制" 32"#),
        "  fi".into(),
        "  sleep 1".into(),
        "  if command -v systemctl >/dev/null 2>&1; then".into(),
        format!("    if ! $SUDO systemctl is-active --quiet {q_svc}; then"),
        "      rollback".into(),
        format!(r#"      fail "服务 {service_name} 重启后未处于 active 状态，已自动回滚旧版本二进制" 33"#),
        "    fi".into(),
        "  fi".into(),
        "fi".into(),
        r#"echo "FRP_STEP=done""#.into(),
        r#"echo "FRP_DONE=1""#.into(),
    ];
    Ok(lines.join("\n"))
}

fn normalize_detected_binary(raw: &str, kind: &str) -> String {
    let p = raw.trim();
    if p.is_empty() {
        return String::new();
    }
    assert_safe_unix_binary_path(p, Some(kind)).unwrap_or_default()
}

/// Port of `getSshOpts` in `server/frp/service.ts` (with `timeout_ms` override for command execution).
pub fn ssh_opts_for_conn(conn: &NodeConnInput, timeout_ms: i64) -> SshConnectOptions {
    let default_host = Url::parse(&conn.endpoint)
        .ok()
        .and_then(|u| u.host_str().map(|h| {
            if h.contains(':') && !h.starts_with('[') { format!("[{h}]") } else { h.to_string() }
        }))
        .unwrap_or_default();
    let host = if !conn.ssh_host.is_empty() {
        conn.ssh_host.clone()
    } else if !default_host.is_empty() {
        default_host
    } else {
        "127.0.0.1".to_string()
    };
    SshConnectOptions {
        host,
        port: if conn.ssh_port != 0 { conn.ssh_port } else { 22 },
        username: if !conn.ssh_user.is_empty() { conn.ssh_user.clone() } else { "root".to_string() },
        password: conn.ssh_password.clone(),
        private_key: conn.ssh_private_key.clone(),
        passphrase: String::new(),
        timeout_ms: Some(timeout_ms),
    }
}

/// Run one remote command respecting executor timeout, Tokio wall-clock timeout, and cancellation.
/// Mirrors `execRemoteCommand` error semantics (`SSH 命令执行超时（{timeout}ms）` on timeout).
pub async fn exec_remote_with_limits(
    executor: &dyn SshExecutor,
    ssh: &SshConnectOptions,
    command: &str,
    timeout_ms: u64,
    cancel: Option<&CancellationToken>,
) -> CoreResult<ExecResult> {
    let cancelled = async {
        match cancel {
            Some(tok) => tok.cancelled().await,
            None => future::pending::<()>().await,
        }
    };
    tokio::select! {
        _ = cancelled => Err(CoreError::internal("操作已取消")),
        timed = tokio::time::timeout(Duration::from_millis(timeout_ms), executor.exec(ssh, command, timeout_ms)) => {
            match timed {
                Ok(res) => res,
                Err(_) => Err(CoreError::internal(format!("SSH 命令执行超时（{timeout_ms}ms）"))),
            }
        }
    }
}

fn upgrade_demo_node_simulated(db: &rusqlite::Connection, conn: &NodeConnInput, version: &str) -> CoreResult<UpgradeNodeResult> {
    let state = get_node_state_row(db, &conn.id)?;
    let prev_status = state
        .as_ref()
        .and_then(|r| r.get("status"))
        .map(str_or_empty_val)
        .unwrap_or_default();
    if prev_status == "offline" {
        return Ok(UpgradeNodeResult::fail("演示节点处于离线状态，无法执行远程升级"));
    }
    let previous_version = state
        .as_ref()
        .and_then(|r| r.get("version"))
        .map(str_or_empty_val)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEMO_DEFAULT_VERSION.to_string());
    let status = if prev_status.is_empty() { "online" } else { &prev_status };
    upsert_node_state(db, &conn.id, &json!({ "status": status, "version": version }))?;
    Ok(UpgradeNodeResult {
        ok: true,
        message: format!("演示节点 {} 已从 {} 升级到 {}（模拟）", conn.kind, previous_version, version),
        output: Some(json!({
            "simulated": true,
            "kind": conn.kind,
            "previousVersion": previous_version,
            "version": version,
            "binaryPath": format!("/usr/local/bin/{}", conn.kind),
            "backupPath": format!("/usr/local/bin/{}.bak-demo", conn.kind),
            "serviceName": if conn.service_name.is_empty() { &conn.kind } else { &conn.service_name },
            "restarted": true,
        })),
    })
}

fn str_or_empty_val(v: &Value) -> String {
    str_or_empty(Some(v))
}

/// Port of `upgradeNodeService` (`server/frp/upgrade.ts`).
pub async fn upgrade_node_service(
    db: &DbHandle,
    conn: &NodeConnInput,
    params: &Value,
    executor: &dyn SshExecutor,
    options: UpgradeRunOptions,
) -> UpgradeNodeResult {
    let node_meta = json!({
        "kind": conn.kind,
        "sshEnabled": conn.ssh_enabled,
        "serviceName": conn.service_name,
        "useSudo": conn.use_sudo,
    });
    let resolved = match resolve_upgrade_params(params, &node_meta) {
        Ok(r) => r,
        Err(e) => return UpgradeNodeResult::fail(e.message),
    };

    if conn.is_demo || conn.endpoint.starts_with("demo://") {
        let res = db.run({
            let conn = conn.clone();
            let version = resolved.version.clone();
            move |db_conn| upgrade_demo_node_simulated(db_conn, &conn, &version)
        })
        .await;
        return match res {
            Ok(r) => r,
            Err(e) => UpgradeNodeResult::fail(e.message),
        };
    }

    let detect_timeout: u64 = 15_000;
    let install_timeout: u64 = if options.timeout_ms > 0 { options.timeout_ms } else { UPGRADE_EXEC_TIMEOUT_MS };
    let detect_ssh = ssh_opts_for_conn(conn, detect_timeout as i64);
    let install_ssh = ssh_opts_for_conn(conn, install_timeout as i64);

    let inner: CoreResult<UpgradeNodeResult> = async {
        let detect_cmd = build_upgrade_detect_command(&conn.kind, &resolved.service_name, resolved.use_sudo)?;
        let detect_res = exec_remote_with_limits(
            executor,
            &detect_ssh,
            &detect_cmd,
            detect_timeout,
            options.cancel.as_ref(),
        )
        .await?;
        let marks = parse_markers(&detect_res.stdout);
        let os_name = marks.get("FRP_OS").cloned().unwrap_or_default();
        if !os_name.to_lowercase().starts_with("linux") {
            let shown = if os_name.is_empty() { "未知" } else { &os_name };
            return Ok(UpgradeNodeResult::fail(format!("仅支持 Linux 主机远程升级，当前系统：{shown}")));
        }
        let machine = marks.get("FRP_ARCH").cloned().unwrap_or_default();
        let arch = match frp_arch_from_machine(&machine) {
            Ok(a) => a,
            Err(e) => return Ok(UpgradeNodeResult::fail(e.message)),
        };

        let mut binary_path = resolved.binary_path.clone();
        if binary_path.is_empty() {
            let from_exec = extract_binary_from_exec_start(
                marks.get("FRP_EXEC").map(String::as_str).unwrap_or(""),
                &conn.kind,
            );
            binary_path = if !from_exec.is_empty() {
                from_exec
            } else {
                normalize_detected_binary(marks.get("FRP_BIN").map(String::as_str).unwrap_or(""), &conn.kind)
            };
        }
        if binary_path.is_empty() {
            return Ok(UpgradeNodeResult::fail(format!(
                "未能在目标主机自动定位 {} 二进制文件（已检查 systemd ExecStart 与常见 PATH），请在参数 binaryPath 中显式填写绝对路径",
                conn.kind
            )));
        }

        let asset = format!("frp_{}_linux_{}.tar.gz", resolved.version, arch);
        let download_url = match build_upgrade_download_url(
            &resolved.download_base_url,
            &json!({ "version": resolved.version, "arch": arch, "kind": conn.kind, "asset": asset }),
        ) {
            Ok(u) => u,
            Err(e) => return Ok(UpgradeNodeResult::fail(e.message)),
        };

        let script = build_upgrade_install_command(&json!({
            "version": resolved.version,
            "arch": arch,
            "kind": conn.kind,
            "url": download_url,
            "binaryPath": binary_path,
            "serviceName": resolved.service_name,
            "restart": resolved.restart,
            "useSudo": resolved.use_sudo,
        }))?;

        let res = exec_remote_with_limits(
            executor,
            &install_ssh,
            &script,
            install_timeout,
            options.cancel.as_ref(),
        )
        .await?;
        let out_marks = parse_markers(&res.stdout);
        let err_marks = parse_markers(&res.stderr);
        if res.code != 0 || out_marks.get("FRP_DONE").map(String::as_str) != Some("1") {
            let detail = non_empty(err_marks.get("FRP_ERROR").map(String::as_str).unwrap_or(""))
                .or_else(|| non_empty(&last_error_line(&res.stderr)))
                .or_else(|| non_empty(&last_error_line(&res.stdout)))
                .unwrap_or_else(|| format!("退出码 {}", res.code));
            let step_name = out_marks.get("FRP_STEP").cloned().unwrap_or_default();
            return Ok(UpgradeNodeResult {
                ok: false,
                message: format!("远程升级失败：{detail}"),
                output: Some(json!({
                    "code": res.code,
                    "step": step_name,
                    "binaryPath": binary_path,
                    "downloadUrl": download_url,
                    "stdout": utf16_suffix(&res.stdout, 4000),
                    "stderr": utf16_suffix(&res.stderr, 4000),
                })),
            });
        }

        let old_version = out_marks.get("FRP_OLD_VERSION").cloned().unwrap_or_default();
        let detected_version = out_marks
            .get("FRP_AFTER_VERSION")
            .filter(|s| !s.is_empty())
            .cloned()
            .unwrap_or_else(|| resolved.version.clone());
        let backup_path = out_marks.get("FRP_BACKUP").cloned().unwrap_or_default();
        let node_id = conn.id.clone();
        let target_version = resolved.version.clone();
        db.run(move |db_conn| {
            let state = get_node_state_row(db_conn, &node_id)?;
            let prev_status = state
                .as_ref()
                .and_then(|r| r.get("status"))
                .map(str_or_empty_val)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "online".to_string());
            upsert_node_state(db_conn, &node_id, &json!({ "status": prev_status, "version": target_version }))?;
            Ok(())
        })
        .await?;

        let old_part = if old_version.is_empty() { String::new() } else { format!("（原版本 {old_version}）") };
        let restart_part = if resolved.restart { " 并已重启服务" } else { "" };
        Ok(UpgradeNodeResult {
            ok: true,
            message: format!("{} 已升级到 {}{}{}", conn.kind, resolved.version, old_part, restart_part),
            output: Some(json!({
                "kind": conn.kind,
                "version": resolved.version,
                "previousVersion": old_version,
                "detectedVersion": detected_version,
                "os": os_name,
                "machine": machine,
                "arch": arch,
                "binaryPath": binary_path,
                "backupPath": backup_path,
                "downloadUrl": download_url,
                "serviceName": resolved.service_name,
                "restarted": resolved.restart,
                "useSudo": resolved.use_sudo,
            })),
        })
    }
    .await;

    match inner {
        Ok(r) => r,
        Err(e) => UpgradeNodeResult::fail(e.message),
    }
}

/// Convenience wrapper using `core.db` and `core.ssh_executor()`.
pub async fn upgrade_node_service_with_core(
    core: &RuntimeCore,
    conn: &NodeConnInput,
    params: &Value,
    options: UpgradeRunOptions,
) -> UpgradeNodeResult {
    let exec = core.ssh_executor();
    upgrade_node_service(&core.db, conn, params, exec.as_ref(), options).await
}
