import 'dart:io';

import 'package:firebase_core/firebase_core.dart' show Firebase, FirebaseException;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_functions.dart';

import '../functions/functions_live_host_helpers.dart';

const List<(String, String)> _nonOkCanonicalCodes = <(String, String)>[
  ('cancelled', 'CANCELLED'),
  ('unknown', 'UNKNOWN'),
  ('invalid-argument', 'INVALID_ARGUMENT'),
  ('deadline-exceeded', 'DEADLINE_EXCEEDED'),
  ('not-found', 'NOT_FOUND'),
  ('already-exists', 'ALREADY_EXISTS'),
  ('permission-denied', 'PERMISSION_DENIED'),
  ('resource-exhausted', 'RESOURCE_EXHAUSTED'),
  ('failed-precondition', 'FAILED_PRECONDITION'),
  ('aborted', 'ABORTED'),
  ('out-of-range', 'OUT_OF_RANGE'),
  ('unimplemented', 'UNIMPLEMENTED'),
  ('internal', 'INTERNAL'),
  ('unavailable', 'UNAVAILABLE'),
  ('data-loss', 'DATA_LOSS'),
  ('unauthenticated', 'UNAUTHENTICATED'),
];

Future<FirebaseFunctionsException> _expectFnError(
  Future<Object?> Function() action,
  String expectedCode, {
  String? reason,
}) async {
  try {
    await action();
  } on FirebaseFunctionsException catch (error) {
    expect(error, isA<FirebaseException>(), reason: reason);
    expect(error.plugin, equals('firebase_functions'), reason: reason);
    expect(error.code, equals(expectedCode), reason: reason);
    return error;
  }
  fail('Expected FirebaseFunctionsException($expectedCode) ($reason), but call succeeded.');
}

