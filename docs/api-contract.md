# frpCluster API 与前后端契约（实现必须严格遵守）

所有接口前缀 `/api/v1`，返回 JSON（SSE 与模板下载除外）。共享类型定义在 `shared/types.ts`，前后端直接 import 这些类型，不要自行改变字段名。

## 通用约定

- 登录后服务端设置 HttpOnly Cookie `frp_session`（SameSite=Lax），同时返回 `{ user, token }`，前端也可以用 Bearer Token。
- 前端所有请求封装在 `src/api/client.ts`：
  - 自动携带 `credentials: 'include'`
  - 非 GET 请求携带 `X-Requested-With: XMLHttpRequest`（服务端校验 Cookie 请求的该头以防 CSRF）
  - 401 时触发全局退出到登录页（登录接口自身除外）
  - 非 2xx 抛出带服务端 `{ error }` 中文信息的 Error
- 权限角色：`admin`（全部+用户/设置管理）、`operator`（节点与批量运维读写）、`viewer`（只读 GET + 登录/退出/改自己密码）。服务端强制执行 RBAC。
- 批量类接口返回 200 由调用方看逐项结果；参数错误 400 `{ error, details? }`，无权限 403，未登录 401，不存在 404，冲突 409，能力不支持 422。

## 认证 `/auth`
- `POST /auth/login` body `{ username, password }` -> `{ user: UserDto, token: string }`
- `POST /auth/logout` -> `{ ok: true }`
- `GET /auth/me` -> `{ user: UserDto }`
- `POST /auth/password` body `{ currentPassword, newPassword }` -> `{ ok: true }`

## 总览 `/overview`
- `GET /overview?hours=6` -> `OverviewDto`（chart 为聚合后的时间序列 MetricPoint[]）

## 集群 `/clusters`
- `GET /clusters` -> `ClusterDto[]`
- `POST /clusters` body `{ name, code?, environment?, region?, description?, color?, tags? }` -> `ClusterDto`
- `PATCH /clusters/:id` 同上可选字段 -> `ClusterDto`
- `DELETE /clusters/:id` -> `{ ok: true }`（有节点时 409，除非 `?force=true` 不删除节点而是禁止；前端先提示清空）

## 节点 `/nodes`
- `GET /nodes` 查询参数 `kind,status,clusterId,tag,q` -> `NodeDto[]`
- `POST /nodes` body `NodeUpsertInput` -> `NodeDto`（保存后立即异步探测一次；若 password 提供则 AES-GCM 加密保存）
- `POST /nodes/test` body `Partial<NodeUpsertInput> & { nodeId?: string }` -> `{ ok: boolean, latencyMs: number|null, version?: string, capabilities: Partial<NodeCapabilities>, message: string, serverInfoPreview?: Record<string, unknown> }`（若传 nodeId 且未传 password，使用已保存密码）
- `POST /nodes/import` body `{ items: Array<Record<string, unknown>>, autoProbe?: boolean, skipUnreachable?: boolean, upsert?: boolean }` -> `ImportResult`。items 元素兼容中/英文键：`kind/type` (`frps`/`frpc`), `name`, `endpoint/url/adminUrl`, `username/user`, `password`, `cluster/clusterName/clusterId`（集群名不存在自动创建）, `serverAddr`, `serverPort`, `clientId/clientID`, `tags`（字符串逗号分隔或数组）, `tlsSkipVerify`, `sshHost`, `sshPort`, `sshUser`, `sshPassword`, `sshPrivateKey`, `configPath`, `serviceName`。上限 200 条。`upsert` 默认 true，按 `(endpoint)` 或 `(name, clusterId)` 匹配更新。
- `GET /nodes/import/template?format=csv|json` -> 文本文件下载（Content-Disposition attachment）
- `POST /nodes/discover` body `{ frpsNodeId: string, addressTemplate?: string }` -> `{ clients: DiscoveredClient[] }`。`addressTemplate` 默认 `http://{{clientIP}}:7400`，支持 `{{clientIP}}`、`{{hostname}}`、`{{clientID}}` 占位符。服务端从 frps 拉 `/api/clients` 和代理列表，关联已纳管节点。
- `GET /nodes/:id` -> `NodeDetailDto`（实时采集并更新缓存，失败也返回最近缓存+节点错误信息，HTTP 200）
- `PATCH /nodes/:id` body 部分 `NodeUpsertInput` -> `NodeDto`
- `DELETE /nodes/:id` -> `{ ok: true }`
- `POST /nodes/:id/probe` -> `{ node: NodeDto, ok: boolean, message: string }`
- `GET /nodes/:id/metrics?hours=24` -> `MetricPoint[]`
- `GET /nodes/:id/config` -> `{ content: string, source: 'api'|'ssh'|'demo', editable: boolean, reason?: string }`
- `PUT /nodes/:id/config` body `{ content: string, reload?: boolean, restart?: boolean, note?: string }` -> `{ ok: true, message: string, backupId: string }`（写入前校验 TOML、存配置备份；frpc 用 PUT `/api/config` 后可选 GET `/api/reload`；frps 必须有 SSH，写入远端前远端 cp 备份；演示节点模拟成功）
- `GET /nodes/:id/config/backups` -> `ConfigBackupDto[]`
- `POST /nodes/:id/config/restore` body `{ backupId: string, reload?: boolean, restart?: boolean }` -> `{ ok: true, message: string, backupId: string }`
- `GET /nodes/:id/store/proxies` -> `{ proxies: Array<Record<string, unknown>>, enabled: boolean }`（Store 未开启时 enabled=false、proxies=[]，不报错）
- `POST /nodes/:id/store/proxies` body `{ proxy: Record<string, unknown> }` -> `{ ok: true, proxy: Record<string, unknown> }`
- `PUT /nodes/:id/store/proxies/:name` body `{ proxy: Record<string, unknown> }` -> `{ ok: true, proxy: Record<string, unknown> }`
- `DELETE /nodes/:id/store/proxies/:name` -> `{ ok: true }`
- `POST /nodes/:id/actions` body `{ action: 'reload'|'stop'|'restart'|'clearOffline', params?: Record<string, unknown> }` -> `{ ok: boolean, message: string, output?: unknown }`

