use frp_core::api::ApiRequest;
use frp_core::db::rows::{get_node_state_row, row_to_conn_input, upsert_node_state};
use frp_core::db::{all_sql, get_one, run_sql, NodeConnInput};
use frp_core::deploy::{
    build_deploy_config_toml, build_deploy_plan, build_ssh_deploy_detect_command,
    build_ssh_deploy_install_command, execute_ssh_deploy, resolve_ssh_deploy_params, routes,
    DeployRunOptions, ResolvedSshDeployParams,
};
use frp_core::error::{CoreError, CoreResult};
use frp_core::frp::toml::{parse_toml, toml_to_json};
use frp_core::jsutil::str_or_empty;
use frp_core::runtime::{CoreRuntimeConfig, NodeProbeTrigger, RuntimeCore};
use frp_core::security::decrypt_secret;
use frp_core::ssh::{ExecResult, SshConnectOptions, SshExecutor};
use frp_core::upgrade::{
    assert_safe_unix_binary_path, build_upgrade_detect_command, build_upgrade_download_url,
    build_upgrade_install_command, extract_binary_from_exec_start, frp_arch_from_machine,
    normalize_frp_version, resolve_upgrade_params, upgrade_node_service, validate_upgrade_download_base,
    UpgradeRunOptions, DEFAULT_UPGRADE_DOWNLOAD_BASE, UPGRADE_EXEC_TIMEOUT_MS,
};
use serde_json::{json, Map, Value};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

// ---------------------------------------------------------------------------
// Golden vectors
// ---------------------------------------------------------------------------

fn vectors() -> Value {
    let raw = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/deploy_upgrade_vectors.json"));
    serde_json::from_str(raw).expect("valid vectors json")
}

fn assert_core_result(label: &str, expected: &Value, got: CoreResult<Value>) {
    if expected["ok"].as_bool().unwrap_or(false) {
        let want = &expected["value"];
        match got {
            Ok(v) => assert_eq!(&v, want, "vector {label} value mismatch"),
            Err(e) => panic!("vector {label} expected Ok({want}), got Err({})", e.message),
        }
    } else {
        let want_err = expected["error"].as_str().unwrap_or("");
        match got {
            Ok(v) => panic!("vector {label} expected Err({want_err}), got Ok({v})"),
            Err(e) => assert_eq!(e.message, want_err, "vector {label} error mismatch"),
        }
    }
}

fn assert_string_result(label: &str, expected: &Value, got: CoreResult<String>) {
    assert_core_result(label, expected, got.map(Value::String));
}

fn toml_semantic(text: &str) -> Value {
    let parsed = parse_toml(text).expect("valid TOML");
    toml_to_json(&parsed)
}

#[test]
fn golden_vectors_upgrade_pure_functions() {
    let v = vectors();
    assert_eq!(DEFAULT_UPGRADE_DOWNLOAD_BASE, v["constants"]["DEFAULT_UPGRADE_DOWNLOAD_BASE"].as_str().unwrap());
    assert_eq!(UPGRADE_EXEC_TIMEOUT_MS, 115_000);

    for (i, c) in v["normalizeFrpVersion"].as_array().unwrap().iter().enumerate() {
        let label = format!("normalizeFrpVersion[{i}] input={:?}", c["input"]);
        assert_string_result(&label, &c["result"], normalize_frp_version(&c["input"]));
    }
    for (i, c) in v["frpArchFromMachine"].as_array().unwrap().iter().enumerate() {
        let input = c["input"].as_str().unwrap();
        assert_string_result(&format!("frpArchFromMachine[{i}] {input:?}"), &c["result"], frp_arch_from_machine(input));
    }
    for (i, c) in v["extractBinaryFromExecStart"].as_array().unwrap().iter().enumerate() {
        let line = str_or_empty(c["input"].get("line"));
        let kind = c["input"]["kind"].as_str().unwrap();
        let got = extract_binary_from_exec_start(&line, kind);
        assert_eq!(Value::String(got), c["result"], "extractBinaryFromExecStart[{i}] {c}");
    }
    for (i, c) in v["validateUpgradeDownloadBase"].as_array().unwrap().iter().enumerate() {
        assert_string_result(
            &format!("validateUpgradeDownloadBase[{i}]"),
            &c["result"],
            validate_upgrade_download_base(&c["input"]),
        );
    }
    for (i, c) in v["buildUpgradeDownloadUrl"].as_array().unwrap().iter().enumerate() {
        let tmpl = c["input"]["template"].as_str().unwrap_or("");
        assert_string_result(
            &format!("buildUpgradeDownloadUrl[{i}] {tmpl}"),
            &c["result"],
            build_upgrade_download_url(tmpl, &c["input"]["ctx"]),
        );
    }
    for (i, c) in v["assertSafeUnixBinaryPath"].as_array().unwrap().iter().enumerate() {
        let p = c["input"]["filePath"].as_str().unwrap_or("");
        let kind = c["input"]["kind"].as_str();
        assert_string_result(
            &format!("assertSafeUnixBinaryPath[{i}] {p}"),
            &c["result"],
            assert_safe_unix_binary_path(p, kind),
        );
    }
    for (i, c) in v["resolveUpgradeParams"].as_array().unwrap().iter().enumerate() {
        let res = resolve_upgrade_params(&c["input"]["params"], &c["input"]["node"])
            .map(|r| serde_json::to_value(r).unwrap());
        assert_core_result(&format!("resolveUpgradeParams[{i}]"), &c["result"], res);
    }
    for (i, c) in v["buildUpgradeInstallCommand"].as_array().unwrap().iter().enumerate() {
        assert_string_result(
            &format!("buildUpgradeInstallCommand[{i}]"),
            &c["result"],
            build_upgrade_install_command(&c["input"]),
        );
    }
    for (i, c) in v["buildUpgradeDetectCommand"].as_array().unwrap().iter().enumerate() {
        let kind = c["input"]["kind"].as_str().unwrap();
        let svc = c["input"]["serviceName"].as_str().unwrap_or("");
        let sudo = c["input"]["useSudo"].as_bool().unwrap_or(false);
        assert_string_result(
            &format!("buildUpgradeDetectCommand[{i}]"),
            &c["result"],
            build_upgrade_detect_command(kind, svc, sudo),
        );
    }
}

#[test]
fn golden_vectors_deploy_pure_functions() {
    let v = vectors();
    assert_eq!(DEFAULT_UPGRADE_DOWNLOAD_BASE, "https://github.com/fatedier/frp/releases/download/v{{version}}");

    for (i, c) in v["resolveSshDeployParams"].as_array().unwrap().iter().enumerate() {
        let label = format!("resolveSshDeployParams[{}] input={}", c["index"], c["input"]);
        let got = resolve_ssh_deploy_params(&c["input"]);
        if !c["result"]["ok"].as_bool().unwrap() {
            let want_err = c["result"]["error"].as_str().unwrap_or("");
            match got {
                Err(e) => assert_eq!(e.message, want_err, "{label} error mismatch"),
                Ok(r) => panic!("{label} expected Err({want_err}), got Ok({:?})", r.name),
            }
            continue;
        }
        let r = got.unwrap_or_else(|e| panic!("{label} expected Ok, got Err({})", e.message));
        let want = c["result"]["value"].as_object().unwrap();
        let dynamic = c["dynamicPassword"].as_bool().unwrap_or(false);

        assert_eq!(
            mask_toml_pw(toml_semantic(&r.config_toml), dynamic),
            mask_toml_pw(toml_semantic(want["configToml"].as_str().unwrap()), dynamic),
            "{label} configToml semantic mismatch"
        );
        if dynamic {
            assert_eq!(r.web_server_password.len(), 16, "{label} random password length");
            assert!(r.web_server_password_generated);
        }

        let mut got_v = serde_json::to_value(&r).unwrap();
        let mut want_v = want.clone();
        got_v.as_object_mut().unwrap().remove("configToml");
        want_v.remove("configToml");
        if dynamic {
            got_v.as_object_mut().unwrap().insert("webServerPassword".into(), json!("<DYN>"));
            want_v.insert("webServerPassword".into(), json!("<DYN>"));
        }
        assert_eq!(Value::Object(want_v), got_v, "{label} resolved params mismatch");
    }

    for (i, c) in v["buildDeployConfigToml"].as_array().unwrap().iter().enumerate() {
        let got = build_deploy_config_toml(&c["input"]);
        if c["result"]["ok"].as_bool().unwrap() {
            let s = got.unwrap_or_else(|e| panic!("buildDeployConfigToml[{i}] err {}", e.message));
            assert_eq!(toml_semantic(&s), toml_semantic(c["result"]["value"].as_str().unwrap()));
        } else {
            assert!(got.is_err());
        }
    }

    for (i, c) in v["buildDeployPlan"].as_array().unwrap().iter().enumerate() {
        let p: ResolvedSshDeployParams = serde_json::from_value(c["resolvedInput"].clone()).expect("deserialize resolved");
        let plan = build_deploy_plan(&p).expect("build plan");
        assert!(c["result"]["ok"].as_bool().unwrap());
        let want = c["result"]["value"].as_object().unwrap();
        assert_eq!(
            toml_semantic(plan["configToml"].as_str().unwrap()),
            toml_semantic(want["configToml"].as_str().unwrap()),
            "buildDeployPlan[{i}] configToml mismatch"
        );
        let mut got_m = plan.as_object().unwrap().clone();
        got_m.remove("configToml");
        let mut want_m = want.clone();
        want_m.remove("configToml");
        assert_eq!(Value::Object(want_m), Value::Object(got_m), "buildDeployPlan[{i}] mismatch");
    }

    assert_eq!(
        Value::String(build_ssh_deploy_detect_command()),
        v["buildSshDeployDetectCommand"]["result"]
    );

    for (i, c) in v["buildSshDeployInstallCommand"].as_array().unwrap().iter().enumerate() {
        assert_string_result(
            &format!("buildSshDeployInstallCommand[{i}]"),
            &c["result"],
            build_ssh_deploy_install_command(&c["input"]),
        );
    }
}

