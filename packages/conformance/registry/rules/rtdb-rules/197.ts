import { row } from './section.ts';

export default row({
  order: 540,
  featureKeys: [],
  behavior: "`rtdbRules.fromFirebaseJson(firebaseJsonPath, options?)` loads one ruleset per RTDB instance from `firebase.json` (including array entries, `.firebaserc` deploy targets, legacy `<projectId>` default names, and single-database configs). Simulator cases may name an `instance` by name, database URL, or `default`, pass per-instance `data.instances` trees so `root` and `data` read only the case's instance, and receive `UNSUPPORTED` when naming an instance with no configured rules or conflicting instance keys",
  status: "conforms",
  evidence: "`unit:rules/rtdb/multi-instance.test.ts` pins per-instance `root`/`data` isolation on reads, writes, and updates, trace and `explainCase` instance labels, case `instance` resolution by name (case-insensitive), database URL, or `default`, `rtdbRules.fromFirebaseJson` loading single-object, multi-instance array, and `.firebaserc` deploy-target configs, per-file `lint()` and `coverage` reporting, and `UNSUPPORTED` verdicts when a case or `data.instances` names an unconfigured or invalid instance. `unit:rules/rtdb/legacy-default-instance.test.ts` pins `<projectId>` and `https://<projectId>.firebaseio.com` resolving to the default instance and its `data.instances` tree (#1062). `unit:rules/api/rtdb-instance-case.test.ts` pins `UNSUPPORTED` for duplicate aliases naming the same instance in `data.instances`, and `unit:rules/api/rtdb-firebase-json.test.ts` pins empty `projectId` handling. Multi-instance rules simulation is Pyric offline simulator tooling: production RTDB exposes no multi-instance rules simulator API, so there is no production observation to replay (per-instance production isolation is observed separately on `rtdb-modular#MI1`..`MI7`).",
  automation: "sandbox-only",
  queryable: false,
  exceptionReason: "offline simulator tooling; production RTDB exposes no multi-instance rules simulator API",
  conformanceTests: [
    "packages/rules/test/rtdb/multi-instance.test.ts",
    "packages/rules/test/rtdb/legacy-default-instance.test.ts",
    "packages/rules/test/api/rtdb-instance-case.test.ts",
    "packages/rules/test/api/rtdb-firebase-json.test.ts",
  ],
});
