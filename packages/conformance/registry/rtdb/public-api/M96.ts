import { row } from './section.ts';

export default row({
  order: 1090,
  featureKeys: ['onValue', 'onChildAdded', 'onChildChanged', 'onChildRemoved', 'onChildMoved', 'get'],
  behavior:
    '`/.info/*` client listeners (`onValue`, `onChildAdded`, `onChildChanged`, `onChildRemoved`, `onChildMoved`) bypass security rules for unauthenticated and authenticated clients even under root `.read: false, .write: false` (delivering `.info/connected`, `.info/serverTimeOffset`, `.info`, and `null` for unknown keys), while one-shot `get()` rejects with `Invalid token in path`, writes fail as read-only, REST `/.info/*.json` returns HTTP 400, and `".info"` is rejected as a rules key',
  status: 'conforms',
  evidence:
    'Oracle `rtdb-modular-info-rules-exemption` (captured 2026-12-02) exercises unauthenticated and authenticated listeners, `get()`, writes, REST requests, and dry-run `.info` rules deployment under root `.read: false, .write: false`; `unit:modular/info-rules-exemption.test.ts`, `packages/rules/test/rtdb/info-read-exemption.test.ts`, `packages/pyric/test/assurance-surface/passes/coverage-matrix-rtdb-info.test.ts`, and `packages/cli/test/cli/verify-static-rtdb-info.test.ts` replay every captured surface through the shared `isRtdbInfoReadExempt` helper.',
  risk: ['listener', 'specific-value'],
  riskScore: 3,
  riskReasons: ['asserts listener delivery under deny-all rules', 'asserts exact rejection shapes for get(), writes, and rules keys'],
  automation: 'oracle-backed',
  oracleObservations: ['rtdb-modular-info-rules-exemption'],
  conformanceTests: [
    'packages/pyric/test/database/modular/info-rules-exemption.test.ts',
    'packages/pyric/test/database/cdd/public-operations.test.ts',
    'packages/rules/test/rtdb/info-read-exemption.test.ts',
    'packages/pyric/test/assurance-surface/passes/coverage-matrix-rtdb-info.test.ts',
    'packages/cli/test/cli/verify-static-rtdb-info.test.ts',
  ],
  rowNumber: 96,
});
