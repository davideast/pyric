// Suite runners for the nightly randomized Rules/Policy differential fuzzer.
// Reuses existing generators and multi-engine oracles without importing bun:test
// so the CLI runner works directly under `bun` and reports exact failing seeds.

import {
  compileBoundedModule,
  compilePolicy,
  interpretModule,
  provePolicy,
  type Transition,
  type Verdict,
} from '../../src/policy/index.js';
import {
  generateStandaloneFunction,
  printFunction,
  type FuzzFunctionProgram,
} from './fuzz-grammar.js';
import {
  generateDeriveDagTransition,
  generateExtendedFirestoreTransition,
  generateExtendedRtdbTransition,
  generateExtendedStorageTransition,
  generateHelperDagModule,
  generateRe2Case,
  generateSplitPolicy,
  type SplitOrder,
  type SplitTarget,
} from './fuzz-generators-ext.js';
import {
  captureCall,
  decisionOf,
  detailedVerdictsMatch,
  normalizeVerdict,
  normalizeVerdictDetailed,
  outcomesMatch,
  prepareFirestoreSim,
  prepareRtdbSim,
  prepareStorageSim,
  verdictsMatch,
  type ModuleLoader,
  type StorageSimInput,
} from './fuzz-oracle.js';
import type { SeededRng } from './fuzz-prng.js';
import {
  EDGE_NUMBERS,
  INT64_BOUNDARY_BIGINTS,
  SAFE_MAP_KEYS,
  STORAGE_EDGE_MIMES,
  STORAGE_EDGE_PATHS,
  generateValue,
} from './fuzz-values.js';

export type PolicyFuzzSuiteName =
  | 'standalone'
  | 'dag'
  | 're2'
  | 'firestore'
  | 'rtdb'
  | 'storage'
  | 'split'
  | 'prove';

export class PolicyFuzzFailure extends Error {
  readonly roundSeed: number;
  readonly suite: PolicyFuzzSuiteName;
  readonly caseId: string;

  constructor(roundSeed: number, suite: PolicyFuzzSuiteName, caseId: string, detail: string) {
    super(detail);
    this.name = 'PolicyFuzzFailure';
    this.roundSeed = roundSeed;
    this.suite = suite;
    this.caseId = caseId;
  }
}

export function safeJson(v: unknown): string {
  return JSON.stringify(v, (_k, val) => (typeof val === 'bigint' ? `${val.toString()}n` : val));
}

function fail(seed: number, suite: PolicyFuzzSuiteName, caseId: string, detail: string): never {
  throw new PolicyFuzzFailure(seed, suite, caseId, detail);
}

function genHostArg(rng: SeededRng): unknown {
  if (rng.bool(0.15)) return rng.pick(INT64_BOUNDARY_BIGINTS);
  if (rng.bool(0.15)) return rng.pick(EDGE_NUMBERS);
  return generateValue(rng, {
    maxDepth: 2,
    maxListLength: 4,
    maxMapKeys: 4,
    allowNonFinite: true,
    allowFloats: true,
    allowNull: true,
    keys: SAFE_MAP_KEYS,
  });
}

function genFirestoreRecord(rng: SeededRng): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const vals: readonly unknown[] = [
    0, -0.0, 1, -1, 2, 7, 1.5, -2.5,
    Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1,
    '', 'a', 'ab', 'ok', 'ABCd', 'a1,b2', '  Hi  ',
    true, false, null, [1, 2], ['ok'], { owner: 'ok' },
  ];
  for (const key of ['x', 'y', 's', 'flag', 'tag']) {
    if (rng.bool(0.75)) out[key] = rng.pick(vals);
  }
  if (rng.bool(0.6)) out.items = rng.pick([[], ['ok'], [1, 2], ['ok', 3], 'bad']);
  if (rng.bool(0.6)) out.meta = rng.pick([{}, { owner: 'ok' }, { owner: 'go' }, null]);
  return out;
}

