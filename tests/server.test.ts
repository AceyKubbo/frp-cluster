import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { Server as SshServer } from 'ssh2';

import { encryptSecret, decryptSecret, hashPassword, verifyPassword, signToken, verifyToken } from '../server/security';
import { parseToml, stringifyToml, deepMergeToml, validateToml } from '../server/toml';
import { assertSafeConfigPath, assertSafeServiceName, shellQuote } from '../server/ssh';
import { buildStoreProxyFromTemplate, renderTemplateString, preflightBatch } from '../server/batch';
import {
  buildUpgradeDownloadUrl,
  buildUpgradeInstallCommand,
  extractBinaryFromExecStart,
  frpArchFromMachine,
  normalizeFrpVersion,
  resolveUpgradeParams,
  upgradeNodeService,
} from '../server/frp/upgrade';
import { createApp, type AppHandle } from '../server/app';
import {
  buildDeployConfigToml,
  buildDeployPlan,
  buildSshDeployDetectCommand,
  buildSshDeployInstallCommand,
  resolveSshDeployParams,
} from '../server/frp/deploy';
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

async function startMockSshServer(opts: { username: string; sshPassword: string }) {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const commands: string[] = [];
  const server = new SshServer({ hostKeys: [privateKey] }, (client: any) => {
    client.on('authentication', (ctx: any) => {
      if (ctx.method === 'password' && ctx.username === opts.username && ctx.password === opts.sshPassword) {
        ctx.accept();
      } else {
        ctx.reject();
      }
    });
    client.on('ready', () => {
      client.on('session', (accept: any) => {
        const session = accept();
        session.on('exec', (acceptExec: any, _reject: any, info: any) => {
          const stream = acceptExec();
          const cmd = String(info?.command || '');
          commands.push(cmd);
          if (cmd.includes('FRP_SYSTEMD')) {
            stream.write('FRP_OS=Linux\nFRP_ARCH=x86_64\nFRP_SYSTEMD=1\n');
          } else if (cmd.includes('FRP_STEP=download')) {
            stream.write(
              'FRP_BINARY_VERSION=frps version 0.62.0\nFRP_BACKUP=\nFRP_CONFIG_BACKUP=\nFRP_UNIT_BACKUP=\nFRP_STEP=done\nFRP_DONE=1\n',
            );
          } else {
            stream.stderr.write('unexpected mock ssh command');
            stream.exit(1);
            stream.end();
            return;
          }
          stream.exit(0);
          stream.end();
        });
      });
    });
    client.on('error', () => {});
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { server, port, commands };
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

test('单元：批量升级 frp 参数校验、架构映射与远端脚本构建', () => {
  assert.equal(normalizeFrpVersion('v0.62.0'), '0.62.0');
  assert.throws(() => normalizeFrpVersion('latest'));
  assert.throws(() => normalizeFrpVersion('0.62; rm -rf /'));
  assert.equal(frpArchFromMachine('x86_64'), 'amd64');
  assert.equal(frpArchFromMachine('aarch64'), 'arm64');
  assert.equal(frpArchFromMachine('armv7l'), 'arm');
  assert.throws(() => frpArchFromMachine('mips64'));

  assert.equal(extractBinaryFromExecStart('/usr/local/bin/frpc -c /etc/frp/frpc.toml', 'frpc'), '/usr/local/bin/frpc');
  assert.equal(extractBinaryFromExecStart('-@/opt/frp/frps -c /etc/frp/frps.toml', 'frps'), '/opt/frp/frps');
  assert.equal(extractBinaryFromExecStart('/bin/sh -c frpc', 'frpc'), '');
  assert.equal(extractBinaryFromExecStart('/usr/local/bin/frpc', 'frps'), '');

  const ctx = { version: '0.62.0', arch: 'amd64', kind: 'frpc' as const, asset: 'frp_0.62.0_linux_amd64.tar.gz' };
  assert.equal(
    buildUpgradeDownloadUrl('', ctx),
    'https://github.com/fatedier/frp/releases/download/v0.62.0/frp_0.62.0_linux_amd64.tar.gz',
  );
  assert.equal(
    buildUpgradeDownloadUrl('https://mirror.example.com/frp/{{asset}}?v={{version}}', ctx),
    'https://mirror.example.com/frp/frp_0.62.0_linux_amd64.tar.gz?v=0.62.0',
  );
  assert.throws(() => buildUpgradeDownloadUrl('ftp://example.com/{{version}}', ctx));
  assert.throws(() => buildUpgradeDownloadUrl('https://example.com/{{version}};rm', ctx));

  assert.throws(() => resolveUpgradeParams({ version: '0.62.0' }, { kind: 'frpc', sshEnabled: false }), /SSH/);
  assert.throws(() => resolveUpgradeParams({ version: '0.62.0', binaryPath: '/etc/passwd' }, { kind: 'frpc', sshEnabled: true }), /二进制/);
  const resolved = resolveUpgradeParams(
    { version: 'v0.62.0', useSudo: 'true' },
    { kind: 'frps', sshEnabled: true, serviceName: 'frps', useSudo: false },
  );
  assert.equal(resolved.version, '0.62.0');
  assert.equal(resolved.useSudo, true);
  assert.equal(resolved.restart, true);

  const script = buildUpgradeInstallCommand({
    version: '0.62.0',
    arch: 'amd64',
    kind: 'frpc',
    url: 'https://github.com/fatedier/frp/releases/download/v0.62.0/frp_0.62.0_linux_amd64.tar.gz',
    binaryPath: '/usr/local/bin/frpc',
    serviceName: 'frpc',
    restart: true,
    useSudo: false,
  });
  assert.match(script, /frp_0\.62\.0_linux_amd64\.tar\.gz/);
  assert.match(script, /BIN='\/usr\/local\/bin\/frpc'/);
  assert.match(script, /systemctl restart 'frpc'/);
  assert.match(script, /FRP_DONE=1/);
  assert.match(script, /rollback/);
  assert.throws(
    () =>
      buildUpgradeInstallCommand({
        version: '0.62.0',
        arch: 'amd64',
        kind: 'frpc',
        url: 'https://example.com/x.tgz',
        binaryPath: '/etc/passwd',
        serviceName: 'frpc',
        restart: false,
        useSudo: false,
      }),
    /二进制/,
  );
});

test('单元：SSH 一键部署参数解析、TOML 配置生成与安装脚本', () => {
  const baseFrps = {
    kind: 'frps',
    sshHost: '203.0.113.20',
    sshUser: 'root',
    sshAuthType: 'password',
    sshPassword: 'ssh-secret',
    webServerPort: 7500,
  };
  const frps = resolveSshDeployParams(baseFrps);
  assert.equal(frps.version, '0.62.0');
  assert.equal(frps.binaryPath, '/usr/local/bin/frps');
  assert.equal(frps.configPath, '/etc/frp/frps.toml');
  assert.equal(frps.serviceName, 'frps');
  assert.equal(frps.webServerPort, 7500);
  assert.equal(frps.webServerUser, 'admin');
  assert.equal(frps.webServerPasswordGenerated, true);
  assert.ok(frps.webServerPassword.length >= 12);
  assert.equal(frps.endpoint, 'http://203.0.113.20:7500');
  assert.equal(frps.name, 'frps-203.0.113.20');
  const frpsCfg = parseToml(frps.configToml);
  assert.equal(frpsCfg.bindPort, 7000);
  assert.equal(frpsCfg.webServer.addr, '0.0.0.0');
  assert.equal(frpsCfg.webServer.port, 7500);
  assert.equal(frpsCfg.webServer.user, 'admin');
  assert.equal(frpsCfg.webServer.password, frps.webServerPassword);
  assert.equal(frpsCfg.auth, undefined);
  assert.ok(frps.warnings.some((w) => w.includes('auth.token')));
  assert.ok(frps.warnings.some((w) => w.includes('0.0.0.0')));

  const explicit = resolveSshDeployParams({
    ...baseFrps,
    version: 'v0.61.0',
    arch: 'arm64',
    webServerPassword: 'fixed-pass',
    authToken: 'tok-1',
    bindPort: 7001,
    useSudo: true,
    endpoint: 'https://frps.example.com:8443/',
    tags: ['a', 'b', 'a'],
  });
  assert.equal(explicit.version, '0.61.0');
  assert.equal(explicit.arch, 'arm64');
  assert.equal(explicit.webServerPasswordGenerated, false);
  assert.equal(explicit.useSudo, true);
  assert.equal(explicit.endpoint, 'https://frps.example.com:8443');
  assert.deepEqual(explicit.tags, ['a', 'b']);
  const explicitCfg = parseToml(explicit.configToml);
  assert.equal(explicitCfg.bindPort, 7001);
  assert.equal(explicitCfg.webServer.password, 'fixed-pass');
  assert.deepEqual(explicitCfg.auth, { method: 'token', token: 'tok-1' });

  const planAuto = buildDeployPlan(frps);
  assert.equal(planAuto.arch, 'auto');
  assert.equal(planAuto.webServerPasswordGenerated, true);
  assert.equal(planAuto.authTokenConfigured, false);
  assert.match(planAuto.downloadUrl, /fatedier\/frp\/releases\/download/);
  const planExplicit = buildDeployPlan(explicit);
  assert.equal(planExplicit.arch, 'arm64');
  assert.equal(planExplicit.downloadUrl, 'https://github.com/fatedier/frp/releases/download/v0.61.0/frp_0.61.0_linux_arm64.tar.gz');

  const frpc = resolveSshDeployParams({
    kind: 'frpc',
    sshHost: '10.0.0.5',
    sshUser: 'deploy',
    sshAuthType: 'key',
    sshPrivateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----',
    serverAddr: '203.0.113.20',
    serverPort: 7000,
    authToken: 'tok-1',
    webServerPassword: 'fixed-pass',
  });
  assert.equal(frpc.binaryPath, '/usr/local/bin/frpc');
  assert.equal(frpc.configPath, '/etc/frp/frpc.toml');
  assert.equal(frpc.endpoint, 'http://10.0.0.5:7400');
  assert.equal(frpc.clientId, 'frpc-10.0.0.5');
  assert.equal(frpc.storePath, '/var/lib/frp/store.json');
  const frpcCfg = parseToml(frpc.configToml);
  assert.equal(frpcCfg.serverAddr, '203.0.113.20');
  assert.equal(frpcCfg.serverPort, 7000);
  assert.equal(frpcCfg.clientID, 'frpc-10.0.0.5');
  assert.equal(frpcCfg.webServer.port, 7400);
  assert.equal(frpcCfg.webServer.password, 'fixed-pass');
  assert.deepEqual(frpcCfg.auth, { method: 'token', token: 'tok-1' });
  assert.equal(frpcCfg.store.path, '/var/lib/frp/store.json');

  const directToml = buildDeployConfigToml({
    kind: 'frps',
    bindPort: 7002,
    webServerAddr: '127.0.0.1',
    webServerPort: 7501,
    webServerUser: 'u',
    webServerPassword: 'p',
    authToken: '',
    serverAddr: '',
    serverPort: 7000,
    clientId: '',
    storeEnabled: false,
    storePath: '',
  });
  assert.equal(parseToml(directToml).bindPort, 7002);

  assert.throws(() => resolveSshDeployParams({ ...baseFrps, kind: 'other' }), /frps|frpc/);
  assert.throws(() => resolveSshDeployParams({ ...baseFrps, sshPassword: '' }), /SSH/);
  assert.throws(() => resolveSshDeployParams({ ...baseFrps, sshAuthType: 'key', sshPrivateKey: '' }), /私钥/);
  assert.throws(() => resolveSshDeployParams({ ...baseFrps, binaryPath: '/etc/passwd' }), /二进制/);
  assert.throws(() => resolveSshDeployParams({ ...baseFrps, configPath: '/etc/frp/../passwd' }), /配置/);
  assert.throws(() => resolveSshDeployParams({ ...baseFrps, serviceName: 'frps; rm -rf /' }), /服务/);
  assert.throws(() => resolveSshDeployParams({ ...baseFrps, bindPort: 7500, webServerPort: 7500 }), /webServer/);
  assert.throws(() => resolveSshDeployParams({ ...baseFrps, arch: 'mips64' }), /架构/);
  assert.throws(() => resolveSshDeployParams({ ...baseFrps, downloadBaseUrl: 'ftp://example.com/frp' }), /http/);
  assert.throws(() => resolveSshDeployParams({ ...baseFrps, endpoint: 'ftp://example.com:7500' }));
  assert.throws(
    () => resolveSshDeployParams({ kind: 'frpc', sshHost: '1.2.3.4', sshUser: 'root', sshAuthType: 'password', sshPassword: 'x' }),
    /serverAddr/,
  );

  const detect = buildSshDeployDetectCommand();
  assert.match(detect, /FRP_OS=/);
  assert.match(detect, /FRP_ARCH=/);
  assert.match(detect, /FRP_SYSTEMD=/);

  const script = buildSshDeployInstallCommand({
    version: '0.62.0',
    arch: 'amd64',
    kind: 'frps',
    url: 'https://github.com/fatedier/frp/releases/download/v0.62.0/frp_0.62.0_linux_amd64.tar.gz',
    binaryPath: '/opt/frp/frps',
    configPath: '/etc/frp/frps.toml',
    configToml: explicit.configToml,
    serviceName: 'frps-prod',
    useSudo: true,
  });
  assert.match(script, /BIN='\/opt\/frp\/frps'/);
  assert.match(script, /CONFIG='\/etc\/frp\/frps\.toml'/);
  assert.match(script, /UNIT="\/etc\/systemd\/system\/frps-prod\.service"/);
  assert.match(script, /systemctl daemon-reload/);
  assert.match(script, /systemctl restart "\$SERVICE"/);
  assert.match(script, /base64 -d/);
  assert.match(script, /FRP_DONE=1/);

  const scriptFrpc = buildSshDeployInstallCommand({
    version: '0.62.0',
    arch: 'arm64',
    kind: 'frpc',
    url: 'https://github.com/fatedier/frp/releases/download/v0.62.0/frp_0.62.0_linux_arm64.tar.gz',
    binaryPath: '/usr/local/bin/frpc',
    configPath: '/etc/frp/frpc.toml',
    configToml: frpc.configToml,
    serviceName: 'frpc',
    useSudo: false,
    storePath: '/var/lib/frp/store.json',
  });
  assert.match(scriptFrpc, /STORE='\/var\/lib\/frp\/store\.json'/);
  assert.match(scriptFrpc, /mkdir -p -- "\$\(dirname -- "\$STORE"\)"/);
  assert.throws(() =>
    buildSshDeployInstallCommand({
      version: '0.62.0',
      arch: 'amd64',
      kind: 'frps',
      url: "https://example.com/a';rm -rf /",
      binaryPath: '/opt/frp/frps',
      configPath: '/etc/frp/frps.toml',
      configToml: '',
      serviceName: 'frps',
      useSudo: false,
    }),
  );
  assert.throws(() =>
    buildSshDeployInstallCommand({
      version: '0.62.0',
      arch: 'amd64',
      kind: 'frps',
      url: 'https://example.com/a.tgz',
      binaryPath: '/opt/frp/frps',
      configPath: '/etc/frp/frps.toml',
      configToml: '',
      serviceName: 'frps;rm',
      useSudo: false,
    }),
  );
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
      { name: 'b-frpc-admin', type: 'tcp', status: 'online', cur_conns: 1, today_traffic_in: 100, today_traffic_out: 200, client_id: 'unmanaged-b', user: 'web', conf: { remote_port: 17400, local_port: 7400, local_ip: '127.0.0.1' } },
      { name: 'dead-old-proxy', type: 'tcp', status: 'offline', cur_conns: 0, today_traffic_in: 0, today_traffic_out: 0, client_id: 'client-old', user: 'old', conf: { remote_port: 29999 } },
    ],
    clients: [
      { key: 'k1', user: 'ops', clientID: 'client-a', runID: 'run-1', hostname: 'edge-host-a', clientIP: '10.1.1.101', online: true },
      { key: 'k2', user: 'web', clientID: 'unmanaged-b', runID: 'run-2', hostname: 'branch-b', clientIP: '10.1.1.102', online: true },
      { key: 'k3', user: 'legacy', clientID: 'offline-c', runID: 'run-3', hostname: 'branch-c', clientIP: '10.1.1.103', online: false },
    ],
  };

  const frpcState = {
    configToml:
      'serverAddr = "127.0.0.1"\nserverPort = 7000\n\n[transport]\npoolCount = 3\n' +
      '\n[[proxies]]\nname = "file-stcp-demo"\ntype = "stcp"\nlocalIP = "127.0.0.1"\nlocalPort = 3389\nsecretKey = "file-secret-123"\nallowUsers = ["ops"]\n' +
      '\n[[visitors]]\nname = "file-visitor-demo"\ntype = "stcp"\nserverName = "remote-stcp-demo"\nsecretKey = "file-visit-key"\nbindAddr = "127.0.0.1"\nbindPort = 13389\n',
    reloadCount: 0,
    storeEnabled: true,
    storeProxies: new Map<string, any>([
      ['ssh-base', { name: 'ssh-base', type: 'tcp', tcp: { localIP: '127.0.0.1', localPort: 22, remotePort: 20001 } }],
      ['web-existing', { name: 'web-existing', type: 'http', http: { localIP: '127.0.0.1', localPort: 8080, customDomains: ['old.example.com'] } }],
    ]),
    storeVisitors: new Map<string, any>([
      ['visit-existing', { name: 'visit-existing', type: 'stcp', stcp: { serverName: 'file-stcp-demo', secretKey: 'file-secret-123', bindAddr: '127.0.0.1', bindPort: 13390 } }],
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
      const grouped: Record<string, any[]> = {};
      for (const p of syncFrpcRuntimeExtra()) {
        if (!grouped[p.type]) grouped[p.type] = [];
        grouped[p.type].push(p);
      }
      grouped.udp = [...(grouped.udp || []), ...frpcState.runtimeExtra];
      return sendJson(grouped);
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
    // Store Visitor API（模拟真实 frpc VisitorDefinition.Validate 严格校验）
    const validVisitorTypes = ['stcp', 'sudp', 'xtcp'];
    const validateVisitorBody = (body: any, urlName?: string): string | null => {
      if (!body || typeof body !== 'object' || !body.name) return 'visitor name is required';
      if (urlName && body.name !== urlName) return 'visitor name in URL must match name in body';
      if (!validVisitorTypes.includes(body.type)) return 'invalid visitor type';
      const present = validVisitorTypes.filter((k) => body[k] !== undefined && body[k] !== null);
      if (present.length !== 1 || present[0] !== body.type) return 'exactly one visitor type block is required and must match type';
      const sub = body[body.type];
      if (!sub.serverName) return 'server name is required';
      if (sub.bindPort === undefined || Number(sub.bindPort) === 0) return 'bind port is required';
      if (body.type === 'xtcp' && sub.protocol !== undefined && !['quic', 'kcp'].includes(sub.protocol)) return 'protocol should be kcp or quic';
      return null;
    };
    if (url.pathname === '/api/store/visitors') {
      if (!frpcState.storeEnabled) return sendJson({ code: 404, msg: 'store disabled' }, 404);
      if (req.method === 'GET') return sendJson({ visitors: Array.from(frpcState.storeVisitors.values()) });
      if (req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        if (frpcState.storeVisitors.has(body.name)) return sendJson({ error: 'visitor exists' }, 409);
        const err = validateVisitorBody(body);
        if (err) return sendJson({ error: err }, 400);
        frpcState.storeVisitors.set(body.name, body);
        return sendJson(body);
      }
    }
    if (url.pathname.startsWith('/api/store/visitors/')) {
      if (!frpcState.storeEnabled) return sendJson({ code: 404, msg: 'store disabled' }, 404);
      const name = decodeURIComponent(url.pathname.slice('/api/store/visitors/'.length));
      if (req.method === 'PUT') {
        const body = JSON.parse((await readBody(req)) || '{}');
        if (!frpcState.storeVisitors.has(name)) return sendJson({ error: 'not found' }, 404);
        const err = validateVisitorBody(body, name);
        if (err) return sendJson({ error: err }, 400);
        frpcState.storeVisitors.set(name, body);
        return sendJson(body);
      }
      if (req.method === 'DELETE') {
        if (!frpcState.storeVisitors.has(name)) return sendJson({ error: 'not found' }, 404);
        frpcState.storeVisitors.delete(name);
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

    // 默认（不传 addressTemplate）改为经 frps 隧道直连推荐，绝不默认取动态公网 clientIP
    const discAuto = await call('POST', '/nodes/discover', { frpsNodeId: frpsId });
    assert.equal(discAuto.status, 200);
    const autoB = discAuto.data.clients.find((x: any) => x.client.clientID === 'unmanaged-b');
    const autoOffline = discAuto.data.clients.find((x: any) => x.client.clientID === 'offline-c');
    assert.equal(autoB.suggestedEndpoint, 'http://127.0.0.1:17400');
    assert.equal(autoB.viaFrps, true);
    assert.equal(autoB.directlyAdoptable, true);
    assert.equal(autoB.usesClientIP, false);
    assert.equal(autoOffline.suggestedEndpoint, '', '无管理隧道的客户端不得回退到其上报 IP 地址');
    assert.equal(autoOffline.viaFrps, false);
    assert.equal(autoOffline.directlyAdoptable, false);

    const discOverride = await call('POST', '/nodes/discover', { frpsNodeId: frpsId, frpsHostOverride: 'frps-public.example.com' });
    const overrideB = discOverride.data.clients.find((x: any) => x.client.clientID === 'unmanaged-b');
    assert.equal(overrideB.suggestedEndpoint, 'http://frps-public.example.com:17400');

    // frps 详情里的 clients 直接带 managedNodeId 与隧道管理地址建议
    const frpsDetailEnriched = await call('GET', `/nodes/${frpsId}`);
    const enrichedA = frpsDetailEnriched.data.clients.find((x: any) => x.clientID === 'client-a');
    const enrichedB = frpsDetailEnriched.data.clients.find((x: any) => x.clientID === 'unmanaged-b');
    assert.equal(enrichedA.managedNodeId, frpcId, '详情 clients 应识别已纳管 client-a');
    assert.equal(enrichedB.managedNodeId, undefined);
    assert.equal(enrichedB.suggestedEndpoint, 'http://127.0.0.1:17400');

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
    assert.equal(discoveredFrpcGraph.metadata.suggestedEndpoint, 'http://127.0.0.1:17400');
    assert.equal(discoveredFrpcGraph.metadata.viaFrps, true);

    // 批量导入透传 upstreamNodeId，且 skipUnreachable 自动清理探测失败的新节点（不留下不可达脏数据）
    const impNoProbe = await call('POST', '/nodes/import', {
      items: [{ kind: 'frpc', name: 'imp-unreachable-b', endpoint: 'http://127.0.0.1:17400', clusterId, clientId: 'unmanaged-b', upstreamNodeId: frpsId, username: frpcUser, password: frpcPass }],
      autoProbe: false,
      upsert: true,
    });
    assert.equal(impNoProbe.status, 200, impNoProbe.text);
    assert.equal(impNoProbe.data.created, 1);
    const impNodeId = impNoProbe.data.results[0].nodeId;
    const impDetail = await call('GET', `/nodes/${impNodeId}`);
    assert.equal(impDetail.data.node.upstreamNodeId, frpsId, 'mapAliases 应透传 upstreamNodeId');
    await call('DELETE', `/nodes/${impNodeId}`);

    const impSkip = await call('POST', '/nodes/import', {
      items: [{ kind: 'frpc', name: 'imp-unreachable-b', endpoint: 'http://127.0.0.1:17400', clusterId, clientId: 'unmanaged-b', upstreamNodeId: frpsId, username: frpcUser, password: frpcPass }],
      autoProbe: true,
      skipUnreachable: true,
      upsert: true,
    });
    assert.equal(impSkip.status, 200, impSkip.text);
    assert.equal(impSkip.data.created, 0, '探测失败的新节点应被跳过清理，不计入成功新增');
    assert.equal(impSkip.data.failed, 1);
    const afterSkipNodes = await call('GET', '/nodes', undefined);
    assert.ok(!afterSkipNodes.data.some((n: any) => n.endpoint === 'http://127.0.0.1:17400'), '不可达新节点不应残留在节点列表');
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

    // 批量升级仅支持已纳管且开启 SSH 的节点；未开启 SSH 的节点在预检阶段跳过
    const upgradePf = await call('POST', '/batch/preflight', {
      action: 'frp.upgrade',
      targetIds: [frpsId, frpcId],
      params: { version: '0.62.0' },
    });
    assert.equal(upgradePf.status, 200);
    assert.equal(upgradePf.data.eligible, 0, '未开启 SSH 的节点不可执行批量升级');
    assert.equal(upgradePf.data.skipped, 2);
    assert.match(upgradePf.data.items[0].reason, /SSH/);
    const upgradeBlocked = await call('POST', '/batch/jobs', {
      action: 'frp.upgrade',
      targetIds: [frpcId],
      params: { version: '0.62.0' },
    });
    assert.equal(upgradeBlocked.status, 400);
    assert.ok(upgradeBlocked.data.preflight);

    // 版本号非法时预检给出明确原因
    const upgradeBadVer = await call('POST', '/batch/preflight', {
      action: 'frp.upgrade',
      targetIds: [frpcId],
      params: { version: 'latest' },
    });
    assert.equal(upgradeBadVer.status, 200);
    assert.equal(upgradeBadVer.data.eligible, 0);
    assert.match(upgradeBadVer.data.items[0].reason, /版本号|SSH/);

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

    // 9. STCP / SUDP / XTCP 协议扩展与 Visitor 配置（Store API + TOML 配置 + 批量编排）
    const capProbe = await call('POST', `/nodes/${frpcId}/probe`);
    assert.equal(capProbe.data.node.capabilities.store, true);
    assert.equal(capProbe.data.node.capabilities.storeVisitor, true, 'Store 开启且支持 /api/store/visitors 时 storeVisitor 能力应为 true');

    // 9.1 Store STCP/SUDP 代理 CRUD（含 secretKey、allowUsers，编辑时剔除旧协议块）
    const stcpCreate = await call('POST', `/nodes/${frpcId}/store/proxies`, {
      proxy: { name: 'stcp-ssh-sec', type: 'stcp', stcp: { localIP: '127.0.0.1', localPort: 22, secretKey: '{{SECRET_lerzfywv}}', allowUsers: ['ops'] } },
    });
    assert.equal(stcpCreate.status, 200, stcpCreate.text);
    assert.equal(frpcState.storeProxies.get('stcp-ssh-sec').stcp.secretKey, '{{SECRET_lerzfywv}}');

    const stcpDetail = await call('GET', `/nodes/${frpcId}`);
    const stcpInList = stcpDetail.data.proxies.find((p: any) => p.name === 'stcp-ssh-sec');
    assert.ok(stcpInList && stcpInList.type === 'stcp', 'stcp Store 代理应出现在详情代理列表');
    assert.equal(stcpInList.secretKey, '{{SECRET_lerzfywv}}');
    assert.deepEqual(stcpInList.allowUsers, ['ops']);
    assert.equal(stcpInList.source, 'store');

    // 编辑时切换协议类型（tcp -> sudp），验证不残留 tcp 子块
    const typeSwitch = await call('PUT', `/nodes/${frpcId}/store/proxies/${encodeURIComponent(stcpCreate.data.proxy.name || 'stcp-ssh-sec')}`, {
      proxy: { name: 'stcp-ssh-sec', type: 'sudp', stcp: { secretKey: 'stale' }, sudp: { localIP: '127.0.0.1', localPort: 53, secretKey: 'sudp-key' } },
    });
    assert.equal(typeSwitch.status, 200, typeSwitch.text);
    assert.equal(Object.prototype.hasOwnProperty.call(frpcState.storeProxies.get('stcp-ssh-sec'), 'stcp'), false, '切换类型后不得残留旧协议子块');
    assert.equal(frpcState.storeProxies.get('stcp-ssh-sec').sudp.secretKey, 'sudp-key');

    // 文件 TOML 中的 stcp 代理字段回读（localPort / secretKey / allowUsers）
    const fileStcp = stcpDetail.data.proxies.find((p: any) => p.name === 'file-stcp-demo');
    assert.ok(fileStcp, '应包含 frpc.toml 中的 stcp 文件代理');
    assert.equal(fileStcp.localPort, 3389);
    assert.equal(fileStcp.secretKey, 'file-secret-123');
    assert.deepEqual(fileStcp.allowUsers, ['ops']);

    // 9.2 Store Visitor CRUD
    const vList0 = await call('GET', `/nodes/${frpcId}/store/visitors`);
    assert.equal(vList0.status, 200);
    assert.equal(vList0.data.enabled, true);
    assert.ok(vList0.data.visitors.some((v: any) => v.name === 'visit-existing'));

    const vCreate = await call('POST', `/nodes/${frpcId}/store/visitors`, {
      visitor: { name: 'visit-xtcp-1', type: 'xtcp', xtcp: { serverName: 'remote-xtcp', secretKey: 'xkey', bindAddr: '127.0.0.1', bindPort: 13390, protocol: 'quic' } },
    });
    assert.equal(vCreate.status, 200, vCreate.text);
    const vUpdate = await call('PUT', `/nodes/${frpcId}/store/visitors/visit-xtcp-1`, {
      visitor: { name: 'visit-xtcp-1', type: 'xtcp', xtcp: { bindPort: 23390 } }, // 局部更新应由服务端合并已有 serverName/secretKey
    });
    assert.equal(vUpdate.status, 200, vUpdate.text);
    assert.equal(frpcState.storeVisitors.get('visit-xtcp-1').xtcp.serverName, 'remote-xtcp', 'Visitor 局部 PUT 应保留原有 serverName');
    assert.equal(frpcState.storeVisitors.get('visit-xtcp-1').xtcp.bindPort, 23390);

    const detailWithV = await call('GET', `/nodes/${frpcId}`);
    const mergedNames = detailWithV.data.visitors.map((v: any) => v.name);
    assert.ok(mergedNames.includes('visit-xtcp-1'), '详情 visitors 应包含 Store Visitor');
    assert.ok(mergedNames.includes('file-visitor-demo'), '详情 visitors 应包含 TOML 文件 Visitor');
    assert.ok(mergedNames.includes('visit-existing'));

    const vDel = await call('DELETE', `/nodes/${frpcId}/store/visitors/visit-xtcp-1`);
    assert.equal(vDel.status, 200);
    assert.ok(!frpcState.storeVisitors.has('visit-xtcp-1'));

    // 校验非法 Visitor 被 400 拦截（不发给 frpc）
    const badV = await call('POST', `/nodes/${frpcId}/store/visitors`, {
      visitor: { name: 'bad-v', type: 'xtcp', xtcp: { serverName: 's', bindPort: 1234, protocol: 'tcp' } },
    });
    assert.equal(badV.status, 400, badV.text);

    // 9.3 不依赖 Store 的 TOML Visitor 配置接口（upsert + delete + 自动备份热加载，保留原有代理）
    const reloadBefore = frpcState.reloadCount;
    const prevPoolCount = parseToml(frpcState.configToml).transport.poolCount;
    const cfgVUpsert = await call('POST', `/nodes/${frpcId}/config/visitors`, {
      visitor: { name: 'toml-visitor-sudp', type: 'sudp', serverName: 'sudp-target', secretKey: 'sk-sudp', bindAddr: '127.0.0.1', bindPort: 15353 },
    });
    assert.equal(cfgVUpsert.status, 200, cfgVUpsert.text);
    assert.ok(frpcState.reloadCount > reloadBefore, '写入 TOML Visitor 后应触发热加载');
    const parsedAfterVUpsert = parseToml(frpcState.configToml);
    assert.ok(parsedAfterVUpsert.visitors.some((v: any) => v.name === 'toml-visitor-sudp' && v.serverName === 'sudp-target'));
    assert.ok(parsedAfterVUpsert.visitors.some((v: any) => v.name === 'file-visitor-demo'), '原有文件 Visitor 不得被覆盖丢失');
    assert.ok(parsedAfterVUpsert.proxies.some((p: any) => p.name === 'file-stcp-demo'), '原有文件代理不得受影响');
    assert.equal(parsedAfterVUpsert.transport.poolCount, prevPoolCount, '原有 transport 配置保持不变');

    // 修改已有 Visitor 的 bindPort（部分字段合并）
    const cfgVMod = await call('POST', `/nodes/${frpcId}/config/visitors`, {
      visitor: { name: 'toml-visitor-sudp', type: 'sudp', bindPort: 15354 },
    });
    assert.equal(cfgVMod.status, 200, cfgVMod.text);
    const vAfterMod = parseToml(frpcState.configToml).visitors.find((v: any) => v.name === 'toml-visitor-sudp');
    assert.equal(vAfterMod.bindPort, 15354);
    assert.equal(vAfterMod.secretKey, 'sk-sudp', 'TOML Visitor 局部修改应保留原 secretKey');

    const cfgVDel = await call('DELETE', `/nodes/${frpcId}/config/visitors/toml-visitor-sudp`);
    assert.equal(cfgVDel.status, 200, cfgVDel.text);
    assert.ok(!parseToml(frpcState.configToml).visitors.some((v: any) => v.name === 'toml-visitor-sudp'));

    // TOML 代理 upsert（stcp 平铺写入）与删除
    const cfgP = await call('POST', `/nodes/${frpcId}/config/proxies`, {
      proxy: { name: 'toml-stcp-added', type: 'stcp', stcp: { localIP: '127.0.0.1', localPort: 8081, secretKey: 'cfg-sk' } },
    });
    assert.equal(cfgP.status, 200, cfgP.text);
    const tp = parseToml(frpcState.configToml).proxies.find((p: any) => p.name === 'toml-stcp-added');
    assert.equal(tp.localPort, 8081);
    assert.equal(tp.stcp, undefined, 'TOML 中必须平铺字段而非嵌套 stcp 子表');
    assert.equal((await call('DELETE', `/nodes/${frpcId}/config/proxies/toml-stcp-added`)).status, 200);

    // 拒绝带嵌套协议子表的非法 TOML 写入
    const badTomlWrite = await call('PUT', `/nodes/${frpcId}/config`, {
      content: 'serverAddr = "127.0.0.1"\n[[proxies]]\nname = "bad"\ntype = "stcp"\nlocalPort = 22\n[proxies.stcp]\nsecretKey = "x"\n',
      reload: false,
    });
    assert.equal(badTomlWrite.status, 400, '嵌套 [proxies.stcp] 子表的 TOML 应被拦截');

    // 9.4 批量 visitor.create / update / delete + proxy.create stcp
    const bVisCreate = await call('POST', '/batch/jobs', {
      action: 'visitor.create',
      targetIds: [frpcId],
      params: { nameTemplate: 'b-visit-{{index}}', type: 'stcp', serverName: 'remote-target-{{index}}', secretKey: '{{SECRET_lerzfywv}}', bindAddr: '127.0.0.1', bindPort: 14000, portStep: 10 },
      options: { dryRun: false, concurrency: 2 },
    });
    assert.equal(bVisCreate.status, 200, bVisCreate.text);
    const bVisCreateDone = await waitJob(bVisCreate.data.job.id);
    assert.equal(bVisCreateDone.job.status, 'completed', JSON.stringify(bVisCreateDone.items));
    assert.ok(frpcState.storeVisitors.has('b-visit-1'));
    assert.equal(frpcState.storeVisitors.get('b-visit-1').stcp.bindPort, 14000);

    const bVisUpd = await call('POST', '/batch/jobs', {
      action: 'visitor.update',
      targetIds: [frpcId],
      params: { namePrefix: 'b-visit', bindPort: 14100, portStep: 5, secretKey: 'new-shared-sk' },
      options: { dryRun: false, concurrency: 2 },
    });
    assert.equal(bVisUpd.status, 200, bVisUpd.text);
    const bVisUpdDone = await waitJob(bVisUpd.data.job.id);
    assert.equal(bVisUpdDone.job.status, 'completed', JSON.stringify(bVisUpdDone.items));
    assert.equal(frpcState.storeVisitors.get('b-visit-1').stcp.bindPort, 14100);
    assert.equal(frpcState.storeVisitors.get('b-visit-1').stcp.secretKey, 'new-shared-sk');
    assert.equal(frpcState.storeVisitors.get('b-visit-1').stcp.serverName, 'remote-target-1', '批量更新 Visitor 需保留原 serverName');

    // config.merge 按名称合并 [[proxies]] 与 [[visitors]]，不覆盖其他代理，并支持 __delete
    const mergeV = await call('POST', '/batch/jobs', {
      action: 'config.merge',
      targetIds: [frpcId],
      params: {
        patchToml: '[[proxies]]\nname = "file-stcp-demo"\nsecretKey = "updated-file-sk"\n\n[[proxies]]\nname = "merge-new-stcp"\ntype = "stcp"\nlocalPort = 8443\nsecretKey = "new-sk"\n',
        reload: true,
      },
      options: { dryRun: false },
    });
    assert.equal(mergeV.status, 200, mergeV.text);
    const mergeVDone = await waitJob(mergeV.data.job.id);
    assert.equal(mergeVDone.job.status, 'completed', JSON.stringify(mergeVDone.items));
    const mergedTomlObj = parseToml(frpcState.configToml);
    const fileStcpAfter = mergedTomlObj.proxies.find((p: any) => p.name === 'file-stcp-demo');
    assert.equal(fileStcpAfter.secretKey, 'updated-file-sk');
    assert.equal(fileStcpAfter.localPort, 3389, '按名合并代理时未指定的 localPort 必须保留');
    assert.ok(mergedTomlObj.proxies.some((p: any) => p.name === 'merge-new-stcp'));
    assert.ok(mergedTomlObj.proxies.length >= 2, '原有其他代理不得丢失');

    // 10. SSH 一键部署 frps / frpc 并自动纳管（本机 mock SSH + mock frps HTTP）
    const sshDeployUser = 'deployer';
    const sshDeploySecret = 'deploy-ssh-pass';
    const sshDeployWrongSecret = 'wrong-ssh-pass';
    const deployAuthToken = '{{SECRET_qxbmxf2g}}';
    const sshMock = await startMockSshServer({ username: sshDeployUser, sshPassword: sshDeploySecret });
    const deployedFrpsSrv = http.createServer(handler('frps'));
    const deployedFrpsPort = await listenServer(deployedFrpsSrv);
    try {
      const deployBase = {
        kind: 'frps',
        sshHost: '127.0.0.1',
        sshPort: sshMock.port,
        sshUser: sshDeployUser,
        sshAuthType: 'password',
        sshPassword: sshDeploySecret,
        useSudo: true,
        version: '0.62.0',
        bindPort: 7001,
        webServerAddr: '127.0.0.1',
        webServerPort: deployedFrpsPort,
        webServerUser: frpsUser,
        webServerPassword: frpsPass,
        authToken: deployAuthToken,
        name: 'ssh-deployed-frps',
        clusterId,
        tags: ['SSH部署'],
        endpoint: `http://127.0.0.1:${deployedFrpsPort}`,
        autoAdopt: true,
      };

      // 非法参数应被 400 拦截
      const badPlan1 = await call('POST', '/nodes/deploy/plan', { ...deployBase, binaryPath: '/etc/passwd' });
      assert.equal(badPlan1.status, 400, badPlan1.text);
      const badPlan2 = await call('POST', '/nodes/deploy/plan', { ...deployBase, sshPassword: '' });
      assert.equal(badPlan2.status, 400, badPlan2.text);
      const badPlan3 = await call('POST', '/nodes/deploy/plan', {
        kind: 'frpc',
        sshHost: '127.0.0.1',
        sshUser: sshDeployUser,
        sshAuthType: 'password',
        sshPassword: sshDeploySecret,
      });
      assert.equal(badPlan3.status, 400, badPlan3.text);

      // 预览部署配置
      const deployPlan = await call('POST', '/nodes/deploy/plan', deployBase);
      assert.equal(deployPlan.status, 200, deployPlan.text);
      assert.equal(deployPlan.data.kind, 'frps');
      assert.equal(deployPlan.data.version, '0.62.0');
      assert.equal(deployPlan.data.arch, 'auto');
      assert.equal(deployPlan.data.endpoint, `http://127.0.0.1:${deployedFrpsPort}`);
      assert.equal(deployPlan.data.webServerPasswordGenerated, false);
      assert.equal(deployPlan.data.authTokenConfigured, true);
      const deployPlanCfg = parseToml(deployPlan.data.configToml);
      assert.equal(deployPlanCfg.bindPort, 7001);
      assert.equal(deployPlanCfg.webServer.port, deployedFrpsPort);
      assert.equal(deployPlanCfg.webServer.password, frpsPass);
      assert.equal(deployPlanCfg.auth.token, deployAuthToken);

      // 执行 SSH 部署并自动纳管
      const deployRes = await call('POST', '/nodes/deploy', deployBase);
      assert.equal(deployRes.status, 200, deployRes.text);
      assert.equal(deployRes.data.ok, true, JSON.stringify(deployRes.data));
      assert.equal(deployRes.data.adopted, 'created');
      assert.ok(deployRes.data.node?.id, '部署成功后应返回纳管节点');
      assert.equal(deployRes.data.node.sshEnabled, true);
      assert.equal(deployRes.data.node.hasSshSecret, true);
      assert.equal(deployRes.data.node.hasPassword, true);
      assert.equal(deployRes.data.node.sshHost, '127.0.0.1');
      assert.equal(deployRes.data.node.sshPort, sshMock.port);
      assert.equal(deployRes.data.node.configPath, '/etc/frp/frps.toml');
      assert.equal(deployRes.data.node.serviceName, 'frps');
      assert.deepEqual(deployRes.data.node.tags, ['SSH部署']);
      assert.equal(deployRes.data.probe.ok, true, JSON.stringify(deployRes.data.probe));
      assert.equal(deployRes.data.generatedWebServerPassword, undefined);
      const deployStepIds = deployRes.data.steps.map((s: any) => s.id);
      for (const id of ['detect', 'download', 'extract', 'verify', 'binary', 'config', 'systemd', 'start', 'adopt', 'probe']) {
        assert.ok(deployStepIds.includes(id), `部署步骤缺少 ${id}`);
      }
      assert.ok(deployRes.data.steps.every((s: any) => s.status === 'ok' || s.status === 'skipped'));
      assert.equal(sshMock.commands.length, 2);
      assert.match(sshMock.commands[0], /FRP_SYSTEMD/);
      assert.match(sshMock.commands[1], /frp_0\.62\.0_linux_amd64\.tar\.gz/);
      assert.match(sshMock.commands[1], /systemctl restart/);

      const deployedNodeId = deployRes.data.node.id;
      const deployedDetail = await call('GET', `/nodes/${deployedNodeId}`);
      assert.equal(deployedDetail.status, 200);
      assert.equal(deployedDetail.data.node.id, deployedNodeId);
      assert.ok(!deployedDetail.text.includes(sshDeploySecret), '节点详情不得回显 SSH 密码');
      assert.ok(!deployedDetail.text.includes(frpsPass), '节点详情不得回显管理密码');

      // frpc 通过上游 frps 自动填充 serverAddr；关闭纳管并返回自动生成的 webServer 密码
      const frpcDeployBody = {
        kind: 'frpc',
        sshHost: '127.0.0.1',
        sshPort: sshMock.port,
        sshUser: sshDeployUser,
        sshAuthType: 'password',
        sshPassword: sshDeploySecret,
        version: '0.62.0',
        upstreamNodeId: frpsId,
        clientId: 'ssh-frpc-1',
        authToken: deployAuthToken,
        autoAdopt: false,
      };
      const frpcPlan = await call('POST', '/nodes/deploy/plan', frpcDeployBody);
      assert.equal(frpcPlan.status, 200, frpcPlan.text);
      assert.equal(frpcPlan.data.serverAddr, '127.0.0.1');
      assert.equal(frpcPlan.data.clientId, 'ssh-frpc-1');
      assert.equal(frpcPlan.data.webServerPasswordGenerated, true);
      const frpcPlanCfg = parseToml(frpcPlan.data.configToml);
      assert.equal(frpcPlanCfg.serverAddr, '127.0.0.1');
      assert.equal(frpcPlanCfg.clientID, 'ssh-frpc-1');
      assert.equal(frpcPlanCfg.store.path, '/var/lib/frp/store.json');

      const frpcDeploy = await call('POST', '/nodes/deploy', frpcDeployBody);
      assert.equal(frpcDeploy.status, 200, frpcDeploy.text);
      assert.equal(frpcDeploy.data.ok, true, JSON.stringify(frpcDeploy.data));
      assert.equal(frpcDeploy.data.adopted, undefined);
      assert.equal(frpcDeploy.data.node, undefined);
      assert.ok(
        typeof frpcDeploy.data.generatedWebServerPassword === 'string' &&
          frpcDeploy.data.generatedWebServerPassword.length >= 12,
      );
      const frpcAdoptStep = frpcDeploy.data.steps.find((s: any) => s.id === 'adopt');
      assert.equal(frpcAdoptStep?.status, 'skipped');

      // SSH 认证失败：返回 ok=false 与失败步骤，不写入节点
      const beforeFailList = await call('GET', '/nodes');
      const failDeploy = await call('POST', '/nodes/deploy', {
        ...deployBase,
        endpoint: `http://127.0.0.1:${frpsPort}`,
        name: 'should-not-adopt',
        sshPassword: sshDeployWrongSecret,
      });
      assert.equal(failDeploy.status, 200, failDeploy.text);
      assert.equal(failDeploy.data.ok, false);
      assert.equal(failDeploy.data.adopted, undefined);
      assert.equal(failDeploy.data.steps[0].id, 'detect');
      assert.equal(failDeploy.data.steps[0].status, 'failed');
      const afterFailList = await call('GET', '/nodes');
      assert.equal(afterFailList.data.length, beforeFailList.data.length, '部署失败不得写入节点');

      const deployAudit = await call('GET', '/audit?limit=100');
      assert.ok(deployAudit.data.items.some((a: any) => a.action === 'node.deploy' && a.status === 'success'));
      assert.ok(deployAudit.data.items.some((a: any) => a.action === 'node.deploy' && a.status === 'failed'));
      const deployAuditText = JSON.stringify(deployAudit.data.items);
      assert.ok(!deployAuditText.includes(sshDeploySecret), '审计日志不得泄露 SSH 密码');
      assert.ok(!deployAuditText.includes(deployAuthToken), '审计日志不得泄露 auth.token');
    } finally {
      await new Promise<void>((resolve) => sshMock.server.close(() => resolve())).catch(() => {});
      await closeServer(deployedFrpsSrv);
    }

    // 清理测试创建的代理/Visitor 与 TOML 项，避免影响后续可能的全局断言
    await call('POST', `/nodes/${frpcId}/batch-clean-noop`.replace('/batch-clean-noop', '/config/restore'), { backupId: cfgVUpsert.data.backupId, reload: true });
    for (const nm of ['b-visit-1']) {
      await call('DELETE', `/nodes/${frpcId}/store/visitors/${nm}`);
    }
    await call('DELETE', `/nodes/${frpcId}/store/proxies/${encodeURIComponent('stcp-ssh-sec')}`);
    const auditSecrets = await call('GET', '/audit?limit=100');
    assert.ok(!JSON.stringify(auditSecrets.data.items).includes('{{SECRET_lerzfywv}}'), '审计日志不得泄露代理 secretKey');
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

    // 演示沙箱批量升级：仅开启 SSH 的纳管 frps 可执行，未开启 SSH 的 frpc 预检跳过
    const frpsDemo = listNodeDtos(handle.db).find((n) => n.isDemo && n.kind === 'frps' && n.sshEnabled);
    const frpcDemo = listNodeDtos(handle.db).find((n) => n.isDemo && n.kind === 'frpc' && !n.sshEnabled);
    assert.ok(frpsDemo && frpcDemo);
    const pfDemo = preflightBatch(
      { action: 'frp.upgrade', targetIds: [frpsDemo!.id, frpcDemo!.id], params: { version: '0.62.0' } },
      handle.db,
    );
    assert.equal(pfDemo.eligible, 1, '仅开启 SSH 的纳管演示 frps 可升级');
    assert.equal(pfDemo.skipped, 1);
    const rawDemoFrps = handle.db.prepare('SELECT * FROM nodes WHERE id = ?').get(frpsDemo!.id);
    const upDemo = await upgradeNodeService(handle.db, rowToConnInput(handle.db, rawDemoFrps), { version: '0.62.0' });
    assert.equal(upDemo.ok, true, JSON.stringify(upDemo));
    const versionRow = handle.db.prepare('SELECT version FROM node_states WHERE node_id = ?').get(frpsDemo!.id) as any;
    assert.equal(versionRow.version, '0.62.0');
  } finally {
    await handle.close();
    await removeDir(tmp);
  }
});
