import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:firebase_core/firebase_core.dart' show Firebase, FirebaseApp;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_app_check.dart';
import 'package:pyric_firestore/pyric_auth.dart';
import 'package:pyric_firestore/pyric_functions.dart';

import '../functions/functions_live_host_helpers.dart';

const String _appId = '1:424242424242:android:flfnerrdef';

FirebaseOptions _appOptions(String projectId) => FirebaseOptions(
      apiKey: 'demo-fake-api-key-0000',
      appId: _appId,
      messagingSenderId: '424242424242',
      projectId: projectId,
    );

Future<(FirebaseApp, PyricBridgeClient, PyricFirebaseAppCheckPlatform)>
    _initAppWithAppCheck(ErrorsLiveHostConfig config) async {
  final app = await Firebase.initializeApp(options: _appOptions(config.projectId));
  final bridge = PyricBridgeClient(
    uri: config.bridgeUri,
    headers: PyricBridgeClient.defaultHeadersForUri(config.bridgeUri),
  );
  addTearDown(bridge.disconnect);
  await bridge.connect();
  final appCheck = PyricFirebaseAppCheckPlatform.registerWith(bridgeClient: bridge)
      .delegateFor(app: app) as PyricFirebaseAppCheckPlatform;
  await appCheck.activate(providerAndroid: const AndroidDebugProvider());
  return (app, bridge, appCheck);
}

Future<Map<String, dynamic>?> _postProbe(
  HttpClient client,
  ErrorsLiveHostConfig config,
  Map<String, Object?> payload,
) async {
  final uri = Uri.parse(
    '${config.gatewayUri}/${config.projectId}/us-central1/itemsProbeState',
  );
  final req = await client.postUrl(uri);
  req.headers.set('Content-Type', 'application/json');
  final bytes = utf8.encode(jsonEncode(<String, Object?>{'data': payload}));
  req.contentLength = bytes.length;
  req.add(bytes);
  final res = await req.close();
  final text = await utf8.decoder.bind(res).join();
  final decoded = jsonDecode(text) as Map<String, dynamic>;
  return decoded['entry'] as Map<String, dynamic>?;
}

Future<Map<String, dynamic>> _waitProbe(
  HttpClient client,
  ErrorsLiveHostConfig config,
  String tag,
  String field, {
  Duration timeout = const Duration(seconds: 3),
}) async {
  final deadline = DateTime.now().add(timeout);
  Map<String, dynamic>? last;
  while (DateTime.now().isBefore(deadline)) {
    last = await _postProbe(client, config, <String, Object?>{'tag': tag});
    if (last != null && last[field] == true) {
      return last;
    }
    await Future<void>.delayed(const Duration(milliseconds: 15));
  }
  fail('Timed out waiting for probe $tag.$field == true; last=$last');
}

Matcher _isFnError(String code, {String? message}) {
  var matcher = isA<FirebaseFunctionsException>()
      .having((e) => e.plugin, 'plugin', equals('firebase_functions'))
      .having((e) => e.code, 'code', equals(code));
  if (message != null) {
    matcher = matcher.having((e) => e.message, 'message', equals(message));
  }
  return matcher;
}

