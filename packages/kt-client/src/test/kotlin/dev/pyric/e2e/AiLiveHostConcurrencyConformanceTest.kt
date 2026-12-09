package dev.pyric.e2e

import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.ai.FirebaseAI
import com.google.firebase.ai.type.Content
import com.google.firebase.ai.type.InvalidStateException
import com.google.firebase.ai.type.QuotaExceededException
import com.google.firebase.ai.type.RequestOptions
import com.google.firebase.ai.type.RequestTimeoutException
import com.google.firebase.ai.type.ResponseStoppedException
import com.google.firebase.ai.type.SerializationException
import com.google.firebase.ai.type.TextPart
import com.google.firebase.ai.type.content
import com.google.firebase.appcheck.FirebaseAppCheck
import dev.pyric.bridge.PyricBridgeClient
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.take
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Assumptions
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

class AiLiveHostConcurrencyConformanceTest {

    private lateinit var liveBridgeUrl: String
    private val bridges = mutableListOf<PyricBridgeClient>()

    @BeforeEach
    fun setUp() {
        val envUrl = System.getenv("PYRIC_LIVE_AI_BRIDGE_URL")
        Assumptions.assumeTrue(
            !envUrl.isNullOrBlank(),
            "Skipping AiLiveHostConcurrencyConformanceTest: PYRIC_LIVE_AI_BRIDGE_URL is unset"
        )
        liveBridgeUrl = envUrl!!.trim()
        FirebaseAI.reset()
        FirebaseAppCheck.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()
    }

    @AfterEach
    fun tearDown() {
        for (bridge in bridges) {
            runCatching { bridge.terminate() }
        }
        bridges.clear()
        FirebaseAI.reset()
        FirebaseAppCheck.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()
    }

    private fun newBridge(): PyricBridgeClient {
        val client = PyricBridgeClient(url = liveBridgeUrl)
        bridges.add(client)
        return client
    }

    private fun initApp(name: String, appId: String): FirebaseApp =
        FirebaseApp.initializeApp(
            name,
            FirebaseOptions.Builder()
                .setProjectId("demo-kotlin-ai")
                .setApiKey("sandbox-api-key")
                .setApplicationId(appId)
                .build()
        )

    @Test
    fun concurrentLiveOkHttpStreamsDeliverWorkerUnsubWithoutDisturbingSiblingStreams(): Unit = runBlocking {
        val app = initApp("live-ai-conc-streams", "1:424242424242:android:aiconcstreams")
        val bridge = newBridge()
        val model = FirebaseAI.getInstance(app, bridge).generativeModel("gemini-2.5-flash")

        withContext(Dispatchers.Default) {
            coroutineScope {
                val fullJobs = (1..3).map { idx ->
                    async {
                        val marker = "SCRIPT_CONC_FULL_$idx"
                        val text = model.generateContentStream("$marker: run full stream")
                            .toList()
                            .joinToString("") { it.text.orEmpty() }
                        assertEquals("full-$idx-a|full-$idx-b|full-$idx-c", text)
                    }
                }

                val takeOneJobs = (1..2).map { idx ->
                    async {
                        val marker = "SCRIPT_CONC_TAKE_$idx"
                        val taken = model.generateContentStream("$marker: cancel after 1")
                            .take(1)
                            .toList()
                        assertEquals("take-$idx-first", taken.single().text)
                    }
                }

                val cancelScopeJob = async {
                    val seenFirst = CompletableDeferred<String>()
                    val collector = launch {
                        model.generateContentStream("SCRIPT_CONC_JOB_CANCEL: cancel mid flight")
                            .collect { chunk ->
                                if (!seenFirst.isCompleted) {
                                    seenFirst.complete(chunk.text.orEmpty())
                                }
                            }
                    }
                    assertEquals("job-cancel-first", seenFirst.await())
                    collector.cancelAndJoin()
                }

                (fullJobs + takeOneJobs + listOf(cancelScopeJob)).awaitAll()
            }
        }
    }

