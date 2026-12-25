import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';

import { createApp, type AppHandle } from '../server/app';
import { openDatabase, getSql } from '../server/db';
import { ensureAdminUser, reconcileInitialAdminCredential } from '../server/seed';
import {
  INITIAL_ADMIN_FILE_NAME,
  generateRandomPassword,
  initialAdminCredentialPath,
  readInitialAdminCredential,
  verifyPassword,
  writeInitialAdminCredential,
} from '../server/security';

const savedAdminPw = process.env.ADMIN_PASSWORD;

before(() => {
  delete process.env.ADMIN_PASSWORD;
});

after(() => {
  if (savedAdminPw !== undefined) process.env.ADMIN_PASSWORD = savedAdminPw;
});

function tmpDir(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('generateRandomPassword produces distinct strong passwords', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 50; i++) {
    const pw = generateRandomPassword(20);
    assert.equal(pw.length, 20);
    assert.match(pw, /[A-Z]/);
    assert.match(pw, /[a-z]/);
    assert.match(pw, /[2-9]/);
    assert.doesNotMatch(pw, /[0O1Il]/);
    assert.equal(seen.has(pw), false);
    seen.add(pw);
  }
});

test('ensureAdminUser generates a random initial password only for an empty users table', () => {
  const dir = tmpDir('frp-seed-dyn-');
  try {
    const db: DatabaseSync = openDatabase(path.join(dir, 'frpmesh.db'), dir);
    ensureAdminUser(db, { dataDir: dir });

    const cred = readInitialAdminCredential(dir);
    assert.ok(cred, 'credential file should be written');
    assert.equal(cred.username, 'admin');
    assert.equal(cred.password.length, 20);

    const row = getSql<any>(db, 'SELECT password_hash FROM users WHERE username = ?', 'admin');
    assert.ok(row && verifyPassword(cred.password, row.password_hash), 'generated password must match stored hash');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(initialAdminCredentialPath(dir)).mode & 0o777, 0o600);
    }

    // Second call is a no-op and does not overwrite file.
    ensureAdminUser(db, { dataDir: dir });
    assert.equal(readInitialAdminCredential(dir)?.password, cred.password);
    assert.equal(Number(getSql<any>(db, 'SELECT COUNT(*) AS c FROM users')?.c), 1);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('explicit adminPassword never writes a credential file and stale files are reconciled away', () => {
  const dir = tmpDir('frp-seed-exp-');
  try {
    const db = openDatabase(path.join(dir, 'frpmesh.db'), dir);
    ensureAdminUser(db, { adminPassword: 'ExplicitPass-98765', dataDir: dir });
    assert.equal(fs.existsSync(initialAdminCredentialPath(dir)), false);

    // Forge a credential file with wrong password -> reconcile removes it.
    writeInitialAdminCredential(dir, 'admin', 'Forged-Password-123');
    reconcileInitialAdminCredential(db, dir);
    assert.equal(fs.existsSync(initialAdminCredentialPath(dir)), false);

    // Correct file survives reconcile.
    writeInitialAdminCredential(dir, 'admin', 'ExplicitPass-98765');
    reconcileInitialAdminCredential(db, dir);
    assert.equal(fs.existsSync(initialAdminCredentialPath(dir)), true);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createApp end-to-end: generated password logs in and is cleared on change', async () => {
  const dir = tmpDir('frp-app-dyn-');
  let handle: AppHandle | undefined;
  try {
    handle = createApp({
      dbPath: path.join(dir, 'frpmesh.db'),
      dataDir: dir,
      seedDemo: false,
      startMonitor: false,
    });
    const filePath = path.join(dir, INITIAL_ADMIN_FILE_NAME);
    assert.equal(fs.existsSync(filePath), true);

    const cred = readInitialAdminCredential(dir)!;
    const srv = handle.app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => srv.once('listening', resolve));
    const port = (srv.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}/api/v1`;

    const post = (p: string, body: unknown, token?: string) =>
      fetch(`${base}${p}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      });

    const login1 = await post('/auth/login', { username: cred.username, password: cred.password });
    assert.equal(login1.status, 200, await login1.clone().text());
    const data1 = await login1.json() as any;
    const token = data1.token;

    const ch = await post('/auth/password', { currentPassword: cred.password, newPassword: 'BrandNewSecret456' }, token);
    assert.equal(ch.status, 200, await ch.clone().text());
    assert.equal(fs.existsSync(filePath), false, 'credential file must be deleted after password change');

    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await handle.close();
    handle = undefined;

    // Reopen on same DB: must not recreate the credential file, and new password works.
    handle = createApp({
      dbPath: path.join(dir, 'frpmesh.db'),
      dataDir: dir,
      seedDemo: false,
      startMonitor: false,
    });
    assert.equal(fs.existsSync(filePath), false);
    const srv2 = handle.app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => srv2.once('listening', resolve));
    const port2 = (srv2.address() as AddressInfo).port;
    const login2 = await fetch(`http://127.0.0.1:${port2}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: cred.username, password: 'BrandNewSecret456' }),
    });
    assert.equal(login2.status, 200);
    await new Promise<void>((resolve) => srv2.close(() => resolve()));
  } finally {
    try { if (handle) await handle.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
