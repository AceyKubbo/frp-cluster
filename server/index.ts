import { createApp } from './app.js';
import { loadConfig } from './config.js';

const cfg = loadConfig();
const handle = createApp();

const server = handle.app.listen(cfg.port, cfg.host, () => {
  console.log('\n  ┌──────────────────────────────────────────────────────────┐');
  console.log('  │      FrpMesh · 隧网集群控制面（生产 / 单进程模式）已启动   │');
  console.log(`  │      访问地址: http://localhost:${String(cfg.port).padEnd(5, ' ')}`.padEnd(60, ' ') + '│');
  console.log(`  │      监听地址: ${cfg.host}:${cfg.port}`.padEnd(60, ' ') + '│');
  console.log(`  │      初始管理员: ${cfg.adminUser}`.padEnd(60, ' ') + '│');
  console.log('  │      API 前缀: /api/v1     健康检查: /api/healthz         │');
  console.log('  └──────────────────────────────────────────────────────────┘\n');
});

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n[FrpMesh] 端口 ${cfg.port} 已被占用（EADDRINUSE），请关闭旧进程或设置 PORT 环境变量换端口。`);
  } else {
    console.error('[FrpMesh] HTTP 服务启动失败:', err);
  }
  process.exit(1);
});

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[FrpMesh] 收到 ${signal}，正在优雅关闭...`);
  server.close();
  await handle.close();
  server.closeAllConnections?.();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
