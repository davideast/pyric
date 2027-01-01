import 'dart:async';

import 'package:firebase_app_check_platform_interface/firebase_app_check_platform_interface.dart';
import 'package:firebase_auth_platform_interface/firebase_auth_platform_interface.dart';
import 'package:firebase_core/firebase_core.dart' show Firebase;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_auth.dart' show PyricBridgeClient;
import 'package:pyric_firestore/pyric_functions.dart';

import 'functions_live_host_helpers.dart';

class _RecordingTransport implements FunctionsHttpTransport {
  final List<({Uri uri, Map<String, String> headers})> calls =
      <({Uri uri, Map<String, String> headers})>[];
  int closeCount = 0;

  @override
  Future<FunctionsHttpResponse> postJson({
    required Uri uri,
    required Map<String, String> headers,
    required String body,
  }) async {
    calls.add((uri: uri, headers: Map<String, String>.from(headers)));
    return const FunctionsHttpResponse(statusCode: 200, body: '{"result":{"ok":true}}');
  }

  @override
  Future<FunctionsSseStreamResponse> postSse({
    required Uri uri,
    required Map<String, String> headers,
    required String body,
  }) async {
    calls.add((uri: uri, headers: Map<String, String>.from(headers)));
    return const FunctionsSseStreamResponse(
      statusCode: 200,
      byteStream: Stream<List<int>>.empty(),
    );
  }

  @override
  void close() {
    closeCount += 1;
  }
}

class _StubMultiFactor extends MultiFactorPlatform {
  _StubMultiFactor(super.auth);
}

class _StubUser extends UserPlatform {
  final String token;

  _StubUser(FirebaseAuthPlatform auth, String uid, this.token)
      : super(
          auth,
          _StubMultiFactor(auth),
          InternalUserDetails(
            userInfo: InternalUserInfo(
              uid: uid,
              isAnonymous: false,
              isEmailVerified: true,
              providerId: 'firebase',
            ),
            providerData: const <Map<Object?, Object?>>[],
          ),
        );

  @override
  Future<String> getIdToken(bool forceRefresh) async => token;
}

class _StubAuthPlatform extends FirebaseAuthPlatform {
  late final UserPlatform _user;

  _StubAuthPlatform({super.appInstance, required String uid, required String token}) {
    _user = _StubUser(this, uid, token);
  }

  @override
  UserPlatform? get currentUser => _user;
}

class _StubAppCheckPlatform extends FirebaseAppCheckPlatform {
  final String token;

  _StubAppCheckPlatform({super.appInstance, required this.token});

  @override
  Future<String?> getToken([bool forceRefresh = false]) async => token;

  @override
  Future<String> getLimitedUseToken() async => '$token-limited';
}

FirebaseOptions _options({required String projectId, required String appId}) {
  return FirebaseOptions(
    apiKey: 'demo-fake-api-key-0000',
    appId: appId,
    messagingSenderId: '424242424242',
    projectId: projectId,
  );
}

