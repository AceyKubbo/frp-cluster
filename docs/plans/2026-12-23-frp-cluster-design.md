# FrpMesh 隧网 — 第三方 FRP 集群管理面板设计

日期：2026-12-23
状态：用户已选定「混合接入（推荐）」，授权直接实现。

## 1. 目标与边界

- 无侵入直连第三方 `frps`（Dashboard `webServer`）与 `frpc`（Admin `webServer`），支持 HTTP Basic Auth、HTTPS 自签名开关、超时控制。
- 批量接入：CSV / JSON 批量导入（自动建集群、upsert、并发预探测）、从 frps 发现已连接的 frpc 并按地址模板批量纳管。
- 批量运维：预检能力匹配、Dry-run 预演、并发池执行、超时/取消、失败重试、逐项日志与持久化历史。
- frpc 写能力：原生 Admin API（读配置、写配置、热加载、停止）+ Store API（动态增删改代理，无需重启，兼容嵌套新版 `ProxyDefinition`）。
- frps 写能力：原生 API 仅支持清理离线代理（`DELETE /api/proxies?status=offline`）；修改 `frps.toml` 与重启通过可选 SSH 执行器完成，带配置备份与严格命令白名单。
- 网络拓扑：按集群泳道呈现公网入口、frps、已纳管 frpc、frps 发现但未直管的 frpc、聚合内网服务与映射端口，链路状态、流量速率实时更新。
- 演示沙箱：开箱即用的 3 集群 / 多 frps / 多 frpc（含离线、降级、仅被发现客户端）真实感模拟，所有批量与拓扑操作均可体验。

## 2. 架构

单仓库 TypeScript 全栈：

- 前端：React 18 + Vite 6 + React Router 7 + `@xyflow/react` + `@dagrejs/dagre` + Recharts + Lucide。 bespoke CSS「深色工业控制室 / NOC」视觉（石墨底色、信号青、琥珀告警、等宽指标字体），支持浅色主题切换。
- 后端：Node.js 24 + Express 4 + `node:sqlite`（WAL，零原生编译）+ `undici`（支持自签名 dispatcher、超时、禁重定向 SSRF 防护）+ `@iarna/toml` + `ssh2`。
- 通信：REST `/api/v1` + SSE `/api/v1/events` 实时刷新；生产由后端直接托管 `dist/client`。
- 安全：scrypt 密码哈希、HMAC 签名会话（HttpOnly SameSite Cookie + `X-Requested-With` CSRF 校验，兼容 Bearer）、RBAC（admin/operator/viewer）、AES-256-GCM 凭据加密、SSRF 元数据地址拦截、TOML 写前校验与备份、审计日志。

## 3. 数据模型

- `users`：用户名、scrypt 哈希、角色、显示名。
- `clusters`：名称、编码、环境、地域、颜色、标签、`is_demo`。
- `nodes`：类型 frps/frpc、管理 endpoint、加密凭据、TLS/超时、拓扑关联（serverAddr/serverPort/clientId/upstreamNodeId）、SSH 可选托管字段与加密私钥/密码、服务名/配置路径、`is_demo`。
- `node_states`：状态、延迟、版本、能力 JSON、serverInfo/proxies/clients/storeProxies JSON、最近错误、采集时间。
- `metric_samples`：时间序列流量累计值与速率、连接数、客户端数、在线/总代理数（定期清理）。
- `batch_jobs` / `batch_job_items`：批量任务参数、并发/重试/预演选项、进度计数、逐项结果/耗时/备份 ID。
- `config_backups`：每次覆盖前的 TOML 全文与来源说明，支持一键回滚。
- `alerts` / `audit_logs`：状态迁移告警与确认，关键操作审计。

## 4. 拓扑生成规则

每条集群泳道：`公网入口(entry)` → `frps` → `frpc(纳管或从 frps 发现)` → `内网服务聚合(service)`。frpc 与 frps 的归属优先使用显式 `upstreamNodeId`，其次 `serverAddr:serverPort` 与 frps endpoint 主机及 bindPort 匹配，再次 `clusterId` 内匹配；frps `/api/clients` 与代理 `clientId` 用于把未直管客户端补入拓扑。前端用 dagre LR 分层，在每个 lane 内计算布局并包一层自定义泳道背景框；支持节点/状态/集群筛选、异常-only、搜索定位、链路聚焦（上下游高亮，其余淡出）、点击打开详情抽屉并直接执行运维动作、PNG 导出。

## 5. 错误处理与降级

- 节点单次探测失败标记 offline/degraded，但保留上次缓存的代理/客户端快照，拓扑以虚线与告警色展示。
- frps 未开启 `/api/clients`（老版本）时退化为代理 `clientId` 推导客户端。
- frpc Store 未开启返回 `store=false`，UI 提示开启 `store.path` 并提供 TOML 合并下发入口。
- 批量任务逐项隔离异常，记录明确中文原因；取消通过 AbortController 取消在途 HTTP 请求。

## 6. 验证策略

- Node test runner：凭据加密往返、TOML 合并/模板渲染、权限中间件、批量预检/执行/Dry-run。
- 本地 mock HTTP server 模拟第三方 frps/frpc（含 Basic Auth、旧版 `{code,msg}` 包装、新版裸 JSON、Store CRUD、TOML PUT/reload），验证直连适配器与发现逻辑，无需本机 Go/frp 二进制。
- API 集成测试：登录、集群/节点 CRUD、导入、拓扑图结构、批量代理下发与配置合并、备份回滚、审计记录。
- 前端 `tsc` 类型检查 + `vite build`，并启动服务进行页面与接口端到端检查。
