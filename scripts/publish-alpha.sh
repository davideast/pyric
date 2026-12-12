#!/usr/bin/env bash
# Publish all lockstep pyric packages (default) or `@pyric/rules` alone
# (`--package rules`) at a given version.
#
#   bash scripts/publish-alpha.sh 0.1.0-alpha.36
#   bash scripts/publish-alpha.sh --dry-run 0.1.0-alpha.36
#   bash scripts/publish-alpha.sh --from-ci auto 0.1.0-alpha.36
#   bash scripts/publish-alpha.sh --from-ci 47000239038 0.1.0-alpha.36
#   bash scripts/publish-alpha.sh --package rules 0.1.0
#   bash scripts/publish-alpha.sh --package rules --dry-run 0.1.0
#   PYRIC_PUBLISH_TAG=exp bash scripts/publish-alpha.sh --oidc --ci-run auto 0.1.0-alpha.36
#
# Publishing is irreversible, so every gate passes before the first upload,
# and the bytes uploaded are the bytes the gates tested. pack-packages.sh
# records each tarball's sha256 and the tree it packed in manifest.json. Once
# every gate passes, the script stamps dist/packages/proven.json, and only if
# the tarballs are still the pack's bytes on the pack's tree
# (scripts/lib/proven-stamp.mjs). The upload copies the proven tarballs into a
# directory of its own, verifies the copies against the stamp, and publishes
# the copies.
#
# A rerun with PYRIC_PUBLISH_SKIP_GATES=1 (after an authentication failure on a
# local token publish) skips the gates and the pack. It uploads only when the
# stamp matches HEAD, a clean tree and the exact uploaded tarball set on disk,
# and refuses tarballs from an earlier commit, a pack whose own checks failed,
# a failed build's leftovers, and the leftovers of a run whose gates failed:
# every other run removes the stamp before it starts.
#
# `--oidc` is the hybrid trusted-publishing path for `.github/workflows/release.yml`
# (no NPM_TOKEN / NODE_AUTH_TOKEN; `npm publish --provenance` under id-token:write):
# it verifies a green push-to-main Build & Test proof for HEAD (covering bun run
# test / app scenarios / rules proof), then rebuilds and packs in-job and runs
# packaging + smoke (or rules typecheck + tarball + rules-standalone) before
# stamping and uploading. PYRIC_PUBLISH_SKIP_GATES=1 is rejected under --oidc.
#
# Channels: PYRIC_PUBLISH_TAG picks the dist-tag (default `latest`; `--oidc`
# restricts to exp|next|latest).
#  - For `pyric` (six lockstep packages):
#    - latest: moves latest and alpha, and the fb certificate when compat:check is green.
#    - next: moves only next, plus the fb certificate when green.
#    - any other tag (for example `exp`): moves only that tag; no fb certificate.
#  - For `--package rules` (`@pyric/rules` on its independent version line,
#    tagged `rules-v<version>`):
#    - publishes `@pyric/rules` under PYRIC_PUBLISH_TAG (note: npm also assigns
#      `latest` automatically on a brand-new package's very first upload);
#      carries no `fb*` tag.
set -euo pipefail

# Pin npm commands (publish, dist-tag, child consumer smokes) to public npmjs.org
# even on machines whose .npmrc defaults to a corporate mirror or proxy.
export NPM_CONFIG_REGISTRY="${PYRIC_NPM_REGISTRY:-https://registry.npmjs.org/}"

DRY_RUN=0
PACKAGE_TARGET="pyric"
FROM_CI=""
OIDC=0
CI_RUN=""
SKIP_CI_PROOF=0
ALLOW_PUBLISHED_VERSION=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --package)
      PACKAGE_TARGET="${2:?--package needs pyric or rules}"
      shift 2
      ;;
    --package=*)
      PACKAGE_TARGET="${1#--package=}"
      shift
      ;;
    --from-ci)
      FROM_CI="${2:?--from-ci needs a GitHub Actions run ID or auto}"
      shift 2
      ;;
    --from-ci=*)
      FROM_CI="${1#--from-ci=}"
      shift
      ;;
    --oidc)
      OIDC=1
      shift
      ;;
    --ci-run)
      CI_RUN="${2:?--ci-run needs a GitHub Actions run ID or auto}"
      shift 2
      ;;
    --ci-run=*)
      CI_RUN="${1#--ci-run=}"
      shift
      ;;
    --skip-ci-proof)
      SKIP_CI_PROOF=1
      shift
      ;;
    --allow-published-version)
      ALLOW_PUBLISHED_VERSION=1
      shift
      ;;
    -*)
      echo "publish-alpha: unknown flag $1 (expected [--dry-run] [--package pyric|rules] [--from-ci <run-id|auto>] [--oidc [--ci-run <run-id|auto>]] <version>)" >&2
      exit 2
      ;;
    *)
      break
      ;;
  esac
