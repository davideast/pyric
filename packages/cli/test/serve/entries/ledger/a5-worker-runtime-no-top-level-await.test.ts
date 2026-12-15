/**
 * Ledger A5: the shared worker runtime and Service-Worker-reachable SDK entries
 * are evaluated inside Service Worker realms, which reject top-level `await` at
 * module evaluation. They must consult the init payload and in-page readiness
 * lazily.
 *
 * This is a source-form check: any statement at column zero that awaits is
 * a top-level await. Nested awaits inside functions are indented.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const WORKER_RUNTIME = new URL('../../../../src/serve/entries/worker-runtime.ts', import.meta.url);
const AUTH_ENTRY = new URL('../../../../src/serve/entries/auth.ts', import.meta.url);
const INIT_ENTRY = new URL('../../../../src/serve/entries/init.ts', import.meta.url);
const FIRESTORE_ENTRY = new URL('../../../../src/serve/entries/firestore.ts', import.meta.url);
const STORAGE_ENTRY = new URL('../../../../src/serve/entries/storage.ts', import.meta.url);
const DATABASE_ENTRY = new URL('../../../../src/serve/entries/database.ts', import.meta.url);
const FUNCTIONS_ENTRY = new URL('../../../../src/serve/entries/functions.ts', import.meta.url);
const IN_PAGE_RUNTIME = new URL('../../../../src/serve/entries/in-page-runtime.ts', import.meta.url);
const IN_PAGE_SURFACE_WAIT = new URL('../../../../src/serve/entries/in-page-surface-wait.ts', import.meta.url);

function assertNoColumnZeroAwait(url: URL): void {
  const source = readFileSync(url, 'utf8');
  const offenders = source.split('\n').filter((line) =>
    /^(?:export\s+)?(?:const|let|var)\s+[^=]+=\s*await\b/.test(line) || /^await\b/.test(line));
  expect(offenders).toEqual([]);
}

describe('ledger A5: worker-reachable entries have no top-level await', () => {
  it('worker runtime: no column-zero statement awaits', () => {
    assertNoColumnZeroAwait(WORKER_RUNTIME);
  });

  it('firebase/auth entry: no column-zero statement awaits', () => {
    assertNoColumnZeroAwait(AUTH_ENTRY);
  });

  it('init entry: no column-zero statement awaits', () => {
    assertNoColumnZeroAwait(INIT_ENTRY);
  });

  for (const [label, url] of [
    ['firebase/firestore entry', FIRESTORE_ENTRY],
    ['firebase/storage entry', STORAGE_ENTRY],
    ['firebase/database entry', DATABASE_ENTRY],
    ['firebase/functions entry', FUNCTIONS_ENTRY],
    ['in-page runtime helper', IN_PAGE_RUNTIME],
    ['in-page surface wait helper', IN_PAGE_SURFACE_WAIT],
  ] as const) {
    it(`${label}: no column-zero statement awaits`, () => {
      assertNoColumnZeroAwait(url);
    });
  }
});
