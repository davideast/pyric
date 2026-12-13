import { row } from './section.ts';

export default row({
  order: 40,
  behavior: "Throws `FirebaseError('permission-denied')` on rule denial inside the transaction (the inner write's denial — not a generic `aborted`). Same-path queued writes share per-document collapse with batches at commit: rules evaluate once per path under the net verb and rolled-back writes leave prior state intact (#1382). Sandbox throws `FirestoreCompatError` with the same `code: 'permission-denied'`",
  status: "conforms",
  evidence: "`unit:sandbox-target.test.ts` (writes-reject branch), `unit:a11-atomic-same-path-collapse.test.ts`, `unit:atomic-same-path-collapse.test.ts`, `unit:firestore-atomic-same-path-collapse.test.ts`, oracle: `packages/conformance/observations/firestore/firestore-transaction-rules-denied-error.json` (prod throws `FirebaseError` with `code: 'permission-denied'`, NOT `aborted`; the inner callback ran once and the rules-rejected write surfaces as a regular permission-denied at commit)",
  risk: ["error-code","specific-field","atomicity","rules-denial"],
  riskScore: 8,
  riskReasons: ["asserts Firebase error code(s): `aborted`, `aborted`","asserts a specific field/property value","asserts transaction/batch atomicity","asserts rules-denial behavior"],
  automation: "oracle-backed",
  oracleObservations: ["firestore-transaction-rules-denied-error"],
  conformanceTests: [
    "packages/pyric/test/firestore/sandbox-target.test.ts",
    "packages/pyric/test/sandbox/firestore/ledger/a11-atomic-same-path-collapse.test.ts",
    "packages/pyric/test/firestore/atomic-same-path-collapse.test.ts",
    "packages/cli/test/serve/worker/firestore-atomic-same-path-collapse.test.ts",
  ],
});
