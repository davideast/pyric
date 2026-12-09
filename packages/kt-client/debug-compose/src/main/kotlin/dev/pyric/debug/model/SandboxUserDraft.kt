package dev.pyric.debug.model

/**
 * Thrown while validating, creating, or switching local sandbox FirebaseAuth sessions.
 */
class PyricLocalSignInException(
    message: String,
    cause: Throwable? = null
) : IllegalStateException(message, cause)

/**
 * Parses and validates developer custom claims input (JSON object or newline-delimited `key=value` pairs).
 */
object PyricCustomClaimsParser {
    /**
     * Reserved Firebase Auth JWT claim names rejected by `auth.adminCreateUser`.
     */
    val reservedClaimNames: Set<String> = setOf(
        "acr",
        "amr",
        "at_hash",
        "aud",
        "auth_time",
        "azp",
        "cnf",
        "c_hash",
        "exp",
        "iat",
        "iss",
        "jti",
        "nbf",
        "nonce",
        "sub",
        "firebase"
    )

    /**
     * Validates that no custom claim key collides with a reserved Firebase Auth JWT claim.
     */
    fun validateClaims(claims: Map<String, Any?>) {
        for (key in claims.keys.sorted()) {
            if (key in reservedClaimNames) {
                throw PyricLocalSignInException(
                    "Custom claim '$key' is reserved by Firebase Auth and cannot be set."
                )
            }
        }
    }

