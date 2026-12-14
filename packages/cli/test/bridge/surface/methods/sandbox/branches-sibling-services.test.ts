/**
 * End-to-end CLI/MCP branch methods (`sandbox.fork`, `sandbox.diff`,
 * `sandbox.listBranches`, `sandbox.promote`, `sandbox.discard`) and Studio
 * branch-store reading (`readBranches`) across the five sibling services:
 * messaging, crashlytics, app-check, ai, and functions.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAI } from 'pyric/ai';
import { script } from 'pyric/ai/scripting';
import { getCrashlyticsBroker } from 'pyric/crashlytics/internal';
import { getMessagingBroker } from 'pyric/messaging/internal';
import { initializeSandbox, type LocalSandbox } from 'pyric/sandbox';
import { loadBranch, saveBranch } from 'pyric/sandbox/branches/store';
import { setRules } from 'pyric/sandbox/firestore';
import { consumeAppCheckToken, recordAppCheckTokenMint } from 'pyric/sandbox/internal';
import { deleteApp, getApps, initializeApp } from 'pyric-admin/app';
import { getFunctions } from 'pyric-admin/functions';
import { listStandaloneLocalTasks } from '../../../../../../pyric-admin/src/functions/local-task-store.js';

import { createSurfaceContext, renderSurface } from '../../../../../src/bridge/surface/index.js';
import type { OperationResult, SurfaceContext } from '../../../../../src/bridge/surface/index.js';
import { recordFunctionExecution } from '../../../../../src/functions/execution-log.js';
import { readBranches } from '../../../../../src/serve/studio/branch-store-reading.js';

const OPEN_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} { allow read, write: if true; }
  }
}`;

const surface = renderSurface(undefined);

let projectDir: string;
let sandbox: LocalSandbox;
let ctx: SurfaceContext;

async function run(key: string, args: Record<string, unknown> = {}): Promise<OperationResult> {
  const [toolName, method] = key.split('.');
  const tool = surface.tools.find((candidate) => candidate.name === toolName);
  if (!tool) throw new Error(`no rendered tool named ${toolName}`);
  return tool.execute({ method, args }, ctx);
}

function servicesOf(result: OperationResult): string[] {
  const divergences = (result.data as { divergences: Array<{ service: string }> }).divergences;
  return [...new Set(divergences.map((entry) => entry.service))];
}

async function mutateBranch(
  name: string,
  mutate: (branchSandbox: LocalSandbox) => Promise<void> | void,
): Promise<void> {
  const loaded = await loadBranch(projectDir, name);
  if (loaded === null) throw new Error(`no branch named ${name}`);
  try {
    await mutate(loaded.branch.sandbox);
    await saveBranch(projectDir, name, loaded.branch, {
      base: loaded.manifest.base,
      created: loaded.manifest.created,
    });
  } finally {
    loaded.branch.sandbox.dispose();
  }
}

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), 'pyric-branch-sibling-cli-'));
  sandbox = initializeSandbox();
  setRules(sandbox, OPEN_RULES);
  ctx = createSurfaceContext(sandbox, projectDir);
});

afterEach(async () => {
  for (const app of [...getApps()]) {
    await deleteApp(app);
  }
  sandbox.dispose();
  rmSync(projectDir, { recursive: true, force: true });
});

describe('sandbox branch methods across sibling services', () => {
  it('diffs, lists, promotes, and discards Messaging branch state via CLI/MCP tools', async () => {
    await run('sandbox.fork', { branch: 'msg-exp' });
    let branchToken = '';
    await mutateBranch('msg-exp', (branchSandbox) => {
      const broker = getMessagingBroker(branchSandbox);
      branchToken = broker.getTokenFor('reg-cli', 'recipient-cli');
      broker.subscribeToTopic([branchToken], 'alerts');
    });

    const diffed = await run('sandbox.diff', { branch: 'msg-exp' });
    expect(diffed.ok).toBe(true);
    expect(servicesOf(diffed)).toContain('messaging');
    expect((diffed.data as { counts: Record<string, number> }).counts.messaging).toBeGreaterThan(0);

    const listed = await run('sandbox.listBranches');
    const branchInfo = (listed.data as { branches: Array<{ name: string; counts: Record<string, number> }> }).branches[0]!;
    expect(branchInfo.counts.messaging).toBeGreaterThan(0);

    expect((await run('sandbox.promote', { branch: 'msg-exp', confirm: true })).ok).toBe(true);
    const tokensResult = await run('messaging.tokens');
    expect(tokensResult.ok).toBe(true);
    const tokens = (tokensResult.data as { tokens: Array<{ token: string; topics: string[] }> }).tokens;
    expect(tokens.some((entry) => entry.token === branchToken && entry.topics.includes('alerts'))).toBe(true);
  });

  it('diffs and promotes Crashlytics reports and metadata via CLI/MCP tools', async () => {
    await run('sandbox.fork', { branch: 'crash-exp' });
    await mutateBranch('crash-exp', (branchSandbox) => {
      const broker = getCrashlyticsBroker(branchSandbox);
      broker.setUserId('app-cli', 'uid-branch');
      broker.recordError({ appId: 'app-cli', name: 'BranchError', message: 'crash-from-branch' });
    });

    const diffed = await run('sandbox.diff', { branch: 'crash-exp' });
    expect(servicesOf(diffed)).toContain('crashlytics');
    expect(diffed.summary).toContain('crashlytics');

    expect((await run('sandbox.promote', { branch: 'crash-exp', confirm: true })).ok).toBe(true);
    const inspected = await run('crashlytics.inspect', { appId: 'app-cli' });
    expect(inspected.ok).toBe(true);
    const state = (inspected.data as { userId: string | null; reports: Array<{ message: string }> });
    expect(state.userId).toBe('uid-branch');
    expect(state.reports.map((r) => r.message)).toEqual(['crash-from-branch']);
  });

  it('diffs and promotes App Check consumed IDs and token metadata via CLI/MCP tools', async () => {
    await run('sandbox.fork', { branch: 'ac-exp' });
    await mutateBranch('ac-exp', (branchSandbox) => {
      consumeAppCheckToken(branchSandbox, 'jti-cli-1');
      recordAppCheckTokenMint(branchSandbox, {
        appId: '1:42:web:cli',
        projectId: 'demo-cli',
        jti: 'jti-cli-1',
        limitedUse: true,
        iat: 1_700_000_000,
        exp: 1_700_000_300,
        issuedBy: 'client',
      });
    });

    const diffed = await run('sandbox.diff', { branch: 'ac-exp' });
    expect(servicesOf(diffed)).toContain('app-check');

    expect((await run('sandbox.promote', { branch: 'ac-exp', confirm: true })).ok).toBe(true);
    const consumed = await run('app_check.consumed');
    expect((consumed.data as { tokenIds: string[] }).tokenIds).toContain('jti-cli-1');
    const tokens = await run('app_check.tokens');
    expect((tokens.data as { tokens: Array<{ jti: string }> }).tokens.map((t) => t.jti)).toContain('jti-cli-1');
  });

  it('diffs and promotes AI Logic scripted responses via CLI/MCP tools', async () => {
    await run('sandbox.fork', { branch: 'ai-exp' });
    await mutateBranch('ai-exp', (branchSandbox) => {
      script(getAI(branchSandbox), [
        { match: 'release notes', respond: { text: 'v1.0 shipped' } },
      ]);
    });

    const diffed = await run('sandbox.diff', { branch: 'ai-exp' });
    expect(servicesOf(diffed)).toContain('ai');

    expect((await run('sandbox.promote', { branch: 'ai-exp', confirm: true })).ok).toBe(true);
    const listed = await run('ai_logic.scripts');
    expect(listed.ok).toBe(true);
    const entries = (listed.data as { scripts: Array<{ response: { payload: string } }> }).scripts;
    expect(entries).toHaveLength(1);
    expect(entries[0]?.response.payload).toBe('v1.0 shipped');
  });

  it('diffs and promotes Cloud Functions executions and Admin TaskQueue state via CLI/MCP tools', async () => {
    await run('sandbox.fork', { branch: 'fn-exp' });
    await mutateBranch('fn-exp', async (branchSandbox) => {
      const adminApp = initializeApp(
        { sandbox: branchSandbox, projectId: 'demo-fn-branch' },
        'fn-branch-app',
      );
      try {
        await getFunctions(adminApp).taskQueue('syncBilling').enqueue(
          { accountId: 'acct-9' },
          { id: 'task-cli-1' },
        );
      } finally {
        await deleteApp(adminApp);
      }
      recordFunctionExecution(branchSandbox, {
        trigger: 'onSignup',
        ref: 'users/u-branch',
        params: { uid: 'u-branch' },
        startedAt: 5000,
        durationMs: 14,
        status: 'fulfilled',
        result: { welcomed: true },
      });
    });

    const diffed = await run('sandbox.diff', { branch: 'fn-exp' });
    expect(servicesOf(diffed)).toContain('functions');

    expect((await run('sandbox.promote', { branch: 'fn-exp', confirm: true })).ok).toBe(true);
    const executions = await run('functions.executions');
    expect(executions.ok).toBe(true);
    expect(
      (executions.data as { executions: Array<{ trigger: string; cause: { ref: string } }> })
        .executions,
    ).toEqual([
      expect.objectContaining({
        trigger: 'onSignup',
        cause: { ref: 'users/u-branch', params: { uid: 'u-branch' } },
      }),
    ]);
    const promotedTasks = listStandaloneLocalTasks(sandbox, 'syncBilling');
    expect(promotedTasks.map((t) => t.id)).toEqual(['task-cli-1']);
  });

  it('surfaces all five sibling services in Studio readBranches while redacting raw App Check JWTs', async () => {
    await run('sandbox.fork', { branch: 'studio-all' });
    const rawJwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhcHAifQ.rawSigRedacted';
    await mutateBranch('studio-all', (branchSandbox) => {
      const msgToken = getMessagingBroker(branchSandbox).getTokenFor('reg-s', 'rec-s');
      getMessagingBroker(branchSandbox).subscribeToTopic([msgToken], 'studio-news');
      getCrashlyticsBroker(branchSandbox).recordError({ appId: 'app-s', message: 'studio-crash' });
      consumeAppCheckToken(branchSandbox, rawJwt);
      script(getAI(branchSandbox), [{ match: 'hi', respond: { text: 'hello' } }]);
      recordFunctionExecution(branchSandbox, {
        trigger: 'onPing',
        ref: 'pings/1',
        params: {},
        startedAt: 100,
        durationMs: 3,
        status: 'fulfilled',
        result: 'pong',
      });
    });

    const rebuilt = await readBranches(projectDir);
    expect(rebuilt).toHaveLength(1);
    const branch = rebuilt[0]!;
    expect(branch.services?.messaging).toBeDefined();
    expect(branch.services?.crashlytics).toBeDefined();
    expect(branch.services?.['app-check']).toBeDefined();
    expect(branch.services?.ai).toBeDefined();
    expect(branch.services?.functions).toBeDefined();
    expect(JSON.stringify(branch)).not.toContain(rawJwt);

    expect((await run('sandbox.discard', { branch: 'studio-all' })).ok).toBe(true);
  });
});