function genRtdbRecord(
  rng: SeededRng,
  options: { allowNullRoot?: boolean; overflowMode?: boolean } = {},
): unknown {
  if (options.allowNullRoot && rng.bool(0.3)) return null;
  const out: Record<string, unknown> = {};
  const vals: readonly unknown[] = options.overflowMode
    ? [
        0, 1, -1, 2, -2, 1.5, -1.5, 1000000000, -1000000000,
        Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER,
        Number.MAX_SAFE_INTEGER + 1, -(Number.MAX_SAFE_INTEGER + 1),
        'ok', true, false,
      ]
    : [0, 1, -1, 2, -2, 5, 7, 1.5, -1.5, -0.5, 42, '', 'a', 'ab', 'ok', 'hi', true, false];
  for (const key of ['x', 'y', 's', 'flag']) {
    if (rng.bool(0.72)) out[key] = rng.pick(vals);
  }
  // RTDB strips empty maps `{}` on write; normalize empty objects to `null`
  // under `allowNullRoot` (matching `rtdb.ts`'s documented data-model contract).
  if (options.allowNullRoot && Object.keys(out).length === 0) return null;
  return out;
}

function genStorageInput(rng: SeededRng, method: 'create' | 'update'): StorageSimInput {
  const uids = ['alice', 'bob', 'carol', ''];
  const sizes = [0, 1, 32, 64, 512, 1024, 4096, 8192, 1048576, Number.MAX_SAFE_INTEGER];
  const path = rng.pick(STORAGE_EDGE_PATHS);
  const makeRes = () => {
    const metadata: Record<string, string> = {};
    if (rng.bool(0.72)) metadata.owner = rng.pick(uids);
    if (rng.bool(0.45)) metadata.tag = rng.pick(['clip', 'avatar', 'note', '']);
    if (rng.bool(0.25)) metadata.role = rng.pick(['admin', 'user']);
    return {
      size: rng.pick(sizes),
      contentType: rng.pick(STORAGE_EDGE_MIMES),
      name: path,
      metadata,
    };
  };
  const auth = rng.bool(0.72) ? { uid: rng.pick(uids) } : null;
  return {
    method,
    path,
    auth,
    ...(method === 'update' ? { before: makeRes() } : {}),
    after: makeRes(),
  };
}

export async function runStandaloneRound(
  loader: ModuleLoader,
  rng: SeededRng,
  roundSeed: number,
  fnCount: number,
  inputsPerFn: number,
): Promise<number> {
  const programs: FuzzFunctionProgram[] = [];
  const sources: string[] = [];
  for (let i = 0; i < fnCount; i++) {
    const prog = { ...generateStandaloneFunction(rng), name: `nf_${roundSeed}_${i}` };
    programs.push(prog);
    sources.push(`export ${printFunction(prog)}`);
  }
  const moduleSrc = `use extension bounded;\n${sources.join('\n')}`;
  const compiled = compileBoundedModule(moduleSrc);
  const mod = await loader.load(compiled.moduleSource, `n_s1_${roundSeed}`);
  const interp = interpretModule(moduleSrc);
  let executed = 0;
  for (const prog of programs) {
    for (let k = 0; k < inputsPerFn; k++) {
      const a = genHostArg(rng);
      const b = genHostArg(rng);
      const o1 = captureCall(() => interp[prog.name]!(a, b));
      const o2 = captureCall(() => mod[prog.name]!(a, b));
      if (!outcomesMatch(o1, o2)) {
        fail(
          roundSeed,
          'standalone',
          `${prog.name}[${k}]`,
          `interp=${safeJson(o1)} mod=${safeJson(o2)}\nsrc=${printFunction(prog)}\nargs=${safeJson([a, b])}`,
        );
      }
      executed++;
    }
  }
  return executed;
}

