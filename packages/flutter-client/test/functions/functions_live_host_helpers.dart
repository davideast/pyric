import 'dart:io';

import 'package:firebase_core/firebase_core.dart' show Firebase, FirebaseApp;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_app_check.dart';
import 'package:pyric_firestore/pyric_auth.dart';
import 'package:pyric_firestore/pyric_functions.dart';

/// Default app ID used by `native-flutter-functions-conformance.test.ts`.
const String liveFunctionsAndroidAppId =
    '1:424242424242:android:flutterfunctionslive';

/// Minimal in-memory [FirebasePlatform] supporting [FirebaseApp] initialization
/// for offline and live-host Functions conformance tests.
class LiveFunctionsFirebasePlatform extends FirebasePlatform {
  static const FirebaseOptions defaultOptions = FirebaseOptions(
    apiKey: 'demo-flutter-functions-api-key',
    appId: liveFunctionsAndroidAppId,
    messagingSenderId: '424242424242',
    projectId: 'demo-flutter-functions-live',
  );

  final Map<String, FirebaseAppPlatform> _apps = <String, FirebaseAppPlatform>{};

  @override
  List<FirebaseAppPlatform> get apps => _apps.values.toList();

  @override
  Future<FirebaseAppPlatform> initializeApp({
    String? name,
    FirebaseOptions? options,
  }) async {
    final appName = name ?? defaultFirebaseAppName;
    final app = FirebaseAppPlatform(appName, options ?? defaultOptions);
    _apps[appName] = app;
    return app;
  }

  @override
  FirebaseAppPlatform app([String name = defaultFirebaseAppName]) {
    return _apps.putIfAbsent(
      name,
      () => FirebaseAppPlatform(name, defaultOptions),
    );
  }
}

/// Resolves the live bridge WebSocket URI when running under a live-host harness.
Uri? resolveLiveFunctionsBridgeUri() {
  final raw = Platform.environment['PYRIC_LIVE_BRIDGE_URL'] ??
      Platform.environment['PYRIC_BRIDGE_URL'];
  if (raw == null || raw.trim().isEmpty) {
    return null;
  }
  return Uri.parse(raw.trim());
}

/// Resolves the dedicated Functions HTTP gateway URL when running under
/// `native-flutter-functions-conformance.test.ts`.
Uri? resolveLiveFunctionsGatewayUri() {
  final raw = Platform.environment['PYRIC_LIVE_FUNCTIONS_URL'];
  if (raw == null || raw.trim().isEmpty) {
    return null;
  }
  return Uri.parse(raw.trim());
}

/// Resolves the dedicated serialization Functions HTTP gateway URL when running
/// under `native-flutter-functions-serialization-conformance.test.ts`.
///
/// Fails loudly when `PYRIC_REQUIRE_FUNCTIONS_SERIALIZATION_LIVE=1` is set
/// without a gateway URL, and returns `null` during offline `flutter test` or
/// generic bridge-only live-host runs so those suites never hit a missing host.
Uri? resolveSerializationFunctionsGatewayUri() {
  final raw = Platform.environment['PYRIC_TEST_FUNCTIONS_SERIALIZATION_URL'];
  if (raw == null || raw.trim().isEmpty) {
    if (Platform.environment['PYRIC_REQUIRE_FUNCTIONS_SERIALIZATION_LIVE'] ==
        '1') {
      fail(
        'PYRIC_REQUIRE_FUNCTIONS_SERIALIZATION_LIVE=1 is set, '
        'but PYRIC_TEST_FUNCTIONS_SERIALIZATION_URL is missing.',
      );
    }
    return null;
  }
  return Uri.parse(raw.trim());
}

/// Minimal in-memory [FirebasePlatform] that throws `core/no-app` until an app
/// is explicitly initialized, allowing pre-init and option-rotation tests.
class StrictFunctionsFirebasePlatform extends FirebasePlatform {
  final Map<String, FirebaseAppPlatform> _apps = <String, FirebaseAppPlatform>{};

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
      options ?? LiveFunctionsFirebasePlatform.defaultOptions,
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
    throw FirebaseException(
      plugin: 'core',
      code: 'no-app',
      message: 'No Firebase App $name has been created.',
    );
  }
}

/// Environment endpoints supplied by
/// `native-flutter-functions-routing-conformance.test.ts`.
class RoutingLiveHostConfig {
  final Uri primaryUri;
  final Uri primaryBridgeUri;
  final Uri hostingUri;
  final Uri? ipv6Uri;
  final Uri? ipv6BridgeUri;
  final Uri secondaryUri;
  final Uri secondaryBridgeUri;
  final String projectId;
  final String secondaryProjectId;

