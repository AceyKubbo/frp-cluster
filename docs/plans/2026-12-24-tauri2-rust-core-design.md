# FrpCluster Tauri 2 + Rust Core 纯桌面改造设计

日期：2026-12-24  
状态：已与用户逐节确认，进入实施

## 1. 已确认的目标与边界

- **纯桌面应用**：最终交付 Tauri 2 桌面程序，业务逻辑全部运行在编译进应用的 Rust core 中。
- **运行时零 Bun / Node / Express**：打包后的 exe 不携带、不启动 Bun、Node、Express 或 `ssh.exe`，也不监听任何本地 HTTP/TCP 服务端口。Bun 仅保留为开发期前端包管理器和 Vite / Tauri CLI 启动器。
- **保留本地账号与权限**：保留登录页、`admin / operator / viewer` 角色、用户管理、操作审计归属和登录失败限流；移除 Cookie、CSRF 请求头与本地 HTTP 会话。
- **历史数据一键迁移**：桌面正式库放在系统本地应用数据目录；首次启动可一键迁移旧 `./data/frpmesh.db`，迁移不修改源库与源密钥文件。
- **全量功能对齐**：覆盖现有全部业务路由、FRP v1/v2、8 种代理、3 种 Visitor、TOML 深合并与备份回滚、SSH 一键部署、批量升级与回滚、15 种批量动作、监控告警、拓扑、导入导出、RBAC、审计和演示沙箱。
- **非目标（本期不做）**：系统托盘常驻、开机自启、自动更新、云同步、多窗口多账号并发会话、Web 服务端与 Docker 部署。单实例保护属于本期范围。

## 2. 总体架构与目录结构

采用 Rust workspace + 薄 Tauri 壳；`frp-core` 不依赖 Tauri，也不启动 HTTP 服务器。

```text
frp-cluster/
├── Cargo.toml                  # workspace: crates/frp-core, src-tauri
├── Cargo.lock                  # 提交锁定，保证构建可复现
├── package.json                # Bun 脚本仅驱动 Vite / Tauri CLI / 前端测试
├── vite.config.ts              # 5173 strictPort，移除 /api HTTP 代理
├── src/                        # 现有 React 前端
│   ├── api/client.ts           # invoke + listen 实现，保持导出签名不变
│   ├── utils/format.ts         # downloadBlob 走原生保存
│   └── App.tsx                 # HashRouter
├── shared/                     # 前端保留 types.ts 与 frpcAdmin.ts
├── crates/
│   └── frp-core/               # 纯 Rust 核心库
│       └── src/
│           ├── lib.rs          # AppCore、状态机、Core::request、生命周期
│           ├── api/            # 请求分发、路由匹配、RBAC、参数与错误映射
│           ├── model/          # 输出 DTO（camelCase、skip_serializing_if 精确控制）
│           ├── db/             # rusqlite 独立线程、DDL、列迁移、仓储、事务
│           ├── security/       # AES-256-GCM、scrypt、令牌、密钥文件、限流
│           ├── frp/            # HTTP 客户端、v1/v2 adapter、definitions、TOML、service
│           ├── ssh/            # russh 执行器、trait 抽象、命令白名单与 shellQuote
│           ├── deploy/         # 部署参数解析、plan、远端安装与纳管
│           ├── upgrade/        # 版本、URL 模板、安装命令、升级与回滚
│           ├── batch/          # 15 种动作、预检、并发、重试、取消、超时、dryRun
│           ├── monitor/        # 轮询、单节点并发合并、速率、指标清理、告警
│           ├── demo/           # 确定性随机、演示目录、沙箱状态与 CRUD
│           └── services/       # overview、nodes、groups、topology、audit、users、settings、panel_config
└── src-tauri/                  # Tauri 2 应用壳
    ├── Cargo.toml
    ├── build.rs
    ├── tauri.conf.json
    ├── capabilities/default.json
    ├── icons/                  # 由 public/favicon.svg 生成全套图标
    └── src/
        ├── main.rs             # 单实例、窗口、AppCore 托管、关闭钩子
        ├── commands.rs         # core_request、引导迁移、原生保存/目录选择
        └── events.rs           # core broadcast -> Tauri "frp:event"
```

### 2.1 通信信封

前端调用：

```ts
invoke('core_request', {
  request: {
    method: string,                 // GET/POST/PUT/PATCH/DELETE
    path: string,                   // 归一化后去掉 /api/v1 前缀，如 /nodes/test
    query?: Record<string, string>,
    body?: unknown,                 // JSON 值或原始字符串
    contentType?: string,           // body 为字符串时对应 Content-Type
  }
})
```

Rust 返回（resolve，不因业务 4xx/5xx reject）：

```ts
interface CoreResponse {
  status: number;
  headers: Record<string, string>;  // 小写键，含 content-type / content-disposition
  body: unknown;                    // JSON 值；文本导出为字符串；204 为 null
}
```

