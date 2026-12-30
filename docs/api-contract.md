# FrpCluster API 与前后端契约（实现必须严格遵守）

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

## 可选分组 `/clusters`（底层复用 clusters 表）
- 分组是**非必填**的逻辑标签，不再是环境/地域分类：`code`、`environment`、`region` 仅为兼容旧库保留字段，新建分组默认为空，界面不展示（环境/地域标签请用节点 `tags`）。
- 系统内置**默认资源池**（`id = 'default-pool'`，`name = '默认资源池'`，`isDefault: true`），固定排在 `GET /clusters` 第一位，**不可删除、不可重命名、不可重复创建同名分组**。
- `GET /clusters` -> `ClusterDto[]`（始终包含内置默认资源池）
- `POST /clusters` body `{ name, description?, color?, tags? }` -> `ClusterDto`（同名 409）
- `PATCH /clusters/:id` body `{ name?, description?, color?, tags? }` -> `ClusterDto`（默认资源池仅允许改描述/颜色/标签）
- `DELETE /clusters/:id` -> `{ ok: true }`：删除默认资源池返回 400；分组下有节点默认返回 409，传 `?moveToDefault=true`（或 `?force=true`）时先把组内节点迁回默认资源池再删除分组。

## 节点 `/nodes`
- `GET /nodes` 查询参数 `kind,status,clusterId(或 groupId，兼容分组 id 或名称),tag,q` -> `NodeDto[]`
- `POST /nodes` body `NodeUpsertInput` -> `NodeDto`（`clusterId` **可选**，留空/不传归入默认资源池；也可传 `group`/`groupId` 指定已有分组名称或 ID。保存后立即异步探测一次；若 password 提供则 AES-GCM 加密保存）
- `POST /nodes/test` body `Partial<NodeUpsertInput> & { nodeId?: string }` -> `{ ok: boolean, latencyMs: number|null, version?: string, capabilities: Partial<NodeCapabilities>, message: string, serverInfoPreview?: Record<string, unknown> }`（若传 nodeId 且未传 password，使用已保存密码）
- `POST /nodes/deploy/plan` body `SshDeployInput` -> `SshDeployPlan`：仅校验参数并返回部署预览（生成的 TOML 配置、目标二进制/配置/服务名、默认 endpoint 与节点名、下载地址与警告），不连接 SSH、不写入任何内容。
- `POST /nodes/deploy` body `SshDeployInput` -> `SshDeployResult`：通过 SSH 在 Linux（systemd）主机下载并校验 frp 发布包、安装二进制（旧文件自动备份）、写入配置与 systemd 单元并启动服务。`autoAdopt` 默认 true：成功后按 `(endpoint, kind)` 写入或更新面板节点（自动保存加密凭据并探测管理接口，`steps` 返回逐步结果）；`autoAdopt=false` 仅部署不纳管。失败时返回 HTTP 200 且 `ok: false`、失败步骤与输出摘要，不写入节点；参数非法返回 400。审计动作 `node.deploy`。
- `POST /nodes/import` body `{ items: Array<Record<string, unknown>>, autoProbe?: boolean, skipUnreachable?: boolean, upsert?: boolean }` -> `ImportResult`。items 元素兼容中/英文键：`kind/type` (`frps`/`frpc`), `name`, `endpoint/url/adminUrl`, `username/user`, `password`, `group/groupName/cluster/clusterName/clusterId/分组/集群`（可选分组名；行内未填时用请求体 `defaultGroup/defaultCluster` 兜底，仍为空则归入默认资源池；指定的新分组名不存在时自动创建）, `serverAddr`, `serverPort`, `clientId/clientID`, `upstreamNodeId`, `tags`（字符串逗号分隔或数组）, `tlsSkipVerify`, `sshHost`, `sshPort`, `sshUser`, `sshPassword`, `sshPrivateKey`, `configPath`, `serviceName`。上限 200 条。`upsert` 默认 true，按 `(endpoint)` 或 `(name, clusterId)` 匹配更新。`autoProbe && skipUnreachable` 时，新建但探测失败的节点会被自动删除（`status: 'failed'`、不计入 `created`；已存在的更新节点保留不删）。
- `GET /nodes/import/template?format=csv|json` -> 文本文件下载（Content-Disposition attachment）
- `POST /nodes/discover` body `{ frpsNodeId: string, webServerPort?: number = 7400, frpsHostOverride?: string, addressTemplate?: string }` -> `{ clients: DiscoveredClient[], frpsHost: string, webServerPort: number }`。**默认（不传 `addressTemplate`）走 frps 隧道直连推导**：从该客户端在 frps 上的代理中筛选 `localPort == webServerPort`（或明确 `frpc-admin`/`webserver` 命名且非 22/3389 等已知非 Web 端口）的 `tcp`（`http://<frpsHost>:<remotePort>`）与 `http`/`https`（`customDomains` 或 `subdomainHost` + `vhostHTTPPort`/`vhostHTTPSPort`）隧道生成候选 `adminCandidates`，优先在线隧道、localPort 命中与 TCP 隧道作为 `suggestedEndpoint`；`frpsHost` 默认取 `frpsHostOverride` > frps 节点 `endpoint` 主机（跳过 `0.0.0.0` 等通配地址）> `serverAddr`。**找不到管理隧道时 `suggestedEndpoint=''`，绝不回退动态公网 `clientIP`**；`directlyAdoptable` 仅在客户端在线、隧道在线且经 frps 直连时为 true。显式传 `addressTemplate` 时按模板渲染，支持 `{{frpsHost}}`（已做 IPv6 括号处理）、`{{adminPort}}`（首个候选 TCP 隧道 remotePort）、`{{clientIP}}`、`{{hostname}}`、`{{clientID}}`、`{{webServerPort}}` 占位符，并返回 `endpointSource`（`frps-tcp-proxy`/`frps-http-proxy`/`frps-https-proxy`/`template`/`none`）、`viaFrps`、`directlyAdoptable`、`usesClientIP`、`adoptNote`、`adminCandidates`。响应同时返回 `lanEndpoint`（基于 frps 上报的 `clientIP`，仅当其为局域网/内网地址时生成 `http://<clientIP>:<webServerPort>`，否则为空串；自动纳管时优先探测该地址，不改变 `suggestedEndpoint` 的隧道优先语义）。已纳管识别依次按 `clientId`、隧道候选 endpoint、同上游/同集群名称匹配（`matchClientProxies` 不会把显式属于其它 `clientId` 的同 user 代理算进来）。
- `POST /nodes/auto-adopt` body `{ frpsNodeId?: string, webServerPort?: number = 7400, username?: string, password?: string, timeoutMs?: number = 4000, tags?: string[] }` -> `AutoAdoptResult` `{ ok, total, adopted, unreachable, failed, items: AutoAdoptItem[] }`。扫描指定（或全部）frps 上报的未纳管且未匹配的 frpc 客户端：在线客户端按顺序探测候选管理地址，**先尝试 frpc 局域网地址**（`lanEndpoint`，即 `http://<clientIP>:<webServerPort>`，仅当 clientIP 为私有/回环地址）其次经 frps 的管理隧道候选；任一候选探测通过立即以该地址创建/匹配已纳管 frpc 节点（写入加密凭据、`clientId`、上游 `upstreamNodeId`、`serverAddr/serverPort`，标签含 `自动拓扑` 与 `局域网直连`/`frps直连`，自动保存并探测节点状态）；全部候选不可达的客户端不落库。`items[]` 给出每个客户端状态 `adopted`/`unreachable`/`offline`/`failed`、最终 `endpoint`/`source`/`nodeId` 及逐候选 `attempts[]`（`endpoint/source/ok/message/latencyMs`）。成功纳管时写审计 `node.autoAdopt` 并广播 `nodes`/`overview`。
- `GET /nodes/:id` -> `NodeDetailDto`（实时采集并更新缓存，失败也返回最近缓存+节点错误信息，HTTP 200）。当 `kind === 'frps'` 时，`clients[]` 额外补齐 `managedNodeId`、`managedNodeName`、`suggestedEndpoint`（隧道直连地址或空串）、`viaFrps`、`adoptNote`、`adminCandidates`。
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
- `GET /nodes/:id/store/visitors` -> `{ enabled: boolean, visitors: Array<Record<string, unknown>> }`（frpc Store 开启且支持 `/api/store/visitors` 时 `enabled=true`；未开启或返回 404 时 `enabled=false`、列表为空）
- `POST /nodes/:id/store/visitors` body `{ visitor: Record<string, unknown> }`（或直接 visitor 对象）-> `{ ok: true, visitor: Record<string, unknown> }`。`visitor` 为嵌套 `VisitorDefinition` `{ name, type: 'stcp'|'sudp'|'xtcp', [type]: { serverName, bindPort, bindAddr?, secretKey?, serverUser?, protocol?, keepTunnelOpen?, ... } }`；服务端会自动剔除多余协议块并校验 `serverName`、`bindPort`、`protocol`（xtcp 为 `quic|kcp`）。
- `PUT /nodes/:id/store/visitors/:name` body `{ visitor: Record<string, unknown> }` -> `{ ok: true, visitor }`。支持局部字段合并（自动读取已有 Store Visitor 补齐 `serverName` 等字段），强制 `name` 与 URL 一致并只保留单一匹配协议块。
- `DELETE /nodes/:id/store/visitors/:name` -> `{ ok: true }`
- `POST /nodes/:id/config/visitors` body `{ visitor: Record<string, unknown>, reload?: boolean, restart?: boolean }` -> `{ ok: true, message, backupId, visitor }`。**不依赖 Store**：读取 `frpc.toml`（API 或 SSH 回退），在 `[[visitors]]` 中按 `name` 新增或部分合并更新（生成扁平 TOML 表，不嵌套 `stcp` 子表），自动备份原配置后写入并默认 `/api/reload` 热加载。仅适用于 `frpc`。
- `DELETE /nodes/:id/config/visitors/:name`（查询参数 `reload`，默认 `true`）-> `{ ok: true, message, backupId }`。从 `frpc.toml` 的 `[[visitors]]` 移除指定名称并热加载；不存在返回 404。
- `POST /nodes/:id/config/proxies` body `{ proxy: Record<string, unknown>, reload?: boolean, restart?: boolean }` -> `{ ok: true, message, backupId, proxy }`。同上，结构化写入 `[[proxies]]`（支持全部 8 种代理协议，扁平 TOML 字段）。
- `DELETE /nodes/:id/config/proxies/:name`（查询参数 `reload`）-> `{ ok: true, message, backupId }`。
- `POST /nodes/:id/actions` body `{ action: 'reload'|'stop'|'restart'|'clearOffline', params?: Record<string, unknown> }` -> `{ ok: boolean, message: string, output?: unknown }`

