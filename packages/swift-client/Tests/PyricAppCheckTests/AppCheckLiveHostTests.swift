import Foundation
import Testing
import PyricAppCheck
import PyricFirestore
import FirebaseAuth
import PyricDatabase

private final class LiveNotificationRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var tokens: [String] = []

    func record(_ token: String) {
        lock.lock()
        tokens.append(token)
        lock.unlock()
    }

    func snapshot() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return tokens
    }
}

@Suite("PyricAppCheck Live-Host Suite", .serialized)
struct AppCheckLiveHostTests {
    private static let projectId = "demo-swift-appcheck"
    private static let primaryIosAppId = "1:424242424242:ios:swiftliveapp"
    private static let sharedServicesIosAppId = "1:424242424242:ios:sharedservices"

    private func decodeBase64UrlSegment(_ segment: String) throws -> [String: Any] {
        var padded = segment
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let remainder = padded.count % 4
        if remainder != 0 {
            padded += String(repeating: "=", count: 4 - remainder)
        }
        let data = try #require(Data(base64Encoded: padded))
        let json = try JSONSerialization.jsonObject(with: data)
        return try #require(json as? [String: Any])
    }

    private func decodeJwtHeader(_ jwt: String) throws -> [String: Any] {
        let parts = jwt.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        #expect(parts.count == 3)
        return try decodeBase64UrlSegment(parts[0])
    }

    private func decodeJwtPayload(_ jwt: String) throws -> [String: Any] {
        let parts = jwt.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        #expect(parts.count == 3)
        return try decodeBase64UrlSegment(parts[1])
    }

    @Test("Mints RS256 App Check JWTs with Debug, AppAttest, and DeviceCheck providers over live WebSocket")
    func mintsRealSandboxAppCheckJwtsOverLiveWebSocket() async throws {
        guard let rawBridgeUrl = ProcessInfo.processInfo.environment["PYRIC_LIVE_APPCHECK_BRIDGE_URL"],
              !rawBridgeUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return
        }
        let parsedUrl = try #require(URL(string: rawBridgeUrl.trimmingCharacters(in: .whitespacesAndNewlines)))
        let host = try #require(parsedUrl.host)
        let port = try #require(parsedUrl.port)

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            AppCheck.reset()
            Auth.reset()
            Database.reset()
            Firestore.reset()
            FirebaseApp.resetAppsForTesting()
            defer {
                AppCheck.reset()
                Auth.reset()
                Database.reset()
                Firestore.reset()
                FirebaseApp.resetAppsForTesting()
            }

            AppCheck.setAppCheckProviderFactory(AppCheckDebugProviderFactory())
        let options = FirebaseOptions(
            projectID: Self.projectId,
            databaseURL: "https://\(Self.projectId)-default-rtdb.firebaseio.com",
            apiKey: "sandbox-api-key",
            googleAppID: Self.primaryIosAppId
        )
        FirebaseApp.configure(name: "live-swift-appcheck-primary", options: options)
        let app = try #require(FirebaseApp.app(name: "live-swift-appcheck-primary"))
        let bridge = app.useEmulator(withHost: host, port: port)

        let appCheck = try #require(AppCheck.appCheck(app: app))
        let recorder = LiveNotificationRecorder()
        let observer = NotificationCenter.default.addObserver(
            forName: .AppCheckTokenDidChange,
            object: appCheck,
            queue: nil
        ) { notification in
            if let jwt = notification.userInfo?[AppCheckTokenNotificationKey] as? String {
                recorder.record(jwt)
            }
        }
        defer { NotificationCenter.default.removeObserver(observer) }

        appCheck.isTokenAutoRefreshEnabled = false
        #expect(appCheck.isTokenAutoRefreshEnabled == false)
        appCheck.isTokenAutoRefreshEnabled = true
        #expect(appCheck.isTokenAutoRefreshEnabled == true)