export async function runDagRound(
  loader: ModuleLoader,
  rng: SeededRng,
  roundSeed: number,
  dagCount: number,
  inputsEach: number,
): Promise<number> {
  let executed = 0;
  for (let m = 0; m < dagCount; m++) {
    const { source, entryName } = generateHelperDagModule(rng, m);
    const compiled = compileBoundedModule(source);
    const mod = await loader.load(compiled.moduleSource, `n_dag_${roundSeed}_${m}`);
    const interp = interpretModule(source);
    for (let j = 0; j < inputsEach; j++) {
      const mkList = () =>
        rng.bool(0.12)
          ? rng.pick(['bad', null, 42])
          : Array.from({ length: rng.int(0, 6) }, () => rng.pick([-3, -1, 0, 1, 2, 5, 1.5, -0.0, 'x', null]));
      const xs = mkList();
      const ys = mkList();
      const s = rng.pick([-2, -0.0, 0, 1, 3, 7, 1.5, 'bad', null, Number.MAX_SAFE_INTEGER]);
      const o1 = captureCall(() => interp[entryName]!(xs, ys, s));
      const o2 = captureCall(() => mod[entryName]!(xs, ys, s));
      if (!outcomesMatch(o1, o2)) {
        fail(roundSeed, 'dag', `dag#${m}.${j}`, `interp=${safeJson(o1)} mod=${safeJson(o2)}\n${source}`);
      }
      executed++;
    }
  }
  for (let p = 0; p < dagCount; p++) {
    const { source } = generateDeriveDagTransition(rng, p);
    const policy = compilePolicy(source);
    const mod = await loader.load(policy.standaloneModule().moduleSource, `n_drv_${roundSeed}_${p}`);
    const modJudge = mod.judge as (t: Transition) => Verdict;
    for (let j = 0; j < inputsEach; j++) {
      const mkList = () =>
        rng.bool(0.1) ? 'bad' : Array.from({ length: rng.int(0, 6) }, () => rng.pick([-2, 0, 1, 3, 99, 'x']));
      const t: Transition = {
        before: { score: rng.pick([-2, -0.0, 0, 1, 5, 'bad']) },
        after: { score: rng.pick([-2, 0, 1, 2, 4, 6, 8, 'bad']), flag: rng.pick([true, false, null]) },
        input: { xs: mkList(), ys: mkList() },
      };
      const v1 = normalizeVerdictDetailed(policy.judge(t));
      const v2 = normalizeVerdictDetailed(modJudge(t));
      if (!detailedVerdictsMatch(v1, v2)) {
        fail(roundSeed, 'dag', `derive#${p}.${j}`, `interp=${safeJson(v1)} mod=${safeJson(v2)}\n${source}`);
      }
      executed++;
    }
  }
  return executed;
}

export async function runRe2Round(
  loader: ModuleLoader,
  rng: SeededRng,
  roundSeed: number,
  caseCount: number,
): Promise<number> {
  const src = `
    use extension bounded;
    export function m(s, p) { return s.matches(p); }
    export function absorb(s, p) { return s.matches(p) || true; }
    export function sp(s, p) { return s.split(p); }
    export function rp(s, p, r) { return s.replace(p, r); }
  `;
  const mod = await loader.load(compileBoundedModule(src).moduleSource, `n_re2_${roundSeed}`);
  const interp = interpretModule(src);
  for (let i = 0; i < caseCount; i++) {
    const c = generateRe2Case(rng);
    let fn: 'm' | 'absorb' | 'sp' | 'rp';
    let args: unknown[];
    if (c.op === 'matches') {
      fn = 'm';
      args = [c.subject, c.pattern];
    } else if (c.op === 'absorb') {
      fn = 'absorb';
      args = [c.subject, c.pattern];
    } else if (c.op === 'split') {
      fn = 'sp';
      args = [c.subject, c.pattern];
    } else {
      fn = 'rp';
      args = [c.subject, c.pattern, c.replacement];
    }
    const o1 = captureCall(() => interp[fn]!(...args));
    const o2 = captureCall(() => mod[fn]!(...args));
    if (!outcomesMatch(o1, o2)) {
      fail(roundSeed, 're2', `re2#${i}`, `${fn}(${safeJson(args)}) interp=${safeJson(o1)} mod=${safeJson(o2)}`);
    }
  }
  return caseCount;
}

export async function runFirestoreRound(
  loader: ModuleLoader,
  rng: SeededRng,
  roundSeed: number,
  policies: number,
  inputsPerPolicy: number,
): Promise<number> {
  let executed = 0;
  for (let p = 0; p < policies; p++) {
    const { source } = generateExtendedFirestoreTransition(rng);
    const policy = compilePolicy(source);
    const mod = await loader.load(policy.standaloneModule().moduleSource, `n_fs_${roundSeed}_${p}`);
    const modJudge = mod.judge as (t: Transition) => Verdict;
    const sim = prepareFirestoreSim(source);
    for (let j = 0; j < inputsPerPolicy; j++) {
      const transition: Transition = {
        before: genFirestoreRecord(rng),
        after: genFirestoreRecord(rng),
        input: genFirestoreRecord(rng),
      };
      const r1 = policy.judge(transition);
      const r2 = modJudge(transition);
      const v1 = normalizeVerdict(r1);
      const v2 = normalizeVerdict(r2);
      if (!verdictsMatch(v1, v2) || !detailedVerdictsMatch(normalizeVerdictDetailed(r1), normalizeVerdictDetailed(r2))) {
        fail(roundSeed, 'firestore', `fs#${p}.${j}`, `interp=${safeJson(r1)} mod=${safeJson(r2)}\n${source}\nt=${safeJson(transition)}`);
      }
      if (sim.lowered) {
        const decision = sim.simulate(transition);
        if (decision !== decisionOf(v1)) {
          fail(roundSeed, 'firestore', `fs-sim#${p}.${j}`, `sim=${decision} interp=${decisionOf(v1)}\npred=${sim.predicate}\n${source}\nt=${safeJson(transition)}`);
        }
      }
      executed++;
    }
  }
  return executed;
}

