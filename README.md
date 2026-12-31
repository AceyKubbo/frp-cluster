# FrpCluster · FRP 集群控制面板（桌面版）

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](./LICENSE)
![Version](https://img.shields.io/badge/Version-1.2.0-2563eb)
![Tauri](https://img.shields.io/badge/Tauri-2-24c8db)
![Rust](https://img.shields.io/badge/Rust-1.92%2B-orange)
![React](https://img.shields.io/badge/React-18-61dafb)

FrpCluster 是面向第三方 FRP 集群的跨平台桌面管理工具，统一管理已有的 `frps` 与 `frpc`。采用 **Tauri 2 + Rust 本地内核 + React 18** 架构，业务逻辑、数据库、HTTP 采集与 SSH 会话均在本地执行，不依赖 Node/Bun 后端服务，也不开放本地 HTTP 监听端口。

## 核心功能

- **节点纳管**：直连 frps Dashboard 与 frpc Admin API，支持自动发现客户端、CSV/JSON 批量导入、分组标签及 Store 动态代理与 Visitor 管理。
- **全协议支持**：支持 `tcp`、`udp`、`http`、`https`、`tcpmux`、`stcp`、`sudp`、`xtcp` 及加密、压缩、域名等参数配置。
- **SSH 托管与批量运维**：通过内置 SSH 客户端一键部署 FRP、写盘配置、重启服务与批量升级；内置 15 类批量动作，支持 Dry-Run、并发控制、重试与进度追踪。
- **态势与拓扑**：提供总览看板、基于 `@xyflow/react` 的全链路拓扑（支持 2x PNG 导出）、实时指标刷新与告警中心。
- **安全与权限**：本地 `scrypt` 密码认证、`admin` / `operator` / `viewer` 三级 RBAC、AES-256-GCM 凭据加密、SSRF 防护与审计日志。
- **桌面体验**：支持旧版数据库无损迁移、自定义数据目录、JSON/YAML 配置导入导出、演示沙箱、单实例运行与深浅色主题。

## 界面导航

| 路由 | 用途 |
| --- | --- |
| `#/overview` / `#/topology` | 全局态势看板、链路拓扑查看与 PNG 导出 |
| `#/nodes` | 节点接入、自动发现、批量导入、SSH 部署及代理/Visitor 编辑 |
| `#/batch` / `#/audit` | 批量作业编排与历史详情、操作审计检索与导出 |
| `#/settings` | 基础设置、接入指南、配置导入导出、账户权限与演示沙箱 |

## 安装与使用

### 下载预编译包

GitHub Actions 的 **Build Desktop** 工作流提供以下产物，正式 Release 均附带 `SHA256SUMS.txt`：

| 平台 | 产物 | 说明 |
| --- | --- | --- |
| Windows x64 | `*_x64-setup.exe` / `*_windows-x64-portable.exe` | NSIS 安装包（推荐）或免安装便携版，需 WebView2 |
| macOS | `*_aarch64.dmg` / `*_x64.dmg` | Apple Silicon 或 Intel 安装镜像 |
| Linux x86_64 | `*.AppImage` / `*.deb` | AppImage 赋可执行权限后直接运行，或使用 `apt install` 安装 deb |

当前构建未配置代码签名证书：Windows SmartScreen 请选择「更多信息 → 仍要运行」；macOS 请右键「打开」，若提示“已损坏”可执行 `sudo xattr -cr /Applications/FrpCluster.app`。

### 源码开发与构建

环境要求：**Bun >= 1.2.0**、**Rust >= 1.92** 及 Tauri 2 系统依赖（Windows 需 MSVC Build Tools 与 WebView2，macOS 需 Xcode Command Line Tools）。

Linux（Debian / Ubuntu）依赖：
```bash
sudo apt-get install -y libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev \
  librsvg2-dev libsoup-3.0-dev libjavascriptcoregtk-4.1-dev libxdo-dev libssl-dev \
  patchelf file build-essential
```

常用命令：
```bash
bun install --frozen-lockfile   # 安装依赖
bun run dev                     # 开发模式启动
bun run build                   # 构建发布安装包（输出至 target/release/bundle/）

# 检查与测试
bunx tsc --noEmit -p tsconfig.json
bunx vitest run
cargo check --workspace --locked
cargo test --workspace --locked
```

指定打包格式：`bun ./node_modules/@tauri-apps/cli/tauri.js build --bundles nsis|dmg|deb,appimage`。推送 `v*` 标签，或在 `main` 分支修改 `src-tauri/tauri.conf.json` 中的版本号，都会自动触发跨平台打包并创建对应版本的 GitHub Release（`v<版本号>`）。

## 首次启动与接入

### 初始化与登录

首次启动会进入初始化引导页，可全新创建数据库或从旧版 `data` 目录迁移（不修改源文件）。全新初始化会创建管理员账号（默认用户名 `admin`，可用 `ADMIN_USER` 覆盖）：

- 未设置 `ADMIN_PASSWORD` 时自动生成 20 位随机密码，登录页会提供一键填入入口，同时保存于数据目录的 `initial-admin-password.txt`。
- **首次登录后请立即修改密码**；修改成功后初始凭据文件会自动清除。协作账号（`operator` / `viewer`）在「系统设置 → 账户与权限」中创建。

### FRP 管理接口配置

无需定制 FRP 二进制，只需在目标进程中开启原生 `webServer`：

**frps 最小配置**
```toml
bindPort = 7000
webServer.addr = "0.0.0.0"
webServer.port = 7500
webServer.user = "admin"
password = "请修改为强密码"
```

**frpc 最小配置**（开启 `[store]` 后可在线增删改动态代理）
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

首次添加 `[store].path` 后需重启一次 frpc；配置 `clientID` 有助于拓扑精确对齐客户端。加入面板支持四种方式：手动新建、从 frps 自动发现、CSV/JSON 导入、SSH 一键部署。

> **安全提示**：请勿将 7500/7400 管理端口直接暴露公网，建议仅监听内网或通过 VPN 访问并配置防火墙白名单。默认开启的演示沙箱可在「系统设置 → 基础设置」中关闭或清理。

## 数据目录与环境变量

数据目录优先级：`FRPCLUSTER_DATA_DIR` > 引导页保存的目录指针（`data-dir.json`）> `FRPCLUSTER_DEFAULT_DATA_DIR` 或系统应用本地数据目录（应用标识 `com.frpcluster.desktop`）。数据库为 `frpmesh.db`，日志位于 `logs/frpcluster.log`（按日滚动）。

| 环境变量 | 说明 |
| --- | --- |
| `FRPCLUSTER_DATA_DIR` / `FRPCLUSTER_DEFAULT_DATA_DIR` | 强制指定本次数据目录 / 覆盖默认根目录 |
| `FRPCLUSTER_LEGACY_SCAN_DIR` | 额外指定旧版数据库自动扫描目录 |
| `ADMIN_USER` / `ADMIN_PASSWORD` | 初始管理员用户名与密码（仅在初始化空库时生效） |
| `SEED_DEMO` | 是否注入演示节点（默认 `true`，设为 `false`/`0` 关闭） |
| `RUST_LOG` | 日志过滤级别，默认 `frp_core=info,frpcluster=info,warn` |

## 项目结构

```text
src/                # React 18 + TypeScript 前端（Vite 构建，通过 Tauri IPC 通信）
src-tauri/          # Tauri 2 桌面外壳与 Rust 命令桥接
crates/frp-core/    # 纯 Rust 核心业务库（api / batch / db / deploy / frp / ssh 等）
shared/             # 前后端共享 TypeScript 类型
server/、Dockerfile # v1.1 Bun/Express 旧版服务端，仅作迁移参考，桌面版不使用
```

## 许可协议声明

本项目采用 **[MIT + No Capture License（`MITNC-1.1`）](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)** 许可协议。

- **SPDX 标识**：`LicenseRef-MITNC-1.1`
- **版权所有**：`Copyright (c) 2026 AceyKubbo`
- **许可证全文**：见根目录 [`LICENSE`](./LICENSE) 文件。
