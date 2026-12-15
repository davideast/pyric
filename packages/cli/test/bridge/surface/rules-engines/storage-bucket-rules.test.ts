/**
 * Per-bucket Cloud Storage rules selection in `rules.set`, `rules.lint`, and
 * `rules.simulate` (#1313).
 */
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'bun:test';
import { initializeSandbox } from 'pyric/sandbox';
import { getStorage as appStorage, ref, uploadBytes } from 'pyric/storage';
import { createAppForSandbox } from 'pyric/app/internal';
import { createSurfaceContext } from '../../../../src/bridge/surface/context.js';
import { METHODS_BY_KEY } from '../../../../src/bridge/surface/index.js';
import { callMethod } from '../../../../src/bridge/surface/method-call.js';
import { installServedStorageRules } from '../../../../src/serve/storage-rules-install.js';

const DEFAULT_BUCKET = 'demo-app.appspot.com';
const MEDIA_BUCKET = 'media-bucket';

const OPEN_RULES = `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /{allPaths=**} {
      allow read, write: if true;
    }
  }
}`;

const SIGNED_IN_RULES = `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /{allPaths=**} {
      allow read, write: if request.auth != null;
    }
  }
}`;

const CLEAN_RULES = `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /users/{uid}/{file} {
      allow read: if request.auth != null && request.auth.uid == uid;
      allow write: if request.auth != null && request.auth.uid == uid && request.resource.size < 1024;
    }
  }
}`;

function servedContext(knownDefault = true) {
  const sandbox = initializeSandbox();
  installServedStorageRules(sandbox, {
    storageRules: null,
    projectKey: `/rules-bucket-${Math.random()}`,
    storageBucketRules: {
      [MEDIA_BUCKET]: { rules: OPEN_RULES, rulesHash: 'm' },
      [DEFAULT_BUCKET]: { rules: CLEAN_RULES, rulesHash: 'd' },
    },
  });
  const ctx = createSurfaceContext(sandbox);
  if (knownDefault) {
    ctx.storageBucketName = () => DEFAULT_BUCKET;
  }
  return { sandbox, ctx };
}

