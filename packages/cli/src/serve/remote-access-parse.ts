/**
 * Strict CLI flag and environment variable parsers for remote access options
 * (`--proxy`, `--allowed-host`, `--allow-remote-peers`, `--trust-proxy`,
 * `PYRIC_PROXY`, `PYRIC_ALLOWED_HOSTS`, `PYRIC_ALLOW_REMOTE_PEERS`, `PYRIC_TRUST_PROXY`).
 */
import { parseAllowedHostsStrict } from './host-pattern.js';
import {
  parseAllowPeersSetting,
  parseTrustProxySetting,
  type RemoteAccessOptions,
} from './guard-policy.js';

type CliFlagValue = string | boolean | Array<string | boolean>;

function splitCsvValues(raw: string | readonly string[]): string[] {
  const inputs = typeof raw === 'string' ? [raw] : raw;
  const out: string[] = [];
  for (const item of inputs) {
    for (const part of item.split(',')) {
      const trimmed = part.trim();
      if (trimmed.length > 0) {
        out.push(trimmed);
      }
    }
  }
  return out;
}

function appendUnique(target: string[], entries: readonly string[]): void {
  for (const entry of entries) {
    if (!target.includes(entry)) {
      target.push(entry);
    }
  }
}

function parseHostListFlag(raw: CliFlagValue | undefined, flagName: string): string[] {
  if (raw === undefined) return [];
  if (typeof raw === 'boolean') {
    throw new Error(`pyric: ${flagName} requires a hostname or comma-separated list.`);
  }
  if (Array.isArray(raw)) {
    const items: string[] = [];
    for (const entry of raw) {
      if (typeof entry !== 'string') {
        throw new Error(`pyric: ${flagName} requires a hostname or comma-separated list.`);
      }
      items.push(entry);
    }
    return parseAllowedHostsInput(items, flagName);
  }
  return parseAllowedHostsInput([raw], flagName);
}

function lastFlagEntry(raw: CliFlagValue | undefined): string | boolean | undefined {
  if (raw === undefined) return undefined;
  if (Array.isArray(raw)) return raw[raw.length - 1];
  return raw;
}

/**
 * Parse comma-separated or repeated host entries using the strict leading-dot
 * allowlist rules (`>= 2` DNS labels, no `*`, `true`, or wildcard IPs).
 */
export function parseAllowedHostsInput(
  raw: string | readonly string[],
  flagName = '--allowed-host',
): string[] {
  const entries = splitCsvValues(raw);
  if (entries.length === 0) {
    throw new Error(`pyric: ${flagName} cannot be empty.`);
  }
  return parseAllowedHostsStrict(entries).map((pattern) => pattern.raw);
}

/**
 * Parse `--allow-remote-peers[=<cidr,...|any|loopback>]` or `PYRIC_ALLOW_REMOTE_PEERS`.
 * A bare boolean flag (`true`) defaults to `'any'` only when explicit, rejecting empty strings.
 */
export function parseAllowRemotePeersInput(raw: string | boolean): 'loopback' | 'any' | string[] {
  if (raw === false) return 'loopback';
  if (raw === true) return 'any';
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '' || trimmed === '0' || trimmed === 'false' || trimmed === 'loopback') {
    return 'loopback';
  }
  if (trimmed === 'any') return 'any';
  const entries = splitCsvValues(raw);
  parseAllowPeersSetting(entries);
  return entries;
}

/**
 * Parse `--trust-proxy[=loopback|<cidr,...>|false]` or `PYRIC_TRUST_PROXY`.
 * A bare boolean flag (`true`) defaults to `'loopback'`.
 */
export function parseTrustProxyInput(raw: string | boolean): false | 'loopback' | string[] {
  if (raw === false) return false;
  if (raw === true) return 'loopback';
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '' || trimmed === '0' || trimmed === 'false' || trimmed === 'off' || trimmed === 'none') {
    return false;
  }
  if (trimmed === 'loopback' || trimmed === '1' || trimmed === 'true') {
    return 'loopback';
  }
  const entries = splitCsvValues(raw);
  parseTrustProxySetting(entries);
  return entries;
}

export type RemoteAccessSetting = boolean | RemoteAccessOptions;

export interface ParsedEnvRemoteHosts {
  readonly allowedHosts: string[];
  readonly proxyHosts: string[];
  readonly mergedHosts: string[];
  readonly hasEnvAllowedHosts: boolean;
  readonly hasEnvProxy: boolean;
}

/**
 * Parse and strictly validate `PYRIC_ALLOWED_HOSTS` and `PYRIC_PROXY` from
 * `env`. Empty or whitespace-only values are treated as unset; any non-empty
 * value is validated fail-closed via `parseAllowedHostsInput`.
 */
