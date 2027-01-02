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
import dev.pyric.bridge.PyricBridgeClient
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNotSame
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertSame
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Assumptions
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.DisplayName
import org.junit.jupiter.api.Test
import java.net.URI
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

internal data class KotlinRoutingLiveConfig(
    val primaryUrl: String,
    val primaryBridgeUrl: String,
    val hostingUrl: String,
    val secondaryUrl: String,
    val secondaryBridgeUrl: String,
    val ipv6Url: String?,
    val ipv6BridgeUrl: String?,
    val projectId: String,
    val secondaryProjectId: String
) {
    val primaryPort: Int get() = URI(primaryUrl).port
    val hostingPort: Int get() = URI(hostingUrl).port
    val secondaryPort: Int get() = URI(secondaryUrl).port
    val ipv6Port: Int? get() = ipv6Url?.let { URI(it).port }

    companion object {
        fun requireOrSkip(suiteName: String): KotlinRoutingLiveConfig {
            val requireLive = System.getenv("PYRIC_REQUIRE_FUNCTIONS_ROUTING_LIVE") == "1"
            val primary = System.getenv("PYRIC_TEST_FUNCTIONS_ROUTING_URL")?.trim()?.trimEnd('/')
            val primaryBridge = System.getenv("PYRIC_TEST_FUNCTIONS_ROUTING_BRIDGE_URL")?.trim()
            val hosting = System.getenv("PYRIC_TEST_FUNCTIONS_ROUTING_HOSTING_URL")?.trim()?.trimEnd('/')
            val secondary = System.getenv("PYRIC_TEST_FUNCTIONS_ROUTING_SECONDARY_URL")?.trim()?.trimEnd('/')
            val secondaryBridge = System.getenv("PYRIC_TEST_FUNCTIONS_ROUTING_SECONDARY_BRIDGE_URL")?.trim()
            val missing = primary.isNullOrEmpty() || primaryBridge.isNullOrEmpty() ||
                hosting.isNullOrEmpty() || secondary.isNullOrEmpty() || secondaryBridge.isNullOrEmpty()
            if (missing) {
                if (requireLive) {
                    throw IllegalStateException(
                        "PYRIC_REQUIRE_FUNCTIONS_ROUTING_LIVE=1 requires PYRIC_TEST_FUNCTIONS_ROUTING_* URLs"
                    )
                }
                Assumptions.assumeTrue(false, "Skipping $suiteName: PYRIC_TEST_FUNCTIONS_ROUTING_URL is unset")
            }
            val ipv6 = System.getenv("PYRIC_TEST_FUNCTIONS_ROUTING_IPV6_URL")?.trim()?.trimEnd('/')
                ?.takeIf { it.isNotEmpty() }
            val ipv6Bridge = System.getenv("PYRIC_TEST_FUNCTIONS_ROUTING_IPV6_BRIDGE_URL")?.trim()
                ?.takeIf { it.isNotEmpty() }
            val projectId = System.getenv("PYRIC_TEST_FUNCTIONS_ROUTING_PROJECT_ID")?.trim().orEmpty()
                .ifEmpty { "demo-kotlin-functions-rt" }
            val secondaryProjectId = System.getenv("PYRIC_TEST_FUNCTIONS_ROUTING_SECONDARY_PROJECT_ID")
                ?.trim().orEmpty().ifEmpty { "demo-kotlin-functions-rt-b" }
            return KotlinRoutingLiveConfig(
                primaryUrl = primary!!,
                primaryBridgeUrl = primaryBridge!!,
                hostingUrl = hosting!!,
                secondaryUrl = secondary!!,
                secondaryBridgeUrl = secondaryBridge!!,
                ipv6Url = ipv6,
                ipv6BridgeUrl = ipv6Bridge,
                projectId = projectId,
                secondaryProjectId = secondaryProjectId
            )
        }
    }
}

