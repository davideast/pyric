import { expect, it, spyOn } from 'bun:test';
import { scenario } from '../../../../conformance/src/capture/sdk-scenarios/firestore/firestore-aggregate-field-semantics.scenario.ts';
import { resetMissingIndexWarnings } from '../../../src/firestore/internal/index.js';
import { expectReplay, inPageContext, load, runInPage, withoutMessages } from './support.ts';

it('firestore-aggregate-field-semantics (indexes configured)', async () => {
  const ctx = inPageContext({ indexes: { indexes: [], fieldOverrides: [] } });
  try {
    const raw = await runInPage(scenario, ctx);
    expect((raw.multi as { message?: string }).message).toMatch(/requires an index/i);
    expect((raw.nullField as { message?: string }).message).toMatch(/requires an index/i);
    expectReplay({
      production: withoutMessages(load('firestore-aggregate-field-semantics')),
      pyric: withoutMessages(raw),
      pins: [],
    });
  } finally {
    ctx.dispose();
  }
});

it('firestore-aggregate-field-semantics warns and scopes multi-field aggregates when unconfigured', async () => {
  resetMissingIndexWarnings();
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  const ctx = inPageContext();
  try {
    const pyric = withoutMessages(await runInPage(scenario, ctx));
    // Docs b (missing y) and c (missing x) are excluded from every output because
    // the sparse index requires every aggregated field to be present.
    expectReplay({
      production: withoutMessages(load('firestore-aggregate-field-semantics')),
      pyric,
      pins: [
        {
          key: 'multi',
          finding: 'Unconfigured fallback: multi-field aggregate runs with a missing-index warning',
          production: { error: 'failed-precondition' },
          pyric: { n: 2, sx: 4, sy: 11, ay: 5.5 },
        },
        {
          key: 'nullField',
          finding: 'Unconfigured fallback: present null is counted and contributes 0 to sum(y)',
          production: { error: 'failed-precondition' },
          pyric: { n: 2, sx: 3, sy: 4 },
        },
      ],
    });
    const indexWarnings = warn.mock.calls.map((args) => String(args[0])).filter((msg) => msg.includes('requires an index'));
    expect(indexWarnings).toHaveLength(2);
  } finally {
    ctx.dispose();
    warn.mockRestore();
    resetMissingIndexWarnings();
  }
});
