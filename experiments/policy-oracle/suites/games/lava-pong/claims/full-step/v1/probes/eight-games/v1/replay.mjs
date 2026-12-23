// Replays eight seeded Lava Pong games using the compiled bounded policy module
// and a mutated copy (ball speed-up 1.04 -> 1.05). Expected per-seed digests in
// raw/expected.json are captured independently from native.mjs via capture.mjs.
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SEEDS, caseId, runSeed } from './capture.mjs';

const oracleRoot = process.env.ORACLE_ROOT;
assert.ok(oracleRoot, 'ORACLE_ROOT is not set; run under oracle.py');

const { readText, sha256 } = await import(
  pathToFileURL(join(oracleRoot, 'adapters/_shared/v1/fixture.mjs')).href
);
const { emitProbeOutput, scoreStandaloneProbe } = await import(
  pathToFileURL(join(oracleRoot, 'adapters/_shared/v1/score.mjs')).href
);

const here = dirname(fileURLToPath(import.meta.url));
const policySource = readText(join(here, 'step.policy'));
assert.equal(policySource.split('* 1.04').length, 2, 'expected one * 1.04 speed-up site in step.policy');
const mutantSource = policySource.replace('* 1.04', '* 1.05');

const cases = SEEDS.map((seed) => ({ id: caseId(seed), seed }));
let candidateModuleSha256 = null;

async function compileStep(runtime, source) {
  const { compileBoundedModule, instantiateStandaloneModule } = await runtime.policy();
  const { moduleSource } = compileBoundedModule(source);
  const { step } = instantiateStandaloneModule(moduleSource);
  assert.equal(typeof step, 'function', 'compiled module must export step');
  return { step, moduleSha256: sha256(moduleSource) };
}

const output = await scoreStandaloneProbe({
  cases,
  compileCandidate: async (runtime) => {
    const compiled = await compileStep(runtime, policySource);
    candidateModuleSha256 = compiled.moduleSha256;
    return compiled;
  },
  compileMutant: (runtime) => compileStep(runtime, mutantSource),
  evaluate: (compiled, entry) => runSeed(entry.seed, compiled.step),
  artifacts: { policySha256: sha256(policySource) },
});

if (candidateModuleSha256 && output.artifacts && !output.artifacts.compilerError) {
  output.artifacts.moduleSha256 = candidateModuleSha256;
}

emitProbeOutput(output, cases.map((c) => c.id));
