import crypto from 'node:crypto';
import type { NodeKind, SshDeployPlan, SshDeployStepResult, SshDeployStepId } from '../../shared/types.js';
import { DEFAULT_DEPLOY_FRP_VERSION } from '../../shared/types.js';
import { stringifyToml } from '../toml.js';
import { assertSafeConfigPath, assertSafeServiceName, execRemoteCommand, shellQuote, type SshConnectOptions } from '../ssh.js';
import { normalizeBaseUrl } from './httpClient.js';

export const DEPLOY_DETECT_TIMEOUT_MS = 15000;
export const DEPLOY_EXEC_TIMEOUT_MS = 180000;

const DEFAULT_UPGRADE_DOWNLOAD_BASE = 'https://github.com/fatedier/frp/releases/download/v{{version}}';
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const UNIX_BINARY_PATH_RE = /^\/[A-Za-z0-9._/-]+$/;
const DOWNLOAD_URL_TEMPLATE_RE = /\{\{\s*(version|arch|kind|asset)\s*\}\}/g;
const SUPPORTED_ARCHS = ['amd64', 'arm64', 'arm', '386', 'riscv64', 'loong64'];
const SAFE_TOKEN_RE = /^[^\s\x00-\x1f\x7f]+$/;

function normalizeFrpVersion(raw: unknown): string {
  const v = String(raw ?? '').trim().replace(/^v/i, '');
  if (!v) throw new Error('请填写目标版本号 version（例如 0.61.0）');
  if (!VERSION_RE.test(v)) {
    throw new Error(`版本号格式不合法：${v}（需为 0.61.0 形式的语义化版本号，不支持 latest）`);
  }
  return v;
}

function assertSafeUnixBinaryPath(filePath: string, kind?: NodeKind): string {
  const p = String(filePath ?? '').trim();
  if (!UNIX_BINARY_PATH_RE.test(p) || p.includes('..') || p.endsWith('/') || p.includes('//')) {
    throw new Error('二进制文件路径不合法：必须为以 / 开头、不包含 .. 的安全绝对路径');
  }
  const base = p.split('/').pop() || '';
  if (!/^frp[cs](?:[._-].*)?$/.test(base)) {
    throw new Error(`二进制文件名不合法：${base || '(空)'}（文件名需为 frpc / frps，可带版本后缀）`);
  }
  if (kind && !base.startsWith(kind)) {
    throw new Error(`二进制文件路径与节点类型不匹配：${kind} 节点不能使用 ${base}`);
  }
  return p;
}

