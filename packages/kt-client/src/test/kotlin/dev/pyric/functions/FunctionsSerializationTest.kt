package dev.pyric.functions

import com.google.android.gms.tasks.Tasks
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.appcheck.FirebaseAppCheck
import com.google.firebase.appcheck.debug.DebugAppCheckProviderFactory
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.functions.FirebaseFunctions
import com.google.firebase.functions.FirebaseFunctionsException
import com.google.firebase.functions.FunctionsSerializer
import com.google.firebase.functions.FunctionsUrlResolver
import com.google.firebase.functions.HttpsCallableResult
import com.google.firebase.functions.getHttpsCallable
import com.sun.net.httpserver.HttpServer
import dev.pyric.bridge.InMemoryBridgeTransport
import dev.pyric.bridge.PyricBridgeClient
import dev.pyric.codecs.JsonCodec
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.tasks.await
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.lang.reflect.Modifier
import java.math.BigDecimal
import java.math.BigInteger
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets
import java.time.Instant
import java.util.Date
import java.util.TreeMap
import java.util.UUID
import java.util.concurrent.ExecutionException
import java.util.concurrent.atomic.AtomicInteger

private enum class SampleKind { ITEM }

private data class CustomItem(val id: String)

private class CustomNumber : Number() {
    override fun toByte(): Byte = 1
    override fun toDouble(): Double = Double.NaN
    override fun toFloat(): Float = Float.NaN
    override fun toInt(): Int = 1
    override fun toLong(): Long = 1L
    override fun toShort(): Short = 1
    override fun toString(): String = "not-json"
}

private class ThrowingToString {
    override fun toString(): String = throw IllegalStateException("toString failed")
}

class FunctionsSerializationTest {
    private val serializer = FunctionsSerializer()
    private var server: HttpServer? = null

    @BeforeEach
    fun setUp() {
        FirebaseFunctions.clearInstancesForTest()
        FirebaseAuth.clearInstancesForTest()
        FirebaseAppCheck.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()
    }

    @AfterEach
    fun tearDown() {
        server?.stop(0)
        server = null
        FirebaseFunctions.clearInstancesForTest()
        FirebaseAuth.clearInstancesForTest()
        FirebaseAppCheck.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()
    }

    private fun wrappedLong(value: String): Map<String, String> =
        mapOf("@type" to FunctionsSerializer.LONG_TYPE, "value" to value)

    private fun wrappedULong(value: String): Map<String, String> =
        mapOf("@type" to FunctionsSerializer.UNSIGNED_LONG_TYPE, "value" to value)

    @Test
    fun `encodes Long envelopes, scalars, all JSON primitive arrays, and shared DAGs`() {
        assertNull(serializer.encode(null))
        assertEquals(wrappedLong("0"), serializer.encode(0L))
        assertEquals(wrappedLong("-1"), serializer.encode(-1L))
        assertEquals(wrappedLong("9007199254740993"), serializer.encode(9007199254740993L))
        assertEquals(wrappedLong("9223372036854775807"), serializer.encode(Long.MAX_VALUE))
        assertEquals(wrappedLong("-9223372036854775808"), serializer.encode(Long.MIN_VALUE))

        assertEquals(Int.MAX_VALUE, serializer.encode(Int.MAX_VALUE))
        assertEquals(-32768, serializer.encode(Short.MIN_VALUE))
        assertEquals(-128, serializer.encode(Byte.MIN_VALUE))
        assertEquals(1.5, serializer.encode(1.5f))
        assertEquals(Double.MAX_VALUE, serializer.encode(Double.MAX_VALUE))
        assertEquals(Double.MIN_VALUE, serializer.encode(Double.MIN_VALUE))
        assertEquals(1e20, serializer.encode(1e20))
        assertEquals(9223372036854775808.0, serializer.encode(9223372036854775808.0))
        assertEquals(true, serializer.encode(true))
        assertEquals("items/item-1", serializer.encode("items/item-1"))

        assertEquals(listOf(Int.MIN_VALUE, 0, Int.MAX_VALUE), serializer.encode(intArrayOf(Int.MIN_VALUE, 0, Int.MAX_VALUE)))
        assertEquals(
            listOf(wrappedLong("-9223372036854775808"), wrappedLong("0"), wrappedLong("9223372036854775807")),
            serializer.encode(longArrayOf(Long.MIN_VALUE, 0L, Long.MAX_VALUE))
        )
        assertEquals(listOf(-32768, 0, 32767), serializer.encode(shortArrayOf(Short.MIN_VALUE, 0, Short.MAX_VALUE)))
        assertEquals(listOf(-128, 0, 127), serializer.encode(byteArrayOf(Byte.MIN_VALUE, 0, Byte.MAX_VALUE)))
        assertEquals(listOf(-2.5, 0.0, 1.5), serializer.encode(floatArrayOf(-2.5f, 0.0f, 1.5f)))
        assertEquals(listOf(-3.25, 0.0, 4.5), serializer.encode(doubleArrayOf(-3.25, 0.0, 4.5)))
        assertEquals(listOf(true, false), serializer.encode(booleanArrayOf(true, false)))
        assertEquals(emptyList<Any?>(), serializer.encode(floatArrayOf()))
        assertEquals(emptyList<Any?>(), serializer.encode(shortArrayOf()))
        assertEquals(emptyList<Any?>(), serializer.encode(byteArrayOf()))
        assertEquals(listOf("docs/doc-1", wrappedLong("7"), null), serializer.encode(arrayOf<Any?>("docs/doc-1", 7L, null)))

        // Shared non-cyclic DAG references are allowed.
        val sharedList = listOf("items/item-1", 5L)
        val sharedMap = mapOf("list" to sharedList)
        val sharedArray = arrayOf<Any?>(sharedMap)
        val encodedDag = serializer.encode(mapOf("a" to sharedArray, "b" to sharedArray, "c" to sharedMap))
        val expectedMap = mapOf("list" to listOf("items/item-1", wrappedLong("5")))
        assertEquals(
            mapOf("a" to listOf(expectedMap), "b" to listOf(expectedMap), "c" to expectedMap),
            encodedDag
        )
    }

