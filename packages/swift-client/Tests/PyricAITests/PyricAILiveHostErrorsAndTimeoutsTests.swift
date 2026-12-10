import Foundation
import Testing
import PyricAI
import PyricAppCheck
import PyricFirestore

private final class ForgedLiveAppCheckProvider: NSObject, AppCheckProvider, @unchecked Sendable {
    func getToken(completion handler: @escaping (AppCheckToken?, Error?) -> Void) {
        let token = AppCheckToken(
            token: "forged.invalid.jwt",
            expirationDate: Date().addingTimeInterval(3600)
        )
        handler(token, nil)
    }

    func getLimitedUseToken(completion handler: @escaping (AppCheckToken?, Error?) -> Void) {
        let token = AppCheckToken(
            token: "forged.invalid.jwt",
            expirationDate: Date().addingTimeInterval(300)
        )
        handler(token, nil)
    }
}

private final class ForgedLiveAppCheckFactory: NSObject, AppCheckProviderFactory, @unchecked Sendable {
    func createProvider(with app: FirebaseApp) -> (any AppCheckProvider)? {
        _ = app
        return ForgedLiveAppCheckProvider()
    }
}

@Suite("PyricAI Live-Host Errors, Timeouts & App Check Suite", .serialized)
struct PyricAILiveHostErrorsAndTimeoutsTests {
    private static let projectId = "demo-swift-ai"
    private static let iosAppId = "1:424242424242:ios:swiftaiclient"

