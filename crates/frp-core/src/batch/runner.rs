use super::{
    action_meta, batch_actions_value, normalize_options, preflight_batch_value,
};
use crate::api::{boxed_handler, ApiRequest, ApiResponse, HandlerFn, RequestContext};
use crate::db::rows::{
    get_job_dto, list_node_dtos, row_to_job_dto, row_to_job_item_dto, write_audit,
};
use crate::db::{all_sql, get_one, run_sql, NodeConnInput};
use crate::error::{CoreError, CoreResult};
use crate::jsutil::{
    body_obj, js_round, js_string, js_to_number, js_truthy, now_iso, now_ms, qstr,
    str_or_empty, utf16_prefix, uuid,
};
use crate::model::{BatchJobDto, BatchOptions};
use crate::runtime::{RuntimeCore, EXT_BATCH};
use futures::future::join_all;
use rand::Rng;
use rusqlite::Connection;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, Default)]
pub struct ItemOutcome {
    pub message: String,
    pub output: String,
    pub backup_id: Option<String>,
}

pub type ItemExecFuture = futures::future::BoxFuture<'static, Result<ItemOutcome, String>>;
pub type ItemExecutor = Arc<
    dyn Fn(Arc<RuntimeCore>, NodeConnInput, String, Map<String, Value>, CancellationToken) -> ItemExecFuture
        + Send
        + Sync,
>;

#[derive(Clone)]
struct JobControl {
    token: CancellationToken,
    user_cancelled: Arc<AtomicBool>,
    stop_triggered: Arc<AtomicBool>,
}

impl JobControl {
    fn new() -> Self {
        Self {
            token: CancellationToken::new(),
            user_cancelled: Arc::new(AtomicBool::new(false)),
            stop_triggered: Arc::new(AtomicBool::new(false)),
        }
    }
}

pub struct BatchRunner {
    pub core: Arc<RuntimeCore>,
    controls: Mutex<HashMap<String, JobControl>>,
    running_tasks: Mutex<HashMap<String, tokio::task::JoinHandle<()>>>,
    closed: AtomicBool,
    broadcast_pending: AtomicBool,
    executor: RwLock<ItemExecutor>,
}

impl BatchRunner {
    pub fn new(core: Arc<RuntimeCore>) -> Arc<Self> {
        let default_exec: ItemExecutor = Arc::new(|core, conn, action, params, cancel| {
            Box::pin(default_item_executor(core, conn, action, params, cancel))
        });
        let runner = Arc::new(Self {
            core: core.clone(),
            controls: Mutex::new(HashMap::new()),
            running_tasks: Mutex::new(HashMap::new()),
            closed: AtomicBool::new(false),
            broadcast_pending: AtomicBool::new(false),
            executor: RwLock::new(default_exec),
        });
        let weak = Arc::downgrade(&runner);
        core.add_shutdown_hook(move || {
            let weak = weak.clone();
            async move {
                if let Some(r) = weak.upgrade() {
                    r.close().await;
                }
            }
        });
        runner
    }

    pub fn set_executor(&self, exec: ItemExecutor) {
        if let Ok(mut g) = self.executor.write() {
            *g = exec;
        }
    }

    fn get_executor(&self) -> ItemExecutor {
        self.executor.read().map(|g| g.clone()).unwrap_or_else(|_| {
            Arc::new(|core, conn, action, params, cancel| {
                Box::pin(default_item_executor(core, conn, action, params, cancel))
            })
        })
    }

    pub async fn start_job(
        self: &Arc<Self>,
        input: Value,
        username: String,
        user_id: Option<String>,
        ip: &str,
    ) -> CoreResult<Value> {
        self.start_job_internal(input, username, user_id, ip, None, None).await
    }

