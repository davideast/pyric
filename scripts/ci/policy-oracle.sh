#!/usr/bin/env bash
set -euo pipefail

mkdir -p test-results
set +e
python3 -B experiments/policy-oracle/core/oracle.py --all --check-recorded > test-results/policy-oracle.json
rc=$?
set -e

if [ -s test-results/policy-oracle.json ]; then
  python3 -B - << 'EOF'
import json
from collections import Counter

with open("test-results/policy-oracle.json", encoding="utf-8") as fh:
    report = json.load(fh)

counts = Counter(c["status"] for c in report["claims"].values())
archive = report.get("archive", {})
print(
    f"archive: claims={len(archive.get('claims', []))} "
    f"decisions={archive.get('decisions')} "
    f"falseAllows={archive.get('falseAllows')} "
    f"falseDenials={archive.get('falseDenials')}"
)
print(f"claims: total={len(report['claims'])} {dict(sorted(counts.items()))}")
for cid, claim in sorted(report["claims"].items()):
    for pid, probe in sorted(claim["probes"].items()):
        bad = (
            probe["status"] in ("diverged", "disputed")
            or probe.get("mutationDetected") is False
            or probe.get("recordedDisputed")
            or probe.get("recordedCandidateMisses")
            or probe.get("recordedMutationDetected") is False
        )
        if bad:
            print(f"ISSUE {cid}/{pid}: {json.dumps(probe, sort_keys=True)}")
EOF
fi

if [ "$rc" -ne 0 ]; then
  exit "$rc"
fi

python3 -B experiments/policy-oracle/core/test_oracle.py
python3 -B experiments/policy-oracle/core/test_candidate.py
node experiments/policy-oracle/arcade/runtime/guards.test.mjs
node experiments/policy-oracle/arcade/live/controller/release.test.mjs
bun test \
  experiments/policy-oracle/adapters/_shared/v1/shared.test.mjs \
  experiments/policy-oracle/adapters/arcade-sdk/v1/capture.test.mjs
node experiments/policy-oracle/regressions/games/replay.mjs
bun experiments/policy-oracle/regressions/games/replay.mjs
