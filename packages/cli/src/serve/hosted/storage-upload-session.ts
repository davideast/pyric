/**
 * Resumable upload session handler for the hosted HTTP byte route.
 *
 * Handles CORS preflight and response headers for a session's configured
 * origin, enforces optional `expectedSize` (from `metadata.contentLength`) on
 * single-shot PUTs, `Content-Range` totals, and streamed bodies, and rejects
 * expired sessions with HTTP 410 (or 404 once pruned).
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { getHeader, timingSafeTokenMatch } from '../server.js';
import type { ScopedStorageBackend, UploadProgress } from './persistence/storage.js';

/** A pending upload session, as the route sees it. */
export interface UploadSessionView {
  /** Authorizes sending this session's bytes, and nothing else. */
  token: string;
  /** The page origin whose cross-origin requests the session answers. */
  origin?: string;
  /** The upload holding the session's bytes, once its size is known. */
  uploadId?: string;
  /** Exact total byte length bound at session creation (`metadata.contentLength`). */
  expectedSize?: number;
  /** Epoch millisecond instant at which this session expires. */
  expiresAt?: number;
}

export interface UploadSessions {
  get(sessionId: string): UploadSessionView | undefined;
  /** Begin the upload that holds the session's `size` bytes; resolves its upload id. */
  open(sessionId: string, size: number): Promise<string>;
  /** Create the session's object from its complete upload; resolves the object's metadata. */
  finish(sessionId: string): Promise<unknown>;
}

export interface UploadSessionRouteContext {
  storage: Pick<ScopedStorageBackend, 'uploadProgress'>;
  sessions: UploadSessions;
  now: () => number;
  refuse: (
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    message: string,
    headers?: Record<string, string>,
  ) => void;
  endOrCloseIfUnread: (
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    headers: Record<string, string>,
    body?: string,
  ) => void;
  appendBody: (
    req: IncomingMessage,
    res: ServerResponse,
    uploadId: string,
    start: number,
    progress: UploadProgress,
    headers: Record<string, string>,
    expectedBytes?: number,
    expectedLabel?: string,
  ) => Promise<UploadProgress | undefined>;
  reportProgress: (
    req: IncomingMessage,
    res: ServerResponse,
    progress: UploadProgress,
    headers?: Record<string, string>,
  ) => void;
}

function isExpiredSession(session: UploadSessionView, now: () => number): boolean {
  return session.expiresAt !== undefined && now() >= session.expiresAt;
}

function isObjectNotFoundError(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    (error as { code?: unknown }).code === 'storage/object-not-found'
  );
}

/** CORS headers for the session's origin, when the request comes from it. */
function corsFor(req: IncomingMessage, session: UploadSessionView): Record<string, string> {
  const origin = getHeader(req, 'origin');
  const fromSessionOrigin = origin !== undefined && session.origin !== undefined && origin === session.origin;
  if (!fromSessionOrigin) return {};
  return { 'access-control-allow-origin': origin, 'access-control-expose-headers': 'range', vary: 'origin' };
}

/** Whether `origin` matches an active upload session and its capability token. */
export function uploadSessionAllowsOrigin(
  session: UploadSessionView | undefined,
  token: string | undefined,
  origin: string,
  now: () => number,
): boolean {
  if (session === undefined || isExpiredSession(session, now)) return false;
  if (session.origin !== origin) return false;
  return timingSafeTokenMatch(token, session.token);
}

function parseStrictNonNegativeInt(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return Number.NaN;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : Number.NaN;
}

