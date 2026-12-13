import 'dart:async';

import 'package:firebase_app_check_platform_interface/firebase_app_check_platform_interface.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:flutter/foundation.dart' show TargetPlatform;

import '../transport/bridge_client.dart';
import 'app_check_bridge_binding.dart';
import 'app_check_token_session.dart';
import 'app_check_wire_codec.dart';

/// Concrete [FirebaseAppCheckPlatform] minting RS256 App Check JWTs over the Pyric WebSocket bridge.
class PyricFirebaseAppCheckPlatform extends FirebaseAppCheckPlatform {
  static final Set<PyricFirebaseAppCheckPlatform> _activeOwners =
      <PyricFirebaseAppCheckPlatform>{};
  static final Set<Future<void>> _pendingDisposals = <Future<void>>{};
  static PyricFirebaseAppCheckPlatform? _lastRegisteredRoot;

  final Map<String, PyricFirebaseAppCheckPlatform> _delegatesByAppName =
      <String, PyricFirebaseAppCheckPlatform>{};
  PyricFirebaseAppCheckPlatform? _ownerRoot;

  PyricBridgeClient _bridgeClient;
  bool _ownsBridgeClient;
  final int Function() _clockMillis;
  final bool? _isWebOverride;
  final TargetPlatform? _targetPlatformOverride;
  late final AppCheckTokenSession _session;

  String _providerKind = 'debug';
  String? _debugToken;
  String? _siteKey;
  bool _isActivated = false;
  bool _isDisposed = false;
  Future<void>? _disposeFuture;

  PyricFirebaseAppCheckPlatform({
    super.appInstance,
    PyricBridgeClient? bridgeClient,
    bool isTokenAutoRefreshEnabled = true,
    int Function()? clockMillis,
    bool? isWeb,
    TargetPlatform? targetPlatform,
  })  : _bridgeClient = bridgeClient ?? PyricBridgeClient(),
        _ownsBridgeClient = bridgeClient == null,
        _clockMillis =
            clockMillis ?? (() => DateTime.now().millisecondsSinceEpoch),
        _isWebOverride = isWeb,
        _targetPlatformOverride = targetPlatform {
    _session = AppCheckTokenSession(
      clockMillis: _clockMillis,
      checkNotDisposed: _checkNotDisposed,
      isDisposed: () => _isDisposed,
      readBridgeClient: () => _bridgeClient,
      buildBaseParams: _baseWireParams,
      isTokenAutoRefreshEnabled: isTokenAutoRefreshEnabled,
    );
  }

  /// Access the underlying Pyric WebSocket bridge client.
  PyricBridgeClient get bridgeClient => _bridgeClient;

  /// Currently configured wire provider identifier (for example `debug`, `play-integrity`, `app-attest`).
  String get providerKind => _providerKind;

  /// Optional debug token supplied at [activate] time.
  String? get debugToken => _debugToken;

  /// Optional reCAPTCHA site key supplied at [activate] time.
  String? get siteKey => _siteKey;

  /// Whether [activate] has been called on this instance.
  bool get isActivated => _isActivated;

  /// Whether proactive background token refresh is enabled.
  bool get isTokenAutoRefreshEnabled => _session.isTokenAutoRefreshEnabled;

  /// Whether [dispose] has been called on this instance.
  bool get isDisposed => _isDisposed;

  /// Returns the activated, non-disposed registered platform delegate or root
  /// bound to [app], without allocating an unactivated cached delegate.
  static PyricFirebaseAppCheckPlatform? resolveActivatedRegistered(
    FirebaseApp? app,
  ) {
    final root = _currentRegisteredRoot();
    if (root == null || root._isDisposed) return null;
    return root.resolveActivatedForApp(
      app,
      preferRegisteredDelegate: true,
      ignoreDisposed: true,
    );
  }

