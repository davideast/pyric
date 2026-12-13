package dev.pyric.e2e

import com.google.android.gms.tasks.Tasks
import com.google.firebase.Firebase
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.ai.FirebaseAI
import com.google.firebase.ai.GenerativeBackend as AiPackageGenerativeBackend
import com.google.firebase.ai.ai
import com.google.firebase.ai.type.FinishReason
import com.google.firebase.ai.type.FirebaseAIException
import com.google.firebase.ai.type.GenerativeBackend
import com.google.firebase.ai.type.HarmBlockMethod
import com.google.firebase.ai.type.HarmBlockThreshold
import com.google.firebase.ai.type.HarmCategory
import com.google.firebase.ai.type.InvalidLocationException
import com.google.firebase.ai.type.InvalidStateException
import com.google.firebase.ai.type.RequestOptions
import com.google.firebase.ai.type.SafetySetting
import com.google.firebase.ai.type.ServerException
import com.google.firebase.app
import com.google.firebase.appcheck.AppCheckProvider
import com.google.firebase.appcheck.AppCheckProviderFactory
import com.google.firebase.appcheck.AppCheckToken
import com.google.firebase.appcheck.FirebaseAppCheck
import com.google.firebase.appcheck.debug.DebugAppCheckProviderFactory
import dev.pyric.bridge.PyricBridgeClient
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotSame
import org.junit.jupiter.api.Assertions.assertSame
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Assumptions
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

private class BleedProbeAppCheckToken(
    override val token: String,
    override val expireTimeMillis: Long
) : AppCheckToken()

class AiLiveHostInstanceAndBackendsConformanceTest {

    private lateinit var liveBridgeUrl: String
    private val bridges = mutableListOf<PyricBridgeClient>()

