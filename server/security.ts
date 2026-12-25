import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

export interface SecurityContext {
  dataDir?: string;
  panelSecret?: string;
}

let defaultContext: SecurityContext = {
  dataDir: process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.resolve('./data'),
  panelSecret: process.env.PANEL_SECRET || '',
};

const keyCache = new Map<string, Buffer>();
const dbContexts = new WeakMap<DatabaseSync, SecurityContext>();

export function configureSecurity(ctx: SecurityContext): void {
  defaultContext = {
    dataDir: ctx.dataDir ? path.resolve(ctx.dataDir) : defaultContext.dataDir,
    panelSecret: ctx.panelSecret ?? defaultContext.panelSecret ?? '',
  };
}

export function setDbSecurityContext(db: DatabaseSync, ctx: SecurityContext): void {
  dbContexts.set(db, {
    dataDir: ctx.dataDir ? path.resolve(ctx.dataDir) : defaultContext.dataDir,
    panelSecret: ctx.panelSecret ?? defaultContext.panelSecret ?? '',
  });
}

export function getDbSecurityContext(db: DatabaseSync): SecurityContext {
  return dbContexts.get(db) || defaultContext;
}

function resolveDataDir(ctx?: SecurityContext): string {
  if (ctx?.dataDir) return path.resolve(ctx.dataDir);
  return defaultContext.dataDir || path.resolve(process.env.DATA_DIR || './data');
}

function resolvePanelSecret(ctx?: SecurityContext): string {
  if (ctx && ctx.panelSecret !== undefined) return ctx.panelSecret;
  return defaultContext.panelSecret || process.env.PANEL_SECRET || '';
}

export function getEncryptionKey(ctx?: SecurityContext): Buffer {
  const panelSecret = resolvePanelSecret(ctx);
  if (panelSecret) {
    const cacheKey = `secret:${panelSecret}`;
    let key = keyCache.get(cacheKey);
    if (!key) {
      key = crypto.createHash('sha256').update(`frpmesh-aes256:${panelSecret}`).digest();
      keyCache.set(cacheKey, key);
    }
    return key;
  }

  const dataDir = resolveDataDir(ctx);
  const keyFile = path.join(dataDir, '.panel-key');
  const cacheKey = `file:${keyFile}`;
  const cached = keyCache.get(cacheKey);
  if (cached) return cached;

  let key: Buffer | null = null;
  try {
    if (fs.existsSync(keyFile)) {
      const raw = fs.readFileSync(keyFile);
      const text = raw.toString('utf8').trim();
      if (/^[0-9a-fA-F]{64}$/.test(text)) {
        key = Buffer.from(text, 'hex');
      } else if (raw.length === 32) {
        key = raw;
      }
    }
  } catch {
    key = null;
  }

  if (!key) {
    key = crypto.randomBytes(32);
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(keyFile, key, { mode: 0o600 });
    try {
      fs.chmodSync(keyFile, 0o600);
    } catch {
      // Windows 等不支持 POSIX 权限的平台忽略
    }
  }

  keyCache.set(cacheKey, key);
  return key;
}

export function encryptSecret(plain: string, ctx?: SecurityContext): string {
  if (!plain) return '';
  const key = getEncryptionKey(ctx);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function decryptSecret(payload: string, ctx?: SecurityContext): string {
  if (!payload) return '';
  const parts = payload.split('.');
  if (parts.length !== 3) throw new Error('密文格式无效');
  const [ivB64, tagB64, dataB64] = parts;
  const key = getEncryptionKey(ctx);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64url')),
    decipher.final(),
  ]);
  return plain.toString('utf8');
}

export const INITIAL_ADMIN_FILE_NAME = 'initial-admin-password.txt';

/** Generate a strong random password using Node's CSPRNG (unambiguous alphanumeric alphabet). */
export function generateRandomPassword(length = 20): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const all = upper + lower + digits;
  const pick = (pool: string) => pool[crypto.randomInt(0, pool.length)];
  const len = Math.max(12, length);
  const chars = [pick(upper), pick(lower), pick(digits)];
  while (chars.length < len) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(0, i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

export function initialAdminCredentialPath(dataDir: string): string {
  return path.join(dataDir, INITIAL_ADMIN_FILE_NAME);
}

export function writeInitialAdminCredential(dataDir: string, username: string, password: string): string {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = initialAdminCredentialPath(dataDir);
  const content =
    '# FrpCluster 初始管理员凭据（系统首次初始化自动生成，修改密码后自动删除）\n' +
    'username=' + username + '\npassword=' + password + '\n\n' +
    '请妥善保管；登录后请立即在「系统设置」中修改密码，修改后本文件会自动删除。\n';
  fs.writeFileSync(file, content, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows 等不支持 POSIX 权限的平台忽略
  }
  return file;
}

export function readInitialAdminCredential(dataDir: string): { username: string; password: string } | null {
  try {
    const raw = fs.readFileSync(initialAdminCredentialPath(dataDir), 'utf8');
    let username = '';
    let pwd = '';
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (t.startsWith('username=')) username = t.slice('username='.length).trim();
      else if (t.startsWith('password=')) pwd = t.slice('password='.length).trim();
    }
    return username && pwd ? { username, password: pwd } : null;
  } catch {
    return null;
  }
}

/** Remove the initial credential file only if it belongs to `username` (or is corrupt/unreadable). */
export function clearInitialAdminCredential(dataDir: string, username: string): void {
  const file = initialAdminCredentialPath(dataDir);
  if (!fs.existsSync(file)) return;
  const cred = readInitialAdminCredential(dataDir);
  if (cred && cred.username !== username) return;
  try {
    fs.unlinkSync(file);
  } catch {
    // 文件可能已被删除或占用
  }
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  if (!password || !stored) return false;
  try {
    const parts = stored.split('$');
    if (parts.length === 3 && parts[0] === 'scrypt') {
      const salt = Buffer.from(parts[1], 'hex');
      const expected = Buffer.from(parts[2], 'hex');
      const actual = crypto.scryptSync(password, salt, expected.length);
      return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    }
    // 兼容 salt:hash 形式
    const legacy = stored.split(':');
    if (legacy.length === 2) {
      const [saltHex, hashHex] = legacy;
      const expected = Buffer.from(hashHex, 'hex');
      const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
      return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    }
    return false;
  } catch {
    return false;
  }
}

export interface TokenPayload {
  userId: string;
  username?: string;
  role?: string;
  iat: number;
  exp: number;
  [key: string]: unknown;
}

export function signToken(
  payload: { userId: string; [key: string]: unknown },
  ttlSec = 86400,
  ctx?: SecurityContext,
): string {
  const now = Math.floor(Date.now() / 1000);
  const body: TokenPayload = {
    ...payload,
    iat: now,
    exp: now + ttlSec,
  };
  const encoded = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getEncryptionKey(ctx)).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyToken(token: string, ctx?: SecurityContext): TokenPayload | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sigB64] = parts;
  try {
    const expectedSig = crypto.createHmac('sha256', getEncryptionKey(ctx)).update(encoded).digest();
    const actualSig = Buffer.from(sigB64, 'base64url');
    if (expectedSig.length !== actualSig.length) return null;
    if (!crypto.timingSafeEqual(expectedSig, actualSig)) return null;
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as TokenPayload;
    if (!parsed || typeof parsed.userId !== 'string') return null;
    const now = Math.floor(Date.now() / 1000);
    if (typeof parsed.exp !== 'number' || parsed.exp <= now) return null;
    return parsed;
  } catch {
    return null;
  }
}
