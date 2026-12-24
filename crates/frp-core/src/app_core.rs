use crate::api::{ApiRequest, ApiResponse};
use crate::db::schema;
use crate::db::{all_sql, run_sql};
use crate::error::{CoreError, CoreResult};
use crate::jsutil::{now_iso, uuid};
use crate::runtime::{CoreEvent, CoreRuntimeConfig, RuntimeCore};
use tokio::sync::broadcast;
use crate::security::{decrypt_secret, encrypt_secret, SecurityContext};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::{Mutex, RwLock};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyCandidate {
    pub data_dir: String,
    pub db_path: String,
    pub size_bytes: u64,
    pub modified_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapStatus {
    pub state: String,
    pub target_dir: String,
    pub target_db_path: String,
    pub legacy_candidates: Vec<LegacyCandidate>,
    pub default_username: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectLegacyResult {
    pub valid: bool,
    pub has_panel_key: bool,
    pub needs_panel_secret: bool,
    pub node_count: i64,
    pub user_count: i64,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationResult {
    pub ok: bool,
    pub user_count: i64,
    pub node_count: i64,
    pub cluster_count: i64,
    pub backup_count: i64,
    pub message: String,
}

pub struct AppCore {
    pub data_dir: PathBuf,
    pub db_path: PathBuf,
    runtime: RwLock<Option<Arc<RuntimeCore>>>,
    bootstrap_lock: Mutex<()>,
    config: CoreRuntimeConfig,
    shutting_down: AtomicBool,
    events: broadcast::Sender<CoreEvent>,
}

impl AppCore {
    pub async fn new(data_dir: impl Into<PathBuf>, config: CoreRuntimeConfig) -> CoreResult<Arc<Self>> {
        let data_dir = data_dir.into();
        let db_path = data_dir.join("frpmesh.db");
        let existing = db_path.exists();
        let (events_tx, _) = broadcast::channel(1024);
        let core = Arc::new(Self {
            data_dir: data_dir.clone(),
            db_path: db_path.clone(),
            runtime: RwLock::new(None),
            bootstrap_lock: Mutex::new(()),
            config: config.clone(),
            shutting_down: AtomicBool::new(false),
            events: events_tx,
        });
        if existing {
            let rt = core.build_runtime(seed_demo_flag(&config)).await?;
            *core.runtime.write().await = Some(rt);
        }
        Ok(core)
    }

    pub fn subscribe_events(&self) -> broadcast::Receiver<CoreEvent> {
        self.events.subscribe()
    }

    pub async fn runtime(&self) -> Option<Arc<RuntimeCore>> {
        self.runtime.read().await.clone()
    }

    pub async fn is_running(&self) -> bool {
        self.runtime.read().await.is_some()
    }

    async fn build_runtime(&self, seed_demo: bool) -> CoreResult<Arc<RuntimeCore>> {
        let rt = RuntimeCore::open(
            self.db_path.clone(),
            self.data_dir.clone(),
            self.config.clone(),
        )
        .await?;
        // Bridge runtime events into AppCore's lifetime-stable channel so Tauri event forwarding
        // continues across Bootstrap -> Running transitions and subsequent re-openings.
        {
            let mut inner_rx = rt.subscribe();
            let outer_tx = self.events.clone();
            let cancel = rt.cancel.clone();
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = cancel.cancelled() => break,
                        res = inner_rx.recv() => match res {
                            Ok(ev) => {
                                let _ = outer_tx.send(ev);
                            }
                            Err(broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(broadcast::error::RecvError::Closed) => break,
                        }
                    }
                }
            });
        }
        // Ensure the key file exists so restarts and external backups have it in place.
        let _ = rt.security.get_encryption_key()?;
        if seed_demo {
            crate::demo::seed_demo_if_needed(rt.clone(), self.config.seed_demo).await?;
        }
        if self.config.start_monitor {
            rt.start_services().await?;
        }
        Ok(rt)
    }

    pub async fn request(self: &Arc<Self>, req: ApiRequest) -> ApiResponse {
        if self.shutting_down.load(Ordering::SeqCst) {
            return ApiResponse::json(503, json!({ "error": "服务正在关闭" }));
        }
        let method = req.method.to_uppercase();
        if method == "GET" && (req.path == "/api/healthz" || req.path == "/healthz") {
            return ApiResponse::ok(json!({
                "ok": true,
                "name": "FrpCluster",
                "version": env!("CARGO_PKG_VERSION"),
                "time": now_iso(),
            }));
        }
        let rt = self.runtime.read().await.clone();
        let Some(rt) = rt else {
            return ApiResponse::json(503, json!({ "error": "请先完成数据初始化或迁移" }));
        };
        rt.request(req).await
    }

    pub async fn bootstrap_status(&self) -> BootstrapStatus {
        let running = self.is_running().await;
        BootstrapStatus {
            state: if running { "ready".to_string() } else { "bootstrap".to_string() },
            target_dir: self.data_dir.to_string_lossy().into_owned(),
            target_db_path: self.db_path.to_string_lossy().into_owned(),
            legacy_candidates: if running {
                Vec::new()
            } else {
                detect_legacy_candidates(&self.data_dir)
            },
            default_username: self.config.admin_user.clone(),
        }
    }

    pub async fn inspect_legacy_source(&self, data_dir: &str) -> CoreResult<InspectLegacyResult> {
        let dir = PathBuf::from(data_dir.trim());
        if dir.as_os_str().is_empty() {
            return Ok(InspectLegacyResult {
                valid: false,
                has_panel_key: false,
                needs_panel_secret: false,
                node_count: 0,
                user_count: 0,
                message: "请选择旧版 data 目录".to_string(),
            });
        }
        tokio::task::spawn_blocking(move || inspect_source_sync(&dir))
            .await
            .map_err(|e| CoreError::internal(e.to_string()))?
    }

    pub async fn run_legacy_migration(
        self: &Arc<Self>,
        source_data_dir: &str,
        panel_secret: Option<String>,
    ) -> CoreResult<MigrationResult> {
        let _guard = self.bootstrap_lock.lock().await;
        if self.is_running().await || self.db_path.exists() {
            return Err(CoreError::conflict("目标数据库已初始化，不能重复执行整库迁移"));
        }
        let source_dir = PathBuf::from(source_data_dir.trim());
        if source_dir.as_os_str().is_empty() {
            return Err(CoreError::bad_request("请选择旧版 data 目录"));
        }
        let src_canon = std::fs::canonicalize(&source_dir)
            .map_err(|_| CoreError::bad_request("源数据目录不存在"))?;
        if let Ok(dst_canon) = std::fs::canonicalize(&self.data_dir) {
            if src_canon == dst_canon {
                return Err(CoreError::bad_request("源数据目录不能与目标目录相同"));
            }
        }
        let src_db = source_dir.join("frpmesh.db");
        if !src_db.is_file() {
            return Err(CoreError::bad_request("所选目录下未找到 frpmesh.db"));
        }

        std::fs::create_dir_all(&self.data_dir)?;
        let target_db = self.db_path.clone();
        let tmp_db = self.data_dir.join("frpmesh.db.migrating");
        let target_dir_for_key = self.data_dir.clone();
        let explicit_secret = panel_secret.filter(|s| !s.trim().is_empty());

        let (user_count, node_count, cluster_count, backup_count) =
            tokio::task::spawn_blocking(move || {
                migrate_blocking(
                    &source_dir,
                    &src_db,
                    &tmp_db,
                    &target_db,
                    &target_dir_for_key,
                    explicit_secret,
                )
            })
            .await
            .map_err(|e| CoreError::internal(format!("迁移任务异常：{e}")))??;

        let rt = self.build_runtime(false).await?;
        *self.runtime.write().await = Some(rt);

        Ok(MigrationResult {
            ok: true,
            user_count,
            node_count,
            cluster_count,
            backup_count,
            message: "旧版数据迁移完成".to_string(),
        })
    }

    pub async fn initialize_fresh_database(self: &Arc<Self>) -> CoreResult<MigrationResult> {
        let _guard = self.bootstrap_lock.lock().await;
        if self.is_running().await || self.db_path.exists() {
            return Err(CoreError::conflict("目标数据库已初始化，无需重复创建"));
        }
        let rt = self.build_runtime(self.config.seed_demo).await?;
        let counts = rt
            .db
            .run(|conn| {
                let q = |sql: &str| -> CoreResult<i64> {
                    Ok(all_sql(conn, sql, &[])?
                        .first()
                        .and_then(|r| r.values().next().cloned())
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0))
                };
                Ok((
                    q("SELECT COUNT(*) AS c FROM users")?,
                    q("SELECT COUNT(*) AS c FROM nodes")?,
                    q("SELECT COUNT(*) AS c FROM clusters")?,
                    q("SELECT COUNT(*) AS c FROM config_backups")?,
                ))
            })
            .await?;
        *self.runtime.write().await = Some(rt);
        Ok(MigrationResult {
            ok: true,
            user_count: counts.0,
            node_count: counts.1,
            cluster_count: counts.2,
            backup_count: counts.3,
            message: "已创建全新数据库".to_string(),
        })
    }

    pub async fn shutdown(&self) {
        if self.shutting_down.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Some(rt) = self.runtime.read().await.clone() {
            rt.shutdown().await;
        }
    }
}

