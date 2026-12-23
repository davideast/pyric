// Deterministic eight-game driver and native-trace capture for Lava Pong.
// Regenerate raw/expected.json from the probe directory (or anywhere):
//   node capture.mjs > raw/expected.json
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { start, step as nativeStep } from './native.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const oracleRoot = process.env.ORACLE_ROOT
  || resolve(here, '..', '..', '..', '..', '..', '..', '..', '..', '..');
const { canonicalJson, sha256 } = await import(
  pathToFileURL(join(oracleRoot, 'adapters/_shared/v1/fixture.mjs')).href
);

export const SEEDS = [0, 1, 2, 3, 4, 5, 6, 7];
export const MAX_STEPS = 5400;

export function caseId(seed) {
  return `seed-${seed}`;
}

// Runs one seeded game carrying only stepFn's own state forward.
// Every step's canonical JSON (sorted keys, finite numbers only) is hashed in
// order, separated by newlines, so any single-step divergence changes traceSha256.
export function runSeed(seed, stepFn) {
  let noise = seed * 7919 + 13;
  const roll = () => ((noise = (Math.imul(noise, 1103515245) + 12345) >>> 0) / 4294967296);
  const trace = createHash('sha256');
  let state = start();
  let steps = 0;
  let lastLine = '';
  for (let f = 0; f < MAX_STEPS && !state.over; f++) {
    const gap = state.ball.y - state.you;
    const input = {
      h: 1 / 60,
      move: Math.abs(gap) < 8 || (seed % 2 && f % 50 < 18) ? 0 : Math.sign(gap),
      roll: roll(),
    };
    state = stepFn(state, input);
    lastLine = canonicalJson(state);
    trace.update(lastLine);
    trace.update('\n');
    steps++;
  }
  return {
    steps,
    traceSha256: trace.digest('hex'),
    finalSha256: sha256(lastLine),
  };
}

export function captureExpected() {
  const results = {};
  let totalSteps = 0;
  for (const seed of SEEDS) {
    const outcome = runSeed(seed, nativeStep);
    results[caseId(seed)] = outcome;
    totalSteps += outcome.steps;
  }
  return {
    source: 'native.mjs',
    nativeSha256: sha256(readFileSync(join(here, 'native.mjs'))),
    maxSteps: MAX_STEPS,
    totalSteps,
    results,
  };
}

const isMain = Boolean(process.argv[1])
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  process.stdout.write(JSON.stringify(captureExpected(), null, 2) + '\n');
}
