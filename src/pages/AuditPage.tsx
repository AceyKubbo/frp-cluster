import React, { useCallback, useEffect, useState } from 'react';
import { History, RefreshCw, Download, Search, RotateCcw, ChevronLeft, ChevronRight } from 'lucide-react';
import type { AuditLogDto } from '../../shared/types';
import { get } from '../api/client';
import { Badge, StatusDot, EmptyState, SkeletonRows } from '../components/ui';
import { useToast } from '../context/AppContext';
import { errMsg, formatTime, downloadBlob, toCsv, actionLabel } from '../utils/format';

const COMMON_AUDIT_ACTIONS = [
  'auth.login',
  'node.create',
  'node.update',
  'node.delete',
  'node.import',
  'node.probe',
  'node.config',
  'node.store.create',
  'node.store.update',
  'node.store.delete',
  'batch.create',
  'batch.cancel',
  'batch.retry',
  'alert.ack',
  'settings.update',
];

const PAGE_SIZE = 30;

export function AuditPage() {
  const toast = useToast();
  const [draftStatus, setDraftStatus] = useState('');
  const [draftAction, setDraftAction] = useState('');
  const [draftQ, setDraftQ] = useState('');

  const [applied, setApplied] = useState({ status: '', action: '', q: '' });
  const [offset, setOffset] = useState(0);
  const [items, setItems] = useState<AuditLogDto[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [exporting, setExporting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await get<{ items: AuditLogDto[]; total: number }>('/audit', {
        limit: PAGE_SIZE,
        offset,
        status: applied.status,
        action: applied.action,
        q: applied.q,
      });
      setItems(Array.isArray(res.items) ? res.items : []);
      setTotal(Number(res.total) || 0);
      setError('');
    } catch (err) {
      setError(errMsg(err, '加载审计日志失败'));
      toast.error('审计日志加载失败', errMsg(err));
    } finally {
      setLoading(false);
    }
  }, [offset, applied, toast]);

  useEffect(() => {
    void load();
  }, [load]);

  const applySearch = () => {
    setOffset(0);
    setApplied({ status: draftStatus, action: draftAction.trim(), q: draftQ.trim() });
  };

  const resetFilters = () => {
    setDraftStatus('');
    setDraftAction('');
    setDraftQ('');
    setOffset(0);
    setApplied({ status: '', action: '', q: '' });
  };

  const exportAll = async (format: 'csv' | 'json') => {
    setExporting(true);
    try {
      let rows = items;
      try {
        const res = await get<{ items: AuditLogDto[]; total: number }>('/audit', {
          limit: 1000,
          offset: 0,
          status: applied.status,
          action: applied.action,
          q: applied.q,
        });
        if (res.items?.length) rows = res.items;
      } catch {
        // fallback to current page
      }
      if (!rows.length) {
        toast.warning('当前筛选条件下没有可导出的记录');
        return;
      }
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      let saved = false;
      if (format === 'csv') {
        const csvRows = rows.map((r) => ({
          时间: formatTime(r.createdAt),
          用户: r.username,
          动作: r.action,
          对象类型: r.resourceType,
          目标: r.targetName || r.resourceId || '',
          结果: r.status,
          详情: r.detail || '',
          来源IP: r.ip || '',
        }));
        saved = await downloadBlob(`frpcluster-audit-${stamp}.csv`, toCsv(csvRows), 'text/csv;charset=utf-8');
      } else {
        saved = await downloadBlob(`frpcluster-audit-${stamp}.json`, JSON.stringify(rows, null, 2), 'application/json;charset=utf-8');
      }
      if (saved) toast.success('审计日志已导出', `${rows.length} 条记录`);
    } catch (err) {
      toast.error('审计日志导出失败', errMsg(err));
    } finally {
      setExporting(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;

  return (
    <div className="page-stack page-enter">
      <div className="page-header-row">
        <div>
          <div className="eyebrow mono text-teal">AUDIT & COMPLIANCE TRAIL</div>
          <h1 className="page-title">审计日志</h1>
          <p className="page-subtitle">所有配置变更、批量任务与接入操作均留痕可追溯</p>
        </div>
        <div className="flex flex-wrap items-center gap-8">
          <button type="button" className="btn btn-outline" onClick={() => void load()}>
            <RefreshCw size={14} className={loading ? 'spin' : ''} /> 刷新
          </button>
          <button type="button" className="btn btn-outline" onClick={() => void exportAll('csv')} disabled={exporting}>
            <Download size={14} /> 导出 CSV
          </button>
          <button type="button" className="btn btn-outline" onClick={() => void exportAll('json')} disabled={exporting}>
            <Download size={14} /> 导出 JSON
          </button>
        </div>
      </div>

      <div className="panel-card">
        <div className="audit-filter-bar">
          <select
            className="select select-sm"
            style={{ width: 150 }}
            value={draftStatus}
            onChange={(e) => {
              const v = e.target.value;
              setDraftStatus(v);
              setOffset(0);
              setApplied((prev) => ({ ...prev, status: v }));
            }}
          >
            <option value="">全部结果</option>
            <option value="success">成功 success</option>
            <option value="failed">失败 failed</option>
            <option value="info">记录 info</option>
          </select>
          <input
            className="input input-sm"
            list="audit-action-presets"
            value={draftAction}
            onChange={(e) => setDraftAction(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') applySearch(); }}
            placeholder="动作标识，如 node.create / batch.create"
            style={{ width: 270 }}
          />
          <datalist id="audit-action-presets">
            {COMMON_AUDIT_ACTIONS.map((a) => <option key={a} value={a}>{actionLabel(a)}</option>)}
          </datalist>
          <input
            className="input input-sm"
            value={draftQ}
            onChange={(e) => setDraftQ(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') applySearch(); }}
            placeholder="搜索操作人、目标名称或详情关键词…"
            style={{ flex: 1, minWidth: 200, maxWidth: 380 }}
          />
          <button type="button" className="btn btn-primary btn-sm" onClick={applySearch}>
            <Search size={13} /> 查询
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={resetFilters}>
            <RotateCcw size={13} /> 重置
          </button>
          <span className="text-xs text-muted mono ml-auto">共 {total} 条</span>
        </div>

        {error && (
          <div className="inline-alert inline-alert-error m-12 flex items-center justify-between">
            <span>{error}</span>
            <button type="button" className="btn btn-outline btn-xs" onClick={() => void load()}>重试</button>
          </div>
        )}

        {loading ? (
          <div className="p-16"><SkeletonRows rows={10} height={44} /></div>
        ) : items.length === 0 ? (
          <EmptyState icon={<History size={28} />} title="暂无符合条件的审计记录" description="调整筛选条件，或执行一次节点变更后查看。" />
        ) : (
          <div className="table-wrap">
            <table className="table audit-table">
              <thead>
                <tr><th>时间</th><th>操作人</th><th>动作</th><th>对象类型</th><th>目标</th><th>详情</th><th>来源 IP</th><th>结果</th></tr>
              </thead>
              <tbody>
                {items.map((r) => (
                  <tr key={r.id}>
                    <td className="mono text-xs text-secondary" style={{ whiteSpace: 'nowrap' }}>{formatTime(r.createdAt)}</td>
                    <td>
                      <span className="flex items-center gap-6">
                        <span className="audit-user-dot">{r.username.slice(0, 1).toUpperCase()}</span>
                        <span className="font-medium">{r.username}</span>
                      </span>
                    </td>
                    <td><Badge variant="outline" mono>{r.action}</Badge></td>
                    <td><span className="text-xs text-secondary mono">{r.resourceType || '-'}</span></td>
                    <td>
                      <div className="text-sm">{r.targetName || '-'}</div>
                      {r.resourceId && <div className="mono text-xs text-muted audit-id-trunc" title={r.resourceId}>{r.resourceId}</div>}
                    </td>
                    <td className="audit-detail-cell text-xs text-secondary" title={r.detail || ''}>
                      {r.detail || '-'}
                    </td>
                    <td className="mono text-xs text-muted">{r.ip || '-'}</td>
                    <td>
                      <span className={`status-badge status-badge-sm status-badge-${r.status === 'success' ? 'online' : r.status === 'failed' ? 'offline' : 'unknown'}`}>
                        <StatusDot status={r.status === 'success' ? 'online' : r.status === 'failed' ? 'offline' : 'unknown'} size={6} />
                        {r.status === 'success' ? '成功' : r.status === 'failed' ? '失败' : '记录'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="pagination-bar">
          <span className="text-xs text-muted">第 {currentPage} / {totalPages} 页 · 每页 {PAGE_SIZE} 条</span>
          <div className="flex items-center gap-8">
            <button type="button" className="btn btn-outline btn-xs" disabled={offset === 0 || loading} onClick={() => setOffset((o) => Math.max(0, o - PAGE_SIZE))}>
              <ChevronLeft size={13} /> 上一页
            </button>
            <button type="button" className="btn btn-outline btn-xs" disabled={offset + PAGE_SIZE >= total || loading} onClick={() => setOffset((o) => o + PAGE_SIZE)}>
              下一页 <ChevronRight size={13} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