### 扩展协议与 Visitor 类型说明
- 支持全部 8 种 `ProxyDto.type`：`tcp`、`udp`、`http`、`https`、`tcpmux`、`stcp`、`sudp`、`xtcp`。
- `ProxyDto` 新增可选字段：`multiplexer?: string`、`secretKey?: string`（仅 frpc 侧可得，frps 原生接口出于安全不返回 STCP/XTCP 密钥）、`allowUsers?: string[]`、`enabled?: boolean`、`config?: Record<string, unknown>`（归一化嵌套 `ProxyDefinition` 供编辑回显）。`stcp`/`sudp`/`xtcp` 不占用 frps 公网端口，`remotePort` 为空。
- `VisitorDto`：`{ name, type, serverName, serverUser?, secretKey?, bindAddr, bindPort?, enabled?, protocol?, keepTunnelOpen?, maxRetriesAnHour?, minRetryInterval?, fallbackTo?, fallbackTimeoutMs?, status, source?: 'store'|'file', raw?, config? }`。
  - `NodeDetailDto.visitors: VisitorDto[]`：由 `frpc.toml` 的 `visitors` 与 `/api/store/visitors` 合并而成，合并规则与 frp `Aggregator` 一致（Store 同名覆盖文件配置）；`source='store'` 且未禁用时 `status='running'`，文件来源 `status='configured'`，`enabled=false` 时 `status='disabled'`。
  - `NodeCapabilities.storeVisitor?: boolean`：表示探测到 `/api/store/visitors` 可用。节点详情页同时支持「Store 动态下发」和「写入配置文件 TOML」两种 Visitor 管理方式，并支持从加密代理一键生成预填的 Visitor。
  - `TopologyNode.visitors?: VisitorDto[]` 与 `metadata.visitorCount`：frpc 图节点附带 Visitor 摘要与 `Visitor N` 徽标（拓扑 Inspector 展示明细），不改变四层 dagre 主拓扑布局。
  - `frpc` 写入 TOML 前会校验 `proxies` / `visitors` 语义（合法 `name`/`type`、无重复 `name`、禁止嵌套 `[proxies.<type>]` 子表、`[[visitors]]` 必填 `serverName` 与非零 `bindPort`），不合法返回 400。

