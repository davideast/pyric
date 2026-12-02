#!/usr/bin/env bash
# Packaging gate: prove every publishable workspace package can be
# packed, installed into a fresh consumer project, and that its
# declared subpath exports actually resolve at runtime.
#
# Why this exists:
#  - `npm pack` rewrites `workspace:*` deps to concrete version ranges
#    using the workspace's own version. A bad ./exports field or a dist
#    file that doesn't ship in `files` shows up here and nowhere else.
#  - Bins need an executable bit + a real shebang to be `npx`-runnable.
#  - Subpath import failures are silent until a consumer hits them; this
#    script hits every advertised subpath once.
#
# Run as: bash scripts/packaging-test.sh    (or `bun run test:packaging`)
#         bash scripts/packaging-test.sh --packages dist/packages
#
# With --packages, the gate tests the tarballs already in that directory, as
# scripts/pack-packages.sh wrote them (it reads their names from the
# manifest.json beside them), with no build and no pack of its own.
# publish-alpha.sh runs it that way, right after its one pack, so the gate
# proves the files it uploads. Without it, the gate runs
# scripts/pack-packages.sh, build included, into its work dir: the same pack,
# so a standalone run tests the same bytes a release would ship.
#
# Exits 0 on success, non-zero on first failure. Cleans up its work dir
# on success; leaves it intact on failure for debugging.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# A work dir of its own per run, so gates in two worktrees never share one.
WORK="$(mktemp -d "${TMPDIR:-/tmp}/pyric-packaging-test-XXXXXX")"
NPM_CACHE="${TMPDIR:-/tmp}/npm-cache-pyric-packaging-test"
RELEASE_CONTRACT="$ROOT/scripts/fixtures/cli-release-contract.json"
LIVE_RELEASE_CONTRACT="$ROOT/scripts/fixtures/live-release-contract.json"

PACKAGES_DIR=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --packages) PACKAGES_DIR="$(cd "${2:?--packages needs a directory}" && pwd)"; shift 2 ;;
    *) echo "packaging-test: unknown argument $1 (takes --packages <dir>)" >&2; exit 2 ;;
  esac
done

# Publishable packages, in dependency order (dependencies first).
# - @pyric/rules is the rules engine, the lowest layer; pyric depends on it
# - pyric is foundational (everyone else workspace:* it)
# - pyric-admin depends on pyric
# - create-pyric is standalone (scaffolder; no Firebase SDK deps)
# - @pyric/cli depends on pyric + pyric-admin + create-pyric
# - @pyric/ui peer-depends on pyric
# - @pyric/live depends on @pyric/cli and peer-depends on firebase
PACKAGES=(
  "packages/rules"         # @pyric/rules
  "packages/pyric"         # pyric
  "packages/pyric-admin"   # pyric-admin
  "packages/create-pyric"  # create-pyric (bin: create-pyric)
  "packages/cli"           # @pyric/cli (bin: pyric)
  "packages/ui"            # @pyric/ui
  "packages/live"          # @pyric/live (bin: pyric-live)
)

# Subpath exports per package — used to assert every advertised entry resolves.
# Derived from package.json so the smoke test cannot drift behind newly-added
# public exports.
exported_subpaths() {
  local pkg_dir="$1"
  node -e '
    const fs = require("node:fs");
    const manifest = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    // Subpaths flagged pyricUnreleasedExports are stripped from the manifest
    // at pack time (CDD climbing surfaces): they must NOT be smoked as
    // shipped surface, because the published tarball deliberately omits them.
    const unreleased = new Set(manifest.pyricUnreleasedExports ?? []);
    for (const key of Object.keys(manifest.exports ?? {})) {
      if (key === ".") continue;
      if (unreleased.has(key)) continue;
      // ./package.json is metadata; importing it needs a JSON import attribute.
      if (key.endsWith(".json")) continue;
      process.stdout.write(`${manifest.name}${key.slice(1)}\n`);
    }
  ' "$ROOT/$pkg_dir/package.json"
}

RULES_SUBPATHS=( @pyric/rules $(exported_subpaths packages/rules) )
PYRIC_SUBPATHS=( $(exported_subpaths packages/pyric) )
PYRIC_ADMIN_SUBPATHS=( $(exported_subpaths packages/pyric-admin) )
PYRIC_CLI_SUBPATHS=( $(exported_subpaths packages/cli) )
PYRIC_UI_SUBPATHS=( $(exported_subpaths packages/ui) )

# Tracks the backgrounded `pyric sandbox` (Phase 5.5) so a failure mid-smoke
# doesn't leave it listening; killed in the error trap and after the probe.
SERVE_PID=""
cleanup_on_error() {
  [ -n "$SERVE_PID" ] && kill "$SERVE_PID" 2>/dev/null
  echo ""
  echo "✗ packaging gate FAILED — work dir preserved for debugging:"
  echo "  $WORK"
}
trap cleanup_on_error ERR

# ─── Phase 0: clean ────────────────────────────────────────────────────
echo "━━━ Phase 0: work dir $WORK ━━━"

# ─── Phase 1: build and pack, unless the tarballs were given ────────────
echo ""
if [ -n "$PACKAGES_DIR" ]; then
  echo "━━━ Phase 1: build and pack skipped: testing the tarballs in $PACKAGES_DIR ━━━"
else
  echo "━━━ Phase 1: build and pack with scripts/pack-packages.sh ━━━"
  cd "$ROOT"
  PACKAGES_DIR="$WORK/packages"
  NPM_CONFIG_CACHE="$NPM_CACHE" bash scripts/pack-packages.sh --out "$PACKAGES_DIR"
fi

# Each package's tarball, as the manifest.json pack-packages.sh wrote beside
# the tarballs names it, so the gate tests the files that pack made.
PACKAGES_MANIFEST="$PACKAGES_DIR/manifest.json"
if [ ! -f "$PACKAGES_MANIFEST" ]; then
  echo "  ✗ $PACKAGES_MANIFEST is missing; pack with scripts/pack-packages.sh" >&2
  exit 1
fi
tarball_of() {
  local pkg_dir="$1" name version file
  name=$(jq -r '.name' "$ROOT/$pkg_dir/package.json")
  version=$(jq -r '.version' "$ROOT/$pkg_dir/package.json")
  file=$(jq -r --arg name "$name" --arg version "$version" \
    '.packages[] | select(.name == $name and .version == $version) | .tarball' "$PACKAGES_MANIFEST")
  file="$PACKAGES_DIR/$(basename "$file")"
  if [ ! -f "$file" ]; then
    echo "  ✗ $PACKAGES_MANIFEST names no packed $name@$version in $PACKAGES_DIR" >&2
    exit 1
  fi
  printf '%s' "$file"
}
TARBALL_RULES=$(tarball_of packages/rules)
TARBALL_PYRIC=$(tarball_of packages/pyric)
TARBALL_PYRIC_ADMIN=$(tarball_of packages/pyric-admin)
TARBALL_CREATE_PYRIC=$(tarball_of packages/create-pyric)
TARBALL_PYRIC_CLI=$(tarball_of packages/cli)
TARBALL_UI=$(tarball_of packages/ui)
TARBALL_LIVE=$(tarball_of packages/live)

