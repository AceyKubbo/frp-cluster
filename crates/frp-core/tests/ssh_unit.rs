use async_trait::async_trait;
use base64::Engine as _;
use frp_core::error::{CoreError, CoreResult};
use frp_core::ssh::{
    assert_safe_config_path, assert_safe_service_name, default_ssh_executor, exec_checked,
    read_remote_config, restart_remote_service, shell_quote, write_remote_config, ExecResult,
    SshConnectOptions, SshExecutor,
};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

const PATH_ERR_MSG: &str = "配置文件路径不合法，必须为以 / 开头且不包含 .. 的安全绝对路径";
const SERVICE_ERR_MSG: &str = "系统服务名称不合法";

#[test]
fn assert_safe_config_path_accepts_valid_paths() {
    for path in [
        "/etc/frp/frpc.toml",
        "/etc/frp/frps-0.62.0.toml",
        "/opt/frp_1.2/config/proxy.conf",
        "/a",
        "/",
    ] {
        let got = assert_safe_config_path(path).expect(path);
        assert_eq!(got, path);
    }
}

#[test]
fn assert_safe_config_path_rejects_traversal_spaces_and_injection() {
    let bad_paths = [
        "",
        "etc/frp/frpc.toml",
        "frpc.toml",
        "../etc/frp/frpc.toml",
        "/etc/frp/../frpc.toml",
        "/etc/frp/../../etc/passwd",
        "..",
        "/etc/frp/..",
        "/etc/frp/my config.toml",
        "/etc/frp/frpc.toml ",
        " /etc/frp/frpc.toml",
        "/etc/frp/frpc.toml;id",
        "/etc/frp/frpc.toml|id",
        "/etc/frp/frpc.toml&id",
        "/etc/frp/$(id).toml",
        "/etc/frp/`id`.toml",
        "/etc/frp/frpc$(cat /etc/passwd).toml",
        "/etc/frp/frpc.toml\nid",
        "/etc/frp/frpc.toml\t",
        "/etc/frp/frpc'\"toml",
        "/etc/frp/frp\\c.toml",
    ];
    for path in bad_paths {
        let err = assert_safe_config_path(path).expect_err(path);
        assert_eq!(err.status, 400, "path: {path:?}");
        assert_eq!(err.message, PATH_ERR_MSG, "path: {path:?}");
    }
}

#[test]
fn assert_safe_service_name_accepts_and_rejects() {
    for name in ["frpc", "frps.service", "frpc@node1.service", "frp-client_01.service"] {
        assert_eq!(assert_safe_service_name(name).unwrap(), name);
    }

    let bad_names = [
        "",
        "frpc.service; id",
        "frpc;id",
        "frpc && id",
        "frpc|id",
        "$(id)",
        "`id`",
        "frpc service",
        "frpc\n",
        "frpc/service",
        "frpc@",
        "../frpc",
        "服务",
    ];
    for name in bad_names {
        let err = assert_safe_service_name(name).expect_err(name);
        assert_eq!(err.status, 400, "name: {name:?}");
        assert_eq!(err.message, SERVICE_ERR_MSG, "name: {name:?}");
    }
}

/// Minimal POSIX shell single-quoted string parser for round-trip verification
/// of strings composed of `'...'` segments and `\'` escapes.
fn parse_shell_single_quoted(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0usize;
    let mut out = String::new();
    while i < chars.len() {
        assert_eq!(chars[i], '\'', "expected opening quote at index {i}");
        i += 1;
        while i < chars.len() && chars[i] != '\'' {
            out.push(chars[i]);
            i += 1;
        }
        assert!(i < chars.len(), "unterminated single quote");
        i += 1;
        if i < chars.len() {
            assert_eq!(chars[i], '\\', "expected backslash escape after closing quote");
            i += 1;
            assert_eq!(chars[i], '\'', "expected escaped quote");
            out.push('\'');
            i += 1;
        }
    }
    out
}

#[test]
fn shell_quote_handles_quotes_and_roundtrips() {
    assert_eq!(shell_quote("a'b"), "'a'\\''b'");
    assert_eq!(shell_quote("abc"), "'abc'");
    assert_eq!(shell_quote(""), "''");
    assert_eq!(shell_quote("'"), "''\\'''");

    for raw in [
        "a'b",
        "simple",
        "",
        "'",
        "''",
        "a'b'c",
        "it's a 'quoted' value; $(id) `whoami` && echo \"$HOME\" \\ end",
        "  spaces  ",
        "中文'路径'测试",
    ] {
        let quoted = shell_quote(raw);
        assert_eq!(parse_shell_single_quoted(&quoted), raw, "round-trip for {raw:?}");
    }
}

