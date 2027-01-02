import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveNodeExecutable } from './require-node-on-path.js';

async function runNodeFixture(name: string, timeoutMs = 15_000): Promise<string> {
  const nodeBin = resolveNodeExecutable();
  const directory = mkdtempSync(join(tmpdir(), 'pyric-node-sqlite-test-'));
  try {
    symlinkSync(new URL('../../../../node_modules', import.meta.url).pathname, join(directory, 'node_modules'), 'dir');
    // Exercise the built Node artifact; Bun only strips the fixture's types.
    const fixture = readFileSync(new URL(`./fixtures/hosted-sqlite-${name}.ts`, import.meta.url), 'utf8');
    const source = fixture.replaceAll('../../../src/', new URL('../../dist/', import.meta.url).href);
    const entry = join(directory, 'fixture.ts');
    writeFileSync(entry, source);
    const build = await Bun.build({
      entrypoints: [entry],
      outdir: directory,
      target: 'node',
      packages: 'external',
      naming: 'scenario.mjs',
    });
    expect(build.success).toBe(true);
    const result = spawnSync(nodeBin, [join(directory, 'scenario.mjs'), directory], {
      encoding: 'utf8', timeout: timeoutMs,
    });
    const failed = result.status !== 0;
    if (failed) throw new Error(`Node fixture failed (${result.status}): ${result.stderr}`);
    return result.stdout.trim();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('Node persists isolated record namespaces across a database restart', async () => {
  expect(await runNodeFixture('records')).toBe('Record restart passed');
});

test('a heartbeating page that goes silent is closed after the liveness window, its onDisconnect runs, and its listener is released with the session (#965)', async () => {
  expect(await runNodeFixture('peer-liveness', 30_000)).toBe('Peer liveness passed');
}, 45_000);

test('over a real ws socket, the host terminates a page that pinged then went silent, and the asynchronous close still runs its onDisconnect (#965)', async () => {
  expect(await runNodeFixture('peer-liveness-socket', 30_000)).toBe('Peer liveness socket passed');
}, 45_000);

test('over a real ws socket, a native or remote client\'s onDisconnect runs on a clean close and after the host closes it for silence, and its session keeps its user for re-attach (#973)', async () => {
  expect(await runNodeFixture('relay-ondisconnect', 30_000)).toBe('Relay onDisconnect passed');
}, 45_000);

test('a failed batch rolls back updates and deletions together', async () => {
  expect(await runNodeFixture('rollback')).toBe('Rollback passed');
});

test('Storage retains binary bytes, metadata and bucket isolation after restart', async () => {
  expect(await runNodeFixture('storage')).toBe('Storage restart passed');
});

test('Node issues increasing Storage generations under a fixed clock and across a restart', async () => {
  expect(await runNodeFixture('storage-generation')).toBe('Storage generations passed');
});

test('Node checks Storage generations and writes in one mutation for rollbacks', async () => {
  expect(await runNodeFixture('storage-conditional')).toBe('Storage conditional writes passed');
});

test('Node keeps Storage generation marks across sandboxes, a reopen with a restore, and a reset', async () => {
  expect(await runNodeFixture('storage-high-water')).toBe('Storage high-water marks passed');
});

test('unsupported database versions refuse startup without replacing data', async () => {
  expect(await runNodeFixture('version')).toBe('Version refusal passed');
});

test('a database written by every earlier release opens, moves its bytes to files, and keeps its data', async () => {
  expect(await runNodeFixture('schema-upgrade', 60_000)).toBe('Schema upgrade passed');
}, 90_000);

test('Storage bytes live in files named by their hash, written before their row commits', async () => {
  expect(await runNodeFixture('blob-store', 60_000)).toBe('Blob store passed');
}, 90_000);

test('a background sweep removes object files no row names, and salvage quarantines files that fail their hash', async () => {
  expect(await runNodeFixture('object-sweep', 60_000)).toBe('Object sweep passed');
}, 90_000);

test('a hosted checkpoint records its objects by hash in SQLite, and the sweep keeps what it names', async () => {
  expect(await runNodeFixture('checkpoints', 60_000)).toBe('Checkpoints passed');
}, 90_000);

test('hosted branches fork, diff, promote, and GC Storage objects by SHA-256 reference without inline bytes (#910)', async () => {
  expect(await runNodeFixture('branch-storage-refs', 60_000)).toBe('Branch storage references passed');
}, 90_000);

// Serves a 300 MiB object and receives a 256 MiB upload.
test('the byte route serves object ranges to either token and takes an upload with its own token', async () => {
  expect(await runNodeFixture('byte-route', 90_000)).toBe('Byte route passed');
}, 120_000);

// Uploads and reads 10 and 12 MiB objects through the web client.
test('the web client moves Storage bytes over the byte route, with real progress, pause, and download URLs', async () => {
  expect(await runNodeFixture('web-byte-route', 60_000)).toBe('Web byte route passed');
}, 90_000);

test('pyric-admin on the Node host replays the production admin metadata and download URL observation', async () => {
  expect(await runNodeFixture('admin-metadata-oracle', 30_000)).toBe('Admin metadata oracle replay passed');
}, 60_000);

test('pyric-admin on the Node host replays the production admin Bucket.getFiles and Bucket.deleteFiles observations', async () => {
  expect(await runNodeFixture('admin-bucket-oracle', 30_000)).toBe('Admin bucket oracle replay passed');
}, 60_000);

test('pyric-admin on the Node host saves a file with firebaseStorageDownloadTokens, and that token grants its byte route URL', async () => {
  expect(await runNodeFixture('admin-save-download-tokens', 30_000)).toBe('Admin save download tokens passed');
}, 60_000);

test('the Node host replays the production download URL observations', async () => {
  expect(await runNodeFixture('download-url-oracle', 30_000)).toBe('Download URL oracle replay passed');
}, 60_000);

test('the Node host replays the production getBytes and uploadString observations', async () => {
  expect(await runNodeFixture('getbytes-uploadstring-oracle', 30_000)).toBe('GetBytes and uploadString oracle replay passed');
}, 60_000);

test('the Node host replays the production getBlob observation', async () => {
  expect(await runNodeFixture('getblob-oracle', 30_000)).toBe('GetBlob oracle replay passed');
}, 60_000);

test('the Node host replays the production deleteObject, root listAll, and rules observations', async () => {
  expect(await runNodeFixture('delete-listall-rules-oracle', 30_000)).toBe('Delete, listAll root, and rules oracle replay passed');
}, 60_000);

test('the Node host replays the production resumable upload, getStorage, base64url, and metadata observations', async () => {
  expect(await runNodeFixture('resumable-metadata-oracle', 30_000)).toBe('Resumable upload, getStorage, base64url, and metadata oracle replay passed');
}, 60_000);

test('the Node host replays the production getStorage(app, bucketUrl?) observation across per-bucket stores', async () => {
  expect(await runNodeFixture('getstorage-bucket-url-oracle', 30_000)).toBe('GetStorage bucketUrl oracle replay passed');
}, 60_000);

test('pyric-admin and the Node remote client move Storage bytes over the byte route, with ranges and streams', async () => {
  expect(await runNodeFixture('node-byte-route', 60_000)).toBe('Node byte route passed');
}, 90_000);

test('the hosted host serves its objects on the byte route and advertises it at attach', async () => {
  expect(await runNodeFixture('byte-route-mount', 30_000)).toBe('Byte route mount passed');
}, 60_000);

test('the hosted method and repro routes close the connection with an early 413, and answer the next request (#1710)', async () => {
  expect(await runNodeFixture('method-body-limit', 30_000)).toBe('Hosted method body limit passed');
}, 60_000);

// Stages and finishes a 256 MiB upload.
test('a chunked upload stages in one file, finishes by moving it, and keeps host memory flat', async () => {
  expect(await runNodeFixture('upload-staging', 90_000)).toBe('Upload staging passed');
}, 120_000);

// Exports 400 MiB of sparse object files by reference.
test('a state export refers to Storage bytes by hash, and snapshots and seeds carry them as files', async () => {
  expect(await runNodeFixture('state-references', 90_000)).toBe('State references passed');
}, 120_000);

test('the Node host recovers acknowledged writes without modifying existing JSON', async () => {
  expect(await runNodeFixture('runtime')).toBe('Hosted restart passed');
});

test('the Node host replaces and removes Storage rules that a rules file reload deploys', async () => {
  expect(await runNodeFixture('storage-rules')).toBe('Hosted Storage rules reload passed');
});

test('the Node host keeps each RTDB instance\'s data and rules apart, keeps the data across a restart, and shares one Auth', async () => {
  expect(await runNodeFixture('rtdb-instances')).toBe('Hosted RTDB instances passed');
});

test('a pyric-admin write through getDatabaseWithUrl reaches a client on that instance of the Node host, and not the default instance', async () => {
  expect(await runNodeFixture('admin-rtdb-instances', 30_000)).toBe('Admin RTDB instances passed');
});

test('the database tool selects an RTDB instance on the Node host by name, URL or default, under that instance\'s rules, and refuses one the project lacks (#967)', async () => {
  expect(await runNodeFixture('database-tool-instances')).toBe('Hosted database tool instances passed');
});

test('the Node host loads each instance of a firebase.json database array with its own rules', async () => {
  expect(await runNodeFixture('rtdb-firebase-json')).toBe('Hosted RTDB firebase.json instances passed');
});

test('a permissive Node host opens an RTDB instance without rules as it opens the default instance', async () => {
  expect(await runNodeFixture('rtdb-permissive')).toBe('Hosted RTDB permissive instances passed');
});

test('the Node host reads the root of an empty database as a missing snapshot', async () => {
  expect(await runNodeFixture('rtdb-empty-root')).toBe('Hosted RTDB empty root passed');
});

test('malformed Auth state refuses hosted startup instead of losing accounts', async () => {
  expect(await runNodeFixture('malformed')).toBe('Malformed state refused');
});

test('salvage retains readable documents without changing the damaged source', async () => {
  expect(await runNodeFixture('salvage')).toBe('Salvage passed');
});

// Runtime support is checked before --fresh is allowed to move user data.
test('Bun rejects hosted fresh without archiving the existing directory', async () => {
  const { mkdirSync, writeFileSync, readFileSync, readdirSync } = await import('node:fs');
  const { createHostedPersistence } = await import('../../src/serve/hosted/persistence.js');
  const directory = mkdtempSync(join(tmpdir(), 'pyric-bun-refusal-'));
  const hosted = join(directory, '.pyric', 'state', 'hosted');
  mkdirSync(hosted, { recursive: true });
  writeFileSync(join(hosted, 'state.sqlite'), 'preserve me');
  try {
    await expect(createHostedPersistence(directory, { fresh: true })).rejects.toThrow('Node');
    expect(readFileSync(join(hosted, 'state.sqlite'), 'utf8')).toBe('preserve me');
    expect(readdirSync(join(directory, '.pyric', 'state'))).toEqual(['hosted']);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('offline snapshots export hosted SQLite and redact every password copy', async () => {
  expect(await runNodeFixture('snapshot')).toBe('Snapshot passed');
});

test('a Storage commit failure blocks further structured mutations and remains inspectable', async () => {
  expect(await runNodeFixture('health')).toBe('Health passed');
});

test('seeds are atomic and fresh preserves healthy or corrupt hosted directories', async () => {
  expect(await runNodeFixture('lifecycle')).toBe('Lifecycle passed');
});

test('a process killed inside a transaction reopens at the previous complete state', async () => {
  expect(await runNodeFixture('crash')).toBe('Interrupted commit passed');
});

test('archive retries temporary file locks and preserves the source when retries exhaust', async () => {
  expect(await runNodeFixture('archive')).toBe('Archive retries passed');
});

test('stale metadata cannot overwrite a newer object and does not poison persistence', async () => {
  expect(await runNodeFixture('metadata')).toBe('Metadata concurrency passed');
});

test('a concurrent reader and transient SQLite busy do not latch persistence unhealthy', async () => {
  expect(await runNodeFixture('busy')).toBe('Busy recovery passed');
});

test('SQLite busy beyond the retry window fails without acknowledging a write', async () => {
  expect(await runNodeFixture('busy-timeout')).toBe('Busy timeout passed');
});

test('salvage and archive recover committed WAL without a shared-memory file', async () => {
  expect(await runNodeFixture('wal-recovery')).toBe('WAL recovery passed');
});

test('Storage reads await queued uploads, deletions and resets across bucket views', async () => {
  expect(await runNodeFixture('storage-read-order')).toBe('Storage read order passed');
});

test('hosted CLI preserves the production flag without bypassing confirmation', async () => {
  expect(await runNodeFixture('cli-production')).toBe('Hosted CLI production flag passed');
});

test('hosted close drains accepted method, tool and page calls before disposal', async () => {
  expect(await runNodeFixture('close-drain')).toBe('Hosted close drain passed');
});

test('hosted start rejects when its mount closes during startup', async () => {
  expect(await runNodeFixture('close-startup')).toBe('Closed startup rejected');
});

test('Storage seeds await earlier uploads through fixture and section writes', async () => {
  expect(await runNodeFixture('seed-order')).toBe('Seed ordering passed');
});

test('a Storage size that disagrees with the stored bytes is repaired instead of refusing the store', async () => {
  expect(await runNodeFixture('storage-size-repair')).toBe('Storage size repair passed');
}, 15_000);

// 240 durable uploads: alone on a WSL2 ext4 disk the file took 12.6 to 17.8 s
// (2026-10-17, CPU about 1.4 s of it), past both default limits.
test('racing uploads to one path leave the recorded size equal to the stored bytes', async () => {
  expect(await runNodeFixture('storage-upload-race', 60_000)).toBe('Storage upload race passed');
}, 75_000);

test('hosted startup names every Storage object repaired from its stored bytes', async () => {
  const { formatStorageRepairs } = await import('../../src/serve/hosted/persistence.js');
  expect(formatStorageRepairs([])).toEqual([]);
  expect(formatStorageRepairs([{ bucket: 'pyric-default', path: 'notes/timings.json', recordedSize: 18, actualSize: 11 }])).toEqual([
    '  ⚠ Repaired Storage metadata that disagreed with the stored bytes; the bytes are unchanged.',
    '    • pyric-default/notes/timings.json: recorded size 18, actual size 11',
  ]);
});

test('the Node host prints its own broker model substitution to the terminal once', async () => {
  // The broker's construction line also lands on stdout.
  expect(await runNodeFixture('ai-diagnostics')).toEndWith('Hosted AI diagnostics passed');
});

test('a repro recorded on a multi-instance host replays on the Node and worker hosts and reports a corrupted result', async () => {
  expect(await runNodeFixture('repro', 60_000)).toBe('Repro passed');
}, 90_000);

test('a repro replays with Messaging on when the captured session had it, and off for a file without the setting', async () => {
  expect(await runNodeFixture('repro-messaging', 60_000)).toBe('Repro messaging passed');
}, 90_000);

test('a repro captures and deterministically replays crashlytics, app-check, messaging, ai, and functions across both planes and hosted bridge', async () => {
  expect(await runNodeFixture('repro-sibling-services', 60_000)).toEndWith('Repro sibling services passed');
}, 90_000);

test('the denials a multi-instance host recorded list by instance, with their counts and page loads', async () => {
  expect(await runNodeFixture('denials')).toBe('Denials passed');
});

test('an onDisconnect re-armed on the session an interruption just drained survives the drain, and a later interruption runs it (#990)', async () => {
  expect(await runNodeFixture('rearm-after-interrupt', 30_000)).toBe('Re-arm after interrupt passed');
}, 45_000);

test('the Node host persists partitioned RTDB records incrementally, rejects legacy inline state, and preserves RTDB across export/import, section clear, repro, and salvage', async () => {
  expect(await runNodeFixture('rtdb-dirty-records', 30_000)).toBe('Hosted RTDB dirty records passed');
}, 45_000);

test('the storage tool on the Node host selects named and default buckets under per-bucket rules', async () => {
  expect(await runNodeFixture('storage-tool-buckets', 30_000)).toBe('Hosted storage tool buckets passed');
}, 45_000);
