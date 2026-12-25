use crate::db::DbHandle;
use crate::error::{CoreError, CoreResult};
use crate::jsutil::{now_iso, now_ms};
use crate::security::{LoginRateLimiter, SecurityContext};
use crate::ssh::{default_ssh_executor, SshExecutor};
use serde::{Deserialize, Serialize};
use std::any::Any;
use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

/// Shared hook for connection testing and node probing; wired to `frp::service` in Wave 2/3.
#[async_trait::async_trait]
pub trait NodeProbeTrigger: Send + Sync {
    async fn test_connection(&self, conn: &crate::db::NodeConnInput) -> CoreResult<serde_json::Value>;
    async fn refresh_node(&self, node_id: &str, broadcast: bool) -> CoreResult<serde_json::Value>;
    async fn refresh_all(&self, concurrency: usize) -> CoreResult<serde_json::Value>;
}

pub const EXT_NODE_PROBE: &str = "node_probe";
pub const EXT_BATCH_HOOK: &str = "batch_hook";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoreEvent {
    #[serde(rename = "type")]
    pub kind: String,
    pub ts: String,
}

#[derive(Debug, Clone)]
pub struct SessionState {
    pub token: String,
    pub user_id: String,
    pub issued_at_ms: i64,
    pub expires_at_ms: i64,
}

#[derive(Debug, Clone)]
pub struct CoreRuntimeConfig {
    pub admin_user: String,
    pub admin_password: String,
    pub seed_demo: bool,
    pub start_monitor: bool,
    pub expose_internal_errors: bool,
}

impl Default for CoreRuntimeConfig {
    fn default() -> Self {
        Self {
            admin_user: std::env::var("ADMIN_USER").unwrap_or_else(|_| "admin".to_string()),
            admin_password: std::env::var("ADMIN_PASSWORD").unwrap_or_default(),
            seed_demo: crate::jsutil::bool_or(
                Some(&serde_json::Value::String(std::env::var("SEED_DEMO").unwrap_or_else(|_| "true".into()))),
                true,
            ) && std::env::var("SEED_DEMO").map(|v| !(v == "false" || v == "0" || v == "no")).unwrap_or(true),
            start_monitor: true,
            expose_internal_errors: cfg!(debug_assertions),
        }
    }
}

pub const EXT_MONITOR: &str = "monitor";
pub const EXT_BATCH: &str = "batch";

type ShutdownHook = Arc<dyn Fn() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;
type ServicesStarter = Arc<dyn Fn(Arc<RuntimeCore>) -> futures::future::BoxFuture<'static, CoreResult<()>> + Send + Sync>;

pub struct RuntimeCore {
    pub db: DbHandle,
    pub data_dir: PathBuf,
    pub security: SecurityContext,
    pub session: tokio::sync::RwLock<Option<SessionState>>,
    pub limiter: LoginRateLimiter,
    pub events: broadcast::Sender<CoreEvent>,
    ssh: RwLock<Arc<dyn SshExecutor>>,
    pub cancel: CancellationToken,
    pub settings_notify: Arc<tokio::sync::Notify>,
    node_probe: RwLock<Option<Arc<dyn NodeProbeTrigger>>>,
    pub expose_internal_errors: bool,
    pub seed_demo_enabled: bool,
    initial_admin_credential: RwLock<Option<crate::security::InitialAdminCredential>>,
    extensions: RwLock<HashMap<&'static str, Arc<dyn Any + Send + Sync>>>,
    shutdown_hooks: RwLock<Vec<ShutdownHook>>,
    shutdown_started: AtomicBool,
    services_starter: std::sync::OnceLock<ServicesStarter>,
}

impl RuntimeCore {
    pub async fn open(
        db_path: impl Into<PathBuf>,
        data_dir: impl Into<PathBuf>,
        config: CoreRuntimeConfig,
    ) -> CoreResult<Arc<Self>> {
        let db_path = db_path.into();
        let data_dir = data_dir.into();
        std::fs::create_dir_all(&data_dir)?;
        let db_path_for_task = db_path.clone();
        let db = tokio::task::spawn_blocking(move || DbHandle::open(db_path_for_task))
            .await
            .map_err(|e| CoreError::internal(format!("数据库打开任务失败：{e}")))??;
        let security = SecurityContext::new(&data_dir, None);
        let (events, _rx) = broadcast::channel(1024);
        let core = Arc::new(Self {
            db,
            data_dir,
            security,
            session: tokio::sync::RwLock::new(None),
            limiter: LoginRateLimiter::new(10, 60_000),
            events,
            ssh: RwLock::new(default_ssh_executor()),
            cancel: CancellationToken::new(),
            settings_notify: Arc::new(tokio::sync::Notify::new()),
            node_probe: RwLock::new(None),
            expose_internal_errors: config.expose_internal_errors,
            seed_demo_enabled: config.seed_demo,
            initial_admin_credential: RwLock::new(None),
            extensions: RwLock::new(HashMap::new()),
            shutdown_hooks: RwLock::new(Vec::new()),
            shutdown_started: AtomicBool::new(false),
            services_starter: std::sync::OnceLock::new(),
        });

        let admin_user = config.admin_user.clone();
        let admin_pw = config.admin_password.clone();
        let admin_user_for_task = admin_user.clone();
        let created_pw = core
            .db
            .run(move |conn| crate::db::rows::ensure_admin_user(conn, &admin_user_for_task, &admin_pw))
            .await?;

        let resolved_initial = if let Some(pw) = created_pw {
            let cred = crate::security::InitialAdminCredential {
                username: admin_user.clone(),
                password: pw,
            };
            if let Err(err) = crate::security::write_initial_admin_credential(&core.data_dir, &cred) {
                tracing::warn!(error = %err, "写入初始管理员凭据文件失败");
            }
            Some(cred)
        } else {
            match crate::security::read_initial_admin_credential(&core.data_dir) {
                Some(cred) => {
                    let uname = cred.username.clone();
                    let hash_row = core
                        .db
                        .run(move |conn| {
                            crate::db::get_one(
                                conn,
                                "SELECT password_hash FROM users WHERE username = ?1",
                                &[serde_json::json!(uname)],
                            )
                        })
                        .await?;
                    let stored_hash = hash_row.and_then(|r| {
                        r.get("password_hash").and_then(|v| v.as_str()).map(|s| s.to_string())
                    });
                    let cred_pw = cred.password.clone();
                    let valid = match stored_hash {
                        Some(h) => tokio::task::spawn_blocking(move || crate::security::verify_password(&cred_pw, &h))
                            .await
                            .unwrap_or(false),
                        None => false,
                    };
                    if valid {
                        Some(cred)
                    } else {
                        crate::security::clear_initial_admin_credential_file(&core.data_dir, &cred.username);
                        None
                    }
                }
                None => None,
            }
        };
        if let Ok(mut g) = core.initial_admin_credential.write() {
            *g = resolved_initial;
        }

        Ok(core)
    }

