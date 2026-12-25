# FrpCluster Tauri 2 + Rust Core Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 将现有 Bun/Express/SQLite/React 的 FrpCluster 全量改造为 Tauri 2 + 纯 Rust core 的单机桌面应用，保留本地账号/RBAC、全量业务功能并支持旧库无损一键迁移，最终运行时无 Bun/Node/Express 与本地监听端口。

**Architecture:** 新建纯 Rust 库 `crates/frp-core`（不依赖 Tauri、不启动 HTTP 服务）承载全部业务、SQLite（独立 DB 线程 + rusqlite）、Reqwest、russh、批处理与监控；`src-tauri` 仅做窗口、生命周期、`core_request` IPC、引导迁移命令、原生文件对话框与 `frp:event` 事件转发。React 前端保留页面组件，只替换 `client.ts` 传输层、事件、下载、路由，并增加启动引导页。迁移期用旧 Express 作为测试 oracle 与 Rust stdio harness 做差分对比，全绿后删除旧后端栈。

**Tech Stack:** Tauri `2.13.x` / `tauri-build 2.8.x`（严格 Tauri 2，禁止 `3.0.0-alpha`）、Rust `1.100.1`、Tokio 1、rusqlite `0.44`（`default-features=false, features=["bundled","backup"]`）、Reqwest `0.12`（`default-features=false, features=["rustls-tls","json"]`，走 ring 不需要 cmake）、russh `0.67`（`default-features=false`，启用 `ring` 及必要密码/kex feature，禁止默认 `aws-lc-rs` 以免触发缺失的 cmake）、toml `0.8.23`（`preserve_order`）、serde/serde_json（`preserve_order`）/serde_yaml `0.9`、aes-gcm/sha2/scrypt/hmac/base64/subtle/rand/chrono/uuid/thiserror/tracing、tauri-plugin-dialog `2.9.x`、tauri-plugin-single-instance `2.5.x`；前端 React 18 + Vite 6 + Bun 1.4.4（仅开发工具）。

> **重要执行约束**
> - 全局规则高于技能里的提交步骤：本计划**所有 `Commit` 步骤均跳过**，绝不运行 `git commit` / `git push`。
> - 不创建额外 git worktree；直接在 `E:\github\frp-cluster` 工作区实施。执行前先确认 `git status --short`（初始干净；动工前基线 `bun test tests` 为 26 pass / 0 fail，typecheck 与 vite build 均通过）。
> - 旧 `server/`、`tests/*.test.ts` 在 M5 差分测试全部通过前**禁止删除**，作为可执行规格书与差分 oracle。
> - Cargo 编译命令遇到 PowerShell 将 stderr 进度当成 NativeCommandError 的问题时，用 `cmd /c "cargo ... 2>&1"` 或 `$ErrorActionPreference='Continue'` 读取退出码 `$LASTEXITCODE`，不要只看 PowerShell 红字。

---

## 路线与接口清单基准

现有 `/api/v1` 路由共 **60 条**，另有 `GET /api/healthz`：

| # | 行号(`server/app.ts`) | 方法与逻辑路径 |
|---|---|---|
| 1-4 | 1098-1149 | `POST /auth/login`, `POST /auth/logout`, `GET /auth/me`, `POST /auth/password` |
| 5 | 1152 | `GET /overview` |
| 6-9 | 1157-1241 | `GET/POST /clusters`, `PATCH/DELETE /clusters/:id` |
| 10-16 | 1243-1673 | `GET /nodes`, `POST /nodes/test`, `GET /nodes/import/template`, `POST /nodes/import`, `POST /nodes/discover`, `POST /nodes/deploy/plan`, `POST /nodes/deploy` |
| 17-22 | 1674-1804 | `POST /nodes`, `GET/PATCH/DELETE /nodes/:id`, `POST /nodes/:id/probe`, `GET /nodes/:id/metrics` |
| 23-26 | 1805-1855 | `GET/PUT /nodes/:id/config`, `GET /nodes/:id/config/backups`, `POST /nodes/:id/config/restore` |
| 27-30 | 1856-1902 | `GET/POST /nodes/:id/store/proxies`, `PUT/DELETE /nodes/:id/store/proxies/:name` |
| 31-34 | 1903-1952 | `GET/POST /nodes/:id/store/visitors`, `PUT/DELETE /nodes/:id/store/visitors/:name` |
| 35-38 | 1953-2012 | `POST /nodes/:id/config/visitors`, `DELETE /nodes/:id/config/visitors/:name`, `POST /nodes/:id/config/proxies`, `DELETE /nodes/:id/config/proxies/:name` |
| 39 | 2013 | `POST /nodes/:id/actions` |
| 40-46 | 2030-2093 | `GET /batch/actions`, `POST /batch/preflight`, `GET/POST /batch/jobs`, `GET /batch/jobs/:id`, `POST /batch/jobs/:id/cancel`, `POST /batch/jobs/:id/retry` |
| 47 | 2094 | `GET /topology` |
| 48 | 2099 | `GET /audit` |
| 49-50 | 2127-2152 | `GET /alerts`, `POST /alerts/:id/ack` |
| 51-54 | 2153-2207 | `GET/PUT /settings`, `POST /settings/demo/reset`, `POST /settings/demo/clear` |
| 55-56 | 2208-2285 | `GET /panel-config/export`, `POST /panel-config/import` |
| 57-59 | 2286-2346 | `GET/POST /users`, `PATCH /users/:id` |
| 60 | 2347 | `GET /events`（IPC 下由 `frp:event` 替代；路由保留返回 `{ ok: true, channel: "frp:event" }`） |

`client.ts` 传路径规则：若以 `/api/v1` 开头则剥掉该前缀；若以 `/api/healthz` 请求则原样传 `/api/healthz`，Rust 对 `/api/healthz` 和 `/healthz` 都返回 `{ ok: true, name: "FrpCluster", version: "1.0.0", time }`。

---

## M0：工程脚手架与可运行 Tauri 壳

### Task 1：Cargo workspace 与 `frp-core` 骨架

**Files:**
- Create: `Cargo.toml`
- Create: `crates/frp-core/Cargo.toml`
- Create: `crates/frp-core/src/lib.rs`
- Modify: `.gitignore`

**Step 1：编写 workspace 与依赖清单**

根 `Cargo.toml`：

```toml
[workspace]
resolver = "2"
members = ["crates/frp-core", "src-tauri"]

[workspace.package]
version = "1.0.0"
edition = "2021"
rust-version = "1.92"
license = "MIT"
```

`crates/frp-core/Cargo.toml` 依赖基线（具体小版本交给 Cargo 在指定 major/minor 内解析并锁定）：

```toml
[package]
name = "frp-core"
version.workspace = true
edition.workspace = true
rust-version.workspace = true

[features]
default = []
test-harness = []

[dependencies]
tokio = { version = "1", features = ["rt-multi-thread", "macros", "sync", "time", "net", "io-util", "fs"] }
tokio-util = { version = "0.7", features = ["rt"] }
futures = "0.3"
serde = { version = "1", features = ["derive"] }
serde_json = { version = "1", features = ["preserve_order"] }
serde_yaml = "0.9"
toml = { version = "0.8.23", features = ["preserve_order"] }
rusqlite = { version = "0.44", default-features = false, features = ["bundled", "backup"] }
reqwest = { version = "0.12", default-features = false, features = ["rustls-tls", "json"] }
russh = { version = "0.67", default-features = false, features = ["ring", "flate2", "cipher-aes-cbc", "cipher-aes-ctr", "cipher-aes-gcm", "kex-dh", "kex-ecdh", "key-ecdsa", "key-rsa", "key-encryption", "hash-sha1"] }
aes-gcm = "0.10"
scrypt = "0.11"
sha2 = "0.10"
hmac = "0.12"
subtle = "2"
base64 = "0.22"
rand = "0.8"
uuid = { version = "1", features = ["v4", "serde"] }
chrono = { version = "0.4", default-features = false, features = ["clock", "std"] }
regex = "1"
url = "2"
percent-encoding = "2"
thiserror = "2"
tracing = "0.1"
tracing-subscriber = { version = "0.3", features = ["env-filter", "fmt"] }
tracing-appender = "0.2"

[dev-dependencies]
tempfile = "3"
pretty_assertions = "1"
```

若 russh 编译提示缺少某个 crypto/kex 默认 feature，只补该纯 Rust/ring 对应 feature，禁止重新引入 `aws-lc-rs`。`src-tauri` 未创建前先只把 `crates/frp-core` 放 workspace members，Task 2 再加入 `src-tauri`，避免 `cargo test -p frp-core` 因缺 member 失败。

`.gitignore` 追加：`src-tauri/target/`、`src-tauri/gen/schemas/`、`test-tools/`、`crates/frp-core/tests/fixtures/*.tmp`。

**Step 2：最小 lib 与冒烟测试**

`crates/frp-core/src/lib.rs` 先声明空模块或最小 `pub fn version() -> &'static str { "1.0.0" }` 加单元测试。

**Step 3：验证编译通过**

Run: `cmd /c "cargo test -p frp-core --lib 2>&1"`  
Expected: 编译成功，测试通过。同时确认 `Cargo.lock` 中 `tauri` 尚未混入 3.x、reqwest/rustls 未引入 `aws-lc-sys`。

### Task 2：Tauri 2 壳、窗口配置、图标与 CLI

**Files:**
- Create: `src-tauri/Cargo.toml`, `src-tauri/build.rs`, `src-tauri/src/main.rs`, `src-tauri/src/commands.rs`, `src-tauri/src/events.rs`
- Create: `src-tauri/tauri.conf.json`, `src-tauri/capabilities/default.json`
- Modify: `Cargo.toml`（members 加 `"src-tauri"`）
- Modify: `package.json`, `bun.lock`（通过 bun add 生成）
- Modify: `vite.config.ts`
- Create: `src-tauri/icons/*`

