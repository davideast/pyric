import 'fake-indexeddb/auto';
import { describe, expect, spyOn, test } from 'bun:test';
import { FirebaseError } from 'pyric/app';
import { initializeSandbox } from 'pyric/sandbox';
import {
  getBlob,
  getBytes,
  getMetadata,
  getStorageSandbox,
  ref,
  uploadBytes,
} from 'pyric/storage';
import {
  diagnoseCaptureFailure,
  planCaptureRun,
} from '../../../../scripts/ci/oracle-capture-plan.ts';
import { assertValidObservationEnvelope } from '../../../../scripts/ci/oracle-observation-diff.ts';
import { observationExceptions } from '../../exceptions/load.ts';
import { listProbeFiles } from '../../probes/load.ts';
import {
  observeStorageGetBlobRoundtripAndCap,
  probe as getBlobProbe,
  readWithTransientUnauthorizedRetry,
  type StorageGetBlobReader,
  type StorageGetBlobSubject,
} from '../../probes/storage/storage-getblob-roundtrip-and-cap.ts';
import { allCompatibilityRows } from '../../registry/index.ts';
import { loadRigManifests } from '../../rigs/load.ts';
import { rig as storageBrowserRig } from '../../rigs/storage-browser.ts';
import { loadObservations } from '../../src/ledger.ts';
import { resolvedFirebaseVersion } from '../../src/package-version.ts';
import { auditProbeSessionAuthModes } from '../../src/sdk-probe-runtime.ts';
import {
  loadModularProbes,
  printModularProbePreview,
  selectModularProbes,
} from '../../src/sdk-probes.ts';
import { loadPendingRowLinkObservations } from '../../src/staged-captures.ts';
import {
  captureGetBlobOutcome,
  captureGetBytesOutcome,
  type GetBlobCallOutcome,
} from '../../src/storage-browser-client.ts';
import {
  STORAGE_BROWSER_RIG_CONFIG,
  runStorageBrowserProbesCli,
} from '../../src/storage-browser-probes.ts';
import { scrubStorageOracleRunPath } from '../../src/storage-probe-session.ts';
import { validateCompatibilityRegistry } from '../../src/validate-registry.ts';
import { surfaceDescriptors } from '../../surfaces/load.ts';

const RIG_ID = 'storage-browser';
const PROBE_ID = 'storage-getblob-roundtrip-and-cap';
const LINKED_MATRIX_ROW = 'storage#58, #59, #60';
const LINKED_ROW_IDS = ['storage#58', 'storage#59', 'storage#60'];

const OPEN_RULES = `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /{allPaths=**} {
      allow read, write: if true;
    }
  }
}`;

function buildSandboxSubject(
  storage: ReturnType<typeof getStorageSandbox>,
  runId: string,
): StorageGetBlobSubject {
  const fullPath = (subpath: string) => `pyric_oracle/${runId}/${subpath}`;
  const reader: StorageGetBlobReader = {
    readBlob(subpath, maxDownloadSizeBytes) {
      const target = ref(storage, fullPath(subpath));
      return captureGetBlobOutcome(() => {
        if (maxDownloadSizeBytes === undefined) {
          return getBlob(target);
        }
        return getBlob(target, maxDownloadSizeBytes);
      }, FirebaseError);
    },
    readBytes(subpath, maxDownloadSizeBytes) {
      const target = ref(storage, fullPath(subpath));
      return captureGetBytesOutcome(() => {
        if (maxDownloadSizeBytes === undefined) {
          return getBytes(target);
        }
        return getBytes(target, maxDownloadSizeBytes);
      }, FirebaseError);
    },
  };

  return {
    async seedPayload(subpath, bytes, contentType) {
      const target = ref(storage, fullPath(subpath));
      if (contentType === undefined) {
        await uploadBytes(target, bytes);
      } else {
        await uploadBytes(target, bytes, { contentType });
      }
      const metadata = await getMetadata(target);
      return metadata.contentType ?? null;
    },
    async withReader(_canarySubpath, run) {
      return run(reader);
    },
    scrubRunPath: (text) => scrubStorageOracleRunPath(text, runId),
  };
}

