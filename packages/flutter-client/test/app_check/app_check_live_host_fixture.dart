import 'dart:convert';
import 'dart:io';

import 'package:firebase_core/firebase_core.dart'
    show Firebase, FirebaseApp, FirebaseException;
import 'package:firebase_core_platform_interface/firebase_core_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pyric_firestore/pyric_app_check.dart';

const String liveAppCheckPrimaryAppId =
    '1:424242424242:android:flutterappcheck';
const String liveAppCheckSecondaryAppId =
    '1:424242424242:ios:flutterappcheckios';

class LiveAppCheckFirebasePlatform extends FirebasePlatform {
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
    final resolvedOptions = options ??
        const FirebaseOptions(
          apiKey: 'demo-flutter-live-api-key',
          appId: liveAppCheckPrimaryAppId,
          messagingSenderId: '424242424242',
          projectId: 'demo-flutter-appcheck-live',
        );
    final app = FirebaseAppPlatform(appName, resolvedOptions);
    _apps[appName] = app;
    return app;
  }

  @override
  FirebaseAppPlatform app([String name = defaultFirebaseAppName]) {
    final existing = _apps[name];
    if (existing != null) return existing;
    throw FirebaseException(
      plugin: 'core',
      code: 'no-app',
      message: 'No Firebase app named $name has been initialized.',
    );
  }
}

Uri? resolveLiveAppCheckBridgeUri() {
  final raw = Platform.environment['PYRIC_LIVE_BRIDGE_URL']?.trim() ?? '';
  if (raw.isEmpty) return null;
  return Uri.parse(raw);
}

String resolveLiveAppCheckProjectId() {
  final raw = Platform.environment['PYRIC_LIVE_PROJECT_ID']?.trim() ?? '';
  if (raw.isNotEmpty) return raw;
  return 'demo-flutter-appcheck-live';
}

bool hasDedicatedAppCheckHost() {
  return Platform.environment['PYRIC_LIVE_APPCHECK_FAULTS']?.trim() == '1';
}

Future<FirebaseApp> initLiveAppCheckApp({
  String? name,
  required String appId,
  required String projectId,
}) {
  return Firebase.initializeApp(
    name: name,
    options: FirebaseOptions(
      apiKey: 'demo-flutter-live-api-key',
      appId: appId,
      messagingSenderId: '424242424242',
      projectId: projectId,
    ),
  );
}

PyricBridgeClient makeLiveAppCheckClient(Uri bridgeUri) {
  return PyricBridgeClient(
    uri: bridgeUri,
    headers: <String, dynamic>{'Host': '${bridgeUri.host}:${bridgeUri.port}'},
  );
}

Matcher isAppCheckFirebaseError(String code, {Matcher? message}) {
  var matcher = isA<FirebaseException>()
      .having((err) => err.plugin, 'plugin', equals('firebase_app_check'))
      .having((err) => err.code, 'code', equals(code))
      .having((err) => err.stackTrace, 'stackTrace', isNull)
      .having(
        (err) => err.toString(),
        'toString',
        allOf(
          startsWith('[firebase_app_check/$code]'),
          isNot(contains('#0 ')),
        ),
      );
  if (message != null) {
    matcher = matcher.having((err) => err.message, 'message', message);
  }
  return matcher;
}

Map<String, dynamic> decodeLiveJwtPayload(String jwt) {
  final parts = jwt.split('.');
  expect(parts.length, equals(3), reason: 'Expected 3-segment JWT: $jwt');
  final normalized = base64Url.normalize(parts[1]);
  final decoded = utf8.decode(base64Url.decode(normalized));
  return Map<String, dynamic>.from(jsonDecode(decoded) as Map);
}

int liveJwtTtlSeconds(String jwt) {
  final claims = decodeLiveJwtPayload(jwt);
  return (claims['exp'] as num).toInt() - (claims['iat'] as num).toInt();
}

Map<String, dynamic> makeLiveAiParams(String prompt, {Object? appCheckToken}) {
  return <String, dynamic>{
    'model': 'gemini-2.5-flash',
    'request': <String, dynamic>{
      'contents': <Map<String, dynamic>>[
        <String, dynamic>{
          'role': 'user',
          'parts': <Map<String, dynamic>>[
            <String, dynamic>{'text': prompt},
          ],
        },
      ],
    },
    if (appCheckToken != null) 'appCheckToken': appCheckToken,
  };
}
