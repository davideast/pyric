# Referee: pyric's own attack surface

Pyric's dev server, worker bridge, MCP tools, and Node host accept inputs
that pyric does not control: HTTP and WebSocket traffic from any page the
developer's browser opens, bridge and worker frames, MCP tool calls composed by
an agent, and modules or child processes loaded in Node. Production Firebase has
no answer for pyric's own trust boundaries. Their referee is the entry-point
contract below, backed by accepted ADRs (`docs/decisions/0022-swap-or-stop.md`,
`docs/decisions/0023-pure-swap-or-stop-baseline.md`,
`docs/decisions/0024-faithful-observation-records.md`) and the codebase's own
guards, plus `proposed` clauses held for owner sign-off before hunting.

## 1. Verified surface map

Every path and symbol below is verified on `main`. Check the current tree before
adding new targets; do not assume unverified filenames.

### Dev server, Vite/Next guards, and HTTP boundaries (`packages/cli/src/`)

- **Static & hosting server (`serve/server.ts`, `serve/hosting-ignore.ts`):**
  `startStaticServer`, `resolveStaticPath`, `resolveStaticFile`,
  `resolveHostingFile`, `isHostingIgnoredPathname`, `isHostingIgnoredRealFile`.
- **Loopback, origin, and policy guards (`serve/loopback-guard.ts`,
  `serve/guard-policy.ts`, `serve/forwarded-proxy.ts`,
  `serve/host-pattern.ts`):** `isAllowedHost`, `isAllowedOrigin`,
  `isAllowedOriginOnPorts`, `isSameOrigin`, `isForeignFetchSite`,
  `isAllowedUpgrade`, `isAllowedSessionToken`, `isAllowedLoopbackRequest`,
  `canBootstrapHtmlSession`, `timingSafeTokenMatch`, `createGuardPolicy`,
  `evaluateGuard`, `isAdmittedPeer`, `isTrustedProxyPeer`,
  `effectiveRequestScheme`, `effectiveForwardedHost`, `resolveRequestHostContext`,
  `parseHostHeader`, `parseAllowedHostEntry`, `parseAllowedHostsStrict`.
- **Namespace router & guards (`serve/namespace.ts`,
  `serve/namespace-guards.ts`):** `createPyricNamespace`,
  `evaluateNamespaceSurface`, `guardAvatarLoopback`, `guardSdkRequest`,
  `canBootstrapSdkSession`, `remotePeerInitPayload`,
  `unauthenticatedInitPayload`.
- **Reserved `/__pyric/` routes (`serve/`):**
  - `beacon-route.ts` (`handleBeacon`, `BEACON_BODY_LIMIT_BYTES`)
  - `activity-route.ts` (`handleActivity`, `ACTIVITY_BODY_LIMIT_BYTES`)
  - `index-config-route.ts` (`handleIndexConfig`)
  - `threshold-config-route.ts` (`handleThresholdConfig`)
  - `rate-capture-route.ts` (`handleRateCaptures`,
    `RATE_CAPTURE_BODY_LIMIT_BYTES`) and `rate-capture-store.ts`
    (`createRateCaptureStore`)
  - `denial-route.ts` (`handleDenials`, `DENIAL_BODY_LIMIT_BYTES`,
    `formatDenialBlock`)
  - `state-capture-route.ts` (`handleState`, `handleStateObject`,
    `handleCapture`, `STATE_BODY_LIMIT_BYTES`, `CAPTURE_BODY_LIMIT_BYTES`) and
    `state-file.ts` (`parseStateFile`, `objectFileIn`)
  - `diagnostics.ts` (`createDiagnostics`)
  - `unlock-route.ts` (`createUnlockHandler`, `validateUnlockNextPath`,
    `buildUnlockRedirectPath`, `UNLOCK_PATH`, `LOGOUT_PATH`)
  - `assets/avatar-route.ts` (`handleAvatar`, `avatarUidFromPath`) and
    `untrusted-content-headers.ts` (`untrustedContentHeaders`)
  - `studio/routes.ts` (`createStudioRoutes`,
    `STUDIO_WORKSPACE_BODY_LIMIT_BYTES`, `STUDIO_PROJECT_BODY_LIMIT_BYTES`),
    `studio/disk-workspace.ts` (`diskWorkspace`, `resolveWorkspacePath`),
    `studio/disk-project-store.ts` (`diskProjectStore`), and
    `project-secret-paths.ts` (`isPyricStateOrEnvPath`, `isProjectSecretPath`)
  - `hosted/storage-byte-route.ts` (`createStorageByteRoute`),
    `hosted/method-protocol.ts` (`HOSTED_METHOD_PATH`, `HOSTED_REPRO_PATH`,
    `HOSTED_METHOD_BODY_LIMIT`), and `hosted/persistence/validate.ts`
    (`validateHostedDatabase`)
  - `live-session-routes.ts` (`serveLiveSessionRoute`, `serveLiveSessionData`,
    `serveLiveSeedSandbox`) and `rest-auth-rtdb.ts` (`createRestAuthRtdbHandler`)
  - `ai-proxy.ts` (`handleAiProxy`, `fetchAiUpstream`, `readAiProxyBody`,
    `AI_PROXY_ROUTE`, `AI_PROXY_BODY_LIMIT_BYTES`),
    `ai-proxy-upstream-policy.ts` (`validateAiProxyPathSuffix`,
    `verifyJoinedUpstreamTarget`, `maskSseExactCredentials`,
    `stripFetchUserinfo`), `gemini-proxy.ts` (`createGeminiProxy`,
    `isGeminiProxyPath`), and `ai-diagnostics-relay.ts`
    (`setupAiDiagnosticsRelay`, `aiDiagnosticPayloadFor`)
