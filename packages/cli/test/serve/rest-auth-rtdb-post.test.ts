import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getFirestore } from 'pyric/firestore';
import { initializeSandbox, type LocalSandbox } from 'pyric/sandbox';
import { encodeJson, getClock } from 'pyric/sandbox/internal';
import { createRestAuthRtdbHandler } from '../../src/serve/rest-auth-rtdb.js';
import { silentServeLogger, startStaticServer, type ServeHandle } from '../../src/serve/server.js';
import { setDatabaseRules } from '../../src/serve/worker/host/rules.js';
import { ensureAuth, type HostCtx } from '../../src/serve/worker/host.js';
import { useTempDirs } from '../use-temp-dirs.js';

const PROJECT_ID = 'demo-project';
const makeTempDir = useTempDirs('pyric-rest-rtdb-post-');
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const next = cleanups.pop();
    if (next !== undefined) await next();
  }
});

function makeUnsignedOidcJwt(claims: Record<string, unknown>): string {
  return `${encodeJson({ alg: 'none', typ: 'JWT' })}.${encodeJson(claims)}.`;
}

async function startDirectRestServer(options?: {
  publicDir?: string | null;
  refuseWrites?: (action: string) => void;
}): Promise<{ server: ServeHandle; ctx: HostCtx; sandbox: LocalSandbox; flushCount: () => number }> {
  const sandbox = initializeSandbox();
  let flushes = 0;
  const ctx: HostCtx = {
    sandbox,
    flushPersistence: async () => {
      flushes += 1;
    },
    db: getFirestore(sandbox),
    instanceId: 'rtdb-post-ctx',
    rtdbProjectId: PROJECT_ID,
    defaultRtdbInstance: `${PROJECT_ID}-default-rtdb`,
    subs: new Map(),
  };
  ensureAuth(ctx);
  let ownWriteRefusal: ((write: { action: string }) => Error) | undefined;
  if (options?.refuseWrites !== undefined) {
    const onRefuse = options.refuseWrites;
    ownWriteRefusal = (write) => {
      onRefuse(write.action);
      return new Error(`Write refused in live mode: ${write.action}`);
    };
  }
  const restHandler = createRestAuthRtdbHandler({ ctx, ownWriteRefusal });
  let publicDir: string | null = null;
  if (options?.publicDir !== undefined) {
    publicDir = options.publicDir;
  }
  const server = await startStaticServer({
    publicDir,
    port: 0,
    host: '127.0.0.1',
    logger: silentServeLogger(),
    restHandler,
  });
  cleanups.push(async () => {
    await server.stop();
    sandbox.dispose();
  });
  return { server, ctx, sandbox, flushCount: () => flushes };
}

