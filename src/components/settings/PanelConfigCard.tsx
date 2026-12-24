import React, { useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileJson,
  FileText,
  RefreshCw,
  Settings,
  Upload,
  XCircle,
} from 'lucide-react';
import type { PanelConfigFormat, PanelConfigImportResult } from '../../../shared/types';
import { post } from '../../api/client';
import { Badge, ConfirmDialog, Spinner, Tabs, Toggle } from '../ui';
import { useAuth, useToast, useUI } from '../../context/AppContext';
import { errMsg } from '../../utils/format';

type ImportFormat = 'auto' | PanelConfigFormat;

function resultItemLabel(item: PanelConfigImportResult['items'][number]): string {
  const typeLabel = item.type === 'cluster' ? '分组' : item.type === 'node' ? '节点' : '系统设置';
  return `${typeLabel}「${item.name}」`;
}

export function PanelConfigCard({ onImported }: { onImported?: () => void }) {
  const { hasRole } = useAuth();
  const toast = useToast();
  const { bumpNodesVersion } = useUI();
  const isAdmin = hasRole('admin');
  const canOperate = hasRole('operator');

  // 导出
  const [exportFormat, setExportFormat] = useState<PanelConfigFormat>('json');
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [exporting, setExporting] = useState(false);

  // 导入
  const [raw, setRaw] = useState('');
  const [fileName, setFileName] = useState('');
  const [importFormat, setImportFormat] = useState<ImportFormat>('auto');
  const [includeSettings, setIncludeSettings] = useState(true);
  const [dragOver, setDragOver] = useState(false);
  const [importing, setImporting] = useState<'dry' | 'real' | null>(null);
  const [result, setResult] = useState<PanelConfigImportResult | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const exportConfig = async () => {
    setExporting(true);
    try {
      const qs = new URLSearchParams({ format: exportFormat });
      if (includeSecrets && isAdmin) qs.set('includeSecrets', 'true');
      const res = await fetch(`/api/v1/panel-config/export?${qs.toString()}`, { credentials: 'include' });
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try {
          const data = (await res.json()) as { error?: unknown };
          if (data && typeof data.error === 'string' && data.error) msg = data.error;
        } catch {
          // ignore non-json error body
        }
        throw new Error(msg);
      }
      const blob = await res.blob();
      const disposition = res.headers.get('Content-Disposition') || '';
      const match = /filename="?([^";]+)"?/i.exec(disposition);
      const filename = match?.[1] || `frpcluster-panel-config.${exportFormat}`;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      toast.success('配置已导出', `${filename}${includeSecrets && isAdmin ? '（含明文凭据）' : ''}`);
    } catch (err) {
      toast.error('导出失败', errMsg(err));
    } finally {
      setExporting(false);
    }
  };

  const handleFile = (file?: File | null) => {
    if (!file) return;
    if (file.size > 2_000_000) {
      toast.warning('文件过大', '面板配置文件最大支持 2MB');
      return;
    }
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.json')) setImportFormat('json');
    else if (lower.endsWith('.yaml') || lower.endsWith('.yml')) setImportFormat('yaml');
    else setImportFormat('auto');
    const reader = new FileReader();
    reader.onload = () => {
      setRaw(String(reader.result || ''));
      setFileName(file.name);
      setResult(null);
      setConfirmOpen(false);
    };
    reader.onerror = () => toast.error('读取文件失败', file.name);
    reader.readAsText(file, 'utf-8');
  };

  const clearImport = () => {
    setRaw('');
    setFileName('');
    setImportFormat('auto');
    setResult(null);
    setConfirmOpen(false);
    if (fileRef.current) fileRef.current.value = '';
  };

  const submitImport = async (dryRun: boolean) => {
    if (!raw.trim()) {
      toast.warning('请先选择配置文件或粘贴配置内容');
      return;
    }
    setImporting(dryRun ? 'dry' : 'real');
    try {
      const body: Record<string, unknown> = {
        content: raw,
        dryRun,
        includeSettings: isAdmin && includeSettings,
      };
      if (fileName) body.filename = fileName;
      if (importFormat !== 'auto') body.format = importFormat;
      const res = await post<PanelConfigImportResult>('/panel-config/import', body);
      setResult(res);
      setConfirmOpen(false);
      const failed = res.clusters.failed + res.nodes.failed;
      const changed = res.clusters.created + res.clusters.updated + res.nodes.created + res.nodes.updated;
      if (dryRun) {
        if (failed > 0) {
          toast.warning('预演校验存在失败项', `可导入变更 ${changed} 项，失败 ${failed} 项`);
        } else {
          toast.info('预演校验通过', `预计处理 ${changed} 项变更，尚未写入配置`);
        }
      } else {
        if (failed > 0) {
          toast.warning('导入部分完成', `分组/节点失败 ${failed} 项，请查看结果明细`);
        } else {
          toast.success('面板配置导入完成', `分组 ${res.clusters.created} 新增 / ${res.clusters.updated} 更新；节点 ${res.nodes.created} 新增 / ${res.nodes.updated} 更新`);
        }
        bumpNodesVersion();
        onImported?.();
      }
    } catch (err) {
      toast.error(dryRun ? '预演校验失败' : '导入失败', errMsg(err));
    } finally {
      setImporting(null);
    }
  };

  const failedItems = result ? result.items.filter((it) => it.status === 'failed' || it.status === 'skipped') : [];
  const totalFailed = result ? result.clusters.failed + result.nodes.failed : 0;
  const settingsLabel = result
    ? result.settingsApplied
      ? '已导入'
      : result.items.some((it) => it.type === 'settings' && it.status === 'skipped')
        ? '已跳过'
        : '未变更'
    : '—';

  return (
    <div className="panel-card settings-panel-config-card">
      <div className="panel-card-head">
        <div className="flex items-center gap-8">
          <Settings size={17} className="text-teal" />
          <span className="panel-card-title">面板数据配置导入导出</span>
        </div>
        <div className="flex items-center gap-6">
          <Badge variant="outline" mono>JSON</Badge>
          <Badge variant="outline" mono>YAML</Badge>
        </div>
      </div>

      <div className="card-body">
        <p className="text-sm text-secondary mb-14" style={{ lineHeight: 1.7 }}>
          导出或导入面板自身的数据配置：<strong>分组、节点接入配置与系统设置</strong>。支持 JSON / YAML；不包含演示沙箱数据、用户账号、审计日志、告警与运行指标。导入采用增量合并（按 endpoint/kind 或 分组+名称 更新已存在节点，不存在则新建），不会删除现有节点。
        </p>

        <div className="panel-config-grid">
          {/* 导出 */}
          <div className="panel-config-box">
            <div className="panel-config-box-head">
              <div className="flex items-center gap-8">
                <Download size={15} className="text-teal" />
                <span className="font-semibold text-sm">导出配置</span>
              </div>
              <Tabs
                size="sm"
                active={exportFormat}
                onChange={(k) => setExportFormat(k as PanelConfigFormat)}
                items={[
                  { key: 'json', label: 'JSON', icon: <FileJson size={13} /> },
                  { key: 'yaml', label: 'YAML', icon: <FileText size={13} /> },
                ]}
              />
            </div>

            <Toggle
              checked={isAdmin && includeSecrets}
              onChange={setIncludeSecrets}
              disabled={!isAdmin}
              label="包含密码与 SSH 私钥"
              description={isAdmin ? '导出节点管理密码与 SSH 凭据的明文，仅管理员可用' : '仅管理员可导出凭据明文'}
            />

            {isAdmin && includeSecrets && (
              <div className="inline-alert inline-alert-warning mt-12">
                <AlertTriangle size={15} />
                <div>
                  <strong>敏感凭据提示：</strong>导出的 {exportFormat.toUpperCase()} 文件将包含节点管理密码、SSH 密码/私钥明文，请通过安全渠道传输并妥善保管。
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-8 mt-14">
              <button type="button" className="btn btn-primary btn-sm" disabled={exporting} onClick={() => void exportConfig()}>
                {exporting ? <Spinner size={13} /> : <Download size={13} />} 导出 {exportFormat.toUpperCase()}
              </button>
              <span className="text-xs text-muted">
                {isAdmin && includeSecrets ? '包含明文凭据' : '不包含密码/私钥'}
              </span>
            </div>
          </div>

          {/* 导入 */}
          <div className="panel-config-box">
            <div className="panel-config-box-head">
              <div className="flex items-center gap-8">
                <Upload size={15} className="text-teal" />
                <span className="font-semibold text-sm">导入配置</span>
              </div>
              <Tabs
                size="sm"
                active={importFormat}
                onChange={(k) => setImportFormat(k as ImportFormat)}
                items={[
                  { key: 'auto', label: '自动识别' },
                  { key: 'json', label: 'JSON' },
                  { key: 'yaml', label: 'YAML' },
                ]}
              />
            </div>

            <div
              className={`dropzone${dragOver ? ' over' : ''}`}
              onClick={() => fileRef.current?.click()}
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                handleFile(e.dataTransfer.files?.[0]);
              }}
            >
              <input
                ref={fileRef}
                type="file"
                accept=".json,.yaml,.yml,application/json,application/yaml,text/yaml"
                style={{ display: 'none' }}
                onChange={(e) => {
                  handleFile(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />
              <Upload size={18} className="text-teal" />
              <div className="dropzone-title">{fileName ? `已选择：${fileName}` : '点击选择或拖拽 JSON / YAML 配置文件'}</div>
              <div className="text-xs text-muted">最大 2MB；也可以在下方直接粘贴配置内容</div>
            </div>

            <textarea
              className="textarea import-raw-input mt-10"
              placeholder={'在此粘贴 JSON 或 YAML 配置内容…\n{\n  "schema": "frpcluster.panel-config",\n  "version": 1,\n  "clusters": [],\n  "nodes": []\n}'}
              value={raw}
              onChange={(e) => {
                setRaw(e.target.value);
                setFileName('');
                setResult(null);
              }}
              spellCheck={false}
            />

            <div className="flex items-center justify-between flex-wrap gap-8 mt-8">
              <span className="text-xs text-muted">
                {raw.trim() ? `${raw.split(/\r?\n/).length} 行 · ${(new Blob([raw]).size / 1024).toFixed(1)} KB` : '尚未选择或粘贴配置内容'}
              </span>
              {(raw || fileName) && (
                <button type="button" className="btn btn-ghost btn-xs" onClick={clearImport} disabled={importing !== null}>
                  清空内容
                </button>
              )}
            </div>

            <div className="mt-10">
              <Toggle
                checked={isAdmin && includeSettings}
                onChange={setIncludeSettings}
                disabled={!isAdmin}
                compact
                label="同时导入系统设置"
                description={isAdmin ? '包含采集周期、指标保留时长、自签名与演示开关等 settings 字段' : '仅管理员可导入系统设置，导入时将自动跳过'}
              />
            </div>

            {!canOperate && (
              <div className="inline-alert inline-alert-warning mt-12">
                <AlertTriangle size={15} />
                <div>当前为只读角色（viewer），仅可导出配置，无法导入或预演校验。</div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-8 mt-14">
              <button
                type="button"
                className="btn btn-outline btn-sm"
                disabled={!canOperate || !raw.trim() || importing !== null}
                onClick={() => void submitImport(true)}
              >
                {importing === 'dry' ? <Spinner size={13} /> : <RefreshCw size={13} />} 预演校验
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!canOperate || !raw.trim() || importing !== null}
                onClick={() => setConfirmOpen(true)}
              >
                {importing === 'real' ? <Spinner size={13} /> : <Upload size={13} />} 导入配置
              </button>
              <span className="text-xs text-muted">建议先执行「预演校验」确认无误后再导入</span>
            </div>
          </div>
        </div>

        {result && (
          <div className="mt-16">
            <div className={`import-result-banner${totalFailed > 0 ? ' has-fail' : ''}`}>
              {totalFailed > 0 ? (
                <AlertTriangle size={16} className="text-amber" />
              ) : (
                <CheckCircle2 size={16} className="text-teal" />
              )}
              <div>
                <div className="font-semibold">
                  {result.dryRun ? '预演校验结果（未写入数据库）' : '导入结果'} · {result.format.toUpperCase()}
                </div>
                <div className="text-xs text-secondary mt-2">
                  分组：新增 {result.clusters.created} · 更新 {result.clusters.updated} · 失败 {result.clusters.failed}
                  {'　'}节点：新增 {result.nodes.created} · 更新 {result.nodes.updated} · 失败 {result.nodes.failed}
                  {'　'}系统设置：{settingsLabel}
                </div>
              </div>
            </div>

            <div className="import-stat-row mt-12">
              <div className={`import-stat${result.clusters.failed > 0 ? ' has-fail' : result.clusters.created > 0 ? ' created' : result.clusters.updated > 0 ? ' updated' : ''}`}>
                <div className="import-stat-num">{result.clusters.created + result.clusters.updated}</div>
                <div className="import-stat-label">分组处理（新增 {result.clusters.created} / 更新 {result.clusters.updated} / 失败 {result.clusters.failed}）</div>
              </div>
              <div className={`import-stat${result.nodes.failed > 0 ? ' has-fail' : result.nodes.created > 0 ? ' created' : result.nodes.updated > 0 ? ' updated' : ''}`}>
                <div className="import-stat-num">{result.nodes.created + result.nodes.updated}</div>
                <div className="import-stat-label">节点处理（新增 {result.nodes.created} / 更新 {result.nodes.updated} / 失败 {result.nodes.failed}）</div>
              </div>
              <div className={`import-stat${result.settingsApplied ? ' updated' : ''}`}>
                <div className="import-stat-num" style={{ fontSize: 20 }}>{settingsLabel}</div>
                <div className="import-stat-label">系统设置</div>
              </div>
            </div>

            {result.warnings.length > 0 && (
              <div className="inline-alert inline-alert-warning mt-10">
                <AlertTriangle size={15} />
                <div>
                  {result.warnings.map((w, idx) => (
                    <div key={idx}>{w}</div>
                  ))}
                </div>
              </div>
            )}

            {failedItems.length > 0 && (
              <div className="panel-config-issue-list mt-12">
                {failedItems.map((it, idx) => (
                  <div key={`${it.type}-${it.name}-${idx}`} className={`panel-config-issue ${it.status}`}>
                    {it.status === 'failed' ? (
                      <XCircle size={14} className="text-danger" />
                    ) : (
                      <AlertTriangle size={14} className="text-amber" />
                    )}
                    <span className="font-medium">{resultItemLabel(it)}</span>
                    <span className="text-xs text-muted">{it.status === 'failed' ? it.error || '处理失败' : it.error || '已跳过'}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {confirmOpen && (
        <ConfirmDialog
          title="确认导入面板数据配置？"
          description={
            <>
              将按配置文件内容增量更新分组、节点与系统设置：
              <br />· 已存在的节点按 endpoint/kind 或 分组+名称 合并更新，不会删除未提及的节点；
              <br />· 不存在的分组/节点将自动创建；
              <br />· 若配置包含密码/私钥字段，将覆盖对应节点的已有凭据。
            </>
          }
          confirmText="确认导入"
          loading={importing === 'real'}
          onClose={() => {
            if (importing !== 'real') setConfirmOpen(false);
          }}
          onConfirm={() => submitImport(false)}
        />
      )}
    </div>
  );
}