    @Test
    fun `rejects non-finite floats, non-String keys, and unsupported types on encode`() {
        val invalid = listOf<Pair<String, Any?>>(
            "double-nan" to Double.NaN,
            "double-pos-inf" to Double.POSITIVE_INFINITY,
            "double-neg-inf" to Double.NEGATIVE_INFINITY,
            "float-nan" to Float.NaN,
            "float-pos-inf" to Float.POSITIVE_INFINITY,
            "float-neg-inf" to Float.NEGATIVE_INFINITY,
            "double-array-nan" to doubleArrayOf(1.0, Double.NaN),
            "double-array-inf" to doubleArrayOf(Double.POSITIVE_INFINITY),
            "double-array-neg-inf" to doubleArrayOf(Double.NEGATIVE_INFINITY),
            "float-array-nan" to floatArrayOf(1.0f, Float.NaN),
            "float-array-inf" to floatArrayOf(Float.POSITIVE_INFINITY),
            "float-array-neg-inf" to floatArrayOf(Float.NEGATIVE_INFINITY),
            "nested-map-nan" to mapOf("item" to listOf(arrayOf<Any?>(Float.NaN))),
            "null-key" to mapOf<Any?, Any?>(null to "v"),
            "int-key" to mapOf<Any?, Any?>(1 to "v"),
            "long-key" to mapOf<Any?, Any?>(1L to "v"),
            "bool-key" to mapOf<Any?, Any?>(true to "v"),
            "nan-key" to mapOf<Any?, Any?>(Double.NaN to "v"),
            "char-key" to mapOf<Any?, Any?>('k' to "v"),
            "tree-map-int-key" to TreeMap<Int, String>().apply { put(1, "v") },
            "char" to 'a',
            "char-array" to charArrayOf('a', 'b'),
            "set" to setOf("items/item-1"),
            "date" to Date(0L),
            "instant" to Instant.EPOCH,
            "uuid" to UUID(0L, 1L),
            "pair" to ("a" to "b"),
            "triple" to Triple(1, 2, 3),
            "unit" to Unit,
            "enum" to SampleKind.ITEM,
            "big-int" to BigInteger.TEN,
            "big-dec" to BigDecimal.ONE,
            "custom-number" to CustomNumber(),
            "ulong" to 1uL,
            "regex" to Regex("a"),
            "data-class" to CustomItem("item-1"),
            "any" to Any(),
            "throwing-to-string" to ThrowingToString(),
        )
        for ((label, payload) in invalid) {
            assertThrows(IllegalArgumentException::class.java, { serializer.encode(payload) }, label)
        }
    }

