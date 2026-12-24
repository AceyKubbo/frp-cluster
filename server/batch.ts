import type { DatabaseSync } from 'node:sqlite';
import type {
  BatchAction,
  BatchActionMeta,
  BatchCreateInput,
  BatchJobDto,
  BatchOptions,
  NodeDto,
  PreflightItem,
  PreflightResult,
} from '../shared/types.js';
import { HttpError } from './errors.js';
import {
  getJobDto,
  getNodeDto,
  getNodeRaw,
  getSql,
  jsonParse,
  listNodeDtos,
  nowIso,
  rowToConnInput,
  runSql,
  uuid,
  writeAudit,
  type NodeConnInput,
} from './db.js';
import { deepMergeClientToml, parseToml, stringifyToml, validateToml } from './toml.js';
import {
  createStoreProxyService,
  createStoreVisitorService,
  deleteStoreProxyService,
  deleteStoreVisitorService,
  getStoreProxiesService,
  getStoreVisitorsService,
  readNodeConfigService,
  runNodeActionService,
  updateStoreProxyService,
  updateStoreVisitorService,
  writeNodeConfigService,
} from './frp/service.js';
import {
  PROXY_TYPES,
  VISITOR_TYPES,
  buildProxyDefinition,
  buildVisitorDefinition,
  proxyToTomlItem,
  validateProxyDefinition,
  validateVisitorDefinition,
  visitorToTomlItem,
} from './frp/definitions.js';
import { DEFAULT_UPGRADE_DOWNLOAD_BASE, resolveUpgradeParams, upgradeNodeService } from './frp/upgrade.js';
import crypto from 'node:crypto';
import type { MonitorService } from './monitor.js';
import type { SseHub } from './events.js';

export const BATCH_ACTIONS: BatchActionMeta[] = [
  {
    action: 'node.check',
    label: '连通巡检',
    group: '巡检与同步',
    description: '立即请求每台目标的原生管理 API 或演示端点，验证 Basic Auth 并采集最新状态、延迟与隧道指标。',
    kinds: ['frps', 'frpc'],
    risk: 'low',
    defaultParams: {},
  },
  {
    action: 'node.sync',
    label: '状态与拓扑同步',
    group: '巡检与同步',
    description: '批量重新采集节点代理、客户端列表与 Store 状态，并刷新缓存和网络拓扑图。',
    kinds: ['frps', 'frpc'],
    risk: 'low',
    defaultParams: {},
  },
  {
    action: 'frpc.reload',
    label: '热加载 frpc 配置',
    group: 'frpc 运维',
    description: '调用 frpc Admin API GET /api/reload，在不重启进程的前提下重载配置文件中的代理。',
    kinds: ['frpc'],
    risk: 'medium',
    defaultParams: { strictConfig: false },
  },
  {
    action: 'frpc.stop',
    label: '优雅停止 frpc',
    group: 'frpc 运维',
    description: '调用 POST /api/stop 优雅关闭目标 frpc 进程（主动断开管理连接属于正常现象）。执行后节点会离线，请谨慎操作。',
    kinds: ['frpc'],
    risk: 'high',
    defaultParams: {},
  },
  {
    action: 'proxy.create',
    label: '批量下发 Store 代理',
    group: '代理编排',
    description: '通过 Store API 批量创建动态代理，无需重启 frpc。支持名称占位符与端口按目标顺序递增，或编写 JSON 模板。',
    kinds: ['frpc'],
    risk: 'medium',
    defaultParams: {
      mode: 'form',
      nameTemplate: '{{nodeName}}-svc-{{index}}',
      type: 'tcp',
      localIP: '127.0.0.1',
      localPort: 22,
      remotePort: 20000,
      portStep: 1,
      customDomains: '',
      subdomain: '',
    },
  },
  {
    action: 'proxy.update',
    label: '批量更新 Store 代理',
    group: '代理编排',
    description: '按精确名称列表或名称前缀匹配目标 frpc 的 Store 代理，保留原有配置并合并修改远端/本地端口、IP 或域名。',
    kinds: ['frpc'],
    risk: 'medium',
    defaultParams: { names: '', namePrefix: '', remotePort: '', portStep: 1, localIP: '', localPort: '', customDomains: '' },
  },
  {
    action: 'proxy.delete',
    label: '批量删除 Store 代理',
    group: '代理编排',
    description: '按名称或前缀删除目标 frpc Store 中的动态代理。仅影响 Store 条目，不删除配置文件里的静态代理。',
    kinds: ['frpc'],
    risk: 'high',
    defaultParams: { names: '', namePrefix: '' },
  },
  {
    action: 'visitor.create',
    label: '批量下发 Store Visitor',
    group: 'Visitor 编排',
    description: '通过 Store Visitor API（/api/store/visitors）批量创建 stcp / sudp / xtcp 访问端 Visitor，即时生效免重启。支持 serverName / bindPort / secretKey 模板与端口步长。',
    kinds: ['frpc'],
    risk: 'medium',
    defaultParams: {
      mode: 'form',
      nameTemplate: '{{nodeName}}-visit-{{index}}',
      type: 'stcp',
      serverName: '',
      serverUser: '',
      secretKey: '',
      bindAddr: '127.0.0.1',
      bindPort: 13389,
      portStep: 0,
      protocol: 'quic',
      keepTunnelOpen: false,
    },
  },
  {
    action: 'visitor.update',
    label: '批量更新 Store Visitor',
    group: 'Visitor 编排',
    description: '按名称或前缀匹配目标 frpc Store 中的 Visitor，保留原配置并修改 secretKey、serverName、bindAddr、bindPort 等字段。',
    kinds: ['frpc'],
    risk: 'medium',
    defaultParams: { names: '', namePrefix: '', secretKey: '', bindAddr: '', bindPort: '', portStep: 0, serverName: '', serverUser: '', protocol: '' },
  },
  {
    action: 'visitor.delete',
    label: '批量删除 Store Visitor',
    group: 'Visitor 编排',
    description: '按名称或前缀删除目标 frpc Store 中的动态 Visitor，不影响配置文件里的静态 [[visitors]]。',
    kinds: ['frpc'],
    risk: 'high',
    defaultParams: { names: '', namePrefix: '' },
  },
  {
    action: 'config.merge',
    label: '合并下发 TOML 片段',
    group: '配置下发',
    description: '读取目标当前 TOML 深合并片段。proxies / visitors 默认按 name 逐项合并更新（可用 mergeListByName=false 整体覆盖数组，或 __delete=true 按名删除），写前自动备份并热加载/重启。',
    kinds: ['frps', 'frpc'],
    risk: 'high',
    defaultParams: { patchToml: '[transport]\npoolCount = 5\n', reload: true, mergeListByName: true },
  },
  {
    action: 'config.replace',
    label: '整份替换 TOML 配置',
    group: '配置下发',
    description: '用完整 TOML 内容覆盖目标配置（frpc 走原生 API 或 SSH 回退，frps 走 SSH）。写入前自动保存历史备份，可回滚。',
    kinds: ['frps', 'frpc'],
    risk: 'high',
    defaultParams: { content: '', reload: true, restart: false },
  },
  {
    action: 'service.restart',
    label: 'SSH 重启系统服务',
    group: '主机运维',
    description: '通过 SSH 执行 systemctl restart <serviceName> 重启 systemd 服务（frps 改配置后或 frpc 进程重启使用）。',
    kinds: ['frps', 'frpc'],
    risk: 'high',
    defaultParams: { useSudo: false },
  },
  {
    action: 'frp.upgrade',
    label: '批量升级 frp 版本',
    group: '主机运维',
    description: '通过 SSH 在已纳管且开启 SSH 的 frps / frpc 主机上下载并替换指定版本 frp 二进制：自动识别系统架构与原二进制路径，备份旧文件后原子替换，重启服务校验失败自动回滚。未纳管或未开启 SSH 的节点会在预检中跳过。',
    kinds: ['frps', 'frpc'],
    risk: 'high',
    defaultParams: {
      version: '',
      binaryPath: '',
      downloadBaseUrl: DEFAULT_UPGRADE_DOWNLOAD_BASE,
      restart: true,
    },
  },
  {
    action: 'frps.clearOffline',
    label: '清理 frps 离线代理',
    group: '主机运维',
    description: '调用 frps DELETE /api/proxies?status=offline 清理离线状态的历史代理统计，不影响在线隧道。',
    kinds: ['frps'],
    risk: 'low',
    defaultParams: {},
  },
];