## 批量作业 `/batch`
- `GET /batch/actions` -> `BatchActionMeta[]`，包含 11 种 action：`node.check`, `node.sync`, `frpc.reload`, `frpc.stop`, `proxy.create`, `proxy.update`, `proxy.delete`, `config.merge`, `config.replace`, `service.restart`, `frps.clearOffline`
- `POST /batch/preflight` body `BatchCreateInput` -> `PreflightResult`
- `POST /batch/jobs` body `BatchCreateInput` -> `{ job: BatchJobDto }`（若 preflight.eligible===0 返回 400 `{ error, preflight }`；异步后台执行，立即返回 queued/running job）
- `GET /batch/jobs?limit=50&status=` -> `BatchJobDto[]`
- `GET /batch/jobs/:id` -> `{ job: BatchJobDto, items: BatchJobItemDto[] }`
- `POST /batch/jobs/:id/cancel` -> `{ job: BatchJobDto }`
- `POST /batch/jobs/:id/retry` -> `{ job: BatchJobDto }`（针对原任务 failed 项创建新任务，parentJobId 指向原任务）

### 批量动作 params 约定（前后端必须一致）
- `node.check` / `node.sync`: `{}`（两者行为一致：立即采集并更新节点缓存）
- `frpc.reload`: `{ strictConfig?: boolean }`
- `frpc.stop`: `{}`（高危，前端确认输入节点数或 "STOP"）
- `frps.clearOffline`: `{}`（DELETE `/api/proxies?status=offline`）
- `service.restart`: `{ useSudo?: boolean }`（通过 SSH `systemctl restart <serviceName>`；演示节点模拟）
- `proxy.create` 两种模式（二选一，优先 `templateJson` 字符串若提供）：
  1. 表单模式 params：`{ mode?: 'form', nameTemplate: string, type: 'tcp'|'udp'|'http'|'https'|'tcpmux', localIP: string, localPort: number, remotePort: number, portStep?: number, customDomains?: string, subdomain?: string }`
     - 名称占位符：`{{nodeName}}`、`{{clientId}}`、`{{index}}`（从 1 开始）、`{{index0}}`（从 0 开始）；名称清洗为 `[A-Za-z0-9_-]`，空则回退 `proxy-<index>`
     - `remotePort` 对 tcp/udp 每台递增 `remotePort + targetIndex * (portStep ?? 1)`；http/https 不传 remotePort（除非用户 templateJson 显式写）；tcpmux 默认 `{ multiplexer: 'httpconnect', localIP, localPort, customDomains }`
     - 生成的新版 Store 定义必须是嵌套结构，例如 `{ name: 'ssh-node1', type: 'tcp', tcp: { localIP: '127.0.0.1', localPort: 22, remotePort: 20001 } }`；http 示例 `{ name, type:'http', http: { localIP, localPort, customDomains: [...] } }`
  2. 高级模板模式 params：`{ templateJson: string }`（JSON 字符串，内部所有字符串值支持占位符替换，解析失败 preflight 标记不可执行）
