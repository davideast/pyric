import { IN_PAGE, SERVED, row } from './section.ts';

export default row({
  order: 30,
  featureKeys: ['getDocs', 'getAggregateFromServer'],
  api: 'getDocs / getAggregateFromServer on a shape that needs a composite index',
  behavior: 'A query or multi-field aggregation that needs a missing composite or overridden single-field index (including OR and multiple-inequality shapes) fails with `failed-precondition` when `firestore.indexes.json` is configured, matching production. When no index config is attached, pyric runs it and warns once per shape naming `pyric firestore indexes generate`. FL-30.',
  evidence: '`oracle:firestore-query-composite-index-required` (four shapes and two controls) and `oracle:firestore-aggregate-field-semantics` keys `multi` and `nullField`, unpinned and replayed in-page plus over worker and Node-hosted planes and remote admin aggregate. `unit:aggregate-semantics.test.ts` and `unit:query-index-analysis.test.ts` cover OR, listeners, named databases, field overrides, and warn-once fallback; `test/apps/client-sdk-under-register` exercises unconfigured warn-once and configured rejection plus hot reload end-to-end.',
  risk: ['error-code'],
  riskScore: 2,
  riskReasons: ['asserts Firebase error code(s): `failed-precondition`'],
  oracleObservations: ['firestore-query-composite-index-required', 'firestore-aggregate-field-semantics'],
  conformanceTests: [
    `${IN_PAGE}/firestore-query-composite-index-required.test.ts`,
    `${IN_PAGE}/firestore-aggregate-field-semantics.test.ts`,
    `${SERVED}/firestore-served-surface.test.ts`,
    'packages/pyric/test/firestore/aggregate-semantics.test.ts',
  ],
});
