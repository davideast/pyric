import 'functions_exceptions.dart';

/// Default Cloud Functions region when none is specified.
const String defaultFunctionsRegion = 'us-central1';

/// Query marker appended when rewriting Cloud Run URLs to the local gateway.
const String runServiceQuery = '?__pyric_run_service=1';

final RegExp _legacyRunHostPattern = RegExp(
  r'^([a-z0-9-]+)-[a-z0-9]+-([a-z]{2})\.a\.run\.app$',
  caseSensitive: false,
);

final RegExp _regionalRunHostPattern = RegExp(
  r'^([a-z0-9-]+)-\d+\.([a-z]+-[a-z]+\d+)\.run\.app$',
  caseSensitive: false,
);

final RegExp _httpSchemePrefix = RegExp(r'^(https?)://', caseSensitive: false);

final RegExp _invalidEmulatorHostChars = RegExp(r'[\s/?#@\\%\x00-\x1f\x7f]');

const Set<String> _dotPathSegments = <String>{
  '.',
  '..',
  '%2e',
  '%2e.',
  '.%2e',
  '%2e%2e',
};

/// Result of splitting a region-or-custom-domain argument.
class ParsedFunctionsRegionOrDomain {
  final String region;
  final String? customDomain;

  const ParsedFunctionsRegionOrDomain({
    required this.region,
    required this.customDomain,
  });
}

/// Resolved HTTP target URL for a callable invocation.
class ResolvedCallableTarget {
  final Uri uri;
  final String? ambiguousRunWarning;

  const ResolvedCallableTarget({
    required this.uri,
    this.ambiguousRunWarning,
  });
}

/// Parses a region name or custom HTTP(S) domain URL, matching Firebase Functions semantics.
ParsedFunctionsRegionOrDomain parseRegionOrCustomDomain(
  String? regionOrCustomDomain,
) {
  final trimmed = regionOrCustomDomain?.trim() ?? '';
  if (trimmed.isEmpty) {
    return const ParsedFunctionsRegionOrDomain(
      region: defaultFunctionsRegion,
      customDomain: null,
    );
  }
  final parsed = _parseHttpUri(trimmed);
  if (parsed != null) {
    return ParsedFunctionsRegionOrDomain(
      region: defaultFunctionsRegion,
      customDomain: _formatHttpBase(parsed, rewriteLoopbackAlias: false),
    );
  }
  return ParsedFunctionsRegionOrDomain(
    region: trimmed,
    customDomain: null,
  );
}

/// Normalizes an emulator `(host, port)` pair into an `http(s)://<host>:<port>` origin.
///
/// Translates the Android emulator loopback alias `10.0.2.2` to `127.0.0.1` so
/// pure-Dart desktop/CI tests and mobile code share one configuration surface.
String normalizeEmulatorOrigin(String host, int port) {
  final trimmed = host.trim();
  if (trimmed.isEmpty) {
    throw ArgumentError.value(host, 'host', 'Emulator host must not be empty.');
  }
  if (!port.isFinite || port < 1 || port > 65535) {
    throw ArgumentError.value(port, 'port', 'Emulator port must be 1..65535.');
  }

  var scheme = 'http';
  var hostPart = trimmed;
  var hadScheme = false;
  final schemeMatchPrefix = _httpSchemePrefix.firstMatch(trimmed);
  if (schemeMatchPrefix != null) {
    hadScheme = true;
    scheme = schemeMatchPrefix.group(1)!.toLowerCase();
    hostPart = _stripTrailingSlashes(trimmed.substring(schemeMatchPrefix.end));
    if (hostPart.isEmpty) {
      throw ArgumentError.value(host, 'host', 'Emulator host must not be empty.');
    }
  }

  if (_invalidEmulatorHostChars.hasMatch(hostPart)) {
    throw ArgumentError.value(host, 'host', 'Emulator host contains invalid characters.');
  }

  final formattedHost = _formatEmulatorHost(
    rawHost: host,
    hostPart: hostPart,
    hadScheme: hadScheme,
  );
  final origin = '$scheme://$formattedHost:$port';
  final parsed = Uri.tryParse(origin);
  final hasUnexpectedParts = parsed == null ||
      parsed.host.isEmpty ||
      parsed.userInfo.isNotEmpty ||
      parsed.path.isNotEmpty ||
      parsed.hasQuery ||
      parsed.hasFragment ||
      parsed.port != port;
  if (hasUnexpectedParts) {
    throw ArgumentError.value(host, 'host', 'Emulator host is not a valid host.');
  }
  return origin;
}

