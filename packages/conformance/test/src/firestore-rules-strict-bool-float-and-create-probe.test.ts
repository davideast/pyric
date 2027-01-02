import { describe, expect, test } from 'bun:test';
import { doc, getDoc, getFirestore, setDoc } from 'pyric/firestore';
import { RulesFloat } from 'pyric/rules/internal';
import { initializeSandbox } from 'pyric/sandbox';
import { seedDocuments, setRules } from 'pyric/sandbox/firestore';
import { planCaptureRun } from '../../../../scripts/ci/oracle-capture-plan.ts';
import { assertValidObservationEnvelope } from '../../../../scripts/ci/oracle-observation-diff.ts';
import { observationExceptions } from '../../exceptions/load.ts';
import { listProbeFiles } from '../../probes/load.ts';
import { probe as refsListenersProbe } from '../../probes/firestore/firestore-auth-switch-refs-and-listeners.ts';
import { probe as txBatchProbe } from '../../probes/firestore/firestore-auth-switch-transaction-and-batch.ts';
import {
  EXPLICIT_DOUBLE_SEEDS,
  STORED_FLOAT_CASE_IDS,
  STRICT_BOOL_CASE_IDS,
  buildExplicitDoubleRestPayload,
  buildStrictBoolFloatCreateRulesBlock,
  observeFirestoreRulesStrictBoolFloatAndCreate,
  probe as strictBoolProbe,
  seedDataForStrictBoolFloatCreate,
  type RulesStrictBoolFloatCreateSubject,
} from '../../probes/firestore/firestore-rules-strict-bool-float-and-create.ts';
import { allCompatibilityRows } from '../../registry/index.ts';
import { loadRigManifests } from '../../rigs/load.ts';
import {
  buildScopedFirestoreRulesTarget,
  captureFirestoreOutcome,
} from '../../src/firestore-scoped-rules-probe-guards.ts';
import { loadObservations, type Observation } from '../../src/ledger.ts';
import { resolvedFirebaseVersion } from '../../src/package-version.ts';
import { auditProbeSessionAuthModes } from '../../src/sdk-probe-runtime.ts';
import {
  loadModularProbes,
  printModularProbePreview,
  selectModularProbes,
} from '../../src/sdk-probes.ts';
import { loadPendingRowLinkObservations } from '../../src/staged-captures.ts';
import { validateCompatibilityRegistry } from '../../src/validate-registry.ts';
import { surfaceDescriptors } from '../../surfaces/load.ts';
import { expectStagedUntilCaptured } from './staged-capture-assertions.ts';

const STAGED_PROBE_IDS = [
  'firestore-auth-switch-refs-and-listeners',
  'firestore-auth-switch-transaction-and-batch',
  'firestore-rules-strict-bool-float-and-create',
] as const;

