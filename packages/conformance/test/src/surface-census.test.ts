import { beforeAll, describe, expect, it } from 'bun:test';
import { loadCensusPairs } from '../../surfaces/load.ts';
import { allCompatibilityRows } from '../../registry/index.ts';
import {
  buildIntegrationTriggerCensus,
  censusForIntegrationTrigger,
  loadIntegrationTriggerSpecs,
} from '../../src/integration-trigger-census.ts';
import { buildSurfaceCensus, censusForPair, runtimeExportNames, type SurfaceCensus } from '../../src/surface-census.ts';

let census: SurfaceCensus[];

beforeAll(async () => {
  census = await buildSurfaceCensus();
}, 60_000);

describe('Firebase public-surface census', () => {
  const expectedCounts = {
    ai: { runtime: [45, 39, 0], types: [159, 159] },
    app: { runtime: [10, 10, 14], types: [6, 6] },
    // pyric/app-check is a deferred stub: every name resolves and throws, so the
    // census credits all 8 runtime names. Coverage is off in surfaces/app-check.json.
    'app-check': { runtime: [8, 8, 0], types: [11, 11] },
    auth: { runtime: [85, 71, 0], types: [64, 64] },
    crashlytics: { runtime: [15, 14, 0], types: [4, 4] },
    firestore: { runtime: [113, 106, 15], types: [86, 86] },
    functions: { runtime: [5, 5, 0], types: [9, 9] },
    database: { runtime: [44, 44, 10], types: [15, 15] },
    storage: { runtime: [18, 17, 9], types: [17, 17] },
    messaging: { runtime: [9, 9, 0], types: [9, 9] },
    'messaging-sw': { runtime: [6, 6, 0], types: [9, 9] },
  } as const;

  it('pins public runtime and type denominators for every mirrored Firebase entry point', () => {
    expect(census.map(({ surface }) => surface).sort()).toEqual(Object.keys(expectedCounts).sort());

    const isSdkDrift = process.env.PYRIC_SDK_DRIFT === '1';
    for (const surface of census) {
      const expected = expectedCounts[surface.surface as keyof typeof expectedCounts];
      if (isSdkDrift) {
        expect(surface.runtime.unmapped, `${surface.surface} unmapped runtime exports`).toEqual([]);
        expect(surface.types.unmapped, `${surface.surface} unmapped type exports`).toEqual([]);
        expect(surface.runtime.redundantDispositions, `${surface.surface} redundant dispositions`).toEqual([]);
        expect(
          surface.runtime.mapped.length,
          `${surface.surface} mapped runtime count under SDK drift`,
        ).toBeGreaterThanOrEqual(expected.runtime[1]);
        expect(
          surface.types.mapped.length,
          `${surface.surface} mapped type count under SDK drift`,
        ).toBeGreaterThanOrEqual(expected.types[1]);
        continue;
      }
      expect(
        [surface.runtime.upstreamCount, surface.runtime.mapped.length, surface.runtime.privateUpstream.length],
        `${surface.surface} runtime public/mapped/private`,
      ).toEqual([...expected.runtime]);
      expect(
        [surface.types.upstreamCount, surface.types.mapped.length],
        `${surface.surface} types public/mapped`,
      ).toEqual([...expected.types]);
    }
  });

  it('partitions every upstream namespace without losing or inventing coverage credit', () => {
    for (const surface of census) {
      expect(
        surface.runtime.mapped.length + surface.runtime.dispositioned.length + surface.runtime.unmapped.length,
        `${surface.surface} public runtime partition`,
      ).toBe(surface.runtime.upstreamCount);
      expect(
        surface.types.mapped.length + surface.types.unmapped.length,
        `${surface.surface} public type partition`,
      ).toBe(surface.types.upstreamCount);
      expect(
        surface.runtime.upstreamCount + surface.runtime.privateUpstream.length,
        `${surface.surface} raw runtime reconciliation`,
      ).toBe(surface.rawRuntime.upstreamCount);
      expect(surface.runtime.privateUpstream.every((name) => name.startsWith('_'))).toBe(true);
      expect(surface.runtime.mapped.some((name) => surface.runtime.extra.includes(name))).toBe(false);
      expect(surface.types.mapped.some((name) => surface.types.extra.includes(name))).toBe(false);
    }
  });

  it('measures firebase/app as 10 of 10 public runtime exports', async () => {
    const app = census.find((surface) => surface.surface === 'app');
    expect(app).toBeDefined();
    if (!app) throw new Error('expected app surface');
    expect(app.runtime.upstreamCount).toBe(10);
    expect(app.runtime.mapped).toHaveLength(10);
    expect(app.runtime.dispositioned.map(({ symbol }) => symbol)).toEqual([]);
    expect(app.runtime.unmapped).toEqual([]);
  });

  it('keeps Firebase private plumbing out of App public coverage', async () => {
    const app = census.find((surface) => surface.surface === 'app');
    if (!app) throw new Error('expected app surface');
    expect(app.runtime.privateUpstream).toContain('_apps');
    expect(app.runtime.privateUpstream).toContain('_serverApps');
    expect(app.runtime.privateUpstream.every((name) => name.startsWith('_'))).toBe(true);
    expect(app.runtime.upstreamCount + app.runtime.privateUpstream.length).toBe(app.rawRuntime.upstreamCount);
  });

  it('fails closed on a new underscore export until its exact private classification is reviewed', async () => {
    const pair = loadCensusPairs().find(({ surface }) => surface === 'app');
    if (!pair) throw new Error('expected app census pair');
    const result = await censusForPair(pair, async (specifier) => {
      if (specifier === pair.upstream) {
        return [...pair.privateRuntimeExports, '_newInternalExport'];
      }
      return ['_newInternalExport'];
    });
    expect(result.runtime.privateUpstream).toEqual(pair.privateRuntimeExports.slice().sort());
    expect(result.runtime.mapped).not.toContain('_newInternalExport');
    expect(result.runtime.unmapped).toContain('_newInternalExport');
  });

  it('tracks the public App type surface independently', async () => {
    const app = census.find((surface) => surface.surface === 'app');
    if (!app) throw new Error('expected app surface');
    expect(app.types.upstreamCount).toBe(6);
    expect(app.types.mapped).toHaveLength(6);
    expect(app.types.unmapped).toEqual([]);
  });

  it('never credits pyric-only exports toward Firebase coverage', async () => {
    const firestore = census.find((surface) => surface.surface === 'firestore');
    if (!firestore) throw new Error('expected firestore surface');
    expect(firestore.runtime.extra.length).toBeGreaterThan(0);
    expect(firestore.runtime.mapped.some((name) => firestore.runtime.extra.includes(name))).toBe(false);
    expect(firestore.types.mapped.some((name) => firestore.types.extra.includes(name))).toBe(false);
  });
});

