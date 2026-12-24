import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  PROXY_TYPES,
  VISITOR_TYPES,
  buildProxyDefinition,
  buildVisitorDefinition,
  extractProxyFlat,
  flattenProxyDefinition,
  flattenVisitorDefinition,
  normalizeVisitorDto,
  proxyDtoFromDefinition,
  proxyToTomlItem,
  validateClientTomlSemantics,
  validateProxyDefinition,
  validateVisitorDefinition,
  visitorToTomlItem,
} from '../server/frp/definitions';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { normalizeFrpsProxy, isProxyOnlineStatus, collectFrpsHttp, collectFrpcHttp } from '../server/frp/adapter';
import { deepMergeClientToml, parseToml, stringifyToml } from '../server/toml';
import { buildStoreProxyFromTemplate, buildStoreVisitorFromTemplate } from '../server/batch';

test('协议模型：全部 8 种代理类型的 ProxyDefinition 归一化与严格校验', () => {
  assert.deepEqual([...PROXY_TYPES], ['tcp', 'udp', 'http', 'https', 'tcpmux', 'stcp', 'sudp', 'xtcp']);

  // TCP / UDP
  for (const t of ['tcp', 'udp'] as const) {
    const def = validateProxyDefinition({ name: `${t}-1`, type: t, [t]: { localIP: '10.0.0.2', localPort: 8080, remotePort: 30080 } });
    assert.deepEqual(def, { name: `${t}-1`, type: t, [t]: { localIP: '10.0.0.2', localPort: 8080, remotePort: 30080 } });
  }

  // STCP / SUDP / XTCP 加密共享协议：secretKey 与 allowUsers 保留，remotePort 剥离
  for (const t of ['stcp', 'sudp', 'xtcp'] as const) {
    const def = validateProxyDefinition({
      name: `sec-${t}`,
      type: t,
      [t]: { localIP: '127.0.0.1', localPort: 22, remotePort: 12345, secretKey: '{{SECRET_rq7l52vc}}', allowUsers: ['alice', 'bob'] },
    });
    const sub = def[t];
    assert.equal(sub.secretKey, '{{SECRET_rq7l52vc}}');
    assert.deepEqual(sub.allowUsers, ['alice', 'bob']);
    assert.equal(sub.remotePort, undefined, `${t} 不应包含公网 remotePort`);
    assert.equal(def.tcp, undefined);
  }

  // 切换类型时仅保留当前 type 对应子块（即使输入带有残留旧块）
  const switched = validateProxyDefinition({
    name: 'switch-1',
    type: 'xtcp',
    tcp: { localIP: '127.0.0.1', localPort: 22, remotePort: 2222 },
    xtcp: { localPort: 3389, secretKey: 'sk-x' },
  });
  assert.deepEqual(Object.keys(switched).sort(), ['name', 'type', 'xtcp']);
  assert.equal(switched.xtcp.multiplexer, undefined);

  // tcpmux：自动补 multiplexer=httpconnect，校验域名/子域名至少一项
  const mux = validateProxyDefinition({ name: 'mux-1', type: 'tcpmux', tcpmux: { localPort: 8080, subdomain: 'svc' } });
  assert.equal(mux.tcpmux.multiplexer, 'httpconnect');
  assert.throws(() => validateProxyDefinition({ name: 'bad-http', type: 'http', http: { localPort: 8080 } }), /customDomains|subdomain/);

  // 扁平 ProxyDto / 逗号分隔列表兼容
  const fromDto = buildProxyDefinition({
    name: 'flat-stcp',
    type: 'stcp',
    localIP: '127.0.0.1',
    localPort: 22,
    secretKey: 'abc',
    allowUsers: 'u1, u2',
    status: 'running',
    curConns: 5,
  });
  const flatSub = fromDto.stcp;
  assert.deepEqual(flatSub.allowUsers, ['u1', 'u2']);
  assert.equal((flatSub as any).status, undefined, '不得把运行状态字段混入 Store 下发参数');
  assert.equal((flatSub as any).curConns, undefined);

  // TOML 扁平转换
  const tomlItem = proxyToTomlItem(fromDto, false);
  assert.equal(tomlItem.stcp, undefined);
  assert.equal(tomlItem.secretKey, 'abc');
  assert.deepEqual(tomlItem.allowUsers, ['u1', 'u2']);

  const roundTripDto = proxyDtoFromDefinition(flattenProxyDefinition(fromDto));
  assert.equal(roundTripDto.secretKey, 'abc');
  assert.deepEqual(roundTripDto.allowUsers, ['u1', 'u2']);
});

