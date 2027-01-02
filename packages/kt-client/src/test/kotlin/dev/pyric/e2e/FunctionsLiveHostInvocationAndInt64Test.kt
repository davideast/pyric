package dev.pyric.e2e

import com.google.android.gms.tasks.Tasks
import com.google.firebase.Firebase
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.appcheck.FirebaseAppCheck
import com.google.firebase.appcheck.debug.DebugAppCheckProviderFactory
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.functions.FirebaseFunctions
import com.google.firebase.functions.FirebaseFunctionsException
import com.google.firebase.functions.HttpsCallableOptions
import com.google.firebase.functions.HttpsCallableResult
import com.google.firebase.functions.StreamResponse
import com.google.firebase.functions.functions
import com.google.firebase.functions.getHttpsCallable
import dev.pyric.bridge.PyricBridgeClient
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.tasks.await
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Assumptions
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.DisplayName
import org.junit.jupiter.api.Test
import java.lang.reflect.Modifier
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit

class FunctionsLiveHostInvocationAndInt64Test {
    private lateinit var baseUrl: String
    private lateinit var bridgeUrl: String
    private lateinit var projectId: String
    private val bridges = mutableListOf<PyricBridgeClient>()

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
                "Skipping FunctionsLiveHostInvocationAndInt64Test: PYRIC_TEST_FUNCTIONS_SERIALIZATION_URL is unset"
            )
        }
        baseUrl = rawBase!!.trimEnd('/')
        bridgeUrl = rawBridge!!
        projectId = System.getenv("PYRIC_LIVE_PROJECT_ID")?.trim().orEmpty().ifEmpty { DEFAULT_PROJECT_ID }
        FirebaseFunctions.clearInstancesForTest()
        FirebaseAuth.clearInstancesForTest()
        FirebaseAppCheck.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()
    }

    @AfterEach
    fun tearDown() {
        for (bridge in bridges) {
            runCatching { bridge.terminate() }
        }
        bridges.clear()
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

    @Suppress("UNCHECKED_CAST")
    private fun asMap(value: Any?): Map<String, Any?> = value as Map<String, Any?>

    private fun awaitCall(
        fn: FirebaseFunctions,
        name: String,
        data: Any?,
        options: HttpsCallableOptions? = null
    ): HttpsCallableResult {
        val ref = if (options == null) fn.getHttpsCallable(name) else fn.getHttpsCallable(name, options)
        return Tasks.await(ref.call(data), 15, TimeUnit.SECONDS)
    }

    private fun expectFunctionsError(block: () -> Unit): FirebaseFunctionsException {
        val exec = assertThrows(ExecutionException::class.java, block)
        val cause = exec.cause
        assertTrue(cause is FirebaseFunctionsException, "Expected FirebaseFunctionsException, got $cause")
        return cause as FirebaseFunctionsException
    }

    @Test
    @DisplayName("functions-kotlin#named-callable-v2-and-v1: v2, v1, grouped, regional, options, and envelopes")
    fun `invokes v2 and v1 named callables and unwraps result and data envelopes`() = runBlocking {
        // Derived directly from PYRIC_LIVE_BRIDGE_URL (PYRIC_FUNCTIONS_BASE_URL is unset).
        val app = newApp("kt-fn-named")
        val fn = Firebase.functions(app)
        val euFn = Firebase.functions(app, "europe-west1")

        val noArg = asMap(Tasks.await(fn.getHttpsCallable("itemsEchoV2").call(), 15, TimeUnit.SECONDS).data)
        assertEquals("v2", noArg["version"])
        assertEquals("us-central1", noArg["region"])
        assertEquals("null", noArg["dataType"])
        assertNull(noArg["data"])
        assertEquals("POST", noArg["method"])
        assertEquals("application/json; charset=utf-8", noArg["contentType"])
        assertEquals("""{"data":null}""", noArg["rawBodyText"])
        assertEquals(false, noArg["hasAcceptEventStream"])

        val explicitNull = asMap(fn.getHttpsCallable("itemsEchoV1").call(null).await().data)
        assertEquals("v1", explicitNull["version"])
        assertNull(explicitNull["data"])
        assertEquals("""{"data":null}""", explicitNull["rawBodyText"])

        val grouped = asMap(awaitCall(fn, "items-echo", mapOf("id" to "items/item-1")).data)
        assertEquals("v2-grouped", grouped["version"])
        val groupedSlash = asMap(awaitCall(fn, " /items-echo ", mapOf("id" to "items/item-2")).data)
        assertEquals("v2-grouped", groupedSlash["version"])
        val underscored = asMap(awaitCall(fn, "items_underscore_v2", "docs/doc-1").data)
        assertEquals("v2-underscore", underscored["version"])
        val regionalV2 = asMap(awaitCall(euFn, "regionalItemsV2", null).data)
        assertEquals("v2", regionalV2["version"])
        assertEquals("europe-west1", regionalV2["region"])
        val regionalV1 = asMap(awaitCall(euFn, "regionalItemsV1", null).data)
        assertEquals("v1", regionalV1["version"])
        assertEquals("europe-west1", regionalV1["region"])

        // Shared bridge client origin derivation, repeated trailing-slash stripping, and custom-domain path.
        val bridgeApp = newApp("kt-fn-bridge-origin")
        val bridge = PyricBridgeClient(url = bridgeUrl)
        bridges.add(bridge)
        bridgeApp.getOrCreateBridgeClient(bridge)
        val viaBridge = asMap(awaitCall(FirebaseFunctions.getInstance(bridgeApp), "itemsEchoV2", "via-bridge").data)
        assertEquals("via-bridge", viaBridge["data"])

        val prevProp = System.getProperty("pyric.functions.url")
        System.setProperty("pyric.functions.url", "$baseUrl///")
        try {
            val slashApp = newApp("kt-fn-slash")
            val viaSlash = asMap(awaitCall(FirebaseFunctions.getInstance(slashApp), "itemsEchoV2", "via-slash").data)
            assertEquals("via-slash", viaSlash["data"])
        } finally {
            if (prevProp == null) {
                System.clearProperty("pyric.functions.url")
            } else {
                System.setProperty("pyric.functions.url", prevProp)
            }
        }

        val customFn = FirebaseFunctions.getInstance(app, "$baseUrl/$projectId///")
        val viaCustom = asMap(awaitCall(customFn, "us-central1/itemsEchoV2", "via-custom").data)
        assertEquals("via-custom", viaCustom["data"])

        // Scalars, finite float boundaries, control characters, and multi-byte UTF-8.
        val controls = "\u0000\b\u000C\n\r\t\"\\"
        val utf8 = "caf\u00e9 \uD83D\uDE80"
        val scalarPayload = linkedMapOf<String, Any?>(
            "boolTrue" to true,
            "boolFalse" to false,
            "intVal" to 42,
            "shortVal" to 12.toShort(),
            "byteVal" to (-7).toByte(),
            "negZeroD" to -0.0,
            "negZeroF" to -0.0f,
            "minD" to Double.MIN_VALUE,
            "maxD" to Double.MAX_VALUE,
            "negMaxD" to -Double.MAX_VALUE,
            "minF" to Float.MIN_VALUE,
            "maxF" to Float.MAX_VALUE,
            "e20" to 1e20,
            "negE20" to -1e20,
            "e25" to 1e25,
            "empty" to "",
            "controls" to controls,
            "utf8" to utf8,
        )
        val scalarReport = asMap(awaitCall(fn, "itemsEchoV2", scalarPayload).data)
        val scalarEcho = asMap(scalarReport["data"])
        assertEquals(true, scalarEcho["boolTrue"])
        assertEquals(false, scalarEcho["boolFalse"])
        assertEquals(42, scalarEcho["intVal"])
        assertEquals(12, scalarEcho["shortVal"])
        assertEquals(-7, scalarEcho["byteVal"])
        assertEquals(0, (scalarEcho["negZeroD"] as Number).toInt())
        assertEquals(0, (scalarEcho["negZeroF"] as Number).toInt())
        assertEquals(Double.MIN_VALUE, scalarEcho["minD"])
        assertEquals(Double.MAX_VALUE, scalarEcho["maxD"])
        assertEquals(-Double.MAX_VALUE, scalarEcho["negMaxD"])
        assertEquals(Float.MIN_VALUE.toDouble(), scalarEcho["minF"])
        assertEquals(Float.MAX_VALUE.toDouble(), scalarEcho["maxF"])
        assertEquals(1e20, scalarEcho["e20"])
        assertEquals(-1e20, scalarEcho["negE20"])
        assertEquals(1e25, scalarEcho["e25"])
        assertEquals("", scalarEcho["empty"])
        assertEquals(controls, scalarEcho["controls"])
        assertEquals(utf8, scalarEcho["utf8"])
        assertEquals(
            scalarReport["rawBodyByteLength"].toString(),
            scalarReport["contentLength"]
        )

        // Return-value matrix across v2 and v1.
        val expectedReturns = listOf<Pair<String, Any?>>(
            "undefined" to null,
            "null" to null,
            "true" to true,
            "false" to false,
            "zero" to 0,
            "neg-zero" to 0,
            "int" to 42,
            "double" to 3.5,
            "empty-string" to "",
            "string" to "items/item-1",
            "utf8" to utf8,
            "list" to listOf("items/item-1", 2, true, null, mapOf("doc" to "docs/doc-1")),
            "nested" to mapOf("user" to "users/user-1", "items" to listOf(1, "two", false, null), "inner" to mapOf("count" to 7)),
            "date" to emptyMap<String, Any?>(),
        )
        for (target in listOf("itemsEchoV2", "itemsEchoV1")) {
            for ((key, expected) in expectedReturns) {
                val res = awaitCall(fn, target, mapOf("mode" to "return-value", "key" to key))
                assertEquals(expected, res.data, "$target:$key")
            }
        }

        // HttpsCallableResult equality and JVM ABI (public data field + getData()).
        val sampleRes = awaitCall(
            fn,
            "itemsEchoV2",
            mapOf("mode" to "return-value", "key" to "string"),
            HttpsCallableOptions.Builder().setLimitedUseAppCheckTokens(false).build()
        )
        assertEquals(HttpsCallableResult("items/item-1"), sampleRes)
        assertEquals(HttpsCallableResult("items/item-1").hashCode(), sampleRes.hashCode())
        assertNotEquals(HttpsCallableResult("items/item-2"), sampleRes)
        assertEquals("HttpsCallableResult(data=items/item-1)", sampleRes.toString())
        val dataField = HttpsCallableResult::class.java.getField("data")
        assertTrue(Modifier.isPublic(dataField.modifiers))
        assertEquals("items/item-1", dataField.get(sampleRes))
        assertEquals("items/item-1", HttpsCallableResult::class.java.getMethod("getData").invoke(sampleRes))

        // HttpsCallableOptions limitedUseAppCheckTokens via Builder and Kotlin DSL (exactly 2 mints).
        val consumeApp = newApp("kt-fn-consume")
        FirebaseAppCheck.getInstance(consumeApp)
            .installAppCheckProviderFactory(DebugAppCheckProviderFactory.getInstance(), false)
        val consumeFn = FirebaseFunctions.getInstance(consumeApp)
        val builderConsume = asMap(
            awaitCall(
                consumeFn,
                "itemsConsumeV2",
                "builder",
                HttpsCallableOptions.Builder().setLimitedUseAppCheckTokens(true).build()
            ).data
        )
        val dslConsume = asMap(
            Tasks.await(
                consumeFn.getHttpsCallable("itemsConsumeV2") { limitedUseAppCheckTokens = true }.call("dsl"),
                15,
                TimeUnit.SECONDS
            ).data
        )
        assertEquals(true, builderConsume["appPresent"])
        assertEquals(false, builderConsume["appAlreadyConsumed"])
        assertEquals(true, dslConsume["appPresent"])
        assertEquals(false, dslConsume["appAlreadyConsumed"])

        // Raw response envelopes served by a real onRequest handler through FunctionsHttpGateway.
        val dataEnv = asMap(awaitCall(fn, "itemsRawEnvelope", mapOf("caseName" to "data-envelope")).data)
        assertEquals("data", dataEnv["envelope"])
        assertEquals("items/item-1", dataEnv["item"])
        assertEquals(9007199254740993L, dataEnv["big"])
        assertEquals(-1L, dataEnv["ubig"])
        assertEquals(ULong.MAX_VALUE, (dataEnv["ubig"] as Long).toULong())

        assertNull(awaitCall(fn, "itemsRawEnvelope", mapOf("caseName" to "data-null")).data)
        assertNull(awaitCall(fn, "itemsRawEnvelope", mapOf("caseName" to "result-null")).data)
        assertEquals("from-data", awaitCall(fn, "itemsRawEnvelope", mapOf("caseName" to "data-and-result")).data)
        assertNull(awaitCall(fn, "itemsRawEnvelope", mapOf("caseName" to "data-null-and-result")).data)

        val gzipRes = asMap(awaitCall(fn, "itemsRawEnvelope", mapOf("caseName" to "gzip-result")).data)
        assertEquals(true, gzipRes["compressed"])
        assertEquals(Long.MAX_VALUE, gzipRes["big"])

        val errWithResult = expectFunctionsError {
            awaitCall(fn, "itemsRawEnvelope", mapOf("caseName" to "error-with-result-200"))
        }
        assertEquals(FirebaseFunctionsException.Code.INVALID_ARGUMENT, errWithResult.code)
        assertEquals("rejected", errWithResult.message)
        assertEquals("accepted", awaitCall(fn, "itemsRawEnvelope", mapOf("caseName" to "error-ok-with-result-200")).data)

        for (caseName in listOf("missing-envelope", "other-key", "error-ok-no-result-200")) {
            val err = expectFunctionsError {
                awaitCall(fn, "itemsRawEnvelope", mapOf("caseName" to caseName))
            }
            assertEquals(FirebaseFunctionsException.Code.INTERNAL, err.code, caseName)
            assertEquals("Response is missing data field.", err.message, caseName)
            assertNull(err.details, caseName)
        }

        for (caseName in listOf(
            "json-array", "json-string", "json-null", "malformed-json", "trailing-json", "empty-200", "no-content-204"
        )) {
            val err = expectFunctionsError {
                awaitCall(fn, "itemsRawEnvelope", mapOf("caseName" to caseName))
            }
            assertEquals(FirebaseFunctionsException.Code.INTERNAL, err.code, caseName)
            assertEquals("Response is not valid JSON object.", err.message, caseName)
            assertNull(err.details, caseName)
        }

        val notFound = expectFunctionsError { awaitCall(fn, "doesNotExist", null) }
        assertEquals(FirebaseFunctionsException.Code.NOT_FOUND, notFound.code)
        assertNull(FirebaseAuth.existingInstanceOrNull(app))
        println("PYRIC_KT_FUNCTIONS_NAMED_CALLABLE_VERIFIED=1")
    }

    @Test
    @DisplayName("functions-kotlin#named-callable-v2-and-v1: rejects traversal, query, fragment, backslash, and control names")
    fun `rejects invalid callable names before token lookup or HTTP dispatch`() {
        val app = newApp("kt-fn-name-guard")
        FirebaseAppCheck.getInstance(app)
            .installAppCheckProviderFactory(DebugAppCheckProviderFactory.getInstance(), false)
        val fn = FirebaseFunctions.getInstance(app)

        val badNames = listOf(
            "", "   ", "/", "///", ".", "..", "%2e", "%2E", "%2e.", ".%2e", "%2e%2e",
            "../europe-west1/regionalItemsV2",
            "%2e%2e/europe-west1/regionalItemsV2",
            "../../__pyric/health",
            "items/../neverCalledSentinel",
            "itemsechov2?__pyric_run_service=1",
            "neverCalledSentinel?a=1",
            "neverCalledSentinel#frag",
            "..\\europe-west1\\regionalItemsV2",
            "neverCalledSentinel\\sub",
            "..\n/europe-west1/regionalItemsV2",
            "neverCalled\u0000Sentinel",
            "neverCalled\u007fSentinel",
        )
        for (name in badNames) {
            val ref = fn.getHttpsCallable(name) { limitedUseAppCheckTokens = true }
            val task = ref.call(mapOf("id" to "items/item-1"))
            assertTrue(task.isComplete, "expected immediate failure for '$name'")
            assertFalse(task.isSuccessful, "expected failed task for '$name'")
            assertTrue(
                task.exception is IllegalArgumentException,
                "expected IllegalArgumentException for '$name', got ${task.exception}"
            )
            val exec = assertThrows(ExecutionException::class.java, { Tasks.await(task, 5, TimeUnit.SECONDS) }, name)
            assertTrue(exec.cause is IllegalArgumentException, name)
            assertThrows(
                IllegalArgumentException::class.java,
                { runBlocking { ref.stream(null).toList() } },
                "stream:$name"
            )
        }
        println("PYRIC_KT_FUNCTIONS_NAME_GUARD_VERIFIED=1")
    }

    @Test
    @DisplayName("functions-kotlin#int64-wire-serialization: 64-bit Int64Value, UInt64Value, containers, and primitive arrays")
    fun `round-trips 64-bit Int64Value, UInt64Value, containers, and primitive arrays`() = runBlocking {
        val app = newApp("kt-fn-int64")
        val fn = Firebase.functions(app)
        val euFn = Firebase.functions(app, "europe-west1")

        val sharedLeaf = mapOf("id" to 9007199254740993L, "path" to "items/item-1")
        val sharedList = listOf(sharedLeaf, "docs/doc-1")
        val payload = linkedMapOf<String, Any?>(
            "longZero" to 0L,
            "longNegOne" to -1L,
            "longSmall" to 42L,
            "longIntMax" to Int.MAX_VALUE.toLong(),
            "longIntMin" to Int.MIN_VALUE.toLong(),
            "safeMax" to 9007199254740991L,
            "safeMin" to -9007199254740991L,
            "aboveSafe" to 9007199254740992L,
            "belowSafe" to -9007199254740992L,
            "odd" to 9007199254740993L,
            "negOdd" to -9007199254740993L,
            "int64Max" to Long.MAX_VALUE,
            "int64Min" to Long.MIN_VALUE,
            "intMax" to Int.MAX_VALUE,
            "shortMin" to Short.MIN_VALUE,
            "byteMin" to Byte.MIN_VALUE,
            "two63Double" to 9223372036854775808.0,
            "e20" to 1e20,
            "e25" to 1e25,
            "emptyMap" to emptyMap<String, Any?>(),
            "emptyList" to emptyList<Any?>(),
            "objectArray" to arrayOf<Any?>("users/user-1", 9007199254740993L, null, listOf(1, 2)),
            "intArray" to intArrayOf(Int.MIN_VALUE, 0, Int.MAX_VALUE),
            "longArray" to longArrayOf(Long.MIN_VALUE, 0L, 9007199254740993L, Long.MAX_VALUE),
            "shortArray" to shortArrayOf(Short.MIN_VALUE, 0, Short.MAX_VALUE),
            "byteArray" to byteArrayOf(Byte.MIN_VALUE, 0, Byte.MAX_VALUE),
            "doubleArray" to doubleArrayOf(-3.25, 0.0, 4.5),
            "floatArray" to floatArrayOf(-2.5f, 0.0f, 1.5f),
            "booleanArray" to booleanArrayOf(true, false, true),
            "emptyFloatArray" to floatArrayOf(),
            "emptyShortArray" to shortArrayOf(),
            "emptyByteArray" to byteArrayOf(),
            "dagA" to sharedList,
            "dagB" to sharedList,
        )

        val targets = listOf(
            Triple(fn, "itemsEchoV2", "int64-boundary-v2"),
            Triple(fn, "itemsEchoV1", "int64-boundary-v1"),
            Triple(euFn, "regionalItemsV2", "int64-boundary-eu"),
        )
        for ((client, name, tag) in targets) {
            val report = asMap(
                awaitCall(client, name, mapOf("mode" to "echo-raw-wire", "tag" to tag, "payload" to payload)).data
            )
            val echoed = asMap(report["echoedFromRaw"])
            assertEquals(0L, echoed["longZero"], tag)
            assertTrue(echoed["longZero"] is Long, tag)
            assertEquals(-1L, echoed["longNegOne"], tag)
            assertEquals(42L, echoed["longSmall"], tag)
            assertEquals(Int.MAX_VALUE.toLong(), echoed["longIntMax"], tag)
            assertEquals(Int.MIN_VALUE.toLong(), echoed["longIntMin"], tag)
            assertEquals(9007199254740991L, echoed["safeMax"], tag)
            assertEquals(-9007199254740991L, echoed["safeMin"], tag)
            assertEquals(9007199254740992L, echoed["aboveSafe"], tag)
            assertEquals(-9007199254740992L, echoed["belowSafe"], tag)
            assertEquals(9007199254740993L, echoed["odd"], tag)
            assertEquals(-9007199254740993L, echoed["negOdd"], tag)
            assertEquals(Long.MAX_VALUE, echoed["int64Max"], tag)
            assertEquals(Long.MIN_VALUE, echoed["int64Min"], tag)
            assertEquals(Int.MAX_VALUE, echoed["intMax"], tag)
            assertTrue(echoed["intMax"] is Int, tag)
            assertEquals(-32768, echoed["shortMin"], tag)
            assertEquals(-128, echoed["byteMin"], tag)
            assertEquals(9223372036854775808.0, echoed["two63Double"], tag)
            assertEquals(1e20, echoed["e20"], tag)
            assertEquals(1e25, echoed["e25"], tag)
            assertEquals(emptyMap<String, Any?>(), echoed["emptyMap"], tag)
            assertEquals(emptyList<Any?>(), echoed["emptyList"], tag)
            assertEquals(listOf("users/user-1", 9007199254740993L, null, listOf(1, 2)), echoed["objectArray"], tag)
            assertEquals(listOf(Int.MIN_VALUE, 0, Int.MAX_VALUE), echoed["intArray"], tag)
            assertEquals(listOf(Long.MIN_VALUE, 0L, 9007199254740993L, Long.MAX_VALUE), echoed["longArray"], tag)
            assertEquals(listOf(-32768, 0, 32767), echoed["shortArray"], tag)
            assertEquals(listOf(-128, 0, 127), echoed["byteArray"], tag)
            assertEquals(listOf(-3.25, 0, 4.5), echoed["doubleArray"], tag)
            assertEquals(listOf(-2.5, 0, 1.5), echoed["floatArray"], tag)
            assertEquals(listOf(true, false, true), echoed["booleanArray"], tag)
            assertEquals(emptyList<Any?>(), echoed["emptyFloatArray"], tag)
            assertEquals(emptyList<Any?>(), echoed["emptyShortArray"], tag)
            assertEquals(emptyList<Any?>(), echoed["emptyByteArray"], tag)
            assertEquals(sharedList, echoed["dagA"], tag)
            assertEquals(sharedList, echoed["dagB"], tag)

            val serverDecoded = asMap(report["serverDecoded"])
            assertEquals(9007199254740992L, (serverDecoded["odd"] as Number).toLong(), tag)
        }

        for (target in listOf("itemsEchoV2", "itemsEchoV1")) {
            val matrix = asMap(awaitCall(fn, target, mapOf("mode" to "return-int64-matrix")).data)
            assertEquals(0L, matrix["int64Zero"])
            assertEquals(0L, matrix["int64NegZero"])
            assertEquals(42L, matrix["int64Small"])
            assertEquals(9007199254740991L, matrix["int64SafeMax"])
            assertEquals(-9007199254740991L, matrix["int64SafeMin"])
            assertEquals(9007199254740992L, matrix["int64AboveSafe"])
            assertEquals(-9007199254740992L, matrix["int64BelowSafe"])
            assertEquals(9007199254740993L, matrix["int64Odd"])
            assertEquals(-9007199254740993L, matrix["int64NegOdd"])
            assertEquals(Long.MAX_VALUE, matrix["int64Max"])
            assertEquals(Long.MIN_VALUE, matrix["int64Min"])
            assertEquals(9007199254740995L, matrix["int64WithExtra"])
            assertEquals(0L, matrix["uint64Zero"])
            assertEquals(77L, matrix["uint64Small"])
            assertEquals(9007199254740993L, matrix["uint64Odd"])
            assertEquals(Long.MAX_VALUE, matrix["uint64SignedMax"])
            assertEquals(Long.MIN_VALUE, matrix["uint64AboveSignedMax"])
            assertEquals(9223372036854775808uL, (matrix["uint64AboveSignedMax"] as Long).toULong())
            assertEquals(-1L, matrix["uint64Max"])
            assertEquals(ULong.MAX_VALUE, (matrix["uint64Max"] as Long).toULong())
            assertEquals(listOf("items/item-1", Long.MIN_VALUE, -1L), matrix["nestedList"])
            assertEquals(mapOf("@type" to null, "value" to "plain"), matrix["nullTypeMap"])
        }

        // Top-level wrappers, numeric/plus values, plain JSON int boundaries, and unknown @type maps.
        assertEquals(Long.MAX_VALUE, awaitCall(fn, "itemsEchoV2", mapOf("mode" to "return-single-wrapper", "caseName" to "int64-max")).data)
        assertEquals(Long.MIN_VALUE, awaitCall(fn, "itemsEchoV2", mapOf("mode" to "return-single-wrapper", "caseName" to "int64-min")).data)
        assertEquals(-1L, awaitCall(fn, "itemsEchoV2", mapOf("mode" to "return-single-wrapper", "caseName" to "uint64-max")).data)
        assertEquals(42L, awaitCall(fn, "itemsEchoV2", mapOf("mode" to "return-single-wrapper", "caseName" to "int64-num-value")).data)
        assertEquals(42L, awaitCall(fn, "itemsEchoV2", mapOf("mode" to "return-single-wrapper", "caseName" to "uint64-num-value")).data)
        assertEquals(42L, awaitCall(fn, "itemsEchoV2", mapOf("mode" to "return-single-wrapper", "caseName" to "int64-plus")).data)
        assertEquals(1L, awaitCall(fn, "itemsEchoV2", mapOf("mode" to "return-single-wrapper", "caseName" to "uint64-plus")).data)

        val plain = asMap(awaitCall(fn, "itemsRawEnvelope", mapOf("caseName" to "plain-int-boundaries")).data)
        assertEquals(Int.MAX_VALUE, plain["intMax"])
        assertEquals(Int.MIN_VALUE, plain["intMin"])
        assertEquals(2147483648L, plain["aboveIntMax"])
        assertEquals(-2147483649L, plain["belowIntMin"])
        assertEquals(1e20, plain["e20"])
        assertEquals(-1e20, plain["negE20"])

        assertEquals(
            mapOf("@type" to "type.googleapis.com/unknown.Item", "value" to "1"),
            awaitCall(fn, "itemsEchoV2", mapOf("mode" to "return-single-wrapper", "caseName" to "unknown-type")).data
        )
        assertEquals(
            mapOf("@type" to "type.googleapis.com/google.protobuf.Timestamp", "value" to "2026-01-01T00:00:00Z"),
            awaitCall(fn, "itemsEchoV2", mapOf("mode" to "return-single-wrapper", "caseName" to "timestamp-type")).data
        )
        assertEquals(
            mapOf("@type" to "", "value" to "1"),
            awaitCall(fn, "itemsEchoV2", mapOf("mode" to "return-single-wrapper", "caseName" to "empty-type")).data
        )
        assertEquals(
            mapOf("@type" to 123, "value" to "1"),
            awaitCall(fn, "itemsEchoV2", mapOf("mode" to "return-single-wrapper", "caseName" to "int-type")).data
        )
        assertEquals(
            mapOf("@type" to "type.googleapis.com/unknown.Doc", "value" to 9007199254740993L),
            awaitCall(fn, "itemsEchoV2", mapOf("mode" to "return-single-wrapper", "caseName" to "unknown-type-with-nested-int64")).data
        )
        assertEquals(
            mapOf("@type" to "type.googleapis.com/unknown.Item", "value" to "1"),
            awaitCall(fn, "itemsRawEnvelope", mapOf("caseName" to "data-unknown-type")).data
        )

        // HttpsError.details and SSE chunks/result decode 64-bit wrappers.
        val detailsErr = expectFunctionsError {
            awaitCall(fn, "itemsEchoV2", mapOf("mode" to "throw-wrapper-details", "caseName" to "valid"))
        }
        assertEquals(FirebaseFunctionsException.Code.FAILED_PRECONDITION, detailsErr.code)
        assertEquals(mapOf("min" to Long.MIN_VALUE, "max" to Long.MAX_VALUE, "umax" to -1L), detailsErr.details)

        val events = fn.getHttpsCallable("itemsStreamV2").stream(mapOf("kind" to "int64")).toList()
        assertEquals(3, events.size)
        assertEquals(
            mapOf("id" to 9007199254740993L, "min" to Long.MIN_VALUE),
            (events[0] as StreamResponse.Message).message.data
        )
        assertEquals(-1L, (events[1] as StreamResponse.Message).message.data)
        assertEquals(
            mapOf("max" to Long.MAX_VALUE, "above" to Long.MIN_VALUE),
            (events[2] as StreamResponse.Result).result.data
        )
        println("PYRIC_KT_FUNCTIONS_INT64_VERIFIED=1")
    }

    companion object {
        private const val DEFAULT_PROJECT_ID = "demo-kotlin-functions-ser"
        private const val APP_ID = "1:000000000000:android:0000000000000001"
    }
}
