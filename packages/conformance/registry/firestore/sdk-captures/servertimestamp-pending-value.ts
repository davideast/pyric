import { IN_PAGE, SERVED, row } from './section.ts';

export default row({
  order: 120,
  featureKeys: ['serverTimestamp', 'onSnapshot'],
  api: 'serverTimestamp() read from the pending local echo',
  behavior: 'A pending `serverTimestamp()` local echo reports `hasPendingWrites` true and reads `null` by default (`none`), a `Timestamp` under `estimate`, and the prior field value under `previous` across in-page, SharedWorker, and Node-hosted planes, including non-merge `setDoc` over an existing document and consecutive offline or multi-op atomic writes (untouched pending paths persist, chained `serverTimestamp()` unwraps to the pre-pending value, overwritten/deleted paths clear). FW-10, #1355, #1367.',
  evidence: '`oracle:firestore-servertimestamp-pending-echo`, replayed in-page and over the SharedWorker and Node-hosted planes, plus `unit:merge-and-pending-timestamps.test.ts` and `unit:firestore-merge-and-pending-timestamps.test.ts` for non-merge/offline-chain/batch shapes.',
  risk: ['listener', 'specific-value'],
  riskScore: 3,
  riskReasons: ['asserts listener semantics', 'asserts serverTimestamps option values'],
  oracleObservations: ['firestore-servertimestamp-pending-echo'],
  conformanceTests: [
    `${IN_PAGE}/firestore-servertimestamp-pending-echo.test.ts`,
    `${SERVED}/firestore-servertimestamp-pending-echo.test.ts`,
    'packages/pyric/test/firestore/merge-and-pending-timestamps.test.ts',
    'packages/cli/test/serve/worker/firestore-merge-and-pending-timestamps.test.ts',
  ],
});