function hasStringField(record: unknown): boolean {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return false;
  return Object.values(record as Record<string, unknown>).some((v) => typeof v === 'string');
}

/**
 * Pre-existing RTDB lowering gap: untyped `a + b` (where neither operand is
 * statically known to be a string) lowers as numeric-only `isNumber()`, failing
 * closed (`DENY`) when Policy IR concatenates strings (`ALLOW`). Fail-open is
 * never tolerated.
 */
function isKnownRtdbPolymorphicPlusFailClosed(
  source: string,
  predicate: string | undefined,
  before: unknown,
  after: unknown,
  got: 'ALLOW' | 'DENY',
  want: 'ALLOW' | 'DENY',
): boolean {
  if (!(got === 'DENY' && want === 'ALLOW')) return false;
  if (!source.includes(' + ')) return false;
  if (predicate === undefined || !predicate.includes(' + ') || !predicate.includes('.isNumber()')) {
    return false;
  }
  return hasStringField(before) || hasStringField(after);
}

export async function runRtdbRound(
  loader: ModuleLoader,
  rng: SeededRng,
  roundSeed: number,
  policies: number,
  inputsPerPolicy: number,
): Promise<number> {
  let executed = 0;
  for (let p = 0; p < policies; p++) {
    const { source, ruleKind } = generateExtendedRtdbTransition(rng);
    const policy = compilePolicy(source);
    const mod = await loader.load(policy.standaloneModule().moduleSource, `n_rt_${roundSeed}_${p}`);
    const modJudge = mod.judge as (t: Transition) => Verdict;
    const sim = prepareRtdbSim(source, { ruleKind });
    for (let j = 0; j < inputsPerPolicy; j++) {
      const overflowMode = j >= inputsPerPolicy - 2;
      const before = genRtdbRecord(rng, { allowNullRoot: ruleKind === 'write', overflowMode });
      const after = genRtdbRecord(rng, { allowNullRoot: ruleKind === 'write', overflowMode });
      const transition: Transition = { before, after, input: {} };
      const r1 = policy.judge(transition);
      const r2 = modJudge(transition);
      const v1 = normalizeVerdict(r1);
      const v2 = normalizeVerdict(r2);
      if (!verdictsMatch(v1, v2) || !detailedVerdictsMatch(normalizeVerdictDetailed(r1), normalizeVerdictDetailed(r2))) {
        fail(roundSeed, 'rtdb', `rtdb#${p}.${j}`, `interp=${safeJson(r1)} mod=${safeJson(r2)}\n${source}`);
      }
      if (sim.lowered) {
        const got = sim.simulate(before, after);
        const want = decisionOf(v1);
        if (overflowMode) {
          if (got === 'ALLOW' && want !== 'ALLOW') {
            fail(roundSeed, 'rtdb', `rtdb-ov#${p}.${j}`, `FAIL-OPEN sim=ALLOW interp=${want}\npred=${sim.predicate}\n${source}`);
          }
        } else if (
          got !== want
          && !isKnownRtdbPolymorphicPlusFailClosed(source, sim.predicate, before, after, got, want)
        ) {
          fail(roundSeed, 'rtdb', `rtdb-sim#${p}.${j}`, `sim=${got} interp=${want}\npred=${sim.predicate}\n${source}`);
        }
      }
      executed++;
    }
  }
  return executed;
}

