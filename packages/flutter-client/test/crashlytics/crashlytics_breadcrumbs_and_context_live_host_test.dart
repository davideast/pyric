import 'dart:io';

import 'package:firebase_core/firebase_core.dart' show Firebase;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_app_check.dart';
import 'package:pyric_firestore/pyric_crashlytics.dart';

import 'crashlytics_live_host_fixture.dart';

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

  group('Pyric Flutter Crashlytics breadcrumbs and context live-host', () {
    test(
      'crashlytics-flutter#log-and-user-identifier: records per-app user '
      'identifiers, updates, clearing, truncation, and FIFO breadcrumbs',
      () async {
        final liveUri = resolveLiveCrashlyticsBridgeUri();
        final bridge = await connectLiveCrashlyticsBridge(liveUri);
        final appA = await initNamedCrashlyticsApp('fl-bc-log-a', 'flbcloga');
        final appB = await initNamedCrashlyticsApp('fl-bc-log-b', 'flbclogb');

        var tickA = 2000;
        var tickB = 5000;
        final crashA = FirebaseCrashlytics.instanceFor(
          app: appA,
          bridgeClient: bridge,
          clockMillis: () => tickA++,
        );
        final crashB = FirebaseCrashlytics.instanceFor(
          app: appB,
          bridgeClient: bridge,
          clockMillis: () => tickB++,
        );

        final initial = await crashA.fetchAppState();
        expect(initial.userId, isNull);
        expect(initial.logs, isEmpty);
        expect(initial.reports, isEmpty);

        await crashA.setUserIdentifier('users/u-1');
        await crashA.log('opened items/item-1');
        await crashA.log('');
        await crashA.log('line-1\nline-2');
        await crashA.recordError(StateError('first'), StackTrace.current);

        await crashA.setUserIdentifier('users/u-2');
        await crashA.log('saved docs/doc-1');
        await crashA.recordError(StateError('second'), StackTrace.current);

        await crashA.setUserIdentifier('');
        await crashA.recordError(StateError('cleared'), StackTrace.current);

        final surrogateUid = '${'u' * 1023}\u{1F600}tail';
        await crashA.setUserIdentifier(surrogateUid);
        final afterSurrogate = await crashA.fetchAppState();
        expect(afterSurrogate.userId, equals('u' * 1023));
        expect(afterSurrogate.userId, hasLength(1023));

        await crashA.setUserIdentifier('v' * 1100);

        await crashB.setUserIdentifier('users/u-other');
        await crashB.log('opened docs/doc-other');
        await crashB.recordError(StateError('other'), StackTrace.current);

        final stateA = await crashA.fetchAppState();
        final stateB = await crashB.fetchAppState();

        expect(stateA.userId, equals('v' * 1024));
        expect(
          stateA.logs.map((e) => e.message).toList(),
          equals(<String>[
            'opened items/item-1',
            '',
            'line-1\nline-2',
            'saved docs/doc-1',
          ]),
        );
        expect(
          stateA.logs.map((e) => e.timestampMs).toList(),
          equals(<int>[2000, 2001, 2002, 2004]),
        );
        expect(stateA.reports, hasLength(3));
        expect(stateA.reports[0].userId, equals('users/u-1'));
        expect(
          stateA.reports[0].breadcrumbs.map((b) => b.message).toList(),
          equals(<String>['opened items/item-1', '', 'line-1\nline-2']),
        );
        expect(
          stateA.reports[0].breadcrumbs.map((b) => b.timestampMs).toList(),
          equals(<int>[2000, 2001, 2002]),
        );
        expect(stateA.reports[1].userId, equals('users/u-2'));
        expect(
          stateA.reports[1].breadcrumbs.map((b) => b.message).toList(),
          equals(<String>[
            'opened items/item-1',
            '',
            'line-1\nline-2',
            'saved docs/doc-1',
          ]),
        );
        expect(stateA.reports[2].userId, equals(''));
        expect(stateA.reports[2].breadcrumbs, hasLength(4));

        expect(stateB.userId, equals('users/u-other'));
        expect(
          stateB.logs.map((e) => e.message).toList(),
          equals(<String>['opened docs/doc-other']),
        );
        expect(stateB.reports, hasLength(1));
        expect(stateB.reports.single.userId, equals('users/u-other'));
        expect(
          stateB.reports.single.breadcrumbs.map((b) => b.message).toList(),
          equals(<String>['opened docs/doc-other']),
        );

        if (liveUri != null) {
          print('PYRIC_FLUTTER_CRASHLYTICS_LOG_USER_VERIFIED=1');
        }
      },
    );

    test(
      'crashlytics-flutter#log-and-user-identifier: serializes concurrent '
      'mutations, recordError, and 70-log burst in strict FIFO order',
      () async {
        final liveUri = resolveLiveCrashlyticsBridgeUri();
        final bridge = await connectLiveCrashlyticsBridge(liveUri);
        final appA = await initNamedCrashlyticsApp('fl-bc-order-a', 'flbcordera');
        final appB = await initNamedCrashlyticsApp('fl-bc-order-b', 'flbcorderb');

        FirebaseAppCheckPlatform? delayedAppCheck;
        if (bridge != null) {
          PyricFirebaseAppCheckPlatform.registerWith(bridgeClient: bridge);
          final realAppCheck = FirebaseAppCheckPlatform.instanceFor(app: appA);
          await realAppCheck.activate(
            providerAndroid: const AndroidDebugProvider(),
          );
          final warmed = await realAppCheck.getToken(false);
          expect(warmed, isNotNull);
          // Delay call 3 (setUserIdentifier, right after the 2 awaited seeds).
          delayedAppCheck = DelayedCallAppCheck(
            realAppCheck,
            delayCallIndex: 3,
          );
        }

        var tickA = 3000;
        final crashA = FirebaseCrashlytics.instanceFor(
          app: appA,
          bridgeClient: bridge,
          appCheck: delayedAppCheck,
          clockMillis: () => tickA++,
        );
        await crashA.log('seed');
        await crashA.setCustomKey('temp', 'drop-me');

        final fUser = crashA.setUserIdentifier('users/u-ordered');
        final fLog1 = crashA.log('step-1');
        final fLog2 = crashA.log('step-2');
        final fKey = crashA.setCustomKey('scope', 'items/item-1');
        final fBatch = crashA.setCustomKeysAndValues(<String, Object?>{
          'temp': null,
          'count': 2,
        });
        final fRec = crashA.recordError(
          StateError('ordered-failure'),
          StackTrace.current,
        );
        final fFlush = crashA.flush();
        final fState = crashA.fetchAppState();

        await Future.wait<Object?>([
          fUser,
          fLog1,
          fLog2,
          fKey,
          fBatch,
          fRec,
          fFlush,
          fState,
        ]);
        final stateA = await fState;
        expect(stateA.userId, equals('users/u-ordered'));
        expect(
          stateA.customKeys,
          equals(<String, Object>{'scope': 'items/item-1', 'count': 2}),
        );
        expect(
          stateA.logs.map((e) => e.message).toList(),
          equals(<String>['seed', 'step-1', 'step-2']),
        );
        expect(stateA.reports, hasLength(1));
        final reportA = stateA.reports.single;
        expect(reportA.flushed, isTrue);
        expect(reportA.userId, equals('users/u-ordered'));
        expect(
          reportA.breadcrumbs.map((b) => b.message).toList(),
          equals(<String>['seed', 'step-1', 'step-2']),
        );
        expect(
          reportA.breadcrumbs.map((b) => b.timestampMs).toList(),
          equals(<int>[3000, 3001, 3002]),
        );
        expect(
          reportA.customKeys,
          equals(<String, Object>{'scope': 'items/item-1', 'count': 2}),
        );
        expect(
          reportA.attributes,
          equals(<String, Object?>{'scope': 'items/item-1', 'count': 2}),
        );

        var tickB = 4000;
        final crashB = FirebaseCrashlytics.instanceFor(
          app: appB,
          bridgeClient: bridge,
          clockMillis: () => tickB++,
        );
        final burst = <Future<void>>[
          for (var i = 0; i < 70; i++) crashB.log('burst-$i'),
          crashB.recordError(StateError('after-burst'), StackTrace.current),
        ];
        await Future.wait(burst);

        final stateB = await crashB.fetchAppState();
        expect(stateB.logs, hasLength(70));
        expect(
          stateB.logs.map((e) => e.message).toList(),
          equals(List<String>.generate(70, (i) => 'burst-$i')),
        );
        final burstCrumbs = stateB.reports.single.breadcrumbs;
        expect(burstCrumbs, hasLength(maxCrashlyticsBreadcrumbs));
        expect(
          burstCrumbs.map((b) => b.message).toList(),
          equals(List<String>.generate(64, (i) => 'burst-${i + 6}')),
        );
        expect(
          burstCrumbs.map((b) => b.timestampMs).toList(),
          equals(List<int>.generate(64, (i) => 4006 + i)),
        );

        if (liveUri != null) {
          print('PYRIC_FLUTTER_CRASHLYTICS_FIFO_ORDER_VERIFIED=1');
        }
      },
    );

    test(
      'crashlytics-flutter#custom-keys-and-null-deletion: persists scalars, '
      'deletes via null, enforces 64-key cap, and preserves own prototype keys',
      () async {
        final liveUri = resolveLiveCrashlyticsBridgeUri();
        final bridge = await connectLiveCrashlyticsBridge(liveUri);
        final keysApp = await initNamedCrashlyticsApp('fl-bc-keys', 'flbckeys');
        final capApp = await initNamedCrashlyticsApp('fl-bc-keys-cap', 'flbckeyscap');
        final otherApp = await initNamedCrashlyticsApp('fl-bc-keys-other', 'flbckeysoth');

        final crash = FirebaseCrashlytics.instanceFor(
          app: keysApp,
          bridgeClient: bridge,
        );
        final other = FirebaseCrashlytics.instanceFor(
          app: otherApp,
          bridgeClient: bridge,
        );

        final exactScalars = <String, Object>{
          'emptyStr': '',
          'zero': 0,
          'negInt': -7,
          'maxSafe': 9007199254740991,
          'minSafe': -9007199254740991,
          'ratio': 0.25,
          'negDouble': -3.5,
          'largePos': 1e20,
          'largeNeg': -1e20,
          'maxFinite': double.maxFinite,
          'minPositive': double.minPositive,
          'flagTrue': true,
          'flagFalse': false,
          'reason': 'user-reason',
          '__proto__': 'proto-val',
          'constructor': 'ctor-val',
          'toString': 'str-val',
        };
        await crash.setCustomKey('  trimmed  ', 'items/item-1');
        await crash.setCustomKey('longVal', '${'x' * 1023}\u{1F600}end');
        await crash.setCustomKey('k' * 1050, 'ok');
        await crash.setCustomKey('negZero', -0.0);
        for (final entry in exactScalars.entries) {
          await crash.setCustomKey(entry.key, entry.value);
        }

        await crash.setCustomKeysAndValues(const <String, Object?>{});
        await crash.recordError(
          StateError('before-delete'),
          StackTrace.current,
          reason: 'report-override',
        );

        await crash.setCustomKeysAndValues(<String, Object?>{
          'zero': 'now-string',
          '  trimmed  ': null,
          'missing': null,
          '  dup  ': 'first',
          'dup': null,
          'keep': null,
          '  keep  ': 'second',
          '__proto__': null,
          'constructor': null,
          'toString': null,
        });
        await crash.recordError(
          StateError('after-delete'),
          StackTrace.current,
        );

        final state = await crash.fetchAppState();
        final before = state.reports[0];
        expect(before.customKeys['trimmed'], equals('items/item-1'));
        expect(before.customKeys['longVal'], equals('x' * 1023));
        expect(before.customKeys['k' * 1024], equals('ok'));
        expect((before.customKeys['negZero'] as num).toDouble(), equals(0.0));
        for (final entry in exactScalars.entries) {
          expect(before.customKeys[entry.key], equals(entry.value));
        }
        expect(before.attributes['reason'], equals('report-override'));
        expect(before.attributes['__proto__'], equals('proto-val'));

        final after = state.reports[1];
        expect(after.customKeys['zero'], equals('now-string'));
        expect(after.customKeys['keep'], equals('second'));
        expect(after.attributes['reason'], equals('user-reason'));
        for (final removed in const <String>[
          'trimmed',
          'missing',
          'dup',
          '__proto__',
          'constructor',
          'toString',
        ]) {
          expect(state.customKeys.containsKey(removed), isFalse);
          expect(after.customKeys.containsKey(removed), isFalse);
          expect(after.attributes.containsKey(removed), isFalse);
        }

        if (bridge != null) {
          final fresh = FirebaseCrashlytics.instanceFor(
            app: keysApp,
            bridgeClient: bridge,
          );
          await fresh.setCustomKeysAndValues(<String, Object?>{'keep': null});
          final afterFresh = await fresh.fetchAppState();
          expect(afterFresh.customKeys.containsKey('keep'), isFalse);
        }

        expect((await other.fetchAppState()).customKeys, isEmpty);

        final capCrash = FirebaseCrashlytics.instanceFor(
          app: capApp,
          bridgeClient: bridge,
        );
        await capCrash.setCustomKeysAndValues(<String, Object?>{
          for (var i = 0; i < maxCrashlyticsCustomKeys; i++) 'k-$i': i,
        });
        await capCrash.setCustomKey('k-64', 'ignored');
        await capCrash.setCustomKeysAndValues(<String, Object?>{
          'k-65': 'ignored',
        });
        await capCrash.setCustomKey('k-0', 'updated');
        await capCrash.setCustomKeysAndValues(<String, Object?>{
          'k-64': 'inserted',
          'k-1': null,
          'k-66': 'ignored',
        });
        await expectLater(
          () => capCrash.setCustomKey('   ', 'bad'),
          throwsArgumentError,
        );
        await expectLater(
          () => capCrash.setCustomKey('k-67', <int>[1]),
          throwsArgumentError,
        );
        await capCrash.recordError(StateError('at-cap'), StackTrace.current);

        final capState = await capCrash.fetchAppState();
        final capReport = capState.reports.single;
        expect(capState.customKeys, hasLength(maxCrashlyticsCustomKeys));
        expect(capState.customKeys['k-0'], equals('updated'));
        expect(capState.customKeys['k-64'], equals('inserted'));
        expect(capState.customKeys.containsKey('k-1'), isFalse);
        expect(capState.customKeys.containsKey('k-65'), isFalse);
        expect(capState.customKeys.containsKey('k-66'), isFalse);
        expect(capReport.customKeys, equals(capState.customKeys));
        expect(capReport.attributes, equals(capState.customKeys));

        if (liveUri != null) {
          print('PYRIC_FLUTTER_CRASHLYTICS_KEYS_VERIFIED=1');
        }
      },
    );

    test(
      'crashlytics-flutter#breadcrumb-ring-cap-and-key-validation: caps '
      'rolling breadcrumbs at 64 FIFO entries and isolates fresh instances',
      () async {
        final liveUri = resolveLiveCrashlyticsBridgeUri();
        final bridge = await connectLiveCrashlyticsBridge(liveUri);
        final ringApp = await initNamedCrashlyticsApp('fl-bc-ring', 'flbcring');

        var tick = 1000;
        final crash = FirebaseCrashlytics.instanceFor(
          app: ringApp,
          bridgeClient: bridge,
          clockMillis: () => tick,
        );
        for (var i = 0; i < 64; i++) {
          tick = 1000 + i;
          await crash.log('crumb-$i');
        }
        await crash.recordError(StateError('at-64'), StackTrace.current);

        tick = 1064;
        await crash.log('crumb-64');
        await crash.recordError(StateError('at-65'), StackTrace.current);

        for (var i = 65; i < 70; i++) {
          tick = 1000 + i;
          await crash.log('crumb-$i');
        }
        await crash.recordError(StateError('at-70'), StackTrace.current);

        final state = await crash.fetchAppState();
        expect(state.logs, hasLength(70));
        expect(
          state.reports[0].breadcrumbs.map((b) => b.message).toList(),
          equals(List<String>.generate(64, (i) => 'crumb-$i')),
        );
        expect(
          state.reports[1].breadcrumbs.map((b) => b.message).toList(),
          equals(List<String>.generate(64, (i) => 'crumb-${i + 1}')),
        );
        expect(
          state.reports[2].breadcrumbs.map((b) => b.message).toList(),
          equals(List<String>.generate(64, (i) => 'crumb-${i + 6}')),
        );
        expect(
          state.reports[2].breadcrumbs.map((b) => b.timestampMs).toList(),
          equals(List<int>.generate(64, (i) => 1006 + i)),
        );

        final fresh = FirebaseCrashlytics.instanceFor(
          app: ringApp,
          bridgeClient: bridge,
          clockMillis: () => 9000,
        );
        await fresh.recordError(StateError('fresh-empty'), StackTrace.current);
        await fresh.log('fresh-0');
        await fresh.recordError(StateError('fresh-one'), StackTrace.current);

        final freshState = await fresh.fetchAppState();
        final freshEmpty = freshState.reports[freshState.reports.length - 2];
        final freshOne = freshState.reports.last;
        expect(freshEmpty.breadcrumbs, isEmpty);
        expect(
          freshOne.breadcrumbs.map((b) => b.message).toList(),
          equals(<String>['fresh-0']),
        );
        if (liveUri != null) {
          expect(freshState.logs, hasLength(71));
          expect(freshState.reports, hasLength(5));
          print('PYRIC_FLUTTER_CRASHLYTICS_RING_CAP_VERIFIED=1');
        }
      },
    );

    test(
      'crashlytics-flutter#breadcrumb-ring-cap-and-key-validation: normalizes '
      'NaN/Infinity doubles and rejects blank keys or non-scalar values',
      () async {
        final liveUri = resolveLiveCrashlyticsBridgeUri();
        final bridge = await connectLiveCrashlyticsBridge(liveUri);
        final app = await initNamedCrashlyticsApp('fl-bc-validate', 'flbcvalidate');
        final crash = FirebaseCrashlytics.instanceFor(
          app: app,
          bridgeClient: bridge,
        );

        await crash.setCustomKey('nanVal', double.nan);
        await crash.setCustomKey('negNanVal', -double.nan);
        await crash.setCustomKey('posInfVal', double.infinity);
        await crash.setCustomKey('negInfVal', double.negativeInfinity);
        await crash.setCustomKeysAndValues(<String, Object?>{
          'batchNan': double.nan,
          'batchNegNan': -double.nan,
          'batchPosInf': double.infinity,
          'batchNegInf': double.negativeInfinity,
        });
        await crash.setCustomKey('score', 1.5);
        await crash.setCustomKey('score', double.nan);
        expect((await crash.fetchAppState()).customKeys['score'], equals('NaN'));
        await crash.setCustomKey('score', 2.5);

        for (final blank in const <String>['', ' ', '   ', '\t\n\r', '\u00A0', '\uFEFF']) {
          await expectLater(() => crash.setCustomKey(blank, 'bad'), throwsArgumentError);
        }

        final nonScalars = <Object>[
          <String>['a'],
          <String, int>{'a': 1},
          <int>{1},
          DateTime.utc(2026, 1, 1),
          BigInt.from(7),
          const Duration(seconds: 1),
          Object(),
          #sym,
          ('a', 1),
          () {},
        ];
        for (final value in nonScalars) {
          await expectLater(() => crash.setCustomKey('badScalar', value), throwsArgumentError);
        }

        final invalidBatches = <Map<String, Object?>>[
          <String, Object?>{'': 'bad'},
          <String, Object?>{'   ': null},
          <String, Object?>{'\t\n': 1},
          <String, Object?>{'\u00A0': null},
          <String, Object?>{'shouldNotLeak': 'ok', '   ': 'bad'},
          <String, Object?>{'shouldNotLeak': 'ok', 'badList': <int>[1]},
          <String, Object?>{
            'score': null,
            'badMap': <String, Object>{'x': true},
          },
          <String, Object?>{'badSet': <String>{'x'}},
          <String, Object?>{'badBigInt': BigInt.one},
          <String, Object?>{'badDate': DateTime.utc(2026, 1, 1)},
        ];
        for (final batch in invalidBatches) {
          await expectLater(() => crash.setCustomKeysAndValues(batch), throwsArgumentError);
        }

        await crash.recordError(StateError('validated'), StackTrace.current);
        final expected = <String, Object>{
          'nanVal': 'NaN',
          'negNanVal': 'NaN',
          'posInfVal': 'Infinity',
          'negInfVal': '-Infinity',
          'batchNan': 'NaN',
          'batchNegNan': 'NaN',
          'batchPosInf': 'Infinity',
          'batchNegInf': '-Infinity',
          'score': 2.5,
        };
        final state = await crash.fetchAppState();
        expect(state.customKeys, equals(expected));
        expect(state.reports.single.customKeys, equals(expected));
        expect(state.reports.single.attributes, equals(expected));

        if (liveUri != null) {
          print('PYRIC_FLUTTER_CRASHLYTICS_VALIDATE_VERIFIED=1');
        }
      },
    );
  });
}
