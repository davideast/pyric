package com.google.firebase.functions

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.net.URI
import java.net.URL
import java.util.Locale

internal data class ParsedRegionOrDomain(
    val region: String,
    val customDomain: String?
)

internal data class ResolvedCallableTarget(
    val fetchUrl: String,
    val reportedUrl: String
)

internal object FunctionsUrlResolver {
    const val DEFAULT_REGION: String = "us-central1"
    private const val RUN_SERVICE_QUERY: String = "?__pyric_run_service=1"
    private val HTTP_SCHEMES = setOf("http", "https")
    private val BRIDGE_SCHEMES = setOf("ws", "wss", "http", "https")
    private val DOT_PATH_SEGMENTS = setOf(".", "..", "%2e", "%2e.", ".%2e", "%2e%2e")

    private val CLOUDFUNCTIONS_HOST =
        Regex("^([a-z]+-[a-z]+\\d+)-([a-z0-9-]+)\\.cloudfunctions\\.net$", RegexOption.IGNORE_CASE)
    private val SINGLE_SEGMENT_PATH = Regex("^/([^/]+)/?$")
    private val RUN_APP_LEGACY_HOST =
        Regex("^([a-z0-9-]+)-[a-z0-9]+-[a-z]{2}\\.a\\.run\\.app$", RegexOption.IGNORE_CASE)
    private val RUN_APP_REGIONAL_HOST =
        Regex("^([a-z0-9-]+)-\\d+\\.([a-z]+-[a-z]+\\d+)\\.run\\.app$", RegexOption.IGNORE_CASE)
    private val IPV4_OCTET = Regex("^(?:0|[1-9]\\d{0,2})$")
    private val IPV6_HEX_GROUP = Regex("^[0-9a-fA-F]{1,4}$")

    fun parseRegionOrCustomDomain(regionOrCustomDomain: String = DEFAULT_REGION): ParsedRegionOrDomain {
        val trimmed = regionOrCustomDomain.trim()
        if (trimmed.isEmpty()) {
            return ParsedRegionOrDomain(region = DEFAULT_REGION, customDomain = null)
        }
        val parsed = parseHttpUri(trimmed)
        if (parsed != null) {
            return ParsedRegionOrDomain(
                region = DEFAULT_REGION,
                customDomain = formatHttpBase(parsed, includePath = true)
            )
        }
        return ParsedRegionOrDomain(region = trimmed, customDomain = null)
    }

    fun resolveDefaultGatewayOrigin(): String? {
        val candidates = listOf(
            System.getProperty("pyric.functions.url"),
            System.getenv("PYRIC_FUNCTIONS_BASE_URL")
        )
        for (candidate in candidates) {
            val trimmed = candidate?.trim()
            if (!trimmed.isNullOrEmpty()) {
                return trimmed.trimEnd('/').ifEmpty { trimmed }
            }
        }
        val bridgeCandidates = listOf(
            System.getProperty("pyric.bridge.url"),
            System.getenv("PYRIC_LIVE_BRIDGE_URL"),
            System.getenv("PYRIC_BRIDGE_URL")
        )
        for (bridgeRaw in bridgeCandidates) {
            val derived = bridgeUrlToHttpOrigin(bridgeRaw)
            if (derived != null) {
                return derived
            }
        }
        return null
    }

    internal fun bridgeUrlToHttpOrigin(raw: String?): String? {
        val trimmed = raw?.trim()
        if (trimmed.isNullOrEmpty()) return null
        val uri = parseServerUri(trimmed, BRIDGE_SCHEMES) ?: return null
        return formatHttpBase(uri, includePath = false)
    }

    fun formatEmulatorOrigin(host: String, port: Int): String {
        val trimmed = host.trim()
        require(trimmed.isNotEmpty()) { "Emulator host must not be empty." }
        require(port in 1..65535) { "Emulator port must be in 1..65535: $port" }
        require(!hasInvalidEmulatorHostChar(trimmed)) {
            "Emulator host contains invalid characters: $host"
        }
        val formattedHost = formatEmulatorHost(host, trimmed)
        val candidate = "http://$formattedHost:$port"
        val parsed = parseHttpUri(candidate)
        val isCleanOrigin = parsed != null &&
            parsed.rawUserInfo == null &&
            parsed.rawPath.isNullOrEmpty() &&
            parsed.rawQuery == null &&
            parsed.rawFragment == null &&
            parsed.port == port
        require(isCleanOrigin) { "Emulator host is not a valid host: $host" }
        return formatHttpBase(parsed!!, includePath = false)
    }

