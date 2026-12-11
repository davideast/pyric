import { SandboxError } from 'pyric/sandbox';
import { FirestoreCompatError } from 'pyric/sandbox/admin-compat';
import { FirebaseError } from '../sandbox/internal/firebase-error.js';
import { TransactionReadDeniedError } from './sandbox/transaction.js';
import { FirestoreError } from './types.js';

interface CodedError extends Error {
  code: string;
  denialContext?: unknown;
  remediation?: unknown;
  request?: unknown;
  resource?: unknown;
  query?: unknown;
  rule?: unknown;
  queryProof?: unknown;
}

function isFirebaseErrorLike(error: unknown): boolean {
  return error instanceof FirebaseError
    || (error instanceof Error
      && error.name === 'FirebaseError'
      && typeof (error as { code?: unknown }).code === 'string');
}

function isSandboxBoundaryError(error: unknown): error is CodedError {
  if (!(error instanceof Error)) return false;
  if (typeof (error as { code?: unknown }).code !== 'string') return false;
  if (
    error instanceof SandboxError
    || error instanceof FirestoreCompatError
    || error instanceof TransactionReadDeniedError
    || error instanceof FirestoreError
  ) {
    return true;
  }
  // Cross-copy fallback when src and dist modules both load in the same process.
  if (error.name === 'SandboxError') return true;
  if ((error.name === 'FirestoreError' || error.name === 'TransactionReadDeniedError') && 'simError' in error) {
    return true;
  }
  return false;
}

/** Translate sandbox-layer errors at the modular Firestore boundary. */
export function toFirestoreFirebaseError(error: unknown): unknown {
  if (isFirebaseErrorLike(error) || !isSandboxBoundaryError(error)) return error;
  const customData: Record<string, unknown> = {};
  if (error.denialContext !== undefined) customData.denialContext = error.denialContext;
  if (error.remediation !== undefined) customData.remediation = error.remediation;
  const translated = new FirebaseError(
    error.code,
    error.message,
    Object.keys(customData).length === 0 ? undefined : customData,
  );
  // Sandbox diagnostics predate FirebaseError.customData and are part of the
  // worker-relay contract, which serializes these fields from the error's
  // top level. Keep both views so modular callers get Firebase's class shape
  // without losing the sandbox debugger frame.
  if (error.denialContext !== undefined) {
    Object.assign(translated, { denialContext: error.denialContext });
  }
  if (error.remediation !== undefined) {
    Object.assign(translated, { remediation: error.remediation });
  }
  for (const field of ['request', 'resource', 'query', 'rule', 'queryProof'] as const) {
    if (error[field] !== undefined) Object.assign(translated, { [field]: error[field] });
  }
  return translated;
}

export async function withFirestoreFirebaseError<T>(
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw toFirestoreFirebaseError(error);
  }
}
