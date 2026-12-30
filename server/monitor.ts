import type { DatabaseSync } from 'node:sqlite';
import type { NodeDto, NodeSummary } from '../shared/types.js';
import { HttpError } from './errors.js';
import {
  allSql,
  getNodeDto,
  getNodeRaw,
  getNodeStateRow,
  getSettings,
  getSql,
  insertMetricSample,
  jsonParse,
  nowIso,
  rowToConnInput,
  runSql,
  upsertNodeState,
  uuid,
  type NodeConnInput,
} from './db.js';
import type { SseHub } from './events.js';
import { collectNodeRuntime, isDemoConn, readNodeConfigService, type RuntimeWithSummary } from './frp/service.js';
import { extractFrpcTopologyFromConfig } from './toml.js';
import { cleanHostInput } from '../shared/frpcAdmin.js';

function normalizeMatchHost(raw: unknown): string {
  return cleanHostInput(String(raw || '')).replace(/\.$/, '').toLowerCase();
}

function frpsEffectivePort(row: any, serverInfo: any): number {
  const infoPort = Number(serverInfo?.bindPort ?? serverInfo?.bind_port ?? 0);
  if (Number.isFinite(infoPort) && infoPort > 0) return Math.trunc(infoPort);
  const rowPort = Number(row?.server_port);
  if (Number.isFinite(rowPort) && rowPort > 0) return Math.trunc(rowPort);
  return 7000;
}

function frpsMatchesConfigEndpoint(row: any, serverInfo: any, host: string, port: number): boolean {
  if (!host || frpsEffectivePort(row, serverInfo) !== port) return false;
  const candidates = [
    normalizeMatchHost(row.server_addr),
    normalizeMatchHost(cleanHostInput(String(row.endpoint || ''))),
  ];
  if (Number(row.ssh_enabled)) candidates.push(normalizeMatchHost(row.ssh_host));
  if (serverInfo?.serverAddr) candidates.push(normalizeMatchHost(serverInfo.serverAddr));
  if (serverInfo?.server_addr) candidates.push(normalizeMatchHost(serverInfo.server_addr));
  return candidates.some((c) => c !== '' && c === host);
}

