/**
 * Builds prebuilt, single-file browser bundles (minified IIFE + ESM) from the
 * compiled `dist/browser/*.js` entries and verifies standalone invariants:
 * zero `import.meta` tokens in classic IIFE output, zero static `node:`
 * imports, zero bare ESM specifiers, zero `zod` in runtime graphs, zero
 * Firestore `LocalEnvironment` in the RTDB-only bundle, and clean parsing
 * via `new vm.Script(code)`.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { buildSplitBrowserBundles } from './build-split-browser-bundles.js';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST_BROWSER = join(PKG_ROOT, 'dist', 'browser');

interface BundleTarget {
  readonly baseName: string;
  readonly entryFile: string;
  readonly globalName: string;
  readonly exportNames: readonly string[];
  readonly forbidFirestore: boolean;
}

const TARGETS: readonly BundleTarget[] = [
  {
    baseName: 'pyric',
    entryFile: join(DIST_BROWSER, 'pyric.js'),
    globalName: 'Pyric',
    exportNames: [
      'initializeSandbox',
      'SandboxError',
      'getClock',
      'app',
      'auth',
      'firestore',
      'firestoreSandbox',
      'database',
      'databaseSandbox',
      'storage',
      'messaging',
      'ai',
      'aiScripting',
    ],
    forbidFirestore: false,
  },
  {
    baseName: 'pyric-rtdb',
    entryFile: join(DIST_BROWSER, 'pyric-rtdb.js'),
    globalName: 'PyricRtdb',
    exportNames: [
      'initializeSandbox',
      'SandboxError',
      'getClock',
      'app',
      'database',
      'databaseSandbox',
    ],
    forbidFirestore: true,
  },
];

const STATIC_NODE_IMPORT_RE = /\b(?:from|import|require)\s*\(?\s*["']node:/;
const IMPORT_META_RE = /\bimport\.meta\b/;
const jsScanner = new Bun.Transpiler({ loader: 'js' });

function assertNoExternalImports(
  label: string,
  code: string,
  metafile: { outputs?: Record<string, { imports?: Array<{ path: string }> }> } | undefined,
): void {
  const metaImports = Object.values(metafile?.outputs ?? {}).flatMap((o) => o.imports ?? []);
  if (metaImports.length > 0) {
    throw new Error(`${label} has external metafile imports: ${metaImports.map((i) => i.path).join(', ')}`);
  }
  const scanned = jsScanner.scanImports(code);
  if (scanned.length > 0) {
    throw new Error(`${label} has external imports: ${scanned.map((i) => i.path).join(', ')}`);
  }
}

function assertMetafileClean(
  label: string,
  metafile: { inputs: Record<string, unknown> } | undefined,
  forbidFirestore: boolean,
): void {
  const inputs = Object.keys(metafile?.inputs ?? {});
  const zodHit = inputs.find((input) => input.includes('/zod/'));
  if (zodHit) {
    throw new Error(`${label}: unexpected zod dependency pulled into browser bundle (${zodHit})`);
  }
  const linterHit = inputs.find((input) => input.includes('/rules/dist/linter/linter.'));
  if (linterHit) {
    throw new Error(`${label}: unexpected rules linter pulled into browser bundle (${linterHit})`);
  }
  if (forbidFirestore) {
    const fsHit = inputs.find((input) => input.includes('/firestore/sandbox/local-environment'));
    if (fsHit) {
      throw new Error(`${label}: unexpected Firestore LocalEnvironment pulled into RTDB bundle (${fsHit})`);
    }
  }
}

async function buildTarget(target: BundleTarget, scratchDir: string): Promise<void> {
  // 1. Single-file minified ESM bundle (wrapper outside package root prevents
  //    Bun from eliding namespace re-exports under `sideEffects` array rules).
  const esmWrapperPath = join(scratchDir, `${target.baseName}.esm.entry.js`);
  const namedDecls = target.exportNames
    .map((name) => `export const ${name} = bundle.${name};`)
    .join('\n');
  writeFileSync(
    esmWrapperPath,
    `import * as bundle from ${JSON.stringify(target.entryFile)};\n${namedDecls}\n`,
    'utf8',
  );
  const esmResult = await Bun.build({
    entrypoints: [esmWrapperPath],
    target: 'browser',
    format: 'esm',
    minify: true,
    metafile: true,
  });
  if (!esmResult.success) {
    throw new Error(`Failed building ${target.baseName}.esm.min.js: ${JSON.stringify(esmResult.logs)}`);
  }
  const esmCode = await esmResult.outputs[0]!.text();
  if (STATIC_NODE_IMPORT_RE.test(esmCode)) {
    throw new Error(`${target.baseName}.esm.min.js contains a static node: import`);
  }
  if (IMPORT_META_RE.test(esmCode)) {
    throw new Error(`${target.baseName}.esm.min.js contains an import.meta reference`);
  }
  assertNoExternalImports(`${target.baseName}.esm.min.js`, esmCode, esmResult.metafile);
  assertMetafileClean(`${target.baseName}.esm.min.js`, esmResult.metafile, target.forbidFirestore);
  const esmOutPath = join(DIST_BROWSER, `${target.baseName}.esm.min.js`);
  writeFileSync(esmOutPath, esmCode, 'utf8');
  const imported = (await import(`${esmOutPath}?verify=${Date.now()}`)) as Record<string, unknown>;
  for (const name of target.exportNames) {
    if (imported[name] === undefined) {
      throw new Error(`${target.baseName}.esm.min.js exported undefined for '${name}'`);
    }
  }

  // 2. Single-file minified classic-script IIFE bundle
  const iifeWrapperPath = join(scratchDir, `${target.baseName}.iife.entry.js`);
  writeFileSync(
    iifeWrapperPath,
    `import * as bundle from ${JSON.stringify(target.entryFile)};\nglobalThis.${target.globalName} = bundle;\n`,
    'utf8',
  );
  const iifeResult = await Bun.build({
    entrypoints: [iifeWrapperPath],
    target: 'browser',
    format: 'iife',
    minify: true,
    metafile: true,
  });
  if (!iifeResult.success) {
    throw new Error(`Failed building ${target.baseName}.iife.min.js: ${JSON.stringify(iifeResult.logs)}`);
  }
  const iifeCode = await iifeResult.outputs[0]!.text();
  if (IMPORT_META_RE.test(iifeCode)) {
    throw new Error(`${target.baseName}.iife.min.js contains an import.meta token`);
  }
  if (STATIC_NODE_IMPORT_RE.test(iifeCode)) {
    throw new Error(`${target.baseName}.iife.min.js contains a static node: import`);
  }
  assertNoExternalImports(`${target.baseName}.iife.min.js`, iifeCode, iifeResult.metafile);
  // Parse as a classic non-module script (matches <script src="..."> in browsers).
  new vm.Script(iifeCode, { filename: `${target.baseName}.iife.min.js` });
  assertMetafileClean(`${target.baseName}.iife.min.js`, iifeResult.metafile, target.forbidFirestore);
  writeFileSync(join(DIST_BROWSER, `${target.baseName}.iife.min.js`), iifeCode, 'utf8');
  writeFileSync(
    join(DIST_BROWSER, `${target.baseName}-iife.d.ts`),
    `declare global {\n  var ${target.globalName}: typeof import('./${target.baseName}.js');\n}\nexport {};\n`,
    'utf8',
  );
}

const scratchDir = mkdtempSync(join(tmpdir(), 'pyric-browser-build-'));
try {
  for (const target of TARGETS) {
    await buildTarget(target, scratchDir);
  }
  await buildSplitBrowserBundles(PKG_ROOT, scratchDir);
} finally {
  rmSync(scratchDir, { recursive: true, force: true });
}
