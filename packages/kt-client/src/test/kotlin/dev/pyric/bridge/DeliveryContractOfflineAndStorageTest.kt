package dev.pyric.bridge

import com.google.android.gms.tasks.OnCompleteListener
import com.google.android.gms.tasks.OnSuccessListener
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.database.FirebaseDatabase
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.storage.FirebaseStorage
import com.google.firebase.storage.OnPausedListener
import com.google.firebase.storage.OnProgressListener
import com.google.firebase.storage.StorageReference
import com.google.firebase.storage.StorageTask
import dev.pyric.storage.StorageMockBridgeHarness
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Deterministic gate-based tests verifying ADR-0019 delivery contract guarantees on
 * Firestore `addSnapshotsInSyncListener` (K17/D8 default deliveryQueue ordering, K20/D10
 * removal synchronization) and Storage `StorageTask` listeners (K20/D10 sibling and
 * off-thread removal).
 */
class DeliveryContractOfflineAndStorageTest {
    private val bridge = FakeReconnectBridge()
    private lateinit var app: FirebaseApp
    private lateinit var client: PyricBridgeClient

    @BeforeEach
    fun setUp() {
        FirebaseApp.clearInstancesForTest()
        FirebaseFirestore.clearInstancesForTest()
        FirebaseAuth.clearInstancesForTest()
        FirebaseDatabase.clearInstancesForTest()
        FirebaseStorage.clearInstancesForTest()
        app = FirebaseApp.initializeApp(
            "delivery-offline-storage-${System.nanoTime()}",
            FirebaseOptions.Builder()
                .setProjectId("offline-storage-proj")
                .setApiKey("offline-storage-key")
                .setApplicationId("offline-storage-app")
                .build()
        )
        client = PyricBridgeClient(
            url = "ws://127.0.0.1:5174/__pyric/sandbox",
            transportFactory = bridge,
            reconnectDelayMs = { 5L }
        )
    }

    @AfterEach
    fun tearDown() {
        runBlocking { client.disconnect() }
        bridge.shutdown()
        FirebaseStorage.clearInstancesForTest()
        FirebaseDatabase.clearInstancesForTest()
        FirebaseAuth.clearInstancesForTest()
        FirebaseFirestore.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()
    }

    private suspend fun awaitState(state: BridgeConnectionState) {
        withTimeout(10_000) {
            client.connectionStates.first { it == state }
        }
    }

    private fun deliverSnap(subId: Any?, value: Any?) {
        bridge.current.deliver(mapOf("type" to "worker-snap", "subId" to subId, "value" to value))
    }

    @Test
    fun `K17 D8 addSnapshotsInSyncListener default executor runs serialized on bridge deliveryQueue`() = runBlocking {
        awaitState(BridgeConnectionState.ATTACHED)

        val firestore = FirebaseFirestore(client, app, "(default)")
        val events = CopyOnWriteArrayList<String>()
        val inSyncEntered = CountDownLatch(1)
        val releaseInSync = CountDownLatch(1)
        val snapDelivered = CountDownLatch(1)
        val ranOnDeliveryThread = AtomicBoolean(false)

        val inSyncReg = firestore.addSnapshotsInSyncListener {
            ranOnDeliveryThread.set(client.deliveryQueue.isOnDeliveryThread())
            events.add("inSync")
            inSyncEntered.countDown()
            releaseInSync.await(10, TimeUnit.SECONDS)
        }

        assertTrue(inSyncEntered.await(10, TimeUnit.SECONDS))
        assertTrue(ranOnDeliveryThread.get(), "default addSnapshotsInSyncListener must execute on bridge deliveryQueue")

        val snapReg = firestore.document("sync/order").addSnapshotListener { snap, _ ->
            if (snap != null) {
                events.add("snap:${snap.get("v")}")
                snapDelivered.countDown()
            }
        }
        val subId = bridge.ofType("worker-sub").last()["subId"]
        deliverSnap(subId, mapOf("id" to "order", "exists" to true, "data" to mapOf("v" to 1)))

        // With inSync serialized on deliveryQueue, snap:1 waits behind inSync instead of racing ahead on IO.
        assertEquals(listOf("inSync"), events.toList())
        releaseInSync.countDown()
        assertTrue(snapDelivered.await(10, TimeUnit.SECONDS))
        assertEquals(listOf("inSync", "snap:1"), events.toList().take(2))

        inSyncReg.remove()
        snapReg.remove()
    }

