import 'dart:async';

import 'package:firebase_app_check_platform_interface/firebase_app_check_platform_interface.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:flutter/foundation.dart'
    show DiagnosticLevel, FlutterErrorDetails, debugPrint;

import '../transport/bridge_client.dart';
import 'crashlytics_bridge_session.dart';
import 'crashlytics_local_store.dart';
import 'crashlytics_types.dart';
import 'crashlytics_wire_codec.dart';

/// Alias matching Pyric's Flutter package naming convention.
typedef PyricFirebaseCrashlytics = FirebaseCrashlytics;

/// Short alias for [FirebaseCrashlytics].
typedef PyricCrashlytics = FirebaseCrashlytics;

/// Pure-Dart Firebase Crashlytics client backed by Pyric's WebSocket bridge.
///
/// Mirrors FlutterFire's `firebase_crashlytics` public API (`instance`,
/// `instanceFor`, `isCrashlyticsCollectionEnabled`,
/// `setCrashlyticsCollectionEnabled`, `recordError`, `recordFlutterError`,
/// `recordFlutterFatalError`, `log`, `setUserIdentifier`, `setCustomKey`,
/// `checkForUnsentReports`, `sendUnsentReports`, `deleteUnsentReports`,
/// `didCrashOnPreviousExecution`, `crash`, and `flush`) while routing all 10
/// `crashlytics.*` operations onto the shared sandbox `CrashlyticsBroker`.
class FirebaseCrashlytics {
  FirebaseCrashlytics._({
    required FirebaseApp? app,
    required CrashlyticsBridgeSession session,
    required int Function() clockMillis,
  })  : _boundApp = app,
        _session = session,
        _clockMillis = clockMillis {
    _liveInstances.add(this);
  }

  static final Map<String, FirebaseCrashlytics> _instancesByKey =
      <String, FirebaseCrashlytics>{};
  static final Set<FirebaseCrashlytics> _liveInstances =
      <FirebaseCrashlytics>{};
  static final Set<Future<void>> _pendingDisposals = <Future<void>>{};

  static PyricBridgeClient? _registeredBridgeClient;
  static FirebaseAppCheckPlatform? _registeredAppCheck;

  /// Default [FirebaseCrashlytics] singleton for the default [FirebaseApp].
  static FirebaseCrashlytics get instance => instanceFor();

  /// Returns a [FirebaseCrashlytics] instance scoped to [app] (and optional bridge overrides).
  static FirebaseCrashlytics instanceFor({
    FirebaseApp? app,
    PyricBridgeClient? bridgeClient,
    FirebaseAppCheckPlatform? appCheck,
    int Function()? clockMillis,
  }) {
    final resolvedApp = app ?? _tryDefaultApp();
    final appName = resolvedApp?.name ?? defaultFirebaseAppName;
    final hasCustomOverrides =
        bridgeClient != null || appCheck != null || clockMillis != null;

    if (!hasCustomOverrides) {
      final cached = _instancesByKey[appName];
      if (cached != null) {
        if (cached._matchesApp(resolvedApp)) {
          return cached;
        }
        _instancesByKey.remove(appName);
        unawaited(cached.dispose().catchError((Object _) {}));
      }
    }

    final created = _createInstance(
      app: resolvedApp,
      bridgeClient: bridgeClient,
      appCheck: appCheck,
      clockMillis: clockMillis,
    );
    if (!hasCustomOverrides) {
      _instancesByKey[appName] = created;
    }
    return created;
  }

  /// Registers shared bridge and App Check defaults used by subsequent [instance]
  /// and [instanceFor] calls, disposing any evicted cached instances so owned
  /// sockets do not outlive re-registration.
  static void registerWith({
    PyricBridgeClient? bridgeClient,
    FirebaseAppCheckPlatform? appCheck,
  }) {
    _registeredBridgeClient = bridgeClient;
    _registeredAppCheck = appCheck;
    final evicted = _instancesByKey.values.toList(growable: false);
    _instancesByKey.clear();
    for (final inst in evicted) {
      unawaited(inst.dispose().catchError((Object _) {}));
    }
  }

