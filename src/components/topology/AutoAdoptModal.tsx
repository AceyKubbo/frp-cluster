import React, { useMemo, useState } from 'react';
import { Cable, CheckCircle2, XCircle, AlertTriangle, Info, Zap, RefreshCw } from 'lucide-react';
import type { AutoAdoptItem, AutoAdoptResult, NodeDto } from '../../../shared/types';
import { post } from '../../api/client';
import { Modal, Field, Spinner, Badge } from '../ui';
import { useToast } from '../../context/AppContext';
import { errMsg } from '../../utils/format';

function statusMeta(item: AutoAdoptItem): { label: string; variant: 'teal' | 'amber' | 'red' | 'outline' } {
  if (item.status === 'adopted') return { label: '已自动纳管', variant: 'teal' };
  if (item.status === 'unreachable') return { label: '网络不可达', variant: 'amber' };
  if (item.status === 'offline') return { label: '客户端离线', variant: 'outline' };
  return { label: '纳管失败', variant: 'red' };
}

export function AutoAdoptModal({
  nodes,
  defaultFrpsId,
  onClose,
  onDone,
}: {
  nodes: NodeDto[];
  defaultFrpsId?: string;
  onClose: () => void;
  onDone?: () => void;
}) {
  const toast = useToast();
  const frpsList = useMemo(() => nodes.filter((n) => n.kind === 'frps'), [nodes]);
  const [frpsId, setFrpsId] = useState(defaultFrpsId || '');
  const [webServerPort, setWebServerPort] = useState('7400');
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [timeoutMs, setTimeoutMs] = useState('4000');
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<AutoAdoptResult | null>(null);

  const runAutoAdopt = async () => {
    setRunning(true);
    try {
      const res = await post<AutoAdoptResult>('/nodes/auto-adopt', {
        ...(frpsId ? { frpsNodeId: frpsId } : {}),
        webServerPort: Number(webServerPort) || 7400,
        username: username.trim(),
        password,
        timeoutMs: Number(timeoutMs) || 4000,
      });
      setResult(res);
      if (res.adopted > 0) {
        toast.success(
          '自动纳管完成',
          `已探测 ${res.total} 个未纳管客户端，成功纳管 ${res.adopted} 个（优先尝试局域网地址）`,
        );
        onDone?.();
      } else {
        toast.info(
          '未发现可达客户端',
          res.total > 0 ? `已探测 ${res.total} 个客户端，均不可达或离线` : '当前没有未纳管的 frpc 客户端',
        );
      }
    } catch (err) {
      toast.error('自动纳管失败', errMsg(err));
    } finally {
      setRunning(false);
    }
  };

  return (
    <Modal
      title="自动拓扑纳管"
      subtitle="扫描 frps 上报但尚未纳管的 frpc 客户端：优先尝试其局域网地址，网络可达即自动纳管；不可达时回退到 frps 管理隧道"
      onClose={onClose}
      width={760}
      footer={
        <div className="modal-footer-split">
          <div className="text-sm text-muted">
            {result
              ? `探测 ${result.total} 个 · 已纳管 ${result.adopted} · 不可达 ${result.unreachable}`
              : '需要 frpc 已开启 webServer（默认端口 7400）'}
          </div>
          <div className="flex items-center gap-10">
            <button type="button" className="btn btn-outline" onClick={onClose}>关闭</button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={running}
              onClick={() => void runAutoAdopt()}
            >
              {running ? <Spinner size={14} /> : <Zap size={14} />}
              {result ? '重新探测并纳管' : '开始自动纳管'}
            </button>
          </div>
        </div>
      }
    >
      <div className="discover-source-card">
        <div className="grid-3">
          <Field label="来源 frps 节点" hint="留空则扫描所有已纳管 frps">
            <select className="select" value={frpsId} onChange={(e) => setFrpsId(e.target.value)}>
              <option value="">全部 frps 节点</option>
              {frpsList.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name} · {n.clusterName}
                </option>
              ))}
            </select>
          </Field>
          <Field label="frpc 本地 webServer 端口" hint="用于拼接局域网地址 http://<clientIP>:端口">
            <input
              className="input font-mono"
              value={webServerPort}
              onChange={(e) => setWebServerPort(e.target.value.replace(/[^\d]/g, ''))}
              placeholder="7400"
            />
          </Field>
          <Field label="探测超时（ms）" hint="单个候选地址的 HTTP 超时">
            <input
              className="input font-mono"
              value={timeoutMs}
              onChange={(e) => setTimeoutMs(e.target.value.replace(/[^\d]/g, ''))}
              placeholder="4000"
            />
          </Field>
        </div>
        <div className="grid-2 mt-10">
          <Field label="统一 frpc Admin 用户名">
            <input className="input font-mono" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="admin" />
          </Field>
          <Field label="统一 frpc Admin 密码" hint="留空表示尝试无密码访问">
            <input
              type="password"
              className="input font-mono"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="webServer.password"
              autoComplete="new-password"
            />
          </Field>
        </div>
        <div className="text-xs text-muted mt-10 flex items-start gap-6">
          <Info size={14} className="text-teal mt-2" style={{ flexShrink: 0 }} />
          <span>
            对每个未纳管客户端，先探测 <code className="mono">http://&lt;frps 上报的局域网 clientIP&gt;:&lt;端口&gt;</code>；
            若面板与 frpc 网络互通且认证通过则立即纳入管理。网络不可通时自动尝试经 frps 的管理隧道地址，不采用动态公网 clientIP 作为隧道地址。
          </span>
        </div>
      </div>

      {running && (
        <div className="page-loading" style={{ padding: '28px 0' }}>
          <Spinner size={22} className="text-teal" />
          <span>正在逐个探测未纳管 frpc 的局域网地址与管理隧道…</span>
        </div>
      )}

      {result && !running && (
        <div className="mt-14">
          <div className="flex items-center gap-16 flex-wrap">
            <span className="font-semibold">本次自动纳管结果</span>
            <Badge variant="teal">已纳管 {result.adopted}</Badge>
            <Badge variant={result.unreachable > 0 ? 'amber' : 'outline'}>不可达 {result.unreachable}</Badge>
            {result.failed > 0 && <Badge variant="red">失败 {result.failed}</Badge>}
          </div>
          {result.items.length === 0 ? (
            <div className="text-sm text-muted mt-12">当前没有未纳管的 frpc 客户端。</div>
          ) : (
            <div className="table-wrap mt-12" style={{ maxHeight: 320, overflow: 'auto' }}>
              <table className="table compact-table">
                <thead>
                  <tr>
                    <th>客户端</th>
                    <th>局域网地址 / 候选探测</th>
                    <th>结果</th>
                  </tr>
                </thead>
                <tbody>
                  {result.items.map((item, idx) => {
                    const meta = statusMeta(item);
                    return (
                      <tr key={`${item.clientId || item.hostname || 'client'}-${idx}`}>
                        <td>
                          <div className="mono font-medium">{item.clientId || item.hostname || '-'}</div>
                          <div className="text-xs text-muted mono">{item.clientIP || '-'}</div>
                        </td>
                        <td>
                          {item.endpoint && (
                            <div className="text-xs mono">{item.endpoint}</div>
                          )}
                          <div className="text-xs text-muted mt-4">
                            {item.attempts.length === 0
                              ? item.message
                              : item.attempts
                                  .map((a) => `${a.source === 'frpc-lan' ? '局域网' : a.source} ${a.endpoint} ${a.ok ? `✓${a.latencyMs != null ? ` ${a.latencyMs}ms` : ''}` : `✗ ${a.message}`}`)
                                  .join('；')}
                          </div>
                        </td>
                        <td>
                          <Badge variant={meta.variant}>
                            {item.status === 'adopted' && <CheckCircle2 size={11} />}
                            {item.status === 'unreachable' && <AlertTriangle size={11} />}
                            {item.status === 'offline' && <Info size={11} />}
                            {item.status === 'failed' && <XCircle size={11} />}
                            {meta.label}
                          </Badge>
                          {item.status === 'adopted' && (
                            <div className="text-xs text-teal mt-4">{item.source === 'frpc-lan' ? '局域网直连' : 'frps 隧道直连'}</div>
                          )}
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

      {!result && !running && (
        <div className="text-xs text-muted mt-14 flex items-center gap-6">
          <Cable size={14} className="text-teal" />
          <span>点击「开始自动纳管」后会实际创建已纳管 frpc 节点；未通过探测的客户端不会留下脏数据。</span>
        </div>
      )}
    </Modal>
  );
}
