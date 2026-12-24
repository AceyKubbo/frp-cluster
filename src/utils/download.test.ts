import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));

beforeEach(() => {
  mocks.invoke.mockReset();
});

describe('native downloads', () => {
  it('encodes UTF-8 text to base64 and returns saved flag from native dialog', async () => {
    mocks.invoke
      .mockResolvedValueOnce({ saved: true, path: '/tmp/a.txt' })
      .mockResolvedValueOnce({ saved: false, path: null });
    const { downloadBlob } = await import('./download');

    await expect(downloadBlob('节点配置.toml', '注释中文 = 1\n', 'text/plain;charset=utf-8')).resolves.toBe(true);
    const [cmd, args] = mocks.invoke.mock.calls[0];
    expect(cmd).toBe('save_export_file');
    expect(args.input.filename).toBe('节点配置.toml');
    const bytes = Uint8Array.from(atob(args.input.contentBase64), (c) => c.charCodeAt(0));
    expect(new TextDecoder().decode(bytes)).toBe('注释中文 = 1\n');

    await expect(downloadBlob('x.txt', 'y')).resolves.toBe(false);
  });

  it('decodes base64 data URLs for PNG export', async () => {
    mocks.invoke.mockResolvedValueOnce({ saved: true });
    const { downloadBlob } = await import('./download');
    await downloadBlob('topo.png', 'data:image/png;base64,aGVsbG8=', 'image/png');
    expect(mocks.invoke.mock.calls[0][1].input.contentBase64).toBe('aGVsbG8=');
  });

  it('downloadApiFile parses Content-Disposition filename and respects API errors', async () => {
    mocks.invoke
      .mockResolvedValueOnce({
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8', 'content-disposition': 'attachment; filename="frpcluster-panel.json"' },
        body: '{"schema":"x"}',
      })
      .mockResolvedValueOnce({ saved: true, path: '/tmp/frpcluster-panel.json' })
      .mockResolvedValueOnce({ status: 403, headers: {}, body: { error: '仅管理员可导出包含密码和凭据的配置' } });

    const { downloadApiFile } = await import('./download');
    const r = await downloadApiFile('/panel-config/export', { format: 'json', includeSecrets: true });
    expect(r).toEqual({ saved: true, filename: 'frpcluster-panel.json' });
    const savedB64 = mocks.invoke.mock.calls[1][1].input.contentBase64;
    expect(atob(savedB64)).toBe('{"schema":"x"}');

    await expect(downloadApiFile('/panel-config/export', { includeSecrets: true })).rejects.toMatchObject({ status: 403 });
    expect(mocks.invoke).toHaveBeenCalledTimes(3);
  });
});
