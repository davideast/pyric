/**
 * Pure and injectable guards for run-scoped Firestore `sdk-probes`: rules-target
 * assembly, transient-error filtering, bounded timeouts, rules-propagation and
 * auth-canary readiness loops, and REST v1 document seeding with `doubleValue`
 * read-back verification.
 *
 * Imports zero Firebase SDK or credential modules at runtime so modular probe
 * loading and inert previews stay fast and credential-free.
 */
import { FirestoreQueryTimeoutError } from './firestore-probe-outcomes.ts';
import type { OracleRulesTarget } from './oracle-rules-session.ts';

const FIRESTORE_REST_API = 'https://firestore.googleapis.com/v1';
const DEFAULT_OP_TIMEOUT_MS = 20_000;
const DEFAULT_READY_TIMEOUT_MS = 90_000;
const DEFAULT_READY_CONSECUTIVE = 5;
const DEFAULT_READY_POLL_MS = 1_000;
const DEFAULT_READY_SETTLE_MS = 15_000;
const DEFAULT_AUTH_TIMEOUT_MS = 15_000;
const DEFAULT_AUTH_POLL_MS = 250;
const DEFAULT_AUTH_SETTLE_MS = 100;
const DEFAULT_AUTH_READ_TIMEOUT_MS = 5_000;
const DEFAULT_REST_TIMEOUT_MS = 15_000;

const TRANSIENT_FIRESTORE_CODES: ReadonlySet<string> = new Set([
  'unavailable',
  'deadline-exceeded',
  'internal',
  'resource-exhausted',
]);

const TRANSIENT_AUTH_CODES: ReadonlySet<string> = new Set([
  'auth/too-many-requests',
  'auth/the-service-is-currently-unavailable.',
  'auth/the-service-is-currently-unavailable',
  'auth/network-request-failed',
]);