  const RoutingLiveHostConfig({
    required this.primaryUri,
    required this.primaryBridgeUri,
    required this.hostingUri,
    required this.ipv6Uri,
    required this.ipv6BridgeUri,
    required this.secondaryUri,
    required this.secondaryBridgeUri,
    required this.projectId,
    required this.secondaryProjectId,
  });
}

String _requireRoutingEnv(String key) {
  final raw = Platform.environment[key]?.trim() ?? '';
  if (raw.isEmpty) {
    fail('Missing required Functions live-host env var: $key');
  }
  return raw;
}

Uri? _optionalRoutingUri(String key) {
  final raw = Platform.environment[key]?.trim() ?? '';
  if (raw.isEmpty) {
    return null;
  }
  return Uri.parse(raw);
}

/// Resolves the dedicated routing live-host config, failing loudly when
/// `PYRIC_REQUIRE_FUNCTIONS_ROUTING_LIVE=1` is set without a URL and returning
/// `null` during offline `flutter test` or generic bridge-only runs.
RoutingLiveHostConfig? resolveRoutingLiveHostConfig() {
  final rawPrimary =
      Platform.environment['PYRIC_TEST_FUNCTIONS_ROUTING_URL']?.trim() ?? '';
  if (rawPrimary.isEmpty) {
    if (Platform.environment['PYRIC_REQUIRE_FUNCTIONS_ROUTING_LIVE'] == '1') {
      fail(
        'PYRIC_REQUIRE_FUNCTIONS_ROUTING_LIVE=1 is set, '
        'but PYRIC_TEST_FUNCTIONS_ROUTING_URL is missing.',
      );
    }
    return null;
  }
  return RoutingLiveHostConfig(
    primaryUri: Uri.parse(rawPrimary),
    primaryBridgeUri: Uri.parse(
      _requireRoutingEnv('PYRIC_TEST_FUNCTIONS_ROUTING_BRIDGE_URL'),
    ),
    hostingUri: Uri.parse(
      _requireRoutingEnv('PYRIC_TEST_FUNCTIONS_ROUTING_HOSTING_URL'),
    ),
    ipv6Uri: _optionalRoutingUri('PYRIC_TEST_FUNCTIONS_ROUTING_IPV6_URL'),
    ipv6BridgeUri: _optionalRoutingUri(
      'PYRIC_TEST_FUNCTIONS_ROUTING_IPV6_BRIDGE_URL',
    ),
    secondaryUri: Uri.parse(
      _requireRoutingEnv('PYRIC_TEST_FUNCTIONS_ROUTING_SECONDARY_URL'),
    ),
    secondaryBridgeUri: Uri.parse(
      _requireRoutingEnv('PYRIC_TEST_FUNCTIONS_ROUTING_SECONDARY_BRIDGE_URL'),
    ),
    projectId: _requireRoutingEnv('PYRIC_TEST_FUNCTIONS_ROUTING_PROJECT_ID'),
    secondaryProjectId: _requireRoutingEnv(
      'PYRIC_TEST_FUNCTIONS_ROUTING_SECONDARY_PROJECT_ID',
    ),
  );
}

/// Environment endpoints supplied by
/// `native-flutter-functions-errors-conformance.test.ts`.
class ErrorsLiveHostConfig {
  final Uri gatewayUri;
  final Uri bridgeUri;
  final String projectId;
  final String unavailableProjectId;

  const ErrorsLiveHostConfig({
    required this.gatewayUri,
    required this.bridgeUri,
    required this.projectId,
    required this.unavailableProjectId,
  });
}

