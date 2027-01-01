/**
 * Staged `firebase-functions` codebase for
 * `native-flutter-functions-errors-conformance.test.ts`.
 *
 * Kept separate from `packages/conformance/src/capture/functions-callable/fixture`
 * so the oracle capture fixture stays frozen. Every export runs inside a real
 * `spawnFunctionsChild` process behind `createFunctionsHttpGateway`.
 */

export const ERRORS_FUNCTIONS_INDEX_CJS = `'use strict';

const zlib = require('node:zlib');
const { HttpsError, onCall, onRequest } = require('firebase-functions/v2/https');
const functionsV1 = require('firebase-functions/v1');

const INT64_TYPE = 'type.googleapis.com/google.protobuf.Int64Value';
const UINT64_TYPE = 'type.googleapis.com/google.protobuf.UInt64Value';

const probeState = new Map();
const activeReleases = new Map();

function ensureProbe(tag) {
  let entry = probeState.get(tag);
  if (!entry) {
    entry = { started: false, flushed: false, aborted: false, finished: false };
    probeState.set(tag, entry);
  }
  return entry;
}

function waitTracked(tag, ms, registerAbort) {
  const durationMs = typeof ms === 'number' && ms >= 0 ? ms : 8000;
  const entry = typeof tag === 'string' && tag.length > 0 ? ensureProbe(tag) : null;
  if (entry) {
    entry.started = true;
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let detachAbort = null;
    const finish = (wasAborted) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
      }
      if (typeof tag === 'string' && activeReleases.get(tag) === release) {
        activeReleases.delete(tag);
      }
      if (typeof detachAbort === 'function') {
        detachAbort();
      }
      if (entry) {
        if (wasAborted && !entry.finished) {
          entry.aborted = true;
        } else if (!wasAborted) {
          entry.finished = true;
        }
      }
      resolve(wasAborted);
    };
    const release = () => finish(false);
    if (typeof tag === 'string' && tag.length > 0) {
      activeReleases.set(tag, release);
    }
    if (typeof registerAbort === 'function') {
      detachAbort = registerAbort(() => finish(true));
    }
    timer = setTimeout(() => finish(false), durationMs);
    timer.unref();
  });
}

function onSignalAbort(signal) {
  return (onAbort) => {
    if (!signal) {
      return null;
    }
    if (signal.aborted) {
      onAbort();
      return null;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    return () => signal.removeEventListener('abort', onAbort);
  };
}

function onResponseClose(res) {
  return (onAbort) => {
    if (!res) {
      return null;
    }
    const handler = () => {
      if (!res.writableFinished) {
        onAbort();
      }
    };
    res.once('close', handler);
    return () => res.off('close', handler);
  };
}

function resolveDetailsPreset(preset) {
  switch (preset) {
    case 'int64-matrix':
      return {
        path: 'items/item-1',
        minInt64: { '@type': INT64_TYPE, value: '-9223372036854775808' },
        maxInt64: { '@type': INT64_TYPE, value: '9223372036854775807' },
        beyondSafe: { '@type': INT64_TYPE, value: '9007199254740993' },
        smallUint64: { '@type': UINT64_TYPE, value: '42' },
        maxUint64: { '@type': UINT64_TYPE, value: '18446744073709551615' },
        nested: [{ '@type': INT64_TYPE, value: '-9007199254740993' }, null, false],
      };
    case 'null-type':
      return { '@type': null, id: 'docs/doc-1' };
    case 'bad-unknown-type':
      return { '@type': 'type.googleapis.com/example.Unknown', value: '1' };
    case 'bad-int-type':
      return { '@type': 123, value: '1' };
    case 'bad-int64-range':
      return { '@type': INT64_TYPE, value: '9223372036854775808' };
    case 'bad-uint64-neg-zero':
      return { '@type': UINT64_TYPE, value: '-0' };
    default:
      return undefined;
  }
}

function authReport(auth) {
  if (!auth) {
    return { present: false, uid: null };
  }
  return { present: true, uid: typeof auth.uid === 'string' ? auth.uid : null };
}

function appReport(app) {
  if (!app) {
    return { present: false, appId: null, alreadyConsumed: null };
  }
  return {
    present: true,
    appId: typeof app.appId === 'string' ? app.appId : null,
    alreadyConsumed: typeof app.alreadyConsumed === 'boolean' ? app.alreadyConsumed : null,
  };
}

function dispatchCallable(exportName, region, data, context, ErrorCtor, registerAbort) {
  const payload = data !== null && typeof data === 'object' ? data : {};
  const mode = payload.mode || 'echo';
  if (mode === 'throw') {
    const code = payload.code;
    const message = typeof payload.message === 'string' ? payload.message : 'failed';
    if (typeof payload.detailsPreset === 'string') {
      throw new ErrorCtor(code, message, resolveDetailsPreset(payload.detailsPreset));
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'details')) {
      throw new ErrorCtor(code, message, payload.details);
    }
    throw new ErrorCtor(code, message);
  }
  if (mode === 'throw-sync-error') {
    throw new Error('internal-only-sync-detail');
  }
  if (mode === 'throw-async-error') {
    return Promise.resolve().then(() => {
      throw new TypeError('internal-only-async-detail');
    });
  }
  if (mode === 'throw-string') {
    throw 'internal-only-string-detail';
  }
  if (mode === 'throw-object') {
    throw { code: 'not-found', message: 'internal-only-object-detail' };
  }
  if (mode === 'throw-null') {
    throw null;
  }
  if (mode === 'throw-unknown-code') {
    throw new ErrorCtor('not-a-code', 'internal-only-code-detail');
  }
  if (mode === 'delay' || mode === 'hold') {
    const ms = typeof payload.ms === 'number' ? payload.ms : 8000;
    return waitTracked(payload.tag, ms, registerAbort).then((wasAborted) => ({
      exportName,
      region,
      tag: payload.tag || null,
      delayedMs: ms,
      wasAborted,
      auth: authReport(context.auth),
      app: appReport(context.app),
    }));
  }
  return {
    exportName,
    region,
    data,
    auth: authReport(context.auth),
    app: appReport(context.app),
  };
}

exports.itemsErrorV2 = onCall({ region: 'us-central1' }, (request, response) =>
  dispatchCallable(
    'itemsErrorV2',
    'us-central1',
    request.data,
    request,
    HttpsError,
    onSignalAbort(response.signal),
  ),
);

exports.itemsErrorV1 = functionsV1.https.onCall((data, context) => {
  const rawRes = context.rawRequest ? context.rawRequest.res : null;
  return dispatchCallable(
    'itemsErrorV1',
    'us-central1',
    data,
    context,
    functionsV1.https.HttpsError,
    onResponseClose(rawRes),
  );
});

exports.regionalItemsV2 = onCall({ region: 'europe-west1' }, (request, response) =>
  dispatchCallable(
    'regionalItemsV2',
    'europe-west1',
    request.data,
    request,
    HttpsError,
    onSignalAbort(response.signal),
  ),
);

exports.itemsShortTimeoutV2 = onCall(
  { region: 'us-central1', timeoutSeconds: 1 },
  (request, response) =>
    dispatchCallable(
      'itemsShortTimeoutV2',
      'us-central1',
      request.data,
      request,
      HttpsError,
      onSignalAbort(response.signal),
    ),
);

exports.itemsEnforcedV2 = onCall(
  { region: 'us-central1', enforceAppCheck: true },
  (request, response) =>
    dispatchCallable(
      'itemsEnforcedV2',
      'us-central1',
      request.data,
      request,
      HttpsError,
      onSignalAbort(response.signal),
    ),
);

exports.itemsConsumeV2 = onCall(
  { region: 'us-central1', enforceAppCheck: true, consumeAppCheckToken: true },
  (request, response) =>
    dispatchCallable(
      'itemsConsumeV2',
      'us-central1',
      request.data,
      request,
      HttpsError,
      onSignalAbort(response.signal),
    ),
);

exports.itemsStreamV2 = onCall({ region: 'us-central1' }, async (request, response) => {
  const payload = request.data && typeof request.data === 'object' ? request.data : {};
  const mode = payload.mode || 'slow-complete';
  const tag = payload.tag;
  if (mode === 'hold-before-chunk') {
    await waitTracked(tag, payload.ms, onSignalAbort(response.signal));
    return { exportName: 'itemsStreamV2', tag: tag || null };
  }
  if (mode === 'hold-after-chunk') {
    if (typeof tag === 'string' && tag.length > 0) {
      const entry = ensureProbe(tag);
      entry.started = true;
    }
    await response.sendChunk('items/item-1');
    if (typeof tag === 'string' && tag.length > 0) {
      ensureProbe(tag).flushed = true;
    }
    await waitTracked(tag, payload.ms, onSignalAbort(response.signal));
    return { exportName: 'itemsStreamV2', tag: tag || null };
  }
  if (mode === 'throw-after-chunk') {
    await response.sendChunk('items/item-1');
    const details =
      typeof payload.detailsPreset === 'string'
        ? resolveDetailsPreset(payload.detailsPreset)
        : payload.details;
    throw new HttpsError(payload.code || 'failed-precondition', payload.message || 'failed', details);
  }
  const ms = typeof payload.ms === 'number' ? payload.ms : 150;
  await waitTracked(tag, ms, onSignalAbort(response.signal));
  await response.sendChunk('items/item-1');
  return { exportName: 'itemsStreamV2', tag: tag || null, ok: true };
});

exports.itemsRawHttp = onRequest({ region: 'us-central1' }, (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const payload = body.data && typeof body.data === 'object' ? body.data : {};
  const mode = payload.mode || 'raw';
  const status = typeof payload.status === 'number' ? payload.status : 200;

  if (mode === 'throw-sync') {
    throw new Error('internal-only-raw-throw');
  }
  if (mode === 'drop-before-headers') {
    req.socket.destroy();
    return;
  }
  if (mode === 'drop-mid-body') {
    const partial = typeof payload.partial === 'string' ? payload.partial : '{"result":1}';
    const headers = { 'content-type': 'application/json' };
    if (typeof payload.contentLength === 'number') {
      headers['content-length'] = String(payload.contentLength);
    }
    res.writeHead(status, headers);
    res.write(partial);
    const timer = setTimeout(() => {
      res.destroy();
    }, 25);
    timer.unref();
    return;
  }
  if (mode === 'stall-before-headers') {
    return waitTracked(payload.tag, payload.ms, onResponseClose(res)).then((wasAborted) => {
      if (wasAborted || res.destroyed) {
        return;
      }
      if (payload.sse === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: {"result":{"ok":true}}\\n\\n');
        return;
      }
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ result: { tag: payload.tag || null, ok: true } }));
    });
  }
  if (mode === 'stall-mid-body') {
    const tag = payload.tag;
    const headers = { 'content-type': 'application/json' };
    let firstChunk;
    let tailChunk;
    if (payload.gzip === true) {
      headers['content-encoding'] = 'gzip';
      const full = zlib.gzipSync(Buffer.from('{"result":{"ok":true}}', 'utf8'));
      firstChunk = full.subarray(0, 10);
      tailChunk = full.subarray(10);
    } else {
      firstChunk = Buffer.from('{"result":', 'utf8');
      tailChunk = Buffer.from('{"ok":true}}', 'utf8');
    }
    res.writeHead(status, headers);
    res.write(firstChunk);
    if (typeof tag === 'string' && tag.length > 0) {
      const entry = ensureProbe(tag);
      entry.started = true;
      entry.flushed = true;
    }
    return waitTracked(tag, payload.ms, onResponseClose(res)).then((wasAborted) => {
      if (wasAborted || res.destroyed) {
        return;
      }
      res.end(tailChunk);
    });
  }

  const headers = {};
  if (typeof payload.contentType === 'string') {
    headers['content-type'] = payload.contentType;
  }
  if (payload.headers && typeof payload.headers === 'object') {
    for (const [key, value] of Object.entries(payload.headers)) {
      if (typeof value === 'string') {
        headers[key] = value;
      }
    }
  }
  let out = null;
  if (typeof payload.bytesHex === 'string') {
    out = Buffer.from(payload.bytesHex, 'hex');
  } else if (typeof payload.rawBody === 'string') {
    out = Buffer.from(payload.rawBody, 'utf8');
    if (payload.gzip === true) {
      out = zlib.gzipSync(out);
      headers['content-encoding'] = 'gzip';
    }
  }
  if (out !== null && status !== 204) {
    headers['content-length'] = String(out.byteLength);
    res.writeHead(status, headers);
    res.end(out);
    return;
  }
  res.writeHead(status, headers);
  res.end();
});

exports.itemsProbeState = onRequest({ region: 'us-central1' }, (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const payload = body.data && typeof body.data === 'object' ? body.data : body;
  if (payload.action === 'release' && typeof payload.tag === 'string') {
    const release = activeReleases.get(payload.tag);
    if (release) {
      release();
    }
  } else if (payload.action === 'release-all') {
    for (const release of Array.from(activeReleases.values())) {
      release();
    }
  }
  if (typeof payload.tag === 'string') {
    res.status(200).json({ entry: probeState.get(payload.tag) || null });
    return;
  }
  const all = {};
  for (const [key, value] of probeState.entries()) {
    all[key] = value;
  }
  res.status(200).json({ entries: all });
});

exports.neverCalledSentinel = onCall({ region: 'us-central1' }, () => ({
  exportName: 'neverCalledSentinel',
}));
`;
