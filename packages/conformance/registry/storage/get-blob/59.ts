import { row } from './section.ts';

export default row({
  order: 20,
  behavior: 'Throws `storage/object-not-found` for missing paths',
  evidence:
    '`oracle:storage-getblob-roundtrip-and-cap` (`missing` and `missingWithCap`: `threw: true`, `threwSynchronously: false`, `code: "storage/object-not-found"`), replayed across `oracle-conformance.test.ts`, `storage-getblob-parity.test.ts`, `hosted-sqlite.test.ts`, and `test/apps/storage-getblob-roundtrip/scenario.ts`.',
  risk: ['specific-value', 'error-code'],
  riskScore: 5,
  riskReasons: ['asserts 1 specific value(s)', 'asserts Firebase error code(s): `storage/object-not-found`'],
  automation: 'oracle-backed',
  oracleObservations: ['storage-getblob-roundtrip-and-cap'],
  conformanceTests: [
    'packages/pyric/test/storage/oracle-conformance.test.ts',
    'packages/cli/test/serve/worker/storage-getblob-parity.test.ts',
    'packages/cli/test/serve/hosted-sqlite.test.ts',
    'packages/pyric/test/storage/reference.test.ts',
    'test/apps/storage-getblob-roundtrip/scenario.ts',
  ],
});
