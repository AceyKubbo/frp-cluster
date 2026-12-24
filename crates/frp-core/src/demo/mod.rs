pub mod catalog;
pub mod runtime;
pub mod seed;

use crate::db::NodeConnInput;
use crate::error::CoreResult;
use crate::runtime::RuntimeCore;
use serde_json::Value;
use std::sync::Arc;

// Stable public contract called by frp::service, AppCore, settings, and batch.

pub async fn seed_demo_if_needed(core: Arc<RuntimeCore>, enabled: bool) -> CoreResult<()> {
    seed::seed_demo_if_needed(core, enabled).await
}

pub async fn reset_demo_data(core: Arc<RuntimeCore>) -> CoreResult<Value> {
    seed::reset_demo_data(core).await
}

pub async fn clear_demo_data(core: Arc<RuntimeCore>) -> CoreResult<i64> {
    seed::clear_demo_data(core).await
}

pub async fn test_demo_node(core: &RuntimeCore, conn: &NodeConnInput) -> CoreResult<Value> {
    runtime::test_demo_node(core, conn).await
}

pub async fn collect_demo_runtime(core: &RuntimeCore, conn: &NodeConnInput) -> CoreResult<Value> {
    runtime::collect_demo_runtime(core, conn).await
}

pub async fn get_demo_store_proxies(core: &RuntimeCore, conn: &NodeConnInput) -> CoreResult<Value> {
    runtime::get_demo_store_proxies(core, conn).await
}

pub async fn create_demo_store_proxy(core: &RuntimeCore, conn: &NodeConnInput, proxy: &Value) -> CoreResult<Value> {
    runtime::create_demo_store_proxy(core, conn, proxy).await
}

pub async fn update_demo_store_proxy(core: &RuntimeCore, conn: &NodeConnInput, name: &str, proxy: &Value) -> CoreResult<Value> {
    runtime::update_demo_store_proxy(core, conn, name, proxy).await
}

pub async fn delete_demo_store_proxy(core: &RuntimeCore, conn: &NodeConnInput, name: &str) -> CoreResult<()> {
    runtime::delete_demo_store_proxy(core, conn, name).await
}

pub async fn get_demo_store_visitors(core: &RuntimeCore, conn: &NodeConnInput) -> CoreResult<Value> {
    runtime::get_demo_store_visitors(core, conn).await
}

pub async fn create_demo_store_visitor(core: &RuntimeCore, conn: &NodeConnInput, visitor: &Value) -> CoreResult<Value> {
    runtime::create_demo_store_visitor(core, conn, visitor).await
}

pub async fn update_demo_store_visitor(core: &RuntimeCore, conn: &NodeConnInput, name: &str, visitor: &Value) -> CoreResult<Value> {
    runtime::update_demo_store_visitor(core, conn, name, visitor).await
}

pub async fn delete_demo_store_visitor(core: &RuntimeCore, conn: &NodeConnInput, name: &str) -> CoreResult<()> {
    runtime::delete_demo_store_visitor(core, conn, name).await
}

pub async fn read_demo_config(core: &RuntimeCore, conn: &NodeConnInput) -> CoreResult<String> {
    runtime::read_demo_config(core, conn).await
}

pub async fn write_demo_config(core: &RuntimeCore, conn: &NodeConnInput, content: &str) -> CoreResult<Value> {
    runtime::write_demo_config(core, conn, content).await
}

pub async fn run_demo_action(core: &RuntimeCore, conn: &NodeConnInput, action: &str, params: &Value) -> CoreResult<Value> {
    runtime::run_demo_action(core, conn, action, params).await
}

pub async fn upgrade_demo_node(core: &RuntimeCore, conn: &NodeConnInput, version: &str) -> CoreResult<Value> {
    runtime::upgrade_demo_node(core, conn, version).await
}