    private fun formatEmulatorHost(rawHost: String, trimmed: String): String {
        val startsBracket = trimmed.startsWith("[")
        val endsBracket = trimmed.endsWith("]")
        require(startsBracket == endsBracket) { "Emulator host has unmatched brackets: $rawHost" }
        if (startsBracket) {
            val inner = trimmed.substring(1, trimmed.length - 1)
            require(inner.isNotEmpty()) { "Emulator host must not be empty." }
            require(tryParseIpv6(inner) != null) {
                "Emulator host must be a valid IPv6 literal without an embedded port: $rawHost"
            }
            return "[$inner]"
        }
        require(!trimmed.contains('[') && !trimmed.contains(']')) {
            "Emulator host contains invalid brackets: $rawHost"
        }
        if (trimmed.contains(':')) {
            require(tryParseIpv6(trimmed) != null) {
                "Emulator host must be a valid IPv6 literal without an embedded port: $rawHost"
            }
            return "[$trimmed]"
        }
        return trimmed
    }

    fun formatLegacyEmulatorOrigin(origin: String): String {
        val trimmed = origin.trim()
        require(trimmed.isNotEmpty() && trimmed.any { it != '/' }) {
            "Emulator origin must not be empty."
        }
        require(
            !trimmed.contains('\\') &&
                !hasAsciiControlChar(trimmed) &&
                !trimmed.any { it.isWhitespace() }
        ) {
            "Emulator origin contains invalid characters: $origin"
        }
        val candidate = if (trimmed.contains("://")) {
            val hasHttpScheme = trimmed.startsWith("http://", ignoreCase = true) ||
                trimmed.startsWith("https://", ignoreCase = true)
            require(hasHttpScheme) { "Emulator origin must use http or https: $origin" }
            trimmed
        } else {
            "http://$trimmed"
        }
        val parsed = parseHttpUri(candidate)
            ?: throw IllegalArgumentException("Emulator origin is not a valid HTTP(S) origin: $origin")
        require(parsed.rawUserInfo == null) { "Emulator origin must not include user info: $origin" }
        require(parsed.rawQuery == null && parsed.rawFragment == null) {
            "Emulator origin must not include a query or fragment: $origin"
        }
        require(parsed.rawPath.orEmpty().trimEnd('/').isEmpty()) {
            "Emulator origin must not include a path: $origin"
        }
        return formatHttpBase(parsed, includePath = false)
    }

    internal fun isLoopbackHost(host: String?): Boolean {
        if (host.isNullOrEmpty()) return false
        if (host.startsWith("[") || host.endsWith("]")) {
            val inner = unwrapBrackets(host) ?: return false
            return isIpv6Loopback(inner)
        }
        val normalized = host.lowercase(Locale.ROOT)
        if (normalized == "127.0.0.1" || normalized == "localhost") {
            return true
        }
        return isIpv6Loopback(normalized)
    }

    private fun isIpv6Loopback(raw: String): Boolean {
        val groups = tryParseIpv6(raw) ?: return false
        for (i in 0 until 7) {
            if (groups[i] != 0) return false
        }
        return groups[7] == 1
    }

    private fun unwrapBrackets(host: String): String? {
        if (host.startsWith("[") || host.endsWith("]")) {
            if (!host.startsWith("[") || !host.endsWith("]")) return null
            return host.substring(1, host.length - 1)
        }
        return host
    }

    private fun parseIpv4Octets(raw: String): IntArray? {
        val parts = raw.split('.')
        if (parts.size != 4) return null
        val octets = IntArray(4)
        for (i in 0 until 4) {
            val part = parts[i]
            if (!IPV4_OCTET.matches(part)) return null
            val value = part.toInt()
            if (value > 255) return null
            octets[i] = value
        }
        return octets
    }

    private fun parseIpv6Groups(segment: String, allowTrailingIpv4: Boolean): List<Int>? {
        if (segment.isEmpty()) return emptyList()
        val tokens = segment.split(':')
        val groups = ArrayList<Int>(8)
        for (index in tokens.indices) {
            val token = tokens[index]
            if (token.isEmpty()) return null
            if (token.contains('.')) {
                if (!allowTrailingIpv4 || index != tokens.lastIndex) return null
                val octets = parseIpv4Octets(token) ?: return null
                groups.add((octets[0] shl 8) or octets[1])
                groups.add((octets[2] shl 8) or octets[3])
            } else {
                if (!IPV6_HEX_GROUP.matches(token)) return null
                groups.add(token.toInt(16))
            }
        }
        return groups
    }