done

case "$PACKAGE_TARGET" in
  pyric) ;;
  rules|@pyric/rules) PACKAGE_TARGET="rules" ;;
  *)
    echo "publish-alpha: unknown --package '$PACKAGE_TARGET' (expected pyric or rules)" >&2
    exit 2
    ;;
esac

if [ -n "$FROM_CI" ] && [ "$PACKAGE_TARGET" = "rules" ]; then
  echo "publish-alpha: --from-ci is supported for lockstep pyric releases, not --package rules" >&2
  exit 2
fi

if [ "$OIDC" -eq 0 ]; then
  if [ -n "$CI_RUN" ] || [ "$SKIP_CI_PROOF" -eq 1 ] || [ "$ALLOW_PUBLISHED_VERSION" -eq 1 ]; then
    echo "publish-alpha: --ci-run, --skip-ci-proof, and --allow-published-version require --oidc" >&2
    exit 2
  fi
else
  if [ -n "$FROM_CI" ]; then
    echo "publish-alpha: --oidc and --from-ci are mutually exclusive (--oidc rebuilds in-job for provenance; use --ci-run for hybrid proof)" >&2
    exit 2
  fi
  if [ "${PYRIC_PUBLISH_SKIP_GATES:-0}" = "1" ]; then
    echo "publish-alpha: PYRIC_PUBLISH_SKIP_GATES=1 is not supported with --oidc (rerun the release workflow on a fresh runner instead, and never retry partially uploaded versions)" >&2
    exit 2
  fi
  if [ "$SKIP_CI_PROOF" -eq 1 ] && [ "$DRY_RUN" -ne 1 ]; then
    echo "publish-alpha: --skip-ci-proof is only permitted with --dry-run --oidc (PR rehearsal of stub workflow steps)" >&2
    exit 2
  fi
  if [ "$ALLOW_PUBLISHED_VERSION" -eq 1 ] && [ "$DRY_RUN" -ne 1 ]; then
    echo "publish-alpha: --allow-published-version is only permitted with --dry-run --oidc" >&2
    exit 2
  fi
  if [ "$SKIP_CI_PROOF" -eq 1 ] && [ -n "$CI_RUN" ]; then
    echo "publish-alpha: --skip-ci-proof and --ci-run are mutually exclusive" >&2
    exit 2
  fi
  if [ "$SKIP_CI_PROOF" -eq 0 ] && [ -z "$CI_RUN" ]; then
    CI_RUN="auto"
  fi
fi

PUBLISH_TAG="${PYRIC_PUBLISH_TAG:-latest}"
if [ "$OIDC" -eq 1 ]; then
  case "$PUBLISH_TAG" in
    exp|next|latest) ;;
    *)
      echo "publish-alpha: --oidc only accepts PYRIC_PUBLISH_TAG of exp, next, or latest (got '$PUBLISH_TAG')" >&2
      exit 2
      ;;
  esac
fi

V="${1:?usage: bash scripts/publish-alpha.sh [--dry-run] [--package pyric|rules] [--from-ci <run-id|auto>] [--oidc [--ci-run <run-id|auto>]] <version>}"
shift
if [ "$#" -ne 0 ]; then
  echo "publish-alpha: unexpected argument(s) after version '$V': $* (flags must precede <version>)" >&2
  exit 2
fi
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

gha_error() {
  if [ "${GITHUB_ACTIONS:-}" = "true" ]; then
    echo "::error::$*" >&2
  else
    echo "publish-alpha: $*" >&2
  fi
}

VERSION_EXTRA=()
if [ "$ALLOW_PUBLISHED_VERSION" -eq 1 ] && [ "$SKIP_CI_PROOF" -eq 1 ]; then
  VERSION_EXTRA+=(--skip-registry-checks)
