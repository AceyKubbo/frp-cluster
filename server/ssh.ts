import { Client } from 'ssh2';

export interface SshConnectOptions {
  host: string;
  port?: number;
  username: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  timeoutMs?: number;
}

const CONFIG_PATH_RE = /^\/[a-zA-Z0-9._/-]+$/;
const SERVICE_NAME_RE = /^[a-zA-Z0-9@._-]+$/;

export function assertSafeConfigPath(configPath: string): string {
  if (
    typeof configPath !== 'string' ||
    !CONFIG_PATH_RE.test(configPath) ||
    configPath.includes('..')
  ) {
    throw new Error('配置文件路径不合法，必须为以 / 开头且不包含 .. 的安全绝对路径');
  }
  return configPath;
}

export function assertSafeServiceName(serviceName: string): string {
  if (typeof serviceName !== 'string' || !SERVICE_NAME_RE.test(serviceName)) {
    throw new Error('系统服务名称不合法');
  }
  return serviceName;
}

export function shellQuote(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function execRemoteCommand(
  ssh: SshConnectOptions,
  command: string,
  timeoutMs = 10000,
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        conn.end();
      } catch {
        // ignore
      }
      reject(new Error(`SSH 命令执行超时（${timeoutMs}ms）`));
    }, timeoutMs);

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        conn.end();
      } catch {
        // ignore
      }
      fn();
    };

    conn
      .on('ready', () => {
        conn.exec(command, (err, stream) => {
          if (err) {
            finish(() => reject(new Error(`SSH 执行失败：${err.message}`)));
            return;
          }
          let stdout = '';
          let stderr = '';
          stream
            .on('close', (code: number | undefined) => {
              finish(() => resolve({ code: code ?? 0, stdout, stderr }));
            })
            .on('data', (data: Buffer) => {
              stdout += data.toString('utf8');
            });
          stream.stderr.on('data', (data: Buffer) => {
            stderr += data.toString('utf8');
          });
        });
      })
      .on('error', (err: Error) => {
        finish(() => reject(new Error(`SSH 连接失败：${err.message}`)));
      })
      .connect({
        host: ssh.host,
        port: ssh.port || 22,
        username: ssh.username,
        password: ssh.password || undefined,
        privateKey: ssh.privateKey || undefined,
        passphrase: ssh.passphrase || undefined,
        readyTimeout: timeoutMs,
      });
  });
}

async function execChecked(
  ssh: SshConnectOptions,
  command: string,
  timeoutMs = 10000,
): Promise<string> {
  const res = await execRemoteCommand(ssh, command, timeoutMs);
  if (res.code !== 0) {
    throw new Error((res.stderr || res.stdout || `退出码 ${res.code}`).trim());
  }
  return res.stdout;
}

export async function readRemoteConfig(
  ssh: SshConnectOptions,
  configPath: string,
  useSudo = false,
): Promise<string> {
  assertSafeConfigPath(configPath);
  const prefix = useSudo ? 'sudo -n ' : '';
  return execChecked(ssh, `${prefix}cat -- ${shellQuote(configPath)}`, ssh.timeoutMs || 10000);
}

export async function writeRemoteConfig(
  ssh: SshConnectOptions,
  configPath: string,
  content: string,
  useSudo = false,
): Promise<{ ok: true; backupPath: string }> {
  assertSafeConfigPath(configPath);
  const timeoutMs = ssh.timeoutMs || 10000;
  const backupPath = `${configPath}.bak-${Date.now()}`;
  const prefix = useSudo ? 'sudo -n ' : '';
  try {
    await execChecked(
      ssh,
      `${prefix}cp -- ${shellQuote(configPath)} ${shellQuote(backupPath)}`,
      timeoutMs,
    );
  } catch {
    // 远端文件可能尚不存在，远端 cp 备份失败不阻塞写入（本地 config_backups 已有备份）
  }
  const b64 = Buffer.from(content, 'utf8').toString('base64');
  const cmd = `echo ${shellQuote(b64)} | base64 -d | ${prefix}tee ${shellQuote(configPath)} >/dev/null`;
  await execChecked(ssh, cmd, timeoutMs);
  return { ok: true, backupPath };
}

export async function restartRemoteService(
  ssh: SshConnectOptions,
  serviceName: string,
  useSudo = false,
): Promise<{ ok: true }> {
  assertSafeServiceName(serviceName);
  const prefix = useSudo ? 'sudo -n ' : '';
  await execChecked(
    ssh,
    `${prefix}systemctl restart ${serviceName}`,
    ssh.timeoutMs || 10000,
  );
  return { ok: true };
}
