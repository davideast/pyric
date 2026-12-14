import 'package:firebase_app_check_platform_interface/firebase_app_check_platform_interface.dart';
import 'package:firebase_core/firebase_core.dart' show FirebaseException;
import 'package:flutter/foundation.dart'
    show TargetPlatform, defaultTargetPlatform, kIsWeb;

import '../transport/exceptions.dart';

/// Default standard App Check token lifetime (1 hour) when the wire payload omits `expireTimeMillis`.
const int defaultAppCheckTtlMillis = 3600 * 1000;

/// Default limited-use App Check token lifetime (5 minutes) when the wire payload omits `expireTimeMillis`.
const int defaultLimitedUseAppCheckTtlMillis = 5 * 60 * 1000;

/// Proactive refresh lead window (5 minutes) before a cached standard App Check token expires.
const int appCheckRefreshBufferMillis = 5 * 60 * 1000;

/// Maximum `DateTime.fromMillisecondsSinceEpoch` value Dart accepts.
const int _maxAppCheckExpireTimeMillis = 8640000000000000;

final RegExp _appCheckWhitespacePattern = RegExp(r'\s');

/// Resolved configuration extracted from [FirebaseAppCheckPlatform.activate].
class ResolvedAppCheckActivation {
  final String provider;
  final String? debugToken;
  final String? siteKey;

  const ResolvedAppCheckActivation({
    required this.provider,
    this.debugToken,
    this.siteKey,
  });

  @override
  bool operator ==(Object other) {
    if (identical(this, other)) {
      return true;
    }
    return other is ResolvedAppCheckActivation &&
        other.provider == provider &&
        other.debugToken == debugToken &&
        other.siteKey == siteKey;
  }

  @override
  int get hashCode => Object.hash(provider, debugToken, siteKey);

  @override
  String toString() {
    final hasDebugToken = debugToken != null;
    final hasSiteKey = siteKey != null;
    return 'ResolvedAppCheckActivation('
        'provider: $provider, '
        'hasDebugToken: $hasDebugToken, '
        'hasSiteKey: $hasSiteKey)';
  }
}

/// Decoded wire payload returned by `appCheck.getToken` or `appCheck.getLimitedUseToken`.
class DecodedAppCheckToken {
  final String token;
  final int expireTimeMillis;

  const DecodedAppCheckToken({
    required this.token,
    required this.expireTimeMillis,
  });

  /// Converts this wire payload into a FlutterFire [AppCheckTokenResult].
  AppCheckTokenResult toTokenResult() {
    return AppCheckTokenResult(
      token: token,
      expirationTime: DateTime.fromMillisecondsSinceEpoch(expireTimeMillis),
    );
  }

  /// Whether this cached token remains fresh at [nowMillis] outside the refresh buffer.
  bool isFreshAt(int nowMillis, {int bufferMillis = appCheckRefreshBufferMillis}) {
    return expireTimeMillis > nowMillis + bufferMillis;
  }
}

bool _isAppCheckCodePrefix(String prefix) {
  return prefix == 'appcheck' ||
      prefix == 'app-check' ||
      prefix == 'app_check' ||
      prefix == 'firebase_app_check' ||
      prefix == 'firebase-app-check';
}

/// Normalizes bridge App Check error codes by stripping leading `appCheck/`,
/// `app-check/`, `app_check/`, and `firebase_app_check/` prefixes and mapping
/// separators to lowercase kebab-case.
String normalizeAppCheckErrorCode(String rawCode) {
  final trimmed = rawCode.trim();
  if (trimmed.isEmpty) {
    return 'unknown';
  }
  var stripped = trimmed;
  final slashIndex = trimmed.indexOf('/');
  if (slashIndex > 0) {
    final prefix = trimmed.substring(0, slashIndex).trim().toLowerCase();
    if (_isAppCheckCodePrefix(prefix)) {
      stripped = trimmed.substring(slashIndex + 1).trim();
    }
  }
  if (stripped.isEmpty) {
    return 'unknown';
  }
  return stripped.toLowerCase().replaceAll('_', '-');
}