    @BeforeEach
    fun setUp() {
        val envUrl = System.getenv("PYRIC_LIVE_AI_BRIDGE_URL")
        Assumptions.assumeTrue(
            !envUrl.isNullOrBlank(),
            "Skipping AiLiveHostInstanceAndBackendsConformanceTest: PYRIC_LIVE_AI_BRIDGE_URL is unset"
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

    private fun options(appId: String): FirebaseOptions =
        FirebaseOptions.Builder()
            .setProjectId("demo-kotlin-ai")
            .setApiKey("sandbox-api-key")
            .setApplicationId(appId)
            .build()

    private fun initApp(name: String, appId: String): FirebaseApp =
        FirebaseApp.initializeApp(name, options(appId))

    @Test
    fun agentPlatformDefaultsToGlobalRoutesUnaryCountAndStreamAndAllowsHarmBlockMethod(): Unit = runBlocking {
        val app = initApp("live-ai-agent-platform", "1:424242424242:android:aiagentplatform")

        // No explicit bridge: instance resolves PYRIC_LIVE_AI_BRIDGE_URL into an owned live bridge.
        val agentDefault = Firebase.ai(app, GenerativeBackend.agentPlatform())
        assertEquals("global", agentDefault.backend.location)
        assertSame(agentDefault, FirebaseAI.getInstance(app, AiPackageGenerativeBackend.agentPlatform("global")))
        assertEquals(liveBridgeUrl, agentDefault.bridgeClient.url)

        val severitySafety = listOf(
            SafetySetting(
                HarmCategory.DANGEROUS_CONTENT,
                HarmBlockThreshold.MEDIUM_AND_ABOVE,
                HarmBlockMethod.SEVERITY
            )
        )

        // Google AI rejects HarmBlockMethod client-side before any frame reaches AiBroker.
        val googleWithMethod = Firebase.ai(app, GenerativeBackend.googleAI()).generativeModel(
            modelName = "gemini-2.5-flash",
            safetySettings = severitySafety
        )
        val unaryUnsupported = assertThrows<InvalidStateException> {
            runBlocking { googleWithMethod.generateContent("SCRIPT_SHOULD_NOT_REACH_HOST: google severity") }
        }
        assertTrue(unaryUnsupported.message!!.contains("HarmBlockMethod"))
        assertThrows<InvalidStateException> {
            runBlocking {
                googleWithMethod.generateContentStream("SCRIPT_SHOULD_NOT_REACH_HOST: google severity stream").toList()
            }
        }

        // Agent Platform permits HarmBlockMethod and forwards it to the live host.
        val unaryModel = agentDefault.generativeModel(
            modelName = "gemini-2.5-flash",
            safetySettings = severitySafety
        )
        val unaryResponse = unaryModel.generateContent("SCRIPT_AGENT_PLATFORM_PING: unary default global")
        assertEquals("Agent Platform ping ok.", unaryResponse.text)
        assertEquals("gemini-2.5-flash", unaryResponse.modelVersion)
        assertEquals(FinishReason.STOP, unaryResponse.candidates.single().finishReason)

        val counted = agentDefault.generativeModel("models/gemini-2.5-pro")
            .countTokens("count agent platform tokens deterministically")
        assertTrue(counted.totalTokens > 0)

        val streamed = agentDefault.generativeModel("publishers/google/models/gemini-2.5-flash")
            .generateContentStream("SCRIPT_BACKEND_NORM_STREAM: agent global")
            .toList()
        assertEquals("Backend stream ok.", streamed.joinToString("") { it.text.orEmpty() })
        assertEquals("gemini-2.5-flash", streamed.last().modelVersion)

        val regional = Firebase.ai(app, GenerativeBackend.agentPlatform("europe-west4"))
        assertEquals("europe-west4", regional.backend.location)
        assertNotSame(agentDefault, regional)
        val regionalResponse = regional.generativeModel("gemini-2.5-flash-lite")
            .generateContent("SCRIPT_AGENT_PLATFORM_PING: regional europe-west4")
        assertEquals("Agent Platform ping ok.", regionalResponse.text)
        assertEquals("gemini-2.5-flash-lite", regionalResponse.modelVersion)
    }

    @Test
    fun invalidLocationsAndMalformedModelNamesFailLocallyBeforeLiveHost(): Unit = runBlocking {
        val app = initApp("live-ai-invalid-loc", "1:424242424242:android:aiinvalidloc")
        val badLocations = listOf(
            "",
            "   ",
            "\t\n",
            "/global",
            "us-central1/",
            "us/central1",
            "projects/demo-kotlin-ai/locations/global"
        )
        for (bad in badLocations) {
            val agentErr = assertThrows<InvalidLocationException> {
                Firebase.ai(app, GenerativeBackend.agentPlatform(bad))
            }
            assertTrue(agentErr is FirebaseAIException)
            assertEquals("Invalid location \"$bad\"", agentErr.message)

            val vertexErr = assertThrows<InvalidLocationException> {
                FirebaseAI.getInstance(app, GenerativeBackend.vertexAI(bad))
            }
            assertEquals("Invalid location \"$bad\"", vertexErr.message)
        }

        val google = Firebase.ai(app, GenerativeBackend.googleAI())
        val agent = Firebase.ai(app, GenerativeBackend.agentPlatform())
        val badModels = listOf("", "   ", "models/", "publishers/google/models/", "gemini 2.5", "models//gemini-2.5-flash")
        for (badModel in badModels) {
            assertThrows<InvalidStateException> { google.generativeModel(badModel) }
            assertThrows<InvalidStateException> { agent.generativeModel(badModel) }
        }

        // Valid calls after local rejections still reach the live host cleanly.
        val ok = agent.generativeModel("gemini-2.5-flash")
            .generateContent("SCRIPT_BACKENDS_AFTER_REJECT: recovered")
        assertEquals("Valid request after local rejection ok.", ok.text)
    }

    @Test
    fun backendModelNormalizationAvoidsDoublePrefixingAcrossUnaryCountAndStream(): Unit = runBlocking {
        val app = initApp("live-ai-norm", "1:424242424242:android:ainormapp")
        val bridge = newBridge()

        val google = FirebaseAI.getInstance(app, bridge, GenerativeBackend.googleAI())
        val googleInputs = listOf(
            "gemini-2.5-flash",
            "models/gemini-2.5-flash",
            "  gemini-2.5-flash  ",
            "  models/gemini-2.5-flash  "
        )
        for (raw in googleInputs) {
            val model = google.generativeModel(raw)
            assertEquals("models/gemini-2.5-flash", model.normalizedModelName)
            val res = model.generateContent("SCRIPT_BACKEND_NORM_UNARY: google")
            assertEquals("Backend normalization unary ok.", res.text)
            assertEquals("gemini-2.5-flash", res.modelVersion)
        }
        assertTrue(
            google.generativeModel("models/gemini-2.5-flash")
                .countTokens("SCRIPT_BACKEND_NORM_COUNT google").totalTokens > 0
        )
        val googleStream = google.generativeModel("  models/gemini-2.5-flash  ")
            .generateContentStream("SCRIPT_BACKEND_NORM_STREAM: google")
            .toList()
        assertEquals("Backend stream ok.", googleStream.joinToString("") { it.text.orEmpty() })

        val vertex = FirebaseAI.getInstance(app, bridge, GenerativeBackend.vertexAI("us-central1"))
        val vertexInputs = listOf(
            "gemini-2.5-pro",
            "models/gemini-2.5-pro",
            "publishers/google/models/gemini-2.5-pro",
            "  models/gemini-2.5-pro  "
        )
        for (raw in vertexInputs) {
            val model = vertex.generativeModel(raw)
            assertEquals("publishers/google/models/gemini-2.5-pro", model.normalizedModelName)
            val res = model.generateContent("SCRIPT_BACKEND_NORM_UNARY: vertex")
            assertEquals("Backend normalization unary ok.", res.text)
            assertEquals("gemini-2.5-pro", res.modelVersion)
        }
        assertTrue(
            vertex.generativeModel("publishers/google/models/gemini-2.5-pro")
                .countTokens("SCRIPT_BACKEND_NORM_COUNT vertex").totalTokens > 0
        )
        val vertexStream = vertex.generativeModel("models/gemini-2.5-pro")
            .generateContentStream("SCRIPT_BACKEND_NORM_STREAM: vertex")
            .toList()
        assertEquals("Backend stream ok.", vertexStream.joinToString("") { it.text.orEmpty() })
        assertEquals("gemini-2.5-pro", vertexStream.last().modelVersion)

        // A custom publisher resource on agentPlatform is forwarded verbatim (no publishers/google/ prepend),
        // and AiBroker's model validation rejects the unknown publisher model with NOT_FOUND.
        val agent = FirebaseAI.getInstance(app, bridge, GenerativeBackend.agentPlatform())
        val customModel = agent.generativeModel("publishers/custom/models/custom-gemini")
        assertEquals("publishers/custom/models/custom-gemini", customModel.normalizedModelName)
        val unaryNotFound = assertThrows<ServerException> {
            runBlocking { customModel.generateContent("SCRIPT_BACKEND_NORM_UNARY: custom publisher") }
        }
        assertTrue(unaryNotFound.message!!.contains("publishers/custom/models/custom-gemini"))
        assertFalse(unaryNotFound.message!!.contains("publishers/google/publishers/"))

        val streamNotFound = assertThrows<ServerException> {
            runBlocking {
                customModel.generateContentStream("SCRIPT_BACKEND_NORM_STREAM: custom publisher").toList()
            }
        }
        assertTrue(streamNotFound.message!!.contains("publishers/custom/models/custom-gemini"))
    }

    @Test
    fun instanceScopingKtxDefaultAppLimitedUseAndSharedBridgeIsolation(): Unit = runBlocking {
        val defaultApp = FirebaseApp.initializeApp(options("1:424242424242:android:ailimitedcheck"))
        assertSame(defaultApp, Firebase.app)

        val defaultAi = Firebase.ai
        assertSame(defaultAi, FirebaseAI.instance)
        assertSame(defaultAi, FirebaseAI.getInstance())
        assertSame(defaultAi, FirebaseAI.getInstance(Firebase.app))
        assertSame(defaultAi, Firebase.ai(backend = GenerativeBackend.googleAI()))
        assertFalse(defaultAi.useLimitedUseAppCheckTokens)

        val agentGlobal = FirebaseAI.getInstance(GenerativeBackend.agentPlatform())
        assertSame(agentGlobal, Firebase.ai(backend = GenerativeBackend.agentPlatform("global")))
        // vertexAI("global") and agentPlatform() target the same underlying Vertex/Agent Platform backend.
        assertSame(agentGlobal, Firebase.ai(backend = GenerativeBackend.vertexAI("global")))
        assertNotSame(defaultAi, agentGlobal)
        assertNotSame(agentGlobal, FirebaseAI.getInstance(GenerativeBackend.vertexAI()))

        val preAppCheck = defaultAi.generativeModel("gemini-2.5-flash")
            .generateContent("SCRIPT_SCOPE_PING: default app")
        assertEquals("Instance scope ping ok.", preAppCheck.text)

        // Same FirebaseApp hosts standard and limited-use instances side by side.
        FirebaseAppCheck.getInstance(defaultApp)
            .installAppCheckProviderFactory(DebugAppCheckProviderFactory.getInstance())

        val limitedGoogle = Firebase.ai(useLimitedUseAppCheckTokens = true)
        assertSame(limitedGoogle, FirebaseAI.getInstance(GenerativeBackend.googleAI(), true))
        assertNotSame(defaultAi, limitedGoogle)
        assertTrue(limitedGoogle.useLimitedUseAppCheckTokens)

        val limitedAgent = FirebaseAI.getInstance(
            backend = GenerativeBackend.agentPlatform(),
            useLimitedUseAppCheckTokens = true
        )
        assertNotSame(agentGlobal, limitedAgent)
        assertNotSame(limitedGoogle, limitedAgent)

        assertEquals(
            "Instance scope ping ok.",
            defaultAi.generativeModel("gemini-2.5-flash").generateContent("SCRIPT_SCOPE_PING: std-on-default").text
        )
        assertEquals(
            "Instance scope ping ok.",
            limitedGoogle.generativeModel("gemini-2.5-flash").generateContent("SCRIPT_SCOPE_PING: lim-google").text
        )
        val limStream = limitedAgent.generativeModel("gemini-2.5-flash")
            .generateContentStream("SCRIPT_SCOPE_STREAM: lim-agent")
            .toList()
        assertEquals("Scoped stream ok.", limStream.joinToString("") { it.text.orEmpty() })

        // Concurrent acquisition coalesces to one FirebaseAI instance and one owned bridge.
        val concurrentApp = initApp("live-ai-scope-concurrent", "1:424242424242:android:aiscopeconc")
        val gathered = (1..8).map {
            async(Dispatchers.Default) {
                val ai = Firebase.ai(concurrentApp, GenerativeBackend.agentPlatform("us-east4"))
                ai to ai.bridgeClient
            }
        }.awaitAll()
        val firstPair = gathered.first()
        for (pair in gathered) {
            assertSame(firstPair.first, pair.first)
            assertSame(firstPair.second, pair.second)
        }
        assertNotSame(agentGlobal, firstPair.first)

        // Forged App Check on appWithBadCheck must not bleed into cleanApp sharing the same explicit bridge.
        val sharedBridge = newBridge()
        val cleanApp = initApp("live-ai-scope-clean", "1:424242424242:android:aiscopeclean")
        val badApp = initApp("live-ai-scope-bad", "1:424242424242:android:aiscopebad")
        val cleanAi = FirebaseAI.getInstance(cleanApp, sharedBridge)
        FirebaseAppCheck.getInstance(badApp, sharedBridge).installAppCheckProviderFactory(
            AppCheckProviderFactory {
                AppCheckProvider {
                    Tasks.forResult(
                        BleedProbeAppCheckToken(
                            token = "forged.unsigned.jwt",
                            expireTimeMillis = System.currentTimeMillis() + 300_000L
                        )
                    )
                }
            }
        )
        // badApp bind ran last; direct op dispatch has badApp's forged provider active on sharedBridge,
        // exercising the exact interleaving window that used to leak standard tokens into another app's AI op.
        badApp.bindBridgeClient(sharedBridge)
        val rawNoBleed = sharedBridge.op(
            method = "ai.generateContent",
            params = mapOf(
                "model" to "models/gemini-2.5-flash",
                "request" to mapOf(
                    "contents" to listOf(
                        mapOf(
                            "role" to "user",
                            "parts" to listOf(mapOf("text" to "SCRIPT_SCOPE_PING SCOPE_NO_BLEED direct"))
                        )
                    )
                )
            )
        )
        assertTrue(rawNoBleed is Map<*, *>)

        val cleanRes = cleanAi.generativeModel("gemini-2.5-flash")
            .generateContent("SCRIPT_SCOPE_PING SCOPE_NO_BLEED model")
        assertEquals("Instance scope ping ok.", cleanRes.text)
    }

    @Test
    fun resetAndAppDeleteTearDownOwnedBridgesAndInvalidateStaleHandlesAndStreams(): Unit = runBlocking {
        val appA = initApp("live-ai-reset-a", "1:424242424242:android:aireseta")
        val appB = initApp("live-ai-reset-b", "1:424242424242:android:airesetb")

        val aiA = Firebase.ai(appA)
        val aiB = Firebase.ai(appB, GenerativeBackend.agentPlatform())
        val modelA = aiA.generativeModel("gemini-2.5-flash")
        val modelB = aiB.generativeModel("gemini-2.5-pro")

        assertEquals("Instance scope ping ok.", modelA.generateContent("SCRIPT_SCOPE_PING: pre-reset a").text)
        assertEquals("Instance scope ping ok.", modelB.generateContent("SCRIPT_SCOPE_PING: pre-reset b").text)

        val ownedBridgeA = aiA.bridgeClient
        val ownedBridgeB = aiB.bridgeClient
        assertNotSame(ownedBridgeA, ownedBridgeB)
        assertFalse(ownedBridgeA.isDisposed)
        assertFalse(ownedBridgeB.isDisposed)

        // Start a held stream on aiA and synchronize with the host before resetting.
        val heldStreamResult = async(Dispatchers.IO) {
            runCatching {
                aiA.generativeModel(
                    modelName = "gemini-2.5-flash",
                    requestOptions = RequestOptions(timeoutInMillis = 20_000L)
                ).generateContentStream("SCRIPT_RESET_HOLD_STREAM").toList()
            }
        }
        val barrier = modelB.generateContent("SCRIPT_RESET_HOLD_AWAIT")
        assertEquals("Reset hold observed.", barrier.text)

        FirebaseAI.reset()

        assertTrue(ownedBridgeA.isDisposed)
        assertTrue(ownedBridgeB.isDisposed)

        val streamFailure = heldStreamResult.await().exceptionOrNull()
        assertTrue(streamFailure is InvalidStateException, "Expected InvalidStateException, got $streamFailure")
        assertTrue(streamFailure!!.message!!.contains("reset"))

        val staleCreate = assertThrows<InvalidStateException> { aiA.generativeModel("gemini-2.5-flash") }
        assertTrue(staleCreate.message!!.contains("reset"))
        assertThrows<InvalidStateException> {
            runBlocking { modelA.generateContent("SCRIPT_SHOULD_NOT_REACH_HOST: stale unary") }
        }
        assertThrows<InvalidStateException> {
            runBlocking { modelB.countTokens("SCRIPT_SHOULD_NOT_REACH_HOST: stale count") }
        }
        assertThrows<InvalidStateException> {
            runBlocking { modelA.generateContentStream("SCRIPT_SHOULD_NOT_REACH_HOST: stale stream").toList() }
        }

        // Re-acquiring after reset allocates fresh instances and reconnects.
        val freshA = Firebase.ai(appA)
        val freshB = Firebase.ai(appB, GenerativeBackend.agentPlatform())
        assertNotSame(aiA, freshA)
        assertNotSame(aiB, freshB)
        assertEquals(
            "Instance scope ping ok.",
            freshA.generativeModel("gemini-2.5-flash").generateContent("SCRIPT_SCOPE_PING: post-reset a").text
        )
        val freshModelB = freshB.generativeModel("gemini-2.5-pro")
        assertEquals("Instance scope ping ok.", freshModelB.generateContent("SCRIPT_SCOPE_PING: post-reset b").text)
        assertNotSame(ownedBridgeA, freshA.bridgeClient)

        // Deleting appB invalidates freshB/freshModelB while leaving appA operational.
        val freshBridgeB = freshB.bridgeClient
        appB.delete()
        assertTrue(freshBridgeB.isDisposed)
        assertThrows<IllegalStateException> { FirebaseAI.getInstance(appB) }
        val deletedErr = assertThrows<InvalidStateException> {
            runBlocking { freshModelB.generateContent("SCRIPT_SHOULD_NOT_REACH_HOST: deleted app") }
        }
        assertTrue(deletedErr.message!!.contains("deleted"))
        assertEquals(
            "Instance scope ping ok.",
            freshA.generativeModel("gemini-2.5-flash").generateContent("SCRIPT_SCOPE_PING: a after b delete").text
        )

        val recreatedB = initApp("live-ai-reset-b", "1:424242424242:android:airesetb2")
        val recreatedAiB = Firebase.ai(recreatedB, GenerativeBackend.agentPlatform())
        assertNotSame(freshB, recreatedAiB)
        assertEquals(
            "Instance scope ping ok.",
            recreatedAiB.generativeModel("gemini-2.5-pro").generateContent("SCRIPT_SCOPE_PING: recreated b").text
        )

        // Terminating an explicit bridge invalidates both unary and streaming on that instance.
        val explicitApp = initApp("live-ai-reset-explicit", "1:424242424242:android:airesetexp")
        val explicitBridge = newBridge()
        val explicitModel = FirebaseAI.getInstance(explicitApp, explicitBridge).generativeModel("gemini-2.5-flash")
        assertEquals("Instance scope ping ok.", explicitModel.generateContent("SCRIPT_SCOPE_PING: explicit").text)
        explicitBridge.terminate()
        assertThrows<InvalidStateException> {
            runBlocking { explicitModel.generateContent("SCRIPT_SHOULD_NOT_REACH_HOST: terminated unary") }
        }
        assertThrows<InvalidStateException> {
            runBlocking {
                explicitModel.generateContentStream("SCRIPT_SHOULD_NOT_REACH_HOST: terminated stream").toList()
            }
        }
    }
}
