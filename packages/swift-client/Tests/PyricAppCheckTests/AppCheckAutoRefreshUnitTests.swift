import Foundation
import Testing
@testable import PyricAppCheck
import PyricFirestore

private final class ScriptedProvider: NSObject, AppCheckProvider, AppCheckProviderFactory, @unchecked Sendable {
    typealias Handler = @Sendable (AppCheckToken?, Error?) -> Void
    enum Outcome: Sendable {
        case token(String, ttl: TimeInterval)
        case error(AppCheckErrorCode)
        case hold
    }

    private let lock = NSLock()
    private let clock: LifecycleClock
    private var outcomes: [Outcome]
    private var calls = 0
    private var held: [Handler] = []

    init(clock: LifecycleClock, outcomes: [Outcome]) {
        self.clock = clock
        self.outcomes = outcomes
    }

    func createProvider(with app: FirebaseApp) -> (any AppCheckProvider)? {
        _ = app
        return self
    }

    func getToken(completion handler: @escaping Handler) {
        let (seq, outcome): (Int, Outcome) = lock.withLock {
            calls += 1
            let next: Outcome
            if outcomes.isEmpty {
                next = .token("jwt-\(calls)", ttl: 3600)
            } else {
                next = outcomes.removeFirst()
            }
            if case .hold = next {
                held.append(handler)
            }
            return (calls, next)
        }
        _ = seq
        switch outcome {
        case .token(let value, let ttl):
            let exp = clock.now().addingTimeInterval(ttl)
            handler(AppCheckToken(token: value, expirationDate: exp), nil)
        case .error(let code):
            handler(nil, code)
        case .hold:
            break
        }
    }

    func callCount() -> Int { lock.withLock { calls } }
    func heldCount() -> Int { lock.withLock { held.count } }

    func resolveHeld(at index: Int, token: AppCheckToken?, error: Error?) {
        let handler = lock.withLock { held[index] }
        handler(token, error)
    }
}

private final class StringLog: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [String] = []
    func append(_ value: String) { lock.withLock { items.append(value) } }
    func snapshot() -> [String] { lock.withLock { items } }
}

private func secondsToNs(_ seconds: UInt64) -> UInt64 {
    seconds * 1_000_000_000
}

@Suite("PyricAppCheck Auto-Refresh Unit Suite", .serialized)
struct AppCheckAutoRefreshUnitTests {
    private static let base = Date(timeIntervalSince1970: 1_700_000_000)
    private static let oneYearSeconds: UInt64 = 86_400 * 365

    private func makeOptions() -> FirebaseOptions {
        FirebaseOptions(projectID: "demo-appcheck-unit", googleAppID: "1:111111111111:ios:arunit")
    }

