import Foundation
import Testing
import PyricAI
import PyricAppCheck
import PyricFirestore

@Suite("PyricAI Live-Host Instance Scoping & Backends Suite", .serialized)
struct PyricAILiveHostInstanceAndBackendsTests {
    private static let projectId = "demo-swift-ai"
    private static let iosAppId = "1:424242424242:ios:swiftaiclient"

    private static func resolveEndpoint(envKey: String) throws -> (host: String, port: Int)? {
        guard let rawUrl = ProcessInfo.processInfo.environment[envKey],
              !rawUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return nil
        }
        let parsed = try #require(URL(string: rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)))
        let host = try #require(parsed.host)
        let port = try #require(parsed.port)
        return (host, port)
    }

    private static func makeOptions() -> FirebaseOptions {
        FirebaseOptions(
            projectID: Self.projectId,
            apiKey: "sandbox-ai-key",
            googleAppID: Self.iosAppId
        )
    }

    private static func configureAuthedApp(
        prefix: String,
        endpoint: (host: String, port: Int),
        previousFactory: (any AppCheckProviderFactory)?
    ) async throws -> FirebaseApp {
        AppCheck.setAppCheckProviderFactory(AppCheckDebugProviderFactory())
        let appName = "\(prefix)-\(UUID().uuidString)"
        FirebaseApp.configure(name: appName, options: Self.makeOptions())
        let app = try #require(FirebaseApp.app(name: appName))
        app.useEmulator(withHost: endpoint.host, port: endpoint.port)
        let appCheck = try #require(AppCheck.appCheck(app: app))
        AppCheck.setAppCheckProviderFactory(previousFactory)
        _ = try await appCheck.token(forcingRefresh: false)
        return app
    }

    @Test("Normalizes bare, prefixed, and custom model names on Google AI, Vertex AI, and Agent Platform over live host")
    func backendModelNormalizationAndAgentPlatformOverLiveHost() async throws {
        guard let endpoint = try Self.resolveEndpoint(envKey: "PYRIC_LIVE_AI_BRIDGE_URL") else {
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
                prefix: "live-swift-ai-norm",
                endpoint: endpoint,
                previousFactory: previousFactory
            )

            // 1. Google AI: bare, models/-prefixed, and whitespace-padded normalize to models/<id>
            let googleAI = FirebaseAI.firebaseAI(app: app, backend: .googleAI())
            for rawModel in ["gemini-2.5-flash", "models/gemini-2.5-flash", "  gemini-2.5-flash  "] {
                let model = googleAI.generativeModel(modelName: rawModel)
                let res = try await model.generateContent("LIVE_BACKEND_NORM_PING")
                #expect(res.text == "Backend normalization ok")
            }
            var googleStreamText = ""
            for try await chunk in try googleAI
                .generativeModel(modelName: "models/gemini-2.5-flash")
                .generateContentStream("LIVE_BACKEND_NORM_STREAM") {
                googleStreamText += chunk.text ?? ""
            }
            #expect(googleStreamText == "Normalized stream ok")

            // 2. Vertex AI: bare, models/-prefixed, and publishers/google/models/-prefixed normalize without double-prefixing
            let vertexAI = FirebaseAI.firebaseAI(app: app, backend: .vertexAI(location: "us-central1"))
            for rawModel in [
                "gemini-2.5-pro",
                "models/gemini-2.5-pro",
                "publishers/google/models/gemini-2.5-pro",
            ] {
                let model = vertexAI.generativeModel(modelName: rawModel)
                let res = try await model.generateContent("LIVE_BACKEND_NORM_PING")
                #expect(res.text == "Backend normalization ok")
            }

            // 3. Agent Platform: defaults to global, accepts custom location, preserves custom publishers
            let agentGlobal = FirebaseAI.firebaseAI(app: app, backend: .agentPlatform())
            #expect(agentGlobal.backend.location == "global")
            let agentGlobalModel = agentGlobal.generativeModel(modelName: "gemini-2.5-pro")
            let agentUnary = try await agentGlobalModel.generateContent("LIVE_BACKEND_NORM_PING")
            #expect(agentUnary.text == "Backend normalization ok")

            let agentCount = try await agentGlobal
                .generativeModel(modelName: "models/gemini-2.5-pro")
                .countTokens("Count tokens on agent platform")
            #expect(agentCount.totalTokens > 0)

            var agentStreamText = ""
            for try await chunk in try agentGlobal
                .generativeModel(modelName: "publishers/google/models/gemini-2.5-pro")
                .generateContentStream("LIVE_BACKEND_NORM_STREAM") {
                agentStreamText += chunk.text ?? ""
            }
            #expect(agentStreamText == "Normalized stream ok")

            let agentRegional = FirebaseAI.firebaseAI(
                app: app,
                backend: .agentPlatform(location: "europe-west4")
            )
            #expect(agentRegional.backend.location == "europe-west4")
            let regionalRes = try await agentRegional
                .generativeModel(modelName: "gemini-2.5-flash-lite")
                .generateContent("LIVE_BACKEND_NORM_PING")
            #expect(regionalRes.text == "Backend normalization ok")

            // Custom publisher path is forwarded verbatim (not double-prefixed) and validated by AiBroker
            do {
                _ = try await agentRegional
                    .generativeModel(modelName: "publishers/custom/models/custom-gemini")
                    .generateContent("LIVE_BACKEND_NORM_PING")
                Issue.record("Expected 404 NOT_FOUND from AiBroker for unknown custom publisher model")
            } catch let GenerateContentError.internalError(underlying) {
                let backendErr = try #require(underlying as? BackendError)
                #expect(backendErr.httpResponseCode == 404)
                #expect(backendErr.status == .notFound)
            }

            await googleAI.disconnect()
            await vertexAI.disconnect()
            await agentGlobal.disconnect()
            await agentRegional.disconnect()
            await app.delete()
        }
    }

    @Test("Serializes PyricAIEngineConfig (.scripted, .openai, .gemini) over live WebSocket and drives unconfigured host broker")
    func engineConfigSerializationAndClientOverrideOverLiveHost() async throws {
        guard let endpoint = try Self.resolveEndpoint(envKey: "PYRIC_LIVE_AI_BRIDGE_URL") else {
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
                prefix: "live-swift-ai-engines",
                endpoint: endpoint,
                previousFactory: previousFactory
            )

            // 1. Primary host observes all three PyricAIEngineConfig variants on unary + streaming frames
            let scriptedAI = FirebaseAI.firebaseAI(
                app: app,
                backend: .agentPlatform(),
                engine: .scripted(script: [
                    [
                        "match": .string("LIVE_ENGINE_WIRE_PING"),
                        "respond": .object(["text": .string("Client scripted payload")]),
                    ],
                ])
            )
            let scriptedRes = try await scriptedAI
                .generativeModel(modelName: "gemini-2.5-flash")
                .generateContent("LIVE_ENGINE_WIRE_PING")
            #expect(scriptedRes.text == "Engine wire ok")
            var scriptedStream = ""
            for try await chunk in try scriptedAI
                .generativeModel(modelName: "gemini-2.5-flash")
                .generateContentStream("LIVE_ENGINE_WIRE_STREAM") {
                scriptedStream += chunk.text ?? ""
            }
            #expect(scriptedStream == "Engine stream ok")

            let openAIAI = FirebaseAI.firebaseAI(
                app: app,
                backend: .agentPlatform(location: "us-central1"),
                engine: .openai(
                    baseUrl: "http://127.0.0.1:11434/v1",
                    model: "local-default",
                    modelMap: ["gemini-2.5-flash": "local-flash"]
                )
            )
            let openAIRes = try await openAIAI
                .generativeModel(modelName: "gemini-2.5-flash")
                .generateContent("LIVE_ENGINE_WIRE_PING")
            #expect(openAIRes.text == "Engine wire ok")
            var openAIStream = ""
            for try await chunk in try openAIAI
                .generativeModel(modelName: "gemini-2.5-flash")
                .generateContentStream("LIVE_ENGINE_WIRE_STREAM") {
                openAIStream += chunk.text ?? ""
            }
            #expect(openAIStream == "Engine stream ok")

            let geminiAI = FirebaseAI.firebaseAI(
                app: app,
                backend: .googleAI(),
                engine: .gemini(
                    baseUrl: "http://127.0.0.1:19998",
                    apiKey: "swift-live-gemini-key"
                )
            )
            let geminiRes = try await geminiAI
                .generativeModel(modelName: "gemini-2.5-flash")
                .generateContent("LIVE_ENGINE_WIRE_PING")
            #expect(geminiRes.text == "Engine wire ok")
            var geminiStream = ""
            for try await chunk in try geminiAI
                .generativeModel(modelName: "gemini-2.5-flash")
                .generateContentStream("LIVE_ENGINE_WIRE_STREAM") {
                geminiStream += chunk.text ?? ""
            }
            #expect(geminiStream == "Engine stream ok")

            await scriptedAI.disconnect()
            await openAIAI.disconnect()
            await geminiAI.disconnect()
            await app.delete()

            // 2. Unconfigured live host initializes its AiBroker from Swift's PyricAIEngineConfig.scripted
            if let unconfiguredEndpoint = try Self.resolveEndpoint(
                envKey: "PYRIC_LIVE_AI_UNCONFIGURED_BRIDGE_URL"
            ) {
                let uncfgApp = try await Self.configureAuthedApp(
                    prefix: "live-swift-ai-uncfg",
                    endpoint: unconfiguredEndpoint,
                    previousFactory: previousFactory
                )
                let clientScriptedAI = FirebaseAI.firebaseAI(
                    app: uncfgApp,
                    backend: .agentPlatform(),
                    engine: .scripted(script: [
                        [
                            "match": .string("LIVE_SWIFT_CLIENT_SCRIPT_OVERRIDE"),
                            "respond": .object(["text": .string("Answered from Swift scripted override!")]),
                        ],
                    ])
                )
                let overrideRes = try await clientScriptedAI
                    .generativeModel(modelName: "gemini-2.5-flash")
                    .generateContent("LIVE_SWIFT_CLIENT_SCRIPT_OVERRIDE")
                #expect(overrideRes.text == "Answered from Swift scripted override!")
                await clientScriptedAI.disconnect()
                await uncfgApp.delete()
            }
        }
    }

    @Test("Scopes cached instances by (app, backend, limitedUse), isolates engine handles, and disconnects live sockets on disconnect() and reset()")
    func instanceScopingIsolationDisconnectAndResetOverLiveHost() async throws {
        guard let endpoint = try Self.resolveEndpoint(envKey: "PYRIC_LIVE_AI_BRIDGE_URL") else {
            return
        }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            let previousFactory = AppCheck.providerFactory
            FirebaseAI.reset()
            defer {
                AppCheck.setAppCheckProviderFactory(previousFactory)
                FirebaseAI.reset()
            }

            let appA = try await Self.configureAuthedApp(
                prefix: "live-swift-ai-scope-a",
                endpoint: endpoint,
                previousFactory: previousFactory
            )
            let appB = try await Self.configureAuthedApp(
                prefix: "live-swift-ai-scope-b",
                endpoint: endpoint,
                previousFactory: previousFactory
            )

            let googleA1 = FirebaseAI.firebaseAI(app: appA, backend: .googleAI())
            let googleA2 = FirebaseAI.firebaseAI(app: appA, backend: .googleAI(), useLimitedUseAppCheckTokens: false)
            #expect(googleA1 === googleA2)

            let limitedA = FirebaseAI.firebaseAI(app: appA, backend: .googleAI(), useLimitedUseAppCheckTokens: true)
            #expect(limitedA !== googleA1)

            let agentA1 = FirebaseAI.firebaseAI(app: appA, backend: .agentPlatform())
            let agentA2 = FirebaseAI.firebaseAI(app: appA, backend: .agentPlatform(location: "global"))
            #expect(agentA1 === agentA2)
            #expect(agentA1 !== googleA1)

            let googleB = FirebaseAI.firebaseAI(app: appB, backend: .googleAI())
            #expect(googleB !== googleA1)

            // Isolated handle does not collide with cached singleton and disconnects independently
            let isolated = FirebaseAI.firebaseAI(
                app: appA,
                backend: .googleAI(),
                engine: .scripted()
            )
            #expect(isolated !== googleA1)
            let isoOk = try await isolated
                .generativeModel(modelName: "gemini-2.5-flash")
                .generateContent("LIVE_SCOPING_PING")
            #expect(isoOk.text == "Scoping ping ok")

            await isolated.disconnect()
            do {
                _ = try await isolated
                    .generativeModel(modelName: "gemini-2.5-flash")
                    .generateContent("LIVE_SCOPING_PING")
                Issue.record("Expected 503 unavailable on disconnected isolated handle")
            } catch let GenerateContentError.internalError(underlying) {
                let backendErr = try #require(underlying as? BackendError)
                #expect(backendErr.httpResponseCode == 503)
                #expect(backendErr.status == .unavailable)
            }

            // Cached handle on the same app still serves live requests
            let cachedOk = try await googleA1
                .generativeModel(modelName: "gemini-2.5-flash")
                .generateContent("LIVE_SCOPING_PING")
            #expect(cachedOk.text == "Scoping ping ok")

            let otherAppOk = try await googleB
                .generativeModel(modelName: "gemini-2.5-flash")
                .generateContent("LIVE_SCOPING_PING")
            #expect(otherAppOk.text == "Scoping ping ok")

            // FirebaseAI.reset() evicts cached handles and disconnects their live sessions
            FirebaseAI.reset()
            do {
                _ = try await googleA1
                    .generativeModel(modelName: "gemini-2.5-flash")
                    .generateContent("LIVE_SCOPING_PING")
                Issue.record("Expected 503 unavailable on evicted handle after reset()")
            } catch let GenerateContentError.internalError(underlying) {
                let backendErr = try #require(underlying as? BackendError)
                #expect(backendErr.httpResponseCode == 503)
                #expect(backendErr.status == .unavailable)
            }

            // Re-acquiring after reset() creates a fresh handle with a new live WebSocket session
            let postResetA = FirebaseAI.firebaseAI(app: appA, backend: .googleAI())
            #expect(postResetA !== googleA1)
            let postResetOk = try await postResetA
                .generativeModel(modelName: "gemini-2.5-flash")
                .generateContent("LIVE_SCOPING_PING")
            #expect(postResetOk.text == "Scoping ping ok")

            await postResetA.disconnect()
            await appA.delete()
            await appB.delete()
        }
    }
}