  static PyricFirebaseAppCheckPlatform? _currentRegisteredRoot() {
    try {
      final current = FirebaseAppCheckPlatform.instance;
      if (current is PyricFirebaseAppCheckPlatform) return current;
    } catch (_) {}
    return null;
  }

  /// Resolves the platform instance handling [app] without eagerly populating
  /// unactivated entries in the delegate registry. Returns `null` when this
  /// platform has no activated target for [app].
  PyricFirebaseAppCheckPlatform? resolveActivatedForApp(
    FirebaseApp? app, {
    bool preferRegisteredDelegate = false,
    bool ignoreDisposed = false,
  }) {
    bool isUsable(PyricFirebaseAppCheckPlatform candidate) {
      if (!candidate._isActivated) return false;
      if (ignoreDisposed && candidate._isDisposed) return false;
      return true;
    }

    PyricFirebaseAppCheckPlatform? findDelegate(
      PyricFirebaseAppCheckPlatform scope,
      String targetName,
      FirebaseApp? expectedApp,
    ) {
      final delegated = scope._delegatesByAppName[targetName];
      if (delegated == null || !isUsable(delegated)) return null;
      final delegatedApp = delegated.appInstance;
      if (expectedApp != null &&
          delegatedApp != null &&
          delegatedApp != expectedApp) {
        return null;
      }
      return delegated;
    }

    PyricFirebaseAppCheckPlatform? findInRegistered(
      String targetName,
      FirebaseApp? expectedApp, {
      PyricFirebaseAppCheckPlatform? skip,
    }) {
      if (!preferRegisteredDelegate) return null;
      final registered = _currentRegisteredRoot();
      if (registered == null ||
          identical(registered, this) ||
          identical(registered, skip)) {
        return null;
      }
      if (ignoreDisposed && registered._isDisposed) return null;
      return findDelegate(registered, targetName, expectedApp);
    }

    final bound = appInstance;
    if (bound != null) {
      if (app == null || bound == app) {
        return isUsable(this) ? this : null;
      }
      final owner = _ownerRoot;
      if (owner != null) {
        final sibling = findDelegate(owner, app.name, app);
        if (sibling != null) return sibling;
      }
      final scoped = findDelegate(this, app.name, app);
      if (scoped != null) return scoped;
      return findInRegistered(app.name, app, skip: owner);
    }

    final expectedApp = app ?? _tryResolveApp();
    final targetName = app?.name ?? defaultFirebaseAppName;
    final isDefaultTarget = targetName == defaultFirebaseAppName;
    bool defaultRootMatches() {
      if (!isDefaultTarget || !isUsable(this)) return false;
      if (app == null) return true;
      final currentDefault = _tryResolveApp();
      return currentDefault == null || currentDefault == app;
    }

    if (!preferRegisteredDelegate && defaultRootMatches()) return this;
    final scoped = findDelegate(this, targetName, expectedApp);
    if (scoped != null) return scoped;
    final fromRegistered = findInRegistered(targetName, expectedApp);
    if (fromRegistered != null) return fromRegistered;
    if (defaultRootMatches()) return this;
    return null;
  }

  /// Registers [PyricFirebaseAppCheckPlatform] as [FirebaseAppCheckPlatform.instance].
  ///
  /// Any root previously installed through [registerWith] (and its cached
  /// delegates) is torn down so leaked timers, bindings, and owned sockets do
  /// not outlive re-registration.
  static PyricFirebaseAppCheckPlatform registerWith({
    PyricBridgeClient? bridgeClient,
    bool isTokenAutoRefreshEnabled = true,
    int Function()? clockMillis,
    bool? isWeb,
    TargetPlatform? targetPlatform,
  }) {
    final previousRegistered = _lastRegisteredRoot;
    final previousInstance = _currentRegisteredRoot();
    final root = PyricFirebaseAppCheckPlatform(
      bridgeClient: bridgeClient,
      isTokenAutoRefreshEnabled: isTokenAutoRefreshEnabled,
      clockMillis: clockMillis,
      isWeb: isWeb,
      targetPlatform: targetPlatform,
    );
    _lastRegisteredRoot = root;
    FirebaseAppCheckPlatform.instance = root;

    if (previousRegistered != null && !previousRegistered._isDisposed) {
      _trackDisposal(previousRegistered.dispose());
    }
    if (previousInstance != null &&
        !identical(previousInstance, previousRegistered) &&
        !previousInstance._isDisposed) {
      final stale =
          previousInstance._delegatesByAppName.values.toList(growable: false);
      previousInstance._delegatesByAppName.clear();
      _activeOwners.remove(previousInstance);
      for (final delegate in stale) {
        _trackDisposal(delegate.dispose());
      }
    }
    return root;
  }