## 批量作业 `/batch`
- `GET /batch/actions` -> `BatchActionMeta[]`，包含 15 种 action：`node.check`, `node.sync`, `frpc.reload`, `frpc.stop`, `proxy.create`, `proxy.update`, `proxy.delete`, `visitor.create`, `visitor.update`, `visitor.delete`, `config.merge`, `config.replace`, `service.restart`, `frp.upgrade`, `frps.clearOffline`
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
- `frp.upgrade`: `{ version: string, binaryPath?: string, downloadBaseUrl?: string, restart?: boolean, useSudo?: boolean }`
  - 仅适用于已纳管且开启 SSH 托管的 `frps` / `frpc` 节点；未开启 SSH 的节点预检直接跳过并说明原因（未纳管的发现客户端不在可执行目标内）。
  - `version` 必填，语义化版本号（如 `0.61.0`，允许带 `v` 前缀，自动去除；不支持 `latest`）。
  - `binaryPath` 可选，留空时通过 SSH 自动从 systemd `ExecStart` 与常见 PATH 定位；填写时必须是以 `/` 开头、文件名为 `frpc` / `frps` 的安全绝对路径。
  - `downloadBaseUrl` 可选，默认 `https://github.com/fatedier/frp/releases/download/v{{version}}`；支持 `{{version}}` / `{{arch}}` / `{{kind}}` / `{{asset}}` 占位符，渲染后自动拼接 `frp_<version>_linux_<arch>.tar.gz`（模板包含 `{{asset}}` 时视为完整 URL）；仅允许 http/https。
  - 执行流程：SSH 探测 OS/架构 → 下载并解压 → 复制到 `<binary>.new` 校验 `--version` → 备份 `<binary>.bak-<时间戳>` → 原子替换 → `restart` 默认 `true` 时重启服务并检查 active；版本校验或重启失败自动回滚旧二进制。`useSudo` 省略时沿用节点 SSH 托管的 `useSudo` 配置。默认批量超时 120000ms。
  - 演示沙箱节点（开启 SSH 的 frps）模拟成功并更新其上报版本；离线演示节点失败。
