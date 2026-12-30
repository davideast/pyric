import Foundation
import Testing
import PyricAppCheck
import PyricFirestore

@Suite("PyricAppCheck Auto-Refresh Live-Host Suite", .serialized)
struct AppCheckAutoRefreshLiveHostTests {
    static let envKey = "PYRIC_LIVE_APPCHECK_AUTOREFRESH_URL"
    static let projectId = "demo-swift-appcheck"
    static let projectNumber = "424242424242"
    static let expectedNotificationName = "FIRAppCheckAppCheckTokenDidChangeNotification"
    static let expectedUserInfoKeys = [
        "FIRAppCheckAppNameNotificationKey",
        "FIRAppCheckTokenNotificationKey",
    ]

    private static let appWallClock = "1:424242424242:ios:arwallclock"
    private static let appNotifyPrimary = "1:424242424242:ios:arnotifyp"
    private static let appNotifySecondary = "1:424242424242:ios:arnotifys"
    private static let appPlistFalse = "1:424242424242:ios:arplistfalse"
    private static let appToggleA = "1:424242424242:ios:artogglea"
    private static let appToggleB = "1:424242424242:ios:artoggleb"

    static let appChain = "1:424242424242:ios:archain"
    static let appReplace = "1:424242424242:ios:arreplace"
    static let appDelete = "1:424242424242:ios:ardelete"
    static let appDeleteInFlight = "1:424242424242:ios:ardeleteflight"
    static let appRetry = "1:424242424242:ios:arretry"
    static let appSkipRetry = "1:424242424242:ios:arskipretry"
    static let appFarFuture = "1:424242424242:ios:arfarfuture"
    static let appExpiredAtReceipt = "1:424242424242:ios:arexpired"

    func makeOptions(appId: String) -> FirebaseOptions {
        FirebaseOptions(
            projectID: Self.projectId,
            apiKey: "sandbox-api-key",
            googleAppID: appId
        )
    }

    func makeSharedBridge(_ control: LifecycleHostControl) -> PyricBridgeClient {
        PyricBridgeClient(
            endpoint: control.bridgeUrl,
            headers: ["Host": "\(control.host):\(control.port)"]
        )
    }

