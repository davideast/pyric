import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { captureFullState, fork } from 'pyric/sandbox';
import { branchDirectory, loadBranch, saveBranch } from 'pyric/sandbox/branches/store';
import { createSandboxRoot, setInlineStorageLimitForTesting } from 'pyric/sandbox/internal';
import { getAdminStorageSandbox, installStorageBackend } from 'pyric/storage/internal';
import { deleteObject, getMetadata, ref, updateMetadata, uploadBytes } from 'pyric/storage';
import { createSurfaceContext } from '../../../src/bridge/surface/context.js';
import { callMethod } from '../../../src/bridge/surface/method-call.js';
import { methodByKey } from '../../../src/bridge/surface/methods/registry.js';
import { createHostedPersistence, hostedStateDirectory } from '../../../src/serve/hosted/persistence.js';
import { createHostedRuntime } from '../../../src/serve/hosted/runtime.js';
import { CHECKPOINT_TABLES } from '../../../src/serve/hosted/persistence/checkpoints.js';
import { HOSTED_SCHEMA_VERSION, openHostedDatabase } from '../../../src/serve/hosted/persistence/database.js';
import { salvageHostedState } from '../../../src/serve/hosted/persistence/salvage.js';

const root = process.argv[2];
const MiB = 1024 * 1024;
const HOUR = 3600_000;
const bucket = 'pyric-default';
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const objectFile = (project: string, hash: string): string =>
  join(hostedStateDirectory(project), 'objects', hash.slice(0, 2), hash);
const sampleBytes = new Uint8Array(2 * MiB).map((_, index) => index % 251);
const LARGE = 300 * MiB;
const largeHash = 'e'.repeat(64);

function age(project: string): void {
  const objects = join(hostedStateDirectory(project), 'objects');
  const past = new Date(Date.now() - HOUR);
  for (const shard of readdirSync(objects).filter(name => /^[0-9a-f]{2}$/.test(name))) {
    for (const name of readdirSync(join(objects, shard))) {
      utimesSync(join(objects, shard, name), past, past);
    }
  }
}

async function openHost(project: string) {
  const persistence = await createHostedPersistence(project);
  await persistence.sweep;
  const sandbox = createSandboxRoot({ mutations: 100, spans: 100 });
  installStorageBackend(sandbox, persistence.storage);
  const storage = getAdminStorageSandbox(sandbox);
  const surface = createSurfaceContext(sandbox, project, undefined, persistence.checkpoints, persistence.branchObjects);
  return {
    persistence,
    sandbox,
    storage,
    surface,
    close() {
      sandbox.dispose();
      persistence.close();
    },
  };
}

function branchObjectHashes(project: string, branchName: string): string[] {
  const database = new DatabaseSync(join(hostedStateDirectory(project), 'state.sqlite'), { readOnly: true });
  try {
    return database
      .prepare('SELECT sha256 FROM branch_objects WHERE name=? ORDER BY sha256')
      .all(branchName)
      .map(row => String(row.sha256));
  } finally {
    database.close();
  }
}

function seedSparseLargeObject(project: string, hash: string, path: string): void {
  const database = new DatabaseSync(join(hostedStateDirectory(project), 'state.sqlite'));
  try {
    const metadata = {
      bucket,
      fullPath: path,
      name: path.slice(path.lastIndexOf('/') + 1),
      size: LARGE,
      generation: '1',
      metageneration: '1',
      timeCreated: '2026-01-01T00:00:00Z',
      updated: '2026-01-01T00:00:00Z',
      contentType: 'video/mp4',
      customMetadata: { speaker: 'alice' },
    };
    const file = objectFile(project, hash);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, '');
    truncateSync(file, LARGE);
    database
      .prepare('INSERT INTO storage_objects (bucket, path, metadata, mime, sha256, size) VALUES (?, ?, ?, ?, ?, ?)')
      .run(bucket, path, JSON.stringify(metadata), 'video/mp4', hash, LARGE);
  } finally {
    database.close();
  }
}

