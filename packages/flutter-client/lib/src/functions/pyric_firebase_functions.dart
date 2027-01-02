import 'dart:async';

import 'package:firebase_app_check_platform_interface/firebase_app_check_platform_interface.dart';
import 'package:firebase_auth_platform_interface/firebase_auth_platform_interface.dart';
import 'package:firebase_core/firebase_core.dart';

import '../app_check/pyric_firebase_app_check_platform.dart';
import '../auth/pyric_auth_credentials_provider.dart';
import '../platform/platform_env.dart';
import '../transport/bridge_client.dart';
import 'functions_cancellation.dart';
import 'functions_exceptions.dart';
import 'functions_http_transport.dart';
import 'functions_url.dart';
import 'https_callable.dart';

/// Optional async provider supplying an Auth ID token (`Authorization: Bearer <jwt>`).
typedef FunctionsAuthTokenProvider = Future<String?> Function();

/// Optional async provider supplying an App Check token (`X-Firebase-AppCheck: <jwt>`).
typedef FunctionsAppCheckTokenProvider = Future<String?> Function({
  required bool limitedUse,
});

typedef _FunctionsCacheKey = (String, String, String?);

/// Pure-Dart Cloud Functions callable client targeting Pyric's hosted `onCall` endpoint.
///
/// Mirrors the public API of FlutterFire's `cloud_functions` package
/// (`FirebaseFunctions.instance`, `FirebaseFunctions.instanceFor`,
/// `useFunctionsEmulator`, `httpsCallable`, `httpsCallableFromUrl`, and
/// `httpsCallableFromUri`).
class FirebaseFunctions {
  static final Map<_FunctionsCacheKey, FirebaseFunctions> _instancesByKey =
      <_FunctionsCacheKey, FirebaseFunctions>{};
  static final Set<FirebaseFunctions> _liveInstances = <FirebaseFunctions>{};
  static final Set<Future<void>> _pendingDisposals = <Future<void>>{};

  static PyricBridgeClient? _registeredBridgeClient;
  static FirebaseAuthPlatform? _registeredAuthPlatform;
  static FirebaseAppCheckPlatform? _registeredAppCheckPlatform;
  static FunctionsHttpTransport? _registeredTransport;
  static String? _registeredGatewayOrigin;

  /// Associated [FirebaseApp], if initialized via `Firebase.initializeApp`.
  final FirebaseApp? app;

  final String? _explicitProjectId;
  final PyricBridgeClient? _bridgeClient;
  final FirebaseAuthPlatform? _authPlatform;
  final bool _hasExplicitAuthPlatform;
  final FirebaseAppCheckPlatform? _appCheckPlatform;
  final bool _hasExplicitAppCheckPlatform;
  final FunctionsAuthTokenProvider? _authTokenProvider;
  final FunctionsAppCheckTokenProvider? _appCheckTokenProvider;
  final FunctionsHttpTransport _transport;
  final bool _ownsTransport;

  /// Resolved Cloud Functions region (defaults to `'us-central1'`).
  final String region;

  /// Custom HTTP(S) domain URL if passed via `region` in [instanceFor].
  final String? customDomain;

  _FunctionsCacheKey? _cacheKey;
  String? _emulatorOrigin;
  final String? _explicitGatewayOrigin;
  bool _isDisposed = false;
  Future<void>? _disposeFuture;
  final CallableCancellation _cancellation = CallableCancellation();

  /// Creates a [FirebaseFunctions] client instance.
  FirebaseFunctions({
    FirebaseApp? app,
    String? projectId,
    String? region,
    PyricBridgeClient? bridgeClient,
    FirebaseAuthPlatform? authPlatform,
    FirebaseAppCheckPlatform? appCheckPlatform,
    FunctionsAuthTokenProvider? authTokenProvider,
    FunctionsAppCheckTokenProvider? appCheckTokenProvider,
    FunctionsHttpTransport? transport,
    String? gatewayOrigin,
  }) : this._(
          app: app,
          projectId: projectId,
          parsedRegion: parseRegionOrCustomDomain(region),
          bridgeClient: bridgeClient,
          authPlatform: authPlatform,
          appCheckPlatform: appCheckPlatform,
          authTokenProvider: authTokenProvider,
          appCheckTokenProvider: appCheckTokenProvider,
          transport: transport,
          gatewayOrigin: gatewayOrigin,
        );

