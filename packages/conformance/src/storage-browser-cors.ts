/**
 * Read-only CORS preflight and secret-redaction primitives for modular
 * `rig: 'storage-browser'` probes.
 *
 * Checks `OPTIONS`, authenticated `GET`, and authenticated ranged `GET` on an
 * already-seeded Storage object before headless Chromium launches so missing
 * bucket CORS fails closed with an actionable message instead of hanging on
 * `firebase/storage` retries or mutating bucket configuration.
 */
import { retryOnStorageUnauthorized } from './storage-rules-propagation.ts';

const LOG_LABEL = '[storage-browser]';
export const STORAGE_API_ORIGIN = 'https://firebasestorage.googleapis.com';

interface VerifyStorageBrowserCorsOptions {
  readonly storageBucket: string;
  readonly objectPath: string;
  readonly origin: string;
  readonly idToken: string;
  readonly includeGmpId?: boolean;
  readonly fetchImpl?: (input: string, init: RequestInit) => Promise<Response>;
  readonly maxUnauthorizedAttempts?: number;
  readonly unauthorizedRetryDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export function redactStorageBrowserSecrets(
  text: string,
  secrets: readonly (string | undefined)[],
): string {
  let out = text;
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      out = out.replaceAll(secret, '<redacted>');
    }
  }
  return out;
}

export function formatStorageCorsRemediation(storageBucket: string, origin: string): string {
  return (
    `Allow GET from '${origin}' on gs://${storageBucket} via ` +
    `'gcloud storage buckets update gs://${storageBucket} --cors-file=cors.json' ` +
    `(origin: ["${origin}"], method: ["GET"], responseHeader: ["Content-Type", "Authorization", "Range", "X-Firebase-Storage-Version", "X-Firebase-GMPID"]), ` +
    'or set PYRIC_ORACLE_STORAGE_BROWSER_PORT to a localhost port already permitted by the bucket.'
  );
}

export function buildStorageMediaUrl(storageBucket: string, objectPath: string): string {
  const encodedBucket = encodeURIComponent(storageBucket);
  const encodedObject = encodeURIComponent(objectPath);
  return `${STORAGE_API_ORIGIN}/v0/b/${encodedBucket}/o/${encodedObject}?alt=media`;
}

function isOriginAllowed(headerValue: string | null, origin: string): boolean {
  if (headerValue === null) {
    return false;
  }
  const trimmed = headerValue.trim();
  return trimmed === '*' || trimmed === origin;
}

function parseHeaderTokens(headerValue: string | null): Set<string> {
  const tokens = new Set<string>();
  if (headerValue === null) {
    return tokens;
  }
  for (const part of headerValue.split(',')) {
    const normalized = part.trim().toLowerCase();
    if (normalized !== '') {
      tokens.add(normalized);
    }
  }
  return tokens;
}

function isRequestHeaderAllowed(allowedTokens: ReadonlySet<string>, header: string): boolean {
  // Per the Fetch standard, wildcard '*' in Access-Control-Allow-Headers does
  // not match the 'authorization' header; it must be listed explicitly.
  if (header === 'authorization') {
    return allowedTokens.has('authorization');
  }
  return allowedTokens.has('*') || allowedTokens.has(header);
}

async function drainResponse(response: Response): Promise<void> {
  await response.arrayBuffer().catch(() => undefined);
}

function createUnauthorizedPreflightError(step: string, storageBucket: string): Error {
  const err = new Error(
    `${LOG_LABEL} CORS preflight ${step} on gs://${storageBucket} returned HTTP 403 (storage/unauthorized).`,
  );
  return Object.assign(err, { code: 'storage/unauthorized' });
}

function assertAllowedOrigin(options: {
  step: string;
  status: number;
  allowOrigin: string | null;
  storageBucket: string;
  origin: string;
}): void {
  if (isOriginAllowed(options.allowOrigin, options.origin)) {
    return;
  }
  const received = options.allowOrigin === null ? '<missing>' : `'${options.allowOrigin}'`;
  throw new Error(
    `${LOG_LABEL} CORS preflight ${options.step} failed for gs://${options.storageBucket} ` +
      `from origin '${options.origin}' (HTTP ${options.status}, Access-Control-Allow-Origin: ${received}). ` +
      formatStorageCorsRemediation(options.storageBucket, options.origin),
  );
}

/**
 * Performs a read-only CORS check against an already-seeded Storage object
 * (`OPTIONS`, authenticated `GET`, and authenticated ranged `GET`) so missing
 * bucket CORS fails closed with an actionable message before Chromium launches.
 */
