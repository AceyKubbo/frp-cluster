import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { XCircle, RotateCcw, Download, ChevronDown, ChevronRight, Eye, RefreshCw } from 'lucide-react';
import type { BatchJobDto, BatchJobItemDto } from '../../../shared/types';
import { get, post, subscribeEvents, debounce } from '../../api/client';
import { Drawer, Badge, ProgressBar, StatusDot, Modal, ConfirmDialog, EmptyState, SkeletonRows, Spinner } from '../ui';
import { useToast, useUI } from '../../context/AppContext';
import { errMsg, formatTime, timeAgo, duration, jobStatusMeta, itemStatusMeta, actionLabel, downloadBlob } from '../../utils/format';

const ITEM_FILTERS: Array<{ key: string; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'pending', label: '待执行' },
  { key: 'running', label: '运行中' },
  { key: 'success', label: '成功' },
  { key: 'failed', label: '失败' },
  { key: 'skipped', label: '跳过' },
  { key: 'cancelled', label: '已取消' },
];

export function BatchJobDetailDrawer({
  jobId,
  onClose,
  onOpenJob,
  onChanged,
}: {
  jobId: string;
  onClose: () => void;
  onOpenJob?: (id: string) => void;
  onChanged?: () => void;
}) {
  const [currentId, setCurrentId] = useState(jobId);
  const [job, setJob] = useState<BatchJobDto | null>(null);
  const [items, setItems] = useState<BatchJobItemDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [showParams, setShowParams] = useState(false);
  const [outputItem, setOutputItem] = useState<BatchJobItemDto | null>(null);
  const [confirmType, setConfirmType] = useState<'cancel' | 'retry' | null>(null);
  const [acting, setActing] = useState(false);

  const toast = useToast();
  const { bumpNodesVersion } = useUI();
  const wasActiveRef = useRef(true);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  useEffect(() => {
    setCurrentId(jobId);
  }, [jobId]);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await get<{ job: BatchJobDto; items: BatchJobItemDto[] }>(`/batch/jobs/${encodeURIComponent(currentId)}`);
        setJob(res.job);
        setItems(res.items || []);
        setError('');
        const active = res.job.status === 'queued' || res.job.status === 'running';
        if (wasActiveRef.current && !active) {
          bumpNodesVersion();
          onChangedRef.current?.();
        }
        wasActiveRef.current = active;
      } catch (err) {
        setError(errMsg(err, '获取任务详情失败'));
        if (!silent) toast.error('加载任务详情失败', errMsg(err));
      } finally {
        setLoading(false);
      }
    },
    [currentId, toast, bumpNodesVersion],
  );

  useEffect(() => {
    wasActiveRef.current = true;
    void load(false);
  }, [load]);

  useEffect(() => {
    let timer: number | null = null;
    const tick = () => {
      void load(true).then(() => {
        if (wasActiveRef.current) timer = window.setTimeout(tick, 1200);
      });
    };
    timer = window.setTimeout(tick, 1200);
    const d = debounce(() => void load(true), 800);
    const unsub = subscribeEvents((type) => {
      if (type === 'batch') d();
    });
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      d.cancel();
      unsub();
    };
  }, [load]);

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: items.length };
    for (const it of items) c[it.status] = (c[it.status] || 0) + 1;
    return c;
  }, [items]);

  const filteredItems = useMemo(() => items.filter((it) => filter === 'all' || it.status === filter), [items, filter]);

  const doCancel = async () => {
    if (!job) return;
    setActing(true);
    try {
      const res = await post<{ job: BatchJobDto }>(`/batch/jobs/${encodeURIComponent(job.id)}/cancel`);
      toast.success('取消指令已下发', res.job.id);
      setConfirmType(null);
      await load(true);
      onChangedRef.current?.();
    } catch (err) {
      toast.error('取消任务失败', errMsg(err));
    } finally {
      setActing(false);
    }
  };

  const doRetry = async () => {
    if (!job) return;
    setActing(true);
    try {
      const res = await post<{ job: BatchJobDto }>(`/batch/jobs/${encodeURIComponent(job.id)}/retry`);
      toast.success('已创建失败重试任务', `新任务 ${res.job.id.slice(0, 8)}`);
      setConfirmType(null);
      setCurrentId(res.job.id);
      setLoading(true);
      if (onOpenJob) onOpenJob(res.job.id);
      bumpNodesVersion();
      onChangedRef.current?.();
    } catch (err) {
      toast.error('重试失败项失败', errMsg(err));
    } finally {
      setActing(false);
    }
  };

  const prettyOutput = (item: BatchJobItemDto): string => {
    const raw = item.output || '';
    if (!raw) return '（该执行项未返回额外输出内容）';
    try {
      return JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      return raw;
    }
  };

  const isActive = job?.status === 'queued' || job?.status === 'running';
  const remaining = job ? Math.max(0, job.total - job.completed) : 0;

  return (
    <>
      <Drawer
        title={
          job ? (
            <div className="flex items-center gap-10 flex-wrap">
              <span>{job.name || actionLabel(job.action)}</span>
              <Badge variant={jobStatusMeta(job.status).variant}>{jobStatusMeta(job.status).label}</Badge>
              {job.options?.dryRun && <Badge variant="blue">DRY-RUN</Badge>}
            </div>
          ) : (
            '批量任务详情'
          )
        }
        subtitle={
          job ? (
            <div className="flex items-center gap-12 flex-wrap mt-4 mono text-xs">
              <span>{job.action}</span>
              <span className="text-muted">ID: {job.id}</span>
              <span>创建者 {job.createdBy}</span>
              {job.parentJobId && <span className="text-amber">重试自 {job.parentJobId.slice(0, 8)}</span>}
            </div>
          ) : undefined
        }
        onClose={onClose}
        width={880}
        actions={
          job ? (
            <>
              <button type="button" className="btn btn-outline btn-sm" onClick={() => void load(true)}>
                <RefreshCw size={13} /> 刷新
              </button>
              {isActive && (
                <button type="button" className="btn btn-outline btn-sm text-danger" onClick={() => setConfirmType('cancel')}>
                  <XCircle size={13} /> 取消任务
                </button>
              )}
              {job.failed > 0 && (
                <button type="button" className="btn btn-primary btn-sm" onClick={() => setConfirmType('retry')}>
                  <RotateCcw size={13} /> 重试失败项 ({job.failed})
                </button>
              )}
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                title="导出结果 JSON"
                onClick={() => {
                  void downloadBlob(`frpcluster-job-${job.id.slice(0, 8)}.json`, JSON.stringify({ job, items }, null, 2), 'application/json;charset=utf-8')
                    .then((saved) => { if (saved) toast.success('任务结果已导出'); })
                    .catch((e) => toast.error('导出失败', errMsg(e)));
                }}
              >
                <Download size={14} />
              </button>
            </>
          ) : undefined
        }
      >
        {loading && !job ? (
          <SkeletonRows rows={8} height={56} />
        ) : error && !job ? (
          <EmptyState title="无法加载任务详情" description={error} action={<button type="button" className="btn btn-primary btn-sm" onClick={() => void load()}>重试</button>} />
        ) : job ? (
          <>
            <div className="job-progress-panel">
              <div className="flex items-center justify-between mb-8">
                <span className="text-sm font-semibold">总体执行进度</span>
                <span className="mono font-semibold text-teal" style={{ fontSize: 20 }}>{Math.round(job.progress)}%</span>
              </div>
              <ProgressBar
                value={job.progress}
                height={9}
                status={job.status === 'failed' ? 'red' : job.status === 'partial' ? 'amber' : job.status === 'dry_run' ? 'blue' : 'teal'}
                animated={isActive}
              />
              <div className="flex flex-wrap justify-between text-xs text-muted mt-8 mono">
                <span>创建 {formatTime(job.createdAt)}（{timeAgo(job.createdAt)}）</span>
                {job.finishedAt ? <span>完成 {formatTime(job.finishedAt)}</span> : job.startedAt ? <span>开始 {formatTime(job.startedAt)}</span> : null}
              </div>
            </div>

            <div className="job-count-grid mt-12">
              <div className="jc-box"><div className="jc-num mono">{job.total}</div><div className="jc-label">总数</div></div>
              <div className="jc-box teal"><div className="jc-num mono">{job.succeeded}</div><div className="jc-label">成功</div></div>
              <div className={`jc-box ${job.failed > 0 ? 'red' : ''}`}><div className="jc-num mono">{job.failed}</div><div className="jc-label">失败</div></div>
              <div className={`jc-box ${job.skipped > 0 ? 'amber' : ''}`}><div className="jc-num mono">{job.skipped}</div><div className="jc-label">跳过</div></div>
              <div className={`jc-box ${job.running > 0 ? 'blue' : ''}`}><div className="jc-num mono">{job.running}</div><div className="jc-label">运行中</div></div>
              <div className="jc-box"><div className="jc-num mono">{remaining}</div><div className="jc-label">剩余</div></div>
            </div>

            <div className="flex flex-wrap items-center gap-6 my-14">
              <Badge variant="neutral">并发 {job.options?.concurrency}</Badge>
              <Badge variant="neutral">超时 {job.options?.timeoutMs}ms</Badge>
              {(job.options?.retryCount || 0) > 0 && <Badge variant="outline">重试 {job.options.retryCount} 次</Badge>}
              {job.options?.stopOnError && <Badge variant="amber">遇错即停</Badge>}
              <button type="button" className="btn btn-ghost btn-xs ml-auto" onClick={() => setShowParams((v) => !v)}>
                {showParams ? <ChevronDown size={13} /> : <ChevronRight size={13} />} 提交参数与策略 JSON
              </button>
            </div>
            {showParams && (
              <pre className="code-preview mb-14">{JSON.stringify({ action: job.action, params: job.params, options: job.options }, null, 2)}</pre>
            )}

            <div className="flex flex-wrap items-center gap-6 mb-12">
              {ITEM_FILTERS.map((f) => (
                <button
                  key={f.key}
                  type="button"
                  className={`filter-chip${filter === f.key ? ' active' : ''}`}
                  onClick={() => setFilter(f.key)}
                >
                  {f.label} <span className="mono ml-4">{counts[f.key] || 0}</span>
                </button>
              ))}
            </div>

            {filteredItems.length === 0 ? (
              <EmptyState compact title="该状态下暂无执行项" />
            ) : (
              <div className="table-wrap">
                <table className="table compact-table">
                  <thead>
                    <tr><th>节点</th><th>类型</th><th>状态</th><th>尝试</th><th>耗时</th><th>执行信息</th><th>输出</th></tr>
                  </thead>
                  <tbody>
                    {filteredItems.map((it) => {
                      const m = itemStatusMeta(it.status);
                      return (
                        <tr key={it.id} className={it.status === 'failed' ? 'row-failed' : ''}>
                          <td>
                            <div className="font-medium">{it.nodeName}</div>
                            <div className="mono text-xs text-muted">{it.nodeId.slice(0, 12)}</div>
                          </td>
                          <td><Badge variant={it.kind === 'frps' ? 'blue' : 'amber'} mono>{it.kind}</Badge></td>
                          <td>
                            <span className={`status-badge status-badge-sm status-badge-${it.status === 'success' ? 'online' : it.status === 'running' ? 'online' : it.status === 'failed' ? 'offline' : it.status === 'pending' ? 'unknown' : 'degraded'}`}>
                              <StatusDot status={it.status === 'failed' ? 'offline' : it.status === 'running' ? 'online' : it.status === 'pending' ? 'unknown' : it.status === 'success' ? 'online' : 'degraded'} size={6} />
                              {m.label}
                            </span>
                          </td>
                          <td className="mono">{it.attempt}</td>
                          <td className="mono text-xs">{duration(it.durationMs)}</td>
                          <td className={it.status === 'failed' ? 'text-danger' : 'text-secondary'} style={{ maxWidth: 260 }}>
                            <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={it.message || ''}>{it.message || '-'}</div>
                          </td>
                          <td>
                            <button type="button" className="btn btn-ghost btn-xs" onClick={() => setOutputItem(it)}>
                              <Eye size={12} /> 查看
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </>
        ) : null}
      </Drawer>

      {outputItem && (
        <Modal
          title={`执行输出 · ${outputItem.nodeName}`}
          subtitle={`${outputItem.kind} · 状态 ${itemStatusMeta(outputItem.status).label} · 第 ${outputItem.attempt} 次尝试`}
          onClose={() => setOutputItem(null)}
          width={740}
          footer={<button type="button" className="btn btn-primary" onClick={() => setOutputItem(null)}>关闭</button>}
        >
          {outputItem.message && (
            <div className={`inline-alert ${outputItem.status === 'failed' ? 'inline-alert-error' : 'inline-alert-info'} mb-12`}>
              {outputItem.message}
            </div>
          )}
          <div className="field-label">output 输出内容</div>
          <pre className="code-preview output-pre mono">{prettyOutput(outputItem)}</pre>
          {outputItem.backupId && (
            <div className="text-xs text-muted mt-8">配置写入前备份 ID：<code className="mono">{outputItem.backupId}</code>（可在节点详情配置页回滚）</div>
          )}
        </Modal>
      )}

      {confirmType === 'cancel' && job && (
        <ConfirmDialog
          title="取消正在执行的批量任务？"
          description="将停止调度尚未开始的节点；当前正在执行中的单节点操作会等待其自然结束。"
          confirmText="确认取消任务"
          danger
          loading={acting}
          onClose={() => setConfirmType(null)}
          onConfirm={doCancel}
        />
      )}
      {confirmType === 'retry' && job && (
        <ConfirmDialog
          title={`重试 ${job.failed} 个失败执行项？`}
          description="将以原任务的参数与执行策略，仅针对状态为失败的节点创建一个新任务（parentJobId 关联当前任务）。"
          confirmText="创建重试任务"
          loading={acting}
          onClose={() => setConfirmType(null)}
          onConfirm={doRetry}
        />
      )}
    </>
  );
}
