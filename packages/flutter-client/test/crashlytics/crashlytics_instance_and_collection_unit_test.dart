import 'dart:async';
import 'dart:io';

import 'package:firebase_core/firebase_core.dart' show Firebase;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_crashlytics.dart';
import 'package:pyric_firestore/src/crashlytics/crashlytics_bridge_session.dart';

import '../helpers/fake_bridge.dart';
import 'crashlytics_live_host_fixture.dart';

class _ControlledWireHost {
  _ControlledWireHost() {
    bridge.onFrame = _onFrame;
  }

  final FakeBridge bridge = FakeBridge();
  final List<Map<String, dynamic>> ops = <Map<String, dynamic>>[];
  bool Function(Map<String, dynamic> op)? shouldFail;
  Completer<void>? holdFirstOp;
  int _seen = 0;

  PyricBridgeClient createClient() {
    return PyricBridgeClient(
      uri: Uri.parse('ws://127.0.0.1:4400/__pyric/sandbox'),
      channelFactory: bridge.connect,
    );
  }

  void _onFrame(Map<String, dynamic> frame) {
    if (frame['type'] != 'worker-op') {
      return;
    }
    final id = frame['id'] as String;
    final op = Map<String, dynamic>.from(frame['op'] as Map);
    ops.add(op);
    _seen += 1;
    final fail = shouldFail?.call(op) ?? false;
    final hold = _seen == 1 ? holdFirstOp : null;

    void reply() {
      if (fail) {
        bridge.current.deliver(<String, dynamic>{
          'type': 'worker-res',
          'id': id,
          'ok': false,
          'error': <String, dynamic>{
            'code': 'crashlytics/unavailable',
            'message': 'Injected failure',
          },
        });
        return;
      }
      bridge.current.deliver(<String, dynamic>{
        'type': 'worker-res',
        'id': id,
        'ok': true,
        'value': <String, dynamic>{'enabled': op['enabled'] ?? true},
      });
    }

    if (hold != null) {
      hold.future.then((_) => reply());
    } else {
      scheduleMicrotask(reply);
    }
  }
}

