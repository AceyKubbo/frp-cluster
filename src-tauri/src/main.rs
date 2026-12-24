#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod events;
mod state;

use frp_core::app_core::AppCoreBootstrapOptions;
use frp_core::bootstrap_dir::DataDirPointerStore;
use frp_core::runtime::CoreRuntimeConfig;
use frp_core::AppCore;
use state::DesktopCoreState;
use std::path::PathBuf;
use tauri::Manager;

struct LogGuardHolder {
    #[allow(dead_code)]
    guard: tracing_appender::non_blocking::WorkerGuard,
}

fn main() {
    let app = tauri::Builder::default()
        // Single-instance must be registered early so second launches focus existing window.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            commands::core_request,
            commands::bootstrap_status,
            commands::inspect_legacy_source,
            commands::run_legacy_migration,
            commands::initialize_fresh_database,
            commands::save_export_file,
            commands::pick_data_directory,
        ])
        .setup(|app| {
            // FRPCLUSTER_DEFAULT_DATA_DIR overrides the base default directory (used by E2E for
            // isolated pointer persistence tests; normal runs use app_local_data_dir).
            let default_dir = std::env::var("FRPCLUSTER_DEFAULT_DATA_DIR")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .or_else(|| app.path().app_local_data_dir().ok())
                .unwrap_or_else(|| PathBuf::from("./data"));
            let store = DataDirPointerStore::new(&default_dir);
            let env_override = std::env::var("FRPCLUSTER_DATA_DIR").ok();
            let has_env_override = env_override
                .as_deref()
                .map(str::trim)
                .is_some_and(|s| !s.is_empty());
            // Priority: FRPCLUSTER_DATA_DIR env > saved custom directory pointer > default app-local dir.
            let data_dir = store.resolve_initial(env_override.as_deref());
            std::fs::create_dir_all(&data_dir)?;
            let log_dir = data_dir.join("logs");
            std::fs::create_dir_all(&log_dir)?;

            let file_appender = tracing_appender::rolling::daily(&log_dir, "frpcluster.log");
            let (non_blocking, guard) = tracing_appender::non_blocking(file_appender);
            let filter = tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("frp_core=info,frpcluster=info,warn"));
            if cfg!(debug_assertions) {
                // In dev write to both rolling file and stderr via simple multi-layer registry.
                use tracing_subscriber::layer::SubscriberExt;
                let subscriber = tracing_subscriber::registry()
                    .with(filter)
                    .with(tracing_subscriber::fmt::layer().with_writer(non_blocking))
                    .with(tracing_subscriber::fmt::layer().with_writer(std::io::stderr));
                let _ = tracing::subscriber::set_global_default(subscriber);
            } else {
                let subscriber = tracing_subscriber::fmt()
                    .with_env_filter(filter)
                    .with_ansi(false)
                    .with_writer(non_blocking)
                    .finish();
                let _ = tracing::subscriber::set_global_default(subscriber);
            }
            app.manage(LogGuardHolder { guard });

            let mut cfg = CoreRuntimeConfig::default();
            cfg.start_monitor = true;
            cfg.expose_internal_errors = cfg!(debug_assertions);

            // When FRPCLUSTER_DATA_DIR explicitly overrides the directory (E2E / advanced users),
            // never overwrite the persisted default pointer on disk.
            let pointer_store = if has_env_override { None } else { Some(store) };

            // Initialize the core off the main event loop so the webview can paint
            // the entry loading animation immediately instead of freezing blank.
            let core_state = DesktopCoreState::new();
            let publisher = core_state.publisher();
            app.manage(core_state);
            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                match AppCore::new_with_bootstrap_options(
                    &data_dir,
                    cfg,
                    AppCoreBootstrapOptions {
                        default_data_dir: default_dir,
                        pointer_store,
                    },
                )
                .await
                {
                    Ok(core) => {
                        events::spawn_event_bridge(app_handle, core.clone());
                        tracing::info!(dir = %data_dir.display(), "FrpCluster desktop core initialized");
                        let _ = publisher.send(Some(Ok(core)));
                    }
                    Err(err) => {
                        tracing::error!(dir = %data_dir.display(), error = %err, "FrpCluster desktop core initialization failed");
                        let _ = publisher.send(Some(Err(err.to_string())));
                    }
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building FrpCluster Tauri application");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            if let Some(core) = app_handle.state::<DesktopCoreState>().current() {
                let _ = tauri::async_runtime::block_on(async move {
                    tokio::time::timeout(std::time::Duration::from_secs(5), core.shutdown()).await
                });
            }
        }
    });
}
