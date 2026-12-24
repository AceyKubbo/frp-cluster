use frp_core::AppCore;
use std::sync::Arc;
use tokio::sync::watch;

type CoreInitSlot = Result<Arc<AppCore>, String>;

/// Holds the desktop core once async initialization finishes.
///
/// Registering this state synchronously in Tauri's `setup` hook keeps the main
/// event loop free to paint the webview while `AppCore` opens the database and
/// starts runtime services in the background. Commands await readiness instead
/// of blocking window creation.
pub struct DesktopCoreState {
    tx: watch::Sender<Option<CoreInitSlot>>,
    rx: watch::Receiver<Option<CoreInitSlot>>,
}

impl DesktopCoreState {
    pub fn new() -> Self {
        let (tx, rx) = watch::channel(None);
        Self { tx, rx }
    }

    pub fn publisher(&self) -> watch::Sender<Option<CoreInitSlot>> {
        self.tx.clone()
    }

    /// Non-blocking lookup for exit/shutdown handling.
    pub fn current(&self) -> Option<Arc<AppCore>> {
        self.rx
            .borrow()
            .as_ref()
            .and_then(|slot| slot.as_ref().ok())
            .cloned()
    }

    pub async fn core(&self) -> Result<Arc<AppCore>, String> {
        let mut rx = self.rx.clone();
        loop {
            {
                let slot = rx.borrow_and_update();
                if let Some(result) = slot.as_ref() {
                    return result.clone();
                }
            }
            if rx.changed().await.is_err() {
                return Err("桌面核心初始化通道已关闭".to_string());
            }
        }
    }
}

impl Default for DesktopCoreState {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use frp_core::runtime::CoreRuntimeConfig;

    #[test]
    fn waits_for_core_initialization_and_serves_current() {
        tauri::async_runtime::block_on(async {
            let state = DesktopCoreState::new();
            assert!(state.current().is_none());

            let waiter = DesktopCoreState { tx: state.tx.clone(), rx: state.rx.clone() };
            let publisher = state.publisher();
            let dir = std::env::temp_dir().join(format!("frp-desktop-state-test-{}", std::process::id()));
            let core_dir = dir.clone();
            let handle = tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                let core = AppCore::new(&core_dir, CoreRuntimeConfig::default()).await.unwrap();
                publisher.send(Some(Ok(core))).unwrap();
            });

            let core = waiter.core().await.expect("core should initialize");
            assert!(Arc::ptr_eq(&core, &state.current().expect("current core ready")));
            handle.await.unwrap();
            let _ = std::fs::remove_dir_all(&dir);
        });
    }

    #[test]
    fn propagates_initialization_error_without_panicking() {
        tauri::async_runtime::block_on(async {
            let state = DesktopCoreState::new();
            let publisher = state.publisher();
            publisher.send(Some(Err("db locked".to_string()))).unwrap();

            assert!(state.current().is_none());
            assert_eq!(state.core().await.err(), Some("db locked".to_string()));
        });
    }
}