# ─── Phase 2: static manifest gate on the tarballs ─────────────────────
# publint + attw (types resolution) on each tarball, and exports↔dist drift.
# These catch what the runtime-import phases below structurally cannot (the
# `types` condition, a missing export). Cheap + flake-free, so run them first.
echo ""
echo "━━━ Phase 2: manifest lint on the tarballs (publint + attw + exports drift) ━━━"
bash "$ROOT/scripts/manifest-lint.sh" --packages "$PACKAGES_DIR"

assert_no_sdk_runtime_deps() {
  local tarball="$1" name="$2"
  if ! tar -xzOf "$tarball" package/package.json | jq -e '
    ((.dependencies // {}) | has("firebase") or has("firebase-admin")) | not
  ' >/dev/null; then
    echo "  ✗ $name packed manifest contains a Firebase SDK runtime dependency" >&2
    exit 1
  fi
  echo "  ✓ $name packed manifest has no Firebase SDK runtime dependency"
}
assert_no_sdk_runtime_deps "$TARBALL_RULES" "@pyric/rules"
assert_no_sdk_runtime_deps "$TARBALL_PYRIC" "pyric"

# pyric loads its rules engine from @pyric/rules, including its internal
# paths, so its packed manifest must depend on exactly the version packed
# beside it. A caret would let a later rules publish break an installed pyric.
RULES_VERSION=$(jq -r '.version' "$ROOT/packages/rules/package.json")
PYRIC_RULES_SPEC=$(tar -xzOf "$TARBALL_PYRIC" package/package.json | jq -r '.dependencies["@pyric/rules"] // ""')
if [ "$PYRIC_RULES_SPEC" != "$RULES_VERSION" ]; then
  echo "  ✗ pyric packed manifest depends on @pyric/rules '$PYRIC_RULES_SPEC', expected exactly '$RULES_VERSION'" >&2
  exit 1
fi
echo "  ✓ pyric packed manifest depends on @pyric/rules $RULES_VERSION exactly"

# No packed manifest may give a pinned workspace package (see
# PINNED_WORKSPACE_PACKAGES in scripts/lib/rewrite-workspace-deps.mjs) a range.
assert_pinned_workspace_deps_exact() {
  local tarball="$1" tmp
  tmp=$(mktemp -d)
  tar -xzOf "$tarball" package/package.json > "$tmp/package.json"
  node "$ROOT/scripts/lib/rewrite-workspace-deps.mjs" --check "$tmp/package.json" "$ROOT"
  rm -rf "$tmp"
}
for tarball in "$TARBALL_RULES" "$TARBALL_PYRIC" "$TARBALL_PYRIC_ADMIN" "$TARBALL_CREATE_PYRIC" "$TARBALL_PYRIC_CLI" "$TARBALL_UI" "$TARBALL_LIVE"; do
  assert_pinned_workspace_deps_exact "$tarball"
done
echo "  ✓ no packed manifest gives a pinned workspace package a range"
assert_no_sdk_runtime_deps "$TARBALL_PYRIC_ADMIN" "pyric-admin"
assert_no_sdk_runtime_deps "$TARBALL_PYRIC_CLI" "@pyric/cli"
assert_no_sdk_runtime_deps "$TARBALL_LIVE" "@pyric/live"

# A published .d.ts that imports a package missing from dependencies and
# peerDependencies fails to type-check in a consumer that lacks that package,
# and usually marks a runtime edge that only resolves through another
# package's transitive dependencies.
assert_declaration_deps_declared() {
  local tarball="$1" tmp
  tmp=$(mktemp -d)
  tar -xzf "$tarball" -C "$tmp"
  node "$ROOT/scripts/lib/check-declaration-deps.mjs" "$tmp/package"
  rm -rf "$tmp"
}
assert_declaration_deps_declared "$TARBALL_RULES"
assert_declaration_deps_declared "$TARBALL_PYRIC"
assert_declaration_deps_declared "$TARBALL_PYRIC_ADMIN"
assert_declaration_deps_declared "$TARBALL_PYRIC_CLI"
assert_declaration_deps_declared "$TARBALL_UI"
assert_declaration_deps_declared "$TARBALL_LIVE"

# ─── Phase 2.5: publish file-set + runtime-asset presence ──────────────
# Hermetic (NO registry): the tarball is the exact file set npm publishes, so
# read it directly and assert it's non-trivial and ships dist/. (A full
# `npm publish --dry-run` additionally checks version/tag legality against the
# registry; that's non-hermetic + depends on what's already published, so it's
# a release-prep step, not a CI gate — see plans/packaging-hardening.md.)
# Then assert the load-bearing RUNTIME ASSETS are actually inside the published
# tarball: `files: ["dist","README.md"]` is a whitelist, so a build that forgets to
# copy an asset (the .ohm grammars / stdlib .rules) ships a tarball that imports
# fine but throws the instant the rules engine loads its grammar. (mcp is
# sunsetting → out of scope.)
echo ""
echo "━━━ Phase 2.5: publish file-set + asset presence ━━━"
packset_check() {
  local tarball="$1" name="$2" listing n
  listing=$(tar -tzf "$tarball")
  n=$(grep -c . <<<"$listing")
  if ! grep -qE '^package/dist/' <<<"$listing"; then
    echo "  ✗ $name — the tarball ships no dist/ ($n files)" >&2
    exit 1
  fi
  echo "  ✓ $name — tarball holds $n files, dist/ present"
}
assert_tar_has() {
  local tb="$1" pattern="$2" desc="$3" listing
  # List the archive fully into a var BEFORE matching. `tar -tzf "$tb" | grep -qE`
  # trips `set -o pipefail`: grep -q exits on the first match and closes the pipe,
  # tar then dies on SIGPIPE (exit 141), and pipefail fails the whole pipeline even
  # though the pattern matched. GNU tar (Linux/CI) hits this; bsdtar (macOS) does
  # not — which is exactly why this passed locally but failed in CI. The here-string
  # has no upstream process to SIGPIPE.
  listing=$(tar -tzf "$tb")
  if grep -qE "$pattern" <<<"$listing"; then
    echo "  ✓ $desc"
  else
    echo "  ✗ MISSING from tarball: $desc (expected pattern: $pattern)" >&2
    exit 1
  fi
}
assert_tar_lacks() {
  local tb="$1" pattern="$2" desc="$3" listing
  listing=$(tar -tzf "$tb")
  if grep -qE "$pattern" <<<"$listing"; then
    echo "  ✗ UNEXPECTED in tarball: $desc (matched pattern: $pattern)" >&2
    exit 1
  fi
  echo "  ✓ $desc"
}
packset_check "$TARBALL_RULES" @pyric/rules
packset_check "$TARBALL_PYRIC" pyric
packset_check "$TARBALL_PYRIC_ADMIN" pyric-admin
packset_check "$TARBALL_CREATE_PYRIC" create-pyric
packset_check "$TARBALL_PYRIC_CLI" @pyric/cli
packset_check "$TARBALL_UI" @pyric/ui
packset_check "$TARBALL_LIVE" @pyric/live
# Load-bearing runtime assets — pass import() but break at first use if dropped.
assert_tar_has "$TARBALL_RULES" 'package/dist/grammar/FirestoreRules\.ohm$' "@pyric/rules ships the Firestore rules grammar (.ohm)"
assert_tar_has "$TARBALL_RULES" 'package/dist/rtdb/grammar/RtdbExpr\.ohm$' "@pyric/rules ships the RTDB rules grammar (.ohm)"
assert_tar_has "$TARBALL_RULES" 'package/dist/modules/stdlib/.*\.rules$' "@pyric/rules ships the rules stdlib modules (.rules)"
assert_tar_has "$TARBALL_CREATE_PYRIC" 'package/dist/bin\.js$' "create-pyric ships the create-pyric bin"
assert_tar_has "$TARBALL_CREATE_PYRIC" 'package/templates/chat/src/ui/chat/chat-page\.tsx$' "create-pyric ships the canonical chat app source"
assert_tar_has "$TARBALL_CREATE_PYRIC" 'package/templates/chat/src/firebase-messaging-sw\.ts$' "create-pyric ships the chat notification worker"
assert_tar_has "$TARBALL_CREATE_PYRIC" 'package/templates/chat/README\.md$' "create-pyric ships the chat setup guide"
assert_tar_has "$TARBALL_CREATE_PYRIC" 'package/templates/chat/\.env\.example$' "create-pyric ships the chat environment example"
assert_tar_has "$TARBALL_CREATE_PYRIC" 'package/templates/chat/stubs/empty-native-optional/package\.json$' "create-pyric ships the chat stub for just-bash's native codecs"
assert_tar_lacks "$TARBALL_CREATE_PYRIC" 'package/templates/chat/dist/' "create-pyric excludes the built chat dist/ tree"
assert_tar_has "$TARBALL_PYRIC_CLI" 'package/dist/cli/index\.js$' "@pyric/cli ships the pyric CLI bin"
assert_tar_has "$TARBALL_LIVE" 'package/dist/cli\.js$' "@pyric/live ships the pyric-live bin"
# @pyric/live's packed manifest against its release contract: its exports and
# bin, its dependencies and firebase peer range, and a file set of dist/ and
# the package files.
node "$ROOT/scripts/lib/check-live-release.mjs" "$TARBALL_LIVE" "$LIVE_RELEASE_CONTRACT"
# The Vite plugin's `ui` option + `pyric sandbox --ui` resolve Studio and docs from
# one Astro tree at dist/serve/site-ui. The plugin's firebase swap resolves the
# entries from dist/serve/entries. Both are `files:["dist"]`-whitelisted assets that
# import fine but 404 / break the swap for installed users if the build drops them.
assert_tar_has "$TARBALL_PYRIC_CLI" 'package/dist/serve/site-ui/index\.html$' "@pyric/cli ships the Astro Studio shell (vite plugin ui + dev --ui)"
assert_tar_has "$TARBALL_PYRIC_CLI" 'package/dist/serve/site-ui/studio-routes\.json$' "@pyric/cli ships the Studio route manifest"
assert_tar_has "$TARBALL_PYRIC_CLI" 'package/dist/serve/site-ui/docs/index\.html$' "@pyric/cli ships local documentation in the same Astro tree"
# index.html hard-references hashed assets; without them the served app
# renders a blank root that 404s its own bundle. The index.html fallback only fires
# for extension-less paths, so a dropped assets/ dir would pass an index-only check.
assert_tar_has "$TARBALL_PYRIC_CLI" 'package/dist/serve/site-ui/_astro/.*\.js$' "@pyric/cli ships the shared Astro JS bundle"
assert_tar_has "$TARBALL_PYRIC_CLI" 'package/dist/serve/site-ui/_astro/.*\.css$' "@pyric/cli ships the shared Astro CSS bundle"
# All swap/boot entries are load-bearing: defaultSdkEntries() throws at plugin
# construction if any is missing. Guard each, not just firestore.
assert_tar_has "$TARBALL_PYRIC_CLI" 'package/dist/serve/entries/app\.js$' "@pyric/cli ships the firebase/app swap entry"
assert_tar_has "$TARBALL_PYRIC_CLI" 'package/dist/serve/entries/auth\.js$' "@pyric/cli ships the firebase/auth swap entry"
assert_tar_has "$TARBALL_PYRIC_CLI" 'package/dist/serve/entries/firestore\.js$' "@pyric/cli ships the firebase/firestore swap entry"
assert_tar_has "$TARBALL_PYRIC_CLI" 'package/dist/serve/entries/database\.js$' "@pyric/cli ships the firebase/database swap entry"
assert_tar_has "$TARBALL_PYRIC_CLI" 'package/dist/serve/entries/storage\.js$' "@pyric/cli ships the firebase/storage swap entry"
assert_tar_has "$TARBALL_PYRIC_CLI" 'package/dist/serve/entries/init\.js$' "@pyric/cli ships the sandbox boot entry"
# The boot entry imports these modules to expose runtime health and stale-worker
# recovery. Missing files leave installed applications without their recovery UI.
assert_tar_has "$TARBALL_PYRIC_CLI" 'package/dist/serve/runtime/chip\.js$' "@pyric/cli ships the runtime chip"
assert_tar_has "$TARBALL_PYRIC_CLI" 'package/dist/serve/runtime/chip-install\.js$' "@pyric/cli ships the runtime chip installer"
assert_tar_has "$TARBALL_PYRIC_CLI" 'package/dist/serve/runtime/chip-config\.js$' "@pyric/cli ships the runtime chip configuration"

# ─── Phase 3: install all tarballs into a fresh consumer project ──────
echo ""
echo "━━━ Phase 3: install in consumer ━━━"
mkdir -p "$WORK/consumer"
cd "$WORK/consumer"

# Read the certified Firebase SDK versions dynamically from the repository
# sources of truth (#1225): FIREBASE_TESTED_AGAINST for `firebase`,
# `resolvedAdminVersion()` for `firebase-admin`, and the chat Functions
# manifest for `firebase-functions` (so its peer range accepts the certified
# `firebase-admin` major).
CERTIFIED_PINS_JSON=$(bun - "$ROOT" <<'BUN'
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.argv[2];
if (!root) throw new Error('missing repo root argument');
const { FIREBASE_TESTED_AGAINST } = await import(
  pathToFileURL(join(root, 'packages/cli/src/version/compat-target.ts')).href
);
const { resolvedAdminVersion } = await import(
  pathToFileURL(join(root, 'packages/conformance/src/package-version.ts')).href
);
const chatFunctions = JSON.parse(
  readFileSync(join(root, 'packages/create-pyric/templates/chat/functions/package.json'), 'utf8'),
) as { dependencies?: Record<string, string> };
const firebaseAdmin = resolvedAdminVersion();
const firebaseFunctions = chatFunctions.dependencies?.['firebase-functions'];
if (!FIREBASE_TESTED_AGAINST || !firebaseAdmin || !firebaseFunctions) {
  throw new Error('failed to resolve certified Firebase pins for packaging-test consumer');
}
process.stdout.write(JSON.stringify({
  firebase: FIREBASE_TESTED_AGAINST,
  firebaseAdmin,
  firebaseFunctions,
}));
BUN
)
CERTIFIED_FIREBASE_VERSION=$(jq -r '.firebase' <<<"$CERTIFIED_PINS_JSON")
CERTIFIED_FIREBASE_ADMIN_VERSION=$(jq -r '.firebaseAdmin' <<<"$CERTIFIED_PINS_JSON")
CERTIFIED_FIREBASE_FUNCTIONS_SPEC=$(jq -r '.firebaseFunctions' <<<"$CERTIFIED_PINS_JSON")

cat > package.json <<JSON
{
  "name": "pyric-packaging-test-consumer",
  "version": "0.0.0",
  "type": "module",
  "private": true,
  "dependencies": {
    "@pyric/rules": "file:${TARBALL_RULES}",
    "pyric": "file:${TARBALL_PYRIC}",
    "pyric-admin": "file:${TARBALL_PYRIC_ADMIN}",
    "create-pyric": "file:${TARBALL_CREATE_PYRIC}",
    "@pyric/cli": "file:${TARBALL_PYRIC_CLI}",
    "@pyric/ui": "file:${TARBALL_UI}",
    "firebase": "${CERTIFIED_FIREBASE_VERSION}",
    "firebase-admin": "${CERTIFIED_FIREBASE_ADMIN_VERSION}",
    "firebase-functions": "${CERTIFIED_FIREBASE_FUNCTIONS_SPEC}",
    "vite": "^5.0.0",
    "react": "^19.0.0",
    "react-dom": "^19.0.0"
  }
}
JSON

echo "▸ npm install (resolving from local tarballs)"
# Revalidate registry metadata: this cache survives successful runs, and
# --prefer-offline can otherwise return ETARGET immediately after an exact new
# transitive version is published because its cached packument predates it.
npm install --cache "$NPM_CACHE" --prefer-online --no-audit --no-fund --loglevel=error

INSTALLED_FIREBASE_VERSION=$(jq -r '.version' "$WORK/consumer/node_modules/firebase/package.json")
INSTALLED_FIREBASE_ADMIN_VERSION=$(jq -r '.version' "$WORK/consumer/node_modules/firebase-admin/package.json")
if [ "$INSTALLED_FIREBASE_VERSION" != "$CERTIFIED_FIREBASE_VERSION" ]; then
  echo "  x consumer installed firebase@$INSTALLED_FIREBASE_VERSION, expected certified $CERTIFIED_FIREBASE_VERSION" >&2
  exit 1
fi
if [ "$INSTALLED_FIREBASE_ADMIN_VERSION" != "$CERTIFIED_FIREBASE_ADMIN_VERSION" ]; then
  echo "  x consumer installed firebase-admin@$INSTALLED_FIREBASE_ADMIN_VERSION, expected certified $CERTIFIED_FIREBASE_ADMIN_VERSION" >&2
  exit 1
fi
echo "  ok consumer installed certified firebase@$INSTALLED_FIREBASE_VERSION and firebase-admin@$INSTALLED_FIREBASE_ADMIN_VERSION"

# Pyric's agent integrations use cloud-backed ModelClients. A plain consumer
# install must not acquire the optional local-inference stack (roughly 1 GB of
# native ONNX artifacts). Inspect npm's complete resolved tree so the command
# must succeed, unrelated dependency problems cannot hide behind a selector,
# and a transitive metadata regression cannot hide below the top level.
echo "▸ cloud-only agent install stays free of local-inference runtimes"
if LOCAL_RUNTIME_TREE=$(npm ls --all --json); then
  LOCAL_RUNTIME_STATUS=0
else
  LOCAL_RUNTIME_STATUS=$?
fi
printf '%s' "$LOCAL_RUNTIME_TREE" \
  | node "$ROOT/scripts/lib/check-cloud-only-agent-install.mjs" "$LOCAL_RUNTIME_STATUS"

# A second consumer owns the SDK-absence proof. The broad consumer above
# deliberately installs Firebase for inactive-production and UI peer coverage;
# using it for CLI smoke tests would mask a transitive dependency regression.
SDK_FREE_CONSUMER="$WORK/sdk-free-consumer"
mkdir -p "$SDK_FREE_CONSUMER"
cat > "$SDK_FREE_CONSUMER/package.json" <<JSON
{
  "name": "pyric-sdk-free-cli-consumer",
  "version": "0.0.0",
  "type": "module",
  "private": true,
  "dependencies": {
    "@pyric/rules": "file:${TARBALL_RULES}",
    "pyric": "file:${TARBALL_PYRIC}",
    "pyric-admin": "file:${TARBALL_PYRIC_ADMIN}",
    "create-pyric": "file:${TARBALL_CREATE_PYRIC}",
    "@pyric/cli": "file:${TARBALL_PYRIC_CLI}"
  }
}
JSON
(cd "$SDK_FREE_CONSUMER" && npm install --cache "$NPM_CACHE" --prefer-offline --no-audit --no-fund --loglevel=error)
test ! -e "$SDK_FREE_CONSUMER/node_modules/firebase"
test ! -e "$SDK_FREE_CONSUMER/node_modules/firebase-admin"
echo "  ✓ packed CLI dependency closure installs without firebase or firebase-admin"
node "$ROOT/scripts/audit-packed-cli.mjs" "$SDK_FREE_CONSUMER" "$RELEASE_CONTRACT"

# ─── Phase 4: subpath resolution test ──────────────────────────────────
# For each advertised subpath, write a tiny file that imports it and
# logs the keys. Failing import = subpath broken.
echo ""
echo "━━━ Phase 4: subpath resolution ━━━"

run_subpath_check() {
  # Batched: ONE node process imports every subpath argument in order —
  # identical per-subpath checks and output, minus ~1s of process startup
  # per subpath (measured: Phase 4 was ~20 single-process spawns × ~1s).
  # The check file lives INSIDE the consumer so node's module resolver
  # walks up into consumer/node_modules to find the packages.
  printf '%s\n' "$@" > "$WORK/consumer/__subpaths.txt"
  cat > "$WORK/consumer/__subpath-check.mjs" <<'CHECKJS'
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
const subpaths = readFileSync('__subpaths.txt', 'utf8').split('\n').filter(Boolean);
// These entry points intentionally export zero runtime symbols. The Flow
// contract's declarations are compiled from the installed package below.
// Import failure still fails the gate.
const EMPTY_EXPORTS = new Map([
  ['@pyric/cli/register', 'side-effect-only register loader'],
  ['@pyric/cli/flow', 'types-only treatment contract; checked by TypeScript below'],
]);
// The browser modules `withPyric` aliases client `firebase/*` imports to.
// They start the browser runtime on import, which keeps a Node process alive,
// so the gate resolves each one to a shipped file without running it.
const BROWSER_ENTRY_PREFIX = '@pyric/cli/next/internal/';
const CLASSIC_IIFE_SUFFIX = '.iife.min.js';
let failed = false;
for (const subpath of subpaths) {
  if (subpath.startsWith(BROWSER_ENTRY_PREFIX) || subpath.endsWith(CLASSIC_IIFE_SUFFIX)) {
    let file = null;
    try {
      file = fileURLToPath(import.meta.resolve(subpath));
    } catch (err) {
      console.error('  ✗ ' + subpath + ' — ' + (err && err.message ? err.message : String(err)));
      failed = true;
      continue;
    }
    if (!existsSync(file)) {
      console.error('  ✗ ' + subpath + ' — resolves to a missing file: ' + file);
      failed = true;
      continue;
    }
    if (subpath.endsWith(CLASSIC_IIFE_SUFFIX)) {
      try {
        new vm.Script(readFileSync(file, 'utf8'), { filename: subpath });
        console.log('  ✓ ' + subpath + ' (classic IIFE bundle, parsed)');
      } catch (err) {
        console.error('  ✗ ' + subpath + ' — classic script parse failed: ' + (err && err.message ? err.message : String(err)));
        failed = true;
      }
      continue;
    }
    console.log('  ✓ ' + subpath + ' (browser entry, resolved)');
    continue;
  }
  try {
    const mod = await import(subpath);
    const keys = Object.keys(mod).sort();
    if (keys.length === 0) {
      if (EMPTY_EXPORTS.has(subpath)) {
        console.log('  ✓ ' + subpath + ' (' + EMPTY_EXPORTS.get(subpath) + ')');
        continue;
      }
      console.error('  ✗ ' + subpath + ' — imported but exported zero symbols');
      failed = true;
      continue;
    }
    console.log('  ✓ ' + subpath + ' (' + keys.length + ' exports)');
  } catch (err) {
    console.error('  ✗ ' + subpath + ' — ' + (err && err.message ? err.message : String(err)));
    failed = true;
  }
}
if (failed) process.exit(1);
CHECKJS
  (cd "$WORK/consumer" && node __subpath-check.mjs)
}

echo "▸ @pyric/rules subpaths"
run_subpath_check "${RULES_SUBPATHS[@]}"

echo "▸ pyric subpaths"
run_subpath_check "${PYRIC_SUBPATHS[@]}"

echo "▸ pyric-admin subpaths"
run_subpath_check "${PYRIC_ADMIN_SUBPATHS[@]}"

echo "▸ @pyric/cli subpaths"
run_subpath_check "${PYRIC_CLI_SUBPATHS[@]}"

cat > "$WORK/consumer/__flow-types.mts" <<'FLOWTYPES'
import type { FlowTreatment } from '@pyric/cli/flow';
export default {
  css: 'html[data-pyric-treatment="team:quiet"] [data-pyric-flow] { outline: 1px solid teal; }',
  mount({ document, container, history }) {
    const summary = document.createElement('span');
    container.append(summary);
    return {
      update() { summary.textContent = String(history().length); },
      dispose() { summary.remove(); },
    };
  },
} satisfies FlowTreatment;
FLOWTYPES
node "$ROOT/node_modules/typescript/bin/tsc" --noEmit --strict --skipLibCheck \
  --module nodenext --target es2022 "$WORK/consumer/__flow-types.mts"
echo "  ✓ @pyric/cli/flow treatment contract compiles from the installed package"

echo "▸ @pyric/ui subpaths"
run_subpath_check "${PYRIC_UI_SUBPATHS[@]}"

# ─── Phase 4b: export-shape assertions ─────────────────────────────────
# Phase 4 proves each subpath RESOLVES; this proves the load-bearing NAMED
# exports are where consumers expect them — and, for the M3 bridge fold, that
# the retired standalone `vitePlugin` did NOT come back. Phase 4's "≥1 export"
# bar would pass even if `pyric` were renamed or a retired export reappeared.
echo ""
echo "━━━ Phase 4b: export-shape assertions ━━━"
cat > "$WORK/consumer/__export-shape.mjs" <<'SHAPEJS'
let failed = false;
const ok = (m) => console.log('  ✓ ' + m);
const bad = (m) => { console.error('  ✗ ' + m); failed = true; };

async function assertNotExported(subpath) {
  try {
    await import(subpath);
    bad(subpath + ' still resolves');
  } catch (error) {
    if (error?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
      ok(subpath + ' is not exported');
    } else {
      bad(subpath + ' failed for an unexpected reason: ' + String(error));
    }
  }
}

// The Vite plugin entry exposes the swap+bridge plugin factory.
const vite = await import('@pyric/cli/vite');
if (typeof vite.pyric === 'function') ok('@pyric/cli/vite exports pyric()');
else bad('@pyric/cli/vite is MISSING pyric (named export gone/renamed)');
if (!('pyricSandbox' in vite)) ok('@pyric/cli/vite does NOT export retired pyricSandbox');
else bad('@pyric/cli/vite STILL exports retired pyricSandbox');

// The bridge Node entry must NOT re-expose the retired standalone Vite plugin —
// the Vite integration is `pyric({ bridge })`, not a bridge-only plugin.
const bridge = await import('@pyric/cli/bridge');
if (!('vitePlugin' in bridge)) ok('@pyric/cli/bridge does NOT export vitePlugin (retired in M3)');
else bad('@pyric/cli/bridge STILL exports vitePlugin (the M3 retire regressed)');
// The bridge server surface consumers do rely on stays put.
for (const sym of ['createBridge', 'startServer']) {
  if (typeof bridge[sym] === 'function') ok('@pyric/cli/bridge exports ' + sym + '()');
  else bad('@pyric/cli/bridge is MISSING ' + sym);
}
for (const sym of [
  'createInteractiveConfirmHandler',
  'createAutoApproveHandler',
  'createDenyAllHandler',
  'createPolicyHandler',
  'hasInteractiveTTY',
  'DEFAULT_PROD_POLICIES',
  'DEFAULT_SANDBOX_POLICY',
  'FALLBACK_PROD_POLICY',
  'buildPolicyMap',
  'policyFor',
]) {
  if (!(sym in bridge)) ok('@pyric/cli/bridge does NOT export retired ' + sym);
  else bad('@pyric/cli/bridge STILL exports retired ' + sym);
}

// Credential-free discovery is the retained contract. Production discovery
// has no package entry or adapter export.
const discover = await import('@pyric/cli/discover');
if (!('createRestCrawlerFirestore' in discover)) {
  ok('@pyric/cli/discover does NOT export production REST discovery');
} else {
  bad('@pyric/cli/discover STILL exports production REST discovery');
}
await assertNotExported('@pyric/cli/discover/production');

// Production deployment is owned by firebase-tools. The old programmatic
// subpath must fail resolution instead of lingering as a compatibility shim.
await assertNotExported('@pyric/cli/deploy');

// Pyric does not own a browser OAuth flow or persisted Google login. Hosted
// Rules Test API verification resolves its non-interactive credentials inside
// the CLI instead of publishing the former credential toolkit.
await assertNotExported('@pyric/cli/credentials');

// Auth administration is a production control-plane concern. The CLI does
// not publish a programmatic adapter for Identity Toolkit operations.
await assertNotExported('@pyric/cli/auth');

// Production/admin tool composition is not part of the public CLI contract.
await assertNotExported('@pyric/cli/registry');

if (failed) process.exit(1);
SHAPEJS
(cd "$WORK/consumer" && node __export-shape.mjs)

# Start and exercise the installed bridge through its public package entry.
# The standalone bridge has no browser socket (#1468), so the fake page must be
# closed with the no-browser-peer code, and the MCP client proves tools/list
# and an in-process call work from the packed artifact. Each await has a 30 s
# deadline that names its step, so a missed message fails here instead of
# hanging the job until CI cancels it (#1549).
cat > "$SDK_FREE_CONSUMER/__bridge-smoke.mjs" <<'BRIDGEJS'
import { readFileSync } from 'node:fs';
import WebSocket from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startServer } from '@pyric/cli/bridge';

// Every await gets a deadline that names its step, so a missed message fails
// here with that name instead of hanging the job until CI cancels it (#1549).
const STEP_DEADLINE_MS = 30_000;
// Mirrors NO_BROWSER_PEER_CLOSE_CODE in packages/cli/src/bridge/protocol.ts,
// which the package does not export.
const NO_BROWSER_PEER_CLOSE_CODE = 4010;

async function step(name, work) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`packed bridge smoke: "${name}" did not finish within ${STEP_DEADLINE_MS / 1000} s`)),
      STEP_DEADLINE_MS,
    );
  });
  try {
    return await Promise.race([work(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function health(url) {
  return (await fetch(`${url}/health`)).json();
}

// The standalone bridge has no browser socket (#1468): a page that opens
// /sandbox and says hello is closed with NO_BROWSER_PEER_CLOSE_CODE and a
// reason naming `pyric sandbox --bridge`, and never gets a hello-ack.
function helloFromPage(url) {
  const socket = new WebSocket(url.replace(/^http/, 'ws') + '/sandbox');
  const messages = [];
  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.on('open', () => socket.send(JSON.stringify({
      type: 'hello',
      protocol: 1,
      tools: ['sandbox_inspect'],
      sandboxId: 'packed-smoke-peer',
    })));
    socket.on('message', (raw) => messages.push(raw.toString()));
    socket.on('close', (code, reason) => resolve({ code, reason: reason.toString(), messages }));
  });
}

const contract = JSON.parse(readFileSync(process.env.PYRIC_RELEASE_CONTRACT, 'utf8'));
const server = await step('startServer', () => startServer({
  port: 0,
  project: 'packed-smoke',
  disableAuditLog: true,
  silent: true,
}));
let client;
try {
  const healthBefore = await step('GET /health before the page', () => health(server.url));
  if (healthBefore.mode !== 'sandbox' || healthBefore.sandboxConnected !== false) {
    throw new Error(`unexpected initial health: ${JSON.stringify(healthBefore)}`);
  }

  const closed = await step('page socket closed by the bridge', () => helloFromPage(server.url));
  const isRefused = closed.code === NO_BROWSER_PEER_CLOSE_CODE && closed.reason.includes('pyric sandbox --bridge');
  if (!isRefused || closed.messages.length > 0) {
    throw new Error(`the bridge did not refuse the page as expected: ${JSON.stringify(closed)}`);
  }

  const healthAfter = await step('GET /health after the page', () => health(server.url));
  if (healthAfter.sandboxConnected !== false) {
    throw new Error(`a refused page registered as the sandbox peer: ${JSON.stringify(healthAfter)}`);
  }

  if (server.mcpUrl.includes('token=')) {
    throw new Error(`expected clean mcpUrl without ?token=, got ${server.mcpUrl}`);
  }
  const crossOriginMcp = await step('cross-origin POST /mcp refused', () =>
    fetch(`${server.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: '{}',
    }));
  if (crossOriginMcp.status !== 403) {
    throw new Error(`expected cross-origin POST /mcp to return 403, got ${crossOriginMcp.status}`);
  }

  client = new Client({ name: 'packed-bridge-smoke', version: '1' });
  await step('MCP client connect', () =>
    client.connect(new StreamableHTTPClientTransport(new URL(server.mcpUrl))));
  const listed = await step('tools/list', () => client.listTools());
  // The standalone bridge advertises only the tools that run in its own
  // process (`standaloneBridgeTools`). The forwarded tools a browser peer
  // executes stay in `bridgeTools`, the surface `pyric sandbox --bridge` serves.
  const expected = contract.standaloneBridgeTools;
  const actual = listed.tools.map((tool) => tool.name);
  if (JSON.stringify([...actual].sort()) !== JSON.stringify([...expected].sort())) {
    throw new Error(
      `packed bridge MCP contract drifted\nexpected: ${expected.join(', ')}\nactual:   ${actual.join(', ')}`,
    );
  }
  const called = await step('tools/call auth_whoami', () =>
    client.callTool({ name: 'auth_whoami', arguments: {} }));
  const payload = JSON.parse(called.content[0].text);
  if (!payload.ok) {
    throw new Error(`unexpected in-process result: ${JSON.stringify(payload)}`);
  }
  if (payload._pyric?.mode !== 'sandbox' || payload._pyric?.project !== 'packed-smoke') {
    throw new Error(`unexpected bridge provenance: ${JSON.stringify(payload._pyric)}`);
  }
  console.log(`  ✓ packed @pyric/cli bridge starts, refuses a browser page, lists the exact ${actual.length}-tool contract, and runs an in-process call`);
} finally {
  await step('MCP client close', () => client?.close().catch(() => {}) ?? Promise.resolve());
  await step('server.stop', () => server.stop());
}
BRIDGEJS
(cd "$SDK_FREE_CONSUMER" && PYRIC_RELEASE_CONTRACT="$RELEASE_CONTRACT" node __bridge-smoke.mjs)

# ─── Phase 5: bin checks ───────────────────────────────────────────────
echo ""
echo "━━━ Phase 5: packed CLI smoke ━━━"

check_bin_executable() {
  local bin="$1"
  local consumer="${2:-$SDK_FREE_CONSUMER}"
  local path="$consumer/node_modules/.bin/$bin"
  if [ ! -x "$path" ]; then
    echo "  ✗ $bin — missing or not executable"
    exit 1
  fi
  echo "  ✓ $bin executable"
}

check_bin_executable "pyric"
check_bin_executable "create-pyric" "$WORK/consumer"
PYRIC_BIN="$SDK_FREE_CONSUMER/node_modules/.bin/pyric"
CREATE_PYRIC_BIN="$WORK/consumer/node_modules/.bin/create-pyric"
node "$ROOT/scripts/packed-cli-smoke.mjs" \
  "$PYRIC_BIN" \
  "$WORK/cli-smoke" \
  "$RELEASE_CONTRACT"
node "$ROOT/scripts/packed-mcp-smoke.mjs" \
  "$PYRIC_BIN" \
  "$WORK/mcp-smoke" \
  "$RELEASE_CONTRACT"

node "$ROOT/scripts/packed-resolution-smoke.mjs" "$WORK/consumer" "$SDK_FREE_CONSUMER"

# create-pyric smoke: scaffold a Vite web app into a fresh directory and
# assert the load-bearing files exist (vite.config imports @pyric/cli/vite).
echo "▸ create-pyric smoke"
CREATE_OUT="$WORK/create-smoke-app"
rm -rf "$CREATE_OUT"
"$CREATE_PYRIC_BIN" "$CREATE_OUT"
test -f "$CREATE_OUT/vite.config.ts"
grep -q "@pyric/cli/vite" "$CREATE_OUT/vite.config.ts"
# The scaffolded config lists the `avatars` options as comments, so the plugin
# call spans several lines. Assert the parts rather than one collapsed line.
grep -q "plugins: \[" "$CREATE_OUT/vite.config.ts"
grep -qE "pyric\(\{?" "$CREATE_OUT/vite.config.ts"
test -f "$CREATE_OUT/package.json"
grep -q '"dev": "vite"' "$CREATE_OUT/package.json"
echo "  ✓ create-pyric scaffolds Vite + @pyric/cli/vite"

# create-pyric nextjs smoke: scaffold a Next.js app into a fresh directory and
# assert load-bearing configuration and wrapper imports exist.
echo "▸ create-pyric nextjs smoke"
CREATE_NEXTJS_OUT="$WORK/create-nextjs-smoke-app"
rm -rf "$CREATE_NEXTJS_OUT"
"$CREATE_PYRIC_BIN" "$CREATE_NEXTJS_OUT" --template nextjs --name packed-nextjs
test -f "$CREATE_NEXTJS_OUT/next.config.mjs"
grep -q "@pyric/cli/next" "$CREATE_NEXTJS_OUT/next.config.mjs"
grep -q "withPyric(nextConfig)" "$CREATE_NEXTJS_OUT/next.config.mjs"
test -f "$CREATE_NEXTJS_OUT/package.json"
grep -q '"dev": "pyric sandbox -- next dev"' "$CREATE_NEXTJS_OUT/package.json"
grep -q '"name": "packed-nextjs"' "$CREATE_NEXTJS_OUT/package.json"
grep -q '# packed-nextjs' "$CREATE_NEXTJS_OUT/README.md"
test -f "$CREATE_NEXTJS_OUT/src/app/page.tsx"
test -f "$CREATE_NEXTJS_OUT/src/app/api/status/route.ts"
echo "  ✓ create-pyric scaffolds Next.js + @pyric/cli/next"

# Named chat smoke: prove the packaged asset tree is available to the installed
# bin and stays free of repo/install artifacts and internal package paths.
echo "▸ create-pyric chat smoke"
CREATE_CHAT_OUT="$WORK/create-chat-smoke-app"
rm -rf "$CREATE_CHAT_OUT"
"$CREATE_PYRIC_BIN" "$CREATE_CHAT_OUT" --template chat --name packed-chat
test -f "$CREATE_CHAT_OUT/src/ui/chat/chat-page.tsx"
test -f "$CREATE_CHAT_OUT/src/firebase-messaging-sw.ts"
test -f "$CREATE_CHAT_OUT/functions/index.js"
test -f "$CREATE_CHAT_OUT/test/notification-display.test.ts"
grep -q '"name": "packed-chat"' "$CREATE_CHAT_OUT/package.json"
grep -q '# packed-chat' "$CREATE_CHAT_OUT/README.md"
test ! -e "$CREATE_CHAT_OUT/bun.lock"
test ! -e "$CREATE_CHAT_OUT/scaffold.json"
test ! -e "$CREATE_CHAT_OUT/.pyric"
if grep -R -qE '@inbrowser-(workspace|resumable|firebase)-|node_modules/@inbrowser' "$CREATE_CHAT_OUT/src"; then
  echo "  ✗ chat scaffold contains an internal @inbrowser alias or node_modules import" >&2
  exit 1
fi
echo "  ✓ create-pyric scaffolds the portable chat app"

# Execute the unchanged Functions module through the same packed register
# loader that the Vite plugin injects into its child. The chat template imports
# firebase-admin/messaging, so this catches a packed pyric-admin manifest that
# strips the mapped pyric-admin/messaging subpath even when workspace tests pass.
ln -s "$WORK/consumer/node_modules" "$CREATE_CHAT_OUT/node_modules"
(
  cd "$CREATE_CHAT_OUT"
  PYRIC_SANDBOX="remote:http://127.0.0.1:1" \
    NODE_OPTIONS="--import @pyric/cli/register" \
    node functions/index.js
)
echo "  ✓ packed chat Functions module boots through @pyric/cli/register"

# ─── Phase 5.5: serve smoke (init + serve from the packed bin) ─────────
# The subpath + bin checks above prove imports resolve, but they never boot
# the in-page sandbox runtime. A post-install `pyric sandbox`/bundler break
# (e.g. a dist path the tarball doesn't ship, or an esbuild plugin that can't
# resolve pyric's SDK from node_modules) would pass everything above yet fail
# the moment a user runs serve. This phase scaffolds a fresh app with the
# packed `pyric init`, starts `pyric sandbox` headless on an ephemeral port, and
# probes the readiness endpoint — the one thing that exercises the real serve
# path from the published tarball.
#
# Uses `--template static`: the default `web` template scaffolds a Vite app
# (served by `vite dev`, `hosting.public` → `dist` which doesn't exist until a
# build), so it isn't what `pyric sandbox` consumes. The `static` template is the
# serve-era no-bundler scaffold (a ready `public/` dir) — exactly the path this
# smoke exercises. (The Vite-plugin path is covered by @pyric/cli' own tests.)
echo ""
echo "━━━ Phase 5.5: serve smoke ━━━"
SMOKE="$WORK/serve-smoke"
mkdir -p "$SMOKE"
( cd "$SMOKE" && "$PYRIC_BIN" init --template static --json >/dev/null )
echo "  ✓ pyric init scaffolded a static app from the tarball"

# Start serve in the background. `--json` puts the machine-readable line on
# stdout AND suppresses the browser auto-open (no TTY/CI also suppress it);
# `--port 0` binds an ephemeral port so the gate never collides with a real one.
( cd "$SMOKE" && "$PYRIC_BIN" sandbox --port 0 --json ) > "$SMOKE/serve.out" 2> "$SMOKE/serve.err" &
SERVE_PID=$!

# Poll for the JSON contract line (printed once the server is listening).
SERVE_URL=""
for _ in $(seq 1 80); do
  if [ -s "$SMOKE/serve.out" ]; then
    SERVE_URL=$(head -1 "$SMOKE/serve.out" | jq -r '.url // empty' 2>/dev/null)
    [ -n "$SERVE_URL" ] && break
  fi
  # Bail early if serve died before printing a URL.
  kill -0 "$SERVE_PID" 2>/dev/null || break
  sleep 0.5
done
if [ -z "$SERVE_URL" ]; then
  echo "  ✗ pyric sandbox never reported a ready URL"
  echo "    stderr:"; sed 's/^/      /' "$SMOKE/serve.err"
  exit 1
fi

# Readiness probe: GET /__pyric/init.json must be 200 carrying the live rules
# hash (the documented serve readiness contract).
if ! curl -fsS "$SERVE_URL/__pyric/init.json" 2>/dev/null | jq -e 'has("rulesHash")' >/dev/null; then
  echo "  ✗ GET $SERVE_URL/__pyric/init.json did not return a valid init payload"
  exit 1
fi
echo "  ✓ pyric sandbox booted ($SERVE_URL) and /__pyric/init.json resolved"

kill "$SERVE_PID" 2>/dev/null
wait "$SERVE_PID" 2>/dev/null || true
SERVE_PID=""

# ─── Phase 5.6: runtime smoke (RUN the installed packages, don't just import) ──
# Phases 4/5 prove imports + the bin resolve; this RUNS the asset-dependent code
# paths a bare import() never reaches — the rules grammar (.ohm) and stdlib, the
# sandbox core, the admin SDK ↔ pyric interop, and @pyric/ui's React graph under
# node. A missing copied asset or a broken transitive/peer resolution passes every
# phase above yet fails here, the moment a consumer actually uses the library.
echo ""
echo "━━━ Phase 5.6: runtime smoke ━━━"
cat > "$WORK/consumer/__runtime-smoke.mjs" <<'NODESMOKE'
let failed = false;
const ok = (m) => console.log('  ✓ ' + m);
const bad = (m) => { console.error('  ✗ ' + m); failed = true; };
const GOOD_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{db}/documents {
    match /users/{uid} { allow read, write: if request.auth != null && request.auth.uid == uid; }
  }
}`;

// pyric — rules grammar (FirestoreRules.ohm asset) + sandbox core, no indexedDB.
try {
  const { initializeSandbox } = await import('pyric/sandbox');
  const firestore = await import('pyric/firestore');
  const { getFirestore } = firestore;
  const { inspect, seedDocuments, setRules, snapshotDocuments } = await import('pyric/sandbox/firestore');
  const { firestoreRules, lint } = await import('pyric/rules');
  // firestoreRules() compiles the source — throws if the grammar asset is
  // missing, so a successful construct proves the .ohm asset shipped.
  const ruleset = firestoreRules(GOOD_RULES);
  const issues = lint(GOOD_RULES);
  if (!Array.isArray(issues)) throw new Error('tolerant lint did not return an issues array');
  const sim = ruleset.simulate([
    { description: 'owner reads own doc', expectation: 'ALLOW', method: 'get', path: 'users/alice', auth: { uid: 'alice' } },
  ]);
  if (sim.passed !== 1) throw new Error('simulate did not pass the owner case (grammar/simulator asset missing?)');
  const sandbox = initializeSandbox();
  getFirestore(sandbox);
  setRules(sandbox, GOOD_RULES);
  seedDocuments(sandbox, { 'users/alice': { role: 'owner' } });
  const inspected = inspect(sandbox);
  if (snapshotDocuments(sandbox)['users/alice']?.role !== 'owner') {
    throw new Error('packed sandbox/firestore seed did not reach snapshotDocuments()');
  }
  if (inspected.documents.totalCount !== 1) {
    throw new Error('packed sandbox/firestore inspect did not observe the seeded document');
  }
  if ('sandbox' in firestore) {
    throw new Error('pyric/firestore still exposes the removed sandbox controls');
  }
  ok(`pyric: rules simulation + sandbox/firestore controls + inspect ran (issues=${issues.length})`);
} catch (e) { bad('pyric runtime: ' + (e?.message ?? e)); }

// pyric-admin — admin SDK ↔ pyric interop (resolves firebase-admin transitively).
try {
  const { initializeSandbox } = await import('pyric/sandbox');
  const { getFirestore } = await import('pyric-admin/firestore');
  const db = getFirestore(initializeSandbox().withAuth(null));
  await db.doc('items/smoke').set({ ok: true });
  const snap = await db.doc('items/smoke').get();
  if (!snap.exists || snap.data()?.ok !== true) {
    throw new Error('getFirestore(sandbox.withAuth(null)) round-trip failed');
  }
  ok('pyric-admin: getFirestore(sandbox.withAuth(null)) read/write round-trip passed (admin SDK + pyric interop)');
} catch (e) { bad('pyric-admin runtime: ' + (e?.message ?? e)); }

// @pyric/ui — the React component graph loads under node (peer deps resolved).
try {
  const ui = await import('@pyric/ui/primitives');
  const fns = Object.keys(ui).filter((k) => typeof ui[k] === 'function');
  if (fns.length === 0) throw new Error('no component functions exported');
  ok(`@pyric/ui/primitives loaded under node (${fns.length} component exports; React peer resolved)`);
} catch (e) { bad('@pyric/ui runtime: ' + (e?.message ?? e)); }

if (failed) { console.error('runtime smoke: FAIL'); process.exit(1); }
console.log('  ✓ runtime smoke OK — all packages run from the installed tarballs');
NODESMOKE
( cd "$WORK/consumer" && node __runtime-smoke.mjs )

# ─── Phase 5.7: module-system contract (pins the ESM-only + subpath-only API) ──
# The library is ESM-only and subpath-only BY DESIGN (plans/packaging-hardening.md
# section 4). Pin both so a future exports-map edit can't silently add a CJS/`require`
# entry or a root export without this failing. Asserted from the INSTALLED package:
#   - ESM import of a subpath RESOLVES (the supported path works);
#   - require() of that subpath FAILS — the exports map offers no `require`/`default`
#     condition, so CJS resolution is refused (the ESM-only contract);
#   - a BARE `pyric` specifier FAILS both ways — there is no `.` root export.
echo ""
echo "━━━ Phase 5.7: module-system contract (ESM-only, subpath-only) ━━━"
cat > "$WORK/consumer/__contract.mjs" <<'NODECONTRACT'
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
let failed = false;
const ok = (m) => console.log('  ✓ ' + m);
const bad = (m) => { console.error('  ✗ ' + m); failed = true; };
// Resolution-level refusals we accept as "ESM-only / not exported".
const REFUSED = new Set(['ERR_PACKAGE_PATH_NOT_EXPORTED', 'ERR_REQUIRE_ESM']);

// 1. The supported path: ESM import of a subpath resolves.
try { await import('pyric/firestore'); ok('import("pyric/firestore") resolves (supported ESM path)'); }
catch (e) { bad('import("pyric/firestore") should resolve but threw ' + (e?.code ?? e)); }

// 2. ESM-only: require() of that same subpath is refused (no require/default cond).
try { require('pyric/firestore'); bad('require("pyric/firestore") unexpectedly succeeded — ESM-only contract broken'); }
catch (e) { REFUSED.has(e?.code) ? ok('require("pyric/firestore") refused (' + e.code + ') — ESM-only enforced') : bad('require("pyric/firestore") threw unexpected ' + e?.code); }

// 3. Subpath-only: a bare specifier has no "." root export, either way.
try { await import('pyric'); bad('import("pyric") unexpectedly resolved — expected no root export'); }
catch (e) { e?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' ? ok('import("pyric") refused — no root export (subpath-only)') : bad('import("pyric") threw unexpected ' + e?.code); }
try { require('pyric'); bad('require("pyric") unexpectedly succeeded — expected no root export'); }
catch (e) { e?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' ? ok('require("pyric") refused — no root export (subpath-only)') : bad('require("pyric") threw unexpected ' + e?.code); }

if (failed) { console.error('module-system contract: FAIL'); process.exit(1); }
console.log('  ✓ module-system contract OK — ESM-only + subpath-only hold');
NODECONTRACT
( cd "$WORK/consumer" && node __contract.mjs )

# ─── Phase 6: export artifacts + cleanup on success ───────────────────
echo ""
echo "━━━ Phase 6: cleanup ━━━"
if [ -n "${PYRIC_PACKAGING_ARTIFACT_DIR:-}" ]; then
  mkdir -p "$PYRIC_PACKAGING_ARTIFACT_DIR"
  cp "$TARBALL_RULES" "$TARBALL_PYRIC" "$TARBALL_PYRIC_ADMIN" "$TARBALL_CREATE_PYRIC" \
    "$TARBALL_PYRIC_CLI" "$TARBALL_UI" "$TARBALL_LIVE" "$PYRIC_PACKAGING_ARTIFACT_DIR/"
  echo "  ✓ exported the seven proven tarballs to $PYRIC_PACKAGING_ARTIFACT_DIR"
fi
rm -rf "$WORK"

trap - ERR
echo ""
echo "✓ packaging gate PASS — all 5 packages pack, install, and resolve every advertised subpath."
