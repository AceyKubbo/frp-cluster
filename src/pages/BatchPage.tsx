import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Plus, Upload, RefreshCw, Workflow, Eye, XCircle, RotateCcw, ListChecks } from 'lucide-react';
import type { BatchAction, BatchJobDto } from '../../shared/types';
import { get, post, subscribeEvents, debounce } from '../api/client';
import { Tabs, Badge, ProgressBar, ConfirmDialog, EmptyState, SkeletonRows } from '../components/ui';
import { BatchLaunchPanel } from '../components/batch/BatchLauncher';
import { BatchJobDetailDrawer } from '../components/batch/BatchJobDetailDrawer';
import { ACTION_ICONS, riskBadge, ACTION_FALLBACK } from '../components/batch/batchMeta';
import { BatchImportModal } from '../components/nodes/BatchImportModal';
import { useAuth, useToast } from '../context/AppContext';
import { errMsg, timeAgo, jobStatusMeta, actionLabel } from '../utils/format';

type JobGroupFilter = 'all' | 'active' | 'done' | 'error' | 'cancelled';

const GROUP_FILTERS: Array<{ key: JobGroupFilter; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'active', label: '进行中' },
  { key: 'done', label: '已完成' },
  { key: 'error', label: '异常' },
  { key: 'cancelled', label: '已取消' },
];

