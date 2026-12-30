import 'dart:async';

import 'package:firebase_app_check_platform_interface/firebase_app_check_platform_interface.dart';
import 'package:firebase_core/firebase_core.dart' show Firebase;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_crashlytics.dart';

import '../helpers/fake_bridge.dart';

class _UnitFirebasePlatform extends FirebasePlatform {
  final Map<String, FirebaseAppPlatform> _apps =
      <String, FirebaseAppPlatform>{};

  @override
  List<FirebaseAppPlatform> get apps => _apps.values.toList();

  @override
  Future<FirebaseAppPlatform> initializeApp({
    String? name,
    FirebaseOptions? options,
  }) async {
    final appName = name ?? defaultFirebaseAppName;
    final app = FirebaseAppPlatform(
      appName,
      options ??
          const FirebaseOptions(
            apiKey: 'demo-crashlytics-key',
            appId: '1:888888888888:android:crashlyticsbcunit',
            messagingSenderId: '888888888888',
            projectId: 'demo-crashlytics-unit',
          ),
    );
    _apps[appName] = app;
    return app;
  }

  @override
  FirebaseAppPlatform app([String name = defaultFirebaseAppName]) {
    final existing = _apps[name];
    if (existing != null) {
      return existing;
    }
    throw StateError('Missing Firebase app $name');
  }
}

class _GatedAppCheck extends FirebaseAppCheckPlatform {
  _GatedAppCheck(this.firstGate) : super();

  final Completer<String> firstGate;
  int calls = 0;

  @override
  Future<String?> getToken([bool forceRefresh = false]) {
    calls += 1;
    if (calls == 1) {
      return firstGate.future;
    }
    return Future<String?>.value('tok-$calls');
  }
}

class _ScriptedWireHost {
  _ScriptedWireHost() {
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
        'value': <String, dynamic>{},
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
  setUp(() async {
    Firebase.delegatePackingProperty = null;
    FirebasePlatform.instance = _UnitFirebasePlatform();
    await Firebase.initializeApp();
  });

  tearDown(() async {
    await FirebaseCrashlytics.clearInstancesForTest();
  });

  test(
    'failed queued mutations stay atomic, do not poison later ops, and leave '
    'the 64th custom-key slot available',
    () async {
      final host = _ScriptedWireHost();
      host.shouldFail = (op) {
        if (op['method'] == 'crashlytics.log' && op['message'] == 'drop-log') {
          return true;
        }
        if (op['method'] == 'crashlytics.setCustomKeys') {
          final keys = op['keys'] as Map;
          return keys.containsKey('k-fail');
        }
        return false;
      };
      final client = host.createClient();
      addTearDown(client.disconnect);
      await client.connect();

      final crash = FirebaseCrashlytics.instanceFor(bridgeClient: client);
      await crash.setCustomKeysAndValues(<String, Object?>{
        for (var i = 0; i < maxCrashlyticsCustomKeys - 1; i++) 'k-$i': i,
      });

      final fFailLog = crash.log('drop-log');
      final fOkLog = crash.log('keep-log');
      final fFailKey = crash.setCustomKey('k-fail', 'no');
      final fOkKey = crash.setCustomKey('k-63', 'yes');
      final fOverKey = crash.setCustomKey('k-64', 'ignored');
      final fRec = crash.recordError(StateError('after'), StackTrace.current);

      final expectFailLog = expectLater(fFailLog, throwsA(isA<FirebaseException>()));
      final expectFailKey = expectLater(fFailKey, throwsA(isA<FirebaseException>()));
      await Future.wait<void>([
        expectFailLog,
        expectFailKey,
        fOkLog,
        fOkKey,
        fOverKey,
        fRec,
      ]);

      final recOp = host.ops.lastWhere(
        (op) => op['method'] == 'crashlytics.recordError',
      );
      final crumbs = (recOp['breadcrumbs'] as List)
          .cast<Map<dynamic, dynamic>>()
          .map((c) => c['message'])
          .toList();
      expect(crumbs, equals(<Object?>['keep-log']));

      final attrs = Map<String, dynamic>.from(recOp['attributes'] as Map);
      expect(attrs, hasLength(maxCrashlyticsCustomKeys));
      expect(attrs.containsKey('k-fail'), isFalse);
      expect(attrs['k-63'], equals('yes'));
      expect(attrs.containsKey('k-64'), isFalse);

      final sentKeys = host.ops
          .where((op) => op['method'] == 'crashlytics.setCustomKeys')
          .expand((op) => (op['keys'] as Map).keys)
          .toList();
      expect(sentKeys, isNot(contains('k-64')));
    },
  );

  test(
    'ArgumentError rejects immediately ahead of a blocked op and emits no frame',
    () async {
      final host = _ScriptedWireHost()..holdFirstOp = Completer<void>();
      final client = host.createClient();
      addTearDown(client.disconnect);
      await client.connect();

      final crash = FirebaseCrashlytics.instanceFor(bridgeClient: client);
      final blocked = crash.log('held');

      await expectLater(
        crash.setCustomKey('   ', 'bad'),
        throwsArgumentError,
      );
      await expectLater(
        crash.setCustomKeysAndValues(<String, Object?>{
          'ok': 1,
          'bad': <int>[2],
        }),
        throwsArgumentError,
      );

      expect(
        host.ops.where((op) => op['method'] == 'crashlytics.setCustomKeys'),
        isEmpty,
      );

      host.holdFirstOp!.complete();
      await blocked;
      expect(host.ops.map((op) => op['method']), equals(['crashlytics.log']));
    },
  );

  test(
    'empty recordError sends explicit empty breadcrumbs and crash() waits '
    'behind a queued log across gated App Check resolution',
    () async {
      final gate = Completer<String>();
      final appCheck = _GatedAppCheck(gate);
      final host = _ScriptedWireHost();
      final client = host.createClient();
      addTearDown(client.disconnect);
      await client.connect();

      final crash = FirebaseCrashlytics.instanceFor(
        bridgeClient: client,
        appCheck: appCheck,
      );
      final fEmpty = crash.recordError(StateError('empty'), StackTrace.current);
      final fLog = crash.log('before-crash');
      expect(() => crash.crash(), throwsA(isA<CrashlyticsSimulatedCrashError>()));
      final fFlush = crash.flush();

      await pumpEventQueue();
      expect(host.ops, isEmpty);

      gate.complete('tok-1');
      await Future.wait([fEmpty, fLog, fFlush]);

      expect(
        host.ops.map((op) => op['method']).toList(),
        equals(<String>[
          'crashlytics.recordError',
          'crashlytics.log',
          'crashlytics.recordError',
          'crashlytics.flush',
        ]),
      );
      expect(host.ops[0]['breadcrumbs'], equals(<Object?>[]));
      final crashCrumbs = (host.ops[2]['breadcrumbs'] as List)
          .cast<Map<dynamic, dynamic>>()
          .map((c) => c['message'])
          .toList();
      expect(crashCrumbs, equals(<Object?>['before-crash']));
    },
  );
}
