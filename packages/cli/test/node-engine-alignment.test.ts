/**
 * Guardrail 5 — Node-engine alignment gate.
 *
 * Compares `engines.node` declared by published workspace packages against the
 * strictest `engines.node` declared by installed `firebase`, its transitive
 * `@firebase/*` packages, and `firebase-admin`. Any installed Firebase package
 * demanding a newer Node version than a workspace package's floor fails CI
 * unless listed in `REVIEWED_ENGINE_EXCEPTIONS` with a reason and tracking note.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dir, '../../..');

const WORKSPACE_PACKAGES = [
  'pyric',
  'pyric-admin',
  'cli',
  'ui',
  'live',
  'create-pyric',
] as const;

type SemverTuple = readonly [major: number, minor: number, patch: number];

function parseMinNodeVersion(range: string): SemverTuple | null {
  const candidates: SemverTuple[] = [];
  for (const branch of range.split('||')) {
    const match = /(?:>=|\^|~)?\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(branch.trim());
    if (!match) continue;
    candidates.push([
      Number(match[1]),
      match[2] !== undefined ? Number(match[2]) : 0,
      match[3] !== undefined ? Number(match[3]) : 0,
    ]);
  }
  if (candidates.length === 0) return null;
  candidates.sort(compareSemver);
  return candidates[0]!;
}

function compareSemver(a: SemverTuple, b: SemverTuple): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

function formatSemver(v: SemverTuple): string {
  return `${v[0]}.${v[1]}.${v[2]}`;
}

interface ReviewedException {
  readonly upstreamRange: string;
  readonly reason: string;
  readonly tracking: string;
}

/**
 * Explicit reviewed exceptions where workspace `engines.node` intentionally
 * remains at `>=22` / `>=22.15` while dev/test `firebase@^13.4.0` subpackages
 * advertise `>=24.12.0` (`@firebase/crashlytics@0.2.0` preview line).
 */
const FIREBASE_13_NODE_24_REASON =
  'Workspace packages remain on Node >=22 / >=22.15 so Node 22 LTS consumers stay supported; ' +
  'pyric mirrors avoid runtime Node 24-only APIs and no published package takes firebase as a runtime ' +
  'dependency (@pyric/live and @pyric/ui peer-accept firebase >=12) while devDependencies track ' +
  'firebase@^13.4.0 (locked 13.4.0; unlocked drift covers 13.5.0+); tracked in #3532.';

const FIREBASE_13_TRACKING = 'https://github.com/davideast/pyric/issues/3532';

const REVIEWED_ENGINE_EXCEPTIONS: Readonly<Record<string, ReviewedException>> = {
  '@firebase/ai@3.1.0': {
    upstreamRange: '>=24.12.0',
    reason: FIREBASE_13_NODE_24_REASON,
    tracking: FIREBASE_13_TRACKING,
  },
  '@firebase/app@0.16.7': {
    upstreamRange: '>=24.12.0',
    reason: FIREBASE_13_NODE_24_REASON,
    tracking: FIREBASE_13_TRACKING,
  },
  '@firebase/app-check@0.13.2': {
    upstreamRange: '>=24.12.0',
    reason: FIREBASE_13_NODE_24_REASON,
    tracking: FIREBASE_13_TRACKING,
  },
  '@firebase/auth@1.13.11': {
    upstreamRange: '>=24.12.0',
    reason: FIREBASE_13_NODE_24_REASON,
    tracking: FIREBASE_13_TRACKING,
  },
  '@firebase/database@1.1.6': {
    upstreamRange: '>=24.12.0',
    reason: FIREBASE_13_NODE_24_REASON,
    tracking: FIREBASE_13_TRACKING,
  },
  '@firebase/firestore@4.20.0': {
    upstreamRange: '>=24.12.0',
    reason: FIREBASE_13_NODE_24_REASON,
    tracking: FIREBASE_13_TRACKING,
  },
  '@firebase/storage@0.14.6': {
    upstreamRange: '>=24.12.0',
    reason: FIREBASE_13_NODE_24_REASON,
    tracking: FIREBASE_13_TRACKING,
  },
};

/**
 * Under unlocked SDK drift (`PYRIC_SDK_DRIFT=1`) within `firebase@^13.4`, the
 * pinned subpackages above float to newer versions carrying the same reviewed
 * `>=24.12.0` range. Starting in `firebase@13.5.0`, `@firebase/functions`
 * (0.15.0) and `@firebase/util` (1.15.4) also adopted `>=24.12.0` (previously
 * `>=20.0.0`) without introducing Node 24-only runtime imports. Drift still
 * fails closed on any other package, any higher/different range, or
 * `firebase` >=14; locked CI still requires exact `name@version` pins in
 * `REVIEWED_ENGINE_EXCEPTIONS`. See #3532.
 */
