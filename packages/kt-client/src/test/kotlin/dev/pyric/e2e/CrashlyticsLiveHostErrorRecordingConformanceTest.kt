package dev.pyric.e2e

import com.google.android.gms.tasks.Tasks
import com.google.firebase.Firebase
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.appcheck.FirebaseAppCheck
import com.google.firebase.crashlytics.CustomKeysAndValues
import com.google.firebase.crashlytics.FirebaseCrashlytics
import com.google.firebase.crashlytics.KeyValueBuilder
import com.google.firebase.crashlytics.crashlytics
import com.google.firebase.crashlytics.recordException
import com.google.firebase.crashlytics.recordFatalException
import com.google.firebase.crashlytics.setCustomKeys
import dev.pyric.bridge.PyricBridgeClient
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Assumptions
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.DisplayName
import org.junit.jupiter.api.Test
import java.io.EOFException
import java.io.IOException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

private class SelfCauseException(message: String) : RuntimeException(message) {
    override val cause: Throwable
        get() = this
}

private class ValueEqualException(
    message: String,
    private val code: String,
    cause: Throwable? = null
) : RuntimeException(message, cause) {
    override fun equals(other: Any?): Boolean =
        other is ValueEqualException && other.code == code && other.message == message

    override fun hashCode(): Int = 31 * code.hashCode() + (message?.hashCode() ?: 0)
}

class CrashlyticsLiveHostErrorRecordingConformanceTest {
    private lateinit var liveBridgeUrl: String
    private val bridges = mutableListOf<PyricBridgeClient>()

    @BeforeEach
    fun setUp() {
        val requireLive = System.getenv("PYRIC_REQUIRE_CRASHLYTICS_LIVE") == "1"
        val bridgeUrl = System.getenv("PYRIC_LIVE_CRASHLYTICS_BRIDGE_URL")?.trim()
        if (bridgeUrl.isNullOrEmpty()) {
            if (requireLive) {
                throw IllegalStateException(
                    "PYRIC_REQUIRE_CRASHLYTICS_LIVE=1 requires PYRIC_LIVE_CRASHLYTICS_BRIDGE_URL"
                )
            }
            Assumptions.assumeTrue(
                false,
                "Skipping CrashlyticsLiveHostErrorRecordingConformanceTest: PYRIC_LIVE_CRASHLYTICS_BRIDGE_URL is unset"
            )
        }
        liveBridgeUrl = bridgeUrl!!
        FirebaseCrashlytics.clearInstancesForTest()
        FirebaseAppCheck.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()
    }

    @AfterEach
    fun tearDown() {
        for (bridge in bridges) {
            bridge.terminate()
        }
        bridges.clear()
        FirebaseCrashlytics.clearInstancesForTest()
        FirebaseAppCheck.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()
    }

    private suspend fun openApp(prefix: String): Pair<PyricBridgeClient, FirebaseCrashlytics> {
        val bridge = PyricBridgeClient(url = liveBridgeUrl)
        bridges.add(bridge)
        bridge.connect()
        val app = FirebaseApp.initializeApp(
            "$prefix-${System.nanoTime()}",
            FirebaseOptions.Builder()
                .setProjectId("demo-kotlin-crashlytics")
                .setApiKey("demo-api-key")
                .setApplicationId("1:777777777777:android:demo01")
                .build()
        )
        app.getOrCreateBridgeClient(bridge)
        return bridge to Firebase.crashlytics(app)
    }

    @Suppress("UNCHECKED_CAST")
    private fun reportsOf(state: Map<String, Any?>): List<Map<String, Any?>> =
        state["reports"] as List<Map<String, Any?>>

    @Suppress("UNCHECKED_CAST")
    private fun mapField(record: Map<String, Any?>, key: String): Map<String, Any?> =
        record[key] as Map<String, Any?>

    private fun assertStringLiteral(expected: String, actual: Any?, label: String) {
        assertTrue(actual is String, "$label should be a String literal, was ${actual?.javaClass?.name}: $actual")
        assertEquals(expected, actual, label)
    }

