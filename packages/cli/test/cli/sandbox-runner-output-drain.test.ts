/**
 * Output-draining regression tests for `spawnSandboxChild` under real Node.js
 * (#2140): ensures `child.once('exit')` drains buffered stdout/stderr pipes
 * before flushing and destroying streams, while staying bounded when an
 * escaped detached process holds a pipe open.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const cliRoot = resolve(import.meta.dir, '../..');
const runnerEntry = join(cliRoot, 'dist/cli/sandbox-runner.js');
const nodeBin = process.env.PYRIC_TEST_NODE ?? 'node';
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('spawnSandboxChild Node.js output pipe draining (#2140)', () => {
  it('drains SIGTERM-flushed stdout and stderr across 20 consecutive runs under Node.js', () => {
    expect(existsSync(runnerEntry)).toBe(true);
    const dir = makeTempDir('pyric-runner-drain-sigterm-');
    writeFileSync(
      join(dir, 'probe.mjs'),
      [
        "process.stdout.write('READY\\n');",
        "process.on('SIGTERM', () => {",
        "  process.stdout.write('LAST_STEP: credentials-metadata\\n');",
        "  process.stderr.write('LAST_ERR: metadata-wait\\n');",
        '  process.exit(0);',
        '});',
        'setInterval(() => {}, 10_000);',
      ].join('\n'),
    );
    const harness = join(dir, 'run.mjs');
    writeFileSync(
      harness,
      [
        `import { spawnSandboxChild } from ${JSON.stringify(pathToFileURL(runnerEntry).href)};`,
        'const runs = 20;',
        'let dropped = 0;',
        'for (let i = 0; i < runs; i += 1) {',
        '  const chunks = [];',
        '  const origOut = process.stdout.write.bind(process.stdout);',
        '  const origErr = process.stderr.write.bind(process.stderr);',
        '  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };',
        '  process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };',
        '  let code = -1;',
        '  try {',
        `    const handle = spawnSandboxChild({ argv: [${JSON.stringify(nodeBin)}, 'probe.mjs'], label: 'node probe.mjs' }, { cwd: ${JSON.stringify(dir)}, env: { PATH: process.env.PATH }, json: false });`,
        '    const deadline = Date.now() + 5_000;',
        "    while (!chunks.join('').includes('READY') && Date.now() < deadline) {",
        '      await new Promise((resolveWait) => setTimeout(resolveWait, 10));',
        '    }',
        "    handle.signal('SIGTERM');",
        '    code = await handle.exited;',
        '  } finally {',
        '    process.stdout.write = origOut;',
        '    process.stderr.write = origErr;',
        '  }',
        "  const all = chunks.join('');",
        "  if (code !== 0 || !all.includes('[dev] LAST_STEP: credentials-metadata\\n') || !all.includes('[dev] LAST_ERR: metadata-wait\\n')) {",
        '    dropped += 1;',
        '  }',
        '}',
        'process.stdout.write(JSON.stringify({ runs, dropped }));',
      ].join('\n'),
    );

    const raw = execFileSync(nodeBin, [harness], { cwd: dir, encoding: 'utf8', timeout: 30_000 });
    expect(JSON.parse(raw)).toEqual({ runs: 20, dropped: 0 });
  }, 35_000);

  it('drains a final partial stdout line without trailing newline on immediate child exit', () => {
    expect(existsSync(runnerEntry)).toBe(true);
    const dir = makeTempDir('pyric-runner-drain-partial-');
    const harness = join(dir, 'run.mjs');
    writeFileSync(
      harness,
      [
        `import { spawnSandboxChild } from ${JSON.stringify(pathToFileURL(runnerEntry).href)};`,
        'const chunks = [];',
        'const origOut = process.stdout.write.bind(process.stdout);',
        'process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };',
        'let code = -1;',
        'try {',
        `  const handle = spawnSandboxChild({ argv: [${JSON.stringify(nodeBin)}, '-e', "process.stdout.write('partial-final-line'); process.exit(0);"], label: 'partial' }, { cwd: ${JSON.stringify(dir)}, env: { PATH: process.env.PATH }, json: false });`,
        '  code = await handle.exited;',
        '} finally {',
        '  process.stdout.write = origOut;',
        '}',
        "process.stdout.write(JSON.stringify({ code, output: chunks.join('') }));",
      ].join('\n'),
    );

    const raw = execFileSync(nodeBin, [harness], { cwd: dir, encoding: 'utf8', timeout: 15_000 });
    const parsed = JSON.parse(raw) as { code: number; output: string };
    expect(parsed.code).toBe(0);
    expect(parsed.output).toContain('[dev] partial-final-line\n');
  }, 20_000);

  it('bounds drain wait when an escaped detached grandchild keeps stdout open past child exit', () => {
    if (process.platform === 'win32') return;
    expect(existsSync(runnerEntry)).toBe(true);
    const dir = makeTempDir('pyric-runner-drain-holder-');
    writeFileSync(
      join(dir, 'holder-parent.mjs'),
      [
        "import { spawn } from 'node:child_process';",
        "const detached = spawn('sleep', ['30'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });",
        'detached.unref();',
        "process.stdout.write(`HOLDER:${String(detached.pid)}\\n`);",
        'process.exit(0);',
      ].join('\n'),
    );
    const harness = join(dir, 'run.mjs');
    writeFileSync(
      harness,
      [
        `import { spawnSandboxChild } from ${JSON.stringify(pathToFileURL(runnerEntry).href)};`,
        'const chunks = [];',
        'const origOut = process.stdout.write.bind(process.stdout);',
        'process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };',
        'const started = performance.now();',
        'let code = -1;',
        'try {',
        `  const handle = spawnSandboxChild({ argv: [${JSON.stringify(nodeBin)}, 'holder-parent.mjs'], label: 'holder-parent' }, { cwd: ${JSON.stringify(dir)}, env: { PATH: process.env.PATH }, json: false });`,
        '  code = await handle.exited;',
        '} finally {',
        '  process.stdout.write = origOut;',
        '}',
        'const elapsedMs = performance.now() - started;',
        "const output = chunks.join('');",
        'const match = /HOLDER:(\\d+)/.exec(output);',
        'if (match && match[1]) {',
        "  try { process.kill(-Number(match[1]), 'SIGKILL'); } catch {}",
        '}',
        'process.stdout.write(JSON.stringify({ code, elapsedMs, hasHolderLine: match !== null }));',
      ].join('\n'),
    );

    const raw = execFileSync(nodeBin, [harness], { cwd: dir, encoding: 'utf8', timeout: 15_000 });
    const parsed = JSON.parse(raw) as { code: number; elapsedMs: number; hasHolderLine: boolean };
    expect(parsed.code).toBe(0);
    expect(parsed.hasHolderLine).toBe(true);
    expect(parsed.elapsedMs).toBeLessThan(3_000);
  }, 20_000);
});