    @Test("computeDelay anchors lead at receipt, handles re-enable and backward clocks, and clamps extremes")
    func computeDelayBoundariesAndClamping() throws {
        let base = Self.base
        let compute = AppCheckAutoRefreshPolicy.computeDelay

        #expect(compute(base, base, base) == nil)
        #expect(compute(base.addingTimeInterval(-10), base, base) == nil)
        #expect(compute(.distantPast, base, base) == nil)
        #expect(compute(Date(timeIntervalSince1970: .nan), base, base) == nil)
        #expect(compute(Date(timeIntervalSince1970: -.infinity), base, base) == nil)
        #expect(compute(base.addingTimeInterval(3600), base, Date(timeIntervalSince1970: .nan)) == nil)
        #expect(compute(base.addingTimeInterval(3600), base, Date(timeIntervalSince1970: .infinity)) == nil)

        // Short, medium, and standard TTLs at receipt (continuous, monotonic, floored at 50 ms).
        #expect(compute(base.addingTimeInterval(0.02), base, base)?.nanoseconds == 50_000_000)
        #expect(compute(base.addingTimeInterval(0.125), base, base)?.nanoseconds == 62_500_000)
        let short120 = try #require(compute(base.addingTimeInterval(0.12), base, base))
        #expect(abs(short120.seconds - 0.06) < 1e-6)
        #expect(compute(base.addingTimeInterval(3.0), base, base)?.nanoseconds == 1_500_000_000)
        #expect(compute(base.addingTimeInterval(60), base, base)?.nanoseconds == secondsToNs(30))
        #expect(compute(base.addingTimeInterval(300), base, base)?.nanoseconds == secondsToNs(150))
        #expect(compute(base.addingTimeInterval(600), base, base)?.nanoseconds == secondsToNs(300))
        let oneHour = try #require(compute(base.addingTimeInterval(3600), base, base))
        #expect(oneHour.nanoseconds == secondsToNs(3300))
        #expect(oneHour.wasClamped == false)

        // 1-hour token re-enabled near, at, and past the 5-minute buffer and after expiry.
        let exp = base.addingTimeInterval(3600)
        #expect(compute(exp, base, base.addingTimeInterval(3299.5))?.nanoseconds == 500_000_000)
        #expect(compute(exp, base, base.addingTimeInterval(3299.99))?.seconds ?? -1 > 0.009)
        #expect(compute(exp, base, base.addingTimeInterval(3299.99))?.seconds ?? 1 < 0.011)
        #expect(compute(exp, base, base.addingTimeInterval(3300))?.nanoseconds == 0)
        #expect(compute(exp, base, base.addingTimeInterval(3480))?.nanoseconds == 0)
        #expect(compute(exp, base, base.addingTimeInterval(3600))?.nanoseconds == 0)
        #expect(compute(exp, base, base.addingTimeInterval(3660))?.nanoseconds == 0)

        // Backward clock step and non-finite receivedAt fall back to `now` as anchor.
        #expect(compute(exp, base, base.addingTimeInterval(-500))?.nanoseconds == secondsToNs(3800))
        #expect(compute(exp, Date(timeIntervalSince1970: .nan), base)?.nanoseconds == secondsToNs(3300))
        #expect(compute(exp, Date(timeIntervalSince1970: -.infinity), base)?.nanoseconds == secondsToNs(3300))

        // Far-future and +infinity clamp to 1 year with wasClamped = true.
        for far in [
            base.addingTimeInterval(Double(Self.oneYearSeconds) * 2),
            Date.distantFuture,
            Date(timeIntervalSince1970: .infinity),
        ] {
            let clamped = try #require(compute(far, base, base))
            #expect(clamped.nanoseconds == secondsToNs(Self.oneYearSeconds))
            #expect(clamped.wasClamped == true)
        }
    }

