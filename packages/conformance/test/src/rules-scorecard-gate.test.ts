import { describe, expect, it } from 'bun:test';
import { execFileSync, execSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compareFirestoreScorecardBaseline,
  FIRESTORE_SCORECARD_BASELINE_DIR,
  firestoreScorecardBaseline,
  type FirestoreConstructFacts,
} from '../../src/firestore-rules-scorecard-gate.ts';
import { computeFirestoreRulesScorecard, deriveFirestoreRulesScorecard } from '../../src/firestore-rules-scorecard.ts';
import {
  computeBaselineAggregates,
  loadScorecardBaselineDir,
  readCommittedScorecardSummary,
  scorecardConstructFilename,
  writeScorecardBaselineDir,
} from '../../src/rules-scorecard-baseline.ts';
import type { LanguageConstruct } from '../../rules-language/types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const GATE_SCRIPT = join(HERE, '../../src/rules-scorecard-gate.ts');
// The gate replays every scenario of three engines in a child process. It takes
// about 2.5 s on a laptop and longer on a loaded CI runner, past bun's 5 s
// default per test.
const GATE_TIMEOUT_MS = 60_000;

function extractSection(output: string, header: string, nextHeader?: string): string {
  const start = output.indexOf(header);
  if (start === -1) return '';
  if (!nextHeader) return output.slice(start);
  const end = output.indexOf(nextHeader, start);
  return end === -1 ? output.slice(start) : output.slice(start, end);
}

function syntheticFirestoreScorecard(
  entries: ReadonlyArray<{ id: string; classification?: 'conformant' | 'unknown' }>,
) {
  const constructs: LanguageConstruct[] = entries.map(({ id }) => ({
    id,
    kind: 'operator',
    engine: 'firestore',
    reference: 'test',
    status: 'accepted',
    probeDigest: { algorithm: 'sha256', value: 'a'.repeat(64) },
    probeEvaluationAgreement: true,
  }));
  return deriveFirestoreRulesScorecard({
    constructs,
    capabilities: entries.map(({ id }) => ({
      id,
      kind: 'operator',
      classification: 'implemented',
      detail: 'test',
      probeDigest: { algorithm: 'sha256' as const, value: 'a'.repeat(64) },
      evaluationAgreement: true,
    })),
    coverage: entries.map(({ id, classification }) => ({
      id,
      kind: 'operator',
      verdict: classification === 'unknown' ? 'unverified' : 'verified',
      exercisedBy: classification === 'unknown' ? [] : ['s'],
      verifiedBy: classification === 'unknown' ? [] : ['s'],
      verifiedByRows: [],
    })),
  });
}

describe('Unified rules scorecard gate CLI reporter', () => {
  it('reports all three scorecards side by side with breakdown tip on standard execution', () => {
    const out = execSync(`bun run "${GATE_SCRIPT}"`, { encoding: 'utf8', stdio: 'pipe' });
    expect(out).toContain('Firestore Rules conformance:');
    expect(out).toContain('Storage Rules conformance:');
    expect(out).toContain('RTDB Rules conformance:');
    expect(out).toContain('Tip: Pass --breakdown');
  }, GATE_TIMEOUT_MS);

  it('prints detailed per-engine construct breakdowns matching committed per-construct facts', () => {
    const out = execSync(`bun run "${GATE_SCRIPT}" --breakdown`, { encoding: 'utf8', stdio: 'pipe' });
    const sections = [
      {
        engine: 'firestore' as const,
        body: extractSection(out, '--- Firestore Rules Breakdown ---', '--- Storage Rules Breakdown ---'),
      },
      {
        engine: 'storage' as const,
        body: extractSection(out, '--- Storage Rules Breakdown ---', '--- RTDB Rules Breakdown ---'),
      },
      {
        engine: 'rtdb' as const,
        body: extractSection(out, '--- RTDB Rules Breakdown ---'),
      },
    ];

    for (const { engine, body } of sections) {
      expect(body.length).toBeGreaterThan(0);
      const summary = readCommittedScorecardSummary(engine);
      const listedIds = [...body.matchAll(/^\s+\[[^\]]+\]\s+(\S+)/gm)].map((match) => match[1]);
      expect(listedIds).toEqual([...summary.nonConformantIds]);
      if (summary.nonConformantIds.length === 0) {
        expect(body).toContain('All constructs conform cleanly.');
      } else {
        for (const construct of summary.constructs.filter((c) => c.classification !== 'conformant')) {
          expect(body).toContain(`[${construct.classification}] ${construct.id}`);
        }
      }
    }
  }, GATE_TIMEOUT_MS);
});

