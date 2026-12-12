import { row } from './section.ts';

export default row({
  order: 30,
  featureKeys: ["getDocFromServer","getDocsFromServer"],
  api: "getDocFromServer / getDocsFromServer",
  behavior: "Returns live server snapshots (`fromCache: false`) when online and rejects with `unavailable` when network is disabled via `disableNetwork(db)` across in-page, SharedWorker, and Node-hosted planes",
  status: "conforms",
  evidence: "`unit:firestore/tier1-cache-init-align.test.ts`, `unit:firestore/offline-cache.test.ts`, `unit:cli/served-offline.test.ts`, oracle: `firestore-refequal-and-aggregate-equality.json`",
  automation: "oracle-backed",
  oracleObservations: ["firestore-refequal-and-aggregate-equality"],
  conformanceTests: ["packages/pyric/test/firestore/tier1-cache-init-align.test.ts","packages/pyric/test/firestore/offline-cache.test.ts","packages/cli/test/serve/worker/served-offline.test.ts","packages/pyric/test/firestore/oracle-captures/firestore-txn-batch-equality-classes.test.ts","packages/cli/test/serve/worker/oracle-captures/firestore-txn-batch-equality-classes.test.ts"],
});
