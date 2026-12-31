import 'dart:async';

import 'package:firebase_core/firebase_core.dart' show Firebase;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_app_check.dart';
import 'package:pyric_firestore/pyric_crashlytics.dart';
import 'package:pyric_firestore/src/crashlytics/crashlytics_bridge_session.dart';
import 'package:pyric_firestore/src/crashlytics/crashlytics_local_store.dart';

import '../helpers/fake_bridge.dart';
import 'crashlytics_live_host_fixture.dart';

class _StubAppCheck extends FirebaseAppCheckPlatform {
  _StubAppCheck(this._onGetToken) : super();

  final Future<String?> Function(bool forceRefresh) _onGetToken;
  int calls = 0;

  @override
  Future<String?> getToken([bool forceRefresh = false]) {
    calls += 1;
    return _onGetToken(forceRefresh);
  }
}

class _UnitWireHost {
  _UnitWireHost() {
    bridge.onFrame = _onFrame;
  }

  final FakeBridge bridge = FakeBridge();
  final List<Map<String, dynamic>> ops = <Map<String, dynamic>>[];
  Map<String, dynamic> Function(Map<String, dynamic> op)? responder;

  PyricBridgeClient createClient() {
    return PyricBridgeClient(
      uri: Uri.parse('ws://127.0.0.1:4400/__pyric/sandbox'),
      channelFactory: bridge.connect,
    );
  }

  void _onFrame(Map<String, dynamic> frame) {
    if (frame['type'] != 'worker-op') return;
    final id = frame['id'] as String;
    final op = Map<String, dynamic>.from(frame['op'] as Map);
    ops.add(op);
    final custom = responder?.call(op);
    scheduleMicrotask(() {
      if (custom != null) {
        bridge.current.deliver(<String, dynamic>{
          'type': 'worker-res',
          'id': id,
          ...custom,
        });
        return;
      }
      final method = op['method'];
      final value = method == 'appCheck.getToken'
          ? <String, dynamic>{
              'token': 'tok-${op['appId'] ?? 'default'}',
              'expireTimeMillis': 9999999999999,
            }
          : <String, dynamic>{};
      bridge.current.deliver(<String, dynamic>{
        'type': 'worker-res',
        'id': id,
        'ok': true,
        'value': value,
      });
    });
  }
}

