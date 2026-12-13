/**
 * Ledger A11 (#1382): same-path writes in one atomic batch or transaction
 * collapse per document before security-rules evaluation.
 *
 * A11 originally assumed per-write rule verbs (so `set` before `delete` would
 * authorize `create`/`update`). Production atomic `Commit` semantics (see also
 * #2554 for set-then-update, net-delete mapping in atomic-update-then-delete,
 * and `firestore-delete-then-update-same-commit`) apply queued writes in order
 * and evaluate rules against the collapsed net operation, `getAfter` and
 * `request.resource` both reflecting the final post-commit document.
 */
import { describe, expect, it } from 'bun:test';
import { LocalEnvironment } from '../../../../src/sandbox/internal/index.js';
import type { RequestEvent, WriteSandboxEvent } from '../../../../src/sandbox/types/events.js';

const AUTH = { uid: 'u1' } as const;

function rulesFor(body: string): string {
  return `rules_version = '2';
service cloud.firestore { match /databases/{database}/documents {
${body}
} }`;
}

const MATRIX_RULES = rulesFor(`
  match /noDelete/{id} { allow create, update: if true; allow delete: if false; }
  match /deleteOnly/{id} { allow create, update: if false; allow delete: if true; }
  match /updateOnly/{id} { allow create, delete: if false; allow update: if true; }
  match /createOnly/{id} { allow update, delete: if false; allow create: if true; }
  match /denyAll/{id} { allow read, write: if false; }
`);

function seeded(docs: Record<string, Record<string, unknown>> = {}, rules = MATRIX_RULES): LocalEnvironment {
  const env = new LocalEnvironment();
  env.seed({ rules, documents: docs });
  return env;
}

function evidence(messages: readonly string[] | undefined): string {
  return (messages ?? []).join('\n');
}

describe('ledger A11: net delete evaluates allow delete only', () => {
  it('set then delete denies under allow create/update + deny delete with per-op aligned collapsed evidence', () => {
    const env = seeded({ 'noDelete/existing': { v: 0 } });
    let denials = 0;
    env.onDenial(() => { denials++; });
    const requests: RequestEvent[] = [];
    env.onRequest((event) => requests.push(event));

    const result = env.batch([
      { method: 'set', path: 'noDelete/missing', data: { v: 1 } },
      { method: 'delete', path: 'noDelete/missing' },
    ], AUTH);

    expect(result.allowed).toBe(false);
    expect(result.error?.code).toBe('permission-denied');
    expect(result.error?.request?.method).toBe('delete');
    expect(result.error?.request?.resourceData).toBeUndefined();
    expect(result.results).toHaveLength(2);
    for (const entry of result.results) {
      expect(entry.allowed).toBe(false);
      const text = evidence(entry.debugMessages);
      expect(text).toContain('(delete) → deny');
      expect(text).not.toContain('ALLOW');
      expect(text).toContain('evaluated as delete');
    }
    expect(denials).toBe(1);
    expect(requests.map((event) => event.method)).toEqual(['delete', 'delete']);
    expect(requests.map((event) => event.detail?.operationMethod)).toEqual(['set', 'delete']);
    expect(env.getDocument('noDelete/missing')).toBeNull();

    const onExisting = env.batch([
      { method: 'set', path: 'noDelete/existing', data: { v: 2 } },
      { method: 'delete', path: 'noDelete/existing' },
    ], AUTH);
    expect(onExisting.allowed).toBe(false);
    expect(env.getDocument('noDelete/existing')).toEqual({ v: 0 });
  });

  it('set/create/update then delete commit under allow delete + deny create/update', () => {
    const env = seeded({
      'deleteOnly/setEx': { v: 0 },
      'deleteOnly/updEx': { v: 0 },
    });
    const writes: WriteSandboxEvent[] = [];
    env.onWrite((event) => writes.push(event));

    const result = env.batch([
      { method: 'set', path: 'deleteOnly/setNew', data: { bad: true } },
      { method: 'delete', path: 'deleteOnly/setNew' },
      { method: 'set', path: 'deleteOnly/setEx', data: { bad: true } },
      { method: 'delete', path: 'deleteOnly/setEx' },
      { method: 'create', path: 'deleteOnly/createNew', data: { bad: true } },
      { method: 'delete', path: 'deleteOnly/createNew' },
      { method: 'update', path: 'deleteOnly/updEx', data: { bad: true } },
      { method: 'delete', path: 'deleteOnly/updEx' },
    ], AUTH);

    expect(result.allowed).toBe(true);
    expect(result.results).toHaveLength(8);
    expect(env.getDocument('deleteOnly/setNew')).toBeNull();
    expect(env.getDocument('deleteOnly/setEx')).toBeNull();
    expect(env.getDocument('deleteOnly/createNew')).toBeNull();
    expect(env.getDocument('deleteOnly/updEx')).toBeNull();
    // Per-op write events keep the original sub-op shapes rather than
    // relabeling set/create/update as dataless deletes.
    expect(writes.map((event) => `${event.method}:${event.data !== undefined ? 'data' : 'none'}`)).toEqual([
      'create:data', 'delete:none',
      'update:data', 'delete:none',
      'create:data', 'delete:none',
      'update:data', 'delete:none',
    ]);
    expect(writes[0]?.detail?.collapsedRuleMethod).toBe('delete');
  });

  it('delete rule reading resource.data sees pre-commit null on set-then-delete of missing doc and denies', () => {
    const env = seeded({}, rulesFor(`
      match /items/{id} {
        allow create: if true;
        allow delete: if resource.data.owner == request.auth.uid;
      }
    `));
    const result = env.batch([
      { method: 'set', path: 'items/new', data: { owner: 'u1' } },
      { method: 'delete', path: 'items/new' },
    ], AUTH);
    expect(result.allowed).toBe(false);
    expect(result.error?.code).toBe('permission-denied');
    expect(result.error?.resource).toEqual({ data: null, exists: false });
  });

  it('first-op structural preconditions still reject create-then-delete on existing and update-then-delete on missing after delete allows', () => {
    const env = seeded({ 'deleteOnly/ex': { v: 1 } });

    const createDel = env.batch([
      { method: 'create', path: 'deleteOnly/ex', data: { v: 2 } },
      { method: 'delete', path: 'deleteOnly/ex' },
    ], AUTH);
    expect(createDel.allowed).toBe(false);
    expect(createDel.error?.code).toBe('already-exists');
    expect(env.getDocument('deleteOnly/ex')).toEqual({ v: 1 });

    const updateDel = env.transaction((tx) => {
      tx.update('deleteOnly/missing', { v: 2 });
      tx.delete('deleteOnly/missing');
    }, { auth: AUTH });
    expect(updateDel.allowed).toBe(false);
    expect(updateDel.error?.code).toBe('not-found');
    expect(updateDel.writes).toHaveLength(1);
    expect(updateDel.writes[0]?.method).toBe('delete');
    expect(evidence(updateDel.writes[0]?.debugMessages).match(/evaluated as delete/g)).toHaveLength(1);
  });
});

