package dev.pyric.e2e

import com.google.android.gms.tasks.Tasks
import com.google.firebase.Firebase
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.ai.FirebaseAI
import com.google.firebase.ai.ai
import com.google.firebase.ai.type.APINotConfiguredException
import com.google.firebase.ai.type.GenerativeBackend
import com.google.firebase.ai.type.InvalidAPIKeyException
import com.google.firebase.ai.type.RequestOptions
import com.google.firebase.ai.type.RequestTimeoutException
import com.google.firebase.ai.type.ServerException
import com.google.firebase.ai.type.ServiceDisabledException
import com.google.firebase.ai.type.UnsupportedUserLocationException
import com.google.firebase.appcheck.AppCheckProvider
import com.google.firebase.appcheck.AppCheckProviderFactory
import com.google.firebase.appcheck.AppCheckToken
import com.google.firebase.appcheck.FirebaseAppCheck
import com.google.firebase.appcheck.playintegrity.PlayIntegrityAppCheckProviderFactory
import dev.pyric.bridge.PyricBridgeClient
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Assumptions
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

private class ForgedStreamAppCheckToken(
    override val token: String,
    override val expireTimeMillis: Long
) : AppCheckToken()

class AiLiveHostErrorsAndTimeoutsConformanceTest {

    private lateinit var liveBridgeUrl: String
    private val bridges = mutableListOf<PyricBridgeClient>()