/// Wraps bridge or decoding failures into a standard `firebase_app_check` [FirebaseException].
///
/// Leaves [FirebaseException.stackTrace] unset so `FirebaseException.toString()`
/// stays concise; callers rethrowing with context should use
/// `Error.throwWithStackTrace`.
FirebaseException mapToAppCheckFirebaseException(
  Object error, [
  StackTrace? stackTrace,
]) {
  if (error is FirebaseException) {
    final normalizedCode = normalizeAppCheckErrorCode(error.code);
    if (error.plugin == 'firebase_app_check' &&
        error.code == normalizedCode &&
        error.stackTrace == null) {
      return error;
    }
    return FirebaseException(
      plugin: 'firebase_app_check',
      code: normalizedCode,
      message: error.message,
    );
  }
  if (error is PyricBridgeException) {
    return FirebaseException(
      plugin: 'firebase_app_check',
      code: normalizeAppCheckErrorCode(error.code),
      message: error.message,
    );
  }
  return FirebaseException(
    plugin: 'firebase_app_check',
    code: 'unknown',
    message: error.toString(),
  );
}

const Map<String, String> _collapsedCanonicalProviderSlugs = <String, String>{
  'debug': 'debug',
  'playintegrity': 'play-integrity',
  'appattest': 'app-attest',
  'devicecheck': 'device-check',
  'appattestwithdevicecheckfallback': 'app-attest-with-device-check-fallback',
  'recaptcha': 'recaptcha',
  'recaptchav3': 'recaptcha-v3',
  'recaptchaenterprise': 'recaptcha-enterprise',
  'enterprise': 'recaptcha-enterprise',
  'safetynet': 'safety-net',
};

bool _isAsciiUpper(int codeUnit) => codeUnit >= 65 && codeUnit <= 90;

bool _isAsciiLower(int codeUnit) => codeUnit >= 97 && codeUnit <= 122;

bool _isAsciiDigit(int codeUnit) => codeUnit >= 48 && codeUnit <= 57;

String? _normalizeOptionalMetadata(String? raw) {
  if (raw == null) {
    return null;
  }
  final trimmed = raw.trim();
  if (trimmed.isEmpty) {
    return null;
  }
  return trimmed;
}

/// Converts camelCase, snake_case, kebab-case, and acronym-bearing provider
/// identifiers (for example `playIntegrity`, `PLAY_INTEGRITY`, `reCaptchaV3`)
/// to canonical lowercase kebab-case wire slugs, falling back to `debug` when
/// no ASCII alphanumeric content remains.
String normalizeProviderTypeSlug(String rawType) {
  final trimmed = rawType.trim();
  if (trimmed.isEmpty) {
    return 'debug';
  }
  final segments = <String>[];
  var current = StringBuffer();
  void flushCurrent() {
    if (current.isNotEmpty) {
      segments.add(current.toString());
      current = StringBuffer();
    }
  }

  for (var i = 0; i < trimmed.length; i += 1) {
    final codeUnit = trimmed.codeUnitAt(i);
    if (_isAsciiUpper(codeUnit)) {
      if (current.isNotEmpty) {
        final prev = trimmed.codeUnitAt(i - 1);
        final nextIsLower =
            i + 1 < trimmed.length && _isAsciiLower(trimmed.codeUnitAt(i + 1));
        final startsAfterLowerOrDigit =
            _isAsciiLower(prev) || _isAsciiDigit(prev);
        final startsAfterAcronym = _isAsciiUpper(prev) && nextIsLower;
        if (startsAfterLowerOrDigit || startsAfterAcronym) {
          flushCurrent();
        }
      }
      current.writeCharCode(codeUnit + 32);
    } else if (_isAsciiLower(codeUnit) || _isAsciiDigit(codeUnit)) {
      current.writeCharCode(codeUnit);
    } else {
      flushCurrent();
    }
  }
  flushCurrent();

  if (segments.isEmpty) {
    return 'debug';
  }
  final canonical = _collapsedCanonicalProviderSlugs[segments.join()];
  if (canonical != null) {
    return canonical;
  }
  return segments.join('-');
}

String _legacyAndroidProviderSlug(AndroidProvider provider) {
  switch (provider) {
    case AndroidProvider.debug:
      return 'debug';
    case AndroidProvider.playIntegrity:
      return 'play-integrity';
  }
}

String _legacyAppleProviderSlug(AppleProvider provider) {
  switch (provider) {
    case AppleProvider.debug:
      return 'debug';
    case AppleProvider.appAttest:
      return 'app-attest';
    case AppleProvider.deviceCheck:
      return 'device-check';
    case AppleProvider.appAttestWithDeviceCheckFallback:
      return 'app-attest-with-device-check-fallback';
  }
}