void main() {
  HttpOverrides? previousHttpOverrides;
  ErrorsLiveHostConfig? cfg;

  setUpAll(() {
    previousHttpOverrides = HttpOverrides.current;
    HttpOverrides.global = null;
    cfg = resolveErrorsLiveHostConfig();
  });

  setUp(() async {
    Firebase.delegatePackingProperty = null;
    FirebasePlatform.instance = StrictFunctionsFirebasePlatform();
    await FirebaseFunctions.clearInstancesForTest();
  });

  tearDown(() async {
    await FirebaseFunctions.clearInstancesForTest();
  });

  tearDownAll(() {
    HttpOverrides.global = previousHttpOverrides;
  });

  group('Pyric Flutter Functions structured errors live-host conformance', () {
    test(
      'functions-flutter#firebase-functions-exception-mapping: '
      'maps all 17 canonical gRPC codes, decoded details, and unhandled throws across v2 and v1',
      () async {
        final config = cfg;
        if (config == null) {
          final mapped = errorForCallableResponse(409, <String, Object?>{
            'error': <String, Object?>{'status': 'ALREADY_EXISTS', 'message': 'exists'},
          });
          expect(mapped?.plugin, equals('firebase_functions'));
          expect(mapped?.code, equals('already-exists'));
          return;
        }

        final fn = FirebaseFunctions(
          projectId: config.projectId,
          gatewayOrigin: config.gatewayUri.toString(),
        );

        for (final exportName in <String>['itemsErrorV2', 'itemsErrorV1']) {
          final callable = fn.httpsCallable(exportName);
          for (final (code, _) in _nonOkCanonicalCodes) {
            final err = await _expectFnError(
              () => callable.call<Object?>(<String, Object?>{
                'mode': 'throw',
                'code': code,
                'message': 'msg-$code',
                'details': <String, Object?>{'path': 'items/item-1', 'code': code},
              }),
              code,
              reason: '$exportName:$code',
            );
            expect(err.message, equals('msg-$code'));
            expect(
              err.details,
              equals(<String, Object?>{'path': 'items/item-1', 'code': code}),
            );
            expect(err.toString(), equals('[firebase_functions/$code] msg-$code'));
          }

          // 17th canonical code: HttpsError('ok') returns HTTP 200 with no data/result field.
          final okErr = await _expectFnError(
            () => callable.call<Object?>(<String, Object?>{
              'mode': 'throw',
              'code': 'ok',
              'message': 'done',
              'details': <String, Object?>{'path': 'items/item-1'},
            }),
            'internal',
            reason: '$exportName:ok',
          );
          expect(okErr.message, equals('Response is missing data field.'));
          expect(okErr.details, isNull);

          // Unhandled throws and invalid HttpsError codes collapse to INTERNAL without leaking.
          for (final mode in <String>[
            'throw-sync-error',
            'throw-async-error',
            'throw-string',
            'throw-object',
            'throw-null',
            'throw-unknown-code',
          ]) {
            final err = await _expectFnError(
              () => callable.call<Object?>(<String, Object?>{'mode': mode}),
              'internal',
              reason: '$exportName:$mode',
            );
            expect(err.message, equals('INTERNAL'));
            expect(err.details, isNull);
          }
        }

        final v2 = fn.httpsCallable('itemsErrorV2');

        // Explicit HttpsError('not-found', 'not-found') keeps its message verbatim.
        final explicitNotFound = await _expectFnError(
          () => v2.call<Object?>(<String, Object?>{
            'mode': 'throw',
            'code': 'not-found',
            'message': 'not-found',
            'details': <String, Object?>{'id': 'items/item-1'},
          }),
          'not-found',
          reason: 'explicit not-found message',
        );
        expect(explicitNotFound.message, equals('not-found'));
        expect(explicitNotFound.details, equals(<String, Object?>{'id': 'items/item-1'}));

        // Empty message falls back to canonical status name; omitted details stays null.
        final emptyMsg = await _expectFnError(
          () => v2.call<Object?>(<String, Object?>{
            'mode': 'throw',
            'code': 'invalid-argument',
            'message': '',
          }),
          'invalid-argument',
        );
        expect(emptyMsg.message, equals('INVALID_ARGUMENT'));
        expect(emptyMsg.details, isNull);

        // Primitive, list, null, and nested details round-trip faithfully.
        for (final value in <Object?>[
          null,
          false,
          0,
          '',
          3.5,
          'docs/doc-1',
          <Object?>['users/u1', 2, true, null],
        ]) {
          final err = await _expectFnError(
            () => v2.call<Object?>(<String, Object?>{
              'mode': 'throw',
              'code': 'failed-precondition',
              'message': 'detail-check',
              'details': value,
            }),
            'failed-precondition',
          );
          expect(err.details, equals(value));
        }

        // 64-bit Int64Value and UInt64Value wrappers decode inside HttpsError.details.
        final int64Err = await _expectFnError(
          () => v2.call<Object?>(<String, Object?>{
            'mode': 'throw',
            'code': 'out-of-range',
            'message': 'bounds',
            'detailsPreset': 'int64-matrix',
          }),
          'out-of-range',
        );
        final detailsMap = int64Err.details as Map<String, dynamic>;
        expect(detailsMap['path'], equals('items/item-1'));
        expect(detailsMap['minInt64'], equals(-9223372036854775808));
        expect(detailsMap['maxInt64'], equals(9223372036854775807));
        expect(detailsMap['beyondSafe'], equals(9007199254740993));
        expect(detailsMap['smallUint64'], equals(42));
        expect(detailsMap['maxUint64'], equals(BigInt.parse('18446744073709551615')));
        expect(detailsMap['nested'], equals(<Object?>[-9007199254740993, null, false]));

        final nullTypeErr = await _expectFnError(
          () => v2.call<Object?>(<String, Object?>{
            'mode': 'throw',
            'code': 'aborted',
            'message': 'null-type',
            'detailsPreset': 'null-type',
          }),
          'aborted',
        );
        expect(
          nullTypeErr.details,
          equals(<String, Object?>{'@type': null, 'id': 'docs/doc-1'}),
        );

        for (final badPreset in <String>[
          'bad-unknown-type',
          'bad-int-type',
          'bad-int64-range',
          'bad-uint64-neg-zero',
        ]) {
          await _expectFnError(
            () => v2.call<Object?>(<String, Object?>{
              'mode': 'throw',
              'code': 'invalid-argument',
              'message': 'bad',
              'detailsPreset': badPreset,
            }),
            'internal',
            reason: badPreset,
          );
        }

        // SSE mid-stream HttpsError also decodes 64-bit details with plugin firebase_functions.
        final chunks = <Object?>[];
        final streamErr = await _expectFnError(() async {
          await for (final event in fn
              .httpsCallable('itemsStreamV2')
              .stream<Object?, Object?>(<String, Object?>{
            'mode': 'throw-after-chunk',
            'code': 'data-loss',
            'message': 'stream-loss',
            'detailsPreset': 'int64-matrix',
          })) {
            if (event is Chunk<Object?, Object?>) {
              chunks.add(event.partialData);
            }
          }
          return null;
        }, 'data-loss');
        expect(chunks, equals(<Object?>['items/item-1']));
        expect(streamErr.message, equals('stream-loss'));
        expect((streamErr.details as Map)['beyondSafe'], equals(9007199254740993));

        // Real App Check enforcement and invalid Auth Bearer token map to unauthenticated.
        await _expectFnError(
          () => fn.httpsCallable('itemsEnforcedV2').call<Object?>(null),
          'unauthenticated',
        );
        final badAuthFn = FirebaseFunctions(
          projectId: config.projectId,
          gatewayOrigin: config.gatewayUri.toString(),
          authTokenProvider: () async => 'not-a-valid-jwt',
        );
        await _expectFnError(
          () => badAuthFn.httpsCallable('itemsErrorV2').call<Object?>(null),
          'unauthenticated',
        );

        print('PYRIC_FLUTTER_FUNCTIONS_CANONICAL_ERRORS_VERIFIED=1');
      },
    );

    test(
      'functions-flutter#firebase-functions-exception-mapping: '
      'maps HTTP fallbacks, 404/502/503/504, 303 without redirect, overrides, and status 0',
      () async {
        final config = cfg;
        if (config == null) {
          expect(codeForHttpStatus(404), equals('not-found'));
          expect(codeForHttpStatus(503), equals('unavailable'));
          return;
        }

        final origin = config.gatewayUri.toString();
        final fn = FirebaseFunctions(projectId: config.projectId, gatewayOrigin: origin);
        final raw = fn.httpsCallable('itemsRawHttp');

        // Gateway plain-text 404s (unknown name, wrong region, wrong project).
        final missingUrl = '$origin/${config.projectId}/us-central1/missingItemFn';
        final missingErr = await _expectFnError(
          () => fn.httpsCallable('missingItemFn').call<Object?>(null),
          'not-found',
        );
        expect(
          missingErr.message,
          equals('Callable target not found at $missingUrl (HTTP 404)'),
        );
        final wrongRegionErr = await _expectFnError(
          () => fn.httpsCallable('regionalItemsV2').call<Object?>(null),
          'not-found',
        );
        expect(wrongRegionErr.message, contains('HTTP 404'));
        final wrongProjectFn = FirebaseFunctions(
          projectId: 'demo-other-project',
          gatewayOrigin: origin,
        );
        await _expectFnError(
          () => wrongProjectFn.httpsCallable('itemsErrorV2').call<Object?>(null),
          'not-found',
        );

        // Real gateway reloading 503 plain text -> unavailable.
        final reloadingFn = FirebaseFunctions(
          projectId: config.unavailableProjectId,
          gatewayOrigin: origin,
        );
        final reloadingErr = await _expectFnError(
          () => reloadingFn.httpsCallable('itemsErrorV2').call<Object?>(null),
          'unavailable',
        );
        expect(reloadingErr.message, equals('unavailable'));

        // Raw onRequest sync throw (500 plain text) and dropped socket before headers (502).
        final rawThrow = await _expectFnError(
          () => raw.call<Object?>(<String, Object?>{'mode': 'throw-sync'}),
          'internal',
        );
        expect(rawThrow.message, equals('internal'));
        await _expectFnError(
          () => raw.call<Object?>(<String, Object?>{'mode': 'drop-before-headers'}),
          'unknown',
        );

        // Non-2xx HTTP fallback statuses with empty/plain-text bodies through the gateway.
        const fallbackCases = <int, String>{
          301: 'unknown',
          302: 'unknown',
          307: 'unknown',
          308: 'unknown',
          400: 'invalid-argument',
          401: 'unauthenticated',
          402: 'unknown',
          403: 'permission-denied',
          404: 'not-found',
          405: 'unknown',
          408: 'unknown',
          409: 'aborted',
          418: 'unknown',
          422: 'unknown',
          429: 'resource-exhausted',
          499: 'cancelled',
          500: 'internal',
          501: 'unimplemented',
          502: 'unknown',
          503: 'unavailable',
          504: 'deadline-exceeded',
          505: 'unknown',
        };
        for (final entry in fallbackCases.entries) {
          await _expectFnError(
            () => raw.call<Object?>(<String, Object?>{
              'mode': 'raw',
              'status': entry.key,
              'contentType': 'text/plain',
              'rawBody': 'status ${entry.key}',
            }),
            entry.value,
            reason: 'HTTP ${entry.key}',
          );
        }

        // HTTP 303 with Location must NOT follow as GET to neverCalledSentinel.
        await _expectFnError(
          () => raw.call<Object?>(<String, Object?>{
            'mode': 'raw',
            'status': 303,
            'headers': <String, String>{
              'location': '/${config.projectId}/us-central1/neverCalledSentinel',
            },
          }),
          'unknown',
          reason: 'HTTP 303 no redirect',
        );

        // 2xx boundaries: 201 and 299 succeed with result; 204 (empty) fails internal.
        for (final okStatus in <int>[200, 201, 299]) {
          final res = await raw.call<Map<String, dynamic>>(<String, Object?>{
            'mode': 'raw',
            'status': okStatus,
            'contentType': 'application/json',
            'rawBody': '{"result":{"id":"items/item-1"}}',
          });
          expect(res.data, equals(<String, Object?>{'id': 'items/item-1'}));
        }
        await _expectFnError(
          () => raw.call<Object?>(<String, Object?>{'mode': 'raw', 'status': 204}),
          'internal',
        );

        // Status overrides, OK with result on 200, spoofed OK on non-2xx, and 404 message preservation.
        final okWithResult = await raw.call<Map<String, dynamic>>(<String, Object?>{
          'mode': 'raw',
          'status': 200,
          'contentType': 'application/json',
          'rawBody': '{"error":{"status":"OK","message":"fine"},"result":{"id":"docs/doc-1"}}',
        });
        expect(okWithResult.data, equals(<String, Object?>{'id': 'docs/doc-1'}));

        final override200 = await _expectFnError(
          () => raw.call<Object?>(<String, Object?>{
            'mode': 'raw',
            'status': 200,
            'contentType': 'application/json',
            'rawBody': '{"error":{"status":"PERMISSION_DENIED","message":"denied"},"result":"ignored"}',
          }),
          'permission-denied',
        );
        expect(override200.message, equals('denied'));

        final override404 = await _expectFnError(
          () => raw.call<Object?>(<String, Object?>{
            'mode': 'raw',
            'status': 404,
            'contentType': 'application/json',
            'rawBody': '{"error":{"status":"PERMISSION_DENIED","message":"not-found"}}',
          }),
          'permission-denied',
        );
        expect(override404.message, equals('not-found'));

        for (final spoof in <int, String>{400: 'invalid-argument', 404: 'not-found', 500: 'internal'}.entries) {
          await _expectFnError(
            () => raw.call<Object?>(<String, Object?>{
              'mode': 'raw',
              'status': spoof.key,
              'contentType': 'application/json',
              'rawBody': '{"error":{"status":"OK","message":"spoofed"},"data":"ok"}',
            }),
            spoof.value,
          );
        }

        for (final badStatus in <String>['BOGUS', '', 'not_found', 'toString', 'constructor', '__proto__']) {
          final err = await _expectFnError(
            () => raw.call<Object?>(<String, Object?>{
              'mode': 'raw',
              'status': 400,
              'contentType': 'application/json',
              'rawBody': '{"error":{"status":"$badStatus","message":"x","details":1}}',
            }),
            'internal',
            reason: badStatus,
          );
          expect(err.message, equals('internal'));
          expect(err.details, isNull);
        }

        // Malformed bodies, non-map error, non-string status, invalid UTF-8, gzip, corrupt gzip, truncation.
        for (final body in <String>[
          '<html>503</html>',
          '{broken',
          '[1,2]',
          '{"error":"oops"}',
          '{"error":{"status":503}}',
        ]) {
          await _expectFnError(
            () => raw.call<Object?>(<String, Object?>{
              'mode': 'raw',
              'status': 429,
              'contentType': 'application/json',
              'rawBody': body,
            }),
            'resource-exhausted',
          );
        }
        await _expectFnError(
          () => raw.call<Object?>(<String, Object?>{
            'mode': 'raw',
            'status': 400,
            'contentType': 'application/json',
            'rawBody': '{"error":{"status":"INVALID_ARGUMENT","message":"bad","details":{"n":1e309}}}',
          }),
          'internal',
        );
        await _expectFnError(
          () => raw.call<Object?>(<String, Object?>{
            'mode': 'raw',
            'status': 503,
            'bytesHex': 'fffefd',
          }),
          'unavailable',
        );
        final gzErr = await _expectFnError(
          () => raw.call<Object?>(<String, Object?>{
            'mode': 'raw',
            'status': 409,
            'contentType': 'application/json',
            'gzip': true,
            'rawBody': '{"error":{"status":"ALREADY_EXISTS","message":"dup","details":{"id":"items/1"}}}',
          }),
          'already-exists',
        );
        expect(gzErr.details, equals(<String, Object?>{'id': 'items/1'}));

        await _expectFnError(
          () => raw.call<Object?>(<String, Object?>{
            'mode': 'raw',
            'status': 503,
            'headers': <String, String>{'content-encoding': 'gzip'},
            'bytesHex': '01020304',
          }),
          'unavailable',
          reason: 'corrupt gzip 503',
        );
        await _expectFnError(
          () => raw.call<Object?>(<String, Object?>{
            'mode': 'drop-mid-body',
            'status': 503,
            'contentLength': 200,
            'partial': '{"err',
          }),
          'unavailable',
          reason: 'truncated 503',
        );
        await _expectFnError(
          () => raw.call<Object?>(<String, Object?>{
            'mode': 'drop-mid-body',
            'status': 200,
            'contentLength': 200,
            'partial': '{"result":1}',
          }),
          'internal',
          reason: 'truncated 200',
        );

        // Connection refused (HTTP status 0) maps to internal.
        final probeSocket = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
        final closedPort = probeSocket.port;
        await probeSocket.close();
        final refusedFn = FirebaseFunctions(
          projectId: config.projectId,
          gatewayOrigin: 'http://127.0.0.1:$closedPort',
        );
        await _expectFnError(
          () => refusedFn.httpsCallable('itemsErrorV2').call<Object?>(null),
          'internal',
        );

        print('PYRIC_FLUTTER_FUNCTIONS_HTTP_FALLBACKS_VERIFIED=1');
      },
    );
  });
}
