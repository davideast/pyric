import Foundation
import Testing
import PyricAI
import PyricFirestore

@Suite("PyricAI Instance Scoping & Backends Unit Suite", .serialized)
struct PyricAIInstanceAndBackendsUnitTests {

    private static func makeTextChunk(_ text: String) -> JSONObject {
        [
            "candidates": .array([
                .object([
                    "content": .object([
                        "role": .string("model"),
                        "parts": .array([.object(["text": .string(text)])]),
                    ]),
                    "finishReason": .string("STOP"),
                ]),
            ]),
        ]
    }

    private static func makeCountReply(_ total: Int) -> JSONObject {
        [
            "totalTokens": .number(Double(total)),
            "promptTokensDetails": .array([
                .object(["modality": .string("TEXT"), "tokenCount": .number(Double(total))]),
            ]),
        ]
    }

    @Test("Backend.agentPlatform defaults to global, trims location, and normalizes bare/prefixed/custom models")
    func agentPlatformDefaultsAndModelNormalization() async throws {
        let defaultAgent = Backend.agentPlatform()
        #expect(defaultAgent.kind == .vertexAI)
        #expect(defaultAgent.location == "global")
        #expect(defaultAgent == Backend.agentPlatform(location: "global"))
        #expect(defaultAgent == Backend.vertexAI(location: "global"))

        let trimmedAgent = Backend.agentPlatform(location: "  europe-west4  ")
        #expect(trimmedAgent.kind == .vertexAI)
        #expect(trimmedAgent.location == "europe-west4")
        #expect(trimmedAgent != defaultAgent)

        let app = FirebaseApp(
            name: "agent-platform-norm-\(UUID().uuidString)",
            options: FirebaseOptions(projectID: "demo-ap", apiKey: "k", googleAppID: "1:1:ios:ap")
        )
        let channel = MockAiBridgeChannel()
        let ai = FirebaseAI.firebaseAI(app: app, backend: defaultAgent, transport: channel)

        _ = try await ai.generativeModel(modelName: "gemini-2.5-flash").generateContent("bare")
        _ = try await ai.generativeModel(modelName: "models/gemini-2.5-flash").generateContent("models-prefixed")
        _ = try await ai.generativeModel(modelName: "publishers/google/models/gemini-2.5-flash").generateContent("full-prefixed")
        _ = try await ai.generativeModel(modelName: "publishers/custom/models/custom-model").generateContent("custom-pub")
        _ = try await ai.generativeModel(modelName: "  gemini-2.5-pro  ").generateContent("trimmed")

        let ops = channel.recordedOps()
        #expect(ops.count == 5)
        #expect(ops[0]["model"]?.stringValue == "publishers/google/models/gemini-2.5-flash")
        #expect(ops[1]["model"]?.stringValue == "publishers/google/models/gemini-2.5-flash")
        #expect(ops[2]["model"]?.stringValue == "publishers/google/models/gemini-2.5-flash")
        #expect(ops[3]["model"]?.stringValue == "publishers/custom/models/custom-model")
        #expect(ops[4]["model"]?.stringValue == "publishers/google/models/gemini-2.5-pro")

        await ai.disconnect()
        #expect(channel.didClose() == true)
    }

