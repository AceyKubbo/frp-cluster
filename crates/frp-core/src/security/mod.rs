//! Security primitives compatible with `server/security.ts` and `server/auth.ts`:
//! AES-256-GCM secret encryption (`iv.tag.ciphertext` in base64url), scrypt password hashes,
//! HMAC-SHA256 signed tokens, and an in-memory login rate limiter.

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use hmac::{Hmac, Mac};
use rand::RngCore;
use scrypt::{scrypt, Params};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;

use crate::error::{CoreError, CoreResult};

type HmacSha256 = Hmac<Sha256>;

const SCRYPT_LOG_N: u8 = 14;
const SCRYPT_R: u32 = 8;
const SCRYPT_P: u32 = 1;
const SCRYPT_KEY_LEN: usize = 64;

#[derive(Clone, Debug)]
pub struct SecurityContext {
    pub data_dir: PathBuf,
    pub panel_secret: Option<String>,
    key_cache: Arc<Mutex<Option<[u8; 32]>>>,
}

impl SecurityContext {
    pub fn new(data_dir: impl Into<PathBuf>, panel_secret: Option<String>) -> Self {
        Self {
            data_dir: data_dir.into(),
            panel_secret: panel_secret.filter(|s| !s.is_empty()),
            key_cache: Arc::new(Mutex::new(None)),
        }
    }

    pub fn for_data_dir(data_dir: impl Into<PathBuf>) -> Self {
        Self::new(data_dir, None)
    }

    pub fn get_encryption_key(&self) -> CoreResult<[u8; 32]> {
        if let Some(secret) = self.panel_secret.as_deref().filter(|s| !s.is_empty()) {
            return Ok(derive_key_from_secret(secret));
        }

        let mut guard = lock_mutex(&self.key_cache);
        if let Some(key) = *guard {
            return Ok(key);
        }

        let key_file = self.data_dir.join(".panel-key");
        let key = read_key_file(&key_file).unwrap_or_else(|| generate_and_write_key(&self.data_dir, &key_file))?;
        *guard = Some(key);
        Ok(key)
    }
}

fn lock_mutex<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn hex_decode(s: &str) -> Option<Vec<u8>> {
    let bytes = s.as_bytes();
    if bytes.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks_exact(2) {
        let hi = hex_val(pair[0])?;
        let lo = hex_val(pair[1])?;
        out.push((hi << 4) | lo);
    }
    Some(out)
}

fn decode_b64url(s: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(s.trim_end_matches('=')).ok()
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn now_secs() -> i64 {
    now_ms().div_euclid(1000)
}

fn read_key_file(path: &PathBuf) -> Option<Result<[u8; 32], CoreError>> {
    let raw = fs::read(path).ok()?;
    if let Ok(text) = std::str::from_utf8(&raw) {
        let trimmed = text.trim();
        if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
            if let Some(bytes) = hex_decode(trimmed) {
                if let Ok(arr) = <[u8; 32]>::try_from(bytes.as_slice()) {
                    return Some(Ok(arr));
                }
            }
        }
    }
    if raw.len() == 32 {
        let mut arr = [0u8; 32];
        arr.copy_from_slice(&raw);
        return Some(Ok(arr));
    }
    None
}

fn generate_and_write_key(data_dir: &std::path::Path, key_file: &std::path::Path) -> Result<[u8; 32], CoreError> {
    let mut key = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut key);
    if !data_dir.as_os_str().is_empty() {
        fs::create_dir_all(data_dir)?;
    }

    #[cfg(unix)]
    {
        use std::io::Write as _;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true).mode(0o600);
        let mut file = opts.open(key_file)?;
        file.write_all(&key)?;
        let _ = fs::set_permissions(key_file, fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    {
        fs::write(key_file, &key)?;
    }

    Ok(key)
}

pub fn derive_key_from_secret(secret: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"frpmesh-aes256:");
    hasher.update(secret.as_bytes());
    let digest = hasher.finalize();
    let mut key = [0u8; 32];
    key.copy_from_slice(&digest);
    key
}