    @Test
    fun `K20 D10 addSnapshotsInSyncListener remove waits for in-flight callback skips removed sibling and allows self-remove`() = runBlocking {
        awaitState(BridgeConnectionState.ATTACHED)

        val firestore = FirebaseFirestore(client, app, "(default)")
        val bgExecutor = Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "insync-bg-exec").apply { isDaemon = true }
        }
        try {
            val entered = CountDownLatch(1)
            val release = CountDownLatch(1)
            val inCallback = AtomicBoolean(false)
            val stillRunningAfterRemove = AtomicBoolean(false)
            val removeFinished = CountDownLatch(1)

            val slowReg = firestore.addSnapshotsInSyncListener(bgExecutor) {
                inCallback.set(true)
                entered.countDown()
                release.await(10, TimeUnit.SECONDS)
                inCallback.set(false)
            }
            assertTrue(entered.await(10, TimeUnit.SECONDS))

            val removerThread = Thread {
                slowReg.remove()
                stillRunningAfterRemove.set(inCallback.get())
                removeFinished.countDown()
            }
            removerThread.start()
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
            while (removerThread.state != Thread.State.BLOCKED && removeFinished.count > 0 && System.nanoTime() < deadline) {
                Thread.yield()
            }
            assertEquals(Thread.State.BLOCKED, removerThread.state, "addSnapshotsInSyncListener remove() must wait for in-flight callback")
            release.countDown()
            assertTrue(removeFinished.await(10, TimeUnit.SECONDS))
            removerThread.join(10_000)
            assertFalse(stillRunningAfterRemove.get(), "callback must finish before remove() returns")

            // Sibling removal during direct executor notification must suppress the removed sibling.
            val directExec = Executor { it.run() }
            val siblingCalls = AtomicInteger(0)
            val siblingReg = AtomicReference<ListenerRegistration?>(null)
            val armSiblingCancel = AtomicBoolean(false)
            val firstReg = firestore.addSnapshotsInSyncListener(directExec) {
                if (armSiblingCancel.get()) siblingReg.get()?.remove()
            }
            val secondReg = firestore.addSnapshotsInSyncListener(directExec) {
                siblingCalls.incrementAndGet()
            }
            siblingReg.set(secondReg)
            siblingCalls.set(0)
            armSiblingCancel.set(true)

            val syncedDocDone = CountDownLatch(1)
            val docReg = firestore.document("sync/sibling").addSnapshotListener { snap, _ ->
                if (snap != null) syncedDocDone.countDown()
            }
            val subId = bridge.ofType("worker-sub").last()["subId"]
            deliverSnap(subId, mapOf("id" to "sibling", "exists" to true, "data" to mapOf("ok" to true)))
            assertTrue(syncedDocDone.await(10, TimeUnit.SECONDS))

            // Drain any remaining deliveryQueue task so notifyInSyncIfAllListenersSynced has completed.
            val queueDrained = CountDownLatch(1)
            client.deliveryQueue.enqueue { queueDrained.countDown() }
            assertTrue(queueDrained.await(10, TimeUnit.SECONDS))
            assertEquals(0, siblingCalls.get(), "addSnapshotsInSyncListener removed by sibling callback must not fire")

            // Re-entrant self-removal must not deadlock (arm after registration variable is initialized).
            val selfCalls = AtomicInteger(0)
            val selfRegRef = AtomicReference<ListenerRegistration?>(null)
            val armSelfCancel = AtomicBoolean(false)
            val selfReg = firestore.addSnapshotsInSyncListener(directExec) {
                if (armSelfCancel.get()) {
                    selfCalls.incrementAndGet()
                    selfRegRef.get()?.remove()
                }
            }
            selfRegRef.set(selfReg)
            armSelfCancel.set(true)
            deliverSnap(subId, mapOf("id" to "sibling", "exists" to true, "data" to mapOf("ok" to false)))
            val queueDrained2 = CountDownLatch(1)
            client.deliveryQueue.enqueue { queueDrained2.countDown() }
            assertTrue(queueDrained2.await(10, TimeUnit.SECONDS))
            deliverSnap(subId, mapOf("id" to "sibling", "exists" to true, "data" to mapOf("ok" to true)))
            val queueDrained3 = CountDownLatch(1)
            client.deliveryQueue.enqueue { queueDrained3.countDown() }
            assertTrue(queueDrained3.await(10, TimeUnit.SECONDS))
            assertEquals(1, selfCalls.get(), "re-entrant self-removal must fire once and never deadlock")

            firstReg.remove()
            secondReg.remove()
            docReg.remove()
            selfReg.remove()
        } finally {
            bgExecutor.shutdownNow()
        }
    }

    private class FakeStorageSnapshot(
        override val error: Exception? = null
    ) : StorageTask.ProvideError

    private class ProbeStorageTask(
        ref: StorageReference
    ) : StorageTask<FakeStorageSnapshot>(ref) {
        override val snapshot: FakeStorageSnapshot = FakeStorageSnapshot()

        fun emitProgress() {
            notifyProgressIfActive(snapshot)
        }

        fun emitPaused(): Boolean = pause()

        fun emitSuccess() {
            tryCompleteSuccess(snapshot)
        }
    }

    @Test
    fun `K20 D10 StorageTask removeOnProgress removeOnPaused and removeOnComplete wait for in-flight skip removed sibling and allow self-remove`() {
        val harness = StorageMockBridgeHarness()
        val storage = FirebaseStorage.getInstance(app, harness.newBridgeClient())
        val bgExecutor = Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "storage-listener-exec").apply { isDaemon = true }
        }
        try {
            val task = ProbeStorageTask(storage.getReference("files/probe.bin"))

            // 1. Off-thread removeOnProgressListener waits for in-flight callback on executor.
            val entered = CountDownLatch(1)
            val release = CountDownLatch(1)
            val inCallback = AtomicBoolean(false)
            val stillRunningAfterRemove = AtomicBoolean(false)
            val removeFinished = CountDownLatch(1)
            lateinit var slowProgress: OnProgressListener<FakeStorageSnapshot>
            slowProgress = OnProgressListener {
                inCallback.set(true)
                entered.countDown()
                release.await(10, TimeUnit.SECONDS)
                inCallback.set(false)
            }
            task.addOnProgressListener(bgExecutor, slowProgress)
            task.emitProgress()
            assertTrue(entered.await(10, TimeUnit.SECONDS))

            val removerThread = Thread {
                task.removeOnProgressListener(slowProgress)
                stillRunningAfterRemove.set(inCallback.get())
                removeFinished.countDown()
            }
            removerThread.start()
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
            while (removerThread.state != Thread.State.BLOCKED && removeFinished.count > 0 && System.nanoTime() < deadline) {
                Thread.yield()
            }
            assertEquals(Thread.State.BLOCKED, removerThread.state, "removeOnProgressListener must wait for in-flight callback")
            release.countDown()
            assertTrue(removeFinished.await(10, TimeUnit.SECONDS))
            removerThread.join(10_000)
            assertFalse(stillRunningAfterRemove.get())

            // 2. Sibling removal inside onProgress suppresses the removed sibling callback.
            val siblingProgressCalls = AtomicInteger(0)
            val siblingProgress = OnProgressListener<FakeStorageSnapshot> { siblingProgressCalls.incrementAndGet() }
            val armProgressRemove = AtomicBoolean(false)
            task.addOnProgressListener {
                if (armProgressRemove.get()) task.removeOnProgressListener(siblingProgress)
            }
            task.addOnProgressListener(siblingProgress)
            siblingProgressCalls.set(0)
            armProgressRemove.set(true)
            task.emitProgress()
            assertEquals(0, siblingProgressCalls.get(), "progress listener removed by sibling callback must not fire")

            // 3. Re-entrant self-removal does not deadlock; sibling paused & complete removal also suppresses.
            val selfCalls = AtomicInteger(0)
            val armSelfProgressRemove = AtomicBoolean(false)
            lateinit var selfProgress: OnProgressListener<FakeStorageSnapshot>
            selfProgress = OnProgressListener {
                if (armSelfProgressRemove.get()) {
                    selfCalls.incrementAndGet()
                    task.removeOnProgressListener(selfProgress)
                }
            }
            task.addOnProgressListener(selfProgress)
            armSelfProgressRemove.set(true)
            task.emitProgress()
            task.emitProgress()
            assertEquals(1, selfCalls.get(), "self-removed progress listener must fire only once")

            val siblingPausedCalls = AtomicInteger(0)
            val siblingPaused = OnPausedListener<FakeStorageSnapshot> { siblingPausedCalls.incrementAndGet() }
            task.addOnPausedListener { task.removeOnPausedListener(siblingPaused) }
            task.addOnPausedListener(siblingPaused)
            assertTrue(task.emitPaused())
            assertEquals(0, siblingPausedCalls.get(), "paused listener removed by sibling callback must not fire")
            assertTrue(task.resume())

            val siblingSuccessCalls = AtomicInteger(0)
            val siblingCompleteCalls = AtomicInteger(0)
            val siblingSuccess = OnSuccessListener<FakeStorageSnapshot> { siblingSuccessCalls.incrementAndGet() }
            val siblingComplete = OnCompleteListener<FakeStorageSnapshot> { siblingCompleteCalls.incrementAndGet() }
            task.addOnSuccessListener {
                task.removeOnSuccessListener(siblingSuccess)
                task.removeOnCompleteListener(siblingComplete)
            }
            task.addOnSuccessListener(siblingSuccess)
            task.addOnCompleteListener(siblingComplete)
            task.emitSuccess()
            assertEquals(0, siblingSuccessCalls.get(), "success listener removed during terminal dispatch must not fire")
            assertEquals(0, siblingCompleteCalls.get(), "complete listener removed during terminal dispatch must not fire")
        } finally {
            bgExecutor.shutdownNow()
            harness.closeAll()
        }
    }

    @Test
    fun `K20 D10 StorageTask suppresses deferred PRE_COMPLETE progress replay removed before drain`() {
        val harness = StorageMockBridgeHarness()
        val storage = FirebaseStorage.getInstance(app, harness.newBridgeClient())
        val enteredSuccess = CountDownLatch(1)
        val releaseSuccess = CountDownLatch(1)
        val task = ProbeStorageTask(storage.getReference("items/item.bin"))
        task.addOnSuccessListener {
            enteredSuccess.countDown()
            assertTrue(releaseSuccess.await(10, TimeUnit.SECONDS))
        }
        val settler = Thread({ task.emitSuccess() }, "storage-pre-complete-settler")
        try {
            settler.start()
            assertTrue(enteredSuccess.await(10, TimeUnit.SECONDS))

            val execCount = AtomicInteger(0)
            val directExec = Executor { runnable ->
                execCount.incrementAndGet()
                runnable.run()
            }
            val order = CopyOnWriteArrayList<String>()
            val removable = OnProgressListener<FakeStorageSnapshot> { order.add("removed-progress") }

            // Registered while settlingThread is blocked in PRE_COMPLETE, so replay is deferred.
            task.addOnProgressListener(directExec, removable)
            task.removeOnProgressListener(removable)
            task.addOnProgressListener(directExec) { order.add("kept-progress") }
            task.addOnSuccessListener(directExec) { order.add("late-success") }
            task.addOnCompleteListener(directExec) { order.add("late-complete") }
            assertEquals(0, execCount.get(), "PRE_COMPLETE replays must wait behind in-flight listener")

            releaseSuccess.countDown()
            settler.join(10_000)
            assertFalse(settler.isAlive, "settling thread did not finish")

            assertEquals(listOf("kept-progress", "late-success", "late-complete"), order.toList())
            assertEquals(3, execCount.get(), "removed deferred progress replay must not invoke executor")
        } finally {
            releaseSuccess.countDown()
            settler.join(10_000)
            harness.closeAll()
        }
    }
}
