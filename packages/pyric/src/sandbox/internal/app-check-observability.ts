/**
 * Bounded per-sandbox App Check observability ring and best-effort event
 * emitter. Stores strictly metadata-only minted token records (`appId`,
 * `projectId`, `jti`, `limitedUse`, `iat`, `exp`, `issuedBy`) and NEVER stores
 * or emits raw signed JWT strings.
 */
import type { AppCheckEventOperation } from '../../app-check/events.js';
import { getClock } from '../clock.js';
import { isRemoteSandbox } from '../remote.js';
import type { Sandbox } from '../types/service.js';
import { JWS_SHAPE, utf8FromBase64url } from './sandbox-jwt.js';
import { emitSandboxEvent, makeServiceMutationEvent } from './sandbox-impl.js';

/** Maximum number of minted App Check token metadata records retained per sandbox. */
export const MAX_APP_CHECK_TOKEN_RECORDS = 256;

/** Origin plane that minted an App Check token. */
export type AppCheckTokenIssuer = 'client' | 'admin' | 'worker';

/** Metadata-only summary of a minted App Check token (never holds the raw JWT). */
export interface AppCheckTokenRecord {
  readonly appId: string;
  readonly projectId: string;
  readonly jti: string;
  readonly limitedUse: boolean;
  readonly iat: number;
  readonly exp: number;
  readonly issuedBy: AppCheckTokenIssuer;
}

export interface ListAppCheckTokenOptions {
  readonly appId?: string;
  readonly includeExpired?: boolean;
  readonly nowMillis?: number;
  readonly limit?: number;
}

export interface DecodedAppCheckTokenMeta {
  readonly jti?: string;
  readonly iat?: number;
  readonly exp?: number;
  readonly sub?: string;
}

const RECORDS_BY_SANDBOX = Symbol.for('pyric.sandbox.appCheck.recordsBySandbox');
const MINT_OBSERVERS = Symbol.for('pyric.sandbox.appCheck.mintObservers');

type GlobalRecordStores = {
  [RECORDS_BY_SANDBOX]?: WeakMap<object, AppCheckTokenRecord[]>;
  [MINT_OBSERVERS]?: Set<(sandbox: Sandbox) => void>;
};

function recordMap(): WeakMap<object, AppCheckTokenRecord[]> {
  const host = globalThis as GlobalRecordStores;
  host[RECORDS_BY_SANDBOX] ??= new WeakMap();
  return host[RECORDS_BY_SANDBOX];
}

function mintObservers(): Set<(sandbox: Sandbox) => void> {
  const host = globalThis as GlobalRecordStores;
  host[MINT_OBSERVERS] ??= new Set();
  return host[MINT_OBSERVERS];
}

/** Register an internal callback notified after metadata-only token mint records are appended. */
export function registerAppCheckMintObserver(observer: (sandbox: Sandbox) => void): () => void {
  const set = mintObservers();
  set.add(observer);
  return () => {
    set.delete(observer);
  };
}

/** Validate a metadata-only App Check token record (always rejects raw JWTs in `jti`). */
export function isAppCheckTokenRecord(value: unknown): value is AppCheckTokenRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const validIssuer =
    candidate.issuedBy === 'client' ||
    candidate.issuedBy === 'admin' ||
    candidate.issuedBy === 'worker';
  if (!validIssuer) return false;
  if (typeof candidate.appId !== 'string' || typeof candidate.projectId !== 'string') return false;
  if (
    typeof candidate.jti !== 'string' ||
    candidate.jti.length === 0 ||
    isRawJwtLike(candidate.jti)
  ) {
    return false;
  }
  if (typeof candidate.limitedUse !== 'boolean') return false;
  if (typeof candidate.iat !== 'number' || !Number.isFinite(candidate.iat)) return false;
  if (typeof candidate.exp !== 'number' || !Number.isFinite(candidate.exp)) return false;
  return true;
}

function isLocalSandbox(sandbox: Sandbox | undefined): sandbox is Sandbox {
  return (
    sandbox !== undefined &&
    sandbox !== null &&
    typeof sandbox === 'object' &&
    !isRemoteSandbox(sandbox)
  );
}

/** Whether `value` has three base64url JWS segments (`header.payload.sig`). */
export function isRawJwtLike(value: string): boolean {
  return JWS_SHAPE.test(value);
}

/** Best-effort decode of standard JWT claims without retaining the raw token string. */
export function extractAppCheckTokenClaimsMeta(token: string): DecodedAppCheckTokenMeta {
  if (!JWS_SHAPE.test(token)) return {};
  const payloadSegment = token.split('.')[1];
  if (!payloadSegment) return {};
  try {
    const parsed = JSON.parse(utf8FromBase64url(payloadSegment)) as Record<string, unknown>;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const jti = typeof parsed.jti === 'string' && parsed.jti.length > 0 ? parsed.jti : undefined;
    const iat = typeof parsed.iat === 'number' && Number.isFinite(parsed.iat) ? parsed.iat : undefined;
    const exp = typeof parsed.exp === 'number' && Number.isFinite(parsed.exp) ? parsed.exp : undefined;
    const sub = typeof parsed.sub === 'string' && parsed.sub.length > 0 ? parsed.sub : undefined;
    return { jti, iat, exp, sub };
  } catch {
    return {};
  }
}

