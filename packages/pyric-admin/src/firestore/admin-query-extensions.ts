/**
 * Admin-SDK `Query.{select, offset, stream, explain, explainStream}` helpers
 * across local and JSON-wire remote sandboxes.
 */

import { Readable } from 'node:stream';
import { SandboxError } from 'pyric/sandbox';
import type {
  AggregateSpec,
  DocumentData,
  QueryDocumentSnapshot,
  QuerySnapshot,
} from 'pyric/sandbox/admin-compat';
import { isPlainMap } from './admin-handle-registry.js';
import type { AdminQueryMetadata } from './admin-query-validation.js';
import { validateStringOrFieldPath } from './admin-write-validation.js';

export function validateAdminOffsetInteger(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new SandboxError(
      'invalid-argument',
      'Value for argument "offset" is not a valid integer.',
    );
  }
  return value;
}

export function parseSelectFieldPaths(fields: readonly unknown[]): Array<readonly string[]> {
  return fields.map((entry, idx) => validateStringOrFieldPath(idx, entry));
}

export function readProjectedNested(
  source: DocumentData,
  segments: readonly string[],
): { readonly found: boolean; readonly value: unknown } {
  let cursor: unknown = source;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i] as string;
    if (cursor === null || typeof cursor !== 'object' || Array.isArray(cursor)) {
      return { found: false, value: undefined };
    }
    if ((i > 0 && !isPlainMap(cursor)) || !Object.hasOwn(cursor, seg)) {
      return { found: false, value: undefined };
    }
    cursor = (cursor as Record<string, unknown>)[seg];
  }
  return { found: true, value: cursor };
}

export function projectDataByFieldPaths(
  source: DocumentData,
  fieldPaths: ReadonlyArray<readonly string[]>,
): DocumentData {
  const result: Record<string, unknown> = {};
  for (const segments of fieldPaths) {
    const resolved = readProjectedNested(source, segments);
    if (!resolved.found) continue;
    let target = result;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i] as string;
      if (!isPlainMap(target[seg])) {
        target[seg] = {};
      }
      target = target[seg] as Record<string, unknown>;
    }
    target[segments[segments.length - 1] as string] = resolved.value;
  }
  return result;
}

export function sliceQueryDocsForOffsetAndLimit<TDoc>(
  docs: readonly TDoc[],
  meta: AdminQueryMetadata,
): readonly TDoc[] | undefined {
  if (meta.offsetCount === undefined || meta.offsetCount <= 0) {
    return undefined;
  }
  if (meta.pendingLimitType === 'last') {
    const keepCount = Math.max(0, docs.length - meta.offsetCount);
    return docs.slice(0, keepCount);
  }
  const afterOffset = docs.slice(meta.offsetCount);
  if (meta.pendingLimitType === 'first' && meta.limitCount !== undefined) {
    return afterOffset.slice(0, meta.limitCount);
  }
  return afterOffset;
}

export function filterDocsForAggregateSpec(
  docs: readonly QueryDocumentSnapshot[],
  spec: AggregateSpec,
): readonly QueryDocumentSnapshot[] {
  const paths: Array<readonly string[]> = [];
  for (const [alias, entry] of Object.entries(spec)) {
    if (entry.kind === 'sum' || entry.kind === 'average') {
      paths.push(entry.path ?? validateStringOrFieldPath(alias, entry.field));
    }
  }
  if (paths.length === 0) return docs;
  return docs.filter((doc) => {
    const data = doc.data();
    return paths.every((segments) => {
      const resolved = readProjectedNested(data, segments);
      return resolved.found && resolved.value !== undefined;
    });
  });
}

export function computePostOffsetAggregates(
  docs: readonly QueryDocumentSnapshot[],
  spec: AggregateSpec,
): Record<string, number | null> {
  const scoped = filterDocsForAggregateSpec(docs, spec);
  const out: Record<string, number | null> = {};
  for (const [alias, entry] of Object.entries(spec)) {
    if (entry.kind === 'count') {
      out[alias] = scoped.length;
      continue;
    }
    const segments = entry.path ?? validateStringOrFieldPath(alias, entry.field);
    let sum = 0;
    let numericCount = 0;
    let sawNaN = false;
    for (const doc of scoped) {
      const resolved = readProjectedNested(doc.data(), segments);
      if (!resolved.found || typeof resolved.value !== 'number') {
        continue;
      }
      numericCount += 1;
      if (Number.isNaN(resolved.value)) {
        sawNaN = true;
      } else {
        sum += resolved.value;
      }
    }
    if (entry.kind === 'sum') {
      if (sawNaN) {
        out[alias] = Number.NaN;
      } else {
        out[alias] = sum;
      }
    } else if (numericCount === 0) {
      out[alias] = null;
    } else if (sawNaN) {
      out[alias] = Number.NaN;
    } else {
      out[alias] = sum / numericCount;
    }
  }
  return out;
}

export function createQueryStream(
  pendingLimitType: 'none' | 'first' | 'last',
  fetchSnapshot: () => Promise<QuerySnapshot>,
): Readable {
  if (pendingLimitType === 'last') {
    throw new Error(
      'Query results for queries that include limitToLast() constraints cannot be streamed. Use Query.get() instead.',
    );
  }
  async function* generateDocs(): AsyncGenerator<QueryDocumentSnapshot> {
    const snap = await fetchSnapshot();
    for (const doc of snap.docs) {
      yield doc;
    }
  }
  return Readable.from(generateDocs(), { objectMode: true });
}

export async function executeQueryExplain(
  options: { readonly analyze?: boolean } | undefined,
  fetchSnapshot: () => Promise<QuerySnapshot>,
): Promise<Record<string, unknown>> {
  if (options?.analyze === true) {
    const snapshot = await fetchSnapshot();
    return {
      metrics: {
        planSummary: {
          indexesUsed: [{ properties: '(__name__ ASC)', query_scope: 'Collection' }],
        },
        executionStats: {
          resultsReturned: snapshot.size,
          executionDuration: { seconds: 0, nanoseconds: 0 },
          readOperations: Math.max(1, snapshot.size),
          debugStats: {},
        },
      },
      snapshot,
    };
  }
  return {
    metrics: {
      planSummary: { indexesUsed: [] },
      executionStats: null,
    },
    snapshot: null,
  };
}

export function createQueryExplainStream(
  pendingLimitType: 'none' | 'first' | 'last',
  options: { readonly analyze?: boolean } | undefined,
  fetchSnapshot: () => Promise<QuerySnapshot>,
): Readable {
  if (pendingLimitType === 'last') {
    throw new Error(
      'Query results for queries that include limitToLast() constraints cannot be streamed. Use Query.explain() instead.',
    );
  }
  async function* generateExplainChunks(): AsyncGenerator<Record<string, unknown>> {
    if (options?.analyze === true) {
      const snapshot = await fetchSnapshot();
      for (const doc of snapshot.docs) {
        yield { document: doc, metrics: undefined };
      }
      yield {
        document: undefined,
        metrics: {
          planSummary: {
            indexesUsed: [{ properties: '(__name__ ASC)', query_scope: 'Collection' }],
          },
          executionStats: {
            resultsReturned: snapshot.size,
            executionDuration: { seconds: 0, nanoseconds: 0 },
            readOperations: Math.max(1, snapshot.size),
            debugStats: {},
          },
        },
      };
      return;
    }
    yield {
      document: undefined,
      metrics: {
        planSummary: { indexesUsed: [] },
        executionStats: null,
      },
    };
  }
  return Readable.from(generateExplainChunks(), { objectMode: true });
}
