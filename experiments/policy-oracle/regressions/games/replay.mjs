// Replays three self-recorded game traces against the built @pyric/rules policy
// compiler in Node or Bun, checking every checkpoint hash and the final state.
// These traces are regression evidence (drift detection only), not oracle claims.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const GAMES = ['ducklings-rules', 'hermit-crab-rules', 'six-dogs-rules'];
const here = dirname(fileURLToPath(import.meta.url));

const args = process.argv.slice(2);
if (args.length > 0) {
  console.error(`Unexpected arguments: ${args.join(' ')}`);
  process.exit(2);
}

function resolvePolicyEntry() {
  const candidates = process.env.ORACLE_RULES_DIR
    ? [resolve(process.env.ORACLE_RULES_DIR)]
    : [
        resolve(here, '../../arcade/runtime/node_modules/@pyric/rules'),
        resolve(here, '../../../../packages/rules'),
      ];
  for (const dir of candidates) {
    const pkgPath = join(dir, 'package.json');
    if (!existsSync(pkgPath)) continue;
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const rel = pkg.exports?.['./experimental/policy']?.import ?? './dist/policy/index.js';
    const entry = resolve(dir, rel);
    if (existsSync(entry)) return pathToFileURL(entry).href;
  }
  throw new Error(
    "Missing built @pyric/rules policy module; run 'bun run --cwd packages/rules build' first.",
  );
}

function shortSha(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function validateTrace(id, trace) {
  if (!Number.isInteger(trace.steps) || trace.steps <= 0) {
    throw new Error(`${id}: invalid trace.steps`);
  }
  if (!Array.isArray(trace.inputs) || trace.inputs.length !== trace.steps) {
    throw new Error(`${id}: trace.inputs length does not match trace.steps`);
  }
  if (!Array.isArray(trace.checkpoints) || trace.checkpoints.length === 0) {
    throw new Error(`${id}: missing trace.checkpoints`);
  }
  if (!Object.hasOwn(trace, 'final') || trace.final === undefined) {
    throw new Error(`${id}: missing trace.final`);
  }
  const checkpoints = new Map();
  for (const entry of trace.checkpoints) {
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw new Error(`${id}: malformed checkpoint entry`);
    }
    const [step, hash] = entry;
    if (!Number.isInteger(step) || step < 1 || step > trace.steps || typeof hash !== 'string') {
      throw new Error(`${id}: invalid checkpoint at step ${String(step)}`);
    }
    if (checkpoints.has(step)) {
      throw new Error(`${id}: duplicate checkpoint at step ${step}`);
    }
    checkpoints.set(step, hash);
  }
  return checkpoints;
}

function replayGame(mod, trace, checkpoints) {
  let s = trace.seed >>> 0;
  const random = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const rolls = () => Array.from({ length: trace.rollsPerStep }, random);

  let state = mod.start(rolls());
  let input = {};
  let serialized = JSON.stringify(state);
  let firstBad = null;
  let checked = 0;

  for (let i = 0; i < trace.steps; i++) {
    input = { ...input, ...trace.inputs[i] };
    // States pass between steps as plain JSON values, as they do in a game.
    state = mod.step(JSON.parse(serialized), { ...input, rolls: rolls() });
    serialized = JSON.stringify(state);
    const step = i + 1;
    const expected = checkpoints.get(step);
    if (expected !== undefined) {
      checked++;
      const actual = shortSha(serialized);
      if (actual !== expected && firstBad === null) {
        firstBad = { step, expected, actual };
      }
    }
  }

  const expectedFinal = JSON.stringify(trace.final);
  return {
    checked,
    firstBad,
    finalMatches: serialized === expectedFinal,
  };
}

const { compileBoundedModule, instantiateStandaloneModule } = await import(resolvePolicyEntry());

for (const id of GAMES) {
  const trace = JSON.parse(readFileSync(join(here, id, 'trace.json'), 'utf8'));
  const checkpoints = validateTrace(id, trace);
  const source = readFileSync(join(here, id, 'rules.policy'), 'utf8');
  const { moduleSource } = compileBoundedModule(source);
  const mod = instantiateStandaloneModule(moduleSource);
  const result = replayGame(mod, trace, checkpoints);

  const failures = [];
  if (result.checked !== checkpoints.size) {
    failures.push(`checked ${result.checked} of ${checkpoints.size} checkpoints`);
  }
  if (result.firstBad) {
    const { step, expected, actual } = result.firstBad;
    failures.push(`checkpoint mismatch at step ${step} (expected ${expected}, got ${actual})`);
  }
  if (!result.finalMatches) {
    failures.push('final state mismatch');
  }

  if (failures.length > 0) {
    console.error(`${id}: FAIL (${trace.steps} steps): ${failures.join('; ')}`);
    process.exitCode = 1;
  } else {
    console.log(`${id}: ${trace.steps} steps, ${result.checked} checkpoints, final state matches`);
  }
}
