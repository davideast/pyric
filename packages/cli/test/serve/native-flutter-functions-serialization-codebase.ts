/**
 * Staged `firebase-functions` codebase and pure-Dart `dart2js` driver source
 * for `native-flutter-functions-serialization-conformance.test.ts`.
 *
 * Kept separate from `packages/conformance/src/capture/functions-callable/fixture`
 * so the oracle capture fixture stays frozen. Every export runs inside a real
 * `spawnFunctionsChild` process behind `createFunctionsHttpGateway`.
 */

export const SERIALIZATION_FUNCTIONS_INDEX_CJS = `'use strict';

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
  'unknown-type': { '@type': 'type.googleapis.com/unknown.Item', value: '1' },
  'timestamp-type': { '@type': 'type.googleapis.com/google.protobuf.Timestamp', value: '2026-01-01T00:00:00Z' },
  'empty-type': { '@type': '', value: '1' },
  'int-type': { '@type': 123, value: '1' },
  'zero-type': { '@type': 0, value: '1' },
  'bool-true-type': { '@type': true, value: '1' },
  'bool-false-type': { '@type': false, value: '1' },
  'list-type': { '@type': [LONG], value: '1' },
  'map-type': { '@type': { name: LONG }, value: '1' },
  'nested-unknown-in-list': { items: ['ok', { '@type': 'type.googleapis.com/unknown.Doc', value: '2' }] },
  'nested-unknown-in-map': { doc: { meta: { '@type': 'type.googleapis.com/unknown.Meta', value: '3' } } },
  'int64-missing-value': { '@type': LONG },
  'int64-num-value': { '@type': LONG, value: 42 },
  'int64-null-value': { '@type': LONG, value: null },
  'int64-bool-value': { '@type': LONG, value: true },
  'int64-empty': { '@type': LONG, value: '' },
  'int64-decimal': { '@type': LONG, value: '1.5' },
  'int64-exp': { '@type': LONG, value: '1e5' },
  'int64-hex': { '@type': LONG, value: '0x10' },
  'int64-plus': { '@type': LONG, value: '+42' },
  'int64-lead-space': { '@type': LONG, value: ' 42' },
  'int64-trail-space': { '@type': LONG, value: '42 ' },
  'int64-nan': { '@type': LONG, value: 'NaN' },
  'int64-inf': { '@type': LONG, value: 'Infinity' },
  'int64-neg-inf': { '@type': LONG, value: '-Infinity' },
  'int64-overflow': { '@type': LONG, value: '9223372036854775808' },
  'int64-underflow': { '@type': LONG, value: '-9223372036854775809' },
  'uint64-neg-zero': { '@type': ULONG, value: '-0' },
  'uint64-neg-one': { '@type': ULONG, value: '-1' },
  'uint64-plus': { '@type': ULONG, value: '+1' },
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
  'data-and-result': [200, '{"data":"from-data","result":"from-result"}'],
  'data-null-and-result': [200, '{"data":null,"result":"from-result"}'],
  'data-unknown-type': [
    200,
    '{"data":{"@type":"type.googleapis.com/unknown.Item","value":"1"}}',
  ],
  'missing-envelope': [200, '{}'],
  'other-key': [200, '{"payload":"nope"}'],
  'json-array': [200, '[1,2,3]'],
  'json-string': [200, '"plain"'],
  'json-null': [200, 'null'],
  'malformed-json': [200, '{not-json'],
  'empty-200': [200, ''],
  'overflow-pos-inf': [200, '{"result":1e309}'],
  'overflow-neg-inf': [200, '{"result":-1e309}'],
  'overflow-nested': [200, '{"data":{"items":[1,1e309]}}'],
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
  if (caseName === 'sse-overflow-chunk' || caseName === 'sse-overflow-result') {
    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    res.status(200);
    if (caseName === 'sse-overflow-chunk') {
      res.end('data: {"message":1e309}\\n\\n');
    } else {
      res.end('data: {"result":-1e309}\\n\\n');
    }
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

function dartStringLiteral(value: string): string {
  return JSON.stringify(value).replaceAll('$', '\\$');
}

export function buildDart2JsSerializerDriver(input: {
  readonly serializerImportUri: string;
  readonly liveMatrixJson: string;
  readonly liveOverflowPosJson: string;
  readonly liveOverflowNegJson: string;
}): string {
  return `import 'dart:convert';