    @BeforeEach
    fun setUp() {
        val envUrl = System.getenv("PYRIC_LIVE_AI_BRIDGE_URL")
        Assumptions.assumeTrue(
            !envUrl.isNullOrBlank(),
            "Skipping AiLiveHostErrorsAndTimeoutsConformanceTest: PYRIC_LIVE_AI_BRIDGE_URL is unset"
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
    fun enforcesRequestOptionsTimeoutInMillisAndWireDeadlinesOverLiveHost(): Unit = runBlocking {
        assertThrows<IllegalArgumentException> { RequestOptions(timeoutInMillis = 0L) }
        assertThrows<IllegalArgumentException> { RequestOptions(timeoutInMillis = -5L) }

        val app = initApp("live-ai-timeouts", "1:424242424242:android:aitimeoutsapp")
        val bridge = newBridge()
        bridge.connect()

        val ai = FirebaseAI.getInstance(app, bridge)
        val tightModel = ai.generativeModel(
            modelName = "gemini-2.5-flash",
            requestOptions = RequestOptions(timeoutInMillis = 120L)
        )

        assertThrows<RequestTimeoutException> {
            runBlocking { tightModel.generateContent("SCRIPT_TIMEOUT_HOLD_UNARY: slow unary") }
        }

        assertThrows<RequestTimeoutException> {
            runBlocking { tightModel.countTokens("SCRIPT_TIMEOUT_HOLD_COUNT: slow count") }
        }

        assertThrows<RequestTimeoutException> {
            runBlocking {
                tightModel.generateContentStream("SCRIPT_TIMEOUT_HOLD_STREAM: slow stream").toList()
            }
        }

        val standardModel = ai.generativeModel(
            modelName = "gemini-2.5-flash",
            requestOptions = RequestOptions(timeoutInMillis = 5_000L)
        )

        assertThrows<RequestTimeoutException> {
            runBlocking { standardModel.generateContent("SCRIPT_ERR_DEADLINE_UNARY: wire 504") }
        }

        assertThrows<RequestTimeoutException> {
            runBlocking {
                standardModel.generateContentStream("SCRIPT_ERR_DEADLINE_STREAM: wire 504").toList()
            }
        }

        val recovered = standardModel.generateContent("SCRIPT_TIMEOUT_RECOVERY: fast follow-up")
        assertEquals("Recovered after deadline timeout!", recovered.text)
    }

    @Test
    fun mapsLocationUnconfiguredApiAndDisabledServiceWireErrorsAcrossUnaryAndStream(): Unit = runBlocking {
        val app = initApp("live-ai-specialized-errors", "1:424242424242:android:aispecerrors")
        val bridge = newBridge()
        val model = FirebaseAI.getInstance(app, bridge).generativeModel("gemini-2.5-flash")

        val locationMsgErr = assertThrows<UnsupportedUserLocationException> {
            runBlocking { model.generateContent("SCRIPT_ERR_LOCATION_MSG: blocked region") }
        }
        assertEquals("User location is not supported for the API use.", locationMsgErr.message)

        assertThrows<UnsupportedUserLocationException> {
            runBlocking { model.generateContent("SCRIPT_ERR_LOCATION_DETAIL: error info region") }
        }

        assertThrows<UnsupportedUserLocationException> {
            runBlocking {
                model.generateContentStream("SCRIPT_STREAM_ERR_LOCATION_DETAIL: stream region").toList()
            }
        }

        val unconfiguredUnary = assertThrows<APINotConfiguredException> {
            runBlocking { model.generateContent("SCRIPT_ERR_API_NOT_CONFIGURED: missing config") }
        }
        assertTrue(unconfiguredUnary.message!!.contains("genai config not found"))

        val unconfiguredStream = assertThrows<APINotConfiguredException> {
            runBlocking {
                model.generateContentStream("SCRIPT_STREAM_ERR_API_NOT_CONFIGURED: stream config").toList()
            }
        }
        assertTrue(unconfiguredStream.message!!.contains("genai config not found"))

        assertThrows<ServiceDisabledException> {
            runBlocking { model.generateContent("SCRIPT_ERR_SERVICE_DISABLED_DETAIL: disabled detail") }
        }

        val disabledFallback = assertThrows<ServiceDisabledException> {
            runBlocking { model.generateContent("SCRIPT_ERR_SERVICE_DISABLED_MSG: disabled message") }
        }
        assertTrue(disabledFallback.message!!.contains("has not been used in project"))

        assertThrows<ServiceDisabledException> {
            runBlocking {
                model.generateContentStream("SCRIPT_STREAM_ERR_SERVICE_DISABLED_DETAIL: stream disabled").toList()
            }
        }

        assertThrows<InvalidAPIKeyException> {
            runBlocking { model.generateContent("SCRIPT_ERR_APIKEY_DETAIL: detail invalid key") }
        }
    }

    @Test
    fun enforcesLimitedUseAndForgedAppCheckTokensOnStreamingFramesOverLiveHost(): Unit = runBlocking {
        val limitedApp = initApp(
            "live-ai-stream-appcheck-limited",
            "1:424242424242:android:ailimitedcheck"
        )
        val bridge = newBridge()
        FirebaseAppCheck.getInstance(limitedApp, bridge)
            .installAppCheckProviderFactory(PlayIntegrityAppCheckProviderFactory.getInstance())

        val limitedModel = Firebase.ai(
            app = limitedApp,
            backend = GenerativeBackend.googleAI(),
            useLimitedUseAppCheckTokens = true
        ).generativeModel("gemini-2.5-flash")

        val stream1 = limitedModel.generateContentStream("SCRIPT_APPCHECK_STREAM_LIM_1: first stream")
            .toList()
            .joinToString("") { it.text.orEmpty() }
        val stream2 = limitedModel.generateContentStream("SCRIPT_APPCHECK_STREAM_LIM_2: second stream")
            .toList()
            .joinToString("") { it.text.orEmpty() }
        assertEquals("Limited stream 1!", stream1)
        assertEquals("Limited stream 2!", stream2)

        val forgedApp = initApp(
            "live-ai-stream-appcheck-forged",
            "1:424242424242:android:aistreamforged"
        )
        FirebaseAppCheck.getInstance(forgedApp, bridge)
            .installAppCheckProviderFactory(
                AppCheckProviderFactory {
                    AppCheckProvider {
                        Tasks.forResult(
                            ForgedStreamAppCheckToken(
                                token = "forged.unsigned.jwt",
                                expireTimeMillis = System.currentTimeMillis() + 300_000L
                            )
                        )
                    }
                }
            )

        val forgedModel = Firebase.ai(forgedApp).generativeModel("gemini-2.5-flash")
        val refused = assertThrows<ServerException> {
            runBlocking {
                forgedModel.generateContentStream("should be refused before stream engine").toList()
            }
        }
        assertTrue(refused.message!!.contains("Firebase App Check token is invalid."))
    }
}
