import 'dart:async';

import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter/foundation.dart'
    show TargetPlatform, debugDefaultTargetPlatformOverride;
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_app_check.dart';

import '../helpers/fake_bridge.dart';

const FirebaseOptions _defaultOpts = FirebaseOptions(
  apiKey: 'demo-key-default',
  appId: '1:111:android:default',
  messagingSenderId: '111',
  projectId: 'demo-default',
);

const FirebaseOptions _secondaryOpts = FirebaseOptions(
  apiKey: 'demo-key-secondary',
  appId: '1:222:ios:secondary',
  messagingSenderId: '222',
  projectId: 'demo-secondary',
);

class _MockCore extends FirebasePlatform {
  final Map<String, FirebaseAppPlatform> _apps = <String, FirebaseAppPlatform>{};

  @override
  List<FirebaseAppPlatform> get apps => _apps.values.toList();

  @override
  Future<FirebaseAppPlatform> initializeApp({
    String? name,
    FirebaseOptions? options,
  }) async {
    final appName = name ?? defaultFirebaseAppName;
    final app = FirebaseAppPlatform(appName, options ?? _defaultOpts);
    _apps[appName] = app;
    return app;
  }

  @override
  FirebaseAppPlatform app([String name = defaultFirebaseAppName]) {
    final existing = _apps[name];
    if (existing != null) return existing;
    throw FirebaseException(plugin: 'core', code: 'no-app', message: name);
  }
}

class _CustomAndroid extends AndroidAppCheckProvider {
  const _CustomAndroid(super.type);
}

class _CustomApple extends AppleAppCheckProvider {
  const _CustomApple(super.type);
}

class _CustomWindows extends WindowsAppCheckProvider {
  const _CustomWindows(super.type);
}

class _CustomWeb extends WebProvider {
  const _CustomWeb(super.siteKey);
}

PyricBridgeClient _makeClient(FakeBridge bridge) {
  return PyricBridgeClient(
    uri: Uri.parse('ws://127.0.0.1:4400/__pyric/sandbox'),
    channelFactory: bridge.connect,
  );
}

void _installEchoHandler(
  FakeBridge bridge,
  List<Map<String, dynamic>> seenOps, {
  required int Function() nowMillis,
  int Function(int mintIndex)? ttlForMint,
}) {
  var mints = 0;
  bridge.onFrame = (frame) {
    if (frame['type'] != 'worker-op') return;
    final op = Map<String, dynamic>.from(frame['op'] as Map);
    seenOps.add(op);
    final method = op['method'];
    final Object value;
    if (method == 'appCheck.getToken' || method == 'appCheck.getLimitedUseToken') {
      mints += 1;
      final ttl = ttlForMint?.call(mints) ?? 3600000;
      value = <String, dynamic>{
        'token': 'jwt-$mints-${op['appId']}-${op['provider']}',
        'expireTimeMillis': nowMillis() + ttl,
      };
    } else {
      value = <String, dynamic>{'ok': true};
    }
    scheduleMicrotask(() {
      bridge.current.deliver(<String, dynamic>{
        'type': 'worker-res',
        'id': frame['id'],
        'ok': true,
        'value': value,
      });
    });
  };
}

