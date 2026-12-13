import { IN_PAGE, row } from './section.ts';

export default row({
  order: 90,
  featureKeys: ['writeBatch', 'runTransaction'],
  api: 'writeBatch / runTransaction: delete then update of one doc',
  behavior: 'A batch or transaction that deletes and then updates one doc fails with `invalid-argument` before rules and leaves the doc unchanged, as production does; write-then-create (`set`/`update`/`create` then `create`, exact prod message uncaptured) is likewise rejected as `invalid-argument` per standard precondition-vs-projected-existence ordering (#1382). Set then update and update then delete commit. The capture refuted hunt finding FW-19.',
  evidence: '`oracle:firestore-delete-then-update-same-commit`, `unit:a11-atomic-same-path-collapse.test.ts`, and `unit:firestore-atomic-same-path-collapse.test.ts` for served `batchCommit`.',
  risk: ['error-code', 'atomicity'],
  riskScore: 3,
  riskReasons: ['asserts Firebase error code(s): `invalid-argument`', 'asserts transaction/batch atomicity'],
  oracleObservations: ['firestore-delete-then-update-same-commit'],
  conformanceTests: [
    `${IN_PAGE}/firestore-delete-then-update-same-commit.test.ts`,
    'packages/pyric/test/sandbox/firestore/ledger/a11-atomic-same-path-collapse.test.ts',
    'packages/cli/test/serve/worker/firestore-atomic-same-path-collapse.test.ts',
  ],
});
