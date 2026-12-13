import { IN_PAGE, SERVED, row } from './section.ts';

export default row({
  order: 10,
  featureKeys: ['getAggregateFromServer', 'count', 'sum'],
  api: 'getAggregateFromServer(query, { n: count(), s: sum(field) })',
  behavior: 'When count() is paired with sum(y) or multi-field sum/average aggregations, count and every aggregate include only the docs that have every aggregated field present in sparse data, as in production. FL-27.',
  evidence: '`oracle:firestore-aggregate-field-semantics` key `countAndSumY` (and `multi` / `nullField` under unconfigured fallback), replayed in-page and over the SharedWorker and Node-hosted planes plus `unit:aggregate-semantics.test.ts` (including pre-limit filtering and Timestamp non-descent).',
  risk: ['specific-value'],
  riskScore: 2,
  riskReasons: ['asserts 1 specific value(s)'],
  oracleObservations: ['firestore-aggregate-field-semantics'],
  conformanceTests: [`${IN_PAGE}/firestore-aggregate-field-semantics.test.ts`, `${SERVED}/firestore-served-surface.test.ts`, 'packages/pyric/test/firestore/aggregate-semantics.test.ts'],
});