test('Visitor 模型：VisitorDefinition 构建、默认值与校验规则', () => {
  assert.deepEqual([...VISITOR_TYPES], ['stcp', 'sudp', 'xtcp']);

  // STCP Visitor 基础字段与默认 bindAddr
  const stcpV = validateVisitorDefinition({
    name: 'visit-stcp',
    type: 'stcp',
    stcp: { serverName: 'secret-ssh', secretKey: '{{SECRET_rq7l52vc}}', bindPort: 13389 },
  });
  assert.equal(stcpV.stcp.bindAddr, '127.0.0.1');
  assert.equal(stcpV.stcp.serverName, 'secret-ssh');
  assert.equal(stcpV.stcp.bindPort, 13389);

  // 扁平输入（TOML / DTO）同样支持
  const flatV = buildVisitorDefinition({ name: 'visit-flat', type: 'sudp', serverName: 'dns-sec', secretKey: 'k', bindPort: 15353 });
  assert.equal(flatV.sudp.serverName, 'dns-sec');
  const flatT = flattenVisitorDefinition(validateVisitorDefinition(flatV));
  assert.equal(flatT.stcp, undefined);
  assert.equal(flatT.sudp, undefined);
  assert.equal(flatT.serverName, 'dns-sec');

  // sudp 不允许负数 bindPort，普通 stcp 允许非零负数（上游语义：不监听端口仅接收重定向）
  assert.throws(() => validateVisitorDefinition({ name: 'sudp-neg', type: 'sudp', sudp: { serverName: 'x', bindPort: -1 } }), /SUDP/);
  const stcpNeg = validateVisitorDefinition({ name: 'stcp-neg', type: 'stcp', stcp: { serverName: 'x', bindPort: -1 } });
  assert.equal(stcpNeg.stcp.bindPort, -1);

  // XTCP 默认 protocol=quic，且只接受 quic/kcp
  const xtcpV = validateVisitorDefinition({ name: 'visit-xtcp', type: 'xtcp', xtcp: { serverName: 'p2p', bindPort: 13390 } });
  assert.equal(xtcpV.xtcp.protocol, 'quic');
  assert.throws(() => validateVisitorDefinition({ name: 'bad-x', type: 'xtcp', xtcp: { serverName: 'p', bindPort: 1, protocol: 'tcp' } }), /quic 或 kcp/);

  // 必填项校验：serverName / bindPort / type / name 与 PUT 名称一致性
  assert.throws(() => validateVisitorDefinition({ name: 'v1', type: 'stcp', stcp: { bindPort: 1234 } }), /serverName/);
  assert.throws(() => validateVisitorDefinition({ name: 'v1', type: 'stcp', stcp: { serverName: 's', bindPort: 0 } }), /bindPort/);
  assert.throws(() => validateVisitorDefinition({ name: 'v1', type: 'tcp', tcp: { serverName: 's', bindPort: 1234 } }), /Visitor 类型/);
  assert.throws(() => validateVisitorDefinition({ name: 'other', type: 'stcp', stcp: { serverName: 's', bindPort: 1234 } }, { isUpdate: true, urlName: 'v1' }), /必须.*一致|一致/);

  // DTO 归一化（Store 来源 -> running，文件来源 -> configured，禁用 -> disabled）
  const storeDto = normalizeVisitorDto(stcpV, 'store');
  assert.equal(storeDto.status, 'running');
  assert.equal(storeDto.serverName, 'secret-ssh');
  const fileDto = normalizeVisitorDto({ name: 'fv', type: 'stcp', serverName: 's', bindPort: 13389 }, 'file');
  assert.equal(fileDto.status, 'configured');
  const disabledDto = normalizeVisitorDto({ ...stcpV.stcp, name: 'dv', type: 'stcp', enabled: false }, 'store');
  assert.equal(disabledDto.status, 'disabled');

  // TOML Visitor 转换
  const vToml = visitorToTomlItem(fileDto, true);
  assert.equal(vToml.serverName, 's');
  assert.equal(vToml.bindPort, 13389);
  assert.equal(vToml.type, 'stcp');
});