**Step 1：安装 Tauri 2 前端包**

Run: `bun add @tauri-apps/api@^2`；`bun add -d @tauri-apps/cli@^2`  
检查 `package.json` 确认 `@tauri-apps/api` 和 `@tauri-apps/cli` 均为 2.x。

**Step 2：生成图标**

优先直接运行 `bunx tauri icon --help` 确认是否支持 SVG 输入；若不支持，用本机 Edge + `playwright-core` 写一个临时渲染脚本，将 `public/favicon.svg` 在透明背景 1024×1024 页面截图为 `test-tools/icon-1024.png`（`omitBackground: true`），再运行 `bunx tauri icon test-tools/icon-1024.png`。确保 `src-tauri/icons/icon.ico` 存在。

**Step 3：`src-tauri/Cargo.toml` 与 build.rs**

依赖：`tauri = { version = "2.13", features = [] }`（若需要 `image-png` 或 `custom-protocol` 按默认生产需求开启：`tauri = { version = "2.13", features = ["image-png"] }`）、`tauri-build = { version = "2.8", features = [] }`（build-dependencies）、`tauri-plugin-dialog = "2.9"`、`tauri-plugin-single-instance = "2.5"`、`frp-core = { path = "../crates/frp-core" }`、`serde`、`serde_json`、`tokio`、`base64`、`tracing`、`tracing-subscriber`。

`src-tauri/build.rs` 仅 `fn main() { tauri_build::build() }`。

**Step 4：`tauri.conf.json`**

要点：
- `$schema` 指向 `https://schema.tauri.app/config/2`；`productName: "FrpCluster"`、`version: "1.0.0"`、`identifier: "com.frpcluster.desktop"`。
- `build.beforeDevCommand: "bun run dev:frontend"`、`build.devUrl: "http://localhost:5173"`、`build.beforeBuildCommand: "bun run build:client"`、`build.frontendDist: "../dist/client"`。
- `app.windows`: `{ "title": "FrpCluster", "width": 1440, "height": 900, "minWidth": 1100, "minHeight": 700, "resizable": true, "fullscreen": false }`。
- `app.security.csp`: 按设计第 5 节设置生产 CSP；若 HMR 在 dev 被拦，查当前 tauri-utils 的 `devCsp` 字段支持或仅 dev 放开所需 localhost ws/connect。
- `bundle.active: true`、`targets: "all"`（或 Windows `["nsis"]` 默认）、`icon` 列出生成的 icons 文件。发布前实测 `bunx tauri build --bundles nsis`。

**Step 5：capabilities 与最小 main**

`capabilities/default.json`：
```json
{
  "$schema": "../gen/schemas/desktop-schema.json",
  "identifier": "default",
  "description": "FrpCluster default desktop capability",
  "windows": ["main"],
  "permissions": ["core:default", "core:event:default"]
}
```
注意窗口 label 默认是 `"main"`：在 `tauri.conf.json` 的 window 项显式加 `"label": "main"` 保证匹配。

`vite.config.ts`：`server: { port: 5173, strictPort: true }`，删除 `/api` proxy；保留 `build.outDir: 'dist/client'`。

`main.rs` 先初始化 `tracing`，挂载 `.plugin(tauri_plugin_dialog::init())`、`.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| { 聚焦 main 窗口 }))`、`.setup(...)` 占位 `AppCore` 状态（Task 8 替换真初始化），`.invoke_handler(tauri::generate_handler![...])`；窗口关闭/ExitRequested 调用 core shutdown。此阶段 `core_request` 可先返回 503，待 Task 9 接真 core。

**Step 6：编译壳**

Run: `cmd /c "cargo check --manifest-path src-tauri/Cargo.toml 2>&1"`  
Expected: `Finished` 无 error。

---

## M1：数据、安全、认证 RBAC、基础服务与迁移引导

### Task 3：统一错误、响应信封、JS 语义辅助函数与基础工具

**Files:**
- Create: `crates/frp-core/src/error.rs`
- Create: `crates/frp-core/src/jsutil.rs`
- Create: `crates/frp-core/src/model.rs`
- Modify: `crates/frp-core/src/lib.rs`
- Test: `crates/frp-core/tests/jsutil_and_error.rs`

**Step 1：先写失败测试**

测试用例至少覆盖：
- `now_iso()` 输出匹配 `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$` 且长度 24。
- `js_string(Some(Value::Null)) == "null"`、`js_string(None) == ""`（封装 `String(undefined)` 的显式 flag，不让 `None` 同时承担两种语义）、布尔 `"true"/"false"`、浮点 `1.0 -> "1"`。
- `js_truthy` 对 `"false"` 为 true，对 `0`、`0.0`、`""`、null、None 为 false；`js_number(Value::String(""))` 为 0，`" 12 "` 为 12，`"abc"` 为 NaN。
- `parse_tags` 数组/逗号字符串去空白去重、上限 30 与源码一致；`clamp_int` 对齐 `Math.trunc(Number(v))` 且 NaN 取默认。
- `CoreError` 转 `ApiResponse`：400 `{ error, details?, preflight? }`、500 release 消息隐藏逻辑用开关控制。

**Step 2：运行测试确认失败**

Run: `cmd /c "cargo test -p frp-core --test jsutil_and_error 2>&1"`  
Expected: FAIL（模块/函数不存在）。

**Step 3：实现**

- `CoreError { pub status: u16, pub message: String, pub details: Option<Value>, pub preflight: Option<Value> }`，`thiserror::Error`；构造器 `bad_request`, `unauthorized`, `forbidden`, `not_found`, `conflict`, `unprocessable`, `internal`；`From<rusqlite::Error>` / `From<anyhow::Error>`（不额外引 anyhow 则 `From<Box<dyn Error...>>` 或手写内部错误构造函数）。
- `ApiRequest { pub method: String, pub path: String, pub query: Map<String, Value>, pub body: Value, pub content_type: Option<String> }`；`ApiResponse { pub status: u16, pub headers: Map<String, Value>, pub body: Value }`，提供 `json(status, value)`、`text(status, content_type, filename_opt, text)` 构造器。
- 测试确认 PASS。

### Task 4：安全模块（AES-256-GCM、`.panel-key`、scrypt、限流）与跨语言向量

**Files:**
- Create: `crates/frp-core/src/security/mod.rs`
- Create: `scripts/generate-crypto-vectors.ts`（生成测试向量用，最终可归档到测试 fixture 生成说明）
- Create: `crates/frp-core/tests/fixtures/crypto_vectors.json`
- Test: `crates/frp-core/tests/security_compat.rs`

**Step 1：用旧 TS 代码生成真实向量**

`scripts/generate-crypto-vectors.ts` 导入 `server/security.ts` 的 `encryptSecret/decryptSecret/hashPassword/verifyPassword`（通过设置临时 `dataDir`/`PANEL_SECRET` 上下文）生成并写入 JSON：
- 3 组 `PANEL_SECRET` 派生密钥（含空、普通 ASCII、中文+符号）的明密文对（明文含空串不加密返回 `""`、中文、emoji、换行、引号、1KB 文本）。
- 2 组 `.panel-key`（32 原始字节文件、64 hex 文本文件）加解密向量，源 `.panel-key` 的字节 base64 一并写入 fixture。
- 3 个 scrypt 哈希（`scrypt$salt$hash`）和 1 个旧式 `salt_hex:hash_hex`。
- 另用一个 Bun `crypto.subtle`/`createDecipheriv` 独立验证 Rust 之后产出的密文格式：测试向量包含固定 IV 时的预期完整密文（Node `createCipheriv('aes-256-gcm')` 固定 iv 计算后写入 `fixedIvCiphertext`），用于字节级比对而不只是随机往返。

**Step 2：写 Rust 失败测试并运行失败**

验证：派生密钥公式、解 Node 密文、固定 IV 字节精确相等、base64url 无 `=`、`.panel-key` 三种读取/生成与持久化字节、scrypt 两种格式 verify 和错误密码 false、`hash_password` 写回 `scrypt$...`、登录限流 10 次后第 11 次 429 且窗口外恢复。  
Run: `cmd /c "cargo test -p frp-core --test security_compat 2>&1"` → FAIL。

**Step 3：实现 `SecurityContext`（Clone：`data_dir: PathBuf`, `panel_secret: Option<String>`, 内部 key cache `Arc<RwLock<...>>` 或每调用读文件简单可靠）**

- 注意 `server/security.ts` 逻辑：读取 `.panel-key` 时 `trim()` 后 64 hex 解码；否则若**原始 raw 长度**（不是 trim 后）等于 32 则用 raw；生成时写原始 32 字节。逐字节对齐。
- `encrypt_secret("")` 返回 `Ok("")`；`decrypt_secret("")` 返回 `Ok("")`；段数不为 3 报错 `密文格式无效`。
- scrypt `Params::new(14, 8, 1, 64)`；hex 解析失败或长度不匹配返回 false 不 panic。
- 测试跑至 PASS。

### Task 5：SQLite DB 工作线程、完整 Schema、行映射与事务

**Files:**
- Create: `crates/frp-core/src/db/mod.rs`
- Create: `crates/frp-core/src/db/schema.rs`
- Create: `crates/frp-core/src/db/rows.rs`
- Create: `crates/frp-core/src/model.rs`（补充完整 DTO 与内部 Row 类型）
- Test: `crates/frp-core/tests/db_schema_and_rows.rs`

**Step 1：写失败测试**

覆盖：
- 内存或临时文件库初始化后 11 张表齐全、WAL/foreign_keys/busy_timeout 生效、默认池创建。
- 重复 open 不重复插入默认池；缺 `visitors_json` 的手工旧表会被 ALTER 补齐。
- 并发 32 个 `db.run(...)` 任务各自插入/查询不串数据、事务闭包中途返回 Err 时整体回滚。
- `DbHandle` drop 后工作线程退出（channel close + join handle 收尾不悬挂）。