#[derive(Clone, Default)]
struct MockSshExecutor {
    calls: Arc<Mutex<Vec<(String, u64)>>>,
    queued: Arc<Mutex<VecDeque<CoreResult<ExecResult>>>>,
    default_result: Arc<Mutex<CoreResult<ExecResult>>>,
}

impl MockSshExecutor {
    fn with_default(res: CoreResult<ExecResult>) -> Self {
        Self {
            calls: Arc::new(Mutex::new(Vec::new())),
            queued: Arc::new(Mutex::new(VecDeque::new())),
            default_result: Arc::new(Mutex::new(res)),
        }
    }

    fn push(&self, res: CoreResult<ExecResult>) {
        self.queued.lock().unwrap().push_back(res);
    }

    fn commands(&self) -> Vec<String> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .map(|(cmd, _)| cmd.clone())
            .collect()
    }

    fn timeouts(&self) -> Vec<u64> {
        self.calls.lock().unwrap().iter().map(|(_, t)| *t).collect()
    }
}

fn ok_out(stdout: &str) -> CoreResult<ExecResult> {
    Ok(ExecResult {
        code: 0,
        stdout: stdout.to_string(),
        stderr: String::new(),
    })
}

fn exit_fail(code: i32, stdout: &str, stderr: &str) -> CoreResult<ExecResult> {
    Ok(ExecResult {
        code,
        stdout: stdout.to_string(),
        stderr: stderr.to_string(),
    })
}

#[async_trait]
impl SshExecutor for MockSshExecutor {
    async fn exec(&self, _ssh: &SshConnectOptions, command: &str, timeout_ms: u64) -> CoreResult<ExecResult> {
        self.calls
            .lock()
            .unwrap()
            .push((command.to_string(), timeout_ms));
        if let Some(next) = self.queued.lock().unwrap().pop_front() {
            return next;
        }
        self.default_result.lock().unwrap().clone()
    }
}

fn base_ssh() -> SshConnectOptions {
    SshConnectOptions {
        host: "127.0.0.1".to_string(),
        port: 2222,
        username: "tester".to_string(),
        timeout_ms: Some(4321),
        ..Default::default()
    }
}

#[tokio::test]
async fn read_remote_config_commands_and_errors() {
    let mock = MockSshExecutor::with_default(ok_out("serverAddr = \"1.2.3.4\"\n"));
    let ssh = base_ssh();

    let got = read_remote_config(&mock, &ssh, "/etc/frp/frpc.toml", true)
        .await
        .unwrap();
    assert_eq!(got, "serverAddr = \"1.2.3.4\"\n");

    let got_no_sudo = read_remote_config(&mock, &ssh, "/opt/frp/my.toml", false)
        .await
        .unwrap();
    assert_eq!(got_no_sudo, got);

    assert_eq!(
        mock.commands(),
        vec![
            "sudo -n cat -- '/etc/frp/frpc.toml'".to_string(),
            "cat -- '/opt/frp/my.toml'".to_string(),
        ]
    );
    assert_eq!(mock.timeouts(), vec![4321, 4321]);

    // Default timeout fallback is 10000 when ssh.timeout_ms is None or <= 0.
    let mut ssh_no_timeout = base_ssh();
    ssh_no_timeout.timeout_ms = None;
    read_remote_config(&mock, &ssh_no_timeout, "/etc/frp/frpc.toml", false)
        .await
        .unwrap();
    assert_eq!(mock.timeouts().last().copied(), Some(10_000));

    // Non-zero exit code surfaces stderr via exec_checked.
    let fail_mock = MockSshExecutor::with_default(exit_fail(1, "", "cat: Permission denied\n"));
    let err = read_remote_config(&fail_mock, &ssh, "/etc/frp/frpc.toml", false)
        .await
        .expect_err("non-zero cat should fail");
    assert_eq!(err.status, 500);
    assert_eq!(err.message, "cat: Permission denied");

    // Invalid path rejected locally with status 400 and never executed.
    let clean_mock = MockSshExecutor::default();
    let err = read_remote_config(&clean_mock, &ssh, "/etc/frp/../passwd", true)
        .await
        .expect_err("unsafe path should fail");
    assert_eq!(err.status, 400);
    assert_eq!(err.message, PATH_ERR_MSG);
    assert!(clean_mock.commands().is_empty());
}

