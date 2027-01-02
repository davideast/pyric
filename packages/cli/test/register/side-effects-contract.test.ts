/**
 * The `sideEffects` contract that keeps `@pyric/cli/register` and the `pyric`
 * swap entries out of a bundler's tree-shaking pass.
 *
 * `@pyric/cli/register` installs Node resolution hooks and the sandbox-factory
 * global purely at import time; app code imports it for effect only
 * (`import '@pyric/cli/register'`, no bindings used). A bundler that considers
 * the package side-effect-free deletes that import outright and silently
 * removes the whole sandbox interception layer.
 *
 * Measured with esbuild 0.28 (`packages/cli/node_modules/esbuild`, a direct
 * dependency, so this runs for real rather than as a documented manual check):
 *   - no `sideEffects` field: import SURVIVES (esbuild assumes side effects)
 *   - `"sideEffects": false`: import PRUNED (bundle collapses to 46 bytes)
 *   - explicit allowlist:     import SURVIVES
 * So the field is defence-in-depth: it pins the contract before someone adds
 * `"sideEffects": false` for bundle-size wins and silently disarms the sandbox.
 *
 * The same measurement on a swap entry (`firebase/auth` aliased to
 * `serve/entries/auth.*`, as vite-module-swap and the Next client aliases do)
 * is starker: with the entry omitted from the allowlist the 184 KB graph
 * collapses to ZERO bytes, because `auth.*`'s `import './init.js'` is its only
 * edge to the sign-in helper and the runtime chip. That is why the globs below
 * cover `serve/entries/` in BOTH `dist/` and `src/`: `files` publishes both,
 * and `defaultSdkEntries()` resolves the `.ts` entries in workspace mode.
 *
 * Every manifest entry is listed for `dist/` and for `src/`, because esbuild's
 * `sideEffects` matcher understands `*` and nothing else: brace expansion such
 * as `./{dist,src}/app/registry.js` matches no file, and esbuild then prunes
 * the import. So the duplication stays, and the two lists below are its single
 * source: the manifests are asserted to equal exactly what these produce, so a
 * new registration module is one edit here and one paired edit in the manifest.
 *
 * (`bundleSdk`'s own esbuild pass is unaffected either way: with
 * `splitting: true` every entry, `init` included, is an explicit entry point,
 * so its output is byte-identical across all four manifest states.)
 *
 * The manifest assertions below are the guard; the esbuild cases prove both
 * that the current manifests preserve the entries AND that the field is
 * load-bearing (the negative control re-runs the same module content under
 * `"sideEffects": false` in a throwaway package and asserts it is pruned).
 */
import { describe, expect, it } from 'bun:test';
import * as esbuild from 'esbuild';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useTempDirs } from '../use-temp-dirs.js';

const CLI_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PYRIC_ROOT = fileURLToPath(new URL('../../../pyric/', import.meta.url));
const RULES_ROOT = fileURLToPath(new URL('../../../rules/', import.meta.url));

interface Manifest {
  readonly name: string;
  readonly sideEffects?: unknown;
}

function manifestAt(packageRoot: string): Manifest {
  return JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as Manifest;
}

function sideEffectsOf(packageRoot: string): string[] {
  const declared = manifestAt(packageRoot).sideEffects;
  expect(Array.isArray(declared)).toBe(true);
  return declared as string[];
}

/** `./dist/<stem>.js` and `./src/<stem>.ts` for each stem, which is the shape
 *  every entry has to take because esbuild matches no brace expansion. */
function bothLayouts(stems: readonly string[]): string[] {
  const patterns: string[] = [];
  for (const stem of stems) patterns.push(`./dist/${stem}.js`);
  for (const stem of stems) patterns.push(`./src/${stem}.ts`);
  return patterns.sort();
}

/**
 * The one place `@pyric/cli`'s allowlist is written down.
 *
 * `register/index` installs `module.registerHooks` and the
 * `pyric.remote.sandboxFactory` global at import time. `serve/entries/*` are
 * the browser-injected swap entries served for `firebase/*`: `auth`,
 * `firestore`, `database` and `storage` each carry a bare `import './init.js'`
 * whose only purpose is the effect, and the CLI's own esbuild pass over that
 * directory would drop it under a tighter list.
 * `serve/worker/leader/browser-entry` attaches `globalThis.Pyric.leader` at
 * module scope.
 */
