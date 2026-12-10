package dev.pyric.e2e

import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.ai.FirebaseAI
import com.google.firebase.ai.type.BlockReason
import com.google.firebase.ai.type.ContentModality
import com.google.firebase.ai.type.FinishReason
import com.google.firebase.ai.type.FunctionCallPart
import com.google.firebase.ai.type.FunctionCallingConfig
import com.google.firebase.ai.type.FunctionDeclaration
import com.google.firebase.ai.type.FunctionResponsePart
import com.google.firebase.ai.type.GenerativeBackend
import com.google.firebase.ai.type.HarmCategory
import com.google.firebase.ai.type.HarmProbability
import com.google.firebase.ai.type.HarmSeverity
import com.google.firebase.ai.type.PromptBlockedException
import com.google.firebase.ai.type.ResponseStoppedException
import com.google.firebase.ai.type.Schema
import com.google.firebase.ai.type.ServerException
import com.google.firebase.ai.type.StringFormat
import com.google.firebase.ai.type.TextPart
import com.google.firebase.ai.type.Tool
import com.google.firebase.ai.type.ToolConfig
import com.google.firebase.ai.type.content
import com.google.firebase.ai.type.generationConfig
import com.google.firebase.appcheck.FirebaseAppCheck
import dev.pyric.bridge.PyricBridgeClient
import dev.pyric.codecs.JsonCodec
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Assumptions
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import java.util.Calendar

class AiLiveHostStructuredOutputAndWireConformanceTest {

    private lateinit var liveBridgeUrl: String
    private val bridges = mutableListOf<PyricBridgeClient>()