ResolvedAppCheckActivation? _resolveAndroidActivation(
  AndroidAppCheckProvider? providerAndroid,
  AndroidProvider? androidProvider,
) {
  if (providerAndroid != null &&
      androidProvider != null &&
      androidProvider != AndroidProvider.playIntegrity) {
    // Mirrors FlutterFire getAndroidProviderString: a non-default legacy
    // provider wins when FirebaseAppCheck.activate forwards defaults for both.
    String? debugToken;
    if (androidProvider == AndroidProvider.debug &&
        providerAndroid is AndroidDebugProvider) {
      debugToken = _normalizeOptionalMetadata(providerAndroid.debugToken);
    }
    return ResolvedAppCheckActivation(
      provider: _legacyAndroidProviderSlug(androidProvider),
      debugToken: debugToken,
    );
  }
  if (providerAndroid is AndroidDebugProvider) {
    return ResolvedAppCheckActivation(
      provider: 'debug',
      debugToken: _normalizeOptionalMetadata(providerAndroid.debugToken),
    );
  }
  if (providerAndroid is AndroidPlayIntegrityProvider) {
    return const ResolvedAppCheckActivation(provider: 'play-integrity');
  }
  if (providerAndroid is AndroidReCaptchaProvider) {
    return ResolvedAppCheckActivation(
      provider: 'recaptcha',
      siteKey: _normalizeOptionalMetadata(providerAndroid.siteKey),
    );
  }
  if (providerAndroid != null) {
    return ResolvedAppCheckActivation(
      provider: normalizeProviderTypeSlug(providerAndroid.type),
    );
  }
  if (androidProvider != null) {
    return ResolvedAppCheckActivation(
      provider: _legacyAndroidProviderSlug(androidProvider),
    );
  }
  return null;
}

ResolvedAppCheckActivation? _resolveAppleActivation(
  AppleAppCheckProvider? providerApple,
  AppleProvider? appleProvider,
) {
  if (providerApple != null &&
      appleProvider != null &&
      appleProvider != AppleProvider.deviceCheck) {
    // Mirrors FlutterFire getAppleProviderString: a non-default legacy
    // provider wins when FirebaseAppCheck.activate forwards defaults for both.
    String? debugToken;
    if (appleProvider == AppleProvider.debug &&
        providerApple is AppleDebugProvider) {
      debugToken = _normalizeOptionalMetadata(providerApple.debugToken);
    }
    return ResolvedAppCheckActivation(
      provider: _legacyAppleProviderSlug(appleProvider),
      debugToken: debugToken,
    );
  }
  if (providerApple is AppleDebugProvider) {
    return ResolvedAppCheckActivation(
      provider: 'debug',
      debugToken: _normalizeOptionalMetadata(providerApple.debugToken),
    );
  }
  if (providerApple is AppleAppAttestProvider) {
    return const ResolvedAppCheckActivation(provider: 'app-attest');
  }
  if (providerApple is AppleDeviceCheckProvider) {
    return const ResolvedAppCheckActivation(provider: 'device-check');
  }
  if (providerApple is AppleAppAttestWithDeviceCheckFallbackProvider) {
    return const ResolvedAppCheckActivation(
      provider: 'app-attest-with-device-check-fallback',
    );
  }
  if (providerApple is AppleReCaptchaProvider) {
    return ResolvedAppCheckActivation(
      provider: 'recaptcha',
      siteKey: _normalizeOptionalMetadata(providerApple.siteKey),
    );
  }
  if (providerApple != null) {
    return ResolvedAppCheckActivation(
      provider: normalizeProviderTypeSlug(providerApple.type),
    );
  }
  if (appleProvider != null) {
    return ResolvedAppCheckActivation(
      provider: _legacyAppleProviderSlug(appleProvider),
    );
  }
  return null;
}

ResolvedAppCheckActivation? _resolveWebActivation(WebProvider? webProvider) {
  if (webProvider == null) {
    return null;
  }
  if (webProvider is WebDebugProvider) {
    return ResolvedAppCheckActivation(
      provider: 'debug',
      debugToken: _normalizeOptionalMetadata(webProvider.debugToken),
    );
  }
  if (webProvider is ReCaptchaEnterpriseProvider) {
    return ResolvedAppCheckActivation(
      provider: 'recaptcha-enterprise',
      siteKey: _normalizeOptionalMetadata(webProvider.siteKey),
    );
  }
  if (webProvider is ReCaptchaV3Provider) {
    return ResolvedAppCheckActivation(
      provider: 'recaptcha-v3',
      siteKey: _normalizeOptionalMetadata(webProvider.siteKey),
    );
  }
  return ResolvedAppCheckActivation(
    provider: 'recaptcha-v3',
    siteKey: _normalizeOptionalMetadata(webProvider.siteKey),
  );
}

