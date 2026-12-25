# FrpCluster · FRP 集群控制面板（桌面版）

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)
![Version](https://img.shields.io/badge/Version-1.2.0-2563eb)
![Tauri](https://img.shields.io/badge/Tauri-2-24c8db)
![Rust](https://img.shields.io/badge/Rust-1.92%2B-orange)
![React](https://img.shields.io/badge/React-18-61dafb)

FrpCluster 是一款面向**第三方 FRP 集群**的跨平台桌面管理工具，用于统一纳管外部已有的 `frps` 服务端与 `frpc` 客户端，提供原生 API 直连、自动发现、SSH 托管部署、批量运维编排、全链路网络拓扑与实时监控告警能力。

当前版本采用 **Tauri 2 + 纯 Rust 本地内核 + React 18** 架构：业务逻辑、数据库、HTTP 采集与 SSH 会话全部在本地 Rust 内核中执行，通过 Tauri IPC 与前端通信，**不依赖 Bun/Node 后端服务，也不开放本地 HTTP 监听端口**。

---

## 特性总览

### 1. 第三方 frps / frpc 混合接入与自动发现
- **原生 API 直连（零侵入）**：直接对接 frps Dashboard（`webServer`）与 frpc Admin API，支持 HTTP/HTTPS、自签名证书跳过校验开关与请求超时设置，由 Rust 内核代为请求，不受浏览器 CORS 限制。
- **Store 动态编排**：开启 frpc `[store]` 后，可直接通过 Store API 在线增删改动态代理，无需重启 frpc。
- **TOML 配置管理**：查看、合并或替换远端 TOML 配置文件（写盘与服务重启配合 SSH 托管执行）。
- **从 frps 自动发现客户端**：拉取 frps `/api/clients` 客户端列表，优先复用已通过 frps 暴露的 `webServer` 管理隧道进行直连纳管（不默认使用动态公网出口 IP），支持批量连通性预检与一键纳管。
- **CSV / JSON 批量导入**：支持文件上传或文本粘贴，单次最多 200 条，自动创建不存在的分组，提供 CSV 模板下载与预检报告。
- **分组与标签体系**：支持资源分组（Cluster）、自定义标签、多维度筛选（类型/分组/状态/关键词）、排序、分页与批量勾选操作。

### 2. 全协议隧道与 Visitor 管理
- 支持全部 8 种 FRP 代理类型：`tcp`、`udp`、`http`、`https`、`tcpmux`（支持多路复用协议设置）、`stcp`、`sudp`、`xtcp`。
- 支持加密、压缩、自定义域名 `customDomains`、子域名 `subdomain`、连接池及高级参数编辑。
- 完整的 **Visitor 管理**：支持访客端（Visitor）的创建、编辑与删除（含 `stcp` / `sudp` / `xtcp` 访问端场景）。

### 3. SSH 托管、一键部署与版本升级
- 内置纯 Rust SSH 客户端（`russh`），支持密码认证与私钥认证，可配置自定义 SSH 端口、配置路径（如 `/etc/frp/frps.toml`）、systemd 服务名与 `sudo` 提权。
- **一键部署 frps / frpc**：通过 SSH 自动下载指定版本与架构（`amd64` / `arm64` / `loong64` 等）的 FRP 发行包，生成 TOML 配置与 systemd 服务并自动注册到面板。
- **远程运维与批量升级**：支持远程服务重启、配置写盘，以及批量升级（`frp.upgrade`）至指定 FRP 版本。

### 4. 批量作业编排
内置 **15 类批量动作**，覆盖日常巡检与高危变更：
- **状态巡检**：节点巡检（连通性与延迟探测）、状态同步。
- **配置运维**：frpc 热加载（`/api/reload` 平滑重建变更隧道）、TOML 配置合并 / 替换。
- **Store 编排**：批量创建 / 更新 / 删除代理（支持名称前缀匹配、端口步进递增与命名模板）、批量创建 / 更新 / 删除 Visitor。
- **高危运维**：frps 离线代理清理、重启远端服务、停止 frpc、FRP 批量升级。

作业机制支持：**Dry-Run 预演**、执行前预检、并发度控制、失败自动重试、任务取消、失败项单独重试、实时进度追踪与作业详情抽屉，并支持在任务页直接进行 CSV/JSON 节点导入联动。

### 5. 全局态势、网络拓扑与告警
- **总览看板**：在线/离线节点统计、实时上下行速率、隧道数、分组健康度与趋势图表（基于 `recharts`）。
- **全链路网络拓扑**：基于 `@xyflow/react` + `dagre` 自动分层布局，可视化呈现 `frps → frpc → 代理隧道` 拓扑关系；支持节点/边检查器、按 `clientID` 精确对齐客户端，以及 **2x 高清 PNG 导出**。
- **实时刷新与告警中心**：指标采集周期可调（5~300 秒），指标保留时长可配（1~720 小时）；通过 Tauri Event 实时推送节点/批量/告警变更，顶部告警铃铛支持查看、筛选与确认告警，支持深色 / 浅色主题与全局快捷搜索命令面板（`Ctrl+K` / `Cmd+K`）。

### 6. 安全、RBAC 权限与审计
- **本地账号认证**：基于 `scrypt` 的密码哈希存储、登录限流与会话令牌管理。
- **三级角色权限（RBAC）**：
  - `admin`：全部权限，含用户管理、密码重置、系统参数修改、含明文凭据的面板配置导出。
  - `operator`：节点接入与编辑、SSH 部署升级、Store/配置管理、发起与控制批量任务。
  - `viewer`：只读查看总览、拓扑与节点状态。
- **凭据保护**：节点与 SSH 凭据使用 **AES-256-GCM** 加密后落盘；支持在面板内修改自身密码。
- **SSRF 防护**：仅允许 HTTP/HTTPS 管理地址，拦截云元数据服务地址（`169.254.169.254`、`metadata.google.internal` 等），不影响正常管理内网 IP 节点。
- **审计日志**：登录、节点增删改、配置下发、批量作业等敏感操作自动留痕，支持检索与导出。

### 7. 桌面原生体验与数据可移植
- **首次引导与旧库无损迁移**：自动扫描历史版本（v1.1 Bun 版）的 `data` 目录，支持将旧库迁移到新位置或全新初始化；迁移仅在临时副本上操作，**不修改源数据库文件**；若旧库凭据使用了自定义 `PANEL_SECRET` 加密，引导页会提示输入密钥解密迁移。
- **自定义数据目录与记忆**：可在引导页选择任意数据目录，并通过 `data-dir.json` 指针文件跨重启记忆。
- **面板配置导入导出**：支持将分组、节点接入配置与系统设置导出为 **JSON / YAML**，导入时支持 **Dry-Run 预演校验**与按 `endpoint + kind` / `分组 + 名称` 的增量合并（不删除现有节点）。
- **演示沙箱**：内置多分组模拟拓扑与可写 Store/配置模拟器，无需真实机器即可体验完整功能，支持一键重置或清理演示节点。
- **桌面细节**：单实例运行（重复启动自动聚焦已有窗口）、原生文件/目录选择对话框、按日滚动日志、退出时优雅停机。

---

## 界面导航一览

| 路由 | 菜单 | 用途 |
| --- | --- | --- |
| `#/overview` | 总览 | 全局态势、核心指标、流量趋势与快捷入口 |
| `#/topology` | 网络拓扑 | 可视化链路拓扑、节点检查与 PNG 导出 |
| `#/nodes` | 节点管理 | frps/frpc 接入、自动发现、CSV/JSON 导入、SSH 部署、代理与 Visitor 编辑 |
| `#/batch` | 批量作业 | 创建批量编排任务、查看历史作业与详情、取消或重试 |
| `#/audit` | 审计日志 | 操作审计检索与导出 |
| `#/settings` | 系统设置 | `基础设置` / `接入指南` / `配置导入导出` / `账户与权限`（含改密、用户管理、演示沙箱） |

---

## 安装与使用

### 方式一：下载预编译安装包（推荐）

项目的 GitHub Actions 工作流 **Build Desktop**（`.github/workflows/build-desktop.yml`）会自动构建以下产物：

| 平台 | 安装包 / 可执行文件 | 使用说明 |
| --- | --- | --- |
| Windows x64 | `FrpCluster_*_x64-setup.exe` | NSIS 安装包（推荐），缺少 WebView2 时会静默下载安装 |
| Windows x64 | `FrpCluster_*_windows-x64-portable.exe` | 免安装便携版，需系统已装 WebView2（Win10/11 一般自带） |
| macOS (Apple Silicon) | `FrpCluster_*_aarch64.dmg` | M 系列芯片安装镜像 |
| macOS (Intel) | `FrpCluster_*_x64.dmg` | Intel 芯片安装镜像 |
| Linux x86_64 | `FrpCluster_*.AppImage` | 免安装：`chmod +x FrpCluster_*.AppImage && ./FrpCluster_*.AppImage` |
| Linux x86_64 | `FrpCluster_*.deb` | Debian / Ubuntu：`sudo apt install ./FrpCluster_*.deb` |

- 每个正式 Release 均附带 `SHA256SUMS.txt`，可用于核对文件完整性。
- **未签名提示**：当前构建未配置代码签名证书。Windows 若弹出 SmartScreen，请点击「更多信息 → 仍要运行」；macOS 首次打开请右键「打开」，若提示“已损坏”可执行：
  ```bash
  sudo xattr -cr /Applications/FrpCluster.app
  ```

### 方式二：从源码开发与运行

#### 环境准备
- **Bun**：`>= 1.2.0`（`package.json` 声明 `packageManager: bun@1.4.4`）。前端工具链使用 Bun；`package.json` 中的 `express`/`ssh2` 等仅为 v1.1 遗留依赖，桌面版运行不需要启动 Express 服务。
- **Rust**：stable 工具链，最低支持版本 `1.92`（见 `Cargo.toml` 的 `rust-version`）。
- **Tauri 2 平台系统依赖**：
  - **Windows**：Visual Studio C++ 生成工具（MSVC Build Tools）与 WebView2 Runtime。
  - **macOS**：Xcode Command Line Tools（`xcode-select --install`）。
  - **Linux（Debian / Ubuntu 22.04+）**：
    ```bash
    sudo apt-get update
    sudo apt-get install -y --no-install-recommends \
      libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev \
      librsvg2-dev libsoup-3.0-dev libjavascriptcoregtk-4.1-dev \
      libxdo-dev libssl-dev patchelf file build-essential
    ```

#### 常用命令
```bash
# 1. 安装前端依赖
bun install --frozen-lockfile

# 2. 开发模式启动桌面应用（自动启动 Vite 开发服务器 127.0.0.1:5173 并编译运行 Rust 内核）
bun run dev

# 3. 构建当前平台的发布安装包（默认读取 src-tauri/tauri.conf.json 的 bundle.targets）
bun run build
```

指定打包格式示例：
```bash
# Windows：NSIS 安装包
bun ./node_modules/@tauri-apps/cli/tauri.js build --bundles nsis

# macOS：DMG
bun ./node_modules/@tauri-apps/cli/tauri.js build --bundles dmg

# Linux：deb + AppImage
bun ./node_modules/@tauri-apps/cli/tauri.js build --bundles deb,appimage
```

构建产物位于仓库根目录的 `target/` 下：
- 可执行文件：`target/release/frpcluster`（Windows 为 `frpcluster.exe`）
- 安装包：`target/release/bundle/nsis/`、`target/release/bundle/dmg/`、`target/release/bundle/deb/`、`target/release/bundle/appimage/`

#### 代码检查与测试
与 CI 保持一致的前后端校验命令：
```bash
bunx tsc --noEmit -p tsconfig.json   # TypeScript 类型检查
bunx vitest run                      # 前端单元测试
bunx vite build                      # 前端生产构建（tauri 编译前需保证 dist/client 存在）
cargo check --workspace --locked     # Rust 工作区编译检查
cargo test --workspace --locked      # Rust 单元与集成测试
```

#### 触发 CI 打包与 GitHub Release
- **提交 PR 到 `main`**：仅运行类型检查、前端测试、前端构建与 `cargo check`。
- **手动触发工作流（`workflow_dispatch`）**：可填写可选输入 `release_tag`（如 `v1.2.1`），留空则仅上传 14 天有效期的构建 Artifacts；填写则自动发布 Release。
- **推送 `v*` 标签**：自动跨平台打包并创建 GitHub Release（含 `SHA256SUMS.txt`），带 `-` 的标签（如 `v1.2.1-beta.1`）会标记为 Pre-release。

---

## 首次启动与上手流程

### 1. 初始化或迁移数据
首次启动且目标数据目录下没有数据库文件（`frpmesh.db`，沿用历史文件名以保证旧版兼容）时，应用会进入**初始化引导页**：
- **迁移旧版数据**：若自动探测到历史 `data` 目录（或手动点击选择目录），系统会读取旧库中的节点数与用户数并校验；点击迁移即可导入至目标目录，原目录文件保持不变。
- **全新初始化**：选择数据目录后直接点击「全新初始化」创建新库。

### 2. 登录控制面
全新数据目录首次初始化时会自动创建本地管理员账号，不再内置任何固定默认密码：
- 初始用户名：`admin`（可通过环境变量 `ADMIN_USER` 指定）
- 初始密码：未设置 `ADMIN_PASSWORD` 时，系统使用加密安全随机数生成 20 位强密码（不会在代码、配置或日志中硬编码或打印明文密码）
- 凭据获取：
  - **桌面版（Tauri）**：初始化完成后登录页会自动显示「首次初始化生成的管理员凭据」，可点击「填入初始账号」一键填入；也可查看数据目录下的 `initial-admin-password.txt`。
  - **Web / 服务模式**：初始随机密码仅写入服务端数据目录下的 `initial-admin-password.txt`（Unix 权限 `0600`），启动横幅会打印该文件路径（不打印明文密码）。
- 也可以在首次启动前通过环境变量 `ADMIN_USER` / `ADMIN_PASSWORD` 指定初始管理员凭据（仅用于初始化空数据库的种子账号；显式指定 `ADMIN_PASSWORD` 时不会生成凭据文件）。

`initial-admin-password.txt` 与登录页提示仅在初始密码仍然有效时保留：**首次登录后请立即前往「系统设置 → 账户与权限」修改密码**（或被管理员重置该账号密码），修改成功后凭据文件和内存中的初始凭据会自动清除，需要多人协作时也在该页创建 `operator` / `viewer` 账号。

### 3. 让目标 FRP 可被管理（接入前提）
FrpCluster 直接管理**你自己部署的第三方 FRP 进程**，无需更换定制版 frps/frpc，只需开启原生管理接口。

**frps（服务端）最小配置**（开启 `webServer` 即可监控、发现客户端、查看隧道与清理离线项；如需在线改 `frps.toml` 与重启服务请开启 SSH 托管）：
```toml
bindPort = 7000

webServer.addr = "0.0.0.0"
webServer.port = 7500
webServer.user = "admin"
password = "请修改为强密码"
```

**frpc（客户端）最小配置**（开启 `webServer` 可读取状态流量与热加载；开启 `[store].path` 后可在线批量增删改代理而无需重启）：
```toml
serverAddr = "frps.example.com"
serverPort = 7000
clientID = "store-shanghai-001"

webServer.addr = "0.0.0.0"
webServer.port = 7400
webServer.user = "admin"
password = "请修改为强密码"

[store]
path = "./store.json"
```

> - 首次写入 `[store].path` 后需重启一次 frpc 使其生效，之后 Store 内的动态代理增删改立即生效。
> - 填写 `clientID` 可让拓扑视图把 frpc 与 frps 上报的客户端精确对应起来。
> - 以上配置模板也可以在应用的「系统设置 → 接入指南」中一键复制。

### 4. 四种方式把节点加入面板
1. **手动单个接入**：在「节点管理 → 新建节点」填写节点名称、类型（`frps`/`frpc`）、管理地址（如 `http://127.0.0.1:7500`）与管理账密；按需开启「SSH 托管」填写 SSH 主机、端口与认证方式。
2. **从 frps 自动发现**：在「节点管理 → 发现客户端」选择一个在线 frps 节点，自动拉取其下客户端列表，预检可达性后批量勾选纳管。
3. **CSV / JSON 批量导入**：在「节点管理」或「批量作业」点击「批量导入」，下载模板或直接粘贴数据，预览预检后导入。
4. **SSH 一键部署**：在「节点管理 → SSH 部署」填写目标机器 SSH 信息、FRP 版本、安装路径与 `webServer` 端口，自动完成安装部署并直接纳管。

### 5. 体验演示沙箱
系统默认开启演示沙箱（`SEED_DEMO=true`），无需准备真实 FRP 服务器即可在总览、拓扑和批量作业中体验完整流程。接入真实生产节点后，可在「系统设置 → 基础设置」关闭演示开关，或重置/清理演示节点。

> **安全建议**：切勿将 frps `7500` 或 frpc `7400` 等 `webServer` 管理端口直接暴露到公网。建议仅监听内网地址、通过 VPN/内网穿透隧道访问，或配置防火墙与安全组白名单。面板已内置 SSRF 防护（拦截云元数据地址），管理内网 IP 不受限制。

---

## 数据目录、日志与环境变量

### 数据目录优先级
应用按以下优先级决定当前使用的数据目录：
1. **环境变量 `FRPCLUSTER_DATA_DIR`**：显式指定时优先生效，且不会覆盖磁盘上的目录记忆文件（也不会被引导页修改记忆）。
2. **已保存的自定义目录指针**：默认数据目录下的 `data-dir.json`（引导时选择非默认目录并成功初始化后写入；重新选回默认目录时自动清除该指针）。
3. **默认根目录**：优先取环境变量 `FRPCLUSTER_DEFAULT_DATA_DIR`；未设置时使用系统应用本地数据目录 `app_local_data_dir()`（应用标识 `com.frpcluster.desktop`）：
   - Windows：`%LOCALAPPDATA%\com.frpcluster.desktop`
   - macOS：`~/Library/Application Support/com.frpcluster.desktop`
   - Linux：`~/.local/share/com.frpcluster.desktop`（遵循 `$XDG_DATA_HOME`）
   - 若以上均不可用则回退到 `./data`。

### 数据目录内的文件
- `frpmesh.db`：SQLite 数据库（WAL 模式），存储节点、分组、用户、审计、批量任务与指标数据。
- `logs/frpcluster.log`：按日滚动的本地运行日志（开发模式下同时输出到终端 `stderr`）。

### 常用环境变量

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `FRPCLUSTER_DATA_DIR` | 未设置 | 强制指定本次运行的数据目录，优先级最高，不写入目录记忆文件 |
| `FRPCLUSTER_DEFAULT_DATA_DIR` | 系统应用数据目录 | 覆盖默认根目录（自定义目录记忆指针 `data-dir.json` 也保存在此目录下） |
| `FRPCLUSTER_LEGACY_SCAN_DIR` | 未设置 | 额外指定一个用于自动探测旧版 `frpmesh.db` 的扫描目录 |
| `ADMIN_USER` | `admin` | 初始化本地管理员账号时的默认用户名 |
| `ADMIN_PASSWORD` | 未设置（随机生成） | 初始化本地管理员账号时的初始密码；留空时自动生成随机强密码并写入数据目录 `initial-admin-password.txt` |
| `SEED_DEMO` | `true` | 是否在演示沙箱开启时注入演示节点；设为 `false` / `0` / `no` 可关闭默认注入 |
| `RUST_LOG` | `frp_core=info,frpcluster=info,warn` | `tracing` 日志过滤级别（如 `info`、`debug` 或 `frp_core::frp=debug`） |

---

## 项目结构与技术栈

```text
.
├── src/                    # React 18 + TypeScript 前端界面（Vite 构建，Tauri IPC 通信）
│   ├── pages/              # 总览、拓扑、节点、批量、审计、设置、登录与初始化引导页
│   ├── components/         # 拓扑画布、批量启动器、代理/Visitor 编辑器、SSH 部署弹窗等
│   └── api/                # 封装 Tauri invoke('core_request') 与 frp:event 事件订阅
├── src-tauri/              # Tauri 2 桌面外壳：窗口生命周期、单实例、原生对话框、本地日志
│   └── src/                # Rust 入口与命令桥接（core_request、bootstrap、迁移、导出等）
├── crates/frp-core/        # 纯 Rust 核心业务库（与 UI 解耦）
│   └── src/                # api / batch / db / demo / deploy / frp / security / services / ssh / upgrade
├── shared/                 # 前后端共享的 TypeScript 类型定义
└── server/、Dockerfile、docker-compose.yml
                            # v1.1 Bun/Express 旧版服务端代码，当前仅作迁移兼容参考保留，
                            # 桌面版运行与打包均不使用，请勿直接用旧 Dockerfile 构建桌面版
```

核心技术栈：
- **桌面框架**：Tauri 2（`tauri-plugin-dialog`、`tauri-plugin-single-instance`）
- **后端内核**：Rust（`tokio`、`reqwest` + `rustls-tls`、`rusqlite` bundled SQLite、`russh`、`aes-gcm`、`scrypt`）
- **前端界面**：React 18、React Router 7、Vite 6、`@xyflow/react` + `@dagrejs/dagre`、`recharts`、`lucide-react`
- **包管理与任务**：Bun + Cargo Workspace

---

## 开源信息与许可协议

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

本项目自当前版本起采用 **[MIT + No Capture License（`MITNC-1.1`）](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)** 作为许可协议。

- **许可证标识（SPDX）**：`LicenseRef-MITNC-1.1`
- **版权所有（Copyright）**：`Copyright (c) 2026 AceyKubbo`
- **许可证全文**：见本仓库根目录 [`LICENSE`](./LICENSE) 文件（原文与 `the-shop/mitnc` 官方标签 `v1.1` 一致，仅替换版权署名行）。

### 关于 MITNC-1.1 你需要知道的要点
> 以下为便于理解的非正式摘要，**不构成法律意见，一切以根目录 `LICENSE` 原文条款为准**。

1. **`NC` 是 No Capture（禁止圈占公共知识），不是 NonCommercial（非商业）**。
   - 对于不属于「排除方」（Excluded Party）的普通个人、开发团队、研究机构和企业，本许可证授予完整的 MIT 式权利：**自由使用、复制、修改、合并、发布、分发、再许可、商业使用和出售本软件**，无需付费或单独授权。
2. **仅排除满足特定行为标准的「排除方」（见 LICENSE 第 2 条）**。
   - 主要针对其受控集团利用公开第三方作品训练通用人工智能模型，且对公共科学研究/软件研究实施不对称限制，或对前沿模型实施不对称 VIP 特权封闭的行为主体；同时涵盖代表该集团行事的员工/承包商，以及为其利益运行的爬虫、训练管线、评测框架、模型与服务。
   - 许可证设有明确的安全港例外（如开放未受限权重、针对违法行为的合理安全防护、法律与出口管制要求、短期非商业红队窗口等）和 **连续 30 天公开可验证纠正后自动恢复权利**的机制。
   - 排除方被禁止访问、抓取、训练、评估、蒸馏或以任何其他方式使用本作品；任何向排除方进行转授权的行为均无效。普通非排除方用户可以自由使用自己喜欢的 AI 编程工具辅助开发（仅限为该用户进行临时会话推理，不授予模型提供方训练或留存权利）。
3. **协议性质说明：源码可用（Source-Available），非 OSI 认证的开源许可证**。
   - 由于 MITNC 对特定行为主体进行了使用限制，与开源定义（OSD §5 不得歧视特定个人或群体）存在冲突，因此它属于 **Source-Available License（源码可用许可证）**，而不是 OSI 认证意义上的 Open Source License。
   - GitHub 仓库页会将其识别并显示为 **`Other`** 许可证，这是正常现象。
   - 本协议与要求 OSI 兼容许可证的仓库或强 Copyleft（GPL/AGPL）项目不直接兼容；引用第三方 MIT / Apache-2.0 / BSD 等组件时，仍须保留并遵守其各自原有的许可证声明。
4. **生态声明方式（已在本仓库配置）**。
   - Cargo（工作区 `Cargo.toml`）：`license-file = "LICENSE"`（成员 crate 通过 `license-file.workspace = true` 继承；不使用 `license = "LicenseRef-..."`，以符合官方与 crates.io 规则）。
   - npm（`package.json`）：`"license": "SEE LICENSE IN LICENSE"`。
5. **二次分发与源文件标注建议**。
   - 再分发本软件或其衍生品时，请保留版权行与完整许可声明。
   - 在本项目中新建源代码文件时，建议在文件头部加入以下两行注释（遵循官方推荐格式，SPDX 行后不要追加 `|`）：
     ```text
     SPDX-License-Identifier: LicenseRef-MITNC-1.1
     Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
     ```
