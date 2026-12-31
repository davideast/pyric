/**
 * Unit tests for active-project and storage-bucket scoping helpers used by
 * `@pyric/cli/register`'s server-side Storage `fetch()` interceptor.
 */
import { describe, expect, it } from 'bun:test';
import { isStorageFetchDisabled, STORAGE_FETCH_ENV } from '../../src/register/storage-fetch.js';
import {
  bucketBelongsToScope,
  CLIENT_APP_OPTIONS_REGISTRY,
  normalizeBucketId,
  readEnvStorageScope,
  readProcessAppStorageScope,
  type ActiveStorageScope,
} from '../../src/register/storage-fetch-scope.js';

const ADMIN_APP_REGISTRY = Symbol.for('pyric.admin.app.registry');
const ADMIN_CREDENTIAL_PROJECT_ID = Symbol.for('pyric.admin.credential.projectId');

describe('storage-fetch-scope helpers', () => {
  it('parses PYRIC_REGISTER_FETCH_STORAGE disable values case-insensitively', () => {
    expect(isStorageFetchDisabled({})).toBe(false);
    expect(isStorageFetchDisabled({ [STORAGE_FETCH_ENV]: '1' })).toBe(false);
    expect(isStorageFetchDisabled({ [STORAGE_FETCH_ENV]: 'true' })).toBe(false);
    expect(isStorageFetchDisabled({ [STORAGE_FETCH_ENV]: '0' })).toBe(true);
    expect(isStorageFetchDisabled({ [STORAGE_FETCH_ENV]: 'off' })).toBe(true);
    expect(isStorageFetchDisabled({ [STORAGE_FETCH_ENV]: 'FALSE' })).toBe(true);
    expect(isStorageFetchDisabled({ [STORAGE_FETCH_ENV]: ' Off ' })).toBe(true);
  });

  it('matches active project default buckets, configured buckets, and rejects other buckets', () => {
    const scope: ActiveStorageScope = {
      projectIds: new Set(['demo-project']),
      buckets: new Set(['custom-assets-bucket']),
    };
    expect(bucketBelongsToScope('demo-project.appspot.com', scope)).toBe(true);
    expect(bucketBelongsToScope('demo-project.firebasestorage.app', scope)).toBe(true);
    expect(bucketBelongsToScope('DEMO-PROJECT.APPSPOT.COM', scope)).toBe(true);
    expect(bucketBelongsToScope('custom-assets-bucket', scope)).toBe(true);
    expect(bucketBelongsToScope('other-project.appspot.com', scope)).toBe(false);
    expect(bucketBelongsToScope('other-project.firebasestorage.app', scope)).toBe(false);
    expect(bucketBelongsToScope('public-dataset', scope)).toBe(false);
  });

  it('infers sibling default bucket when only a default-form storageBucket is configured', () => {
    const scope: ActiveStorageScope = {
      projectIds: new Set(),
      buckets: new Set(['demo-project.firebasestorage.app']),
    };
    expect(bucketBelongsToScope('demo-project.firebasestorage.app', scope)).toBe(true);
    expect(bucketBelongsToScope('demo-project.appspot.com', scope)).toBe(true);
    expect(bucketBelongsToScope('other-project.appspot.com', scope)).toBe(false);
  });

  it('normalizes gs:// and trailing slashes and ignores pyric-default', () => {
    expect(normalizeBucketId('gs://demo-project.appspot.com/')).toBe('demo-project.appspot.com');
    expect(normalizeBucketId('pyric-default')).toBeUndefined();
    expect(normalizeBucketId('')).toBeUndefined();
  });

  it('reads project and bucket from FIREBASE_CONFIG and project env vars', () => {
    const scope = readEnvStorageScope({
      FIREBASE_CONFIG: JSON.stringify({
        projectId: 'env-project',
        storageBucket: 'gs://env-custom-bucket/',
      }),
      GOOGLE_CLOUD_PROJECT: 'gcp-project',
    });
    expect(scope.projectIds.has('env-project')).toBe(true);
    expect(scope.projectIds.has('gcp-project')).toBe(true);
    expect(scope.buckets.has('env-custom-bucket')).toBe(true);
  });

  it('reads project and bucket from global admin and client app registries', () => {
    const globals = globalThis as unknown as Record<symbol, unknown>;
    const prevAdmin = globals[ADMIN_APP_REGISTRY];
    const prevClient = globals[CLIENT_APP_OPTIONS_REGISTRY];
    try {
      const cred = { [ADMIN_CREDENTIAL_PROJECT_ID]: 'cred-project' };
      globals[ADMIN_APP_REGISTRY] = new Map([
        ['[DEFAULT]', { options: { projectId: 'admin-project', storageBucket: 'admin-bucket', credential: cred } }],
      ]);
      globals[CLIENT_APP_OPTIONS_REGISTRY] = new Map([
        [{}, { projectId: 'client-project', storageBucket: 'client-bucket' }],
      ]);
      const scope = readProcessAppStorageScope();
      expect([...scope.projectIds].sort()).toEqual(['admin-project', 'client-project', 'cred-project']);
      expect([...scope.buckets].sort()).toEqual(['admin-bucket', 'client-bucket']);
    } finally {
      if (prevAdmin === undefined) delete globals[ADMIN_APP_REGISTRY];
      else globals[ADMIN_APP_REGISTRY] = prevAdmin;
      if (prevClient === undefined) delete globals[CLIENT_APP_OPTIONS_REGISTRY];
      else globals[CLIENT_APP_OPTIONS_REGISTRY] = prevClient;
    }
  });
});