**Step 2：实现 `DbHandle`**

结构：
```rust
type Job = Box<dyn FnOnce(&mut rusqlite::Connection) + Send + 'static>;
#[derive(Clone)]
pub struct DbHandle { tx: tokio::sync::mpsc::UnboundedSender<Job> }
```
- `DbHandle::open(path, security_ctx) -> Result<Self, CoreError>`：用 `std::thread::Builder` 启动命名线程 `frp-db`，在线程内 `Connection::open(path)`、设置 PRAGMA、`init_schema`、`reconcile_interrupted_batches`；通过启动 oneshot 把初始化 `Result` 返回给调用方后再进入循环。`std::sync::mpsc::channel::<Job>` 在工作线程阻塞 `recv` 最简单（Tokio `UnboundedSender` 对应的 blocking_recv 也可用：`rx.blocking_recv()`）。用 `tokio::sync::mpsc::unbounded_channel()` + `while let Some(job) = rx.blocking_recv()` 即可，无需 std channel。
- `pub async fn run<F, T>(&self, f: F) -> Result<T, CoreError>`：创建 `tokio::sync::oneshot::channel()`，投递 boxed closure 包裹 `let _ = resp.send(f(conn));`；`resp.await` 失败返回内部错误。所有闭包 `'static`，捕获的数据须提前 clone 进去。
- `pub async fn tx<F, T>(&self, f: F)`：与 `run` 相同，内部用 `conn.transaction()`，闭包接收 `&Transaction`（用泛型关联闭包较复杂，直接让调用闭包接收 `&mut Connection` 并在闭包内 `let tx = conn.transaction()?` 后执行，返回前 `tx.commit()?`；回滚由 `Transaction` Drop 自动完成）。dryRun 则显式 `tx.rollback()?` 后返回已算出的统计值。

**Step 3：Schema 与 rowToDto 精确移植**

逐行对照 `server/db.ts:112-345`、`375-795`：
- 11 张表 DDL、索引、默认值、外键 `ON DELETE CASCADE`（node_states）原样。
- `row_to_node_dto`、`list_node_dtos`、`get_node_dto`、`row_to_conn_input`（解密密码/SSH 密码/私钥，并注意 `demo://` 标记与 `is_demo`）、`upsert_node_state`（部分字段更新 COALESCE/merge 语义照源码）、`insert_metric_sample`、`get_settings`/`save_settings`/`get_setting`/`set_setting`（settings JSON 存 `value_json`）、`row_to_cluster_dto`/`get_cluster_dto`/`list_clusters_dto`（默认池第一与统计字段）、`row_to_job_dto`/`get_job_dto`/`row_to_job_item_dto`、`row_to_alert_dto`、`row_to_audit_dto`、`row_to_backup_dto`、`write_audit`（`ip` 桌面默认 `"local"`）、`uuid()`、`json_parse`。
- 输出 struct 字段可选性对照 `shared/types.ts` 与 `db.ts` 实际输出键。检查 `toISOString` 时间格式和 `hasPassword`/`hasSshSecret` 只根据密文非空判断、绝不回传密文。
- 测试至 PASS。

### Task 6：`CoreError` 路由骨架、会话、RBAC、auth/users/settings/audit/healthz

**Files:**
- Create: `crates/frp-core/src/api/mod.rs`
- Create: `crates/frp-core/src/api/router.rs`
- Create: `crates/frp-core/src/services/mod.rs`
- Create: `crates/frp-core/src/services/auth.rs`
- Create: `crates/frp-core/src/services/users.rs`
- Create: `crates/frp-core/src/services/settings.rs`
- Create: `crates/frp-core/src/services/audit.rs`
- Create: `crates/frp-core/src/runtime.rs`（`RuntimeCore` 持有 db、security、session、events、broadcast、各后台服务句柄）
- Test: `crates/frp-core/tests/auth_rbac_users.rs`

**Step 1：写失败测试**

覆盖：
- 未登录请求除 `POST /auth/login`、`/api/healthz` 外一律 401 `{ error: "请先登录" }`；错误密码 401、写失败审计；10 次失败 429。
- 登录响应含 `user`（无密码哈希字段）与 `token`；`GET /auth/me` 返回 `{ user }`；logout 后 me 401。
- RBAC 表驱动测试：viewer 对任意非 GET（除 logout/改自己密码）403，admin-only `/users` 与 `PUT /settings` 对 operator/viewer 403；改角色后下一个请求立即按新角色拦截；被删除用户立即 401。
- 改密码：当前密码错误 400、新密码少于 8 位 400、成功后旧密码不能登录新密码可登录。
- 用户管理：列表、创建（用户名非空/唯一/密码长度/角色合法校验与源码一致）、重复 409、PATCH displayName/role/password（最后管理员降级或自删限制按源码实际规则移植——先读 `server/app.ts:2286-2346` 原样实现）。
- `PUT /settings` 字段校验与保存后广播事件，`GET /audit` 的 `limit/offset/status/action/q` 过滤与 `{ items, total }` 分页。

**Step 2：自定义轻量路由匹配器（无第三方路由语法风险）**

`Route { method: &'static str, pattern: &'static str, handler: HandlerFn }`。注册全部 60+1 路由；匹配算法：
1. 路径 trim 尾部多余 `/`（`/` 除外），按 `/` split；pattern 与 path 段数相等才匹配，字面段精确相等，`:param` 段非空匹配并用 `percent_decode_str(seg).decode_utf8_lossy()` 解码（`+` 不变）。
2. 优先级按 pattern 静态段数量降序、参数段数量升序、注册顺序稳定排序（排序只执行一次构造 Vec 后固定），保证 `/nodes/test` 先于 `/nodes/:id`。
3. 参数名按 pattern 中顺序收集 `Params = HashMap<String, String>`；若路由不存在返回 404 `{ error: format!("接口不存在：{} {}", method, path) }`（源码 `app.ts:2355` 格式）。

`RuntimeCore::handle(req: ApiRequest) -> ApiResponse`：
- 解析 query 为 `Map<String, Value>`（字符串值），供 handler 用 `qstr` 读取。
- `/auth/login` 与 `/api/healthz` 在鉴权前；其余先取当前 session token→校验 24h exp→`db.run` 查 userId 对应 user（不存在/过期 401）→ 执行 RBAC → 分发。每次 handler 接收 `RequestContext { user: Option<UserDto>, session_token: Option<String>, params: HashMap<String,String> }`。
- 提供 `pub(crate) fn require_user(&ctx) -> Result<UserDto, CoreError>` 与 `require_role` 辅助。

**Step 3：运行测试至全部 PASS，跑 clippy 确认新模块零警告。**

### Task 7：可选分组（clusters）与节点基础 CRUD

**Files:**
- Create: `crates/frp-core/src/services/groups.rs`
- Create: `crates/frp-core/src/services/nodes.rs`
- Modify: `crates/frp-core/src/api/mod.rs`
- Test: `crates/frp-core/tests/groups_and_node_crud.rs`

**Step 1：写失败测试**

移植 `tests/groups.test.ts` 中分组/默认池/解散回迁/路由场景，并补节点 CRUD 校验：
- 新建分组同名 409、内置默认池名 409、默认池不可删 400/不可重命名 400、不可与其它分组重名。
- 分组下有节点删除返回 409 且提示数量；`?moveToDefault=true` 或 `?force=true` 把节点迁回默认池后删除；空分组直接删。
- 未传 group 的节点归默认池；`group`/`groupId`/`clusterId` 兼容 ID 或名称（见 `resolveClusterForNode`），导入模式按名自动建组。
- 节点名校验（非空、≤120）、kind 只能 frps/frpc、endpoint 归一化与 SSRF 校验、`timeoutMs` clamp 1000..30000 默认 6000、`serverPort` null 或 1..65535、`upstreamNodeId` 必须是已存在 frps、SSH 开启时 configPath/serviceName 白名单、`tags` 处理、`UNIQUE(endpoint, kind)` 冲突 409。
- PATCH 空密码/空 SSH 密码保留旧密文，提供非空新密码才重加密；DELETE 清理节点与 node_states（外键 cascade）；写审计与广播 `nodes`/`overview`。
- 注意 `POST /nodes` 源码保存后异步探测：本任务先把探测调用收口到 `NodeProbeTrigger`（RuntimeCore 上的 trait/函数句柄，M2 接 `frp::service` 真实探测，M1 测试注入立即成功 stub）。这样 handler 与异步探测彻底解耦，避免 M1 依赖未完成的 HTTP adapter。

**Step 2：读源码精确范围后实现**

先读：`server/app.ts:202-450`（`enrichSshDeployBody` 除外可后读）、`1243-1282`、`1674-1785`；`server/db.ts:369-494`。

**Step 3：测试跑 PASS。**

### Task 8：加密迁移、旧库 fixture 与 `AppCore` Bootstrap 状态机

**Files:**
- Create: `crates/frp-core/src/migrate.rs`
- Create: `crates/frp-core/src/core.rs`（外层 `AppCore`：状态机 + RuntimeCore 槽位）
- Modify: `crates/frp-core/src/lib.rs`
- Create: `scripts/generate-legacy-db-fixture.ts`
- Create: `crates/frp-core/tests/fixtures/legacy_keyfile.db.b64`、`legacy_secretkey.db.b64`（由脚本生成后写入文本 base64 fixture 便于 git diff/跨平台）
- Test: `crates/frp-core/tests/migration_and_bootstrap.rs`

**Step 1：生成真实 Node 旧库 fixture**

