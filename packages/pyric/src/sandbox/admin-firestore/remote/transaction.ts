/**
 * `Transaction` for the remote arm.
 *
 * TRANSACTIONS: the worker exposes no interactive transaction session; the
 * protocol is optimistic — every `tx.get` is an ordinary `getDoc`/`getDocs`
 * op recorded into a client-held read-set, and ONE `txnCommit` op ships
 * `{ reads, writes }`. The worker re-reads each path inside a real sandbox
 * transaction and compares SERIALIZED JSON STRINGS. The read-set therefore
 * echoes the worker's ORIGINAL `SerializedDocData.json` strings verbatim —
 * re-serializing rehydrated data on this side would risk cross-process
 * key-order/format drift and phantom aborts (livelock under retry). On
 * `{ code: 'aborted' }` the update function is re-run with a fresh
 * transaction, up to {@link TXN_MAX_ATTEMPTS} attempts (the worker client's
 * model, which itself matches the Firestore SDK default).
 */

import { SandboxError } from 'pyric/sandbox';
import type {
  DocumentData,
  DocumentReference,
  DocumentSnapshot,
  Query,
  QuerySnapshot,
  SetOptions,
  Transaction,
} from 'pyric/sandbox/admin-compat';
import { READ_AFTER_WRITE_MESSAGE } from '../../../firestore/sandbox/transaction-types.js';
import { armOp, type RemoteArm } from './channel.js';
import { DOC_VALUE_ENCODING, encodeUpdateFields, encodeWriteData } from './value-codec.js';
import { parseAdminUpdateArguments } from '../../../firestore/sandbox/admin-compat/field-path.js';
import { makeDocumentSnapshot, makeQuerySnapshot } from './snapshots.js';
import { buildDescriptor, queryStateOf, validateExecutable, type QueryState } from './query.js';
import { toWireSetOptions } from './batch.js';
import type {
  WireDocSnap,
  WireQuerySnap,
  WireTxnQueryRead,
  WireTxnRead,
  WireWrite,
} from './wire-types.js';

/** Matches the worker client's retry cap (and the Firestore SDK default). */
const TXN_MAX_ATTEMPTS = 5;
let remoteTxnAttemptSeq = 0;

