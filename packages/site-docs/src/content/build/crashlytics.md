---
title: "Capture Firebase Crashlytics locally"
navLabel: "Crashlytics"
group: "Build"
section: ""
order: 80
description: "Capture Firebase Crashlytics errors, breadcrumbs, and logs in Pyric's zero-egress local broker, then inspect and clear per-app state from the CLI, MCP, or Studio."
---

# Capture Firebase Crashlytics locally

Keep using `firebase/crashlytics` and its framework adapters unchanged during development. Pyric routes calls to an in-memory, persisted local broker (`CrashlyticsBroker`) with zero network egress to `clienttelemetry.googleapis.com` or any other off-machine endpoint.

> **Upstream preview status and Node version.** Web Crashlytics (`@firebase/crashlytics@0.2.1`, shipped inside `firebase@13.5.0`) is an upstream Firebase public preview. `firebase@13.5.0` declares `engines.node >= 24.12`; `pyric` keeps `engines.node >= 22` so Node 22 apps that do not import Crashlytics continue installing cleanly, while apps installing `firebase@13.5.0` for Web Crashlytics should run Node 24.12 or newer.

## Web API surface

The `pyric/crashlytics` mirror exposes all 14 public Web SDK runtime exports from `@firebase/crashlytics@0.2.1`:

| Subpath | Key Exports | Role |
| :--- | :--- | :--- |
| `pyric/crashlytics` | `getCrashlytics`, `log`, `recordError`, `flush`, `breadcrumbs`, `all`, `documentLoads`, `fetchRequests`, `lifecycleEvents`, `navigationTimings`, `routeChanges`, `userActions`, `webVitals`, `xhrRequests` | Local Crashlytics telemetry broker and breadcrumb instrumentations |

```ts
import { initializeApp } from 'firebase/app';
import {
  breadcrumbs,
  flush,
  getCrashlytics,
  log,
  recordError,
} from 'firebase/crashlytics';

const app = initializeApp({
  projectId: 'demo-app',
  appId: '1:100000000000:web:abcdef123456',
});

const crashlytics = getCrashlytics(app, {
  appVersion: '1.0.0',
  region: 'us-central1',
  features: [breadcrumbs()],
});

log(crashlytics, 'checkout-started', { step: 1 });
recordError(crashlytics, new RangeError('card-declined'), { retryable: true });
await flush(crashlytics);
```

Methods such as `setUserId` and `setCustomKey` belong to native Android, iOS, and Flutter Crashlytics SDKs rather than the Web `@firebase/crashlytics@0.2.1` entry point. When native clients connect to the same Pyric host, their `userId` and `customKeys` values still appear in `inspect` and in Studio.

## Framework adapters

Pyric also mirrors all four official Web framework subpaths locally:

- `firebase/crashlytics/react`
- `firebase/crashlytics/next-navigation`
- `firebase/crashlytics/react-router`
- `firebase/crashlytics/angular`

Off-machine `endpointUrl` overrides passed to `getCrashlytics(app, options)` are refused before any network call can leave the machine. Only loopback URLs and relative sandbox paths are permitted.

## Inspect, page, export, and clear captured state

Reports and logs are each kept in a bounded **256-entry ring buffer per app by default** (`unsentReports` shares the per-app report cap). You can raise or lower those per-app caps between `1` and `2048` with `setRetention` while keeping memory strictly bounded. Eviction counts and custom retention caps persist across sandbox checkpoints and host restarts.

From the CLI:

```bash
# List and search apps with Crashlytics state (supports --query, --limit, --offset, --cursor)
pyric crashlytics list --json
pyric crashlytics list --query ios --limit 20

# Inspect and page reports, unsent queue, breadcrumbs, attributes, and logs
pyric crashlytics inspect --appId 1:100000000000:web:abcdef123456 --json
pyric crashlytics inspect --fatalOnly --limit 50 --bucket reports
pyric crashlytics inspect --bucket reports --limit 50 --cursor before:crash-42
pyric crashlytics inspect --query "TypeError" --platform web --limit 25

# Adjust bounded per-app retention caps (1..2048)
pyric crashlytics setRetention --reportsCap 512 --logsCap 512

# Export versioned crash payload JSON to stdout (pipe-safe) or a file with --out
pyric crashlytics export --appId 1:100000000000:web:abcdef123456 --out crash-report.json
pyric crashlytics export --reportId crash-42 --out single-crash.json
pyric crashlytics export --all --fatalOnly | jq '.apps[].counts'

# Clear one app (or pass --all to clear every app)
pyric crashlytics clear --appId 1:100000000000:web:abcdef123456
pyric crashlytics clear --appId 1:100000000000:web:abcdef123456 --scope logs
pyric crashlytics clear --all

# Toggle collection (false queues new Web and native errors in unsentReports)
pyric crashlytics setCollectionEnabled --appId 1:100000000000:web:abcdef123456 --enabled false
pyric crashlytics setCollectionEnabled --appId 1:100000000000:web:abcdef123456 --enabled true

# Flush queued unsent reports into sent reports, or drop them without sending
pyric crashlytics sendUnsentReports --appId 1:100000000000:web:abcdef123456
pyric crashlytics deleteUnsentReports --appId 1:100000000000:web:abcdef123456
```

When exactly one app has recorded state, `pyric crashlytics inspect`, `export`, `setCollectionEnabled`, `sendUnsentReports`, and `deleteUnsentReports` auto-select it. When multiple apps exist, they ask for an explicit `--appId` (or `--all` on `export`/`clear`) so callers never act on the wrong app silently. `inspect` returns `before:<reportId>` cursors for reports and unsent queues so paging stays stable while new errors arrive, and `offset:<n>` cursors for logs and `list`. Clearing preserves non-default `appVersion`, `region`, and `collectionEnabled` configuration.

From MCP, use the `crashlytics` service tool (`list`, `inspect`, `export`, `setRetention`, `clear`, `setCollectionEnabled`, `sendUnsentReports`, `deleteUnsentReports`) or the `manage_crashlytics` intent tool (`list`, `inspect`, `export`, `set_retention`, `clear`, `set_collection_enabled`, `send_unsent_reports`, `delete_unsent_reports`).

In Pyric Studio, open the **Crashlytics** tab (`/__pyric/ui/crashlytics`) to switch apps, filter and search across retained history, load older pages on demand with cursor paging, adjust per-app retention caps (`256`-`2048`) and inspect eviction counts in **App details**, download app-level or single-report JSON payloads with zero egress, toggle `collectionEnabled`, send or delete queued reports from the **Unsent** tab, and clear per-app buffers inline. Mutating Crashlytics operations also stream into Studio's **Activity** feed and **Traffic** view as typed `service_mutation` events.

## Live mode and zero egress

Under `@pyric/live`, `firebase/crashlytics` and its four framework subpaths default to a local zero-egress no-op so development crashes are never shipped to Google while observing live Firestore, Auth, Realtime Database, or Storage traffic. Pass `--telemetry=refuse` (or `telemetry: 'refuse'`) to restore strict refusal, or opt into real production telemetry explicitly with `passThrough: ['firebase/crashlytics']`.

Per-feature support is tracked on the [Crashlytics conformance page](crashlytics-compat.md).