const ACTION_MAP = new Map<BatchAction, BatchActionMeta>(BATCH_ACTIONS.map((a) => [a.action, a]));
const FORM_PROXY_TYPES = new Set<string>(PROXY_TYPES);
const FORM_VISITOR_TYPES = new Set<string>(VISITOR_TYPES);

function randomSecretKey(): string {
  return `sk-${crypto.randomBytes(10).toString('hex')}`;
}

export function renderTemplateString(str: string, ctx: Record<string, unknown>): string {
  return String(str ?? '').replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (match, key: string) => {
    if (key in ctx && ctx[key] !== undefined && ctx[key] !== null) return String(ctx[key]);
    return match;
  });
}

export function deepMergePlain(base: Record<string, any>, patch: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = base && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {};
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return out;
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMergePlain(out[k], v as Record<string, any>);
    } else {
      out[k] = Array.isArray(v) ? v.slice() : v && typeof v === 'object' ? { ...v } : v;
    }
  }
  return out;
}

function cleanProxyName(raw: unknown, index: number): string {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
  return cleaned || `proxy-${index}`;
}

function optionalNum(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`端口/数值参数无效：${String(v)}`);
  return n;
}

function requirePort(v: unknown, label: string): number {
  const n = optionalNum(v);
  if (n === undefined || !Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`${label} 必须是 1-65535 的整数`);
  }
  return n;
}

function parseStringList(v: unknown, renderCtx?: Record<string, unknown>): string[] {
  const rawArr = Array.isArray(v) ? v.map(String) : typeof v === 'string' && v.trim() ? v.split(',') : [];
  return rawArr
    .map((s) => (renderCtx ? renderTemplateString(s.trim(), renderCtx) : s.trim()))
    .map((s) => s.trim())
    .filter(Boolean);
}