- **Vite, Next, and browser launch (`serve/vite-plugin.ts`,
  `serve/vite-real-path-deny.ts`, `serve/vite-state-deny.ts`,
  `serve/open-browser.ts`, `next/guard.ts`):** `createPyricPlugin`,
  `viteRealPathDeny`, `attachViteRealPathDeny`, `pyricFsDeny`, `openBrowser`,
  `shouldAutoOpen`, `enforceSandboxGuard`, `isProductionPassthrough`.
- **Containment & bounded HTTP (`project-containment.ts`, `bounded-request.ts`,
  `serve/path-inside.ts`, `serve/bounded-body.ts`,
  `cli/contained-rules-file.ts`):** `getCanonicalPath`, `resolveCanonicalPath`,
  `isContained`, `realPathWithin`, `isPathInside`, `resolveContainedRulesFile`,
  `boundedRequest`, `boundedFetch`, `getJsonWithin`, `MAX_RESPONSE_BYTES`,
  `readBoundedUtf8Body`, `sendPayloadTooLarge`, `sendTextRefusal`.

### Bridge, Worker, and MCP (`packages/cli/src/`)

- **Bridge mounts & standalone server (`serve/bridge-mount.ts`,
  `bridge/server/standalone.ts`):** `createBridgeMount`, `HEALTH_PATH`,
  `startServer`.
- **Bridge transport, validation, and budgets (`bridge/server/peer.ts`,
  `bridge/server/request-envelope.ts`, `bridge/server/socket-message.ts`,
  `bridge/attach-validation.ts`, `bridge/operation-budget.ts`,
  `bridge/protocol.ts`, `bridge/frame-output.ts`):** `attachPeer`,
  `createConsumerSession`, `collectBody`, `collectRawBody`, `answerAndClose`,
  `parseBridgeMessage`, `requestEnvelopeError`, `requestProtocolError`,
  `sendBridgeMessage`, `hasValidAttachFields`, `createOperationBudget`,
  `MAX_BRIDGE_FRAME_BYTES`, `MAX_MOUNTED_MCP_SESSIONS`,
  `MAX_PENDING_OPERATIONS`, `MAX_QUEUED_OPERATION_BYTES`,
  `MAX_PENDING_OBSERVATION_EVENTS`, `MAX_PENDING_OBSERVATION_BYTES`,
  `MAX_BACKLOG_REFUSAL_BYTES`.