const CLI_SIDE_EFFECT_STEMS = [
  'next/auth-entry',
  'next/auth-page-backend',
  'next/client-stop',
  'register/index',
  'serve/entries/*',
  'serve/worker/leader/browser-entry',
];

/**
 * Built-only `@pyric/cli` bundles that attach globals on load and have no
 * `src/` twin (emitted by `scripts/postbuild.ts`).
 */
const CLI_DIST_ONLY_SIDE_EFFECTS = [
  './dist/browser/pyric-leader.iife.min.js',
];

/**
 * The one place `pyric`'s allowlist is written down: every module that
 * registers something at import time.
 */
const PYRIC_SIDE_EFFECT_STEMS = [
  // Declared swap entry (`pyric/app/register` in the exports map).
  'app/register',
  // `installDefaultAppResolver(getApp)` at module scope.
  'app/registry',
  // `installClientAppAdapter({ ... })` at module scope.
  'app/runtime',
  // `registerDefaultConverters()` at module scope.
  'firestore/sandbox/write-runtime',
  // `registerOnSnapshotImpl` / `registerRemoteOnSnapshotImpl` at module scope.
  'sandbox/admin-firestore/listeners',
  // `Object.defineProperty(FirebaseError, 'name', ...)` at module scope.
  'sandbox/internal/firebase-error',
];

/**
 * The one place `@pyric/rules`'s allowlist is written down. The Firestore
 * parser moved here from pyric with the engine (#1521).
 */
const RULES_SIDE_EFFECT_STEMS = [
  // `semantics.addOperation('toAST', ...)` at module scope.
  'grammar/FirestoreParser',
];

/** Externalize everything the bundled entry pulls in, so the bundle is the
 *  entry's own graph and needs no installed dependencies. Package-internal
 *  specifiers still resolve normally, which is what the `sideEffects` lookup
 *  keys off. */
function externalizeBare(
  keep: readonly string[],
  externalizeRelativeFrom?: string,
): esbuild.Plugin {
  return {
    name: 'externalize-bare',
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (keep.some((prefix) => args.path === prefix || args.path.startsWith(`${prefix}/`))) {
          return null;
        }
        return { external: true };
      });
      if (externalizeRelativeFrom !== undefined) {
        // The negative control is one file copied out of its package, so its
        // relative siblings do not exist. Only that file's OWN module body
        // matters, meaning whether the import edge to it survives.
        build.onResolve({ filter: /^\./ }, (args) =>
          args.importer.startsWith(externalizeRelativeFrom) ? { external: true } : null,
        );
      }
    },
  };
}

/** Bundle `import '<specifier>';` with tree-shaking on and return the output. */
async function bundleSideEffectOnlyImport(options: {
  readonly dir: string;
  readonly specifier: string;
  readonly keep: readonly string[];
  readonly externalizeRelativeFrom?: string;
  readonly alias?: Record<string, string>;
  readonly platform?: 'node' | 'browser';
}): Promise<string> {
  const entry = join(options.dir, 'fixture.mjs');
  writeFileSync(entry, `import '${options.specifier}';\n`);
  const outfile = join(options.dir, 'out.js');
  const result = await esbuild.build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    format: 'esm',
    platform: options.platform ?? 'node',
    treeShaking: true,
    logLevel: 'silent',
    conditions: ['node', 'import'],
    alias: options.alias,
    plugins: [externalizeBare(options.keep, options.externalizeRelativeFrom)],
  });
  expect(result.errors).toEqual([]);
  return readFileSync(outfile, 'utf8');
}

/** A scratch dir whose `node_modules` links the workspace package under test,
 *  so the bundle resolves through the real exports map and real manifest. */
function scratchLinking(
  packageName: string,
  target: string,
  dir: string = mkdtempSync(join(tmpdir(), 'pyric-side-effects-')),
): string {
  const linkPath = join(dir, 'node_modules', packageName);
  mkdirSync(join(linkPath, '..'), { recursive: true });
  symlinkSync(target.replace(/\/$/, ''), linkPath, 'dir');
  return dir;
}

