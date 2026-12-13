import 'dart:async';
import 'dart:io';

import 'package:firebase_core/firebase_core.dart' show Firebase;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter/foundation.dart'
    show TargetPlatform, debugDefaultTargetPlatformOverride;
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_app_check.dart';

import '../app_check/app_check_live_host_fixture.dart';

class _CustomLiveAndroid extends AndroidAppCheckProvider {
  const _CustomLiveAndroid(super.type);
}

class _ActivationCase {
  final String label;
  final String expectedProvider;
  final String? expectedDebugToken;
  final String? expectedSiteKey;
  final TargetPlatform? platformOverride;
  final Future<void> Function(PyricFirebaseAppCheckPlatform appCheck) apply;

  const _ActivationCase({
    required this.label,
    required this.expectedProvider,
    required this.apply,
    this.expectedDebugToken,
    this.expectedSiteKey,
    this.platformOverride,
  });
}

List<_ActivationCase> _buildActivationCases() {
  return <_ActivationCase>[
    _ActivationCase(
      label: 'android-debug',
      expectedProvider: 'debug',
      expectedDebugToken: 'live-and-dbg',
      apply: (ac) => ac.activate(
        providerAndroid: const AndroidDebugProvider(debugToken: 'live-and-dbg'),
      ),
    ),
    _ActivationCase(
      label: 'android-play-integrity',
      expectedProvider: 'play-integrity',
      apply: (ac) => ac.activate(
        providerAndroid: const AndroidPlayIntegrityProvider(),
      ),
    ),
    _ActivationCase(
      label: 'android-recaptcha',
      expectedProvider: 'recaptcha',
      expectedSiteKey: 'live-and-site',
      apply: (ac) => ac.activate(
        providerAndroid: const AndroidReCaptchaProvider('live-and-site'),
      ),
    ),
    _ActivationCase(
      label: 'apple-debug-trimmed',
      expectedProvider: 'debug',
      expectedDebugToken: 'live-apl-dbg',
      apply: (ac) => ac.activate(
        providerApple: const AppleDebugProvider(debugToken: ' live-apl-dbg '),
      ),
    ),
    _ActivationCase(
      label: 'apple-app-attest',
      expectedProvider: 'app-attest',
      apply: (ac) => ac.activate(
        providerApple: const AppleAppAttestProvider(),
      ),
    ),
    _ActivationCase(
      label: 'apple-device-check',
      expectedProvider: 'device-check',
      apply: (ac) => ac.activate(
        providerApple: const AppleDeviceCheckProvider(),
      ),
    ),
    _ActivationCase(
      label: 'apple-app-attest-fallback',
      expectedProvider: 'app-attest-with-device-check-fallback',
      apply: (ac) => ac.activate(
        providerApple: const AppleAppAttestWithDeviceCheckFallbackProvider(),
      ),
    ),
    _ActivationCase(
      label: 'apple-recaptcha',
      expectedProvider: 'recaptcha',
      expectedSiteKey: 'live-apl-site',
      apply: (ac) => ac.activate(
        providerApple: const AppleReCaptchaProvider('live-apl-site'),
      ),
    ),
    _ActivationCase(
      label: 'web-debug',
      expectedProvider: 'debug',
      expectedDebugToken: 'live-web-dbg',
      apply: (ac) => ac.activate(
        webProvider: WebDebugProvider(debugToken: 'live-web-dbg'),
      ),
    ),
    _ActivationCase(
      label: 'web-v3-a',
      expectedProvider: 'recaptcha-v3',
      expectedSiteKey: 'live-v3-a',
      apply: (ac) => ac.activate(
        webProvider: ReCaptchaV3Provider('live-v3-a'),
      ),
    ),
    _ActivationCase(
      label: 'web-v3-b-rotated',
      expectedProvider: 'recaptcha-v3',
      expectedSiteKey: 'live-v3-b',
      apply: (ac) => ac.activate(
        webProvider: ReCaptchaV3Provider('live-v3-b'),
      ),
    ),
    _ActivationCase(
      label: 'web-enterprise',
      expectedProvider: 'recaptcha-enterprise',
      expectedSiteKey: 'live-ent-site',
      apply: (ac) => ac.activate(
        webProvider: ReCaptchaEnterpriseProvider('live-ent-site'),
      ),
    ),
    _ActivationCase(
      label: 'windows-debug',
      expectedProvider: 'debug',
      expectedDebugToken: 'live-win-dbg',
      apply: (ac) => ac.activate(
        providerWindows: const WindowsDebugProvider(debugToken: 'live-win-dbg'),
      ),
    ),
    _ActivationCase(
      label: 'custom-normalized',
      expectedProvider: 'http-provider',
      apply: (ac) => ac.activate(
        providerAndroid: const _CustomLiveAndroid('  HTTP_Provider '),
      ),
    ),
    _ActivationCase(
      label: 'legacy-android-debug',
      expectedProvider: 'debug',
      // ignore: deprecated_member_use
      apply: (ac) => ac.activate(androidProvider: AndroidProvider.debug),
    ),
    _ActivationCase(
      label: 'legacy-android-play-integrity',
      expectedProvider: 'play-integrity',
      // ignore: deprecated_member_use
      apply: (ac) => ac.activate(androidProvider: AndroidProvider.playIntegrity),
    ),
    _ActivationCase(
      label: 'legacy-apple-debug',
      expectedProvider: 'debug',
      // ignore: deprecated_member_use
      apply: (ac) => ac.activate(appleProvider: AppleProvider.debug),
    ),
    _ActivationCase(
      label: 'legacy-apple-app-attest',
      expectedProvider: 'app-attest',
      // ignore: deprecated_member_use
      apply: (ac) => ac.activate(appleProvider: AppleProvider.appAttest),
    ),
    _ActivationCase(
      label: 'legacy-apple-device-check',
      expectedProvider: 'device-check',
      // ignore: deprecated_member_use
      apply: (ac) => ac.activate(appleProvider: AppleProvider.deviceCheck),
    ),
    _ActivationCase(
      label: 'legacy-apple-fallback',
      expectedProvider: 'app-attest-with-device-check-fallback',
      apply: (ac) => ac.activate(
        // ignore: deprecated_member_use
        appleProvider: AppleProvider.appAttestWithDeviceCheckFallback,
      ),
    ),
    _ActivationCase(
      label: 'wrapper-defaults-legacy-android-override',
      expectedProvider: 'debug',
      platformOverride: TargetPlatform.android,
      apply: (ac) => ac.activate(
        // ignore: deprecated_member_use
        androidProvider: AndroidProvider.debug,
        // ignore: deprecated_member_use
        appleProvider: AppleProvider.deviceCheck,
        providerAndroid: const AndroidPlayIntegrityProvider(),
        providerApple: const AppleDeviceCheckProvider(),
        providerWindows: const WindowsDebugProvider(debugToken: 'ignored-win'),
      ),
    ),
    _ActivationCase(
      label: 'wrapper-defaults-macos-routing',
      expectedProvider: 'app-attest',
      platformOverride: TargetPlatform.macOS,
      apply: (ac) => ac.activate(
        // ignore: deprecated_member_use
        androidProvider: AndroidProvider.playIntegrity,
        // ignore: deprecated_member_use
        appleProvider: AppleProvider.deviceCheck,
        providerAndroid: const AndroidDebugProvider(debugToken: 'ignored-and'),
        providerApple: const AppleAppAttestProvider(),
        providerWindows: const WindowsDebugProvider(debugToken: 'ignored-win'),
        webProvider: ReCaptchaV3Provider('ignored-web'),
      ),
    ),
  ];
}