fn mask_toml_pw(v: &Value, mask: bool) -> Value {
    let mut out = v.clone();
    if mask {
        if let Some(ws) = out.get_mut("webServer").and_then(Value::as_object_mut) {
            ws.insert("password".into(), json!("<DYN>"));
        }
    }
    out
}

const TEST_SSH_SECRET: &str = "SshSecretPass123!";
const TEST_WEB_SECRET: &str = "WebSecretPass123!";
const TEST_TOKEN_SECRET: &str = "TokenSecret123!";
const TEST_SSH_WRONG: &str = "WrongSecret999!";

#[test]
fn pure_unit_checks_from_server_tests() {
    assert_eq!(normalize_frp_version(&json!("v0.62.0")).unwrap(), "0.62.0");
    assert!(normalize_frp_version(&json!("latest")).is_err());
    assert!(normalize_frp_version(&json!("0.62; rm -rf /")).is_err());
    assert_eq!(frp_arch_from_machine("x86_64").unwrap(), "amd64");
    assert_eq!(frp_arch_from_machine("aarch64").unwrap(), "arm64");
    assert_eq!(frp_arch_from_machine("armv7l").unwrap(), "arm");
    assert!(frp_arch_from_machine("mips64").is_err());
    assert_eq!(extract_binary_from_exec_start("/usr/local/bin/frpc -c /etc/frp/frpc.toml", "frpc"), "/usr/local/bin/frpc");
    assert_eq!(extract_binary_from_exec_start("-@/opt/frp/frps -c /etc/frp/frps.toml", "frps"), "/opt/frp/frps");
    assert_eq!(extract_binary_from_exec_start("/bin/sh -c frpc", "frpc"), "");
    assert_eq!(extract_binary_from_exec_start("/usr/local/bin/frpc", "frps"), "");
    assert!(routes().iter().any(|(m, p, _)| *m == "POST" && *p == "/nodes/deploy/plan"));
    assert!(routes().iter().any(|(m, p, _)| *m == "POST" && *p == "/nodes/deploy"));
    assert_eq!(routes().len(), 2);
}

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

type SshHandler = dyn Fn(&SshConnectOptions, &str, u64, &MockState) -> CoreResult<ExecResult> + Send + Sync;

#[derive(Default)]
struct MockState {
    pub remote_version: String,
    pub rollback_count: usize,
    pub fail_detect_with: Option<String>,
    pub hang_install: bool,
    pub responses: VecDeque<CoreResult<ExecResult>>,
}

struct MockSshExecutor {
    calls: Mutex<Vec<(SshConnectOptions, String, u64)>>,
    state: Mutex<MockState>,
    handler: Arc<SshHandler>,
}

impl MockSshExecutor {
    fn with_handler<F>(f: F) -> Arc<Self>
    where
        F: Fn(&SshConnectOptions, &str, u64, &MockState) -> CoreResult<ExecResult> + Send + Sync + 'static,
    {
        Arc::new(Self {
            calls: Mutex::new(Vec::new()),
            state: Mutex::new(MockState {
                remote_version: "0.61.0".to_string(),
                ..Default::default()
            }),
            handler: Arc::new(f),
        })
    }

    fn ok(stdout: &str) -> ExecResult {
        ExecResult { code: 0, stdout: stdout.to_string(), stderr: String::new() }
    }

    fn commands(&self) -> Vec<String> {
        self.calls.lock().unwrap().iter().map(|(_, c, _)| c.clone()).collect()
    }
}

#[async_trait::async_trait]
impl SshExecutor for MockSshExecutor {
    async fn exec(&self, ssh: &SshConnectOptions, command: &str, timeout_ms: u64) -> CoreResult<ExecResult> {
        self.calls.lock().unwrap().push((ssh.clone(), command.to_string(), timeout_ms));
        // Pop scripted responses first if any; also check hang/timeout flags.
        let maybe_queued = {
            let mut st = self.state.lock().unwrap();
            st.responses.pop_front()
        };
        if let Some(r) = maybe_queued {
            return r;
        }
        let state_guard = self.state.lock().unwrap();
        if state_guard.hang_install && command.contains("FRP_STEP=stage") {
            drop(state_guard);
            tokio::time::sleep(Duration::from_secs(30)).await;
            return Ok(Self::ok("unreachable"));
        }
        (self.handler)(ssh, command, timeout_ms, &state_guard)
    }
}

struct MockProbeTrigger {
    responses: Mutex<VecDeque<CoreResult<Value>>>,
    default_response: Mutex<CoreResult<Value>>,
    calls: Mutex<Vec<(String, bool)>>,
}

impl MockProbeTrigger {
    fn ok(latency_ms: i64) -> Arc<Self> {
        Arc::new(Self {
            responses: Mutex::new(VecDeque::new()),
            default_response: Mutex::new(Ok(json!({
                "ok": true,
                "message": "探测成功",
                "node": { "latencyMs": latency_ms },
            }))),
            calls: Mutex::new(Vec::new()),
        })
    }

    fn failing(message: &str) -> Arc<Self> {
        Arc::new(Self {
            responses: Mutex::new(VecDeque::new()),
            default_response: Mutex::new(Ok(json!({
                "ok": false,
                "message": message,
                "node": null,
            }))),
            calls: Mutex::new(Vec::new()),
        })
    }
}

#[async_trait::async_trait]
impl NodeProbeTrigger for MockProbeTrigger {
    async fn test_connection(&self, _conn: &NodeConnInput) -> CoreResult<Value> {
        Ok(json!({ "ok": true }))
    }

    async fn refresh_node(&self, node_id: &str, broadcast: bool) -> CoreResult<Value> {
        self.calls.lock().unwrap().push((node_id.to_string(), broadcast));
        if let Some(r) = self.responses.lock().unwrap().pop_front() {
            return r;
        }
        self.default_response.lock().unwrap().clone()
    }

    async fn refresh_all(&self, _concurrency: usize) -> CoreResult<Value> {
        Ok(json!({ "ok": 0 }))
    }
}

fn base_deploy_params_json(kind: &str, ssh_host: &str) -> Value {
    json!({
        "kind": kind,
        "sshHost": ssh_host,
        "sshPort": 22,
        "sshUser": "root",
        "sshAuthType": "password",
        "sshPassword": TEST_SSH_SECRET,
        "useSudo": true,
        "version": "0.62.0",
        "webServerAddr": "127.0.0.1",
        "webServerPassword": TEST_WEB_SECRET,
        "authToken": TEST_TOKEN_SECRET,
    })
}

fn ok_detect_stdout(os: &str, arch: &str, systemd: &str, exec: &str, bin: &str) -> String {
    let mut s = format!("FRP_OS={os}\nFRP_ARCH={arch}\n");
    if !systemd.is_empty() {
        s.push_str(&format!("FRP_SYSTEMD={systemd}\n"));
    }
    if !exec.is_empty() {
        s.push_str(&format!("FRP_EXEC={exec}\n"));
    }
    if !bin.is_empty() {
        s.push_str(&format!("FRP_BIN={bin}\n"));
    }
    s
}