- `proxy.create` 两种模式（二选一，优先 `templateJson` 字符串若提供）：
  1. 表单模式 params：`{ mode?: 'form', nameTemplate: string, type: 'tcp'|'udp'|'http'|'https'|'tcpmux'|'stcp'|'sudp'|'xtcp', localIP: string, localPort: number, remotePort?: number, portStep?: number, customDomains?: string, subdomain?: string, multiplexer?: string, secretKey?: string, allowUsers?: string }`
     - 名称占位符：`{{nodeName}}`、`{{clientId}}`、`{{index}}`（从 1 开始）、`{{index0}}`（从 0 开始）；名称清洗为 `[A-Za-z0-9_-]`，空则回退 `proxy-<index>`
     - `remotePort` 对 tcp/udp 每台递增 `remotePort + targetIndex * (portStep ?? 1)`；http/https/tcpmux 需 `customDomains` 或 `subdomain` 至少一项；tcpmux 默认 `multiplexer: 'httpconnect'`
     - stcp/sudp/xtcp 写入 `secretKey` 与 `allowUsers`（数组）；`secretKey` 省略时服务端自动生成随机强密钥（保存在 `resolvedParams.proxy` 中，Dry-run、执行与重试一致，不会二次随机）
     - 生成的 Store 定义严格为单协议块嵌套 `ProxyDefinition`，例如 `{ name: 'sec-1', type: 'stcp', stcp: { localIP: '127.0.0.1', localPort: 22, secretKey: 'sk-...' } }`
  2. 高级模板模式 params：`{ templateJson: string }`（JSON 字符串支持占位符替换）
