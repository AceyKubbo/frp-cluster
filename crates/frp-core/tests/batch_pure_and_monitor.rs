use frp_core::batch::*;
use frp_core::db::NodeConnInput;
use frp_core::error::CoreResult;
use frp_core::model::NodeDto;
use frp_core::monitor;
use frp_core::runtime::{CoreRuntimeConfig, NodeProbeTrigger, RuntimeCore};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

fn assert_json_eq_num(a: &Value, b: &Value, path: &str) {
    if let (Some(sa), Some(sb)) = (a.as_str(), b.as_str()) {
        for prefix in ["patchToml 语法错误：", "content TOML 语法错误："] {
            if sa.starts_with(prefix) && sb.starts_with(prefix) {
                return; // parser-engine specific syntax detail after shared business prefix
            }
        }
    }
    match (a, b) {
        (Value::Number(_), Value::Number(_)) => {
            assert!((a.as_f64().unwrap() - b.as_f64().unwrap()).abs() < 1e-9, "number mismatch at {path}: {a} != {b}");
        }
        (Value::Array(x), Value::Array(y)) => {
            assert_eq!(x.len(), y.len(), "array length mismatch at {path}");
            for (i, (xi, yi)) in x.iter().zip(y.iter()).enumerate() {
                assert_json_eq_num(xi, yi, &format!("{path}[{i}]"));
            }
        }
        (Value::Object(x), Value::Object(y)) => {
            assert_eq!(x.len(), y.len(), "object key count mismatch at {path}: a={:?} b={:?}", x.keys().collect::<Vec<_>>(), y.keys().collect::<Vec<_>>());
            for (k, xv) in x {
                let yv = y.get(k).unwrap_or_else(|| panic!("missing key {k} at {path}"));
                assert_json_eq_num(xv, yv, &format!("{path}.{k}"));
            }
        }
        _ => assert_eq!(a, b, "value mismatch at {path}"),
    }
}

#[test]
fn batch_golden_vectors_all_match_ts() {
    let raw = include_str!("fixtures/batch_vectors.json");
    let v: Value = serde_json::from_str(raw).unwrap();

    assert_json_eq_num(&batch_actions_value(), &v["batchActions"], "batchActions");

    for (i, c) in v["templateRender"].as_array().unwrap().iter().enumerate() {
        let s = c["s"].as_str().unwrap();
        let got = render_template_string(s, c["ctx"].as_object().unwrap());
        assert_eq!(Value::String(got), c["result"], "templateRender[{i}]");
    }

    for (i, c) in v["deepMerge"].as_array().unwrap().iter().enumerate() {
        let got = Value::Object(deep_merge_plain(&c["b"], &c["p"]));
        assert_json_eq_num(&got, &c["result"], &format!("deepMerge[{i}]"));
    }

    for (i, c) in v["proxies"].as_array().unwrap().iter().enumerate() {
        let params = c["params"].as_object().unwrap().clone();
        let node = json!({"name": "门店 01", "clientId": "cid-01", "id": "n1"});
        let got = build_store_proxy_from_template(
            &params,
            node.as_object().unwrap(),
            c["index"].as_i64().unwrap(),
            c["targetIndex"].as_i64(),
        );
        let expected = &c["result"];
        if expected["ok"].as_bool().unwrap() {
            assert!(got.is_ok(), "proxy[{i}] expected ok, got {:?}", got);
            assert_json_eq_num(&got.unwrap(), &expected["value"], &format!("proxy[{i}]({})", c["name"]));
        } else {
            let err = got.expect_err(&format!("proxy[{i}] expected error"));
            let exp = expected["error"].as_str().unwrap();
            if exp.starts_with("代理 JSON 模板解析失败：") {
                assert!(err.starts_with("代理 JSON 模板解析失败："), "proxy parser prefix[{i}]: {err}");
            } else {
                assert_eq!(err, exp, "proxy error msg[{i}] ({})", c["name"]);
            }
        }
    }

    for (i, c) in v["visitors"].as_array().unwrap().iter().enumerate() {
        let params = c["params"].as_object().unwrap().clone();
        let node = json!({"name": "门店 01", "clientId": "cid-01", "id": "n1"});
        let got = build_store_visitor_from_template(
            &params,
            node.as_object().unwrap(),
            c["index"].as_i64().unwrap(),
            c["targetIndex"].as_i64(),
        );
        let expected = &c["result"];
        if expected["ok"].as_bool().unwrap() {
            assert!(got.is_ok(), "visitor[{i}] expected ok, got {:?}", got);
            assert_json_eq_num(&got.unwrap(), &expected["value"], &format!("visitor[{i}]({})", c["name"]));
        } else {
            let err = got.expect_err(&format!("visitor[{i}] expected error"));
            assert_eq!(err, expected["error"].as_str().unwrap(), "visitor error msg[{i}] ({})", c["name"]);
        }
    }

    let nodes: Vec<NodeDto> = serde_json::from_value(v["preflightNodes"].clone()).unwrap();
    for (i, c) in v["preflight"].as_array().unwrap().iter().enumerate() {
        let got = preflight_batch_value(&c["input"], &nodes);
        let expected = &c["result"];
        if expected["ok"].as_bool().unwrap() {
            assert!(got.is_ok(), "preflight[{i}] expected ok, got {:?}", got);
            assert_json_eq_num(&got.unwrap(), &expected["value"], &format!("preflight[{i}]"));
        } else {
            let err = got.expect_err(&format!("preflight[{i}] expected error"));
            assert_eq!(err.status, 400);
            let exp = expected["error"].as_str().unwrap();
            if exp.starts_with("patchToml 语法错误：") {
                assert!(err.message.starts_with("patchToml 语法错误："), "preflight toml prefix[{i}]: {}", err.message);
            } else if exp.starts_with("content TOML 语法错误：") {
                assert!(err.message.starts_with("content TOML 语法错误："), "preflight toml prefix[{i}]: {}", err.message);
            } else {
                assert_eq!(err.message, exp, "preflight err msg[{i}]");
            }
        }
    }
}