  FirebaseFunctions._({
    required this.app,
    required String? projectId,
    required ParsedFunctionsRegionOrDomain parsedRegion,
    required PyricBridgeClient? bridgeClient,
    required FirebaseAuthPlatform? authPlatform,
    required FirebaseAppCheckPlatform? appCheckPlatform,
    required FunctionsAuthTokenProvider? authTokenProvider,
    required FunctionsAppCheckTokenProvider? appCheckTokenProvider,
    required FunctionsHttpTransport? transport,
    required String? gatewayOrigin,
  })  : _explicitProjectId = projectId,
        _bridgeClient = bridgeClient ?? _registeredBridgeClient,
        _authPlatform = authPlatform ?? _registeredAuthPlatform,
        _hasExplicitAuthPlatform = authPlatform != null,
        _appCheckPlatform = appCheckPlatform ?? _registeredAppCheckPlatform,
        _hasExplicitAppCheckPlatform = appCheckPlatform != null,
        _authTokenProvider = authTokenProvider,
        _appCheckTokenProvider = appCheckTokenProvider,
        _transport =
            transport ?? _registeredTransport ?? DartIoFunctionsHttpTransport(),
        _ownsTransport = transport == null && _registeredTransport == null,
        _explicitGatewayOrigin = _selectGatewayOrigin(
          bridgeClient: bridgeClient,
          gatewayOrigin: gatewayOrigin,
        ),
        region = parsedRegion.region,
        customDomain = parsedRegion.customDomain {
    _liveInstances.add(this);
  }

  static String? _selectGatewayOrigin({
    required PyricBridgeClient? bridgeClient,
    required String? gatewayOrigin,
  }) {
    if (gatewayOrigin != null) {
      return gatewayOrigin;
    }
    if (bridgeClient == null ||
        identical(bridgeClient, _registeredBridgeClient)) {
      return _registeredGatewayOrigin;
    }
    return null;
  }

  /// Default [FirebaseFunctions] instance for the default [FirebaseApp] and `'us-central1'`.
  static FirebaseFunctions get instance => instanceFor();

  /// Returns a cached [FirebaseFunctions] instance scoped to [app] and [region] (or custom domain).
  static FirebaseFunctions instanceFor({
    FirebaseApp? app,
    String? region,
    String? projectId,
    PyricBridgeClient? bridgeClient,
    FirebaseAuthPlatform? authPlatform,
    FirebaseAppCheckPlatform? appCheckPlatform,
    FunctionsAuthTokenProvider? authTokenProvider,
    FunctionsAppCheckTokenProvider? appCheckTokenProvider,
    FunctionsHttpTransport? transport,
    String? gatewayOrigin,
  }) {
    final resolvedApp = app ?? _tryDefaultApp();
    final parsed = parseRegionOrCustomDomain(region);
    final hasCustomOverrides = projectId != null ||
        bridgeClient != null ||
        authPlatform != null ||
        appCheckPlatform != null ||
        authTokenProvider != null ||
        appCheckTokenProvider != null ||
        transport != null ||
        gatewayOrigin != null;

    final appName = resolvedApp?.name ?? defaultFirebaseAppName;
    final key = (appName, parsed.region, parsed.customDomain);
    if (!hasCustomOverrides) {
      final existing = _instancesByKey[key];
      if (existing != null) {
        if (existing._matchesApp(resolvedApp)) {
          return existing;
        }
        _instancesByKey.remove(key);
        unawaited(existing.dispose().catchError((Object _) {}));
      }
    }

    final created = FirebaseFunctions._(
      app: resolvedApp,
      projectId: projectId,
      parsedRegion: parsed,
      bridgeClient: bridgeClient,
      authPlatform: authPlatform,
      appCheckPlatform: appCheckPlatform,
      authTokenProvider: authTokenProvider,
      appCheckTokenProvider: appCheckTokenProvider,
      transport: transport,
      gatewayOrigin: gatewayOrigin,
    );
    if (!hasCustomOverrides) {
      created._cacheKey = key;
      _instancesByKey[key] = created;
    }
    return created;
  }

