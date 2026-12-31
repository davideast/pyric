import 'dart:io';

import 'package:firebase_core/firebase_core.dart' show Firebase;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_app_check.dart';
import 'package:pyric_firestore/pyric_crashlytics.dart';

/// In-memory [FirebaseAppPlatform] with mutable per-instance automatic data
/// collection (or an opt-in [UnimplementedError] fallback for legacy stubs).
class ConfigurableFirebaseAppPlatform extends FirebaseAppPlatform {
  ConfigurableFirebaseAppPlatform(
    super.name,
    super.options, {
    required bool initialAutoCollection,
    required this.unimplementedAutoCollection,
  }) : _autoCollection = initialAutoCollection;

  final bool unimplementedAutoCollection;
  bool _autoCollection;

  @override
  bool get isAutomaticDataCollectionEnabled {
    if (unimplementedAutoCollection) {
      return super.isAutomaticDataCollectionEnabled;
    }
    return _autoCollection;
  }

  @override
  Future<void> setAutomaticDataCollectionEnabled(bool enabled) async {
    if (unimplementedAutoCollection) {
      return super.setAutomaticDataCollectionEnabled(enabled);
    }
    _autoCollection = enabled;
  }
}

/// Minimal in-memory [FirebasePlatform] used by Crashlytics live-host suites.
class LiveCrashlyticsFirebasePlatform extends FirebasePlatform {
  final Map<String, FirebaseAppPlatform> _apps =
      <String, FirebaseAppPlatform>{};
  final Map<String, bool> _initialAutoCollection = <String, bool>{};
  final Set<String> _unimplementedAutoCollection = <String>{};

  void setInitialAutoCollection(String name, bool enabled) {
    _initialAutoCollection[name] = enabled;
  }

  void markAutoCollectionUnimplemented(String name) {
    _unimplementedAutoCollection.add(name);
  }

  @override
  List<FirebaseAppPlatform> get apps => _apps.values.toList();

  @override
  Future<FirebaseAppPlatform> initializeApp({
    String? name,
    FirebaseOptions? options,
  }) async {
    final appName = name ?? defaultFirebaseAppName;
    final projectId = Platform.environment['PYRIC_LIVE_PROJECT_ID']?.trim() ??
        'demo-flutter-crashlytics-live';
    final app = ConfigurableFirebaseAppPlatform(
      appName,
      options ??
          FirebaseOptions(
            apiKey: 'demo-crashlytics-key',
            appId: '1:777777777777:android:$appName',
            messagingSenderId: '777777777777',
            projectId: projectId,
          ),
      initialAutoCollection: _initialAutoCollection[appName] ?? true,
      unimplementedAutoCollection:
          _unimplementedAutoCollection.contains(appName),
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

/// Delegates to a real activated App Check instance while delaying one chosen
/// call so unserialized concurrent Crashlytics operations would race ahead.
class DelayedCallAppCheck extends FirebaseAppCheckPlatform {
  DelayedCallAppCheck(this._delegate, {required this.delayCallIndex})
      : super();

  final FirebaseAppCheckPlatform _delegate;
  final int delayCallIndex;
  int _calls = 0;

  @override
  Future<String?> getToken([bool forceRefresh = false]) async {
    _calls += 1;
    if (_calls == delayCallIndex) {
      await Future<void>.delayed(const Duration(milliseconds: 50));
    }
    return _delegate.getToken(forceRefresh);
  }
}

Uri? resolveLiveCrashlyticsBridgeUri() {
  final raw =
      Platform.environment['PYRIC_LIVE_CRASHLYTICS_BRIDGE_URL']?.trim() ?? '';
  if (raw.isEmpty) {
    if (Platform.environment['PYRIC_REQUIRE_CRASHLYTICS_LIVE'] == '1') {
      fail(
        'PYRIC_REQUIRE_CRASHLYTICS_LIVE=1 was set without '
        'PYRIC_LIVE_CRASHLYTICS_BRIDGE_URL.',
      );
    }
    return null;
  }
  return Uri.parse(raw);
}

/// Fails immediately if any offline operation attempts to open an HTTP or
/// WebSocket client connection.
class RejectingHttpOverrides extends HttpOverrides {
  @override
  HttpClient createHttpClient(SecurityContext? context) {
    throw StateError('Unexpected outbound HTTP/WebSocket client while offline.');
  }
}

Matcher isCrashlyticsFirebaseError(String code) {
  return isA<FirebaseException>()
      .having((e) => e.plugin, 'plugin', equals(firebaseCrashlyticsPluginName))
      .having((e) => e.code, 'code', equals(code));
}

List<(String, int)> invalidCrashlyticsEndpoints(int validPort) {
  return <(String, int)>[
    ('', validPort),
    ('   ', validPort),
    ('\t\n', validPort),
    ('host with space', validPort),
    ('127.0.0.1/extra', validPort),
    ('127.0.0.1?x=1', validPort),
    ('127.0.0.1#frag', validPort),
    ('user@127.0.0.1', validPort),
    (r'127.0.0.1\extra', validPort),
    ('ws://127.0.0.1', validPort),
    ('[::1', validPort),
    ('::1]', validPort),
    ('[]', validPort),
    ('[127.0.0.1]', validPort),
    ('127.0.0.1:4400', validPort),
    ('127.0.0.1\r\nX-Test: 1', validPort),
    ('127.0.0.1\x00', validPort),
    ('127.0.0.1', 0),
    ('127.0.0.1', -1),
    ('127.0.0.1', -65535),
    ('127.0.0.1', 65536),
    ('127.0.0.1', 100000),
  ];
}

Uri? resolveOptionalCrashlyticsEnvUri(String key, {bool requiredInLive = false}) {
  final raw = Platform.environment[key]?.trim() ?? '';
  if (raw.isEmpty) {
    if (requiredInLive &&
        Platform.environment['PYRIC_REQUIRE_CRASHLYTICS_LIVE'] == '1') {
      fail('PYRIC_REQUIRE_CRASHLYTICS_LIVE=1 was set without $key.');
    }
    return null;
  }
  return Uri.parse(raw);
}

Future<PyricBridgeClient?> connectLiveCrashlyticsBridge(Uri? liveUri) async {
  if (liveUri == null) {
    return null;
  }
  final bridge = PyricBridgeClient(
    uri: liveUri,
    headers: PyricBridgeClient.defaultHeadersForUri(liveUri),
  );
  addTearDown(bridge.disconnect);
  await bridge.connect();
  return bridge;
}

Future<FirebaseApp> initNamedCrashlyticsApp(String name, String suffix) {
  final projectId = Platform.environment['PYRIC_LIVE_PROJECT_ID']?.trim() ??
      'demo-flutter-crashlytics-live';
  return Firebase.initializeApp(
    name: name,
    options: FirebaseOptions(
      apiKey: 'demo-crashlytics-key',
      appId: '1:777777777777:android:$suffix',
      messagingSenderId: '777777777777',
      projectId: projectId,
    ),
  );
}