const DRIFT_EXTRA_FIREBASE_13_5_EXCEPTIONS: Readonly<Record<string, ReviewedException>> = {
  '@firebase/functions': {
    upstreamRange: '>=24.12.0',
    reason: FIREBASE_13_NODE_24_REASON,
    tracking: FIREBASE_13_TRACKING,
  },
  '@firebase/util': {
    upstreamRange: '>=24.12.0',
    reason: FIREBASE_13_NODE_24_REASON,
    tracking: FIREBASE_13_TRACKING,
  },
};

function packageNameFromKey(key: string): string {
  const at = key.lastIndexOf('@');
  return at > 0 ? key.slice(0, at) : key;
}

function buildDriftExceptions(firebaseVersion: SemverTuple | null): ReadonlyMap<string, ReviewedException> {
  const byName = new Map<string, ReviewedException>();
  if (!firebaseVersion || firebaseVersion[0] !== 13 || compareSemver(firebaseVersion, [13, 4, 0]) < 0) {
    return byName;
  }
  for (const [key, exc] of Object.entries(REVIEWED_ENGINE_EXCEPTIONS)) {
    byName.set(packageNameFromKey(key), exc);
  }
  if (compareSemver(firebaseVersion, [13, 5, 0]) >= 0) {
    for (const [name, exc] of Object.entries(DRIFT_EXTRA_FIREBASE_13_5_EXCEPTIONS)) {
      byName.set(name, exc);
    }
  }
  return byName;
}

function isValidException(exc: ReviewedException | undefined, rawRange: string): exc is ReviewedException {
  return Boolean(exc && exc.upstreamRange === rawRange && exc.reason.length > 0 && exc.tracking.length > 0);
}

interface PkgManifest {
  readonly name: string;
  readonly version: string;
  readonly engines?: { readonly node?: string };
  readonly dependencies?: Readonly<Record<string, string>>;
}

interface WorkspaceFloor {
  readonly pkg: string;
  readonly range: string;
  readonly min: SemverTuple;
}

interface AlignmentResult {
  readonly unreviewed: string[];
  readonly staleLocked: string[];
  readonly staleDriftExtras: string[];
}

function evaluateAlignment(
  upstream: readonly PkgManifest[],
  workspaceFloors: readonly WorkspaceFloor[],
  isSdkDrift: boolean,
): AlignmentResult {
  const firebaseManifest = upstream.find((dep) => dep.name === 'firebase');
  const firebaseVersion = firebaseManifest ? parseMinNodeVersion(firebaseManifest.version) : null;
  const driftExceptions = isSdkDrift ? buildDriftExceptions(firebaseVersion) : null;

  const unreviewed: string[] = [];
  const triggered = new Set<string>();

  for (const dep of upstream) {
    const rawRange = dep.engines?.node;
    if (!rawRange) continue;
    const depMin = parseMinNodeVersion(rawRange);
    if (depMin === null) continue;
    const key = `${dep.name}@${dep.version}`;
    for (const ws of workspaceFloors) {
      if (compareSemver(depMin, ws.min) > 0) {
        if (isValidException(REVIEWED_ENGINE_EXCEPTIONS[key], rawRange)) {
          triggered.add(key);
        } else if (isValidException(driftExceptions?.get(dep.name), rawRange)) {
          // Accepted only during unlocked in-range v13 drift (see #3532).
        } else {
          unreviewed.push(
            `${key} requires node ${rawRange} (> ${ws.pkg} floor ${ws.range} [${formatSemver(ws.min)}])`,
          );
        }
      }
    }
  }

  if (isSdkDrift) {
    return { unreviewed, staleLocked: [], staleDriftExtras: [] };
  }

  const staleLocked = Object.keys(REVIEWED_ENGINE_EXCEPTIONS).filter((key) => !triggered.has(key));
  const lockedNames = new Set(Object.keys(REVIEWED_ENGINE_EXCEPTIONS).map(packageNameFromKey));
  const lockedAtOrPast135 = firebaseVersion !== null && compareSemver(firebaseVersion, [13, 5, 0]) >= 0;
  const staleDriftExtras = Object.entries(DRIFT_EXTRA_FIREBASE_13_5_EXCEPTIONS)
    .filter(([name, exc]) => {
      if (lockedAtOrPast135 || lockedNames.has(name)) return true;
      const excMin = parseMinNodeVersion(exc.upstreamRange);
      return excMin === null || workspaceFloors.every((ws) => compareSemver(excMin, ws.min) <= 0);
    })
    .map(([name]) => name);

  return { unreviewed, staleLocked, staleDriftExtras };
}

function readJson(path: string): PkgManifest {
  return JSON.parse(readFileSync(path, 'utf8')) as PkgManifest;
}

