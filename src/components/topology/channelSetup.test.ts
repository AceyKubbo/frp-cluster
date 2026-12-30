import { describe, expect, it } from 'vitest';
import {
  buildChannelProxyDefinitions,
  buildChannelVisitorDefinitions,
  defaultBindPortFor,
  deriveChannelNames,
  validateChannelDraft,
  type ChannelDraft,
} from './channelSetup';

function draft(over: Partial<ChannelDraft> = {}): ChannelDraft {
  return {
    name: 'secret-ssh',
    protocol: 'stcp',
    xtcpFallback: false,
    localIP: '127.0.0.1',
    localPort: '22',
    remotePort: '20022',
    customDomains: '',
    subdomain: '',
    secretKey: 'sk-test',
    allowUsers: '',
    bindAddr: '127.0.0.1',
    bindPort: '13389',
    xtcpProtocol: 'quic',
    keepTunnelOpen: false,
    fallbackTimeoutMs: '1000',
    ...over,
  };
}

describe('channelSetup 通道配置生成', () => {
  it('常规 TCP / HTTP 通道生成单个代理，不生成 Visitor', () => {
    const tcp = draft({ name: 'ssh-tunnel', protocol: 'tcp', localPort: '22', remotePort: '20022' });
    expect(buildChannelProxyDefinitions(tcp)).toEqual([
      { name: 'ssh-tunnel', type: 'tcp', tcp: { localIP: '127.0.0.1', localPort: 22, remotePort: 20022 } },
    ]);
    expect(buildChannelVisitorDefinitions(tcp)).toEqual([]);
    expect(validateChannelDraft(tcp, { proxyNodeId: 'p1', visitorNodeIds: [] })).toBeNull();

    const http = draft({ name: 'web', protocol: 'http', localPort: '8080', customDomains: 'app.example.com， api.example.com' });
    expect(buildChannelProxyDefinitions(http)).toEqual([
      {
        name: 'web',
        type: 'http',
        http: { localIP: '127.0.0.1', localPort: 8080, customDomains: ['app.example.com', 'api.example.com'] },
      },
    ]);
    expect(buildChannelVisitorDefinitions(http)).toEqual([]);
  });

  it('普通 STCP 通道生成同密钥 Proxy 与 Visitor', () => {
    const d = draft({ name: 'secret-ssh', protocol: 'stcp', secretKey: 'sk-1', allowUsers: 'ops, dev' });
    expect(buildChannelProxyDefinitions(d)).toEqual([
      {
        name: 'secret-ssh',
        type: 'stcp',
        stcp: { localIP: '127.0.0.1', localPort: 22, secretKey: 'sk-1', allowUsers: ['ops', 'dev'] },
      },
    ]);
    expect(buildChannelVisitorDefinitions(d)).toEqual([
      {
        name: 'secret-ssh-visitor',
        type: 'stcp',
        stcp: { serverName: 'secret-ssh', secretKey: 'sk-1', bindAddr: '127.0.0.1', bindPort: 13389 },
      },
    ]);
  });

  it('STCP 勾选 XTCP 辅助项时同时创建 XTCP 主通道，并让 XTCP Visitor 默认回退到 STCP Visitor', () => {
    const d = draft({
      name: 'secret-ssh',
      protocol: 'stcp',
      xtcpFallback: true,
      secretKey: 'sk-x',
      allowUsers: 'ops, dev',
      bindPort: '14000',
      xtcpProtocol: 'kcp',
      keepTunnelOpen: true,
      fallbackTimeoutMs: '500',
    });
    expect(deriveChannelNames('secret-ssh', 'stcp', true)).toEqual({
      proxyName: 'secret-ssh',
      xtcpProxyName: 'secret-ssh-xtcp',
      visitorName: 'secret-ssh-xtcp-visitor',
      stcpVisitorName: 'secret-ssh-stcp-visitor',
      xtcpVisitorName: 'secret-ssh-xtcp-visitor',
    });
    expect(buildChannelProxyDefinitions(d)).toEqual([
      {
        name: 'secret-ssh',
        type: 'stcp',
        stcp: { localIP: '127.0.0.1', localPort: 22, secretKey: 'sk-x', allowUsers: ['ops', 'dev'] },
      },
      {
        name: 'secret-ssh-xtcp',
        type: 'xtcp',
        xtcp: { localIP: '127.0.0.1', localPort: 22, secretKey: 'sk-x', allowUsers: ['ops', 'dev'] },
      },
    ]);
    expect(buildChannelVisitorDefinitions(d)).toEqual([
      {
        name: 'secret-ssh-stcp-visitor',
        type: 'stcp',
        stcp: { serverName: 'secret-ssh', secretKey: 'sk-x', bindAddr: '127.0.0.1', bindPort: -1 },
      },
      {
        name: 'secret-ssh-xtcp-visitor',
        type: 'xtcp',
        xtcp: {
          serverName: 'secret-ssh-xtcp',
          secretKey: 'sk-x',
          bindAddr: '127.0.0.1',
          bindPort: 14000,
          protocol: 'kcp',
          keepTunnelOpen: true,
          fallbackTimeoutMs: 500,
          fallbackTo: 'secret-ssh-stcp-visitor',
        },
      },
    ]);
  });

  it('直接创建 SUDP / XTCP 通道与默认端口', () => {
    expect(defaultBindPortFor('sudp')).toBe('15353');
    expect(defaultBindPortFor('stcp')).toBe('13389');
    expect(defaultBindPortFor('stcp', true)).toBe('13390');
    expect(defaultBindPortFor('xtcp')).toBe('13390');

    const sudp = draft({ name: 'dns', protocol: 'sudp', localPort: '53', bindPort: '15353' });
    expect(buildChannelProxyDefinitions(sudp)[0]).toMatchObject({ name: 'dns', type: 'sudp' });
    expect(buildChannelVisitorDefinitions(sudp)[0]).toMatchObject({ name: 'dns-visitor', type: 'sudp' });

    const xtcp = draft({ name: 'p2p-rdp', protocol: 'xtcp', localPort: '3389', bindPort: '13390', xtcpProtocol: 'quic' });
    expect(buildChannelProxyDefinitions(xtcp)[0]).toMatchObject({ name: 'p2p-rdp', type: 'xtcp' });
    expect(buildChannelVisitorDefinitions(xtcp)).toEqual([
      {
        name: 'p2p-rdp-visitor',
        type: 'xtcp',
        xtcp: {
          serverName: 'p2p-rdp',
          secretKey: 'sk-test',
          bindAddr: '127.0.0.1',
          bindPort: 13390,
          protocol: 'quic',
        },
      },
    ]);
  });

  it('校验必填项与加密通道 Visitor 客户端', () => {
    const base = draft();
    expect(validateChannelDraft({ ...base, name: ' ' }, { proxyNodeId: 'p1', visitorNodeIds: ['v1'] })).toContain('通道名称');
    expect(validateChannelDraft(base, { proxyNodeId: '', visitorNodeIds: ['v1'] })).toContain('Proxy');
    expect(validateChannelDraft(base, { proxyNodeId: 'p1', visitorNodeIds: [] })).toContain('Visitor 客户端');
    expect(validateChannelDraft(base, { proxyNodeId: 'p1', visitorNodeIds: ['p1'] })).toContain('不能与 Proxy');
    expect(validateChannelDraft({ ...base, secretKey: '' }, { proxyNodeId: 'p1', visitorNodeIds: ['v1'] })).toContain('secretKey');
    expect(validateChannelDraft({ ...base, bindPort: '0' }, { proxyNodeId: 'p1', visitorNodeIds: ['v1'] })).toContain('bindPort');
    expect(
      validateChannelDraft({ ...base, protocol: 'stcp', xtcpFallback: true, fallbackTimeoutMs: '0' }, { proxyNodeId: 'p1', visitorNodeIds: ['v1'] }),
    ).toContain('fallbackTimeoutMs');
    expect(
      validateChannelDraft({ ...base, protocol: 'http', customDomains: '', subdomain: '' }, { proxyNodeId: 'p1', visitorNodeIds: [] }),
    ).toContain('customDomains');
    expect(validateChannelDraft({ ...base, protocol: 'tcp', remotePort: '' }, { proxyNodeId: 'p1', visitorNodeIds: [] })).toContain('remotePort');
  });
});