    @Test("PyricAIEngineConfig (.scripted, .openai, .gemini) serializes onto unary, countTokens, and stream frames")
    func engineConfigSerializationAcrossAllVariants() async throws {
        let app = FirebaseApp(
            name: "engine-cfg-unit-\(UUID().uuidString)",
            options: FirebaseOptions(projectID: "demo-eng", apiKey: "k", googleAppID: "1:1:ios:eng")
        )

        // 1. Default (nil engine) omits the "engine" field
        let plainChannel = MockAiBridgeChannel()
        let plainAI = FirebaseAI.firebaseAI(app: app, backend: .googleAI(), transport: plainChannel)
        let plainModel = plainAI.generativeModel(modelName: "gemini-2.5-flash")
        _ = try await plainModel.generateContent("no-engine")
        plainChannel.enqueueReply(.streamChunks(chunks: [Self.makeTextChunk("ok")], finishAfterChunks: true))
        for try await _ in try plainModel.generateContentStream("no-engine-stream") {}
        #expect(plainChannel.recordedOps().first?["engine"] == nil)
        #expect(plainChannel.recordedSubs().first?.sub["engine"] == nil)
        await plainAI.disconnect()

        // 2. .scripted(script:) with both empty/nil and explicit script entries
        let bareScriptChannel = MockAiBridgeChannel()
        let bareScriptAI = FirebaseAI.firebaseAI(
            app: app,
            backend: .agentPlatform(),
            engine: .scripted(),
            transport: bareScriptChannel
        )
        _ = try await bareScriptAI.generativeModel(modelName: "gemini-2.5-flash").generateContent("bare-script")
        let bareScriptEngine = try #require(bareScriptChannel.recordedOps().first?["engine"]?.dictionaryValue)
        #expect(bareScriptEngine["kind"]?.stringValue == "scripted")
        #expect(bareScriptEngine["script"] == nil)
        await bareScriptAI.disconnect()

        let scriptEntries: [JSONObject] = [
            [
                "match": .string("ITEM_PROMPT"),
                "respond": .object(["text": .string("Scripted item reply")]),
            ],
        ]
        let scriptedChannel = MockAiBridgeChannel()
        let scriptedAI = FirebaseAI.firebaseAI(
            app: app,
            backend: .agentPlatform(),
            engine: .scripted(script: scriptEntries),
            transport: scriptedChannel
        )
        let scriptedModel = scriptedAI.generativeModel(modelName: "gemini-2.5-flash")
        _ = try await scriptedModel.generateContent("ITEM_PROMPT")
        scriptedChannel.enqueueReply(.unarySuccess(Self.makeCountReply(4)))
        _ = try await scriptedModel.countTokens("ITEM_PROMPT")
        scriptedChannel.enqueueReply(.streamChunks(chunks: [Self.makeTextChunk("stream")], finishAfterChunks: true))
        for try await _ in try scriptedModel.generateContentStream("ITEM_PROMPT") {}

        let scriptedOps = scriptedChannel.recordedOps()
        #expect(scriptedOps.count == 2)
        for op in scriptedOps {
            let eng = try #require(op["engine"]?.dictionaryValue)
            #expect(eng["kind"]?.stringValue == "scripted")
            #expect(eng["script"]?[0]?["match"]?.stringValue == "ITEM_PROMPT")
            #expect(eng["script"]?[0]?["respond"]?["text"]?.stringValue == "Scripted item reply")
        }
        let scriptedSubEngine = try #require(scriptedChannel.recordedSubs().first?.sub["engine"]?.dictionaryValue)
        #expect(scriptedSubEngine["kind"]?.stringValue == "scripted")
        #expect(scriptedSubEngine["script"]?[0]?["match"]?.stringValue == "ITEM_PROMPT")
        await scriptedAI.disconnect()

        // 3. .openai(baseUrl:model:modelMap:)
        let openAIChannel = MockAiBridgeChannel()
        let openAIAI = FirebaseAI.firebaseAI(
            app: app,
            backend: .agentPlatform(location: "us-central1"),
            engine: .openai(
                baseUrl: "http://127.0.0.1:11434/v1",
                model: "local-default",
                modelMap: ["gemini-2.5-flash": "local-flash"]
            ),
            transport: openAIChannel
        )
        let openAIModel = openAIAI.generativeModel(modelName: "gemini-2.5-flash")
        _ = try await openAIModel.generateContent("openai-unary")
        openAIChannel.enqueueReply(.streamChunks(chunks: [Self.makeTextChunk("oa")], finishAfterChunks: true))
        for try await _ in try openAIModel.generateContentStream("openai-stream") {}

        let openAIOpEngine = try #require(openAIChannel.recordedOps().first?["engine"]?.dictionaryValue)
        #expect(openAIOpEngine["kind"]?.stringValue == "openai")
        #expect(openAIOpEngine["baseUrl"]?.stringValue == "http://127.0.0.1:11434/v1")
        #expect(openAIOpEngine["model"]?.stringValue == "local-default")
        #expect(openAIOpEngine["modelMap"]?["gemini-2.5-flash"]?.stringValue == "local-flash")
        let openAISubEngine = try #require(openAIChannel.recordedSubs().first?.sub["engine"]?.dictionaryValue)
        #expect(openAISubEngine["kind"]?.stringValue == "openai")
        #expect(openAISubEngine["baseUrl"]?.stringValue == "http://127.0.0.1:11434/v1")
        #expect(openAISubEngine["modelMap"]?["gemini-2.5-flash"]?.stringValue == "local-flash")
        await openAIAI.disconnect()

        // 4. .gemini(baseUrl:apiKey:)
        let geminiChannel = MockAiBridgeChannel()
        let geminiAI = FirebaseAI.firebaseAI(
            app: app,
            backend: .googleAI(),
            engine: .gemini(
                baseUrl: "http://127.0.0.1:19999",
                apiKey: "unit-test-gemini-key"
            ),
            transport: geminiChannel
        )
        let geminiModel = geminiAI.generativeModel(modelName: "gemini-2.5-flash")
        _ = try await geminiModel.generateContent("gemini-unary")
        geminiChannel.enqueueReply(.streamChunks(chunks: [Self.makeTextChunk("gem")], finishAfterChunks: true))
        for try await _ in try geminiModel.generateContentStream("gemini-stream") {}

        let geminiOpEngine = try #require(geminiChannel.recordedOps().first?["engine"]?.dictionaryValue)
        #expect(geminiOpEngine["kind"]?.stringValue == "gemini")
        #expect(geminiOpEngine["baseUrl"]?.stringValue == "http://127.0.0.1:19999")
        #expect(geminiOpEngine["apiKey"]?.stringValue == "unit-test-gemini-key")
        let geminiSubEngine = try #require(geminiChannel.recordedSubs().first?.sub["engine"]?.dictionaryValue)
        #expect(geminiSubEngine["kind"]?.stringValue == "gemini")
        #expect(geminiSubEngine["baseUrl"]?.stringValue == "http://127.0.0.1:19999")
        #expect(geminiSubEngine["apiKey"]?.stringValue == "unit-test-gemini-key")
        await geminiAI.disconnect()
    }