String _formatEmulatorHost({
  required String rawHost,
  required String hostPart,
  required bool hadScheme,
}) {
  final startsBracket = hostPart.startsWith('[');
  final endsBracket = hostPart.endsWith(']');
  if (startsBracket != endsBracket) {
    throw ArgumentError.value(rawHost, 'host', 'Emulator host has unmatched brackets.');
  }
  if (startsBracket) {
    final inner = hostPart.substring(1, hostPart.length - 1);
    if (inner.isEmpty) {
      throw ArgumentError.value(rawHost, 'host', 'Emulator host must not be empty.');
    }
    _requireValidIpv6(rawHost, inner);
    return '[$inner]';
  }
  if (hostPart.contains('[') || hostPart.contains(']')) {
    throw ArgumentError.value(rawHost, 'host', 'Emulator host contains invalid brackets.');
  }
  if (hostPart.contains(':')) {
    if (hadScheme) {
      throw ArgumentError.value(
        rawHost,
        'host',
        'Emulator host with a scheme must not include a port or unbracketed IPv6 literal.',
      );
    }
    _requireValidIpv6(rawHost, hostPart);
    return '[$hostPart]';
  }
  if (hostPart == '10.0.2.2') {
    return '127.0.0.1';
  }
  return hostPart;
}

void _requireValidIpv6(String rawHost, String candidate) {
  try {
    Uri.parseIPv6Address(candidate);
  } on FormatException {
    throw ArgumentError.value(
      rawHost,
      'host',
      'Emulator host must be a valid IPv6 literal without an embedded port.',
    );
  }
}

/// Checks whether [host] is a local loopback address (`127.0.0.1`, `localhost`,
/// `::1` in compressed or expanded IPv6 form, or `10.0.2.2`).
bool isLoopbackHost(String host) {
  if (host.startsWith('[') && host.endsWith(']')) {
    return _isIpv6Loopback(host.substring(1, host.length - 1));
  }
  final lower = host.toLowerCase();
  if (lower == '127.0.0.1' || lower == 'localhost' || lower == '10.0.2.2') {
    return true;
  }
  return _isIpv6Loopback(lower);
}

List<int>? _tryParseIpv6(String raw) {
  if (!raw.contains(':')) {
    return null;
  }
  try {
    return Uri.parseIPv6Address(raw);
  } on FormatException {
    return null;
  }
}

bool _isIpv6Loopback(String raw) {
  final bytes = _tryParseIpv6(raw);
  if (bytes == null) {
    return false;
  }
  for (var i = 0; i < 15; i += 1) {
    if (bytes[i] != 0) {
      return false;
    }
  }
  return bytes[15] == 1;
}

bool _isHttpScheme(String scheme) {
  return scheme == 'http' || scheme == 'https';
}

Uri? _parseHttpUri(String raw) {
  if (raw.isEmpty) {
    return null;
  }
  final parsed = Uri.tryParse(raw);
  if (parsed == null || !_isHttpScheme(parsed.scheme) || parsed.host.isEmpty) {
    return null;
  }
  if (parsed.hasPort && (parsed.port < 1 || parsed.port > 65535)) {
    return null;
  }
  return parsed;
}

String _stripTrailingSlashes(String input) {
  var end = input.length;
  while (end > 0 && input.codeUnitAt(end - 1) == 0x2F) {
    end -= 1;
  }
  return input.substring(0, end);
}

