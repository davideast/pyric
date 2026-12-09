package com.google.firebase

import com.google.android.gms.tasks.Continuation
import com.google.android.gms.tasks.Task
import com.google.android.gms.tasks.Tasks
import com.google.firebase.ai.FirebaseAI
import com.google.firebase.appcheck.FirebaseAppCheck
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.crashlytics.CustomKeysAndValues
import com.google.firebase.crashlytics.FirebaseCrashlytics
import com.google.firebase.crashlytics.recordFatalException
import com.google.firebase.database.FirebaseDatabase
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.functions.FirebaseFunctions
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.storage.FirebaseStorage
import com.google.firebase.storage.StorageTask
import dev.pyric.bridge.InMemoryBridgeTransport
import dev.pyric.bridge.PyricBridgeClient
import dev.pyric.codecs.JsonCodec
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.tasks.await
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotSame
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertSame
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import java.io.IOException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class FirebaseAppDropInParityTest {

    @BeforeEach
    fun setUp() {
        clearAllServices()
    }

    @AfterEach
    fun tearDown() {
        clearAllServices()
    }

    private fun clearAllServices() {
        FirebaseCrashlytics.clearInstancesForTest()
        FirebaseMessaging.clearInstancesForTest()
        FirebaseFunctions.clearInstancesForTest()
        FirebaseStorage.clearInstancesForTest()
        FirebaseDatabase.clearInstancesForTest()
        FirebaseFirestore.clearInstancesForTest()
        FirebaseAI.clearInstancesForTest()
        FirebaseAuth.clearInstancesForTest()
        FirebaseAppCheck.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()
    }

    private fun sampleOptions(
        projectId: String = "parity-proj",
        applicationId: String = "1:555000111222:android:abcdef123456"
    ): FirebaseOptions = FirebaseOptions.Builder()
        .setProjectId(projectId)
        .setApiKey("parity-api-key")
        .setApplicationId(applicationId)
        .setStorageBucket("$projectId.appspot.com")
        .setDatabaseUrl("https://$projectId-default-rtdb.firebaseio.com")
        .build()

    @Test
    fun getAppsIsEmptyBeforeInitializationSoProgrammaticOptionsAreNotSkipped() {
        val fakeContext = object {}
        assertTrue(FirebaseApp.getApps(fakeContext).isEmpty())

        val options = sampleOptions(projectId = "custom-android-app")
        if (FirebaseApp.getApps(fakeContext).isEmpty()) {
            FirebaseApp.initializeApp(fakeContext, options)
        }

        val apps = FirebaseApp.getApps(fakeContext)
        assertEquals(1, apps.size)
        assertEquals(FirebaseApp.DEFAULT_APP_NAME, apps.single().name)
        assertEquals("custom-android-app", FirebaseApp.getInstance().options.projectId)
        assertEquals(options.applicationId, FirebaseApp.getInstance().options.applicationId)
    }

    @Test
    fun getInstanceLazilyProvidesDefaultSandboxAppForDirectJvmUsage() {
        val defaultApp = FirebaseApp.getInstance()
        assertEquals(FirebaseApp.DEFAULT_APP_NAME, defaultApp.name)
        assertEquals("pyric-sandbox", defaultApp.options.projectId)
        assertSame(defaultApp, FirebaseApp.getInstance())
        assertSame(defaultApp, Firebase.app)
    }

    @Test
    fun deleteRemovesAppClearsPerAppServicesAndTerminatesSharedBridge() {
        val fakeContext = object {}
        val app = FirebaseApp.initializeApp(fakeContext, sampleOptions(), "ephemeral-app")
        val bridge = app.useEmulator("127.0.0.1", 5912)

        val appCheck = FirebaseAppCheck.getInstance(app)
        val auth = FirebaseAuth.getInstance(app)
        val crashlytics = FirebaseCrashlytics.getInstance(app)
        val ai = FirebaseAI.getInstance(app)
        val firestore = FirebaseFirestore.getInstance(app)
        val database = FirebaseDatabase.getInstance(app)
        val storage = FirebaseStorage.getInstance(app)
        val functions = FirebaseFunctions.getInstance(app)
        val messaging = FirebaseMessaging.getInstance(app)

        assertTrue(FirebaseApp.getApps(fakeContext).any { it.name == "ephemeral-app" })
        assertFalse(bridge.isDisposed)
        assertFalse(firestore.isTerminated)

        app.delete()
        // Idempotent second call
        app.delete()

        assertTrue(bridge.isDisposed)
        assertTrue(firestore.isTerminated)
        assertFalse(FirebaseApp.getApps(fakeContext).any { it.name == "ephemeral-app" })
        assertThrows<IllegalStateException> { FirebaseApp.getInstance("ephemeral-app") }

        val recreated = FirebaseApp.initializeApp(fakeContext, sampleOptions(), "ephemeral-app")
        assertNotSame(app, recreated)
        assertNotSame(appCheck, FirebaseAppCheck.getInstance(recreated))
        assertNotSame(auth, FirebaseAuth.getInstance(recreated))
        assertNotSame(crashlytics, FirebaseCrashlytics.getInstance(recreated))
        assertNotSame(ai, FirebaseAI.getInstance(recreated))
        assertNotSame(firestore, FirebaseFirestore.getInstance(recreated))
        assertNotSame(database, FirebaseDatabase.getInstance(recreated))
        assertNotSame(storage, FirebaseStorage.getInstance(recreated))
        assertNotSame(functions, FirebaseFunctions.getInstance(recreated))
        assertNotSame(messaging, FirebaseMessaging.getInstance(recreated))
    }

    @Test
    fun deletingDefaultAppPreventsLazyRecreationUntilReinitialized() {
        val fakeContext = object {}
        val defaultApp = FirebaseApp.initializeApp(fakeContext, sampleOptions())
        defaultApp.delete()

        assertTrue(FirebaseApp.getApps(fakeContext).isEmpty())
        assertThrows<IllegalStateException> { FirebaseApp.getInstance() }

        val reinitialized = FirebaseApp.initializeApp(fakeContext, sampleOptions(projectId = "reborn"))
        assertEquals("reborn", FirebaseApp.getInstance().options.projectId)
        assertSame(reinitialized, FirebaseApp.getInstance())
    }

    @Test
    fun deletingReplacedAppDoesNotEvictReplacementAppOrItsServices() {
        val first = FirebaseApp.initializeApp("replace-me", sampleOptions(projectId = "v1"))
        val second = FirebaseApp.initializeApp("replace-me", sampleOptions(projectId = "v2"))
        val secondAuth = FirebaseAuth.getInstance(second)

        first.delete()

        assertSame(second, FirebaseApp.getInstance("replace-me"))
        assertSame(secondAuth, FirebaseAuth.getInstance(second))
    }

    @Test
    fun appAuthAndCrashlyticsUseEmulatorConfigureAndRepointSharedBridge() {
        val app = FirebaseApp.initializeApp("emulator-app", sampleOptions())
        val initialBridge = app.useEmulator("10.0.2.2", 5174)
        assertEquals("ws://10.0.2.2:5174/__pyric/sandbox", initialBridge.url)
        // Re-invoking with identical target is idempotent
        assertSame(initialBridge, app.useEmulator("10.0.2.2", 5174))

        val auth = FirebaseAuth.getInstance(app)
        val crashlytics = FirebaseCrashlytics.getInstance(app)
        val firestore = FirebaseFirestore.getInstance(app)
        val database = FirebaseDatabase.getInstance(app)
        val storage = FirebaseStorage.getInstance(app)
        val ai = FirebaseAI.getInstance(app)
        val messaging = FirebaseMessaging.getInstance(app)
        val appCheck = FirebaseAppCheck.getInstance(app)

        assertSame(initialBridge, auth.bridgeClient)
        assertSame(initialBridge, crashlytics.bridgeClient)
        assertSame(initialBridge, firestore.bridgeClient)
        assertSame(initialBridge, database.bridgeClient)
        assertSame(initialBridge, storage.bridgeClient)
        assertSame(initialBridge, ai.bridgeClient)
        assertSame(initialBridge, messaging.bridgeClient)
        assertSame(initialBridge, appCheck.bridgeClient)

        // Auth.useEmulator repoints the shared app bridge and updates sibling observers
        auth.useEmulator("127.0.0.1", 5920)
        val authBridge = auth.bridgeClient
        assertNotSame(initialBridge, authBridge)
        assertTrue(initialBridge.isDisposed)
        assertEquals("ws://127.0.0.1:5920/__pyric/sandbox", authBridge.url)
        assertSame(authBridge, crashlytics.bridgeClient)

        // Crashlytics.useEmulator supports sslEnabled=true and IPv6 formatting
        crashlytics.useEmulator("::1", 5943, sslEnabled = true)
        val tlsBridge = crashlytics.bridgeClient
        assertNotSame(authBridge, tlsBridge)
        assertTrue(authBridge.isDisposed)
        assertEquals("wss://[::1]:5943/__pyric/sandbox", tlsBridge.url)
        assertSame(tlsBridge, auth.bridgeClient)

        assertThrows<IllegalArgumentException> { app.useEmulator("   ", 5174) }
        assertThrows<IllegalArgumentException> { app.useEmulator("127.0.0.1", 0) }
        assertThrows<IllegalArgumentException> { app.useEmulator("127.0.0.1", 70000) }

        app.delete()
        assertThrows<IllegalStateException> { app.useEmulator("127.0.0.1", 5174) }
    }

    @Test
    fun standaloneAuthAndCrashlyticsUseEmulatorRepointDedicatedBridgeWithoutMutatingApp() {
        val app = FirebaseApp.initializeApp("standalone-emu-app", sampleOptions())
        val appBridge = app.useEmulator("127.0.0.1", 5900)

        val explicitAuthBridge = PyricBridgeClient(InMemoryBridgeTransport())
        val auth = FirebaseAuth.getInstance(app, explicitAuthBridge)
        auth.useEmulator("127.0.0.1", 5901)
        assertEquals("ws://127.0.0.1:5901/__pyric/sandbox", auth.bridgeClient.url)
        assertEquals("ws://127.0.0.1:5900/__pyric/sandbox", appBridge.url)

        val explicitCrashBridge = PyricBridgeClient(InMemoryBridgeTransport())
        val crashlytics = FirebaseCrashlytics.getInstance(app, explicitCrashBridge)
        crashlytics.useEmulator("127.0.0.1", 5902, sslEnabled = true)
        assertEquals("wss://127.0.0.1:5902/__pyric/sandbox", crashlytics.bridgeClient.url)
        assertEquals("ws://127.0.0.1:5900/__pyric/sandbox", appBridge.url)
    }

    @Test
    fun crashlyticsWireAppIdMatchesDefaultPlaceholderRealAppIdAndNamedAppRules() {
        val placeholderDefault = FirebaseApp.getInstance()
        assertNull(FirebaseCrashlytics.resolveWireAppId(placeholderDefault))

        val blankAppIdDefault = FirebaseApp.initializeApp(
            FirebaseOptions.Builder()
                .setProjectId("demo")
                .setApiKey("key")
                .setApplicationId("   ")
                .build()
        )
        assertNull(FirebaseCrashlytics.resolveWireAppId(blankAppIdDefault))

        val configuredDefault = FirebaseApp.initializeApp(
            FirebaseOptions.Builder()
                .setProjectId("demo")
                .setApiKey("key")
                .setApplicationId("  1:1234567890:android:realapp  ")
                .build()
        )
        assertEquals("1:1234567890:android:realapp", FirebaseCrashlytics.resolveWireAppId(configuredDefault))

        val namedApp = FirebaseApp.initializeApp(
            "named-crash-app",
            FirebaseOptions.Builder()
                .setProjectId("demo")
                .setApiKey("key")
                .setApplicationId("1:1234567890:android:namedapp")
                .build()
        )
        assertEquals("named-crash-app", FirebaseCrashlytics.resolveWireAppId(namedApp))
    }

    @Test
    fun crashlyticsRecordFatalExceptionSetsFatalTrueDidCrashFlagAndSupportsTestingToggle() {
        val recordedOps = CopyOnWriteArrayList<Map<String, Any?>>()
        val transport = InMemoryBridgeTransport()
        transport.onServerReceive { raw ->
            val msg = JsonCodec.decodeMap(raw)
            when (msg["type"]) {
                "attach" -> transport.sendToClient(
                    """{"type":"attach-ack","protocol":1,"peerConnected":true,"clientSessionId":"crash-fatal-test"}"""
                )
                "worker-op" -> {
                    val id = msg["id"] as String
                    @Suppress("UNCHECKED_CAST")
                    val op = msg["op"] as Map<String, Any?>
                    recordedOps.add(op)
                    val value: Any? = when (op["method"]) {
                        "crashlytics.recordError" -> mapOf("reportId" to "rep-fatal-1", "queued" to false, "flushed" to true)
                        "crashlytics.flush" -> mapOf("flushedCount" to 1)
                        else -> null
                    }
                    transport.sendToClient(
                        JsonCodec.encodeToString(mapOf("type" to "worker-res", "id" to id, "ok" to true, "value" to value))
                    )
                }
            }
        }
        val bridge = PyricBridgeClient(transport)
        val defaultApp = FirebaseApp.initializeApp(
            sampleOptions(applicationId = "1:987654321:android:fataldemo")
        )
        val crashlytics = FirebaseCrashlytics.getInstance(defaultApp, bridge)

        assertFalse(crashlytics.didCrashOnPreviousExecution())

        // Non-fatal report preserves fatal=false and does not flip didCrashOnPreviousExecution
        crashlytics.recordException(IllegalStateException("non-fatal warning"))
        assertFalse(crashlytics.didCrashOnPreviousExecution())

        // Fatal report sends fatal=true, appId, custom keys, and sets didCrashOnPreviousExecution=true
        val fatalKeys = CustomKeysAndValues.Builder().putString("screen", "checkout").build()
        crashlytics.recordFatalException(RuntimeException("unhandled crash", IOException("disk full")), fatalKeys)
        assertTrue(crashlytics.didCrashOnPreviousExecution())

        // KTX DSL fatal helper + isFatal boolean overload
        crashlytics.recordFatalException(IllegalArgumentException("dsl fatal")) {
            key("flow", "onboarding")
        }
        crashlytics.recordException(IllegalStateException("explicit isFatal"), isFatal = true)

        Tasks.await(crashlytics.flush(), 5, TimeUnit.SECONDS)

        val errorOps = recordedOps.filter { it["method"] == "crashlytics.recordError" }
        assertEquals(4, errorOps.size)
        assertEquals("1:987654321:android:fataldemo", errorOps[0]["appId"])
        assertEquals(false, errorOps[0]["fatal"])

        assertEquals("1:987654321:android:fataldemo", errorOps[1]["appId"])
        assertEquals(true, errorOps[1]["fatal"])
        assertEquals("unhandled crash", errorOps[1]["message"])
        @Suppress("UNCHECKED_CAST")
        val fatalAttrs = errorOps[1]["attributes"] as Map<String, Any?>
        assertEquals("checkout", fatalAttrs["screen"])

        assertEquals(true, errorOps[2]["fatal"])
        @Suppress("UNCHECKED_CAST")
        val dslAttrs = errorOps[2]["attributes"] as Map<String, Any?>
        assertEquals("onboarding", dslAttrs["flow"])

        assertEquals(true, errorOps[3]["fatal"])

        // simulatePreviousCrashForTesting parity helper
        crashlytics.simulatePreviousCrashForTesting(false)
        assertFalse(crashlytics.didCrashOnPreviousExecution())
        crashlytics.simulatePreviousCrashForTesting()
        assertTrue(crashlytics.didCrashOnPreviousExecution())
    }

    @Test
    fun tasksContinuationSamCoroutinesAwaitAndStorageTaskDecoupling(): Unit = runBlocking {
        // Task and StorageTask must not declare any custom isTerminalDispatchComplete coupling.
        assertFalse(Task::class.java.declaredMethods.any { it.name.contains("isTerminalDispatchComplete") })
        assertFalse(StorageTask::class.java.declaredMethods.any { it.name.contains("isTerminalDispatchComplete") })

        // Both explicit Continuation SAM and trailing lambda compile and execute cleanly.
        val samTask = Tasks.forResult(21).continueWith(Continuation { completed ->
            completed.getResult() * 2
        })
        assertEquals(42, samTask.await())

        val lambdaTask = Tasks.forResult("hello").continueWith { completed ->
            completed.getResult().uppercase()
        }
        assertEquals("HELLO", lambdaTask.await())

        val executor = Executors.newSingleThreadExecutor { r ->
            Thread(r, "continuation-exec").apply { isDaemon = true }
        }
        try {
            val threadRef = AtomicReference<String>()
            val execTask = Tasks.forResult("ping").continueWith(executor) { completed ->
                threadRef.set(Thread.currentThread().name)
                "${completed.getResult()}-pong"
            }
            assertEquals("ping-pong", execTask.await())
            assertEquals("continuation-exec", threadRef.get())
        } finally {
            executor.shutdownNow()
        }

        // kotlinx.coroutines.tasks.await handles failure and cancellation cleanly.
        assertThrows<IllegalArgumentException> {
            runBlocking { Tasks.forException<String>(IllegalArgumentException("boom")).await() }
        }
        assertThrows<CancellationException> {
            runBlocking { Tasks.forCanceled<String>().await() }
        }
    }
}
