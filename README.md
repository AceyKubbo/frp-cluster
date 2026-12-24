# FrpCluster · 集群控制面板

用于统一管理**第三方 frps / frpc 集群**的 Web 面板，支持直接 API 接入、批量纳管、批量运维编排与全链路网络拓扑可视化。

采用 **Bun 全栈一体化架构**：前后端共用一个 `package.json`、一份 `bun.lock`；开发与生产都是**单进程、单端口**（默认 `18765`），后端 Express 同时提供 `/api/v1` 与托管前端页面。

![Runtime](https://img.shields.io/badge/Bun-1.4+-fbf0df) ![Frontend](https://img.shields.io/badge/React-18-61dafb) ![Storage](https://img.shields.io/badge/Storage-SQLite(WAL)-044a64)

---

## 功能总览

### 1. 第三方 frps / frpc 直接接入（混合接入模式）
- **纯原生 API 直连（默认，无侵入）**：只需目标 frp 已开启 `webServer`（Dashboard / Admin），填写管理地址、用户名与密码即可，后端代为请求（不受浏览器跨域限制），支持 HTTPS 自签名跳过校验与请求超时。
- **自动兼容 FRP 新旧接口**：
  - 兼容旧版 `{ code: 200, msg: "..." }` 包装和新版直接返回 JSON / 文本。
  - 兼容 `snake_case` 与 `camelCase` 字段、`v1` 代理按类型查询与 `v2` 分页接口（`pageSize=200` 自动翻页，兼容新版 `spec`/`status.phase` 结构与 V1 `conf` 结构）。
  - 兼容 `clientID` 客户端标识（FRP v0.67+）及客户端在线/协议信息。
- **frps 原生侧能力**：服务运行参数、连接数、累计流量、全部 8 种协议（含 `stcp` / `sudp` / `xtcp` / `tcpmux`）代理列表与上下行流量、客户端列表（在线/离线/IP/主机名/版本/协议）、清理离线代理（`DELETE /api/proxies?status=offline`）。
- **frpc 原生侧能力**：代理运行状态、读取/写入 `frpc.toml`、热加载（`/api/reload`）、优雅停止（`/api/stop`），以及 **Store 动态代理**（增/查/改/删 `/api/store/proxies`，支持全部 8 种协议，含 `stcp`/`sudp`/`xtcp` 的 `secretKey` 与 `allowUsers`，无需重启）。
- **STCP / SUDP / XTCP 与 Visitor（访问端）完整支持**：
  - **协议字段兼容**：完整识别与下发 `stcp`（加密 TCP）、`sudp`（加密 UDP）、`xtcp`（P2P 打洞）及 `tcpmux`；自动从 `frpc.toml` 补齐 `/api/status` 不返回的 `secretKey`/`allowUsers`/`customDomains` 等字段并合并 Store 配置（与 frp 原生 Aggregator 一致：同名 Store 优先于文件配置）。
  - **Visitor 双通道管理**（节点详情新增「Visitor 访问端」页签，拓扑 Inspector 同步展示）：
    1. **Store 动态下发**：通过 `/api/store/visitors` 在线增/查/改/删，免重载即时生效（支持新版 frp）。
    2. **写入配置文件 TOML**：结构化写入 `frpc.toml` 的 `[[visitors]]`（自动拍平为 TOML 要求的扁平字段），写入前自动备份并触发 `/api/reload` 热加载——**无需开启 Store，兼容所有 frpc 版本**。
  - **一键配对**：在加密代理行点击钥匙图标即可生成预填好 `type`、`serverName`（自动剥离/填充 `serverUser`）与 `secretKey` 的 Visitor 表单；密钥在列表中默认掩码显示，支持查看与复制，审计日志绝不记录密钥明文。
- **可选 SSH 托管（补齐 frps 写能力）**：配置 SSH 主机、密码/私钥、配置路径、systemd 服务名后，可安全读取/修改 `frps.toml`、自动备份远端文件、重启 `frps` / `frpc` 服务。命令模板严格白名单校验，不做任意命令透传。
- **SSH 一键部署 frps / frpc 并自动纳管**：在「节点资源池 → SSH 部署」中填写 SSH 连接、目标版本、端口与 webServer 凭据，可先预览 TOML 与下载地址，再一键在远端 Linux（systemd）主机完成发布包下载校验、二进制安装、配置写入（旧文件自动备份）、systemd 单元注册与服务启动；部署成功后自动探测管理接口并按 endpoint 写入/更新面板节点（加密保存 SSH 与 API 凭据；frpc 可选择上游 frps 自动填充 `serverAddr`/`serverPort`，也可关闭自动纳管仅执行部署）。支持自定义版本、CPU 架构与下载地址模板。

### 2. 批量接入
- **CSV / JSON 批量导入**：支持文件上传或直接粘贴；分组（`group`）可选，留空归入默认资源池，也可自动按名称创建不存在的分组；支持按 endpoint 或 `(分组, 名称)` upsert、并发预探测连通性、跳过不可达新节点；提供 CSV（带 Excel BOM）与 JSON 模板下载。
- **从 frps 自动发现 frpc 并批量纳管（隧道直连优先）**：默认**不再取客户端上报的动态公网 IP（`clientIP`）**拼管理地址，而是识别该客户端在 frps 上指向本地 webServer（默认 `:7400` 或自定义端口，或明确命名为 `frpc-admin`/`webserver`）的 `tcp`/`http`/`https` 隧道，生成 `http://<frps入口>:<remotePort>` 或 `http(s)://<域名>[:vhost端口]` 直连地址；支持覆盖 frps 对外入口地址、本地 webServer 端口。默认只勾选「在线 + 隧道在线 + 经 frps 直连」的客户端；普通 SSH/RDP/业务隧道不会被误认成管理端；找不到管理隧道的客户端地址留空、不默认勾选（可手动填内网/VPN 地址）。也可显式切换「自定义地址模板」（支持 `{{frpsHost}}`、`{{adminPort}}`、`{{clientIP}}`、`{{hostname}}`、`{{clientID}}`、`{{webServerPort}}`），含 `{{clientIP}}` 的行不默认勾选并给出公网风险提示。支持接入前「预检所选连通性」、默认开启「不可达新节点自动跳过」（`skipUnreachable`，自动清理探测失败的新节点），并自动透传 `upstreamNodeId` 关联上游 frps。

### 3. 批量运维编排（15 种动作）
| 动作 | 适用对象 | 通道 | 风险 |
| --- | --- | --- | --- |
| `node.check` 连通巡检 | frps / frpc | API | 低 |
| `node.sync` 状态与拓扑同步 | frps / frpc | API | 低 |
| `frpc.reload` 热加载配置 | frpc | Admin API | 中 |
| `frpc.stop` 优雅停止 frpc | frpc | Admin API | 高 |
| `proxy.create` 批量下发 Store 代理（支持全部 8 种协议） | frpc (Store) | Store API | 中 |
| `proxy.update` 批量更新 Store 代理（含密钥/allowUsers） | frpc (Store) | Store API | 中 |
| `proxy.delete` 批量删除 Store 代理 | frpc (Store) | Store API | 高 |
| `visitor.create` 批量下发 Store Visitor（stcp/sudp/xtcp） | frpc (Store) | Store Visitor API | 中 |
| `visitor.update` 批量更新 Store Visitor | frpc (Store) | Store Visitor API | 中 |
| `visitor.delete` 批量删除 Store Visitor | frpc (Store) | Store Visitor API | 高 |
| `config.merge` TOML 片段深合并下发（proxies/visitors 按名合并） | frps (SSH) / frpc (API) | TOML 合并 + 写配置 | 高 |
| `config.replace` 整份 TOML 配置替换 | frps (SSH) / frpc (API) | 写前备份 | 高 |
| `service.restart` 重启 systemd 服务 | 开启 SSH 的节点 | SSH | 高 |
| `frp.upgrade` 批量升级 frp 版本 | 已纳管且开启 SSH 的 frps / frpc | SSH 下载发布包 + 替换二进制 | 高 |
| `frps.clearOffline` 清理离线代理 | frps | API | 低 |

批量引擎能力：
- **能力预检（Preflight）**：提前标出因类型不符、Store 未开启、未配 SSH、TOML/模板语法错误而不可执行的目标及原因。
- **批量升级 frp（`frp.upgrade`）**：仅对面板已纳管且开启 SSH 托管的节点生效（未纳管的发现客户端或未开启 SSH 的节点无法处理，预检自动跳过）。通过 SSH 自动探测 Linux 与 CPU 架构、定位 systemd `ExecStart` 或 PATH 中的 frpc/frps 二进制，下载对应版本发布包（支持 `downloadBaseUrl` 镜像模板），在目标目录校验新版 `--version` 后备份旧文件并原子替换；开启 `restart` 时重启服务并检查 active，重启或版本校验失败自动回滚旧二进制。
- **Dry-run 预演**：不发送任何写请求，只返回每台目标实际渲染后的代理参数/配置补丁供确认。
- **参数化模板**：名称、`serverName`、`secretKey` 支持 `{{nodeName}}`、`{{clientId}}`、`{{index}}`、`{{index0}}`；代理 `remotePort` 支持按目标递增（`portStep`），Visitor 的 `bindPort` 默认 `portStep=0`（各机器监听相同本地端口，也可设步长递增）；自动生成严格单协议块嵌套 `ProxyDefinition` / `VisitorDefinition`。
- **安全的 `config.merge` 数组合并**：`proxies` 与 `visitors` 默认按 `name` 逐项合并更新（保留未修改字段与其余条目，不会只写一个 `[[proxies]]` 就把现有隧道全部冲掉）；支持条目内写 `__delete = true` 按名删除，或 `mergeListByName: false` 恢复整组覆盖。未开启 Store 的 frpc 也可通过它批量下发 `[[proxies]]`（stcp）或 `[[visitors]]`。
- **执行控制**：并发池（1–20）、超时、失败重试（0–2 次）、遇错即停、中途取消、失败项一键重试。
- **备份与回滚**：每次写配置前落 SQLite 备份，节点详情可一键回滚；远端 SSH 写入同时生成 `.bak-<时间戳>` 文件。

### 4. 网络拓扑图
- 按可选分组（含默认资源池）泳道展示 **公网入口 → frps 服务端 → frpc 客户端 → 内网映射服务** 四层拓扑；跨分组 frpc 自动跟随真实上游 frps 所在泳道连线。
- **未直管客户端自动补全**：即使只接入了 frps，也会通过 `/api/clients` 把该 frps 下连着的第三方 frpc 画到图上（标“未直管”，可隧道直连的附“隧道可直连”徽标），可在图上直接一键预填纳管（同样只预填 frps 管理隧道地址，无隧道时不预填动态公网 IP）。
- 实时状态配色、流量速率标签、链路流动动画、链路聚焦（上下游高亮、其余淡出）、仅看异常、隐藏服务节点、搜索定位、拖拽自定义布局、MiniMap 与 **PNG 导出**。
- 点击节点打开侧边 Inspector 查看隧道端口与状态（含 STCP/加密共享说明、Visitor 摘要列表与直接新增 Visitor），可直接热加载、清理离线代理、快速新增映射或打开完整节点详情。

### 6. 面板数据配置导入导出（JSON / YAML）
- 在「系统设置 → 面板数据配置导入导出」可将面板自身的**分组、节点接入配置与系统设置**导出为 JSON 或 YAML 文件，也可上传文件或粘贴内容导入；不包含演示沙箱数据、用户账号、审计日志、告警与运行指标。
- 导出默认不包含节点管理密码与 SSH 凭据；管理员可显式勾选「包含密码与 SSH 私钥」以明文导出（前端与后端均校验仅 admin 可用），便于跨面板完整迁移。
- 导入采用增量合并：分组按名称、节点按 `(endpoint, kind)` 或 `(分组, 名称)` 匹配更新，不存在则新建（引用不存在的分组自动创建，`upstreamNode` 按名称解析上游 frps），不会删除现有节点；未提供的字段与已有凭据保持不变。支持「预演校验」（dry-run 事务回滚，仅返回统计与明细）后再正式导入，系统设置仅管理员可导入。
- 导入结果展示分组/节点新增、更新、失败统计及逐条失败/跳过原因，并写入审计日志 `panel_config.export` / `panel_config.import`。

### 7. 运维安全与企业特性
- 角色权限：`admin`（管理员）/ `operator`（运维）/ `viewer`（只读）。
- 密码使用 `scrypt` 加盐哈希；登录令牌 HMAC-SHA256 签名；HttpOnly Cookie + SameSite + 自定义请求头 CSRF 校验，兼容 Bearer Token；登录失败限流。
- 节点管理密码与 SSH 私钥均使用 **AES-256-GCM 加密落库**，API 响应只返回 `hasPassword` / `hasSshSecret`。
- SSRF 防护：仅允许 HTTP/HTTPS，拦截云元数据地址 `169.254.169.254`，禁止跟随 HTTP 重定向，超时与响应体限制。
- 后台定时采集（默认 15 秒）、SQLite 时序指标留存、离线/降级告警自动生成与恢复、告警确认、全量操作审计日志、SSE 实时推送。

---

## 快速开始（本地）

环境要求：**Bun >= 1.2**（推荐 Bun 1.4+，直接使用 Bun 原生执行 TypeScript 与内置 `node:sqlite`，无需安装 Node、Go 或独立数据库）。

```bash
bun install
bun run dev
```

- 打开 **`http://localhost:18765`** 即可（前端页面、Vite HMR 热更新、`/api/v1` 接口与 SSE 全部在同一个进程、同一个端口）。
- Bun 会自动读取项目根目录的 `.env` 文件（可复制 `.env.example` 为 `.env` 修改配置）。

本地首次启动默认账号：
- 用户名：`admin`
- 密码：`admin123`（可在启动前通过环境变量 `ADMIN_USER` / `ADMIN_PASSWORD` 指定，仅首次建库生效；登录后可在「系统设置 → 修改密码」修改）

### 生产模式运行

```bash
bun run build      # 使用 Vite 构建前端到 dist/client
bun run start      # 以 NODE_ENV=production 用 Bun 直接运行后端，同一进程托管前端与 API（端口 18765）
```

### 使用 Docker Compose

```bash
# 生产环境请先设置强密码与密钥（可写入 .env）
# PANEL_SECRET=<至少 32 位随机字符串>
# ADMIN_PASSWORD=<管理员强密码>
docker compose up -d --build
```

访问 `http://localhost:18765`。SQLite 数据保存在 `frpcluster-data` 卷中。

---

## 第三方 frp 侧配置准备

### frps（服务端）
开启 Dashboard `webServer` 后即可被面板直接监控与发现客户端：

```toml
bindPort = 7000

webServer.addr = "0.0.0.0"
webServer.port = 7500
webServer.user = "admin"
webServer.password = "your-strong-dashboard-password"
```

若需要面板直接修改 `frps.toml` 或重启 frps，在「接入节点 → SSH 托管」中额外填写该主机的 SSH 连接信息、`configPath`（如 `/etc/frp/frps.toml`）与 `serviceName`（如 `frps`）。使用 `useSudo` 时请确保对应 SSH 用户已配置 `NOPASSWD` sudo。

### frpc（客户端）
开启 Admin `webServer`，强烈建议同时配置 `clientID` 与 `[store]`：

```toml
serverAddr = "your-frps.example.com"
serverPort = 7000
clientID = "shop-shanghai-01"

webServer.addr = "0.0.0.0"   # 若仅本机管理可保持 127.0.0.1 并通过 SSH 隧道/映射暴露给面板
webServer.port = 7400
webServer.user = "admin"
webServer.password = "your-strong-admin-password"

[store]
path = "./store.json"
```

> **安全提示**：不要将 7500 / 7400 直接暴露到公网。推荐使用内网地址、VPN、堡垒机或安全组 IP 白名单让面板后端访问。若通过 frps 隧道纳管 frpc（例如 `[[proxies]]` 用 `type = "tcp"` 把本地 `127.0.0.1:7400` 映射到 frps 的某个 `remotePort`），面板连接的是 `http://<frps地址>:<remotePort>`——请为 `webServer` 配置强密码，并在 frps 安全组/防火墙中仅放行面板出口 IP 访问该映射端口，避免管理端口对全网开放。frpc 的 Store（含 `/api/store/proxies` 与 `/api/store/visitors`）仅在配置了 `store.path` 时开放（`store.json` 磁盘文件本身为扁平 JSON，而 Store HTTP API 收发嵌套 `ProxyDefinition`/`VisitorDefinition`，面板已自动处理转换）；文件内静态代理或 Visitor 也可直接在节点详情「代理隧道 / Visitor 访问端」选择「写入配置文件 TOML」管理，无需 Store。

### STCP / SUDP / XTCP 加密代理与 Visitor 配置说明

`stcp` / `sudp` / `xtcp` 与 `tcp`/`udp` 最大的区别是：**不在 frps 上开放公网端口**，而是由持有相同 `secretKey` 的 **Visitor（运行在另一台 frpc 上）**主动连接访问。典型部署只需两端各配一段（TOML 中字段必须**平铺**，不能嵌套 `[proxies.stcp]`）：

被访问端 frpc（暴露内网服务，如 RDP 3389）：
```toml
[[proxies]]
name = "secret-rdp"
type = "stcp"          # 或 sudp / xtcp
localIP = "127.0.0.1"
localPort = 3389
secretKey = "{{SECRET_4obcwpm4}}"
allowUsers = ["alice"] # 可选：限制允许访问的用户
```

访问端 frpc（在本机监听 `13389`，业务连接 `127.0.0.1:13389` 即可访问对端 3389）：
```toml
[[visitors]]
name = "visit-secret-rdp"
type = "stcp"          # 必须与对端代理 type 一致
serverName = "secret-rdp" # 对端代理名（若对端带 user 前缀可另配 serverUser）
secretKey = "{{SECRET_4obcwpm4}}" # 必须与对端 secretKey 完全一致
bindAddr = "127.0.0.1"
bindPort = 13389
```

XTCP 的 Visitor 还可选填 `protocol = "quic"`（或 `"kcp"`）、`keepTunnelOpen = true`、`fallbackTo`、`maxRetriesAnHour` 等字段，面板表单已内置这些选项。推荐工作流：
1. 在被访问端 frpc「代理隧道 → 新增代理」选 `stcp`/`sudp`/`xtcp` 下发加密代理（Store 或配置文件均可）。
2. 到访问端 frpc「Visitor 访问端 → 新增 Visitor」（或用批量中心「批量下发 Store Visitor」/「合并下发 TOML 片段」预设一键批量下发）配置对应 Visitor。
3. 面板会自动拦截嵌套 `[proxies.<type>]` 子表、缺失 `serverName`/`bindPort` 等非法 TOML，避免热加载失败。

---

## 批量导入字段说明

CSV 表头（同时兼容部分中文别名）：

```csv
kind,name,endpoint,username,password,group,serverAddr,serverPort,clientId,tags,tlsSkipVerify,sshHost,sshPort,sshUser,sshPassword,configPath,serviceName
frps,hk-frps-01,http://203.0.113.10:7500,admin,pass123,海外加速,,,,"海外,骨干",false,,,,,,
frpc,hk-edge-01,http://10.1.1.11:7400,admin,pass123,,hk-frps.example.com,7000,edge-01,"门店,Windows",false,,,,,,
```

`group` 列可整列省略或留空（上例第二行留空即归入「默认资源池」），也兼容旧表头 `cluster` 或中文 `分组` / `集群`。也可直接导入仅含 `kind,name,endpoint,username,password` 的精简 CSV；frpc 建议补充 `serverAddr` / `serverPort` / `clientId` 以获得更准确的拓扑连线。

---

## 环境变量

见 `.env.example`：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` / `HOST` | `18765` / `0.0.0.0` | 服务监听地址 |
| `PANEL_SECRET` | 自动生成并持久化到 `DATA_DIR/.panel-key` | 会话签名密钥；生产建议显式设置 |
| `ADMIN_USER` / `ADMIN_PASSWORD` | `admin` / `admin123` | 首次初始化管理员账号 |
| `DATA_DIR` / `DB_PATH` | `./data` | SQLite 数据库与密钥目录 |
| `POLL_INTERVAL_SEC` | `15` | 默认采集周期（秒），运行中可在设置页修改 |
| `METRICS_RETENTION_HOURS` | `72` | 时序样本保留小时数 |
| `SEED_DEMO` | `true` | 首次启动是否写入演示沙箱 |

---

## 资源池与可选分组

所有节点默认归入同一个内置「**默认资源池**」：接入节点时**无需选择分组**，拓扑、总览与列表直接围绕整体资源池和真实的 `frps → frpc` 连接关系组织。只有在需要按业务或用途筛选时，才可选创建「分组」：

- 分组只是非必填的逻辑标签，**不再区分生产/预发/边缘或地域**（环境、地域等信息可用节点 `tags` 表达）。
- 单个接入、批量导入时留空分组即归入默认资源池；指定的新分组名在批量导入时会自动创建。
- 默认资源池不可删除、不可重命名；解散自定义分组时可用 `DELETE /api/v1/clusters/:id?moveToDefault=true` 将组内节点自动迁回默认资源池。

## 演示沙箱说明

默认首次启动写入 3 个可选分组（华东核心分组、华南门店分组、海外加速分组，仅用于演示分组筛选与泳道效果）、4 个 frps、18 个纳管 frpc，并在 frps 客户端上报中附带若干“未直管”客户端：

- 所有演示节点 endpoint 形如 `demo://...` 并带 `演示沙箱` 标识，**绝不发出外部网络请求**。
- 演示节点有持续变化的上下行流量与连接数、历史 6 小时指标曲线、离线/降级样本、Store 动态增删改、TOML 读写备份、批量任务执行，均可在沙箱中真实操作并看到状态变化。
- 在「系统设置 → 演示沙箱管理」中可一键重置演示状态或移除全部演示节点；也可设置 `SEED_DEMO=false` 关闭初始演示数据。

---

## 测试与验证

```bash
bun run typecheck   # 前后端 TypeScript 类型检查
bun run test        # bun test：单元与 API 集成测试（内置本地 mock 第三方 frps/frpc，无需真实 frp 二进制）
bun run build       # 前端生产构建
bun run verify      # 以上全部依次执行

# 针对运行中的服务做冒烟测试（默认打 http://127.0.0.1:18765）
bun run smoke

# 浏览器端到端测试（使用本机 Chrome/Edge 与 playwright-core，无需下载浏览器）
# 会先检查登录、总览、拓扑、节点详情、批量预检、作业列表、审计与浅色主题，截图保存在 test-results/
bun run test:e2e
```

## 目录结构（单包全栈）

```text
shared/             前后端共享 DTO 类型
server/             Express 后端：认证、SQLite、FRP 适配器、SSH、批量引擎、拓扑、监控与静态托管
src/                React 前端：总览、拓扑、节点、批量中心、审计、设置
scripts/dev.ts      一体化开发入口（单进程单端口挂载 Express API + Vite middlewareMode HMR）
scripts/smoke.mjs   针对运行服务的端到端冒烟测试
docs/               设计文档、实施计划与前后端 API 契约
Dockerfile          基于 oven/bun 的全栈一体化镜像构建
docker-compose.yml  一键容器编排
```
