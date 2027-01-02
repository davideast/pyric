package dev.pyric.functions

import com.google.android.gms.tasks.Tasks
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.appcheck.FirebaseAppCheck
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.functions.FirebaseFunctions
import com.google.firebase.functions.FirebaseFunctionsException
import com.google.firebase.functions.FunctionsUrlResolver
import com.sun.net.httpserver.HttpServer
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.net.InetSocketAddress
import java.net.URL
import java.nio.charset.StandardCharsets
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class FunctionsRoutingTest {
    private val servers = mutableListOf<HttpServer>()

    @BeforeEach
    fun setUp() {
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
        FirebaseFunctions.clearInstancesForTest()
        FirebaseAuth.clearInstancesForTest()
        FirebaseAppCheck.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()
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

    private fun assertUnavailable(label: String, block: () -> Unit) {
        val ex = assertThrows(FirebaseFunctionsException::class.java, block, label)
        assertEquals(FirebaseFunctionsException.Code.UNAVAILABLE, ex.code, label)
    }

    private fun startEchoServer(paths: CopyOnWriteArrayList<String>): HttpServer {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.executor = Executors.newCachedThreadPool()
        server.createContext("/") { ex ->
            ex.requestBody.readBytes()
            val query = ex.requestURI.rawQuery
            val full = if (query == null) ex.requestURI.rawPath else "${ex.requestURI.rawPath}?$query"
            paths.add(full)
            val bytes = """{"result":{"path":"$full"}}""".toByteArray(StandardCharsets.UTF_8)
            ex.responseHeaders.set("Content-Type", "application/json")
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.start()
        servers.add(server)
        return server
    }

    @Test
    fun `formats valid emulator hosts and rejects malformed hosts and ports without clobbering`() {
        val valid = listOf(
            Triple("127.0.0.1", 1, "http://127.0.0.1:1"),
            Triple("127.0.0.1", 80, "http://127.0.0.1:80"),
            Triple("127.0.0.1", 443, "http://127.0.0.1:443"),
            Triple("127.0.0.1", 65535, "http://127.0.0.1:65535"),
            Triple("  10.0.2.2  ", 5001, "http://10.0.2.2:5001"),
            Triple("localhost", 5001, "http://localhost:5001"),
            Triple("LOCALHOST", 5001, "http://localhost:5001"),
            Triple("192.168.1.10", 5001, "http://192.168.1.10:5001"),
            Triple("::1", 5001, "http://[::1]:5001"),
            Triple("[::1]", 5001, "http://[::1]:5001"),
            Triple("0:0:0:0:0:0:0:1", 5001, "http://[0:0:0:0:0:0:0:1]:5001"),
            Triple("[0:0:0:0:0:0:0:1]", 5001, "http://[0:0:0:0:0:0:0:1]:5001"),
            Triple("2001:db8::1", 5001, "http://[2001:db8::1]:5001"),
            Triple("::ffff:127.0.0.1", 5001, "http://[::ffff:127.0.0.1]:5001"),
        )
        for ((host, port, expected) in valid) {
            assertEquals(expected, FunctionsUrlResolver.formatEmulatorOrigin(host, port), "($host, $port)")
        }

        val invalid = listOf(
            "" to 5001, "   " to 5001, "[]" to 5001, "[::1" to 5001, "::1]" to 5001,
            "[[::1]]" to 5001, "[127.0.0.1]" to 5001, "[10.0.2.2]" to 5001, "[localhost]" to 5001,
            "[not-ipv6]" to 5001, ":::" to 5001, "1:2:3" to 5001, "1::2::3" to 5001,
            "1:2:3:4:5:6:7::8" to 5001, "1:2:3:4:5:6:7:8:9" to 5001, "127.0.0.1::1" to 5001,
            "::01.2.3.4" to 5001, "::1:" to 5001, ":1::" to 5001,
            "127.0.0.1:5001" to 5001, "localhost:8080" to 5001, "127.0.0.1:" to 5001,
            "[::1]:9999" to 5001, "http://127.0.0.1" to 5001, "https://127.0.0.1" to 5001,
            "http://" to 5001, "ws://127.0.0.1" to 5001, "ftp://127.0.0.1" to 5001,
            "host with space" to 5001, "127.0.0.1/path" to 5001, "127.0.0.1?x=1" to 5001,
            "127.0.0.1#frag" to 5001, "user@127.0.0.1" to 5001, "user:pass@127.0.0.1" to 5001,
            "127.0.0.1\\evil" to 5001, "127.0.0.1%2f" to 5001, "fe80::1%eth0" to 5001,
            "a\rb" to 5001, "127.0.0.1\u0000" to 5001, "127.0.0.1\u007f" to 5001,
            "127.0.0.1" to Int.MIN_VALUE, "127.0.0.1" to -1, "127.0.0.1" to 0,
            "127.0.0.1" to 65536, "127.0.0.1" to 100_000, "127.0.0.1" to Int.MAX_VALUE,
        )
        val app = newApp("emu-host-app")
        val fn = FirebaseFunctions.getInstance(app, "https://functions.example.com/api")
        fn.useEmulator("10.0.2.2", 5001)
        for ((host, port) in invalid) {
            assertThrows(IllegalArgumentException::class.java, {
                FunctionsUrlResolver.formatEmulatorOrigin(host, port)
            }, "format($host, $port)")
            assertThrows(IllegalArgumentException::class.java, {
                fn.useEmulator(host, port)
            }, "useEmulator($host, $port)")
        }
        assertEquals("http://10.0.2.2:5001/demo-project/us-central1/itemsEcho", fn.getURL("itemsEcho").toString())
        fn.useEmulator("127.0.0.1", 80)
        assertEquals("http://127.0.0.1:80/demo-project/us-central1/itemsEcho", fn.getURL("itemsEcho").toString())
    }

    @Test
    @Suppress("DEPRECATION")
    fun `validates legacy useFunctionsEmulator origins and overrides customDomain`() {
        val valid = listOf(
            "http://127.0.0.1:5001" to "http://127.0.0.1:5001",
            "  HTTP://127.0.0.1:5001///  " to "http://127.0.0.1:5001",
            "https://127.0.0.1:5001/" to "https://127.0.0.1:5001",
            "127.0.0.1:5001" to "http://127.0.0.1:5001",
            "127.0.0.1:5001/" to "http://127.0.0.1:5001",
            "10.0.2.2:5001" to "http://10.0.2.2:5001",
            "http://10.0.2.2:5001" to "http://10.0.2.2:5001",
            "http://127.0.0.1" to "http://127.0.0.1",
            "http://127.0.0.1:80" to "http://127.0.0.1:80",
            "http://[::1]:5001" to "http://[::1]:5001",
            "[::1]:5001" to "http://[::1]:5001",
            "http://[0:0:0:0:0:0:0:1]:5001/" to "http://[0:0:0:0:0:0:0:1]:5001",
        )
        for ((raw, expected) in valid) {
            assertEquals(expected, FunctionsUrlResolver.formatLegacyEmulatorOrigin(raw), raw)
        }

        val invalid = listOf(
            "", "   ", "///", "http://", "https:///", "http:",
            "ftp://127.0.0.1:5001", "ws://127.0.0.1:5001", "javascript:alert(1)",
            "//127.0.0.1:5001", "http://:5001", "http://127.0.0.1:",
            "http://127.0.0.1:0", "http://127.0.0.1:65536", "http://127.0.0.1:99999999999",
            "http://127.0.0.1:abc", "http://::1:5001", "http://[::1:5001",
            "http://[]:5001", "http://[127.0.0.1]:5001", "http://[fe80::1%25eth0]:5001",
            "http://user:pass@127.0.0.1:5001", "http://user@127.0.0.1:5001", "http://@127.0.0.1:5001",
            "http://127.0.0.1:5001?x=1", "http://127.0.0.1:5001?",
            "http://127.0.0.1:5001#frag", "http://127.0.0.1:5001#",
            "http://127.0.0.1:5001/path", "http://127.0.0.1:5001\\evil",
            "http://host with space:5001", "http://127.0.0.1:5001\u0000",
        )
        val paths = CopyOnWriteArrayList<String>()
        val server = startEchoServer(paths)
        val app = newApp("emu-legacy-app")
        val fn = FirebaseFunctions.getInstance(app, "http://127.0.0.1:1/rewritten")
        fn.useFunctionsEmulator("  HTTP://127.0.0.1:${server.address.port}///  ")
        for (raw in invalid) {
            assertThrows(IllegalArgumentException::class.java, {
                fn.useFunctionsEmulator(raw)
            }, "origin='$raw'")
        }
        val res = Tasks.await(fn.getHttpsCallable("itemsEcho").call(null), 5, TimeUnit.SECONDS)
        assertEquals("/demo-project/us-central1/itemsEcho", (res.data as Map<*, *>)["path"])
        assertEquals(listOf("/demo-project/us-central1/itemsEcho"), paths.toList())

        val offMachine = FirebaseFunctions.getInstance(app, "https://functions.example.com/api")
        offMachine.useEmulator("127.0.0.1", server.address.port)
        val offRes = Tasks.await(offMachine.getHttpsCallable("itemsEcho").call(null), 5, TimeUnit.SECONDS)
        assertEquals("/demo-project/us-central1/itemsEcho", (offRes.data as Map<*, *>)["path"])

        // Malformed emulatorOrigin never falls back to customDomain or gatewayOrigin.
        assertUnavailable("malformed-emu-named") {
            FunctionsUrlResolver.resolveNamedTarget(
                projectId = "demo-project",
                region = "us-central1",
                customDomain = "http://127.0.0.1:5050/api",
                name = "itemsEcho",
                gatewayOrigin = "http://127.0.0.1:4400",
                emulatorOrigin = "ftp://127.0.0.1:5001"
            )
        }
        assertUnavailable("empty-project-emu") {
            FunctionsUrlResolver.resolveNamedTarget(
                projectId = "   ",
                region = "us-central1",
                customDomain = "https://functions.example.com",
                name = "itemsEcho",
                gatewayOrigin = null,
                emulatorOrigin = "http://127.0.0.1:5001"
            )
        }

        fn.dispose()
        assertThrows(IllegalStateException::class.java) { fn.useEmulator("127.0.0.1", 5001) }
        assertThrows(IllegalStateException::class.java) { fn.useFunctionsEmulator("http://127.0.0.1:5001") }
    }

    @Test
    fun `parses regionOrCustomDomain and bridgeUrlToHttpOrigin and checks loopback and same-origin`() {
        for (blank in listOf("", "   ")) {
            val parsed = FunctionsUrlResolver.parseRegionOrCustomDomain(blank)
            assertEquals("us-central1", parsed.region)
            assertNull(parsed.customDomain)
        }
        assertEquals("europe-west1", FunctionsUrlResolver.parseRegionOrCustomDomain("  europe-west1  ").region)
        assertEquals(
            "http://localhost:5000/api",
            FunctionsUrlResolver.parseRegionOrCustomDomain("  HTTP://user:pass@LOCALHOST:5000/api///?x=1#frag  ").customDomain
        )
        assertEquals(
            "https://127.0.0.1:443/a%20b",
            FunctionsUrlResolver.parseRegionOrCustomDomain("https://127.0.0.1:443/a%20b/").customDomain
        )
        assertEquals(
            "http://127.0.0.1:80",
            FunctionsUrlResolver.parseRegionOrCustomDomain("http://127.0.0.1:80/").customDomain
        )
        assertEquals(
            "http://[::1]:5050/api",
            FunctionsUrlResolver.parseRegionOrCustomDomain("http://[::1]:5050/api/").customDomain
        )
        assertEquals(
            "http://10.0.2.2:5050/api",
            FunctionsUrlResolver.parseRegionOrCustomDomain("http://10.0.2.2:5050/api/").customDomain
        )
        for (nonDomain in listOf(
            "ftp://127.0.0.1:5000", "ws://127.0.0.1:5000", "http://", "http://:8080",
            "http://user@", "http://127.0.0.1:", "http://127.0.0.1:0", "http://127.0.0.1:65536",
            "http://127.0.0.1:abc", "http://127.0.0.1:99999999999",
        )) {
            assertNull(FunctionsUrlResolver.parseRegionOrCustomDomain(nonDomain).customDomain, nonDomain)
        }

        for (ok in listOf("127.0.0.1", "localhost", "LOCALHOST", "::1", "[::1]", "0:0:0:0:0:0:0:1", "[0:0:0:0:0:0:0:1]", "0::1", "::0001")) {
            assertTrue(FunctionsUrlResolver.isLoopbackHost(ok), ok)
        }
        for (bad in listOf(null, "", " 127.0.0.1 ", "0.0.0.0", "::", "[]", "[127.0.0.1]", "[localhost]", "[::1", "::ffff:127.0.0.1", "127.0.0.2", "10.0.2.2", "localhost.", "localhost.example.com")) {
            assertFalse(FunctionsUrlResolver.isLoopbackHost(bad), "bad=$bad")
        }

        assertEquals("http://127.0.0.1:5001", FunctionsUrlResolver.bridgeUrlToHttpOrigin("ws://user:pass@127.0.0.1:5001/__pyric/sandbox?a=1#b"))
        assertEquals("https://localhost:5001", FunctionsUrlResolver.bridgeUrlToHttpOrigin("  WSS://LOCALHOST:5001/__pyric/sandbox  "))
        assertEquals("http://[::1]:5001", FunctionsUrlResolver.bridgeUrlToHttpOrigin("ws://[::1]:5001/__pyric/sandbox"))
        assertEquals("http://10.0.2.2:5001", FunctionsUrlResolver.bridgeUrlToHttpOrigin("ws://10.0.2.2:5001/__pyric/sandbox"))
        assertEquals("https://127.0.0.1:5001", FunctionsUrlResolver.bridgeUrlToHttpOrigin("https://127.0.0.1:5001/x"))
        for (badBridge in listOf(
            null, "", "   ", "ftp://127.0.0.1:5001", "ws://", "ws://:5001",
            "ws://127.0.0.1:", "ws://127.0.0.1:0", "ws://127.0.0.1:99999", "ws://127.0.0.1:abc",
        )) {
            assertNull(FunctionsUrlResolver.bridgeUrlToHttpOrigin(badBridge), "bridge=$badBridge")
        }

        // Loopback customDomains (including expanded IPv6) work even with malformed gatewayOrigin.
        for (okHost in listOf("127.0.0.1", "localhost", "LOCALHOST", "[::1]", "[0:0:0:0:0:0:0:1]", "[0::1]", "[::0001]")) {
            val resolved = FunctionsUrlResolver.resolveNamedTarget(
                projectId = "",
                region = "us-central1",
                customDomain = "http://user:pass@$okHost:5050/api///?drop=1#frag",
                name = "itemsEcho",
                gatewayOrigin = "http://[::1",
                emulatorOrigin = "   "
            )
            assertEquals("http://${okHost.lowercase()}:5050/api/itemsEcho", resolved.fetchUrl, okHost)
        }
        // Same-origin preserves 10.0.2.2, matches default ports, and matches equivalent IPv6 literals.
        assertEquals(
            "http://10.0.2.2:5050/api/itemsEcho",
            FunctionsUrlResolver.resolveNamedTarget(
                "demo-project", "us-central1", "http://10.0.2.2:5050/api", "itemsEcho", "  http://10.0.2.2:5050  "
            ).fetchUrl
        )
        assertEquals(
            "https://gateway.example.test:443/api/itemsEcho",
            FunctionsUrlResolver.resolveNamedTarget(
                "demo-project", "us-central1", "https://gateway.example.test:443/api", "itemsEcho", "https://gateway.example.test"
            ).fetchUrl
        )
        assertEquals(
            "https://[2001:db8::1]:8443/api/itemsEcho",
            FunctionsUrlResolver.resolveNamedTarget(
                "demo-project", "us-central1", "https://[2001:db8::1]:8443/api", "itemsEcho", "https://[2001:0db8::1]:8443"
            ).fetchUrl
        )
        for (badDomain in listOf(
            "", "   ", "ftp://127.0.0.1:5000", "file://localhost/etc", "ws://127.0.0.1:5000",
            "//127.0.0.1:5000", "http://", "http:///path", "http://[::1", "http://127.0.0.1:0",
            "http://127.0.0.1:99999", "http://0.0.0.0:5000", "http://[::]:5000",
            "http://[::ffff:127.0.0.1]:5000", "http://127.0.0.2:5000", "http://10.0.2.2:5050",
            "http://[127.0.0.1]:5000", "http://localhost.example.com:5000",
            "http://127.0.0.1.example.com:5000", "http://127.0.0.1:5000@functions.example.com",
            "http://gateway.example.test/api", "https://gateway.example.test:8443/api",
        )) {
            assertUnavailable("customDomain=$badDomain") {
                FunctionsUrlResolver.resolveNamedTarget(
                    "demo-project", "us-central1", badDomain, "itemsEcho", "https://gateway.example.test"
                )
            }
        }
        for (badGw in listOf(null, "", "   ", "///", "http://", "http:///path", "http://:4400", "http://127.0.0.1:0", "http://127.0.0.1:99999", "ftp://127.0.0.1:4400")) {
            assertUnavailable("namedGw=$badGw") {
                FunctionsUrlResolver.resolveNamedTarget("demo-project", "us-central1", null, "itemsEcho", badGw)
            }
        }
        assertUnavailable("blank-projectId") {
            FunctionsUrlResolver.resolveNamedTarget("   ", "us-central1", null, "itemsEcho", "http://127.0.0.1:4400")
        }
    }

    @Test
    fun `rewrites Cloud Run URLs and refuses malformed hosts gateways and traversal segments`() {
        assertEquals(
            "http://127.0.0.1:4510/demo-project/us-central1/itemsechov2?__pyric_run_service=1",
            FunctionsUrlResolver.resolveUrlTarget(
                "  demo-project  ", "   ",
                URL("https://itemsechov2-abc123-uc.a.run.app/?drop=1#frag"),
                "  HTTP://user:pass@127.0.0.1:4510///?x=1#y  "
            ).fetchUrl
        )
        assertEquals(
            "http://10.0.2.2:4510/demo-project/europe-west1/items-echo-12?__pyric_run_service=1",
            FunctionsUrlResolver.resolveUrlTarget(
                "demo-project", "  europe-west1  ",
                URL("https://Items-Echo-12-AbC123-EW.A.RUN.APP/"),
                "http://10.0.2.2:4510///"
            ).fetchUrl
        )
        assertEquals(
            "http://10.0.2.2:5001/demo-project/asia-northeast1/multiregionitemsv2?__pyric_run_service=1",
            FunctionsUrlResolver.resolveUrlTarget(
                projectId = "demo-project",
                region = "us-central1",
                url = URL("https://MultiRegionItemsV2-123456789.ASIA-NORTHEAST1.RUN.APP/?k=v#h"),
                gatewayOrigin = "http://127.0.0.1:4510",
                emulatorOrigin = "http://10.0.2.2:5001//"
            ).fetchUrl
        )
        assertEquals(
            "http://[0:0:0:0:0:0:0:1]:4510/api/itemsEcho",
            FunctionsUrlResolver.resolveUrlTarget(
                "demo-project", "us-central1",
                URL("http://[0:0:0:0:0:0:0:1]:4510/api/itemsEcho"),
                "http://[::1"
            ).fetchUrl
        )

        for (refused in listOf(
            "http://itemsechov2-abc123-uc.a.run.app",
            "http://itemsechov2-123456.us-central1.run.app",
            "https://itemsechov2-abc123-uc.a.run.app/extra",
            "https://itemsechov2-123456.us-central1.run.app/extra",
            "https://itemsechov2-123456.us-central1.run.app//",
            "https://-abc12-uc.a.run.app",
            "https://--abc12-uc.a.run.app",
            "https://itemsechov2-uc.a.run.app",
            "https://itemsechov2-123.a.run.app",
            "https://itemsechov2-abc12-uca.a.run.app",
            "https://itemsechov2-abc12-u1.a.run.app",
            "https://itemsechov2-abc.us-central1.run.app",
            "https://itemsechov2-123.notaregion.run.app",
            "https://itemsechov2-123.us-central.run.app",
            "https://itemsechov2-123.bad-region-1.run.app",
            "https://itemsechov2-123.-.run.app",
            "https://itemsechov2-123.us-central1.run.app.example.com",
            "https://sub.itemsechov2-123.us-central1.run.app",
            "https://itemsechov2-abc12-uc.a.run.app.",
            "https://run.app",
            "https://a.run.app",
            "https://itemsechov2-abc12-uc.a.run.app:99999",
            "http://127.0.0.1:99999/itemsEcho",
        )) {
            assertUnavailable(refused) {
                FunctionsUrlResolver.resolveUrlTarget("demo-project", "us-central1", URL(refused), "http://127.0.0.1:4510")
            }
        }
        for (badGw in listOf(null, "", "   ", "///", "not-a-url", "ftp://127.0.0.1:4510", "http://", "http:///path", "http://:4510", "http://[::1", "http://127.0.0.1:0", "http://127.0.0.1:99999")) {
            assertUnavailable("runGw=$badGw") {
                FunctionsUrlResolver.resolveUrlTarget(
                    "demo-project", "us-central1", URL("https://itemsechov2-123456.us-central1.run.app"), badGw
                )
            }
        }
        assertUnavailable("malformed-emu-url") {
            FunctionsUrlResolver.resolveUrlTarget(
                projectId = "demo-project",
                region = "us-central1",
                url = URL("https://itemsechov2-123456.us-central1.run.app"),
                gatewayOrigin = "http://127.0.0.1:4510",
                emulatorOrigin = "http://[::1"
            )
        }
        for (blankProj in listOf("", "   ")) {
            assertUnavailable("runProj='$blankProj'") {
                FunctionsUrlResolver.resolveUrlTarget(
                    blankProj, "us-central1", URL("https://itemsechov2-abc12-uc.a.run.app"), "http://127.0.0.1:4510"
                )
            }
        }

        val badSegments = listOf(
            ".", "..", "%2e", "%2e%2e", "../../__pyric", "us-central1/neverCalledSentinel#",
            "us?x=1", "us#f", "us\\a", "us\na", "us\u0000a", "us\u007fa",
        )
        for (bad in badSegments + listOf("", "   ")) {
            assertThrows(IllegalArgumentException::class.java, {
                FunctionsUrlResolver.resolveNamedTarget("demo-project", bad, null, "health", "http://127.0.0.1:4510")
            }, "namedRegion='$bad'")
        }
        for (bad in badSegments) {
            assertThrows(IllegalArgumentException::class.java, {
                FunctionsUrlResolver.resolveNamedTarget(bad, "us-central1", null, "health", "http://127.0.0.1:4510")
            }, "namedProject='$bad'")
            assertThrows(IllegalArgumentException::class.java, {
                FunctionsUrlResolver.resolveUrlTarget(
                    "demo-project", bad, URL("https://itemsechov2-abc12-uc.a.run.app"), "http://127.0.0.1:4510"
                )
            }, "legacyRegion='$bad'")
            assertThrows(IllegalArgumentException::class.java, {
                FunctionsUrlResolver.resolveUrlTarget(
                    bad, "us-central1", URL("https://itemsechov2-123456.us-central1.run.app"), "http://127.0.0.1:4510"
                )
            }, "regionalProject='$bad'")
        }
    }
}
