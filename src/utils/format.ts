export function formatBytes(bytes?: number | null): string {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let v = n;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  if (u === 0) return `${Math.round(v)} ${units[u]}`;
  const digits = v < 10 ? 2 : v < 100 ? 1 : 0;
  return `${v.toFixed(digits)} ${units[u]}`;
}

export function formatBps(bps?: number | null): string {
  return `${formatBytes(bps)}/s`;
}

export function formatNumber(n?: number | null): string {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0';
  return Math.round(v).toLocaleString('en-US');
}

export function timeAgo(iso?: string | null): string {
  if (!iso) return '从未在线';
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return '-';
  const diff = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (diff < 10) return '刚刚';
  if (diff < 60) return `${diff} 秒前`;
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)} 天前`;
  return formatTime(iso);
}

const pad2 = (n: number) => String(n).padStart(2, '0');

export function formatClock(input?: string | number | Date | null): string {
  if (input === null || input === undefined || input === '') return '--:--:--';
  const d = input instanceof Date ? input : new Date(input);
  if (!Number.isFinite(d.getTime())) return '--:--:--';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function formatTime(iso?: string | null): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '-';
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return formatClock(d);
  const y = d.getFullYear() !== now.getFullYear() ? `${d.getFullYear()}-` : '';
  return `${y}${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${formatClock(d)}`;
}

export function formatChartTime(ts: string, hours: number): string {
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return ts;
  if (hours <= 1) return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  if (hours <= 24) return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:00`;
}

export function duration(ms?: number | null): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '-';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(2)}s`;
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  return `${m}m ${s}s`;
}

export function errMsg(err: unknown, fallback = '操作失败，请稍后重试'): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  return fallback;
}

export function roleLabel(role?: string): string {
  if (role === 'admin') return '管理员';
  if (role === 'operator') return '运维';
  if (role === 'viewer') return '只读';
  return role || '-';
}

export function envLabel(env?: string): string {
  if (env === 'production') return '生产';
  if (env === 'staging') return '预发';
  if (env === 'edge') return '边缘';
  return env || '默认';
}

export function statusLabel(s?: string): string {
  switch (s) {
    case 'online':
      return '在线';
    case 'offline':
      return '离线';
    case 'degraded':
      return '降级';
    default:
      return '未知';
  }
}

export function jobStatusMeta(status: string): { label: string; variant: 'teal' | 'amber' | 'red' | 'blue' | 'neutral' | 'outline' } {
  switch (status) {
    case 'completed':
      return { label: '已完成', variant: 'teal' };
    case 'dry_run':
      return { label: '预演完成', variant: 'blue' };
    case 'partial':
      return { label: '部分成功', variant: 'amber' };
    case 'failed':
      return { label: '失败', variant: 'red' };
    case 'running':
      return { label: '执行中', variant: 'blue' };
    case 'queued':
      return { label: '排队中', variant: 'neutral' };
    case 'cancelled':
      return { label: '已取消', variant: 'outline' };
    default:
      return { label: status, variant: 'neutral' };
  }
}

export function itemStatusMeta(status: string): { label: string; variant: 'teal' | 'amber' | 'red' | 'blue' | 'neutral' | 'outline' } {
  switch (status) {
    case 'success':
      return { label: '成功', variant: 'teal' };
    case 'failed':
      return { label: '失败', variant: 'red' };
    case 'skipped':
      return { label: '跳过', variant: 'neutral' };
    case 'running':
      return { label: '运行中', variant: 'blue' };
    case 'pending':
      return { label: '待执行', variant: 'outline' };
    case 'cancelled':
      return { label: '已取消', variant: 'outline' };
    default:
      return { label: status, variant: 'neutral' };
  }
}

const ACTION_LABELS: Record<string, string> = {
  'node.check': '节点巡检',
  'node.sync': '状态同步',
  'frpc.reload': 'frpc 热加载',
  'frpc.stop': '停止 frpc',
  'proxy.create': '批量创建代理',
  'proxy.update': '批量更新代理',
  'proxy.delete': '批量删除代理',
  'config.merge': '合并配置片段',
  'config.replace': '覆盖完整配置',
  'service.restart': '重启 frp 服务',
  'frp.upgrade': '批量升级 frp 版本',
  'frps.clearOffline': '清理离线代理',
};

export function actionLabel(action?: string): string {
  if (!action) return '-';
  if (ACTION_LABELS[action]) return ACTION_LABELS[action];
  const map: Record<string, string> = {
    'auth.login': '登录控制台',
    'auth.logout': '退出登录',
    'auth.password': '修改密码',
    'node.create': '接入节点',
    'node.update': '编辑节点',
    'node.delete': '删除节点',
    'node.import': '批量导入节点',
    'node.probe': '节点探测',
    'node.config': '写入配置',
    'node.config.restore': '回滚配置',
    'node.store.create': '新增 Store 代理',
    'node.store.update': '编辑 Store 代理',
    'node.store.delete': '删除 Store 代理',
    'batch.create': '创建批量任务',
    'batch.cancel': '取消批量任务',
    'batch.retry': '重试批量任务',
    'cluster.create': '创建集群',
    'alert.ack': '确认告警',
    'settings.update': '更新系统设置',
  };
  return map[action] || action;
}

export function downloadBlob(filename: string, content: BlobPart, mime = 'text/plain;charset=utf-8'): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function toCsv(rows: Array<Record<string, unknown>>): string {
  if (!rows.length) return '';
  const headers = Array.from(
    rows.reduce<Set<string>>((acc, r) => {
      Object.keys(r).forEach((k) => acc.add(k));
      return acc;
    }, new Set<string>()),
  );
  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return '﻿' + [headers.join(','), ...rows.map((r) => headers.map((h) => esc(r[h])).join(','))].join('\r\n');
}

export function formatTimestampSec(ts?: number): string {
  if (!ts || ts <= 0) return '-';
  return formatTime(new Date(ts > 1e12 ? ts : ts * 1000).toISOString());
}

export function dateStamp(): string {
  const d = new Date();
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
}
