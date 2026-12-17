#!/usr/bin/env bash
# The conformance gate chain from the build-and-test job, extracted so CI can
# run it concurrently with the CLI test suite (scripts/ci/run-concurrently.ts).
# Order matches the original serial steps; each gate is read-only against the
# built workspace. GITHUB_STEP_SUMMARY is absent locally, so the coverage
# report tees to /dev/null there.
#
# The coverage gate compares this commit's report with its base commit's.
# CI restores the base report from the Actions cache into
# COVERAGE_BASE_REPORT. On a miss, this script computes it from a worktree of
# the base commit (its own install, build and report) while the gates before
# the coverage gate run. If the immediate base commit itself fails to build
# (for example while landing a forward fix or revert for a broken commit on
# main), walk back up to COVERAGE_BASE_FALLBACK_DEPTH (default 5) first-parent
# commits to find the last buildable baseline so recovery PRs do not deadlock,
# while still failing closed if no buildable ancestor is found or coverage
# regresses against that baseline.
set -euo pipefail

scratch="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
base_sha="${COVERAGE_BASE_SHA:-$(git merge-base HEAD origin/main)}"
base_report="${COVERAGE_BASE_REPORT:-$scratch/coverage-report/report.json}"
head_report="${COVERAGE_HEAD_REPORT:-$scratch/coverage-head-report.json}"
fallback_depth="${COVERAGE_BASE_FALLBACK_DEPTH:-5}"
case "$fallback_depth" in
  ''|*[!0-9]*)
    echo "COVERAGE_BASE_FALLBACK_DEPTH must be a non-negative integer, got: $fallback_depth" >&2
    exit 2
    ;;
esac
base_log="$scratch/coverage-base-report.log"
resolved_sha_file="$scratch/coverage-base-resolved.sha"
fallback_steps_file="$scratch/coverage-base-fallback.steps"
# One fixed path, removed before it is added (a run that stopped early may
# have left it) and again once the base report is computed.
base_worktree="$scratch/coverage-base-worktree"

remove_base_worktree() {
  if [ -e "$base_worktree" ]; then git worktree remove --force "$base_worktree"; fi
  # Forget a registration whose directory is already gone.
  git worktree prune
}

compute_report_for_commit() {
  local target_sha="$1"
  mkdir -p "$(dirname "$base_report")"
  rm -f "$base_report.partial"
  remove_base_worktree
  git worktree add --detach "$base_worktree" "$target_sha"
  local status=0
  (
    cd "$base_worktree" \
      && PYRIC_SURFACE_CENSUS_PATH='' bun install --frozen-lockfile --filter '!@pyric/playground' \
      && PYRIC_SURFACE_CENSUS_PATH='' bash scripts/build.sh --packages-only \
      && PYRIC_SURFACE_CENSUS_PATH='' bun run packages/conformance/src/coverage.ts --json > "$base_report.partial"
  ) || status=$?
  remove_base_worktree
  if [ "$status" -ne 0 ]; then
    rm -f "$base_report.partial"
    return "$status"
  fi
  mv "$base_report.partial" "$base_report"
  return 0
}

compute_base_report() {
  local candidate="$base_sha"
  local step=0
  while [ "$step" -le "$fallback_depth" ]; do
    echo "Computing base coverage report for $candidate (step $step/$fallback_depth)..."
    if compute_report_for_commit "$candidate"; then
      printf '%s\n' "$candidate" > "$resolved_sha_file"
      printf '%s\n' "$step" > "$fallback_steps_file"
      echo "Base coverage report for $candidate computed in ${SECONDS}s."
      return 0
    fi
    echo "Base commit $candidate failed to build; checking previous first-parent ancestor."
    if [ "$step" -eq "$fallback_depth" ]; then
      break
    fi
    candidate="$(git rev-parse --verify "${candidate}^1" 2>/dev/null || true)"
    if [ -z "$candidate" ]; then
      echo "Reached repository root without finding a buildable base commit."
      break
    fi
    step=$((step + 1))
  done
  return 1
}

rm -f "$resolved_sha_file" "$fallback_steps_file"
resolved_base_sha="$base_sha"
base_pid=''
if [ -s "$base_report" ]; then
  echo "Coverage base report for $base_sha restored from the cache."
else
  echo "No cached coverage report for $base_sha; computing it from a worktree of that commit."
  compute_base_report > "$base_log" 2>&1 &
  base_pid=$!
fi

# Oracle audit gate (no NEW uncited ✓ COMPAT rows)
bun run packages/conformance/src/audit-gate.ts
# Oracle conformance gate (observations × probes)
bun run packages/conformance/src/check-observations.ts
# Conformance graph integrity
bun run --cwd packages/conformance typecheck
bun run compat:validate
bun run packages/conformance/src/service-catalog-gate.ts
bun run compat:census-gate
# Entry-path conformance gate (cliff, not a ratchet)
bun run compat:entry-path
# Scenario public-surface-only gate
bun test packages/cli/test/scenario-public-surface.test.ts
# Runtime conformance verdict projection
bun run compat:conformance:check
gates_done="$SECONDS"

if [ -n "$base_pid" ]; then
  base_status=0
  wait "$base_pid" || base_status=$?
  remove_base_worktree
  if [ "$base_status" -ne 0 ]; then
    cat "$base_log"
    echo "Could not compute the coverage report for the base commit $base_sha (checked up to $fallback_depth first-parent fallback(s); log above)." >&2
    exit 1
  fi
  if [ -s "$resolved_sha_file" ]; then
    resolved_base_sha="$(cat "$resolved_sha_file")"
  fi
  fallback_steps=0
  if [ -s "$fallback_steps_file" ]; then
    fallback_steps="$(cat "$fallback_steps_file")"
  fi
  if [ "$fallback_steps" -gt 0 ]; then
    echo "::warning::Coverage base commit $base_sha failed to build; comparing against last buildable first-parent ancestor $resolved_base_sha ($fallback_steps commit(s) earlier)."
  fi
  tail -n 1 "$base_log"
  echo "Computed the coverage report for $resolved_base_sha; the other gates finished at ${gates_done}s."
fi

# Compat coverage gate (surface + behavior %, regression-only, vs. the base commit)
bun run compat:coverage --base-report "$base_report" --base-commit "$resolved_base_sha" --report-out "$head_report" \
  | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