String _stripLeadingSlashes(String input) {
  var index = 0;
  while (index < input.length && input.codeUnitAt(index) == 0x2F) {
    index += 1;
  }
  return input.substring(index);
}

void _validateCallableName(String rawName, String cleanName) {
  if (cleanName.isEmpty) {
    throw ArgumentError.value(
      rawName,
      'name',
      'Callable function name must not be empty.',
    );
  }
  if (cleanName.contains('?') ||
      cleanName.contains('#') ||
      cleanName.contains(r'\')) {
    throw ArgumentError.value(
      rawName,
      'name',
      'Callable function name must not contain query, fragment, or backslash characters.',
    );
  }
  for (final segment in cleanName.split('/')) {
    if (_dotPathSegments.contains(segment.toLowerCase())) {
      throw ArgumentError.value(
        rawName,
        'name',
        'Callable function name must not contain dot-segment path traversal.',
      );
    }
  }
}

void _validateSinglePathSegment(String raw, String cleaned, String fieldName) {
  if (cleaned.isEmpty) {
    throw ArgumentError.value(raw, fieldName, 'Callable $fieldName must not be empty.');
  }
  if (cleaned.contains('/') ||
      cleaned.contains('?') ||
      cleaned.contains('#') ||
      cleaned.contains(r'\')) {
    throw ArgumentError.value(
      raw,
      fieldName,
      'Callable $fieldName must not contain slash, query, fragment, or backslash characters.',
    );
  }
  if (_dotPathSegments.contains(cleaned.toLowerCase())) {
    throw ArgumentError.value(
      raw,
      fieldName,
      'Callable $fieldName must not be a dot-segment.',
    );
  }
}

int _effectivePort(Uri uri) {
  if (uri.hasPort) {
    return uri.port;
  }
  if (uri.scheme == 'https') {
    return 443;
  }
  return 80;
}

bool _sameHost(String left, String right) {
  final leftV6 = _tryParseIpv6(left);
  final rightV6 = _tryParseIpv6(right);
  if (leftV6 != null && rightV6 != null) {
    for (var i = 0; i < 16; i += 1) {
      if (leftV6[i] != rightV6[i]) {
        return false;
      }
    }
    return true;
  }
  return left.toLowerCase() == right.toLowerCase();
}

bool _sameOrigin(Uri left, Uri right) {
  if (!_isHttpScheme(left.scheme) ||
      left.host.isEmpty ||
      right.host.isEmpty) {
    return false;
  }
  return left.scheme == right.scheme &&
      _sameHost(left.host, right.host) &&
      _effectivePort(left) == _effectivePort(right);
}

Uri _rewriteLoopbackAlias(Uri uri) {
  if (uri.host == '10.0.2.2') {
    return uri.replace(host: '127.0.0.1');
  }
  return uri;
}

String _formatHttpBase(Uri uri, {required bool rewriteLoopbackAlias}) {
  var host = uri.host;
  if (rewriteLoopbackAlias && host == '10.0.2.2') {
    host = '127.0.0.1';
  }
  final normalizedPath = _stripTrailingSlashes(uri.path);
  final rebuilt = Uri(
    scheme: uri.scheme,
    host: host,
    port: uri.hasPort ? uri.port : null,
    path: normalizedPath,
  ).toString();
  return _stripTrailingSlashes(rebuilt);
}

ResolvedCallableTarget _buildGatewayNamedTarget({
  required Uri baseUri,
  required String projectId,
  required String region,
  required String cleanName,
}) {
  final cleanProjectId = projectId.trim();
  if (cleanProjectId.isEmpty) {
    throw FirebaseFunctionsException(
      code: 'unavailable',
      message:
          'pyric_functions: a non-empty Firebase projectId is required to call "$cleanName".',
    );
  }
  _validateSinglePathSegment(projectId, cleanProjectId, 'projectId');
  final cleanRegion = region.trim();
  _validateSinglePathSegment(region, cleanRegion, 'region');
  final base = _formatHttpBase(baseUri, rewriteLoopbackAlias: true);
  return ResolvedCallableTarget(
    uri: Uri.parse('$base/$cleanProjectId/$cleanRegion/$cleanName'),
  );
}

Uri? _selectActiveGatewayUri(String? emulatorOrigin, String? gatewayOrigin) {
  final trimmedEmulator = emulatorOrigin?.trim() ?? '';
  if (trimmedEmulator.isNotEmpty) {
    return _parseHttpUri(trimmedEmulator);
  }
  final trimmedGateway = gatewayOrigin?.trim() ?? '';
  if (trimmedGateway.isNotEmpty) {
    return _parseHttpUri(trimmedGateway);
  }
  return null;
}

/// Resolves a named callable (`httpsCallable(name)`) to a local gateway or loopback URI.
ResolvedCallableTarget resolveNamedCallableTarget({
  required String name,
  required String projectId,
  required String region,
  required String? customDomain,
  required String? emulatorOrigin,
  required String? gatewayOrigin,
}) {
  final cleanName = _stripLeadingSlashes(name.trim());
  _validateCallableName(name, cleanName);

  final trimmedEmulator = emulatorOrigin?.trim() ?? '';
  if (trimmedEmulator.isNotEmpty) {
    final emulatorUri = _parseHttpUri(trimmedEmulator);
    if (emulatorUri == null) {
      throw FirebaseFunctionsException(
        code: 'unavailable',
        message:
            'pyric_functions: emulatorOrigin "$emulatorOrigin" is not a valid HTTP(S) origin.',
      );
    }
    return _buildGatewayNamedTarget(
      baseUri: emulatorUri,
      projectId: projectId,
      region: region,
      cleanName: cleanName,
    );
  }

  if (customDomain != null) {
    final domainUri = _parseHttpUri(customDomain.trim());
    if (domainUri != null) {
      final gwUri = _parseHttpUri(gatewayOrigin?.trim() ?? '');
      final matchesGateway = gwUri != null && _sameOrigin(domainUri, gwUri);
      if (matchesGateway || isLoopbackHost(domainUri.host)) {
        final base = _formatHttpBase(domainUri, rewriteLoopbackAlias: true);
        return ResolvedCallableTarget(uri: Uri.parse('$base/$cleanName'));
      }
    }
    throw FirebaseFunctionsException(
      code: 'unavailable',
      message:
          'pyric_functions: customDomain "$customDomain" points off-machine or is not a valid HTTP(S) origin.',
    );
  }

  final trimmedGateway = gatewayOrigin?.trim() ?? '';
  if (trimmedGateway.isNotEmpty) {
    final gatewayUri = _parseHttpUri(trimmedGateway);
    if (gatewayUri == null) {
      throw FirebaseFunctionsException(
        code: 'unavailable',
        message:
            'pyric_functions: gatewayOrigin "$gatewayOrigin" is not a valid HTTP(S) origin.',
      );
    }
    return _buildGatewayNamedTarget(
      baseUri: gatewayUri,
      projectId: projectId,
      region: region,
      cleanName: cleanName,
    );
  }

  throw FirebaseFunctionsException(
    code: 'unavailable',
    message:
        'pyric_functions: no local Functions emulator or Pyric gateway origin is configured for "$cleanName".',
  );
}

/// Resolves a URL callable (`httpsCallableFromUrl` / `httpsCallableFromUri`) to a local target,
/// rewriting Cloud Functions and Cloud Run URLs onto the local gateway and refusing off-machine origins.
///
/// Legacy `*.a.run.app` URLs omit the full Cloud Functions region name and are
/// routed using [region] (defaulting to [defaultFunctionsRegion]), matching
/// `pyric/functions` and the Pyric Functions HTTP gateway.
ResolvedCallableTarget resolveUrlCallableTarget({
  required String rawUrl,
  required String projectId,
  String region = defaultFunctionsRegion,
  required String? emulatorOrigin,
  required String? gatewayOrigin,
}) {
  final parsed = _parseHttpUri(rawUrl.trim());
  if (parsed == null) {
    throw FirebaseFunctionsException(
      code: 'invalid-argument',
      message: 'Invalid callable URL: $rawUrl',
    );
  }

  final activeGatewayUri = _selectActiveGatewayUri(emulatorOrigin, gatewayOrigin);
  final matchesGateway =
      activeGatewayUri != null && _sameOrigin(parsed, activeGatewayUri);
  if (matchesGateway || isLoopbackHost(parsed.host)) {
    return ResolvedCallableTarget(uri: _rewriteLoopbackAlias(parsed));
  }

  final hostLower = parsed.host.toLowerCase();
  if (hostLower.endsWith('.cloudfunctions.net')) {
    if (activeGatewayUri == null) {
      throw FirebaseFunctionsException(
        code: 'unavailable',
        message:
            'pyric_functions: refusing to call off-machine Cloud Functions URL "$rawUrl" without a local gateway.',
      );
    }
    final prefix = hostLower.substring(
      0,
      hostLower.length - '.cloudfunctions.net'.length,
    );
    final fnName = parsed.pathSegments.where((s) => s.isNotEmpty).firstOrNull;
    final projSuffix = '-${projectId.toLowerCase()}';
    if (fnName != null && prefix.endsWith(projSuffix)) {
      final urlRegion = prefix.substring(0, prefix.length - projSuffix.length);
      if (urlRegion.isNotEmpty) {
        final base = _formatHttpBase(activeGatewayUri, rewriteLoopbackAlias: true);
        return ResolvedCallableTarget(
          uri: Uri.parse('$base/$projectId/$urlRegion/$fnName'),
        );
      }
    }
    throw FirebaseFunctionsException(
      code: 'unavailable',
      message:
          'pyric_functions: Cloud Functions URL "$rawUrl" does not match local project "$projectId".',
    );
  }

  final legacyMatch = _legacyRunHostPattern.firstMatch(hostLower);
  final regionalMatch = _regionalRunHostPattern.firstMatch(hostLower);
  if (legacyMatch != null || regionalMatch != null) {
    final isRootPath = parsed.path.isEmpty || parsed.path == '/';
    if (parsed.scheme != 'https' || !isRootPath) {
      throw FirebaseFunctionsException(
        code: 'unavailable',
        message:
            'pyric_functions: refusing Cloud Run URL "$rawUrl"; only HTTPS root-path callable URLs are routed locally.',
      );
    }
    final cleanProjectId = projectId.trim();
    if (activeGatewayUri == null || cleanProjectId.isEmpty) {
      throw FirebaseFunctionsException(
        code: 'unavailable',
        message:
            'pyric_functions: refusing to call off-machine Cloud Run URL "$rawUrl" without a local gateway and projectId.',
      );
    }
    _validateSinglePathSegment(projectId, cleanProjectId, 'projectId');
    final base = _formatHttpBase(activeGatewayUri, rewriteLoopbackAlias: true);
    if (legacyMatch != null) {
      final trimmedRegion = region.trim();
      final effectiveRegion =
          trimmedRegion.isEmpty ? defaultFunctionsRegion : trimmedRegion;
      _validateSinglePathSegment(region, effectiveRegion, 'region');
      final service = legacyMatch.group(1)!;
      return ResolvedCallableTarget(
        uri: Uri.parse(
          '$base/$cleanProjectId/$effectiveRegion/$service$runServiceQuery',
        ),
        ambiguousRunWarning:
            'pyric_functions: Cloud Run URL "$rawUrl" omits the full region in hostname; routing "$service" to region "$effectiveRegion".',
      );
    }
    final service = regionalMatch!.group(1)!;
    final runRegion = regionalMatch.group(2)!;
    return ResolvedCallableTarget(
      uri: Uri.parse('$base/$cleanProjectId/$runRegion/$service$runServiceQuery'),
    );
  }

  throw FirebaseFunctionsException(
    code: 'unavailable',
    message:
        'pyric_functions: refusing to send callable traffic to off-machine origin "${parsed.origin}".',
  );
}
