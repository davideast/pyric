---
name: rules-extension
description: >-
  Author, compile, lower, prove, and enforce unified Firebase Security Rules
  policies with the opt-in `@pyric/rules/experimental/policy` extension across
  Firestore, Cloud Storage, Realtime Database, standalone zero-dependency ES
  modules, and HTTP host boundaries. Use when writing `.policy` transition,
  function, or bounded module files, emitting shared-runtime JS bundles,
  lowering predicates into `firestore.rules`, `storage.rules`, or
  `database.rules.json`, wrapping Fetch or Cloud Functions handlers with
  `createPolicyGuard`, or proving cross-engine parity with `provePolicy` and
  `verifySplitEnforcement`. Don't use for ordinary hand-written Firebase rules
  audits (`firestore-rules-audit`, `rtdb-security-rules`) or live-project
  observation (`pyric-live`).
---

# Using `@pyric/rules/experimental/policy`

Author one Rules-v2-based `.policy` source and run the same semantics in database Security Rules, standalone zero-dependency ES modules, and HTTP host gateways. Standard `firestoreRules`, `storageRules`, and `rtdbRules` loaders never import this grammar.

## Install and import boundary

Install `@pyric/rules` `0.1.1` or newer (currently published on the `exp` dist-tag):

```sh
npm install @pyric/rules@exp
```

Import from `@pyric/rules/experimental/policy` directly. Keep three boundary facts in mind:

- `pyric/rules` does **not** re-export `./experimental/policy`; always import `@pyric/rules/experimental/policy`.
- There is no `pyric policy` CLI subcommand yet; drive compilation and proofs from TypeScript/JS scripts.
- The subpath has zero Node-only imports (WinterCG Web APIs only), so it runs in Node 22+, Bun, browsers, and edge workers.

## Pick the right program kind

`parsePolicyIR` and `checkPolicyIR` support three program kinds (auto-detected by `detectPolicyKind(source)`). Source caps count *significant* characters (skipping `//` and `/* ... */` comments outside strings and collapsing whitespace); raw character ceilings are `4x` the significant cap.

| Kind | Entry shape | Sig. char cap | Allowed `use extension` | Max `bounded.*` limit | `expressionLimit` default (max) | Compiler entry |
| --- | --- | ---: | --- | ---: | ---: | --- |
| `transition` | `function* transition name { derive? require+ }` | `32,768` | `bounded`, `derive`, `methods` | `400` | `8,192` (`32,768`) | `compilePolicy` |
| `function` | Single `export? function name(...) { ... }` | `16,384` | `bounded`, `loops` | `400` | `8,192` (`32,768`) | `compileFunction` |
| `module` | One or more `export? function` (>=1 `export`) | `131,072` | `bounded` (required), `loops` | `4,096` | `1,000,000` (`1,000,000`) | `compileBoundedModule` |

In a `function` program that uses `for...of`, declare **only** `use extension loops;` — combining it with `use extension bounded;` is rejected by `checkPolicyIR`.

## Dialect rules and builtins

Declare extensions at the top of the file (`use extension bounded;`, `use extension derive;`, `use extension loops;`, `use extension methods;`).

### Syntax constraints that trip authors up

