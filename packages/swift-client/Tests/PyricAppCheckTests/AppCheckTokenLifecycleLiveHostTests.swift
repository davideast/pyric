import Foundation
import Testing
import PyricAppCheck
import PyricFirestore

@Suite("PyricAppCheck Token Lifecycle Live-Host Suite", .serialized)
struct AppCheckTokenLifecycleLiveHostTests {
    static let projectId = "demo-swift-appcheck"
    static let projectNumber = "424242424242"
    private static let appCache = "1:424242424242:ios:lctokencache"
    private static let appRealExpiry = "1:424242424242:ios:lcrealexpiry"
    private static let appForce = "1:424242424242:ios:lcforce"
    private static let appLimited = "1:424242424242:ios:lclimited"
    static let appPreconnect = "1:424242424242:ios:lcpreconnect"
    static let appCoalescePrimary = "1:424242424242:ios:lccoalesce1"
    static let appCoalesceSecondary = "1:424242424242:ios:lccoalesce2"
    static let appFailRecover = "1:424242424242:ios:lcfailrecover"
    static let appOutOfOrder = "1:424242424242:ios:lcoutoforder"
    static let appOverlapFail = "1:424242424242:ios:lcoverlapfail"

    func makeOptions(appId: String) -> FirebaseOptions {
        FirebaseOptions(
            projectID: Self.projectId,
            apiKey: "sandbox-api-key",
            googleAppID: appId
        )
    }

    func configureApp(
        name: String,
        appId: String,
        control: LifecycleHostControl
    ) throws -> (FirebaseApp, PyricBridgeClient, AppCheck) {
        AppCheck.setAppCheckProviderFactory(AppCheckDebugProviderFactory())
        FirebaseApp.configure(name: name, options: makeOptions(appId: appId))
        let app = try #require(FirebaseApp.app(name: name))
        let bridge = app.useEmulator(withHost: control.host, port: control.port)
        let appCheck = try #require(AppCheck.appCheck(app: app))
        appCheck.isTokenAutoRefreshEnabled = false
        return (app, bridge, appCheck)
    }

