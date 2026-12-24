use frp_core::AppCore;
use std::sync::Arc;
use tauri::{AppHandle, Emitter};

pub const EVENT_CHANNEL: &str = "frp:event";

pub fn spawn_event_bridge(app: AppHandle, core: Arc<AppCore>) {
    let mut rx = core.subscribe_events();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::select! {
                res = rx.recv() => {
                    match res {
                        Ok(ev) => {
                            if let Err(e) = app.emit(EVENT_CHANNEL, &ev) {
                                tracing::debug!("event emit skipped: {e}");
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                            tracing::warn!(skipped = n, "event bridge lagged; frontend refreshes on next event");
                            // Notify frontend with a broad refresh signal after lag so state cannot stay stale.
                            let _ = app.emit(EVENT_CHANNEL, serde_json::json!({ "type": "overview", "lagged": n, "ts": frp_core::jsutil::now_iso() }));
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    });
}
