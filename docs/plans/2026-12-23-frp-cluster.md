# frpCluster Cluster Panel Implementation Plan

**Goal:** 交付可直接运行的第三方 FRP 集群 Web 管理面板，覆盖直连接入、批量接入与批量运维、网络拓扑和演示沙箱。

**Architecture:** Express + `node:sqlite` 后端统一代理第三方 frps/frpc API（及可选 SSH），React + React Flow 前端提供实时运维控制台，共享 `shared/types.ts` 与 `docs/api-contract.md`。

**Tech Stack:** TypeScript, Express 4, node:sqlite, undici, ssh2, @iarna/toml, React 18, Vite 6, @xyflow/react, dagre, Recharts, Lucide.

---

> 遵循工作区规则：未经用户明确要求不执行任何 `git commit` / `git push`（当前目录非 git 仓库）。

### Task 1: 契约、脚手架与依赖
- 创建 `package.json`、`tsconfig*.json`、`vite.config.ts`、`index.html`、`public/favicon.svg`、`.env.example`、`.gitignore`。
- 创建 `shared/types.ts` 与 `docs/api-contract.md`。
- 运行 `npm install` 安装依赖。

### Task 2: 后端基础设施与安全
- 文件：`server/config.ts`、`server/db.ts`、`server/security.ts`、`server/auth.ts`、`server/audit.ts`、`server/events.ts`。
- 实现 SQLite schema、加密、密码哈希、Cookie/Bearer 认证、RBAC、CSRF 自定义头校验、SSE Hub。
- 验证：`tsc --noEmit -p tsconfig.server.json`。

### Task 3: FRP 适配器、SSH 与演示引擎
- 文件：`server/frp/httpClient.ts`、`server/frp/httpAdapter.ts`、`server/frp/demo.ts`、`server/frp/service.ts`、`server/toml.ts`、`server/ssh.ts`。
- 实现 frps/frpc 采集、Store CRUD、配置读写/重载/停止/清理离线、SSH 备份/写入/重启、演示节点有状态模拟。
- 验证：`tests/http-adapter.test.ts`（本地 mock frps/frpc 服务）。

### Task 4: 监控、批量执行器、拓扑与路由
- 文件：`server/monitor.ts`、`server/batch.ts`、`server/topology.ts`、`server/app.ts`、`server/index.ts`、`server/seed.ts`。
- 实现轮询/指标/告警、11 种批量动作预检与并发执行、拓扑聚合、全部 REST/SSE 路由、静态资源托管与种子数据。
- 验证：`tests/batch.test.ts`、`tests/api.integration.test.ts`。

### Task 5: 前端应用与拓扑可视化
- 文件：`src/**`（登录页、主布局、总览、节点管理/详情/导入/发现、批量中心、拓扑画布与检查器、审计日志、系统设置）。
- 实现完整交互与「深色工业控制室 / NOC」视觉，支持浅色切换。
- 验证：`tsc --noEmit -p tsconfig.json`、`vite build`。

### Task 6: 部署、文档与端到端验收
- 文件：`Dockerfile`、`docker-compose.yml`、`README.md`、`scripts/smoke.mjs`。
- 运行 `npm run verify`，启动服务执行 smoke 脚本检查登录、演示数据、CRUD、批量任务与拓扑接口；用浏览器打开核对页面渲染。
