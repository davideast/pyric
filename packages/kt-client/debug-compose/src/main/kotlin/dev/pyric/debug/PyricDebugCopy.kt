package dev.pyric.debug

import com.google.firebase.auth.FirebaseUser
import dev.pyric.codecs.JsonCodec
import dev.pyric.debug.model.SandboxUser

/**
 * Deterministic display representation of a single custom claim entry.
 */
data class PyricClaimBadge(
    val key: String,
    val value: String
) {
    val formatted: String
        get() = "$key: $value"
}

/**
 * Centralized user-facing copy and pure formatting helpers shared across debug Compose views and tests.
 */
object PyricDebugCopy {
    const val ADMIN_BYPASS_SUBTITLE =
        "Bypasses Firestore and Realtime Database Security Rules"

    const val EMPTY_DENIALS_SUBTITLE =
        "PERMISSION_DENIED responses from Firestore and Realtime Database security rules will appear here with rule citations and data diffs."

    const val SIGNED_OUT_SESSION_LABEL = "Signed Out"

    const val EMPTY_USERS_HINT =
        "No sandbox users found. Create a local account below or in Pyric Studio."

    /**
     * Standard Firebase JWT/ID-token fields omitted when rendering developer custom claim badges.
     */
    val STANDARD_TOKEN_CLAIM_KEYS: Set<String> = setOf(
        "aud",
        "auth_time",
        "email",
        "email_verified",
        "exp",
        "firebase",
        "iat",
        "iss",
        "name",
        "nonce",
        "phone_number",
        "picture",
        "provider_id",
        "sub",
        "uid",
        "user_id"
    )

    fun sessionPrimaryLabel(user: FirebaseUser?): String {
        if (user == null) return SIGNED_OUT_SESSION_LABEL
        return user.displayName?.takeIf { it.isNotBlank() }
            ?: user.email?.takeIf { it.isNotBlank() }
            ?: user.uid
    }

    fun userPrimaryLabel(user: SandboxUser): String {
        return user.displayName?.takeIf { it.isNotBlank() }
            ?: user.email?.takeIf { it.isNotBlank() }
            ?: user.uid
    }

    fun userInitials(
        displayName: String?,
        email: String?,
        uid: String,
        isAnonymous: Boolean = false
    ): String {
        if (!displayName.isNullOrBlank()) {
            val parts = displayName.trim().split("\\s+".toRegex())
            return if (parts.size >= 2) {
                "${parts[0].first().uppercase()}${parts[1].first().uppercase()}"
            } else {
                parts[0].take(2).uppercase()
            }
        }
        if (!email.isNullOrBlank()) {
            return email.take(2).uppercase()
        }
        return if (isAnonymous) "?" else uid.take(2).uppercase()
    }

    fun sortedClaimBadges(
        claims: Map<String, Any?>,
        excludingStandardClaims: Boolean = false,
        limit: Int? = null
    ): List<PyricClaimBadge> {
        val sortedKeys = claims.keys
            .asSequence()
            .filter { key -> !excludingStandardClaims || key !in STANDARD_TOKEN_CLAIM_KEYS }
            .sorted()
            .let { seq ->
                if (limit != null && limit >= 0) seq.take(limit) else seq
            }
            .toList()
        return sortedKeys.map { key ->
            PyricClaimBadge(key = key, value = formatClaimValue(claims[key]))
        }
    }

    fun filterUsers(
        users: List<SandboxUser>,
        query: String
    ): List<SandboxUser> {
        val trimmed = query.trim()
        if (trimmed.isEmpty()) {
            return users
        }
        val lower = trimmed.lowercase()
        return users.filter { user ->
            user.uid.lowercase().contains(lower) ||
                (user.email?.lowercase()?.contains(lower) == true) ||
                (user.displayName?.lowercase()?.contains(lower) == true) ||
                (user.tenantId?.lowercase()?.contains(lower) == true) ||
                (user.role?.lowercase()?.contains(lower) == true) ||
                user.customClaims.any { (key, value) ->
                    key.lowercase().contains(lower) ||
                        formatClaimValue(value).lowercase().contains(lower)
                }
        }
    }

    internal fun formatClaimValue(value: Any?): String = when (value) {
        null -> "null"
        is String -> value
        is Boolean -> if (value) "true" else "false"
        is Number -> value.toString()
        is Map<*, *>, is List<*>, is Array<*> -> JsonCodec.encodeToString(value)
        else -> value.toString()
    }
}
