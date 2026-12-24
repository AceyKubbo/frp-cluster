import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Play,
  ShieldCheck,
  ChevronDown,
  ChevronRight,
  AlertTriangle,
  CheckCircle2,
  Info,
  Sparkles,
} from 'lucide-react';
import type {
  BatchAction,
  BatchActionMeta,
  BatchCreateInput,
  BatchJobDto,
  ClusterDto,
  NodeDto,
  NodeKind,
  NodeStatus,
  PreflightResult,
} from '../../../shared/types';
import { get, post, debounce, subscribeEvents } from '../../api/client';
import { Badge, Toggle, Field, CodeTextarea, ProgressBar, StatusBadge, ConfirmDialog, Spinner, EmptyState } from '../ui';
import { ACTION_FALLBACK, DEFAULT_BATCH_METAS, ACTION_ICONS, riskBadge } from './batchMeta';
import { useAuth, useToast } from '../../context/AppContext';
import { errMsg } from '../../utils/format';

const NAME_PLACEHOLDERS = ['{{nodeName}}', '{{clientId}}', '{{index}}', '{{index0}}'];

function defaultParamsFor(action: BatchAction): Record<string, unknown> {
  switch (action) {
    case 'frpc.reload':
      return { strictConfig: false };
    case 'service.restart':
      return { useSudo: false };
    case 'frp.upgrade':
      return {
        version: '',
        binaryPath: '',
        downloadBaseUrl: 'https://github.com/fatedier/frp/releases/download/v{{version}}',
        restart: true,
        useSudo: '',
      };
    case 'proxy.create':
      return {
        mode: 'form',
        nameTemplate: 'edge-{{nodeName}}-ssh',
        type: 'tcp',
        localIP: '127.0.0.1',
        localPort: 22,
        remotePort: 20000,
        portStep: 1,
        customDomains: '',
        subdomain: '',
        multiplexer: 'httpconnect',
        secretKey: '',
        allowUsers: '',
        templateJson: '{"name":"{{nodeName}}-svc-{{index}}","type":"tcp","tcp":{"localIP":"127.0.0.1","localPort":8080,"remotePort":21000}}',
      };
    case 'proxy.update':
      return { names: '', namePrefix: '', remotePort: '', portStep: 1, localIP: '', localPort: '', customDomains: '', secretKey: '', allowUsers: '' };
    case 'proxy.delete':
      return { names: '', namePrefix: '' };
    case 'visitor.create':
      return {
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
        templateJson: '{"name":"{{nodeName}}-visit-{{index}}","type":"stcp","stcp":{"serverName":"target-stcp","secretKey":"sk-shared-secret","bindAddr":"127.0.0.1","bindPort":13389}}',
      };
    case 'visitor.update':
      return { names: '', namePrefix: '', secretKey: '', serverName: '', serverUser: '', bindAddr: '', bindPort: '', portStep: 0, protocol: '', keepTunnelOpen: '' };
    case 'visitor.delete':
      return { names: '', namePrefix: '' };
    case 'config.merge':
      return { patchToml: '# 合并到现有 TOML，同名键覆盖、新键追加；proxies/visitors 默认按 name 合并\n[transport]\npoolCount = 5', reload: true, mergeListByName: true };
    case 'config.replace':
      return { content: '', reload: true, restart: false };
    default:
      return {};
  }
}

function cleanParams(action: BatchAction, p: Record<string, unknown>): Record<string, unknown> {
  const str = (k: string) => String(p[k] ?? '').trim();
  switch (action) {
    case 'frpc.reload':
      return { strictConfig: Boolean(p.strictConfig) };
    case 'frpc.stop':
    case 'node.check':
    case 'node.sync':
    case 'frps.clearOffline':
      return {};
    case 'service.restart':
      return { useSudo: Boolean(p.useSudo) };
    case 'frp.upgrade': {
      const out: Record<string, unknown> = {
        version: str('version').replace(/^v/i, ''),
        restart: p.restart !== false,
      };
      if (str('binaryPath')) out.binaryPath = str('binaryPath');
      if (str('downloadBaseUrl')) out.downloadBaseUrl = str('downloadBaseUrl');
      if (p.useSudo === true || p.useSudo === 'true') out.useSudo = true;
      else if (p.useSudo === false || p.useSudo === 'false') out.useSudo = false;
      return out;
    }
    case 'proxy.create': {
      if (p.mode === 'json') {
        return { templateJson: String(p.templateJson ?? '') };
      }
      const t = String(p.type || 'tcp');
      const out: Record<string, unknown> = {
        mode: 'form',
        nameTemplate: String(p.nameTemplate || ''),
        type: t,
        localIP: String(p.localIP || '127.0.0.1').trim(),
        localPort: Number(p.localPort),
        portStep: p.portStep === '' || p.portStep === undefined ? 1 : Number(p.portStep),
      };
      if (t === 'tcp' || t === 'udp') out.remotePort = Number(p.remotePort);
      if (str('customDomains')) out.customDomains = str('customDomains');
      if (str('subdomain')) out.subdomain = str('subdomain');
      if (t === 'tcpmux' && str('multiplexer')) out.multiplexer = str('multiplexer');
      if (t === 'stcp' || t === 'sudp' || t === 'xtcp') {
        if (str('secretKey')) out.secretKey = str('secretKey');
        if (str('allowUsers')) out.allowUsers = str('allowUsers');
      }
      return out;
    }
    case 'proxy.update': {
      const out: Record<string, unknown> = {};
      if (str('names')) out.names = str('names');
      else if (str('namePrefix')) out.namePrefix = str('namePrefix');
      if (p.remotePort !== '' && p.remotePort !== undefined && p.remotePort !== null) out.remotePort = Number(p.remotePort);
      out.portStep = p.portStep === '' || p.portStep === undefined ? 1 : Number(p.portStep);
      if (str('localIP')) out.localIP = str('localIP');
      if (p.localPort !== '' && p.localPort !== undefined && p.localPort !== null) out.localPort = Number(p.localPort);
      if (str('customDomains')) out.customDomains = str('customDomains');
      if (str('secretKey')) out.secretKey = str('secretKey');
      if (str('allowUsers')) out.allowUsers = str('allowUsers');
      return out;
    }
    case 'proxy.delete': {
      const out: Record<string, unknown> = {};
      if (str('names')) out.names = str('names');
      if (str('namePrefix')) out.namePrefix = str('namePrefix');
      return out;
    }
    case 'visitor.create': {
      if (p.mode === 'json') {
        return { mode: 'json', templateJson: String(p.templateJson ?? '') };
      }
      const vt = String(p.type || 'stcp');
      const out: Record<string, unknown> = {
        mode: 'form',
        nameTemplate: String(p.nameTemplate || ''),
        type: vt,
        serverName: str('serverName'),
        bindAddr: str('bindAddr') || '127.0.0.1',
        bindPort: Number(p.bindPort),
        portStep: p.portStep === '' || p.portStep === undefined ? 0 : Number(p.portStep),
      };
      if (str('serverUser')) out.serverUser = str('serverUser');
      if (str('secretKey')) out.secretKey = str('secretKey');
      if (vt === 'xtcp') {
        out.protocol = str('protocol') || 'quic';
        out.keepTunnelOpen = Boolean(p.keepTunnelOpen);
      }
      return out;
    }
    case 'visitor.update': {
      const out: Record<string, unknown> = {};
      if (str('names')) out.names = str('names');
      if (str('namePrefix')) out.namePrefix = str('namePrefix');
      for (const k of ['secretKey', 'serverName', 'serverUser', 'bindAddr', 'protocol']) {
        if (str(k)) out[k] = str(k);
      }
      if (p.bindPort !== '' && p.bindPort !== undefined && p.bindPort !== null) out.bindPort = Number(p.bindPort);
      out.portStep = p.portStep === '' || p.portStep === undefined ? 0 : Number(p.portStep);
      if (p.keepTunnelOpen === 'true') out.keepTunnelOpen = true;
      if (p.keepTunnelOpen === 'false') out.keepTunnelOpen = false;
      return out;
    }
    case 'visitor.delete': {
      const out: Record<string, unknown> = {};
      if (str('names')) out.names = str('names');
      if (str('namePrefix')) out.namePrefix = str('namePrefix');
      return out;
    }
    case 'config.merge':
      return { patchToml: String(p.patchToml ?? ''), reload: p.reload !== false, mergeListByName: p.mergeListByName !== false };
    case 'config.replace':
      return { content: String(p.content ?? ''), reload: Boolean(p.reload), restart: Boolean(p.restart) };
    default:
      return {};
  }
}

function sanitizeNamePart(s: string, indexOne: number): string {
  const clean = s.replace(/[^A-Za-z0-9_-]/g, '');
  return clean || `proxy-${indexOne}`;
}

function replacePlaceholders(tpl: string, ctx: { nodeName: string; clientId: string; index: number }): string {
  return tpl
    .split('{{nodeName}}').join(ctx.nodeName)
    .split('{{clientId}}').join(ctx.clientId)
    .split('{{index0}}').join(String(ctx.index))
    .split('{{index}}').join(String(ctx.index + 1));
}