export function BatchPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();
  const { hasRole } = useAuth();
  const canOperate = hasRole('operator');

  const urlTab = searchParams.get('tab');
  const urlJobId = searchParams.get('job') || '';
  const [tab, setTab] = useState<string>(urlJobId || urlTab === 'jobs' ? 'jobs' : 'create');
  const [jobs, setJobs] = useState<BatchJobDto[]>([]);
  const [jobsLoading, setJobsLoading] = useState(true);
  const [filter, setFilter] = useState<JobGroupFilter>('all');
  const [importOpen, setImportOpen] = useState(false);
  const [confirmJob, setConfirmJob] = useState<{ type: 'cancel' | 'retry'; job: BatchJobDto } | null>(null);
  const [actingId, setActingId] = useState<string | null>(null);

  useEffect(() => {
    if (urlJobId) {
      setTab('jobs');
    } else if (urlTab === 'jobs' || urlTab === 'create') {
      setTab(urlTab);
    }
  }, [urlJobId, urlTab]);

  const loadJobs = useCallback(async (silent = false) => {
    if (!silent) setJobsLoading(true);
    try {
      const list = await get<BatchJobDto[]>('/batch/jobs', { limit: 100 });
      setJobs(Array.isArray(list) ? list : []);
    } catch (err) {
      if (!silent) toast.error('加载批量任务失败', errMsg(err));
    } finally {
      setJobsLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void loadJobs();
    const d = debounce(() => void loadJobs(true), 1200);
    const unsub = subscribeEvents((type) => {
      if (type === 'batch') d();
    });
    const interval = window.setInterval(() => {
      void loadJobs(true);
    }, 6000);
    return () => {
      d.cancel();
      unsub();
      window.clearInterval(interval);
    };
  }, [loadJobs]);

  const filteredJobs = useMemo(() => {
    return jobs.filter((j) => {
      switch (filter) {
        case 'active':
          return j.status === 'queued' || j.status === 'running';
        case 'done':
          return j.status === 'completed' || j.status === 'dry_run';
        case 'error':
          return j.status === 'partial' || j.status === 'failed';
        case 'cancelled':
          return j.status === 'cancelled';
        default:
          return true;
      }
    });
  }, [jobs, filter]);

  const counts = useMemo(() => {
    return {
      all: jobs.length,
      active: jobs.filter((j) => j.status === 'queued' || j.status === 'running').length,
      done: jobs.filter((j) => j.status === 'completed' || j.status === 'dry_run').length,
      error: jobs.filter((j) => j.status === 'partial' || j.status === 'failed').length,
      cancelled: jobs.filter((j) => j.status === 'cancelled').length,
    };
  }, [jobs]);

  const switchTab = (key: string) => {
    setTab(key);
    const next = new URLSearchParams(searchParams);
    if (key === 'jobs') next.set('tab', 'jobs');
    else next.delete('tab');
    if (key === 'create') next.delete('job');
    setSearchParams(next, { replace: true });
  };

  const openJob = useCallback(
    (id: string) => {
      const next = new URLSearchParams(searchParams);
      next.set('tab', 'jobs');
      next.set('job', id);
      setSearchParams(next);
    },
    [searchParams, setSearchParams],
  );

  const closeJob = useCallback(() => {
    const next = new URLSearchParams(searchParams);
    next.delete('job');
    if (next.get('tab') !== 'jobs') next.set('tab', 'jobs');
    setSearchParams(next, { replace: true });
    void loadJobs(true);
  }, [searchParams, setSearchParams, loadJobs]);

  const handleJobCreated = (job: BatchJobDto) => {
    void loadJobs(true);
    switchTab('jobs');
    openJob(job.id);
  };

  const quickCancel = async (job: BatchJobDto) => {
    setActingId(job.id);
    try {
      await post(`/batch/jobs/${encodeURIComponent(job.id)}/cancel`);
      toast.success('已发送取消指令');
      setConfirmJob(null);
      void loadJobs(true);
    } catch (err) {
      toast.error('取消失败', errMsg(err));
    } finally {
      setActingId(null);
    }
  };

  const quickRetry = async (job: BatchJobDto) => {
    setActingId(job.id);
    try {
      const res = await post<{ job: BatchJobDto }>(`/batch/jobs/${encodeURIComponent(job.id)}/retry`);
      toast.success('已创建重试任务');
      setConfirmJob(null);
      void loadJobs(true);
      openJob(res.job.id);
    } catch (err) {
      toast.error('重试失败', errMsg(err));
    } finally {
      setActingId(null);
    }
  };

  return (
    <div className="page-stack page-enter">
      <div className="page-header-row">
        <div>
          <div className="eyebrow mono text-teal">BATCH ORCHESTRATION</div>
          <h1 className="page-title">批量编排中心</h1>
          <p className="page-subtitle">能力预检、并发下发、Dry-run 预演与逐项追踪</p>
        </div>
        <div className="flex items-center gap-10">
          <button type="button" className="btn btn-outline" onClick={() => setImportOpen(true)}>
            <Upload size={15} /> 批量导入节点
          </button>
          <button type="button" className="btn btn-outline" onClick={() => void loadJobs()}>
            <RefreshCw size={15} className={jobsLoading ? 'spin' : ''} /> 刷新任务
          </button>
        </div>
      </div>

      <Tabs
        active={tab}
        onChange={switchTab}
        items={[
          { key: 'create', label: '新建批量任务', icon: <Plus size={15} /> },
          { key: 'jobs', label: '作业记录', count: counts.active > 0 ? counts.active : jobs.length, icon: <ListChecks size={15} /> },
        ]}
      />

      {tab === 'create' ? (
        canOperate ? (
          <BatchLaunchPanel initialAction={searchParams.get('action') as BatchAction | null || undefined} onJobCreated={handleJobCreated} />
        ) : (
          <div className="panel-card">
            <EmptyState
              icon={<Workflow size={28} />}
              title="当前角色为只读权限"
              description="您可以查看作业记录与详情，发起批量任务需要 operator 或 admin 角色。"
              action={<button type="button" className="btn btn-primary btn-sm" onClick={() => switchTab('jobs')}>查看作业记录</button>}
            />
          </div>
        )
      ) : (
        <div className="panel-card">
          <div className="panel-card-head">
            <div className="flex items-center gap-6 flex-wrap">
              {GROUP_FILTERS.map((f) => (
                <button key={f.key} type="button" className={`filter-chip${filter === f.key ? ' active' : ''}`} onClick={() => setFilter(f.key)}>
                  {f.label} <span className="mono ml-4">{counts[f.key]}</span>
                </button>
              ))}
            </div>
            <span className="text-xs text-muted">SSE 实时推送 · 自动轮询</span>
          </div>

          {jobsLoading && jobs.length === 0 ? (
            <SkeletonRows rows={6} height={56} />
          ) : filteredJobs.length === 0 ? (
            <EmptyState
              icon={<Workflow size={28} />}
              title={filter === 'all' ? '暂无批量作业记录' : '该分类下暂无任务'}
              description="在「新建批量任务」中选择动作、目标与预检策略即可发起编排。"
              action={<button type="button" className="btn btn-primary btn-sm" onClick={() => switchTab('create')}>新建批量任务</button>}
            />
          ) : (
            <div className="table-wrap">
              <table className="table batch-jobs-table">
                <thead>
                  <tr>
                    <th>任务名称</th>
                    <th>动作类型</th>
                    <th>状态</th>
                    <th style={{ minWidth: 170 }}>进度与统计</th>
                    <th>执行策略</th>
                    <th>创建者</th>
                    <th>创建时间</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredJobs.map((j) => {
                    const sm = jobStatusMeta(j.status);
                    const Icon = ACTION_ICONS[j.action] || Workflow;
                    const risk = ACTION_FALLBACK[j.action]?.risk || 'low';
                    return (
                      <tr key={j.id} className="clickable-row" onClick={() => openJob(j.id)}>
                        <td>
                          <div className="font-medium">{j.name || actionLabel(j.action)}</div>
                          <div className="mono text-xs text-muted">{j.id.slice(0, 8)} · {j.id.slice(-4)}</div>
                        </td>
                        <td>
                          <span className="flex items-center gap-6">
                            <Icon size={14} className={risk === 'high' ? 'text-danger' : risk === 'medium' ? 'text-amber' : 'text-teal'} />
                            <span>{actionLabel(j.action)}</span>
                          </span>
                        </td>
                        <td>
                          <div className="flex items-center gap-6">
                            <Badge variant={sm.variant}>{sm.label}</Badge>
                            {j.options?.dryRun && j.status !== 'dry_run' && <Badge variant="blue">预演</Badge>}
                          </div>
                        </td>
                        <td>
                          <div className="flex items-center gap-8 mb-4">
                            <div style={{ flex: 1 }}>
                              <ProgressBar
                                value={j.progress}
                                status={j.status === 'failed' ? 'red' : j.status === 'partial' ? 'amber' : j.status === 'dry_run' ? 'blue' : 'teal'}
                                height={6}
                                animated={j.status === 'running'}
                              />
                            </div>
                            <span className="mono text-xs text-muted">{Math.round(j.progress)}%</span>
                          </div>
                          <div className="mono text-xs text-muted">
                            成 <span className="text-teal">{j.succeeded}</span> · 败 <span className={j.failed > 0 ? 'text-danger' : ''}>{j.failed}</span> · 跳 {j.skipped} / {j.total}
                          </div>
                        </td>
                        <td>
                          <div className="flex flex-wrap gap-4" style={{ maxWidth: 150 }}>
                            <Badge variant="outline">并发 {j.options?.concurrency}</Badge>
                            {j.options?.dryRun && <Badge variant="blue">Dry-run</Badge>}
                            {j.options?.stopOnError && <Badge variant="amber">遇错即停</Badge>}
                          </div>
                        </td>
                        <td className="text-sm">{j.createdBy}</td>
                        <td className="text-xs text-muted mono">{timeAgo(j.createdAt)}</td>
                        <td onClick={(e) => e.stopPropagation()}>
                          <div className="row-actions">
                            <button type="button" className="btn btn-ghost btn-xs" onClick={() => openJob(j.id)}>
                              <Eye size={12} /> 详情
                            </button>
                            {(j.status === 'queued' || j.status === 'running') && canOperate && (
                              <button type="button" className="btn-icon btn-ghost btn-xs text-danger" title="取消任务" onClick={() => setConfirmJob({ type: 'cancel', job: j })}>
                                <XCircle size={14} />
                              </button>
                            )}
                            {j.failed > 0 && canOperate && (
                              <button type="button" className="btn-icon btn-ghost btn-xs text-teal" title="重试失败项" onClick={() => setConfirmJob({ type: 'retry', job: j })}>
                                <RotateCcw size={14} />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {urlJobId && (
        <BatchJobDetailDrawer jobId={urlJobId} onClose={closeJob} onOpenJob={(id) => openJob(id)} onChanged={() => void loadJobs(true)} />
      )}

      {importOpen && (
        <BatchImportModal onClose={() => setImportOpen(false)} />
      )}

      {confirmJob && (
        <ConfirmDialog
          title={confirmJob.type === 'cancel' ? '取消该批量任务？' : `重试 ${confirmJob.job.failed} 个失败项？`}
          description={
            confirmJob.type === 'cancel'
              ? '尚未开始的目标将停止调度。'
              : '将针对失败节点以原参数创建一个新任务。'
          }
          confirmText={confirmJob.type === 'cancel' ? '确认取消' : '创建重试任务'}
          danger={confirmJob.type === 'cancel'}
          loading={actingId === confirmJob.job.id}
          onClose={() => setConfirmJob(null)}
          onConfirm={() => (confirmJob.type === 'cancel' ? quickCancel(confirmJob.job) : quickRetry(confirmJob.job))}
        />
      )}
    </div>
  );
}
