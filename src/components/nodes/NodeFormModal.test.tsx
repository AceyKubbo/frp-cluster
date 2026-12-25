import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeDto } from '../../../shared/types';
import { NodeFormModal } from './NodeFormModal';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  bumpNodesVersion: vi.fn(),
}));

vi.mock('../../api/client', () => ({
  get: mocks.get,
  post: mocks.post,
  patch: mocks.patch,
}));

vi.mock('../../context/AppContext', () => ({
  useToast: () => ({
    success: mocks.toastSuccess,
    error: mocks.toastError,
    warning: mocks.toastWarning,
    info: vi.fn(),
  }),
  useAuth: () => ({ hasRole: () => true, user: { role: 'admin' } }),
  useUI: () => ({ bumpNodesVersion: mocks.bumpNodesVersion }),
}));

function makeFrps(overrides: Partial<NodeDto>): NodeDto {
  return {
    id: 'frps-x',
    kind: 'frps',
    clusterId: 'c-1',
    name: 'frps',
    endpoint: 'http://127.0.0.1:7500',
    username: 'admin',
    hasPassword: true,
    tlsSkipVerify: false,
    timeoutMs: 6000,
    tags: [],
    status: 'online',
    serverAddr: '',
    serverPort: 7000,
    clientId: '',
    upstreamNodeId: null,
    sshEnabled: false,
    sshHost: '',
    sshPort: 22,
    sshUser: 'root',
    sshAuthType: 'password',
    useSudo: false,
    summary: {},
    lastCheckAt: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  } as unknown as NodeDto;
}

const frpsList: NodeDto[] = [
  makeFrps({
    id: 'frps-1',
    name: '华东主 frps-01',
    endpoint: 'http://101.42.18.21:7500',
    serverAddr: '101.42.18.21',
    serverPort: 7000,
  }),
  makeFrps({
    id: 'frps-2',
    name: '华南备 frps-02',
    endpoint: 'http://203.0.113.20:7500',
    serverAddr: 'frps2.example.com',
    serverPort: 31000,
    sshEnabled: true,
    sshHost: '203.0.113.20',
  }),
];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fieldControl(labelText: string): HTMLElement {
  const labelEl = screen.getByText(labelText);
  const field = labelEl.closest('.field');
  if (!field) throw new Error(`Field not found for ${labelText}`);
  const el = field.querySelector('input, select, textarea');
  if (!el) throw new Error(`Control not found for ${labelText}`);
  return el as HTMLElement;
}