#[tokio::test]
async fn write_remote_config_sequence_and_cp_failure_tolerance() {
    let content = "serverAddr = \"9.8.7.6\"\nbindPort = 7000\n# 中文注释 ' quoted\n";
    let expected_b64 = base64::engine::general_purpose::STANDARD.encode(content.as_bytes());

    // Case 1: sudo=true, cp succeeds
    let mock = MockSshExecutor::with_default(ok_out(""));
    let (ok, backup_path) = write_remote_config(&mock, &base_ssh(), "/etc/frp/frpc.toml", content, true)
        .await
        .unwrap();
    assert!(ok);
    let suffix = backup_path
        .strip_prefix("/etc/frp/frpc.toml.bak-")
        .expect("backup path prefix");
    assert!(!suffix.is_empty() && suffix.chars().all(|c| c.is_ascii_digit()));

    let cmds = mock.commands();
    assert_eq!(cmds.len(), 2);
    assert_eq!(
        cmds[0],
        format!("sudo -n cp -- '/etc/frp/frpc.toml' '{backup_path}'")
    );
    assert_eq!(
        cmds[1],
        format!("echo '{expected_b64}' | base64 -d | sudo -n tee '/etc/frp/frpc.toml' >/dev/null")
    );

    // Decode base64 back from the recorded echo command.
    let prefix = "echo '";
    let sep = "' | base64 -d |";
    let rest = cmds[1].strip_prefix(prefix).unwrap();
    let b64_part = &rest[..rest.find(sep).unwrap()];
    let decoded = base64::engine::general_purpose::STANDARD.decode(b64_part).unwrap();
    assert_eq!(String::from_utf8(decoded).unwrap(), content);

    // Case 2: cp exits non-zero -> write STILL proceeds
    let cp_nonzero = MockSshExecutor::default();
    cp_nonzero.push(exit_fail(1, "", "cp: cannot stat: No such file or directory\n"));
    cp_nonzero.push(ok_out(""));
    let (ok2, backup2) = write_remote_config(&cp_nonzero, &base_ssh(), "/etc/frp/frpc.toml", content, false)
        .await
        .expect("cp non-zero must be ignored");
    assert!(ok2);
    assert!(backup2.starts_with("/etc/frp/frpc.toml.bak-"));
    assert_eq!(
        cp_nonzero.commands(),
        vec![
            format!("cp -- '/etc/frp/frpc.toml' '{backup2}'"),
            format!("echo '{expected_b64}' | base64 -d | tee '/etc/frp/frpc.toml' >/dev/null"),
        ]
    );

    // Case 3: cp returns Err(CoreError) -> write STILL proceeds
    let cp_err = MockSshExecutor::default();
    cp_err.push(Err(CoreError::internal("simulated transport error")));
    cp_err.push(ok_out(""));
    let (ok3, _) = write_remote_config(&cp_err, &base_ssh(), "/etc/frp/frpc.toml", content, true)
        .await
        .expect("cp Err must be ignored");
    assert!(ok3);
    assert_eq!(cp_err.commands().len(), 2);
    assert!(cp_err.commands()[0].starts_with("sudo -n cp -- "));
    assert!(cp_err.commands()[1].contains(" | base64 -d | sudo -n tee '/etc/frp/frpc.toml' >/dev/null"));

    // Case 4: tee fails -> write returns Err from exec_checked
    let tee_fail = MockSshExecutor::default();
    tee_fail.push(ok_out(""));
    tee_fail.push(exit_fail(1, "", "tee: Permission denied\n"));
    let err = write_remote_config(&tee_fail, &base_ssh(), "/etc/frp/frpc.toml", content, true)
        .await
        .expect_err("tee failure must fail write");
    assert_eq!(err.status, 500);
    assert_eq!(err.message, "tee: Permission denied");
    assert_eq!(tee_fail.commands().len(), 2);

    // Case 5: invalid config path rejected before any command
    let clean = MockSshExecutor::default();
    let err = write_remote_config(&clean, &base_ssh(), "relative.toml", content, false)
        .await
        .expect_err("relative path rejected");
    assert_eq!(err.status, 400);
    assert_eq!(err.message, PATH_ERR_MSG);
    assert!(clean.commands().is_empty());
}