void main() {
  late FirebaseAppCheckPlatform previousAppCheck;

  setUp(() async {
    previousAppCheck = FirebaseAppCheckPlatform.instance;
    Firebase.delegatePackingProperty = null;
    FirebasePlatform.instance = LiveCrashlyticsFirebasePlatform();
    await Firebase.initializeApp(
      options: const FirebaseOptions(
        apiKey: 'demo-crashlytics-key',
        appId: '1:777777777777:android:unitdefault',
        messagingSenderId: '777777777777',
        projectId: 'demo-crashlytics-unit',
      ),
    );
  });

  tearDown(() async {
    await FirebaseCrashlytics.clearInstancesForTest();
    final current = FirebaseAppCheckPlatform.instance;
    if (current is PyricFirebaseAppCheckPlatform && !current.isDisposed) {
      await current.dispose();
    }
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
    FirebaseAppCheckPlatform.instance = previousAppCheck;
  });

  test(
    'mapCrashlyticsBridgeException strips prefixes, re-maps FirebaseException, '
    'and omits raw stackTrace from toString()',
    () {
      final rawTrace = StackTrace.fromString(
        '#0 _WebSocketTransport._onFrame (package:pyric_firestore/ws.dart:10:1)',
      );
      const cases = <(String, String)>[
        ('crashlytics/live-refused', 'live-refused'),
        ('CRASHLYTICS/PERMISSION_DENIED', 'permission-denied'),
        ('firebase_crashlytics/INVALID_ARGUMENT', 'invalid-argument'),
        ('firebase-crashlytics/invalid-endpoint', 'invalid-endpoint'),
        ('  crashlytics / QUOTA_EXCEEDED  ', 'quota-exceeded'),
        ('crashlytics/', 'unknown'),
        ('firebase_crashlytics/   ', 'unknown'),
        ('firebase-crashlytics/', 'unknown'),
        ('', 'unknown'),
        ('   ', 'unknown'),
        ('PYRIC_LIVE_REFUSED', 'pyric-live-refused'),
        ('persistence-unhealthy', 'persistence-unhealthy'),
        ('app/app-deleted', 'app/app-deleted'),
      ];
      for (final (rawCode, expectedCode) in cases) {
        expect(normalizeCrashlyticsErrorCode(rawCode), equals(expectedCode));
        final mapped = mapCrashlyticsBridgeException(
          PyricBridgeException(
            code: rawCode,
            message: 'Host rejected.',
            denialContext: const <String, dynamic>{'rule': 'secret-trace'},
          ),
          rawTrace,
        );
        expect(mapped.plugin, equals(firebaseCrashlyticsPluginName));
        expect(mapped.code, equals(expectedCode), reason: rawCode);
        expect(mapped.message, equals('Host rejected.'));
        expect(mapped.stackTrace, isNull);
        expect(
          mapped.toString(),
          equals('[firebase_crashlytics/$expectedCode] Host rejected.'),
        );
        expect(mapped.toString(), isNot(contains('_WebSocketTransport')));
        expect(mapped.toString(), isNot(contains('secret-trace')));
      }

      final foreign = mapCrashlyticsBridgeException(
        FirebaseException(
          plugin: 'core',
          code: 'crashlytics/INVALID_ARGUMENT',
          message: 'Foreign error.',
          stackTrace: rawTrace,
        ),
        rawTrace,
      );
      expect(foreign.plugin, equals(firebaseCrashlyticsPluginName));
      expect(foreign.code, equals('invalid-argument'));
      expect(foreign.message, equals('Foreign error.'));
      expect(foreign.stackTrace, isNull);

      final canonical = FirebaseException(
        plugin: firebaseCrashlyticsPluginName,
        code: 'unavailable',
        message: 'Already normalized.',
      );
      expect(identical(mapCrashlyticsBridgeException(canonical), canonical), isTrue);

      final withTrace = FirebaseException(
        plugin: firebaseCrashlyticsPluginName,
        code: 'unavailable',
        message: 'Strip trace.',
        stackTrace: rawTrace,
      );
      final stripped = mapCrashlyticsBridgeException(withTrace, rawTrace);
      expect(stripped.stackTrace, isNull);
      expect(
        stripped.toString(),
        equals('[firebase_crashlytics/unavailable] Strip trace.'),
      );

      final other = mapCrashlyticsBridgeException(StateError('boom'), rawTrace);
      expect(other.plugin, equals(firebaseCrashlyticsPluginName));
      expect(other.code, equals('unknown'));
      expect(other.message, equals('Bad state: boom'));
      expect(other.stackTrace, isNull);
    },
  );

  test(
    'crash() does not flip local didCrashOnPreviousExecution when recordError fails',
    () async {
      final host = _UnitWireHost()
        ..responder = (op) {
          if (op['method'] == 'crashlytics.recordError') {
            return <String, dynamic>{
              'ok': false,
              'error': <String, dynamic>{
                'code': 'crashlytics/live-refused',
                'message': 'Blocked.',
              },
            };
          }
          return <String, dynamic>{'ok': true, 'value': <String, dynamic>{}};
        };
      final client = host.createClient();
      addTearDown(client.disconnect);
      await client.connect();

      final crash = FirebaseCrashlytics.instanceFor(bridgeClient: client);
      expect(() => crash.crash(), throwsA(isA<CrashlyticsSimulatedCrashError>()));
      expect(await crash.didCrashOnPreviousExecution(), isFalse);

      // Offline crash() still sets didCrashOnPreviousExecution for the next read.
      final offline = FirebaseCrashlytics.instance;
      expect(
        () => offline.crash(),
        throwsA(isA<CrashlyticsSimulatedCrashError>()),
      );
      expect(await offline.didCrashOnPreviousExecution(), isTrue);
    },
  );

  test(
    'disposed FirebaseCrashlytics skips informationCollector, guards '
    'simulatePreviousCrashForTest, and resets collection override',
    () async {
      final crash = FirebaseCrashlytics.instance;
      expect(crash.isDisposed, isFalse);
      await crash.setCrashlyticsCollectionEnabled(false);
      await crash.dispose();
      expect(crash.isDisposed, isTrue);
      expect(crash.isCrashlyticsCollectionEnabled, isTrue);

      var called = 0;
      final future = crash.recordFlutterError(
        FlutterErrorDetails(
          exception: StateError('late'),
          informationCollector: () {
            called += 1;
            throw StateError('must not execute');
          },
        ),
      );
      await expectLater(future, throwsA(isCrashlyticsFirebaseError('disposed')));
      expect(called, equals(0));
      expect(
        () => crash.simulatePreviousCrashForTest(true),
        throwsA(isCrashlyticsFirebaseError('disposed')),
      );
    },
  );

  test(
    'CrashlyticsBridgeSession blocks runOp/enqueue/resolveAppCheckToken after '
    'dispose() and cancels dispatch if disposed mid-token-fetch',
    () async {
      final host = _UnitWireHost();
      final client = host.createClient();
      addTearDown(client.disconnect);
      await client.connect();

      final gate = Completer<String?>();
      final appCheck = _StubAppCheck((_) => gate.future);
      final session = CrashlyticsBridgeSession(
        bridgeClient: client,
        ownsBridgeClient: false,
        hasConfiguredBridge: true,
        app: Firebase.app(),
        explicitAppCheck: appCheck,
      );

      final inFlight = session.runOp(
        'crashlytics.log',
        <String, dynamic>{'message': 'mid-dispose'},
      );
      await pumpEventQueue();
      expect(appCheck.calls, equals(1));

      await session.dispose();
      expect(session.hasLiveBridge, isFalse);
      expect(client.isDisposed, isFalse);

      gate.complete('late-token');
      await expectLater(inFlight, throwsA(isCrashlyticsFirebaseError('disposed')));
      expect(host.ops, isEmpty);

      expect(await session.resolveAppCheckToken(), isNull);
      expect(appCheck.calls, equals(1));
      await expectLater(
        session.runOp('crashlytics.log', <String, dynamic>{'message': 'after'}),
        throwsA(isCrashlyticsFirebaseError('disposed')),
      );
      await expectLater(
        session.enqueue(() async => 'should-not-run'),
        throwsA(isCrashlyticsFirebaseError('disposed')),
      );
      expect(host.ops, isEmpty);
    },
  );

  test(
    'CrashlyticsBridgeSession scopes PyricFirebaseAppCheckPlatform roots, '
    'rejects whitespace tokens, and reads custom global platforms',
    () async {
      final host = _UnitWireHost();
      final client = host.createClient();
      addTearDown(client.disconnect);
      await client.connect();

      final secApp = await initNamedCrashlyticsApp('items-app', 'unitsec');
      final unactApp = await initNamedCrashlyticsApp('docs-app', 'unitunact');
      final root = PyricFirebaseAppCheckPlatform.registerWith(
        bridgeClient: client,
        isTokenAutoRefreshEnabled: false,
      );
      addTearDown(root.dispose);
      await FirebaseAppCheckPlatform.instanceFor(app: secApp)
          .activate(providerAndroid: const AndroidDebugProvider());

      FirebaseCrashlytics.registerWith(bridgeClient: client, appCheck: root);
      await FirebaseCrashlytics.instanceFor(app: secApp).log('sec-1');
      await root.activate(providerAndroid: const AndroidDebugProvider());
      await FirebaseCrashlytics.instanceFor(app: unactApp).log('unact-1');
      await FirebaseCrashlytics.instanceFor(app: secApp).log('sec-2');

      final logs = host.ops.where((o) => o['method'] == 'crashlytics.log').toList();
      expect(logs[0]['appCheckToken'], equals('tok-1:777777777777:android:unitsec'));
      expect(logs[1].containsKey('appCheckToken'), isFalse);
      expect(logs[2]['appCheckToken'], equals('tok-1:777777777777:android:unitsec'));

      // Whitespace-only token is omitted; custom global platform is read.
      final blankSession = CrashlyticsBridgeSession(
        bridgeClient: client,
        ownsBridgeClient: false,
        hasConfiguredBridge: true,
        app: secApp,
        explicitAppCheck: _StubAppCheck((_) async => '   '),
      );
      expect(await blankSession.resolveAppCheckToken(), isNull);
      await blankSession.dispose();

      FirebaseAppCheckPlatform.instance = _StubAppCheck((_) async => 'global-tok');
      final globalSession = CrashlyticsBridgeSession(
        bridgeClient: client,
        ownsBridgeClient: false,
        hasConfiguredBridge: true,
        app: secApp,
        explicitAppCheck: null,
      );
      expect(await globalSession.resolveAppCheckToken(), equals('global-tok'));
      FirebaseAppCheckPlatform.instance =
          MethodChannelFirebaseAppCheck(app: secApp);
      expect(await globalSession.resolveAppCheckToken(), isNull);
      await globalSession.dispose();
    },
  );

  test(
    'LocalCrashlyticsStore.clear resets all fields and checkForUnsentReports '
    'ignores non-numeric, fractional, or non-positive counts',
    () async {
      final store = LocalCrashlyticsStore()
        ..collectionOverride = false
        ..userId = 'users/u-1'
        ..didCrashOnPreviousExecution = true;
      store.putCustomKey('item', 'items/item-1');
      store.addLog('crumb-1', 100);
      for (final deferred in const <bool>[false, true]) {
        store.recordReport(
          appId: 'items-app',
          name: 'StateError',
          message: 'err-$deferred',
          stack: '#0 main',
          code: null,
          cause: null,
          fatal: deferred,
          attributes: const <String, Object?>{'doc': 'docs/d-1'},
          breadcrumbsSnapshot: List<CrashlyticsBreadcrumb>.of(store.breadcrumbs),
          timestampMs: 200,
          deferred: deferred,
        );
      }
      store.clear();
      expect(store.collectionOverride, isNull);
      expect(store.userId, isNull);
      expect(store.didCrashOnPreviousExecution, isFalse);
      expect(store.customKeys, isEmpty);
      expect(store.breadcrumbs, isEmpty);
      expect(store.logs, isEmpty);
      expect(store.reports, isEmpty);
      expect(store.unsentReports, isEmpty);

      store.recordReport(
        appId: 'items-app',
        name: 'StateError',
        message: 'after-clear',
        stack: '#0 main',
        code: null,
        cause: null,
        fatal: false,
        attributes: const <String, Object?>{},
        breadcrumbsSnapshot: const <CrashlyticsBreadcrumb>[],
        timestampMs: 300,
        deferred: false,
      );
      expect(store.reports.single.reportId, equals('crash-1'));

      Object? nextCount;
      final host = _UnitWireHost()
        ..responder = (_) => <String, dynamic>{
              'ok': true,
              'value': <String, dynamic>{'count': nextCount},
            };
      final client = host.createClient();
      addTearDown(client.disconnect);
      await client.connect();
      final crash = FirebaseCrashlytics.instanceFor(bridgeClient: client);
      for (final (raw, expected) in const <(Object?, bool)>[
        ('bad', false),
        (null, false),
        (0, false),
        (-1, false),
        (0.5, false),
        (1, true),
        (2.0, true),
      ]) {
        nextCount = raw;
        expect(await crash.checkForUnsentReports(), equals(expected));
      }
    },
  );
}
