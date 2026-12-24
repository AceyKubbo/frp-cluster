use frp_core::api::ApiRequest;
use frp_core::db::rows::row_to_conn_input;
use frp_core::runtime::CoreRuntimeConfig;
use frp_core::AppCore;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const FIXTURE_ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/legacy_dbs");

fn copy_fixture_case(case_dir: &str, dest: &Path) -> PathBuf {
    let src = Path::new(FIXTURE_ROOT).join(case_dir);
    let target_data = dest.join("source-data");
    fs::create_dir_all(&target_data).unwrap();
    for entry in fs::read_dir(&src).unwrap() {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_file() {
            fs::copy(entry.path(), target_data.join(entry.file_name())).unwrap();
        }
    }
    target_data
}

fn hash_files(dir: &Path) -> HashMap<String, (String, std::time::SystemTime)> {
    let mut map = HashMap::new();
    for entry in fs::read_dir(dir).unwrap() {
        let p = entry.unwrap().path();
        if p.is_file() {
            let bytes = fs::read(&p).unwrap();
            let h = hex_lower(&Sha256::digest(&bytes));
            let mtime = fs::metadata(&p).unwrap().modified().unwrap();
            map.insert(p.file_name().unwrap().to_string_lossy().into_owned(), (h, mtime));
        }
    }
    map
}

