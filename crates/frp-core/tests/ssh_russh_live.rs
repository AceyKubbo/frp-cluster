use base64::Engine as _;
use frp_core::ssh::{
    exec_checked, read_remote_config, restart_remote_service, write_remote_config, SshConnectOptions,
    SshExecutor,
};
use frp_core::ssh::russh_client::RusshExecutor;
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

const USER: &str = "tester";
const SERVER_PW: &str = "S3cret-Pass!2026";
const KEY_PASSPHRASE: &str = "key-pass-123";

fn workspace_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("workspace root from CARGO_MANIFEST_DIR")
        .to_path_buf()
}

fn bun_bin() -> &'static str {
    if cfg!(windows) { "bun.exe" } else { "bun" }
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .expect("bind loopback")
        .local_addr()
        .expect("local addr")
        .port()
}

struct MockSshServer {
    child: Child,
    pub port: u16,
    pub log_path: PathBuf,
    stderr_buf: Arc<Mutex<String>>,
    _dir: tempfile::TempDir,
}

impl MockSshServer {
    fn start(extra_args: &[&str]) -> Self {
        Self::start_with_auth(true, extra_args)
    }

    fn start_with_auth(use_authorized_key: bool, extra_args: &[&str]) -> Self {
        let dir = tempfile::tempdir().expect("tempdir");
        let log_path = dir.path().join("commands.log");
        let port = free_port();

        let mut child = Command::new(bun_bin())
            .arg(workspace_root().join("scripts").join("test-ssh-server.ts"))
            .arg("--port")
            .arg(port.to_string())
            .arg("--password")
            .arg(SERVER_PW)
            .arg("--username")
            .arg(USER)
            .arg("--log")
            .arg(&log_path)
            .args(extra_args)
            .current_dir(workspace_root())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn bun test-ssh-server.ts");

        let stdout = child.stdout.take().expect("child stdout");
        let stderr = child.stderr.take().expect("child stderr");
        let (tx, rx) = mpsc::channel::<String>();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                match line {
                    Ok(l) => {
                        if tx.send(l).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });

        let stderr_buf: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
        let stderr_buf_reader = Arc::clone(&stderr_buf);
        std::thread::spawn(move || {
            let mut s = String::new();
            let mut r = BufReader::new(stderr);
            if r.read_to_string(&mut s).is_ok() {
                if let Ok(mut guard) = stderr_buf_reader.lock() {
                    guard.push_str(&s);
                }
            }
        });

        // Optionally pre-authorize a client key when requested via extra args:
        // `--authorized-key <path>` is passed through in extra_args by the caller helper below.
        let _ = use_authorized_key;

        let deadline = Instant::now() + Duration::from_secs(20);
        let mut bound_port = None;
        while Instant::now() < deadline {
            match rx.recv_timeout(Duration::from_millis(200)) {
                Ok(line) => {
                    if let Some(rest) = line.strip_prefix("READY ") {
                        if let Ok(p) = rest.trim().parse::<u16>() {
                            bound_port = Some(p);
                            break;
                        }
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if let Ok(Some(status)) = child.try_wait() {
                        let err_txt = stderr_buf.lock().map(|g| g.clone()).unwrap_or_default();
                        panic!("mock ssh server exited early ({status}); stderr: {err_txt}");
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    let err_txt = stderr_buf.lock().map(|g| g.clone()).unwrap_or_default();
                    panic!("mock ssh server stdout closed; stderr: {err_txt}");
                }
            }
        }

        let bound_port = match bound_port {
            Some(p) => p,
            None => {
                let _ = child.kill();
                let _ = child.wait();
                let err_txt = stderr_buf.lock().map(|g| g.clone()).unwrap_or_default();
                panic!("timed out waiting for READY from mock ssh server; stderr: {err_txt}");
            }
        };

        Self {
            child,
            port: bound_port,
            log_path,
            stderr_buf,
            _dir: dir,
        }
    }

    fn read_log(&self) -> Vec<String> {
        fs::read_to_string(&self.log_path)
            .unwrap_or_default()
            .lines()
            .map(|l| l.to_string())
            .collect()
    }

    #[allow(dead_code)]
    fn stderr_text(&self) -> String {
        self.stderr_buf.lock().map(|g| g.clone()).unwrap_or_default()
    }
}

impl Drop for MockSshServer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct TestKeys {
    _dir: tempfile::TempDir,
    pkcs1_pem: String,
    pkcs8_pem: String,
    enc_pkcs8_pem: String,
    wrong_pkcs1_pem: String,
    pub_key_path: PathBuf,
}

impl TestKeys {
    fn generate() -> Self {
        let dir = tempfile::tempdir().expect("keys tempdir");
        let script_path = dir.path().join("gen_keys.cjs");
        let script = r#"
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const outDir = process.argv[2];
const pass = process.env.KEY_PASSPHRASE;
const sshStr = (b) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]); };

function makePair() {
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pkcs1 = pair.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  const pkcs8 = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const encPkcs8 = pair.privateKey.export({
    type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: pass,
  }).toString();
  const jwk = crypto.createPublicKey(pair.privateKey).export({ format: 'jwk' });
  const wire = Buffer.concat([
    sshStr(Buffer.from('ssh-rsa')),
    sshStr(Buffer.from(jwk.e, 'base64url')),
    sshStr(Buffer.from(jwk.n, 'base64url')),
  ]);
  const openSshPub = 'ssh-rsa ' + wire.toString('base64') + '\n';
  return { pkcs1, pkcs8, encPkcs8, openSshPub };
}

const main = makePair();
const wrong = makePair();
fs.writeFileSync(path.join(outDir, 'main_pkcs1.pem'), main.pkcs1);
fs.writeFileSync(path.join(outDir, 'main_pkcs8.pem'), main.pkcs8);
fs.writeFileSync(path.join(outDir, 'main_enc_pkcs8.pem'), main.encPkcs8);
fs.writeFileSync(path.join(outDir, 'authorized.pub'), main.openSshPub);
fs.writeFileSync(path.join(outDir, 'wrong_pkcs1.pem'), wrong.pkcs1);
"#;
        fs::write(&script_path, script).expect("write keygen script");

