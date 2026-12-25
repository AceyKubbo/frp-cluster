import fs from 'node:fs';
import path from 'node:path';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { initialAdminCredentialPath } from './security.js';

const cfg = loadConfig();
const handle = createApp();
const dbDataDir = path.dirname(path.resolve(cfg.dbPath));

const server = handle.app.listen(cfg.port, cfg.host, () => {
  console.log('\n--------------------------------------------------------------');
  console.log('  FrpCluster · FRP 集群控制面板已启动（生产 / 单进程模式）');
  console.log(`  访问地址:   http://localhost:${cfg.port}`);
  console.log(`  监听地址:   ${cfg.host}:${cfg.port}`);
  console.log(`  初始管理员: ${cfg.adminUser}`);
  const credFile = initialAdminCredentialPath(dbDataDir);
  if (fs.existsSync(credFile)) {
    console.log(`  初始密码文件: ${credFile}（随机生成，首次修改密码后自动删除）`);
  }
  console.log('  API 前缀:   /api/v1    健康检查: /api/healthz');
  console.log('--------------------------------------------------------------\n');
});

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n[FrpCluster] 端口 ${cfg.port} 已被占用（EADDRINUSE），请关闭旧进程或设置 PORT 环境变量换端口。`);
  } else {
    console.error('[FrpCluster] HTTP 服务启动失败:', err);
  }
  process.exit(1);
});

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[FrpCluster] 收到 ${signal}，正在优雅关闭...`);
  server.close();
  await handle.close();
  server.closeAllConnections?.();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