#[tokio::test]
async fn restart_remote_service_commands_and_nonzero_exit() {
    let mock = MockSshExecutor::with_default(ok_out("restarted\n"));
    let ssh = base_ssh();

    assert!(restart_remote_service(&mock, &ssh, "frpc.service", true).await.unwrap());
    assert!(restart_remote_service(&mock, &ssh, "frps@edge", false).await.unwrap());
    assert_eq!(
        mock.commands(),
        vec![
            "sudo -n systemctl restart frpc.service".to_string(),
            "systemctl restart frps@edge".to_string(),
        ]
    );
    assert_eq!(mock.timeouts(), vec![4321, 4321]);

    // Non-zero exit with stderr -> message is trimmed stderr
    let m1 = MockSshExecutor::with_default(exit_fail(5, "out text", "  systemctl failed  \n"));
    let e1 = restart_remote_service(&m1, &ssh, "frpc", false)
        .await
        .expect_err("restart non-zero should Err");
    assert_eq!(e1.status, 500);
    assert_eq!(e1.message, "systemctl failed");

    // Non-zero exit with empty stderr -> falls back to stdout
    let m2 = MockSshExecutor::with_default(exit_fail(5, "  unit not found  \n", ""));
    let e2 = restart_remote_service(&m2, &ssh, "frpc", false)
        .await
        .expect_err("restart non-zero should Err");
    assert_eq!(e2.message, "unit not found");

    // Non-zero exit with empty stderr & stdout -> "退出码 <code>"
    let m3 = MockSshExecutor::with_default(exit_fail(42, "", ""));
    let e3 = restart_remote_service(&m3, &ssh, "frpc", false)
        .await
        .expect_err("restart non-zero should Err");
    assert_eq!(e3.message, "退出码 42");

    // Executor Err propagates
    let m4 = MockSshExecutor::with_default(Err(CoreError::internal("SSH 连接失败：认证失败")));
    let e4 = restart_remote_service(&m4, &ssh, "frpc", true)
        .await
        .expect_err("executor Err propagates");
    assert_eq!(e4.message, "SSH 连接失败：认证失败");

    // Unsafe service names rejected before executing
    let clean = MockSshExecutor::default();
    for bad in ["frpc; rm -rf /", "$(reboot)", "frpc name", "../frpc"] {
        let err = restart_remote_service(&clean, &ssh, bad, true)
            .await
            .expect_err(bad);
        assert_eq!(err.status, 400);
        assert_eq!(err.message, SERVICE_ERR_MSG);
    }
    assert!(clean.commands().is_empty());
}

#[tokio::test]
async fn exec_checked_timeout_options_and_default_executor_factory() {
    let ssh = base_ssh();
    let m = MockSshExecutor::with_default(ok_out("hello\n"));
    assert_eq!(
        exec_checked(&m, &ssh, "printf hello", 777).await.unwrap(),
        "hello\n"
    );
    assert_eq!(m.timeouts(), vec![777]);

    assert_eq!(ssh.effective_timeout_ms(10000), 4321);
    let mut s2 = base_ssh();
    s2.timeout_ms = Some(0);
    assert_eq!(s2.effective_timeout_ms(10000), 10000);
    s2.timeout_ms = Some(-5);
    assert_eq!(s2.effective_timeout_ms(5555), 5555);
    s2.timeout_ms = None;
    assert_eq!(s2.effective_timeout_ms(3333), 3333);

    // Factory returns the real RusshExecutor (rejects invalid port before connecting,
    // rather than returning the old placeholder "尚未接入" message).
    let exec = default_ssh_executor();
    let bad_port = SshConnectOptions {
        host: "127.0.0.1".to_string(),
        port: 70000,
        username: "tester".to_string(),
        ..Default::default()
    };
    let err = exec.exec(&bad_port, "true", 1000).await.expect_err("port 70000 invalid");
    assert_eq!(err.status, 500);
    assert_eq!(err.message, "SSH 连接失败：端口不合法");
}
