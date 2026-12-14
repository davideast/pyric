import 'dart:async';

import 'package:firebase_core/firebase_core.dart' show FirebaseException;

import '../transport/bridge_client.dart';
import 'app_check_wire_codec.dart';

/// Placeholder App Check token used on implicit bridge attachment when an
/// activated provider's refresh fails, mirroring production SDK fallback.
const String appCheckPlaceholderToken =
    'eyJlcnJvciI6IlVOS05PV05fRVJST1IifQ==';

/// Minimum proactive refresh timer delay to prevent tight 0ms retry storms on
/// short-lived cached tokens.
const int minAppCheckAutoRefreshDelayMillis = 50;

/// Initial retry delay after a failed proactive token refresh (30 seconds),
/// matching `pyric/app-check` and upstream Firebase App Check refreshers.
const int minAppCheckAutoRefreshRetryMillis = 30 * 1000;

/// Maximum retry delay after repeated proactive refresh failures (16 minutes).
const int maxAppCheckAutoRefreshRetryMillis = 16 * 60 * 1000;

/// Largest single `Timer` delay (signed 32-bit max ms) safe for browser
/// `setTimeout` when compiled for Flutter Web.
const int maxAppCheckAutoRefreshTimerDelayMillis = 2147483647;

/// Precedence bucket for deciding which activated delegate owns implicit
/// generic-op attachment on a shared [PyricBridgeClient].
enum AppCheckBindingTier {
  /// Bound delegate for the `[DEFAULT]` FirebaseApp (highest precedence).
  defaultApp,

  /// Unbound root platform that resolves `Firebase.app()` lazily.
  unboundRoot,

  /// Bound delegate for a non-default named FirebaseApp.
  secondaryApp,
}

class _BoundEntry {
  final Object owner;
  final AppCheckBindingTier tier;
  final BridgeAppCheckTokenProvider resolve;

  const _BoundEntry({
    required this.owner,
    required this.tier,
    required this.resolve,
  });
}

class _BridgeBindingState {
  final List<_BoundEntry> entries = <_BoundEntry>[];
  late final BridgeAppCheckTokenProvider dispatch;

  _BridgeBindingState() {
    dispatch = _resolveActiveToken;
  }

  _BoundEntry? _pickPreferred() {
    for (final tier in AppCheckBindingTier.values) {
      for (var i = entries.length - 1; i >= 0; i -= 1) {
        final entry = entries[i];
        if (entry.tier == tier) {
          return entry;
        }
      }
    }
    return null;
  }

  Future<String?> _resolveActiveToken() async {
    final preferred = _pickPreferred();
    if (preferred == null) {
      return null;
    }
    return preferred.resolve();
  }
}

final Expando<_BridgeBindingState> _bindingsByClient =
    Expando<_BridgeBindingState>('pyricAppCheckBridgeBindings');

/// Binds [owner]'s App Check [resolve] callback onto [client], stacking with
/// other activated delegates sharing the same client so disposing a secondary
/// app does not unbind the default app's provider.
void bindAppCheckToBridge(
  PyricBridgeClient client, {
  required Object owner,
  required AppCheckBindingTier tier,
  required BridgeAppCheckTokenProvider resolve,
}) {
  if (client.isDisposed) {
    return;
  }
  var state = _bindingsByClient[client];
  if (state == null || !identical(client.appCheckTokenProvider, state.dispatch)) {
    // External assignment (including clearing to null) supersedes stale links.
    state = _BridgeBindingState();
    _bindingsByClient[client] = state;
    client.appCheckTokenProvider = state.dispatch;
  }
  state.entries.removeWhere((entry) => identical(entry.owner, owner));
  state.entries.add(_BoundEntry(owner: owner, tier: tier, resolve: resolve));
}

