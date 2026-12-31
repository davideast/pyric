import 'dart:async';

import 'package:firebase_app_check_platform_interface/firebase_app_check_platform_interface.dart';
import 'package:firebase_core/firebase_core.dart';

import '../app_check/pyric_firebase_app_check_platform.dart';
import '../platform/platform_env.dart';
import '../transport/bridge_client.dart';
import 'crashlytics_types.dart';
import 'crashlytics_wire_codec.dart';

final RegExp _invalidEmulatorHostChars = RegExp(r'[\s/?#@\\\x00-\x1f\x7f]');
final RegExp _appCheckWhitespacePattern = RegExp(r'\s');

FirebaseException _invalidEndpointException(String host, int port) {
  return FirebaseException(
    plugin: firebaseCrashlyticsPluginName,
    code: 'invalid-argument',
    message: 'Invalid Crashlytics bridge endpoint: $host:$port',
  );
}

/// Builds the canonical `disposed` error for a closed Crashlytics instance.
FirebaseException disposedCrashlyticsException() {
  return FirebaseException(
    plugin: firebaseCrashlyticsPluginName,
    code: 'disposed',
    message: 'This FirebaseCrashlytics instance has been disposed.',
  );
}

/// Validates and normalizes a Crashlytics emulator [host] and [port] into a
/// `ws://<host>:<port>/__pyric/sandbox` URI and matching `Host` header.
({Uri endpoint, String hostHeader}) parseCrashlyticsEmulatorEndpoint(
  String host,
  int port,
) {
  final trimmedHost = host.trim();
  final hasMismatchedBrackets =
      (trimmedHost.startsWith('[') && !trimmedHost.endsWith(']')) ||
      (!trimmedHost.startsWith('[') && trimmedHost.endsWith(']'));
  final hasInvalidHostSyntax =
      trimmedHost.isEmpty ||
      _invalidEmulatorHostChars.hasMatch(trimmedHost) ||
      hasMismatchedBrackets;
  if (hasInvalidHostSyntax || port <= 0 || port > 65535) {
    throw _invalidEndpointException(host, port);
  }
  var normalizedHost = trimmedHost;
  if (trimmedHost.contains(':') && !trimmedHost.startsWith('[')) {
    normalizedHost = '[$trimmedHost]';
  }
  final Uri endpoint;
  try {
    endpoint = Uri.parse('ws://$normalizedHost:$port/__pyric/sandbox');
  } on FormatException {
    throw _invalidEndpointException(host, port);
  }
  final hasUnexpectedUriParts =
      endpoint.host.isEmpty ||
      endpoint.userInfo.isNotEmpty ||
      endpoint.path != '/__pyric/sandbox' ||
      endpoint.hasQuery ||
      endpoint.hasFragment;
  if (hasUnexpectedUriParts) {
    throw _invalidEndpointException(host, port);
  }
  return (endpoint: endpoint, hostHeader: '$normalizedHost:$port');
}

/// Internal WebSocket bridge and App Check token session for one [FirebaseCrashlytics] instance.
class CrashlyticsBridgeSession {
  CrashlyticsBridgeSession({
    required PyricBridgeClient bridgeClient,
    required bool ownsBridgeClient,
    required bool hasConfiguredBridge,
    required FirebaseApp? app,
    required FirebaseAppCheckPlatform? explicitAppCheck,
  })  : _bridgeClient = bridgeClient,
        _ownsBridgeClient = ownsBridgeClient,
        _hasConfiguredBridge = hasConfiguredBridge,
        _app = app,
        _explicitAppCheck = explicitAppCheck;

