package com.google.firebase.functions

import java.util.IdentityHashMap

internal class FunctionsSerializer {

    fun encode(value: Any?): Any? = encodeValue(value, null)

    private fun encodeValue(value: Any?, active: IdentityHashMap<Any, Boolean>?): Any? {
        if (value == null) {
            return null
        }
        if (value is Long) {
            return encodeLong(value)
        }
        if (value is Int || value is Short || value is Byte) {
            return (value as Number).toInt()
        }
        if (value is Double) {
            return encodeDouble(value)
        }
        if (value is Float) {
            return encodeFloat(value)
        }
        if (value is Boolean || value is String) {
            return value
        }
        if (value is Map<*, *>) {
            return withActiveContainer(value, active, "Circular reference cannot be encoded in JSON.") { seen ->
                val encoded = LinkedHashMap<String, Any?>(value.size)
                for ((k, v) in value) {
                    require(k is String) { "Object keys must be strings." }
                    encoded[k] = encodeValue(v, seen)
                }
                encoded
            }
        }
        if (value is List<*>) {
            return withActiveContainer(value, active, "Circular reference cannot be encoded in JSON.") { seen ->
                val encoded = ArrayList<Any?>(value.size)
                for (item in value) {
                    encoded.add(encodeValue(item, seen))
                }
                encoded
            }
        }
        if (value is Array<*>) {
            return withActiveContainer(value, active, "Circular reference cannot be encoded in JSON.") { seen ->
                val encoded = ArrayList<Any?>(value.size)
                for (item in value) {
                    encoded.add(encodeValue(item, seen))
                }
                encoded
            }
        }
        if (value is IntArray) {
            return value.map { it }
        }
        if (value is LongArray) {
            return value.map { encodeLong(it) }
        }
        if (value is ShortArray) {
            return value.map { it.toInt() }
        }
        if (value is ByteArray) {
            return value.map { it.toInt() }
        }
        if (value is DoubleArray) {
            return value.map { encodeDouble(it) }
        }
        if (value is FloatArray) {
            return value.map { encodeFloat(it) }
        }
        if (value is BooleanArray) {
            return value.map { it }
        }
        throw IllegalArgumentException("Object cannot be encoded in JSON: ${describeValue(value)}")
    }

    fun decode(raw: Any?): Any? = decodeValue(raw, null)

    private fun decodeValue(raw: Any?, active: IdentityHashMap<Any, Boolean>?): Any? {
        if (raw == null) {
            return null
        }
        if (raw is Double) {
            require(raw.isFinite()) { "Object cannot be decoded from JSON: $raw" }
            return raw
        }
        if (raw is Float) {
            require(raw.isFinite()) { "Object cannot be decoded from JSON: $raw" }
            return raw
        }
        if (raw is Number || raw is String || raw is Boolean) {
            return raw
        }
        if (raw is Map<*, *>) {
            return withActiveContainer(raw, active, "Circular reference cannot be decoded from JSON.") { seen ->
                for (k in raw.keys) {
                    require(k is String) { "Object keys must be strings." }
                }
                if (raw.containsKey("@type")) {
                    val typeUrl = raw["@type"] as? String
                    if (typeUrl == LONG_TYPE || typeUrl == UNSIGNED_LONG_TYPE) {
                        return@withActiveContainer decodeWrappedLong(typeUrl, raw["value"])
                    }
                }
                val result = LinkedHashMap<String, Any?>(raw.size)
                for ((k, v) in raw) {
                    result[k as String] = decodeValue(v, seen)
                }
                result
            }
        }
        if (raw is List<*>) {
            return withActiveContainer(raw, active, "Circular reference cannot be decoded from JSON.") { seen ->
                val result = ArrayList<Any?>(raw.size)
                for (item in raw) {
                    result.add(decodeValue(item, seen))
                }
                result
            }
        }
        throw IllegalArgumentException("Object cannot be decoded from JSON: ${describeValue(raw)}")
    }

    private fun encodeLong(value: Long): Map<String, String> =
        mapOf("@type" to LONG_TYPE, "value" to value.toString())

    private fun encodeDouble(value: Double): Double {
        require(value.isFinite()) { "Object cannot be encoded in JSON: $value" }
        return value
    }

    private fun encodeFloat(value: Float): Double {
        require(value.isFinite()) { "Object cannot be encoded in JSON: $value" }
        return value.toDouble()
    }

    private fun decodeWrappedLong(typeUrl: String, rawValue: Any?): Long {
        val text = when (rawValue) {
            is String -> rawValue
            is Int, is Long, is Short, is Byte -> rawValue.toString()
            null -> throw IllegalArgumentException("Invalid Long format: null")
            else -> throw IllegalArgumentException("Invalid Long format:${describeValue(rawValue)}")
        }
        return try {
            if (typeUrl == UNSIGNED_LONG_TYPE) {
                java.lang.Long.parseUnsignedLong(text)
            } else {
                text.toLong()
            }
        } catch (e: NumberFormatException) {
            throw IllegalArgumentException("Invalid Long format:$text", e)
        }
    }

    private inline fun <T> withActiveContainer(
        container: Any,
        active: IdentityHashMap<Any, Boolean>?,
        cycleMessage: String,
        block: (IdentityHashMap<Any, Boolean>) -> T
    ): T {
        val seen = active ?: IdentityHashMap<Any, Boolean>()
        if (seen.put(container, true) != null) {
            throw IllegalArgumentException(cycleMessage)
        }
        try {
            return block(seen)
        } finally {
            seen.remove(container)
        }
    }

    private fun describeValue(value: Any): String {
        return try {
            value.toString()
        } catch (_: Exception) {
            value.javaClass.name
        } catch (_: StackOverflowError) {
            value.javaClass.name
        }
    }

    companion object {
        const val LONG_TYPE: String = "type.googleapis.com/google.protobuf.Int64Value"
        const val UNSIGNED_LONG_TYPE: String = "type.googleapis.com/google.protobuf.UInt64Value"
    }
}