test('TOML 合并：deepMergeClientToml 按名合并 proxies/visitors，支持 __delete 与嵌套块拍平', () => {
  const base = parseToml(
    [
      'serverAddr = "frps.example.com"',
      'serverPort = 7000',
      '',
      '[[proxies]]',
      'name = "keep-me"',
      'type = "tcp"',
      'localPort = 22',
      'remotePort = 20022',
      '',
      '[[proxies]]',
      'name = "update-me"',
      'type = "stcp"',
      'localIP = "192.168.1.5"',
      'localPort = 3389',
      'secretKey = "old-sk"',
      '',
      '[[visitors]]',
      'name = "old-v"',
      'type = "stcp"',
      'serverName = "remote-a"',
      'bindPort = 13000',
      'secretKey = "v-sk"',
      '',
    ].join('\n'),
  );

  const patch = parseToml(
    [
      '[[proxies]]',
      'name = "update-me"',
      'type = "stcp"',
      'secretKey = "new-sk"',
      '',
      '[[visitors]]',
      'name = "old-v"',
      '__delete = true',
      '',
      '[[visitors]]',
      'name = "new-v"',
      'type = "xtcp"',
      'serverName = "xtcp-b"',
      'secretKey = "x-sk"',
      'bindPort = 13390',
    ].join('\n'),
  );

  const merged = deepMergeClientToml(base, patch, {
    normalizeProxyPatch: (it) => proxyToTomlItem(it, false),
    normalizeProxyNew: (it) => proxyToTomlItem(it, true),
    normalizeVisitorPatch: (it) => visitorToTomlItem(it, false),
    normalizeVisitorNew: (it) => visitorToTomlItem(it, true),
  });
  // 序列化后必须仍是合法 TOML 且通过语义校验
  const text = stringifyToml(merged);
  const reparsed = validateTomlRoundTrip(text);
  validateClientTomlSemantics(reparsed);

  assert.equal(reparsed.proxies.length, 2, '未提及的 keep-me 代理必须保留');
  const upd = reparsed.proxies.find((p: any) => p.name === 'update-me');
  assert.equal(upd.secretKey, 'new-sk');
  assert.equal(upd.localIP, '192.168.1.5', '局部 patch 未指定的 localIP 不得被默认值覆盖');
  assert.equal(upd.localPort, 3389);

  assert.equal(reparsed.visitors.length, 1, '__delete=true 的 Visitor 应被删除');
  assert.equal(reparsed.visitors[0].name, 'new-v');
  assert.equal(reparsed.visitors[0].protocol, 'quic', '新增 XTCP Visitor 自动补默认 protocol');

  // 嵌套 Store 子块形式的 patch 自动拍平为 TOML 扁平项
  const nestedPatchMerged = deepMergeClientToml(reparsed, {
    proxies: [{ name: 'nested-ok', type: 'stcp', stcp: { localPort: 443, secretKey: 'n-sk' } }],
  }, {
    normalizeProxyNew: (it) => proxyToTomlItem(it, true),
    normalizeProxyPatch: (it) => proxyToTomlItem(it, false),
  });
  const nestedItem = nestedPatchMerged.proxies.find((p: any) => p.name === 'nested-ok');
  assert.equal(nestedItem.localPort, 443);
  assert.equal(nestedItem.stcp, undefined);

  // mergeListByName: false 保持传统整体覆盖语义
  const replaced = deepMergeClientToml(base, { proxies: [] }, { mergeListByName: false });
  assert.deepEqual(replaced.proxies, []);

  // 运行结果不含函数/undefined，stringifyToml 正常
  assert.ok(stringifyToml(nestedPatchMerged).length > 0);
  assert.ok(extractProxyFlat({ stcp: { localPort: 22 } }).localPort === 22);
});

function validateTomlRoundTrip(text: string): Record<string, any> {
  return parseToml(text);
}

