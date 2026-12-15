import type { FirebaseOptions } from 'firebase/app';
import type { Probe } from '../../rigs/types.ts';
import { loadOracleServiceAccount, oracleAccessToken } from '../../src/oracle-credential.ts';
import {
  OracleRulesSession,
  runWithOracleRulesRestored,
  type OracleRulesTarget,
} from '../../src/oracle-rules-session.ts';
import { installOracleSignalRestoreGuard } from '../../src/oracle-signal-restore.ts';
import { resolveProbeWebConfig } from '../../src/sdk-probe-runtime.ts';
import { resolveProbeStorageBucket } from '../../src/storage-probe-session.ts';
import {
  retryOnStorageUnauthorized,
  waitForStorageRulesPropagation,
  type RetryStorageUnauthorizedOptions,
  type StorageRulesPropagationOptions,
} from '../../src/storage-rules-propagation.ts';

const FIREBASE_MANAGEMENT_SCOPE = 'https://www.googleapis.com/auth/firebase';

interface RootListRefEntry {
  fullPath: string;
  name: string;
  parentFullPath: string | null;
}

interface StorageRootListAllSnapshot {
  rootFullPath: string;
  rootName: string;
  rootParentIsNull: boolean;
  items: RootListRefEntry[];
  prefixes: RootListRefEntry[];
  nextPageTokenIsUndefined: boolean;
}

export interface StorageListAllRootSubject {
  rootItemName: string;
  rootPrefixName: string;
  nestedChildFullPath: string;
  seedAndListRoot(): Promise<StorageRootListAllSnapshot>;
}

function isSortedByCodeUnits(values: readonly string[]): boolean {
  for (let i = 1; i < values.length; i += 1) {
    const prev = values[i - 1] ?? '';
    const curr = values[i] ?? '';
    if (prev > curr) {
      return false;
    }
  }
  return true;
}

export async function observeStorageListAllRootRef(
  subject: StorageListAllRootSubject,
): Promise<Record<string, unknown>> {
  const snapshot = await subject.seedAndListRoot();
  const containsSeededRootItem = snapshot.items.some(
    (entry) =>
      entry.fullPath === subject.rootItemName &&
      entry.name === subject.rootItemName &&
      entry.parentFullPath === '',
  );
  const containsSeededRootPrefix = snapshot.prefixes.some(
    (entry) =>
      entry.fullPath === subject.rootPrefixName &&
      entry.name === subject.rootPrefixName &&
      entry.parentFullPath === '',
  );
  const nestedChildExcludedFromRootItems = !snapshot.items.some(
    (entry) => entry.fullPath === subject.nestedChildFullPath || entry.fullPath.includes('/'),
  );
  const itemPaths = snapshot.items.map((entry) => entry.fullPath);
  const prefixPaths = snapshot.prefixes.map((entry) => entry.fullPath);

  return {
    rootFullPath: snapshot.rootFullPath,
    rootName: snapshot.rootName,
    rootParentIsNull: snapshot.rootParentIsNull,
    containsSeededRootItem,
    containsSeededRootPrefix,
    nestedChildExcludedFromRootItems,
    itemsSortedLexicographically: isSortedByCodeUnits(itemPaths),
    prefixesSortedLexicographically: isSortedByCodeUnits(prefixPaths),
    nextPageTokenIsUndefined: snapshot.nextPageTokenIsUndefined,
  };
}

