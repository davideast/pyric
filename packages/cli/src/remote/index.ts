/**
 * Node-side client for the browser-hosted SharedWorker sandbox (`@pyric/cli/remote`).
 *
 * Server-side Node code (`pyric-admin`'s remote dispatch arm and `pyric sandbox`
 * child processes) connects to `pyric sandbox --bridge` over WebSocket, either
 * eagerly via {@link connectRemoteSandbox} or lazily with ADR-0019 reconnect via
 * {@link remoteSandbox}.
 *
 * NODE-ONLY: uses `ws` and `node:fs` — exported via a `node`-conditional
 * subpath (`@pyric/cli/remote`), never bundled for the browser.
 */
export type { HostTrust } from 'pyric/sandbox/internal';
export { localStorageUrl } from './local-storage-url.js';
export type { ReleasedOp } from './held-calls.js';
export { buildRemoteStorage, type RemoteStorage } from './storage.js';
export type {
  ConnectRemoteSandboxOptions,
  LazyRemoteSandbox,
  RemoteAuthAdmin,
  RemoteRtdb,
  RemoteRtdbSnapshot,
  RemoteSandbox,
  RemoteSandboxChannel,
  RemoteSandboxCore,
  RemoteTransport,
} from './types.js';
export { createRemoteSandboxCore } from './core.js';
export {
  buildRemoteAuthAdmin,
  buildRemoteRtdb,
  createRemoteSandboxHandle,
} from './handle.js';
export { connectRemoteSandbox } from './connect.js';
export { createLazyRemoteSandbox, remoteSandbox } from './lazy.js';
