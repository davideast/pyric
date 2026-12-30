/**
 * Pinned cross-plane Storage divergences, if any. Currently empty: every
 * Storage operation, rules verdict, and object snapshot must agree across
 * `sandbox` and `hosted`.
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
