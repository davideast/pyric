import 'dart:io';

import 'package:firebase_core/firebase_core.dart' show Firebase;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_app_check.dart';
import 'package:pyric_firestore/pyric_crashlytics.dart';

import 'crashlytics_live_host_fixture.dart';

const String _primaryEnv = 'PYRIC_TEST_CRASHLYTICS_EMULATOR_URL';

void main() {
  HttpOverrides? previousHttpOverrides;
  late LiveCrashlyticsFirebasePlatform platform;

  setUp(() async {
    previousHttpOverrides = HttpOverrides.current;
    HttpOverrides.global = null;
    Firebase.delegatePackingProperty = null;
    platform = LiveCrashlyticsFirebasePlatform();
    FirebasePlatform.instance = platform;
    await Firebase.initializeApp();
  });

  tearDown(() async {
    await FirebaseCrashlytics.clearInstancesForTest();
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
    HttpOverrides.global = previousHttpOverrides;
  });

  group('Pyric Flutter Crashlytics instance scoping and collection live-host', () {
    test(
      'crashlytics-flutter#collection-enabled-toggle-and-nullable-reset: '
      'syncs true, false, null reset to FirebaseApp default, and pluginConstants',
      () async {
        final primaryUri = resolveOptionalCrashlyticsEnvUri(
          _primaryEnv,
          requiredInLive: true,
        );
        final bridge = await connectLiveCrashlyticsBridge(primaryUri);
        final colApp = await initNamedCrashlyticsApp('fl-ic-col', 'fliccol');
        final crash = FirebaseCrashlytics.instanceFor(
          app: colApp,
          bridgeClient: bridge,
        );

        void expectEnabled(bool expected) {
          expect(crash.isCrashlyticsCollectionEnabled, equals(expected));
          expect(
            crash.pluginConstants,
            equals(<dynamic, dynamic>{
              'isCrashlyticsCollectionEnabled': expected,
            }),
          );
        }

        expectEnabled(true);
        final snapshot = crash.pluginConstants;
        snapshot['isCrashlyticsCollectionEnabled'] = false;
        snapshot['extra'] = 'ignored';
        expectEnabled(true);

        // false -> defers to unsentReports and overrides app default true.
        await crash.setCrashlyticsCollectionEnabled(false);
        expectEnabled(false);
        expect((await crash.fetchAppState()).collectionEnabled, isFalse);
        await colApp.setAutomaticDataCollectionEnabled(false);
        await colApp.setAutomaticDataCollectionEnabled(true);
        expectEnabled(false);
        await crash.recordError(StateError('col-disabled-1'), StackTrace.current);

        // true -> routes to reports; existing unsent stays queued.
        await crash.setCrashlyticsCollectionEnabled(true);
        expectEnabled(true);
        expect((await crash.fetchAppState()).collectionEnabled, isTrue);
        await crash.recordError(StateError('col-enabled-1'), StackTrace.current);

        // false -> null when app default is true.
        await crash.setCrashlyticsCollectionEnabled(false);
        expectEnabled(false);
        await crash.setCrashlyticsCollectionEnabled(null);
        expectEnabled(true);
        expect((await crash.fetchAppState()).collectionEnabled, isTrue);
        await crash.recordError(StateError('col-null-true'), StackTrace.current);

        // App default false: null tracks false, true overrides it, null resets.
        await colApp.setAutomaticDataCollectionEnabled(false);
        expectEnabled(false);
        await crash.setCrashlyticsCollectionEnabled(true);
        expectEnabled(true);
        await crash.recordError(
          StateError('col-override-true'),
          StackTrace.current,
        );

        await crash.setCrashlyticsCollectionEnabled(null);
        expectEnabled(false);
        final afterNullFalse = await crash.fetchAppState();
        expect(afterNullFalse.collectionEnabled, equals(bridge != null));
        await crash.recordError(StateError('col-null-false'), StackTrace.current);

        // Flipping app default back to true routes to reports without re-calling.
        await colApp.setAutomaticDataCollectionEnabled(true);
        expectEnabled(true);
        await crash.recordError(
          StateError('col-app-restored'),
          StackTrace.current,
        );

        final state = await crash.fetchAppState();
        expect(
          state.reports.map((r) => r.message),
          equals(<String>[
            'Bad state: col-enabled-1',
            'Bad state: col-null-true',
            'Bad state: col-override-true',
            'Bad state: col-app-restored',
          ]),
        );
        expect(
          state.unsentReports.map((r) => r.message),
          equals(<String>[
            'Bad state: col-disabled-1',
            'Bad state: col-null-false',
          ]),
        );

        // Legacy platform throwing UnimplementedError falls back to true.
        platform.markAutoCollectionUnimplemented('fl-ic-col-legacy');
        final legacyApp = await initNamedCrashlyticsApp(
          'fl-ic-col-legacy',
          'fliccolleg',
        );
        final legacy = FirebaseCrashlytics.instanceFor(
          app: legacyApp,
          bridgeClient: bridge,
        );
        expect(legacy.isCrashlyticsCollectionEnabled, isTrue);
        await legacy.setCrashlyticsCollectionEnabled(false);
        expect(legacy.isCrashlyticsCollectionEnabled, isFalse);
        await legacy.setCrashlyticsCollectionEnabled(null);
        expect(legacy.isCrashlyticsCollectionEnabled, isTrue);

        if (bridge == null) {
          return;
        }

        // Concurrent FIFO toggle + recordError, plus broker-side gate on fresh peer.
        final fifoApp = await initNamedCrashlyticsApp(
          'fl-ic-col-fifo',
          'fliccolfifo',
        );
        final appCheck = PyricFirebaseAppCheckPlatform(
          appInstance: fifoApp,
          bridgeClient: bridge,
          isTokenAutoRefreshEnabled: false,
        );
        addTearDown(appCheck.dispose);
        await appCheck.activate(providerAndroid: const AndroidDebugProvider());
        final fifo = FirebaseCrashlytics.instanceFor(
          app: fifoApp,
          bridgeClient: bridge,
          appCheck: DelayedCallAppCheck(appCheck, delayCallIndex: 1),
        );
        await Future.wait<void>(<Future<void>>[
          fifo.setCrashlyticsCollectionEnabled(false),
          fifo.recordError(StateError('fifo-unsent'), StackTrace.current),
          fifo.setCrashlyticsCollectionEnabled(true),
          fifo.recordError(StateError('fifo-sent'), StackTrace.current),
          fifo.setCrashlyticsCollectionEnabled(false),
        ]);
        final freshPeer = FirebaseCrashlytics.instanceFor(
          app: fifoApp,
          bridgeClient: bridge,
        );
        await freshPeer.recordError(
          StateError('peer-broker-gated'),
          StackTrace.current,
        );
        final fifoState = await freshPeer.fetchAppState();
        expect(fifoState.collectionEnabled, isFalse);
        expect(
          fifoState.reports.map((r) => r.message),
          equals(<String>['Bad state: fifo-sent']),
        );
        expect(
          fifoState.unsentReports.map((r) => r.message),
          equals(<String>[
            'Bad state: fifo-unsent',
            'Bad state: peer-broker-gated',
          ]),
        );

        stdout.writeln('PYRIC_FLUTTER_CRASHLYTICS_COLLECTION_VERIFIED=1');
      },
    );

    test(
      'crashlytics-flutter#instance-scoping-and-multi-app-isolation: '
      'caches per app, omits appId on [DEFAULT], and isolates all 10 ops',
      () async {
        final primaryUri = resolveOptionalCrashlyticsEnvUri(
          _primaryEnv,
          requiredInLive: true,
        );
        final bridge = await connectLiveCrashlyticsBridge(primaryUri);
        if (bridge != null) {
          FirebaseCrashlytics.registerWith(bridgeClient: bridge);
        }

        final appA = await initNamedCrashlyticsApp('fl-ic-scope-a', 'scopea');
        final appB = await initNamedCrashlyticsApp('fl-ic-scope-b', 'scopeb');

        final def = FirebaseCrashlytics.instance;
        expect(identical(def, PyricCrashlytics.instance), isTrue);
        expect(identical(def, PyricFirebaseCrashlytics.instance), isTrue);
        expect(identical(def, FirebaseCrashlytics.instanceFor()), isTrue);
        expect(
          identical(def, FirebaseCrashlytics.instanceFor(app: Firebase.app())),
          isTrue,
        );
        expect(def.wireAppId, isNull);

        final crashA = FirebaseCrashlytics.instanceFor(app: appA);
        final crashB = FirebaseCrashlytics.instanceFor(app: appB);
        expect(
          identical(
            crashA,
            FirebaseCrashlytics.instanceFor(app: Firebase.app('fl-ic-scope-a')),
          ),
          isTrue,
        );
        expect(identical(def, crashA), isFalse);
        expect(identical(crashA, crashB), isFalse);
        expect(crashA.wireAppId, equals('fl-ic-scope-a'));
        expect(crashB.wireAppId, equals('fl-ic-scope-b'));

        final customClock = FirebaseCrashlytics.instanceFor(
          app: appA,
          clockMillis: () => 9001,
        );
        expect(identical(customClock, crashA), isFalse);
        expect(
          identical(FirebaseCrashlytics.instanceFor(app: appA), crashA),
          isTrue,
        );

        await def.setUserIdentifier('users/u-default');
        await def.setCustomKey('doc', 'docs/default');
        await def.log('default-log');
        await def.recordError(StateError('default-active'), StackTrace.current);
        await def.setCrashlyticsCollectionEnabled(false);
        await def.recordError(StateError('default-drop'), StackTrace.current);

        await crashA.setUserIdentifier('users/u-a');
        await crashA.setCustomKey('doc', 'docs/a');
        await customClock.log('a-log');
        await crashA.recordError(StateError('a-unflushed'), StackTrace.current);
        await crashA.setCrashlyticsCollectionEnabled(false);
        await crashA.recordError(StateError('a-queued'), StackTrace.current);

        await crashB.setUserIdentifier('users/u-b');
        await crashB.setCustomKey('doc', 'docs/b');
        await crashB.log('b-log');
        await crashB.setCrashlyticsCollectionEnabled(false);
        await crashB.recordError(StateError('b-queued'), StackTrace.current);
        await crashB.setCrashlyticsCollectionEnabled(true);

        expect(await def.checkForUnsentReports(), isTrue);
        await def.deleteUnsentReports();
        await def.recordError(
          StateError('default-fatal'),
          StackTrace.current,
          fatal: true,
        );
        await def.sendUnsentReports();
        await def.flush();
        await crashA.sendUnsentReports();

        final defState = await def.fetchAppState();
        final stateA = await crashA.fetchAppState();
        final stateB = await crashB.fetchAppState();

        expect(defState.userId, equals('users/u-default'));
        expect(
          defState.customKeys,
          equals(<String, Object>{'doc': 'docs/default'}),
        );
        expect(defState.didCrashOnPreviousExecution, isTrue);
        expect(defState.collectionEnabled, isFalse);
        expect(defState.reports, hasLength(2));
        expect(
          defState.reports.every((r) => r.appId == 'default' && r.flushed),
          isTrue,
        );
        expect(defState.unsentReports, isEmpty);

        expect(stateA.userId, equals('users/u-a'));
        expect(stateA.customKeys, equals(<String, Object>{'doc': 'docs/a'}));
        expect(stateA.didCrashOnPreviousExecution, isFalse);
        expect(stateA.collectionEnabled, isFalse);
        expect(stateA.reports, hasLength(2));
        expect(stateA.reports[0].flushed, isFalse);
        expect(stateA.reports[1].flushed, isTrue);
        expect(stateA.unsentReports, isEmpty);

        expect(stateB.userId, equals('users/u-b'));
        expect(stateB.customKeys, equals(<String, Object>{'doc': 'docs/b'}));
        expect(stateB.didCrashOnPreviousExecution, isFalse);
        expect(stateB.collectionEnabled, isTrue);
        expect(stateB.reports, isEmpty);
        expect(stateB.unsentReports, hasLength(1));

        if (bridge != null) {
          expect(stateA.logs.single.timestampMs, equals(9001));
          stdout.writeln('PYRIC_FLUTTER_CRASHLYTICS_SCOPING_VERIFIED=1');
        }
      },
    );

    test(
      'crashlytics-flutter#instance-scoping-and-multi-app-isolation: '
      'registerWith, rotated options, and clearInstancesForTest evict cleanly',
      () async {
        final primaryUri = resolveOptionalCrashlyticsEnvUri(
          _primaryEnv,
          requiredInLive: true,
        );
        final bridge1 = await connectLiveCrashlyticsBridge(primaryUri);
        final bridge2 = await connectLiveCrashlyticsBridge(primaryUri);

        platform.setInitialAutoCollection('fl-ic-rotate', true);
        final rotV1 = await initNamedCrashlyticsApp('fl-ic-rotate', 'rotv1');
        final crashV1 = FirebaseCrashlytics.instanceFor(app: rotV1);
        if (primaryUri != null) {
          await crashV1.useCrashlyticsEmulator(primaryUri.host, primaryUri.port);
        }
        final v1Owned = crashV1.bridgeClient;

        platform.setInitialAutoCollection('fl-ic-rotate', false);
        final rotV2 = await initNamedCrashlyticsApp('fl-ic-rotate', 'rotv2');
        final crashV2 = FirebaseCrashlytics.instanceFor(app: rotV2);
        expect(identical(crashV1, crashV2), isFalse);
        expect(crashV2.app?.options.appId, equals(rotV2.options.appId));
        expect(crashV2.isCrashlyticsCollectionEnabled, isFalse);
        await expectLater(
          crashV1.log('rotated-out-must-reject'),
          throwsA(isCrashlyticsFirebaseError('disposed')),
        );
        await pumpEventQueue();
        expect(v1Owned.isDisposed, isTrue);

        if (primaryUri == null || bridge1 == null || bridge2 == null) {
          await FirebaseCrashlytics.clearInstancesForTest();
          expect(crashV2.bridgeClient.isDisposed, isTrue);
          return;
        }

        final regApp = await initNamedCrashlyticsApp(
          'fl-ic-reg-appcheck',
          'flicregac',
        );
        final standaloneAppCheck = PyricFirebaseAppCheckPlatform(
          appInstance: regApp,
          bridgeClient: bridge1,
          isTokenAutoRefreshEnabled: false,
        );
        addTearDown(standaloneAppCheck.dispose);
        await standaloneAppCheck.activate(
          providerAndroid: const AndroidDebugProvider(),
        );

        final standalone = FirebaseCrashlytics.instanceFor(
          app: regApp,
          bridgeClient: bridge1,
        );
        FirebaseCrashlytics.registerWith(
          bridgeClient: bridge1,
          appCheck: standaloneAppCheck,
        );
        final withToken = FirebaseCrashlytics.instanceFor(app: regApp);
        await withToken.log('with-registered-appcheck');

        final ownedCached = FirebaseCrashlytics.instanceFor(app: rotV2);
        await ownedCached.useCrashlyticsEmulator(
          primaryUri.host,
          primaryUri.port,
        );
        final ownedCachedBridge = ownedCached.bridgeClient;

        // Re-registering clears appCheck, disposes evicted cached instances,
        // keeps bridge1 connected, and leaves standalone overrides alive.
        FirebaseCrashlytics.registerWith(bridgeClient: bridge2);
        await expectLater(
          withToken.log('evicted-must-reject'),
          throwsA(isCrashlyticsFirebaseError('disposed')),
        );
        await expectLater(
          ownedCached.log('evicted-owned-must-reject'),
          throwsA(isCrashlyticsFirebaseError('disposed')),
        );
        await pumpEventQueue();
        expect(ownedCachedBridge.isDisposed, isTrue);
        expect(bridge1.isDisposed, isFalse);
        expect(bridge1.isConnected, isTrue);

        final withoutToken = FirebaseCrashlytics.instanceFor(app: regApp);
        expect(identical(withoutToken.bridgeClient, bridge2), isTrue);
        await withoutToken.log('without-registered-appcheck');
        await standalone.log('standalone-still-alive');

        await FirebaseCrashlytics.clearInstancesForTest();
        expect(bridge1.isDisposed, isFalse);
        expect(bridge2.isDisposed, isFalse);
        await expectLater(
          standalone.log('cleared-must-reject'),
          throwsA(isCrashlyticsFirebaseError('disposed')),
        );

        // Broker state survives client-side clearInstancesForTest().
        final reconnected = FirebaseCrashlytics.instanceFor(
          app: regApp,
          bridgeClient: bridge2,
        );
        expect(
          (await reconnected.fetchAppState()).logs.map((e) => e.message),
          equals(<String>[
            'with-registered-appcheck',
            'without-registered-appcheck',
            'standalone-still-alive',
          ]),
        );
        stdout.writeln('PYRIC_FLUTTER_CRASHLYTICS_LIFECYCLE_VERIFIED=1');
      },
    );
  });
}
