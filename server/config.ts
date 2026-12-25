import path from 'node:path';

export interface AppConfig {
  port: number;
  host: string;
  panelSecret: string;
  adminUser: string;
  adminPassword: string;
  dataDir: string;
  dbPath: string;
  pollIntervalSec: number;
  metricsRetentionHours: number;
  allowSelfSigned: boolean;
  seedDemo: boolean;
}

export interface LoadConfigOverrides {
  port?: number;
  host?: string;
  panelSecret?: string;
  adminUser?: string;
  adminPassword?: string;
  dataDir?: string;
  dbPath?: string;
  pollIntervalSec?: number;
  metricsRetentionHours?: number;
  allowSelfSigned?: boolean;
  seedDemo?: boolean;
}

function numEnv(v: string | undefined, fallback: number): number {
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function boolEnv(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined || v === '') return fallback;
  return !(v === 'false' || v === '0' || v === 'no');
}

export function loadConfig(overrides: LoadConfigOverrides = {}): AppConfig {
  const dataDir = path.resolve(overrides.dataDir ?? process.env.DATA_DIR ?? './data');
  const dbPath = path.resolve(
    overrides.dbPath ?? process.env.DB_PATH ?? path.join(dataDir, 'frpmesh.db'),
  );
  return {
    port: overrides.port ?? numEnv(process.env.PORT, 18765),
    host: overrides.host ?? process.env.HOST ?? '0.0.0.0',
    panelSecret: overrides.panelSecret ?? process.env.PANEL_SECRET ?? '',
    adminUser: overrides.adminUser ?? process.env.ADMIN_USER ?? 'admin',
    // 空字符串表示首次初始化时动态生成随机密码（见 server/seed.ts ensureAdminUser）
    adminPassword: overrides.adminPassword ?? process.env.ADMIN_PASSWORD ?? '',
    dataDir,
    dbPath,
    pollIntervalSec: overrides.pollIntervalSec ?? numEnv(process.env.POLL_INTERVAL_SEC, 15),
    metricsRetentionHours:
      overrides.metricsRetentionHours ?? numEnv(process.env.METRICS_RETENTION_HOURS, 72),
    allowSelfSigned: overrides.allowSelfSigned ?? boolEnv(process.env.ALLOW_SELF_SIGNED, true),
    seedDemo: overrides.seedDemo ?? boolEnv(process.env.SEED_DEMO, true),
  };
}

export const config: AppConfig = loadConfig();
