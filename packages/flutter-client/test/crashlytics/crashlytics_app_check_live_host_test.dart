import 'dart:io';

import 'package:firebase_core/firebase_core.dart' show Firebase;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter/foundation.dart'
    show ErrorDescription, FlutterErrorDetails;
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_app_check.dart';
import 'package:pyric_firestore/pyric_crashlytics.dart';

import 'crashlytics_live_host_fixture.dart';

const String _primaryEnv = 'PYRIC_TEST_CRASHLYTICS_SECURITY_URL';
const String _projectId = 'demo-flutter-crashlytics-live';
const String _throttledProjectId = 'demo-fault-crashlytics-appcheck-throttled';

class _MutableTokenAppCheck extends FirebaseAppCheckPlatform {
  _MutableTokenAppCheck(this.token) : super();

  String? token;

  @override
  Future<String?> getToken([bool forceRefresh = false]) async => token;
}

Future<void> _exerciseAllTenOps(
  FirebaseCrashlytics crash,
  String label, {
  bool includeFlutterVariants = false,
}) async {
  await crash.setUserIdentifier('users/$label');
  await crash.setCustomKey('item', 'items/$label');
  await crash.setCustomKeysAndValues(<String, Object?>{'temp': true});
  await crash.setCustomKeysAndValues(<String, Object?>{'temp': null});
  await crash.log('$label-crumb');
  await crash.recordError(StateError('$label-err'), StackTrace.current);
  if (includeFlutterVariants) {
    await crash.recordFlutterError(
      FlutterErrorDetails(
        exception: FormatException('$label-flutter'),
        stack: StackTrace.current,
        context: ErrorDescription('rendering docs/$label'),
      ),
    );
    await crash.recordFlutterFatalError(
      FlutterErrorDetails(
        exception: StateError('$label-flutter-fatal'),
        stack: StackTrace.current,
      ),
    );
  }
  await crash.setCrashlyticsCollectionEnabled(false);
  await crash.recordError(StateError('$label-drop'), StackTrace.current);
  expect(await crash.checkForUnsentReports(), isTrue);
  await crash.deleteUnsentReports();
  await crash.recordError(StateError('$label-send'), StackTrace.current);
  await crash.sendUnsentReports();
  await crash.setCrashlyticsCollectionEnabled(null);
  if (includeFlutterVariants) {
    expect(() => crash.crash(), throwsA(isA<CrashlyticsSimulatedCrashError>()));
  }
  await crash.flush();
  await crash.didCrashOnPreviousExecution();
  await crash.getState();
  final state = await crash.fetchAppState();
  expect(state.userId, equals('users/$label'));
  expect(state.unsentReports, isEmpty);
}