    private fun linkCauseChain(root: Throwable, nodes: List<Throwable>, cycleTarget: Throwable) {
        root.initCause(nodes.first())
        for (i in 0 until nodes.size - 1) nodes[i].initCause(nodes[i + 1])
        nodes.last().initCause(cycleTarget)
    }

    @Test
    @DisplayName("crashlytics-kotlin#circular-cause-chain-and-non-finite-float-normalization: cyclic Throwable cause graphs")
    fun circularCauseChainsTerminateCleanlyWithMarkersAgainstLiveHost() = runBlocking {
        val (bridge, crashlytics) = openApp("kt-live-crash-cycle")

        // 0. Two-node cycle returning directly to the recorded root throwable.
        val outer = IllegalStateException("cycle-outer")
        val inner = IOException("cycle-inner", outer)
        outer.initCause(inner)
        crashlytics.recordException(outer)

        // 1. Direct self-referential Throwable subclass.
        val self = SelfCauseException("self-cycle")
        crashlytics.recordException(self)

        // 2. Three-node tail cycle where the recorded root is outside the cycle.
        val tailTop = IllegalStateException("tail-top")
        val tailA = IOException("tail-a")
        val tailB = EOFException("tail-b")
        tailB.initCause(tailA)
        tailA.initCause(tailB)
        tailTop.initCause(tailA)
        crashlytics.recordException(tailTop)

        // 3. Cycle closing right after the 16th cause (MAX_CAUSE_DEPTH boundary) back to root.
        val depthRoot = IllegalStateException("depth-root")
        linkCauseChain(depthRoot, (1..16).map { RuntimeException("depth-$it") }, depthRoot)
        crashlytics.recordException(depthRoot)

        // 4. Cycle closing right after the 16th cause back to the 1st cause.
        val depthTailRoot = IllegalStateException("depth-tail-root")
        val depthTailFirst = IOException("depth-tail-1")
        linkCauseChain(depthTailRoot, listOf<Throwable>(depthTailFirst) + (2..16).map { RuntimeException("depth-tail-$it") }, depthTailFirst)
        crashlytics.recordException(depthTailRoot)

        // 5. Acyclic chain deeper than 16 causes stops cleanly at 16 without a false marker.
        var acyclicCursor: Throwable = RuntimeException("acyclic-18")
        for (idx in 17 downTo 1) {
            acyclicCursor = RuntimeException("acyclic-$idx", acyclicCursor)
        }
        crashlytics.recordException(IllegalStateException("acyclic-root", acyclicCursor))

        // 6. Suppressed-exception cycle terminates cleanly in printStackTrace.
        val supOuter = IllegalStateException("sup-outer")
        val supInner = IOException("sup-inner", supOuter)
        supOuter.addSuppressed(supInner)
        crashlytics.recordException(supOuter)

        // 7. Distinct Throwable instances that compare equal must not trigger a false cycle.
        val eqLeaf = ValueEqualException("same-item", "E_SAME")
        val eqMid = ValueEqualException("same-item", "E_SAME", eqLeaf)
        val eqRoot = ValueEqualException("same-item", "E_SAME", eqMid)
        crashlytics.recordException(eqRoot)

        // 8. Deferred cyclic report survives the unsent queue and sendUnsentReports().
        crashlytics.setCrashlyticsCollectionEnabled(false)
        val deferredA = IllegalStateException("deferred-cycle-a")
        val deferredB = IOException("deferred-cycle-b", deferredA)
        deferredA.initCause(deferredB)
        crashlytics.recordException(deferredA)
        assertTrue(Tasks.await(crashlytics.checkForUnsentReports(), 10, TimeUnit.SECONDS))
        crashlytics.sendUnsentReports()
        crashlytics.setCrashlyticsCollectionEnabled(true)

        Tasks.await(crashlytics.flush(), 10, TimeUnit.SECONDS)
        val state = Tasks.await(crashlytics.getState(), 10, TimeUnit.SECONDS)
        val reports = reportsOf(state)
        assertEquals(9, reports.size)
        assertTrue(bridge.isConnected)

        val r0 = reports[0]
        assertEquals("java.lang.IllegalStateException", r0["name"])
        assertEquals("cycle-outer", r0["message"])
        assertEquals("android", r0["sdkPlatform"])
        assertEquals(false, r0["fatal"])
        assertEquals(
            "java.io.IOException: cycle-inner <- [CIRCULAR REFERENCE: java.lang.IllegalStateException]",
            r0["cause"]
        )
        val r0Stack = r0["stack"] as String
        assertTrue(r0Stack.contains("java.lang.IllegalStateException: cycle-outer"))
        assertTrue(r0Stack.contains("Caused by: java.io.IOException: cycle-inner"))
        assertTrue(r0Stack.contains("[CIRCULAR REFERENCE: java.lang.IllegalStateException: cycle-outer]"))

        val selfClass = SelfCauseException::class.java.name
        assertEquals("[CIRCULAR REFERENCE: $selfClass]", reports[1]["cause"])
        assertTrue((reports[1]["stack"] as String).contains("[CIRCULAR REFERENCE: $selfClass: self-cycle]"))

        assertEquals(
            "java.io.IOException: tail-a <- java.io.EOFException: tail-b <- [CIRCULAR REFERENCE: java.io.IOException]",
            reports[2]["cause"]
        )
        assertTrue((reports[2]["stack"] as String).contains("[CIRCULAR REFERENCE: java.io.IOException: tail-a]"))

        val expectedDepthCause =
            (1..16).joinToString(" <- ") { "java.lang.RuntimeException: depth-$it" } +
                " <- [CIRCULAR REFERENCE: java.lang.IllegalStateException]"
        assertEquals(expectedDepthCause, reports[3]["cause"])
        assertTrue((reports[3]["stack"] as String).contains("[CIRCULAR REFERENCE: java.lang.IllegalStateException: depth-root]"))

        val depthTailCause = reports[4]["cause"] as String
        assertEquals(17, depthTailCause.split(" <- ").size)
        assertTrue(depthTailCause.endsWith("<- [CIRCULAR REFERENCE: java.io.IOException]"))

        val acyclicCause = reports[5]["cause"] as String
        val acyclicParts = acyclicCause.split(" <- ")
        assertEquals(16, acyclicParts.size)
        assertEquals("java.lang.RuntimeException: acyclic-1", acyclicParts.first())
        assertEquals("java.lang.RuntimeException: acyclic-16", acyclicParts.last())
        assertFalse(acyclicCause.contains("CIRCULAR REFERENCE"))

        assertNull(reports[6]["cause"])
        val supStack = reports[6]["stack"] as String
        assertTrue(supStack.contains("Suppressed: java.io.IOException: sup-inner"))
        assertTrue(supStack.contains("[CIRCULAR REFERENCE: java.lang.IllegalStateException: sup-outer]"))

        val eqClass = ValueEqualException::class.java.name
        assertEquals("$eqClass: same-item <- $eqClass: same-item", reports[7]["cause"])

        assertEquals(
            "java.io.IOException: deferred-cycle-b <- [CIRCULAR REFERENCE: java.lang.IllegalStateException]",
            reports[8]["cause"]
        )
        println("PYRIC_KT_CRASHLYTICS_CYCLES_VERIFIED=1")
    }

