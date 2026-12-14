import 'dart:async';
import 'dart:io';

import 'package:firebase_core/firebase_core.dart' show Firebase;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_app_check.dart';

import '../app_check/app_check_live_host_fixture.dart';

const String _appLifecycle = '1:424242424242:android:lifecycle';
const String _appPreconnect = '1:424242424242:android:preconnect';
const String _appCoalescePrimary = '1:424242424242:android:coalesceprimary';
const String _appCoalesceSecondary = '1:424242424242:ios:coalescesecondary';
const String _appFailRecover = '1:424242424242:android:failrecover';
const String _appForceJoin = '1:424242424242:android:forcejoin';
const String _appOutOfOrder = '1:424242424242:android:outoforder';
const String _appOverlapFail = '1:424242424242:android:overlapfail';
const String _appHostClock = '1:424242424242:android:hostclock';

const int _standardTtlMs = 3600 * 1000;
const int _bufferMs = 5 * 60 * 1000;

bool _hasLifecycleControlHost() {
  return Platform.environment['PYRIC_LIVE_APPCHECK_LIFECYCLE']?.trim() == '1';
}

int _expectValidJwt(
  String jwt, {
  required String appId,
  required String projectId,
  required int ttlSeconds,
  bool requireJti = false,
}) {
  final header = decodeLiveJwtHeader(jwt);
  expect(header['alg'], equals('RS256'));
  expect(header['typ'], equals('JWT'));
  expect((header['kid'] as String?)?.isNotEmpty, isTrue);

  final claims = decodeLiveJwtPayload(jwt);
  expect(claims['sub'], equals(appId));
  expect(claims['aud'], contains('projects/$projectId'));
  expect(claims['aud'], contains('projects/424242424242'));
  expect(claims['iss'], equals('https://firebaseappcheck.googleapis.com/424242424242'));
  final iat = (claims['iat'] as num).toInt();
  final exp = (claims['exp'] as num).toInt();
  expect(exp - iat, equals(ttlSeconds));
  if (requireJti) {
    expect((claims['jti'] as String?)?.isNotEmpty, isTrue);
  }
  return exp * 1000;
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

  group('Pyric Flutter App Check live-host token lifecycle', () {
    test(
      'verifies cold getTokenResult, exact 5-minute buffer, getToken/getTokenResult forceRefresh, and limited-use isolation',
      () async {
        final bridgeUri = resolveLiveAppCheckBridgeUri();
        if (bridgeUri == null) {
          const sample = DecodedAppCheckToken(token: 'offline', expireTimeMillis: 1000000);
          expect(sample.isFreshAt(1000000 - _bufferMs - 1), isTrue);
          expect(sample.isFreshAt(1000000 - _bufferMs), isFalse);
          return;
        }

        final projectId = resolveLiveAppCheckProjectId();
        var nowMillis = DateTime.now().millisecondsSinceEpoch;
        final app = await initLiveAppCheckApp(
          name: 'lc-core',
          appId: _appLifecycle,
          projectId: projectId,
        );
        final client = makeLiveAppCheckClient(bridgeUri);
        final appCheck = PyricFirebaseAppCheckPlatform(
          appInstance: app,
          bridgeClient: client,
          isTokenAutoRefreshEnabled: false,
          clockMillis: () => nowMillis,
        );
        final emitted = <String?>[];
        final sub = appCheck.onTokenChange.listen(emitted.add);

        try {
          await client.connect();
          await appCheck.activate(providerAndroid: const AndroidPlayIntegrityProvider());

          // Cold limited-use token does not populate the standard cache or emit.
          final coldLimited = await appCheck.getLimitedUseToken();
          _expectValidJwt(
            coldLimited,
            appId: _appLifecycle,
            projectId: projectId,
            ttlSeconds: 300,
            requireJti: true,
          );
          await Future<void>.delayed(const Duration(milliseconds: 10));
          expect(emitted, isEmpty);

          // Cold getTokenResult(false) mints a 1-hour RS256 JWT with exact expirationTime.
          final firstRes = await appCheck.getTokenResult(false);
          expect(firstRes, isNotNull);
          final jwt1 = firstRes!.token;
          final exp1 = _expectValidJwt(
            jwt1,
            appId: _appLifecycle,
            projectId: projectId,
            ttlSeconds: 3600,
          );
          expect(firstRes.expirationTime, equals(DateTime.fromMillisecondsSinceEpoch(exp1)));
          expect(firstRes.expirationTime!.isUtc, isFalse);
          expect(jwt1, isNot(equals(coldLimited)));

          // 1 ms outside the 5-minute buffer hits the local cache with no wire op.
          nowMillis = exp1 - _bufferMs - 1;
          expect(await appCheck.getToken(false), equals(jwt1));
          expect((await appCheck.getTokenResult(false))?.token, equals(jwt1));

          // Exact 5-minute buffer boundary coalesces concurrent callers onto one forced mint.
          nowMillis = exp1 - _bufferMs;
          final b1 = appCheck.getToken(false);
          final b2 = appCheck.getTokenResult(false);
          final b3 = appCheck.getToken(false);
          final jwt2 = (await b1)!;
          final b2Res = (await b2)!;
          expect(await b3, equals(jwt2));
          expect(b2Res.token, equals(jwt2));
          expect(jwt2, isNot(equals(jwt1)));
          final exp2 = _expectValidJwt(
            jwt2,
            appId: _appLifecycle,
            projectId: projectId,
            ttlSeconds: 3600,
          );
          expect(b2Res.expirationTime, equals(DateTime.fromMillisecondsSinceEpoch(exp2)));

          // Align client clock to jwt2 issuance so cache is fresh, then force-refresh both ways.
          nowMillis = exp2 - _standardTtlMs;
          final jwt3 = (await appCheck.getToken(true))!;
          expect(jwt3, isNot(equals(jwt2)));
          final exp3 = _expectValidJwt(
            jwt3,
            appId: _appLifecycle,
            projectId: projectId,
            ttlSeconds: 3600,
          );
          nowMillis = exp3 - _standardTtlMs;
          expect(await appCheck.getToken(false), equals(jwt3));

          final forcedRes = (await appCheck.getTokenResult(true))!;
          final jwt4 = forcedRes.token;
          expect(jwt4, isNot(equals(jwt3)));
          final exp4 = _expectValidJwt(
            jwt4,
            appId: _appLifecycle,
            projectId: projectId,
            ttlSeconds: 3600,
          );
          expect(forcedRes.expirationTime, equals(DateTime.fromMillisecondsSinceEpoch(exp4)));
          nowMillis = exp4 - _standardTtlMs;
          expect(await appCheck.getToken(false), equals(jwt4));
          expect((await appCheck.getTokenResult(false))?.token, equals(jwt4));

          // Concurrent getLimitedUseToken calls never coalesce and leave standard cache intact.
          final limitedBurst = await Future.wait(<Future<String>>[
            appCheck.getLimitedUseToken(),
            appCheck.getLimitedUseToken(),
            appCheck.getLimitedUseToken(),
          ]);
          final allLimited = <String>[coldLimited, ...limitedBurst];
          expect(allLimited.toSet().length, equals(4));
          final jtis = <String>{};
          for (final jwt in allLimited) {
            _expectValidJwt(
              jwt,
              appId: _appLifecycle,
              projectId: projectId,
              ttlSeconds: 300,
              requireJti: true,
            );
            jtis.add(decodeLiveJwtPayload(jwt)['jti'] as String);
          }
          expect(jtis.length, equals(4));
          expect(await appCheck.getToken(false), equals(jwt4));

          await Future<void>.delayed(const Duration(milliseconds: 10));
          expect(emitted, equals(<String?>[jwt1, jwt2, jwt3, jwt4]));
        } finally {
          await sub.cancel();
          await appCheck.dispose();
          await client.disconnect();
        }
      },
    );

    test(
      'coalesces concurrent callers before connect, across held in-flight mints, failures, and overlapping forceRefresh',
      () async {
        final bridgeUri = resolveLiveAppCheckBridgeUri();
        if (bridgeUri == null) {
          final offline = PyricFirebaseAppCheckPlatform(isTokenAutoRefreshEnabled: false);
          await offline.dispose();
          expect(offline.isDisposed, isTrue);
          return;
        }

        final projectId = resolveLiveAppCheckProjectId();

        // Pre-connect burst opens one socket and sends one appCheck.getToken op.
        final preApp = await initLiveAppCheckApp(
          name: 'lc-preconnect',
          appId: _appPreconnect,
          projectId: projectId,
        );
        final preClient = makeLiveAppCheckClient(bridgeUri);
        final preCheck = PyricFirebaseAppCheckPlatform(
          appInstance: preApp,
          bridgeClient: preClient,
          isTokenAutoRefreshEnabled: false,
        );
        final preEmits = <String?>[];
        final preSub = preCheck.onTokenChange.listen(preEmits.add);
        try {
          await preCheck.activate(providerAndroid: const AndroidDebugProvider());
          expect(preClient.isConnected, isFalse);
          final p1 = preCheck.getToken(false);
          final p2 = preCheck.getToken(false);
          final p3 = preCheck.getTokenResult(false);
          final p4 = preCheck.getTokenResult(false);
          final preJwt = (await p1)!;
          expect(await p2, equals(preJwt));
          final p3Res = (await p3)!;
          final p4Res = (await p4)!;
          expect(p3Res.token, equals(preJwt));
          expect(p4Res.token, equals(preJwt));
          final preExp = _expectValidJwt(
            preJwt,
            appId: _appPreconnect,
            projectId: projectId,
            ttlSeconds: 3600,
          );
          expect(p3Res.expirationTime, equals(DateTime.fromMillisecondsSinceEpoch(preExp)));
          await Future<void>.delayed(const Duration(milliseconds: 10));
          expect(preEmits, equals(<String?>[preJwt]));
        } finally {
          await preSub.cancel();
          await preCheck.dispose();
          await preClient.disconnect();
        }

        if (!_hasLifecycleControlHost()) return;

        final control = AppCheckLifecycleHostControl(bridgeUri);
        final client = makeLiveAppCheckClient(bridgeUri);
        final opened = <PyricFirebaseAppCheckPlatform>[];
        final subs = <StreamSubscription<String?>>[];

        Future<PyricFirebaseAppCheckPlatform> openFor(String name, String appId) async {
          final app = await initLiveAppCheckApp(name: name, appId: appId, projectId: projectId);
          final instance = PyricFirebaseAppCheckPlatform(
            appInstance: app,
            bridgeClient: client,
            isTokenAutoRefreshEnabled: false,
          );
          opened.add(instance);
          await instance.activate(providerAndroid: const AndroidPlayIntegrityProvider());
          return instance;
        }

        try {
          await client.connect();

          // 1. Per-app coalescing with staggered joiners and concurrent limited-use mints.
          final primary = await openFor('lc-coal-p', _appCoalescePrimary);
          final secondary = await openFor('lc-coal-s', _appCoalesceSecondary);
          final pEmits = <String?>[];
          final sEmits = <String?>[];
          subs.add(primary.onTokenChange.listen(pEmits.add));
          subs.add(secondary.onTokenChange.listen(sEmits.add));

          await control.setHold(_appCoalescePrimary, true);
          await control.setHold(_appCoalesceSecondary, true);
          final cp1 = primary.getToken(false);
          await control.waitHeld(_appCoalescePrimary, 1);
          final cp2 = primary.getToken(false);
          final cp3 = primary.getToken(false);
          final cp4 = primary.getTokenResult(false);

          final cs1 = secondary.getToken(false);
          final cs2 = secondary.getToken(false);
          final cs3 = secondary.getTokenResult(false);
          await control.waitHeld(_appCoalesceSecondary, 1);

          final inFlightLimited = await Future.wait(<Future<String>>[
            primary.getLimitedUseToken(),
            primary.getLimitedUseToken(),
          ]);
          expect(inFlightLimited[0], isNot(equals(inFlightLimited[1])));
          for (final jwt in inFlightLimited) {
            _expectValidJwt(
              jwt,
              appId: _appCoalescePrimary,
              projectId: projectId,
              ttlSeconds: 300,
              requireJti: true,
            );
          }
          expect(pEmits, isEmpty);

          await control.setHold(_appCoalescePrimary, false);
          await control.setHold(_appCoalesceSecondary, false);
          await control.release(_appCoalescePrimary, 0);
          await control.release(_appCoalesceSecondary, 0);

          final pJwt = (await cp1.timeout(const Duration(seconds: 5)))!;
          expect(await cp2.timeout(const Duration(seconds: 5)), equals(pJwt));
          expect(await cp3.timeout(const Duration(seconds: 5)), equals(pJwt));
          expect((await cp4.timeout(const Duration(seconds: 5)))?.token, equals(pJwt));
          final sJwt = (await cs1.timeout(const Duration(seconds: 5)))!;
          expect(await cs2.timeout(const Duration(seconds: 5)), equals(sJwt));
          expect((await cs3.timeout(const Duration(seconds: 5)))?.token, equals(sJwt));
          expect(pJwt, isNot(equals(sJwt)));
          _expectValidJwt(pJwt, appId: _appCoalescePrimary, projectId: projectId, ttlSeconds: 3600);
          _expectValidJwt(sJwt, appId: _appCoalesceSecondary, projectId: projectId, ttlSeconds: 3600);
          expect(await primary.getToken(false), equals(pJwt));
          await Future<void>.delayed(const Duration(milliseconds: 10));
          expect(pEmits, equals(<String?>[pJwt]));
          expect(sEmits, equals(<String?>[sJwt]));

          // 2. Failed coalesced burst rejects every joiner and allows immediate recovery.
          final failRecover = await openFor('lc-fail', _appFailRecover);
          final frEmits = <String?>[];
          subs.add(failRecover.onTokenChange.listen(frEmits.add));
          await control.setHold(_appFailRecover, true);
          await control.failNext('appCheck.getToken', _appFailRecover, 'appCheck/throttled');
          final ff1 = failRecover.getToken(false);
          final fc1 = expectLater(ff1, throwsA(isAppCheckFirebaseError('throttled')));
          await control.waitHeld(_appFailRecover, 1);
          final ff2 = failRecover.getToken(false);
          final ff3 = failRecover.getTokenResult(false);
          final fc2 = expectLater(ff2, throwsA(isAppCheckFirebaseError('throttled')));
          final fc3 = expectLater(ff3, throwsA(isAppCheckFirebaseError('throttled')));
          await control.setHold(_appFailRecover, false);
          await control.release(_appFailRecover, 0);
          await Future.wait(<Future<void>>[fc1, fc2, fc3]).timeout(const Duration(seconds: 5));
          expect(frEmits, isEmpty);

          await control.setHold(_appFailRecover, true);
          final rr1 = failRecover.getToken(false);
          await control.waitHeld(_appFailRecover, 2);
          final rr2 = failRecover.getToken(false);
          final rr3 = failRecover.getTokenResult(false);
          await control.setHold(_appFailRecover, false);
          await control.release(_appFailRecover, 1);
          final rJwt = (await rr1.timeout(const Duration(seconds: 5)))!;
          expect(await rr2.timeout(const Duration(seconds: 5)), equals(rJwt));
          expect((await rr3.timeout(const Duration(seconds: 5)))?.token, equals(rJwt));
          await Future<void>.delayed(const Duration(milliseconds: 10));
          expect(frEmits, equals(<String?>[rJwt]));

          // 3. Cold getToken(false) / getTokenResult(false) joins an in-flight getToken(true).
          final forceJoin = await openFor('lc-fjoin', _appForceJoin);
          final fjEmits = <String?>[];
          subs.add(forceJoin.onTokenChange.listen(fjEmits.add));
          await control.setHold(_appForceJoin, true);
          final fj1 = forceJoin.getToken(true);
          await control.waitHeld(_appForceJoin, 1);
          final fj2 = forceJoin.getToken(false);
          final fj3 = forceJoin.getTokenResult(false);
          await Future<void>.delayed(const Duration(milliseconds: 15));
          await control.setHold(_appForceJoin, false);
          await control.release(_appForceJoin, 0);
          final fjJwt = (await fj1.timeout(const Duration(seconds: 5)))!;
          expect(await fj2.timeout(const Duration(seconds: 5)), equals(fjJwt));
          expect((await fj3.timeout(const Duration(seconds: 5)))?.token, equals(fjJwt));
          expect(await forceJoin.getToken(false), equals(fjJwt));
          await Future<void>.delayed(const Duration(milliseconds: 10));
          expect(fjEmits, equals(<String?>[fjJwt]));

          // 4. Out-of-order: getToken(false) joins newer getToken(true); stale reply cannot overwrite.
          final ooo = await openFor('lc-ooo', _appOutOfOrder);
          final oooEmits = <String?>[];
          subs.add(ooo.onTokenChange.listen(oooEmits.add));
          await control.setHold(_appOutOfOrder, true);
          final o1 = ooo.getToken(false);
          var o1Done = false;
          unawaited(o1.then((_) => o1Done = true, onError: (_) {}));
          await control.waitHeld(_appOutOfOrder, 1);
          final o2 = ooo.getToken(true);
          await control.waitHeld(_appOutOfOrder, 2);
          final o3 = ooo.getToken(false);
          await Future<void>.delayed(const Duration(milliseconds: 15));
          await control.release(_appOutOfOrder, 1);
          final t2 = (await o2.timeout(const Duration(seconds: 5)))!;
          expect(await o3.timeout(const Duration(seconds: 5)), equals(t2));
          expect(o1Done, isFalse);

          await control.release(_appOutOfOrder, 0);
          final t1 = (await o1.timeout(const Duration(seconds: 5)))!;
          expect(t1, isNot(equals(t2)));
          expect(await ooo.getToken(false), equals(t2));

          // While t2 is fresh, getToken(false) returns t2 immediately during held getTokenResult(true).
          final o4 = ooo.getTokenResult(true);
          await control.waitHeld(_appOutOfOrder, 3);
          expect(await ooo.getToken(false).timeout(const Duration(seconds: 5)), equals(t2));
          await control.setHold(_appOutOfOrder, false);
          await control.release(_appOutOfOrder, 2);
          final t3 = (await o4.timeout(const Duration(seconds: 5)))!.token;
          expect(t3, isNot(equals(t2)));
          expect(await ooo.getToken(false), equals(t3));
          await Future<void>.delayed(const Duration(milliseconds: 10));
          expect(oooEmits, equals(<String?>[t2, t3]));

          // 5. Overlapping forceRefresh failure preserves the earlier succeeding mint; limited-use failure stays isolated.
          final overlap = await openFor('lc-overlap', _appOverlapFail);
          final ovEmits = <String?>[];
          subs.add(overlap.onTokenChange.listen(ovEmits.add));
          await control.setHold(_appOverlapFail, true);
          final ov1 = overlap.getToken(true);
          await control.waitHeld(_appOverlapFail, 1);
          await control.setHold(_appOverlapFail, false);
          await control.failNext('appCheck.getToken', _appOverlapFail, 'appCheck/throttled');
          await expectLater(
            overlap.getToken(true),
            throwsA(isAppCheckFirebaseError('throttled')),
          );
          await control.release(_appOverlapFail, 0);
          final ovJwt = (await ov1.timeout(const Duration(seconds: 5)))!;
          expect(await overlap.getToken(false), equals(ovJwt));

          await control.failNext('appCheck.getLimitedUseToken', _appOverlapFail, 'appCheck/throttled');
          await expectLater(
            overlap.getLimitedUseToken(),
            throwsA(isAppCheckFirebaseError('throttled')),
          );
          expect(await overlap.getToken(false), equals(ovJwt));
          await Future<void>.delayed(const Duration(milliseconds: 10));
          expect(ovEmits, equals(<String?>[ovJwt]));
        } finally {
          for (final sub in subs) {
            await sub.cancel();
          }
          for (final instance in opened) {
            await instance.dispose();
          }
          await client.disconnect();
          control.close();
        }
      },
    );

    test(
      'mints a fresh 1-hour token for a recreated cold delegate when the host sandbox clock enters the 5-minute buffer',
      () async {
        final bridgeUri = resolveLiveAppCheckBridgeUri();
        if (bridgeUri == null || !_hasLifecycleControlHost()) {
          expect(appCheckRefreshBufferMillis, equals(_bufferMs));
          return;
        }

        final projectId = resolveLiveAppCheckProjectId();
        final baseMs = (DateTime.now().millisecondsSinceEpoch ~/ 1000) * 1000;
        final app = await initLiveAppCheckApp(
          name: 'lc-host-clock',
          appId: _appHostClock,
          projectId: projectId,
        );
        final control = AppCheckLifecycleHostControl(bridgeUri);
        final client = makeLiveAppCheckClient(bridgeUri);
        PyricFirebaseAppCheckPlatform? active;

        try {
          await control.setClockMillis(baseMs);
          await client.connect();

          active = PyricFirebaseAppCheckPlatform(
            appInstance: app,
            bridgeClient: client,
            isTokenAutoRefreshEnabled: false,
            clockMillis: () => baseMs,
          );
          await active.activate(providerAndroid: const AndroidPlayIntegrityProvider());
          final first = (await active.getTokenResult(false))!;
          expect(first.expirationTime!.millisecondsSinceEpoch, equals(baseMs + _standardTtlMs));
          await active.dispose();
          active = null;

          // 1 ms before the 5-minute buffer: cold delegate on the same port reuses the fresh host-cached token.
          const justFreshOffset = _standardTtlMs - _bufferMs - 1;
          await control.advanceClockMillis(justFreshOffset);
          active = PyricFirebaseAppCheckPlatform(
            appInstance: app,
            bridgeClient: client,
            isTokenAutoRefreshEnabled: false,
            clockMillis: () => baseMs + justFreshOffset,
          );
          await active.activate(providerAndroid: const AndroidPlayIntegrityProvider());
          expect(await active.getToken(false), equals(first.token));
          await active.dispose();
          active = null;

          // Exact 5-minute buffer boundary: cold delegate sending forceRefresh: false gets a fresh 1-hour JWT.
          await control.advanceClockMillis(1);
          final boundaryMs = baseMs + _standardTtlMs - _bufferMs;
          active = PyricFirebaseAppCheckPlatform(
            appInstance: app,
            bridgeClient: client,
            isTokenAutoRefreshEnabled: false,
            clockMillis: () => boundaryMs,
          );
          await active.activate(providerAndroid: const AndroidPlayIntegrityProvider());
          final refreshed = (await active.getTokenResult(false))!;
          expect(refreshed.token, isNot(equals(first.token)));
          expect(
            refreshed.expirationTime!.millisecondsSinceEpoch,
            equals(boundaryMs + _standardTtlMs),
          );
          _expectValidJwt(
            refreshed.token,
            appId: _appHostClock,
            projectId: projectId,
            ttlSeconds: 3600,
          );
        } finally {
          await active?.dispose();
          await client.disconnect();
          await control.resetClock();
          control.close();
        }
      },
    );
  });
}
