import { row } from './section.ts';

export default row({
  order: 10,
  behavior: 'Returns the stored bytes wrapped as a `Blob` (with `.type` from metadata)',
  evidence:
    '`oracle:storage-getblob-roundtrip-and-cap` (`roundtrip.typedImage` `image/png`, `roundtrip.typedText` `text/plain`, and `roundtrip.defaultContentType` `application/octet-stream` when `contentType` is omitted, all `isBlob: true` and `typeMatchesMetadata: true`), replayed across `oracle-conformance.test.ts`, `storage-getblob-parity.test.ts`, `hosted-sqlite.test.ts`, and `test/apps/storage-getblob-roundtrip/scenario.ts` (Bun normalizes `new Blob(..., { type: "text/plain" }).type` to `text/plain;charset=utf-8`; Node and Chromium match `text/plain` verbatim).',
  risk: ['metadata'],
  riskScore: 1,
  riskReasons: ['asserts metadata shape'],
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