- 业务错误 `body` 与 Express 完全一致：`{ error: string, details?: unknown, preflight?: unknown }`。500 在 release 中对用户显示 `服务器内部错误`，完整错误链写日志；测试环境保留具体错误消息以便比对。
- 前端 `client.ts` 根据 `status` 构造 `ApiError(message, status, body)`；非 `/auth/login`、`/auth/me` 的 401 触发 `window` 的 `frp:unauthorized` 事件。
- 路径匹配**先静态、后参数**（如 `/nodes/test`、`/nodes/import/template`、`/nodes/deploy/plan` 先于 `/nodes/:id`）。路径参数逐段 percent-decode 且保留 `+`；query 参数按表单规则解码（`+` 转为空格）。若调用路径自带 `?query`，先拆分再合并 `query` 参数。
- 会话只存于 Rust `AppCore` 内存：`Mutex<Option<SessionState>>`（随机不透明 token、`userId`、签发与 24h 过期时间）。每次请求按 `userId` 查 `users` 表生成 `UserDto`，因此角色被改或用户被删立即生效。`/auth/login` 返回 `{ user, token }` 以保持 DTO 兼容；logout 清除内存会话。不做 Cookie/CSRF 校验。
- 登录限流键为 `"local|<username>"`：60 秒窗口内 10 次失败返回 429（文案与现状一致），成功清零。
- RBAC 完全在 Rust 内强制执行，与 `server/auth.ts` 的 `createRbacMiddleware` 一致：`/users` 仅 admin；GET/HEAD 放行；`/auth/logout`、`/auth/password` 放行；viewer 其余非 GET 403；`PUT /settings` 仅 admin。路由 handler 内额外的 `requireRole` / `isAdmin` 判断（如 `includeSecrets`、导入 settings）同样保留。

### 2.2 事件

- core 通过 `tokio::sync::broadcast::Sender<CoreEvent>` 发出 `{ type: "nodes"|"batch"|"alerts"|"overview", ts: <ISO8601 ms Z> }`；`src-tauri` 订阅并 `app.emit("frp:event", payload)`。
- 前端 `subscribeEvents` 用 `@tauri-apps/api/event` 的 `listen` 订阅，保持多监听器集合与最后一个退订时清理的逻辑；`sseStatus` 字段名暂时保留以免大面积改组件，首次订阅确认桥可用即置为 `'online'`。
- 可见文案调整：`SSE 在线` → `实时同步`，`连接中` 保留；`SSE 实时推送 · 自动轮询` → `实时推送 · 自动轮询`。

## 3. 数据、加密兼容与一键迁移

### 3.1 数据位置与 Schema