// ---------------------------------------------------------------------------
// execute_ssh_deploy tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn execute_ssh_deploy_success_and_auto_arch() {
    let ssh_mock = MockSshExecutor::with_handler(|_ssh, cmd, timeout, _st| {
        if cmd.contains("FRP_SYSTEMD") && cmd.lines().count() <= 4 {
            assert_eq!(timeout, 15_000);
            Ok(MockSshExecutor::ok(&ok_detect_stdout("Linux", "aarch64", "1", "", "")))
        } else {
            assert_eq!(timeout, 180_000);
            assert!(cmd.contains("frp_0.62.0_linux_arm64.tar.gz"));
            assert!(cmd.contains("BIN='/usr/local/bin/frps'"));
            Ok(MockSshExecutor::ok("FRP_STEP=done\nFRP_BINARY_VERSION=0.62.0\nFRP_DONE=1\n"))
        }
    });
    let params = resolve_ssh_deploy_params(&base_deploy_params_json("frps", "203.0.113.10")).unwrap();
    let ssh = SshConnectOptions {
        host: params.ssh_host.clone(),
        port: 22,
        username: params.ssh_user.clone(),
        password: params.ssh_password.clone(),
        private_key: String::new(),
        passphrase: String::new(),
        timeout_ms: None,
    };
    let outcome = execute_ssh_deploy(&params, &ssh, ssh_mock.as_ref(), DeployRunOptions::default()).await;
    assert!(outcome.ok, "{}", outcome.message);
    assert_eq!(outcome.message, "frps v0.62.0 已部署并启动");
    assert_eq!(outcome.arch.as_deref(), Some("arm64"));
    assert_eq!(outcome.os.as_deref(), Some("Linux"));
    assert_eq!(outcome.machine.as_deref(), Some("aarch64"));
    assert_eq!(
        outcome.download_url.as_deref(),
        Some("https://github.com/fatedier/frp/releases/download/v0.62.0/frp_0.62.0_linux_arm64.tar.gz")
    );
    let ids: Vec<&str> = outcome.steps.iter().map(|s| s.id.as_str()).collect();
    assert_eq!(ids, ["detect", "download", "extract", "verify", "binary", "config", "systemd", "start"]);
    assert!(outcome.steps.iter().all(|s| s.status == "ok"));
    assert_eq!(outcome.steps[0].message, "Linux / aarch64（arm64），systemd 可用");
    assert!(outcome.output.is_none());
    assert_eq!(ssh_mock.commands().len(), 2);
}

#[tokio::test]
async fn execute_ssh_deploy_detect_failures() {
    // SSH error on detect
    let m = MockSshExecutor::with_handler(|_, _, _, _| Err(CoreError::internal("SSH 连接失败：Auth failed")));
    let params = resolve_ssh_deploy_params(&base_deploy_params_json("frps", "1.2.3.4")).unwrap();
    let out = execute_ssh_deploy(&params, &SshConnectOptions::default(), m.as_ref(), DeployRunOptions::default()).await;
    assert!(!out.ok);
    assert_eq!(out.message, "SSH 环境检测失败：SSH 连接失败：Auth failed");
    assert_eq!(out.steps.len(), 1);
    assert_eq!(out.steps[0].id, "detect");
    assert_eq!(out.steps[0].status, "failed");
    assert_eq!(serde_json::to_value(&out).unwrap().get("arch"), None);

    // Non-Linux
    let m = MockSshExecutor::with_handler(|_, _, _, _| Ok(MockSshExecutor::ok("FRP_OS=Darwin\nFRP_ARCH=x86_64\nFRP_SYSTEMD=1\n")));
    let out = execute_ssh_deploy(&params, &SshConnectOptions::default(), m.as_ref(), DeployRunOptions::default()).await;
    assert!(!out.ok);
    assert_eq!(out.message, "仅支持 Linux 主机 SSH 部署，当前系统：Darwin");
    assert_eq!(out.steps[0].message, "仅支持 Linux 主机 SSH 部署，当前系统：Darwin");

    // Missing systemd
    let m = MockSshExecutor::with_handler(|_, _, _, _| Ok(MockSshExecutor::ok("FRP_OS=Linux\nFRP_ARCH=x86_64\nFRP_SYSTEMD=0\n")));
    let out = execute_ssh_deploy(&params, &SshConnectOptions::default(), m.as_ref(), DeployRunOptions::default()).await;
    assert!(!out.ok);
    assert_eq!(out.message, "远端主机缺少 systemd（systemctl），当前仅支持 systemd 管理的 Linux 主机");

    // Unknown machine arch when params.arch empty; explicit params.arch overrides.
    let m = MockSshExecutor::with_handler(|_, cmd, _, _| {
        if cmd.lines().count() <= 4 {
            Ok(MockSshExecutor::ok("FRP_OS=Linux\nFRP_ARCH=mips64\nFRP_SYSTEMD=1\n"))
        } else {
            Ok(MockSshExecutor::ok("FRP_BINARY_VERSION=0.62.0\nFRP_DONE=1\n"))
        }
    });
    let out = execute_ssh_deploy(&params, &SshConnectOptions::default(), m.as_ref(), DeployRunOptions::default()).await;
    assert!(!out.ok);
    assert_eq!(out.message, "不支持的 CPU 架构：mips64（无法匹配 frp 官方发布包）");
    assert_eq!(m.commands().len(), 1);

    let mut explicit_arch = base_deploy_params_json("frps", "1.2.3.4");
    explicit_arch["arch"] = json!("arm64");
    let p2 = resolve_ssh_deploy_params(&explicit_arch).unwrap();
    let out2 = execute_ssh_deploy(&p2, &SshConnectOptions::default(), m.as_ref(), DeployRunOptions::default()).await;
    assert!(out2.ok, "{}", out2.message);
    assert_eq!(out2.arch.as_deref(), Some("arm64"));
}

#[tokio::test]
async fn execute_ssh_deploy_install_failure_steps_and_markers() {
    let m = MockSshExecutor::with_handler(|_, cmd, _, _| {
        if cmd.lines().count() <= 4 {
            Ok(MockSshExecutor::ok(&ok_detect_stdout("Linux", "x86_64", "1", "", "")))
        } else {
            Ok(ExecResult {
                code: 32,
                stdout: "FRP_STEP=config\nFRP_BINARY_VERSION=0.62.0\nFRP_BACKUP=/usr/local/bin/frps.bak-20260101000000\n".into(),
                stderr: "some warning\nFRP_ERROR=写入配置文件失败：/etc/frp/frps.toml（请检查权限或开启 sudo）\n".into(),
            })
        }
    });
    let params = resolve_ssh_deploy_params(&base_deploy_params_json("frps", "1.2.3.4")).unwrap();
    let out = execute_ssh_deploy(&params, &SshConnectOptions::default(), m.as_ref(), DeployRunOptions::default()).await;
    assert!(!out.ok);
    assert_eq!(out.message, "远程部署失败：写入配置文件失败：/etc/frp/frps.toml（请检查权限或开启 sudo）");
    assert_eq!(out.steps.len(), 7);
    assert_eq!(out.steps[0].status, "ok");
    assert_eq!(out.steps[3].status, "ok");
    assert_eq!(out.steps[3].message, "已安装到 /usr/local/bin/frps（旧版本备份：/usr/local/bin/frps.bak-20260101000000）");
    assert_eq!(out.steps[4].id, "config");
    assert_eq!(out.steps[4].status, "failed");
    assert_eq!(out.steps[5].status, "skipped");
    assert_eq!(out.steps[5].message, "前序步骤失败，已跳过");
    assert_eq!(out.steps[6].status, "skipped");
    let ov = out.output.as_ref().unwrap();
    assert_eq!(ov["code"], 32);
    assert!(ov["stderr"].as_str().unwrap().contains("FRP_ERROR="));

    // Exec interruption error -> output omitted, download failed + 6 skipped
    let m2 = MockSshExecutor::with_handler(|_, cmd, _, _| {
        if cmd.lines().count() <= 4 {
            Ok(MockSshExecutor::ok(&ok_detect_stdout("Linux", "x86_64", "1", "", "")))
        } else {
            Err(CoreError::internal("SSH 命令执行超时（180000ms）"))
        }
    });
    let out2 = execute_ssh_deploy(&params, &SshConnectOptions::default(), m2.as_ref(), DeployRunOptions::default()).await;
    assert!(!out2.ok);
    assert_eq!(out2.message, "远程部署执行中断：SSH 命令执行超时（180000ms）");
    assert_eq!(out2.steps.len(), 7);
    assert_eq!(out2.steps[0].status, "failed");
    assert!(out2.steps[1..].iter().all(|s| s.status == "skipped"));
    assert!(out2.output.is_none());
}

// ---------------------------------------------------------------------------
// upgrade_node_service tests
// ---------------------------------------------------------------------------

async fn make_core_and_db(tmp: &tempfile::TempDir) -> Arc<RuntimeCore> {
    let cfg = CoreRuntimeConfig {
        admin_user: "admin".to_string(),
        admin_password: "AdminSecret123!".to_string(),
        seed_demo: false,
        start_monitor: false,
        expose_internal_errors: true,
    };
    RuntimeCore::open(tmp.path().join("frpmesh.db"), tmp.path(), cfg).await.unwrap()
}

fn sample_conn(kind: &str) -> NodeConnInput {
    NodeConnInput {
        id: format!("node-{kind}-1"),
        kind: kind.to_string(),
        name: format!("test-{kind}"),
        endpoint: format!("http://203.0.113.55:{}", if kind == "frps" { 7500 } else { 7400 }),
        ssh_enabled: true,
        ssh_host: "203.0.113.55".to_string(),
        ssh_port: 22,
        ssh_user: "root".to_string(),
        ssh_password: "ssh-login-secret-1".to_string(),
        use_sudo: true,
        service_name: kind.to_string(),
        ..Default::default()
    }
}

