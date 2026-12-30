/**
 * Trace normalization and cross-plane comparison for the Storage differential
 * harness (`sandbox` vs `hosted`).
 */

export type StepOutcome = { ok: unknown } | { error: string };

export interface StoredObjectSnapshot {
  fullPath: string;
  name: string;
  size: number;
  contentType: string | null;
  cacheControl: string | null;
  contentDisposition: string | null;
  contentEncoding: string | null;
  contentLanguage: string | null;
  customMetadata: Record<string, string> | null;
  md5Hash: string | null;
  bytesB64: string;
}

export interface Trace {
  seed: number;
  steps: StepOutcome[];
  clientObjects: StoredObjectSnapshot[];
  adminObjects: StoredObjectSnapshot[];
  bundleObjects: StoredObjectSnapshot[];
}

export interface NormalTrace {
  steps: unknown[];
  clientObjects: StoredObjectSnapshot[];
  adminObjects: StoredObjectSnapshot[];
  bundleObjects: StoredObjectSnapshot[];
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

function sortObjects(objects: readonly StoredObjectSnapshot[]): StoredObjectSnapshot[] {
  return [...objects].sort((left, right) => compareStrings(left.fullPath, right.fullPath));
}

export function normalizeTrace(trace: Trace): NormalTrace {
  const clientObjects = sortObjects(trace.clientObjects);
  const adminObjects = sortObjects(trace.adminObjects);
  const bundleObjects = sortObjects(trace.bundleObjects);
  const bundleMatchesAdmin = stableJson(bundleObjects) === stableJson(adminObjects);
  return {
    steps: trace.steps,
    clientObjects,
    adminObjects,
    bundleObjects,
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
          [`${name}.adminObjects`]: planeTrace.adminObjects,
          [`${name}.bundleObjects`]: planeTrace.bundleObjects,
        },
      };
      if (!tolerated(candidate)) return candidate;
    }
  }

  const locations: Array<[string, (trace: NormalTrace) => unknown]> = [];
  for (let i = 0; i < reference.steps.length; i++) {
    locations.push([`steps[${i}]`, (trace) => trace.steps[i]]);
  }
  locations.push(['clientObjects', (trace) => trace.clientObjects]);
  locations.push(['adminObjects', (trace) => trace.adminObjects]);
  locations.push(['bundleObjects', (trace) => trace.bundleObjects]);

  for (const [where, read] of locations) {
    const values: Record<string, unknown> = {};
    for (const name of names) {
      const planeTrace = traces[name];
      values[name] = planeTrace === undefined ? undefined : read(planeTrace);
    }
    const distinct = new Set(Object.values(values).map(stableJson));
    if (distinct.size > 1) {
      const candidate: Mismatch = { where, values };
      if (!tolerated(candidate)) return candidate;
    }
  }

  return null;
}
