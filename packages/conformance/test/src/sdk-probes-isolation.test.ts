import { describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadObservations } from '../../observations/load.ts';
import {
  executeModularProbes,
  loadModularProbes,
  ModularProbeExecutionError,
  SDK_PROBES_RIG_CONFIG,
  type LoadedModularProbe,
} from '../../src/sdk-probes.ts';

function fakeProbe(
  id: string,
  surfaceDir: string,
  observe: () => Promise<Record<string, unknown>>,
  oracleTier?: 'live-firebase-backend' | 'offline-sdk-bundle' | 'wire-loopback',
): LoadedModularProbe {
  return {
    id,
    surfaceDir,
    probe: {
      rig: 'sdk-probes',
      description: `Synthetic probe ${id}.`,
      matrixRow: '',
      rowIds: [],
      pendingRowLink: true,
      ...(oracleTier ? { oracleTier } : {}),
      observe,
    },
  };
}

describe('sdk-probes per-probe error isolation and oracleTier preservation', () => {
  it('continues running subsequent probes when one throws and surfaces the failure cleanly', async () => {
    const outRoot = mkdtempSync(join(tmpdir(), 'sdk-probes-isolation-'));
    try {
      const executed: string[] = [];
      const infoLogs: string[] = [];
      const errorLogs: string[] = [];

      const probes: LoadedModularProbe[] = [
        fakeProbe('probe-alpha', 'auth', async () => {
          executed.push('probe-alpha');
          return { step: 1 };
        }),
        fakeProbe('probe-beta-throws', 'auth', async () => {
          executed.push('probe-beta-throws');
          throw Object.assign(
            new Error('Firebase: Please verify the new email before changing email. (auth/operation-not-allowed).'),
            { name: 'FirebaseError', code: 'auth/operation-not-allowed' },
          );
        }),
        fakeProbe('probe-gamma', 'firestore', async () => {
          executed.push('probe-gamma');
          return { step: 3 };
        }),
      ];

      let caught: unknown;
      try {
        await executeModularProbes({
          config: SDK_PROBES_RIG_CONFIG,
          sdkVersion: '13.5.0',
          projectId: 'example-oracle',
          observationsRoot: outRoot,
          backoffMs: [],
          probes,
          log: (line) => infoLogs.push(line),
          errorLog: (line) => errorLogs.push(line),
        });
      } catch (err) {
        caught = err;
      }

      expect(executed).toEqual(['probe-alpha', 'probe-beta-throws', 'probe-gamma']);
      expect(existsSync(join(outRoot, 'auth', 'probe-alpha.json'))).toBe(true);
      expect(existsSync(join(outRoot, 'auth', 'probe-beta-throws.json'))).toBe(false);
      expect(existsSync(join(outRoot, 'firestore', 'probe-gamma.json'))).toBe(true);

      const alphaEnvelope = JSON.parse(
        readFileSync(join(outRoot, 'auth', 'probe-alpha.json'), 'utf8'),
      ) as Record<string, unknown>;
      const gammaEnvelope = JSON.parse(
        readFileSync(join(outRoot, 'firestore', 'probe-gamma.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect(alphaEnvelope.behavior).toEqual({ step: 1 });
      expect(gammaEnvelope.behavior).toEqual({ step: 3 });

      expect(caught).toBeInstanceOf(ModularProbeExecutionError);
      const execErr = caught as ModularProbeExecutionError;
      expect(execErr.rig).toBe('sdk-probes');
      expect(execErr.totalCount).toBe(3);
      expect(execErr.succeededCount).toBe(2);
      expect(execErr.failures.map((f) => f.id)).toEqual(['probe-beta-throws']);
      expect(execErr.message).toContain('1 of 3 probe(s) failed (2 succeeded)');
      expect(execErr.message).toContain('probe-beta-throws');
      expect(execErr.message).toContain('auth/operation-not-allowed');
      expect(errorLogs.some((line) => line.includes('FAILED probe-beta-throws'))).toBe(true);
      expect(infoLogs).toHaveLength(2);
    } finally {
      rmSync(outRoot, { recursive: true, force: true });
    }
  });

  it('collects multiple failing probes in order while completing all healthy probes', async () => {
    const outRoot = mkdtempSync(join(tmpdir(), 'sdk-probes-multi-fail-'));
    try {
      const errorLogs: string[] = [];
      const probes: LoadedModularProbe[] = [
        fakeProbe('first-fails', 'auth', async () => {
          throw new Error('boom-1');
        }),
        fakeProbe('middle-ok', 'ai', async () => ({ ok: true }), 'offline-sdk-bundle'),
        fakeProbe('last-fails', 'rtdb-modular', async () => {
          throw new Error('boom-3');
        }),
      ];

      let caught: unknown;
      try {
        await executeModularProbes({
          config: SDK_PROBES_RIG_CONFIG,
          sdkVersion: '13.5.0',
          projectId: 'example-oracle',
          observationsRoot: outRoot,
          backoffMs: [],
          probes,
          log: () => {},
          errorLog: (line) => errorLogs.push(line),
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ModularProbeExecutionError);
      const execErr = caught as ModularProbeExecutionError;
      expect(execErr.succeededCount).toBe(1);
      expect(execErr.totalCount).toBe(3);
      expect(execErr.failures.map((f) => f.id)).toEqual(['first-fails', 'last-fails']);

      const okEnvelope = JSON.parse(
        readFileSync(join(outRoot, 'ai', 'middle-ok.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect(okEnvelope.oracleTier).toBe('offline-sdk-bundle');
    } finally {
      rmSync(outRoot, { recursive: true, force: true });
    }
  });

  it('preserves explicit offline-sdk-bundle and wire-loopback oracleTier in written envelopes', async () => {
    const outRoot = mkdtempSync(join(tmpdir(), 'sdk-probes-tier-'));
    try {
      await executeModularProbes({
        config: SDK_PROBES_RIG_CONFIG,
        sdkVersion: '13.5.0',
        projectId: 'example-oracle',
        observationsRoot: outRoot,
        log: () => {},
        probes: [
          fakeProbe('offline-sample', 'ai', async () => ({ fetchCalls: 0 }), 'offline-sdk-bundle'),
          fakeProbe('loopback-sample', 'rtdb-modular', async () => ({ dropped: true }), 'wire-loopback'),
          fakeProbe('live-default-sample', 'firestore', async () => ({ live: true })),
        ],
      });

      const readTier = (surface: string, id: string): unknown =>
        (JSON.parse(readFileSync(join(outRoot, surface, `${id}.json`), 'utf8')) as Record<string, unknown>).oracleTier;

      expect(readTier('ai', 'offline-sample')).toBe('offline-sdk-bundle');
      expect(readTier('rtdb-modular', 'loopback-sample')).toBe('wire-loopback');
      expect(readTier('firestore', 'live-default-sample')).toBe('live-firebase-backend');
    } finally {
      rmSync(outRoot, { recursive: true, force: true });
    }
  });

  it('declares matching oracleTier on every modular probe whose committed observation is non-live', async () => {
    const observationsByKey = new Map(
      loadObservations().map((obs) => [`${obs.surfaceDir}/${obs.name}`, obs]),
    );
    const modularRigs = ['sdk-probes', 'admin-auth', 'android-sdk-probes', 'ios-sdk-probes'] as const;
    const mismatches: string[] = [];

    for (const rig of modularRigs) {
      const probes = await loadModularProbes(rig);
      for (const item of probes) {
        const committed = observationsByKey.get(`${item.surfaceDir}/${item.id}`);
        if (!committed) continue;
        const committedTier = committed.raw.oracleTier;
        if (typeof committedTier !== 'string') continue;
        const effectiveProbeTier = item.probe.oracleTier ?? 'live-firebase-backend';
        if (effectiveProbeTier !== committedTier) {
          mismatches.push(
            `${rig}:${item.surfaceDir}/${item.id} committed=${committedTier} probe=${effectiveProbeTier}`,
          );
        }
      }
    }

    expect(mismatches).toEqual([]);
  });
});