void main() {
  late LiveCrashlyticsFirebasePlatform platform;

  setUp(() async {
    Firebase.delegatePackingProperty = null;
    platform = LiveCrashlyticsFirebasePlatform();
    FirebasePlatform.instance = platform;
    await Firebase.initializeApp();
  });

  tearDown(() async {
    await FirebaseCrashlytics.clearInstancesForTest();
  });

  test(
    'invalid useCrashlyticsEmulator and useEmulator reject immediately ahead '
    'of a blocked op without swapping or disconnecting the bridge',
    () async {
      final host = _ControlledWireHost()..holdFirstOp = Completer<void>();
      final client = host.createClient();
      addTearDown(client.disconnect);
      addTearDown(() async {
        if (!host.holdFirstOp!.isCompleted) {
          host.holdFirstOp!.complete();
          await pumpEventQueue();
        }
      });
      await client.connect();

      final crash = FirebaseCrashlytics.instanceFor(bridgeClient: client);
      final blocked = crash.log('held');

      await HttpOverrides.runWithHttpOverrides(() async {
        for (final (badHost, badPort) in invalidCrashlyticsEndpoints(4400)) {
          await expectLater(
            crash.useCrashlyticsEmulator(badHost, badPort),
            throwsA(isCrashlyticsFirebaseError('invalid-argument')),
            reason: 'useCrashlyticsEmulator($badHost, $badPort)',
          );
          await expectLater(
            crash.useEmulator(badHost, badPort),
            throwsA(isCrashlyticsFirebaseError('invalid-argument')),
            reason: 'useEmulator($badHost, $badPort)',
          );
          expect(identical(crash.bridgeClient, client), isTrue);
          expect(client.isDisposed, isFalse);
        }
      }, RejectingHttpOverrides());

      host.holdFirstOp!.complete();
      await blocked;
      expect(host.ops.map((op) => op['method']), equals(['crashlytics.log']));
    },
  );

  test(
    'disposed useCrashlyticsEmulator and useEmulator return rejected futures '
    'instead of throwing synchronously',
    () async {
      final crash = FirebaseCrashlytics.instance;
      await crash.dispose();

      final f1 = crash.useCrashlyticsEmulator('127.0.0.1', 4400);
      final f2 = crash.useEmulator('127.0.0.1', 4400);
      await Future.wait<void>(<Future<void>>[
        expectLater(f1, throwsA(isCrashlyticsFirebaseError('disposed'))),
        expectLater(f2, throwsA(isCrashlyticsFirebaseError('disposed'))),
      ]);
    },
  );

  test(
    'instance and instanceFor evict synchronously while dispose() drains, '
    'memoize dispose(), and clearInstancesForTest awaits in-flight disposal',
    () async {
      final host = _ControlledWireHost()..holdFirstOp = Completer<void>();
      final client = host.createClient();
      addTearDown(client.disconnect);
      addTearDown(() async {
        if (!host.holdFirstOp!.isCompleted) {
          host.holdFirstOp!.complete();
          await pumpEventQueue();
        }
      });
      await client.connect();

      FirebaseCrashlytics.registerWith(bridgeClient: client);
      final first = FirebaseCrashlytics.instance;
      final held = first.log('draining-op');

      final dispose1 = first.dispose();
      final dispose2 = first.dispose();
      var dispose1Done = false;
      var dispose2Done = false;
      unawaited(dispose1.then((_) => dispose1Done = true));
      unawaited(dispose2.then((_) => dispose2Done = true));

      final replacement = FirebaseCrashlytics.instance;
      expect(identical(replacement, first), isFalse);
      await replacement.log('replacement-op');

      final cleared = FirebaseCrashlytics.clearInstancesForTest();
      var clearedDone = false;
      unawaited(cleared.then((_) => clearedDone = true));

      await pumpEventQueue();
      expect(dispose1Done, isFalse);
      expect(dispose2Done, isFalse);
      expect(clearedDone, isFalse);

      host.holdFirstOp!.complete();
      await Future.wait<void>(<Future<void>>[held, dispose1, dispose2, cleared]);
      expect(dispose1Done, isTrue);
      expect(dispose2Done, isTrue);
      expect(clearedDone, isTrue);
      expect(client.isDisposed, isFalse);
    },
  );

  test(
    'registerWith and rotated [DEFAULT] options dispose evicted cached '
    'instances and preserve pre-init default and blank wireAppId parity',
    () async {
      platform.setInitialAutoCollection(defaultFirebaseAppName, true);
      final defV1 = FirebaseCrashlytics.instance;
      final defV1Bridge = defV1.bridgeClient;

      platform.setInitialAutoCollection(defaultFirebaseAppName, false);
      final rotatedDefault = await Firebase.initializeApp(
        options: const FirebaseOptions(
          apiKey: 'demo-crashlytics-key',
          appId: '1:777777777777:android:default-v2',
          messagingSenderId: '777777777777',
          projectId: 'demo-flutter-crashlytics-live',
        ),
      );
      final defV2 = FirebaseCrashlytics.instance;
      expect(identical(defV1, defV2), isFalse);
      expect(defV2.app?.options.appId, equals(rotatedDefault.options.appId));
      expect(defV2.isCrashlyticsCollectionEnabled, isFalse);
      await expectLater(
        defV1.log('stale-default'),
        throwsA(isCrashlyticsFirebaseError('disposed')),
      );
      await defV1.dispose();
      expect(defV1Bridge.isDisposed, isTrue);

      final defV2Bridge = defV2.bridgeClient;
      FirebaseCrashlytics.registerWith();
      await expectLater(
        defV2.log('evicted-by-register'),
        throwsA(isCrashlyticsFirebaseError('disposed')),
      );
      await pumpEventQueue();
      expect(defV2Bridge.isDisposed, isTrue);

      // Blank-named app omits wireAppId and uses 'default' offline.
      final blankApp = await initNamedCrashlyticsApp('   ', 'blank');
      final blankCrash = FirebaseCrashlytics.instanceFor(app: blankApp);
      expect(blankCrash.wireAppId, isNull);
      await blankCrash.recordError(StateError('blank-app'), StackTrace.current);
      expect(
        (await blankCrash.fetchAppState()).reports.single.appId,
        equals('default'),
      );

      // Pre-init default instance stays cached once [DEFAULT] initializes.
      await FirebaseCrashlytics.clearInstancesForTest();
      Firebase.delegatePackingProperty = null;
      FirebasePlatform.instance = LiveCrashlyticsFirebasePlatform();
      final preInit = FirebaseCrashlytics.instance;
      expect(preInit.app, isNull);
      expect(preInit.isCrashlyticsCollectionEnabled, isTrue);
      await preInit.setCrashlyticsCollectionEnabled(false);
      expect(preInit.isCrashlyticsCollectionEnabled, isFalse);
      await preInit.setCrashlyticsCollectionEnabled(null);
      expect(preInit.isCrashlyticsCollectionEnabled, isTrue);
      final initialized = await Firebase.initializeApp();
      expect(identical(FirebaseCrashlytics.instance, preInit), isTrue);
      expect(preInit.app, equals(initialized));
    },
  );

  test(
    'failed setCrashlyticsCollectionEnabled stays atomic and does not poison '
    'subsequent collection toggles or recordError deferred flags',
    () async {
      final host = _ControlledWireHost();
      var failOnce = true;
      host.shouldFail = (op) {
        if (op['method'] == 'crashlytics.setCollectionEnabled' && failOnce) {
          failOnce = false;
          return true;
        }
        return false;
      };
      final client = host.createClient();
      addTearDown(client.disconnect);
      await client.connect();

      final app = await initNamedCrashlyticsApp('items-app', 'items');
      final crash = FirebaseCrashlytics.instanceFor(
        app: app,
        bridgeClient: client,
      );

      final fFail = crash.setCrashlyticsCollectionEnabled(false);
      final fRec1 = crash.recordError(StateError('still-enabled'), null);
      final fOk = crash.setCrashlyticsCollectionEnabled(false);
      final fRec2 = crash.recordError(StateError('now-disabled'), null);

      await Future.wait<void>(<Future<void>>[
        expectLater(fFail, throwsA(isCrashlyticsFirebaseError('unavailable'))),
        fRec1,
        fOk,
        fRec2,
      ]);

      final records = host.ops
          .where((op) => op['method'] == 'crashlytics.recordError')
          .toList();
      expect(records.map((op) => op['deferred']), equals(<Object?>[false, true]));
      expect(crash.isCrashlyticsCollectionEnabled, isFalse);
      expect(crash.pluginConstants['isCrashlyticsCollectionEnabled'], isFalse);

      // Failed null reset also preserves explicit false override.
      host.shouldFail = (op) => op['method'] == 'crashlytics.setCollectionEnabled';
      await expectLater(
        crash.setCrashlyticsCollectionEnabled(null),
        throwsA(isCrashlyticsFirebaseError('unavailable')),
      );
      expect(crash.isCrashlyticsCollectionEnabled, isFalse);
      expect(crash.pluginConstants['isCrashlyticsCollectionEnabled'], isFalse);
    },
  );

  test(
    'offline LocalCrashlyticsStore caps reports, unsentReports, and logs at '
    'maxCrashlyticsReports and resets on clearInstancesForTest',
    () async {
      final app = await initNamedCrashlyticsApp('docs-app', 'docs');
      await HttpOverrides.runWithHttpOverrides(() async {
        var tick = 100;
        final crash = FirebaseCrashlytics.instanceFor(
          app: app,
          clockMillis: () => tick++,
        );
        for (var i = 0; i < maxCrashlyticsReports + 4; i++) {
          await crash.log('log-$i');
          await crash.recordError('report-$i', StackTrace.empty);
        }
        await crash.setCrashlyticsCollectionEnabled(false);
        for (var i = 0; i < maxCrashlyticsReports + 4; i++) {
          await crash.recordError('unsent-$i', StackTrace.empty);
        }
        final state = await crash.fetchAppState();
        expect(state.logs, hasLength(maxCrashlyticsReports));
        expect(state.logs.first.message, equals('log-4'));
        expect(state.logs.last.message, equals('log-${maxCrashlyticsReports + 3}'));
        expect(state.reports, hasLength(maxCrashlyticsReports));
        expect(state.reports.first.message, equals('report-4'));
        expect(state.unsentReports, hasLength(maxCrashlyticsReports));
        expect(state.unsentReports.first.message, equals('unsent-4'));

        await crash.sendUnsentReports();
        final promoted = await crash.fetchAppState();
        expect(promoted.reports, hasLength(maxCrashlyticsReports));
        expect(promoted.reports.first.message, equals('unsent-4'));
        expect(promoted.reports.every((r) => r.flushed), isTrue);
        expect(promoted.unsentReports, isEmpty);

        await FirebaseCrashlytics.clearInstancesForTest();
        final fresh = FirebaseCrashlytics.instanceFor(app: app);
        final freshState = await fresh.fetchAppState();
        expect(freshState.reports, isEmpty);
        expect(freshState.logs, isEmpty);
        expect(freshState.collectionEnabled, isTrue);
      }, RejectingHttpOverrides());
    },
  );

  test(
    'parseCrashlyticsEmulatorEndpoint accepts 1..65535 and env resolution '
    'brackets IPv6 Host headers in precedence order',
    () async {
      final minPort = parseCrashlyticsEmulatorEndpoint(' 127.0.0.1 ', 1);
      expect(minPort.endpoint.toString(), equals('ws://127.0.0.1:1/__pyric/sandbox'));
      expect(minPort.hostHeader, equals('127.0.0.1:1'));

      final maxPort = parseCrashlyticsEmulatorEndpoint(' ::1 ', 65535);
      expect(maxPort.endpoint.toString(), equals('ws://[::1]:65535/__pyric/sandbox'));
      expect(maxPort.hostHeader, equals('[::1]:65535'));

      final androidHost = parseCrashlyticsEmulatorEndpoint('10.0.2.2', 4400);
      expect(androidHost.hostHeader, equals('10.0.2.2:4400'));

      final env = <String, String>{
        'PYRIC_LIVE_CRASHLYTICS_BRIDGE_URL': '  ws://[::1]:4401/__pyric/sandbox  ',
        'PYRIC_LIVE_BRIDGE_URL': 'ws://127.0.0.1:4402/__pyric/sandbox',
        'PYRIC_BRIDGE_URL': 'ws://127.0.0.1:4403/__pyric/sandbox',
      };
      final first = CrashlyticsBridgeSession.resolve(
        app: null,
        explicitBridge: null,
        registeredBridge: null,
        explicitAppCheck: null,
        registeredAppCheck: null,
        readEnv: (key) => env[key],
      );
      expect(first.hasLiveBridge, isTrue);
      expect(first.bridgeClient.headers['Host'], equals('[::1]:4401'));
      await first.dispose();

      env['PYRIC_LIVE_CRASHLYTICS_BRIDGE_URL'] = '   ';
      final second = CrashlyticsBridgeSession.resolve(
        app: null,
        explicitBridge: null,
        registeredBridge: null,
        explicitAppCheck: null,
        registeredAppCheck: null,
        readEnv: (key) => env[key],
      );
      expect(second.bridgeClient.headers['Host'], equals('127.0.0.1:4402'));
      await second.dispose();

      env.remove('PYRIC_LIVE_BRIDGE_URL');
      env['PYRIC_BRIDGE_URL'] = 'ws://[::1]/__pyric/sandbox';
      final third = CrashlyticsBridgeSession.resolve(
        app: null,
        explicitBridge: null,
        registeredBridge: null,
        explicitAppCheck: null,
        registeredAppCheck: null,
        readEnv: (key) => env[key],
      );
      expect(third.bridgeClient.headers['Host'], equals('[::1]'));
      await third.dispose();

      final offline = CrashlyticsBridgeSession.resolve(
        app: null,
        explicitBridge: null,
        registeredBridge: null,
        explicitAppCheck: null,
        registeredAppCheck: null,
        readEnv: (_) => '   ',
      );
      expect(offline.hasLiveBridge, isFalse);
      await offline.dispose();
    },
  );
}
