import { row } from './section.ts';

export default row({
  order: 40,
  automation: "oracle-backed",
  behavior: "Passing both `merge` and `mergeFields`: `{ merge: true, mergeFields }` applies `merge: true` (short-circuiting `mergeFields` before per-entry validation), whereas `{ merge: false, mergeFields }` applies `mergeFields` (matching `firebase/firestore` `parseSetData` order; FW-5)",
  evidence: "`unit:sandbox-target.test.ts`, `unit:merge-and-pending-timestamps.test.ts`, `unit:firestore-merge-and-pending-timestamps.test.ts`, `oracle:firestore-setdoc-both-merge-and-mergefields`",
  oracleObservations: ["firestore-setdoc-both-merge-and-mergefields"],
  conformanceTests: ["packages/pyric/test/firestore/sandbox-target.test.ts", "packages/pyric/test/firestore/merge-and-pending-timestamps.test.ts", "packages/cli/test/serve/worker/firestore-merge-and-pending-timestamps.test.ts", "packages/pyric/test/firestore/oracle-captures/firestore-setdoc.test.ts", "packages/cli/test/serve/worker/oracle-captures/firestore-setdoc.test.ts"],
});