脚本用 `server/db.ts` 的 `openDatabase` 与 `security.ts` 的 `configureSecurity`/`encryptSecret` 及 seed 数据造库：
1. 生成独立 `dataDirA`（`.panel-key` 模式）：建 2 个用户（admin scrypt + operator）、1 个非默认分组、frps/frpc 节点（含管理密码、SSH 密码、SSH 私钥，部分含 emoji/特殊字符）、config_backups、audit_logs、metric_samples、settings（设 `demoEnabled=false`）、修改角色/密码哈希，并插入 `node_states`；关掉 db 确保 checkpoint，再构造另一个带未 checkpoint WAL 的副本（开 WAL、插入一行后不 checkpoint 关闭第二连接保留 `-wal`，直接拷贝 db+wal 或先不关闭用 SQLite Backup 生成带 WAL 场景——最稳是生成关闭后的干净库，再用一个常驻连接制造 `-wal` 未合并期间用 `VACUUM INTO`？不行会合并。正确做法：主进程开 db 写一行、关闭前另开只读连接或直接保留 `wal_autocheckpoint=0` 复制 `db` 与 `-wal` 两个文件到 fixture 压缩 zip/base64 JSON）。用 JSON fixture 存 `{ "frpmesh.db": base64, "frpmesh.db-wal": base64?, ".panel-key": base64? }`，测试运行时解到临时目录，100% 可复现且能测试 WAL。
2. `dataDirB`（`PANEL_SECRET` 模式）：设 `panelSecret` 加密，且目录里**不存在** `.panel-key`；含 frpc SSH 密钥。

**Step 2：写失败测试并跑失败**

测试：
- 未初始化时 `AppCore` 处于 Bootstrap，`core_request` 返回 503，源目录检测返回候选列表。
- `.panel-key` 库无密码一键迁移：原库/`-wal`/`.panel-key` 字节 SHA256 与 mtime 不变；目标库能用 `admin` 原密码登录，旧密码可解密拿到预期明文；目标 `.panel-key` 与源不同但密文已重封装为新版；目标无演示种子新增、不启动监控前状态干净。
- `PANEL_SECRET` 库：不带 `panelSecret` 返回明确失败且目标仍 Bootstrap；带正确 `panelSecret` 成功，Rust 目标运行期把 `panel_secret` 置为 None（只用本地新 `.panel-key`），重启 `AppCore` 后能直接解密全部节点凭据。
- 错误 `panelSecret` 或损坏源库：目标 `.migrating` 临时文件与 `.panel-key.tmp` 清理，目标正式库未生成，源库不变。

**Step 3：实现迁移与 `AppCore`**

- `AppCore::new(config: CoreConfig) -> Arc<Self>` 不阻塞：检查 `<data_dir>/frpmesh.db` 是否存在；存在则同步（或 `async fn open` 在 Tauri setup 里 block_on）打开正式库构建 `RuntimeCore` 进入 Running；不存在则 Bootstrap。测试/桌面启动都提供 `AppCore::open_initial(config).await` 和 `AppCore::bootstrap_status()`。
- 迁移实现要点：
  - 源只读连接必须在同一个 `spawn_blocking` 闭包内从 open 到 close 用完，不跨线程移动 `Connection`（`rusqlite::Connection` 是 `Send` 但不保证跨线程句柄限制，放闭包内最安全）。使用 `rusqlite::backup::Backup::new(&src_conn, &mut dst_conn)` 执行 `.run_to_completion(...)` 或分页 step（查 rusqlite 0.44 API 签名）。
  - 试解顺序：显式 `panelSecret` 非空先试；若存在任一非空密文试解失败且源目录有 `.panel-key`，用 `.panel-key` 上下文重试一次；全部通过才进入写回事务。
  - 更新列仅 `password_enc`, `ssh_password_enc`, `ssh_key_enc`；保持其余字段和 ID 不变。检查源列名以 `PRAGMA table_info(nodes)` 读取确保兼容（现有 DDL 是这三个名字）。
  - 文件 rename 在 Windows 目标不存在时直接 `fs::rename(tmp, target)`；目标 `.panel-key` 先写 `.panel-key.tmp` flush，落盘顺序先 db 后 key 或反过来均可，失败清理；成功后打开正式库并构建 `RuntimeCore`。
- `RuntimeCore` 启动监控通过 trait/回调或 M4 接真 `MonitorHandle`；用 `OnceLock`/内部可填充句柄避免循环依赖。

---

## M2：FRP HTTP、TOML、协议定义、节点运维与拓扑

### Task 9：TOML 模块（保留 Datetime 与顺序）

**Files:**
- Create: `crates/frp-core/src/frp/mod.rs`, `crates/frp-core/src/frp/toml.rs`
- Test: `crates/frp-core/tests/toml_compat.rs`

**Step 1：生成 Node `@iarna/toml` 对照向量**

写脚本对包含 datetime、多级嵌套、数组、proxies/visitors 合并、嵌套 `<type>` 子块、`__delete`/`_remove`、`mergeListByName=false` 的输入输出 JSON 语义快照，存 `tests/fixtures/toml_vectors.json`。

**Step 2：写失败测试并跑失败**

覆盖 `tests/protocols.test.ts` 与 `tests/server.test.ts` 的 TOML 断言：往返、日期时间仍无引号、深合并跳过 null、按 name 合并与删除、`__delete`/`_remove` 字段最终清除、normalize 回调拍平、语义校验报错中文消息。  
Run: `cmd /c "cargo test -p frp-core --test toml_compat 2>&1"` → FAIL。

**Step 3：实现**

- 核心数据结构用 `toml::Value`（开启 `preserve_order` 后 Table 用 IndexMap），不要先转 JSON 再转回以免 Datetime 被加引号变普通字符串。
- `parse_toml(&str) -> Result<toml::Value, String>` 错误前缀 `TOML 解析失败：...`；`stringify_toml(&toml::Value) -> Result<String, String>`；`json_to_toml(Value) -> toml::Value` 供 JSON patch 转 TOML（null 跳过），`toml_to_json(&toml::Value) -> Value` 供接口返回与 DTO 合并。
- `deep_merge_toml(&toml::Value, &toml::Value)`、`deep_merge_client_toml(base, patch, opts)`（normalize 回调用 Rust closure `Option<&dyn Fn(&toml::Table, bool) -> toml::Table>` 或简单返回 `Value` 参数化，避免 trait object 生命周期复杂）。
- `validate_client_toml_semantics(&toml::Value) -> Result<(), String>` 严格照 `definitions.ts` 中的同名逻辑。

### Task 10：代理与 Visitor 定义模块

**Files:**
- Create: `crates/frp-core/src/frp/definitions.rs`
- Test: `crates/frp-core/tests/definitions_compat.rs`

**Step 1：通读 `server/frp/definitions.ts`（527 行）全部内容，写失败测试**

直接逐条翻译 `tests/protocols.test.ts` 前段的 `definitions` 断言为 Rust 测试（8 种 `PROXY_TYPES`、3 种 `VISITOR_TYPES`、校验、扁平化、嵌套化、DTO 归一化、去重/保留规则），并导出与 TS 同名的 Rust 函数：
`PROXY_TYPES`/`VISITOR_TYPES` 常量、`validate_proxy_definition`、`build_proxy_definition`、`validate_visitor_definition`、`build_visitor_definition`、`flatten_proxy_definition`、`flatten_visitor_definition`、`extract_proxy_flat`、`proxy_to_toml_item`、`visitor_to_toml_item`、`proxy_dto_from_definition`、`normalize_visitor_dto`。

**Step 2：实现并跑测试至 PASS**（输出尽量用 `serde_json::Value`/`Map` 保持动态代理字段原样透传，强类型外层字段单独 struct）。

### Task 11：FRP HTTP 客户端与 v1/v2 Adapter

**Files:**
- Create: `crates/frp-core/src/frp/http_client.rs`
- Create: `crates/frp-core/src/frp/adapter.rs`
- Test: `crates/frp-core/tests/frp_adapter.rs`

**Step 1：搭本地 mock HTTP/HTTPS 测试服务器并写失败测试**

使用 `tokio::net::TcpListener` + 手写最小 HTTP/1.1 responder（仅测试用约 120 行即可支持任意 method/path/header/body、状态码、延迟、记录请求日志），避免为测试拉入额外重型框架；HTTPS 自签名用测试固定 cert/key（`rcgen` dev-dependency 生成或内嵌测试 PEM）。覆盖：
- Basic Auth 头、超时范围、禁用重定向（mock 302 到元数据 IP 也不跟随）、SSRF 黑名单、tlsSkipVerify true/false。
- `parseFrpResponseText` 各分支（`code/msg`、嵌套 JSON 字符串 msg、纯 TOML、空响应、非 200 code）。
- frps V2 分页（>200 条跨页、10 页上限、V2 404/报错回退 V1）、`proxyTypeCount` + 8 类型并发与按 name 去重、snake/camel 字段兼容、客户端字段兼容、离线状态映射。
- frpc `/api/status` 分组、Store proxies 404 与 200、补入 disabled Store 项、`/api/config` TOML 合并密钥与文件 Visitor、`/api/store/visitors` 404 与 200、Store 覆盖同名文件 Visitor、配置 PUT 的 content-type 与 body、reload/stop 请求。

**Step 2：实现**

- `FrpHttpClient` 内含两个缓存 `reqwest::Client`（普通 TLS 与 insecure，均 `.no_proxy().redirect(Policy::none())` 构建一次复用连接池），每次请求 `RequestBuilder::timeout(Duration::from_millis(ms))` 加 Basic Auth。读取 body bytes 后按 UTF-8 lossy 转字符串，严格走超时与外部 `CancellationToken` `tokio::select!` 分支。
- `normalize_base_url` 去掉尾部所有 `/` 保留源地址字符串行为与 `httpClient.ts:66-69` 一致（返回 `endpoint.trim().replace(/\/+$/, '')`，不是 `Url::to_string()` 规范化——避免默认端口或路径格式差异！）保留这个细节。
- `collect_frps_http`、`collect_frpc_http`、`normalize_frps_proxy`、`is_proxy_online_status` 输出结构对照 `adapter.ts` 与 `server.test.ts`/`protocols.test.ts`。先完整通读 `server/frp/adapter.ts` 851 行再写实现，禁止凭猜测写接口字段。

