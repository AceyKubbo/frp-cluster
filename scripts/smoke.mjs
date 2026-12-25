/**
 * 端到端冒烟测试（针对已启动的 FrpCluster 服务）
 * 用法：先启动服务（npm run dev:server 或 npm start），再执行 node scripts/smoke.mjs
 * 若未设置 ADMIN_PASSWORD，会自动读取 DATA_DIR/initial-admin-password.txt 中首次生成的随机密码。
 */
import fs from 'node:fs';
import path from 'node:path';

function readInitialPasswordFile() {
  const dataDir = path.resolve(process.env.DATA_DIR || './data');
  try {
    const raw = fs.readFileSync(path.join(dataDir, 'initial-admin-password.txt'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (t.startsWith('password=')) return t.slice('password='.length).trim();
    }
  } catch {
    // 文件不存在时返回空
  }
  return '';
}

const BASE = (process.env.BASE_URL || 'http://127.0.0.1:18765').replace(/\/$/, '');
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || readInitialPasswordFile();
if (!ADMIN_PASSWORD) {
  console.error('未找到管理员密码：请设置 ADMIN_PASSWORD 环境变量，或确认 DATA_DIR/initial-admin-password.txt 存在且未被删除（初始密码修改后需显式传入当前密码）。');
  process.exit(2);
}

let cookie = '';
const results = [];

function pass(name, detail = '') {
  results.push({ name, ok: true });
  console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`);
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

async function request(path, options = {}) {
  const method = options.method || 'GET';
  const headers = { ...(options.headers || {}) };
  if (cookie) headers.Cookie = cookie;
  if (!['GET', 'HEAD'].includes(method)) headers['X-Requested-With'] = 'XMLHttpRequest';
  let body = options.body;
  if (body && typeof body === 'object' && !(body instanceof Uint8Array)) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${path}`, { method, headers, body, redirect: 'manual' });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) {
    const m = setCookie.match(/frp_session=[^;]+/);
    if (m) cookie = m[0];
  }
  const text = await res.text();
  let data = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // 文本或 CSV 原样返回
  }
  return { status: res.status, data, text };
}

async function waitJob(id, timeoutMs = 45000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await request(`/api/v1/batch/jobs/${id}`);
    assert(r.status === 200, `查询批量任务失败: ${r.status} ${JSON.stringify(r.data)}`);
    const status = r.data.job.status;
    if (!['queued', 'running'].includes(status)) return r.data;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`批量任务 ${id} 超时未完成`);
}

