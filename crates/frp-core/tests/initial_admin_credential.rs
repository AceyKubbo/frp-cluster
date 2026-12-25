use frp_core::api::ApiRequest;
use frp_core::runtime::{CoreRuntimeConfig, RuntimeCore};
use frp_core::security::{
    generate_random_password, initial_admin_credential_path, write_initial_admin_credential,
    InitialAdminCredential, INITIAL_ADMIN_FILE_NAME,
};
use serde_json::json;
use std::collections::HashSet;
use std::sync::Arc;

fn auto_cfg() -> CoreRuntimeConfig {
    CoreRuntimeConfig {
        admin_user: "admin".to_string(),
        admin_password: String::new(),
        seed_demo: false,
        start_monitor: false,
        expose_internal_errors: true,
    }
}

async fn login(core: &Arc<RuntimeCore>, username: &str, password: &str) -> u16 {
    core.request(
        ApiRequest::new("POST", "/auth/login")
            .with_body(json!({ "username": username, "password": password })),
    )
    .await
    .status
}

#[test]
fn generated_passwords_are_strong_unique_and_unambiguous() {
    let alphabet: HashSet<char> = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"
        .chars()
        .collect();
    let mut seen = HashSet::new();
    for _ in 0..100 {
        let pw = generate_random_password(20);
        assert_eq!(pw.chars().count(), 20, "password length mismatch: {pw}");
        assert!(pw.chars().all(|c| alphabet.contains(&c)), "unexpected char in {pw}");
        assert!(pw.chars().any(|c| c.is_ascii_uppercase()));
        assert!(pw.chars().any(|c| c.is_ascii_lowercase()));
        assert!(pw.chars().any(|c| c.is_ascii_digit()));
        assert!(seen.insert(pw), "duplicate password generated");
    }
}

#[tokio::test]
async fn dynamic_initial_password_lifecycle() {
    let tmp = tempfile::tempdir().unwrap();
    let core = RuntimeCore::open(tmp.path().join("frpmesh.db"), tmp.path(), auto_cfg())
        .await
        .unwrap();

    let cred = core
        .initial_admin_credential()
        .expect("empty users table must trigger dynamic admin password generation");
    assert_eq!(cred.username, "admin");
    assert_eq!(cred.password.chars().count(), 20);

    let file_path = initial_admin_credential_path(tmp.path());
    assert!(file_path.is_file(), "initial credential file must exist");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&file_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "credential file must only be readable by owner");
    }

    // Login works with the generated credential.
    assert_eq!(login(&core, &cred.username, &cred.password).await, 200);
    assert_eq!(login(&core, "admin", "definitely-wrong-pw").await, 401);

    // Password change clears both in-memory credential and on-disk file.
    let resp = core
        .request(
            ApiRequest::new("POST", "/auth/password")
                .with_body(json!({ "currentPassword": cred.password, "newPassword": "BrandNewStrongPass99" })),
        )
        .await;
    assert_eq!(resp.status, 200, "change password failed: {}", resp.body);
    assert!(core.initial_admin_credential().is_none());
    assert!(!file_path.exists(), "credential file must be deleted after password change");

    drop(core);

    // Restart must NOT regenerate or re-create the file.
    let core2 = RuntimeCore::open(tmp.path().join("frpmesh.db"), tmp.path(), auto_cfg())
        .await
        .unwrap();
    assert!(core2.initial_admin_credential().is_none());
    assert!(!file_path.exists());
    assert_eq!(login(&core2, "admin", "BrandNewStrongPass99").await, 200);
}