describe('sideEffects manifest contract', () => {
  it('@pyric/cli declares exactly the register seam, served swap entries, and leader browser entry', () => {
    expect([...sideEffectsOf(CLI_ROOT)].sort()).toEqual(
      [...bothLayouts(CLI_SIDE_EFFECT_STEMS), ...CLI_DIST_ONLY_SIDE_EFFECTS].sort(),
    );
  });

  it('pyric declares exactly the register entry and every import-time registration module', () => {
    expect([...sideEffectsOf(PYRIC_ROOT)].sort()).toEqual(bothLayouts(PYRIC_SIDE_EFFECT_STEMS));
  });

  it('@pyric/rules declares exactly the parser that registers its AST operation', () => {
    expect([...sideEffectsOf(RULES_ROOT)].sort()).toEqual(bothLayouts(RULES_SIDE_EFFECT_STEMS));
  });

  it('never regresses to the blanket "sideEffects": false', () => {
    for (const root of [CLI_ROOT, PYRIC_ROOT, RULES_ROOT]) {
      expect(manifestAt(root).sideEffects).not.toBe(false);
    }
  });

  it('lists no dead paths: every declared glob matches a real file', () => {
    for (const root of [CLI_ROOT, PYRIC_ROOT, RULES_ROOT]) {
      for (const pattern of sideEffectsOf(root)) {
        expect(pattern.startsWith('./')).toBe(true);
        const relative = pattern.slice(2);
        const matched = relative.includes('*')
          ? [...new Bun.Glob(relative).scanSync({ cwd: root })].length > 0
          : existsSync(join(root, relative));
        expect(`${manifestAt(root).name}:${pattern}=${matched}`).toBe(
          `${manifestAt(root).name}:${pattern}=true`,
        );
      }
    }
  });
});