- `proxy.update` params：`{ names?: string, namePrefix?: string, remotePort?: number, portStep?: number, localIP?: string, localPort?: number, customDomains?: string }`。按 names 逗号分隔精确匹配，或 namePrefix 前缀匹配每个目标 Store 中的代理；读取原 Store proxy 定义后合并修改对应 `<type>` 子对象，再 PUT `/api/store/proxies/:name`；若 remotePort 提供且 portStep 提供，按目标内匹配序号递增。无匹配则该目标失败并提示。
- `proxy.delete` params：`{ names?: string, namePrefix?: string }`。删除匹配的 Store 代理。
- `config.merge` params：`{ patchToml: string, reload?: boolean }`（patchToml 为 TOML 片段，解析后深合并到当前配置对象；嵌套表递归合并，标量/数组覆盖；序列化回 TOML 后 PUT/SSH 写入，frpc 默认可选 reload，frps 通过 SSH restart）
- `config.replace` params：`{ content: string, reload?: boolean, restart?: boolean }`（整份 TOML 校验并替换）

## 拓扑 `/topology`
- `GET /topology` -> `TopologyGraph`
  - 每个集群一条 `TopologyLane`（lane.id = `lane-<clusterId>`）
  - 每个集群一个 `kind:'entry'` 节点（id `entry-<clusterId>`，label `公网访问入口`）
  - 每个 frps/frpc 纳管节点一个节点（id = `node-<nodeId>`，refId=nodeId）
  - 对每个 frps 的 `/api/clients` 中在线或离线的客户端，若未匹配到纳管的 frpc 节点（通过 `clientID`、`clientId`、hostname 匹配，或 proxies.clientId 匹配），补充 `managed:false` 的 `kind:'frpc'` 节点（id `disc-<frpsId>-<safeKey>`）
  - frps 与 frpc 间连线 `source: frpsNode.id, target: frpcNode.id`，状态离线/在线正确反映
  - 每个 frpc（纳管或发现）对应一个聚合服务节点 `kind:'service'`（id `svc-<frpcGraphNodeId>`），label 如 `12 个内网映射`，sublabel 展示代表端口（如 `:22 :8080 :3306`），`proxies` 字段带该客户端相关 ProxyDto[]（最多 50 个）
  - entry -> 每个 frps 连线，展示入口流量或连接信息

## 审计 / 告警 / 设置 / 用户 / 事件
- `GET /audit?limit=50&offset=0&status=&action=&q=` -> `{ items: AuditLogDto[], total: number }`
- `GET /alerts?status=` -> `AlertDto[]`（status 为空返回 active+acked 优先排序）
- `POST /alerts/:id/ack` -> `AlertDto`
- `GET /settings` -> `SettingsDto`
- `PUT /settings` body 部分 `SettingsDto` -> `SettingsDto`（仅 admin）
- `POST /settings/demo/reset` -> `{ ok: true }`（重置演示数据，admin/operator）
- `POST /settings/demo/clear` -> `{ ok: true, removed: number }`（移除 isDemo 节点与集群）
- `GET /users` -> `UserDto[]`（admin）
- `POST /users` body `{ username, password, displayName, role }` -> `UserDto`（admin）
- `PATCH /users/:id` body `{ displayName?, role?, password? }` -> `UserDto`（admin）
- `GET /events` -> SSE `text/event-stream`，发送 `data: {"type":"nodes"|"batch"|"alerts"|"overview","ts":"..."}\n\n`；每 25 秒发 `: ping\n\n` 心跳。Cookie 认证即可访问。

## 第三方 FRP 原生 API 适配细节（后端）