  /// Disposes all live instances, clears registered defaults, and awaits
  /// in-flight disposals before returning.
  static Future<void> clearInstancesForTest() async {
    final toDispose = _liveInstances.toList(growable: false);
    _liveInstances.clear();
    _instancesByKey.clear();
    _registeredBridgeClient = null;
    _registeredAppCheck = null;
    for (final inst in toDispose) {
      unawaited(inst.dispose().catchError((Object _) {}));
    }
    while (_pendingDisposals.isNotEmpty) {
      final snapshot = _pendingDisposals.toList(growable: false);
      await Future.wait(snapshot.map((f) => f.catchError((Object _) {})));
      _pendingDisposals.removeAll(snapshot);
    }
  }

  static FirebaseCrashlytics _createInstance({
    required FirebaseApp? app,
    required PyricBridgeClient? bridgeClient,
    required FirebaseAppCheckPlatform? appCheck,
    required int Function()? clockMillis,
  }) {
    final session = CrashlyticsBridgeSession.resolve(
      app: app,
      explicitBridge: bridgeClient,
      registeredBridge: _registeredBridgeClient,
      explicitAppCheck: appCheck,
      registeredAppCheck: _registeredAppCheck,
    );
    return FirebaseCrashlytics._(
      app: app,
      session: session,
      clockMillis: clockMillis ?? (() => DateTime.now().millisecondsSinceEpoch),
    );
  }

  static FirebaseApp? _tryDefaultApp() {
    try {
      return Firebase.app();
    } catch (_) {
      return null;
    }
  }

  final FirebaseApp? _boundApp;
  final CrashlyticsBridgeSession _session;
  final int Function() _clockMillis;
  final LocalCrashlyticsStore _local = LocalCrashlyticsStore();
  bool _isDisposed = false;
  Future<void>? _disposeFuture;

  bool _matchesApp(FirebaseApp? resolvedApp) {
    if (_isDisposed || _session.isDisposed) {
      return false;
    }
    final bound = _boundApp;
    if (bound == null) {
      return resolvedApp == null || _tryDefaultApp() == resolvedApp;
    }
    return bound == resolvedApp;
  }

  void _ensureNotDisposed() {
    if (_isDisposed) {
      throw disposedCrashlyticsException();
    }
  }

  /// Associated [FirebaseApp], if initialized.
  FirebaseApp? get app => _boundApp ?? _tryDefaultApp();

  /// Wire `appId` (`null` for `[DEFAULT]` or blank names, `app.name` for named apps).
  String? get wireAppId {
    final name = app?.name;
    if (name == null || name.trim().isEmpty || name == defaultFirebaseAppName) {
      return null;
    }
    return name;
  }

  /// Underlying [PyricBridgeClient] used by this Crashlytics instance.
  PyricBridgeClient get bridgeClient => _session.bridgeClient;

  /// Whether [dispose] has been called on this instance.
  bool get isDisposed => _isDisposed;

  /// Whether Crashlytics report collection is currently enabled for this app.
  bool get isCrashlyticsCollectionEnabled {
    final override = _local.collectionOverride;
    if (override != null) {
      return override;
    }
    try {
      return app?.isAutomaticDataCollectionEnabled ?? true;
    } on UnimplementedError {
      return true;
    }
  }

  /// Plugin constants map matching FlutterFire platform interface conventions.
  Map<dynamic, dynamic> get pluginConstants => <dynamic, dynamic>{
        'isCrashlyticsCollectionEnabled': isCrashlyticsCollectionEnabled,
      };

  /// Connects this [FirebaseCrashlytics] instance to `ws://<host>:<port>/__pyric/sandbox`.
  Future<void> useCrashlyticsEmulator(String host, int port) async {
    _ensureNotDisposed();
    return _session.useEmulator(host, port);
  }

  /// Alias for [useCrashlyticsEmulator].
  Future<void> useEmulator(String host, int port) async {
    _ensureNotDisposed();
    return _session.useEmulator(host, port);
  }

