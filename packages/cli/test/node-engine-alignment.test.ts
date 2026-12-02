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
 * remains at `>=22` / `>=22.15` while dev/test `firebase@13.4.0` subpackages
 * advertise `>=24.12.0` (`@firebase/crashlytics@0.2.0` preview line).
 */
const FIREBASE_13_NODE_24_REASON =
  'Workspace packages remain on Node >=22 / >=22.15 so Node 22 LTS consumers stay supported; ' +
  'pyric mirrors avoid runtime Node 24-only APIs and peer-accept firebase ^12.12 || ^13.0 while ' +
  'devDependencies track firebase@13.4.0 (@firebase/crashlytics@0.2.0 preview).';

const FIREBASE_13_TRACKING = 'crashlytics-appcheck-guardrails (PR 5 decision #5)';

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

interface PkgManifest {
  readonly name: string;
  readonly version: string;
  readonly engines?: { readonly node?: string };
  readonly dependencies?: Readonly<Record<string, string>>;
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
    const workspaceFloors = WORKSPACE_PACKAGES.map((dir) => {
      const manifest = readJson(join(REPO_ROOT, 'packages', dir, 'package.json'));
      const range = manifest.engines?.node ?? '';
      return {
        pkg: manifest.name,
        range,
        min: parseMinNodeVersion(range)!,
      };
    });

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
          const exc = REVIEWED_ENGINE_EXCEPTIONS[key];
          if (exc && exc.upstreamRange === rawRange && exc.reason.length > 0 && exc.tracking.length > 0) {
            triggered.add(key);
          } else {
            unreviewed.push(
              `${key} requires node ${rawRange} (> ${ws.pkg} floor ${ws.range} [${formatSemver(ws.min)}])`,
            );
          }
        }
      }
    }

    expect(unreviewed, unreviewed.join('\n')).toEqual([]);
    const stale = Object.keys(REVIEWED_ENGINE_EXCEPTIONS).filter((key) => !triggered.has(key));
    expect(stale, `Remove stale REVIEWED_ENGINE_EXCEPTIONS entries: ${stale.join(', ')}`).toEqual([]);
  });
});