export function buildStoreProxyFromTemplate(
  params: Record<string, any>,
  node: { name: string; clientId?: string; id?: string; [k: string]: any },
  index: number,
  targetIndex?: number,
): Record<string, any> {
  const ctx: Record<string, unknown> = {
    nodeName: node.name || node.id || 'node',
    clientId: node.clientId || node.name || 'client',
    index,
    index0: index - 1,
  };

  const templateJson = typeof params.templateJson === 'string' ? params.templateJson.trim() : '';
  if (templateJson) {
    let parsed: any;
    const rendered = renderTemplateString(templateJson, ctx);
    try {
      parsed = JSON.parse(rendered);
    } catch (err) {
      throw new Error(`代理 JSON 模板解析失败：${err instanceof Error ? err.message : String(err)}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('代理 JSON 模板必须是一个 JSON 对象');
    }
    const obj: Record<string, any> = { ...parsed };
    const rawName = obj.name || renderTemplateString(String(params.nameTemplate || ''), ctx);
    obj.name = cleanProxyName(rawName, index);
    if (!obj.type || typeof obj.type !== 'string') {
      obj.type = String(params.type || 'tcp');
    }
    return obj;
  }

  const type = String(params.type || 'tcp').toLowerCase();
  if (!FORM_PROXY_TYPES.has(type)) {
    throw new Error(`不支持的代理类型：${type}（支持 ${PROXY_TYPES.join('/')}）`);
  }
  const name = cleanProxyName(
    renderTemplateString(String(params.nameTemplate || '{{nodeName}}-proxy-{{index}}'), ctx),
    index,
  );
  const localIP = renderTemplateString(String(params.localIP || '127.0.0.1'), ctx).trim() || '127.0.0.1';
  const localPort = requirePort(params.localPort, '本地端口 localPort');
  const ti = targetIndex ?? index - 1;

  const sub: Record<string, any> = { localIP, localPort };

  if (type === 'tcp' || type === 'udp') {
    const baseRemote = requirePort(params.remotePort, '远端端口 remotePort');
    const rawStep = optionalNum(params.portStep);
    const step = rawStep === undefined ? 1 : Math.trunc(stepOrOne(rawStep));
    const remotePort = baseRemote + ti * step;
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
      throw new Error(`第 ${index} 个目标计算出的远端端口 ${remotePort} 超出 1-65535 范围`);
    }
    sub.remotePort = remotePort;
  } else if (type === 'http' || type === 'https' || type === 'tcpmux') {
    const domains = parseStringList(params.customDomains, ctx);
    const subdomain = params.subdomain ? renderTemplateString(String(params.subdomain), ctx).trim() : '';
    if (domains.length) sub.customDomains = domains;
    if (subdomain) sub.subdomain = subdomain;
    if (!domains.length && !subdomain) {
      throw new Error(`${type.toUpperCase()} 代理需要至少填写 customDomains（自定义域名）或 subdomain（子域名）`);
    }
    if (type === 'tcpmux') sub.multiplexer = String(params.multiplexer || 'httpconnect');
  } else if (type === 'stcp' || type === 'sudp' || type === 'xtcp') {
    const sk = params.secretKey ? renderTemplateString(String(params.secretKey), ctx).trim() : '';
    sub.secretKey = sk || randomSecretKey();
    const allowUsers = parseStringList(params.allowUsers, ctx);
    if (allowUsers.length) sub.allowUsers = allowUsers;
  }

  if (params.useEncryption !== undefined && params.useEncryption !== '') {
    sub.transport = { ...(sub.transport || {}), useEncryption: Boolean(params.useEncryption) };
  }
  if (params.useCompression !== undefined && params.useCompression !== '') {
    sub.transport = { ...(sub.transport || {}), useCompression: Boolean(params.useCompression) };
  }

  return validateProxyDefinition(buildProxyDefinition({ name, type, [type]: sub }), { requireType: true });
}

export function buildStoreVisitorFromTemplate(
  params: Record<string, any>,
  node: { name: string; clientId?: string; id?: string; [k: string]: any },
  index: number,
  targetIndex?: number,
): Record<string, any> {
  const ctx: Record<string, unknown> = {
    nodeName: node.name || node.id || 'node',
    clientId: node.clientId || node.name || 'client',
    index,
    index0: index - 1,
  };

  const templateJson = typeof params.templateJson === 'string' ? params.templateJson.trim() : '';
  if (templateJson) {
    let parsed: any;
    const rendered = renderTemplateString(templateJson, ctx);
    try {
      parsed = JSON.parse(rendered);
    } catch (err) {
      throw new Error(`Visitor JSON 模板解析失败：${err instanceof Error ? err.message : String(err)}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Visitor JSON 模板必须是一个 JSON 对象');
    }
    const obj = buildVisitorDefinition(parsed, { fallbackType: String(params.type || 'stcp') });
    const rawName = parsed.name || renderTemplateString(String(params.nameTemplate || ''), ctx);
    obj.name = cleanProxyName(rawName || `visitor-${index}`, index);
    return validateVisitorDefinition(obj);
  }

  const type = String(params.type || 'stcp').toLowerCase();
  if (!FORM_VISITOR_TYPES.has(type)) {
    throw new Error(`不支持的 Visitor 类型：${type}（仅支持 stcp / sudp / xtcp）`);
  }
  const name = cleanProxyName(
    renderTemplateString(String(params.nameTemplate || '{{nodeName}}-visit-{{index}}'), ctx),
    index,
  );
  const serverName = renderTemplateString(String(params.serverName || ''), ctx).trim();
  if (!serverName) throw new Error('Visitor 必须填写目标代理名称 serverName（支持 {{nodeName}} 等占位符）');
  const serverUser = params.serverUser ? renderTemplateString(String(params.serverUser), ctx).trim() : '';
  const skRaw = params.secretKey ? renderTemplateString(String(params.secretKey), ctx).trim() : '';
  const bindAddr = renderTemplateString(String(params.bindAddr || '127.0.0.1'), ctx).trim() || '127.0.0.1';
  const bindBase = requirePort(params.bindPort, '本地监听端口 bindPort');
  const rawStep = optionalNum(params.bindPortStep !== undefined ? params.bindPortStep : params.portStep);
  const step = rawStep === undefined ? 0 : Math.trunc(rawStep);
  const ti = targetIndex ?? index - 1;
  const bindPort = bindBase + ti * step;
  if (!Number.isInteger(bindPort) || bindPort < 1 || bindPort > 65535) {
    throw new Error(`第 ${index} 个目标计算出的 bindPort ${bindPort} 超出 1-65535 范围`);
  }

  const sub: Record<string, any> = {
    serverName,
    bindAddr,
    bindPort,
  };
  // Visitor 的 secretKey 必须与对端代理一致，留空时保持空值而非随机生成（避免连不上目标）
  if (skRaw) sub.secretKey = skRaw;
  if (serverUser) sub.serverUser = serverUser;
  if (type === 'xtcp') {
    sub.protocol = String(params.protocol || 'quic').trim().toLowerCase();
    if (params.keepTunnelOpen !== undefined) sub.keepTunnelOpen = Boolean(params.keepTunnelOpen);
    for (const k of ['maxRetriesAnHour', 'minRetryInterval', 'fallbackTimeoutMs']) {
      const n = optionalNum(params[k]);
      if (n !== undefined) sub[k] = n;
    }
    if (params.fallbackTo) sub.fallbackTo = renderTemplateString(String(params.fallbackTo), ctx).trim();
  }
  return validateVisitorDefinition(buildVisitorDefinition({ name, type, [type]: sub }));
}

function stepOrOne(n: number): number {
  return Number.isFinite(n) ? n : 1;
}

function resolveTargetNodes(input: BatchCreateInput, nodesOrDb: NodeDto[] | DatabaseSync): NodeDto[] {
  const all = Array.isArray(nodesOrDb) ? nodesOrDb : listNodeDtos(nodesOrDb);
  const byId = new Map(all.map((n) => [n.id, n]));

  if (Array.isArray(input.targetIds) && input.targetIds.length > 0) {
    const seen = new Set<string>();
    const out: NodeDto[] = [];
    for (const id of input.targetIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const n = byId.get(id);
      if (n) out.push(n);
    }
    return out;
  }

  const sel = input.selector;
  if (!sel) return [];
  const hasAny =
    Boolean(sel.clusterIds?.length) || Boolean(sel.kinds?.length) || Boolean(sel.status?.length) || Boolean(sel.tags?.length);
  if (!hasAny) return [];

  return all.filter((n) => {
    if (sel.clusterIds?.length && !sel.clusterIds.includes(n.clusterId)) return false;
    if (sel.kinds?.length && !sel.kinds.includes(n.kind)) return false;
    if (sel.status?.length && !sel.status.includes(n.status)) return false;
    if (sel.tags?.length && !sel.tags.some((t) => n.tags.includes(t))) return false;
    return true;
  });
}

export function preflightBatch(
  input: BatchCreateInput,
  nodesOrDb: NodeDto[] | DatabaseSync,
  _userRole = 'admin',
): PreflightResult {
  const meta = ACTION_MAP.get(input.action);
  if (!meta) throw new HttpError(400, `不支持的批量动作：${String(input.action)}`);
  const params: Record<string, any> = input.params || {};
  const targets = resolveTargetNodes(input, nodesOrDb);

  const items: PreflightItem[] = targets.map((node, pos) => {
    let eligible = true;
    let reason: string | undefined;
    let resolvedParams: Record<string, unknown> = { ...params };

    const fail = (msg: string) => {
      eligible = false;
      reason = msg;
    };

    if (!meta.kinds.includes(node.kind)) {
      fail(`仅适用于 ${meta.kinds.join(' / ')} 节点`);
    }

    if (eligible) {
      try {
        if (input.action === 'service.restart') {
          if (!node.sshEnabled) fail('未启用 SSH 托管，无法重启系统服务');
          resolvedParams = { ...params };
        } else if (input.action === 'frp.upgrade') {
          const resolved = resolveUpgradeParams(params, {
            kind: node.kind,
            sshEnabled: node.sshEnabled,
            serviceName: node.serviceName,
            useSudo: node.useSudo,
          });
          resolvedParams = { ...params, ...resolved };
        } else if (input.action === 'frps.clearOffline') {
          resolvedParams = { ...params };
        } else if ((input.action === 'config.merge' || input.action === 'config.replace') && node.kind === 'frps') {
          if (!node.sshEnabled) {
            fail('frps 修改配置需启用 SSH 托管（frps 原生 API 不支持写配置）');
          }
        }

        if (!eligible) return { nodeId: node.id, nodeName: node.name, kind: node.kind, eligible, reason, resolvedParams };

        if (input.action === 'frpc.reload' || input.action === 'frpc.stop') {
          resolvedParams = { ...params };
        } else if (input.action === 'proxy.create') {
          if (node.capabilities.api && !node.capabilities.store) {
            fail('Store 未开启（需在 frpc.toml 配置 store.path）');
          } else {
            const proxy = buildStoreProxyFromTemplate(params, node, pos + 1, pos);
            resolvedParams = { ...params, proxy };
          }
        } else if (input.action === 'proxy.update') {
          if (node.capabilities.api && !node.capabilities.store) {
            fail('Store 未开启（需在 frpc.toml 配置 store.path）');
          } else {
            const names = parseStringList(params.names);
            const prefix = String(params.namePrefix || '').trim();
            if (!names.length && !prefix) {
              fail('请填写要匹配的 Store 代理名称（names）或前缀（namePrefix）');
            } else {
              const hasMod =
                optionalNum(params.remotePort) !== undefined ||
                optionalNum(params.localPort) !== undefined ||
                Boolean(String(params.localIP || '').trim()) ||
                Boolean(String(params.secretKey || '').trim()) ||
                Boolean(String(params.allowUsers || '').trim()) ||
                (Array.isArray(params.allowUsers) && params.allowUsers.length > 0) ||
                (typeof params.customDomains === 'string' && params.customDomains.trim() !== '') ||
                (Array.isArray(params.customDomains) && params.customDomains.length > 0);
              if (!hasMod) {
                fail('批量更新至少需修改一项字段（remotePort / localPort / localIP / customDomains / secretKey / allowUsers）');
              } else {
                if (optionalNum(params.remotePort) !== undefined) requirePort(params.remotePort, 'remotePort');
                if (optionalNum(params.localPort) !== undefined) requirePort(params.localPort, 'localPort');
                resolvedParams = { ...params };
              }
            }
          }
        } else if (input.action === 'proxy.delete') {
          if (node.capabilities.api && !node.capabilities.store) {
            fail('Store 未开启（需在 frpc.toml 配置 store.path）');
          } else {
            const names = parseStringList(params.names);
            const prefix = String(params.namePrefix || '').trim();
            if (!names.length && !prefix) fail('请填写要删除的 Store 代理名称或前缀');
            resolvedParams = { ...params };
          }
        } else if (input.action === 'visitor.create') {
          if (node.capabilities.api && !node.capabilities.store) {
            fail('Store 未开启（需在 frpc.toml 配置 store.path；也可改用 config.merge 下发 [[visitors]]）');
          } else {
            const visitor = buildStoreVisitorFromTemplate(params, node, pos + 1, pos);
            resolvedParams = { ...params, visitor };
          }
        } else if (input.action === 'visitor.update') {
          if (node.capabilities.api && !node.capabilities.store) {
            fail('Store 未开启（需在 frpc.toml 配置 store.path）');
          } else {
            const names = parseStringList(params.names);
            const prefix = String(params.namePrefix || '').trim();
            if (!names.length && !prefix) {
              fail('请填写要匹配的 Store Visitor 名称（names）或前缀（namePrefix）');
            } else {
              const hasMod =
                Boolean(String(params.secretKey ?? '').trim()) ||
                Boolean(String(params.serverName ?? '').trim()) ||
                Boolean(String(params.serverUser ?? '').trim()) ||
                Boolean(String(params.bindAddr ?? '').trim()) ||
                optionalNum(params.bindPort) !== undefined ||
                Boolean(String(params.protocol || '').trim()) ||
                typeof params.keepTunnelOpen === 'boolean' ||
                typeof params.enabled === 'boolean';
              if (!hasMod) {
                fail('批量更新 Visitor 至少需修改一项字段（secretKey / serverName / serverUser / bindAddr / bindPort / protocol / keepTunnelOpen）');
              } else {
                if (optionalNum(params.bindPort) !== undefined) requirePort(params.bindPort, 'bindPort');
                resolvedParams = { ...params };
              }
            }
          }
        } else if (input.action === 'visitor.delete') {
          if (node.capabilities.api && !node.capabilities.store) {
            fail('Store 未开启（需在 frpc.toml 配置 store.path）');
          } else {
            const names = parseStringList(params.names);
            const prefix = String(params.namePrefix || '').trim();
            if (!names.length && !prefix) fail('请填写要删除的 Store Visitor 名称或前缀');
            resolvedParams = { ...params };
          }
        } else if (input.action === 'config.merge') {
          const patchToml = String(params.patchToml || '');
          if (!patchToml.trim()) {
            fail('TOML 合并片段 patchToml 不能为空');
          } else {
            let patch: Record<string, any> | null = null;
            try {
              patch = parseToml(patchToml);
            } catch (err) {
              fail(`patchToml 语法错误：${err instanceof Error ? err.message : String(err)}`);
            }
            if (patch) {
              resolvedParams = {
                ...params,
                patch,
                reload: params.reload !== undefined ? Boolean(params.reload) : node.kind === 'frpc',
                restart: params.restart !== undefined ? Boolean(params.restart) : node.kind === 'frps',
              };
            }
          }
        } else if (input.action === 'config.replace') {
          const content = String(params.content || '');
          if (!content.trim()) {
            fail('完整 TOML 配置 content 不能为空');
          } else {
            try {
              validateToml(content);
              resolvedParams = {
                ...params,
                reload: params.reload !== undefined ? Boolean(params.reload) : node.kind === 'frpc',
                restart: params.restart !== undefined ? Boolean(params.restart) : node.kind === 'frps',
              };
            } catch (err) {
              fail(`content TOML 语法错误：${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
      }
    }

    return { nodeId: node.id, nodeName: node.name, kind: node.kind, eligible, reason, resolvedParams };
  });

  const eligibleCount = items.filter((i) => i.eligible).length;
  return { total: items.length, eligible: eligibleCount, skipped: items.length - eligibleCount, items };
}

interface JobControl {
  controller: AbortController;
  userCancelled: boolean;
  stopTriggered: boolean;
}

interface StartExtra {
  parentJobId?: string;
  resolvedOverrides?: Record<string, Record<string, unknown>>;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function normalizeOptions(raw?: Partial<BatchOptions>): BatchOptions {
  const clampInt = (v: unknown, min: number, max: number, def: number) => {
    const n = Math.trunc(Number(v));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
  };
  return {
    concurrency: clampInt(raw?.concurrency, 1, 20, 5),
    stopOnError: Boolean(raw?.stopOnError),
    timeoutMs: clampInt(raw?.timeoutMs, 1000, 120000, 15000),
    dryRun: Boolean(raw?.dryRun),
    retryCount: clampInt(raw?.retryCount, 0, 2, 0),
  };
}

function syncJobCounts(db: DatabaseSync, jobId: string): void {
  const r = getSql<any>(
    db,
    `SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS succeeded,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN status IN ('skipped','cancelled') THEN 1 ELSE 0 END) AS skipped,
      SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running,
      SUM(CASE WHEN status IN ('success','failed','skipped','cancelled') THEN 1 ELSE 0 END) AS completed
     FROM batch_job_items WHERE job_id = ?`,
    jobId,
  );
  runSql(
    db,
    `UPDATE batch_jobs SET total = ?, completed = ?, succeeded = ?, failed = ?, skipped = ?, running = ? WHERE id = ?`,
    Number(r?.total || 0),
    Number(r?.completed || 0),
    Number(r?.succeeded || 0),
    Number(r?.failed || 0),
    Number(r?.skipped || 0),
    Number(r?.running || 0),
    jobId,
  );
}

export class BatchRunner {
  private db: DatabaseSync;
  private monitor: MonitorService;
  private hub: SseHub;
  private controls = new Map<string, JobControl>();
  private runningPromises = new Map<string, Promise<void>>();
  private startTimers = new Set<NodeJS.Timeout>();
  private broadcastTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(deps: { db: DatabaseSync; monitor: MonitorService; hub: SseHub }) {
    this.db = deps.db;
    this.monitor = deps.monitor;
    this.hub = deps.hub;
  }

  startJob(input: BatchCreateInput, username: string, audit?: { userId?: string | null; ip?: string }, extra?: StartExtra): BatchJobDto {
    if (this.closed) throw new HttpError(503, '批量任务服务正在关闭');
    const meta = ACTION_MAP.get(input.action);
    if (!meta) throw new HttpError(400, `不支持的批量动作：${String(input.action)}`);

    const rawOptions: Partial<BatchOptions> = { ...(input.options || {}) };
    if (input.action === 'frp.upgrade' && (rawOptions.timeoutMs === undefined || rawOptions.timeoutMs === null)) {
      rawOptions.timeoutMs = 120000;
    }
    const options = normalizeOptions(rawOptions);
    const params = input.params && typeof input.params === 'object' ? input.params : {};
    const preflight = preflightBatch({ ...input, params, options }, this.db, 'operator');

    if (preflight.eligible === 0) {
      const err = new HttpError(400, '没有可执行的目标节点，请查看预检详情（preflight）', { preflight }) as HttpError & { preflight?: PreflightResult };
      err.preflight = preflight;
      throw err;
    }

    const id = uuid();
    const now = nowIso();
    const labelTime = now.slice(11, 19);
    const name = String(input.name || '').trim().slice(0, 120) || `${meta.label}-${labelTime}`;
    const targetIds = preflight.items.map((i) => i.nodeId);

    runSql(
      this.db,
      `INSERT INTO batch_jobs (
        id, name, action, status, target_ids_json, params_json, options_json,
        total, completed, succeeded, failed, skipped, running, created_by, created_at, parent_job_id
      ) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, 0, 0, 0, ?, 0, ?, ?, ?)`,
      id,
      name,
      input.action,
      JSON.stringify(targetIds),
      JSON.stringify(params),
      JSON.stringify(options),
      preflight.total,
      preflight.skipped,
      username || 'system',
      now,
      extra?.parentJobId || null,
    );

    for (const it of preflight.items) {
      const rp = extra?.resolvedOverrides?.[it.nodeId] ?? it.resolvedParams ?? {};
      runSql(
        this.db,
        `INSERT INTO batch_job_items (
          id, job_id, node_id, node_name, kind, status, attempt, message, output, resolved_params_json, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, '', ?, ?)`,
        uuid(),
        id,
        it.nodeId,
        it.nodeName,
        it.kind,
        it.eligible ? 'pending' : 'skipped',
        it.reason || '',
        JSON.stringify(rp),
        it.eligible ? null : now,
      );
    }

    this.controls.set(id, { controller: new AbortController(), userCancelled: false, stopTriggered: false });

    writeAudit(this.db, {
      userId: audit?.userId || null,
      username: username || 'system',
      action: 'batch.create',
      resourceType: 'batch_job',
      resourceId: id,
      targetName: name,
      detail: `${meta.label}：共 ${preflight.total} 个目标，可执行 ${preflight.eligible} 个，跳过 ${preflight.skipped} 个${options.dryRun ? '（Dry-run 预演）' : ''}`,
      ip: audit?.ip || '',
    });

    const timer = setTimeout(() => {
      this.startTimers.delete(timer);
      const p = this.runJob(id)
        .catch((err) => {
          console.error(`[FrpCluster] 批量任务 ${id} 执行异常:`, err);
        })
        .finally(() => {
          this.runningPromises.delete(id);
        });
      this.runningPromises.set(id, p);
    }, 25);
    this.startTimers.add(timer);

    return getJobDto(this.db, id)!;
  }

  private scheduleBroadcast(): void {
    if (this.broadcastTimer) return;
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null;
      this.hub.broadcast('batch');
    }, 120);
    this.broadcastTimer.unref?.();
  }

  private cancelRemainingPending(jobId: string, message: string): void {
    runSql(
      this.db,
      `UPDATE batch_job_items SET status = 'cancelled', message = ?, finished_at = ? WHERE job_id = ? AND status = 'pending'`,
      message,
      nowIso(),
      jobId,
    );
  }

  private async runJob(jobId: string): Promise<void> {
    const jobRow = getSql<any>(this.db, 'SELECT * FROM batch_jobs WHERE id = ?', jobId);
    if (!jobRow) return;
    const ctrl = this.controls.get(jobId) || { controller: new AbortController(), userCancelled: false, stopTriggered: false };
    this.controls.set(jobId, ctrl);

    if (ctrl.userCancelled || jobRow.status === 'cancelled') {
      this.cancelRemainingPending(jobId, '任务已取消');
      syncJobCounts(this.db, jobId);
      runSql(this.db, `UPDATE batch_jobs SET status = 'cancelled', finished_at = ? WHERE id = ?`, nowIso(), jobId);
      this.controls.delete(jobId);
      this.hub.broadcast('batch');
      return;
    }

    const options = normalizeOptions(jsonParse<Partial<BatchOptions>>(jobRow.options_json, {}));
    const action = jobRow.action as BatchAction;
    const params = jsonParse<Record<string, any>>(jobRow.params_json, {});

    runSql(this.db, `UPDATE batch_jobs SET status = 'running', started_at = COALESCE(started_at, ?) WHERE id = ?`, nowIso(), jobId);
    syncJobCounts(this.db, jobId);
    this.hub.broadcast('batch');

    const pending = this.db
      .prepare(`SELECT * FROM batch_job_items WHERE job_id = ? AND status = 'pending' ORDER BY rowid ASC`)
      .all(jobId) as any[];

    let cursor = 0;
    const workerCount = Math.max(1, Math.min(options.concurrency, pending.length || 1));
    const workers = Array.from({ length: workerCount }, async () => {
      for (;;) {
        if (this.closed || ctrl.userCancelled) {
          this.cancelRemainingPending(jobId, ctrl.userCancelled ? '任务已取消' : '服务正在关闭');
          break;
        }
        if (ctrl.stopTriggered && !options.dryRun) {
          this.cancelRemainingPending(jobId, '因前序失败中止（遇错即停）');
          break;
        }
        const idx = cursor++;
        if (idx >= pending.length) break;
        const item = pending[idx];
        await this.executeItem(item, jobId, action, params, options, ctrl);
        syncJobCounts(this.db, jobId);
        this.scheduleBroadcast();

        if (!options.dryRun && options.stopOnError) {
          const fresh = getSql<any>(this.db, 'SELECT status FROM batch_job_items WHERE id = ?', item.id);
          if (fresh?.status === 'failed') {
            ctrl.stopTriggered = true;
          }
        }
      }
    });

    await Promise.all(workers);
    if (this.closed) return;

    // 兜底把仍挂起为 running 的项按取消收尾
    runSql(
      this.db,
      `UPDATE batch_job_items SET status = 'cancelled', message = COALESCE(NULLIF(message,''), '任务结束'), finished_at = ? WHERE job_id = ? AND status IN ('pending','running')`,
      nowIso(),
      jobId,
    );
    syncJobCounts(this.db, jobId);

    const jobNow = getJobDto(this.db, jobId)!;
    let finalStatus: BatchJobDto['status'];
    if (ctrl.userCancelled) finalStatus = 'cancelled';
    else if (options.dryRun) finalStatus = 'dry_run';
    else if (jobNow.failed === 0) finalStatus = 'completed';
    else if (jobNow.succeeded > 0) finalStatus = 'partial';
    else finalStatus = 'failed';

    runSql(
      this.db,
      'UPDATE batch_jobs SET status = ?, finished_at = ? WHERE id = ?',
      finalStatus,
      nowIso(),
      jobId,
    );

    this.controls.delete(jobId);
    this.hub.broadcast('batch');
    writeAudit(this.db, {
      username: 'system',
      action: 'batch.complete',
      resourceType: 'batch_job',
      resourceId: jobId,
      targetName: jobNow.name,
      status: finalStatus === 'failed' ? 'failed' : 'info',
      detail: `结果 ${finalStatus}：成功 ${jobNow.succeeded}，失败 ${jobNow.failed}，跳过/取消 ${jobNow.skipped}，共 ${jobNow.total}`,
    });

    // 真实变更完成后异步刷新受影响节点缓存，及时反映到拓扑与列表
    if (!options.dryRun && ['proxy.create', 'proxy.update', 'proxy.delete', 'visitor.create', 'visitor.update', 'visitor.delete', 'config.merge', 'config.replace', 'service.restart', 'frp.upgrade', 'frps.clearOffline', 'frpc.reload'].includes(action)) {
      const succeededNodeIds = (this.db
        .prepare(`SELECT node_id FROM batch_job_items WHERE job_id = ? AND status = 'success'`)
        .all(jobId) as any[]).map((r) => String(r.node_id));
      void this.refreshNodesInBackground(succeededNodeIds);
    }
  }

  private async refreshNodesInBackground(nodeIds: string[]): Promise<void> {
    const list = nodeIds.slice(0, 30);
    let idx = 0;
    const workers = Array.from({ length: 4 }, async () => {
      while (idx < list.length && !this.closed) {
        const id = list[idx++];
        try {
          await this.monitor.refreshNode(id, { broadcast: false });
        } catch {
          // 忽略后台缓存刷新失败
        }
      }
    });
    await Promise.allSettled(workers);
    if (!this.closed) {
      this.hub.broadcast('nodes');
      this.hub.broadcast('overview');
    }
  }

  private markItemRunning(itemId: string, attempt: number): void {
    runSql(
      this.db,
      `UPDATE batch_job_items SET status = 'running', attempt = ?, started_at = COALESCE(started_at, ?), finished_at = NULL, message = '' WHERE id = ?`,
      attempt,
      nowIso(),
      itemId,
    );
  }

  private markItemDone(
    itemId: string,
    status: 'success' | 'failed' | 'cancelled',
    startedMs: number,
    message: string,
    output = '',
    backupId: string | null = null,
  ): void {
    runSql(
      this.db,
      `UPDATE batch_job_items SET status = ?, duration_ms = ?, message = ?, output = ?, backup_id = ?, finished_at = ? WHERE id = ?`,
      status,
      Math.max(0, Date.now() - startedMs),
      String(message || '').slice(0, 1000),
      String(output || '').slice(0, 20000),
      backupId,
      nowIso(),
      itemId,
    );
  }

  private async executeItem(
    item: any,
    jobId: string,
    action: BatchAction,
    jobParams: Record<string, any>,
    options: BatchOptions,
    ctrl: JobControl,
  ): Promise<void> {
    const startedMs = Date.now();
    const rawNode = getNodeRaw(this.db, item.node_id);
    if (!rawNode) {
      this.markItemDone(item.id, 'failed', startedMs, '目标节点已被删除');
      return;
    }
    const conn: NodeConnInput = rowToConnInput(this.db, rawNode);
    conn.timeoutMs = Math.min(Number(conn.timeoutMs || 6000), options.timeoutMs);
    const rp = jsonParse<Record<string, any>>(item.resolved_params_json, {});
    const params: Record<string, any> = { ...jobParams, ...rp };

    if (options.dryRun) {
      this.markItemRunning(item.id, 1);
      await sleep(120 + Math.floor(Math.random() * 220), ctrl.controller.signal);
      if (ctrl.userCancelled) {
        this.markItemDone(item.id, 'cancelled', startedMs, '任务已取消');
      } else {
        const preview = JSON.stringify(
          { dryRun: true, target: conn.name, action, resolvedParams: params },
          null,
          2,
        );
        this.markItemDone(item.id, 'success', startedMs, '预演通过（未执行任何实际变更）', preview);
      }
      return;
    }

    const maxAttempts = options.retryCount + 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (ctrl.userCancelled || this.closed) {
        this.markItemDone(item.id, 'cancelled', startedMs, '任务已取消');
        return;
      }
      if (ctrl.stopTriggered) {
        runSql(
          this.db,
          `UPDATE batch_job_items SET status = 'cancelled', message = '因前序失败中止', finished_at = ? WHERE id = ?`,
          nowIso(),
          item.id,
        );
        return;
      }

      this.markItemRunning(item.id, attempt);
      try {
        const result = await this.runActionWithTimeout(conn, action, params, options.timeoutMs, jobId, ctrl);
        if (ctrl.userCancelled) {
          this.markItemDone(item.id, 'cancelled', startedMs, '任务已取消');
          return;
        }
        this.markItemDone(item.id, 'success', startedMs, result.message, result.output || '', result.backupId || null);
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (ctrl.userCancelled || /任务已取消/.test(msg)) {
          this.markItemDone(item.id, 'cancelled', startedMs, '任务已取消');
          return;
        }
        if (attempt < maxAttempts) {
          runSql(
            this.db,
            'UPDATE batch_job_items SET message = ? WHERE id = ?',
            `第 ${attempt} 次失败：${msg}，准备重试…`,
            item.id,
          );
          await sleep(250 * attempt, ctrl.controller.signal);
          continue;
        }
        this.markItemDone(item.id, 'failed', startedMs, msg);
        return;
      }
    }
  }

  private async runActionWithTimeout(
    conn: NodeConnInput,
    action: BatchAction,
    params: Record<string, any>,
    timeoutMs: number,
    jobId: string,
    ctrl: JobControl,
  ): Promise<{ message: string; output?: string; backupId?: string | null }> {
    const task = this.dispatchAction(conn, action, params, jobId, ctrl);
    task.catch(() => {}); // 防止超时后 loser promise 触发未处理拒绝

    let timer: NodeJS.Timeout | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`执行超时（${timeoutMs}ms）`));
      }, timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([task, timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async dispatchAction(
    conn: NodeConnInput,
    action: BatchAction,
    params: Record<string, any>,
    _jobId: string,
    _ctrl: JobControl,
  ): Promise<{ message: string; output?: string; backupId?: string | null }> {
    const db = this.db;
    if (action === 'node.check' || action === 'node.sync') {
      const r = await this.monitor.refreshNode(conn.id, { broadcast: false });
      if (!r.ok) throw new Error(r.message || r.node.error || '节点连接失败');
      return {
        message: r.message || '节点巡检与状态同步成功',
        output: JSON.stringify({ status: r.node.status, latencyMs: r.node.latencyMs, version: r.node.version }, null, 2),
      };
    }

    if (action === 'frpc.reload') {
      const res = await runNodeActionService(db, conn, 'reload', { strictConfig: Boolean(params.strictConfig) });
      if (!res.ok) throw new Error(res.message);
      return { message: res.message, output: res.output !== undefined ? JSON.stringify(res.output, null, 2) : '' };
    }

    if (action === 'frpc.stop') {
      const res = await runNodeActionService(db, conn, 'stop', params);
      if (!res.ok) throw new Error(res.message);
      return { message: res.message, output: res.output !== undefined ? JSON.stringify(res.output, null, 2) : '' };
    }

    if (action === 'service.restart') {
      const res = await runNodeActionService(db, conn, 'restart', params);
      if (!res.ok) throw new Error(res.message);
      return { message: res.message, output: res.output !== undefined ? JSON.stringify(res.output, null, 2) : '' };
    }

    if (action === 'frp.upgrade') {
      const res = await upgradeNodeService(db, conn, params);
      if (!res.ok) throw new Error(res.message);
      return { message: res.message, output: res.output !== undefined ? JSON.stringify(res.output, null, 2) : '' };
    }

    if (action === 'frps.clearOffline') {
      const res = await runNodeActionService(db, conn, 'clearOffline', params);
      if (!res.ok) throw new Error(res.message);
      return { message: res.message, output: res.output !== undefined ? JSON.stringify(res.output, null, 2) : '' };
    }

    if (action === 'proxy.create') {
      const nodeDto = getNodeDto(db, conn.id)!;
      const proxy =
        params.proxy && typeof params.proxy === 'object'
          ? params.proxy
          : buildStoreProxyFromTemplate(params, nodeDto, 1, 0);
      const created = await createStoreProxyService(db, conn, proxy);
      return { message: `已下发 Store 代理 ${String(proxy.name || '')}`, output: JSON.stringify(created, null, 2) };
    }

    if (action === 'proxy.update') {
      const { enabled, proxies } = await getStoreProxiesService(db, conn);
      if (!enabled) throw new Error('Store 未开启（需在 frpc.toml 配置 store.path）');
      const matched = matchStoreProxies(proxies, params);
      if (matched.length === 0) throw new Error(buildNoMatchMessage(params));

      const updatedNames: string[] = [];
      for (let i = 0; i < matched.length; i++) {
        const orig = matched[i] as Record<string, any>;
        const name = String(orig.name || '');
        const type = String(orig.type || 'tcp');
        const merged: Record<string, any> = JSON.parse(JSON.stringify(orig));
        const sub: Record<string, any> = { ...(merged[type] && typeof merged[type] === 'object' ? merged[type] : {}) };

        const rpVal = optionalNum(params.remotePort);
        if (rpVal !== undefined) {
          const step = optionalNum(params.portStep) ?? 1;
          sub.remotePort = rpVal + i * step;
        }
        const lpVal = optionalNum(params.localPort);
        if (lpVal !== undefined) sub.localPort = lpVal;
        if (String(params.localIP || '').trim()) sub.localIP = String(params.localIP).trim();
        const domains = parseStringList(params.customDomains);
        if (domains.length) sub.customDomains = domains;
        if (params.secretKey !== undefined && params.secretKey !== null && String(params.secretKey).trim() !== '') {
          sub.secretKey = String(params.secretKey).trim();
        }
        if (params.allowUsers !== undefined && params.allowUsers !== '') {
          const au = parseStringList(params.allowUsers);
          if (au.length) sub.allowUsers = au;
          else delete sub.allowUsers;
        }

        merged[type] = sub;
        merged.name = merged.name || name;
        merged.type = merged.type || type;
        await updateStoreProxyService(db, conn, name, merged);
        updatedNames.push(name);
      }
      return {
        message: `已更新 ${updatedNames.length} 个 Store 代理：${updatedNames.slice(0, 5).join(', ')}${updatedNames.length > 5 ? '…' : ''}`,
        output: JSON.stringify({ updated: updatedNames }, null, 2),
      };
    }

    if (action === 'proxy.delete') {
      const { enabled, proxies } = await getStoreProxiesService(db, conn);
      if (!enabled) throw new Error('Store 未开启（需在 frpc.toml 配置 store.path）');
      const matched = matchStoreProxies(proxies, params);
      if (matched.length === 0) throw new Error(buildNoMatchMessage(params));
      const deleted: string[] = [];
      for (const item of matched) {
        const nm = String((item as Record<string, unknown>).name || '');
        if (!nm) continue;
        await deleteStoreProxyService(db, conn, nm);
        deleted.push(nm);
      }
      return {
        message: `已删除 ${deleted.length} 个 Store 代理：${deleted.slice(0, 5).join(', ')}${deleted.length > 5 ? '…' : ''}`,
        output: JSON.stringify({ deleted }, null, 2),
      };
    }

    if (action === 'visitor.create') {
      const nodeDto = getNodeDto(db, conn.id)!;
      const visitor =
        params.visitor && typeof params.visitor === 'object'
          ? params.visitor
          : buildStoreVisitorFromTemplate(params, nodeDto, 1, 0);
      const created = await createStoreVisitorService(db, conn, visitor);
      return { message: `已下发 Store Visitor ${String(visitor.name || '')}`, output: JSON.stringify(created, null, 2) };
    }

    if (action === 'visitor.update') {
      const { enabled, visitors } = await getStoreVisitorsService(db, conn);
      if (!enabled) throw new Error('Store Visitor 接口不可用（需开启 Store 且 frpc 支持 /api/store/visitors）');
      const matched = matchStoreProxies(visitors, params);
      if (matched.length === 0) throw new Error(buildNoMatchVisitorMessage(params));

      const updatedNames: string[] = [];
      for (let i = 0; i < matched.length; i++) {
        const orig = matched[i] as Record<string, any>;
        const name = String(orig.name || '');
        const type = String(orig.type || 'stcp');
        const subPatch: Record<string, any> = {};

        if (params.bindPort !== '' && params.bindPort !== undefined && params.bindPort !== null) {
          const bpVal = requirePort(params.bindPort, 'bindPort');
          const step = optionalNum(params.bindPortStep !== undefined ? params.bindPortStep : params.portStep) ?? 0;
          subPatch.bindPort = bpVal + i * Math.trunc(step);
        }
        for (const k of ['secretKey', 'serverName', 'serverUser', 'bindAddr', 'protocol', 'fallbackTo']) {
          if (params[k] !== undefined && String(params[k]).trim() !== '') subPatch[k] = String(params[k]).trim();
        }
        if (typeof params.keepTunnelOpen === 'boolean') subPatch.keepTunnelOpen = params.keepTunnelOpen;
        if (typeof params.enabled === 'boolean') subPatch.enabled = params.enabled;

        const merged = buildVisitorDefinition({ name, type, [type]: subPatch }, { base: orig });
        merged.name = name;
        await updateStoreVisitorService(db, conn, name, merged);
        updatedNames.push(name);
      }
      return {
        message: `已更新 ${updatedNames.length} 个 Store Visitor：${updatedNames.slice(0, 5).join(', ')}${updatedNames.length > 5 ? '…' : ''}`,
        output: JSON.stringify({ updated: updatedNames }, null, 2),
      };
    }

    if (action === 'visitor.delete') {
      const { enabled, visitors } = await getStoreVisitorsService(db, conn);
      if (!enabled) throw new Error('Store Visitor 接口不可用（需开启 Store 且 frpc 支持 /api/store/visitors）');
      const matched = matchStoreProxies(visitors, params);
      if (matched.length === 0) throw new Error(buildNoMatchVisitorMessage(params));
      const deleted: string[] = [];
      for (const item of matched) {
        const nm = String((item as Record<string, unknown>).name || '');
        if (!nm) continue;
        await deleteStoreVisitorService(db, conn, nm);
        deleted.push(nm);
      }
      return {
        message: `已删除 ${deleted.length} 个 Store Visitor：${deleted.slice(0, 5).join(', ')}${deleted.length > 5 ? '…' : ''}`,
        output: JSON.stringify({ deleted }, null, 2),
      };
    }

    if (action === 'config.merge') {
      const current = await readNodeConfigService(db, conn);
      const baseObj = parseToml(current.content || '');
      const patch =
        params.patch && typeof params.patch === 'object' && !Array.isArray(params.patch)
          ? params.patch
          : parseToml(String(params.patchToml || ''));
      const merged = deepMergeClientToml(baseObj, patch, {
        mergeListByName: params.mergeListByName !== false,
        normalizeProxyPatch: (item) => proxyToTomlItem(item, false),
        normalizeProxyNew: (item) => proxyToTomlItem(item, true),
        normalizeVisitorPatch: (item) => visitorToTomlItem(item, false),
        normalizeVisitorNew: (item) => visitorToTomlItem(item, true),
      });
      const tomlText = stringifyToml(merged);
      const res = await writeNodeConfigService(db, conn, tomlText, {
        reload: params.reload !== undefined ? Boolean(params.reload) : conn.kind === 'frpc',
        restart: params.restart !== undefined ? Boolean(params.restart) : conn.kind === 'frps',
        note: '批量合并配置下发前自动备份',
      });
      return { message: res.message, output: `backupId: ${res.backupId}\n\n${tomlText.slice(0, 4000)}`, backupId: res.backupId };
    }

    if (action === 'config.replace') {
      const content = String(params.content || '');
      const res = await writeNodeConfigService(db, conn, content, {
        reload: params.reload !== undefined ? Boolean(params.reload) : conn.kind === 'frpc',
        restart: params.restart !== undefined ? Boolean(params.restart) : conn.kind === 'frps',
        note: '批量整份替换配置前自动备份',
      });
      return { message: res.message, output: `backupId: ${res.backupId}`, backupId: res.backupId };
    }

    throw new Error(`未实现的批量动作：${action}`);
  }

  cancelJob(id: string, username?: string): BatchJobDto {
    const job = getJobDto(this.db, id);
    if (!job) throw new HttpError(404, '批量任务不存在');
    if (job.status !== 'queued' && job.status !== 'running') return job;

    const ctrl = this.controls.get(id);
    if (ctrl) {
      ctrl.userCancelled = true;
      ctrl.controller.abort();
    }

    // 若任务还在定时器排队未启动，直接收尾为 cancelled
    const pendingTimer = job.status === 'queued' && !this.runningPromises.has(id);
    this.cancelRemainingPending(id, '任务已取消');
    syncJobCounts(this.db, id);

    if (pendingTimer || job.status === 'queued') {
      const r = getSql<any>(
        this.db,
        `SELECT SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS r FROM batch_job_items WHERE job_id = ?`,
        id,
      );
      if (!r || Number(r.r || 0) === 0) {
        runSql(this.db, `UPDATE batch_jobs SET status = 'cancelled', finished_at = ? WHERE id = ?`, nowIso(), id);
      }
    }

    writeAudit(this.db, {
      username: username || 'system',
      action: 'batch.cancel',
      resourceType: 'batch_job',
      resourceId: id,
      targetName: job.name,
      status: 'info',
      detail: '用户请求取消批量任务',
    });
    this.hub.broadcast('batch');
    return getJobDto(this.db, id)!;
  }

  retryJob(id: string, username: string, audit?: { userId?: string | null; ip?: string }): BatchJobDto {
    const orig = getJobDto(this.db, id);
    if (!orig) throw new HttpError(404, '原批量任务不存在');
    const failedRows = this.db
      .prepare(`SELECT * FROM batch_job_items WHERE job_id = ? AND status = 'failed' ORDER BY rowid ASC`)
      .all(id) as any[];
    if (failedRows.length === 0) throw new HttpError(400, '该任务没有失败项可供重试');

    const targetIds = failedRows.map((r) => String(r.node_id));
    const resolvedOverrides: Record<string, Record<string, unknown>> = {};
    for (const r of failedRows) {
      resolvedOverrides[String(r.node_id)] = jsonParse<Record<string, unknown>>(r.resolved_params_json, {});
    }

    return this.startJob(
      {
        name: `${orig.name}（失败重试）`.slice(0, 120),
        action: orig.action,
        targetIds,
        params: orig.params,
        options: { ...orig.options, dryRun: orig.status === 'dry_run' ? true : orig.options.dryRun },
      },
      username,
      audit,
      { parentJobId: id, resolvedOverrides },
    );
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const t of this.startTimers) clearTimeout(t);
    this.startTimers.clear();
    if (this.broadcastTimer) clearTimeout(this.broadcastTimer);
    this.broadcastTimer = null;
    for (const ctrl of this.controls.values()) {
      ctrl.userCancelled = true;
      ctrl.controller.abort();
    }
    const pending = Array.from(this.runningPromises.values());
    if (pending.length) {
      await Promise.race([Promise.allSettled(pending), sleep(2500)]);
    }
  }
}

function matchStoreProxies(proxies: Record<string, unknown>[], params: Record<string, any>): Record<string, unknown>[] {
  const names = parseStringList(params.names);
  const prefix = String(params.namePrefix || '').trim();
  const nameSet = new Set(names);
  return proxies.filter((p) => {
    const nm = String(p?.name ?? '');
    if (!nm) return false;
    if (names.length && nameSet.has(nm)) return true;
    if (prefix && nm.startsWith(prefix)) return true;
    return false;
  });
}

function buildNoMatchMessage(params: Record<string, any>): string {
  const names = parseStringList(params.names);
  const prefix = String(params.namePrefix || '').trim();
  if (names.length && prefix) return `未找到匹配名称 [${names.join(', ')}] 或前缀「${prefix}」的 Store 代理`;
  if (names.length) return `未找到匹配名称 [${names.join(', ')}] 的 Store 代理`;
  return `未找到以「${prefix}」为前缀的 Store 代理`;
}

function buildNoMatchVisitorMessage(params: Record<string, any>): string {
  const names = parseStringList(params.names);
  const prefix = String(params.namePrefix || '').trim();
  if (names.length && prefix) return `未找到匹配名称 [${names.join(', ')}] 或前缀「${prefix}」的 Store Visitor`;
  if (names.length) return `未找到匹配名称 [${names.join(', ')}] 的 Store Visitor`;
  return `未找到以「${prefix}」为前缀的 Store Visitor`;
}