void main() {
  HttpOverrides? previousHttpOverrides;
  late FirebaseAppCheckPlatform previousAppCheck;

  setUp(() async {
    previousHttpOverrides = HttpOverrides.current;
    HttpOverrides.global = null;
    previousAppCheck = FirebaseAppCheckPlatform.instance;
    Firebase.delegatePackingProperty = null;
    FirebasePlatform.instance = LiveCrashlyticsFirebasePlatform();
  });

  tearDown(() async {
    await FirebaseCrashlytics.clearInstancesForTest();
    final current = FirebaseAppCheckPlatform.instance;
    if (current is PyricFirebaseAppCheckPlatform && !current.isDisposed) {
      await current.dispose();
    }
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
    FirebaseAppCheckPlatform.instance = previousAppCheck;
    HttpOverrides.global = previousHttpOverrides;
  });

  group('Pyric Flutter Crashlytics live-host App Check attachment', () {
    test(
      'crashlytics-flutter#app-check-bridge-token-attachment: '
      'auto-mints RS256 tokens across all 10 ops, refreshes, and blocks bleed',
      () async {
        final primaryUri =
            resolveOptionalCrashlyticsEnvUri(_primaryEnv, requiredInLive: true);
        if (primaryUri == null) {
          for (final method in const <String>[
            'crashlytics.setUserId',
            'crashlytics.setCustomKeys',
            'crashlytics.log',
            'crashlytics.recordError',
            'crashlytics.setCollectionEnabled',
            'crashlytics.checkForUnsentReports',
            'crashlytics.sendUnsentReports',
            'crashlytics.deleteUnsentReports',
            'crashlytics.flush',
            'crashlytics.getState',
          ]) {
            expect(shouldSkipAppCheckForOpMethod(method), isTrue);
          }
          return;
        }

        final defaultApp = await Firebase.initializeApp(
          options: const FirebaseOptions(
            apiKey: 'demo-crashlytics-key',
            appId: '1:777777777777:android:flsecdefault',
            messagingSenderId: '777777777777',
            projectId: _projectId,
          ),
        );
        final secondaryApp = await Firebase.initializeApp(
          name: 'fl-sec-ac-secondary',
          options: const FirebaseOptions(
            apiKey: 'demo-crashlytics-key',
            appId: '1:777777777777:ios:flsecsecondary',
            messagingSenderId: '777777777777',
            projectId: _projectId,
          ),
        );
        final unactivatedApp = await initNamedCrashlyticsApp(
          'fl-sec-ac-unactivated',
          'flsecunact',
        );
        final refreshApp = await initNamedCrashlyticsApp(
          'fl-sec-ac-refresh',
          'flsecrefresh',
        );
        final lateApp = await initNamedCrashlyticsApp(
          'fl-sec-ac-late',
          'flseclate',
        );

        final bridge = (await connectLiveCrashlyticsBridge(primaryUri))!;
        final root = PyricFirebaseAppCheckPlatform.registerWith(
          bridgeClient: bridge,
          isTokenAutoRefreshEnabled: false,
        );
        addTearDown(root.dispose);

        // Activate without calling getToken() beforehand so Crashlytics auto-mints.
        final defaultAc = FirebaseAppCheckPlatform.instanceFor(app: defaultApp);
        await defaultAc.activate(providerAndroid: const AndroidDebugProvider());
        final secondaryAc =
            FirebaseAppCheckPlatform.instanceFor(app: secondaryApp);
        await secondaryAc.activate(providerApple: const AppleDebugProvider());
        expect(bridge.appCheckTokenProvider, isNotNull);

        FirebaseCrashlytics.registerWith(bridgeClient: bridge);
        final primary = FirebaseCrashlytics.instance;
        final secondary = FirebaseCrashlytics.instanceFor(app: secondaryApp);
        await _exerciseAllTenOps(
          primary,
          'u-default',
          includeFlutterVariants: true,
        );
        await _exerciseAllTenOps(secondary, 'u-secondary');

        // Unactivated secondary sharing the bridge with an active provider.
        final unactivated = FirebaseCrashlytics.instanceFor(app: unactivatedApp);
        await unactivated.setUserIdentifier('users/u-unact');
        await unactivated.log('unact-crumb');
        await unactivated.recordError(
          StateError('unact-err'),
          StackTrace.current,
        );
        await unactivated.fetchAppState();

        // Force-refresh propagates the newly minted RS256 token.
        final refreshAc = FirebaseAppCheckPlatform.instanceFor(app: refreshApp);
        await refreshAc.activate(providerAndroid: const AndroidDebugProvider());
        final refreshCrash = FirebaseCrashlytics.instanceFor(app: refreshApp);
        await refreshCrash.log('before-refresh');
        final refreshed = await refreshAc.getToken(true);
        expect(refreshed, isNotNull);
        await refreshCrash.log('after-refresh');

        // Instance created before activate() picks up activation dynamically.
        final lateCrash = FirebaseCrashlytics.instanceFor(
          app: lateApp,
          bridgeClient: bridge,
        );
        await lateCrash.log('before-activate');
        final lateAc = FirebaseAppCheckPlatform.instanceFor(app: lateApp);
        await lateAc.activate(providerAndroid: const AndroidDebugProvider());
        await lateCrash.log('after-activate');

        stdout.writeln('PYRIC_FLUTTER_CRASHLYTICS_APPCHECK_ALL_OPS_VERIFIED=1');
      },
    );

    test(
      'crashlytics-flutter#app-check-bridge-token-attachment: '
      'scopes registered roots/delegates, borrows bridges, and handles fallbacks',
      () async {
        final primaryUri =
            resolveOptionalCrashlyticsEnvUri(_primaryEnv, requiredInLive: true);
        if (primaryUri == null) {
          expect(
            PyricFirebaseAppCheckPlatform.resolveActivatedRegistered(null),
            isNull,
          );
          return;
        }

        final defaultApp = await Firebase.initializeApp(
          options: const FirebaseOptions(
            apiKey: 'demo-crashlytics-key',
            appId: '1:777777777777:android:flsecrootdef',
            messagingSenderId: '777777777777',
            projectId: _projectId,
          ),
        );
        final rootSecApp = await initNamedCrashlyticsApp(
          'fl-sec-ac-root-sec',
          'flsecrootsec',
        );
        final rootUnactApp = await initNamedCrashlyticsApp(
          'fl-sec-ac-root-unact',
          'flsecrootunact',
        );
        final crossUnactApp = await initNamedCrashlyticsApp(
          'fl-sec-ac-cross-unact',
          'flseccrossunact',
        );
        final borrowedApp = await initNamedCrashlyticsApp(
          'fl-sec-ac-borrowed',
          'flsecborrowed',
        );
        final throttledApp = await Firebase.initializeApp(
          name: 'fl-sec-ac-throttled',
          options: const FirebaseOptions(
            apiKey: 'demo-crashlytics-key',
            appId: '1:777777777777:android:flsecthrottled',
            messagingSenderId: '777777777777',
            projectId: _throttledProjectId,
          ),
        );
        final blankApp = await initNamedCrashlyticsApp(
          'fl-sec-ac-blank',
          'flsecblank',
        );
        final customApp = await initNamedCrashlyticsApp(
          'fl-sec-ac-custom',
          'flseccustom',
        );
        final methodChannelApp = await initNamedCrashlyticsApp(
          'fl-sec-ac-method-channel',
          'flsecmc',
        );

        final bridge = (await connectLiveCrashlyticsBridge(primaryUri))!;
        final root = PyricFirebaseAppCheckPlatform.registerWith(
          bridgeClient: bridge,
          isTokenAutoRefreshEnabled: false,
        );
        addTearDown(root.dispose);

        final rootDefDelegate =
            FirebaseAppCheckPlatform.instanceFor(app: defaultApp);
        await rootDefDelegate.activate(
          providerAndroid: const AndroidDebugProvider(),
        );
        final rootSecDelegate =
            FirebaseAppCheckPlatform.instanceFor(app: rootSecApp)
                as PyricFirebaseAppCheckPlatform;
        await rootSecDelegate.activate(
          providerAndroid: const AndroidDebugProvider(),
        );

        // Unactivated root passed to registerWith resolves per-app delegates.
        FirebaseCrashlytics.registerWith(bridgeClient: bridge, appCheck: root);
        await FirebaseCrashlytics.instance.log('root-default-unact-root');
        await FirebaseCrashlytics.instanceFor(app: rootSecApp)
            .log('root-sec-unact-root');
        await FirebaseCrashlytics.instanceFor(app: rootUnactApp)
            .log('root-unact-before');

        // Activating the root must not override or bleed onto secondary apps.
        await root.activate(providerAndroid: const AndroidDebugProvider());
        await FirebaseCrashlytics.instanceFor(app: rootSecApp)
            .log('root-sec-act-root');
        await FirebaseCrashlytics.instanceFor(app: rootUnactApp)
            .log('root-unact-after');

        // A bound delegate passed to registerWith must not bleed to another app.
        FirebaseCrashlytics.registerWith(
          bridgeClient: bridge,
          appCheck: rootSecDelegate,
        );
        await FirebaseCrashlytics.instanceFor(app: crossUnactApp)
            .log('cross-unact');
        await FirebaseCrashlytics.instanceFor(app: rootSecApp)
            .log('cross-self');

        // Explicit unactivated App Check suppresses the activated global delegate.
        final unactivatedOverride = PyricFirebaseAppCheckPlatform(
          appInstance: rootSecApp,
          bridgeClient: bridge,
          isTokenAutoRefreshEnabled: false,
        );
        addTearDown(unactivatedOverride.dispose);
        await FirebaseCrashlytics.instanceFor(
          app: rootSecApp,
          bridgeClient: bridge,
          appCheck: unactivatedOverride,
        ).log('explicit-unact-override');

        // Borrowed bridge from activated App Check stays alive after dispose().
        FirebaseCrashlytics.registerWith();
        final borrowedAc =
            FirebaseAppCheckPlatform.instanceFor(app: borrowedApp)
                as PyricFirebaseAppCheckPlatform;
        await borrowedAc.activate(
          providerAndroid: const AndroidDebugProvider(),
        );
        final borrowed = FirebaseCrashlytics.instanceFor(app: borrowedApp);
        expect(identical(borrowed.bridgeClient, bridge), isTrue);
        await borrowed.log('borrowed-bridge');
        await borrowed.dispose();
        expect(bridge.isDisposed, isFalse);
        expect(bridge.isConnected, isTrue);
        expect(bridge.appCheckTokenProvider, isNotNull);
        expect(borrowedAc.isDisposed, isFalse);

        // Root passed explicitly borrows a delegate's own emulator bridge.
        await borrowedAc.useAppCheckEmulator(primaryUri.host, primaryUri.port);
        final delegateBridge = borrowedAc.bridgeClient;
        expect(identical(delegateBridge, bridge), isFalse);
        final viaRoot = FirebaseCrashlytics.instanceFor(
          app: borrowedApp,
          appCheck: root,
        );
        expect(identical(viaRoot.bridgeClient, delegateBridge), isTrue);
        await viaRoot.log('borrowed-delegate-bridge');
        await viaRoot.dispose();
        expect(delegateBridge.isDisposed, isFalse);
        expect(delegateBridge.isConnected, isTrue);

        await borrowedAc.dispose();
        await FirebaseCrashlytics.instanceFor(
          app: borrowedApp,
          bridgeClient: bridge,
        ).log('after-appcheck-dispose');

        // Throttled App Check mint omits appCheckToken without dropping the log.
        final throttledAc = PyricFirebaseAppCheckPlatform(
          appInstance: throttledApp,
          bridgeClient: bridge,
          isTokenAutoRefreshEnabled: false,
        );
        addTearDown(throttledAc.dispose);
        await throttledAc.activate(
          providerAndroid: const AndroidDebugProvider(),
        );
        await FirebaseCrashlytics.instanceFor(
          app: throttledApp,
          bridgeClient: bridge,
          appCheck: throttledAc,
        ).log('throttled-still-delivered');

        // Null, empty, and whitespace-bearing tokens are omitted from the wire.
        final mutableAc = _MutableTokenAppCheck(null);
        final blankCrash = FirebaseCrashlytics.instanceFor(
          app: blankApp,
          bridgeClient: bridge,
          appCheck: mutableAc,
        );
        for (final (label, value) in const <(String, String?)>[
          ('null', null),
          ('empty', ''),
          ('spaces', '   '),
          ('tabs', '\t\n'),
          ('inner-space', 'bad token'),
        ]) {
          mutableAc.token = value;
          await blankCrash.log('blank-$label');
        }

        // Custom non-Pyric global FirebaseAppCheckPlatform attaches its token.
        final customMinter = PyricFirebaseAppCheckPlatform(
          appInstance: customApp,
          bridgeClient: bridge,
          isTokenAutoRefreshEnabled: false,
        );
        addTearDown(customMinter.dispose);
        await customMinter.activate(
          providerAndroid: const AndroidDebugProvider(),
        );
        final customJwt = await customMinter.getToken(false);
        expect(customJwt, isNotNull);
        FirebaseAppCheckPlatform.instance = _MutableTokenAppCheck(customJwt);
        await FirebaseCrashlytics.instanceFor(
          app: customApp,
          bridgeClient: bridge,
        ).log('custom-global');

        // Default unconfigured MethodChannelFirebaseAppCheck is safely ignored.
        FirebaseAppCheckPlatform.instance =
            MethodChannelFirebaseAppCheck(app: methodChannelApp);
        await FirebaseCrashlytics.instanceFor(
          app: methodChannelApp,
          bridgeClient: bridge,
        ).log('method-channel-ignored');

        stdout.writeln('PYRIC_FLUTTER_CRASHLYTICS_APPCHECK_SCOPING_VERIFIED=1');
      },
    );
  });
}
