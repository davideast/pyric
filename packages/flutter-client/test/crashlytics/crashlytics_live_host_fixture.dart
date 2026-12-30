import 'dart:io';

import 'package:firebase_core/firebase_core.dart' show Firebase;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_app_check.dart';
import 'package:pyric_firestore/pyric_crashlytics.dart';

/// Minimal in-memory [FirebasePlatform] used by Crashlytics live-host suites.
class LiveCrashlyticsFirebasePlatform extends FirebasePlatform {
  final Map<String, FirebaseAppPlatform> _apps =
      <String, FirebaseAppPlatform>{};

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
    final app = FirebaseAppPlatform(
      appName,
      options ??
          FirebaseOptions(
            apiKey: 'demo-crashlytics-key',
            appId: '1:777777777777:android:$appName',
            messagingSenderId: '777777777777',
            projectId: projectId,
          ),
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

Future<PyricBridgeClient?> connectLiveCrashlyticsBridge(Uri? liveUri) async {
  if (liveUri == null) {
    return null;
  }
  final bridge = PyricBridgeClient(
    uri: liveUri,
    headers: <String, dynamic>{'Host': '${liveUri.host}:${liveUri.port}'},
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
