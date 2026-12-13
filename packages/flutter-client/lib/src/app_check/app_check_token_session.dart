import 'dart:async';

import '../transport/bridge_client.dart';
import 'app_check_bridge_binding.dart';
import 'app_check_wire_codec.dart';

/// Owns standard-token caching, in-flight coalescing, limited-use minting,
/// proactive expiry refresh, and the `onTokenChange` broadcast stream for one
/// `PyricFirebaseAppCheckPlatform` instance.
class AppCheckTokenSession {
  final int Function() _clockMillis;
  final void Function() _checkNotDisposed;
  final bool Function() _isDisposed;
  final PyricBridgeClient Function() _readBridgeClient;
  final Map<String, dynamic> Function() _buildBaseParams;

  bool _isTokenAutoRefreshEnabled;
  bool _hasRequestedMintOnCurrentBridge = false;
  int _forceMintThroughGeneration = 0;
  DecodedAppCheckToken? _cachedToken;
  String? _lastEmittedToken;
  Future<DecodedAppCheckToken>? _inFlightStandardFetch;
  int _mintGeneration = 0;
  Timer? _autoRefreshTimer;

  final StreamController<String?> _onTokenChangeController =
      StreamController<String?>.broadcast();

  AppCheckTokenSession({
    required int Function() clockMillis,
    required void Function() checkNotDisposed,
    required bool Function() isDisposed,
    required PyricBridgeClient Function() readBridgeClient,
    required Map<String, dynamic> Function() buildBaseParams,
    required bool isTokenAutoRefreshEnabled,
  })  : _clockMillis = clockMillis,
        _checkNotDisposed = checkNotDisposed,
        _isDisposed = isDisposed,
        _readBridgeClient = readBridgeClient,
        _buildBaseParams = buildBaseParams,
        _isTokenAutoRefreshEnabled = isTokenAutoRefreshEnabled;

  bool get isTokenAutoRefreshEnabled => _isTokenAutoRefreshEnabled;

  bool get hasTokenOrInFlight =>
      _cachedToken != null || _inFlightStandardFetch != null;

  Stream<String?> get onTokenChange => _onTokenChangeController.stream;

  /// Clears cached and in-flight state after an `activate` reconfiguration and
  /// forces the next standard fetch past the host port cache when this
  /// connection already observed a mint.
  void invalidateForConfigChange() {
    final hadPriorTraffic =
        hasTokenOrInFlight || _hasRequestedMintOnCurrentBridge;
    _mintGeneration++;
    _cachedToken = null;
    _lastEmittedToken = null;
    _inFlightStandardFetch = null;
    if (hadPriorTraffic) {
      _forceMintThroughGeneration = _mintGeneration;
    }
    _cancelAutoRefreshTimer();
  }

  /// Clears all token and mint-tracking state after swapping bridge clients or
  /// entering disposal.
  void resetForBridgeOrDispose() {
    _mintGeneration++;
    _cachedToken = null;
    _lastEmittedToken = null;
    _inFlightStandardFetch = null;
    _hasRequestedMintOnCurrentBridge = false;
    _forceMintThroughGeneration = 0;
    _cancelAutoRefreshTimer();
  }

  void setAutoRefreshEnabled(bool enabled) {
    _isTokenAutoRefreshEnabled = enabled;
    if (!enabled) {
      _cancelAutoRefreshTimer();
    } else {
      scheduleAutoRefreshIfNeeded();
    }
  }

  Future<DecodedAppCheckToken> resolveStandardToken(bool forceRefresh) async {
    _checkNotDisposed();
    final nowMillis = _clockMillis();
    final existingCached = _cachedToken;
    if (!forceRefresh &&
        existingCached != null &&
        existingCached.isFreshAt(nowMillis)) {
      return existingCached;
    }
    if (!forceRefresh && _inFlightStandardFetch != null) {
      try {
        final joined = await _inFlightStandardFetch!;
        _checkNotDisposed();
        return joined;
      } catch (_) {
        _checkNotDisposed();
        rethrow;
      }
    }

    final fetchFuture = _fetchStandardTokenFromBridge(
      forceRefresh: forceRefresh,
      forceWireRefresh: existingCached != null,
    );
    if (!forceRefresh) {
      _inFlightStandardFetch = fetchFuture;
    }
    try {
      final fetched = await fetchFuture;
      _checkNotDisposed();
      return fetched;
    } finally {
      if (identical(_inFlightStandardFetch, fetchFuture)) {
        _inFlightStandardFetch = null;
      }
    }
  }

