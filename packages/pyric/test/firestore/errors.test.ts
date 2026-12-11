import { describe, expect, it } from 'bun:test';
import { SandboxError } from 'pyric/sandbox';
import { FirebaseError } from '../../src/sandbox/internal/firebase-error.js';
import {
  toFirestoreFirebaseError,
  withFirestoreFirebaseError,
} from '../../src/firestore/errors.js';

describe('Firestore modular error translation', () => {
  it('passes through FirebaseError, custom coded user errors, and non-coded values unchanged', async () => {
    const firebase = new FirebaseError('permission-denied', 'denied');
    const plain = new Error('plain');
    const customCoded = Object.assign(new Error('custom domain failure'), {
      code: 'INSUFFICIENT_FUNDS',
    });
    const customNotFound = Object.assign(new Error('missing'), { code: 'not-found' });

    expect(toFirestoreFirebaseError(firebase)).toBe(firebase);
    expect(toFirestoreFirebaseError(plain)).toBe(plain);
    expect(toFirestoreFirebaseError(customCoded)).toBe(customCoded);
    expect(toFirestoreFirebaseError(customNotFound)).toBe(customNotFound);

    let caught: unknown;
    try {
      await withFirestoreFirebaseError(async () => {
        throw customCoded;
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBe(customCoded);
  });

  it('preserves sandbox diagnostics on both the public error and customData', () => {
    const denialContext = {
      engine: 'firestore' as const,
      auth: null,
      reasons: ['denied'],
      request: { method: 'create', path: 'locked/x' },
    };
    const source = new SandboxError({
      code: 'permission-denied',
      message: 'denied',
      denialContext,
      remediation: 'sign in',
    });

    const translated = toFirestoreFirebaseError(source) as FirebaseError & {
      denialContext?: unknown;
      remediation?: unknown;
    };
    expect(translated).toBeInstanceOf(FirebaseError);
    expect(translated.code).toBe('permission-denied');
    expect(translated.denialContext).toBe(denialContext);
    expect(translated.remediation).toBe('sign in');
    expect(translated.customData).toEqual({ denialContext, remediation: 'sign in' });
  });

  it('rethrows a SandboxError rejection as a FirebaseError', async () => {
    const source = new SandboxError('not-found', 'missing');
    await expect(withFirestoreFirebaseError(async () => { throw source; }))
      .rejects.toBeInstanceOf(FirebaseError);
  });
});
