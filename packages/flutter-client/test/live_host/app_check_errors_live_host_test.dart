import 'dart:async';
import 'dart:io';

import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_ai.dart';
import 'package:pyric_firestore/pyric_app_check.dart';

import '../app_check/app_check_live_host_fixture.dart';

void main() {
  HttpOverrides? previousHttpOverrides;

  setUp(() async {
    previousHttpOverrides = HttpOverrides.current;
    HttpOverrides.global = null;
    FirebasePlatform.instance = LiveAppCheckFirebasePlatform();
    await FirebaseAI.clearInstancesForTest();
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
  });

  tearDown(() async {
    await FirebaseAI.clearInstancesForTest();
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
    HttpOverrides.global = previousHttpOverrides;
  });

  group('Pyric Flutter App Check live-host error normalization and disposed guards', () {
    test(
      'normalizes prefixed wire errors, inbound rejections, unavailable sockets, and malformed token payloads',
      () async {
        final bridgeUri = resolveLiveAppCheckBridgeUri();
        if (bridgeUri == null) {
          final offline = mapToAppCheckFirebaseException(
            const PyricBridgeException(
              code: 'app-check/fetch-status-error',
              message: 'offline check',
            ),
            StackTrace.current,
          );
          expect(
            offline,
            isAppCheckFirebaseError('fetch-status-error', message: equals('offline check')),
          );
          expect(
            () => decodeWireAppCheckToken(
              <String, Object?>{'token': 'ok', 'expireTimeMillis': 'bad'},
              nowMillis: 1000,
            ),
            throwsA(isAppCheckFirebaseError('invalid-response')),
          );
          return;
        }

        final client = makeLiveAppCheckClient(bridgeUri);
        final opened = <PyricFirebaseAppCheckPlatform>[];
        var seq = 0;

        Future<PyricFirebaseAppCheckPlatform> forProject(String projectId) async {
          seq += 1;
          final app = await initLiveAppCheckApp(
            name: 'fault-app-$seq-${DateTime.now().microsecondsSinceEpoch}',
            appId: liveAppCheckPrimaryAppId,
            projectId: projectId,
          );
          final platform = PyricFirebaseAppCheckPlatform(
            appInstance: app,
            bridgeClient: client,
            isTokenAutoRefreshEnabled: false,
          );
          opened.add(platform);
          await platform.activate(providerAndroid: const AndroidDebugProvider());
          return platform;
        }

        try {
          await client.connect();

          if (hasDedicatedAppCheckHost()) {
            final throttled = await forProject('demo-fault-appcheck-throttled');
            final throttledEmits = <String?>[];
            final throttledSub = throttled.onTokenChange.listen(throttledEmits.add);
            await expectLater(
              throttled.getToken(false),
              throwsA(
                isAppCheckFirebaseError(
                  'throttled',
                  message: equals('Too many attestation attempts.'),
                ),
              ),
            );
            await Future<void>.delayed(const Duration(milliseconds: 5));
            expect(throttledEmits, isEmpty);
            await throttledSub.cancel();

            final fetchStatus = await forProject('demo-fault-app-check-fetch-status');
            await expectLater(
              fetchStatus.getTokenResult(true),
              throwsA(
                isAppCheckFirebaseError(
                  'fetch-status-error',
                  message: equals('Backend exchange returned HTTP 503.'),
                ),
              ),
            );

            final underscoreDenied =
                await forProject('demo-fault-app-check-underscore-denied');
            await expectLater(
              underscoreDenied.getLimitedUseToken(),
              throwsA(isAppCheckFirebaseError('permission-denied')),
            );

            final trailingSlash = await forProject('demo-fault-trailing-slash-code');
            await expectLater(
              trailingSlash.getToken(false),
              throwsA(isAppCheckFirebaseError('unknown')),
            );

            const malformedProjects = <String>[
              'demo-fault-malformed-null',
              'demo-fault-malformed-string',
              'demo-fault-malformed-missing-token',
              'demo-fault-malformed-empty-token',
              'demo-fault-malformed-whitespace-token',
              'demo-fault-malformed-expire-string',
              'demo-fault-malformed-expire-negative',
              'demo-fault-malformed-expire-overflow',
            ];
            for (final faultProject in malformedProjects) {
              final bad = await forProject(faultProject);
              await expectLater(
                bad.getToken(false),
                throwsA(isAppCheckFirebaseError('invalid-response')),
                reason: 'getToken expected invalid-response for $faultProject',
              );
              await expectLater(
                bad.getLimitedUseToken(),
                throwsA(isAppCheckFirebaseError('invalid-response')),
                reason: 'getLimitedUseToken expected invalid-response for $faultProject',
              );
            }

            final beforeFallback = DateTime.now().millisecondsSinceEpoch;
            final omittedExpire = await forProject('demo-fault-omitted-expire');
            final fallbackResult = await omittedExpire.getTokenResult(false);
            final afterFallback = DateTime.now().millisecondsSinceEpoch;
            expect(fallbackResult?.token, equals('fallback-expiry-token'));
            final fallbackExp = fallbackResult!.expirationTime!.millisecondsSinceEpoch;
            expect(fallbackExp, greaterThanOrEqualTo(beforeFallback + defaultAppCheckTtlMillis));
            expect(fallbackExp, lessThanOrEqualTo(afterFallback + defaultAppCheckTtlMillis));

            // Bridge rejects an ok:false frame missing its error record as unavailable.
            final malformedRes = await forProject('demo-fault-malformed-res-envelope');
            await expectLater(
              malformedRes.getToken(false),
              throwsA(isAppCheckFirebaseError('unavailable')),
            );

            // forceRefresh failure preserves the previously cached real standard token.
            final secondFail = await forProject('demo-fault-fail-second-refresh');
            final secondFailEmits = <String?>[];
            final secondFailSub = secondFail.onTokenChange.listen(secondFailEmits.add);
            final cachedBeforeFail = await secondFail.getToken(false);
            expect(cachedBeforeFail, isNotNull);
            expect(
              decodeLiveJwtPayload(cachedBeforeFail!)['sub'],
              equals(liveAppCheckPrimaryAppId),
            );
            await expectLater(
              secondFail.getToken(true),
              throwsA(isAppCheckFirebaseError('throttled')),
            );
            expect(await secondFail.getToken(false), equals(cachedBeforeFail));
            await Future<void>.delayed(const Duration(milliseconds: 5));
            expect(secondFailEmits, equals(<String?>[cachedBeforeFail]));
            await secondFailSub.cancel();
          }

          // Real HostedRuntime inbound validation rejects a bad forceRefresh type.
          Object? inboundError;
          try {
            await client.op(
              'appCheck.getToken',
              <String, dynamic>{'forceRefresh': 'not-a-bool'},
            );
          } catch (error) {
            inboundError = error;
          }
          expect(inboundError, isA<PyricBridgeException>());
          expect(
            mapToAppCheckFirebaseException(inboundError!),
            isAppCheckFirebaseError('invalid-argument', message: contains('forceRefresh')),
          );

          // A healthy delegate on the same shared bridge is unaffected by prior faults.
          final healthy = await forProject(resolveLiveAppCheckProjectId());
          final healthyToken = await healthy.getToken(false);
          expect(healthyToken, isNotNull);
          expect(liveJwtTtlSeconds(healthyToken!), equals(3600));
        } finally {
          for (final platform in opened) {
            await platform.dispose();
          }
          await client.disconnect();
        }

        // Invalid host syntax and unreachable emulator ports surface as firebase_app_check errors.
        final probeServer = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
        final closedPort = probeServer.port;
        await probeServer.close(force: true);

        final emuPlatform = PyricFirebaseAppCheckPlatform(
          isTokenAutoRefreshEnabled: false,
        );
        try {
          await expectLater(
            emuPlatform.useAppCheckEmulator('bad host/path', closedPort),
            throwsA(isAppCheckFirebaseError('invalid-argument')),
          );
          await expectLater(
            emuPlatform.useAppCheckEmulator('127.0.0.1', closedPort),
            throwsA(isAppCheckFirebaseError('unavailable')),
          );
        } finally {
          await emuPlatform.dispose();
        }
      },
    );

    test(
      'guards disposed delegates and roots across every async entry point, in-flight mints, and unbinding',
      () async {
        final bridgeUri = resolveLiveAppCheckBridgeUri();
        if (bridgeUri == null) {
          final app = await initLiveAppCheckApp(
            appId: liveAppCheckPrimaryAppId,
            projectId: 'demo-flutter-appcheck-live',
          );
          final offline = PyricFirebaseAppCheckPlatform(
            appInstance: app,
            isTokenAutoRefreshEnabled: false,
          );
          await offline.dispose();
          expect(offline.isDisposed, isTrue);
          await expectLater(
            offline.getToken(false),
            throwsA(isAppCheckFirebaseError('disposed')),
          );
          expect(
            () => offline.delegateFor(app: app),
            throwsA(isAppCheckFirebaseError('disposed')),
          );
          return;
        }

        final projectId = resolveLiveAppCheckProjectId();
        final app = await initLiveAppCheckApp(
          name: 'disposed-primary-${DateTime.now().microsecondsSinceEpoch}',
          appId: liveAppCheckPrimaryAppId,
          projectId: projectId,
        );
        final client = makeLiveAppCheckClient(bridgeUri);
        final root = PyricFirebaseAppCheckPlatform.registerWith(
          bridgeClient: client,
          isTokenAutoRefreshEnabled: false,
        );
        final delegate = FirebaseAppCheckPlatform.instanceFor(app: app)
            as PyricFirebaseAppCheckPlatform;

        try {
          await client.connect();
          await delegate.activate(providerAndroid: const AndroidPlayIntegrityProvider());
          expect(client.appCheckTokenProvider, isNotNull);
          expect(await delegate.getToken(false), isNotNull);

          final doneCompleter = Completer<void>();
          final sub = delegate.onTokenChange.listen(
            (_) {},
            onDone: () {
              if (!doneCompleter.isCompleted) doneCompleter.complete();
            },
          );

          await delegate.dispose();
          expect(delegate.isDisposed, isTrue);
          expect(client.appCheckTokenProvider, isNull);
          await doneCompleter.future.timeout(const Duration(seconds: 2));
          await sub.cancel();

          // A non-AI op after dispose must not carry any stale appCheckToken.
          await client.op('getVersion', <String, dynamic>{});

          final disposedChecks = <Future<void>>[
            for (final pending in <Future<Object?>>[
              delegate.getToken(false),
              delegate.getToken(true),
              delegate.getTokenResult(false),
              delegate.getLimitedUseToken(),
              delegate.activate(providerAndroid: const AndroidDebugProvider()),
              delegate.setTokenAutoRefreshEnabled(true),
              delegate.opWithAppCheck(
                'ai.generateContent',
                makeLiveAiParams('PROMPT_DISPOSED_MUST_NOT_SEND'),
              ),
              delegate.useAppCheckEmulator(bridgeUri.host, bridgeUri.port),
            ])
              expectLater(pending, throwsA(isAppCheckFirebaseError('disposed'))),
          ];
          await Future.wait(disposedChecks);
          expect(
            () => delegate.delegateFor(app: app),
            throwsA(isAppCheckFirebaseError('disposed')),
          );
          await delegate.dispose();

          // Evicted from cache: undisposed root vends a fresh delegate for the same app.
          final freshDelegate = FirebaseAppCheckPlatform.instanceFor(app: app)
              as PyricFirebaseAppCheckPlatform;
          expect(identical(freshDelegate, delegate), isFalse);
          expect(freshDelegate.isDisposed, isFalse);
          expect(await freshDelegate.getToken(false), isNotNull);
          await freshDelegate.dispose();

          // Dispose with delayed standard/limited/opWithAppCheck mints in flight.
          if (hasDedicatedAppCheckHost()) {
            final delayedApp = await initLiveAppCheckApp(
              name: 'disposed-delayed-${DateTime.now().microsecondsSinceEpoch}',
              appId: liveAppCheckPrimaryAppId,
              projectId: 'demo-fault-delayed-mint',
            );
            final delayed = PyricFirebaseAppCheckPlatform(
              appInstance: delayedApp,
              bridgeClient: client,
              isTokenAutoRefreshEnabled: false,
            );
            final inFlightChecks = <Future<void>>[
              for (final pending in <Future<Object?>>[
                delayed.getToken(false),
                delayed.getToken(false),
                delayed.getLimitedUseToken(),
                delayed.opWithAppCheck(
                  'ai.generateContent',
                  makeLiveAiParams('PROMPT_IN_FLIGHT_DISPOSE_MUST_NOT_SEND'),
                ),
              ])
                expectLater(pending, throwsA(isAppCheckFirebaseError('disposed'))),
            ];
            await Future<void>.delayed(const Duration(milliseconds: 20));
            await delayed.dispose();
            await Future.wait(inFlightChecks);
            await Future<void>.delayed(const Duration(milliseconds: 200));
          }

          // Disposing an activated root blocks instanceFor and implicit fallback.
          await root.activate(providerAndroid: const AndroidDebugProvider());
          await root.dispose();
          expect(
            () => FirebaseAppCheckPlatform.instanceFor(app: app),
            throwsA(isAppCheckFirebaseError('disposed')),
          );
          expect(PyricFirebaseAppCheckPlatform.resolveActivatedRegistered(null), isNull);
          expect(PyricFirebaseAppCheckPlatform.resolveActivatedRegistered(app), isNull);

          // Explicit disposed appCheck fails loudly with disposed rather than sending null.
          final explicitDisposedAi = FirebaseAI.googleAI(
            app: app,
            appCheck: delegate,
            bridgeClient: client,
          ).generativeModel(model: 'gemini-2.5-flash');
          await expectLater(
            explicitDisposedAi.generateContent(
              <Content>[Content.text('PROMPT_EXPLICIT_DISPOSED_AI')],
            ),
            throwsA(
              isA<FirebaseAIException>()
                  .having((err) => err.code, 'code', equals('disposed')),
            ),
          );
        } finally {
          await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
          await client.disconnect();
        }
      },
    );
  });
}