- 正式库与密钥位于 Tauri `app_local_data_dir()`（Windows 为 `%LOCALAPPDATA%\com.frpcluster.desktop\`）：
  - 数据库：`frpmesh.db`
  - 密钥：`.panel-key`（以 `server/security.ts` 源码为准；`docs/api-contract.md` 旧文案中的 `.secret-key` 是实现前文档漂移，本次以实际源码 `.panel-key` 为准，并在文档清理时修正）
  - 日志：`logs/frpcluster.log`（按天滚动，保留 7 天）
- `tauri.conf.json` 固定 `productName: "FrpCluster"`、`version: "1.0.0"`、`identifier: "com.frpcluster.desktop"`。
- Schema 完整复制 `server/db.ts` 的 11 张表与全部索引：`users`、`clusters`、`nodes`、`node_states`、`metric_samples`、`batch_jobs`、`batch_job_items`、`config_backups`、`alerts`、`audit_logs`、`settings`。
- 保留轻量列迁移：`node_states` 缺 `visitors_json` 时 `ALTER TABLE` 添加；每次初始化调用 `ensureDefaultCluster`（`id='default-pool'`、`name='默认资源池'`、固定第一位、不可删除/重命名）。
- PRAGMA：`journal_mode=WAL`、`foreign_keys=ON`、`busy_timeout=5000`。
- 时间字符串一律 UTC `YYYY-MM-DDTHH:MM:SS.mmmZ`（chrono `SecondsFormat::Millis`），与 JS `Date.prototype.toISOString()` 完全一致。
- SQLite 并发模型：专用 OS 线程独占 `rusqlite::Connection`，通过 Tokio mpsc + oneshot 接收闭包任务；每个闭包在该线程同步执行，调用方 `.await` oneshot，绝不跨 `.await` 持有 `Connection`。多语句写和事务（含 dryRun 强制回滚）放在同一个闭包内原子完成。

### 3.2 加密与密码格式

- AES-256-GCM：12 字节随机 IV、16 字节 tag，输出 `base64url_nopad(iv).base64url_nopad(tag).base64url_nopad(ciphertext)`。
- 密钥解析：
  - `panelSecret` 非空：`SHA256(UTF8("frpmesh-aes256:" + panelSecret))`。
  - 否则读 `<dataDir>/.panel-key`：trim 后为 64 位 hex 则解码 hex；原始字节长度为 32 则直接用；都不满足则生成 32 随机字节，以**原始 32 字节**写入 `.panel-key`（Unix 设 `0600`；Windows 依赖用户目录 ACL）。
- scrypt：参数 `N=16384 (log_n=14), r=8, p=1, dkLen=64`，存为 `scrypt$<salt_hex>$<hash_hex>`；兼容校验 `<salt_hex>:<hash_hex>`，常量时间比较。
- 令牌：内存会话使用 32 字节随机 token 的 base64url 字符串；签名型 HMAC token 工具仅在差分测试向量中保留兼容校验能力。

### 3.3 启动状态机

`AppCore` 状态：`Bootstrap` → `Running` → `ShuttingDown`。`AppCore` 本身以 `Arc<AppCore>` 放入 Tauri managed state 后地址不变，内部通过 `tokio::sync::RwLock<Option<Arc<RuntimeCore>>>>` 持有初始化完成后的运行时；引导命令在拿到写锁完成建库/迁移后构造 `RuntimeCore` 并装入该槽位，普通 `core_request` 读锁取 `RuntimeCore` 快照后释放锁再异步执行，避免迁移期间阻塞或死锁。

- 启动时若 `<local_data>/frpmesh.db` 已存在，直接以 `Running` 打开（确保默认 admin 存在、按 `settings.demoEnabled` 与默认设置处理演示种子、启动监控）。若不存在且本地引导标记也未声明「新建完成」，进入 `Bootstrap`：
  - 自动探测候选旧库：开发工作目录 `./data/frpmesh.db`、exe 所在目录 `./data/frpmesh.db`、exe 上级目录 `./data/frpmesh.db`（去重并确认文件存在）。
  - `Bootstrap` 阶段不执行 `initSchema` 写正式目标库、不种演示数据、不启动监控。普通 `core_request` 返回 503 `{ error: "请先完成数据初始化或迁移" }`。
  - 引导专用 Tauri 命令：
    - `bootstrap_status() -> { state, targetDir, targetDbPath, legacyCandidates: [{ dataDir, dbPath, sizeBytes, modifiedAt }], defaultUsername, defaultPasswordHint }`
    - `pick_data_directory() -> Option<String>`（Rust 侧原生目录选择框）
    - `inspect_legacy_source({ dataDir }) -> { valid, hasPanelKey, needsPanelSecret, nodeCount, userCount }`（只读检查）
    - `run_legacy_migration({ sourceDataDir, panelSecret? }) -> { ok, userCount, nodeCount, ... }`
    - `initialize_fresh_database() -> { ok }`
  - 引导成功后 core 原地打开目标库、进入 `Running` 并启动监控，返回前端后前端调用 `/auth/me` 或直接进入登录页。

### 3.4 一键迁移步骤（源库只读）

1. 校验源目录存在 `frpmesh.db`。密钥上下文优先级：显式传入非空 `panelSecret` > `<sourceDataDir>/.panel-key`。若传了 `panelSecret` 但源库其实由 `.panel-key` 加密导致解密失败，自动回退尝试 `.panel-key`；两者都失败则报清晰中文错误。
2. 在目标目录创建临时文件 `frpmesh.db.migrating`（迁移前清理残留旧临时文件）。用源连接的 rusqlite Backup API 将一致快照备份到临时文件（正确处理 WAL），执行 `PRAGMA integrity_check`。
3. 在临时库上执行现有 `initSchema` 等价 DDL/列迁移，确保默认池存在。
4. 为目标生成新的 `.panel-key.tmp`（目标此前无 `.panel-key` 时；若已有未使用的目标 `.panel-key` 则沿用目标密钥），事务内扫描 `nodes` 的 `password_enc`、`ssh_password_enc`、`ssh_key_enc` 所有非空值：先用源上下文 `decryptSecret`，任一失败则回滚并中止；全部成功后用目标上下文 `encryptSecret` 更新。
5. 提交事务并 checkpoint，关闭临时库连接后，原子替换/重命名为 `frpmesh.db`，把目标 `.panel-key.tmp` 落为 `.panel-key`。失败清理所有临时文件，绝不触碰源 `frpmesh.db`、源 `-wal/-shm`、源 `.panel-key` 或 `.env`。
6. 可选便利：迁移界面允许用户勾选「尝试读取源目录 `.env` 中的 `PANEL_SECRET` 作为提示填充」（只填入密码输入框供用户确认，不自动提交）。目标运行时不依赖 `PANEL_SECRET` 环境变量。
7. 迁移后**不调用** `seedDemoIfNeeded` 重新种演示数据，尊重迁移来的 `settings.demoEnabled` 与已有演示节点。
8. 全量库迁移只允许在 `Bootstrap` 执行；进入 `Running` 后如需交换配置走现有「面板配置导入/导出」。

### 3.5 全新初始化默认值

- 初始管理员用户名默认 `admin`；初始密码不内置静态默认值：未设置 `ADMIN_PASSWORD` 时首次初始化自动生成随机强密码，写入数据目录 `initial-admin-password.txt`（Unix 权限 `0600`），桌面端通过本地 IPC `bootstrap_status.initialAdminCredential` 提供给登录页展示，修改该账号密码后自动删除。可用 `ADMIN_USER` / `ADMIN_PASSWORD` 环境变量覆盖首次初始化值；仅 `users` 表为空时生效。
- `settings.demoEnabled` 默认 true、演示种子默认写入（与现状 `SEED_DEMO=true` 一致）；用户可在设置页关闭、重置或清空演示数据。

## 4. 业务逻辑全量移植规范

通用原则：

- **输出 DTO 强类型化**：`#[serde(rename_all = "camelCase")]`，可选字段严格按 TS 对象是否有该键决定是否加 `skip_serializing_if = "Option::is_none"`（例如 `username?: string` 为 undefined 时省略键，为 `''` 时输出 `""`）。
- **输入按 JS 语义解析**：请求 handler 从 `serde_json::Value` 读取，实现 `js_to_string`（对齐 `String(x)`：`null`→`"null"`、`undefined`→`""` 使用封装区分 missing、`true`→`"true"`、整数浮点格式与 JS 一致）、`js_to_number`（空串→0、非数字→NaN 对应处理）、`js_truthy`（`"false"` 为 true、`0`/`""`/`null`/`undefined`/`NaN` 为 false）、`qstr`、`bodyObj`、`parseTags`、`clampInt`。避免 serde 严格 struct 反序列化导致原本接受字符串数字的接口返回 400。
- **状态码与部分失败**：400 参数错误、401 未登录/会话失效、403 权限不足、404 不存在、409 冲突、422 能力不支持；批量接口、批量导入逐项结果、SSH 部署失败（`ok:false`）均返回 200，由响应体承载逐项结果。
- 所有路径正则与字符串拼接精确移植，不自行“优化”用户可见中文报错文案。