describe('staged Firestore rules and auth-switch registration + strict-bool probe', () => {
  test('registers all 3 staged probes on sdk-probes with inert preview and capture planning', async () => {
    expect(STRICT_BOOL_CASE_IDS.length).toBe(18);
    expect(STORED_FLOAT_CASE_IDS.length).toBe(10);
    expect(auditProbeSessionAuthModes()).toEqual([]);

    for (const candidate of [strictBoolProbe, refsListenersProbe, txBatchProbe]) {
      expect(candidate.rig).toBe('sdk-probes');
      expect(candidate.requires).toEqual([
        'web-config',
        'firestore-rules',
        'admin-auth',
        'admin-firestore',
      ]);
      expect(candidate.oracleTier).toBe('live-firebase-backend');
      expect(candidate.pendingRowLink).toBe(true);
      expect(candidate.matrixRow).toBe('');
      expect(candidate.rowIds).toEqual([]);
    }

    const loaded = await loadModularProbes('sdk-probes');
    const loadedIds = new Set(loaded.map((entry) => entry.id));
    for (const id of STAGED_PROBE_IDS) {
      expect(loadedIds.has(id)).toBe(true);
      const explicit = selectModularProbes(loaded, ['--probe', id], 'sdk-probes', {
        includeUncapturedStaged: false,
      });
      expect(explicit.map((entry) => entry.id)).toEqual([id]);
    }

    const unfilteredIds = new Set(
      selectModularProbes(loaded, [], 'sdk-probes', {
        includeUncapturedStaged: false,
      }).map((entry) => entry.id),
    );
    expectStagedUntilCaptured(STAGED_PROBE_IDS, {
      rig: 'sdk-probes',
      filterFlag: '--probe',
      filterValueFor: (name) => name,
      whenUncaptured(name) {
        expect(unfilteredIds.has(name)).toBe(false);
      },
      whenCaptured(name) {
        expect(unfilteredIds.has(name)).toBe(true);
      },
    });

    const previewLines: string[] = [];
    printModularProbePreview({
      rig: 'sdk-probes',
      scriptPath: 'packages/conformance/src/sdk-probes.ts',
      probes: loaded.filter((entry) => (STAGED_PROBE_IDS as readonly string[]).includes(entry.id)),
      log: (line) => previewLines.push(line),
    });
    for (const id of STAGED_PROBE_IDS) {
      expect(
        previewLines.some((line) => line.includes(id) && line.includes('[pendingRowLink]')),
      ).toBe(true);
    }

    const captureEnv = {
      GITHUB_REF: 'refs/heads/main',
      CAPTURE_RUNNER_OS: 'ubuntu-latest',
      CAPTURE_WIF_PROVIDER: 'projects/1/locations/global/workloadIdentityPools/c/providers/gh',
      CAPTURE_SA_EMAIL: 'capture-sa@example.iam.gserviceaccount.com',
    };
    const pushPlan = await planCaptureRun(
      { ...captureEnv, GITHUB_EVENT_NAME: 'push' },
      {
        stagedTargets: STAGED_PROBE_IDS.map((id) => ({
          rig: 'sdk-probes',
          observationName: id,
          filterFlag: '--probe' as const,
          filterValue: id,
        })),
        pendingPrefixRigs: [],
      },
    );
    expect(pushPlan.shouldRun).toBe(true);
    expect(pushPlan.needsCaptureWif).toBe(true);
    expect(pushPlan.needsParityWif).toBe(false);
    expect(pushPlan.needsChromium).toBe(false);
    expect(pushPlan.invocations.map((inv) => inv.args)).toEqual(
      STAGED_PROBE_IDS.map((id) => ['--write', '--probe', id]),
    );

    for (const id of STAGED_PROBE_IDS) {
      const dispatchPlan = await planCaptureRun({
        ...captureEnv,
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        INPUT_RIG: 'sdk-probes',
        INPUT_FILTER: id,
      });
      expect(dispatchPlan.invocations).toEqual([
        {
          rig: 'sdk-probes',
          script: 'packages/conformance/src/sdk-probes.ts',
          args: ['--write', '--probe', id],
          wifTier: 'capture-write',
        },
      ]);
    }
  });

  test('validates cleanly for both current state and simulated unlinked observation captures', async () => {
    const rigManifests = await loadRigManifests();
    const probeFiles = listProbeFiles();
    const pendingStems = loadPendingRowLinkObservations();
    const current = loadObservations();
    const fbSdkVersion = resolvedFirebaseVersion();

    expect(
      validateCompatibilityRegistry({
        rows: allCompatibilityRows,
        descriptors: surfaceDescriptors,
        observations: current,
        observationExceptions,
        rigManifests,
        probeFiles,
        pendingRowLinkObservations: pendingStems,
      }),
    ).toEqual([]);

    const byName = new Map<string, Observation>(current.map((obs) => [obs.name, obs]));
    for (const id of STAGED_PROBE_IDS) {
      const raw = {
        name: id,
        matrixRow: '',
        rowIds: [] as string[],
        description: 'staged probe capture',
        observedAt: '2027-01-02T00:00:00.000Z',
        oracleTier: 'live-firebase-backend' as const,
        fbSdkVersion,
        projectId: 'demo-oracle',
        behavior: { ok: true },
      };
      assertValidObservationEnvelope(
        `packages/conformance/observations/firestore/${id}.json`,
        JSON.stringify(raw),
      );
      byName.set(id, {
        file: `${id}.json`,
        surfaceDir: 'firestore',
        name: id,
        matrixRow: '',
        rowIds: [],
        observedAt: raw.observedAt,
        oracleTier: raw.oracleTier,
        fbSdkVersion,
        behavior: raw.behavior,
        raw,
      });
    }

    expect(
      validateCompatibilityRegistry({
        rows: allCompatibilityRows,
        descriptors: surfaceDescriptors,
        observations: [...byName.values()],
        observationExceptions,
        rigManifests,
        probeFiles,
        pendingRowLinkObservations: pendingStems,
      }),
    ).toEqual([]);
  });

  test('runs strict-bool, float-identity, and create-resource observer against pyric/firestore', async () => {
    const runId = 'local_sbf';
    const basePath = `__pyric_fs_probe/${runId}`;
    const sandbox = initializeSandbox({ projectId: 'demo-sbf' });
    try {
      const target = buildScopedFirestoreRulesTarget({
        marker: `@pyric/oracle-strict-bool-float-${runId}`,
        block: buildStrictBoolFloatCreateRulesBlock(runId),
      });
      const lint = setRules(sandbox, target.freshRules);
      expect(lint.parseError).toBeUndefined();

      const prefixed: Record<string, Record<string, unknown>> = {};
      for (const [relPath, data] of Object.entries(seedDataForStrictBoolFloatCreate())) {
        prefixed[`${basePath}/${relPath}`] = data;
      }
      for (const spec of EXPLICIT_DOUBLE_SEEDS) {
        const restPayload = buildExplicitDoubleRestPayload(spec);
        if (spec.nested) {
          expect(restPayload).toEqual({
            fields: { nested: { mapValue: { fields: { price: { doubleValue: 2 } } } } },
            expectedDoubles: [{ path: ['nested', 'price'], value: 2 }],
          });
          prefixed[`${basePath}/${spec.relPath}`] = { nested: { price: new RulesFloat(spec.value) } };
        } else {
          expect(restPayload).toEqual({
            fields: { value: { doubleValue: 2 } },
            expectedDoubles: [{ path: ['value'], value: 2 }],
          });
          prefixed[`${basePath}/${spec.relPath}`] = { value: new RulesFloat(spec.value) };
        }
      }
      seedDocuments(sandbox, prefixed);

      const db = getFirestore(sandbox.withAuth({ uid: 'reader-uid' }));
      const subject: RulesStrictBoolFloatCreateSubject = {
        readOutcome: (relPath) =>
          captureFirestoreOutcome(() => getDoc(doc(db, `${basePath}/${relPath}`)), {
            timeoutMs: 2_000,
          }),
        setOutcome: (relPath, data, options) =>
          captureFirestoreOutcome(
            () => {
              const ref = doc(db, `${basePath}/${relPath}`);
              if (options !== undefined) return setDoc(ref, data, options);
              return setDoc(ref, data);
            },
            { timeoutMs: 2_000 },
          ),
      };

      const observed = await observeFirestoreRulesStrictBoolFloatAndCreate(subject);
      expect(observed).toEqual({
        strictBooleanControlFlow: {
          and_int_left: 'error:permission-denied',
          and_str_right: 'error:permission-denied',
          and_null_left: 'error:permission-denied',
          or_int_right: 'error:permission-denied',
          or_zero_left: 'error:permission-denied',
          or_str_left: 'error:permission-denied',
          or_null_right: 'error:permission-denied',
          ternary_int_cond: 'error:permission-denied',
          ternary_zero_cond: 'error:permission-denied',
          ternary_str_cond: 'error:permission-denied',
          ternary_null_cond: 'error:permission-denied',
          and_error_discriminator: 'error:permission-denied',
          or_error_discriminator: 'error:permission-denied',
          ternary_error_discriminator: 'error:permission-denied',
          and_non_bool_absorbed_by_false: 'allowed',
          or_non_bool_absorbed_by_true: 'allowed',
          ternary_non_bool_absorbed_by_or_true: 'allowed',
          bool_control_allow: 'allowed',
        },
        storedDoubleIdentity: {
          fractional_is_float: 'allowed',
          integer_is_float: 'error:permission-denied',
          integer_is_int: 'allowed',
          nested_fractional_is_float: 'allowed',
          explicit_whole_double_is_float: 'allowed',
          explicit_whole_double_is_int: 'error:permission-denied',
          explicit_whole_double_string_and_number: 'allowed',
          explicit_nested_whole_double_is_float: 'allowed',
          plain_tagged_map_is_float: 'error:permission-denied',
          plain_tagged_map_is_map: 'allowed',
        },
        createDoubleIdentity: {
          fractionalIsFloat: 'allowed',
          nestedFractionalIsFloat: 'allowed',
          integerIsFloat: 'error:permission-denied',
          negativeZeroIsFloat: 'allowed',
          plainTaggedMapIsFloat: 'error:permission-denied',
          plainTaggedMapIsMap: 'allowed',
        },
        // Current pyric simulator models missing resource on create as Null value error.
        createResourceSemantics: {
          resourceEqNullOnCreate: 'error:permission-denied',
          resourceNeqNullOnCreate: 'error:permission-denied',
          resourceEqNullDiscriminatorOnCreate: 'error:permission-denied',
          resourceEqNullOnMergeCreate: 'error:permission-denied',
          resourceEqNullOnExistingUpdate: 'error:permission-denied',
          resourceNeqNullOnExistingUpdate: 'allowed',
          resourceDataReadOnCreate: 'error:permission-denied',
          requestResourceDataMatchOnCreate: 'allowed',
          requestResourceDataMismatchOnCreate: 'error:permission-denied',
          writeResourceNullAndIncomingOnCreate: 'error:permission-denied',
          writeResourceNullAndIncomingOnExisting: 'error:permission-denied',
        },
      });
    } finally {
      sandbox.dispose();
    }
  });
});
