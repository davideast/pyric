/**
 * Cold-boot module-graph regression tests for CLI entrypoints.
 *
 * Ensures that importing `@pyric/cli/next`, `@pyric/cli/vite`, inert
 * `@pyric/cli/register`, `service-commands`, `cli/help`, and plain
 * `pyric can-i-use` keeps heavy dependencies (`typescript`, `zod`,
 * `conformance/.generated/can-i-use`, and the full `pyric/sandbox` graph)
 * off their startup module graphs.
 */
import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const CLI_ROOT = resolve(import.meta.dir, '../..');
const DIST = join(CLI_ROOT, 'dist');

function probeLoadedModules(entryPath: string, extraCode = ''): string[] {
  const script = `
    import Module from 'node:module';
    const loaded = [];
    Module.registerHooks({
      resolve(specifier, context, nextResolve) {
        const res = nextResolve(specifier, context);
        loaded.push(res.url);
        return res;
      },
    });
    const mod = await import(${JSON.stringify(pathToFileURL(entryPath).href)});
    ${extraCode}
    process.stdout.write(JSON.stringify(loaded));
  `;
  const result = spawnSync('node', ['--input-type=module', '-e', script], {
    cwd: CLI_ROOT,
    encoding: 'utf8',
    env: { ...process.env, PYRIC_SANDBOX: '' },
    timeout: 30_000,
  });
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  return JSON.parse(result.stdout) as string[];
}

describe('CLI entrypoint cold-boot module graphs', () => {
  it('keeps typescript and pyric/sandbox off @pyric/cli/next import', () => {
    const loaded = probeLoadedModules(join(DIST, 'next/index.js'));
    expect(loaded.some((u) => u.includes('/typescript/'))).toBe(false);
    expect(loaded.some((u) => u.includes('/pyric/dist/sandbox/'))).toBe(false);
    expect(loaded.some((u) => u.includes('/pyric/dist/firestore/'))).toBe(false);
  });

  it('keeps typescript, conformance, zod, and pyric/sandbox off @pyric/cli/vite import', () => {
    const loaded = probeLoadedModules(join(DIST, 'vite.js'));
    expect(loaded.some((u) => u.includes('/typescript/'))).toBe(false);
    expect(loaded.some((u) => u.includes('/conformance/.generated/'))).toBe(false);
    expect(loaded.some((u) => u.includes('/zod/'))).toBe(false);
    expect(loaded.some((u) => u.includes('/pyric/dist/firestore/'))).toBe(false);
    expect(loaded.some((u) => u.includes('/pyric/dist/sandbox/index.js'))).toBe(false);
  });

  it('keeps pyric/sandbox and ws off inert @pyric/cli/register import', () => {
    const loaded = probeLoadedModules(join(DIST, 'register/index.js'));
    expect(loaded.some((u) => u.includes('/pyric/dist/sandbox/index.js'))).toBe(false);
    expect(loaded.some((u) => u.includes('/pyric/dist/firestore/'))).toBe(false);
    expect(loaded.some((u) => u.includes('/node_modules/ws/'))).toBe(false);
  });

  it('keeps typescript and pyric/sandbox off service-commands registry import', () => {
    const loaded = probeLoadedModules(join(DIST, 'cli/service-commands.js'));
    expect(loaded.some((u) => u.includes('/typescript/'))).toBe(false);
    expect(loaded.some((u) => u.includes('/pyric/dist/sandbox/'))).toBe(false);
    expect(loaded.some((u) => u.includes('/pyric/dist/firestore/'))).toBe(false);
  });

  it('renders tool help without loading the full method registry or pyric/sandbox', () => {
    const loaded = probeLoadedModules(
      join(DIST, 'cli/help.js'),
      `const out = await mod.renderHelp({ subcommand: 'sandbox', positional: [], flags: new Map([['help', true]]) });
       if (out.exitCode !== 0 || !out.text.includes('pyric sandbox')) throw new Error('unexpected help output');`,
    );
    expect(loaded.some((u) => u.includes('/bridge/surface/methods/registry.js'))).toBe(false);
    expect(loaded.some((u) => u.includes('/pyric/dist/sandbox/'))).toBe(false);
    expect(loaded.some((u) => u.includes('/zod/'))).toBe(false);
  });

  it('keeps the full Node conformance table off plain-text pyric can-i-use', () => {
    const loaded = probeLoadedModules(
      join(DIST, 'cli/can-i-use.js'),
      `const origWrite = process.stdout.write.bind(process.stdout);
       let out = '';
       process.stdout.write = (chunk) => { out += String(chunk); return true; };
       const code = await mod.runCanIUseAsync({ subcommand: 'can-i-use', positional: ['firestore-rules/getAfter'], flags: new Map() });
       process.stdout.write = origWrite;
       if (code !== 0 || !out.includes('availability: available')) throw new Error('unexpected can-i-use output');`,
    );
    expect(loaded.some((u) => u.endsWith('/conformance/.generated/can-i-use.js'))).toBe(false);
    expect(loaded.some((u) => u.endsWith('/conformance/.generated/can-i-use-browser.js'))).toBe(true);
  });
});
