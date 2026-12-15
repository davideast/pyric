import 'dart:async';
import 'dart:io';

import 'package:firebase_core/firebase_core.dart' show Firebase;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_app_check.dart';

import '../app_check/app_check_live_host_fixture.dart';

const String _appWallClock = '1:424242424242:android:arwallclock';
const String _appStreamPrimary = '1:424242424242:android:arstreamp';
const String _appStreamSecondary = '1:424242424242:ios:arstreams';
const String _appToggleA = '1:424242424242:android:artogglea';
const String _appToggleB = '1:424242424242:ios:artoggleb';
const String _appToggleC = '1:424242424242:android:artogglec';
const String _appChain = '1:424242424242:android:archain';
const String _appReplace = '1:424242424242:android:arreplace';
const String _appInvalidate = '1:424242424242:android:arinvalidate';
const String _appRetry = '1:424242424242:android:arretry';
const String _appSkipRetry = '1:424242424242:android:arskipretry';
const String _appFarFuture = '1:424242424242:android:arfarfuture';

const int _hourMs = 3600 * 1000;
const int _bufferMs = 5 * 60 * 1000;
const int _refreshLeadMs = _hourMs - _bufferMs;
const int _maxTimerMs = 2147483647;

bool _hasControlHost() {
  return Platform.environment['PYRIC_LIVE_APPCHECK_LIFECYCLE']?.trim() == '1';
}

/// Captures only 30s/60s backoff timers and >=10m refresh timers so live-host
/// tests avoid sleeping 30s or 55m while keeping all short and socket timers real.
AppCheckTimerRecorder _makeLongTimerRecorder() {
  return AppCheckTimerRecorder(
    shouldCapture: (d) =>
        d == const Duration(seconds: 30) ||
        d == const Duration(seconds: 60) ||
        d >= const Duration(minutes: 10),
  );
}

