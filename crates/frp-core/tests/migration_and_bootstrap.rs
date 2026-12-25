use frp_core::api::ApiRequest;
use frp_core::app_core::AppCoreBootstrapOptions;
use frp_core::bootstrap_dir::DataDirPointerStore;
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
        admin_password: String::new(),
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
    assert_eq!(status.target_db_path, app.db_path().await.to_string_lossy().into_owned());
    assert_eq!(status.default_target_dir, target_data.to_string_lossy().into_owned());
    assert!(!status.is_custom_target_dir);

    let insp = app.inspect_legacy_source(src_data.to_str().unwrap()).await.unwrap();
    assert!(insp.valid);
    assert!(insp.has_panel_key);
    assert!(!insp.needs_panel_secret);
    assert_eq!(insp.node_count, 3, "WAL-only inserted node must be visible in snapshot");

    let result = app.run_legacy_migration(src_data.to_str().unwrap(), None, None).await.unwrap();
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
    let err1 = app.run_legacy_migration(src_data.to_str().unwrap(), None, None).await.unwrap_err();
    assert_eq!(err1.status, 400);
    assert!(!app.is_running().await);
    assert!(!app.db_path().await.exists());
    assert!(!tmp.path().join("target-data/frpmesh.db.migrating").exists());

    // Wrong secret also fails cleanly.
    let err2 = app
        .run_legacy_migration(src_data.to_str().unwrap(), Some("wrong-secret-123".to_string()), None)
        .await
        .unwrap_err();
    assert_eq!(err2.status, 400);
    assert!(!app.db_path().await.exists());
    assert_eq!(hash_files(&src_data), before);

    // Correct secret succeeds and re-encrypts to local .panel-key.
    let res = app
        .run_legacy_migration(src_data.to_str().unwrap(), case["panelSecret"].as_str().map(|s| s.to_string()), None)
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
    let r = app.run_legacy_migration(src_data.to_str().unwrap(), None, None).await.unwrap();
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
    let init = fresh.initialize_fresh_database(None).await.unwrap();
    assert!(init.ok);
    assert!(init.node_count == 0, "migration/fresh tests use seed_demo=false");
    let cred = fresh
        .bootstrap_status()
        .await
        .initial_admin_credential
        .expect("fresh init generates initial admin credential");
    assert_eq!(login(&fresh, &cred.username, &cred.password).await, 200);
    assert_eq!(fresh.initialize_fresh_database(None).await.unwrap_err().status, 409);
    assert_eq!(fresh.run_legacy_migration(src_data.to_str().unwrap(), None, None).await.unwrap_err().status, 409);
}

#[tokio::test]
async fn migration_to_custom_target_directory_persists_pointer_across_restart() {
    let meta = meta();
    let case = &meta["keyFileWal"];
    let tmp = tempfile::tempdir().unwrap();
    let src_data = copy_fixture_case(case["dir"].as_str().unwrap(), tmp.path());
    let before = hash_files(&src_data);

    let default_dir = tmp.path().join("default-app-data");
    let custom_dir = tmp.path().join("自定义 目标目录").join("frp data");
    let store = DataDirPointerStore::new(&default_dir);

    // First launch resolves to default app-local dir.
    let initial_dir = store.resolve_initial(None);
    assert_eq!(initial_dir, default_dir);
    let app = AppCore::new_with_bootstrap_options(
        &initial_dir,
        cfg(),
        AppCoreBootstrapOptions {
            default_data_dir: default_dir.clone(),
            pointer_store: Some(store.clone()),
        },
    )
    .await
    .unwrap();

    let status = app.bootstrap_status().await;
    assert_eq!(status.state, "bootstrap");
    assert_eq!(status.target_dir, default_dir.to_string_lossy());
    assert_eq!(status.default_target_dir, default_dir.to_string_lossy());
    assert!(!status.is_custom_target_dir);

    // Migrate into a user-specified custom target directory.
    let result = app
        .run_legacy_migration(src_data.to_str().unwrap(), None, Some(custom_dir.to_string_lossy().into_owned()))
        .await
        .unwrap();
    assert!(result.ok);
    assert_eq!(result.node_count, 3);
    assert!(app.is_running().await);
    assert_eq!(app.data_dir().await, custom_dir);
    assert!(custom_dir.join("frpmesh.db").is_file());
    assert!(custom_dir.join(".panel-key").is_file());
    assert!(!default_dir.join("frpmesh.db").exists(), "default dir must not receive DB when custom target chosen");
    assert!(store.pointer_file.is_file(), "custom target dir pointer must be persisted");
    assert_eq!(hash_files(&src_data), before, "source DB must stay untouched");

    // Reopen without env override: pointer resolves custom dir and opens migrated DB directly.
    drop(app);
    let reopened_initial = store.resolve_initial(None);
    assert_eq!(reopened_initial, custom_dir);
    let app2 = AppCore::new_with_bootstrap_options(
        &reopened_initial,
        cfg(),
        AppCoreBootstrapOptions {
            default_data_dir: default_dir.clone(),
            pointer_store: Some(store.clone()),
        },
    )
    .await
    .unwrap();
    assert!(app2.is_running().await, "custom dir frpmesh.db must be opened directly on restart");
    assert_eq!(app2.bootstrap_status().await.state, "ready");
    assert!(app2.bootstrap_status().await.is_custom_target_dir);
    assert_eq!(login(&app2, "oldadmin", case["adminPassword"].as_str().unwrap()).await, 200);
}

