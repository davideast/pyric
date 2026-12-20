import Foundation
import Testing
import PyricAppCheck
import PyricFirestore
import FirebaseAuth
import PyricDatabase

private final class LiveCallCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var standardCalls = 0
    private var limitedCalls = 0

    @discardableResult
    func incrementStandard() -> Int {
        lock.lock()
        defer { lock.unlock() }
        standardCalls += 1
        return standardCalls
    }

    @discardableResult
    func incrementLimited() -> Int {
        lock.lock()
        defer { lock.unlock() }
        limitedCalls += 1
        return limitedCalls
    }

    func counts() -> (standard: Int, limited: Int) {
        lock.lock()
        defer { lock.unlock() }
        return (standardCalls, limitedCalls)
    }
}

private struct UncheckedCompletionBox: @unchecked Sendable {
    let call: (AppCheckToken?, Error?) -> Void
}

// Intentionally omits `Sendable` and `@Sendable` on `completion`, and omits
// `getLimitedUseToken(completion:)` to verify fallback to `getToken(completion:)`.
private final class LiveCustomFallbackProvider: NSObject, AppCheckProvider {
    private let app: FirebaseApp
    private let counter: LiveCallCounter

    init(app: FirebaseApp, counter: LiveCallCounter) {
        self.app = app
        self.counter = counter
    }

    func getToken(completion handler: @escaping (AppCheckToken?, Error?) -> Void) {
        _ = counter.incrementStandard()
        let app = self.app
        let bridge = app.sharedBridgeClient()
        let appId = app.options.googleAppID
        let projectId = app.options.projectID
        let box = UncheckedCompletionBox(call: handler)
        Task {
            do {
                let minted = try await bridge.appCheckGetToken(
                    appId: appId,
                    projectId: projectId,
                    provider: "custom-fallback",
                    forcingRefresh: true
                )
                box.call(minted, nil)
            } catch {
                box.call(nil, error)
            }
        }
    }
}

private final class LiveCustomFallbackFactory: NSObject, AppCheckProviderFactory {
    private let counter: LiveCallCounter

    init(counter: LiveCallCounter) {
        self.counter = counter
    }

    func createProvider(with app: FirebaseApp) -> (any AppCheckProvider)? {
        if app.name == "live-custom-nil-app" {
            return nil
        }
        return LiveCustomFallbackProvider(app: app, counter: counter)
    }
}

private final class LiveCustomOverridingProvider: NSObject, AppCheckProvider {
    private let app: FirebaseApp
    private let counter: LiveCallCounter

    init(app: FirebaseApp, counter: LiveCallCounter) {
        self.app = app
        self.counter = counter
    }

    func getToken(completion handler: @escaping (AppCheckToken?, Error?) -> Void) {
        _ = counter.incrementStandard()
        let bridge = app.sharedBridgeClient()
        let appId = app.options.googleAppID
        let projectId = app.options.projectID
        let box = UncheckedCompletionBox(call: handler)
        Task {
            do {
                let minted = try await bridge.appCheckGetToken(
                    appId: appId,
                    projectId: projectId,
                    provider: "custom-override",
                    forcingRefresh: true
                )
                box.call(minted, nil)
            } catch {
                box.call(nil, error)
            }
        }
    }

    func getLimitedUseToken(completion handler: @escaping (AppCheckToken?, Error?) -> Void) {
        _ = counter.incrementLimited()
        let bridge = app.sharedBridgeClient()
        let appId = app.options.googleAppID
        let projectId = app.options.projectID
        let box = UncheckedCompletionBox(call: handler)
        Task {
            do {
                let minted = try await bridge.appCheckGetLimitedUseToken(
                    appId: appId,
                    projectId: projectId,
                    provider: "custom-override"
                )
                box.call(minted, nil)
            } catch {
                box.call(nil, error)
            }
        }
    }
}

private final class LiveCustomOverridingFactory: NSObject, AppCheckProviderFactory {
    private let counter: LiveCallCounter

    init(counter: LiveCallCounter) {
        self.counter = counter
    }

    func createProvider(with app: FirebaseApp) -> (any AppCheckProvider)? {
        LiveCustomOverridingProvider(app: app, counter: counter)
    }
}