    /**
     * Parses a JSON object string (for example `{"hasAccess": true, "role": "admin", "tier": 2}`)
     * into a validated custom-claims map.
     */
    fun parseJsonObject(raw: String): Map<String, Any?> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) {
            return emptyMap()
        }
        val parsed = try {
            StrictJsonParser(trimmed).parseRoot()
        } catch (e: IllegalArgumentException) {
            throw PyricLocalSignInException(
                "Invalid custom claims: ${e.message ?: "Expected a valid JSON object."}",
                e
            )
        }
        @Suppress("UNCHECKED_CAST")
        val map = parsed as? Map<String, Any?>
            ?: throw PyricLocalSignInException(
                "Invalid custom claims: Custom claims must be a JSON object."
            )
        validateClaims(map)
        return map
    }

    /**
     * Parses either a JSON object (`{...}`) or newline-delimited `key=value` lines into
     * a validated custom-claims map.
     */
    fun parseInput(raw: String): Map<String, Any?> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) {
            return emptyMap()
        }
        if (trimmed.startsWith("{")) {
            return parseJsonObject(trimmed)
        }
        val claims = LinkedHashMap<String, Any?>()
        for (rawLine in trimmed.lines()) {
            val line = rawLine.trim()
            if (line.isEmpty()) {
                continue
            }
            val eqIndex = line.indexOf('=')
            if (eqIndex < 0) {
                throw PyricLocalSignInException(
                    "Invalid custom claims: Expected JSON object or 'key=value' lines; could not parse '$line'."
                )
            }
            val key = line.substring(0, eqIndex).trim()
            if (key.isEmpty()) {
                throw PyricLocalSignInException(
                    "Invalid custom claims: Claim key cannot be empty in '$line'."
                )
            }
            val rawValue = line.substring(eqIndex + 1).trim()
            claims[key] = parseScalarOrJsonValue(rawValue)
        }
        validateClaims(claims)
        return claims
    }

    private fun parseScalarOrJsonValue(rawValue: String): Any? {
        return when (rawValue) {
            "true" -> true
            "false" -> false
            "null" -> null
            else -> {
                rawValue.toLongOrNull()?.let { return it }
                rawValue.toDoubleOrNull()?.takeIf { it.isFinite() }?.let { return it }
                if (rawValue.startsWith("[") || rawValue.startsWith("{") || rawValue.startsWith("\"")) {
                    val decoded = runCatching { StrictJsonParser(rawValue).parseRoot() }
                    if (decoded.isSuccess) {
                        return decoded.getOrNull()
                    }
                }
                rawValue
            }
        }
    }

    private class StrictJsonParser(private val src: String) {
        private var pos = 0
        private val len = src.length

        fun parseRoot(): Any? {
            skipWhitespace()
            if (pos >= len) {
                throw IllegalArgumentException("Expected a valid JSON value.")
            }
            val value = parseValue()
            skipWhitespace()
            if (pos < len) {
                throw IllegalArgumentException("Unexpected trailing token at index $pos.")
            }
            return value
        }

        private fun parseValue(): Any? {
            skipWhitespace()
            if (pos >= len) {
                throw IllegalArgumentException("Unexpected end of JSON input.")
            }
            return when (val ch = src[pos]) {
                '{' -> parseObject()
                '[' -> parseArray()
                '"' -> parseString()
                't', 'f' -> parseBoolean()
                'n' -> parseNull()
                '-', in '0'..'9' -> parseNumber()
                else -> throw IllegalArgumentException("Unexpected character '$ch' at index $pos.")
            }
        }

        private fun skipWhitespace() {
            while (pos < len && (src[pos] == ' ' || src[pos] == '\t' || src[pos] == '\n' || src[pos] == '\r')) {
                pos++
            }
        }

        private fun parseObject(): Map<String, Any?> {
            pos++ // '{'
            val map = LinkedHashMap<String, Any?>()
            skipWhitespace()
            if (pos < len && src[pos] == '}') {
                pos++
                return map
            }
            while (pos < len) {
                skipWhitespace()
                val key = parseString()
                skipWhitespace()
                if (pos >= len || src[pos] != ':') {
                    throw IllegalArgumentException("Expected ':' after key '$key' at index $pos.")
                }
                pos++ // ':'
                map[key] = parseValue()
                skipWhitespace()
                if (pos < len && src[pos] == ',') {
                    pos++
                } else if (pos < len && src[pos] == '}') {
                    pos++
                    return map
                } else {
                    throw IllegalArgumentException("Expected ',' or '}' at index $pos.")
                }
            }
            throw IllegalArgumentException("Unterminated JSON object.")
        }

        private fun parseArray(): List<Any?> {
            pos++ // '['
            val list = ArrayList<Any?>()
            skipWhitespace()
            if (pos < len && src[pos] == ']') {
                pos++
                return list
            }
            while (pos < len) {
                list.add(parseValue())
                skipWhitespace()
                if (pos < len && src[pos] == ',') {
                    pos++
                } else if (pos < len && src[pos] == ']') {
                    pos++
                    return list
                } else {
                    throw IllegalArgumentException("Expected ',' or ']' at index $pos.")
                }
            }
            throw IllegalArgumentException("Unterminated JSON array.")
        }

        private fun parseString(): String {
            if (pos >= len || src[pos] != '"') {
                throw IllegalArgumentException("Expected '\"' at index $pos.")
            }
            pos++ // opening quote
            val sb = StringBuilder()
            while (pos < len) {
                val c = src[pos++]
                if (c == '"') {
                    return sb.toString()
                }
                if (c.code < 0x20) {
                    throw IllegalArgumentException("Unescaped control character in string.")
                }
                if (c == '\\') {
                    if (pos >= len) {
                        throw IllegalArgumentException("Unterminated escape sequence.")
                    }
                    when (val esc = src[pos++]) {
                        '"' -> sb.append('"')
                        '\\' -> sb.append('\\')
                        '/' -> sb.append('/')
                        'b' -> sb.append('\b')
                        'f' -> sb.append('\u000C')
                        'n' -> sb.append('\n')
                        'r' -> sb.append('\r')
                        't' -> sb.append('\t')
                        'u' -> {
                            if (pos + 4 > len) {
                                throw IllegalArgumentException("Incomplete unicode escape.")
                            }
                            val hex = src.substring(pos, pos + 4)
                            val codePoint = hex.toIntOrNull(16)
                                ?: throw IllegalArgumentException("Invalid unicode escape '\\u$hex'.")
                            pos += 4
                            sb.append(codePoint.toChar())
                        }
                        else -> throw IllegalArgumentException("Invalid escape '\\$esc'.")
                    }
                } else {
                    sb.append(c)
                }
            }
            throw IllegalArgumentException("Unterminated JSON string.")
        }

        private fun parseBoolean(): Boolean {
            if (src.startsWith("true", pos)) {
                pos += 4
                return true
            }
            if (src.startsWith("false", pos)) {
                pos += 5
                return false
            }
            throw IllegalArgumentException("Invalid boolean literal at index $pos.")
        }

        private fun parseNull(): Any? {
            if (src.startsWith("null", pos)) {
                pos += 4
                return null
            }
            throw IllegalArgumentException("Invalid null literal at index $pos.")
        }

        private fun parseNumber(): Number {
            val start = pos
            if (pos < len && src[pos] == '-') pos++
            val digitsStart = pos
            if (pos >= len || src[pos] !in '0'..'9') {
                throw IllegalArgumentException("Invalid number at index $start.")
            }
            if (src[pos] == '0') {
                pos++
            } else {
                while (pos < len && src[pos] in '0'..'9') pos++
            }
            if (pos == digitsStart) {
                throw IllegalArgumentException("Invalid number at index $start.")
            }
            var isFloating = false
            if (pos < len && src[pos] == '.') {
                isFloating = true
                pos++
                val fracStart = pos
                while (pos < len && src[pos] in '0'..'9') pos++
                if (pos == fracStart) {
                    throw IllegalArgumentException("Expected fractional digits at index $pos.")
                }
            }
            if (pos < len && (src[pos] == 'e' || src[pos] == 'E')) {
                isFloating = true
                pos++
                if (pos < len && (src[pos] == '+' || src[pos] == '-')) pos++
                val expStart = pos
                while (pos < len && src[pos] in '0'..'9') pos++
                if (pos == expStart) {
                    throw IllegalArgumentException("Expected exponent digits at index $pos.")
                }
            }
            val token = src.substring(start, pos)
            return if (isFloating) {
                token.toDoubleOrNull()?.takeIf { it.isFinite() }
                    ?: throw IllegalArgumentException("Invalid floating-point number '$token'.")
            } else {
                token.toLongOrNull()
                    ?: token.toDoubleOrNull()?.takeIf { it.isFinite() }
                    ?: throw IllegalArgumentException("Invalid integer '$token'.")
            }
        }
    }
}

