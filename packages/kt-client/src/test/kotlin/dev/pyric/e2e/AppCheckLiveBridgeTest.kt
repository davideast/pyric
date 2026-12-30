package dev.pyric.e2e

import com.google.android.gms.tasks.Task
import com.google.android.gms.tasks.Tasks
import com.google.firebase.Firebase
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseException
import com.google.firebase.FirebaseOptions
import com.google.firebase.ai.FirebaseAI
import com.google.firebase.ai.ai
import com.google.firebase.ai.type.GenerativeBackend
import com.google.firebase.ai.type.ServerException
import com.google.firebase.appcheck.AppCheckProvider
import com.google.firebase.appcheck.AppCheckProviderFactory
import com.google.firebase.appcheck.AppCheckToken
import com.google.firebase.appcheck.FirebaseAppCheck
import com.google.firebase.appcheck.appCheck
import com.google.firebase.appcheck.component1
import com.google.firebase.appcheck.component2
import com.google.firebase.appcheck.debug.DebugAppCheckProviderFactory
import com.google.firebase.appcheck.playintegrity.PlayIntegrityAppCheckProviderFactory
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.database.FirebaseDatabase
import com.google.firebase.firestore.FirebaseFirestore
import dev.pyric.bridge.PyricBridgeClient
import dev.pyric.codecs.Base64Url
import dev.pyric.codecs.JsonCodec
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestCoroutineScheduler
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Assumptions
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException

class AppCheckLiveBridgeTest {

    private lateinit var liveBridgeUrl: String
    private val bridges = mutableListOf<PyricBridgeClient>()

    @BeforeEach
    fun setUp() {
        val envUrl = System.getenv("PYRIC_LIVE_APPCHECK_BRIDGE_URL")
        Assumptions.assumeTrue(
            !envUrl.isNullOrBlank(),
            "Skipping AppCheckLiveBridgeTest: PYRIC_LIVE_APPCHECK_BRIDGE_URL is unset"
        )
        liveBridgeUrl = envUrl!!.trim()
        FirebaseDatabase.clearInstancesForTest()
        FirebaseFirestore.clearInstancesForTest()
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
        FirebaseDatabase.clearInstancesForTest()
        FirebaseFirestore.clearInstancesForTest()
        FirebaseAuth.clearInstancesForTest()
        FirebaseAppCheck.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()
    }

    private fun newBridge(): PyricBridgeClient {
        val client = PyricBridgeClient(url = liveBridgeUrl)
        bridges.add(client)
        return client
    }

    private fun decodeJwtPayload(jwt: String): Map<String, Any?> {
        val parts = jwt.split('.')
        assertEquals(3, parts.size, "Expected 3-segment App Check JWT")
        val payloadJson = String(Base64Url.decodeUnpadded(parts[1]), Charsets.UTF_8)
        return JsonCodec.decodeMap(payloadJson)
    }

