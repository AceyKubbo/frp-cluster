/**
 * Generate cross-language crypto compatibility vectors from real server/security.ts + Node crypto.
 * Run: bun scripts/generate-crypto-vectors.ts
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  configureSecurity,
  encryptSecret,
  hashPassword,
  signToken,
} from '../server/security.ts';

const rootDir = path.resolve(import.meta.dir, '..');
const outPath = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(rootDir, 'crates/frp-core/tests/fixtures/crypto_vectors.json');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'frp-crypto-vectors-'));

function aesKeyFor(panelSecret: string, keyHex?: string): Buffer {
  if (panelSecret) {
    return crypto.createHash('sha256').update(`frpmesh-aes256:${panelSecret}`).digest();
  }
  if (keyHex) return Buffer.from(keyHex, 'hex');
  throw new Error('either panelSecret or keyHex required');
}

function main() {
  const secretSecrets = ['test-panel-secret-123', '中文 secret / 符号 !@#'];
  const plaintexts = [
    'simple',
    '中文密码\n换行\'"\\',
    '🔐🚀✨ FrpCluster 密语 🎉🔑',
    Array.from({ length: 1024 }, (_, i) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'[i % 62]).join(''),
    crypto.randomBytes(3072).toString('base64').slice(0, 4096),
  ];

  configureSecurity({ dataDir: path.join(tmpRoot, 'default'), panelSecret: '' });

  const secretDerived: Array<{
    panelSecret: string;
    keyHex: string;
    plain: string;
    ciphertext: string;
  }> = [];

  for (const panelSecret of secretSecrets) {
    const key = aesKeyFor(panelSecret);
    const ctx = { dataDir: path.join(tmpRoot, 'derived'), panelSecret };
    configureSecurity(ctx);
    for (const plain of plaintexts) {
      secretDerived.push({
        panelSecret,
        keyHex: key.toString('hex'),
        plain,
        ciphertext: encryptSecret(plain, ctx),
      });
    }
    secretDerived.push({
      panelSecret,
      keyHex: key.toString('hex'),
      plain: '',
      ciphertext: encryptSecret('', ctx),
    });
  }
  secretDerived.push({
    panelSecret: '',
    keyHex: '',
    plain: '',
    ciphertext: encryptSecret('', { dataDir: path.join(tmpRoot, 'empty-plain'), panelSecret: '' }),
  });

  const fixedIv: Array<{
    panelSecret: string;
    keyHex: string;
    ivHex: string;
    plain: string;
    expected: string;
  }> = [];
  const fixedIvCases = [
    { panelSecret: 'test-panel-secret-123', plain: 'fixed-iv ascii payload' },
    { panelSecret: '中文 secret / 符号 !@#', plain: '中文密码\n换行\'"\\' },
    { panelSecret: 'test-panel-secret-123', plain: '🔐 emoji & punctuation !@#$%^&*()' },
    { panelSecret: 'test-panel-secret-123', plain: 'x'.repeat(512) },
    { panelSecret: '中文 secret / 符号 !@#', plain: 'a' },
  ];
  for (let i = 0; i < fixedIvCases.length; i++) {
    const c = fixedIvCases[i];
    const iv = crypto.randomBytes(12);
    const key = aesKeyFor(c.panelSecret);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(c.plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const expected = `${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
    fixedIv.push({
      panelSecret: c.panelSecret,
      keyHex: key.toString('hex'),
      ivHex: iv.toString('hex'),
      plain: c.plain,
      expected,
    });
  }

  // Key file cases: two real directories with .panel-key files (raw 32 bytes vs hex text).
  const keyFiles: Array<{
    name: string;
    keyFileBase64: string;
    keyHex: string;
    plain: string;
    ciphertext: string;
  }> = [];
  {
    const dirRaw = path.join(tmpRoot, 'keyfile-raw');
    fs.mkdirSync(dirRaw, { recursive: true });
    const rawKey = crypto.randomBytes(32);
    fs.writeFileSync(path.join(dirRaw, '.panel-key'), rawKey);
    const ctx = { dataDir: dirRaw, panelSecret: '' };
    configureSecurity(ctx);
    const plain = 'encrypted with raw .panel-key file 密钥';
    keyFiles.push({
      name: 'raw-32-bytes',
      keyFileBase64: fs.readFileSync(path.join(dirRaw, '.panel-key')).toString('base64'),
      keyHex: rawKey.toString('hex'),
      plain,
      ciphertext: encryptSecret(plain, ctx),
    });
  }
  {
    const dirHex = path.join(tmpRoot, 'keyfile-hex');
    fs.mkdirSync(dirHex, { recursive: true });
    const rawKey = crypto.randomBytes(32);
    const hexText = rawKey.toString('hex').toUpperCase() + '\n';
    fs.writeFileSync(path.join(dirHex, '.panel-key'), hexText, 'utf8');
    const ctx = { dataDir: dirHex, panelSecret: '' };
    configureSecurity(ctx);
    const plain = 'encrypted with hex text .panel-key file 🔑';
    keyFiles.push({
      name: 'hex-text-trimmed',
      keyFileBase64: fs.readFileSync(path.join(dirHex, '.panel-key')).toString('base64'),
      keyHex: rawKey.toString('hex'),
      plain,
      ciphertext: encryptSecret(plain, ctx),
    });
  }

  const passwordHashes: Array<{
    password: string;
    stored: string;
    format: string;
  }> = [];
  const passwords = [
    'MyStrongPass123',
    'vector-pw-beta-456',
    '密码短语 with spaces & 符号 🚀',
    'correct-horse-battery-staple',
  ];
  configureSecurity({ dataDir: path.join(tmpRoot, 'pw'), panelSecret: 'test-panel-secret-123' });
  for (const pw of passwords) {
    passwordHashes.push({ password: pw, stored: hashPassword(pw), format: 'scrypt' });
  }
  for (const pw of passwords.slice(0, 2)) {
    const salt = crypto.randomBytes(16);
    const hash = crypto.scryptSync(pw, salt, 64);
    passwordHashes.push({
      password: pw,
      stored: `${salt.toString('hex')}:${hash.toString('hex')}`,
      format: 'legacy',
    });
  }
  // Non-standard derived key length (32 bytes) to verify expected.length semantics.
  {
    const salt = crypto.randomBytes(16);
    const pw = 'short-derived-key-pass';
    const hash32 = crypto.scryptSync(pw, salt, 32);
    passwordHashes.push({
      password: pw,
      stored: `scrypt$${salt.toString('hex')}$${hash32.toString('hex')}`,
      format: 'scrypt-32',
    });
    const saltLegacy = crypto.randomBytes(16);
    const hashLegacy32 = crypto.scryptSync(pw, saltLegacy, 32);
    passwordHashes.push({
      password: pw,
      stored: `${saltLegacy.toString('hex')}:${hashLegacy32.toString('hex')}`,
      format: 'legacy-32',
    });
  }

  const tokens: Array<{
    panelSecret: string;
    keyHex: string;
    payload: Record<string, unknown>;
    ttlSec: number;
    token: string;
    valid: boolean;
  }> = [];
  const tokenCases = [
    {
      panelSecret: 'test-panel-secret-123',
      payload: { userId: 'u1', username: 'admin', role: 'admin' },
      ttlSec: 315360000,
      valid: true,
    },
    {
      panelSecret: '中文 secret / 符号 !@#',
      payload: { userId: '用户-42', username: '张三', extra: { n: 123, arr: [1, 2, 3], ok: true, nil: null } },
      ttlSec: 315360000,
      valid: true,
    },
    {
      panelSecret: 'test-panel-secret-123',
      payload: { userId: 'u-expired', username: 'old' },
      ttlSec: -10,
      valid: false,
    },
    {
      panelSecret: '中文 secret / 符号 !@#',
      payload: { userId: 'u-expired-2' },
      ttlSec: -1,
      valid: false,
    },
  ];
  for (const c of tokenCases) {
    const ctx = { dataDir: path.join(tmpRoot, 'tokens'), panelSecret: c.panelSecret };
    configureSecurity(ctx);
    tokens.push({
      panelSecret: c.panelSecret,
      keyHex: aesKeyFor(c.panelSecret).toString('hex'),
      payload: c.payload,
      ttlSec: c.ttlSec,
      token: signToken(c.payload, c.ttlSec, ctx),
      valid: c.valid,
    });
  }

  const out = { secretDerived, fixedIv, keyFiles, passwordHashes, tokens };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2) + '\n', 'utf8');
  console.log(`Wrote ${outPath}`);
}

try {
  main();
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