describe('ledger A11: delete-then-write and precondition-bearing first writes', () => {
  it('delete then set/create collapses to update on existing and create on missing without running delete rule', () => {
    const env = seeded({
      'updateOnly/ds': { old: true },
      'updateOnly/dc': { old: true },
      'updateOnly/dm': { stale: 'gone', keep: 1 },
    });

    const existing = env.batch([
      { method: 'delete', path: 'updateOnly/ds' },
      { method: 'set', path: 'updateOnly/ds', data: { fresh: true } },
      { method: 'delete', path: 'updateOnly/dc' },
      { method: 'create', path: 'updateOnly/dc', data: { fresh: 2 } },
      { method: 'delete', path: 'updateOnly/dm' },
      { method: 'set', path: 'updateOnly/dm', data: { keep: 2 }, merge: true },
    ], AUTH);
    expect(existing.allowed).toBe(true);
    expect(env.getDocument('updateOnly/ds')).toEqual({ fresh: true });
    expect(env.getDocument('updateOnly/dc')).toEqual({ fresh: 2 });
    expect(env.getDocument('updateOnly/dm')).toEqual({ keep: 2 });

    const missing = env.batch([
      { method: 'delete', path: 'createOnly/ds' },
      { method: 'set', path: 'createOnly/ds', data: { born: true } },
      { method: 'delete', path: 'createOnly/dc' },
      { method: 'create', path: 'createOnly/dc', data: { born: 2 } },
    ], AUTH);
    expect(missing.allowed).toBe(true);
    expect(env.getDocument('createOnly/ds')).toEqual({ born: true });
    expect(env.getDocument('createOnly/dc')).toEqual({ born: 2 });

    // Negative: allow create but deny update rejects delete->create on existing,
    // and top-level denial exposes final request.resource data.
    const denyUpdateEnv = seeded({ 'createOnly/ex': { old: 1 } });
    const deniedExisting = denyUpdateEnv.batch([
      { method: 'delete', path: 'createOnly/ex' },
      { method: 'create', path: 'createOnly/ex', data: { next: 2 } },
    ], AUTH);
    expect(deniedExisting.allowed).toBe(false);
    expect(deniedExisting.error?.code).toBe('permission-denied');
    expect(deniedExisting.error?.request?.method).toBe('update');
    expect(deniedExisting.error?.request?.resourceData).toEqual({ next: 2 });
    expect(denyUpdateEnv.getDocument('createOnly/ex')).toEqual({ old: 1 });
  });

  it('create-first net write on existing evaluates create then already-exists; update-first on missing evaluates update then not-found', () => {
    const env = seeded({ 'createOnly/ex': { v: 1 } });

    const cu = env.batch([
      { method: 'create', path: 'createOnly/ex', data: { v: 2 } },
      { method: 'update', path: 'createOnly/ex', data: { v: 3 } },
    ], AUTH);
    expect(cu.error?.code).toBe('already-exists');
    expect(evidence(cu.results[1]?.debugMessages)).toContain('evaluated as create');

    const cdc = env.batch([
      { method: 'create', path: 'createOnly/ex', data: { v: 2 } },
      { method: 'delete', path: 'createOnly/ex' },
      { method: 'create', path: 'createOnly/ex', data: { v: 3 } },
    ], AUTH);
    expect(cdc.error?.code).toBe('already-exists');
    expect(env.getDocument('createOnly/ex')).toEqual({ v: 1 });

    const us = env.batch([
      { method: 'update', path: 'updateOnly/missing', data: { v: 1 } },
      { method: 'set', path: 'updateOnly/missing', data: { v: 2 } },
    ], AUTH);
    expect(us.error?.code).toBe('not-found');
    expect(evidence(us.results[1]?.debugMessages)).toContain('evaluated as update');
    expect(env.getDocument('updateOnly/missing')).toBeNull();
  });

  it('request.resource and existsAfter/getAfter on collapsed updates and siblings observe only final state', () => {
    const env = seeded({ 'items/a': { owner: 'u1', legacy: true } }, rulesFor(`
      match /items/{id} {
        allow update: if resource.data.owner == request.auth.uid
          && request.resource.data.owner == 'u1'
          && request.resource.data.step == 2
          && !('legacy' in request.resource.data)
          && existsAfter(/databases/$(database)/documents/items/$(id));
      }
      match /audit/{id} {
        allow create: if getAfter(/databases/$(database)/documents/items/a).data.step == 2;
      }
    `));

    const result = env.transaction((tx) => {
      tx.delete('items/a');
      tx.set('items/a', { owner: 'bad', step: 1 });
      tx.update('items/a', { owner: 'u1', step: 2 });
      tx.create('audit/1', { ok: true });
    }, { auth: AUTH });
    expect(result.allowed).toBe(true);
    expect(env.getDocument('items/a')).toEqual({ owner: 'u1', step: 2 });
  });
});