fn hex_lower(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn meta() -> Value {
    let s = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/legacy_dbs/meta.json"));
    serde_json::from_str(s).unwrap()
}

fn cfg() -> CoreRuntimeConfig {
    CoreRuntimeConfig {
        seed_demo: false,
        start_monitor: false,
        expose_internal_errors: true,
        ..Default::default()
    }
}

async fn req(app: &Arc<AppCore>, method: &str, path: &str, body: Value) -> (u16, Value) {
    let r = app.request(ApiRequest::new(method, path).with_body(body)).await;
    (r.status, r.body)
}

async fn login(app: &Arc<AppCore>, user: &str, password: &str) -> u16 {
    req(
        app,
        "POST",
        "/auth/login",
        json!({"username": user, "password": password}),
    )
    .await
    .0
}

#[tokio::test]
async fn bootstrap_blocks_business_requests_and_migrates_keyfile_wal_database() {
    let meta = meta();
    let case = &meta["keyFileWal"];
    let tmp = tempfile::tempdir().unwrap();
    let src_data = copy_fixture_case(case["dir"].as_str().unwrap(), tmp.path());
    let before = hash_files(&src_data);
    assert!(src_data.join("frpmesh.db-wal").exists(), "fixture must carry uncheckpointed WAL");

    let target_data = tmp.path().join("target-data");
    let app = AppCore::new(&target_data, cfg()).await.unwrap();
    assert!(!app.is_running().await);

    assert_eq!(req(&app, "GET", "/api/healthz", Value::Null).await.0, 200);
    assert_eq!(req(&app, "GET", "/nodes", Value::Null).await.0, 503);

    let status = app.bootstrap_status().await;
    assert_eq!(status.state, "bootstrap");
    assert_eq!(status.target_db_path, app.db_path.to_string_lossy().into_owned());

    let insp = app.inspect_legacy_source(src_data.to_str().unwrap()).await.unwrap();
    assert!(insp.valid);
    assert!(insp.has_panel_key);
    assert!(!insp.needs_panel_secret);
    assert_eq!(insp.node_count, 3, "WAL-only inserted node must be visible in snapshot");

    let result = app.run_legacy_migration(src_data.to_str().unwrap(), None).await.unwrap();
    assert!(result.ok);
    assert!(app.is_running().await);
    assert_eq!(result.node_count, 3);
    assert_eq!(result.user_count, 2);

    // Source untouched.
    assert_eq!(hash_files(&src_data), before, "source DB/key files must not change");

    // Target uses a fresh key file, different from the source key bytes.
    let src_key = fs::read(src_data.join(".panel-key")).unwrap();
    let dst_key = fs::read(target_data.join(".panel-key")).unwrap();
    assert_eq!(src_key.len(), 32);
    assert_ne!(src_key, dst_key);

    assert_eq!(login(&app, "oldadmin", case["adminPassword"].as_str().unwrap()).await, 200);
    let me = req(&app, "GET", "/auth/me", Value::Null).await.1;
    assert_eq!(me["user"]["username"], "oldadmin");

    // (GET /nodes HTTP route is wired in Wave 2; verify DB list here directly.)

    let rt = app.runtime().await.unwrap();
    let expected_pw = case["secrets"]["nodePassword"].as_str().unwrap().to_string();
    let expected_sshpw = case["secrets"]["sshPassword"].as_str().unwrap().to_string();
    let expected_key = case["secrets"]["sshKey"].as_str().unwrap().to_string();
    let expected_wal_pw = case["secrets"]["walOnlyPassword"].as_str().unwrap().to_string();
    let sec = rt.security.clone();

    let decrypted = rt
        .db
        .run(move |conn| {
            let ids = [
                ("node-mig-frps-1", "p"),
                ("node-mig-frpc-1", "p"),
                ("node-mig-wal-only", "p"),
            ];
            let mut out = Vec::new();
            for (id, _) in ids {
                let raw = frp_core::db::get_node_raw(conn, id)?.unwrap();
                let ci = row_to_conn_input(&raw, &sec);
                out.push((ci.id, ci.password, ci.ssh_password, ci.ssh_private_key));
            }
            Ok(out)
        })
        .await
        .unwrap();
    assert_eq!(decrypted.len(), 3);
    assert_eq!(decrypted[0].1, expected_pw);
    assert_eq!(decrypted[1].2, expected_sshpw);
    assert_eq!(decrypted[1].3, expected_key);
    assert_eq!(decrypted[2].1, expected_wal_pw);

    // Settings carried over without being reset to defaults.
    let settings = req(&app, "GET", "/settings", Value::Null).await.1;
    assert_eq!(settings["pollIntervalSec"], 25);
    assert_eq!(settings["demoEnabled"], false);

    // Reopening an initialized AppCore goes straight to Running and decrypts with persisted target key.
    drop(rt);
    drop(app);
    let app2 = AppCore::new(&target_data, cfg()).await.unwrap();
    assert!(app2.is_running().await);
    assert_eq!(login(&app2, "oldadmin", case["adminPassword"].as_str().unwrap()).await, 200);
}

#[tokio::test]
async fn panel_secret_migration_requires_correct_secret_and_never_touches_source() {
    let meta = meta();
    let case = &meta["panelSecretDb"];
    let tmp = tempfile::tempdir().unwrap();
    let src_data = copy_fixture_case(case["dir"].as_str().unwrap(), tmp.path());
    let before = hash_files(&src_data);
    assert!(!src_data.join(".panel-key").exists());

    let app = AppCore::new(tmp.path().join("target-data"), cfg()).await.unwrap();

    // Missing secret fails and leaves target uninitialized.
    let err1 = app.run_legacy_migration(src_data.to_str().unwrap(), None).await.unwrap_err();
    assert_eq!(err1.status, 400);
    assert!(!app.is_running().await);
    assert!(!app.db_path.exists());
    assert!(!tmp.path().join("target-data/frpmesh.db.migrating").exists());

    // Wrong secret also fails cleanly.
    let err2 = app
        .run_legacy_migration(src_data.to_str().unwrap(), Some("wrong-secret-123".to_string()))
        .await
        .unwrap_err();
    assert_eq!(err2.status, 400);
    assert!(!app.db_path.exists());
    assert_eq!(hash_files(&src_data), before);

    // Correct secret succeeds and re-encrypts to local .panel-key.
    let res = app
        .run_legacy_migration(src_data.to_str().unwrap(), case["panelSecret"].as_str().map(|s| s.to_string()))
        .await
        .unwrap();
    assert!(res.ok);
    assert_eq!(hash_files(&src_data), before);

    assert_eq!(login(&app, "secadmin", case["adminPassword"].as_str().unwrap()).await, 200);
    let rt = app.runtime().await.unwrap();
    let sec = rt.security.clone();
    assert!(sec.panel_secret.is_none(), "runtime uses local .panel-key after migration");
    let plain_pw = rt
        .db
        .run(move |conn| {
            let raw = frp_core::db::get_node_raw(conn, "node-sec-frpc")?.unwrap();
            Ok(row_to_conn_input(&raw, &sec).password)
        })
        .await
        .unwrap();
    assert_eq!(plain_pw, case["secrets"]["nodePassword"].as_str().unwrap());
}

#[tokio::test]
async fn migration_adds_missing_visitors_column_and_fresh_init_only_once() {
    let tmp = tempfile::tempdir().unwrap();
    let src_data = copy_fixture_case("missing_visitors", tmp.path());
    let app = AppCore::new(tmp.path().join("t1"), cfg()).await.unwrap();
    let r = app.run_legacy_migration(src_data.to_str().unwrap(), None).await.unwrap();
    assert!(r.ok);
    let has_col = app
        .runtime()
        .await
        .unwrap()
        .db
        .run(|conn| {
            let rows = frp_core::db::all_sql(conn, "PRAGMA table_info(node_states)", &[])?;
            Ok(rows.iter().any(|row| row.get("name").and_then(|v| v.as_str()) == Some("visitors_json")))
        })
        .await
        .unwrap();
    assert!(has_col);

    // Fresh init path on a separate data dir.
    let fresh_dir = tmp.path().join("fresh-target");
    let fresh = AppCore::new(&fresh_dir, cfg()).await.unwrap();
    assert!(!fresh.is_running().await);
    let init = fresh.initialize_fresh_database().await.unwrap();
    assert!(init.ok);
    assert!(init.node_count == 0, "migration/fresh tests use seed_demo=false");
    assert_eq!(login(&fresh, "admin", "admin123").await, 200);
    assert_eq!(fresh.initialize_fresh_database().await.unwrap_err().status, 409);
    assert_eq!(fresh.run_legacy_migration(src_data.to_str().unwrap(), None).await.unwrap_err().status, 409);
}
