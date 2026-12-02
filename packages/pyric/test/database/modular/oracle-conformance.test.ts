/**
 * Completeness descriptor for the focused `rtdb-modular-*` oracle replay
 * suites beside this file. Each behavior replay lives in a concept-named
 * test file; this guard prevents a committed observation from silently
 * losing executable coverage during future splits or additions.
 */
import { describe, it, expect } from 'bun:test';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createObservationGate } from '../../../../../packages/conformance/src/observation-gate.ts';
import {
  NOT_APPLICABLE,
  OBS_DIR,
} from './oracle-conformance.support.js';

const obsGate = createObservationGate({
  dir: OBS_DIR,
  match: (file) => file.startsWith('rtdb-modular-'),
  notApplicable: NOT_APPLICABLE,
  siblingSources: [
    join(import.meta.dir, '..', 'live-auth-listeners.test.ts'),
    join(import.meta.dir, '..', 'on-disconnect.test.ts'),
    join(import.meta.dir, 'admin-query-index.test.ts'),
    join(import.meta.dir, 'database-instances-cdd.test.ts'),
    join(import.meta.dir, 'info-rules-exemption.test.ts'),
    join(import.meta.dir, 'info-write-validation.test.ts'),
    join(import.meta.dir, 'listener-lifecycle-cdd.test.ts'),
    join(import.meta.dir, 'listener-only-once-cdd.test.ts'),
    join(import.meta.dir, 'oracle-conformance-emulator-and-logging.test.ts'),
    join(import.meta.dir, 'oracle-conformance-listeners.test.ts'),
    join(import.meta.dir, 'oracle-conformance-offline.test.ts'),
    join(import.meta.dir, 'oracle-conformance-queries.test.ts'),
    join(import.meta.dir, 'oracle-conformance-reference-writes.test.ts'),
    join(import.meta.dir, 'oracle-conformance-runtime-identity.test.ts'),
    join(import.meta.dir, 'oracle-conformance-staging-auth.test.ts'),
    join(import.meta.dir, 'oracle-conformance-transactions.test.ts'),
    join(import.meta.dir, 'priority-metadata-cdd.test.ts'),
    join(import.meta.dir, 'query-validation.test.ts'),
    join(import.meta.dir, 'root-primitive.test.ts'),
    join(import.meta.dir, 'transaction-contention-cdd.test.ts'),
    join(import.meta.dir, '..', '..', 'sandbox', 'internal', 'instances.test.ts'),
    join(
      import.meta.dir,
      '..',
      '..',
      '..',
      '..',
      'pyric-admin',
      'test',
      'database',
      'capture-admin-database-and-priorities.test.ts',
    ),
    join(
      import.meta.dir,
      '..',
      '..',
      '..',
      '..',
      'pyric-admin',
      'test',
      'database',
      'capture-admin-query-bounds-listeners-and-context.test.ts',
    ),
    join(
      import.meta.dir,
      '..',
      '..',
      '..',
      '..',
      'pyric-admin',
      'test',
      'database',
      'capture-admin-use-emulator.test.ts',
    ),
    join(
      import.meta.dir,
      '..',
      '..',
      '..',
      '..',
      'pyric-admin',
      'test',
      'database',
      'capture-admin-transaction-rules-and-logging.test.ts',
    ),
    // SDK behavior scenario replays, one CDD file per capture.
    ...readdirSync(join(import.meta.dir, '..', 'cdd'))
      .filter((file) => file.startsWith('capture-') && file.endsWith('.test.ts'))
      .map((file) => join(import.meta.dir, '..', 'cdd', file)),
  ],
});

describe('oracle conformance (rtdb-modular): completeness', () => {
  it('every rtdb-modular observation is covered (no silent gaps)', () => {
    const report = obsGate.report();
    expect(report.committed.length).toBe(98);
    expect(report.loadedButUnused).toEqual([]);
    expect(report.uncovered).toEqual([]);
  });
});