fi

# The argument controls publish filenames and dist-tags, while npm pack names
# tarballs from each package.json. Refuse a mismatch (or drifted @pyric/rules
# content on a pyric release) before doing the expensive build or touching npm.
if [ "$PACKAGE_TARGET" = "rules" ]; then
  node "$ROOT/scripts/lib/check-publish-version.mjs" --package rules ${VERSION_EXTRA[@]+"${VERSION_EXTRA[@]}"} "$V" "$ROOT"
else
  node "$ROOT/scripts/lib/check-publish-version.mjs" ${VERSION_EXTRA[@]+"${VERSION_EXTRA[@]}"} "$V" "$ROOT"
fi

cd "$ROOT"

# Default lockstep tarballs and package names, overridden for `--package rules`.
TARBALLS=(pyric pyric-admin create-pyric pyric-cli pyric-ui pyric-live)
PACKAGES=(pyric pyric-admin create-pyric @pyric/cli @pyric/ui @pyric/live)
if [ "$PACKAGE_TARGET" = "rules" ]; then
  TARBALLS=(pyric-rules)
  PACKAGES=(@pyric/rules)
fi

# Uploads run in order and cannot be taken back, so a token or trusted-publisher
# config covering only part of the set would leave a partial release (#2029).
# Before any gate, verify access with non-mutating requests. For static tokens,
# a package not on the registry yet needs scope-write acknowledged via
# PYRIC_PUBLISH_SCOPE_WRITE=@pyric.
if [ "$OIDC" -eq 1 ]; then
  echo "=== OIDC trusted-publishing preflight ==="
  OIDC_ACCESS_ARGS=(--version "$V")
  if [ "$DRY_RUN" -eq 1 ]; then OIDC_ACCESS_ARGS+=(--dry-run); fi
  if [ "$ALLOW_PUBLISHED_VERSION" -eq 1 ]; then OIDC_ACCESS_ARGS+=(--allow-published-version); fi
  node "$ROOT/scripts/lib/check-oidc-publish-access.mjs" "${OIDC_ACCESS_ARGS[@]}" "${PACKAGES[@]}"
else
  echo "=== npm publish access (read-only) ==="
  node "$ROOT/scripts/lib/check-publish-access.mjs" "${PACKAGES[@]}"
fi

# A run that proves anything starts unproven: if it fails before the stamp,
# no earlier stamp is left for a gate-skipping rerun to trust.
if [ "${PYRIC_PUBLISH_SKIP_GATES:-0}" != "1" ]; then
  rm -f "$ROOT/dist/packages/proven.json"
else
  echo "=== gates skipped: checking the tarballs are the ones an earlier run proved ==="
  node "$ROOT/scripts/lib/proven-stamp.mjs" verify "$ROOT/dist/packages" "$V" "$ROOT" "${TARBALLS[@]}"
fi

if [ "$OIDC" -eq 1 ] && [ "$SKIP_CI_PROOF" -eq 0 ]; then
  echo "=== pre-publish gates: verify push-to-main Build & Test proof for HEAD (hybrid OIDC) ==="
  node "$ROOT/scripts/lib/verify-ci-release-run.mjs" --verify-only --require-main-push "$CI_RUN" "$ROOT"
fi

# --- pre-publish gates -------------------------------------------------
if [ "$PACKAGE_TARGET" = "rules" ]; then
  if [ "${PYRIC_PUBLISH_SKIP_GATES:-0}" != "1" ]; then
    if [ "$OIDC" -eq 1 ]; then
      # Hybrid: main's green CI / required already ran rules shards, conformance,
      # and pyric rules-data readers; re-run fast typecheck plus pack/tarball/standalone below.
      echo "=== pre-publish gates: rules typecheck (full rules proof covered by CI) ==="
      bun run --cwd packages/rules typecheck
    else
      echo "=== pre-publish gates: rules proof ==="
      bun scripts/lib/rules-release-gate.ts proof
    fi
  fi

  if [ "${PYRIC_PUBLISH_SKIP_GATES:-0}" != "1" ]; then
    bash scripts/pack-packages.sh --package rules
  fi

  if [ "${PYRIC_PUBLISH_SKIP_GATES:-0}" != "1" ]; then
    echo "=== pre-publish gates: rules tarball check ==="
    bun scripts/lib/rules-release-gate.ts tarball "$ROOT/dist/packages/pyric-rules-${V}.tgz"
  fi

  if [ "${PYRIC_PUBLISH_SKIP_GATES:-0}" != "1" ]; then
    echo "=== pre-publish gates: rules-standalone app scenario on the packed tarball ==="
    bun test/apps/run.ts --packages dist/packages rules-standalone
  fi