function validateUpgradeDownloadBase(raw: unknown): string {
  const t = String(raw ?? '').trim() || DEFAULT_UPGRADE_DOWNLOAD_BASE;
  if (t.length > 600) throw new Error('下载地址模板过长（最多 600 字符）');
  if (/[\s"'`$\\;|<>()\x00-\x1f\x7f]/.test(t)) {
    throw new Error('下载地址模板不能包含空白、引号或 shell 特殊字符');
  }
  const sample = t.replace(DOWNLOAD_URL_TEMPLATE_RE, (_m, key: string) => {
    if (key === 'asset') return 'frp_0.61.0_linux_amd64.tar.gz';
    if (key === 'arch') return 'amd64';
    if (key === 'kind') return 'frpc';
    return '0.61.0';
  });
  if (sample.includes('{{') || sample.includes('}}')) {
    throw new Error('下载地址模板包含不支持的占位符（仅支持 {{version}} / {{arch}} / {{kind}} / {{asset}}）');
  }
  let parsed: URL;
  try {
    parsed = new URL(sample);
  } catch {
    throw new Error('下载地址模板不是合法的 URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('下载地址仅支持 http / https 协议');
  }
  if (!parsed.hostname) throw new Error('下载地址模板缺少主机名');
  return t;
}

function buildUpgradeDownloadUrl(
  template: string,
  ctx: { version: string; arch: string; kind: NodeKind; asset: string },
): string {
  const t = validateUpgradeDownloadBase(template);
  const rendered = t.replace(DOWNLOAD_URL_TEMPLATE_RE, (_m, key: string) => {
    if (key === 'version') return ctx.version;
    if (key === 'arch') return ctx.arch;
    if (key === 'kind') return ctx.kind;
    return ctx.asset;
  });
  if (/\{\{\s*asset\s*\}\}/.test(t)) return rendered;
  return `${rendered.replace(/\/+$/, '')}/${ctx.asset}`;
}

function frpArchFromMachine(machine: string): string {
  const m = String(machine || '').trim().toLowerCase();
  const map: Record<string, string> = {
    x86_64: 'amd64',
    amd64: 'amd64',
    aarch64: 'arm64',
    arm64: 'arm64',
    armv7l: 'arm',
    armv7: 'arm',
    armv6l: 'arm',
    arm: 'arm',
    i386: '386',
    i686: '386',
    '386': '386',
    riscv64: 'riscv64',
    loongarch64: 'loong64',
    loong64: 'loong64',
  };
  const arch = map[m];
  if (!arch) {
    throw new Error(`不支持的 CPU 架构：${machine || '未知'}（无法匹配 frp 官方发布包）`);
  }
  return arch;
}

export interface ResolvedSshDeployParams {
  kind: NodeKind;
  sshHost: string;
  sshPort: number;
  sshUser: string;
  sshAuthType: 'password' | 'key';
  sshPassword: string;
  sshPrivateKey: string;
  useSudo: boolean;

  version: string;
  arch: string;
  downloadBaseUrl: string;
  binaryPath: string;
  configPath: string;
  serviceName: string;

  bindPort: number;
  webServerAddr: string;
  webServerPort: number;
  webServerUser: string;
  webServerPassword: string;
  webServerPasswordGenerated: boolean;
  authToken: string;

  serverAddr: string;
  serverPort: number;
  clientId: string;
  storeEnabled: boolean;
  storePath: string;

  name: string;
  endpoint: string;
  tags: string[];
  upstreamNodeId: string | null;
  tlsSkipVerify: boolean;
  timeoutMs: number;
  autoAdopt: boolean;

  configToml: string;
  warnings: string[];
}

export interface SshDeployInstallOptions {
  version: string;
  arch: string;
  kind: NodeKind;
  url: string;
  binaryPath: string;
  configPath: string;
  configToml: string;
  serviceName: string;
  useSudo: boolean;
  storePath?: string;
}

export interface SshDeployExecOutcome {
  ok: boolean;
  message: string;
  arch?: string;
  os?: string;
  machine?: string;
  downloadUrl?: string;
  steps: SshDeployStepResult[];
  output?: { code?: number; stdout?: string; stderr?: string };
}

const STEP_LABELS: Record<Exclude<SshDeployStepId, 'adopt' | 'probe'>, string> = {
  detect: '检测远端环境',
  download: '下载 frp 发布包',
  extract: '解压发布包',
  verify: '校验二进制',
  binary: '安装二进制文件',
  config: '写入配置文件',
  systemd: '注册 systemd 服务',
  start: '启动服务',
};

const INSTALL_STEP_ORDER: Array<Exclude<SshDeployStepId, 'adopt' | 'probe' | 'detect'>> = [
  'download',
  'extract',
  'verify',
  'binary',
  'config',
  'systemd',
  'start',
];

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function str(v: unknown): string {
  return v === undefined || v === null ? '' : String(v);
}

function boolOr(raw: unknown, def: boolean): boolean {
  if (raw === undefined || raw === null || raw === '') return def;
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true' || raw === '1' || raw === 1) return true;
  if (raw === 'false' || raw === '0' || raw === 0) return false;
  return Boolean(raw);
}

function portOr(raw: unknown, def: number, label: string): number {
  if (raw === undefined || raw === null || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`${label} 需为 1~65535 的整数`);
  }
  return n;
}

function assertSafeHost(value: string, label: string): string {
  const v = value.trim();
  if (!v) throw new Error(`请填写 ${label}`);
  if (v.length > 255) throw new Error(`${label} 过长（最多 255 字符）`);
  if (!SAFE_TOKEN_RE.test(v)) throw new Error(`${label} 不能包含空白或控制字符`);
  return v;
}

function assertSafeSimpleText(value: string, label: string, maxLen: number, allowSpace = false): string {
  const v = value.trim();
  if (!v) throw new Error(`${label} 不能为空`);
  if (v.length > maxLen) throw new Error(`${label} 过长（最多 ${maxLen} 字符）`);
  if (/[\x00-\x1f\x7f]/.test(v)) throw new Error(`${label} 不能包含控制字符`);
  if (!allowSpace && /\s/.test(v)) throw new Error(`${label} 不能包含空白字符`);
  return v;
}

function sanitizeName(raw: string, fallback: string): string {
  const v = (raw || fallback).replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  return (v || fallback).slice(0, 120);
}

function formatUrlHost(host: string): string {
  if (host.includes(':') && !host.startsWith('[')) return `[${host}]`;
  return host;
}

function parseTags(raw: unknown): string[] {
  const arr = Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? raw.split(',') : [];
  return Array.from(new Set(arr.map((s) => s.trim()).filter(Boolean))).slice(0, 30);
}

export function buildDeployConfigToml(
  params: Pick<
    ResolvedSshDeployParams,
    | 'kind'
    | 'bindPort'
    | 'webServerAddr'
    | 'webServerPort'
    | 'webServerUser'
    | 'webServerPassword'
    | 'authToken'
    | 'serverAddr'
    | 'serverPort'
    | 'clientId'
    | 'storeEnabled'
    | 'storePath'
  >,
): string {
  const cfg: Record<string, any> = {};
  if (params.kind === 'frps') {
    cfg.bindPort = params.bindPort;
    cfg.webServer = {
      addr: params.webServerAddr,
      port: params.webServerPort,
      user: params.webServerUser,
      password: params.webServerPassword,
    };
    if (params.authToken) cfg.auth = { method: 'token', token: params.authToken };
  } else {
    cfg.serverAddr = params.serverAddr;
    cfg.serverPort = params.serverPort;
    cfg.clientID = params.clientId;
    cfg.webServer = {
      addr: params.webServerAddr,
      port: params.webServerPort,
      user: params.webServerUser,
      password: params.webServerPassword,
    };
    if (params.authToken) cfg.auth = { method: 'token', token: params.authToken };
    if (params.storeEnabled) cfg.store = { path: params.storePath };
  }
  return stringifyToml(cfg);
}

export function resolveSshDeployParams(raw: Record<string, unknown>): ResolvedSshDeployParams {
  const kind: NodeKind = raw.kind === 'frpc' ? 'frpc' : raw.kind === 'frps' ? 'frps' : (() => {
    throw new Error('节点类型 kind 必须为 frps 或 frpc');
  })();

  const sshHost = assertSafeHost(str(raw.sshHost), 'SSH 主机地址 sshHost');
  const sshPort = portOr(raw.sshPort, 22, 'SSH 端口');
  const sshUser = assertSafeHost(str(raw.sshUser), 'SSH 用户 sshUser');
  const sshAuthType: 'password' | 'key' = raw.sshAuthType === 'key' ? 'key' : 'password';
  const sshPassword = sshAuthType === 'password' ? str(raw.sshPassword) : '';
  const sshPrivateKey = sshAuthType === 'key' ? str(raw.sshPrivateKey).trim() : '';
  if (sshAuthType === 'password' && !sshPassword) {
    throw new Error('使用密码认证时必须填写 SSH 登录密码');
  }
  if (sshAuthType === 'key' && !sshPrivateKey) {
    throw new Error('使用私钥认证时必须填写 SSH 私钥 sshPrivateKey');
  }
  if (sshPrivateKey.length > 32768) throw new Error('SSH 私钥内容过长');
  const useSudo = boolOr(raw.useSudo, false);

  const version = normalizeFrpVersion(str(raw.version).trim() || DEFAULT_DEPLOY_FRP_VERSION);
  const archRaw = str(raw.arch).trim().toLowerCase();
  if (archRaw && !SUPPORTED_ARCHS.includes(archRaw)) {
    throw new Error(`不支持的 CPU 架构：${archRaw}（可选 ${SUPPORTED_ARCHS.join(' / ')}，或留空自动检测）`);
  }
  const downloadBaseUrl = validateUpgradeDownloadBase(raw.downloadBaseUrl);
  const binaryPathRaw = str(raw.binaryPath).trim();
  const binaryPath = assertSafeUnixBinaryPath(binaryPathRaw || `/usr/local/bin/${kind}`, kind);
  const configPathRaw = str(raw.configPath).trim();
  const configPath = assertSafeConfigPath(configPathRaw || `/etc/frp/${kind}.toml`);
  const serviceNameRaw = str(raw.serviceName).trim();
  const serviceName = assertSafeServiceName(serviceNameRaw || kind);

  const bindPort = portOr(raw.bindPort, 7000, 'frps 服务端口 bindPort');
  const webServerAddr = assertSafeSimpleText(str(raw.webServerAddr).trim() || '0.0.0.0', 'webServer 监听地址', 128);
  const defaultWebPort = kind === 'frps' ? 7500 : 7400;
  const webServerPort = portOr(raw.webServerPort, defaultWebPort, 'webServer 端口');
  if (kind === 'frps' && webServerPort === bindPort) {
    throw new Error('webServer 端口不能与 frps bindPort 相同');
  }
  const webServerUser = assertSafeSimpleText(str(raw.webServerUser).trim() || 'admin', 'webServer 用户名', 64);
  let webServerPassword = str(raw.webServerPassword);
  if (webServerPassword === '') {
    webServerPassword = crypto.randomBytes(12).toString('base64url');
  }
  if (webServerPassword.length > 128) throw new Error('webServer 密码过长（最多 128 字符）');
  if (/[\x00-\x1f\x7f]/.test(webServerPassword)) throw new Error('webServer 密码不能包含控制字符');
  const webServerPasswordGenerated = str(raw.webServerPassword) === '';

  const authToken = str(raw.authToken);
  if (authToken.length > 256) throw new Error('auth.token 过长（最多 256 字符）');
  if (/[\x00-\x1f\x7f]/.test(authToken)) throw new Error('auth.token 不能包含控制字符');

  const serverAddr = kind === 'frpc' ? assertSafeHost(str(raw.serverAddr), 'frps 地址 serverAddr') : str(raw.serverAddr).trim();
  const serverPort = portOr(raw.serverPort, 7000, 'frps 服务端口 serverPort');
  if (kind === 'frpc' && serverAddr.length > 253) throw new Error('serverAddr 过长（最多 253 字符）');

  const storeEnabled = kind === 'frpc' ? boolOr(raw.storeEnabled, true) : false;
  const storePathRaw = str(raw.storePath).trim();
  const storePath = storeEnabled ? assertSafeConfigPath(storePathRaw || '/var/lib/frp/store.json') : '';

  const sshHostForName = sshHost.replace(/[^A-Za-z0-9._-]/g, '-');
  const name = sanitizeName(str(raw.name), `${kind}-${sshHostForName}`);
  const clientId = kind === 'frpc'
    ? assertSafeSimpleText(str(raw.clientId).trim() || `frpc-${sshHostForName}`, '客户端标识 clientId', 128)
    : '';

  const endpointRaw = str(raw.endpoint).trim();
  let endpoint: string;
  if (endpointRaw) {
    endpoint = normalizeBaseUrl(endpointRaw);
  } else {
    endpoint = normalizeBaseUrl(`http://${formatUrlHost(sshHost)}:${webServerPort}`);
  }

  const upstreamNodeId = raw.upstreamNodeId ? str(raw.upstreamNodeId).trim() || null : null;
  const tlsSkipVerify = boolOr(raw.tlsSkipVerify, false);
  const timeoutRaw = raw.timeoutMs === undefined || raw.timeoutMs === null || raw.timeoutMs === '' ? 6000 : Number(raw.timeoutMs);
  const timeoutMs = Number.isFinite(timeoutRaw) ? Math.min(30000, Math.max(1000, Math.round(timeoutRaw))) : 6000;
  const autoAdopt = boolOr(raw.autoAdopt, true);
  const tags = parseTags(raw.tags);

  const base = {
    kind,
    bindPort,
    webServerAddr,
    webServerPort,
    webServerUser,
    webServerPassword,
    authToken,
    serverAddr: kind === 'frps' ? (serverAddr || sshHost) : serverAddr,
    serverPort,
    clientId,
    storeEnabled,
    storePath,
  };
  const configToml = buildDeployConfigToml(base);

  const warnings: string[] = [];
  if (kind === 'frps' && !authToken) {
    warnings.push('未配置 auth.token：frps 未启用客户端认证，生产环境建议设置共享令牌');
  }
  if (kind === 'frpc' && !authToken) {
    warnings.push('未配置 auth.token：frpc 将不带认证令牌连接 frps，请确保与 frps 配置一致');
  }
  if (webServerAddr === '0.0.0.0' || webServerAddr === '::') {
    warnings.push(`webServer 监听 ${webServerAddr}（所有地址），请通过防火墙限制面板管理端口的访问来源`);
  }
  if (!useSudo && sshUser !== 'root') {
    warnings.push('当前 SSH 用户非 root 且未开启 sudo：写入二进制、配置与 systemd 单元可能因权限不足失败');
  }
  if (kind === 'frpc' && (serverAddr === '127.0.0.1' || serverAddr === 'localhost')) {
    warnings.push('serverAddr 指向本机回环地址：远端 frpc 将无法连接到独立的 frps 主机');
  }

  return {
    kind,
    sshHost,
    sshPort,
    sshUser,
    sshAuthType,
    sshPassword,
    sshPrivateKey,
    useSudo,
    version,
    arch: archRaw,
    downloadBaseUrl,
    binaryPath,
    configPath,
    serviceName,
    bindPort,
    webServerAddr,
    webServerPort,
    webServerUser,
    webServerPassword,
    webServerPasswordGenerated,
    authToken,
    serverAddr: base.serverAddr,
    serverPort,
    clientId,
    storeEnabled,
    storePath,
    name,
    endpoint,
    tags,
    upstreamNodeId,
    tlsSkipVerify,
    timeoutMs,
    autoAdopt,
    configToml,
    warnings,
  };
}

export function buildDeployPlan(params: ResolvedSshDeployParams): SshDeployPlan {
  const arch = params.arch || 'auto';
  const asset = `frp_${params.version}_linux_${params.arch || 'amd64'}.tar.gz`;
  const downloadUrl = buildUpgradeDownloadUrl(params.downloadBaseUrl, {
    version: params.version,
    arch: params.arch || 'amd64',
    kind: params.kind,
    asset,
  });
  return {
    kind: params.kind,
    version: params.version,
    arch,
    downloadBaseUrl: params.downloadBaseUrl,
    downloadUrl: params.arch ? downloadUrl : params.downloadBaseUrl,
    binaryPath: params.binaryPath,
    configPath: params.configPath,
    serviceName: params.serviceName,
    useSudo: params.useSudo,
    endpoint: params.endpoint,
    nodeName: params.name,
    webServerPort: params.webServerPort,
    webServerUser: params.webServerUser,
    webServerPasswordGenerated: params.webServerPasswordGenerated,
    authTokenConfigured: Boolean(params.authToken),
    configToml: params.configToml,
    storePath: params.storePath || undefined,
    clientId: params.clientId || undefined,
    serverAddr: params.serverAddr || undefined,
    serverPort: params.serverPort,
    upstreamNodeId: params.upstreamNodeId,
    warnings: params.warnings,
  };
}

export function buildSshDeployDetectCommand(): string {
  return [
    `echo "FRP_OS=$(uname -s 2>/dev/null || echo unknown)"`,
    `echo "FRP_ARCH=$(uname -m 2>/dev/null || echo unknown)"`,
    `if command -v systemctl >/dev/null 2>&1; then echo "FRP_SYSTEMD=1"; else echo "FRP_SYSTEMD=0"; fi`,
    `exit 0`,
  ].join('\n');
}

export function buildSshDeployInstallCommand(opts: SshDeployInstallOptions): string {
  const version = normalizeFrpVersion(opts.version);
  const arch = String(opts.arch || '').trim();
  if (!/^[a-z0-9]+$/.test(arch)) throw new Error(`发布包架构标识不合法：${arch}`);
  const kind: NodeKind = opts.kind === 'frps' ? 'frps' : 'frpc';
  const url = String(opts.url || '');
  if (/[\s"'`$\\;|<>()]/.test(url)) throw new Error('部署包下载地址包含非法字符');
  const binaryPath = assertSafeUnixBinaryPath(opts.binaryPath, kind);
  const configPath = assertSafeConfigPath(opts.configPath);
  const serviceName = assertSafeServiceName(opts.serviceName);
  const storePath = opts.storePath ? assertSafeConfigPath(opts.storePath) : '';

  const configB64 = Buffer.from(String(opts.configToml || ''), 'utf8').toString('base64');
  const unitContent = [
    '[Unit]',
    `Description=frp ${kind} (${serviceName}) managed by FrpCluster`,
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${binaryPath} -c ${configPath}`,
    'Restart=always',
    'RestartSec=5',
    'LimitNOFILE=1048576',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
  const unitB64 = Buffer.from(unitContent, 'utf8').toString('base64');

  const lines = [
    `set -eu`,
    `SUDO=${opts.useSudo ? `'sudo -n'` : `''`}`,
    `BIN=${shellQuote(binaryPath)}`,
    `CONFIG=${shellQuote(configPath)}`,
    `SERVICE=${shellQuote(serviceName)}`,
    `UNIT="/etc/systemd/system/${serviceName}.service"`,
    `TMPDIR=$(mktemp -d "\${TMPDIR:-/tmp}/frp-deploy.XXXXXX")`,
    `cleanup() { rm -rf "$TMPDIR" 2>/dev/null || true; }`,
    `trap cleanup EXIT`,
    `fail() { echo "FRP_ERROR=$1" >&2; exit "\${2:-1}"; }`,
    `ARCHIVE="$TMPDIR/frp.tar.gz"`,
    `echo "FRP_STEP=download"`,
    `if command -v curl >/dev/null 2>&1; then`,
    `  if ! curl -fsSL --connect-timeout 15 --max-time 120 --retry 1 -o "$ARCHIVE" ${shellQuote(url)}; then`,
    `    fail "下载 frp 发布包失败：${url}" 21`,
    `  fi`,
    `elif command -v wget >/dev/null 2>&1; then`,
    `  if ! wget -q -T 30 -O "$ARCHIVE" ${shellQuote(url)}; then`,
    `    fail "下载 frp 发布包失败：${url}" 21`,
    `  fi`,
    `else`,
    `  fail "远端主机既没有 curl 也没有 wget，无法下载 frp 发布包" 20`,
    `fi`,
    `echo "FRP_STEP=extract"`,
    `if ! tar -xzf "$ARCHIVE" -C "$TMPDIR" 2>/dev/null; then`,
    `  fail "解压 frp 发布包失败（tar -xzf）" 22`,
    `fi`,
    `NEWBIN="$TMPDIR/frp_${version}_linux_${arch}/${kind}"`,
    `if [ ! -f "$NEWBIN" ]; then`,
    `  NEWBIN=$(find "$TMPDIR" -maxdepth 4 -type f -name ${shellQuote(kind)} 2>/dev/null | head -n 1 || true)`,
    `fi`,
    `if [ -z "$NEWBIN" ] || [ ! -f "$NEWBIN" ]; then`,
    `  fail "发布包中未找到 ${kind} 可执行文件" 23`,
    `fi`,
    `echo "FRP_STEP=verify"`,
    `get_version() {`,
    `  if command -v timeout >/dev/null 2>&1; then`,
    `    timeout 5 "$1" --version 2>/dev/null | head -n 1 || true`,
    `  else`,
    `    "$1" --version 2>/dev/null | head -n 1 || true`,
    `  fi`,
    `}`,
    `NEWVER=$(get_version "$NEWBIN")`,
    `echo "FRP_BINARY_VERSION=$NEWVER"`,
    `if [ -z "$NEWVER" ]; then`,
    `  fail "二进制无法正常执行（版本检测无输出）" 24`,
    `fi`,
    `case "$NEWVER" in`,
    `  *${version}*) ;;`,
    `  *) fail "二进制版本校验不匹配：期望 ${version}，实际 $NEWVER" 25 ;;`,
    `esac`,
    `echo "FRP_STEP=binary"`,
    `if ! $SUDO mkdir -p -- "$(dirname -- "$BIN")"; then`,
    `  fail "创建二进制目录失败（请检查权限或开启 sudo）" 26`,
    `fi`,
    `BACKUP=""`,
    `if [ -f "$BIN" ]; then`,
    `  BACKUP="$BIN.bak-$(date +%Y%m%d%H%M%S)"`,
    `  if ! $SUDO cp -f -- "$BIN" "$BACKUP"; then`,
    `    fail "备份已有二进制失败：$BIN" 27`,
    `  fi`,
    `fi`,
    `if ! $SUDO cp -f -- "$NEWBIN" "$BIN.new"; then`,
    `  fail "写入新二进制失败：$BIN（请检查权限或开启 sudo）" 28`,
    `fi`,
    `if ! $SUDO chmod 0755 -- "$BIN.new" || ! $SUDO mv -f -- "$BIN.new" "$BIN"; then`,
    `  $SUDO rm -f -- "$BIN.new" 2>/dev/null || true`,
    `  fail "安装二进制失败：$BIN" 29`,
    `fi`,
    `echo "FRP_BACKUP=$BACKUP"`,
    `echo "FRP_STEP=config"`,
    `if ! $SUDO mkdir -p -- "$(dirname -- "$CONFIG")"; then`,
    `  fail "创建配置目录失败（请检查权限或开启 sudo）" 30`,
    `fi`,
    `CFG_BACKUP=""`,
    `if [ -f "$CONFIG" ]; then`,
    `  CFG_BACKUP="$CONFIG.bak-$(date +%Y%m%d%H%M%S)"`,
    `  if ! $SUDO cp -f -- "$CONFIG" "$CFG_BACKUP"; then`,
    `    fail "备份已有配置文件失败：$CONFIG" 31`,
    `  fi`,
    `fi`,
    `echo "FRP_CONFIG_BACKUP=$CFG_BACKUP"`,
    `if ! printf '%s' ${shellQuote(configB64)} | base64 -d | $SUDO tee -- "$CONFIG" >/dev/null; then`,
    `  fail "写入配置文件失败：$CONFIG（请检查权限或开启 sudo）" 32`,
    `fi`,
    `$SUDO chmod 0600 -- "$CONFIG" 2>/dev/null || true`,
  ];

  if (storePath) {
    lines.push(
      `STORE=${shellQuote(storePath)}`,
      `if ! $SUDO mkdir -p -- "$(dirname -- "$STORE")"; then`,
      `  fail "创建 Store 数据目录失败：$(dirname -- "$STORE")" 33`,
      `fi`,
    );
  }

  lines.push(
    `echo "FRP_STEP=systemd"`,
    `if ! command -v systemctl >/dev/null 2>&1; then`,
    `  fail "远端主机缺少 systemd（systemctl），无法注册服务" 40`,
    `fi`,
    `UNIT_BACKUP=""`,
    `if [ -f "$UNIT" ]; then`,
    `  UNIT_BACKUP="$UNIT.bak-$(date +%Y%m%d%H%M%S)"`,
    `  $SUDO cp -f -- "$UNIT" "$UNIT_BACKUP" 2>/dev/null || true`,
    `fi`,
    `echo "FRP_UNIT_BACKUP=$UNIT_BACKUP"`,
    `if ! printf '%s' ${shellQuote(unitB64)} | base64 -d | $SUDO tee -- "$UNIT" >/dev/null; then`,
    `  fail "写入 systemd 单元失败：$UNIT（请检查权限或开启 sudo）" 41`,
    `fi`,
    `if ! $SUDO systemctl daemon-reload; then`,
    `  fail "systemctl daemon-reload 执行失败" 42`,
    `fi`,
    `$SUDO systemctl enable "$SERVICE" >/dev/null 2>&1 || true`,
    `echo "FRP_STEP=start"`,
    `if ! $SUDO systemctl restart "$SERVICE"; then`,
    `  fail "启动服务 $SERVICE 失败，请检查配置与日志（journalctl -u $SERVICE -n 50）" 43`,
    `fi`,
    `sleep 1`,
    `if ! $SUDO systemctl is-active --quiet "$SERVICE"; then`,
    `  fail "服务 $SERVICE 启动后未处于 active 状态，请检查 journalctl -u $SERVICE -n 50" 44`,
    `fi`,
    `echo "FRP_STEP=done"`,
    `echo "FRP_DONE=1"`,
  );

  return lines.join('\n');
}

function parseMarkers(output: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of String(output || '').split(/\r?\n/)) {
    const m = line.match(/^(FRP_[A-Z_]+)=(.*)$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

function lastErrorLine(text: string): string {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.length ? lines[lines.length - 1].slice(0, 300) : '';
}

function step(id: Exclude<SshDeployStepId, 'adopt' | 'probe'>, status: 'ok' | 'failed' | 'skipped', message: string): SshDeployStepResult {
  return { id, label: STEP_LABELS[id], status, message };
}

function failedInstallSteps(
  failedId: Exclude<SshDeployStepId, 'adopt' | 'probe' | 'detect'>,
  detail: string,
  okMessages: Partial<Record<Exclude<SshDeployStepId, 'adopt' | 'probe'>, string>>,
): SshDeployStepResult[] {
  const steps: SshDeployStepResult[] = [];
  let failed = false;
  for (const id of INSTALL_STEP_ORDER) {
    if (id === failedId) {
      steps.push(step(id, 'failed', detail));
      failed = true;
    } else if (!failed) {
      steps.push(step(id, 'ok', okMessages[id] || '已完成'));
    } else {
      steps.push(step(id, 'skipped', '前序步骤失败，已跳过'));
    }
  }
  return steps;
}

export async function executeSshDeploy(
  params: ResolvedSshDeployParams,
  ssh: SshConnectOptions,
): Promise<SshDeployExecOutcome> {
  const steps: SshDeployStepResult[] = [];

  let detectRes;
  try {
    detectRes = await execRemoteCommand({ ...ssh, timeoutMs: DEPLOY_DETECT_TIMEOUT_MS }, buildSshDeployDetectCommand(), DEPLOY_DETECT_TIMEOUT_MS);
  } catch (err) {
    steps.push(step('detect', 'failed', errorMessage(err)));
    return { ok: false, message: `SSH 环境检测失败：${errorMessage(err)}`, steps };
  }
  const marks = parseMarkers(detectRes.stdout);
  const osName = marks.FRP_OS || '';
  const machine = marks.FRP_ARCH || '';
  if (!/^linux/i.test(osName)) {
    const msg = `仅支持 Linux 主机 SSH 部署，当前系统：${osName || '未知'}`;
    steps.push(step('detect', 'failed', msg));
    return { ok: false, message: msg, steps };
  }
  if (marks.FRP_SYSTEMD !== '1') {
    const msg = '远端主机缺少 systemd（systemctl），当前仅支持 systemd 管理的 Linux 主机';
    steps.push(step('detect', 'failed', msg));
    return { ok: false, message: msg, steps };
  }
  let arch: string;
  try {
    arch = params.arch || frpArchFromMachine(machine);
  } catch (err) {
    const msg = errorMessage(err);
    steps.push(step('detect', 'failed', msg));
    return { ok: false, message: msg, steps };
  }
  steps.push(step('detect', 'ok', `Linux / ${machine || 'unknown'}（${arch}），systemd 可用`));

  const asset = `frp_${params.version}_linux_${arch}.tar.gz`;
  let downloadUrl: string;
  try {
    downloadUrl = buildUpgradeDownloadUrl(params.downloadBaseUrl, {
      version: params.version,
      arch,
      kind: params.kind,
      asset,
    });
  } catch (err) {
    const msg = errorMessage(err);
    steps.push(step('download', 'failed', msg));
    return { ok: false, message: msg, arch, os: osName, machine, steps };
  }

  let script: string;
  try {
    script = buildSshDeployInstallCommand({
      version: params.version,
      arch,
      kind: params.kind,
      url: downloadUrl,
      binaryPath: params.binaryPath,
      configPath: params.configPath,
      configToml: params.configToml,
      serviceName: params.serviceName,
      useSudo: params.useSudo,
      storePath: params.storeEnabled ? params.storePath : undefined,
    });
  } catch (err) {
    const msg = errorMessage(err);
    steps.push(step('download', 'failed', msg));
    return { ok: false, message: msg, arch, os: osName, machine, downloadUrl, steps };
  }

  let res;
  try {
    res = await execRemoteCommand({ ...ssh, timeoutMs: DEPLOY_EXEC_TIMEOUT_MS }, script, DEPLOY_EXEC_TIMEOUT_MS);
  } catch (err) {
    const msg = `远程部署执行中断：${errorMessage(err)}`;
    steps.push(...failedInstallSteps('download', msg, {}));
    return { ok: false, message: msg, arch, os: osName, machine, downloadUrl, steps };
  }

  const outMarks = parseMarkers(res.stdout);
  const errMarks = parseMarkers(res.stderr);
  if (res.code !== 0 || outMarks.FRP_DONE !== '1') {
    const detail = errMarks.FRP_ERROR || lastErrorLine(res.stderr) || lastErrorLine(res.stdout) || `退出码 ${res.code}`;
    const markerStep = outMarks.FRP_STEP || '';
    const failedId = (INSTALL_STEP_ORDER as string[]).includes(markerStep)
      ? (markerStep as Exclude<SshDeployStepId, 'adopt' | 'probe' | 'detect'>)
      : 'download';
    const okMessages: Partial<Record<Exclude<SshDeployStepId, 'adopt' | 'probe'>, string>> = {
      download: `已下载 ${downloadUrl}`,
      extract: '发布包已解压',
      verify: `二进制版本校验通过：${outMarks.FRP_BINARY_VERSION || params.version}`,
      binary: `已安装到 ${params.binaryPath}${outMarks.FRP_BACKUP ? `（旧版本备份：${outMarks.FRP_BACKUP}）` : ''}`,
      config: `已写入 ${params.configPath}${outMarks.FRP_CONFIG_BACKUP ? `（旧配置备份：${outMarks.FRP_CONFIG_BACKUP}）` : ''}`,
      systemd: `已注册 systemd 服务 ${params.serviceName}.service`,
    };
    steps.push(...failedInstallSteps(failedId, detail, okMessages));
    return {
      ok: false,
      message: `远程部署失败：${detail}`,
      arch,
      os: osName,
      machine,
      downloadUrl,
      steps,
      output: { code: res.code, stdout: res.stdout.slice(-4000), stderr: res.stderr.slice(-4000) },
    };
  }

  const binaryVersion = outMarks.FRP_BINARY_VERSION || params.version;
  const backupPath = outMarks.FRP_BACKUP || '';
  const configBackup = outMarks.FRP_CONFIG_BACKUP || '';
  steps.push(
    step('download', 'ok', `已下载 ${downloadUrl}`),
    step('extract', 'ok', '发布包已解压'),
    step('verify', 'ok', `二进制版本校验通过：${binaryVersion}`),
    step('binary', 'ok', `已安装到 ${params.binaryPath}${backupPath ? `（旧版本备份：${backupPath}）` : ''}`),
    step('config', 'ok', `已写入 ${params.configPath}${configBackup ? `（旧配置备份：${configBackup}）` : ''}`),
    step('systemd', 'ok', `已写入 systemd 服务 ${params.serviceName}.service 并完成 daemon-reload`),
    step('start', 'ok', `服务 ${params.serviceName} 已启动并处于 active 状态`),
  );

  return {
    ok: true,
    message: `${params.kind} v${params.version} 已部署并启动`,
    arch,
    os: osName,
    machine,
    downloadUrl,
    steps,
  };
}
