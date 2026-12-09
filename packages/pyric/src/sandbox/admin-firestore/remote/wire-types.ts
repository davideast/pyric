/**
 * Loose wire shapes — structural mirrors of the `@pyric/cli` worker
 * protocol. Spelled loosely (not imported from the protocol module)
 * because `pyric` cannot depend on `@pyric/cli`; ops are kept
 * structurally identical to `packages/cli/src/serve/worker/protocol.ts`.
 */

import type { DocValueEncoding } from 'pyric/firestore/internal/value-codec';

/** Wire form of a doc/collection/group/query target. Mirrors
 *  `@pyric/cli`' `TargetDescriptor` — plain JSON, spelled loosely here
 *  because `pyric` cannot import the protocol module. */
export type WireTarget =
  | { __ref: 'doc'; path: string }
  | { __ref: 'collection'; path: string }
  | { __ref: 'group'; collectionId: string }
  | {
      __ref: 'query';
      source: { __ref: 'doc'; path: string } | { __ref: 'collection'; path: string } | { __ref: 'group'; collectionId: string };
      constraints: WireConstraint[];
    };

export type WireFilter =
  | { kind: 'where'; field: string; fieldSegments?: readonly string[]; op: string; value: unknown; valueEncoding?: DocValueEncoding }
  | { kind: 'and'; filters: WireFilter[] }
  | { kind: 'or'; filters: WireFilter[] };

export type WireConstraint =
  | WireFilter
  | { kind: 'orderBy'; field: string; fieldSegments?: readonly string[]; direction?: 'asc' | 'desc' }
  | { kind: 'limit'; n: number }
  | { kind: 'limitToLast'; n: number }
  | { kind: 'startAt'; values: unknown[]; fromSnapshot?: boolean; valueEncoding?: DocValueEncoding }
  | { kind: 'startAfter'; values: unknown[]; fromSnapshot?: boolean; valueEncoding?: DocValueEncoding }
  | { kind: 'endAt'; values: unknown[]; fromSnapshot?: boolean; valueEncoding?: DocValueEncoding }
  | { kind: 'endBefore'; values: unknown[]; fromSnapshot?: boolean; valueEncoding?: DocValueEncoding };

/** Mirrors the protocol's `WriteDescriptor`. */
export type WireWrite =
  | { method: 'create'; path: string; data: unknown; valueEncoding?: DocValueEncoding }
  | { method: 'set'; path: string; data: unknown; valueEncoding?: DocValueEncoding; options?: { merge?: boolean; mergeFields?: string[] } }
  | { method: 'update'; path: string; fields: WireUpdateField[]; valueEncoding?: DocValueEncoding }
  | { method: 'delete'; path: string };

/** One field of an update write: the literal segment vector and its encoded value. */
export interface WireUpdateField {
  path: string[];
  value: unknown;
}

/** Mirrors the protocol's `SerializedDocData` — the JSON string envelope. */
export interface WireDocData {
  valueEncoding?: DocValueEncoding;
  json: string;
}

/** Mirrors the protocol's `TxnReadEntry`. `data` is the worker's ORIGINAL
 *  serialized envelope (or null for a missing doc) — never re-serialized. */
export interface WireTxnRead {
  path: string;
  data: WireDocData | null;
}

/** Mirrors the protocol's `TxnQueryReadEntry` for commit-time phantom/membership checks. */
export interface WireTxnQueryRead {
  target: WireTarget;
  docPaths: string[];
}

/** `getDoc` result / doc-listener snap value on the wire. */
export interface WireDocSnap {
  id: string;
  path?: string;
  exists: boolean;
  data?: WireDocData;
}

/** `getDocs` result / query-listener snap value on the wire. */
export interface WireQuerySnap {
  docs: Array<{ id: string; path?: string; exists?: boolean; data?: WireDocData }>;
}
