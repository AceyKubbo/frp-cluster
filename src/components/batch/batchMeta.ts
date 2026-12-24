import type { LucideIcon } from 'lucide-react';
import {
  Activity,
  RefreshCw,
  RotateCcw,
  Square,
  Plus,
  Pencil,
  Trash2,
  FileCode2,
  GitBranch,
  Power,
  Boxes,
  KeyRound,
} from 'lucide-react';
import type { BatchAction, BatchActionMeta } from '../../../shared/types';

export const BATCH_ACTION_ORDER: BatchAction[] = [
  'node.check',
  'node.sync',
  'frpc.reload',
  'proxy.create',
  'proxy.update',
  'proxy.delete',
  'visitor.create',
  'visitor.update',
  'visitor.delete',
  'config.merge',
  'config.replace',
  'service.restart',
  'frpc.stop',
  'frps.clearOffline',
];

export const ACTION_ICONS: Record<BatchAction, LucideIcon> = {
  'node.check': Activity,
  'node.sync': RefreshCw,
  'frpc.reload': RotateCcw,
  'frpc.stop': Square,
  'proxy.create': Plus,
  'proxy.update': Pencil,
  'proxy.delete': Trash2,
  'visitor.create': KeyRound,
  'visitor.update': Pencil,
  'visitor.delete': Trash2,
  'config.merge': GitBranch,
  'config.replace': FileCode2,
  'service.restart': Power,
  'frps.clearOffline': Boxes,
};

export const ACTION_FALLBACK: Record<BatchAction, Omit<BatchActionMeta, 'action'>> = {
  'node.check': {
    label: '节点巡检',
    group: '状态巡检',
    description: '立即探测目标节点的原生 API 连通性与延迟，采集最新运行指标并更新缓存状态。',
    kinds: ['frps', 'frpc'],
    risk: 'low',
    defaultParams: {},
  },
  'node.sync': {
    label: '状态同步',
    group: '状态巡检',
    description: '立即同步目标节点的隧道、客户端与实时流量数据，刷新控制面拓扑与总览视图。',
    kinds: ['frps', 'frpc'],
    risk: 'low',
    defaultParams: {},
  },
  'frpc.reload': {
    label: 'frpc 热加载',
    group: '配置运维',
    description: '调用 frpc /api/reload 热加载磁盘配置，仅对配置发生变化的隧道进行平滑重建。',
    kinds: ['frpc'],
    risk: 'medium',
    defaultParams: { strictConfig: false },
  },
  'frpc.stop': {
    label: '停止 frpc',
    group: '高危运维',
    description: '停止目标 frpc 客户端进程，所有经其转发的内网隧道将立即中断，需人工或 SSH 重新拉起。',
    kinds: ['frpc'],
    risk: 'high',
    defaultParams: {},
  },
  'proxy.create': {
    label: '批量创建代理',
    group: 'Store 编排',
    description: '在目标 frpc 的 Store 中批量新增动态隧道代理，支持按目标序号递增远端端口与命名模板。',
    kinds: ['frpc'],
    risk: 'medium',
    defaultParams: {
      mode: 'form',
      nameTemplate: 'edge-{{nodeName}}-ssh',
      type: 'tcp',
      localIP: '127.0.0.1',
      localPort: 22,
      remotePort: 20000,
      portStep: 1,
    },
  },
  'proxy.update': {
    label: '批量更新代理',
    group: 'Store 编排',
    description: '按精确名称或前缀匹配目标 frpc Store 中的代理，合并修改远端端口、本地地址或域名。',
    kinds: ['frpc'],
    risk: 'medium',
    defaultParams: { portStep: 1 },
  },
  'proxy.delete': {
    label: '批量删除代理',
    group: 'Store 编排',
    description: '删除目标 frpc Store 中匹配的动态代理（不删除配置文件中的静态代理），删除前请仔细预检。',
    kinds: ['frpc'],
    risk: 'high',
    defaultParams: {},
  },
  'visitor.create': {
    label: '批量创建 Visitor',
    group: 'Visitor 编排',
    description: '在目标 frpc Store 中批量新增 stcp / sudp / xtcp 访问端 Visitor，支持 serverName 占位模板与监听端口步长。',
    kinds: ['frpc'],
    risk: 'medium',
    defaultParams: { mode: 'form', type: 'stcp', bindAddr: '127.0.0.1', bindPort: 13389, portStep: 0, protocol: 'quic' },
  },
  'visitor.update': {
    label: '批量更新 Visitor',
    group: 'Visitor 编排',
    description: '按名称或前缀匹配目标 frpc Store 中的 Visitor，合并修改 secretKey、serverName、监听端口等字段。',
    kinds: ['frpc'],
    risk: 'medium',
    defaultParams: { portStep: 0 },
  },
  'visitor.delete': {
    label: '批量删除 Visitor',
    group: 'Visitor 编排',
    description: '删除目标 frpc Store 中匹配的动态 Visitor（不删除配置文件中的静态 [[visitors]]）。',
    kinds: ['frpc'],
    risk: 'high',
    defaultParams: {},
  },
  'config.merge': {
    label: '合并配置片段',
    group: '配置运维',
    description: '将 TOML 片段深合并到目标节点现有配置（proxies/visitors 默认按 name 合并），写入前自动备份。',
    kinds: ['frps', 'frpc'],
    risk: 'medium',
    defaultParams: { patchToml: '[transport]\npoolCount = 5', reload: true },
  },
  'config.replace': {
    label: '覆盖完整配置',
    group: '配置运维',
    description: '用提交的完整 TOML 文本整份替换节点配置。服务端写入前会自动生成回滚备份。',
    kinds: ['frps', 'frpc'],
    risk: 'high',
    defaultParams: { content: '', reload: true, restart: false },
  },
  'service.restart': {
    label: '重启 frp 服务',
    group: '主机托管',
    description: '通过 SSH 在目标主机执行 systemctl restart <serviceName> 重启服务，需节点已开启 SSH 托管。',
    kinds: ['frps', 'frpc'],
    risk: 'high',
    defaultParams: { useSudo: false },
  },
  'frps.clearOffline': {
    label: '清理离线代理',
    group: '维护清理',
    description: '调用 frps 管理接口清理离线状态的代理统计记录，不会断开任何在线隧道。',
    kinds: ['frps'],
    risk: 'low',
    defaultParams: {},
  },
};

export const DEFAULT_BATCH_METAS: BatchActionMeta[] = BATCH_ACTION_ORDER.map((action) => ({
  action,
  ...ACTION_FALLBACK[action],
}));

export function riskBadge(risk: 'low' | 'medium' | 'high'): { label: string; variant: 'teal' | 'amber' | 'red' } {
  if (risk === 'high') return { label: '高风险', variant: 'red' };
  if (risk === 'medium') return { label: '中风险', variant: 'amber' };
  return { label: '低风险', variant: 'teal' };
}