describe('sideEffects survives a real tree-shaking pass', () => {
  const makeTempDir = useTempDirs('pyric-side-effects-');

  it("keeps @pyric/cli/register's hook installation and sandbox-factory global", async () => {
    const dir = scratchLinking('@pyric/cli', CLI_ROOT);
    const output = await bundleSideEffectOnlyImport({
      dir,
      specifier: '@pyric/cli/register',
      keep: ['@pyric', 'pyric'],
    });
    expect(output).toContain('registerHooks');
    expect(output).toContain('PYRIC_SANDBOX');
    expect(output).toContain('pyric.remote.sandboxFactory');
    // The handshake beacon lives in `register/beacon.ts`, reached only by a
    // static import from the listed entry. That edge is what keeps it inside
    // the allowlist's protection: a beacon pruned out of the bundle would
    // leave the launch watchdog warning about every child forever.
    expect(output).toContain('register: beacon');
    expect(output).toContain('/__pyric/beacon');
    expect(output).toContain('emitBeacon');
  }, 60_000);

  it('keeps the pyric/app/register swap entry', async () => {
    const dir = scratchLinking('pyric', PYRIC_ROOT);
    const output = await bundleSideEffectOnlyImport({
      dir,
      specifier: 'pyric/app/register',
      keep: ['pyric'],
    });
    expect(output).toContain('installDefaultAppResolver');
  }, 60_000);

  it('keeps the @pyric/cli/next/internal/client-stop top-level stop throw', async () => {
    const dir = scratchLinking('@pyric/cli', CLI_ROOT);
    const output = await bundleSideEffectOnlyImport({
      dir,
      specifier: '@pyric/cli/next/internal/client-stop',
      keep: ['@pyric'],
      platform: 'browser',
    });
    expect(output).toContain('PYRIC_REAL_SDK_STOPPED');
  }, 60_000);

  it('keeps the @pyric/cli/dist/browser/pyric-leader.iife.min.js load-order guard and global attach', async () => {
    const dir = scratchLinking('@pyric/cli', CLI_ROOT, makeTempDir('pyric-side-effects-leader-'));
    const output = await bundleSideEffectOnlyImport({
      dir,
      specifier: '@pyric/cli/dist/browser/pyric-leader.iife.min.js',
      keep: ['@pyric'],
      platform: 'browser',
    });
    expect(output.length).toBeGreaterThan(1_000);
    expect(output).toContain('pyric-leader.iife.min.js requires ');
    expect(output).toContain('globalThis.Pyric');
    expect(output).toMatch(/\.leader\s*=/);
  }, 60_000);

  for (const [layout, entry] of [
    ['dist', 'dist/serve/worker/leader/browser-entry.js'],
    ['src', 'src/serve/worker/leader/browser-entry.ts'],
  ] as const) {
    it(`keeps the ${layout} leader browser-entry global attach`, async () => {
      const dir = makeTempDir('pyric-side-effects-leader-');
      const output = await bundleSideEffectOnlyImport({
        dir,
        specifier: 'pyric-leader-entry',
        keep: ['pyric-leader-entry'],
        alias: { 'pyric-leader-entry': join(CLI_ROOT, entry) },
        platform: 'browser',
      });
      expect(output.length).toBeGreaterThan(1_000);
      expect(output).toContain('globalThis.Pyric');
      expect(output).toMatch(/\.leader\s*=/);
    }, 60_000);
  }

  // The swap entries are aliased in as `firebase/*` (vite-module-swap and the
  // next client aliases), so app code reaches them through a bare
  // `import 'firebase/auth'` with no bindings used: a single-entry,
  // no-splitting graph where an unlisted entry collapses to ZERO bytes.
  for (const [layout, entry] of [
    ['dist', 'dist/serve/entries/auth.js'],
    ['src', 'src/serve/entries/auth.ts'],
  ] as const) {
    it(`keeps the ${layout} firebase/auth swap entry and its init graph`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'pyric-side-effects-swap-'));
      const output = await bundleSideEffectOnlyImport({
        dir,
        specifier: 'firebase/auth',
        // Let only the aliased specifier through to esbuild's own resolver
        // (which applies `alias`); everything else the entry pulls in is
        // externalized so the bundle needs no installed dependencies.
        keep: ['firebase/auth'],
        alias: { 'firebase/auth': join(CLI_ROOT, entry) },
        platform: 'browser',
      });
      expect(output.length).toBeGreaterThan(1_000);
      // `./init.js` is imported for effect only: it mounts the sign-in helper
      // and the runtime chip. Its graph must not be shaken out.
      expect(output).toMatch(/auth-helper|pyric-auth|installPyricRuntimeChip|runtime-chip/i);
    }, 60_000);
  }

  it('NEGATIVE CONTROL: the same register module is pruned under "sideEffects": false', async () => {
    // Same module bytes, throwaway package, only the manifest field differs.
    // This is the future footgun the declarations above exist to prevent.
    // `realpathSync` because macOS hands back `/var/...` while esbuild reports
    // the resolved `/private/var/...`, and the prefix test below compares them.
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pyric-side-effects-neg-')));
    const copied = join(dir, 'node_modules', 'copied-register');
    mkdirSync(copied, { recursive: true });
    const registerSource = readFileSync(join(CLI_ROOT, 'dist/register/index.js'), 'utf8');
    writeFileSync(join(copied, 'index.js'), registerSource);

    const bundleWith = async (sideEffects: unknown): Promise<string> => {
      writeFileSync(
        join(copied, 'package.json'),
        JSON.stringify({ name: 'copied-register', type: 'module', main: 'index.js', sideEffects }),
      );
      return bundleSideEffectOnlyImport({
        dir,
        specifier: 'copied-register',
        keep: ['copied-register'],
        externalizeRelativeFrom: copied,
      });
    };

    const pruned = await bundleWith(false);
    expect(pruned).not.toContain('registerHooks');
    expect(pruned).not.toContain('pyric.remote.sandboxFactory');

    const preserved = await bundleWith(['./index.js']);
    expect(preserved).toContain('registerHooks');
    expect(preserved).toContain('pyric.remote.sandboxFactory');
  }, 60_000);
});

// Keep the resolved roots honest: a moved test file must fail loudly, not
// silently assert against an empty manifest.
describe('resolved package roots', () => {
  it('points at the two publishable manifests', () => {
    expect(manifestAt(CLI_ROOT).name).toBe('@pyric/cli');
    expect(manifestAt(PYRIC_ROOT).name).toBe('pyric');
    expect(existsSync(join(CLI_ROOT, 'dist/register/index.js'))).toBe(true);
  });
});