    @Test
    fun `rejects cyclic containers on encode and decode with IllegalArgumentException`() {
        val selfList = mutableListOf<Any?>()
        selfList.add(selfList)
        val selfMap = mutableMapOf<String, Any?>()
        selfMap["self"] = selfMap
        val selfArray = arrayOfNulls<Any?>(1)
        selfArray[0] = selfArray
        val mutualMap = mutableMapOf<String, Any?>()
        val mutualList = mutableListOf<Any?>(mutualMap)
        mutualMap["list"] = mutualList
        val mutualArray = arrayOfNulls<Any?>(1)
        val arrayList = mutableListOf<Any?>(mutualArray)
        mutualArray[0] = arrayList
        val cyclicSetHolder = mutableListOf<Any?>()
        val cyclicSet = LinkedHashSet<Any?>()
        cyclicSet.add(cyclicSetHolder)
        cyclicSetHolder.add(cyclicSet)

        for ((label, payload) in listOf(
            "self-list" to selfList,
            "self-map" to selfMap,
            "self-array" to selfArray,
            "mutual-map-list" to mutualMap,
            "mutual-array-list" to mutualArray,
            "cyclic-set-to-string" to cyclicSet,
        )) {
            assertThrows(IllegalArgumentException::class.java, { serializer.encode(payload) }, label)
        }

        val unknownTypeCyclic = mapOf("@type" to "type.googleapis.com/unknown.Item", "value" to mutualMap)
        val longTypeCyclic = mapOf("@type" to FunctionsSerializer.LONG_TYPE, "value" to mutualMap)
        for ((label, payload) in listOf(
            "decode-self-list" to selfList,
            "decode-self-map" to selfMap,
            "decode-mutual" to mutualMap,
            "decode-unknown-type-cyclic" to unknownTypeCyclic,
            "decode-long-type-cyclic" to longTypeCyclic,
        )) {
            assertThrows(IllegalArgumentException::class.java, { serializer.decode(payload) }, label)
        }
    }

    @Test
    fun `decodes Int64Value, UInt64Value, unknown type maps, and shared DAGs`() {
        assertEquals(0L, serializer.decode(wrappedLong("0")))
        assertEquals(0L, serializer.decode(wrappedLong("-0")))
        assertEquals(42L, serializer.decode(wrappedLong("+42")))
        assertEquals(42L, serializer.decode(mapOf("@type" to FunctionsSerializer.LONG_TYPE, "value" to 42)))
        assertEquals(9007199254740993L, serializer.decode(wrappedLong("9007199254740993")))
        assertEquals(Long.MAX_VALUE, serializer.decode(wrappedLong("9223372036854775807")))
        assertEquals(Long.MIN_VALUE, serializer.decode(wrappedLong("-9223372036854775808")))
        assertEquals(
            9007199254740995L,
            serializer.decode(mapOf("@type" to FunctionsSerializer.LONG_TYPE, "value" to "9007199254740995", "extra" to "ignored"))
        )

        assertEquals(0L, serializer.decode(wrappedULong("0")))
        assertEquals(1L, serializer.decode(wrappedULong("+1")))
        assertEquals(42L, serializer.decode(mapOf("@type" to FunctionsSerializer.UNSIGNED_LONG_TYPE, "value" to 42)))
        assertEquals(Long.MAX_VALUE, serializer.decode(wrappedULong("9223372036854775807")))
        val aboveSigned = serializer.decode(wrappedULong("9223372036854775808")) as Long
        assertEquals(Long.MIN_VALUE, aboveSigned)
        assertEquals(9223372036854775808uL, aboveSigned.toULong())
        val umax = serializer.decode(wrappedULong("18446744073709551615")) as Long
        assertEquals(-1L, umax)
        assertEquals(ULong.MAX_VALUE, umax.toULong())

        // Upstream Android Serializer leaves unknown @type and null @type as plain maps.
        assertEquals(
            mapOf("@type" to "type.googleapis.com/unknown.Item", "value" to 9007199254740993L),
            serializer.decode(mapOf("@type" to "type.googleapis.com/unknown.Item", "value" to wrappedLong("9007199254740993")))
        )
        assertEquals(
            mapOf("@type" to null, "value" to "plain"),
            serializer.decode(mapOf("@type" to null, "value" to "plain"))
        )
        assertEquals(
            mapOf("@type" to 123, "value" to "1"),
            serializer.decode(mapOf("@type" to 123, "value" to "1"))
        )

        val shared = mapOf("id" to wrappedLong("9007199254740993"))
        assertEquals(
            listOf(mapOf("id" to 9007199254740993L), mapOf("id" to 9007199254740993L)),
            serializer.decode(listOf(shared, shared))
        )
    }