    @Test
    @DisplayName("crashlytics-kotlin#circular-cause-chain-and-non-finite-float-normalization: non-finite Float and Double custom keys")
    fun nonFiniteFloatAndDoubleCustomKeysNormalizeToStringsAgainstLiveHost() = runBlocking {
        val (bridge, crashlytics) = openApp("kt-live-crash-nonfinite")
        val negNanFloat = Float.fromBits(java.lang.Float.floatToRawIntBits(Float.NaN) or Int.MIN_VALUE)
        val negNanDouble = Double.fromBits(java.lang.Double.doubleToRawLongBits(Double.NaN) or Long.MIN_VALUE)

        crashlytics.setCustomKey("fNan", Float.NaN)
        crashlytics.setCustomKey("fNegNan", negNanFloat)
        crashlytics.setCustomKey("fPosInf", Float.POSITIVE_INFINITY)
        crashlytics.setCustomKey("fNegInf", Float.NEGATIVE_INFINITY)
        crashlytics.setCustomKey("dNan", Double.NaN)
        crashlytics.setCustomKey("dNegNan", negNanDouble)
        crashlytics.setCustomKey("dPosInf", Double.POSITIVE_INFINITY)
        crashlytics.setCustomKey("dNegInf", Double.NEGATIVE_INFINITY)
        crashlytics.setCustomKey("fDecimal", 0.1f)
        crashlytics.setCustomKey("fMax", Float.MAX_VALUE)
        crashlytics.setCustomKey("fMin", Float.MIN_VALUE)
        crashlytics.setCustomKey("fNegZero", -0.0f)
        crashlytics.setCustomKey("dMax", Double.MAX_VALUE)
        crashlytics.setCustomKey("dMin", Double.MIN_VALUE)
        crashlytics.setCustomKey("dNegZero", -0.0)
        crashlytics.setCustomKey("score", 1.5)

        crashlytics.setCustomKeys(
            CustomKeysAndValues.Builder()
                .putFloat("bFloatNan", Float.NaN)
                .putFloat("bFloatPosInf", Float.POSITIVE_INFINITY)
                .putFloat("bFloatNegInf", Float.NEGATIVE_INFINITY)
                .putDouble("bDoubleNan", Double.NaN)
                .putDouble("bDoublePosInf", Double.POSITIVE_INFINITY)
                .putDouble("bDoubleNegInf", Double.NEGATIVE_INFINITY)
                .build()
        )

        crashlytics.setCustomKeys {
            key("dslFloatNan", Float.NaN)
            key("dslDoubleNegInf", Double.NEGATIVE_INFINITY)
        }

        @Suppress("DEPRECATION")
        val legacyBuilder = KeyValueBuilder(crashlytics)
        legacyBuilder.key("legacyFloatInf", Float.POSITIVE_INFINITY)
        legacyBuilder.key("legacyDoubleNan", Double.NaN)

        val perReportBuilder = CustomKeysAndValues.Builder()
            .putDouble("score", Double.NaN)
            .putFloat("perFloatNan", Float.NaN)
            .putFloat("perFloatPosInf", Float.POSITIVE_INFINITY)
            .putFloat("perFloatNegInf", Float.NEGATIVE_INFINITY)
            .putDouble("perDoubleNan", Double.NaN)
            .putDouble("perDoublePosInf", Double.POSITIVE_INFINITY)
            .putDouble("perDoubleNegInf", Double.NEGATIVE_INFINITY)
            .build()
        crashlytics.recordException(IllegalStateException("nonfinite-builder"), perReportBuilder)

        crashlytics.recordException(IllegalStateException("nonfinite-dsl")) {
            key("score", Float.NEGATIVE_INFINITY)
            key("dslPerFloatInf", Float.POSITIVE_INFINITY)
            key("dslPerDoubleNan", Double.NaN)
        }

        crashlytics.recordException(IllegalStateException("nonfinite-followup"))

        // Overwriting a previously normalized non-finite session key with a finite Double stores a number.
        crashlytics.setCustomKey("dNan", 2.5)
        crashlytics.recordException(IllegalStateException("nonfinite-overwritten"))

        Tasks.await(crashlytics.flush(), 10, TimeUnit.SECONDS)
        val state = Tasks.await(crashlytics.getState(), 10, TimeUnit.SECONDS)
        assertTrue(bridge.isConnected)

        val sessionKeys = mapField(state, "customKeys")
        val expectedSessionStrings = mapOf(
            "fNan" to "NaN", "fNegNan" to "NaN", "fPosInf" to "Infinity", "fNegInf" to "-Infinity",
            "dNegNan" to "NaN", "dPosInf" to "Infinity", "dNegInf" to "-Infinity",
            "bFloatNan" to "NaN", "bFloatPosInf" to "Infinity", "bFloatNegInf" to "-Infinity",
            "bDoubleNan" to "NaN", "bDoublePosInf" to "Infinity", "bDoubleNegInf" to "-Infinity",
            "dslFloatNan" to "NaN", "dslDoubleNegInf" to "-Infinity",
            "legacyFloatInf" to "Infinity", "legacyDoubleNan" to "NaN"
        )
        for ((k, expected) in expectedSessionStrings) {
            assertStringLiteral(expected, sessionKeys[k], "sessionKeys[$k]")
        }
        assertEquals(2.5, (sessionKeys["dNan"] as Number).toDouble())
        assertEquals(0.1, (sessionKeys["fDecimal"] as Number).toDouble())
        assertEquals(Float.MAX_VALUE.toString().toDouble(), (sessionKeys["fMax"] as Number).toDouble())
        assertEquals(Float.MIN_VALUE.toString().toDouble(), (sessionKeys["fMin"] as Number).toDouble())
        assertEquals(0.0, (sessionKeys["fNegZero"] as Number).toDouble(), 0.0)
        assertEquals(Double.MAX_VALUE, (sessionKeys["dMax"] as Number).toDouble())
        assertEquals(Double.MIN_VALUE, (sessionKeys["dMin"] as Number).toDouble())
        assertEquals(0.0, (sessionKeys["dNegZero"] as Number).toDouble(), 0.0)
        assertEquals(1.5, (sessionKeys["score"] as Number).toDouble())

        val reports = reportsOf(state)
        assertEquals(4, reports.size)

        val r0Attrs = mapField(reports[0], "attributes")
        assertStringLiteral("NaN", r0Attrs["dNan"], "r0.dNan")
        assertStringLiteral("NaN", r0Attrs["score"], "r0.score")
        assertStringLiteral("NaN", r0Attrs["perFloatNan"], "r0.perFloatNan")
        assertStringLiteral("Infinity", r0Attrs["perFloatPosInf"], "r0.perFloatPosInf")
        assertStringLiteral("-Infinity", r0Attrs["perFloatNegInf"], "r0.perFloatNegInf")
        assertStringLiteral("NaN", r0Attrs["perDoubleNan"], "r0.perDoubleNan")
        assertStringLiteral("Infinity", r0Attrs["perDoublePosInf"], "r0.perDoublePosInf")
        assertStringLiteral("-Infinity", r0Attrs["perDoubleNegInf"], "r0.perDoubleNegInf")
        assertEquals(1.5, (mapField(reports[0], "customKeys")["score"] as Number).toDouble())

        val r1Attrs = mapField(reports[1], "attributes")
        assertStringLiteral("-Infinity", r1Attrs["score"], "r1.score")
        assertStringLiteral("Infinity", r1Attrs["dslPerFloatInf"], "r1.dslPerFloatInf")
        assertStringLiteral("NaN", r1Attrs["dslPerDoubleNan"], "r1.dslPerDoubleNan")
        assertFalse(r1Attrs.containsKey("perFloatNan"))

        val r2Attrs = mapField(reports[2], "attributes")
        assertEquals(1.5, (r2Attrs["score"] as Number).toDouble())
        assertStringLiteral("NaN", r2Attrs["dNan"], "r2.dNan")
        assertFalse(r2Attrs.containsKey("dslPerFloatInf"))
        assertFalse(r2Attrs.containsKey("perDoublePosInf"))

        val r3Attrs = mapField(reports[3], "attributes")
        assertEquals(2.5, (r3Attrs["dNan"] as Number).toDouble())
        println("PYRIC_KT_CRASHLYTICS_NONFINITE_VERIFIED=1")
    }

