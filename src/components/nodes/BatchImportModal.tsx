import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Upload, Download, FileSpreadsheet, CheckCircle2, XCircle, RefreshCw, FileJson, AlertTriangle } from 'lucide-react';
import type { ClusterDto, ImportResult } from '../../../shared/types';
import { get, post } from '../../api/client';
import { downloadApiFile } from '../../utils/download';
import { Modal, Tabs, Toggle, Field, Spinner, Badge, StatusDot } from '../ui';
import { useToast, useUI } from '../../context/AppContext';
import { errMsg } from '../../utils/format';

function parseCsvText(text: string): { rows: Array<Record<string, unknown>>; error?: string } {
  const src = text.replace(/^﻿/, '');
  const matrix: { cells: string[]; line: number }[] = [];
  let cur: string[] = [];
  let field = '';
  let inQuotes = false;
  let line = 1;
  let rowStartLine = 1;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === '\n') line++;
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        cur.push(field);
        field = '';
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && src[i + 1] === '\n') i++;
        cur.push(field);
        const hasContent = cur.some((c) => c.trim() !== '');
        if (hasContent) matrix.push({ cells: cur, line: rowStartLine });
        cur = [];
        field = '';
        line++;
        rowStartLine = line;
      } else {
        field += ch;
      }
    }
  }
  if (inQuotes) {
    return { rows: [], error: `第 ${rowStartLine} 行存在未闭合的双引号字段` };
  }
  cur.push(field);
  if (cur.some((c) => c.trim() !== '')) matrix.push({ cells: cur, line: rowStartLine });

  if (!matrix.length) return { rows: [] };
  const headers = matrix[0].cells.map((h) => h.trim());
  const out: Array<Record<string, unknown>> = [];
  for (let r = 1; r < matrix.length; r++) {
    const row = matrix[r];
    const obj: Record<string, unknown> = { __line: row.line };
    headers.forEach((h, idx) => {
      if (h) obj[h] = (row.cells[idx] ?? '').trim();
    });
    out.push(obj);
  }
  return { rows: out };
}