/**
 * Form draft describing a new local sandbox user to create via `auth.adminCreateUser`.
 */
data class SandboxUserDraft(
    val email: String = "",
    val displayName: String = "",
    val password: String = "",
    val uid: String = "",
    val tenantId: String = "",
    val emailVerified: Boolean = false,
    val customClaims: Map<String, Any?> = emptyMap()
) {
    /**
     * Validates this draft and builds the wire request map for `auth.adminCreateUser`.
     */
    fun toCreateUserRequest(): Map<String, Any?> {
        PyricCustomClaimsParser.validateClaims(customClaims)

        val trimmedEmail = email.trim()
        val trimmedDisplayName = displayName.trim()
        val trimmedUid = uid.trim()
        val trimmedTenant = tenantId.trim()

        if (password.isNotEmpty() && trimmedEmail.isEmpty()) {
            throw PyricLocalSignInException(
                "A password requires an email address when creating a local sandbox user."
            )
        }

        val request = LinkedHashMap<String, Any?>()
        if (trimmedUid.isNotEmpty()) {
            request["uid"] = trimmedUid
        }
        if (trimmedEmail.isNotEmpty()) {
            request["email"] = trimmedEmail
        }
        if (trimmedDisplayName.isNotEmpty()) {
            request["displayName"] = trimmedDisplayName
        }
        if (password.isNotEmpty()) {
            request["password"] = password
        }
        if (trimmedTenant.isNotEmpty()) {
            request["tenantId"] = trimmedTenant
        }
        if (emailVerified) {
            request["emailVerified"] = true
        }
        if (customClaims.isNotEmpty()) {
            request["customClaims"] = LinkedHashMap(customClaims)
        }
        return request
    }
}