- `proxy.update` params：`{ names?: string, namePrefix?: string, remotePort?: number, portStep?: number, localIP?: string, localPort?: number, customDomains?: string, secretKey?: string, allowUsers?: string }`。按 names 或 namePrefix 匹配 Store 代理后合并修改对应 `<type>` 子对象（保留 `type` 与其他未改字段），再 PUT `/api/store/proxies/:name`。
- `proxy.delete` params：`{ names?: string, namePrefix?: string }`。删除匹配的 Store 代理。
- `visitor.create`（`visitor.*` 均仅适用于开启 Store 的 `frpc`）两种模式：
  1. 表单模式：`{ nameTemplate?: string, type: 'stcp'|'sudp'|'xtcp', serverName: string, serverUser?: string, secretKey?: string, bindAddr?: string, bindPort: number, portStep?: number, protocol?: 'quic'|'kcp', keepTunnelOpen?: boolean }`。`serverName`、`secretKey` 支持占位符；`bindPort` 默认按 `portStep=0` 不递增（各机器监听相同本地回环端口），需要递增可设 `portStep=1`。`secretKey` 留空时保持空（不随机生成，以便与对端代理一致）。生成嵌套 `VisitorDefinition` 存于 `resolvedParams.visitor`。
  2. JSON 模板模式：`{ templateJson: string }`。
- `visitor.update` params：`{ names?: string, namePrefix?: string, secretKey?: string, serverName?: string, serverUser?: string, bindAddr?: string, bindPort?: number, portStep?: number, protocol?: string, keepTunnelOpen?: boolean }`。读取原 Store Visitor 合并修改（保留未改的 `serverName`/`secretKey` 等），通过 `PUT /api/store/visitors/:name` 下发。
- `visitor.delete` params：`{ names?: string, namePrefix?: string }`。删除匹配的 Store Visitor（不删除配置文件里的 `[[visitors]]`）。
- `config.merge` params：`{ patchToml: string, reload?: boolean, mergeListByName?: boolean }`。嵌套普通表递归合并；`mergeListByName` 默认 `true`，此时 `proxies` 与 `visitors` 数组**按 `name` 逐项合并**（同名项只覆盖 patch 中给出的字段、新名称追加、条目写 `__delete = true` 时按名删除），patch 中误写的嵌套协议子块会自动拍平为 TOML 扁平表；设 `mergeListByName: false` 时恢复数组整体覆盖。合并结果写入前会经过 `validateClientTomlSemantics` 校验并自动备份。
- `config.replace` params：`{ content: string, reload?: boolean, restart?: boolean }`（整份 TOML 校验并替换）

## 拓扑 `/topology`
- `GET /topology` -> `TopologyGraph`
  - 每个**有节点的分组**（含默认资源池；空分组与无节点的默认池不生成空泳道）一条 `TopologyLane`（lane.id = `lane-<clusterId>`，`environment` 固定为空串，`subtitle` 为分组说明或默认池说明）
  - 每条泳道一个 `kind:'entry'` 节点（id `entry-<clusterId>`，label `公网访问入口`）
  - 每个 frps/frpc 纳管节点一个节点（id = `node-<nodeId>`，refId=nodeId）；跨分组的 frpc 优先放入其真实上游 frps 所在泳道，保证 frps→frpc 链路在同一泳道内呈现
  - 对每个 frps 的 `/api/clients` 中在线或离线的客户端，若未匹配到纳管的 frpc 节点（按 `clientId`、隧道候选 endpoint、同上游/分组 `clientID`/`hostname` 匹配），补充 `managed:false` 的 `kind:'frpc'` 节点（id `disc-<frpsId>-<safeKey>`）；其 `metadata` 带 `suggestedEndpoint`（经 frps 管理隧道直连地址，无隧道为空串，不再回退 `clientIP`）、`lanEndpoint`（frpc 局域网地址，仅私有/回环 clientIP 时生成）、`viaFrps`、`adoptNote`、`adminCandidates`，可隧道直连时附 `隧道可直连` badge
  - frps 与 frpc 间连线 `source: frpsNode.id, target: frpcNode.id`，状态离线/在线正确反映
  - 每个 frpc（纳管或发现）对应一个聚合服务节点 `kind:'service'`（id `svc-<frpcGraphNodeId>`），label 如 `12 个内网映射`，sublabel 展示代表端口（如 `:22 :8080 :3306`），`proxies` 字段带该客户端相关 ProxyDto[]（最多 50 个）
  - entry -> 每个 frps 连线，展示入口流量或连接信息