pub fn encrypt_secret(plain: &str, ctx: &SecurityContext) -> CoreResult<String> {
    if plain.is_empty() {
        return Ok(String::new());
    }
    let mut iv = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut iv);
    encrypt_secret_with_iv(plain, &iv, ctx)
}

/// Encrypt with an explicit 12-byte IV; exposed for deterministic cross-language vector tests.
pub fn encrypt_secret_with_iv(plain: &str, iv: &[u8], ctx: &SecurityContext) -> CoreResult<String> {
    if plain.is_empty() {
        return Ok(String::new());
    }
    if iv.len() != 12 {
        return Err(CoreError::bad_request("IV 长度必须为 12 字节"));
    }
    let key = ctx.get_encryption_key()?;
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key));
    let encrypted = cipher
        .encrypt(Nonce::from_slice(iv), plain.as_bytes())
        .map_err(|_| CoreError::internal("加密失败"))?;
    if encrypted.len() < 16 {
        return Err(CoreError::internal("加密结果长度异常"));
    }
    let tag_start = encrypted.len() - 16;
    let (ciphertext, tag) = encrypted.split_at(tag_start);
    Ok(format!(
        "{}.{}.{}",
        URL_SAFE_NO_PAD.encode(iv),
        URL_SAFE_NO_PAD.encode(tag),
        URL_SAFE_NO_PAD.encode(ciphertext)
    ))
}

pub fn decrypt_secret(payload: &str, ctx: &SecurityContext) -> CoreResult<String> {
    if payload.is_empty() {
        return Ok(String::new());
    }
    let parts: Vec<&str> = payload.split('.').collect();
    if parts.len() != 3 {
        return Err(CoreError::bad_request("密文格式无效"));
    }
    let iv = decode_b64url(parts[0]).ok_or_else(|| CoreError::bad_request("密文格式无效"))?;
    let tag = decode_b64url(parts[1]).ok_or_else(|| CoreError::bad_request("密文格式无效"))?;
    let data = decode_b64url(parts[2]).ok_or_else(|| CoreError::bad_request("密文格式无效"))?;
    if iv.len() != 12 || tag.len() != 16 {
        return Err(CoreError::bad_request("密文格式无效"));
    }

    let key = ctx.get_encryption_key()?;
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key));
    let mut buf = Vec::with_capacity(data.len() + tag.len());
    buf.extend_from_slice(&data);
    buf.extend_from_slice(&tag);
    let plain = cipher
        .decrypt(Nonce::from_slice(&iv), buf.as_slice())
        .map_err(|_| CoreError::internal("密文解密失败"))?;
    String::from_utf8(plain).map_err(|_| CoreError::internal("明文编码无效"))
}

pub const INITIAL_ADMIN_FILE_NAME: &str = "initial-admin-password.txt";

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct InitialAdminCredential {
    pub username: String,
    pub password: String,
}

/// Generate a strong random password using the OS CSPRNG (unambiguous alphanumeric alphabet).
pub fn generate_random_password(length: usize) -> String {
    use rand::seq::SliceRandom;
    use rand::Rng;

    const UPPER: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ";
    const LOWER: &[u8] = b"abcdefghijkmnopqrstuvwxyz";
    const DIGITS: &[u8] = b"23456789";
    let mut all = Vec::with_capacity(UPPER.len() + LOWER.len() + DIGITS.len());
    all.extend_from_slice(UPPER);
    all.extend_from_slice(LOWER);
    all.extend_from_slice(DIGITS);

    let len = length.max(12);
    let mut rng = rand::rngs::OsRng;
    let mut out: Vec<u8> = Vec::with_capacity(len);
    out.push(UPPER[rng.gen_range(0..UPPER.len())]);
    out.push(LOWER[rng.gen_range(0..LOWER.len())]);
    out.push(DIGITS[rng.gen_range(0..DIGITS.len())]);
    while out.len() < len {
        out.push(all[rng.gen_range(0..all.len())]);
    }
    out.shuffle(&mut rng);
    String::from_utf8(out).expect("ASCII password alphabet")
}