class FunctionsLiveHostInstanceAndEmulatorTest {
    private lateinit var cfg: KotlinRoutingLiveConfig
    private val bridges = mutableListOf<PyricBridgeClient>()
    private var prevFunctionsUrl: String? = null
    private var prevBridgeUrl: String? = null

    @BeforeEach
    fun setUp() {
        prevFunctionsUrl = System.getProperty("pyric.functions.url")
        prevBridgeUrl = System.getProperty("pyric.bridge.url")
        cfg = KotlinRoutingLiveConfig.requireOrSkip("FunctionsLiveHostInstanceAndEmulatorTest")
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

    private fun makeOptions(projectId: String, appId: String = DEFAULT_APP_ID): FirebaseOptions =
        FirebaseOptions.Builder()
            .setProjectId(projectId)
            .setApiKey("FakeFunctionsLiveKey000000000000")
            .setApplicationId(appId)
            .build()

    private fun openBridge(url: String): PyricBridgeClient {
        val bridge = PyricBridgeClient(url = url)
        bridges.add(bridge)
        return bridge
    }

    @Suppress("UNCHECKED_CAST")
    private fun asMap(value: Any?): Map<String, Any?> = value as Map<String, Any?>

    private fun callMap(fn: FirebaseFunctions, name: String, data: Any? = null): Map<String, Any?> =
        asMap(Tasks.await(fn.getHttpsCallable(name).call(data), 15, TimeUnit.SECONDS).data)

    private fun expectCode(
        expected: FirebaseFunctionsException.Code,
        label: String = "",
        block: () -> Unit
    ): FirebaseFunctionsException {
        val exec = assertThrows(ExecutionException::class.java, block, label)
        val cause = exec.cause
        assertTrue(cause is FirebaseFunctionsException, "$label: expected FirebaseFunctionsException, got $cause")
        val fnEx = cause as FirebaseFunctionsException
        assertEquals(expected, fnEx.code, label)
        return fnEx
    }

    @Test
    @DisplayName("functions-kotlin#instance-scoping: caching, lifecycle, bridge origins, and customDomain rewrites")
    fun `caches singletons per app and regionOrCustomDomain and routes customDomain rewrites`() = runBlocking {
        // Without env vars, system properties, or bridge, calls fail UNAVAILABLE without initializing Auth.
        val lazyDefault = FirebaseFunctions.getInstance()
        assertEquals("us-central1", lazyDefault.region)
        assertNull(lazyDefault.customDomain)
        expectCode(FirebaseFunctionsException.Code.UNAVAILABLE, "unconfigured") {
            Tasks.await(lazyDefault.getHttpsCallable("neverCalledSentinel").call(), 5, TimeUnit.SECONDS)
        }
        assertNull(FirebaseAuth.existingInstanceOrNull(lazyDefault.app))

        // Initializing [DEFAULT] replaces and disposes the lazy default singleton.
        val defaultApp = FirebaseApp.initializeApp(makeOptions(cfg.projectId, DEFAULT_APP_ID))
        val staleTask = lazyDefault.getHttpsCallable("neverCalledSentinel").call()
        assertTrue(staleTask.isComplete, "disposed lazy default call must complete immediately")
        assertEquals(FirebaseFunctionsException.Code.CANCELLED, (staleTask.exception as FirebaseFunctionsException).code)
        val staleStream = assertThrows(FirebaseFunctionsException::class.java) {
            runBlocking { lazyDefault.getHttpsCallable("neverCalledSentinel").stream().toList() }
        }
        assertEquals(FirebaseFunctionsException.Code.CANCELLED, staleStream.code)

        val primaryBridge = openBridge(cfg.primaryBridgeUrl)
        defaultApp.getOrCreateBridgeClient(primaryBridge)

        val def = FirebaseFunctions.getInstance()
        assertNotSame(lazyDefault, def)
        assertSame(def, Firebase.functions)
        assertSame(def, FirebaseFunctions.getInstance(defaultApp))
        assertSame(def, Firebase.functions(defaultApp))
        assertSame(def, FirebaseFunctions.getInstance("us-central1"))
        assertSame(def, Firebase.functions("us-central1"))
        assertSame(def, Firebase.functions(""))
        assertSame(def, FirebaseFunctions.getInstance(defaultApp, "   "))
        assertSame(def, Firebase.functions(defaultApp, " us-central1 "))

        val eu = FirebaseFunctions.getInstance(defaultApp, "europe-west1")
        assertNotSame(def, eu)
        assertSame(eu, Firebase.functions("  europe-west1  "))
        assertSame(eu, Firebase.functions(defaultApp, "europe-west1"))

        // No delimiter collision across app.name and regionOrCustomDomain.
        val appAB = FirebaseApp.initializeApp("a::b", makeOptions(cfg.projectId))
        val appA = FirebaseApp.initializeApp("a", makeOptions(cfg.secondaryProjectId))
        assertNotSame(FirebaseFunctions.getInstance(appAB, "c"), FirebaseFunctions.getInstance(appA, "b::c"))

        // Bridge-derived origin serves default and regional callables.
        val defRes = callMap(def, "itemsEchoV2", mapOf("tag" to "bridge-default"))
        assertEquals("primary", defRes["hostLabel"])
        assertEquals("itemsEchoV2", defRes["exportName"])
        val euRes = callMap(eu, "regionalItemsV2", mapOf("tag" to "bridge-eu"))
        assertEquals("regionalItemsV2", euRes["exportName"])
        assertEquals("europe-west1", euRes["region"])

        // Disposing a cached instance evicts it without terminating the app's shared bridge.
        def.dispose()
        assertFalse(primaryBridge.isDisposed)
        expectCode(FirebaseFunctionsException.Code.CANCELLED, "after-dispose") {
            Tasks.await(def.getHttpsCallable("neverCalledSentinel").call(), 5, TimeUnit.SECONDS)
        }
        val freshDef = FirebaseFunctions.getInstance()
        assertNotSame(def, freshDef)
        assertEquals("primary", callMap(freshDef, "itemsEchoV2", mapOf("tag" to "after-dispose"))["hostLabel"])

        // System-property fallback vs per-app shared bridge precedence and multi-app projectId isolation.
        System.setProperty("pyric.bridge.url", cfg.primaryBridgeUrl)
        val propApp = FirebaseApp.initializeApp("prop-bridge", makeOptions(cfg.projectId))
        assertEquals("primary", callMap(Firebase.functions(propApp), "itemsEchoV2", mapOf("tag" to "prop-bridge"))["hostLabel"])
        System.clearProperty("pyric.bridge.url")

        System.setProperty("pyric.functions.url", "${cfg.primaryUrl}///")
        val secApp = FirebaseApp.initializeApp("secondary-proj", makeOptions(cfg.secondaryProjectId, SECONDARY_APP_ID))
        val secFn = FirebaseFunctions.getInstance(secApp)
        expectCode(FirebaseFunctionsException.Code.NOT_FOUND, "sec-on-primary") {
            callMap(secFn, "itemsEchoV2")
        }
        secApp.getOrCreateBridgeClient(openBridge(cfg.secondaryBridgeUrl))
        assertEquals("secondary", callMap(secFn, "itemsEchoV2", mapOf("tag" to "sec-bridge"))["hostLabel"])

        // Replacing a named app evicts the old singleton; deleting the replaced handle keeps the new one.
        val replacedSec = FirebaseApp.initializeApp("secondary-proj", makeOptions(cfg.projectId, ROTATED_APP_ID))
        val replacedFn = FirebaseFunctions.getInstance(replacedSec)
        assertNotSame(secFn, replacedFn)
        secApp.delete()
        assertThrows(IllegalStateException::class.java) { FirebaseFunctions.getInstance(secApp) }
        assertSame(replacedFn, FirebaseFunctions.getInstance(replacedSec))
        assertEquals("primary", callMap(replacedFn, "itemsEchoV2", mapOf("tag" to "replaced-sec"))["hostLabel"])
        System.clearProperty("pyric.functions.url")

        // IPv6 bridge-derived origin when available.
        val ipv6BridgeUrl = cfg.ipv6BridgeUrl
        if (ipv6BridgeUrl != null) {
            val v6App = FirebaseApp.initializeApp("ipv6-bridge", makeOptions(cfg.projectId))
            v6App.getOrCreateBridgeClient(openBridge(ipv6BridgeUrl))
            assertEquals("primary", callMap(Firebase.functions(v6App), "itemsEchoV2", mapOf("tag" to "ipv6-bridge"))["hostLabel"])
        }

        // customDomain parsing, normalized caching, and Hosting rewrites (root, prefixed, regex, regional, IPv6).
        val rootCd = FirebaseFunctions.getInstance(defaultApp, cfg.primaryUrl)
        val rootRes = callMap(rootCd, "itemsEchoAlias", mapOf("tag" to "cd-root"))
        assertEquals("itemsEchoV2", rootRes["exportName"])
        assertEquals("/itemsEchoAlias", asMap(rootRes["rawRequest"])["xOriginalUrl"])

        val hostingRoot = FirebaseFunctions.getInstance(defaultApp, cfg.hostingUrl)
        assertEquals("itemsEchoV2", callMap(hostingRoot, "api/itemsEcho", mapOf("tag" to "cd-multiseg"))["exportName"])
        val rxRes = callMap(hostingRoot, "rx/items", mapOf("tag" to "cd-regex"))
        assertEquals("/rx/items", asMap(rxRes["rawRequest"])["xOriginalUrl"])

        val hostingApi = FirebaseFunctions.getInstance(
            defaultApp,
            "  HTTP://user:pass@127.0.0.1:${cfg.hostingPort}/api///?drop=1#frag  "
        )
        assertEquals("us-central1", hostingApi.region)
        assertEquals("http://127.0.0.1:${cfg.hostingPort}/api", hostingApi.customDomain)
        assertSame(hostingApi, Firebase.functions(defaultApp, "http://127.0.0.1:${cfg.hostingPort}/api"))
        for ((name, expectedExport) in listOf(
            "itemsEcho" to "itemsEchoV2",
            "euItems" to "regionalItemsV2",
            "multiAsia" to "multiRegionItemsV2",
        )) {
            val res = callMap(hostingApi, name, mapOf("doc" to "docs/doc-1"))
            assertEquals(expectedExport, res["exportName"], name)
            val raw = asMap(res["rawRequest"])
            assertEquals("/api/$name", raw["xOriginalUrl"])
            assertEquals("127.0.0.1:${cfg.hostingPort}", raw["xForwardedHost"])
        }
        val cdErr = expectCode(FirebaseFunctionsException.Code.FAILED_PRECONDITION, "cd-throw") {
            callMap(hostingApi, "itemsEcho", mapOf(
                "mode" to "throw", "code" to "failed-precondition",
                "message" to "item locked", "details" to mapOf("id" to "items/item-1")
            ))
        }
        assertEquals(mapOf("id" to "items/item-1"), cdErr.details)
        val cdStream = hostingApi.getHttpsCallable("itemsStream")
            .stream(mapOf("chunks" to listOf("items/1", "items/2"))).toList()
        assertEquals(3, cdStream.size)
        assertEquals("/api/itemsStream", asMap((cdStream.last() as StreamResponse.Result).result.data)["xOriginalUrl"])

        val localCd = FirebaseFunctions.getInstance(defaultApp, "http://localhost:${cfg.hostingPort}/api")
        assertEquals("itemsEchoV2", callMap(localCd, "itemsEcho", mapOf("tag" to "cd-localhost"))["exportName"])

        val ipv6Port = cfg.ipv6Port
        if (ipv6Port != null) {
            for (v6Domain in listOf("http://[::1]:$ipv6Port/api", "http://[0:0:0:0:0:0:0:1]:$ipv6Port/api")) {
                val v6Cd = FirebaseFunctions.getInstance(defaultApp, v6Domain)
                assertEquals("itemsEchoV2", callMap(v6Cd, "itemsEcho", mapOf("v6Domain" to v6Domain))["exportName"], v6Domain)
            }
        }

        // Off-machine customDomain and region traversal fail before App Check lookup or HTTP I/O.
        val tokenCalls = AtomicInteger(0)
        val guardApp = FirebaseApp.initializeApp("guard-cd", makeOptions(cfg.projectId))
        FirebaseAppCheck.getInstance(guardApp).installAppCheckProviderFactory(
            AppCheckProviderFactory {
                AppCheckProvider {
                    tokenCalls.incrementAndGet()
                    Tasks.forException(IllegalStateException("unused"))
                }
            },
            false
        )
        for (off in listOf(
            "https://functions.example.com/api",
            "http://127.0.0.1:${cfg.hostingPort}@functions.example.com/api",
            "http://localhost.example.com:${cfg.hostingPort}/api",
        )) {
            val task = FirebaseFunctions.getInstance(guardApp, off)
                .getHttpsCallable("neverCalledSentinel") { limitedUseAppCheckTokens = true }.call()
            assertTrue(task.isComplete, off)
            assertEquals(FirebaseFunctionsException.Code.UNAVAILABLE, (task.exception as FirebaseFunctionsException).code, off)
        }
        val travFn = FirebaseFunctions.getInstance(guardApp, "../../__pyric")
        travFn.useEmulator("127.0.0.1", cfg.primaryPort)
        val travTask = travFn.getHttpsCallable("health") { limitedUseAppCheckTokens = true }.call()
        assertTrue(travTask.isComplete && travTask.exception is IllegalArgumentException)
        assertEquals(0, tokenCalls.get())

        // Deleting [DEFAULT] blocks getInstance() until reinitialized.
        defaultApp.delete()
        assertThrows(IllegalStateException::class.java) { FirebaseFunctions.getInstance() }
        assertThrows(IllegalStateException::class.java) { FirebaseFunctions.getInstance(defaultApp) }
        val reborn = FirebaseApp.initializeApp(makeOptions(cfg.projectId, ROTATED_APP_ID))
        assertSame(reborn, FirebaseFunctions.getInstance().app)

        println("PYRIC_KT_FUNCTIONS_INSTANCE_SCOPING_VERIFIED=1")
    }

    @Test
    @DisplayName("functions-kotlin#instance-scoping: isolates Auth and App Check across apps and rotation")
    fun `isolates Auth and App Check headers across apps and default app rotation`() {
        val defaultApp = FirebaseApp.initializeApp(makeOptions(cfg.projectId, DEFAULT_APP_ID))
        val secondaryApp = FirebaseApp.initializeApp("secondary", makeOptions(cfg.projectId, SECONDARY_APP_ID))
        val tertiaryApp = FirebaseApp.initializeApp("tertiary", makeOptions(cfg.projectId, TERTIARY_APP_ID))

        val defBridge = openBridge(cfg.primaryBridgeUrl)
        val defAuth = FirebaseAuth.getInstance(defaultApp, defBridge)
        val defCred = Tasks.await(
            defAuth.createUserWithEmailAndPassword("user-def-${System.nanoTime()}@example.test", "DemoPass!123456"),
            10, TimeUnit.SECONDS
        )
        val defUid = defCred.user!!.uid
        FirebaseAppCheck.getInstance(defaultApp, defBridge)
            .installAppCheckProviderFactory(DebugAppCheckProviderFactory.getInstance(), false)

        val terBridge = openBridge(cfg.primaryBridgeUrl)
        FirebaseAppCheck.getInstance(tertiaryApp, terBridge)
            .installAppCheckProviderFactory(DebugAppCheckProviderFactory.getInstance(), false)

        val defFn = FirebaseFunctions.getInstance()
        val defRes = callMap(defFn, "itemsEnforcedV2", mapOf("tag" to "default-authed"))
        assertEquals(true, asMap(defRes["auth"])["present"])
        assertEquals(defUid, asMap(defRes["auth"])["uid"])
        assertEquals(cfg.projectId, asMap(defRes["auth"])["aud"])
        assertEquals(true, asMap(defRes["app"])["present"])
        assertEquals(DEFAULT_APP_ID, asMap(defRes["app"])["appId"])

        // Intentional limited-use mint #1 on primary.
        val consumeRes = asMap(Tasks.await(
            defFn.getHttpsCallable("itemsConsumeV2") { limitedUseAppCheckTokens = true }
                .call(mapOf("tag" to "default-consume")),
            15, TimeUnit.SECONDS
        ).data)
        assertEquals(false, asMap(consumeRes["app"])["alreadyConsumed"])

        // Unactivated secondary app has zero Auth/App Check bleed and does not initialize FirebaseAuth.
        val secFn = Firebase.functions(secondaryApp)
        secFn.useEmulator("127.0.0.1", cfg.primaryPort)
        val secAnon = callMap(secFn, "itemsEchoV2", mapOf("tag" to "secondary-no-bleed"))
        assertEquals(false, asMap(secAnon["auth"])["present"])
        assertEquals(false, asMap(secAnon["app"])["present"])
        assertNull(FirebaseAuth.existingInstanceOrNull(secondaryApp))

        // Tertiary app sends its own App Check token and no Auth token.
        val terRes = callMap(Firebase.functions(tertiaryApp), "itemsEnforcedV2", mapOf("tag" to "tertiary-appcheck-only"))
        assertEquals(false, asMap(terRes["auth"])["present"])
        assertEquals(TERTIARY_APP_ID, asMap(terRes["app"])["appId"])

        // Secondary app signed in on its own bridge sends its own distinct uid.
        val secAuth = FirebaseAuth.getInstance(secondaryApp, openBridge(cfg.primaryBridgeUrl))
        val secCred = Tasks.await(
            secAuth.createUserWithEmailAndPassword("user-sec-${System.nanoTime()}@example.test", "DemoPass!123456"),
            10, TimeUnit.SECONDS
        )
        val secUid = secCred.user!!.uid
        assertNotEquals(defUid, secUid)
        val secAuthed = callMap(secFn, "itemsEchoV2", mapOf("tag" to "secondary-own-auth"))
        assertEquals(secUid, asMap(secAuthed["auth"])["uid"])
        assertEquals(false, asMap(secAuthed["app"])["present"])

        // Rotating [DEFAULT] clears Auth and App Check and cancels the old singleton.
        FirebaseApp.initializeApp(makeOptions(cfg.projectId, ROTATED_APP_ID))
        val oldTask = defFn.getHttpsCallable("neverCalledSentinel").call()
        assertTrue(oldTask.isComplete)
        assertEquals(FirebaseFunctionsException.Code.CANCELLED, (oldTask.exception as FirebaseFunctionsException).code)
        val rotatedFn = FirebaseFunctions.getInstance()
        rotatedFn.useEmulator("127.0.0.1", cfg.primaryPort)
        val rotatedRes = callMap(rotatedFn, "itemsEchoV2", mapOf("tag" to "rotated-default-no-bleed"))
        assertEquals(false, asMap(rotatedRes["auth"])["present"])
        assertEquals(false, asMap(rotatedRes["app"])["present"])

        println("PYRIC_KT_FUNCTIONS_APP_ISOLATION_VERIFIED=1")
    }

    @Test
    @Suppress("DEPRECATION")
    @DisplayName("functions-kotlin#use-emulator: bounds, IPv6 bracketing, legacy origin, switching, and customDomain override")
    fun `validates and routes useEmulator and useFunctionsEmulator against live hosts`() = runBlocking {
        val app = FirebaseApp.initializeApp(makeOptions(cfg.projectId, DEFAULT_APP_ID))
        System.setProperty("pyric.functions.url", cfg.primaryUrl)

        val defFn = FirebaseFunctions.getInstance(app)
        val euFn = FirebaseFunctions.getInstance(app, "europe-west1")
        val capturedRef = defFn.getHttpsCallable("itemsEchoV2")

        // Preserves 10.0.2.2 verbatim and explicit port bounds 1, 80, 65535 (no socket opened).
        for ((host, port, expected) in listOf(
            Triple("10.0.2.2", 5001, "http://10.0.2.2:5001/${cfg.projectId}/us-central1/itemsEchoV2"),
            Triple("127.0.0.1", 1, "http://127.0.0.1:1/${cfg.projectId}/us-central1/itemsEchoV2"),
            Triple("127.0.0.1", 80, "http://127.0.0.1:80/${cfg.projectId}/us-central1/itemsEchoV2"),
            Triple("127.0.0.1", 65535, "http://127.0.0.1:65535/${cfg.projectId}/us-central1/itemsEchoV2"),
        )) {
            defFn.useEmulator(host, port)
            assertEquals(expected, defFn.getURL("itemsEchoV2").toString())
        }

        for (host in listOf("127.0.0.1", "  127.0.0.1  ", "localhost")) {
            defFn.useEmulator(host, cfg.primaryPort)
            val res = asMap(Tasks.await(capturedRef.call(mapOf("emuHost" to host)), 15, TimeUnit.SECONDS).data)
            assertEquals("primary", res["hostLabel"], host)
            assertEquals("/", asMap(res["rawRequest"])["url"], host)
        }

        // Invalid useEmulator and useFunctionsEmulator calls keep active primary origin intact.
        defFn.useEmulator("127.0.0.1", cfg.primaryPort)
        for ((badHost, badPort) in listOf(
            "" to cfg.primaryPort, "   " to cfg.primaryPort, "[]" to cfg.primaryPort,
            "[::1" to cfg.primaryPort, "::1]" to cfg.primaryPort, "[127.0.0.1]" to cfg.primaryPort,
            "127.0.0.1:${cfg.primaryPort}" to cfg.primaryPort, "http://127.0.0.1" to cfg.primaryPort,
            "ws://127.0.0.1" to cfg.primaryPort, "host with space" to cfg.primaryPort,
            "127.0.0.1/path" to cfg.primaryPort, "user@127.0.0.1" to cfg.primaryPort,
            "127.0.0.1" to 0, "127.0.0.1" to -5, "127.0.0.1" to 65536,
        )) {
            assertThrows(IllegalArgumentException::class.java, { defFn.useEmulator(badHost, badPort) }, "($badHost, $badPort)")
        }
        for (badOrigin in listOf(
            "", "   ", "///", "http://", "ftp://127.0.0.1:${cfg.primaryPort}",
            "http://127.0.0.1:0", "http://127.0.0.1:65536", "http://user@127.0.0.1:${cfg.primaryPort}",
            "http://127.0.0.1:${cfg.primaryPort}?x=1", "http://127.0.0.1:${cfg.primaryPort}/path",
        )) {
            assertThrows(IllegalArgumentException::class.java, { defFn.useFunctionsEmulator(badOrigin) }, badOrigin)
        }
        val v1Res = callMap(defFn, "itemsEchoV1", mapOf("tag" to "emu-still-primary"))
        assertEquals("primary", v1Res["hostLabel"])
        assertEquals("itemsEchoV1", v1Res["exportName"])

        // Legacy useFunctionsEmulator routes HTTP, uppercase/trailing-slash, schemeless, and localhost origins.
        for (origin in listOf(
            "http://127.0.0.1:${cfg.primaryPort}",
            "  HTTP://127.0.0.1:${cfg.primaryPort}///  ",
            "127.0.0.1:${cfg.primaryPort}",
            "localhost:${cfg.primaryPort}",
        )) {
            defFn.useFunctionsEmulator(origin)
            assertEquals("primary", callMap(defFn, "itemsEchoV2", mapOf("legacyOrigin" to origin))["hostLabel"], origin)
        }

        // Switching defFn to secondary redirects pre-captured ref while sibling euFn stays on primary.
        defFn.useEmulator("127.0.0.1", cfg.secondaryPort)
        val switched = asMap(Tasks.await(capturedRef.call(mapOf("tag" to "emu-secondary")), 15, TimeUnit.SECONDS).data)
        assertEquals("secondary", switched["hostLabel"])
        assertEquals("primary", callMap(euFn, "regionalItemsV2", mapOf("tag" to "eu-still-primary"))["hostLabel"])

        // useEmulator and useFunctionsEmulator override both off-machine and loopback customDomain.
        val offMachineCd = FirebaseFunctions.getInstance(app, "https://functions.example.com/api")
        offMachineCd.useEmulator("127.0.0.1", cfg.secondaryPort)
        val streamEvents = offMachineCd.getHttpsCallable("itemsStreamV2")
            .stream(mapOf("chunks" to listOf("items/a", "items/b"))).toList()
        assertEquals(3, streamEvents.size)
        val terminal = asMap((streamEvents.last() as StreamResponse.Result).result.data)
        assertEquals("secondary", terminal["hostLabel"])
        assertEquals(2, terminal["count"])

        val loopbackCd = FirebaseFunctions.getInstance(app, "${cfg.hostingUrl}/api")
        loopbackCd.useEmulator("127.0.0.1", cfg.secondaryPort)
        assertEquals("secondary", callMap(loopbackCd, "itemsEchoV2", mapOf("tag" to "emu-over-loopback-cd"))["hostLabel"])
        loopbackCd.useFunctionsEmulator("127.0.0.1:${cfg.primaryPort}")
        assertEquals("primary", callMap(loopbackCd, "itemsEchoV2", mapOf("tag" to "legacy-over-loopback-cd"))["hostLabel"])

        // IPv6 loopback routing with bare, bracketed, expanded, and legacy origin forms.
        val ipv6Port = cfg.ipv6Port
        if (ipv6Port != null) {
            val v6Fn = FirebaseFunctions(app = app, regionOrCustomDomain = "europe-west1")
            for (v6Host in listOf("::1", "[::1]", "0:0:0:0:0:0:0:1")) {
                v6Fn.useEmulator(v6Host, ipv6Port)
                val res = callMap(v6Fn, "regionalItemsV2", mapOf("v6Host" to v6Host))
                assertEquals("primary", res["hostLabel"], v6Host)
                assertEquals("regionalItemsV2", res["exportName"], v6Host)
            }
            for (v6Origin in listOf(
                "http://[::1]:$ipv6Port/",
                "[::1]:$ipv6Port",
                "http://[0:0:0:0:0:0:0:1]:$ipv6Port",
            )) {
                v6Fn.useFunctionsEmulator(v6Origin)
                assertEquals("regionalItemsV2", callMap(v6Fn, "regionalItemsV2", mapOf("v6Origin" to v6Origin))["exportName"], v6Origin)
            }
            v6Fn.dispose()
        }

        loopbackCd.dispose()
        assertThrows(IllegalStateException::class.java) { loopbackCd.useEmulator("127.0.0.1", cfg.primaryPort) }
        assertThrows(IllegalStateException::class.java) { loopbackCd.useFunctionsEmulator(cfg.primaryUrl) }

        println("PYRIC_KT_FUNCTIONS_EMULATOR_VERIFIED=1")
    }

    companion object {
        private const val DEFAULT_APP_ID = "1:000000000000:android:0000000000000001"
        private const val SECONDARY_APP_ID = "1:000000000000:android:0000000000000002"
        private const val TERTIARY_APP_ID = "1:000000000000:android:0000000000000003"
        private const val ROTATED_APP_ID = "1:000000000000:android:0000000000000004"
    }
}
