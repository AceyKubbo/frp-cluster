use crate::db::rows::get_settings;
use crate::db::{get_one, run_sql};
use crate::error::CoreResult;
use crate::jsutil::{now_iso, str_or_empty, uuid};
use crate::runtime::{RuntimeCore, EXT_MONITOR};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

/// Port of `upsertActiveAlert` in `server/monitor.ts`. `params` is camelCase JSON:
/// `{ nodeId?, nodeName?, dedupeKey, severity, title, message }`. Returns `{ changed, id }`.
pub fn upsert_active_alert(conn: &Connection, params: &Value) -> CoreResult<Value> {
    let now = now_iso();
    let dedupe_key = str_or_empty(params.get("dedupeKey"));
    let title = str_or_empty(params.get("title"));
    let message = str_or_empty(params.get("message"));
    let severity = str_or_empty(params.get("severity"));
    let severity = if severity.is_empty() { "info".to_string() } else { severity };

    let existing = get_one(
        conn,
        "SELECT * FROM alerts WHERE dedupe_key = ?1 AND status != 'resolved' ORDER BY rowid DESC LIMIT 1",
        &[json!(dedupe_key)],
    )?;
    if let Some(ex) = existing {
        let ex_message = ex.get("message").map(str_or_empty).unwrap_or_default();
        let ex_severity = ex.get("severity").map(str_or_empty).unwrap_or_default();
        let ex_title = ex.get("title").map(str_or_empty).unwrap_or_default();
        let id = ex.get("id").map(str_or_empty).unwrap_or_default();
        if ex_message != message || ex_severity != severity || ex_title != title {
            let node_name_val = match params.get("nodeName") {
                Some(v) if !v.is_null() => v.clone(),
                _ => Value::Null,
            };
            run_sql(
                conn,
                "UPDATE alerts SET message = ?1, severity = ?2, title = ?3, updated_at = ?4, node_name = COALESCE(?5, node_name) WHERE id = ?6",
                &[json!(message), json!(severity), json!(title), json!(now), node_name_val, json!(id)],
            )?;
            return Ok(json!({ "changed": true, "id": id }));
        }
        return Ok(json!({ "changed": false, "id": id }));
    }

    let id = uuid();
    let node_id = params.get("nodeId").filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null);
    let node_name = params.get("nodeName").filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null);
    run_sql(
        conn,
        "INSERT INTO alerts (id, node_id, node_name, dedupe_key, severity, title, message, status, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'active', ?8, ?9)",
        &[
            json!(id),
            node_id,
            node_name,
            json!(dedupe_key),
            json!(severity),
            json!(title),
            json!(message),
            json!(now),
            json!(now),
        ],
    )?;
    Ok(json!({ "changed": true, "id": id }))
}

pub fn resolve_alerts_by_dedupe(conn: &Connection, dedupe_keys: &[String]) -> CoreResult<bool> {
    if dedupe_keys.is_empty() {
        return Ok(false);
    }
    let now = now_iso();
    let mut changed = false;
    for key in dedupe_keys {
        let r = run_sql(
            conn,
            "UPDATE alerts SET status = 'resolved', resolved_at = ?1, updated_at = ?2 WHERE dedupe_key = ?3 AND status != 'resolved'",
            &[json!(now), json!(now), json!(key)],
        )?;
        if r.changes > 0 {
            changed = true;
        }
    }
    Ok(changed)
}

pub fn cleanup_metrics(conn: &Connection) -> CoreResult<usize> {
    let retention_h = get_settings(conn)?.metrics_retention_hours.max(1);
    let cutoff_dt = chrono::Utc::now() - chrono::Duration::hours(retention_h);
    let cutoff = cutoff_dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let r = run_sql(conn, "DELETE FROM metric_samples WHERE ts < ?1", &[json!(cutoff)])?;
    Ok(r.changes as usize)
}

/// Periodic monitor scheduler. Delegates each collection pass to the installed `NodeProbeTrigger`
/// (`FrpServiceProbe`) so scheduling stays decoupled from FRP protocol details.
pub struct MonitorService {
    core: Arc<RuntimeCore>,
    stop_token: CancellationToken,
    started: AtomicBool,
}

impl MonitorService {
    pub fn new(core: Arc<RuntimeCore>) -> Arc<Self> {
        let stop_token = core.cancel.child_token();
        let mon = Arc::new(Self {
            core: core.clone(),
            stop_token,
            started: AtomicBool::new(false),
        });
        let weak = Arc::downgrade(&mon);
        core.add_shutdown_hook(move || {
            let weak = weak.clone();
            async move {
                if let Some(m) = weak.upgrade() {
                    m.stop();
                }
            }
        });
        mon
    }

    pub fn start(self: &Arc<Self>) {
        if self.started.swap(true, Ordering::SeqCst) {
            return;
        }
        let me = Arc::clone(self);
        tokio::spawn(async move {
            me.run_loop().await;
        });
    }

    pub fn stop(&self) {
        self.stop_token.cancel();
    }

    pub fn is_started(&self) -> bool {
        self.started.load(Ordering::SeqCst) && !self.stop_token.is_cancelled()
    }

    async fn run_loop(self: Arc<Self>) {
        // Initial pass 50ms after startup (matches monitor.ts start()).
        tokio::select! {
            _ = tokio::time::sleep(std::time::Duration::from_millis(50)) => {}
            _ = self.stop_token.cancelled() => return,
        }

        loop {
            if self.stop_token.is_cancelled() || self.core.cancel.is_cancelled() {
                break;
            }
            self.run_one_pass().await;

            let interval_sec = self
                .core
                .db
                .run(|conn| Ok(get_settings(conn)?.poll_interval_sec.clamp(5, 3600) as u64))
                .await
                .unwrap_or(15);

            tokio::select! {
                _ = tokio::time::sleep(std::time::Duration::from_secs(interval_sec)) => {}
                _ = self.stop_token.cancelled() => break,
                _ = self.core.settings_notify.notified() => {
                    // Poll interval changed in settings: reschedule immediately.
                    continue;
                }
            }
        }
    }

    async fn run_one_pass(&self) {
        if let Some(trigger) = self.core.node_probe_trigger() {
            if let Err(e) = trigger.refresh_all(6).await {
                tracing::warn!(error = %e.message, "monitor refresh_all failed");
            }
        }
        let _ = self.core.db.run(|conn| cleanup_metrics(conn)).await;
    }
}

pub fn attach_monitor(core: &Arc<RuntimeCore>) -> Arc<MonitorService> {
    if let Some(existing) = core.extension::<MonitorService>(EXT_MONITOR) {
        existing.start();
        return existing;
    }
    let mon = MonitorService::new(core.clone());
    core.set_extension(EXT_MONITOR, mon.clone());
    mon.start();
    mon
}

pub fn get_monitor(core: &RuntimeCore) -> Option<Arc<MonitorService>> {
    core.extension::<MonitorService>(EXT_MONITOR)
}