    async fn start_job_internal(
        self: &Arc<Self>,
        input: Value,
        username: String,
        user_id: Option<String>,
        ip: &str,
        parent_job_id: Option<String>,
        resolved_overrides: Option<HashMap<String, Value>>,
    ) -> CoreResult<Value> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(CoreError::new(503, "批量任务服务正在关闭"));
        }
        let body = body_obj(&input);
        let action = body.get("action").map(js_string).unwrap_or_default();
        let meta = action_meta(&action)
            .ok_or_else(|| CoreError::bad_request(format!("不支持的批量动作：{action}")))?;

        let mut raw_options = body
            .get("options")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        if action == "frp.upgrade" {
            let missing = match raw_options.get("timeoutMs") {
                None | Some(Value::Null) => true,
                _ => false,
            };
            if missing {
                raw_options.insert("timeoutMs".to_string(), json!(120000));
            }
        }
        let options = normalize_options(Some(&Value::Object(raw_options)));
        let params = body
            .get("params")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();

        let db = self.core.db.clone();
        let uname = if username.is_empty() { "system".to_string() } else { username };
        let action_for_meta = action.clone();
        let meta_label = meta.label.clone();
        let ip_str = ip.to_string();

        let (id, job_dto, ctrl) = db
            .run(move |conn| {
                let all_nodes = list_node_dtos(conn)?;
                let mut pf_input = body.clone();
                pf_input.insert("params".to_string(), Value::Object(params.clone()));
                let options_json_val = serde_json::to_value(&options).unwrap_or(json!({}));
                pf_input.insert("options".to_string(), options_json_val.clone());

                let pf = preflight_batch_value(&Value::Object(pf_input), &all_nodes)?;
                if pf.get("eligible").and_then(|v| v.as_i64()).unwrap_or(0) == 0 {
                    return Err(
                        CoreError::bad_request("没有可执行的目标节点，请查看预检详情（preflight）")
                            .with_preflight(pf),
                    );
                }

                let id = uuid();
                let now = now_iso();
                let label_time = if now.len() >= 19 { &now[11..19] } else { "00:00:00" };
                let custom_name = utf16_prefix(str_or_empty(body.get("name")).trim(), 120);
                let name = if custom_name.is_empty() {
                    format!("{meta_label}-{label_time}")
                } else {
                    custom_name
                };

                let empty_items = Vec::new();
                let items = pf.get("items").and_then(|v| v.as_array()).unwrap_or(&empty_items);
                let target_ids: Vec<Value> = items
                    .iter()
                    .map(|it| it.get("nodeId").cloned().unwrap_or(Value::Null))
                    .collect();
                let total = pf.get("total").and_then(|v| v.as_i64()).unwrap_or(0);
                let skipped = pf.get("skipped").and_then(|v| v.as_i64()).unwrap_or(0);
                let parent_val = parent_job_id.clone().map(Value::String).unwrap_or(Value::Null);

                run_sql(
                    conn,
                    "INSERT INTO batch_jobs (
                      id, name, action, status, target_ids_json, params_json, options_json,
                      total, completed, succeeded, failed, skipped, running, created_by, created_at, parent_job_id
                    ) VALUES (?1, ?2, ?3, 'queued', ?4, ?5, ?6, ?7, 0, 0, 0, ?8, 0, ?9, ?10, ?11)",
                    &[
                        json!(id),
                        json!(name),
                        json!(action_for_meta),
                        json!(serde_json::to_string(&target_ids).unwrap_or_default()),
                        json!(serde_json::to_string(&params).unwrap_or_default()),
                        json!(serde_json::to_string(&options_json_val).unwrap_or_default()),
                        json!(total),
                        json!(skipped),
                        json!(uname),
                        json!(now),
                        parent_val,
                    ],
                )?;

                for it in items {
                    let item = it.as_object().cloned().unwrap_or_default();
                    let node_id = item.get("nodeId").map(str_or_empty).unwrap_or_default();
                    let elig = item.get("eligible").and_then(|v| v.as_bool()).unwrap_or(false);
                    let rp = resolved_overrides
                        .as_ref()
                        .and_then(|ov| ov.get(&node_id))
                        .cloned()
                        .or_else(|| item.get("resolvedParams").cloned())
                        .unwrap_or_else(|| json!({}));
                    run_sql(
                        conn,
                        "INSERT INTO batch_job_items (
                          id, job_id, node_id, node_name, kind, status, attempt, message, output, resolved_params_json, finished_at
                        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, '', ?8, ?9)",
                        &[
                            json!(uuid()),
                            json!(id),
                            json!(node_id),
                            item.get("nodeName").cloned().unwrap_or(json!("")),
                            item.get("kind").cloned().unwrap_or(json!("")),
                            json!(if elig { "pending" } else { "skipped" }),
                            item.get("reason").filter(|v| js_truthy(v)).cloned().unwrap_or(json!("")),
                            json!(serde_json::to_string(&rp).unwrap_or_default()),
                            if elig { Value::Null } else { json!(now) },
                        ],
                    )?;
                }

                write_audit(
                    conn,
                    &json!({
                        "userId": user_id,
                        "username": uname,
                        "action": "batch.create",
                        "resourceType": "batch_job",
                        "resourceId": id,
                        "targetName": name,
                        "detail": format!(
                            "{}：共 {} 个目标，可执行 {} 个，跳过 {} 个{}",
                            meta_label, total,
                            pf.get("eligible").and_then(|v| v.as_i64()).unwrap_or(0),
                            skipped,
                            if options.dry_run { "（Dry-run 预演）" } else { "" }
                        ),
                        "ip": ip_str,
                    }),
                )?;

                let dto = get_job_dto(conn, &id)?.unwrap();
                Ok((id, dto, JobControl::new()))
            })
            .await?;

        let job_value = serde_json::to_value(&job_dto)?;
        if let Ok(mut m) = self.controls.lock() {
            m.insert(id.clone(), ctrl.clone());
        }

        let me = Arc::clone(self);
        let id_bg = id.clone();
        let cancel_tok = ctrl.token.clone();
        let handle = tokio::spawn(async move {
            tokio::select! {
                _ = tokio::time::sleep(std::time::Duration::from_millis(25)) => {}
                _ = cancel_tok.cancelled() => {}
            }
            let _ = me.run_job(&id_bg).await;
            if let Ok(mut running) = me.running_tasks.lock() {
                running.remove(&id_bg);
            }
        });
        if let Ok(mut m) = self.running_tasks.lock() {
            m.insert(id, handle);
        }

        Ok(job_value)
    }

    fn schedule_broadcast_tick(self: &Arc<Self>) {
        if self
            .broadcast_pending
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            let weak = Arc::downgrade(self);
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(120)).await;
                if let Some(me) = weak.upgrade() {
                    me.broadcast_pending.store(false, Ordering::SeqCst);
                    me.core.broadcast("batch");
                }
            });
        }
    }

    async fn run_job(self: &Arc<Self>, job_id: &str) -> CoreResult<()> {
        let jid = job_id.to_string();
        let job_row = self
            .core
            .db
            .run(move |conn| get_one(conn, "SELECT * FROM batch_jobs WHERE id = ?1", &[json!(jid)]))
            .await?;
        let Some(job_row) = job_row else {
            self.controls.lock().ok().map(|mut m| m.remove(job_id));
            return Ok(());
        };

        let ctrl = self
            .controls
            .lock()
            .ok()
            .and_then(|m| m.get(job_id).cloned())
            .unwrap_or_else(JobControl::new);
        self.controls
            .lock()
            .ok()
            .map(|mut m| m.insert(job_id.to_string(), ctrl.clone()));

        if ctrl.user_cancelled.load(Ordering::SeqCst) || job_row.get("status").map(str_or_empty) == Some("cancelled".into()) {
            self.cancel_remaining_pending(job_id, "任务已取消").await?;
            self.sync_counts(job_id).await?;
            let jid2 = job_id.to_string();
            self.core
                .db
                .run(move |conn| {
                    run_sql(
                        conn,
                        "UPDATE batch_jobs SET status = 'cancelled', finished_at = ?1 WHERE id = ?2",
                        &[json!(now_iso()), json!(jid2)],
                    )?;
                    Ok(())
                })
                .await?;
            self.controls.lock().ok().map(|mut m| m.remove(job_id));
            self.core.broadcast("batch");
            return Ok(());
        }

        let options_raw: Value = serde_json::from_str(
            job_row.get("options_json").and_then(|v| v.as_str()).unwrap_or("{}"),
        )
        .unwrap_or(json!({}));
        let options = normalize_options(Some(&options_raw));
        let action = job_row.get("action").map(str_or_empty).unwrap_or_default();
        let params = json_string_object(job_row.get("params_json"));

        let jid_start = job_id.to_string();
        self.core
            .db
            .run(move |conn| {
                run_sql(
                    conn,
                    "UPDATE batch_jobs SET status = 'running', started_at = COALESCE(started_at, ?1) WHERE id = ?2",
                    &[json!(now_iso()), json!(jid_start)],
                )?;
                Ok(())
            })
            .await?;
        self.sync_counts(job_id).await?;
        self.core.broadcast("batch");

        let jid_p = job_id.to_string();
        let pending = self
            .core
            .db
            .run(move |conn| {
                all_sql(
                    conn,
                    "SELECT * FROM batch_job_items WHERE job_id = ?1 AND status = 'pending' ORDER BY rowid ASC",
                    &[json!(jid_p)],
                )
            })
            .await?;

        let pending_arc = Arc::new(pending);
        let cursor = Arc::new(AtomicUsize::new(0));
        let worker_count = (options.concurrency as usize)
            .max(1)
            .min(pending_arc.len().max(1));

        let params_arc = Arc::new(params);
        let mut workers = Vec::new();
        for _ in 0..worker_count {
            let me = Arc::clone(self);
            let p_list = pending_arc.clone();
            let cur = cursor.clone();
            let opts = options.clone();
            let act = action.clone();
            let p_map = params_arc.clone();
            let ctrl_c = ctrl.clone();
            let jid_c = job_id.to_string();
            workers.push(tokio::spawn(async move {
                loop {
                    if me.closed.load(Ordering::SeqCst) || ctrl_c.user_cancelled.load(Ordering::SeqCst) {
                        let msg = if ctrl_c.user_cancelled.load(Ordering::SeqCst) { "任务已取消" } else { "服务正在关闭" };
                        let _ = me.cancel_remaining_pending(&jid_c, msg).await;
                        break;
                    }
                    if ctrl_c.stop_triggered.load(Ordering::SeqCst) && !opts.dry_run {
                        let _ = me.cancel_remaining_pending(&jid_c, "因前序失败中止（遇错即停）").await;
                        break;
                    }
                    let idx = cur.fetch_add(1, Ordering::SeqCst);
                    if idx >= p_list.len() {
                        break;
                    }
                    let item = &p_list[idx];
                    let _ = me.execute_item(item, &jid_c, &act, &p_map, &opts, &ctrl_c).await;
                    let _ = me.sync_counts(&jid_c).await;
                    me.schedule_broadcast_tick();

                    if !opts.dry_run && opts.stop_on_error {
                        let iid = item.get("id").map(str_or_empty).unwrap_or_default();
                        let st = me
                            .core
                            .db
                            .run(move |conn| {
                                Ok(get_one(conn, "SELECT status FROM batch_job_items WHERE id = ?1", &[json!(iid)])?
                                    .and_then(|r| r.get("status").map(str_or_empty)))
                            })
                            .await
                            .unwrap_or(None);
                        if st.as_deref() == Some("failed") {
                            ctrl_c.stop_triggered.store(true, Ordering::SeqCst);
                        }
                    }
                }
            }));
        }

        let _ = join_all(workers).await;
        if self.closed.load(Ordering::SeqCst) {
            return Ok(());
        }

        let jid_end = job_id.to_string();
        self.core
            .db
            .run(move |conn| {
                run_sql(
                    conn,
                    "UPDATE batch_job_items SET status = 'cancelled', message = COALESCE(NULLIF(message,''), '任务结束'), finished_at = ?1 WHERE job_id = ?2 AND status IN ('pending','running')",
                    &[json!(now_iso()), json!(jid_end)],
                )?;
                Ok(())
            })
            .await?;
        self.sync_counts(job_id).await?;

        let job_now = self.get_job(job_id).await?;
        let final_status = if ctrl.user_cancelled.load(Ordering::SeqCst) {
            "cancelled"
        } else if options.dry_run {
            "dry_run"
        } else if job_now.failed == 0 {
            "completed"
        } else if job_now.succeeded > 0 {
            "partial"
        } else {
            "failed"
        };

        let jid_f = job_id.to_string();
        let fstatus = final_status.to_string();
        self.core
            .db
            .run(move |conn| {
                run_sql(
                    conn,
                    "UPDATE batch_jobs SET status = ?1, finished_at = ?2 WHERE id = ?3",
                    &[json!(fstatus), json!(now_iso()), json!(jid_f)],
                )?;
                Ok(())
            })
            .await?;
        self.controls.lock().ok().map(|mut m| m.remove(job_id));
        self.core.broadcast("batch");

        let audit_status = if final_status == "failed" { "failed" } else { "info" };
        let detail = format!(
            "结果 {}：成功 {}，失败 {}，跳过/取消 {}，共 {}",
            final_status, job_now.succeeded, job_now.failed, job_now.skipped, job_now.total
        );
        let jid_a = job_id.to_string();
        let tname = job_now.name.clone();
        self.core
            .db
            .run(move |conn| {
                write_audit(
                    conn,
                    &json!({
                        "username": "system",
                        "action": "batch.complete",
                        "resourceType": "batch_job",
                        "resourceId": jid_a,
                        "targetName": tname,
                        "status": audit_status,
                        "detail": detail,
                    }),
                )?;
                Ok(())
            })
            .await?;

        const REFRESH_ACTIONS: [&str; 12] = [
            "proxy.create", "proxy.update", "proxy.delete",
            "visitor.create", "visitor.update", "visitor.delete",
            "config.merge", "config.replace", "service.restart",
            "frp.upgrade", "frps.clearOffline", "frpc.reload",
        ];
        if !options.dry_run && REFRESH_ACTIONS.contains(&action.as_str()) {
            let me_weak = Arc::downgrade(self);
            let jid_bg = job_id.to_string();
            tokio::spawn(async move {
                let mut node_ids: Vec<String> = Vec::new();
                if let Some(me) = me_weak.upgrade() {
                    let list = me
                        .core
                        .db
                        .run(move |conn| {
                            all_sql(
                                conn,
                                "SELECT node_id FROM batch_job_items WHERE job_id = ?1 AND status = 'success' ORDER BY rowid ASC",
                                &[json!(jid_bg)],
                            )
                        })
                        .await
                        .unwrap_or_default();
                    for row in list.into_iter().take(30) {
                        node_ids.push(row.get("node_id").map(str_or_empty).unwrap_or_default());
                    }
                }
                let cursor = Arc::new(AtomicUsize::new(0));
                let ids = Arc::new(node_ids);
                let mut futs = Vec::new();
                for _ in 0..4 {
                    let weak = me_weak.clone();
                    let ids_c = ids.clone();
                    let cur = cursor.clone();
                    futs.push(tokio::spawn(async move {
                        loop {
                            let idx = cur.fetch_add(1, Ordering::SeqCst);
                            if idx >= ids_c.len() {
                                break;
                            }
                            if let Some(me) = weak.upgrade() {
                                if me.closed.load(Ordering::SeqCst) {
                                    break;
                                }
                                if let Some(trig) = me.core.node_probe_trigger() {
                                    let _ = trig.refresh_node(&ids_c[idx], false).await;
                                }
                            }
                        }
                    }));
                }
                let _ = join_all(futs).await;
                if let Some(me) = me_weak.upgrade() {
                    if !me.closed.load(Ordering::SeqCst) {
                        me.core.broadcast("nodes");
                        me.core.broadcast("overview");
                    }
                }
            });
        }

        Ok(())
    }

    async fn get_job(&self, id: &str) -> CoreResult<BatchJobDto> {
        let id_c = id.to_string();
        self.core
            .db
            .run(move |conn| Ok(get_job_dto(conn, &id_c)?.unwrap_or_else(|| BatchJobDto {
                id: String::new(), name: String::new(), action: String::new(), status: String::new(),
                total: 0, completed: 0, succeeded: 0, failed: 0, skipped: 0, running: 0, progress: 0,
                options: BatchOptions::default(), params: Map::new(), created_by: String::new(),
                created_at: String::new(), started_at: None, finished_at: None, parent_job_id: None,
            })))
            .await
    }

    async fn sync_counts(&self, job_id: &str) -> CoreResult<()> {
        let jid = job_id.to_string();
        self.core.db.run(move |conn| sync_job_counts(conn, &jid)).await
    }

    async fn cancel_remaining_pending(&self, job_id: &str, message: &str) -> CoreResult<()> {
        let jid = job_id.to_string();
        let msg = message.to_string();
        self.core
            .db
            .run(move |conn| {
                run_sql(
                    conn,
                    "UPDATE batch_job_items SET status = 'cancelled', message = ?1, finished_at = ?2 WHERE job_id = ?3 AND status = 'pending'",
                    &[json!(msg), json!(now_iso()), json!(jid)],
                )?;
                Ok(())
            })
            .await
    }

    async fn mark_item_running(&self, item_id: &str, attempt: i64) -> CoreResult<()> {
        let iid = item_id.to_string();
        self.core
            .db
            .run(move |conn| {
                run_sql(
                    conn,
                    "UPDATE batch_job_items SET status = 'running', attempt = ?1, started_at = COALESCE(started_at, ?2), finished_at = NULL, message = '' WHERE id = ?3",
                    &[json!(attempt), json!(now_iso()), json!(iid)],
                )?;
                Ok(())
            })
            .await
    }

    async fn mark_item_done(
        &self,
        item_id: &str,
        status: &str,
        started_ms: i64,
        message: &str,
        output: &str,
        backup_id: Option<String>,
    ) -> CoreResult<()> {
        let iid = item_id.to_string();
        let st = status.to_string();
        let dur = (now_ms() - started_ms).max(0);
        let msg = utf16_prefix(message, 1000);
        let out = utf16_prefix(output, 20000);
        self.core
            .db
            .run(move |conn| {
                run_sql(
                    conn,
                    "UPDATE batch_job_items SET status = ?1, duration_ms = ?2, message = ?3, output = ?4, backup_id = ?5, finished_at = ?6 WHERE id = ?7",
                    &[json!(st), json!(dur), json!(msg), json!(out), backup_id.map(Value::String).unwrap_or(Value::Null), json!(now_iso()), json!(iid)],
                )?;
                Ok(())
            })
            .await
    }

    async fn execute_item(
        &self,
        item: &Map<String, Value>,
        _job_id: &str,
        action: &str,
        job_params: &Map<String, Value>,
        options: &BatchOptions,
        ctrl: &JobControl,
    ) -> CoreResult<()> {
        let started_ms = now_ms();
        let item_id = item.get("id").map(str_or_empty).unwrap_or_default();
        let node_id = item.get("node_id").map(str_or_empty).unwrap_or_default();

        let raw_node = self
            .core
            .db
            .run(move |conn| crate::db::rows::get_node_raw(conn, &node_id))
            .await?;
        let Some(raw_node) = raw_node else {
            return self.mark_item_done(&item_id, "failed", started_ms, "目标节点已被删除", "", None).await;
        };

        let mut conn = crate::db::rows::row_to_conn_input(&raw_node, &self.core.security);
        conn.timeout_ms = conn.timeout_ms.min(options.timeout_ms);

        let rp = item
            .get("resolved_params_json")
            .and_then(|v| v.as_str())
            .and_then(|s| serde_json::from_str::<Map<String, Value>>(s).ok())
            .unwrap_or_default();
        let mut params = job_params.clone();
        for (k, v) in rp {
            params.insert(k, v);
        }

        if options.dry_run {
            self.mark_item_running(&item_id, 1).await?;
            let ms: u64 = rand::thread_rng().gen_range(120..340);
            tokio::select! {
                _ = tokio::time::sleep(std::time::Duration::from_millis(ms)) => {}
                _ = ctrl.token.cancelled() => {}
            }
            if ctrl.user_cancelled.load(Ordering::SeqCst) {
                return self.mark_item_done(&item_id, "cancelled", started_ms, "任务已取消", "", None).await;
            }
            let preview = serde_json::to_string_pretty(&json!({
                "dryRun": true,
                "target": conn.name,
                "action": action,
                "resolvedParams": params,
            }))
            .unwrap_or_default();
            return self
                .mark_item_done(&item_id, "success", started_ms, "预演通过（未执行任何实际变更）", &preview, None)
                .await;
        }

        let max_attempts = options.retry_count + 1;
        for attempt in 1..=max_attempts {
            if ctrl.user_cancelled.load(Ordering::SeqCst) || self.closed.load(Ordering::SeqCst) {
                return self.mark_item_done(&item_id, "cancelled", started_ms, "任务已取消", "", None).await;
            }
            if ctrl.stop_triggered.load(Ordering::SeqCst) {
                let iid = item_id.clone();
                self.core
                    .db
                    .run(move |conn| {
                        run_sql(
                            conn,
                            "UPDATE batch_job_items SET status = 'cancelled', message = '因前序失败中止', finished_at = ?1 WHERE id = ?2",
                            &[json!(now_iso()), json!(iid)],
                        )?;
                        Ok(())
                    })
                    .await?;
                return Ok(());
            }

            self.mark_item_running(&item_id, attempt).await?;
            let exec = self.get_executor();
            let item_cancel = ctrl.token.child_token();
            let fut = exec(self.core.clone(), conn.clone(), action.to_string(), params.clone(), item_cancel.clone());
            let timeout_ms = options.timeout_ms.max(1) as u64;
            let outcome = tokio::select! {
                res = fut => res,
                _ = tokio::time::sleep(std::time::Duration::from_millis(timeout_ms)) => {
                    item_cancel.cancel();
                    Err(format!("执行超时（{timeout_ms}ms）"))
                }
            };

            match outcome {
                Ok(res) => {
                    if ctrl.user_cancelled.load(Ordering::SeqCst) {
                        return self.mark_item_done(&item_id, "cancelled", started_ms, "任务已取消", "", None).await;
                    }
                    return self
                        .mark_item_done(&item_id, "success", started_ms, &res.message, &res.output, res.backup_id)
                        .await;
                }
                Err(msg) => {
                    if ctrl.user_cancelled.load(Ordering::SeqCst) || msg.contains("任务已取消") {
                        return self.mark_item_done(&item_id, "cancelled", started_ms, "任务已取消", "", None).await;
                    }
                    if attempt < max_attempts {
                        let retry_msg = format!("第 {attempt} 次失败：{msg}，准备重试…");
                        let iid = item_id.clone();
                        self.core
                            .db
                            .run(move |conn| {
                                run_sql(conn, "UPDATE batch_job_items SET message = ?1 WHERE id = ?2", &[json!(retry_msg), json!(iid)])?;
                                Ok(())
                            })
                            .await?;
                        tokio::select! {
                            _ = tokio::time::sleep(std::time::Duration::from_millis((250 * attempt) as u64)) => {}
                            _ = ctrl.token.cancelled() => {}
                        }
                        continue;
                    }
                    return self.mark_item_done(&item_id, "failed", started_ms, &msg, "", None).await;
                }
            }
        }
        Ok(())
    }

    pub async fn cancel_job(self: &Arc<Self>, id: &str, username: &str) -> CoreResult<Value> {
        let job = self.get_job(id).await?;
        if job.id.is_empty() {
            return Err(CoreError::not_found("批量任务不存在"));
        }
        if job.status != "queued" && job.status != "running" {
            return Ok(serde_json::to_value(job)?);
        }

        if let Some(ctrl) = self.controls.lock().ok().and_then(|m| m.get(id).cloned()) {
            ctrl.user_cancelled.store(true, Ordering::SeqCst);
            ctrl.token.cancel();
        }

        self.cancel_remaining_pending(id, "任务已取消").await?;
        self.sync_counts(id).await?;

        if job.status == "queued" {
            let jid = id.to_string();
            let running_count = self
                .core
                .db
                .run(move |conn| {
                    let r = get_one(
                        conn,
                        "SELECT SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS r FROM batch_job_items WHERE job_id = ?1",
                        &[json!(jid)],
                    )?;
                    Ok(r.and_then(|row| row.get("r").cloned()).map(|v| js_to_number(&v) as i64).unwrap_or(0))
                })
                .await?;
            if running_count == 0 {
                let jid2 = id.to_string();
                self.core
                    .db
                    .run(move |conn| {
                        run_sql(
                            conn,
                            "UPDATE batch_jobs SET status = 'cancelled', finished_at = ?1 WHERE id = ?2",
                            &[json!(now_iso()), json!(jid2)],
                        )?;
                        Ok(())
                    })
                    .await?;
            }
        }

        let uname = if username.is_empty() { "system".to_string() } else { username.to_string() };
        let id_c = id.to_string();
        self.core
            .db
            .run(move |conn| {
                write_audit(
                    conn,
                    &json!({
                        "username": uname,
                        "action": "batch.cancel",
                        "resourceType": "batch_job",
                        "resourceId": id_c,
                        "targetName": job.name,
                        "status": "info",
                        "detail": "用户请求取消批量任务",
                    }),
                )?;
                Ok(())
            })
            .await?;
        self.core.broadcast("batch");
        Ok(serde_json::to_value(self.get_job(id).await?)?)
    }

    pub async fn retry_job(self: &Arc<Self>, id: &str, username: &str, user_id: Option<String>, ip: &str) -> CoreResult<Value> {
        let orig = self.get_job(id).await?;
        if orig.id.is_empty() {
            return Err(CoreError::not_found("原批量任务不存在"));
        }
        let id_c = id.to_string();
        let failed_rows = self
            .core
            .db
            .run(move |conn| {
                all_sql(
                    conn,
                    "SELECT * FROM batch_job_items WHERE job_id = ?1 AND status = 'failed' ORDER BY rowid ASC",
                    &[json!(id_c)],
                )
            })
            .await?;
        if failed_rows.is_empty() {
            return Err(CoreError::bad_request("该任务没有失败项可供重试"));
        }

        let mut target_ids: Vec<Value> = Vec::new();
        let mut overrides = HashMap::new();
        for r in &failed_rows {
            let nid = r.get("node_id").map(str_or_empty).unwrap_or_default();
            let rp = r
                .get("resolved_params_json")
                .and_then(|v| v.as_str())
                .and_then(|s| serde_json::from_str::<Value>(s).ok())
                .unwrap_or_else(|| json!({}));
            overrides.insert(nid.clone(), rp);
            target_ids.push(json!(nid));
        }

        let mut dry_run = orig.options.dry_run;
        if orig.status == "dry_run" {
            dry_run = true;
        }
        let name: String = format!("{}（失败重试）", orig.name).chars().take(120).collect();
        let input = json!({
            "name": name,
            "action": orig.action,
            "targetIds": target_ids,
            "params": Value::Object(orig.params),
            "options": {
                "concurrency": orig.options.concurrency,
                "stopOnError": orig.options.stop_on_error,
                "timeoutMs": orig.options.timeout_ms,
                "dryRun": dry_run,
                "retryCount": orig.options.retry_count,
            },
        });
        self.start_job_internal(input, username.to_string(), user_id, ip, Some(id.to_string()), Some(overrides))
            .await
    }

    pub async fn close(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Ok(mut m) = self.controls.lock() {
            for (_, ctrl) in m.iter() {
                ctrl.user_cancelled.store(true, Ordering::SeqCst);
                ctrl.token.cancel();
            }
            m.clear();
        }
        let handles: Vec<_> = self
            .running_tasks
            .lock()
            .ok()
            .map(|mut m| m.drain().map(|(_, h)| h).collect())
            .unwrap_or_default();
        if !handles.is_empty() {
            let futs = handles.into_iter().map(|h| async move { let _ = h.await; });
            let _ = tokio::time::timeout(std::time::Duration::from_millis(2500), join_all(futs)).await;
        }
    }

    pub async fn wait_for_terminal(&self, job_id: &str, timeout_ms: u64) -> CoreResult<BatchJobDto> {
        let deadline = now_ms() + timeout_ms as i64;
        loop {
            let job = self.get_job(job_id).await?;
            if !job.id.is_empty() && job.status != "queued" && job.status != "running" {
                return Ok(job);
            }
            if now_ms() > deadline {
                return Err(CoreError::new(504, format!("等待批量任务 {job_id} 完成超时")));
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }
}

pub fn sync_job_counts(conn: &Connection, job_id: &str) -> CoreResult<()> {
    let row = get_one(
        conn,
        "SELECT
          COUNT(*) AS total,
          COALESCE(SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END), 0) AS succeeded,
          COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
          COALESCE(SUM(CASE WHEN status IN ('skipped','cancelled') THEN 1 ELSE 0 END), 0) AS skipped,
          COALESCE(SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END), 0) AS running,
          COALESCE(SUM(CASE WHEN status IN ('success','failed','skipped','cancelled') THEN 1 ELSE 0 END), 0) AS completed
         FROM batch_job_items WHERE job_id = ?1",
        &[json!(job_id)],
    )?
    .unwrap_or_default();
    let num = |k: &str| row.get(k).map(js_to_number).unwrap_or(0.0) as i64;
    run_sql(
        conn,
        "UPDATE batch_jobs SET total = ?1, completed = ?2, succeeded = ?3, failed = ?4, skipped = ?5, running = ?6 WHERE id = ?7",
        &[
            json!(num("total")),
            json!(num("completed")),
            json!(num("succeeded")),
            json!(num("failed")),
            json!(num("skipped")),
            json!(num("running")),
            json!(job_id),
        ],
    )?;
    Ok(())
}