void main() {
  late FirebaseAuthPlatform originalAuthPlatform;
  late FirebaseAppCheckPlatform originalAppCheckPlatform;

  setUpAll(() {
    originalAuthPlatform = FirebaseAuthPlatform.instance;
    originalAppCheckPlatform = FirebaseAppCheckPlatform.instance;
  });

  setUp(() async {
    Firebase.delegatePackingProperty = null;
    FirebasePlatform.instance = StrictFunctionsFirebasePlatform();
    FirebaseAuthPlatform.instance = originalAuthPlatform;
    FirebaseAppCheckPlatform.instance = originalAppCheckPlatform;
    await FirebaseFunctions.clearInstancesForTest();
  });

  tearDown(() async {
    await FirebaseFunctions.clearInstancesForTest();
    FirebaseAuthPlatform.instance = originalAuthPlatform;
    FirebaseAppCheckPlatform.instance = originalAppCheckPlatform;
  });

  group('functions-flutter#instance-scoping (unit)', () {
    test('unifies cache, avoids delimiter collisions, evicts on dispose/rotation/registerWith', () async {
      final sharedTransport = _RecordingTransport();
      final bridgeA = PyricBridgeClient(uri: Uri.parse('ws://127.0.0.1:4400/__pyric/sandbox'));
      final bridgeB = PyricBridgeClient(uri: Uri.parse('wss://10.0.2.2:4510/__pyric/sandbox'));
      addTearDown(bridgeA.disconnect);
      addTearDown(bridgeB.disconnect);

      PyricFirebaseFunctions.registerWith(
        bridgeClient: bridgeA,
        gatewayOrigin: 'http://127.0.0.1:4499',
        transport: sharedTransport,
      );

      final preInit = FirebaseFunctions.instance;
      expect(preInit.app, isNull);
      expect(preInit.projectId, equals('demo-no-project'));

      final defaultV1 = await Firebase.initializeApp(
        options: _options(projectId: 'demo-a', appId: '1:1:android:a1'),
      );
      final afterInit = FirebaseFunctions.instance;
      expect(identical(afterInit, preInit), isFalse);
      expect(preInit.isDisposed, isTrue);
      expect(afterInit.app, equals(defaultV1));
      expect(identical(afterInit, PyricFunctions.instanceFor()), isTrue);
      expect(identical(afterInit, FirebaseFunctions.instanceFor(region: '')), isTrue);
      expect(identical(afterInit, FirebaseFunctions.instanceFor(region: '  us-central1  ')), isTrue);
      expect(identical(afterInit, FirebaseFunctions.instanceFor(app: defaultV1)), isTrue);

      final cd1 = FirebaseFunctions.instanceFor(region: 'http://127.0.0.1:5000');
      final cd2 = FirebaseFunctions.instanceFor(region: '  HTTP://127.0.0.1:5000//?q=1  ');
      final cdApi = FirebaseFunctions.instanceFor(region: 'http://127.0.0.1:5000/api');
      expect(identical(cd1, cd2), isTrue);
      expect(identical(cd1, cdApi), isFalse);
      expect(identical(cd1, afterInit), isFalse);

      final appPipe = await Firebase.initializeApp(
        name: 'a|b',
        options: _options(projectId: 'demo-a', appId: '1:1:android:pipe1'),
      );
      final appPlain = await Firebase.initializeApp(
        name: 'a',
        options: _options(projectId: 'demo-a', appId: '1:1:android:pipe2'),
      );
      final pipeFn = FirebaseFunctions.instanceFor(app: appPipe, region: 'c');
      final plainFn = FirebaseFunctions.instanceFor(app: appPlain, region: 'b|c');
      expect(identical(pipeFn, plainFn), isFalse);
      expect(pipeFn.isDisposed, isFalse);

      final d1 = afterInit.dispose();
      final d2 = afterInit.dispose();
      expect(identical(d1, d2), isTrue);
      final fresh = FirebaseFunctions.instance;
      expect(identical(fresh, afterInit), isFalse);
      expect(fresh.isDisposed, isFalse);
      await d1;

      final defaultV2 = await Firebase.initializeApp(
        options: _options(projectId: 'demo-b', appId: '1:1:android:a2'),
      );
      final rotated = FirebaseFunctions.instance;
      expect(identical(rotated, fresh), isFalse);
      expect(fresh.isDisposed, isTrue);
      expect(rotated.app, equals(defaultV2));
      expect(rotated.projectId, equals('demo-b'));

      // Identical bridge inherits registered gatewayOrigin; distinct bridge derives its own.
      final sameBridge = FirebaseFunctions.instanceFor(
        app: defaultV2,
        bridgeClient: bridgeA,
      );
      await sameBridge.httpsCallable('itemsEcho').call<Object?>(null);
      expect(
        sharedTransport.calls.last.uri.toString(),
        equals('http://127.0.0.1:4499/demo-b/us-central1/itemsEcho'),
      );

      final standalone = FirebaseFunctions.instanceFor(
        app: defaultV2,
        bridgeClient: bridgeB,
      );
      await standalone.httpsCallable('itemsEcho').call<Object?>(null);
      expect(
        sharedTransport.calls.last.uri.toString(),
        equals('https://127.0.0.1:4510/demo-b/us-central1/itemsEcho'),
      );

      // registerWith disposes cached instances, preserves standalone and shared transport/bridge.
      FirebaseFunctions.registerWith(bridgeClient: bridgeA, transport: sharedTransport);
      expect(rotated.isDisposed, isTrue);
      expect(cd1.isDisposed, isTrue);
      expect(standalone.isDisposed, isFalse);
      expect(sharedTransport.closeCount, equals(0));
      expect(bridgeA.isDisposed, isFalse);

      await FirebaseFunctions.clearInstancesForTest();
      expect(standalone.isDisposed, isTrue);
      expect(sameBridge.isDisposed, isTrue);
      expect(sharedTransport.closeCount, equals(0));
    });

    test('derives gateway origin from bridge URI schemes and trims projectId and gatewayOrigin', () async {
      final transport = _RecordingTransport();
      final httpsBridge = PyricBridgeClient(uri: Uri.parse('https://[::1]:4510/__pyric/sandbox'));
      final ftpBridge = PyricBridgeClient(uri: Uri.parse('ftp://127.0.0.1:4510/__pyric/sandbox'));
      addTearDown(httpsBridge.disconnect);
      addTearDown(ftpBridge.disconnect);

      final httpsFn = FirebaseFunctions(
        projectId: '  demo-trimmed  ',
        bridgeClient: httpsBridge,
        gatewayOrigin: '   ',
        transport: transport,
      );
      expect(httpsFn.projectId, equals('demo-trimmed'));
      await httpsFn.httpsCallable('itemsEcho').call<Object?>(null);
      expect(
        transport.calls.single.uri.toString(),
        equals('https://[::1]:4510/demo-trimmed/us-central1/itemsEcho'),
      );

      final ftpFn = FirebaseFunctions(
        projectId: 'demo-trimmed',
        bridgeClient: ftpBridge,
        transport: transport,
      );
      await expectFunctionsExceptionCode(
        () => ftpFn.httpsCallable('itemsEcho').call<Object?>(null),
        'unavailable',
      );
    });

    test('scopes registered and global Auth and App Check delegates to matching FirebaseApp', () async {
      final transport = _RecordingTransport();
      final unboundAuth = _StubAuthPlatform(uid: 'user-unbound', token: 'tok-unbound');

      // Pre-init unbound registered Auth applies to default (app == null).
      FirebaseFunctions.registerWith(
        gatewayOrigin: 'http://127.0.0.1:4400',
        transport: transport,
        authPlatform: unboundAuth,
      );
      await FirebaseFunctions.instance.httpsCallable('itemsEcho').call<Object?>(null);
      expect(transport.calls.last.headers['Authorization'], equals('Bearer tok-unbound'));

      final defaultApp = await Firebase.initializeApp(
        options: _options(projectId: 'demo-a', appId: '1:1:android:def'),
      );
      final secondaryApp = await Firebase.initializeApp(
        name: 'secondary',
        options: _options(projectId: 'demo-a', appId: '1:1:android:sec'),
      );

      // Unbound registered Auth matches [DEFAULT] but not secondary.
      await FirebaseFunctions.instance.httpsCallable('itemsEcho').call<Object?>(null);
      expect(transport.calls.last.headers['Authorization'], equals('Bearer tok-unbound'));
      await FirebaseFunctions.instanceFor(app: secondaryApp)
          .httpsCallable('itemsEcho')
          .call<Object?>(null);
      expect(transport.calls.last.headers['Authorization'], isNull);

      final defaultAuth = _StubAuthPlatform(
        appInstance: defaultApp,
        uid: 'user-default',
        token: 'tok-default',
      );
      final secondaryAuth = _StubAuthPlatform(
        appInstance: secondaryApp,
        uid: 'user-secondary',
        token: 'tok-secondary',
      );
      final defaultAppCheck = _StubAppCheckPlatform(
        appInstance: defaultApp,
        token: 'ac-default',
      );

      FirebaseFunctions.registerWith(
        gatewayOrigin: 'http://127.0.0.1:4400',
        transport: transport,
        authPlatform: defaultAuth,
        appCheckPlatform: defaultAppCheck,
      );

      await FirebaseFunctions.instance.httpsCallable('itemsEcho').call<Object?>(null);
      expect(transport.calls.last.headers['Authorization'], equals('Bearer tok-default'));
      expect(transport.calls.last.headers['X-Firebase-AppCheck'], equals('ac-default'));

      await FirebaseFunctions.instanceFor(app: secondaryApp)
          .httpsCallable('itemsEcho')
          .call<Object?>(null);
      expect(transport.calls.last.headers['Authorization'], isNull);
      expect(transport.calls.last.headers['X-Firebase-AppCheck'], isNull);

      await FirebaseFunctions.instanceFor(
        app: secondaryApp,
        authPlatform: secondaryAuth,
      ).httpsCallable('itemsEcho').call<Object?>(null);
      expect(transport.calls.last.headers['Authorization'], equals('Bearer tok-secondary'));

      await FirebaseFunctions.instanceFor(
        app: defaultApp,
        authTokenProvider: () async => null,
      ).httpsCallable('itemsEcho').call<Object?>(null);
      expect(transport.calls.last.headers['Authorization'], isNull);

      // Global FirebaseAuthPlatform bound to secondary must not leak to [DEFAULT].
      FirebaseAuthPlatform.instance = secondaryAuth;
      FirebaseFunctions.registerWith(
        gatewayOrigin: 'http://127.0.0.1:4400',
        transport: transport,
      );
      await FirebaseFunctions.instance.httpsCallable('itemsEcho').call<Object?>(null);
      expect(transport.calls.last.headers['Authorization'], isNull);

      await FirebaseFunctions.instanceFor(app: secondaryApp)
          .httpsCallable('itemsEcho')
          .call<Object?>(null);
      expect(transport.calls.last.headers['Authorization'], equals('Bearer tok-secondary'));
    });
  });
}