#[test]
fn options_and_random_secret_behaviour() {
    let o = normalize_options(Some(&json!({"concurrency": 99, "timeoutMs": 10, "retryCount": -2, "stopOnError": true})));
    assert_eq!(o.concurrency, 20);
    assert_eq!(o.timeout_ms, 1000);
    assert_eq!(o.retry_count, 0);
    assert!(o.stop_on_error);
    let up = action_meta("frp.upgrade").unwrap();
    assert_eq!(up.default_params.get("downloadBaseUrl").and_then(|v| v.as_str()), Some(frp_core::upgrade::DEFAULT_UPGRADE_DOWNLOAD_BASE));

    // Random secretKey generated once per call and in expected sk-hex20 format.
    let p = build_store_proxy_from_template(
        json!({"type": "stcp", "localPort": 22}).as_object().unwrap(),
        json!({"name": "n1"}).as_object().unwrap(),
        1,
        Some(0),
    )
    .unwrap();
    let sk = p["stcp"]["secretKey"].as_str().unwrap();
    assert!(sk.starts_with("sk-") && sk.len() == 23 && sk[3..].chars().all(|c| c.is_ascii_hexdigit()), "bad sk format: {sk}");
}

#[tokio::test]
async fn alert_upsert_dedupe_and_resolve() {
    use frp_core::db::DbHandle;
    let tmp = tempfile::tempdir().unwrap();
    let db = DbHandle::open(tmp.path().join("al.db")).unwrap();
    db.run(|conn| {
        let r1 = monitor::upsert_active_alert(conn, &json!({"nodeId": "n1", "nodeName": "node1", "dedupeKey": "node-offline-n1", "severity": "critical", "title": "节点离线", "message": "timeout"}))?;
        assert_eq!(r1["changed"], true);
        let id = r1["id"].as_str().unwrap().to_string();

        let r2 = monitor::upsert_active_alert(conn, &json!({"nodeId": "n1", "nodeName": "node1", "dedupeKey": "node-offline-n1", "severity": "critical", "title": "节点离线", "message": "timeout"}))?;
        assert_eq!(r2["changed"], false);
        assert_eq!(r2["id"], id);

        let r3 = monitor::upsert_active_alert(conn, &json!({"nodeId": "n1", "nodeName": "node1", "dedupeKey": "node-offline-n1", "severity": "critical", "title": "节点离线", "message": "timeout 30s"}))?;
        assert_eq!(r3["changed"], true);
        assert_eq!(r3["id"], id);

        assert!(monitor::resolve_alerts_by_dedupe(conn, &["node-offline-n1".to_string()])?);
        assert!(!monitor::resolve_alerts_by_dedupe(conn, &["node-offline-n1".to_string()])?);

        // After resolved, next occurrence creates a fresh alert id.
        let r4 = monitor::upsert_active_alert(conn, &json!({"nodeId": "n1", "nodeName": "node1", "dedupeKey": "node-offline-n1", "severity": "critical", "title": "节点离线", "message": "again"}))?;
        assert_eq!(r4["changed"], true);
        assert_ne!(r4["id"], id);
        Ok(())
    })
    .await
    .unwrap();
}

struct MockTrigger {
    count: Arc<AtomicUsize>,
}

#[async_trait::async_trait]
impl NodeProbeTrigger for MockTrigger {
    async fn test_connection(&self, _conn: &NodeConnInput) -> CoreResult<Value> {
        Ok(json!({"ok": true}))
    }
    async fn refresh_node(&self, node_id: &str, _broadcast: bool) -> CoreResult<Value> {
        Ok(json!({"nodeId": node_id, "ok": true}))
    }
    async fn refresh_all(&self, _concurrency: usize) -> CoreResult<Value> {
        self.count.fetch_add(1, Ordering::SeqCst);
        Ok(json!({"total": 0, "ok": 0, "failed": 0}))
    }
}

#[tokio::test]
async fn monitor_scheduler_initial_pass_notify_and_stop() {
    let tmp = tempfile::tempdir().unwrap();
    let cfg = CoreRuntimeConfig {
        seed_demo: false,
        start_monitor: false,
        expose_internal_errors: true,
        ..Default::default()
    };
    let core = RuntimeCore::open(tmp.path().join("mon.db"), tmp.path(), cfg).await.unwrap();
    let count = Arc::new(AtomicUsize::new(0));
    core.set_node_probe_trigger(Arc::new(MockTrigger { count: count.clone() }));

    let mon = monitor::attach_monitor(&core);
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while count.load(Ordering::SeqCst) < 1 {
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("initial monitor pass should run within 3s");

    core.settings_notify.notify_waiters();
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while count.load(Ordering::SeqCst) < 2 {
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("settings notify should trigger another monitor pass");

    mon.stop();
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    let after_stop = count.load(Ordering::SeqCst);
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    assert_eq!(count.load(Ordering::SeqCst), after_stop, "monitor continued after stop");

    core.shutdown().await;
}
