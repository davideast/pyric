import type { IncomingMessage, ServerResponse } from 'node:http';

/** Thrown by {@link collectBody} when a body exceeds the caller's limit. The
 *  code lets a route answer 413 instead of treating it as malformed JSON. */
export const BODY_TOO_LARGE_CODE = 'PYRIC_BODY_TOO_LARGE';

/** Whether `error` is the one {@link collectBody} or {@link collectRawBody} throws past the limit. */
export function isBodyTooLarge(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === BODY_TOO_LARGE_CODE;
}

/**
 * Give a short answer to a request before its body was read to its end, as
 * a 413 is, and close the connection.
 *
 * The server is still owed the rest of the upload, so a client that reuses
 * the socket would have its next request read as that remainder and answered
 * 400 (#1706). The `connection: close` header sends the next request on a
 * fresh connection (RFC 9112 §9.6). Node ends the socket after such an
 * answer on its own. Bun's `node:http` server keeps it open while the upload
 * is unread, and Bun's fetch then waits on that socket, so its next request
 * hangs (#1710). Ending the socket in `res.end`'s callback sends the same FIN
 * under both. `end` rather than `destroy`: the rest of the upload is still
 * read and discarded, so the client is not reset before it reads the answer.
 *
 * The answer must be short. Under Bun, `res.end`'s callback runs before a
 * large body is flushed, so ending the socket there cuts it off: a 1 MB body
 * was truncated, while bodies up to 256 KB arrived whole (#1720 review).
 */
export function answerAndClose(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  headers: Record<string, string>,
  body: string,
): void {
  const socket = req.socket;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const send = () => {
    if (res.headersSent) return;
    if (timer !== undefined) clearTimeout(timer);
    res.useChunkedEncodingByDefault = false;
    res.writeHead(status, { ...headers, connection: 'close' });
    res.end(body, () => socket?.end());
  };
  if (req.complete || req.readableEnded) {
    send();
    return;
  }
  // Drain in-flight loopback bytes briefly (without buffering) before sending
  // an EOF-delimited closing answer so fast HTTP clients finish their write
  // and wait for FIN rather than hitting ECONNRESET, while bounding slow peers.
  timer = setTimeout(send, 100);
  timer.unref?.();
  req.once('end', send);
  req.once('close', send);
  req.once('error', send);
  req.resume();
}

function bodyTooLarge(): Error {
  return Object.assign(new Error('request body too large'), { code: BODY_TOO_LARGE_CODE });
}

/**
 * Read a request body as bytes, for a route that forwards it verbatim.
 *
 * Unlike {@link collectBody} the limit is required: the bytes are held in
 * memory once as received chunks and once as the joined copy, so an
 * unbounded read would let one request grow the process twice over. Past the
 * limit the rest of the upload is read and discarded, as `collectBody` does,
 * so the caller's 413 reaches the client.
 */
export async function collectRawBody(
  req: IncomingMessage,
  limitBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  return await new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let overLimit = false;
    req.on('data', (chunk: Buffer) => {
      if (overLimit) return;
      total += chunk.byteLength;
      const withinLimit = total <= limitBytes;
      if (withinLimit) {
        chunks.push(chunk);
        return;
      }
      overLimit = true;
      chunks.length = 0;
      reject(bodyTooLarge());
    });
    req.on('end', () => {
      if (overLimit) return;
      // A plain-ArrayBuffer view: fetch's BodyInit typing rejects Buffer's ArrayBufferLike backing.
      const body = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.byteLength;
      }
      resolve(body);
    });
    req.on('error', reject);
  });
}

/**
 * Read a request body and parse it as JSON.
 *
 * `limitBytes` caps how much is buffered. A route that is reachable by
 * anything other than a trusted local caller must pass one: without it a
 * single request can grow the string until the process dies.
 */
export async function collectBody(
  req: IncomingMessage,
  limitBytes?: number,
): Promise<unknown> {
  if (req.method === 'GET' || req.method === 'DELETE') return undefined;
  return await new Promise<unknown>((resolve, reject) => {
    const chunks: string[] = [];
    let total = 0;
    let overLimit = false;
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      // Past the limit the rest of the upload is read and discarded rather
      // than the socket being destroyed. Destroying resets the connection, so
      // the caller's 413 would never reach the client.
      if (overLimit) return;
      total += Buffer.byteLength(chunk, 'utf8');
      if (limitBytes === undefined || total <= limitBytes) {
        chunks.push(chunk);
        return;
      }
      overLimit = true;
      chunks.length = 0;
      reject(bodyTooLarge());
    });
    req.on('end', () => {
      if (overLimit || chunks.length === 0) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(chunks.join('')));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}