describe('deterministic workspace runtime export census', () => {
  it('uses workspace source even when stale built output can be imported', async () => {
    const names = await runtimeExportNames(
      'pyric/app',
      async () => ({ staleBuiltExport: true }),
    );
    expect(names).toContain('initializeApp');
    expect(names).not.toContain('staleBuiltExport');
  });

  it('propagates import failures for external packages', async () => {
    const failure = new Error('broken external entry');
    await expect(runtimeExportNames(
      'external-package',
      async () => { throw failure; },
    )).rejects.toBe(failure);
  });
});

describe('Firebase Functions integration trigger census (#344)', () => {
  it('pins the installed firebase-functions/v2/database trigger fraction at 1 of 4 (25%)', async () => {
    const triggers = await buildIntegrationTriggerCensus(allCompatibilityRows);
    expect(triggers.map((entry) => entry.surface)).toEqual(['functions-rtdb']);
    const rtdb = triggers[0]!;
    expect(rtdb.upstream).toBe('firebase-functions/v2/database');
    expect(rtdb.integrated).toEqual(['onValueCreated']);
    expect(rtdb.deferred).toEqual(['onValueDeleted', 'onValueUpdated', 'onValueWritten']);
    expect(rtdb.unmapped).toEqual([]);
    expect(rtdb.staleDeferred).toEqual([]);
    expect(rtdb.redundantDeferred).toEqual([]);
    expect(rtdb.staleNonTriggerExports).toEqual([]);
    expect({
      numerator: rtdb.numerator,
      denominator: rtdb.denominator,
      percent: rtdb.percent,
    }).toEqual({ numerator: 1, denominator: 4, percent: 25 });
  });

  it('fails closed when upstream adds an unmapped trigger export or lacks oracle conformance', async () => {
    const spec = loadIntegrationTriggerSpecs().find((entry) => entry.surface === 'functions-rtdb');
    if (!spec) throw new Error('expected functions-rtdb trigger census spec');
    const realExports = await runtimeExportNames(spec.upstream);

    const added = await censusForIntegrationTrigger(
      spec,
      allCompatibilityRows,
      async () => [...realExports, 'onValueMoved'],
    );
    expect(added.unmapped).toEqual(['onValueMoved']);
    expect(added.denominator).toBe(5);
    expect(added.numerator).toBe(1);
    expect(added.percent).toBe(20);

    const unverified = await censusForIntegrationTrigger(
      spec,
      [],
      async () => realExports,
    );
    expect(unverified.integrated).toEqual([]);
    expect(unverified.unmapped).toEqual(['onValueCreated']);
    expect(unverified.numerator).toBe(0);
    expect(unverified.denominator).toBe(4);
  });
});
