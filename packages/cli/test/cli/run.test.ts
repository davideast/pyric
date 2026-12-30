import { afterEach, describe, it, expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { parseArgs } from '../../src/cli/parse-args.js';
import {
  DEFAULT_WAIT_SECONDS,
  hostRefusedMessage,
  httpsSchemeMismatchMessage,
  notAHostMessage,
  parseRunInvocation,
  pollUntil,
} from '../../src/cli/run.js';
import { useTempDirs } from '../use-temp-dirs.js';
import { runDispatch } from './run-cli.js';

const makeTempDir = useTempDirs('pyric-run-');
const parse = (argv: string[], env: NodeJS.ProcessEnv = {}, defaultWaitSeconds?: number) =>
  parseRunInvocation(parseArgs(['run', ...argv]), env, defaultWaitSeconds);

describe('parseRunInvocation', () => {
  it('runs the command after -- against the host --sandbox names', () => {
    expect(parse(['--sandbox', 'remote:http://localhost:5173', '--', 'node', 'dist/index.js', '--port', '1'])).toEqual({
      hostUrl: 'http://localhost:5173',
      plan: { argv: ['node', 'dist/index.js', '--port', '1'], label: 'node dist/index.js --port 1' },
      waitMs: 0,
    });
  });

  it('accepts a bare URL for --sandbox', () => {
    const invocation = parse(['--sandbox=http://127.0.0.1:3473', '--', 'node', 'a.js']);
    expect(typeof invocation === 'string' ? invocation : invocation.hostUrl).toBe('http://127.0.0.1:3473');
  });

  it('falls back to an inherited PYRIC_SANDBOX=remote:<url>', () => {
    const invocation = parse(['--', 'node', 'a.js'], { PYRIC_SANDBOX: 'remote:http://localhost:5173' });
    expect(typeof invocation === 'string' ? invocation : invocation.hostUrl).toBe('http://localhost:5173');
  });

  it('leaves the host to discovery when nothing names a URL', () => {
    const invocation = parse(['--', 'node', 'a.js'], { PYRIC_SANDBOX: 'remote' });
    expect(typeof invocation === 'string' ? invocation : invocation.hostUrl).toBeNull();
  });

  it('prefers --sandbox over the inherited activator', () => {
    const invocation = parse(['--sandbox', 'http://localhost:1', '--', 'node'], { PYRIC_SANDBOX: 'remote:http://localhost:2' });
    expect(typeof invocation === 'string' ? invocation : invocation.hostUrl).toBe('http://localhost:1');
  });

  it('refuses a missing command', () => {
    expect(parse(['--sandbox', 'http://localhost:1'])).toMatch(/^pyric run: no command to run\./);
  });

  it('refuses a --sandbox that names no URL', () => {
    expect(parse(['--sandbox', '--', 'node'])).toMatch(/^pyric run: --sandbox needs a host URL/);
    expect(parse(['--sandbox', 'localhost:5173', '--', 'node'])).toMatch(/^pyric run: --sandbox needs a host URL/);
  });

  it('waits the default bound for a bare --wait', () => {
    const invocation = parse(['--sandbox', 'http://localhost:1', '--wait', '--', 'node']);
    expect(typeof invocation === 'string' ? invocation : invocation.waitMs).toBe(DEFAULT_WAIT_SECONDS * 1000);
  });

  it('waits the seconds --wait names', () => {
    for (const flags of [['--wait=90'], ['--wait', '90']]) {
      const invocation = parse(['--sandbox', 'http://localhost:1', ...flags, '--', 'node']);
      expect(typeof invocation === 'string' ? invocation : invocation.waitMs).toBe(90_000);
    }
  });

  it('uses configured defaultWaitSeconds for bare --wait and lets explicit --wait=N win', () => {
    const bare = parse(['--sandbox', 'http://localhost:1', '--wait', '--', 'node'], {}, 75);
    expect(typeof bare === 'string' ? bare : bare.waitMs).toBe(75_000);

    const explicit = parse(['--sandbox', 'http://localhost:1', '--wait=12', '--', 'node'], {}, 75);
    expect(typeof explicit === 'string' ? explicit : explicit.waitMs).toBe(12_000);

    const omitted = parse(['--sandbox', 'http://localhost:1', '--', 'node'], {}, 75);
    expect(typeof omitted === 'string' ? omitted : omitted.waitMs).toBe(0);
  });

  it('refuses a --wait that is not a positive number of seconds', () => {
    for (const value of ['soon', '0', '-5']) {
      expect(parse(['--sandbox', 'http://localhost:1', `--wait=${value}`, '--', 'node'])).toMatch(/^pyric run: --wait takes a number of seconds/);
    }
  });
});

describe('pollUntil', () => {
  const clock = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms: number) => { t += ms; } };
  };

  it('returns the first value an attempt yields', async () => {
    const answers = [null, null, 'host'];
    const { now, sleep } = clock();
    expect(await pollUntil(async () => answers.shift() ?? null, { timeoutMs: 10_000, now, sleep })).toBe('host');
    expect(answers).toEqual([]);
  });

  it('gives up with null once the deadline passes', async () => {
    let attempts = 0;
    const { now, sleep } = clock();
    const result = await pollUntil(async () => { attempts += 1; return null; }, { timeoutMs: 1_000, intervalMs: 250, now, sleep });
    expect(result).toBeNull();
    expect(attempts).toBe(5);
  });

  it('makes exactly one attempt with a zero timeout', async () => {
    let attempts = 0;
    const { now, sleep } = clock();
    expect(await pollUntil(async () => { attempts += 1; return null; }, { timeoutMs: 0, now, sleep })).toBeNull();
    expect(attempts).toBe(1);
  });
});