@Suite("PyricAppCheck Providers & Scoping Live-Host Suite", .serialized)
struct AppCheckProvidersAndScopingLiveHostTests {
    private static let projectId = "demo-swift-appcheck"
    private static let primaryIosAppId = "1:424242424242:ios:swiftliveapp"

    private func bridgeEndpointFromEnv() throws -> (host: String, port: Int)? {
        guard let rawBridgeUrl = ProcessInfo.processInfo.environment["PYRIC_LIVE_APPCHECK_BRIDGE_URL"],
              !rawBridgeUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return nil
        }
        let parsedUrl = try #require(URL(string: rawBridgeUrl.trimmingCharacters(in: .whitespacesAndNewlines)))
        let host = try #require(parsedUrl.host)
        let port = try #require(parsedUrl.port)
        return (host: host, port: port)
    }

    @Test("Non-Sendable custom AppCheckProvider bridges async getToken() and falls back getLimitedUseToken() over live WebSocket")
    func customNonSendableProviderBridgesAsyncAndLimitedUseOverLiveHost() async throws {
        guard let endpoint = try bridgeEndpointFromEnv() else {
            return
        }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            AppCheck.reset()
            FirebaseApp.resetAppsForTesting()
            defer {
                AppCheck.reset()
                FirebaseApp.resetAppsForTesting()
            }

            let counter = LiveCallCounter()
            let factory = LiveCustomFallbackFactory(counter: counter)
            AppCheck.setAppCheckProviderFactory(factory)
            #expect(AppCheck.providerFactory === factory)

            let options = FirebaseOptions(
                projectID: Self.projectId,
                apiKey: "sandbox-api-key",
                googleAppID: Self.primaryIosAppId
            )
            FirebaseApp.configure(name: "live-custom-fallback", options: options)
            let app = try #require(FirebaseApp.app(name: "live-custom-fallback"))
            let bridge = app.useEmulator(withHost: endpoint.host, port: endpoint.port)

            let nilApp = FirebaseApp(name: "live-custom-nil-app", options: options)
            #expect(AppCheck.appCheck(app: nilApp) == nil)

            let appCheck = try #require(AppCheck.appCheck(app: app))
            let directProvider = try #require(factory.createProvider(with: app))
            let directStd = try await directProvider.getToken()
            #expect(!directStd.token.isEmpty)
            let directLimitedFallback = try await directProvider.getLimitedUseToken()
            #expect(directLimitedFallback.token != directStd.token)
            #expect(counter.counts().standard == 2)

            let cachedBeforeLimited = try await appCheck.token(forcingRefresh: false)
            #expect(counter.counts().standard == 3)
            let limitedViaAppCheck = try await appCheck.limitedUseToken()
            #expect(limitedViaAppCheck.token != cachedBeforeLimited.token)
            #expect(counter.counts().standard == 4)
            let stillCached = try await appCheck.token(forcingRefresh: false)
            #expect(stillCached.token == cachedBeforeLimited.token)
            #expect(counter.counts().standard == 4)

            let aiReply = try await bridge.opWithAppCheck(
                app: app,
                method: "ai.generateContent",
                params: [
                    "model": .string("gemini-2.5-flash"),
                    "request": .dictionary([
                        "contents": .array([
                            .dictionary([
                                "role": .string("user"),
                                "parts": .array([.dictionary(["text": .string("custom provider check")])])
                            ])
                        ])
                    ])
                ]
            )
            #expect(aiReply != .null)

            // Overridden getLimitedUseToken(completion:) routes directly without falling back to getToken(completion:).
            let overrideCounter = LiveCallCounter()
            let overrideFactory = LiveCustomOverridingFactory(counter: overrideCounter)
            AppCheck.setAppCheckProviderFactory(overrideFactory)
            FirebaseApp.configure(name: "live-custom-override", options: options)
            let overrideApp = try #require(FirebaseApp.app(name: "live-custom-override"))
            _ = overrideApp.useEmulator(withHost: endpoint.host, port: endpoint.port)
            let overrideCheck = try #require(AppCheck.appCheck(app: overrideApp))
            let beforeLimitedMs = Int64((Date().timeIntervalSince1970 * 1000.0).rounded())
            let overrideLimited = try await overrideCheck.limitedUseToken()
            #expect(!overrideLimited.token.isEmpty)
            #expect(overrideLimited.expireTimeMillis <= beforeLimitedMs + 360_000)
            #expect(overrideCounter.counts().standard == 0)
            #expect(overrideCounter.counts().limited == 1)

            await app.delete()
            await overrideApp.delete()
        }
    }

    @Test("AppCheckDebugProvider resolves stable per-app UUID and env precedence and mints over live WebSocket")
    func debugProviderResolvesTokensAndMintsOverLiveHost() async throws {
        guard let endpoint = try bridgeEndpointFromEnv() else {
            return
        }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            AppCheck.reset()
            FirebaseApp.resetAppsForTesting()
            defer {
                AppCheck.reset()
                FirebaseApp.resetAppsForTesting()
            }

            let options = FirebaseOptions(
                projectID: Self.projectId,
                apiKey: "sandbox-api-key",
                googleAppID: Self.primaryIosAppId
            )
            FirebaseApp.configure(name: "live-debug-alpha", options: options)
            FirebaseApp.configure(name: "live-debug-beta", options: options)
            let appAlpha = try #require(FirebaseApp.app(name: "live-debug-alpha"))
            let appBeta = try #require(FirebaseApp.app(name: "live-debug-beta"))
            _ = appAlpha.useEmulator(withHost: endpoint.host, port: endpoint.port)

            let alpha1 = try #require(AppCheckDebugProvider(app: appAlpha))
            let alpha2 = try #require(AppCheckDebugProvider(app: appAlpha))
            let beta = try #require(AppCheckDebugProvider(app: appBeta))

            let tokenAlpha1 = alpha1.localDebugToken()
            let tokenAlpha2 = alpha2.localDebugToken()
            let tokenBeta = beta.localDebugToken()
            #expect(UUID(uuidString: tokenAlpha1) != nil)
            #expect(UUID(uuidString: tokenBeta) != nil)
            #expect(tokenAlpha1 == tokenAlpha2)
            #expect(tokenAlpha1 != tokenBeta)
            #expect(alpha1.currentDebugToken() == tokenAlpha1)

            let minted = try await alpha1.getToken()
            #expect(!minted.token.isEmpty)

            await appAlpha.delete()
            await appBeta.delete()
        }
    }

    @Test("AppCheck scopes singletons per FirebaseApp, tracks useEmulator updates, and disposes on reset or app deletion")
    func instanceScopingEmulatorUpdatesAndDeletionDisposalOverLiveHost() async throws {
        guard let endpoint = try bridgeEndpointFromEnv() else {
            return
        }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            AppCheck.reset()
            FirebaseApp.resetAppsForTesting()
            defer {
                AppCheck.reset()
                FirebaseApp.resetAppsForTesting()
            }

            AppCheck.setAppCheckProviderFactory(AppCheckDebugProviderFactory())
            let options = FirebaseOptions(
                projectID: Self.projectId,
                apiKey: "sandbox-api-key",
                googleAppID: Self.primaryIosAppId
            )
            FirebaseApp.configure(options: options)
            let defaultApp = try #require(FirebaseApp.app())
            let defaultCheck = AppCheck.appCheck()
            #expect(defaultCheck === AppCheck.appCheck(app: defaultApp))

            // Instantiate AppCheck BEFORE useEmulator to verify dynamic bridge observer updates.
            FirebaseApp.configure(name: "live-late-emulator", options: options)
            let lateApp = try #require(FirebaseApp.app(name: "live-late-emulator"))
            let lateCheck = try #require(AppCheck.appCheck(app: lateApp))
            #expect(lateCheck !== defaultCheck)

            let lateBridge = lateApp.useEmulator(withHost: endpoint.host, port: endpoint.port)
            #expect(lateCheck.bridgeClient === lateBridge)
            let mintedViaUpdatedBridge = try await lateCheck.token(forcingRefresh: false)
            #expect(!mintedViaUpdatedBridge.token.isEmpty)

            let aiReply = try await lateBridge.opWithAppCheck(
                app: lateApp,
                method: "ai.generateContent",
                params: [
                    "model": .string("gemini-2.5-flash"),
                    "request": .dictionary([
                        "contents": .array([
                            .dictionary([
                                "role": .string("user"),
                                "parts": .array([.dictionary(["text": .string("late emulator check")])])
                            ])
                        ])
                    ])
                ]
            )
            #expect(aiReply != .null)

            // Deleting the FirebaseApp disposes its AppCheck instance cleanly.
            await lateApp.delete()
            var threwAfterAppDelete = false
            do {
                _ = try await lateCheck.token(forcingRefresh: false)
            } catch AppCheckErrorCode.invalidConfiguration {
                threwAfterAppDelete = true
            }
            #expect(threwAfterAppDelete == true)

            FirebaseApp.configure(name: "live-late-emulator", options: options)
            let recreatedApp = try #require(FirebaseApp.app(name: "live-late-emulator"))
            _ = recreatedApp.useEmulator(withHost: endpoint.host, port: endpoint.port)
            let recreatedCheck = try #require(AppCheck.appCheck(app: recreatedApp))
            #expect(recreatedCheck !== lateCheck)
            let recreatedToken = try await recreatedCheck.token(forcingRefresh: false)
            #expect(!recreatedToken.token.isEmpty)

            // AppCheck.reset() disposes existing instances and restores DeviceCheckProviderFactory.
            AppCheck.reset()
            #expect(AppCheck.providerFactory is DeviceCheckProviderFactory)
            var threwAfterReset = false
            do {
                _ = try await recreatedCheck.token(forcingRefresh: false)
            } catch AppCheckErrorCode.invalidConfiguration {
                threwAfterReset = true
            }
            #expect(threwAfterReset == true)
        }
    }

    @Test("AppCheck defaults to DeviceCheckProviderFactory and returns nil from appCheck(app:) when factory is nil")
    func providerFactoryRegistrationAndDefaultsOverLiveHost() async throws {
        guard let endpoint = try bridgeEndpointFromEnv() else {
            return
        }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            AppCheck.reset()
            FirebaseApp.resetAppsForTesting()
            defer {
                AppCheck.reset()
                FirebaseApp.resetAppsForTesting()
            }

            #expect(AppCheck.providerFactory is DeviceCheckProviderFactory)
            let options = FirebaseOptions(
                projectID: Self.projectId,
                apiKey: "sandbox-api-key",
                googleAppID: Self.primaryIosAppId
            )
            FirebaseApp.configure(name: "live-default-factory", options: options)
            let defaultFactoryApp = try #require(FirebaseApp.app(name: "live-default-factory"))
            _ = defaultFactoryApp.useEmulator(withHost: endpoint.host, port: endpoint.port)

            let defaultFactoryCheck = try #require(AppCheck.appCheck(app: defaultFactoryApp))
            let deviceToken = try await defaultFactoryCheck.token(forcingRefresh: false)
            #expect(!deviceToken.token.isEmpty)

            AppCheck.setAppCheckProviderFactory(nil)
            #expect(AppCheck.providerFactory == nil)
            FirebaseApp.configure(name: "live-nil-factory", options: options)
            let nilFactoryApp = try #require(FirebaseApp.app(name: "live-nil-factory"))
            #expect(AppCheck.appCheck(app: nilFactoryApp) == nil)

            await defaultFactoryApp.delete()
            await nilFactoryApp.delete()
        }
    }

    @Test("AppCheckDebugProvider resolves process environment AppCheckDebugToken ahead of FIRAAppCheckDebugToken")
    func debugProviderProcessEnvironmentResolution() async throws {
        guard let expectedToken = ProcessInfo.processInfo.environment["PYRIC_EXPECT_DEBUG_TOKEN"],
              !expectedToken.isEmpty,
              let endpoint = try bridgeEndpointFromEnv() else {
            return
        }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            AppCheck.reset()
            FirebaseApp.resetAppsForTesting()
            defer {
                AppCheck.reset()
                FirebaseApp.resetAppsForTesting()
            }

            let options = FirebaseOptions(
                projectID: Self.projectId,
                apiKey: "sandbox-api-key",
                googleAppID: Self.primaryIosAppId
            )
            FirebaseApp.configure(name: "live-env-debug", options: options)
            let app = try #require(FirebaseApp.app(name: "live-env-debug"))
            _ = app.useEmulator(withHost: endpoint.host, port: endpoint.port)

            let provider = try #require(AppCheckDebugProvider(app: app))
            #expect(provider.currentDebugToken() == expectedToken)
            #expect(provider.currentDebugToken() != provider.localDebugToken())
            let minted = try await provider.getToken()
            #expect(!minted.token.isEmpty)
            await app.delete()
        }
    }
}
