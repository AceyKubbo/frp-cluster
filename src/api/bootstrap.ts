import { invoke } from '@tauri-apps/api/core';

export interface LegacyCandidate {
  dataDir: string;
  dbPath: string;
  sizeBytes: number;
  modifiedAt?: string | null;
}

export interface InitialAdminCredential {
  username: string;
  password: string;
}

export interface BootstrapStatus {
  state: 'bootstrap' | 'ready' | string;
  targetDir: string;
  targetDbPath: string;
  defaultTargetDir?: string;
  isCustomTargetDir?: boolean;
  legacyCandidates: LegacyCandidate[];
  defaultUsername: string;
  initialAdminCredential?: InitialAdminCredential | null;
}

export interface InspectLegacyResult {
  valid: boolean;
  hasPanelKey: boolean;
  needsPanelSecret: boolean;
  nodeCount: number;
  userCount: number;
  message: string;
}

export interface MigrationResult {
  ok: boolean;
  userCount: number;
  nodeCount: number;
  clusterCount: number;
  backupCount: number;
  message: string;
}

export function getBootstrapStatus(): Promise<BootstrapStatus> {
  return invoke<BootstrapStatus>('bootstrap_status');
}

export function inspectLegacySource(dataDir: string): Promise<InspectLegacyResult> {
  return invoke<InspectLegacyResult>('inspect_legacy_source', { dataDir });
}

export function runLegacyMigration(
  sourceDataDir: string,
  panelSecret?: string,
  targetDataDir?: string,
): Promise<MigrationResult> {
  return invoke<MigrationResult>('run_legacy_migration', {
    sourceDataDir,
    panelSecret: panelSecret && panelSecret.trim() ? panelSecret : null,
    targetDataDir: targetDataDir && targetDataDir.trim() ? targetDataDir.trim() : null,
  });
}

export function initializeFreshDatabase(targetDataDir?: string): Promise<MigrationResult> {
  return invoke<MigrationResult>('initialize_fresh_database', {
    targetDataDir: targetDataDir && targetDataDir.trim() ? targetDataDir.trim() : null,
  });
}

export function pickDataDirectory(): Promise<string | null> {
  return invoke<string | null>('pick_data_directory');
}

export function invokeErrorMessage(err: unknown, fallback = '操作失败'): string {
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    if (typeof rec.message === 'string' && rec.message) return rec.message;
    if (typeof rec.error === 'string' && rec.error) return rec.error;
  }
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  return fallback;
}