### 4.1 FRP HTTP 与 Adapter

- Reqwest `rustls-tls`（关闭 default features 避免 OpenSSL 编译问题）、`.no_proxy()`、`redirect(Policy::none())`、Basic Auth、默认 Accept `application/json, text/plain;q=0.9, */*;q=0.8`。
- `tlsSkipVerify` 为 true 的客户端 `danger_accept_invalid_certs(true)`；缓存 key 包含 `tlsSkipVerify` 与超时桶或每次请求用 client 超时覆盖（reqwest RequestBuilder::timeout 支持单次超时覆盖）。
- SSRF：URL 必须为 `http:`/`https:`；禁止主机 `169.254.169.254`、`metadata.google.internal`、`metadata`、`::ffff:169.254.169.254`、`[::ffff:169.254.169.254]`、`fd00:ec2::254`；绝对 URL path 也重新执行校验；禁止跟随 3xx（报「管理端返回重定向（HTTP <status>），已禁止跟随跳转」）。
- 超时 `clamp(300, 30000, timeoutMs or target.timeoutMs or 6000)`，超时错误文案 `连接超时（<ms>ms）：<base>`；外部取消文案 `请求已取消`；连接错误 `连接管理端失败：<msg>`；401/403 `管理端认证失败（HTTP <status>），请检查 webServer 用户名/密码`；其他非 2xx `管理端接口 <path> 返回 HTTP <status>：<snippet>`（snippet 去空白截 300 字）。
- `parseFrpResponseText`：空文本→`""`；非 JSON→原文本；对象含数值 `code` 时按 `msg` 存在与否与 `code===200` 原逻辑解包/报错（`code` 在 400..599 作为错误 status，否则 400）。
- frps 采集：`GET /api/serverinfo` 必需；`GET /api/clients` 可容忍失败；优先 `/api/v2/proxies?page=N&pageSize=200`（最多 10 页、解析 V2 `spec`/`status` 结构与分页游标），V2 不可用按 `proxyTypeCount` keys 加标准 8 类型并发 `/api/proxy/{type}` 并按 name 去重；兼容 camelCase / snake_case 字段。
- frpc 采集：`GET /api/status` 必需；`GET /api/store/proxies` 探测 Store（404 视为未开启而非离线，合并 Store 定义到 proxy DTO，补入未出现在 status 的 Store 项）；`GET /api/config` 尽力读取 TOML 补齐 `secretKey`/`allowUsers`/`customDomains` 与文件 Visitor；Store 开启时探测 `/api/store/visitors` 合并 Visitor（Store 同名覆盖文件）。配置写 `PUT /api/config`（text/plain TOML）+ `GET /api/reload?strictConfig=...`，停止 `POST /api/stop`。
- 代理 8 类型与 Visitor 3 类型完整实现 `definitions.ts`：嵌套 `ProxyDefinition`/`VisitorDefinition` 校验、扁平 TOML 项转换、`proxyDtoFromDefinition`/`normalizeVisitorDto`、`extractProxyFlat`/`flattenProxyDefinition` 等，单协议子对象裁剪、`remotePort` 对 stcp/sudp/xtcp 剥离、xtcp protocol 只允许 `quic|kcp` 等规则逐项对齐。
- `shared/frpcAdmin.ts` 的纯函数逻辑在 Rust 实现同名模块，覆盖隧道直连候选生成、打分与 `suggestedEndpoint`（无管理隧道时为空串，绝不回退动态公网 `clientIP`）、`directlyAdoptable`、地址模板占位符与 IPv6 括号、已纳管客户端匹配优先级。