    private fun tryParseIpv6(raw: String): IntArray? {
        if (!raw.contains(':')) return null
        val doubleColon = raw.indexOf("::")
        if (doubleColon == -1) {
            val groups = parseIpv6Groups(raw, allowTrailingIpv4 = true) ?: return null
            if (groups.size != 8) return null
            return groups.toIntArray()
        }
        if (raw.indexOf("::", doubleColon + 2) != -1) return null
        val left = parseIpv6Groups(raw.substring(0, doubleColon), allowTrailingIpv4 = false) ?: return null
        val right = parseIpv6Groups(raw.substring(doubleColon + 2), allowTrailingIpv4 = true) ?: return null
        val missing = 8 - (left.size + right.size)
        if (missing <= 0) return null
        val result = IntArray(8)
        for (i in left.indices) {
            result[i] = left[i]
        }
        for (i in right.indices) {
            result[left.size + missing + i] = right[i]
        }
        return result
    }

    private fun toHttpScheme(scheme: String): String =
        if (scheme == "https" || scheme == "wss") "https" else "http"

    private fun formatOrigin(httpScheme: String, host: String, port: Int): String {
        val lowerHost = host.lowercase(Locale.ROOT)
        val portSuffix = if (port != -1) ":$port" else ""
        return "$httpScheme://$lowerHost$portSuffix"
    }

    private fun formatHttpBase(uri: URI, includePath: Boolean): String {
        val httpScheme = toHttpScheme(uri.scheme.lowercase(Locale.ROOT))
        val origin = formatOrigin(httpScheme, uri.host, uri.port)
        if (!includePath) {
            return origin
        }
        val normalizedPath = uri.rawPath.orEmpty().trimEnd('/')
        return "$origin$normalizedPath"
    }

    private fun parseHttpUri(raw: String): URI? = parseServerUri(raw, HTTP_SCHEMES)

