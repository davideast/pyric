/**
 * Operation sequence types, synthetic path/payload pools, and Storage security
 * ruleset pool for the seeded Storage differential harness (`sandbox` vs `hosted`).
 */

export const PROJECT_ID = 'pyric-storage-diff';
export const DEFAULT_BUCKET_NAME = 'pyric-storage-diff.firebasestorage.app';

/** Deterministic starting epoch (2026-06-01T00:00:00.000Z) frozen on both planes. */
export const BASE_CLOCK_MS = Date.UTC(2026, 5, 1, 0, 0, 0, 0);

export const OBJECT_PATHS = [
  'public/a.txt',
  'public/b.json',
  'public/nested/c.bin',
  'public/nested/d.txt',
  'public/nested/deep/e.txt',
  'users/alice/doc1.txt',
  'users/alice/sub/pic.png',
  'users/bob/doc1.txt',
  'users/bob/notes.txt',
  'restricted/admin.json',
  'restricted/secret.bin',
] as const;

export const LIST_PREFIXES = [
  '',
  'public',
  'public/nested',
  'users',
  'users/alice',
  'users/bob',
  'restricted',
  'empty-dir',
] as const;

export const CONTENT_TYPES = [
  'text/plain',
  'application/json',
  'application/octet-stream',
  'image/png',
  'text/csv',
] as const;

export const CACHE_CONTROLS = [
  'public, max-age=60',
  'no-cache',
  'private, max-age=300',
] as const;

export const CONTENT_LANGUAGES = [
  'en',
  'fr',
  'es',
] as const;

export const AUTH_USERS: ReadonlyArray<{ uid: string; claims?: Record<string, unknown> }> = [
  { uid: 'alice' },
  { uid: 'bob' },
  { uid: 'carol', claims: { role: 'admin' } },
];

export const STORAGE_RULES_POOL: readonly string[] = [
  // 0: Open read/write (used for baseline parity and final full-tree readout).
  `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /{allPaths=**} {
      allow read, write: if true;
    }
  }
}`,
  // 1: Authenticated-only reads & writes.
  `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /{allPaths=**} {
      allow read, write: if request.auth != null;
    }
  }
}`,
  // 2: Owner-scoped user folders + public read/size-capped create + admin restricted.
  `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /public/{allPaths=**} {
      allow read: if true;
      allow create: if request.resource.size <= 128;
      allow update: if request.auth != null && request.resource.contentType != 'image/png';
      allow delete: if request.auth != null;
    }
    match /users/{uid}/{allPaths=**} {
      allow read, write: if request.auth != null && request.auth.uid == uid;
    }
    match /restricted/{allPaths=**} {
      allow read, write: if request.auth != null && request.auth.token.role == 'admin';
    }
  }
}`,
  // 3: Split verb rules (get vs list, create vs update vs delete).
  `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /public/{allPaths=**} {
      allow get: if true;
      allow list: if request.auth != null;
      allow create: if request.auth != null && request.resource.size <= 64;
      allow update: if request.auth != null && request.auth.uid == 'alice';
      allow delete: if request.auth != null && request.auth.token.role == 'admin';
    }
    match /users/{uid}/{allPaths=**} {
      allow get, list: if request.auth != null;
      allow create, update, delete: if request.auth != null && request.auth.uid == uid;
    }
    match /restricted/{allPaths=**} {
      allow read, write: if false;
    }
  }
}`,
  // 4: Deny all.
  `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /{allPaths=**} {
      allow read, write: if false;
    }
  }
}`,
];

export interface MetadataPatchSpec {
  contentType?: string;
  cacheControl?: string | null;
  contentDisposition?: string | null;
  contentLanguage?: string | null;
  customMetadata?: Record<string, string | null>;
}

export type StorageStringFormat = 'raw' | 'base64' | 'base64url' | 'data_url';

export type StorageStep =
  | {
      op: 'uploadBytes';
      path: string;
      bytes: number[];
      contentType?: string;
      cacheControl?: string;
      customMetadata?: Record<string, string>;
    }
  | {
      op: 'uploadString';
      path: string;
      value: string;
      format: StorageStringFormat;
      contentType?: string;
      customMetadata?: Record<string, string>;
    }
  | { op: 'getMetadata'; path: string }
  | { op: 'updateMetadata'; path: string; patch: MetadataPatchSpec }
  | { op: 'getBytes'; path: string; maxDownloadSizeBytes?: number }
  | { op: 'getDownloadURL'; path: string }
  | { op: 'list'; prefix: string; maxResults?: number; pages: number }
  | { op: 'listAll'; prefix: string }
  | { op: 'deleteObject'; path: string }
  | { op: 'signIn'; uid: string; claims?: Record<string, unknown> }
  | { op: 'signOut' }
  | { op: 'rules'; rules: number };

export interface Sequence {
  seed: number;
  initialRules: number;
  steps: StorageStep[];
}