export function rootListOracleTarget(bucketId: string, runId: string, uid: string): OracleRulesTarget {
  const marker = `@pyric/oracle/storage-root-list/${runId}`;
  const scopedBlock = `    // ${marker}
    match /{allPaths=**} {
      allow list: if request.auth != null && request.auth.uid == '${uid}';
    }
    match /pyric_oracle_root_${runId}.bin {
      allow read, write: if request.auth != null && request.auth.uid == '${uid}';
    }
    match /pyric_oracle_root_${runId}/{allPaths=**} {
      allow read, write: if request.auth != null && request.auth.uid == '${uid}';
    }
    match /pyric_oracle_root_${runId}-dash/{allPaths=**} {
      allow read, write: if request.auth != null && request.auth.uid == '${uid}';
    }`;
  return {
    service: 'Storage',
    release: `firebase.storage/${bucketId}`,
    rulesFileName: 'storage.rules',
    marker,
    freshRules: `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
${scopedBlock}
  }
}
`,
    insertAfter: /(match\s+\/b\/\{bucket\}\/o\s*\{)/,
    insertAfterDescription: '`match /b/{bucket}/o`',
    block: `\n${scopedBlock}\n`,
  };
}

export interface StorageListAllRootLiveOps {
  rootItemName: string;
  rootPrefixName: string;
  nestedChildFullPath: string;
  checkCanary(): Promise<void>;
  uploadRootItem(): Promise<void>;
  uploadNestedChild(): Promise<void>;
  uploadDashNestedChild(): Promise<void>;
  listRoot(): Promise<StorageRootListAllSnapshot>;
}

/**
 * Waits for the freshly deployed per-run root-list Storage ruleset to settle
 * across backend servers, then runs the seed uploads and root listing with
 * bounded retries on `storage/unauthorized`.
 */
export async function runStorageListAllRootLiveBody(
  ops: StorageListAllRootLiveOps,
  propagationOptions: Omit<StorageRulesPropagationOptions, 'label'> = {},
  retryOptions: RetryStorageUnauthorizedOptions = {},
): Promise<Record<string, unknown>> {
  await waitForStorageRulesPropagation(
    () => ops.checkCanary(),
    {
      ...propagationOptions,
      label: 'storage-listall-root-ref',
    },
  );

  return await observeStorageListAllRootRef({
    rootItemName: ops.rootItemName,
    rootPrefixName: ops.rootPrefixName,
    nestedChildFullPath: ops.nestedChildFullPath,
    async seedAndListRoot() {
      await retryOnStorageUnauthorized(() => ops.uploadRootItem(), retryOptions);
      await retryOnStorageUnauthorized(() => ops.uploadNestedChild(), retryOptions);
      await retryOnStorageUnauthorized(() => ops.uploadDashNestedChild(), retryOptions);
      return await retryOnStorageUnauthorized(() => ops.listRoot(), retryOptions);
    },
  });
}

export const probe: Probe = {
  rig: 'sdk-probes',
  requires: ['web-config'],
  matrixRow: 'storage#75',
  rowIds: ['storage#75'],
  description:
    'firebase/storage listAll(ref(storage)) on the root reference: observes bucket-root listing returning direct root items and top-level prefixes without recursing into nested children.',
  async observe() {
    const [
      { deleteApp, initializeApp },
      { deleteUser, getAuth },
      storageSdk,
      { signInOracleClientAuth },
    ] = await Promise.all([
      import('firebase/app'),
      import('firebase/auth'),
      import('firebase/storage'),
      import('../../src/oracle-run-auth-session.ts'),
    ]);

    const sa = await loadOracleServiceAccount();
    const webConfig = await resolveProbeWebConfig(sa);
    const storageBucket = resolveProbeStorageBucket(webConfig);
    const runId = `st_root_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

    const session = new OracleRulesSession({
      projectId: sa.project_id,
      accessToken: () => oracleAccessToken(sa, FIREBASE_MANAGEMENT_SCOPE),
    });
    const detachSignals = installOracleSignalRestoreGuard('[sdk-probes]', () =>
      session.restoreAll(),
    );

    const appOptions: FirebaseOptions = {
      ...(webConfig as FirebaseOptions),
      storageBucket,
    };
    const clientApp = initializeApp(appOptions, `sdk-probe-storage-root-list-${runId}`);
    const clientAuth = getAuth(clientApp);
    const storage = storageSdk.getStorage(clientApp);

    const rootPrefixName = `pyric_oracle_root_${runId}`;
    const rootItemName = `${rootPrefixName}.bin`;
    const nestedChildFullPath = `${rootPrefixName}/nested/child.bin`;
    const dashNestedChildFullPath = `${rootPrefixName}-dash/nested/child.bin`;
    const rootItemRef = storageSdk.ref(storage, rootItemName);
    const nestedChildRef = storageSdk.ref(storage, nestedChildFullPath);
    const dashNestedChildRef = storageSdk.ref(storage, dashNestedChildFullPath);

    try {
      return await runWithOracleRulesRestored(session, async () => {
        await signInOracleClientAuth(clientAuth, sa, `storage-root-list-${runId}`);
        let rulesDeployed = false;
        try {
          let uid = '';
          if (clientAuth.currentUser !== null) {
            uid = clientAuth.currentUser.uid;
          }
          if (!/^[A-Za-z0-9_-]+$/.test(uid)) {
            throw new Error('unexpected characters in oracle client uid');
          }
          await session.deploy(rootListOracleTarget(storageBucket, runId, uid));
          rulesDeployed = true;

          const rootRef = storageSdk.ref(storage);
          return await runStorageListAllRootLiveBody({
            rootItemName,
            rootPrefixName,
            nestedChildFullPath,
            async checkCanary() {
              await storageSdk.uploadBytes(rootItemRef, new Uint8Array([0x41]));
              await storageSdk.getMetadata(rootItemRef);
              await storageSdk.list(rootRef, { maxResults: 1 });
            },
            async uploadRootItem() {
              await storageSdk.uploadBytes(rootItemRef, new Uint8Array([0x41]));
            },
            async uploadNestedChild() {
              await storageSdk.uploadBytes(nestedChildRef, new Uint8Array([0x42, 0x43]));
            },
            async uploadDashNestedChild() {
              await storageSdk.uploadBytes(dashNestedChildRef, new Uint8Array([0x44]));
            },
            async listRoot() {
              const res = await storageSdk.listAll(rootRef);
              return {
                rootFullPath: rootRef.fullPath,
                rootName: rootRef.name,
                rootParentIsNull: rootRef.parent === null,
                items: res.items.map((item) => {
                  let parentFullPath: string | null = null;
                  if (item.parent !== null) {
                    parentFullPath = item.parent.fullPath;
                  }
                  return {
                    fullPath: item.fullPath,
                    name: item.name,
                    parentFullPath,
                  };
                }),
                prefixes: res.prefixes.map((prefix) => {
                  let parentFullPath: string | null = null;
                  if (prefix.parent !== null) {
                    parentFullPath = prefix.parent.fullPath;
                  }
                  return {
                    fullPath: prefix.fullPath,
                    name: prefix.name,
                    parentFullPath,
                  };
                }),
                nextPageTokenIsUndefined: res.nextPageToken === undefined,
              };
            },
          });
        } finally {
          if (rulesDeployed) {
            await storageSdk.deleteObject(rootItemRef).catch(() => undefined);
            await storageSdk.deleteObject(nestedChildRef).catch(() => undefined);
            await storageSdk.deleteObject(dashNestedChildRef).catch(() => undefined);
          }
          if (clientAuth.currentUser) {
            await deleteUser(clientAuth.currentUser).catch(() => undefined);
          }
        }
      });
    } finally {
      await deleteApp(clientApp).catch(() => undefined);
      detachSignals();
    }
  },
};