/// Resolves the dedicated errors/timeouts/dispose live-host config, failing
/// loudly when `PYRIC_REQUIRE_FUNCTIONS_ERRORS_LIVE=1` is set without a URL and
/// returning `null` during offline `flutter test` or generic bridge-only runs.
ErrorsLiveHostConfig? resolveErrorsLiveHostConfig() {
  final rawGateway =
      Platform.environment['PYRIC_TEST_FUNCTIONS_ERRORS_URL']?.trim() ?? '';
  if (rawGateway.isEmpty) {
    if (Platform.environment['PYRIC_REQUIRE_FUNCTIONS_ERRORS_LIVE'] == '1') {
      fail(
        'PYRIC_REQUIRE_FUNCTIONS_ERRORS_LIVE=1 is set, '
        'but PYRIC_TEST_FUNCTIONS_ERRORS_URL is missing.',
      );
    }
    return null;
  }
  return ErrorsLiveHostConfig(
    gatewayUri: Uri.parse(rawGateway),
    bridgeUri: Uri.parse(
      _requireRoutingEnv('PYRIC_TEST_FUNCTIONS_ERRORS_BRIDGE_URL'),
    ),
    projectId: _requireRoutingEnv('PYRIC_TEST_FUNCTIONS_ERRORS_PROJECT_ID'),
    unavailableProjectId: _requireRoutingEnv(
      'PYRIC_TEST_FUNCTIONS_ERRORS_UNAVAILABLE_PROJECT_ID',
    ),
  );
}

/// Resolves the active Firebase project ID from environment or defaults.
String resolveLiveFunctionsProjectId() {
  final raw = Platform.environment['PYRIC_LIVE_PROJECT_ID'];
  if (raw == null || raw.trim().isEmpty) {
    return 'demo-flutter-functions-live';
  }
  return raw.trim();
}

/// Asserts that [action] throws a [FirebaseFunctionsException] with [expectedCode].
Future<FirebaseFunctionsException> expectFunctionsExceptionCode(
  Future<Object?> Function() action,
  String expectedCode,
) async {
  try {
    await action();
  } on FirebaseFunctionsException catch (error) {
    expect(error.code, equals(expectedCode));
    return error;
  }
  fail('Expected FirebaseFunctionsException($expectedCode), but call succeeded.');
}

/// Shared setup and teardown harness for `functions_live_host_test.dart`.
class LiveFunctionsHarness {
  HttpOverrides? _previousHttpOverrides;
  Uri? bridgeUri;
  Uri? functionsGatewayUri;
  String projectId = 'demo-flutter-functions-live';
  FirebaseApp? liveApp;
  PyricBridgeClient? liveClient;
  PyricFirebaseAuthPlatform? liveAuth;
  PyricFirebaseAppCheckPlatform? liveAppCheck;
  FirebaseFunctions? liveFunctions;

  bool get isOffline => bridgeUri == null;
  bool get isDedicatedFunctionsHost => functionsGatewayUri != null;

  Future<void> setUp() async {
    _previousHttpOverrides = HttpOverrides.current;
    HttpOverrides.global = null;
    await FirebaseFunctions.clearInstancesForTest();
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();

    bridgeUri = resolveLiveFunctionsBridgeUri();
    functionsGatewayUri = resolveLiveFunctionsGatewayUri();
    projectId = resolveLiveFunctionsProjectId();
    FirebasePlatform.instance = LiveFunctionsFirebasePlatform();

    if (bridgeUri == null) {
      return;
    }

    liveApp = await Firebase.initializeApp(
      options: FirebaseOptions(
        apiKey: 'demo-flutter-functions-api-key',
        appId: liveFunctionsAndroidAppId,
        messagingSenderId: '424242424242',
        projectId: projectId,
      ),
    );
    liveClient = PyricBridgeClient(
      uri: bridgeUri,
      headers: <String, dynamic>{
        'Host': '${bridgeUri!.host}:${bridgeUri!.port}',
      },
    );
    await liveClient!.connect();

    liveAuth = PyricFirebaseAuthPlatform(
      appInstance: liveApp,
      bridgeClient: liveClient,
    );
    FirebaseAuthPlatform.instance = liveAuth!;

    liveAppCheck = PyricFirebaseAppCheckPlatform.registerWith(
      bridgeClient: liveClient,
    ).delegateFor(app: liveApp!) as PyricFirebaseAppCheckPlatform;

    FirebaseFunctions.registerWith(
      bridgeClient: liveClient,
      authPlatform: liveAuth,
      appCheckPlatform: liveAppCheck,
      gatewayOrigin: functionsGatewayUri?.toString(),
    );
    liveFunctions = FirebaseFunctions.instanceFor(app: liveApp);
  }

  Future<void> tearDown() async {
    await FirebaseFunctions.clearInstancesForTest();
    await PyricFirebaseAppCheckPlatform.clearInstancesForTest();
    await liveClient?.disconnect();
    liveClient = null;
    liveAuth = null;
    liveAppCheck = null;
    liveFunctions = null;
    HttpOverrides.global = _previousHttpOverrides;
  }
}