function buildExample(format: 'csv' | 'json'): string {
  const items = [
    {
      kind: 'frps',
      name: 'demo-import-frps-hz',
      endpoint: 'http://203.0.113.10:7500',
      username: 'admin',
      password: 'change-me',
      tags: '批量导入,华东',
      group: '华东接入',
      sshEnabled: false,
    },
    {
      kind: 'frpc',
      name: 'demo-import-frpc-01',
      endpoint: 'http://10.10.1.21:7400',
      username: 'admin',
      password: 'change-me',
      serverAddr: '203.0.113.10',
      serverPort: 7000,
      clientId: 'store-hz-001',
      tags: '门店,示例',
    },
    {
      kind: 'frpc',
      name: 'demo-import-frpc-02',
      endpoint: 'http://10.10.1.22:7400',
      username: 'admin',
      password: 'change-me',
      serverAddr: '203.0.113.10',
      serverPort: 7000,
      clientId: 'store-hz-002',
      tags: '门店,示例',
    },
  ];
  if (format === 'json') return JSON.stringify(items, null, 2);
  const headers = ['kind', 'name', 'endpoint', 'username', 'password', 'group', 'serverAddr', 'serverPort', 'clientId', 'tags'];
  const esc = (v: unknown) => {
    const s = v === undefined || v === null ? '' : String(v);
    return s.includes(',') || s.includes('"') ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [headers.join(','), ...items.map((it) => headers.map((h) => esc((it as Record<string, unknown>)[h])).join(','))].join('\n');
}

export function BatchImportModal({ onClose, onDone }: { onClose: () => void; onDone?: () => void }) {
  const [format, setFormat] = useState<'csv' | 'json'>('csv');
  const [raw, setRaw] = useState('');
  const [fileName, setFileName] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const [clusters, setClusters] = useState<ClusterDto[]>([]);
  const [defaultCluster, setDefaultCluster] = useState('');
  const [customCluster, setCustomCluster] = useState('');
  const [autoProbe, setAutoProbe] = useState(true);
  const [skipUnreachable, setSkipUnreachable] = useState(false);
  const [upsert, setUpsert] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);

  const toast = useToast();
  const { bumpNodesVersion } = useUI();

  useEffect(() => {
    get<ClusterDto[]>('/clusters')
      .then((list) => setClusters(list))
      .catch(() => {});
  }, []);

  const parsed = useMemo((): { items: Array<Record<string, unknown>>; error?: string } => {
    if (!raw.trim()) return { items: [] };
    if (format === 'csv') {
      const res = parseCsvText(raw);
      if (res.error) return { items: [], error: res.error };
      return {
        items: res.rows.map((r) => {
          const clean: Record<string, unknown> = {};
          Object.entries(r).forEach(([k, v]) => {
            if (k !== '__line') clean[k] = v;
          });
          return clean;
        }),
      };
    }
    try {
      const obj = JSON.parse(raw) as unknown;
      if (Array.isArray(obj)) return { items: obj.filter((x) => x && typeof x === 'object') as Array<Record<string, unknown>> };
      if (obj && typeof obj === 'object' && Array.isArray((obj as { items?: unknown }).items)) {
        return { items: (obj as { items: Array<Record<string, unknown>> }).items };
      }
      return { items: [], error: 'JSON 需为对象数组 [{...}, ...] 或 { "items": [...] }' };
    } catch (err) {
      return { items: [], error: `JSON 解析失败：${errMsg(err)}` };
    }
  }, [raw, format]);

  const handleFile = (file?: File | null) => {
    if (!file) return;
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.json')) setFormat('json');
    else if (lower.endsWith('.csv')) setFormat('csv');
    const reader = new FileReader();
    reader.onload = () => {
      setRaw(String(reader.result || ''));
      setFileName(file.name);
      setResult(null);
    };
    reader.onerror = () => toast.error('读取文件失败');
    reader.readAsText(file, 'utf-8');
  };

  const submit = async () => {
    if (parsed.error) return;
    if (!parsed.items.length) {
      toast.warning('没有可导入的记录');
      return;
    }
    if (parsed.items.length > 200) {
      toast.warning('超出单次导入上限', `共解析出 ${parsed.items.length} 条，单次最多 200 条，请分批导入`);
      return;
    }
    const effectiveDefaultGroup = defaultCluster === '__custom__' ? customCluster.trim() : defaultCluster;
    const items = parsed.items.map((item) => {
      const copy: Record<string, unknown> = { ...item };
      const hasGroup = Boolean(copy.group || copy.groupName || copy['分组'] || copy.cluster || copy.clusterName || copy.clusterId || copy['集群']);
      if (!hasGroup && effectiveDefaultGroup) copy.group = effectiveDefaultGroup;
      const kindRaw = String(copy.kind || copy.type || '').toLowerCase();
      copy.kind = kindRaw.includes('frpc') || kindRaw === 'client' ? 'frpc' : kindRaw.includes('frps') || kindRaw === 'server' ? 'frps' : copy.kind || 'frpc';
      return copy;
    });

    setSubmitting(true);
    try {
      const res = await post<ImportResult>('/nodes/import', { items, defaultGroup: effectiveDefaultGroup || undefined, autoProbe, skipUnreachable, upsert });
      setResult(res);
      bumpNodesVersion();
      onDone?.();
      if (res.failed === 0) toast.success('批量导入完成', `新增 ${res.created} · 更新 ${res.updated}`);
      else toast.warning('批量导入部分完成', `成功 ${res.created + res.updated} · 失败 ${res.failed}`);
    } catch (err) {
      toast.error('批量导入失败', errMsg(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      title="批量导入第三方节点"
      subtitle="支持 CSV 与 JSON 格式，单次最多 200 条；分组可选，不填归入默认资源池（指定的新分组不存在时自动创建）"
      onClose={onClose}
      width={920}
      footer={
        result ? (
          <>
            <button type="button" className="btn btn-outline" onClick={() => { setResult(null); setRaw(''); setFileName(''); }}>
              <RefreshCw size={14} /> 继续导入
            </button>
            <button type="button" className="btn btn-primary" onClick={onClose}>完成</button>
          </>
        ) : (
          <>
            <button type="button" className="btn btn-outline" onClick={onClose}>取消</button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={submitting || !!parsed.error || parsed.items.length === 0 || parsed.items.length > 200}
              onClick={submit}
            >
              {submitting && <Spinner size={14} />}
              {submitting ? '正在导入并探测…' : `开始导入 (${Math.min(parsed.items.length, 200)})`}
            </button>
          </>
        )
      }
    >
      {result ? (
        <div>
          <div className="import-stat-row">
            <div className="import-stat created">
              <span className="import-stat-num">{result.created}</span>
              <span className="import-stat-label">新增节点</span>
            </div>
            <div className="import-stat updated">
              <span className="import-stat-num">{result.updated}</span>
              <span className="import-stat-label">覆盖更新</span>
            </div>
            <div className={`import-stat failed ${result.failed > 0 ? 'has-fail' : ''}`}>
              <span className="import-stat-num">{result.failed}</span>
              <span className="import-stat-label">导入失败</span>
            </div>
          </div>
          <div className="table-wrap mt-12" style={{ maxHeight: 360, overflow: 'auto' }}>
            <table className="table">
              <thead>
                <tr><th>#</th><th>节点名称</th><th>结果</th><th>延迟</th><th>详情</th></tr>
              </thead>
              <tbody>
                {result.results.map((r) => (
                  <tr key={r.index}>
                    <td className="mono text-muted">{r.index + 1}</td>
                    <td className="font-medium">{r.name}</td>
                    <td>
                      {r.status === 'created' && <Badge variant="teal">新增</Badge>}
                      {r.status === 'updated' && <Badge variant="blue">更新</Badge>}
                      {r.status === 'failed' && <Badge variant="red">失败</Badge>}
                    </td>
                    <td className="mono">{r.latencyMs !== undefined ? `${r.latencyMs} ms` : '-'}</td>
                    <td className={r.error ? 'text-danger text-sm' : 'text-muted text-sm'}>
                      <span className="flex items-center gap-6">
                        {r.status === 'failed' ? <XCircle size={14} /> : <CheckCircle2 size={14} className="text-teal" />}
                        {r.error || (r.status === 'failed' ? '导入失败' : `nodeId: ${r.nodeId || '-'}`)}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-10 mb-12">
            <Tabs
              size="sm"
              active={format}
              onChange={(k) => setFormat(k as 'csv' | 'json')}
              items={[
                { key: 'csv', label: 'CSV 格式', icon: <FileSpreadsheet size={14} /> },
                { key: 'json', label: 'JSON 格式', icon: <FileJson size={14} /> },
              ]}
            />
            <div className="flex flex-wrap items-center gap-8">
              <button
                type="button"
                className="btn btn-outline btn-sm"
                onClick={() => {
                  void downloadApiFile('/nodes/import/template', { format: 'csv' }, 'frpcluster-nodes-template.csv')
                    .catch((e) => toast.error('下载模板失败', errMsg(e)));
                }}
              >
                <Download size={13} /> CSV 模板
              </button>
              <button
                type="button"
                className="btn btn-outline btn-sm"
                onClick={() => {
                  void downloadApiFile('/nodes/import/template', { format: 'json' }, 'frpcluster-nodes-template.json')
                    .catch((e) => toast.error('下载模板失败', errMsg(e)));
                }}
              >
                <Download size={13} /> JSON 模板
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setRaw(buildExample(format))}>
                填充示例
              </button>
            </div>
          </div>

          <div
            className={`dropzone${dragOver ? ' over' : ''}`}
            onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              handleFile(e.dataTransfer.files?.[0]);
            }}
            onClick={() => fileRef.current?.click()}
          >
            <Upload size={22} className="text-teal" />
            <div>
              <div className="dropzone-title">{fileName ? `已选择文件：${fileName}` : '点击选择或拖拽 .csv / .json 文件到此处'}</div>
              <div className="field-hint">也可以直接在下方粘贴文本内容</div>
            </div>
            <input
              ref={fileRef}
              type="file"
              accept=".csv,.json,text/csv,application/json"
              style={{ display: 'none' }}
              onChange={(e) => handleFile(e.target.files?.[0])}
            />
          </div>

          <textarea
            className="textarea font-mono mt-10 import-raw-input"
            rows={8}
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
            placeholder={format === 'csv' ? 'kind,name,endpoint,username,password,group\nfrps,华东主节点,http://203.0.113.10:7500,admin,secret,华东接入\nfrpc,门店客户端,http://10.1.1.11:7400,admin,secret,' : '[\n  { "kind": "frps", "name": "...", "endpoint": "http://...", "group": "华东接入" },\n  { "kind": "frpc", "name": "...", "endpoint": "http://..." }\n]'}
          />

          <div className="flex flex-wrap items-center justify-between gap-8 mt-8">
            <div className="text-sm">
              解析出 <strong className={parsed.items.length > 200 ? 'text-danger' : 'text-teal'}>{parsed.items.length}</strong> 条记录
              {parsed.items.length > 200 && <span className="text-danger"> （超出单次 200 条上限）</span>}
            </div>
            {parsed.items.length > 0 && <Badge variant="outline">仅预览前 6 行</Badge>}
          </div>
          {parsed.error && (
            <div className="inline-alert inline-alert-error mt-8 flex items-center gap-6">
              <AlertTriangle size={15} /> {parsed.error}
            </div>
          )}

          {parsed.items.length > 0 && (
            <div className="table-wrap mt-10">
              <table className="table compact-table">
                <thead>
                  <tr><th>类型</th><th>名称</th><th>管理地址</th><th>分组</th><th>上游 serverAddr:Port</th></tr>
                </thead>
                <tbody>
                  {parsed.items.slice(0, 6).map((it, i) => {
                    const k = String(it.kind || it.type || '').toLowerCase();
                    return (
                      <tr key={i}>
                        <td><Badge variant={k.includes('frpc') ? 'amber' : 'blue'}>{k.includes('frpc') ? 'frpc' : 'frps'}</Badge></td>
                        <td>{String(it.name || <span className="text-danger">缺少 name</span>)}</td>
                        <td className="mono text-xs">{String(it.endpoint || it.url || it.adminUrl || <span className="text-danger">缺少 endpoint</span>)}</td>
                        <td>{String(it.group || it['分组'] || it.cluster || it.clusterName || (defaultCluster === '__custom__' ? customCluster.trim() : defaultCluster) || '默认资源池')}</td>
                        <td className="mono text-xs">
                          {it.serverAddr ? `${it.serverAddr}:${it.serverPort || 7000}` : '-'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <div className="divider my-16" />

          <div className="grid-2">
            <Field label="默认分组（可选，行内未指定分组时使用）">
              <select className="select" value={defaultCluster} onChange={(e) => setDefaultCluster(e.target.value)}>
                <option value="">默认资源池（不分组）</option>
                {clusters.filter((c) => !c.isDefault).map((c) => (
                  <option key={c.id} value={c.name}>{c.name}</option>
                ))}
                <option value="__custom__">+ 输入新分组名称…</option>
              </select>
            </Field>
            {defaultCluster === '__custom__' ? (
              <Field label="新分组名称">
                <input className="input" value={customCluster} onChange={(e) => setCustomCluster(e.target.value)} placeholder="输入将自动创建的分组名称" />
              </Field>
            ) : (
              <div className="field-hint" style={{ alignSelf: 'end', paddingBottom: 10 }}>
                <StatusDot status="online" size={7} /> 支持中文/英文列名，密码仅在提交时加密传输
              </div>
            )}
          </div>
          <div className="grid-3 mt-8">
            <Toggle checked={autoProbe} onChange={setAutoProbe} label="自动测试连通性" description="导入后立即探测节点状态" />
            <Toggle checked={skipUnreachable} onChange={setSkipUnreachable} label="跳过连接失败的新节点" description="开启后不可达新节点不写入" />
            <Toggle checked={upsert} onChange={setUpsert} label="同名或同地址覆盖更新" description="按 endpoint 或 name+分组 匹配" />
          </div>
        </>
      )}
    </Modal>
  );
}