export async function runRemoteTransaction<R>(
  arm: RemoteArm,
  fn: (tx: Transaction) => Promise<R> | R,
  maxAttempts = TXN_MAX_ATTEMPTS,
): Promise<R> {
  if (maxAttempts < 1) {
    throw new SandboxError('invalid-argument', 'Max attempts must be at least 1');
  }
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    // Fresh attempt id + read-set + write buffer per attempt so all reads in
    // one attempt observe a single point-in-time snapshot on the worker host.
    remoteTxnAttemptSeq += 1;
    const txnId = `rtx-${Date.now().toString(36)}-${remoteTxnAttemptSeq.toString(36)}`;
    let issuedRead = false;
    const reads: WireTxnRead[] = [];
    const queryReads: WireTxnQueryRead[] = [];
    const writes: WireWrite[] = [];

    // READS-BEFORE-WRITES: the local arm's engine transaction throws
    // `failed-precondition` (ReadAfterWriteError) when a read follows any
    // write — the Admin SDK contract. The remote arm buffers writes
    // client-side, so without this gate a `tx.get` after `tx.set` would
    // issue a plain getDoc against PRE-transaction state and commit
    // silently on stale data. Enforce the same contract, same message.
    const assertReadsAllowed = (): void => {
      if (writes.length > 0) {
        throw new SandboxError('failed-precondition', READ_AFTER_WRITE_MESSAGE);
      }
    };

    const tx: Transaction = {
      // Overloaded on the surface (doc ref vs query); runtime dispatch on
      // the remote query brand — mirrors the local structural `isQuery`.
      get(refOrQuery: DocumentReference | Query): Promise<never> {
        assertReadsAllowed();
        const state = queryStateOf(refOrQuery);
        if (state !== undefined) {
          return txGetQuery(state) as Promise<never>;
        }
        return txGetDoc(refOrQuery as DocumentReference) as Promise<never>;
      },
      create(ref: DocumentReference, data: DocumentData): Transaction {
        writes.push({ method: 'create', path: ref.path, data: encodeWriteData(data), valueEncoding: DOC_VALUE_ENCODING });
        return tx;
      },
      set(ref: DocumentReference, data: DocumentData, options?: SetOptions): Transaction {
        const write: WireWrite = { method: 'set', path: ref.path, data: encodeWriteData(data), valueEncoding: DOC_VALUE_ENCODING };
        const wireOptions = toWireSetOptions(options);
        const hasWireOptions = wireOptions !== undefined;
        if (hasWireOptions) write.options = wireOptions;
        writes.push(write);
        return tx;
      },
      update(ref: DocumentReference, dataOrField: unknown, ...preconditionOrValues: unknown[]): Transaction {
        const { fields } = parseAdminUpdateArguments(dataOrField, preconditionOrValues);
        writes.push({ method: 'update', path: ref.path, fields: encodeUpdateFields(fields), valueEncoding: DOC_VALUE_ENCODING });
        return tx;
      },
      delete(ref: DocumentReference): Transaction {
        writes.push({ method: 'delete', path: ref.path });
        return tx;
      },
    };

    async function txGetDoc(ref: DocumentReference): Promise<DocumentSnapshot> {
      issuedRead = true;
      const wire = (await armOp(arm, { method: 'getDoc', path: ref.path, txnId })) as WireDocSnap;
      // READ-SET INVARIANT: record the worker's ORIGINAL serialized
      // envelope verbatim. The worker validates by re-serializing the
      // current doc IN ITS OWN process and comparing JSON strings —
      // echoing its bytes back is what keeps the comparison deterministic
      // (re-serializing rehydrated data here would phantom-abort).
      reads.push({
        path: wire.path ?? ref.path,
        data: wire.exists && wire.data ? wire.data : null,
      });
      return makeDocumentSnapshot(ref, wire);
    }

    async function txGetQuery(state: QueryState): Promise<QuerySnapshot> {
      validateExecutable(state);
      const target = buildDescriptor(state);
      issuedRead = true;
      const wire = (await armOp(arm, {
        method: 'getDocs',
        source: target,
        txnId,
      })) as WireQuerySnap;
      // Register every returned doc in the read-set (the local arm's
      // `simTx.getAll` registration) — again echoing the original bytes —
      // and record the query descriptor + ordered result paths so phantom
      // inserts or membership changes abort at commit time even on empty sets.
      const docPaths: string[] = [];
      for (const row of wire.docs) {
        const docPath = row.path ?? row.id;
        docPaths.push(docPath);
        reads.push({ path: docPath, data: row.data ?? null });
      }
      queryReads.push({ target, docPaths });
      return makeQuerySnapshot(arm, wire);
    }

    let result: R;
    try {
      result = await fn(tx);
    } catch (callbackErr) {
      if (issuedRead) {
        armOp(arm, {
          method: 'txnCommit',
          txnId,
          abortOnly: true,
          reads: [],
          writes: [],
        }).catch(() => {});
      }
      throw callbackErr;
    }

    try {
      await armOp(arm, {
        method: 'txnCommit',
        txnId,
        reads,
        ...(queryReads.length > 0 ? { queryReads } : {}),
        writes,
      });
      return result;
    } catch (err) {
      if (err instanceof SandboxError && err.code === 'aborted') {
        continue; // read-set conflict — re-run fn with fresh reads
      }
      throw err;
    }
  }

  // Production check (2026-10-17, @google-cloud/firestore 7.11.2, the client
  // firebase-admin 13 wraps): concurrent server transactions that run out of
  // attempts reject with gRPC code 10 ABORTED ("Aborted due to
  // cross-transaction contention"), at maxAttempts 1 and 2 alike. The Web SDK
  // surfaces `failed-precondition` instead (see
  // observations/firestore/firestore-transaction-contention-retries.json), so
  // the Admin arm keeps `aborted`. pyric reports the string form of the code,
  // as it does for every Admin error, not the numeric gRPC status.
  throw new SandboxError(
    'aborted',
    `Transaction failed after ${maxAttempts} attempts due to repeated conflicts. ` +
      'Another writer is concurrently updating the same documents.',
  );
}
