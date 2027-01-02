package dev.pyric.functions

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
import com.google.firebase.functions.functions
import com.google.firebase.functions.getHttpsCallable
import com.google.firebase.functions.getHttpsCallableFromUrl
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
import org.junit.jupiter.api.Assertions.assertNotSame
import org.junit.jupiter.api.Assertions.assertSame
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.lang.reflect.Modifier
import java.net.InetSocketAddress
import java.net.URL
import java.nio.charset.StandardCharsets
import java.util.concurrent.Callable
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class FunctionsInstanceScopingTest {
    private val servers = mutableListOf<HttpServer>()
    private var prevFunctionsUrl: String? = null
    private var prevBridgeUrl: String? = null

    @BeforeEach
    fun setUp() {
        prevFunctionsUrl = System.getProperty("pyric.functions.url")
        prevBridgeUrl = System.getProperty("pyric.bridge.url")
        System.clearProperty("pyric.functions.url")
        System.clearProperty("pyric.bridge.url")
        FirebaseFunctions.clearInstancesForTest()
        FirebaseAuth.clearInstancesForTest()
        FirebaseAppCheck.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()
    }

    @AfterEach
    fun tearDown() {
        for (server in servers) {
            server.stop(0)
            (server.executor as? java.util.concurrent.ExecutorService)?.shutdownNow()
        }
        servers.clear()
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

    private fun newApp(name: String, projectId: String = "demo-project"): FirebaseApp =
        FirebaseApp.initializeApp(
            name,
            FirebaseOptions.Builder()
                .setProjectId(projectId)
                .setApiKey("FakeApiKey0000000000000000")
                .setApplicationId("1:000000000000:android:0000000000000001")
                .build()
        )

    @Test
    fun `scopes singletons without delimiter collision and handles dispose and deleted apps`(): Unit = runBlocking {
        for (params in listOf(
            emptyArray<Class<*>>(),
            arrayOf(FirebaseApp::class.java),
            arrayOf(String::class.java),
            arrayOf(FirebaseApp::class.java, String::class.java),
        )) {
            val method = FirebaseFunctions::class.java.getMethod("getInstance", *params)
            assertTrue(Modifier.isStatic(method.modifiers), method.toString())
        }

        val def = FirebaseFunctions.getInstance()
        assertSame(def, Firebase.functions)
        assertSame(def, FirebaseFunctions.getInstance(FirebaseApp.getInstance()))
        assertSame(def, FirebaseFunctions.getInstance("us-central1"))
        assertSame(def, Firebase.functions(""))
        assertSame(def, Firebase.functions("   "))
        assertSame(def, Firebase.functions(" us-central1 "))
        assertSame(FirebaseFunctions.getInstance("europe-west1"), Firebase.functions("  europe-west1  "))

        val app = newApp("scope-app")
        val cdA = FirebaseFunctions.getInstance(app, "http://127.0.0.1:5001/api")
        val cdB = Firebase.functions(app, "  HTTP://user:pass@127.0.0.1:5001/api///?drop=1#frag  ")
        assertSame(cdA, cdB)
        assertNotSame(cdA, FirebaseFunctions.getInstance(app, "https://127.0.0.1:5001/api"))
        assertNotSame(cdA, FirebaseFunctions.getInstance(app, "http://127.0.0.1:5001"))

        val appAB = newApp("a::b", "proj-ab")
        val appA = newApp("a", "proj-a")
        val fnAB = FirebaseFunctions.getInstance(appAB, "c")
        val fnA = FirebaseFunctions.getInstance(appA, "b::c")
        assertNotSame(fnAB, fnA)
        assertSame(appAB, fnAB.app)
        assertSame(appA, fnA.app)

        // Standalone dispose does not evict cached singleton; cached dispose does.
        val cached = FirebaseFunctions.getInstance(app)
        val standalone = FirebaseFunctions(app = app)
        standalone.dispose()
        assertTrue(standalone.isDisposed)
        assertFalse(cached.isDisposed)
        assertSame(cached, FirebaseFunctions.getInstance(app))
        cached.useEmulator("127.0.0.1", 5001)
        cached.dispose()
        cached.dispose()
        assertTrue(cached.isDisposed)
        val postDispose = cached.getHttpsCallable("itemsEcho").call()
        assertTrue(postDispose.isComplete)
        assertEquals(FirebaseFunctionsException.Code.CANCELLED, (postDispose.exception as FirebaseFunctionsException).code)
        val streamErr = assertThrows(FirebaseFunctionsException::class.java) {
            runBlocking { cached.getHttpsCallable("itemsEcho").stream().toList() }
        }
        assertEquals(FirebaseFunctionsException.Code.CANCELLED, streamErr.code)
        val fresh = FirebaseFunctions.getInstance(app)
        assertNotSame(cached, fresh)

        // Deleted app throws IllegalStateException and cannot poison recreated same-name app.
        app.delete()
        assertTrue(fresh.isDisposed)
        assertThrows(IllegalStateException::class.java) { FirebaseFunctions.getInstance(app) }
        val reborn = newApp("scope-app", "proj-reborn")
        val rebornFn = FirebaseFunctions.getInstance(reborn)
        assertSame(reborn, rebornFn.app)
        assertNotSame(fresh, rebornFn)

        // Concurrent getInstance yields one singleton; clearInstancesForTest disposes it.
        val pool = Executors.newFixedThreadPool(6)
        try {
            val futures = pool.invokeAll(List(12) {
                Callable { FirebaseFunctions.getInstance(reborn, "asia-northeast1") }
            })
            val first = futures.first().get(5, TimeUnit.SECONDS)
            for (future in futures) {
                assertSame(first, future.get(5, TimeUnit.SECONDS))
            }
            FirebaseFunctions.clearInstancesForTest()
            assertTrue(first.isDisposed)
            assertNotSame(first, FirebaseFunctions.getInstance(reborn, "asia-northeast1"))
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun `refuses invalid routing before token lookup and cancels in-flight call on dispose`(): Unit = runBlocking {
        val paths = CopyOnWriteArrayList<String>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.executor = Executors.newCachedThreadPool()
        server.createContext("/") { ex ->
            ex.requestBody.readBytes()
            paths.add(ex.requestURI.rawPath)
            val bytes = """{"result":{"ok":true}}""".toByteArray(StandardCharsets.UTF_8)
            ex.responseHeaders.set("Content-Type", "application/json")
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.start()
        servers.add(server)

        val authCalls = AtomicInteger(0)
        val appCheckCalls = AtomicInteger(0)
        val transport = InMemoryBridgeTransport()
        transport.onServerReceive { raw ->
            val msg = JsonCodec.decodeMap(raw)
            when (msg["type"]) {
                "attach" -> transport.sendToClient("""{"type":"attach-ack","protocol":1,"peerConnected":true}""")
                "worker-sub" -> transport.sendToClient("""{"type":"worker-snap","subId":"${msg["subId"]}","value":null}""")
                "worker-op" -> {
                    val id = msg["id"] as String
                    when ((msg["op"] as Map<*, *>)["method"]) {
                        "auth.signInEmail" -> transport.sendToClient(
                            """{"type":"worker-res","id":"$id","ok":true,"value":{"user":{"uid":"user-1","email":"user-1@example.test","isAnonymous":false,"providerId":"firebase"}}}"""
                        )
                        "auth.getIdTokenResult" -> {
                            authCalls.incrementAndGet()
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
        val app = newApp("preflight-app")
        Tasks.await(FirebaseAuth.getInstance(app, bridge).signInWithEmailAndPassword("user-1@example.test", "Secret123!"))
        FirebaseAppCheck.getInstance(app, bridge)
            .installAppCheckProviderFactory(DebugAppCheckProviderFactory.getInstance(), false)
        val fn = FirebaseFunctions.getInstance(app)
        fn.useEmulator("127.0.0.1", server.address.port)
        val authBefore = authCalls.get()
        val acBefore = appCheckCalls.get()

        val refusedRun = fn.getHttpsCallableFromUrl(URL("http://items-abc12-uc.a.run.app")) {
            limitedUseAppCheckTokens = true
        }.call()
        assertTrue(refusedRun.isComplete && !refusedRun.isSuccessful)
        assertEquals(FirebaseFunctionsException.Code.UNAVAILABLE, (refusedRun.exception as FirebaseFunctionsException).code)

        val offCd = FirebaseFunctions.getInstance(app, "https://functions.example.com/api")
            .getHttpsCallable("itemsEcho") { limitedUseAppCheckTokens = true }.call()
        assertEquals(FirebaseFunctionsException.Code.UNAVAILABLE, (offCd.exception as FirebaseFunctionsException).code)

        val travFn = FirebaseFunctions.getInstance(app, "us-central1/neverCalledSentinel#")
        travFn.useEmulator("127.0.0.1", server.address.port)
        val travTask = travFn.getHttpsCallable("itemsEcho") { limitedUseAppCheckTokens = true }.call()
        assertTrue(travTask.isComplete && travTask.exception is IllegalArgumentException)

        assertEquals(0, paths.size)
        assertEquals(authBefore, authCalls.get())
        assertEquals(acBefore, appCheckCalls.get())

        // Malformed pyric.functions.url fails UNAVAILABLE before custom AppCheckProvider runs.
        val providerCalls = AtomicInteger(0)
        val noBridgeApp = newApp("bad-gw-app")
        FirebaseAppCheck.getInstance(noBridgeApp).installAppCheckProviderFactory(
            AppCheckProviderFactory {
                AppCheckProvider {
                    providerCalls.incrementAndGet()
                    Tasks.forException(IllegalStateException("unused"))
                }
            },
            false
        )
        System.setProperty("pyric.functions.url", "ftp://127.0.0.1:${server.address.port}")
        val badGwTask = FirebaseFunctions.getInstance(noBridgeApp)
            .getHttpsCallableFromUrl(URL("https://items-123456.us-central1.run.app")).call()
        assertTrue(badGwTask.isComplete)
        assertFalse(badGwTask.isSuccessful)
        assertEquals(FirebaseFunctionsException.Code.UNAVAILABLE, (badGwTask.exception as FirebaseFunctionsException).code)
        assertEquals(0, providerCalls.get())

        // In-flight call is cancelled promptly with Code.CANCELLED when dispose() runs.
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val slow = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        slow.executor = Executors.newCachedThreadPool()
        slow.createContext("/") { ex ->
            entered.countDown()
            release.await(5, TimeUnit.SECONDS)
            runCatching { ex.close() }
        }
        slow.start()
        servers.add(slow)
        val slowFn = FirebaseFunctions.getInstance(newApp("slow-app"))
        slowFn.useEmulator("127.0.0.1", slow.address.port)
        val inFlight = slowFn.getHttpsCallable("itemsEcho").call()
        assertTrue(entered.await(5, TimeUnit.SECONDS))
        slowFn.dispose()
        val exec = assertThrows(ExecutionException::class.java) { Tasks.await(inFlight, 5, TimeUnit.SECONDS) }
        release.countDown()
        assertEquals(FirebaseFunctionsException.Code.CANCELLED, (exec.cause as FirebaseFunctionsException).code)
        val awaited = assertThrows(FirebaseFunctionsException::class.java) { runBlocking { inFlight.await() } }
        assertEquals(FirebaseFunctionsException.Code.CANCELLED, awaited.code)
    }
}