pub fn initial_admin_credential_path(data_dir: &std::path::Path) -> std::path::PathBuf {
    data_dir.join(INITIAL_ADMIN_FILE_NAME)
}

pub fn write_initial_admin_credential(
    data_dir: &std::path::Path,
    cred: &InitialAdminCredential,
) -> CoreResult<std::path::PathBuf> {
    if !data_dir.as_os_str().is_empty() {
        fs::create_dir_all(data_dir)?;
    }
    let path = initial_admin_credential_path(data_dir);
    let content = format!(
        "# FrpCluster 初始管理员凭据（系统首次初始化自动生成，修改密码后自动删除）\nusername={}\npassword={}\n\n请妥善保管；登录后请立即在「系统设置」中修改密码，修改后本文件会自动删除。\n",
        cred.username, cred.password
    );

    #[cfg(unix)]
    {
        use std::io::Write as _;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true).mode(0o600);
        let mut file = opts.open(&path)?;
        file.write_all(content.as_bytes())?;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    {
        fs::write(&path, content.as_bytes())?;
    }

    Ok(path)
}

pub fn read_initial_admin_credential(data_dir: &std::path::Path) -> Option<InitialAdminCredential> {
    let raw = fs::read_to_string(initial_admin_credential_path(data_dir)).ok()?;
    let mut username: Option<String> = None;
    let mut password: Option<String> = None;
    for line in raw.lines() {
        let line = line.trim();
        if let Some(v) = line.strip_prefix("username=") {
            username = Some(v.trim().to_string());
        } else if let Some(v) = line.strip_prefix("password=") {
            password = Some(v.trim().to_string());
        }
    }
    match (username, password) {
        (Some(u), Some(p)) if !u.is_empty() && !p.is_empty() => {
            Some(InitialAdminCredential { username: u, password: p })
        }
        _ => None,
    }
}

/// Remove the initial credential file only if it belongs to `username` (or is unreadable/corrupt).
pub fn clear_initial_admin_credential_file(data_dir: &std::path::Path, username: &str) {
    let path = initial_admin_credential_path(data_dir);
    if !path.exists() {
        return;
    }
    if let Some(cred) = read_initial_admin_credential(data_dir) {
        if cred.username != username {
            return;
        }
    }
    let _ = fs::remove_file(path);
}

pub fn hash_password(password: &str) -> String {
    let mut salt = [0u8; 16];
    rand::rngs::OsRng.fill_bytes(&mut salt);
    let params = Params::new(SCRYPT_LOG_N, SCRYPT_R, SCRYPT_P, SCRYPT_KEY_LEN).expect("valid scrypt params");
    let mut out = [0u8; SCRYPT_KEY_LEN];
    scrypt(password.as_bytes(), &salt, &params, &mut out).expect("scrypt derivation succeeds");
    format!("scrypt${}${}", hex_encode(&salt), hex_encode(&out))
}

pub fn verify_password(password: &str, stored: &str) -> bool {
    if password.is_empty() || stored.is_empty() {
        return false;
    }
    let parts: Vec<&str> = stored.split('$').collect();
    if parts.len() == 3 && parts[0] == "scrypt" {
        return verify_scrypt_hex(password, parts[1], parts[2]);
    }
    let legacy: Vec<&str> = stored.split(':').collect();
    if legacy.len() == 2 {
        return verify_scrypt_hex(password, legacy[0], legacy[1]);
    }
    false
}

fn verify_scrypt_hex(password: &str, salt_hex: &str, hash_hex: &str) -> bool {
    let Some(salt) = hex_decode(salt_hex) else {
        return false;
    };
    let Some(expected) = hex_decode(hash_hex) else {
        return false;
    };
    if expected.is_empty() {
        return false;
    }
    let Ok(params) = Params::new(SCRYPT_LOG_N, SCRYPT_R, SCRYPT_P, SCRYPT_KEY_LEN) else {
        return false;
    };
    let mut actual = vec![0u8; expected.len()];
    if scrypt(password.as_bytes(), &salt, &params, &mut actual).is_err() {
        return false;
    }
    actual.len() == expected.len() && bool::from(actual.as_slice().ct_eq(expected.as_slice()))
}

