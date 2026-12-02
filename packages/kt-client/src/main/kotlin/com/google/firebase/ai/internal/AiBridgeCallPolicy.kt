package com.google.firebase.ai.internal

import com.google.android.gms.tasks.await
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseException
import com.google.firebase.ai.type.APINotConfiguredException
import com.google.firebase.ai.type.FirebaseAIException
import com.google.firebase.ai.type.InvalidAPIKeyException
import com.google.firebase.ai.type.PromptBlockedException
import com.google.firebase.ai.type.QuotaExceededException
import com.google.firebase.ai.type.RequestTimeoutException
import com.google.firebase.ai.type.SerializationException
import com.google.firebase.ai.type.ServerException
import com.google.firebase.ai.type.ServiceDisabledException
import com.google.firebase.ai.type.UnknownException
import com.google.firebase.ai.type.UnsupportedUserLocationException
import com.google.firebase.appcheck.FirebaseAppCheck
import com.google.firebase.firestore.FirebaseFirestoreException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.TimeoutCancellationException

internal data class AiAppCheckClaim(val token: String)

internal object AiBridgeCallPolicy {

    suspend fun resolveAppCheckClaim(
        app: FirebaseApp,
        useLimitedUseTokens: Boolean
    ): AiAppCheckClaim? {
        val provider = app.appCheckTokenProvider ?: return null
        if (!useLimitedUseTokens) {
            val token = try {
                provider.invoke()
            } catch (_: Throwable) {
                FirebaseAppCheck.APP_CHECK_PLACEHOLDER_TOKEN
            } ?: return null
            return AiAppCheckClaim(token)
        }

        return try {
            val minted = FirebaseAppCheck.getInstance(app).getLimitedUseAppCheckToken().await()
            AiAppCheckClaim(minted.token)
        } catch (e: FirebaseException) {
            if (e.message == FirebaseAppCheck.NO_PROVIDER_INSTALLED_MESSAGE) {
                null
            } else {
                AiAppCheckClaim(FirebaseAppCheck.APP_CHECK_PLACEHOLDER_TOKEN)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Throwable) {
            AiAppCheckClaim(FirebaseAppCheck.APP_CHECK_PLACEHOLDER_TOKEN)
        }
    }

    fun mapBridgeException(error: Throwable): FirebaseAIException {
        if (error is TimeoutCancellationException) {
            return RequestTimeoutException(
                error.message ?: "The request failed to complete in the allotted time.",
                error
            )
        }
        if (error is CancellationException) {
            throw error
        }
        if (error is FirebaseAIException) {
            return error
        }
        if (error is FirebaseFirestoreException) {
            val message = error.message ?: "Unknown AI backend error"
            val wireCode = error.wireCode ?: error.code.name
            return classifyWireError(wireCode, message, error.aiEnvelope, error)
        }
        return UnknownException(error.message ?: "Something unexpected happened.", error)
    }

    fun mapStreamError(
        code: String,
        message: String,
        aiEnvelope: Map<String, Any?>?,
        cause: Throwable?
    ): FirebaseAIException {
        if (cause is CancellationException && cause !is TimeoutCancellationException) {
            throw cause
        }
        if (cause is FirebaseAIException) {
            return cause
        }
        return classifyWireError(code, message, aiEnvelope, cause)
    }

    private fun classifyWireError(
        code: String,
        message: String,
        aiEnvelope: Map<String, Any?>?,
        cause: Throwable?
    ): FirebaseAIException {
        val envelopeError = aiEnvelope?.get("error") as? Map<*, *>
        val envelopeStatus = (envelopeError?.get("status") as? String) ?: ""
        val effectiveMessage = (envelopeError?.get("message") as? String)
            ?.takeIf { it.isNotBlank() }
            ?: message

        if (code.equals("SERIALIZATION_ERROR", ignoreCase = true)) {
            return SerializationException(effectiveMessage, cause)
        }
        if (
            code.equals("DEADLINE_EXCEEDED", ignoreCase = true) ||
            code.equals("ai/DEADLINE_EXCEEDED", ignoreCase = true) ||
            code.equals("deadline-exceeded", ignoreCase = true) ||
            envelopeStatus.equals("DEADLINE_EXCEEDED", ignoreCase = true)
        ) {
            return RequestTimeoutException(effectiveMessage, cause)
        }

        val detailReasons = (envelopeError?.get("details") as? List<*>)
            ?.mapNotNull { (it as? Map<*, *>)?.get("reason") as? String }
            .orEmpty()

        if (isInvalidApiKeyError(effectiveMessage, detailReasons)) {
            return InvalidAPIKeyException(effectiveMessage, cause)
        }
        if (isUnsupportedUserLocationError(effectiveMessage, detailReasons)) {
            return UnsupportedUserLocationException(cause)
        }
        if (isQuotaExceededError(code, envelopeStatus, effectiveMessage)) {
            return QuotaExceededException(effectiveMessage, cause)
        }
        if (effectiveMessage.contains("The prompt could not be submitted")) {
            return PromptBlockedException(effectiveMessage, cause)
        }
        if (isApiNotConfiguredError(effectiveMessage, detailReasons)) {
            return APINotConfiguredException(effectiveMessage, cause)
        }
        if (isServiceDisabledError(code, envelopeStatus, effectiveMessage, detailReasons)) {
            return ServiceDisabledException(effectiveMessage, cause)
        }
        return ServerException(effectiveMessage, cause)
    }

    private fun isInvalidApiKeyError(
        message: String,
        detailReasons: List<String>
    ): Boolean =
        message.contains("API key not valid", ignoreCase = true) ||
            message.contains("API_KEY_INVALID", ignoreCase = true) ||
            detailReasons.any { it.equals("API_KEY_INVALID", ignoreCase = true) }

    private fun isUnsupportedUserLocationError(
        message: String,
        detailReasons: List<String>
    ): Boolean =
        message.contains("User location is not supported for the API use.", ignoreCase = true) ||
            detailReasons.any { it.equals("USER_LOCATION_NOT_SUPPORTED", ignoreCase = true) }

    private fun isQuotaExceededError(
        code: String,
        envelopeStatus: String,
        message: String
    ): Boolean =
        code.equals("ai/RESOURCE_EXHAUSTED", ignoreCase = true) ||
            code.equals("RESOURCE_EXHAUSTED", ignoreCase = true) ||
            code.equals("resource-exhausted", ignoreCase = true) ||
            envelopeStatus.equals("RESOURCE_EXHAUSTED", ignoreCase = true) ||
            message.contains("quota", ignoreCase = true)

    private fun isApiNotConfiguredError(
        message: String,
        detailReasons: List<String>
    ): Boolean =
        message.contains("genai config not found", ignoreCase = true) ||
            detailReasons.any { it.equals("API_NOT_CONFIGURED", ignoreCase = true) }

    private fun isServiceDisabledError(
        code: String,
        envelopeStatus: String,
        message: String,
        detailReasons: List<String>
    ): Boolean {
        val isPermissionDenied =
            code.equals("ai/PERMISSION_DENIED", ignoreCase = true) ||
                code.equals("PERMISSION_DENIED", ignoreCase = true) ||
                code.equals("permission-denied", ignoreCase = true) ||
                envelopeStatus.equals("PERMISSION_DENIED", ignoreCase = true)
        return message.contains("SERVICE_DISABLED", ignoreCase = true) ||
            detailReasons.any {
                it.equals("SERVICE_DISABLED", ignoreCase = true) ||
                    it.equals("API_NOT_ENABLED", ignoreCase = true)
            } ||
            (isPermissionDenied && (
                message.contains("has not been used in project", ignoreCase = true) ||
                    message.contains("api has not been enabled", ignoreCase = true)
                ))
    }
}