fn seed_demo_flag(config: &CoreRuntimeConfig) -> bool {
    config.seed_demo
}

fn path_eq_ignore_case(a: &Path, b: &Path) -> bool {
    let sa = a.to_string_lossy().replace('/', "\\").to_lowercase();
    let sb = b.to_string_lossy().replace('/', "\\").to_lowercase();
    sa == sb
}

fn detect_legacy_candidates(target_data_dir: &Path) -> Vec<LegacyCandidate> {
    let mut data_dirs: Vec<PathBuf> = Vec::new();
    if let Ok(extra) = std::env::var("FRPCLUSTER_LEGACY_SCAN_DIR") {
        if !extra.trim().is_empty() {
            data_dirs.push(PathBuf::from(extra.trim()));
        }
    }
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        roots.push(cwd.clone());
        if let Some(p) = cwd.parent() {
            roots.push(p.to_path_buf());
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(mut dir) = exe.parent().map(|p| p.to_path_buf()) {
            for _ in 0..4 {
                roots.push(dir.clone());
                if let Some(p) = dir.parent() {
                    dir = p.to_path_buf();
                } else {
                    break;
                }
            }
        }
    }
    for root in roots {
        data_dirs.push(root.join("data"));
    }

    let mut seen: Vec<PathBuf> = Vec::new();
    let mut out: Vec<LegacyCandidate> = Vec::new();
    for dir in data_dirs {
        if seen.iter().any(|s| path_eq_ignore_case(s, &dir)) {
            continue;
        }
        seen.push(dir.clone());
        if path_eq_ignore_case(&dir, target_data_dir) {
            continue;
        }
        let db = dir.join("frpmesh.db");
        let Ok(meta) = std::fs::metadata(&db) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let modified_at = meta.modified().ok().map(|t| {
            let dt: chrono::DateTime<chrono::Utc> = t.into();
            dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        });
        out.push(LegacyCandidate {
            data_dir: dir.to_string_lossy().into_owned(),
            db_path: db.to_string_lossy().into_owned(),
            size_bytes: meta.len(),
            modified_at,
        });
    }
    out
}

