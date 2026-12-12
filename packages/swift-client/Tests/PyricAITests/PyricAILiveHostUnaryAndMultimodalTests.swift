import Foundation
import Testing
import PyricAI
import PyricAppCheck
import PyricFirestore

@Suite("PyricAI Live-Host Unary, Thinking, Token Counting & Multimodal Suite", .serialized)
struct PyricAILiveHostUnaryAndMultimodalTests {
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

    @Test("Executes unary generateContent across PartsRepresentable varargs and [ModelContent] with GenerationConfig, SafetySetting, and roleless systemInstruction")
    func unaryGenerateContentAndConfigOverLiveHost() async throws {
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
                prefix: "live-swift-ai-unary",
                endpoint: endpoint,
                previousFactory: previousFactory
            )
            let ai = FirebaseAI.firebaseAI(app: app, backend: .googleAI())

            let config = GenerationConfig(
                temperature: 0.25,
                topP: 0.9,
                topK: 20,
                candidateCount: 1,
                maxOutputTokens: 256,
                presencePenalty: 0.1,
                frequencyPenalty: 0.2,
                stopSequences: ["END_TOKEN"],
                responseModalities: [.text]
            )
            let safetySettings = [
                SafetySetting(
                    harmCategory: .harassment,
                    threshold: .blockMediumAndAbove,
                    method: .severity
                ),
                SafetySetting(
                    harmCategory: .hateSpeech,
                    threshold: .blockOnlyHigh,
                    method: .probability
                ),
            ]
            let model = ai.generativeModel(
                modelName: "gemini-2.5-flash",
                generationConfig: config,
                safetySettings: safetySettings,
                systemInstruction: ModelContent(role: "user", parts: "Respond in one short sentence.")
            )
            #expect(model.systemInstruction?.role == nil)

            // 1. PartsRepresentable varargs (String + [any PartsRepresentable])
            let varargsRes = try await model.generateContent(
                "LIVE_UNARY_CONFIG_VARARGS",
                [TextPart(" extra")] as [any PartsRepresentable]
            )
            #expect(varargsRes.text == "Unary varargs config ok")

            // 2. Multi-turn [ModelContent] array
            let multiTurn: [ModelContent] = [
                ModelContent(role: "user", parts: "First turn: items/1"),
                ModelContent(role: "model", parts: "Acknowledged items/1."),
                ModelContent(role: "user", parts: "LIVE_UNARY_CONFIG_MULTITURN"),
            ]
            let multiRes = try await model.generateContent(multiTurn)
            #expect(multiRes.text == "Unary multi-turn config ok")

