/**
 * The Node host's HTTP byte route: object bytes move over plain HTTP while
 * rules and identity stay on the RPC.
 *
 *   GET  <prefix><bucket>/o/<path>?alt=media[&token=]   the object, or a Range of it
 *   PUT  <prefix><bucket>/o?name=&upload_id=&upload_token=   one upload's bytes
 *
 * A GET is authorized by a token in the object's `downloadTokens` (`?token=`),
 * as a Firebase download URL is, or by an explicit SDK byte-route header
 * (`x-pyric-session-token` when `requireSessionToken` is active, or
 * `x-pyric-byte-route: 1` in default sandbox mode). Ambient cookies never
 * authorize byte-route reads. A PUT is authorized only by the token bound to
 * that one upload. An upload continues from the offset the host holds, answered
 * with `308` and `Range` until it is complete; finishing it still commits over
 * the RPC through the engine.
 *
 * An upload session, as firebase-admin's `File.createResumableUpload` begins
 * one, has no size until its bytes arrive: one `PUT` with `Content-Length`, or
 * `Content-Range` slices whose first one names the total. The session's object
 * is created when its last byte arrives, and the session answers its origin's
 * cross-origin requests.
 */
import { createReadStream } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { answerAndClose } from '../../bridge/server/peer.js';
import { timingSafeTokenMatch, getHeader } from '../server.js';
import {
  UNTRUSTED_CONTENT_TYPE_OPTIONS,
  untrustedContentHeaders,
} from '../untrusted-content-headers.js';
import { STORAGE_ROUTE_PREFIX } from '../worker/protocol/storage.js';
import type { PyricWriteRefusal } from './own-writes.js';
import { UploadOffsetError, type ScopedStorageBackend, type UploadProgress } from './persistence/storage.js';
import {
  receiveUploadSession,
  uploadSessionAllowsOrigin,
  type UploadSessionRouteContext,
  type UploadSessions,
  type UploadSessionView,
} from './storage-upload-session.js';

export type { UploadSessionView };

export interface StorageByteRouteOptions {
  storage: Pick<ScopedStorageBackend, 'objectFile' | 'appendUpload' | 'uploadProgress'>;
  /** The per-boot session token; undefined refuses every session-token request. */
  sessionToken: string | undefined;
  /** Require `x-pyric-session-token` on SDK byte-route reads (defaults to `sessionToken !== undefined`). */
  requireSessionToken?: boolean;
  /** The token bound to a pending upload, or undefined when there is none. */
  uploadToken(uploadId: string): string | undefined;
  /** The bucket an object URL's bucket name stores its objects in. Absent, the name itself. */
  bucketOf?(name: string): string;
  /** Upload sessions, which this route commits when their last byte arrives. */
  sessions?: UploadSessions;
  /** Clock used when checking upload session expiry (defaults to `Date.now`). */
  now?: () => number;
  /** Live mode's refusal of pyric's own writes; refuses every byte-route upload before it runs. */
  ownWriteRefusal?: PyricWriteRefusal;
}

type Target = { kind: 'object'; bucket: string; path: string } | { kind: 'upload'; bucket: string };

