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
  defaultTargetDir: '/tmp/frp-data',
  isCustomTargetDir: false,
  legacyCandidates: [
    { dataDir: 'E:\\old\\data', dbPath: 'E:\\old\\data\\frpmesh.db', sizeBytes: 1024, modifiedAt: '2026-12-20T00:00:00.000Z' },
  ],
  defaultUsername: 'admin',
};

const okInspect = {
  valid: true,
  hasPanelKey: true,
  needsPanelSecret: false,
  nodeCount: 3,
  userCount: 2,
  message: 'ok',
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
    expect(api.runLegacyMigration).toHaveBeenCalledWith('E:\\old\\data', undefined, '/tmp/frp-data');
  });

  it('allows specifying custom target directory via folder picker for migration without changing source', async () => {
    api.inspectLegacySource.mockResolvedValue(okInspect);
    api.pickDataDirectory.mockResolvedValueOnce('D:\\chosen\\frp-target');
    api.runLegacyMigration.mockResolvedValueOnce({ ok: true, userCount: 2, nodeCount: 3, clusterCount: 2, backupCount: 1, message: 'ok' });
    const onReady = vi.fn();

    render(<BootstrapPage initialStatus={baseStatus} onReady={onReady} />);
    await screen.findByText(/已读取旧库：3 个节点、2 个用户账号/);

    await userEvent.click(screen.getByTestId('bootstrap-target-browse-btn'));
    const targetInput = screen.getByTestId('bootstrap-target-input') as HTMLInputElement;
    expect(targetInput.value).toBe('D:\\chosen\\frp-target');
    expect((screen.getByTestId('bootstrap-source-input') as HTMLInputElement).value).toBe('E:\\old\\data');
    expect(api.inspectLegacySource).toHaveBeenCalledTimes(1);
    expect(api.inspectLegacySource).toHaveBeenCalledWith('E:\\old\\data');

    const migrateBtn = screen.getByTestId('bootstrap-migrate-btn');
    await waitFor(() => expect(migrateBtn).toBeEnabled());
    await userEvent.click(migrateBtn);

    await waitFor(() => expect(onReady).toHaveBeenCalledTimes(1));
    expect(api.runLegacyMigration).toHaveBeenCalledWith('E:\\old\\data', undefined, 'D:\\chosen\\frp-target');
  });

  it('supports manual target directory edit, restore default, and requires non-empty target', async () => {
    api.inspectLegacySource.mockResolvedValue(okInspect);
    render(<BootstrapPage initialStatus={baseStatus} onReady={vi.fn()} />);
    await screen.findByText(/已读取旧库/);

    const targetInput = screen.getByTestId('bootstrap-target-input');
    expect(targetInput).toHaveValue('/tmp/frp-data');
    expect(screen.queryByTestId('bootstrap-target-default-btn')).toBeNull();

    await userEvent.clear(targetInput);
    expect(screen.getByTestId('bootstrap-migrate-btn')).toBeDisabled();
    expect(screen.getByTestId('bootstrap-fresh-btn')).toBeDisabled();

    await userEvent.type(targetInput, 'F:\\manual\\dir');
    expect(screen.getByTestId('bootstrap-target-default-btn')).toBeInTheDocument();

    await userEvent.click(screen.getByTestId('bootstrap-target-default-btn'));
    expect(targetInput).toHaveValue('/tmp/frp-data');
    expect(screen.queryByTestId('bootstrap-target-default-btn')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('bootstrap-migrate-btn')).toBeEnabled());
  });

  it('passes custom target directory to fresh initialization after confirmation', async () => {
    api.inspectLegacySource.mockResolvedValue(okInspect);
    api.initializeFreshDatabase.mockResolvedValueOnce({ ok: true, userCount: 1, nodeCount: 0, clusterCount: 1, backupCount: 0, message: 'ok' });
    const onReady = vi.fn();

    render(<BootstrapPage initialStatus={baseStatus} onReady={onReady} />);
    await screen.findByText(/已读取旧库/);

    const targetInput = screen.getByTestId('bootstrap-target-input');
    await userEvent.clear(targetInput);
    await userEvent.type(targetInput, 'D:\\fresh\\data');

    await userEvent.click(screen.getByTestId('bootstrap-fresh-btn'));
    await userEvent.click(await screen.findByRole('button', { name: '创建并进入登录' }));

    await waitFor(() => expect(onReady).toHaveBeenCalledTimes(1));
    expect(api.initializeFreshDatabase).toHaveBeenCalledWith('D:\\fresh\\data');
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