        let beforeMintMs = Int64((Date().timeIntervalSince1970 * 1000.0).rounded())
        let firstToken = try await appCheck.token(forcingRefresh: false)
        #expect(!firstToken.token.isEmpty)
        #expect(firstToken.expireTimeMillis >= beforeMintMs + 3_300_000)
        #expect(firstToken.expireTimeMillis <= beforeMintMs + 3_900_000)

        let header1 = try decodeJwtHeader(firstToken.token)
        #expect(header1["alg"] as? String == "RS256")
        #expect(header1["typ"] as? String == "JWT")

        let claims1 = try decodeJwtPayload(firstToken.token)
        #expect(claims1["sub"] as? String == Self.primaryIosAppId)
        let aud1 = try #require(claims1["aud"] as? [String])
        #expect(aud1.contains("projects/424242424242"))
        #expect(aud1.contains("projects/\(Self.projectId)"))
        #expect(claims1["iss"] as? String == "https://firebaseappcheck.googleapis.com/424242424242")

        // Non-forced read returns the cached token without posting a second notification.
        let cachedToken = try await appCheck.token(forcingRefresh: false)
        #expect(cachedToken.token == firstToken.token)
        #expect(recorder.snapshot() == [firstToken.token])

        // Forced refresh mints a fresh RS256 JWT with distinct jti and posts AppCheckTokenDidChange.
        let refreshedToken = try await appCheck.token(forcingRefresh: true)
        #expect(refreshedToken.token != firstToken.token)
        let claims2 = try decodeJwtPayload(refreshedToken.token)
        #expect(claims2["jti"] as? String != claims1["jti"] as? String)
        #expect(recorder.snapshot() == [firstToken.token, refreshedToken.token])

        // Limited-use token has ~5-minute TTL and preserves the cached standard token.
        let beforeLimitedMs = Int64((Date().timeIntervalSince1970 * 1000.0).rounded())
        let limitedToken = try await appCheck.limitedUseToken()
        #expect(limitedToken.token != refreshedToken.token)
        #expect(limitedToken.expireTimeMillis >= beforeLimitedMs + 240_000)
        #expect(limitedToken.expireTimeMillis <= beforeLimitedMs + 360_000)
        let stillCached = try await appCheck.token(forcingRefresh: false)
        #expect(stillCached.token == refreshedToken.token)
        #expect(recorder.snapshot() == [firstToken.token, refreshedToken.token])

        // Direct AppAttestProvider and DeviceCheckProvider mint RS256 tokens for the same app.
        let appAttest = try #require(AppAttestProvider(app: app))
        let attestToken = try await appAttest.getToken()
        #expect(try decodeJwtPayload(attestToken.token)["sub"] as? String == Self.primaryIosAppId)

        let deviceCheck = try #require(DeviceCheckProvider(app: app))
        let deviceToken = try await deviceCheck.getToken()
        #expect(try decodeJwtPayload(deviceToken.token)["sub"] as? String == Self.primaryIosAppId)

        // opWithAppCheck attaches the cached App Check JWT on AI requests to the hosted worker.
        let aiReply = try await bridge.opWithAppCheck(
            app: app,
            method: "ai.generateContent",
            params: [
                "model": .string("gemini-2.5-flash"),
                "request": .dictionary([
                    "contents": .array([
                        .dictionary([
                            "role": .string("user"),
                            "parts": .array([.dictionary(["text": .string("hello from swift")])])
                        ])
                    ])
                ])
            ]
        )
        #expect(aiReply != .null)