    @Test
    @DisplayName("crashlytics-kotlin#circular-cause-chain-and-non-finite-float-normalization: finite Float/Double in [2^63, 1e21) round-trip")
    fun largeFiniteFloatAndDoubleCustomKeysRoundTripAgainstLiveHost() = runBlocking {
        val (bridge, crashlytics) = openApp("kt-live-crash-largefloat")

        // ECMAScript JSON.stringify emits numbers in [2^63, 1e21) as plain integer tokens without '.' or 'e'.
        crashlytics.setCustomKey("fLarge", 1e19f)
        crashlytics.setCustomKey("dLarge", 1e20)
        crashlytics.setCustomKey("dNegLarge", -1e20)
        crashlytics.recordException(IllegalStateException("large-finite")) {
            key("perLarge", 5e19)
        }
        Tasks.await(crashlytics.flush(), 5, TimeUnit.SECONDS)

        val state = Tasks.await(crashlytics.getState(), 5, TimeUnit.SECONDS)
        assertTrue(bridge.isConnected)
        val sessionKeys = mapField(state, "customKeys")
        assertEquals(1e19, (sessionKeys["fLarge"] as Number).toDouble())
        assertEquals(1e20, (sessionKeys["dLarge"] as Number).toDouble())
        assertEquals(-1e20, (sessionKeys["dNegLarge"] as Number).toDouble())

        val attrs = mapField(reportsOf(state).single(), "attributes")
        assertEquals(5e19, (attrs["perLarge"] as Number).toDouble())
        println("PYRIC_KT_CRASHLYTICS_LARGEFLOAT_VERIFIED=1")
    }

