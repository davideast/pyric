import 'dart:async';

/// Resolves an App Check token string to attach onto outgoing bridge frames and
/// Storage HTTP byte-route requests.
typedef BridgeAppCheckTokenProvider = Future<String?> Function();

const Set<String> _internalAppCheckSkipMethods = <String>{
  'sandbox.clock',
  'auth.restorePortSession',
};

const Set<String> _internalAppCheckSkipSubTargets = <String>{
  'authState',
  'idToken',
  'events',
  'presence',
};

/// Reports whether [method] is a bridge-internal RPC or belongs to a service
/// that resolves App Check per instance (including limited-use and unactivated
/// null claims), so generic bridge fallback must not bleed standard tokens
/// across apps sharing a [PyricBridgeClient].
bool shouldSkipAppCheckForOpMethod(String method) {
  return method.startsWith('appCheck.') ||
      method.startsWith('ai.') ||
      method.startsWith('crashlytics.') ||
      _internalAppCheckSkipMethods.contains(method);
}

/// Returns [params] with `appCheckToken` attached when [tokenProvider] is set
/// and [method] is not skipped per [shouldSkipAppCheckForOpMethod].
Future<Map<String, dynamic>> attachAppCheckTokenToOpParams(
  String method,
  Map<String, dynamic> params,
  BridgeAppCheckTokenProvider? tokenProvider,
) async {
  if (tokenProvider == null) return params;
  if (shouldSkipAppCheckForOpMethod(method)) {
    return params;
  }
  final existing = params['appCheckToken'];
  if (existing is String && existing.isNotEmpty) {
    return params;
  }
  String? token;
  try {
    token = await tokenProvider();
  } catch (_) {
    token = null;
  }
  if (token == null || token.isEmpty) return params;
  return <String, dynamic>{
    ...params,
    'appCheckToken': token,
  };
}

/// Reports whether [target] is a bridge-internal subscription stream that never
/// carries an App Check token.
bool isInternalAppCheckSubscriptionTarget(Object? target) {
  return target is String && _internalAppCheckSkipSubTargets.contains(target);
}

/// Reports whether generic subscription fallback should omit `appCheckToken`
/// for [target]. AI streams attach their own per-instance `appCheck` claim and
/// token (or `null` when unactivated).
bool shouldSkipAppCheckForSubscriptionTarget(Object? target) {
  if (isInternalAppCheckSubscriptionTarget(target)) {
    return true;
  }
  return target is Map && target['service'] == 'ai';
}

/// Resolves a token for a subscription target eligible for generic attachment,
/// returning `null` on skip or provider failure.
Future<String?> resolveAppCheckTokenForSubscription(
  Object? target,
  BridgeAppCheckTokenProvider? tokenProvider,
) async {
  if (tokenProvider == null) return null;
  if (shouldSkipAppCheckForSubscriptionTarget(target)) return null;
  try {
    final token = await tokenProvider();
    return (token != null && token.isNotEmpty) ? token : null;
  } catch (_) {
    return null;
  }
}

/// Returns [headers] with `X-Firebase-AppCheck` populated when [tokenProvider]
/// yields a non-empty token and no App Check header is already present.
Future<Map<String, String>> attachAppCheckHeaderToHttpHeaders(
  Map<String, String> headers,
  BridgeAppCheckTokenProvider? tokenProvider,
) async {
  if (tokenProvider == null) return headers;
  for (final key in headers.keys) {
    if (key.toLowerCase() == 'x-firebase-appcheck') {
      return headers;
    }
  }
  String? token;
  try {
    token = await tokenProvider();
  } catch (_) {
    token = null;
  }
  if (token == null || token.isEmpty) return headers;
  return <String, String>{
    ...headers,
    'X-Firebase-AppCheck': token,
  };
}
