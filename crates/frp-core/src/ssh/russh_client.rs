use super::{ExecResult, SshConnectOptions, SshExecutor};
use crate::error::{CoreError, CoreResult};
use russh::client::{self, Handler};
use russh::keys::{decode_secret_key, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{ChannelMsg, Disconnect};
use std::sync::Arc;
use std::time::Duration;

const DEFAULT_TIMEOUT_MS: u64 = 10_000;
const DEFAULT_PORT: i64 = 22;

/// Stateless `russh`-backed SSH command executor. Each `exec` opens a fresh
/// connection and closes it when the command finishes (like `server/ssh.ts`).
#[derive(Debug, Clone, Copy, Default)]
pub struct RusshExecutor;

impl RusshExecutor {
    pub fn new() -> Self {
        Self
    }
}

struct ClientHandler;

impl Handler for ClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        _server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        Ok(true)
    }
}

fn conn_err(detail: impl std::fmt::Display) -> CoreError {
    CoreError::internal(format!("SSH 连接失败：{detail}"))
}

fn exec_err(detail: impl std::fmt::Display) -> CoreError {
    CoreError::internal(format!("SSH 执行失败：{detail}"))
}

fn auth_failed_err() -> CoreError {
    conn_err("认证失败（用户名或密码/私钥不正确）")
}

async fn run_exec(ssh: &SshConnectOptions, port: u16, command: &str) -> CoreResult<ExecResult> {
    let mut config = client::Config::default();
    config.nodelay = true;
    config.inactivity_timeout = Some(Duration::from_secs(60));
    config.keepalive_interval = Some(Duration::from_secs(15));
    let config = Arc::new(config);

    let mut session = client::connect(config, (ssh.host.as_str(), port), ClientHandler)
        .await
        .map_err(conn_err)?;

    let mut authenticated = false;
    let mut last_auth_error: Option<CoreError> = None;

    if !ssh.private_key.trim().is_empty() {
        let passphrase = if ssh.passphrase.is_empty() {
            None
        } else {
            Some(ssh.passphrase.as_str())
        };
        let key_pair = match decode_secret_key(&ssh.private_key, passphrase) {
            Ok(kp) => kp,
            Err(e) => {
                let _ = session
                    .disconnect(Disconnect::ByApplication, "bad key", "English")
                    .await;
                return Err(conn_err(format!("私钥解析失败：{e}")));
            }
        };
        let hash_alg = match session.best_supported_rsa_hash().await {
            Ok(h) => h.flatten(),
            Err(e) => {
                return Err(conn_err(e));
            }
        };
        let pk = PrivateKeyWithHashAlg::new(Arc::new(key_pair), hash_alg);
        match session.authenticate_publickey(ssh.username.clone(), pk).await {
            Ok(res) if res.success() => authenticated = true,
            Ok(_) => last_auth_error = Some(auth_failed_err()),
            Err(e) => last_auth_error = Some(conn_err(e)),
        }
    }

    if !authenticated && !ssh.password.is_empty() {
        match session
            .authenticate_password(ssh.username.clone(), ssh.password.clone())
            .await
        {
            Ok(res) if res.success() => authenticated = true,
            Ok(_) => last_auth_error = Some(auth_failed_err()),
            Err(e) => last_auth_error = Some(conn_err(e)),
        }
    }

    if !authenticated {
        let _ = session
            .disconnect(Disconnect::ByApplication, "auth failed", "English")
            .await;
        return Err(last_auth_error.unwrap_or_else(auth_failed_err));
    }

    let mut channel = session.channel_open_session().await.map_err(exec_err)?;

    if let Err(e) = channel.exec(true, command).await {
        return Err(exec_err(e));
    }

    let mut code: Option<i32> = None;
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();

    while let Some(msg) = channel.wait().await {
        match msg {
            ChannelMsg::Data { data } => stdout.extend_from_slice(&data),
            ChannelMsg::ExtendedData { data, .. } => stderr.extend_from_slice(&data),
            ChannelMsg::ExitStatus { exit_status } => {
                code = Some(i32::try_from(exit_status).unwrap_or(0));
            }
            ChannelMsg::Close => break,
            _ => {}
        }
    }

    drop(channel);
    let _ = session
        .disconnect(Disconnect::ByApplication, "done", "English")
        .await;

    Ok(ExecResult {
        code: code.unwrap_or(0),
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
    })
}

#[async_trait::async_trait]
impl SshExecutor for RusshExecutor {
    async fn exec(&self, ssh: &SshConnectOptions, command: &str, timeout_ms: u64) -> CoreResult<ExecResult> {
        let raw_port = if ssh.port > 0 { ssh.port } else { DEFAULT_PORT };
        if !(1..=65535).contains(&raw_port) {
            return Err(conn_err("端口不合法"));
        }
        let port = raw_port as u16;
        let timeout_ms_eff = if timeout_ms > 0 { timeout_ms } else { DEFAULT_TIMEOUT_MS };

        match tokio::time::timeout(
            Duration::from_millis(timeout_ms_eff),
            run_exec(ssh, port, command),
        )
        .await
        {
            Ok(res) => res,
            Err(_) => Err(CoreError::internal(format!(
                "SSH 命令执行超时（{timeout_ms_eff}ms）"
            ))),
        }
    }

    async fn close(&self) {}
}
