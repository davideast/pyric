package dev.pyric.e2e

import com.google.android.gms.tasks.Tasks
import com.google.firebase.Firebase
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.appcheck.AppCheckProvider
import com.google.firebase.appcheck.AppCheckProviderFactory
import com.google.firebase.appcheck.FirebaseAppCheck
import com.google.firebase.appcheck.debug.DebugAppCheckProviderFactory
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.functions.FirebaseFunctions
import com.google.firebase.functions.FirebaseFunctionsException
import com.google.firebase.functions.StreamResponse
import com.google.firebase.functions.functions
import com.google.firebase.functions.getHttpsCallable
import com.google.firebase.functions.getHttpsCallableFromUrl
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.tasks.await
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Assumptions
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.DisplayName
import org.junit.jupiter.api.Test
import java.math.BigDecimal
import java.math.BigInteger
import java.net.URL
import java.time.Instant
import java.util.Date
import java.util.TreeMap
import java.util.UUID
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

private enum class LiveItemKind { DOC }

private data class LiveUnsupportedItem(val id: String)

private class LiveCustomNumber : Number() {
    override fun toByte(): Byte = 0
    override fun toDouble(): Double = Double.NaN
    override fun toFloat(): Float = Float.NaN
    override fun toInt(): Int = 0
    override fun toLong(): Long = 0L
    override fun toShort(): Short = 0
}

private class LiveThrowingToString {
    override fun toString(): String = throw IllegalStateException("boom")
}

class FunctionsLiveHostPayloadValidationTest {
    private lateinit var baseUrl: String
    private lateinit var projectId: String

    @BeforeEach
    fun setUp() {
        val requireLive = System.getenv("PYRIC_REQUIRE_FUNCTIONS_SERIALIZATION_LIVE") == "1"
        val rawBase = System.getenv("PYRIC_TEST_FUNCTIONS_SERIALIZATION_URL")?.trim()
        val rawBridge = System.getenv("PYRIC_LIVE_BRIDGE_URL")?.trim()
        if (rawBase.isNullOrEmpty() || rawBridge.isNullOrEmpty()) {
            if (requireLive) {
                throw IllegalStateException(
                    "PYRIC_REQUIRE_FUNCTIONS_SERIALIZATION_LIVE=1 requires " +
                        "PYRIC_TEST_FUNCTIONS_SERIALIZATION_URL and PYRIC_LIVE_BRIDGE_URL"
                )
            }
            Assumptions.assumeTrue(
                false,
                "Skipping FunctionsLiveHostPayloadValidationTest: PYRIC_TEST_FUNCTIONS_SERIALIZATION_URL is unset"
            )
        }
        baseUrl = rawBase!!.trimEnd('/')
        projectId = System.getenv("PYRIC_LIVE_PROJECT_ID")?.trim().orEmpty().ifEmpty { DEFAULT_PROJECT_ID }
        FirebaseFunctions.clearInstancesForTest()
        FirebaseAuth.clearInstancesForTest()
        FirebaseAppCheck.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()
    }

    @AfterEach
    fun tearDown() {
        FirebaseFunctions.clearInstancesForTest()
        FirebaseAuth.clearInstancesForTest()
        FirebaseAppCheck.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()
    }

    private fun newApp(prefix: String): FirebaseApp =
        FirebaseApp.initializeApp(
            "$prefix-${System.nanoTime()}",
            FirebaseOptions.Builder()
                .setProjectId(projectId)
                .setApiKey("FakeFunctionsLiveKey000000000000")
                .setApplicationId(APP_ID)
                .build()
        )

    private fun expectFunctionsError(label: String, block: () -> Unit): FirebaseFunctionsException {
        val exec = assertThrows(ExecutionException::class.java, block, label)
        val cause = exec.cause
        assertTrue(cause is FirebaseFunctionsException, "$label: expected FirebaseFunctionsException, got $cause")
        return cause as FirebaseFunctionsException
    }