export async function verifyStorageBrowserCors(
  options: VerifyStorageBrowserCorsOptions,
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? ((input: string, init: RequestInit) => fetch(input, init));
  const mediaUrl = buildStorageMediaUrl(options.storageBucket, options.objectPath);
  const requiredHeaders = ['authorization', 'range', 'x-firebase-storage-version'];
  if (options.includeGmpId === true) {
    requiredHeaders.push('x-firebase-gmpid');
  }

  const retryOptions = {
    maxAttempts: options.maxUnauthorizedAttempts,
    retryDelayMs: options.unauthorizedRetryDelayMs,
    sleep: options.sleep,
  };

  try {
    const preflight = await fetchImpl(mediaUrl, {
      method: 'OPTIONS',
      headers: {
        Origin: options.origin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': requiredHeaders.join(','),
      },
    });
    await drainResponse(preflight);
    if (!preflight.ok) {
      throw new Error(
        `${LOG_LABEL} CORS preflight OPTIONS failed for gs://${options.storageBucket} ` +
          `from origin '${options.origin}' with HTTP ${preflight.status}. ` +
          formatStorageCorsRemediation(options.storageBucket, options.origin),
      );
    }
    assertAllowedOrigin({
      step: 'OPTIONS',
      status: preflight.status,
      allowOrigin: preflight.headers.get('access-control-allow-origin'),
      storageBucket: options.storageBucket,
      origin: options.origin,
    });
    const allowMethodsRaw = preflight.headers.get('access-control-allow-methods');
    const allowedMethods = parseHeaderTokens(allowMethodsRaw);
    if (!allowedMethods.has('get') && !allowedMethods.has('*')) {
      const received = allowMethodsRaw === null ? '<missing>' : `'${allowMethodsRaw}'`;
      throw new Error(
        `${LOG_LABEL} CORS preflight OPTIONS for gs://${options.storageBucket} does not allow GET ` +
          `(Access-Control-Allow-Methods: ${received}). ` +
          formatStorageCorsRemediation(options.storageBucket, options.origin),
      );
    }
    const allowHeadersRaw = preflight.headers.get('access-control-allow-headers');
    const allowedHeaders = parseHeaderTokens(allowHeadersRaw);
    const missingHeaders = requiredHeaders.filter(
      (header) => !isRequestHeaderAllowed(allowedHeaders, header),
    );
    if (missingHeaders.length > 0) {
      const received = allowHeadersRaw === null ? '<missing>' : `'${allowHeadersRaw}'`;
      throw new Error(
        `${LOG_LABEL} CORS preflight OPTIONS for gs://${options.storageBucket} is missing allowed ` +
          `request header(s) [${missingHeaders.join(', ')}] (Access-Control-Allow-Headers: ${received}). ` +
          formatStorageCorsRemediation(options.storageBucket, options.origin),
      );
    }

    const checkGet = async (step: string, rangeHeader: string | null): Promise<void> => {
      await retryOnStorageUnauthorized(async () => {
        const headers: Record<string, string> = {
          Origin: options.origin,
          Authorization: `Firebase ${options.idToken}`,
        };
        if (rangeHeader !== null) {
          headers.Range = rangeHeader;
        }
        const response = await fetchImpl(mediaUrl, { method: 'GET', headers });
        await drainResponse(response);
        if (response.status === 403) {
          throw createUnauthorizedPreflightError(step, options.storageBucket);
        }
        const statusOk =
          response.status === 200 || (rangeHeader !== null && response.status === 206);
        if (!statusOk) {
          throw new Error(
            `${LOG_LABEL} CORS preflight ${step} on gs://${options.storageBucket} ` +
              `returned unexpected HTTP ${response.status} for '${options.objectPath}'.`,
          );
        }
        assertAllowedOrigin({
          step,
          status: response.status,
          allowOrigin: response.headers.get('access-control-allow-origin'),
          storageBucket: options.storageBucket,
          origin: options.origin,
        });
      }, retryOptions);
    };

    await checkGet('GET', null);
    await checkGet('GET (Range)', 'bytes=0-6');
  } catch (err) {
    if (err instanceof Error) {
      const redacted = redactStorageBrowserSecrets(err.message, [options.idToken]);
      if (redacted !== err.message) {
        const sanitized = new Error(redacted);
        sanitized.name = err.name;
        const code = (err as { code?: unknown }).code;
        if (typeof code === 'string') {
          Object.assign(sanitized, { code });
        }
        throw sanitized;
      }
    }
    throw err;
  }
}
