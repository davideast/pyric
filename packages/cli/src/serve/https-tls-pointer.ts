/**
 * Mode-600 workspace TLS pointer management and pinned HTTPS probing for local
 * loopback sandbox hosts (such as HTTPS Vite dev servers with self-signed or
 * plugin-generated certificates).
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeAdvertisedMaxFrameBytes } from '../bridge/frame-limits.js';
import { portSuffix, stripHostBrackets } from './advertised-host.js';
import type { AnsweringHost } from './discovery-health.js';
import { fetchLoopbackTarget, resolveSessionTokenForTarget } from './local-session-token.js';
import { writeMode600FileSync } from './mode600-file.js';
import { isLoopbackAddress } from './peer.js';
import { TLS_POINTER_REL } from './workspace-boundary.js';

export interface TlsPointerPayload {
  readonly port: number;
  readonly url: string;
  readonly instanceId?: string;
  readonly tls: {
    readonly ca: readonly string[];
    readonly fingerprint256: string;
  };
}

interface DiskTlsPointerEntry {
  pid?: unknown;
  port?: unknown;
  instanceId?: unknown;
  tls?: {
    fingerprint256?: unknown;
  };
}

function isProcessAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM';
  }
}

/**
 * Writes `.pyric/tls.json` (`0o600`) alongside `.pyric/serve.json` with the
 * pinned leaf certificate and SHA-256 fingerprint for an active HTTPS host.
 * Returns an idempotent cleanup closure that deletes the file only if this
 * process still owns the matching entry.
 */
export function writeOwnedTlsPointerFile(
  projectDir: string,
  info: TlsPointerPayload,
): () => void {
  const tlsFile = join(projectDir, TLS_POINTER_REL);
  if (existsSync(tlsFile)) {
    try {
      const existing = JSON.parse(readFileSync(tlsFile, 'utf8')) as DiskTlsPointerEntry;
      const heldByOtherProcess =
        typeof existing.pid === 'number' &&
        existing.pid !== process.pid &&
        isProcessAlive(existing.pid) &&
        existing.port !== info.port &&
        (info.instanceId === undefined || existing.instanceId !== info.instanceId);
      if (heldByOtherProcess) return () => {};
    } catch {
      // Malformed file can be safely replaced.
    }
  }
  const record: Record<string, unknown> = {
    pid: process.pid,
    port: info.port,
    url: info.url,
    tls: {
      ca: [...info.tls.ca],
      fingerprint256: info.tls.fingerprint256,
    },
  };
  if (info.instanceId !== undefined && info.instanceId.length > 0) {
    record.instanceId = info.instanceId;
  }
  try {
    writeMode600FileSync(tlsFile, `${JSON.stringify(record, null, 2)}\n`);
  } catch {
    return () => {};
  }
  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    try {
      if (!existsSync(tlsFile)) return;
      const current = JSON.parse(readFileSync(tlsFile, 'utf8')) as DiskTlsPointerEntry;
      if (
        current.pid === process.pid &&
        current.port === info.port &&
        current.tls?.fingerprint256 === info.tls.fingerprint256
      ) {
        rmSync(tlsFile, { force: true });
      }
    } catch {
      // Best-effort cleanup.
    }
  };
}

export type HttpsHostUrlAnswer =
  | { readonly kind: 'host'; readonly host: AnsweringHost }
  | { readonly kind: 'no-answer' }
  | { readonly kind: 'host-refused'; readonly base: string; readonly detail: string }
  | { readonly kind: 'not-a-host'; readonly base: string }
  | { readonly kind: 'tls-error'; readonly base: string; readonly code: string; readonly message: string };

const TLS_CERT_ERROR_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_GET_ISSUER_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
]);

