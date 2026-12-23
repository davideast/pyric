# Self-recorded game regression replays

These three fixtures are **self-recorded regression evidence**, not oracle claims. Each `trace.json` was captured from `@pyric/rules` 0.1.1 (Node 24.16.0), so the expected states come from the policy engine itself rather than an independent reference.

They detect drift between `@pyric/rules` versions and across JavaScript engines (Node and Bun). They do **not** prove that the recorded answers are correct. For that reason, this directory sits intentionally outside `suites/`, so `core/oracle.py` never discovers or counts these recordings as `native-model` claims.

## Running the replays

Build `@pyric/rules` first (`bun run --cwd packages/rules build`), then run from the repository root in either engine:

```sh
node experiments/policy-oracle/regressions/games/replay.mjs
bun experiments/policy-oracle/regressions/games/replay.mjs
```

`replay.mjs` loads `@pyric/rules/experimental/policy` from `ORACLE_RULES_DIR` when set, otherwise from the linked `experiments/policy-oracle/arcade/runtime/node_modules/@pyric/rules` or the built workspace `packages/rules`. Each `rules.policy` exports `start(rolls)`, `step(state, input)`, and `view(state)`. The replay exercises `start` and `step` with states round-tripped through JSON between steps, verifies every 60-step checkpoint hash (plus the terminal-step checkpoint) and the full `trace.final` state, and exits non-zero on any mismatch.

## Fixtures

| Game | Steps | Checkpoints | What it exercises |
|---|---:|---:|---|
| `ducklings-rules` | 3,721 | 63 | 60-slot history replayed one second late, 5 lanes of traffic, collisions |
| `hermit-crab-rules` | 2,988 | 50 | Items changing hands between lists, action priorities, up to 5 rivals, short-lived entities |
| `six-dogs-rules` | 4,265 | 72 | Six movers with modes, target-assigning fold, line crossing tests, hand-written sine and cosine |

## Candidate mechanics for future independent models

Promoting any of these games to a `native-model` claim under `suites/` requires an independent reference model of at least one mechanic:

- **Delayed copy** (`ducklings-rules`): a follower repeats a leader's path 60 steps later.
- **Line crossing** (`six-dogs-rules`): which leashes a passing cyclist cuts.
- **Item transfer** (`hermit-crab-rules`): one item moves between two owners' lists. Whether two takers in the same step can both receive a copy is unconfirmed; if so, that would be a bug in the game policy rather than the engine.
