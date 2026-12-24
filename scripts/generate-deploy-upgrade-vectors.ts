/**
 * Generate cross-language golden vectors for deploy / upgrade pure functions
 * from real `server/frp/deploy.ts` and `server/frp/upgrade.ts`.
 *
 * Run: bun scripts/generate-deploy-upgrade-vectors.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_UPGRADE_DOWNLOAD_BASE,
  assertSafeUnixBinaryPath,
  buildUpgradeDetectCommand,
  buildUpgradeDownloadUrl,
  buildUpgradeInstallCommand,
  extractBinaryFromExecStart,
  frpArchFromMachine,
  normalizeFrpVersion,
  resolveUpgradeParams,
  validateUpgradeDownloadBase,
} from '../server/frp/upgrade.ts';
import {
  buildDeployConfigToml,
  buildDeployPlan,
  buildSshDeployDetectCommand,
  buildSshDeployInstallCommand,
  resolveSshDeployParams,
} from '../server/frp/deploy.ts';

const outPath = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.resolve(import.meta.dir, '../crates/frp-core/tests/fixtures/deploy_upgrade_vectors.json');

function capture(fn: () => unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const SshAuthPassword = 'password';

const vectors: Record<string, unknown> = {
  constants: {
    DEFAULT_UPGRADE_DOWNLOAD_BASE,
  },
  normalizeFrpVersion: [
    '0.61.0',
    'v0.62.0',
    'V0.62.0',
    '  v0.61.0  ',
    '0.62.0-rc.1',
    '0.62.0-alpha.1+build.5',
    '0.62.0+meta.1',
    '0.0.0',
    '10.20.30',
    'latest',
    '',
    '   ',
    null,
    '0.62',
    '0.62.0; rm -rf /',
    '0.62.0-ok_1',
    '0.62.0-中文',
    '1.2.3.4',
    'vv0.62.0',
    '0.62.0\n',
  ].map((input) => ({ input, result: capture(() => normalizeFrpVersion(input)) })),

  frpArchFromMachine: [
    'x86_64',
    'amd64',
    'AMD64',
    ' x86_64 ',
    'aarch64',
    'arm64',
    'ARM64',
    'armv7l',
    'armv7',
    'armv6l',
    'arm',
    'i386',
    'i686',
    '386',
    'riscv64',
    'loongarch64',
    'loong64',
    'mips64',
    '',
    'unknown',
    ' mips64 ',
  ].map((input) => ({ input, result: capture(() => frpArchFromMachine(input)) })),

  extractBinaryFromExecStart: [
    ['/usr/local/bin/frpc -c /etc/frp/frpc.toml', 'frpc'],
    ['-@/opt/frp/frps -c /etc/frp/frps.toml', 'frps'],
    ['/bin/sh -c frpc', 'frpc'],
    ['/usr/local/bin/frpc', 'frps'],
    ['"/usr/local/bin/frpc" -c /etc/frp/frpc.toml', 'frpc'],
    ["'/opt/frp/frps' -c /etc/frp/frps.toml", 'frps'],
    ['+:!/usr/local/sbin/frpc-0.61 -c x', 'frpc'],
    ['  -@ /usr/bin/frpc  ', 'frpc'],
    ['', 'frpc'],
    ['   ', 'frpc'],
    ['"/unclosed/frpc', 'frpc'],
    ['/usr/local/bin/frpc2 -c a', 'frpc'],
    ['/opt/frp/../frpc -c a', 'frpc'],
    ['env FOO=1 /usr/local/bin/frpc', 'frpc'],
    ['/usr/local/bin/frps.bak -c x', 'frps'],
    ['//double/slash/frpc', 'frpc'],
    ['/usr/local/bin/frpc\\n', 'frpc'],
    ['"/opt/frp dir/frps" -c a', 'frps'],
  ].map(([line, kind]) => ({ input: { line, kind }, result: extractBinaryFromExecStart(line, kind) })),

  validateUpgradeDownloadBase: [
    '',
    null,
    DEFAULT_UPGRADE_DOWNLOAD_BASE,
    'https://mirror.example.com/frp/',
    'http://127.0.0.1:9000/{{version}}/{{arch}}/{{kind}}',
    'ftp://example.com/{{version}}',
    'https://example.com/{{version}};rm',
    'https://example.com/{{foo}}',
    'https://example.com/{{version}}',
    'not-a-url',
    'http://',
    'file:///etc/passwd',
    `https://example.com/${'a'.repeat(610)}`,
    'https://example.com/a|b',
    'https://example.com/`whoami`',
  ].map((input) => ({ input, result: capture(() => validateUpgradeDownloadBase(input)) })),

  buildUpgradeDownloadUrl: [
    ['', { version: '0.62.0', arch: 'amd64', kind: 'frpc', asset: 'frp_0.62.0_linux_amd64.tar.gz' }],
    ['https://github.com/fatedier/frp/releases/download/v{{version}}/', { version: '0.61.0', arch: 'arm64', kind: 'frps', asset: 'frp_0.61.0_linux_arm64.tar.gz' }],
    ['https://mirror.example.com/frp/{{asset}}?v={{version}}', { version: '0.62.0', arch: 'amd64', kind: 'frpc', asset: 'frp_0.62.0_linux_amd64.tar.gz' }],
    ['https://mirror.example.com/{{arch}}/{{kind}}/{{ version }}/', { version: '0.62.0', arch: 'arm', kind: 'frpc', asset: 'a.tar.gz' }],
    ['http://127.0.0.1:8080/packages', { version: '0.62.0', arch: '386', kind: 'frps', asset: 'pkg.tar.gz' }],
    ['ftp://example.com/{{version}}', { version: '0.62.0', arch: 'amd64', kind: 'frpc', asset: 'a.tar.gz' }],
    ['https://example.com/{{version}};rm', { version: '0.62.0', arch: 'amd64', kind: 'frpc', asset: 'a.tar.gz' }],
    ['https://mirror.example.com/{{asset}}/download', { version: '0.62.0', arch: 'amd64', kind: 'frpc', asset: 'x.tar.gz' }],
    ['https://example.com/{{\tasset\t}}', { version: '0.62.0', arch: 'amd64', kind: 'frpc', asset: 'x.tar.gz' }],
    ['file:///etc/passwd', { version: '0.62.0', arch: 'amd64', kind: 'frpc', asset: 'x.tar.gz' }],
  ].map(([template, ctx]) => ({
    input: { template, ctx },
    result: capture(() => buildUpgradeDownloadUrl(template as string, ctx as any)),
  })),

  assertSafeUnixBinaryPath: [
    ['/usr/local/bin/frpc', 'frpc'],
    ['/opt/frp/frps.0.61.0', 'frps'],
    ['/opt/frp/frpc_custom', 'frpc'],
    ['/opt/frp/frpc-0.62.0', 'frpc'],
    ['/usr/local/bin/frpc', 'frps'],
    ['/usr/local/bin/frpc/', 'frpc'],
    ['//usr/local/bin/frpc', 'frpc'],
    ['/usr/local/bin/frpc..bak', 'frpc'],
    ['usr/local/bin/frpc', 'frpc'],
    ['/etc/passwd', undefined],
    [' /usr/local/bin/frps ', 'frps'],
    ['/usr/local/bin/frps_extra', undefined],
  ].map(([filePath, kind]) => ({
    input: { filePath, kind: kind ?? null },
    result: capture(() => assertSafeUnixBinaryPath(filePath as string, kind as any)),
  })),

  resolveUpgradeParams: [
    [{ version: 'v0.62.0', useSudo: 'true' }, { kind: 'frps', sshEnabled: true, serviceName: 'frps', useSudo: false }],
    [{ version: '0.61.0' }, { kind: 'frpc', sshEnabled: true, serviceName: '', useSudo: true }],
    [{ version: '0.62.0', binaryPath: ' /opt/frp/frpc-0.62 ' }, { kind: 'frpc', sshEnabled: true, useSudo: false }],
    [{ version: '0.62.0', binaryPath: '' }, { kind: 'frpc', sshEnabled: true, useSudo: true }],
    [{ version: '0.62.0', downloadBaseUrl: ' https://mirror.local/frp/{{asset}} ' }, { kind: 'frps', sshEnabled: true }],
    [{ version: '0.62.0', restart: false, useSudo: true }, { kind: 'frps', sshEnabled: true, serviceName: 'my-frps', useSudo: false }],
    [{ version: '0.62.0', restart: 'false' }, { kind: 'frps', sshEnabled: true }],
    [{ version: '0.62.0', restart: 0 }, { kind: 'frps', sshEnabled: true }],
    [{ version: '0.62.0', restart: '0' }, { kind: 'frps', sshEnabled: true }],
    [{ version: '0.62.0', restart: 'no' }, { kind: 'frps', sshEnabled: true }],
    [{ version: '0.62.0', restart: '' }, { kind: 'frps', sshEnabled: true }],
    [{ version: '0.62.0', restart: null }, { kind: 'frps', sshEnabled: true }],
    [{ version: '0.62.0', useSudo: '1' }, { kind: 'frps', sshEnabled: true, useSudo: true }],
    [{ version: '0.62.0', useSudo: '' }, { kind: 'frps', sshEnabled: true, useSudo: true }],
    [{ version: '0.62.0', useSudo: true }, { kind: 'frps', sshEnabled: true, useSudo: false }],
    [{ version: 'latest' }, { kind: 'frpc', sshEnabled: true }],
    [{ version: '0.62.0' }, { kind: 'frpc', sshEnabled: false }],
    [{ version: '0.62.0', binaryPath: '/etc/passwd' }, { kind: 'frpc', sshEnabled: true }],
    [{ version: '0.62.0', binaryPath: '/usr/local/bin/frps' }, { kind: 'frpc', sshEnabled: true }],
    [{ version: '0.62.0', downloadBaseUrl: 'ftp://x/y' }, { kind: 'frpc', sshEnabled: true }],
    [{ version: '0.62.0', serviceNameIgnored: 1 }, { kind: 'frpc', sshEnabled: true, serviceName: 'bad svc' }],
  ].map(([params, node]) => ({
    input: { params, node },
    result: capture(() => resolveUpgradeParams(params as Record<string, unknown>, node as any)),
  })),

  buildUpgradeInstallCommand: [
    { version: '0.62.0', arch: 'amd64', kind: 'frpc', url: 'https://github.com/fatedier/frp/releases/download/v0.62.0/frp_0.62.0_linux_amd64.tar.gz', binaryPath: '/usr/local/bin/frpc', serviceName: 'frpc', restart: true, useSudo: false },
    { version: '0.61.0', arch: 'arm64', kind: 'frps', url: 'https://mirror.example.com/frp_0.61.0.tar.gz', binaryPath: '/opt/frp/bin/frps', serviceName: 'frps-prod', restart: false, useSudo: true },
    { version: 'v0.62.0', arch: 'riscv64', kind: 'frps', url: 'https://example.com/a;rm', binaryPath: '/usr/local/bin/frps.0.62', serviceName: 'frps@inst', restart: true, useSudo: true },
    { version: '0.62.0', arch: '386', kind: 'other', url: 'http://10.0.0.1/x.tar.gz', binaryPath: '/usr/local/bin/frpc', serviceName: 'frpc', restart: false, useSudo: false },
    { version: '0.62.0', arch: 'amd-64', kind: 'frpc', url: 'https://example.com/x.tgz', binaryPath: '/usr/local/bin/frpc', serviceName: 'frpc', restart: true, useSudo: false },
    { version: '0.62.0', arch: 'amd64', kind: 'frpc', url: "https://example.com/a'b.tgz", binaryPath: '/usr/local/bin/frpc', serviceName: 'frpc', restart: true, useSudo: false },
    { version: '0.62.0', arch: 'amd64', kind: 'frpc', url: 'https://example.com/x.tgz', binaryPath: '/etc/passwd', serviceName: 'frpc', restart: false, useSudo: false },
    { version: '0.62.0', arch: 'amd64', kind: 'frpc', url: 'https://example.com/x.tgz', binaryPath: '/usr/local/bin/frps', serviceName: 'frpc', restart: false, useSudo: false },
    { version: '0.62.0', arch: 'amd64', kind: 'frpc', url: 'https://example.com/x.tgz', binaryPath: '/usr/local/bin/frpc', serviceName: 'frpc;id', restart: false, useSudo: false },
  ].map((opts) => ({ input: opts, result: capture(() => buildUpgradeInstallCommand(opts as any)) })),

  buildUpgradeDetectCommand: [
    { kind: 'frps', serviceName: 'frps', useSudo: true },
    { kind: 'frpc', serviceName: 'frpc-prod', useSudo: false },
    { kind: 'frpc', serviceName: 'bad;s', useSudo: false },
  ].map((input) => ({ input, result: capture(() => buildUpgradeDetectCommand(input.kind as any, input.serviceName, input.useSudo)) })),

  resolveSshDeployParams: (() => {
    const baseFrps = {
      kind: 'frps',
      sshHost: '203.0.113.20',
      sshUser: 'root',
      sshAuthType: SshAuthPassword,
      [ 'sshPassword' ]: 'ssh-secret',
      webServerPassword: 'web-pass-123',
      webServerPort: 7500,
    };
    const baseFrpc = {
      kind: 'frpc',
      sshHost: '10.0.0.5',
      sshUser: 'deploy',
      sshAuthType: 'key',
      sshPrivateKey: '{{PRIVATE_KEY_4idgi2ej}}',
      webServerPassword: 'frpc-web-pass',
      serverAddr: '203.0.113.20',
      serverPort: 7000,
      authToken: 'tok-1',
    };
    const inputs: Record<string, unknown>[] = [
      { ...baseFrps, webServerPassword: undefined },
      baseFrps,
      { ...baseFrps, version: 'v0.61.0', arch: 'arm64', webServerPassword: 'fixed-pass', authToken: 'tok-1', bindPort: 7001, useSudo: true, endpoint: 'https://frps.example.com:8443/', tags: ['a', 'b', 'a'] },
      { ...baseFrps, sshUser: 'deployer', useSudo: false, webServerAddr: '::', webServerPassword: 'p@ss "quote" \\ slash' },
      { ...baseFrps, sshHost: '2001:db8::1', webServerAddr: '127.0.0.1', authToken: '  spaced token  ' },
      { ...baseFrps, webServerPassword: 'x'.repeat(128), authToken: 't'.repeat(256) },
      { ...baseFrpc },
      { ...baseFrpc, serverAddr: '127.0.0.1', storeEnabled: false, useSudo: '1' },
      { ...baseFrpc, serverAddr: 'localhost', storeEnabled: 'false', storePath: '/var/lib/custom/store.json' },
      { ...baseFrpc, storeEnabled: true, storePath: '/var/lib/custom/store.json', sshHostForName: 'x', clientId: ' my-client ', name: '  my frpc node  ' },
      { ...baseFrpc, serverAddr: ' 10.0.0.99 ', sshHost: 'host_with:colon/and:stuff', clientId: '' },
      { ...baseFrps, sshPort: '2222', timeoutMs: 500, autoAdopt: '0', tlsSkipVerify: 'true', upstreamNodeId: '  up-1  ' },
      { ...baseFrps, timeoutMs: 99999, autoAdopt: 'no', tlsSkipVerify: 1, upstreamNodeId: '' },
      { ...baseFrps, timeoutMs: 'abc', upstreamNodeId: 0 },
      { ...baseFrps, timeoutMs: '  ', tags: 'a, b, a, ,c' },
      { ...baseFrps, timeoutMs: 2500.6, tags: ['t1', 2, true, 't1'] },
      { ...baseFrps, timeoutMs: '', tags: Array.from({ length: 35 }, (_, i) => `tag${i}`) },
      { ...baseFrps, name: 'bad\nname\twith\u0001ctrl'.padEnd(140, 'x') },
      { ...baseFrps, downloadBaseUrl: 'https://mirror.example.com/frp/{{asset}}?v={{version}}', arch: 'amd64' },
      { ...baseFrpc, upstreamNodeId: 'frps-node-1', tlsSkipVerify: true, endpoint: 'https://frpc.example.com/panel/' },
      // Error cases
      { ...baseFrps, kind: 'other' },
      { ...baseFrps, kind: undefined },
      { ...baseFrps, sshHost: '' },
      { ...baseFrps, sshHost: 'bad host' },
      { ...baseFrps, sshHost: 'a'.repeat(256) },
      { ...baseFrps, sshUser: '' },
      { ...baseFrps, 'sshPassword' : '' },
      { ...baseFrps, sshAuthType: 'key', sshPrivateKey: '' },
      { ...baseFrps, sshAuthType: 'key', sshPrivateKey: 'k'.repeat(32769) },
      { ...baseFrps, binaryPath: '/etc/passwd' },
      { ...baseFrps, binaryPath: '/usr/local/bin/frpc' },
      { ...baseFrps, configPath: '/etc/frp/../passwd' },
      { ...baseFrps, serviceName: 'frps; rm -rf /' },
      { ...baseFrps, bindPort: 7500, webServerPort: 7500 },
      { ...baseFrps, bindPort: 0 },
      { ...baseFrps, webServerPort: 70000 },
      { ...baseFrps, arch: 'mips64' },
      { ...baseFrps, arch: 'ARM64', webServerPassword: 'p' },
      { ...baseFrps, downloadBaseUrl: 'ftp://example.com/frp' },
      { ...baseFrps, endpoint: 'ftp://example.com:7500' },
      { ...baseFrps, endpoint: 'not a url' },
      { ...baseFrps, webServerPassword: '' },
      { ...baseFrps, webServerPassword: 'w'.repeat(129) },
      { ...baseFrps, webServerPassword: 'bad\npw' },
      { ...baseFrps, authToken: 'a'.repeat(257) },
      { ...baseFrps, authToken: 'tok\ten' },
      { kind: 'frpc', sshHost: '1.2.3.4', sshUser: 'root', sshAuthType: SshAuthPassword, ['sshPassword']: 'x', webServerPassword: 'p' },
      { ...baseFrpc, serverAddr: `s${'a'.repeat(252)}` },
      { ...baseFrpc, serverAddr: `s${'a'.repeat(254)}` },
      { ...baseFrpc, clientId: 'c'.repeat(129) },
      { ...baseFrpc, webServerUser: 'u'.repeat(65) },
      { ...baseFrpc, webServerAddr: 'a b' },
      { ...baseFrps, storeEnabled: true },
      { ...baseFrpc, storeEnabled: true, storePath: '/etc/../bad' },
    ];
    return inputs.map((input, idx) => {
      // strip undefined values so JSON is clean, mirroring omitted request keys
      const cleanInput: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(input)) {
        if (v !== undefined) cleanInput[k] = v;
      }
      const result = capture(() => resolveSshDeployParams(cleanInput));
      const dynamicPassword = result.ok && cleanInput.webServerPassword === undefined;
      return { index: idx, input: cleanInput, dynamicPassword, result };
    });
  })(),

  buildDeployConfigToml: [
    { kind: 'frps', bindPort: 7002, webServerAddr: '127.0.0.1', webServerPort: 7501, webServerUser: 'u', webServerPassword: 'p', authToken: '', serverAddr: '', serverPort: 7000, clientId: '', storeEnabled: false, storePath: '' },
    { kind: 'frps', bindPort: 7000, webServerAddr: '0.0.0.0', webServerPort: 7500, webServerUser: 'admin', webServerPassword: 'p@ss"w\\', authToken: 'tok-abc', serverAddr: '1.2.3.4', serverPort: 7000, clientId: '', storeEnabled: false, storePath: '' },
    { kind: 'frpc', bindPort: 7000, webServerAddr: '0.0.0.0', webServerPort: 7400, webServerUser: 'admin', webServerPassword: 'cpw', authToken: '', serverAddr: 'frps.local', serverPort: 7000, clientId: 'client-1', storeEnabled: true, storePath: '/var/lib/frp/store.json' },
    { kind: 'frpc', bindPort: 7000, webServerAddr: '127.0.0.1', webServerPort: 7401, webServerUser: 'u2', webServerPassword: '中文密码', authToken: 'token中文', serverAddr: '10.1.2.3', serverPort: 17000, clientId: 'id-2', storeEnabled: true, storePath: '/tmp/s.json' },
    { kind: 'frpc', bindPort: 7000, webServerAddr: '::', webServerPort: 7400, webServerUser: 'admin', webServerPassword: '', authToken: 'x', serverAddr: '', serverPort: 7000, clientId: '', storeEnabled: false, storePath: '' },
  ].map((input) => ({ input, result: capture(() => buildDeployConfigToml(input)) })),

  buildDeployPlan: (() => {
    const inputs = [
      { kind: 'frps', sshHost: '203.0.113.20', sshUser: 'root', sshAuthType: SshAuthPassword, ['sshPassword']: 's', webServerPassword: 'wpw' },
      { kind: 'frps', sshHost: '203.0.113.20', sshUser: 'root', sshAuthType: SshAuthPassword, ['sshPassword']: 's', webServerPassword: 'wpw', arch: 'arm64', version: '0.61.0', authToken: 't' },
      { kind: 'frps', sshHost: '203.0.113.20', sshUser: 'root', sshAuthType: SshAuthPassword, ['sshPassword']: 's', webServerPassword: 'wpw', arch: 'amd64', downloadBaseUrl: 'https://mirror.example.com/{{asset}}/v/{{version}}' },
      { kind: 'frps', sshHost: '203.0.113.20', sshUser: 'root', sshAuthType: SshAuthPassword, ['sshPassword']: 's', webServerPassword: 'wpw', downloadBaseUrl: 'https://mirror.example.com/base/' },
      { kind: 'frpc', sshHost: '10.0.0.5', sshUser: 'u', sshAuthType: 'key', sshPrivateKey: 'k', webServerPassword: 'wpw', serverAddr: '10.0.0.1', storeEnabled: false, upstreamNodeId: 'up-1' },
      { kind: 'frpc', sshHost: '10.0.0.5', sshUser: 'u', sshAuthType: 'key', sshPrivateKey: 'k', webServerPassword: 'wpw', serverAddr: '10.0.0.1', storeEnabled: true, storePath: '/data/store.json' },
    ];
    return inputs.map((raw) => {
      const resolved = resolveSshDeployParams(raw);
      return {
        input: raw,
        resolvedInput: JSON.parse(JSON.stringify(resolved)),
        result: capture(() => buildDeployPlan(resolved)),
      };
    });
  })(),

  buildSshDeployDetectCommand: {
    result: buildSshDeployDetectCommand(),
  },

  buildSshDeployInstallCommand: (() => {
    const frpsCfg = buildDeployConfigToml({
      kind: 'frps', bindPort: 7001, webServerAddr: '127.0.0.1', webServerPort: 7500, webServerUser: 'admin', webServerPassword: 'pw\'"\\', authToken: 'tok', serverAddr: '', serverPort: 7000, clientId: '', storeEnabled: false, storePath: '',
    });
    const frpcCfg = buildDeployConfigToml({
      kind: 'frpc', bindPort: 7000, webServerAddr: '0.0.0.0', webServerPort: 7400, webServerUser: 'admin', webServerPassword: 'pw', authToken: 'tok', serverAddr: '10.0.0.1', serverPort: 7000, clientId: 'c1', storeEnabled: true, storePath: '/var/lib/frp/store.json',
    });
    const opts = [
      { version: '0.62.0', arch: 'amd64', kind: 'frps', url: 'https://github.com/fatedier/frp/releases/download/v0.62.0/frp_0.62.0_linux_amd64.tar.gz', binaryPath: '/opt/frp/frps', configPath: '/etc/frp/frps.toml', configToml: frpsCfg, serviceName: 'frps-prod', useSudo: true },
      { version: '0.62.0', arch: 'arm64', kind: 'frpc', url: 'https://github.com/fatedier/frp/releases/download/v0.62.0/frp_0.62.0_linux_arm64.tar.gz', binaryPath: '/usr/local/bin/frpc', configPath: '/etc/frp/frpc.toml', configToml: frpcCfg, serviceName: 'frpc', useSudo: false, storePath: '/var/lib/frp/store.json' },
      { version: 'v0.61.0', arch: 'arm', kind: 'frpc', url: 'http://mirror.local/frp.tgz', binaryPath: '/usr/local/sbin/frpc-0.61', configPath: '/opt/frp/conf/frpc.toml', configToml: frpcCfg, serviceName: 'frpc@edge1', useSudo: true, storePath: '' },
      { version: '0.61.1', arch: 'loong64', kind: 'frps', url: 'http://mirror.local/f.tgz', binaryPath: '/usr/bin/frps', configPath: '/etc/frp/custom.toml', configToml: '', serviceName: 'frps', useSudo: false, storePath: '/var/lib/frp' },
      { version: '0.62.0', arch: 'amd64', kind: 'frps', url: "https://example.com/a';rm -rf /", binaryPath: '/opt/frp/frps', configPath: '/etc/frp/frps.toml', configToml: '', serviceName: 'frps', useSudo: false },
      { version: '0.62.0', arch: 'amd64', kind: 'frps', url: 'https://example.com/a.tgz', binaryPath: '/opt/frp/frps', configPath: '/etc/frp/frps.toml', configToml: '', serviceName: 'frps;rm', useSudo: false },
      { version: '0.62.0', arch: 'amd64', kind: 'frps', url: 'https://example.com/a.tgz', binaryPath: '/usr/local/bin/frpc', configPath: '/etc/frp/frps.toml', configToml: '', serviceName: 'frps', useSudo: false },
      { version: '0.62.0', arch: 'amd64', kind: 'frpc', url: 'https://example.com/a.tgz', binaryPath: '/usr/local/bin/frpc', configPath: '/etc/frp/../x', configToml: '', serviceName: 'frpc', useSudo: false },
      { version: '0.62.0', arch: 'amd64', kind: 'frpc', url: 'https://example.com/a.tgz', binaryPath: '/usr/local/bin/frpc', configPath: '/etc/frp/frpc.toml', configToml: '', serviceName: 'frpc', useSudo: true, storePath: 'relative/store.json' },
      { version: '0.62.0', arch: 'amd64', kind: 'frpc', url: 'https://example.com/a$b.tgz', binaryPath: '/usr/local/bin/frpc', configPath: '/etc/frp/frpc.toml', configToml: '', serviceName: 'frpc', useSudo: true },
    ];
    return opts.map((input) => ({ input, result: capture(() => buildSshDeployInstallCommand(input)) }));
  })(),
};

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, `${JSON.stringify(vectors, null, 2)}\n`, 'utf8');

let total = 0;
for (const [k, v] of Object.entries(vectors)) {
  if (Array.isArray(v)) total += v.length;
  else total += 1;
}
console.log(`Wrote ${total} golden vectors to ${outPath}`);