  /// Enables or disables automatic Crashlytics collection (pass `null` to reset
  /// back to [FirebaseApp.isAutomaticDataCollectionEnabled]).
  Future<void> setCrashlyticsCollectionEnabled(bool? enabled) async {
    _ensureNotDisposed();
    return _session.enqueue(() async {
      if (_session.hasLiveBridge) {
        await _session.runOp(
          'crashlytics.setCollectionEnabled',
          <String, dynamic>{
            ..._baseParams(),
            'enabled': enabled,
          },
        );
      }
      _local.collectionOverride = enabled;
    });
  }

  /// Associates [identifier] with subsequent fatal and non-fatal reports.
  Future<void> setUserIdentifier(String identifier) async {
    _ensureNotDisposed();
    final truncated = truncateCrashlyticsString(identifier);
    return _session.enqueue(() async {
      if (_session.hasLiveBridge) {
        await _session.runOp('crashlytics.setUserId', <String, dynamic>{
          ..._baseParams(),
          'userId': truncated,
        });
      }
      _local.userId = truncated;
    });
  }

  /// Associates a custom [key] and scalar [value] (`bool`, `int`, `num`, `String`)
  /// with subsequent fatal and non-fatal reports.
  Future<void> setCustomKey(String key, Object value) async {
    _ensureNotDisposed();
    final normalized = normalizeCrashlyticsCustomEntry(key, value);
    return _session.enqueue(() async {
      if (!_local.canAcceptCustomKey(normalized.key)) {
        return;
      }
      if (_session.hasLiveBridge) {
        await _session.runOp('crashlytics.setCustomKeys', <String, dynamic>{
          ..._baseParams(),
          'keys': <String, dynamic>{normalized.key: normalized.value},
        });
      }
      _local.putCustomKey(normalized.key, normalized.value);
    });
  }

  /// Batch-updates custom keys; passing `null` for a key removes it on the broker.
  Future<void> setCustomKeysAndValues(
    Map<String, Object?> keysAndValues,
  ) async {
    _ensureNotDisposed();
    if (keysAndValues.isEmpty) {
      return;
    }
    final normalized = normalizeCrashlyticsCustomKeyBatch(keysAndValues);
    return _session.enqueue(() async {
      final planned = _local.planCustomKeyBatch(normalized);
      if (planned.isEmpty) {
        return;
      }
      if (_session.hasLiveBridge) {
        await _session.runOp('crashlytics.setCustomKeys', <String, dynamic>{
          ..._baseParams(),
          'keys': Map<String, dynamic>.from(planned),
        });
      }
      _local.applyCustomKeyBatch(planned);
    });
  }

  /// Logs a breadcrumb [message] attached to subsequent fatal and non-fatal reports.
  Future<void> log(String message) async {
    _ensureNotDisposed();
    final ts = _clockMillis();
    return _session.enqueue(() async {
      if (_session.hasLiveBridge) {
        await _session.runOp('crashlytics.log', <String, dynamic>{
          ..._baseParams(),
          'message': message,
          'timestampMs': ts,
        });
      }
      _local.addLog(message, ts);
    });
  }

