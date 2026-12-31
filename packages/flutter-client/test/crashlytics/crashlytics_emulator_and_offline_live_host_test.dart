import 'dart:io';

import 'package:firebase_core/firebase_core.dart' show Firebase;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_app_check.dart';
import 'package:pyric_firestore/pyric_crashlytics.dart';

import 'crashlytics_live_host_fixture.dart';

const String _primaryEnv = 'PYRIC_TEST_CRASHLYTICS_EMULATOR_URL';
const String _secondaryEnv = 'PYRIC_TEST_CRASHLYTICS_SECONDARY_URL';
const String _ipv6Env = 'PYRIC_TEST_CRASHLYTICS_EMULATOR_IPV6_URL';

Future<int> _allocateClosedLoopbackPort() async {
  final server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
  final port = server.port;
  await server.close();
  return port;
}

Future<void> _expectAllInvalidEndpointsRejected(
  FirebaseCrashlytics crash,
  int validPort,
) async {
  final before = crash.bridgeClient;
  await HttpOverrides.runWithHttpOverrides(() async {
    for (final (host, port) in invalidCrashlyticsEndpoints(validPort)) {
      await expectLater(
        crash.useCrashlyticsEmulator(host, port),
        throwsA(isCrashlyticsFirebaseError('invalid-argument')),
        reason: 'useCrashlyticsEmulator($host, $port)',
      );
      await expectLater(
        crash.useEmulator(host, port),
        throwsA(isCrashlyticsFirebaseError('invalid-argument')),
        reason: 'useEmulator($host, $port)',
      );
      expect(identical(crash.bridgeClient, before), isTrue);
      expect(before.isDisposed, isFalse);
    }
  }, RejectingHttpOverrides());
}

