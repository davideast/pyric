#!/usr/bin/env bun
/**
 * Guardrails 1 & 2 — Canonical service-catalog completeness & no-black-hole gate.
 *
 * Cross-checks `packages/conformance/service-catalog.ts` against:
 *   - `SDK_MODULES` (`packages/cli/src/serve/firebase-module-swap.ts`)
 *   - `servedServices` (`packages/cli/scripts/generate-served-availability.ts`)
 *   - `SERVICE_EVENT_RECORDS` (`packages/pyric/src/sandbox/types/service-event-records.ts`)
 *   - `TOOLS` / `METHODS` (`packages/cli/src/bridge/surface/methods/registry.ts`)
 *   - `ROUTES` (`packages/studio/src/shell/routes.ts`)
 *   - `SERVICE_LABELS` (`packages/cli/src/serve/runtime/service-presentation.ts`)
 *   - `packages/site-docs/src/content/build/<slug>.md`
 *   - `packages/live` (`LIVE_ROW_SPECIFIERS`, `TELEMETRY_SPECIFIERS`, `PASS_THROUGH_CANDIDATES`)
 *   - `packages/conformance/entry-path/<id>.ts` for every non-deferred Web service
 *
 * Usage: bun run packages/conformance/src/service-catalog-gate.ts [--json]
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SERVICE_CATALOG, SERVICE_TIER_RANK, type ServiceCatalogEntry } from '../service-catalog.ts';
import { listEntryPathProgramFiles } from '../entry-path/load.ts';
import { SDK_MODULES } from '../../cli/src/serve/firebase-module-swap.ts';
import { servedServices } from '../../cli/scripts/generate-served-availability.ts';
import { SERVICE_EVENT_RECORDS } from '../../pyric/src/sandbox/types/service-event-records.ts';
import { METHODS } from '../../cli/src/bridge/surface/methods/registry.ts';
import { serviceLabel } from '../../cli/src/serve/runtime/service-presentation.ts';
import { LIVE_ROW_SPECIFIERS } from '../../live/src/row-specifiers.ts';
import { PASS_THROUGH_CANDIDATES, TELEMETRY_SPECIFIERS } from '../../live/src/refusal.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..', '..');
const BUILD_DOCS_DIR = join(REPO_ROOT, 'packages/site-docs/src/content/build');
const STUDIO_ROUTES_FILE = join(REPO_ROOT, 'packages/studio/src/shell/routes.ts');

function readStudioRouteIds(): Set<string> {
  const source = readFileSync(STUDIO_ROUTES_FILE, 'utf8');
  const ids = new Set<string>();
  for (const match of source.matchAll(/^\s*id:\s*'([a-z0-9-]+)'/gm)) {
    if (match[1]) ids.add(match[1]);
  }
  return ids;
}

export function validateServiceCatalog(
  catalog: readonly ServiceCatalogEntry[] = SERVICE_CATALOG,
): string[] {
  const problems: string[] = [];
  const seenIds = new Set<string>();
  const seenWeb = new Map<string, string>();
  const sdkModuleSet = new Set<string>(SDK_MODULES);
  const servedSet = new Set<string>(servedServices);
  const eventKeys = new Set<string>(Object.keys(SERVICE_EVENT_RECORDS));
  const methodKeys = new Set<string>(METHODS.map((m) => `${m.tool}.${m.method}`));
  const routeIds = readStudioRouteIds();
  const entryPathIds = new Set<string>(listEntryPathProgramFiles().map((f) => f.name));
  const liveRowSet = new Set<string>(LIVE_ROW_SPECIFIERS.map(([spec]) => spec));
  const telemetrySet = new Set<string>(TELEMETRY_SPECIFIERS);
  const passThroughSet = new Set<string>(PASS_THROUGH_CANDIDATES);

  for (const entry of catalog) {
    if (seenIds.has(entry.id)) {
      problems.push(`service-catalog: duplicate service id '${entry.id}'`);
    }
    seenIds.add(entry.id);

    for (const spec of entry.webSpecifiers) {
      const owner = seenWeb.get(spec);
      if (owner !== undefined) {
        problems.push(`service-catalog: '${spec}' claimed by both '${owner}' and '${entry.id}'`);
      }
      seenWeb.set(spec, entry.id);
      if (!sdkModuleSet.has(spec)) {
        problems.push(`${entry.id}: webSpecifier '${spec}' is not in SDK_MODULES`);
      }
    }

    // Served availability sync.
    if (entry.servedAvailabilityId !== undefined) {
      if (!servedSet.has(entry.servedAvailabilityId)) {
        problems.push(
          `${entry.id}: servedAvailabilityId '${entry.servedAvailabilityId}' missing from generate-served-availability.ts servedServices`,
        );
      }
    } else if (entry.tier !== 'deferred' && entry.webSpecifiers.length > 0) {
      problems.push(`${entry.id}: non-deferred Web service must declare servedAvailabilityId`);
    }

    // Event vocabulary sync.
    if (entry.events === 'required') {
      if (!entry.eventServiceKey) {
        problems.push(`${entry.id}: events === 'required' requires eventServiceKey`);
      } else if (!eventKeys.has(entry.eventServiceKey)) {
        problems.push(
          `${entry.id}: eventServiceKey '${entry.eventServiceKey}' missing from SERVICE_EVENT_RECORDS`,
        );
      }
    }

    // CLI/MCP method sync.
    for (const key of entry.readSurfaces.cliMcp) {
      if (!methodKeys.has(key)) {
        problems.push(`${entry.id}: cliMcp method '${key}' missing from METHOD_RECORDS`);
      }
    }
    if (entry.readSurfaces.clearMethod !== undefined && !methodKeys.has(entry.readSurfaces.clearMethod)) {
      problems.push(
        `${entry.id}: clearMethod '${entry.readSurfaces.clearMethod}' missing from METHOD_RECORDS`,
      );
    }

    // Studio route sync.
    if (entry.readSurfaces.studioRoute !== undefined && !routeIds.has(entry.readSurfaces.studioRoute)) {
      problems.push(
        `${entry.id}: studioRoute '${entry.readSurfaces.studioRoute}' missing from packages/studio/src/shell/routes.ts`,
      );
    }

    // Runtime Chip label sync.
    if (entry.readSurfaces.runtimeChip) {
      const keys = entry.readSurfaces.runtimeChipKeys ?? [entry.id];
      for (const key of keys) {
        if (serviceLabel(key) === key) {
          problems.push(
            `${entry.id}: runtimeChip key '${key}' has no label in SERVICE_LABELS (service-presentation.ts)`,
          );
        }
      }
    }

    // Authored docs page sync.
    if (entry.readSurfaces.docsSlug !== undefined) {
      const docPath = join(BUILD_DOCS_DIR, `${entry.readSurfaces.docsSlug}.md`);
      if (!existsSync(docPath)) {
        problems.push(
          `${entry.id}: docsSlug '${entry.readSurfaces.docsSlug}' missing file packages/site-docs/src/content/build/${entry.readSurfaces.docsSlug}.md`,
        );
      }
    }

    // Live-mode policy sync against packages/live.
    const refusedSpecs = new Set(entry.liveRefusedSpecifiers ?? []);
    for (const spec of entry.webSpecifiers) {
      if (refusedSpecs.has(spec)) {
        if (liveRowSet.has(spec) || passThroughSet.has(spec)) {
          problems.push(`${entry.id}: live-refused '${spec}' unexpectedly appears in live rows or passThrough`);
        }
        continue;
      }
      if (entry.liveMode === 'observed-row' && !liveRowSet.has(spec)) {
        problems.push(`${entry.id}: liveMode 'observed-row' specifier '${spec}' missing from LIVE_ROW_SPECIFIERS`);
      } else if (entry.liveMode === 'noop-local') {
        if (!telemetrySet.has(spec)) {
          problems.push(`${entry.id}: liveMode 'noop-local' specifier '${spec}' missing from TELEMETRY_SPECIFIERS`);
        }
        if (!passThroughSet.has(spec)) {
          problems.push(`${entry.id}: liveMode 'noop-local' specifier '${spec}' must remain in PASS_THROUGH_CANDIDATES`);
        }
      } else if (entry.liveMode === 'pass-through-only' && !passThroughSet.has(spec)) {
        problems.push(
          `${entry.id}: liveMode 'pass-through-only' specifier '${spec}' missing from PASS_THROUGH_CANDIDATES`,
        );
      }
    }

    // Entry-path coverage for every non-deferred Web service.
    if (entry.tier !== 'deferred' && entry.webSpecifiers.length > 0) {
      if (entry.entryPathId !== undefined) {
        if (!entryPathIds.has(entry.entryPathId)) {
          problems.push(
            `${entry.id}: entryPathId '${entry.entryPathId}' missing packages/conformance/entry-path/${entry.entryPathId}.ts`,
          );
        }
      } else if (!entry.entryPathExemption) {
        problems.push(
          `${entry.id}: non-deferred Web service must have packages/conformance/entry-path/<id>.ts or entryPathExemption`,
        );
      }
    }

    // Guardrail 2 — No-black-hole invariants.
    const rank = SERVICE_TIER_RANK[entry.tier];
    if (rank >= SERVICE_TIER_RANK['cli-observable'] && entry.storesState) {
      if (entry.readSurfaces.cliMcp.length === 0) {
        problems.push(`${entry.id}: stateful '${entry.tier}' service must expose non-empty readSurfaces.cliMcp`);
      }
      if (!entry.readSurfaces.docsSlug) {
        problems.push(`${entry.id}: stateful '${entry.tier}' service must declare readSurfaces.docsSlug`);
      }
    }
    if (entry.hasRetentionCap && !entry.readSurfaces.clearMethod) {
      problems.push(`${entry.id}: hasRetentionCap === true requires readSurfaces.clearMethod`);
    }
    if (entry.tier === 'complete' && entry.storesState) {
      if (entry.events !== 'required' && entry.id !== 'firestore') {
        problems.push(`${entry.id}: stateful 'complete' service requires events: 'required'`);
      }
      if (!entry.readSurfaces.studioRoute && !entry.readSurfaces.studioExemption) {
        problems.push(`${entry.id}: 'complete' service requires studioRoute or explicit studioExemption`);
      }
      if (!entry.readSurfaces.runtimeChip) {
        problems.push(`${entry.id}: stateful 'complete' service requires runtimeChip: true`);
      }
      if (entry.liveMode === 'refused') {
        problems.push(`${entry.id}: 'complete' service cannot have liveMode: 'refused'`);
      }
    }
  }

  // Every SDK_MODULES specifier must be cataloged.
  for (const spec of SDK_MODULES) {
    if (!seenWeb.has(spec)) {
      problems.push(`SDK_MODULES specifier '${spec}' is missing from packages/conformance/service-catalog.ts`);
    }
  }

  // Every servedServices entry must be owned by a catalog entry.
  const catalogServed = new Set(
    catalog.map((e) => e.servedAvailabilityId).filter((v): v is string => v !== undefined),
  );
  for (const svc of servedServices) {
    if (!catalogServed.has(svc)) {
      problems.push(`servedServices entry '${svc}' is missing from packages/conformance/service-catalog.ts`);
    }
  }

  // Every SERVICE_EVENT_RECORDS key must be claimed by a catalog entry.
  const catalogEvents = new Set(
    catalog.map((e) => e.eventServiceKey).filter((v): v is string => v !== undefined),
  );
  for (const key of eventKeys) {
    if (!catalogEvents.has(key)) {
      problems.push(`SERVICE_EVENT_RECORDS key '${key}' is missing from packages/conformance/service-catalog.ts`);
    }
  }

  return problems;
}

if (import.meta.main) {
  const problems = validateServiceCatalog();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ services: SERVICE_CATALOG.length, problems }, null, 2));
  } else {
    console.log('# Service catalog completeness gate\n');
    console.log(`Services cataloged: ${SERVICE_CATALOG.length}`);
    console.log(`SDK_MODULES covered: ${SDK_MODULES.length}`);
    console.log(`Problems: ${problems.length}`);
    for (const p of problems) console.error(`  x ${p}`);
    if (problems.length === 0) {
      console.log('\n✓ Service catalog matches every runtime, CLI/MCP, Studio, docs, live, and entry-path seam.');
    }
  }
  process.exit(problems.length === 0 ? 0 : 1);
}