  factory CrashlyticsBridgeSession.resolve({
    required FirebaseApp? app,
    required PyricBridgeClient? explicitBridge,
    required PyricBridgeClient? registeredBridge,
    required FirebaseAppCheckPlatform? explicitAppCheck,
    required FirebaseAppCheckPlatform? registeredAppCheck,
    String? Function(String key) readEnv = readPlatformEnvironment,
  }) {
    final effectiveAppCheck = explicitAppCheck ?? registeredAppCheck;
    if (explicitBridge != null) {
      return CrashlyticsBridgeSession(
        bridgeClient: explicitBridge,
        ownsBridgeClient: false,
        hasConfiguredBridge: true,
        app: app,
        explicitAppCheck: effectiveAppCheck,
      );
    }
    if (registeredBridge != null) {
      return CrashlyticsBridgeSession(
        bridgeClient: registeredBridge,
        ownsBridgeClient: false,
        hasConfiguredBridge: true,
        app: app,
        explicitAppCheck: effectiveAppCheck,
      );
    }
    if (effectiveAppCheck is PyricFirebaseAppCheckPlatform) {
      final scopedAppCheck = effectiveAppCheck.resolveActivatedForApp(
        app,
        ignoreDisposed: true,
      );
      final bridgeSource = scopedAppCheck ?? effectiveAppCheck;
      return CrashlyticsBridgeSession(
        bridgeClient: bridgeSource.bridgeClient,
        ownsBridgeClient: false,
        hasConfiguredBridge: true,
        app: app,
        explicitAppCheck: effectiveAppCheck,
      );
    }
    final activatedAppCheck = _resolveActivatedRegisteredAppCheck(app);
    if (activatedAppCheck != null) {
      return CrashlyticsBridgeSession(
        bridgeClient: activatedAppCheck.bridgeClient,
        ownsBridgeClient: false,
        hasConfiguredBridge: true,
        app: app,
        explicitAppCheck: effectiveAppCheck,
      );
    }
    final envUri = _resolveLiveCrashlyticsBridgeUri(readEnv);
    if (envUri != null) {
      return CrashlyticsBridgeSession(
        bridgeClient: PyricBridgeClient(
          uri: envUri,
          headers: PyricBridgeClient.defaultHeadersForUri(envUri),
        ),
        ownsBridgeClient: true,
        hasConfiguredBridge: true,
        app: app,
        explicitAppCheck: effectiveAppCheck,
      );
    }
    return CrashlyticsBridgeSession(
      bridgeClient: PyricBridgeClient(),
      ownsBridgeClient: true,
      hasConfiguredBridge: false,
      app: app,
      explicitAppCheck: effectiveAppCheck,
    );
  }

  static Uri? _resolveLiveCrashlyticsBridgeUri(
    String? Function(String key) readEnv,
  ) {
    for (final key in const <String>[
      'PYRIC_LIVE_CRASHLYTICS_BRIDGE_URL',
      'PYRIC_LIVE_BRIDGE_URL',
      'PYRIC_BRIDGE_URL',
    ]) {
      final raw = readEnv(key)?.trim() ?? '';
      if (raw.isNotEmpty) {
        return Uri.parse(raw);
      }
    }
    return null;
  }

  static PyricFirebaseAppCheckPlatform? _resolveActivatedRegisteredAppCheck(
    FirebaseApp? app,
  ) {
    return PyricFirebaseAppCheckPlatform.resolveActivatedRegistered(app);
  }

  final FirebaseApp? _app;
  FirebaseAppCheckPlatform? _explicitAppCheck;

  PyricBridgeClient _bridgeClient;
  bool _ownsBridgeClient;
  bool _hasConfiguredBridge;
  bool _isDisposed = false;
  Future<void>? _opTail;
  Future<void>? _disposeFuture;

  PyricBridgeClient get bridgeClient => _bridgeClient;

  bool get hasLiveBridge =>
      !_isDisposed && (_hasConfiguredBridge || _bridgeClient.isConnected);

  bool get isDisposed => _isDisposed;