### 4.2 TOML 与配置管理

- `toml` crate 解析/序列化，`serde_json` 开启 `preserve_order` 保持键顺序；`toPlainValue` 递归丢弃 null、Date/Datetime 保持为 `toml::Value::Datetime`、数组项过滤 null。
- 完整移植 `deepMergeToml`、`deepMergeClientToml`（`__delete`/`_remove`、按 name 查找与合并、normalize 回调拍平嵌套协议块）和 `validateClientTomlSemantics`。
- 写配置前校验 TOML 语法和客户端语义 → 保存本地 `config_backups` → 写远端（frpc 优先 `PUT /api/config` 并回退 SSH；frps 必须 SSH）→ 可选 reload/restart。SSH 写文件严格使用 `server/ssh.ts` 现有命令格式：远端 `cp -- <q(path)> <q(path)>.bak-<ts>`，再 base64 编码内容通过 `echo <base64> | base64 -d | [sudo -n] tee <q(path)> >/dev/null` 写入，重启为 `[sudo -n] systemctl restart <serviceName>`。

### 4.3 SSH、部署与升级

- 使用 `russh` 纯 Rust SSH 客户端，支持密码与私钥（含 passphrase 若源支持字段则兼容），连接与执行双超时，分别收集 stdout/stderr。抽象 `SshExecutor` trait 便于测试 mock 和未来替换实现。
- 白名单与转义：`CONFIG_PATH_RE = ^/[a-zA-Z0-9._/-]+$` 且不含 `..`；`SERVICE_NAME_RE = ^[a-zA-Z0-9@._-]+$`；`shellQuote` 将 `'` 替换为 `'\''` 并包单引号；`sudo -n` 仅在 `useSudo` 时插入对应位置。主机密钥校验与现有 `ssh2` 默认一致（不强制 known_hosts）。
- 部署（`deploy.ts`）：`resolveSshDeployParams`、`buildDeployConfigToml`、`buildDeployPlan`（纯计算，不连 SSH 不写库）、远端 OS/arch 探测、下载地址模板与校验、`tar.gz` 下载解压、`frps`/`frpc` systemd 单元与配置写入、旧二进制备份、启动与状态检查；`autoAdopt !== false` 时按 `(endpoint, kind)` upsert 面板节点（保存加密凭据、异步/立即探测、返回纳管步骤），失败返回 status 200 `{ ok:false, steps, message... }` 且不写节点；参数非法 400。审计 `node.deploy`。
- 升级（`upgrade.ts`）：`normalizeFrpVersion`（去 `v`、semver 校验、拒绝 `latest`）、`frpArchFromMachine`、`extractBinaryFromExecStart`、`buildUpgradeDownloadUrl`（`{{version}}/{{arch}}/{{kind}}/{{asset}}`、完整 `{{asset}}` 模板判断、http/https 限制）、`buildUpgradeInstallCommand`（下载解压→`.new --version` 校验→`.bak-<timestamp>`→原子替换→重启 active 校验→失败回滚）、`resolveUpgradeParams`（`useSudo` 默认继承节点配置）与演示节点模拟。默认升级超时 120000ms。

### 4.4 15 种批量作业

