import 'dart:io';

import 'package:firebase_core/firebase_core.dart' show Firebase;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_app_check.dart';
import 'package:pyric_firestore/pyric_auth.dart';
import 'package:pyric_firestore/pyric_functions.dart';

import '../functions/functions_live_host_helpers.dart';

const String _defaultAppId = '1:424242424242:android:flfnrtdef';
const String _rotatedAppId = '1:424242424242:android:flfnrtrot';
const String _secondaryAppId = '1:424242424242:android:flfnrtsec';
const String _tertiaryAppId = '1:424242424242:android:flfnrtter';

FirebaseOptions _makeOptions({required String projectId, required String appId}) {
  return FirebaseOptions(
    apiKey: 'demo-fake-api-key-0000',
    appId: appId,
    messagingSenderId: '424242424242',
    projectId: projectId,
  );
}

PyricBridgeClient _makeBridge(Uri uri) {
  return PyricBridgeClient(
    uri: uri,
    headers: PyricBridgeClient.defaultHeadersForUri(uri),
  );
}

void main() {
  HttpOverrides? previousHttpOverrides;
  late FirebaseAuthPlatform originalAuthPlatform;
  late FirebaseAppCheckPlatform originalAppCheckPlatform;
  RoutingLiveHostConfig? cfg;

  setUpAll(() {
    previousHttpOverrides = HttpOverrides.current;
    HttpOverrides.global = null;
    originalAuthPlatform = FirebaseAuthPlatform.instance;
    originalAppCheckPlatform = FirebaseAppCheckPlatform.instance;
    cfg = resolveRoutingLiveHostConfig();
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
    HttpOverrides.global = previousHttpOverrides;
  });

  group('Pyric Flutter Functions instance scoping and emulator live-host conformance', () {
    test(
      'functions-flutter#instance-scoping: '
      'caches per (FirebaseApp, region), evicts on dispose/rotation/registerWith, and derives bridge origins',
      () async {
        final config = cfg;
        if (config == null) {
          final parsed = parseRegionOrCustomDomain('  http://127.0.0.1:5000/api/  ');
          expect(parsed.region, equals('us-central1'));
          expect(parsed.customDomain, equals('http://127.0.0.1:5000/api'));
          return;
        }

        // Without env vars, bridge, or gateway, calls fail unavailable and projectId defaults.
        final unconfigured = FirebaseFunctions.instance;
        expect(unconfigured.app, isNull);
        expect(unconfigured.projectId, equals('demo-no-project'));
        await expectFunctionsExceptionCode(
          () => unconfigured.httpsCallable('itemsEchoV2').call<Object?>(null),
          'unavailable',
        );

        final primaryBridge = _makeBridge(config.primaryBridgeUri);
        final secondaryBridge = _makeBridge(config.secondaryBridgeUri);
        addTearDown(primaryBridge.disconnect);
        addTearDown(secondaryBridge.disconnect);
        await Future.wait<void>(<Future<void>>[
          primaryBridge.connect(),
          secondaryBridge.connect(),
        ]);

        PyricFirebaseFunctions.registerWith(bridgeClient: primaryBridge);
        expect(unconfigured.isDisposed, isTrue);

        final preInit = FirebaseFunctions.instance;
        expect(preInit.app, isNull);

        final defaultApp = await Firebase.initializeApp(
          options: _makeOptions(projectId: config.projectId, appId: _defaultAppId),
        );
        final def = FirebaseFunctions.instance;
        expect(identical(def, preInit), isFalse);
        expect(preInit.isDisposed, isTrue);
        expect(identical(def, PyricFunctions.instanceFor(app: defaultApp)), isTrue);
        expect(identical(def, FirebaseFunctions.instanceFor(region: '')), isTrue);
        expect(identical(def, FirebaseFunctions.instanceFor(region: 'us-central1')), isTrue);

        final eu = FirebaseFunctions.instanceFor(app: defaultApp, region: 'europe-west1');
        expect(identical(eu, def), isFalse);
        expect(
          identical(eu, FirebaseFunctions.instanceFor(region: '  europe-west1  ')),
          isTrue,
        );

        final customA = FirebaseFunctions.instanceFor(
          app: defaultApp,
          region: '${config.primaryUri}/api/',
        );
        final customB = FirebaseFunctions.instanceFor(
          app: defaultApp,
          region: '${config.primaryUri}/api',
        );
        expect(identical(customA, customB), isTrue);
        expect(customA.region, equals('us-central1'));
        expect(customA.customDomain, equals('${config.primaryUri}/api'));

        // Bridge-derived origin serves default, regional, and customDomain callables.
        final defRes = await def
            .httpsCallable('itemsEchoV2')
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'bridge-default'});
        expect(defRes.data['hostLabel'], equals('primary'));
        expect(defRes.data['exportName'], equals('itemsEchoV2'));

        final euRes = await eu
            .httpsCallable('regionalItemsV2')
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'bridge-eu'});
        expect(euRes.data['exportName'], equals('regionalItemsV2'));
        expect(euRes.data['region'], equals('europe-west1'));

        final customRes = await customA
            .httpsCallable('itemsEcho')
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'scoped-custom'});
        expect(customRes.data['exportName'], equals('itemsEchoV2'));

        // Disposing FirebaseFunctions.instance evicts it so the next lookup stays usable.
        await def.dispose();
        await expectFunctionsExceptionCode(
          () => def.httpsCallable('itemsEchoV2').call<Object?>(null),
          'cancelled',
        );
        final freshDef = FirebaseFunctions.instance;
        expect(identical(freshDef, def), isFalse);
        final freshRes = await freshDef
            .httpsCallable('itemsEchoV2')
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'after-dispose'});
        expect(freshRes.data['hostLabel'], equals('primary'));

        // Named app with secondary projectId hits 404 on primary, then succeeds with secondary bridge
        // even when primary's gatewayOrigin is registered.
        FirebaseFunctions.registerWith(
          bridgeClient: primaryBridge,
          gatewayOrigin: config.primaryUri.toString(),
        );
        expect(freshDef.isDisposed, isTrue);
        expect(primaryBridge.isDisposed, isFalse);

        final secondaryApp = await Firebase.initializeApp(
          name: 'secondary-proj',
          options: _makeOptions(
            projectId: config.secondaryProjectId,
            appId: _secondaryAppId,
          ),
        );
        final secOnPrimary = FirebaseFunctions.instanceFor(app: secondaryApp);
        expect(secOnPrimary.projectId, equals(config.secondaryProjectId));
        await expectFunctionsExceptionCode(
          () => secOnPrimary.httpsCallable('itemsEchoV2').call<Object?>(null),
          'not-found',
        );

        final secOverride = FirebaseFunctions.instanceFor(
          app: secondaryApp,
          bridgeClient: secondaryBridge,
        );
        expect(identical(secOverride, secOnPrimary), isFalse);
        final secRes = await secOverride
            .httpsCallable('itemsEchoV2')
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'explicit-bridge-b'});
        expect(secRes.data['hostLabel'], equals('secondary'));

        // Rotating FirebaseOptions on a named app evicts the stale cached projectId.
        final rotatedSecondary = await Firebase.initializeApp(
          name: 'secondary-proj',
          options: _makeOptions(projectId: config.projectId, appId: _rotatedAppId),
        );
        final secRotated = FirebaseFunctions.instanceFor(app: rotatedSecondary);
        expect(identical(secRotated, secOnPrimary), isFalse);
        expect(secOnPrimary.isDisposed, isTrue);
        final rotatedRes = await secRotated
            .httpsCallable('itemsEchoV2')
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'rotated-named-app'});
        expect(rotatedRes.data['hostLabel'], equals('primary'));

        // Re-registering preserves standalone override and supports IPv6 bridge-derived origin.
        final ipv6BridgeUri = config.ipv6BridgeUri;
        if (ipv6BridgeUri != null) {
          final ipv6Bridge = _makeBridge(ipv6BridgeUri);
          addTearDown(ipv6Bridge.disconnect);
          await ipv6Bridge.connect();
          FirebaseFunctions.registerWith(bridgeClient: ipv6Bridge);
          expect(secRotated.isDisposed, isTrue);
          expect(secOverride.isDisposed, isFalse);
          final v6Res = await FirebaseFunctions.instance
              .httpsCallable('itemsEchoV2')
              .call<Map<String, dynamic>>(<String, Object?>{'tag': 'ipv6-bridge'});
          expect(v6Res.data['hostLabel'], equals('primary'));
          final stillAlive = await secOverride
              .httpsCallable('itemsEchoV2')
              .call<Map<String, dynamic>>(<String, Object?>{'tag': 'standalone-alive'});
          expect(stillAlive.data['hostLabel'], equals('secondary'));
        }

        // ignore: avoid_print
        print('PYRIC_FLUTTER_FUNCTIONS_INSTANCE_SCOPING_VERIFIED=1');
      },
    );

    test(
      'functions-flutter#instance-scoping: '
      'wires shared Auth and App Check delegates via registerWith without cross-app bleed',
      () async {
        final config = cfg;
        if (config == null) {
          expect(identical(FirebaseFunctions.instance, PyricFunctions.instance), isTrue);
          return;
        }

        final primaryBridge = _makeBridge(config.primaryBridgeUri);
        final secondaryAuthBridge = _makeBridge(config.primaryBridgeUri);
        addTearDown(primaryBridge.disconnect);
        addTearDown(secondaryAuthBridge.disconnect);
        await Future.wait<void>(<Future<void>>[
          primaryBridge.connect(),
          secondaryAuthBridge.connect(),
        ]);

        final defaultApp = await Firebase.initializeApp(
          options: _makeOptions(projectId: config.projectId, appId: _defaultAppId),
        );
        final secondaryApp = await Firebase.initializeApp(
          name: 'secondary',
          options: _makeOptions(projectId: config.projectId, appId: _secondaryAppId),
        );
        final tertiaryApp = await Firebase.initializeApp(
          name: 'tertiary',
          options: _makeOptions(projectId: config.projectId, appId: _tertiaryAppId),
        );

        final defaultAuth = PyricFirebaseAuthPlatform(
          appInstance: defaultApp,
          bridgeClient: primaryBridge,
        );
        final secondaryAuth = PyricFirebaseAuthPlatform(
          appInstance: secondaryApp,
          bridgeClient: secondaryAuthBridge,
        );
        addTearDown(defaultAuth.dispose);
        addTearDown(secondaryAuth.dispose);

        final defCred = await defaultAuth.createUserWithEmailAndPassword(
          'user-default-rt@example.test',
          'demo-password-123456',
        );
        final secCred = await secondaryAuth.createUserWithEmailAndPassword(
          'user-secondary-rt@example.test',
          'demo-password-123456',
        );
        final defUid = defCred.user!.uid;
        final secUid = secCred.user!.uid;
        expect(defUid, isNot(equals(secUid)));

        final appCheckRoot = PyricFirebaseAppCheckPlatform.registerWith(
          bridgeClient: primaryBridge,
          isTokenAutoRefreshEnabled: false,
        );
        final defaultAppCheck =
            appCheckRoot.delegateFor(app: defaultApp) as PyricFirebaseAppCheckPlatform;
        final tertiaryAppCheck =
            appCheckRoot.delegateFor(app: tertiaryApp) as PyricFirebaseAppCheckPlatform;
        await defaultAppCheck.activate(providerAndroid: const AndroidDebugProvider());
        await tertiaryAppCheck.activate(providerAndroid: const AndroidDebugProvider());

        FirebaseFunctions.registerWith(
          bridgeClient: primaryBridge,
          authPlatform: defaultAuth,
          appCheckPlatform: defaultAppCheck,
        );

        final defRes = await FirebaseFunctions.instance
            .httpsCallable('itemsEnforcedV2')
            .call<Map<String, dynamic>>(<String, Object?>{
          'tag': 'default-registered-delegates',
        });
        final defAuthMap = defRes.data['auth'] as Map<String, dynamic>;
        final defAppMap = defRes.data['app'] as Map<String, dynamic>;
        expect(defAuthMap['present'], isTrue);
        expect(defAuthMap['uid'], equals(defUid));
        expect(defAuthMap['aud'], equals(config.projectId));
        expect(defAppMap['present'], isTrue);
        expect(defAppMap['appId'], equals(_defaultAppId));

        // Intentional limited-use mint #1 on primary.
        final consumeRes = await FirebaseFunctions.instance
            .httpsCallable(
              'itemsConsumeV2',
              options: const HttpsCallableOptions(limitedUseAppCheckToken: true),
            )
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'default-consume'});
        expect((consumeRes.data['app'] as Map)['alreadyConsumed'], isFalse);

        // Unactivated secondary app must not inherit default's registered Auth or App Check.
        final secNoBleed = await FirebaseFunctions.instanceFor(app: secondaryApp)
            .httpsCallable('itemsEchoV2')
            .call<Map<String, dynamic>>(<String, Object?>{
          'tag': 'secondary-no-bleed-registered',
        });
        expect((secNoBleed.data['auth'] as Map)['present'], isFalse);
        expect((secNoBleed.data['app'] as Map)['present'], isFalse);

        // Activated tertiary app resolves its sibling App Check delegate, not default's Auth.
        final terRes = await FirebaseFunctions.instanceFor(app: tertiaryApp)
            .httpsCallable('itemsEnforcedV2')
            .call<Map<String, dynamic>>(<String, Object?>{
          'tag': 'tertiary-sibling-appcheck',
        });
        expect((terRes.data['auth'] as Map)['present'], isFalse);
        expect((terRes.data['app'] as Map)['appId'], equals(_tertiaryAppId));

        // Explicit per-instance authPlatform supplies secondary's own user.
        final secExplicit = await FirebaseFunctions.instanceFor(
          app: secondaryApp,
          authPlatform: secondaryAuth,
        ).httpsCallable('itemsEchoV2').call<Map<String, dynamic>>(<String, Object?>{
          'tag': 'secondary-explicit-auth',
        });
        expect((secExplicit.data['auth'] as Map)['uid'], equals(secUid));

        // Global Auth fallback matches by FirebaseApp in both directions.
        FirebaseAuthPlatform.instance = defaultAuth;
        FirebaseFunctions.registerWith(bridgeClient: primaryBridge);
        final secGlobal = await FirebaseFunctions.instanceFor(app: secondaryApp)
            .httpsCallable('itemsEchoV2')
            .call<Map<String, dynamic>>(<String, Object?>{
          'tag': 'secondary-no-bleed-global',
        });
        expect((secGlobal.data['auth'] as Map)['present'], isFalse);

        FirebaseAuthPlatform.instance = secondaryAuth;
        final defFromSecGlobal = await FirebaseFunctions.instance
            .httpsCallable('itemsEchoV2')
            .call<Map<String, dynamic>>(<String, Object?>{
          'tag': 'default-no-bleed-from-secondary-global',
        });
        expect((defFromSecGlobal.data['auth'] as Map)['present'], isFalse);

        // Rotating [DEFAULT] options prevents stale defaultAuth from leaking into the new app.
        FirebaseAuthPlatform.instance = defaultAuth;
        await Firebase.initializeApp(
          options: _makeOptions(projectId: config.projectId, appId: _rotatedAppId),
        );
        final rotatedRes = await FirebaseFunctions.instance
            .httpsCallable('itemsEchoV2')
            .call<Map<String, dynamic>>(<String, Object?>{
          'tag': 'rotated-default-no-bleed',
        });
        expect((rotatedRes.data['auth'] as Map)['present'], isFalse);
        expect((rotatedRes.data['app'] as Map)['present'], isFalse);

        // ignore: avoid_print
        print('PYRIC_FLUTTER_FUNCTIONS_DELEGATE_WIRING_VERIFIED=1');
      },
    );

    test(
      'functions-flutter#use-functions-emulator: '
      'validates bounds, normalizes 10.0.2.2 and IPv6, switches hosts, and isolates instances',
      () async {
        final config = cfg;
        if (config == null) {
          expect(normalizeEmulatorOrigin('10.0.2.2', 5001), equals('http://127.0.0.1:5001'));
          expect(normalizeEmulatorOrigin('::1', 5001), equals('http://[::1]:5001'));
          return;
        }

        final app = await Firebase.initializeApp(
          options: _makeOptions(projectId: config.projectId, appId: _defaultAppId),
        );
        FirebaseFunctions.registerWith(gatewayOrigin: config.primaryUri.toString());

        final primaryPort = config.primaryUri.port;
        final secondaryPort = config.secondaryUri.port;

        final defFn = FirebaseFunctions.instanceFor(app: app);
        final euFn = FirebaseFunctions.instanceFor(app: app, region: 'europe-west1');

        for (final host in <String>[
          '127.0.0.1',
          '  10.0.2.2  ',
          'HTTP://10.0.2.2/',
          'localhost',
        ]) {
          defFn.useFunctionsEmulator(host, primaryPort);
          final res = await defFn
              .httpsCallable('itemsEchoV2')
              .call<Map<String, dynamic>>(<String, Object?>{'emuHost': host});
          expect(res.data['hostLabel'], equals('primary'), reason: host);
          final raw = res.data['rawRequest'] as Map<String, dynamic>;
          expect(raw['url'], equals('/'));
          expect(raw['host'], isNot(contains('10.0.2.2')));
        }

        // Invalid calls throw ArgumentError and keep the active emulator origin intact.
        defFn.useFunctionsEmulator('127.0.0.1', primaryPort);
        for (final (badHost, badPort) in <(String, int)>[
          ('', primaryPort),
          ('   ', primaryPort),
          ('[]', primaryPort),
          ('http://', primaryPort),
          ('http://[::1', primaryPort),
          ('127.0.0.1:$primaryPort', primaryPort),
          ('[::1', primaryPort),
          ('[127.0.0.1]', primaryPort),
          ('host with space', primaryPort),
          ('127.0.0.1/path', primaryPort),
          ('user@127.0.0.1', primaryPort),
          ('ws://127.0.0.1', primaryPort),
          ('127.0.0.1', 0),
          ('127.0.0.1', -5),
          ('127.0.0.1', 65536),
        ]) {
          expect(
            () => defFn.useFunctionsEmulator(badHost, badPort),
            throwsArgumentError,
            reason: '($badHost, $badPort)',
          );
        }
        final v1Res = await defFn
            .httpsCallable('itemsEchoV1')
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'emu-still-primary'});
        expect(v1Res.data['hostLabel'], equals('primary'));
        expect(v1Res.data['exportName'], equals('itemsEchoV1'));

        // Switch defFn to secondary host; sibling euFn stays on primary.
        defFn.useFunctionsEmulator('10.0.2.2', secondaryPort);
        final switched = await defFn
            .httpsCallable('itemsEchoV2')
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'emu-secondary'});
        expect(switched.data['hostLabel'], equals('secondary'));

        final euStillPrimary = await euFn
            .httpsCallable('regionalItemsV2')
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'eu-still-primary'});
        expect(euStillPrimary.data['hostLabel'], equals('primary'));

        // SSE streaming and customDomain override (both loopback and off-machine).
        final offMachineCustom = FirebaseFunctions.instanceFor(
          app: app,
          region: 'https://functions.example.com/api',
        )..useFunctionsEmulator('127.0.0.1', secondaryPort);
        final streamEvents = await offMachineCustom
            .httpsCallable('itemsStreamV2')
            .stream<String, Map<String, dynamic>>(<String, Object?>{
          'chunks': <String>['items/a', 'items/b'],
        }).toList();
        expect(streamEvents, hasLength(3));
        final terminal = (streamEvents.last as Result<String, Map<String, dynamic>>).result.data;
        expect(terminal['hostLabel'], equals('secondary'));
        expect(terminal['count'], equals(2));

        final loopbackCustom = FirebaseFunctions(
          app: app,
          region: '${config.hostingUri}/api',
        )..useFunctionsEmulator('127.0.0.1', secondaryPort);
        final overridden = await loopbackCustom
            .httpsCallable('itemsEchoV2')
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'emu-over-loopback-cd'});
        expect(overridden.data['hostLabel'], equals('secondary'));

        // IPv6 loopback routing with bare, bracketed, expanded, and http://-prefixed literals.
        final ipv6Uri = config.ipv6Uri;
        if (ipv6Uri != null) {
          final v6Fn = FirebaseFunctions(app: app, region: 'europe-west1');
          for (final v6Host in <String>[
            '::1',
            '[::1]',
            '0:0:0:0:0:0:0:1',
            'http://[::1]',
          ]) {
            v6Fn.useFunctionsEmulator(v6Host, ipv6Uri.port);
            final res = await v6Fn
                .httpsCallable('regionalItemsV2')
                .call<Map<String, dynamic>>(<String, Object?>{'v6Host': v6Host});
            expect(res.data['hostLabel'], equals('primary'), reason: v6Host);
            expect(res.data['exportName'], equals('regionalItemsV2'));
          }
        }

        await loopbackCustom.dispose();
        expect(
          () => loopbackCustom.useFunctionsEmulator('127.0.0.1', primaryPort),
          throwsA(
            isA<FirebaseFunctionsException>().having((e) => e.code, 'code', 'cancelled'),
          ),
        );

        // ignore: avoid_print
        print('PYRIC_FLUTTER_FUNCTIONS_EMULATOR_VERIFIED=1');
      },
    );
  });
}