async fn seed_node_row(core: &RuntimeCore, conn: &NodeConnInput, status: &str, version: &str) {
    let c = conn.clone();
    let st = status.to_string();
    let ver = version.to_string();
    core.db
        .run(move |db| {
            run_sql(
                db,
                "INSERT INTO nodes (id, cluster_id, kind, name, endpoint, ssh_enabled, ssh_host, ssh_port, ssh_user, ssh_auth_type, service_name, use_sudo, created_at, updated_at)
                 VALUES (?1, 'default-pool', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
                &[
                    json!(c.id), json!(c.kind), json!(c.name), json!(c.endpoint), json!(if c.ssh_enabled { 1 } else { 0 }),
                    json!(c.ssh_host), json!(c.ssh_port), json!(c.ssh_user), json!(c.ssh_auth_type), json!(c.service_name),
                    json!(if c.use_sudo { 1 } else { 0 }),
                ],
            )?;
            upsert_node_state(db, &c.id, &json!({ "status": st, "version": ver }))?;
            Ok(())
        })
        .await
        .unwrap();
}

#[tokio::test]
async fn upgrade_node_service_success_order_and_db_update() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core_and_db(&tmp).await;
    let conn = sample_conn("frps");
    seed_node_row(&core, &conn, "online", "0.61.0").await;

    let mock = MockSshExecutor::with_handler(|ssh, cmd, timeout, st| {
        if cmd.contains("systemctl cat") {
            assert_eq!(ssh.timeout_ms, Some(15_000));
            assert_eq!(timeout, 15_000);
            Ok(MockSshExecutor::ok(&ok_detect_stdout(
                "Linux",
                "x86_64",
                "1",
                "/opt/custom/frps -c /etc/frp/frps.toml",
                "/usr/bin/frps",
            )))
        } else {
            assert_eq!(ssh.timeout_ms, Some(UPGRADE_EXEC_TIMEOUT_MS as i64));
            assert_eq!(timeout, UPGRADE_EXEC_TIMEOUT_MS);
            assert!(cmd.contains("BIN='/opt/custom/frps'"), "should prefer FRP_EXEC path, script={cmd}");
            assert!(cmd.contains("frp_0.63.0_linux_amd64.tar.gz"));
            assert!(cmd.contains("systemctl restart 'frps'"));
            Ok(MockSshExecutor::ok(&format!(
                "FRP_NEW_VERSION={}\nFRP_OLD_VERSION={}\nFRP_BACKUP=/opt/custom/frps.bak-20261224120000\nFRP_AFTER_VERSION={}\nFRP_STEP=done\nFRP_DONE=1\n",
                "0.63.0", st.remote_version, "0.63.0"
            )))
        }
    });

    let res = upgrade_node_service(&core.db, &conn, &json!({ "version": "v0.63.0" }), mock.as_ref(), UpgradeRunOptions::default()).await;
    assert!(res.ok, "{}", res.message);
    assert_eq!(res.message, "frps 已升级到 0.63.0（原版本 0.61.0） 并已重启服务");
    let out = res.output.unwrap();
    assert_eq!(out["kind"], "frps");
    assert_eq!(out["version"], "0.63.0");
    assert_eq!(out["previousVersion"], "0.61.0");
    assert_eq!(out["detectedVersion"], "0.63.0");
    assert_eq!(out["arch"], "amd64");
    assert_eq!(out["binaryPath"], "/opt/custom/frps");
    assert_eq!(out["backupPath"], "/opt/custom/frps.bak-20261224120000");
    assert_eq!(out["restarted"], true);
    assert_eq!(out["useSudo"], true);

    assert_eq!(mock.commands().len(), 2, "detect then install");
    let cmds = mock.commands();
    assert!(cmds[0].contains("FRP_EXEC="));
    assert!(cmds[1].contains("FRP_STEP=stage"));

    let cid = conn.id.clone();
    let st = core.db.run(move |db| get_node_state_row(db, &cid)).await.unwrap().unwrap();
    assert_eq!(st["version"].as_str().unwrap(), "0.63.0");
    assert_eq!(st["status"].as_str().unwrap(), "online");

    // restart=false -> message omits restart suffix and script uses 0 flag
    let mock2 = MockSshExecutor::with_handler(|_, cmd, _, st| {
        if cmd.contains("systemctl cat") {
            Ok(MockSshExecutor::ok(&ok_detect_stdout("Linux", "arm64", "1", "/usr/local/bin/frpc", "")))
        } else {
            assert!(cmd.contains(r#"if [ "0" = "1" ]; then"#));
            Ok(MockSshExecutor::ok("FRP_OLD_VERSION=0.62.0\nFRP_AFTER_VERSION=0.63.0\nFRP_DONE=1\n"))
        }
    });
    let mut fconn = conn.clone();
    fconn.id = "node-frpc-up2".into();
    fconn.kind = "frpc".into();
    fconn.service_name = "frpc".into();
    seed_node_row(&core, &fconn, "degraded", "0.62.0").await;
    let res2 = upgrade_node_service(&core.db, &fconn, &json!({ "version": "0.63.0", "restart": false, "useSudo": false }), mock2.as_ref(), UpgradeRunOptions::default()).await;
    assert!(res2.ok, "{}", res2.message);
    assert_eq!(res2.message, "frpc 已升级到 0.63.0（原版本 0.62.0）");
    assert_eq!(res2.output.as_ref().unwrap()["restarted"], false);
}
#[tokio::test]
async fn upgrade_node_service_rollback_on_version_mismatch_and_restart_failure() {
    for (code, step, err_marker, fail_detail, bin_before, bin_after_rollback) in [
        (31, "replace", "替换后版本校验失败，已自动回滚旧版本二进制", "替换后版本校验失败，已自动回滚旧版本二进制", "0.61.0", "0.61.0"),
        (32, "restart", "重启服务 frps 失败，已自动回滚旧版本二进制", "重启服务 frps 失败，已自动回滚旧版本二进制", "0.61.0", "0.61.0"),
        (33, "restart", "服务 frps 重启后未处于 active 状态，已自动回滚旧版本二进制", "服务 frps 重启后未处于 active 状态，已自动回滚旧版本二进制", "0.61.0", "0.61.0"),
    ] {
        let tmp = tempfile::tempdir().unwrap();
        let core = make_core_and_db(&tmp).await;
        let conn = sample_conn("frps");
        seed_node_row(&core, &conn, "online", "0.61.0").await;

        // Stateful remote simulation: binary updated then rollback restores backup on failure.
        let remote_bin = Arc::new(Mutex::new(bin_before.to_string()));
        let rollback_calls = Arc::new(Mutex::new(0usize));
        let rb_bin = remote_bin.clone();
        let rb_calls = rollback_calls.clone();
        let mock = MockSshExecutor::with_handler(move |_, cmd, _, _| {
            if cmd.contains("systemctl cat") {
                return Ok(MockSshExecutor::ok(&ok_detect_stdout("Linux", "x86_64", "1", "/usr/local/bin/frps -c /etc/frp/frps.toml", "")));
            }
            // Simulate execution of buildUpgradeInstallCommand stages:
            // stage -> backup -> replace -> AFTERVER mismatch -> rollback() -> fail 31.
            let backup_bin = rb_bin.lock().unwrap().clone();
            *rb_bin.lock().unwrap() = "0.63.0".to_string(); // mv "$NEWTARGET" "$BIN"
            // AFTERVER reports unexpected version (mismatch) OR restart fails after AFTERVER ok.
            let after_ver = if code == 31 { "0.61.1-wrong" } else { "0.63.0" };
            *rb_calls.lock().unwrap() += 1; // rollback() invoked by script
            *rb_bin.lock().unwrap() = backup_bin.clone(); // cp "$BACKUP" "$BIN"
            let restart_flag_check = cmd.contains(r#"if [ "1" = "1" ]; then"#);
            assert!(restart_flag_check);
            assert!(cmd.contains("rollback"));
            Ok(ExecResult {
                code,
                stdout: format!("FRP_OLD_VERSION=0.61.0\nFRP_BACKUP=/usr/local/bin/frps.bak-1\nFRP_AFTER_VERSION={after_ver}\nFRP_STEP={step}\n"),
                stderr: format!("FRP_ERROR={err_marker}\n"),
            })
        });

        let res = upgrade_node_service(&core.db, &conn, &json!({ "version": "0.63.0" }), mock.as_ref(), UpgradeRunOptions::default()).await;
        assert!(!res.ok);
        assert_eq!(res.message, format!("远程升级失败：{fail_detail}"));
        let out = res.output.as_ref().expect("failure output");
        assert_eq!(out["code"], json!(code));
        assert_eq!(out["step"], json!(step));
        assert_eq!(out["binaryPath"], "/usr/local/bin/frps");
        assert_eq!(*remote_bin.lock().unwrap(), bin_after_rollback, "binary rolled back");
        assert_eq!(*rollback_calls.lock().unwrap(), 1, "rollback executed once");
        assert_eq!(mock.commands().len(), 2);

        // DB version NOT updated on failed upgrade
        let cid = conn.id.clone();
        let st = core.db.run(move |db| get_node_state_row(db, &cid)).await.unwrap().unwrap();
        assert_eq!(st["version"].as_str().unwrap(), "0.61.0");
    }
}

#[tokio::test]
async fn upgrade_node_service_early_failures_and_errors() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core_and_db(&tmp).await;

    // ssh disabled -> no SSH calls
    let mock = MockSshExecutor::with_handler(|_, _, _, _| Ok(MockSshExecutor::ok("")));
    let mut c0 = sample_conn("frps");
    c0.ssh_enabled = false;
    let r0 = upgrade_node_service(&core.db, &c0, &json!({ "version": "0.62.0" }), mock.as_ref(), UpgradeRunOptions::default()).await;
    assert!(!r0.ok);
    assert!(r0.message.contains("SSH"));
    assert_eq!(mock.commands().len(), 0);

    // Non-linux
    let m_nl = MockSshExecutor::with_handler(|_, _, _, _| Ok(MockSshExecutor::ok("FRP_OS=Darwin\nFRP_ARCH=x86_64\n")));
    let c1 = sample_conn("frps");
    let r1 = upgrade_node_service(&core.db, &c1, &json!({ "version": "0.62.0" }), m_nl.as_ref(), UpgradeRunOptions::default()).await;
    assert!(!r1.ok);
    assert_eq!(r1.message, "仅支持 Linux 主机远程升级，当前系统：Darwin");
    assert_eq!(m_nl.commands().len(), 1);

    // Bad arch
    let m_arch = MockSshExecutor::with_handler(|_, _, _, _| Ok(MockSshExecutor::ok("FRP_OS=Linux\nFRP_ARCH=mips64\n")));
    let r_arch = upgrade_node_service(&core.db, &c1, &json!({ "version": "0.62.0" }), m_arch.as_ref(), UpgradeRunOptions::default()).await;
    assert!(!r_arch.ok);
    assert_eq!(r_arch.message, "不支持的 CPU 架构：mips64（无法匹配 frp 官方发布包）");

    // Binary not found -> fails; explicit binaryPath succeeds without FRP_EXEC/FRP_BIN
    seed_node_row(&core, &c1, "online", "").await;
    let m_nobin = MockSshExecutor::with_handler(|_, cmd, _, _| {
        if cmd.contains("systemctl cat") {
            Ok(MockSshExecutor::ok("FRP_OS=Linux\nFRP_ARCH=x86_64\n"))
        } else {
            Ok(MockSshExecutor::ok("FRP_OLD_VERSION=\nFRP_AFTER_VERSION=0.62.0\nFRP_DONE=1\n"))
        }
    });
    let r_nb = upgrade_node_service(&core.db, &c1, &json!({ "version": "0.62.0" }), m_nobin.as_ref(), UpgradeRunOptions::default()).await;
    assert!(!r_nb.ok);
    assert_eq!(
        r_nb.message,
        "未能在目标主机自动定位 frps 二进制文件（已检查 systemd ExecStart 与常见 PATH），请在参数 binaryPath 中显式填写绝对路径"
    );
    assert_eq!(m_nobin.commands().len(), 1);

    let r_explicit = upgrade_node_service(
        &core.db,
        &c1,
        &json!({ "version": "0.62.0", "binaryPath": "/opt/frp/frps" }),
        m_nobin.as_ref(),
        UpgradeRunOptions::default(),
    )
    .await;
    assert!(r_explicit.ok, "{}", r_explicit.message);
    assert!(r_explicit.message.contains("（原版本"), "no old version suffix expected: {}", r_explicit.message);

    // Download failure exit 21 (code non-zero, no FRP_ERROR falls back to last stderr line, etc.)
    let m_dl = MockSshExecutor::with_handler(|_, cmd, _, _| {
        if cmd.contains("systemctl cat") {
            Ok(MockSshExecutor::ok(&ok_detect_stdout("Linux", "x86_64", "1", "/usr/local/bin/frps", "")))
        } else {
            Ok(ExecResult {
                code: 21,
                stdout: "FRP_STEP=download\n".into(),
                stderr: "curl: (6) Could not resolve host\nFRP_ERROR=下载升级包失败：https://github.com\n".into(),
            })
        }
    });
    let r_dl = upgrade_node_service(&core.db, &c1, &json!({ "version": "0.62.0" }), m_dl.as_ref(), UpgradeRunOptions::default()).await;
    assert!(!r_dl.ok);
    assert_eq!(r_dl.message, "远程升级失败：下载升级包失败：https://github.com");
    assert_eq!(r_dl.output.as_ref().unwrap()["step"], "download");
    assert_eq!(r_dl.output.as_ref().unwrap()["code"], 21);

    // No FRP_ERROR -> fallback to last stderr line -> last stdout -> exit code
    let m_fallback = MockSshExecutor::with_handler(|_, cmd, _, _| {
        if cmd.contains("systemctl cat") {
            Ok(MockSshExecutor::ok(&ok_detect_stdout("Linux", "x86_64", "1", "/usr/local/bin/frps", "")))
        } else {
            Ok(ExecResult { code: 20, stdout: "".into(), stderr: "line1\nremote missing tools\n".into() })
        }
    });
    let r_fb = upgrade_node_service(&core.db, &c1, &json!({ "version": "0.62.0" }), m_fallback.as_ref(), UpgradeRunOptions::default()).await;
    assert_eq!(r_fb.message, "远程升级失败：remote missing tools");

    // SSH transport error -> no output field
    let m_err = MockSshExecutor::with_handler(|_, _, _, _| Err(CoreError::internal("SSH 连接失败：refused")));
    let r_err = upgrade_node_service(&core.db, &c1, &json!({ "version": "0.62.0" }), m_err.as_ref(), UpgradeRunOptions::default()).await;
    assert!(!r_err.ok);
    assert_eq!(r_err.message, "SSH 连接失败：refused");
    assert!(r_err.output.is_none());

    // Invalid version param -> immediate error result, zero SSH calls
    let m_param = MockSshExecutor::with_handler(|_, _, _, _| Ok(MockSshExecutor::ok("")));
    let r_param = upgrade_node_service(&core.db, &c1, &json!({ "version": "latest" }), m_param.as_ref(), UpgradeRunOptions::default()).await;
    assert!(!r_param.ok);
    assert_eq!(r_param.message, "版本号格式不合法：latest（需为 0.61.0 形式的语义化版本号，不支持 latest）");
    assert_eq!(m_param.commands().len(), 0);

}

#[tokio::test]
async fn upgrade_node_service_timeout_and_cancellation() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core_and_db(&tmp).await;
    let conn = sample_conn("frps");

    let m_hang = MockSshExecutor::with_handler(|_, _, _, _| Ok(MockSshExecutor::ok("")));
    {
        m_hang.state.lock().unwrap().hang_install = true;
    }
    let r = upgrade_node_service(
        &core.db,
        &conn,
        &json!({ "version": "0.62.0" }),
        m_hang.as_ref(),
        UpgradeRunOptions { timeout_ms: 80, cancel: None },
    )
    .await;
    assert!(!r.ok);
    assert_eq!(r.message, "SSH 命令执行超时（80ms）");

    // Pre-cancelled token
    let tok = CancellationToken::new();
    tok.cancel();
    let m2 = MockSshExecutor::with_handler(|_, _, _, _| Ok(MockSshExecutor::ok("FRP_OS=Linux")));
    let r2 = upgrade_node_service(
        &core.db,
        &conn,
        &json!({ "version": "0.62.0" }),
        m2.as_ref(),
        UpgradeRunOptions { timeout_ms: 0, cancel: Some(tok) },
    )
    .await;
    assert!(!r2.ok);
    assert_eq!(r2.message, "操作已取消");
}

#[tokio::test]
async fn upgrade_node_service_uses_row_to_conn_input_decrypted_creds() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core_and_db(&tmp).await;
    let mut conn = sample_conn("frps");
    conn.ssh_password = String::new();
    seed_node_row(&core, &conn, "online", "0.61.0").await;
    // Set encrypted ssh secret directly via security encrypt
    let id_for_enc = conn.id.clone();
    let sec = core.security.clone();
    core.db
        .run(move |db| {
            let enc = frp_core::security::encrypt_secret(TEST_SSH_SECRET, &sec)?;
            run_sql(db, "UPDATE nodes SET ssh_password_enc = ?1 WHERE id = ?2", &[json!(enc), json!(id_for_enc)])?;
            Ok(())
        })
        .await
        .unwrap();

    let id2 = conn.id.clone();
    let loaded = core
        .db
        .run(move |db| {
            let row = get_one(db, "SELECT * FROM nodes WHERE id = ?1", &[json!(id2)])?.unwrap();
            Ok(row_to_conn_input(&row, &sec))
        })
        .await
        .unwrap();

    let mock = MockSshExecutor::with_handler(|ssh, cmd, _, _| {
        assert_eq!(ssh.password, TEST_SSH_SECRET);
        if cmd.contains("systemctl cat") {
            Ok(MockSshExecutor::ok(&ok_detect_stdout("Linux", "x86_64", "1", "/usr/local/bin/frps", "")))
        } else {
            Ok(MockSshExecutor::ok("FRP_OLD_VERSION=0.61.0\nFRP_AFTER_VERSION=0.62.0\nFRP_DONE=1\n"))
        }
    });
    let res = upgrade_node_service(&core.db, &loaded, &json!({ "version": "0.62.0" }), mock.as_ref(), UpgradeRunOptions::default()).await;
    assert!(res.ok, "{}", res.message);
}

