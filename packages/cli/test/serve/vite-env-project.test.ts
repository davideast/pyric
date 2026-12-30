/**
 * Unit and real Vite dev server integration tests for auto-discovering the
 * sandbox Firebase project id from Vite `.env` files in `configResolved`.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BridgeMount } from '../../src/serve/bridge-mount.js';
import type { SandboxSession, SandboxSessionOptions } from '../../src/serve/sandbox-session.js';
import {
  formatViteProjectStatusNote,
  resolveViteEnvProject,
  type ViteEnvProjectMatch,
} from '../../src/serve/vite-env-project.js';
import {
  createViteSandboxGeneration,
  type ViteSandboxGenerationDependencies,
  type ViteSandboxGenerationInput,
} from '../../src/serve/vite-sandbox-generation.js';
import { liveProjectFor } from '../../src/serve/vite-supplied-entry.js';
import { resolveNodeExecutable } from './require-node-on-path.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveViteEnvProject', () => {
  it('discovers VITE_FIREBASE_PROJECT_ID, VITE_FIREBASE_PROJECT, and PYRIC_PROJECT from .env', () => {
    const dirId = makeTempDir('pyric-vite-env-id-');
    writeFileSync(join(dirId, '.env'), 'VITE_FIREBASE_PROJECT_ID=demo-app\n');
    expect(resolveViteEnvProject({ root: dirId })).toEqual({
      project: 'demo-app',
      key: 'VITE_FIREBASE_PROJECT_ID',
    });

    const dirShort = makeTempDir('pyric-vite-env-short-');
    writeFileSync(join(dirShort, '.env'), 'VITE_FIREBASE_PROJECT=demo-short\n');
    expect(resolveViteEnvProject({ root: dirShort })).toEqual({
      project: 'demo-short',
      key: 'VITE_FIREBASE_PROJECT',
    });

    const dirPyric = makeTempDir('pyric-vite-env-pyric-');
    writeFileSync(join(dirPyric, '.env'), 'PYRIC_PROJECT=demo-pyric\n');
    expect(resolveViteEnvProject({ root: dirPyric })).toEqual({
      project: 'demo-pyric',
      key: 'PYRIC_PROJECT',
    });
  });

  it('orders keys inside .env as PYRIC_PROJECT > VITE_FIREBASE_PROJECT_ID > VITE_FIREBASE_PROJECT', () => {
    const dir = makeTempDir('pyric-vite-env-order-');
    writeFileSync(
      join(dir, '.env'),
      'VITE_FIREBASE_PROJECT=short-app\nVITE_FIREBASE_PROJECT_ID=id-app\n',
    );
    expect(resolveViteEnvProject({ root: dir })).toEqual({
      project: 'id-app',
      key: 'VITE_FIREBASE_PROJECT_ID',
    });

    writeFileSync(join(dir, '.env.local'), 'PYRIC_PROJECT=pyric-local-app\n');
    expect(resolveViteEnvProject({ root: dir })).toEqual({
      project: 'pyric-local-app',
      key: 'PYRIC_PROJECT',
    });
  });

  it('applies Vite mode precedence (.env < .env.local < .env.<mode> < .env.<mode>.local) and blank overrides', () => {
    const dir = makeTempDir('pyric-vite-env-modes-');
    writeFileSync(join(dir, '.env'), 'VITE_FIREBASE_PROJECT_ID=base-app\nVITE_FIREBASE_PROJECT=fallback-app\n');
    expect(resolveViteEnvProject({ root: dir, mode: 'development' })).toEqual({
      project: 'base-app',
      key: 'VITE_FIREBASE_PROJECT_ID',
    });

    writeFileSync(join(dir, '.env.local'), 'VITE_FIREBASE_PROJECT_ID=local-app\n');
    expect(resolveViteEnvProject({ root: dir, mode: 'development' })).toEqual({
      project: 'local-app',
      key: 'VITE_FIREBASE_PROJECT_ID',
    });

    writeFileSync(join(dir, '.env.development'), 'VITE_FIREBASE_PROJECT_ID=dev-app\n');
    expect(resolveViteEnvProject({ root: dir, mode: 'development' })).toEqual({
      project: 'dev-app',
      key: 'VITE_FIREBASE_PROJECT_ID',
    });

    writeFileSync(join(dir, '.env.development.local'), 'VITE_FIREBASE_PROJECT_ID=dev-local-app\n');
    expect(resolveViteEnvProject({ root: dir, mode: 'development' })).toEqual({
      project: 'dev-local-app',
      key: 'VITE_FIREBASE_PROJECT_ID',
    });

    writeFileSync(join(dir, '.env.staging'), 'VITE_FIREBASE_PROJECT_ID=staging-app\n');
    expect(resolveViteEnvProject({ root: dir, mode: 'staging' })).toEqual({
      project: 'staging-app',
      key: 'VITE_FIREBASE_PROJECT_ID',
    });

    // Clearing VITE_FIREBASE_PROJECT_ID in .env.staging.local falls back to VITE_FIREBASE_PROJECT.
    writeFileSync(join(dir, '.env.staging.local'), 'VITE_FIREBASE_PROJECT_ID=   \n');
    expect(resolveViteEnvProject({ root: dir, mode: 'staging' })).toEqual({
      project: 'fallback-app',
      key: 'VITE_FIREBASE_PROJECT',
    });
  });

  it('respects monorepo envDir (relative and absolute), envDir: false, and resolved.env overlay without mutating process.env', () => {
    const repo = makeTempDir('pyric-vite-env-mono-');
    const web = join(repo, 'web');
    mkdirSync(web, { recursive: true });
    writeFileSync(join(repo, '.env'), 'VITE_FIREBASE_PROJECT_ID=mono-parent-app\n');

    const beforeProject = process.env.PYRIC_PROJECT;
    const beforeViteId = process.env.VITE_FIREBASE_PROJECT_ID;
    delete process.env.PYRIC_PROJECT;
    delete process.env.VITE_FIREBASE_PROJECT_ID;
    try {
      expect(resolveViteEnvProject({ root: web, envDir: '..' })).toEqual({
        project: 'mono-parent-app',
        key: 'VITE_FIREBASE_PROJECT_ID',
      });
      expect(resolveViteEnvProject({ root: web, envDir: repo })).toEqual({
        project: 'mono-parent-app',
        key: 'VITE_FIREBASE_PROJECT_ID',
      });
      expect(resolveViteEnvProject({ root: web, envDir: false })).toBeUndefined();
      expect(
        resolveViteEnvProject({
          root: web,
          envDir: '..',
          env: { VITE_FIREBASE_PROJECT_ID: 'expanded-from-resolved-env' },
        }),
      ).toEqual({
        project: 'expanded-from-resolved-env',
        key: 'VITE_FIREBASE_PROJECT_ID',
      });
      expect(process.env.PYRIC_PROJECT).toBeUndefined();
      expect(process.env.VITE_FIREBASE_PROJECT_ID).toBeUndefined();
    } finally {
      if (beforeProject !== undefined) process.env.PYRIC_PROJECT = beforeProject;
      if (beforeViteId !== undefined) process.env.VITE_FIREBASE_PROJECT_ID = beforeViteId;
    }
  });

  it('formats transparent, terminal-safe startup status lines', () => {
    expect(formatViteProjectStatusNote({})).toBeNull();
    expect(
      formatViteProjectStatusNote(
        { projectId: 'demo-app', source: 'vite-env' },
        { project: 'demo-app', key: 'VITE_FIREBASE_PROJECT_ID' },
      ),
    ).toBe('  [pyric] project: "demo-app" (from Vite .env VITE_FIREBASE_PROJECT_ID)');
    expect(
      formatViteProjectStatusNote(
        { projectId: 'staging-proj', source: 'vite-env', alias: 'staging' },
        { project: 'staging', key: 'VITE_FIREBASE_PROJECT' },
      ),
    ).toBe('  [pyric] project: "staging-proj" (from Vite .env VITE_FIREBASE_PROJECT alias "staging")');
    expect(
      formatViteProjectStatusNote({ projectId: 'rc-default', source: 'firebaserc', alias: 'default' }),
    ).toBe('  [pyric] project: "rc-default" (from .firebaserc alias "default")');
    expect(
      formatViteProjectStatusNote(
        { projectId: 'demo\u001b[31m-app', source: 'vite-env' },
        { project: 'demo-app', key: 'VITE_FIREBASE_PROJECT_ID' },
      ),
    ).not.toContain('\u001b');
  });
});

describe('createViteSandboxGeneration project precedence and startup logs', () => {
  async function runGeneration(opts: {
    projectDir: string;
    viteRoot?: string;
    envDir?: string | false;
    mode?: string;
    viteEnv?: Record<string, unknown>;
    viteEnvProject?: ViteEnvProjectMatch | null;
    optionProject?: string;
    env?: NodeJS.ProcessEnv;
    rc?: { projects?: Record<string, string> } | null;
  }): Promise<{
    sessionProject: SandboxSessionOptions['project'];
    bridgeProject: string | undefined;
    infoLogs: string[];
  }> {
    const infoLogs: string[] = [];
    let sessionProject: SandboxSessionOptions['project'];
    let bridgeProject: string | undefined;
    const watcher = new EventEmitter() as EventEmitter & { add(p: string | readonly string[]): void };
    watcher.add = () => {};
    const httpServer = new EventEmitter() as EventEmitter & Pick<HttpServer, 'address'>;
    httpServer.address = () => ({ address: '127.0.0.1', family: 'IPv4', port: 5173 });

    const session: SandboxSession = {
      sessionToken: 'tok',
      summary: {
        rules: {
          firestore: { sourcePath: null, hash: null },
          firestoreDatabases: [],
          database: [],
          storage: { sourcePath: null, hash: null },
          storageBuckets: [],
        },
        persistence: null,
        capturePath: null,
        seedLabel: null,
        seedStaged: false,
        studioMounted: false,
      },
      payload: () => ({}) as ReturnType<SandboxSession['payload']>,
      handle: () => false,
      reloadFirestoreRules: async () => ({ kind: 'not-configured' }),
      reloadFirestoreDatabaseRules: async () => [],
      reloadDatabaseRules: async () => [],
      reloadStorageRules: async () => [],
      reloadFirestoreIndexes: async () => [],
      firestoreRulesFiles: () => [],
      firestoreIndexesFiles: () => [],
      databaseRulesFiles: () => [],
      storageRulesFiles: () => [],
      storageSourceFiles: () => [],
      close: async () => {},
    };
    const bridge: BridgeMount = {
      instanceId: 'bridge-id',
      project: 'demo-project',
      handler: async () => false,
      attachHost: () => ({ close: async () => {} }),
      close: async () => {},
      sandboxConnected: () => false,
      wsUrl: ({ host, port }) => `ws://${host}:${port}/__pyric/sandbox`,
      mcpUrl: ({ host, port }) => `http://${host}:${port}/__pyric/mcp`,
    };

    const dependencies: Partial<ViteSandboxGenerationDependencies> = {
      readFirebaseJson: async () => null,
      readFirebaseRc: async () => (opts.rc === undefined ? null : opts.rc),
      env: opts.env ?? { HOME: makeTempDir('pyric-vite-empty-home-') },
      resolveRulesConfig: () => null,
      prepareWorker: async () => {},
      workerStatus: () => ({ sdkDir: '/sdk', ready: true, epoch: 'worker-v1' }),
      discoverFunctionsProject: () => null,
      resolveSiteUiDir: () => '/site',
      createBridge: (bridgeOptions) => {
        bridgeProject = bridgeOptions.project;
        return bridge;
      },
      createSession: async (sessionOptions) => {
        sessionProject = sessionOptions.project;
        return session;
      },
      attachFunctions: () => ({ close: async () => {} }),
      registerModuleUrl: () => 'file:///register.js',
      fileExists: () => false,
    };

    const input: ViteSandboxGenerationInput = {
      server: {
        config: {
          root: opts.viteRoot ?? opts.projectDir,
          mode: opts.mode ?? 'development',
          envDir: opts.envDir,
          env: opts.viteEnv,
          server: { host: 'localhost', allowedHosts: [] },
          logger: {
            info: (message: string) => { infoLogs.push(message); },
            warn: () => {},
            error: () => {},
          },
        },
        middlewares: { use() {} },
        watcher,
        httpServer,
      } as never,
      projectDir: opts.projectDir,
      cliRoot: '/cli',
      workerRuntime: {
        prepare: async () => {},
        status: () => ({ sdkDir: '/sdk', ready: true, epoch: 'worker-v1' }),
        headTag: () => '',
        dispose: () => {},
      },
      options: {
        rules: undefined,
        seed: undefined,
        persist: undefined,
        fresh: undefined,
        capture: undefined,
        avatars: undefined,
        bridge: {},
        ui: false,
        functions: false,
        project: opts.optionProject,
        viteEnvProject: opts.viteEnvProject,
      },
      ai: { mode: 'sandbox', engineWire: undefined, proxyUpstream: undefined },
    };

    const generation = await createViteSandboxGeneration(input, dependencies);
    await generation.close();
    return { sessionProject, bridgeProject, infoLogs };
  }

  it('enforces full precedence: options.project > process.env.PYRIC_PROJECT > pyric.json > firebase use > .firebaserc > Vite .env', async () => {
    const dir = makeTempDir('pyric-vite-prec-');
    const cleanHome = makeTempDir('pyric-vite-prec-clean-home-');
    const useHome = makeTempDir('pyric-vite-prec-use-home-');
    mkdirSync(join(useHome, '.config', 'configstore'), { recursive: true });
    writeFileSync(
      join(useHome, '.config', 'configstore', 'firebase-tools.json'),
      JSON.stringify({ activeProjects: { [dir]: 'use-app' } }),
    );
    writeFileSync(join(dir, '.env'), 'VITE_FIREBASE_PROJECT_ID=dotenv-app\n');

    // 6. Vite .env fallback when no higher source exists
    const fromViteEnv = await runGeneration({ projectDir: dir, env: { HOME: cleanHome } });
    expect(fromViteEnv.sessionProject).toEqual({ projectId: 'dotenv-app', source: 'vite-env' });
    expect(fromViteEnv.bridgeProject).toBe('dotenv-app');
    expect(fromViteEnv.infoLogs).toContain(
      '  [pyric] project: "dotenv-app" (from Vite .env VITE_FIREBASE_PROJECT_ID)',
    );

    // 5. .firebaserc beats Vite .env
    const fromRc = await runGeneration({
      projectDir: dir,
      env: { HOME: cleanHome },
      rc: { projects: { default: 'rc-app' } },
    });
    expect(fromRc.sessionProject).toEqual({ projectId: 'rc-app', source: 'firebaserc', alias: 'default' });
    expect(fromRc.infoLogs).toContain('  [pyric] project: "rc-app" (from .firebaserc alias "default")');

    // 4. firebase use beats .firebaserc and Vite .env
    const fromUse = await runGeneration({
      projectDir: dir,
      env: { HOME: useHome },
      rc: { projects: { default: 'rc-app' } },
    });
    expect(fromUse.sessionProject).toEqual({ projectId: 'use-app', source: 'firebase-use' });

    // 3. pyric.json beats firebase use, .firebaserc, and Vite .env
    writeFileSync(join(dir, 'pyric.json'), JSON.stringify({ project: 'pyric-json-app' }));
    const fromPyricJson = await runGeneration({
      projectDir: dir,
      env: { HOME: useHome },
      rc: { projects: { default: 'rc-app' } },
    });
    expect(fromPyricJson.sessionProject).toEqual({ projectId: 'pyric-json-app', source: 'pyric-config' });

    // 2. process.env.PYRIC_PROJECT beats pyric.json, firebase use, .firebaserc, and Vite .env
    const fromShellEnv = await runGeneration({
      projectDir: dir,
      env: { HOME: useHome, PYRIC_PROJECT: 'shell-env-app' },
      rc: { projects: { default: 'rc-app' } },
    });
    expect(fromShellEnv.sessionProject).toEqual({ projectId: 'shell-env-app', source: 'PYRIC_PROJECT' });

    // 1. explicit options.project beats every other source
    const fromOption = await runGeneration({
      projectDir: dir,
      optionProject: 'explicit-app',
      env: { HOME: useHome, PYRIC_PROJECT: 'shell-env-app' },
      rc: { projects: { default: 'rc-app' } },
    });
    expect(fromOption.sessionProject).toEqual({ projectId: 'explicit-app', source: 'option' });
    expect(fromOption.infoLogs).toContain('  [pyric] project: "explicit-app" (from the project option)');
  });

  it('aligns liveProjectFor with Vite .env discovery', () => {
    const dir = makeTempDir('pyric-live-vite-env-');
    const cleanHome = makeTempDir('pyric-live-vite-home-');
    writeFileSync(join(dir, '.env'), 'VITE_FIREBASE_PROJECT_ID=live-demo-app\n');
    const savedHome = process.env.HOME;
    const savedXdg = process.env.XDG_CONFIG_HOME;
    const savedProject = process.env.PYRIC_PROJECT;
    process.env.HOME = cleanHome;
    delete process.env.XDG_CONFIG_HOME;
    delete process.env.PYRIC_PROJECT;
    try {
      expect(liveProjectFor(dir, {}, { root: dir, mode: 'development' })).toBe('live-demo-app');
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedXdg;
      if (savedProject === undefined) delete process.env.PYRIC_PROJECT;
      else process.env.PYRIC_PROJECT = savedProject;
    }
  });
});

interface RealViteReport {
  failure?: string;
  closeFailure?: string;
  healthStatus?: number;
  health?: { project?: string; mode?: string; status?: string };
  initStatus?: number;
  init?: {
    databaseInstances?: {
      defaultInstance?: string;
      projectId?: string;
      rules?: Record<string, unknown>;
    };
  };
  infoLogs: string[];
  warnLogs: string[];
}

function runRealViteServer(
  root: string,
  options: { mode?: string; env?: Record<string, string | undefined> } = {},
): RealViteReport {
  const cleanHome = makeTempDir('pyric-vite-real-home-');
  const nodeBin = resolveNodeExecutable();
  const script = new URL('./fixtures/vite-env-project-check.mjs', import.meta.url).pathname;
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: cleanHome,
    XDG_CONFIG_HOME: join(cleanHome, '.config'),
  };
  delete childEnv.PYRIC_PROJECT;
  delete childEnv.VITE_FIREBASE_PROJECT_ID;
  delete childEnv.VITE_FIREBASE_PROJECT;
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete childEnv[key];
    else childEnv[key] = value;
  }
  const args = [script, root];
  if (options.mode !== undefined) args.push(options.mode);
  const run = spawnSync(nodeBin, args, {
    encoding: 'utf8',
    env: childEnv,
    timeout: 60_000,
  });
  if (run.status !== 0) {
    throw new Error(`Real Vite fixture failed (${run.status}): ${run.stderr}`);
  }
  const line = run.stdout.trim().split('\n').at(-1) ?? '';
  const report = JSON.parse(line) as RealViteReport;
  expect(report.failure).toBeUndefined();
  expect(report.closeFailure).toBeUndefined();
  return report;
}

function linkWorkspaceNodeModules(dir: string): void {
  symlinkSync(new URL('../../../../node_modules', import.meta.url).pathname, join(dir, 'node_modules'), 'dir');
}

describe('integration: real Vite dev server auto-discovers project from .env without loadEnv()', () => {
  it('selects project from .env VITE_FIREBASE_PROJECT_ID, maps deploy targets, and logs source', () => {
    const root = makeTempDir('pyric-vite-real-dotenv-');
    linkWorkspaceNodeModules(root);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
    writeFileSync(join(root, '.env'), 'VITE_FIREBASE_PROJECT_ID=demo-app\n');
    writeFileSync(
      join(root, 'firebase.json'),
      JSON.stringify({ database: [{ target: 'main', rules: 'main.rules.json' }] }),
    );
    writeFileSync(join(root, 'main.rules.json'), JSON.stringify({ rules: { '.read': true, '.write': true } }));
    writeFileSync(
      join(root, '.firebaserc'),
      JSON.stringify({
        targets: { 'demo-app': { database: { main: ['demo-main'] } } },
      }),
    );
    writeFileSync(join(root, 'index.html'), '<!doctype html><html><head><title>demo</title></head><body></body></html>');
    writeFileSync(join(root, 'vite.config.mjs'), [
      "import { pyric } from '@pyric/cli/vite';",
      'export default { plugins: [pyric({ hosted: true, ui: false, functions: false })] };',
      '',
    ].join('\n'));

    const report = runRealViteServer(root);
    expect(report.healthStatus).toBe(200);
    expect(report.health?.project).toBe('demo-app');
    expect(report.initStatus).toBe(200);
    expect(report.init?.databaseInstances?.projectId).toBe('demo-app');
    expect(report.init?.databaseInstances?.defaultInstance).toBe('demo-app-default-rtdb');
    expect(Object.keys(report.init?.databaseInstances?.rules ?? {})).toEqual(['demo-main']);
    expect(report.infoLogs).toContain(
      '  [pyric] project: "demo-app" (from Vite .env VITE_FIREBASE_PROJECT_ID)',
    );
  }, 60_000);

  it('supports monorepo envDir: "..", mode-specific .env.<mode>, and PYRIC_PROJECT in .env', () => {
    const repo = makeTempDir('pyric-vite-real-mono-');
    const web = join(repo, 'web');
    mkdirSync(web, { recursive: true });
    linkWorkspaceNodeModules(repo);
    writeFileSync(join(web, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
    writeFileSync(join(repo, '.env'), 'VITE_FIREBASE_PROJECT=demo-base\n');
    writeFileSync(join(repo, '.env.local'), 'VITE_FIREBASE_PROJECT=demo-local\n');
    writeFileSync(join(repo, '.env.staging'), 'PYRIC_PROJECT=demo-staging-pyric\n');
    writeFileSync(join(web, 'index.html'), '<!doctype html><html><head><title>mono</title></head><body></body></html>');
    writeFileSync(join(web, 'vite.config.mjs'), [
      "import { pyric } from '@pyric/cli/vite';",
      "export default { envDir: '..', plugins: [pyric({ hosted: true, ui: false, functions: false })] };",
      '',
    ].join('\n'));

    const devReport = runRealViteServer(web, { mode: 'development' });
    expect(devReport.health?.project).toBe('demo-local');
    expect(devReport.infoLogs).toContain(
      '  [pyric] project: "demo-local" (from Vite .env VITE_FIREBASE_PROJECT)',
    );

    const stagingReport = runRealViteServer(web, { mode: 'staging' });
    expect(stagingReport.health?.project).toBe('demo-staging-pyric');
    expect(stagingReport.infoLogs).toContain(
      '  [pyric] project: "demo-staging-pyric" (from Vite .env PYRIC_PROJECT)',
    );

    // Higher-precedence process.env.PYRIC_PROJECT still beats Vite .env in real Vite.
    const shellOverride = runRealViteServer(web, {
      mode: 'staging',
      env: { PYRIC_PROJECT: 'demo-shell-override' },
    });
    expect(shellOverride.health?.project).toBe('demo-shell-override');
    expect(shellOverride.infoLogs).toContain(
      '  [pyric] project: "demo-shell-override" (from PYRIC_PROJECT)',
    );
  }, 60_000);
});
