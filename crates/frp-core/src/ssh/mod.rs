pub mod russh_client;

use crate::db::NodeConnInput;
use crate::error::{CoreError, CoreResult};
use base64::Engine as _;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;
use std::sync::Arc;

static CONFIG_PATH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/[a-zA-Z0-9._/-]+$").expect("valid regex"));
static SERVICE_NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9@._-]+$").expect("valid regex"));

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SshConnectOptions {
    pub host: String,
    #[serde(default = "default_port")]
    pub port: i64,
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub private_key: String,
    #[serde(default)]
    pub passphrase: String,
    #[serde(default)]
    pub timeout_ms: Option<i64>,
}

fn default_port() -> i64 {
    22
}

impl SshConnectOptions {
    pub fn from_node_conn(conn: &NodeConnInput) -> Self {
        Self {
            host: conn.ssh_host.clone(),
            port: if conn.ssh_port > 0 { conn.ssh_port } else { 22 },
            username: conn.ssh_user.clone(),
            password: conn.ssh_password.clone(),
            private_key: conn.ssh_private_key.clone(),
            passphrase: String::new(),
            timeout_ms: Some(if conn.timeout_ms > 0 { conn.timeout_ms } else { 10000 }),
        }
    }

    pub fn effective_timeout_ms(&self, fallback: i64) -> u64 {
        let v = self.timeout_ms.filter(|t| *t > 0).unwrap_or(fallback);
        if v <= 0 { 10000 } else { v as u64 }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExecResult {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

/// Async SSH command executor. Each `exec` opens a fresh connection like `server/ssh.ts`.
/// - Connection/auth/timeout errors are returned as `Err(CoreError)` with the Chinese message.
/// - Successful command execution (even with non-zero exit code) resolves `Ok(ExecResult { code, stdout, stderr })`.
#[async_trait::async_trait]
pub trait SshExecutor: Send + Sync {
    async fn exec(&self, ssh: &SshConnectOptions, command: &str, timeout_ms: u64) -> CoreResult<ExecResult>;

    async fn close(&self) {}
}

pub fn default_ssh_executor() -> Arc<dyn SshExecutor> {
    Arc::new(russh_client::RusshExecutor::new())
}

pub fn assert_safe_config_path(config_path: &str) -> CoreResult<String> {
    if !CONFIG_PATH_RE.is_match(config_path) || config_path.contains("..") {
        return Err(CoreError::bad_request(
            "配置文件路径不合法，必须为以 / 开头且不包含 .. 的安全绝对路径",
        ));
    }
    Ok(config_path.to_string())
}

pub fn assert_safe_service_name(service_name: &str) -> CoreResult<String> {
    if !SERVICE_NAME_RE.is_match(service_name) {
        return Err(CoreError::bad_request("系统服务名称不合法"));
    }
    Ok(service_name.to_string())
}

pub fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub async fn exec_checked(
    executor: &dyn SshExecutor,
    ssh: &SshConnectOptions,
    command: &str,
    timeout_ms: u64,
) -> CoreResult<String> {
    let res = executor.exec(ssh, command, timeout_ms).await?;
    if res.code != 0 {
        let msg = if !res.stderr.is_empty() {
            res.stderr.clone()
        } else if !res.stdout.is_empty() {
            res.stdout.clone()
        } else {
            format!("退出码 {}", res.code)
        };
        return Err(CoreError::internal(msg.trim().to_string()));
    }
    Ok(res.stdout)
}

pub async fn read_remote_config(
    executor: &dyn SshExecutor,
    ssh: &SshConnectOptions,
    config_path: &str,
    use_sudo: bool,
) -> CoreResult<String> {
    assert_safe_config_path(config_path)?;
    let prefix = if use_sudo { "sudo -n " } else { "" };
    let timeout = ssh.effective_timeout_ms(10000);
    exec_checked(
        executor,
        ssh,
        &format!("{prefix}cat -- {}", shell_quote(config_path)),
        timeout,
    )
    .await
}

pub async fn write_remote_config(
    executor: &dyn SshExecutor,
    ssh: &SshConnectOptions,
    config_path: &str,
    content: &str,
    use_sudo: bool,
) -> CoreResult<(bool, String)> {
    assert_safe_config_path(config_path)?;
    let timeout = ssh.effective_timeout_ms(10000);
    let backup_path = format!("{config_path}.bak-{}", crate::jsutil::now_ms());
    let prefix = if use_sudo { "sudo -n " } else { "" };
    let _ = exec_checked(
        executor,
        ssh,
        &format!(
            "{prefix}cp -- {} {}",
            shell_quote(config_path),
            shell_quote(&backup_path)
        ),
        timeout,
    )
    .await;
    let b64 = base64::engine::general_purpose::STANDARD.encode(content.as_bytes());
    let cmd = format!(
        "echo {} | base64 -d | {prefix}tee {} >/dev/null",
        shell_quote(&b64),
        shell_quote(config_path)
    );
    exec_checked(executor, ssh, &cmd, timeout).await?;
    Ok((true, backup_path))
}

pub async fn restart_remote_service(
    executor: &dyn SshExecutor,
    ssh: &SshConnectOptions,
    service_name: &str,
    use_sudo: bool,
) -> CoreResult<bool> {
    assert_safe_service_name(service_name)?;
    let prefix = if use_sudo { "sudo -n " } else { "" };
    let timeout = ssh.effective_timeout_ms(10000);
    exec_checked(
        executor,
        ssh,
        &format!("{prefix}systemctl restart {service_name}"),
        timeout,
    )
    .await?;
    Ok(true)
}