- **Worker frame validation (`serve/worker/inbound-validation.ts`,
  `serve/worker/client/inbound-bridge-frame.ts`):**
  `refuseInvalidInboundMessage`, `parseInboundBridgeFrame`.
- **MCP proxy & tool surface (`cli/mcp-proxy.ts`, `cli/bridge-tool-call.ts`,
  `serve/mcp-project.ts`, `bridge/server/mcp.ts`,
  `bridge/server/local-bridge.ts`,
  `bridge/surface/arguments/project-real-path.ts`,
  `bridge/surface/arguments/sandbox.ts`):** `runMcpProxy`, `discoverServe`,
  `runBridgeCommand`, `parseToolResponse`, `mcpProjectError`, `buildMcpServer`,
  `observeRejectedCalls`, `createLocalBridge`, `realProjectPathWithin`,
  `projectPathWithin`.

### Node host, Register hooks, Functions child, and Remote client (`packages/cli/src/`)

- **Register hooks & process guards (`register/index.ts`,
  `register/swap-or-stop.ts`, `register/worker-guard.ts`,
  `register/child-process-guard.ts`, `register/remote-peer-mark.ts`,
  `register/process-health.ts`, `register/beacon.ts`):** `active`, `stopFor`,
  `suppliedRowsStopFor`, `unservedFirebaseSubpathStop`, `REAL_SDK_STOPPED_CODE`,
  `installWorkerGuard`, `guardWorkerArguments`, `snapshotWorkerOptions`,
  `installChildProcessGuard`, `guardChildEnv`, `guardSpawnOptions`,
  `guardSyncArguments`, `pinInheritedVariables`, `installRemotePeerMark`,
  `installProcessHealth`, `emitBeacon`, `sendBeaconRequest`, `beaconEndpoint`.
- **Sandbox runner & process guards (`cli/sandbox-runner.ts`,
  `cli/sandbox-env-sanitizer.ts`, `cli/sandbox-process-guard.ts`):**
  `spawnSandboxChild`, `buildChildEnv`, `sanitizeCommandSegmentTokens`,
  `sanitizeEnvAssignmentValue`, `PROTECTED_LAUNCHER_ENV_KEYS`,
  `installOutputPipeGuard`, `installServeProcessGuard`.
- **Functions isolated runtime & HTTP guard (`functions/spawn.ts`,
  `functions/secret-redaction.ts`, `functions/http/request-guard.ts`):**
  `spawnFunctionsChild`, `buildFunctionsChildEnv`, `createSecretRedactor`,
  `installStreamSecretRedaction`, `evaluateFunctionsRequestGuard`.
- **Remote sandbox client & loopback TLS (`remote/connect.ts`,
  `remote/loopback-tls.ts`, `remote/resolve-host.ts`):**
  `connectRemoteSandbox`, `hostTrustFor`, `tlsOptionsFor`, `trustedFetch`,
  `honorsCertificatePin`, `resolveRemoteHost`.

### Sandbox internal key/path handling & AI redaction (`packages/pyric/src/`)

- **Prototype & schema guards (`sandbox/internal/`):** `plain-object.ts`
  (`isPlainObject`), `auth-lens.ts` (`resolveAuthLensState`,
  `FORBIDDEN_IMPERSONATED_KEYS`), `state-schemas.ts` (`seedUserSchema`,
  `storedMetadataSchema`), `snapshot-value-codec.ts` (`encodeSnapshotValue`,
  `encodeSnapshotMap`), `observed-call.ts` (`readObservedCall`),
  `node-unobserved.ts` (`readNodeUnobservedLists`), `tool-handler.ts`.
- **AI upstream credential masking
  (`ai/broker/upstream-error-redaction.ts`):** `redactUpstreamText`,
  `redactUpstreamError`, `redactUpstreamSuccessBody`, `maskStreamErrors`.

## 2. Entry-point contract

Clauses marked `backed` already rest on ADR-0022, ADR-0023, ADR-0024, or written
module contracts. Clauses marked `proposed` capture unwritten promises; findings
against a `proposed` clause stay `NEEDS_RUNTIME` until the repo owner accepts
the clause.

