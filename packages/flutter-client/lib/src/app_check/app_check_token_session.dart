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
  int _forceMintThroughEpoch = 0;
  DecodedAppCheckToken? _cachedToken;
  int? _cachedTokenReceivedAtMillis;
  String? _lastEmittedToken;
  Future<DecodedAppCheckToken>? _inFlightStandardFetch;
  int _inFlightSequence = 0;
  int _invalidationEpoch = 0;
  int _mintSequence = 0;
  int _committedSequence = 0;
  int _refreshGeneration = 0;
  int _nextRetryDelayMillis = minAppCheckAutoRefreshRetryMillis;
  bool _isRetryTimerPending = false;
  bool _isAutoRefreshAttemptActive = false;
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
    _invalidationEpoch++;
    _cachedToken = null;
    _cachedTokenReceivedAtMillis = null;
    _lastEmittedToken = null;
    _inFlightStandardFetch = null;
    _inFlightSequence = 0;
    _nextRetryDelayMillis = minAppCheckAutoRefreshRetryMillis;
    if (hadPriorTraffic) {
      _forceMintThroughEpoch = _invalidationEpoch;
    }
    _cancelAutoRefreshTimer();
  }

  /// Clears all token and mint-tracking state after swapping bridge clients or
  /// entering disposal.
  void resetForBridgeOrDispose() {
    _invalidationEpoch++;
    _cachedToken = null;
    _cachedTokenReceivedAtMillis = null;
    _lastEmittedToken = null;
    _inFlightStandardFetch = null;
    _inFlightSequence = 0;
    _hasRequestedMintOnCurrentBridge = false;
    _forceMintThroughEpoch = 0;
    _nextRetryDelayMillis = minAppCheckAutoRefreshRetryMillis;
    _cancelAutoRefreshTimer();
  }

  void setAutoRefreshEnabled(bool enabled) {
    final wasEnabled = _isTokenAutoRefreshEnabled;
    _isTokenAutoRefreshEnabled = enabled;
    if (!enabled) {
      _nextRetryDelayMillis = minAppCheckAutoRefreshRetryMillis;
      _cancelAutoRefreshTimer();
      return;
    }
    if (!wasEnabled) {
      _nextRetryDelayMillis = minAppCheckAutoRefreshRetryMillis;
    }
    scheduleAutoRefreshIfNeeded();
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
    final activeFetch = _inFlightStandardFetch;
    if (!forceRefresh && activeFetch != null) {
      try {
        final joined = await activeFetch;
        _checkNotDisposed();
        return joined;
      } catch (_) {
        _checkNotDisposed();
        rethrow;
      }
    }

    final capturedSeq = ++_mintSequence;
    _inFlightSequence = capturedSeq;
    final fetchFuture = _fetchStandardTokenFromBridge(
      capturedSeq: capturedSeq,
      forceRefresh: forceRefresh,
      forceWireRefresh: existingCached != null,
    );
    if (_inFlightSequence == capturedSeq) {
      _inFlightStandardFetch = fetchFuture;
    }
    try {
      final fetched = await fetchFuture;
      _checkNotDisposed();
      return fetched;
    } finally {
      _clearInFlight(capturedSeq);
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
    required int capturedSeq,
    required bool forceRefresh,
    bool forceWireRefresh = false,
  }) async {
    final capturedEpoch = _invalidationEpoch;
    final requiredEpoch = _forceMintThroughEpoch;
    final wireForceRefresh =
        forceRefresh || forceWireRefresh || requiredEpoch > 0;
    try {
      final client = _readBridgeClient();
      _hasRequestedMintOnCurrentBridge = true;
      final params = _buildBaseParams()..['forceRefresh'] = wireForceRefresh;
      if (!client.isConnected) {
        await client.connect();
      }
      _checkNotDisposed();
      if (!identical(client, _readBridgeClient()) &&
          capturedEpoch != _invalidationEpoch) {
        return await resolveStandardToken(forceRefresh);
      }
      final raw = await client.op('appCheck.getToken', params);
      _checkNotDisposed();
      final decodedAtMillis = _clockMillis();
      final decoded = decodeWireAppCheckToken(raw, nowMillis: decodedAtMillis);
      if (wireForceRefresh &&
          capturedEpoch == _invalidationEpoch &&
          identical(client, _readBridgeClient()) &&
          _forceMintThroughEpoch <= requiredEpoch) {
        _forceMintThroughEpoch = 0;
      }
      if (capturedEpoch == _invalidationEpoch &&
          capturedSeq > _committedSequence) {
        _committedSequence = capturedSeq;
        _cachedToken = decoded;
        _cachedTokenReceivedAtMillis = decodedAtMillis;
        _nextRetryDelayMillis = minAppCheckAutoRefreshRetryMillis;
        _cancelAutoRefreshTimer();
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
    } finally {
      _clearInFlight(capturedSeq);
    }
  }

  void _clearInFlight(int capturedSeq) {
    if (_inFlightSequence == capturedSeq) {
      _inFlightSequence = 0;
      _inFlightStandardFetch = null;
    }
  }

  void scheduleAutoRefreshIfNeeded() {
    if (_isDisposed() || !_isTokenAutoRefreshEnabled) {
      _cancelAutoRefreshTimer();
      return;
    }
    if (_isRetryTimerPending || _isAutoRefreshAttemptActive) {
      return;
    }
    _cancelAutoRefreshTimer();
    final cached = _cachedToken;
    if (cached == null) return;
    final delayMillis = computeAppCheckAutoRefreshDelayMillis(
      cached,
      _clockMillis(),
      receivedAtMillis: _cachedTokenReceivedAtMillis,
    );
    if (delayMillis == null) return;
    _armAutoRefreshTimer(delayMillis, isRetry: false);
  }

  void _armAutoRefreshTimer(int delayMillis, {required bool isRetry}) {
    _cancelAutoRefreshTimer();
    final wasClamped = delayMillis > maxAppCheckAutoRefreshTimerDelayMillis;
    var effectiveDelayMillis = delayMillis;
    if (wasClamped) {
      effectiveDelayMillis = maxAppCheckAutoRefreshTimerDelayMillis;
    }
    final capturedEpoch = _invalidationEpoch;
    final capturedGen = _refreshGeneration;
    _isRetryTimerPending = isRetry;
    _autoRefreshTimer = Timer(
      Duration(milliseconds: effectiveDelayMillis),
      () => _onAutoRefreshTimerFired(
        capturedEpoch: capturedEpoch,
        capturedGen: capturedGen,
        wasClamped: wasClamped,
      ),
    );
  }

  void _onAutoRefreshTimerFired({
    required int capturedEpoch,
    required int capturedGen,
    required bool wasClamped,
  }) {
    if (capturedGen != _refreshGeneration) return;
    _autoRefreshTimer = null;
    _isRetryTimerPending = false;
    if (_isDisposed() ||
        !_isTokenAutoRefreshEnabled ||
        capturedEpoch != _invalidationEpoch) {
      return;
    }
    if (wasClamped) {
      scheduleAutoRefreshIfNeeded();
      return;
    }
    if (_readBridgeClient().isDisposed) return;
    final active = _inFlightStandardFetch;
    if (active != null) {
      _observeAutoRefreshAttempt(active, capturedEpoch, capturedGen);
      return;
    }
    final attempt = resolveStandardToken(true);
    _observeAutoRefreshAttempt(attempt, capturedEpoch, capturedGen);
  }

  void _observeAutoRefreshAttempt(
    Future<DecodedAppCheckToken> attempt,
    int capturedEpoch,
    int capturedGen,
  ) {
    _isAutoRefreshAttemptActive = true;
    unawaited(
      attempt.then<void>(
        (_) {
          if (capturedGen == _refreshGeneration) {
            _isAutoRefreshAttemptActive = false;
          }
        },
        onError: (Object _) {
          if (capturedGen != _refreshGeneration) return;
          _isAutoRefreshAttemptActive = false;
          if (_isDisposed() ||
              !_isTokenAutoRefreshEnabled ||
              capturedEpoch != _invalidationEpoch) {
            return;
          }
          final newer = _inFlightStandardFetch;
          if (newer != null) {
            _observeAutoRefreshAttempt(newer, capturedEpoch, capturedGen);
            return;
          }
          _scheduleAutoRefreshRetry();
        },
      ),
    );
  }

  void _scheduleAutoRefreshRetry() {
    _cancelAutoRefreshTimer();
    if (_isDisposed() ||
        !_isTokenAutoRefreshEnabled ||
        _cachedToken == null ||
        _readBridgeClient().isDisposed) {
      return;
    }
    final delayMillis = _nextRetryDelayMillis;
    final doubled = delayMillis * 2;
    if (doubled < maxAppCheckAutoRefreshRetryMillis) {
      _nextRetryDelayMillis = doubled;
    } else {
      _nextRetryDelayMillis = maxAppCheckAutoRefreshRetryMillis;
    }
    _armAutoRefreshTimer(delayMillis, isRetry: true);
  }

  void _cancelAutoRefreshTimer() {
    _autoRefreshTimer?.cancel();
    _autoRefreshTimer = null;
    _isRetryTimerPending = false;
    _isAutoRefreshAttemptActive = false;
    _refreshGeneration++;
  }

  /// Closes `onTokenChange` without awaiting paused subscribers, because Dart's
  /// broadcast `StreamController.close()` future waits until every paused
  /// subscription resumes or cancels before completing.
  Future<void> closeStream() {
    if (!_onTokenChangeController.isClosed) {
      unawaited(_onTokenChangeController.close());
    }
    return Future<void>.microtask(() {});
  }
}