else
  if [ "${PYRIC_PUBLISH_SKIP_GATES:-0}" != "1" ] && [ -n "$FROM_CI" ]; then
    echo "=== pre-publish gates: verify CI Build & Test proof and download packed tarballs ==="
    node "$ROOT/scripts/lib/verify-ci-release-run.mjs" "$FROM_CI" "$ROOT" "$ROOT/dist/packages"
    node "$ROOT/scripts/lib/check-publish-version.mjs" --packed "$ROOT/dist/packages" "$V" "$ROOT"
    # Behavioral smoke against the exact CI-proven tarballs about to ship.
    bash scripts/release-smoke.sh "$V"
  else
    if [ "${PYRIC_PUBLISH_SKIP_GATES:-0}" != "1" ]; then
      echo "=== pre-publish gates: Playwright browsers ==="
      node "$ROOT/scripts/lib/check-playwright-browsers.mjs"
      if [ "$OIDC" -eq 0 ]; then
        echo "=== pre-publish gates: bun run test ==="
        PYRIC_TEST_RETRY="${PYRIC_TEST_RETRY:-1}" bun run test
      else
        echo "=== pre-publish gates: bun run test skipped in hybrid --oidc mode (covered by CI) ==="
      fi
    fi

    # The one pack. Every gate below tests these tarballs, and the publish step
    # uploads them; nothing rebuilds or repacks in between.
    if [ "${PYRIC_PUBLISH_SKIP_GATES:-0}" != "1" ]; then
      bash scripts/pack-packages.sh
      node "$ROOT/scripts/lib/check-publish-version.mjs" ${VERSION_EXTRA[@]+"${VERSION_EXTRA[@]}"} --packed "$ROOT/dist/packages" "$V" "$ROOT"
    fi

    if [ "${PYRIC_PUBLISH_SKIP_GATES:-0}" != "1" ]; then
      echo "=== pre-publish gates: packaging gate on the packed tarballs ==="
      bash scripts/packaging-test.sh --packages dist/packages
    fi

    # Behavioral smoke against the exact tarballs about to ship.
    bash scripts/release-smoke.sh "$V"

    if [ "${PYRIC_PUBLISH_SKIP_GATES:-0}" != "1" ]; then
      if [ "$OIDC" -eq 0 ]; then
        echo "=== pre-publish gates: app scenarios on the packed tarballs ==="
        if [ "${PYRIC_PUBLISH_INCLUDE_SLOW:-0}" = "1" ]; then
          bun test/apps/run.ts --packages dist/packages
        else
          bun test/apps/run.ts --packages dist/packages --skip-slow
        fi
      else
        echo "=== pre-publish gates: full app scenarios skipped in hybrid --oidc mode (covered by CI) ==="
      fi
    fi
  fi
fi

# For OIDC latest/next lockstep, run compat:check before any upload so a
# failing compatibility certificate blocks promotion rather than leaving latest
# published without fb*. `exp` skips alpha/fb/compat entirely under --oidc.
OIDC_FB_TAG=""
if [ "$OIDC" -eq 1 ] && [ "$PACKAGE_TARGET" = "pyric" ]; then
  if [ "$PUBLISH_TAG" = "latest" ] || [ "$PUBLISH_TAG" = "next" ]; then
    echo ""
    echo "=== compat:check (gates ${PUBLISH_TAG} OIDC publish and fb dist-tag) ==="
    if bun run compat:check; then
      OIDC_FB_TAG="$(bun run packages/conformance/src/print-fb-tag.ts)"
      echo "compat:check green -- fb certificate: ${OIDC_FB_TAG}"
    else
      gha_error "compat:check FAILED -- refusing OIDC ${PUBLISH_TAG} publish of ${V}; nothing was uploaded"
      exit 1
    fi
  fi
fi