fn query_scalar_i64(conn: &Connection, sql: &str) -> CoreResult<i64> {
    let v: i64 = conn.query_row(sql, [], |r| r.get(0))?;
    Ok(v)
}

fn encrypted_column_rows(conn: &Connection) -> CoreResult<Vec<(String, String, String, String)>> {
    let rows = all_sql(
        conn,
        "SELECT id, password_enc, ssh_password_enc, ssh_key_enc FROM nodes",
        &[],
    )?;
    Ok(rows
        .into_iter()
        .map(|r| {
            let s = |k: &str| r.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
            (s("id"), s("password_enc"), s("ssh_password_enc"), s("ssh_key_enc"))
        })
        .collect())
}

fn all_ciphertexts(rows: &[(String, String, String, String)]) -> Vec<&str> {
    let mut out = Vec::new();
    for (_, a, b, c) in rows {
        for s in [a.as_str(), b.as_str(), c.as_str()] {
            if !s.is_empty() {
                out.push(s);
            }
        }
    }
    out
}

/// A private copy of source `frpmesh.db` + `-wal` in the OS temp directory.
/// We NEVER open the user's source database with SQLite (even read-only SQLite touches -shm/-wal),
/// so source files and their mtimes remain byte-for-byte untouched.
struct StagedSourceDb {
    dir: PathBuf,
    source_dir: PathBuf,
    conn: Option<Connection>,
}