## 面板数据配置 `/panel-config`
- `GET /panel-config/export?format=json|yaml&includeSecrets=true|false` -> 附件下载（`Content-Disposition: attachment; filename="frpcluster-panel-config-<时间戳>.<json|yaml>"`，JSON 为 `application/json`，YAML 为 `application/yaml`）。
  - 导出当前面板自身的数据配置（`PanelConfigDocument`，`schema: "frpcluster.panel-config"`、`version: 1`）：`clusters[]`（分组，含内置默认资源池，字段 `name/description/color/tags`）、`nodes[]`（非演示节点接入配置，`cluster` 使用分组名称、`upstreamNode` 使用上游 frps 节点名称，便于跨面板导入）、`settings`（`SettingsDto`）。
  - 不导出演示沙箱数据（`is_demo`）、用户账号、审计日志、告警、指标与运行态缓存。
  - 默认 `includeSecrets=false`，不包含节点管理密码、SSH 密码与私钥；`includeSecrets=true` 仅 `admin` 可用（其他角色 403），凭据以明文导出，调用方需妥善保管。
  - 写入审计日志 `panel_config.export`。
- `POST /panel-config/import` body `{ content?: string, format?: 'json'|'yaml'|'yml', filename?: string, dryRun?: boolean, includeSettings?: boolean, document?: PanelConfigDocument }` -> `PanelConfigImportResult`。
  - 支持 `content` 文本（JSON/YAML 自动识别或按 `format`/`filename` 解析，最大 2MB）或直接传 `document`/`data` 对象；顶层必须满足 `schema` 与 `version: 1`。
  - 导入采用增量合并（upsert，不删除现有节点/分组）：分组按 `name` 匹配，已存在则更新 `description/color/tags`，不存在则创建（默认资源池受保护）；节点先按 `(endpoint, kind)`、再按 `(分组, name)` 匹配，已存在则局部更新（导入中未提供的字段保留原值，空密码/私钥不会清空已有凭据），不存在则创建（引用不存在的分组时自动创建）。
  - `upstreamNode`（或 `upstreamNodeId`）在全部节点处理后统一解析：优先同分组同名 frps，其次任意同名 frps，最后按节点 ID 匹配；解析不到时忽略并写入 `warnings`，不中断其他条目。
  - `settings` 仅 `admin` 且 `includeSettings !== false` 时导入（字段校验同 `PUT /settings`）；非管理员导入时自动跳过并给出 warning。
  - `dryRun=true` 时在事务内执行后回滚，返回同样的统计/明细但不写入数据库、不写审计、不广播 SSE，可用于导入前预演校验。
  - 单条失败不影响其他条目，失败/跳过明细见 `items[]`（`status: 'created'|'updated'|'skipped'|'failed'`），`warnings[]` 给出上游引用、权限跳过等提示。正式导入写入审计日志 `panel_config.import`，节点/分组变化时广播 SSE `nodes` / `overview`。

## 审计 / 告警 / 设置 / 用户 / 事件
- `GET /audit?limit=50&offset=0&status=&action=&q=` -> `{ items: AuditLogDto[], total: number }`
- `GET /alerts?status=` -> `AlertDto[]`（status 为空返回 active+acked 优先排序）
- `POST /alerts/:id/ack` -> `AlertDto`
- `GET /settings` -> `SettingsDto`
- `PUT /settings` body 部分 `SettingsDto` -> `SettingsDto`（仅 admin）
- `POST /settings/demo/reset` -> `{ ok: true }`（重置演示数据，admin/operator）
- `POST /settings/demo/clear` -> `{ ok: true, removed: number }`（移除 isDemo 节点与空闲演示分组，不影响默认资源池）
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
   - 代理列表：优先请求 `/api/v2/proxies?page=N&pageSize=200`（frps V2 接口 `pageSize` 上限为 200；循环翻页直至取完或达到 10 页上限，兼容 V2 `{ spec: { type, [type]: {...} }, status: { phase, curConns, todayTrafficIn, ... } }` 结构）；V2 不可用时根据 `proxyTypeCount` 的 keys 加上 `['tcp','udp','http','https','stcp','sudp','xtcp','tcpmux']` 并发请求 `/api/proxy/{type}`，按 `name` 去重合并。
   - `serverInfo` 字段同时兼容 camelCase 和 snake_case：`bindPort|bind_port`、`vhostHTTPPort|vhost_http_port`、`totalTrafficIn|total_traffic_in`、`totalTrafficOut|total_traffic_out`、`curConns|cur_conns`、`clientCounts|client_counts`、`proxyTypeCount|proxy_type_count`。
   - ProxyStatsInfo 的 `conf` 里字段可能是 `remote_port` 或 `remotePort`、`custom_domains` 或 `customDomains`、`local_ip`/`localIP` 等。
   - `/api/clients` 返回的 `clientID`/`clientId`、`clientIP`/`clientIP`/`ip`、`runID`/`runId` 做兼容。