async function signInUser(baseUrl: string, uid: string, email: string): Promise<string> {
  const res = await fetch(`${baseUrl}/v1/accounts:signInWithIdp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      postBody: `id_token=${encodeURIComponent(makeUnsignedOidcJwt({ sub: uid, email }))}&providerId=google.com`,
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { idToken: string };
  return body.idToken;
}

describe('RTDB REST POST (push) support', () => {
  it('mints ordered push keys, returns { name }, resolves server timestamps, and reads back pushed payloads', async () => {
    const direct = await startDirectRestServer();
    setDatabaseRules(
      direct.ctx,
      undefined,
      JSON.stringify({ rules: { '.read': 'auth != null', '.write': 'auth != null' } }),
    );
    const idToken = await signInUser(direct.server.url, 'uid-ava', 'ava@example.com');
    const beforeMs = getClock(direct.sandbox).now();
    const flushesBefore = direct.flushCount();

    const firstPost = await fetch(
      `${direct.server.url}/messages.json?auth=${encodeURIComponent(idToken)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          author: 'uid-ava',
          text: 'first message',
          createdAt: { '.sv': 'timestamp' },
        }),
      },
    );
    const afterMs = getClock(direct.sandbox).now();
    expect(firstPost.status).toBe(200);
    expect(firstPost.headers.get('cache-control')).toBe('no-store');
    const firstBody = (await firstPost.json()) as { name: string };
    expect(typeof firstBody.name).toBe('string');
    expect(firstBody.name.startsWith('-')).toBe(true);
    expect(firstBody.name.length).toBe(20);
    expect(direct.flushCount()).toBe(flushesBefore + 1);

    const readFirst = await fetch(
      `${direct.server.url}/messages/${encodeURIComponent(firstBody.name)}.json?auth=${encodeURIComponent(idToken)}`,
    );
    expect(readFirst.status).toBe(200);
    const readFirstBody = (await readFirst.json()) as {
      author: string;
      text: string;
      createdAt: number;
    };
    expect(readFirstBody.author).toBe('uid-ava');
    expect(readFirstBody.text).toBe('first message');
    expect(typeof readFirstBody.createdAt).toBe('number');
    expect(readFirstBody.createdAt).toBeGreaterThanOrEqual(beforeMs);
    expect(readFirstBody.createdAt).toBeLessThanOrEqual(afterMs);

    const secondPost = await fetch(
      `${direct.server.url}/messages.json?auth=${encodeURIComponent(idToken)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ author: 'uid-ava', text: 'second message' }),
      },
    );
    expect(secondPost.status).toBe(200);
    const secondBody = (await secondPost.json()) as { name: string };
    expect(secondBody.name).not.toBe(firstBody.name);
    expect(secondBody.name > firstBody.name).toBe(true);

    const listRes = await fetch(
      `${direct.server.url}/messages.json?auth=${encodeURIComponent(idToken)}`,
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as Record<string, unknown>;
    expect(Object.keys(listBody).sort()).toEqual([firstBody.name, secondBody.name].sort());
  });

  it('supports primitive, null, empty-object, and root POST payloads', async () => {
    const direct = await startDirectRestServer();
    setDatabaseRules(
      direct.ctx,
      undefined,
      JSON.stringify({ rules: { '.read': true, '.write': true } }),
    );

    const primitivePost = await fetch(`${direct.server.url}/tags.json`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify('alpha'),
    });
    expect(primitivePost.status).toBe(200);
    const primitiveBody = (await primitivePost.json()) as { name: string };
    expect(
      await (await fetch(`${direct.server.url}/tags/${primitiveBody.name}.json`)).json(),
    ).toBe('alpha');

    const nullPost = await fetch(`${direct.server.url}/tags.json`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'null',
    });
    expect(nullPost.status).toBe(200);
    const nullBody = (await nullPost.json()) as { name: string };
    expect(nullBody.name.startsWith('-')).toBe(true);
    expect(
      await (await fetch(`${direct.server.url}/tags/${nullBody.name}.json`)).json(),
    ).toBeNull();

    const rootPost = await fetch(`${direct.server.url}/.json`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'root-entry' }),
    });
    expect(rootPost.status).toBe(200);
    const rootBody = (await rootPost.json()) as { name: string };
    expect(
      await (await fetch(`${direct.server.url}/${rootBody.name}.json`)).json(),
    ).toEqual({ kind: 'root-entry' });
  });

  it('routes POST across ?ns=<shard> and x-pyric-database-instance with isolated rules', async () => {
    const direct = await startDirectRestServer();
    setDatabaseRules(
      direct.ctx,
      undefined,
      JSON.stringify({ rules: { '.read': false, '.write': false } }),
    );
    setDatabaseRules(
      direct.ctx,
      'shard-00',
      JSON.stringify({
        rules: {
          events: {
            '.read': 'auth != null',
            $eventId: {
              '.write': "auth != null && auth.uid == 'uid-ava'",
              '.validate': "newData.hasChild('owner') && newData.child('owner').val() == auth.uid",
            },
          },
        },
      }),
    );
    const avaToken = await signInUser(direct.server.url, 'uid-ava', 'ava@example.com');
    const bobToken = await signInUser(direct.server.url, 'uid-bob', 'bob@example.com');

    const postShard = await fetch(
      `${direct.server.url}/events.json?ns=shard-00&auth=${encodeURIComponent(avaToken)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ owner: 'uid-ava', label: 'joined' }),
      },
    );
    expect(postShard.status).toBe(200);
    const postedShard = (await postShard.json()) as { name: string };

    const postHeaderShard = await fetch(`${direct.server.url}/events.json`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${avaToken}`,
        'x-pyric-database-instance': 'https://shard-00.firebaseio.com',
      },
      body: JSON.stringify({ owner: 'uid-ava', label: 'ready' }),
    });
    expect(postHeaderShard.status).toBe(200);
    const postedHeader = (await postHeaderShard.json()) as { name: string };

    const shardRead = await fetch(
      `${direct.server.url}/events.json?ns=shard-00&auth=${encodeURIComponent(avaToken)}`,
    );
    expect(shardRead.status).toBe(200);
    expect(await shardRead.json()).toEqual({
      [postedShard.name]: { owner: 'uid-ava', label: 'joined' },
      [postedHeader.name]: { owner: 'uid-ava', label: 'ready' },
    });

    // Denied by .write rule for another user on shard-00.
    const bobDenied = await fetch(
      `${direct.server.url}/events.json?ns=shard-00&auth=${encodeURIComponent(bobToken)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ owner: 'uid-bob', label: 'blocked' }),
      },
    );
    expect(bobDenied.status).toBe(403);
    expect(await bobDenied.json()).toEqual({ error: 'Permission denied' });

    // Denied by .validate rule even when .write permits the user.
    const invalidOwner = await fetch(
      `${direct.server.url}/events.json?ns=shard-00&auth=${encodeURIComponent(avaToken)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ owner: 'someone-else', label: 'invalid' }),
      },
    );
    expect(invalidOwner.status).toBe(403);
    expect(await invalidOwner.json()).toEqual({ error: 'Permission denied' });

    // Default instance stays locked and untouched.
    const defaultDenied = await fetch(
      `${direct.server.url}/events.json?auth=${encodeURIComponent(avaToken)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ owner: 'uid-ava', label: 'locked' }),
      },
    );
    expect(defaultDenied.status).toBe(403);
  });

  it('enforces ownWriteRefusal, JSON validation, auth failures, 405 Allow header, and ?shallow=true selector', async () => {
    const refusedActions: string[] = [];
    const readOnly = await startDirectRestServer({
      refuseWrites: (action) => refusedActions.push(action),
    });
    const refusedPost = await fetch(`${readOnly.server.url}/items.json`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'blocked' }),
    });
    expect(refusedPost.status).toBe(403);
    expect(refusedActions).toEqual(['rtdb.rest.post']);

    const siteDir = makeTempDir();
    mkdirSync(siteDir, { recursive: true });
    writeFileSync(join(siteDir, 'manifest.json'), JSON.stringify({ short_name: 'static-app' }));

    const direct = await startDirectRestServer({ publicDir: siteDir });
    setDatabaseRules(
      direct.ctx,
      undefined,
      JSON.stringify({ rules: { '.read': true, '.write': true } }),
    );
    const flushesBefore = direct.flushCount();

    const invalidJson = await fetch(`${direct.server.url}/items.json`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-valid-json',
    });
    expect(invalidJson.status).toBe(400);
    expect(await invalidJson.json()).toEqual({ error: 'Invalid JSON data.' });

    const emptyBody = await fetch(`${direct.server.url}/items.json`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '',
    });
    expect(emptyBody.status).toBe(400);
    expect(await emptyBody.json()).toEqual({ error: 'Invalid JSON data.' });

    const invalidKey = await fetch(`${direct.server.url}/items.json`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ 'bad.key': 1 }),
    });
    expect(invalidKey.status).toBe(400);

    const forgedAuth = await fetch(`${direct.server.url}/items.json?auth=forged.jwt.token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'nope' }),
    });
    expect(forgedAuth.status).toBe(401);
    expect(await forgedAuth.json()).toEqual({ error: 'Could not parse auth token.' });
    expect(direct.flushCount()).toBe(flushesBefore);

    const methodNotAllowed = await fetch(`${direct.server.url}/items.json`, {
      method: 'OPTIONS',
    });
    expect(methodNotAllowed.status).toBe(405);
    expect(methodNotAllowed.headers.get('allow')).toBe('GET, PUT, POST, PATCH, DELETE');

    // Static manifest.json stays served without an explicit RTDB REST selector,
    // while ?shallow=true explicitly selects the RTDB REST endpoint.
    const staticManifest = await fetch(`${direct.server.url}/manifest.json`);
    expect(staticManifest.status).toBe(200);
    expect(await staticManifest.json()).toEqual({ short_name: 'static-app' });

    const shallowManifest = await fetch(`${direct.server.url}/manifest.json?shallow=true`);
    expect(shallowManifest.status).toBe(200);
    expect(await shallowManifest.json()).toBeNull();
  });
});