describe('NodeFormModal 拓扑关联 frps 选择自动带入', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.get.mockImplementation(async (path: string) => {
      if (path === '/clusters') return [{ id: 'c-1', name: '默认资源池', isDefault: true }];
      if (path === '/nodes') return frpsList;
      if (path === '/nodes/frps-1') return { serverInfo: { bindPort: 17000 } };
      if (path === '/nodes/frps-2') return { serverInfo: { bind_port: 31000 } };
      throw new Error(`unexpected get: ${path}`);
    });
    mocks.post.mockResolvedValue({ id: 'saved-1', name: 'saved' });
  });

  it('选择上游 frps 后自动带出 serverAddr / serverPort / clientId，并用 serverInfo.bindPort 校准端口', async () => {
    render(<NodeFormModal initialValues={{ kind: 'frpc' }} onClose={vi.fn()} />);

    fireEvent.change(fieldControl('节点名称'), { target: { value: '上海门店-frpc-01' } });
    await screen.findByRole('option', { name: /华东主 frps-01/ });

    const upstreamSelect = fieldControl('上游 frps 节点') as HTMLSelectElement;
    fireEvent.change(upstreamSelect, { target: { value: 'frps-1' } });

    expect(upstreamSelect.value).toBe('frps-1');
    expect((fieldControl('目标 frps 地址 serverAddr') as HTMLInputElement).value).toBe('101.42.18.21');
    expect((fieldControl('服务端口 serverPort') as HTMLInputElement).value).toBe('7000');
    expect((fieldControl('客户端标识 clientId') as HTMLInputElement).value).toBe('上海门店-frpc-01');

    await waitFor(() => {
      expect((fieldControl('服务端口 serverPort') as HTMLInputElement).value).toBe('17000');
    });
  });

  it('支持通过目标 frps 地址输入框候选选择已有 frps 并自动关联，非匹配地址自动解除固定关联', async () => {
    render(<NodeFormModal initialValues={{ kind: 'frpc' }} onClose={vi.fn()} />);
    await screen.findByRole('option', { name: /华南备 frps-02/ });

    const addrInput = fieldControl('目标 frps 地址 serverAddr') as HTMLInputElement;
    expect(addrInput.getAttribute('list')).toBe('node-form-frps-addr-options');
    const datalist = document.getElementById('node-form-frps-addr-options');
    expect(datalist).not.toBeNull();
    const values = Array.from(datalist!.querySelectorAll('option')).map((o) => o.getAttribute('value'));
    expect(values).toContain('101.42.18.21');
    expect(values).toContain('frps2.example.com');

    fireEvent.change(addrInput, { target: { value: 'frps2.example.com' } });
    expect((fieldControl('上游 frps 节点') as HTMLSelectElement).value).toBe('frps-2');
    expect(addrInput.value).toBe('frps2.example.com');
    expect((fieldControl('服务端口 serverPort') as HTMLInputElement).value).toBe('31000');

    await waitFor(() => {
      expect((fieldControl('服务端口 serverPort') as HTMLInputElement).value).toBe('31000');
    });

    fireEvent.change(addrInput, { target: { value: 'other-frps.example.com' } });
    expect((fieldControl('上游 frps 节点') as HTMLSelectElement).value).toBe('');
  });

  it('用户手动修改端口后，迟到的 bindPort 探测结果不会覆盖手动值', async () => {
    const pending = deferred<{ serverInfo: Record<string, unknown> }>();
    mocks.get.mockImplementation(async (path: string) => {
      if (path === '/clusters') return [{ id: 'c-1', name: '默认资源池', isDefault: true }];
      if (path === '/nodes') return frpsList;
      if (path === '/nodes/frps-1') return pending.promise;
      return { serverInfo: {} };
    });

    render(<NodeFormModal initialValues={{ kind: 'frpc' }} onClose={vi.fn()} />);
    await screen.findByRole('option', { name: /华东主 frps-01/ });

    fireEvent.change(fieldControl('上游 frps 节点'), { target: { value: 'frps-1' } });
    const portInput = fieldControl('服务端口 serverPort') as HTMLInputElement;
    fireEvent.change(portInput, { target: { value: '19000' } });

    pending.resolve({ serverInfo: { bindPort: 17000 } });
    await new Promise((r) => setTimeout(r, 20));
    expect(portInput.value).toBe('19000');
  });

  it('不覆盖已填写的 clientId；切换回手动填写时保留地址与端口仅清除固定关联', async () => {
    render(<NodeFormModal initialValues={{ kind: 'frpc' }} onClose={vi.fn()} />);
    await screen.findByRole('option', { name: /华东主 frps-01/ });

    const clientInput = fieldControl('客户端标识 clientId') as HTMLInputElement;
    fireEvent.change(clientInput, { target: { value: 'custom-client-id' } });

    const upstreamSelect = fieldControl('上游 frps 节点') as HTMLSelectElement;
    fireEvent.change(upstreamSelect, { target: { value: 'frps-2' } });
    expect(clientInput.value).toBe('custom-client-id');

    fireEvent.change(upstreamSelect, { target: { value: '' } });
    expect(upstreamSelect.value).toBe('');
    expect((fieldControl('目标 frps 地址 serverAddr') as HTMLInputElement).value).toBe('frps2.example.com');
    expect((fieldControl('服务端口 serverPort') as HTMLInputElement).value).toBe('31000');
  });

  it('保存时将选择的上游关联及带入的地址端口提交给后端', async () => {
    const onClose = vi.fn();
    const onSaved = vi.fn();
    render(<NodeFormModal initialValues={{ kind: 'frpc' }} onClose={onClose} onSaved={onSaved} />);

    await screen.findByRole('option', { name: /华南备 frps-02/ });
    fireEvent.change(fieldControl('节点名称'), { target: { value: '门店-frpc' } });
    fireEvent.change(fieldControl('管理端地址（webServer）'), { target: { value: 'http://10.0.1.21:7400' } });
    fireEvent.change(fieldControl('上游 frps 节点'), { target: { value: 'frps-2' } });

    await waitFor(() => {
      expect((fieldControl('服务端口 serverPort') as HTMLInputElement).value).toBe('31000');
    });

    fireEvent.click(screen.getByRole('button', { name: '保存节点' }));

    await waitFor(() => {
      expect(mocks.post).toHaveBeenCalledWith(
        '/nodes',
        expect.objectContaining({
          kind: 'frpc',
          name: '门店-frpc',
          upstreamNodeId: 'frps-2',
          serverAddr: 'frps2.example.com',
          serverPort: 31000,
        }),
      );
    });
    expect(onSaved).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });
});

