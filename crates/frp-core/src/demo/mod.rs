pub mod catalog;
pub mod runtime;
pub mod seed;

use crate::error::CoreResult;
use crate::runtime::RuntimeCore;
use serde_json::{json, Value};
use std::sync::Arc;

// Stable entry points called by AppCore and settings routes. Task 18 fills these in.
pub async fn seed_demo_if_needed(core: Arc<RuntimeCore>, enabled: bool) -> CoreResult<()> {
    let _ = (core, enabled);
    Ok(())
}

pub async fn reset_demo_data(core: Arc<RuntimeCore>) -> CoreResult<Value> {
    let _ = core;
    Ok(json!({ "nodes": 0, "clusters": 0 }))
}

pub async fn clear_demo_data(_core: Arc<RuntimeCore>) -> CoreResult<i64> {
    Ok(0)
}