# Every gate passed on these tarballs: stamp them, if they are still the
# bytes the pack wrote on the tree it packed.
if [ "${PYRIC_PUBLISH_SKIP_GATES:-0}" != "1" ]; then
  node "$ROOT/scripts/lib/proven-stamp.mjs" write "$ROOT/dist/packages" "$V" "$ROOT" "${TARBALLS[@]}"
fi

# Upload copies, verified against the stamp, so nothing that writes to
# dist/packages between the check and the last upload can change what ships.
UPLOAD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/pyric-publish-XXXXXX")"
trap 'rm -rf "$UPLOAD_DIR"' EXIT
for t in "${TARBALLS[@]}"; do cp "$ROOT/dist/packages/${t}-${V}.tgz" "$UPLOAD_DIR/"; done
cp "$ROOT/dist/packages/proven.json" "$UPLOAD_DIR/"
node "$ROOT/scripts/lib/proven-stamp.mjs" verify "$UPLOAD_DIR" "$V" "$ROOT" "${TARBALLS[@]}"

PUBLISH_ARGS=(--tag "$PUBLISH_TAG" --access public)
if [ "$OIDC" -eq 1 ]; then
  PUBLISH_ARGS+=(--provenance)
fi

if [ "$DRY_RUN" -eq 1 ]; then
  if [ "$OIDC" -eq 0 ]; then
    echo ""
    echo "=== npm authentication (read-only) ==="
    npm whoami --registry=https://registry.npmjs.org/
  fi

  if [ "$ALLOW_PUBLISHED_VERSION" -eq 1 ]; then
    echo ""
    echo "=== npm publish validation skipped (--allow-published-version on dry-run; version already on registry, gates and proven-stamp verified) ==="
  else
    echo ""
    echo "=== npm publish validation (dry-run; no upload) ==="
    PUBLISH_ARGS+=(--dry-run)
  fi
elif [ "$OIDC" -eq 1 ]; then
  echo ""
  echo "=== npm publish preflight (dry-run across all tarballs before first upload) ==="
  for t in "${TARBALLS[@]}"; do
    npm publish "$UPLOAD_DIR/${t}-${V}.tgz" "${PUBLISH_ARGS[@]}" --dry-run
  done
  echo ""
  echo "=== npm publish (OIDC trusted publishing with provenance) ==="
fi

if [ "$ALLOW_PUBLISHED_VERSION" -eq 0 ]; then
  PUBLISHED_OK=()
  for t in "${TARBALLS[@]}"; do
    if ! npm publish "$UPLOAD_DIR/${t}-${V}.tgz" "${PUBLISH_ARGS[@]}"; then
      if [ "$DRY_RUN" -eq 0 ]; then
        gha_error "npm publish failed for ${t}-${V}.tgz under tag ${PUBLISH_TAG}; aborting remaining uploads. Succeeded before failure: ${PUBLISHED_OK[*]:-(none)}. Do NOT retry uploaded versions or push the git tag; npm may finish scanning accepted uploads asynchronously."
      fi
      exit 1
    fi
    PUBLISHED_OK+=("$t")
  done
fi

list_tags_async_safe() {
  local pkg="$1"
  echo "== ${pkg}"
  if [ "$OIDC" -eq 1 ]; then
    npm dist-tag ls "${pkg}" || echo "  (dist-tag ls unavailable; async publish propagation may lag)"
  else
    npm dist-tag ls "${pkg}"
  fi
}

oidc_add_extra_tag() {
  local pkg="$1"
  local tag="$2"
  if ! npm dist-tag add "${pkg}@${V}" "${tag}"; then
    gha_error "npm dist-tag add ${pkg}@${V} ${tag} failed AFTER npm publish succeeded under ${PUBLISH_TAG}. Do NOT rerun publish for ${V}. If async publish scanning is still in flight or 'Allow npm dist-tag' is off on ${pkg}'s trusted publisher, resolve and add the tag manually once ${V} is visible."
    exit 1
  fi
}

