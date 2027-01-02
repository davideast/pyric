import 'dart:async';
import 'dart:convert';
import 'dart:io';

// ignore: depend_on_referenced_packages
import 'package:fake_async/fake_async.dart';
import 'package:firebase_core/firebase_core.dart' show FirebaseException;
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_functions.dart';
import 'package:pyric_firestore/src/functions/functions_cancellation.dart';
import 'package:pyric_firestore/src/functions/functions_http_transport_stub.dart'
    as fn_stub;

typedef _PostJsonHandler = Future<FunctionsHttpResponse> Function(
  Uri uri,
  Map<String, String> headers,
  String body,
);

typedef _PostSseHandler = Future<FunctionsSseStreamResponse> Function(
  Uri uri,
  Map<String, String> headers,
  String body,
);

class _FakeTransport implements FunctionsHttpTransport {
  final _PostJsonHandler? onPostJson;
  final _PostSseHandler? onPostSse;
  int postJsonCount = 0;
  int postSseCount = 0;
  int closeCount = 0;

  _FakeTransport({this.onPostJson, this.onPostSse});

  @override
  Future<FunctionsHttpResponse> postJson({
    required Uri uri,
    required Map<String, String> headers,
    required String body,
  }) {
    postJsonCount += 1;
    final handler = onPostJson;
    if (handler != null) {
      return handler(uri, headers, body);
    }
    return Future<FunctionsHttpResponse>.value(
      const FunctionsHttpResponse(statusCode: 200, body: '{"result":{"ok":true}}'),
    );
  }

  @override
  Future<FunctionsSseStreamResponse> postSse({
    required Uri uri,
    required Map<String, String> headers,
    required String body,
  }) {
    postSseCount += 1;
    final handler = onPostSse;
    if (handler != null) {
      return handler(uri, headers, body);
    }
    return Future<FunctionsSseStreamResponse>.value(
      const FunctionsSseStreamResponse(
        statusCode: 200,
        byteStream: Stream<List<int>>.empty(),
      ),
    );
  }

  @override
  void close() {
    closeCount += 1;
  }
}

Matcher _isFnError(String code, {Object? message}) {
  var matcher = isA<FirebaseFunctionsException>()
      .having((e) => e.plugin, 'plugin', equals('firebase_functions'))
      .having((e) => e.code, 'code', equals(code));
  if (message != null) {
    matcher = matcher.having((e) => e.message, 'message', message);
  }
  return matcher;
}

const Map<String, String> _nonOkCanonical = <String, String>{
  'CANCELLED': 'cancelled', 'UNKNOWN': 'unknown',
  'INVALID_ARGUMENT': 'invalid-argument', 'DEADLINE_EXCEEDED': 'deadline-exceeded',
  'NOT_FOUND': 'not-found', 'ALREADY_EXISTS': 'already-exists',
  'PERMISSION_DENIED': 'permission-denied', 'RESOURCE_EXHAUSTED': 'resource-exhausted',
  'FAILED_PRECONDITION': 'failed-precondition', 'ABORTED': 'aborted',
  'OUT_OF_RANGE': 'out-of-range', 'UNIMPLEMENTED': 'unimplemented',
  'INTERNAL': 'internal', 'UNAVAILABLE': 'unavailable',
  'DATA_LOSS': 'data-loss', 'UNAUTHENTICATED': 'unauthenticated',
};

