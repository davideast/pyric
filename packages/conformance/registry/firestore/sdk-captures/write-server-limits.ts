import { IN_PAGE, SERVED, row } from './section.ts';

export default row({
  order: 80,
  featureKeys: ['setDoc', 'updateDoc', 'addDoc', 'writeBatch', 'runTransaction'],
  api: 'setDoc past the documented write limits',
  behavior: 'setDoc/updateDoc/batch/transaction writes fail asynchronously with `invalid-argument` past the server write limits (1 MiB docs including post-update and merged state, reserved or 1,501-byte ids and field names, 501 transforms, 26 nested maps) while accepting values at the limits, and invalid client payloads (undefined, nested arrays, custom/Map instances, functions and symbols, unallowed bigint, empty or `__x__` keys, deleteField without merge, sentinels in arrays, non-object data, `maxAttempts < 1`) throw synchronously with SDK `invalid-argument` codes and messages across in-page, SharedWorker, and Node-hosted planes before any frame is posted. FW-1, FW-2, FW-14, FP-14, FP-15.',
  evidence: '`oracle:firestore-write-server-limits` and `oracle:firestore-write-map-depth-limit`, replayed in-page and over the SharedWorker and Node-hosted planes; `unit:write-validation.test.ts` (including upstream `firebase/firestore` differential), `cli:serve/worker/client/firestore-write-validation-and-refs.test.ts`, and `test/apps/client-sdk-under-register` sync function-write probes on page and Node host.',
  risk: ['error-code'],
  riskScore: 2,
  riskReasons: ['asserts Firebase error code(s): `invalid-argument`'],
  oracleObservations: ['firestore-write-server-limits', 'firestore-write-map-depth-limit'],
  conformanceTests: [
    `${IN_PAGE}/firestore-write-server-limits.test.ts`,
    `${IN_PAGE}/firestore-write-map-depth-limit.test.ts`,
    `${SERVED}/firestore-write-server-limits.test.ts`,
    'packages/pyric/test/firestore/write-validation.test.ts',
    'packages/cli/test/serve/worker/client/firestore-write-validation-and-refs.test.ts',
  ],
});
