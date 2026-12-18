package dev.pyric.bridge

import com.google.firebase.appcheck.FirebaseAppCheck
import kotlinx.coroutines.CancellationException

internal object BridgeAppCheckAttachment {
    private val INTERNAL_METHODS = setOf(
        "sandbox.clock",
        "auth.restorePortSession"
    )
    private val INTERNAL_SUB_TARGETS = setOf(
        "authState",
        "idToken",
        "events",
        "presence"
    )

    suspend fun attachToOpParams(
        method: String,
        params: Map<String, Any?>,
        tokenProvider: (suspend () -> String?)?
    ): Map<String, Any?> {
        if (tokenProvider == null) return params
        // AI ops resolve App Check per FirebaseAI instance (including limited-use and
        // unconfigured-app null claims); generic fallback would bleed standard tokens
        // across apps sharing an explicit bridge.
        if (method.startsWith("appCheck.") || method.startsWith("ai.") || method in INTERNAL_METHODS) {
            return params
        }
        if (params.containsKey("appCheckToken")) return params
        val token = try {
            tokenProvider.invoke()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Throwable) {
            FirebaseAppCheck.APP_CHECK_PLACEHOLDER_TOKEN
        }
        if (token.isNullOrEmpty()) return params
        val copy = LinkedHashMap<String, Any?>(params.size + 1)
        copy.putAll(params)
        copy["appCheckToken"] = token
        return copy
    }

    fun isInternalSubscriptionTarget(target: Any): Boolean =
        target is String && target in INTERNAL_SUB_TARGETS

    suspend fun resolveForSubscription(
        target: Any,
        tokenProvider: (suspend () -> String?)?
    ): String? {
        if (tokenProvider == null) return null
        if (isInternalSubscriptionTarget(target)) return null
        val token = try {
            tokenProvider.invoke()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Throwable) {
            FirebaseAppCheck.APP_CHECK_PLACEHOLDER_TOKEN
        }
        if (token.isNullOrEmpty()) return null
        return token
    }
}
