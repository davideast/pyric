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
import com.google.firebase.functions.FunctionsUrlResolver
import com.google.firebase.functions.HttpsCallableOptions
import com.google.firebase.functions.HttpsCallableReference
import com.google.firebase.functions.StreamResponse
import com.google.firebase.functions.functions
import com.google.firebase.functions.getHttpsCallableFromUrl
import dev.pyric.bridge.PyricBridgeClient
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.tasks.await
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.DisplayName
import org.junit.jupiter.api.Test
import java.net.URL
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class FunctionsLiveHostCloudRunTest {
    private lateinit var cfg: KotlinRoutingLiveConfig
    private val bridges = mutableListOf<PyricBridgeClient>()
    private var prevFunctionsUrl: String? = null
    private var prevBridgeUrl: String? = null

    @BeforeEach
    fun setUp() {
        prevFunctionsUrl = System.getProperty("pyric.functions.url")
        prevBridgeUrl = System.getProperty("pyric.bridge.url")
        cfg = KotlinRoutingLiveConfig.requireOrSkip("FunctionsLiveHostCloudRunTest")
        System.clearProperty("pyric.functions.url")
        System.clearProperty("pyric.bridge.url")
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
        restoreProperty("pyric.functions.url", prevFunctionsUrl)
        restoreProperty("pyric.bridge.url", prevBridgeUrl)
        FirebaseFunctions.clearInstancesForTest()
        FirebaseAuth.clearInstancesForTest()
        FirebaseAppCheck.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()
    }

    private fun restoreProperty(key: String, value: String?) {
        if (value == null) System.clearProperty(key) else System.setProperty(key, value)
    }

    private fun newApp(name: String, projectId: String = cfg.projectId): FirebaseApp =
        FirebaseApp.initializeApp(
            name,
            FirebaseOptions.Builder()
                .setProjectId(projectId)
                .setApiKey("FakeFunctionsLiveKey000000000000")
                .setApplicationId(APP_ID)
                .build()
        )

    private fun openBridge(url: String): PyricBridgeClient {
        val bridge = PyricBridgeClient(url = url)
        bridges.add(bridge)
        return bridge
    }

    @Suppress("UNCHECKED_CAST")
    private fun asMap(value: Any?): Map<String, Any?> = value as Map<String, Any?>

    private fun callUrl(fn: FirebaseFunctions, url: String, data: Any? = null): Map<String, Any?> =
        asMap(Tasks.await(fn.getHttpsCallableFromUrl(URL(url)).call(data), 15, TimeUnit.SECONDS).data)

    private fun expectCode(
        expected: FirebaseFunctionsException.Code,
        label: String,
        block: () -> Unit
    ): FirebaseFunctionsException {
        val exec = assertThrows(ExecutionException::class.java, block, label)
        val cause = exec.cause
        assertTrue(cause is FirebaseFunctionsException, "$label: expected FirebaseFunctionsException, got $cause")
        val fnEx = cause as FirebaseFunctionsException
        assertEquals(expected, fnEx.code, label)
        return fnEx
    }

    private fun assertImmediateUnavailable(ref: HttpsCallableReference, label: String) {
        val task = ref.call(null)
        assertTrue(task.isComplete, "$label: expected immediate completion")
        assertFalse(task.isSuccessful, label)
        val ex = task.exception
        assertTrue(ex is FirebaseFunctionsException, "$label: expected FirebaseFunctionsException, got $ex")
        assertEquals(FirebaseFunctionsException.Code.UNAVAILABLE, (ex as FirebaseFunctionsException).code, label)
        val exec = assertThrows(ExecutionException::class.java, { Tasks.await(task, 5, TimeUnit.SECONDS) }, label)
        assertEquals(FirebaseFunctionsException.Code.UNAVAILABLE, (exec.cause as FirebaseFunctionsException).code, label)
        val awaited = assertThrows(FirebaseFunctionsException::class.java, { runBlocking { task.await() } }, "$label:await")
        assertEquals(FirebaseFunctionsException.Code.UNAVAILABLE, awaited.code, "$label:await")
        val streamed = assertThrows(FirebaseFunctionsException::class.java, {
            runBlocking { ref.stream(null).toList() }
        }, "$label:stream")
        assertEquals(FirebaseFunctionsException.Code.UNAVAILABLE, streamed.code, "$label:stream")
    }

    private fun assertImmediateIllegalArg(ref: HttpsCallableReference, label: String) {
        val task = ref.call(null)
        assertTrue(task.isComplete, "$label: expected immediate completion")
        assertFalse(task.isSuccessful, label)
        assertTrue(task.exception is IllegalArgumentException, "$label: got ${task.exception}")
        assertThrows(IllegalArgumentException::class.java, { runBlocking { ref.stream(null).toList() } }, "$label:stream")
    }

    @Test
    @Suppress("DEPRECATION")
    @DisplayName("functions-kotlin#cloud-run-url-rewriting: legacy *.a.run.app and regional *.run.app on live gateway")
    fun `rewrites legacy and regional Cloud Run URLs onto the live gateway`() = runBlocking {
        val app = newApp("kt-run-main")
        val bridge = openBridge(cfg.primaryBridgeUrl)
        val auth = FirebaseAuth.getInstance(app, bridge)
        val cred = Tasks.await(
            auth.createUserWithEmailAndPassword("user-run-${System.nanoTime()}@example.test", "DemoPass!123456"),
            10, TimeUnit.SECONDS
        )
        val signedInUid = cred.user!!.uid
        FirebaseAppCheck.getInstance(app, bridge)
            .installAppCheckProviderFactory(DebugAppCheckProviderFactory.getInstance(), false)

        val fn = Firebase.functions(app)
        val euFn = Firebase.functions(app, "europe-west1")

        // Legacy *.a.run.app uses the instance region and strips ?__pyric_run_service=1 before forwarding.
        for ((url, expectedExport) in listOf(
            "https://itemsechov2-abc123xyz-uc.a.run.app" to "itemsEchoV2",
            "https://ItemsEchoV2-AbC123-UC.A.RUN.APP/" to "itemsEchoV2",
            "https://itemsechov2-abc123-uc.a.run.app/?drop=1#frag" to "itemsEchoV2",
            "https://items-underscore-v2-abc123-uc.a.run.app" to "items_underscore_v2",
            "https://items-echo-abc123-uc.a.run.app" to "items-echo",
        )) {
            val res = callUrl(fn, url, mapOf("id" to "items/item-1"))
            assertEquals("primary", res["hostLabel"], url)
            assertEquals(expectedExport, res["exportName"], url)
            val raw = asMap(res["rawRequest"])
            assertEquals("/", raw["url"], url)
            assertNull(raw["xOriginalUrl"], url)
        }

        // Legacy *.a.run.app on europe-west1 reaches regionalItemsV2; us-central1 returns NOT_FOUND.
        val legacyEu = callUrl(euFn, "https://regionalitemsv2-abc123-ew.a.run.app", mapOf("tag" to "legacy-eu"))
        assertEquals("regionalItemsV2", legacyEu["exportName"])
        expectCode(FirebaseFunctionsException.Code.NOT_FOUND, "legacy-wrong-region") {
            callUrl(fn, "https://regionalitemsv2-abc123-ew.a.run.app")
        }

        // Regional *.run.app uses the URL's region regardless of the instance region.
        val regEu = callUrl(fn, "https://regionalitemsv2-123456789.europe-west1.run.app", mapOf("tag" to "reg-eu"))
        assertEquals("regionalItemsV2", regEu["exportName"])
        val regAsia = callUrl(
            euFn,
            "https://MultiRegionItemsV2-987654.ASIA-NORTHEAST1.RUN.APP/?drop=1#frag",
            mapOf("tag" to "reg-asia")
        )
        assertEquals("multiRegionItemsV2", regAsia["exportName"])
        assertEquals("/", asMap(regAsia["rawRequest"])["url"])

        // Wrong-region and non-callable onRequest slugs return NOT_FOUND.
        expectCode(FirebaseFunctionsException.Code.NOT_FOUND, "regional-wrong-region") {
            callUrl(fn, "https://itemsechov2-123456.europe-west1.run.app")
        }
        expectCode(FirebaseFunctionsException.Code.NOT_FOUND, "non-callable-onRequest") {
            callUrl(fn, "https://itemsrawhttp-123456.us-central1.run.app")
        }

        // Ambiguous lowercased slug routes to first export (echoItem) and warns once on the gateway.
        for (seq in 0..1) {
            val amb = callUrl(fn, "https://echoitem-abc123-uc.a.run.app", mapOf("seq" to seq))
            assertEquals("echoItem", amb["exportName"])
        }

        // Auth, standard App Check, limited-use App Check (DSL + Builder, mints #2 and #3), HttpsError, and SSE.
        val enforced = callUrl(fn, "https://itemsenforcedv2-123456.us-central1.run.app", mapOf("tag" to "run-enforced"))
        assertEquals(signedInUid, asMap(enforced["auth"])["uid"])
        assertEquals(APP_ID, asMap(enforced["app"])["appId"])

        val consumeDsl = asMap(Tasks.await(
            fn.getHttpsCallableFromUrl(URL("https://itemsconsumev2-abc123-uc.a.run.app")) {
                limitedUseAppCheckTokens = true
            }.call(mapOf("tag" to "run-consume-dsl")),
            15, TimeUnit.SECONDS
        ).data)
        assertEquals(false, asMap(consumeDsl["app"])["alreadyConsumed"])

        val consumeBuilder = asMap(Tasks.await(
            fn.getHttpsCallableFromUrl(
                URL("https://itemsconsumev2-123456.us-central1.run.app"),
                HttpsCallableOptions.Builder().setLimitedUseAppCheckTokens(true).build()
            ).call(mapOf("tag" to "run-consume-builder")),
            15, TimeUnit.SECONDS
        ).data)
        assertEquals(false, asMap(consumeBuilder["app"])["alreadyConsumed"])

        val thrown = expectCode(FirebaseFunctionsException.Code.FAILED_PRECONDITION, "run-throw") {
            callUrl(fn, "https://itemsechov2-123456.us-central1.run.app", mapOf(
                "mode" to "throw", "code" to "failed-precondition",
                "message" to "doc locked", "details" to mapOf("doc" to "docs/doc-1")
            ))
        }
        assertEquals(mapOf("doc" to "docs/doc-1"), thrown.details)

        val streamEvents = fn.getHttpsCallableFromUrl(URL("https://itemsstreamv2-abc123-uc.a.run.app"))
            .stream(mapOf("chunks" to listOf("docs/1", "docs/2"))).toList()
        assertEquals(3, streamEvents.size)
        val streamDone = asMap((streamEvents.last() as StreamResponse.Result).result.data)
        assertEquals("/", streamDone["rawUrl"])
        assertEquals(2, streamDone["count"])

        // customDomain instance keeps region=us-central1 for legacy *.a.run.app URLs.
        val cdFn = FirebaseFunctions.getInstance(app, "${cfg.hostingUrl}/api")
        assertEquals("itemsEchoV2", callUrl(cdFn, "https://itemsechov2-abc123-uc.a.run.app", mapOf("tag" to "run-from-cd"))["exportName"])

        // Sanitized pyric.functions.url, trimmed projectId, and emulator overrides (secondary + IPv6).
        val plainApp = newApp("kt-run-plain", "  ${cfg.projectId}  ")
        System.setProperty("pyric.functions.url", "  HTTP://user:pass@127.0.0.1:${cfg.primaryPort}///?drop=1#frag  ")
        val plainFn = FirebaseFunctions.getInstance(plainApp)
        assertEquals("primary", callUrl(plainFn, "https://itemsechov2-123456.us-central1.run.app", mapOf("tag" to "run-prop-gw"))["hostLabel"])
        System.clearProperty("pyric.functions.url")

        plainFn.useEmulator("127.0.0.1", cfg.secondaryPort)
        assertEquals("secondary", callUrl(plainFn, "https://itemsechov2-abc123-uc.a.run.app", mapOf("tag" to "run-emu-secondary"))["hostLabel"])

        val ipv6Port = cfg.ipv6Port
        if (ipv6Port != null) {
            plainFn.useFunctionsEmulator("http://[::1]:$ipv6Port")
            assertEquals("primary", callUrl(plainFn, "https://itemsechov2-123456.us-central1.run.app", mapOf("tag" to "run-emu-ipv6"))["hostLabel"])
        }

        // 10.0.2.2 gateway is preserved verbatim for Android emulator callers (no socket opened).
        assertEquals(
            "http://10.0.2.2:5001/${cfg.projectId}/us-central1/itemsechov2?__pyric_run_service=1",
            FunctionsUrlResolver.resolveUrlTarget(
                cfg.projectId, "us-central1",
                URL("https://itemsechov2-123456.us-central1.run.app"),
                "http://10.0.2.2:5001//"
            ).fetchUrl
        )

        println("PYRIC_KT_FUNCTIONS_CLOUD_RUN_VERIFIED=1")
    }

    @Test
    @DisplayName("functions-kotlin#cloud-run-url-rewriting: refuses invalid URLs, gateways, and traversal before I/O")
    fun `refuses invalid Cloud Run URLs gateways and traversal before token lookup or dispatch`() {
        val debugApp = newApp("kt-run-guard-debug")
        val bridge = openBridge(cfg.primaryBridgeUrl)
        FirebaseAppCheck.getInstance(debugApp, bridge)
            .installAppCheckProviderFactory(DebugAppCheckProviderFactory.getInstance(), false)
        val debugFn = Firebase.functions(debugApp)

        val refusedUrls = listOf(
            "http://nevercalledsentinel-abc123-uc.a.run.app",
            "http://nevercalledsentinel-123456.us-central1.run.app",
            "https://nevercalledsentinel-abc123-uc.a.run.app/extra",
            "https://nevercalledsentinel-123456.us-central1.run.app/extra",
            "https://nevercalledsentinel-123456.us-central1.run.app//",
            "https://nevercalledsentinel-123.a.run.app",
            "https://nevercalledsentinel-abc12-uca.a.run.app",
            "https://nevercalledsentinel-123.notaregion.run.app",
            "https://nevercalledsentinel-123.-.run.app",
            "https://nevercalledsentinel-123.us-central1.run.app.example.com",
            "https://sub.nevercalledsentinel-123.us-central1.run.app",
            "https://nevercalledsentinel-abc123-uc.a.run.app:99999",
        )
        for (url in refusedUrls) {
            val ref = debugFn.getHttpsCallableFromUrl(URL(url)) { limitedUseAppCheckTokens = true }
            assertImmediateUnavailable(ref, url)
        }

        // Empty/blank projectId fails UNAVAILABLE before token lookup.
        val providerCalls = AtomicInteger(0)
        fun attachCounter(app: FirebaseApp) {
            FirebaseAppCheck.getInstance(app).installAppCheckProviderFactory(
                AppCheckProviderFactory {
                    AppCheckProvider {
                        providerCalls.incrementAndGet()
                        Tasks.forException(IllegalStateException("should not run"))
                    }
                },
                false
            )
        }
        for ((idx, blankProj) in listOf("", "   ").withIndex()) {
            val blankApp = newApp("kt-run-blank-$idx", blankProj)
            attachCounter(blankApp)
            val blankFn = FirebaseFunctions.getInstance(blankApp)
            blankFn.useEmulator("127.0.0.1", cfg.primaryPort)
            assertImmediateUnavailable(
                blankFn.getHttpsCallableFromUrl(URL("https://nevercalledsentinel-abc123-uc.a.run.app")),
                "blank-project-$idx"
            )
        }

        // Missing or malformed pyric.functions.url fails UNAVAILABLE before token lookup (no fallback to bridge).
        val noBridgeApp = newApp("kt-run-no-bridge")
        attachCounter(noBridgeApp)
        val noBridgeFn = FirebaseFunctions.getInstance(noBridgeApp)
        assertImmediateUnavailable(
            noBridgeFn.getHttpsCallableFromUrl(URL("https://nevercalledsentinel-123456.us-central1.run.app")),
            "missing-gateway"
        )
        System.setProperty("pyric.bridge.url", cfg.primaryBridgeUrl)
        for (badGw in listOf(
            "not-a-url", "ftp://127.0.0.1:${cfg.primaryPort}", "http://",
            "http:///path", "http://127.0.0.1:0", "http://127.0.0.1:99999", "///",
        )) {
            System.setProperty("pyric.functions.url", badGw)
            assertImmediateUnavailable(
                noBridgeFn.getHttpsCallableFromUrl(URL("https://nevercalledsentinel-123456.us-central1.run.app")),
                "bad-gw:$badGw"
            )
        }
        System.clearProperty("pyric.functions.url")
        System.clearProperty("pyric.bridge.url")

        // Region and projectId traversal fail with IllegalArgumentException before token lookup or HTTP I/O.
        val travRegionFn = FirebaseFunctions.getInstance(debugApp, "us-central1/neverCalledSentinel#")
        assertImmediateIllegalArg(
            travRegionFn.getHttpsCallableFromUrl(URL("https://itemsechov2-abc123-uc.a.run.app")) {
                limitedUseAppCheckTokens = true
            },
            "region-fragment-traversal"
        )
        val travHealthFn = FirebaseFunctions.getInstance(debugApp, "../../__pyric")
        assertImmediateIllegalArg(
            travHealthFn.getHttpsCallableFromUrl(URL("https://health-abc123-uc.a.run.app")) {
                limitedUseAppCheckTokens = true
            },
            "region-dot-traversal"
        )
        val travProjApp = newApp("kt-run-trav-proj", "../__pyric")
        attachCounter(travProjApp)
        val travProjFn = FirebaseFunctions.getInstance(travProjApp)
        travProjFn.useEmulator("127.0.0.1", cfg.primaryPort)
        assertImmediateIllegalArg(
            travProjFn.getHttpsCallableFromUrl(URL("https://nevercalledsentinel-123456.us-central1.run.app")),
            "project-dot-traversal"
        )

        assertEquals(0, providerCalls.get())
        assertNull(FirebaseAuth.existingInstanceOrNull(debugApp))

        println("PYRIC_KT_FUNCTIONS_CLOUD_RUN_GUARD_VERIFIED=1")
    }

    companion object {
        private const val APP_ID = "1:000000000000:android:0000000000000005"
    }
}