describe('NodeFormModal 读取 frpc 配置自动拓扑关联', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.get.mockImplementation(async (path: string) => {
      if (path === '/clusters') return [{ id: 'c-1', name: '默认资源池', isDefault: true }];
      if (path === '/nodes') return frpsList;
      if (path === '/nodes/frps-1') return { serverInfo: { bindPort: 17000 } };
      if (path === '/nodes/frps-2') return { serverInfo: { bind_port: 31000 } };
      throw new Error(`unexpected get: ${path}`);
    });
    mocks.post.mockResolvedValue({ id: 'saved-1', name: 'saved' });
  });

  it('读取 frpc config 后自动填入 serverAddr / serverPort / clientId 并关联匹配的已纳管 frps', async () => {
    const onClose = vi.fn();
    const onSaved = vi.fn();
    mocks.post.mockImplementation(async (path: string) => {
      if (path === '/nodes/fetch-config') {
        return { ok: true, source: 'api', serverAddr: 'frps2.example.com', serverPort: 31000, clientId: 'sz-shop-007' };
      }
      return { id: 'saved-1', name: '门店-frpc' };
    });

    render(<NodeFormModal initialValues={{ kind: 'frpc' }} onClose={onClose} onSaved={onSaved} />);
    await screen.findByRole('option', { name: /华南备 frps-02/ });

    fireEvent.change(fieldControl('节点名称'), { target: { value: '深圳门店-frpc' } });
    fireEvent.change(fieldControl('管理端地址（webServer）'), { target: { value: 'http://10.0.2.15:7400' } });
    fireEvent.change(fieldControl('客户端标识 clientId'), { target: { value: 'stale-client' } });

    fireEvent.click(screen.getByRole('button', { name: /读取 frpc 配置自动关联/ }));

    await waitFor(() => {
      expect((fieldControl('上游 frps 节点') as HTMLSelectElement).value).toBe('frps-2');
    });
    expect(mocks.post).toHaveBeenCalledWith(
      '/nodes/fetch-config',
      expect.objectContaining({ kind: 'frpc', endpoint: 'http://10.0.2.15:7400' }),
    );
    expect((fieldControl('目标 frps 地址 serverAddr') as HTMLInputElement).value).toBe('frps2.example.com');
    expect((fieldControl('服务端口 serverPort') as HTMLInputElement).value).toBe('31000');
    expect((fieldControl('客户端标识 clientId') as HTMLInputElement).value).toBe('sz-shop-007');
    expect(mocks.toastSuccess).toHaveBeenCalledWith('已读取配置并关联上游 frps', expect.stringContaining('华南备 frps-02'));

    fireEvent.click(screen.getByRole('button', { name: '保存节点' }));
    await waitFor(() => {
      expect(mocks.post).toHaveBeenCalledWith(
        '/nodes',
        expect.objectContaining({
          kind: 'frpc',
          upstreamNodeId: 'frps-2',
          serverAddr: 'frps2.example.com',
          serverPort: 31000,
          clientId: 'sz-shop-007',
        }),
      );
    });
    expect(onSaved).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('同主机多个 frps 时优先匹配相同端口，且配置中 clientId 为空时保留已填值', async () => {
    const multiFrps = [
      makeFrps({ id: 'frps-a', name: '主 frps 7000', endpoint: 'http://101.42.18.21:7500', serverAddr: '101.42.18.21', serverPort: 7000 }),
      makeFrps({ id: 'frps-b', name: '备 frps 17000', endpoint: 'http://101.42.18.21:17500', serverAddr: '101.42.18.21', serverPort: 17000 }),
    ];
    mocks.get.mockImplementation(async (path: string) => {
      if (path === '/clusters') return [{ id: 'c-1', name: '默认资源池', isDefault: true }];
      if (path === '/nodes') return multiFrps;
      if (path.startsWith('/nodes/')) return { serverInfo: {} };
      throw new Error(`unexpected get: ${path}`);
    });
    mocks.post.mockImplementation(async (path: string) => {
      if (path === '/nodes/fetch-config') {
        return { ok: true, source: 'api', serverAddr: '101.42.18.21', serverPort: 17000, clientId: '' };
      }
      return {};
    });

    render(<NodeFormModal initialValues={{ kind: 'frpc' }} onClose={vi.fn()} />);
    await screen.findByRole('option', { name: /备 frps 17000/ });

    fireEvent.change(fieldControl('管理端地址（webServer）'), { target: { value: 'http://10.0.0.9:7400' } });
    fireEvent.change(fieldControl('客户端标识 clientId'), { target: { value: 'keep-existing-id' } });
    fireEvent.click(screen.getByRole('button', { name: /读取 frpc 配置自动关联/ }));

    await waitFor(() => {
      expect((fieldControl('上游 frps 节点') as HTMLSelectElement).value).toBe('frps-b');
    });
    expect((fieldControl('服务端口 serverPort') as HTMLInputElement).value).toBe('17000');
    expect((fieldControl('客户端标识 clientId') as HTMLInputElement).value).toBe('keep-existing-id');
  });

  it('此前选择上游触发的迟到 bindPort 响应不会覆盖刚从配置读取到的端口', async () => {
    const pending = deferred<{ serverInfo: Record<string, unknown> }>();
    mocks.get.mockImplementation(async (path: string) => {
      if (path === '/clusters') return [{ id: 'c-1', name: '默认资源池', isDefault: true }];
      if (path === '/nodes') return frpsList;
      if (path === '/nodes/frps-1') return pending.promise;
      if (path === '/nodes/frps-2') return { serverInfo: { bind_port: 31000 } };
      throw new Error(`unexpected get: ${path}`);
    });
    mocks.post.mockImplementation(async (path: string) => {
      if (path === '/nodes/fetch-config') {
        return { ok: true, source: 'api', serverAddr: 'frps2.example.com', serverPort: 31000, clientId: 'from-config' };
      }
      return {};
    });

    render(<NodeFormModal initialValues={{ kind: 'frpc' }} onClose={vi.fn()} />);
    await screen.findByRole('option', { name: /华东主 frps-01/ });

    fireEvent.change(fieldControl('管理端地址（webServer）'), { target: { value: 'http://10.0.3.5:7400' } });
    fireEvent.change(fieldControl('上游 frps 节点'), { target: { value: 'frps-1' } });
    fireEvent.click(screen.getByRole('button', { name: /读取 frpc 配置自动关联/ }));

    await waitFor(() => {
      expect((fieldControl('上游 frps 节点') as HTMLSelectElement).value).toBe('frps-2');
    });

    pending.resolve({ serverInfo: { bindPort: 17000 } });
    await new Promise((r) => setTimeout(r, 20));

    expect((fieldControl('服务端口 serverPort') as HTMLInputElement).value).toBe('31000');
    expect((fieldControl('目标 frps 地址 serverAddr') as HTMLInputElement).value).toBe('frps2.example.com');
    expect((fieldControl('客户端标识 clientId') as HTMLInputElement).value).toBe('from-config');
  });

  it('未匹配到已纳管 frps 时填入配置并解除原固定关联；读取失败时展示错误且保留表单内容', async () => {
    mocks.post.mockImplementationOnce(async () => ({
      ok: true,
      source: 'api',
      serverAddr: 'unknown-frps.example.com',
      serverPort: 29000,
      clientId: 'unknown-client',
    }));

    render(<NodeFormModal initialValues={{ kind: 'frpc' }} onClose={vi.fn()} />);
    await screen.findByRole('option', { name: /华东主 frps-01/ });

    fireEvent.change(fieldControl('管理端地址（webServer）'), { target: { value: 'http://10.0.4.6:7400' } });
    fireEvent.change(fieldControl('上游 frps 节点'), { target: { value: 'frps-1' } });

    fireEvent.click(screen.getByRole('button', { name: /读取 frpc 配置自动关联/ }));

    await waitFor(() => {
      expect(mocks.toastWarning).toHaveBeenCalledWith('已读取 frpc 配置，未匹配到已纳管 frps', expect.stringContaining('unknown-frps.example.com'));
    });
    expect((fieldControl('上游 frps 节点') as HTMLSelectElement).value).toBe('');
    expect((fieldControl('目标 frps 地址 serverAddr') as HTMLInputElement).value).toBe('unknown-frps.example.com');
    expect((fieldControl('服务端口 serverPort') as HTMLInputElement).value).toBe('29000');
    expect((fieldControl('客户端标识 clientId') as HTMLInputElement).value).toBe('unknown-client');

    mocks.post.mockRejectedValueOnce(new Error('frpc API 连接超时'));
    fireEvent.click(screen.getByRole('button', { name: /读取 frpc 配置自动关联/ }));

    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith('读取 frpc 配置失败', 'frpc API 连接超时');
    });
    expect(document.querySelector('.inline-alert-error')?.textContent).toContain('frpc API 连接超时');
    expect((fieldControl('目标 frps 地址 serverAddr') as HTMLInputElement).value).toBe('unknown-frps.example.com');
  });
});
