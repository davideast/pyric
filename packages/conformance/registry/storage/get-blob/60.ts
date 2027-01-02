import { row } from './section.ts';

export default row({
  order: 30,
  behavior: 'Honors `maxDownloadSize` same as `getBytes` (and clears `Blob.type` to `""` on any capped read)',
  evidence:
    '`oracle:storage-getblob-roundtrip-and-cap` (`maxDownloadSize` on a 16-byte `application/octet-stream` object: `unbounded` returns `size: 16, type: "application/octet-stream"`; `zeroMax0`, `truncatedMax6`, `exactMax16`, and `aboveMax32` return sizes `0`, `6`, `16`, `16` with `type: ""` and `bytesMatchGetBytes: true`), replayed across `oracle-conformance.test.ts`, `storage-getblob-parity.test.ts`, `hosted-sqlite.test.ts`, and `test/apps/storage-getblob-roundtrip/scenario.ts`.',
  automation: 'oracle-backed',
  oracleObservations: ['storage-getblob-roundtrip-and-cap'],
  conformanceTests: [
    'packages/pyric/test/storage/oracle-conformance.test.ts',
    'packages/cli/test/serve/worker/storage-getblob-parity.test.ts',
    'packages/cli/test/serve/hosted-sqlite.test.ts',
    'packages/pyric/test/storage/upstream-storage-probes.test.ts',
    'test/apps/storage-getblob-roundtrip/scenario.ts',
  ],
});