    /// Current auto-generated initial admin credential, if still valid and not yet changed.
    pub fn initial_admin_credential(&self) -> Option<crate::security::InitialAdminCredential> {
        self.initial_admin_credential.read().ok().and_then(|g| g.clone())
    }

    /// Drop the cached initial credential and its on-disk hint file once `username` changes password.
    pub fn clear_initial_admin_credential(&self, username: &str) {
        if let Ok(mut g) = self.initial_admin_credential.write() {
            if g.as_ref().map(|c| c.username.as_str()) == Some(username) {
                *g = None;
            }
        }
        crate::security::clear_initial_admin_credential_file(&self.data_dir, username);
    }

    pub fn node_probe_trigger(&self) -> Option<Arc<dyn NodeProbeTrigger>> {
        self.node_probe.read().ok().and_then(|g| g.clone())
    }

    pub fn set_node_probe_trigger(&self, trigger: Arc<dyn NodeProbeTrigger>) {
        if let Ok(mut g) = self.node_probe.write() {
            *g = Some(trigger);
        }
    }

    pub fn broadcast(&self, kind: &str) {
        let _ = self.events.send(CoreEvent {
            kind: kind.to_string(),
            ts: now_iso(),
        });
    }

    pub fn subscribe(&self) -> broadcast::Receiver<CoreEvent> {
        self.events.subscribe()
    }

    pub fn ssh_executor(&self) -> Arc<dyn SshExecutor> {
        self.ssh
            .read()
            .map(|g| g.clone())
            .unwrap_or_else(|_| default_ssh_executor())
    }

    pub fn set_ssh_executor(&self, executor: Arc<dyn SshExecutor>) {
        if let Ok(mut g) = self.ssh.write() {
            *g = executor;
        }
    }

    pub fn set_extension<T>(&self, key: &'static str, value: Arc<T>)
    where
        T: Any + Send + Sync,
    {
        if let Ok(mut g) = self.extensions.write() {
            g.insert(key, value);
        }
    }

    pub fn extension<T>(&self, key: &'static str) -> Option<Arc<T>>
    where
        T: Any + Send + Sync,
    {
        self.extensions
            .read()
            .ok()
            .and_then(|g| g.get(key).cloned())
            .and_then(|v| Arc::downcast::<T>(v).ok())
    }

    pub fn add_shutdown_hook<F, Fut>(&self, f: F)
    where
        F: Fn() -> Fut + Send + Sync + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        let hook: ShutdownHook = Arc::new(move || Box::pin(f()));
        if let Ok(mut g) = self.shutdown_hooks.write() {
            g.push(hook);
        }
    }

    pub fn set_services_starter<F, Fut>(&self, starter: F) -> Result<(), ()>
    where
        F: Fn(Arc<RuntimeCore>) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = CoreResult<()>> + Send + 'static,
    {
        self.services_starter
            .set(Arc::new(move |core| Box::pin(starter(core))))
            .map_err(|_| ())
    }

    pub async fn start_services(self: &Arc<Self>) -> CoreResult<()> {
        if let Some(starter) = self.services_starter.get() {
            starter(self.clone()).await?;
        }
        Ok(())
    }

    pub async fn shutdown(&self) {
        if self.shutdown_started.swap(true, Ordering::SeqCst) {
            return;
        }
        self.cancel.cancel();
        let hooks = self
            .shutdown_hooks
            .read()
            .map(|g| g.clone())
            .unwrap_or_default();
        for hook in hooks {
            let fut = tokio::time::timeout(std::time::Duration::from_secs(5), hook());
            let _ = fut.await;
        }
        self.ssh_executor().close().await;
    }

    pub async fn request(
        self: &Arc<Self>,
        req: crate::api::ApiRequest,
    ) -> crate::api::ApiResponse {
        crate::api::handle(self.clone(), req).await
    }

    pub(crate) fn session_expired(exp_ms: i64) -> bool {
        now_ms() > exp_ms
    }
}
