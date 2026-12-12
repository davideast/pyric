#!/usr/bin/env node
// Preflight for `publish-alpha.sh --oidc`: with trusted publishing there is no
// static npm token, so `npm whoami` and `npm access list` do not apply.
//
//   node scripts/lib/check-oidc-publish-access.mjs [--dry-run] [--allow-published-version] --version <ver> <package>...
//
// Checks:
//  - no leaked NPM_TOKEN / NODE_AUTH_TOKEN in the environment;
//  - npm CLI is new enough for trusted publishing + OIDC `dist-tag` (>= 12 for
//    real publish; >= 11.5.1 for dry-run);
//  - every package already exists on the registry (trusted publishers bind to
//    existing package pages) and `<package>@<version>` is not already uploaded
//    (unless `--allow-published-version` on a `--dry-run`);
//  - when `ACTIONS_ID_TOKEN_REQUEST_URL` + `ACTIONS_ID_TOKEN_REQUEST_TOKEN` (or
//    `NPM_ID_TOKEN`) are present, performs the same short-lived OIDC token
//    exchange `npm publish` uses for every package and discards the returned
//    token. This catches a missing trusted-publisher binding on package 6 of 6
//    before building or uploading package 1 of 6. Real publishes (and dry-runs
//    with `PYRIC_PUBLISH_REQUIRE_OIDC_PROBE=1`) require the probe to succeed;
//    unauthenticated dry-runs log that the probe was skipped or advisory.

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseNpmViewScalar } from './check-publish-version.mjs';

const DEFAULT_REGISTRY = 'https://registry.npmjs.org/';
const REAL_MIN_NPM = [12, 0, 0];
const DRY_MIN_NPM = [11, 5, 1];
const TIMEOUT_MS = 20_000;

export function parseOidcAccessArgs(argv) {
  let dryRun = false;
  let allowPublishedVersion = false;
  let version;
  const packages = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--allow-published-version') {
      allowPublishedVersion = true;
    } else if (arg === '--version') {
      version = argv[i + 1];
      if (!version) return { error: '--version requires a value' };
      i += 1;
    } else if (arg.startsWith('--version=')) {
      version = arg.slice('--version='.length);
      if (!version) return { error: '--version requires a value' };
    } else if (arg.startsWith('-')) {
      return { error: `unknown flag "${arg}"` };
    } else {
      packages.push(arg);
    }
  }
  if (!version || packages.length === 0) {
    return {
      error:
        'usage: check-oidc-publish-access.mjs [--dry-run] [--allow-published-version] --version <ver> <package>...',
    };
  }
  if (allowPublishedVersion && !dryRun) {
    return { error: '--allow-published-version is only permitted together with --dry-run' };
  }
  return { dryRun, allowPublishedVersion, version, packages };
}

export function parseNpmVersion(raw) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec((raw ?? '').trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function versionAtLeast(actual, minimum) {
  for (let i = 0; i < 3; i += 1) {
    if (actual[i] > minimum[i]) return true;
    if (actual[i] < minimum[i]) return false;
  }
  return true;
}

/** Matches `npm-package-arg`'s `escapedName` encoding for scoped packages. */
export function escapePackageName(name) {
  return name.replace('/', '%2f');
}

function firstLine(run) {
  const lines = `${run.stderr ?? ''}\n${run.stdout ?? ''}`.split('\n').map((line) => line.trim()).filter(Boolean);
  return lines[0] ?? (run.error ? run.error.message : `exit ${run.status}`);
}

function defaultNpm(args, env) {
  return spawnSync('npm', args, { encoding: 'utf8', env });
}

function registryLookup(npmRunner, env, spec, field, expectedValue) {
  const run = npmRunner(['view', spec, field], env);
  if (run.status === 0) {
    const actual = parseNpmViewScalar(run.stdout);
    if (expectedValue === undefined || actual === expectedValue) return true;
    return `unexpected value "${actual}"`;
  }
  if (/\bE404\b/.test(`${run.stderr ?? ''}\n${run.stdout ?? ''}`)) return false;
  return firstLine(run);
}

function sanitizeMessage(text) {
  return String(text ?? '')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/eyJ[A-Za-z0-9._-]+/g, '[redacted-jwt]')
    .replace(/\bnpm_[A-Za-z0-9]{10,}\b/g, '[redacted-token]')
    .slice(0, 300);
}

