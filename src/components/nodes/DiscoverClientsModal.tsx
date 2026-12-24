import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Cable,
  Search,
  CheckCircle2,
  XCircle,
  Info,
  Link2,
  RefreshCw,
  ShieldCheck,
  AlertTriangle,
  Zap,
} from 'lucide-react';
import type { AdminEndpointCandidate, DiscoveredClient, ImportResult, NodeDetailDto, NodeDto } from '../../../shared/types';
import { isValidAdminEndpointUrl, renderAdminAddressTemplate, resolveFrpsDialHost } from '../../../shared/frpcAdmin';
import { get, post } from '../../api/client';
import { Modal, Field, Toggle, TagInput, Spinner, Badge, StatusBadge, EmptyState } from '../ui';
import { useToast, useUI } from '../../context/AppContext';
import { errMsg } from '../../utils/format';

interface DiscoverRow {
  item: DiscoveredClient;
  checked: boolean;
  endpoint: string;
  touched: boolean;
  tlsSkipVerify?: boolean;
  probe?: { state: 'testing' | 'ok' | 'fail'; message?: string; latencyMs?: number | null };
}

type DiscoverMode = 'tunnel' | 'template';

function sanitizeName(s: string): string {
  const cleaned = s.trim().replace(/[^\w\-一-龥]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || `frpc-${Math.random().toString(36).slice(2, 7)}`;
}

const TEMPLATE_PLACEHOLDERS = ['{{frpsHost}}', '{{adminPort}}', '{{clientIP}}', '{{hostname}}', '{{clientID}}', '{{webServerPort}}'];

function isRowManaged(item: DiscoveredClient): boolean {
  return Boolean(item.managedNodeId || item.client.managedNodeId);
}

function defaultCheckedFor(item: DiscoveredClient, mode: DiscoverMode): boolean {
  if (isRowManaged(item)) return false;
  if (mode === 'tunnel') return Boolean(item.directlyAdoptable && item.suggestedEndpoint);
  return Boolean(
    item.client.online &&
      item.suggestedEndpoint &&
      !item.usesClientIP &&
      isValidAdminEndpointUrl(item.suggestedEndpoint),
  );
}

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
  const [mode, setMode] = useState<DiscoverMode>('tunnel');
  const [webServerPort, setWebServerPort] = useState('7400');
  const [frpsHostOverride, setFrpsHostOverride] = useState('');
  const [template, setTemplate] = useState('http://{{clientIP}}:7400');
  const [resolvedFrpsHost, setResolvedFrpsHost] = useState('');

  const [loadingFrps, setLoadingFrps] = useState(true);
  const [discovering, setDiscovering] = useState(false);
  const [rows, setRows] = useState<DiscoverRow[]>([]);
  const [hasFetched, setHasFetched] = useState(false);

  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [tags, setTags] = useState<string[]>(['自动发现']);
  const [autoProbe, setAutoProbe] = useState(true);
  const [skipUnreachable, setSkipUnreachable] = useState(true);
  const [importing, setImporting] = useState(false);
  const [probingSelected, setProbingSelected] = useState(false);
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

  const effectiveFrpsHost = useMemo(() => {
    if (resolvedFrpsHost) return resolvedFrpsHost;
    if (!frpsNode) return '';
    return resolveFrpsDialHost({
      frpsEndpoint: frpsNode.endpoint,
      frpsServerAddr: frpsNode.serverAddr,
      frpsHostOverride,
    });
  }, [resolvedFrpsHost, frpsNode, frpsHostOverride]);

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
      const body: Record<string, unknown> = {
        frpsNodeId: frpsId,
        webServerPort: Number(webServerPort) || 7400,
        frpsHostOverride: frpsHostOverride.trim(),
      };
      if (mode === 'template') {
        body.addressTemplate = template.trim();
      }
      const res = await post<{ clients: DiscoveredClient[]; frpsHost?: string }>('/nodes/discover', body);
      const list = res.clients || [];
      if (res.frpsHost) setResolvedFrpsHost(res.frpsHost);
      setRows(
        list.map((item) => {
          const best = item.adminCandidates?.[0];
          return {
            item,
            checked: defaultCheckedFor(item, mode),
            endpoint: item.suggestedEndpoint || '',
            touched: false,
            tlsSkipVerify: best?.tlsSkipVerify,
          };
        }),
      );
      setHasFetched(true);
      if (!list.length) {
        toast.info('未发现客户端', '该 frps 的 /api/clients 返回为空或不可访问');
      } else {
        const ready = list.filter((x) => defaultCheckedFor(x, mode)).length;
        const managed = list.filter((x) => isRowManaged(x)).length;
        const tunnelCount = list.filter((x) => x.viaFrps && x.suggestedEndpoint).length;
        toast.success(
          `拉取到 ${list.length} 个客户端`,
          `经 frps 隧道可直连 ${tunnelCount} 个 · 默认勾选 ${ready} 个 · 已纳管 ${managed} 个（默认不使用动态公网 IP）`,
        );
      }
    } catch (err) {
      toast.error('客户端发现失败', errMsg(err));
    } finally {
      setDiscovering(false);
    }
  };

  const applyTemplateToUnmodified = () => {
    if (mode === 'tunnel') {
      void runDiscover();
      return;
    }
    const usesClientIP = /\{\{\s*clientIP\s*\}\}/.test(template);
    const wp = Number(webServerPort) || 7400;
    setRows((prev) =>
      prev.map((r) => {
        if (r.touched || isRowManaged(r.item)) return r;
        const best = r.item.adminCandidates?.[0];
        const nextEp = renderAdminAddressTemplate(template, {
          client: r.item.client,
          frpsHost: effectiveFrpsHost || '127.0.0.1',
          webServerPort: wp,
          adminRemotePort: best?.remotePort,
        });
        const valid = isValidAdminEndpointUrl(nextEp);
        return {
          ...r,
          endpoint: valid ? nextEp : '',
          probe: undefined,
          checked: !isRowManaged(r.item) && r.item.client.online && valid && !usesClientIP,
        };
      }),
    );
    toast.info('已应用地址模板', usesClientIP ? '注意：当前模板包含 {{clientIP}}，相关行未默认勾选' : '未手动修改过的行已按新模板重算');
  };

  const selectableRows = rows.filter((r) => !isRowManaged(r.item) && Boolean(r.endpoint.trim()));
  const selectedRows = rows.filter((r) => r.checked && !isRowManaged(r.item));
  const selectedCount = selectedRows.length;
  const allSelectableChecked = selectableRows.length > 0 && selectableRows.every((r) => r.checked);
  const tunnelReadyCount = rows.filter((r) => !isRowManaged(r.item) && r.item.viaFrps && r.item.suggestedEndpoint && r.item.client.online).length;

  const updateRow = (key: string, updater: (r: DiscoverRow) => DiscoverRow) => {
    setRows((prev) => prev.map((row) => ((row.item.client.key || row.item.client.clientID) === key ? updater(row) : row)));
  };

  const chooseCandidate = (key: string, cand: AdminEndpointCandidate | undefined) => {
    if (!cand) return;
    updateRow(key, (row) => ({
      ...row,
      endpoint: cand.endpoint,
      touched: false,
      tlsSkipVerify: cand.tlsSkipVerify,
      probe: undefined,
      checked: !isRowManaged(row.item),
    }));
  };

  const submitBatch = async () => {
    const chosen = selectedRows;
    if (!chosen.length || !frpsNode) return;
    const invalid = chosen.filter((r) => !isValidAdminEndpointUrl(r.endpoint));
    if (invalid.length > 0) {
      toast.warning(
        '请检查管理地址',
        `${invalid.slice(0, 3).map((r) => r.item.client.clientID || r.item.client.hostname).join('、')}${invalid.length > 3 ? ` 等 ${invalid.length} 行` : ''} 的管理地址无效（需以 http:// 或 https:// 开头的完整地址）`,
      );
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
      const ep = r.endpoint.trim();
      const matchedCand = r.item.adminCandidates?.find((x) => x.endpoint === ep);
      const itemTags = Array.from(new Set([...tags, ...(matchedCand ? ['frps直连'] : [])]));
      const item: Record<string, unknown> = {
        kind: 'frpc',
        name: sanitizeName(c.clientID || c.hostname || `frpc-${c.key}`),
        clientId: c.clientID || '',
        endpoint: ep,
        clusterId: frpsNode.clusterId,
        serverAddr: fallbackServerAddr,
        serverPort: bindPort,
        upstreamNodeId: frpsNode.id,
        username: username.trim(),
        tags: itemTags,
      };
      if (password) item.password = password;
      if (ep.startsWith('https://')) item.tlsSkipVerify = Boolean(r.tlsSkipVerify);
      return item;
    });

    setImporting(true);
    try {
      const res = await post<ImportResult>('/nodes/import', {
        items,
        autoProbe,
        skipUnreachable: autoProbe && skipUnreachable,
        upsert: true,
      });
      setResult(res);
      bumpNodesVersion();
      onDone?.();
      const byRowKey = new Map<string, (typeof res.results)[number]>();
      for (const r of res.results) {
        const src = chosen[r.index];
        if (src) byRowKey.set(src.item.client.key || src.item.client.clientID, r);
      }
      setRows((prev) =>
        prev.map((r) => {
          const k = r.item.client.key || r.item.client.clientID;
          const ir = byRowKey.get(k);
          if (!ir) return r;
          if (ir.status === 'failed') {
            return { ...r, probe: { state: 'fail' as const, message: ir.error || '接入失败' } };
          }
          const nid = ir.nodeId || r.item.managedNodeId;
          return {
            ...r,
            checked: false,
            probe: { state: 'ok' as const, latencyMs: ir.latencyMs, message: ir.error },
            item: { ...r.item, managedNodeId: nid, managedNodeName: sanitizeName(r.item.client.clientID || r.item.client.hostname || `frpc-${r.item.client.key}`) },
          };
        }),
      );
      if (res.failed === 0) toast.success('批量接入完成', `新增 ${res.created} · 更新 ${res.updated}`);
      else toast.warning('部分客户端接入失败或未通过探测', `成功 ${res.created + res.updated} · 失败/跳过 ${res.failed}`);
    } catch (err) {
      toast.error('批量接入失败', errMsg(err));
    } finally {
      setImporting(false);
    }
  };

  const runPreflight = async () => {
    const targets = selectedRows;
    if (!targets.length) return;
    setProbingSelected(true);
    setRows((prev) =>
      prev.map((r) => (r.checked && !isRowManaged(r.item) ? { ...r, probe: { state: 'testing' } } : r)),
    );
    const queue = [...targets];
    let okCount = 0;
    let failCount = 0;
    const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
      while (queue.length > 0) {
        const cur = queue.shift()!;
        const k = cur.item.client.key || cur.item.client.clientID;
        try {
          const res = await post<{ ok: boolean; message: string; latencyMs?: number | null }>('/nodes/test', {
            kind: 'frpc',
            endpoint: cur.endpoint.trim(),
            username: username.trim(),
            password,
            tlsSkipVerify: Boolean(cur.tlsSkipVerify),
          });
          if (res.ok) okCount++;
          else failCount++;
          updateRow(k, (row) => ({
            ...row,
            probe: res.ok
              ? { state: 'ok', latencyMs: res.latencyMs }
              : { state: 'fail', message: res.message },
          }));
        } catch (err) {
          failCount++;
          updateRow(k, (row) => ({ ...row, probe: { state: 'fail', message: errMsg(err) } }));
        }
      }
    });
    await Promise.all(workers);
    setProbingSelected(false);
    if (failCount === 0) toast.success('预检全部通过', `${okCount} 个管理地址均可从面板直连`);
    else toast.warning('预检发现不可达地址', `通过 ${okCount} · 失败 ${failCount}（可取消勾选失败项或改用其它隧道地址）`);
  };

  return (
    <Modal
      title="从 frps 发现第三方 frpc 客户端"
      subtitle="优先经 frps 上已暴露的 webServer 管理隧道直连纳管，不再默认采用客户端的动态公网出口 IP"
      onClose={onClose}
      width={1040}
      footer={
        <div className="modal-footer-split">
          <div className="text-sm text-muted">
            已勾选 <strong className="text-teal">{selectedCount}</strong> 个待纳管客户端
            {hasFetched && tunnelReadyCount > 0 && (
              <span className="ml-8 text-xs">（当前共 {tunnelReadyCount} 个在线可隧道直连）</span>
            )}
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
              title={selectedCount === 0 && hasFetched ? '请勾选有可用管理地址的客户端' : undefined}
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
        <div className="flex items-center gap-8 mb-12 flex-wrap">
          <button
            type="button"
            className={`btn btn-sm ${mode === 'tunnel' ? 'btn-primary' : 'btn-outline'}`}
            onClick={() => { setMode('tunnel'); setRows([]); setResult(null); setHasFetched(false); }}
          >
            <ShieldCheck size={14} /> 经 frps 隧道直连（推荐）
          </button>
          <button
            type="button"
            className={`btn btn-sm ${mode === 'template' ? 'btn-primary' : 'btn-outline'}`}
            onClick={() => { setMode('template'); setRows([]); setResult(null); setHasFetched(false); }}
          >
            <Link2 size={14} /> 自定义地址模板（内网/VPN）
          </button>
          <span className="text-xs text-muted ml-auto flex items-center gap-4">
            <Info size={12} /> 客户端 webServer 需已开启；隧道模式要求 frpc 将本地 webServer 端口映射到 frps
          </span>
        </div>

        {mode === 'tunnel' ? (
          <div className="grid-3">
            <Field label="来源 frps 节点" required>
              <select
                className="select"
                value={frpsId}
                onChange={(e) => { setFrpsId(e.target.value); setRows([]); setResult(null); setHasFetched(false); }}
                disabled={loadingFrps}
              >
                {frpsList.length === 0 && <option value="">{loadingFrps ? '加载中…' : '暂无已纳管 frps'}</option>}
                {frpsList.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name} · {n.clusterName}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="frpc 本地 webServer 端口" hint="匹配指向该本地端口的隧道；默认 frpc 管理端口 7400">
              <input
                className="input font-mono"
                value={webServerPort}
                onChange={(e) => setWebServerPort(e.target.value.replace(/[^\d]/g, ''))}
                placeholder="7400"
              />
            </Field>
            <Field label="frps 对外入口地址覆盖（可选）" hint="留空自动取面板连接该 frps 的主机地址">
              <div className="input-with-btn">
                <input
                  className="input font-mono"
                  value={frpsHostOverride}
                  onChange={(e) => setFrpsHostOverride(e.target.value)}
                  placeholder={effectiveFrpsHost || '如 hk-frps.example.com'}
                />
                <button type="button" className="btn btn-primary" onClick={runDiscover} disabled={discovering || !frpsId}>
                  {discovering ? <Spinner size={14} /> : <Search size={14} />}
                  拉取客户端
                </button>
              </div>
            </Field>
          </div>
        ) : (
          <>
            <div className="grid-3">
              <Field label="来源 frps 节点" required>
                <select
                  className="select"
                  value={frpsId}
                  onChange={(e) => { setFrpsId(e.target.value); setRows([]); setResult(null); setHasFetched(false); }}
                  disabled={loadingFrps}
                >
                  {frpsList.length === 0 && <option value="">{loadingFrps ? '加载中…' : '暂无已纳管 frps'}</option>}
                  {frpsList.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name} · {n.clusterName}
                    </option>
                  ))}
                </select>
              </Field>
              <Field
                label="管理地址模板（显式自定义）"
                className="col-span-2"
                hint={`当前入口主机：${effectiveFrpsHost || '-'}；支持 {{frpsHost}}（frps 地址）、{{adminPort}}（已识别的管理隧道远端端口）等占位符`}
              >
                <div className="input-with-btn">
                  <input
                    ref={templateInputRef}
                    className="input font-mono"
                    value={template}
                    onChange={(e) => setTemplate(e.target.value)}
                    placeholder="http://{{frpsHost}}:{{adminPort}}"
                  />
                  <button type="button" className="btn btn-primary" onClick={runDiscover} disabled={discovering || !frpsId}>
                    {discovering ? <Spinner size={14} /> : <Search size={14} />}
                    按模板拉取
                  </button>
                </div>
              </Field>
            </div>
            <div className="flex flex-wrap items-center gap-8 mt-8">
              <span className="text-xs text-muted">插入占位符：</span>
              {TEMPLATE_PLACEHOLDERS.map((ph) => (
                <button key={ph} type="button" className="placeholder-chip mono" onClick={() => insertPlaceholder(ph)}>
                  {ph}
                </button>
              ))}
              <button type="button" className="btn btn-ghost btn-xs ml-auto" onClick={applyTemplateToUnmodified} disabled={!rows.length && !template}>
                <Link2 size={12} /> {rows.length ? '应用模板到未修改行' : '预览模板'}
              </button>
            </div>
          </>
        )}

        {mode === 'template' && /\{\{\s*clientIP\s*\}\}/.test(template) && (
          <div className="inline-alert inline-alert-warning mt-12 flex items-center gap-6">
            <AlertTriangle size={14} />
            <span>
              <code className="mono">clientIP</code> 是 frps 看到的客户端出口 IP，公网接入时通常是<strong>动态公网 / NAT 出口地址</strong>，面板无法直接连入。
              含该占位符的行<strong>不会默认勾选</strong>，仅在确认面板与客户端内网互通时使用。
            </span>
          </div>
        )}
        {mode === 'tunnel' && (
          <div className="text-xs text-muted mt-10 flex items-start gap-6">
            <CheckCircle2 size={14} className="text-teal mt-2" style={{ flexShrink: 0 }} />
            <span>
              只会把<strong>指向本地 webServer 端口（或明确命名 frpc-admin/webserver）的 TCP/HTTP/HTTPS 隧道</strong>识别为管理入口；
              普通 SSH/RDP/业务端口隧道不会被误用。找不到管理隧道的客户端管理地址留空、不默认勾选，也不会拿公网 clientIP 凑数。
            </span>
          </div>
        )}
      </div>

      {result && (
        <div className="import-result-banner mt-12">
          <div className="flex items-center gap-16 flex-wrap">
            <span className="font-semibold">最近一次接入结果：</span>
            <Badge variant="teal">新增 {result.created}</Badge>
            <Badge variant="blue">更新 {result.updated}</Badge>
            <Badge variant={result.failed > 0 ? 'red' : 'outline'}>失败/跳过 {result.failed}</Badge>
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
          description="默认只勾选在线、隧道在线且能经 frps 隧道直连的客户端；已纳管客户端自动识别并排除。"
        />
      )}

      {discovering && (
        <div className="page-loading" style={{ padding: '36px 0' }}>
          <Spinner size={22} className="text-teal" />
          <span>正在读取 {frpsNode?.name || 'frps'} 的客户端与代理列表并匹配管理隧道…</span>
        </div>
      )}

      {hasFetched && !discovering && (
        rows.length === 0 ? (
          <EmptyState compact title="该 frps 暂无客户端记录" description="请确认上游 frps 存在已连接的 frpc 客户端，或 frp 版本支持 /api/clients。" />
        ) : (
          <div className="table-wrap mt-12 discover-table-wrap" style={{ maxHeight: 360 }}>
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
                            isRowManaged(r.item) || !r.endpoint.trim() ? r : { ...r, checked },
                          ),
                        );
                      }}
                    />
                  </th>
                  <th>客户端标识</th>
                  <th>主机 / 来源 IP</th>
                  <th>状态</th>
                  <th>隧道端口</th>
                  <th style={{ minWidth: 280 }}>管理地址（经 frps 隧道 / 可编辑）</th>
                  <th>纳管状态</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const c = r.item.client;
                  const k = c.key || c.clientID;
                  const managed = isRowManaged(r.item);
                  const cands = r.item.adminCandidates || [];
                  const activeCand = cands.find((x) => x.endpoint === r.endpoint.trim());
                  const usesIpNow = Boolean(c.clientIP) && r.endpoint.includes(`//${c.clientIP}:`);
                  return (
                    <tr key={k} className={managed ? 'row-muted' : ''}>
                      <td>
                        <input
                          type="checkbox"
                          disabled={managed || !r.endpoint.trim()}
                          checked={!managed && r.checked}
                          onChange={(e) => updateRow(k, (row) => ({ ...row, checked: e.target.checked }))}
                        />
                      </td>
                      <td>
                        <div className="mono font-medium">{c.clientID || '-'}</div>
                        {c.user && <div className="text-xs text-muted">user: {c.user}</div>}
                      </td>
                      <td>
                        <div>{c.hostname || '-'}</div>
                        <div className="mono text-xs text-muted" title="frps 看到的客户端连接来源 IP（动态公网/NAT 出口，不可直接作为管理入口）">
                          {c.clientIP || '-'}
                        </div>
                      </td>
                      <td><StatusBadge status={c.online ? 'online' : 'offline'} label={c.online ? '在线' : '离线'} /></td>
                      <td>
                        <div className="flex flex-wrap gap-4 items-center" style={{ maxWidth: 120 }}>
                          <span className="mono text-xs text-muted" title="客户端代理数">{r.item.proxyCount} 条</span>
                          {r.item.remotePorts.slice(0, 3).map((p) => <span key={p} className="port-chip mono">:{p}</span>)}
                          {r.item.remotePorts.length > 3 && <span className="text-xs text-muted">+{r.item.remotePorts.length - 3}</span>}
                        </div>
                      </td>
                      <td>
                        {cands.length > 0 && (
                          <select
                            className="select select-sm font-mono mb-4"
                            value={activeCand ? activeCand.endpoint : '__custom'}
                            onChange={(e) => {
                              const val = e.target.value;
                              if (val === '__custom') {
                                updateRow(k, (row) => ({ ...row, touched: true }));
                              } else {
                                chooseCandidate(k, cands.find((x) => x.endpoint === val));
                              }
                            }}
                          >
                            {cands.map((cand) => (
                              <option key={cand.endpoint} value={cand.endpoint}>
                                {cand.proxyType.toUpperCase()} · {cand.proxyName} → {cand.endpoint}{cand.proxyOnline ? '' : '（隧道离线）'}
                              </option>
                            ))}
                            {!activeCand && <option value="__custom">自定义地址（下方手动输入）</option>}
                          </select>
                        )}
                        <input
                          className="input input-sm font-mono"
                          value={r.endpoint}
                          onChange={(e) => {
                            const v = e.target.value;
                            updateRow(k, (row) => ({
                              ...row,
                              endpoint: v,
                              touched: true,
                              probe: undefined,
                              checked: v.trim() ? true : false,
                            }));
                          }}
                          placeholder={cands.length ? 'http://frps入口:映射端口' : '无自动管理隧道，请手动填写内网/VPN 地址'}
                        />
                        <div className="flex flex-wrap items-center gap-6 mt-4">
                          {activeCand ? (
                            <Badge variant={activeCand.proxyOnline ? 'teal' : 'amber'}>
                              {activeCand.proxyOnline ? '经 frps 隧道直连' : '隧道当前离线'}
                            </Badge>
                          ) : r.endpoint.trim() ? (
                            <Badge variant={usesIpNow || (r.item.usesClientIP && !r.touched) ? 'amber' : 'outline'}>
                              {usesIpNow || (r.item.usesClientIP && !r.touched) ? '含客户端上报 IP' : '自定义地址'}
                            </Badge>
                          ) : (
                            <span className="text-xs text-amber" title={r.item.adoptNote}>无管理隧道 · 需手动填地址</span>
                          )}
                          {r.probe?.state === 'testing' && <Spinner size={11} className="text-teal" />}
                          {r.probe?.state === 'ok' && (
                            <span className="text-xs text-teal flex items-center gap-3" title={r.probe.message || '探测通过'}>
                              <CheckCircle2 size={11} /> {r.probe.latencyMs != null ? `${r.probe.latencyMs}ms` : '可达'}
                            </span>
                          )}
                          {r.probe?.state === 'fail' && (
                            <span className="text-xs text-danger flex items-center gap-3" title={r.probe.message}>
                              <XCircle size={11} /> 不可达
                            </span>
                          )}
                        </div>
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
            <TagInput tags={tags} onChange={setTags} suggestions={['自动发现', 'frps直连', '边缘站点', '分支门店']} />
          </Field>
        </div>
        <div className="flex flex-col gap-8 mt-10">
          <div className="flex items-center justify-between flex-wrap gap-10">
            <div className="flex items-center gap-20 flex-wrap">
              <Toggle checked={autoProbe} onChange={setAutoProbe} label="保存前测试连通性" description="开启后导入时立即探测 frpc 管理端" />
              <Toggle checked={skipUnreachable} disabled={!autoProbe} onChange={setSkipUnreachable} label="不可达新节点自动跳过" description="探测失败的全新节点自动清理，不留下脏数据" />
            </div>
            <button
              type="button"
              className="btn btn-outline btn-sm"
              disabled={probingSelected || selectedCount === 0}
              onClick={runPreflight}
            >
              {probingSelected ? <Spinner size={13} /> : <Zap size={13} />}
              预检所选连通性 ({selectedCount})
            </button>
          </div>
          <div className="flex items-center justify-between flex-wrap gap-8 text-xs text-muted">
            {hasFetched && rows.every((r) => isRowManaged(r.item)) ? (
              <span className="text-sm text-amber flex items-center gap-6"><Info size={14} /> 当前列表中的客户端均已纳管，无需重复接入</span>
            ) : (
              <span className="flex items-center gap-5">
                {autoProbe ? <CheckCircle2 size={12} className="text-teal" /> : <Info size={12} />}
                面板需能访问 frps 的隧道端口/域名（如安全组放通对应 remotePort）
              </span>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}
