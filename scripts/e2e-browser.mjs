/**
 * 浏览器端到端验收（使用系统 Chrome / Edge + playwright-core，无需下载浏览器）
 * 用法：先启动服务（bun run dev 或 bun run start），然后执行：
 *   bun run test:e2e            # 默认打 http://127.0.0.1:18765
 *   BASE_URL=http://127.0.0.1:18766 bun run test:e2e
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const BASE = (process.env.BASE_URL || 'http://127.0.0.1:18765').replace(/\/$/, '');
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
function readInitialPasswordFile() {
  const dataDir = path.resolve(process.env.DATA_DIR || './data');
  try {
    const raw = fs.readFileSync(path.join(dataDir, 'initial-admin-password.txt'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (t.startsWith('password=')) return t.slice('password='.length).trim();
    }
  } catch {
    // 文件不存在时返回空
  }
  return '';
}
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || readInitialPasswordFile();
if (!ADMIN_PASSWORD) {
  console.error('未找到管理员密码：请设置 ADMIN_PASSWORD 环境变量，或确认 DATA_DIR/initial-admin-password.txt 存在且未被删除（初始密码修改后需显式传入当前密码）。');
  process.exit(2);
}
const outDir = path.resolve(process.cwd(), 'test-results');
fs.mkdirSync(outDir, { recursive: true });

const browserCandidates = [
  process.env.BROWSER_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);
const executablePath = browserCandidates.find((p) => fs.existsSync(p));
if (!executablePath) {
  console.error('未找到系统 Chrome / Edge 可执行文件，请设置 BROWSER_PATH 环境变量。');
  process.exit(1);
}

const results = [];
function pass(name, detail = '') {
  results.push(name);
  console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`);
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

let browser;
const pageErrors = [];
const api5xx = [];
const consoleErrors = [];
const screenshots = [];

async function shot(page, name) {
  const file = path.join(outDir, name);
  await page.screenshot({ path: file, fullPage: false });
  screenshots.push(file);
}

async function main() {
  console.log(`浏览器端到端测试 -> ${BASE}`);
  browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', acceptDownloads: true });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);

  page.on('pageerror', (err) => pageErrors.push(String(err?.message || err)));
  page.on('response', (res) => {
    if (res.url().startsWith(BASE) && res.url().includes('/api/') && res.status() >= 500) {
      api5xx.push(`${res.status()} ${res.url()}`);
    }
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const t = msg.text();
      // 外部字体 CDN 不可达不算应用错误，仅记录
      if (!t.includes('fonts.googleapis.com') && !t.includes('fonts.gstatic.com') && !t.includes('ERR_INTERNET_DISCONNECTED')) {
        consoleErrors.push(t);
      }
    }
  });

  // 1. 登录页
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('.login-card', { timeout: 15000 });
  pass('登录页渲染');
  await shot(page, '01-login.png');

  await page.fill('#login-username', ADMIN_USER);
  await page.fill('#login-password', ADMIN_PASSWORD);
  await page.click('.login-submit-btn');
  await page.waitForSelector('.sidebar', { timeout: 15000 });
  await page.waitForSelector('.kpi-card', { timeout: 15000 });
  await page.waitForTimeout(1800);
  const kpiCount = await page.locator('.kpi-card').count();
  assert(kpiCount >= 4, `总览 KPI 卡片数量异常: ${kpiCount}`);
  pass('登录成功并加载总览 KPI 与图表', `KPI ${kpiCount} 张`);
  await shot(page, '02-overview.png');

  // 2. 网络拓扑
  await page.click('.nav-item:has-text("网络拓扑")');
  await page.waitForSelector('.react-flow__node-frps', { timeout: 20000 });
  await page.waitForTimeout(1600);
  const nodeCount = await page.locator('.react-flow__node').count();
  assert(nodeCount > 10, `拓扑渲染节点过少: ${nodeCount}`);
  const inViewInfo = await page.evaluate(() => {
    const stage = document.querySelector('.react-flow')?.getBoundingClientRect();
    if (!stage) return { ratio: 0 };
    const els = [...document.querySelectorAll('.react-flow__node:not([data-id^="lane-"])')];
    const inside = els.filter((el) => {
      const r = el.getBoundingClientRect();
      const cx = r.x + r.width / 2;
      const cy = r.y + r.height / 2;
      return cx >= stage.x && cx <= stage.right && cy >= stage.y && cy <= stage.bottom;
    }).length;
    return { ratio: inside / Math.max(1, els.length) };
  });
  assert(inViewInfo.ratio > 0.95, `fitView 后仍有节点不在可视区内: ${JSON.stringify(inViewInfo)}`);
  pass('网络拓扑渲染（泳道、连线与自定义节点）', `React Flow 节点 ${nodeCount} 个，${Math.round(inViewInfo.ratio * 100)}% 在视口内`);
  await shot(page, '03-topology.png');

  // 点击一个 frpc 节点打开 Inspector
  await page.locator('.react-flow__node-frpc').first().click();
  await page.waitForTimeout(900);
  await shot(page, '04-topology-inspector.png');
  pass('拓扑节点点击与 Inspector 打开');

  // 3. 节点列表与详情抽屉
  await page.click('.nav-item:has-text("节点管理")');
  await page.waitForSelector('.nodes-table tbody tr', { timeout: 15000 });
  await page.waitForTimeout(1000);
  const rowCount = await page.locator('.nodes-table tbody tr').count();
  assert(rowCount >= 10, `节点列表行数异常: ${rowCount}`);
  pass('节点列表渲染', `${rowCount} 行`);
  await shot(page, '05-nodes.png');

  await page.locator('.nodes-table tbody tr .node-name-cell').first().click();
  await page.waitForSelector('.drawer-panel', { timeout: 15000 });
  await page.waitForTimeout(1600);
  const proxyTab = page.locator('.drawer-panel .tab-btn:has-text("代理")').first();
  if (await proxyTab.count()) {
    await proxyTab.click();
    await page.waitForTimeout(1000);
  }
  await shot(page, '06-node-detail.png');
  pass('节点详情抽屉与代理隧道页签');

  // 关闭抽屉
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  if (await page.locator('.drawer-panel').count()) {
    const closeBtn = page.locator('.drawer-panel .drawer-header .btn-icon').last();
    if (await closeBtn.count()) await closeBtn.click();
    await page.waitForTimeout(300);
  }

  // 勾选节点出现批量浮动条
  const checkboxes = page.locator('.nodes-table tbody input[type="checkbox"]');
  if ((await checkboxes.count()) >= 2) {
    await checkboxes.nth(0).check();
    await checkboxes.nth(1).check();
    await page.waitForSelector('.floating-batch-dock', { timeout: 5000 });
    pass('多选节点唤起批量操作浮动条');
  }

  // 4. 批量编排与预检
  await page.click('.nav-item:has-text("批量作业")');
  await page.waitForSelector('.batch-launcher', { timeout: 15000 });
  await page.locator('.catalog-item:has-text("Store")').first().click();
  await page.waitForTimeout(300);
  // 选择 3 个 frpc + 1 个 frps，验证混合目标预检：frpc 可执行、frps 因类型不符被跳过
  const selCounts = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.target-node-row')];
    const boxes = rows.map(r => r.querySelector('input[type="checkbox"]')).filter(Boolean);
    for (const b of boxes) { if (b.checked) b.click(); }
    const isKind = (r, k) => {
      const badges = [...r.querySelectorAll('.badge')].map(b => b.textContent.trim().toLowerCase());
      return badges.includes(k);
    };
    const frpcs = rows.filter(r => isKind(r, 'frpc')).slice(0, 3);
    const frpss = rows.filter(r => isKind(r, 'frps')).slice(0, 1);
    for (const r of [...frpcs, ...frpss]) {
      const b = r.querySelector('input[type="checkbox"]');
      if (b && !b.checked) b.click();
    }
    return { frpc: frpcs.length, frps: frpss.length };
  });
  assert(selCounts.frpc === 3 && selCounts.frps === 1, `目标选择异常: ${JSON.stringify(selCounts)}`);
  const preBtn = page.locator('button:has-text("运行预检"), button:has-text("预检")').last();
  await preBtn.click();
  await page.waitForSelector('.preflight-box', { timeout: 20000 });
  await page.waitForTimeout(600);
  const pfText = await page.locator('.preflight-box').innerText();
  const pfEligible = Number((pfText.match(/可执行\s*(\d+)/) || [])[1] || 0);
  const pfSkipped = Number((pfText.match(/跳过\s*(\d+)/) || [])[1] || 0);
  assert(pfEligible >= 1 && pfSkipped >= 1 && pfEligible + pfSkipped === 4, `预检应同时有 frpc 可执行与非 Store/frps 跳过目标: ${pfText.slice(0, 200)}`);
  pass('批量参数填写与能力预检 UI', pfText.replace(/\s+/g, ' ').slice(0, 60));
  await shot(page, '07-batch-preflight.png');

  // 通过页面会话快速创建一个 Dry-run 任务并检查历史详情抽屉
  const jobId = await page.evaluate(async () => {
    const nodesRes = await fetch('/api/v1/nodes', { credentials: 'include' });
    const nodes = await nodesRes.json();
    const ids = nodes.slice(0, 3).map((n) => n.id);
    const r = await fetch('/api/v1/batch/jobs', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      body: JSON.stringify({ name: 'E2E界面验收预演任务', action: 'node.check', targetIds: ids, options: { dryRun: true, concurrency: 3 } }),
    });
    const data = await r.json();
    return data.job?.id || '';
  });
  assert(jobId, '创建 Dry-run 测试任务失败');
  for (let i = 0; i < 40; i++) {
    const st = await page.evaluate(async (id) => {
      const r = await fetch(`/api/v1/batch/jobs/${id}`, { credentials: 'include' });
      const d = await r.json();
      return d.job?.status;
    }, jobId);
    if (!['queued', 'running'].includes(st)) break;
    await page.waitForTimeout(200);
  }

  await page.goto(`${BASE}/batch?tab=jobs`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(800);
  await shot(page, '08-batch-jobs.png');
  pass('批量作业记录列表渲染');

  // 5. 审计日志
  await page.click('.nav-item:has-text("审计日志")');
  await page.waitForSelector('.audit-table tbody tr', { timeout: 15000 });
  await page.waitForTimeout(500);
  const auditRows = await page.locator('.audit-table tbody tr').count();
  assert(auditRows > 0, '审计日志表格为空');
  pass('审计日志表格渲染', `${auditRows} 行`);
  await shot(page, '09-audit.png');

  // 系统设置页（检查卡片内边距、表单与用户管理渲染）
  await page.click('.nav-item:has-text("系统设置")');
  await page.waitForSelector('.settings-grid .card-body', { timeout: 15000 });
  await page.waitForTimeout(700);
  await shot(page, '09b-settings.png');
  pass('系统设置页渲染（卡片内容包裹与内边距）');

  // 6. 浅色主题检查（总览与拓扑）
  await page.evaluate(() => {
    localStorage.setItem('frpcluster-theme', 'light');
    document.documentElement.dataset.theme = 'light';
  });
  await page.goto(`${BASE}/overview`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);
  await shot(page, '10-overview-light.png');
  pass('浅色主题切换渲染');
}

let exitCode = 0;
try {
  await main();
  if (pageErrors.length > 0) {
    exitCode = 1;
    console.error('页面运行时异常 (pageerror):', pageErrors);
  }
  if (api5xx.length > 0) {
    exitCode = 1;
    console.error('后端 API 5xx 响应:', api5xx);
  }
  if (consoleErrors.length > 0) {
    console.log('浏览器 console.error 记录（供排查）:', consoleErrors.slice(0, 10));
  }
  console.log(`\n截图已保存到 ${outDir}（共 ${screenshots.length} 张）`);
  console.log(`E2E 结果: ${results.length} 项通过，pageErrors=${pageErrors.length}，api5xx=${api5xx.length}`);
  if (exitCode !== 0) process.exitCode = 1;
} catch (err) {
  exitCode = 1;
  console.error('\n浏览器测试失败:', err);
  console.error('已收集 pageErrors:', pageErrors);
  console.error('已收集 api5xx:', api5xx);
  console.error('已收集 consoleErrors:', consoleErrors.slice(0, 15));
  process.exitCode = 1;
} finally {
  try { await browser?.close(); } catch {}
}