    private fun parseOptionalHttpUri(raw: String?): URI? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        return parseHttpUri(trimmed)
    }

    private fun parseServerUri(raw: String, allowedSchemes: Set<String>): URI? {
        if (raw.isEmpty() || raw.contains('\\') || hasAsciiControlChar(raw)) {
            return null
        }
        val uri = runCatching { URI(raw) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
        if (scheme !in allowedSchemes) {
            return null
        }
        val rawAuthority = uri.rawAuthority
        if (rawAuthority.isNullOrEmpty() || rawAuthority.endsWith(":")) {
            return null
        }
        val serverUri = runCatching { uri.parseServerAuthority() }.getOrNull() ?: return null
        val host = serverUri.host
        if (host.isNullOrEmpty()) {
            return null
        }
        if (host.startsWith("[") || host.endsWith("]")) {
            val inner = unwrapBrackets(host) ?: return null
            if (tryParseIpv6(inner) == null) {
                return null
            }
        }
        val port = serverUri.port
        if (port != -1 && port !in 1..65535) {
            return null
        }
        val normalizedOrigin = formatOrigin(toHttpScheme(scheme), host, port)
        if (normalizedOrigin.toHttpUrlOrNull() == null) {
            return null
        }
        return serverUri
    }

    private fun effectivePort(uri: URI): Int {
        if (uri.port != -1) return uri.port
        return if (uri.scheme.equals("https", ignoreCase = true)) 443 else 80
    }

    private fun sameHost(left: String, right: String): Boolean {
        val leftV6 = unwrapBrackets(left)?.let { tryParseIpv6(it) }
        val rightV6 = unwrapBrackets(right)?.let { tryParseIpv6(it) }
        if (leftV6 != null && rightV6 != null) {
            return leftV6.contentEquals(rightV6)
        }
        return left.lowercase(Locale.ROOT) == right.lowercase(Locale.ROOT)
    }

    private fun sameOrigin(left: URI, right: URI): Boolean {
        val leftHost = left.host ?: return false
        val rightHost = right.host ?: return false
        if (leftHost.isEmpty() || rightHost.isEmpty()) return false
        return left.scheme.equals(right.scheme, ignoreCase = true) &&
            sameHost(leftHost, rightHost) &&
            effectivePort(left) == effectivePort(right)
    }

    private fun isAllowedLocalOrigin(uri: URI, gatewayUri: URI?): Boolean {
        val scheme = uri.scheme?.lowercase(Locale.ROOT)
        if (scheme != "http" && scheme != "https") {
            return false
        }
        if (gatewayUri != null && sameOrigin(uri, gatewayUri)) {
            return true
        }
        return isLoopbackHost(uri.host)
    }

    private fun selectActiveGatewayUri(emulatorOrigin: String?, gatewayOrigin: String?): URI? {
        val trimmedEmulator = emulatorOrigin?.trim().orEmpty()
        if (trimmedEmulator.isNotEmpty()) {
            return parseHttpUri(trimmedEmulator)
        }
        return parseOptionalHttpUri(gatewayOrigin)
    }

    private fun offMachineException(url: String): FirebaseFunctionsException {
        return FirebaseFunctionsException(
            "Pyric refused off-machine callable URL '$url'; only this project's cloudfunctions.net, run.app, and local gateway URLs are served.",
            FirebaseFunctionsException.Code.UNAVAILABLE,
            null
        )
    }

    private fun hasAsciiControlChar(value: String): Boolean =
        value.any { it.code <= 0x1F || it.code == 0x7F }

    private fun hasInvalidEmulatorHostChar(value: String): Boolean =
        value.any { ch ->
            ch.isWhitespace() ||
                ch.code <= 0x1F ||
                ch.code == 0x7F ||
                ch == '/' ||
                ch == '?' ||
                ch == '#' ||
                ch == '@' ||
                ch == '\\' ||
                ch == '%'
        }

    private fun validateCallableName(cleanName: String) {
        require(cleanName.isNotEmpty()) { "Callable function name must not be empty." }
        require(
            !cleanName.contains('?') &&
                !cleanName.contains('#') &&
                !cleanName.contains('\\') &&
                !hasAsciiControlChar(cleanName)
        ) {
            "Callable function name must not contain query, fragment, backslash, or control characters."
        }
        for (segment in cleanName.split('/')) {
            require(segment.lowercase(Locale.ROOT) !in DOT_PATH_SEGMENTS) {
                "Callable function name must not contain dot-segment path traversal."
            }
        }
    }

    private fun validateSinglePathSegment(cleaned: String, fieldName: String) {
        require(cleaned.isNotEmpty()) { "Callable $fieldName must not be empty." }
        require(
            !cleaned.contains('/') &&
                !cleaned.contains('?') &&
                !cleaned.contains('#') &&
                !cleaned.contains('\\') &&
                !hasAsciiControlChar(cleaned)
        ) {
            "Callable $fieldName must not contain slash, query, fragment, backslash, or control characters."
        }
        require(cleaned.lowercase(Locale.ROOT) !in DOT_PATH_SEGMENTS) {
            "Callable $fieldName must not be a dot-segment."
        }
    }

    private fun buildGatewayNamedTarget(
        baseUri: URI,
        cleanProjectId: String,
        cleanRegion: String,
        cleanName: String,
        reportedUrl: String
    ): ResolvedCallableTarget {
        if (cleanProjectId.isEmpty()) {
            throw offMachineException(reportedUrl)
        }
        validateSinglePathSegment(cleanProjectId, "projectId")
        validateSinglePathSegment(cleanRegion, "region")
        val base = formatHttpBase(baseUri, includePath = true)
        val fetchUrl = "$base/$cleanProjectId/$cleanRegion/$cleanName"
        require(fetchUrl.toHttpUrlOrNull() != null) { "Resolved callable URL is invalid: $fetchUrl" }
        return ResolvedCallableTarget(fetchUrl = fetchUrl, reportedUrl = reportedUrl)
    }

    fun resolveNamedTarget(
        projectId: String,
        region: String,
        customDomain: String?,
        name: String,
        gatewayOrigin: String?,
        emulatorOrigin: String? = null
    ): ResolvedCallableTarget {
        val cleanName = name.trim().trimStart('/')
        validateCallableName(cleanName)
        val cleanProjectId = projectId.trim()
        val cleanRegion = region.trim()
        val reportedDefault = "https://$cleanRegion-$cleanProjectId.cloudfunctions.net/$cleanName"

        val trimmedEmulator = emulatorOrigin?.trim().orEmpty()
        if (trimmedEmulator.isNotEmpty()) {
            val emulatorUri = parseHttpUri(trimmedEmulator) ?: throw offMachineException(reportedDefault)
            return buildGatewayNamedTarget(
                baseUri = emulatorUri,
                cleanProjectId = cleanProjectId,
                cleanRegion = cleanRegion,
                cleanName = cleanName,
                reportedUrl = reportedDefault
            )
        }

        if (customDomain != null) {
            val trimmedDomain = customDomain.trim()
            val domainUri = parseHttpUri(trimmedDomain)
                ?: throw offMachineException("${trimmedDomain.trimEnd('/')}/$cleanName")
            val base = formatHttpBase(domainUri, includePath = true)
            val reportedUrl = "$base/$cleanName"
            val gatewayUri = parseOptionalHttpUri(gatewayOrigin)
            if (!isAllowedLocalOrigin(domainUri, gatewayUri) || reportedUrl.toHttpUrlOrNull() == null) {
                throw offMachineException(reportedUrl)
            }
            return ResolvedCallableTarget(fetchUrl = reportedUrl, reportedUrl = reportedUrl)
        }

        val gatewayUri = parseOptionalHttpUri(gatewayOrigin) ?: throw offMachineException(reportedDefault)
        return buildGatewayNamedTarget(
            baseUri = gatewayUri,
            cleanProjectId = cleanProjectId,
            cleanRegion = cleanRegion,
            cleanName = cleanName,
            reportedUrl = reportedDefault
        )
    }

    fun resolveUrlTarget(
        projectId: String,
        region: String,
        url: URL,
        gatewayOrigin: String?,
        emulatorOrigin: String? = null
    ): ResolvedCallableTarget {
        val rawUrl = url.toString()
        val parsed = parseHttpUri(rawUrl) ?: throw offMachineException(rawUrl)
        val activeGatewayUri = selectActiveGatewayUri(emulatorOrigin, gatewayOrigin)
        if (isAllowedLocalOrigin(parsed, activeGatewayUri)) {
            if (rawUrl.toHttpUrlOrNull() == null) {
                throw offMachineException(rawUrl)
            }
            return ResolvedCallableTarget(fetchUrl = rawUrl, reportedUrl = rawUrl)
        }

        if (!parsed.scheme.equals("https", ignoreCase = true) || activeGatewayUri == null) {
            throw offMachineException(rawUrl)
        }
        val base = formatHttpBase(activeGatewayUri, includePath = true)
        val host = parsed.host
        val rawPath = parsed.rawPath.orEmpty()
        val cleanProjectId = projectId.trim()

        val cfMatch = CLOUDFUNCTIONS_HOST.matchEntire(host)
        val pathMatch = SINGLE_SEGMENT_PATH.matchEntire(rawPath)
        if (cfMatch != null && pathMatch != null) {
            val urlRegion = cfMatch.groupValues[1]
            val urlProject = cfMatch.groupValues[2]
            val fnName = pathMatch.groupValues[1]
            if (cleanProjectId.isEmpty() || urlProject == cleanProjectId) {
                return ResolvedCallableTarget(
                    fetchUrl = "$base/$urlProject/$urlRegion/$fnName",
                    reportedUrl = rawUrl
                )
            }
            throw offMachineException(rawUrl)
        }

        val isRootPath = rawPath.isEmpty() || rawPath == "/"
        if (isRootPath && cleanProjectId.isNotEmpty()) {
            val legacyMatch = RUN_APP_LEGACY_HOST.matchEntire(host)
            if (legacyMatch != null) {
                validateSinglePathSegment(cleanProjectId, "projectId")
                val effectiveRegion = region.trim().ifEmpty { DEFAULT_REGION }
                validateSinglePathSegment(effectiveRegion, "region")
                val service = legacyMatch.groupValues[1].lowercase(Locale.ROOT)
                val fetchUrl = "$base/$cleanProjectId/$effectiveRegion/$service$RUN_SERVICE_QUERY"
                require(fetchUrl.toHttpUrlOrNull() != null) { "Resolved callable URL is invalid: $fetchUrl" }
                return ResolvedCallableTarget(fetchUrl = fetchUrl, reportedUrl = rawUrl)
            }
            val regionalMatch = RUN_APP_REGIONAL_HOST.matchEntire(host)
            if (regionalMatch != null) {
                validateSinglePathSegment(cleanProjectId, "projectId")
                val service = regionalMatch.groupValues[1].lowercase(Locale.ROOT)
                val runRegion = regionalMatch.groupValues[2].lowercase(Locale.ROOT)
                val fetchUrl = "$base/$cleanProjectId/$runRegion/$service$RUN_SERVICE_QUERY"
                require(fetchUrl.toHttpUrlOrNull() != null) { "Resolved callable URL is invalid: $fetchUrl" }
                return ResolvedCallableTarget(fetchUrl = fetchUrl, reportedUrl = rawUrl)
            }
        }

        throw offMachineException(rawUrl)
    }
}
