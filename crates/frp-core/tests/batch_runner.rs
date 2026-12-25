use frp_core::api::ApiRequest;
use frp_core::batch::runner::{attach_batch_runner, ItemOutcome, ItemExecutor};
use frp_core::runtime::{CoreRuntimeConfig, RuntimeCore};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::sync::Mutex as AsyncMutex;

async fn setup_core(tmp: &tempfile::TempDir, node_count: usize) -> Arc<RuntimeCore> {
    let cfg = CoreRuntimeConfig {
        admin_password: String::new(),
        seed_demo: false,
        start_monitor: false,
        expose_internal_errors: true,
        ..Default::default()
    };
    let core = RuntimeCore::open(tmp.path().join("frpmesh.db"), tmp.path(), cfg).await.unwrap();
    // Login admin with dynamically generated initial password
    let admin_pw = core
        .initial_admin_credential()
        .expect("initial admin credential should be generated")
        .password;
    let login = core
        .request(ApiRequest::new("POST", "/auth/login").with_body(json!({"username": "admin", "password": admin_pw})))
        .await;
    assert_eq!(login.status, 200, "{}", login.body);

    // Insert frpc nodes with api=true, store=true capabilities.
    for i in 0..node_count {
        let port = 18100 + i;
        core.db
            .run(move |conn| {
                frp_core::db::ensure_default_cluster(conn)?;
                let raw_id = format!("node-{i}");
                frp_core::db::run_sql(
                    conn,
                    "INSERT INTO nodes (id, cluster_id, kind, name, endpoint, username, timeout_ms, created_at, updated_at)
                     VALUES (?1, 'default-pool', 'frpc', ?2, ?3, 'admin', 6000, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
                    &[json!(raw_id), json!(format!("frpc-{i}")), json!(format!("http://127.0.0.1:{port}"))],
                )?;
                frp_core::db::rows::upsert_node_state(
                    conn,
                    &raw_id,
                    &json!({"status": "online", "capabilities": {"api": true, "store": true, "ssh": true}}),
                )?;
                Ok(())
            })
            .await
            .unwrap();
    }
    core
}

async fn call(core: &Arc<RuntimeCore>, method: &str, path: &str, body: Value) -> (u16, Value) {
    let r = core.request(ApiRequest::new(method, path).with_body(body)).await;
    (r.status, r.body)
}

fn get_runner(core: &Arc<RuntimeCore>) -> Arc<frp_core::batch::runner::BatchRunner> {
    attach_batch_runner(core)
}

#[tokio::test]
async fn concurrency_retry_and_completion_counts() {
    let tmp = tempfile::tempdir().unwrap();
    let core = setup_core(&tmp, 3).await;
    let runner = get_runner(&core);

    let current_running = Arc::new(AtomicUsize::new(0));
    let max_seen = Arc::new(AtomicUsize::new(0));
    let attempts = Arc::new(AsyncMutex::new(HashMap::<String, usize>::new()));

    let cr = current_running.clone();
    let mx = max_seen.clone();
    let att = attempts.clone();
    let exec: ItemExecutor = Arc::new(move |_c, conn, _action, _params, _cancel| {
        let cr = cr.clone();
        let mx = mx.clone();
        let att = att.clone();
        Box::pin(async move {
            let now = cr.fetch_add(1, Ordering::SeqCst) + 1;
            mx.fetch_max(now, Ordering::SeqCst);
            tokio::time::sleep(std::time::Duration::from_millis(80)).await;
            cr.fetch_sub(1, Ordering::SeqCst);

            let mut m = att.lock().await;
            let e = m.entry(conn.id.clone()).or_insert(0);
            *e += 1;
            if conn.name == "frpc-1" && *e == 1 {
                return Err("首次模拟失败".to_string());
            }
            Ok(ItemOutcome { message: format!("成功处理 {}", conn.name), output: "out".into(), backup_id: None })
        })
    });
    runner.set_executor(exec);

    let (st, body) = call(
        &core,
        "POST",
        "/batch/jobs",
        json!({"action": "node.check", "targetIds": ["node-0", "node-1", "node-2"], "options": {"concurrency": 2, "retryCount": 1, "timeoutMs": 5000}}),
    )
    .await;
    assert_eq!(st, 200, "{body}");
    let job = body["job"].clone();
    assert_eq!(job["status"], "queued");
    let job_id = job["id"].as_str().unwrap().to_string();

    let final_job = runner.wait_for_terminal(&job_id, 8000).await.unwrap();
    assert_eq!(final_job.status, "completed");
    assert_eq!(final_job.succeeded, 3);
    assert_eq!(final_job.failed, 0);
    assert_eq!(final_job.progress, 100);
    assert!(max_seen.load(Ordering::SeqCst) <= 2, "concurrency exceeded 2: {}", max_seen.load(Ordering::SeqCst));

    let (_, detail) = call(&core, "GET", &format!("/batch/jobs/{job_id}"), Value::Null).await;
    let items = detail["items"].as_array().unwrap();
    assert_eq!(items.len(), 3);
    let item_node1 = items.iter().find(|it| it["nodeName"] == "frpc-1").unwrap();
    assert_eq!(item_node1["attempt"], 2, "failed item should have retried once: {item_node1}");
    assert_eq!(item_node1["message"], "成功处理 frpc-1");

    let (_, audit) = call(&core, "GET", "/audit?action=batch.&limit=50", Value::Null).await;
    let actions: Vec<&str> = audit["items"].as_array().unwrap().iter().filter_map(|r| r["action"].as_str()).collect();
    assert!(actions.contains(&"batch.create"), "missing batch.create audit: {actions:?}");
    assert!(actions.contains(&"batch.complete"), "missing batch.complete audit: {actions:?}");
}

#[tokio::test]
async fn stop_on_error_and_retry_failed_creates_child_job() {
    let tmp = tempfile::tempdir().unwrap();
    let core = setup_core(&tmp, 3).await;
    let runner = get_runner(&core);

    let fail_flag = Arc::new(AtomicUsize::new(1));
    let flag_c = fail_flag.clone();
    let calls = Arc::new(AsyncMutex::new(Vec::<String>::new()));
    let calls_c = calls.clone();
    runner.set_executor(Arc::new(move |_c, conn, _action, params, _cancel| {
        let flag = flag_c.clone();
        let calls = calls_c.clone();
        Box::pin(async move {
            calls.lock().await.push(format!("{}:{:?}", conn.id, params.get("customTag")));
            if flag.load(Ordering::SeqCst) == 1 {
                return Err("模拟故障".to_string());
            }
            Ok(ItemOutcome { message: "ok".into(), output: String::new(), backup_id: None })
        })
    }));

    let (st, body) = call(
        &core,
        "POST",
        "/batch/jobs",
        json!({
            "name": "失败停止测试",
            "action": "node.check",
            "targetIds": ["node-0", "node-1", "node-2"],
            "params": {"customTag": "keep-me"},
            "options": {"concurrency": 1, "stopOnError": true, "retryCount": 0, "timeoutMs": 5000}
        }),
    )
    .await;
    assert_eq!(st, 200, "{body}");
    let jid = body["job"]["id"].as_str().unwrap().to_string();
    let j = runner.wait_for_terminal(&jid, 8000).await.unwrap();
    assert_eq!(j.status, "failed");
    assert_eq!(j.failed, 1);
    assert_eq!(j.succeeded, 0);

    // Stop-on-error marked remaining pending items cancelled/skipped.
    let (_, detail) = call(&core, "GET", &format!("/batch/jobs/{jid}"), Value::Null).await;
    let items = detail["items"].as_array().unwrap();
    assert!(items[1..].iter().all(|it| it["status"] == "cancelled"));
    assert!(items[1..].iter().any(|it| it["message"].as_str().unwrap().contains("因前序失败中止")));

    // Enable success for child retry.
    fail_flag.store(0, Ordering::SeqCst);
    let (rs, rbody) = call(&core, "POST", &format!("/batch/jobs/{jid}/retry"), Value::Null).await;
    assert_eq!(rs, 200, "{rbody}");
    let child = rbody["job"].clone();
    assert_eq!(child["parentJobId"], jid);
    assert!(child["name"].as_str().unwrap().contains("失败重试"));
    assert_eq!(child["total"], 1, "retry should target only original failed item");
    let child_id = child["id"].as_str().unwrap().to_string();
    let cj = runner.wait_for_terminal(&child_id, 8000).await.unwrap();
    assert_eq!(cj.status, "completed");
    assert_eq!(cj.succeeded, 1);

    // Custom param override resolvedParams kept from original item (resolvedOverrides in preflight -> item).
    let (_, cdetail) = call(&core, "GET", &format!("/batch/jobs/{child_id}"), Value::Null).await;
    assert_eq!(cdetail["items"][0]["nodeId"], "node-0");

    // Retrying a completed job with zero failed items returns 400.
    let (rs2, rbody2) = call(&core, "POST", &format!("/batch/jobs/{child_id}/retry"), Value::Null).await;
    assert_eq!(rs2, 400);
    assert_eq!(rbody2["error"], "该任务没有失败项可供重试");
}

#[tokio::test]
async fn dry_run_never_invokes_executor_and_returns_dry_run_status() {
    let tmp = tempfile::tempdir().unwrap();
    let core = setup_core(&tmp, 2).await;
    let runner = get_runner(&core);

    let exec_calls = Arc::new(AtomicUsize::new(0));
    let c = exec_calls.clone();
    runner.set_executor(Arc::new(move |_c, _conn, _a, _p, _t| {
        let c = c.clone();
        Box::pin(async move {
            c.fetch_add(1, Ordering::SeqCst);
            Ok(ItemOutcome::default())
        })
    }));

    let (st, body) = call(
        &core,
        "POST",
        "/batch/jobs",
        json!({"action": "node.check", "targetIds": ["node-0", "node-1"], "options": {"dryRun": true}}),
    )
    .await;
    assert_eq!(st, 200);
    let jid = body["job"]["id"].as_str().unwrap().to_string();
    let job = runner.wait_for_terminal(&jid, 8000).await.unwrap();
    assert_eq!(job.status, "dry_run");
    assert_eq!(job.succeeded, 2);
    assert_eq!(exec_calls.load(Ordering::SeqCst), 0);

    let (_, detail) = call(&core, "GET", &format!("/batch/jobs/{jid}"), Value::Null).await;
    for it in detail["items"].as_array().unwrap() {
        assert_eq!(it["status"], "success");
        assert_eq!(it["message"], "预演通过（未执行任何实际变更）");
        let out: Value = serde_json::from_str(it["output"].as_str().unwrap()).unwrap();
        assert_eq!(out["dryRun"], true);
        assert!(it["backupId"].is_null(), "backupId must serialize null");
    }
}

#[tokio::test]
async fn timeout_and_cancel_and_empty_preflight_errors() {
    let tmp = tempfile::tempdir().unwrap();
    let core = setup_core(&tmp, 4).await;
    let runner = get_runner(&core);

    let exec_calls = Arc::new(AtomicUsize::new(0));
    let c = exec_calls.clone();
    runner.set_executor(Arc::new(move |_c, _conn, _a, _p, cancel| {
        let c = c.clone();
        Box::pin(async move {
            c.fetch_add(1, Ordering::SeqCst);
            tokio::select! {
                _ = tokio::time::sleep(std::time::Duration::from_secs(5)) => {
                    Ok(ItemOutcome { message: "late".into(), output: String::new(), backup_id: None })
                }
                _ = cancel.cancelled() => {
                    Err("任务已取消".to_string())
                }
            }
        })
    }));

    // Timeout path with 1 node (timeout min clamp is 1000ms).
    let (_, body) = call(
        &core,
        "POST",
        "/batch/jobs",
        json!({"action": "node.check", "targetIds": ["node-0"], "options": {"timeoutMs": 1000, "retryCount": 0}}),
    )
    .await;
    let jid = body["job"]["id"].as_str().unwrap().to_string();
    let start = std::time::Instant::now();
    let tjob = runner.wait_for_terminal(&jid, 6000).await.unwrap();
    assert_eq!(tjob.status, "failed");
    assert!(start.elapsed().as_millis() < 3500, "timeout took too long");
    let (_, tdetail) = call(&core, "GET", &format!("/batch/jobs/{jid}"), Value::Null).await;
    assert_eq!(tdetail["items"][0]["message"], "执行超时（1000ms）");

    // Cancel path with 4 slow items.
    exec_calls.store(0, Ordering::SeqCst);
    let (_, b2) = call(
        &core,
        "POST",
        "/batch/jobs",
        json!({"action": "node.check", "targetIds": ["node-0", "node-1", "node-2", "node-3"], "options": {"concurrency": 1}}),
    )
    .await;
    let jid2 = b2["job"]["id"].as_str().unwrap().to_string();
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    let (cs, cb) = call(&core, "POST", &format!("/batch/jobs/{jid2}/cancel"), Value::Null).await;
    assert_eq!(cs, 200, "{cb}");
    assert!(cb.get("job").is_some());
    let cjob = runner.wait_for_terminal(&jid2, 5000).await.unwrap();
    assert_eq!(cjob.status, "cancelled");
    assert_eq!(cjob.failed, 0);
    assert_eq!(cjob.succeeded, 0);
    assert_eq!(cjob.skipped, 4, "cancelled items count into skipped per syncJobCounts SQL");

    // Cancel nonexistent job 404.
    assert_eq!(call(&core, "POST", "/batch/jobs/nope/cancel", Value::Null).await.0, 404);

    // Preflight 0 eligible -> 400 with error + details.preflight + top-level preflight, no job inserted.
    let jobs_before = call(&core, "GET", "/batch/jobs", Value::Null).await.1.as_array().unwrap().len();
    // proxy.create only frpc: select nonexistent/empty targetIds with selector empty -> eligible=0.
    let (es, eb) = call(&core, "POST", "/batch/jobs", json!({"action": "proxy.create", "selector": {}})).await;
    assert_eq!(es, 400, "{eb}");
    assert!(eb["error"].is_string());
    assert!(eb["preflight"]["eligible"].is_number());
    assert!(eb["details"]["preflight"].is_object(), "details.preflight expected like Express: {eb}");
    let jobs_after = call(&core, "GET", "/batch/jobs", Value::Null).await.1.as_array().unwrap().len();
    assert_eq!(jobs_before, jobs_after);

    // Job list filters & actions metadata.
    let (as_s, acts) = call(&core, "GET", "/batch/actions", Value::Null).await;
    assert_eq!(as_s, 200);
    assert_eq!(acts.as_array().unwrap().len(), 15);
    let (_, cancelled_list) = call(&core, "GET", "/batch/jobs?status=cancelled&limit=50", Value::Null).await;
    assert!(cancelled_list.as_array().unwrap().iter().any(|j| j["id"] == jid2));
}