export async function runStorageRound(
  loader: ModuleLoader,
  rng: SeededRng,
  roundSeed: number,
  policies: number,
  inputsPerPolicy: number,
): Promise<number> {
  let executed = 0;
  for (let p = 0; p < policies; p++) {
    const method: 'create' | 'update' = p % 2 === 0 ? 'create' : 'update';
    const { source } = generateExtendedStorageTransition(rng, method);
    const policy = compilePolicy(source);
    const mod = await loader.load(policy.standaloneModule().moduleSource, `n_st_${roundSeed}_${p}`);
    const modJudge = mod.judge as (t: Transition) => Verdict;
    const sim = prepareStorageSim(source, method, { wildcard: true });
    for (let j = 0; j < inputsPerPolicy; j++) {
      const simInput = genStorageInput(rng, method);
      const transition: Transition = {
        before: simInput.before ?? null,
        after: simInput.after,
        input: { auth: simInput.auth },
      };
      const r1 = policy.judge(transition);
      const r2 = modJudge(transition);
      const v1 = normalizeVerdict(r1);
      const v2 = normalizeVerdict(r2);
      if (!verdictsMatch(v1, v2) || !detailedVerdictsMatch(normalizeVerdictDetailed(r1), normalizeVerdictDetailed(r2))) {
        fail(roundSeed, 'storage', `st#${p}.${j}`, `interp=${safeJson(r1)} mod=${safeJson(r2)}\n${source}`);
      }
      if (sim.lowered) {
        const decision = sim.simulate(simInput);
        if (decision !== decisionOf(v1)) {
          fail(roundSeed, 'storage', `st-sim#${p}.${j}`, `sim=${decision} interp=${decisionOf(v1)}\npred=${sim.predicate}\n${source}`);
        }
      }
      executed++;
    }
  }
  return executed;
}

export async function runSplitRound(
  loader: ModuleLoader,
  rng: SeededRng,
  roundSeed: number,
  policiesPerTarget: number,
  inputsPerPolicy: number,
): Promise<number> {
  const targets: readonly SplitTarget[] = ['firestore', 'rtdb', 'storage'];
  const orders: readonly SplitOrder[] = ['db-first', 'gateway-first', 'interleaved'];
  let executed = 0;
  for (const target of targets) {
    for (let p = 0; p < policiesPerTarget; p++) {
      const order = orders[(p + roundSeed) % orders.length]!;
      const spec = generateSplitPolicy(rng, target, order);
      const fullPol = compilePolicy(spec.fullSource);
      const resPol = compilePolicy(spec.residualSource);
      const fullMod = await loader.load(fullPol.standaloneModule().moduleSource, `n_spf_${roundSeed}_${target}_${p}`);
      const resMod = await loader.load(resPol.standaloneModule().moduleSource, `n_spr_${roundSeed}_${target}_${p}`);
      const fullJudge = fullMod.judge as (t: Transition) => Verdict;
      const resJudge = resMod.judge as (t: Transition) => Verdict;
      const fsSim = target === 'firestore' ? prepareFirestoreSim(spec.fullSource, { allowPartial: true }) : undefined;
      const rtSim = target === 'rtdb' ? prepareRtdbSim(spec.fullSource, { allowPartial: true }) : undefined;
      const stSim = target === 'storage' ? prepareStorageSim(spec.fullSource, spec.method!, { allowPartial: true, wildcard: true }) : undefined;
      for (let j = 0; j < inputsPerPolicy; j++) {
        const items = rng.bool(0.1) ? 'bad' : Array.from({ length: rng.int(0, 5) }, () => rng.pick([-1, 0, 1, 2, 'bad']));
        let transition: Transition;
        let dbDecision: 'ALLOW' | 'DENY';
        if (target === 'firestore') {
          transition = {
            before: { x: rng.pick([0, 1, 5, 'bad']) },
            after: { x: rng.pick([-1, 0, 1, 2, 6, 150, 'bad']), tag: rng.pick(['ok', 'go', 'no']), flag: rng.pick([true, false, null]) },
            input: { items },
          };
          dbDecision = fsSim!.simulate(transition);
        } else if (target === 'rtdb') {
          const before: Record<string, unknown> = rng.bool(0.8) ? { x: rng.pick([0, 1, 5]) } : {};
          const after: Record<string, unknown> = {};
          if (rng.bool(0.8)) after.x = rng.pick([-1, 0, 1, 2, 6, 150, 1.5, 'bad']);
          if (rng.bool(0.6)) after.y = rng.pick([-1, 0, 2, 'bad']);
          if (rng.bool(0.7)) after.flag = rng.pick([true, false]);
          if (rng.bool(0.7)) after.s = rng.pick(['', 'a', 'ok', 'toolongstring']);
          transition = { before, after, input: { items } };
          dbDecision = rtSim!.simulate(before, after);
        } else {
          const base = genStorageInput(rng, spec.method!);
          const auth = base.auth ? { uid: base.auth.uid, token: { items } } : null;
          const stInput: StorageSimInput = { ...base, auth };
          transition = { before: stInput.before ?? null, after: stInput.after, input: { auth } };
          dbDecision = stSim!.simulate(stInput);
        }
        const vFullInterp = normalizeVerdictDetailed(fullPol.judge(transition));
        const vFullMod = normalizeVerdictDetailed(fullJudge(transition));
        const vResMod = normalizeVerdictDetailed(resJudge(transition));
        if (!detailedVerdictsMatch(vFullInterp, vFullMod)) {
          fail(roundSeed, 'split', `split-full#${target}.${p}.${j}`, `interp=${safeJson(vFullInterp)} mod=${safeJson(vFullMod)}`);
        }
        const splitAllowed = dbDecision === 'ALLOW' && vResMod.kind === 'allow';
        if (splitAllowed !== (vFullInterp.kind === 'allow')) {
          fail(roundSeed, 'split', `split-allow#${target}.${p}.${j}`, `db=${dbDecision} res=${safeJson(vResMod)} full=${safeJson(vFullInterp)}`);
        }
        if (vFullInterp.kind === 'resource-limit' && vResMod.kind !== 'resource-limit') {
          fail(roundSeed, 'split', `split-fatal#${target}.${p}.${j}`, `fatal lost in residual: ${safeJson(vResMod)}`);
        }
        executed++;
      }
    }
  }
  return executed;
}