### Task 12：`frpcAdmin` Rust 移植与随机向量差分

**Files:**
- Create: `crates/frp-core/src/frpc_admin.rs`
- Create: `scripts/generate-frpcadmin-vectors.ts`
- Create: `crates/frp-core/tests/fixtures/frpcadmin_vectors.json`
- Test: `crates/frp-core/tests/frpc_admin_compat.rs`

**Step 1：读取 `shared/frpcAdmin.ts` 全部代码与 `tests/admin-tunnel.test.ts`。**  
除翻译 `tests/admin-tunnel.test.ts` 所有断言外，生成脚本随机生成 200 组 clients + proxies（含 IPv6、0.0.0.0、不同 clientId 同 user、命名非标准隧道、http/https customDomains/subdomain、模板占位符组合），调用真实 TS 函数输出序列化结果 JSON 作为 golden fixture。

**Step 2：实现 Rust 同名逻辑并对 200 组 golden 做精确断言，跑至全 PASS。**  
前端 `DiscoverClientsModal.tsx` 继续 import `shared/frpcAdmin.ts`，无漂移风险由 golden 测试保证。

### Task 13：`frp/service`、完整节点详情/配置/Store/Visitor/动作/发现与拓扑

**Files:**
- Create: `crates/frp-core/src/frp/service.rs`
- Create: `crates/frp-core/src/services/node_ops.rs`
- Create: `crates/frp-core/src/services/topology.rs`
- Create: `crates/frp-core/src/demo/mod.rs`（先定义接口与临时未启用分支，Task 18 完整实现）
- Modify: `crates/frp-core/src/services/nodes.rs`, `src-tauri` 探测触发接线、`api/mod.rs`
- Test: `crates/frp-core/tests/node_ops_and_topology.rs`

**Step 1：写失败测试**

覆盖：
- `POST /nodes/test`（预览与 nodeId 已存密码继承，出错时按源码返回 `{ ok:false, latencyMs:null, version:'', capabilities:{}, message }` 200）。
- `GET /nodes/:id` 成功与失败时返回最近缓存 + 错误信息（均 HTTP 200）；frps `clients[]` 补齐纳管信息（`managedNodeId`、`managedNodeName`、`suggestedEndpoint`、`viaFrps`、`adoptNote`、`adminCandidates`）。
- 配置读写（frpc API、SSH fallback/必须 SSH 条件、TOML 语义 400、写前自动备份、远端备份命令、`reload`/`restart`、恢复备份 404 校验、备份列表按时间/rowid 顺序与 DTO 字段）。
- Store proxies 未开启 `{ enabled:false, proxies:[] }`；CRUD 校验 name/type/单协议块；Visitor 局部 PUT 先读旧项合并、强制 URL name、XTCP protocol 校验；配置内 proxy/visitor 按 name 新增/部分合并与删除（不存在 404），默认 `reload=true`。
- `POST /nodes/:id/actions`（`reload/stop/restart/clearOffline` 能力检查 422 或 400 按源码）、`POST /nodes/discover`（参数校验、隧道候选、addressTemplate 分支）、节点过滤查询 `kind/status/clusterId/groupId/tag/q`。
- 拓扑测试：泳道（空组不出泳道、默认池空不出泳道）、entry id、跨组 frpc 归真实上游泳道、未纳管 client 生成 `disc-` 节点与 metadata、聚合 service 节点（最多 50 proxies、代表端口 label）、边状态与 `TopologyNode`/`TopologyEdge` 全部字段。

**Step 2：实现**

先完整通读 `server/frp/service.ts`（700 行）、`server/topology.ts`（607 行）与 `server/app.ts:1409-1673`、`1786-2029`。在 service 层用一个 `demo::handle_*(...)` 分发处理 `conn.is_demo || endpoint.starts_with("demo://")` 分支，Task 18 填充真实沙箱。

---

## M3：SSH、部署、升级与 15 种批量动作

### Task 14：SSH 执行器抽象、russh 实现与远端配置助手

**Files:**
- Create: `crates/frp-core/src/ssh/mod.rs`
- Create: `crates/frp-core/src/ssh/russh_client.rs`
- Test: `crates/frp-core/tests/ssh_commands.rs`

**Step 1：写失败测试**

纯函数测试先覆盖 `assert_safe_config_path`、`assert_safe_service_name`、`shell_quote`（单引号嵌套）、`exec_checked` 非零码错误、读配置 `cat -- <q>`、写配置 `cp -- ... .bak-<ts>` + `echo <base64> | base64 -d | [sudo -n] tee ... >/dev/null`、重启 `[sudo -n] systemctl restart <svc>`。  
运行时测试用 `MockSshExecutor`（记录命令、可配置返回队列）与 `russh` server feature 或在开发期连现有 `ssh2.Server`（见差分 harness）测试真实密码/私钥认证、stdout/stderr 分离、非零退出码、超时取消。russh server 在 dev-dependencies 需给 russh 额外开 server 相关 feature（若编译需要），不想开则用 Node `ssh2.Server` 集成测试脚本作为集成测试。

**Step 2：通读 `server/ssh.ts` 剩余部分（121-170 行）与 `tests/server.test.ts` 中 SSH 测试后实现**

`RusshExecutor` 实现：
- `SshOptions { host, port, username, password, private_key, passphrase, timeout_ms }`。
- `connect` 包在 `tokio::time::timeout` 内；`check_server_key` 恒 true（对齐 ssh2 默认）。
- 私钥：用 `russh::keys::decode_secret_key(pem_str, passphrase)`（核实 russh 0.67 具体函数名与返回类型；密码场景调用 `authenticate_password(user, pass)`，私钥用 `PrivateKeyWithHashAlg::new(Arc::new(key), handle.best_supported_rsa_hash().await?.flatten())`）。
- `channel.exec(true, command)` 后循环 `channel.wait()` 收集 `ChannelMsg::Data`（stdout）、`ChannelMsg::ExtendedData`（stderr）、`ChannelMsg::ExitStatus`（退出码）；整个 exec 包 `timeout(timeout_ms)`，超时/取消时 drop channel 并 `handle.disconnect(...)` 尽力关闭，错误文案 `SSH 命令执行超时（<ms>ms）` 与源码一致。

### Task 15：SSH 一键部署与批量升级

**Files:**
- Create: `crates/frp-core/src/deploy/mod.rs`
- Create: `crates/frp-core/src/upgrade/mod.rs`
- Modify: `crates/frp-core/src/api/mod.rs`（接 `/nodes/deploy/plan`、`/nodes/deploy`）
- Test: `crates/frp-core/tests/deploy_and_upgrade.rs`

**Step 1：写失败测试**

翻译 `tests/server.test.ts` 中所有 deploy / upgrade 纯函数与流程测试（golden 命令与 TOML 比对），加路由测试：
- `/nodes/deploy/plan` 不发 SSH、不写 DB；参数非法 400；生成 TOML/下载地址/endpoint/警告与 Node 一致。
- `/nodes/deploy` 正常（mock SSH executor 注入）自动纳管（`autoAdopt` 默认 true 与 false）、`kind` 缺省或非法、upstream frpc 自动补齐 `serverAddr/serverPort/upstreamNodeId`（`app.ts:203-241 enrichSshDeployBody`）；执行失败返回 status 200 `ok:false` 且不插节点；审计 `node.deploy`。
- 升级版本规范化、arch 映射、ExecStart 提取、下载 URL 模板所有分支、安装命令回滚路径、演示节点成功/离线失败、未开启 SSH 预检跳过；`useSudo` 继承。

**Step 2：完整通读 `server/frp/deploy.ts`（831 行）与 `server/frp/upgrade.ts`（490 行）后逐函数实现。**

注入点：`RuntimeCore` 持有 `Arc<dyn SshExecutor>`（生产为 `RusshExecutor`，测试替换 `MockSshExecutor`）。

### Task 16：15 种批量动作、预检与异步执行器

**Files:**
- Create: `crates/frp-core/src/batch/mod.rs`（`BATCH_ACTIONS`、options、模板、deepMergePlain、模板生成、preflight）
- Create: `crates/frp-core/src/batch/runner.rs`（`BatchRunner`、worker pool、controls、counts、broadcast throttle）
- Modify: `crates/frp-core/src/api/mod.rs`（7 个 `/batch` 路由）
- Test: `crates/frp-core/tests/batch_suite.rs`

**Step 1：写失败测试**

- `BATCH_ACTIONS` 15 项元数据与源码序列化一致（可从 TS 导出 golden JSON 比对）。
- `renderTemplateString`、`deepMergePlain`、`buildStoreProxyFromTemplate`（form/template 模式、index 从 1/0、端口步长、名称清洗 `[A-Za-z0-9_-]` 与回退、tcpmux 默认、stcp/sudp/xtcp secretKey 生成一次、Visitor secretKey 不随机）。
- 15 种动作 preflight 各分支：kind 限制、Store/SSH/configRead 能力、参数校验失败原因、角色/跳过统计；`eligible===0` 创建返回 400 且 `body.preflight` 完整（注意源码 `HttpError` 第三个参数 `{ preflight }` 被错误中间件同时放 `details` 还是只放 `preflight`：看 `app.ts:2379-2386`，`err.details` 若传了 `{preflight}` 会同时有 `details` 和 `preflight`！逐字节按源码行为复现：`startJob` 源码 `new HttpError(400, msg, { preflight })` 设了 `details={preflight}`，因此 Express 响应**同时包含 `details: { preflight }` 与顶层 `preflight`**！实现 `CoreError::with_preflight` 时保留这个双重字段）。
- 执行器：`concurrency` 并行度峰值不超设定、`dryRun` 不调用后端且不改节点、`timeoutMs` 触发失败/重试、`retryCount` 次数准确且 `attempt` 记录、`stopOnError` 剩余 skipped、`cancel` 中断 HTTP/SSH 并标 cancelled、`retry` 只重跑 failed 且 `parentJobId` 正确、计数 SQL 精确、审计写入、关闭时取消任务。

