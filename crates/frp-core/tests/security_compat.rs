use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use frp_core::security::{
    decrypt_secret, derive_key_from_secret, encrypt_secret, encrypt_secret_with_iv, hash_password,
    sign_token, verify_password, verify_token, LoginRateLimiter, SecurityContext,
};
use hmac::{Hmac, Mac};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::Sha256;
use std::time::Duration;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SecretDerivedCase {
    panel_secret: String,
    key_hex: String,
    plain: String,
    ciphertext: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FixedIvCase {
    panel_secret: String,
    key_hex: String,
    iv_hex: String,
    plain: String,
    expected: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeyFileCase {
    #[allow(dead_code)]
    name: String,
    key_file_base64: String,
    key_hex: String,
    plain: String,
    ciphertext: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PasswordHashCase {
    password: String,
    stored: String,
    #[allow(dead_code)]
    format: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TokenCase {
    panel_secret: String,
    #[allow(dead_code)]
    key_hex: String,
    payload: Value,
    ttl_sec: i64,
    token: String,
    valid: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Vectors {
    secret_derived: Vec<SecretDerivedCase>,
    fixed_iv: Vec<FixedIvCase>,
    key_files: Vec<KeyFileCase>,
    password_hashes: Vec<PasswordHashCase>,
    tokens: Vec<TokenCase>,
}

fn load_vectors() -> Vectors {
    serde_json::from_str(include_str!("fixtures/crypto_vectors.json")).expect("valid crypto_vectors.json")
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

fn hex_decode(s: &str) -> Vec<u8> {
    assert_eq!(s.len() % 2, 0, "even hex length");
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("valid hex byte"))
        .collect()
}

fn aes_gcm_encrypt_fixed(key: &[u8], iv: &[u8], plain: &[u8]) -> String {
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key));
    let out = cipher.encrypt(Nonce::from_slice(iv), plain).expect("aes-gcm encrypt");
    let split = out.len() - 16;
    let (ct, tag) = out.split_at(split);
    format!(
        "{}.{}.{}",
        URL_SAFE_NO_PAD.encode(iv),
        URL_SAFE_NO_PAD.encode(tag),
        URL_SAFE_NO_PAD.encode(ct)
    )
}

#[test]
fn secret_derived_vectors_decrypt_and_roundtrip() {
    let vectors = load_vectors();
    assert!(vectors.secret_derived.len() >= 10);
    for case in &vectors.secret_derived {
        let tmp = tempfile::tempdir().unwrap();
        let secret_opt = if case.panel_secret.is_empty() {
            None
        } else {
            Some(case.panel_secret.clone())
        };
        let ctx = SecurityContext::new(tmp.path(), secret_opt);

        if !case.panel_secret.is_empty() {
            assert_eq!(hex_encode(&derive_key_from_secret(&case.panel_secret)), case.key_hex);
        }

        assert_eq!(decrypt_secret(&case.ciphertext, &ctx).unwrap(), case.plain);
        let re_enc = encrypt_secret(&case.plain, &ctx).unwrap();
        assert_eq!(decrypt_secret(&re_enc, &ctx).unwrap(), case.plain);

        if case.plain.is_empty() {
            assert_eq!(case.ciphertext, "");
            assert_eq!(re_enc, "");
        } else {
            assert_ne!(re_enc, case.ciphertext, "random IV should differ");
            assert!(case.plain.len() < 16 || !re_enc.contains(&case.plain));
            // Cross-context decrypt with a fresh SecurityContext instance
            let ctx2 = SecurityContext::new(tmp.path(), case.panel_secret.clone().into());
            assert_eq!(decrypt_secret(&re_enc, &ctx2).unwrap(), case.plain);
        }
    }
}

#[test]
fn fixed_iv_vectors_reproduce_exact_node_ciphertext() {
    let vectors = load_vectors();
    assert!(vectors.fixed_iv.len() >= 4);
    for case in &vectors.fixed_iv {
        let tmp = tempfile::tempdir().unwrap();
        let ctx = SecurityContext::new(tmp.path(), Some(case.panel_secret.clone()));
        let key = hex_decode(&case.key_hex);
        let iv = hex_decode(&case.iv_hex);
        assert_eq!(iv.len(), 12);
        assert_eq!(derive_key_from_secret(&case.panel_secret).to_vec(), key);

        // Direct Aes256Gcm encryption with fixed key/IV matches Node byte-for-byte.
        let direct = aes_gcm_encrypt_fixed(&key, &iv, case.plain.as_bytes());
        assert_eq!(direct, case.expected);

        // Module helper also reproduces exact bytes and normal decrypt_secret reads Node output.
        assert_eq!(encrypt_secret_with_iv(&case.plain, &iv, &ctx).unwrap(), case.expected);
        assert_eq!(decrypt_secret(&case.expected, &ctx).unwrap(), case.plain);

        // Tamper with tag part -> auth failure
        let parts: Vec<&str> = case.expected.split('.').collect();
        let mut tag_bytes = URL_SAFE_NO_PAD.decode(parts[1]).unwrap();
        tag_bytes[0] ^= 0x01;
        let tampered = format!("{}.{}.{}", parts[0], URL_SAFE_NO_PAD.encode(tag_bytes), parts[2]);
        assert!(decrypt_secret(&tampered, &ctx).is_err());
    }
}

#[test]
fn decrypt_invalid_format_has_exact_chinese_error() {
    let tmp = tempfile::tempdir().unwrap();
    let ctx = SecurityContext::new(tmp.path(), Some("fmt-secret".to_string()));
    for bad in ["a", "a.b", "a.b.c.d", "plain text"] {
        let err = decrypt_secret(bad, &ctx).unwrap_err();
        assert_eq!(err.message, "密文格式无效", "input: {bad}");
    }
    assert_eq!(decrypt_secret("", &ctx).unwrap(), "");
    assert_eq!(encrypt_secret("", &ctx).unwrap(), "");
    assert_eq!(encrypt_secret("short", &ctx).unwrap().split('.').count(), 3);
}

#[test]
fn wrong_key_cannot_decrypt() {
    let tmp = tempfile::tempdir().unwrap();
    let ctx_a = SecurityContext::new(tmp.path(), Some("secret-A".into()));
    let ctx_b = SecurityContext::new(tmp.path(), Some("secret-B".into()));
    let enc = encrypt_secret("top secret payload", &ctx_a).unwrap();
    assert!(decrypt_secret(&enc, &ctx_b).is_err());
    assert_eq!(decrypt_secret(&enc, &ctx_a).unwrap(), "top secret payload");
}

#[test]
fn key_files_vectors_match_and_share_keys() {
    let vectors = load_vectors();
    assert_eq!(vectors.key_files.len(), 2);
    for case in &vectors.key_files {
        let tmp = tempfile::tempdir().unwrap();
        let key_bytes = STANDARD.decode(&case.key_file_base64).unwrap();
        std::fs::write(tmp.path().join(".panel-key"), &key_bytes).unwrap();

        let ctx1 = SecurityContext::for_data_dir(tmp.path());
        let ctx2 = SecurityContext::new(tmp.path(), Some(String::new())); // empty secret -> file key

        let k1 = ctx1.get_encryption_key().unwrap();
        let k2 = ctx2.get_encryption_key().unwrap();
        assert_eq!(hex_encode(&k1), case.key_hex);
        assert_eq!(k1, k2);

        assert_eq!(decrypt_secret(&case.ciphertext, &ctx1).unwrap(), case.plain);
        assert_eq!(decrypt_secret(&case.ciphertext, &ctx2).unwrap(), case.plain);

        let enc = encrypt_secret(&case.plain, &ctx2).unwrap();
        assert_eq!(decrypt_secret(&enc, &ctx1).unwrap(), case.plain);
    }
}

#[test]
fn generated_panel_key_persists_across_contexts() {
    let tmp = tempfile::tempdir().unwrap();
    let nested = tmp.path().join("deep").join("nested").join("data");
    let ctx1 = SecurityContext::for_data_dir(&nested);
    let k1 = ctx1.get_encryption_key().unwrap();

    let key_file = nested.join(".panel-key");
    assert!(key_file.exists());
    let raw = std::fs::read(&key_file).unwrap();
    assert_eq!(raw.len(), 32);
    assert_eq!(raw.to_vec(), k1.to_vec());

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&key_file).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    let ctx2 = SecurityContext::new(&nested, None);
    assert_eq!(ctx2.get_encryption_key().unwrap(), k1);
    let ctx3 = SecurityContext::new(&nested, Some("".to_string()));
    let enc = encrypt_secret("persist me 持久化", &ctx3).unwrap();
    assert_eq!(decrypt_secret(&enc, &ctx1).unwrap(), "persist me 持久化");
    assert_eq!(decrypt_secret(&enc, &ctx2).unwrap(), "persist me 持久化");

    // Invalid .panel-key file is replaced with a fresh 32-byte key.
    let tmp_bad = tempfile::tempdir().unwrap();
    std::fs::write(tmp_bad.path().join(".panel-key"), b"not-a-valid-key").unwrap();
    let bad_ctx = SecurityContext::for_data_dir(tmp_bad.path());
    let bk = bad_ctx.get_encryption_key().unwrap();
    assert_eq!(std::fs::read(tmp_bad.path().join(".panel-key")).unwrap().len(), 32);
    assert_eq!(SecurityContext::for_data_dir(tmp_bad.path()).get_encryption_key().unwrap(), bk);
}

#[test]
fn password_hashes_node_and_legacy_and_local() {
    let vectors = load_vectors();
    assert!(vectors.password_hashes.len() >= 6);
    for case in &vectors.password_hashes {
        assert!(verify_password(&case.password, &case.stored), "format {} should verify", case.format);
        assert!(!verify_password("wrong-password-vector-xyz", &case.stored));
        assert!(!verify_password("", &case.stored));
    }

    let pw = "MyStrongPass123";
    let h1 = hash_password(pw);
    let h2 = hash_password(pw);
    assert_ne!(h1, h2, "random salts produce distinct hashes");

    let parts: Vec<&str> = h1.split('$').collect();
    assert_eq!(parts.len(), 3);
    assert_eq!(parts[0], "scrypt");
    assert_eq!(parts[1].len(), 32);
    assert_eq!(parts[2].len(), 128);
    assert!(parts[1].chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
    assert!(parts[2].chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));

    assert!(verify_password(pw, &h1));
    assert!(verify_password(pw, &h2));
    assert!(!verify_password("wrong-local-password-abc", &h1));
    assert!(!verify_password("", &h1));

    for bad in ["", "scrypt", "scrypt$zz$aa", "scrypt$ab$zz", "a:b:c", ":", "$$"] {
        assert!(!verify_password(pw, bad), "malformed {bad:?} must be false");
    }

    // Rust-generated hash also works when truncated/re-encoded legacy style (same N/r/p)
    let legacy = format!("{}:{}", parts[1], parts[2]);
    assert!(verify_password(pw, &legacy));
}

#[test]
fn tokens_cross_language_and_tamper_checks() {
    let vectors = load_vectors();
    assert!(vectors.tokens.len() >= 4);
    for case in &vectors.tokens {
        let tmp = tempfile::tempdir().unwrap();
        let ctx = SecurityContext::new(tmp.path(), Some(case.panel_secret.clone()));

        if case.valid {
            let v = verify_token(&case.token, &ctx).expect("valid Node token must verify");
            assert_eq!(v.get("userId"), case.payload.get("userId"));
            for (k, val) in case.payload.as_object().unwrap() {
                assert_eq!(v.get(k), Some(val), "field {k} mismatch");
            }
            let iat = v.get("iat").and_then(Value::as_i64).unwrap();
            let exp = v.get("exp").and_then(Value::as_i64).unwrap();
            assert_eq!(exp - iat, case.ttl_sec);
            assert!(iat >= 1_700_000_000, "iat should be a plausible unix timestamp");

            // Signature tamper / wrong key fail
            assert!(verify_token(&format!("{}.x", case.token), &ctx).is_none());
            assert!(verify_token(&format!("{}x", case.token), &ctx).is_none());
            let wrong_ctx = SecurityContext::new(tmp.path(), Some("another-panel-secret".into()));
            assert!(verify_token(&case.token, &wrong_ctx).is_none());
        } else {
            assert!(verify_token(&case.token, &ctx).is_none(), "expired Node token must be rejected");
        }
    }

    assert!(verify_token("", &SecurityContext::new("unused", Some("s".into()))).is_none());
    assert!(verify_token("only-one-part", &SecurityContext::new("unused", Some("s".into()))).is_none());
}

#[test]
fn rust_signed_tokens_verify_and_enforce_exp_and_user_id() {
    let tmp = tempfile::tempdir().unwrap();
    let ctx = SecurityContext::new(tmp.path(), Some("rust-sign-secret".into()));
    let payload = json!({"userId": "rust-u1", "username": "bob", "role": "viewer"});
    let tok = sign_token(&payload, 3600, &ctx);

    let verified = verify_token(&tok, &ctx).expect("own token verifies");
    assert_eq!(verified["userId"], json!("rust-u1"));
    assert_eq!(verified["username"], json!("bob"));
    assert_eq!(verified["exp"].as_i64().unwrap() - verified["iat"].as_i64().unwrap(), 3600);

    // Node could verify this exact HMAC structure (manual HMAC check).
    let parts: Vec<&str> = tok.split('.').collect();
    assert_eq!(parts.len(), 2);
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(&ctx.get_encryption_key().unwrap()).unwrap();
    mac.update(parts[0].as_bytes());
    let expected_sig = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    assert_eq!(parts[1], expected_sig);

    assert!(verify_token(&sign_token(&payload, -10, &ctx), &ctx).is_none());
    assert!(verify_token(&sign_token(&payload, 0, &ctx), &ctx).is_none());

    // Properly signed token without string userId is rejected like Node.
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    let body = json!({"foo": "bar", "iat": now, "exp": now + 3600});
    let encoded = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&body).unwrap());
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(&ctx.get_encryption_key().unwrap()).unwrap();
    mac.update(encoded.as_bytes());
    let forged = format!("{encoded}.{}", URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes()));
    assert!(verify_token(&forged, &ctx).is_none());
}