async function fetchGithubIdToken(env, audience, fetchImpl) {
  if (env.NPM_ID_TOKEN) return { token: env.NPM_ID_TOKEN };
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.append('audience', audience);
  let response;
  try {
    response = await fetchImpl(url.href, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`,
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    return { error: `GitHub id-token request failed: ${sanitizeMessage(error instanceof Error ? error.message : error)}` };
  }
  if (!response.ok) {
    return { error: `GitHub id-token request returned HTTP ${response.status}` };
  }
  let body;
  try {
    body = await response.json();
  } catch {
    return { error: 'GitHub id-token response was not JSON' };
  }
  if (!body || typeof body.value !== 'string' || body.value === '') {
    return { error: 'GitHub id-token response omitted value' };
  }
  return { token: body.value };
}

async function probeExchange(packageName, registry, env, fetchImpl) {
  const audience = `npm:${new URL(registry).hostname}`;
  const issued = await fetchGithubIdToken(env, audience, fetchImpl);
  if (issued.error) return issued.error;
  const exchangeUrl = new URL(`/-/npm/v1/oidc/token/exchange/package/${escapePackageName(packageName)}`, registry);
  let response;
  try {
    response = await fetchImpl(exchangeUrl.href, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${issued.token}`,
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    return `OIDC exchange request failed: ${sanitizeMessage(error instanceof Error ? error.message : error)}`;
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok) {
    const detail = body && typeof body.message === 'string' ? `: ${sanitizeMessage(body.message)}` : '';
    return `OIDC exchange rejected with HTTP ${response.status}${detail} (configure trusted publisher for release.yml + environment npm-release)`;
  }
  if (!body || typeof body.token !== 'string' || body.token === '') {
    return 'OIDC exchange returned 2xx but no token';
  }
  return null;
}

export async function checkOidcPublishAccess(options, deps = {}) {
  const env = deps.env ?? process.env;
  const npmRunner = deps.npmRunner ?? defaultNpm;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const registry = env.NPM_CONFIG_REGISTRY || DEFAULT_REGISTRY;
  const refusals = [];
  const warnings = [];
  const notes = [];

  for (const forbidden of ['NPM_TOKEN', 'NODE_AUTH_TOKEN']) {
    if (env[forbidden] && env[forbidden].trim() !== '') {
      refusals.push(`${forbidden} is set in the environment; OIDC trusted publishing must run without static npm tokens`);
    }
  }

  const minNpm = options.dryRun ? DRY_MIN_NPM : REAL_MIN_NPM;
  const npmVerRun = npmRunner(['--version'], env);
  const parsedNpm = npmVerRun.status === 0 ? parseNpmVersion(npmVerRun.stdout) : null;
  if (!parsedNpm) {
    refusals.push(`could not determine npm version (${firstLine(npmVerRun)})`);
  } else if (!versionAtLeast(parsedNpm, minNpm)) {
    refusals.push(
      `npm ${parsedNpm.join('.')} is older than required ${minNpm.join('.')} for OIDC ${options.dryRun ? 'dry-run' : 'publish + dist-tag'}`,
    );
  } else {
    notes.push(`npm ${parsedNpm.join('.')} ok (>= ${minNpm.join('.')})`);
  }

  for (const pkg of options.packages) {
    const exists = registryLookup(npmRunner, env, pkg, 'name', pkg);
    if (exists === false) {
      refusals.push(`${pkg}: not found on registry; configure/bootstrap the package and its trusted publisher before OIDC publish`);
      continue;
    }
    if (typeof exists === 'string') {
      refusals.push(`${pkg}: registry lookup failed (${sanitizeMessage(exists)})`);
      continue;
    }
    if (!options.allowPublishedVersion) {
      const verExists = registryLookup(npmRunner, env, `${pkg}@${options.version}`, 'version', options.version);
      if (verExists === true) {
        refusals.push(`${pkg}@${options.version}: already published on npm (versions are immutable; do not retry uploaded releases)`);
      } else if (typeof verExists === 'string') {
        refusals.push(`${pkg}@${options.version}: version lookup failed (${sanitizeMessage(verExists)})`);
      }
    }
  }

  const hasOidcEnv = Boolean(
    env.NPM_ID_TOKEN || (env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN),
  );
  const requireProbe = !options.dryRun || env.PYRIC_PUBLISH_REQUIRE_OIDC_PROBE === '1';

  if (!hasOidcEnv) {
    if (requireProbe) {
      refusals.push(
        'ACTIONS_ID_TOKEN_REQUEST_URL / ACTIONS_ID_TOKEN_REQUEST_TOKEN (or NPM_ID_TOKEN) missing; grant `id-token: write` on the publish job',
      );
    } else {
      notes.push('OIDC exchange probe skipped: no id-token environment in unauthenticated dry-run');
    }
  } else if (refusals.length === 0) {
    for (const pkg of options.packages) {
      const failure = await probeExchange(pkg, registry, env, fetchImpl);
      if (failure === null) continue;
      if (requireProbe) {
        refusals.push(`${pkg}: ${failure}`);
      } else {
        warnings.push(`${pkg}: advisory OIDC probe failed in dry-run: ${failure}`);
      }
    }
    if (refusals.length === 0 && warnings.length === 0) {
      notes.push(`OIDC exchange probe accepted for all ${options.packages.length} package(s) (exchanged tokens discarded)`);
    }
  }

  return { refusals, warnings, notes };
}

async function main() {
  const parsed = parseOidcAccessArgs(process.argv.slice(2));
  if (parsed.error) {
    console.error(parsed.error);
    process.exit(2);
  }
  const result = await checkOidcPublishAccess(parsed);
  for (const note of result.notes) console.log(`oidc access: ${note}`);
  for (const warning of result.warnings) console.warn(`oidc access warning: ${warning}`);
  if (result.refusals.length > 0) {
    console.error('x Refusing OIDC publish preflight:');
    for (const refusal of result.refusals) console.error(`  - ${refusal}`);
    console.error('Nothing was uploaded.');
    process.exit(1);
  }
  console.log(`oidc access: ${parsed.packages.length} package(s) passed preflight for ${parsed.version}${parsed.dryRun ? ' (dry-run)' : ''}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main();
  } catch (error) {
    console.error(`oidc access: ${sanitizeMessage(error instanceof Error ? error.message : error)}`);
    process.exit(1);
  }
}