test('TOML 语义校验：拦截嵌套类型子表、缺字段 Visitor、重复名称与非法协议', () => {
  assert.throws(
    () => validateClientTomlSemantics(parseToml('[[proxies]]\nname = "a"\ntype = "stcp"\nlocalPort = 22\n[proxies.stcp]\nsecretKey = "x"\n')),
    /平铺/,
  );
  assert.throws(
    () => validateClientTomlSemantics(parseToml('[[visitors]]\nname = "v"\ntype = "stcp"\nbindPort = 13389\n')),
    /serverName/,
  );
  assert.throws(
    () => validateClientTomlSemantics(parseToml('[[visitors]]\nname = "v"\ntype = "stcp"\nserverName = "s"\n')),
    /bindPort/,
  );
  assert.throws(
    () => validateClientTomlSemantics(parseToml('[[proxies]]\nname = "a"\ntype = "tcp"\nlocalPort = 22\n[[proxies]]\nname = "a"\ntype = "tcp"\nlocalPort = 23\n')),
    /重复名称/,
  );
  assert.throws(
    () => validateClientTomlSemantics(parseToml('[[visitors]]\nname = "v"\ntype = "tcp"\nserverName = "s"\nbindPort = 80\n')),
    /非法/,
  );
  assert.doesNotThrow(() =>
    validateClientTomlSemantics(parseToml('[[proxies]]\nname = "ok"\ntype = "xtcp"\nlocalPort = 22\nsecretKey = "sk"\n')),
  );
});

test('frps 代理归一化：兼容 V2 spec/status 结构与 V1 加密代理', () => {
  // V2 结构（V2ProxyResp：spec.type / spec.stcp / status.phase / status.curConns）
  const v2Stcp = normalizeFrpsProxy(
    {
      name: 'user1.stcp-rdp',
      clientID: 'cid-9',
      user: 'user1',
      spec: { type: 'stcp', stcp: { remotePort: 0, multiplexer: undefined } },
      status: { phase: 'online', curConns: 7, todayTrafficIn: 111, todayTrafficOut: 222 },
    },
    '',
  );
  assert.equal(v2Stcp.type, 'stcp');
  assert.equal(v2Stcp.status, 'online');
  assert.ok(isProxyOnlineStatus(v2Stcp.status));
  assert.equal(v2Stcp.curConns, 7);
  assert.equal(v2Stcp.todayTrafficIn, 111);
  assert.equal(v2Stcp.clientId, 'cid-9');
  assert.equal(v2Stcp.user, 'user1');
  assert.equal(v2Stcp.name, 'user1.stcp-rdp');
  assert.equal(v2Stcp.remotePort, undefined, 'stcp 无公网 remotePort');

  // V2 离线项的 status.phase = offline，不能被当成 "[object Object]"
  const v2Offline = normalizeFrpsProxy({
    name: 'old-tcp',
    spec: { type: 'tcp', tcp: { remotePort: 20001 } },
    status: { phase: 'offline', curConns: 0 },
  });
  assert.equal(v2Offline.status, 'offline');
  assert.equal(v2Offline.remotePort, 20001);

  // V1 stcp conf 兼容 local_port / secretKey / allow_users
  const v1Stcp = normalizeFrpsProxy(
    { name: 's1', status: 'online', conf: { local_port: 3389, local_ip: '127.0.0.1', secret_key: 'legacy-sk', allow_users: ['a'] } },
    'stcp',
  );
  assert.equal(v1Stcp.type, 'stcp');
  assert.equal(v1Stcp.localPort, 3389);
  assert.equal(v1Stcp.secretKey, 'legacy-sk');
  assert.deepEqual(v1Stcp.allowUsers, ['a']);
});

