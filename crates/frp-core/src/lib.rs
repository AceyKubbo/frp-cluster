//! FrpCluster pure Rust core library (no Tauri or HTTP server dependency).

pub mod api;
pub mod app_core;
pub mod bootstrap_dir;
pub mod batch;
pub mod db;
pub mod demo;
pub mod deploy;
pub mod error;
pub mod frp;
pub mod frpc_admin;
pub mod jsutil;
pub mod migrate;
pub mod model;
pub mod monitor;
pub mod panel_config;
pub mod runtime;
pub mod security;
pub mod services;
pub mod ssh;
pub mod upgrade;

pub use app_core::AppCore;
pub use error::{CoreError, CoreResult};

pub fn version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

#[cfg(test)]
mod tests {
    #[test]
    fn version_matches_package() {
        assert_eq!(super::version(), env!("CARGO_PKG_VERSION"));
    }
}
