# Changelog

## 0.1.5

### Added

- Schema- and IR-guided fuzzing, safe deterministic scenario-seed mutation, explicit `casesRequested`/`clamped`/`timedOut` reporting, separated `deniedRequirements` and `evalErrorRequirements`, opt-in `requireAllow`/`requireOk`/`requireFullCoverage` gates, and re-exported coverage/schema types in `provePolicy` (`@pyric/rules/experimental/policy`, #3695, #3697).
- Optional built-in bounded-exhaustive BFS model checking (`options.model` -> `report.model`) in `provePolicy` with multiple `initialStates`, gated/ungated actions, state invariants, optional reference oracles, `deriveInvariants`, `requireLiveness`, `requireExhaustive`, deterministic `paritySample`, fail-closed error handling, and generic `provePolicy<TState, TAction>` inference (#3696, #3698).

## 0.1.4

### Fixed

- Matched production exact int/float equality (`==`/`!=`) and list membership (`in`, `hasAny`, `hasAll`, `hasOnly`, `removeAll`) across the Firestore/Storage simulator and compiled policy runtime, so ints and floats match only when the float represents the exact integer (including past `2^53`) while nested Lists and Maps keep identical-type equality (#3616).
- Validated Realtime Database written data directly inside `@pyric/rules` (invalid keys, `undefined`, functions, `NaN`/`±Infinity`, `.value` beside child keys, 768-byte path limit, 32-segment depth limit, and 10 MiB UTF-8 string leaf limit) before rule evaluation, returning `UNSUPPORTED` with the client SDK error message (#1262, #3619).
- Added cross-copy `Symbol.for` and `Symbol.hasInstance` branding to public error classes (`RulesCompileError`, `RulesAssertionError`, `RulesUnsupportedError`, `RtdbExpressionSyntaxError`, `PolicyDeniedError`, and `PolicyPayloadTooLargeError`) so `instanceof` remains reliable across duplicate package copies while preserving subclass checks (#3532, #3621).

## 0.1.3

### Changed

- Replaced the `ohm-js` packrat parser for Realtime Database Security Rules expressions with a single-pass recursive-descent AST parser that reuses one parsed AST across validation, linting, rule fact extraction, and evaluation, removing `ohm-js` from the standalone RTDB runtime path (#3544).
- Skipped redundant expression parsing during `defineRtdbRules().toJSON()`, added per-compilation AST caching, and supported `{ lint: false }` compilation so sandbox rules loading avoids unused lint passes while preserving all error findings (#3544).
- Matched `RtdbExpr.ohm`'s built-in ASCII whitespace rule (`U+0000..U+0020`) in the recursive-descent RTDB parser and added Ohm-vs-recursive-descent differential parity test coverage (#3544).

## 0.1.2

### Changed

- Split narrow runtime-only internal subpaths (`./internal/auth`, `./internal/wrappers`, `./internal/firestore-runtime`, `./internal/firestore-linter`, and `./internal/rtdb-runtime`) and pure runtime spec modules without `zod` so browser builds stay lean while preserving all existing public and tooling surfaces (#3518).

### Fixed

- Exempted Realtime Database `/.info/*` listener reads from Security Rules across the simulator, sandbox, and static analysis to match production (#3514).
- Allowed Firestore `array-contains-any` queries when every alternative in the filter guarantees membership required by the active rule (#3452).

## 0.1.1

### Added

- Opt-in `@pyric/rules/experimental/policy` subpath export for experimental policy compilation, lowering, and proof utilities without changing default Firestore, Storage, or RTDB rules entrypoints (#3493).
- Bound Firestore rules `{database}` captures to the active database ID for named-database evaluation (`b7ee0c065`).

### Changed

- Migrated package manifest and internal Zod schemas to `zod ^4.6.6` with explicit string key schemas on `z.record` (`be1967ac3`, `9e4cc8825`).

### Fixed

- Guarded against empty-repeat regex DoS, excessive RE2 nesting, and alternation stack overflow (`3d73f4d78`).
- Formatted Cloud Storage lookup-path floats with Java `Double.toString` parity (`74cf98534`).
- Absorbed unknown `RulesValue` method calls cleanly and rejected v1 collection-group matches (`6ed771b1e`).
- Threw `RtdbRuleRuntimeError` on non-boolean `!` operands and hardened RTDB `$` wildcard bindings (`0d1eed053`).
- Evaluated `SEC-3` lint checks under null auth and aligned Storage/module lint diagnostics (`93d7642c1`).
- Kept generated game win checks within the 1,000-expression compile budget (`a8c125091`).

## 0.1.0

First standalone release of `@pyric/rules`: in-process parsing, linting, simulation, and test assertions for Firestore, Cloud Storage, and Realtime Database Security Rules, with no emulator and no network calls (#1521). Requires Node 22 or later and bundles for browsers from its root entry, depending only on `ohm-js` and `zod` (#2594, #2600). `pyric/rules` remains a permanent re-export of `@pyric/rules` (#2594).

### Breaking changes

- Standalone package boundary (#2594, #2598): `@pyric/rules` exports the offline rules constructors (`firestoreRules`, `storageRules`, `rtdbRules`), `lint`, `assertCase`, `explainCase`, the Realtime Database constraints DSL and `rtdbStdlib`, value helpers, and coverage/diff utilities. `@pyric/rules/internal`, `/internal/node`, `/internal/rtdb`, and `/internal/storage` are unstable internal subpaths for Pyric's own packages and may change without notice. Production Rules API clients, MCP/agent tool factories, and TypeScript-backed index extraction stay in `pyric`.

### Behavior changes

- Added `storageRules(source, { bucket })` with `StorageCase`, `lint()`, `simulate(cases)`, `explain(case)`, and `assertCase` support, refusing cases whose paths or verbs (`get`, `list`, `create`, `update`, `delete`, `read`) production would interpret differently (#2599, #1342, #3258). Storage rules bind `request.auth.token` to `{}` when auth is given as `{ uid }` without a `token` map, and bind `md5Hash`, `crc32c`, `etag`, `cacheControl`, `contentDisposition`, `contentEncoding`, and `contentLanguage` when present on `resource` or `requestResource` (`requestResource.etag` accepts `null` or a string; in Pyric's Storage runtime, `etag` matches production in presence and type, `null` on uploads and a string equal to `resource.etag` on metadata updates, rather than GCS's opaque `etag` value).
- Non-Storage `service` headers in Storage rulesets compile to deny-all rather than failing to load (#2839).
- Firestore rulesets leave `{database}` unbound under literal `/databases/(default)/documents` roots and report the runtime type of a document reference as `path` (#3238).
- Wire-level refusals, root open-access lint (`SEC-1`), auth-guarded `SEC-5` / `SEC-6` owner-scope lint warnings, and Realtime Database `.validate` rule names match production (#3237, #3238). Storage lookup-path `$(v)` interpolation formats safe integers and captured plain-decimal non-integral floats (`[1e-3, 1e7)`) across bare claims and wrapped document fields while failing closed on uncaptured float forms (#1815, #3237).
- RE2 character-class escapes, case folding, `split()` regex checks, `NaN` equality, and grammar acceptance match production (#2646, #2647, #3232, #3234).
- Cases the engine cannot evaluate return `UNSUPPORTED` in `simulate` and `explain`, and `assertCase` throws `RulesUnsupportedError` rather than counting them as passed (#3231).

### Fixed

- Source-size lint and load checks enforce production's 262,144-byte ceiling and check service identity and duplicate `service` blocks before compile limits (#2594, #2646).
- Helper `let` bindings preserve lexical shadowing and trace projections, and Firestore lookup evaluation fails closed when the lookup frontier overflows (#2647).
- Standalone rules handles freeze returned data and preserve authored line numbers and ISO instant precision (#2607, #2646).