import 'dart:typed_data';
import ${dartStringLiteral(input.serializerImportUri)};

final List<String> failures = <String>[];

void check(String label, bool condition, String detail) {
  if (!condition) {
    failures.add('$label: $detail');
  }
}

void checkThrowsArg(String label, Object? Function() fn) {
  try {
    final value = fn();
    failures.add('$label: expected ArgumentError, returned $value');
  } on ArgumentError {
    // expected
  } catch (error) {
    failures.add('$label: expected ArgumentError, threw \${error.runtimeType}: $error');
  }
}

void checkThrowsFormat(String label, Object? Function() fn) {
  try {
    final value = fn();
    failures.add('$label: expected FormatException, returned $value');
  } on FormatException {
    // expected
  } catch (error) {
    failures.add('$label: expected FormatException, threw \${error.runtimeType}: $error');
  }
}

void checkBigInt(String label, Object? actual, String expected) {
  check(
    label,
    actual is BigInt && actual == BigInt.parse(expected),
    'expected BigInt($expected), got $actual (\${actual.runtimeType})',
  );
}

void main() {
  check('js-numbers', identical(0, 0.0), 'expected dart2js JS-number runtime');

  checkThrowsArg('enc-nan', () => encodeCallableData(double.nan));
  checkThrowsArg('enc-inf', () => encodeCallableData(double.infinity));
  checkThrowsArg('enc-neg-inf', () => encodeCallableData(double.negativeInfinity));
  checkThrowsArg(
    'enc-f64-inf',
    () => encodeCallableData(Float64List.fromList(<double>[1.0, double.infinity])),
  );
  checkThrowsArg('enc-non-str-key', () => encodeCallableData(<Object?, Object?>{1: 'a'}));
  checkThrowsArg('enc-cycle-list', () {
    final list = <Object?>[];
    list.add(list);
    return encodeCallableData(list);
  });
  checkThrowsArg('enc-cycle-map', () {
    final map = <String, Object?>{};
    map['self'] = map;
    return encodeCallableData(map);
  });

  final payload = <String, Object?>{
    'safeMax': 9007199254740991,
    'safeMin': -9007199254740991,
    'two53': 9007199254740992,
    'negTwo53': -9007199254740992,
    'maxExactJsInt64': 9223372036854774784,
    'minInt64': -9223372036854775808,
    'two63Double': 9223372036854775808.0,
    'belowMinDouble': -9223372036854777856.0,
    'e20': 1e20,
    'e25': 1e25,
    'maxFinite': double.maxFinite,
    'negMaxFinite': -double.maxFinite,
    'negZero': -0.0,
    'bigOdd': BigInt.parse('9007199254740993'),
    'bigMaxInt64': BigInt.parse('9223372036854775807'),
    'bigAboveInt64': BigInt.parse('9223372036854775808'),
    'bigMaxUint64': BigInt.parse('18446744073709551615'),
  };
  final encoded = encodeCallableData(payload) as Map<String, Object?>;
  check('enc-safeMax', encoded['safeMax'] == 9007199254740991, '\${encoded['safeMax']}');
  check('enc-safeMin', encoded['safeMin'] == -9007199254740991, '\${encoded['safeMin']}');
  check(
    'enc-two53',
    jsonEncode(encoded['two53']) == '{"@type":"$int64TypeUrl","value":"9007199254740992"}',
    '\${encoded['two53']}',
  );
  check(
    'enc-maxExactJsInt64',
    jsonEncode(encoded['maxExactJsInt64']) ==
        '{"@type":"$int64TypeUrl","value":"9223372036854774784"}',
    '\${encoded['maxExactJsInt64']}',
  );
  check(
    'enc-minInt64',
    jsonEncode(encoded['minInt64']) ==
        '{"@type":"$int64TypeUrl","value":"-9223372036854775808"}',
    '\${encoded['minInt64']}',
  );
  check('enc-two63Double', encoded['two63Double'] == 9223372036854775808.0, '\${encoded['two63Double']}');
  check('enc-belowMinDouble', encoded['belowMinDouble'] == -9223372036854777856.0, '\${encoded['belowMinDouble']}');
  check('enc-e20', encoded['e20'] == 1e20, '\${encoded['e20']}');
  check('enc-e25', encoded['e25'] == 1e25, '\${encoded['e25']}');
  check('enc-maxFinite', encoded['maxFinite'] == double.maxFinite, '\${encoded['maxFinite']}');
  check('enc-negMaxFinite', encoded['negMaxFinite'] == -double.maxFinite, '\${encoded['negMaxFinite']}');

  final liveEnvelope = jsonDecode(${dartStringLiteral(input.liveMatrixJson)}) as Map<String, dynamic>;
  final decoded = decodeCallableData(liveEnvelope['result']) as Map<String, dynamic>;
  check('dec-safeMax', decoded['int64SafeMax'] is int && decoded['int64SafeMax'] == 9007199254740991, '\${decoded['int64SafeMax']}');
  check('dec-safeMin', decoded['int64SafeMin'] is int && decoded['int64SafeMin'] == -9007199254740991, '\${decoded['int64SafeMin']}');
  check('dec-uintSmall', decoded['uint64Small'] is int && decoded['uint64Small'] == 77, '\${decoded['uint64Small']}');
  checkBigInt('dec-aboveSafe', decoded['int64AboveSafe'], '9007199254740992');
  checkBigInt('dec-belowSafe', decoded['int64BelowSafe'], '-9007199254740992');
  checkBigInt('dec-odd', decoded['int64Odd'], '9007199254740993');
  checkBigInt('dec-negOdd', decoded['int64NegOdd'], '-9007199254740993');
  checkBigInt('dec-max', decoded['int64Max'], '9223372036854775807');
  checkBigInt('dec-min', decoded['int64Min'], '-9223372036854775808');
  checkBigInt('dec-uintOdd', decoded['uint64Odd'], '9007199254740993');
  checkBigInt('dec-uintSignedMax', decoded['uint64SignedMax'], '9223372036854775807');
  checkBigInt('dec-uintAbove', decoded['uint64AboveSignedMax'], '9223372036854775808');
  checkBigInt('dec-uintMax', decoded['uint64Max'], '18446744073709551615');
  check(
    'roundtrip-odd',
    jsonEncode(encodeCallableData(decoded['int64Odd'])) ==
        '{"@type":"$int64TypeUrl","value":"9007199254740993"}',
    '\${encodeCallableData(decoded['int64Odd'])}',
  );
  check(
    'roundtrip-max',
    jsonEncode(encodeCallableData(decoded['int64Max'])) ==
        '{"@type":"$int64TypeUrl","value":"9223372036854775807"}',
    '\${encodeCallableData(decoded['int64Max'])}',
  );
  check(
    'roundtrip-uintMax',
    jsonEncode(encodeCallableData(decoded['uint64Max'])) ==
        '{"@type":"$uint64TypeUrl","value":"18446744073709551615"}',
    '\${encodeCallableData(decoded['uint64Max'])}',
  );

  final posEnv = jsonDecode(${dartStringLiteral(input.liveOverflowPosJson)}) as Map<String, dynamic>;
  final negEnv = jsonDecode(${dartStringLiteral(input.liveOverflowNegJson)}) as Map<String, dynamic>;
  checkThrowsArg('dec-live-pos-inf', () => decodeCallableData(posEnv['result']));
  checkThrowsArg('dec-live-neg-inf', () => decodeCallableData(negEnv['result']));
  checkThrowsArg('dec-nan', () => decodeCallableData(double.nan));
  checkThrowsArg('dec-non-str-key', () => decodeCallableData(<Object?, Object?>{1: 'a', '1': 'b'}));
  checkThrowsArg('dec-unsupported', () => decodeCallableData(DateTime.utc(2026)));
  checkThrowsFormat('dec-uint-neg-zero', () => decodeCallableData(<String, Object?>{'@type': uint64TypeUrl, 'value': '-0'}));
  checkThrowsFormat('dec-type-int', () => decodeCallableData(<String, Object?>{'@type': 123, 'value': '1'}));
  checkThrowsFormat('dec-type-bool', () => decodeCallableData(<String, Object?>{'@type': true, 'value': '1'}));
  checkThrowsFormat('dec-type-list', () => decodeCallableData(<String, Object?>{'@type': <Object?>[int64TypeUrl], 'value': '1'}));

  print(jsonEncode(<String, Object?>{
    'failures': failures,
    'encodedWire': <String, Object?>{
      'data': <String, Object?>{'mode': 'echo-raw-wire', 'payload': encoded},
    },
  }));
}
`;
}