test('批量模板：proxy.create 支持 stcp/xtcp/sudp，visitor.create 模板与端口步长', () => {
  const node = { name: 'edge-01', clientId: 'cid-edge-01' };
  const stcp = buildStoreProxyFromTemplate(
    { nameTemplate: '{{nodeName}}-stcp', type: 'stcp', localIP: '127.0.0.1', localPort: 22, secretKey: '{{nodeName}}-sk', allowUsers: 'ops, dev' },
    node,
    1,
    0,
  );
  assert.equal(stcp.type, 'stcp');
  assert.equal(stcp.stcp.secretKey, 'edge-01-sk');
  assert.deepEqual(stcp.stcp.allowUsers, ['ops', 'dev']);
  assert.equal(stcp.stcp.remotePort, undefined);

  // stcp 省略 secretKey 时自动生成非空随机密钥
  const autoKeyProxy = buildStoreProxyFromTemplate({ nameTemplate: 'auto-stcp', type: 'stcp', localPort: 22 }, node, 1, 0);
  assert.ok(String(autoKeyProxy.stcp.secretKey).startsWith('sk-'));

  // sudp / xtcp / tcpmux 表单模板
  const sudp = buildStoreProxyFromTemplate({ nameTemplate: 's1', type: 'sudp', localPort: 53 }, node, 1, 0);
  assert.equal(sudp.type, 'sudp');
  const xtcp = buildStoreProxyFromTemplate({ nameTemplate: 'x1', type: 'xtcp', localPort: 3389, secretKey: 'k' }, node, 1, 0);
  assert.equal(xtcp.xtcp.secretKey, 'k');

  // Visitor 批量模板：bindPort 默认步长 0（各机同端口），serverName 支持占位符，secretKey 留空保持空
  const v1 = buildStoreVisitorFromTemplate(
    { nameTemplate: '{{nodeName}}-v-{{index}}', type: 'stcp', serverName: 'target-{{index}}', bindPort: 13389 },
    node,
    1,
    0,
  );
  const v2 = buildStoreVisitorFromTemplate(
    { nameTemplate: '{{nodeName}}-v-{{index}}', type: 'stcp', serverName: 'target-{{index}}', bindPort: 13389 },
    { name: 'edge-02' },
    2,
    1,
  );
  assert.equal(v1.name, 'edge-01-v-1');
  assert.equal(v1.stcp.serverName, 'target-1');
  assert.equal(v1.stcp.bindPort, 13389);
  assert.equal(v2.stcp.bindPort, 13389, 'Visitor bindPort 默认不随目标递增（本地回环监听）');
  assert.equal(v1.stcp.secretKey, undefined, 'Visitor secretKey 留空时不应随机生成');

  // xtcp Visitor 默认 protocol=quic，支持 portStep 递增 bindPort
  const xv = buildStoreVisitorFromTemplate(
    { nameTemplate: 'xv-{{index}}', type: 'xtcp', serverName: 'xp', secretKey: 'k', bindPort: 20000, portStep: 10 },
    node,
    3,
    2,
  );
  assert.equal(xv.xtcp.bindPort, 20020);
  assert.equal(xv.xtcp.protocol, 'quic');
});