    @BeforeEach
    fun setUp() {
        val envUrl = System.getenv("PYRIC_LIVE_AI_BRIDGE_URL")
        Assumptions.assumeTrue(
            !envUrl.isNullOrBlank(),
            "Skipping AiLiveHostStructuredOutputAndWireConformanceTest: PYRIC_LIVE_AI_BRIDGE_URL is unset"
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
    fun forwardCompatibleWireDecodingAndJavaAbiRoundTripOverLiveHost(): Unit = runBlocking {
        val app = initApp("live-ai-forward-compat", "1:424242424242:android:aiforwardcompat")
        val bridge = newBridge()

        // Model and prompt built from javac-compiled Java code using @JvmStatic/@JvmOverloads/@JvmField ABI.
        val javaModel = FirebaseAiJavaAbiSmokeHelper.buildForwardCompatModelFromJava(app, bridge)
        val javaPrompt = FirebaseAiJavaAbiSmokeHelper.buildPromptContentFromJava(
            "SCRIPT_WIRE_FORWARD_COMPAT: decode future parts and metadata"
        )
        val response = javaModel.generateContent(javaPrompt)

        // Verify decoded response directly from Java bytecode and from Kotlin assertions.
        FirebaseAiJavaAbiSmokeHelper.assertForwardCompatResponseFromJava(response)
        assertNull(response.thoughtSummary)
        assertEquals(2, response.candidates.size)
        assertEquals(1, response.candidates[1].index)
        assertEquals("Second candidate", response.candidates[1].content.parts.single().let { (it as TextPart).text })

        val ratings = response.candidates[0].safetyRatings
        assertEquals(2, ratings.size)
        assertEquals(HarmCategory.UNKNOWN, ratings[0].category)
        assertEquals(HarmProbability.UNKNOWN, ratings[0].probability)
        assertEquals(HarmSeverity.UNKNOWN, ratings[0].severity)
        assertEquals(HarmCategory.HARASSMENT, ratings[1].category)
        assertEquals(HarmProbability.LOW, ratings[1].probability)
        assertEquals(HarmSeverity.HIGH, ratings[1].severity)
        assertEquals(0.72f, ratings[1].probabilityScore, 0.001f)
        assertEquals(0.85f, ratings[1].severityScore!!, 0.001f)
        assertEquals(false, ratings[1].blocked)

        val citations = response.candidates[0].citationMetadata!!.citations
        assertEquals("Reference Item", citations[0].title)
        assertEquals("Apache-2.0", citations[0].license)
        assertEquals("https://example.org/items/1", citations[0].uri)
        assertEquals(0, citations[0].startIndex)
        assertEquals(12, citations[0].endIndex)
        assertEquals("https://example.org/items/2", citations[1].uri)

        val usage = response.usageMetadata!!
        assertEquals(20, usage.promptTokenCount)
        assertEquals(10, usage.candidatesTokenCount)
        assertEquals(45, usage.totalTokenCount)
        assertEquals(5, usage.cachedContentTokenCount)
        assertEquals(6, usage.thoughtsTokenCount)
        assertEquals(4, usage.toolUsePromptTokenCount)
        assertEquals(ContentModality.UNSPECIFIED, usage.promptTokensDetails.single().modality)
        assertEquals(ContentModality.AUDIO, usage.candidatesTokensDetails.single().modality)
        assertEquals(ContentModality.DOCUMENT, usage.cacheTokensDetails.single().modality)
        assertEquals(ContentModality.VIDEO, usage.toolUsePromptTokensDetails.single().modality)

        // Vertex AI wire key ("citations") decodes CitationMetadata publication dates identically.
        val vertexModel = FirebaseAI.getInstance(
            app = app,
            bridgeClient = bridge,
            backend = GenerativeBackend.vertexAI("us-central1")
        ).generativeModel("gemini-2.5-pro")
        val vertexReply = vertexModel.generateContent("SCRIPT_WIRE_VERTEX_CITATIONS: decode vertex citations")
        assertEquals("Vertex citation reply.", vertexReply.text)
        val vertexCitation = vertexReply.candidates.single().citationMetadata!!.citations.single()
        assertEquals("Vertex Doc", vertexCitation.title)
        assertEquals(2026, vertexCitation.publicationDate!!.get(Calendar.YEAR))
        assertEquals(Calendar.MARCH, vertexCitation.publicationDate!!.get(Calendar.MONTH))
        assertEquals(7, vertexCitation.publicationDate!!.get(Calendar.DAY_OF_MONTH))

        // Streaming chunks with unknown future part keys, citations, and unknown modalities decode cleanly.
        val streamChunks = javaModel.generateContentStream(
            "SCRIPT_WIRE_STREAM_FORWARD_COMPAT: stream forward compat"
        ).toList()
        assertEquals(1, streamChunks.size)
        val streamed = streamChunks.single()
        assertEquals("Streamed future-safe text.", streamed.text)
        assertEquals(
            ContentModality.UNSPECIFIED,
            streamed.usageMetadata!!.promptTokensDetails.single().modality
        )
        assertEquals(
            "https://example.org/items/stream",
            streamed.candidates.single().citationMetadata!!.citations.single().uri
        )

        // Unrecognized future finishReason and blockReason map to UNKNOWN and throw typed exceptions.
        val unknownFinish = assertThrows<ResponseStoppedException> {
            runBlocking { javaModel.generateContent("SCRIPT_WIRE_UNKNOWN_FINISH: future finish reason") }
        }
        assertEquals(FinishReason.UNKNOWN, unknownFinish.response.candidates.single().finishReason)

        val unknownBlock = assertThrows<PromptBlockedException> {
            runBlocking { javaModel.generateContent("SCRIPT_WIRE_UNKNOWN_BLOCK: future block reason") }
        }
        assertEquals(BlockReason.UNKNOWN, unknownBlock.response?.promptFeedback?.blockReason)
    }

    @Test
    fun structuredJsonSchemaDslEncodesAllTypesOptionalPropertiesOrderingAndAnyOfOverLiveHost(): Unit =
        runBlocking {
            val app = initApp("live-ai-rich-schema", "1:424242424242:android:airichschema")
            val bridge = newBridge()
            val ai = FirebaseAI.getInstance(app, bridge)

            val richSchema = Schema.obj(
                properties = linkedMapOf(
                    "label" to Schema.string(
                        description = "Item label",
                        nullable = false,
                        format = StringFormat.Custom("uuid"),
                        title = "ItemLabel"
                    ),
                    "count" to Schema.integer(description = "Item count", minimum = 0, maximum = 100),
                    "seq" to Schema.long(description = "Sequence", nullable = true, minimum = 0L, maximum = 1000L),
                    "ratio" to Schema.float(description = "Ratio", minimum = 0.0, maximum = 1.0),
                    "score" to Schema.double(description = "Score", minimum = -1.0, maximum = 1.0),
                    "active" to Schema.boolean(description = "Active flag"),
                    "state" to Schema.enumeration(listOf("ACTIVE", "ARCHIVED"), description = "Item state"),
                    "tags" to Schema.array(Schema.string("Tag"), minItems = 1, maxItems = 4),
                    "meta" to Schema.obj(
                        properties = linkedMapOf(
                            "owner" to Schema.string(),
                            "note" to Schema.string(nullable = true)
                        ),
                        optionalProperties = listOf("note")
                    ),
                    "selector" to Schema.anyOf(
                        listOf(
                            Schema.enumeration(listOf("PRIMARY", "SECONDARY")),
                            Schema.integer()
                        )
                    )
                ),
                optionalProperties = listOf("seq", "ratio"),
                description = "Rich structured item schema",
                propertyOrdering = listOf(
                    "state",
                    "selector",
                    "active",
                    "count",
                    "label",
                    "tags",
                    "meta",
                    "score",
                    "ratio",
                    "seq"
                )
            )

            val model = ai.generativeModel(
                modelName = "gemini-2.5-flash",
                generationConfig = generationConfig {
                    responseMimeType = "application/json"
                    responseSchema = richSchema
                }
            )

            // Unscripted unary call hits real AiBroker/ScriptedEngine schema synthesis.
            val unaryRaw = model.generateContent("UNSCRIPTED_RICH_SCHEMA_UNARY: synthesize item").text!!
            assertTrue(
                unaryRaw.indexOf("\"state\"") < unaryRaw.indexOf("\"selector\"") &&
                    unaryRaw.indexOf("\"selector\"") < unaryRaw.indexOf("\"active\"") &&
                    unaryRaw.indexOf("\"active\"") < unaryRaw.indexOf("\"count\"") &&
                    unaryRaw.indexOf("\"count\"") < unaryRaw.indexOf("\"label\""),
                "Expected synthesized JSON key order to honor propertyOrdering, got: $unaryRaw"
            )
            val unaryMap = JsonCodec.decodeMap(unaryRaw)
            assertEquals("ACTIVE", unaryMap["state"])
            assertEquals("PRIMARY", unaryMap["selector"])
            assertEquals(true, unaryMap["active"])
            assertEquals(1, (unaryMap["count"] as Number).toInt())
            assertEquals("pyric", unaryMap["label"])
            assertEquals(listOf("pyric"), unaryMap["tags"])
            @Suppress("UNCHECKED_CAST")
            val metaMap = unaryMap["meta"] as Map<String, Any?>
            assertEquals("pyric", metaMap["owner"])
            assertEquals("pyric", metaMap["note"])

            // Unscripted streaming call synthesizes the same ordered structured JSON.
            val streamRaw = model.generateContentStream("UNSCRIPTED_RICH_SCHEMA_STREAM: stream item")
                .toList()
                .joinToString("") { it.text.orEmpty() }
            assertEquals(unaryRaw, streamRaw)

            // Java-built Schema/GenerationConfig/Tool/ToolConfig model also synthesizes ordered JSON.
            val javaSchemaModel = FirebaseAiJavaAbiSmokeHelper.buildJavaStructuredSchemaModel(app, bridge)
            val javaJsonRaw = javaSchemaModel.generateContent("UNSCRIPTED_JAVA_SCHEMA: java item").text!!
            assertTrue(
                javaJsonRaw.indexOf("\"state\"") < javaJsonRaw.indexOf("\"count\"") &&
                    javaJsonRaw.indexOf("\"count\"") < javaJsonRaw.indexOf("\"id\""),
                "Expected Java Schema propertyOrdering on wire JSON, got: $javaJsonRaw"
            )
            val javaJson = JsonCodec.decodeMap(javaJsonRaw)
            assertEquals("OPEN", javaJson["state"])
            assertEquals("ONE", javaJson["unionValue"])
            assertEquals(1, (javaJson["count"] as Number).toInt())
        }

    @Test
    fun functionCallingLoopsAnyAllowedSubsetNoneStreamAndThoughtSignatureGuardOverLiveHost(): Unit =
        runBlocking {
            val app = initApp("live-ai-fn-loops", "1:424242424242:android:aifnloops")
            val bridge = newBridge()
            val ai = FirebaseAI.getInstance(app, bridge)

            val firstDecl = FunctionDeclaration(
                name = "listItems",
                description = "Lists items by status",
                parameters = mapOf("status" to Schema.enumeration(listOf("OPEN", "DONE")))
            )
            val secondDecl = FunctionDeclaration(
                name = "lookupItem",
                description = "Looks up a single item",
                parameters = linkedMapOf(
                    "itemId" to Schema.string("Item identifier"),
                    "includeMeta" to Schema.boolean("Include metadata")
                ),
                optionalParameters = listOf("includeMeta")
            )
            val tools = listOf(Tool.functionDeclarations(listOf(firstDecl, secondDecl)))

            // 1. Forced ANY with allowedFunctionNames selects the second declared function + mints thoughtSignature.
            val forcedSecondModel = ai.generativeModel(
                modelName = "gemini-2.5-flash",
                tools = tools,
                toolConfig = ToolConfig(FunctionCallingConfig.any(listOf("lookupItem")))
            )
            val promptTurn = content("user") { text("UNSCRIPTED_ANY_SECOND: find item 42") }
            val forcedReply = forcedSecondModel.generateContent(promptTurn)
            val forcedCall = forcedReply.functionCalls.single()
            assertEquals("lookupItem", forcedCall.name)
            assertEquals("pyric", forcedCall.args["itemId"])
            assertEquals(true, forcedCall.args["includeMeta"])
            assertNotNull(forcedCall.id)
            assertNotNull(forcedCall.thoughtSignature)

            // Replaying the signed model turn + FunctionResponsePart (with nested part) succeeds on AiBroker.
            val followUpModel = ai.generativeModel(
                modelName = "gemini-2.5-flash",
                tools = tools,
                toolConfig = ToolConfig(FunctionCallingConfig.auto())
            )
            val summaryReply = followUpModel.generateContent(
                promptTurn,
                forcedReply.candidates.single().content,
                content("user") {
                    part(
                        FunctionResponsePart(
                            name = forcedCall.name,
                            response = mapOf("itemId" to "item-42", "status" to "OPEN"),
                            id = forcedCall.id,
                            parts = listOf(TextPart("item-42 detail"))
                        )
                    )
                },
                content("user") { text("SCRIPT_FN_LOOP_SUMMARY: summarize lookupItem") }
            )
            assertEquals("Item item-42 is OPEN.", summaryReply.text)

            // 2. Stripping broker-minted thoughtSignature from model FunctionCallPart is rejected by live AiBroker.
            val unsignedModelTurn = content("model") {
                part(FunctionCallPart(name = forcedCall.name, args = forcedCall.args, id = forcedCall.id))
            }
            val missingSigErr = assertThrows<ServerException> {
                runBlocking {
                    followUpModel.generateContent(
                        promptTurn,
                        unsignedModelTurn,
                        content("user") {
                            part(
                                FunctionResponsePart(
                                    name = forcedCall.name,
                                    response = mapOf("itemId" to "item-42"),
                                    id = forcedCall.id
                                )
                            )
                        }
                    )
                }
            }
            assertTrue(
                missingSigErr.message!!.contains("missing a thought_signature"),
                "Expected missing thought_signature rejection, got: ${missingSigErr.message}"
            )

            // 3. Forced ANY without allowedFunctionNames picks first declaration on both unary and stream.
            val forcedDefaultAny = ai.generativeModel(
                modelName = "gemini-2.5-flash",
                tools = tools,
                toolConfig = ToolConfig(FunctionCallingConfig.any())
            )
            val unaryAnyCall = forcedDefaultAny.generateContent("UNSCRIPTED_ANY_FIRST_UNARY").functionCalls.single()
            assertEquals("listItems", unaryAnyCall.name)
            assertEquals("OPEN", unaryAnyCall.args["status"])
            assertNotNull(unaryAnyCall.thoughtSignature)

            val streamedAnyCall = forcedDefaultAny.generateContentStream("UNSCRIPTED_ANY_FIRST_STREAM")
                .toList()
                .flatMap { it.functionCalls }
                .single()
            assertEquals("listItems", streamedAnyCall.name)
            assertEquals("OPEN", streamedAnyCall.args["status"])
            assertNotNull(streamedAnyCall.thoughtSignature)

            // 4. FunctionCallingConfig.none() suppresses synthesized function calls and returns plain text.
            val noneModel = ai.generativeModel(
                modelName = "gemini-2.5-flash",
                tools = tools,
                toolConfig = ToolConfig(FunctionCallingConfig.none())
            )
            val noneReply = noneModel.generateContent("UNSCRIPTED_NONE_MODE: plain answer")
            assertTrue(noneReply.functionCalls.isEmpty())
            assertTrue(noneReply.text!!.isNotEmpty())
        }
}
