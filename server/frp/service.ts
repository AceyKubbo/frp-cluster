import type { DatabaseSync } from 'node:sqlite';
import type { NodeCapabilities, NodeSummary } from '../../shared/types.js';
import { HttpError } from '../errors.js';
import {
  defaultSummary,
  getNodeStateRow,
  nowIso,
  rowToConnInput,
  runSql,
  upsertNodeState,
  uuid,
  type NodeConnInput,
} from '../db.js';
import {
  readRemoteConfig,
  restartRemoteService,
  writeRemoteConfig,
  type SshConnectOptions,
} from '../ssh.js';
import { assertSafeConfigPath, assertSafeServiceName } from '../ssh.js';
import { stringifyToml, validateToml } from '../toml.js';
import {
  clearOfflineHttp,
  collectFrpcHttp,
  collectFrpsHttp,
  createStoreProxyHttp,
  deleteStoreProxyHttp,
  getStoreProxiesHttp,
  readConfigHttp,
  reloadFrpcHttp,
  stopFrpcHttp,
  testNodeHttp,
  updateStoreProxyHttp,
  writeConfigHttp,
  type FrpRuntimeData,
  type NodeTestResult,
} from './adapter.js';
import {
  collectDemoRuntime,
  createDemoStoreProxy,
  deleteDemoStoreProxy,
  getDemoStoreProxies,
  readDemoConfig,
  runDemoAction,
  testDemoNode,
  updateDemoStoreProxy,
  writeDemoConfig,
} from '../demo.js';

export interface RuntimeWithSummary extends FrpRuntimeData {
  summary: NodeSummary;
}

export function isDemoConn(conn: NodeConnInput): boolean {
  return Boolean(conn.isDemo) || String(conn.endpoint || '').startsWith('demo://');
}

function ensureSummary(raw: Partial<NodeSummary> | undefined): NodeSummary {
  return { ...defaultSummary(), ...(raw || {}) };
}

function deriveRuntimeStatus(kind: 'frps' | 'frpc', proxies: Array<{ status: string; err?: string }>, latencyMs: number, fallback: 'online' | 'degraded' | 'offline'): 'online' | 'degraded' {
  if (kind === 'frpc') {
    const bad = proxies.some(
      (p) => (p.err && p.err.trim() !== '') || /error/i.test(p.status || ''),
    );
    if (bad) return 'degraded';
  }
  if (latencyMs > 2000) return 'degraded';
  return fallback === 'degraded' ? 'degraded' : 'online';
}