void main() {
  late FirebaseApp defaultApp;
  late FirebaseApp secondaryApp;

  setUp(() async {
    Firebase.delegatePackingProperty = null;
    FirebasePlatform.instance = _MockCore();
    defaultApp = await Firebase.initializeApp(options: _defaultOpts);
    secondaryApp = await Firebase.initializeApp(
      name: 'secondary',
      options: _secondaryOpts,
    );
  });

  tearDown(() async {
    debugDefaultTargetPlatformOverride = null;
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
  });

  group('normalizeProviderTypeSlug and resolveAppCheckActivation', () {
    test('normalizes casing, acronyms, separators, and collapsed aliases into canonical kebab slugs', () {
      const cases = <String, String>{
        '': 'debug',
        '   ': 'debug',
        '---': 'debug',
        '___': 'debug',
        '@#\$': 'debug',
        'DEBUG': 'debug',
        'playIntegrity': 'play-integrity',
        'PLAY_INTEGRITY': 'play-integrity',
        'playintegrity': 'play-integrity',
        '  app _ Attest ': 'app-attest',
        'device--check': 'device-check',
        'DeviceCheck': 'device-check',
        'appAttestWithDeviceCheckFallback':
            'app-attest-with-device-check-fallback',
        'reCaptcha': 'recaptcha',
        'reCaptchaV3': 'recaptcha-v3',
        'reCAPTCHAV3': 'recaptcha-v3',
        'recaptcha_v3': 'recaptcha-v3',
        'reCaptchaEnterprise': 'recaptcha-enterprise',
        'enterprise': 'recaptcha-enterprise',
        'safetyNet': 'safety-net',
        'HTTPProvider': 'http-provider',
        'my-custom-v2': 'my-custom-v2',
        'foo_Bar/baz': 'foo-bar-baz',
      };
      cases.forEach((raw, expected) {
        expect(normalizeProviderTypeSlug(raw), equals(expected), reason: raw);
      });
    });

    test('trims metadata, blanks to null, redacts toString, and handles custom subclasses plus all legacy enums', () {
      final appleDebug = resolveAppCheckActivation(
        providerApple: const AppleDebugProvider(debugToken: '  dbg-apple  '),
      );
      expect(
        appleDebug,
        equals(const ResolvedAppCheckActivation(
          provider: 'debug',
          debugToken: 'dbg-apple',
        )),
      );
      expect(appleDebug.hashCode,
          equals(const ResolvedAppCheckActivation(
            provider: 'debug',
            debugToken: 'dbg-apple',
          ).hashCode));
      expect(appleDebug.toString(), isNot(contains('dbg-apple')));
      expect(appleDebug.toString(), contains('hasDebugToken: true'));

      final appleRecaptcha = resolveAppCheckActivation(
        providerApple: const AppleReCaptchaProvider(' site-apple '),
      );
      expect(appleRecaptcha.provider, equals('recaptcha'));
      expect(appleRecaptcha.siteKey, equals('site-apple'));
      expect(appleRecaptcha.toString(), isNot(contains('site-apple')));

      for (final blank in <ResolvedAppCheckActivation>[
        resolveAppCheckActivation(
          providerAndroid: const AndroidDebugProvider(debugToken: '   '),
        ),
        resolveAppCheckActivation(
          providerApple: const AppleDebugProvider(debugToken: ''),
        ),
        resolveAppCheckActivation(
          webProvider: WebDebugProvider(debugToken: '\t'),
        ),
        resolveAppCheckActivation(
          providerWindows: const WindowsDebugProvider(),
        ),
        resolveAppCheckActivation(
          webProvider: ReCaptchaV3Provider('  '),
        ),
        resolveAppCheckActivation(
          webProvider: ReCaptchaEnterpriseProvider(''),
        ),
        resolveAppCheckActivation(
          providerAndroid: const AndroidReCaptchaProvider(' '),
        ),
      ]) {
        expect(blank.debugToken, isNull);
        expect(blank.siteKey, isNull);
      }

      expect(
        resolveAppCheckActivation(
          providerAndroid: const _CustomAndroid('PLAY_INTEGRITY'),
        ).provider,
        equals('play-integrity'),
      );
      expect(
        resolveAppCheckActivation(
          providerApple: const _CustomApple('reCaptchaEnterprise'),
        ).provider,
        equals('recaptcha-enterprise'),
      );
      expect(
        resolveAppCheckActivation(
          providerWindows: const _CustomWindows(''),
        ).provider,
        equals('debug'),
      );
      expect(
        resolveAppCheckActivation(webProvider: const _CustomWeb(' custom-k ')),
        equals(const ResolvedAppCheckActivation(
          provider: 'recaptcha-v3',
          siteKey: 'custom-k',
        )),
      );

      // ignore: deprecated_member_use
      expect(resolveAppCheckActivation(androidProvider: AndroidProvider.debug).provider, 'debug');
      // ignore: deprecated_member_use
      expect(resolveAppCheckActivation(appleProvider: AppleProvider.debug).provider, 'debug');
      // ignore: deprecated_member_use
      expect(resolveAppCheckActivation(appleProvider: AppleProvider.deviceCheck).provider, 'device-check');
      expect(
        // ignore: deprecated_member_use
        resolveAppCheckActivation(appleProvider: AppleProvider.appAttestWithDeviceCheckFallback).provider,
        'app-attest-with-device-check-fallback',
      );
    });

    test('prefers target platform/web when wrapper forwards all families and honors legacy override defaults', () {
      ResolvedAppCheckActivation resolveAll({
        required bool isWeb,
        required TargetPlatform platform,
      }) {
        return resolveAppCheckActivation(
          webProvider: ReCaptchaEnterpriseProvider('web-ent-key'),
          // ignore: deprecated_member_use
          androidProvider: AndroidProvider.playIntegrity,
          // ignore: deprecated_member_use
          appleProvider: AppleProvider.deviceCheck,
          providerAndroid: const AndroidDebugProvider(debugToken: 'and-tok'),
          providerApple: const AppleAppAttestProvider(),
          providerWindows: const WindowsDebugProvider(debugToken: 'win-tok'),
          isWeb: isWeb,
          targetPlatform: platform,
        );
      }

      expect(
        resolveAll(isWeb: true, platform: TargetPlatform.android),
        equals(const ResolvedAppCheckActivation(
          provider: 'recaptcha-enterprise',
          siteKey: 'web-ent-key',
        )),
      );
      expect(
        resolveAll(isWeb: false, platform: TargetPlatform.android),
        equals(const ResolvedAppCheckActivation(
          provider: 'debug',
          debugToken: 'and-tok',
        )),
      );
      for (final applePlatform in <TargetPlatform>[
        TargetPlatform.iOS,
        TargetPlatform.macOS,
      ]) {
        expect(
          resolveAll(isWeb: false, platform: applePlatform),
          equals(const ResolvedAppCheckActivation(provider: 'app-attest')),
        );
      }
      expect(
        resolveAll(isWeb: false, platform: TargetPlatform.windows),
        equals(const ResolvedAppCheckActivation(
          provider: 'debug',
          debugToken: 'win-tok',
        )),
      );
      // Unsupported desktop target falls back deterministically (providerAndroid first).
      expect(
        resolveAll(isWeb: false, platform: TargetPlatform.linux).debugToken,
        equals('and-tok'),
      );
      // Missing target-family provider falls back to whichever family is present.
      expect(
        resolveAppCheckActivation(
          webProvider: ReCaptchaV3Provider('only-web'),
          isWeb: false,
          targetPlatform: TargetPlatform.iOS,
        ).provider,
        equals('recaptcha-v3'),
      );

      debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
      expect(
        resolveAppCheckActivation(
          providerAndroid: const AndroidPlayIntegrityProvider(),
          providerApple: const AppleDebugProvider(debugToken: 'ios-dbg'),
        ),
        equals(const ResolvedAppCheckActivation(
          provider: 'debug',
          debugToken: 'ios-dbg',
        )),
      );
      debugDefaultTargetPlatformOverride = null;

      // Legacy override when FirebaseAppCheck.activate forwards both legacy and new defaults.
      expect(
        resolveAppCheckActivation(
          // ignore: deprecated_member_use
          androidProvider: AndroidProvider.debug,
          providerAndroid: const AndroidPlayIntegrityProvider(),
          targetPlatform: TargetPlatform.android,
        ),
        equals(const ResolvedAppCheckActivation(provider: 'debug')),
      );
      expect(
        resolveAppCheckActivation(
          // ignore: deprecated_member_use
          androidProvider: AndroidProvider.debug,
          providerAndroid: const AndroidDebugProvider(debugToken: 'kept'),
          targetPlatform: TargetPlatform.android,
        ).debugToken,
        equals('kept'),
      );
      expect(
        resolveAppCheckActivation(
          // ignore: deprecated_member_use
          androidProvider: AndroidProvider.debug,
          providerAndroid: const AndroidReCaptchaProvider('ignored-site'),
          targetPlatform: TargetPlatform.android,
        ),
        equals(const ResolvedAppCheckActivation(provider: 'debug')),
      );
      expect(
        resolveAppCheckActivation(
          // ignore: deprecated_member_use
          appleProvider: AppleProvider.appAttest,
          providerApple: const AppleDeviceCheckProvider(),
          targetPlatform: TargetPlatform.macOS,
        ).provider,
        equals('app-attest'),
      );
      expect(
        resolveAppCheckActivation(
          // ignore: deprecated_member_use
          appleProvider: AppleProvider.debug,
          providerApple: const AppleDebugProvider(debugToken: 'apple-kept'),
          targetPlatform: TargetPlatform.iOS,
        ).debugToken,
        equals('apple-kept'),
      );
    });
  });

  group('delegate scoping, isolation, and reconfiguration over FakeBridge', () {
    test('scopes delegates per root and FirebaseApp options, cascades dispose, and unbinds/restores per tier', () async {
      var now = 1700000000000;
      final fake = FakeBridge();
      final ops = <Map<String, dynamic>>[];
      _installEchoHandler(fake, ops, nowMillis: () => now);
      final client = _makeClient(fake);

      final otherFake = FakeBridge();
      final otherClient = _makeClient(otherFake);

      final root = PyricFirebaseAppCheckPlatform.registerWith(
        bridgeClient: client,
        isTokenAutoRefreshEnabled: false,
        clockMillis: () => now,
      );
      expect(identical(FirebaseAppCheckPlatform.instance, root), isTrue);

      final standalone = PyricFirebaseAppCheckPlatform(
        bridgeClient: otherClient,
        isTokenAutoRefreshEnabled: false,
        clockMillis: () => now,
      );

      try {
        await client.connect();
        final primary = FirebaseAppCheckPlatform.instanceFor(app: defaultApp)
            as PyricFirebaseAppCheckPlatform;
        // Firebase.app() vends a non-identical wrapper; equality still caches.
        final defaultAgain = Firebase.app();
        expect(identical(defaultAgain, defaultApp), isFalse);
        expect(
          identical(FirebaseAppCheckPlatform.instanceFor(app: defaultAgain), primary),
          isTrue,
        );
        expect(identical(primary.delegateFor(app: defaultAgain), primary), isTrue);

        final secondary =
            primary.delegateFor(app: secondaryApp) as PyricFirebaseAppCheckPlatform;
        expect(identical(secondary, primary), isFalse);
        expect(
          identical(FirebaseAppCheckPlatform.instanceFor(app: secondaryApp), secondary),
          isTrue,
        );

        // Standalone root's delegate must not overwrite the registered cache.
        final rogue =
            standalone.delegateFor(app: defaultApp) as PyricFirebaseAppCheckPlatform;
        await rogue.activate(providerApple: const AppleAppAttestProvider());
        expect(identical(rogue, primary), isFalse);
        expect(
          identical(FirebaseAppCheckPlatform.instanceFor(app: defaultApp), primary),
          isTrue,
        );
        expect(
          PyricFirebaseAppCheckPlatform.resolveActivatedRegistered(defaultApp),
          isNull,
        );

        // Default-tier binding outranks a later secondary activation and survives its disposal.
        await primary.activate(providerAndroid: const AndroidPlayIntegrityProvider());
        await secondary.activate(providerApple: const AppleDeviceCheckProvider());
        expect(
          identical(
            PyricFirebaseAppCheckPlatform.resolveActivatedRegistered(defaultApp),
            primary,
          ),
          isTrue,
        );
        await client.op('getVersion', <String, dynamic>{});
        final attached =
            ops.lastWhere((op) => op['method'] == 'getVersion')['appCheckToken'] as String;
        expect(attached, contains(_defaultOpts.appId));

        await secondary.dispose();
        expect(client.appCheckTokenProvider, isNotNull);
        await client.op('getVersion', <String, dynamic>{});
        expect(
          ops.lastWhere((op) => op['method'] == 'getVersion')['appCheckToken'],
          equals(attached),
        );

        // Re-initializing default app with new options rejects the stale delegate.
        const rotatedOpts = FirebaseOptions(
          apiKey: 'demo-key-rotated',
          appId: '1:333:android:rotated',
          messagingSenderId: '333',
          projectId: 'demo-rotated',
        );
        final rotatedApp = await Firebase.initializeApp(options: rotatedOpts);
        expect(
          PyricFirebaseAppCheckPlatform.resolveActivatedRegistered(rotatedApp),
          isNull,
        );
        final rotatedDelegate =
            FirebaseAppCheckPlatform.instanceFor(app: rotatedApp)
                as PyricFirebaseAppCheckPlatform;
        expect(identical(rotatedDelegate, primary), isFalse);
        expect(primary.isDisposed, isTrue);
        expect(client.appCheckTokenProvider, isNull);
        final rotatedToken = await rotatedDelegate.getToken(false);
        expect(rotatedToken, contains(rotatedOpts.appId));

        final streamDone = Completer<void>();
        final sub = rotatedDelegate.onTokenChange.listen(
          (_) {},
          onDone: () {
            if (!streamDone.isCompleted) streamDone.complete();
          },
        );
        final firstDispose = root.dispose();
        final secondDispose = root.dispose();
        final childDispose = rotatedDelegate.dispose();
        expect(identical(firstDispose, secondDispose), isTrue);
        expect(identical(firstDispose, childDispose), isTrue);
        await firstDispose;
        expect(rotatedDelegate.isDisposed, isTrue);
        await streamDone.future.timeout(const Duration(seconds: 2));
        await sub.cancel();
        expect(
          () => rotatedDelegate.setInitialValues(),
          throwsA(
            isA<FirebaseException>().having((e) => e.code, 'code', 'disposed'),
          ),
        );
      } finally {
        await standalone.dispose();
        await client.disconnect();
        await otherClient.disconnect();
      }
    });

    test('activate reconfiguration invalidates pre-activate cache, forces wire refresh, and omits secrets from wire params', () async {
      var now = 1700000000000;
      final fake = FakeBridge();
      final ops = <Map<String, dynamic>>[];
      _installEchoHandler(
        fake,
        ops,
        nowMillis: () => now,
        ttlForMint: (idx) => idx == 4 ? 300020 : 3600000,
      );
      final client = _makeClient(fake);
      final root = PyricFirebaseAppCheckPlatform.registerWith(
        bridgeClient: client,
        isTokenAutoRefreshEnabled: true,
        clockMillis: () => now,
        isWeb: true,
      );
      final delegate = FirebaseAppCheckPlatform.instanceFor(app: defaultApp)
          as PyricFirebaseAppCheckPlatform;
      final emitted = <String?>[];
      final sub = delegate.onTokenChange.listen(emitted.add);

      try {
        await client.connect();
        final beforeActivate = await delegate.getToken(false);
        expect(ops.single['provider'], equals('debug'));
        expect(ops.single['forceRefresh'], isFalse);

        await delegate.activate(
          webProvider: ReCaptchaV3Provider('site-a'),
          providerAndroid: const AndroidPlayIntegrityProvider(),
        );
        expect(delegate.providerKind, equals('recaptcha-v3'));
        expect(delegate.siteKey, equals('site-a'));
        final afterFirstActivate = await delegate.getToken(false);
        expect(afterFirstActivate, isNot(equals(beforeActivate)));
        expect(ops[1]['provider'], equals('recaptcha-v3'));
        expect(ops[1]['forceRefresh'], isTrue);
        expect(ops[1].containsKey('siteKey'), isFalse);
        expect(ops[1].containsKey('debugToken'), isFalse);

        // Same-config activate keeps cache and avoids another mint.
        await delegate.activate(webProvider: ReCaptchaV3Provider(' site-a '));
        expect(await delegate.getToken(false), equals(afterFirstActivate));
        expect(ops.length, equals(2));

        // Site-key rotation with same slug still invalidates and force-refreshes.
        await delegate.activate(webProvider: ReCaptchaV3Provider('site-b'));
        final afterRotate = await delegate.getToken(false);
        expect(afterRotate, isNot(equals(afterFirstActivate)));
        expect(ops[2]['forceRefresh'], isTrue);

        // Switch to debug, mint short-lived token (idx 4), then re-register and
        // confirm replaced root/delegate timer does not fire.
        await delegate.activate(
          webProvider: WebDebugProvider(debugToken: 'secret-web-dbg'),
        );
        expect(delegate.debugToken, equals('secret-web-dbg'));
        expect(delegate.siteKey, isNull);
        await delegate.getToken(false);
        expect(ops[3].toString(), isNot(contains('secret-web-dbg')));
        expect(ops.length, equals(4));

        final replacement = PyricFirebaseAppCheckPlatform.registerWith(
          bridgeClient: client,
          isTokenAutoRefreshEnabled: false,
          clockMillis: () => now,
        );
        expect(root.isDisposed, isTrue);
        expect(delegate.isDisposed, isTrue);
        expect(client.appCheckTokenProvider, isNull);
        await Future<void>.delayed(const Duration(milliseconds: 60));
        expect(ops.length, equals(4));

        await settle();
        expect(emitted.length, equals(4));
        await replacement.dispose();
      } finally {
        await sub.cancel();
        await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
        await client.disconnect();
      }
    });
  });
}