    @Test
    fun chatThoughtPartSeparationAndEmptyCandidateGuardAgainstLiveHost(): Unit = runBlocking {
        val app = initApp("live-ai-conc-chat", "1:424242424242:android:aiconcchat")
        val bridge = newBridge()
        val chat = FirebaseAI.getInstance(app, bridge)
            .generativeModel("gemini-2.5-flash")
            .startChat()

        // Unblocked empty-candidate response throws SerializationException and leaves Chat.history clean
        assertThrows<SerializationException> {
            runBlocking { chat.sendMessage("SCRIPT_CONC_EMPTY_CANDIDATES: unblocked empty") }
        }
        assertTrue(chat.history.isEmpty())

        // Streaming response with internal thought part + signed answer part keeps thought excluded from .text
        val chunks = chat.sendMessageStream("SCRIPT_CONC_CHAT_THOUGHT: reason then answer").toList()
        val combinedPublicText = chunks.joinToString("") { it.text.orEmpty() }
        assertEquals("Verified public answer.", combinedPublicText)

        assertEquals(2, chat.history.size)
        val modelParts = chat.history.last().parts
        assertEquals(2, modelParts.size)
        val thoughtPart = modelParts[0] as TextPart
        assertTrue(thoughtPart.isThought)
        assertEquals("Internal chain of thought.", thoughtPart.text)

        val answerPart = modelParts[1] as TextPart
        assertFalse(answerPart.isThought)
        assertEquals("Verified public answer.", answerPart.text)
        assertNotNull(answerPart.thoughtSignature)
    }