  /// Submits a fatal or non-fatal Crashlytics report for [exception] and [stack].
  Future<void> recordError(
    dynamic exception,
    StackTrace? stack, {
    dynamic reason,
    Iterable<Object> information = const <Object>[],
    bool? printDetails,
    bool fatal = false,
  }) async {
    _ensureNotDisposed();
    final infoText = information.isEmpty ? '' : information.join('\n');
    final reasonText = reason?.toString().trim();

    if (printDetails == true) {
      debugPrint('----------------FIREBASE CRASHLYTICS----------------');
      if (reasonText != null && reasonText.isNotEmpty) {
        debugPrint('The following exception was thrown $reasonText:');
      }
      debugPrint('$exception');
      if (infoText.isNotEmpty) {
        debugPrint(infoText);
      }
      if (stack != null) {
        debugPrint('$stack');
      }
      debugPrint('----------------------------------------------------');
    }

    final meta = extractDartExceptionMetadata(exception);
    final formattedStack = formatDartStackTrace(stack);
    final ts = _clockMillis();

    return _session.enqueue(() async {
      final enabledNow = isCrashlyticsCollectionEnabled;
      final attributes = <String, Object?>{
        ..._local.customKeys,
        if (reasonText != null && reasonText.isNotEmpty) 'reason': reasonText,
        if (infoText.isNotEmpty) 'information': infoText,
      };
      final crumbsSnapshot =
          List<CrashlyticsBreadcrumb>.unmodifiable(_local.breadcrumbs);

      if (_session.hasLiveBridge) {
        await _session.runOp('crashlytics.recordError', <String, dynamic>{
          ..._baseParams(),
          'name': meta.name,
          'message': meta.message,
          'stack': formattedStack,
          if (meta.code != null) 'code': meta.code,
          if (meta.cause != null) 'cause': meta.cause,
          'fatal': fatal,
          if (attributes.isNotEmpty) 'attributes': attributes,
          'breadcrumbs': crumbsSnapshot
              .map((crumb) => crumb.toWireMap())
              .toList(growable: false),
          'timestampMs': ts,
          'sdkPlatform': crashlyticsSdkPlatformFlutter,
          'deferred': !enabledNow,
        });
      }

      if (fatal) {
        _local.didCrashOnPreviousExecution = true;
      }

      _local.recordReport(
        appId: wireAppId ?? 'default',
        name: meta.name,
        message: meta.message,
        stack: formattedStack,
        code: meta.code,
        cause: meta.cause,
        fatal: fatal,
        attributes: attributes,
        breadcrumbsSnapshot: crumbsSnapshot,
        timestampMs: ts,
        deferred: !enabledNow,
      );
    });
  }

  /// Submits a Crashlytics report for an error caught by the Flutter framework.
  Future<void> recordFlutterError(
    FlutterErrorDetails flutterErrorDetails, {
    bool fatal = false,
  }) async {
    _ensureNotDisposed();
    final contextReason = flutterErrorDetails.context
        ?.toStringDeep(minLevel: DiagnosticLevel.info)
        .trim();
    final effectiveReason =
        (contextReason != null && contextReason.isNotEmpty)
            ? contextReason
            : flutterErrorDetails.library;
    final collected = flutterErrorDetails.informationCollector?.call();
    final information = <Object>[
      if (collected != null)
        for (final Object? node in collected)
          if (node != null) node,
    ];

    return recordError(
      flutterErrorDetails.exceptionAsString(),
      flutterErrorDetails.stack,
      reason: effectiveReason,
      information: information,
      printDetails: false,
      fatal: fatal,
    );
  }

  /// Submits a fatal Crashlytics report for an error caught by the Flutter framework.
  Future<void> recordFlutterFatalError(
    FlutterErrorDetails flutterErrorDetails,
  ) {
    return recordFlutterError(flutterErrorDetails, fatal: true);
  }

  /// Checks whether any deferred reports are queued in `unsentReports`.
  Future<bool> checkForUnsentReports() async {
    _ensureNotDisposed();
    return _session.enqueue(() async {
      if (_session.hasLiveBridge) {
        final raw = await _session.runOp(
          'crashlytics.checkForUnsentReports',
          _baseParams(),
        );
        if (raw is Map) {
          final flag = raw['hasUnsentReports'];
          if (flag is bool) {
            return flag;
          }
          final count = raw['count'];
          return count is num && count.isFinite && count.toInt() > 0;
        }
        return false;
      }
      return _local.unsentReports.isNotEmpty;
    });
  }

  /// Promotes all queued `unsentReports` into flushed `reports`.
  Future<void> sendUnsentReports() async {
    _ensureNotDisposed();
    return _session.enqueue(() async {
      if (_session.hasLiveBridge) {
        await _session.runOp('crashlytics.sendUnsentReports', _baseParams());
      }
      _local.promoteUnsentReports();
    });
  }