    @Test
    @DisplayName("crashlytics-kotlin#record-exception-cause-chains-and-per-report-keys: overloads, nested causes, and key isolation")
    fun recordExceptionOverloadsSerializeNestedCausesAndIsolatePerReportKeysAgainstLiveHost() = runBlocking {
        val (_, crashlytics) = openApp("kt-live-crash-record")

        crashlytics.setUserId("u-1")
        crashlytics.setCustomKey("active", true)
        crashlytics.setCustomKey("count", 4)
        crashlytics.setCustomKey("total", 9_500_000_000L)
        crashlytics.setCustomKey("ratio", 0.25)
        crashlytics.setCustomKey("weight", 1.5f)
        crashlytics.setCustomKey("scope", "users/u-1")
        crashlytics.setCustomKey("docPath", "docs/doc-1")

        // 0. 1-arg recordException with 3-level nested cause chain.
        val nested = IllegalStateException(
            "item write failed",
            IOException("stream closed", EOFException("unexpected eof"))
        )
        crashlytics.recordException(nested)

        // 1. CustomKeysAndValues overload with all 6 scalar types + post-build builder mutation.
        val builder = CustomKeysAndValues.Builder()
            .putString("scope", "items/item-1")
            .putBoolean("pBool", false)
            .putInt("pInt", 9)
            .putLong("pLong", 8_000_000_000L)
            .putFloat("pFloat", 3.25f)
            .putDouble("pDouble", 0.75)
            .putString("pString", "per-report")
        val built = builder.build()
        builder.putString("lateMutation", "must-not-appear")
        builder.putString("scope", "items/mutated")
        crashlytics.recordException(IllegalArgumentException("builder-report"), built)

        // 2. KTX DSL overload overriding a session key without inheriting report 1's keys.
        crashlytics.recordException(IllegalStateException("dsl-report")) {
            key("scope", "items/item-2")
            key("dslOnly", "yes")
        }

        // 3. Null message and null cause fallback.
        crashlytics.recordException(IllegalArgumentException())

        // 4. Empty message with empty CustomKeysAndValues.
        crashlytics.recordException(RuntimeException(""), CustomKeysAndValues.Builder().build())

        // 5. Nested causes with null and empty messages, plus empty KTX DSL block.
        crashlytics.recordException(
            IllegalStateException("null-cause-msg", IOException(null, EOFException("")))
        ) {}

        // 6 & 7. Fatal overloads preserve sdkPlatform, fatal=true, and per-report key isolation.
        crashlytics.recordException(
            RuntimeException("fatal-item", IOException("io-fatal")),
            isFatal = true,
            keysAndValues = CustomKeysAndValues.Builder().putString("fatalKey", "k-1").build()
        )
        crashlytics.recordFatalException(IllegalStateException("fatal-dsl")) {
            key("fatalDsl", true)
            key("scope", "items/fatal")
        }

        // 8. Follow-up non-fatal 1-arg report sees only original session keys.
        crashlytics.recordException(RuntimeException("after-fatal"))

        Tasks.await(crashlytics.flush(), 10, TimeUnit.SECONDS)
        val state = Tasks.await(crashlytics.getState(), 10, TimeUnit.SECONDS)
        val reports = reportsOf(state)
        assertEquals(9, reports.size)
        for (report in reports) {
            assertEquals("android", report["sdkPlatform"])
            assertEquals("u-1", report["userId"])
            assertEquals(true, report["flushed"])
            assertEquals("users/u-1", mapField(report, "customKeys")["scope"])
        }

        val r0 = reports[0]
        assertEquals("java.lang.IllegalStateException", r0["name"])
        assertEquals("item write failed", r0["message"])
        assertEquals(false, r0["fatal"])
        assertEquals("java.io.IOException: stream closed <- java.io.EOFException: unexpected eof", r0["cause"])
        val r0Stack = r0["stack"] as String
        assertTrue(r0Stack.contains("java.lang.IllegalStateException: item write failed"))
        assertTrue(r0Stack.contains("\tat dev.pyric.e2e.CrashlyticsLiveHostErrorRecordingConformanceTest"))
        assertTrue(r0Stack.contains("Caused by: java.io.IOException: stream closed"))
        assertTrue(r0Stack.contains("Caused by: java.io.EOFException: unexpected eof"))
        val r0Attrs = mapField(r0, "attributes")
        assertEquals(true, r0Attrs["active"])
        assertEquals(4, (r0Attrs["count"] as Number).toInt())
        assertEquals(9_500_000_000L, (r0Attrs["total"] as Number).toLong())
        assertEquals(0.25, (r0Attrs["ratio"] as Number).toDouble())
        assertEquals(1.5, (r0Attrs["weight"] as Number).toDouble())
        assertEquals("users/u-1", r0Attrs["scope"])
        assertEquals("docs/doc-1", r0Attrs["docPath"])

        val r1Attrs = mapField(reports[1], "attributes")
        assertEquals("items/item-1", r1Attrs["scope"])
        assertEquals(false, r1Attrs["pBool"])
        assertEquals(9, (r1Attrs["pInt"] as Number).toInt())
        assertEquals(8_000_000_000L, (r1Attrs["pLong"] as Number).toLong())
        assertEquals(3.25, (r1Attrs["pFloat"] as Number).toDouble())
        assertEquals(0.75, (r1Attrs["pDouble"] as Number).toDouble())
        assertEquals("per-report", r1Attrs["pString"])
        assertFalse(r1Attrs.containsKey("lateMutation"))

        val r2Attrs = mapField(reports[2], "attributes")
        assertEquals("items/item-2", r2Attrs["scope"])
        assertEquals("yes", r2Attrs["dslOnly"])
        for (leaked in listOf("pBool", "pInt", "pLong", "pFloat", "pDouble", "pString", "lateMutation")) {
            assertFalse(r2Attrs.containsKey(leaked), "unexpected leaked key $leaked")
        }

        assertEquals("java.lang.IllegalArgumentException", reports[3]["message"])
        assertNull(reports[3]["cause"])
        val r3Attrs = mapField(reports[3], "attributes")
        assertEquals("users/u-1", r3Attrs["scope"])
        assertFalse(r3Attrs.containsKey("dslOnly"))
        assertFalse(r3Attrs.containsKey("pString"))

        assertEquals("", reports[4]["message"])
        assertNull(reports[4]["cause"])
        assertEquals("users/u-1", mapField(reports[4], "attributes")["scope"])

        assertEquals("java.io.IOException <- java.io.EOFException", reports[5]["cause"])
        assertEquals("users/u-1", mapField(reports[5], "attributes")["scope"])

        assertEquals(true, reports[6]["fatal"])
        assertEquals("java.io.IOException: io-fatal", reports[6]["cause"])
        assertEquals("k-1", mapField(reports[6], "attributes")["fatalKey"])

        assertEquals(true, reports[7]["fatal"])
        assertEquals(true, mapField(reports[7], "attributes")["fatalDsl"])
        assertEquals("items/fatal", mapField(reports[7], "attributes")["scope"])
        assertFalse(mapField(reports[7], "attributes").containsKey("fatalKey"))

        assertEquals(false, reports[8]["fatal"])
        val r8Attrs = mapField(reports[8], "attributes")
        assertEquals("users/u-1", r8Attrs["scope"])
        assertFalse(r8Attrs.containsKey("fatalKey"))
        assertFalse(r8Attrs.containsKey("fatalDsl"))

        val finalSessionKeys = mapField(state, "customKeys")
        assertEquals(setOf("active", "count", "total", "ratio", "weight", "scope", "docPath"), finalSessionKeys.keys)
        assertEquals("users/u-1", finalSessionKeys["scope"])

        // Bare app with no session keys omits attributes and cause cleanly.
        val (_, bareCrashlytics) = openApp("kt-live-crash-bare")
        bareCrashlytics.recordException(RuntimeException("bare-item"))
        Tasks.await(bareCrashlytics.flush(), 10, TimeUnit.SECONDS)
        val bareReport = reportsOf(Tasks.await(bareCrashlytics.getState(), 10, TimeUnit.SECONDS)).single()
        assertEquals("android", bareReport["sdkPlatform"])
        assertNull(bareReport["cause"])
        assertTrue(mapField(bareReport, "attributes").isEmpty())
        assertTrue(mapField(bareReport, "customKeys").isEmpty())
        println("PYRIC_KT_CRASHLYTICS_RECORD_VERIFIED=1")
    }