#[tokio::test]
async fn upgrade_node_service_demo_branch() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core_and_db(&tmp).await;
    let mut conn = sample_conn("frps");
    conn.is_demo = true;
    conn.endpoint = "demo://frps-1".into();
    seed_node_row(&core, &conn, "online", "0.61.1").await;

    let mock = MockSshExecutor::with_handler(|_, _, _, _| panic!("demo upgrade must not call SSH"));
    let res = upgrade_node_service(&core.db, &conn, &json!({ "version": "0.63.0" }), mock.as_ref(), UpgradeRunOptions::default()).await;
    assert!(res.ok, "{}", res.message);
    assert_eq!(res.message, "演示节点 frps 已从 0.61.1 升级到 0.63.0（模拟）");
    let out = res.output.unwrap();
    assert_eq!(out["simulated"], true);
    assert_eq!(out["previousVersion"], "0.61.1");
    assert_eq!(out["version"], "0.63.0");
    assert_eq!(out["binaryPath"], "/usr/local/bin/frps");
    assert_eq!(mock.commands().len(), 0);

    // node_states.version persisted
    let cid = conn.id.clone();
    let st = core.db.run(move |db| get_node_state_row(db, &cid)).await.unwrap().unwrap();
    assert_eq!(st["version"].as_str().unwrap(), "0.63.0");

    // Offline demo node
    upsert_state_status(&core, &conn.id, "offline").await;
    let res_off = upgrade_node_service(&core.db, &conn, &json!({ "version": "0.64.0" }), mock.as_ref(), UpgradeRunOptions::default()).await;
    assert!(!res_off.ok);
    assert_eq!(res_off.message, "演示节点处于离线状态，无法执行远程升级");
}