    @Test("Caches 1-hour RS256 JWT across async and completion calls, re-mints on expiry, and models AppCheckToken equality/hashing")
    func cachedTokenMissExpiryCompletionAndModelOverLiveHost() async throws {
        guard let control = try LifecycleHostControl.fromEnvironment() else { return }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            AppCheck.reset()
            FirebaseApp.resetAppsForTesting()
            defer {
                AppCheck.reset()
                FirebaseApp.resetAppsForTesting()
            }

            let clock = LifecycleClock(Date())
            FirebaseApp.configure(name: "live-lc-cache", options: makeOptions(appId: Self.appCache))
            let app = try #require(FirebaseApp.app(name: "live-lc-cache"))
            let bridge = app.useEmulator(withHost: control.host, port: control.port)
            let appCheck = AppCheck.createForTesting(
                app: app,
                providerFactory: AppCheckDebugProviderFactory(),
                bridgeClient: bridge,
                isTokenAutoRefreshEnabled: false,
                clockNow: { clock.now() }
            )
            let recorder = LifecycleNotificationRecorder()
            let observer = observeAppCheckNotifications(on: appCheck, into: recorder)
            defer { NotificationCenter.default.removeObserver(observer) }

            let first = try await appCheck.token(forcingRefresh: false)
            let jwt1 = try assertMintedAppCheckJwt(
                first,
                appId: Self.appCache,
                projectId: Self.projectId,
                projectNumber: Self.projectNumber,
                expectedTtlSeconds: 3600
            )
            #expect(recorder.snapshot() == [
                LifecycleNotificationEvent(token: first.token, appName: "live-lc-cache")
            ])

            // AppCheckToken NSObject equality, hashing, and epoch-millisecond conversion on a live JWT.
            let fromDate = AppCheckToken(token: first.token, expirationDate: first.expirationDate)
            let fromMillis = AppCheckToken(token: first.token, expireTimeMillis: first.expireTimeMillis)
            #expect(first == fromDate)
            #expect(first.isEqual(fromDate))
            #expect(first.hash == fromDate.hash)
            #expect(first == fromMillis)
            #expect(first.isEqual(fromMillis))
            #expect(first.hash == fromMillis.hash)
            #expect(fromDate.expireTimeMillis == jwt1.exp * 1000)
            #expect(Set([first, fromDate, fromMillis]).count == 1)
            #expect(NSSet(array: [first, fromDate, fromMillis]).count == 1)

            let diffToken = AppCheckToken(token: "\(first.token).other", expirationDate: first.expirationDate)
            let diffExpiry = AppCheckToken(
                token: first.token,
                expirationDate: first.expirationDate.addingTimeInterval(0.001)
            )
            #expect(first != diffToken && !first.isEqual(diffToken))
            #expect(first != diffExpiry && !first.isEqual(diffExpiry))
            #expect(!first.isEqual(nil))
            #expect(!first.isEqual("not-a-token"))
            #expect(Set([first, diffToken, diffExpiry]).count == 3)
            #expect(AppCheckToken(token: first.token, expireTimeMillis: 1_700_000_000_123).expireTimeMillis == 1_700_000_000_123)
            #expect(AppCheckToken(token: first.token, expireTimeMillis: 0).expireTimeMillis == 0)
            #expect(AppCheckToken(token: first.token, expireTimeMillis: -1_500).expireTimeMillis == -1_500)

            // Subsequent async and completion-handler reads hit the cache up to 1 ms before expiry.
            let cachedAsync = try await appCheck.token(forcingRefresh: false)
            let cachedCompletion = try await tokenViaCompletion(appCheck, forcingRefresh: false)
            #expect(cachedAsync === first)
            #expect(cachedCompletion === first)
            clock.set(first.expirationDate.addingTimeInterval(-0.001))
            let justBeforeExpiry = try await appCheck.token(forcingRefresh: false)
            #expect(justBeforeExpiry === first)
            #expect(recorder.tokens() == [first.token])

            // Exactly at expirationDate, completion-handler forcingRefresh: false mints a fresh JWT.
            clock.set(first.expirationDate)
            let second = try await tokenViaCompletion(appCheck, forcingRefresh: false)
            let jwt2 = try assertMintedAppCheckJwt(
                second,
                appId: Self.appCache,
                projectId: Self.projectId,
                projectNumber: Self.projectNumber,
                expectedTtlSeconds: 3600
            )
            #expect(jwt2.jti != jwt1.jti)
            #expect(recorder.tokens() == [first.token, second.token])

            // Past expirationDate, concurrent non-forced callers coalesce onto one fresh mint.
            clock.set(second.expirationDate.addingTimeInterval(1.0))
            try await control.setHold(appId: Self.appCache, enabled: true)
            let entered = LifecycleCounter()
            let tA = Task {
                entered.increment()
                return try await appCheck.token(forcingRefresh: false)
            }
            let seqs = try await control.waitHeld(appId: Self.appCache, count: 1)
            #expect(seqs == [0])
            try await control.setHold(appId: Self.appCache, enabled: false)
            let tB = Task {
                entered.increment()
                return try await appCheck.token(forcingRefresh: false)
            }
            let tC = Task {
                entered.increment()
                return try await tokenViaCompletion(appCheck, forcingRefresh: false)
            }
            try await waitUntilCount(entered, reaches: 3)
            try await Task.sleep(nanoseconds: 50_000_000)
            #expect(recorder.count() == 2)
            for seq in seqs {
                try await control.release(appId: Self.appCache, seq: seq)
            }
            let (rA, rB, rC) = try await (tA.value, tB.value, tC.value)
            let jwt3 = try assertMintedAppCheckJwt(
                rA,
                appId: Self.appCache,
                projectId: Self.projectId,
                projectNumber: Self.projectNumber,
                expectedTtlSeconds: 3600
            )
            #expect(rB == rA && rC == rA)
            #expect(Set([jwt1.jti, jwt2.jti, jwt3.jti]).count == 3)
            #expect(recorder.tokens() == [first.token, second.token, rA.token])
            await app.delete()

            // Public AppCheck.appCheck(app:) with real Date() re-mints an expired back-dated host JWT.
            let (realApp, _, realCheck) = try configureApp(
                name: "live-lc-real-expiry",
                appId: Self.appRealExpiry,
                control: control
            )
            let realRecorder = LifecycleNotificationRecorder()
            let realObserver = observeAppCheckNotifications(on: realCheck, into: realRecorder)
            defer { NotificationCenter.default.removeObserver(realObserver) }

            let expiredToken: AppCheckToken
            try await control.setClock(Date().addingTimeInterval(-3605))
            do {
                expiredToken = try await realCheck.token(forcingRefresh: false)
            } catch {
                try? await control.resetClock()
                throw error
            }
            try await control.resetClock()
            let expiredJwt = try assertMintedAppCheckJwt(
                expiredToken,
                appId: Self.appRealExpiry,
                projectId: Self.projectId,
                projectNumber: Self.projectNumber,
                expectedTtlSeconds: 3600
            )
            #expect(expiredToken.expirationDate < Date())

            let freshToken = try await realCheck.token(forcingRefresh: false)
            let freshJwt = try assertMintedAppCheckJwt(
                freshToken,
                appId: Self.appRealExpiry,
                projectId: Self.projectId,
                projectNumber: Self.projectNumber,
                expectedTtlSeconds: 3600
            )
            #expect(freshToken.expirationDate > Date())
            #expect(freshJwt.jti != expiredJwt.jti)
            let cachedFresh = try await tokenViaCompletion(realCheck, forcingRefresh: false)
            #expect(cachedFresh === freshToken)
            #expect(realRecorder.tokens() == [expiredToken.token, freshToken.token])
            await realApp.delete()
        }
    }

    @Test("Forced refresh bypasses cache, updates it, posts AppCheckTokenDidChange, and preserves cache on failure")
    func forceRefreshBypassesCacheUpdatesAndNotifiesOverLiveHost() async throws {
        guard let control = try LifecycleHostControl.fromEnvironment() else { return }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            AppCheck.reset()
            FirebaseApp.resetAppsForTesting()
            defer {
                AppCheck.reset()
                FirebaseApp.resetAppsForTesting()
            }

            let (app, bridge, appCheck) = try configureApp(
                name: "live-lc-force",
                appId: Self.appForce,
                control: control
            )
            let recorder = LifecycleNotificationRecorder()
            let observer = observeAppCheckNotifications(on: appCheck, into: recorder)
            defer { NotificationCenter.default.removeObserver(observer) }

            let t1 = try await appCheck.token(forcingRefresh: false)
            let j1 = try assertMintedAppCheckJwt(
                t1, appId: Self.appForce, projectId: Self.projectId,
                projectNumber: Self.projectNumber, expectedTtlSeconds: 3600
            )

            let t2 = try await appCheck.token(forcingRefresh: true)
            let j2 = try assertMintedAppCheckJwt(
                t2, appId: Self.appForce, projectId: Self.projectId,
                projectNumber: Self.projectNumber, expectedTtlSeconds: 3600
            )
            #expect(t2.token != t1.token && j2.jti != j1.jti)
            #expect(try await appCheck.token(forcingRefresh: false) === t2)

            let t3 = try await tokenViaCompletion(appCheck, forcingRefresh: true)
            let j3 = try assertMintedAppCheckJwt(
                t3, appId: Self.appForce, projectId: Self.projectId,
                projectNumber: Self.projectNumber, expectedTtlSeconds: 3600
            )
            #expect(Set([j1.jti, j2.jti, j3.jti]).count == 3)
            #expect(try await tokenViaCompletion(appCheck, forcingRefresh: false) === t3)

            try await control.failNext(
                method: "appCheck.getToken",
                appId: Self.appForce,
                code: "appCheck/throttled",
                message: "Forced refresh throttled."
            )
            var matchedThrottled = false
            do {
                _ = try await appCheck.token(forcingRefresh: true)
            } catch AppCheckErrorCode.unknown {
                matchedThrottled = true
            }
            #expect(matchedThrottled)
            #expect(try await appCheck.token(forcingRefresh: false) === t3)
            #expect(recorder.snapshot() == [
                LifecycleNotificationEvent(token: t1.token, appName: "live-lc-force"),
                LifecycleNotificationEvent(token: t2.token, appName: "live-lc-force"),
                LifecycleNotificationEvent(token: t3.token, appName: "live-lc-force"),
            ])

            _ = try await bridge.opWithAppCheck(
                app: app,
                method: "getDoc",
                params: ["path": .string("items/doc-1")]
            )
            await app.delete()
        }
    }

    @Test("Limited-use async and completion calls mint unique 5-minute RS256 JWTs without touching cache or notifications")
    func limitedUseTokenAsyncAndCompletionIsolationOverLiveHost() async throws {
        guard let control = try LifecycleHostControl.fromEnvironment() else { return }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            AppCheck.reset()
            FirebaseApp.resetAppsForTesting()
            defer {
                AppCheck.reset()
                FirebaseApp.resetAppsForTesting()
            }

            let (app, _, appCheck) = try configureApp(
                name: "live-lc-limited",
                appId: Self.appLimited,
                control: control
            )
            let recorder = LifecycleNotificationRecorder()
            let observer = observeAppCheckNotifications(on: appCheck, into: recorder)
            defer { NotificationCenter.default.removeObserver(observer) }

            let lu1 = try await appCheck.limitedUseToken()
            let jLu1 = try assertMintedAppCheckJwt(
                lu1, appId: Self.appLimited, projectId: Self.projectId,
                projectNumber: Self.projectNumber, expectedTtlSeconds: 300
            )
            #expect(recorder.count() == 0)

            let std1 = try await appCheck.token(forcingRefresh: false)
            let jStd1 = try assertMintedAppCheckJwt(
                std1, appId: Self.appLimited, projectId: Self.projectId,
                projectNumber: Self.projectNumber, expectedTtlSeconds: 3600
            )
            #expect(std1.token != lu1.token)
            #expect(recorder.tokens() == [std1.token])

            let lu2 = try await limitedUseViaCompletion(appCheck)
            let jLu2 = try assertMintedAppCheckJwt(
                lu2, appId: Self.appLimited, projectId: Self.projectId,
                projectNumber: Self.projectNumber, expectedTtlSeconds: 300
            )

            async let burstAsync = appCheck.limitedUseToken()
            async let burstCompletion = limitedUseViaCompletion(appCheck)
            let (lu3, lu4) = try await (burstAsync, burstCompletion)
            let jLu3 = try assertMintedAppCheckJwt(
                lu3, appId: Self.appLimited, projectId: Self.projectId,
                projectNumber: Self.projectNumber, expectedTtlSeconds: 300
            )
            let jLu4 = try assertMintedAppCheckJwt(
                lu4, appId: Self.appLimited, projectId: Self.projectId,
                projectNumber: Self.projectNumber, expectedTtlSeconds: 300
            )
            #expect(Set([jLu1.jti, jLu2.jti, jLu3.jti, jLu4.jti, jStd1.jti]).count == 5)

            try await control.failNext(
                method: "appCheck.getLimitedUseToken",
                appId: Self.appLimited,
                code: "appCheck/server-unreachable",
                message: "Limited-use endpoint unreachable."
            )
            do {
                _ = try await limitedUseViaCompletion(appCheck)
                Issue.record("Expected limitedUseToken(completion:) to fail")
            } catch let error {
                let nsError = error as NSError
                #expect(nsError.domain == AppCheckErrorDomain)
                #expect(nsError.code == AppCheckErrorCode.serverUnreachable.rawValue)
            }

            #expect(try await appCheck.token(forcingRefresh: false) === std1)
            #expect(recorder.tokens() == [std1.token])
            await app.delete()
        }
    }
}