  /// Clears cached per-[FirebaseApp] delegates between test runs.
  static Future<void> clearInstancesForTest() async {
    final owners = _activeOwners.toList(growable: false);
    _activeOwners.clear();
    final delegates = <PyricFirebaseAppCheckPlatform>[];
    for (final owner in owners) {
      delegates.addAll(owner._delegatesByAppName.values);
      owner._delegatesByAppName.clear();
    }
    for (final delegate in delegates) {
      await delegate.dispose();
    }
    while (_pendingDisposals.isNotEmpty) {
      final snapshot = _pendingDisposals.toList(growable: false);
      try {
        await Future.wait(snapshot);
      } catch (_) {}
    }
  }

  static void _trackDisposal(Future<void> future) {
    _pendingDisposals.add(future);
    unawaited(
      future.whenComplete(() {
        _pendingDisposals.remove(future);
      }).catchError((Object _) {}),
    );
  }

  @override
  FirebaseAppCheckPlatform delegateFor({required FirebaseApp app}) {
    _checkNotDisposed();
    final bound = appInstance;
    if (bound != null && bound == app) return this;
    final owner = _ownerRoot;
    if (owner != null && !owner._isDisposed) {
      return owner.delegateFor(app: app);
    }
    final existing = _delegatesByAppName[app.name];
    if (existing != null) {
      if (!existing._isDisposed && existing.appInstance == app) {
        return existing;
      }
      _delegatesByAppName.remove(app.name);
      if (!existing._isDisposed) {
        _trackDisposal(existing.dispose());
      }
    }
    final created = PyricFirebaseAppCheckPlatform(
      appInstance: app,
      bridgeClient: _bridgeClient,
      isTokenAutoRefreshEnabled: _session.isTokenAutoRefreshEnabled,
      clockMillis: _clockMillis,
      isWeb: _isWebOverride,
      targetPlatform: _targetPlatformOverride,
    ).._ownerRoot = this;
    _delegatesByAppName[app.name] = created;
    _activeOwners.add(this);
    return created;
  }

  @override
  FirebaseAppCheckPlatform setInitialValues() {
    _checkNotDisposed();
    return this;
  }

  /// Connects this instance to a specific Pyric bridge host and port (`ws://<host>:<port>/__pyric/sandbox`).
  Future<void> useAppCheckEmulator(String host, int port) async {
    _checkNotDisposed();
    final nextClient = buildAppCheckEmulatorClient(host, port);
    final previousClient = _bridgeClient;
    final ownedPrevious = _ownsBridgeClient;
    _swapBridgeClient(previousClient, nextClient, ownsNext: true);
    if (ownedPrevious) {
      await previousClient.disconnect();
    }
    try {
      _checkNotDisposed();
      if (!identical(_bridgeClient, nextClient)) {
        await nextClient.disconnect();
        return;
      }
      await nextClient.connect();
      if (_isDisposed || !identical(_bridgeClient, nextClient)) {
        await nextClient.disconnect();
        _checkNotDisposed();
      }
    } catch (error, stackTrace) {
      _checkNotDisposed();
      Error.throwWithStackTrace(
        mapToAppCheckFirebaseException(error, stackTrace),
        stackTrace,
      );
    }
  }