export function parseEnvRemoteHosts(env: NodeJS.ProcessEnv): ParsedEnvRemoteHosts {
  const envAllowedRaw = env.PYRIC_ALLOWED_HOSTS?.trim();
  const envProxyRaw = env.PYRIC_PROXY?.trim();
  const hasEnvAllowedHosts = envAllowedRaw !== undefined && envAllowedRaw.length > 0;
  const hasEnvProxy = envProxyRaw !== undefined && envProxyRaw.length > 0;
  const allowedHosts = hasEnvAllowedHosts
    ? parseAllowedHostsInput(envAllowedRaw, 'PYRIC_ALLOWED_HOSTS')
    : [];
  const proxyHosts = hasEnvProxy
    ? parseAllowedHostsInput(envProxyRaw, 'PYRIC_PROXY')
    : [];
  const mergedHosts: string[] = [];
  appendUnique(mergedHosts, allowedHosts);
  appendUnique(mergedHosts, proxyHosts);
  return {
    allowedHosts,
    proxyHosts,
    mergedHosts,
    hasEnvAllowedHosts,
    hasEnvProxy,
  };
}

/**
 * Collect port-less validated host entries from `PYRIC_PROXY` /
 * `PYRIC_ALLOWED_HOSTS` so a plain `vite.config.ts` serves app pages behind a
 * reverse proxy without duplicating env glue into `server.allowedHosts`.
 *
 * Returns `undefined` when `remoteAccess: false` is set, when Vite already sets
 * `server.allowedHosts: true`, or when no port-less env host entries exist.
 * Port-pinned entries (`host:port`) are omitted because Vite strips ports during
 * its host check and adding a port-less copy would widen `/__pyric/*` port checks.
 */
export function resolveEnvViteAllowedHosts(
  option: RemoteAccessSetting | undefined,
  existingViteAllowedHosts: true | readonly string[] | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string[] | undefined {
  if (option === false) return undefined;
  const envHosts = parseEnvRemoteHosts(env);
  if (existingViteAllowedHosts === true || envHosts.mergedHosts.length === 0) {
    return undefined;
  }
  const existing = new Set(
    Array.isArray(existingViteAllowedHosts)
      ? existingViteAllowedHosts.map((entry) => entry.trim())
      : [],
  );
  const additions: string[] = [];
  for (const pattern of parseAllowedHostsStrict(envHosts.mergedHosts)) {
    if (pattern.port !== undefined) continue;
    if (existing.has(pattern.raw) || additions.includes(pattern.raw)) continue;
    additions.push(pattern.raw);
  }
  return additions.length > 0 ? additions : undefined;
}

interface ParseCliRemoteAccessFlagsInput {
  readonly allowedHostFlag: CliFlagValue | undefined;
  readonly proxyFlag: CliFlagValue | undefined;
  readonly allowPeersFlag: CliFlagValue | undefined;
  readonly trustProxyFlag: CliFlagValue | undefined;
  readonly allowLiveRemotePeers?: boolean;
  readonly configHasTrustProxy?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}

interface ParsedCliRemoteAccessFlags {
  readonly allowedHosts: string[] | undefined;
  readonly remoteAccess: RemoteAccessOptions | undefined;
}

/**
 * Parse shared CLI remote-access flags (`--proxy`, `--allowed-host`,
 * `--allow-remote-peers`, `--trust-proxy`).
 *
 * `--proxy <host[,host...]>` is a strictly fail-closed shorthand for local
 * reverse-proxy access: it validates hostnames with the same rules as
 * `--allowed-host`, enables `remoteAccess` with `browserUnlock` on, defaults
 * `trustProxy` to `'loopback'` when no explicit `--trust-proxy`, env var, or
 * config override is present, and keeps `allowPeers` at `'loopback'`.
 */
export function parseCliRemoteAccessFlags(
  input: ParseCliRemoteAccessFlagsInput,
): ParsedCliRemoteAccessFlags {
  const mergedHosts: string[] = [];
  appendUnique(mergedHosts, parseHostListFlag(input.allowedHostFlag, '--allowed-host'));
  const hasProxyFlag = input.proxyFlag !== undefined;
  appendUnique(mergedHosts, parseHostListFlag(input.proxyFlag, '--proxy'));
  const allowedHosts = mergedHosts.length > 0 ? mergedHosts : undefined;

  const lastPeer = lastFlagEntry(input.allowPeersFlag);
  const lastTrust = lastFlagEntry(input.trustProxyFlag);
  const allowLiveRemotePeers = input.allowLiveRemotePeers === true;
  const shouldEnableRemote =
    hasProxyFlag || lastPeer !== undefined || lastTrust !== undefined || allowLiveRemotePeers;

  if (!shouldEnableRemote) {
    return { allowedHosts, remoteAccess: undefined };
  }

  const parsedRemote: RemoteAccessOptions = {};
  if (lastPeer !== undefined) {
    parsedRemote.allowPeers = parseAllowRemotePeersInput(lastPeer);
  }
  if (lastTrust !== undefined) {
    parsedRemote.trustProxy = parseTrustProxyInput(lastTrust);
  } else if (hasProxyFlag) {
    const envTrust = input.env?.PYRIC_TRUST_PROXY?.trim();
    const hasEnvTrust = envTrust !== undefined && envTrust.length > 0;
    if (!hasEnvTrust && input.configHasTrustProxy !== true) {
      parsedRemote.trustProxy = 'loopback';
    }
  }
  if (allowLiveRemotePeers) {
    parsedRemote.allowLiveRemotePeers = true;
  }

  return { allowedHosts, remoteAccess: parsedRemote };
}