if [ "$PACKAGE_TARGET" = "rules" ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    echo ""
    echo "Preflight complete. No packages or dist-tags were published or changed."
    echo "A real release would publish @pyric/rules@${V} under ${PUBLISH_TAG} (note: npm also assigns latest on a package's first upload) and tag rules-v${V}."
    exit 0
  fi

  # `npm publish --tag` already attaches PUBLISH_TAG atomically; under --oidc
  # skip the redundant add so async publish processing cannot race it.
  if [ "$OIDC" -eq 0 ]; then
    npm dist-tag add "@pyric/rules@${V}" "${PUBLISH_TAG}"
  fi
  list_tags_async_safe "@pyric/rules"
  echo ""
  if [ "$OIDC" -eq 1 ]; then
    echo "Note: npm scans uploads asynchronously, so npm view / dist-tag ls may lag; this script does not poll or retry uploads."
  fi
  echo "Published @pyric/rules@${V} under ${PUBLISH_TAG}. Pin the commit so hotfixes can branch from it:"
  echo "  git tag rules-v${V} && git push origin rules-v${V}"
  exit 0
fi

if [ "$DRY_RUN" -eq 1 ]; then
  if [ "$OIDC" -eq 0 ]; then
    echo ""
    echo "=== compat:check (dry-run; no dist-tag mutation) ==="
    bun run compat:check
    FB_TAG="$(bun run packages/conformance/src/print-fb-tag.ts)"
  else
    FB_TAG="$OIDC_FB_TAG"
  fi

  echo ""
  echo "Preflight complete. No packages or dist-tags were published or changed."
  case "${PUBLISH_TAG}" in
    latest) echo "A real release would move alpha and latest to ${V}, and ${FB_TAG} on compatible packages." ;;
    next) echo "A real release would move next to ${V}, and ${FB_TAG} on compatible packages." ;;
    *) echo "A real release would move only ${PUBLISH_TAG} to ${V}; no fb certificate." ;;
  esac
  exit 0
fi

# Only a latest release moves latest and alpha. `next` and any other channel
# (for example `exp`) move only their own tag. Under --oidc `npm publish --tag`
# already set PUBLISH_TAG atomically, so exp has no post-publish dist-tag race.
for p in "${PACKAGES[@]}"; do
  if [ "$OIDC" -eq 0 ]; then
    npm dist-tag add "${p}@${V}" "${PUBLISH_TAG}"
    if [ "${PUBLISH_TAG}" = "latest" ]; then
      npm dist-tag add "${p}@${V}" alpha
    fi
  elif [ "${PUBLISH_TAG}" = "latest" ]; then
    oidc_add_extra_tag "${p}" alpha
  fi
done

# An experimental channel carries no compatibility certificate.
if [ "${PUBLISH_TAG}" != "latest" ] && [ "${PUBLISH_TAG}" != "next" ]; then
  for p in "${PACKAGES[@]}"; do
    list_tags_async_safe "${p}"
  done
  echo ""
  if [ "$OIDC" -eq 1 ]; then
    echo "Note: npm scans uploads asynchronously, so npm view / dist-tag ls may lag; this script does not poll or retry uploads."
  fi
  echo "Published under ${PUBLISH_TAG} only. Pin the commit so hotfixes can branch from it:"
  echo "  git tag v${V} && git push origin v${V}"
  exit 0
fi

# --- fb<major>.<minor> compatibility certificate -----------------------
if [ "$OIDC" -eq 1 ]; then
  echo ""
  echo "compat:check passed pre-upload -- moving ${OIDC_FB_TAG} -> ${V}"
  for p in pyric pyric-admin @pyric/cli @pyric/ui; do
    oidc_add_extra_tag "${p}" "${OIDC_FB_TAG}"
  done
else
  echo ""
  echo "=== compat:check (gates the fb dist-tag) ==="
  if bun run compat:check; then
    FB_TAG="$(bun run packages/conformance/src/print-fb-tag.ts)"
    echo "compat:check green -- moving ${FB_TAG} -> ${V}"
    for p in pyric pyric-admin @pyric/cli @pyric/ui; do
      npm dist-tag add "${p}@${V}" "${FB_TAG}"
    done
  else
    echo "compat:check FAILED -- ${V} does not carry a compatibility claim; no fb tag moved" >&2
    exit 1
  fi
fi

for p in "${PACKAGES[@]}"; do
  list_tags_async_safe "${p}"
done

echo ""
if [ "$OIDC" -eq 1 ]; then
  echo "Note: npm scans uploads asynchronously, so npm view / dist-tag ls may lag; this script does not poll or retry uploads."
fi
echo "Published. Pin the commit so hotfixes can branch from it:"
echo "  git tag v${V} && git push origin v${V}"
