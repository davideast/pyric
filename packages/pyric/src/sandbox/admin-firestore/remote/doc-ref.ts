/**
 * `DocumentReference`/`CollectionReference` construction for the remote
 * arm — thin wire-backed handles that dispatch reads/writes through
 * `armOp` and delegate collection-shaped state to `makeQuery`.
 */

import type {
  CollectionReference,
  DocumentData,
  DocumentReference,
  DocumentSnapshot,
  OperationOptions,
  SetOptions,
} from 'pyric/sandbox/admin-compat';
import { Reference as InternalReference } from '@pyric/rules/internal/wrappers';
import {
  isCollectionPath,
  isDocumentPath,
  joinResourcePath,
  lastSegment,
  parentCollectionPath,
} from '../../../firestore/sandbox/admin-compat/paths.js';
import {
  boundedActivityIdentity,
  registerActivityValue,
} from '../../../firestore/sandbox/activity-value-registry.js';
import { generateAutoId } from '../../../firestore/sandbox/auto-id.js';
import { registerReferenceQueryValue } from '../../../firestore/sandbox/query-value-registry.js';
import { armOp, type RemoteArm } from './channel.js';
import { invalidArgument } from './errors.js';
import { DOC_VALUE_ENCODING, encodeUpdateFields, encodeWriteData } from './value-codec.js';
import { parseAdminUpdateArguments } from '../../../firestore/sandbox/admin-compat/field-path.js';
import { makeDocumentSnapshot } from './snapshots.js';
import { makeQuery } from './query.js';
import { toWireSetOptions, type WireSetOptions } from './batch.js';
import {
  chainableOnSnapshot,
  REMOTE_SNAPSHOT_REGISTRAR,
  registerRemoteListener,
  type RemoteSnapshotRegistrar,
} from './listeners.js';
import type { WireDocSnap } from './wire-types.js';

export function makeCollectionRef(arm: RemoteArm, path: string): CollectionReference {
  const base = makeQuery(arm, {
    source: { __ref: 'collection', path },
    filters: [],
    orders: [],
    limitFromEnd: false,
  });
  const coll: CollectionReference = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
    id: lastSegment(path),
    path,
    doc(id?: string): DocumentReference {
      if (id === undefined) {
        return makeDocRef(arm, `${path}/${generateAutoId()}`);
      }
      const trimmed = typeof id === 'string' && !id.includes('//') ? id.replace(/^\/+|\/+$/g, '') : '';
      const hasEmptySegment = trimmed.length === 0 || trimmed.split('/').some((seg) => seg.length === 0);
      if (hasEmptySegment) {
        throw invalidArgument(`document path must contain non-empty segments: ${path}/${id}`);
      }
      const sub = `${path}/${trimmed}`;
      if (!isDocumentPath(sub)) {
        throw invalidArgument(`document path must have an even number of segments: ${sub}`);
      }
      return makeDocRef(arm, sub);
    },
    async add(data: DocumentData, _opts?: OperationOptions): Promise<DocumentReference> {
      // The worker mints the id (`addDoc`), so creation is one round-trip
      // and the id is authoritative from the shared sandbox.
      const res = (await armOp(arm, {
        method: 'addDoc',
        collectionPath: path,
        data: encodeWriteData(data),
        valueEncoding: DOC_VALUE_ENCODING,
      })) as { id: string; path: string };
      return makeDocRef(arm, res.path);
    },
  });
  return coll;
}

export function makeDocRef(arm: RemoteArm, path: string): DocumentReference {
  const ref: DocumentReference & {
    [REMOTE_SNAPSHOT_REGISTRAR]: RemoteSnapshotRegistrar;
    onSnapshot: typeof chainableOnSnapshot;
  } = {
    id: lastSegment(path),
    path,
    get parent(): CollectionReference {
      return makeCollectionRef(arm, parentCollectionPath(path));
    },
    collection(name: string): CollectionReference {
      const sub = joinResourcePath(path, name);
      if (!isCollectionPath(sub)) {
        throw invalidArgument(`collection path must have an odd number of segments: ${path}/${name}`);
      }
      return makeCollectionRef(arm, sub);
    },
    async get(_opts?: OperationOptions): Promise<DocumentSnapshot> {
      const wire = (await armOp(arm, { method: 'getDoc', path })) as WireDocSnap;
      return makeDocumentSnapshot(ref, wire);
    },
    async create(data: DocumentData, _opts?: OperationOptions): Promise<void> {
      await armOp(arm, {
        method: 'batchCommit',
        writes: [{ method: 'create', path, data: encodeWriteData(data), valueEncoding: DOC_VALUE_ENCODING }],
      });
    },
    async set(data: DocumentData, options?: SetOptions): Promise<void> {
      const op: {
        method: 'setDoc';
        path: string;
        data: unknown;
        valueEncoding: typeof DOC_VALUE_ENCODING;
        options?: WireSetOptions;
      } = {
        method: 'setDoc',
        path,
        data: encodeWriteData(data),
        valueEncoding: DOC_VALUE_ENCODING,
      };
      const wireOptions = setOptionsForWire(options);
      if (wireOptions !== undefined) {
        op.options = wireOptions;
      }
      await armOp(arm, op);
    },
    // Argument errors throw synchronously, as the Admin SDK's do.
    update(dataOrField: unknown, ...preconditionOrValues: unknown[]): Promise<void> {
      const { fields } = parseAdminUpdateArguments(dataOrField, preconditionOrValues);
      const encoded = encodeUpdateFields(fields);
      return armOp(arm, { method: 'updateDoc', path, fields: encoded, valueEncoding: DOC_VALUE_ENCODING }).then(
        () => undefined,
      );
    },
    async delete(_opts?: OperationOptions): Promise<void> {
      await armOp(arm, { method: 'deleteDoc', path });
    },
    [REMOTE_SNAPSHOT_REGISTRAR]: (options, onNext, onError) =>
      registerRemoteListener(arm, { __ref: 'doc', path }, options, onNext, onError),
    onSnapshot: chainableOnSnapshot,
  };
  registerActivityValue(ref, boundedActivityIdentity('reference', path));
  registerReferenceQueryValue(ref, path, arm.sandbox, new InternalReference(path));
  return ref;
}

function setOptionsForWire(options?: SetOptions): WireSetOptions | undefined {
  const wire = toWireSetOptions(options);
  if (!wire) return undefined;
  return wire.merge !== undefined || wire.mergeFields !== undefined ? wire : undefined;
}
