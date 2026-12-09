import { isJsonObject, jsonValuesEqual, setOwnProperty } from './sandbox/data-tree.js';
import { normalizeNode } from './sandbox/normalize.js';
import type { RtdbReplayDivergence } from './replay.js';

/** `tree` with each priority in `priorities` (by absolute path) set as a `.priority` key. */
export function withExportedPriorities(
  tree: unknown,
  priorities: Record<string, string | number | null>,
): unknown {
  let out: unknown = structuredClone(tree);
  for (const [path, priority] of Object.entries(priorities)) {
    if (priority === null) continue;
    const segments = path.split('/').filter(Boolean);
    const attach = (node: unknown): unknown => {
      if (node === null || node === undefined) return node;
      if (isJsonObject(node)) return { ...node, '.priority': priority };
      return { '.value': node, '.priority': priority };
    };
    if (segments.length === 0) {
      out = attach(out);
      continue;
    }
    let parent: unknown = out;
    for (const segment of segments.slice(0, -1)) {
      parent = isJsonObject(parent) && Object.hasOwn(parent, segment) ? parent[segment] : undefined;
    }
    const last = segments.at(-1)!;
    if (isJsonObject(parent) && Object.hasOwn(parent, last)) {
      setOwnProperty(parent as Record<string, unknown>, last, attach(parent[last]));
    }
  }
  return out;
}

function rootComparableState(side: unknown, peer: unknown): unknown {
  if (side === null && isJsonObject(peer)) return {};
  return side;
}

function collectStateDrift(
  expected: unknown,
  actual: unknown,
  path: string,
  out: RtdbReplayDivergence[],
): void {
  if (jsonValuesEqual(expected, actual)) return;
  if (!isJsonObject(expected) || !isJsonObject(actual)) {
    out.push({
      kind: 'state-drift',
      path,
      before: expected,
      after: actual,
    });
    return;
  }

  const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  for (const key of keys) {
    const childPath = path === '/' ? `/${key}` : `${path}/${key}`;
    const expectedChild = Object.hasOwn(expected, key) ? expected[key] : undefined;
    const actualChild = Object.hasOwn(actual, key) ? actual[key] : undefined;
    collectStateDrift(expectedChild, actualChild, childPath, out);
  }
}

/**
 * The paths where `actual` differs from `expected` in RTDB storage shape, as
 * `state-drift` divergences. Arrays and sparse `null` array holes from REST or
 * `DataSnapshot.val()` normalize to the same integer-keyed object shape as
 * `snapshotState`.
 */
export function rtdbStateDrift(expected: unknown, actual: unknown): RtdbReplayDivergence[] {
  const out: RtdbReplayDivergence[] = [];
  const normalizedExpected = normalizeNode(expected);
  const normalizedActual = normalizeNode(actual);
  collectStateDrift(
    rootComparableState(normalizedExpected, normalizedActual),
    rootComparableState(normalizedActual, normalizedExpected),
    '/',
    out,
  );
  return out;
}
