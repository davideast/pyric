import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  detectReleaseFromSubject,
  inputFromEnv,
  parseBool,
  planRelease,
  tagNameFor,
  type DispatchInput,
  type PlanIo,
  type WorkflowRunInput,
} from './release-plan.ts';

const REPO_ROOT = resolve(import.meta.dir, '../..');
const MAIN_SHA = 'a'.repeat(40);
const OLDER_SHA = 'b'.repeat(40);
const PARENT_SHA = 'c'.repeat(40);
const OFF_MAIN_SHA = 'd'.repeat(40);

interface FakeState {
  commits?: Record<string, string>;
  ancestors?: Set<string>;
  versions?: Record<string, Record<string, string>>;
  parents?: Record<string, string>;
  subjects?: Record<string, string>;
  tags?: Record<string, string>;
  published?: Set<string>;
}

function lockstep(version: string, rulesVersion = '0.1.3'): Record<string, string> {
  return {
    pyric: version,
    'pyric-admin': version,
    'create-pyric': version,
    cli: version,
    ui: version,
    live: version,
    rules: rulesVersion,
  };
}

function makeIo(state: FakeState = {}): PlanIo {
  const commits: Record<string, string> = {
    'refs/remotes/origin/main': MAIN_SHA,
    main: MAIN_SHA,
    [MAIN_SHA]: MAIN_SHA,
    [OLDER_SHA]: OLDER_SHA,
    [PARENT_SHA]: PARENT_SHA,
    [OFF_MAIN_SHA]: OFF_MAIN_SHA,
    ...state.commits,
  };
  const ancestors = state.ancestors ?? new Set([MAIN_SHA, OLDER_SHA, PARENT_SHA]);
  const versions = state.versions ?? {
    [MAIN_SHA]: lockstep('0.1.0-alpha.43'),
    [OLDER_SHA]: lockstep('0.1.0-alpha.43'),
    [PARENT_SHA]: lockstep('0.1.0-alpha.42', '0.1.2'),
    [OFF_MAIN_SHA]: lockstep('0.1.0-alpha.43'),
  };
  const parents = state.parents ?? { [MAIN_SHA]: PARENT_SHA, [OLDER_SHA]: PARENT_SHA };
  const subjects = state.subjects ?? { [MAIN_SHA]: 'release: v0.1.0-alpha.43 (#9999)' };
  const tags = state.tags ?? {};
  const published = state.published ?? new Set<string>();
  return {
    resolveCommit: (ref) => commits[ref] ?? null,
    isAncestor: (sha, desc) => desc === 'refs/remotes/origin/main' && ancestors.has(sha),
    readManifestVersion: (sha, dir) => versions[sha]?.[dir] ?? null,
    firstParent: (sha) => parents[sha] ?? null,
    commitSubject: (sha) => {
      if (!(sha in subjects)) throw new Error(`no subject for ${sha}`);
      return subjects[sha]!;
    },
    remoteTagSha: (tag) => tags[tag] ?? null,
    npmVersionPublished: (pkg, ver) => published.has(`${pkg}@${ver}`),
  };
}

function dispatch(overrides: Partial<DispatchInput> = {}): DispatchInput {
  return {
    event: 'workflow_dispatch',
    oidcEnabled: true,
    target: 'pyric',
    version: 'auto',
    ref: 'main',
    distTag: 'exp',
    dryRun: true,
    pushTag: true,
    runId: 'auto',
    ...overrides,
  };
}

function wfRun(overrides: Partial<WorkflowRunInput> = {}): WorkflowRunInput {
  return {
    event: 'workflow_run',
    oidcEnabled: true,
    autoExpEnabled: true,
    headSha: MAIN_SHA,
    headBranch: 'main',
    runEvent: 'push',
    conclusion: 'success',
    runId: '123456',
    ...overrides,
  };
}

describe('detectReleaseFromSubject', () => {
  test('accepts lockstep and rules squash/direct/merge release subjects', () => {
    expect(detectReleaseFromSubject('release: v0.1.0-alpha.42 (#3590)')).toEqual({ target: 'pyric', version: '0.1.0-alpha.42' });
    expect(detectReleaseFromSubject('release: v1.2.3\n\nbody')).toEqual({ target: 'pyric', version: '1.2.3' });
    expect(detectReleaseFromSubject('release: rules-v0.1.3 (#3565)')).toEqual({ target: 'rules', version: '0.1.3' });
    expect(detectReleaseFromSubject('Merge pull request #3307 from davideast/release/v0.1.0-alpha.36')).toEqual({
      target: 'pyric',
      version: '0.1.0-alpha.36',
    });
    expect(detectReleaseFromSubject('Merge pull request #7 from release/rules-v0.2.0')).toEqual({
      target: 'rules',
      version: '0.2.0',
    });
  });

  test('rejects back-syncs, malformed versions, non-release commits, and body-only mentions', () => {
    for (const bad of [
      'chore(release): sync v0.1.0-alpha.36 version bump to main',
      'fix: thing\n\nrelease: v0.1.0-alpha.42',
      'release: v$(whoami)',
      'release: vv0.1.0',
      'release: v0.1.0 extra text',
      'Revert "release: v0.1.0-alpha.42 (#3590)"',
      '',
    ]) {
      expect(detectReleaseFromSubject(bad)).toBeNull();
    }
  });
});