    @Test
    fun chatConcurrentTurnGuardRejectsOverlappingUnaryCallsAndReleasesLockOnCompleteFailureTimeoutAndCancel(): Unit =
        runBlocking {
            val app = initApp("live-ai-chat-guard-unary", "1:424242424242:android:aichatguardu")
            val bridge = newBridge()
            bridge.connect()

            val ai = FirebaseAI.getInstance(app, bridge)
            val model = ai.generativeModel(
                modelName = "gemini-2.5-flash",
                requestOptions = RequestOptions(timeoutInMillis = 5_000L)
            )
            val tightModel = ai.generativeModel(
                modelName = "gemini-2.5-flash",
                requestOptions = RequestOptions(timeoutInMillis = 120L)
            )
            val chat = model.startChat()
            val siblingChat = model.startChat()

            // Invalid prompt roles fail before acquiring the turn lock and leave history clean.
            assertThrows<InvalidStateException> {
                runBlocking { chat.sendMessage(content("model") { text("forged model role") }) }
            }
            assertThrows<InvalidStateException> {
                chat.sendMessageStream(content("system") { text("forged system role") })
            }
            assertTrue(chat.history.isEmpty())

            // 1. Overlapping sendMessage and sendMessageStream rejected while unary turn is in-flight.
            val heldOk = async(start = CoroutineStart.UNDISPATCHED) {
                chat.sendMessage("SCRIPT_CHAT_GUARD_HOLD_OK: first held unary")
            }
            val overlapUnary = assertThrows<InvalidStateException> {
                runBlocking { chat.sendMessage("overlap-unary-during-unary") }
            }
            assertTrue(overlapUnary.message!!.contains("ongoing request"))
            val overlapStream = assertThrows<InvalidStateException> {
                runBlocking { chat.sendMessageStream("overlap-stream-during-unary").toList() }
            }
            assertTrue(overlapStream.message!!.contains("ongoing request"))
            // Rejected overlaps must never release the active permit.
            assertThrows<InvalidStateException> {
                runBlocking { chat.sendMessage("overlap-unary-second-check") }
            }

            // Independent sibling Chat succeeds concurrently and releases the held op over FIFO WebSocket.
            val siblingReply = siblingChat.sendMessage("SCRIPT_CHAT_GUARD_RELEASE_SIBLING_1: sibling ok")
            assertEquals("sibling-chat-ok-1", siblingReply.text)
            assertEquals("held-unary-ok", heldOk.await().text)
            assertEquals(2, chat.history.size)

            // 2. Lock released and history unchanged after in-flight unary wire error (429).
            val heldErr = async(start = CoroutineStart.UNDISPATCHED) {
                runCatching { chat.sendMessage("SCRIPT_CHAT_GUARD_HOLD_ERR: held 429") }
            }
            assertThrows<InvalidStateException> {
                runBlocking { chat.sendMessage("overlap-during-error-turn") }
            }
            assertEquals(
                "sibling-chat-ok-2",
                siblingChat.sendMessage("SCRIPT_CHAT_GUARD_RELEASE_SIBLING_2: release err").text
            )
            assertTrue(heldErr.await().exceptionOrNull() is QuotaExceededException)
            assertEquals(2, chat.history.size)

            // 3. Lock released and history unchanged after in-flight unary safety block.
            val heldBlocked = async(start = CoroutineStart.UNDISPATCHED) {
                runCatching { chat.sendMessage("SCRIPT_CHAT_GUARD_HOLD_BLOCKED: held safety") }
            }
            assertThrows<InvalidStateException> {
                runBlocking { chat.sendMessageStream("overlap-during-blocked-turn").toList() }
            }
            assertEquals(
                "sibling-chat-ok-3",
                siblingChat.sendMessage("SCRIPT_CHAT_GUARD_RELEASE_SIBLING_3: release block").text
            )
            assertTrue(heldBlocked.await().exceptionOrNull() is ResponseStoppedException)
            assertEquals(2, chat.history.size)

            // 4. Lock released and history unchanged after coroutine cancellation of an in-flight unary turn.
            val cancelledUnary = launch(start = CoroutineStart.UNDISPATCHED) {
                chat.sendMessage("SCRIPT_CHAT_GUARD_HOLD_CANCEL: cancel unary mid-flight")
            }
            assertThrows<InvalidStateException> {
                runBlocking { chat.sendMessage("overlap-during-cancelled-unary") }
            }
            cancelledUnary.cancelAndJoin()
            val afterCancel = chat.sendMessage("SCRIPT_CHAT_GUARD_RELEASE_AFTER_CANCEL: recover")
            assertEquals("recovered-after-unary-cancel", afterCancel.text)
            assertEquals(4, chat.history.size)

            // 5. Lock released and history unchanged after client deadline timeout on Chat.sendMessage.
            val tightChat = tightModel.startChat()
            assertThrows<RequestTimeoutException> {
                runBlocking { tightChat.sendMessage("SCRIPT_TIMEOUT_HOLD_CHAT: tight chat timeout") }
            }
            assertTrue(tightChat.history.isEmpty())
            val afterTimeout = tightChat.sendMessage("SCRIPT_CHAT_GUARD_RECOVER_TIMEOUT: recover after timeout")
            assertEquals("guard-lock-released-timeout", afterTimeout.text)
            assertEquals(2, tightChat.history.size)
        }