- 动作元数据与顺序严格与 `BATCH_ACTIONS` 一致：`node.check`、`node.sync`、`frpc.reload`、`frpc.stop`、`proxy.create`、`proxy.update`、`proxy.delete`、`visitor.create`、`visitor.update`、`visitor.delete`、`config.merge`、`config.replace`、`service.restart`、`frp.upgrade`、`frps.clearOffline`。
- `normalizeOptions`：`concurrency` 1..20 默认 5，`stopOnError` Boolean，`timeoutMs` 1000..120000 默认 15000（`frp.upgrade` 未显式给 timeoutMs 时用 120000），`dryRun` Boolean，`retryCount` 0..2 默认 0。
- `preflightBatch` 按 `batch.ts` 每分支规则返回逐项 eligible/skipped 与原因；创建任务时 `eligible===0` 返回 400 `{ error: "没有可执行的目标节点，请查看预检详情（preflight）", preflight }`。
- 创建时固化 `resolvedParams`（尤其 `proxy.create` 留空随机生成的强 `secretKey` 只生成一次并存入 item `resolvedParams`）、默认任务名 `<meta.label>-<HH:mm:ss>`（从 ISO 时间 `slice(11,19)`）。
- Tokio 执行器按 concurrency worker 拉取 pending 项：逐项 `options.timeoutMs` 超时包装 + 每次重试退避（移植 `batch.ts` 的退避公式与可取消 sleep）+ `CancellationToken` 联动取消底层 HTTP 和 SSH 操作；`dryRun` 只记录预检模拟结果不执行副作用；`stopOnError` 触发后未开始项标为 skipped（状态文案按原代码）；`cancelJob` 立即取消并阻止后续项；`retryJob` 仅取原 job 的 failed 项新建任务并设 `parentJobId`。
- 计数 SQL 与原 `syncJobCounts` 完全一致（skipped 包含 skipped+cancelled，completed 为 success+failed+skipped+cancelled），广播节流间隔按原代码常量移植。
- 正常退出取消所有活动 job 并落库收尾；下次启动把遗留 `running`/`queued` job/item 标记 `cancelled` 并写说明，避免永久悬挂。

### 4.5 监控、告警、演示沙箱、拓扑与导入导出

- 监控：启动后 50ms 首轮 `refreshAll(6)`，完成后按最新 `settings.pollIntervalSec`（clamp 5..3600，默认 15）调度下一轮；`refreshAll` 全局 in-flight 合并、单节点 `refreshNode` in-flight 结果共享（Rust `futures::FutureExt::shared`）；状态 `online/offline/degraded/unknown` 迁移写 `node_states`、采样写 `metric_samples`（速率按上次样本时间与差值计算，逻辑同 `computeRates`）、按 `metricsRetentionHours` 清理旧样本；告警按未解决 `dedupe_key` 查重/更新/自动 resolve；采集结束广播 `nodes`、`overview`、`alerts`（去抖策略与现状一致）。设置保存后唤醒监控重新计时。
- 演示沙箱：逐行移植 `demo.ts` 和 `seed.ts` 的 `hashString`、`mulberry32`（32 位无符号 wrapping 运算与 `>>>` 逻辑右移）、`asciiSlug`、`deriveClientId/User`、frpc 目录与 TOML 生成、兄弟 frpc/frps 关联规则、`demo://` 快照与缓存持久化、Store proxy/visitor CRUD、TOML 读写合并、动作与升级模拟、离线状态模拟、演示初始化提示、重置/清空演示（不影响默认资源池）。
- 拓扑：按 `topology.ts` 与契约四层结构（泳道、entry 节点、frps/frpc 节点、发现未纳管 frpc、服务聚合节点、连线与 metadata/visitors/badge、跨分组上游归属、空泳道省略）实现；与前端 `@dagrejs/dagre` 布局保持现有数据结构兼容。
- 总览：`hours` 参数解析与分桶 chart、协议/版本分布、集群健康、活跃 job/告警计数、recentJobs 与 alerts 字段按 `buildOverview` 对齐。
- 节点导入：CSV 解析（BOM、引号、转义双引号、CRLF）与 JSON，兼容中英文键别名、`defaultGroup/defaultCluster` 与按名自动建组（调色板颜色按现有数量取模）、200 条上限、`upsert` 默认 true 匹配 `(endpoint)` 或 `(name, clusterId)`（按源码实际优先级）、`autoProbe`/`skipUnreachable` 只删除本次新建且探测失败节点；模板 CSV/JSON 字节与文件名/Content-Type 与源码一致。
- 面板配置：schema `frpcluster.panel-config`、version 1；导出非演示节点、分组（含默认池，按名称引用）与 settings，`includeSecrets=true` 仅 admin 且明文导出，默认不含凭据；文件名 `frpcluster-panel-config-<时间戳>.<ext>`、Content-Disposition 与 Content-Type（`application/json` / `application/yaml`）对齐。导入支持 content 文本（auto/json/yaml/yml，最大 2MB）或 document/data 对象、校验 schema/version、增量 upsert（分组按 name、节点先 `(endpoint,kind)` 再 `(分组,name)`、空密码不清空旧凭据、未提供字段保留原值）、两遍解析 `upstreamNode` 并写 warnings、`settings` 仅 admin 且 `includeSettings !== false` 导入、`dryRun` 事务回滚且不写审计不广播、单项失败不中断、正式导入写审计并按需广播。

