import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  inspectLegacySource: vi.fn(),
  runLegacyMigration: vi.fn(),
  initializeFreshDatabase: vi.fn(),
  pickDataDirectory: vi.fn(),
}));

vi.mock('../api/bootstrap', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../api/bootstrap')>();
  return {
    ...orig,
    inspectLegacySource: api.inspectLegacySource,
    runLegacyMigration: api.runLegacyMigration,
    initializeFreshDatabase: api.initializeFreshDatabase,
    pickDataDirectory: api.pickDataDirectory,
  };
});

import { BootstrapPage } from './BootstrapPage';

const baseStatus = {
  state: 'bootstrap',
  targetDir: '/tmp/frp-data',
  targetDbPath: '/tmp/frp-data/frpmesh.db',
  legacyCandidates: [
    { dataDir: 'E:\\old\\data', dbPath: 'E:\\old\\data\\frpmesh.db', sizeBytes: 1024, modifiedAt: '2026-12-20T00:00:00.000Z' },
  ],
  defaultUsername: 'admin',
};

beforeEach(() => {
  Object.values(api).forEach((m) => m.mockReset());
});

describe('BootstrapPage', () => {
  it('auto-inspects detected candidate and migrates without panel secret', async () => {
    api.inspectLegacySource.mockResolvedValueOnce({
      valid: true,
      hasPanelKey: true,
      needsPanelSecret: false,
      nodeCount: 3,
      userCount: 2,
      message: 'ok',
    });
    api.runLegacyMigration.mockResolvedValueOnce({ ok: true, userCount: 2, nodeCount: 3, clusterCount: 2, backupCount: 1, message: 'ok' });
    const onReady = vi.fn();

    render(<BootstrapPage initialStatus={baseStatus} onReady={onReady} />);
    await screen.findByText(/已读取旧库：3 个节点、2 个用户账号/);

    const migrateBtn = screen.getByTestId('bootstrap-migrate-btn');
    await waitFor(() => expect(migrateBtn).toBeEnabled());
    await userEvent.click(migrateBtn);

    await waitFor(() => expect(onReady).toHaveBeenCalledTimes(1));
    expect(api.runLegacyMigration).toHaveBeenCalledWith('E:\\old\\data', undefined);
  });

  it('requires panel secret when source uses PANEL_SECRET and surfaces failure messages', async () => {
    api.inspectLegacySource.mockResolvedValueOnce({
      valid: true,
      hasPanelKey: false,
      needsPanelSecret: true,
      nodeCount: 1,
      userCount: 1,
      message: 'ok',
    });
    api.runLegacyMigration.mockRejectedValueOnce({ status: 400, message: '源库凭据解密失败：PANEL_SECRET 不正确' });
    const onReady = vi.fn();

    render(<BootstrapPage initialStatus={baseStatus} onReady={onReady} />);
    const secretInput = await screen.findByLabelText(/源库 PANEL_SECRET/);
    const migrateBtn = screen.getByTestId('bootstrap-migrate-btn');
    expect(migrateBtn).toBeDisabled();

    await userEvent.type(secretInput, 'my-old-secret');
    expect(migrateBtn).toBeEnabled();
    await userEvent.click(migrateBtn);

    await screen.findByText('源库凭据解密失败：PANEL_SECRET 不正确');
    expect(onReady).not.toHaveBeenCalled();
  });

  it('creates fresh database only after confirmation dialog', async () => {
    api.initializeFreshDatabase.mockResolvedValueOnce({ ok: true, userCount: 1, nodeCount: 0, clusterCount: 1, backupCount: 0, message: 'ok' });
    const onReady = vi.fn();

    render(<BootstrapPage initialStatus={baseStatus} onReady={onReady} />);
    await userEvent.click(screen.getByTestId('bootstrap-fresh-btn'));
    expect(api.initializeFreshDatabase).not.toHaveBeenCalled();

    await userEvent.click(await screen.findByRole('button', { name: '创建并进入登录' }));
    await waitFor(() => expect(api.initializeFreshDatabase).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onReady).toHaveBeenCalledTimes(1));
  });
});