fn json_string_object(v: Option<&Value>) -> Map<String, Value> {
    v.and_then(|v| v.as_str())
        .and_then(|s| serde_json::from_str::<Map<String, Value>>(s).ok())
        .unwrap_or_default()
}

// ---------------- Default service-backed executor (wired to frp::service) ----------------

async fn default_item_executor(
    _core: Arc<RuntimeCore>,
    _conn: NodeConnInput,
    action: String,
    _params: Map<String, Value>,
    _cancel: CancellationToken,
) -> Result<ItemOutcome, String> {
    Err(format!("批量动作执行器尚未连接：{action}"))
}

// ---------------- Route handlers ----------------

pub fn attach_batch_runner(core: &Arc<RuntimeCore>) -> Arc<BatchRunner> {
    if let Some(existing) = core.extension::<BatchRunner>(EXT_BATCH) {
        return existing;
    }
    let runner = BatchRunner::new(core.clone());
    core.set_extension(EXT_BATCH, runner.clone());
    runner
}

fn get_or_attach(core: &Arc<RuntimeCore>) -> Arc<BatchRunner> {
    attach_batch_runner(core)
}

async fn route_actions(_core: Arc<RuntimeCore>, _ctx: RequestContext, _req: ApiRequest) -> CoreResult<ApiResponse> {
    Ok(ApiResponse::ok(batch_actions_value()))
}