## 5. 前端接入、原生桌面交互与安全

- `src/api/client.ts` 导出签名全部保留。`path` 归一化、query 构建（跳过 undefined/null/空串）和原始字符串 body 的 `contentType` 处理在 JS 侧整理后传给 `invoke`。
- `src/App.tsx` 改 `HashRouter`。`localStorage` 中主题与演示横幅关闭标记继续可用。
- 文件保存：
  - Rust 命令 `save_export_file({ filename, contentBase64, mime }) -> { saved, path? }` 用 `tauri-plugin-dialog` 的 Rust `FileDialogBuilder` 弹系统保存框，用户确认后在 Rust 原子写文件（临时文件 + rename）。不授予前端 `fs` 写权限。
  - 前端新增 `downloadApiFile(path, query)`（走 `api()` 获取 `body` 与 `headers`，解析 `Content-Disposition` 文件名后转 base64 调 `save_export_file`）。替换 `PanelConfigCard.tsx` 的 fetch、`BatchImportModal.tsx` 的两个 `<a download>`；`downloadBlob` 改为 `Promise<boolean>` 并更新全部 4 处调用点（保存成功再 toast）；检查其他导出锚点确保 WebView2 可用。
- 单实例：`tauri-plugin-single-instance` 回调聚焦已有主窗口。退出时（`RunEvent::ExitRequested` / 窗口关闭）调用 `AppCore::shutdown()`，取消轮询与批量任务并关闭 DB。
- 权限与 CSP：
  - `capabilities/default.json` 仅 `core:default`、事件 listen/unlisten 所需权限。自定义业务命令通过 `generate_handler!` 暴露，不开放 shell/fs/http 插件权限。
  - 生产 CSP：`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src ipc: http://ipc.localhost; object-src 'none'; base-uri 'self'`。开发 HMR 的 devUrl/ws 需要按实测结果配置 dev 环境 CSP（如 Tauri 当前版本支持 `devCsp` 则使用之，否则保证生产 CSP 严格且 dev 可用）。
- 窗口：标题 `FrpCluster`，默认 `1440x900`，最小 `1100x700`，可调整大小。图标从 `public/favicon.svg` 生成 1024 PNG 后经 `tauri icon` 生成全部平台图标。
- 日志：`tracing` + `tracing-appender` 写滚动日志与开发终端。禁止记录密码、私钥、Authorization、完整含密 TOML、导出含密正文。
- 运行参数：设置页配置持久化在 `settings` 表；`.env` 不再是运行依赖。开发首次初始化可读取 `ADMIN_USER`/`ADMIN_PASSWORD`/`SEED_DEMO` 环境变量覆盖初始种子。

## 6. 测试、差分迁移与验收

### 6.1 测试层次

1. **基线（已于 2026-12-24 实测）**：`bun test tests` 26 pass / 0 fail（5 个文件，5.49s）；`bun run typecheck`（前后端 tsc）通过；`bun run build` 通过（仅原有 1.2MB 单 chunk 体积警告）。本机 WebView2 与 Edge 均为 `159.0.4402.78`，未预装 `msedgedriver`；桌面 E2E 时在临时工具目录下载精确匹配版本驱动并运行，不提交驱动二进制。
2. **Rust 测试**（`cargo test --workspace`，长期保留）：
   - 单元与集成测试直接调 `AppCore` / 服务函数；FRP mock 用本地 Tokio HTTP / 自签名 HTTPS 服务；SSH mock 用 `russh` server 或 `SshExecutor` mock，验证命令串、超时、输出与失败分支。
   - 移植原 5 个测试文件覆盖的行为场景，另加：全部路由鉴权/RBAC 矩阵、错误状态码矩阵、请求字符串数字/空值语义、会话角色变更即时生效、500 错误信封、并发刷新共享、批量随机 secret 固化与取消。
   - 跨语言固定向量：由 Node 预生成 AES-GCM 密文（含 Unicode、换行、`=`/`+`/`/` 字节组合、空串）与 scrypt 哈希，验证双向互解。
3. **迁移差分（开发期临时工具）**：
   - `frp-core` 提供 `test-harness` feature 下的 stdio JSON-lines 可执行程序（不打包进桌面应用）。
   - 测试驱动脚本启动旧 Express 实例和 Rust harness（各自独立临时 DB），共享同一组 mock FRP/SSH 端点，按操作序列对比返回。
   - 归一化规则：UUID 按出现顺序映射、时间戳归一、耗时数值容差、避免未指定随机密钥的精确随机值比较（测试显式传固定 secret 或校验格式与非空并比较引用一致性）。其余状态码、字段存在性、中文错误、`details/preflight` 严格深比较。