function walkReplaceStrings(v: unknown, ctx: { nodeName: string; clientId: string; index: number }): unknown {
  if (typeof v === 'string') return replacePlaceholders(v, ctx);
  if (Array.isArray(v)) return v.map((x) => walkReplaceStrings(x, ctx));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    Object.entries(v as Record<string, unknown>).forEach(([k, val]) => {
      out[k] = walkReplaceStrings(val, ctx);
    });
    return out;
  }
  return v;
}

function previewSingleProxy(p: Record<string, unknown>, index: number, sampleNode: { name: string; clientId?: string }): unknown {
  const ctx = { nodeName: sampleNode.name, clientId: sampleNode.clientId || '', index };
  if (p.mode === 'json') {
    const raw = String(p.templateJson || '');
    const parsed = JSON.parse(raw) as unknown;
    return walkReplaceStrings(parsed, ctx);
  }
  const t = String(p.type || 'tcp');
  const name = sanitizeNamePart(replacePlaceholders(String(p.nameTemplate || ''), ctx), index + 1);
  const localIP = String(p.localIP || '127.0.0.1');
  const localPort = Number(p.localPort);
  const sub: Record<string, unknown> = { localIP, localPort };
  const domains = String(p.customDomains || '').split(',').map((d) => d.trim()).filter(Boolean);
  if (t === 'tcp' || t === 'udp') {
    sub.remotePort = Number(p.remotePort) + index * Number(p.portStep ?? 1);
  } else if (t === 'tcpmux') {
    sub.multiplexer = String(p.multiplexer || 'httpconnect');
    if (domains.length) sub.customDomains = domains;
    if (String(p.subdomain || '').trim()) sub.subdomain = String(p.subdomain).trim();
  } else if (t === 'stcp' || t === 'sudp' || t === 'xtcp') {
    sub.secretKey = String(p.secretKey || '').trim() || '（留空时服务端自动生成随机密钥）';
    const au = String(p.allowUsers || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (au.length) sub.allowUsers = au;
  } else if (domains.length) {
    sub.customDomains = domains;
  }
  if ((t === 'http' || t === 'https') && String(p.subdomain || '').trim()) {
    sub.subdomain = String(p.subdomain).trim();
  }
  return { name, type: t, [t]: sub };
}

function previewSingleVisitor(p: Record<string, unknown>, index: number, sampleNode: { name: string; clientId?: string }): unknown {
  const ctx = { nodeName: sampleNode.name, clientId: sampleNode.clientId || '', index };
  if (p.mode === 'json') {
    const parsed = JSON.parse(String(p.templateJson || '')) as unknown;
    return walkReplaceStrings(parsed, ctx);
  }
  const t = String(p.type || 'stcp');
  const name = sanitizeNamePart(replacePlaceholders(String(p.nameTemplate || ''), ctx), index + 1);
  const sub: Record<string, unknown> = {
    serverName: replacePlaceholders(String(p.serverName || ''), ctx),
    bindAddr: String(p.bindAddr || '127.0.0.1'),
    bindPort: Number(p.bindPort) + index * Number(p.portStep ?? 0),
  };
  if (String(p.serverUser || '').trim()) sub.serverUser = replacePlaceholders(String(p.serverUser), ctx);
  if (String(p.secretKey || '').trim()) sub.secretKey = replacePlaceholders(String(p.secretKey), ctx);
  if (t === 'xtcp') {
    sub.protocol = String(p.protocol || 'quic');
    sub.keepTunnelOpen = Boolean(p.keepTunnelOpen);
  }
  return { name, type: t, [t]: sub };
}

export interface BatchLaunchPanelProps {
  initialTargetIds?: string[];
  initialAction?: BatchAction;
  initialClusterId?: string;
  compact?: boolean;
  onJobCreated?: (job: BatchJobDto) => void;
}

export function BatchLaunchPanel({
  initialTargetIds,
  initialAction,
  initialClusterId,
  compact = false,
  onJobCreated,
}: BatchLaunchPanelProps) {
  const toast = useToast();
  const { hasRole } = useAuth();
  const canOperate = hasRole('operator');

  const [actions, setActions] = useState<BatchActionMeta[]>(DEFAULT_BATCH_METAS);
  const [action, setAction] = useState<BatchAction>(initialAction || 'node.check');
  const [params, setParams] = useState<Record<string, unknown>>(() => defaultParamsFor(initialAction || 'node.check'));
  const [actionCatalogCollapsed, setActionCatalogCollapsed] = useState(false);

  const [nodes, setNodes] = useState<NodeDto[]>([]);
  const [clusters, setClusters] = useState<ClusterDto[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>(() => (initialTargetIds ? Array.from(new Set(initialTargetIds)) : []));
  const [filterClusters, setFilterClusters] = useState<string[]>(initialClusterId ? [initialClusterId] : []);
  const [filterKinds, setFilterKinds] = useState<NodeKind[]>([]);
  const [filterStatus, setFilterStatus] = useState<NodeStatus[]>([]);
  const [filterTag, setFilterTag] = useState('');
  const [listQuery, setListQuery] = useState('');

  const [concurrency, setConcurrency] = useState(5);
  const [timeoutMs, setTimeoutMs] = useState(() => (initialAction === 'frp.upgrade' ? 120000 : 15000));
  const [retryCount, setRetryCount] = useState(0);
  const [stopOnError, setStopOnError] = useState(false);
  const [dryRun, setDryRun] = useState(false);
  const [jobName, setJobName] = useState('');

  const [preflight, setPreflight] = useState<PreflightResult | null>(null);
  const [preflightSig, setPreflightSig] = useState('');
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [preflightError, setPreflightError] = useState('');
  const [showPreflightTable, setShowPreflightTable] = useState(true);
  const [expandedResolved, setExpandedResolved] = useState<Record<string, boolean>>({});

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [creatingJob, setCreatingJob] = useState(false);
  const [preparingPreflight, setPreparingPreflight] = useState(false);

  const nameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    get<BatchActionMeta[]>('/batch/actions')
      .then((remote) => {
        if (!Array.isArray(remote) || !remote.length) return;
        const byKey = new Map(remote.map((r) => [r.action, r]));
        setActions(DEFAULT_BATCH_METAS.map((d) => byKey.get(d.action) ? { ...d, ...byKey.get(d.action) } : d));
      })
      .catch(() => {
        // fallback catalog already shown
      });
  }, []);

  useEffect(() => {
    const loadNodes = () => {
      get<NodeDto[]>('/nodes')
        .then((list) => setNodes(list))
        .catch(() => {});
    };
    loadNodes();
    get<ClusterDto[]>('/clusters')
      .then((list) => setClusters(list))
      .catch(() => {});
    const d = debounce(loadNodes, 2000);
    const unsub = subscribeEvents((type) => {
      if (type === 'nodes') d();
    });
    const onLocal = () => loadNodes();
    window.addEventListener('frp:nodes-changed', onLocal);
    return () => {
      d.cancel();
      unsub();
      window.removeEventListener('frp:nodes-changed', onLocal);
    };
  }, []);

  const selectAction = (next: BatchAction) => {
    setAction(next);
    const serverMeta = actions.find((a) => a.action === next);
    setParams({
      ...defaultParamsFor(next),
      ...(serverMeta?.defaultParams || {}),
      ...(next === 'proxy.create' ? { customDomains: '', subdomain: '', secretKey: '', allowUsers: '' } : {}),
    });
    setPreflight(null);
    setPreflightSig('');
    setPreflightError('');
    if (next === 'frp.upgrade') setTimeoutMs(120000);
    else setTimeoutMs((v) => (v === 120000 ? 15000 : v));
  };

  const setP = (key: string, val: unknown) => {
    setParams((prev) => ({ ...prev, [key]: val }));
  };

  const meta = actions.find((a) => a.action === action) || { ...ACTION_FALLBACK[action], action };
  const risk = riskBadge(meta.risk);

  const matchedNodes = useMemo(() => {
    const tagQ = filterTag.trim().toLowerCase();
    const q = listQuery.trim().toLowerCase();
    return nodes.filter((n) => {
      if (filterClusters.length && !filterClusters.includes(n.clusterId)) return false;
      if (filterKinds.length && !filterKinds.includes(n.kind)) return false;
      if (filterStatus.length && !filterStatus.includes(n.status)) return false;
      if (tagQ && !n.tags.some((t) => t.toLowerCase().includes(tagQ))) return false;
      if (q && !`${n.name} ${n.endpoint} ${n.clientId} ${n.clusterName}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [nodes, filterClusters, filterKinds, filterStatus, filterTag, listQuery]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const matchedAllSelected = matchedNodes.length > 0 && matchedNodes.every((n) => selectedSet.has(n.id));
  const allSelectRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (allSelectRef.current) {
      const someSelected = matchedNodes.some((n) => selectedSet.has(n.id));
      allSelectRef.current.indeterminate = someSelected && !matchedAllSelected;
    }
  }, [matchedNodes, selectedSet, matchedAllSelected]);

  const toggleSelected = (id: string, checked: boolean) => {
    setSelectedIds((prev) => (checked ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((x) => x !== id)));
  };

  const selectAllMatched = () => {
    const merged = Array.from(new Set([...selectedIds, ...matchedNodes.map((n) => n.id)]));
    setSelectedIds(merged);
  };

  const toggleMatchAllCheckbox = (checked: boolean) => {
    if (checked) selectAllMatched();
    else {
      const m = new Set(matchedNodes.map((n) => n.id));
      setSelectedIds((prev) => prev.filter((id) => !m.has(id)));
    }
  };

  const toggleFilterArr = <T extends string>(arr: T[], v: T): T[] => (arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v]);

  const validationError = useMemo((): string => {
    if (action === 'proxy.create') {
      if (params.mode === 'json') {
        const tpl = String(params.templateJson || '').trim();
        if (!tpl) return 'JSON 模板不能为空';
        try {
          JSON.parse(tpl);
        } catch {
          return 'JSON 模板不是合法的 JSON 字符串，服务端预检会标记为不可执行';
        }
      } else {
        if (!String(params.nameTemplate || '').trim()) return '请填写代理名称模板 nameTemplate';
        if (!Number(params.localPort)) return '请填写本地端口 localPort';
        if (params.type === 'tcp' || params.type === 'udp') {
          if (!Number(params.remotePort)) return 'tcp/udp 类型需要填写起始远端端口 remotePort';
        }
        if (['http', 'https', 'tcpmux'].includes(String(params.type)) && !String(params.customDomains || '').trim() && !String(params.subdomain || '').trim()) {
          return 'http/https/tcpmux 代理需要填写 customDomains 或 subdomain（至少一项）';
        }
      }
    }
    if (action === 'proxy.update') {
      if (!String(params.names || '').trim() && !String(params.namePrefix || '').trim()) {
        return 'proxy.update 需填写「精确代理名称」或「名称前缀」之一';
      }
      const hasMod =
        (params.remotePort !== '' && params.remotePort !== undefined && params.remotePort !== null) ||
        Boolean(String(params.localIP || '').trim()) ||
        (params.localPort !== '' && params.localPort !== undefined && params.localPort !== null) ||
        Boolean(String(params.customDomains || '').trim()) ||
        Boolean(String(params.secretKey || '').trim()) ||
        Boolean(String(params.allowUsers || '').trim());
      if (!hasMod) return 'proxy.update 至少需要填写一项要修改的内容（remotePort / localIP / localPort / customDomains / secretKey / allowUsers）';
    }
    if (action === 'proxy.delete') {
      if (!String(params.names || '').trim() && !String(params.namePrefix || '').trim()) return '请填写要删除的代理名称或前缀';
    }
    if (action === 'visitor.create') {
      if (params.mode === 'json') {
        const tpl = String(params.templateJson || '').trim();
        if (!tpl) return 'Visitor JSON 模板不能为空';
        try { JSON.parse(tpl); } catch { return 'Visitor JSON 模板不是合法的 JSON 字符串'; }
      } else {
        if (!String(params.serverName || '').trim()) return 'Visitor 必须填写目标代理名 serverName';
        const bp = Number(params.bindPort);
        if (!Number.isInteger(bp) || bp < 1 || bp > 65535) return 'Visitor 本地监听端口 bindPort 必须是 1~65535 的整数';
      }
    }
    if (action === 'visitor.update') {
      if (!String(params.names || '').trim() && !String(params.namePrefix || '').trim()) {
        return 'visitor.update 需填写「精确 Visitor 名称」或「名称前缀」之一';
      }
      const hasMod =
        ['secretKey', 'serverName', 'serverUser', 'bindAddr', 'protocol'].some((k) => Boolean(String(params[k] || '').trim())) ||
        (params.bindPort !== '' && params.bindPort !== undefined && params.bindPort !== null) ||
        params.keepTunnelOpen === 'true' || params.keepTunnelOpen === 'false';
      if (!hasMod) return 'visitor.update 至少需要填写一项要修改的内容（secretKey / serverName / bindPort 等）';
    }
    if (action === 'visitor.delete') {
      if (!String(params.names || '').trim() && !String(params.namePrefix || '').trim()) return '请填写要删除的 Visitor 名称或前缀';
    }
    if (action === 'config.merge' && !String(params.patchToml || '').trim()) return 'TOML 合并片段不能为空';
    if (action === 'config.replace' && !String(params.content || '').trim()) return '完整 TOML 配置不能为空';
    if (action === 'frp.upgrade') {
      const version = String(params.version || '').trim().replace(/^v/i, '');
      if (!version) return '请填写目标版本号 version（例如 0.61.0）';
      if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
        return '目标版本号格式不正确，需为 0.61.0 形式（不支持 latest）';
      }
      const bp = String(params.binaryPath || '').trim();
      if (bp && (!/^\/[A-Za-z0-9._/-]+$/.test(bp) || bp.includes('..') || bp.endsWith('/') || bp.includes('//'))) {
        return 'binaryPath 必须为以 / 开头且不包含 .. 的安全绝对路径';
      }
      const base = String(params.downloadBaseUrl || '').trim();
      if (base) {
        if (/[\s"'`$\\;|<>()]/.test(base)) return '下载地址模板不能包含空白、引号或 shell 特殊字符';
        const sample = base.replace(/\{\{\s*(version|arch|kind|asset)\s*\}\}/g, '0.61.0');
        try {
          const u = new URL(sample);
          if (u.protocol !== 'http:' && u.protocol !== 'https:') return '下载地址仅支持 http / https 协议';
        } catch {
          return '下载地址模板不是合法的 URL';
        }
      }
    }
    return '';
  }, [action, params]);

  const finalParams = useMemo(() => cleanParams(action, params), [action, params]);
  const optionsPayload = useMemo(
    () => ({ concurrency, stopOnError, timeoutMs, dryRun, retryCount }),
    [concurrency, stopOnError, timeoutMs, dryRun, retryCount],
  );
  const signature = useMemo(
    () => JSON.stringify({ action, targetIds: [...selectedIds].sort(), params: finalParams, options: optionsPayload }),
    [action, selectedIds, finalParams, optionsPayload],
  );
  const preflightFresh = Boolean(preflight) && preflightSig === signature;

  const runPreflight = useCallback(async (): Promise<PreflightResult | null> => {
    if (!selectedIds.length) {
      toast.warning('请选择目标节点');
      return null;
    }
    if (validationError) {
      toast.warning('参数未填写完整', validationError);
      return null;
    }
    setPreflightLoading(true);
    setPreflightError('');
    try {
      const body: BatchCreateInput = { action, targetIds: selectedIds, params: finalParams, options: optionsPayload };
      const res = await post<PreflightResult>('/batch/preflight', body);
      setPreflight(res);
      setPreflightSig(JSON.stringify({ action, targetIds: [...selectedIds].sort(), params: finalParams, options: optionsPayload }));
      return res;
    } catch (err) {
      setPreflightError(errMsg(err, '预检失败'));
      toast.error('能力预检失败', errMsg(err));
      return null;
    } finally {
      setPreflightLoading(false);
    }
  }, [selectedIds, validationError, action, finalParams, optionsPayload, toast]);

  const handleClickRun = async () => {
    if (!canOperate) {
      toast.error('当前为只读账号，无法发起批量任务');
      return;
    }
    if (!selectedIds.length) {
      toast.warning('请先在步骤 ① 勾选至少一个目标节点');
      return;
    }
    if (validationError) {
      toast.warning('参数校验未通过', validationError);
      return;
    }
    if (!preflightFresh) {
      setPreparingPreflight(true);
      const pf = await runPreflight();
      setPreparingPreflight(false);
      if (!pf) return;
      if (pf.eligible === 0) {
        toast.error('预检无可执行目标', '所有目标均不满足执行条件，请查看预检明细中的跳过原因');
        return;
      }
    } else if (preflight && preflight.eligible === 0) {
      toast.error('预检无可执行目标', '请调整目标或参数后重试');
      return;
    }
    setConfirmOpen(true);
  };

  const createJob = async () => {
    setCreatingJob(true);
    try {
      const body: BatchCreateInput = {
        action,
        targetIds: selectedIds,
        params: finalParams,
        options: optionsPayload,
      };
      if (jobName.trim()) body.name = jobName.trim();
      const res = await post<{ job: BatchJobDto }>('/batch/jobs', body);
      toast.success(dryRun ? '批量预演任务已创建' : '批量任务已创建', `${meta.label} · 目标 ${selectedIds.length} 台`);
      setConfirmOpen(false);
      onJobCreated?.(res.job);
    } catch (err) {
      toast.error('创建批量任务失败', errMsg(err));
    } finally {
      setCreatingJob(false);
    }
  };

  // Grouped action catalog
  const groupedActions = useMemo(() => {
    const map = new Map<string, BatchActionMeta[]>();
    actions.forEach((a) => {
      const g = a.group || '其他';
      if (!map.has(g)) map.set(g, []);
      map.get(g)!.push(a);
    });
    return Array.from(map.entries());
  }, [actions]);

  const sampleNodes = useMemo(() => {
    const chosen = selectedIds.map((id) => nodes.find((n) => n.id === id)).filter(Boolean) as NodeDto[];
    const compat = chosen.filter((n) => !meta.kinds.length || meta.kinds.includes(n.kind));
    if (compat.length >= 2) return compat.slice(0, 2);
    if (compat.length === 1) return [compat[0], { ...compat[0], name: `${compat[0].name}-02` } as NodeDto];
    const defaults = meta.kinds.map((k) => nodes.find((n) => n.kind === k)).filter(Boolean) as NodeDto[];
    if (defaults.length >= 2) return defaults.slice(0, 2);
    return [
      defaults[0] || { name: 'frpc-node-01', clientId: 'client-01' } as NodeDto,
      defaults[1] || ({ name: 'frpc-node-02', clientId: 'client-02' } as NodeDto),
    ];
  }, [selectedIds, nodes, meta.kinds]);

  const previewLines = useMemo(() => {
    if (action !== 'proxy.create' && action !== 'visitor.create') return [];
    return sampleNodes.map((n, i) => {
      try {
        const preview = action === 'proxy.create' ? previewSingleProxy(params, i, n) : previewSingleVisitor(params, i, n);
        return { ok: true, text: JSON.stringify(preview, null, 2), label: `${n.name} (第 ${i + 1} 台)` };
      } catch (err) {
        return { ok: false, text: `预览解析失败：${errMsg(err)}`, label: n.name };
      }
    });
  }, [action, params, sampleNodes]);

  const insertIntoNameTemplate = (ph: string) => {
    const cur = String(params.nameTemplate || '');
    const el = nameInputRef.current;
    if (!el) {
      setP('nameTemplate', cur + ph);
      return;
    }
    const s = el.selectionStart ?? cur.length;
    const e = el.selectionEnd ?? cur.length;
    setP('nameTemplate', cur.slice(0, s) + ph + cur.slice(e));
    requestAnimationFrame(() => {
      el.focus();
      el.selectionStart = el.selectionEnd = s + ph.length;
    });
  };

  const confirmRequireText = dryRun ? undefined : action === 'frpc.stop' ? 'STOP' : meta.risk === 'high' ? '执行' : undefined;

  return (
    <div className={`batch-launcher${compact ? ' compact' : ''}`}>
      {/* Left action catalog */}
      <div className="batch-catalog-col">
        {compact ? (
          <div className="sub-panel mb-12">
            <div className="field-label">选择批量动作</div>
            <select className="select" value={action} onChange={(e) => selectAction(e.target.value as BatchAction)}>
              {actions.map((a) => (
                <option key={a.action} value={a.action}>{a.label}（{a.action}）</option>
              ))}
            </select>
          </div>
        ) : (
          <div className="panel-card batch-catalog-card">
            <div className="panel-card-head compact-head">
              <span className="panel-card-title">动作目录</span>
              <Badge variant="outline">{actions.length}</Badge>
            </div>
            <div className="batch-catalog-list">
              {groupedActions.map(([group, list]) => (
                <div key={group} className="catalog-group">
                  <div className="catalog-group-title">{group}</div>
                  {list.map((item) => {
                    const Icon = ACTION_ICONS[item.action] || Play;
                    const r = riskBadge(item.risk);
                    return (
                      <button
                        key={item.action}
                        type="button"
                        className={`catalog-item${action === item.action ? ' active' : ''}`}
                        onClick={() => selectAction(item.action)}
                      >
                        <Icon size={15} className="catalog-item-icon" />
                        <span className="catalog-item-label">{item.label}</span>
                        <span className={`risk-pill risk-${item.risk}`}>{r.label.replace('风险', '')}</span>
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="panel-card action-meta-card">
          <div className="flex items-center justify-between mb-8">
            <span className="mono text-xs text-muted">{action}</span>
            <Badge variant={risk.variant}>{risk.label}</Badge>
          </div>
          <div className="font-semibold mb-6">{meta.label}</div>
          <p className="text-xs text-secondary action-meta-desc">{meta.description}</p>
          <div className="flex items-center gap-6 mt-10 flex-wrap">
            <span className="text-xs text-muted">适用：</span>
            {(meta.kinds || ['frps', 'frpc']).map((k) => (
              <Badge key={k} variant={k === 'frps' ? 'blue' : 'amber'} mono>{k}</Badge>
            ))}
          </div>
          {meta.risk !== 'low' && (
            <div className={`mt-10 text-xs risk-note risk-note-${meta.risk}`}>
              <AlertTriangle size={12} /> {meta.risk === 'high' ? '高危动作，建议先开启 Dry-run 预演确认范围' : '变更类操作，建议先运行预检核对解析参数'}
            </div>
          )}
          {compact && (
            <button type="button" className="btn btn-ghost btn-xs mt-8" onClick={() => setActionCatalogCollapsed((v) => !v)}>
              {actionCatalogCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />} 快速切换目录
            </button>
          )}
          {compact && actionCatalogCollapsed && (
            <div className="mt-8 flex flex-wrap gap-6">
              {actions.map((a) => (
                <button key={a.action} type="button" className={`btn btn-xs ${a.action === action ? 'btn-primary' : 'btn-outline'}`} onClick={() => selectAction(a.action)}>
                  {a.label}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Right step workspace */}
      <div className="batch-steps-col">
        {/* Step 1 */}
        <div className="panel-card step-card">
          <div className="step-head">
            <span className="step-num mono">01</span>
            <div>
              <div className="step-title">选择目标节点</div>
              <div className="step-sub">已显式勾选 <strong className="text-teal mono">{selectedIds.length}</strong> 台 / 当前筛选共 <strong className="mono">{matchedNodes.length}</strong> 台</div>
            </div>
            <div className="ml-auto flex items-center gap-8">
              <button type="button" className="btn btn-outline btn-xs" onClick={selectAllMatched} disabled={!matchedNodes.length}>选中全部筛选结果</button>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => setSelectedIds([])} disabled={!selectedIds.length}>清空</button>
            </div>
          </div>

          <div className="target-filter-box">
            <div className="target-filter-row">
              <span className="filter-label">集群</span>
              <div className="filter-chips">
                {clusters.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className={`filter-chip${filterClusters.includes(c.id) ? ' active' : ''}`}
                    onClick={() => setFilterClusters((prev) => toggleFilterArr(prev, c.id))}
                  >
                    <span className="cluster-dot-xs" style={{ background: c.color || '#35d6c1' }} />
                    {c.name}
                  </button>
                ))}
              </div>
            </div>
            <div className="target-filter-row">
              <span className="filter-label">类型 / 状态</span>
              <div className="filter-chips flex-wrap">
                {(['frps', 'frpc'] as NodeKind[]).map((k) => (
                  <button key={k} type="button" className={`filter-chip mono${filterKinds.includes(k) ? ' active' : ''}`} onClick={() => setFilterKinds((prev) => toggleFilterArr(prev, k))}>
                    {k}
                  </button>
                ))}
                <span className="filter-sep">|</span>
                {([
                  { v: 'online', l: '在线' },
                  { v: 'degraded', l: '降级' },
                  { v: 'offline', l: '离线' },
                ] as Array<{ v: NodeStatus; l: string }>).map((s) => (
                  <button key={s.v} type="button" className={`filter-chip${filterStatus.includes(s.v) ? ' active' : ''}`} onClick={() => setFilterStatus((prev) => toggleFilterArr(prev, s.v))}>
                    {s.l}
                  </button>
                ))}
              </div>
            </div>
            <div className="target-filter-row mt-8">
              <input className="input input-sm" style={{ maxWidth: 180 }} value={filterTag} onChange={(e) => setFilterTag(e.target.value)} placeholder="按标签关键词过滤…" />
              <input className="input input-sm flex-1" value={listQuery} onChange={(e) => setListQuery(e.target.value)} placeholder="搜索节点名 / endpoint / clientId…" />
            </div>
          </div>

          <div className="target-list-box">
            <div className="target-list-head">
              <label className="flex items-center gap-8 text-xs cursor-pointer">
                <input ref={allSelectRef} type="checkbox" checked={matchedAllSelected} onChange={(e) => toggleMatchAllCheckbox(e.target.checked)} />
                <span>全选当前匹配项（{matchedNodes.length}）</span>
              </label>
              <span className="text-xs text-muted">仅勾选节点会作为 targetIds 提交</span>
            </div>
            <div className="target-list-scroll">
              {matchedNodes.length === 0 ? (
                <div className="text-center text-sm text-muted py-16">没有符合筛选条件的节点</div>
              ) : (
                matchedNodes.map((n) => (
                  <label key={n.id} className={`target-node-row${selectedSet.has(n.id) ? ' checked' : ''}`}>
                    <input type="checkbox" checked={selectedSet.has(n.id)} onChange={(e) => toggleSelected(n.id, e.target.checked)} />
                    <Badge variant={n.kind === 'frps' ? 'blue' : 'amber'} mono>{n.kind}</Badge>
                    <span className="target-node-name">{n.name}</span>
                    <span className="target-node-cluster text-xs text-muted">{n.clusterName}</span>
                    <StatusBadge status={n.status} />
                  </label>
                ))
              )}
            </div>
          </div>
        </div>

        {/* Step 2 */}
        <div className="panel-card step-card">
          <div className="step-head">
            <span className="step-num mono">02</span>
            <div>
              <div className="step-title">配置动作参数</div>
              <div className="step-sub">{meta.label} · 严格按后端契约 params 字段组装</div>
            </div>
          </div>

          {validationError && (
            <div className="inline-alert inline-alert-warning mb-12 flex items-center gap-8">
              <AlertTriangle size={14} /> {validationError}
            </div>
          )}

          <div className={compact ? '' : 'params-split-grid'}>
            <div className="params-form-col">
              {action === 'proxy.create' && (
                <>
                  <TabsBar mode={params.mode === 'json' ? 'json' : 'form'} onChange={(m) => setP('mode', m)} />
                  {params.mode !== 'json' ? (
                    <>
                      <Field label="名称模板 nameTemplate" required hint="提示：名称会清洗为 [A-Za-z0-9_-]，中文会被去除，建议包含英文/clientId/序号；留空回退 proxy-<index>">
                        <input ref={nameInputRef} className="input font-mono" value={String(params.nameTemplate || '')} onChange={(e) => setP('nameTemplate', e.target.value)} />
                      </Field>
                      <div className="flex flex-wrap items-center gap-6 mt-6 mb-12">
                        <span className="text-xs text-muted">插入占位符：</span>
                        {NAME_PLACEHOLDERS.map((ph) => (
                          <button key={ph} type="button" className="placeholder-chip mono" onClick={() => insertIntoNameTemplate(ph)}>{ph}</button>
                        ))}
                        <span className="text-xs text-muted">index 从 1 起，index0 从 0 起</span>
                      </div>
                      <div className="grid-3">
                        <Field label="代理类型 type">
                          <select
                            className="select font-mono"
                            value={String(params.type || 'tcp')}
                            onChange={(e) => {
                              const t = e.target.value;
                              setParams((prev) => ({
                                ...prev,
                                type: t,
                                ...(t === 'stcp' || t === 'sudp' || t === 'xtcp'
                                  ? { nameTemplate: prev.type === 'stcp' || prev.type === 'sudp' || prev.type === 'xtcp' ? prev.nameTemplate : `{{nodeName}}-${t}-{{index}}`, localPort: prev.type === 'tcp' && prev.localPort === 22 ? 22 : prev.localPort }
                                  : {}),
                              }));
                            }}
                          >
                            <option value="tcp">tcp</option>
                            <option value="udp">udp</option>
                            <option value="http">http</option>
                            <option value="https">https</option>
                            <option value="tcpmux">tcpmux</option>
                            <option value="stcp">stcp（加密 TCP）</option>
                            <option value="sudp">sudp（加密 UDP）</option>
                            <option value="xtcp">xtcp（P2P 打洞）</option>
                          </select>
                        </Field>
                        <Field label="本地地址 localIP">
                          <input className="input font-mono" value={String(params.localIP || '')} onChange={(e) => setP('localIP', e.target.value)} />
                        </Field>
                        <Field label="本地端口 localPort">
                          <input type="number" className="input font-mono" value={Number(params.localPort ?? 22)} onChange={(e) => setP('localPort', e.target.value === '' ? '' : Number(e.target.value))} />
                        </Field>
                      </div>
                      {(params.type === 'tcp' || params.type === 'udp') && (
                        <div className="grid-2 mt-10">
                          <Field label="起始远端端口 remotePort">
                            <input type="number" className="input font-mono" value={Number(params.remotePort ?? 20000)} onChange={(e) => setP('remotePort', e.target.value === '' ? '' : Number(e.target.value))} />
                          </Field>
                          <Field label="端口步长 portStep" hint="第 i 台 = 起始端口 + (i-1) × 步长（按目标顺序递增）">
                            <input type="number" min={1} className="input font-mono" value={Number(params.portStep ?? 1)} onChange={(e) => setP('portStep', e.target.value === '' ? '' : Number(e.target.value))} />
                          </Field>
                        </div>
                      )}
                      {(params.type === 'http' || params.type === 'https' || params.type === 'tcpmux') && (
                        <div className="grid-2 mt-10">
                          <Field label="绑定域名 customDomains" hint="多个域名逗号分隔；与 subdomain 至少填一项">
                            <input className="input font-mono" value={String(params.customDomains || '')} onChange={(e) => setP('customDomains', e.target.value)} placeholder="a.example.com, b.example.com" />
                          </Field>
                          <Field label="子域名 subdomain（可选）" hint="与 customDomains 至少填一项">
                            <input className="input font-mono" value={String(params.subdomain || '')} onChange={(e) => setP('subdomain', e.target.value)} placeholder="store-01" />
                          </Field>
                        </div>
                      )}
                      {(params.type === 'stcp' || params.type === 'sudp' || params.type === 'xtcp') && (
                        <div className="mt-10">
                          <div className="grid-2">
                            <Field label="预共享密钥 secretKey（可选）" hint="留空时服务端为每台目标自动生成随机密钥（可在预检参数中查看）">
                              <input className="input font-mono" value={String(params.secretKey || '')} onChange={(e) => setP('secretKey', e.target.value)} placeholder="留空自动生成；或填固定密钥" />
                            </Field>
                            <Field label="允许访问用户 allowUsers（可选）" hint="逗号分隔，留空不限制">
                              <input className="input font-mono" value={String(params.allowUsers || '')} onChange={(e) => setP('allowUsers', e.target.value)} placeholder="alice, bob" />
                            </Field>
                          </div>
                          <div className="inline-alert inline-alert-info mt-8 text-xs">
                            {String(params.type).toUpperCase()} 不占用 frps 公网端口，下发后需在访问端 frpc 配置对应协议的 <strong>Visitor</strong> 才能连接（可使用左侧「批量下发 Store Visitor」或批量「合并下发 TOML 片段」）。
                          </div>
                        </div>
                      )}
                    </>
                  ) : (
                    <div>
                      <div className="flex flex-wrap items-center gap-6 mb-8">
                        <span className="text-xs text-muted">模板示例：</span>
                        <button type="button" className="btn btn-outline btn-xs" onClick={() => setP('templateJson', '{"name":"{{nodeName}}-tcp-{{index}}","type":"tcp","tcp":{"localIP":"127.0.0.1","localPort":22,"remotePort":21000}}')}>TCP</button>
                        <button type="button" className="btn btn-outline btn-xs" onClick={() => setP('templateJson', '{"name":"{{nodeName}}-stcp-{{index}}","type":"stcp","stcp":{"localIP":"127.0.0.1","localPort":22,"secretKey":"sk-batch-secret","allowUsers":["ops"]}}')}>STCP 加密代理</button>
                        <button type="button" className="btn btn-outline btn-xs" onClick={() => setP('templateJson', '{"name":"{{nodeName}}-xtcp-{{index}}","type":"xtcp","xtcp":{"localIP":"127.0.0.1","localPort":3389,"secretKey":"sk-xtcp-secret"}}')}>XTCP 打洞代理</button>
                      </div>
                      <Field label="JSON 代理模板 templateJson" required hint="字符串值支持全部四种占位符替换；模板模式远端端口固定为 JSON 中指定值，不叠加 portStep">
                        <CodeTextarea value={String(params.templateJson || '')} onChange={(v) => setP('templateJson', v)} height={190} />
                      </Field>
                    </div>
                  )}

                  <div className="mt-12">
                    <div className="field-label flex items-center gap-6"><Sparkles size={13} className="text-teal" /> 实时生成预览（前 2 台目标）</div>
                    <div className="proxy-preview-pair">
                      {previewLines.map((pl, idx) => (
                        <div key={idx} className={`proxy-preview-card${pl.ok ? '' : ' error'}`}>
                          <div className="proxy-preview-label mono">{pl.label}</div>
                          <pre className="proxy-preview-pre mono">{pl.text}</pre>
                        </div>
                      ))}
                    </div>
                  </div>
                </>
              )}

              {action === 'proxy.update' && (
                <>
                  <div className="grid-2">
                    <Field label="精确名称 names（逗号分隔）" hint="填写后将优先于前缀匹配">
                      <input className="input font-mono" value={String(params.names || '')} onChange={(e) => setP('names', e.target.value)} placeholder="ssh-01, web-02" />
                    </Field>
                    <Field label="名称前缀 namePrefix">
                      <input className="input font-mono" value={String(params.namePrefix || '')} onChange={(e) => setP('namePrefix', e.target.value)} placeholder="edge-" />
                    </Field>
                  </div>
                  <div className="field-label mt-10">要修改的字段（至少填写一项）</div>
                  <div className="grid-2 mt-6">
                    <Field label="新远端端口 remotePort（可选）">
                      <input type="number" className="input font-mono" value={params.remotePort === undefined ? '' : String(params.remotePort)} onChange={(e) => setP('remotePort', e.target.value === '' ? '' : Number(e.target.value))} placeholder="留空不改" />
                    </Field>
                    <Field label="端口步长 portStep" hint="提供 remotePort 时按每台目标内匹配序号递增">
                      <input type="number" min={1} className="input font-mono" value={Number(params.portStep ?? 1)} onChange={(e) => setP('portStep', e.target.value === '' ? '' : Number(e.target.value))} />
                    </Field>
                    <Field label="新本地地址 localIP（可选）">
                      <input className="input font-mono" value={String(params.localIP || '')} onChange={(e) => setP('localIP', e.target.value)} placeholder="留空不改" />
                    </Field>
                    <Field label="新本地端口 localPort（可选）">
                      <input type="number" className="input font-mono" value={params.localPort === undefined ? '' : String(params.localPort)} onChange={(e) => setP('localPort', e.target.value === '' ? '' : Number(e.target.value))} placeholder="留空不改" />
                    </Field>
                  </div>
                  <Field label="新绑定域名 customDomains（可选，逗号分隔）" className="mt-10">
                    <input className="input font-mono" value={String(params.customDomains || '')} onChange={(e) => setP('customDomains', e.target.value)} placeholder="new.example.com" />
                  </Field>
                  <div className="grid-2 mt-10">
                    <Field label="新预共享密钥 secretKey（可选，stcp/sudp/xtcp）">
                      <input className="input font-mono" value={String(params.secretKey || '')} onChange={(e) => setP('secretKey', e.target.value)} placeholder="留空不改" />
                    </Field>
                    <Field label="新允许用户 allowUsers（可选，逗号分隔）">
                      <input className="input font-mono" value={String(params.allowUsers || '')} onChange={(e) => setP('allowUsers', e.target.value)} placeholder="留空不改" />
                    </Field>
                  </div>
                </>
              )}

              {action === 'proxy.delete' && (
                <>
                  <div className="inline-alert inline-alert-error mb-12">
                    将删除每台目标 frpc Store 中匹配的动态代理，文件内静态代理不受影响。此操作不可逆，强烈建议先 Dry-run。
                  </div>
                  <div className="grid-2">
                    <Field label="精确代理名称 names（逗号分隔）">
                      <input className="input font-mono" value={String(params.names || '')} onChange={(e) => setP('names', e.target.value)} placeholder="temp-proxy-1, temp-proxy-2" />
                    </Field>
                    <Field label="名称前缀 namePrefix">
                      <input className="input font-mono" value={String(params.namePrefix || '')} onChange={(e) => setP('namePrefix', e.target.value)} placeholder="tmp-" />
                    </Field>
                  </div>
                </>
              )}

              {action === 'visitor.create' && (
                <>
                  <TabsBar mode={params.mode === 'json' ? 'json' : 'form'} onChange={(m) => setP('mode', m)} />
                  {params.mode !== 'json' ? (
                    <>
                      <Field label="Visitor 名称模板 nameTemplate" required hint="用于当前 frpc 本地标识；支持占位符，会清洗为 [A-Za-z0-9_-]">
                        <input ref={nameInputRef} className="input font-mono" value={String(params.nameTemplate || '')} onChange={(e) => setP('nameTemplate', e.target.value)} />
                      </Field>
                      <div className="flex flex-wrap items-center gap-6 mt-6 mb-12">
                        <span className="text-xs text-muted">插入占位符：</span>
                        {NAME_PLACEHOLDERS.map((ph) => (
                          <button key={ph} type="button" className="placeholder-chip mono" onClick={() => insertIntoNameTemplate(ph)}>{ph}</button>
                        ))}
                      </div>
                      <div className="grid-2">
                        <Field label="Visitor 类型 type">
                          <select className="select font-mono" value={String(params.type || 'stcp')} onChange={(e) => setP('type', e.target.value)}>
                            <option value="stcp">stcp（TCP 加密访问）</option>
                            <option value="sudp">sudp（UDP 加密访问）</option>
                            <option value="xtcp">xtcp（P2P 打洞访问）</option>
                          </select>
                        </Field>
                        <Field label="目标代理名 serverName" required hint="对端 stcp/sudp/xtcp 代理名称，支持 {{nodeName}} 等占位符">
                          <input className="input font-mono" value={String(params.serverName || '')} onChange={(e) => setP('serverName', e.target.value)} placeholder="对端加密代理名称" />
                        </Field>
                        <Field label="目标所属用户 serverUser（可选）" hint="若对端代理带 user 前缀可填此项">
                          <input className="input font-mono" value={String(params.serverUser || '')} onChange={(e) => setP('serverUser', e.target.value)} placeholder="留空默认当前用户" />
                        </Field>
                        <Field label="预共享密钥 secretKey" hint="必须与对端代理 secretKey 完全一致；留空则不设置">
                          <input className="input font-mono" value={String(params.secretKey || '')} onChange={(e) => setP('secretKey', e.target.value)} placeholder="目标代理的密钥（支持占位符）" />
                        </Field>
                        <Field label="本地监听地址 bindAddr">
                          <input className="input font-mono" value={String(params.bindAddr || '')} onChange={(e) => setP('bindAddr', e.target.value)} placeholder="127.0.0.1" />
                        </Field>
                        <Field label="本地监听端口 bindPort" required>
                          <input type="number" className="input font-mono" value={Number(params.bindPort ?? 13389)} onChange={(e) => setP('bindPort', e.target.value === '' ? '' : Number(e.target.value))} />
                        </Field>
                        <Field label="监听端口步长 portStep" hint="默认 0（所有机器监听相同端口）；如需按目标递增可设为 1">
                          <input type="number" className="input font-mono" value={Number(params.portStep ?? 0)} onChange={(e) => setP('portStep', e.target.value === '' ? '' : Number(e.target.value))} />
                        </Field>
                        {params.type === 'xtcp' && (
                          <Field label="打洞协议 protocol（xtcp）" hint="quic（默认）或 kcp">
                            <select className="select font-mono" value={String(params.protocol || 'quic')} onChange={(e) => setP('protocol', e.target.value)}>
                              <option value="quic">quic</option>
                              <option value="kcp">kcp</option>
                            </select>
                          </Field>
                        )}
                      </div>
                      {params.type === 'xtcp' && (
                        <div className="mt-10">
                          <Toggle checked={Boolean(params.keepTunnelOpen)} onChange={(v) => setP('keepTunnelOpen', v)} label="保持 P2P 隧道常驻（keepTunnelOpen）" compact />
                        </div>
                      )}
                    </>
                  ) : (
                    <div>
                      <div className="flex flex-wrap items-center gap-6 mb-8">
                        <span className="text-xs text-muted">模板示例：</span>
                        <button type="button" className="btn btn-outline btn-xs" onClick={() => setP('templateJson', '{"name":"{{nodeName}}-visit-stcp-{{index}}","type":"stcp","stcp":{"serverName":"remote-stcp","secretKey":"sk-shared-secret","bindAddr":"127.0.0.1","bindPort":13389}}')}>STCP Visitor</button>
                        <button type="button" className="btn btn-outline btn-xs" onClick={() => setP('templateJson', '{"name":"{{nodeName}}-visit-xtcp-{{index}}","type":"xtcp","xtcp":{"serverName":"remote-xtcp","secretKey":"sk-xtcp-secret","bindAddr":"127.0.0.1","bindPort":13390,"protocol":"quic","keepTunnelOpen":true}}')}>XTCP Visitor</button>
                      </div>
                      <Field label="JSON Visitor 模板 templateJson" required hint="字符串值支持占位符替换，例如 {{nodeName}}、{{index}}">
                        <CodeTextarea value={String(params.templateJson || '')} onChange={(v) => setP('templateJson', v)} height={190} />
                      </Field>
                    </div>
                  )}

                  <div className="mt-12">
                    <div className="field-label flex items-center gap-6"><Sparkles size={13} className="text-teal" /> 实时生成预览（前 2 台目标）</div>
                    <div className="proxy-preview-pair">
                      {previewLines.map((pl, idx) => (
                        <div key={idx} className={`proxy-preview-card${pl.ok ? '' : ' error'}`}>
                          <div className="proxy-preview-label mono">{pl.label}</div>
                          <pre className="proxy-preview-pre mono">{pl.text}</pre>
                        </div>
                      ))}
                    </div>
                  </div>
                </>
              )}

              {action === 'visitor.update' && (
                <>
                  <div className="grid-2">
                    <Field label="精确 Visitor 名称 names（逗号分隔）" hint="填写后与前缀匹配同时生效（满足其一即匹配）">
                      <input className="input font-mono" value={String(params.names || '')} onChange={(e) => setP('names', e.target.value)} placeholder="visit-01, visit-02" />
                    </Field>
                    <Field label="名称前缀 namePrefix">
                      <input className="input font-mono" value={String(params.namePrefix || '')} onChange={(e) => setP('namePrefix', e.target.value)} placeholder="edge-visit" />
                    </Field>
                  </div>
                  <div className="field-label mt-10">要修改的字段（至少填写一项）</div>
                  <div className="grid-2 mt-6">
                    <Field label="新密钥 secretKey（可选）">
                      <input className="input font-mono" value={String(params.secretKey || '')} onChange={(e) => setP('secretKey', e.target.value)} placeholder="留空不改" />
                    </Field>
                    <Field label="新目标代理名 serverName（可选）">
                      <input className="input font-mono" value={String(params.serverName || '')} onChange={(e) => setP('serverName', e.target.value)} placeholder="留空不改" />
                    </Field>
                    <Field label="新目标用户 serverUser（可选）">
                      <input className="input font-mono" value={String(params.serverUser || '')} onChange={(e) => setP('serverUser', e.target.value)} placeholder="留空不改" />
                    </Field>
                    <Field label="新监听地址 bindAddr（可选）">
                      <input className="input font-mono" value={String(params.bindAddr || '')} onChange={(e) => setP('bindAddr', e.target.value)} placeholder="留空不改" />
                    </Field>
                    <Field label="新监听端口 bindPort（可选）">
                      <input type="number" className="input font-mono" value={params.bindPort === undefined ? '' : String(params.bindPort)} onChange={(e) => setP('bindPort', e.target.value === '' ? '' : Number(e.target.value))} placeholder="留空不改" />
                    </Field>
                    <Field label="端口步长 portStep" hint="修改 bindPort 时按目标内匹配序号递增（默认 0）">
                      <input type="number" className="input font-mono" value={Number(params.portStep ?? 0)} onChange={(e) => setP('portStep', e.target.value === '' ? '' : Number(e.target.value))} />
                    </Field>
                    <Field label="打洞协议 protocol（xtcp，可选）">
                      <select className="select font-mono" value={String(params.protocol || '')} onChange={(e) => setP('protocol', e.target.value)}>
                        <option value="">不修改</option>
                        <option value="quic">quic</option>
                        <option value="kcp">kcp</option>
                      </select>
                    </Field>
                    <Field label="隧道常驻 keepTunnelOpen（可选）">
                      <select className="select font-mono" value={String(params.keepTunnelOpen ?? '')} onChange={(e) => setP('keepTunnelOpen', e.target.value)}>
                        <option value="">不修改</option>
                        <option value="true">开启（true）</option>
                        <option value="false">关闭（false）</option>
                      </select>
                    </Field>
                  </div>
                </>
              )}

              {action === 'visitor.delete' && (
                <>
                  <div className="inline-alert inline-alert-error mb-12">
                    将删除每台目标 frpc Store 中匹配的动态 Visitor，配置文件中的静态 [[visitors]] 不受影响（静态 Visitor 可在节点详情页删除或用 config.merge 标记 __delete = true）。此操作不可逆，建议先 Dry-run。
                  </div>
                  <div className="grid-2">
                    <Field label="精确 Visitor 名称 names（逗号分隔）">
                      <input className="input font-mono" value={String(params.names || '')} onChange={(e) => setP('names', e.target.value)} placeholder="visit-01, visit-02" />
                    </Field>
                    <Field label="名称前缀 namePrefix">
                      <input className="input font-mono" value={String(params.namePrefix || '')} onChange={(e) => setP('namePrefix', e.target.value)} placeholder="tmp-visit-" />
                    </Field>
                  </div>
                </>
              )}

              {action === 'config.merge' && (
                <>
                  <div className="flex flex-wrap items-center gap-6 mb-10">
                    <span className="text-xs text-muted">快捷片段：</span>
                    <button type="button" className="btn btn-outline btn-xs" onClick={() => setP('patchToml', '# frpc 连接池优化\n[transport]\npoolCount = 5')}>frpc 连接池</button>
                    <button type="button" className="btn btn-outline btn-xs" onClick={() => setP('patchToml', '# frpc 心跳调优\n[transport]\nheartbeatInterval = 30\nheartbeatTimeout = 90')}>frpc 心跳</button>
                    <button type="button" className="btn btn-outline btn-xs" onClick={() => setP('patchToml', '[store]\npath = "./frpc-store.json"')}>开启 Store</button>
                    <button
                      type="button"
                      className="btn btn-outline btn-xs"
                      onClick={() => setP('patchToml', '# STCP 被访问端代理（字段需平铺）\n[[proxies]]\nname = "secret-ssh"\ntype = "stcp"\nlocalIP = "127.0.0.1"\nlocalPort = 22\nsecretKey = "sk-replace-me"\n')}
                    >
                      STCP 加密代理
                    </button>
                    <button
                      type="button"
                      className="btn btn-outline btn-xs"
                      onClick={() => setP('patchToml', '# Visitor 访问端配置（字段需平铺在 [[visitors]] 下）\n[[visitors]]\nname = "visit-secret-ssh"\ntype = "stcp"\nserverName = "secret-ssh"\nsecretKey = "sk-replace-me"\nbindAddr = "127.0.0.1"\nbindPort = 13389\n')}
                    >
                      STCP Visitor 访问端
                    </button>
                    <button
                      type="button"
                      className="btn btn-outline btn-xs"
                      onClick={() => setP('patchToml', '# XTCP P2P 打洞 Visitor 示例\n[[visitors]]\nname = "visit-xtcp-rdp"\ntype = "xtcp"\nserverName = "remote-xtcp-rdp"\nsecretKey = "sk-xtcp-secret"\nbindAddr = "127.0.0.1"\nbindPort = 13390\nprotocol = "quic"\nkeepTunnelOpen = true\n')}
                    >
                      XTCP Visitor
                    </button>
                  </div>
                  <CodeTextarea value={String(params.patchToml || '')} onChange={(v) => setP('patchToml', v)} height={230} />
                  <div className="mt-10">
                    <Toggle
                      checked={params.mergeListByName !== false}
                      onChange={(v) => setP('mergeListByName', v)}
                      label="按名称合并 proxies / visitors（mergeListByName）"
                      description="开启时同名条目仅合并修改项，其余原有代理与 Visitor 完整保留；新名称自动追加；在条目内写 __delete = true 可按名删除。关闭则按原逻辑整组覆盖数组。"
                      compact
                    />
                  </div>
                  <div className="field-hint mt-6">
                    注意：TOML 的 <code className="mono">[[proxies]]</code> 与 <code className="mono">[[visitors]]</code> 字段必须平铺（不要嵌套 stcp/xtcp 子表）。Store 配置写入后通常需重启 frpc 进程生效。
                  </div>
                  <div className="mt-10">
                    <Toggle checked={params.reload !== false} onChange={(v) => setP('reload', v)} label="写入后热加载（reload）" description="frpc 写入后自动调用 /api/reload；frps 仍需 SSH 重启生效" />
                  </div>
                </>
              )}

              {action === 'config.replace' && (
                <>
                  <div className="inline-alert inline-alert-error mb-12">
                    整份覆盖前服务端会自动备份原配置，可在「节点详情 → 配置文件 → 历史备份」中回滚。
                  </div>
                  <CodeTextarea value={String(params.content || '')} onChange={(v) => setP('content', v)} height={220} placeholder={'serverAddr = "frps.example.com"\nserverPort = 7000\n...'} />
                  <div className="grid-2 mt-10">
                    <Toggle checked={Boolean(params.reload)} onChange={(v) => setP('reload', v)} label="写入后 reload" />
                    <Toggle checked={Boolean(params.restart)} onChange={(v) => setP('restart', v)} label="写入后重启服务（SSH）" />
                  </div>
                </>
              )}

              {action === 'frpc.reload' && (
                <div className="sub-panel">
                  <Toggle checked={Boolean(params.strictConfig)} onChange={(v) => setP('strictConfig', v)} label="strictConfig 严格配置模式" description="开启后若新配置与旧配置不兼容则返回错误而不应用，避免半更新状态" />
                </div>
              )}

              {action === 'service.restart' && (
                <div className="sub-panel">
                  <Toggle checked={Boolean(params.useSudo)} onChange={(v) => setP('useSudo', v)} label="使用 sudo -n 执行" description="远端非 root 用户通过 SSH 执行 sudo -n systemctl restart <serviceName>" />
                  <div className="field-hint mt-8">目标节点需已开启 SSH 托管，否则预检将跳过对应节点。</div>
                </div>
              )}

              {action === 'frp.upgrade' && (
                <>
                  <div className="inline-alert inline-alert-info mb-12">
                    仅对已在面板<strong>纳管且开启 SSH 托管</strong>的 frps / frpc 节点生效；未纳管客户端或未开启 SSH 的节点无法处理，预检会自动跳过。
                  </div>
                  <div className="grid-2">
                    <Field label="目标版本号 version" required hint="如 0.61.0（可带 v 前缀，自动去除）；不支持 latest">
                      <input
                        className="input font-mono"
                        value={String(params.version || '')}
                        onChange={(e) => setP('version', e.target.value)}
                        placeholder="0.61.0"
                      />
                    </Field>
                    <Field label="二进制路径 binaryPath（可选）" hint="留空自动探测 systemd ExecStart 与常见 PATH；如 /usr/local/bin/frpc">
                      <input
                        className="input font-mono"
                        value={String(params.binaryPath || '')}
                        onChange={(e) => setP('binaryPath', e.target.value)}
                        placeholder="留空自动探测"
                      />
                    </Field>
                  </div>
                  <Field
                    label="升级包下载地址模板 downloadBaseUrl"
                    hint="支持 {{version}} / {{arch}} / {{kind}} / {{asset}} 占位符；默认 GitHub 官方发布地址，国内可按需替换为镜像前缀"
                    className="mt-10"
                  >
                    <input
                      className="input font-mono"
                      value={String(params.downloadBaseUrl || '')}
                      onChange={(e) => setP('downloadBaseUrl', e.target.value)}
                      placeholder="https://github.com/fatedier/frp/releases/download/v{{version}}"
                    />
                  </Field>
                  <div className="flex flex-wrap items-center gap-6 mt-8">
                    <span className="text-xs text-muted">快捷填充：</span>
                    <button
                      type="button"
                      className="btn btn-outline btn-xs"
                      onClick={() => setP('downloadBaseUrl', 'https://github.com/fatedier/frp/releases/download/v{{version}}')}
                    >
                      GitHub 官方
                    </button>
                    <span className="text-xs text-muted">支持直接写完整 URL 模板（包含 {'{{asset}}'} 时不再自动拼接文件名）</span>
                  </div>
                  <div className="grid-2 mt-12">
                    <div className="pt-20">
                      <Toggle
                        checked={params.restart !== false}
                        onChange={(v) => setP('restart', v)}
                        label="替换后重启 systemd 服务（restart）"
                        description="重启后校验 active；失败或版本不匹配自动回滚旧二进制"
                      />
                    </div>
                    <Field label="sudo 执行方式 useSudo" hint="留空沿用节点 SSH 托管配置">
                      <select className="select font-mono" value={String(params.useSudo ?? '')} onChange={(e) => setP('useSudo', e.target.value)}>
                        <option value="">沿用节点配置</option>
                        <option value="true">sudo -n（需 NOPASSWD）</option>
                        <option value="false">不使用 sudo</option>
                      </select>
                    </Field>
                  </div>
                  <div className="field-hint mt-8">
                    执行流程：SSH 探测系统与 CPU 架构 → 下载 frp_&lt;version&gt;_linux_&lt;arch&gt;.tar.gz → 在目标目录校验新版 --version → 备份为 &lt;binary&gt;.bak-&lt;时间戳&gt; → 原子替换 → 重启并检查服务状态。
                  </div>
                </>
              )}

              {['node.check', 'node.sync', 'frpc.stop', 'frps.clearOffline'].includes(action) && (
                <div className="sub-panel info-desc-panel">
                  <Info size={18} className={meta.risk === 'high' ? 'text-danger' : 'text-teal'} />
                  <div>
                    <div className="font-semibold mb-4">{meta.label}</div>
                    <p className="text-sm text-secondary" style={{ lineHeight: 1.65 }}>{meta.description}</p>
                    {action === 'frpc.stop' && <p className="text-xs text-danger mt-8">执行确认时需输入 STOP 校验（Dry-run 模式除外）。</p>}
                  </div>
                </div>
              )}
            </div>

            {!compact && (
              <div className="payload-preview-col">
                <div className="field-label">实时载荷预览 params</div>
                <pre className="code-preview payload-preview-box mono">{JSON.stringify({ action, params: finalParams }, null, 2)}</pre>
                <div className="field-hint mt-8">提交时将附加 targetIds（{selectedIds.length} 项）与 options 执行策略。</div>
              </div>
            )}
          </div>
        </div>

        {/* Step 3 */}
        <div className="panel-card step-card">
          <div className="step-head">
            <span className="step-num mono">03</span>
            <div>
              <div className="step-title">执行策略与预检</div>
              <div className="step-sub">并发调度、超时控制与远端能力预检</div>
            </div>
            {preflight && (
              <div className="ml-auto">
                {preflightFresh ? <Badge variant="teal">预检已就绪</Badge> : <Badge variant="amber">参数/目标已变更，建议重跑预检</Badge>}
              </div>
            )}
          </div>

          <div className="grid-4 strategy-grid">
            <Field label="并发数 concurrency">
              <input type="number" min={1} max={20} className="input font-mono" value={concurrency} onChange={(e) => setConcurrency(Math.max(1, Math.min(20, Number(e.target.value) || 1)))} />
            </Field>
            <Field label="单步超时 timeoutMs">
              <input type="number" min={1000} step={1000} className="input font-mono" value={timeoutMs} onChange={(e) => setTimeoutMs(Math.max(1000, Number(e.target.value) || 15000))} />
            </Field>
            <Field label="失败重试次数">
              <select className="select font-mono" value={retryCount} onChange={(e) => setRetryCount(Number(e.target.value))}>
                <option value={0}>0（不重试）</option>
                <option value={1}>1 次</option>
                <option value={2}>2 次</option>
              </select>
            </Field>
            <div className="pt-20">
              <Toggle checked={stopOnError} onChange={setStopOnError} label="遇错即停" compact />
            </div>
          </div>

          <div className="dry-run-banner mt-12">
            <Toggle
              checked={dryRun}
              onChange={setDryRun}
              label={<span className="flex items-center gap-6">仅预演 Dry-run（不修改任何远端配置）{dryRun && <Badge variant="blue">DRY-RUN</Badge>}</span>}
              description="开启后所有动作仅计算并返回将要执行的内容，不写入远端"
            />
          </div>

          <Field label="任务名称（可选，默认使用动作名称）" className="mt-12">
            <input className="input" value={jobName} onChange={(e) => setJobName(e.target.value)} placeholder={`如：华东集群 ${meta.label} - 周巡检`} />
          </Field>

          {preflightError && <div className="inline-alert inline-alert-error mt-12">{preflightError}</div>}

          {preflight && (
            <div className={`preflight-box mt-14 ${preflight.eligible === 0 ? 'warn' : 'ok'}`}>
              <div className="preflight-summary-row">
                <div className="flex items-center gap-16 flex-wrap">
                  <span className="flex items-center gap-6 font-semibold">
                    {preflight.eligible > 0 ? <CheckCircle2 size={16} className="text-teal" /> : <AlertTriangle size={16} className="text-amber" />}
                    预检结果：共 {preflight.total} 台
                  </span>
                  <span className="text-teal font-medium">可执行 {preflight.eligible} 台</span>
                  <span className="text-amber font-medium">跳过 {preflight.skipped} 台</span>
                </div>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => setShowPreflightTable((v) => !v)}>
                  {showPreflightTable ? '收起明细' : '展开明细'}
                </button>
              </div>
              {showPreflightTable && (
                <div className="table-wrap mt-10 preflight-table-wrap">
                  <table className="table compact-table">
                    <thead>
                      <tr><th>目标节点</th><th>类型</th><th>预检结论</th><th>原因说明</th><th>解析参数</th></tr>
                    </thead>
                    <tbody>
                      {preflight.items.map((it) => (
                        <React.Fragment key={it.nodeId}>
                          <tr>
                            <td className="font-medium">{it.nodeName}</td>
                            <td><Badge variant={it.kind === 'frps' ? 'blue' : 'amber'} mono>{it.kind}</Badge></td>
                            <td>{it.eligible ? <Badge variant="teal">可执行</Badge> : <Badge variant="amber">跳过</Badge>}</td>
                            <td className={`text-xs ${it.eligible ? 'text-muted' : 'text-amber'}`}>{it.reason || (it.eligible ? '能力匹配，参数有效' : '不满足执行条件')}</td>
                            <td>
                              {it.resolvedParams && Object.keys(it.resolvedParams).length > 0 ? (
                                <button type="button" className="btn btn-outline btn-xs" onClick={() => setExpandedResolved((prev) => ({ ...prev, [it.nodeId]: !prev[it.nodeId] }))}>
                                  {expandedResolved[it.nodeId] ? '收起' : '查看参数'}
                                </button>
                              ) : (
                                <span className="text-xs text-muted">-</span>
                              )}
                            </td>
                          </tr>
                          {expandedResolved[it.nodeId] && it.resolvedParams && (
                            <tr className="resolved-params-row">
                              <td colSpan={5}>
                                <pre className="code-preview compact-pre mono">{JSON.stringify(it.resolvedParams, null, 2)}</pre>
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          <div className="run-bar mt-16">
            <div className="text-xs text-muted">
              {!preflightFresh ? '建议先运行预检（点击执行时会自动先完成预检）' : `目标 ${selectedIds.length} 台 · 预计可执行 ${preflight?.eligible ?? 0} 台`}
            </div>
            <div className="flex items-center gap-10">
              <button type="button" className="btn btn-outline" onClick={() => void runPreflight()} disabled={preflightLoading || !canOperate}>
                {(preflightLoading || preparingPreflight) ? <Spinner size={14} /> : <ShieldCheck size={14} />}
                {preflightLoading ? '预检中…' : '运行预检'}
              </button>
              <button
                type="button"
                className={`btn ${dryRun ? 'btn-blue' : 'btn-primary'} run-primary-btn`}
                disabled={preflightLoading || preparingPreflight || !canOperate || !!validationError || selectedIds.length === 0}
                onClick={() => void handleClickRun()}
              >
                <Play size={14} />
                {dryRun ? '执行预演' : '立即执行'}
              </button>
            </div>
          </div>
        </div>
      </div>

      {confirmOpen && (
        <ConfirmDialog
          title={dryRun ? `开始 Dry-run 预演 · ${meta.label}` : `确认执行批量任务 · ${meta.label}`}
          description={
            <div className="confirm-job-summary">
              <p>即将对 <strong className="mono text-teal">{preflight?.eligible ?? selectedIds.length}</strong> 台可执行节点（共勾选 {selectedIds.length} 台）下发任务。</p>
              <div className="confirm-summary-tags mt-10">
                <Badge variant={risk.variant}>{risk.label}</Badge>
                <Badge variant="outline">并发 {concurrency}</Badge>
                <Badge variant="outline">超时 {timeoutMs}ms</Badge>
                {retryCount > 0 && <Badge variant="outline">重试 {retryCount} 次</Badge>}
                {stopOnError && <Badge variant="amber">遇错即停</Badge>}
                {dryRun && <Badge variant="blue">Dry-run 预演</Badge>}
              </div>
              {meta.risk === 'high' && !dryRun && (
                <p className="text-danger text-xs mt-10">该动作被标记为高风险，可能影响业务隧道连通性或远端进程状态，请确认已完成预检。</p>
              )}
            </div>
          }
          confirmText={dryRun ? '开始预演' : '确认下发执行'}
          danger={!dryRun && meta.risk === 'high'}
          requireText={confirmRequireText}
          loading={creatingJob}
          onClose={() => setConfirmOpen(false)}
          onConfirm={createJob}
        />
      )}
    </div>
  );
}

function TabsBar({ mode, onChange }: { mode: 'form' | 'json'; onChange: (m: 'form' | 'json') => void }) {
  return (
    <div className="mini-tabs mb-12">
      <button type="button" className={mode === 'form' ? 'active' : ''} onClick={() => onChange('form')}>表单构建</button>
      <button type="button" className={mode === 'json' ? 'active' : ''} onClick={() => onChange('json')}>JSON 模板</button>
    </div>
  );
}

export { BatchLaunchPanel as BatchLauncher };