- **Arrow syntax is asymmetric:** 1-arg ops (`bounded.map`, `bounded.flatMap`, `bounded.select`, `bounded.any`, `bounded.all`, `bounded.count`) require an **unparenthesized** identifier (`item => expr` or a block `item => { let x = ...; return expr; }`, not `(item) => expr`). `bounded.fold` requires parenthesized `(acc, item) => expr` or a block `(acc, item) => { let x = ...; return expr; }`. Map-literal bodies such as `item => {'a': item}` and `item => {}` stay maps. `bounded.append(list, suffix, limit)` takes three arguments; `bounded.concat(lists, limit)` takes a list of lists and an output-length limit, joining them one level deep.
- **Literal bounds only:** the trailing `limit` on every `bounded.*` op and on `bounded(input, limit)` in `for...of` must be a decimal integer literal, never a function parameter or variable.
- **Strict DAG call graph:** helper functions cannot recurse or call each other cyclically.
- **`derive` block shape:** requires `use extension derive;`, may read only `before` and `input`, and must return a map literal (`{'key': expr}`).
- **`for...of` loops:** require `use extension loops;` and iterate over either a list literal (`<= 400` items) or `bounded(listExpr, limit)` (`1..400`). The body must be either one or more `if (cond) return expr;` guard returns, or a single `acc = expr;` updating a declared `let` binding. (Firestore lowering of an accumulator loop only supports `limit <= 2` on a single list parameter where each step observes the prior accumulator.)
- **No imports, top-level `const`, record spread, `if/else` statements, `??`, or `?.`:**
  - Duplicate tiny cross-file helpers per `.policy` file and expose constant tables via zero-arg functions.
  - In standalone `module` policies, replace `{ ...state, x: nextX }` with `with(state, { 'x': nextX })` (updates existing own fields in source key order; refuses unknown and forbidden keys). In `transition` and `function` policies, list every field explicitly.
  - Replace `if/else` blocks outside `for...of` with ternary chains or small helper functions.
  - Guard optional map keys explicitly (`'k' in obj && obj['k'] != null ? obj['k'] : fallback` or `obj.get('k', fallback)`), because reading a missing own key fails evaluation.
- **Rules `int64` range everywhere:** integer literals are range-checked even inside unreachable branches.

### Builtins and standalone-only helpers

- **Conversions:** `int(x)`, `float(x)`, `string(x)`.
- **Rules namespaces:** `math.{abs, ceil, floor, round, sqrt, pow, isNaN}`, `timestamp.{date, value}`, `duration.{value, time, abs}`.
- **Standalone-only math:** `math.sin(x)`, `math.cos(x)`, `math.log1p(x)` work in standalone modules and interpreter evaluation, but are refused when lowering to Firestore, Storage, or RTDB (to keep database evaluators conformant). `math.min`, `math.max`, `math.clamp`, and `Infinity` do not exist — write small `min2`/`max2`/`clampNum` helpers.
- **Standalone `module` helpers (never shadow these names):** `size(1)`, `replaceAt(3)`, `range(1)`, `locate(2)`, `sorted(1)`, `chain(2)`, `omit(2)`, `with(2)`, `fail(1)`, `abs(1)`, `sign(1)`, `kind(1)`. **`range(n)` is hard-capped at `0..256`** (`ResourceLimitError` above `256`), even though `bounded.*` allows up to `4,096` in modules. Standalone modules also provide `when(test, x)` (short-circuiting shorthand for `test ? [x] : []`); unlike the reserved helpers above, a module-level `function when(...)` shadows the builtin so existing modules keep compiling.
- **Reserved `module` export names:** `default`, `await`, `yield`, `eval`, `arguments`.

## Numeric and runtime pitfalls

- **Integer `/` truncation and `AMBIGUOUS_DIVISION`:** host JS integers ingest as `int` (`BigInt`), and `math.round(x)` returns `int` (`BigInt`). Dividing `int / int` truncates toward zero -- ideal for integer cents and basis points (`(amount * bps) / 10000`), but wrong for floating-point ratios or physics (`vx / 556` truncates). `checkPolicyIR` emits a non-breaking `AMBIGUOUS_DIVISION` warning (also surfaced on `compileBoundedModule().warnings`, `provePolicy().staticCheck.warnings`, and `pyric policy` output; `ok` stays `true`) whenever neither `/` operand is a statically known `float` or an `int()` call. In `module` policies, wrap an operand in `float()` (or use a `.0` literal) for IEEE-754 division or `int()` to mark integer division; in `transition` and `function` policies (`float()` and `int()` are outside their pure expression subset), use a float literal such as `+ 0.0` for decimal division.
- **`math.floor()` vs indexing and `%`:** `math.floor(x)` returns `float`, while list indexing `xs[i]` requires `int`; cast with `int(math.floor(x))` before indexing. Modulo `%` accepts both `int` and `float`: `int % int` returns `int` (and `int % 0` fails with `Divide by zero error.`), while if either operand is `float` it returns a dividend-signed `float` remainder (for example, `2.64 % 2.0` and `2.64 % 2` return `0.6400000000000001`, and `% 0` or `% 0.0` returns `NaN`). Cast with `int(math.floor(x))` when you need an `int` remainder.
- **Signed zero (`-0` vs `+0`):** unary `-0` stays `-0` under `Object.is`. When bit-exact parity matters, normalize with `v == 0 ? 0 : -v`.
- **Fail-closed resource caps and `BOUNDED_LIMIT_TOO_SMALL`:** exceeding any `bounded.*` limit, `for...of` bound, `range(256)`, list/record size (`4,096`), or `expressionLimit` fails fatally (`ResourceLimitError` or `{ ok: false, fatal: true }`) rather than silently truncating. `checkPolicyIR` emits a non-breaking `BOUNDED_LIMIT_TOO_SMALL` warning (`ok` stays `true`) when a `bounded.append` or `bounded.concat` limit is smaller than the sum of its parts' statically known upper bounds.
- **No ambient nondeterminism or forbidden keys:** pass timestamps and deterministic PRNG streams (such as a pre-computed `rolls` array) from the host. Keys named `__proto__`, `constructor`, and `prototype` are rejected.