describe('planRelease workflow_dispatch', () => {
  test('resolves auto version from lockstep manifests and disables pushTag on dry-run', () => {
    const plan = planRelease(dispatch({ oidcEnabled: false }), makeIo());
    expect(plan).toMatchObject({
      shouldRun: true,
      target: 'pyric',
      version: '0.1.0-alpha.43',
      sha: MAIN_SHA,
      distTag: 'exp',
      dryRun: true,
      pushTag: false,
      runId: 'auto',
      tagName: 'v0.1.0-alpha.43',
      allowPublished: false,
    });
  });

  test('refuses non-dry-run publish when NPM_OIDC_ENABLED is off', () => {
    expect(() => planRelease(dispatch({ oidcEnabled: false, dryRun: false }), makeIo())).toThrow('NPM_OIDC_ENABLED');
  });

  test('plans real rules latest publish with explicit version and run id', () => {
    const plan = planRelease(
      dispatch({ target: 'rules', version: '0.1.3', distTag: 'latest', dryRun: false, runId: '777', ref: OLDER_SHA }),
      makeIo(),
    );
    expect(plan).toMatchObject({
      shouldRun: true,
      target: 'rules',
      version: '0.1.3',
      sha: OLDER_SHA,
      distTag: 'latest',
      dryRun: false,
      pushTag: true,
      runId: '777',
      tagName: 'rules-v0.1.3',
    });
  });

  test('rejects off-main / release-base commits with a clear message', () => {
    expect(() => planRelease(dispatch({ ref: OFF_MAIN_SHA }), makeIo())).toThrow('release-base/*');
  });

  test('rejects bad inputs, drift, mismatched version, and existing tags on real publish', () => {
    expect(() => planRelease(dispatch({ distTag: 'beta' }), makeIo())).toThrow('unsupported dist_tag');
    expect(() => planRelease(dispatch({ target: 'cli' }), makeIo())).toThrow('unknown package');
    expect(() => planRelease(dispatch({ runId: 'abc' }), makeIo())).toThrow('numeric run ID');
    expect(() => planRelease(dispatch({ ref: '--bad' }), makeIo())).toThrow('invalid ref');
    expect(() => planRelease(dispatch({ ref: 'missing' }), makeIo())).toThrow('could not be resolved');
    expect(() => planRelease(dispatch({ version: '0.1.0-alpha.99' }), makeIo())).toThrow('does not match manifest');
    expect(() =>
      planRelease(
        dispatch(),
        makeIo({ versions: { [MAIN_SHA]: { ...lockstep('0.1.0-alpha.43'), live: '0.1.0-alpha.42' } } }),
      ),
    ).toThrow('lockstep manifests disagree');
    expect(() =>
      planRelease(dispatch({ dryRun: false }), makeIo({ tags: { 'v0.1.0-alpha.43': MAIN_SHA } })),
    ).toThrow('already exists on origin');
  });

  test('dry-run allows fully published stub rehearsal but rejects partial publish', () => {
    const all = new Set(
      ['pyric', 'pyric-admin', 'create-pyric', '@pyric/cli', '@pyric/ui', '@pyric/live'].map((p) => `${p}@0.1.0-alpha.43`),
    );
    expect(planRelease(dispatch(), makeIo({ published: all })).allowPublished).toBe(true);
    all.delete('@pyric/live@0.1.0-alpha.43');
    expect(() => planRelease(dispatch(), makeIo({ published: all }))).toThrow('partial publish detected');
  });
});

