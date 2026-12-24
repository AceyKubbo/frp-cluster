import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { createApp, type AppHandle } from '../server/app';

test('可选分组 + 默认资源池：未分组节点归入默认池，分组可增删与解散回迁，拓扑按真实 frps→frpc 连线', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'frpcluster-groups-test-'));
  const handle: AppHandle = createApp({
    dbPath: path.join(tmp, 'groups.db'),
    dataDir: tmp,
    seedDemo: false,
    startMonitor: false,
    adminPassword: 'GroupTest@12345',
  });
  const server = handle.app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}/api/v1`;

  let token = '';
  const call = async (method: string, p: string, body?: unknown) => {
    const headers: Record<string, string> = { 'X-Requested-With': 'XMLHttpRequest' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${base}${p}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data: any = text;
    try { data = text ? JSON.parse(text) : null; } catch { /* ignore */ }
    return { status: res.status, data };
  };

  try {
    const login = await call('POST', '/auth/login', { username: 'admin', password: 'GroupTest@12345' });
    assert.equal(login.status, 200, JSON.stringify(login.data));
    token = login.data.token;

    // 1. 初始即内置默认资源池，无环境/地域分类
    const initClusters = await call('GET', '/clusters');
    assert.equal(initClusters.status, 200);
    assert.equal(initClusters.data.length, 1);
    const defPool = initClusters.data[0];
    assert.equal(defPool.id, 'default-pool');
    assert.equal(defPool.name, '默认资源池');
    assert.equal(defPool.isDefault, true);
    assert.equal(defPool.environment, '');
    assert.equal(defPool.region, '');

    // 2. 不传 clusterId / 显式传空字符串，都归入默认资源池
    const n1 = await call('POST', '/nodes', { kind: 'frps', name: 'pool-frps-1', endpoint: 'http://127.0.0.1:19751' });
    assert.equal(n1.status, 201, JSON.stringify(n1.data));
    assert.equal(n1.data.clusterId, defPool.id);
    assert.equal(n1.data.clusterName, '默认资源池');

    const n2 = await call('POST', '/nodes', { kind: 'frpc', name: 'pool-frpc-1', endpoint: 'http://127.0.0.1:19741', clusterId: '', upstreamNodeId: n1.data.id });
    assert.equal(n2.status, 201);
    assert.equal(n2.data.clusterId, defPool.id);

    // 单节点创建显式指定不存在的分组名报错；不填 group 则合法
    const badGroup = await call('POST', '/nodes', { kind: 'frpc', name: 'bad-group-node', endpoint: 'http://127.0.0.1:19742', group: '不存在的分组' });
    assert.equal(badGroup.status, 400);
    assert.match(badGroup.data.error, /所属分组不存在/);

    // 3. 批量导入：支持 group / 中文「分组」键，不填归默认池，新分组自动创建且无环境分类
    const imp = await call('POST', '/nodes/import', {
      autoProbe: false,
      items: [
        { kind: 'frpc', name: 'imp-store-1', endpoint: 'http://127.0.0.1:19743', group: '门店接入组', clientId: 'store-1' },
        { kind: 'frpc', name: 'imp-store-2', endpoint: 'http://127.0.0.1:19744', 分组: '门店接入组', clientId: 'store-2' },
        { kind: 'frpc', name: 'imp-pool-1', endpoint: 'http://127.0.0.1:19745', clientId: 'pool-c-1' },
      ],
    });
    assert.equal(imp.status, 200, JSON.stringify(imp.data));
    assert.equal(imp.data.created, 3, JSON.stringify(imp.data));

    const groupsAfterImport = (await call('GET', '/clusters')).data;
    assert.equal(groupsAfterImport[0].id, defPool.id, '默认资源池应排在第一位');
    const storeGroup = groupsAfterImport.find((c: any) => c.name === '门店接入组');
    assert.ok(storeGroup, '导入应自动创建分组');
    assert.equal(storeGroup.isDefault, false);
    assert.equal(storeGroup.environment, '');
    assert.equal(storeGroup.nodeCount, 2);
    const impPoolNode = (await call('GET', '/nodes')).data.find((n: any) => n.name === 'imp-pool-1');
    assert.equal(impPoolNode.clusterId, defPool.id);

    // 4. 总览只展示有节点的分组（或仅有默认池时的整体资源池）
    const emptyGroupRes = await call('POST', '/clusters', { name: '暂时空的分组' });
    assert.equal(emptyGroupRes.status, 200);
    const overview = await call('GET', '/overview?hours=1');
    const ovIds = overview.data.clusters.map((x: any) => x.cluster.id);
    assert.ok(ovIds.includes(defPool.id));
    assert.ok(ovIds.includes(storeGroup.id));
    assert.ok(!ovIds.includes(emptyGroupRes.data.id), '空分组不应在总览生成卡片');
    // 旧字段 region/environment 即使通过兼容 body 传入也不落库分类属性
    assert.equal(emptyGroupRes.data.environment, '');

    // 5. 拓扑：只为有节点的分组/默认池建泳道，无环境前缀；跨分组 frpc 跟随上游 frps 所在泳道
    // 把 n2（frpc）通过 group 名称移到 门店接入组 —— 但它上游 n1 仍在默认资源池
    const movedByName = await call('PATCH', `/nodes/${n2.data.id}`, { group: '门店接入组' });
    assert.equal(movedByName.status, 200, JSON.stringify(movedByName.data));
    assert.equal(movedByName.data.clusterId, storeGroup.id);

    const topo = await call('GET', '/topology');
    const laneIds = topo.data.lanes.map((l: any) => l.id);
    assert.ok(laneIds.includes(`lane-${defPool.id}`));
    assert.ok(laneIds.includes(`lane-${storeGroup.id}`));
    assert.ok(!laneIds.includes(`lane-${emptyGroupRes.data.id}`));
    assert.ok(topo.data.lanes.every((l: any) => !l.environment), '泳道不应携带环境分类');
    const defLane = topo.data.lanes.find((l: any) => l.clusterId === defPool.id);
    assert.equal(defLane.title, '默认资源池');
    assert.equal(defLane.subtitle.includes('production'), false);

    const n2Graph = topo.data.nodes.find((n: any) => n.refId === n2.data.id);
    assert.ok(n2Graph, '跨分组 frpc 应在拓扑中');
    assert.equal(n2Graph.laneId, `lane-${defPool.id}`, 'frpc 应跟随真实上游 frps 所在默认资源池泳道');
    assert.ok(
      topo.data.edges.some((e: any) => e.source === `node-${n1.data.id}` && e.target === n2Graph.id),
      'frps 与 frpc 之间应有真实隧道连线',
    );

    // 6. 清空分组（clusterId 传空）回到默认资源池
    const cleared = await call('PATCH', `/nodes/${n2.data.id}`, { clusterId: '' });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.clusterId, defPool.id);

    // 7. 默认资源池不可删除、不可改名、不可重复创建
    assert.equal((await call('DELETE', `/clusters/${defPool.id}`)).status, 400);
    assert.equal((await call('PATCH', `/clusters/${defPool.id}`, { name: '改名' })).status, 400);
    assert.equal((await call('POST', '/clusters', { name: '默认资源池' })).status, 409);

    // 8. 解散分组：有节点默认 409；moveToDefault=true 时节点自动回迁默认资源池
    assert.equal((await call('DELETE', `/clusters/${storeGroup.id}`)).status, 409);
    const dissolve = await call('DELETE', `/clusters/${storeGroup.id}?moveToDefault=true`);
    assert.equal(dissolve.status, 200, JSON.stringify(dissolve.data));
    const finalNodes = (await call('GET', '/nodes')).data;
    assert.ok(finalNodes.every((n: any) => n.clusterId !== storeGroup.id), '解散后不应有节点残留引用旧分组');
    const groupsFinal = (await call('GET', '/clusters')).data;
    assert.ok(!groupsFinal.some((c: any) => c.id === storeGroup.id));
    assert.ok(groupsFinal.some((c: any) => c.isDefault));
  } finally {
    await handle.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (let i = 0; i < 5; i++) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 150)); }
    }
  }
});