describe('pyric run --sandbox against a server that is not a sandbox host (#1568)', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))));
  });

  /** A server that answers 404 to everything except `paths`, as an in-page Vite server answers a JSON request. */
  async function serveOnly(paths: string[]): Promise<string> {
    const server = createServer((req, res) => {
      const isServed = paths.includes(req.url ?? '');
      if (isServed) res.writeHead(200, { 'content-type': 'text/javascript' }).end('export {}');
      else res.writeHead(404).end();
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async function runAgainst(url: string): Promise<{ code: number; stderr: string; ms: number }> {
    const started = Date.now();
    const { code, stderr } = await runDispatch(['run', '--sandbox', url, '--wait=5', '--', 'node', '-e', '0']);
    return { code, stderr, ms: Date.now() - started };
  }

  it('refuses an in-page Vite server at once and names pyric({ hosted: true })', async () => {
    const url = await serveOnly(['/@vite/env']);
    const { code, stderr, ms } = await runAgainst(url);
    expect(code).toBe(2);
    expect(stderr).toContain(`reached a Vite server without a hosted pyric sandbox at ${url}`);
    expect(stderr).toContain('pyric({ hosted: true }) in vite.config.ts');
    expect(ms).toBeLessThan(4000);
  });

  it('refuses any other server at once and names both ways to start a host', async () => {
    const url = await serveOnly([]);
    const { code, stderr, ms } = await runAgainst(url);
    expect(code).toBe(2);
    expect(stderr).toContain(`${url} answers, but it is not a sandbox host`);
    expect(stderr).toContain('pyric sandbox --hosted');
    expect(stderr).toContain('pyric({ hosted: true })');
    expect(ms).toBeLessThan(4000);
  });

  it('refuses a 403 Host-guard response at once and explains why instead of saying not a sandbox host', async () => {
    const server = createServer((_req, res) => {
      res
        .writeHead(403, { 'content-type': 'text/plain' })
        .end("pyric sandbox: refused request for Host '0.0.0.0:4330'. Only localhost is allowed.");
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
    const port = (server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}`;
    const { code, stderr, ms } = await runAgainst(url);
    expect(code).toBe(2);
    expect(stderr).toContain('refused the request (HTTP 403)');
    expect(stderr).toContain('Host header');
    expect(stderr).toContain('Server reply: pyric sandbox: refused request');
    expect(stderr).not.toContain('not a sandbox host');
    expect(stderr).not.toContain(`Use a loopback URL such as http://localhost:${port}`);
    expect(ms).toBeLessThan(4000);
  });

  it('includes --wait and pyric.json waitSeconds hints on --sandbox timeout and reads waitSeconds', async () => {
    const tmp = makeTempDir('pyric-run-wait-');
    writeFileSync(join(tmp, 'pyric.json'), JSON.stringify({ waitSeconds: 0.05 }));
    const prevCwd = process.cwd();
    process.chdir(tmp);
    try {
      const { code, stderr } = await runDispatch(['run', '--sandbox', 'http://127.0.0.1:1', '--wait', '--', 'node', '-e', '0']);
      expect(code).toBe(2);
      expect(stderr).toContain('no sandbox host answers at http://127.0.0.1:1/__pyric/health after waiting 0.05s.');
      expect(stderr).toContain('--wait=<seconds>');
      expect(stderr).toContain('waitSeconds in pyric.json');
    } finally {
      process.chdir(prevCwd);
    }
  });

  it('exits 2 when pyric.json has an invalid waitSeconds', async () => {
    const tmp = makeTempDir('pyric-run-bad-wait-');
    writeFileSync(join(tmp, 'pyric.json'), JSON.stringify({ waitSeconds: -1 }));
    const prevCwd = process.cwd();
    process.chdir(tmp);
    try {
      const { code, stderr } = await runDispatch(['run', '--sandbox', 'http://127.0.0.1:1', '--', 'node', '-e', '0']);
      expect(code).toBe(2);
      expect(stderr).toContain("invalid 'waitSeconds' in pyric.json");
    } finally {
      process.chdir(prevCwd);
    }
  });

  it('omits HTML markup when a server returns an HTML 403 page', async () => {
    const server = createServer((_req, res) => {
      res
        .writeHead(403, { 'content-type': 'text/html; charset=utf-8' })
        .end('<!doctype html><html><body><h1>403 Forbidden</h1></body></html>');
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
    const port = (server.address() as AddressInfo).port;
    const { code, stderr, ms } = await runAgainst(`http://127.0.0.1:${port}`);
    expect(code).toBe(2);
    expect(stderr).toContain('refused the request (HTTP 403)');
    expect(stderr).not.toContain('Server reply:');
    expect(stderr).not.toContain('<html');
    expect(stderr).not.toContain('not a sandbox host');
    expect(ms).toBeLessThan(4000);
  });

  it('fails fast with a scheme-mismatch error when --sandbox http:// hits a local HTTPS server', async () => {
    const tmp = makeTempDir('pyric-run-scheme-mismatch-');
    const keyPath = join(tmp, 'key.pem');
    const certPath = join(tmp, 'cert.pem');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-keyout',
        keyPath,
        '-out',
        certPath,
      ],
      { stdio: 'ignore' },
    );
    const httpsServer = createHttpsServer(
      { key: readFileSync(keyPath, 'utf8'), cert: readFileSync(certPath, 'utf8') },
      (_req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ mode: 'sandbox' })),
    );
    servers.push(httpsServer as unknown as Server);
    await new Promise<void>((done) => httpsServer.listen(0, '127.0.0.1', () => done()));
    const port = (httpsServer.address() as AddressInfo).port;
    const { code, stderr, ms } = await runAgainst(`http://127.0.0.1:${port}`);
    expect(code).toBe(2);
    expect(stderr).toContain('scheme mismatch');
    expect(stderr).toContain(`--sandbox https://127.0.0.1:${port}`);
    expect(stderr).toContain('.pyric/serve.json');
    expect(ms).toBeLessThan(4000);
  });
});

describe('httpsSchemeMismatchMessage', () => {
  it('points to https:// and auto-discovery from .pyric/serve.json', () => {
    const confirmed = httpsSchemeMismatchMessage('http://localhost:5173', 'https://localhost:5173', true);
    expect(confirmed).toContain('is serving an HTTPS pyric sandbox host, not HTTP');
    expect(confirmed).toContain('--sandbox https://localhost:5173');
    expect(confirmed).toContain('.pyric/serve.json');

    const detected = httpsSchemeMismatchMessage('http://localhost:5173', 'https://localhost:5173', false);
    expect(detected).toContain('appears to be serving HTTPS, not HTTP');
    expect(detected).toContain('--sandbox https://localhost:5173');
    expect(detected).toContain('.pyric/serve.json');
  });
});

describe('hostRefusedMessage', () => {
  it('includes the host reply when present and suggests a loopback URL for non-loopback inputs', () => {
    const withDetail = hostRefusedMessage('http://0.0.0.0:4330', 'Blocked request.');
    expect(withDetail).toContain('http://0.0.0.0:4330 refused the request (HTTP 403)');
    expect(withDetail).toContain('Server reply: Blocked request.');
    expect(withDetail).toContain('http://localhost:4330');

    const withoutDetail = hostRefusedMessage('http://[::]:5173', '');
    expect(withoutDetail).toContain('http://[::]:5173 refused the request (HTTP 403)');
    expect(withoutDetail).not.toContain('Server reply:');
    expect(withoutDetail).toContain('http://localhost:5173');
  });

  it('avoids a self-referential loopback hint when the input URL is already loopback', () => {
    for (const url of ['http://localhost:4330', 'http://127.0.0.1:4330', 'http://[::1]:4330']) {
      const message = hostRefusedMessage(url, '');
      expect(message).toContain(`${url} refused the request (HTTP 403)`);
      expect(message).not.toContain('Use a loopback URL such as');
      expect(message).toContain('Verify that a pyric sandbox host is running on this port');
    }
  });
});

describe('notAHostMessage', () => {
  it('names the Vite config file it is given, in both refusals', () => {
    for (const isVite of [true, false]) {
      expect(notAHostMessage('http://localhost:5173', isVite, 'vite.config.mjs')).toContain('pyric({ hosted: true }) in vite.config.mjs');
    }
  });

  it('claims only what the Vite check shows', () => {
    const message = notAHostMessage('http://localhost:5173', true, 'vite.config.ts');
    expect(message).toContain('a Vite server without a hosted pyric sandbox');
    expect(message).not.toContain('in-page');
  });
});

describe('pyric run --help', () => {
  it('says the Vite dev server must be hosted', async () => {
    const { code, stdout } = await runDispatch(['run', '--help']);
    expect(code).toBe(0);
    expect(stdout).toMatch(/run \[--sandbox URL\][\s\S]*pyric\(\{ hosted: true \}\)/);
  });
});

describe('pyric run unsupported runtime stop and PYRIC_GUARD deprecation', () => {
  it('stops upfront with PYRIC_UNSUPPORTED_RUNTIME before polling --sandbox for bun, bunx, and deno', async () => {
    for (const [cmd, expectedRuntime] of [
      [['bun', 'run', 'script.ts'], 'bun'],
      [['bunx', 'tsx', 'script.ts'], 'bun'],
      [['deno', 'run', 'script.ts'], 'deno'],
    ] as const) {
      const started = Date.now();
      const { code, stderr } = await runDispatch([
        'run',
        '--sandbox',
        'http://127.0.0.1:9',
        '--wait=30',
        '--',
        ...cmd,
      ]);
      expect(code).toBe(1);
      expect(stderr).toContain('pyric run: stopped before starting');
      expect(stderr).toContain('PYRIC_UNSUPPORTED_RUNTIME');
      expect(stderr).toContain(`\`${expectedRuntime}\``);
      expect(stderr).toContain('npx tsx');
      expect(Date.now() - started).toBeLessThan(2000);
    }
  });

  it('emits a deprecation warning to stderr when PYRIC_GUARD is set', async () => {
    const warnedKey = Symbol.for('pyric.deprecatedGuardEnvWarned');
    const slot = globalThis as unknown as Record<symbol, unknown>;
    const priorWarned = slot[warnedKey];
    const priorGuard = process.env.PYRIC_GUARD;
    delete slot[warnedKey];
    process.env.PYRIC_GUARD = 'strict';
    try {
      const { code, stderr } = await runDispatch(['run', '--sandbox', 'http://localhost:1']);
      expect(code).toBe(1);
      expect(stderr).toContain('PYRIC_GUARD is deprecated and ignored');
    } finally {
      if (priorWarned === undefined) delete slot[warnedKey];
      else slot[warnedKey] = priorWarned;
      if (priorGuard === undefined) delete process.env.PYRIC_GUARD;
      else process.env.PYRIC_GUARD = priorGuard;
    }
  });
});