4. frpc 采集：
   - `GET /api/status`（必需）返回 `{ [type]: Array<{ name,type,status,err,local_addr|localAddr,remote_addr|remoteAddr,plugin,source }> }`
   - 探测 Store：`GET /api/store/proxies` 200 且非 404 -> `capabilities.store=true`；Store 定义合并到对应 proxy DTO（`source='store'`，`raw`/`config` 存定义便于编辑），对未出现在 `/api/status` 中的 Store 条目（如 `enabled=false` 禁用项）也会补进列表。
   - 读取 `GET /api/config`（尽力而为）：从 `frpc.toml` 提取 `[[proxies]]` 补齐运行中代理的 `secretKey`/`allowUsers`/`customDomains` 等状态接口不返回的字段；提取 `[[visitors]]` 作为文件 Visitor。
   - Store 开启时探测 `GET /api/store/visitors`：200 -> `capabilities.storeVisitor=true`，读取 `{ visitors: [...] }` 合并进 `visitors`（Store 同名覆盖文件 Visitor）；404 表示 Store 未开启或 frpc 版本不支持 Visitor Store API（仍可走 TOML 配置 Visitor）。
   - 配置：`GET /api/config` 返回纯 TOML（或解包后的字符串）；写配置 `PUT /api/config`，body 直接为 TOML 字符串，`Content-Type: text/plain; charset=utf-8`；重载 `GET /api/reload?strictConfig=true|false`；停止 `POST /api/stop`（FRP 返回体可能为空）。
5. SSH（使用 `ssh2`）：密码或私钥认证，超时 10s。命令拼接必须严格白名单校验：`configPath` 必须匹配 `^\/[a-zA-Z0-9._/-]+$` 且不含 `..`，`serviceName` 必须匹配 `^[a-zA-Z0-9@._-]+$`。读配置 `cat -- <q(path)>`；写配置先远端 `cp -- <q(path)> <q(path)>.bak-<ts>`，再把 base64 内容 `echo <base64> | base64 -d | [sudo -n] tee <q(path)> >/dev/null`；重启 `[sudo -n] systemctl restart <serviceName>`（服务名作为独立单词且校验过，不做通用 shell 透传）。退出码非 0 抛出 stderr。

## SQLite 与并发
- 使用 Node 内置 `node:sqlite` 的 `DatabaseSync`（无需原生编译依赖），开启 WAL。数据库路径 `DATA_DIR/frpmesh.db`（默认 `./data`）。测试可通过环境变量 `DATA_DIR` 指向临时目录、`DB_PATH` 指定具体文件。
- 所有密码/API 密钥/SSH 私钥用 AES-256-GCM 加密落库（密钥来自 `PANEL_SECRET` 派生或持久化到 `DATA_DIR/.secret-key` 的随机 32 字节）。任何接口绝不返回密文或明文密码，只返回 `hasPassword` / `hasSshSecret`。
- 配置备份表 `config_backups` 保存写入前内容（敏感文件，本地 SQLite 文件权限默认）。
- 后台轮询默认 15 秒采集所有节点（并发 6），写 `node_states` 与 `metric_samples`（清理超期样本），检测 online/offline/degraded 状态迁移并生成/恢复 alerts。SSE 广播变更。