    @Test
    fun `rejects non-finite numbers, non-String keys, and malformed wrappers on decode`() {
        val invalid = listOf<Pair<String, Any?>>(
            "double-nan" to Double.NaN,
            "double-pos-inf" to Double.POSITIVE_INFINITY,
            "double-neg-inf" to Double.NEGATIVE_INFINITY,
            "float-nan" to Float.NaN,
            "float-pos-inf" to Float.POSITIVE_INFINITY,
            "float-neg-inf" to Float.NEGATIVE_INFINITY,
            "json-overflow-pos" to JsonCodec.decode("1e309"),
            "json-overflow-neg" to JsonCodec.decode("-1e309"),
            "json-overflow-huge-int" to JsonCodec.decode("9".repeat(310)),
            "non-string-key" to mapOf<Any?, Any?>(1 to "a", "1" to "b"),
            "null-key" to mapOf<Any?, Any?>(null to "a"),
            "non-string-key-with-type" to mapOf<Any?, Any?>("@type" to FunctionsSerializer.LONG_TYPE, "value" to "1", 2 to "bad"),
            "tree-map-int-key" to TreeMap<Int, String>().apply { put(1, "a") },
            "int64-missing" to mapOf("@type" to FunctionsSerializer.LONG_TYPE),
            "int64-null" to mapOf("@type" to FunctionsSerializer.LONG_TYPE, "value" to null),
            "int64-bool" to mapOf("@type" to FunctionsSerializer.LONG_TYPE, "value" to true),
            "int64-double" to mapOf("@type" to FunctionsSerializer.LONG_TYPE, "value" to 1.5),
            "int64-list" to mapOf("@type" to FunctionsSerializer.LONG_TYPE, "value" to listOf(1)),
            "int64-map" to mapOf("@type" to FunctionsSerializer.LONG_TYPE, "value" to mapOf("n" to 1)),
            "int64-abc" to wrappedLong("abc"),
            "int64-overflow" to wrappedLong("9223372036854775808"),
            "int64-underflow" to wrappedLong("-9223372036854775809"),
            "uint64-neg-zero" to wrappedULong("-0"),
            "uint64-neg-one" to wrappedULong("-1"),
            "uint64-overflow" to wrappedULong("18446744073709551616"),
            "unsupported-date" to Date(0L),
            "unsupported-throwing" to ThrowingToString(),
        )
        for ((label, raw) in invalid) {
            assertThrows(IllegalArgumentException::class.java, { serializer.decode(raw) }, label)
        }
    }

    @Test
    fun `maps malformed error details to INTERNAL and rejects trailing JSON tokens`() {
        val badDetails = FirebaseFunctionsException.fromResponse(
            defaultCode = FirebaseFunctionsException.Code.INVALID_ARGUMENT,
            body = """{"error":{"status":"FAILED_PRECONDITION","message":"bad","details":{"@type":"${FunctionsSerializer.LONG_TYPE}","value":"abc"}}}""",
            serializer = serializer
        )
        assertNotNull(badDetails)
        assertEquals(FirebaseFunctionsException.Code.INTERNAL, badDetails!!.code)
        assertEquals("INTERNAL", badDetails.message)
        assertNull(badDetails.details)

        val overflowDetails = FirebaseFunctionsException.fromResponse(
            defaultCode = FirebaseFunctionsException.Code.INVALID_ARGUMENT,
            body = """{"error":{"status":"INVALID_ARGUMENT","message":"bad","details":{"limit":1e309}}}""",
            serializer = serializer
        )
        assertNotNull(overflowDetails)
        assertEquals(FirebaseFunctionsException.Code.INTERNAL, overflowDetails!!.code)
        assertEquals("INTERNAL", overflowDetails.message)
        assertNull(overflowDetails.details)

        val okWithBadDetails = FirebaseFunctionsException.fromResponse(
            defaultCode = FirebaseFunctionsException.Code.OK,
            body = """{"error":{"status":"OK","message":"ok","details":{"@type":"${FunctionsSerializer.LONG_TYPE}","value":"abc"}}}""",
            serializer = serializer
        )
        assertNotNull(okWithBadDetails)
        assertEquals(FirebaseFunctionsException.Code.INTERNAL, okWithBadDetails!!.code)

        assertNull(JsonCodec.decode(""))
        assertNull(JsonCodec.decode("   "))
        assertEquals(mapOf("result" to "ok"), JsonCodec.decode("""  {"result":"ok"}  """))
        assertThrows(IllegalArgumentException::class.java) { JsonCodec.decode("""{"result":"ok"} trailing""") }
        assertThrows(IllegalArgumentException::class.java) { JsonCodec.decode("""{"result":1}{"result":2}""") }
    }

