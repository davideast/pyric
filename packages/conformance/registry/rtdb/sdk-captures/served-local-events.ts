import { row, CDD } from './section.ts';

export default row({
  order: 25,
  featureKeys: ['set', 'update', 'remove', 'push', 'runTransaction', 'onValue'],
  api: 'Optimistic local events before host round trip on the served planes',
  behavior:
    "Production's Web SDK and Pyric's in-page sandbox fire active listeners synchronously before `set`, `update`, `remove`, or `push` returns (and production also fires optimistic local events for `runTransaction(..., { applyLocally: true })`). On the served SharedWorker and Node host planes, pass-0 transaction callbacks still run synchronously for validation, but no local listener event fires before the host round trip replies (RP-2; ADR-0019).",
  status: 'diverged-documented',
  statusNote: 'no bridge latency compensation on served SharedWorker or Node host planes; listeners update on the host reply (RP-2, #1373)',
  automation: 'unit-backed',
  evidence:
    'Two-sided pin in `packages/cli/test/serve/worker/rtdb-served-local-events.test.ts` (with the in-page CDD side in `packages/pyric/test/database/cdd/capture-transaction-then-set.test.ts`) checks synchronous optimistic `onValue` delivery on the in-page sandbox alongside host-round-trip delivery on the served SharedWorker and Node host planes. Documented per ADR-0019 and the 2026-10-28 decision on #1373 until bridge latency compensation lands.',
  risk: ['listener', 'timing'],
  riskScore: 3,
  riskReasons: ['asserts listener semantics', 'asserts event ordering'],
  conformanceTests: [
    'packages/cli/test/serve/worker/rtdb-served-local-events.test.ts',
    `${CDD}/capture-transaction-then-set.test.ts`,
  ],
});
