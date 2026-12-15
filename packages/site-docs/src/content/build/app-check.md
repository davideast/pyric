---
title: "App Check"
group: "Build"
navLabel: "App Check"
order: 85
description: "Local Firebase App Check token minting, Admin verification, limited-use replay tracking, and metadata-only observability."
---

# App Check

Pyric mirrors both the Web (`pyric/app-check`) and Admin (`pyric-admin/app-check`) App Check SDKs inside the local sandbox. Tokens minted on either plane share the sandbox JWT signing key so `verifyToken()` works end-to-end across client, worker, and server code with zero outbound network requests.

## Client & Admin APIs

Standard Web modular entry points swap `firebase/app-check` to `pyric/app-check`:

```ts
import { initializeApp } from 'pyric/app';
import {
  ReCaptchaV3Provider,
  getLimitedUseToken,
  getToken,
  initializeAppCheck,
} from 'pyric/app-check';

const app = initializeApp({
  apiKey: 'demo',
  projectId: 'demo-app',
  appId: '1:123456789012:web:abc123',
});

const appCheck = initializeAppCheck(app, {
  provider: new ReCaptchaV3Provider('demo-site-key'),
});

const { token } = await getToken(appCheck);
const limited = await getLimitedUseToken(appCheck);
```

On the server side, `pyric-admin/app-check` implements `createToken()` and `verifyToken(token, { consume })`. Consumed limited-use token identifiers persist across sandbox snapshots, IndexedDB, and hosted SQLite restarts.

> Note: Sandbox tokens are signed with a local development key (`RS256` header shape) and are **not** a production security boundary.

## Metadata-Only Observability

Pyric records every actual token mint (never cache hits), verification, rejection, consumption, replay rejection, and clear on the unified sandbox event stream under `service: 'app_check'`, displayed as **App Check** in the Runtime Chip, Home Activity, Action Center, and Traffic.

Minted token metadata is stored in a bounded **256-entry ring buffer** per sandbox containing only `appId`, `projectId`, `jti`, `limitedUse`, `iat`, `exp`, and `issuedBy` (`'client' | 'admin' | 'worker'`). **Raw signed JWT strings are never stored in observability records or returned by CLI/MCP tools**; if a legacy token without a `jti` claim is consumed, `consumed` returns a truncated SHA-256 redaction marker instead of the token.

## CLI & MCP Inspection

Both hyphenated (`pyric app-check ...`) and canonical underscore (`pyric app_check ...`) prefixes are accepted:

```bash
# Counts of active, expired, limited-use, and consumed tokens plus distinct app IDs
pyric app-check status --json

# Metadata-only list of minted tokens (newest first, optional filters)
pyric app-check tokens --appId 1:123456789012:web:abc123 --includeExpired false --limit 20 --json

# Consumed limited-use token IDs (jti values; raw JWTs are redacted)
pyric app-check consumed --json

# Clear a single consumed token ID or explicitly clear all
pyric app-check clearConsumed --tokenId <jti>
pyric app-check clearConsumed --all
```

In MCP clients, use the `app_check` service tool (`status`, `tokens`, `consumed`, `clearConsumed`) or the `manage_app_check` discriminator tool. `clearConsumed` is classified as `effect: 'write'` and requires either `tokenId` or explicit `all: true`.

In Pyric Studio, open the **App Check** tab (`/__pyric/ui/app-check`) to inspect minted token metadata across apps, review consumed limited-use token identifiers and clear single or all entries inline, watch live verification and rejection activity, and check local enforcement and debug-mode posture without exposing raw JWT strings.

## Live Mode

Under `@pyric/live`, `firebase/app-check` is served directly from your installed Firebase SDK so real attestation tokens reach your project; `firebase-admin/app-check` calls are checked against the host project gate and never leak cross-project requests.

Per-feature support is tracked on the [App Check conformance page](app-check-compat.md).