export async function receiveUploadSession(
  ctx: UploadSessionRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  sessionId: string,
  session: UploadSessionView,
): Promise<void> {
  const authorized = timingSafeTokenMatch(url.searchParams.get('upload_token') ?? undefined, session.token);
  const cors = authorized ? corsFor(req, session) : {};
  const preflight = req.method === 'OPTIONS';

  if (isExpiredSession(session, ctx.now)) {
    if (!authorized) {
      const msg = preflight
        ? 'This upload session does not answer requests from this origin.'
        : 'This URL carries no token for this upload.';
      return ctx.refuse(req, res, 403, msg);
    }
    if (preflight && Object.keys(cors).length === 0) {
      return ctx.refuse(req, res, 403, 'This upload session does not answer requests from this origin.');
    }
    return ctx.refuse(req, res, 410, 'Upload session has expired.', cors);
  }

  if (preflight) {
    const allowed = Object.keys(cors).length > 0;
    if (!allowed) return ctx.refuse(req, res, 403, 'This upload session does not answer requests from this origin.');
    const requested = getHeader(req, 'access-control-request-headers');
    const preflightHeaders: Record<string, string> = {
      ...cors,
      'access-control-allow-methods': 'PUT',
      'access-control-max-age': '3600',
    };
    if (requested !== undefined) {
      preflightHeaders['access-control-allow-headers'] = requested;
    }
    ctx.endOrCloseIfUnread(req, res, 204, preflightHeaders);
    return;
  }

  const sends = req.method === 'PUT';
  if (!sends) {
    return ctx.refuse(req, res, 405, 'An upload session takes its bytes with PUT.', { ...cors, allow: 'PUT, OPTIONS' });
  }
  if (!authorized) {
    return ctx.refuse(req, res, 403, 'This URL carries no token for this upload.');
  }

  // No Content-Range sends the whole object; `bytes a-b/total` sends a
  // slice; `bytes */total` asks what the host holds.
  const contentRange = getHeader(req, 'content-range')?.trim();
  const askMatch = contentRange === undefined ? null : /^bytes \*\/(\d+|\*)$/.exec(contentRange);
  const asking = askMatch !== null;
  const slice = contentRange === undefined ? undefined : /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(contentRange);
  const unreadable = contentRange !== undefined && !asking && slice === null;
  if (unreadable) {
    return ctx.refuse(req, res, 400, 'Content-Range must be "bytes a-b/total" or "bytes */total".', cors);
  }

  const expectedSize = session.expectedSize;
  let uploadId = session.uploadId;
  if (asking) {
    const progress = uploadId !== undefined ? await ctx.storage.uploadProgress(uploadId) : undefined;
    const askedTotalRaw = askMatch[1];
    if (askedTotalRaw !== undefined && askedTotalRaw !== '*') {
      const askedTotal = parseStrictNonNegativeInt(askedTotalRaw);
      if (!Number.isSafeInteger(askedTotal)) {
        return ctx.refuse(req, res, 400, 'Content-Range total must be a non-negative integer.', cors);
      }
      if (expectedSize !== undefined && askedTotal !== expectedSize) {
        return ctx.refuse(
          req,
          res,
          400,
          `Upload session expects ${expectedSize} bytes; Content-Range names ${askedTotalRaw}.`,
          cors,
        );
      }
      if (progress !== undefined && askedTotal !== progress.size) {
        return ctx.refuse(
          req,
          res,
          400,
          `The upload session holds an object of ${progress.size} bytes; Content-Range names ${askedTotalRaw}.`,
          cors,
        );
      }
    }
    // Nothing received yet: Resume Incomplete with no Range.
    return ctx.reportProgress(req, res, progress ?? { received: 0, size: Number.POSITIVE_INFINITY }, cors);
  }

  const whole = slice === undefined || slice === null;
  const total = whole ? undefined : slice[3];
  let sliceStart = 0;
  let expectedBytes: number | undefined;

  if (!whole) {
    sliceStart = Number(slice[1]);
    const sliceEnd = Number(slice[2]);
    const backwards = !Number.isSafeInteger(sliceStart) || !Number.isSafeInteger(sliceEnd) || sliceEnd < sliceStart;
    if (backwards) {
      return ctx.refuse(req, res, 400, 'Content-Range end byte must be at least start byte.', cors);
    }
    if (total !== undefined && total !== '*') {
      const parsedTotal = parseStrictNonNegativeInt(total);
      if (!Number.isSafeInteger(parsedTotal)) {
        return ctx.refuse(req, res, 400, 'Content-Range total must be a non-negative integer.', cors);
      }
      if (expectedSize !== undefined && parsedTotal !== expectedSize) {
        return ctx.refuse(
          req,
          res,
          400,
          `Upload session expects ${expectedSize} bytes; Content-Range names ${total}.`,
          cors,
        );
      }
      if (sliceEnd >= parsedTotal) {
        return ctx.refuse(req, res, 400, `Content-Range end byte ${sliceEnd} exceeds declared total ${total}.`, cors);
      }
    }
    if (expectedSize !== undefined && sliceEnd >= expectedSize) {
      return ctx.refuse(
        req,
        res,
        400,
        `Content-Range end byte ${sliceEnd} exceeds upload session expected size ${expectedSize}.`,
        cors,
      );
    }
    expectedBytes = sliceEnd - sliceStart + 1;
  } else {
    const rawContentLength = getHeader(req, 'content-length');
    if (rawContentLength !== undefined) {
      const parsedLength = parseStrictNonNegativeInt(rawContentLength);
      if (!Number.isSafeInteger(parsedLength)) {
        return ctx.refuse(req, res, 400, `Invalid Content-Length: ${rawContentLength}.`, cors);
      }
      if (expectedSize !== undefined && parsedLength !== expectedSize) {
        return ctx.refuse(
          req,
          res,
          400,
          `Upload session expects ${expectedSize} bytes; Content-Length declares ${parsedLength}.`,
          cors,
        );
      }
      expectedBytes = parsedLength;
    } else if (expectedSize !== undefined) {
      expectedBytes = expectedSize;
    }
  }

  if (uploadId === undefined) {
    let size = Number.NaN;
    if (whole) {
      if (expectedBytes !== undefined) {
        size = expectedBytes;
      }
    } else if (total !== undefined && total !== '*') {
      size = parseStrictNonNegativeInt(total);
    } else if (expectedSize !== undefined) {
      size = expectedSize;
    }
    const sized = Number.isSafeInteger(size) && size >= 0;
    if (!sized) {
      let message = 'The first Content-Range of an upload session must name the total size ("bytes a-b/total"). This sandbox does not take an unknown total.';
      if (whole) {
        message = 'Send the object in one PUT with Content-Length, or in Content-Range slices whose first one names the total size.';
      }
      return ctx.refuse(req, res, whole ? 411 : 400, message, cors);
    }
    try {
      uploadId = await ctx.sessions.open(sessionId, size);
    } catch (error) {
      const status = isObjectNotFoundError(error) ? 404 : 400;
      return ctx.refuse(req, res, status, error instanceof Error ? error.message : String(error), cors);
    }
  }

  const progress = await ctx.storage.uploadProgress(uploadId);
  const lost = progress === undefined;
  if (lost) {
    return ctx.refuse(req, res, 404, 'No such upload.', cors);
  }
  if (whole) {
    if (expectedBytes !== undefined && expectedBytes !== progress.size) {
      return ctx.refuse(
        req,
        res,
        400,
        `The upload session holds an object of ${progress.size} bytes; Content-Length declares ${expectedBytes}.`,
        cors,
      );
    }
    expectedBytes ??= progress.size;
  } else {
    const contradicts = total !== undefined && total !== '*' && Number(total) !== progress.size;
    if (contradicts) {
      return ctx.refuse(
        req,
        res,
        400,
        `The upload session holds an object of ${progress.size} bytes; Content-Range names ${total}.`,
        cors,
      );
    }
    if (expectedBytes !== undefined && sliceStart + expectedBytes > progress.size) {
      return ctx.refuse(req, res, 400, `Content-Range end byte exceeds upload session size ${progress.size}.`, cors);
    }
  }

  const start = whole ? 0 : sliceStart;
  const expectedLabel = whole ? 'Upload session' : 'Content-Range';
  const latest = await ctx.appendBody(req, res, uploadId, start, progress, cors, expectedBytes, expectedLabel);
  const refused = latest === undefined;
  if (refused) return;
  const complete = latest.received === latest.size;
  if (!complete) return ctx.reportProgress(req, res, latest, cors);
  try {
    const metadata = await ctx.sessions.finish(sessionId);
    res.writeHead(200, { ...cors, 'content-type': 'application/json' }).end(JSON.stringify(metadata));
  } catch (error) {
    const status = isObjectNotFoundError(error) ? 404 : 500;
    ctx.refuse(req, res, status, error instanceof Error ? error.message : String(error), cors);
  }
}
