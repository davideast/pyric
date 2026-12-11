/**
 * Pinned cross-plane divergences that are each locked by separate upstream
 * tests. Currently empty: FP-6 (#1365) aligned in-process `deployRules` with
 * the hosted plane so errored listeners stay permanently stopped on both.
 *
 * Every entry here must be reproduced by a fixture under `fixtures/`; `--strict`
 * reports them as mismatches as well.
 */

import type { Mismatch } from './compare.js';
import type { Sequence } from './sequence.js';

export interface KnownDivergence {
  name: string;
  matches(mismatch: Mismatch, sequence: Sequence): boolean;
}

export const KNOWN_DIVERGENCES: readonly KnownDivergence[] = [];

export function knownDivergence(
  mismatch: Mismatch,
  sequence: Sequence,
): KnownDivergence | undefined {
  return KNOWN_DIVERGENCES.find((entry) => entry.matches(mismatch, sequence));
}