describe('rules.{set,lint,simulate} bucket selection (#1313)', () => {
  const setMethod = METHODS_BY_KEY.get('rules.set')!;
  const lintMethod = METHODS_BY_KEY.get('rules.lint')!;
  const simulateMethod = METHODS_BY_KEY.get('rules.simulate')!;

  it('rules.lint --bucket lints the named bucket rules without touching other buckets', async () => {
    const { ctx } = servedContext();

    const defaultLint = await callMethod(lintMethod, { service: 'storage' }, ctx);
    expect(defaultLint.ok).toBe(true);

    const explicitDefaultLint = await callMethod(
      lintMethod,
      { service: 'storage', bucket: 'default' },
      ctx,
    );
    expect(explicitDefaultLint.ok).toBe(true);

    const mediaLint = await callMethod(
      lintMethod,
      { service: 'storage', bucket: MEDIA_BUCKET },
      ctx,
    );
    expect(mediaLint.ok).toBe(false);
    expect(mediaLint.summary).toContain(`on ${MEDIA_BUCKET}`);
    const codes = ((mediaLint.data as { issues: Array<{ code: string }> }).issues).map((i) => i.code);
    expect(codes).toContain('SEC-1');

    const mediaGsLint = await callMethod(
      lintMethod,
      { service: 'storage', bucket: `gs://${MEDIA_BUCKET}` },
      ctx,
    );
    expect(mediaGsLint.ok).toBe(false);

    const undeployedLint = await callMethod(
      lintMethod,
      { service: 'storage', bucket: 'other-bucket' },
      ctx,
    );
    expect(undeployedLint.ok).toBe(false);
    expect(undeployedLint.summary).toContain('none are deployed to bucket "other-bucket"');
  });

  it('rules.set --bucket installs rules on only the named bucket, even before default bucket is known', async () => {
    const { sandbox, ctx } = servedContext(false);
    const app = createAppForSandbox(
      sandbox,
      { projectId: 'demo-app', storageBucket: DEFAULT_BUCKET },
      `app-${Math.random()}`,
    );
    const upload = (bucketUrl?: string) =>
      uploadBytes(ref(appStorage(app, bucketUrl), 'uploads/a.txt'), new Uint8Array([1])).then(
        () => 'ok',
        (error: { code?: string }) => error.code ?? String(error),
      );

    expect(await upload(`gs://${MEDIA_BUCKET}`)).toBe('ok');

    // Default bucket without name is still refused until a page names it.
    const defaultRefused = await callMethod(
      setMethod,
      { service: 'storage', rules: OPEN_RULES },
      ctx,
    );
    expect(defaultRefused.ok).toBe(false);
    expect(defaultRefused.data).toEqual({ code: 'default-bucket-name-unknown' });

    // Named bucket installs directly without needing default bucket name.
    const setMedia = await callMethod(
      setMethod,
      { service: 'storage', bucket: `gs://${MEDIA_BUCKET}`, rules: SIGNED_IN_RULES },
      ctx,
    );
    expect(setMedia.ok).toBe(true);
    expect(setMedia.summary).toContain(MEDIA_BUCKET);
    expect(await upload(`gs://${MEDIA_BUCKET}`)).toBe('storage/unauthorized');
    expect(await upload()).toBe('storage/unauthorized');

    // Setting the default bucket by explicit name updates only the default bucket.
    const setDefault = await callMethod(
      setMethod,
      { service: 'storage', bucket: DEFAULT_BUCKET, rules: OPEN_RULES },
      ctx,
    );
    expect(setDefault.ok).toBe(true);
    expect(await upload()).toBe('ok');
    expect(await upload(`gs://${MEDIA_BUCKET}`)).toBe('storage/unauthorized');
  });

  it('keeps single-ruleset mode when setting rules on the default bucket by name', async () => {
    const sandbox = initializeSandbox();
    const ctx = createSurfaceContext(sandbox);
    ctx.storageBucketName = () => DEFAULT_BUCKET;
    const setRes = await callMethod(
      setMethod,
      { service: 'storage', bucket: DEFAULT_BUCKET, rules: OPEN_RULES },
      ctx,
    );
    expect(setRes.ok).toBe(true);
    expect(setRes.summary).toBe('Storage rules installed.');
    const simOther = await callMethod(
      simulateMethod,
      { service: 'storage', bucket: 'other-bucket', operation: 'create', path: 'a.txt' },
      ctx,
    );
    expect(simOther.ok).toBe(true);
    expect((simOther.data as { allowed: boolean }).allowed).toBe(true);
  });

  it('refuses bucket on non-storage services and rejects object-path bucket URLs', async () => {
    const { ctx } = servedContext();
    for (const [method, baseArgs] of [
      [setMethod, { service: 'firestore', rules: "rules_version = '2'; service cloud.firestore { match /databases/{d}/documents { match /{p=**} { allow read: if false; } } }" }],
      [lintMethod, { service: 'database' }],
      [simulateMethod, { service: 'firestore', operation: 'get', path: 'a/b' }],
    ] as const) {
      const refused = await callMethod(method, { ...baseArgs, bucket: MEDIA_BUCKET }, ctx);
      expect(refused.ok).toBe(false);
      expect((refused.data as { field?: string }).field).toBe('bucket');
    }

    const badUrl = await callMethod(
      lintMethod,
      { service: 'storage', bucket: 'gs://media-bucket/path/file.txt' },
      ctx,
    );
    expect(badUrl.ok).toBe(false);
    expect((badUrl.data as { field?: string }).field).toBe('bucket');
  });

  it('suggests bucket when bucketUrl rename is passed to rules methods', async () => {
    const { ctx } = servedContext();
    const renamed = await callMethod(
      lintMethod,
      { service: 'storage', bucketUrl: `gs://${MEDIA_BUCKET}` },
      ctx,
    );
    expect(renamed.ok).toBe(false);
    expect(renamed.summary).toContain("Pass 'bucket' instead of 'bucketUrl'");
  });
});
