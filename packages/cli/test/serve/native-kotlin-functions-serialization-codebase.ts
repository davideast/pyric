/**
 * Staged `firebase-functions` codebase for
 * `native-kotlin-functions-serialization-conformance.test.ts`.
 *
 * Kept separate from `packages/conformance/src/capture/functions-callable/fixture`
 * so the oracle capture fixture stays frozen. Every export runs inside a real
 * `spawnFunctionsChild` process behind `createFunctionsHttpGateway`.
 */

export const KOTLIN_SERIALIZATION_FUNCTIONS_INDEX_CJS = `'use strict';

const { gzipSync } = require('node:zlib');
const { HttpsError, onCall, onRequest } = require('firebase-functions/v2/https');
const functionsV1 = require('firebase-functions/v1');

const LONG = 'type.googleapis.com/google.protobuf.Int64Value';
const ULONG = 'type.googleapis.com/google.protobuf.UInt64Value';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (value instanceof Date) return 'date';
  return typeof value;
}

const RETURN_VALUES = {
  undefined: () => undefined,
  null: () => null,
  true: () => true,
  false: () => false,
  zero: () => 0,
  'neg-zero': () => -0,
  int: () => 42,
  double: () => 3.5,
  'empty-string': () => '',
  string: () => 'items/item-1',
  utf8: () => 'caf\\u00e9 \\uD83D\\uDE80',
  list: () => ['items/item-1', 2, true, null, { doc: 'docs/doc-1' }],
  nested: () => ({ user: 'users/user-1', items: [1, 'two', false, null], inner: { count: 7 } }),
  date: () => new Date('2026-01-02T03:04:05.006Z'),
  nan: () => Number.NaN,
  infinity: () => Number.POSITIVE_INFINITY,
  'neg-infinity': () => Number.NEGATIVE_INFINITY,
};

function buildInt64Matrix() {
  return {
    int64Zero: { '@type': LONG, value: '0' },
    int64NegZero: { '@type': LONG, value: '-0' },
    int64Small: { '@type': LONG, value: '42' },
    int64SafeMax: { '@type': LONG, value: '9007199254740991' },
    int64SafeMin: { '@type': LONG, value: '-9007199254740991' },
    int64AboveSafe: { '@type': LONG, value: '9007199254740992' },
    int64BelowSafe: { '@type': LONG, value: '-9007199254740992' },
    int64Odd: { '@type': LONG, value: '9007199254740993' },
    int64NegOdd: { '@type': LONG, value: '-9007199254740993' },
    int64Max: { '@type': LONG, value: '9223372036854775807' },
    int64Min: { '@type': LONG, value: '-9223372036854775808' },
    int64WithExtra: { '@type': LONG, value: '9007199254740995', extra: 'ignored' },
    uint64Zero: { '@type': ULONG, value: '0' },
    uint64Small: { '@type': ULONG, value: '77' },
    uint64Odd: { '@type': ULONG, value: '9007199254740993' },
    uint64SignedMax: { '@type': ULONG, value: '9223372036854775807' },
    uint64AboveSignedMax: { '@type': ULONG, value: '9223372036854775808' },
    uint64Max: { '@type': ULONG, value: '18446744073709551615' },
    nestedList: [
      'items/item-1',
      { '@type': LONG, value: '-9223372036854775808' },
      { '@type': ULONG, value: '18446744073709551615' },
    ],
    nullTypeMap: { '@type': null, value: 'plain' },
  };
}

const WRAPPER_CASES = {
  'int64-max': { '@type': LONG, value: '9223372036854775807' },
  'int64-min': { '@type': LONG, value: '-9223372036854775808' },
  'uint64-max': { '@type': ULONG, value: '18446744073709551615' },
  'int64-num-value': { '@type': LONG, value: 42 },
  'uint64-num-value': { '@type': ULONG, value: 42 },
  'int64-plus': { '@type': LONG, value: '+42' },
  'uint64-plus': { '@type': ULONG, value: '+1' },
  'unknown-type': { '@type': 'type.googleapis.com/unknown.Item', value: '1' },
  'unknown-type-no-value': { '@type': 'type.googleapis.com/unknown.Item' },
  'timestamp-type': { '@type': 'type.googleapis.com/google.protobuf.Timestamp', value: '2026-01-01T00:00:00Z' },
  'empty-type': { '@type': '', value: '1' },
  'int-type': { '@type': 123, value: '1' },
  'unknown-type-with-nested-int64': {
    '@type': 'type.googleapis.com/unknown.Doc',
    value: { '@type': LONG, value: '9007199254740993' },
  },
  'int64-missing-value': { '@type': LONG },
  'int64-null-value': { '@type': LONG, value: null },
  'int64-bool-value': { '@type': LONG, value: true },
  'int64-double-value': { '@type': LONG, value: 1.5 },
  'int64-list-value': { '@type': LONG, value: [1] },
  'int64-map-value': { '@type': LONG, value: { n: 1 } },
  'int64-empty': { '@type': LONG, value: '' },
  'int64-abc': { '@type': LONG, value: 'abc' },
  'int64-decimal': { '@type': LONG, value: '1.5' },
  'int64-exp': { '@type': LONG, value: '1e5' },
  'int64-hex': { '@type': LONG, value: '0x10' },
  'int64-lead-space': { '@type': LONG, value: ' 42' },
  'int64-trail-space': { '@type': LONG, value: '42 ' },
  'int64-nan': { '@type': LONG, value: 'NaN' },
  'int64-inf': { '@type': LONG, value: 'Infinity' },
  'int64-neg-inf': { '@type': LONG, value: '-Infinity' },
  'int64-overflow': { '@type': LONG, value: '9223372036854775808' },
  'int64-underflow': { '@type': LONG, value: '-9223372036854775809' },
  'uint64-missing-value': { '@type': ULONG },
  'uint64-null-value': { '@type': ULONG, value: null },
  'uint64-empty': { '@type': ULONG, value: '' },
  'uint64-abc': { '@type': ULONG, value: 'abc' },
  'uint64-neg-zero': { '@type': ULONG, value: '-0' },
  'uint64-neg-one': { '@type': ULONG, value: '-1' },
  'uint64-overflow': { '@type': ULONG, value: '18446744073709551616' },
};

function readRawMeta(rawRequest) {
  if (!rawRequest) {
    return {
      method: null,
      contentType: null,
      contentLength: null,
      hasAcceptEventStream: false,
      rawBodyText: null,
      rawBodyByteLength: null,
    };
  }
  const rawBuf = Buffer.isBuffer(rawRequest.rawBody) ? rawRequest.rawBody : null;
  const accept = rawRequest.headers.accept;
  return {
    method: rawRequest.method,
    contentType: rawRequest.headers['content-type'] ?? null,
    contentLength: rawRequest.headers['content-length'] ?? null,
    hasAcceptEventStream: typeof accept === 'string' && accept.includes('text/event-stream'),
    rawBodyText: rawBuf ? rawBuf.toString('utf8') : null,
    rawBodyByteLength: rawBuf ? rawBuf.byteLength : null,
  };
}

async function dispatch(version, region, data, context) {
  const isObj = data !== null && typeof data === 'object' && !Array.isArray(data);
  const mode = isObj && typeof data.mode === 'string' ? data.mode : 'echo';
  const meta = readRawMeta(context.rawRequest);

  if (mode === 'echo') {
    return {
      version,
      region,
      dataType: typeOf(data),
      data,
      acceptsStreaming: context.acceptsStreaming ?? null,
      authPresent: context.auth !== undefined,
      appPresent: context.app !== undefined,
      appAlreadyConsumed: context.app ? (context.app.alreadyConsumed ?? null) : null,
      ...meta,
    };
  }
  if (mode === 'echo-raw-wire') {
    const parsedRaw = meta.rawBodyText ? JSON.parse(meta.rawBodyText) : {};
    return {
      version,
      region,
      echoedFromRaw: parsedRaw.data ? parsedRaw.data.payload : null,
      serverDecodedType: typeOf(data.payload),
      serverDecoded: data.payload,
      ...meta,
    };
  }
  if (mode === 'return-value') {
    const producer = Object.prototype.hasOwnProperty.call(RETURN_VALUES, data.key)
      ? RETURN_VALUES[data.key]
      : null;
    if (!producer) {
      throw new HttpsError('invalid-argument', 'unknown return key');
    }
    return producer();
  }
  if (mode === 'return-int64-matrix') {
    return buildInt64Matrix();
  }
  if (mode === 'return-single-wrapper') {
    if (!Object.prototype.hasOwnProperty.call(WRAPPER_CASES, data.caseName)) {
      throw new HttpsError('invalid-argument', 'unknown wrapper case');
    }
    return WRAPPER_CASES[data.caseName];
  }
  if (mode === 'throw-wrapper-details') {
    if (data.caseName === 'valid') {
      throw new HttpsError('failed-precondition', 'limit reached', {
        min: { '@type': LONG, value: '-9223372036854775808' },
        max: { '@type': LONG, value: '9223372036854775807' },
        umax: { '@type': ULONG, value: '18446744073709551615' },
      });
    }
    if (!Object.prototype.hasOwnProperty.call(WRAPPER_CASES, data.caseName)) {
      throw new HttpsError('invalid-argument', 'unknown wrapper case');
    }
    throw new HttpsError('failed-precondition', 'bad details', WRAPPER_CASES[data.caseName]);
  }
  if (mode === 'delay') {
    const ms = typeof data.ms === 'number' ? data.ms : 0;
    await sleep(ms);
    return { ok: true, version, waitedMs: ms };
  }
  throw new HttpsError('invalid-argument', 'unknown mode');
}

exports.itemsEchoV2 = onCall({ region: 'us-central1' }, (request) =>
  dispatch('v2', 'us-central1', request.data, request),
);

exports.itemsEchoV1 = functionsV1.https.onCall((data, context) =>
  dispatch('v1', 'us-central1', data, context),
);

exports.items = {
  echo: onCall({ region: 'us-central1' }, (request) =>
    dispatch('v2-grouped', 'us-central1', request.data, request),
  ),
};

exports.items_underscore_v2 = onCall({ region: 'us-central1' }, (request) =>
  dispatch('v2-underscore', 'us-central1', request.data, request),
);

exports.regionalItemsV2 = onCall({ region: 'europe-west1' }, (request) =>
  dispatch('v2', 'europe-west1', request.data, request),
);

exports.regionalItemsV1 = functionsV1.region('europe-west1').https.onCall((data, context) =>
  dispatch('v1', 'europe-west1', data, context),
);

exports.itemsConsumeV2 = onCall(
  { region: 'us-central1', enforceAppCheck: true, consumeAppCheckToken: true },
  (request) => dispatch('v2-consume', 'us-central1', request.data, request),
);

exports.itemsStreamV2 = onCall({ region: 'us-central1' }, async (request, response) => {
  const data = request.data || {};
  if (data.kind === 'int64') {
    await response.sendChunk({
      id: { '@type': LONG, value: '9007199254740993' },
      min: { '@type': LONG, value: '-9223372036854775808' },
    });
    await response.sendChunk({ '@type': ULONG, value: '18446744073709551615' });
    return {
      max: { '@type': LONG, value: '9223372036854775807' },
      above: { '@type': ULONG, value: '9223372036854775808' },
    };
  }
  if (data.kind === 'bad-chunk') {
    await response.sendChunk(WRAPPER_CASES[data.caseName]);
    return 'unreachable';
  }
  if (data.kind === 'bad-result') {
    await response.sendChunk('before-bad');
    return WRAPPER_CASES[data.caseName];
  }
  throw new HttpsError('invalid-argument', 'unknown stream kind');
});

const RAW_JSON_CASES = {
  'data-envelope': [
    200,
    JSON.stringify({
      data: {
        envelope: 'data',
        item: 'items/item-1',
        big: { '@type': LONG, value: '9007199254740993' },
        ubig: { '@type': ULONG, value: '18446744073709551615' },
      },
    }),
  ],
  'data-null': [200, '{"data":null}'],
  'result-null': [200, '{"result":null}'],
  'data-and-result': [200, '{"data":"from-data","result":"from-result"}'],
  'data-null-and-result': [200, '{"data":null,"result":"from-result"}'],
  'data-unknown-type': [
    200,
    '{"data":{"@type":"type.googleapis.com/unknown.Item","value":"1"}}',
  ],
  'data-bad-int64': [
    200,
    '{"data":{"@type":"type.googleapis.com/google.protobuf.Int64Value","value":"abc"}}',
  ],
  'plain-int-boundaries': [
    200,
    '{"result":{"intMax":2147483647,"intMin":-2147483648,"aboveIntMax":2147483648,"belowIntMin":-2147483649,"e20":100000000000000000000,"negE20":-100000000000000000000}}',
  ],
  'plain-uint64-boundaries': [
    200,
    '{"result":{"int64Min":-9223372036854775808,"int64Max":9223372036854775807,"uint64AboveSignedMax":9223372036854775808,"uint64Max":18446744073709551615}}',
  ],
  'missing-envelope': [200, '{}'],
  'other-key': [200, '{"payload":"nope"}'],
  'json-array': [200, '[1,2,3]'],
  'json-string': [200, '"plain"'],
  'json-null': [200, 'null'],
  'malformed-json': [200, '{not-json'],
  'trailing-json': [200, '{"result":"ok"} trailing'],
  'empty-200': [200, ''],
  'overflow-pos-inf': [200, '{"result":1e309}'],
  'overflow-neg-inf': [200, '{"result":-1e309}'],
  'overflow-nested': [200, '{"data":{"items":[1,1e309]}}'],
  'overflow-huge-int': [200, '{"result":' + '9'.repeat(310) + '}'],
  'overflow-error-details': [
    400,
    '{"error":{"status":"INVALID_ARGUMENT","message":"bad","details":{"limit":1e309}}}',
  ],
  'error-with-result-200': [
    200,
    '{"error":{"status":"INVALID_ARGUMENT","message":"rejected"},"result":"ignored"}',
  ],
  'error-ok-with-result-200': [
    200,
    '{"error":{"status":"OK","message":"ok"},"result":"accepted"}',
  ],
  'error-ok-no-result-200': [200, '{"error":{"status":"OK","message":"ok"}}'],
  'error-ok-bad-details-200': [
    200,
    '{"error":{"status":"OK","message":"ok","details":{"@type":"type.googleapis.com/google.protobuf.Int64Value","value":"abc"}},"result":"ignored"}',
  ],
};

const SSE_RAW_CASES = {
  'sse-overflow-chunk': 'data: {"message":1e309}\\n\\n',
  'sse-overflow-result': 'data: {"result":-1e309}\\n\\n',
  'sse-bad-error-details':
    'data: {"error":{"status":"FAILED_PRECONDITION","message":"bad","details":{"@type":"type.googleapis.com/google.protobuf.Int64Value","value":"abc"}}}\\n\\n',
};

exports.itemsRawEnvelope = onRequest({ region: 'us-central1' }, (req, res) => {
  if (req.method !== 'POST' || !req.body || typeof req.body.data !== 'object' || req.body.data === null) {
    res.status(400).json({ error: { status: 'INVALID_ARGUMENT', message: 'Bad Request' } });
    return;
  }
  const caseName = req.body.data.caseName;
  if (caseName === 'no-content-204') {
    res.status(204).end();
    return;
  }
  if (caseName === 'gzip-result') {
    const raw = JSON.stringify({
      result: {
        compressed: true,
        big: { '@type': LONG, value: '9223372036854775807' },
      },
    });
    const gz = gzipSync(Buffer.from(raw, 'utf8'));
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('content-encoding', 'gzip');
    res.setHeader('content-length', String(gz.byteLength));
    res.status(200).end(gz);
    return;
  }
  if (Object.prototype.hasOwnProperty.call(SSE_RAW_CASES, caseName)) {
    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    res.status(200).end(SSE_RAW_CASES[caseName]);
    return;
  }
  if (Object.prototype.hasOwnProperty.call(RAW_JSON_CASES, caseName)) {
    const [status, body] = RAW_JSON_CASES[caseName];
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.status(status).end(body);
    return;
  }
  res.status(400).json({ error: { status: 'INVALID_ARGUMENT', message: 'unknown case' } });
});

exports.neverCalledSentinel = onCall({ region: 'us-central1' }, () => ({ reached: true }));
`;