1. Basic Auth：`Authorization: Basic base64(user:password)`。请求超时 `timeoutMs`（默认 6000ms，上限 30000），`redirect: 'error'` 或 `'manual'`（禁止跟随跳转 SSRF）。`tlsSkipVerify` 用 `undici` `Agent({ connect: { rejectUnauthorized: false } })` 作为 dispatcher。拒绝云元数据地址 `169.254.169.254` / `metadata.google.internal` 和非 http/https（demo:// 只内部演示用）。
2. 响应解包兼容：
   - 旧版 `{ code: 200, msg: "{...json string...}" }`：若 `msg` 字符串以 `{` 或 `[` 开头则 JSON.parse，否则返回字符串 `msg`。
   - 新版直接 JSON 对象/数组、或纯文本 TOML：原样返回。
   - HTTP 非 2xx 抛出包含状态码和截断消息的错误（404 在探测 Store 时视为 Store 未开启，不当作节点离线）。
3. frps 采集：
   - `GET /api/serverinfo`（必需）
   - `GET /api/clients`（失败可容忍，旧版无此接口则空数组）
   - 代理列表：优先尝试 `/api/v2/proxies?page=1&pageSize=500`（若返回 items/proxies 数组则使用）；否则根据 `serverInfo.proxy_type_count || serverInfo.proxyTypeCount` 的 keys 加上 `['tcp','udp','http','https','stcp','sudp','xtcp','tcpmux']` 并发请求 `/api/proxy/{type}`，读取 `{ proxies: [...] }` 或数组，404/400 类型忽略，最后按 `name` 去重合并。
   - `serverInfo` 字段同时兼容 camelCase 和 snake_case：`bindPort|bind_port`、`vhostHTTPPort|vhost_http_port`、`totalTrafficIn|total_traffic_in`、`totalTrafficOut|total_traffic_out`、`curConns|cur_conns`、`clientCounts|client_counts`、`proxyTypeCount|proxy_type_count`。
   - ProxyStatsInfo 的 `conf` 里字段可能是 `remote_port` 或 `remotePort`、`custom_domains` 或 `customDomains`、`local_ip`/`localIP` 等。
   - `/api/clients` 返回的 `clientID`/`clientId`、`clientIP`/`clientIP`/`ip`、`runID`/`runId` 做兼容。
4. frpc 采集：
   - `GET /api/status`（必需）返回 `{ [type]: Array<{ name,type,status,err,local_addr|localAddr,remote_addr|remoteAddr,plugin,source }> }`
   - 探测 Store：`GET /api/store/proxies` 200 且非 404 -> `capabilities.store=true`，从 `{ proxies: [...] }` 或数组取 Store 定义，合并到对应 proxy DTO（`source='store'`，`raw` 存完整定义便于编辑）。
   - 配置：`GET /api/config` 返回纯 TOML（或解包后的字符串）；写配置 `PUT /api/config`，body 直接为 TOML 字符串，`Content-Type: text/plain; charset=utf-8`；重载 `GET /api/reload?strictConfig=true|false`；停止 `POST /api/stop`（FRP 返回体可能为空）。
5. SSH（使用 `ssh2`）：密码或私钥认证，超时 10s。命令拼接必须严格白名单校验：`configPath` 必须匹配 `^\/[a-zA-Z0-9._/-]+$` 且不含 `..`，`serviceName` 必须匹配 `^[a-zA-Z0-9@._-]+$`。读配置 `cat -- <q(path)>`；写配置先远端 `cp -- <q(path)> <q(path)>.bak-<ts>`，再把 base64 内容 `echo <base64> | base64 -d | [sudo -n] tee <q(path)> >/dev/null`；重启 `[sudo -n] systemctl restart <serviceName>`（服务名作为独立单词且校验过，不做通用 shell 透传）。退出码非 0 抛出 stderr。

## SQLite 与并发
- 使用 Node 内置 `node:sqlite` 的 `DatabaseSync`（无需原生编译依赖），开启 WAL。数据库路径 `DATA_DIR/frpmesh.db`（默认 `./data`）。测试可通过环境变量 `DATA_DIR` 指向临时目录、`DB_PATH` 指定具体文件。
- 所有密码/API 密钥/SSH 私钥用 AES-256-GCM 加密落库（密钥来自 `PANEL_SECRET` 派生或持久化到 `DATA_DIR/.secret-key` 的随机 32 字节）。任何接口绝不返回密文或明文密码，只返回 `hasPassword` / `hasSshSecret`。
- 配置备份表 `config_backups` 保存写入前内容（敏感文件，本地 SQLite 文件权限默认）。
- 后台轮询默认 15 秒采集所有节点（并发 6），写 `node_states` 与 `metric_samples`（清理超期样本），检测 online/offline/degraded 状态迁移并生成/恢复 alerts。SSE 广播变更。
