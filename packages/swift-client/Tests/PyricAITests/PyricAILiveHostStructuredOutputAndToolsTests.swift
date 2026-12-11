import Foundation
import Testing
import PyricAI
import PyricAppCheck
import PyricFirestore

private struct StructuredAddressReport: Codable, Equatable, Sendable {
    let city: String
    let code: Int
}

private struct StructuredItemReport: Codable, Equatable, Sendable {
    let title: String
    let status: String
    let zip: Int?
    let score: Float
    let precise: Double
    let active: Bool
    let tags: [String]
    let address: StructuredAddressReport
    let flexibleId: Int
}

@Suite("PyricAI Live-Host Structured Output & Tools Suite", .serialized)
struct PyricAILiveHostStructuredOutputAndToolsTests {
    private static let projectId = "demo-swift-ai"
    private static let iosAppId = "1:424242424242:ios:swiftaiclient"

    private static func resolveEndpoint() throws -> (host: String, port: Int)? {
        guard let rawUrl = ProcessInfo.processInfo.environment["PYRIC_LIVE_AI_BRIDGE_URL"],
              !rawUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return nil
        }
        let parsed = try #require(URL(string: rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)))
        let host = try #require(parsed.host)
        let port = try #require(parsed.port)
        return (host, port)
    }

    private static func configureAuthedApp(
        prefix: String,
        endpoint: (host: String, port: Int),
        previousFactory: (any AppCheckProviderFactory)?
    ) async throws -> FirebaseApp {
        let options = FirebaseOptions(
            projectID: Self.projectId,
            apiKey: "sandbox-ai-key",
            googleAppID: Self.iosAppId
        )
        AppCheck.setAppCheckProviderFactory(AppCheckDebugProviderFactory())
        let appName = "\(prefix)-\(UUID().uuidString)"
        FirebaseApp.configure(name: appName, options: options)
        let app = try #require(FirebaseApp.app(name: appName))
        app.useEmulator(withHost: endpoint.host, port: endpoint.port)
        let appCheck = try #require(AppCheck.appCheck(app: app))
        AppCheck.setAppCheckProviderFactory(previousFactory)
        _ = try await appCheck.token(forcingRefresh: false)
        return app
    }

    @Test("Serializes googleSearch, codeExecution, RetrievalConfig, and ImageConfig over live host and decodes grounding/code/image parts")
    func builtInToolsRetrievalConfigAndImageConfigOverLiveHost() async throws {
        guard let endpoint = try Self.resolveEndpoint() else {
            return
        }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            let previousFactory = AppCheck.providerFactory
            FirebaseAI.reset()
            defer {
                AppCheck.setAppCheckProviderFactory(previousFactory)
                FirebaseAI.reset()
            }

            let app = try await Self.configureAuthedApp(
                prefix: "live-swift-ai-tools",
                endpoint: endpoint,
                previousFactory: previousFactory
            )
            let ai = FirebaseAI.firebaseAI(app: app, backend: .googleAI())
            let model = ai.generativeModel(
                modelName: "gemini-2.5-flash",
                generationConfig: GenerationConfig(
                    responseModalities: [.text, .image],
                    imageConfig: ImageConfig(aspectRatio: .landscape16x9, imageSize: .size1K)
                ),
                tools: [
                    Tool.googleSearch(),
                    Tool.codeExecution(),
                    Tool.googleMaps(enableWidget: true),
                    Tool.urlContext(),
                ],
                toolConfig: ToolConfig(
                    retrievalConfig: RetrievalConfig(
                        location: RetrievalLocation(latitude: 35.6762, longitude: 139.6503),
                        languageCode: "en-US"
                    )
                )
            )

            // 1. Unary generateContent carries built-in tools, RetrievalConfig, and ImageConfig and decodes all parts + attribution
            let unaryRes = try await model.generateContent("LIVE_BUILTIN_TOOLS_UNARY")
            #expect(unaryRes.text == "Grounded answer: 42")
            let firstCandidate = try #require(unaryRes.candidates.first)
            let execParts = firstCandidate.content.parts.compactMap { $0 as? ExecutableCodePart }
            let resultParts = firstCandidate.content.parts.compactMap { $0 as? CodeExecutionResultPart }
            #expect(execParts.count == 1)
            #expect(execParts[0].language == .python)
            #expect(execParts[0].code == "print(6 * 7)")
            #expect(resultParts.count == 1)
            #expect(resultParts[0].outcome == .ok)
            #expect(resultParts[0].output == "42\n")
            #expect(unaryRes.inlineDataParts.count == 1)
            #expect(unaryRes.inlineDataParts[0].mimeType == "image/png")

            let grounding = try #require(firstCandidate.groundingMetadata)
            #expect(grounding.webSearchQueries == ["pyric swift tools"])
            #expect(grounding.groundingChunks.count == 2)
            #expect(grounding.groundingChunks[0].web?.uri == "https://example.com/items/1")
            #expect(grounding.groundingChunks[0].web?.domain == "example.com")
            #expect(grounding.groundingChunks[1].maps?.placeID == "place-1")
            #expect(grounding.groundingSupports.first?.groundingChunkIndices == [0, 1])
            #expect(grounding.searchEntryPoint?.renderedContent == "<div>search-chip</div>")

            let urlMeta = try #require(firstCandidate.urlContextMetadata)
            #expect(urlMeta.urlMetadata.first?.retrievedURL?.absoluteString == "https://example.com/items/1")
            #expect(urlMeta.urlMetadata.first?.retrievalStatus == .success)

            // 2. Streaming generateContentStream forwards the same tools/config and decodes executableCode + groundingMetadata
            var streamText = ""
            var sawExecCode = false
            var sawGrounding = false
            for try await chunk in try model.generateContentStream("LIVE_BUILTIN_TOOLS_STREAM") {
                if let piece = chunk.text {
                    streamText += piece
                }
                if let candidate = chunk.candidates.first {
                    if candidate.content.parts.contains(where: { $0 is ExecutableCodePart }) {
                        sawExecCode = true
                    }
                    if candidate.groundingMetadata?.webSearchQueries == ["pyric stream tools"] {
                        sawGrounding = true
                    }
                }
            }
            #expect(streamText == "Streamed grounded answer: 4")
            #expect(sawExecCode == true)
            #expect(sawGrounding == true)

            await ai.disconnect()
            await app.delete()
        }
    }

    @Test("Encodes full Schema DSL and decodes live-host synthesized application/json into Codable and JSONObject")
    func structuredJsonAndFullSchemaDslOverLiveHost() async throws {
        guard let endpoint = try Self.resolveEndpoint() else {
            return
        }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            let previousFactory = AppCheck.providerFactory
            FirebaseAI.reset()
            defer {
                AppCheck.setAppCheckProviderFactory(previousFactory)
                FirebaseAI.reset()
            }

            let app = try await Self.configureAuthedApp(
                prefix: "live-swift-ai-schema",
                endpoint: endpoint,
                previousFactory: previousFactory
            )
            let ai = FirebaseAI.firebaseAI(app: app, backend: .googleAI())

            let addressSchema = Schema.object(
                properties: [
                    "city": .string(description: "City name"),
                    "code": .integer(format: .int32, minimum: 100, maximum: 999),
                ],
                propertyOrdering: ["code", "city"]
            )
            let itemSchema = Schema.object(
                properties: [
                    "title": .string(title: "Title"),
                    "status": .enumeration(values: ["ready", "pending"]),
                    "zip": .integer(nullable: true, format: .int32, minimum: 10000, maximum: 99999),
                    "score": .float(minimum: 0.25, maximum: 0.75),
                    "precise": .double(minimum: -10.5, maximum: -2.5),
                    "active": .boolean(),
                    "tags": .array(items: .string(), minItems: 2, maxItems: 5),
                    "address": addressSchema,
                    "flexibleId": .anyOf(schemas: [
                        .integer(format: .int64, minimum: 42, maximum: 99),
                        .string(),
                    ]),
                ],
                optionalProperties: ["zip"],
                propertyOrdering: ["status", "title", "zip", "score", "precise", "active", "tags", "address", "flexibleId"]
            )

            // Verify toJSONSchema() representation alongside OpenAPI wire encoding
            let jsonSchema = itemSchema.toJSONSchema()
            #expect(jsonSchema["type"] == .string("object"))
            #expect(jsonSchema["additionalProperties"] == .bool(false))
            #expect(jsonSchema["properties"]?["zip"]?["type"] == .array([.string("integer"), .string("null")]))
            #expect(jsonSchema["properties"]?["flexibleId"]?["anyOf"]?.arrayValue?.count == 2)

            let model = ai.generativeModel(
                modelName: "gemini-2.5-flash",
                generationConfig: GenerationConfig(
                    responseMIMEType: "application/json",
                    responseSchema: itemSchema
                )
            )

            // 1. Unary structured JSON decoded into Codable struct and JSONObject
            let unaryRes = try await model.generateContent("UNSCRIPTED_FULL_SCHEMA_SYNTHESIS")
            let rawText = try #require(unaryRes.text)
            let rawData = Data(rawText.utf8)

            let decodedStruct = try JSONDecoder().decode(StructuredItemReport.self, from: rawData)
            #expect(decodedStruct.title == "pyric")
            #expect(decodedStruct.status == "ready")
            #expect(decodedStruct.zip == 10000)
            #expect(decodedStruct.score == 0.75)
            #expect(decodedStruct.precise == -2.5)
            #expect(decodedStruct.active == true)
            #expect(decodedStruct.tags == ["pyric", "pyric"])
            #expect(decodedStruct.address == StructuredAddressReport(city: "pyric", code: 100))
            #expect(decodedStruct.flexibleId == 42)

            let decodedObj = try JSONDecoder().decode(JSONObject.self, from: rawData)
            #expect(decodedObj["status"] == .string("ready"))
            #expect(decodedObj["flexibleId"] == .number(42))

            // 2. Streaming structured JSON decodes cleanly into Codable
            var streamedPayload = ""
            for try await chunk in try model.generateContentStream("UNSCRIPTED_STREAM_SCHEMA_SYNTHESIS") {
                if let piece = chunk.text {
                    streamedPayload += piece
                }
            }
            let streamedStruct = try JSONDecoder().decode(
                StructuredItemReport.self,
                from: Data(streamedPayload.utf8)
            )
            #expect(streamedStruct == decodedStruct)

            await ai.disconnect()
            await app.delete()
        }
    }

    @Test("Executes FunctionCallingConfig modes, parallel and streaming multi-turn tool loops, and unsigned-replay rejection over live host")
    func functionCallingAndToolConfigOverLiveHost() async throws {
        guard let endpoint = try Self.resolveEndpoint() else {
            return
        }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            let previousFactory = AppCheck.providerFactory
            FirebaseAI.reset()
            defer {
                AppCheck.setAppCheckProviderFactory(previousFactory)
                FirebaseAI.reset()
            }

            let app = try await Self.configureAuthedApp(
                prefix: "live-swift-ai-fncall",
                endpoint: endpoint,
                previousFactory: previousFactory
            )
            let ai = FirebaseAI.firebaseAI(app: app, backend: .googleAI())

            let stockDecl = FunctionDeclaration(
                name: "checkStock",
                description: "Checks available inventory for an item",
                parameters: ["itemId": .string()]
            )
            let lookupDecl = FunctionDeclaration(
                name: "lookupItem",
                description: "Fetches metadata for an item",
                parameters: [
                    "itemId": .string(),
                    "includeArchived": .boolean(),
                ],
                optionalParameters: ["includeArchived"]
            )
            let tools = [Tool.functionDeclarations([stockDecl, lookupDecl])]

            // 1. FunctionCallingConfig.any(allowedFunctionNames:) forces lookupItem with minted functionId & thoughtSignature
            let forcedModel = ai.generativeModel(
                modelName: "gemini-2.5-flash",
                tools: tools,
                toolConfig: ToolConfig(functionCallingConfig: .any(allowedFunctionNames: ["lookupItem"]))
            )
            let forcedRes = try await forcedModel.generateContent("UNSCRIPTED_FORCED_ANY_SWIFT")
            #expect(forcedRes.functionCalls.count == 1)
            let forcedCall = forcedRes.functionCalls[0]
            #expect(forcedCall.name == "lookupItem")
            #expect(forcedCall.args["itemId"] == .string("pyric"))
            #expect(forcedCall.args["includeArchived"] == .bool(true))
            #expect(forcedCall.functionId?.isEmpty == false)
            #expect(forcedCall.thoughtSignature?.isEmpty == false)

            // 2. FunctionCallingConfig.none() suppresses forced function calls
            let noneModel = ai.generativeModel(
                modelName: "gemini-2.5-flash",
                tools: tools,
                toolConfig: ToolConfig(functionCallingConfig: .none())
            )
            let noneRes = try await noneModel.generateContent("UNSCRIPTED_NONE_MODE_SWIFT")
            #expect(noneRes.functionCalls.isEmpty)
            #expect(noneRes.text?.isEmpty == false)

            // 3. Multi-turn parallel function calls in Chat with FunctionResponsePart replay
            let autoModel = ai.generativeModel(
                modelName: "gemini-2.5-flash",
                tools: tools,
                toolConfig: ToolConfig(functionCallingConfig: .auto())
            )
            let parallelChat = autoModel.startChat()
            let parallelTurn1 = try await parallelChat.sendMessage("LIVE_PARALLEL_FNCALL_PROMPT")
            #expect(parallelTurn1.functionCalls.count == 2)
            let firstCall = parallelTurn1.functionCalls[0]
            let secondCall = parallelTurn1.functionCalls[1]
            #expect(firstCall.name == "lookupItem")
            #expect(firstCall.functionId == "call-item-1")
            #expect(firstCall.thoughtSignature == "sig-parallel-item-1")
            #expect(secondCall.name == "checkStock")
            #expect(secondCall.functionId == "call-stock-2")
            #expect(secondCall.thoughtSignature == "sig-parallel-stock-2")
            #expect(parallelChat.history.count == 2)

            let parallelTurn2 = try await parallelChat.sendMessage(
                FunctionResponsePart(
                    name: firstCall.name,
                    response: ["status": .string("ready")],
                    functionId: firstCall.functionId
                ),
                FunctionResponsePart(
                    name: secondCall.name,
                    response: ["units": .number(7)],
                    functionId: secondCall.functionId
                )
            )
            #expect(parallelTurn2.text == "Item item-1 is ready with 7 units.")
            #expect(parallelChat.history.count == 4)

            // 4. Streaming multi-turn function call preserves functionId + thoughtSignature across stream aggregation
            let streamChat = autoModel.startChat()
            var streamedCalls: [FunctionCallPart] = []
            for try await chunk in try streamChat.sendMessageStream("LIVE_STREAM_FNCALL_PROMPT") {
                streamedCalls.append(contentsOf: chunk.functionCalls)
            }
            #expect(streamedCalls.count == 1)
            let streamedCall = streamedCalls[0]
            #expect(streamedCall.name == "lookupItem")
            #expect(streamedCall.functionId?.isEmpty == false)
            #expect(streamedCall.thoughtSignature?.isEmpty == false)
            #expect(streamChat.history.count == 2)

            var streamFinalText = ""
            for try await chunk in try streamChat.sendMessageStream(
                FunctionResponsePart(
                    name: streamedCall.name,
                    response: ["status": .string("resolved")],
                    functionId: streamedCall.functionId
                )
            ) {
                if let piece = chunk.text {
                    streamFinalText += piece
                }
            }
            #expect(streamFinalText == "Streamed item-stream-1 resolved.")
            #expect(streamChat.history.count == 4)

            // 5. Replaying a model functionCall turn without thoughtSignature is rejected by live AiBroker (400 INVALID_ARGUMENT)
            let unsignedHistory: [ModelContent] = [
                ModelContent(role: "user", parts: "Lookup without signature"),
                ModelContent(
                    role: "model",
                    parts: FunctionCallPart(name: "lookupItem", args: ["itemId": .string("item-1")])
                ),
                ModelContent(
                    role: "user",
                    parts: FunctionResponsePart(name: "lookupItem", response: ["ok": .bool(true)])
                ),
            ]
            do {
                _ = try await autoModel.generateContent(unsignedHistory)
                Issue.record("Expected 400 INVALID_ARGUMENT for functionCall missing thoughtSignature")
            } catch let GenerateContentError.internalError(underlying) {
                let backendErr = try #require(underlying as? BackendError)
                #expect(backendErr.httpResponseCode == 400)
                #expect(backendErr.status == .invalidArgument)
            }

            await ai.disconnect()
            await app.delete()
        }
    }
}
