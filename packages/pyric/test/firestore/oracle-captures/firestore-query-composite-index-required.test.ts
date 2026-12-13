import { expect, it, spyOn } from 'bun:test';
import { scenario } from '../../../../conformance/src/capture/sdk-scenarios/firestore/firestore-query-composite-index-required.scenario.ts';
import { resetMissingIndexWarnings } from '../../../src/firestore/internal/index.js';
import { expectReplay, inPageContext, load, runInPage, type Pin } from './support.ts';

const FALLBACK = 'Unconfigured fallback: query runs and warns once per missing index shape';
const needsIndex = { code: 'failed-precondition', requiresIndex: true };
const runs = (key: string, ids: string): Pin => ({ key, finding: FALLBACK, production: needsIndex, pyric: { ok: ids } });

it('firestore-query-composite-index-required (indexes configured)', async () => {
  const ctx = inPageContext({ indexes: { indexes: [], fieldOverrides: [] } });
  try {
    expectReplay({
      production: load('firestore-query-composite-index-required'),
      pyric: await runInPage(scenario, ctx),
      pins: [],
    });
  } finally {
    ctx.dispose();
  }
});

it('firestore-query-composite-index-required warns and runs when unconfigured', async () => {
  resetMissingIndexWarnings();
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  const ctx = inPageContext();
  try {
    expectReplay({
      production: load('firestore-query-composite-index-required'),
      pyric: await runInPage(scenario, ctx),
      pins: [
        runs('eqPlusOrderOther', 'r,q'),
        runs('rangePlusOrderOther', 'r,p,q,s'),
        // Implicit order follows field-path order since #1364 (FL-4).
        runs('twoRangeFields', 'r,q,p,s'),
        runs('arrayContainsPlusOrder', 'r,q'),
      ],
    });
    // eqPlusOrderOther and twoRangeFields share [a ASC, b ASC]; controls emit nothing.
    const indexWarnings = warn.mock.calls.map((args) => String(args[0])).filter((msg) => msg.includes('requires an index'));
    expect(indexWarnings).toHaveLength(3);
    expect(indexWarnings.every((msg) => msg.includes('pyric firestore indexes generate'))).toBe(true);
  } finally {
    ctx.dispose();
    warn.mockRestore();
    resetMissingIndexWarnings();
  }
});