#[tokio::test]
async fn migration_target_dir_validation_and_failure_cleanup() {
    let meta = meta();
    let case = &meta["keyFileWal"];
    let tmp = tempfile::tempdir().unwrap();
    let src_data = copy_fixture_case(case["dir"].as_str().unwrap(), tmp.path());
    let before = hash_files(&src_data);

    // 1. Target dir already containing frpmesh.db must never be overwritten (409).
    let occupied_dir = tmp.path().join("occupied-target");
    std::fs::create_dir_all(&occupied_dir).unwrap();
    std::fs::write(occupied_dir.join("frpmesh.db"), b"not-a-valid-db-keep-me").unwrap();
    let occupied_before = hash_files(&occupied_dir);

    let default_dir = tmp.path().join("default-app-data");
    let store = DataDirPointerStore::new(&default_dir);
    let app = AppCore::new_with_bootstrap_options(
        &default_dir,
        cfg(),
        AppCoreBootstrapOptions {
            default_data_dir: default_dir.clone(),
            pointer_store: Some(store.clone()),
        },
    )
    .await
    .unwrap();

    let err = app
        .run_legacy_migration(src_data.to_str().unwrap(), None, Some(occupied_dir.to_string_lossy().into_owned()))
        .await
        .unwrap_err();
    assert_eq!(err.status, 409);
    assert_eq!(hash_files(&occupied_dir), occupied_before, "pre-existing DB in target dir must not change");
    assert!(!occupied_dir.join(".panel-key").exists(), "failed pre-check must not drop a key into occupied dir");

    // 2. Same as source or nested inside source is rejected (400) to protect source.
    let err_same = app
        .run_legacy_migration(src_data.to_str().unwrap(), None, Some(src_data.to_string_lossy().into_owned()))
        .await
        .unwrap_err();
    assert_eq!(err_same.status, 400);

    let nested_target = src_data.join("nested-target");
    let err_nested = app
        .run_legacy_migration(src_data.to_str().unwrap(), None, Some(nested_target.to_string_lossy().into_owned()))
        .await
        .unwrap_err();
    assert_eq!(err_nested.status, 400);
    assert_eq!(hash_files(&src_data), before, "source dir must not gain nested target files");

    // 3. Target path pointing to a regular file is rejected (400).
    let file_target = tmp.path().join("plain-file");
    std::fs::write(&file_target, b"x").unwrap();
    let err_file = app
        .run_legacy_migration(src_data.to_str().unwrap(), None, Some(file_target.to_string_lossy().into_owned()))
        .await
        .unwrap_err();
    assert_eq!(err_file.status, 400);

    // 4. Wrong PANEL_SECRET failure on a secret-protected source leaves no partial files in custom target.
    let sec_case = &meta["panelSecretDb"];
    let sec_src = copy_fixture_case(sec_case["dir"].as_str().unwrap(), &tmp.path().join("sec-src"));
    let sec_before = hash_files(&sec_src);
    let clean_custom = tmp.path().join("clean-custom");
    let err_secret = app
        .run_legacy_migration(
            sec_src.to_str().unwrap(),
            Some("wrong-secret-for-custom-target".to_string()),
            Some(clean_custom.to_string_lossy().into_owned()),
        )
        .await
        .unwrap_err();
    assert_eq!(err_secret.status, 400);
    assert!(!clean_custom.join("frpmesh.db").exists());
    assert!(!clean_custom.join("frpmesh.db.migrating").exists());
    assert!(!clean_custom.join(".panel-key").exists());
    assert!(!store.pointer_file.exists(), "failed migration must not persist custom pointer");
    assert!(!app.is_running().await);
    assert_eq!(hash_files(&sec_src), sec_before);
    assert_eq!(hash_files(&src_data), before);
}

#[tokio::test]
async fn fresh_init_to_custom_target_directory_persists_pointer() {
    let tmp = tempfile::tempdir().unwrap();
    let default_dir = tmp.path().join("default-app-data");
    let custom_dir = tmp.path().join("fresh-custom-data");
    let store = DataDirPointerStore::new(&default_dir);

    let app = AppCore::new_with_bootstrap_options(
        default_dir.clone(),
        cfg(),
        AppCoreBootstrapOptions {
            default_data_dir: default_dir.clone(),
            pointer_store: Some(store.clone()),
        },
    )
    .await
    .unwrap();

    let init = app
        .initialize_fresh_database(Some(custom_dir.to_string_lossy().into_owned()))
        .await
        .unwrap();
    assert!(init.ok);
    assert!(custom_dir.join("frpmesh.db").is_file());
    assert!(custom_dir.join(".panel-key").is_file());
    assert!(custom_dir.join(frp_core::security::INITIAL_ADMIN_FILE_NAME).is_file());
    assert!(!default_dir.join("frpmesh.db").exists());
    let cred = app
        .bootstrap_status()
        .await
        .initial_admin_credential
        .expect("fresh init generates initial admin credential");
    assert_eq!(cred.username, "admin");
    assert_eq!(login(&app, &cred.username, &cred.password).await, 200);
    drop(app);

    let reopened_dir = store.resolve_initial(None);
    assert_eq!(reopened_dir, custom_dir);
    let app2 = AppCore::new_with_bootstrap_options(
        reopened_dir,
        cfg(),
        AppCoreBootstrapOptions {
            default_data_dir: default_dir,
            pointer_store: Some(store.clone()),
        },
    )
    .await
    .unwrap();
    assert!(app2.is_running().await);
    let cred2 = app2
        .bootstrap_status()
        .await
        .initial_admin_credential
        .expect("initial credential still valid after restart");
    assert_eq!(cred2.password, cred.password);
    assert_eq!(login(&app2, &cred.username, &cred.password).await, 200);
}
