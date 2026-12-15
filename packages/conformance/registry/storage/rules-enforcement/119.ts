import { row } from './section.ts';

export default row({
  order: 60,
  featureKeys: ['getStorage', 'setRules'],
  api: 'Rules per bucket from firebase.json',
  behavior:
    'Each Cloud Storage bucket enforces the rules file `firebase.json` deploys to it (single object, named `bucket`, or `.firebaserc` deploy `target`) across the hosted Node server, SharedWorker, in-page runtime, `PYRIC_SANDBOX=local`, `pyric verify`, worker protocol (`getActiveRules`/`getRulesStatus`), and MCP/CLI `rules.{set,lint,simulate} --bucket`; a bucket with no deployed rules is locked by default and open under `--permissive`',
  status: 'conforms',
  automation: 'unit-backed',
  evidence:
    'Resolved through `storageRulesConfig` (`packages/pyric/test/sandbox/internal/storage-rules-config.test.ts`) and enforced per bucket in `packages/pyric/test/storage/per-bucket-rules.test.ts`, `packages/cli/test/serve/storage-rules-install.test.ts`, `packages/cli/test/serve/worker/host/storage-rules-protocol.test.ts`, and `packages/cli/test/bridge/surface/rules-engines/storage-bucket-rules.test.ts`, backed end-to-end across hosted, SharedWorker, in-page, `PYRIC_SANDBOX=local`, `pyric verify`, and `pyric rules {simulate,lint,set} --bucket` by `test/apps/storage-per-bucket-rules/scenario.ts` (#1313).',
  conformanceTests: [
    'packages/pyric/test/sandbox/internal/storage-rules-config.test.ts',
    'packages/pyric/test/storage/per-bucket-rules.test.ts',
    'packages/cli/test/serve/storage-rules-install.test.ts',
    'packages/cli/test/serve/worker/host/storage-rules-protocol.test.ts',
    'packages/cli/test/bridge/surface/rules-engines/storage-bucket-rules.test.ts',
    'test/apps/storage-per-bucket-rules/scenario.ts',
  ],
});