export function upsertActiveAlert(
  db: DatabaseSync,
  params: {
    nodeId: string | null;
    nodeName: string | null;
    dedupeKey: string;
    severity: 'critical' | 'warning' | 'info';
    title: string;
    message: string;
  },
): { changed: boolean; id: string } {
  const now = nowIso();
  const existing = getSql<any>(
    db,
    "SELECT * FROM alerts WHERE dedupe_key = ? AND status != 'resolved' ORDER BY rowid DESC LIMIT 1",
    params.dedupeKey,
  );
  if (existing) {
    if (existing.message !== params.message || existing.severity !== params.severity || existing.title !== params.title) {
      runSql(
        db,
        'UPDATE alerts SET message = ?, severity = ?, title = ?, updated_at = ?, node_name = COALESCE(?, node_name) WHERE id = ?',
        params.message,
        params.severity,
        params.title,
        now,
        params.nodeName,
        existing.id,
      );
      return { changed: true, id: existing.id };
    }
    return { changed: false, id: existing.id };
  }
  const id = uuid();
  runSql(
    db,
    `INSERT INTO alerts (id, node_id, node_name, dedupe_key, severity, title, message, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    id,
    params.nodeId,
    params.nodeName,
    params.dedupeKey,
    params.severity,
    params.title,
    params.message,
    now,
    now,
  );
  return { changed: true, id };
}

export function resolveAlertsByDedupe(db: DatabaseSync, dedupeKeys: string[]): boolean {
  if (!dedupeKeys.length) return false;
  const now = nowIso();
  let changed = false;
  for (const key of dedupeKeys) {
    const r = runSql(
      db,
      "UPDATE alerts SET status = 'resolved', resolved_at = ?, updated_at = ? WHERE dedupe_key = ? AND status != 'resolved'",
      now,
      now,
      key,
    );
    if (Number((r as any)?.changes || 0) > 0) changed = true;
  }
  return changed;
}

export interface RefreshNodeResult {
  node: NodeDto;
  ok: boolean;
  message: string;
  data?: RuntimeWithSummary;
}

export class MonitorService {
  private db: DatabaseSync;
  private hub: SseHub;
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private stopped = false;
  private refreshAllPromise: Promise<{ total: number; ok: number; failed: number }> | null = null;
  private inFlightNodes = new Map<string, Promise<RefreshNodeResult>>();

  constructor(db: DatabaseSync, hub: SseHub) {
    this.db = db;
    this.hub = hub;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    const initial = setTimeout(() => {
      void this.refreshAll(6).catch(() => {});
    }, 50);
    initial.unref?.();
    this.scheduleNext();
  }

  private scheduleNext(): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    const settings = getSettings(this.db);
    const intervalMs = Math.min(3600, Math.max(5, Number(settings.pollIntervalSec) || 15)) * 1000;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refreshAll(6)
        .catch(() => {})
        .finally(() => {
          if (!this.stopped) this.scheduleNext();
        });
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  cleanupMetrics(): number {
    const settings = getSettings(this.db);
    const retentionMs = Math.max(1, Number(settings.metricsRetentionHours) || 72) * 3600_000;
    const cutoff = new Date(Date.now() - retentionMs).toISOString();
    const r = runSql(this.db, 'DELETE FROM metric_samples WHERE ts < ?', cutoff);
    return Number((r as any)?.changes || 0);
  }

  refreshAll(concurrency = 6): Promise<{ total: number; ok: number; failed: number }> {
    if (this.refreshAllPromise) return this.refreshAllPromise;
    this.refreshAllPromise = (async () => {
      const rows = this.db
        .prepare('SELECT id FROM nodes ORDER BY created_at ASC, rowid ASC')
        .all() as Array<{ id: string }>;
      let ok = 0;
      let failed = 0;
      const list = rows.map((r) => r.id);
      let cursor = 0;
      const worker = async () => {
        while (cursor < list.length) {
          const id = list[cursor++];
          try {
            const res = await this.refreshNode(id, { broadcast: false });
            if (res.ok) ok++;
            else failed++;
          } catch {
            failed++;
          }
        }
      };
      const workers = Array.from({ length: Math.min(Math.max(1, concurrency), Math.max(1, list.length)) }, () => worker());
      await Promise.all(workers);
      try {
        this.cleanupMetrics();
      } catch {
        // ignore
      }
      this.hub.broadcast('nodes');
      this.hub.broadcast('overview');
      this.hub.broadcast('alerts');
      return { total: list.length, ok, failed };
    })().finally(() => {
      this.refreshAllPromise = null;
    });
    return this.refreshAllPromise;
  }

  refreshNode(nodeId: string, opts: { broadcast?: boolean } = {}): Promise<RefreshNodeResult> {
    const existing = this.inFlightNodes.get(nodeId);
    if (existing) return existing;
    const p = this.doRefreshNode(nodeId, opts).finally(() => {
      this.inFlightNodes.delete(nodeId);
    });
    this.inFlightNodes.set(nodeId, p);
    return p;
  }

  private computeRates(
    conn: ReturnType<typeof rowToConnInput>,
    nodeId: string,
    summary: NodeSummary,
    nowMs: number,
  ): { trafficIn: number; trafficOut: number; rateIn: number; rateOut: number } {
    const trafficIn = Math.round(summary.trafficIn || summary.todayTrafficIn || 0);
    const trafficOut = Math.round(summary.trafficOut || summary.todayTrafficOut || 0);
    const prevSample = getSql<any>(
      this.db,
      'SELECT ts, traffic_in, traffic_out FROM metric_samples WHERE node_id = ? ORDER BY ts DESC, id DESC LIMIT 1',
      nodeId,
    );
    let rateIn = 0;
    let rateOut = 0;
    if (prevSample) {
      const prevMs = Date.parse(prevSample.ts);
      const dtSec = (nowMs - prevMs) / 1000;
      if (Number.isFinite(dtSec) && dtSec >= 1) {
        const dIn = trafficIn - Number(prevSample.traffic_in || 0);
        const dOut = trafficOut - Number(prevSample.traffic_out || 0);
        rateIn = dIn >= 0 ? Math.round(dIn / dtSec) : 0;
        rateOut = dOut >= 0 ? Math.round(dOut / dtSec) : 0;
        if ((dIn < 0 || dOut < 0) && isDemoConn(conn)) {
          rateIn = summary.rateIn || rateIn;
          rateOut = summary.rateOut || rateOut;
        }
        return { trafficIn, trafficOut, rateIn, rateOut };
      }
    }
    if (isDemoConn(conn)) {
      rateIn = summary.rateIn || Math.round(trafficIn / 86400);
      rateOut = summary.rateOut || Math.round(trafficOut / 86400);
    }
    return { trafficIn, trafficOut, rateIn, rateOut };
  }

  private async reconcileFrpcUpstream(nodeId: string, conn: NodeConnInput): Promise<boolean> {
    if (conn.kind !== 'frpc') return false;
    let cfg: { content: string };
    try {
      cfg = await readNodeConfigService(this.db, conn);
    } catch {
      return false;
    }
    const content = String(cfg?.content || '');
    if (!content.trim()) return false;
    const info = extractFrpcTopologyFromConfig(content);
    const cfgAddr = String(info.serverAddr || '').trim();
    const cfgHost = normalizeMatchHost(cfgAddr);
    if (!cfgHost) return false;
    const cfgPort =
      Number.isInteger(info.serverPort) && info.serverPort >= 1 && info.serverPort <= 65535
        ? info.serverPort
        : 7000;
    const cfgClientId = String(info.clientId || '').trim();

    const nodeRow = getNodeRaw(this.db, nodeId);
    if (!nodeRow) return false;
    const frpsRows = allSql<any>(
      this.db,
      `SELECT n.*, s.server_info_json AS st_server_info_json, s.status AS st_status
       FROM nodes n LEFT JOIN node_states s ON s.node_id = n.id
       WHERE n.kind = 'frps'`,
    );
    const matched: Array<{ id: string; clusterId: string; status: string }> = [];
    for (const r of frpsRows) {
      const serverInfo = jsonParse<Record<string, any> | null>(r.st_server_info_json, null);
      if (frpsMatchesConfigEndpoint(r, serverInfo, cfgHost, cfgPort)) {
        matched.push({
          id: String(r.id || ''),
          clusterId: String(r.cluster_id || ''),
          status: String(r.st_status || ''),
        });
      }
    }
    if (matched.length === 0) return false;
    const currentUpstream = String(nodeRow.upstream_node_id || '');
    const nodeCluster = String(nodeRow.cluster_id || '');
    const chosen =
      matched.length === 1
        ? matched[0]
        : matched.find((m) => currentUpstream && m.id === currentUpstream) ||
          matched.find((m) => m.clusterId === nodeCluster) ||
          matched.find((m) => m.status === 'online') ||
          matched[0];
    const curAddr = String(nodeRow.server_addr || '');
    const curPortRaw = nodeRow.server_port === null || nodeRow.server_port === undefined ? null : Number(nodeRow.server_port);
    const curPort = curPortRaw !== null && Number.isFinite(curPortRaw) ? curPortRaw : null;
    const curClient = String(nodeRow.client_id || '');
    const targetClient = cfgClientId || curClient;
    const changed =
      currentUpstream !== chosen.id ||
      curAddr !== cfgAddr ||
      curPort !== cfgPort ||
      curClient !== targetClient;
    if (!changed) return false;
    runSql(
      this.db,
      'UPDATE nodes SET upstream_node_id = ?, server_addr = ?, server_port = ?, client_id = ?, updated_at = ? WHERE id = ?',
      chosen.id,
      cfgAddr,
      cfgPort,
      targetClient,
      nowIso(),
      nodeId,
    );
    return true;
  }

  private async doRefreshNode(
    nodeId: string,
    opts: { broadcast?: boolean },
  ): Promise<RefreshNodeResult> {
    const row = getNodeRaw(this.db, nodeId);
    if (!row) throw new HttpError(404, '节点不存在');
    const conn = rowToConnInput(this.db, row);
    const shouldBroadcast = opts.broadcast !== false;

    try {
      const runtime = await collectNodeRuntime(this.db, conn);
      if (conn.kind === 'frpc') {
        try {
          await this.reconcileFrpcUpstream(nodeId, conn);
        } catch {
          // 配置文件读取失败时保持原有拓扑关联，不影响节点探测
        }
      }
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const prevState = getNodeStateRow(this.db, nodeId);
      const rates = this.computeRates(conn, nodeId, runtime.summary, nowMs);
      const summary: NodeSummary = {
        ...runtime.summary,
        trafficIn: rates.trafficIn,
        trafficOut: rates.trafficOut,
        rateIn: rates.rateIn,
        rateOut: rates.rateOut,
      };
      const status = runtime.status === 'offline' ? 'offline' : runtime.status;

      upsertNodeState(this.db, nodeId, {
        status,
        latencyMs: runtime.latencyMs,
        version: runtime.version || prevState?.version || '',
        lastSeenAt: now,
        checkedAt: now,
        error: '',
        capabilities: runtime.capabilities,
        summary,
        serverInfo: runtime.serverInfo,
        proxies: runtime.proxies,
        visitors: runtime.visitors,
        clients: runtime.clients,
        storeProxies: runtime.storeProxies,
      });

      insertMetricSample(this.db, {
        nodeId,
        ts: now,
        trafficIn: rates.trafficIn,
        trafficOut: rates.trafficOut,
        rateIn: rates.rateIn,
        rateOut: rates.rateOut,
        curConns: summary.curConns,
        clientCount: summary.clientCount,
        proxyOnline: summary.proxyOnline,
        proxyTotal: summary.proxyTotal,
      });

      let alertsChanged = false;
      if (status === 'online') {
        alertsChanged = resolveAlertsByDedupe(this.db, [
          `node-offline-${nodeId}`,
          `node-degraded-${nodeId}`,
        ]);
      } else if (status === 'degraded') {
        alertsChanged = resolveAlertsByDedupe(this.db, [`node-offline-${nodeId}`]);
        const errProxies = runtime.proxies.filter(
          (p) => p.err || /error/i.test(p.status),
        );
        const parts: string[] = [];
        if (errProxies.length) {
          const sample = errProxies.slice(0, 3).map((p) => `${p.name}(${p.err || p.status})`).join('；');
          parts.push(`${errProxies.length} 个代理异常：${sample}`);
        }
        if (runtime.latencyMs > 2000) parts.push(`管理接口延迟偏高（${runtime.latencyMs}ms）`);
        const r = upsertActiveAlert(this.db, {
          nodeId,
          nodeName: conn.name || nodeId,
          dedupeKey: `node-degraded-${nodeId}`,
          severity: 'warning',
          title: '节点运行降级',
          message: parts.join('；') || '节点部分指标异常，请检查代理状态',
        });
        alertsChanged = alertsChanged || r.changed;
      }

      if (shouldBroadcast) {
        this.hub.broadcast('nodes');
        this.hub.broadcast('overview');
        if (alertsChanged) this.hub.broadcast('alerts');
      }
      const node = getNodeDto(this.db, nodeId)!;
      return { node, ok: true, message: status === 'degraded' ? '探测成功（节点存在降级代理）' : '探测成功', data: runtime };
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)) || '未知连接错误';
      const now = nowIso();
      const prevStateSummary = getNodeStateRow(this.db, nodeId);
      const prevSummary = jsonParse<Partial<NodeSummary>>(prevStateSummary?.summary_json, {});
      upsertNodeState(this.db, nodeId, {
        status: 'offline',
        latencyMs: null,
        checkedAt: now,
        error: msg,
        summary: { ...prevSummary, rateIn: 0, rateOut: 0, curConns: 0 },
      });

      const prevSample = getSql<any>(
        this.db,
        'SELECT traffic_in, traffic_out FROM metric_samples WHERE node_id = ? ORDER BY ts DESC, id DESC LIMIT 1',
        nodeId,
      );
      insertMetricSample(this.db, {
        nodeId,
        ts: now,
        trafficIn: Number(prevSample?.traffic_in || 0),
        trafficOut: Number(prevSample?.traffic_out || 0),
        rateIn: 0,
        rateOut: 0,
        curConns: 0,
        proxyOnline: 0,
        proxyTotal: 0,
      });

      upsertActiveAlert(this.db, {
        nodeId,
        nodeName: conn.name || nodeId,
        dedupeKey: `node-offline-${nodeId}`,
        severity: 'critical',
        title: '节点离线',
        message: msg,
      });
      if (shouldBroadcast) {
        this.hub.broadcast('nodes');
        this.hub.broadcast('alerts');
        this.hub.broadcast('overview');
      }
      const node = getNodeDto(this.db, nodeId)!;
      return { node, ok: false, message: msg };
    }
  }

  recordObservation(
    nodeId: string,
    status: NodeDto['status'],
    runtime: { summary: Partial<NodeSummary>; latencyMs: number; version?: string },
    error = '',
  ): void {
    // 用于详情页读取实时数据后轻量更新缓存（不覆盖已有快照字段）
    const prev = getNodeStateRow(this.db, nodeId);
    const prevSummary = prev ? jsonParse<Partial<NodeSummary>>(prev.summary_json, {}) : {};
    upsertNodeState(this.db, nodeId, {
      status,
      latencyMs: runtime.latencyMs,
      version: runtime.version || prev?.version || '',
      lastSeenAt: status === 'offline' ? prev?.last_seen_at || null : nowIso(),
      checkedAt: nowIso(),
      error,
      summary: { ...prevSummary, ...runtime.summary },
    });
  }
}