void main() {
  HttpOverrides? previousHttpOverrides;

  setUp(() async {
    previousHttpOverrides = HttpOverrides.current;
    HttpOverrides.global = null;
    Firebase.delegatePackingProperty = null;
    FirebasePlatform.instance = LiveAppCheckFirebasePlatform();
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
  });

  tearDown(() async {
    debugDefaultTargetPlatformOverride = null;
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
    HttpOverrides.global = previousHttpOverrides;
  });

  group('Pyric Flutter App Check live-host provider slugs and delegate scoping', () {
    test(
      'routes every provider family and legacy enum through activate and live standard/limited-use minting',
      () async {
        final bridgeUri = resolveLiveAppCheckBridgeUri();
        if (bridgeUri == null) {
          expect(normalizeProviderTypeSlug('reCaptchaV3'), equals('recaptcha-v3'));
          expect(
            resolveAppCheckActivation(
              providerAndroid: const AndroidPlayIntegrityProvider(),
              webProvider: ReCaptchaEnterpriseProvider('offline-ent'),
              isWeb: true,
            ).siteKey,
            equals('offline-ent'),
          );
          return;
        }

        final projectId = resolveLiveAppCheckProjectId();
        final app = await initLiveAppCheckApp(
          name: 'slug-app-${DateTime.now().microsecondsSinceEpoch}',
          appId: liveAppCheckPrimaryAppId,
          projectId: projectId,
        );
        final client = makeLiveAppCheckClient(bridgeUri);
        PyricFirebaseAppCheckPlatform.registerWith(
          bridgeClient: client,
          isTokenAutoRefreshEnabled: false,
        );
        final delegate = FirebaseAppCheckPlatform.instanceFor(app: app)
            as PyricFirebaseAppCheckPlatform;

        final emitted = <String?>[];
        final sub = delegate.onTokenChange.listen(emitted.add);
        final seenTokens = <String>{};
        final cases = _buildActivationCases();
        PyricFirebaseAppCheckPlatform? webScoped;

        try {
          await client.connect();
          for (final c in cases) {
            debugDefaultTargetPlatformOverride = c.platformOverride;
            try {
              await c.apply(delegate);
            } finally {
              debugDefaultTargetPlatformOverride = null;
            }
            expect(delegate.isActivated, isTrue, reason: c.label);
            expect(delegate.providerKind, equals(c.expectedProvider), reason: c.label);
            expect(delegate.debugToken, equals(c.expectedDebugToken), reason: c.label);
            expect(delegate.siteKey, equals(c.expectedSiteKey), reason: c.label);

            final token = await delegate.getToken(false);
            expect(token, isNotNull, reason: c.label);
            expect(seenTokens.add(token!), isTrue, reason: '${c.label} token reused');
            final claims = decodeLiveJwtPayload(token);
            expect(claims['sub'], equals(liveAppCheckPrimaryAppId), reason: c.label);
            expect(claims['aud'], contains('projects/$projectId'), reason: c.label);
            expect(liveJwtTtlSeconds(token), equals(3600), reason: c.label);

            if (c.label == 'web-enterprise' || c.label == 'legacy-apple-fallback') {
              final limited = await delegate.getLimitedUseToken();
              expect(liveJwtTtlSeconds(limited), equals(300), reason: c.label);
              expect(
                (decodeLiveJwtPayload(limited)['jti'] as String?)?.isNotEmpty,
                isTrue,
                reason: c.label,
              );
              expect(await delegate.getToken(false), equals(token), reason: c.label);
            }
          }

          await Future<void>.delayed(const Duration(milliseconds: 20));
          expect(emitted.length, equals(cases.length));
          expect(emitted.toSet().length, equals(cases.length));

          // isWeb: true on a web-overridden instance picks webProvider over wrapper defaults.
          webScoped = PyricFirebaseAppCheckPlatform(
            appInstance: app,
            bridgeClient: client,
            isTokenAutoRefreshEnabled: false,
            isWeb: true,
          );
          await webScoped.activate(
            webProvider: ReCaptchaEnterpriseProvider('live-web-override'),
            providerAndroid: const AndroidPlayIntegrityProvider(),
            providerApple: const AppleDeviceCheckProvider(),
          );
          expect(webScoped.providerKind, equals('recaptcha-enterprise'));
          expect(webScoped.siteKey, equals('live-web-override'));
          expect(await webScoped.getToken(false), isNotNull);
        } finally {
          await sub.cancel();
          await webScoped?.dispose();
          await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
          await client.disconnect();
        }
      },
    );

    test(
      'caches isolated delegates, propagates root emulator swap, and cleans streams, timers, and owned sockets on dispose and re-registration',
      () async {
        final bridgeUri = resolveLiveAppCheckBridgeUri();
        if (bridgeUri == null) {
          final app = await initLiveAppCheckApp(
            appId: liveAppCheckPrimaryAppId,
            projectId: 'demo-flutter-appcheck-live',
          );
          final root = PyricFirebaseAppCheckPlatform.registerWith(
            isTokenAutoRefreshEnabled: false,
          );
          final d1 = FirebaseAppCheckPlatform.instanceFor(app: app);
          final d2 = FirebaseAppCheckPlatform.instanceFor(app: Firebase.app());
          expect(identical(d1, d2), isTrue);
          await root.dispose();
          expect((d1 as PyricFirebaseAppCheckPlatform).isDisposed, isTrue);
          return;
        }

        final projectId = resolveLiveAppCheckProjectId();
        final appA = await initLiveAppCheckApp(
          appId: liveAppCheckPrimaryAppId,
          projectId: projectId,
        );
        final appB = await initLiveAppCheckApp(
          name: 'scope-b-${DateTime.now().microsecondsSinceEpoch}',
          appId: liveAppCheckSecondaryAppId,
          projectId: projectId,
        );

        // Phase 1: root owns the client, delegates created before emulator swap.
        var clockOffsetMs = 0;
        final root = PyricFirebaseAppCheckPlatform.registerWith(
          isTokenAutoRefreshEnabled: true,
          clockMillis: () =>
              DateTime.now().millisecondsSinceEpoch + clockOffsetMs,
        );
        expect(identical(FirebaseAppCheckPlatform.instance, root), isTrue);
        final preSwapClient = root.bridgeClient;

        final delegateA = FirebaseAppCheckPlatform.instanceFor(app: appA)
            as PyricFirebaseAppCheckPlatform;
        final delegateB =
            delegateA.delegateFor(app: appB) as PyricFirebaseAppCheckPlatform;
        expect(
          identical(FirebaseAppCheckPlatform.instanceFor(app: Firebase.app()), delegateA),
          isTrue,
        );
        expect(
          identical(FirebaseAppCheckPlatform.instanceFor(app: appB), delegateB),
          isTrue,
        );
        expect(identical(delegateA, delegateB), isFalse);

        final emittedA = <String?>[];
        final emittedB = <String?>[];
        final doneA = Completer<void>();
        final doneB = Completer<void>();
        final subA = delegateA.onTokenChange.listen(
          emittedA.add,
          onDone: () {
            if (!doneA.isCompleted) doneA.complete();
          },
        );
        final subB = delegateB.onTokenChange.listen(
          emittedB.add,
          onDone: () {
            if (!doneB.isCompleted) doneB.complete();
          },
        );

        try {
          await root.useAppCheckEmulator(bridgeUri.host, bridgeUri.port);
          expect(preSwapClient.isDisposed, isTrue);
          final swappedClient = root.bridgeClient;
          expect(swappedClient.isConnected, isTrue);
          expect(identical(delegateA.bridgeClient, swappedClient), isTrue);
          expect(identical(delegateB.bridgeClient, swappedClient), isTrue);

          await delegateA.activate(
            providerAndroid: const AndroidPlayIntegrityProvider(),
          );
          await delegateB.activate(
            providerApple: const AppleAppAttestProvider(),
          );
          expect(
            identical(
              PyricFirebaseAppCheckPlatform.resolveActivatedRegistered(appA),
              delegateA,
            ),
            isTrue,
          );
          expect(
            identical(
              PyricFirebaseAppCheckPlatform.resolveActivatedRegistered(appB),
              delegateB,
            ),
            isTrue,
          );

          final tokenA = await delegateA.getToken(false);
          expect(decodeLiveJwtPayload(tokenA!)['sub'], equals(liveAppCheckPrimaryAppId));
          await Future<void>.delayed(const Duration(milliseconds: 10));
          expect(emittedA, equals(<String?>[tokenA]));
          expect(emittedB, isEmpty);

          final tokenB = await delegateB.getToken(false);
          expect(decodeLiveJwtPayload(tokenB!)['sub'], equals(liveAppCheckSecondaryAppId));
          expect(await delegateA.getToken(false), equals(tokenA));
          await Future<void>.delayed(const Duration(milliseconds: 10));
          expect(emittedA, equals(<String?>[tokenA]));
          expect(emittedB, equals(<String?>[tokenB]));

          // Generic shared-bridge attachment picks the default-app delegate over B.
          expect(swappedClient.appCheckTokenProvider, isNotNull);
          expect(await swappedClient.appCheckTokenProvider!(), equals(tokenA));

          await delegateA.setTokenAutoRefreshEnabled(false);
          expect(delegateA.isTokenAutoRefreshEnabled, isFalse);
          expect(delegateB.isTokenAutoRefreshEnabled, isTrue);

          // Advance logical clock so B schedules an imminent proactive refresh,
          // then dispose the root and confirm cascade teardown cancels it and
          // closes owned bridge + streams.
          clockOffsetMs = 3600000 - 300050;
          await delegateB.setTokenAutoRefreshEnabled(true);

          final d1 = root.dispose();
          final d2 = delegateB.dispose();
          expect(identical(d1, d2), isTrue);
          await d1;

          expect(root.isDisposed, isTrue);
          expect(delegateA.isDisposed, isTrue);
          expect(delegateB.isDisposed, isTrue);
          expect(swappedClient.isDisposed, isTrue);
          expect(swappedClient.isConnected, isFalse);
          expect(swappedClient.appCheckTokenProvider, isNull);
          await doneA.future.timeout(const Duration(seconds: 2));
          await doneB.future.timeout(const Duration(seconds: 2));
          await Future<void>.delayed(const Duration(milliseconds: 120));
          expect(emittedB, equals(<String?>[tokenB]));
        } finally {
          await subA.cancel();
          await subB.cancel();
          await root.dispose();
        }

        // Phase 2: unowned bridge survives dispose; re-registration tears down prior delegates.
        final sharedClient = makeLiveAppCheckClient(bridgeUri);
        try {
          await sharedClient.connect();
          final firstRoot = PyricFirebaseAppCheckPlatform.registerWith(
            bridgeClient: sharedClient,
            isTokenAutoRefreshEnabled: false,
          );
          final firstDelegate = FirebaseAppCheckPlatform.instanceFor(app: appA)
              as PyricFirebaseAppCheckPlatform;
          await firstDelegate.activate(
            providerAndroid: const AndroidDebugProvider(),
          );
          expect(await firstDelegate.getToken(false), isNotNull);

          final secondRoot = PyricFirebaseAppCheckPlatform.registerWith(
            bridgeClient: sharedClient,
            isTokenAutoRefreshEnabled: false,
          );
          expect(firstRoot.isDisposed, isTrue);
          expect(firstDelegate.isDisposed, isTrue);
          expect(sharedClient.isConnected, isTrue);
          expect(sharedClient.appCheckTokenProvider, isNull);

          // Re-initialized same-name app with rotated appId gets an isolated delegate.
          const rotatedAppId = '1:424242424242:android:rotatedscope';
          final rotatedDefault = await initLiveAppCheckApp(
            appId: rotatedAppId,
            projectId: projectId,
          );
          final rotatedDelegate =
              FirebaseAppCheckPlatform.instanceFor(app: rotatedDefault)
                  as PyricFirebaseAppCheckPlatform;
          expect(identical(rotatedDelegate, firstDelegate), isFalse);
          final rotatedToken = await rotatedDelegate.getToken(false);
          expect(decodeLiveJwtPayload(rotatedToken!)['sub'], equals(rotatedAppId));

          await secondRoot.dispose();
          expect(rotatedDelegate.isDisposed, isTrue);
          expect(sharedClient.isConnected, isTrue);
          await sharedClient.op('getVersion', <String, dynamic>{});
        } finally {
          await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
          await sharedClient.disconnect();
        }
      },
    );
  });
}