        let output = Command::new(bun_bin())
            .arg(&script_path)
            .arg(dir.path())
            .env("KEY_PASSPHRASE", KEY_PASSPHRASE)
            .current_dir(workspace_root())
            .output()
            .expect("run bun keygen script");
        assert!(
            output.status.success(),
            "keygen failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );

        let read = |name: &str| -> String {
            fs::read_to_string(dir.path().join(name)).expect("read generated key file")
        };
        Self {
            pkcs1_pem: read("main_pkcs1.pem"),
            pkcs8_pem: read("main_pkcs8.pem"),
            enc_pkcs8_pem: read("main_enc_pkcs8.pem"),
            wrong_pkcs1_pem: read("wrong_pkcs1.pem"),
            pub_key_path: dir.path().join("authorized.pub"),
            _dir: dir,
        }
    }
}

fn base_ssh(port: u16) -> SshConnectOptions {
    SshConnectOptions {
        host: "127.0.0.1".to_string(),
        port: port as i64,
        username: USER.to_string(),
        password: SERVER_PW.to_string(),
        private_key: String::new(),
        passphrase: String::new(),
        timeout_ms: Some(10_000),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn password_auth_success_and_streams_and_exit_code() {
    let server = MockSshServer::start(&[]);
    let exec = RusshExecutor::new();
    let ssh = base_ssh(server.port);

    let res = exec
        .exec(&ssh, "emit-stdout-stderr-exit", 10_000)
        .await
        .expect("exec should succeed");
    assert_eq!(res.code, 7);
    assert_eq!(res.stdout, "OUT\n");
    assert_eq!(res.stderr, "ERR\n");

    let cat_res = exec
        .exec(&ssh, "printf hello", 10_000)
        .await
        .expect("printf exec should succeed");
    assert_eq!(cat_res.code, 0);
    assert!(cat_res.stdout.contains("serverAddr = \"1.2.3.4\""));
    assert!(cat_res.stderr.is_empty());

    exec.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn auth_failures_and_invalid_port_return_errors() {
    let server = MockSshServer::start(&[]);
    let exec = RusshExecutor::new();

    // Wrong password
    let mut bad_pw = base_ssh(server.port);
    bad_pw.password = "definitely-wrong-password".to_string();
    let err = exec
        .exec(&bad_pw, "true", 8_000)
        .await
        .expect_err("wrong password must fail");
    assert_eq!(err.status, 500);
    assert!(
        err.message.starts_with("SSH 连接失败："),
        "unexpected error message: {}",
        err.message
    );

    // Wrong username
    let mut bad_user = base_ssh(server.port);
    bad_user.username = "nobody".to_string();
    let err = exec
        .exec(&bad_user, "true", 8_000)
        .await
        .expect_err("wrong username must fail");
    assert!(err.message.starts_with("SSH 连接失败："), "{}", err.message);

    // No credentials at all
    let mut no_creds = base_ssh(server.port);
    no_creds.password = String::new();
    let err = exec
        .exec(&no_creds, "true", 8_000)
        .await
        .expect_err("missing credentials must fail");
    assert!(err.message.starts_with("SSH 连接失败："), "{}", err.message);

    // Invalid ports rejected immediately
    for bad_port in [65_536_i64, 70_000, 1_000_000] {
        let mut s = base_ssh(server.port);
        s.port = bad_port;
        let err = exec
            .exec(&s, "true", 8_000)
            .await
            .expect_err("invalid port must fail");
        assert_eq!(err.message, "SSH 连接失败：端口不合法");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn unreachable_closed_port_fails_fast() {
    let port = free_port(); // listener dropped -> closed port
    let exec = RusshExecutor::new();
    let ssh = base_ssh(port);

    let start = Instant::now();
    let err = exec
        .exec(&ssh, "true", 5_000)
        .await
        .expect_err("closed port must fail");
    let elapsed = start.elapsed();
    assert!(elapsed < Duration::from_secs(3), "took too long: {elapsed:?}");
    assert!(
        err.message.starts_with("SSH 连接失败："),
        "unexpected message: {}",
        err.message
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn private_key_auth_and_rejections() {
    let keys = TestKeys::generate();
    let pub_arg = keys.pub_key_path.to_string_lossy().to_string();
    let server = MockSshServer::start(&["--authorized-key", &pub_arg]);
    let exec = RusshExecutor::new();

    // PKCS#1 unencrypted RSA key
    let mut ssh = base_ssh(server.port);
    ssh.password = String::new();
    ssh.private_key = keys.pkcs1_pem.clone();
    let res = exec.exec(&ssh, "emit-stdout-stderr-exit", 10_000).await.unwrap();
    assert_eq!(res.code, 7);
    assert_eq!(res.stdout, "OUT\n");

    // PKCS#8 unencrypted RSA key (private key export only; server checks public key)
    // Note: server has `authorized.pub` from pkcs1 pair which is same modulus as pkcs8 export?
    // pkcs1_pem and pkcs8_pem were exported from the same KeyObject in gen script -> same key!
    let mut ssh_pkcs8 = ssh.clone();
    ssh_pkcs8.private_key = keys.pkcs8_pem.clone();
    let res = exec
        .exec(&ssh_pkcs8, "emit-stdout-stderr-exit", 10_000)
        .await
        .expect("pkcs8 private key auth should succeed");
    assert_eq!(res.code, 7);

    // Wrong private key -> rejected
    let mut wrong_key = base_ssh(server.port);
    wrong_key.password = String::new();
    wrong_key.private_key = keys.wrong_pkcs1_pem.clone();
    let err = exec
        .exec(&wrong_key, "true", 8_000)
        .await
        .expect_err("unauthorized private key must fail");
    assert!(err.message.starts_with("SSH 连接失败："), "{}", err.message);

    // Malformed private key string -> clean error (no panic)
    let mut garbage_key = base_ssh(server.port);
    garbage_key.password = String::new();
    garbage_key.private_key = "this is not a valid private key".to_string();
    let err = exec
        .exec(&garbage_key, "true", 8_000)
        .await
        .expect_err("malformed key must fail");
    assert!(err.message.starts_with("SSH 连接失败："), "{}", err.message);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn encrypted_private_key_passphrase_auth() {
    let keys = TestKeys::generate();
    let pub_arg = keys.pub_key_path.to_string_lossy().to_string();
    let server = MockSshServer::start(&["--authorized-key", &pub_arg]);
    let exec = RusshExecutor::new();

    let mut ssh = base_ssh(server.port);
    ssh.password = String::new();
    ssh.private_key = keys.enc_pkcs8_pem.clone();
    ssh.passphrase = KEY_PASSPHRASE.to_string();

    let res = exec
        .exec(&ssh, "emit-stdout-stderr-exit", 10_000)
        .await
        .expect("encrypted key with correct passphrase should auth");
    assert_eq!(res.code, 7);

    // Wrong passphrase -> Err with SSH 连接失败 prefix
    let mut wrong_pass = ssh.clone();
    wrong_pass.passphrase = "wrong-passphrase-123".to_string();
    let err = exec
        .exec(&wrong_pass, "true", 8_000)
        .await
        .expect_err("wrong passphrase must fail");
    assert!(err.message.starts_with("SSH 连接失败："), "{}", err.message);

    // Empty passphrase for encrypted key -> Err with SSH 连接失败 prefix
    let mut empty_pass = ssh.clone();
    empty_pass.passphrase = String::new();
    let err = exec
        .exec(&empty_pass, "true", 8_000)
        .await
        .expect_err("empty passphrase on encrypted key must fail");
    assert!(err.message.starts_with("SSH 连接失败："), "{}", err.message);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn hanging_command_times_out_exact_message_and_recovers() {
    let server = MockSshServer::start(&[]);
    let exec = RusshExecutor::new();
    let ssh = base_ssh(server.port);

    let start = Instant::now();
    let err = exec
        .exec(&ssh, "hang-forever", 600)
        .await
        .expect_err("hang-forever must time out");
    let elapsed = start.elapsed();

    assert_eq!(err.status, 500);
    assert_eq!(err.message, "SSH 命令执行超时（600ms）");
    assert!(
        elapsed < Duration::from_secs(3),
        "timeout took too long: {elapsed:?}"
    );
    assert!(
        elapsed >= Duration::from_millis(550),
        "timed out suspiciously early: {elapsed:?}"
    );

    // Executor remains usable afterwards with a fresh connection.
    let after = exec
        .exec(&ssh, "emit-stdout-stderr-exit", 8_000)
        .await
        .expect("subsequent exec after timeout works");
    assert_eq!(after.code, 7);

    // timeout_ms == 0 falls back to default 10000ms: fast command still succeeds.
    let fast = exec
        .exec(&ssh, "printf hello", 0)
        .await
        .expect("timeout_ms=0 default works");
    assert_eq!(fast.code, 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn remote_config_write_and_service_restart_end_to_end() {
    let server = MockSshServer::start(&[]);
    let exec = RusshExecutor::new();
    let ssh = base_ssh(server.port);

    let read_sudo = read_remote_config(&exec, &ssh, "/etc/frp/frpc.toml", true)
        .await
        .expect("read with sudo");
    assert!(read_sudo.contains("serverAddr = \"1.2.3.4\""));

    let read_plain = read_remote_config(&exec, &ssh, "/etc/frp/frpc.toml", false)
        .await
        .expect("read without sudo");
    assert_eq!(read_plain, read_sudo);

    let content = "serverAddr = \"10.20.30.40\"\nbindPort = 7000\nproxyName = \"测试'代理\"\n";
    let (ok, backup_path) = write_remote_config(&exec, &ssh, "/etc/frp/frpc.toml", content, true)
        .await
        .expect("write_remote_config via live SSH");
    assert!(ok);
    assert!(backup_path.starts_with("/etc/frp/frpc.toml.bak-"));

    let restarted = restart_remote_service(&exec, &ssh, "frpc.service", true)
        .await
        .expect("restart_remote_service via live SSH");
    assert!(restarted);

    let restarted_plain = restart_remote_service(&exec, &ssh, "frpc", false)
        .await
        .expect("restart_remote_service no sudo");
    assert!(restarted_plain);

    // exec_checked propagates stderr on non-zero exit
    let checked_err = exec_checked(&exec, &ssh, "emit-stdout-stderr-exit", 8_000)
        .await
        .expect_err("non-zero exit should fail exec_checked");
    assert_eq!(checked_err.message, "ERR");

    // Verify server-side received commands log.
    let logged = server.read_log();
    assert!(
        logged.iter().any(|l| l == "sudo -n cat -- '/etc/frp/frpc.toml'"),
        "missing sudo cat in log: {logged:?}"
    );
    assert!(
        logged.iter().any(|l| l == "cat -- '/etc/frp/frpc.toml'"),
        "missing cat in log: {logged:?}"
    );

    let expected_cp = format!("sudo -n cp -- '/etc/frp/frpc.toml' '{backup_path}'");
    assert!(logged.iter().any(|l| l == &expected_cp), "missing cp in log: {logged:?}");

    let echo_prefix = "echo '";
    let echo_sep = "' | base64 -d | sudo -n tee '/etc/frp/frpc.toml' >/dev/null";
    let matching_echo = logged
        .iter()
        .find(|l| l.starts_with(echo_prefix) && l.ends_with(echo_sep))
        .expect("missing base64 tee command in log");
    let b64 = &matching_echo[echo_prefix.len()..matching_echo.len() - echo_sep.len()];
    let decoded = base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
    assert_eq!(String::from_utf8(decoded).unwrap(), content);

    assert!(
        logged.iter().any(|l| l == "sudo -n systemctl restart frpc.service"),
        "missing sudo systemctl restart in log: {logged:?}"
    );
    assert!(
        logged.iter().any(|l| l == "systemctl restart frpc"),
        "missing systemctl restart in log: {logged:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_cp_failure_ignored_and_restart_failure_reported() {
    let server = MockSshServer::start(&["--fail-cp", "1", "--fail-restart", "1"]);
    let exec = RusshExecutor::new();
    let ssh = base_ssh(server.port);

    let content = "bindPort = 7000\n";
    let (ok, backup_path) = write_remote_config(&exec, &ssh, "/etc/frp/frps.toml", content, true)
        .await
        .expect("cp backup failure on server must not block write");
    assert!(ok);
    assert!(backup_path.starts_with("/etc/frp/frps.toml.bak-"));

    let err = restart_remote_service(&exec, &ssh, "frps.service", true)
        .await
        .expect_err("failing systemctl restart must return Err");
    assert_eq!(err.status, 500);
    assert!(err.message.contains("Failed to restart service"), "{}", err.message);

    let logged = server.read_log();
    assert!(logged.iter().any(|l| l.contains("cp -- '/etc/frp/frps.toml'")));
    assert!(logged.iter().any(|l| l.contains("tee '/etc/frp/frps.toml' >/dev/null")));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_exec_calls_on_shared_executor_are_isolated() {
    let server = MockSshServer::start(&[]);
    let exec = Arc::new(RusshExecutor::new());
    let ssh = base_ssh(server.port);

    let mut handles = Vec::new();
    for i in 0..8u32 {
        let exec_cloned = Arc::clone(&exec);
        let ssh_cloned = ssh.clone();
        handles.push(tokio::spawn(async move {
            let tag = format!("tag:payload-{i}");
            exec_cloned
                .exec(&ssh_cloned, &tag, 10_000)
                .await
                .expect("concurrent exec")
        }));
    }

    for (i, h) in handles.into_iter().enumerate() {
        let res = h.await.expect("join exec task");
        assert_eq!(res.code, 0);
        assert_eq!(res.stdout, format!("payload-{i}\n"));
    }
}