    private fun buildInvalidPayloads(): List<Pair<String, Any?>> {
        val selfList = mutableListOf<Any?>()
        selfList.add(selfList)
        val selfMap = mutableMapOf<String, Any?>()
        selfMap["self"] = selfMap
        val selfArray = arrayOfNulls<Any?>(1)
        selfArray[0] = selfArray
        val mutualMap = mutableMapOf<String, Any?>()
        val mutualList = mutableListOf<Any?>(mutualMap)
        mutualMap["items"] = mutualList
        val mutualArray = arrayOfNulls<Any?>(1)
        val arrayList = mutableListOf<Any?>(mutualArray)
        mutualArray[0] = arrayList
        val cyclicSetHolder = mutableListOf<Any?>()
        val cyclicSet = LinkedHashSet<Any?>()
        cyclicSet.add(cyclicSetHolder)
        cyclicSetHolder.add(cyclicSet)

        return listOf(
            "double-nan" to Double.NaN,
            "double-pos-inf" to Double.POSITIVE_INFINITY,
            "double-neg-inf" to Double.NEGATIVE_INFINITY,
            "float-nan" to Float.NaN,
            "float-pos-inf" to Float.POSITIVE_INFINITY,
            "float-neg-inf" to Float.NEGATIVE_INFINITY,
            "map-double-nan" to mapOf("score" to Double.NaN),
            "list-double-inf" to listOf("items/item-1", Double.POSITIVE_INFINITY),
            "array-double-neg-inf" to arrayOf<Any?>(1, Double.NEGATIVE_INFINITY),
            "map-float-nan" to mapOf("nested" to mapOf("v" to Float.NaN)),
            "list-float-inf" to listOf(Float.POSITIVE_INFINITY),
            "array-float-neg-inf" to arrayOf<Any?>(Float.NEGATIVE_INFINITY),
            "double-array-nan" to doubleArrayOf(1.0, Double.NaN),
            "double-array-pos-inf" to doubleArrayOf(0.0, Double.POSITIVE_INFINITY),
            "double-array-neg-inf" to doubleArrayOf(Double.NEGATIVE_INFINITY),
            "float-array-nan" to floatArrayOf(1.0f, Float.NaN),
            "float-array-pos-inf" to floatArrayOf(0.0f, Float.POSITIVE_INFINITY),
            "float-array-neg-inf" to floatArrayOf(Float.NEGATIVE_INFINITY),
            "key-null" to mapOf<Any?, Any?>(null to "v"),
            "key-int" to mapOf<Any?, Any?>(1 to "v"),
            "key-long" to mapOf<Any?, Any?>(1L to "v"),
            "key-bool" to mapOf<Any?, Any?>(true to "v"),
            "key-nan" to mapOf<Any?, Any?>(Double.NaN to "v"),
            "key-char" to mapOf<Any?, Any?>('k' to "v"),
            "key-any" to mapOf<Any?, Any?>(Any() to "v"),
            "key-list" to mapOf<Any?, Any?>(listOf("k") to "v"),
            "key-nested-int" to mapOf("items" to listOf(mapOf<Any?, Any?>(2 to "v"))),
            "key-tree-map-int" to TreeMap<Int, String>().apply { put(1, "v") },
            "type-char" to 'x',
            "type-char-array" to charArrayOf('x', 'y'),
            "type-set" to setOf("items/item-1"),
            "type-date" to Date(0L),
            "type-instant" to Instant.EPOCH,
            "type-uuid" to UUID(0L, 1L),
            "type-pair" to ("a" to "b"),
            "type-triple" to Triple(1, 2, 3),
            "type-unit" to Unit,
            "type-enum" to LiveItemKind.DOC,
            "type-big-int" to BigInteger.valueOf(42L),
            "type-big-dec" to BigDecimal("1.25"),
            "type-custom-number" to LiveCustomNumber(),
            "type-ulong" to 42uL,
            "type-regex" to Regex("items/.*"),
            "type-data-class" to LiveUnsupportedItem("item-1"),
            "type-nested-data-class" to mapOf("doc" to listOf(LiveUnsupportedItem("doc-1"))),
            "type-any" to Any(),
            "type-throwing-to-string" to LiveThrowingToString(),
            "type-cyclic-set" to cyclicSet,
            "cycle-self-list" to selfList,
            "cycle-self-map" to selfMap,
            "cycle-self-array" to selfArray,
            "cycle-mutual-map-list" to mutualMap,
            "cycle-mutual-array-list" to mutualArray,
            "cycle-nested" to mapOf("outer" to listOf(selfMap)),
        )
    }