  void _swapBridgeClient(
    PyricBridgeClient previousClient,
    PyricBridgeClient nextClient, {
    required bool ownsNext,
  }) {
    unbindAppCheckFromBridge(previousClient, owner: this);
    _bridgeClient = nextClient;
    _ownsBridgeClient = ownsNext;
    _session.resetForBridgeOrDispose();
    if (_isActivated && !_isDisposed) {
      _bindToBridgeClient(nextClient);
    }
    for (final child in _delegatesByAppName.values) {
      if (!child._isDisposed &&
          !child._ownsBridgeClient &&
          identical(child._bridgeClient, previousClient)) {
        child._swapBridgeClient(previousClient, nextClient, ownsNext: false);
      }
    }
  }

  @override
  Future<void> activate({
    WebProvider? webProvider,
    @Deprecated(
      'Use providerAndroid instead. '
      'This parameter will be removed in a future major release.',
    )
    AndroidProvider? androidProvider,
    @Deprecated(
      'Use providerApple instead. '
      'This parameter will be removed in a future major release.',
    )
    AppleProvider? appleProvider,
    AndroidAppCheckProvider? providerAndroid,
    AppleAppCheckProvider? providerApple,
    WindowsAppCheckProvider? providerWindows,
  }) async {
    _checkNotDisposed();
    final resolved = resolveAppCheckActivation(
      webProvider: webProvider,
      androidProvider: androidProvider,
      appleProvider: appleProvider,
      providerAndroid: providerAndroid,
      providerApple: providerApple,
      providerWindows: providerWindows,
      isWeb: _isWebOverride,
      targetPlatform: _targetPlatformOverride,
    );
    final configChanged = _providerKind != resolved.provider ||
        _debugToken != resolved.debugToken ||
        _siteKey != resolved.siteKey;
    if (configChanged) {
      _session.invalidateForConfigChange();
    }
    _providerKind = resolved.provider;
    _debugToken = resolved.debugToken;
    _siteKey = resolved.siteKey;
    _isActivated = true;
    _bindToBridgeClient(_bridgeClient);
    _session.scheduleAutoRefreshIfNeeded();
  }

  @override
  Future<String?> getToken(bool forceRefresh) async {
    final result = await _session.resolveStandardToken(forceRefresh);
    return result.token;
  }

  @override
  Future<AppCheckTokenResult?> getTokenResult(bool forceRefresh) async {
    final result = await _session.resolveStandardToken(forceRefresh);
    return result.toTokenResult();
  }

  @override
  Future<String> getLimitedUseToken() => _session.fetchLimitedUseToken();

  @override
  Future<void> setTokenAutoRefreshEnabled(bool isTokenAutoRefreshEnabled) async {
    _checkNotDisposed();
    _session.setAutoRefreshEnabled(isTokenAutoRefreshEnabled);
  }

  @override
  Stream<String?> get onTokenChange => _session.onTokenChange;

  /// Dispatches a bridge operation with a fresh or cached `appCheckToken` attached unless already supplied.
  Future<dynamic> opWithAppCheck(
    String method,
    Map<String, dynamic> params, {
    bool limitedUse = false,
    Map<String, dynamic>? actAs,
    Duration? timeout,
  }) async {
    _checkNotDisposed();
    final mergedParams = Map<String, dynamic>.from(params);
    final existingToken = mergedParams['appCheckToken'];
    if (existingToken is! String || existingToken.trim().isEmpty) {
      final token = limitedUse
          ? await getLimitedUseToken()
          : await getToken(false);
      _checkNotDisposed();
      if (token != null && token.isNotEmpty) {
        mergedParams['appCheckToken'] = token;
      }
    }
    try {
      final client = _bridgeClient;
      if (!client.isConnected) {
        await client.connect();
      }
      _checkNotDisposed();
      final result = await client.op(
        method,
        mergedParams,
        actAs: actAs,
        timeout: timeout,
      );
      _checkNotDisposed();
      return result;
    } catch (_) {
      _checkNotDisposed();
      rethrow;
    }
  }