Future<void> _runFullOfflineWorkflow(
  FirebaseApp app,
  FirebaseCrashlytics crash,
) async {
  await HttpOverrides.runWithHttpOverrides(() async {
    expect(crash.bridgeClient.isConnected, isFalse);
    expect(crash.isCrashlyticsCollectionEnabled, isTrue);
    expect(
      crash.pluginConstants,
      equals(<dynamic, dynamic>{'isCrashlyticsCollectionEnabled': true}),
    );
    expect(await crash.didCrashOnPreviousExecution(), isFalse);

    await crash.setUserIdentifier('users/u-offline');
    await crash.setCustomKey('scope', 'items/item-1');
    await crash.setCustomKeysAndValues(<String, Object?>{
      'temp': 'drop',
      'count': 2,
    });
    await crash.setCustomKeysAndValues(<String, Object?>{'temp': null});
    await crash.log('offline-crumb-1');
    await crash.recordError(StateError('offline-active'), StackTrace.current);
    expect(await crash.checkForUnsentReports(), isFalse);

    await crash.setCrashlyticsCollectionEnabled(false);
    expect(crash.isCrashlyticsCollectionEnabled, isFalse);
    expect(crash.pluginConstants['isCrashlyticsCollectionEnabled'], isFalse);
    await crash.recordError(StateError('offline-discard'), StackTrace.current);
    expect(await crash.checkForUnsentReports(), isTrue);
    await crash.deleteUnsentReports();
    expect(await crash.checkForUnsentReports(), isFalse);

    await crash.recordError(
      StateError('offline-deferred-fatal'),
      StackTrace.current,
      fatal: true,
    );
    expect(await crash.didCrashOnPreviousExecution(), isTrue);
    expect(await crash.checkForUnsentReports(), isTrue);
    await crash.flush();
    final beforeSend = await crash.fetchAppState();
    expect(beforeSend.collectionEnabled, isFalse);
    expect(beforeSend.reports.single.flushed, isTrue);
    expect(beforeSend.unsentReports.single.flushed, isFalse);

    await crash.sendUnsentReports();
    expect(await crash.checkForUnsentReports(), isFalse);

    await app.setAutomaticDataCollectionEnabled(false);
    await crash.setCrashlyticsCollectionEnabled(null);
    expect(crash.isCrashlyticsCollectionEnabled, isFalse);
    expect((await crash.fetchAppState()).collectionEnabled, isFalse);

    await app.setAutomaticDataCollectionEnabled(true);
    expect(crash.isCrashlyticsCollectionEnabled, isTrue);
    final finalState = await crash.fetchAppState();
    expect(finalState.collectionEnabled, isTrue);
    expect(finalState.userId, equals('users/u-offline'));
    expect(
      finalState.customKeys,
      equals(<String, Object>{'scope': 'items/item-1', 'count': 2}),
    );
    expect(finalState.logs.map((e) => e.message), equals(['offline-crumb-1']));
    expect(finalState.reports, hasLength(2));
    expect(finalState.reports[1].fatal, isTrue);
    expect(finalState.reports[1].flushed, isTrue);
    expect(finalState.reports[1].appId, equals(app.name));
    expect(finalState.unsentReports, isEmpty);
    expect(crash.bridgeClient.isConnected, isFalse);
  }, RejectingHttpOverrides());
}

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

  group('Pyric Flutter Crashlytics emulator and offline store live-host', () {
    test(
      'crashlytics-flutter#use-crashlytics-emulator-and-offline-store: '
      'falls back offline with zero sockets and validates/connects IPv4 and IPv6',
      () async {
        final primaryUri = resolveOptionalCrashlyticsEnvUri(
          _primaryEnv,
          requiredInLive: true,
        );
        final ipv6Uri = resolveOptionalCrashlyticsEnvUri(_ipv6Env);

        final offlineApp = await initNamedCrashlyticsApp(
          'fl-ic-offline',
          'flicoffline',
        );
        final offline = FirebaseCrashlytics.instanceFor(app: offlineApp);
        await _runFullOfflineWorkflow(offlineApp, offline);
        await _expectAllInvalidEndpointsRejected(
          offline,
          primaryUri?.port ?? 4400,
        );
        await HttpOverrides.runWithHttpOverrides(() async {
          await offline.log('offline-after-invalid');
          final state = await offline.fetchAppState();
          expect(state.logs.last.message, equals('offline-after-invalid'));
          expect(offline.bridgeClient.isConnected, isFalse);
        }, RejectingHttpOverrides());

        if (primaryUri == null) {
          return;
        }

        final emuApp = await initNamedCrashlyticsApp('fl-ic-emu', 'flicemu');
        final crash = FirebaseCrashlytics.instanceFor(app: emuApp);
        final initialOwned = crash.bridgeClient;
        await HttpOverrides.runWithHttpOverrides(() async {
          await crash.recordError(
            StateError('offline-before-connect'),
            StackTrace.current,
          );
          expect((await crash.fetchAppState()).reports, hasLength(1));
        }, RejectingHttpOverrides());
        await _expectAllInvalidEndpointsRejected(crash, primaryUri.port);

        await crash.useCrashlyticsEmulator(primaryUri.host, primaryUri.port);
        final firstBridge = crash.bridgeClient;
        expect(initialOwned.isDisposed, isTrue);
        expect(identical(firstBridge, initialOwned), isFalse);
        expect(firstBridge.isConnected, isTrue);
        expect(
          firstBridge.uri.toString(),
          equals('ws://${primaryUri.host}:${primaryUri.port}/__pyric/sandbox'),
        );
        expect(
          firstBridge.headers['Host'],
          equals('${primaryUri.host}:${primaryUri.port}'),
        );

        final emptyRemote = await crash.fetchAppState();
        expect(emptyRemote.reports, isEmpty);
        expect(emptyRemote.userId, isNull);

        await crash.setUserIdentifier('users/u-emu-1');
        await crash.log('emu-ipv4');
        await crash.recordError(StateError('emu-report-1'), StackTrace.current);
        await crash.flush();

        // Invalid calls while connected keep the active dedicated client alive.
        await _expectAllInvalidEndpointsRejected(crash, primaryUri.port);
        expect(firstBridge.isConnected, isTrue);

        // useEmulator alias trims whitespace and disconnects prior owned bridge.
        await crash.useEmulator(' ${primaryUri.host} ', primaryUri.port);
        final trimmedBridge = crash.bridgeClient;
        expect(firstBridge.isDisposed, isTrue);
        expect(identical(trimmedBridge, firstBridge), isFalse);
        expect(trimmedBridge.isConnected, isTrue);
        expect(
          trimmedBridge.uri.toString(),
          equals('ws://${primaryUri.host}:${primaryUri.port}/__pyric/sandbox'),
        );
        expect(
          trimmedBridge.headers['Host'],
          equals('${primaryUri.host}:${primaryUri.port}'),
        );
        await crash.log('emu-trimmed-alias');

        final expectedLogs = <String>['emu-ipv4', 'emu-trimmed-alias'];
        var activeBridge = trimmedBridge;
        if (ipv6Uri != null) {
          await crash.useCrashlyticsEmulator(' ::1 ', ipv6Uri.port);
          final bareIpv6 = crash.bridgeClient;
          expect(activeBridge.isDisposed, isTrue);
          expect(bareIpv6.isConnected, isTrue);
          expect(
            bareIpv6.uri.toString(),
            equals('ws://[::1]:${ipv6Uri.port}/__pyric/sandbox'),
          );
          expect(bareIpv6.headers['Host'], equals('[::1]:${ipv6Uri.port}'));
          await crash.log('emu-ipv6-bare');

          await crash.useEmulator(' [::1] ', ipv6Uri.port);
          final bracketedIpv6 = crash.bridgeClient;
          expect(bareIpv6.isDisposed, isTrue);
          expect(bracketedIpv6.isConnected, isTrue);
          expect(
            bracketedIpv6.uri.toString(),
            equals('ws://[::1]:${ipv6Uri.port}/__pyric/sandbox'),
          );
          expect(
            bracketedIpv6.headers['Host'],
            equals('[::1]:${ipv6Uri.port}'),
          );
          await crash.log('emu-ipv6-bracketed');
          activeBridge = bracketedIpv6;
          expectedLogs.addAll(<String>['emu-ipv6-bare', 'emu-ipv6-bracketed']);
        }

        final remoteState = await crash.fetchAppState();
        expect(remoteState.userId, equals('users/u-emu-1'));
        expect(remoteState.logs.map((e) => e.message), equals(expectedLogs));
        expect(remoteState.reports, hasLength(1));
        expect(remoteState.reports.single.flushed, isTrue);

        await crash.dispose();
        expect(activeBridge.isDisposed, isTrue);
        await expectLater(
          crash.useCrashlyticsEmulator(primaryUri.host, primaryUri.port),
          throwsA(isCrashlyticsFirebaseError('disposed')),
        );
        await expectLater(
          crash.useEmulator(primaryUri.host, primaryUri.port),
          throwsA(isCrashlyticsFirebaseError('disposed')),
        );
        stdout.writeln('PYRIC_FLUTTER_CRASHLYTICS_EMU_OFFLINE_VERIFIED=1');
      },
    );

    test(
      'crashlytics-flutter#use-crashlytics-emulator-and-offline-store: '
      'switches hosts in FIFO order, preserves shared bridges, and fails closed',
      () async {
        final primaryUri = resolveOptionalCrashlyticsEnvUri(
          _primaryEnv,
          requiredInLive: true,
        );
        final secondaryUri = resolveOptionalCrashlyticsEnvUri(
          _secondaryEnv,
          requiredInLive: true,
        );
        if (primaryUri == null || secondaryUri == null) {
          final closedPort = await _allocateClosedLoopbackPort();
          final app = await initNamedCrashlyticsApp('fl-ic-fail-off', 'failoff');
          final crash = FirebaseCrashlytics.instanceFor(app: app);
          await expectLater(
            crash.useCrashlyticsEmulator('127.0.0.1', closedPort),
            throwsA(isCrashlyticsFirebaseError('unavailable')),
          );
          await expectLater(
            crash.log('must-fail-closed'),
            throwsA(isCrashlyticsFirebaseError('unavailable')),
          );
          return;
        }

        final sharedBridge = (await connectLiveCrashlyticsBridge(primaryUri))!;
        final switchApp = await initNamedCrashlyticsApp(
          'fl-ic-emu-switch',
          'flicemuswitch',
        );
        final appCheck = PyricFirebaseAppCheckPlatform(
          appInstance: switchApp,
          bridgeClient: sharedBridge,
          isTokenAutoRefreshEnabled: false,
        );
        addTearDown(appCheck.dispose);
        await appCheck.activate(providerAndroid: const AndroidDebugProvider());
        final delayed = DelayedCallAppCheck(appCheck, delayCallIndex: 1);

        final switcher = FirebaseCrashlytics.instanceFor(
          app: switchApp,
          appCheck: delayed,
        );
        await switcher.useCrashlyticsEmulator(primaryUri.host, primaryUri.port);
        final primaryOwned = switcher.bridgeClient;

        await Future.wait<void>(<Future<void>>[
          switcher.log('before-host-switch'),
          switcher.useCrashlyticsEmulator(secondaryUri.host, secondaryUri.port),
          switcher.log('after-host-switch'),
        ]);
        final secondaryOwned = switcher.bridgeClient;
        expect(primaryOwned.isDisposed, isTrue);
        expect(secondaryOwned.isConnected, isTrue);
        expect(
          (await switcher.fetchAppState()).logs.map((e) => e.message),
          equals(<String>['after-host-switch']),
        );

        final sharedApp = await initNamedCrashlyticsApp(
          'fl-ic-emu-shared',
          'flicemushared',
        );
        FirebaseCrashlytics.registerWith(bridgeClient: sharedBridge);
        final sharedCrash = FirebaseCrashlytics.instanceFor(app: sharedApp);
        expect(identical(sharedCrash.bridgeClient, sharedBridge), isTrue);
        await sharedCrash.log('on-shared-primary');

        await sharedCrash.useEmulator(secondaryUri.host, secondaryUri.port);
        final dedicated = sharedCrash.bridgeClient;
        expect(identical(dedicated, sharedBridge), isFalse);
        expect(sharedBridge.isDisposed, isFalse);
        expect(sharedBridge.isConnected, isTrue);
        expect(dedicated.isConnected, isTrue);
        await sharedCrash.log('on-dedicated-secondary');

        final failApp = await initNamedCrashlyticsApp(
          'fl-ic-emu-fail',
          'flicemufail',
        );
        final failCrash = FirebaseCrashlytics.instanceFor(
          app: failApp,
          bridgeClient: sharedBridge,
        );
        final closedPort = await _allocateClosedLoopbackPort();
        await expectLater(
          failCrash.useCrashlyticsEmulator('127.0.0.1', closedPort),
          throwsA(isCrashlyticsFirebaseError('unavailable')),
        );
        expect(sharedBridge.isDisposed, isFalse);
        expect(sharedBridge.isConnected, isTrue);
        await expectLater(
          failCrash.log('must-fail-closed'),
          throwsA(isCrashlyticsFirebaseError('unavailable')),
        );
        await failCrash.useEmulator(primaryUri.host, primaryUri.port);
        final recoveredBridge = failCrash.bridgeClient;
        expect(recoveredBridge.isConnected, isTrue);
        await failCrash.log('recovered');
        expect(
          (await failCrash.fetchAppState()).logs.map((e) => e.message),
          equals(<String>['recovered']),
        );

        // Concurrent back-to-back useEmulator calls serialize without leaks.
        await Future.wait<void>(<Future<void>>[
          failCrash.useCrashlyticsEmulator(secondaryUri.host, secondaryUri.port),
          failCrash.useEmulator(primaryUri.host, primaryUri.port),
        ]);
        expect(recoveredBridge.isDisposed, isTrue);
        expect(failCrash.bridgeClient.isConnected, isTrue);
        expect(failCrash.bridgeClient.uri.port, equals(primaryUri.port));
        final finalFailBridge = failCrash.bridgeClient;

        await FirebaseCrashlytics.clearInstancesForTest();
        expect(secondaryOwned.isDisposed, isTrue);
        expect(dedicated.isDisposed, isTrue);
        expect(finalFailBridge.isDisposed, isTrue);
        expect(sharedBridge.isDisposed, isFalse);
        expect(sharedBridge.isConnected, isTrue);

        final afterClearApp = await initNamedCrashlyticsApp(
          'fl-ic-after-clear',
          'flicafterclear',
        );
        final afterClear = FirebaseCrashlytics.instanceFor(app: afterClearApp);
        expect(identical(afterClear.bridgeClient, sharedBridge), isFalse);
        await HttpOverrides.runWithHttpOverrides(() async {
          await afterClear.log('local-after-clear');
          expect(
            (await afterClear.fetchAppState()).logs.single.message,
            equals('local-after-clear'),
          );
        }, RejectingHttpOverrides());

        stdout.writeln('PYRIC_FLUTTER_CRASHLYTICS_EMU_SWITCH_VERIFIED=1');
      },
    );
  });
}