    @Test
    @DisplayName("functions-kotlin#non-finite-payload-validation: fails Task with IllegalArgumentException before I/O")
    fun `rejects non-finite floats, non-String map keys, unsupported types, and cycles before dispatch`() = runBlocking {
        // Real DebugAppCheckProviderFactory (host verifies 0 extra limited-use or standard token mints).
        val debugApp = newApp("kt-fn-val-debug")
        FirebaseAppCheck.getInstance(debugApp)
            .installAppCheckProviderFactory(DebugAppCheckProviderFactory.getInstance(), false)
        val debugFn = Firebase.functions(debugApp)
        val sentinelNamed = debugFn.getHttpsCallable("neverCalledSentinel") {
            limitedUseAppCheckTokens = true
        }
        val sentinelStd = debugFn.getHttpsCallable("neverCalledSentinel")
        val sentinelUrl = debugFn.getHttpsCallableFromUrl(
            URL("$baseUrl/$projectId/us-central1/neverCalledSentinel")
        ) {
            limitedUseAppCheckTokens = true
        }

        // Counting custom AppCheckProvider confirms zero provider invocations across all rejections.
        val providerCalls = AtomicInteger(0)
        val countApp = newApp("kt-fn-val-count")
        FirebaseAppCheck.getInstance(countApp).installAppCheckProviderFactory(
            AppCheckProviderFactory {
                AppCheckProvider {
                    providerCalls.incrementAndGet()
                    Tasks.forException(IllegalStateException("should not be invoked"))
                }
            },
            false
        )
        val countRef = FirebaseFunctions.getInstance(countApp).getHttpsCallable("neverCalledSentinel")

        for ((label, payload) in buildInvalidPayloads()) {
            for ((refLabel, ref) in listOf(
                "named-lim" to sentinelNamed,
                "named-std" to sentinelStd,
                "url-lim" to sentinelUrl,
                "counted" to countRef,
            )) {
                val tag = "$refLabel:$label"
                val task = ref.call(payload)
                assertTrue(task.isComplete, tag)
                assertFalse(task.isSuccessful, tag)
                assertTrue(
                    task.exception is IllegalArgumentException,
                    "$tag: expected IllegalArgumentException, got ${task.exception}"
                )
                val exec = assertThrows(ExecutionException::class.java, { Tasks.await(task, 5, TimeUnit.SECONDS) }, tag)
                assertTrue(exec.cause is IllegalArgumentException, tag)
                assertThrows(IllegalArgumentException::class.java, { runBlocking { task.await() } }, "$tag:await")
            }
            assertThrows(
                IllegalArgumentException::class.java,
                { runBlocking { sentinelNamed.stream(payload).toList() } },
                "stream:$label"
            )
        }
        assertEquals(0, providerCalls.get())
        assertNull(FirebaseAuth.existingInstanceOrNull(debugApp))

        // Verify a valid call after rejections still works and server-side non-finite returns map to INTERNAL.
        val plainApp = newApp("kt-fn-val-plain")
        val plainFn = FirebaseFunctions.getInstance(plainApp)
        val badFirst = plainFn.getHttpsCallable("neverCalledSentinel").call(Double.NaN)
        assertTrue(badFirst.exception is IllegalArgumentException)
        @Suppress("UNCHECKED_CAST")
        val okAfter = Tasks.await(
            plainFn.getHttpsCallable("itemsEchoV2").call(mapOf("ok" to true, "floats" to floatArrayOf(1.5f, -2.5f))),
            15,
            TimeUnit.SECONDS
        ).data as Map<String, Any?>
        @Suppress("UNCHECKED_CAST")
        val okData = okAfter["data"] as Map<String, Any?>
        assertEquals(true, okData["ok"])
        assertEquals(listOf(1.5, -2.5), okData["floats"])

        for (target in listOf("itemsEchoV2", "itemsEchoV1")) {
            for (key in listOf("nan", "infinity", "neg-infinity")) {
                val err = expectFunctionsError("$target:$key") {
                    Tasks.await(
                        plainFn.getHttpsCallable(target).call(mapOf("mode" to "return-value", "key" to key)),
                        15,
                        TimeUnit.SECONDS
                    )
                }
                assertEquals(FirebaseFunctionsException.Code.INTERNAL, err.code, "$target:$key")
            }
        }
        println("PYRIC_KT_FUNCTIONS_PAYLOAD_VALIDATION_VERIFIED=1")
    }