        await app.delete()
        }
    }

    @Test("Shared FirebaseApp services and AppAttestProviderFactory interoperate over live WebSocket")
    func sharedFirebaseAppServicesInteroperateWithAppCheck() async throws {
        guard let rawBridgeUrl = ProcessInfo.processInfo.environment["PYRIC_LIVE_APPCHECK_BRIDGE_URL"],
              !rawBridgeUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return
        }
        let parsedUrl = try #require(URL(string: rawBridgeUrl.trimmingCharacters(in: .whitespacesAndNewlines)))
        let host = try #require(parsedUrl.host)
        let port = try #require(parsedUrl.port)

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            AppCheck.reset()
            Auth.reset()
            Database.reset()
            Firestore.reset()
            FirebaseApp.resetAppsForTesting()
            defer {
                AppCheck.reset()
                Auth.reset()
                Database.reset()
                Firestore.reset()
                FirebaseApp.resetAppsForTesting()
            }

            AppCheck.setAppCheckProviderFactory(AppAttestProviderFactory())
        let options = FirebaseOptions(
            projectID: Self.projectId,
            databaseURL: "https://\(Self.projectId)-default-rtdb.firebaseio.com",
            apiKey: "sandbox-api-key",
            googleAppID: Self.sharedServicesIosAppId
        )
        FirebaseApp.configure(name: "live-swift-appcheck-shared", options: options)
        let app = try #require(FirebaseApp.app(name: "live-swift-appcheck-shared"))
        let bridge = app.useEmulator(withHost: host, port: port)

        let appCheck = try #require(AppCheck.appCheck(app: app))
        let minted = try await appCheck.token(forcingRefresh: false)
        #expect(try decodeJwtPayload(minted.token)["sub"] as? String == Self.sharedServicesIosAppId)

        let auth = Auth.auth(app: app)
        let firestore = Firestore.firestore(app: app)
        let database = Database.database(app: app)

        let authResult = try await auth.createUser(
            withEmail: "swift-member@example.com",
            password: "LiveSwiftAppCheck!123"
        )
        let uid = authResult.user.uid
        #expect(!uid.isEmpty)

        try await firestore.document("items/swift-item-1").setData([
            "ownerUid": uid,
            "title": "swift-verified-item"
        ])
        let snap = try await firestore.document("items/swift-item-1").getDocument()
        #expect(snap.exists == true)
        #expect(snap.data()?["title"] as? String == "swift-verified-item")

        try await database.reference(withPath: "users/\(uid)/profile").setValue([
            "displayName": "Swift AppCheck Member"
        ])
        let rtdbSnap = try await database.reference(withPath: "users/\(uid)/profile/displayName").getData()
        #expect(rtdbSnap.value as? String == "Swift AppCheck Member")

        // Attach the shared app's App Check JWT explicitly onto a gated AI call on the same connection.
        _ = try await bridge.opWithAppCheck(
            app: app,
            method: "ai.generateContent",
            params: [
                "model": .string("gemini-2.5-flash"),
                "request": .dictionary([
                    "contents": .array([
                        .dictionary([
                            "role": .string("user"),
                            "parts": .array([.dictionary(["text": .string("shared check")])])
                        ])
                    ])
                ])
            ]
        )

        await app.delete()
        }
    }

    @Test("Unconfigured providers, live host bridge failures, and custom provider errors map to AppCheckErrorCode")
    func unconfiguredProvidersAndLiveHostBridgeFailuresMapToAppCheckErrorCode() async throws {
        guard let rawBridgeUrl = ProcessInfo.processInfo.environment["PYRIC_LIVE_APPCHECK_BRIDGE_URL"],
              !rawBridgeUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return
        }
        let parsedUrl = try #require(URL(string: rawBridgeUrl.trimmingCharacters(in: .whitespacesAndNewlines)))
        let host = try #require(parsedUrl.host)
        let port = try #require(parsedUrl.port)

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            AppCheck.reset()
            Auth.reset()
            Database.reset()
            Firestore.reset()
            FirebaseApp.resetAppsForTesting()
            defer {
                AppCheck.reset()
                Auth.reset()
                Database.reset()
                Firestore.reset()
                FirebaseApp.resetAppsForTesting()
            }

            // 1. Unconfigured provider factory -> AppCheck.appCheck() surfaces .invalidConfiguration
            AppCheck.setAppCheckProviderFactory(nil)
            FirebaseApp.configure(
                options: FirebaseOptions(
                    projectID: Self.projectId,
                    googleAppID: Self.primaryIosAppId
                )
            )
            let unconfiguredDefault = AppCheck.appCheck()

            var matchedAsyncStd = false
            do {
                _ = try await unconfiguredDefault.token(forcingRefresh: false)
            } catch AppCheckErrorCode.invalidConfiguration {
                matchedAsyncStd = true
            }
            #expect(matchedAsyncStd == true)

            var matchedAsyncLimited = false
            do {
                _ = try await unconfiguredDefault.limitedUseToken()
            } catch AppCheckErrorCode.invalidConfiguration {
                matchedAsyncLimited = true
            }
            #expect(matchedAsyncLimited == true)

            let completionStdErr: Error = try await withCheckedThrowingContinuation { cont in
                unconfiguredDefault.token(forcingRefresh: false) { token, error in
                    if let token {
                        cont.resume(throwing: NSError(domain: "UnexpectedSuccess", code: 1, userInfo: ["token": token.token]))
                    } else if let error {
                        cont.resume(returning: error)
                    }
                }
            }
            let completionStdNs = completionStdErr as NSError
            #expect(completionStdNs.domain == AppCheckErrorDomain)
            #expect(completionStdNs.code == AppCheckErrorCode.invalidConfiguration.rawValue)
            var matchedCompletionPattern = false
            if case AppCheckErrorCode.invalidConfiguration = completionStdErr {
                matchedCompletionPattern = true
            }
            #expect(matchedCompletionPattern == true)

            // 2. Live host bridge error responses map to all AppCheckErrorCode cases
            let faultCases: [(projectId: String, expected: AppCheckErrorCode, expectedMessagePart: String)] = [
                ("demo-fault-appcheck-throttled", .unknown, "Too many attestation attempts."),
                ("demo-fault-appcheck-unreachable", .serverUnreachable, "App Check backend unavailable."),
                ("demo-fault-appcheck-invalid-config", .invalidConfiguration, "Invalid App Check project configuration."),
                ("demo-fault-appcheck-keychain", .keychain, "Keychain store locked."),
                ("demo-fault-appcheck-unsupported", .unsupported, "Attestation provider unsupported on host."),
            ]

            AppCheck.setAppCheckProviderFactory(AppCheckDebugProviderFactory())
            for (idx, fault) in faultCases.enumerated() {
                let appName = "live-swift-appcheck-fault-\(idx)"
                FirebaseApp.configure(
                    name: appName,
                    options: FirebaseOptions(
                        projectID: fault.projectId,
                        apiKey: "sandbox-api-key",
                        googleAppID: "1:424242424242:ios:fault\(idx)"
                    )
                )
                let faultApp = try #require(FirebaseApp.app(name: appName))
                _ = faultApp.useEmulator(withHost: host, port: port)
                let faultCheck = try #require(AppCheck.appCheck(app: faultApp))

                do {
                    _ = try await faultCheck.token(forcingRefresh: false)
                    Issue.record("Expected AppCheckErrorCode.\(fault.expected) for \(fault.projectId)")
                } catch let err {
                    var matched = false
                    if case fault.expected = err {
                        matched = true
                    }
                    #expect(matched == true)
                    let nsErr = err as NSError
                    #expect(nsErr.domain == AppCheckErrorDomain)
                    #expect(nsErr.code == fault.expected.rawValue)
                    #expect(nsErr.localizedDescription.contains(fault.expectedMessagePart))
                }

                do {
                    _ = try await faultCheck.limitedUseToken()
                    Issue.record("Expected limitedUseToken AppCheckErrorCode.\(fault.expected) for \(fault.projectId)")
                } catch let err {
                    var matched = false
                    if case fault.expected = err {
                        matched = true
                    }
                    #expect(matched == true)
                    let nsErr = err as NSError
                    #expect(nsErr.domain == AppCheckErrorDomain)
                    #expect(nsErr.code == fault.expected.rawValue)
                }

                await faultApp.delete()
            }

            // 3. Unreachable WebSocket bridge endpoint -> .serverUnreachable
            let closedUrlString = ProcessInfo.processInfo.environment["PYRIC_LIVE_APPCHECK_CLOSED_URL"]
                ?? "ws://127.0.0.1:1/__pyric/sandbox"
            let closedUrl = try #require(URL(string: closedUrlString))
            let unreachableBridge = PyricBridgeClient(
                endpoint: closedUrl,
                retryInitialConnection: false,
                attachTimeout: 1.5
            )
            let unreachableApp = FirebaseApp(
                name: "live-swift-appcheck-unreachable-port",
                options: FirebaseOptions(
                    projectID: Self.projectId,
                    googleAppID: "1:424242424242:ios:unreachable"
                )
            )
            AppCheck.setAppCheckProviderFactory(AppAttestProviderFactory())
            let unreachableCheck = AppCheck.appCheck(app: unreachableApp, bridgeClient: unreachableBridge)

            var matchedUnreachableStd = false
            do {
                _ = try await unreachableCheck.token(forcingRefresh: false)
            } catch AppCheckErrorCode.serverUnreachable {
                matchedUnreachableStd = true
            } catch let err {
                let ns = err as NSError
                #expect(ns.domain == AppCheckErrorDomain)
                #expect(ns.code == AppCheckErrorCode.serverUnreachable.rawValue)
                matchedUnreachableStd = ns.code == AppCheckErrorCode.serverUnreachable.rawValue
            }
            #expect(matchedUnreachableStd == true)

            var matchedUnreachableLimited = false
            do {
                _ = try await unreachableCheck.limitedUseToken()
            } catch AppCheckErrorCode.serverUnreachable {
                matchedUnreachableLimited = true
            }
            #expect(matchedUnreachableLimited == true)
            await unreachableBridge.disconnect()

            // 4. Custom AppCheckProvider throwing NSError(domain: AppCheckErrorDomain) or generic Error
            final class ErrorInjectingProvider: NSObject, AppCheckProvider, @unchecked Sendable {
                let error: Error
                init(_ error: Error) { self.error = error }
                func getToken(completion handler: @escaping @Sendable (AppCheckToken?, Error?) -> Void) {
                    handler(nil, error)
                }
            }
            final class ErrorInjectingFactory: NSObject, AppCheckProviderFactory, @unchecked Sendable {
                let error: Error
                init(_ error: Error) { self.error = error }
                func createProvider(with app: FirebaseApp) -> (any AppCheckProvider)? {
                    ErrorInjectingProvider(error)
                }
            }

            let customApp = FirebaseApp(
                name: "live-swift-appcheck-custom-err",
                options: FirebaseOptions(
                    projectID: Self.projectId,
                    googleAppID: "1:424242424242:ios:customerr"
                )
            )
            let keychainCheck = AppCheck.createForTesting(
                app: customApp,
                providerFactory: ErrorInjectingFactory(
                    NSError(
                        domain: AppCheckErrorDomain,
                        code: AppCheckErrorCode.keychain.rawValue,
                        userInfo: [NSLocalizedDescriptionKey: "Keychain unavailable"]
                    )
                )
            )
            var matchedKeychain = false
            do {
                _ = try await keychainCheck.token(forcingRefresh: false)
            } catch AppCheckErrorCode.keychain {
                matchedKeychain = true
            }
            #expect(matchedKeychain == true)

            let genericCheck = AppCheck.createForTesting(
                app: customApp,
                providerFactory: ErrorInjectingFactory(
                    NSError(
                        domain: "CustomAttestError",
                        code: 99,
                        userInfo: [NSLocalizedDescriptionKey: "Attestation subsystem failed"]
                    )
                )
            )
            do {
                _ = try await genericCheck.token(forcingRefresh: false)
                Issue.record("Expected AppCheckErrorCode.unknown")
            } catch let err {
                var matchedUnknown = false
                if case AppCheckErrorCode.unknown = err {
                    matchedUnknown = true
                }
                #expect(matchedUnknown == true)
                let nsErr = err as NSError
                #expect(nsErr.domain == AppCheckErrorDomain)
                #expect(nsErr.code == AppCheckErrorCode.unknown.rawValue)
            }
        }
    }
}