    @Test("FirebaseAI.reset and disconnect synchronously mark sessions disposed and isolate engine handles")
    func resetAndDisconnectDisposeSessionsImmediately() async throws {
        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            FirebaseAI.reset()
            defer {
                FirebaseAI.reset()
            }

            let opts = FirebaseOptions(
                projectID: "demo-reset-unit",
                apiKey: "k",
                googleAppID: "1:1:ios:reset"
            )
            let appName = "reset-unit-\(UUID().uuidString)"
            FirebaseApp.configure(name: appName, options: opts)
            let app = try #require(FirebaseApp.app(name: appName))

            let cached1 = FirebaseAI.firebaseAI(app: app, backend: .agentPlatform())
            let cached2 = FirebaseAI.firebaseAI(app: app, backend: .agentPlatform(location: "global"))
            #expect(cached1 === cached2)

            let isolated1 = FirebaseAI.firebaseAI(
                app: app,
                backend: .agentPlatform(),
                engine: .scripted(),
                transport: MockAiBridgeChannel()
            )
            let isolated2 = FirebaseAI.firebaseAI(
                app: app,
                backend: .agentPlatform(),
                engine: .scripted(),
                transport: MockAiBridgeChannel()
            )
            #expect(isolated1 !== cached1)
            #expect(isolated1 !== isolated2)

            // Disconnecting isolated handle fails subsequent calls with 503 unavailable
            await isolated1.disconnect()
            do {
                _ = try await isolated1.generativeModel(modelName: "gemini-2.5-flash").generateContent("after-disconnect")
                Issue.record("Expected 503 unavailable after disconnect()")
            } catch let GenerateContentError.internalError(underlying) {
                let backendErr = try #require(underlying as? BackendError)
                #expect(backendErr.httpResponseCode == 503)
                #expect(backendErr.status == .unavailable)
            }

            // Reset immediately marks cached handles disposed with no async race window
            FirebaseAI.reset()
            do {
                _ = try await cached1.generativeModel(modelName: "gemini-2.5-flash").generateContent("after-reset")
                Issue.record("Expected 503 unavailable immediately after FirebaseAI.reset()")
            } catch let GenerateContentError.internalError(underlying) {
                let backendErr = try #require(underlying as? BackendError)
                #expect(backendErr.httpResponseCode == 503)
                #expect(backendErr.status == .unavailable)
            }

            let fresh = FirebaseAI.firebaseAI(app: app, backend: .agentPlatform())
            #expect(fresh !== cached1)

            await isolated2.disconnect()
            await fresh.disconnect()
            await app.delete()
        }
    }
}