async function main() {
  console.log(`FrpCluster 冒烟测试 -> ${BASE}`);

  const health = await request('/api/healthz');
  assert(health.status === 200 && health.data?.ok, `健康检查失败: ${health.status}`);
  pass('服务健康检查 /api/healthz');

  const badLogin = await request('/api/v1/auth/login', {
    method: 'POST',
    body: { username: ADMIN_USER, password: 'wrong-password-smoke' },
  });
  assert(badLogin.status === 401, `错误密码应返回 401，实际 ${badLogin.status}`);
  pass('错误密码被拒绝 (401)');

  const login = await request('/api/v1/auth/login', {
    method: 'POST',
    body: { username: ADMIN_USER, password: ADMIN_PASSWORD },
  });
  assert(login.status === 200 && login.data?.token && cookie, `登录失败: ${login.status} ${JSON.stringify(login.data)}`);
  pass('管理员登录并签发会话 Cookie');

  const me = await request('/api/v1/auth/me');
  assert(me.status === 200 && me.data?.user?.username === ADMIN_USER, '获取当前用户失败');
  pass('会话鉴权 /auth/me', `角色 ${me.data.user.role}`);

  const overview = await request('/api/v1/overview?hours=6');
  assert(overview.status === 200 && overview.data?.kpis, '获取总览失败');
  pass('总览指标与图表 /overview', `节点 ${overview.data.kpis.totalNodes}，隧道 ${overview.data.kpis.onlineProxies}/${overview.data.kpis.totalProxies}`);

  const clusters = await request('/api/v1/clusters');
  const nodes = await request('/api/v1/nodes');
  const topology = await request('/api/v1/topology');
  assert(clusters.status === 200 && Array.isArray(clusters.data), '获取分组失败');
  assert(nodes.status === 200 && Array.isArray(nodes.data), '获取节点失败');
  assert(topology.status === 200 && Array.isArray(topology.data?.lanes), '获取拓扑失败');
  assert(!JSON.stringify(nodes.data).includes('password_enc'), '节点 DTO 泄漏敏感字段');
  pass('分组、节点与拓扑接口', `${clusters.data.length} 分组 / ${nodes.data.length} 节点 / ${topology.data.nodes.length} 图节点`);

  const actions = await request('/api/v1/batch/actions');
  assert(actions.status === 200 && actions.data.length === 15, `批量动作应为 15 种，实际 ${actions.data?.length}`);
  assert(actions.data.some((a) => a.action === 'frp.upgrade'), '批量动作缺少 frp.upgrade');
  pass('批量动作元数据 (15 种，含 Visitor 编排与批量升级 frp)');

  const demoFrpcs = nodes.data.filter((n) => n.isDemo && n.kind === 'frpc' && n.status === 'online' && n.capabilities.store);
  if (nodes.data.some((n) => n.isDemo)) {
    assert(demoFrpcs.length > 0, '演示环境应包含 Store 开启且在线的 frpc 节点（演示沙箱初始化异常）');
  }
  if (demoFrpcs.length > 0) {
    const target = demoFrpcs[0];
    const proxyName = `smoke-${Date.now().toString(36)}`;
    const created = await request(`/api/v1/nodes/${target.id}/store/proxies`, {
      method: 'POST',
      body: { proxy: { name: proxyName, type: 'tcp', tcp: { localIP: '127.0.0.1', localPort: 18080, remotePort: 39090 } } },
    });
    assert(created.status === 200 || created.status === 201, `新增 Store 代理失败: ${JSON.stringify(created.data)}`);
    const listed = await request(`/api/v1/nodes/${target.id}/store/proxies`);
    assert(listed.status === 200 && listed.data.proxies.some((p) => p.name === proxyName), 'Store 列表未包含新增代理');
    const removed = await request(`/api/v1/nodes/${target.id}/store/proxies/${encodeURIComponent(proxyName)}`, { method: 'DELETE' });
    assert(removed.status === 200, '删除 Store 代理失败');
    pass('frpc Store 动态代理增查删', target.name);

    // STCP 加密代理 + Store Visitor 增删改查
    const stcpName = `smoke-stcp-${Date.now().toString(36)}`;
    const stcpCreate = await request(`/api/v1/nodes/${target.id}/store/proxies`, {
      method: 'POST',
      body: { proxy: { name: stcpName, type: 'stcp', stcp: { localIP: '127.0.0.1', localPort: 22, secretKey: 'smoke-sk-123', allowUsers: ['ops'] } } },
    });
    assert(stcpCreate.status === 200 && stcpCreate.data.ok, `创建 STCP Store 代理失败: ${JSON.stringify(stcpCreate.data)}`);
    const detail = await request(`/api/v1/nodes/${target.id}`);
    assert(detail.status === 200 && Array.isArray(detail.data.visitors), '节点详情应包含 visitors 数组');
    const secretInDetail = detail.data.proxies.find((p) => p.name === stcpName);
    assert(secretInDetail && secretInDetail.type === 'stcp', 'STCP Store 代理未出现在详情代理列表中');

    const visitorName = `smoke-visit-${Date.now().toString(36)}`;
    const vCreate = await request(`/api/v1/nodes/${target.id}/store/visitors`, {
      method: 'POST',
      body: { visitor: { name: visitorName, type: 'stcp', stcp: { serverName: stcpName, secretKey: 'smoke-sk-123', bindAddr: '127.0.0.1', bindPort: 33389 } } },
    });
    assert(vCreate.status === 200 && vCreate.data.ok, `创建 Store Visitor 失败: ${JSON.stringify(vCreate.data)}`);
    const vList = await request(`/api/v1/nodes/${target.id}/store/visitors`);
    assert(vList.status === 200 && vList.data.enabled && vList.data.visitors.some((v) => v.name === visitorName), 'Store Visitor 列表未包含新增项');
    const vUpdate = await request(`/api/v1/nodes/${target.id}/store/visitors/${encodeURIComponent(visitorName)}`, {
      method: 'PUT',
      body: { visitor: { name: visitorName, type: 'stcp', stcp: { serverName: stcpName, secretKey: 'smoke-sk-456', bindAddr: '127.0.0.1', bindPort: 33390 } } },
    });
    assert(vUpdate.status === 200 && vUpdate.data.ok, `更新 Store Visitor 失败: ${JSON.stringify(vUpdate.data)}`);
    const vDelete = await request(`/api/v1/nodes/${target.id}/store/visitors/${encodeURIComponent(visitorName)}`, { method: 'DELETE' });
    assert(vDelete.status === 200, `删除 Store Visitor 失败: ${JSON.stringify(vDelete.data)}`);
    await request(`/api/v1/nodes/${target.id}/store/proxies/${encodeURIComponent(stcpName)}`, { method: 'DELETE' });
    pass('stcp 加密代理与 Store Visitor CRUD', `${target.name} (smoke-sk-456 已验证更新)`);

    const preflight = await request('/api/v1/batch/preflight', {
      method: 'POST',
      body: {
        action: 'proxy.create',
        targetIds: demoFrpcs.slice(0, 3).map((n) => n.id),
        params: { nameTemplate: 'smoke-batch-{{index}}', type: 'tcp', localIP: '127.0.0.1', localPort: 8080, remotePort: 41000, portStep: 10 },
        options: { dryRun: true, concurrency: 3 },
      },
    });
    assert(preflight.status === 200 && preflight.data.eligible === preflight.data.total && preflight.data.eligible >= 1, `预检失败: ${JSON.stringify(preflight.data)}`);
    pass('批量 Dry-run 预检', `${preflight.data.eligible} 个目标可执行`);

    const batchCreate = await request('/api/v1/batch/jobs', {
      method: 'POST',
      body: {
        name: '冒烟测试-批量下发与清理',
        action: 'proxy.create',
        targetIds: demoFrpcs.slice(0, 2).map((n) => n.id),
        params: { nameTemplate: 'smoke-real-{{index}}', type: 'tcp', localIP: '127.0.0.1', localPort: 8080, remotePort: 42000, portStep: 10 },
        options: { dryRun: false, concurrency: 2, retryCount: 0, timeoutMs: 15000 },
      },
    });
    assert(batchCreate.status === 200 || batchCreate.status === 201, `创建批量任务失败: ${JSON.stringify(batchCreate.data)}`);
    const finished = await waitJob(batchCreate.data.job.id);
    assert(finished.job.status === 'completed', `批量任务未全部成功: ${finished.job.status} ${JSON.stringify(finished.items)}`);
    for (const it of finished.items) {
      const nm = `smoke-real-${it.nodeId === demoFrpcs.slice(0, 2)[0].id ? 1 : 2}`;
      await request(`/api/v1/nodes/${it.nodeId}/store/proxies/${encodeURIComponent(nm)}`, { method: 'DELETE' });
    }
    pass('批量任务执行、轮询完成与清理', `状态 ${finished.job.status}`);
  }

  const demoFrps = nodes.data.find((n) => n.isDemo && n.kind === 'frps');
  if (demoFrps) {
    const cfg = await request(`/api/v1/nodes/${demoFrps.id}/config`);
    assert(cfg.status === 200 && typeof cfg.data.content === 'string' && cfg.data.content.length > 0, `读取演示 frps 配置失败: ${cfg.status}`);
    const put = await request(`/api/v1/nodes/${demoFrps.id}/config`, {
      method: 'PUT',
      body: { content: cfg.data.content, restart: false, note: 'smoke 自动备份验证' },
    });
    assert(put.status === 200 && put.data.ok, `保存配置失败: ${JSON.stringify(put.data)}`);
    const backups = await request(`/api/v1/nodes/${demoFrps.id}/config/backups`);
    assert(backups.status === 200 && backups.data.length > 0, '未生成配置备份');
    pass('frps SSH(演示模拟) 配置读取、备份写入', `备份数 ${backups.data.length}`);
  }

  const unique = Date.now().toString(36);
  const imp = await request('/api/v1/nodes/import', {
    method: 'POST',
    body: {
      items: [
        { kind: 'frpc', name: `smoke-import-a-${unique}`, endpoint: `http://127.0.0.1:39${String(Date.now()).slice(-3)}`, cluster: clusters.data[0].name, clientId: `imp-${unique}` },
        { kind: 'bad-kind', name: `smoke-import-bad-${unique}`, endpoint: 'not-a-url', cluster: clusters.data[0].name },
      ],
      autoProbe: false,
      upsert: true,
    },
  });
  assert(imp.status === 200 && imp.data.total === 2 && imp.data.failed >= 1 && imp.data.created + imp.data.updated === 1, `批量导入结果不符合预期: ${JSON.stringify(imp.data)}`);
  const createdItem = imp.data.results.find((r) => r.status === 'created' || r.status === 'updated');
  if (createdItem?.nodeId) await request(`/api/v1/nodes/${createdItem.nodeId}`, { method: 'DELETE' });
  pass('批量导入逐项结果与容错清理');

  const audit = await request('/api/v1/audit?limit=10');
  assert(audit.status === 200 && Array.isArray(audit.data.items) && audit.data.items.length > 0, '审计日志未记录操作');
  pass('审计日志留痕', `${audit.data.total} 条`);

  console.log(`\n全部通过（${results.length} 项检查）。`);
}

main().catch((err) => {
  console.error('\n冒烟测试失败:', err);
  process.exit(1);
});