/** Append one metadata-only token record into `sandbox`'s 256-entry ring buffer. */
export function recordAppCheckTokenMint(
  sandbox: Sandbox | undefined,
  record: AppCheckTokenRecord,
): void {
  if (!isLocalSandbox(sandbox)) return;
  try {
    const bySandbox = recordMap();
    const key = sandbox as object;
    let ring = bySandbox.get(key);
    if (ring === undefined) {
      ring = [];
      bySandbox.set(key, ring);
    }
    const safeJti = isRawJwtLike(record.jti) ? 'redacted' : record.jti;
    ring.push({
      appId: record.appId,
      projectId: record.projectId,
      jti: safeJti,
      limitedUse: record.limitedUse,
      iat: record.iat,
      exp: record.exp,
      issuedBy: record.issuedBy,
    });
    if (ring.length > MAX_APP_CHECK_TOKEN_RECORDS) {
      ring.splice(0, ring.length - MAX_APP_CHECK_TOKEN_RECORDS);
    }
    for (const observer of [...mintObservers()]) {
      try {
        observer(sandbox);
      } catch {
        // Observational -- never break token minting.
      }
    }
  } catch {
    // Observational -- never break token minting.
  }
}

/** Pure oldest-to-newest clone of recorded minted-token metadata (never raw JWTs). */
export function snapshotAppCheckTokenRecords(sandbox: Sandbox): AppCheckTokenRecord[] {
  if (!isLocalSandbox(sandbox)) return [];
  const ring = recordMap().get(sandbox as object);
  if (ring === undefined || ring.length === 0) return [];
  return ring.map((entry) => ({ ...entry }));
}

/** Replace recorded minted-token metadata without emitting events (bounded to ring cap). */
export function restoreAppCheckTokenRecords(
  sandbox: Sandbox,
  records: readonly AppCheckTokenRecord[],
): void {
  if (!isLocalSandbox(sandbox)) return;
  const sanitized: AppCheckTokenRecord[] = [];
  const start = Math.max(0, records.length - MAX_APP_CHECK_TOKEN_RECORDS);
  for (let index = start; index < records.length; index += 1) {
    const entry = records[index];
    if (entry === undefined) continue;
    sanitized.push({
      appId: entry.appId,
      projectId: entry.projectId,
      jti: isRawJwtLike(entry.jti) ? 'redacted' : entry.jti,
      limitedUse: entry.limitedUse,
      iat: entry.iat,
      exp: entry.exp,
      issuedBy: entry.issuedBy,
    });
  }
  if (sanitized.length === 0) {
    recordMap().delete(sandbox as object);
    return;
  }
  recordMap().set(sandbox as object, sanitized);
}

/** Read recorded token metadata newest-first (read-only; emits zero events). */
export function listAppCheckTokenRecords(
  sandbox: Sandbox,
  options: ListAppCheckTokenOptions = {},
): AppCheckTokenRecord[] {
  if (!isLocalSandbox(sandbox)) return [];
  const ring = recordMap().get(sandbox as object);
  if (ring === undefined || ring.length === 0) return [];
  const includeExpired = options.includeExpired !== false;
  const nowSeconds = Math.floor((options.nowMillis ?? getClock(sandbox).now()) / 1000);
  const filterAppId =
    typeof options.appId === 'string' && options.appId.length > 0 ? options.appId : undefined;
  const maxItems =
    typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0
      ? Math.min(Math.floor(options.limit), MAX_APP_CHECK_TOKEN_RECORDS)
      : MAX_APP_CHECK_TOKEN_RECORDS;

  const result: AppCheckTokenRecord[] = [];
  for (let i = ring.length - 1; i >= 0 && result.length < maxItems; i -= 1) {
    const entry = ring[i]!;
    if (filterAppId !== undefined && entry.appId !== filterAppId) continue;
    if (!includeExpired && entry.exp <= nowSeconds) continue;
    result.push({ ...entry });
  }
  return result;
}

/** Clear recorded minted-token metadata for `sandbox` (used on sandbox reset). */
export function clearAppCheckTokenRecords(sandbox: Sandbox): void {
  if (!isLocalSandbox(sandbox)) return;
  recordMap().delete(sandbox as object);
}

/** Emit an App Check `service_mutation` event onto `sandbox`, swallowing errors. */
export function emitAppCheckEvent(
  sandbox: Sandbox | undefined,
  op: AppCheckEventOperation,
  target?: string,
  detail?: Record<string, unknown>,
): void {
  if (!isLocalSandbox(sandbox)) return;
  try {
    const safeTarget =
      typeof target === 'string' && target.length > 0 && !isRawJwtLike(target)
        ? target
        : undefined;
    emitSandboxEvent(
      sandbox,
      makeServiceMutationEvent({
        at: getClock(sandbox).now(),
        service: 'app_check',
        op,
        ...(safeTarget !== undefined ? { path: safeTarget } : {}),
        auth: null,
        ...(detail !== undefined ? { detail } : {}),
      }),
      { service: 'app_check' },
    );
  } catch {
    // Observational -- never break App Check calls.
  }
}
