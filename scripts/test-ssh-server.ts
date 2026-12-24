// Mock SSH server for cross-implementation interop tests of `RusshExecutor`.
// Spawned by `crates/frp-core/tests/ssh_russh_live.rs` via `bun scripts/test-ssh-server.ts`.
//
// Usage:
//   bun scripts/test-ssh-server.ts --port <p> --password <pw> --log <file>
//     [--username <u>] [--authorized-key <pubfile>] [--fail-cp 1] [--fail-restart 1]

import crypto from 'node:crypto';
import fs from 'node:fs';

const { Server: SshServer, utils } = require('ssh2');

const SAMPLE_TOML = 'serverAddr = "1.2.3.4"\nbindPort = 7000\n';

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        out[key] = next;
        i += 1;
      } else {
        out[key] = '1';
      }
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const port = Number(args.port || '0');
const username = args.username || 'tester';
const expectedPw = args.password || '';
const logFile = args.log || '';
const failCp = args['fail-cp'] === '1';
const failRestart = args['fail-restart'] === '1';

// Parse RSA public key from full SSH wire blob: string algo, mpint e, mpint n.
// Canonicalizes mpints by trimming leading zero bytes (avoids encoding differences).
function rsaWireParts(buf: Buffer): { algo: string; e: string; n: string } | null {
  try {
    let pos = 0;
    const readStr = (): Buffer | null => {
      if (pos + 4 > buf.length) return null;
      const len = buf.readUInt32BE(pos);
      pos += 4;
      if (len > buf.length - pos) return null;
      const out = buf.subarray(pos, pos + len);
      pos += len;
      return out;
    };
    const algoBuf = readStr();
    if (!algoBuf || algoBuf.toString('utf8') !== 'ssh-rsa') return null;
    const eBuf = readStr();
    const nBuf = readStr();
    if (!eBuf || !nBuf || pos !== buf.length) return null;
    const trimZero = (b: Buffer) => {
      let i = 0;
      while (i < b.length - 1 && b[i] === 0) i++;
      return b.subarray(i);
    };
    return {
      algo: 'ssh-rsa',
      e: trimZero(eBuf).toString('base64url'),
      n: trimZero(nBuf).toString('base64url'),
    };
  } catch {
    return null;
  }
}

let allowedIdentity: string | null = null;
if (args['authorized-key']) {
  const rawPub = fs.readFileSync(args['authorized-key']);
  const parsed = utils.parseKey(rawPub);
  if (parsed instanceof Error || Array.isArray(parsed)) {
    process.stderr.write('Failed to parse authorized public key\n');
    process.exit(1);
  }
  const parts = rsaWireParts(parsed.getPublicSSH());
  if (!parts) {
    process.stderr.write('Authorized public key is not an RSA key\n');
    process.exit(1);
  }
  allowedIdentity = JSON.stringify(parts);
}

const { privateKey: hostPrivateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
});

function logCommand(cmd: string) {
  if (!logFile) return;
  try {
    fs.appendFileSync(logFile, cmd.replace(/\r?\n/g, '\\n') + '\n', 'utf8');
  } catch (err) {
    process.stderr.write(`log write failed: ${String(err)}\n`);
  }
}

function respond(stream: any, code: number, stdout = '', stderr = '') {
  try {
    if (stdout) stream.write(stdout);
    if (stderr) stream.stderr.write(stderr);
    stream.exit(code);
    stream.end();
  } catch {
    // channel already closed
  }
}

function checkPublicKey(ctx: any): boolean {
  if (!allowedIdentity || !ctx.key || !ctx.key.data || !ctx.key.algo) {
    return false;
  }
  try {
    // ssh2 server puts the full SSH wire public key blob in `ctx.key.data`.
    const parts = rsaWireParts(Buffer.from(ctx.key.data));
    if (!parts || JSON.stringify(parts) !== allowedIdentity) return false;
    if (!ctx.signature) {
      // Probe request (no signature yet): accept so client sends signed request next.
      return true;
    }
    const parsedClient = utils.parseKey(Buffer.from(ctx.key.data));
    if (parsedClient instanceof Error || Array.isArray(parsedClient)) return false;
    const clientPem = parsedClient.getPublicPEM();
    if (!clientPem) return false;
    const verifier = crypto.createVerify(ctx.hashAlgo || 'sha1');
    verifier.update(ctx.blob);
    return verifier.verify(clientPem, ctx.signature) === true;
  } catch {
    return false;
  }
}

function handleExec(stream: any, cmd: string) {
  logCommand(cmd);

  if (cmd === 'hang-forever') {
    // Intentionally never exit or close stream so client timeout must fire.
    stream.on('close', () => {});
    return;
  }
  if (cmd === 'emit-stdout-stderr-exit') {
    respond(stream, 7, 'OUT\n', 'ERR\n');
    return;
  }
  if (cmd.startsWith('tag:')) {
    respond(stream, 0, `${cmd.slice(4)}\n`);
    return;
  }
  if (cmd.includes('tee ')) {
    // Do not wait for stdin/EOF: client sends shell command with pipe, no stdin data.
    respond(stream, 0);
    return;
  }
  if (cmd.startsWith('cp --') || cmd.includes(' cp --')) {
    if (failCp) {
      respond(stream, 1, '', 'cp: cannot stat config: No such file or directory\n');
    } else {
      respond(stream, 0);
    }
    return;
  }
  if (cmd.includes('systemctl restart')) {
    if (failRestart) {
      respond(stream, 1, '', 'Failed to restart service: mock failure\n');
    } else {
      respond(stream, 0, 'restarted\n');
    }
    return;
  }
  if (cmd.includes('cat --') || cmd.includes('printf')) {
    respond(stream, 0, SAMPLE_TOML);
    return;
  }
  respond(stream, 0, `ok:${cmd}\n`);
}

const server = new SshServer({ hostKeys: [hostPrivateKey] }, (client: any) => {
  client.on('error', () => {});

  client.on('authentication', (ctx: any) => {
    if (ctx.username !== username) {
      ctx.reject();
      return;
    }
    if (ctx.method === 'password') {
      if (expectedPw && ctx.password === expectedPw) {
        ctx.accept();
      } else {
        ctx.reject();
      }
      return;
    }
    if (ctx.method === 'publickey') {
      if (checkPublicKey(ctx)) {
        ctx.accept();
      } else {
        ctx.reject();
      }
      return;
    }
    ctx.reject();
  });

  client.on('ready', () => {
    client.on('session', (accept: any) => {
      const session = accept();
      session.on('pty', (acceptPty: any) => {
        if (acceptPty) acceptPty();
      });
      session.on('exec', (acceptExec: any, _reject: any, info: any) => {
        const stream = acceptExec();
        stream.on('error', () => {});
        handleExec(stream, String((info && info.command) || ''));
      });
      session.on('shell', (acceptShell: any) => {
        const stream = acceptShell();
        stream.on('error', () => {});
        respond(stream, 0, SAMPLE_TOML);
      });
    });
  });
});

server.on('error', (err: Error) => {
  process.stderr.write(`server error: ${err.message}\n`);
  process.exit(1);
});

process.on('uncaughtException', (err) => {
  process.stderr.write(`uncaughtException: ${String(err && (err as Error).stack || err)}\n`);
});

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
process.on('disconnect', () => process.exit(0));

server.listen(port, '127.0.0.1', () => {
  const addr = server.address();
  const boundPort = addr && typeof addr === 'object' ? addr.port : port;
  process.stdout.write(`READY ${boundPort}\n`);
});