async fn upsert_state_status(core: &RuntimeCore, node_id: &str, status: &str) {
    let id = node_id.to_string();
    let st = status.to_string();
    core.db.run(move |db| upsert_node_state(db, &id, &json!({ "status": st }))).await.unwrap();
}

// ---------------------------------------------------------------------------
// Route tests: /nodes/deploy/plan and /nodes/deploy
// ---------------------------------------------------------------------------

async fn login_admin(core: &Arc<RuntimeCore>) {
    let resp = core
        .request(ApiRequest::new("POST", "/auth/login").with_body(json!({ "username": "admin", "password": "AdminSecret123!" })))
        .await;
    assert_eq!(resp.status, 200, "{:?}", resp.body);
}

async fn api_call(core: &Arc<RuntimeCore>, method: &str, path: &str, body: Value) -> (u16, Value) {
    let r = core.request(ApiRequest::new(method, path).with_body(body)).await;
    (r.status, r.body)
}

async fn node_count(core: &RuntimeCore) -> i64 {
    core.db.run(|db| frp_core::db::count_row(db, "SELECT COUNT(*) FROM nodes", &[])).await.unwrap()
}

async fn audit_rows(core: &RuntimeCore, action: &str) -> Vec<Map<String, Value>> {
    let a = action.to_string();
    core.db.run(move |db| all_sql(db, "SELECT * FROM audit_logs WHERE action = ?1 ORDER BY created_at ASC, rowid ASC", &[json!(a)])).await.unwrap()
}

async fn insert_frps_upstream(core: &RuntimeCore, id: &str, name: &str, server_addr: &str, endpoint: &str, server_port: i64) {
    let (id, name, sa, ep) = (id.to_string(), name.to_string(), server_addr.to_string(), endpoint.to_string());
    core.db
        .run(move |db| {
            run_sql(
                db,
                "INSERT INTO nodes (id, cluster_id, kind, name, endpoint, server_addr, server_port, created_at, updated_at)
                 VALUES (?1, 'default-pool', 'frps', ?2, ?3, ?4, ?5, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
                &[json!(id), json!(name), json!(ep), json!(sa), json!(server_port)],
            )?;
            Ok(())
        })
        .await
        .unwrap();
}

fn deploy_ssh_mock() -> Arc<MockSshExecutor> {
    MockSshExecutor::with_handler(|ssh, cmd, _timeout, _st| {
        assert_eq!(ssh.username, "root");
        assert_eq!(ssh.password, TEST_SSH_SECRET);
        if cmd.lines().count() <= 4 && cmd.contains("FRP_SYSTEMD") {
            Ok(MockSshExecutor::ok(&ok_detect_stdout("Linux", "x86_64", "1", "", "")))
        } else {
            Ok(MockSshExecutor::ok(
                "FRP_STEP=done\nFRP_BINARY_VERSION=0.62.0\nFRP_BACKUP=\nFRP_CONFIG_BACKUP=\nFRP_DONE=1\n",
            ))
        }
    })
}

#[tokio::test]
async fn route_deploy_plan_pure_preview_no_side_effects() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core_and_db(&tmp).await;
    login_admin(&core).await;
    let ssh_mock = MockSshExecutor::with_handler(|_, _, _, _| panic!("plan must not call SSH"));
    core.set_ssh_executor(ssh_mock.clone());

    insert_frps_upstream(&core, "frps-up-1", "frps-main", "198.51.100.10", "http://198.51.100.10:7500", 7001).await;
    let audits_before = audit_rows(&core, "node.deploy").await.len();
    let nodes_before = node_count(&core).await;

    let mut body = base_deploy_params_json("frps", "203.0.113.20");
    body["bindPort"] = json!(7001);
    body["webServerPort"] = json!(17500);
    body["endpoint"] = json!("http://203.0.113.20:17500");
    let (st, b) = api_call(&core, "POST", "/nodes/deploy/plan", body.clone()).await;
    assert_eq!(st, 200, "{b}");
    assert_eq!(b["kind"], "frps");
    assert_eq!(b["version"], "0.62.0");
    assert_eq!(b["arch"], "auto");
    assert_eq!(b["webServerPasswordGenerated"], false);
    assert_eq!(b["authTokenConfigured"], true);
    assert_eq!(b["upstreamNodeId"], Value::Null, "upstreamNodeId explicitly null when absent");
    assert_eq!(b.get("storePath"), None, "empty storePath omitted in frps plan");
    let cfg = toml_semantic(b["configToml"].as_str().unwrap());
    assert_eq!(cfg["bindPort"], 7001);
    assert_eq!(cfg["webServer"]["password"], TEST_WEB_SECRET);

    // frpc plan via upstreamNodeId auto-enrichment
    let frpc_body = json!({
        "kind": "frpc",
        "sshHost": "10.0.0.5",
        "sshUser": "root",
        "sshAuthType": "password",
        "sshPassword": TEST_SSH_SECRET,
        "webServerPassword": TEST_WEB_SECRET,
        "upstreamNodeId": "frps-up-1",
    });
    let (st2, b2) = api_call(&core, "POST", "/nodes/deploy/plan", frpc_body).await;
    assert_eq!(st2, 200, "{b2}");
    assert_eq!(b2["serverAddr"], "198.51.100.10");
    assert_eq!(b2["serverPort"], 7001);
    assert_eq!(b2["upstreamNodeId"], "frps-up-1");
    assert_eq!(b2["clientId"], "frpc-10.0.0.5");
    assert_eq!(b2["storePath"], "/var/lib/frp/store.json");

    // Invalid plans -> 400 exact messages
    let mut bad1 = base_deploy_params_json("frps", "203.0.113.20");
    bad1["binaryPath"] = json!("/etc/passwd");
    let (s_bad1, b_bad1) = api_call(&core, "POST", "/nodes/deploy/plan", bad1).await;
    assert_eq!(s_bad1, 400);
    assert_eq!(b_bad1["error"], "二进制文件路径不合法：必须为以 / 开头、不包含 .. 的安全绝对路径");

    let mut bad2 = base_deploy_params_json("frps", "203.0.113.20");
    bad2["sshPassword"] = json!("");
    let (s_bad2, b_bad2) = api_call(&core, "POST", "/nodes/deploy/plan", bad2).await;
    assert_eq!(s_bad2, 400);
    assert_eq!(b_bad2["error"], "使用密码认证时必须填写 SSH 登录密码");

    let (s_bad3, b_bad3) = api_call(&core, "POST", "/nodes/deploy/plan", json!({ "kind": "frpc", "sshHost": "1.2.3.4", "sshUser": "root", "sshPassword": "x", "webServerPassword": "p" })).await;
    assert_eq!(s_bad3, 400);
    assert_eq!(b_bad3["error"], "请填写 frps 地址 serverAddr");

    let (s_bad4, b_bad4) = api_call(&core, "POST", "/nodes/deploy/plan", json!({ "kind": "bad", "sshHost": "1.2.3.4" })).await;
    assert_eq!(s_bad4, 400);
    assert_eq!(b_bad4["error"], "节点类型 kind 必须为 frps 或 frpc");

    let mut bad5 = frpc_body_bad_upstream();
    let (s_bad5, b_bad5) = api_call(&core, "POST", "/nodes/deploy/plan", std::mem::take(&mut bad5)).await;
    assert_eq!(s_bad5, 400);
    assert_eq!(b_bad5["error"], "指定的上游 frps 节点（upstreamNodeId）不存在");

    assert!(ssh_mock.commands().is_empty(), "plan never executes SSH");
    assert_eq!(node_count(&core).await, nodes_before, "plan never writes nodes");
    assert_eq!(audit_rows(&core, "node.deploy").await.len(), audits_before, "plan does not write audit");
}