4. **旧库迁移 fixture 测试**：覆盖 `.panel-key`、仅 `PANEL_SECRET`、WAL 未 checkpoint、缺 `visitors_json` 列、错误 `panelSecret` 中止清理；断言源文件字节与 mtime 不变、目标数据与凭据完整。
5. **前端与桌面 E2E**：
   - Vitest + Testing Library（jsdom）mock `@tauri-apps/api/core` 与 `event`，测 `client.ts`、路由/401、事件订阅退订、`downloadApiFile` 与原生保存取消分支。
   - `tauri-driver` + `webdriverio` 驱动真实 WebView2（Windows 使用与 WebView2 匹配的 msedgedriver）：首次引导全新初始化与旧库迁移、登录/RBAC、主要页面 CRUD/配置/批量 dry-run/导入导出 dryRun、重启持久化、关闭时取消任务；截图输出 `test-results/`。系统原生对话框不交给 WebDriver 点击，文件写入核心逻辑单测覆盖，最后手动点验一次保存对话框。
   - 发布 exe 冒烟：检查无 LISTEN 端口、无 `bun`/`node`/`ssh.exe` 子进程、数据持久化。

### 6.2 里程碑

- **M0**：基线记录、Cargo workspace、Tauri 2 壳、图标、配置、最小可运行窗口。
- **M1**：DB 线程与 Schema、安全加密、会话/RBAC/限流、审计、设置、用户、分组、节点 CRUD、Bootstrap 与迁移。
- **M2**：FRP HTTP/Adapter、TOML、definitions、service、发现纳管、节点详情/配置/备份/Store/Visitor/动作、`frpcAdmin` Rust 版、拓扑。
- **M3**：SSH 抽象与 russh 实现、deploy、upgrade、15 种批量动作执行器。
- **M4**：monitor、alerts、demo、seed、overview、panel_config、节点批量导入与模板。
- **M5**：差分测试清零非预期差异；前端 `client.ts`、`HashRouter`、事件、原生保存、引导迁移 UI、实时文案切换；Vitest 通过。
- **M6**：桌面 WebDriver E2E 通过后清理旧栈；clippy/fmt/测试/打包全绿；发布 exe 无端口与持久化冒烟；文档更新。

### 6.3 最终清理范围（M5 差分通过后执行）

- 删除：`server/`、`scripts/dev.ts`、HTTP 版 `scripts/smoke.mjs`、旧 HTTP 测试文件（已由 Rust 等价覆盖）、`Dockerfile`、`docker-compose.yml`、`.dockerignore`、`.env.example`、`tsconfig.server.json`。
- `package.json` 移除后端依赖与类型：`express`、`cors`、`ssh2`、`undici`、`@iarna/toml`、`@types/cors`、`@types/express`、`@types/ssh2`（`src/` 未使用 `zod`，也一并确认清理）。添加 `@tauri-apps/api`、`tauri-plugin-*` 对应 npm 包（若前端直接用）以及测试 devDependencies。保留 `playwright-core` 仅在仍被有效脚本引用时，否则清理。
- `tsconfig.json` 仅包含前端与 `shared`（以及必要测试文件单独 tsconfig）。`.gitignore` 忽略 `src-tauri/target/`、`src-tauri/gen/schemas/`。
- `package.json` scripts：
  - `dev`: `tauri dev`
  - `dev:frontend`: `vite`
  - `build` / `build:client`: `vite build`
  - `typecheck`: `tsc --noEmit -p tsconfig.json`
  - `test`: `vitest run`
  - `test:rust`: `cargo test --workspace`
  - `test:e2e`: Tauri WebDriver E2E 脚本
  - `verify`: `bun run typecheck && bun run test && cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace && bun run build`
- 更新 `README.md`、`docs/api-contract.md`（注明传输改为 IPC/事件，Cookie/CSRF/SSE 段落更新，修正 `.panel-key` 名称，业务路由契约保留并标明 `/api/v1` 路径仅作为 IPC 逻辑路由名）。`docs/plans/*` 历史文档保留。
- 遵守全局规则：不主动 `git commit` / `git push`。

## 7. 最终验收清单

- [ ] 打包后的 FrpCluster 桌面安装包（Windows NSIS）与 release exe 构建成功。
- [ ] 运行桌面 exe 无任何本地 LISTEN TCP 端口、无 `bun`/`node`/`ssh.exe` 子进程。
- [ ] 全量业务功能对齐，差分测试无未解释差异，Rust 测试覆盖原 5 个测试套件场景并全部通过。
- [ ] 保留本地登录与 RBAC，令牌不出 Rust 内存，角色变更即时生效，登录限流有效。
- [ ] `.panel-key` 与 `PANEL_SECRET` 两类旧库均可一键无损迁移，原库零改动。
- [ ] `bun run verify`、前端测试、桌面 WebDriver E2E 与发布版冒烟全部通过。