const ANSI_ESCAPE = /(?:\u001b\[|\u009b)[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const LINE_BREAK_OR_TAB = /[\r\n\t\v\f\u0085\u2028\u2029]+/g;
const TERMINAL_CONTROL_OR_BIDI =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const MARKUP_TAG = /<(?:!doctype|html|head|body|title|div|p|h[1-6]|pre|script|xml)\b/i;

function sanitizeDetail(text: string): string {
  return text
    .replace(ANSI_ESCAPE, '')
    .replace(LINE_BREAK_OR_TAB, ' ')
    .replace(TERMINAL_CONTROL_OR_BIDI, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

async function forbiddenDetail(response: Response): Promise<string> {
  let raw: string;
  try {
    raw = (await response.text()).trim();
  } catch {
    return '';
  }
  if (raw === '') return '';
  const contentType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (contentType === 'application/json' || contentType.endsWith('+json')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null && 'error' in parsed && typeof parsed.error === 'string') {
        return sanitizeDetail(parsed.error);
      }
    } catch {
      return '';
    }
    return '';
  }
  if (contentType !== '' && contentType !== 'text/plain') return '';
  const trimmedStart = raw.trimStart();
  if (trimmedStart.startsWith('<') || MARKUP_TAG.test(trimmedStart)) return '';
  return sanitizeDetail(raw);
}

function classifyTlsError(error: unknown): { code: string; message: string } | null {
  if (!(error instanceof Error)) return null;
  const errObj = error as Error & { code?: unknown; cause?: unknown };
  const causeObj =
    typeof errObj.cause === 'object' && errObj.cause !== null
      ? (errObj.cause as { code?: unknown; message?: unknown })
      : undefined;
  const code =
    typeof errObj.code === 'string' && errObj.code.length > 0
      ? errObj.code
      : typeof causeObj?.code === 'string' && causeObj.code.length > 0
        ? causeObj.code
        : '';
  const detailMessage =
    typeof causeObj?.message === 'string' && causeObj.message.length > 0
      ? causeObj.message
      : errObj.message;
  if (TLS_CERT_ERROR_CODES.has(code)) {
    return { code, message: detailMessage };
  }
  if (detailMessage.includes('presented a certificate other than the dev server')) {
    return { code: 'PYRIC_TLS_PIN_MISMATCH', message: detailMessage };
  }
  if (/self[- ]signed certificate|unable to verify the first certificate/i.test(detailMessage)) {
    return { code: code || 'DEPTH_ZERO_SELF_SIGNED_CERT', message: detailMessage };
  }
  return null;
}

function isLoopbackHost(hostname: string): boolean {
  const clean = stripHostBrackets(hostname.trim().replace(/\.+$/, '')).toLowerCase();
  return clean === 'localhost' || isLoopbackAddress(clean);
}

function httpsCandidateBases(parsed: URL): string[] {
  const port = parsed.port === '' ? 443 : Number(parsed.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return [];
  const cleanHost = stripHostBrackets(parsed.hostname.trim()).toLowerCase();
  if (cleanHost === 'localhost') {
    return [`https://127.0.0.1:${port}`, `https://[::1]:${port}`, parsed.origin];
  }
  if (cleanHost === '127.0.0.1') {
    return [`https://127.0.0.1:${port}`, `https://[::1]:${port}`];
  }
  if (cleanHost === '::1') {
    return [`https://[::1]:${port}`, `https://127.0.0.1:${port}`];
  }
  return [parsed.origin];
}

/**
 * Probes an explicit `https://` host URL using pinned loopback TLS trust for
 * that origin when available (leaving global TLS verification untouched).
 */
export async function probeHttpsHostUrlAnswer(
  rawUrl: string,
  cwd: string,
  expectedInstanceId?: string | null,
): Promise<HttpsHostUrlAnswer> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { kind: 'no-answer' };
  }
  if (parsed.protocol !== 'https:') return { kind: 'no-answer' };
  const candidates = httpsCandidateBases(parsed);
  let refused: { base: string; detail: string } | null = null;
  let notHostBase: string | null = null;
  let tlsError: { base: string; code: string; message: string } | null = null;

  for (const base of candidates) {
    const port = parsed.port === '' ? 443 : Number(parsed.port);
    const token = resolveSessionTokenForTarget({ url: base, port, cwd });
    const headers: Record<string, string> = { accept: 'application/json' };
    if (token !== undefined) headers['x-pyric-session-token'] = token;
    try {
      const response = await fetchLoopbackTarget(
        `${base}/__pyric/health`,
        { headers, signal: AbortSignal.timeout(1_000) },
        cwd,
      );
      if (response.status === 503) continue;
      if (response.status === 403) {
        refused ??= { base, detail: await forbiddenDetail(response) };
        continue;
      }
      if (response.status !== 200) {
        notHostBase ??= base;
        continue;
      }
      const body = (await response.json()) as {
        mode?: unknown;
        instanceId?: unknown;
        maxFrameBytes?: unknown;
      };
      if (body?.mode !== 'sandbox') {
        notHostBase ??= base;
        continue;
      }
      const instanceId = typeof body.instanceId === 'string' ? body.instanceId : null;
      if (expectedInstanceId && instanceId !== null && instanceId !== expectedInstanceId) {
        continue;
      }
      const maxFrameBytes = normalizeAdvertisedMaxFrameBytes(body.maxFrameBytes);
      return {
        kind: 'host',
        host: {
          base: base.replace(/\/$/, ''),
          instanceId,
          ...(maxFrameBytes !== undefined ? { maxFrameBytes } : {}),
        },
      };
    } catch (error) {
      const classified = classifyTlsError(error);
      if (classified !== null) {
        tlsError ??= { base, code: classified.code, message: classified.message };
      }
    }
  }

  if (refused !== null) return { kind: 'host-refused', base: refused.base, detail: refused.detail };
  if (notHostBase !== null) return { kind: 'not-a-host', base: notHostBase };
  if (tlsError !== null) {
    return { kind: 'tls-error', base: tlsError.base, code: tlsError.code, message: tlsError.message };
  }
  return { kind: 'no-answer' };
}

/** Whether an HTTPS base serves Vite's `/@vite/env` module (using pinned loopback TLS trust when present). */
export async function servesHttpsViteClient(base: string, cwd: string): Promise<boolean> {
  try {
    const res = await fetchLoopbackTarget(
      `${base.replace(/\/$/, '')}/@vite/env`,
      { signal: AbortSignal.timeout(5_000) },
      cwd,
    );
    return res.status === 200;
  } catch {
    return false;
  }
}

export interface HttpToHttpsMismatch {
  readonly httpsUrl: string;
  readonly confirmedSandbox: boolean;
}

/**
 * When an explicit `http://` loopback URL fails to answer over plain HTTP,
 * checks whether the same loopback port is serving HTTPS so `pyric run` can
 * emit an actionable scheme-mismatch error instead of timing out silently.
 */
export async function detectHttpToHttpsMismatch(
  httpUrl: string,
  cwd: string,
): Promise<HttpToHttpsMismatch | null> {
  let parsed: URL;
  try {
    parsed = new URL(httpUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' || !isLoopbackHost(parsed.hostname)) return null;
  const httpsUrl = `https://${parsed.hostname}${portSuffix(parsed.port)}`;
  const answer = await probeHttpsHostUrlAnswer(httpsUrl, cwd);
  if (answer.kind === 'host') {
    return { httpsUrl, confirmedSandbox: true };
  }
  if (answer.kind === 'tls-error' || answer.kind === 'host-refused' || answer.kind === 'not-a-host') {
    return { httpsUrl, confirmedSandbox: false };
  }
  return null;
}
