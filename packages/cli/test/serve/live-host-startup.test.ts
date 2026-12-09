/**
 * Regression guards for `@pyric/cli/serve/internal/live-host` startup hygiene:
 * - `livePassThroughLine` stays identical to `pyric/sandbox/internal`.
 * - `withDeployedRulesOptIn` shares the same `AsyncLocalStorage` as
 *   `isDeployedRulesOptInActive` in `deployed-rules-live.ts`.
 * - Importing `dist/serve/live-host.js` stays lightweight and does not eagerly
 *   load `serve.js`, `assurance/attachment.js`, `deployed-rules-live.js`, or
 *   `pyric/sandbox/internal`.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { livePassThroughLine as canonicalLivePassThroughLine } from 'pyric/sandbox/internal';
import { livePassThroughLine, withDeployedRulesOptIn } from '../../src/serve/live-host.js';
import { isDeployedRulesOptInActive } from '../../src/serve/observed-session/deployed-rules-live.js';

const cliRoot = resolve(import.meta.dir, '../..');
const liveHostDist = join(cliRoot, 'dist/serve/live-host.js');

describe('live-host startup hygiene and parity', () => {
  test('livePassThroughLine matches pyric/sandbox/internal verbatim', () => {
    for (const specifier of ['firebase/functions', 'firebase/remote-config', 'firebase/analytics']) {
      expect(livePassThroughLine(specifier)).toBe(canonicalLivePassThroughLine(specifier));
    }
  });

  test('withDeployedRulesOptIn shares AsyncLocalStorage state with deployed-rules-live', async () => {
    expect(isDeployedRulesOptInActive()).toBe(false);
    const syncValue = withDeployedRulesOptIn(true, () => isDeployedRulesOptInActive());
    expect(syncValue).toBe(true);
    expect(isDeployedRulesOptInActive()).toBe(false);

    const asyncValue = await withDeployedRulesOptIn(true, async () => {
      await Promise.resolve();
      return isDeployedRulesOptInActive();
    });
    expect(asyncValue).toBe(true);
    expect(isDeployedRulesOptInActive()).toBe(false);

    const nestedOff = withDeployedRulesOptIn(true, () =>
      withDeployedRulesOptIn(false, () => isDeployedRulesOptInActive()),
    );
    expect(nestedOff).toBe(false);
  });

  test('importing dist/serve/live-host.js does not eagerly load heavy server or sandbox graphs', () => {
    if (!existsSync(liveHostDist)) {
      throw new Error(`build the CLI first: ${liveHostDist}`);
    }
    const script = `
import Module from 'node:module';
const loaded = [];
Module.registerHooks({
  load(url, context, nextLoad) {
    loaded.push(url);
    return nextLoad(url, context);
  },
});
const mod = await import(${JSON.stringify(pathToFileURL(liveHostDist).href)});
console.log(JSON.stringify({
  exports: Object.keys(mod).sort(),
  loaded,
}));
`;
    const res = spawnSync('node', ['--input-type=module', '-e', script], {
      cwd: cliRoot,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(res.status).toBe(0);
    const payload = JSON.parse(res.stdout) as { exports: string[]; loaded: string[] };
    expect(payload.exports).toContain('checkLiveRunRuntime');
    expect(payload.exports).toContain('discoverLiveHost');
    expect(payload.exports).toContain('livePassThroughLine');
    expect(payload.exports).toContain('probeLiveHostUrl');
    expect(payload.exports).toContain('runLiveHost');
    expect(payload.exports).toContain('withDeployedRulesOptIn');

    const forbiddenSubstrings = [
      '/dist/cli/serve.js',
      '/dist/assurance/attachment.js',
      '/dist/serve/observed-session/deployed-rules-live.js',
      '/sandbox/internal/index.js',
      '/packages/rules/',
    ];
    for (const forbidden of forbiddenSubstrings) {
      const hits = payload.loaded.filter((u) => u.includes(forbidden));
      expect(hits).toEqual([]);
    }
  });
});