**Step 2：通读 `server/batch.ts` 全部 1441 行后分三段实现**

1. 纯函数/模板/preflight（对应 `batch.ts:229-723`）→ 先跑纯函数测试。
2. 元数据与 job 创建/读取/列表/详情（`batch.ts:56-219, 699-1088, 1333-1407`）→ 路由测试。
3. 单动作执行 `runAction`（`batch.ts:1089-1332`）与超时取消桥 → 执行器测试。  
`BatchRunner` 内部状态：`controls: Mutex<HashMap<String, JobHandle { cancel: CancellationToken, finished: watch::Receiver<bool> }>>`、`closed: AtomicBool`、`broadcast_timer` 用 `tokio::sync::Mutex<Option<JoinHandle<()>>>` 实现与原代码一致的延迟合并广播。

---

## M4：监控告警、演示沙箱、总览与导入导出

### Task 17：MonitorService、指标速率与告警

**Files:**
- Create: `crates/frp-core/src/monitor.rs`
- Create: `crates/frp-core/src/services/alerts.rs`
- Modify: `crates/frp-core/src/runtime.rs`, `src/api/mod.rs`（`/alerts`）
- Test: `crates/frp-core/tests/monitor_alerts.rs`

**Step 1：写失败测试**

- `upsertActiveAlert` 去重更新 changed=true/false、自动 resolve、再次触发新建；`POST /alerts/:id/ack`（不存在 404、已处理状态行为按源码）、`GET /alerts?status=` 排序（空 status 时 active+acked 优先）。
- `refreshAll` 并发上限 6、in-flight 全局合并（同时调两次只采一轮）、单节点 `refreshNode` 共享同一个 Future、失败不拖垮其他 worker；`cleanupMetrics` 按小时保留删除旧样本。
- `computeRates` 首次无样本与有上次样本差值公式（含时间差非法/非正保护）完全按 `monitor.ts:203-394`。
- 设置修改轮询周期后 timer 重排（广播设置更新时唤醒 monitor watch channel），关闭后不再触发采集。

**Step 2：通读 `server/monitor.ts` 全 394 行后实现。**  
单节点共享 Future 做法：`DashMap` 或 `std::sync::Mutex<HashMap<String, futures::future::Shared<...>>>` 存共享 Future；需先用 `futures::future::BoxFuture<'static, RefreshResult>`，共享克隆后 `.await`，原 future 完成时在 map 中按 key 移除（用执行包装 future 自清理或完成后 remove，保证只清理自己那一代 entry）。

### Task 18：演示沙箱与种子数据

**Files:**
- Create: `crates/frp-core/src/demo/catalog.rs`（生成目录、TOML、hash/mulberry32）
- Create: `crates/frp-core/src/demo/runtime.rs`（快照、缓存、CRUD、配置、动作、升级模拟）
- Create: `crates/frp-core/src/demo/seed.rs`（预置分组/节点与 seed/reset/clear/clearDemoMemoryRegistry）
- Modify: `crates/frp-core/src/frp/service.rs` 中所有 demo 分支改为真实现；`src/api/mod.rs` 接 `/settings/demo/reset`、`/settings/demo/clear`；设置 `demoEnabled` 联动逻辑
- Create: `scripts/generate-demo-golden.ts` 与 `crates/frp-core/tests/fixtures/demo_golden.json`
- Test: `crates/frp-core/tests/demo_sandbox.rs`

**Step 1：生成 Node 演示 golden**

用 TS 调用 `hashString`、`mulberry32` 前若干输出、`asciiSlug`、`deriveClientId/User`、`generateDemoFrpcCatalog`、`generateDemoToml`，以及在临时库跑 `seedDemoData` 后导出 `listNodeDtos`（排序去时间差字段后保留结构）和几组 `collectDemoRuntime` 关键 summary/catalog（随机时间漂移部分单独处理）。写 Rust golden 测试先跑失败。

**Step 2：通读 `server/demo.ts`（1219 行）与 `server/seed.ts`（435 行）完整实现**

特别注意：
- JS `hashString` 的按位运算与 `mulberry32` 的 `Math.imul`、`t ^= t + Math.imul(t ^ (t >>> 7), t | 61)`、`((t ^ (t >>> 14)) >>> 0) / 4294967296` 必须用 `u32` wrapping 运算逐步一致（先在 golden 测试里把前 20 个随机浮点与 hash 值对到完全相等）。
- 内存注册表（如离线/停止标记）在 Rust 用 `Arc<Mutex<HashMap<String, ...>>>` 挂在 `RuntimeCore` 的 `DemoState` 中，不用全局 static 以免测试互相污染（若源码有跨调用共享需求，按 `dbPath`/实例 key 隔离或直接挂在实例上）。
- 设置 `demoEnabled` 关闭再开启、banner 行为、清空演示只删 `is_demo=1` 节点与空闲演示分组、保留默认池。
- 跑至 golden 与功能测试全部 PASS。

### Task 19：总览、面板 JSON/YAML 导入导出与节点批量导入/模板

**Files:**
- Create: `crates/frp-core/src/services/overview.rs`
- Create: `crates/frp-core/src/panel_config.rs`
- Create: `crates/frp-core/src/services/imports.rs`
- Modify: `crates/frp-core/src/api/mod.rs`（`/overview`、`/panel-config/export`、`/panel-config/import`、`/nodes/import`、`/nodes/import/template` 全部接入）
- Test: `crates/frp-core/tests/overview_import_export.rs`

**Step 1：写失败测试**

- 直接翻译 `tests/panel-config.test.ts`（462 行）全部单元与集成测试为 Rust 测试：JSON/YAML 解析与格式、schema/version 校验、导出排除演示/账号/审计/指标、默认不含密与 `includeSecrets` 仅 admin、文件名正则与 headers、增量 upsert 不清空密码、upstream 两遍解析与 warning、settings 权限跳过与字段校验、dryRun 完整回滚（包括自增主键副作用避免影响？sqlite AUTOINCREMENT 在事务回滚后 sequence 也回滚，OK）且**无审计无广播**、正式导入审计与广播。
- 节点批量导入：翻译 `tests/server.test.ts` 和 `app.ts:1282-1408` 中 CSV/JSON 解析、模板字节、别名映射、分组名自动建组与默认池兜底、200 条上限、upsert 规则、autoProbe+skipUnreachable 只删本次新建节点。
- 总览：移植 `buildOverview`（先读 `app.ts:900-1043`）并验证 hours 分桶、协议/版本分布、集群 health、alerts/recentJobs/active 计数。

**Step 2：实现并跑全部测试 PASS。**

### Task 20：路由全量注册与覆盖审计

**Files:**
- Create: `crates/frp-core/tests/route_coverage.rs`
- Modify: `crates/frp-core/src/api/mod.rs`（补齐遗漏路由）

**Step 1：写表驱动测试列出全部 60 个 `/api/v1` 路由 + `/api/healthz`。**  
断言每个路由都已注册（未登录时除 login 外返回 401 而非 404；登录后传空 body 不得返回「接口不存在」），并测试 10 个最易冲突的路径匹配顺序（`/nodes/test`、`/nodes/import/template`、`/nodes/deploy/plan`、含 `%2F`/`+`/中文的 `:name` 参数等）。  
Run: `cmd /c "cargo test -p frp-core --test route_coverage 2>&1"` → PASS。

---

## M5：差分对齐与前端/原生桥切换

### Task 21：测试 Harness（stdio JSON-lines）与全链路差分测试

**Files:**
- Create: `crates/frp-core/src/bin/test_harness.rs`（`#[cfg(feature = "test-harness")]` 或在 `Cargo.toml` 配 `[[bin]] name="test-harness" required-features=["test-harness"]`）
- Create: `scripts/test-mocks.ts`（复用并提炼 `tests/server.test.ts` 中的 mock frps/frpc HTTP/HTTPS 路由与 `ssh2.Server`，独立进程监听随机端口并打印 JSON 端口配置）
- Create: `scripts/diff-harness.ts`（Bun 执行，仅开发期存在，M6 清理旧 server 前删除）
- Create: `scripts/extract-contract-tests.ts` 或按 `tests/server.test.ts` 操作序列整理的差分场景清单

**Step 1：实现 stdio harness**

每行读入 JSON `{ id, action: "request"|"login"|"reset" , method?, path?, query?, body?, contentType? }`（独立 tokio stdin lines 循环、每行 spawn task 并发处理以支持后台任务轮询，输出写 `Arc<tokio::sync::Mutex<Stdout>>` 加行锁防串行）：
- 初始化环境变量参数 `--db <tempPath> --data-dir <tempDir> --seed-demo <0|1> --admin-password ...`，通过同一个共享 mock 配置设置节点 endpoint 或直接在两侧执行相同的 `POST /nodes`。
- 响应每行 `{ id, ok: true, response: ApiResponse }` 或引导状态接口；支持退出命令。

**Step 2：实现 Bun 差分驱动**

对比函数 `normalize(value, state)`：
- 收集任意符合 UUID 正则的字符串按首次出现映射为 `"$uuid:N"`；ISO 时间字符串替换 `"$time"`；指定忽略路径（如 latencyMs 非确定值允许 0..5000 整数且类型相同）；其余字段、键是否出现、数组顺序、字符串（含中文报错）严格相等。
- 两侧各跑完整场景脚本：登录/失败登录/改密/登出、三角色 RBAC、分组增删改与回迁、节点 CRUD/测试连接/发现/详情/配置/备份恢复/Store/Visitor 增改删/actions、批量 preflight/15 动作 dryRun/可安全执行项/详情/取消/重试、拓扑、总览、审计筛选、告警列表与 ack、设置与演示开关（demo reset/clear 若 golden 允许时间归一）、面板配置 JSON/YAML 导出（含 includeSecrets true/false）/导入 dryRun 与正式导入、CSV/JSON 导入与模板。  
**验收门槛：输出 `0 unexplained diffs`。** 若 Node 与 Rust 出现差异，判断是 Rust bug 还是 Node 中时间/随机不稳定项；只能修 Rust 或在证明确属非确定字段后加入白名单并写明原因。