## Compile transitions and standalone modules

### Transition policy

```ts
import { compilePolicy } from '@pyric/rules/experimental/policy';

const policy = compilePolicy(`
use extension derive;
use extension bounded;

transition submitOrder {
  derive {
    let subtotal = bounded.fold(input.items, 0, (acc, item) => acc + item.qty * item.unitCents, 12);
    let fee = (subtotal * before.feeBps) / 10000;
    return {'subtotalCents': subtotal, 'feeCents': fee, 'totalCents': subtotal + fee};
  }
  require sameTenant {
    return input.auth != null
      && input.tenant == before.tenantId
      && after.tenantId == before.tenantId;
  }
  require validItems {
    return bounded.all(
      input.items,
      item => item.qty is int && item.qty > 0 && item.unitCents is int && item.unitCents >= 0,
      12
    );
  }
  require matchingTotal {
    return after.totalCents == derived.totalCents
      && after.totalCents <= before.budgetLimitCents;
  }
}
`);

const derived = policy.derive({ before: { feeBps: 250 }, input: { items: [{ qty: 2, unitCents: 500 }] } });
const verdict = policy.judge({
  before: { tenantId: 't1', feeBps: 250, budgetLimitCents: 2000 },
  after: { tenantId: 't1', totalCents: 1025 },
  input: { auth: { uid: 'u1' }, tenant: 't1', items: [{ qty: 2, unitCents: 500 }] },
});
```

### Multiple browser/Node modules with one shared runtime

By default, every emitted standalone module embeds its own hoisted copy of the runtime, which wastes bundle bytes across files because inter-copy distances exceed gzip's 32 KiB sliding window. When compiling two or more modules, emit **one** shared tree-shakeable runtime with `emitSharedRuntime()` and pass its relative import specifier via `runtimeImport`:

```ts
import { writeFileSync } from 'node:fs';
import { compileBoundedModule, emitSharedRuntime } from '@pyric/rules/experimental/policy';

const runtime = emitSharedRuntime();
writeFileSync('generated/policy-runtime.generated.mjs', runtime.moduleSource, 'utf8');
writeFileSync('generated/policy-runtime.generated.d.mts', runtime.declarationSource, 'utf8');

const mod = compileBoundedModule(moduleSource, {
  runtimeImport: './policy-runtime.generated.mjs',
});
writeFileSync('generated/sim.generated.mjs', mod.moduleSource, 'utf8');
writeFileSync('generated/sim.generated.d.mts', mod.declarationSource, 'utf8');
```

Additional tips for generated modules:

- **Static V8 record shapes:** map literals with `20..64` static string keys compile automatically to fast-mode constructors (`_S<n>`, up to `64` unique shapes per module) instead of slow dictionary objects. Keep keys in one canonical order via shared builder helpers so V8 stays monomorphic.
- **Trim trace strings on transitions:** pass `traceMode: 'compact'` or `'none'` (default `'full'`) to `policy.standaloneModule({ runtimeImport, traceMode })` when transition failure source strings bloat bundle size.
- **Keep `.d.mts` wrapped:** `declarationSource` emits strict TypeScript stubs with wide `unknown` value types; re-export calls behind a thin domain-typed TS contract module.
- **Portable loading across Node 22+ and Bun:** write `moduleSource` to a `.mjs` file and `await import(pathToFileURL(filePath).href)`. Avoid `data:text/javascript;base64,...` dynamic imports. For isomorphic in-memory instantiation (where CSP allows dynamic code compilation), use `instantiateStandaloneModule(moduleSource)`.

## Lower to Firestore, Storage, and RTDB

| Target | Report method | Default mode | Composition / export helper | Target ceiling |
| --- | --- | --- | --- | --- |
| Firestore | `policy.firestore(bindings, mode)` | `'complete'` | `policy.firestoreModule(bindings)`, `policy.bind.firestore({ rules, slot, placements })` | `1,000` expr units |
| Storage | `policy.storage(bindings, mode)` | `'complete'` | `policy.storageModule(bindings)`, `policy.bind.storage({ rules, slot, placements })` | `1,000` expr units |
| RTDB | `policy.rtdb(bindings, mode)` | `'mixed'` | `policy.bind.rtdb({ path, bindings, mode, operation, closedSchemas }).verify(tree)` | `16,384` chars |

Single pure functions (`compileFunction(source)`) expose `.placement()`, `.firestoreModule()`, `.rtdbPredicate(bindings)`, `.rtdbNumericPredicate(bindings)`, and `.standaloneModule(options)`.

### Firestore and Cloud Storage rules composition

1. Bind `before.*` only to pre-write sources (`resource.*` or `get(...)`) and `after.*` only to post-write sources (`request.resource.*` or `getAfter(...)`); mismatched origins fail with `WRONG_SNAPSHOT_ORIGIN`. When lowering a requirement that references `derived.*`, `input.*` bindings must come from trusted sources (`request.auth.*`, boolean constants, or stored `resource.data.*`).
2. For Storage, bind `input.auth` to `'request.auth'`, path wildcards directly by variable name (for example `'input.pathUid': 'uid'`), `before` to `'resource'`, and `after` to `'request.resource'`.
3. In template rules passed to `policy.bind.firestore` or `policy.bind.storage`, declare one zero-argument root slot function returning `false`, and call it as a **direct top-level `&&` conjunct** on a single-verb `allow` rule (`create`, `update`, or `delete` for Firestore; one verb for Storage):

```rules
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function orderPolicy() { return false; }
    match /orders/{orderId} {
      allow update: if request.auth != null && orderPolicy();
    }
  }
}
```

The composer fails fast on shadowed slots, calls inside helper functions, disjunctions (`||`), negation (`!`), repeated slots, multi-verb `allow`, and overlapping `allow write` grants, because none of those guarantee the policy is required.

### Realtime Database lowering and gotchas

`RtdbBindings` accepts `'data'`, `'newData'`, `'root'`, `'now'`, `'auth'`, `'auth.uid'`, `` `auth.token.${claim}` `` (1..8 segments), `` `$${wildcard}` ``, or structured `{ snapshot: 'data' | 'newData' | 'root', parent?: boolean | number, path?: string, segments?: RtdbPathSegment[], type?: 'number' | 'string' | 'boolean' | 'any', nullable?: boolean }`. Note `parent` is `1..16` and forbidden on `'root'`.