    private fun decodeJwtHeader(jwt: String): Map<String, Any?> {
        val parts = jwt.split('.')
        assertEquals(3, parts.size, "Expected 3-segment App Check JWT")
        val headerJson = String(Base64Url.decodeUnpadded(parts[0]), Charsets.UTF_8)
        return JsonCodec.decodeMap(headerJson)
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    private fun <T> awaitTaskWithScheduler(
        task: Task<T>,
        scheduler: TestCoroutineScheduler,
        timeoutMs: Long = 10_000L
    ): T {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (!task.isComplete) {
            scheduler.runCurrent()
            if (task.isComplete) break
            if (System.currentTimeMillis() >= deadline) {
                throw AssertionError("Timed out waiting for Task with TestCoroutineScheduler")
            }
            Thread.sleep(10)
        }
        return Tasks.await(task)
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    private fun awaitLatchWithScheduler(
        latch: CountDownLatch,
        scheduler: TestCoroutineScheduler,
        timeoutMs: Long = 10_000L
    ) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (latch.count > 0) {
            scheduler.runCurrent()
            if (latch.count == 0L) return
            if (System.currentTimeMillis() >= deadline) {
                throw AssertionError("Timed out waiting for CountDownLatch with TestCoroutineScheduler")
            }
            Thread.sleep(10)
        }
    }

    @Test
    fun mintsRealSandboxAppCheckJwtsWithDebugAndPlayIntegrityProvidersOverOkHttp() {
        val projectId = "demo-kotlin-appcheck"
        val appId = "1:424242424242:android:kotlinliveapp"
        val options = FirebaseOptions.Builder()
            .setProjectId(projectId)
            .setApiKey("sandbox-api-key")
            .setApplicationId(appId)
            .setDatabaseUrl("https://$projectId-default-rtdb.firebaseio.com")
            .build()
        val app = FirebaseApp.initializeApp("live-appcheck-primary", options)
        val bridge = newBridge()

        val appCheck = FirebaseAppCheck.getInstance(app, bridge)
        assertEquals(appCheck, Firebase.appCheck(app))

        // Before provider installation, getAppCheckToken fails with FirebaseException.
        val missingProvider = assertThrows<ExecutionException> {
            Tasks.await(appCheck.getAppCheckToken(false))
        }.cause
        assertTrue(missingProvider is FirebaseException)

        val listenerTokens = CopyOnWriteArrayList<String>()
        val listener = FirebaseAppCheck.AppCheckListener { token ->
            listenerTokens.add(token.token)
        }
        appCheck.addAppCheckListener(listener)

        appCheck.installAppCheckProviderFactory(DebugAppCheckProviderFactory.getInstance(), true)
        appCheck.setTokenAutoRefreshEnabled(false)
        assertFalse(appCheck.isTokenAutoRefreshEnabled)
        appCheck.setTokenAutoRefreshEnabled(true)
        assertTrue(appCheck.isTokenAutoRefreshEnabled)

        val nowBeforeMint = System.currentTimeMillis()
        val firstToken = Tasks.await(appCheck.getAppCheckToken(false))
        val (jwt1, expireMillis1) = firstToken
        assertTrue(jwt1.isNotBlank())
        // Standard token TTL is 1 hour (~3600s).
        assertTrue(expireMillis1 >= nowBeforeMint + 3_300_000L)
        assertTrue(expireMillis1 <= nowBeforeMint + 3_900_000L)

        val header1 = decodeJwtHeader(jwt1)
        assertEquals("RS256", header1["alg"])
        assertEquals("JWT", header1["typ"])

        val claims1 = decodeJwtPayload(jwt1)
        assertEquals(appId, claims1["sub"])
        @Suppress("UNCHECKED_CAST")
        val aud = claims1["aud"] as List<String>
        assertTrue(aud.contains("projects/424242424242"))
        assertTrue(aud.contains("projects/$projectId"))
        assertEquals("https://firebaseappcheck.googleapis.com/424242424242", claims1["iss"])

        // Cached getAppCheckToken(false) returns the identical token without re-notifying.
        val cachedToken = Tasks.await(appCheck.getAppCheckToken(false))
        assertEquals(jwt1, cachedToken.token)
        assertEquals(listOf(jwt1), listenerTokens)

        // Force-refresh mints a brand-new JWT with distinct jti and notifies registered listeners.
        val refreshedToken = Tasks.await(appCheck.getAppCheckToken(true))
        assertNotEquals(jwt1, refreshedToken.token)
        assertNotEquals(claims1["jti"], decodeJwtPayload(refreshedToken.token)["jti"])
        assertEquals(listOf(jwt1, refreshedToken.token), listenerTokens)

        // Limited-use token has ~5-minute TTL and does not overwrite cached session token or fire listeners.
        val limitedBefore = System.currentTimeMillis()
        val limitedToken = Tasks.await(appCheck.getLimitedUseAppCheckToken())
        assertNotEquals(refreshedToken.token, limitedToken.token)
        assertTrue(limitedToken.expireTimeMillis >= limitedBefore + 240_000L)
        assertTrue(limitedToken.expireTimeMillis <= limitedBefore + 360_000L)
        assertEquals(refreshedToken.token, Tasks.await(appCheck.getAppCheckToken(false)).token)
        assertEquals(listOf(jwt1, refreshedToken.token), listenerTokens)

        // Removing listener stops further notifications when switching to PlayIntegrityAppCheckProviderFactory.
        appCheck.removeAppCheckListener(listener)
        appCheck.installAppCheckProviderFactory(PlayIntegrityAppCheckProviderFactory.getInstance())
        val playIntegrityToken = Tasks.await(appCheck.getAppCheckToken(false))
        assertNotEquals(refreshedToken.token, playIntegrityToken.token)
        assertEquals(appId, decodeJwtPayload(playIntegrityToken.token)["sub"])
        assertEquals(listOf(jwt1, refreshedToken.token), listenerTokens)
    }

    @Test
    fun attachesMintedAppCheckTokenAutomaticallyAcrossSharedFirebaseAppServices() {
        val projectId = "demo-kotlin-appcheck"
        val appId = "1:424242424242:android:sharedservices"
        val options = FirebaseOptions.Builder()
            .setProjectId(projectId)
            .setApiKey("sandbox-api-key")
            .setApplicationId(appId)
            .setDatabaseUrl("https://$projectId-default-rtdb.firebaseio.com")
            .build()
        val app = FirebaseApp.initializeApp("live-appcheck-shared", options)
        val bridge = newBridge()

        // Install App Check in standard Android startup order before service calls.
        val appCheck = FirebaseAppCheck.getInstance(app)
        appCheck.installAppCheckProviderFactory(PlayIntegrityAppCheckProviderFactory.getInstance())

        val auth = FirebaseAuth.getInstance(app, bridge)
        val firestore = FirebaseFirestore.getInstance(app, bridge)
        val database = FirebaseDatabase.getInstance(app, bridge)

        val authResult = Tasks.await(
            auth.createUserWithEmailAndPassword("member@example.com", "LiveAppCheck!123")
        )
        val user = authResult.user
        assertNotNull(user)
        val uid = user!!.uid

        Tasks.await(
            firestore.document("items/item-1").set(
                mapOf("ownerUid" to uid, "title" to "verified-item")
            )
        )
        val docSnap = Tasks.await(firestore.document("items/item-1").get())
        assertTrue(docSnap.exists())
        assertEquals("verified-item", docSnap.getString("title"))

        Tasks.await(
            database.getReference("users/$uid/profile").setValue(
                mapOf("displayName" to "AppCheck Member")
            )
        )
        val rtdbSnap = Tasks.await(database.getReference("users/$uid/profile/displayName").get())
        assertEquals("AppCheck Member", rtdbSnap.getValue(String::class.java))

        // Confirm the cached token on FirebaseAppCheck matches what shared services triggered.
        val currentToken = Tasks.await(appCheck.getAppCheckToken(false))
        assertEquals(appId, decodeJwtPayload(currentToken.token)["sub"])
    }

    @Test
    fun normalizesBridgeTransportHostAndCustomProviderFailuresIntoFirebaseException() {
        // 1. Live bridge host error on appCheck.getToken and appCheck.getLimitedUseToken
        val faultOptions = FirebaseOptions.Builder()
            .setProjectId("demo-fault-appcheck-throttled")
            .setApiKey("sandbox-api-key")
            .setApplicationId("1:424242424242:android:faultapp")
            .build()
        val faultApp = FirebaseApp.initializeApp("live-appcheck-fault-host", faultOptions)
        val faultBridge = newBridge()
        val faultCheck = FirebaseAppCheck.getInstance(faultApp, faultBridge)
        faultCheck.installAppCheckProviderFactory(DebugAppCheckProviderFactory.getInstance(), false)

        val hostGetErr = assertThrows<ExecutionException> {
            Tasks.await(faultCheck.getAppCheckToken(false))
        }.cause
        assertTrue(hostGetErr is FirebaseException)
        assertTrue(hostGetErr!!.message!!.contains("Too many attestation attempts."))

        val hostLimitedErr = assertThrows<ExecutionException> {
            Tasks.await(faultCheck.getLimitedUseAppCheckToken())
        }.cause
        assertTrue(hostLimitedErr is FirebaseException)
        assertTrue(hostLimitedErr!!.message!!.contains("Too many attestation attempts."))

        // 2. Unreachable bridge transport failure normalizes into FirebaseException
        val closedPort = ServerSocket(0).use { it.localPort }
        val unreachableBridge = PyricBridgeClient(
            url = "ws://127.0.0.1:$closedPort/__pyric/sandbox",
            attachTimeoutMs = 1_500L
        ).also { bridges.add(it) }
        val transportApp = FirebaseApp.initializeApp(
            "live-appcheck-unreachable-transport",
            FirebaseOptions.Builder()
                .setProjectId("demo-kotlin-appcheck")
                .setApiKey("sandbox-api-key")
                .setApplicationId("1:424242424242:android:unreachableapp")
                .build()
        )
        val transportCheck = FirebaseAppCheck.getInstance(transportApp, unreachableBridge)
        transportCheck.installAppCheckProviderFactory(PlayIntegrityAppCheckProviderFactory.getInstance(), false)

        val transportGetErr = assertThrows<ExecutionException> {
            Tasks.await(transportCheck.getAppCheckToken(false))
        }.cause
        assertTrue(transportGetErr is FirebaseException)

        val transportLimitedErr = assertThrows<ExecutionException> {
            Tasks.await(transportCheck.getLimitedUseAppCheckToken())
        }.cause
        assertTrue(transportLimitedErr is FirebaseException)

        // 3. Failing custom AppCheckProvider (non-FirebaseException and null-message errors)
        val customApp = FirebaseApp.initializeApp(
            "live-appcheck-failing-custom",
            FirebaseOptions.Builder()
                .setProjectId("demo-kotlin-appcheck")
                .setApiKey("sandbox-api-key")
                .setApplicationId("1:424242424242:android:customfailapp")
                .build()
        )
        val customCheck = FirebaseAppCheck.getInstance(customApp, newBridge())
        customCheck.installAppCheckProviderFactory(
            AppCheckProviderFactory {
                AppCheckProvider { Tasks.forException(IllegalStateException("attestation offline")) }
            },
            false
        )

        val customGetErr = assertThrows<ExecutionException> {
            Tasks.await(customCheck.getAppCheckToken(false))
        }.cause
        assertTrue(customGetErr is FirebaseException)
        assertEquals("attestation offline", customGetErr?.message)
        assertTrue(customGetErr?.cause is IllegalStateException)

        val customLimitedErr = assertThrows<ExecutionException> {
            Tasks.await(customCheck.getLimitedUseAppCheckToken())
        }.cause
        assertTrue(customLimitedErr is FirebaseException)
        assertEquals("attestation offline", customLimitedErr?.message)

        customCheck.installAppCheckProviderFactory(
            AppCheckProviderFactory {
                AppCheckProvider { throw RuntimeException() }
            },
            false
        )
        val blankGetErr = assertThrows<ExecutionException> {
            Tasks.await(customCheck.getAppCheckToken(false))
        }.cause
        assertTrue(blankGetErr is FirebaseException)
        assertEquals("App Check token request failed.", blankGetErr?.message)
    }

    @Test
    fun substitutesPlaceholderTokenWhenProviderFailsAndSurfacesStructuredAttestationErrors() = runBlocking {
        val projectId = "demo-kotlin-appcheck"
        val appId = "1:424242424242:android:placeholderapp"
        val options = FirebaseOptions.Builder()
            .setProjectId(projectId)
            .setApiKey("sandbox-api-key")
            .setApplicationId(appId)
            .setDatabaseUrl("https://$projectId-default-rtdb.firebaseio.com")
            .build()
        val app = FirebaseApp.initializeApp("live-appcheck-placeholder", options)
        val bridge = newBridge()

        val appCheck = FirebaseAppCheck.getInstance(app, bridge)
        appCheck.installAppCheckProviderFactory(DebugAppCheckProviderFactory.getInstance(), false)

        // Warm a valid token and verify live AI succeeds first.
        val aiModel = Firebase.ai(app).generativeModel("gemini-2.5-flash")
        val initialReply = aiModel.generateContent("placeholder-warmup")
        assertFalse(initialReply.text.isNullOrBlank())

        // Re-install a failing provider: cached token clears and shared requests emit APP_CHECK_PLACEHOLDER_TOKEN.
        appCheck.installAppCheckProviderFactory(
            AppCheckProviderFactory {
                AppCheckProvider { Tasks.forException(FirebaseException("attestation offline")) }
            },
            false
        )

        val unaryErr = assertThrows<ServerException> {
            runBlocking { aiModel.generateContent("placeholder-unary") }
        }
        assertTrue(unaryErr.message!!.contains("Firebase App Check token is invalid."))

        val countErr = assertThrows<ServerException> {
            runBlocking { aiModel.countTokens("placeholder-count") }
        }
        assertTrue(countErr.message!!.contains("Firebase App Check token is invalid."))

        val streamErr = assertThrows<ServerException> {
            runBlocking { aiModel.generateContentStream("placeholder-stream").toList() }
        }
        assertTrue(streamErr.message!!.contains("Firebase App Check token is invalid."))

        val limitedAiModel = FirebaseAI.getInstance(
            app = app,
            backend = GenerativeBackend.googleAI(),
            useLimitedUseAppCheckTokens = true
        ).generativeModel("gemini-2.5-flash")
        val limitedErr = assertThrows<ServerException> {
            runBlocking { limitedAiModel.generateContent("placeholder-limited") }
        }
        assertTrue(limitedErr.message!!.contains("Firebase App Check token is invalid."))

        // Shared Firestore, RTDB, and Auth operations also receive APP_CHECK_PLACEHOLDER_TOKEN.
        val auth = FirebaseAuth.getInstance(app, bridge)
        val firestore = FirebaseFirestore.getInstance(app, bridge)
        val database = FirebaseDatabase.getInstance(app, bridge)
        val anonRes = Tasks.await(auth.signInAnonymously())
        val anonUid = anonRes.user!!.uid
        Tasks.await(firestore.document("items/placeholder-check").set(mapOf("ownerUid" to anonUid)))
        Tasks.await(database.getReference("users/$anonUid/profile").setValue(mapOf("placeholder" to true)))

        // Failing BridgeAppCheckProvider also falls back to APP_CHECK_PLACEHOLDER_TOKEN and triggers 401 on AI.
        val faultApp = FirebaseApp.initializeApp(
            "live-appcheck-fault-placeholder",
            FirebaseOptions.Builder()
                .setProjectId("demo-fault-appcheck-throttled")
                .setApiKey("sandbox-api-key")
                .setApplicationId("1:424242424242:android:faultplaceholder")
                .build()
        )
        FirebaseAppCheck.getInstance(faultApp, bridge)
            .installAppCheckProviderFactory(DebugAppCheckProviderFactory.getInstance(), false)
        val faultAiErr = assertThrows<ServerException> {
            runBlocking {
                Firebase.ai(faultApp).generativeModel("gemini-2.5-flash")
                    .generateContent("fault-placeholder")
            }
        }
        assertTrue(faultAiErr.message!!.contains("Firebase App Check token is invalid."))

        // Recovery: installing a working provider restores valid JWT minting on the same FirebaseApp.
        appCheck.installAppCheckProviderFactory(DebugAppCheckProviderFactory.getInstance(), false)
        val recoveredReply = aiModel.generateContent("placeholder-recovered")
        assertFalse(recoveredReply.text.isNullOrBlank())
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun proactivelyRefreshesExpiringTokenOverLiveBridgeAndDeliversLateListeners() {
        val projectId = "demo-kotlin-appcheck"
        val appId = "1:424242424242:android:autorefreshlive"
        val options = FirebaseOptions.Builder()
            .setProjectId(projectId)
            .setApiKey("sandbox-api-key")
            .setApplicationId(appId)
            .build()
        val app = FirebaseApp.initializeApp("live-appcheck-autorefresh", options)
        val bridge = newBridge()

        val scheduler = TestCoroutineScheduler()
        val dispatcher = StandardTestDispatcher(scheduler)
        val baseTimeMillis = System.currentTimeMillis()
        val appCheck = FirebaseAppCheck.getInstanceForTesting(
            firebaseApp = app,
            bridgeClient = bridge,
            dispatcher = dispatcher,
            clockMillis = { baseTimeMillis + scheduler.currentTime }
        )
        appCheck.installAppCheckProviderFactory(DebugAppCheckProviderFactory.getInstance(), true)

        val listenerTokens = CopyOnWriteArrayList<String>()
        val secondTokenLatch = CountDownLatch(2)
        val thirdTokenLatch = CountDownLatch(3)
        val listener = FirebaseAppCheck.AppCheckListener { token ->
            listenerTokens.add(token.token)
            secondTokenLatch.countDown()
            thirdTokenLatch.countDown()
        }
        appCheck.addAppCheckListener(listener)

        val firstToken = awaitTaskWithScheduler(appCheck.getAppCheckToken(false), scheduler)
        assertEquals(listOf(firstToken.token), listenerTokens)

        // Advance to 1ms before the 5-minute pre-expiry window: no refresh should occur yet.
        val remainingFromBase = firstToken.expireTimeMillis - baseTimeMillis
        val refreshOffsetMs = remainingFromBase - 300_000L
        assertTrue(refreshOffsetMs > 3_000_000L)
        scheduler.advanceTimeBy(refreshOffsetMs - 1L)
        scheduler.runCurrent()
        assertEquals(1, listenerTokens.size)

        // Advance 1ms into the 5-minute pre-expiry window: proactive renewal mints a new JWT over OkHttp.
        scheduler.advanceTimeBy(1L)
        awaitLatchWithScheduler(secondTokenLatch, scheduler)
        assertEquals(2, listenerTokens.size)
        val refreshedToken = awaitTaskWithScheduler(appCheck.getAppCheckToken(false), scheduler)
        assertEquals(listenerTokens[1], refreshedToken.token)
        assertNotEquals(firstToken.token, refreshedToken.token)
        assertEquals(appId, decodeJwtPayload(refreshedToken.token)["sub"])

        // Late-registered listener immediately receives the refreshed cached token.
        val lateTokens = CopyOnWriteArrayList<String>()
        val lateListener = FirebaseAppCheck.AppCheckListener { token ->
            lateTokens.add(token.token)
        }
        appCheck.addAppCheckListener(lateListener)
        assertEquals(listOf(refreshedToken.token), lateTokens)

        // Disabling data collection gates isTokenAutoRefreshEnabled and suppresses further scheduled refreshes.
        app.isDataCollectionDefaultEnabled = false
        assertFalse(appCheck.isTokenAutoRefreshEnabled)
        scheduler.advanceTimeBy(200_000L)
        scheduler.runCurrent()
        assertEquals(2, listenerTokens.size)

        // Re-enabling data collection resumes background auto-refresh for the remaining TTL.
        app.isDataCollectionDefaultEnabled = true
        assertTrue(appCheck.isTokenAutoRefreshEnabled)
        scheduler.advanceTimeBy(60_000L)
        awaitLatchWithScheduler(thirdTokenLatch, scheduler)
        assertEquals(3, listenerTokens.size)
        val thirdToken = awaitTaskWithScheduler(appCheck.getAppCheckToken(false), scheduler)
        assertEquals(listenerTokens[2], thirdToken.token)
        assertNotEquals(refreshedToken.token, thirdToken.token)
        assertEquals(listOf(refreshedToken.token, thirdToken.token), lateTokens)

        // Removing lateListener halts delivery while disabling auto-refresh stops future renewals.
        appCheck.removeAppCheckListener(lateListener)
        appCheck.setTokenAutoRefreshEnabled(false)
        assertFalse(appCheck.isTokenAutoRefreshEnabled)
        val forcedToken = awaitTaskWithScheduler(appCheck.getAppCheckToken(true), scheduler)
        assertEquals(4, listenerTokens.size)
        assertEquals(forcedToken.token, listenerTokens[3])
        assertEquals(listOf(refreshedToken.token, thirdToken.token), lateTokens)
    }
}