describe('ledger A11: non-collapsible same-path combinations fail invalid-argument before rules', () => {
  it.each([
    ['delete', 'update', 'Cannot delete then update an entity in the same request.'],
    ['set', 'create', 'Cannot set then create an entity in the same request.'],
    ['update', 'create', 'Cannot update then create an entity in the same request.'],
    ['create', 'create', 'Cannot create then create an entity in the same request.'],
  ] as const)('%s then %s returns invalid-argument under deny-all rules in batch and transaction', (first, second, message) => {
    const env = seeded({ 'denyAll/x': { v: 1 } });
    const ops = [
      first === 'delete'
        ? { method: 'delete' as const, path: 'denyAll/x' }
        : { method: first, path: 'denyAll/x', data: { v: 2 } },
      { method: second, path: 'denyAll/x', data: { v: 3 } },
    ];
    const batchRes = env.batch(ops, AUTH);
    expect(batchRes.allowed).toBe(false);
    expect(batchRes.error?.code).toBe('invalid-argument');
    expect(batchRes.error?.message).toBe(message);
    expect(env.getDocument('denyAll/x')).toEqual({ v: 1 });

    const txRes = env.transaction((tx) => {
      if (first === 'delete') tx.delete('denyAll/x');
      else if (first === 'set') tx.set('denyAll/x', { v: 2 });
      else if (first === 'update') tx.update('denyAll/x', { v: 2 });
      else tx.create('denyAll/x', { v: 2 });
      if (second === 'update') tx.update('denyAll/x', { v: 3 });
      else tx.create('denyAll/x', { v: 3 });
    }, { auth: AUTH });
    expect(txRes.allowed).toBe(false);
    expect(txRes.error?.code).toBe('invalid-argument');
    expect(txRes.error?.message).toBe(message);
    expect(env.getDocument('denyAll/x')).toEqual({ v: 1 });
  });
});