  /// Registers shared Pyric transport/Auth/AppCheck wiring for [instance] and
  /// [instanceFor], disposing evicted cached instances so owned HTTP transports
  /// do not outlive re-registration.
  static void registerWith({
    PyricBridgeClient? bridgeClient,
    FirebaseAuthPlatform? authPlatform,
    FirebaseAppCheckPlatform? appCheckPlatform,
    FunctionsHttpTransport? transport,
    String? gatewayOrigin,
  }) {
    _registeredBridgeClient = bridgeClient;
    _registeredAuthPlatform = authPlatform;
    _registeredAppCheckPlatform = appCheckPlatform;
    _registeredTransport = transport;
    _registeredGatewayOrigin = gatewayOrigin;
    final evicted = _instancesByKey.values.toList(growable: false);
    _instancesByKey.clear();
    for (final fn in evicted) {
      unawaited(fn.dispose().catchError((Object _) {}));
    }
  }

  /// Disposes all live [FirebaseFunctions] instances, clears static
  /// registrations, and awaits in-flight disposals for test isolation.
  static Future<void> clearInstancesForTest() async {
    final toDispose = _liveInstances.toList(growable: false);
    _liveInstances.clear();
    _instancesByKey.clear();
    _registeredBridgeClient = null;
    _registeredAuthPlatform = null;
    _registeredAppCheckPlatform = null;
    _registeredTransport = null;
    _registeredGatewayOrigin = null;
    for (final fn in toDispose) {
      unawaited(fn.dispose().catchError((Object _) {}));
    }
    while (_pendingDisposals.isNotEmpty) {
      final snapshot = _pendingDisposals.toList(growable: false);
      await Future.wait(snapshot.map((f) => f.catchError((Object _) {})));
      _pendingDisposals.removeAll(snapshot);
    }
  }

  static FirebaseApp? _tryReadApp(FirebaseApp Function() readApp) {
    try {
      return readApp();
    } catch (_) {
      return null;
    }
  }

  static FirebaseApp? _tryDefaultApp() => _tryReadApp(Firebase.app);

  static String? _nonEmptyTrimmed(String? raw) {
    final trimmed = raw?.trim();
    if (trimmed == null || trimmed.isEmpty) {
      return null;
    }
    return trimmed;
  }

  static bool _matchesDefaultApp(FirebaseApp candidate) {
    if (candidate.name != defaultFirebaseAppName) {
      return false;
    }
    final currentDefault = _tryDefaultApp();
    return currentDefault == null || currentDefault == candidate;
  }

  static bool _appInstanceMatches(
    FirebaseApp? boundApp,
    FirebaseApp? targetApp,
  ) {
    if (boundApp != null) {
      if (targetApp != null) {
        return boundApp == targetApp;
      }
      return _matchesDefaultApp(boundApp);
    }
    if (targetApp == null) {
      return true;
    }
    return _matchesDefaultApp(targetApp);
  }

  bool _matchesApp(FirebaseApp? resolvedApp) {
    if (_isDisposed) {
      return false;
    }
    return app == resolvedApp;
  }

  /// Whether [dispose] has been called on this instance.
  bool get isDisposed => _isDisposed;

  /// Effective Firebase project ID used when constructing callable gateway paths.
  String get projectId {
    final explicit = _nonEmptyTrimmed(_explicitProjectId);
    if (explicit != null) {
      return explicit;
    }
    final appProject = _nonEmptyTrimmed(app?.options.projectId);
    if (appProject != null) {
      return appProject;
    }
    final defaultProject = _nonEmptyTrimmed(_tryDefaultApp()?.options.projectId);
    if (defaultProject != null) {
      return defaultProject;
    }
    final envProject =
        _nonEmptyTrimmed(readPlatformEnvironment('PYRIC_LIVE_PROJECT_ID'));
    if (envProject != null) {
      return envProject;
    }
    return 'demo-no-project';
  }