/// Removes [owner] from [client]'s stacked App Check binding without clobbering
/// externally installed providers or sibling activated delegates.
void unbindAppCheckFromBridge(
  PyricBridgeClient client, {
  required Object owner,
}) {
  final state = _bindingsByClient[client];
  if (state == null) {
    return;
  }
  if (!identical(client.appCheckTokenProvider, state.dispatch)) {
    state.entries.clear();
    _bindingsByClient[client] = null;
    return;
  }
  state.entries.removeWhere((entry) => identical(entry.owner, owner));
  if (state.entries.isEmpty) {
    client.appCheckTokenProvider = null;
    _bindingsByClient[client] = null;
  }
}

/// Computes the proactive refresh delay for [cached] at [nowMillis], or `null`
/// when the token was already expired at receipt and no timer should be armed.
///
/// Tokens whose lifetime at receipt exceeded [appCheckRefreshBufferMillis]
/// target `expireTimeMillis - 5 minutes`, returning `0` once [nowMillis] has
/// reached or passed that deadline (including after expiry while auto-refresh
/// was disabled). Tokens already within the 5-minute buffer at receipt target
/// half of their remaining lifetime (floored at
/// [minAppCheckAutoRefreshDelayMillis]) to avoid tight refresh storms.
int? computeAppCheckAutoRefreshDelayMillis(
  DecodedAppCheckToken cached,
  int nowMillis, {
  int? receivedAtMillis,
}) {
  var anchorMillis = nowMillis;
  if (receivedAtMillis != null && receivedAtMillis < nowMillis) {
    anchorMillis = receivedAtMillis;
  }
  final ttlAtReceipt = cached.expireTimeMillis - anchorMillis;
  if (ttlAtReceipt <= 0) {
    return null;
  }
  final int targetRefreshMillis;
  if (ttlAtReceipt > appCheckRefreshBufferMillis) {
    targetRefreshMillis = cached.expireTimeMillis - appCheckRefreshBufferMillis;
  } else {
    final halfLifeMillis = ttlAtReceipt - (ttlAtReceipt ~/ 2);
    var leadFromReceipt = halfLifeMillis;
    if (leadFromReceipt < minAppCheckAutoRefreshDelayMillis) {
      leadFromReceipt = minAppCheckAutoRefreshDelayMillis;
    }
    targetRefreshMillis = anchorMillis + leadFromReceipt;
  }
  final delayMillis = targetRefreshMillis - nowMillis;
  if (delayMillis <= 0) {
    return 0;
  }
  return delayMillis;
}

final RegExp _invalidHostChars = RegExp(r'[\s/?#@]');

/// Validates [host] and [port] and constructs an owned [PyricBridgeClient]
/// targeting `ws://<host>:<port>/__pyric/sandbox`.
PyricBridgeClient buildAppCheckEmulatorClient(String host, int port) {
  final trimmedHost = host.trim();
  final hasInvalidHostSyntax =
      trimmedHost.isEmpty ||
      _invalidHostChars.hasMatch(trimmedHost) ||
      (trimmedHost.startsWith('[') && !trimmedHost.endsWith(']')) ||
      (!trimmedHost.startsWith('[') && trimmedHost.endsWith(']'));
  if (hasInvalidHostSyntax || port <= 0 || port > 65535) {
    throw FirebaseException(
      plugin: 'firebase_app_check',
      code: 'invalid-argument',
      message: 'Invalid App Check bridge endpoint: $host:$port',
    );
  }
  var normalizedHost = trimmedHost;
  if (trimmedHost.contains(':') && !trimmedHost.startsWith('[')) {
    normalizedHost = '[$trimmedHost]';
  }
  final Uri endpoint;
  try {
    endpoint = Uri.parse('ws://$normalizedHost:$port/__pyric/sandbox');
  } on FormatException {
    throw FirebaseException(
      plugin: 'firebase_app_check',
      code: 'invalid-argument',
      message: 'Invalid App Check bridge endpoint: $host:$port',
    );
  }
  return PyricBridgeClient(
    uri: endpoint,
    headers: <String, dynamic>{'Host': '$normalizedHost:$port'},
  );
}