  Future<void> useEmulator(String host, int port) async {
    if (_isDisposed) {
      throw disposedCrashlyticsException();
    }
    final target = parseCrashlyticsEmulatorEndpoint(host, port);
    return enqueue(() async {
      if (_isDisposed) {
        throw disposedCrashlyticsException();
      }
      final nextClient = PyricBridgeClient(
        uri: target.endpoint,
        headers: <String, dynamic>{'Host': target.hostHeader},
      );
      final previous = _bridgeClient;
      final ownedPrevious = _ownsBridgeClient;
      _bridgeClient = nextClient;
      _ownsBridgeClient = true;
      _hasConfiguredBridge = true;
      if (ownedPrevious) {
        await previous.disconnect();
      }
      try {
        if (_isDisposed || !identical(_bridgeClient, nextClient)) {
          await nextClient.disconnect();
          if (_isDisposed) {
            throw disposedCrashlyticsException();
          }
          return;
        }
        await nextClient.connect();
        if (_isDisposed || !identical(_bridgeClient, nextClient)) {
          await nextClient.disconnect();
          if (_isDisposed) {
            throw disposedCrashlyticsException();
          }
        }
      } catch (error, stackTrace) {
        await nextClient.disconnect();
        if (_isDisposed) {
          throw disposedCrashlyticsException();
        }
        Error.throwWithStackTrace(
          mapCrashlyticsBridgeException(error, stackTrace),
          stackTrace,
        );
      }
    });
  }

  FirebaseAppCheckPlatform? _resolveAppCheckTarget() {
    final explicit = _explicitAppCheck;
    if (explicit != null) {
      if (explicit is PyricFirebaseAppCheckPlatform) {
        if (explicit.isDisposed) {
          return null;
        }
        return explicit.resolveActivatedForApp(
          _app,
          preferRegisteredDelegate: false,
          ignoreDisposed: true,
        );
      }
      return explicit;
    }

    final registered = _resolveActivatedRegisteredAppCheck(_app);
    if (registered != null) {
      return registered;
    }

    final FirebaseAppCheckPlatform global;
    try {
      global = FirebaseAppCheckPlatform.instance;
    } catch (_) {
      return null;
    }
    if (global is PyricFirebaseAppCheckPlatform ||
        global is MethodChannelFirebaseAppCheck) {
      return null;
    }
    return global;
  }

  Future<String?> resolveAppCheckToken() async {
    if (_isDisposed) {
      return null;
    }
    final target = _resolveAppCheckTarget();
    if (target == null) {
      return null;
    }
    try {
      final token = await target.getToken(false);
      if (_isDisposed ||
          token == null ||
          token.isEmpty ||
          _appCheckWhitespacePattern.hasMatch(token)) {
        return null;
      }
      return token;
    } catch (_) {
      return null;
    }
  }

  /// Runs [action] strictly after earlier queued operations on this session
  /// settle, without letting a prior failure abort or poison later callers.
  Future<T> enqueue<T>(Future<T> Function() action) {
    if (_isDisposed) {
      return Future<T>.error(disposedCrashlyticsException());
    }
    final previous = _opTail;
    final gate = Completer<void>();
    final gateFuture = gate.future;
    _opTail = gateFuture;
    return () async {
      if (previous != null) {
        await previous;
      }
      try {
        return await action();
      } finally {
        if (identical(_opTail, gateFuture)) {
          _opTail = null;
        }
        gate.complete();
      }
    }();
  }

  /// Waits until every currently queued operation settles.
  Future<void> drain() async {
    while (_opTail != null) {
      await _opTail;
    }
  }

  Future<dynamic> runOp(String method, Map<String, dynamic> params) async {
    if (_isDisposed) {
      throw disposedCrashlyticsException();
    }
    final client = _bridgeClient;
    try {
      final token = await resolveAppCheckToken();
      if (_isDisposed) {
        throw disposedCrashlyticsException();
      }
      final payload = <String, dynamic>{
        ...params,
        if (token != null) 'appCheckToken': token,
      };
      return await client.op(method, payload);
    } catch (error, stackTrace) {
      if (_isDisposed) {
        throw disposedCrashlyticsException();
      }
      Error.throwWithStackTrace(
        mapCrashlyticsBridgeException(error, stackTrace),
        stackTrace,
      );
    }
  }

  Future<void> dispose() {
    final existing = _disposeFuture;
    if (existing != null) {
      return existing;
    }
    _isDisposed = true;
    _hasConfiguredBridge = false;
    _explicitAppCheck = null;
    final Future<void> future;
    if (_ownsBridgeClient) {
      future = _bridgeClient.disconnect();
    } else {
      future = Future<void>.value();
    }
    _disposeFuture = future;
    return future;
  }
}
