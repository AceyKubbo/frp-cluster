import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp, type AppHandle } from '../server/app';
import { getNodeRaw, rowToConnInput } from '../server/db';
import {
  formatPanelConfig,
  normalizePanelConfigEnvelope,
  normalizePanelConfigSettings,
  parsePanelConfigText,
  serializePanelConfig,
} from '../server/panelConfig';

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function removeDir(dir: string): Promise<void> {
  for (let i = 0; i < 8; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await sleep(150);
    }
  }
}

test('单元：面板配置 JSON/YAML 解析、格式与校验', () => {
  const doc = {
    schema: 'frpcluster.panel-config',
    version: 1,
    exportedAt: '2026-12-24T00:00:00.000Z',
    includeSecrets: false,
    clusters: [{ name: '华东分组', description: '生产: 核心', color: '#35d6c1', tags: ['核心', 'x'] }],
    nodes: [
      {
        cluster: '华东分组',
        kind: 'frps',
        name: 'frps-1',
        endpoint: 'http://203.0.113.10:7500',
        username: 'admin',
        tags: ['入口'],
        timeoutMs: 6000,
        serverPort: null,
      },
    ],
    settings: { pollIntervalSec: 20, metricsRetentionHours: 48, allowSelfSigned: true, demoEnabled: false },
  } as const;

  const jsonText = formatPanelConfig(doc as any, 'json');
  const yamlText = formatPanelConfig(doc as any, 'yaml');
  assert.ok(jsonText.endsWith('\n'));
  assert.ok(yamlText.includes('schema: frpcluster.panel-config'));
  assert.ok(yamlText.includes('华东分组'));

  const parsedJson = parsePanelConfigText(jsonText);
  assert.equal(parsedJson.format, 'json');
  const parsedYaml = parsePanelConfigText(yamlText, undefined, 'panel.yaml');
  assert.equal(parsedYaml.format, 'yaml');
  assert.deepEqual(normalizePanelConfigEnvelope(parsedYaml.document).nodes.length, 1);
  assert.equal(parsePanelConfigText('\uFEFF{"schema":"x"}').format, 'json');
  assert.equal(parsePanelConfigText('schema: x\nversion: 1').format, 'yaml');

  assert.throws(() => parsePanelConfigText(''), /不能为空/);
  assert.throws(() => parsePanelConfigText('{bad json', 'json'), /JSON 解析失败/);
  assert.throws(() => normalizePanelConfigEnvelope({ schema: 'wrong', version: 1 }), /schema 不正确/);
  assert.throws(() => normalizePanelConfigEnvelope({ schema: 'frpcluster.panel-config', version: 2 }), /不支持的配置版本/);
  assert.throws(() => normalizePanelConfigEnvelope({ schema: 'frpcluster.panel-config', version: 1 }), /不包含任何/);
  assert.throws(
    () => normalizePanelConfigEnvelope({ schema: 'frpcluster.panel-config', version: 1, clusters: 'bad' }),
    /clusters 字段需为数组/,
  );

  assert.deepEqual(normalizePanelConfigSettings({ pollIntervalSec: 30, allowSelfSigned: false }), {
    pollIntervalSec: 30,
    allowSelfSigned: false,
  });
  assert.throws(() => normalizePanelConfigSettings({ pollIntervalSec: 1 }), /pollIntervalSec/);
  assert.throws(() => normalizePanelConfigSettings({ metricsRetentionHours: 9999 }), /metricsRetentionHours/);
  assert.throws(() => normalizePanelConfigSettings({ allowSelfSigned: 'yes' }), /allowSelfSigned/);
});