describe('storage-browser rig and linked getBlob probe', () => {
  test('registers as a linked probe owned by storage-browser and excluded from sdk-probes', async () => {
    expect(storageBrowserRig.automation).toBe('credentialed');
    expect(storageBrowserRig.probeDeclaredOwnership).toBe(true);
    expect(storageBrowserRig.safety.unattendedSafe).toBe(true);
    expect(STORAGE_BROWSER_RIG_CONFIG.rig).toBe(RIG_ID);
    expect(STORAGE_BROWSER_RIG_CONFIG.versionField).toBe('fbSdkVersion');

    expect(getBlobProbe.rig).toBe(RIG_ID);
    expect(getBlobProbe.requires).toEqual(['web-config']);
    expect(getBlobProbe.oracleTier).toBe('live-firebase-backend');
    expect(getBlobProbe.pendingRowLink).toBeUndefined();
    expect(getBlobProbe.matrixRow).toBe(LINKED_MATRIX_ROW);
    expect(getBlobProbe.rowIds).toEqual(LINKED_ROW_IDS);
    expect(auditProbeSessionAuthModes()).toEqual([]);

    const loaded = await loadModularProbes(RIG_ID);
    expect(loaded.map((entry) => entry.id)).toContain(PROBE_ID);

    const sdkLoaded = await loadModularProbes('sdk-probes');
    expect(sdkLoaded.map((entry) => entry.id)).not.toContain(PROBE_ID);

    const unfilteredIds = new Set(
      selectModularProbes(loaded, [], RIG_ID, {
        includeUncapturedStaged: false,
      }).map((entry) => entry.id),
    );
    expect(unfilteredIds.has(PROBE_ID)).toBe(true);
    expect(loadPendingRowLinkObservations().has(PROBE_ID)).toBe(false);

    const explicit = selectModularProbes(loaded, ['--probe', PROBE_ID], RIG_ID, {
      includeUncapturedStaged: false,
    });
    expect(explicit.map((entry) => entry.id)).toEqual([PROBE_ID]);

    const previewLines: string[] = [];
    printModularProbePreview({
      rig: RIG_ID,
      scriptPath: STORAGE_BROWSER_RIG_CONFIG.scriptPath,
      probes: loaded,
      log: (line) => previewLines.push(line),
    });
    expect(previewLines.some((line) => line.includes(PROBE_ID))).toBe(true);
    expect(
      previewLines.some((line) => line.includes(PROBE_ID) && line.includes('[pendingRowLink]')),
    ).toBe(false);

    const logSpy = spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await runStorageBrowserProbesCli(['--probe', PROBE_ID], {}, false);
      const printed = logSpy.mock.calls.map((args) => String(args[0] ?? '')).join('\n');
      expect(printed).toContain('[storage-browser] INERT preview');
      expect(printed).toContain(PROBE_ID);
    } finally {
      logSpy.mockRestore();
    }
  });

  test('stays manual-dispatch only and enables Chromium + capture-write WIF on ubuntu-latest', async () => {
    const captureEnv = {
      GITHUB_REF: 'refs/heads/main',
      CAPTURE_WIF_PROVIDER: 'projects/1/locations/global/workloadIdentityPools/c/providers/gh',
      CAPTURE_SA_EMAIL: 'capture-sa@example.iam.gserviceaccount.com',
    };

    const pushPlan = await planCaptureRun(
      { ...captureEnv, GITHUB_EVENT_NAME: 'push' },
      {
        stagedTargets: [
          {
            rig: RIG_ID,
            observationName: PROBE_ID,
            filterFlag: '--probe',
            filterValue: PROBE_ID,
          },
        ],
        pendingPrefixRigs: [],
      },
    );
    expect(pushPlan.shouldRun).toBe(false);
    expect(pushPlan.needsChromium).toBe(false);
    expect(pushPlan.invocations).toEqual([]);

    const dispatchPlan = await planCaptureRun({
      ...captureEnv,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      CAPTURE_RUNNER_OS: 'ubuntu-latest',
      INPUT_RIG: RIG_ID,
      INPUT_FILTER: PROBE_ID,
    });
    expect(dispatchPlan.shouldRun).toBe(true);
    expect(dispatchPlan.needsCaptureWif).toBe(true);
    expect(dispatchPlan.needsParityWif).toBe(false);
    expect(dispatchPlan.needsChromium).toBe(true);
    expect(dispatchPlan.invocations).toEqual([
      {
        rig: RIG_ID,
        script: 'packages/conformance/src/storage-browser-probes.ts',
        args: ['--write', '--probe', PROBE_ID],
        wifTier: 'capture-write',
      },
    ]);

    const macPlan = await planCaptureRun({
      ...captureEnv,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      CAPTURE_RUNNER_OS: 'macos-latest',
      INPUT_RIG: RIG_ID,
      INPUT_FILTER: PROBE_ID,
    });
    expect(macPlan.shouldRun).toBe(false);
    expect(macPlan.needsChromium).toBe(false);

    const logSpy = spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const skippedPlan = await planCaptureRun({
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_REF: 'refs/heads/main',
        INPUT_RIG: RIG_ID,
        INPUT_FILTER: PROBE_ID,
      });
      expect(skippedPlan.shouldRun).toBe(false);
      expect(skippedPlan.skippedRigs).toEqual([RIG_ID]);
    } finally {
      logSpy.mockRestore();
    }

    const rulesDiag = diagnoseCaptureFailure(
      RIG_ID,
      "Permission 'firebaserules.releases.update' denied on resource 'projects/demo-oracle'",
      { CAPTURE_SA_EMAIL: 'capture-sa@example.iam.gserviceaccount.com' },
    );
    expect(rulesDiag).toContain('roles/firebaserules.admin');

    const signBlobDiag = diagnoseCaptureFailure(
      RIG_ID,
      '403 Permission iam.serviceAccounts.signBlob denied',
      { CAPTURE_SA_EMAIL: 'capture-sa@example.iam.gserviceaccount.com' },
    );
    expect(signBlobDiag).toContain('roles/iam.serviceAccountTokenCreator');
  });

  test('validates cleanly for the committed linked observation and a simulated linked recapture', async () => {
    const rigManifests = await loadRigManifests();
    const probeFiles = listProbeFiles();
    const pendingRowLinkObservations = loadPendingRowLinkObservations();
    const currentObservations = loadObservations();

    expect(pendingRowLinkObservations.has(PROBE_ID)).toBe(false);
    const committed = currentObservations.find((obs) => obs.name === PROBE_ID);
    expect(committed?.matrixRow).toBe(LINKED_MATRIX_ROW);
    expect(committed?.rowIds).toEqual(LINKED_ROW_IDS);

    const currentProblems = validateCompatibilityRegistry({
      rows: allCompatibilityRows,
      descriptors: surfaceDescriptors,
      observations: currentObservations,
      observationExceptions,
      rigManifests,
      probeFiles,
      pendingRowLinkObservations,
    });
    expect(currentProblems).toEqual([]);

    const withoutExisting = currentObservations.filter((obs) => obs.name !== PROBE_ID);
    const simulatedRaw = {
      name: PROBE_ID,
      matrixRow: LINKED_MATRIX_ROW,
      rowIds: [...LINKED_ROW_IDS],
      description: getBlobProbe.description,
      observedAt: '2027-01-01T00:00:00.000Z',
      oracleTier: 'live-firebase-backend' as const,
      fbSdkVersion: resolvedFirebaseVersion(),
      projectId: 'demo-oracle',
      behavior: {
        roundtrip: {},
        missing: { threw: true, code: 'storage/object-not-found' },
        missingWithCap: { threw: true, code: 'storage/object-not-found' },
        maxDownloadSize: { uploadedLength: 16 },
      },
    };
    expect(() =>
      assertValidObservationEnvelope(
        `packages/conformance/observations/storage/${PROBE_ID}.json`,
        `${JSON.stringify(simulatedRaw, null, 2)}\n`,
      ),
    ).not.toThrow();

    const capturedProblems = validateCompatibilityRegistry({
      rows: allCompatibilityRows,
      descriptors: surfaceDescriptors,
      observations: [
        ...withoutExisting,
        {
          file: `${PROBE_ID}.json`,
          surfaceDir: 'storage',
          name: PROBE_ID,
          matrixRow: LINKED_MATRIX_ROW,
          rowIds: [...LINKED_ROW_IDS],
          observedAt: simulatedRaw.observedAt,
          oracleTier: simulatedRaw.oracleTier,
          fbSdkVersion: simulatedRaw.fbSdkVersion,
          behavior: simulatedRaw.behavior,
          raw: simulatedRaw,
        },
      ],
      observationExceptions,
      rigManifests,
      probeFiles,
      pendingRowLinkObservations,
    });
    expect(capturedProblems).toEqual([]);
  }, 30_000);

  test('observes all storage#58, #59, and #60 arms deterministically against pyric/storage', async () => {
    const sandbox = initializeSandbox({});
    try {
      const storage = getStorageSandbox(sandbox, {
        dbName: `pyric-getblob-probe-${Math.random().toString(36).slice(2, 10)}`,
        rules: OPEN_RULES,
      });
      const first = await observeStorageGetBlobRoundtripAndCap(
        buildSandboxSubject(storage, 'st_run_alpha'),
      );
      const second = await observeStorageGetBlobRoundtripAndCap(
        buildSandboxSubject(storage, 'st_run_beta'),
      );
      expect(first).toEqual(second);

      const serialized = JSON.stringify(first);
      expect(serialized).not.toContain('st_run_alpha');
      expect(serialized).not.toContain('st_run_beta');

      const roundtrip = first.roundtrip as Record<
        string,
        {
          uploadedLength: number;
          storedContentType: string | null;
          typeMatchesMetadata: boolean;
          blob: GetBlobCallOutcome;
        }
      >;
      expect(roundtrip.typedImage?.uploadedLength).toBe(8);
      expect(roundtrip.typedImage?.storedContentType).toBe('image/png');
      expect(roundtrip.typedImage?.blob).toMatchObject({
        threw: false,
        isBlob: true,
        size: 8,
        type: 'image/png',
        bytes: [137, 80, 78, 71, 13, 10, 26, 10],
      });
      expect(roundtrip.typedImage?.typeMatchesMetadata).toBe(true);
      expect(roundtrip.typedText?.uploadedLength).toBe(10);
      expect(roundtrip.typedText?.blob.isBlob).toBe(true);
      expect(roundtrip.typedText?.blob.bytes).toEqual([
        ...new TextEncoder().encode('hello blob'),
      ]);
      expect(roundtrip.defaultContentType?.storedContentType).toBe('application/octet-stream');
      expect(roundtrip.defaultContentType?.blob).toMatchObject({
        threw: false,
        isBlob: true,
        size: 4,
        bytes: [10, 20, 30, 40],
      });
      expect(roundtrip.defaultContentType?.blob.type).toBe('application/octet-stream');
      expect(roundtrip.defaultContentType?.typeMatchesMetadata).toBe(true);

      const missing = first.missing as GetBlobCallOutcome;
      const missingWithCap = first.missingWithCap as GetBlobCallOutcome;
      for (const arm of [missing, missingWithCap]) {
        expect(arm.threw).toBe(true);
        expect(arm.threwSynchronously).toBe(false);
        expect(arm.code).toBe('storage/object-not-found');
        // pyric/storage throws StorageError (plain Error subclass, storage#105);
        // upstream firebase/storage throws FirebaseError, tested below.
        expect(arm.errorName).toBe('StorageError');
        expect(arm.isFirebaseError).toBe(false);
        expect(arm.message).toContain('pyric_oracle/<runId>/getblob/nonexistent.bin');
        expect(arm.isBlob).toBe(false);
      }

      const caps = first.maxDownloadSize as Record<string, unknown>;
      expect(caps.uploadedLength).toBe(16);
      expect(caps.storedContentType).toBe('application/octet-stream');
      const expectedArms: Array<[string, number, string]> = [
        ['unbounded', 16, 'application/octet-stream'],
        ['zeroMax0', 0, ''],
        ['truncatedMax6', 6, ''],
        ['exactMax16', 16, ''],
        ['aboveMax32', 16, ''],
      ];
      for (const [key, expectedLen, expectedType] of expectedArms) {
        const arm = caps[key] as { blob: GetBlobCallOutcome; bytesMatchGetBytes: boolean };
        expect(arm.blob.threw).toBe(false);
        expect(arm.blob.isBlob).toBe(true);
        expect(arm.blob.size).toBe(expectedLen);
        expect(arm.blob.type).toBe(expectedType);
        expect(arm.bytesMatchGetBytes).toBe(true);
      }
    } finally {
      sandbox.dispose();
    }
  });

  test('seeds before opening reader, captures empty sliced blob.type and sync throws, and handles unauthorized retries', async () => {
    const order: string[] = [];
    const store = new Map<string, { bytes: Uint8Array<ArrayBuffer>; type: string }>();
    const subject: StorageGetBlobSubject = {
      async seedPayload(subpath, bytes, contentType) {
        order.push(`seed:${subpath}`);
        const type = contentType ?? 'application/octet-stream';
        store.set(subpath, { bytes: new Uint8Array(bytes), type });
        return type;
      },
      async withReader(canarySubpath, run) {
        order.push(`reader:${canarySubpath}`);
        return run({
          readBlob(subpath, maxDownloadSizeBytes) {
            return captureGetBlobOutcome(async () => {
              const entry = store.get(subpath);
              if (!entry) {
                throw new FirebaseError('storage/object-not-found', `missing ${subpath}`);
              }
              const blob = new Blob([entry.bytes], { type: entry.type });
              if (maxDownloadSizeBytes !== undefined) {
                // Mirror browser File API Blob.slice(0, n), which clears .type to ''
                // (Bun's Blob.slice retains the source type when contentType is omitted).
                return new Blob([entry.bytes.slice(0, maxDownloadSizeBytes)], { type: '' });
              }
              return blob;
            }, FirebaseError);
          },
          readBytes(subpath, maxDownloadSizeBytes) {
            return captureGetBytesOutcome(async () => {
              const entry = store.get(subpath);
              if (!entry) {
                throw new FirebaseError('storage/object-not-found', `missing ${subpath}`);
              }
              const buf = entry.bytes.slice().buffer;
              if (maxDownloadSizeBytes !== undefined) {
                return buf.slice(0, maxDownloadSizeBytes);
              }
              return buf;
            }, FirebaseError);
          },
        });
      },
      scrubRunPath: (text) => text,
    };

    const observed = await observeStorageGetBlobRoundtripAndCap(subject);
    expect(order).toEqual([
      'seed:getblob/item.png',
      'seed:getblob/item.txt',
      'seed:getblob/untyped.bin',
      'seed:getblob/payload.bin',
      'reader:getblob/payload.bin',
    ]);
    const caps = observed.maxDownloadSize as Record<string, { blob: GetBlobCallOutcome }>;
    expect(caps.unbounded?.blob.type).toBe('application/octet-stream');
    expect(caps.zeroMax0?.blob.type).toBe('');
    expect(caps.truncatedMax6?.blob.type).toBe('');
    expect(caps.exactMax16?.blob.type).toBe('');
    expect(caps.aboveMax32?.blob.type).toBe('');

    const syncBlob = await captureGetBlobOutcome(() => {
      throw new FirebaseError('storage/invalid-root-operation', 'root');
    }, FirebaseError);
    expect(syncBlob.threwSynchronously).toBe(true);
    expect(syncBlob.isFirebaseError).toBe(true);

    const syncBytes = await captureGetBytesOutcome(() => {
      throw new FirebaseError('storage/invalid-root-operation', 'root');
    }, FirebaseError);
    expect(syncBytes.threwSynchronously).toBe(true);
    expect(syncBytes.isFirebaseError).toBe(true);

    const queued = [
      { threw: true, code: 'storage/unauthorized', attempt: 1 },
      { threw: false, code: null, attempt: 2 },
    ];
    const recovered = await readWithTransientUnauthorizedRetry(
      async () => queued.shift()!,
      { maxAttempts: 3, retryDelayMs: 0 },
    );
    expect(recovered).toEqual({ threw: false, code: null, attempt: 2 });

    let persistentCalls = 0;
    const persistent = await readWithTransientUnauthorizedRetry(
      async () => {
        persistentCalls += 1;
        return { threw: true, code: 'storage/unauthorized', attempt: persistentCalls };
      },
      { maxAttempts: 2, retryDelayMs: 0 },
    );
    expect(persistent).toEqual({ threw: true, code: 'storage/unauthorized', attempt: 2 });

    let thrownCalls = 0;
    await expect(
      readWithTransientUnauthorizedRetry(
        async () => {
          thrownCalls += 1;
          throw Object.assign(new Error('cors blocked'), { code: 'storage/retry-limit-exceeded' });
        },
        { maxAttempts: 3, retryDelayMs: 0 },
      ),
    ).rejects.toThrow(/cors blocked/);
    expect(thrownCalls).toBe(1);
  });
});