    @Test
    fun `validates named callable targets and exposes HttpsCallableResult JVM ABI`() {
        val resolved = FunctionsUrlResolver.resolveNamedTarget(
            projectId = "demo-proj",
            region = "us-central1",
            customDomain = null,
            name = " /items-echo ",
            gatewayOrigin = "http://127.0.0.1:4400///"
        )
        assertEquals("http://127.0.0.1:4400/demo-proj/us-central1/items-echo", resolved.fetchUrl)

        val custom = FunctionsUrlResolver.resolveNamedTarget(
            projectId = "demo-proj",
            region = "us-central1",
            customDomain = "http://127.0.0.1:4400/api///",
            name = "v1/itemsEcho",
            gatewayOrigin = "http://127.0.0.1:4400"
        )
        assertEquals("http://127.0.0.1:4400/api/v1/itemsEcho", custom.fetchUrl)

        val badNames = listOf(
            "", "   ", "/", "///", ".", "..", "%2e", "%2E", "%2e.", ".%2e", "%2e%2e", "%2E%2e",
            "../europe-west1/other", "%2e%2e/europe-west1/other", "../../__pyric/health",
            "items/../other", "itemsecho?__pyric_run_service=1", "itemsEcho#frag",
            "..\\europe-west1\\other", "itemsEcho\\sub", "..\n/europe-west1/other",
            "items\u0000Echo", "items\u007fEcho",
        )
        for (bad in badNames) {
            assertThrows(
                IllegalArgumentException::class.java,
                {
                    FunctionsUrlResolver.resolveNamedTarget(
                        projectId = "demo-proj",
                        region = "us-central1",
                        customDomain = null,
                        name = bad,
                        gatewayOrigin = "http://127.0.0.1:4400"
                    )
                },
                "expected rejection for name='$bad'"
            )
        }

        val result = HttpsCallableResult("items/item-1")
        val dataField = HttpsCallableResult::class.java.getField("data")
        assertTrue(Modifier.isPublic(dataField.modifiers))
        assertEquals("items/item-1", dataField.get(result))
        val getter = HttpsCallableResult::class.java.getMethod("getData")
        assertEquals("items/item-1", getter.invoke(result))
        assertEquals("items/item-1", result.getData())
    }

