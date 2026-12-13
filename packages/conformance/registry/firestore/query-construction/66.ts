import { row } from './section.ts';

export default row({
  order: 170,
  featureKeys: ["query"],
  behavior: "Index validation against `firestore.indexes.json` — when configured on the sandbox or project (including firebase.json / absent-block default discovery and hot reload), missing composite, collection-group, and exempted single-field indexes reject with `failed-precondition` matching production server-side validation; without an attached config, queries still run and warn once per shape.",
  status: "conforms",
  evidence: "`oracle:firestore-query-composite-index-required` unpinned across in-page, worker, and hosted planes; `unit:aggregate-semantics.test.ts`, `unit:query-index-analysis.test.ts`, and `test/apps/client-sdk-under-register` (FL-30).",
  risk: ["specific-value","error-code"],
  riskScore: 5,
  riskReasons: ["asserts 1 specific value(s)","asserts Firebase error code(s): `failed-precondition`"],
  automation: "oracle-backed",
  oracleObservations: ["firestore-query-composite-index-required"],
  conformanceTests: [
    "packages/pyric/test/firestore/oracle-captures/firestore-query-composite-index-required.test.ts",
    "packages/cli/test/serve/worker/oracle-captures/firestore-served-surface.test.ts",
    "packages/pyric/test/firestore/aggregate-semantics.test.ts",
    "packages/pyric/test/firestore/query-index-analysis.test.ts",
  ],
});