pub fn sign_token(payload: &Value, ttl_sec: i64, ctx: &SecurityContext) -> String {
    let now = now_secs();
    let mut map = match payload.as_object() {
        Some(obj) => {
            let mut m = Map::new();
            for (k, v) in obj {
                m.insert(k.clone(), v.clone());
            }
            m
        }
        None => Map::new(),
    };
    map.insert("iat".to_string(), Value::from(now));
    map.insert("exp".to_string(), Value::from(now + ttl_sec));
    let body = Value::Object(map);
    let json_bytes = serde_json::to_vec(&body).expect("token payload serializes");
    let encoded = URL_SAFE_NO_PAD.encode(json_bytes);
    let key = ctx.get_encryption_key().expect("resolve encryption key");
    let sig = hmac_sign(&key, encoded.as_bytes());
    format!("{encoded}.{}", URL_SAFE_NO_PAD.encode(sig))
}

fn hmac_sign(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

pub fn verify_token(token: &str, ctx: &SecurityContext) -> Option<Value> {
    if token.is_empty() {
        return None;
    }
    let parts: Vec<&str> = token.split('.').collect();
    if parts.len() != 2 {
        return None;
    }
    let key = ctx.get_encryption_key().ok()?;
    let expected_sig = hmac_sign(&key, parts[0].as_bytes());
    let actual_sig = decode_b64url(parts[1])?;
    if expected_sig.len() != actual_sig.len() {
        return None;
    }
    if !bool::from(expected_sig.as_slice().ct_eq(actual_sig.as_slice())) {
        return None;
    }
    let json_bytes = decode_b64url(parts[0])?;
    let parsed: Value = serde_json::from_slice(&json_bytes).ok()?;
    match parsed.get("userId") {
        Some(Value::String(_)) => {}
        _ => return None,
    }
    let exp = parsed.get("exp").and_then(Value::as_f64)?;
    if exp <= now_secs() as f64 {
        return None;
    }
    Some(parsed)
}

#[derive(Clone)]
pub struct LoginRateLimiter {
    attempts: Arc<Mutex<HashMap<String, Vec<i64>>>>,
    max_failures: usize,
    window_ms: i64,
}

impl Default for LoginRateLimiter {
    fn default() -> Self {
        Self::new(10, 60_000)
    }
}

impl LoginRateLimiter {
    pub fn new(max_failures: usize, window_ms: i64) -> Self {
        Self {
            attempts: Arc::new(Mutex::new(HashMap::new())),
            max_failures,
            window_ms,
        }
    }

    pub fn assert_allowed(&self, ip: &str, username: &str) -> CoreResult<()> {
        let key = format!("{ip}|{username}");
        let now = now_ms();
        let mut map = lock_mutex(&self.attempts);
        let list = map.entry(key).or_default();
        list.retain(|t| now - *t < self.window_ms);
        if list.len() >= self.max_failures {
            return Err(CoreError::new(429, "登录失败次数过多，请 1 分钟后再试"));
        }
        Ok(())
    }

    pub fn record_failure(&self, ip: &str, username: &str) {
        let key = format!("{ip}|{username}");
        let now = now_ms();
        let mut map = lock_mutex(&self.attempts);
        let mut list: Vec<i64> = match map.get(&key) {
            Some(existing) => existing.iter().copied().filter(|t| now - *t < self.window_ms).collect(),
            None => Vec::new(),
        };
        list.push(now);
        map.insert(key, list);
        if map.len() > 5000 {
            map.retain(|_, v| {
                v.retain(|t| now - *t < self.window_ms);
                !v.is_empty()
            });
        }
    }

    pub fn reset(&self, ip: &str, username: &str) {
        let key = format!("{ip}|{username}");
        let mut map = lock_mutex(&self.attempts);
        map.remove(&key);
    }
}
