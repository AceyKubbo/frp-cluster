import type { DatabaseSync } from 'node:sqlite';
import type { NodeKind, NodeStatus } from '../../shared/types.js';
import { getNodeStateRow, upsertNodeState, type NodeConnInput } from '../db.js';
import { assertSafeServiceName, execRemoteCommand, shellQuote, type SshConnectOptions } from '../ssh.js';
import { upgradeDemoNode } from '../demo.js';
import { getSshOpts, isDemoConn } from './service.js';

export const DEFAULT_UPGRADE_DOWNLOAD_BASE = 'https://github.com/fatedier/frp/releases/download/v{{version}}';
export const UPGRADE_EXEC_TIMEOUT_MS = 115000;

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const UNIX_BINARY_PATH_RE = /^\/[A-Za-z0-9._/-]+$/;
const DOWNLOAD_URL_TEMPLATE_RE = /\{\{\s*(version|arch|kind|asset)\s*\}\}/g;

export interface ResolvedUpgradeParams {
  version: string;
  binaryPath: string;
  downloadBaseUrl: string;
  restart: boolean;
  useSudo: boolean;
  serviceName: string;
}

export interface UpgradeNodeResult {
  ok: boolean;
  message: string;
  output?: unknown;
}

export interface UpgradeInstallOptions {
  version: string;
  arch: string;
  kind: NodeKind;
  url: string;
  binaryPath: string;
  serviceName: string;
  restart: boolean;
  useSudo: boolean;
}

export function normalizeFrpVersion(raw: unknown): string {
  const v = String(raw ?? '').trim().replace(/^v/i, '');
  if (!v) throw new Error('请填写目标版本号 version（例如 0.61.0）');
  if (!VERSION_RE.test(v)) {
    throw new Error(`版本号格式不合法：${v}（需为 0.61.0 形式的语义化版本号，不支持 latest）`);
  }
  return v;
}