#[test]
fn login_rate_limiter_threshold_window_and_reset() {
    let limiter = LoginRateLimiter::new(10, 60_000);
    for _ in 0..10 {
        assert!(limiter.assert_allowed("10.0.0.1", "alice").is_ok());
        limiter.record_failure("10.0.0.1", "alice");
    }
    let err = limiter.assert_allowed("10.0.0.1", "alice").unwrap_err();
    assert_eq!(err.status, 429);
    assert_eq!(err.message, "登录失败次数过多，请 1 分钟后再试");

    // Other usernames and IPs unaffected.
    assert!(limiter.assert_allowed("10.0.0.1", "bob").is_ok());
    assert!(limiter.assert_allowed("10.0.0.2", "alice").is_ok());

    limiter.reset("10.0.0.1", "alice");
    assert!(limiter.assert_allowed("10.0.0.1", "alice").is_ok());
    for _ in 0..10 {
        limiter.record_failure("10.0.0.1", "alice");
    }
    assert_eq!(limiter.assert_allowed("10.0.0.1", "alice").unwrap_err().status, 429);

    // Short window expiry recovers without reset.
    let short = LoginRateLimiter::new(2, 50);
    short.record_failure("127.0.0.1", "u");
    short.record_failure("127.0.0.1", "u");
    assert_eq!(short.assert_allowed("127.0.0.1", "u").unwrap_err().status, 429);
    std::thread::sleep(Duration::from_millis(70));
    assert!(short.assert_allowed("127.0.0.1", "u").is_ok());

    // Default limiter allows fresh callers; assert_allowed alone does not record failures.
    let def = LoginRateLimiter::default();
    for _ in 0..25 {
        assert!(def.assert_allowed("1.1.1.1", "x").is_ok());
    }

    // Map > 5000 entries cleanup prunes expired entries.
    let cleaner = LoginRateLimiter::new(10, -1);
    for i in 0..5100 {
        cleaner.record_failure(&format!("ip-{i}"), "u");
    }
    assert!(cleaner.assert_allowed("brand-new-ip", "u").is_ok());
}