  Future<String> fetchLimitedUseToken() async {
    _checkNotDisposed();
    final client = _readBridgeClient();
    final params = _buildBaseParams();
    try {
      if (!client.isConnected) {
        await client.connect();
      }
      _checkNotDisposed();
      if (!identical(client, _readBridgeClient())) {
        return await fetchLimitedUseToken();
      }
      final raw = await client.op('appCheck.getLimitedUseToken', params);
      _checkNotDisposed();
      final decoded = decodeWireAppCheckToken(
        raw,
        nowMillis: _clockMillis(),
        defaultTtlMillis: defaultLimitedUseAppCheckTtlMillis,
      );
      return decoded.token;
    } catch (error, stackTrace) {
      _checkNotDisposed();
      Error.throwWithStackTrace(
        mapToAppCheckFirebaseException(error, stackTrace),
        stackTrace,
      );
    }
  }

  Future<DecodedAppCheckToken> _fetchStandardTokenFromBridge({
    required bool forceRefresh,
    bool forceWireRefresh = false,
  }) async {
    final capturedGeneration = ++_mintGeneration;
    final client = _readBridgeClient();
    _hasRequestedMintOnCurrentBridge = true;
    final requiredAfter = _forceMintThroughGeneration;
    final wireForceRefresh =
        forceRefresh || forceWireRefresh || requiredAfter > 0;
    final params = _buildBaseParams()..['forceRefresh'] = wireForceRefresh;
    try {
      if (!client.isConnected) {
        await client.connect();
      }
      _checkNotDisposed();
      if (!identical(client, _readBridgeClient()) &&
          capturedGeneration != _mintGeneration) {
        return await resolveStandardToken(forceRefresh);
      }
      final raw = await client.op('appCheck.getToken', params);
      _checkNotDisposed();
      final decoded = decodeWireAppCheckToken(raw, nowMillis: _clockMillis());
      if (wireForceRefresh &&
          identical(client, _readBridgeClient()) &&
          _forceMintThroughGeneration <= requiredAfter) {
        _forceMintThroughGeneration = 0;
      }
      if (capturedGeneration == _mintGeneration) {
        _cachedToken = decoded;
        if (decoded.token != _lastEmittedToken) {
          _lastEmittedToken = decoded.token;
          _onTokenChangeController.add(decoded.token);
        }
        scheduleAutoRefreshIfNeeded();
      }
      return decoded;
    } catch (error, stackTrace) {
      _checkNotDisposed();
      Error.throwWithStackTrace(
        mapToAppCheckFirebaseException(error, stackTrace),
        stackTrace,
      );
    }
  }

  void scheduleAutoRefreshIfNeeded() {
    _cancelAutoRefreshTimer();
    if (_isDisposed() || !_isTokenAutoRefreshEnabled) return;
    final cached = _cachedToken;
    if (cached == null) return;
    final delayMillis =
        computeAppCheckAutoRefreshDelayMillis(cached, _clockMillis());
    if (delayMillis == null) return;
    _autoRefreshTimer = Timer(Duration(milliseconds: delayMillis), () {
      if (_isDisposed() || !_isTokenAutoRefreshEnabled) return;
      unawaited(
        _fetchStandardTokenFromBridge(forceRefresh: true).catchError((Object _) {
          return cached;
        }),
      );
    });
  }

  void _cancelAutoRefreshTimer() {
    _autoRefreshTimer?.cancel();
    _autoRefreshTimer = null;
  }

  Future<void> closeStream() => _onTokenChangeController.close();
}