    @Test
    @DisplayName("functions-kotlin#int64-wire-serialization: maps malformed wrappers and overflowing JSON numbers to INTERNAL")
    fun `maps malformed 64-bit wrappers and overflowing JSON responses to INTERNAL`() = runBlocking {
        val app = newApp("kt-fn-decode-val")
        val fn = Firebase.functions(app)

        val malformedCases = listOf(
            "int64-missing-value",
            "int64-null-value",
            "int64-bool-value",
            "int64-double-value",
            "int64-list-value",
            "int64-map-value",
            "int64-empty",
            "int64-abc",
            "int64-decimal",
            "int64-exp",
            "int64-hex",
            "int64-lead-space",
            "int64-trail-space",
            "int64-nan",
            "int64-inf",
            "int64-neg-inf",
            "int64-overflow",
            "int64-underflow",
            "uint64-missing-value",
            "uint64-null-value",
            "uint64-empty",
            "uint64-abc",
            "uint64-neg-zero",
            "uint64-neg-one",
            "uint64-overflow",
        )
        for (caseName in malformedCases) {
            val err = expectFunctionsError("v2:$caseName") {
                Tasks.await(
                    fn.getHttpsCallable("itemsEchoV2").call(
                        mapOf("mode" to "return-single-wrapper", "caseName" to caseName)
                    ),
                    15,
                    TimeUnit.SECONDS
                )
            }
            assertEquals(FirebaseFunctionsException.Code.INTERNAL, err.code, caseName)
            assertEquals("Response contains an invalid value.", err.message, caseName)
            assertNull(err.details, caseName)
            assertTrue(err.cause is IllegalArgumentException, caseName)
        }

        val v1Err = expectFunctionsError("v1:int64-abc") {
            Tasks.await(
                fn.getHttpsCallable("itemsEchoV1").call(
                    mapOf("mode" to "return-single-wrapper", "caseName" to "int64-abc")
                ),
                15,
                TimeUnit.SECONDS
            )
        }
        assertEquals(FirebaseFunctionsException.Code.INTERNAL, v1Err.code)
        assertEquals("Response contains an invalid value.", v1Err.message)
        assertTrue(v1Err.cause is IllegalArgumentException)

        for (caseName in listOf(
            "data-bad-int64",
            "overflow-pos-inf",
            "overflow-neg-inf",
            "overflow-nested",
            "overflow-huge-int",
        )) {
            val err = expectFunctionsError("raw:$caseName") {
                Tasks.await(
                    fn.getHttpsCallable("itemsRawEnvelope").call(mapOf("caseName" to caseName)),
                    15,
                    TimeUnit.SECONDS
                )
            }
            assertEquals(FirebaseFunctionsException.Code.INTERNAL, err.code, caseName)
            assertEquals("Response contains an invalid value.", err.message, caseName)
            assertNull(err.details, caseName)
            assertTrue(err.cause is IllegalArgumentException, caseName)
        }

        // Malformed HttpsError.details maps to INTERNAL with null details.
        for (caseName in listOf("int64-abc", "int64-overflow", "uint64-neg-zero", "uint64-overflow")) {
            val err = expectFunctionsError("details:$caseName") {
                Tasks.await(
                    fn.getHttpsCallable("itemsEchoV2").call(
                        mapOf("mode" to "throw-wrapper-details", "caseName" to caseName)
                    ),
                    15,
                    TimeUnit.SECONDS
                )
            }
            assertEquals(FirebaseFunctionsException.Code.INTERNAL, err.code, "details:$caseName")
            assertEquals("INTERNAL", err.message, "details:$caseName")
            assertNull(err.details, "details:$caseName")
        }
        for (caseName in listOf("overflow-error-details", "error-ok-bad-details-200")) {
            val err = expectFunctionsError("raw-details:$caseName") {
                Tasks.await(
                    fn.getHttpsCallable("itemsRawEnvelope").call(mapOf("caseName" to caseName)),
                    15,
                    TimeUnit.SECONDS
                )
            }
            assertEquals(FirebaseFunctionsException.Code.INTERNAL, err.code, caseName)
            assertEquals("INTERNAL", err.message, caseName)
            assertNull(err.details, caseName)
        }

        // Malformed SSE message/result and error-details frames close with Code.INTERNAL.
        val badChunkErr = assertThrows(FirebaseFunctionsException::class.java) {
            runBlocking {
                fn.getHttpsCallable("itemsStreamV2")
                    .stream(mapOf("kind" to "bad-chunk", "caseName" to "int64-abc"))
                    .toList()
            }
        }
        assertEquals(FirebaseFunctionsException.Code.INTERNAL, badChunkErr.code)
        assertEquals("Response contains an invalid value.", badChunkErr.message)
        assertTrue(badChunkErr.cause is IllegalArgumentException)

        val partial = mutableListOf<Any?>()
        val badResultErr = assertThrows(FirebaseFunctionsException::class.java) {
            runBlocking {
                fn.getHttpsCallable("itemsStreamV2")
                    .stream(mapOf("kind" to "bad-result", "caseName" to "uint64-overflow"))
                    .collect { item ->
                        if (item is StreamResponse.Message) {
                            partial.add(item.message.data)
                        }
                    }
            }
        }
        assertEquals(listOf<Any?>("before-bad"), partial)
        assertEquals(FirebaseFunctionsException.Code.INTERNAL, badResultErr.code)
        assertEquals("Response contains an invalid value.", badResultErr.message)

        for (caseName in listOf("sse-overflow-chunk", "sse-overflow-result", "sse-bad-error-details")) {
            val sseErr = assertThrows(FirebaseFunctionsException::class.java, {
                runBlocking {
                    fn.getHttpsCallable("itemsRawEnvelope")
                        .stream(mapOf("caseName" to caseName))
                        .toList()
                }
            }, caseName)
            assertEquals(FirebaseFunctionsException.Code.INTERNAL, sseErr.code, caseName)
        }

        // Inbound unknown @type and malformed Int64Value are rejected by firebase-functions with 500 INTERNAL.
        for (payload in listOf(
            mapOf("@type" to "type.googleapis.com/unknown.Item", "value" to "1"),
            mapOf("@type" to "type.googleapis.com/google.protobuf.Int64Value", "value" to "abc"),
        )) {
            val err = expectFunctionsError("inbound:$payload") {
                Tasks.await(fn.getHttpsCallable("itemsEchoV2").call(payload), 15, TimeUnit.SECONDS)
            }
            assertEquals(FirebaseFunctionsException.Code.INTERNAL, err.code)
        }
        println("PYRIC_KT_FUNCTIONS_DECODE_VALIDATION_VERIFIED=1")
    }

    companion object {
        private const val DEFAULT_PROJECT_ID = "demo-kotlin-functions-ser"
        private const val APP_ID = "1:000000000000:android:0000000000000002"
    }
}
