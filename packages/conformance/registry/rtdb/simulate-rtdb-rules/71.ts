import { row } from './section.ts';

export default row({
  order: 130,
  behavior: "Simulator's allow/deny decision matches the real RTDB rules engine for the same `{ rules, mockData, auth, operation, path, newData }` tuple",
  status: "conforms",
  evidence: "oracle: `packages/conformance/observations/rtdb/rtdb-simulator-vs-prod-agreement.json` - 8 test rules x 29 (rule, op) tuples; 28 agreements, 1 disagreement at capture time (`r4-validate-structure`: the simulator did not evaluate `.validate` on writes). The `.validate` walk is now implemented (`src/rules/rtdb/simulation/handler.ts`, reached from all backend write sites; grammar array-literals + `hasChildren(keys)` fixed alongside), closing the recorded disagreement - replayed as prod-conforming denial in `oracle-conformance.test.ts`. The frozen capture documents the historical divergence. Extended in #1262: `rtdbRules(...).simulate` and `.explain` directly inside `@pyric/rules` (`packages/rules/src/api/rtdb-case-validation.ts` backed by shared `packages/rules/src/rtdb/data/write-validation.ts`) refuse SDK-invalid written data (invalid keys, `NaN`, `+-Infinity`, `undefined`, functions, `.value` beside actual children, and 768-byte/32-depth/10 MiB limits) as `UNSUPPORTED` with the SDK's exact error text across `write`, `validate`, `update`, and `updates`, verified across `@pyric/rules`, `pyric/rules`, CLI/MCP `rules.simulate`, `rtdb_simulate_access`, Studio re-run, and `pyric rules simulate` (`packages/rules/test/rtdb/case-validation.test.ts`, `packages/pyric/test/rules/rtdb/case-validation.test.ts`, `packages/cli/test/bridge/surface/rules-simulate-database-cases.test.ts`, `packages/cli/test/rtdb/simulate-access.test.ts`, `packages/studio/src/features/rules-debug/rtdb-rerun-write-validation.test.ts`, `test/apps/rtdb-verify-reads-and-denials/scenario.ts`).",
  risk: ["specific-field"],
  riskScore: 1,
  riskReasons: ["asserts a specific field/property value"],
  automation: "oracle-backed",
  oracleObservations: ["rtdb-simulator-vs-prod-agreement"],
  conformanceTests: [
    "packages/pyric/test/database/oracle-conformance.test.ts",
    "packages/rules/test/rtdb/case-validation.test.ts",
    "packages/pyric/test/rules/rtdb/case-validation.test.ts",
    "packages/cli/test/bridge/surface/rules-simulate-database-cases.test.ts",
    "packages/cli/test/rtdb/simulate-access.test.ts",
    "packages/studio/src/features/rules-debug/rtdb-rerun-write-validation.test.ts",
    "test/apps/rtdb-verify-reads-and-denials/scenario.ts",
  ],
});