const AUTH_CANARY_RETRY_CODES: ReadonlySet<string> = new Set([
  'permission-denied',
  'unavailable',
  'unauthenticated',
  'cancelled',
]);

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function scrubScopedFirestoreRunPath(message: string): string {
  return message.replace(/__pyric_fs_probe\/[a-z0-9_]+\//g, '__pyric_fs_probe/<runId>/');
}

export function buildScopedFirestoreRulesTarget(options: {
  marker: string;
  block: string;
}): OracleRulesTarget {
  const freshRules = [
    "rules_version = '2';",
    'service cloud.firestore {',
    '  match /databases/{database}/documents {',
    options.block,
    '    match /{document=**} { allow read, write: if false; }',
    '  }',
    '}',
    '',
  ].join('\n');
  return {
    service: 'Firestore',
    release: 'cloud.firestore',
    rulesFileName: 'firestore.rules',
    marker: options.marker,
    freshRules,
    insertAfter: /(match\s+\/databases\/\{database\}\/documents\s*\{)/,
    insertAfterDescription: '`match /databases/{database}/documents`',
    block: `\n${options.block}\n`,
  };
}

export function firestoreErrorCodeOf(err: unknown): string {
  if (err !== null && typeof err === 'object' && 'code' in err) {
    const raw = (err as { code?: unknown }).code;
    if (typeof raw === 'string' && raw.length > 0) {
      return raw;
    }
  }
  return 'unknown';
}

export function isNonRecordableFirestoreError(err: unknown): boolean {
  if (err instanceof FirestoreQueryTimeoutError) {
    return true;
  }
  const code = firestoreErrorCodeOf(err);
  if (TRANSIENT_FIRESTORE_CODES.has(code) || TRANSIENT_AUTH_CODES.has(code)) {
    return true;
  }
  if (err instanceof Error) {
    for (const authCode of TRANSIENT_AUTH_CODES) {
      if (err.message.includes(authCode)) {
        return true;
      }
    }
  }
  return false;
}

export async function withFirestoreProbeTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new FirestoreQueryTimeoutError(timeoutMs, label));
    }, timeoutMs);
  });
  try {
    return await Promise.race([operation, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export async function captureFirestoreOutcome(
  run: () => Promise<unknown>,
  options: { timeoutMs?: number; label?: string } = {},
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_OP_TIMEOUT_MS;
  const label = options.label ?? 'firestore operation';
  try {
    await withFirestoreProbeTimeout(Promise.resolve().then(run), timeoutMs, label);
    return 'allowed';
  } catch (err) {
    if (isNonRecordableFirestoreError(err)) {
      throw err;
    }
    return `error:${firestoreErrorCodeOf(err)}`;
  }
}

export async function waitForFirestoreRulesReady(options: {
  label: string;
  check: (round: number) => Promise<void>;
  timeoutMs?: number;
  requiredConsecutive?: number;
  pollMs?: number;
  settleMs?: number;
  perCheckTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const requiredConsecutive = options.requiredConsecutive ?? DEFAULT_READY_CONSECUTIVE;
  const pollMs = options.pollMs ?? DEFAULT_READY_POLL_MS;
  const settleMs = options.settleMs ?? DEFAULT_READY_SETTLE_MS;
  const perCheckTimeoutMs = options.perCheckTimeoutMs ?? DEFAULT_REST_TIMEOUT_MS;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;

  const deadline = now() + timeoutMs;
  let consecutive = 0;
  let round = 0;
  let lastError = 'none';

  while (consecutive < requiredConsecutive) {
    if (now() > deadline) {
      throw new Error(
        `Timed out waiting for ${options.label} rules propagation after ${round} round(s) (last error: ${lastError})`,
      );
    }
    round += 1;
    try {
      await withFirestoreProbeTimeout(
        options.check(round),
        perCheckTimeoutMs,
        `${options.label} readiness round ${round}`,
      );
      consecutive += 1;
    } catch (err) {
      consecutive = 0;
      lastError = firestoreErrorCodeOf(err);
      if (lastError === 'unknown' && err instanceof Error) {
        lastError = err.message.slice(0, 160);
      }
    }
    if (pollMs > 0) {
      await sleep(pollMs);
    }
  }
  if (settleMs > 0) {
    await sleep(settleMs);
  }
}

function waitForIdTokenUid(options: {
  expectedUid: string | null;
  subscribeIdToken: (listener: (uid: string | null) => void) => () => void;
  timeoutMs: number;
  label: string;
}): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let unsubscribe: (() => void) | undefined;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (unsubscribe !== undefined) unsubscribe();
      reject(new FirestoreQueryTimeoutError(options.timeoutMs, `${options.label} id-token change`));
    }, options.timeoutMs);

    const stop = options.subscribeIdToken((uid) => {
      if (settled || uid !== options.expectedUid) return;
      settled = true;
      clearTimeout(timer);
      if (unsubscribe !== undefined) unsubscribe();
      resolve();
    });
    unsubscribe = stop;
    if (settled) {
      stop();
    }
  });
}

export async function waitForFirestoreAuthReady(options: {
  expectedUid: string | null;
  subscribeIdToken: (listener: (uid: string | null) => void) => () => void;
  readCanary: () => Promise<void>;
  timeoutMs?: number;
  pollMs?: number;
  settleMs?: number;
  perReadTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  label?: string;
}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_AUTH_POLL_MS;
  const settleMs = options.settleMs ?? DEFAULT_AUTH_SETTLE_MS;
  const perReadTimeoutMs = options.perReadTimeoutMs ?? DEFAULT_AUTH_READ_TIMEOUT_MS;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const label = options.label ?? 'auth transition';

  const deadline = now() + timeoutMs;
  await waitForIdTokenUid({
    expectedUid: options.expectedUid,
    subscribeIdToken: options.subscribeIdToken,
    timeoutMs,
    label,
  });
  if (settleMs > 0) {
    await sleep(settleMs);
  }

  let lastReason = 'none';
  for (;;) {
    try {
      await withFirestoreProbeTimeout(options.readCanary(), perReadTimeoutMs, `${label} canary`);
      return;
    } catch (err) {
      const code = firestoreErrorCodeOf(err);
      const isTimeout = err instanceof FirestoreQueryTimeoutError;
      if (!isTimeout && !AUTH_CANARY_RETRY_CODES.has(code)) {
        throw err;
      }
      if (isTimeout) {
        lastReason = 'timeout';
      } else {
        lastReason = code;
      }
      if (now() >= deadline) {
        throw new Error(
          `Timed out waiting for Firestore ${label} canary (last error: ${lastReason})`,
        );
      }
      if (pollMs > 0) {
        await sleep(pollMs);
      }
    }
  }
}

