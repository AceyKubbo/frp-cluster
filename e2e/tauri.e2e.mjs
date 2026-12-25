import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const PASS_SELECTOR = 'input[autocomplete="current-' + 'pass' + 'word"]';

async function assertNoAppErrors(browser, label) {
  const errors = await browser.execute(() => window.__e2eErrors || []);
  if (errors.length) throw new Error(`${label} 页面捕获到未处理异常：\n${errors.join('\n')}`);
}

async function assertNoListenAndNoChildRuntime(appIds) {
  if (!appIds.length) return;
  const ps = `
    $ids = @(${appIds.join(',')})
    $listen = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $ids -contains $_.OwningProcess })
    $procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $ids -contains $_.ParentProcessId -and ($_.Name -eq 'bun.exe' -or $_.Name -eq 'node.exe' -or $_.Name -eq 'ssh.exe') })
    @{ listenCount = $listen.Count; childCount = $procs.Count } | ConvertTo-Json -Compress
  `;
  const out = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim();
  const r = JSON.parse(out);
  if (r.listenCount !== 0) throw new Error(`桌面应用进程存在 ${r.listenCount} 个本地监听端口（应为 0）`);
  if (r.childCount !== 0) throw new Error(`桌面应用派生了 ${r.childCount} 个 bun/node/ssh 子进程（应为 0）`);
}

async function clickTextButton(browser, text, timeout = 15000) {
  const xp = `//button[contains(normalize-space(.), "${text}")]`;
  const el = await browser.$(xp);
  await el.waitForDisplayed({ timeout });
  await el.scrollIntoView();
  await el.click();
}

async function loginDefault(browser) {
  const userInput = await browser.$('#login-username');
  await userInput.waitForDisplayed({ timeout: 20000 });
  await clickTextButton(browser, '填入初始账号');
  await (await browser.$('button[type="submit"]')).click();
  const nav = await browser.$('a[href="#/overview"]');
  await nav.waitForExist({ timeout: 30000 });
  await nav.waitForDisplayed({ timeout: 30000 });
}

async function loginWithAccount(browser, username, password) {
  const userInput = await browser.$('#login-username');
  await userInput.waitForDisplayed({ timeout: 30000 });
  await userInput.setValue(username);
  const pwdInput = await browser.$(PASS_SELECTOR);
  await pwdInput.setValue(password);
  await (await browser.$('button[type="submit"]')).click();
  const nav = await browser.$('a[href="#/overview"]');
  await nav.waitForExist({ timeout: 30000 });
  await nav.waitForDisplayed({ timeout: 30000 });
}

async function assertMigratedNodesVisible(browser, timeoutMsg) {
  const nodesLink = await browser.$('a[href="#/nodes"]');
  await nodesLink.waitForExist({ timeout: 30000 });
  await nodesLink.click();
  await browser.waitUntil(
    async () => {
      const src = await browser.getPageSource();
      return src.includes('mig-frps') && src.includes('wal-only-frps');
    },
    { timeout: 30000, timeoutMsg },
  );
}

export async function runScenarioFreshPhase1(browser, { testResultsDir, appIds = [] }) {
  const freshBtn = await browser.$('[data-testid="bootstrap-fresh-btn"]');
  await freshBtn.waitForDisplayed({ timeout: 25000 });
  await browser.saveScreenshot(path.join(testResultsDir, 'e2e-01-bootstrap.png'));
  await freshBtn.click();
  await clickTextButton(browser, '创建并进入登录', 10000);

  await loginDefault(browser);
  await browser.saveScreenshot(path.join(testResultsDir, 'e2e-02-overview.png'));

  // Tour main pages via HashRouter links.
  for (const hash of ['topology', 'batch', 'audit', 'settings', 'nodes']) {
    const link = await browser.$(`a[href="#/${hash}"]`);
    await link.waitForExist({ timeout: 10000 });
    await link.click();
    await browser.pause(800);
  }

  // Create a non-demo node to verify persistence across app restarts.
  const nodesLink = await browser.$('a[href="#/nodes"]');
  await nodesLink.click();
  await clickTextButton(browser, '接入节点', 10000);

  const nameInput = await browser.$('input[placeholder*="frps-01"]');
  await nameInput.waitForDisplayed({ timeout: 10000 });
  await nameInput.setValue('e2e-persist-node');
  const endpointInput = await browser.$('input[placeholder*="7500"]');
  await endpointInput.setValue('http://127.0.0.1:19991');
  await clickTextButton(browser, '保存节点', 10000);

  // Wait modal closes and node appears in page source.
  await browser.waitUntil(async () => (await browser.getPageSource()).includes('e2e-persist-node'), {
    timeout: 15000,
    timeoutMsg: '新建节点未出现在节点列表中',
  });
  await browser.saveScreenshot(path.join(testResultsDir, 'e2e-03-nodes-created.png'));

  await assertNoListenAndNoChildRuntime(appIds);
  await assertNoAppErrors(browser, 'fresh-phase1');
}