// 1. Hosted sandbox.fork captures 300 MiB Storage object by SHA-256 reference with zero inline bytes
// and records its hashes in SQLite branch_objects.
const project = mkdtempSync(join(root, 'hosted-branch-'));
const sampleHash = sha256(sampleBytes);
{
  const host = await openHost(project);
  await uploadBytes(ref(host.storage, 'media/sample.bin'), sampleBytes, { contentType: 'application/octet-stream' });
  host.close();
  seedSparseLargeObject(project, largeHash, 'videos/keynote.mp4');

  const restoreLimit = setInlineStorageLimitForTesting(16);
  const reopened = await openHost(project);
  try {
    const rssBefore = process.memoryUsage().rss;
    const forked = await callMethod(methodByKey('sandbox.fork'), { branch: 'exp' }, reopened.surface);
    const growth = process.memoryUsage().rss - rssBefore;
    assert.equal(forked.ok, true, forked.summary);
    assert.ok(growth < 32 * MiB, `forking read no object bytes (rss grew ${(growth / MiB).toFixed(1)} MiB)`);

    const dir = branchDirectory(project, 'exp');
    const baseText = readFileSync(join(dir, 'base', 'storage.json'), 'utf8');
    const stateText = readFileSync(join(dir, 'state', 'storage.json'), 'utf8');
    assert.equal(baseText.includes('contentBase64'), false);
    assert.equal(stateText.includes('contentBase64'), false);
    assert.equal(stateText.includes(largeHash), true);
    assert.deepEqual(branchObjectHashes(project, 'exp'), [sampleHash, largeHash].sort());

    const diffed = await callMethod(methodByKey('sandbox.diff'), { branch: 'exp' }, reopened.surface);
    assert.equal(diffed.ok, true, diffed.summary);
    assert.deepEqual((diffed.data as { divergences: unknown[] }).divergences, []);
  } finally {
    restoreLimit();
    reopened.close();
  }
}

// 2. Deleting live objects and running a startup sweep keeps blobs pinned by branch_objects;
// updating metadata on the branch and promoting restores via putReference without copying bytes.
{
  const host = await openHost(project);
  await deleteObject(ref(host.storage, 'media/sample.bin'));
  await deleteObject(ref(host.storage, 'videos/keynote.mp4'));
  host.close();
  age(project);

  const restoreLimit = setInlineStorageLimitForTesting(16);
  const restarted = await openHost(project);
  try {
    assert.ok(existsSync(objectFile(project, sampleHash)), 'branch_objects keeps sample blob across sweep');
    assert.ok(existsSync(objectFile(project, largeHash)), 'branch_objects keeps 300 MiB blob across sweep');

    const loaded = await loadBranch(project, 'exp');
    assert.ok(loaded !== null);
    try {
      await updateMetadata(ref(getAdminStorageSandbox(loaded.branch.sandbox), 'videos/keynote.mp4'), {
        customMetadata: { speaker: 'bob' },
      });
      await saveBranch(project, 'exp', loaded.branch, {
        base: loaded.manifest.base,
        created: loaded.manifest.created,
      });
    } finally {
      loaded.branch.sandbox.dispose();
    }

    const rssBefore = process.memoryUsage().rss;
    const promoted = await callMethod(
      methodByKey('sandbox.promote'),
      { branch: 'exp', confirm: true },
      restarted.surface,
    );
    const growth = process.memoryUsage().rss - rssBefore;
    assert.equal(promoted.ok, true, promoted.summary);
    assert.ok(growth < 32 * MiB, `promoting read no object bytes (rss grew ${(growth / MiB).toFixed(1)} MiB)`);
    assert.deepEqual(branchObjectHashes(project, 'exp'), []);

    const restoredMeta = await getMetadata(ref(restarted.storage, 'videos/keynote.mp4'));
    assert.equal(restoredMeta.size, LARGE);
    assert.deepEqual(restoredMeta.customMetadata, { speaker: 'bob' });
  } finally {
    restoreLimit();
    restarted.close();
  }
}

// 3. Discarding a branch removes its branch_objects rows so a subsequent sweep reclaims unreferenced blobs.
{
  const host = await openHost(project);
  try {
    const forked = await callMethod(methodByKey('sandbox.fork'), { branch: 'temp' }, host.surface);
    assert.equal(forked.ok, true, forked.summary);
    assert.deepEqual(branchObjectHashes(project, 'temp'), [largeHash]);
    await deleteObject(ref(host.storage, 'videos/keynote.mp4'));
    const discarded = await callMethod(methodByKey('sandbox.discard'), { branch: 'temp' }, host.surface);
    assert.equal(discarded.ok, true, discarded.summary);
    assert.deepEqual(branchObjectHashes(project, 'temp'), []);
  } finally {
    host.close();
  }
  age(project);
  const swept = await openHost(project);
  swept.close();
  assert.equal(existsSync(objectFile(project, largeHash)), false, 'sweep reclaims blob after branch discard');
  assert.equal(existsSync(objectFile(project, sampleHash)), false, 'sweep reclaims unreferenced sample blob');
}

