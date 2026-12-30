/**
 * Trace normalization and cross-plane comparison for the Auth differential
 * harness. Normalizes only per-plane randomly minted UIDs (email signup and
 * anonymous sign-in UIDs) in mint order while comparing every step outcome,
 * observer event sequence, final currentUser, admin user pool, and bundle
 * round-trip state.
 */

export type StepOutcome = { ok: unknown } | { error: string };

export interface Trace {
  seed: number;
  steps: StepOutcome[];
  events: Record<string, unknown[]>;
  currentUser: unknown;
  adminUsers: unknown[];
  bundleUsers: unknown[];
  generatedUids: string[];
}

export interface NormalTrace {
  steps: unknown[];
  events: Record<string, unknown[]>;
  currentUser: unknown;
  adminUsers: unknown[];
  bundleUsers: unknown[];
  bundleMatchesAdmin: boolean;
}

export interface Mismatch {
  where: string;
  values: Record<string, unknown>;
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function rewriteTokens(value: unknown, replaceText: (text: string) => string): unknown {
  if (typeof value === 'string') {
    return replaceText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => rewriteTokens(item, replaceText));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const pairs = Object.entries(value as Record<string, unknown>)
      .map(([key, child]): [string, unknown] => [replaceText(key), rewriteTokens(child, replaceText)])
      .sort(([left], [right]) => compareStrings(left, right));
    for (const [key, child] of pairs) {
      out[key] = child;
    }
    return out;
  }
  return value;
}

export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, child) => {
    if (child !== null && typeof child === 'object' && !Array.isArray(child)) {
      const sorted = Object.entries(child as Record<string, unknown>)
        .sort(([left], [right]) => compareStrings(left, right));
      return Object.fromEntries(sorted);
    }
    return child;
  });
}

function sortRecords(records: readonly unknown[]): unknown[] {
  return [...records].sort((left, right) => compareStrings(stableJson(left), stableJson(right)));
}

export function normalizeTrace(trace: Trace): NormalTrace {
  const uniqueUids: string[] = [];
  const seen = new Set<string>();
  for (const uid of trace.generatedUids) {
    if (uid.length > 0 && !seen.has(uid)) {
      seen.add(uid);
      uniqueUids.push(uid);
    }
  }
  const replacements: Array<[string, string]> = uniqueUids.map((uid, idx) => [uid, `<uid${idx}>`]);
  replacements.sort(([left], [right]) => right.length - left.length);

  const replaceText = (input: string): string => {
    let out = input;
    for (const [raw, placeholder] of replacements) {
      out = out.split(raw).join(placeholder);
    }
    return out;
  };

  const adminUsers = sortRecords(rewriteTokens(trace.adminUsers, replaceText) as unknown[]);
  const bundleUsers = sortRecords(rewriteTokens(trace.bundleUsers, replaceText) as unknown[]);
  const bundleMatchesAdmin = stableJson(bundleUsers) === stableJson(adminUsers);

  return {
    steps: rewriteTokens(trace.steps, replaceText) as unknown[],
    events: rewriteTokens(trace.events, replaceText) as Record<string, unknown[]>,
    currentUser: rewriteTokens(trace.currentUser, replaceText),
    adminUsers,
    bundleUsers,
    bundleMatchesAdmin,
  };
}

export function firstMismatch(
  traces: Record<string, NormalTrace>,
  tolerated: (mismatch: Mismatch) => boolean = () => false,
): Mismatch | null {
  const names = Object.keys(traces);
  const firstName = names[0];
  if (firstName === undefined) return null;
  const reference = traces[firstName];
  if (reference === undefined) return null;

  for (const name of names) {
    const planeTrace = traces[name];
    if (planeTrace !== undefined && !planeTrace.bundleMatchesAdmin) {
      const candidate: Mismatch = {
        where: `bundleRoundTrip.${name}`,
        values: {
          [`${name}.adminUsers`]: planeTrace.adminUsers,
          [`${name}.bundleUsers`]: planeTrace.bundleUsers,
        },
      };
      if (!tolerated(candidate)) {
        return candidate;
      }
    }
  }

  const locations: Array<[string, (trace: NormalTrace) => unknown]> = [];
  for (let i = 0; i < reference.steps.length; i++) {
    locations.push([`steps[${i}]`, (trace) => trace.steps[i]]);
  }
  const listenerKeys = new Set<string>();
  for (const name of names) {
    const planeTrace = traces[name];
    if (planeTrace !== undefined) {
      for (const key of Object.keys(planeTrace.events)) {
        listenerKeys.add(key);
      }
    }
  }
  for (const key of [...listenerKeys].sort()) {
    locations.push([`events.${key}`, (trace) => trace.events[key]]);
  }
  locations.push(['currentUser', (trace) => trace.currentUser]);
  locations.push(['adminUsers', (trace) => trace.adminUsers]);
  locations.push(['bundleUsers', (trace) => trace.bundleUsers]);

  for (const [where, read] of locations) {
    const values: Record<string, unknown> = {};
    for (const name of names) {
      const planeTrace = traces[name];
      values[name] = planeTrace === undefined ? undefined : read(planeTrace);
    }
    const distinct = new Set(Object.values(values).map(stableJson));
    if (distinct.size > 1) {
      const candidate: Mismatch = { where, values };
      if (!tolerated(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}