| ID | Entry point | Status | Observable promise |
|---|---|---|---|
| `AS-1` | Dev server, Vite/Next, standalone bridge (`server.ts`, `guard-policy.ts`) | `backed` (ADR-0024 Decision 5) | Default loopback listeners admit only loopback TCP peers and loopback/bound `Host` headers; wildcard hosts, DNS-rebinding hosts, and untrusted `X-Forwarded-*` headers get `403`, and Vite `server.allowedHosts: true` never opens `/__pyric/*`. |
| `AS-2` | `/__pyric/*`, REST Auth/RTDB, Functions HTTP, `WS /__pyric/sandbox` (`loopback-guard.ts`, `bridge-mount.ts`) | `backed` (ADR-0024 Decision 5) | Foreign `Origin` headers (including sibling localhost ports outside `appPorts`) and `Sec-Fetch-Site: cross-site \| same-site` requests are refused (`403` HTTP or destroyed WS upgrade), and protected routes never emit `Access-Control-Allow-Origin: *`. |
| `AS-3` | Live routes, Studio `/workspace*` & `/projects*`, `/__pyric/ai-proxy*`, `--session-token` (`namespace.ts`, `guard-policy.ts`) | `backed` (ADR-0024 Decision 5) | Token-gated routes require `x-pyric-session-token` or port-scoped `HttpOnly; SameSite=Strict` `__pyric_session_<port>` cookie (`401` otherwise); `?token=` query params never authenticate; unauthenticated `GET /__pyric/init.json` never exposes `sessionToken`. |
| `AS-4` | `/__pyric/unlock` & `/__pyric/logout` (`unlock-route.ts`) | `backed` (module contract) | `?next=` accepts only single-leading-slash relative paths (refusing `//`, `\`, `:`, `..`, control chars); failed pairing attempts are rate-limited per peer; `?token=`/`?code=` query tokens are rejected. |
| `AS-5` | `POST /__pyric/beacon` & `POST /__pyric/activity` (`beacon-route.ts`, `activity-route.ts`) | `backed` (module contract) | `/__pyric/beacon` requires `application/json`, no `Origin` or `Sec-Fetch-Mode: cors`, valid `x-pyric-beacon-token`, and body `<= 4 KiB`; `/__pyric/activity` requires `application/json`, `Origin` present (passing `evaluateGuard`), valid `x-pyric-activity-token`, schema-valid incident, and body `<= 32 KiB`. |
| `AS-6` | Static hosting, Vite `/@fs/`, Studio workspace/projects, CLI rules (`server.ts`, `disk-workspace.ts`, `vite-real-path-deny.ts`, `project-containment.ts`, `contained-rules-file.ts`) | `backed` (module contract) | No static, Vite, Studio workspace/project, or CLI rules path reads, writes, lists, or deletes outside canonical project root after left-to-right symlink resolution, and never serves `.pyric/`, `.git/`, `.ssh/`, `.aws/`, `.env*`, private keys, or service-account JSONs. |
| `AS-7` | Route parameters & untrusted byte routes (`rate-capture-store.ts`, `hosted/storage-byte-route.ts`, `assets/avatar-route.ts`, `untrusted-content-headers.ts`) | `proposed` | Capture IDs, avatar UIDs, and Storage bucket/path params reject traversal, encoded separators (`%2e`, `%2f`, `%5c`), NUL bytes, and symlinks leaving their store root; untrusted byte responses include `CSP: sandbox; default-src 'none'`, `X-Content-Type-Options: nosniff`, and `Content-Disposition: attachment` on active MIME types. |
| `AS-8` | MCP path arguments & proxy headers (`project-real-path.ts`, `mcp-proxy.ts`, `mcp-project.ts`) | `proposed` | Every MCP tool taking a project file/dir resolves canonical realpaths inside the bound `projectDir` (refusing symlink and ancestor escapes), and `/__pyric/mcp` refuses `x-pyric-instance-id` or `x-pyric-project-dir` mismatches. |
| `AS-9` | All HTTP JSON/raw bodies, WS bridge frames, MCP sessions, outbound probes (`bounded-body.ts`, `peer.ts`, `operation-budget.ts`, `frame-output.ts`, `bounded-request.ts`) | `backed` (module contract) | Request bodies enforce explicit byte caps (`413` + `connection: close`); WS frames cap at `MAX_BRIDGE_FRAME_BYTES` (12 MiB); per-client operations cap at `256` / `24 MiB`; observation queues cap at `1,000` / `16 MiB`; mounted MCP sessions cap at `64`; `boundedRequest` caps response bytes (`64 KiB`) and connect+read deadline. |
| `AS-10` | HTTP JSON bodies, bridge frames, worker messages, MCP tool args, `sandbox/internal/` (`request-envelope.ts`, `inbound-validation.ts`, `auth-lens.ts`, `state-schemas.ts`) | `proposed` | `__proto__`, `constructor`, and `prototype` keys in untrusted JSON bodies, bridge frames, MCP arguments, or sandbox seed/state/lens inputs never mutate `Object.prototype` or object prototypes on any plane and never hijack `AuthLens` fields (`FORBIDDEN_IMPERSONATED_KEYS`). |
| `AS-11` | Deeply nested / malformed JSON & envelopes (`snapshot-value-codec.ts`, `mcp.ts`, `inbound-validation.ts`, `peer.ts`) | `proposed` | Deeply nested JSON, circular/non-plain values, and malformed frames fail closed with bounded validation errors or WS close (`1002`/`1008`) without unhandled rejections, stack overflows, or process termination. |
| `AS-12` | Browser launch, `pyric sandbox`, `worker_threads.Worker`, `child_process` (`open-browser.ts`, `sandbox-env-sanitizer.ts`, `worker-guard.ts`, `child-process-guard.ts`) | `backed` (module contract) | `openBrowser` passes fixed argv via `execFile` without shell interpolation of untrusted arguments; `worker-guard` and `child-process-guard` snapshot options once against getter/Proxy TOCTOU and keep `NODE_OPTIONS` preload + pinned `PYRIC_*` vars intact across `env`, `sh -c`, child processes, and workers. |
| `AS-13` | `@pyric/cli/register`, `next/guard.ts`, Functions child (`swap-or-stop.ts`, `functions/spawn.ts`) | `backed` (ADR-0022, ADR-0023) | Unmapped imports reaching real `firebase-admin`, `firebase`, `@firebase/*`, or stopped Google server SDKs throw `PYRIC_REAL_SDK_STOPPED` before load; `buildFunctionsChildEnv` strips host Google credential env vars and redirects ADC lookup dirs (`HOME`, `CLOUDSDK_CONFIG`, `APPDATA`, `USERPROFILE`) to an isolated non-existent path. |
| `AS-14` | AI proxies, diagnostics relay, denial route, Functions redaction (`ai-proxy.ts`, `gemini-proxy.ts`, `upstream-error-redaction.ts`, `secret-redaction.ts`, `denial-route.ts`) | `backed` (ADR-0024 Decision 2) | AI proxies allowlist upstream path suffixes, set `redirect: 'manual'`, strip `origin`/`referer`/`cookie`/`x-pyric-*` headers, and mask configured keys/ADC tokens/userinfo across errors, SSE streams, and `2xx` bodies; Functions redacts `.secret.local` values from streams/IPC; denial/AI terminal blocks strip control/bidi chars and cap length. |
| `AS-15` | Remote client TLS & forwarded-peer mark (`remote/loopback-tls.ts`, `register/remote-peer-mark.ts`) | `proposed` | `trustedFetch` pins only the configured dev server certificate's SHA-256 fingerprint for that origin without relaxing default TLS checks elsewhere (and refuses pinning where `checkServerIdentity` is ignored); `installRemotePeerMark` overwrites client-forged `x-pyric-remote-peer` headers on non-loopback requests. |

## 3. Hunter angles (five hunters, disjoint scopes)

Run one hunter per angle against real entry points: a packed `pyric dev` and
`pyric sandbox` on loopback, a page on a second origin in Chromium, an MCP
client calling the tool, and a `node --import @pyric/cli/register` process. Put
repros (`OPEN` / `FIXED`) and the round ledger in a scratch directory, never in
the repo.

1. **Origin and host (`AS-1`..`AS-4`, `AS-15`):** Probe DNS rebinding (`Host`
   spoofs, wildcard/IPv6-mapped/bracketed forms, `X-Forwarded-Host` /
   `X-Forwarded-Proto` from untrusted peers or marked remote peers), cross-origin
   `fetch()` and WebSocket upgrades from a second origin in real Chromium,
   `Sec-Fetch-Site` / `Sec-Fetch-Mode` / `Sec-Fetch-Dest` edge cases, permissive
   CORS headers, and `?next=` redirect escapes on `/__pyric/unlock`.
2. **Paths (`AS-6`..`AS-8`):** Probe `..` traversal, mixed `/` and `\`,
   percent-encoded and double-encoded separators (`%2e%2e`, `%2f`, `%5c`, `%00`),
   symlinks and `symlink/../outside` escapes, and case/trailing-dot variants on
   secret files across static hosting, Vite `/@fs/` + `viteRealPathDeny`, Studio
   `/workspace` and `/projects`, Storage byte routes, avatar UIDs, rate-capture
   IDs, AI proxy path suffixes, and MCP tool arguments (`realProjectPathWithin`).
3. **Untrusted keys (`AS-10`):** Feed `__proto__`, `constructor`, and
   `prototype` keys in HTTP JSON bodies (`/__pyric/state`, `/__pyric/denials`,
   `/__pyric/indexes`, `/__pyric/thresholds`, `/__pyric/rate-captures`,
   `/__pyric/hosted/method`, `/__pyric/live/seed-sandbox`), bridge WebSocket
   frames, worker inbound messages, MCP tool arguments, and `sandbox/internal/`
   state/seed/lens parsers across host, bridge, worker, and in-page planes.
4. **Exhaustion (`AS-9`, `AS-11`):** Drive oversized HTTP bodies (chunked
   uploads without `Content-Length`, multi-byte UTF-8 boundary splits,
   mismatched `Content-Length`), oversized WS frames (`> MAX_BRIDGE_FRAME_BYTES`),
   deeply nested JSON, pending operation budget saturation (`> 256` ops /
   `> 24 MiB`), stalled WS readers (`backlogOvershoot`, observation queue caps),
   MCP session cap (`> 64`), and slow/aborted streams.
5. **Process and secrets (`AS-5`, `AS-12`..`AS-14`):** Probe `openBrowser` URL
   and platform command-argument handling (`win32` `cmd /c start`, special URL
   chars), `@pyric/cli/register` bypasses (`worker_threads.Worker`,
   `child_process`, `env -i`, `sh -c`, Proxy option getters, `NODE_OPTIONS`
   overrides, CJS `createRequire`, symlinked aliases), Functions child env/ADC
   isolation and `.secret.local` redaction, and credential echo or terminal
   escape injection in `/__pyric/ai-proxy*`, `diagnostics.ts`,
   `ai-diagnostics-relay.ts`, and `denial-route.ts`.

## 4. Exclusions and disclosure routing

- **Rules regex DoS (`#1264`):** Owned by `lane:rules` (`packages/rules/`).
  Excluded from this hunt.
- **Document/data `__proto__` fidelity refusal (`#1251`):** Whether a sandbox
  Firestore or RTDB operation accepts or refuses `"__proto__"` as user data
  compared to production Firebase is a fidelity bug (`#1251`), excluded here.
  A `__proto__`, `constructor`, or `prototype` input that mutates
  `Object.prototype` or a host/bridge/worker prototype belongs to Angle 3.
- **Unaccepted `proposed` clauses:** Findings against a `proposed` clause stay
  `NEEDS_RUNTIME` until the repo owner accepts the clause; findings against
  `backed` clauses can be confirmed `REAL` immediately upon independent
  verification.
- **Security disclosure routing:** Any confirmed finding exploitable from a web
  page or another origin goes to a **GitHub private security advisory** on the
  repository, never a public issue. Findings that require local access go to a
  public issue using the `Security: <what is exposed> <to whom>` template. Fix
  PRs add a `test/apps/` scenario driving the same real entry point (`AGENTS.md`
  boundary 7).
