import 'dart:io';

import 'package:firebase_core/firebase_core.dart' show Firebase, FirebaseApp;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_app_check.dart';
import 'package:pyric_firestore/pyric_auth.dart';
import 'package:pyric_firestore/pyric_functions.dart';

import '../functions/functions_live_host_helpers.dart';

const String _appId = '1:424242424242:android:flfnrturl';

void main() {
  HttpOverrides? previousHttpOverrides;
  late FirebaseAuthPlatform originalAuthPlatform;
  late FirebaseAppCheckPlatform originalAppCheckPlatform;
  RoutingLiveHostConfig? cfg;
  FirebaseApp? app;
  PyricBridgeClient? bridge;
  PyricFirebaseAuthPlatform? auth;
  PyricFirebaseAppCheckPlatform? appCheck;
  String? signedInUid;

  setUpAll(() async {
    previousHttpOverrides = HttpOverrides.current;
    HttpOverrides.global = null;
    originalAuthPlatform = FirebaseAuthPlatform.instance;
    originalAppCheckPlatform = FirebaseAppCheckPlatform.instance;
    await FirebaseFunctions.clearInstancesForTest();
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();

    cfg = resolveRoutingLiveHostConfig();
    final config = cfg;
    if (config == null) {
      return;
    }

    Firebase.delegatePackingProperty = null;
    FirebasePlatform.instance = StrictFunctionsFirebasePlatform();
    app = await Firebase.initializeApp(
      options: FirebaseOptions(
        apiKey: 'demo-fake-api-key-0000',
        appId: _appId,
        messagingSenderId: '424242424242',
        projectId: config.projectId,
      ),
    );
    bridge = PyricBridgeClient(
      uri: config.primaryBridgeUri,
      headers: PyricBridgeClient.defaultHeadersForUri(config.primaryBridgeUri),
    );
    await bridge!.connect();

    auth = PyricFirebaseAuthPlatform(appInstance: app, bridgeClient: bridge);
    final cred = await auth!.createUserWithEmailAndPassword(
      'user-routing-url@example.test',
      'demo-password-123456',
    );
    signedInUid = cred.user!.uid;

    appCheck = PyricFirebaseAppCheckPlatform.registerWith(
      bridgeClient: bridge,
      isTokenAutoRefreshEnabled: false,
    ).delegateFor(app: app!) as PyricFirebaseAppCheckPlatform;
    await appCheck!.activate(providerAndroid: const AndroidDebugProvider());

    FirebaseFunctions.registerWith(
      bridgeClient: bridge,
      authPlatform: auth,
      appCheckPlatform: appCheck,
      gatewayOrigin: config.primaryUri.toString(),
    );
  });

  tearDownAll(() async {
    await FirebaseFunctions.clearInstancesForTest();
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
    await auth?.dispose();
    await bridge?.disconnect();
    FirebaseAuthPlatform.instance = originalAuthPlatform;
    FirebaseAppCheckPlatform.instance = originalAppCheckPlatform;
    HttpOverrides.global = previousHttpOverrides;
  });

  group('Pyric Flutter Functions Cloud Run and customDomain live-host conformance', () {
    test(
      'functions-flutter#cloud-run-and-custom-domain-routing: '
      'rewrites legacy *.a.run.app and regional *.run.app URLs onto the live gateway',
      () async {
        final config = cfg;
        if (config == null) {
          final target = resolveUrlCallableTarget(
            rawUrl: 'https://itemsechov2-abc123-uc.a.run.app',
            projectId: 'demo-offline',
            emulatorOrigin: null,
            gatewayOrigin: 'http://127.0.0.1:4510',
          );
          expect(
            target.uri.toString(),
            equals(
              'http://127.0.0.1:4510/demo-offline/us-central1/itemsechov2?__pyric_run_service=1',
            ),
          );
          return;
        }

        final fn = FirebaseFunctions.instanceFor(app: app);
        final euFn = FirebaseFunctions.instanceFor(app: app, region: 'europe-west1');

        // Legacy *.a.run.app routes with the instance region and strips ?__pyric_run_service=1.
        final legacyCases = <(String, String)>[
          ('https://itemsechov2-abc123xyz-uc.a.run.app', 'itemsEchoV2'),
          ('https://ItemsEchoV2-AbC123-UC.a.run.app/', 'itemsEchoV2'),
          ('https://items-underscore-v2-abc123-uc.a.run.app', 'items_underscore_v2'),
          ('https://items-echo-abc123-uc.a.run.app', 'items-echo'),
        ];
        for (final (url, expectedExport) in legacyCases) {
          final res = await fn
              .httpsCallableFromUrl(url)
              .call<Map<String, dynamic>>(<String, Object?>{'id': 'items/item-1'});
          expect(res.data['hostLabel'], equals('primary'), reason: url);
          expect(res.data['exportName'], equals(expectedExport), reason: url);
          expect((res.data['rawRequest'] as Map)['url'], equals('/'), reason: url);
        }

        // Legacy *.a.run.app on europe-west1 instance reaches regionalItemsV2; us-central1 gets 404.
        final legacyEu = await euFn
            .httpsCallableFromUri(
              Uri.parse('https://regionalitemsv2-abc123-ew.a.run.app'),
            )
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'legacy-eu'});
        expect(legacyEu.data['exportName'], equals('regionalItemsV2'));
        await expectFunctionsExceptionCode(
          () => fn
              .httpsCallableFromUrl('https://regionalitemsv2-abc123-ew.a.run.app')
              .call<Object?>(null),
          'not-found',
        );

        // Regional *.run.app uses the URL's region even from a us-central1 instance.
        final regEu = await fn
            .httpsCallableFromUrl('https://regionalitemsv2-123456789.europe-west1.run.app')
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'regional-eu'});
        expect(regEu.data['exportName'], equals('regionalItemsV2'));
        final regAsia = await fn
            .httpsCallableFromUrl('https://multiregionitemsv2-987654.asia-northeast1.run.app/')
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'regional-asia'});
        expect(regAsia.data['exportName'], equals('multiRegionItemsV2'));

        // Wrong region and non-callable onRequest slug return not-found.
        await expectFunctionsExceptionCode(
          () => fn
              .httpsCallableFromUrl('https://itemsechov2-123456.europe-west1.run.app')
              .call<Object?>(null),
          'not-found',
        );
        await expectFunctionsExceptionCode(
          () => fn
              .httpsCallableFromUrl('https://itemsrawhttp-123456.us-central1.run.app')
              .call<Object?>(null),
          'not-found',
        );

        // Ambiguous lowercased slug routes to echoItem and triggers one gateway warning.
        for (var i = 0; i < 2; i += 1) {
          final amb = await fn
              .httpsCallableFromUrl('https://echoitem-abc123-uc.a.run.app')
              .call<Map<String, dynamic>>(<String, Object?>{'seq': i});
          expect(amb.data['exportName'], equals('echoItem'));
        }

        // Auth + App Check + limited-use (intentional mint #2) and SSE stream over run.app.
        final enforced = await fn
            .httpsCallableFromUrl('https://itemsenforcedv2-123456.us-central1.run.app')
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'run-enforced'});
        expect((enforced.data['auth'] as Map)['uid'], equals(signedInUid));
        expect((enforced.data['app'] as Map)['appId'], equals(_appId));

        final consumed = await fn
            .httpsCallableFromUrl(
              'https://itemsconsumev2-abc123-uc.a.run.app',
              options: const HttpsCallableOptions(limitedUseAppCheckToken: true),
            )
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'run-consume'});
        expect((consumed.data['app'] as Map)['alreadyConsumed'], isFalse);

        final streamEvents = await fn
            .httpsCallableFromUrl('https://itemsstreamv2-abc123-uc.a.run.app')
            .stream<String, Map<String, dynamic>>(<String, Object?>{
          'chunks': <String>['docs/1', 'docs/2'],
        }).toList();
        expect(streamEvents, hasLength(3));
        final streamDone =
            (streamEvents.last as Result<String, Map<String, dynamic>>).result.data;
        expect(streamDone['rawUrl'], equals('/'));
        expect(streamDone['count'], equals(2));

        // 10.0.2.2 gatewayOrigin and emulator override to secondary host.
        final aliasGwFn = FirebaseFunctions(
          app: app,
          gatewayOrigin: 'http://10.0.2.2:${config.primaryUri.port}//',
        );
        final aliasRes = await aliasGwFn
            .httpsCallableFromUrl('https://itemsechov2-123456.us-central1.run.app')
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'run-alias-gw'});
        expect(aliasRes.data['hostLabel'], equals('primary'));
        await aliasGwFn.dispose();

        final emuRunFn = FirebaseFunctions(
          app: app,
          authTokenProvider: () async => null,
          appCheckTokenProvider: ({required bool limitedUse}) async => null,
        )..useFunctionsEmulator('127.0.0.1', config.secondaryUri.port);
        final emuRunRes = await emuRunFn
            .httpsCallableFromUrl('https://itemsechov2-abc123-uc.a.run.app')
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'run-emu-secondary'});
        expect(emuRunRes.data['hostLabel'], equals('secondary'));
        await emuRunFn.dispose();

        // Invalid/non-HTTPS/non-root/malformed run.app URLs fail before limited-use mint or I/O.
        for (final refused in <String>[
          'http://nevercalledsentinel-abc123-uc.a.run.app',
          'http://nevercalledsentinel-123456.us-central1.run.app',
          'https://nevercalledsentinel-abc123-uc.a.run.app/extra',
          'https://nevercalledsentinel-123456.us-central1.run.app/extra',
          'https://nevercalledsentinel-123456.us-central1.run.app//',
          'https://nevercalledsentinel-123.a.run.app',
          'https://nevercalledsentinel-123.notaregion.run.app',
          'https://nevercalledsentinel-123.us-central1.run.app.example.com',
        ]) {
          await expectFunctionsExceptionCode(
            () => fn
                .httpsCallableFromUrl(
                  refused,
                  options: const HttpsCallableOptions(limitedUseAppCheckToken: true),
                )
                .call<Object?>(null),
            'unavailable',
          );
        }

        // ignore: avoid_print
        print('PYRIC_FLUTTER_FUNCTIONS_CLOUD_RUN_VERIFIED=1');
      },
    );

    test(
      'functions-flutter#cloud-run-and-custom-domain-routing: '
      'routes loopback customDomain Hosting rewrites and blocks off-machine and bad targets',
      () async {
        final config = cfg;
        if (config == null) {
          final target = resolveNamedCallableTarget(
            name: 'itemsEcho',
            projectId: 'demo-offline',
            region: 'us-central1',
            customDomain: 'http://10.0.2.2:5050/api',
            emulatorOrigin: null,
            gatewayOrigin: 'http://10.0.2.2:5050',
          );
          expect(target.uri.toString(), equals('http://127.0.0.1:5050/api/itemsEcho'));
          return;
        }

        final hostingPort = config.hostingUri.port;

        // Root-level rewrite on primary and multi-segment + regex on separate Hosting port.
        final rootPrimary = FirebaseFunctions.instanceFor(
          app: app,
          region: config.primaryUri.toString(),
        );
        final rootRes = await rootPrimary
            .httpsCallable('itemsEchoAlias')
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'cd-root'});
        expect(rootRes.data['exportName'], equals('itemsEchoV2'));
        expect(
          (rootRes.data['rawRequest'] as Map)['xOriginalUrl'],
          equals('/itemsEchoAlias'),
        );

        final hostingRoot = FirebaseFunctions.instanceFor(
          app: app,
          region: config.hostingUri.toString(),
        );
        final multiSeg = await hostingRoot
            .httpsCallable('api/itemsEcho')
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'cd-multiseg'});
        expect(multiSeg.data['exportName'], equals('itemsEchoV2'));
        final rxRes = await hostingRoot
            .httpsCallable('rx/items')
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'cd-regex'});
        expect(rxRes.data['exportName'], equals('itemsEchoV2'));
        expect((rxRes.data['rawRequest'] as Map)['xOriginalUrl'], equals('/rx/items'));

        // Path-prefixed customDomain strips whitespace, userInfo, trailing slashes, query, fragment.
        final hostingApi = FirebaseFunctions.instanceFor(
          app: app,
          region: '  HTTP://user:pass@127.0.0.1:$hostingPort/api///?drop=1#frag  ',
        );
        expect(hostingApi.customDomain, equals('http://127.0.0.1:$hostingPort/api'));
        for (final (name, expectedExport) in <(String, String)>[
          ('itemsEcho', 'itemsEchoV2'),
          ('euItems', 'regionalItemsV2'),
          ('euLegacy', 'regionalItemsV2'),
          ('multiAsia', 'multiRegionItemsV2'),
        ]) {
          final res = await hostingApi
              .httpsCallable(name)
              .call<Map<String, dynamic>>(<String, Object?>{'doc': 'docs/doc-1'});
          expect(res.data['exportName'], equals(expectedExport), reason: name);
          final raw = res.data['rawRequest'] as Map<String, dynamic>;
          expect(raw['xOriginalUrl'], equals('/api/$name'));
          expect(raw['xForwardedHost'], equals('127.0.0.1:$hostingPort'));
        }

        // HttpsError, Auth + App Check, and SSE streaming through Hosting rewrites.
        final err = await expectFunctionsExceptionCode(
          () => hostingApi.httpsCallable('itemsEcho').call<Object?>(<String, Object?>{
            'mode': 'throw',
            'code': 'failed-precondition',
            'message': 'item locked',
            'details': <String, Object?>{'id': 'items/item-1'},
          }),
          'failed-precondition',
        );
        expect(err.details, equals(<String, Object?>{'id': 'items/item-1'}));

        final enforced = await hostingApi
            .httpsCallable('itemsEnforced')
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'cd-enforced'});
        expect((enforced.data['auth'] as Map)['uid'], equals(signedInUid));
        expect((enforced.data['app'] as Map)['appId'], equals(_appId));

        final streamEvents = await hostingApi
            .httpsCallable('itemsStream')
            .stream<String, Map<String, dynamic>>(<String, Object?>{
          'chunks': <String>['items/1', 'items/2'],
        }).toList();
        expect(streamEvents, hasLength(3));
        final streamDone =
            (streamEvents.last as Result<String, Map<String, dynamic>>).result.data;
        expect(streamDone['xOriginalUrl'], equals('/api/itemsStream'));

        // Refused, ambiguous, static-shadowed, first-match-wins, and missing rewrites -> not-found.
        for (final missing in <String>[
          'euWrongRegion',
          'multiAmbiguous',
          'multiAmbiguous',
          'staticShadow',
          'shadowed',
          'missingFn',
        ]) {
          await expectFunctionsExceptionCode(
            () => hostingApi.httpsCallable(missing).call<Object?>(null),
            'not-found',
          );
        }

        // 10.0.2.2 customDomain rewrites to 127.0.0.1 even when matching gatewayOrigin.
        for (final gw in <String>[
          'http://127.0.0.1:${config.primaryUri.port}',
          'http://10.0.2.2:$hostingPort',
        ]) {
          final aliasCd = FirebaseFunctions(
            app: app,
            region: 'http://10.0.2.2:$hostingPort/api',
            gatewayOrigin: gw,
          );
          final res = await aliasCd
              .httpsCallable('itemsEcho')
              .call<Map<String, dynamic>>(<String, Object?>{'gw': gw});
          expect(res.data['exportName'], equals('itemsEchoV2'));
          expect(
            (res.data['rawRequest'] as Map)['xForwardedHost'],
            equals('127.0.0.1:$hostingPort'),
          );
          await aliasCd.dispose();
        }

        // localhost and IPv6 (compressed and expanded) loopback customDomain rewrites.
        final localhostCd = FirebaseFunctions.instanceFor(
          app: app,
          region: 'http://localhost:$hostingPort/api',
        );
        final localRes = await localhostCd
            .httpsCallable('itemsEcho')
            .call<Map<String, dynamic>>(<String, Object?>{'tag': 'cd-localhost'});
        expect(localRes.data['exportName'], equals('itemsEchoV2'));

        final ipv6Uri = config.ipv6Uri;
        if (ipv6Uri != null) {
          for (final v6Domain in <String>[
            'http://[::1]:${ipv6Uri.port}/api',
            'http://[0:0:0:0:0:0:0:1]:${ipv6Uri.port}/api',
          ]) {
            final v6Cd = FirebaseFunctions.instanceFor(app: app, region: v6Domain);
            final res = await v6Cd
                .httpsCallable('itemsEcho')
                .call<Map<String, dynamic>>(<String, Object?>{'v6Domain': v6Domain});
            expect(res.data['exportName'], equals('itemsEchoV2'), reason: v6Domain);
          }
        }

        // Off-machine customDomain and region traversal fail before limited-use mint or I/O.
        for (final offMachine in <String>[
          'https://functions.example.com/api',
          'http://127.0.0.1:$hostingPort@functions.example.com/api',
          'http://localhost.example.com:$hostingPort/api',
        ]) {
          final badCd = FirebaseFunctions(app: app, region: offMachine);
          await expectFunctionsExceptionCode(
            () => badCd
                .httpsCallable(
                  'neverCalledSentinel',
                  options: const HttpsCallableOptions(limitedUseAppCheckToken: true),
                )
                .call<Object?>(null),
            'unavailable',
          );
          await badCd.dispose();
        }

        final traversalFn = FirebaseFunctions(app: app, region: '../../__pyric');
        await expectLater(
          () => traversalFn
              .httpsCallable(
                'health',
                options: const HttpsCallableOptions(limitedUseAppCheckToken: true),
              )
              .call<Object?>(null),
          throwsArgumentError,
        );
        await traversalFn.dispose();

        // ignore: avoid_print
        print('PYRIC_FLUTTER_FUNCTIONS_CUSTOM_DOMAIN_VERIFIED=1');
      },
    );
  });
}