            await ai.disconnect()
            await app.delete()
        }
    }

    @Test("Excludes isThought parts from text, aggregates thoughtSummary, and decodes full UsageMetadata over live host")
    func thinkingPartsAndUsageMetadataOverLiveHost() async throws {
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
                prefix: "live-swift-ai-thinking",
                endpoint: endpoint,
                previousFactory: previousFactory
            )
            let ai = FirebaseAI.firebaseAI(app: app, backend: .googleAI())

            // 1. ThinkingConfig(thinkingBudget:includeThoughts:) + multi-part thought/text + full UsageMetadata
            let budgetModel = ai.generativeModel(
                modelName: "gemini-2.5-flash",
                generationConfig: GenerationConfig(
                    thinkingConfig: ThinkingConfig(thinkingBudget: 128, includeThoughts: true)
                )
            )
            let budgetRes = try await budgetModel.generateContent("LIVE_THINKING_MULTI_USAGE")
            #expect(budgetRes.responseID == "resp-unary-thinking-1")
            #expect(budgetRes.modelVersion == "gemini-2.5-flash-001")
            #expect(budgetRes.thoughtSummary == "Step 1: inspect inputs. Step 2: synthesize answer.")
            #expect(budgetRes.text == "Final verified answer.")

            let usage = try #require(budgetRes.usageMetadata)
            #expect(usage.promptTokenCount == 24)
            #expect(usage.cachedContentTokenCount == 4)
            #expect(usage.candidatesTokenCount == 10)
            #expect(usage.toolUsePromptTokenCount == 3)
            #expect(usage.thoughtsTokenCount == 12)
            #expect(usage.totalTokenCount == 53)
            #expect(usage.promptTokensDetails == [
                ModalityTokenCount(modality: .text, tokenCount: 14),
                ModalityTokenCount(modality: .image, tokenCount: 10),
            ])
            #expect(usage.cacheTokensDetails == [
                ModalityTokenCount(modality: .text, tokenCount: 4),
            ])
            #expect(usage.candidatesTokensDetails == [
                ModalityTokenCount(modality: .text, tokenCount: 10),
            ])
            #expect(usage.toolUsePromptTokensDetails == [
                ModalityTokenCount(modality: .document, tokenCount: 3),
            ])

            // 2. ThinkingConfig(thinkingLevel:includeThoughts:) + thought-only response leaves text nil
            let levelModel = ai.generativeModel(
                modelName: "gemini-2.5-flash",
                generationConfig: GenerationConfig(
                    thinkingConfig: ThinkingConfig(thinkingLevel: .high, includeThoughts: true)
                )
            )
            let thoughtOnlyRes = try await levelModel.generateContent("LIVE_THINKING_ONLY")
            #expect(thoughtOnlyRes.text == nil)
            #expect(thoughtOnlyRes.thoughtSummary == "Internal reasoning only")
            #expect(thoughtOnlyRes.usageMetadata?.thoughtsTokenCount == 4)
            #expect(thoughtOnlyRes.usageMetadata?.totalTokenCount == 9)

            await ai.disconnect()
            await app.delete()
        }
    }

    @Test("Counts tokens deterministically via ai.countTokens and decodes per-modality promptTokensDetails over live host")
    func countTokensDeterministicAndMultimodalOverLiveHost() async throws {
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
                prefix: "live-swift-ai-count",
                endpoint: endpoint,
                previousFactory: previousFactory
            )
            let ai = FirebaseAI.firebaseAI(app: app, backend: .googleAI())
            let model = ai.generativeModel(
                modelName: "gemini-2.5-flash",
                systemInstruction: ModelContent(parts: "Count accurately.")
            )

            // 1. Deterministic text countTokens
            let firstText = try await model.countTokens("Count deterministic swift tokens.")
            let secondText = try await model.countTokens("Count deterministic swift tokens.")
            #expect(firstText == secondText)
            #expect(firstText.totalTokens > 0)
            #expect(firstText.promptTokensDetails == [
                ModalityTokenCount(modality: .text, tokenCount: firstText.totalTokens),
            ])

            // 2. Deterministic multimodal countTokens across TEXT, IMAGE, VIDEO, AUDIO, DOCUMENT
            let pngBytes = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
            let audioBytes = Data([0x49, 0x44, 0x33, 0x04, 0x00, 0x00])
            let pdfBytes = Data([0x25, 0x50, 0x44, 0x46, 0x2D, 0x31, 0x2E, 0x34])
            let multimodalContent: [ModelContent] = [
                ModelContent(
                    role: "user",
                    parts: [
                        TextPart("Inspect attachments"),
                        InlineDataPart(data: pngBytes, mimeType: "image/png"),
                        FileDataPart(uri: "gs://demo-bucket/items/clip.mp4", mimeType: "video/mp4"),
                        InlineDataPart(data: audioBytes, mimeType: "audio/mpeg"),
                        InlineDataPart(data: pdfBytes, mimeType: "application/pdf"),
                    ]
                ),
            ]
            let firstMulti = try await model.countTokens(multimodalContent)
            let secondMulti = try await model.countTokens(multimodalContent)
            #expect(firstMulti == secondMulti)
            #expect(firstMulti.promptTokensDetails.map(\.modality) == [
                .text,
                .image,
                .video,
                .audio,
                .document,
            ])
            let summed = firstMulti.promptTokensDetails.reduce(0) { $0 + $1.tokenCount }
            #expect(firstMulti.totalTokens == summed)

            await ai.disconnect()
            await app.delete()
        }
    }

    @Test("Round-trips InlineDataPart, FileDataPart, ExecutableCodePart, CodeExecutionResultPart and decodes CitationMetadata and GroundingMetadata over live host")
    func multimodalPartsAndAttributionMetadataOverLiveHost() async throws {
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
                prefix: "live-swift-ai-multimodal",
                endpoint: endpoint,
                previousFactory: previousFactory
            )
            let ai = FirebaseAI.firebaseAI(app: app, backend: .googleAI())
            let model = ai.generativeModel(modelName: "gemini-2.5-flash")

            let pngBytes = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
            let turns: [ModelContent] = [
                ModelContent(
                    role: "user",
                    parts: [
                        InlineDataPart(data: pngBytes, mimeType: "image/png"),
                        FileDataPart(uri: "gs://demo-bucket/items/1.mp4", mimeType: "video/mp4"),
                        TextPart("Analyze media and run code"),
                    ]
                ),
                ModelContent(
                    role: "model",
                    parts: [
                        ExecutableCodePart(language: .python, code: "print(2 + 3)"),
                        CodeExecutionResultPart(outcome: .ok, output: "5\n"),
                    ]
                ),
                ModelContent(role: "user", parts: "LIVE_MULTIMODAL_ROUNDTRIP"),
            ]

            let res = try await model.generateContent(turns)
            #expect(res.text == "Multimodal summary: 42")

            // response.inlineDataParts excludes thought inlineData and decodes exact PNG bytes
            #expect(res.inlineDataParts.count == 1)
            #expect(res.inlineDataParts[0].mimeType == "image/png")
            #expect(res.inlineDataParts[0].data == pngBytes)
            #expect(res.inlineDataParts[0].isThought == false)

            let candidate = try #require(res.candidates.first)
            let allInline = candidate.content.parts.compactMap { $0 as? InlineDataPart }
            #expect(allInline.count == 2)
            #expect(allInline[0].isThought == true)
            #expect(allInline[0].data == Data([1, 2, 3, 4]))

            let fileParts = candidate.content.parts.compactMap { $0 as? FileDataPart }
            #expect(fileParts.count == 1)
            #expect(fileParts[0].uri == "gs://demo-bucket/items/output.mp4")
            #expect(fileParts[0].mimeType == "video/mp4")

            let execParts = candidate.content.parts.compactMap { $0 as? ExecutableCodePart }
            #expect(execParts.count == 1)
            #expect(execParts[0].language == .python)
            #expect(execParts[0].code == "print(6 * 7)")

            let resultParts = candidate.content.parts.compactMap { $0 as? CodeExecutionResultPart }
            #expect(resultParts.count == 1)
            #expect(resultParts[0].outcome == .ok)
            #expect(resultParts[0].output == "42\n")

            // CitationMetadata decodes citationSources and filters empty entries
            let citations = try #require(candidate.citationMetadata?.citations)
            #expect(citations.count == 1)
            #expect(citations[0].startIndex == 0)
            #expect(citations[0].endIndex == 18)
            #expect(citations[0].uri == "https://example.com/items/1")
            #expect(citations[0].title == "Item Spec")
            #expect(citations[0].license == "Apache-2.0")
            #expect(citations[0].publicationDate?.year == 2026)
            #expect(citations[0].publicationDate?.month == 6)
            #expect(citations[0].publicationDate?.day == 15)

            // GroundingMetadata decodes queries, web + maps chunks, supports, and searchEntryPoint
            let grounding = try #require(candidate.groundingMetadata)
            #expect(grounding.webSearchQueries == ["pyric multimodal swift"])
            #expect(grounding.groundingChunks.count == 2)
            #expect(grounding.groundingChunks[0].web?.uri == "https://example.com/items/1")
            #expect(grounding.groundingChunks[0].web?.domain == "example.com")
            #expect(grounding.groundingChunks[1].maps?.placeID == "place-9")
            #expect(grounding.groundingSupports.count == 1)
            #expect(grounding.groundingSupports[0].segment.partIndex == 5)
            #expect(grounding.groundingSupports[0].segment.text == "Multimodal summary: 42")
            #expect(grounding.groundingSupports[0].groundingChunkIndices == [0, 1])
            #expect(grounding.searchEntryPoint?.renderedContent == "<div>grounding-chip</div>")

            // Vertex-style citationMetadata.citations envelope also decodes cleanly
            let vertexAI = FirebaseAI.firebaseAI(app: app, backend: .vertexAI(location: "us-central1"))
            let vertexModel = vertexAI.generativeModel(modelName: "gemini-2.5-flash")
            let vertexRes = try await vertexModel.generateContent("LIVE_VERTEX_CITATIONS")
            let vertexCitations = try #require(vertexRes.candidates.first?.citationMetadata?.citations)
            #expect(vertexCitations.count == 1)
            #expect(vertexCitations[0].uri == "https://example.com/docs/vertex")
            #expect(vertexCitations[0].title == "Vertex Doc")
            #expect(vertexCitations[0].license == "MIT")
            #expect(vertexCitations[0].publicationDate?.year == 2026)
            #expect(vertexCitations[0].publicationDate?.month == 11)
            #expect(vertexCitations[0].publicationDate?.day == 2)

            await ai.disconnect()
            await vertexAI.disconnect()
            await app.delete()
        }
    }
}
