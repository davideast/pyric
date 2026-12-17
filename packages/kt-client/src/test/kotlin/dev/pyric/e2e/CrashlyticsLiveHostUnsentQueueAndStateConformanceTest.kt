package dev.pyric.e2e

import com.google.android.gms.tasks.Tasks
import com.google.firebase.Firebase
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.appcheck.FirebaseAppCheck
import com.google.firebase.crashlytics.FirebaseCrashlytics
import com.google.firebase.crashlytics.crashlytics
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
import org.junit.jupiter.api.assertThrows
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class CrashlyticsLiveHostUnsentQueueAndStateConformanceTest {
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
                "Skipping CrashlyticsLiveHostUnsentQueueAndStateConformanceTest: PYRIC_LIVE_CRASHLYTICS_BRIDGE_URL is unset"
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

    private suspend fun openApp(
        appName: String,
        dataCollectionDefaultEnabled: Boolean = true
    ): Pair<PyricBridgeClient, FirebaseCrashlytics> {
        val bridge = PyricBridgeClient(url = liveBridgeUrl)
        bridges.add(bridge)
        bridge.connect()
        val app = FirebaseApp.initializeApp(
            appName,
            FirebaseOptions.Builder()
                .setProjectId("demo-kotlin-crashlytics")
                .setApiKey("demo-api-key")
                .setApplicationId("1:777777777777:android:demo01")
                .build()
        )
        app.isDataCollectionDefaultEnabled = dataCollectionDefaultEnabled
        app.getOrCreateBridgeClient(bridge)
        return bridge to Firebase.crashlytics(app)
    }

    @Suppress("UNCHECKED_CAST")
    private fun reportList(state: Map<String, Any?>, key: String): List<Map<String, Any?>> =
        state[key] as List<Map<String, Any?>>

    @Suppress("UNCHECKED_CAST")
    private fun mapField(record: Map<String, Any?>, key: String): Map<String, Any?> =
        record[key] as Map<String, Any?>

    @Test
    @DisplayName("crashlytics-kotlin#did-crash-on-previous-execution: syncs from broker getState across restart and simulatePreviousCrashForTest")
    fun didCrashOnPreviousExecutionSyncsFromBrokerAndTestSimulationAgainstLiveHost() = runBlocking {
        val appName = "kt-live-crash-prev-${System.nanoTime()}"
        val (_, crashlytics) = openApp(appName)

        // 1. Fresh app starts false; test simulation toggles local state and getState() syncs from broker.
        assertFalse(crashlytics.didCrashOnPreviousExecution())
        val initialState = Tasks.await(crashlytics.getState(), 10, TimeUnit.SECONDS)
        assertEquals(false, initialState["didCrashOnPreviousExecution"])
        assertFalse(crashlytics.didCrashOnPreviousExecution())

        crashlytics.simulatePreviousCrashForTest(true)
        assertTrue(crashlytics.didCrashOnPreviousExecution())
        crashlytics.simulatePreviousCrashForTest(false)
        assertFalse(crashlytics.didCrashOnPreviousExecution())
        crashlytics.simulatePreviousCrashForTest()
        assertTrue(crashlytics.didCrashOnPreviousExecution())

        // Clean broker returns didCrashOnPreviousExecution=false and overwrites the simulated local flag.
        val syncedFalse = Tasks.await(crashlytics.getState(), 10, TimeUnit.SECONDS)
        assertEquals(false, syncedFalse["didCrashOnPreviousExecution"])
        assertFalse(crashlytics.didCrashOnPreviousExecution())

        // 2. Non-fatal exception leaves didCrashOnPreviousExecution=false locally and on broker.
        crashlytics.recordException(IllegalStateException("non-fatal-item"))
        Tasks.await(crashlytics.flush(), 10, TimeUnit.SECONDS)
        val afterNonFatal = Tasks.await(crashlytics.getState(), 10, TimeUnit.SECONDS)
        assertEquals(false, afterNonFatal["didCrashOnPreviousExecution"])
        assertFalse(crashlytics.didCrashOnPreviousExecution())

        // 3. Fatal crash sets didCrashOnPreviousExecution=true and persists across client restart via getState().
        crashlytics.recordFatalException(RuntimeException("fatal-crash-item"))
        assertTrue(crashlytics.didCrashOnPreviousExecution())
        Tasks.await(crashlytics.flush(), 10, TimeUnit.SECONDS)

        FirebaseCrashlytics.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()
        val (restartedBridge, restarted) = openApp(appName)
        assertFalse(restarted.didCrashOnPreviousExecution())

        val restartedState = Tasks.await(restarted.getState(), 10, TimeUnit.SECONDS)
        assertTrue(restartedBridge.isConnected)
        assertEquals(true, restartedState["didCrashOnPreviousExecution"])
        assertTrue(restarted.didCrashOnPreviousExecution())

        // 4. Fatal crash recorded while collection is disabled still marks didCrashOnPreviousExecution=true.
        val deferredAppName = "kt-live-crash-prev-def-${System.nanoTime()}"
        val (_, deferredCrashlytics) = openApp(deferredAppName)
        deferredCrashlytics.setCrashlyticsCollectionEnabled(false)
        deferredCrashlytics.recordException(IllegalStateException("deferred-fatal"), isFatal = true)
        assertTrue(deferredCrashlytics.didCrashOnPreviousExecution())
        assertTrue(Tasks.await(deferredCrashlytics.checkForUnsentReports(), 10, TimeUnit.SECONDS))
        deferredCrashlytics.deleteUnsentReports()
        Tasks.await(deferredCrashlytics.flush(), 10, TimeUnit.SECONDS)

        FirebaseCrashlytics.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()
        val (_, restartedDeferred) = openApp(deferredAppName)
        assertFalse(restartedDeferred.didCrashOnPreviousExecution())
        val deferredRestartState = Tasks.await(restartedDeferred.getState(), 10, TimeUnit.SECONDS)
        assertEquals(true, deferredRestartState["didCrashOnPreviousExecution"])
        assertTrue(restartedDeferred.didCrashOnPreviousExecution())
        assertEquals(0, reportList(deferredRestartState, "unsentReports").size)

        println("PYRIC_KT_CRASHLYTICS_PREV_CRASH_VERIFIED=1")
    }

    @Test
    @DisplayName("crashlytics-kotlin#flush-and-get-state: flush awaits FIFO queue across suspending App Check and getState inspects per-app state")
    fun flushAwaitsSerializedOperationsAndGetStateInspectsPerAppBrokerStateAgainstLiveHost() = runBlocking {
        val appName = "kt-live-crash-flush-${System.nanoTime()}"
        val (bridge, crashlytics) = openApp(appName)

        // Clean app returns empty default broker state without prior writes.
        val emptyState = Tasks.await(crashlytics.getState(), 10, TimeUnit.SECONDS)
        assertEquals(true, emptyState["collectionEnabled"])
        assertNull(emptyState["userId"])
        assertTrue(mapField(emptyState, "customKeys").isEmpty())
        assertNull(emptyState["appVersion"])
        assertNull(emptyState["region"])
        assertEquals(false, emptyState["didCrashOnPreviousExecution"])
        assertEquals(0, reportList(emptyState, "logs").size)
        assertEquals(0, reportList(emptyState, "reports").size)
        assertEquals(0, reportList(emptyState, "unsentReports").size)

        val tokenCalls = AtomicInteger(0)
        crashlytics.app.appCheckTokenProvider = {
            if (tokenCalls.incrementAndGet() == 1) {
                delay(200)
            }
            null
        }

        crashlytics.setUserId("u-flush")
        crashlytics.setCustomKeys {
            key("scope", "docs/doc-1")
            key("step", 2)
        }
        crashlytics.log("before-flush-log")
        crashlytics.recordException(IllegalStateException("immediate-report"))
        crashlytics.setCrashlyticsCollectionEnabled(false)
        crashlytics.recordException(RuntimeException("queued-then-sent"))
        crashlytics.sendUnsentReports()
        crashlytics.setCrashlyticsCollectionEnabled(true)

        Tasks.await(crashlytics.flush(), 10, TimeUnit.SECONDS)
        val state = Tasks.await(crashlytics.getState(), 10, TimeUnit.SECONDS)
        assertTrue(bridge.isConnected)
        assertTrue(tokenCalls.get() >= 9)
        assertEquals(true, state["collectionEnabled"])
        assertEquals("u-flush", state["userId"])
        assertEquals("docs/doc-1", mapField(state, "customKeys")["scope"])
        assertEquals(2, (mapField(state, "customKeys")["step"] as Number).toInt())
        assertEquals(1, reportList(state, "logs").size)

        val reports = reportList(state, "reports")
        assertEquals(2, reports.size)
        assertEquals("immediate-report", reports[0]["message"])
        assertEquals(true, reports[0]["flushed"])
        assertEquals("queued-then-sent", reports[1]["message"])
        assertEquals(true, reports[1]["flushed"])
        assertEquals(0, reportList(state, "unsentReports").size)

        // Closed instance rejects Task-returning operations cleanly without crashing local flag reads.
        crashlytics.close()
        assertFalse(crashlytics.didCrashOnPreviousExecution())
        val flushFailure = assertThrows<ExecutionException> {
            Tasks.await(crashlytics.flush(), 5, TimeUnit.SECONDS)
        }.cause
        assertTrue(flushFailure is IllegalStateException)
        val stateFailure = assertThrows<ExecutionException> {
            Tasks.await(crashlytics.getState(), 5, TimeUnit.SECONDS)
        }.cause
        assertTrue(stateFailure is IllegalStateException)
        val checkFailure = assertThrows<ExecutionException> {
            Tasks.await(crashlytics.checkForUnsentReports(), 5, TimeUnit.SECONDS)
        }.cause
        assertTrue(checkFailure is IllegalStateException)

        println("PYRIC_KT_CRASHLYTICS_FLUSH_STATE_VERIFIED=1")
    }

    @Test
    @DisplayName("crashlytics-kotlin#unsent-reports-check-send-and-delete: unsent queue snapshots, empty no-ops, default-disabled fallback, and app isolation")
    fun unsentQueueCheckSendDeleteAndAppIsolationAgainstLiveHost() = runBlocking {
        val primaryName = "kt-live-crash-unsent-a-${System.nanoTime()}"
        val isolatedName = "kt-live-crash-unsent-b-${System.nanoTime()}"
        val (_, primary) = openApp(primaryName, dataCollectionDefaultEnabled = false)
        val (_, isolated) = openApp(isolatedName, dataCollectionDefaultEnabled = true)

        // 1. Empty queue check returns false and empty send/delete are safe no-ops.
        assertFalse(primary.isCrashlyticsCollectionEnabled())
        assertFalse(Tasks.await(primary.checkForUnsentReports(), 10, TimeUnit.SECONDS))
        primary.sendUnsentReports()
        primary.deleteUnsentReports()
        assertFalse(Tasks.await(primary.checkForUnsentReports(), 10, TimeUnit.SECONDS))

        // 2. Collection disabled via FirebaseApp.isDataCollectionDefaultEnabled = false queues unsent reports.
        primary.setUserId("u-unsent-initial")
        primary.setCustomKey("scope", "items/item-1")
        primary.recordException(IllegalStateException("default-disabled-queued"))
        assertTrue(Tasks.await(primary.checkForUnsentReports(), 10, TimeUnit.SECONDS))

        // flush() must NOT promote unsentReports into reports.
        Tasks.await(primary.flush(), 10, TimeUnit.SECONDS)
        assertTrue(Tasks.await(primary.checkForUnsentReports(), 10, TimeUnit.SECONDS))
        val queuedState = Tasks.await(primary.getState(), 10, TimeUnit.SECONDS)
        assertEquals(0, reportList(queuedState, "reports").size)
        val unsent = reportList(queuedState, "unsentReports")
        assertEquals(1, unsent.size)
        assertEquals("default-disabled-queued", unsent[0]["message"])
        assertEquals(false, unsent[0]["flushed"])
        assertEquals("u-unsent-initial", unsent[0]["userId"])
        assertEquals("items/item-1", mapField(unsent[0], "customKeys")["scope"])

        // 3. Mutating userId/customKeys after queuing does not overwrite the queued report's snapshot on sendUnsentReports().
        primary.setUserId("u-unsent-updated")
        primary.setCustomKey("scope", "items/item-2")
        primary.sendUnsentReports()
        assertFalse(Tasks.await(primary.checkForUnsentReports(), 10, TimeUnit.SECONDS))
        val afterSend = Tasks.await(primary.getState(), 10, TimeUnit.SECONDS)
        assertEquals(0, reportList(afterSend, "unsentReports").size)
        val sentReports = reportList(afterSend, "reports")
        assertEquals(1, sentReports.size)
        assertEquals("default-disabled-queued", sentReports[0]["message"])
        assertEquals(true, sentReports[0]["flushed"])
        assertEquals("u-unsent-initial", sentReports[0]["userId"])
        assertEquals("items/item-1", mapField(sentReports[0], "customKeys")["scope"])

        // 4. Subsequent queued report is discarded cleanly by deleteUnsentReports() while isolated app stays untouched.
        primary.recordException(RuntimeException("discard-queued"))
        assertTrue(Tasks.await(primary.checkForUnsentReports(), 10, TimeUnit.SECONDS))
        primary.deleteUnsentReports()
        assertFalse(Tasks.await(primary.checkForUnsentReports(), 10, TimeUnit.SECONDS))
        val afterDelete = Tasks.await(primary.getState(), 10, TimeUnit.SECONDS)
        assertEquals(0, reportList(afterDelete, "unsentReports").size)
        assertEquals(1, reportList(afterDelete, "reports").size)

        assertFalse(Tasks.await(isolated.checkForUnsentReports(), 10, TimeUnit.SECONDS))
        val isolatedState = Tasks.await(isolated.getState(), 10, TimeUnit.SECONDS)
        assertEquals(0, reportList(isolatedState, "unsentReports").size)
        assertEquals(0, reportList(isolatedState, "reports").size)

        println("PYRIC_KT_CRASHLYTICS_UNSENT_QUEUE_VERIFIED=1")
    }
}