export function assertSafeUnixBinaryPath(filePath: string, kind?: NodeKind): string {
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

export function validateUpgradeDownloadBase(raw: unknown): string {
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

export function buildUpgradeDownloadUrl(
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

export function resolveUpgradeParams(
  params: Record<string, unknown>,
  node: { kind: NodeKind; sshEnabled?: boolean; serviceName?: string; useSudo?: boolean },
): ResolvedUpgradeParams {
  if (!node.sshEnabled) {
    throw new Error('未开启 SSH 托管：仅支持已纳管且开启 SSH 的 frps / frpc 节点远程升级（未纳管节点无法处理）');
  }
  const version = normalizeFrpVersion(params.version);
  const binaryPathRaw = String(params.binaryPath ?? '').trim();
  const binaryPath = binaryPathRaw ? assertSafeUnixBinaryPath(binaryPathRaw, node.kind) : '';
  const downloadBaseUrl = validateUpgradeDownloadBase(params.downloadBaseUrl);
  const restartRaw = params.restart;
  const restart =
    restartRaw === undefined || restartRaw === null || restartRaw === ''
      ? true
      : !(restartRaw === false || restartRaw === 'false' || restartRaw === 0 || restartRaw === '0');
  const sudoRaw = params.useSudo;
  const useSudo =
    sudoRaw === undefined || sudoRaw === null || sudoRaw === ''
      ? Boolean(node.useSudo)
      : sudoRaw === true || sudoRaw === 'true';
  const serviceName = assertSafeServiceName(String(node.serviceName || '').trim() || node.kind);
  return { version, binaryPath, downloadBaseUrl, restart, useSudo, serviceName };
}

export function frpArchFromMachine(machine: string): string {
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

export function extractBinaryFromExecStart(execStartLine: string | undefined, kind: NodeKind): string {
  if (!execStartLine) return '';
  let line = String(execStartLine).trim();
  if (!line) return '';
  line = line.replace(/^[-@:+!]+/, '').trim();
  if (!line) return '';
  let token = '';
  if (line[0] === '"' || line[0] === "'") {
    const quote = line[0];
    const end = line.indexOf(quote, 1);
    if (end > 0) token = line.slice(1, end);
  } else {
    token = line.split(/\s+/)[0] || '';
  }
  if (!token.startsWith('/')) return '';
  const base = token.split('/').pop() || '';
  if (!base.startsWith(kind)) return '';
  try {
    return assertSafeUnixBinaryPath(token, kind);
  } catch {
    return '';
  }
}

export function buildUpgradeDetectCommand(kind: NodeKind, serviceName: string, useSudo: boolean): string {
  const svc = assertSafeServiceName(serviceName);
  const sudo = useSudo ? 'sudo -n ' : '';
  return [
    `echo "FRP_OS=$(uname -s 2>/dev/null || echo unknown)"`,
    `echo "FRP_ARCH=$(uname -m 2>/dev/null || echo unknown)"`,
    `if command -v systemctl >/dev/null 2>&1; then`,
    `  ${sudo}systemctl cat ${shellQuote(svc)} 2>/dev/null | sed -n 's/^ExecStart=//p' | tail -n 1 | sed 's/^/FRP_EXEC=/'`,
    `fi`,
    `for cand in "$(command -v ${kind} 2>/dev/null || true)" /usr/local/bin/${kind} /usr/bin/${kind} /usr/local/sbin/${kind} /usr/sbin/${kind} /opt/frp/${kind} /usr/local/frp/${kind} /opt/frp/bin/${kind} /usr/lib/frp/${kind}; do`,
    `  if [ -n "$cand" ] && [ -f "$cand" ] && [ -x "$cand" ]; then echo "FRP_BIN=$cand"; break; fi`,
    `done`,
    `exit 0`,
  ].join('\n');
}

export function buildUpgradeInstallCommand(opts: UpgradeInstallOptions): string {
  const version = normalizeFrpVersion(opts.version);
  const arch = String(opts.arch || '').trim();
  if (!/^[a-z0-9]+$/.test(arch)) throw new Error(`发布包架构标识不合法：${arch}`);
  const kind: NodeKind = opts.kind === 'frps' ? 'frps' : 'frpc';
  const url = String(opts.url || '');
  if (/[\s"'`$\\]/.test(url)) throw new Error('升级包下载地址包含非法字符');
  const binaryPath = assertSafeUnixBinaryPath(opts.binaryPath, kind);
  const serviceName = assertSafeServiceName(opts.serviceName);
  const restartFlag = opts.restart ? '1' : '0';

  return [
    `set -eu`,
    `SUDO=${opts.useSudo ? `'sudo -n'` : `''`}`,
    `BIN=${shellQuote(binaryPath)}`,
    `TMPDIR=$(mktemp -d "\${TMPDIR:-/tmp}/frp-upgrade.XXXXXX")`,
    `cleanup() { rm -rf "$TMPDIR" 2>/dev/null || true; }`,
    `trap cleanup EXIT`,
    `fail() { echo "FRP_ERROR=$1" >&2; exit "\${2:-1}"; }`,
    `ARCHIVE="$TMPDIR/frp.tar.gz"`,
    `echo "FRP_STEP=download"`,
    `if command -v curl >/dev/null 2>&1; then`,
    `  if ! curl -fsSL --connect-timeout 15 --max-time 90 --retry 1 -o "$ARCHIVE" ${shellQuote(url)}; then`,
    `    fail "下载升级包失败：${url}" 21`,
    `  fi`,
    `elif command -v wget >/dev/null 2>&1; then`,
    `  if ! wget -q -T 30 -O "$ARCHIVE" ${shellQuote(url)}; then`,
    `    fail "下载升级包失败：${url}" 21`,
    `  fi`,
    `else`,
    `  fail "远端主机既没有 curl 也没有 wget，无法下载升级包" 20`,
    `fi`,
    `echo "FRP_STEP=extract"`,
    `if ! tar -xzf "$ARCHIVE" -C "$TMPDIR" 2>/dev/null; then`,
    `  fail "解压升级包失败（tar -xzf）" 22`,
    `fi`,
    `NEWBIN="$TMPDIR/frp_${version}_linux_${arch}/${kind}"`,
    `if [ ! -f "$NEWBIN" ]; then`,
    `  NEWBIN=$(find "$TMPDIR" -maxdepth 4 -type f -name ${shellQuote(kind)} 2>/dev/null | head -n 1 || true)`,
    `fi`,
    `if [ -z "$NEWBIN" ] || [ ! -f "$NEWBIN" ]; then`,
    `  fail "升级包中未找到 ${kind} 可执行文件" 23`,
    `fi`,
    `if [ ! -f "$BIN" ]; then`,
    `  fail "目标二进制文件不存在：$BIN（可通过 binaryPath 参数显式指定）" 24`,
    `fi`,
    `cleanup_new() { $SUDO rm -f -- "$NEWTARGET" 2>/dev/null || true; }`,
    `echo "FRP_STEP=stage"`,
    `NEWTARGET="$BIN.new"`,
    `if ! $SUDO cp -f -- "$NEWBIN" "$NEWTARGET"; then`,
    `  fail "写入新二进制失败（请检查目标目录写权限与 sudo 权限）" 25`,
    `fi`,
    `if ! $SUDO chmod 0755 -- "$NEWTARGET"; then`,
    `  cleanup_new`,
    `  fail "设置新二进制执行权限失败" 26`,
    `fi`,
    `get_version() {`,
    `  if command -v timeout >/dev/null 2>&1; then`,
    `    timeout 5 "$1" --version 2>/dev/null | head -n 1 || true`,
    `  else`,
    `    "$1" --version 2>/dev/null | head -n 1 || true`,
    `  fi`,
    `}`,
    `NEWVER=$(get_version "$NEWTARGET")`,
    `echo "FRP_NEW_VERSION=$NEWVER"`,
    `if [ -z "$NEWVER" ]; then`,
    `  cleanup_new`,
    `  fail "新版二进制无法正常执行（版本检测无输出），已放弃替换" 27`,
    `fi`,
    `case "$NEWVER" in`,
    `  *${version}*) ;;`,
    `  *)`,
    `    cleanup_new`,
    `    fail "新版二进制版本校验不匹配：期望 ${version}，实际 $NEWVER" 28`,
    `    ;;`,
    `esac`,
    `echo "FRP_STEP=backup"`,
    `OLDVER=$(get_version "$BIN")`,
    `echo "FRP_OLD_VERSION=$OLDVER"`,
    `BACKUP="$BIN.bak-$(date +%Y%m%d%H%M%S)"`,
    `if ! $SUDO cp -f -- "$BIN" "$BACKUP"; then`,
    `  cleanup_new`,
    `  fail "备份旧二进制失败，已放弃替换" 29`,
    `fi`,
    `echo "FRP_BACKUP=$BACKUP"`,
    `rollback() {`,
    `  $SUDO cp -f -- "$BACKUP" "$BIN" 2>/dev/null || true`,
    `  $SUDO chmod 0755 -- "$BIN" 2>/dev/null || true`,
    `  if [ "${restartFlag}" = "1" ]; then`,
    `    $SUDO systemctl restart ${shellQuote(serviceName)} >/dev/null 2>&1 || true`,
    `  fi`,
    `}`,
    `echo "FRP_STEP=replace"`,
    `if ! $SUDO mv -f -- "$NEWTARGET" "$BIN"; then`,
    `  cleanup_new`,
    `  fail "替换二进制失败，旧版本保持不变" 30`,
    `fi`,
    `AFTERVER=$(get_version "$BIN")`,
    `echo "FRP_AFTER_VERSION=$AFTERVER"`,
    `case "$AFTERVER" in`,
    `  *${version}*) ;;`,
    `  *)`,
    `    rollback`,
    `    fail "替换后版本校验失败，已自动回滚旧版本二进制" 31`,
    `    ;;`,
    `esac`,
    `if [ "${restartFlag}" = "1" ]; then`,
    `  echo "FRP_STEP=restart"`,
    `  if ! $SUDO systemctl restart ${shellQuote(serviceName)}; then`,
    `    rollback`,
    `    fail "重启服务 ${serviceName} 失败，已自动回滚旧版本二进制" 32`,
    `  fi`,
    `  sleep 1`,
    `  if command -v systemctl >/dev/null 2>&1; then`,
    `    if ! $SUDO systemctl is-active --quiet ${shellQuote(serviceName)}; then`,
    `      rollback`,
    `      fail "服务 ${serviceName} 重启后未处于 active 状态，已自动回滚旧版本二进制" 33`,
    `    fi`,
    `  fi`,
    `fi`,
    `echo "FRP_STEP=done"`,
    `echo "FRP_DONE=1"`,
  ].join('\n');
}

function parseMarkers(output: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of String(output || '').split(/\r?\n/)) {
    const m = line.match(/^(FRP_[A-Z_]+)=(.*)$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function lastErrorLine(text: string): string {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.length ? lines[lines.length - 1].slice(0, 300) : '';
}

function normalizeDetectedBinary(raw: string | undefined, kind: NodeKind): string {
  const p = String(raw || '').trim();
  if (!p) return '';
  try {
    return assertSafeUnixBinaryPath(p, kind);
  } catch {
    return '';
  }
}

export async function upgradeNodeService(
  db: DatabaseSync,
  conn: NodeConnInput,
  params: Record<string, unknown>,
): Promise<UpgradeNodeResult> {
  let resolved: ResolvedUpgradeParams;
  try {
    resolved = resolveUpgradeParams(params, {
      kind: conn.kind,
      sshEnabled: conn.sshEnabled,
      serviceName: conn.serviceName,
      useSudo: conn.useSudo,
    });
  } catch (err) {
    return { ok: false, message: errorMessage(err) };
  }

  if (isDemoConn(conn)) {
    try {
      return await upgradeDemoNode(db, conn, resolved.version);
    } catch (err) {
      return { ok: false, message: errorMessage(err) };
    }
  }

  const baseSsh: SshConnectOptions = getSshOpts(conn);
  try {
    const detectRes = await execRemoteCommand(
      { ...baseSsh, timeoutMs: 15000 },
      buildUpgradeDetectCommand(conn.kind, resolved.serviceName, resolved.useSudo),
      15000,
    );
    const marks = parseMarkers(detectRes.stdout);
    const osName = marks.FRP_OS || '';
    if (!/^linux/i.test(osName)) {
      return { ok: false, message: `仅支持 Linux 主机远程升级，当前系统：${osName || '未知'}` };
    }
    const machine = marks.FRP_ARCH || '';
    let arch: string;
    try {
      arch = frpArchFromMachine(machine);
    } catch (err) {
      return { ok: false, message: errorMessage(err) };
    }

    let binaryPath = resolved.binaryPath;
    if (!binaryPath) {
      binaryPath =
        extractBinaryFromExecStart(marks.FRP_EXEC, conn.kind) ||
        normalizeDetectedBinary(marks.FRP_BIN, conn.kind);
    }
    if (!binaryPath) {
      return {
        ok: false,
        message: `未能在目标主机自动定位 ${conn.kind} 二进制文件（已检查 systemd ExecStart 与常见 PATH），请在参数 binaryPath 中显式填写绝对路径`,
      };
    }

    const asset = `frp_${resolved.version}_linux_${arch}.tar.gz`;
    let downloadUrl: string;
    try {
      downloadUrl = buildUpgradeDownloadUrl(resolved.downloadBaseUrl, {
        version: resolved.version,
        arch,
        kind: conn.kind,
        asset,
      });
    } catch (err) {
      return { ok: false, message: errorMessage(err) };
    }

    const script = buildUpgradeInstallCommand({
      version: resolved.version,
      arch,
      kind: conn.kind,
      url: downloadUrl,
      binaryPath,
      serviceName: resolved.serviceName,
      restart: resolved.restart,
      useSudo: resolved.useSudo,
    });

    const res = await execRemoteCommand({ ...baseSsh, timeoutMs: UPGRADE_EXEC_TIMEOUT_MS }, script, UPGRADE_EXEC_TIMEOUT_MS);
    const outMarks = parseMarkers(res.stdout);
    const errMarks = parseMarkers(res.stderr);
    if (res.code !== 0 || outMarks.FRP_DONE !== '1') {
      const detail =
        errMarks.FRP_ERROR ||
        lastErrorLine(res.stderr) ||
        lastErrorLine(res.stdout) ||
        `退出码 ${res.code}`;
      return {
        ok: false,
        message: `远程升级失败：${detail}`,
        output: {
          code: res.code,
          step: outMarks.FRP_STEP || '',
          binaryPath,
          downloadUrl,
          stdout: res.stdout.slice(-4000),
          stderr: res.stderr.slice(-4000),
        },
      };
    }

    const oldVersion = outMarks.FRP_OLD_VERSION || '';
    const detectedVersion = outMarks.FRP_AFTER_VERSION || resolved.version;
    const backupPath = outMarks.FRP_BACKUP || '';
    const stateRow = getNodeStateRow(db, conn.id);
    upsertNodeState(db, conn.id, {
      status: (stateRow?.status as NodeStatus) || 'online',
      version: resolved.version,
    });

    return {
      ok: true,
      message: `${conn.kind} 已升级到 ${resolved.version}${oldVersion ? `（原版本 ${oldVersion}）` : ''}${resolved.restart ? ' 并已重启服务' : ''}`,
      output: {
        kind: conn.kind,
        version: resolved.version,
        previousVersion: oldVersion,
        detectedVersion,
        os: osName,
        machine,
        arch,
        binaryPath,
        backupPath,
        downloadUrl,
        serviceName: resolved.serviceName,
        restarted: resolved.restart,
        useSudo: resolved.useSudo,
      },
    };
  } catch (err) {
    return { ok: false, message: errorMessage(err) };
  }
}