    @Test("Proactively renews ahead of expirationDate with real Date and Task.sleep and attaches renewed JWT to AI call")
    func proactivelyRenewsAheadOfExpiryWithRealClockOverLiveHost() async throws {
        guard let control = try LifecycleHostControl.fromEnvironment(envKey: Self.envKey) else {
            return
        }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            AppCheck.reset()
            FirebaseApp.resetAppsForTesting()
            defer {
                AppCheck.reset()
                FirebaseApp.resetAppsForTesting()
            }

            let appName = "live-ar-wallclock"
            AppCheck.setAppCheckProviderFactory(AppCheckDebugProviderFactory())
            FirebaseApp.configure(name: appName, options: makeOptions(appId: Self.appWallClock))
            let app = try #require(FirebaseApp.app(name: appName))
            let bridge = app.useEmulator(withHost: control.host, port: control.port)
            let appCheck = try #require(AppCheck.appCheck(app: app))
            #expect(appCheck.isTokenAutoRefreshEnabled == true)

            let scoped = DetailedNotificationRecorder()
            let aliasWildcard = DetailedNotificationRecorder()
            let rawName = DetailedNotificationRecorder()
            let obsScoped = observeDetailedAppCheckNotifications(object: appCheck, into: scoped)
            let obsAlias = observeDetailedAppCheckNotifications(
                name: AppCheckTokenDidChangeNotification,
                object: nil,
                into: aliasWildcard
            )
            let obsRaw = observeDetailedAppCheckNotifications(
                name: Notification.Name(Self.expectedNotificationName),
                object: appCheck,
                into: rawName
            )
            defer {
                NotificationCenter.default.removeObserver(obsScoped)
                NotificationCenter.default.removeObserver(obsAlias)
                NotificationCenter.default.removeObserver(obsRaw)
            }

            do {
                try await bridge.connect()
                #expect(scoped.count() == 0)

                // Back-date host clock so the minted 1-hour JWT expires 4..5s ahead, resetting the
                // host clock while the first reply is held so the renewal always gets a full hour.
                let targetExpSec = Int64(ceil(Date().timeIntervalSince1970)) + 4
                let targetIat = Date(timeIntervalSince1970: TimeInterval(targetExpSec - 3600))
                try await control.setClock(targetIat)
                try await control.setHold(appId: Self.appWallClock, enabled: true)
                let firstTask = Task { try await appCheck.token(forcingRefresh: false) }
                let seqs = try await control.waitHeld(appId: Self.appWallClock, count: 1)
                try await control.resetClock()
                try await control.setHold(appId: Self.appWallClock, enabled: false)
                let releasedAt = Date()
                for seq in seqs {
                    try await control.release(appId: Self.appWallClock, seq: seq)
                }

                let first = try await firstTask.value
                let jwt1 = try assertMintedAppCheckJwt(
                    first,
                    appId: Self.appWallClock,
                    projectId: Self.projectId,
                    projectNumber: Self.projectNumber,
                    expectedTtlSeconds: 3600
                )
                #expect(jwt1.exp == targetExpSec)
                let remainingAtRelease = first.expirationDate.timeIntervalSince(releasedAt)
                #expect(remainingAtRelease > 1.0)
                #expect(scoped.tokens() == [first.token])

                try await waitUntilAppCheckCondition(timeout: 10.0, reason: "wall-clock auto-refresh") {
                    scoped.count() == 2
                }
                let events = scoped.snapshot()
                let renewedEvent = events[1]
                let renewedToken = try #require(renewedEvent.token)
                #expect(renewedToken != first.token)
                let expectedEarliest = releasedAt.addingTimeInterval(remainingAtRelease / 2.0 - 0.05)
                #expect(renewedEvent.receivedAt >= expectedEarliest)
                #expect(renewedEvent.receivedAt < first.expirationDate)

                for event in events {
                    #expect(event.name == Self.expectedNotificationName)
                    #expect(event.senderId == ObjectIdentifier(appCheck))
                    #expect(event.appName == appName)
                    #expect(event.userInfoKeys == Self.expectedUserInfoKeys)
                    #expect(event.userInfoCount == 2)
                }
                #expect(aliasWildcard.tokens() == [first.token, renewedToken])
                #expect(rawName.tokens() == [first.token, renewedToken])

                // Cached async and completion reads reuse the renewed JWT with no extra wire op.
                let cachedAsync = try await appCheck.token(forcingRefresh: false)
                let cachedCompletion = try await tokenViaCompletion(appCheck, forcingRefresh: false)
                #expect(cachedAsync.token == renewedToken)
                #expect(cachedCompletion === cachedAsync)
                let jwt2 = try assertMintedAppCheckJwt(
                    cachedAsync,
                    appId: Self.appWallClock,
                    projectId: Self.projectId,
                    projectNumber: Self.projectNumber,
                    expectedTtlSeconds: 3600
                )
                #expect(jwt2.jti != jwt1.jti)
                #expect(cachedAsync.expirationDate > Date().addingTimeInterval(3000))

                // At first.expirationDate, the live AI gate accepts the renewed JWT via opWithAppCheck.
                try await control.setClock(first.expirationDate)
                let aiReply = try await bridge.opWithAppCheck(
                    app: app,
                    method: "ai.generateContent",
                    params: [
                        "model": .string("gemini-2.5-flash"),
                        "request": .dictionary([
                            "contents": .array([
                                .dictionary([
                                    "role": .string("user"),
                                    "parts": .array([.dictionary(["text": .string("after-autorefresh")])]),
                                ])
                            ])
                        ]),
                    ]
                )
                #expect(aiReply != .null)
                #expect(scoped.tokens() == [first.token, renewedToken])
                try await control.resetClock()
                await app.delete()
            } catch {
                try? await control.resetClock()
                await app.delete()
                throw error
            }
        }
    }

    @Test("Posts FIRAppCheckAppCheckTokenDidChangeNotification with exact userInfo and skips cached, duplicate, failed, and limited-use calls")
    func postsTokenDidChangeNotificationsAndSuppressesNonChangesOverLiveHost() async throws {
        guard let control = try LifecycleHostControl.fromEnvironment(envKey: Self.envKey) else {
            return
        }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            AppCheck.reset()
            FirebaseApp.resetAppsForTesting()
            defer {
                AppCheck.reset()
                FirebaseApp.resetAppsForTesting()
            }

            #expect(Notification.Name.AppCheckTokenDidChange.rawValue == Self.expectedNotificationName)
            #expect(AppCheckTokenDidChangeNotification == .AppCheckTokenDidChange)
            #expect(AppCheckTokenNotificationKey == "FIRAppCheckTokenNotificationKey")
            #expect(AppCheckAppNameNotificationKey == "FIRAppCheckAppNameNotificationKey")

            let bridge = makeSharedBridge(control)
            try await bridge.connect()
            AppCheck.setAppCheckProviderFactory(AppCheckDebugProviderFactory())
            let primaryApp = FirebaseApp(name: "ar-notify-primary", options: makeOptions(appId: Self.appNotifyPrimary))
            let secondaryApp = FirebaseApp(name: "ar-notify-secondary", options: makeOptions(appId: Self.appNotifySecondary))
            let primary = AppCheck.appCheck(app: primaryApp, bridgeClient: bridge)
            let secondary = AppCheck.appCheck(app: secondaryApp, bridgeClient: bridge)
            primary.isTokenAutoRefreshEnabled = false
            secondary.isTokenAutoRefreshEnabled = false

            let rec1 = DetailedNotificationRecorder()
            let rec2 = DetailedNotificationRecorder()
            let recSecondary = DetailedNotificationRecorder()
            let recWildcard = DetailedNotificationRecorder()
            let reentrantHits = LifecycleCounter()
            let obs1 = observeDetailedAppCheckNotifications(object: primary, into: rec1)
            let obs2 = observeDetailedAppCheckNotifications(
                name: AppCheckTokenDidChangeNotification,
                object: primary,
                into: rec2
            )
            let obsSecondary = observeDetailedAppCheckNotifications(object: secondary, into: recSecondary)
            let obsWildcard = observeDetailedAppCheckNotifications(object: nil, into: recWildcard)
            let obsReentrant = NotificationCenter.default.addObserver(
                forName: .AppCheckTokenDidChange,
                object: primary,
                queue: nil
            ) { _ in
                if !primary.isTokenAutoRefreshEnabled {
                    primary.token(forcingRefresh: false) { token, _ in
                        if token != nil { reentrantHits.increment() }
                    }
                }
            }
            var obsLate: NSObjectProtocol?
            defer {
                NotificationCenter.default.removeObserver(obs1)
                NotificationCenter.default.removeObserver(obs2)
                NotificationCenter.default.removeObserver(obsSecondary)
                NotificationCenter.default.removeObserver(obsWildcard)
                NotificationCenter.default.removeObserver(obsReentrant)
                if let obsLate { NotificationCenter.default.removeObserver(obsLate) }
            }

            let coldLimited = try await primary.limitedUseToken()
            _ = try assertMintedAppCheckJwt(
                coldLimited, appId: Self.appNotifyPrimary, projectId: Self.projectId,
                projectNumber: Self.projectNumber, expectedTtlSeconds: 300
            )
            #expect(rec1.count() == 0 && recWildcard.count() == 0)

            let t1 = try await primary.token(forcingRefresh: false)
            _ = try assertMintedAppCheckJwt(
                t1, appId: Self.appNotifyPrimary, projectId: Self.projectId,
                projectNumber: Self.projectNumber, expectedTtlSeconds: 3600
            )
            #expect(try await primary.token(forcingRefresh: false) === t1)
            #expect(try await tokenViaCompletion(primary, forcingRefresh: false) === t1)
            let warmLimited = try await limitedUseViaCompletion(primary)
            _ = try assertMintedAppCheckJwt(
                warmLimited, appId: Self.appNotifyPrimary, projectId: Self.projectId,
                projectNumber: Self.projectNumber, expectedTtlSeconds: 300
            )
            #expect(rec1.tokens() == [t1.token])
            #expect(rec2.tokens() == [t1.token])
            #expect(recSecondary.count() == 0)

            // Replayed identical JWT suppresses duplicate notification while updating cached expiry.
            let extendedExpMs = t1.expireTimeMillis + 60_000
            try await control.replayLast(appId: Self.appNotifyPrimary, expireTimeMillis: extendedExpMs)
            let dup = try await primary.token(forcingRefresh: true)
            #expect(dup.token == t1.token && dup.expireTimeMillis == extendedExpMs)
            #expect((try await primary.token(forcingRefresh: false)).expireTimeMillis == extendedExpMs)
            #expect(rec1.tokens() == [t1.token])

            // Failed forced refresh posts nothing and keeps the updated cached token.
            try await control.failNext(
                method: "appCheck.getToken",
                appId: Self.appNotifyPrimary,
                code: "appCheck/throttled",
                message: "Notification test throttle."
            )
            await #expect(throws: AppCheckErrorCode.self) {
                _ = try await primary.token(forcingRefresh: true)
            }
            #expect(try await primary.token(forcingRefresh: false) === dup)
            #expect(rec1.tokens() == [t1.token])

            // Removed observer stops receiving; late observer gets no retroactive replay.
            NotificationCenter.default.removeObserver(obs1)
            let t2 = try await primary.token(forcingRefresh: true)
            #expect(t2.token != t1.token)
            #expect(rec1.tokens() == [t1.token])
            #expect(rec2.tokens() == [t1.token, t2.token])

            let recLate = DetailedNotificationRecorder()
            obsLate = observeDetailedAppCheckNotifications(object: primary, into: recLate)
            #expect(recLate.count() == 0)
            let t3 = try await primary.token(forcingRefresh: true)
            #expect(recLate.tokens() == [t3.token])
            #expect(rec2.tokens() == [t1.token, t2.token, t3.token])

            let s1 = try await secondary.token(forcingRefresh: false)
            #expect(recSecondary.tokens() == [s1.token])
            #expect(recLate.tokens() == [t3.token])

            let wildcard = recWildcard.snapshot()
            #expect(wildcard.map(\.appName) == [
                "ar-notify-primary", "ar-notify-primary", "ar-notify-primary", "ar-notify-secondary",
            ])
            #expect(wildcard.map(\.senderId) == [
                ObjectIdentifier(primary), ObjectIdentifier(primary),
                ObjectIdentifier(primary), ObjectIdentifier(secondary),
            ])
            #expect(wildcard.allSatisfy {
                $0.userInfoKeys == Self.expectedUserInfoKeys && $0.userInfoCount == 2
            })
            try await waitUntilCount(reentrantHits, reaches: 3)

            AppCheck.reset()
            await bridge.disconnect()
        }
    }

    @Test("Reads Info.plist default, cancels armed timers, renews at 5-minute boundary and after expiry, and isolates apps")
    func readsInfoPlistDefaultAndTogglesAutoRefreshOverLiveHost() async throws {
        guard let control = try LifecycleHostControl.fromEnvironment(envKey: Self.envKey) else {
            return
        }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            AppCheck.reset()
            FirebaseApp.resetAppsForTesting()
            defer {
                AppCheck.reset()
                FirebaseApp.resetAppsForTesting()
            }

            let key = "FirebaseAppCheckTokenAutoRefreshEnabled"
            try await AppCheckInfoPlistBundleFixture.withBundle(entryXml: "<key>\(key)</key><false/>") { falseBundle in
                AppCheck.setInfoBundleForTesting(falseBundle)
                AppCheck.setAppCheckProviderFactory(AppCheckDebugProviderFactory())
                FirebaseApp.configure(name: "ar-plist-false", options: makeOptions(appId: Self.appPlistFalse))
                let app = try #require(FirebaseApp.app(name: "ar-plist-false"))
                let bridge = app.useEmulator(withHost: control.host, port: control.port)
                try await bridge.connect()
                let check = try #require(AppCheck.appCheck(app: app))
                #expect(check.isTokenAutoRefreshEnabled == false)
                let rec = LifecycleNotificationRecorder()
                let obs = observeAppCheckNotifications(on: check, into: rec)
                defer { NotificationCenter.default.removeObserver(obs) }

                let p1 = try await check.token(forcingRefresh: false)
                let shortExpMs = Int64((Date().timeIntervalSince1970 * 1000.0).rounded()) + 1_500
                try await control.replayLast(appId: Self.appPlistFalse, expireTimeMillis: shortExpMs)
                let replayed = try await check.token(forcingRefresh: true)
                let remaining = replayed.expirationDate.timeIntervalSinceNow
                #expect(remaining > 0)
                let waitSeconds = max(0.1, remaining / 2.0 + 0.30)
                try await Task.sleep(nanoseconds: UInt64((waitSeconds * 1_000_000_000.0).rounded()))
                #expect(rec.tokens() == [p1.token])

                check.isTokenAutoRefreshEnabled = true
                try await waitUntilAppCheckCondition(timeout: 5.0, reason: "plist-false enabled renewal") {
                    rec.count() == 2
                }
                #expect(rec.tokens()[1] != p1.token)
                await app.delete()
            }
            AppCheck.setInfoBundleForTesting(nil)

            let baseSec = floor(Date().timeIntervalSince1970)
            let base = Date(timeIntervalSince1970: baseSec)
            let clock = LifecycleClock(base)
            let bridge = makeSharedBridge(control)
            try await bridge.connect()
            let appA = FirebaseApp(name: "ar-toggle-a", options: makeOptions(appId: Self.appToggleA))
            let appB = FirebaseApp(name: "ar-toggle-b", options: makeOptions(appId: Self.appToggleB))
            let checkA = AppCheck.createForTesting(
                app: appA, providerFactory: AppCheckDebugProviderFactory(), bridgeClient: bridge,
                isTokenAutoRefreshEnabled: true, clockNow: { clock.now() }
            )
            let checkB = AppCheck.createForTesting(
                app: appB, providerFactory: AppCheckDebugProviderFactory(), bridgeClient: bridge,
                isTokenAutoRefreshEnabled: true, clockNow: { clock.now() }
            )
            let recA = LifecycleNotificationRecorder()
            let recB = LifecycleNotificationRecorder()
            let obsA = observeAppCheckNotifications(on: checkA, into: recA)
            let obsB = observeAppCheckNotifications(on: checkB, into: recB)
            defer {
                NotificationCenter.default.removeObserver(obsA)
                NotificationCenter.default.removeObserver(obsB)
            }

            do {
                try await control.setClock(base)
                let a1 = try await checkA.token(forcingRefresh: false)
                checkA.isTokenAutoRefreshEnabled = false
                #expect(checkB.isTokenAutoRefreshEnabled == true)

                // Cancel an armed real 250 ms timer before it fires.
                clock.set(a1.expirationDate.addingTimeInterval(-300.25))
                checkA.isTokenAutoRefreshEnabled = true
                checkA.isTokenAutoRefreshEnabled = false
                try await Task.sleep(nanoseconds: 400_000_000)
                #expect(try await checkA.token(forcingRefresh: false) === a1)
                #expect(recA.tokens() == [a1.token])

                // Re-enable 150 ms ahead of the 5-minute buffer: fires after ~150 ms (not 150 s).
                let boundary1 = a1.expirationDate.addingTimeInterval(-300)
                try await control.setClock(boundary1)
                clock.set(boundary1.addingTimeInterval(-0.15))
                let armedAt = Date()
                checkA.isTokenAutoRefreshEnabled = true
                try await waitUntilAppCheckCondition(timeout: 5.0, reason: "pre-boundary renewal") {
                    recA.count() == 2
                }
                #expect(Date().timeIntervalSince(armedAt) >= 0.12)
                let a2 = try await checkA.token(forcingRefresh: false)
                #expect(a2.token == recA.tokens()[1] && a2.token != a1.token)

                // Re-enable at exact exp - 300s renews immediately.
                checkA.isTokenAutoRefreshEnabled = false
                let boundary2 = a2.expirationDate.addingTimeInterval(-300)
                try await control.setClock(boundary2)
                clock.set(boundary2)
                checkA.isTokenAutoRefreshEnabled = true
                try await waitUntilAppCheckCondition(timeout: 5.0, reason: "exact boundary renewal") {
                    recA.count() == 3
                }
                let a3 = try await checkA.token(forcingRefresh: false)

                // Re-enable 60 s after expiry while disabled renews immediately.
                checkA.isTokenAutoRefreshEnabled = false
                let pastExpiry = a3.expirationDate.addingTimeInterval(60)
                try await control.setClock(pastExpiry)
                clock.set(pastExpiry)
                checkA.isTokenAutoRefreshEnabled = true
                try await waitUntilAppCheckCondition(timeout: 5.0, reason: "post-expiry renewal") {
                    recA.count() == 4
                }
                checkA.isTokenAutoRefreshEnabled = false
                #expect(Set(recA.tokens()).count == 4)

                // Disabling mid-flight commits the in-flight renewal without scheduling another.
                let tB = pastExpiry
                let b1 = try await checkB.token(forcingRefresh: false)
                checkB.isTokenAutoRefreshEnabled = false
                try await control.setHold(appId: Self.appToggleB, enabled: true)
                clock.set(b1.expirationDate.addingTimeInterval(-300.05))
                checkB.isTokenAutoRefreshEnabled = true
                let seqs = try await control.waitHeld(appId: Self.appToggleB, count: 1)
                checkB.isTokenAutoRefreshEnabled = false
                try await control.setHold(appId: Self.appToggleB, enabled: false)
                clock.set(tB.addingTimeInterval(3599.9))
                for seq in seqs {
                    try await control.release(appId: Self.appToggleB, seq: seq)
                }
                try await waitUntilAppCheckCondition(timeout: 5.0, reason: "mid-flight b2 commit") {
                    recB.count() == 2
                }
                #expect(recB.tokens()[1] != b1.token)
                try await Task.sleep(nanoseconds: 200_000_000)
                #expect(recB.count() == 2)

                // Toggling back to true after app.delete() schedules nothing.
                await appB.delete()
                checkB.isTokenAutoRefreshEnabled = true
                try await Task.sleep(nanoseconds: 100_000_000)
                #expect(recB.count() == 2)

                try await control.resetClock()
                AppCheck.reset()
                await bridge.disconnect()
            } catch {
                try? await control.resetClock()
                AppCheck.reset()
                await bridge.disconnect()
                throw error
            }
        }
    }
}
