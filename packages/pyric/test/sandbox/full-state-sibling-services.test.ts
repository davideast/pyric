/**
 * Full-state, checkpoint, branch diff, delta promotion, rollback, backward-compat,
 * and on-disk branch-store tests for Crashlytics, App Check, AI Logic (scripted),
 * and Cloud Functions (task queues + executions).
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAI, getGenerativeModel } from '../../src/ai/index.js';
import { buildSelectorMatcher } from '../../src/ai/internal.js';
import { script, scripts } from '../../src/ai/scripting.js';
import { getCrashlyticsBroker } from '../../src/crashlytics/internal.js';
import {
  getFunctionsStore,
  listFunctionsExecutions,
  notifyFunctionsExecutionRecorded,
} from '../../src/functions/internal.js';
import {
  applyFullState,
  captureFullState,
  diff,
  discard,
  fork,
  initializeSandbox,
  promote,
  type LocalSandbox,
} from '../../src/sandbox/index.js';
import {
  BRANCH_FORMAT,
  branchDirectory,
  loadBranch,
  saveBranch,
} from '../../src/sandbox/branches/store.js';
import { captureCheckpoint, restoreCheckpoint } from '../../src/sandbox/checkpoints/index.js';
import {
  consumeAppCheckToken,
  emitSandboxEvent,
  getInternalEnv,
  listAppCheckTokenRecords,
  listConsumedAppCheckTokens,
  makeServiceMutationEvent,
  recordAppCheckTokenMint,
} from '../../src/sandbox/internal/index.js';
import type { SandboxImpl } from '../../src/sandbox/internal/sandbox-impl.js';
import {
  persistedServiceHasData,
  validatePersistedService,
} from '../../src/sandbox/persistence/validate-services.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pyric-sibling-branches-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function hasRegisteredService(sandbox: LocalSandbox, name: string): boolean {
  return (sandbox as SandboxImpl).getServiceRegistry().has(name);
}

const CANDIDATE_FIRESTORE_RULES = [
  "rules_version = '2';",
  'service cloud.firestore {',
  '  match /databases/{database}/documents {',
  '    match /items/{id} { allow read, write: if true; }',
  '  }',
  '}',
].join('\n');

describe('Crashlytics branches, delta promotion, rollback, and disk store', () => {
  it('forks, diffs, delta-promotes without clobbering concurrent apps/reports, and persists crashlytics.json', async () => {
    const projectDir = makeTempDir();
    const target = initializeSandbox();
    const targetBroker = getCrashlyticsBroker(target);
    targetBroker.setUserId('app-a', 'user-1');
    targetBroker.setCustomKeys('app-a', { env: 'dev', tier: 'free' });
    const baseReport = targetBroker.recordError({ appId: 'app-a', message: 'base-crash' });

    const base = await captureFullState(target);
    const branch = await fork(base);
    const branchBroker = getCrashlyticsBroker(branch.sandbox);

    expect(branchBroker.getState('app-a').userId).toBe('user-1');
    expect(branchBroker.getState('app-a').reports.map((r) => r.reportId)).toEqual([baseReport.reportId]);

    // Mutate branch: update userId + one custom key, log, add a report and an unsent report.
    branchBroker.setUserId('app-a', 'user-2');
    branchBroker.setCustomKeys('app-a', { tier: 'pro' });
    branchBroker.log({ appId: 'app-a', message: 'branch-log' });
    const branchReport = branchBroker.recordError({ appId: 'app-a', message: 'branch-crash' });
    branchBroker.setCollectionEnabled('app-a', false);
    const branchUnsent = branchBroker.recordError({ appId: 'app-a', message: 'branch-unsent' });

    // Concurrently mutate target on an untouched key, an untouched report, and a separate app.
    targetBroker.setCustomKeys('app-a', { regionTag: 'west' });
    const targetOnlyReport = targetBroker.recordError({ appId: 'app-a', message: 'target-only-crash' });
    targetBroker.recordError({ appId: 'app-target-only', message: 'other-app-crash' });

    const divergences = (await diff(branch, base)).filter((d) => d.service === 'crashlytics');
    expect(divergences.some((d) => d.path === 'apps/app-a' && d.field === 'userId')).toBe(true);
    expect(divergences.some((d) => d.path === 'apps/app-a' && d.field === 'customKeys.tier')).toBe(true);
    expect(divergences.some((d) => d.path === `apps/app-a/reports/${branchReport.reportId}`)).toBe(true);
    expect(divergences.some((d) => d.path === `apps/app-a/unsentReports/${branchUnsent.reportId}`)).toBe(true);
    expect(divergences.some((d) => d.path === 'apps/app-a/logs')).toBe(true);

    // Save and reload via branch store.
    await saveBranch(projectDir, 'crash-exp', branch, { base: 'live' });
    const dir = branchDirectory(projectDir, 'crash-exp');
    expect(existsSync(join(dir, 'base', 'crashlytics.json'))).toBe(true);
    expect(existsSync(join(dir, 'state', 'crashlytics.json'))).toBe(true);
    const loaded = await loadBranch(projectDir, 'crash-exp');
    expect(loaded).not.toBeNull();
    discard(branch);

    await promote(loaded!.branch, target);

    const afterAppA = targetBroker.getState('app-a');
    expect(afterAppA.userId).toBe('user-2');
    expect(afterAppA.collectionEnabled).toBe(false);
    expect(afterAppA.customKeys).toEqual({ env: 'dev', tier: 'pro', regionTag: 'west' });
    expect(afterAppA.reports.map((r) => r.message)).toEqual([
      'base-crash',
      'target-only-crash',
      'branch-crash',
    ]);
    expect(new Set(afterAppA.reports.map((r) => r.reportId)).size).toBe(3);
    expect(afterAppA.unsentReports.map((r) => r.message)).toEqual(['branch-unsent']);
    expect(afterAppA.logs.map((l) => l.message)).toEqual(['branch-log']);
    expect(targetBroker.getState('app-target-only').reports.map((r) => r.message)).toEqual([
      'other-app-crash',
    ]);
    expect(targetOnlyReport.reportId).not.toBe('');

    // Resetting Crashlytics removes state/crashlytics.json on re-save.
    const cleanBranch = await fork(await captureFullState(target));
    getCrashlyticsBroker(cleanBranch.sandbox).reset();
    await saveBranch(projectDir, 'crash-cleared', cleanBranch, { base: 'live' });
    expect(existsSync(join(branchDirectory(projectDir, 'crash-cleared'), 'state', 'crashlytics.json'))).toBe(false);
    discard(cleanBranch);
  });

  it('rolls back Crashlytics atomically when promote fails on a later service', async () => {
    const target = initializeSandbox();
    const targetBroker = getCrashlyticsBroker(target);
    targetBroker.setUserId('app-rb', 'orig-user');

    const base = await captureFullState(target);
    const branch = await fork(base, CANDIDATE_FIRESTORE_RULES);
    getCrashlyticsBroker(branch.sandbox).setUserId('app-rb', 'mutated-user');

    const targetEnv = getInternalEnv(target);
    const realDeploy = targetEnv.deployRules.bind(targetEnv);
    const refusal = new Error('rules refused after crashlytics promotion');
    targetEnv.deployRules = () => {
      throw refusal;
    };
    let caught: unknown;
    try {
      await promote(branch, target);
    } catch (err) {
      caught = err;
    } finally {
      targetEnv.deployRules = realDeploy;
    }
    expect(caught).toBe(refusal);
    expect(branch.discarded).toBe(false);
    expect(targetBroker.getState('app-rb').userId).toBe('orig-user');
    discard(branch);
  });
});

describe('App Check branches, metadata-only safety, checkpoints, and disk store', () => {
  it('forks, diffs, delta-promotes consumed IDs and token metadata without exposing raw JWTs', async () => {
    const projectDir = makeTempDir();
    const target = initializeSandbox();
    consumeAppCheckToken(target, 'jti-base-1');
    recordAppCheckTokenMint(target, {
      appId: '1:100:web:abc',
      projectId: 'demo-proj',
      jti: 'jti-base-1',
      limitedUse: true,
      iat: 1_700_000_000,
      exp: 1_700_000_300,
      issuedBy: 'client',
    });

    const base = await captureFullState(target);
    const branch = await fork(base);

    // Mutate branch: consume a normal jti and a raw-JWT-like fallback, plus mint metadata.
    const syntheticRawJwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhcHAxIn0.fakeSigValue';
    consumeAppCheckToken(branch.sandbox, 'jti-branch-2');
    consumeAppCheckToken(branch.sandbox, syntheticRawJwt);
    recordAppCheckTokenMint(branch.sandbox, {
      appId: '1:100:web:abc',
      projectId: 'demo-proj',
      jti: 'jti-branch-2',
      limitedUse: false,
      iat: 1_700_000_100,
      exp: 1_700_003_700,
      issuedBy: 'admin',
    });

    // Concurrently consume and mint on target.
    consumeAppCheckToken(target, 'jti-target-only');
    recordAppCheckTokenMint(target, {
      appId: '1:100:web:abc',
      projectId: 'demo-proj',
      jti: 'jti-target-only',
      limitedUse: true,
      iat: 1_700_000_050,
      exp: 1_700_000_350,
      issuedBy: 'worker',
    });

    const divergences = (await diff(branch, base)).filter((d) => d.service === 'app-check');
    expect(divergences.some((d) => d.path === 'consumed/jti-branch-2' && d.after === true)).toBe(true);
    expect(divergences.some((d) => d.path === 'tokens/1:100:web:abc/jti-branch-2')).toBe(true);
    // Raw JWT must never appear verbatim in diff paths.
    expect(divergences.some((d) => d.path.includes(syntheticRawJwt))).toBe(false);
    expect(divergences.some((d) => d.path.startsWith('consumed/redacted-jwt:'))).toBe(true);

    // Disk persistence round-trip.
    await saveBranch(projectDir, 'ac-branch', branch, { base: 'live' });
    expect(existsSync(join(branchDirectory(projectDir, 'ac-branch'), 'state', 'app-check.json'))).toBe(true);
    const loaded = await loadBranch(projectDir, 'ac-branch');
    expect(loaded).not.toBeNull();
    discard(branch);

    await promote(loaded!.branch, target);

    const finalConsumed = listConsumedAppCheckTokens(target);
    expect(finalConsumed).toContain('jti-base-1');
    expect(finalConsumed).toContain('jti-branch-2');
    expect(finalConsumed).toContain('jti-target-only');
    expect(finalConsumed).toContain(syntheticRawJwt);
    const finalJtis = listAppCheckTokenRecords(target).map((r) => r.jti);
    expect(finalJtis).toContain('jti-base-1');
    expect(finalJtis).toContain('jti-branch-2');
    expect(finalJtis).toContain('jti-target-only');
  });

  it('keeps legacy consumed-only App Check checkpoints valid and rejects raw JWTs in token records', async () => {
    const sandbox = initializeSandbox();
    const cp = await captureCheckpoint(sandbox);

    // Legacy checkpoint with only consumedTokens (no `tokens` field) restores cleanly.
    const legacyCp = {
      ...cp,
      state: {
        ...cp.state,
        'app-check': { consumedTokens: ['legacy-jti-1'] },
      },
    };
    await restoreCheckpoint(sandbox, legacyCp);
    expect(listConsumedAppCheckTokens(sandbox)).toEqual(['legacy-jti-1']);
    expect(listAppCheckTokenRecords(sandbox)).toEqual([]);

    // Malformed App Check token metadata carrying a raw JWT in `jti` is rejected fail-closed.
    const badCp = {
      ...cp,
      state: {
        ...cp.state,
        'app-check': {
          consumedTokens: [],
          tokens: [
            {
              appId: '1:100:web:abc',
              projectId: 'demo-proj',
              jti: 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.sigValue',
              limitedUse: false,
              iat: 100,
              exp: 200,
              issuedBy: 'client',
            },
          ],
        },
      },
    };
    await expect(restoreCheckpoint(sandbox, badCp as unknown as typeof cp)).rejects.toThrow(/Invalid checkpoint state/);
    expect(listConsumedAppCheckTokens(sandbox)).toEqual(['legacy-jti-1']);
  });
});

describe('AI Logic scripted queue branches, delta promotion, and credential safety', () => {
  it('forks, diffs, delta-promotes scripted queue entries and consumed state, and persists ai.json', async () => {
    const projectDir = makeTempDir();
    const target = initializeSandbox();
    const targetAi = getAI(target);
    const selector = buildSelectorMatcher({ substring: 'invoice', model: 'gemini-2.0-flash' });
    script(targetAi, [
      { match: selector, respond: { text: 'Invoice #100' } },
      { match: /weather/i, respond: { json: { temp: 72 } } },
    ]);

    const base = await captureFullState(target);
    expect(base.ai?.scripts).toHaveLength(2);
    const branch = await fork(base);

    // Consume entry 0 on the branch and append a new scripted entry.
    const branchAi = getAI(branch.sandbox);
    const model = getGenerativeModel(branchAi, { model: 'gemini-2.0-flash' });
    const response = await model.generateContent('show invoice');
    expect(response.response.text()).toBe('Invoice #100');
    script(branchAi, [{ match: 'status', respond: { text: 'all-green' } }]);

    // Concurrently append a target-only script on live.
    script(targetAi, [{ match: 'target-prompt', respond: { text: 'from-live' } }]);

    const divergences = (await diff(branch, base)).filter((d) => d.service === 'ai');
    expect(divergences.some((d) => d.path === 'scripts/0' && d.field === 'consumed' && d.after === true)).toBe(true);
    expect(divergences.some((d) => d.path === 'scripts/2')).toBe(true);

    // Disk store round-trip preserves selector matcher + regex + consumed flags.
    await saveBranch(projectDir, 'ai-branch', branch, { base: 'live' });
    expect(existsSync(join(branchDirectory(projectDir, 'ai-branch'), 'state', 'ai.json'))).toBe(true);
    const loaded = await loadBranch(projectDir, 'ai-branch');
    expect(loaded).not.toBeNull();
    discard(branch);

    await promote(loaded!.branch, target);

    const finalScripts = scripts(targetAi);
    expect(finalScripts).toHaveLength(4);
    expect(finalScripts[0]?.consumed).toBe(true);
    expect(finalScripts[1]?.consumed).toBe(false);
    // Target's concurrent script survived, and branch's appended script landed.
    const liveModel = getGenerativeModel(targetAi, { model: 'gemini-2.0-flash' });
    expect((await liveModel.generateContent('target-prompt')).response.text()).toBe('from-live');
    expect((await liveModel.generateContent('check status')).response.text()).toBe('all-green');
  });

  it('never persists upstream Gemini/OpenAI credentials and stays omitted when untouched', async () => {
    const empty = initializeSandbox();
    const emptyState = await captureFullState(empty);
    expect(emptyState.ai).toBeUndefined();
    expect(hasRegisteredService(empty, 'ai')).toBe(false);

    const geminiSandbox = initializeSandbox();
    getAI(geminiSandbox, {
      engine: {
        kind: 'gemini',
        apiKey: 'fake-demo-api-key-placeholder-0000',
        baseUrl: 'https://user:pass@example.invalid/v1beta',
      },
    });
    const geminiState = await captureFullState(geminiSandbox);
    expect(geminiState.ai).toBeUndefined();
    expect(JSON.stringify(geminiState)).not.toContain('fake-demo-api-key');
    expect(JSON.stringify(geminiState)).not.toContain('user:pass');

    expect(() => validatePersistedService('ai', { version: 1, scripts: [] })).not.toThrow();
    expect(persistedServiceHasData('ai', { version: 1, scripts: [] })).toBe(false);
    expect(() => validatePersistedService('ai', { version: 2, scripts: [] })).toThrow(
      /Invalid persisted AI Logic state/,
    );
  });
});

describe('Cloud Functions branches, task queues, executions, header redaction, and disk store', () => {
  it('forks, diffs, delta-promotes task queues and executions, strips credential headers, and persists functions.json', async () => {
    const projectDir = makeTempDir();
    const target = initializeSandbox();
    const targetStore = getFunctionsStore(target);
    targetStore.enqueueTask(
      {
        id: 'task-base',
        queueName: 'sendEmail',
        locationId: 'us-central1',
        projectId: 'demo-proj',
        data: { userId: 'u1' },
        scheduledTime: '2026-07-01T00:00:00.000Z',
        dispatchDeadlineSeconds: 600,
        headers: {
          'Content-Type': 'application/json',
          'x-trace-id': 'trace-base',
          Authorization: 'Bearer fake-secret-token',
          'X-Goog-Api-Key': 'fake-demo-goog-api-key-placeholder-1111',
        },
      },
      true,
    );
    emitSandboxEvent(
      target,
      makeServiceMutationEvent({
        at: 1000,
        service: 'functions',
        op: 'execution_finished',
        path: 'orders/ord-1',
        auth: null,
        detail: {
          trigger: 'onOrderCreated',
          params: { orderId: 'ord-1' },
          startedAt: 1000,
          durationMs: 12,
          status: 'fulfilled',
          result: { ok: true },
        },
      }),
      { service: 'functions' },
    );
    notifyFunctionsExecutionRecorded(target);

    const base = await captureFullState(target);
    expect(base.functions).toBeDefined();
    // Sensitive credential headers must be stripped in snapshots.
    const capturedJson = JSON.stringify(base.functions);
    expect(capturedJson).not.toContain('fake-secret-token');
    expect(capturedJson).not.toContain('fake-demo-goog-api-key');
    expect(capturedJson).toContain('trace-base');

    const branch = await fork(base);
    const branchStore = getFunctionsStore(branch.sandbox);
    expect(branchStore.listPendingTasks('sendEmail', 'us-central1')).toHaveLength(1);
    expect(listFunctionsExecutions(branch.sandbox)).toHaveLength(1);

    // Mutate branch: enqueue a new task, delete task-base (keeping tombstone), and record an execution.
    branchStore.enqueueTask(
      {
        id: 'task-branch',
        queueName: 'sendEmail',
        locationId: 'us-central1',
        projectId: 'demo-proj',
        data: { userId: 'u2' },
        scheduledTime: '2026-07-01T00:05:00.000Z',
        dispatchDeadlineSeconds: 300,
        headers: { 'Content-Type': 'application/json' },
      },
      true,
    );
    branchStore.deleteTask('us-central1', 'sendEmail', 'task-base');
    emitSandboxEvent(
      branch.sandbox,
      makeServiceMutationEvent({
        at: 2000,
        service: 'functions',
        op: 'execution_finished',
        path: 'orders/ord-2',
        auth: null,
        detail: {
          trigger: 'onOrderCreated',
          params: { orderId: 'ord-2' },
          startedAt: 2000,
          durationMs: 8,
          status: 'fulfilled',
          result: { ok: true },
        },
      }),
      { service: 'functions' },
    );
    notifyFunctionsExecutionRecorded(branch.sandbox);

    // Concurrent target-only task and execution must survive delta promotion.
    targetStore.enqueueTask(
      {
        id: 'task-target-only',
        queueName: 'sendEmail',
        locationId: 'us-central1',
        projectId: 'demo-proj',
        data: { userId: 'u3' },
        scheduledTime: '2026-07-01T00:10:00.000Z',
        dispatchDeadlineSeconds: 600,
        headers: { 'Content-Type': 'application/json' },
      },
      true,
    );
    emitSandboxEvent(
      target,
      makeServiceMutationEvent({
        at: 1500,
        service: 'functions',
        op: 'execution_finished',
        path: 'orders/ord-live',
        auth: null,
        detail: {
          trigger: 'onOrderCreated',
          params: { orderId: 'ord-live' },
          startedAt: 1500,
          durationMs: 5,
          status: 'fulfilled',
          result: { live: true },
        },
      }),
      { service: 'functions' },
    );
    notifyFunctionsExecutionRecorded(target);

    const divergences = (await diff(branch, base)).filter((d) => d.service === 'functions');
    expect(divergences.some((d) => d.path === 'taskQueues/us-central1/sendEmail/tasks/task-branch')).toBe(true);
    expect(divergences.some((d) => d.path === 'taskQueues/us-central1/sendEmail/tasks/task-base')).toBe(true);
    expect(divergences.some((d) => d.path === 'executions/1')).toBe(true);

    // Persist and reload from branch store.
    await saveBranch(projectDir, 'fn-branch', branch, { base: 'live' });
    expect(existsSync(join(branchDirectory(projectDir, 'fn-branch'), 'state', 'functions.json'))).toBe(true);
    const loaded = await loadBranch(projectDir, 'fn-branch');
    expect(loaded).not.toBeNull();
    discard(branch);

    await promote(loaded!.branch, target);

    const pendingIds = targetStore
      .listPendingTasks('sendEmail', 'us-central1')
      .map((t) => t.id)
      .sort();
    expect(pendingIds).toEqual(['task-branch', 'task-target-only']);
    // Tombstone for task-base survives deletion + promotion.
    expect(
      targetStore.enqueueTask(
        {
          id: 'task-base',
          queueName: 'sendEmail',
          locationId: 'us-central1',
          projectId: 'demo-proj',
          data: {},
          scheduledTime: '2026-07-01T00:20:00.000Z',
          dispatchDeadlineSeconds: 600,
          headers: {},
        },
        true,
      ),
    ).toBe(false);
    expect(listFunctionsExecutions(target).map((e) => e.ref)).toEqual([
      'orders/ord-1',
      'orders/ord-live',
      'orders/ord-2',
    ]);
  });

  it('loads legacy pyric-branch-v2 directories that omit all five sibling service files', async () => {
    const projectDir = makeTempDir();
    const dir = branchDirectory(projectDir, 'legacy-branch');
    for (const sub of ['base', 'state']) {
      mkdirSync(join(dir, sub), { recursive: true });
      writeFileSync(join(dir, sub, 'firestore.json'), JSON.stringify({ 'notes/n1': { body: sub } }));
      writeFileSync(join(dir, sub, 'database.json'), JSON.stringify(null));
      writeFileSync(join(dir, sub, 'storage.json'), JSON.stringify([]));
      writeFileSync(join(dir, sub, 'auth.json'), JSON.stringify({ users: [], providers: {} }));
      writeFileSync(
        join(dir, sub, 'rules.json'),
        JSON.stringify({ firestore: '', database: null, storage: null }),
      );
    }
    writeFileSync(join(dir, 'events.json'), '[]\n');
    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({
        format: BRANCH_FORMAT,
        created: '2026-01-01T00:00:00.000Z',
        base: 'live',
        eventCount: 0,
      }),
    );

    const loaded = await loadBranch(projectDir, 'legacy-branch');
    expect(loaded).not.toBeNull();
    const state = await captureFullState(loaded!.branch.sandbox);
    expect(state.firestore['notes/n1']).toEqual({ body: 'state' });
    expect(state.messaging).toBeUndefined();
    expect(state.crashlytics).toBeUndefined();
    expect(state['app-check']).toBeUndefined();
    expect(state.ai).toBeUndefined();
    expect(state.functions).toBeUndefined();
    expect(readFileSync(join(dir, 'manifest.json'), 'utf8')).toContain(BRANCH_FORMAT);
    discard(loaded!.branch);
  });
});