  /// Points this [FirebaseFunctions] instance at a local Functions emulator or Pyric gateway.
  void useFunctionsEmulator(String host, int port) {
    if (_isDisposed) {
      throw disposedFunctionsException();
    }
    _emulatorOrigin = normalizeEmulatorOrigin(host, port);
  }

  /// Returns an [HttpsCallable] targeting the named function [name].
  HttpsCallable httpsCallable(String name, {HttpsCallableOptions? options}) {
    return HttpsCallable.internal(
      options: options,
      context: _makeContext(
        () => resolveNamedCallableTarget(
          name: name,
          projectId: projectId,
          region: region,
          customDomain: customDomain,
          emulatorOrigin: _emulatorOrigin,
          gatewayOrigin: _effectiveGatewayOrigin,
        ),
      ),
    );
  }

  /// Returns an [HttpsCallable] targeting an explicit HTTP(S) [url].
  HttpsCallable httpsCallableFromUrl(
    String url, {
    HttpsCallableOptions? options,
  }) {
    return HttpsCallable.internal(
      options: options,
      context: _makeContext(
        () => resolveUrlCallableTarget(
          rawUrl: url,
          projectId: projectId,
          region: region,
          emulatorOrigin: _emulatorOrigin,
          gatewayOrigin: _effectiveGatewayOrigin,
        ),
      ),
    );
  }

  /// Returns an [HttpsCallable] targeting an explicit [uri].
  HttpsCallable httpsCallableFromUri(
    Uri uri, {
    HttpsCallableOptions? options,
  }) {
    return httpsCallableFromUrl(uri.toString(), options: options);
  }

  /// Cancels any in-flight callable requests on this instance and closes owned sockets.
  Future<void> dispose() {
    final existing = _disposeFuture;
    if (existing != null) {
      return existing;
    }
    _isDisposed = true;
    _liveInstances.remove(this);
    final key = _cacheKey;
    if (key != null && identical(_instancesByKey[key], this)) {
      _instancesByKey.remove(key);
    }
    _cacheKey = null;
    _cancellation.cancel();
    final future = _closeOwnedTransport();
    _disposeFuture = future;
    _pendingDisposals.add(future);
    unawaited(
      future.whenComplete(() {
        _pendingDisposals.remove(future);
      }).catchError((Object _) {}),
    );
    return future;
  }

  Future<void> _closeOwnedTransport() async {
    if (_ownsTransport) {
      _transport.close();
    }
  }

  static String? _httpSchemeForBridge(String scheme) {
    if (scheme == 'ws' || scheme == 'http') {
      return 'http';
    }
    if (scheme == 'wss' || scheme == 'https') {
      return 'https';
    }
    return null;
  }

  String? get _effectiveGatewayOrigin {
    final explicit = _nonEmptyTrimmed(_explicitGatewayOrigin);
    if (explicit != null) {
      return explicit;
    }
    final envUrl =
        _nonEmptyTrimmed(readPlatformEnvironment('PYRIC_LIVE_FUNCTIONS_URL'));
    if (envUrl != null) {
      return envUrl;
    }
    final bridge = _bridgeClient;
    if (bridge != null) {
      final wsUri = bridge.uri;
      final scheme = _httpSchemeForBridge(wsUri.scheme);
      if (scheme == null || wsUri.host.isEmpty) {
        return null;
      }
      final host = wsUri.host == '10.0.2.2' ? '127.0.0.1' : wsUri.host;
      return Uri(
        scheme: scheme,
        host: host,
        port: wsUri.hasPort ? wsUri.port : null,
      ).toString();
    }
    return null;
  }

  CallableExecutionContext _makeContext(
    ResolvedCallableTarget Function() resolveTarget,
  ) {
    return CallableExecutionContext(
      resolveTarget: resolveTarget,
      buildHeaders: _buildCallableHeaders,
      getTransport: () => _transport,
      cancellation: _cancellation,
    );
  }

