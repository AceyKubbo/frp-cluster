import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { encryptSecret, decryptSecret, hashPassword, verifyPassword, signToken, verifyToken } from '../server/security';
import { parseToml, stringifyToml, deepMergeToml, validateToml } from '../server/toml';
import { assertSafeConfigPath, assertSafeServiceName, shellQuote } from '../server/ssh';
import { buildStoreProxyFromTemplate, renderTemplateString, preflightBatch } from '../server/batch';
import { createApp, type AppHandle } from '../server/app';
import { TEST_PFX_BASE64, TEST_PFX_PASSPHRASE } from './fixtures/selfsigned-pfx';

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function removeDir(dir: string): Promise<void> {
  for (let i = 0; i < 8; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await sleep(200);
    }
  }
}

async function listenServer(server: http.Server | https.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  return (server.address() as AddressInfo).port;
}

async function closeServer(server: http.Server | https.Server): Promise<void> {
  try {
    (server as any).closeAllConnections?.();
  } catch {
    // ignore
  }
  await new Promise<void>((resolve) => server.close(() => resolve())).catch(() => {});
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

test('单元：凭据加解密、密码哈希与签名令牌', () => {
  const ctx = { panelSecret: 'unit-test-panel-secret-key-32chars!' };
  const enc = encryptSecret('my-frp-admin-password', ctx);
  assert.ok(!enc.includes('my-frp-admin'), '密文不得包含明文');
  assert.equal(decryptSecret(enc, ctx), 'my-frp-admin-password');
  assert.throws(() => decryptSecret(enc.slice(0, -4) + 'abcd', ctx));

  const hash = hashPassword('MyStrongPass123');
  assert.ok(verifyPassword('MyStrongPass123', hash));
  assert.ok(!verifyPassword('wrong', hash));

  const tok = signToken({ userId: 'u1' }, 60, ctx);
  assert.equal(verifyToken(tok, ctx)?.userId, 'u1');
  assert.equal(verifyToken(tok + 'x', ctx), null);
  const expired = signToken({ userId: 'u1' }, -10, ctx);
  assert.equal(verifyToken(expired, ctx), null);
});

test('单元：TOML 深合并与 SSH 安全校验', () => {
  const base = parseToml('serverAddr = "a"\n[transport]\npoolCount = 3\nkeep = true\n');
  const patch = parseToml('[transport]\npoolCount = 8\n');
  const merged = deepMergeToml(base, patch);
  assert.equal(merged.transport.poolCount, 8);
  assert.equal(merged.transport.keep, true);
  assert.equal(merged.serverAddr, 'a');
  assert.doesNotThrow(() => validateToml(stringifyToml(merged)));
  assert.throws(() => validateToml('invalid = [unclosed'));

  assert.equal(assertSafeConfigPath('/etc/frp/frps.toml'), '/etc/frp/frps.toml');
  assert.throws(() => assertSafeConfigPath('/etc/frp/../../etc/passwd'));
  assert.throws(() => assertSafeConfigPath('relative/path.toml'));
  assert.equal(assertSafeServiceName('frps.service'), 'frps.service');
  assert.throws(() => assertSafeServiceName('frps; rm -rf /'));
  assert.equal(shellQuote("a'b"), "'a'\\''b'");
});

test('单元：Store 模板渲染、端口递增与批量预检规则', () => {
  assert.equal(renderTemplateString('{{ nodeName }}-{{index}}', { nodeName: 'edge-a', index: 2 }), 'edge-a-2');
  const node = { name: '门店 frpc 01', clientId: 'cid-1' };
  const p1 = buildStoreProxyFromTemplate(
    { nameTemplate: '{{nodeName}}-ssh-{{index}}', type: 'tcp', localIP: '127.0.0.1', localPort: 22, remotePort: 20000, portStep: 10 },
    node,
    1,
    0,
  );
  const p2 = buildStoreProxyFromTemplate(
    { nameTemplate: '{{nodeName}}-ssh-{{index}}', type: 'tcp', localIP: '127.0.0.1', localPort: 22, remotePort: 20000, portStep: 10 },
    node,
    2,
    1,
  );
  assert.equal((p1.tcp as any).remotePort, 20000);
  assert.equal((p2.tcp as any).remotePort, 20010);
  assert.ok(!String(p1.name).includes(' '));
  assert.match(String(p1.name), /^[A-Za-z0-9_-]+$/);

  const httpProxy = buildStoreProxyFromTemplate(
    { nameTemplate: 'web-{{index}}', type: 'http', localIP: '127.0.0.1', localPort: 80, customDomains: 'a.example.com, b.example.com' },
    { name: 'n1' },
    1,
    0,
  );
  assert.deepEqual((httpProxy.http as any).customDomains, ['a.example.com', 'b.example.com']);
  assert.equal((httpProxy.http as any).remotePort, undefined);

  const tplProxy = buildStoreProxyFromTemplate(
    { templateJson: '{"name":"x-{{index}}","type":"udp","udp":{"localIP":"127.0.0.1","localPort":53,"remotePort":3100}}' },
    { name: 'a' },
    3,
    2,
  );
  assert.equal(tplProxy.name, 'x-3');
  assert.equal(tplProxy.type, 'udp');
});

test('真实第三方适配：本地 mock frps/frpc 直连、旧版包装、Store、配置热加载、自签名 HTTPS 与批量执行', async () => {
  const frpsUser = 'admin';
  const frpsPass = 'frps-pass-123';
  const frpcUser = 'admin';
  const frpcPass = 'frpc-pass-123';

  const frpsState = {
    serverInfo: {
      version: '0.61.0',
      bind_port: 7000,
      vhost_http_port: 8080,
      total_traffic_in: 123456789,
      total_traffic_out: 98765432,
      cur_conns: 42,
      client_counts: 3,
      proxy_type_count: { tcp: 2, http: 1 },
    },
    proxies: [
      { name: 'tcp-ssh-a', type: 'tcp', status: 'online', cur_conns: 4, today_traffic_in: 1000, today_traffic_out: 2000, client_id: 'client-a', user: 'ops', conf: { remote_port: 20022, local_ip: '127.0.0.1' } },
      { name: 'web-http', type: 'http', status: 'online', cur_conns: 2, today_traffic_in: 500, today_traffic_out: 800, client_id: 'unmanaged-b', user: 'web', conf: { custom_domains: ['a.example.com'] } },
      { name: 'dead-old-proxy', type: 'tcp', status: 'offline', cur_conns: 0, today_traffic_in: 0, today_traffic_out: 0, client_id: 'client-old', user: 'old', conf: { remote_port: 29999 } },
    ],
    clients: [
      { key: 'k1', user: 'ops', clientID: 'client-a', runID: 'run-1', hostname: 'edge-host-a', clientIP: '10.1.1.101', online: true },
      { key: 'k2', user: 'web', clientID: 'unmanaged-b', runID: 'run-2', hostname: 'branch-b', clientIP: '10.1.1.102', online: true },
      { key: 'k3', user: 'legacy', clientID: 'offline-c', runID: 'run-3', hostname: 'branch-c', clientIP: '10.1.1.103', online: false },
    ],
  };

  const frpcState = {
    configToml: 'serverAddr = "127.0.0.1"\nserverPort = 7000\n\n[transport]\npoolCount = 3\n',
    reloadCount: 0,
    storeEnabled: true,
    storeProxies: new Map<string, any>([
      ['ssh-base', { name: 'ssh-base', type: 'tcp', tcp: { localIP: '127.0.0.1', localPort: 22, remotePort: 20001 } }],
      ['web-existing', { name: 'web-existing', type: 'http', http: { localIP: '127.0.0.1', localPort: 8080, customDomains: ['old.example.com'] } }],
    ]),
    runtimeExtra: [] as any[],
    storeWriteOps: 0,
  };

  const syncFrpcRuntimeExtra = () => {
    const fromStore = Array.from(frpcState.storeProxies.values()).map((p: any) => ({
      name: p.name,
      type: p.type,
      status: 'running',
      local_addr: `${p[p.type]?.localIP || '127.0.0.1'}:${p[p.type]?.localPort || 0}`,
      remote_addr: p[p.type]?.remotePort ? `:${p[p.type].remotePort}` : (p[p.type]?.customDomains || []).join(','),
    }));
    return fromStore;
  };

  const handler = (kind: 'frps' | 'frpc') => async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const expectedUser = kind === 'frps' ? frpsUser : frpcUser;
    const expectedPass = kind === 'frps' ? frpsPass : frpcPass;
    const auth = req.headers.authorization || '';
    const expectedHeader = 'Basic ' + Buffer.from(`${expectedUser}:${expectedPass}`).toString('base64');
    if (auth !== expectedHeader) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 401, msg: 'unauthorized' }));
      return;
    }

    const sendJson = (data: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(typeof data === 'string' ? data : JSON.stringify(data));
    };
    const sendLegacy = (data: unknown) => sendJson({ code: 200, msg: typeof data === 'string' ? data : JSON.stringify(data) });

    if (kind === 'frps') {
      if (url.pathname === '/api/serverinfo') return sendLegacy(frpsState.serverInfo);
      if (url.pathname === '/api/clients') return sendJson(frpsState.clients); // 新版裸数组
      if (url.pathname === '/api/v2/proxies') return sendJson({ code: 404, msg: 'not found' }, 404); // 强制回退 v1
      if (url.pathname.startsWith('/api/proxy/') && req.method === 'GET') {
        const t = decodeURIComponent(url.pathname.slice('/api/proxy/'.length));
        return sendLegacy({ proxies: frpsState.proxies.filter((p) => p.type === t) });
      }
      if (url.pathname === '/api/proxies' && req.method === 'DELETE') {
        if (url.searchParams.get('status') !== 'offline') return sendJson({ code: 400, msg: 'only offline' }, 400);
        frpsState.proxies = frpsState.proxies.filter((p) => p.status !== 'offline');
        return sendJson({ code: 200, msg: 'success' });
      }
      return sendJson({ code: 404, msg: 'not found' }, 404);
    }

    // frpc mock
    if (url.pathname === '/api/status') {
      return sendJson({ tcp: syncFrpcRuntimeExtra().filter((p) => p.type === 'tcp'), http: syncFrpcRuntimeExtra().filter((p) => p.type === 'http'), udp: frpcState.runtimeExtra });
    }
    if (url.pathname === '/api/config' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(frpcState.configToml);
      return;
    }
    if (url.pathname === '/api/config' && req.method === 'PUT') {
      frpcState.configToml = await readBody(req);
      return sendJson({});
    }
    if (url.pathname === '/api/reload' && req.method === 'GET') {
      frpcState.reloadCount += 1;
      return sendLegacy('');
    }
    if (url.pathname === '/api/stop' && req.method === 'POST') {
      return sendJson({});
    }
    if (url.pathname === '/api/store/proxies') {
      if (!frpcState.storeEnabled) return sendJson({ code: 404, msg: 'store disabled' }, 404);
      if (req.method === 'GET') return sendJson({ proxies: Array.from(frpcState.storeProxies.values()) });
      if (req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        if (!body.name || frpcState.storeProxies.has(body.name)) return sendJson({ error: 'proxy exists or invalid' }, 409);
        frpcState.storeWriteOps += 1;
        frpcState.storeProxies.set(body.name, body);
        return sendJson(body);
      }
    }
    if (url.pathname.startsWith('/api/store/proxies/')) {
      if (!frpcState.storeEnabled) return sendJson({ code: 404, msg: 'store disabled' }, 404);
      const name = decodeURIComponent(url.pathname.slice('/api/store/proxies/'.length));
      if (req.method === 'PUT') {
        const body = JSON.parse((await readBody(req)) || '{}');
        if (!frpcState.storeProxies.has(name)) return sendJson({ error: 'not found' }, 404);
        if (body.name !== name) return sendJson({ error: 'name mismatch' }, 400);
        frpcState.storeWriteOps += 1;
        frpcState.storeProxies.set(name, body);
        return sendJson(body);
      }
      if (req.method === 'DELETE') {
        if (!frpcState.storeProxies.has(name)) return sendJson({ error: 'not found' }, 404);
        frpcState.storeWriteOps += 1;
        frpcState.storeProxies.delete(name);
        return sendJson({});
      }
    }
    return sendJson({ code: 404, msg: 'not found' }, 404);
  };

  const frpsSrv = http.createServer(handler('frps'));
  const frpcSrv = http.createServer(handler('frpc'));
  const httpsFrpcSrv = https.createServer(
    { pfx: Buffer.from(TEST_PFX_BASE64, 'base64'), passphrase: TEST_PFX_PASSPHRASE },
    handler('frpc'),
  );

  const frpsPort = await listenServer(frpsSrv);
  const frpcPort = await listenServer(frpcSrv);
  const httpsPort = await listenServer(httpsFrpcSrv);

  const tmp = makeTempDir('frpcluster-test-api-');
  const handle: AppHandle = createApp({
    dbPath: path.join(tmp, 'app.db'),
    dataDir: tmp,
    seedDemo: false,
    startMonitor: false,
    adminPassword: 'TestAdminPass1',
  });
  const appServer = handle.app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => appServer.once('listening', resolve));
  const appPort = (appServer.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${appPort}/api/v1`;

  let cookie = '';
  const call = async (method: string, pathPart: string, body?: unknown, opts: { rawCookie?: string; skipCsrf?: boolean; token?: string } = {}) => {
    const headers: Record<string, string> = {};
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    else if (opts.rawCookie !== undefined) headers.Cookie = opts.rawCookie;
    else if (cookie) headers.Cookie = cookie;
    if (method !== 'GET' && !opts.skipCsrf) headers['X-Requested-With'] = 'XMLHttpRequest';
    let payload: any = body;
    if (body !== undefined && typeof body === 'object') {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const r = await fetch(`${base}${pathPart}`, { method, headers, body: payload });
    const setCookie = r.headers.get('set-cookie');
    if (setCookie) {
      const m = setCookie.match(/frp_session=[^;]+/);
      if (m) cookie = m[0];
    }
    const text = await r.text();
    let data: any = text;
    try { data = text ? JSON.parse(text) : null; } catch { /* 文本 */ }
    return { status: r.status, data, text, headers: r.headers };
  };

  const waitJob = async (id: string) => {
    for (let i = 0; i < 120; i++) {
      const r = await call('GET', `/batch/jobs/${id}`);
      assert.equal(r.status, 200);
      if (!['queued', 'running'].includes(r.data.job.status)) return r.data;
      await sleep(100);
    }
    throw new Error(`任务超时: ${id}`);
  };

  try {
    // 1. 登录与 CSRF 防护
    // 登录接口本身基于账号密码认证（且有限流），不要求会话 CSRF 头
    const loginNoCsrf = await call('POST', '/auth/login', { username: 'admin', password: 'TestAdminPass1' }, { skipCsrf: true, rawCookie: '' });
    assert.equal(loginNoCsrf.status, 200);

    const login = await call('POST', '/auth/login', { username: 'admin', password: 'TestAdminPass1' });
    assert.equal(login.status, 200);
    assert.ok(login.data.token);
    const savedCookie = cookie;

    // Cookie 认证写请求缺 X-Requested-With 必须 403
    const csrfBlocked = await call('POST', '/clusters', { name: 'X' }, { rawCookie: savedCookie, skipCsrf: true });
    assert.equal(csrfBlocked.status, 403);
    // 携带头则成功
    const csrfOk = await call('POST', '/clusters', { name: '第三方生产集群', region: '上海' }, { rawCookie: savedCookie });
    assert.equal(csrfOk.status, 200);
    const clusterId = csrfOk.data.id;

    // 2. 直连第三方 frps / frpc（真实本地 HTTP mock，非 demo）
    const frpsCreate = await call('POST', '/nodes', {
      kind: 'frps', name: 'mock-frps', clusterId, endpoint: `http://127.0.0.1:${frpsPort}`,
      username: frpsUser, password: frpsPass, tags: ['核心', '第三方'],
    });
    assert.ok(frpsCreate.status === 200 || frpsCreate.status === 201, `创建 frps 失败: ${frpsCreate.text}`);
    const frpsId = frpsCreate.data.id;
    assert.equal(frpsCreate.data.hasPassword, true);
    assert.equal((frpsCreate.data as any).password, undefined);

    const frpcCreate = await call('POST', '/nodes', {
      kind: 'frpc', name: 'mock-frpc', clusterId, endpoint: `http://127.0.0.1:${frpcPort}`,
      username: frpcUser, password: frpcPass, clientId: 'client-a',
      serverAddr: '127.0.0.1', serverPort: 7000, upstreamNodeId: frpsId,
    });
    assert.ok(frpcCreate.status === 200 || frpcCreate.status === 201, `创建 frpc 失败: ${frpcCreate.text}`);
    const frpcId = frpcCreate.data.id;

    // 自签名 HTTPS：tlsSkipVerify=true 成功，false 失败
    const tlsOk = await call('POST', '/nodes/test', {
      kind: 'frpc', endpoint: `https://127.0.0.1:${httpsPort}`, username: frpcUser, password: frpcPass, tlsSkipVerify: true,
    });
    assert.equal(tlsOk.status, 200);
    assert.equal(tlsOk.data.ok, true, `自签名跳过校验应成功: ${JSON.stringify(tlsOk.data)}`);
    assert.equal(tlsOk.data.capabilities.store, true);

    const tlsStrict = await call('POST', '/nodes/test', {
      kind: 'frpc', endpoint: `https://127.0.0.1:${httpsPort}`, username: frpcUser, password: frpcPass, tlsSkipVerify: false,
    });
    assert.equal(tlsStrict.data.ok, false, '关闭跳过校验时必须拒绝自签名证书');

    // 认证错误识别
    const badAuth = await call('POST', '/nodes/test', {
      kind: 'frpc', endpoint: `http://127.0.0.1:${frpcPort}`, username: frpcUser, password: 'wrong', tlsSkipVerify: false,
    });
    assert.equal(badAuth.data.ok, false);
    assert.match(badAuth.data.message, /认证失败|401/);

    // 主动探测并读取详情
    const probeFrps = await call('POST', `/nodes/${frpsId}/probe`);
    assert.equal(probeFrps.data.ok, true, probeFrps.text);
    assert.equal(probeFrps.data.node.version, '0.61.0');
    const probeFrpc = await call('POST', `/nodes/${frpcId}/probe`);
    assert.equal(probeFrpc.data.ok, true, probeFrpc.text);
    assert.equal(probeFrpc.data.node.capabilities.store, true);

    const frpsDetail = await call('GET', `/nodes/${frpsId}`);
    assert.equal(frpsDetail.status, 200);
    assert.ok(frpsDetail.data.proxies.length >= 2, 'frps 代理列表应从 v1 接口回退拉取成功');
    assert.equal(frpsDetail.data.clients.length, 3);
    assert.equal(frpsDetail.data.serverInfo.bind_port ?? frpsDetail.data.serverInfo.bindPort, 7000);

    // 发现客户端：能区分已纳管 client-a 与未纳管 unmanaged-b
    const disc = await call('POST', '/nodes/discover', { frpsNodeId: frpsId, addressTemplate: 'http://{{clientIP}}:7400' });
    assert.equal(disc.status, 200);
    const managedEntry = disc.data.clients.find((x: any) => x.client.clientID === 'client-a');
    const unmanagedEntry = disc.data.clients.find((x: any) => x.client.clientID === 'unmanaged-b');
    assert.ok(managedEntry?.managedNodeId === frpcId, 'client-a 应匹配到已纳管 frpc');
    assert.ok(!unmanagedEntry?.managedNodeId, 'unmanaged-b 不应误标已纳管');
    assert.equal(unmanagedEntry?.suggestedEndpoint, 'http://10.1.1.102:7400');

    // Store CRUD 路由
    const stCreate = await call('POST', `/nodes/${frpcId}/store/proxies`, {
      proxy: { name: 'manual-store-1', type: 'tcp', tcp: { localIP: '127.0.0.1', localPort: 3306, remotePort: 23306 } },
    });
    assert.equal(stCreate.status, 200, stCreate.text);
    const stList = await call('GET', `/nodes/${frpcId}/store/proxies`);
    assert.ok(stList.data.proxies.some((p: any) => p.name === 'manual-store-1'));
    const stUpdate = await call('PUT', `/nodes/${frpcId}/store/proxies/manual-store-1`, {
      proxy: { name: 'manual-store-1', type: 'tcp', tcp: { localIP: '127.0.0.1', localPort: 3306, remotePort: 23307 } },
    });
    assert.equal(stUpdate.status, 200);
    assert.equal(frpcState.storeProxies.get('manual-store-1').tcp.remotePort, 23307);
    const stDelete = await call('DELETE', `/nodes/${frpcId}/store/proxies/manual-store-1`);
    assert.equal(stDelete.status, 200);
    assert.ok(!frpcState.storeProxies.has('manual-store-1'));

    // frps 清理离线代理
    const clearOffline = await call('POST', `/nodes/${frpsId}/actions`, { action: 'clearOffline' });
    assert.equal(clearOffline.data.ok, true, JSON.stringify(clearOffline.data));
    assert.ok(!frpsState.proxies.some((p) => p.name === 'dead-old-proxy'));

    // 配置读取/写入/热加载/备份/回滚（非 demo frpc 走原生 API）
    const cfgRead = await call('GET', `/nodes/${frpcId}/config`);
    assert.equal(cfgRead.status, 200);
    assert.equal(cfgRead.data.editable, true);
    assert.match(cfgRead.data.content, /poolCount = 3/);

    const newCfg = cfgRead.data.content.replace('poolCount = 3', 'poolCount = 9');
    const cfgWrite = await call('PUT', `/nodes/${frpcId}/config`, { content: newCfg, reload: true, note: '测试写入' });
    assert.equal(cfgWrite.status, 200, cfgWrite.text);
    assert.match(frpcState.configToml, /poolCount = 9/);
    assert.ok(frpcState.reloadCount >= 1, '写配置后应触发 /api/reload');
    const firstBackupId = cfgWrite.data.backupId;

    // 再改一次，然后回滚到第一次写入前的版本（poolCount=3）
    await call('PUT', `/nodes/${frpcId}/config`, { content: newCfg.replace('poolCount = 9', 'poolCount = 15'), reload: false });
    assert.match(frpcState.configToml, /poolCount = 15/);
    const restore = await call('POST', `/nodes/${frpcId}/config/restore`, { backupId: firstBackupId, reload: true });
    assert.equal(restore.status, 200, restore.text);
    assert.match(frpcState.configToml, /poolCount = 3/, '回滚后应恢复写入前的旧配置');

    // frps 无 SSH 读配置返回 422（能力边界明确）
    const frpsCfgNoSsh = await call('GET', `/nodes/${frpsId}/config`);
    assert.equal(frpsCfgNoSsh.status, 422);

    // 3. 拓扑（含未纳管 discovered frpc 与服务聚合节点）
    const topo = await call('GET', '/topology');
    assert.equal(topo.status, 200);
    assert.equal(topo.data.lanes.length, 1);
    const managedFrpcGraph = topo.data.nodes.find((n: any) => n.refId === frpcId);
    const discoveredFrpcGraph = topo.data.nodes.find((n: any) => n.kind === 'frpc' && n.managed === false && n.metadata?.clientID === 'unmanaged-b');
    assert.ok(managedFrpcGraph, '拓扑应包含纳管 frpc');
    assert.ok(discoveredFrpcGraph, '拓扑应包含未纳管的 discovered frpc');
    assert.ok(topo.data.nodes.some((n: any) => n.kind === 'service'), '拓扑应包含内网服务节点');
    assert.ok(topo.data.edges.some((e: any) => e.source === `node-${frpsId}` && e.target === managedFrpcGraph.id));

    // 4. 批量预检与 Dry-run 不发送真实写请求
    const opsBefore = frpcState.storeWriteOps;
    const pf = await call('POST', '/batch/preflight', {
      action: 'proxy.create',
      targetIds: [frpsId, frpcId], // frps 不兼容应被跳过
      params: { nameTemplate: 'batch-tcp-{{index}}', type: 'tcp', localIP: '127.0.0.1', localPort: 22, remotePort: 24000, portStep: 5 },
      options: { dryRun: false },
    });
    assert.equal(pf.status, 200);
    assert.equal(pf.data.total, 2);
    assert.equal(pf.data.eligible, 1);
    assert.equal(pf.data.skipped, 1);
    const frpcPfItem = pf.data.items.find((i: any) => i.nodeId === frpcId);
    assert.equal(frpcPfItem.resolvedParams.proxy.tcp.remotePort, 24005); // pos=1 -> 24000 + 1*5（frps 在 target 中占 pos 0）

    const dryJobRes = await call('POST', '/batch/jobs', {
      action: 'proxy.create',
      targetIds: [frpcId],
      params: { nameTemplate: 'dry-only-{{index}}', type: 'tcp', localIP: '127.0.0.1', localPort: 22, remotePort: 26000 },
      options: { dryRun: true, concurrency: 2 },
    });
    assert.equal(dryJobRes.status, 200);
    const dryDone = await waitJob(dryJobRes.data.job.id);
    assert.equal(dryDone.job.status, 'dry_run');
    assert.equal(frpcState.storeWriteOps, opsBefore, 'Dry-run 绝不能调用真实 Store 写接口');

    // 5. 批量真实 proxy.create + config.merge + proxy.update + proxy.delete
    const realCreateRes = await call('POST', '/batch/jobs', {
      name: '真实下发TCP代理',
      action: 'proxy.create',
      targetIds: [frpcId],
      params: { nameTemplate: 'real-tcp-{{index}}', type: 'tcp', localIP: '127.0.0.1', localPort: 22, remotePort: 27000, portStep: 1 },
      options: { dryRun: false, concurrency: 3, timeoutMs: 15000 },
    });
    assert.equal(realCreateRes.status, 200, realCreateRes.text);
    const realCreateDone = await waitJob(realCreateRes.data.job.id);
    assert.equal(realCreateDone.job.status, 'completed', JSON.stringify(realCreateDone.items));
    assert.ok(frpcState.storeProxies.has('real-tcp-1'));

    const mergeJobRes = await call('POST', '/batch/jobs', {
      action: 'config.merge',
      targetIds: [frpcId],
      params: { patchToml: '[transport]\npoolCount = 12\nheartbeatTimeout = 120\n', reload: true },
      options: { dryRun: false, concurrency: 2, timeoutMs: 15000 },
    });
    const mergeDone = await waitJob(mergeJobRes.data.job.id);
    assert.equal(mergeDone.job.status, 'completed', JSON.stringify(mergeDone.items));
    assert.match(frpcState.configToml, /poolCount = 12/);
    assert.match(frpcState.configToml, /heartbeatTimeout = 120/);
    assert.equal(parseToml(frpcState.configToml).serverAddr, '127.0.0.1', '深合并不得覆盖未修改字段');

    const updateJobRes = await call('POST', '/batch/jobs', {
      action: 'proxy.update',
      targetIds: [frpcId],
      params: { namePrefix: 'real-tcp', remotePort: 28000, portStep: 10 },
      options: { dryRun: false, concurrency: 2 },
    });
    const updateDone = await waitJob(updateJobRes.data.job.id);
    assert.equal(updateDone.job.status, 'completed', JSON.stringify(updateDone.items));
    assert.equal(frpcState.storeProxies.get('real-tcp-1').tcp.remotePort, 28000);

    const delJobRes = await call('POST', '/batch/jobs', {
      action: 'proxy.delete',
      targetIds: [frpcId],
      params: { names: 'real-tcp-1' },
      options: { dryRun: false, concurrency: 1 },
    });
    const delDone = await waitJob(delJobRes.data.job.id);
    assert.equal(delDone.job.status, 'completed');
    assert.ok(!frpcState.storeProxies.has('real-tcp-1'));

    // 6. 失败重试机制：故意更新不存在的名称 -> failed -> 建好对应代理 -> retry -> completed 且 parentJobId 正确
    const failJobRes = await call('POST', '/batch/jobs', {
      action: 'proxy.update',
      targetIds: [frpcId],
      params: { names: 'not-exist-yet', remotePort: 29000 },
      options: { dryRun: false, retryCount: 0 },
    });
    const failDone = await waitJob(failJobRes.data.job.id);
    assert.equal(failDone.job.status, 'failed');
    assert.equal(failDone.items[0].status, 'failed');

    frpcState.storeProxies.set('not-exist-yet', { name: 'not-exist-yet', type: 'tcp', tcp: { localIP: '127.0.0.1', localPort: 80, remotePort: 10080 } });
    const retryRes = await call('POST', `/batch/jobs/${failJobRes.data.job.id}/retry`);
    assert.equal(retryRes.status, 200, retryRes.text);
    assert.equal(retryRes.data.job.parentJobId, failJobRes.data.job.id);
    const retryDone = await waitJob(retryRes.data.job.id);
    assert.equal(retryDone.job.status, 'completed', JSON.stringify(retryDone.items));
    assert.equal(frpcState.storeProxies.get('not-exist-yet').tcp.remotePort, 29000);

    // 全部不可执行时 POST /batch/jobs 返回 400 且顶层带 preflight
    const noneEligible = await call('POST', '/batch/jobs', {
      action: 'service.restart', // 未开启 SSH
      targetIds: [frpcId],
      params: {},
    });
    assert.equal(noneEligible.status, 400);
    assert.ok(noneEligible.data.preflight, '400 响应顶层应包含 preflight');

    // 7. 预检不可达节点批量导入 skipUnreachable 生效
    const importRes = await call('POST', '/nodes/import', {
      items: [
        { kind: 'frpc', name: 'unreachable-skip', endpoint: 'http://127.0.0.1:1', cluster: '第三方生产集群', timeoutMs: 1000 },
        { kind: 'frpc', name: 'reachable-keep', endpoint: `http://127.0.0.1:${frpcPort}`, cluster: '第三方生产集群', username: frpcUser, password: frpcPass },
      ],
      autoProbe: true,
      skipUnreachable: true,
      upsert: true,
    });
    assert.equal(importRes.status, 200, importRes.text);
    assert.equal(importRes.data.failed, 1, JSON.stringify(importRes.data));
    assert.equal(importRes.data.created + importRes.data.updated, 1, JSON.stringify(importRes.data));

    // CSV 模板带 BOM（fetch.text() 会自动剥离 BOM，因此检查原始字节 EF BB BF）
    const tplRaw = await fetch(`${base}/nodes/import/template?format=csv`, { headers: { Cookie: cookie } });
    assert.equal(tplRaw.status, 200);
    const tplBytes = new Uint8Array(await tplRaw.arrayBuffer());
    assert.deepEqual(Array.from(tplBytes.slice(0, 3)), [0xef, 0xbb, 0xbf], 'CSV 模板原始字节必须带 UTF-8 BOM');

    // 8. RBAC：viewer 只读、operator 不可管理用户；创建 viewer 用户验证
    const createViewer = await call('POST', '/users', { username: 'viewuser', password: 'ViewerPass123', displayName: '只读用户', role: 'viewer' });
    assert.equal(createViewer.status, 200, createViewer.text);
    let viewerCookie = '';
    {
      const r = await fetch(`${base}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify({ username: 'viewuser', password: 'ViewerPass123' }),
      });
      assert.equal(r.status, 200);
      viewerCookie = (r.headers.get('set-cookie') || '').match(/frp_session=[^;]+/)?.[0] || '';
    }
    const viewerRead = await call('GET', '/nodes', undefined, { rawCookie: viewerCookie });
    assert.equal(viewerRead.status, 200);
    const viewerWrite = await call('POST', '/clusters', { name: 'ViewerCluster' }, { rawCookie: viewerCookie });
    assert.equal(viewerWrite.status, 403);

    // 审计非空
    const audit = await call('GET', '/audit?limit=50');
    assert.equal(audit.status, 200);
    assert.ok(audit.data.total >= 10);
    assert.ok(!JSON.stringify(audit.data.items).includes(frpcPass), '审计日志不得泄露 frpc 密码');

    // Bearer Token 鉴权可用
    const bearer = await call('GET', '/auth/me', undefined, { token: login.data.token });
    assert.equal(bearer.status, 200);
    assert.equal(bearer.data.user.username, 'admin');
  } finally {
    await closeServer(appServer);
    await handle.close();
    await Promise.all([closeServer(frpsSrv), closeServer(frpcSrv), closeServer(httpsFrpcSrv)]);
    await removeDir(tmp);
  }
});

test('演示沙箱：种子数据、Store 开启分布与拓扑发现客户端数量合理', async () => {
  const tmp = makeTempDir('frpcluster-test-demo-');
  const handle = createApp({ dbPath: path.join(tmp, 'd.db'), dataDir: tmp, seedDemo: true, startMonitor: false, adminPassword: 'TestAdminPass1' });
  try {
    const { listNodeDtos } = await import('../server/db');
    const { buildTopologyGraph } = await import('../server/topology');
    const { buildDemoSnapshot } = await import('../server/demo');
    const { rowToConnInput } = await import('../server/db');

    const demoFrpc = listNodeDtos(handle.db).filter((n) => n.isDemo && n.kind === 'frpc');
    assert.equal(demoFrpc.length, 18);
    const onlineStoreFrpc = demoFrpc.filter((n) => n.status === 'online' && n.capabilities.store);
    assert.ok(onlineStoreFrpc.length >= 8, `演示环境应有充足的 Store 在线 frpc，实际 ${onlineStoreFrpc.length}`);

    // 每个演示 frpc 的实时 demo 快照 Store 能力与缓存一致
    for (const n of demoFrpc) {
      const raw = handle.db.prepare('SELECT * FROM nodes WHERE id = ?').get(n.id);
      const snap = buildDemoSnapshot(handle.db, rowToConnInput(handle.db, raw));
      assert.equal(snap.capabilities.store, n.capabilities.store, `节点 ${n.name} Store 能力前后不一致`);
    }

    const topo = buildTopologyGraph(handle.db);
    assert.ok(topo.lanes.length === 3);
    assert.ok(topo.summary.discoveredOnly > 0, '拓扑应包含未直管发现客户端');
    assert.ok(topo.summary.frps === 4);
    assert.ok(topo.nodes.filter((n) => n.kind === 'service').length >= 18);
  } finally {
    await handle.close();
    await removeDir(tmp);
  }
});