ResolvedAppCheckActivation? _resolveWindowsActivation(
  WindowsAppCheckProvider? providerWindows,
) {
  if (providerWindows == null) {
    return null;
  }
  if (providerWindows is WindowsDebugProvider) {
    return ResolvedAppCheckActivation(
      provider: 'debug',
      debugToken: _normalizeOptionalMetadata(providerWindows.debugToken),
    );
  }
  return ResolvedAppCheckActivation(
    provider: normalizeProviderTypeSlug(providerWindows.type),
  );
}

ResolvedAppCheckActivation? _selectPreferredActivation({
  required bool isWeb,
  required TargetPlatform targetPlatform,
  required ResolvedAppCheckActivation? android,
  required ResolvedAppCheckActivation? apple,
  required ResolvedAppCheckActivation? web,
  required ResolvedAppCheckActivation? windows,
}) {
  if (isWeb) {
    return web;
  }
  switch (targetPlatform) {
    case TargetPlatform.android:
      return android;
    case TargetPlatform.iOS:
    case TargetPlatform.macOS:
      return apple;
    case TargetPlatform.windows:
      return windows;
    case TargetPlatform.fuchsia:
    case TargetPlatform.linux:
      return null;
  }
}

/// Resolves the canonical Pyric wire provider descriptor from [FirebaseAppCheckPlatform.activate] arguments.
///
/// When multiple platform families are supplied (including FlutterFire wrapper
/// defaults), the provider matching [isWeb] / [targetPlatform] is selected
/// first; otherwise resolution falls back deterministically to whichever
/// provider was supplied, and finally to `debug`.
ResolvedAppCheckActivation resolveAppCheckActivation({
  WebProvider? webProvider,
  AndroidProvider? androidProvider,
  AppleProvider? appleProvider,
  AndroidAppCheckProvider? providerAndroid,
  AppleAppCheckProvider? providerApple,
  WindowsAppCheckProvider? providerWindows,
  bool? isWeb,
  TargetPlatform? targetPlatform,
}) {
  final android = _resolveAndroidActivation(providerAndroid, androidProvider);
  final apple = _resolveAppleActivation(providerApple, appleProvider);
  final web = _resolveWebActivation(webProvider);
  final windows = _resolveWindowsActivation(providerWindows);

  final preferred = _selectPreferredActivation(
    isWeb: isWeb ?? kIsWeb,
    targetPlatform: targetPlatform ?? defaultTargetPlatform,
    android: android,
    apple: apple,
    web: web,
    windows: windows,
  );
  if (preferred != null) {
    return preferred;
  }

  if (providerAndroid != null && android != null) {
    return android;
  }
  if (providerApple != null && apple != null) {
    return apple;
  }
  if (web != null) {
    return web;
  }
  if (windows != null) {
    return windows;
  }
  if (android != null) {
    return android;
  }
  if (apple != null) {
    return apple;
  }
  return const ResolvedAppCheckActivation(provider: 'debug');
}

/// Validates and decodes the map returned by `appCheck.getToken` or `appCheck.getLimitedUseToken`.
DecodedAppCheckToken decodeWireAppCheckToken(
  Object? raw, {
  required int nowMillis,
  int defaultTtlMillis = defaultAppCheckTtlMillis,
}) {
  if (raw is! Map) {
    throw FirebaseException(
      plugin: 'firebase_app_check',
      code: 'invalid-response',
      message: 'App Check response from Pyric bridge was not an object.',
    );
  }
  final tokenVal = raw['token'];
  if (tokenVal is! String ||
      tokenVal.isEmpty ||
      _appCheckWhitespacePattern.hasMatch(tokenVal)) {
    throw FirebaseException(
      plugin: 'firebase_app_check',
      code: 'invalid-response',
      message: 'App Check response from Pyric bridge lacked a non-empty token.',
    );
  }
  final expireRaw = raw['expireTimeMillis'];
  final int expireTimeMillis;
  if (expireRaw == null) {
    expireTimeMillis = nowMillis + defaultTtlMillis;
  } else if (expireRaw is num && expireRaw.isFinite) {
    if (expireRaw < 1 || expireRaw > _maxAppCheckExpireTimeMillis) {
      throw FirebaseException(
        plugin: 'firebase_app_check',
        code: 'invalid-response',
        message: 'App Check response from Pyric bridge had an out-of-range expireTimeMillis.',
      );
    }
    expireTimeMillis = expireRaw.toInt();
  } else {
    throw FirebaseException(
      plugin: 'firebase_app_check',
      code: 'invalid-response',
      message: 'App Check response from Pyric bridge had a non-numeric expireTimeMillis.',
    );
  }
  return DecodedAppCheckToken(
    token: tokenVal,
    expireTimeMillis: expireTimeMillis,
  );
}
