# PR #219 Salvage Disposition Inventory

Final asset accounting for PR #219 (closed unmerged on 2026-07-17) under epic #307 and integration checkpoint #314.

## Final disposition

PR #219 is already closed unmerged (2026-07-17). Every valuable asset has been recovered into current source, superseded by authoritative implementations on `main`, or intentionally rejected with a factual reason below. No remaining content needs to be merged or reopened from PR #219.

## Asset inventory

| PR #219 asset | Disposition | Current source on `main` and rationale |
|---|---|---|
| `docs/site-rewrite/WRITING-BRIEF.md` | Recovered | Committed at `docs/site-rewrite/WRITING-BRIEF.md` and governs workflow docs voice and headings (#313). |
| `docs/site-rewrite/MESSAGING.md` | Superseded | Superseded by the Local-to-Production Workflow framing in `README.md`, `packages/site-docs/src/content/overview.md`, and `docs/site-rewrite/HIERARCHY.md` (#308, #312). |
| `docs/site-rewrite/content/**` (guide rewrites) | Superseded | Superseded by the live Astro content collection under `packages/site-docs/src/content/` (`get-started/`, `build/`, `observe/`, `secure/`, `ship/`, `agent/`, `trust/`, `reference/`) (#312, #313). Stale PR #219 tool counts (23 tools), commands, and removed routes were intentionally left behind. |
| `packages/site-docs/scripts/port-content.ts` and `packages/site-docs/src/content/docs/**` (copied guide + admin reference snapshots) | Intentionally rejected / Superseded | Replaced by native Astro content loaders (`packages/site-docs/src/lib/loaders/conformance.ts`, `packages/site-docs/src/lib/loaders/api-reference.ts`) and build-time link validation (`packages/site-docs/src/lib/remark-doc-links.ts`), eliminating duplicated committed copies. |
| Proportional status bar design and conformance styles | Recovered | Recovered in `packages/site-docs/src/styles/conformance.css`, `packages/site-docs/src/lib/compat-tables.ts`, and `packages/conformance/src/decision-summary.ts` (#311, #314). |
| Conformance generator (`packages/conformance/src/generate-docs.ts`) collapsing five statuses into four and dropping `bug` | Intentionally rejected | Current generator (`packages/conformance/src/generate-docs.ts`, `packages/conformance/src/decision-summary.ts`, `packages/conformance/src/behavior-split.ts`) keeps all five statuses distinct (`conforms`, `diverged-documented`, `bug`, `unsupported`, `unverified`) and splits capture-proven rows from self-tested rows. |
| Committed generated `packages/pyric/docs/*/COMPAT.md` and `packages/pyric/docs/conformance/SCORES.md` | Superseded | Replaced by ephemeral build-time projection into `@pyric/cli/conformance/docs` (`packages/conformance/src/docs-projection.ts`, `packages/conformance/src/generate-projections.ts`) so generated conformance docs cannot drift from hand edits. |
| Surface definitions and registries (`packages/conformance/surfaces/*.ts`, `packages/conformance/registry/*.ts`) | Superseded | Superseded by the live public-API census (`packages/conformance/src/surface-census.ts`), `packages/conformance/surfaces/`, and `packages/conformance/registry/` covering Web, Admin, Rules, Functions, and native SDK surfaces (#309). |
| Conformance narrative (`how-we-know-it-matches-firebase.md`) | Recovered / Superseded | Authored at `packages/site-docs/src/content/trust/how-we-know-it-matches-firebase.md` and `packages/site-docs/src/content/trust/versioning-and-compatibility.md` (#310). |
| Mechanical TypeDoc API reference pipeline (`scripts/gen-api-docs.ts`) | Superseded | Superseded by `packages/site-docs/src/lib/api-reference.ts` and `packages/site-docs/src/lib/loaders/api-reference.ts`. |
| `packages/site-docs/public/pyric-logo.svg` | Recovered | Present at `packages/site-docs/public/pyric-logo.svg`. |
| Stale PR #219 `firebase.json` redirects and `package.json` script renames | Intentionally rejected | Site routing and package scripts evolved for the unified Astro + Studio build (`packages/site-docs/astro.config.mjs`, `scripts/build.sh`). |
