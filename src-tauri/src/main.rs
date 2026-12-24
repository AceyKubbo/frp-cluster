#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod events;

use frp_core::runtime::CoreRuntimeConfig;
use frp_core::AppCore;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::Manager;

struct LogGuardHolder {
    #[allow(dead_code)]
    guard: tracing_appender::non_blocking::WorkerGuard,
}

fn resolve_data_dir(app: &tauri::AppHandle) -> PathBuf {
    if let Ok(custom) = std::env::var("FRPCLUSTER_DATA_DIR") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom.trim());
        }
    }
    app.path()
        .app_local_data_dir()
        .unwrap_or_else(|_| PathBuf::from("./data"))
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
            let data_dir = resolve_data_dir(&app.handle());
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

            let core = tauri::async_runtime::block_on(AppCore::new(&data_dir, cfg))?;
            app.manage(core.clone());
            events::spawn_event_bridge(app.handle().clone(), core);

            tracing::info!(dir = %data_dir.display(), "FrpCluster desktop core initialized");
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building FrpCluster Tauri application");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            let core = app_handle.state::<Arc<AppCore>>().inner().clone();
            let _ = tauri::async_runtime::block_on(async move {
                tokio::time::timeout(std::time::Duration::from_secs(5), core.shutdown()).await
            });
        }
    });
}