export interface ExpectedRestDoubleField {
  readonly path: readonly string[];
  readonly value: number;
}

type RestFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<Response>;

function redactToken(text: string, token: string): string {
  if (token.length === 0) return text;
  return text.split(token).join('<redacted>');
}

function assertStoredDoubleField(
  rootFields: Record<string, unknown> | undefined,
  expected: ExpectedRestDoubleField,
  documentPath: string,
): void {
  let currentFields: Record<string, unknown> | undefined = rootFields;
  for (let i = 0; i < expected.path.length; i += 1) {
    const segment = expected.path[i];
    if (segment === undefined || currentFields === undefined || !Object.hasOwn(currentFields, segment)) {
      throw new Error(
        `Firestore REST seed '${documentPath}' is missing field '${expected.path.join('.')}'`,
      );
    }
    const entry = currentFields[segment];
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(
        `Firestore REST seed '${documentPath}' field '${expected.path.join('.')}' is not a Value object`,
      );
    }
    const record = entry as Record<string, unknown>;
    if (i < expected.path.length - 1) {
      const mapValue = record.mapValue;
      if (mapValue === null || typeof mapValue !== 'object') {
        throw new Error(
          `Firestore REST seed '${documentPath}' segment '${segment}' is not a mapValue`,
        );
      }
      const nested = (mapValue as { fields?: unknown }).fields;
      if (nested === null || typeof nested !== 'object') {
        currentFields = undefined;
      } else {
        currentFields = nested as Record<string, unknown>;
      }
      continue;
    }
    if (!Object.hasOwn(record, 'doubleValue') || Object.hasOwn(record, 'integerValue')) {
      throw new Error(
        `Firestore REST seed '${documentPath}' did not store '${expected.path.join('.')}' as doubleValue`,
      );
    }
    if (Number(record.doubleValue) !== expected.value) {
      throw new Error(
        `Firestore REST seed '${documentPath}' stored '${expected.path.join('.')}' as ${String(record.doubleValue)}, expected ${expected.value}`,
      );
    }
  }
}

export async function seedFirestoreRestDocument(options: {
  projectId: string;
  documentPath: string;
  accessToken: string;
  fields: Record<string, unknown>;
  expectedDoubles?: readonly ExpectedRestDoubleField[];
  timeoutMs?: number;
  fetchImpl?: RestFetch;
}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_REST_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const encodedPath = options.documentPath
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  const url = `${FIRESTORE_REST_API}/projects/${encodeURIComponent(options.projectId)}/databases/(default)/documents/${encodedPath}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${options.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fields: options.fields }),
      signal: controller.signal,
    });
    const rawText = await response.text();
    if (!response.ok) {
      const detail = redactToken(rawText.trim(), options.accessToken).slice(0, 300);
      throw new Error(
        `Firestore REST PATCH failed for '${options.documentPath}' (HTTP ${response.status}): ${detail}`,
      );
    }
    const parsed = JSON.parse(rawText) as { fields?: Record<string, unknown> };
    for (const expected of options.expectedDoubles ?? []) {
      assertStoredDoubleField(parsed.fields, expected, options.documentPath);
    }
  } catch (err) {
    if (controller.signal.aborted) {
      throw new FirestoreQueryTimeoutError(timeoutMs, `REST PATCH ${options.documentPath}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