#[tokio::test]
async fn restart_keeps_unchanged_initial_password_and_removes_stale_file() {
    let tmp = tempfile::tempdir().unwrap();
    let core = RuntimeCore::open(tmp.path().join("frpmesh.db"), tmp.path(), auto_cfg())
        .await
        .unwrap();
    let cred = core.initial_admin_credential().unwrap();
    drop(core);

    // Restart while initial password is unchanged keeps the credential available.
    let core_re = RuntimeCore::open(tmp.path().join("frpmesh.db"), tmp.path(), auto_cfg())
        .await
        .unwrap();
    let cred_re = core_re
        .initial_admin_credential()
        .expect("unchanged initial credential should be re-surfaced on restart");
    assert_eq!(cred_re.password, cred.password);

    // Simulate out-of-band password reset in DB (e.g. another process or manual SQL).
    let new_hash = {
        let hp = tokio::task::spawn_blocking(|| frp_core::security::hash_password("ExternallyResetPw88"))
            .await
            .unwrap();
        hp
    };
    core_re
        .db
        .run(move |conn| {
            frp_core::db::run_sql(
                conn,
                "UPDATE users SET password_hash = ?1 WHERE username = 'admin'",
                &[json!(new_hash)],
            )
        })
        .await
        .unwrap();
    drop(core_re);

    let core3 = RuntimeCore::open(tmp.path().join("frpmesh.db"), tmp.path(), auto_cfg())
        .await
        .unwrap();
    assert!(
        core3.initial_admin_credential().is_none(),
        "stale credential file must not be reported once DB hash differs"
    );
    assert!(
        !initial_admin_credential_path(tmp.path()).exists(),
        "stale credential file should be removed on startup"
    );
}

#[tokio::test]
async fn explicit_admin_password_and_user_reset_behavior() {
    let tmp = tempfile::tempdir().unwrap();
    let explicit_pw = "ExplicitAdminSecret77";
    let mut cfg = auto_cfg();
    cfg.admin_password = explicit_pw.to_string();
    let core = RuntimeCore::open(tmp.path().join("frpmesh.db"), tmp.path(), cfg)
        .await
        .unwrap();

    assert!(core.initial_admin_credential().is_none());
    assert!(!initial_admin_credential_path(tmp.path()).exists());
    assert_eq!(login(&core, "admin", explicit_pw).await, 200);

    // Even if a stale/forged credential file is present later, restart drops it because hash differs.
    write_initial_admin_credential(
        tmp.path(),
        &InitialAdminCredential {
            username: "admin".to_string(),
            password: "ForgedOrOldValue123".to_string(),
        },
    )
    .unwrap();
    assert!(tmp.path().join(INITIAL_ADMIN_FILE_NAME).exists());
    drop(core);

    let core2 = RuntimeCore::open(tmp.path().join("frpmesh.db"), tmp.path(), auto_cfg())
        .await
        .unwrap();
    assert!(core2.initial_admin_credential().is_none());
    assert!(!tmp.path().join(INITIAL_ADMIN_FILE_NAME).exists());

    // Admin resetting a different user's password must NOT delete admin's initial credential file.
    let dir_admin = tempfile::tempdir().unwrap();
    let core_admin = RuntimeCore::open(dir_admin.path().join("frpmesh.db"), dir_admin.path(), auto_cfg())
        .await
        .unwrap();
    let admin_pw = core_admin.initial_admin_credential().unwrap().password;
    assert_eq!(login(&core_admin, "admin", &admin_pw).await, 200);

    let create_u = core_admin
        .request(
            ApiRequest::new("POST", "/users").with_body(json!({
                "username": "viewer1",
                "password": "ViewerInitPass123",
                "role": "viewer",
                "displayName": "查看员"
            })),
        )
        .await;
    assert_eq!(create_u.status, 200, "create user failed: {}", create_u.body);
    let uid = create_u.body["id"].as_str().unwrap().to_string();

    let patch_u = core_admin
        .request(
            ApiRequest::new("PATCH", &format!("/users/{uid}")).with_body(json!({ "password": "ViewerChanged999" })),
        )
        .await;
    assert_eq!(patch_u.status, 200, "patch user failed: {}", patch_u.body);
    assert!(
        initial_admin_credential_path(dir_admin.path()).exists(),
        "changing another user's password must not remove admin's initial credential file"
    );
    assert!(core_admin.initial_admin_credential().is_some());
}