    @Test("Reads FirebaseAppCheckTokenAutoRefreshEnabled from Info.plist across factory entry points")
    func readsInfoPlistDefaultAcrossFactories() async throws {
        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            AppCheck.reset()
            FirebaseApp.resetAppsForTesting()
            defer {
                AppCheck.reset()
                FirebaseApp.resetAppsForTesting()
            }

            let key = AppCheckAutoRefreshPolicy.infoPlistKey
            let cases: [(xml: String?, expected: Bool)] = [
                ("<key>\(key)</key><false/>", false),
                ("<key>\(key)</key><true/>", true),
                ("<key>\(key)</key><integer>0</integer>", false),
                ("<key>\(key)</key><integer>1</integer>", true),
                ("<key>\(key)</key><integer>2</integer>", true),
                ("<key>\(key)</key><string>NO</string>", true),
                (nil, true),
            ]
            for (xml, expected) in cases {
                try await AppCheckInfoPlistBundleFixture.withBundle(entryXml: xml) { bundle in
                    #expect(AppCheckAutoRefreshPolicy.defaultEnabled(in: bundle) == expected)
                }
            }

            try await AppCheckInfoPlistBundleFixture.withBundle(
                entryXml: "<key>\(key)</key><false/>"
            ) { falseBundle in
                AppCheck.setInfoBundleForTesting(falseBundle)
                AppCheck.setAppCheckProviderFactory(AppCheckDebugProviderFactory())

                let appA = FirebaseApp(name: "plist-a", options: makeOptions())
                let checkA = try #require(AppCheck.appCheck(app: appA))
                #expect(checkA.isTokenAutoRefreshEnabled == false)

                let channel = MockAppCheckBridgeChannel { _, _ in }
                let bridge = PyricBridgeClient(channel: channel)
                let appB = FirebaseApp(name: "plist-b", options: makeOptions())
                let checkB = AppCheck.appCheck(app: appB, bridgeClient: bridge)
                #expect(checkB.isTokenAutoRefreshEnabled == false)
                await bridge.disconnect()

                AppCheck.setAppCheckProviderFactory(nil)
                FirebaseApp.configure(options: makeOptions())
                let unconfigured = AppCheck.appCheck()
                #expect(unconfigured.isTokenAutoRefreshEnabled == false)

                // AppCheck.reset() clears the test bundle override back to Bundle.main.
                AppCheck.reset()
                AppCheck.setAppCheckProviderFactory(AppCheckDebugProviderFactory())
                let appC = FirebaseApp(name: "plist-c", options: makeOptions())
                let checkC = try #require(AppCheck.appCheck(app: appC))
                #expect(checkC.isTokenAutoRefreshEnabled == AppCheckAutoRefreshPolicy.defaultEnabled(in: .main))
            }
        }
    }

    @Test("Re-enabling at buffer boundary or after expiry renews immediately, preserves active timer on redundant true, and coalesces post-expiry")
    func reenableBoundaryRedundantTrueAndPostExpiryCoalescing() async throws {
        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            defer { AppCheck.reset() }
            let clock = LifecycleClock(Self.base)
            let sleeps = AppCheckSleepRecorder()
            defer { sleeps.cancelAll() }
            let provider = ScriptedProvider(
                clock: clock,
                outcomes: [
                    .token("jwt-1", ttl: 3600),
                    .token("jwt-2", ttl: 3600),
                    .hold,
                ]
            )
            let center = NotificationCenter()
            let recorder = LifecycleNotificationRecorder()
            let appCheck = AppCheck.createForTesting(
                app: FirebaseApp(name: "unit-reenable", options: makeOptions()),
                providerFactory: provider,
                notificationCenter: center,
                isTokenAutoRefreshEnabled: true,
                clockNow: { clock.now() },
                sleepNanoseconds: { try await sleeps.sleep($0) }
            )
            let obs = observeAppCheckNotifications(on: appCheck, center: center, into: recorder)
            defer { center.removeObserver(obs) }

            _ = try await appCheck.token(forcingRefresh: false)
            let firstSleep = try await sleeps.waitForPending(
                nanoseconds: secondsToNs(3300),
                reason: "initial 55m sleep"
            )

            // Redundant `true` keeps the exact same armed timer without cancelling or drifting.
            clock.set(Self.base.addingTimeInterval(3299))
            appCheck.isTokenAutoRefreshEnabled = true
            try await Task.sleep(nanoseconds: 20_000_000)
            #expect(firstSleep.isPending)
            #expect(sleeps.all().count == 1)

            // Disabling cancels; re-enabling at exact exp - 300s renews immediately (no 150s sleep).
            appCheck.isTokenAutoRefreshEnabled = false
            try await waitUntilAppCheckCondition(reason: "first sleep cancelled") { firstSleep.isCancelled }
            clock.set(Self.base.addingTimeInterval(3300))
            appCheck.isTokenAutoRefreshEnabled = true
            try await waitUntilAppCheckCondition(reason: "boundary renewal") { recorder.count() == 2 }
            #expect(recorder.tokens() == ["jwt-1", "jwt-2"])
            let secondSleep = try await sleeps.waitForPending(
                nanoseconds: secondsToNs(3300),
                excluding: [firstSleep.id],
                reason: "second 55m sleep"
            )

            // Re-enabling after expiry starts a non-forced renewal that coalesces with token(forcingRefresh: false).
            appCheck.isTokenAutoRefreshEnabled = false
            try await waitUntilAppCheckCondition(reason: "second sleep cancelled") { secondSleep.isCancelled }
            clock.set(Self.base.addingTimeInterval(3300 + 3660))
            appCheck.isTokenAutoRefreshEnabled = true
            try await waitUntilAppCheckCondition(reason: "post-expiry renewal started") {
                provider.heldCount() == 1
            }
            let joiner = Task { try await appCheck.token(forcingRefresh: false) }
            try await Task.sleep(nanoseconds: 20_000_000)
            #expect(provider.callCount() == 3)
            let jwt3 = AppCheckToken(token: "jwt-3", expirationDate: clock.now().addingTimeInterval(3600))
            provider.resolveHeld(at: 0, token: jwt3, error: nil)
            #expect(try await joiner.value == jwt3)
            #expect(provider.callCount() == 3)
            #expect(recorder.tokens() == ["jwt-1", "jwt-2", "jwt-3"])
        }
    }

    @Test("Failed proactive refreshes retry with 30s-to-16m exponential backoff and reset on success or disable")
    func exponentialBackoffProgressionAndResets() async throws {
        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            defer { AppCheck.reset() }
            let clock = LifecycleClock(Self.base)
            let sleeps = AppCheckSleepRecorder()
            defer { sleeps.cancelAll() }
            let provider = ScriptedProvider(
                clock: clock,
                outcomes: [
                    .token("jwt-1", ttl: 3600),
                    .error(.unknown),
                    .error(.serverUnreachable),
                    .error(.unknown),
                    .error(.unknown),
                    .error(.unknown),
                    .error(.unknown),
                    .error(.unknown),
                    .token("jwt-2", ttl: 3600),
                    .error(.serverUnreachable),
                    .error(.serverUnreachable),
                    .error(.serverUnreachable),
                    .token("jwt-3", ttl: 3600),
                ]
            )
            let appCheck = AppCheck.createForTesting(
                app: FirebaseApp(name: "unit-backoff", options: makeOptions()),
                providerFactory: provider,
                isTokenAutoRefreshEnabled: true,
                clockNow: { clock.now() },
                sleepNanoseconds: { try await sleeps.sleep($0) }
            )

            _ = try await appCheck.token(forcingRefresh: false)
            var seen: Set<UUID> = []
            let initial = try await sleeps.waitForPending(nanoseconds: secondsToNs(3300), reason: "initial")
            seen.insert(initial.id)
            clock.set(Self.base.addingTimeInterval(3300))
            initial.fire()

            var lastRetry: CapturedAppCheckSleep?
            for (idx, expectedSec) in [30, 60, 120, 240, 480, 960, 960].enumerated() {
                let retry = try await sleeps.waitForPending(
                    nanoseconds: secondsToNs(UInt64(expectedSec)),
                    excluding: seen,
                    reason: "retry \(idx + 1)"
                )
                seen.insert(retry.id)
                if idx == 1 {
                    // Redundant `true` must not bypass the active 60s backoff timer.
                    appCheck.isTokenAutoRefreshEnabled = true
                    try await Task.sleep(nanoseconds: 15_000_000)
                    #expect(retry.isPending)
                    #expect(provider.callCount() == 3)
                }
                lastRetry = retry
                if idx < 6 {
                    retry.fire()
                }
            }
            try #require(lastRetry).fire()
            let afterSuccess = try await sleeps.waitForPending(
                nanoseconds: secondsToNs(3300),
                excluding: seen,
                reason: "55m after recovery"
            )
            seen.insert(afterSuccess.id)
            #expect((try await appCheck.token(forcingRefresh: false)).token == "jwt-2")

            // Success resets backoff back to 30s, then 60s.
            clock.set(Self.base.addingTimeInterval(6600))
            afterSuccess.fire()
            let reset30 = try await sleeps.waitForPending(nanoseconds: secondsToNs(30), excluding: seen, reason: "reset 30s")
            seen.insert(reset30.id)
            reset30.fire()
            let next60 = try await sleeps.waitForPending(nanoseconds: secondsToNs(60), excluding: seen, reason: "next 60s")
            seen.insert(next60.id)

            // Disabling and re-enabling cancels 60s and resets backoff back to 30s.
            appCheck.isTokenAutoRefreshEnabled = false
            try await waitUntilAppCheckCondition(reason: "60s cancelled") { next60.isCancelled }
            appCheck.isTokenAutoRefreshEnabled = true
            let afterToggle30 = try await sleeps.waitForPending(
                nanoseconds: secondsToNs(30),
                excluding: seen,
                reason: "30s after disable/enable"
            )
            afterToggle30.fire()
            _ = try await sleeps.waitForPending(
                nanoseconds: secondsToNs(3300),
                excluding: seen,
                reason: "final 55m"
            )
            #expect((try await appCheck.token(forcingRefresh: false)).token == "jwt-3")
        }
    }

    @Test("Suppresses stale retries on mid-flight disable, dispose, or overlapping succeeding mint")
    func suppressesStaleRetriesAcrossRaces() async throws {
        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            defer { AppCheck.reset() }

            // 1. Mid-flight disable and mid-flight dispose do not arm a retry after failure.
            for mode in ["disable", "dispose"] {
                let clock = LifecycleClock(Self.base)
                let sleeps = AppCheckSleepRecorder()
                defer { sleeps.cancelAll() }
                let provider = ScriptedProvider(clock: clock, outcomes: [.token("jwt-1", ttl: 3600), .hold])
                let appCheck = AppCheck.createForTesting(
                    app: FirebaseApp(name: "unit-stale-\(mode)", options: makeOptions()),
                    providerFactory: provider,
                    isTokenAutoRefreshEnabled: true,
                    clockNow: { clock.now() },
                    sleepNanoseconds: { try await sleeps.sleep($0) }
                )
                _ = try await appCheck.token(forcingRefresh: false)
                let s0 = try await sleeps.waitForPending(nanoseconds: secondsToNs(3300), reason: "initial")
                s0.fire()
                try await waitUntilAppCheckCondition(reason: "held") { provider.heldCount() == 1 }
                if mode == "disable" {
                    appCheck.isTokenAutoRefreshEnabled = false
                } else {
                    AppCheck.reset()
                }
                provider.resolveHeld(at: 0, token: nil, error: AppCheckErrorCode.serverUnreachable)
                try await Task.sleep(nanoseconds: 30_000_000)
                #expect(sleeps.pending().isEmpty)
            }

            // 2. Manual forceRefresh succeeding while auto-refresh fails keeps the fresh 55m timer.
            let clockA = LifecycleClock(Self.base)
            let sleepsA = AppCheckSleepRecorder()
            defer { sleepsA.cancelAll() }
            let provA = ScriptedProvider(clock: clockA, outcomes: [.token("a1", ttl: 3600), .hold, .token("a2", ttl: 3600)])
            let checkA = AppCheck.createForTesting(
                app: FirebaseApp(name: "unit-stale-manual", options: makeOptions()),
                providerFactory: provA,
                isTokenAutoRefreshEnabled: true,
                clockNow: { clockA.now() },
                sleepNanoseconds: { try await sleepsA.sleep($0) }
            )
            _ = try await checkA.token(forcingRefresh: false)
            let sA0 = try await sleepsA.waitForPending(nanoseconds: secondsToNs(3300), reason: "a1")
            sA0.fire()
            try await waitUntilAppCheckCondition(reason: "auto held") { provA.heldCount() == 1 }
            #expect((try await checkA.token(forcingRefresh: true)).token == "a2")
            let sA1 = try await sleepsA.waitForPending(nanoseconds: secondsToNs(3300), excluding: [sA0.id], reason: "a2")
            provA.resolveHeld(at: 0, token: nil, error: AppCheckErrorCode.unknown)
            try await Task.sleep(nanoseconds: 30_000_000)
            #expect(sA1.isPending)
            #expect(sleepsA.pending().map(\.nanoseconds) == [secondsToNs(3300)])

            // 3. Timer observes a failing later manual mint, then falls through to an earlier succeeding mint.
            let clockB = LifecycleClock(Self.base)
            let sleepsB = AppCheckSleepRecorder()
            defer { sleepsB.cancelAll() }
            let provB = ScriptedProvider(clock: clockB, outcomes: [.token("b1", ttl: 3600), .hold, .hold])
            let checkB = AppCheck.createForTesting(
                app: FirebaseApp(name: "unit-stale-overlap", options: makeOptions()),
                providerFactory: provB,
                isTokenAutoRefreshEnabled: true,
                clockNow: { clockB.now() },
                sleepNanoseconds: { try await sleepsB.sleep($0) }
            )
            _ = try await checkB.token(forcingRefresh: false)
            let sB0 = try await sleepsB.waitForPending(nanoseconds: secondsToNs(3300), reason: "b1")
            let m1 = Task { try await checkB.token(forcingRefresh: true) }
            try await waitUntilAppCheckCondition(reason: "m1 held") { provB.heldCount() == 1 }
            let m2 = Task { try await checkB.token(forcingRefresh: true) }
            try await waitUntilAppCheckCondition(reason: "m2 held") { provB.heldCount() == 2 }
            sB0.fire()
            try await Task.sleep(nanoseconds: 20_000_000)
            #expect(provB.callCount() == 3)
            provB.resolveHeld(at: 1, token: nil, error: AppCheckErrorCode.serverUnreachable)
            await #expect(throws: AppCheckErrorCode.self) { _ = try await m2.value }
            try await Task.sleep(nanoseconds: 20_000_000)
            #expect(sleepsB.pending().isEmpty)
            provB.resolveHeld(
                at: 0,
                token: AppCheckToken(token: "b2", expirationDate: clockB.now().addingTimeInterval(3600)),
                error: nil
            )
            #expect((try await m1.value).token == "b2")
            _ = try await sleepsB.waitForPending(nanoseconds: secondsToNs(3300), excluding: [sB0.id], reason: "b2")
            #expect(sleepsB.all().allSatisfy { $0.nanoseconds != secondsToNs(30) })
        }
    }

    @Test("Serializes notifications, reschedules on duplicate token, cancels on reconfigure, and releases on deinit")
    func notificationsDuplicateRescheduleReconfigureAndDeinit() async throws {
        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            AppCheck.reset()
            FirebaseApp.resetAppsForTesting()
            defer {
                AppCheck.reset()
                FirebaseApp.resetAppsForTesting()
            }

            let clock = LifecycleClock(Self.base)
            let sleeps = AppCheckSleepRecorder()
            defer { sleeps.cancelAll() }
            let provider = ScriptedProvider(
                clock: clock,
                outcomes: [
                    .token("same-jwt", ttl: 3600),
                    .token("same-jwt", ttl: 7200),
                    .hold,
                    .hold,
                ]
            )
            let center = NotificationCenter()
            let log = StringLog()
            FirebaseApp.configure(options: makeOptions())
            let defaultApp = try #require(FirebaseApp.app())
            let appCheck = AppCheck.createForTesting(
                app: defaultApp,
                providerFactory: provider,
                notificationCenter: center,
                isTokenAutoRefreshEnabled: true,
                clockNow: { clock.now() },
                sleepNanoseconds: { try await sleeps.sleep($0) }
            )
            let obs = center.addObserver(forName: .AppCheckTokenDidChange, object: appCheck, queue: nil) { note in
                let tok = note.userInfo?[AppCheckTokenNotificationKey] as? String ?? ""
                let name = note.userInfo?[AppCheckAppNameNotificationKey] as? String ?? ""
                let enabled = appCheck.isTokenAutoRefreshEnabled
                log.append("enter:\(tok):\(name):\(enabled)")
                if tok == "ord-1" {
                    Thread.sleep(forTimeInterval: 0.04)
                }
                log.append("exit:\(tok)")
            }
            defer { center.removeObserver(obs) }

            _ = try await appCheck.token(forcingRefresh: false)
            let s1 = try await sleeps.waitForPending(nanoseconds: secondsToNs(3300), reason: "3300s")
            // Duplicate JWT skips notification but updates expirationDate and reschedules to 6900s.
            let dup = try await appCheck.token(forcingRefresh: true)
            #expect(dup.expirationDate == Self.base.addingTimeInterval(7200))
            let s2 = try await sleeps.waitForPending(nanoseconds: secondsToNs(6900), reason: "6900s")
            #expect(s1.isCancelled)
            #expect(log.snapshot() == ["enter:same-jwt:[DEFAULT]:true", "exit:same-jwt"])

            // Concurrent commits never interleave or invert notification delivery.
            let t1 = Task { try await appCheck.token(forcingRefresh: true) }
            try await waitUntilAppCheckCondition(reason: "ord-1 held") { provider.heldCount() == 1 }
            let t2 = Task { try await appCheck.token(forcingRefresh: true) }
            try await waitUntilAppCheckCondition(reason: "ord-2 held") { provider.heldCount() == 2 }
            provider.resolveHeld(
                at: 0,
                token: AppCheckToken(token: "ord-1", expirationDate: Self.base.addingTimeInterval(3600)),
                error: nil
            )
            try await waitUntilAppCheckCondition(reason: "ord-1 entered") {
                log.snapshot().contains("enter:ord-1:[DEFAULT]:true")
            }
            provider.resolveHeld(
                at: 1,
                token: AppCheckToken(token: "ord-2", expirationDate: Self.base.addingTimeInterval(3600)),
                error: nil
            )
            _ = try await (t1.value, t2.value)
            #expect(log.snapshot() == [
                "enter:same-jwt:[DEFAULT]:true",
                "exit:same-jwt",
                "enter:ord-1:[DEFAULT]:true",
                "exit:ord-1",
                "enter:ord-2:[DEFAULT]:true",
                "exit:ord-2",
            ])
            let s3 = try await sleeps.waitForPending(
                nanoseconds: secondsToNs(3300),
                excluding: [s1.id, s2.id],
                reason: "ord-2 sleep"
            )
            // Reconfiguring the same FirebaseApp name disposes the old instance and cancels its timer.
            FirebaseApp.configure(options: makeOptions())
            try await waitUntilAppCheckCondition(reason: "reconfigure cancels timer") { s3.isCancelled }

            // A standalone AppCheck instance is not retained by an armed auto-refresh sleep.
            let deinitSleeps = AppCheckSleepRecorder()
            defer { deinitSleeps.cancelAll() }
            let deinitProvider = ScriptedProvider(clock: clock, outcomes: [.token("d-1", ttl: 3600)])
            weak var weakCheck: AppCheck?
            let armed: CapturedAppCheckSleep
            do {
                let standalone = AppCheck(
                    app: FirebaseApp(name: "unit-deinit", options: makeOptions()),
                    provider: deinitProvider,
                    isTokenAutoRefreshEnabled: true,
                    clockNow: { clock.now() },
                    sleepNanoseconds: { try await deinitSleeps.sleep($0) }
                )
                weakCheck = standalone
                _ = try await standalone.token(forcingRefresh: false)
                armed = try await deinitSleeps.waitForPending(nanoseconds: secondsToNs(3300), reason: "deinit sleep")
            }
            try await waitUntilAppCheckCondition(reason: "deinit cancels sleep") { armed.isCancelled }
            #expect(weakCheck == nil)
        }
    }
}
