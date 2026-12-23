/**
 * FrpMesh 一体化开发服务器（Bun 单进程、单端口）
 * - /api 请求（含 SSE /api/v1/events）交给 Express 后端
 * - 其余页面与模块请求交给 Vite middlewareMode（保留 React HMR 热更新）
 *
 * 启动：bun run dev
 * 可选参数：
 *   --no-wait        入口模块尚未生成时立即失败退出（CI 场景）
 *   --timeout <sec>  自动等待入口模块的最长秒数（默认 900 秒）
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer as createViteServer } from 'vite';

const args = process.argv.slice(2);
const noWait = args.includes('--no-wait');
const timeoutFlagIdx = args.indexOf('--timeout');
const maxWaitMs =
  timeoutFlagIdx >= 0 && Number(args[timeoutFlagIdx + 1]) > 0
    ? Number(args[timeoutFlagIdx + 1]) * 1000
    : 15 * 60 * 1000;

const port = Number(process.env.PORT || 18765);
const host = process.env.HOST || '0.0.0.0';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type AppModule = typeof import('../server/app');
type AppHandle = ReturnType<AppModule['createApp']>;

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message.split('\n')[0] || err.message;
  return String(err);
}

async function loadBackendModule(): Promise<AppModule> {
  const appEntry = path.resolve(process.cwd(), 'server/app.ts');
  const indexEntry = path.resolve(process.cwd(), 'server/index.ts');
  const startedAt = Date.now();
  let attempt = 0;
  let lastMessage = '';

  // 优先使用标准模块导入；若文件尚在生成或导入时依赖缺失，自动轮询等待。
  for (;;) {
    try {
      if (fs.existsSync(appEntry)) {
        return await import(pathToFileURL(appEntry).href);
      }
      throw new Error('后端入口文件 server/app.ts 尚未生成');
    } catch (err) {
      const message = describeError(err);
      if (noWait) {
        console.error(`[FrpMesh] 后端启动失败：${message}`);
        console.error('[FrpMesh] 请确认后端代码已完整生成（server/app.ts 存在且依赖完整），或使用 --timeout 调整等待时间。');
        process.exit(1);
      }

      attempt += 1;
      if (message !== lastMessage || attempt % 20 === 0) {
        const waitedSec = Math.round((Date.now() - startedAt) / 1000);
        console.log(`[FrpMesh] 等待后端入口就绪：${message}（已等待 ${waitedSec}s，文件生成后将自动启动，无需重跑）`);
        lastMessage = message;
      }

      if (Date.now() - startedAt > maxWaitMs) {
        console.error(`[FrpMesh] 等待后端入口超时（${Math.round(maxWaitMs / 1000)} 秒）：${message}`);
        if (!fs.existsSync(indexEntry)) {
          console.error('[FrpMesh] 当前 server/index.ts 也不存在，请确认在完整的项目根目录执行命令。');
        }
        process.exit(1);
      }

      await sleep(1500);
    }
  }
}

let handle: AppHandle | undefined;
let vite: Awaited<ReturnType<typeof createViteServer>> | undefined;
let server: http.Server | undefined;

const shutdown = async (signal: string) => {
  console.log(`\n收到 ${signal}，正在关闭 FrpMesh 开发服务器...`);
  try {
    server?.closeAllConnections?.();
    server?.close();
  } catch {
    // 忽略关闭阶段的连接异常
  }
  try {
    await vite?.close();
  } catch {
    // 忽略 Vite 关闭异常
  }
  try {
    await handle?.close();
  } catch {
    // 忽略后端关闭异常
  }
  process.exit(0);
};

async function main() {
  const backend = await loadBackendModule();
  handle = backend.createApp({ startMonitor: true });

  server = http.createServer((req, res) => {
    const url = req.url || '/';
    // API 与 SSE 直接进入后端 Express，绕过 Vite 代理，避免代理回环。
    if (url.startsWith('/api/') || url === '/api') {
      (handle!.app as any)(req, res);
      return;
    }
    if (!vite) {
      res.statusCode = 503;
      res.end('FrpMesh dev server is starting...');
      return;
    }
    (vite.middlewares as any)(req, res, () => {
      (handle!.app as any)(req, res);
    });
  });

  server.on('clientError', (err, socket) => {
    if ((err as NodeJS.ErrnoException).code === 'ECONNRESET' || !socket.writable) {
      socket.destroy();
      return;
    }
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  vite = await createViteServer({
    root: process.cwd(),
    configFile: 'vite.config.ts',
    server: {
      middlewareMode: true,
      hmr: { server },
    },
    appType: 'spa',
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server?.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server?.off('error', onError);
      resolve();
    };
    server!.once('error', onError);
    server!.once('listening', onListening);
    server!.listen(port, host);
  }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\n[FrpMesh] 端口 ${port} 已被其他进程占用（EADDRINUSE）。`);
      console.error(`  - 若是刚才启动的旧实例：请先在原终端按 Ctrl+C 停止，或用 taskkill /PID <进程ID> /T /F 结束。`);
      console.error(`  - 或换端口启动（PowerShell）：$env:PORT=18766; bun run dev`);
      process.exit(1);
    }
    throw err;
  });

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  console.log('\n  ┌─────────────────────────────────────────────────────────┐');
  console.log('  │   FrpMesh 一体化开发模式已启动（Bun + Express + Vite）    │');
  console.log(`  │   访问地址: http://localhost:${String(port).padEnd(5, ' ')} （页面与 API 同端口）`.padEnd(63, ' ') + '│');
  console.log('  └─────────────────────────────────────────────────────────┘\n');
}

main().catch((err) => {
  console.error('[FrpMesh] 启动失败:', err);
  process.exit(1);
});