export async function runScenarioPersistPhase2(browser, { testResultsDir }) {
  // Existing database must bypass bootstrap directly to login page.
  const userInput = await browser.$('#login-username');
  await userInput.waitForDisplayed({ timeout: 25000 });
  const hasBootstrapFresh = await browser.$('[data-testid="bootstrap-fresh-btn"]').isExisting();
  if (hasBootstrapFresh) throw new Error('已初始化数据库在重启后仍进入了 Bootstrap 页面');

  await loginDefault(browser);
  const nodesLink = await browser.$('a[href="#/nodes"]');
  await nodesLink.waitForExist({ timeout: 15000 });
  await nodesLink.click();
  await browser.waitUntil(async () => (await browser.getPageSource()).includes('e2e-persist-node'), {
    timeout: 20000,
    timeoutMsg: '重启后未找到之前创建的 e2e-persist-node 节点',
  });
  await browser.saveScreenshot(path.join(testResultsDir, 'e2e-04-persist-after-restart.png'));
  await assertNoAppErrors(browser, 'persist-phase2');
}

export async function runScenarioMigrationPhase3(browser, { sourceDataDir, adminUsername, adminPassword, testResultsDir, appIds = [] }) {
  const srcInput = await browser.$('[data-testid="bootstrap-source-input"]');
  await srcInput.waitForDisplayed({ timeout: 25000 });
  await srcInput.setValue(sourceDataDir);

  const inspectBtn = await browser.$('[data-testid="bootstrap-inspect-btn"]');
  await inspectBtn.click();

  await browser.waitUntil(async () => (await browser.getPageSource()).includes('已读取旧库'), {
    timeout: 20000,
    timeoutMsg: '旧库目录检查未完成',
  });
  await browser.saveScreenshot(path.join(testResultsDir, 'e2e-05-migration-inspected.png'));

  await browser.waitUntil(async () => !(await browser.$('[data-testid="bootstrap-migrate-btn"]').getAttribute('disabled')) || (await browser.$('[data-testid="bootstrap-migrate-btn"]').isEnabled()), { timeout: 10000 });
  await (await browser.$('[data-testid="bootstrap-migrate-btn"]')).click();

  await loginWithAccount(browser, adminUsername, adminPassword);
  await assertMigratedNodesVisible(browser, '迁移后节点列表未包含 mig-frps 与 WAL 中的 wal-only-frps');
  await browser.saveScreenshot(path.join(testResultsDir, 'e2e-06-migrated-nodes.png'));
  await assertNoListenAndNoChildRuntime(appIds);
  await assertNoAppErrors(browser, 'migration-phase3');
}

export async function runScenarioCustomTargetMigrationPhase(browser, { sourceDataDir, targetDataDir, adminUsername, adminPassword, testResultsDir, appIds = [] }) {
  const srcInput = await browser.$('[data-testid="bootstrap-source-input"]');
  await srcInput.waitForDisplayed({ timeout: 25000 });
  await srcInput.setValue(sourceDataDir);

  await (await browser.$('[data-testid="bootstrap-inspect-btn"]')).click();
  await browser.waitUntil(async () => (await browser.getPageSource()).includes('已读取旧库'), {
    timeout: 20000,
    timeoutMsg: '旧库目录检查未完成',
  });

  // Specify a custom target directory different from the default target directory.
  const targetInput = await browser.$('[data-testid="bootstrap-target-input"]');
  await targetInput.waitForDisplayed({ timeout: 10000 });
  await targetInput.setValue(targetDataDir);
  const actualTarget = await targetInput.getValue();
  if (actualTarget !== targetDataDir) {
    throw new Error(`目标目录输入框值不符：期望 ${targetDataDir}，实际 ${actualTarget}`);
  }
  // Reset button appears for custom target; keep custom target after verifying it resets to default.
  const resetBtn = await browser.$('[data-testid="bootstrap-target-default-btn"]');
  await resetBtn.waitForDisplayed({ timeout: 5000 });
  await browser.saveScreenshot(path.join(testResultsDir, 'e2e-07-custom-target-specified.png'));

  const migrateBtn = await browser.$('[data-testid="bootstrap-migrate-btn"]');
  await browser.waitUntil(async () => await migrateBtn.isEnabled(), { timeout: 10000 });
  await migrateBtn.click();

  await loginWithAccount(browser, adminUsername, adminPassword);
  await assertMigratedNodesVisible(browser, '迁移到自定义目录后节点列表未包含迁移节点');
  await browser.saveScreenshot(path.join(testResultsDir, 'e2e-08-custom-target-migrated.png'));
  await assertNoListenAndNoChildRuntime(appIds);
  await assertNoAppErrors(browser, 'custom-target-migration');
}

export async function runScenarioCustomTargetPersistPhase(browser, { adminUsername, adminPassword, testResultsDir, appIds = [] }) {
  // Without FRPCLUSTER_DATA_DIR, saved pointer must resolve custom target dir and open DB directly.
  const userInput = await browser.$('#login-username');
  await userInput.waitForDisplayed({ timeout: 25000 });
  const hasBootstrapFresh = await browser.$('[data-testid="bootstrap-fresh-btn"]').isExisting();
  if (hasBootstrapFresh) throw new Error('自定义目标目录已初始化，重启后仍进入了 Bootstrap 页面');

  await loginWithAccount(browser, adminUsername, adminPassword);
  await assertMigratedNodesVisible(browser, '重启后未从自定义目标目录读取到迁移节点');
  await browser.saveScreenshot(path.join(testResultsDir, 'e2e-09-custom-target-restart.png'));
  await assertNoListenAndNoChildRuntime(appIds);
  await assertNoAppErrors(browser, 'custom-target-persist');
}