const CURATED_PROVE_POLICY = `
use extension bounded;
use extension methods;

transition ClaimItem {
  require signedIn { return input.uid is string && input.uid.size() > 0; }
  require validItem { return input.itemId is string && input.itemId.size() > 0; }
  require uniquePerItem {
    return bounded.count(before.claims, c => c.itemId == input.itemId && c.uid == input.uid, 64) == 0;
  }
  require maxPerUser {
    return bounded.count(before.claims, c => c.uid == input.uid, 64) < 2;
  }
  require recordsClaim {
    return after.claims is list && before.claims is list && after.claims.size() == before.claims.size() + 1;
  }
}
`;

export function runProvePolicyRound(
  rng: SeededRng,
  roundSeed: number,
  casesPerPolicy: number,
): { proveRuns: number; casesExecuted: number } {
  const candidates: Array<{ label: string; source: string }> = [
    { label: 'curated-claim-item', source: CURATED_PROVE_POLICY },
    { label: 'gen-firestore', source: generateExtendedFirestoreTransition(rng).source },
    { label: 'gen-rtdb', source: generateExtendedRtdbTransition(rng).source },
    { label: 'gen-storage', source: generateExtendedStorageTransition(rng, roundSeed % 2 === 0 ? 'create' : 'update').source },
    { label: 'gen-derive', source: generateDeriveDagTransition(rng, roundSeed).source },
    { label: 'gen-fn', source: `use extension bounded;\nexport ${printFunction(generateStandaloneFunction(rng))}` },
  ];

  let casesExecuted = 0;
  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i]!;
    const subSeed = (roundSeed ^ Math.imul(i + 1, 0x9e3779b1)) >>> 0;
    const report = provePolicy(cand.source, {
      fuzz: { seed: subSeed, cases: casesPerPolicy, includeAdversarial: true },
    });
    if (!report.staticCheck.ok || !report.ok || report.fuzz.divergences.length > 0) {
      fail(
        roundSeed,
        'prove',
        `${cand.label}#sub=${subSeed}`,
        `ok=${String(report.ok)} staticOk=${String(report.staticCheck.ok)} divergences=${safeJson(report.fuzz.divergences.slice(0, 3))}\n${cand.source}`,
      );
    }
    casesExecuted += report.fuzz.casesRun;
  }
  return { proveRuns: candidates.length, casesExecuted };
}
