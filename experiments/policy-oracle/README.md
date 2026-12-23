# Replaying the policy oracle

This directory holds 65 discovered claims (22 `arcade`, 22 `ai-jrpg`, 9 `satisfy`, 6 `real-world`, 3 `pyric`, 2 `policy-targets` and 1 `games`) plus the 2 frozen `arcade/tictactoe` archive claims, alongside the self-recorded [game regression replays](regressions/games/README.md). The [pilot results](PILOT.md) list the observed decisions, pending captures and merge-order verification for the initial pilot and follow-on waves. Historical compiler trials and the original vendored runtime tarballs are kept out of `main` (preserved on tag `archive/rules-extension-35fbd7ce9`; see [EVIDENCE.md](../EVIDENCE.md) for private capture policy); only the 13 pinned fixture files referenced directly by `suites/arcade/chess/` (11 files) and `suites/satisfy/floor-is-lava/` (2 files) remain under `trials/` so their recipe and observation digests stay intact.

Run these commands from the repository root after building `@pyric/rules` (`bun run --cwd packages/rules build`). The default command inventories claims and verifies their input hashes and evidence. The complete replay needs Python 3, Bun, Node 22+ and `flock`. It links the built workspace `@pyric/rules` package and runs without Firebase credentials.

```sh
python3 -B experiments/policy-oracle/core/oracle.py
python3 -B experiments/policy-oracle/core/oracle.py --all --check-recorded
python3 -B experiments/policy-oracle/core/test_oracle.py
```

Score a separate packed rules engine with `--candidate-package RULES.tgz`. [Candidate scoring and report fields](CANDIDATES.md)

The JSON report groups the registered obligations and probes by claim. Each probe names its cases. The stock and generated tic-tac-toe claim IDs are reserved for the frozen archive. An eligible receipt makes a probe `evidenced`; replaying the candidate against all its observed answers can make it `conforms`. A probe awaiting a receipt stays `pending`, even if a local evaluator allows one proposal and refuses another. Incompatible receipts for the same probe yield `disputed` and retain both answers. A mismatch under replay yields `diverged`. A dispute, candidate mismatch, malformed input, or a required evidenced probe whose mutation survives every case makes the command exit unsuccessfully. New observations with the same answers do not increase the number of claims.

`--all` also links the built workspace `@pyric/rules` package through the [offline Arcade replay](arcade/README.md) and checks its two claims, 21 decisions and mutation results. `--replay` uses a runtime already linked by the archive. Pass `--check-recorded` with `--all` or `--replay` to also verify replay output and mutation detection against committed, verifier-checked receipts awaiting `--trusted-captures` without changing their `pending` status. The archived replay takes an exclusive lock while linking and scoring. The integrated runner holds the same lock in shared mode while its probe programs use that runtime. Local commands default to a 300-second timeout. Set `ORACLE_REPLAY_TIMEOUT_SECONDS` if a known workload needs more time. Timeouts are infrastructure failures.

## Adding a probe

Give the author a single directory in `suites/<family>/<subject>/claims/<claim>/v1/`. Use lowercase hyphenated IDs and add a separate file for each obligation. The following files form one claim.

| File | Contents |
|---|---|
| `claim.json` | A description and an eligible authority, currently `native-model`, `firestore-sdk`, `rtdb-production` or `storage-production`. Cloud claims also declare a `witness` contract. |
| `obligations/<id>.json` | A required local probe version, for example `{"probe":"at-cap/v1"}`. |
| `probes/<id>/v1/recipe.json` | The upstream repo, full revision and path under `source`, unique case names under `cases`, and the local replay filename under `replay`. The `pins` object maps the runner, its inputs and dependencies to SHA-256 digests. Use `@oracle/` paths for dependencies shared under this directory. |
| `probes/<id>/v1/observations/<run>.json` | An eligible `authority`, an `inputDigest`, and one observed result under `results` for every case. `evidence` gives the relative raw record path, its SHA-256 and one JSON Pointer per case under `pointers`. |
| Probe files | The raw observation or fixture, any adapter, and a replay program. The program runs with Bun in the probe directory and receives the oracle directory as `ORACLE_ROOT`. Its single JSON output has `candidate` and `mutant` maps keyed by exactly the declared case names. |

Imported cloud verdicts use `witness: imported-production-verdict`. The receipt carries the source Git blob ID, and each normalized answer selects a production verdict from the upstream record. The Firestore import reads the deployed database decisions under `diagnostics.productionDatabase`. The RTDB import reads its recorded operations under `behavior`. A new import remains pending until `--upstream-pyric /path/to/reviewed/pyric` resolves the declared revision and path to the exact Git blob. A released observation can then replay without the upstream checkout. The Firestore batch and RTDB receipts cover verdicts without full post-write state. The Storage import checks for a recorded bucket and real stored objects.

Arcade game writes use `witness: authenticated-write-readback`, with the pinned shared verifier identified by `recipe.verifyEvidence`. The oracle executes that offline verifier before admitting a receipt. It requires the complete authenticated operation and the corresponding before/after server reads. After that check, the claim stays pending until the operator supplies the trusted capture controller's independently retained bytes with `--trusted-captures /path/to/controller/archive`. The controller archives the original JSON under `<sha256>.json` outside the candidate worktree. The operator must verify its provenance before admitting it. The oracle compares bytes and lists otherwise complete submissions under `awaitingControllerReceipt`. This also keeps realistic test doubles out of live coverage.

Compute `inputDigest` by hashing the original bytes of `claim.json`, one zero byte, and the original bytes of `recipe.json`, in that order. Every pinned file is verified separately; the three historical `@oracle/arcade/vendor/*.tgz` pins from `arcade/v1/manifest.json` are checked against their recorded SHA-256 digests (and on disk if restored) so frozen `recipe.json` bytes and raw receipt `recipeSha256` fields remain unchanged without storing tarballs in Git. Record the native or hosted answer before implementing the candidate. Review the original source, authority, case bindings and all files the runner reads. In particular, a self-asserted authority string and a checksum do not authenticate a Firebase capture. The runnable probe programs are trusted, reviewed code and should execute offline without credentials. Use a separately supervised capture for new live evidence.

## Freezing a reviewed release

```sh
python3 experiments/policy-oracle/core/oracle.py --upstream-pyric . --snapshot > /tmp/reviewed-oracle.json
python3 experiments/policy-oracle/core/oracle.py --all --baseline /tmp/reviewed-oracle.json
```

The regular commands check the released inventories under [baselines](baselines/) automatically, including the initial pilot. A later release can add a snapshot without rewriting its predecessors. Take any replacement snapshot from a reviewed tree. A baseline pins every claim, obligation, recipe and observation in that release. A comparison allows additions and fails if an existing record changes or disappears. CI can supply a baseline from a protected revision. Keep snapshots for named releases, so routine probe authors never edit a shared manifest. The separate frozen Arcade archive keeps its own release hashes.
