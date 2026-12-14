import 'dart:async';

import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_app_check.dart';

import '../helpers/fake_bridge.dart';
import 'app_check_live_host_fixture.dart';

const String _appId = '1:424242424242:android:unitlifecycle';
const String _projectId = 'demo-appcheck-lifecycle';
const int _hourMs = 3600 * 1000;
const int _fiveMinMs = 5 * 60 * 1000;

class _PendingOp {
  final String id;
  final Map<String, dynamic> op;
  final FakeSocket socket;

  const _PendingOp({
    required this.id,
    required this.op,
    required this.socket,
  });

  void replyToken(String token, int expireTimeMillis) {
    socket.deliver(<String, dynamic>{
      'type': 'worker-res',
      'id': id,
      'ok': true,
      'value': <String, dynamic>{
        'token': token,
        'expireTimeMillis': expireTimeMillis,
      },
    });
  }

  void replyError(String code, String message) {
    socket.deliver(<String, dynamic>{
      'type': 'worker-res',
      'id': id,
      'ok': false,
      'error': <String, dynamic>{'code': code, 'message': message},
    });
  }
}

void main() {
  late FakeBridge fakeBridge;
  late PyricBridgeClient client;
  late FirebaseApp app;
  late List<_PendingOp> pendingStandard;
  late List<_PendingOp> pendingLimited;
  late int nowMillis;

  setUp(() async {
    nowMillis = 1700000000000;
    pendingStandard = <_PendingOp>[];
    pendingLimited = <_PendingOp>[];
    Firebase.delegatePackingProperty = null;
    FirebasePlatform.instance = LiveAppCheckFirebasePlatform();
    app = await initLiveAppCheckApp(appId: _appId, projectId: _projectId);

    fakeBridge = FakeBridge();
    fakeBridge.onFrame = (frame) {
      if (frame['type'] != 'worker-op') return;
      final op = Map<String, dynamic>.from(frame['op'] as Map);
      final entry = _PendingOp(
        id: frame['id'] as String,
        op: op,
        socket: fakeBridge.current,
      );
      if (op['method'] == 'appCheck.getToken') {
        pendingStandard.add(entry);
      } else if (op['method'] == 'appCheck.getLimitedUseToken') {
        pendingLimited.add(entry);
      }
    };
    client = PyricBridgeClient(
      uri: Uri.parse('ws://127.0.0.1:4400/__pyric/sandbox'),
      channelFactory: fakeBridge.connect,
    );
  });

  tearDown(() async {
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
    await client.disconnect();
  });

  PyricFirebaseAppCheckPlatform makePlatform({bool autoRefresh = false}) {
    return PyricFirebaseAppCheckPlatform(
      appInstance: app,
      bridgeClient: client,
      isTokenAutoRefreshEnabled: autoRefresh,
      clockMillis: () => nowMillis,
    );
  }

  group('App Check token lifecycle and coalescing', () {
    test('coalesces pre-connect getToken(false) and getTokenResult(false) onto one connect and one op', () async {
      final appCheck = makePlatform();
      final emitted = <String?>[];
      final sub = appCheck.onTokenChange.listen(emitted.add);
      try {
        await appCheck.activate(providerAndroid: const AndroidPlayIntegrityProvider());
        expect(client.isConnected, isFalse);

        final f1 = appCheck.getToken(false);
        final f2 = appCheck.getToken(false);
        final f3 = appCheck.getTokenResult(false);
        final f4 = appCheck.getTokenResult(false);

        await until(() => pendingStandard.length == 1);
        await settle();
        expect(fakeBridge.connectCalls, equals(1));
        expect(pendingStandard.length, equals(1));
        expect(pendingStandard[0].op['forceRefresh'], isFalse);

        final exp1 = nowMillis + _hourMs;
        pendingStandard[0].replyToken('jwt-1', exp1);

        expect(await f1, equals('jwt-1'));
        expect(await f2, equals('jwt-1'));
        final r3 = await f3;
        final r4 = await f4;
        expect(r3?.token, equals('jwt-1'));
        expect(r3?.expirationTime, equals(DateTime.fromMillisecondsSinceEpoch(exp1)));
        expect(r3?.expirationTime?.isUtc, isFalse);
        expect(r4?.token, equals('jwt-1'));

        // 1 ms before the 5-minute buffer remains a cache hit.
        nowMillis = exp1 - _fiveMinMs - 1;
        expect(await appCheck.getToken(false), equals('jwt-1'));
        expect((await appCheck.getTokenResult(false))?.token, equals('jwt-1'));
        expect(pendingStandard.length, equals(1));

        // Exact 5-minute boundary coalesces callers into one forced wire refresh.
        nowMillis = exp1 - _fiveMinMs;
        final b1 = appCheck.getToken(false);
        final b2 = appCheck.getTokenResult(false);
        await until(() => pendingStandard.length == 2);
        await settle();
        expect(pendingStandard.length, equals(2));
        expect(pendingStandard[1].op['forceRefresh'], isTrue);

        final exp2 = nowMillis + _hourMs;
        pendingStandard[1].replyToken('jwt-2', exp2);
        expect(await b1, equals('jwt-2'));
        expect((await b2)?.expirationTime, equals(DateTime.fromMillisecondsSinceEpoch(exp2)));

        await settle();
        expect(emitted, equals(<String?>['jwt-1', 'jwt-2']));
      } finally {
        await sub.cancel();
        await appCheck.dispose();
      }
    });

    test('fans out failure to coalesced callers and clears in-flight state for retry', () async {
      await client.connect();
      final appCheck = makePlatform();
      final emitted = <String?>[];
      final sub = appCheck.onTokenChange.listen(emitted.add);
      try {
        final f1 = appCheck.getToken(false);
        final f2 = appCheck.getToken(false);
        final f3 = appCheck.getTokenResult(false);
        final checks = <Future<void>>[
          expectLater(f1, throwsA(isAppCheckFirebaseError('throttled'))),
          expectLater(f2, throwsA(isAppCheckFirebaseError('throttled'))),
          expectLater(f3, throwsA(isAppCheckFirebaseError('throttled'))),
        ];
        await until(() => pendingStandard.length == 1);
        expect(pendingStandard.length, equals(1));
        pendingStandard[0].replyError('appCheck/throttled', 'slow down');
        await Future.wait(checks);

        await settle();
        expect(emitted, isEmpty);

        final retry1 = appCheck.getToken(false);
        final retry2 = appCheck.getToken(false);
        await until(() => pendingStandard.length == 2);
        expect(pendingStandard.length, equals(2));
        pendingStandard[1].replyToken('jwt-recovered', nowMillis + _hourMs);
        expect(await Future.wait(<Future<String?>>[retry1, retry2]),
            equals(<String?>['jwt-recovered', 'jwt-recovered']));
        await settle();
        expect(emitted, equals(<String?>['jwt-recovered']));
      } finally {
        await sub.cancel();
        await appCheck.dispose();
      }
    });

    test('coalesces getToken(false) onto an in-flight getToken(true) on cold and inside-buffer cache', () async {
      await client.connect();
      final appCheck = makePlatform();
      final emitted = <String?>[];
      final sub = appCheck.onTokenChange.listen(emitted.add);
      try {
        final forcedCold = appCheck.getToken(true);
        await until(() => pendingStandard.length == 1);
        final joinedCold = appCheck.getToken(false);
        final joinedResult = appCheck.getTokenResult(false);
        await settle();
        expect(pendingStandard.length, equals(1));
        expect(pendingStandard[0].op['forceRefresh'], isTrue);

        final exp1 = nowMillis + _hourMs;
        pendingStandard[0].replyToken('jwt-forced-1', exp1);
        expect(await forcedCold, equals('jwt-forced-1'));
        expect(await joinedCold, equals('jwt-forced-1'));
        expect((await joinedResult)?.token, equals('jwt-forced-1'));
        expect(await appCheck.getToken(false), equals('jwt-forced-1'));
        expect(pendingStandard.length, equals(1));

        // While fresh, getToken(false) returns cached token immediately during getTokenResult(true).
        final forcedFresh = appCheck.getTokenResult(true);
        await until(() => pendingStandard.length == 2);
        expect(await appCheck.getToken(false), equals('jwt-forced-1'));
        expect(pendingStandard.length, equals(2));

        final exp2 = nowMillis + _hourMs + 1000;
        pendingStandard[1].replyToken('jwt-forced-2', exp2);
        final forcedFreshRes = await forcedFresh;
        expect(forcedFreshRes?.token, equals('jwt-forced-2'));
        expect(forcedFreshRes?.expirationTime, equals(DateTime.fromMillisecondsSinceEpoch(exp2)));
        expect(await appCheck.getToken(false), equals('jwt-forced-2'));

        // Inside the 5-minute buffer, getToken(false) joins an in-flight getTokenResult(true).
        nowMillis = exp2 - _fiveMinMs;
        final forcedStale = appCheck.getTokenResult(true);
        await until(() => pendingStandard.length == 3);
        final joinedStale = appCheck.getToken(false);
        await settle();
        expect(pendingStandard.length, equals(3));

        final exp3 = nowMillis + _hourMs;
        pendingStandard[2].replyToken('jwt-forced-3', exp3);
        expect((await forcedStale)?.token, equals('jwt-forced-3'));
        expect(await joinedStale, equals('jwt-forced-3'));

        await settle();
        expect(emitted, equals(<String?>['jwt-forced-1', 'jwt-forced-2', 'jwt-forced-3']));
      } finally {
        await sub.cancel();
        await appCheck.dispose();
      }
    });

    test('attaches later getToken(false) to newer in-flight getToken(true) and ignores stale reply', () async {
      await client.connect();
      final appCheck = makePlatform();
      final emitted = <String?>[];
      final sub = appCheck.onTokenChange.listen(emitted.add);
      try {
        final slow = appCheck.getToken(false);
        await until(() => pendingStandard.length == 1);

        final forced = appCheck.getToken(true);
        await until(() => pendingStandard.length == 2);

        final follower = appCheck.getToken(false);
        await settle();
        expect(pendingStandard.length, equals(2));

        var slowDone = false;
        unawaited(slow.then((_) => slowDone = true, onError: (_) {}));

        pendingStandard[1].replyToken('jwt-new', nowMillis + _hourMs);
        expect(await forced, equals('jwt-new'));
        expect(
          await follower.timeout(const Duration(seconds: 2)),
          equals('jwt-new'),
        );
        expect(slowDone, isFalse);

        pendingStandard[0].replyToken('jwt-stale', nowMillis + _hourMs);
        expect(await slow, equals('jwt-stale'));
        expect(await appCheck.getToken(false), equals('jwt-new'));
        expect(pendingStandard.length, equals(2));

        await settle();
        expect(emitted, equals(<String?>['jwt-new']));
      } finally {
        await sub.cancel();
        await appCheck.dispose();
      }
    });

    test('keeps earlier succeeding mint when a later overlapping forceRefresh fails, while dropping pre-activate mints', () async {
      await client.connect();
      final appCheck = makePlatform();
      final emitted = <String?>[];
      final sub = appCheck.onTokenChange.listen(emitted.add);
      try {
        await appCheck.activate(providerAndroid: const AndroidDebugProvider());

        // Case 1: seq 2 fails before seq 1 resolves.
        final first = appCheck.getToken(true);
        await until(() => pendingStandard.length == 1);
        final second = appCheck.getToken(true);
        await until(() => pendingStandard.length == 2);
        final secondCheck = expectLater(second, throwsA(isAppCheckFirebaseError('throttled')));
        pendingStandard[1].replyError('appCheck/throttled', 'rate limited');
        await secondCheck;

        pendingStandard[0].replyToken('jwt-first-ok', nowMillis + _hourMs);
        expect(await first, equals('jwt-first-ok'));
        expect(await appCheck.getToken(false).timeout(const Duration(seconds: 2)), equals('jwt-first-ok'));
        expect(pendingStandard.length, equals(2));

        // Case 2: seq 3 resolves before seq 4 fails.
        final third = appCheck.getToken(true);
        await until(() => pendingStandard.length == 3);
        final fourth = appCheck.getToken(true);
        await until(() => pendingStandard.length == 4);
        final fourthCheck = expectLater(fourth, throwsA(isAppCheckFirebaseError('throttled')));
        pendingStandard[2].replyToken('jwt-third-ok', nowMillis + _hourMs);
        expect(await third, equals('jwt-third-ok'));
        pendingStandard[3].replyError('appCheck/throttled', 'rate limited');
        await fourthCheck;
        expect(await appCheck.getToken(false).timeout(const Duration(seconds: 2)), equals('jwt-third-ok'));
        expect(pendingStandard.length, equals(4));

        // Case 3: activate() config change still discards an in-flight pre-change mint.
        final preSwitch = appCheck.getToken(true);
        await until(() => pendingStandard.length == 5);
        await appCheck.activate(providerAndroid: const AndroidPlayIntegrityProvider());
        pendingStandard[4].replyToken('jwt-old-provider', nowMillis + _hourMs);
        expect(await preSwitch, equals('jwt-old-provider'));

        final postSwitch = appCheck.getToken(false);
        await until(() => pendingStandard.length == 6);
        expect(pendingStandard[5].op['provider'], equals('play-integrity'));
        expect(pendingStandard[5].op['forceRefresh'], isTrue);
        pendingStandard[5].replyToken('jwt-new-provider', nowMillis + _hourMs);
        expect(await postSwitch, equals('jwt-new-provider'));

        await settle();
        expect(emitted, equals(<String?>['jwt-first-ok', 'jwt-third-ok', 'jwt-new-provider']));
      } finally {
        await sub.cancel();
        await appCheck.dispose();
      }
    });

    test('coalesces getToken(false) with an in-flight proactive auto-refresh and skips duplicate timer mint', () async {
      await client.connect();
      final appCheck = makePlatform(autoRefresh: true);
      final emitted = <String?>[];
      final sub = appCheck.onTokenChange.listen(emitted.add);
      try {
        final initial = appCheck.getToken(false);
        await until(() => pendingStandard.length == 1);
        final exp1 = nowMillis + _fiveMinMs + 25;
        pendingStandard[0].replyToken('jwt-auto-1', exp1);
        expect(await initial, equals('jwt-auto-1'));

        // Wait for proactive timer to start op #2, then call getToken(false) inside the buffer.
        await until(() => pendingStandard.length == 2);
        nowMillis = exp1 - _fiveMinMs;
        final joined = appCheck.getToken(false);
        await settle();
        expect(pendingStandard.length, equals(2));

        final exp2 = nowMillis + _fiveMinMs + 25;
        pendingStandard[1].replyToken('jwt-auto-2', exp2);
        expect(await joined, equals('jwt-auto-2'));

        // Start getToken(false) inside the buffer before the next 25 ms timer fires.
        nowMillis = exp2 - _fiveMinMs;
        final manual = appCheck.getToken(false);
        await until(() => pendingStandard.length == 3);
        await Future<void>.delayed(const Duration(milliseconds: 60));
        expect(pendingStandard.length, equals(3));

        pendingStandard[2].replyToken('jwt-auto-3', nowMillis + _hourMs);
        expect(await manual, equals('jwt-auto-3'));

        await settle();
        expect(emitted, equals(<String?>['jwt-auto-1', 'jwt-auto-2', 'jwt-auto-3']));
      } finally {
        await sub.cancel();
        await appCheck.dispose();
      }
    });

    test('never coalesces getLimitedUseToken and isolates it from cold, in-flight, and cached standard tokens', () async {
      await client.connect();
      final appCheck = makePlatform();
      final emitted = <String?>[];
      final sub = appCheck.onTokenChange.listen(emitted.add);
      try {
        final coldLimited = appCheck.getLimitedUseToken();
        await until(() => pendingLimited.length == 1);
        expect(pendingLimited[0].op.containsKey('forceRefresh'), isFalse);
        pendingLimited[0].replyToken('lim-cold', nowMillis + _fiveMinMs);
        expect(await coldLimited, equals('lim-cold'));
        await settle();
        expect(emitted, isEmpty);

        // Concurrent limited-use calls alongside an in-flight standard mint.
        final std = appCheck.getToken(false);
        final l1 = appCheck.getLimitedUseToken();
        final l2 = appCheck.getLimitedUseToken();
        final l3 = appCheck.getLimitedUseToken();
        await until(() => pendingStandard.length == 1 && pendingLimited.length == 4);

        pendingLimited[1].replyToken('lim-1', nowMillis + _fiveMinMs);
        pendingLimited[2].replyToken('lim-2', nowMillis + _fiveMinMs);
        pendingLimited[3].replyToken('lim-3', nowMillis + _fiveMinMs);
        expect(await Future.wait(<Future<String>>[l1, l2, l3]),
            equals(<String>['lim-1', 'lim-2', 'lim-3']));

        pendingStandard[0].replyToken('std-1', nowMillis + _hourMs);
        expect(await std, equals('std-1'));

        // Failed limited-use request does not disturb the cached standard token.
        final failedLimited = appCheck.getLimitedUseToken();
        final failCheck = expectLater(failedLimited, throwsA(isAppCheckFirebaseError('throttled')));
        await until(() => pendingLimited.length == 5);
        pendingLimited[4].replyError('appCheck/throttled', 'denied');
        await failCheck;

        expect(await appCheck.getToken(false), equals('std-1'));
        expect(pendingStandard.length, equals(1));
        await settle();
        expect(emitted, equals(<String?>['std-1']));
      } finally {
        await sub.cancel();
        await appCheck.dispose();
      }
    });
  });
}