    private static func resolveBridgeHostPort() throws -> (host: String, port: Int)? {
        guard let rawBridgeUrl = ProcessInfo.processInfo.environment["PYRIC_LIVE_AI_BRIDGE_URL"],
              !rawBridgeUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return nil
        }
        let parsedUrl = try #require(
            URL(string: rawBridgeUrl.trimmingCharacters(in: .whitespacesAndNewlines))
        )
        let host = try #require(parsedUrl.host)
        let port = try #require(parsedUrl.port)
        return (host, port)
    }

    private static func makeOptions() -> FirebaseOptions {
        FirebaseOptions(
            projectID: Self.projectId,
            apiKey: "sandbox-ai-key",
            googleAppID: Self.iosAppId
        )
    }

    private static func assertBackendErrorMetadata(
        _ backendErr: BackendError,
        expectedCode: Int,
        expectedStatus: RPCStatus
    ) {
        #expect(backendErr.httpResponseCode == expectedCode)
        #expect(backendErr.status == expectedStatus)
        #expect(BackendError.errorDomain == "com.google.firebase.FirebaseAI.BackendError")
        #expect(backendErr.errorCode == expectedCode)
        let localized = backendErr.errorUserInfo[NSLocalizedDescriptionKey] as? String
        #expect(localized == backendErr.errorDescription)
        #expect(localized?.contains("HTTP \(expectedCode)") == true)
        #expect(localized?.contains(expectedStatus.rawValue) == true)
    }

    @Test("Throws promptBlocked and EmptyContentError across unary, stream, and Chat against live AiBroker")
    func promptBlockedAndEmptyContentOverLiveHost() async throws {
        guard let endpoint = try Self.resolveBridgeHostPort() else {
            return
        }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            let previousFactory = AppCheck.providerFactory
            FirebaseAI.reset()
            defer {
                AppCheck.setAppCheckProviderFactory(previousFactory)
                FirebaseAI.reset()
            }

            AppCheck.setAppCheckProviderFactory(AppCheckDebugProviderFactory())
            let appName = "live-swift-ai-prompt-empty-\(UUID().uuidString)"
            FirebaseApp.configure(name: appName, options: Self.makeOptions())
            let app = try #require(FirebaseApp.app(name: appName))
            app.useEmulator(withHost: endpoint.host, port: endpoint.port)
            let appCheck = try #require(AppCheck.appCheck(app: app))
            AppCheck.setAppCheckProviderFactory(previousFactory)
            _ = try await appCheck.token(forcingRefresh: false)

            let ai = FirebaseAI.firebaseAI(app: app, backend: .googleAI())
            let model = ai.generativeModel(modelName: "gemini-2.5-flash")

            // 1. Unary promptFeedback.blockReason -> GenerateContentError.promptBlocked
            do {
                _ = try await model.generateContent("LIVE_PROMPT_BLOCKED_UNARY")
                Issue.record("Expected unary promptBlocked error")
            } catch let error as GenerateContentError {
                if case .promptBlocked(let blockedRes) = error {
                    #expect(blockedRes.promptFeedback?.blockReason == .prohibitedContent)
                    #expect(blockedRes.promptFeedback?.blockReasonMessage == "Prompt violates safety policy.")
                    #expect(blockedRes.promptFeedback?.safetyRatings.first?.category == .dangerousContent)
                    #expect(blockedRes.promptFeedback?.safetyRatings.first?.probability == .high)
                    #expect(blockedRes.promptFeedback?.safetyRatings.first?.blocked == true)
                    #expect(error.errorDescription?.contains("PROHIBITED_CONTENT") == true)
                } else {
                    Issue.record("Expected promptBlocked, got \(error)")
                }
            }

            // 2. Streaming promptFeedback.blockReason -> GenerateContentError.promptBlocked
            do {
                for try await _ in try model.generateContentStream("LIVE_PROMPT_BLOCKED_STREAM") {}
                Issue.record("Expected streaming promptBlocked error")
            } catch let GenerateContentError.promptBlocked(blockedRes) {
                #expect(blockedRes.promptFeedback?.blockReason == .safety)
                #expect(blockedRes.promptFeedback?.blockReasonMessage == "Stream prompt blocked by safety.")
            }

            // 3. Unary empty candidates and empty-parts candidate -> EmptyContentError
            do {
                _ = try await model.generateContent("LIVE_EMPTY_CANDIDATES_UNARY")
                Issue.record("Expected EmptyContentError for empty candidates")
            } catch let GenerateContentError.internalError(underlying) {
                let emptyErr = try #require(underlying as? EmptyContentError)
                #expect(emptyErr.errorDescription?.isEmpty == false)
            }

            do {
                _ = try await model.generateContent("LIVE_EMPTY_PARTS_UNARY")
                Issue.record("Expected EmptyContentError for candidate with empty parts")
            } catch let GenerateContentError.internalError(underlying) {
                #expect(underlying is EmptyContentError)
            }

            // 4. Streaming empty candidate payload -> EmptyContentError
            do {
                for try await _ in try model.generateContentStream("LIVE_EMPTY_CANDIDATES_STREAM") {}
                Issue.record("Expected EmptyContentError for empty stream")
            } catch let GenerateContentError.internalError(underlying) {
                #expect(underlying is EmptyContentError)
            }

            // 5. Chat leaves history untouched on promptBlocked and EmptyContentError turns
            let chat = model.startChat()
            let seedReply = try await chat.sendMessage("LIVE_CHAT_SEED_OK")
            #expect(seedReply.text == "Seed reply preserved.")
            #expect(chat.history.count == 2)

            do {
                _ = try await chat.sendMessage("LIVE_PROMPT_BLOCKED_CHAT")
                Issue.record("Expected chat promptBlocked error")
            } catch let GenerateContentError.promptBlocked(blockedRes) {
                #expect(blockedRes.promptFeedback?.blockReason == .blocklist)
            }
            #expect(chat.history.count == 2)

            do {
                _ = try await chat.sendMessage("LIVE_EMPTY_STOP_CHAT")
                Issue.record("Expected chat EmptyContentError")
            } catch let GenerateContentError.internalError(underlying) {
                #expect(underlying is EmptyContentError)
            }
            #expect(chat.history.count == 2)

            await ai.disconnect()
            await app.delete()
        }
    }

    @Test("Enforces RequestOptions.timeout across unary, countTokens, and streaming with worker-unsub and recovery")
    func requestOptionsTimeoutEnforcementAndRecoveryOverLiveHost() async throws {
        guard let endpoint = try Self.resolveBridgeHostPort() else {
            return
        }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            let previousFactory = AppCheck.providerFactory
            FirebaseAI.reset()
            defer {
                AppCheck.setAppCheckProviderFactory(previousFactory)
                FirebaseAI.reset()
            }

            AppCheck.setAppCheckProviderFactory(AppCheckDebugProviderFactory())
            let appName = "live-swift-ai-timeout-\(UUID().uuidString)"
            FirebaseApp.configure(name: appName, options: Self.makeOptions())
            let app = try #require(FirebaseApp.app(name: appName))
            app.useEmulator(withHost: endpoint.host, port: endpoint.port)
            let appCheck = try #require(AppCheck.appCheck(app: app))
            AppCheck.setAppCheckProviderFactory(previousFactory)
            _ = try await appCheck.token(forcingRefresh: false)

            let ai = FirebaseAI.firebaseAI(app: app, backend: .googleAI())
            let timeoutModel = ai.generativeModel(
                modelName: "gemini-2.5-flash",
                requestOptions: RequestOptions(timeout: 0.15)
            )
            #expect(timeoutModel.requestOptions.timeout == 0.15)

            // 1. Unary generateContent timeout
            do {
                _ = try await timeoutModel.generateContent("LIVE_TIMEOUT_HOLD_UNARY")
                Issue.record("Expected unary RequestOptions timeout")
            } catch let GenerateContentError.internalError(underlying) {
                let backendErr = try #require(underlying as? BackendError)
                Self.assertBackendErrorMetadata(backendErr, expectedCode: 504, expectedStatus: .deadlineExceeded)
            }

            // 2. countTokens timeout
            do {
                _ = try await timeoutModel.countTokens("LIVE_TIMEOUT_HOLD_COUNT")
                Issue.record("Expected countTokens RequestOptions timeout")
            } catch let backendErr as BackendError {
                Self.assertBackendErrorMetadata(backendErr, expectedCode: 504, expectedStatus: .deadlineExceeded)
            }

            // 3. Streaming generateContentStream timeout (sends worker-unsub observed by live host)
            do {
                for try await _ in try timeoutModel.generateContentStream("LIVE_TIMEOUT_HOLD_STREAM") {}
                Issue.record("Expected streaming RequestOptions timeout")
            } catch let GenerateContentError.internalError(underlying) {
                let backendErr = try #require(underlying as? BackendError)
                Self.assertBackendErrorMetadata(backendErr, expectedCode: 504, expectedStatus: .deadlineExceeded)
            }

            // 4. Subsequent request on the same FirebaseAI session recovers cleanly
            let recoveryModel = ai.generativeModel(modelName: "gemini-2.5-flash")
            let recovered = try await recoveryModel.generateContent("LIVE_TIMEOUT_RECOVERY")
            #expect(recovered.text == "Recovered after timeout!")

            await ai.disconnect()
            await app.delete()
        }
    }

    @Test("Verifies streaming App Check enforcement, forged tokens, safety blocks, and BackendError CustomNSError metadata")
    func safetyBlocksBackendErrorsAndAppCheckEnforcementOverLiveHost() async throws {
        guard let endpoint = try Self.resolveBridgeHostPort() else {
            return
        }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            let previousFactory = AppCheck.providerFactory
            FirebaseAI.reset()
            defer {
                AppCheck.setAppCheckProviderFactory(previousFactory)
                FirebaseAI.reset()
            }

            // 1. Unauthenticated App Check enforcement across countTokens and streaming
            AppCheck.setAppCheckProviderFactory(nil)
            let unauthName = "live-swift-ai-unauth-stream-\(UUID().uuidString)"
            FirebaseApp.configure(name: unauthName, options: Self.makeOptions())
            let unauthApp = try #require(FirebaseApp.app(name: unauthName))
            unauthApp.useEmulator(withHost: endpoint.host, port: endpoint.port)

            let enforcedAI = FirebaseAI.firebaseAI(
                app: unauthApp,
                backend: .googleAI(),
                enforceAppCheck: true
            )
            let enforcedModel = enforcedAI.generativeModel(modelName: "gemini-2.5-flash")

            do {
                _ = try await enforcedModel.countTokens("Unauthenticated countTokens")
                Issue.record("Expected 401 UNAUTHENTICATED for countTokens")
            } catch let backendErr as BackendError {
                Self.assertBackendErrorMetadata(backendErr, expectedCode: 401, expectedStatus: .unauthenticated)
                #expect(backendErr.message == "Firebase App Check token is invalid.")
            }

            do {
                for try await _ in try enforcedModel.generateContentStream("Unauthenticated stream") {}
                Issue.record("Expected 401 UNAUTHENTICATED for generateContentStream")
            } catch let GenerateContentError.internalError(underlying) {
                let backendErr = try #require(underlying as? BackendError)
                Self.assertBackendErrorMetadata(backendErr, expectedCode: 401, expectedStatus: .unauthenticated)
                #expect(backendErr.message == "Firebase App Check token is invalid.")
            }
            await enforcedAI.disconnect()
            await unauthApp.delete()

            // 2. Forged App Check token rejected on both unary and streaming calls
            AppCheck.setAppCheckProviderFactory(ForgedLiveAppCheckFactory())
            let forgedName = "live-swift-ai-forged-\(UUID().uuidString)"
            FirebaseApp.configure(name: forgedName, options: Self.makeOptions())
            let forgedApp = try #require(FirebaseApp.app(name: forgedName))
            forgedApp.useEmulator(withHost: endpoint.host, port: endpoint.port)
            _ = try #require(AppCheck.appCheck(app: forgedApp))
            AppCheck.setAppCheckProviderFactory(previousFactory)

            let forgedAI = FirebaseAI.firebaseAI(app: forgedApp, backend: .googleAI())
            let forgedModel = forgedAI.generativeModel(modelName: "gemini-2.5-flash")

            do {
                _ = try await forgedModel.generateContent("Forged unary")
                Issue.record("Expected forged App Check unary rejection")
            } catch let GenerateContentError.internalError(underlying) {
                let backendErr = try #require(underlying as? BackendError)
                Self.assertBackendErrorMetadata(backendErr, expectedCode: 401, expectedStatus: .unauthenticated)
            }

            do {
                for try await _ in try forgedModel.generateContentStream("Forged stream") {}
                Issue.record("Expected forged App Check stream rejection")
            } catch let GenerateContentError.internalError(underlying) {
                let backendErr = try #require(underlying as? BackendError)
                Self.assertBackendErrorMetadata(backendErr, expectedCode: 401, expectedStatus: .unauthenticated)
            }
            await forgedAI.disconnect()
            await forgedApp.delete()

            // 3. Valid App Check app for safety blocks, wire RPC errors, and limited-use streaming
            AppCheck.setAppCheckProviderFactory(AppCheckDebugProviderFactory())
            let validName = "live-swift-ai-errors-\(UUID().uuidString)"
            FirebaseApp.configure(name: validName, options: Self.makeOptions())
            let validApp = try #require(FirebaseApp.app(name: validName))
            validApp.useEmulator(withHost: endpoint.host, port: endpoint.port)
            let validAppCheck = try #require(AppCheck.appCheck(app: validApp))
            AppCheck.setAppCheckProviderFactory(previousFactory)
            _ = try await validAppCheck.token(forcingRefresh: false)

            let ai = FirebaseAI.firebaseAI(app: validApp, backend: .googleAI())
            let model = ai.generativeModel(modelName: "gemini-2.5-flash")

            // Streaming safety finishReason -> responseStoppedEarly(.safety)
            do {
                for try await _ in try model.generateContentStream("LIVE_STREAM_SAFETY_FILTER") {}
                Issue.record("Expected streaming safety responseStoppedEarly")
            } catch let GenerateContentError.responseStoppedEarly(reason, stoppedRes) {
                #expect(reason == .safety)
                #expect(stoppedRes.candidates.first?.finishMessage == "Stream candidate filtered")
            }

            // Unary recitation finishReason -> responseStoppedEarly(.recitation)
            do {
                _ = try await model.generateContent("LIVE_RECITATION_BLOCK_UNARY")
                Issue.record("Expected unary recitation responseStoppedEarly")
            } catch let GenerateContentError.responseStoppedEarly(reason, stoppedRes) {
                #expect(reason == .recitation)
                #expect(stoppedRes.candidates.first?.finishMessage == "Candidate stopped for recitation")
            }

            // Unary + streaming BackendError + RPCStatus + ErrorInfo details + CustomNSError metadata
            do {
                _ = try await model.generateContent("LIVE_ERR_QUOTA_UNARY")
                Issue.record("Expected unary 429 RESOURCE_EXHAUSTED BackendError")
            } catch let GenerateContentError.internalError(underlying) {
                let backendErr = try #require(underlying as? BackendError)
                Self.assertBackendErrorMetadata(backendErr, expectedCode: 429, expectedStatus: .resourceExhausted)
                #expect(backendErr.message == "Resource has been exhausted.")
            }

            do {
                for try await _ in try model.generateContentStream("LIVE_ERR_QUOTA_STREAM") {}
                Issue.record("Expected stream 429 RESOURCE_EXHAUSTED BackendError")
            } catch let GenerateContentError.internalError(underlying) {
                let backendErr = try #require(underlying as? BackendError)
                Self.assertBackendErrorMetadata(backendErr, expectedCode: 429, expectedStatus: .resourceExhausted)
                #expect(backendErr.message == "Stream quota exceeded.")
            }

            do {
                _ = try await model.generateContent("LIVE_ERR_ERROR_INFO_UNARY")
                Issue.record("Expected unary 400 INVALID_ARGUMENT BackendError")
            } catch let GenerateContentError.internalError(underlying) {
                let backendErr = try #require(underlying as? BackendError)
                Self.assertBackendErrorMetadata(backendErr, expectedCode: 400, expectedStatus: .invalidArgument)
                #expect(backendErr.details.first?["reason"] == .string("API_KEY_INVALID"))
            }

            do {
                for try await _ in try model.generateContentStream("LIVE_ERR_ERROR_INFO_STREAM") {}
                Issue.record("Expected stream 403 PERMISSION_DENIED BackendError")
            } catch let GenerateContentError.internalError(underlying) {
                let backendErr = try #require(underlying as? BackendError)
                Self.assertBackendErrorMetadata(backendErr, expectedCode: 403, expectedStatus: .permissionDenied)
                #expect(backendErr.details.first?["reason"] == .string("SERVICE_DISABLED"))
            }

            // Limited-use App Check tokens minted fresh on consecutive streaming calls
            let limitedAI = FirebaseAI.firebaseAI(
                app: validApp,
                backend: .googleAI(),
                useLimitedUseAppCheckTokens: true
            )
            let limitedModel = limitedAI.generativeModel(modelName: "gemini-2.5-flash")

            var stream1Pieces: [String] = []
            for try await chunk in try limitedModel.generateContentStream("LIVE_LIMITED_STREAM_1") {
                if let piece = chunk.text { stream1Pieces.append(piece) }
            }
            #expect(stream1Pieces == ["Limited ", "stream 1!"])

            var stream2Pieces: [String] = []
            for try await chunk in try limitedModel.generateContentStream("LIVE_LIMITED_STREAM_2") {
                if let piece = chunk.text { stream2Pieces.append(piece) }
            }
            #expect(stream2Pieces == ["Limited ", "stream 2!"])

            await limitedAI.disconnect()
            await ai.disconnect()
            await validApp.delete()
        }
    }
}
