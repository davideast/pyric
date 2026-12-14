import 'dart:async';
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

Map<String, dynamic> decodeLiveJwtHeader(String jwt) {
  final parts = jwt.split('.');
  expect(parts.length, equals(3), reason: 'Expected 3-segment JWT: $jwt');
  final normalized = base64Url.normalize(parts[0]);
  final decoded = utf8.decode(base64Url.decode(normalized));
  return Map<String, dynamic>.from(jsonDecode(decoded) as Map);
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

/// Loopback HTTP control client for the token-lifecycle live-host fixture.
class AppCheckLifecycleHostControl {
  final Uri _origin;
  final HttpClient _http = HttpClient();

  AppCheckLifecycleHostControl(Uri bridgeUri)
      : _origin = Uri(scheme: 'http', host: bridgeUri.host, port: bridgeUri.port);

  Future<Map<String, dynamic>> _post(String path, Map<String, Object?> body) async {
    final req = await _http.postUrl(_origin.replace(path: path));
    final encoded = utf8.encode(jsonEncode(body));
    req.headers.contentType = ContentType.json;
    req.contentLength = encoded.length;
    req.add(encoded);
    final res = await req.close();
    final text = await utf8.decoder.bind(res).join();
    expect(res.statusCode, equals(200), reason: 'POST $path failed: $text');
    return Map<String, dynamic>.from(jsonDecode(text) as Map);
  }

  Future<void> setHold(String appId, bool enabled) async {
    await _post('/__test/hold', <String, Object?>{'appId': appId, 'enabled': enabled});
  }

  Future<void> waitHeld(String appId, int count) async {
    await _post('/__test/wait-held', <String, Object?>{'appId': appId, 'count': count});
  }

  Future<void> release(String appId, int seq) async {
    await _post('/__test/release', <String, Object?>{'appId': appId, 'seq': seq});
  }

  Future<void> failNext(String method, String appId, String code) async {
    await _post('/__test/fail-next', <String, Object?>{
      'method': method,
      'appId': appId,
      'code': code,
    });
  }

  Future<void> replayLast(String appId, {int? expireTimeMillis}) async {
    final body = <String, Object?>{'appId': appId};
    if (expireTimeMillis != null) {
      body['expireTimeMillis'] = expireTimeMillis;
    }
    await _post('/__test/replay-last', body);
  }

  Future<void> setClockMillis(int epochMs) async {
    final iso = DateTime.fromMillisecondsSinceEpoch(epochMs, isUtc: true).toIso8601String();
    await _post('/__test/clock/set', <String, Object?>{'isoTime': iso});
  }

  Future<void> advanceClockMillis(int ms) async {
    await _post('/__test/clock/advance', <String, Object?>{'ms': ms});
  }

  Future<void> resetClock() async {
    await _post('/__test/clock/reset', <String, Object?>{});
  }

  void close() {
    _http.close(force: true);
  }
}

/// Validates a standard 1-hour RS256 App Check JWT and returns `exp * 1000`.
int expectLiveStandardAppCheckJwt(String jwt, String appId, String projectId) {
  final header = decodeLiveJwtHeader(jwt);
  expect(header['alg'], equals('RS256'));
  expect(header['typ'], equals('JWT'));
  final claims = decodeLiveJwtPayload(jwt);
  expect(claims['sub'], equals(appId));
  expect(claims['aud'], contains('projects/$projectId'));
  final iat = (claims['iat'] as num).toInt();
  final exp = (claims['exp'] as num).toInt();
  expect(exp - iat, equals(3600));
  return exp * 1000;
}

/// Polls [condition] until true or fails after [timeout].
Future<void> waitUntilAppCheck(
  bool Function() condition, {
  Duration timeout = const Duration(seconds: 5),
  String reason = 'condition',
}) async {
  final deadline = DateTime.now().add(timeout);
  while (!condition()) {
    if (DateTime.now().isAfter(deadline)) {
      fail('Timed out waiting for $reason');
    }
    await Future<void>.delayed(const Duration(milliseconds: 10));
  }
}

/// A `Timer` captured via [AppCheckTimerRecorder] so tests can inspect exact
/// durations (such as 55-minute refresh, 30s-16m backoff, or 32-bit clamps)
/// and trigger them without sleeping for wall-clock minutes.
class CapturedAppCheckTimer implements Timer {
  final Duration duration;
  final Zone _zone;
  final void Function() _callback;
  bool _active = true;
  bool _cancelled = false;
  int _tick = 0;

  CapturedAppCheckTimer(this.duration, this._zone, this._callback);

  bool get isCancelled => _cancelled;

  @override
  bool get isActive => _active;

  @override
  int get tick => _tick;

  @override
  void cancel() {
    if (_active) {
      _active = false;
      _cancelled = true;
    }
  }

  void fire() {
    if (!_active) {
      throw StateError('Cannot fire inactive timer ($duration).');
    }
    _active = false;
    _tick += 1;
    _zone.run(_callback);
  }
}

/// Zone-based recorder capturing timers matching [shouldCapture] while
/// delegating all other timers (such as socket/op timeouts) to the parent zone.
class AppCheckTimerRecorder {
  final bool Function(Duration duration) shouldCapture;
  final List<CapturedAppCheckTimer> all = <CapturedAppCheckTimer>[];

  AppCheckTimerRecorder({required this.shouldCapture});

  List<CapturedAppCheckTimer> get active =>
      all.where((timer) => timer.isActive).toList(growable: false);

  CapturedAppCheckTimer get singleActive {
    final live = active;
    expect(
      live.length,
      equals(1),
      reason: 'Expected 1 active timer, found ${live.map((t) => t.duration).toList()}',
    );
    return live.single;
  }

  Future<T> run<T>(Future<T> Function() body) {
    return runZoned(
      body,
      zoneSpecification: ZoneSpecification(
        createTimer: (self, parent, zone, duration, callback) {
          if (!shouldCapture(duration)) {
            return parent.createTimer(zone, duration, callback);
          }
          final recorded = CapturedAppCheckTimer(duration, zone, callback);
          all.add(recorded);
          return recorded;
        },
      ),
    );
  }
}
