#!/usr/bin/env bun
/**
 * Scheduled nightly differential sweep & soak-seed launcher for GitHub Actions.
 *
 * Derives deterministic, disjoint seed windows from the UTC calendar date
 * (anchored at `2026-01-01T00:00:00Z`) so every nightly run exercises fresh
 * randomized Auth, Storage, RTDB, Firestore, and Rules/Policy sequences, plus
 * fresh UTC-date seeds for the 1-hour Long-session soak, while keeping any
 * failure 100% reproducible via the printed replay command or
 * `NIGHTLY_SWEEP_DATE=YYYY-MM-DD`.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const EPOCH_UTC_MS = Date.UTC(2026, 0, 1);
const MS_PER_UTC_DAY = 86_400_000;
const BASE_START_SEED = 1000;
const POLICY_BASE_SEED = 100_000;
const POLICY_SEED_STRIDE = 100;

export type NightlySweepTarget = 'rtdb' | 'firestore' | 'auth' | 'storage' | 'policy';

interface DifferentialProfile {
  kind: 'differential';
  script: string;
  count: number;
  steps: number;
  chunks: number;
}

interface PolicyProfile {
  kind: 'policy';
  script: string;
  rounds: number;
}

const TARGET_PROFILES: Readonly<Record<NightlySweepTarget, DifferentialProfile | PolicyProfile>> = {
  rtdb: {
    kind: 'differential',
    script: 'packages/cli/test/serve/rtdb-differential/differential.ts',
    count: 2000,
    steps: 40,
    chunks: 2,
  },
  firestore: {
    kind: 'differential',
    script: 'packages/cli/test/serve/firestore-differential/differential.ts',
    count: 2000,
    steps: 40,
    chunks: 2,
  },
  auth: {
    kind: 'differential',
    script: 'packages/cli/test/serve/auth-differential/differential.ts',
    count: 600,
    steps: 30,
    chunks: 2,
  },
  storage: {
    kind: 'differential',
    script: 'packages/cli/test/serve/storage-differential/differential.ts',
    count: 600,
    steps: 30,
    chunks: 2,
  },
  policy: {
    kind: 'policy',
    script: 'packages/rules/test/policy/nightly-policy-fuzz.ts',
    rounds: 16,
  },
};

export interface NightlySweepWindow {
  utcDate: string;
  dayOffset: number;
  start: number;
  count: number;
  steps: number;
  chunks: number;
}

export interface NightlySweepInvocation {
  target: NightlySweepTarget;
  script: string;
  args: string[];
  replayCommand: string;
}

export interface NightlySoakSeed {
  utcDate: string;
  seed: string;
  replayCommand: string;
}

function formatUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function parseOverrideDate(raw: string): Date {
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const parsed = new Date(`${trimmed}T00:00:00.000Z`);
    if (Number.isNaN(parsed.getTime()) || formatUtcDate(parsed) !== trimmed) {
      throw new Error(
        `Invalid NIGHTLY_SWEEP_DATE '${raw}': expected YYYY-MM-DD or ISO-8601 timestamp`,
      );
    }
    return parsed;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(
      `Invalid NIGHTLY_SWEEP_DATE '${raw}': expected YYYY-MM-DD or ISO-8601 timestamp`,
    );
  }
  return parsed;
}

function parsePositiveIntOverride(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid ${name} '${raw}': expected positive integer`);
  }
  return value;
}

export function isNightlySweepTarget(raw: string): raw is NightlySweepTarget {
  return Object.hasOwn(TARGET_PROFILES, raw);
}

export function computeNightlySweepWindow(
  now: Date = new Date(),
  explicitStart?: number,
  target: NightlySweepTarget = 'rtdb',
  explicitCount?: number,
): NightlySweepWindow {
  const utcMidnightMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const rawOffset = Math.floor((utcMidnightMs - EPOCH_UTC_MS) / MS_PER_UTC_DAY);
  const dayOffset = Math.max(0, rawOffset);

  const profile = TARGET_PROFILES[target];
  let defaultStart: number;
  let count: number;
  let steps: number;
  let chunks: number;

  if (profile.kind === 'policy') {
    defaultStart = POLICY_BASE_SEED + dayOffset * POLICY_SEED_STRIDE;
    count = explicitCount ?? profile.rounds;
    steps = 0;
    chunks = 1;
  } else {
    defaultStart = BASE_START_SEED + dayOffset * profile.count;
    count = explicitCount ?? profile.count;
    steps = profile.steps;
    chunks = profile.chunks;
  }

  let start = defaultStart;
  if (explicitStart !== undefined) {
    if (!Number.isInteger(explicitStart) || explicitStart < 1) {
      throw new Error(`Invalid NIGHTLY_SWEEP_START '${String(explicitStart)}': expected positive integer`);
    }
    start = explicitStart;
  }
  if (explicitCount !== undefined && (!Number.isInteger(explicitCount) || explicitCount < 1)) {
    throw new Error(`Invalid NIGHTLY_SWEEP_COUNT '${String(explicitCount)}': expected positive integer`);
  }

  return {
    utcDate: formatUtcDate(now),
    dayOffset,
    start,
    count,
    steps,
    chunks,
  };
}

export function computeNightlySoakSeed(now: Date = new Date()): NightlySoakSeed {
  const utcDate = formatUtcDate(now);
  // Matches test/apps/soak.ts's numeric YYYYMMDD seed format (e.g. 20261104).
  const seed = utcDate.replaceAll('-', '');
  return {
    utcDate,
    seed,
    replayCommand: `SOAK_SEED=${seed} SOAK_MINUTES=60 bun test/apps/run.ts long-session-soak`,
  };
}

export function buildNightlySweepInvocation(
  rawTarget: string,
  window: NightlySweepWindow,
): NightlySweepInvocation {
  if (!isNightlySweepTarget(rawTarget)) {
    throw new Error(
      `Unknown nightly differential target '${rawTarget}': expected 'rtdb', 'firestore', 'auth', 'storage', or 'policy'`,
    );
  }
  const profile = TARGET_PROFILES[rawTarget];
  const args =
    profile.kind === 'policy'
      ? [`--seed=${window.start}`, `--rounds=${window.count}`]
      : [
          `--start=${window.start}`,
          `--count=${window.count}`,
          `--steps=${window.steps}`,
          `--chunks=${window.chunks}`,
        ];
  const replayCommand = `bun ${profile.script} ${args.join(' ')}`;
  return {
    target: rawTarget,
    script: profile.script,
    args,
    replayCommand,
  };
}

export function runNightlySweepCli(options: {
  argv: readonly string[];
  env?: NodeJS.ProcessEnv;
  now?: Date;
  log?: (line: string) => void;
  spawnRunner?: (cmd: string, args: string[]) => number;
}): number {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => console.log(line));
  const target = (options.argv[0] ?? '').trim();

  let refDate = options.now ?? new Date();
  const rawDateEnv = env.NIGHTLY_SWEEP_DATE ?? '';
  if (rawDateEnv.trim() !== '') {
    refDate = parseOverrideDate(rawDateEnv);
  }

  if (target === 'soak-seed') {
    const soak = computeNightlySoakSeed(refDate);
    log(`[nightly-soak] utcDate=${soak.utcDate} seed=${soak.seed}`);
    log(`[nightly-soak] replay: ${soak.replayCommand}`);
    if (env.GITHUB_OUTPUT) {
      appendFileSync(env.GITHUB_OUTPUT, `seed=${soak.seed}\n`);
    }
    if (env.GITHUB_STEP_SUMMARY) {
      const md = [
        `### Nightly Long-session soak (${soak.utcDate})`,
        '',
        `- Rotated seed: \`${soak.seed}\``,
        `- Replay command: \`${soak.replayCommand}\``,
        '',
      ].join('\n');
      appendFileSync(env.GITHUB_STEP_SUMMARY, md);
    }
    return 0;
  }

  if (!isNightlySweepTarget(target)) {
    throw new Error(
      `Unknown nightly differential target '${target}': expected 'rtdb', 'firestore', 'auth', 'storage', 'policy', or 'soak-seed'`,
    );
  }

  const explicitStart = parsePositiveIntOverride('NIGHTLY_SWEEP_START', env.NIGHTLY_SWEEP_START);
  const explicitCount = parsePositiveIntOverride(
    target === 'policy' ? 'NIGHTLY_SWEEP_ROUNDS' : 'NIGHTLY_SWEEP_COUNT',
    target === 'policy' ? (env.NIGHTLY_SWEEP_ROUNDS ?? env.NIGHTLY_SWEEP_COUNT) : env.NIGHTLY_SWEEP_COUNT,
  );

  const window = computeNightlySweepWindow(refDate, explicitStart, target, explicitCount);
  const invocation = buildNightlySweepInvocation(target, window);

  if (target === 'policy') {
    log(
      `[nightly-sweep] target=${invocation.target} utcDate=${window.utcDate} seed=${window.start} rounds=${window.count}`,
    );
  } else {
    log(
      `[nightly-sweep] target=${invocation.target} utcDate=${window.utcDate} start=${window.start} count=${window.count} steps=${window.steps}`,
    );
  }
  log(`[nightly-sweep] replay: ${invocation.replayCommand}`);

  const summaryPath = env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    const windowLine =
      target === 'policy'
        ? `- Seed range: \`${window.start}..${window.start + window.count - 1}\` (\`rounds=${window.count}\`)`
        : `- Seed window: \`${window.start}..${window.start + window.count - 1}\` (\`count=${window.count}\`, \`steps=${window.steps}\`)`;
    const md = [
      `### Nightly ${invocation.target} differential sweep (${window.utcDate})`,
      '',
      windowLine,
      `- Replay full sweep: \`${invocation.replayCommand}\``,
      '',
    ].join('\n');
    appendFileSync(summaryPath, md);
  }

  if (options.spawnRunner) {
    return options.spawnRunner('bun', [invocation.script, ...invocation.args]);
  }
  const child = spawnSync('bun', [invocation.script, ...invocation.args], {
    stdio: 'inherit',
    env,
  });
  return child.status ?? 1;
}

if (import.meta.main) {
  const exitCode = runNightlySweepCli({ argv: process.argv.slice(2) });
  process.exit(exitCode);
}
