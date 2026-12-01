import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { initializeSandbox } from 'pyric/sandbox';
import {
  discoverFunctionsTriggers,
  fireFunctionsTriggerIsolated,
} from '../../src/bridge/surface/functions-runtime.js';
import { createSurfaceContext } from '../../src/bridge/surface/index.js';
import listTriggersMethod from '../../src/bridge/surface/methods/functions/listTriggers.js';

const firebaseFunctionsPath = resolve(
  import.meta.dir,
  '../../../conformance/node_modules/firebase-functions',
);

const tempDirs: string[] = [];

function makeFixtureDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pyric-multi-cb-bridge-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function plantMultiCodebaseProject(projectDir: string): void {
  mkdirSync(join(projectDir, 'functions-api/node_modules'), { recursive: true });
  mkdirSync(join(projectDir, 'functions-workers/node_modules'), { recursive: true });

  writeFileSync(
    join(projectDir, 'firebase.json'),
    JSON.stringify({
      functions: [
        { codebase: 'api', source: 'functions-api' },
        { codebase: 'workers', source: 'functions-workers' },
      ],
    }),
  );

  writeFileSync(
    join(projectDir, 'functions-api/package.json'),
    JSON.stringify({ name: 'fixture-api', private: true, main: 'index.js' }),
  );
  writeFileSync(join(projectDir, 'functions-api/.env'), 'CODEBASE_TAG=api-env\n');
  writeFileSync(
    join(projectDir, 'functions-api/index.js'),
    [
      "const { onRequest, onCall } = require('firebase-functions/v2/https');",
      'exports.api = onRequest((_req, res) => res.json({ ok: true }));',
      'exports.greet = onCall(() => ({ ok: true }));',
      '',
    ].join('\n'),
  );
  symlinkSync(firebaseFunctionsPath, join(projectDir, 'functions-api/node_modules/firebase-functions'));

  writeFileSync(
    join(projectDir, 'functions-workers/package.json'),
    JSON.stringify({ name: 'fixture-workers', private: true, main: 'index.js' }),
  );
  writeFileSync(join(projectDir, 'functions-workers/.env'), 'CODEBASE_TAG=workers-env\n');
  writeFileSync(
    join(projectDir, 'functions-workers/index.js'),
    [
      "const { onValueCreated } = require('firebase-functions/v2/database');",
      "const { onDocumentCreated } = require('firebase-functions/v2/firestore');",
      'exports.onOrderCreated = onDocumentCreated("orders/{orderId}", () => undefined);',
      'exports.onWorkerPing = onValueCreated("/pings/{pingId}", (event) => ({',
      '  pingId: event.params.pingId,',
      '  val: event.data.val(),',
      '  tag: process.env.CODEBASE_TAG,',
      '}));',
      'exports.skippedWorker = onValueCreated({ ref: "/ignored/{id}", omit: true }, () => undefined);',
      '',
    ].join('\n'),
  );
  symlinkSync(
    firebaseFunctionsPath,
    join(projectDir, 'functions-workers/node_modules/firebase-functions'),
  );
}

describe('multi-codebase functions.listTriggers and functions.fire', () => {
  test('discovers supported and unsupported triggers across all codebases with codebase tags', async () => {
    const projectDir = makeFixtureDir();
    plantMultiCodebaseProject(projectDir);

    const discovered = await discoverFunctionsTriggers(projectDir);
    expect(
      discovered.triggers.map((t) => ({ exportName: t.exportName, codebase: t.codebase, eventType: t.eventType })),
    ).toEqual([
      { exportName: 'api', codebase: 'api', eventType: 'https' },
      { exportName: 'greet', codebase: 'api', eventType: 'callable' },
      {
        exportName: 'onOrderCreated',
        codebase: 'workers',
        eventType: 'google.cloud.firestore.document.v1.created',
      },
      {
        exportName: 'onWorkerPing',
        codebase: 'workers',
        eventType: 'google.firebase.database.ref.v1.created',
      },
    ]);
    expect(discovered.unsupported).toEqual([
      {
        exportName: 'skippedWorker',
        eventType: 'google.firebase.database.ref.v1.created (omitted from emulation)',
        codebase: 'workers',
      },
    ]);

    const sandbox = initializeSandbox();
    try {
      const ctx = createSurfaceContext(sandbox, projectDir);
      const listed = await listTriggersMethod.handler({}, ctx);
      expect(listed.ok).toBe(true);
      const data = listed.data as {
        triggers: Array<{ exportName: string; codebase?: string }>;
        unsupported: Array<{ exportName: string; codebase?: string }>;
      };
      expect(data.triggers.map((t) => `${t.codebase}:${t.exportName}`)).toEqual([
        'api:api',
        'api:greet',
        'workers:onOrderCreated',
        'workers:onWorkerPing',
      ]);
      expect(data.unsupported.map((u) => `${u.codebase}:${u.exportName}`)).toEqual([
        'workers:skippedWorker',
      ]);
    } finally {
      sandbox.dispose();
    }
  }, 20_000);

  test('fires an RTDB trigger declared in a non-first codebase with its own .env', async () => {
    const projectDir = makeFixtureDir();
    plantMultiCodebaseProject(projectDir);

    const sandbox = initializeSandbox();
    try {
      const ctx = createSurfaceContext(sandbox, projectDir);
      const fired = await fireFunctionsTriggerIsolated(ctx, {
        triggerName: 'onWorkerPing',
        path: 'pings/p-42',
        ref: '/pings/p-42',
        value: { ok: true },
        timeoutMs: 10_000,
        onFiring: () => {},
      });
      expect(fired.kind).toBe('executed');
      if (fired.kind === 'executed') {
        expect(fired.status).toBe('fulfilled');
        expect(fired.result).toEqual({
          pingId: 'p-42',
          val: { ok: true },
          tag: 'workers-env',
        });
      }

      const missing = await fireFunctionsTriggerIsolated(ctx, {
        triggerName: 'doesNotExistAnywhere',
        path: 'pings/p-42',
        ref: '/pings/p-42',
        value: {},
        timeoutMs: 10_000,
        onFiring: () => {},
      });
      expect(missing.kind).toBe('not-found');
    } finally {
      sandbox.dispose();
    }
  }, 25_000);
});
