import 'dart:async';

import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_app_check.dart';

import '../helpers/fake_bridge.dart';
import 'app_check_live_host_fixture.dart';

const String _primaryAppId = '1:424242424242:android:unitstream';
const String _secondaryAppId = '1:424242424242:ios:unitstreamios';
const String _projectId = 'demo-appcheck-streams';
const int _hourMs = 3600 * 1000;
const int _fiveMinMs = 5 * 60 * 1000;
const int _maxTimerMs = 2147483647;
const int _maxDateTimeMs = 8640000000000000;
const Duration _opTimeoutSentinel = Duration(seconds: 77);
const Duration _attachTimeoutSentinel = Duration(seconds: 73);

class _PendingOp {
  final String id;
  final Map<String, dynamic> op;
  final FakeSocket socket;

  const _PendingOp(this.id, this.op, this.socket);

  void replyToken(String token, int expireTimeMillis) {
    socket.deliver(<String, dynamic>{
      'type': 'worker-res',
      'id': id,
      'ok': true,
      'value': <String, dynamic>{'token': token, 'expireTimeMillis': expireTimeMillis},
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

AppCheckTimerRecorder _makeRecorder() {
  return AppCheckTimerRecorder(
    shouldCapture: (d) => d != _opTimeoutSentinel && d != _attachTimeoutSentinel,
  );
}

void main() {
  late FakeBridge fakeBridge;
  late PyricBridgeClient client;
  late FirebaseApp primaryApp;
  late FirebaseApp secondaryApp;
  late List<_PendingOp> pendingStandard;
  late List<_PendingOp> pendingLimited;
  late int nowMillis;

  setUp(() async {
    nowMillis = 1700000000000;
    pendingStandard = <_PendingOp>[];
    pendingLimited = <_PendingOp>[];
    Firebase.delegatePackingProperty = null;
    FirebasePlatform.instance = LiveAppCheckFirebasePlatform();
    primaryApp = await initLiveAppCheckApp(appId: _primaryAppId, projectId: _projectId);
    secondaryApp = await initLiveAppCheckApp(
      name: 'secondary',
      appId: _secondaryAppId,
      projectId: _projectId,
    );

    fakeBridge = FakeBridge();
    fakeBridge.onFrame = (frame) {
      if (frame['type'] != 'worker-op') return;
      final op = Map<String, dynamic>.from(frame['op'] as Map);
      final entry = _PendingOp(frame['id'] as String, op, fakeBridge.current);
      if (op['method'] == 'appCheck.getToken') {
        pendingStandard.add(entry);
      } else if (op['method'] == 'appCheck.getLimitedUseToken') {
        pendingLimited.add(entry);
      }
    };
    client = PyricBridgeClient(
      uri: Uri.parse('ws://127.0.0.1:4400/__pyric/sandbox'),
      channelFactory: fakeBridge.connect,
      defaultOpTimeout: _opTimeoutSentinel,
      attachTimeout: _attachTimeoutSentinel,
    );
    await client.connect();
  });

  tearDown(() async {
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
    await client.disconnect();
  });

  PyricFirebaseAppCheckPlatform makePlatform({FirebaseApp? app, bool autoRefresh = true}) {
    return PyricFirebaseAppCheckPlatform(
      appInstance: app ?? primaryApp,
      bridgeClient: client,
      isTokenAutoRefreshEnabled: autoRefresh,
      clockMillis: () => nowMillis,
    );
  }

  Future<void> drain() => flushMicrotasks(8);

  group('App Check onTokenChange and proactive auto-refresh', () {
    test('broadcasts distinct standard tokens across listeners, suppresses duplicates and limited-use, and closes cleanly while paused', () async {
      final recorder = _makeRecorder();
      await recorder.run(() async {
        final appCheck = makePlatform(autoRefresh: true);
        final other = makePlatform(app: secondaryApp, autoRefresh: false);
        expect(appCheck.onTokenChange.isBroadcast, isTrue);

        final a = <String?>[];
        final b = <String?>[];
        final otherEvents = <String?>[];
        final subA = appCheck.onTokenChange.listen(a.add);
        final subB = appCheck.onTokenChange.listen(b.add);
        final subOther = other.onTokenChange.listen(otherEvents.add);
        StreamSubscription<String?>? subC;
        try {
          // Cold limited-use token does not emit or arm a refresh timer.
          final limCold = appCheck.getLimitedUseToken();
          await drain();
          pendingLimited[0].replyToken('lim-1', nowMillis + _fiveMinMs);
          expect(await limCold, equals('lim-1'));
          await drain();
          expect(a, isEmpty);
          expect(recorder.active, isEmpty);

          // Cold getTokenResult(false) emits to both listeners and arms 55m timer.
          final r1 = appCheck.getTokenResult(false);
          await drain();
          final exp1 = nowMillis + _hourMs;
          pendingStandard[0].replyToken('jwt-1', exp1);
          expect((await r1)?.token, equals('jwt-1'));
          await drain();
          expect(a, equals(<String?>['jwt-1']));
          expect(b, equals(<String?>['jwt-1']));
          final firstTimer = recorder.singleActive;
          expect(firstTimer.duration.inMilliseconds, equals(_hourMs - _fiveMinMs));

          // Cached reads and warm limited-use calls neither emit nor replace the timer.
          expect(await appCheck.getToken(false), equals('jwt-1'));
          expect((await appCheck.getTokenResult(false))?.token, equals('jwt-1'));
          final limWarm = appCheck.getLimitedUseToken();
          await drain();
          pendingLimited[1].replyToken('lim-2', nowMillis + _fiveMinMs);
          expect(await limWarm, equals('lim-2'));
          await drain();
          expect(identical(recorder.singleActive, firstTimer), isTrue);
          expect(a, equals(<String?>['jwt-1']));

          // Identical JWT from wire is suppressed on onTokenChange, yet updates expiry and timer.
          final dup = appCheck.getTokenResult(true);
          await drain();
          final exp1Extended = exp1 + 120000;
          pendingStandard[1].replyToken('jwt-1', exp1Extended);
          final dupRes = await dup;
          expect(dupRes?.token, equals('jwt-1'));
          expect(dupRes?.expirationTime, equals(DateTime.fromMillisecondsSinceEpoch(exp1Extended)));
          await drain();
          expect(a, equals(<String?>['jwt-1']));
          expect(b, equals(<String?>['jwt-1']));
          expect(firstTimer.isCancelled, isTrue);
          final extendedTimer = recorder.singleActive;
          expect(extendedTimer.duration.inMilliseconds, equals(_hourMs + 120000 - _fiveMinMs));

          // Cancelling one listener keeps the sibling receiving; auto-refresh emits to it.
          await subA.cancel();
          nowMillis = exp1Extended - _fiveMinMs;
          extendedTimer.fire();
          await drain();
          expect(pendingStandard.length, equals(3));
          expect(pendingStandard[2].op['forceRefresh'], isTrue);
          pendingStandard[2].replyToken('jwt-2', nowMillis + _hourMs);
          await drain();
          expect(a, equals(<String?>['jwt-1']));
          expect(b, equals(<String?>['jwt-1', 'jwt-2']));

          // Unobserved mint is not replayed to a late subscriber.
          await subB.cancel();
          final f3 = appCheck.getToken(true);
          await drain();
          pendingStandard[3].replyToken('jwt-3', nowMillis + _hourMs);
          expect(await f3, equals('jwt-3'));
          await drain();

          final c = <String?>[];
          var cDone = false;
          subC = appCheck.onTokenChange.listen(c.add, onDone: () => cDone = true);
          await drain();
          expect(c, isEmpty);

          final f4 = appCheck.getToken(true);
          await drain();
          pendingStandard[4].replyToken('jwt-4', nowMillis + _hourMs);
          expect(await f4, equals('jwt-4'));
          await drain();
          expect(c, equals(<String?>['jwt-4']));

          // Secondary app stream stays isolated.
          final fo = other.getToken(false);
          await drain();
          pendingStandard[5].replyToken('jwt-other', nowMillis + _hourMs);
          expect(await fo, equals('jwt-other'));
          await drain();
          expect(otherEvents, equals(<String?>['jwt-other']));
          expect(c, equals(<String?>['jwt-4']));

          // Disposing while subC is paused still closes unpaused listeners immediately and subC on resume.
          var dDone = false;
          final subD = appCheck.onTokenChange.listen((_) {}, onDone: () => dDone = true);
          subC.pause();
          await appCheck.dispose();
          expect(recorder.active, isEmpty);
          expect(dDone, isTrue);
          expect(cDone, isFalse);
          subC.resume();
          await drain();
          expect(cDone, isTrue);
          await subD.cancel();
        } finally {
          await subA.cancel();
          await subB.cancel();
          await subC?.cancel();
          await subOther.cancel();
          await appCheck.dispose();
          await other.dispose();
        }
      });
    });

    test('schedules exact 5-minute buffer, avoids boundary cliff and dropped expired tokens on re-enable, and prevents short-TTL storms', () async {
      final recorder = _makeRecorder();
      await recorder.run(() async {
        final appCheck = makePlatform(autoRefresh: false);
        try {
          final f1 = appCheck.getToken(false);
          await drain();
          final exp1 = nowMillis + _hourMs;
          pendingStandard[0].replyToken('jwt-1', exp1);
          await f1;
          expect(recorder.active, isEmpty);

          // 1 ms before the 5-minute buffer schedules 1 ms.
          nowMillis = exp1 - _fiveMinMs - 1;
          await appCheck.setTokenAutoRefreshEnabled(true);
          expect(recorder.singleActive.duration.inMilliseconds, equals(1));

          // Exact 5-minute boundary, inside buffer, and past expiry all schedule immediately (0 ms).
          for (final sampleNow in <int>[exp1 - _fiveMinMs, exp1 - 120000, exp1, exp1 + 60000]) {
            await appCheck.setTokenAutoRefreshEnabled(false);
            expect(recorder.active, isEmpty);
            nowMillis = sampleNow;
            await appCheck.setTokenAutoRefreshEnabled(true);
            expect(
              recorder.singleActive.duration.inMilliseconds,
              equals(0),
              reason: 'Expected immediate renewal at offset ${sampleNow - exp1}ms',
            );
          }

          // If a clock-skewed host replies with an already-expired token, no 0 ms storm is scheduled.
          recorder.singleActive.fire();
          await drain();
          expect(pendingStandard.length, equals(2));
          pendingStandard[1].replyToken('jwt-expired-at-receipt', nowMillis);
          await drain();
          expect(recorder.active, isEmpty);

          // A short-lived token (20 s TTL at receipt) schedules half-life (10 s), and tiny TTL floors at 50 ms.
          final fShort = appCheck.getToken(true);
          await drain();
          pendingStandard[2].replyToken('jwt-short', nowMillis + 20000);
          await fShort;
          expect(recorder.singleActive.duration.inMilliseconds, equals(10000));

          final fTiny = appCheck.getToken(true);
          await drain();
          pendingStandard[3].replyToken('jwt-tiny', nowMillis + 20);
          await fTiny;
          expect(recorder.singleActive.duration.inMilliseconds, equals(50));

          // Clock stepping backward after receiving a skewed token targets exp - 5m cleanly.
          final fSkew = appCheck.getToken(true);
          await drain();
          final skewExp = nowMillis + 100000;
          pendingStandard[4].replyToken('jwt-skew', skewExp);
          await fSkew;
          nowMillis = skewExp - _hourMs;
          await appCheck.setTokenAutoRefreshEnabled(true);
          expect(recorder.singleActive.duration.inMilliseconds, equals(_hourMs - _fiveMinMs));

          // A failing manual forceRefresh while fresh preserves the pending timer.
          final preserved = recorder.singleActive;
          final failing = appCheck.getToken(true);
          final failCheck = expectLater(failing, throwsA(isAppCheckFirebaseError('throttled')));
          await drain();
          pendingStandard[5].replyError('appCheck/throttled', 'slow down');
          await failCheck;
          expect(identical(recorder.singleActive, preserved), isTrue);
        } finally {
          await appCheck.dispose();
        }
      });
    });

    test('clamps far-future timer delays to signed 32-bit max and re-arms without premature minting', () async {
      final recorder = _makeRecorder();
      await recorder.run(() async {
        final appCheck = makePlatform(autoRefresh: true);
        try {
          final f1 = appCheck.getToken(false);
          await drain();
          const totalDelayMs = 3000000000;
          final exp1 = nowMillis + totalDelayMs + _fiveMinMs;
          pendingStandard[0].replyToken('jwt-far', exp1);
          await f1;

          final first = recorder.singleActive;
          expect(first.duration.inMilliseconds, equals(_maxTimerMs));

          // Firing the clamped chunk early re-arms for the remainder without calling the bridge.
          nowMillis += _maxTimerMs;
          first.fire();
          await drain();
          expect(pendingStandard.length, equals(1));
          final remainder = recorder.singleActive;
          expect(remainder.duration.inMilliseconds, equals(totalDelayMs - _maxTimerMs));

          // Firing the final chunk triggers the forced refresh.
          nowMillis = exp1 - _fiveMinMs;
          remainder.fire();
          await drain();
          expect(pendingStandard.length, equals(2));
          expect(pendingStandard[1].op['forceRefresh'], isTrue);

          // Maximum DateTime expireTimeMillis also stays clamped at INT32_MAX.
          pendingStandard[1].replyToken('jwt-max', _maxDateTimeMs);
          await drain();
          expect(recorder.singleActive.duration.inMilliseconds, equals(_maxTimerMs));
        } finally {
          await appCheck.dispose();
        }
      });
    });

    test('retries failed proactive refresh with exponential backoff (30s to 16m) and resets on success or disable', () async {
      final recorder = _makeRecorder();
      await recorder.run(() async {
        final appCheck = makePlatform(autoRefresh: true);
        final emitted = <String?>[];
        final sub = appCheck.onTokenChange.listen(emitted.add);
        try {
          await appCheck.activate(providerAndroid: const AndroidPlayIntegrityProvider());
          final f1 = appCheck.getToken(false);
          await drain();
          final exp1 = nowMillis + _hourMs;
          pendingStandard[0].replyToken('jwt-1', exp1);
          await f1;
          await drain();

          const expectedBackoffSeconds = <int>[30, 60, 120, 240, 480, 960, 960];
          nowMillis = exp1 - _fiveMinMs;
          for (var i = 0; i < expectedBackoffSeconds.length; i += 1) {
            recorder.singleActive.fire();
            await drain();
            expect(pendingStandard.length, equals(i + 2));
            pendingStandard[i + 1].replyError('appCheck/throttled', 'retry $i');
            await drain();
            expect(
              recorder.singleActive.duration,
              equals(Duration(seconds: expectedBackoffSeconds[i])),
              reason: 'failure #${i + 1}',
            );
          }
          expect(emitted, equals(<String?>['jwt-1']));

          // Redundant setTokenAutoRefreshEnabled(true) and same-config activate() do not bypass backoff.
          final backoffTimer = recorder.singleActive;
          await appCheck.setTokenAutoRefreshEnabled(true);
          await appCheck.activate(providerAndroid: const AndroidPlayIntegrityProvider());
          expect(identical(recorder.singleActive, backoffTimer), isTrue);

          // A succeeding manual forceRefresh cancels backoff and resets the next retry delay to 30s.
          final manual = appCheck.getToken(true);
          await drain();
          final exp2 = nowMillis + _hourMs;
          pendingStandard.last.replyToken('jwt-2', exp2);
          expect(await manual, equals('jwt-2'));
          await drain();
          expect(backoffTimer.isCancelled, isTrue);
          expect(recorder.singleActive.duration.inMilliseconds, equals(_hourMs - _fiveMinMs));

          nowMillis = exp2 - _fiveMinMs;
          recorder.singleActive.fire();
          await drain();
          pendingStandard.last.replyError('appCheck/unavailable', 'down');
          await drain();
          expect(recorder.singleActive.duration, equals(const Duration(seconds: 30)));

          // Second failure bumps to 60s; toggling false -> true cancels, resets backoff, and re-arms immediately.
          recorder.singleActive.fire();
          await drain();
          pendingStandard.last.replyError('appCheck/unavailable', 'still down');
          await drain();
          expect(recorder.singleActive.duration, equals(const Duration(seconds: 60)));

          await appCheck.setTokenAutoRefreshEnabled(false);
          expect(recorder.active, isEmpty);
          await appCheck.setTokenAutoRefreshEnabled(true);
          expect(recorder.singleActive.duration, equals(Duration.zero));

          recorder.singleActive.fire();
          await drain();
          pendingStandard.last.replyError('appCheck/unavailable', 'after toggle');
          await drain();
          expect(recorder.singleActive.duration, equals(const Duration(seconds: 30)));

          // Next retry succeeds and emits the renewed token.
          recorder.singleActive.fire();
          await drain();
          pendingStandard.last.replyToken('jwt-3', nowMillis + _hourMs);
          await drain();
          expect(emitted, equals(<String?>['jwt-1', 'jwt-2', 'jwt-3']));
        } finally {
          await sub.cancel();
          await appCheck.dispose();
        }
      });
    });

    test('recovers when timer fires behind failing in-flight fetches, respects mid-flight disable, and stops on disposed client', () async {
      final recorder = _makeRecorder();
      await recorder.run(() async {
        final appCheck = makePlatform(autoRefresh: true);
        final emitted = <String?>[];
        final sub = appCheck.onTokenChange.listen(emitted.add);
        try {
          final f1 = appCheck.getToken(false);
          await drain();
          final exp1 = nowMillis + _hourMs;
          pendingStandard[0].replyToken('jwt-1', exp1);
          await f1;

          // Timer fires while seq 2 is in flight; seq 3 starts; seq 2 fails; observer moves to seq 3.
          nowMillis = exp1 - _fiveMinMs;
          final s2 = appCheck.getToken(false);
          final s2Check = expectLater(s2, throwsA(isAppCheckFirebaseError('throttled')));
          await drain();
          recorder.singleActive.fire();
          await drain();
          expect(pendingStandard.length, equals(2));

          final s3 = appCheck.getToken(true);
          final s3Check = expectLater(s3, throwsA(isAppCheckFirebaseError('throttled')));
          await drain();
          pendingStandard[1].replyError('appCheck/throttled', 's2 fail');
          await s2Check;
          await drain();
          expect(recorder.active, isEmpty);

          pendingStandard[2].replyError('appCheck/throttled', 's3 fail');
          await s3Check;
          await drain();
          expect(recorder.singleActive.duration, equals(const Duration(seconds: 30)));

          // Retry fires while overlapping earlier fetch succeeds after later fetch fails.
          final s4 = appCheck.getToken(true);
          await drain();
          final s5 = appCheck.getToken(true);
          final s5Check = expectLater(s5, throwsA(isAppCheckFirebaseError('throttled')));
          await drain();
          recorder.singleActive.fire();
          await drain();
          expect(pendingStandard.length, equals(5));
          pendingStandard[4].replyError('appCheck/throttled', 's5 fail');
          await s5Check;
          await drain();
          final retryAfterS5 = recorder.singleActive;
          expect(retryAfterS5.duration, equals(const Duration(seconds: 60)));

          final exp2 = nowMillis + _hourMs;
          pendingStandard[3].replyToken('jwt-2', exp2);
          expect(await s4, equals('jwt-2'));
          await drain();
          expect(retryAfterS5.isCancelled, isTrue);
          expect(recorder.singleActive.duration.inMilliseconds, equals(_hourMs - _fiveMinMs));

          // Disabling mid-flight prevents scheduling a retry on failure.
          nowMillis = exp2 - _fiveMinMs;
          recorder.singleActive.fire();
          await drain();
          await appCheck.setTokenAutoRefreshEnabled(false);
          pendingStandard.last.replyError('appCheck/throttled', 'disabled mid-flight');
          await drain();
          expect(recorder.active, isEmpty);

          // Disabling mid-flight still commits a succeeding reply without arming a next timer.
          await appCheck.setTokenAutoRefreshEnabled(true);
          recorder.singleActive.fire();
          await drain();
          await appCheck.setTokenAutoRefreshEnabled(false);
          final exp3 = nowMillis + _hourMs;
          pendingStandard.last.replyToken('jwt-3', exp3);
          await drain();
          expect(emitted, equals(<String?>['jwt-1', 'jwt-2', 'jwt-3']));
          expect(recorder.active, isEmpty);

          // Disposing the unowned bridge client stops the timer from sending or retrying.
          await appCheck.setTokenAutoRefreshEnabled(true);
          final beforeDisconnect = recorder.singleActive;
          await client.disconnect();
          beforeDisconnect.fire();
          await drain();
          expect(recorder.active, isEmpty);
        } finally {
          await sub.cancel();
          await appCheck.dispose();
        }
      });
    });

    test('inherits auto-refresh state per delegate, cancels on provider switch, and guards disposed toggle', () async {
      final recorder = _makeRecorder();
      await recorder.run(() async {
        final root = PyricFirebaseAppCheckPlatform.registerWith(
          bridgeClient: client,
          clockMillis: () => nowMillis,
        );
        expect(root.isTokenAutoRefreshEnabled, isTrue);
        final d1 = FirebaseAppCheckPlatform.instanceFor(app: primaryApp)
            as PyricFirebaseAppCheckPlatform;
        expect(d1.isTokenAutoRefreshEnabled, isTrue);

        await root.setTokenAutoRefreshEnabled(false);
        expect(root.isTokenAutoRefreshEnabled, isFalse);
        expect(d1.isTokenAutoRefreshEnabled, isTrue);

        final d2 = FirebaseAppCheckPlatform.instanceFor(app: secondaryApp)
            as PyricFirebaseAppCheckPlatform;
        expect(d2.isTokenAutoRefreshEnabled, isFalse);

        // activate() with an empty cache does not eagerly mint or schedule a timer.
        await d1.activate(providerAndroid: const AndroidDebugProvider());
        await drain();
        expect(pendingStandard, isEmpty);
        expect(recorder.active, isEmpty);

        final f1 = d1.getToken(false);
        await drain();
        pendingStandard[0].replyToken('jwt-d1', nowMillis + _hourMs);
        await f1;
        final armed = recorder.singleActive;

        // Provider switch cancels the pending timer without minting.
        await d1.activate(providerAndroid: const AndroidPlayIntegrityProvider());
        expect(armed.isCancelled, isTrue);
        expect(recorder.active, isEmpty);
        expect(pendingStandard.length, equals(1));

        await d2.dispose();
        await expectLater(
          d2.setTokenAutoRefreshEnabled(true),
          throwsA(isAppCheckFirebaseError('disposed')),
        );
        expect(d2.isTokenAutoRefreshEnabled, isFalse);
        await root.dispose();
      });
    });
  });
}