async fn route_preflight(core: Arc<RuntimeCore>, _ctx: RequestContext, req: ApiRequest) -> CoreResult<ApiResponse> {
    let body = req.body;
    let pf = core
        .db
        .run(move |conn| {
            let nodes = list_node_dtos(conn)?;
            preflight_batch_value(&body, &nodes)
        })
        .await?;
    Ok(ApiResponse::ok(pf))
}

async fn route_list_jobs(core: Arc<RuntimeCore>, _ctx: RequestContext, req: ApiRequest) -> CoreResult<ApiResponse> {
    let q = |k: &str| qstr(req.query.get(k));
    let lim_raw = js_to_number(&json!(if q("limit").is_empty() { "50".to_string() } else { q("limit") }));
    let limit = (js_round(if lim_raw.is_finite() && lim_raw != 0.0 { lim_raw } else { 50.0 }) as i64).clamp(1, 500);
    let status = q("status");
    let list = core
        .db
        .run(move |conn| {
            let rows = if !status.is_empty() {
                let statuses: Vec<String> = status.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
                if !statuses.is_empty() {
                    let placeholders: Vec<String> = (1..=statuses.len()).map(|i| format!("?{i}")).collect();
                    let mut params: Vec<Value> = statuses.into_iter().map(Value::String).collect();
                    params.push(json!(limit));
                    let sql = format!(
                        "SELECT * FROM batch_jobs WHERE status IN ({}) ORDER BY created_at DESC, rowid DESC LIMIT ?{}",
                        placeholders.join(","),
                        params.len()
                    );
                    all_sql(conn, &sql, &params)?
                } else {
                    all_sql(conn, "SELECT * FROM batch_jobs ORDER BY created_at DESC, rowid DESC LIMIT ?1", &[json!(limit)])?
                }
            } else {
                all_sql(conn, "SELECT * FROM batch_jobs ORDER BY created_at DESC, rowid DESC LIMIT ?1", &[json!(limit)])?
            };
            let dtos: Vec<BatchJobDto> = rows.iter().map(row_to_job_dto).collect();
            Ok(serde_json::to_value(dtos)?)
        })
        .await?;
    Ok(ApiResponse::ok(list))
}