fn frpc_body_bad_upstream() -> Value {
    json!({
        "kind": "frpc",
        "sshHost": "10.0.0.5",
        "sshUser": "root",
        "sshPassword": "x",
        "webServerPassword": "p",
        "upstreamNodeId": "does-not-exist",
    })
}

#[tokio::test]
async fn route_deploy_adopt_create_then_update_and_encryption() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core_and_db(&tmp).await;
    login_admin(&core).await;
    let ssh_mock = deploy_ssh_mock();
    core.set_ssh_executor(ssh_mock.clone());
    let probe = MockProbeTrigger::ok(18);
    core.set_node_probe_trigger(probe.clone());
    let mut events = core.subscribe();

    let mut body = base_deploy_params_json("frps", "203.0.113.20");
    body["bindPort"] = json!(7001);
    body["webServerPort"] = json!(17500);
    body["endpoint"] = json!("http://203.0.113.20:17500");
    body["name"] = json!("ssh-deployed-frps");
    body["tags"] = json!(["SSH部署"]);
    body["timeoutMs"] = json!(5000);

    let (st, b) = api_call(&core, "POST", "/nodes/deploy", body.clone()).await;
    assert_eq!(st, 200, "{b}");
    assert_eq!(b["ok"], true, "{b}");
    assert_eq!(b["adopted"], "created");
    assert_eq!(b.get("generatedWebServerPassword"), None);
    assert_eq!(b["probe"]["ok"], true);
    assert_eq!(b["probe"]["latencyMs"], 18);
    assert_eq!(b["probe"]["message"], "管理接口可达，延迟 18 ms");
    assert_eq!(b["message"], "frps v0.62.0 已部署并启动，已纳入面板管理");
    assert_eq!(b["node"]["sshEnabled"], true);
    assert_eq!(b["node"]["hasSshSecret"], true);
    assert_eq!(b["node"]["hasPassword"], true);
    assert_eq!(b["node"]["sshHost"], "203.0.113.20");
    assert_eq!(b["node"]["tags"], json!(["SSH部署"]));
    assert_eq!(b["node"]["serverPort"], 7001, "frps node serverPort uses bindPort");

    let step_ids: Vec<&str> = b["steps"].as_array().unwrap().iter().map(|s| s["id"].as_str().unwrap()).collect();
    assert_eq!(step_ids, ["detect", "download", "extract", "verify", "binary", "config", "systemd", "start", "adopt", "probe"]);
    assert_eq!(b["steps"][8]["message"], "已接入节点 ssh-deployed-frps（http://203.0.113.20:17500）");
    assert!(b["steps"].as_array().unwrap().iter().all(|s| s["status"] == "ok"));

    // Encrypted credentials roundtrip in DB
    let node_id = b["node"]["id"].as_str().unwrap().to_string();
    let nid_clone = node_id.clone();
    let raw_row = core.db.run(move |db| get_one(db, "SELECT * FROM nodes WHERE id = ?1", &[json!(nid_clone)])).await.unwrap().unwrap();
    let pw_enc = raw_row["password_enc"].as_str().unwrap().to_string();
    let ssh_pw_enc = raw_row["ssh_password_enc"].as_str().unwrap().to_string();
    assert_ne!(pw_enc, TEST_WEB_SECRET);
    assert_ne!(ssh_pw_enc, TEST_SSH_SECRET);
    assert_eq!(decrypt_secret(&pw_enc, &core.security).unwrap(), TEST_WEB_SECRET);
    assert_eq!(decrypt_secret(&ssh_pw_enc, &core.security).unwrap(), TEST_SSH_SECRET);
    assert_eq!(ssh_mock.commands().len(), 2);
    assert_eq!(probe.calls.lock().unwrap().len(), 1);

    // Broadcast events emitted
    let mut ev_names = Vec::new();
    while let Ok(ev) = events.try_recv() {
        ev_names.push(ev.kind);
    }
    assert!(ev_names.contains(&"nodes".to_string()) && ev_names.contains(&"overview".to_string()) && ev_names.contains(&"topology".to_string()));

    // Audit row present and leaks no secrets
    let audits = audit_rows(&core, "node.deploy").await;
    assert_eq!(audits.len(), 1);
    assert_eq!(audits[0]["status"], "success");
    assert_eq!(audits[0]["resource_id"].as_str().unwrap(), node_id);
    assert!(audits[0]["detail"].as_str().unwrap().ends_with("，已接入面板节点"));
    let audit_text = serde_json::to_string(&audits).unwrap();
    assert!(!audit_text.contains(TEST_SSH_SECRET));
    assert!(!audit_text.contains(TEST_WEB_SECRET));
    assert!(!audit_text.contains(TEST_TOKEN_SECRET));

    // Second deploy to same (endpoint, kind) updates existing node in place
    let mut body2 = body.clone();
    body2["name"] = json!("ssh-deployed-frps-renamed");
    let (st2, b2) = api_call(&core, "POST", "/nodes/deploy", body2).await;
    assert_eq!(st2, 200, "{b2}");
    assert_eq!(b2["ok"], true);
    assert_eq!(b2["adopted"], "updated");
    assert_eq!(b2["node"]["id"].as_str().unwrap(), node_id);
    assert_eq!(b2["node"]["name"], "ssh-deployed-frps-renamed");
    assert_eq!(b2["message"], "frps v0.62.0 已部署并启动，已更新面板管理");
    assert_eq!(b2["steps"][8]["message"], "已更新节点 ssh-deployed-frps-renamed（http://203.0.113.20:17500）");
    assert_eq!(node_count(&core).await, 1, "update path must not insert a duplicate node");
}