// 4. Schema v7 -> v8 upgrade imports pre-existing on-disk branches into branch_objects before sweep,
// and salvage preserves branch_objects + their blobs while validate rejects missing branch blob files.
{
  const upgraded = mkdtempSync(join(root, 'v7-upgrade-'));
  const stateDir = hostedStateDirectory(upgraded);
  mkdirSync(stateDir, { recursive: true });
  const raw = new DatabaseSync(join(stateDir, 'state.sqlite'));
  raw.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE records (namespace TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (namespace, id)) STRICT;
    CREATE TABLE storage_objects (bucket TEXT NOT NULL, path TEXT NOT NULL, metadata TEXT NOT NULL, mime TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL, PRIMARY KEY (bucket, path)) STRICT;
    CREATE TABLE storage_generations (bucket TEXT NOT NULL, path TEXT NOT NULL, generation TEXT NOT NULL, PRIMARY KEY (bucket, path)) STRICT;
    ${CHECKPOINT_TABLES}
    PRAGMA user_version=7;`);
  raw.close();

  const file = objectFile(upgraded, sampleHash);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, sampleBytes);
  age(upgraded);

  const seedSandbox = createSandboxRoot({ mutations: 10, spans: 10 });
  const baseState = await captureFullState(seedSandbox);
  seedSandbox.dispose();
  baseState.storage = [{
    path: 'media/sample.bin',
    sha256: sampleHash,
    size: sampleBytes.byteLength,
    contentType: 'application/octet-stream',
    customMetadata: {},
    blobType: 'application/octet-stream',
    metadata: {
      bucket,
      name: 'sample.bin',
      size: sampleBytes.byteLength,
      generation: '1',
      metageneration: '1',
      timeCreated: '2026-01-01T00:00:00Z',
      updated: '2026-01-01T00:00:00Z',
    },
  }];
  const preExistingBranch = await fork(baseState);
  try {
    await saveBranch(upgraded, 'legacy', preExistingBranch, { base: 'live' });
  } finally {
    preExistingBranch.sandbox.dispose();
  }

  const host = await openHost(upgraded);
  host.close();
  assert.deepEqual(branchObjectHashes(upgraded, 'legacy'), [sampleHash]);
  assert.ok(existsSync(file), 'v7 -> v8 upgrade kept pre-existing branch blob through sweep');

  const salvagedOut = join(root, 'salvaged-branch-objects');
  const report = await salvageHostedState(stateDir, salvagedOut);
  assert.deepEqual(report.excluded, []);
  const salvagedDb = await openHostedDatabase(salvagedOut, { readOnly: true });
  try {
    assert.equal(salvagedDb.schemaVersion(), HOSTED_SCHEMA_VERSION);
    assert.deepEqual(salvagedDb.branchObjects.list('legacy'), [sampleHash]);
    assert.equal(salvagedDb.objects.size(sampleHash), sampleBytes.byteLength);
  } finally {
    salvagedDb.close();
  }

  // Missing blob named by branch_objects refuses startup validation.
  rmSync(file);
  await assert.rejects(() => createHostedPersistence(upgraded), /Hosted state could not be restored/);
}

// 5. Full createHostedRuntime runMethod wiring exercises sandbox.fork / sandbox.discard end-to-end.
{
  const runtimeProject = mkdtempSync(join(root, 'hosted-runtime-'));
  const payload = {
    rules: null, rulesHash: null, storageRules: null, storageRulesHash: null,
    bridgeUrl: null, seed: null, capture: false, hosted: true, projectKey: runtimeProject,
  };
  const runtime = await createHostedRuntime(payload, 'http://127.0.0.1:1', () => {}, runtimeProject, { record: false });
  const conn = {};
  try {
    const uploaded = await runtime.runMethod(
      {
        key: 'storage.uploadBytes',
        args: { path: 'assets/note.txt', contentBase64: Buffer.from('hello hosted branch', 'utf8').toString('base64') },
        projectDir: runtimeProject,
      },
      conn,
    );
    assert.equal(uploaded.ok, true, uploaded.summary);
    const forked = await runtime.runMethod(
      { key: 'sandbox.fork', args: { branch: 'rt-exp' }, projectDir: runtimeProject },
      conn,
    );
    assert.equal(forked.ok, true, forked.summary);
    const expectedHash = sha256(new TextEncoder().encode('hello hosted branch'));
    assert.deepEqual(branchObjectHashes(runtimeProject, 'rt-exp'), [expectedHash]);
    const discarded = await runtime.runMethod(
      { key: 'sandbox.discard', args: { branch: 'rt-exp' }, projectDir: runtimeProject },
      conn,
    );
    assert.equal(discarded.ok, true, discarded.summary);
    assert.deepEqual(branchObjectHashes(runtimeProject, 'rt-exp'), []);
  } finally {
    await runtime.close();
  }
}

console.log('Branch storage references passed');