void main() {
  HttpOverrides? previousHttpOverrides;

  setUpAll(() {
    previousHttpOverrides = HttpOverrides.current;
    HttpOverrides.global = null;
  });

  tearDownAll(() {
    HttpOverrides.global = previousHttpOverrides;
  });

  tearDown(() async {
    await FirebaseFunctions.clearInstancesForTest();
  });

  group('functions-flutter#firebase-functions-exception-mapping (unit)', () {
    test('maps all 17 canonical gRPC statuses, HTTP fallbacks, and preserves 404 messages and stackTrace', () {
      const httpCases = <int, String>{
        -1: 'unknown', 0: 'internal', 100: 'unknown', 199: 'unknown',
        200: 'ok', 201: 'ok', 204: 'ok', 299: 'ok',
        300: 'unknown', 301: 'unknown', 302: 'unknown', 303: 'unknown',
        307: 'unknown', 308: 'unknown', 400: 'invalid-argument',
        401: 'unauthenticated', 402: 'unknown', 403: 'permission-denied',
        404: 'not-found', 405: 'unknown', 408: 'unknown', 409: 'aborted',
        413: 'unknown', 418: 'unknown', 422: 'unknown',
        429: 'resource-exhausted', 499: 'cancelled', 500: 'internal',
        501: 'unimplemented', 502: 'unknown', 503: 'unavailable',
        504: 'deadline-exceeded', 505: 'unknown', 599: 'unknown',
      };
      for (final entry in httpCases.entries) {
        expect(codeForHttpStatus(entry.key), equals(entry.value), reason: 'HTTP ${entry.key}');
      }

      expect(
        errorForCallableResponse(200, <String, Object?>{
          'error': <String, Object?>{'status': 'OK', 'message': 'done'},
        }),
        isNull,
      );
      expect(
        errorForCallableResponse(200, <String, Object?>{
          'error': <String, Object?>{'message': 'note'},
          'result': 'ok',
        }),
        isNull,
      );
      for (final non2xx in <int, String>{400: 'invalid-argument', 404: 'not-found', 500: 'internal'}.entries) {
        final spoofed = errorForCallableResponse(non2xx.key, <String, Object?>{
          'error': <String, Object?>{'status': 'OK', 'message': 'spoofed'},
        });
        expect(spoofed, _isFnError(non2xx.value, message: 'spoofed'));
      }

      for (final entry in _nonOkCanonical.entries) {
        final mapped = errorForCallableResponse(200, <String, Object?>{
          'error': <String, Object?>{
            'status': entry.key,
            'message': '',
            'details': <String, Object?>{
              'id': 'items/item-1',
              'count': <String, Object?>{'@type': int64TypeUrl, 'value': '9007199254740993'},
            },
          },
        });
        expect(mapped, isA<FirebaseException>());
        expect(mapped, _isFnError(entry.value, message: entry.key));
        expect(mapped!.details, equals(<String, Object?>{'id': 'items/item-1', 'count': 9007199254740993}));
        expect(mapped.toString(), equals('[firebase_functions/${entry.value}] ${entry.key}'));
      }

      for (final badStatus in <String>['BOGUS', '', 'not_found', 'not-found', 'toString', 'constructor', '__proto__']) {
        final mapped = errorForCallableResponse(404, <String, Object?>{
          'error': <String, Object?>{'status': badStatus, 'message': 'ignored', 'details': 1},
        });
        expect(mapped, _isFnError('internal', message: 'internal'), reason: badStatus);
        expect(mapped!.details, isNull);
      }

      for (final ignoredBody in <Object?>[
        null,
        'plain',
        42,
        <Object?>[1, 2],
        <String, Object?>{'error': 'text'},
        <String, Object?>{'error': <Object?>[1]},
        <String, Object?>{'error': <String, Object?>{'status': 404, 'message': 99}},
        <String, Object?>{'error': <String, Object?>{'status': null}},
      ]) {
        expect(errorForCallableResponse(503, ignoredBody), _isFnError('unavailable', message: 'unavailable'));
      }

      const targetUrl = 'http://127.0.0.1:4400/demo/us-central1/itemsGet';
      expect(
        errorForCallableResponse(404, null, url: targetUrl),
        _isFnError('not-found', message: 'Callable target not found at $targetUrl (HTTP 404)'),
      );
      expect(
        errorForCallableResponse(404, <String, Object?>{'error': <String, Object?>{'message': ''}}, url: targetUrl),
        _isFnError('not-found', message: 'Callable target not found at $targetUrl (HTTP 404)'),
      );
      expect(
        errorForCallableResponse(404, null, url: ''),
        _isFnError('not-found', message: 'not-found'),
      );
      for (final (body, expectedCode) in <(Map<String, Object?>, String)>[
        (<String, Object?>{'status': 'NOT_FOUND', 'message': 'not-found'}, 'not-found'),
        (<String, Object?>{'status': 'PERMISSION_DENIED', 'message': 'not-found'}, 'permission-denied'),
        (<String, Object?>{'message': 'not-found'}, 'not-found'),
      ]) {
        expect(
          errorForCallableResponse(404, <String, Object?>{'error': body}, url: targetUrl),
          _isFnError(expectedCode, message: 'not-found'),
        );
      }

      final trace = StackTrace.fromString('#0 itemsCall (items.dart:1:1)');
      final withTrace = FirebaseFunctionsException(
        code: 'internal',
        message: 'boom',
        stackTrace: trace,
      );
      expect(withTrace.toString(), equals('[firebase_functions/internal] boom\n\n$trace'));
    });

    test('preserves HTTP status on corrupt gzip or truncated body and does not follow 303', () async {
      final sockets = <Socket>[];
      final server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
      final redirectHits = <String>[];
      final target = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      target.listen((req) async {
        redirectHits.add('${req.method} ${req.uri.path}');
        req.response.write('{"result":"redirected"}');
        await req.response.close();
      });
      server.listen((sock) {
        sockets.add(sock);
        var handled = false;
        sock.listen((bytes) async {
          if (handled) return;
          handled = true;
          final line = utf8.decode(bytes, allowMalformed: true).split('\r\n').first;
          if (line.contains('/corruptGzip503')) {
            sock.add(utf8.encode(
              'HTTP/1.1 503 Service Unavailable\r\nContent-Encoding: gzip\r\nContent-Length: 4\r\nConnection: close\r\n\r\n',
            ));
            sock.add(const <int>[1, 2, 3, 4]);
            await sock.flush();
            await sock.close();
          } else if (line.contains('/truncated503')) {
            sock.write('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 100\r\n\r\n{"err');
            await sock.flush();
            await Future<void>.delayed(const Duration(milliseconds: 20));
            sock.destroy();
          } else if (line.contains('/truncated200')) {
            sock.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{"result":1}');
            await sock.flush();
            await Future<void>.delayed(const Duration(milliseconds: 20));
            sock.destroy();
          } else if (line.contains('/redirect303')) {
            sock.write(
              'HTTP/1.1 303 See Other\r\nLocation: http://127.0.0.1:${target.port}/next\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
            );
            await sock.flush();
            await sock.close();
          }
        });
      });
      try {
        final fn = FirebaseFunctions(
          projectId: 'demo',
          gatewayOrigin: 'http://127.0.0.1:${server.port}',
        );
        await expectLater(fn.httpsCallable('corruptGzip503').call<Object?>(), throwsA(_isFnError('unavailable')));
        await expectLater(fn.httpsCallable('truncated503').call<Object?>(), throwsA(_isFnError('unavailable')));
        await expectLater(
          fn.httpsCallable('truncated200').call<Object?>(),
          throwsA(_isFnError('internal', message: 'Response is not valid JSON object.')),
        );
        await expectLater(fn.httpsCallable('redirect303').call<Object?>(), throwsA(_isFnError('unknown')));
        expect(redirectHits, isEmpty);
        await fn.dispose();
      } finally {
        for (final s in sockets) {
          s.destroy();
        }
        await server.close();
        await target.close(force: true);
      }
    });
  });

  group('functions-flutter#callable-timeout-deadline (unit)', () {
    test('defaults to exact 70s, falls back on non-positive, clones via withTimeout, and clears timers', () {
      expect(defaultCallableTimeout, equals(const Duration(seconds: 70)));
      const defaults = HttpsCallableOptions();
      expect(defaults.timeout, equals(defaultCallableTimeout));
      expect(defaults.limitedUseAppCheckToken, isFalse);
      expect(defaults.limitedUseAppCheckTokens, isFalse);

      fakeAsync((async) {
        final pending = <Completer<FunctionsHttpResponse>>[];
        final seenLimited = <bool>[];
        final transport = _FakeTransport(
          onPostJson: (_, __, ___) {
            final c = Completer<FunctionsHttpResponse>();
            pending.add(c);
            return c.future;
          },
        );
        final fn = FirebaseFunctions(
          projectId: 'demo',
          gatewayOrigin: 'http://127.0.0.1:4400',
          transport: transport,
          appCheckTokenProvider: ({required bool limitedUse}) async {
            seenLimited.add(limitedUse);
            return 'tok';
          },
        );

        final base = fn.httpsCallable(
          'itemsSlow',
          options: const HttpsCallableOptions(limitedUseAppCheckTokens: true),
        );
        final short = base.withTimeout(const Duration(seconds: 5));
        final zero = short.withTimeout(Duration.zero);
        final negative = short.withTimeout(const Duration(seconds: -3));
        final same = base.withTimeout(defaultCallableTimeout);
        expect(identical(base, short), isFalse);
        expect(identical(base, same), isFalse);
        expect(base.timeout, equals(const Duration(seconds: 70)));
        expect(short.timeout, equals(const Duration(seconds: 5)));
        expect(short.options.limitedUseAppCheckToken, isTrue);
        expect(short.options.limitedUseAppCheckTokens, isTrue);
        expect(zero.options.limitedUseAppCheckToken, isTrue);

        Object? baseErr;
        Object? shortErr;
        Object? zeroErr;
        Object? negErr;
        unawaited(base.call<Object?>().then((_) {}, onError: (Object e) => baseErr = e));
        unawaited(short.call<Object?>().then((_) {}, onError: (Object e) => shortErr = e));
        unawaited(zero.call<Object?>().then((_) {}, onError: (Object e) => zeroErr = e));
        unawaited(negative.call<Object?>().then((_) {}, onError: (Object e) => negErr = e));
        async.flushMicrotasks();
        expect(seenLimited, equals(<bool>[true, true, true, true]));
        expect(async.pendingTimers, hasLength(4));

        async.elapse(const Duration(milliseconds: 4999));
        expect(shortErr, isNull);
        async.elapse(const Duration(milliseconds: 1));
        expect(shortErr, _isFnError('deadline-exceeded', message: 'deadline-exceeded'));
        expect(baseErr, isNull);

        async.elapse(const Duration(milliseconds: 64999));
        expect(baseErr, isNull);
        expect(zeroErr, isNull);
        expect(negErr, isNull);
        async.elapse(const Duration(milliseconds: 1));
        expect(baseErr, _isFnError('deadline-exceeded', message: 'deadline-exceeded'));
        expect(zeroErr, _isFnError('deadline-exceeded', message: 'deadline-exceeded'));
        expect(negErr, _isFnError('deadline-exceeded', message: 'deadline-exceeded'));
        expect(async.pendingTimers, isEmpty);

        // Completing a call early or disposing cancels the pending timeout timer.
        Object? okValue;
        unawaited(base.call<Object?>().then((r) => okValue = r.data));
        async.flushMicrotasks();
        expect(async.pendingTimers, hasLength(1));
        pending.last.complete(const FunctionsHttpResponse(statusCode: 200, body: '{"result":"ok"}'));
        async.flushMicrotasks();
        expect(okValue, equals('ok'));
        expect(async.pendingTimers, isEmpty);

        Object? cancelErr;
        unawaited(base.call<Object?>().then((_) {}, onError: (Object e) => cancelErr = e));
        async.flushMicrotasks();
        expect(async.pendingTimers, hasLength(1));
        unawaited(fn.dispose());
        async.flushMicrotasks();
        expect(cancelErr, _isFnError('cancelled'));
        expect(async.pendingTimers, isEmpty);
      });
    });

    test('aborts stalled mid-body response sockets on timeout and unowned HttpClient close', () async {
      final sockets = <Socket>[];
      final closedByPath = <String, Completer<void>>{
        'chunked': Completer<void>(),
        'fixed': Completer<void>(),
        'unowned': Completer<void>(),
      };
      final server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
      server.listen((sock) {
        sockets.add(sock);
        String? key;
        sock.listen(
          (bytes) {
            if (key != null) return;
            final line = utf8.decode(bytes, allowMalformed: true).split('\r\n').first;
            if (line.contains('/chunked')) {
              key = 'chunked';
              sock.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n{"res\r\n');
            } else if (line.contains('/fixed')) {
              key = 'fixed';
              sock.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{"res');
            } else if (line.contains('/unowned')) {
              key = 'unowned';
              sock.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n{"res\r\n');
            } else if (line.contains('/alive')) {
              key = 'alive';
              sock.write('HTTP/1.1 200 OK\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{"result":true}');
            }
          },
          onDone: () {
            final c = closedByPath[key];
            if (c != null && !c.isCompleted) c.complete();
          },
          onError: (_) {
            final c = closedByPath[key];
            if (c != null && !c.isCompleted) c.complete();
          },
        );
      });
      final sharedHttp = HttpClient()..autoUncompress = true;
      try {
        final fn = FirebaseFunctions(
          projectId: 'demo',
          gatewayOrigin: 'http://127.0.0.1:${server.port}',
        );
        for (final name in <String>['chunked', 'fixed']) {
          await expectLater(
            fn.httpsCallable(name).withTimeout(const Duration(milliseconds: 80)).call<Object?>(),
            throwsA(_isFnError('deadline-exceeded')),
          );
          await closedByPath[name]!.future.timeout(const Duration(milliseconds: 800));
        }
        expect((await fn.httpsCallable('alive').call<bool>()).data, isTrue);
        await fn.dispose();

        final wrapped = DartIoFunctionsHttpTransport(httpClient: sharedHttp);
        final pending = wrapped.postJson(
          uri: Uri.parse('http://127.0.0.1:${server.port}/demo/us-central1/unowned'),
          headers: const <String, String>{'Content-Type': 'application/json'},
          body: '{"data":null}',
        );
        await Future<void>.delayed(const Duration(milliseconds: 50));
        wrapped.close();
        final res = await pending.timeout(const Duration(milliseconds: 800));
        expect(res.statusCode, equals(0));
        await closedByPath['unowned']!.future.timeout(const Duration(milliseconds: 800));
        final stillOpen = await sharedHttp.postUrl(
          Uri.parse('http://127.0.0.1:${server.port}/demo/us-central1/alive'),
        );
        final stillOpenRes = await stillOpen.close();
        expect(stillOpenRes.statusCode, equals(200));
        await stillOpenRes.drain<void>();
      } finally {
        sharedHttp.close(force: true);
        for (final s in sockets) {
          s.destroy();
        }
        await server.close();
      }
    });
  });

  group('functions-flutter#dispose-inflight-cancellation (unit)', () {
    test('cancels during pending buildHeaders without minting App Check or dispatching HTTP', () async {
      final authGate = Completer<String?>();
      var appCheckCalls = 0;
      final transport = _FakeTransport();
      final fn = FirebaseFunctions(
        projectId: 'demo',
        gatewayOrigin: 'http://127.0.0.1:4400',
        transport: transport,
        authTokenProvider: () => authGate.future,
        appCheckTokenProvider: ({required bool limitedUse}) async {
          appCheckCalls += 1;
          return 'limited-tok';
        },
      );

      final inFlight = fn
          .httpsCallable(
            'itemsWrite',
            options: const HttpsCallableOptions(limitedUseAppCheckToken: true),
          )
          .call<Object?>();
      await fn.dispose();
      await expectLater(
        inFlight.timeout(const Duration(milliseconds: 300)),
        throwsA(_isFnError('cancelled', message: 'Firebase Functions instance was deleted.')),
      );
      authGate.complete('late-auth-token');
      await pumpEventQueue();
      expect(appCheckCalls, equals(0));
      expect(transport.postJsonCount, equals(0));
      expect(transport.closeCount, equals(0));

      // Disposed instance rejects even invalid payloads before encoding.
      await expectLater(
        fn.httpsCallable('itemsWrite').call<Object?>(double.nan),
        throwsA(_isFnError('cancelled')),
      );
      await expectLater(
        fn.httpsCallable('itemsWrite').stream<Object?, Object?>(double.nan),
        emitsError(_isFnError('cancelled')),
      );
    });

    test('avoids unhandled error after sync UnsupportedError, wins same-turn race, and cancels SSE error body', () async {
      final uncaught = <Object>[];
      await runZonedGuarded(() async {
        final stubFn = FirebaseFunctions(
          projectId: 'demo',
          gatewayOrigin: 'http://127.0.0.1:4400',
          transport: fn_stub.DartIoFunctionsHttpTransport(),
        );
        await expectLater(
          stubFn.httpsCallable('itemsGet').call<Object?>(),
          throwsA(_isFnError('unimplemented')),
        );
        await stubFn.dispose();
        await pumpEventQueue();
      }, (error, _) => uncaught.add(error));
      expect(uncaught, isEmpty);

      // Same-turn completion of postJson before dispose() must still reject cancelled.
      final postGate = Completer<FunctionsHttpResponse>();
      final raceFn = FirebaseFunctions(
        projectId: 'demo',
        gatewayOrigin: 'http://127.0.0.1:4400',
        transport: _FakeTransport(onPostJson: (_, __, ___) => postGate.future),
      );
      final racing = raceFn.httpsCallable('itemsGet').call<Object?>();
      await pumpEventQueue();
      postGate.complete(const FunctionsHttpResponse(statusCode: 200, body: '{"result":"late"}'));
      await raceFn.dispose();
      await expectLater(racing, throwsA(_isFnError('cancelled')));

      // Stalled non-2xx SSE error body subscription is cancelled on dispose().
      var errBodyCancelled = false;
      final errBody = StreamController<List<int>>(onCancel: () => errBodyCancelled = true);
      final sseFn = FirebaseFunctions(
        projectId: 'demo',
        gatewayOrigin: 'http://127.0.0.1:4400',
        transport: _FakeTransport(
          onPostSse: (_, __, ___) async =>
              FunctionsSseStreamResponse(statusCode: 503, byteStream: errBody.stream),
        ),
      );
      final errors = <Object>[];
      final sub = sseFn.httpsCallable('itemsStream').stream<Object?, Object?>().listen(
            (_) {},
            onError: errors.add,
          );
      await pumpEventQueue();
      await sseFn.dispose();
      await pumpEventQueue();
      expect(errors, hasLength(1));
      expect(errors.first, _isFnError('cancelled'));
      expect(errBodyCancelled, isTrue);
      await sub.cancel();
      await errBody.close();
    });

    test('detaches CallableCancellation listeners on completion, error, and cancel', () async {
      final token = CallableCancellation();
      expect(token.activeListenerCount, equals(0));
      final gate = Completer<int>();
      final raced = token.race<int>(() => gate.future);
      expect(token.activeListenerCount, equals(1));
      gate.complete(7);
      expect(await raced, equals(7));
      expect(token.activeListenerCount, equals(0));

      final errGate = Completer<int>();
      final errRaced = token.race<int>(() => errGate.future);
      expect(token.activeListenerCount, equals(1));
      errGate.completeError(StateError('fail'));
      await expectLater(errRaced, throwsStateError);
      expect(token.activeListenerCount, equals(0));

      var detachedFired = false;
      final detach = token.listen(() => detachedFired = true);
      expect(token.activeListenerCount, equals(1));
      token.cancel();
      detach();
      await pumpEventQueue();
      expect(detachedFired, isFalse);
      expect(token.activeListenerCount, equals(0));
    });
  });
}