export async function collectNodeRuntime(
  db: DatabaseSync,
  conn: NodeConnInput,
): Promise<RuntimeWithSummary> {
  const timeoutMs = Math.min(30000, Math.max(500, Number(conn.timeoutMs || 6000)));
  let timer: NodeJS.Timeout | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`采集超时（${timeoutMs}ms）`));
    }, timeoutMs);
    timer.unref?.();
  });

  try {
    let runtime: FrpRuntimeData;
    if (isDemoConn(conn)) {
      runtime = await Promise.race([collectDemoRuntime(db, conn), timeoutPromise]);
      const summary = ensureSummary((runtime as any).summary);
      const status = runtime.status === 'offline' ? 'offline' : deriveRuntimeStatus(conn.kind, runtime.proxies, runtime.latencyMs, runtime.status);
      return { ...runtime, status, summary };
    }
    runtime =
      conn.kind === 'frps'
        ? await Promise.race([collectFrpsHttp(conn), timeoutPromise])
        : await Promise.race([collectFrpcHttp(conn), timeoutPromise]);
    const summary = ensureSummary((runtime as any).summary);
    const status = deriveRuntimeStatus(conn.kind, runtime.proxies, runtime.latencyMs, runtime.status);
    return { ...runtime, status, summary };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function testConnectionForNode(
  db: DatabaseSync,
  conn: NodeConnInput,
): Promise<NodeTestResult> {
  if (isDemoConn(conn)) {
    try {
      return await testDemoNode(db, conn);
    } catch (err) {
      return {
        ok: false,
        latencyMs: null,
        version: '',
        capabilities: {},
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }
  return testNodeHttp(conn);
}

export function getSshOpts(conn: NodeConnInput): SshConnectOptions {
  let defaultHost = '';
  try {
    defaultHost = new URL(conn.endpoint).hostname;
  } catch {
    defaultHost = '';
  }
  return {
    host: conn.sshHost || defaultHost || '127.0.0.1',
    port: Number(conn.sshPort) || 22,
    username: conn.sshUser || 'root',
    password: conn.sshPassword || undefined,
    privateKey: conn.sshPrivateKey || undefined,
    timeoutMs: 10000,
  };
}

function mapStoreError(err: unknown): never {
  const e = err as any;
  const msg = e instanceof Error ? e.message : String(err);
  if (e instanceof HttpError) throw e;
  if (e?.status === 404) {
    throw new HttpError(422, 'Store 未开启或代理不存在（需确认 frpc 已配置 store.path，且代理名存在）');
  }
  if (e?.status === 409) throw new HttpError(409, msg);
  if (e?.status === 401 || e?.status === 403) throw new HttpError(403, msg);
  throw new HttpError(400, `Store 操作失败：${msg}`);
}

export async function updateNodeCacheQuietly(db: DatabaseSync, conn: NodeConnInput): Promise<void> {
  try {
    const runtime = await collectNodeRuntime(db, conn);
    const prev = getNodeStateRow(db, conn.id);
    const now = nowIso();
    upsertNodeState(db, conn.id, {
      status: prev?.status || runtime.status,
      latencyMs: prev?.latency_ms ?? runtime.latencyMs,
      version: runtime.version || prev?.version || '',
      lastSeenAt: prev?.last_seen_at || now,
      checkedAt: prev?.checked_at || now,
      capabilities: runtime.capabilities,
      summary: runtime.summary,
      serverInfo: runtime.serverInfo,
      proxies: runtime.proxies,
      clients: runtime.clients,
      storeProxies: runtime.storeProxies,
    });
  } catch {
    // 静默失败：变更已生效但刷新缓存失败不影响操作结果
  }
}

export async function getStoreProxiesService(
  db: DatabaseSync,
  conn: NodeConnInput,
): Promise<{ enabled: boolean; proxies: Record<string, unknown>[] }> {
  if (conn.kind !== 'frpc' && !isDemoConn(conn)) {
    // frps 默认不支持 store 管理；仍允许尝试 HTTP 但直接返回未开启
    return { enabled: false, proxies: [] };
  }
  if (isDemoConn(conn)) {
    return getDemoStoreProxies(db, conn);
  }
  try {
    const res = await getStoreProxiesHttp(conn);
    if (res.enabled) {
      upsertNodeState(db, conn.id, {
        status: getNodeStateRow(db, conn.id)?.status || 'online',
        capabilities: { store: true, api: true },
        storeProxies: res.proxies,
      });
    }
    return res;
  } catch (err: any) {
    if (err?.status === 404) return { enabled: false, proxies: [] };
    throw err;
  }
}

export async function createStoreProxyService(
  db: DatabaseSync,
  conn: NodeConnInput,
  proxy: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (conn.kind !== 'frpc' && !isDemoConn(conn)) {
    throw new HttpError(422, 'Store 代理下发仅适用于 frpc 节点');
  }
  if (isDemoConn(conn)) return createDemoStoreProxy(db, conn, proxy);
  try {
    const created = await createStoreProxyHttp(conn, proxy);
    await updateNodeCacheQuietly(db, conn);
    return created;
  } catch (err) {
    mapStoreError(err);
  }
}

export async function updateStoreProxyService(
  db: DatabaseSync,
  conn: NodeConnInput,
  name: string,
  proxy: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (conn.kind !== 'frpc' && !isDemoConn(conn)) {
    throw new HttpError(422, 'Store 代理更新仅适用于 frpc 节点');
  }
  if (isDemoConn(conn)) return updateDemoStoreProxy(db, conn, name, proxy);
  try {
    const updated = await updateStoreProxyHttp(conn, name, proxy);
    await updateNodeCacheQuietly(db, conn);
    return updated;
  } catch (err) {
    mapStoreError(err);
  }
}

export async function deleteStoreProxyService(
  db: DatabaseSync,
  conn: NodeConnInput,
  name: string,
): Promise<void> {
  if (conn.kind !== 'frpc' && !isDemoConn(conn)) {
    throw new HttpError(422, 'Store 代理删除仅适用于 frpc 节点');
  }
  if (isDemoConn(conn)) {
    await deleteDemoStoreProxy(db, conn, name);
    return;
  }
  try {
    await deleteStoreProxyHttp(conn, name);
    await updateNodeCacheQuietly(db, conn);
  } catch (err) {
    mapStoreError(err);
  }
}

export interface ConfigReadResult {
  content: string;
  source: 'api' | 'ssh' | 'demo';
  editable: boolean;
  reason?: string;
}

export async function readNodeConfigService(
  db: DatabaseSync,
  conn: NodeConnInput,
): Promise<ConfigReadResult> {
  if (isDemoConn(conn)) {
    return { content: readDemoConfig(db, conn), source: 'demo', editable: true };
  }
  if (conn.kind === 'frpc') {
    let httpErr: Error | null = null;
    try {
      const content = await readConfigHttp(conn);
      return { content, source: 'api', editable: true };
    } catch (err) {
      httpErr = err instanceof Error ? err : new Error(String(err));
    }
    if (conn.sshEnabled && conn.configPath) {
      try {
        assertSafeConfigPath(conn.configPath);
        const content = await readRemoteConfig(getSshOpts(conn), conn.configPath, conn.useSudo);
        return { content, source: 'ssh', editable: true };
      } catch (sshErr) {
        const sMsg = sshErr instanceof Error ? sshErr.message : String(sshErr);
        throw new HttpError(502, `读取 frpc 配置失败：API（${httpErr?.message || '未知'}）；SSH（${sMsg}）`);
      }
    }
    throw new HttpError(502, `读取 frpc 配置失败：${httpErr?.message || '未知错误'}`);
  }

  // frps 仅通过 SSH 读写
  if (!conn.sshEnabled || !conn.configPath) {
    throw new HttpError(422, 'frps 配置管理需要启用 SSH 托管并填写配置文件路径（configPath）');
  }
  try {
    assertSafeConfigPath(conn.configPath);
    const content = await readRemoteConfig(getSshOpts(conn), conn.configPath, conn.useSudo);
    return { content, source: 'ssh', editable: true };
  } catch (err) {
    if (err instanceof HttpError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new HttpError(502, `通过 SSH 读取 frps 配置失败：${msg}`);
  }
}

function saveConfigBackup(
  db: DatabaseSync,
  conn: NodeConnInput,
  content: string,
  note: string,
): string {
  const id = uuid();
  runSql(
    db,
    'INSERT INTO config_backups (id, node_id, node_name, content, note, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    id,
    conn.id,
    conn.name || conn.id,
    content || '',
    note || '',
    Buffer.byteLength(content || '', 'utf8'),
    nowIso(),
  );
  return id;
}

export interface ConfigWriteOptions {
  reload?: boolean;
  restart?: boolean;
  note?: string;
  auditUser?: { userId?: string | null; username: string; ip?: string } | null;
}

export interface ConfigWriteResult {
  ok: true;
  message: string;
  backupId: string;
}

export async function writeNodeConfigService(
  db: DatabaseSync,
  conn: NodeConnInput,
  content: string,
  opts: ConfigWriteOptions = {},
): Promise<ConfigWriteResult> {
  if (typeof content !== 'string' || content.trim() === '') {
    throw new HttpError(400, '配置内容不能为空');
  }
  try {
    validateToml(content);
  } catch (err) {
    throw new HttpError(400, err instanceof Error ? err.message : String(err));
  }

  if (!isDemoConn(conn) && conn.kind === 'frps' && (!conn.sshEnabled || !conn.configPath)) {
    throw new HttpError(422, 'frps 修改配置需要启用 SSH 托管');
  }
  if (!isDemoConn(conn) && conn.configPath) {
    try {
      assertSafeConfigPath(conn.configPath);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  }

  // 读取写入前的旧配置用于本地备份
  let oldContent = '';
  let backupNote = opts.note || (conn.kind === 'frps' ? 'frps 配置写入前备份' : 'frpc 配置写入前备份');
  try {
    const old = await readNodeConfigService(db, conn);
    oldContent = old.content;
  } catch (readErr) {
    const rMsg = readErr instanceof Error ? readErr.message : String(readErr);
    backupNote = `${backupNote}（警告：写入前读取旧配置失败，本地备份内容为空；${rMsg}）`;
  }
  const backupId = saveConfigBackup(db, conn, oldContent, backupNote);

  let message = '';
  if (isDemoConn(conn)) {
    await writeDemoConfig(db, conn, content, { reload: opts.reload, restart: opts.restart });
    const extra = opts.restart ? '并已模拟重启服务' : opts.reload !== false && conn.kind === 'frpc' ? '并已触发热加载' : '';
    message = `演示配置已保存${extra}，旧配置已备份（模拟成功）`;
  } else if (conn.kind === 'frpc') {
    let wroteVia: 'api' | 'ssh' = 'api';
    try {
      await writeConfigHttp(conn, content);
    } catch (err) {
      const e = err as any;
      if (conn.sshEnabled && conn.configPath) {
        try {
          await writeRemoteConfig(getSshOpts(conn), conn.configPath, content, conn.useSudo);
          wroteVia = 'ssh';
        } catch (sshErr) {
          const sMsg = sshErr instanceof Error ? sshErr.message : String(sshErr);
          throw new HttpError(502, `写入 frpc 配置失败：API（${e?.message || '未知'}）；SSH（${sMsg}）`);
        }
      } else {
        const statusCode = e?.status === 404 || e?.status === 405 ? 422 : 502;
        throw new HttpError(statusCode, `写入 frpc 配置失败：${e?.message || '未知错误'}`);
      }
    }

    const messages = [wroteVia === 'ssh' ? '配置已通过 SSH 写入并生成远端 .bak 备份' : '配置已通过 API 写入'];
    const shouldReload = opts.reload !== undefined ? Boolean(opts.reload) : true;
    if (shouldReload) {
      try {
        await reloadFrpcHttp(conn, true);
        messages.push('热加载成功');
      } catch (reloadErr) {
        messages.push(`热加载失败：${reloadErr instanceof Error ? reloadErr.message : String(reloadErr)}`);
      }
    }
    if (opts.restart && conn.sshEnabled) {
      try {
        await restartRemoteService(
          getSshOpts(conn),
          assertSafeServiceName(conn.serviceName || 'frpc'),
          conn.useSudo,
        );
        messages.push('SSH 重启服务成功');
      } catch (rErr) {
        messages.push(`SSH 重启失败：${rErr instanceof Error ? rErr.message : String(rErr)}`);
      }
    }
    message = messages.join('，');
  } else {
    // frps via SSH
    try {
      await writeRemoteConfig(getSshOpts(conn), conn.configPath || '/etc/frp/frps.toml', content, conn.useSudo);
    } catch (err) {
      throw new HttpError(502, `通过 SSH 写入 frps 配置失败：${err instanceof Error ? err.message : String(err)}`);
    }
    const shouldRestart = opts.restart !== undefined ? Boolean(opts.restart) : opts.reload !== false;
    if (shouldRestart) {
      try {
        await restartRemoteService(
          getSshOpts(conn),
          assertSafeServiceName(conn.serviceName || 'frps'),
          conn.useSudo,
        );
        message = 'frps 配置已写入远端（含 .bak 备份）并重启服务成功';
      } catch (err) {
        message = `frps 配置已写入远端，但重启服务失败：${err instanceof Error ? err.message : String(err)}`;
      }
    } else {
      message = 'frps 配置已写入远端（含 .bak 备份），未重启服务';
    }
  }

  void stringifyToml;
  return { ok: true, message, backupId };
}

export async function runNodeActionService(
  db: DatabaseSync,
  conn: NodeConnInput,
  action: 'reload' | 'stop' | 'restart' | 'clearOffline',
  params: Record<string, unknown> = {},
): Promise<{ ok: boolean; message: string; output?: unknown }> {
  if (isDemoConn(conn)) {
    return runDemoAction(db, conn, action, params);
  }
  try {
    if (action === 'reload') {
      if (conn.kind !== 'frpc') return { ok: false, message: '仅 frpc 支持 /api/reload 热加载' };
      await reloadFrpcHttp(conn, params.strictConfig !== false);
      return { ok: true, message: 'frpc 配置热加载指令执行成功' };
    }
    if (action === 'stop') {
      if (conn.kind !== 'frpc') return { ok: false, message: '仅 frpc 支持 /api/stop 停止接口' };
      try {
        const out = await stopFrpcHttp(conn);
        return { ok: true, message: 'frpc 优雅停止指令已下发', output: out };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/socket|hang up|ECONNRESET|closed/i.test(msg)) {
          return { ok: true, message: '停止指令已送达，frpc 已主动断开管理连接' };
        }
        throw err;
      }
    }
    if (action === 'restart') {
      if (!conn.sshEnabled) return { ok: false, message: '未启用 SSH 托管，无法重启系统服务' };
      const serviceName = conn.serviceName || (conn.kind === 'frps' ? 'frps' : 'frpc');
      assertSafeServiceName(serviceName);
      const useSudo = params.useSudo !== undefined ? Boolean(params.useSudo) : Boolean(conn.useSudo);
      await restartRemoteService(getSshOpts(conn), serviceName, useSudo);
      return { ok: true, message: `已通过 SSH 重启系统服务 ${serviceName}` };
    }
    if (action === 'clearOffline') {
      if (conn.kind !== 'frps') return { ok: false, message: '仅 frps 支持清理离线代理' };
      const out = await clearOfflineHttp(conn);
      return { ok: true, message: 'frps 离线代理清理指令执行成功', output: out };
    }
    return { ok: false, message: `不支持的操作：${action}` };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

export function buildSshCapabilitiesSummary(conn: NodeConnInput): Partial<NodeCapabilities> {
  const ssh = Boolean(conn.sshEnabled);
  return { ssh, restart: ssh };
}

export { rowToConnInput };