void main() {
  HttpOverrides? previousHttpOverrides;
  late FirebaseAuthPlatform originalAuthPlatform;
  late FirebaseAppCheckPlatform originalAppCheckPlatform;
  ErrorsLiveHostConfig? cfg;
  late HttpClient probeClient;

  setUpAll(() {
    previousHttpOverrides = HttpOverrides.current;
    HttpOverrides.global = null;
    originalAuthPlatform = FirebaseAuthPlatform.instance;
    originalAppCheckPlatform = FirebaseAppCheckPlatform.instance;
    cfg = resolveErrorsLiveHostConfig();
    probeClient = HttpClient();
  });

  setUp(() async {
    Firebase.delegatePackingProperty = null;
    FirebasePlatform.instance = StrictFunctionsFirebasePlatform();
    FirebaseAuthPlatform.instance = originalAuthPlatform;
    FirebaseAppCheckPlatform.instance = originalAppCheckPlatform;
    await FirebaseFunctions.clearInstancesForTest();
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
  });

  tearDown(() async {
    await FirebaseFunctions.clearInstancesForTest();
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
    FirebaseAuthPlatform.instance = originalAuthPlatform;
    FirebaseAppCheckPlatform.instance = originalAppCheckPlatform;
  });

  tearDownAll(() {
    probeClient.close(force: true);
    HttpOverrides.global = previousHttpOverrides;
  });

  group('Pyric Flutter Functions timeouts and dispose live-host conformance', () {
    test(
      'functions-flutter#callable-timeout-deadline: '
      'defaults to 70s, clones via withTimeout, preserves options, and aborts slow calls',
      () async {
        final config = cfg;
        if (config == null) {
          final fn = FirebaseFunctions(projectId: 'demo-offline');
          final base = fn.httpsCallable('itemsEcho');
          final cloned = base.withTimeout(const Duration(seconds: 2));
          expect(base.timeout, equals(const Duration(seconds: 70)));
          expect(cloned.timeout, equals(const Duration(seconds: 2)));
          return;
        }

        final (app, bridge, appCheck) = await _initAppWithAppCheck(config);

        final fn = FirebaseFunctions(
          app: app,
          bridgeClient: bridge,
          appCheckPlatform: appCheck,
          gatewayOrigin: config.gatewayUri.toString(),
        );

        final base = fn.httpsCallable('itemsErrorV2');
        expect(defaultCallableTimeout, equals(const Duration(seconds: 70)));
        expect(base.timeout, equals(const Duration(seconds: 70)));
        expect(base.options.timeout, equals(const Duration(seconds: 70)));

        final short = base.withTimeout(const Duration(milliseconds: 120));
        final longer = short.withTimeout(const Duration(seconds: 5));
        final zeroFallback = short.withTimeout(Duration.zero);
        final negFallback = short.withTimeout(const Duration(milliseconds: -50));
        expect(identical(base, short), isFalse);
        expect(base.timeout, equals(const Duration(seconds: 70)));
        expect(short.timeout, equals(const Duration(milliseconds: 120)));
        expect(longer.timeout, equals(const Duration(seconds: 5)));

        // Pre-header timeout aborts the live request while a concurrent sibling succeeds.
        final sibling = longer.call<Map<String, dynamic>>(<String, Object?>{
          'mode': 'delay',
          'tag': 'timeout-sibling-ok',
          'ms': 220,
        });
        await expectLater(
          short.call<Object?>(<String, Object?>{
            'mode': 'hold',
            'tag': 'timeout-pre-header',
            'ms': 8000,
          }),
          throwsA(_isFnError('deadline-exceeded', message: 'deadline-exceeded')),
        );
        final preProbe = await _waitProbe(probeClient, config, 'timeout-pre-header', 'aborted');
        expect(preProbe['finished'], isFalse);
        expect((await sibling).data['tag'], equals('timeout-sibling-ok'));
        expect(fn.isDisposed, isFalse);

        // Unmutated base, zero, and negative timeouts succeed on a 180ms call.
        for (final (label, handle) in <(String, HttpsCallable)>[
          ('base', base),
          ('zero', zeroFallback),
          ('neg', negFallback),
        ]) {
          final res = await handle.call<Map<String, dynamic>>(<String, Object?>{
            'mode': 'delay',
            'tag': 'timeout-ok-$label',
            'ms': 180,
          });
          expect(res.data['tag'], equals('timeout-ok-$label'));
        }

        // Mid-body stalled responses (plain and gzip) reject and close the live socket.
        final rawShort = fn
            .httpsCallable('itemsRawHttp')
            .withTimeout(const Duration(milliseconds: 180));
        for (final (tag, useGzip) in <(String, bool)>[
          ('timeout-mid-body-plain', false),
          ('timeout-mid-body-gzip', true),
        ]) {
          await expectLater(
            rawShort.call<Object?>(<String, Object?>{
              'mode': 'stall-mid-body',
              'tag': tag,
              'gzip': useGzip,
              'ms': 8000,
            }),
            throwsA(_isFnError('deadline-exceeded', message: 'deadline-exceeded')),
          );
          final midProbe = await _waitProbe(
            probeClient,
            config,
            tag,
            'aborted',
            timeout: const Duration(seconds: 2),
          );
          expect(midProbe['flushed'], isTrue, reason: tag);
          expect(midProbe['finished'], isFalse, reason: tag);
        }

        // withTimeout preserves limitedUseAppCheckToken across chained clones (2 mints total).
        final consumeBase = fn.httpsCallable(
          'itemsConsumeV2',
          options: const HttpsCallableOptions(
            timeout: Duration(milliseconds: 20),
            limitedUseAppCheckToken: true,
          ),
        );
        final consumeClone = consumeBase.withTimeout(const Duration(seconds: 5));
        final consumeChained = consumeClone.withTimeout(const Duration(seconds: 6));
        for (final handle in <HttpsCallable>[consumeClone, consumeChained]) {
          expect(handle.options.limitedUseAppCheckToken, isTrue);
          final res = await handle.call<Map<String, dynamic>>(<String, Object?>{
            'mode': 'delay',
            'ms': 80,
          });
          final appMap = res.data['app'] as Map<String, dynamic>;
          expect(appMap['present'], isTrue);
          expect(appMap['alreadyConsumed'], isFalse);
        }

        // withTimeout preserves region, URL routing, and dynamic useFunctionsEmulator.
        final euFn = FirebaseFunctions(
          projectId: config.projectId,
          region: 'europe-west1',
        );
        final euClone = euFn
            .httpsCallable('regionalItemsV2')
            .withTimeout(const Duration(seconds: 5));
        euFn.useFunctionsEmulator(config.gatewayUri.host, config.gatewayUri.port);
        final euRes = await euClone.call<Map<String, dynamic>>(null);
        expect(euRes.data['region'], equals('europe-west1'));

        final urlShort = fn
            .httpsCallableFromUrl(
              'https://us-central1-${config.projectId}.cloudfunctions.net/itemsErrorV2',
            )
            .withTimeout(const Duration(milliseconds: 80));
        await expectLater(
          urlShort(<String, Object?>{'mode': 'delay', 'ms': 600}),
          throwsA(_isFnError('deadline-exceeded')),
        );

        // stream() is not bounded by HttpsCallableOptions.timeout.
        final streamEvents = await fn
            .httpsCallable('itemsStreamV2')
            .withTimeout(const Duration(milliseconds: 40))
            .stream<Object?, Map<String, dynamic>>(<String, Object?>{
          'mode': 'slow-complete',
          'ms': 180,
        }).toList();
        expect(streamEvents, hasLength(2));
        expect((streamEvents.first as Chunk<Object?, Map<String, dynamic>>).partialData, equals('items/item-1'));

        // Server-side timeoutSeconds: 1 (gateway HTTP 504) maps to deadline-exceeded.
        await expectLater(
          fn
              .httpsCallable('itemsShortTimeoutV2')
              .withTimeout(const Duration(seconds: 10))
              .call<Object?>(<String, Object?>{
            'mode': 'hold',
            'tag': 'server-timeout-504',
            'ms': 5000,
          }),
          throwsA(_isFnError('deadline-exceeded', message: 'deadline-exceeded')),
        );

        print('PYRIC_FLUTTER_FUNCTIONS_TIMEOUT_DEADLINE_VERIFIED=1');
      },
    );

    test(
      'functions-flutter#dispose-inflight-cancellation: '
      'cancels concurrent live calls, shared-transport mid-body/SSE, and registerWith evictions',
      () async {
        final config = cfg;
        if (config == null) {
          final fn = FirebaseFunctions(projectId: 'demo-offline');
          await fn.dispose();
          await expectFunctionsExceptionCode(
            () => fn.httpsCallable('itemsEcho').call<Object?>(null),
            'cancelled',
          );
          return;
        }

        final origin = config.gatewayUri.toString();
        final fn = FirebaseFunctions(projectId: config.projectId, gatewayOrigin: origin);
        final alreadyDone = fn.httpsCallable('itemsErrorV2').call<Map<String, dynamic>>(null);
        expect((await alreadyDone).data['exportName'], equals('itemsErrorV2'));

        // Concurrent v2, withTimeout clone, v1, and URL calls all cancel on dispose().
        Map<String, Object?> hold(String tag) => <String, Object?>{'mode': 'hold', 'tag': tag, 'ms': 8000};
        final fA = fn.httpsCallable('itemsErrorV2').call<Object?>(hold('dispose-v2-a'));
        final fB = fn.httpsCallable('itemsErrorV2').withTimeout(const Duration(seconds: 30)).call<Object?>(hold('dispose-v2-b'));
        final fV1 = fn.httpsCallable('itemsErrorV1').call<Object?>(hold('dispose-v1'));
        final fUrl = fn
            .httpsCallableFromUri(Uri.parse('https://us-central1-${config.projectId}.cloudfunctions.net/itemsErrorV2'))
            .call<Object?>(hold('dispose-url'));
        for (final tag in <String>['dispose-v2-a', 'dispose-v2-b', 'dispose-v1', 'dispose-url']) {
          await _waitProbe(probeClient, config, tag, 'started');
        }
        final d1 = fn.dispose();
        final d2 = fn.dispose();
        expect(identical(d1, d2), isTrue);
        expect(fn.isDisposed, isTrue);
        final checks = <Future<void>>[
          for (final f in <Future<Object?>>[fA, fB, fV1, fUrl])
            expectLater(
              f,
              throwsA(_isFnError('cancelled', message: 'Firebase Functions instance was deleted.')),
            ),
        ];
        await d1;
        await Future.wait(checks);
        expect((await alreadyDone).data['exportName'], equals('itemsErrorV2'));
        for (final tag in <String>['dispose-v2-a', 'dispose-v2-b', 'dispose-v1', 'dispose-url']) {
          await _waitProbe(probeClient, config, tag, 'aborted', timeout: const Duration(seconds: 2));
        }

        // Shared DartIoFunctionsHttpTransport: disposing fnA aborts only fnA's sockets
        // (pre-header, mid-body, SSE pre-header, SSE mid-stream, SSE non-2xx error body)
        // while keeping fnB's in-flight and subsequent calls alive.
        final sharedTransport = DartIoFunctionsHttpTransport();
        addTearDown(sharedTransport.close);
        final fnA = FirebaseFunctions(projectId: config.projectId, gatewayOrigin: origin, transport: sharedTransport);
        final fnB = FirebaseFunctions(projectId: config.projectId, gatewayOrigin: origin, transport: sharedTransport);

        final bHeld = fnB.httpsCallable('itemsErrorV2').call<Map<String, dynamic>>(
          <String, Object?>{'mode': 'hold', 'tag': 'dispose-sibling-b', 'ms': 8000},
        );
        bHeld.ignore();
        final aPre = fnA.httpsCallable('itemsErrorV2').call<Object?>(
          <String, Object?>{'mode': 'hold', 'tag': 'dispose-shared-pre-header', 'ms': 8000},
        );
        final aMid = fnA.httpsCallable('itemsRawHttp').call<Object?>(
          <String, Object?>{'mode': 'stall-mid-body', 'tag': 'dispose-shared-mid-body', 'ms': 8000},
        );
        final ssePreErrs = <Object>[];
        final ssePreSub = fnA
            .httpsCallable('itemsRawHttp')
            .stream<Object?, Object?>(<String, Object?>{
              'mode': 'stall-before-headers',
              'sse': true,
              'tag': 'dispose-shared-sse-pre-header',
              'ms': 8000,
            })
            .listen((_) {}, onError: ssePreErrs.add);
        final sseMidChunk = Completer<Object?>();
        final sseMidErrs = <Object>[];
        final sseMidSub = fnA
            .httpsCallable('itemsStreamV2')
            .stream<Object?, Object?>(<String, Object?>{
              'mode': 'hold-after-chunk',
              'tag': 'dispose-shared-sse-mid-stream',
              'ms': 8000,
            })
            .listen((event) {
              if (event is Chunk<Object?, Object?> && !sseMidChunk.isCompleted) {
                sseMidChunk.complete(event.partialData);
              }
            }, onError: sseMidErrs.add);
        final sseErrBodyErrs = <Object>[];
        final sseErrBodySub = fnA
            .httpsCallable('itemsRawHttp')
            .stream<Object?, Object?>(<String, Object?>{
              'mode': 'stall-mid-body',
              'status': 503,
              'tag': 'dispose-shared-sse-err-body',
              'ms': 8000,
            })
            .listen((_) {}, onError: sseErrBodyErrs.add);

        await _waitProbe(probeClient, config, 'dispose-sibling-b', 'started');
        await _waitProbe(probeClient, config, 'dispose-shared-pre-header', 'started');
        await _waitProbe(probeClient, config, 'dispose-shared-mid-body', 'flushed');
        await _waitProbe(probeClient, config, 'dispose-shared-sse-pre-header', 'started');
        expect(await sseMidChunk.future.timeout(const Duration(seconds: 3)), equals('items/item-1'));
        await _waitProbe(probeClient, config, 'dispose-shared-sse-err-body', 'flushed');
        await Future<void>.delayed(const Duration(milliseconds: 40));

        final aPreCheck = expectLater(aPre, throwsA(_isFnError('cancelled')));
        final aMidCheck = expectLater(aMid, throwsA(_isFnError('cancelled')));
        await fnA.dispose();
        await Future.wait(<Future<void>>[aPreCheck, aMidCheck]);
        await pumpEventQueue();
        expect(ssePreErrs, <Matcher>[_isFnError('cancelled')]);
        expect(sseMidErrs, <Matcher>[_isFnError('cancelled')]);
        expect(sseErrBodyErrs, <Matcher>[_isFnError('cancelled')]);
        for (final tag in <String>[
          'dispose-shared-pre-header',
          'dispose-shared-mid-body',
          'dispose-shared-sse-pre-header',
          'dispose-shared-sse-mid-stream',
          'dispose-shared-sse-err-body',
        ]) {
          await _waitProbe(probeClient, config, tag, 'aborted', timeout: const Duration(seconds: 2));
        }
        await ssePreSub.cancel();
        await sseMidSub.cancel();
        await sseErrBodySub.cancel();

        await _postProbe(probeClient, config, <String, Object?>{
          'action': 'release',
          'tag': 'dispose-sibling-b',
        });
        expect((await bHeld).data['tag'], equals('dispose-sibling-b'));
        expect(
          (await fnB.httpsCallable('itemsErrorV2').call<Map<String, dynamic>>(null)).data['exportName'],
          equals('itemsErrorV2'),
        );

        // registerWith() eviction cancels cached in-flight call while standalone survives.
        await Firebase.initializeApp(options: _appOptions(config.projectId));
        FirebaseFunctions.registerWith(gatewayOrigin: origin);
        final cached = FirebaseFunctions.instance;
        final cachedCall = cached.httpsCallable('itemsErrorV2').call<Object?>(
          <String, Object?>{'mode': 'hold', 'tag': 'dispose-register-with', 'ms': 8000},
        );
        await _waitProbe(probeClient, config, 'dispose-register-with', 'started');
        final cachedCheck = expectLater(cachedCall, throwsA(_isFnError('cancelled')));
        FirebaseFunctions.registerWith(gatewayOrigin: origin);
        await cachedCheck;
        await _waitProbe(probeClient, config, 'dispose-register-with', 'aborted', timeout: const Duration(seconds: 2));
        expect(fnB.isDisposed, isFalse);

        print('PYRIC_FLUTTER_FUNCTIONS_DISPOSE_INFLIGHT_VERIFIED=1');
      },
    );

    test(
      'functions-flutter#dispose-inflight-cancellation: '
      'cancels during token lookup and rejects every subsequent invocation without HTTP or mints',
      () async {
        final config = cfg;
        if (config == null) {
          final fn = FirebaseFunctions(projectId: 'demo-offline');
          final handle = fn.httpsCallable('itemsEcho').withTimeout(const Duration(seconds: 1));
          await fn.dispose();
          await expectFunctionsExceptionCode(() => handle.call<Object?>(null), 'cancelled');
          return;
        }

        final (app, bridge, appCheck) = await _initAppWithAppCheck(config);

        final sharedTransport = DartIoFunctionsHttpTransport();
        addTearDown(sharedTransport.close);
        final authGate = Completer<String?>();
        var authCalls = 0;
        final fn = FirebaseFunctions(
          app: app,
          bridgeClient: bridge,
          appCheckPlatform: appCheck,
          transport: sharedTransport,
          gatewayOrigin: config.gatewayUri.toString(),
          authTokenProvider: () {
            authCalls += 1;
            return authGate.future;
          },
        );

        final preNamed = fn.httpsCallable(
          'neverCalledSentinel',
          options: const HttpsCallableOptions(limitedUseAppCheckToken: true),
        );
        final preClone = preNamed.withTimeout(const Duration(seconds: 2));
        final preUrl = fn.httpsCallableFromUrl(
          'https://us-central1-${config.projectId}.cloudfunctions.net/neverCalledSentinel',
        );
        final preUri = fn.httpsCallableFromUri(
          Uri.parse('https://api.example.com/offMachine'),
        );

        // Dispose while authTokenProvider is pending: cancels immediately, never mints
        // a limited-use App Check token, and never dispatches to neverCalledSentinel.
        final pendingDuringAuth = preNamed.call<Object?>(null);
        expect(authCalls, equals(1));
        final pendingCheck = expectLater(
          pendingDuringAuth.timeout(const Duration(milliseconds: 500)),
          throwsA(_isFnError('cancelled', message: 'Firebase Functions instance was deleted.')),
        );
        await fn.dispose();
        await pendingCheck;
        authGate.complete(null);
        await Future<void>.delayed(const Duration(milliseconds: 50));

        // Dispose while limited-use App Check provider is pending and later throws StateError.
        final acGate = Completer<String?>();
        final acFn = FirebaseFunctions(
          projectId: config.projectId,
          gatewayOrigin: config.gatewayUri.toString(),
          transport: sharedTransport,
          appCheckTokenProvider: ({required bool limitedUse}) => acGate.future,
        );
        final pendingDuringAc = acFn
            .httpsCallable(
              'neverCalledSentinel',
              options: const HttpsCallableOptions(limitedUseAppCheckToken: true),
            )
            .call<Object?>(null);
        await pumpEventQueue();
        final acCheck = expectLater(
          pendingDuringAc.timeout(const Duration(milliseconds: 500)),
          throwsA(_isFnError('cancelled')),
        );
        await acFn.dispose();
        await acCheck;
        acGate.completeError(StateError('late-app-check-failure'));
        await pumpEventQueue();

        // Every subsequent invocation on the disposed instance rejects with cancelled.
        for (final invoke in <Future<Object?> Function()>[
          () => preNamed.call<Object?>(null),
          () => preNamed(<String, Object?>{'id': 'items/item-1'}),
          () => preClone.call<Object?>(null),
          () => preNamed.withTimeout(const Duration(seconds: 3)).call<Object?>(null),
          () => preUrl.call<Object?>(null),
          () => preUri.call<Object?>(null),
          () => fn.httpsCallable('neverCalledSentinel').call<Object?>(null),
          () => fn.httpsCallable('..').call<Object?>(null),
          () => fn.httpsCallable('neverCalledSentinel').call<Object?>(double.nan),
        ]) {
          await expectLater(invoke(), throwsA(_isFnError('cancelled')));
        }
        await expectLater(
          preNamed.stream<Object?, Object?>(null),
          emitsError(_isFnError('cancelled')),
        );
        await expectLater(
          fn.httpsCallable('neverCalledSentinel').stream<Object?, Object?>(double.nan),
          emitsError(_isFnError('cancelled')),
        );
        expect(
          () => fn.useFunctionsEmulator('127.0.0.1', 5001),
          throwsA(_isFnError('cancelled')),
        );
        expect(authCalls, equals(1));
        expect(bridge.isDisposed, isFalse);

        // Fresh instance on the same bridge and shared transport continues to work.
        final fresh = FirebaseFunctions(
          app: app,
          bridgeClient: bridge,
          transport: sharedTransport,
          gatewayOrigin: config.gatewayUri.toString(),
        );
        final freshRes = await fresh.httpsCallable('itemsErrorV2').call<Map<String, dynamic>>(null);
        expect(freshRes.data['exportName'], equals('itemsErrorV2'));

        print('PYRIC_FLUTTER_FUNCTIONS_DISPOSE_HEADERS_AND_POST_VERIFIED=1');
      },
    );
  });
}