async fn route_create_job(core: Arc<RuntimeCore>, ctx: RequestContext, req: ApiRequest) -> CoreResult<ApiResponse> {
    let body = body_obj(&req.body);
    if !body.get("action").map(js_truthy).unwrap_or(false) {
        return Err(CoreError::bad_request("缺少批量动作 action"));
    }
    let runner = get_or_attach(&core);
    let job = runner.start_job(Value::Object(body), ctx.username(), Some(ctx.user_id()), "local").await?;
    Ok(ApiResponse::ok(json!({ "job": job })))
}

async fn route_get_job(core: Arc<RuntimeCore>, ctx: RequestContext, _req: ApiRequest) -> CoreResult<ApiResponse> {
    let id = ctx.param("id").to_string();
    let res = core
        .db
        .run(move |conn| {
            let job = get_job_dto(conn, &id)?.ok_or_else(|| CoreError::not_found("批量任务不存在"))?;
            let items = all_sql(conn, "SELECT * FROM batch_job_items WHERE job_id = ?1 ORDER BY rowid ASC", &[json!(job.id)])?;
            let dtos: Vec<_> = items.iter().map(row_to_job_item_dto).collect();
            Ok(json!({ "job": job, "items": dtos }))
        })
        .await?;
    Ok(ApiResponse::ok(res))
}