### Task 22：Tauri `commands.rs`、事件转发、原生保存与单实例接线

**Files:**
- Modify: `src-tauri/Cargo.toml`
- Modify: `src-tauri/src/main.rs`
- Modify: `src-tauri/src/commands.rs`
- Modify: `src-tauri/src/events.rs`
- Test: `src-tauri/src/commands.rs` 内 Rust 单元测试（纯文件名清洗、Content-Disposition 解析、写文件原子替换）

**Step 1：写 Rust 命令**

- `core_request(state: tauri::State<'_, Arc<AppCore>>, request: CoreRequestInput) -> Result<ApiResponse, CoreError>`（或直接返回 `ApiResponse` 不 reject，按设计统一 resolve；`CoreError` 也实现 Serialize 仅备用）。
- 引导命令：`bootstrap_status`、`inspect_legacy_source`、`run_legacy_migration`、`initialize_fresh_database`，参数 snake_case 或 camelCase？Tauri 默认 JS 参数 camelCase 映射 Rust snake_case 参数；在命令函数上用 `#[tauri::command(rename_all = "camelCase")]` 保证稳定，输入 struct 字段加 `#[serde(rename_all = "camelCase")]`。
- `save_export_file(app: tauri::AppHandle, input: SaveExportInput) -> Result<SaveExportResult, String>`：
  - 文件名做 basename 清洗（去路径分隔符与控制字符，空则 `export.txt`）。
  - 在 `tokio::task::spawn_blocking`（或 dialog async callback + oneshot，查 dialog 2.9 API：`app.dialog().file().set_file_name(...).blocking_save_file()` 在 blocking 线程调用）打开原生保存框；若用户取消返回 `{ saved: false, path: None }`；否则 base64 解码并用临时文件 rename 写入目标路径，返回实际保存路径。
- 提供 `pub async fn write_export_to_path(path: &Path, bytes: &[u8]) -> io::Result<()>` 供不弹对话框的单测直接测试。
- `src-tauri` setup 中读取 `FRPCLUSTER_DATA_DIR` 环境变量覆盖默认 `app.path().app_local_data_dir()`（方便 E2E 与冒烟隔离数据目录，文档说明这是可选高级覆盖），创建目录并打开日志 appender（非阻塞 writer guard 存入 managed state 防提前 drop）。把 `AppCore` Arc 存 managed state，并启动事件桥任务（订阅 core broadcast → `app.emit("frp:event", event)`）。
- 生命周期：`RunEvent::ExitRequested` 时调用 `core.begin_shutdown()`，并触发取消 token；确保 Tokio runtime 不被提前销毁导致后台 sqlite 线程卡死。为防退出时 `async_runtime().block_on` 死锁，在 `RunEvent::Exit` 前通过独立线程 + oneshot 等待有限超时（如 5s）完成 shutdown。

**Step 2：编译与冒烟**

Run: `cmd /c "cargo check --manifest-path src-tauri/Cargo.toml 2>&1"` → PASS。  
随后在 M5 前端改完后运行 `bunx tauri dev -- --no-watch` 做一次人工/自动窗口冒烟。

### Task 23：前端传输、路由、事件、原生下载与引导页

**Files:**
- Modify: `src/api/client.ts`
- Create: `src/api/bootstrap.ts`
- Modify: `src/utils/format.ts`（`downloadBlob` 异步化并新增或放同文件 `downloadApiFile`）
- Modify: `src/components/settings/PanelConfigCard.tsx`
- Modify: `src/components/nodes/BatchImportModal.tsx`
- Modify: `src/components/batch/BatchJobDetailDrawer.tsx`（line 201）
- Modify: `src/components/nodes/NodeDetailDrawer.tsx`（line 1046）
- Modify: `src/pages/AuditPage.tsx`（line 113-115）
- Modify: `src/pages/SettingsPage.tsx`（检查 line 162 reload 与 HashRouter 兼容）
- Modify: `src/components/Shell.tsx`（两处文案）
- Modify: `src/pages/BatchPage.tsx`（line 216 文案）
- Modify: `src/App.tsx`（`HashRouter` + `DesktopBootstrapGate`）
- Create: `src/pages/BootstrapPage.tsx`
- Modify: `src/styles/pages.css` 或新建 `src/styles/bootstrap.css` 并在 `main.tsx` 引入（遵循现有 token/class 风格）

**Step 1：写 Vitest 失败测试（可先装测试依赖）**

安装：`bun add -d vitest@^2 @testing-library/react@^16 @testing-library/user-event@^14 jsdom@^25`（按兼容 React 18 版本解析，React Testing Library 16 支持 React 18）。  
新建 `vitest.config.ts` 或复用 `vite.config.ts` 添加 `test: { environment: 'jsdom', setupFiles: './src/test/setup.ts' }`（vitest 与 vite 6 兼容版本匹配：装 `vitest@^2.1`）。  
测试覆盖 `client.ts` 用 mock `invoke`/`listen`：
- `/overview` → `/overview`、`/api/v1/nodes` → `/nodes`、`/api/healthz` 保持；query 过滤空值；字符串 body 与 contentType；对象 body 原样传。
- 非 2xx `{ error, preflight }` → `ApiError` message/status/data，401 非 login/me 派发 `frp:unauthorized`。
- 多订阅者共享 listen 回调、退订最后一个时 unlisten 并恢复 connecting 状态、`getSseStatus` 变化。

**Step 2：实现 `client.ts` 与 `bootstrap.ts`**

`invoke<CoreResponse>('core_request', { request })` 封装与原 `api()` 分支一致；`subscribeEvents` 中 `listen<{type:string; ts:string}>('frp:event', cb)` 异步注册时妥善保存 unlisten Promise，快速订阅后立刻退订也不能泄漏监听器（用 `cancelled` flag 在 promise resolve 时立即 unlisten）。

**Step 3：实现原生下载替换**

- `downloadBlob` 改 `Promise<boolean>`：把 string/Blob 转 ArrayBuffer → Uint8Array → base64（分块 btoa 防大数组栈溢出），调 `invoke('save_export_file', { input: { filename, contentBase64, mime } })`（输入参数名与 Rust 端 `#[serde(rename_all)]` 对齐，统一命令参数外层叫 `input`）。`AuditPage` 等 4 处改 `async` 点击 handler，`if (await downloadBlob(...)) toast.success(...)`；若原代码无成功 toast 则不强加。
- `downloadApiFile(path, query)`：调 `api` 不行因为 `api` 只返回 `body` 丢 headers——在 `client.ts` 额外导出 `apiResponse<T>(path, options)`（返回完整 `{status,headers,body}`）让 `api()` 调它取 `data`，`downloadApiFile` 调它取 headers 解析文件名再调 `save_export_file`。这样保持 `api()` 签名不变又支持 headers。把这条补进实现。
- `PanelConfigCard.tsx` 导出逻辑改用 `downloadApiFile('/panel-config/export', { format, ...(includeSecrets && isAdmin ? { includeSecrets: true } : {}) })`，保留原 toast 文案（取消时不报错不提示成功）。`BatchImportModal` 两个 `<a>` 改 `<button type="button">` 调 `downloadApiFile('/nodes/import/template', { format: 'csv'|'json' })`，外观 class 保持 `btn btn-outline btn-sm`。

**Step 4：实现 `BootstrapPage.tsx` 与 `DesktopBootstrapGate`**

先读 `src/pages/LoginPage.tsx`、`src/components/ui.tsx` 与 `src/styles/` 了解现有登录卡与组件 props。  
`DesktopBootstrapGate`（不包裹在 `AuthProvider` 内）：
- mount 调 `getBootstrapStatus()`（封装 `invoke('bootstrap_status')`），loading 显示现有 `BrandBootScreen`（把 `BrandBootScreen` 从内部函数 export 或直接放在 Gate 同级复用）。
- `state === 'ready'`（Running）时渲染原 `<AuthProvider><UIProvider><AuthenticatedApp/></UIProvider></AuthProvider>` 结构（`ThemeProvider`/`ToastProvider` 在最外层共享）。
- `state === 'bootstrap'` 渲染 `BootstrapPage`：
  - 品牌头 + 标题「初始化桌面数据」说明。
  - 检测到的候选旧库卡片（目录、大小、修改时间、「检查并选择」；选中后调 `inspect_legacy_source`，显示节点数/用户数、是否 `.panel-key` 直接可迁、是否需要 `PANEL_SECRET`）。
  - 路径文本输入框 + 「浏览…」按钮（调用 `pick_data_directory` 回填输入框——文本框同时方便手动粘贴与 WebDriver E2E）。`PANEL_SECRET` 密码输入框仅在需要或用户展开「高级：源库使用 PANEL_SECRET 加密」时显示。提供「一键迁移旧数据」按钮，迁移中禁用重复点击，成功后显示迁移摘要（用户/节点数）并自动进入 `onReady()`。
  - 「使用全新数据库」次按钮（带 `ConfirmDialog` 提示将创建新库；若检测到旧库明确说明不会删除旧目录），下方文字提示新库初始管理员账号 `admin`（首次初始化自动生成随机密码）与演示沙箱默认开启。
- 成功后 `AuthProvider` 首次挂载执行 `/auth/me` → 401 → 自动进 `LoginPage`，用户用旧账号登录；全新初始化的库使用随机生成的初始凭据（登录页自动展示并可一键填入，或读取数据目录 `initial-admin-password.txt`）。完全避开 Bootstrap 阶段 AuthProvider 发 `/auth/me` 的竞态。