  /// Discards all queued `unsentReports` without uploading them.
  Future<void> deleteUnsentReports() async {
    _ensureNotDisposed();
    return _session.enqueue(() async {
      if (_session.hasLiveBridge) {
        await _session.runOp('crashlytics.deleteUnsentReports', _baseParams());
      }
      _local.unsentReports.clear();
    });
  }

  /// Returns whether a fatal crash occurred during a previous execution (or simulated crash).
  Future<bool> didCrashOnPreviousExecution() async {
    _ensureNotDisposed();
    return _session.enqueue(() async {
      if (_session.hasLiveBridge) {
        final raw = await _session.runOp('crashlytics.getState', _baseParams());
        if (raw is Map && raw['didCrashOnPreviousExecution'] is bool) {
          _local.didCrashOnPreviousExecution =
              raw['didCrashOnPreviousExecution'] as bool;
        }
      }
      return _local.didCrashOnPreviousExecution;
    });
  }

  /// Test helper overriding the local previous-execution crash flag.
  void simulatePreviousCrashForTest([bool didCrash = true]) {
    _ensureNotDisposed();
    _local.didCrashOnPreviousExecution = didCrash;
  }

  /// Guarded test-friendly crash simulation: records a fatal Crashlytics report
  /// and throws [CrashlyticsSimulatedCrashError] (`StateError`) rather than
  /// aborting the Dart VM process.
  Never crash() {
    _ensureNotDisposed();
    final error = CrashlyticsSimulatedCrashError();
    final stack = StackTrace.current;
    unawaited(
      recordError(
        error,
        stack,
        reason: 'FirebaseCrashlytics.crash()',
        printDetails: false,
        fatal: true,
      ).catchError((Object _) {}),
    );
    throw error;
  }

  /// Marks all recorded reports for this app as flushed on the sandbox broker.
  Future<void> flush() async {
    _ensureNotDisposed();
    return _session.enqueue(() async {
      if (_session.hasLiveBridge) {
        await _session.runOp('crashlytics.flush', _baseParams());
      }
      _local.markReportsFlushed();
    });
  }

  /// Reads the raw broker state map (`crashlytics.getState`) for this app.
  Future<Map<String, dynamic>> getState() async {
    _ensureNotDisposed();
    return _session.enqueue(() async {
      if (_session.hasLiveBridge) {
        final raw = await _session.runOp('crashlytics.getState', _baseParams());
        if (raw is Map) {
          final normalized = Map<String, dynamic>.from(raw);
          if (normalized['didCrashOnPreviousExecution'] is bool) {
            _local.didCrashOnPreviousExecution =
                normalized['didCrashOnPreviousExecution'] as bool;
          }
          return normalized;
        }
      }
      return _local
          .snapshot(collectionEnabled: isCrashlyticsCollectionEnabled)
          .toWireMap();
    });
  }

  /// Reads a strongly typed [CrashlyticsAppState] snapshot for this app.
  Future<CrashlyticsAppState> fetchAppState() async {
    final raw = await getState();
    return CrashlyticsAppState.fromWireMap(raw);
  }

  /// Awaits pending background operations, clears local state, and disconnects any owned bridge client.
  Future<void> dispose() {
    final existing = _disposeFuture;
    if (existing != null) {
      return existing;
    }
    _isDisposed = true;
    _liveInstances.remove(this);
    final cacheKey = _boundApp?.name ?? defaultFirebaseAppName;
    if (identical(_instancesByKey[cacheKey], this)) {
      _instancesByKey.remove(cacheKey);
    }
    final future = _runDispose();
    _disposeFuture = future;
    _pendingDisposals.add(future);
    unawaited(
      future.whenComplete(() {
        _pendingDisposals.remove(future);
      }).catchError((Object _) {}),
    );
    return future;
  }

  Future<void> _runDispose() async {
    try {
      await _session.drain();
    } finally {
      _local.clear();
      await _session.dispose();
    }
  }

  Map<String, dynamic> _baseParams() {
    final id = wireAppId;
    if (id == null) {
      return <String, dynamic>{};
    }
    return <String, dynamic>{'appId': id};
  }
}