test('HTTP 适配器集成：frps V2 分页（pageSize<=200）与 frpc Store/TOML 合并优先级', async () => {
  const seenPaths: string[] = [];
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    seenPaths.push(url.pathname + url.search);
    const send = (data: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (url.pathname === '/api/serverinfo') {
      return send({ version: '0.72.1', bindPort: 7000, proxyTypeCount: { stcp: 1, tcp: 201 } });
    }
    if (url.pathname === '/api/clients') return send([]);
    if (url.pathname === '/api/v2/proxies') {
      const page = Number(url.searchParams.get('page') || '1');
      const pageSize = Number(url.searchParams.get('pageSize') || '0');
      assert.ok(pageSize <= 200, 'V2 pageSize 不得超过 frps 上限 200');
      if (page === 1) {
        const items = Array.from({ length: pageSize }, (_, i) => ({
          name: `tcp-${i}`,
          clientID: 'c1',
          spec: { type: 'tcp', tcp: { remotePort: 20000 + i } },
          status: { phase: 'online', curConns: 1, todayTrafficIn: 10, todayTrafficOut: 20 },
        }));
        return send({ total: 201, page: 1, pageSize, items });
      }
      if (page === 2) {
        return send({
          total: 201,
          page: 2,
          pageSize,
          items: [{ name: 's1', clientID: 'c1', spec: { type: 'stcp', stcp: {} }, status: { phase: 'online', curConns: 1, todayTrafficIn: 10, todayTrafficOut: 20 } }],
        });
      }
      return send({ total: 201, page, pageSize, items: [] });
    }

    // frpc 相关接口
    if (url.pathname === '/api/status') {
      return send({
        tcp: [{ name: 'overridden', type: 'tcp', status: 'running', local_addr: '127.0.0.1:80', remote_addr: ':9000' }],
        stcp: [{ name: 'run-stcp', type: 'stcp', status: 'running', local_addr: '127.0.0.1:22', remote_addr: '' }],
      });
    }
    if (url.pathname === '/api/store/proxies') {
      return send({
        proxies: [
          { name: 'overridden', type: 'tcp', tcp: { localIP: '10.1.1.5', localPort: 8080, remotePort: 19000 } },
          { name: 'disabled-store', type: 'stcp', stcp: { localIP: '127.0.0.1', localPort: 443, secretKey: 'sk', enabled: false } },
        ],
      });
    }
    if (url.pathname === '/api/store/visitors') {
      return send({ visitors: [{ name: 'shared-v', type: 'stcp', stcp: { serverName: 'from-store', secretKey: 'store-k', bindPort: 15001 } }] });
    }
    if (url.pathname === '/api/config') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end([
        'serverAddr = "127.0.0.1"',
        'serverPort = 7000',
        '[[proxies]]',
        'name = "overridden"',
        'type = "tcp"',
        'localPort = 80',
        'remotePort = 9000',
        '',
        '[[proxies]]',
        'name = "run-stcp"',
        'type = "stcp"',
        'localPort = 22',
        'secretKey = "run-sk"',
        'allowUsers = ["u1"]',
        '',
        '[[visitors]]',
        'name = "shared-v"',
        'type = "stcp"',
        'serverName = "from-file"',
        'bindPort = 15000',
        '[[visitors]]',
        'name = "only-file-v"',
        'type = "sudp"',
        'serverName = "sudp-svc"',
        'bindPort = 15002',
      ].join('\n'));
      return;
    }
    return send({ error: 'not found' }, 404);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as AddressInfo).port;
  const baseConn = { id: 'test', endpoint: `http://127.0.0.1:${port}`, username: '', password: '', tlsSkipVerify: false, timeoutMs: 5000, sshEnabled: false } as any;

  try {
    const frpsRt = await collectFrpsHttp({ ...baseConn, kind: 'frps' });
    assert.ok(seenPaths.some((p) => p.startsWith('/api/v2/proxies') && p.includes('pageSize=200')), '应使用 V2 接口且 pageSize=200');
    assert.ok(seenPaths.some((p) => p.startsWith('/api/v2/proxies?page=2')), '第一页满 200 条时应继续拉取第二页');
    assert.equal(frpsRt.proxies.length, 201, 'V2 分页结果应合并全部 201 条');
    const stcpItem = frpsRt.proxies.find((p) => p.name === 's1')!;
    assert.equal(stcpItem.type, 'stcp');
    assert.equal(stcpItem.status, 'online');

    const frpcRt = await collectFrpcHttp({ ...baseConn, kind: 'frpc' });
    assert.equal(frpcRt.capabilities.store, true);
    assert.equal(frpcRt.capabilities.storeVisitor, true);
    const over = frpcRt.proxies.find((p) => p.name === 'overridden')!;
    assert.equal(over.source, 'store');
    assert.equal(over.localPort, 8080, 'Store 代理配置应覆盖同名文件配置字段');
    assert.equal(over.remotePort, 19000);

    const runStcp = frpcRt.proxies.find((p) => p.name === 'run-stcp')!;
    assert.equal(runStcp.secretKey, 'run-sk', '运行中 stcp 代理应从 frpc.toml 补齐 secretKey');
    assert.deepEqual(runStcp.allowUsers, ['u1']);

    const disabledStore = frpcRt.proxies.find((p) => p.name === 'disabled-store')!;
    assert.ok(disabledStore, 'enabled=false 未在 /api/status 中出现的 Store 代理也应列出');
    assert.equal(disabledStore.status, 'disabled');

    const vMap = new Map(frpcRt.visitors.map((v) => [v.name, v]));
    assert.equal(frpcRt.visitors.length, 2, '同名 Visitor 应合并去重');
    assert.equal(vMap.get('shared-v')?.source, 'store');
    assert.equal(vMap.get('shared-v')?.serverName, 'from-store', 'Store Visitor 应覆盖同名文件 Visitor');
    assert.equal(vMap.get('only-file-v')?.source, 'file');
    assert.equal(vMap.get('only-file-v')?.status, 'configured');
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
