import { row } from './section.ts';

export default row({
  order: 20,
  behavior: "`batch.commit()` applies all queued writes atomically — success path commits all queued mutations together; failure path (one write violating rules) rejects the **whole** batch with no partial application. Same-path multi-writes collapse per document before rules run: net deletes evaluate `allow delete` only (e.g. `set`/`create`/`update` then `delete`), `delete` then `set`/`create` evaluates collapsed `update` or `create` from pre-commit existence, and `create`-/`update`-first net writes retain their precondition verb with `request.resource` and `getAfter` on the final projection (A11 refuted, #1382; live oracle capture for the allow-delete/deny-create matrix deferred to follow-up).",
  evidence: "`unit:sandbox-target.test.ts`, oracle: `packages/conformance/observations/firestore/firestore-row-96-batch-commit-atomic.json` — success path: a batch with `set` (fresh doc), `update` (existing doc), and `delete` (existing doc) all land in a single commit (`allApplied: true`). Failure path: a batch with one write targeting a path **outside** `pyric_oracle/*` rejects with `code: 'permission-denied'` and leaves the would-have-set doc absent and the would-have-updated doc at its original value (`noPartialApply: true`) — atomicity verified end-to-end. `unit:a11-atomic-same-path-collapse.test.ts`, `unit:atomic-same-path-collapse.test.ts`, `unit:atomic-update-then-delete.test.ts`, and `unit:firestore-atomic-same-path-collapse.test.ts` cover same-path collapsed rule verbs across in-page, SharedWorker, and Node-hosted planes.",
  risk: ["specific-field","sentinel","atomicity","rules-denial"],
  riskScore: 7,
  riskReasons: ["asserts a specific field/property value","asserts sentinel or atomic transform semantics","asserts transaction/batch atomicity","asserts rules-denial behavior"],
  automation: "oracle-backed",
  oracleObservations: ["firestore-row-96-batch-commit-atomic"],
  conformanceTests: [
    "packages/pyric/test/firestore/sandbox-target.test.ts",
    "packages/pyric/test/sandbox/firestore/ledger/a11-atomic-same-path-collapse.test.ts",
    "packages/pyric/test/firestore/atomic-same-path-collapse.test.ts",
    "packages/pyric/test/firestore/atomic-update-then-delete.test.ts",
    "packages/cli/test/serve/worker/firestore-atomic-same-path-collapse.test.ts",
  ],
});
