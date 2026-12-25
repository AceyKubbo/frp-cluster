import { describe, expect, it } from 'vitest';
import { extractFrpcTopologyFromConfig } from '../../server/toml';

describe('extractFrpcTopologyFromConfig', () => {
  it('parses TOML camelCase fields', () => {
    const info = extractFrpcTopologyFromConfig('serverAddr = "101.42.18.21"\nserverPort = 31000\nclientID = "shop-01"\n');
    expect(info).toEqual({ serverAddr: '101.42.18.21', serverPort: 31000, clientId: 'shop-01' });
  });

  it('parses snake_case fields and defaults port', () => {
    const info = extractFrpcTopologyFromConfig("server_addr = 'frps.example.com'\nclient_id = 'c1'\n");
    expect(info).toEqual({ serverAddr: 'frps.example.com', serverPort: 0, clientId: 'c1' });
  });

  it('parses unquoted legacy INI [common] with inline comments', () => {
    const ini = '# comment\n[common]\nserver_addr = 192.168.10.5 ; host\nserver_port = 7000 # port\nclient_id = ini-c\nuser = not-client-id\n';
    expect(extractFrpcTopologyFromConfig(ini)).toEqual({ serverAddr: '192.168.10.5', serverPort: 7000, clientId: 'ini-c' });
  });

  it('parses root-level unquoted INI without section', () => {
    const ini = 'serverAddr = 10.1.2.3\nserverPort = 17000\nclientID = root-c # c';
    expect(extractFrpcTopologyFromConfig(ini)).toEqual({ serverAddr: '10.1.2.3', serverPort: 17000, clientId: 'root-c' });
  });

  it('rejects out-of-range ports (falls back to 0) and supports JSON payloads', () => {
    expect(extractFrpcTopologyFromConfig('serverAddr = "1.2.3.4"\nserverPort = 70000\n')).toEqual({
      serverAddr: '1.2.3.4',
      serverPort: 0,
      clientId: '',
    });
    expect(extractFrpcTopologyFromConfig(JSON.stringify({ content: 'serverAddr = "9.9.9.9"\nserverPort = 17001\nclientID = "jc"\n' }))).toEqual({
      serverAddr: '9.9.9.9',
      serverPort: 17001,
      clientId: 'jc',
    });
    expect(extractFrpcTopologyFromConfig('{"serverAddr":"8.8.8.8","serverPort":18000,"clientId":"j2"}')).toEqual({
      serverAddr: '8.8.8.8',
      serverPort: 18000,
      clientId: 'j2',
    });
  });

  it('ignores frps bindAddr and standalone user fields', () => {
    expect(extractFrpcTopologyFromConfig('bindAddr = "0.0.0.0"\nuser = "u1"\n')).toEqual({
      serverAddr: '',
      serverPort: 0,
      clientId: '',
    });
  });
});