  @override
  Future<void> dispose() {
    final existing = _disposeFuture;
    if (existing != null) return existing;
    final targets = <PyricFirebaseAppCheckPlatform>[];
    _collectDisposalTargets(targets);
    final future = _completeDisposal(targets);
    for (final target in targets) {
      target._disposeFuture = future;
    }
    return future;
  }

  void _collectDisposalTargets(List<PyricFirebaseAppCheckPlatform> out) {
    if (_isDisposed) return;
    _isDisposed = true;
    _session.resetForBridgeOrDispose();
    unbindAppCheckFromBridge(_bridgeClient, owner: this);
    final owner = _ownerRoot;
    _ownerRoot = null;
    final boundApp = appInstance;
    if (owner != null &&
        boundApp != null &&
        identical(owner._delegatesByAppName[boundApp.name], this)) {
      owner._delegatesByAppName.remove(boundApp.name);
      if (owner._delegatesByAppName.isEmpty) {
        _activeOwners.remove(owner);
      }
    }
    if (identical(_lastRegisteredRoot, this)) {
      _lastRegisteredRoot = null;
    }
    final children = _delegatesByAppName.values.toList(growable: false);
    _delegatesByAppName.clear();
    _activeOwners.remove(this);
    for (final child in children) {
      child._collectDisposalTargets(out);
    }
    out.add(this);
  }

  static Future<void> _completeDisposal(
    List<PyricFirebaseAppCheckPlatform> targets,
  ) async {
    Object? firstError;
    StackTrace? firstStack;
    for (final target in targets) {
      try {
        await target._session.closeStream();
      } catch (error, stackTrace) {
        firstError ??= error;
        firstStack ??= stackTrace;
      }
      if (target._ownsBridgeClient) {
        try {
          await target._bridgeClient.disconnect();
        } catch (error, stackTrace) {
          firstError ??= error;
          firstStack ??= stackTrace;
        }
      }
    }
    if (firstError != null && firstStack != null) {
      Error.throwWithStackTrace(firstError, firstStack);
    }
  }

  void _bindToBridgeClient(PyricBridgeClient client) {
    final bound = appInstance;
    final AppCheckBindingTier tier;
    if (bound == null) {
      tier = AppCheckBindingTier.unboundRoot;
    } else if (bound.name == defaultFirebaseAppName) {
      tier = AppCheckBindingTier.defaultApp;
    } else {
      tier = AppCheckBindingTier.secondaryApp;
    }
    bindAppCheckToBridge(
      client,
      owner: this,
      tier: tier,
      resolve: () async {
        if (_isDisposed || !_isActivated) return null;
        try {
          return await getToken(false);
        } catch (_) {
          if (_isDisposed || !_isActivated) return null;
          return appCheckPlaceholderToken;
        }
      },
    );
  }

  Map<String, dynamic> _baseWireParams() {
    final params = <String, dynamic>{'provider': _providerKind};
    final targetApp = _tryResolveApp();
    if (targetApp != null) {
      final appId = targetApp.options.appId.trim();
      if (appId.isNotEmpty) params['appId'] = appId;
      final projectId = targetApp.options.projectId.trim();
      if (projectId.isNotEmpty) params['projectId'] = projectId;
    }
    return params;
  }

  FirebaseApp? _tryResolveApp() {
    if (appInstance != null) return appInstance;
    try {
      return Firebase.app();
    } catch (_) {
      return null;
    }
  }

  void _checkNotDisposed() {
    if (_isDisposed) {
      throw FirebaseException(
        plugin: 'firebase_app_check',
        code: 'disposed',
        message: 'PyricFirebaseAppCheckPlatform instance has already been disposed.',
      );
    }
  }
}