**Step 5：运行 Vitest、`tsc --noEmit -p tsconfig.json` 与 `vite build`，全部 PASS。**  
并手动执行一次 `bunx tauri dev`（后台或 timeout 足够长）确认窗口能加载、登录、页面请求走 IPC。Windows 上后台启动用 shell `background: true`，测试完成后关闭该后台任务。

---

## M6：E2E、差分终验、旧栈清理与打包验收

### Task 24：真实桌面 WebDriver E2E 与发布版冒烟

**Files:**
- Create: `scripts/ensure-edgedriver.mjs`（解析本机 WebView2 注册表版本，下载 `https://msedgedriver.microsoft.com/<ver>/edgedriver_win64.zip` 解压 `msedgedriver.exe` 到 gitignored `test-tools/edgedriver/`；已存在同版本则跳过）
- Create: `e2e/tauri.e2e.mjs`（使用 `webdriverio` 连接 `tauri-driver`）
- Create: `scripts/run-desktop-e2e.mjs`（起 `tauri-driver --port 4444 --native-driver <msedgedriver路径>`、运行 webdriverio 脚本、结束清理子进程）
- Modify: `package.json`, `bun.lock`（`bun add -d webdriverio`）
- Shell: `cargo install tauri-driver --version "^2.0"`（检查 `cargo info tauri-driver` 最新 2.x 版本）

**Step 1：准备驱动工具并验证 `--version` 与 WebView2 `159.0.4402.78` 匹配。**

**Step 2：写桌面 E2E（通过环境变量传独立临时 `FRPCLUSTER_DATA_DIR`）**

场景 1（全新初始化 + 持久化 + 功能遍历）：
- 启动编译出的 debug `frpcluster.exe`（`tauri:options: { application: exePath }`），Bootstrap 页点「使用全新数据库」→ 确认。
- 进入登录页，点击「填入初始账号」使用首次初始化随机生成的凭据登录 → 看到总览与默认资源池/演示数据。
- 访问节点页新增一个测试分组与节点（可用演示/预置或本地 mock 端点），打开节点详情、批量页执行 dry-run 预检、拓扑页渲染 SVG、审计页有记录、设置页关闭演示数据；全程收集 `browser.getLogs('browser')`（WebDriver 若不支持则注入 `window.__errors` 钩子捕获 `window.onerror`/`unhandledrejection`）断言无异常。
- 关闭 session 重开同 data dir 应用，重新登录后断言刚建的节点仍存在。截图存 `test-results/tauri-*.png`。

场景 2（旧库一键迁移）：
- 先用 Node 脚本在另一个临时目录造好带 `.panel-key` 的真实旧库（含自定义密码节点与用户）。在全新 `FRPCLUSTER_DATA_DIR` 启动 app，Bootstrap 页在文本输入框填入该旧 `dataDir` 路径 → 选择/检查 → 一键迁移 → 用原 admin 密码登录 → 节点列表/详情能看到迁移节点 → 源库目录哈希未变。

场景 3（无监听端口与无运行时子进程 + 关闭取消任务）：
- 在应用运行时 PowerShell `Get-NetTCPConnection -State Listen -OwningProcess <pid>` 结果为空。
- 子进程检查无 `bun.exe`/`node.exe`/`ssh.exe`（由该 exe 派生）。

**Step 3：脚本退出码可靠向上传递**（任一断言失败脚本 exit 1）。

### Task 25：删除旧后端栈与依赖清理

**前置条件：Task 21 差分 `0 unexplained diffs` 且 Task 24 E2E 全部通过。** 未满足前禁止执行删除。

**Files:**
- Delete: `server/`（整目录）
- Delete: `scripts/dev.ts`, `scripts/smoke.mjs`, `scripts/diff-harness.ts`（若差分 harness 已不需运行；把 reusable mock fixtures 纯 Rust 化确认无引用）
- Delete: `tests/server.test.ts`, `tests/groups.test.ts`, `tests/panel-config.test.ts`, `tests/protocols.test.ts`（确认其中纯前端 `tests/admin-tunnel.test.ts` 覆盖的 `frpcAdmin` 是否仍需 TS 测试：前端弹窗继续用 `shared/frpcAdmin.ts`，**保留 `tests/admin-tunnel.test.ts` 并改由 Bun test 或 Vitest 运行**，因为它是纯 TS 无后端依赖！将它移到 `src/shared-tests/frpcAdmin.test.ts` 或直接 Vitest 配置包含它（Vitest 跑 TS assert/node:test 不兼容，改为 Vitest `it/expect` 语法并纳入 `bun run test`，或直接保留 `test:shared` 脚本 `bun test tests/admin-tunnel.test.ts` 在 `verify` 中执行，成本最低且零转换风险——选后者，保留 `bun test tests/admin-tunnel.test.ts` 作为纯函数前端工具回归测试，不依赖 Express）。
- Delete: `tests/fixtures/selfsigned-pfx.ts`（仅被 Rust 测试若引用可保留测试 PEM 常量文件；无引用则删）
- Delete: `Dockerfile`, `docker-compose.yml`, `.dockerignore`, `.env.example`, `tsconfig.server.json`
- Modify: `package.json`, `bun.lock`（`bun remove express cors ssh2 undici @iarna/toml @types/cors @types/express @types/ssh2`，检查 `zod` 与 `playwright-core` 是否还有其他有效用途再决定）
- Modify: `tsconfig.json`（确认 `include` 只有 `["src", "shared"]`；`exclude` 加 `src-tauri`、`crates`、`test-tools`、`e2e` 防误扫）
- Modify: `package.json` scripts（按设计 5 节定稿；`verify` 加上 `bun test tests/admin-tunnel.test.ts` 或在 Vitest 中改写为 vitest 版本后统一 `vitest run`——更干净做法是移到 `src/__tests__/frpcAdmin.test.ts` 改写 import 为 vitest 的 `describe/it/expect`，之后 `tests/` 可整个清空，统一 `bun run test`）。

### Task 26：文档与配置收尾

**Files:**
- Modify: `README.md`
- Modify: `docs/api-contract.md`
- Modify: `.gitignore`, `.env.example` 已删除后 README 不再引用
- Check: `AGENTS.md` 无（不存在则不用建）

要求：
- README 写清架构（Tauri 2 + Rust core，无内置 Web 服务）、开发环境要求（Rust stable、MSVC Build Tools、WebView2、Bun 仅前端工具链）、`bun install`、`bun run dev`（等价 `tauri dev`）、`bun run tauri build -- --bundles nsis`（或 npm script `build:desktop`）、数据位置 `%LOCALAPPDATA%\com.frpcluster.desktop\`、首次启动迁移引导、`PANEL_SECRET` 迁移注意事项、初始管理员使用首次初始化随机生成的密码（`initial-admin-password.txt` 或 `ADMIN_PASSWORD`）首次登录后修改建议、`FRPCLUSTER_DATA_DIR` 测试覆盖变量、测试命令（`bun run verify`、桌面 E2E）。
- `docs/api-contract.md` 保留路由表和业务契约，新增「桌面 IPC 传输」说明，移除/标注 HttpOnly Cookie、CSRF、`/events` SSE 和 Express 静态托管为旧版历史，修正 `.secret-key` 为源码实际 `.panel-key`，数据目录说明改为桌面默认 + `FRPCLUSTER_DATA_DIR` 覆盖。

### Task 27：全量质量门禁与打包验收

按顺序执行并全部通过：

1. `bun run typecheck`（前端 tsc）PASS。
2. `bun run test`（Vitest 含 `frpcAdmin`、client、download、bootstrap）PASS。
3. `cargo fmt --all -- --check` PASS（先 `cargo fmt --all`）。
4. `cargo clippy --workspace --all-targets -- -D warnings` PASS。
5. `cargo test --workspace` PASS（包含全部迁移 fixture、向量、差分已移植测试；在删 `server/` 前跑最后一次 `bun scripts/diff-harness.ts` 确认 0 diff）。
6. `bun run build`（Vite 生产构建）PASS。
7. `bunx tauri build --bundles nsis`（先确保 NSIS 下载与签名配置无需证书——Tauri 默认 unsigned 可构建 NSIS）PASS；产物位于 `src-tauri/target/release/bundle/nsis/*.exe`，同时 `src-tauri/target/release/frpcluster.exe` 存在。
8. 对 **release exe**（`FRPCLUSTER_DATA_DIR` 指向临时新目录）跑 Task 24 的发布版冒烟（无监听端口、无 bun/node/ssh 子进程、全新初始化登录、迁移测试、重启数据保留）。若机器上临时 msedgedriver 对 release 同样可用则直接跑同一 WebDriver 套件。
9. `git status --short` 审阅变更清单，确认没有误删用户文件、没有遗留测试临时数据库到仓库、未执行任何 git commit/push。

## 风险与回退点

- **russh 私钥/算法兼容**：所有 SSH 通过 `Arc<dyn SshExecutor>` 调用；若个别旧私钥格式 russh `decode_secret_key` 不支持，可在适配层补充 `ssh-key` 解析或记录明确错误，禁止悄悄退回 `ssh.exe`。
- **CMake 缺失**：严禁引入 `aws-lc-sys`（russh 默认 features 与 reqwest native-tls 都可能拉入）。提交前运行 `cargo tree | Select-String "aws-lc|openssl-sys"` 确认均无结果（`openssl-sys` 在 Linux 条件依赖可能出现于 tree，但在 Windows target `cargo tree --target x86_64-pc-windows-msvc` 下应无）。
- **SQLite 事务与并发**：DB 所有操作经单工作线程；业务层禁止缓存跨请求的旧 SQLite `Statement`；长网络请求绝不放在 DB 闭包内。
- **迁移失败保护**：只在 `<target>.migrating` 上写入，源目录全程只读；单测断言源文件哈希不变。
- **旧代码清理不可逆风险**：虽然都在 git 历史中可恢复，仍严格等到差分与 E2E 通过后再删 `server/`。
