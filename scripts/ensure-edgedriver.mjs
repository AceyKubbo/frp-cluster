#!/usr/bin/env node
/**
 * Ensures a msedgedriver.exe matching the installed WebView2 runtime exists under
 * test-tools/edgedriver/<version>/msedgedriver.exe. Prints the absolute path on stdout.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const ROOT = path.resolve(process.cwd());

function getWebView2Version() {
  const ps = `
    $keys = @(
      'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
      'HKLM:\\SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
      'HKCU:\\SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    )
    foreach ($k in $keys) {
      $p = Get-ItemProperty $k -ErrorAction SilentlyContinue
      if ($p -and $p.pv) { Write-Output $p.pv; exit 0 }
    }
    $edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
    if (Test-Path $edge) { Write-Output (Get-Item $edge).VersionInfo.ProductVersion; exit 0 }
    exit 1
  `;
  const out = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim();
  if (!out) throw new Error('无法检测本机 WebView2 版本');
  return out.split(/\r?\n/)[0].trim();
}

function isWorking(exe, expectedVersion) {
  if (!fs.existsSync(exe)) return false;
  const r = spawnSync(exe, ['--version'], { encoding: 'utf8' });
  return r.status === 0 && (!expectedVersion || String(r.stdout).includes(expectedVersion));
}

async function downloadJsonOrText(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

async function main() {
  const wvVersion = getWebView2Version();
  const rootDir = path.join(ROOT, 'test-tools', 'edgedriver');
  fs.mkdirSync(rootDir, { recursive: true });

  let versionToUse = wvVersion;
  let targetExe = path.join(rootDir, versionToUse, 'msedgedriver.exe');
  if (isWorking(targetExe, versionToUse)) {
    console.log(targetExe);
    return;
  }

  let zipUrl = `https://msedgedriver.microsoft.com/${versionToUse}/edgedriver_win64.zip`;
  let probe = await fetch(zipUrl, { method: 'HEAD', redirect: 'follow' }).catch(() => null);
  if (!probe || !probe.ok) {
    // Try closest release channel build for the same major.minor.patch prefix or major version.
    const prefix = versionToUse.split('.').slice(0, 3).join('.');
    const latestText = await downloadJsonOrText(`https://msedgedriver.microsoft.com/LATEST_RELEASE_${prefix.split('.')[0]}_WINDOWS`).catch(() => '');
    const candidates = latestText.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const samePatchPrefix = candidates.find((v) => v.startsWith(prefix + '.')) || candidates[0];
    if (!samePatchPrefix) throw new Error(`找不到与 WebView2 ${wvVersion} 兼容的 EdgeDriver`);
    console.error(`[edgedriver] 精确版本 ${versionToUse} 不可用，回退使用同主版本驱动 ${samePatchPrefix}（WebView2 ${wvVersion}）`);
    versionToUse = samePatchPrefix;
    targetExe = path.join(rootDir, versionToUse, 'msedgedriver.exe');
    zipUrl = `https://msedgedriver.microsoft.com/${versionToUse}/edgedriver_win64.zip`;
    if (isWorking(targetExe, versionToUse)) {
      console.log(targetExe);
      return;
    }
  }

  console.error(`[edgedriver] 下载 ${zipUrl}（WebView2 ${wvVersion}）...`);
  const zipPath = path.join(rootDir, `edgedriver-${versionToUse}.zip`);
  const extractDir = path.join(rootDir, `extract-${versionToUse}`);
  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.mkdirSync(extractDir, { recursive: true });

  const res = await fetch(zipUrl, { redirect: 'follow' });
  if (!res.ok) throw new Error(`下载 EdgeDriver 失败：HTTP ${res.status}`);
  fs.writeFileSync(zipPath, Buffer.from(await res.arrayBuffer()));

  execFileSync(
    'powershell',
    ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`],
    { stdio: 'inherit' },
  );

  const findDriver = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const nested = findDriver(p);
        if (nested) return nested;
      } else if (entry.name.toLowerCase() === 'msedgedriver.exe') {
        return p;
      }
    }
    return null;
  };
  const found = findDriver(extractDir);
  if (!found) throw new Error('下载包中未找到 msedgedriver.exe');

  fs.mkdirSync(path.dirname(targetExe), { recursive: true });
  fs.copyFileSync(found, targetExe);
  fs.rmSync(zipPath, { force: true });
  fs.rmSync(extractDir, { recursive: true, force: true });

  if (!isWorking(targetExe, versionToUse)) {
    const r = spawnSync(targetExe, ['--version'], { encoding: 'utf8' });
    throw new Error(`msedgedriver 校验失败：${r.stderr || r.stdout || r.error}`);
  }
  console.error(`[edgedriver] 就绪：${targetExe}`);
  console.log(targetExe);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  main().catch((e) => {
    console.error(e.message || e);
    process.exit(1);
  });
}

export { getWebView2Version };
