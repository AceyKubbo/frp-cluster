import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Cable, Search, CheckCircle2, XCircle, Info, Link2, RefreshCw } from 'lucide-react';
import type { DiscoveredClient, ImportResult, NodeDetailDto, NodeDto } from '../../../shared/types';
import { get, post } from '../../api/client';
import { Modal, Field, Toggle, TagInput, Spinner, Badge, StatusBadge, EmptyState } from '../ui';
import { useToast, useUI } from '../../context/AppContext';
import { errMsg } from '../../utils/format';

interface DiscoverRow {
  item: DiscoveredClient;
  checked: boolean;
  endpoint: string;
  touched: boolean;
}

function applyTemplate(template: string, c: DiscoveredClient['client']): string {
  return template
    .split('{{clientIP}}').join(c.clientIP || c.hostname || '')
    .split('{{hostname}}').join(c.hostname || c.clientIP || '')
    .split('{{clientID}}').join(encodeURIComponent(c.clientID || '') || c.key);
}

function sanitizeName(s: string): string {
  const cleaned = s.trim().replace(/[^\w\-一-龥]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || `frpc-${Math.random().toString(36).slice(2, 7)}`;
}

const PLACEHOLDERS = ['{{clientIP}}', '{{hostname}}', '{{clientID}}'];

export function DiscoverClientsModal({
  defaultFrpsId,
  onClose,
  onDone,
}: {
  defaultFrpsId?: string;
  onClose: () => void;
  onDone?: () => void;
}) {
  const [frpsList, setFrpsList] = useState<NodeDto[]>([]);
  const [frpsId, setFrpsId] = useState(defaultFrpsId || '');
  const [template, setTemplate] = useState('http://{{clientIP}}:7400');
  const [loadingFrps, setLoadingFrps] = useState(true);
  const [discovering, setDiscovering] = useState(false);
  const [rows, setRows] = useState<DiscoverRow[]>([]);
  const [hasFetched, setHasFetched] = useState(false);

  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [tags, setTags] = useState<string[]>(['自动发现']);
  const [autoProbe, setAutoProbe] = useState(true);
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);

  const templateInputRef = useRef<HTMLInputElement | null>(null);
  const toast = useToast();
  const { bumpNodesVersion } = useUI();

  useEffect(() => {
    setLoadingFrps(true);
    get<NodeDto[]>('/nodes', { kind: 'frps' })
      .then((list) => {
        setFrpsList(list);
        setFrpsId((prev) => (prev && list.some((n) => n.id === prev) ? prev : list[0]?.id || ''));
      })
      .catch((err) => toast.error('加载 frps 节点失败', errMsg(err)))
      .finally(() => setLoadingFrps(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const frpsNode = useMemo(() => frpsList.find((n) => n.id === frpsId), [frpsList, frpsId]);

  const insertPlaceholder = (ph: string) => {
    const el = templateInputRef.current;
    if (!el) {
      setTemplate((t) => t + ph);
      return;
    }
    const s = el.selectionStart ?? template.length;
    const e = el.selectionEnd ?? template.length;
    const next = template.slice(0, s) + ph + template.slice(e);
    setTemplate(next);
    requestAnimationFrame(() => {
      el.focus();
      el.selectionStart = el.selectionEnd = s + ph.length;
    });
  };

  const runDiscover = async () => {
    if (!frpsId) {
      toast.warning('请先选择作为发现来源的 frps 节点');
      return;
    }
    setDiscovering(true);
    setResult(null);
    try {
      const res = await post<{ clients: DiscoveredClient[] }>('/nodes/discover', { frpsNodeId: frpsId, addressTemplate: template });
      const list = res.clients || [];
      setRows(
        list.map((item) => {
          const managed = Boolean(item.managedNodeId || item.client.managedNodeId);
          return {
            item,
            checked: !managed,
            endpoint: item.suggestedEndpoint || applyTemplate(template, item.client),
            touched: false,
          };
        }),
      );
      setHasFetched(true);
      if (!list.length) toast.info('未发现客户端', '该 frps 的 /api/clients 返回为空或不可访问');
      else toast.success(`拉取到 ${list.length} 个客户端`, `其中 ${list.filter((x) => !(x.managedNodeId || x.client.managedNodeId)).length} 个尚未纳管`);
    } catch (err) {
      toast.error('客户端发现失败', errMsg(err));
    } finally {
      setDiscovering(false);
    }
  };

  const applyTemplateToUnmodified = () => {
    setRows((prev) =>
      prev.map((r) => (r.touched ? r : { ...r, endpoint: applyTemplate(template, r.item.client) })),
    );
    toast.info('已应用地址模板', '未手动修改过的行已按新模板重算管理地址');
  };

  const selectableRows = rows.filter((r) => !(r.item.managedNodeId || r.item.client.managedNodeId));
  const selectedCount = rows.filter((r) => r.checked).length;
  const allSelectableChecked = selectableRows.length > 0 && selectableRows.every((r) => r.checked);

  const toggleRow = (key: string, checked: boolean) => {
    setRows((prev) =>
      prev.map((r) => {
        const k = r.item.client.key || r.item.client.clientID;
        const managed = Boolean(r.item.managedNodeId || r.item.client.managedNodeId);
        if (k === key && !managed) return { ...r, checked };
        return r;
      }),
    );
  };

  const submitBatch = async () => {
    const chosen = rows.filter((r) => r.checked);
    if (!chosen.length || !frpsNode) return;
    const invalid = chosen.find((r) => !r.endpoint.trim() || !/^https?:\/\//i.test(r.endpoint.trim()));
    if (invalid) {
      toast.warning('请检查管理地址', `客户端 ${invalid.item.client.clientID || invalid.item.client.hostname} 的管理地址无效（需以 http:// 或 https:// 开头）`);
      return;
    }

    let bindPort = frpsNode.serverPort || 7000;
    try {
      const detail = await get<NodeDetailDto>(`/nodes/${encodeURIComponent(frpsNode.id)}`);
      const si = detail.serverInfo || {};
      const bp = Number(si.bindPort ?? si.bind_port);
      if (bp > 0) bindPort = bp;
    } catch {
      // fallback to node serverPort
    }

    let fallbackServerAddr = frpsNode.serverAddr || '';
    if (!fallbackServerAddr) {
      try {
        fallbackServerAddr = new URL(frpsNode.endpoint).hostname;
      } catch {
        fallbackServerAddr = frpsNode.endpoint;
      }
    }

    const items: Array<Record<string, unknown>> = chosen.map((r) => {
      const c = r.item.client;
      const item: Record<string, unknown> = {
        kind: 'frpc',
        name: sanitizeName(c.clientID || c.hostname || `frpc-${c.key}`),
        clientId: c.clientID || '',
        endpoint: r.endpoint.trim(),
        clusterId: frpsNode.clusterId,
        serverAddr: fallbackServerAddr,
        serverPort: bindPort,
        upstreamNodeId: frpsNode.id,
        username: username.trim(),
        tags,
      };
      if (password) item.password = password;
      return item;
    });

    setImporting(true);
    try {
      const res = await post<ImportResult>('/nodes/import', { items, autoProbe, upsert: true });
      setResult(res);
      bumpNodesVersion();
      onDone?.();
      // Update managed flags locally for newly created items
      const importedByName = new Map(res.results.filter((x) => x.status !== 'failed').map((x) => [x.name, x.nodeId]));
      setRows((prev) =>
        prev.map((r) => {
          const c = r.item.client;
          const nm = sanitizeName(c.clientID || c.hostname || `frpc-${c.key}`);
          const nid = importedByName.get(nm);
          if (nid) {
            return {
              ...r,
              checked: false,
              item: { ...r.item, managedNodeId: nid || r.item.managedNodeId, managedNodeName: nm },
            };
          }
          return r;
        }),
      );
      if (res.failed === 0) toast.success('批量接入完成', `新增 ${res.created} · 更新 ${res.updated}`);
      else toast.warning('部分客户端接入失败', `成功 ${res.created + res.updated} · 失败 ${res.failed}`);
    } catch (err) {
      toast.error('批量接入失败', errMsg(err));
    } finally {
      setImporting(false);
    }
  };

  return (
    <Modal
      title="从 frps 发现第三方 frpc 客户端"
      subtitle="读取 frps /api/clients 在线与历史客户端清单，批量预填并接入其 frpc webServer"
      onClose={onClose}
      width={980}
      footer={
        <div className="modal-footer-split">
          <div className="text-sm text-muted">
            已勾选 <strong className="text-teal">{selectedCount}</strong> 个待纳管客户端
          </div>
          <div className="flex items-center gap-10">
            <button type="button" className="btn btn-outline" onClick={onClose}>关闭</button>
            {result && (
              <button type="button" className="btn btn-outline" onClick={() => setResult(null)}>
                <RefreshCw size={13} /> 继续纳管其他客户端
              </button>
            )}
            <button
              type="button"
              className="btn btn-primary"
              disabled={importing || selectedCount === 0 || !frpsId}
              title={selectedCount === 0 && hasFetched ? '所选行均已纳管或尚未勾选客户端' : undefined}
              onClick={submitBatch}
            >
              {importing && <Spinner size={14} />}
              批量接入所选 ({selectedCount})
            </button>
          </div>
        </div>
      }
    >
      <div className="discover-source-card">
        <div className="grid-3">
          <Field label="来源 frps 节点" required>
            <select className="select" value={frpsId} onChange={(e) => { setFrpsId(e.target.value); setRows([]); setResult(null); }} disabled={loadingFrps}>
              {frpsList.length === 0 && <option value="">{loadingFrps ? '加载中…' : '暂无已纳管 frps'}</option>}
              {frpsList.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name} · {n.clusterName}
                </option>
              ))}
            </select>
          </Field>
          <Field label="管理地址模板" className="col-span-2" hint="仅对 frpc 已开启 webServer 且网络可达的地址有效；NAT 后客户端可改为映射的公网管理地址">
            <div className="input-with-btn">
              <input
                ref={templateInputRef}
                className="input font-mono"
                value={template}
                onChange={(e) => setTemplate(e.target.value)}
                placeholder="http://{{clientIP}}:7400"
              />
              <button type="button" className="btn btn-primary" onClick={runDiscover} disabled={discovering || !frpsId}>
                {discovering ? <Spinner size={14} /> : <Search size={14} />}
                拉取客户端
              </button>
            </div>
          </Field>
        </div>
        <div className="flex flex-wrap items-center gap-8 mt-8">
          <span className="text-xs text-muted">插入占位符：</span>
          {PLACEHOLDERS.map((ph) => (
            <button key={ph} type="button" className="placeholder-chip mono" onClick={() => insertPlaceholder(ph)}>
              {ph}
            </button>
          ))}
          <button type="button" className="btn btn-ghost btn-xs ml-auto" onClick={applyTemplateToUnmodified} disabled={!rows.length}>
            <Link2 size={12} /> 应用模板到未修改行
          </button>
        </div>
      </div>

      {result && (
        <div className="import-result-banner mt-12">
          <div className="flex items-center gap-16 flex-wrap">
            <span className="font-semibold">最近一次接入结果：</span>
            <Badge variant="teal">新增 {result.created}</Badge>
            <Badge variant="blue">更新 {result.updated}</Badge>
            <Badge variant={result.failed > 0 ? 'red' : 'outline'}>失败 {result.failed}</Badge>
          </div>
          {result.results.some((r) => r.error) && (
            <div className="mt-8 text-xs text-danger">
              {result.results.filter((r) => r.error).slice(0, 3).map((r) => `${r.name}: ${r.error}`).join('；')}
            </div>
          )}
        </div>
      )}

      {!hasFetched && !discovering && (
        <EmptyState
          compact
          icon={<Cable size={26} />}
          title="选择 frps 后点击「拉取客户端」"
          description="已纳管的客户端会自动识别并标记，不会重复勾选；尚未纳管的在线客户端将默认选中。"
        />
      )}

      {discovering && (
        <div className="page-loading" style={{ padding: '36px 0' }}>
          <Spinner size={22} className="text-teal" />
          <span>正在读取 {frpsNode?.name || 'frps'} 的客户端与代理列表…</span>
        </div>
      )}

      {hasFetched && !discovering && (
        rows.length === 0 ? (
          <EmptyState compact title="该 frps 暂无客户端记录" description="请确认上游 frps 存在已连接的 frpc 客户端，或 frp 版本支持 /api/clients。" />
        ) : (
          <div className="table-wrap mt-12 discover-table-wrap">
            <table className="table compact-table">
              <thead>
                <tr>
                  <th style={{ width: 38 }}>
                    <input
                      type="checkbox"
                      checked={allSelectableChecked}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setRows((prev) =>
                          prev.map((r) =>
                            r.item.managedNodeId || r.item.client.managedNodeId ? r : { ...r, checked },
                          ),
                        );
                      }}
                    />
                  </th>
                  <th>客户端标识</th>
                  <th>主机 / IP</th>
                  <th>状态</th>
                  <th>隧道</th>
                  <th>远端端口</th>
                  <th style={{ minWidth: 210 }}>建议管理地址（可编辑）</th>
                  <th>纳管状态</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const c = r.item.client;
                  const k = c.key || c.clientID;
                  const managed = Boolean(r.item.managedNodeId || c.managedNodeId);
                  return (
                    <tr key={k} className={managed ? 'row-muted' : ''}>
                      <td>
                        <input type="checkbox" disabled={managed} checked={!managed && r.checked} onChange={(e) => toggleRow(k, e.target.checked)} />
                      </td>
                      <td>
                        <div className="mono font-medium">{c.clientID || '-'}</div>
                        {c.user && <div className="text-xs text-muted">user: {c.user}</div>}
                      </td>
                      <td>
                        <div>{c.hostname || '-'}</div>
                        <div className="mono text-xs text-muted">{c.clientIP || '-'}</div>
                      </td>
                      <td><StatusBadge status={c.online ? 'online' : 'offline'} label={c.online ? '在线' : '离线'} /></td>
                      <td className="mono">{r.item.proxyCount}</td>
                      <td>
                        <div className="flex flex-wrap gap-4" style={{ maxWidth: 130 }}>
                          {r.item.remotePorts.slice(0, 4).map((p) => <span key={p} className="port-chip mono">:{p}</span>)}
                          {r.item.remotePorts.length > 4 && <span className="text-xs text-muted">+{r.item.remotePorts.length - 4}</span>}
                        </div>
                      </td>
                      <td>
                        <input
                          className="input input-sm font-mono"
                          value={r.endpoint}
                          onChange={(e) =>
                            setRows((prev) =>
                              prev.map((row) =>
                                (row.item.client.key || row.item.client.clientID) === k
                                  ? { ...row, endpoint: e.target.value, touched: true }
                                  : row,
                              ),
                            )
                          }
                          placeholder="http://IP:7400"
                        />
                      </td>
                      <td>
                        {managed ? (
                          <Badge variant="teal" title={r.item.managedNodeName || c.managedNodeName}>已纳管</Badge>
                        ) : r.checked ? (
                          <Badge variant="amber">待接入</Badge>
                        ) : (
                          <span className="text-xs text-muted">未选择</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )
      )}

      <div className="divider my-16" />
      <div className="discover-cred-box">
        <div className="form-section-title">统一凭据与纳管参数</div>
        <div className="grid-3">
          <Field label="统一 frpc Admin 用户名">
            <input className="input font-mono" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="admin" />
          </Field>
          <Field label="统一 frpc Admin 密码" hint="若各客户端密码一致可统一填写">
            <input type="password" className="input font-mono" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="webServer.password" autoComplete="new-password" />
          </Field>
          <Field label="纳管标签">
            <TagInput tags={tags} onChange={setTags} suggestions={['自动发现', '边缘站点', '分支门店']} />
          </Field>
        </div>
        <div className="flex items-center justify-between mt-10 flex-wrap gap-10">
          <Toggle checked={autoProbe} onChange={setAutoProbe} label="保存前测试连通性" description="开启后导入时立即探测 frpc 管理端" />
          {hasFetched && selectableRows.length === 0 && (
            <span className="text-sm text-amber flex items-center gap-6"><Info size={14} /> 当前列表中的客户端均已纳管，无需重复接入</span>
          )}
          <span className="text-xs text-muted flex items-center gap-5">
            {autoProbe ? <CheckCircle2 size={12} className="text-teal" /> : <XCircle size={12} />} 目标 frpc 需开启 webServer 并放通网络访问
          </span>
        </div>
      </div>
    </Modal>
  );
}