- **Split pure and gateway `require` blocks:** lowering is all-or-nothing per `require`. Put pure `before`/`after` checks in separate `require` blocks from `bounded.*`, `derive`, or unbound `input.*` checks so the pure requirements still lower natively in `'mixed'` mode.
- **Add explicit type guards (`is number`, `is int`, `is string`):** omitting them forces dual string+number ordering expansion and inflates predicate size.
- **Place delete-blocking predicates on `.write`:** Firebase RTDB skips `.validate` on `null` (delete) writes. Pass `operation: '.write'` to `policy.bind.rtdb(...)` whenever a predicate must reject deletions.
- **Closed schemas (`keys().hasOnly`):** `policy.rtdb()` does not expose `allowClosedSchema: true`, so `after.keys().hasOnly([...])` stays gateway-only (low-level `lowerRtdbExpression` supports `allowClosedSchema: true` for single expressions). Hand-wire `"$other": { ".validate": false }` in `database.rules.json` and verify it via `bind.rtdb({ path, bindings, mode: 'mixed', closedSchemas }).verify(rulesTree)`.
- **Optional sibling snapshot bindings:** binding an absent sibling path can inject conservative `.exists()` checks that falsely deny valid writes. Keep `nullable: true` only when the host explicitly supplies `null` for an absent exact dotted binding, or leave optional sibling checks in the template/gateway.
- **Avoid ternary map fallbacks and dynamic snapshot path segments:** write `slot is string && map.get(slot, {}).get('alive', null) == true` instead of `slot is string ? map.get(slot, {}) : {}`. Dynamic snapshot-value segments cannot be expressed in `RtdbSnapshotBinding.segments` — flatten them into `input.*`.
- **Node-level `judge()` vs child-path `update()`:** RTDB validates only touched child paths on partial updates, whereas `judge()` checks every `require`. Guard partial-write requirements with an explicit `input` flag (such as `input.get('touchedField', null)`) when you need parity on sparse writes.

## Enforce at HTTP host boundaries with `createPolicyGuard`

When a transition has residual requirements (`derive`, `bounded.*`, or unbound `input.*`), lower the pure requirements to database rules in `'mixed'` mode and enforce the policy before Admin SDK writes with `createPolicyGuard(source, options)`:

```ts
import { createPolicyGuard, jsonBodyExtractor } from '@pyric/rules/experimental/policy';

const guard = createPolicyGuard(orderPolicySource, {
  firestore: {
    'before.tenantId': 'resource.data.tenantId',
    'after.tenantId': 'request.resource.data.tenantId',
    'input.auth': 'request.auth',
    'input.tenant': 'request.auth.token.tenantId',
  },
  enforcement: 'residual', // or 'full' (default) to enforce every require at the gateway
  residualTarget: 'firestore',
  attachDigestHeader: true, // sets x-policy-digest (SHA-256)
  includeTraceInResponse: false, // keep false on untrusted public endpoints
});

export const POST = guard.wrapFetch(
  jsonBodyExtractor({ maxBodyBytes: 65536 }),
  async (_req, verified) => {
    // Commit verified.transition.after (and verified.derived if present) via Admin SDK.
    return Response.json({ ok: true, derived: verified.derived, digest: verified.policyDigest });
  },
);
```

Key guard facts:

- Accepts **`transition` sources only** (refuses `module` and `function`).
- Default HTTP statuses: `denyStatus: 403`, `fatalStatus: denyStatus`, `badRequestStatus: 400`, `payloadTooLargeStatus: 413`.
- Also exposes `wrapHttpHandler` (Express / Cloud Functions `(req, res)`), `check(t)`, `assert(t)` (throws `PolicyDeniedError`), `derive({ before, input })`, `digest()`, `placement()`, `residualModule(target)`, and `verifySplit(t, target)`.
- `jsonBodyExtractor()` enforces `maxBodyBytes` (default `262,144`) while streaming, caps JSON depth (`32`) and nodes (`16,384`), and rejects forbidden prototype keys.
- `engine` defaults to `'interpreter'`. Setting `engine: 'standalone'` instantiates via dynamic code compilation (`instantiateStandaloneModule`), so under strict `'unsafe-eval'` CSP either keep `'interpreter'` or import a pre-compiled `.mjs` file.

## Prove cross-engine parity and diagnose failures

Use `provePolicy(source, options)` (or `verifySplitEnforcement(source, options)` for split-only checks) to verify static IR validity, standalone compilation, target placement/cost, scenario expectations, split enforcement, and deterministic differential fuzzing in one JSON-serializable `PolicyProofReport`:

```ts
import { provePolicy } from '@pyric/rules/experimental/policy';

const report = provePolicy(policySource, {
  firestore: {
    'before.count': 'resource.data.count',
    'after.count': 'request.resource.data.count',
  },
  rtdb: {
    before: 'data',
    after: 'newData',
  },
  verifySplit: true,
  scenarios: [
    { name: 'allow +1', transition: { before: { count: 1 }, after: { count: 2 }, input: {} }, expectOk: true },
    { name: 'deny +2', transition: { before: { count: 1 }, after: { count: 3 }, input: {} }, expectOk: false, expectRequirement: 'increment' },
  ],
  fuzz: { seed: 1337, cases: 64, includeAdversarial: true },
});

if (!report.ok || report.fuzz.divergences.length > 0) {
  throw new Error(JSON.stringify(report, null, 2));
}
```

### Proof blind spots to guard against

- **Always pair fuzzing with realistic allow and deny `scenarios`:** schema-blind fuzzing yields `divergences: []` even when most generated inputs hit `eval-error` or never satisfy nested map shapes. Inspect `report.fuzz.coverage` and assert `expectRequirement` on deny scenarios (or `expectValue` on module/function scenarios).
- **RTDB split-proof binding restriction:** `createRtdbEvaluator()` returns `undefined` when given `'auth'`, `'now'`, `'root'`, `'$wildcard'`, or pathless `{ snapshot, parent }` bindings — marking every split check `UNSUPPORTED` and setting `report.ok = false`. Pass snapshot-only bindings (`{ before: 'data', after: 'newData' }`, or `{ snapshot, parent, path }` with an explicit `path`) to `provePolicy` / `verifySplitEnforcement` / `guard.verifySplit`, then separately inspect full bindings with `policy.rtdb(fullBindings, 'mixed')` and verify the final `database.rules.json` with `rtdbRules()` from `@pyric/rules`.
- **Signed zero in `expectValue`:** `provePolicy` compares scenario `expectValue` through JSON normalization, collapsing `-0` and `+0`. Keep `Object.is` assertions in your own test suite when signed zero matters.

### Diagnose denials and unlowered requirements

- On `{ ok: false }`, inspect `verdict.trace`: `outcome` (`'false' | 'eval-error' | 'resource-limit'`), `span`, `bindings` (evaluated `let`s across `derive` and `require`), `failingSubExpression` with evaluated `operands`, `derived`, and `expressionUnitsUsed` / `expressionLimit`.
- On any placement row, inspect `row.cost` (`sourceUnits`, `targetUnits`, `targetChars`, `withinTargetBudget`, `boundedOps`) and `row.diagnostics` (`PlacementReasonCode`): `LOWERED`, `USES_BOUNDED_OP`, `USES_DERIVE`, `USES_DERIVE_COLLECTION`, `USES_HELPER_FUNCTIONS`, `USES_LOCAL_BINDINGS`, `MISSING_BINDING`, `WRONG_SNAPSHOT_ORIGIN`, `UNTRUSTED_DERIVE_INPUT`, `PROJECTION_BUDGET_EXCEEDED`, `EXPRESSION_BUDGET_EXCEEDED`, `UNSUPPORTED_EXPRESSION`, `UNVERIFIED_DERIVE_SIBLINGS`, `INVALID_BINDING_PROJECTION`, `LOOP_NOT_LOWERABLE`.

## Verification checklist

Before considering a `.policy` change complete:

1. Compile every `.policy` file offline (using `emitSharedRuntime()` when emitting multiple standalone modules) and regenerate matching `.d.mts` stubs.
2. Run `provePolicy` with fixed `seed`, realistic allow + deny scenarios covering each `require` (or each exported function in a `module`), and `verifySplit: true` using supported split bindings; require `report.ok === true` and `report.fuzz.divergences.length === 0`.
3. Validate composed `firestore.rules`, `storage.rules`, or `database.rules.json` directly through `firestoreRules()`, `storageRules()`, or `rtdbRules()` from `@pyric/rules` (including `bind.rtdb(...).verify(rulesTree)` for RTDB placements), covering full production `auth`/`now`/`root`/`$wildcard` cases and delete (`null`) cases.
4. For `module` policies with floating-point math, run golden-fixture tests checking for integer `/` truncation, `int(math.floor(...))` indices, and `Object.is` `-0` parity.