async fn route_cancel_job(core: Arc<RuntimeCore>, ctx: RequestContext, _req: ApiRequest) -> CoreResult<ApiResponse> {
    let runner = get_or_attach(&core);
    let job = runner.cancel_job(ctx.param("id"), &ctx.username()).await?;
    Ok(ApiResponse::ok(json!({ "job": job })))
}

async fn route_retry_job(core: Arc<RuntimeCore>, ctx: RequestContext, _req: ApiRequest) -> CoreResult<ApiResponse> {
    let runner = get_or_attach(&core);
    let job = runner
        .retry_job(ctx.param("id"), &ctx.username(), Some(ctx.user_id()), "local")
        .await?;
    Ok(ApiResponse::ok(json!({ "job": job })))
}

pub fn routes() -> Vec<(&'static str, &'static str, HandlerFn)> {
    vec![
        ("GET", "/batch/actions", boxed_handler(route_actions)),
        ("POST", "/batch/preflight", boxed_handler(route_preflight)),
        ("GET", "/batch/jobs", boxed_handler(route_list_jobs)),
        ("POST", "/batch/jobs", boxed_handler(route_create_job)),
        ("GET", "/batch/jobs/:id", boxed_handler(route_get_job)),
        ("POST", "/batch/jobs/:id/cancel", boxed_handler(route_cancel_job)),
        ("POST", "/batch/jobs/:id/retry", boxed_handler(route_retry_job)),
    ]
}

