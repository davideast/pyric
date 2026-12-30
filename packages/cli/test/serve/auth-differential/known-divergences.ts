/**
 * Pinned cross-plane Auth divergences discovered when introducing the seeded
 * Auth differential harness. Each entry is matched narrowly against its exact
 * divergence shape and pinned by a minimal shrunk fixture under `fixtures/`;
 * `--strict` reports them as failures, and fixing a divergence deletes its
 * entry so its fixture must then agree across `sandbox` and `hosted`.
 */

import type { Mismatch } from './compare.js';
import type { Sequence } from './sequence.js';

export interface KnownDivergence {
  name: string;
  matches(mismatch: Mismatch, sequence: Sequence, priorTolerated: ReadonlySet<string>): boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stepIndexOf(where: string): number | null {
  const m = /^steps\[(\d+)\]$/.exec(where);
  return m === null ? null : Number(m[1]);
}

function hasAnonymousEmailDrop(adminUsers: unknown, bundleUsers: unknown): boolean {
  if (!Array.isArray(adminUsers) || !Array.isArray(bundleUsers)) return false;
  if (adminUsers.length !== bundleUsers.length) return false;
  const bundleByUid = new Map<string, Record<string, unknown>>();
  for (const item of bundleUsers) {
    if (!isObject(item) || typeof item.uid !== 'string') return false;
    bundleByUid.set(item.uid, item);
  }
  let sawDrop = false;
  for (const item of adminUsers) {
    if (!isObject(item) || typeof item.uid !== 'string') return false;
    const b = bundleByUid.get(item.uid);
    if (b === undefined) return false;
    if (item.isAnonymous === true && typeof item.email === 'string' && b.email === null) {
      sawDrop = true;
      const normalizedA = { ...item, email: null };
      if (JSON.stringify(normalizedA) !== JSON.stringify(b)) return false;
    } else if (JSON.stringify(item) !== JSON.stringify(b)) {
      return false;
    }
  }
  return sawDrop;
}

function isConsecutiveNullExpansion(sandboxEvents: unknown, hostedEvents: unknown): boolean {
  if (!Array.isArray(sandboxEvents) || !Array.isArray(hostedEvents)) return false;
  if (hostedEvents.length <= sandboxEvents.length) return false;
  const collapseNulls = (items: unknown[]): unknown[] => {
    const out: unknown[] = [];
    for (const item of items) {
      if (item === null && out.length > 0 && out[out.length - 1] === null) continue;
      out.push(item);
    }
    return out;
  };
  return JSON.stringify(collapseNulls(sandboxEvents)) === JSON.stringify(collapseNulls(hostedEvents));
}

function eventsMatchForUpdatePassword(
  sbxItem: unknown,
  hstItem: unknown,
  allowPasswordProviderRestored: boolean,
): boolean {
  if (JSON.stringify(sbxItem) === JSON.stringify(hstItem)) return true;
  if (allowPasswordProviderRestored && isObject(sbxItem) && isObject(hstItem)) {
    return JSON.stringify({ ...sbxItem, providerIds: [] }) === JSON.stringify({ ...hstItem, providerIds: [] });
  }
  return false;
}

function isExtraUpdatePasswordEvent(
  prev: unknown,
  extra: unknown,
  opts: { allowRedundantNull: boolean; allowProfileDrift: boolean; allowPasswordProviderRestored: boolean },
): boolean {
  if (extra === null) {
    return opts.allowRedundantNull && prev === null;
  }
  if (!isObject(prev) || !isObject(extra)) return false;
  if (typeof prev.uid !== 'string' || prev.uid !== extra.uid) return false;
  if (eventsMatchForUpdatePassword(prev, extra, opts.allowPasswordProviderRestored)) {
    return true;
  }
  if (opts.allowProfileDrift) {
    const stripProfile = (obj: Record<string, unknown>): Record<string, unknown> => ({
      ...obj,
      displayName: null,
      photoURL: null,
      ...(opts.allowPasswordProviderRestored ? { providerIds: [] } : {}),
    });
    return JSON.stringify(stripProfile(prev)) === JSON.stringify(stripProfile(extra));
  }
  return false;
}

function isConsecutiveEventExpansion(
  sandboxEvents: unknown,
  hostedEvents: unknown,
  opts: { allowRedundantNull: boolean; allowProfileDrift: boolean; allowPasswordProviderRestored: boolean },
): boolean {
  if (!Array.isArray(sandboxEvents) || !Array.isArray(hostedEvents)) return false;
  if (hostedEvents.length <= sandboxEvents.length) return false;
  let i = 0;
  let hasPrev = false;
  let prev: unknown = undefined;
  for (let j = 0; j < hostedEvents.length; j++) {
    const hst = hostedEvents[j];
    if (
      i < sandboxEvents.length
      && eventsMatchForUpdatePassword(sandboxEvents[i], hst, opts.allowPasswordProviderRestored)
    ) {
      prev = hst;
      hasPrev = true;
      i++;
      continue;
    }
    if (hasPrev && isExtraUpdatePasswordEvent(prev, hst, opts)) {
      prev = hst;
      continue;
    }
    return false;
  }
  return i === sandboxEvents.length;
}

function matchesDisabledUserMutation(
  mismatch: Mismatch,
  sequence: Sequence,
  priorTolerated: ReadonlySet<string>,
  divergenceName: string,
  op: 'updatePassword' | 'updateEmail' | 'unlinkProvider' | 'linkEmail',
): boolean {
  if (priorTolerated.has(divergenceName)) {
    // Once a disabled-user mutation already succeeded on `sandbox` and failed
    // with `auth/user-disabled` on `hosted` at an earlier step in this trace,
    // subsequent steps and final snapshots run on diverged user state.
    return true;
  }
  const idx = stepIndexOf(mismatch.where);
  if (idx === null) return false;
  if (sequence.steps[idx]?.op !== op) return false;
  if (!sequence.steps.slice(0, idx).some((s) => s.op === 'adminSetDisabled' && s.disabled)) return false;
  const sbx = mismatch.values.sandbox;
  const hst = mismatch.values.hosted;
  return isObject(sbx) && 'ok' in sbx && isObject(hst) && hst.error === 'code=auth/user-disabled';
}

function hasOrderedPair(
  sequence: Sequence,
  first: (step: Sequence['steps'][number]) => boolean,
  second: (step: Sequence['steps'][number]) => boolean,
): boolean {
  let sawFirst = false;
  for (const step of sequence.steps) {
    if (sawFirst && second(step)) return true;
    if (first(step)) sawFirst = true;
  }
  return false;
}

function isProviderPasswordOnlyDiff(sandboxVal: unknown, hostedVal: unknown): boolean {
  if (!isObject(sandboxVal) || !isObject(hostedVal)) return false;
  const sbxP = sandboxVal.providerIds;
  const hstP = hostedVal.providerIds;
  if (!Array.isArray(sbxP) || !Array.isArray(hstP)) return false;
  if (!(sbxP.length === 0 && hstP.length === 1 && hstP[0] === 'password')) return false;
  return JSON.stringify({ ...sandboxVal, providerIds: ['password'] }) === JSON.stringify(hostedVal);
}

export const KNOWN_DIVERGENCES: readonly KnownDivergence[] = [
  {
    name: 'anonymous-update-email-bundle-roundtrip',
    matches(mismatch, sequence) {
      if (!mismatch.where.startsWith('bundleRoundTrip.')) return false;
      const hasAnonAndEmail = hasOrderedPair(
        sequence,
        (s) => s.op === 'signInAnon',
        (s) => s.op === 'updateEmail',
      );
      if (!hasAnonAndEmail) return false;
      const plane = mismatch.where.slice('bundleRoundTrip.'.length);
      return hasAnonymousEmailDrop(
        mismatch.values[`${plane}.adminUsers`],
        mismatch.values[`${plane}.bundleUsers`],
      );
    },
  },
  {
    name: 'hosted-idtoken-redundant-signout',
    matches(mismatch, sequence) {
      if (!/^events\.L\d+ idToken$/.test(mismatch.where)) return false;
      if (!sequence.steps.some((s) => s.op === 'signOut')) return false;
      return isConsecutiveNullExpansion(mismatch.values.sandbox, mismatch.values.hosted);
    },
  },
  {
    name: 'hosted-idtoken-extra-update-password-event',
    matches(mismatch, sequence) {
      if (!/^events\.L\d+ idToken$/.test(mismatch.where)) return false;
      if (!sequence.steps.some((s) => s.op === 'updatePassword')) return false;
      return isConsecutiveEventExpansion(mismatch.values.sandbox, mismatch.values.hosted, {
        allowRedundantNull: sequence.steps.some((s) => s.op === 'signOut'),
        allowProfileDrift: sequence.steps.some((s) => s.op === 'updateProfile'),
        allowPasswordProviderRestored: sequence.steps.some(
          (s) => s.op === 'unlinkProvider' && s.providerId === 'password',
        ),
      });
    },
  },
  {
    name: 'hosted-update-password-refreshes-custom-claims',
    matches(mismatch, sequence) {
      const idx = stepIndexOf(mismatch.where);
      if (idx === null) return false;
      const step = sequence.steps[idx];
      if (step?.op !== 'getTokenResult' || step.forceRefresh !== false) return false;
      const prefix = sequence.steps.slice(0, idx);
      if (!prefix.some((s) => s.op === 'adminSetClaims') || !prefix.some((s) => s.op === 'updatePassword')) {
        return false;
      }
      const sbx = mismatch.values.sandbox;
      const hst = mismatch.values.hosted;
      if (!isObject(sbx) || !isObject(hst) || !isObject(sbx.ok) || !isObject(hst.ok)) return false;
      return (
        sbx.ok.hasToken === hst.ok.hasToken
        && sbx.ok.signInProvider === hst.ok.signInProvider
        && JSON.stringify(sbx.ok.customClaims) !== JSON.stringify(hst.ok.customClaims)
      );
    },
  },
  {
    name: 'disabled-user-update-password',
    matches(mismatch, sequence, priorTolerated) {
      return matchesDisabledUserMutation(
        mismatch,
        sequence,
        priorTolerated,
        'disabled-user-update-password',
        'updatePassword',
      );
    },
  },
  {
    name: 'disabled-user-update-email',
    matches(mismatch, sequence, priorTolerated) {
      return matchesDisabledUserMutation(
        mismatch,
        sequence,
        priorTolerated,
        'disabled-user-update-email',
        'updateEmail',
      );
    },
  },
  {
    name: 'disabled-user-unlink-provider',
    matches(mismatch, sequence, priorTolerated) {
      return matchesDisabledUserMutation(
        mismatch,
        sequence,
        priorTolerated,
        'disabled-user-unlink-provider',
        'unlinkProvider',
      );
    },
  },
  {
    name: 'disabled-user-link-email',
    matches(mismatch, sequence, priorTolerated) {
      return matchesDisabledUserMutation(
        mismatch,
        sequence,
        priorTolerated,
        'disabled-user-link-email',
        'linkEmail',
      );
    },
  },
  {
    name: 'unlinked-password-update-password-provider-data',
    matches(mismatch, sequence) {
      const hasUnlinkThenUpdate = hasOrderedPair(
        sequence,
        (s) => s.op === 'unlinkProvider' && s.providerId === 'password',
        (s) => s.op === 'updatePassword',
      );
      if (!hasUnlinkThenUpdate) return false;
      const idx = stepIndexOf(mismatch.where);
      if (idx !== null) {
        const sbx = mismatch.values.sandbox;
        const hst = mismatch.values.hosted;
        return isObject(sbx) && isObject(hst) && isProviderPasswordOnlyDiff(sbx.ok, hst.ok);
      }
      if (mismatch.where === 'currentUser') {
        return isProviderPasswordOnlyDiff(mismatch.values.sandbox, mismatch.values.hosted);
      }
      if (mismatch.where === 'adminUsers' || mismatch.where === 'bundleUsers') {
        const sbx = mismatch.values.sandbox;
        const hst = mismatch.values.hosted;
        if (!Array.isArray(sbx) || !Array.isArray(hst) || sbx.length !== hst.length) return false;
        let sawDiff = false;
        for (let i = 0; i < sbx.length; i++) {
          if (JSON.stringify(sbx[i]) === JSON.stringify(hst[i])) continue;
          if (!isProviderPasswordOnlyDiff(sbx[i], hst[i])) return false;
          sawDiff = true;
        }
        return sawDiff;
      }
      return false;
    },
  },
];

export function knownDivergence(
  mismatch: Mismatch,
  sequence: Sequence,
  priorTolerated: ReadonlySet<string> = new Set(),
): KnownDivergence | undefined {
  return KNOWN_DIVERGENCES.find((entry) => entry.matches(mismatch, sequence, priorTolerated));
}