function decodeRouteSegment(encoded: string): string | undefined {
  try {
    return decodeURIComponent(encoded);
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
}

/** Where a byte route path points, or undefined when it is not one. */
function targetOf(pathname: string): Target | undefined {
  if (!pathname.startsWith(STORAGE_ROUTE_PREFIX)) return undefined;
  const rest = pathname.slice(STORAGE_ROUTE_PREFIX.length);
  const slash = rest.indexOf('/');
  const malformed = slash <= 0;
  if (malformed) return undefined;
  const bucket = decodeRouteSegment(rest.slice(0, slash));
  if (bucket === undefined) return undefined;
  const tail = rest.slice(slash + 1);
  const isUpload = tail === 'o';
  if (isUpload) return { kind: 'upload', bucket };
  const isObject = tail.startsWith('o/') && tail.length > 2;
  if (!isObject) return undefined;
  const path = decodeRouteSegment(tail.slice(2));
  if (path === undefined) return undefined;
  return { kind: 'object', bucket, path };
}

function refuse(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  message: string,
  headers: Record<string, string> = {},
): void {
  const responseHeaders: Record<string, string> = {
    'content-type': 'text/plain; charset=utf-8',
    'x-content-type-options': UNTRUSTED_CONTENT_TYPE_OPTIONS,
    ...headers,
  };
  answerAndClose(req, res, status, responseHeaders, message);
}

function hasUnreadRequestBody(req: IncomingMessage): boolean {
  if (req.complete || req.readableEnded) return false;
  const contentLength = getHeader(req, 'content-length');
  const hasNonZeroLength = contentLength !== undefined && contentLength !== '0';
  const hasTransferEncoding = getHeader(req, 'transfer-encoding') !== undefined;
  return hasNonZeroLength || hasTransferEncoding;
}

function endOrCloseIfUnread(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  headers: Record<string, string>,
  body = '',
): void {
  if (hasUnreadRequestBody(req)) {
    answerAndClose(req, res, status, headers, body);
    return;
  }
  res.writeHead(status, headers).end(body);
}

/** `bytes=a-b`, `bytes=a-`, or `bytes=-n` over an object of `size` bytes. */
function rangeOf(header: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | undefined {
  const match = header === undefined ? null : /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  const noRange = match === null;
  if (noRange) return undefined;
  const [, first, last] = match;
  const suffix = first === '' && last !== '';
  if (suffix) {
    const length = Math.min(Number(last), size);
    return length === 0 ? 'unsatisfiable' : { start: size - length, end: size - 1 };
  }
  const invalid = first === '';
  if (invalid) return undefined;
  const start = Number(first);
  const pastEnd = start >= size;
  if (pastEnd) return 'unsatisfiable';
  const end = last === '' ? size - 1 : Math.min(Number(last), size - 1);
  const backwards = end < start;
  if (backwards) return undefined;
  return { start, end };
}

/** The range an upload has received, as a `Range` header, or nothing when it has none. */
function receivedRange(progress: UploadProgress): Record<string, string> {
  const hasBytes = progress.received > 0;
  return hasBytes ? { range: `bytes=0-${progress.received - 1}` } : {};
}

export function createStorageByteRoute(opts: StorageByteRouteOptions) {
  const now = opts.now ?? Date.now;
  const requiresToken = opts.requireSessionToken ?? opts.sessionToken !== undefined;
  const presentsSdkHeader = (req: IncomingMessage): boolean => {
    if (!requiresToken && getHeader(req, 'x-pyric-byte-route') === '1') {
      return true;
    }
    return timingSafeTokenMatch(getHeader(req, 'x-pyric-session-token'), opts.sessionToken);
  };

  async function serveObject(req: IncomingMessage, res: ServerResponse, url: URL, bucket: string, path: string): Promise<void> {
    const reads = req.method === 'GET' || req.method === 'HEAD';
    if (!reads) return refuse(req, res, 405, 'An object is read with GET.', { allow: 'GET, HEAD' });
    const sdkAuthorized = presentsSdkHeader(req);
    const presented = url.searchParams.get('token') ?? undefined;
    if (!sdkAuthorized && !presented) {
      return refuse(req, res, 403, 'This URL carries no token that grants this object.');
    }
    const object = await opts.storage.objectFile(opts.bucketOf?.(bucket) ?? bucket, path);
    if (object === undefined) {
      if (sdkAuthorized) return refuse(req, res, 404, 'No such object.');
      return refuse(req, res, 403, 'This URL carries no token that grants this object.');
    }
    const rawTokens = object.metadata.downloadTokens ?? object.metadata.customMetadata?.firebaseStorageDownloadTokens ?? '';
    const downloadTokens = rawTokens.split(',').filter(token => token !== '');
    const byDownloadToken = downloadTokens.some(token => timingSafeTokenMatch(presented, token));
    const authorized = sdkAuthorized || byDownloadToken;
    if (!authorized) return refuse(req, res, 403, 'This URL carries no token that grants this object.');
    // A client that checked read rules on one generation asks for exactly that one.
    const pinned = url.searchParams.get('generation');
    const changed = pinned !== null && pinned !== object.metadata.generation;
    if (changed) return refuse(req, res, 412, 'The object changed since its rules were checked. Read its metadata and retry.');
    const trimmedMime = object.mime.trim();
    const contentType = trimmedMime.length > 0 ? trimmedMime : 'application/octet-stream';
    const safetyHeaders = untrustedContentHeaders(contentType, object.metadata.contentDisposition);
    const headers: Record<string, string> = {
      'content-type': contentType,
      'accept-ranges': 'bytes',
      'cache-control': object.metadata.cacheControl ?? 'no-store',
      ...safetyHeaders,
    };
    const range = rangeOf(getHeader(req, 'range'), object.size);
    const unsatisfiable = range === 'unsatisfiable';
    if (unsatisfiable) return refuse(req, res, 416, 'The range is past the end of the object.', { 'content-range': `bytes */${object.size}` });
    const partial = range !== undefined;
    const start = partial ? range.start : 0;
    const end = partial ? range.end : object.size - 1;
    const length = object.size === 0 ? 0 : end - start + 1;
    if (partial) headers['content-range'] = `bytes ${start}-${end}/${object.size}`;
    headers['content-length'] = String(length);
    res.writeHead(partial ? 206 : 200, headers);
    const headOnly = req.method === 'HEAD' || length === 0;
    if (headOnly) {
      res.end();
      return;
    }
    const stream = createReadStream(object.file, { start, end, highWaterMark: 4096 });
    res.on('close', () => stream.destroy());
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  function streamUploadChunks(
    req: IncomingMessage,
    uploadId: string,
    start: number,
    initialProgress: UploadProgress,
    expectedBytes?: number,
    expectedLabel = 'Content-Range',
  ): Promise<{ ok: true; latest: UploadProgress } | { ok: false; error: unknown }> {
    return new Promise((resolve) => {
      let offset = start;
      let transferred = 0;
      let latest = initialProgress;
      let settled = false;
      let ended = false;
      let writing = false;

      const cleanup = () => {
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onError);
      };

      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ ok: false, error });
      };

      const finishIfComplete = () => {
        if (settled || writing || !ended) return;
        settled = true;
        cleanup();
        if (expectedBytes !== undefined && transferred !== expectedBytes) {
          const message = expectedLabel === 'Content-Range'
            ? `Content-Range declares ${expectedBytes} bytes, received ${transferred}.`
            : `${expectedLabel} expects ${expectedBytes} bytes, received ${transferred}.`;
          resolve({ ok: false, error: new Error(message) });
          return;
        }
        resolve({ ok: true, latest });
      };

      const onData = (chunk: Buffer) => {
        if (settled) return;
        if (expectedBytes !== undefined && transferred + chunk.byteLength > expectedBytes) {
          const message = expectedLabel === 'Content-Range'
            ? `Content-Range declares ${expectedBytes} bytes, body exceeded that range.`
            : `${expectedLabel} expects ${expectedBytes} bytes, body exceeded that limit.`;
          fail(new Error(message));
          return;
        }
        writing = true;
        req.pause();
        const view = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        opts.storage.appendUpload(uploadId, offset, view).then(
          (nextProgress) => {
            writing = false;
            if (settled) return;
            latest = nextProgress;
            offset += chunk.byteLength;
            transferred += chunk.byteLength;
            if (ended) {
              finishIfComplete();
              return;
            }
            req.resume();
          },
          (error) => {
            writing = false;
            fail(error);
          },
        );
      };

      const onEnd = () => {
        ended = true;
        finishIfComplete();
      };

      const onError = (error: Error) => {
        fail(error);
      };

      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', onError);
    });
  }

  /**
   * Append the request body to an upload from `start`, which must be what the
   * upload has received. Resolves the upload's progress after the body, or
   * undefined once it has answered the request with a refusal.
   */
  async function appendBody(
    req: IncomingMessage,
    res: ServerResponse,
    uploadId: string,
    start: number,
    progress: UploadProgress,
    headers: Record<string, string>,
    expectedBytes?: number,
    expectedLabel = 'Content-Range',
  ): Promise<UploadProgress | undefined> {
    const misplaced = start !== progress.received;
    if (misplaced) {
      refuse(req, res, 409, `The upload has received ${progress.received} bytes; send from there.`, { ...headers, ...receivedRange(progress) });
      return undefined;
    }
    if (expectedBytes !== undefined) {
      const contentLength = getHeader(req, 'content-length');
      if (contentLength !== undefined && Number(contentLength) !== expectedBytes) {
        const message = expectedLabel === 'Content-Range'
          ? `Content-Range declares ${expectedBytes} bytes, Content-Length declares ${contentLength}.`
          : `${expectedLabel} expects ${expectedBytes} bytes, Content-Length declares ${contentLength}.`;
        refuse(req, res, 400, message, headers);
        return undefined;
      }
    }
    const streamed = await streamUploadChunks(req, uploadId, start, progress, expectedBytes, expectedLabel);
    if (!streamed.ok) {
      const error = streamed.error;
      const conflict = error instanceof UploadOffsetError;
      if (conflict) {
        refuse(req, res, 409, error.message, { ...headers, ...receivedRange({ received: error.received, size: progress.size }) });
      } else {
        const message = error instanceof Error ? error.message : String(error);
        refuse(req, res, 400, message, headers);
      }
      return undefined;
    }
    return streamed.latest;
  }

  async function receiveUpload(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (opts.ownWriteRefusal !== undefined) {
      const refusal = opts.ownWriteRefusal({ action: 'storage.upload', writer: 'page' });
      const code = 'code' in refusal && typeof refusal.code === 'string' ? refusal.code : undefined;
      const body = code === undefined ? refusal.message : `${code}: ${refusal.message}`;
      return refuse(req, res, 403, body);
    }
    const uploadId = url.searchParams.get('upload_id') ?? '';
    const session = opts.sessions?.get(uploadId);
    const isSession = session !== undefined && opts.sessions !== undefined;
    if (isSession) {
      const sessionCtx: UploadSessionRouteContext = {
        storage: opts.storage,
        sessions: opts.sessions!,
        now,
        refuse,
        endOrCloseIfUnread,
        appendBody,
        reportProgress,
      };
      return receiveUploadSession(sessionCtx, req, res, url, uploadId, session);
    }
    const presentedToken = url.searchParams.get('upload_token') ?? undefined;
    const bound = opts.uploadToken(uploadId);
    if (bound === undefined && opts.sessions !== undefined) {
      if (req.method !== 'PUT' && req.method !== 'OPTIONS') {
        return refuse(req, res, 405, 'An upload sends its bytes with PUT.', { allow: 'PUT' });
      }
      if (!presentedToken) {
        return refuse(req, res, 403, 'This URL carries no token for this upload.');
      }
      return refuse(req, res, 404, 'Upload session not found or has expired.');
    }
    const sends = req.method === 'PUT';
    if (!sends) return refuse(req, res, 405, 'An upload sends its bytes with PUT.', { allow: 'PUT' });
    const authorized = bound !== undefined && timingSafeTokenMatch(presentedToken, bound);
    if (!authorized) {
      return refuse(req, res, 403, 'This URL carries no token for this upload.');
    }
    const progress = await opts.storage.uploadProgress(uploadId);
    const unknownUpload = progress === undefined;
    if (unknownUpload) {
      return refuse(req, res, 404, 'No such upload.');
    }
    // `bytes a-b/total` sends bytes; `bytes */total` asks what the host holds.
    const contentRange = getHeader(req, 'content-range');
    const sending = contentRange === undefined ? { start: 0 } : /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(contentRange.trim());
    const asking = contentRange !== undefined && /^bytes \*\/(\d+|\*)$/.test(contentRange.trim());
    if (asking) {
      return reportProgress(req, res, progress);
    }
    const unreadable = sending === null;
    if (unreadable) {
      return refuse(req, res, 400, 'Content-Range must be "bytes a-b/total" or "bytes */total".');
    }
    let start = 0;
    let expectedBytes: number | undefined;
    if (Array.isArray(sending)) {
      start = Number(sending[1]);
      const end = Number(sending[2]);
      const total = sending[3];
      const backwards = !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start;
      if (backwards) {
        return refuse(req, res, 400, 'Content-Range end byte must be at least start byte.');
      }
      if (total !== '*' && Number(total) !== progress.size) {
        return refuse(req, res, 400, `The upload expects ${progress.size} bytes; Content-Range names ${total}.`);
      }
      if (end >= progress.size) {
        return refuse(req, res, 400, `Content-Range end byte ${end} exceeds upload size ${progress.size}.`);
      }
      expectedBytes = end - start + 1;
    }
    const latest = await appendBody(req, res, uploadId, start, progress, {}, expectedBytes);
    const refused = latest === undefined;
    if (refused) return;
    return reportProgress(req, res, latest);
  }

  function reportProgress(
    req: IncomingMessage,
    res: ServerResponse,
    progress: UploadProgress,
    headers: Record<string, string> = {},
  ): void {
    const complete = progress.received === progress.size;
    if (complete) {
      endOrCloseIfUnread(
        req,
        res,
        200,
        { ...headers, 'content-type': 'application/json' },
        JSON.stringify({ bytesReceived: progress.received, size: progress.size }),
      );
      return;
    }
    // Resume Incomplete, as a resumable Cloud Storage upload answers.
    endOrCloseIfUnread(req, res, 308, { ...headers, ...receivedRange(progress) });
  }

  /** Whether `origin` may reach `url`: an active upload session's URL, with its token, from the session's origin. */
  function allowsOrigin(url: URL, origin: string | undefined): boolean {
    if (opts.ownWriteRefusal !== undefined) return false;
    const target = targetOf(url.pathname);
    const isUpload = target?.kind === 'upload';
    if (!isUpload || origin === undefined) return false;
    const session = opts.sessions?.get(url.searchParams.get('upload_id') ?? '');
    return uploadSessionAllowsOrigin(session, url.searchParams.get('upload_token') ?? undefined, origin, now);
  }

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const onRoute = url.pathname.startsWith(STORAGE_ROUTE_PREFIX);
    if (!onRoute) return false;
    const target = targetOf(url.pathname);
    const unknownPath = target === undefined;
    if (unknownPath) {
      refuse(req, res, 404, 'Not a byte route path.');
      return true;
    }
    if (target.kind === 'object') await serveObject(req, res, url, target.bucket, target.path);
    else await receiveUpload(req, res, url);
    return true;
  }

  return Object.assign(handle, { allowsOrigin });
}