impl StagedSourceDb {
    fn conn(&self) -> &Connection {
        self.conn.as_ref().expect("staged connection alive")
    }
}

impl Drop for StagedSourceDb {
    fn drop(&mut self) {
        self.conn.take();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn stage_source_db(source_dir: &Path) -> CoreResult<StagedSourceDb> {
    let src_db = source_dir.join("frpmesh.db");
    if !src_db.is_file() {
        return Err(CoreError::bad_request("所选目录下未找到 frpmesh.db"));
    }
    let src_wal = source_dir.join("frpmesh.db-wal");
    let stage_dir = std::env::temp_dir().join(format!("frp-src-stage-{}", uuid()));
    std::fs::create_dir_all(&stage_dir)?;

    for attempt in 0..3 {
        remove_sqlite_sidecars(&stage_dir.join("frpmesh.db"));
        if let Err(e) = std::fs::copy(&src_db, stage_dir.join("frpmesh.db")) {
            let _ = std::fs::remove_dir_all(&stage_dir);
            return Err(CoreError::internal(format!("复制源数据库快照失败：{e}")));
        }
        if src_wal.is_file() {
            if let Ok(meta) = std::fs::metadata(&src_wal) {
                if meta.len() > 0 {
                    if let Err(e) = std::fs::copy(&src_wal, stage_dir.join("frpmesh.db-wal")) {
                        let _ = std::fs::remove_dir_all(&stage_dir);
                        return Err(CoreError::internal(format!("复制源 WAL 快照失败：{e}")));
                    }
                }
            }
        }

        let staged_db_path = stage_dir.join("frpmesh.db");
        let conn_res = Connection::open(&staged_db_path);
        match conn_res {
            Ok(conn) => {
                let integrity: Result<String, _> =
                    conn.query_row("PRAGMA integrity_check", [], |r| r.get(0));
                if matches!(integrity, Ok(ref s) if s == "ok") {
                    return Ok(StagedSourceDb {
                        dir: stage_dir,
                        source_dir: source_dir.to_path_buf(),
                        conn: Some(conn),
                    });
                }
                drop(conn);
            }
            Err(_) => {}
        }
        if attempt < 2 {
            std::thread::sleep(std::time::Duration::from_millis(60));
        }
    }

    remove_sqlite_sidecars(&stage_dir.join("frpmesh.db"));
    let _ = std::fs::remove_dir_all(&stage_dir);
    Err(CoreError::bad_request(
        "源数据库快照完整性校验未通过，请稍后重试（源数据库未被修改）",
    ))
}

/// Build a file-based key context from a COPY of source `.panel-key` inside temp staging dir,
/// so even a malformed source `.panel-key` can never be overwritten by key auto-generation.
fn staged_file_key_context(staged: &StagedSourceDb, has_key_file: bool) -> Option<SecurityContext> {
    if !has_key_file {
        return None;
    }
    let key_dir = staged.dir.join("keyctx");
    std::fs::create_dir_all(&key_dir).ok()?;
    std::fs::copy(staged.source_dir.join(".panel-key"), key_dir.join(".panel-key")).ok()?;
    Some(SecurityContext::for_data_dir(&key_dir))
}

fn inspect_source_sync(dir: &Path) -> CoreResult<InspectLegacyResult> {
    let has_key = dir.join(".panel-key").is_file();
    if !dir.join("frpmesh.db").is_file() {
        return Ok(InspectLegacyResult {
            valid: false,
            has_panel_key: has_key,
            needs_panel_secret: false,
            node_count: 0,
            user_count: 0,
            message: "所选目录下未找到 frpmesh.db".to_string(),
        });
    }
    let staged = stage_source_db(dir)?;
    let conn = staged.conn();
    let node_count = query_scalar_i64(conn, "SELECT COUNT(*) FROM nodes").unwrap_or(0);
    let user_count = query_scalar_i64(conn, "SELECT COUNT(*) FROM users").unwrap_or(0);
    let rows = encrypted_column_rows(conn).unwrap_or_default();
    let cts = all_ciphertexts(&rows);
    let key_ctx = staged_file_key_context(&staged, has_key);
    let needs_secret = if cts.is_empty() {
        false
    } else {
        match key_ctx {
            Some(ref kc) => cts.iter().any(|c| decrypt_secret(c, kc).is_err()),
            None => true,
        }
    };
    Ok(InspectLegacyResult {
        valid: true,
        has_panel_key: has_key,
        needs_panel_secret: needs_secret,
        node_count,
        user_count,
        message: "已读取旧版数据库信息".to_string(),
    })
}

fn remove_sqlite_sidecars(base: &Path) {
    let _ = std::fs::remove_file(base);
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut os = base.as_os_str().to_os_string();
        os.push(suffix);
        let _ = std::fs::remove_file(PathBuf::from(os));
    }
}

fn migrate_blocking(
    source_dir: &Path,
    _src_db: &Path,
    tmp_db: &Path,
    target_db: &Path,
    target_dir: &Path,
    explicit_secret: Option<String>,
) -> CoreResult<(i64, i64, i64, i64)> {
    remove_sqlite_sidecars(tmp_db);

    let work = (|| -> CoreResult<(i64, i64, i64, i64, Option<(PathBuf, PathBuf)>)> {
        let staged = stage_source_db(source_dir)?;
        let src = staged.conn();
        let src_rows = encrypted_column_rows(src)?;
        let cts = all_ciphertexts(&src_rows);

        let mut candidates: Vec<SecurityContext> = Vec::new();
        if let Some(secret) = &explicit_secret {
            candidates.push(SecurityContext::new(source_dir, Some(secret.clone())));
        }
        if let Some(kc) = staged_file_key_context(&staged, source_dir.join(".panel-key").is_file()) {
            candidates.push(kc);
        }

        let mut chosen: Option<SecurityContext> = None;
        for cand in candidates {
            if cts.iter().all(|c| decrypt_secret(c, &cand).is_ok()) {
                chosen = Some(cand);
                break;
            }
        }
        if chosen.is_none() && cts.is_empty() {
            chosen = Some(SecurityContext::new(
                staged.dir.clone(),
                Some("__no_ciphertexts_to_decrypt__".to_string()),
            ));
        }
        let src_ctx = chosen.ok_or_else(|| {
            CoreError::bad_request(
                "源库凭据解密失败：PANEL_SECRET 不正确或与源 .panel-key 不匹配（源数据库未做任何修改）",
            )
        })?;

        let mut dst = Connection::open(tmp_db)?;
        {
            let backup = rusqlite::backup::Backup::new(src, &mut dst)?;
            backup.run_to_completion(64, std::time::Duration::from_millis(10), None)?;
        }

        let integrity: String = dst.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
        if integrity != "ok" {
            return Err(CoreError::bad_request(format!("迁移副本完整性检查失败：{integrity}")));
        }

        schema::init_schema(&dst)?;

        let (target_ctx, staged_key) = if target_dir.join(".panel-key").is_file() {
            (SecurityContext::for_data_dir(target_dir), None)
        } else {
            let stage_dir = target_dir.join(format!(".key-stage-{}", uuid()));
            std::fs::create_dir_all(&stage_dir)?;
            let ctx = SecurityContext::for_data_dir(&stage_dir);
            let _ = ctx.get_encryption_key()?;
            (ctx, Some((stage_dir.join(".panel-key"), stage_dir)))
        };

        let counts: (i64, i64, i64, i64);
        {
            let tx = dst.transaction()?;
            let rows = encrypted_column_rows(&tx)?;
            let updates: [(&str, fn(&(String, String, String, String)) -> &String); 3] = [
                ("password_enc", |r| &r.1),
                ("ssh_password_enc", |r| &r.2),
                ("ssh_key_enc", |r| &r.3),
            ];
            for (col, getter) in updates {
                for row in &rows {
                    let cipher = getter(row);
                    if cipher.is_empty() {
                        continue;
                    }
                    let plain = decrypt_secret(cipher, &src_ctx)
                        .map_err(|_| CoreError::bad_request("迁移过程中解密源凭据失败，已回滚"))?;
                    let reencrypted = encrypt_secret(&plain, &target_ctx)?;
                    run_sql(
                        &tx,
                        &format!("UPDATE nodes SET {col} = ?1 WHERE id = ?2"),
                        &[json!(reencrypted), json!(row.0)],
                    )?;
                }
            }
            counts = (
                query_scalar_i64(&tx, "SELECT COUNT(*) FROM users")?,
                query_scalar_i64(&tx, "SELECT COUNT(*) FROM nodes")?,
                query_scalar_i64(&tx, "SELECT COUNT(*) FROM clusters")?,
                query_scalar_i64(&tx, "SELECT COUNT(*) FROM config_backups")?,
            );
            tx.commit()?;
        }

        dst.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;")?;
        drop(dst);
        Ok((counts.0, counts.1, counts.2, counts.3, staged_key))
    })();

    match work {
        Ok((u, n, c, b, staged_key)) => {
            let mut placed_new_key = false;
            if let Some((staged_file, stage_dir)) = &staged_key {
                let final_key = target_dir.join(".panel-key");
                if let Err(e) = std::fs::rename(staged_file, &final_key) {
                    remove_sqlite_sidecars(tmp_db);
                    let _ = std::fs::remove_dir_all(stage_dir);
                    return Err(CoreError::internal(format!("写入目标密钥文件失败：{e}")));
                }
                placed_new_key = true;
                let _ = std::fs::remove_dir_all(stage_dir);
            }
            if let Err(e) = std::fs::rename(tmp_db, target_db) {
                remove_sqlite_sidecars(tmp_db);
                if placed_new_key {
                    let _ = std::fs::remove_file(target_dir.join(".panel-key"));
                }
                return Err(CoreError::internal(format!("保存迁移数据库失败：{e}")));
            }
            Ok((u, n, c, b))
        }
        Err(e) => {
            remove_sqlite_sidecars(tmp_db);
            // Clean any leftover staging key directories we created in this target dir.
            if let Ok(entries) = std::fs::read_dir(target_dir) {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if name.starts_with(".key-stage-") {
                        let _ = std::fs::remove_dir_all(entry.path());
                    }
                }
            }
            Err(e)
        }
    }
}
