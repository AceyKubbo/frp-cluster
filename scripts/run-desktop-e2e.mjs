#!/usr/bin/env node
/**
 * Runs real WebView2 end-to-end tests against a built FrpCluster desktop binary using
 * tauri-driver + msedgedriver + WebdriverIO.
 *
 * Prereq: `cargo build -p frpcluster-desktop` (or `--release`) and `bun run build:client`
 * Usage: `bun scripts/run-desktop-e2e.mjs [--release] [--exe <path>]`
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { remote } from 'webdriverio';
import {
  runScenarioFreshPhase1,
  runScenarioPersistPhase2,
  runScenarioMigrationPhase3,
  runScenarioCustomTargetMigrationPhase,
  runScenarioCustomTargetPersistPhase,
} from '../e2e/tauri.e2e.mjs';

const ROOT = path.resolve(process.cwd());
const args = process.argv.slice(2);
const release = args.includes('--release');

function findBinary() {
  const idx = args.indexOf('--exe');
  if (idx >= 0 && args[idx + 1]) return path.resolve(args[idx + 1]);
  const profile = release ? 'release' : 'debug';
  let cargoTarget = path.join(ROOT, 'target');
  try {
    const meta = JSON.parse(execFileSync('cargo', ['metadata', '--format-version', '1', '--no-deps'], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 }));
    if (meta.target_directory) cargoTarget = meta.target_directory;
  } catch {
    // fallback to root target/
  }
  const candidates = [
    path.join(cargoTarget, profile, 'frpcluster.exe'),
    path.join(ROOT, 'src-tauri', 'target', profile, 'frpcluster.exe'),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error(`找不到桌面可执行文件，请先构建（候选：${candidates.join(', ')}）`);
  return found;
}

function ensureEdgeDriverPath() {
  const out = execFileSync('bun', [path.join(ROOT, 'scripts', 'ensure-edgedriver.mjs')], {
    encoding: 'utf8',
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const lines = out.trim().split(/\r?\n/).filter(Boolean);
  const exe = lines[lines.length - 1];
  if (!exe || !fs.existsSync(exe)) throw new Error('未获取到有效的 msedgedriver.exe 路径');
  return exe;
}

function tauriDriverBin() {
  const installed = path.join(os.homedir(), '.cargo', 'bin', 'tauri-driver.exe');
  return fs.existsSync(installed) ? installed : 'tauri-driver';
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

async function waitHttpOk(url, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch {
      // not ready
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`等待服务就绪超时：${url}`);
}

function psJson(script) {
  const out = execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim();
  if (!out) return null;
  try {
    return JSON.parse(out);
  } catch {
    return out;
  }
}

function appPids() {
  const res = psJson(`@(Get-CimInstance Win32_Process -Filter "Name='frpcluster.exe'" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty ProcessId) | ConvertTo-Json -Compress`);
  if (!res) return [];
  return Array.isArray(res) ? res.map(Number) : [Number(res)];
}

function closeAppGracefully(pids, timeoutMs = 8000) {
  if (!pids.length) return;
  const list = pids.join(',');
  spawnSync('powershell', ['-NoProfile', '-Command', `Get-Process -Id ${list} -ErrorAction SilentlyContinue | ForEach-Object { [void]$_.CloseMainWindow() }`], { stdio: 'ignore' });
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const remaining = appPids().filter((p) => pids.includes(p));
    if (!remaining.length) return;
    spawnSync('powershell', ['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 200'], { stdio: 'ignore' });
  }
  for (const pid of pids) {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  }
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function dirHashes(dir) {
  const map = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isFile()) map[name] = sha256(p);
  }
  return map;
}

async function runPhase({ name, dataDir, defaultDataDir, exePath, edgeDriverPath, baseline, testResultsDir }) {
  const port = await freePort();
  const nativePort = await freePort();
  const logsDir = path.join(testResultsDir, 'e2e-logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const logStream = fs.createWriteStream(path.join(logsDir, `${name}-tauri-driver.log`), { flags: 'w' });

  const env = {
    ...process.env,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--disable-features=msEdgeShoppingSidebar,msWebOOUI,msPdfOOUI',
  };
  delete env.FRPCLUSTER_DATA_DIR;
  delete env.FRPCLUSTER_DEFAULT_DATA_DIR;
  if (dataDir) env.FRPCLUSTER_DATA_DIR = dataDir;
  if (defaultDataDir) env.FRPCLUSTER_DEFAULT_DATA_DIR = defaultDataDir;

  const drv = spawn(tauriDriverBin(), ['--port', String(port), '--native-port', String(nativePort), '--native-driver', edgeDriverPath], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  drv.stdout.pipe(logStream);
  drv.stderr.pipe(logStream);

  let browser;
  let appIds = [];
  try {
    await waitHttpOk(`http://127.0.0.1:${port}/status`, 30000);
    browser = await remote({
      hostname: '127.0.0.1',
      port,
      path: '/',
      protocol: 'http',
      logLevel: 'warn',
      connectionRetryTimeout: 60000,
      connectionRetryCount: 2,
      capabilities: {
        browserName: 'tauri',
        'tauri:options': { application: exePath },
      },
    });
    await browser.setTimeout({ implicit: 0, pageLoad: 30000, script: 60000 });

    // Collect new frpcluster PIDs spawned by tauri-driver.
    await new Promise((r) => setTimeout(r, 500));
    appIds = appPids().filter((p) => !baseline.includes(p));

    await browser.execute(() => {
      window.__e2eErrors = [];
      window.addEventListener('error', (e) => window.__e2eErrors.push(String(e.message || e.error)));
      window.addEventListener('unhandledrejection', (e) => {
        const r = e.reason;
        window.__e2eErrors.push(String((r && r.message) || r));
      });
    });

    let cleaned = false;
    return { browser, appIds, cleanup: async () => {
      if (cleaned) return;
      cleaned = true;
      if (browser) {
        try {
          await Promise.race([browser.deleteSession(), new Promise((r) => setTimeout(r, 8000))]);
        } catch {
          // ignore session close errors
        }
      }
      closeAppGracefully(appIds);
      try { drv.kill(); } catch {}
      spawnSync('taskkill', ['/PID', String(drv.pid), '/T', '/F'], { stdio: 'ignore' });
      logStream.end();
    } };
  } catch (e) {
    if (browser) {
      try { await browser.deleteSession(); } catch {}
    }
    closeAppGracefully(appPids().filter((p) => !baseline.includes(p)));
    try { drv.kill(); } catch {}
    spawnSync('taskkill', ['/PID', String(drv.pid), '/T', '/F'], { stdio: 'ignore' });
    logStream.end();
    const logTail = fs.existsSync(path.join(logsDir, `${name}-tauri-driver.log`))
      ? fs.readFileSync(path.join(logsDir, `${name}-tauri-driver.log`), 'utf8').slice(-2000)
      : '';
    throw new Error(`Phase ${name} 启动失败：${e.message || e}\n--- driver log ---\n${logTail}`);
  }
}

async function main() {
  const exePath = findBinary();
  const edgeDriverPath = ensureEdgeDriverPath();
  const testResultsDir = path.join(ROOT, 'test-results');
  fs.mkdirSync(testResultsDir, { recursive: true });

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'frp-e2e-'));
  console.log(`[E2E] 可执行文件: ${exePath}\n[E2E] 隔离临时目录: ${tmpRoot}`);

  const summary = { passed: [], errors: [] };
  try {
    // Scenario 1: fresh init -> login -> CRUD -> pages -> close -> reopen persistence
    const dataDir1 = path.join(tmpRoot, 'fresh-data');
    let baseline = appPids();
    let phase = await runPhase({ name: 'fresh-1', dataDir: dataDir1, exePath, edgeDriverPath, baseline, testResultsDir });
    try {
      await runScenarioFreshPhase1(phase.browser, { dataDir: dataDir1, testResultsDir, appIds: phase.appIds });
      summary.passed.push('Scenario1: 首次引导全新初始化、默认账号登录、节点创建、主要页面渲染');
    } catch (e) {
      summary.errors.push({ name: 'Scenario1', message: e.message || String(e), stack: e.stack });
    } finally {
      await phase.cleanup();
    }

    // Phase 2 must use a new session against SAME dataDir.
    baseline = appPids();
    phase = await runPhase({ name: 'persist-2', dataDir: dataDir1, exePath, edgeDriverPath, baseline, testResultsDir });
    try {
      await runScenarioPersistPhase2(phase.browser, { dataDir: dataDir1, testResultsDir });
      summary.passed.push('Scenario1-重启: 直接打开已有库并保留已建节点');
    } catch (e) {
      summary.errors.push({ name: 'Scenario1-persist', message: e.message || String(e), stack: e.stack });
    } finally {
      await phase.cleanup();
    }

    // Scenario 2: migrate real legacy DB fixture (with uncheckpointed WAL) -> login -> nodes visible -> source untouched
    const legacySource = path.join(tmpRoot, 'legacy-source-data');
    fs.cpSync(path.join(ROOT, 'crates', 'frp-core', 'tests', 'fixtures', 'legacy_dbs', 'key_file_wal'), legacySource, { recursive: true });
    const meta = JSON.parse(fs.readFileSync(path.join(ROOT, 'crates', 'frp-core', 'tests', 'fixtures', 'legacy_dbs', 'meta.json'), 'utf8'));
    const beforeHash = dirHashes(legacySource);

    const dataDir2 = path.join(tmpRoot, 'migrated-data');
    baseline = appPids();
    phase = await runPhase({ name: 'migrate-3', dataDir: dataDir2, exePath, edgeDriverPath, baseline, testResultsDir });
    try {
      await runScenarioMigrationPhase3(phase.browser, {
        appIds: phase.appIds,
        sourceDataDir: legacySource,
        adminUsername: meta.keyFileWal.adminUsername,
        adminPassword: meta.keyFileWal.adminPassword,
        testResultsDir,
      });
      await phase.cleanup();
      const afterHash = dirHashes(legacySource);
      if (JSON.stringify(beforeHash) !== JSON.stringify(afterHash)) {
        throw new Error('迁移后源旧库目录文件发生变化');
      }
      summary.passed.push('Scenario2: 旧库（含 WAL）一键迁移、原账号登录、迁移节点可见、源库零改动');
    } catch (e) {
      summary.errors.push({ name: 'Scenario2', message: e.message || String(e), stack: e.stack });
    } finally {
      // Ensure migrate-3 session is closed even when assertions fail midway.
      await phase.cleanup().catch(() => {});
    }

    // Scenario 3: migrate legacy DB into a custom target directory (no FRPCLUSTER_DATA_DIR override),
    // verify pointer file in default dir, then restart WITHOUT env override and land on migrated DB.
    const legacySourceCustom = path.join(tmpRoot, 'legacy-source-custom-target');
    fs.cpSync(path.join(ROOT, 'crates', 'frp-core', 'tests', 'fixtures', 'legacy_dbs', 'key_file_wal'), legacySourceCustom, { recursive: true });
    const beforeCustomHash = dirHashes(legacySourceCustom);
    const defaultBaseDir = path.join(tmpRoot, 'custom-default-base');
    const customTargetDir = path.join(tmpRoot, '用户指定 数据目录', 'frp-data');

    baseline = appPids();
    phase = await runPhase({ name: 'custom-migrate-4', defaultDataDir: defaultBaseDir, exePath, edgeDriverPath, baseline, testResultsDir });
    let scenario3Migrated = false;
    try {
      await runScenarioCustomTargetMigrationPhase(phase.browser, {
        appIds: phase.appIds,
        sourceDataDir: legacySourceCustom,
        targetDataDir: customTargetDir,
        adminUsername: meta.keyFileWal.adminUsername,
        adminPassword: meta.keyFileWal.adminPassword,
        testResultsDir,
      });
      await phase.cleanup();
      if (!fs.existsSync(path.join(customTargetDir, 'frpmesh.db')) || !fs.existsSync(path.join(customTargetDir, '.panel-key'))) {
        throw new Error('自定义目标目录下未生成 frpmesh.db 或 .panel-key');
      }
      if (fs.existsSync(path.join(defaultBaseDir, 'frpmesh.db'))) {
        throw new Error('默认目录下不应生成数据库（指定了自定义目标目录）');
      }
      const pointerPath = path.join(defaultBaseDir, 'data-dir.json');
      if (!fs.existsSync(pointerPath)) throw new Error('未生成自定义数据目录记忆文件 data-dir.json');
      const pointer = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
      if (path.resolve(pointer.dataDir) !== path.resolve(customTargetDir)) {
        throw new Error(`data-dir.json 记录目录不符：${pointer.dataDir}`);
      }
      if (JSON.stringify(dirHashes(legacySourceCustom)) !== JSON.stringify(beforeCustomHash)) {
        throw new Error('迁移到自定义目录后源旧库目录文件发生变化');
      }
      scenario3Migrated = true;
      summary.passed.push('Scenario3: 旧库迁移到指定自定义目录（默认目录不落库、源库零改动、目录记忆已写入）');
    } catch (e) {
      summary.errors.push({ name: 'Scenario3-migrate', message: e.message || String(e), stack: e.stack });
    } finally {
      if (!scenario3Migrated) await phase.cleanup().catch(() => {});
    }

    if (scenario3Migrated) {
      baseline = appPids();
      phase = await runPhase({ name: 'custom-persist-5', defaultDataDir: defaultBaseDir, exePath, edgeDriverPath, baseline, testResultsDir });
      try {
        await runScenarioCustomTargetPersistPhase(phase.browser, {
          appIds: phase.appIds,
          adminUsername: meta.keyFileWal.adminUsername,
          adminPassword: meta.keyFileWal.adminPassword,
          testResultsDir,
        });
        summary.passed.push('Scenario3-重启: 无 FRPCLUSTER_DATA_DIR 时通过记忆文件自动打开自定义目录数据库');
      } catch (e) {
        summary.errors.push({ name: 'Scenario3-persist', message: e.message || String(e), stack: e.stack });
      } finally {
        await phase.cleanup().catch(() => {});
      }
    }
  } finally {
    // Cleanup leftover test app/driver processes we started (gracefully handled per phase).
    for (const pid of appPids()) {
      // Only kill processes from our temp dirs via command line match to avoid touching user instances.
      const info = spawnSync('powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: 'utf8' });
      if (String(info.stdout || '').includes('frp-e2e-') || String(info.stdout || '').trim().includes(exePath)) {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
      }
    }
  }

  fs.writeFileSync(path.join(testResultsDir, 'desktop-e2e-report.json'), JSON.stringify(summary, null, 2), 'utf8');
  console.log('\n================ 桌面 E2E 汇总 ================');
  for (const p of summary.passed) console.log('  PASS', p);
  for (const e of summary.errors) console.error('  FAIL', e.name, '\n   ', e.message);
  if (summary.errors.length || summary.passed.length < 5) {
    process.exit(1);
  }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  console.log('全部桌面 E2E 场景通过。');
}

main().catch((e) => {
  console.error(e.stack || e);
  process.exit(1);
});