describe('planRelease workflow_run auto-exp', () => {
  test('plans exp publish + tag for a fresh release commit whose B&T succeeded', () => {
    expect(planRelease(wfRun(), makeIo())).toMatchObject({
      shouldRun: true,
      target: 'pyric',
      version: '0.1.0-alpha.43',
      distTag: 'exp',
      dryRun: false,
      pushTag: true,
      runId: '123456',
      tagName: 'v0.1.0-alpha.43',
    });
  });

  test('skips when vars disabled, non-success, wrong event, non-release subject, or already tagged rerun', () => {
    expect(planRelease(wfRun({ autoExpEnabled: false }), makeIo()).shouldRun).toBe(false);
    expect(planRelease(wfRun({ oidcEnabled: false }), makeIo()).shouldRun).toBe(false);
    expect(planRelease(wfRun({ conclusion: 'failure' }), makeIo()).shouldRun).toBe(false);
    expect(planRelease(wfRun({ runEvent: 'schedule' }), makeIo()).shouldRun).toBe(false);
    expect(planRelease(wfRun(), makeIo({ subjects: { [MAIN_SHA]: 'fix: normal change (#1)' } })).shouldRun).toBe(false);
    const rerun = planRelease(wfRun(), makeIo({ tags: { 'v0.1.0-alpha.43': MAIN_SHA } }));
    expect(rerun.shouldRun).toBe(false);
    expect(rerun.reason).toContain('idempotent no-op');
  });

  test('fails closed on conflicting tag, subject/manifest mismatch, non-bump parent, or off-main sha', () => {
    expect(() => planRelease(wfRun(), makeIo({ tags: { 'v0.1.0-alpha.43': OLDER_SHA } }))).toThrow('already exists at');
    expect(() =>
      planRelease(wfRun(), makeIo({ subjects: { [MAIN_SHA]: 'release: v0.1.0-alpha.44 (#2)' } })),
    ).toThrow('manifests are at');
    expect(() =>
      planRelease(
        wfRun(),
        makeIo({ versions: { [MAIN_SHA]: lockstep('0.1.0-alpha.43'), [PARENT_SHA]: lockstep('0.1.0-alpha.43') } }),
      ),
    ).toThrow('first parent');
    expect(() =>
      planRelease(
        wfRun({ headSha: OFF_MAIN_SHA }),
        makeIo({ subjects: { [OFF_MAIN_SHA]: 'release: v0.1.0-alpha.43 (#3)' } }),
      ),
    ).toThrow('not an ancestor of origin/main');
  });

  test('detects rules-v release commits on workflow_dispatch bot events too', () => {
    const plan = planRelease(
      wfRun({ runEvent: 'workflow_dispatch' }),
      makeIo({ subjects: { [MAIN_SHA]: 'release: rules-v0.1.3 (#5)' } }),
    );
    expect(plan).toMatchObject({ shouldRun: true, target: 'rules', version: '0.1.3', tagName: 'rules-v0.1.3' });
  });
});

describe('env parsing and release.yml stub safety', () => {
  test('inputFromEnv defaults to safe dry-run exp pyric dispatch', () => {
    expect(inputFromEnv({ RELEASE_EVENT_NAME: 'workflow_dispatch' })).toEqual(dispatch({ oidcEnabled: false }));
    expect(() => parseBool('yes', false)).toThrow('expected boolean');
    expect(tagNameFor('rules', '0.1.0')).toBe('rules-v0.1.0');
    expect(() => inputFromEnv({ RELEASE_EVENT_NAME: 'push' })).toThrow('unsupported RELEASE_EVENT_NAME');
  });

  test('release.yml is not tag-triggered and scopes id-token + environment + vars gate to publish', () => {
    const raw = readFileSync(resolve(REPO_ROOT, '.github/workflows/release.yml'), 'utf8');
    const wf = Bun.YAML.parse(raw) as {
      on: Record<string, unknown> & {
        workflow_dispatch: { inputs: Record<string, { default?: unknown; options?: string[] }> };
        workflow_run: { workflows: string[]; branches: string[]; types: string[] };
      };
      permissions: Record<string, string>;
      env: Record<string, string>;
      jobs: Record<string, { if?: string; environment?: string; permissions?: Record<string, string> }>;
    };
    expect(Object.keys(wf.on).sort()).toEqual(['pull_request', 'workflow_dispatch', 'workflow_run']);
    expect(wf.on.workflow_run).toEqual({ workflows: ['Build & Test'], branches: ['main'], types: ['completed'] });
    expect(wf.on.workflow_dispatch.inputs.dry_run?.default).toBe(true);
    expect(wf.on.workflow_dispatch.inputs.dist_tag?.default).toBe('exp');
    expect(wf.on.workflow_dispatch.inputs.dist_tag?.options).toEqual(['exp', 'next', 'latest']);
    expect(wf.on.workflow_dispatch.inputs.package?.options).toEqual(['pyric', 'rules']);
    expect(wf.on.workflow_dispatch.inputs.b_and_t_run_id?.default).toBe('auto');

    expect(wf.permissions).toEqual({ contents: 'read' });
    expect(wf.env.NODE_VERSION?.startsWith('24.')).toBe(true);
    expect(wf.env.NPM_VERSION?.startsWith('12.')).toBe(true);

    expect(wf.jobs.publish?.environment).toBe('npm-release');
    expect(wf.jobs.publish?.permissions).toEqual({ contents: 'read', 'id-token': 'write', actions: 'read' });
    expect(wf.jobs.publish?.if).toContain("vars.NPM_OIDC_ENABLED == 'true'");
    expect(wf.jobs.tag?.if).toContain("vars.NPM_OIDC_ENABLED == 'true'");
    expect(wf.jobs.gate?.if).toContain("vars.NPM_OIDC_AUTO_EXP == 'true'");

    for (const [name, job] of Object.entries(wf.jobs)) {
      if (name !== 'publish') {
        expect(job.permissions?.['id-token']).toBeUndefined();
        expect(job.environment).toBeUndefined();
      }
    }
    expect(raw).not.toContain('secrets.NPM_TOKEN');
    expect(raw).not.toContain('NODE_AUTH_TOKEN');
    expect(raw).toContain('MERGE_QUEUE_TOKEN');
    expect(raw).toContain('MERQUE_QUEUE_TOKEN');
    expect(raw).toContain('gh workflow run mirror-swift-package.yml');
    expect(raw).toContain('gh workflow run publish-kt-maven.yml');
  });
});
