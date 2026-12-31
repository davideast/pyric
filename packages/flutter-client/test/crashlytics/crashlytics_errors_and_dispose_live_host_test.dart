import 'dart:async';
import 'dart:io';

import 'package:firebase_core/firebase_core.dart' show Firebase;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter/foundation.dart'
    show DiagnosticsNode, ErrorDescription, FlutterErrorDetails;
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_app_check.dart';
import 'package:pyric_firestore/pyric_crashlytics.dart';

import 'crashlytics_live_host_fixture.dart';

const String _primaryEnv = 'PYRIC_TEST_CRASHLYTICS_SECURITY_URL';
const String _liveModeEnv = 'PYRIC_TEST_CRASHLYTICS_LIVE_MODE_URL';
const String _unhealthyEnv = 'PYRIC_TEST_CRASHLYTICS_UNHEALTHY_URL';

void main() {
  HttpOverrides? previousHttpOverrides;

  setUp(() async {
    previousHttpOverrides = HttpOverrides.current;
    HttpOverrides.global = null;
    Firebase.delegatePackingProperty = null;
    FirebasePlatform.instance = LiveCrashlyticsFirebasePlatform();
    await Firebase.initializeApp();
  });

  tearDown(() async {
    await FirebaseCrashlytics.clearInstancesForTest();
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
    HttpOverrides.global = previousHttpOverrides;
  });

  group('Pyric Flutter Crashlytics live-host error mapping and dispose', () {
    test(
      'crashlytics-flutter#bridge-error-firebase-exception-mapping: '
      'maps live-mode refusal, unhealthy persistence, budget, and inbound errors',
      () async {
        final primaryUri =
            resolveOptionalCrashlyticsEnvUri(_primaryEnv, requiredInLive: true);
        final liveModeUri =
            resolveOptionalCrashlyticsEnvUri(_liveModeEnv, requiredInLive: true);
        final unhealthyUri = resolveOptionalCrashlyticsEnvUri(
          _unhealthyEnv,
          requiredInLive: true,
        );
        if (primaryUri == null || liveModeUri == null || unhealthyUri == null) {
          final mapped = mapCrashlyticsBridgeException(
            const PyricBridgeException(
              code: 'PYRIC_LIVE_REFUSED',
              message: 'Refused live write: crashlytics.log',
            ),
            StackTrace.current,
          );
          expect(
            mapped,
            isConciseCrashlyticsError(
              'pyric-live-refused',
              message: equals('Refused live write: crashlytics.log'),
            ),
          );
          return;
        }

        final liveBridge = (await connectLiveCrashlyticsBridge(liveModeUri))!;
        final liveApp = await initNamedCrashlyticsApp('fl-sec-live-guard', 'liveg');
        final liveCrash = FirebaseCrashlytics.instanceFor(
          app: liveApp,
          bridgeClient: liveBridge,
        );

        final details = FlutterErrorDetails(
          exception: StateError('blocked-flutter'),
          stack: StackTrace.current,
          informationCollector: () => <DiagnosticsNode>[
            ErrorDescription('doc=docs/d-1'),
          ],
        );
        final mutatingCalls = <(String, Future<void> Function())>[
          (
            'crashlytics.setCollectionEnabled',
            () => liveCrash.setCrashlyticsCollectionEnabled(false),
          ),
          (
            'crashlytics.setUserId',
            () => liveCrash.setUserIdentifier('users/u-blocked'),
          ),
          (
            'crashlytics.setCustomKeys',
            () => liveCrash.setCustomKey('item', 'items/blocked'),
          ),
          (
            'crashlytics.setCustomKeys',
            () => liveCrash.setCustomKeysAndValues(<String, Object?>{'k': 1}),
          ),
          ('crashlytics.log', () => liveCrash.log('blocked-crumb')),
          (
            'crashlytics.recordError',
            () => liveCrash.recordError(
                  StateError('blocked'),
                  StackTrace.current,
                  fatal: true,
                ),
          ),
          ('crashlytics.recordError', () => liveCrash.recordFlutterError(details)),
          (
            'crashlytics.recordError',
            () => liveCrash.recordFlutterFatalError(details),
          ),
          ('crashlytics.sendUnsentReports', liveCrash.sendUnsentReports),
          ('crashlytics.deleteUnsentReports', liveCrash.deleteUnsentReports),
          ('crashlytics.flush', liveCrash.flush),
        ];
        for (final (method, invoke) in mutatingCalls) {
          Object? caught;
          StackTrace? caughtStack;
          try {
            await invoke();
          } catch (error, stackTrace) {
            caught = error;
            caughtStack = stackTrace;
          }
          expect(
            caught,
            isConciseCrashlyticsError(
              'pyric-live-refused',
              message: equals('Refused live write: $method'),
            ),
            reason: method,
          );
          expect(
            caught.toString(),
            equals(
              '[firebase_crashlytics/pyric-live-refused] '
              'Refused live write: $method',
            ),
          );
          expect(caughtStack.toString(), isNotEmpty);
        }

        expect(
          () => liveCrash.crash(),
          throwsA(isA<CrashlyticsSimulatedCrashError>()),
        );
        expect(await liveCrash.didCrashOnPreviousExecution(), isFalse);
        expect(liveCrash.isCrashlyticsCollectionEnabled, isTrue);
        expect(
          liveCrash.pluginConstants['isCrashlyticsCollectionEnabled'],
          isTrue,
        );
        expect(await liveCrash.checkForUnsentReports(), isFalse);
        final liveRaw = await liveCrash.getState();
        expect(liveRaw['userId'], isNull);
        final liveState = await liveCrash.fetchAppState();
        expect(liveState.collectionEnabled, isTrue);
        expect(liveState.userId, isNull);
        expect(liveState.customKeys, isEmpty);
        expect(liveState.logs, isEmpty);
        expect(liveState.reports, isEmpty);
        expect(liveState.unsentReports, isEmpty);
        expect(liveState.didCrashOnPreviousExecution, isFalse);

        // Live-mode refusal of appCheck.getToken does not block read-only ops.
        final liveAppCheck = PyricFirebaseAppCheckPlatform(
          appInstance: liveApp,
          bridgeClient: liveBridge,
          isTokenAutoRefreshEnabled: false,
        );
        addTearDown(liveAppCheck.dispose);
        await liveAppCheck.activate(providerAndroid: const AndroidDebugProvider());
        final liveWithAc = FirebaseCrashlytics.instanceFor(
          app: liveApp,
          bridgeClient: liveBridge,
          appCheck: liveAppCheck,
        );
        expect(await liveWithAc.checkForUnsentReports(), isFalse);
        expect((await liveWithAc.fetchAppState()).reports, isEmpty);

        // Unhealthy persistence refuses all 8 mutating ops while reads succeed.
        final unhealthyBridge =
            (await connectLiveCrashlyticsBridge(unhealthyUri))!;
        final unhealthyApp =
            await initNamedCrashlyticsApp('fl-sec-unhealthy', 'unhealthy');
        final unhealthyCrash = FirebaseCrashlytics.instanceFor(
          app: unhealthyApp,
          bridgeClient: unhealthyBridge,
        );
        for (final invoke in <Future<void> Function()>[
          () => unhealthyCrash.setCrashlyticsCollectionEnabled(false),
          () => unhealthyCrash.setUserIdentifier('users/u-1'),
          () => unhealthyCrash.setCustomKey('item', 'items/item-1'),
          () => unhealthyCrash.log('unhealthy-crumb'),
          () => unhealthyCrash.recordError(StateError('err'), StackTrace.current),
          unhealthyCrash.sendUnsentReports,
          unhealthyCrash.deleteUnsentReports,
          unhealthyCrash.flush,
        ]) {
          await expectLater(
            invoke(),
            throwsA(
              isConciseCrashlyticsError(
                'persistence-unhealthy',
                message: contains('unhealthy'),
              ),
            ),
          );
        }
        expect(unhealthyCrash.isCrashlyticsCollectionEnabled, isTrue);
        expect(await unhealthyCrash.checkForUnsentReports(), isFalse);
        expect((await unhealthyCrash.fetchAppState()).logs, isEmpty);

        // Real operation-budget rejection stays atomic and keeps FIFO alive.
        final primaryBridge = (await connectLiveCrashlyticsBridge(primaryUri))!;
        final budgetApp = await initNamedCrashlyticsApp('fl-sec-budget', 'budget');
        final budgetCrash = FirebaseCrashlytics.instanceFor(
          app: budgetApp,
          bridgeClient: primaryBridge,
        );
        await expectLater(
          budgetCrash.log('x' * 40000),
          throwsA(isConciseCrashlyticsError('resource-exhausted')),
        );
        await budgetCrash.log('after-budget');
        await budgetCrash.recordError(
          StateError('budget-check'),
          StackTrace.current,
        );
        final budgetState = await budgetCrash.fetchAppState();
        expect(
          budgetState.reports.single.breadcrumbs.map((b) => b.message),
          equals(<String>['after-budget']),
        );

        // Real HostedRuntime inbound validation mapped via public codec.
        final badWireOps = <(String, Map<String, dynamic>, String)>[
          (
            'crashlytics.setUserId',
            <String, dynamic>{'appId': 'fl-sec-err-raw', 'userId': 123},
            'userId',
          ),
          (
            'crashlytics.log',
            <String, dynamic>{
              'appId': 'fl-sec-err-raw',
              'message': 'ok',
              'appCheckToken': 123,
            },
            'appCheckToken',
          ),
          (
            'crashlytics.unknownOp',
            <String, dynamic>{'appId': 'fl-sec-err-raw'},
            'Unknown method',
          ),
        ];
        for (final (method, params, expectedFragment) in badWireOps) {
          Object? rawErr;
          StackTrace? rawStack;
          try {
            await primaryBridge.op(method, params);
          } catch (error, stackTrace) {
            rawErr = error;
            rawStack = stackTrace;
          }
          expect(rawErr, isA<PyricBridgeException>());
          expect(
            mapCrashlyticsBridgeException(rawErr!, rawStack),
            isConciseCrashlyticsError(
              'invalid-argument',
              message: contains(expectedFragment),
            ),
          );
        }

        stdout.writeln('PYRIC_FLUTTER_CRASHLYTICS_HOST_ERRORS_VERIFIED=1');
      },
    );

    test(
      'crashlytics-flutter#bridge-error-firebase-exception-mapping: '
      'strips prefixes, maps timeouts/disconnects, and keeps failed ops atomic',
      () async {
        final primaryUri =
            resolveOptionalCrashlyticsEnvUri(_primaryEnv, requiredInLive: true);
        if (primaryUri == null) {
          expect(
            mapCrashlyticsBridgeException(
              const PyricBridgeException(
                code: 'firebase_crashlytics/INVALID_ARGUMENT',
                message: 'offline check',
              ),
              StackTrace.current,
            ),
            isConciseCrashlyticsError('invalid-argument'),
          );
          return;
        }

        final bridge = (await connectLiveCrashlyticsBridge(primaryUri))!;
        Future<FirebaseCrashlytics> forApp(String name, String suffix) async {
          final app = await initNamedCrashlyticsApp(name, suffix);
          return FirebaseCrashlytics.instanceFor(app: app, bridgeClient: bridge);
        }

        // All 10 crashlytics.* ops strip crashlytics/ and stay concise.
        final allOps = await forApp('fl-sec-fault-prefix-lower', 'fpl');
        final expectedLower = isConciseCrashlyticsError(
          'live-refused',
          message: equals('Blocked by live-mode policy.'),
        );
        for (final invoke in <Future<Object?> Function()>[
          () => allOps.setCrashlyticsCollectionEnabled(false),
          () => allOps.setUserIdentifier('users/u-1'),
          () => allOps.setCustomKey('item', 'items/item-1'),
          () => allOps.log('blocked'),
          () => allOps.recordError(StateError('blocked'), StackTrace.current),
          allOps.checkForUnsentReports,
          allOps.sendUnsentReports,
          allOps.deleteUnsentReports,
          allOps.didCrashOnPreviousExecution,
          allOps.flush,
          allOps.getState,
          allOps.fetchAppState,
        ]) {
          await expectLater(invoke(), throwsA(expectedLower));
        }

        const prefixCases = <(String, String, String)>[
          ('fl-sec-fault-prefix-upper', 'fpu', 'permission-denied'),
          ('fl-sec-fault-prefix-plugin-snake', 'fps', 'invalid-argument'),
          ('fl-sec-fault-prefix-plugin-kebab', 'fpk', 'invalid-endpoint'),
          ('fl-sec-fault-prefix-spaced', 'fsp', 'quota-exceeded'),
          ('fl-sec-fault-trailing-slash', 'fts', 'unknown'),
          ('fl-sec-fault-plugin-trailing-slash', 'fpt', 'unknown'),
          ('fl-sec-fault-blank-code', 'fbc', 'unknown'),
          ('fl-sec-fault-foreign-prefix', 'ffp', 'app/app-deleted'),
          ('fl-sec-fault-malformed-res', 'fmr', 'unavailable'),
        ];
        for (final (appName, suffix, expectedCode) in prefixCases) {
          final crash = await forApp(appName, suffix);
          await expectLater(
            crash.log('probe-$suffix'),
            throwsA(isConciseCrashlyticsError(expectedCode)),
            reason: appName,
          );
        }

        final badCount = await forApp('fl-sec-fault-bad-count', 'fbd');
        expect(await badCount.checkForUnsentReports(), isFalse);

        // Failed mutations do not leak into local mirror or poison later ops.
        final onceCrash = await forApp('fl-sec-fault-once', 'fonce');
        await Future.wait<void>(<Future<void>>[
          expectLater(
            onceCrash.setCrashlyticsCollectionEnabled(false),
            throwsA(isConciseCrashlyticsError('unavailable')),
          ),
          expectLater(
            onceCrash.setUserIdentifier('users/u-drop'),
            throwsA(isConciseCrashlyticsError('unavailable')),
          ),
          expectLater(
            onceCrash.setCustomKey('dropKey', 'no'),
            throwsA(isConciseCrashlyticsError('unavailable')),
          ),
          expectLater(
            onceCrash.log('drop-crumb'),
            throwsA(isConciseCrashlyticsError('unavailable')),
          ),
          expectLater(
            onceCrash.recordError(StateError('drop-fatal'), null, fatal: true),
            throwsA(isConciseCrashlyticsError('unavailable')),
          ),
        ]);
        expect(onceCrash.isCrashlyticsCollectionEnabled, isTrue);
        await onceCrash.setUserIdentifier('users/u-keep');
        await onceCrash.setCustomKey('keepKey', 'yes');
        await onceCrash.log('keep-crumb');
        await onceCrash.recordError(StateError('keep-ok'), StackTrace.current);
        final onceState = await onceCrash.fetchAppState();
        expect(onceState.userId, equals('users/u-keep'));
        expect(onceState.customKeys, equals(<String, Object>{'keepKey': 'yes'}));
        expect(onceState.didCrashOnPreviousExecution, isFalse);
        expect(onceState.unsentReports, isEmpty);
        expect(
          onceState.reports.single.attributes,
          equals(<String, Object?>{'keepKey': 'yes'}),
        );
        expect(
          onceState.reports.single.breadcrumbs.map((b) => b.message),
          equals(<String>['keep-crumb']),
        );

        // Timeout -> deadline-exceeded; disconnected client -> unavailable.
        final timeoutClient = PyricBridgeClient(
          uri: primaryUri,
          headers: PyricBridgeClient.defaultHeadersForUri(primaryUri),
          defaultOpTimeout: const Duration(milliseconds: 40),
        );
        addTearDown(timeoutClient.disconnect);
        await timeoutClient.connect();
        final timeoutApp =
            await initNamedCrashlyticsApp('fl-sec-fault-delay-timeout', 'fto');
        final timeoutCrash = FirebaseCrashlytics.instanceFor(
          app: timeoutApp,
          bridgeClient: timeoutClient,
        );
        await expectLater(
          timeoutCrash.log('slow-op'),
          throwsA(isConciseCrashlyticsError('deadline-exceeded')),
        );
        await timeoutClient.disconnect();
        await expectLater(
          timeoutCrash.log('after-disconnect'),
          throwsA(isConciseCrashlyticsError('unavailable')),
        );

        final closedPort = await allocateClosedLoopbackPort();
        final unreachableApp =
            await initNamedCrashlyticsApp('fl-sec-err-unreachable', 'unr');
        final unreachable = FirebaseCrashlytics.instanceFor(app: unreachableApp);
        await expectLater(
          unreachable.useCrashlyticsEmulator('127.0.0.1', closedPort),
          throwsA(isConciseCrashlyticsError('unavailable')),
        );
        await expectLater(
          unreachable.log('after-unreachable'),
          throwsA(isConciseCrashlyticsError('unavailable')),
        );

        stdout.writeln('PYRIC_FLUTTER_CRASHLYTICS_WIRE_ERRORS_VERIFIED=1');
      },
    );

    test(
      'crashlytics-flutter#bridge-error-firebase-exception-mapping: '
      'dispose() drains queued ops, clears local state, and guards every method',
      () async {
        final primaryUri =
            resolveOptionalCrashlyticsEnvUri(_primaryEnv, requiredInLive: true);
        if (primaryUri == null) {
          final app = await initNamedCrashlyticsApp('fl-sec-disp-off', 'doff');
          final crash = FirebaseCrashlytics.instanceFor(app: app);
          await crash.setCrashlyticsCollectionEnabled(false);
          expect(crash.isCrashlyticsCollectionEnabled, isFalse);
          expect(crash.isDisposed, isFalse);
          final d1 = crash.dispose();
          final d2 = crash.dispose();
          expect(crash.isDisposed, isTrue);
          expect(identical(d1, d2), isTrue);
          await d1;
          expect(crash.isCrashlyticsCollectionEnabled, isTrue);
          expect(crash.bridgeClient.isDisposed, isTrue);
          await expectAllDisposedCrashlyticsEntryPointsRejected(crash, '127.0.0.1', 4400);
          return;
        }

        // Owned bridge drains delayed queued ops before clearing and closing.
        final drainApp =
            await initNamedCrashlyticsApp('fl-sec-fault-delay-ok', 'dok');
        final drainCrash = FirebaseCrashlytics.instanceFor(app: drainApp);
        await drainCrash.useCrashlyticsEmulator(primaryUri.host, primaryUri.port);
        final ownedBridge = drainCrash.bridgeClient;
        await drainCrash.setCrashlyticsCollectionEnabled(false);
        await drainCrash.setCustomKey('scope', 'items/item-1');
        await drainCrash.setUserIdentifier('users/u-drain');

        final fLog = drainCrash.log('drain-crumb');
        final fRec = drainCrash.recordError(
          StateError('drain-deferred'),
          StackTrace.current,
        );
        expect(drainCrash.isDisposed, isFalse);
        final d1 = drainCrash.dispose();
        final d2 = drainCrash.dispose();
        expect(drainCrash.isDisposed, isTrue);
        var drained = false;
        unawaited(d1.then((_) => drained = true));
        expect(identical(d1, d2), isTrue);
        expect(ownedBridge.isDisposed, isFalse);
        expect(drainCrash.isCrashlyticsCollectionEnabled, isFalse);

        final replacement = FirebaseCrashlytics.instanceFor(app: drainApp);
        expect(identical(replacement, drainCrash), isFalse);
        await expectLater(
          drainCrash.log('post-dispose-must-not-send'),
          throwsA(isConciseCrashlyticsError('disposed')),
        );
        expect(drained, isFalse);

        await Future.wait<void>(<Future<void>>[fLog, fRec, d1, d2]);
        expect(ownedBridge.isDisposed, isTrue);
        expect(ownedBridge.isConnected, isFalse);
        expect(drainCrash.isCrashlyticsCollectionEnabled, isTrue);
        expect(
          drainCrash.pluginConstants['isCrashlyticsCollectionEnabled'],
          isTrue,
        );

        await replacement.useCrashlyticsEmulator(primaryUri.host, primaryUri.port);
        await replacement.recordError(
          StateError('fresh-after-dispose'),
          StackTrace.current,
        );
        final drainState = await replacement.fetchAppState();
        expect(drainState.userId, equals('users/u-drain'));
        expect(drainState.unsentReports, hasLength(2));
        expect(
          drainState.unsentReports[0].attributes,
          equals(<String, Object?>{'scope': 'items/item-1'}),
        );
        expect(
          drainState.unsentReports[0].breadcrumbs.map((b) => b.message),
          equals(<String>['drain-crumb']),
        );
        expect(drainState.unsentReports[1].attributes, isEmpty);
        expect(drainState.unsentReports[1].breadcrumbs, isEmpty);

        // Owned bridge draining a failing op still resolves dispose() and closes.
        final errApp =
            await initNamedCrashlyticsApp('fl-sec-fault-delay-err', 'derr');
        final errCrash = FirebaseCrashlytics.instanceFor(app: errApp);
        await errCrash.useCrashlyticsEmulator(primaryUri.host, primaryUri.port);
        final errOwned = errCrash.bridgeClient;
        final fFail = errCrash.log('drain-fail');
        final errDispose = errCrash.dispose();
        await Future.wait<void>(<Future<void>>[
          expectLater(fFail, throwsA(isConciseCrashlyticsError('unavailable'))),
          errDispose,
        ]);
        expect(errOwned.isDisposed, isTrue);

        // Shared bridge stays open; standalone dispose does not evict cached.
        final sharedBridge = (await connectLiveCrashlyticsBridge(primaryUri))!;
        FirebaseCrashlytics.registerWith(bridgeClient: sharedBridge);
        final sharedApp =
            await initNamedCrashlyticsApp('fl-sec-disp-shared', 'dsh');
        final cached = FirebaseCrashlytics.instanceFor(app: sharedApp);
        final standalone = FirebaseCrashlytics.instanceFor(
          app: sharedApp,
          bridgeClient: sharedBridge,
        );
        await standalone.dispose();
        expect(
          identical(FirebaseCrashlytics.instanceFor(app: sharedApp), cached),
          isTrue,
        );
        expect(sharedBridge.isConnected, isTrue);

        await sharedApp.setAutomaticDataCollectionEnabled(false);
        await cached.setCrashlyticsCollectionEnabled(true);
        expect(cached.isCrashlyticsCollectionEnabled, isTrue);
        await cached.dispose();
        expect(cached.isCrashlyticsCollectionEnabled, isFalse);
        expect(sharedBridge.isDisposed, isFalse);
        expect(sharedBridge.isConnected, isTrue);

        await expectAllDisposedCrashlyticsEntryPointsRejected(
          cached,
          primaryUri.host,
          primaryUri.port,
        );

        stdout.writeln('PYRIC_FLUTTER_CRASHLYTICS_DISPOSE_VERIFIED=1');
      },
    );
  });
}