void main() {
  HttpOverrides? previousHttpOverrides;

  setUp(() async {
    previousHttpOverrides = HttpOverrides.current;
    HttpOverrides.global = null;
    Firebase.delegatePackingProperty = null;
    FirebasePlatform.instance = LiveAppCheckFirebasePlatform();
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
  });

  tearDown(() async {
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
    HttpOverrides.global = previousHttpOverrides;
  });

  group('Pyric Flutter App Check live-host token streams and auto-refresh', () {
    test(
      'proactively renews 5 minutes before expireTimeMillis using real DateTime.now and real Timer and attaches renewed JWT',
      () async {
        final bridgeUri = resolveLiveAppCheckBridgeUri();
        if (bridgeUri == null || !_hasControlHost()) {
          final offline = PyricFirebaseAppCheckPlatform();
          expect(offline.isTokenAutoRefreshEnabled, isTrue);
          expect(offline.onTokenChange.isBroadcast, isTrue);
          await offline.setTokenAutoRefreshEnabled(false);
          expect(offline.isTokenAutoRefreshEnabled, isFalse);
          await offline.dispose();
          return;
        }

        final projectId = resolveLiveAppCheckProjectId();
        final control = AppCheckLifecycleHostControl(bridgeUri);
        final app = await initLiveAppCheckApp(name: 'ar-wallclock', appId: _appWallClock, projectId: projectId);
        final root = PyricFirebaseAppCheckPlatform.registerWith();
        final appCheck = FirebaseAppCheckPlatform.instanceFor(app: app) as PyricFirebaseAppCheckPlatform;
        expect(appCheck.isTokenAutoRefreshEnabled, isTrue);

        final eventsA = <String?>[];
        final eventsB = <String?>[];
        final doneA = Completer<void>();
        final doneB = Completer<void>();
        final renewed = Completer<int>();
        final subA = appCheck.onTokenChange.listen((token) {
          eventsA.add(token);
          if (eventsA.length == 2 && !renewed.isCompleted) {
            renewed.complete(DateTime.now().millisecondsSinceEpoch);
          }
        }, onDone: doneA.complete);
        final subB = appCheck.onTokenChange.listen(eventsB.add, onDone: doneB.complete);

        try {
          await root.useAppCheckEmulator(bridgeUri.host, bridgeUri.port);
          await appCheck.activate(providerAndroid: const AndroidPlayIntegrityProvider());
          await Future<void>.delayed(const Duration(milliseconds: 20));
          expect(eventsA, isEmpty);

          // Pin host clock so the minted 1-hour JWT reaches exp - 5m in 0.8s..1.8s of real time.
          final realNow = DateTime.now().millisecondsSinceEpoch;
          final targetRefreshMs = ((realNow + 800) ~/ 1000 + 1) * 1000;
          final targetIatMs = targetRefreshMs - _refreshLeadMs;
          await control.setClockMillis(targetIatMs);

          final jwt1 = (await appCheck.getToken(false))!;
          final exp1 = expectLiveStandardAppCheckJwt(jwt1, _appWallClock, projectId);
          expect(exp1, equals(targetRefreshMs + _bufferMs));

          await control.resetClock();
          expect(eventsA.length, lessThanOrEqualTo(1));

          final renewedAtMs = await renewed.future.timeout(const Duration(seconds: 10));
          expect(renewedAtMs, greaterThanOrEqualTo(targetRefreshMs - 20));
          await waitUntilAppCheck(() => eventsB.length == 2, reason: 'second listener renewal');

          final jwt2 = eventsA[1]!;
          expect(jwt2, isNot(equals(jwt1)));
          final exp2 = expectLiveStandardAppCheckJwt(jwt2, _appWallClock, projectId);
          expect(exp2, greaterThan(DateTime.now().millisecondsSinceEpoch + 50 * 60 * 1000));
          expect(eventsA, equals(<String?>[jwt1, jwt2]));
          expect(eventsB, equals(<String?>[jwt1, jwt2]));

          // Subsequent reads and opWithAppCheck reuse the auto-refreshed JWT with no extra mint.
          expect(await appCheck.getToken(false), equals(jwt2));
          expect((await appCheck.getTokenResult(false))?.token, equals(jwt2));
          final aiRes = await appCheck.opWithAppCheck('ai.generateContent', makeLiveAiParams('after-autorefresh'));
          expect(aiRes, isA<Map>());
          await Future<void>.delayed(const Duration(milliseconds: 20));
          expect(eventsA, equals(<String?>[jwt1, jwt2]));

          await root.dispose();
          await doneA.future.timeout(const Duration(seconds: 2));
          await doneB.future.timeout(const Duration(seconds: 2));
        } finally {
          await subA.cancel();
          await subB.cancel();
          await root.dispose();
          await control.resetClock();
          control.close();
        }
      },
    );

    test(
      'broadcasts distinct onTokenChange JWTs across multiple listeners and suppresses cached, duplicate, and limited-use tokens',
      () async {
        final bridgeUri = resolveLiveAppCheckBridgeUri();
        if (bridgeUri == null || !_hasControlHost()) {
          final offline = PyricFirebaseAppCheckPlatform(isTokenAutoRefreshEnabled: false);
          final done = Completer<void>();
          final sub = offline.onTokenChange.listen((_) {}, onDone: done.complete);
          sub.pause();
          await offline.dispose();
          sub.resume();
          await done.future.timeout(const Duration(seconds: 2));
          await sub.cancel();
          return;
        }

        final projectId = resolveLiveAppCheckProjectId();
        final control = AppCheckLifecycleHostControl(bridgeUri);
        final client = makeLiveAppCheckClient(bridgeUri);
        final primaryApp = await initLiveAppCheckApp(name: 'ar-stream-p', appId: _appStreamPrimary, projectId: projectId);
        final secondaryApp = await initLiveAppCheckApp(name: 'ar-stream-s', appId: _appStreamSecondary, projectId: projectId);
        final primary = PyricFirebaseAppCheckPlatform(appInstance: primaryApp, bridgeClient: client, isTokenAutoRefreshEnabled: false);
        final secondary = PyricFirebaseAppCheckPlatform(appInstance: secondaryApp, bridgeClient: client, isTokenAutoRefreshEnabled: false);
        expect(primary.onTokenChange.isBroadcast, isTrue);

        final e1 = <String?>[];
        final e2 = <String?>[];
        final eOther = <String?>[];
        final sub1 = primary.onTokenChange.listen(e1.add);
        final sub2 = primary.onTokenChange.listen(e2.add);
        final subOther = secondary.onTokenChange.listen(eOther.add);
        StreamSubscription<String?>? sub3;

        try {
          await client.connect();
          await primary.activate(providerAndroid: const AndroidPlayIntegrityProvider());
          await secondary.activate(providerApple: const AppleAppAttestProvider());

          final coldLimited = await primary.getLimitedUseToken();
          expect(liveJwtTtlSeconds(coldLimited), equals(300));
          await Future<void>.delayed(const Duration(milliseconds: 10));
          expect(e1, isEmpty);

          final r1 = (await primary.getTokenResult(false))!;
          final jwt1 = r1.token;
          final exp1 = expectLiveStandardAppCheckJwt(jwt1, _appStreamPrimary, projectId);
          expect(await primary.getToken(false), equals(jwt1));
          expect((await primary.getTokenResult(false))?.token, equals(jwt1));
          final warmLimited = await primary.getLimitedUseToken();
          expect(liveJwtTtlSeconds(warmLimited), equals(300));
          await waitUntilAppCheck(() => e1.length == 1 && e2.length == 1, reason: 'initial emit');
          expect(e1, equals(<String?>[jwt1]));
          expect(e2, equals(<String?>[jwt1]));
          expect(eOther, isEmpty);

          // Replayed identical JWT suppresses duplicate emission while updating expirationTime.
          final extendedExp = exp1 + 60000;
          await control.replayLast(_appStreamPrimary, expireTimeMillis: extendedExp);
          final dupRes = (await primary.getTokenResult(true))!;
          expect(dupRes.token, equals(jwt1));
          expect(dupRes.expirationTime, equals(DateTime.fromMillisecondsSinceEpoch(extendedExp)));
          await Future<void>.delayed(const Duration(milliseconds: 15));
          expect(e1, equals(<String?>[jwt1]));
          expect(e2, equals(<String?>[jwt1]));

          await sub1.cancel();
          final jwt2 = (await primary.getToken(true))!;
          expect(jwt2, isNot(equals(jwt1)));
          await waitUntilAppCheck(() => e2.length == 2, reason: 'sub2 jwt2');
          expect(e1, equals(<String?>[jwt1]));
          expect(e2, equals(<String?>[jwt1, jwt2]));

          await sub2.cancel();
          final jwt3 = (await primary.getTokenResult(true))!.token;
          expect(jwt3, isNot(equals(jwt2)));

          final e3 = <String?>[];
          final done3 = Completer<void>();
          sub3 = primary.onTokenChange.listen(e3.add, onDone: done3.complete);
          await Future<void>.delayed(const Duration(milliseconds: 10));
          expect(e3, isEmpty);

          final jwt4 = (await primary.getToken(true))!;
          expect(jwt4, isNot(equals(jwt3)));
          await waitUntilAppCheck(() => e3.length == 1, reason: 'sub3 jwt4');
          expect(e3, equals(<String?>[jwt4]));

          final sJwt = (await secondary.getToken(false))!;
          expectLiveStandardAppCheckJwt(sJwt, _appStreamSecondary, projectId);
          await waitUntilAppCheck(() => eOther.length == 1, reason: 'secondary emit');
          expect(eOther, equals(<String?>[sJwt]));
          expect(e3, equals(<String?>[jwt4]));

          var done4 = false;
          final sub4 = primary.onTokenChange.listen((_) {}, onDone: () => done4 = true);
          sub3.pause();
          await primary.dispose().timeout(const Duration(seconds: 2));
          expect(done4, isTrue);
          expect(done3.isCompleted, isFalse);
          sub3.resume();
          await done3.future.timeout(const Duration(seconds: 2));
          await sub4.cancel();
        } finally {
          await sub1.cancel();
          await sub2.cancel();
          await sub3?.cancel();
          await subOther.cancel();
          await primary.dispose();
          await secondary.dispose();
          await client.disconnect();
          control.close();
        }
      },
    );

    test(
      'toggles auto-refresh, cancels pending timers, renews immediately at buffer boundary and after expiry, and isolates delegates',
      () async {
        final bridgeUri = resolveLiveAppCheckBridgeUri();
        if (bridgeUri == null || !_hasControlHost()) {
          final offline = PyricFirebaseAppCheckPlatform(isTokenAutoRefreshEnabled: false);
          await offline.dispose();
          await expectLater(offline.setTokenAutoRefreshEnabled(true), throwsA(isAppCheckFirebaseError('disposed')));
          expect(offline.isTokenAutoRefreshEnabled, isFalse);
          return;
        }

        final projectId = resolveLiveAppCheckProjectId();
        final baseMs = (DateTime.now().millisecondsSinceEpoch ~/ 1000) * 1000;
        var nowMs = baseMs;
        final control = AppCheckLifecycleHostControl(bridgeUri);
        final client = makeLiveAppCheckClient(bridgeUri);
        final appA = await initLiveAppCheckApp(name: 'ar-ta', appId: _appToggleA, projectId: projectId);
        final appB = await initLiveAppCheckApp(name: 'ar-tb', appId: _appToggleB, projectId: projectId);
        final appC = await initLiveAppCheckApp(name: 'ar-tc', appId: _appToggleC, projectId: projectId);

        final root = PyricFirebaseAppCheckPlatform.registerWith(bridgeClient: client, clockMillis: () => nowMs);
        final dA = FirebaseAppCheckPlatform.instanceFor(app: appA) as PyricFirebaseAppCheckPlatform;
        final dB = FirebaseAppCheckPlatform.instanceFor(app: appB) as PyricFirebaseAppCheckPlatform;
        expect(dA.isTokenAutoRefreshEnabled, isTrue);
        expect(dB.isTokenAutoRefreshEnabled, isTrue);
        await root.setTokenAutoRefreshEnabled(false);
        expect(dA.isTokenAutoRefreshEnabled, isTrue);
        expect(dB.isTokenAutoRefreshEnabled, isTrue);
        final dC = FirebaseAppCheckPlatform.instanceFor(app: appC) as PyricFirebaseAppCheckPlatform;
        expect(dC.isTokenAutoRefreshEnabled, isFalse);

        final eA = <String?>[];
        final eB = <String?>[];
        final eC = <String?>[];
        final subA = dA.onTokenChange.listen(eA.add);
        final subB = dB.onTokenChange.listen(eB.add);
        final subC = dC.onTokenChange.listen(eC.add);

        try {
          await control.setClockMillis(baseMs);
          await client.connect();
          await dA.activate(providerAndroid: const AndroidPlayIntegrityProvider());
          await dB.activate(providerApple: const AppleAppAttestProvider());
          await dC.activate(providerAndroid: const AndroidDebugProvider());

          // Cancel an armed real timer before it fires.
          final a1 = (await dA.getToken(false))!;
          final expA1 = expectLiveStandardAppCheckJwt(a1, _appToggleA, projectId);
          await dA.setTokenAutoRefreshEnabled(false);
          nowMs = expA1 - _bufferMs - 120;
          await dA.setTokenAutoRefreshEnabled(true);
          await dA.setTokenAutoRefreshEnabled(false);
          expect(dA.isTokenAutoRefreshEnabled, isFalse);
          await Future<void>.delayed(const Duration(milliseconds: 220));
          expect(await dA.getToken(false), equals(a1));
          expect(eA, equals(<String?>[a1]));

          // Re-enable at the exact 5-minute buffer boundary renews immediately (no 2.5m cliff).
          nowMs = expA1 - _bufferMs;
          await control.setClockMillis(nowMs);
          await dA.setTokenAutoRefreshEnabled(true);
          await waitUntilAppCheck(
            () => eA.length == 2,
            timeout: const Duration(seconds: 3),
            reason: 'immediate renewal at exact 5-minute boundary',
          );
          final a2 = eA[1]!;
          expect(a2, isNot(equals(a1)));
          final expA2 = expectLiveStandardAppCheckJwt(a2, _appToggleA, projectId);
          expect(expA2, equals(nowMs + _hourMs));

          // Re-enable after the cached token expired while disabled renews immediately.
          await dA.setTokenAutoRefreshEnabled(false);
          nowMs = expA2 + 60000;
          await control.setClockMillis(nowMs);
          await dA.setTokenAutoRefreshEnabled(true);
          await waitUntilAppCheck(
            () => eA.length == 3,
            timeout: const Duration(seconds: 3),
            reason: 'immediate renewal after expiry while disabled',
          );
          final a3 = eA[2]!;
          expect(a3, isNot(equals(a2)));
          await dA.setTokenAutoRefreshEnabled(false);

          // Disabling mid-flight commits the in-flight renewal without scheduling another.
          final tB = nowMs;
          await control.setClockMillis(tB);
          final b1 = (await dB.getToken(false))!;
          final expB1 = expectLiveStandardAppCheckJwt(b1, _appToggleB, projectId);
          await control.setHold(_appToggleB, true);
          nowMs = expB1 - _bufferMs - 40;
          await dB.setTokenAutoRefreshEnabled(true);
          await control.waitHeld(_appToggleB, 1);
          await dB.setTokenAutoRefreshEnabled(false);
          await control.setHold(_appToggleB, false);
          await control.release(_appToggleB, 0);
          await waitUntilAppCheck(() => eB.length == 2, reason: 'mid-flight b2 commit');
          expect(eB[1], isNot(equals(b1)));
          await Future<void>.delayed(const Duration(milliseconds: 140));
          expect(eB.length, equals(2));

          // Delegate C inherited false, so it never schedules a refresh even near expiry.
          final c1 = (await dC.getToken(false))!;
          await Future<void>.delayed(const Duration(milliseconds: 120));
          expect(eC, equals(<String?>[c1]));

          await dC.dispose();
          await expectLater(dC.setTokenAutoRefreshEnabled(true), throwsA(isAppCheckFirebaseError('disposed')));
          expect(dC.isTokenAutoRefreshEnabled, isFalse);
        } finally {
          await subA.cancel();
          await subB.cancel();
          await subC.cancel();
          await root.dispose();
          await client.disconnect();
          await control.resetClock();
          control.close();
        }
      },
    );

    test(
      'chains renewals, coalesces and replaces timers, cancels on reconfigure/swap, retries failures with backoff, and clamps far-future delays',
      () async {
        final bridgeUri = resolveLiveAppCheckBridgeUri();
        if (bridgeUri == null || !_hasControlHost()) {
          expect(appCheckRefreshBufferMillis, equals(_bufferMs));
          return;
        }

        final projectId = resolveLiveAppCheckProjectId();
        final baseMs = (DateTime.now().millisecondsSinceEpoch ~/ 1000) * 1000;
        final control = AppCheckLifecycleHostControl(bridgeUri);
        final client = makeLiveAppCheckClient(bridgeUri);
        final opened = <PyricFirebaseAppCheckPlatform>[];
        final subs = <StreamSubscription<String?>>[];

        Future<PyricFirebaseAppCheckPlatform> open(
          String name,
          String appId,
          int Function() clock, {
          PyricBridgeClient? sharedClient,
        }) async {
          final app = await initLiveAppCheckApp(name: name, appId: appId, projectId: projectId);
          final instance = PyricFirebaseAppCheckPlatform(
            appInstance: app,
            bridgeClient: sharedClient,
            isTokenAutoRefreshEnabled: true,
            clockMillis: clock,
          );
          opened.add(instance);
          await instance.activate(providerAndroid: const AndroidPlayIntegrityProvider());
          return instance;
        }

        try {
          await client.connect();

          // 1. Multi-cycle chaining (jwt1 -> jwt2 -> jwt3) and coalescing getToken(false) onto held auto-refresh.
          var chainNow = baseMs + _refreshLeadMs - 60;
          final chain = await open('ar-chain', _appChain, () => chainNow, sharedClient: client);
          final chainEvents = <String?>[];
          subs.add(chain.onTokenChange.listen(chainEvents.add));
          await control.setClockMillis(baseMs);
          await control.setHold(_appChain, true);
          final cf1 = chain.getTokenResult(false);
          await control.waitHeld(_appChain, 1);
          await control.setClockMillis(baseMs + _refreshLeadMs);
          await control.release(_appChain, 0);
          final c1 = (await cf1)!.token;

          await control.waitHeld(_appChain, 2);
          chainNow = baseMs + _refreshLeadMs;
          final joined = chain.getToken(false);
          chainNow = baseMs + 2 * _refreshLeadMs - 60;
          await control.setClockMillis(baseMs + 2 * _refreshLeadMs);
          await control.release(_appChain, 1);
          final c2 = (await joined.timeout(const Duration(seconds: 5)))!;
          expect(c2, isNot(equals(c1)));

          await control.waitHeld(_appChain, 3);
          await control.setHold(_appChain, false);
          await control.release(_appChain, 2);
          await waitUntilAppCheck(() => chainEvents.length == 3, reason: 'chained jwt3');
          expect(chainEvents.toSet().length, equals(3));
          expect(await chain.getToken(false), equals(chainEvents[2]));

          // 2. Manual getToken(true) replaces a pending short timer with the new token's 55m timer.
          final replaceNow = baseMs + _refreshLeadMs - 200;
          final replace = await open('ar-rep', _appReplace, () => replaceNow, sharedClient: client);
          final repEvents = <String?>[];
          subs.add(replace.onTokenChange.listen(repEvents.add));
          await control.setClockMillis(baseMs);
          await control.setHold(_appReplace, true);
          final rf1 = replace.getToken(false);
          await control.waitHeld(_appReplace, 1);
          await control.setClockMillis(baseMs + _refreshLeadMs);
          await control.setHold(_appReplace, false);
          await control.release(_appReplace, 0);
          final r1 = (await rf1)!;
          final r2 = (await replace.getToken(true))!;
          expect(r2, isNot(equals(r1)));
          await Future<void>.delayed(const Duration(milliseconds: 280));
          expect(repEvents, equals(<String?>[r1, r2]));

          // 3. activate() provider change and useAppCheckEmulator() cancel pending timers.
          final invNow = baseMs + _refreshLeadMs - 100;
          final inv = await open('ar-inv', _appInvalidate, () => invNow);
          await inv.useAppCheckEmulator(bridgeUri.host, bridgeUri.port);
          final invEvents = <String?>[];
          subs.add(inv.onTokenChange.listen(invEvents.add));
          await control.setClockMillis(baseMs);
          final i1 = (await inv.getToken(false))!;
          await inv.activate(providerApple: const AppleAppAttestProvider());
          await Future<void>.delayed(const Duration(milliseconds: 180));
          final i2 = (await inv.getToken(false))!;
          await inv.useAppCheckEmulator(bridgeUri.host, bridgeUri.port);
          await Future<void>.delayed(const Duration(milliseconds: 180));
          expect(invEvents, equals(<String?>[i1, i2]));

          // 4. Failed proactive refresh, skipped-behind-failing-manual fetch, and far-future 32-bit clamp.
          final recorder = _makeLongTimerRecorder();
          final captured = recorder.all;
          await recorder.run(() async {
            final retryNow = baseMs + _refreshLeadMs - 50;
            final retry = await open('ar-retry', _appRetry, () => retryNow, sharedClient: client);
            final retryEvents = <String?>[];
            subs.add(retry.onTokenChange.listen(retryEvents.add));
            await control.setClockMillis(baseMs);
            await control.setHold(_appRetry, true);
            final tf1 = retry.getToken(false);
            await control.waitHeld(_appRetry, 1);
            await control.failNext('appCheck.getToken', _appRetry, 'appCheck/throttled');
            await control.setClockMillis(baseMs + _refreshLeadMs);
            await control.setHold(_appRetry, false);
            await control.release(_appRetry, 0);
            final t1 = (await tf1)!;

            await waitUntilAppCheck(
              () => captured.any((t) => t.isActive && t.duration == const Duration(seconds: 30)),
              timeout: const Duration(seconds: 3),
              reason: '30s retry timer after failed proactive refresh',
            );
            expect(retryEvents, equals(<String?>[t1]));
            expect(await retry.getToken(false), equals(t1));
            captured.lastWhere((t) => t.isActive && t.duration == const Duration(seconds: 30)).fire();
            await waitUntilAppCheck(() => retryEvents.length == 2, reason: 'retry renewal');
            expect(retryEvents[1], isNot(equals(t1)));
            expect(captured.last.duration.inMilliseconds, equals(_refreshLeadMs + 50));
            await retry.dispose();

            // Skipped timer behind a failing manual getToken(true) also arms a 30s retry and recovers.
            final skipNow = baseMs + _refreshLeadMs - 50;
            final skip = await open('ar-skip', _appSkipRetry, () => skipNow, sharedClient: client);
            final skipEvents = <String?>[];
            subs.add(skip.onTokenChange.listen(skipEvents.add));
            await control.setClockMillis(baseMs);
            await control.setHold(_appSkipRetry, true);
            final sf1 = skip.getToken(false);
            await control.waitHeld(_appSkipRetry, 1);
            await control.failNext('appCheck.getToken', _appSkipRetry, 'appCheck/throttled');
            await control.release(_appSkipRetry, 0);
            final s1 = (await sf1)!;

            final manual = skip.getToken(true);
            final manualCheck = expectLater(manual, throwsA(isAppCheckFirebaseError('throttled')));
            await control.waitHeld(_appSkipRetry, 2);
            await Future<void>.delayed(const Duration(milliseconds: 110));
            await control.setClockMillis(baseMs + _refreshLeadMs);
            await control.setHold(_appSkipRetry, false);
            await control.release(_appSkipRetry, 1);
            await manualCheck;

            await waitUntilAppCheck(
              () => captured.any((t) => t.isActive && t.duration == const Duration(seconds: 30)),
              timeout: const Duration(seconds: 3),
              reason: '30s retry timer after skipped failing manual fetch',
            );
            expect(skipEvents, equals(<String?>[s1]));
            captured.lastWhere((t) => t.isActive && t.duration == const Duration(seconds: 30)).fire();
            await waitUntilAppCheck(() => skipEvents.length == 2, reason: 'skip-retry renewal');
            expect(skipEvents[1], isNot(equals(s1)));
            await skip.dispose();

            // Host clock 40 days ahead yields a clamped INT32_MAX refresh timer.
            final far = await open('ar-far', _appFarFuture, () => baseMs, sharedClient: client);
            await control.setClockMillis(baseMs + 40 * 24 * _hourMs);
            final farJwt = (await far.getToken(false))!;
            expectLiveStandardAppCheckJwt(farJwt, _appFarFuture, projectId);
            final farTimer = captured.lastWhere((t) => t.isActive);
            expect(farTimer.duration.inMilliseconds, equals(_maxTimerMs));
            await far.dispose();
            expect(farTimer.isActive, isFalse);
          });
        } finally {
          for (final sub in subs) {
            await sub.cancel();
          }
          for (final instance in opened) {
            await instance.dispose();
          }
          await client.disconnect();
          await control.resetClock();
          control.close();
        }
      },
    );
  });
}