    @Test
    @DisplayName("crashlytics-kotlin#record-exception-cause-chains-and-per-report-keys: strict FIFO ordering across suspending App Check attachment")
    fun setCustomKeyAndRecordExceptionStayOrderedWhenAppCheckSuspendsAgainstLiveHost() = runBlocking {
        val (_, crashlytics) = openApp("kt-live-crash-order")
        val calls = AtomicInteger(0)
        crashlytics.app.appCheckTokenProvider = {
            if (calls.incrementAndGet() == 1) {
                delay(250)
            }
            null
        }

        crashlytics.setCustomKey("scope", "users/u-ordered")
        crashlytics.recordException(IllegalStateException("ordered-1")) {
            key("scope", "items/override")
        }
        crashlytics.recordException(IllegalStateException("ordered-2"))
        Tasks.await(crashlytics.flush(), 10, TimeUnit.SECONDS)

        val state = Tasks.await(crashlytics.getState(), 10, TimeUnit.SECONDS)
        assertEquals(5, calls.get())
        assertEquals("users/u-ordered", mapField(state, "customKeys")["scope"])
        val reports = reportsOf(state)
        assertEquals(2, reports.size)
        assertEquals("ordered-1", reports[0]["message"])
        assertEquals("users/u-ordered", mapField(reports[0], "customKeys")["scope"])
        assertEquals("items/override", mapField(reports[0], "attributes")["scope"])
        assertEquals("ordered-2", reports[1]["message"])
        assertEquals("users/u-ordered", mapField(reports[1], "customKeys")["scope"])
        assertEquals("users/u-ordered", mapField(reports[1], "attributes")["scope"])
        println("PYRIC_KT_CRASHLYTICS_ORDER_VERIFIED=1")
    }
}