describe('Per-construct scorecard baseline directory', () => {
  it('detects a single-construct classification change and a deleted construct file clearly', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'pyric-scorecard-dir-'));
    try {
      cpSync(FIRESTORE_SCORECARD_BASELINE_DIR, workDir, { recursive: true });
      const current = await computeFirestoreRulesScorecard();
      const targetId = current.universe.constructIds[0]!;
      const targetPath = join(workDir, scorecardConstructFilename(targetId));

      const facts = JSON.parse(readFileSync(targetPath, 'utf8')) as FirestoreConstructFacts;
      writeFileSync(
        targetPath,
        `${JSON.stringify({ ...facts, classification: 'diverged' }, null, 2)}\n`,
        'utf8',
      );
      const modified = compareFirestoreScorecardBaseline(
        loadScorecardBaselineDir<FirestoreConstructFacts>(workDir),
        current,
      );
      expect(modified.factChanges).toContain(`${targetId}: classification diverged -> ${facts.classification}`);
      expect(modified.aggregateChanges.length).toBeGreaterThan(0);

      unlinkSync(targetPath);
      const missing = compareFirestoreScorecardBaseline(
        loadScorecardBaselineDir<FirestoreConstructFacts>(workDir),
        current,
      );
      expect(missing.factChanges).toContain(`${targetId}: baseline construct facts missing`);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }, GATE_TIMEOUT_MS);

  it('rewrites only changed construct files and prunes constructs that left the universe', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'pyric-scorecard-update-'));
    try {
      const initial = syntheticFirestoreScorecard([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
      const firstWrite = writeScorecardBaselineDir(workDir, firestoreScorecardBaseline(initial));
      expect(firstWrite).toEqual({ written: 3, deleted: 0, universeUpdated: true });

      const untouchedPath = join(workDir, scorecardConstructFilename('a'));
      const past = new Date('2020-01-01T00:00:00.000Z');
      utimesSync(untouchedPath, past, past);
      const untouchedMtime = readFileSync(untouchedPath, 'utf8');

      const next = syntheticFirestoreScorecard([
        { id: 'a' },
        { id: 'b', classification: 'unknown' },
      ]);
      const secondWrite = writeScorecardBaselineDir(workDir, firestoreScorecardBaseline(next));
      expect(secondWrite).toEqual({ written: 1, deleted: 1, universeUpdated: true });
      expect(existsSync(join(workDir, scorecardConstructFilename('c')))).toBe(false);
      expect(readFileSync(untouchedPath, 'utf8')).toBe(untouchedMtime);

      const thirdWrite = writeScorecardBaselineDir(workDir, firestoreScorecardBaseline(next));
      expect(thirdWrite).toEqual({ written: 0, deleted: 0, universeUpdated: false });
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('merges two separate construct updates on independent branches without conflict', () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'pyric-scorecard-merge-'));
    const git = (args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim();
    try {
      git(['init', '-b', 'main']);
      git(['config', 'user.name', 'Test User']);
      git(['config', 'user.email', 'test@example.com']);

      const baselineDir = join(repoDir, 'scorecard');
      const base = syntheticFirestoreScorecard([
        { id: 'a', classification: 'unknown' },
        { id: 'b', classification: 'unknown' },
        { id: 'c', classification: 'conformant' },
      ]);
      writeScorecardBaselineDir(baselineDir, firestoreScorecardBaseline(base));
      git(['add', '.']);
      git(['commit', '-m', 'base scorecard']);

      git(['checkout', '-b', 'fix-a']);
      const branchA = syntheticFirestoreScorecard([
        { id: 'a', classification: 'conformant' },
        { id: 'b', classification: 'unknown' },
        { id: 'c', classification: 'conformant' },
      ]);
      writeScorecardBaselineDir(baselineDir, firestoreScorecardBaseline(branchA));
      git(['add', '.']);
      git(['commit', '-m', 'fix construct a']);

      git(['checkout', 'main']);
      git(['checkout', '-b', 'fix-b']);
      const branchB = syntheticFirestoreScorecard([
        { id: 'a', classification: 'unknown' },
        { id: 'b', classification: 'conformant' },
        { id: 'c', classification: 'conformant' },
      ]);
      writeScorecardBaselineDir(baselineDir, firestoreScorecardBaseline(branchB));
      git(['add', '.']);
      git(['commit', '-m', 'fix construct b']);

      git(['checkout', 'main']);
      git(['merge', '--no-ff', 'fix-a', '-m', 'merge a']);
      git(['merge', '--no-ff', 'fix-b', '-m', 'merge b']);

      const merged = loadScorecardBaselineDir<FirestoreConstructFacts>(baselineDir);
      const aggregates = computeBaselineAggregates(merged.universe.constructIds, merged.constructs);
      expect(aggregates.score).toEqual({ numerator: 3, denominator: 3, ratio: 1, percent: 100 });
      expect(aggregates.counts.conformant).toBe(3);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
