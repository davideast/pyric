package com.google.firebase.firestore

import com.google.firebase.FirebaseException

/**
 * Structured exception mirroring Firebase Android SDK's [FirebaseFirestoreException].
 */
open class FirebaseFirestoreException @JvmOverloads constructor(
    message: String,
    val code: Code,
    cause: Throwable? = null,
    val denialContext: Any? = null,
    val wireCode: String? = null,
    val aiEnvelope: Map<String, Any?>? = null
) : FirebaseException(message.ifEmpty { code.name }) {

    init {
        if (cause != null) {
            initCause(cause)
        }
    }

    enum class Code(val value: Int) {
        OK(0),
        CANCELLED(1),
        UNKNOWN(2),
        INVALID_ARGUMENT(3),
        DEADLINE_EXCEEDED(4),
        NOT_FOUND(5),
        ALREADY_EXISTS(6),
        PERMISSION_DENIED(7),
        RESOURCE_EXHAUSTED(8),
        FAILED_PRECONDITION(9),
        ABORTED(10),
        OUT_OF_RANGE(11),
        UNIMPLEMENTED(12),
        INTERNAL(13),
        UNAVAILABLE(14),
        DATA_LOSS(15),
        UNAUTHENTICATED(16);

        fun value(): Int = value

        companion object {
            @JvmStatic
            fun fromValue(statusCode: Int): Code =
                entries.firstOrNull { it.value == statusCode } ?: UNKNOWN

            fun fromWireCode(wireCode: String?): Code {
                val trimmed = wireCode?.trim()?.lowercase() ?: return UNKNOWN
                val stripped = when {
                    trimmed.startsWith("database/") -> trimmed.removePrefix("database/")
                    trimmed.startsWith("firestore/") -> trimmed.removePrefix("firestore/")
                    else -> trimmed
                }
                return when (stripped.replace('_', '-')) {
                    "cancelled", "canceled" -> CANCELLED
                    "invalid-argument" -> INVALID_ARGUMENT
                    "deadline-exceeded" -> DEADLINE_EXCEEDED
                    "not-found" -> NOT_FOUND
                    "already-exists" -> ALREADY_EXISTS
                    "permission-denied" -> PERMISSION_DENIED
                    "resource-exhausted" -> RESOURCE_EXHAUSTED
                    "failed-precondition" -> FAILED_PRECONDITION
                    "aborted" -> ABORTED
                    "out-of-range" -> OUT_OF_RANGE
                    "unimplemented" -> UNIMPLEMENTED
                    "internal" -> INTERNAL
                    "unavailable" -> UNAVAILABLE
                    "data-loss" -> DATA_LOSS
                    "unauthenticated" -> UNAUTHENTICATED
                    else -> UNKNOWN
                }
            }
        }
    }

    override fun toString(): String {
        // Keep structured denialContext on the property rather than dumping the
        // full expression trace into user-facing exception strings.
        return "FirebaseFirestoreException($code): $message"
    }
}