  Future<Map<String, String>> _buildCallableHeaders({
    required bool limitedUse,
  }) async {
    if (_isDisposed) {
      throw disposedFunctionsException();
    }
    final headers = <String, String>{};

    try {
      final idToken = await _resolveAuthIdToken();
      if (idToken != null && idToken.isNotEmpty) {
        headers['Authorization'] = 'Bearer $idToken';
      }
    } catch (_) {
      // Matches Firebase Functions SDKs: leave Authorization off if Auth token lookup fails.
    }
    if (_isDisposed) {
      throw disposedFunctionsException();
    }

    try {
      final appCheckToken = await _resolveAppCheckToken(limitedUse: limitedUse);
      if (appCheckToken != null && appCheckToken.isNotEmpty) {
        headers['X-Firebase-AppCheck'] = appCheckToken;
      }
    } catch (_) {
      if (_isDisposed) {
        throw disposedFunctionsException();
      }
      if (limitedUse) {
        rethrow;
      }
    }
    if (_isDisposed) {
      throw disposedFunctionsException();
    }

    return headers;
  }

  Future<String?> _tokenFromAuthPlatform(FirebaseAuthPlatform auth) async {
    final user = auth.currentUser;
    if (user == null) {
      return null;
    }
    if (auth is PyricAuthCredentialsProvider) {
      final lens = (auth as PyricAuthCredentialsProvider).currentAuthLens;
      if (lens.mode == 'anon' || lens.mode == 'admin') {
        return null;
      }
      if (lens.mode == 'as') {
        if (lens.uid != user.uid) {
          return null;
        }
        if (lens.tenant != null && user.tenantId != lens.tenant) {
          return null;
        }
      }
    }
    return user.getIdToken(false);
  }

  Future<String?> _resolveAuthIdToken() async {
    final customProvider = _authTokenProvider;
    if (customProvider != null) {
      return customProvider();
    }

    final configuredAuth = _authPlatform;
    if (configuredAuth != null) {
      if (_hasExplicitAuthPlatform ||
          _appInstanceMatches(_tryReadApp(() => configuredAuth.app), app)) {
        return _tokenFromAuthPlatform(configuredAuth);
      }
      return null;
    }

    try {
      final globalAuth = FirebaseAuthPlatform.instance;
      if (_appInstanceMatches(_tryReadApp(() => globalAuth.app), app)) {
        return await _tokenFromAuthPlatform(globalAuth);
      }
    } catch (_) {
      return null;
    }
    return null;
  }

  Future<String?> _resolveAppCheckToken({required bool limitedUse}) async {
    final customProvider = _appCheckTokenProvider;
    if (customProvider != null) {
      return customProvider(limitedUse: limitedUse);
    }

    FirebaseAppCheckPlatform? platform = _appCheckPlatform;
    if (platform == null) {
      try {
        platform = FirebaseAppCheckPlatform.instance;
      } catch (_) {
        platform = null;
      }
    }
    if (platform == null) {
      return null;
    }

    if (platform is PyricFirebaseAppCheckPlatform) {
      final isImplicitPlatform = _appCheckPlatform == null;
      if (isImplicitPlatform && platform.isDisposed) {
        return null;
      }
      final target = platform.resolveActivatedForApp(
        app,
        preferRegisteredDelegate: isImplicitPlatform,
        ignoreDisposed: isImplicitPlatform,
      );
      if (target == null) {
        return null;
      }
      if (limitedUse) {
        return target.getLimitedUseToken();
      }
      return target.getToken(false);
    }

    // Ignore FlutterFire's default unconfigured method-channel stub when
    // falling back to the global singleton in pure-Dart Pyric sessions.
    if (_appCheckPlatform == null &&
        platform is MethodChannelFirebaseAppCheck) {
      return null;
    }
    final resolvedPlatform = platform;
    if (!_hasExplicitAppCheckPlatform &&
        !_appInstanceMatches(_tryReadApp(() => resolvedPlatform.app), app)) {
      return null;
    }

    if (limitedUse) {
      return platform.getLimitedUseToken();
    }
    return platform.getToken(false);
  }
}

/// Alias matching Pyric's `PyricFirebase*` naming convention across Flutter services.
typedef PyricFirebaseFunctions = FirebaseFunctions;

/// Short alias matching `PyricDatabase` in `pyric_database.dart`.
typedef PyricFunctions = FirebaseFunctions;