test('API：面板数据配置 JSON/YAML 导出导入、预演、凭据与权限', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'frpcluster-panel-config-'));
  const adminPass = 'AdminPass12345!';
  const handle: AppHandle = createApp({
    dbPath: path.join(tmp, 'panel.db'),
    dataDir: tmp,
    seedDemo: false,
    startMonitor: false,
    adminPassword: adminPass,
  });
  const server = handle.app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}/api/v1`;

  let cookie = '';
  const call = async (method: string, pathPart: string, body?: unknown, opts: { rawCookie?: string; skipCsrf?: boolean } = {}) => {
    const headers: Record<string, string> = {};
    if (opts.rawCookie !== undefined) headers.Cookie = opts.rawCookie;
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
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // keep text
    }
    return { status: r.status, data, text, headers: r.headers };
  };

  try {
    const login = await call('POST', '/auth/login', { username: 'admin', password: adminPass }, { skipCsrf: true });
    assert.equal(login.status, 200);
    const adminCookie = cookie;

    // 创建两个账号：operator 与 viewer
    for (const [username, role] of [['operator1', 'operator'], ['viewer1', 'viewer']] as const) {
      const r = await call('POST', '/users', { username, displayName: username, password: 'UserPass12345!', role });
      assert.equal(r.status, 200, r.text);
    }
    const loginAs = async (username: string) => {
      const saved = cookie;
      const r = await call('POST', '/auth/login', { username, password: 'UserPass12345!' }, { skipCsrf: true });
      assert.equal(r.status, 200);
      const c = cookie;
      cookie = saved;
      return c;
    };
    const operatorCookie = await loginAs('operator1');
    const viewerCookie = await loginAs('viewer1');

    // 准备分组与节点
    const group = await call('POST', '/clusters', { name: '华东分组', description: '生产核心', color: '#35d6c1', tags: ['核心'] });
    assert.equal(group.status, 200, group.text);
    const frps = await call('POST', '/nodes', {
      kind: 'frps',
      name: 'frps-1',
      endpoint: 'http://203.0.113.10:7500',
      username: 'admin',
      password: 'FrpsPass12345!',
      cluster: '华东分组',
      tags: ['入口'],
      sshEnabled: true,
      sshHost: '203.0.113.10',
      sshPort: 22,
      sshUser: 'root',
      sshAuthType: 'password',
      sshPassword: 'SshPass12345!',
      configPath: '/etc/frp/frps.toml',
      serviceName: 'frps',
    });
    assert.ok(frps.status === 200 || frps.status === 201, frps.text);
    const frpc = await call('POST', '/nodes', {
      kind: 'frpc',
      name: 'frpc-1',
      endpoint: 'http://10.1.1.11:7400',
      username: 'admin',
      password: 'FrpcPass12345!',
      cluster: '华东分组',
      serverAddr: '203.0.113.10',
      serverPort: 7000,
      clientId: 'edge-01',
      upstreamNodeId: frps.data.id,
      tags: ['门店'],
    });
    assert.ok(frpc.status === 200 || frpc.status === 201, frpc.text);

    // 1. 导出 JSON（不含凭据）
    const expJson = await call('GET', '/panel-config/export?format=json');
    assert.equal(expJson.status, 200, expJson.text);
    assert.match(expJson.headers.get('content-type') || '', /application\/json/);
    assert.match(expJson.headers.get('content-disposition') || '', /attachment; filename="frpcluster-panel-config-.*\.json"/);
    const jsonDoc = JSON.parse(expJson.text);
    assert.equal(jsonDoc.schema, 'frpcluster.panel-config');
    assert.equal(jsonDoc.version, 1);
    assert.equal(jsonDoc.includeSecrets, false);
    assert.ok(jsonDoc.clusters.some((c: any) => c.name === '华东分组'));
    const expFrps = jsonDoc.nodes.find((n: any) => n.name === 'frps-1');
    const expFrpc = jsonDoc.nodes.find((n: any) => n.name === 'frpc-1');
    assert.ok(expFrps && expFrpc);
    assert.equal(expFrpc.upstreamNode, 'frps-1');
    assert.equal(expFrpc.cluster, '华东分组');
    assert.equal(expFrps.password, undefined, '默认导出不得包含明文密码');
    assert.equal(expFrps.sshPassword, undefined, '默认导出不得包含 SSH 密码');
    assert.ok(jsonDoc.settings && jsonDoc.settings.pollIntervalSec);

    // 2. 导出 YAML（不含凭据）
    const expYaml = await call('GET', '/panel-config/export?format=yaml');
    assert.equal(expYaml.status, 200, expYaml.text);
    assert.match(expYaml.headers.get('content-type') || '', /application\/yaml/);
    assert.match(expYaml.headers.get('content-disposition') || '', /\.yaml"/);
    const yamlDoc = (globalThis as any).Bun.YAML.parse(expYaml.text) as any;
    assert.equal(yamlDoc.schema, 'frpcluster.panel-config');
    assert.equal(yamlDoc.nodes.find((n: any) => n.name === 'frps-1').password, undefined);
    assert.equal(yamlDoc.nodes.find((n: any) => n.name === 'frpc-1').upstreamNode, 'frps-1');

    // 3. 凭据导出权限：operator/viewer 不可含凭据，admin 可以
    const opSecret = await call('GET', '/panel-config/export?format=json&includeSecrets=true', undefined, { rawCookie: operatorCookie });
    assert.equal(opSecret.status, 403);
    const viewerSecret = await call('GET', '/panel-config/export?format=yaml&includeSecrets=1', undefined, { rawCookie: viewerCookie });
    assert.equal(viewerSecret.status, 403);
    const viewerPlain = await call('GET', '/panel-config/export?format=json', undefined, { rawCookie: viewerCookie });
    assert.equal(viewerPlain.status, 200);
    const adminSecret = await call('GET', '/panel-config/export?format=json&includeSecrets=true');
    assert.equal(adminSecret.status, 200);
    const secretDoc = JSON.parse(adminSecret.text);
    assert.equal(secretDoc.includeSecrets, true);
    assert.equal(secretDoc.nodes.find((n: any) => n.name === 'frps-1').password, 'FrpsPass12345!');
    assert.equal(secretDoc.nodes.find((n: any) => n.name === 'frps-1').sshPassword, 'SshPass12345!');
    assert.equal(secretDoc.nodes.find((n: any) => n.name === 'frpc-1').password, 'FrpcPass12345!');

    const badFormat = await call('GET', '/panel-config/export?format=toml');
    assert.equal(badFormat.status, 400);

    // 4. 构造 YAML 导入文档：新分组 + 新 frps/frpc + 更新已有 frpc + 系统设置
    const importYaml = [
      'schema: frpcluster.panel-config',
      'version: 1',
      'clusters:',
      '  - name: 导入分组',
      '    description: 来自 YAML 导入',
      '    color: "#62a8ff"',
      '    tags: [导入, yaml]',
      'nodes:',
      '  - cluster: 导入分组',
      '    kind: frps',
      '    name: import-frps-1',
      '    endpoint: http://198.51.100.10:7500',
      '    username: admin',
      '    password: "ImportFrpsPass!"',
      '    timeoutMs: 8000',
      '    tags: [导入, 入口]',
      '  - cluster: 导入分组',
      '    kind: frpc',
      '    name: import-frpc-1',
      '    endpoint: http://10.9.9.9:7400',
      '    username: admin',
      '    password: "ImportFrpcPass!"',
      '    serverAddr: 198.51.100.10',
      '    serverPort: 7000',
      '    clientId: import-edge-01',
      '    upstreamNode: import-frps-1',
      '    sshEnabled: true',
      '    sshHost: 10.9.9.9',
      '    sshUser: root',
      '    sshAuthType: key',
      '    sshPrivateKey: |',
      '      -----BEGIN KEY-----',
      '      test-key-material',
      '      -----END KEY-----',
      '    configPath: /etc/frp/frpc.toml',
      '    serviceName: frpc',
      '    tags: [导入]',
      '  - cluster: 华东分组',
      '    kind: frpc',
      '    name: frpc-1',
      '    endpoint: http://10.1.1.11:7400',
      '    username: admin-updated',
      '    tags: [门店, 已更新]',
      '    upstreamNode: frps-1',
      'settings:',
      '  pollIntervalSec: 30',
      '  metricsRetentionHours: 48',
      '  allowSelfSigned: false',
      '  demoEnabled: true',
      '',
    ].join('\n');

    // 5. dryRun 预演：返回统计但不写入数据库
    const dry = await call('POST', '/panel-config/import', { content: importYaml, format: 'yaml', dryRun: true });
    assert.equal(dry.status, 200, dry.text);
    assert.equal(dry.data.dryRun, true);
    assert.equal(dry.data.format, 'yaml');
    assert.equal(dry.data.clusters.created, 1);
    assert.equal(dry.data.clusters.updated, 0);
    assert.equal(dry.data.nodes.created, 2);
    assert.equal(dry.data.nodes.updated, 1);
    assert.equal(dry.data.nodes.failed, 0);
    assert.equal(dry.data.settingsApplied, true);
    assert.equal(dry.data.warnings.length, 0, JSON.stringify(dry.data.warnings));

    const afterDryNodes = await call('GET', '/nodes');
    assert.ok(!afterDryNodes.data.some((n: any) => n.name === 'import-frps-1'), 'dryRun 不应写入节点');
    const afterDryClusters = await call('GET', '/clusters');
    assert.ok(!afterDryClusters.data.some((c: any) => c.name === '导入分组'), 'dryRun 不应写入分组');
    const afterDrySettings = await call('GET', '/settings');
    assert.notEqual(afterDrySettings.data.pollIntervalSec, 30, 'dryRun 不应写入系统设置');
    assert.equal((await call('GET', '/nodes')).data.find((n: any) => n.name === 'frpc-1').username, 'admin', 'dryRun 不应更新已有节点');

    // 6. 正式导入
    const imp = await call('POST', '/panel-config/import', { content: importYaml, format: 'yaml', dryRun: false });
    assert.equal(imp.status, 200, imp.text);
    assert.equal(imp.data.dryRun, false);
    assert.equal(imp.data.clusters.created, 1);
    assert.equal(imp.data.nodes.created, 2);
    assert.equal(imp.data.nodes.updated, 1);
    assert.equal(imp.data.nodes.failed, 0);
    assert.equal(imp.data.settingsApplied, true);

    const clustersAfter = await call('GET', '/clusters');
    const importedGroup = clustersAfter.data.find((c: any) => c.name === '导入分组');
    assert.ok(importedGroup);
    assert.equal(importedGroup.color, '#62a8ff');
    assert.equal(importedGroup.description, '来自 YAML 导入');

    const nodesAfter = await call('GET', '/nodes');
    const newFrps = nodesAfter.data.find((n: any) => n.name === 'import-frps-1');
    const newFrpc = nodesAfter.data.find((n: any) => n.name === 'import-frpc-1');
    const updatedFrpc = nodesAfter.data.find((n: any) => n.name === 'frpc-1');
    assert.ok(newFrps && newFrpc && updatedFrpc);
    assert.equal(newFrps.clusterName, '导入分组');
    assert.equal(newFrps.timeoutMs, 8000);
    assert.equal(newFrps.hasPassword, true);
    assert.equal(newFrps.hasSshSecret, false);
    assert.equal(newFrpc.upstreamNodeId, newFrps.id, 'upstreamNode 应按名称解析为 frps 节点 ID');
    assert.equal(newFrpc.sshEnabled, true);
    assert.equal(newFrpc.sshAuthType, 'key');
    assert.equal(newFrpc.hasSshSecret, true);
    assert.equal(newFrpc.hasPassword, true);
    assert.equal(updatedFrpc.username, 'admin-updated');
    assert.deepEqual(updatedFrpc.tags, ['门店', '已更新']);
    assert.equal(updatedFrpc.upstreamNodeId, frps.data.id);
    assert.equal(updatedFrpc.hasPassword, true, '导入未提供密码时应保留原有密码');

    // 检查新节点凭据已加密保存并可解密回读
    const rawFrps = getNodeRaw(handle.db, newFrps.id);
    assert.equal(rowToConnInput(handle.db, rawFrps).password, 'ImportFrpsPass!');
    const rawFrpc = getNodeRaw(handle.db, newFrpc.id);
    const connFrpc = rowToConnInput(handle.db, rawFrpc);
    assert.equal(connFrpc.password, 'ImportFrpcPass!');
    assert.ok(connFrpc.sshPrivateKey?.includes('test-key-material'));
    const rawUpdated = getNodeRaw(handle.db, updatedFrpc.id);
    assert.equal(rowToConnInput(handle.db, rawUpdated).password, 'FrpcPass12345!', '未提供密码字段时不得清空原密码');

    const settingsAfter = await call('GET', '/settings');
    assert.equal(settingsAfter.data.pollIntervalSec, 30);
    assert.equal(settingsAfter.data.metricsRetentionHours, 48);
    assert.equal(settingsAfter.data.allowSelfSigned, false);

    // 7. 再次导入相同内容（幂等更新，不重复创建）
    const again = await call('POST', '/panel-config/import', { content: importYaml, format: 'yaml' });
    assert.equal(again.status, 200, again.text);
    assert.equal(again.data.clusters.created, 0);
    assert.equal(again.data.clusters.updated, 1);
    assert.equal(again.data.nodes.created, 0);
    assert.equal(again.data.nodes.updated, 3);
    assert.equal(again.data.nodes.failed, 0);
    const nodesAfterAgain = await call('GET', '/nodes');
    assert.equal(nodesAfterAgain.data.filter((n: any) => n.name === 'import-frps-1').length, 1);
    assert.equal(nodesAfterAgain.data.filter((n: any) => n.name === 'import-frpc-1').length, 1);

    // 8. JSON 导入（导出文档可直接回灌）+ includeSettings=false 跳过系统设置
    const jsonRoundtrip = JSON.parse(expJson.text);
    jsonRoundtrip.settings.pollIntervalSec = 25;
    const impJson = await call('POST', '/panel-config/import', {
      content: JSON.stringify(jsonRoundtrip),
      format: 'json',
      includeSettings: false,
    });
    assert.equal(impJson.status, 200, impJson.text);
    assert.equal(impJson.data.format, 'json');
    assert.equal(impJson.data.settingsApplied, false);
    assert.ok(impJson.data.items.some((it: any) => it.type === 'settings' && it.status === 'skipped'));
    assert.equal((await call('GET', '/settings')).data.pollIntervalSec, 30, 'includeSettings=false 不应修改设置');
    assert.ok(impJson.data.nodes.updated >= 2, '回灌已有节点应更新而不是重复创建');

    // 9. 非管理员 operator 导入：节点可导入，系统设置自动跳过并给出 warning
    const opImportYaml = [
      'schema: frpcluster.panel-config',
      'version: 1',
      'clusters: []',
      'nodes:',
      '  - cluster: 导入分组',
      '    kind: frps',
      '    name: operator-import-frps',
      '    endpoint: http://198.51.100.20:7500',
      'settings:',
      '  pollIntervalSec: 60',
      '',
    ].join('\n');
    const opImport = await call('POST', '/panel-config/import', { content: opImportYaml, format: 'yaml' }, { rawCookie: operatorCookie });
    assert.equal(opImport.status, 200, opImport.text);
    assert.equal(opImport.data.nodes.created, 1);
    assert.equal(opImport.data.settingsApplied, false);
    assert.ok(opImport.data.warnings.some((w: string) => w.includes('非管理员')), JSON.stringify(opImport.data.warnings));
    assert.ok(opImport.data.items.some((it: any) => it.type === 'settings' && it.status === 'skipped'));
    assert.equal((await call('GET', '/settings')).data.pollIntervalSec, 30, '非管理员导入不得修改系统设置');

    // 10. viewer 无权导入
    const viewerImport = await call('POST', '/panel-config/import', { content: opImportYaml, format: 'yaml' }, { rawCookie: viewerCookie });
    assert.equal(viewerImport.status, 403);

    // 11. 错误处理与部分失败
    const badJson = await call('POST', '/panel-config/import', { content: '{bad', format: 'json' });
    assert.equal(badJson.status, 400);
    const badSchema = await call('POST', '/panel-config/import', { document: { schema: 'x', version: 1, nodes: [] } });
    assert.equal(badSchema.status, 400);
    const emptyBody = await call('POST', '/panel-config/import', {});
    assert.equal(emptyBody.status, 400);

    const partialYaml = [
      'schema: frpcluster.panel-config',
      'version: 1',
      'clusters: []',
      'nodes:',
      '  - cluster: 导入分组',
      '    kind: frps',
      '    name: bad-node',
      '    endpoint: ftp://198.51.100.30:7500',
      '  - cluster: 导入分组',
      '    kind: frps',
      '    name: good-node',
      '    endpoint: http://198.51.100.31:7500',
      '    upstreamNode: missing-upstream',
      '',
    ].join('\n');
    const partial = await call('POST', '/panel-config/import', { content: partialYaml, format: 'yaml' });
    assert.equal(partial.status, 200, partial.text);
    assert.equal(partial.data.clusters.created, 0);
    assert.equal(partial.data.nodes.created, 1);
    assert.equal(partial.data.nodes.failed, 1);
    assert.ok(partial.data.warnings.some((w: string) => w.includes('missing-upstream')));
    assert.ok(partial.data.items.some((it: any) => it.status === 'failed' && it.name === 'bad-node'));
    assert.ok(!(await call('GET', '/nodes')).data.some((n: any) => n.name === 'bad-node'));
    assert.ok((await call('GET', '/nodes')).data.some((n: any) => n.name === 'good-node'));

    // 12. 审计日志记录
    const audit = await call('GET', '/audit?action=panel_config&limit=50');
    assert.equal(audit.status, 200);
    assert.ok(audit.data.items.some((it: any) => it.action === 'panel_config.export'));
    assert.ok(audit.data.items.some((it: any) => it.action === 'panel_config.import'));

    // 13. serializePanelConfig 直接校验演示数据过滤（此处无演示数据）
    const directDoc = serializePanelConfig(handle.db, { includeSecrets: false });
    assert.ok(directDoc.nodes.some((n) => n.name === 'frps-1'));
    assert.equal(directDoc.nodes.find((n) => n.name === 'frps-1')?.password, undefined);
    cookie = adminCookie;
  } finally {
    try {
      (server as any).closeAllConnections?.();
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => server.close(() => resolve())).catch(() => {});
    await handle.close().catch(() => {});
    await removeDir(tmp);
  }
});