    @Test
    fun chatConcurrentTurnGuardRejectsOverlapsDuringLiveStreamAndReleasesOnCompleteErrorAndCancel(): Unit =
        runBlocking {
            val app = initApp("live-ai-chat-guard-stream", "1:424242424242:android:aichatguards")
            val bridge = newBridge()
            bridge.connect()

            val model = FirebaseAI.getInstance(app, bridge).generativeModel("gemini-2.5-flash")
            val seedHistory = mutableListOf(
                content("user") { text("seed user turn") },
                content("model") { text("seed model turn") }
            )
            val chat = model.startChat(seedHistory)
            val siblingChat = model.startChat()

            // Defensive copy of seed history and immutable point-in-time Chat.history snapshot.
            seedHistory.clear()
            val initialSnapshot = chat.history
            assertEquals(2, initialSnapshot.size)
            @Suppress("UNCHECKED_CAST")
            assertThrows<UnsupportedOperationException> {
                (initialSnapshot as MutableList<Content>).add(content("user") { text("mutated") })
            }

            // 1. Overlapping sendMessage and sendMessageStream rejected while stream turn is in-flight.
            val firstChunkSeen = CompletableDeferred<Unit>()
            val releaseCollector = CompletableDeferred<Unit>()
            val streamJob = async(Dispatchers.Default) {
                val pieces = mutableListOf<String>()
                chat.sendMessageStream("SCRIPT_CHAT_GUARD_STREAM_HOLD: pause mid-stream").collect { chunk ->
                    pieces.add(chunk.text.orEmpty())
                    if (!firstChunkSeen.isCompleted) {
                        firstChunkSeen.complete(Unit)
                        releaseCollector.await()
                    }
                }
                pieces.joinToString("")
            }
            firstChunkSeen.await()

            val overlapUnary = assertThrows<InvalidStateException> {
                runBlocking { chat.sendMessage("overlap-unary-during-stream") }
            }
            assertTrue(overlapUnary.message!!.contains("ongoing request"))
            val overlapStream = assertThrows<InvalidStateException> {
                runBlocking { chat.sendMessageStream("overlap-stream-during-stream").toList() }
            }
            assertTrue(overlapStream.message!!.contains("ongoing request"))
            // Rejected stream overlap must not release the active turn lock.
            assertThrows<InvalidStateException> {
                runBlocking { chat.sendMessageStream("overlap-stream-second-check").toList() }
            }

            // Independent sibling Chat succeeds concurrently while first Chat holds its stream lock.
            val siblingReply = siblingChat.sendMessage("SCRIPT_CHAT_GUARD_RECOVER_SIBLING: sibling during stream")
            assertEquals("guard-lock-released-sibling", siblingReply.text)

            releaseCollector.complete(Unit)
            assertEquals("guard-stream-1|guard-stream-2", streamJob.await())
            assertEquals(2, initialSnapshot.size)
            assertEquals(4, chat.history.size)

            // 2. Stream wire error, empty-candidate stream, .take(1), and coroutine cancel all release lock & rollback.
            assertThrows<QuotaExceededException> {
                runBlocking { chat.sendMessageStream("SCRIPT_CHAT_GUARD_STREAM_ERR: stream 429").toList() }
            }
            assertEquals(4, chat.history.size)

            assertThrows<SerializationException> {
                runBlocking { chat.sendMessageStream("SCRIPT_CHAT_GUARD_EMPTY_STREAM: empty stream").toList() }
            }
            assertEquals(4, chat.history.size)

            val taken = chat.sendMessageStream("SCRIPT_CHAT_GUARD_STREAM_TAKE_ONE: take one")
                .take(1)
                .toList()
            assertEquals("guard-take-1", taken.single().text)
            assertEquals(4, chat.history.size)

            val cancelFirstSeen = CompletableDeferred<String>()
            val cancelCollector = launch(Dispatchers.Default) {
                chat.sendMessageStream("SCRIPT_CHAT_GUARD_STREAM_CANCEL_JOB: cancel collector").collect { chunk ->
                    if (!cancelFirstSeen.isCompleted) {
                        cancelFirstSeen.complete(chunk.text.orEmpty())
                    }
                }
            }
            assertEquals("guard-cancel-1", cancelFirstSeen.await())
            cancelCollector.cancelAndJoin()
            assertEquals(4, chat.history.size)

            val recovered = chat.sendMessage("SCRIPT_CHAT_GUARD_RECOVER_STREAM: post stream failures")
            assertEquals("guard-lock-released-stream", recovered.text)
            assertEquals(6, chat.history.size)
        }
}