#[tokio::test]
async fn route_deploy_probe_failure_and_auto_adopt_false_and_upstream_auto_match() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core_and_db(&tmp).await;
    login_admin(&core).await;
    let ssh_mock = deploy_ssh_mock();
    core.set_ssh_executor(ssh_mock.clone());

    // 1. Probe failure (retries 3 times, keeps result.ok = true per app.ts)
    let probe_fail = MockProbeTrigger::failing("连接超时（6000ms）");
    core.set_node_probe_trigger(probe_fail.clone());
    let mut body = base_deploy_params_json("frps", "203.0.113.20");
    body["webServerPort"] = json!(17510);
    let (st, b) = api_call(&core, "POST", "/nodes/deploy", body).await;
    assert_eq!(st, 200, "{b}");
    assert_eq!(b["ok"], true, "probe failure does not flip result.ok");
    assert_eq!(b["adopted"], "created");
    assert_eq!(b["probe"]["ok"], false);
    assert_eq!(b["probe"]["latencyMs"], Value::Null);
    let last_step = b["steps"].as_array().unwrap().last().unwrap().clone();
    assert_eq!(last_step["id"], "probe");
    assert_eq!(last_step["status"], "failed");
    assert_eq!(last_step["message"], "服务已启动，但管理接口暂不可达：连接超时（6000ms）（请检查防火墙或 endpoint 地址）");
    assert_eq!(b["message"], "frps v0.62.0 已部署并启动，节点已纳管；管理接口探测未通过：连接超时（6000ms）（请检查防火墙或 endpoint）");
    assert_eq!(probe_fail.calls.lock().unwrap().len(), 3, "probe retries 3 attempts on failure");
    let audits = audit_rows(&core, "node.deploy").await;
    assert_eq!(audits.last().unwrap()["status"], "success");

    // 2. frpc autoAdopt=false with upstreamNodeId auto enrichment + auto generated webServer password
    let mut upstream_match_frps_body = base_deploy_params_json("frps", "203.0.113.99");
    upstream_match_frps_body["webServerPort"] = json!(17511);
    upstream_match_frps_body["name"] = json!("frps-for-frpc");
    let (st_up, b_up) = api_call(&core, "POST", "/nodes/deploy", upstream_match_frps_body).await;
    assert_eq!(st_up, 200);
    assert_eq!(b_up["ok"], true);
    let frps_node_id = b_up["node"]["id"].as_str().unwrap().to_string();
    let nodes_before_frpc = node_count(&core).await;

    // Reset probe trigger to ok for next test and clear recorded calls count baseline
    core.set_node_probe_trigger(MockProbeTrigger::ok(5));

    let frpc_no_adopt = json!({
        "kind": "frpc",
        "sshHost": "10.0.0.8",
        "sshUser": "root",
        "sshAuthType": "password",
        "sshPassword": "ssh-login-secret-1",
        "authToken": TEST_TOKEN_SECRET,
        "upstreamNodeId": frps_node_id,
        "autoAdopt": false,
    });
    // Check plan auto-enriches serverAddr (frps upstream serverAddr defaults to its sshHost 203.0.113.99) and bindPort serverPort
    let (ps, pb) = api_call(&core, "POST", "/nodes/deploy/plan", frpc_no_adopt.clone()).await;
    assert_eq!(ps, 200, "{pb}");
    assert_eq!(pb["serverAddr"], "203.0.113.99");
    assert_eq!(pb["serverPort"], 7000);
    assert_eq!(pb["upstreamNodeId"], frps_node_id);

    let (ds, db) = api_call(&core, "POST", "/nodes/deploy", frpc_no_adopt).await;
    assert_eq!(ds, 200, "{db}");
    assert_eq!(db["ok"], true);
    assert_eq!(db.get("adopted"), None);
    assert_eq!(db.get("node"), None);
    assert_eq!(db.get("probe"), None);
    assert!(db["generatedWebServerPassword"].as_str().unwrap().len() >= 12);
    let adopt_step = db["steps"].as_array().unwrap().iter().find(|s| s["id"] == "adopt").unwrap();
    assert_eq!(adopt_step["status"], "skipped");
    assert_eq!(adopt_step["message"], "已关闭自动纳管");
    assert_eq!(node_count(&core).await, nodes_before_frpc, "autoAdopt=false must not insert node");

    // Auto-match upstream frps by serverAddr without upstreamNodeId
    let frpc_match_by_addr = json!({
        "kind": "frpc",
        "sshHost": "10.0.0.9",
        "sshUser": "root",
        "sshPassword": "ssh-login-secret-1",
        "webServerPassword": TEST_WEB_SECRET,
        "serverAddr": "203.0.113.99",
        "autoAdopt": false,
    });
    let (ms, mb) = api_call(&core, "POST", "/nodes/deploy/plan", frpc_match_by_addr).await;
    assert_eq!(ms, 200, "{mb}");
    assert_eq!(mb["upstreamNodeId"], frps_node_id, "matched existing frps node by serverAddr");
}

#[tokio::test]
async fn route_deploy_remote_failure_returns_200_and_no_node_and_failed_audit() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core_and_db(&tmp).await;
    login_admin(&core).await;
    core.set_node_probe_trigger(MockProbeTrigger::ok(10));

    // Case A: SSH auth/detect error
    let m_fail = MockSshExecutor::with_handler(|ssh, _, _, _| {
        if ssh.password == TEST_SSH_WRONG {
            Err(CoreError::internal("SSH 连接失败：Authentication failed"))
        } else {
            Ok(MockSshExecutor::ok(""))
        }
    });
    core.set_ssh_executor(m_fail);
    let mut body = base_deploy_params_json("frps", "203.0.113.77");
    body["endpoint"] = json!("http://203.0.113.77:17550");
    body["sshPassword"] = json!(TEST_SSH_WRONG);
    body["name"] = json!("should-not-adopt");
    let (st, b) = api_call(&core, "POST", "/nodes/deploy", body.clone()).await;
    assert_eq!(st, 200, "{b}");
    assert_eq!(b["ok"], false);
    assert_eq!(b["message"], "SSH 环境检测失败：SSH 连接失败：Authentication failed");
    assert_eq!(b.get("adopted"), None);
    assert_eq!(b.get("node"), None);
    assert_eq!(b["steps"][0]["id"], "detect");
    assert_eq!(b["steps"][0]["status"], "failed");
    assert_eq!(node_count(&core).await, 0);

    // Case B: install remote step failure (non-zero exit)
    let m_install_fail = MockSshExecutor::with_handler(|_, cmd, _, _| {
        if cmd.lines().count() <= 4 {
            Ok(MockSshExecutor::ok(&ok_detect_stdout("Linux", "x86_64", "1", "", "")))
        } else {
            Ok(ExecResult { code: 40, stdout: "FRP_STEP=systemd\n".into(), stderr: "FRP_ERROR=远端主机缺少 systemd（systemctl），无法注册服务\n".into() })
        }
    });
    core.set_ssh_executor(m_install_fail);
    let (st2, b2) = api_call(&core, "POST", "/nodes/deploy", body.clone()).await;
    assert_eq!(st2, 200, "{b2}");
    assert_eq!(b2["ok"], false);
    assert_eq!(b2.get("adopted"), None);
    assert_eq!(b2.get("node"), None);
    assert_eq!(b2["message"], "远程部署失败：远端主机缺少 systemd（systemctl），无法注册服务");
    let failed_step = b2["steps"].as_array().unwrap().iter().find(|s| s["status"] == "failed").unwrap();
    assert_eq!(failed_step["id"], "systemd");
    assert_eq!(node_count(&core).await, 0, "failed deploy must not insert node");

    let audits = audit_rows(&core, "node.deploy").await;
    assert_eq!(audits.len(), 2);
    assert!(audits.iter().all(|a| a["status"] == "failed"));
    assert!(audits[0]["detail"].as_str().unwrap().contains("失败：SSH 环境检测失败"));
    assert!(audits[0]["resource_id"].is_null());
    assert_eq!(b2["ok"], false);

    // Key auth deploy with autoAdopt=true and adopt failure via non-existent clusterId
    let m_ok = deploy_ssh_mock();
    core.set_ssh_executor(m_ok);
    let mut key_body = base_deploy_params_json("frps", "203.0.113.78");
    key_body["endpoint"] = json!("http://203.0.113.78:17551");
    key_body["sshAuthType"] = json!("key");
    key_body["sshPrivateKey"] = json!("-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----");
    key_body.remove("sshPassword");
    key_body["clusterId"] = json!("nonexistent-cluster-xyz");
    let (st3, b3) = api_call(&core, "POST", "/nodes/deploy", key_body).await;
    assert_eq!(st3, 200, "{b3}");
    assert_eq!(b3["ok"], false);
    assert_eq!(b3.get("adopted"), None);
    assert_eq!(b3.get("node"), None);
    assert_eq!(b3["message"], "frps v0.62.0 已部署并启动，但自动纳管失败：所属分组不存在：nonexistent-cluster-xyz");
    let adopt_step = b3["steps"].as_array().unwrap().iter().find(|s| s["id"] == "adopt").unwrap();
    assert_eq!(adopt_step["status"], "failed");
    assert_eq!(adopt_step["message"], "所属分组不存在：nonexistent-cluster-xyz");
    assert_eq!(node_count(&core).await, 0);
    let audits2 = audit_rows(&core, "node.deploy").await;
    assert_eq!(audits2.last().unwrap()["status"], "failed");
}

#[tokio::test]
async fn route_deploy_ssh_key_auth_success_inserts_key_and_skips_ssh_password() {
    let tmp = tempfile::tempdir().unwrap();
    let core = make_core_and_db(&tmp).await;
    login_admin(&core).await;
    let m = MockSshExecutor::with_handler(|ssh, cmd, _, _| {
        assert!(ssh.password.is_empty());
        assert!(ssh.private_key.contains("PRIVATE KEY"));
        if cmd.lines().count() <= 4 {
            Ok(MockSshExecutor::ok(&ok_detect_stdout("Linux", "x86_64", "1", "", "")))
        } else {
            Ok(MockSshExecutor::ok("FRP_DONE=1\n"))
        }
    });
    core.set_ssh_executor(m);
    core.set_node_probe_trigger(MockProbeTrigger::ok(12));
    let mut body = base_deploy_params_json("frps", "203.0.113.88");
    body["sshAuthType"] = json!("key");
    body["sshPrivateKey"] = json!("-----BEGIN OPENSSH PRIVATE KEY-----\nKEYDATA\n-----END OPENSSH PRIVATE KEY-----");
    body.remove("sshPassword");
    let (st, b) = api_call(&core, "POST", "/nodes/deploy", body).await;
    assert_eq!(st, 200, "{b}");
    assert_eq!(b["ok"], true);
    assert_eq!(b["node"]["sshAuthType"], "key");
    assert_eq!(b["node"]["hasSshSecret"], true);

    let node_id = b["node"]["id"].as_str().unwrap().to_string();
    let row = core.db.run(move |db| get_one(db, "SELECT * FROM nodes WHERE id = ?1", &[json!(node_id)])).await.unwrap().unwrap();
    assert_eq!(row["ssh_password_enc"].as_str().unwrap(), "");
    let key_enc = row["ssh_key_enc"].as_str().unwrap().to_string();
    assert!(decrypt_secret(&key_enc, &core.security).unwrap().contains("KEYDATA"));
}