    @Test
    fun `fails Task before Auth or AppCheck lookup and maps invalid response decode to INTERNAL`() = runBlocking {
        val httpHits = AtomicInteger(0)
        val authTokenCalls = AtomicInteger(0)
        val appCheckCalls = AtomicInteger(0)
        val localServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        localServer.createContext("/") { ex ->
            httpHits.incrementAndGet()
            val body = when {
                ex.requestURI.rawPath.endsWith("/badLong") ->
                    """{"result":{"@type":"${FunctionsSerializer.LONG_TYPE}","value":"abc"}}"""
                ex.requestURI.rawPath.endsWith("/trailing") ->
                    """{"result":"ok"} trailing"""
                else -> """{"result":"ok"}"""
            }.toByteArray(StandardCharsets.UTF_8)
            ex.responseHeaders.set("Content-Type", "application/json")
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        localServer.start()
        server = localServer

        val transport = InMemoryBridgeTransport()
        transport.onServerReceive { raw ->
            val msg = JsonCodec.decodeMap(raw)
            when (msg["type"]) {
                "attach" -> transport.sendToClient("""{"type":"attach-ack","protocol":1,"peerConnected":true}""")
                "worker-sub" -> transport.sendToClient("""{"type":"worker-snap","subId":"${msg["subId"]}","value":null}""")
                "worker-op" -> {
                    val id = msg["id"] as String
                    val op = msg["op"] as Map<*, *>
                    when (op["method"]) {
                        "auth.signInEmail" -> transport.sendToClient(
                            """{"type":"worker-res","id":"$id","ok":true,"value":{"user":{"uid":"user-1","email":"user-1@example.com","isAnonymous":false,"providerId":"firebase"}}}"""
                        )
                        "auth.getIdTokenResult" -> {
                            authTokenCalls.incrementAndGet()
                            transport.sendToClient(
                                """{"type":"worker-res","id":"$id","ok":true,"value":{"token":"fake-jwt","claims":{"sub":"user-1"},"signInProvider":"password"}}"""
                            )
                        }
                        "appCheck.getToken", "appCheck.getLimitedUseToken" -> {
                            val seq = appCheckCalls.incrementAndGet()
                            val exp = System.currentTimeMillis() + 300_000L
                            transport.sendToClient(
                                """{"type":"worker-res","id":"$id","ok":true,"value":{"token":"fake-ac-$seq","expireTimeMillis":$exp}}"""
                            )
                        }
                        else -> transport.sendToClient("""{"type":"worker-res","id":"$id","ok":true,"value":null}""")
                    }
                }
            }
        }
        val bridge = PyricBridgeClient(transport)
        val app = FirebaseApp.initializeApp(
            "fn-ser-unit",
            FirebaseOptions.Builder()
                .setProjectId("demo-fn-ser")
                .setApiKey("FakeApiKey0000000000000000")
                .setApplicationId("1:123:android:0000000000000001")
                .build()
        )
        val auth = FirebaseAuth.getInstance(app, bridge)
        Tasks.await(auth.signInWithEmailAndPassword("user-1@example.com", "Secret123!"))
        FirebaseAppCheck.getInstance(app, bridge)
            .installAppCheckProviderFactory(DebugAppCheckProviderFactory.getInstance(), false)

        val fn = FirebaseFunctions.getInstance(app)
        fn.useEmulator("127.0.0.1", localServer.address.port)
        val authBefore = authTokenCalls.get()
        val appCheckBefore = appCheckCalls.get()

        val cyclic = mutableListOf<Any?>()
        cyclic.add(cyclic)
        val limRef = fn.getHttpsCallable("echo") { limitedUseAppCheckTokens = true }
        for (payload in listOf<Any?>(Double.NaN, Float.NEGATIVE_INFINITY, mapOf(1 to "a"), CustomItem("x"), cyclic)) {
            val task = limRef.call(payload)
            assertTrue(task.isComplete)
            assertFalse(task.isSuccessful)
            assertTrue(task.exception is IllegalArgumentException)
            val exec = assertThrows(ExecutionException::class.java) { Tasks.await(task) }
            assertTrue(exec.cause is IllegalArgumentException)
            assertThrows(IllegalArgumentException::class.java) { runBlocking { task.await() } }
            assertThrows(IllegalArgumentException::class.java) { runBlocking { limRef.stream(payload).toList() } }
        }
        val badNameTask = fn.getHttpsCallable("../europe-west1/other") { limitedUseAppCheckTokens = true }.call()
        assertTrue(badNameTask.isComplete)
        assertTrue(badNameTask.exception is IllegalArgumentException)

        assertEquals(0, httpHits.get())
        assertEquals(authBefore, authTokenCalls.get())
        assertEquals(appCheckBefore, appCheckCalls.get())

        val badLongExec = assertThrows(ExecutionException::class.java) {
            Tasks.await(fn.getHttpsCallable("badLong").call())
        }
        val badLongEx = badLongExec.cause as? FirebaseFunctionsException
        assertNotNull(badLongEx, "Expected FirebaseFunctionsException, got ${badLongExec.cause}")
        assertEquals(FirebaseFunctionsException.Code.INTERNAL, badLongEx!!.code)
        assertEquals("Response contains an invalid value.", badLongEx.message)
        assertNull(badLongEx.details)
        assertTrue(badLongEx.cause is IllegalArgumentException)

        val trailingExec = assertThrows(ExecutionException::class.java) {
            Tasks.await(fn.getHttpsCallable("trailing").call())
        }
        val trailingEx = trailingExec.cause as? FirebaseFunctionsException
        assertNotNull(trailingEx)
        assertEquals(FirebaseFunctionsException.Code.INTERNAL, trailingEx!!.code)
        assertEquals("Response is not valid JSON object.", trailingEx.message)
    }
}
