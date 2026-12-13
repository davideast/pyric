import 'dart:io';

import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_ai.dart';
import 'package:pyric_firestore/pyric_app_check.dart';
import 'package:pyric_firestore/pyric_functions.dart';

import '../app_check/app_check_live_host_fixture.dart';

void main() {
  HttpOverrides? previousHttpOverrides;

  setUp(() async {
    previousHttpOverrides = HttpOverrides.current;
    HttpOverrides.global = null;
    FirebasePlatform.instance = LiveAppCheckFirebasePlatform();
    await FirebaseAI.clearInstancesForTest();
    await FirebaseFunctions.clearInstancesForTest();
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
  });

  tearDown(() async {
    await FirebaseAI.clearInstancesForTest();
    await FirebaseFunctions.clearInstancesForTest();
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
    HttpOverrides.global = previousHttpOverrides;
  });

  group('Pyric Flutter App Check live-host cross-service propagation', () {
    test(
      'propagates standard and limited-use tokens across opWithAppCheck, AI unary/stream, and callable call/stream without cross-app bleed',
      () async {
        final bridgeUri = resolveLiveAppCheckBridgeUri();
        if (bridgeUri == null) {
          expect(shouldSkipAppCheckForOpMethod('ai.generateContent'), isTrue);
          expect(shouldSkipAppCheckForOpMethod('crashlytics.log'), isTrue);
          expect(shouldSkipAppCheckForOpMethod('getVersion'), isFalse);
          expect(
            shouldSkipAppCheckForSubscriptionTarget(
              const <String, dynamic>{'service': 'ai', 'op': 'streamGenerateContent'},
            ),
            isTrue,
          );
          return;
        }

        final projectId = resolveLiveAppCheckProjectId();
        final defaultApp = await initLiveAppCheckApp(
          appId: liveAppCheckPrimaryAppId,
          projectId: projectId,
        );
        final secondaryApp = await initLiveAppCheckApp(
          name: 'secondary-unactivated-${DateTime.now().microsecondsSinceEpoch}',
          appId: liveAppCheckSecondaryAppId,
          projectId: projectId,
        );
        final faultApp = await initLiveAppCheckApp(
          name: 'fault-prop-${DateTime.now().microsecondsSinceEpoch}',
          appId: liveAppCheckPrimaryAppId,
          projectId: 'demo-fault-appcheck-throttled',
        );

        final client = makeLiveAppCheckClient(bridgeUri);
        PyricFirebaseAppCheckPlatform.registerWith(
          bridgeClient: client,
          isTokenAutoRefreshEnabled: false,
        );
        final primaryAppCheck = FirebaseAppCheckPlatform.instanceFor(app: defaultApp)
            as PyricFirebaseAppCheckPlatform;
        PyricFirebaseAppCheckPlatform? faultAppCheck;
        FirebaseFunctions? faultFunctions;
        FirebaseFunctions? secondaryFunctions;

        final emitted = <String?>[];
        final emitSub = primaryAppCheck.onTokenChange.listen(emitted.add);

        try {
          await client.connect();
          await primaryAppCheck.activate(
            providerAndroid: const AndroidPlayIntegrityProvider(),
          );

          if (!hasDedicatedAppCheckHost()) {
            // Generic cross-service suites share one unscripted AI broker race and no echo callable.
            await primaryAppCheck.opWithAppCheck('getVersion', <String, dynamic>{});
            await primaryAppCheck.opWithAppCheck(
              'getVersion',
              <String, dynamic>{},
              limitedUse: true,
            );
            expect(await primaryAppCheck.getToken(false), isNotNull);
            return;
          }

          // Limited-use AI before any standard mint proves ai.* skips generic standard attachment.
          final limitedAiModel = FirebaseAI.googleAI(
            app: defaultApp,
            bridgeClient: client,
            useLimitedUseAppCheckTokens: true,
          ).generativeModel(model: 'gemini-2.5-flash');
          final limGen = await limitedAiModel.generateContent(
            <Content>[Content.text('PROMPT_LIMITED_FIRST_UNARY')],
          );
          expect(limGen.candidates, isNotEmpty);
          final limStream = await limitedAiModel
              .generateContentStream(<Content>[Content.text('PROMPT_LIMITED_FIRST_STREAM')])
              .toList();
          expect(limStream, isNotEmpty);
          await Future<void>.delayed(const Duration(milliseconds: 10));
          expect(emitted, isEmpty, reason: 'Limited-use AI must not trigger a standard mint.');

          // opWithAppCheck standard attaches cached standard token and forwards actAs + timeout.
          final stdResp = await primaryAppCheck.opWithAppCheck(
            'ai.generateContent',
            makeLiveAiParams('PROMPT_OP_STD_ONE'),
            actAs: const <String, dynamic>{'mode': 'anon'},
            timeout: const Duration(seconds: 20),
          );
          expect(stdResp, isA<Map>());
          final cachedStandard = await primaryAppCheck.getToken(false);
          expect(cachedStandard, isNotNull);
          expect(liveJwtTtlSeconds(cachedStandard!), equals(3600));

          // Blank, whitespace, and non-string appCheckToken entries are replaced with cached standard.
          for (final entry in <MapEntry<String, Object?>>[
            const MapEntry<String, Object?>('PROMPT_OP_STD_EMPTY', ''),
            const MapEntry<String, Object?>('PROMPT_OP_STD_SPACE', '   '),
            const MapEntry<String, Object?>('PROMPT_OP_STD_NONSTR', 123),
          ]) {
            await primaryAppCheck.opWithAppCheck(
              'ai.generateContent',
              makeLiveAiParams(entry.key, appCheckToken: entry.value),
            );
          }

          // Pre-populated non-empty token is preserved as-is.
          final preLimited = await primaryAppCheck.getLimitedUseToken();
          expect(liveJwtTtlSeconds(preLimited), equals(300));
          await primaryAppCheck.opWithAppCheck(
            'ai.generateContent',
            makeLiveAiParams('PROMPT_OP_PRESERVED', appCheckToken: preLimited),
          );

          // Pre-populated forged token reaches the real AI gate and is rejected unauthenticated.
          await expectLater(
            primaryAppCheck.opWithAppCheck(
              'ai.generateContent',
              makeLiveAiParams('PROMPT_OP_FORGED', appCheckToken: 'forged.invalid.jwt'),
            ),
            throwsA(
              isA<PyricBridgeException>()
                  .having((err) => err.code, 'code', equals('ai/UNAUTHENTICATED')),
            ),
          );

          // opWithAppCheck limitedUse mints fresh limited tokens without touching cached standard.
          await primaryAppCheck.opWithAppCheck(
            'ai.generateContent',
            makeLiveAiParams('PROMPT_OP_LIM_ONE'),
            limitedUse: true,
          );
          await primaryAppCheck.opWithAppCheck(
            'ai.generateContent',
            makeLiveAiParams('PROMPT_OP_LIM_TWO'),
            limitedUse: true,
          );
          expect(await primaryAppCheck.getToken(false), equals(cachedStandard));

          // Standard implicit AI (unary generate + countTokens + stream).
          final stdAiModel = FirebaseAI.googleAI(
            app: defaultApp,
            bridgeClient: client,
          ).generativeModel(model: 'gemini-2.5-flash');
          await stdAiModel.generateContent(<Content>[Content.text('PROMPT_STD_UNARY')]);
          final counted = await stdAiModel.countTokens(<Content>[Content.text('PROMPT_STD_COUNT')]);
          expect(counted.totalTokens, greaterThan(0));
          final stdStream = await stdAiModel
              .generateContentStream(<Content>[Content.text('PROMPT_STD_STREAM')])
              .toList();
          expect(stdStream, isNotEmpty);

          // Functions.instance resolves activated [DEFAULT] delegate implicitly.
          FirebaseFunctions.registerWith(bridgeClient: client);
          final defaultFunctions = FirebaseFunctions.instance;
          final stdCall = await defaultFunctions
              .httpsCallable('echoAppCheck')
              .call<Map<String, dynamic>>(<String, Object?>{'kind': 'std'});
          expect(stdCall.data['appCheckPresent'], isTrue);
          expect(stdCall.data['appCheckToken'], equals(cachedStandard));

          final limCall = await defaultFunctions
              .httpsCallable(
                'echoAppCheck',
                options: const HttpsCallableOptions(limitedUseAppCheckToken: true),
              )
              .call<Map<String, dynamic>>(<String, Object?>{'kind': 'lim'});
          final limCallToken = limCall.data['appCheckToken'] as String;
          expect(limCallToken, isNot(equals(cachedStandard)));
          expect(liveJwtTtlSeconds(limCallToken), equals(300));

          String? streamedToken;
          await for (final event in defaultFunctions
              .httpsCallable('echoAppCheck')
              .stream<Map<String, dynamic>, Map<String, dynamic>>(
                <String, Object?>{'kind': 'stream'},
              )) {
            if (event case Result<Map<String, dynamic>, Map<String, dynamic>>(:final result)) {
              streamedToken = result.data['appCheckToken'] as String?;
            }
          }
          expect(streamedToken, equals(cachedStandard));

          // Secondary unactivated app sharing the bridge must not inherit default's token.
          final secondaryAi = FirebaseAI.googleAI(
            app: secondaryApp,
            bridgeClient: client,
          ).generativeModel(model: 'gemini-2.5-flash');
          await secondaryAi.generateContent(
            <Content>[Content.text('PROMPT_SECONDARY_NO_BLEED_UNARY')],
          );
          await secondaryAi
              .generateContentStream(
                <Content>[Content.text('PROMPT_SECONDARY_NO_BLEED_STREAM')],
              )
              .toList();

          secondaryFunctions = FirebaseFunctions.instanceFor(
            app: secondaryApp,
            bridgeClient: client,
          );
          final secondaryCall = await secondaryFunctions
              .httpsCallable('echoAppCheck')
              .call<Map<String, dynamic>>(null);
          expect(secondaryCall.data['appCheckPresent'], isFalse);

          // Faulty mint: opWithAppCheck and limited-use callable propagate throttled;
          // non-limited callable omits X-Firebase-AppCheck.
          faultAppCheck = PyricFirebaseAppCheckPlatform(
            appInstance: faultApp,
            bridgeClient: client,
            isTokenAutoRefreshEnabled: false,
          );
          await faultAppCheck.activate(providerAndroid: const AndroidDebugProvider());
          await expectLater(
            faultAppCheck.opWithAppCheck(
              'ai.generateContent',
              makeLiveAiParams('PROMPT_FAULT_OP_MUST_NOT_SEND'),
            ),
            throwsA(isAppCheckFirebaseError('throttled')),
          );

          faultFunctions = FirebaseFunctions.instanceFor(
            app: faultApp,
            bridgeClient: client,
            appCheckPlatform: faultAppCheck,
          );
          final faultStd = await faultFunctions
              .httpsCallable('echoAppCheck')
              .call<Map<String, dynamic>>(null);
          expect(faultStd.data['appCheckPresent'], isFalse);
          await expectLater(
            faultFunctions
                .httpsCallable(
                  'echoAppCheck',
                  options: const HttpsCallableOptions(limitedUseAppCheckToken: true),
                )
                .call<Map<String, dynamic>>(null),
            throwsA(isAppCheckFirebaseError('throttled')),
          );

          await Future<void>.delayed(const Duration(milliseconds: 10));
          expect(emitted, equals(<String?>[cachedStandard]));
        } finally {
          await emitSub.cancel();
          await secondaryFunctions?.dispose();
          await faultFunctions?.dispose();
          await faultAppCheck?.dispose();
          await FirebaseAI.clearInstancesForTest();
          await FirebaseFunctions.clearInstancesForTest();
          await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
          await client.disconnect();
        }
      },
    );
  });
}