function collectInstalledFirebaseManifests(): PkgManifest[] {
  const fromRoot = createRequire(join(REPO_ROOT, 'package.json'));
  const found = new Map<string, PkgManifest>();
  const add = (manifest: PkgManifest): void => {
    found.set(`${manifest.name}@${manifest.version}`, manifest);
  };

  const firebasePkgPath = fromRoot.resolve('firebase/package.json');
  const firebasePkg = readJson(firebasePkgPath);
  add(firebasePkg);

  const fromFirebase = createRequire(firebasePkgPath);
  for (const dep of Object.keys(firebasePkg.dependencies ?? {}).sort()) {
    if (!dep.startsWith('@firebase/') || dep.endsWith('-compat') || dep.endsWith('-types')) continue;
    try {
      const depPath = fromFirebase.resolve(`${dep}/package.json`);
      if (existsSync(depPath)) add(readJson(depPath));
    } catch {
      // Optional or unexported package.json subpath.
    }
  }

  const adminPkgPath = fromRoot.resolve('firebase-admin/package.json');
  add(readJson(adminPkgPath));

  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function loadWorkspaceFloors(): WorkspaceFloor[] {
  return WORKSPACE_PACKAGES.map((dir) => {
    const manifest = readJson(join(REPO_ROOT, 'packages', dir, 'package.json'));
    const range = manifest.engines?.node ?? '';
    return {
      pkg: manifest.name,
      range,
      min: parseMinNodeVersion(range)!,
    };
  });
}

describe('node engine alignment gate', () => {
  const upstream = collectInstalledFirebaseManifests();

  test('every published workspace package declares a parseable engines.node', () => {
    expect(upstream.length).toBeGreaterThan(5);
    for (const dir of WORKSPACE_PACKAGES) {
      const manifest = readJson(join(REPO_ROOT, 'packages', dir, 'package.json'));
      const raw = manifest.engines?.node;
      expect(typeof raw, `packages/${dir}/package.json missing engines.node`).toBe('string');
      expect(parseMinNodeVersion(raw ?? ''), `unparseable engines.node in packages/${dir}`).not.toBeNull();
    }
  });

  test('upstream Firebase Node engine requirements match workspace floors or carry a reviewed exception', () => {
    const result = evaluateAlignment(upstream, loadWorkspaceFloors(), process.env.PYRIC_SDK_DRIFT === '1');
    expect(result.unreviewed, result.unreviewed.join('\n')).toEqual([]);
    expect(
      result.staleLocked,
      `Remove stale REVIEWED_ENGINE_EXCEPTIONS entries: ${result.staleLocked.join(', ')}`,
    ).toEqual([]);
    expect(
      result.staleDriftExtras,
      `Remove stale DRIFT_EXTRA_FIREBASE_13_5_EXCEPTIONS entries: ${result.staleDriftExtras.join(', ')}`,
    ).toEqual([]);
  });

  test('drift exceptions stay scoped to reviewed firebase@13.5+ packages at >=24.12.0', () => {
    const floors: WorkspaceFloor[] = [{ pkg: 'pyric', range: '>=22', min: [22, 0, 0] }];
    const drifted: PkgManifest[] = [
      { name: 'firebase', version: '13.5.0' },
      { name: '@firebase/ai', version: '3.2.0', engines: { node: '>=24.12.0' } },
      { name: '@firebase/functions', version: '0.15.0', engines: { node: '>=24.12.0' } },
      { name: '@firebase/util', version: '1.15.4', engines: { node: '>=24.12.0' } },
      { name: 'firebase-admin', version: '14.6.0', engines: { node: '>=22' } },
    ];
    expect(evaluateAlignment(drifted, floors, true).unreviewed).toEqual([]);
    // Non-drift runs fail closed on bumped pins and flag extras once firebase >=13.5 is locked.
    const locked = evaluateAlignment(drifted, floors, false);
    expect(locked.unreviewed).toHaveLength(3);
    expect(locked.staleDriftExtras).toEqual(['@firebase/functions', '@firebase/util']);
    // Unreviewed packages, higher ranges, and firebase >=14 still fail under drift.
    expect(
      evaluateAlignment(
        [...drifted, { name: '@firebase/messaging', version: '0.13.4', engines: { node: '>=24.12.0' } }],
        floors,
        true,
      ).unreviewed,
    ).toHaveLength(1);
    expect(
      evaluateAlignment(
        [{ name: 'firebase', version: '13.5.0' }, { name: '@firebase/ai', version: '3.2.0', engines: { node: '>=26.0.0' } }],
        floors,
        true,
      ).unreviewed,
    ).toHaveLength(1);
    expect(
      evaluateAlignment(
        [{ name: 'firebase', version: '14.0.0' }, { name: '@firebase/ai', version: '4.0.0', engines: { node: '>=24.12.0' } }],
        floors,
        true,
      ).unreviewed,
    ).toHaveLength(1);
  });
});
