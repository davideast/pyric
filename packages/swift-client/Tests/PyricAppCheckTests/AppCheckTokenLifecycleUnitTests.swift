import Foundation
import Testing
@testable import PyricAppCheck
import PyricFirestore

private final class ControlledTokenProvider: NSObject, AppCheckProvider, AppCheckProviderFactory, @unchecked Sendable {
    typealias Handler = @Sendable (AppCheckToken?, Error?) -> Void

    private let lock = NSLock()
    private var standardHandlers: [Handler] = []
    private var limitedCount = 0
    private var autoReplyAfter: Int?
    private var standardCount = 0

    func createProvider(with app: FirebaseApp) -> (any AppCheckProvider)? {
        _ = app
        return self
    }

    func setAutoReplyAfter(_ threshold: Int?) {
        lock.withLock { autoReplyAfter = threshold }
    }

    func getToken(completion handler: @escaping Handler) {
        let immediateSeq: Int? = lock.withLock {
            standardCount += 1
            if let threshold = autoReplyAfter, standardCount > threshold {
                return standardCount
            }
            standardHandlers.append(handler)
            return nil
        }
        if let seq = immediateSeq {
            handler(
                AppCheckToken(token: "auto-jwt-\(seq)", expirationDate: Date().addingTimeInterval(3600)),
                nil
            )
        }
    }

    func getLimitedUseToken(completion handler: @escaping Handler) {
        let seq = lock.withLock {
            limitedCount += 1
            return limitedCount
        }
        handler(
            AppCheckToken(token: "limited-jwt-\(seq)", expirationDate: Date().addingTimeInterval(300)),
            nil
        )
    }

    func standardCallCount() -> Int { lock.withLock { standardCount } }
    func limitedCallCount() -> Int { lock.withLock { limitedCount } }
    func pendingCount() -> Int { lock.withLock { standardHandlers.count } }

    func waitForPending(_ count: Int) async throws {
        let deadline = Date().addingTimeInterval(5.0)
        while pendingCount() < count && Date() < deadline {
            try await Task.sleep(nanoseconds: 2_000_000)
        }
        #expect(pendingCount() >= count)
    }

    func resolve(at index: Int, token: AppCheckToken?, error: Error?) {
        let handler = lock.withLock { standardHandlers[index] }
        handler(token, error)
    }
}

private final class ReentrancyGuard: @unchecked Sendable {
    private let lock = NSRecursiveLock()
    private var returned = false

    func runCall(_ body: () -> Void) {
        lock.withLock {
            body()
            returned = true
        }
    }

    func hasReturned() -> Bool {
        lock.withLock { returned }
    }
}

@Suite("PyricAppCheck Token Lifecycle Unit Suite", .serialized)
struct AppCheckTokenLifecycleUnitTests {
    private func makeApp(name: String) -> FirebaseApp {
        FirebaseApp(
            name: name,
            options: FirebaseOptions(
                projectID: "demo-appcheck-unit",
                googleAppID: "1:111111111111:ios:unitapp"
            )
        )
    }

    @Test("Failed in-flight standard mint clears before any joiner resumes so immediate retries succeed")
    func failedInFlightMintClearsBeforeJoinerRetry() async throws {
        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            defer { AppCheck.reset() }

            for iteration in 0..<30 {
                let provider = ControlledTokenProvider()
                provider.setAutoReplyAfter(1)
                let center = NotificationCenter()
                let recorder = LifecycleNotificationRecorder()
                let appCheck = AppCheck.createForTesting(
                    app: makeApp(name: "unit-fail-retry-\(iteration)"),
                    providerFactory: provider,
                    notificationCenter: center,
                    isTokenAutoRefreshEnabled: false
                )
                let observer = observeAppCheckNotifications(on: appCheck, center: center, into: recorder)
                defer { center.removeObserver(observer) }

                let owner = Task.detached(priority: .background) { () -> Bool in
                    do {
                        _ = try await appCheck.token(forcingRefresh: false)
                        return false
                    } catch AppCheckErrorCode.serverUnreachable {
                        return true
                    }
                }
                try await provider.waitForPending(1)

                let entered = LifecycleCounter()
                let joiners = (0..<4).map { _ in
                    Task.detached(priority: .high) { () -> AppCheckToken in
                        entered.increment()
                        var failedFirst = false
                        do {
                            _ = try await appCheck.token(forcingRefresh: false)
                        } catch AppCheckErrorCode.serverUnreachable {
                            failedFirst = true
                        }
                        #expect(failedFirst)
                        return try await appCheck.token(forcingRefresh: false)
                    }
                }
                try await waitUntilCount(entered, reaches: 4)
                try await Task.sleep(nanoseconds: 2_000_000)

                provider.resolve(at: 0, token: nil, error: AppCheckErrorCode.serverUnreachable)
                #expect(try await owner.value == true)
                for joiner in joiners {
                    let recovered = try await joiner.value
                    #expect(recovered.token == "auto-jwt-2")
                }
                #expect(provider.standardCallCount() == 2)
                #expect(recorder.tokens() == ["auto-jwt-2"])
            }
        }
    }

    @Test("Overlapping failed forced refresh preserves an earlier succeeding mint in either completion order")
    func overlappingFailedForceRefreshPreservesEarlierMint() async throws {
        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            defer { AppCheck.reset() }

            // Order 1: forced fails before earlier unforced mint completes.
            let providerA = ControlledTokenProvider()
            providerA.setAutoReplyAfter(2)
            let centerA = NotificationCenter()
            let recA = LifecycleNotificationRecorder()
            let checkA = AppCheck.createForTesting(
                app: makeApp(name: "unit-overlap-a"),
                providerFactory: providerA,
                notificationCenter: centerA,
                isTokenAutoRefreshEnabled: false
            )
            let obsA = observeAppCheckNotifications(on: checkA, center: centerA, into: recA)
            defer { centerA.removeObserver(obsA) }

            let slowA = Task { try await checkA.token(forcingRefresh: false) }
            try await providerA.waitForPending(1)
            let forcedA = Task { try await checkA.token(forcingRefresh: true) }
            try await providerA.waitForPending(2)

            providerA.resolve(at: 1, token: nil, error: AppCheckErrorCode.unknown)
            await #expect(throws: AppCheckErrorCode.self) {
                _ = try await forcedA.value
            }
            #expect(recA.count() == 0)

            let tokenA = AppCheckToken(token: "tok-a1", expirationDate: Date().addingTimeInterval(3600))
            providerA.resolve(at: 0, token: tokenA, error: nil)
            #expect(try await slowA.value == tokenA)
            #expect(recA.tokens() == ["tok-a1"])
            #expect(try await checkA.token(forcingRefresh: false) == tokenA)
            #expect(providerA.standardCallCount() == 2)

            // Order 2: earlier unforced mint completes while forced is still in flight, then forced fails.
            let providerB = ControlledTokenProvider()
            providerB.setAutoReplyAfter(2)
            let centerB = NotificationCenter()
            let recB = LifecycleNotificationRecorder()
            let checkB = AppCheck.createForTesting(
                app: makeApp(name: "unit-overlap-b"),
                providerFactory: providerB,
                notificationCenter: centerB,
                isTokenAutoRefreshEnabled: false
            )
            let obsB = observeAppCheckNotifications(on: checkB, center: centerB, into: recB)
            defer { centerB.removeObserver(obsB) }

            let slowB = Task { try await checkB.token(forcingRefresh: false) }
            try await providerB.waitForPending(1)
            let forcedB = Task { try await checkB.token(forcingRefresh: true) }
            try await providerB.waitForPending(2)

            let tokenB = AppCheckToken(token: "tok-b1", expirationDate: Date().addingTimeInterval(3600))
            providerB.resolve(at: 0, token: tokenB, error: nil)
            #expect(try await slowB.value == tokenB)
            #expect(recB.tokens() == ["tok-b1"])

            providerB.resolve(at: 1, token: nil, error: AppCheckErrorCode.serverUnreachable)
            await #expect(throws: AppCheckErrorCode.self) {
                _ = try await forcedB.value
            }
            #expect(try await checkB.token(forcingRefresh: false) == tokenB)
            #expect(recB.tokens() == ["tok-b1"])
            #expect(providerB.standardCallCount() == 2)

            // Disposal while a mint is in flight suppresses caching and AppCheckTokenDidChange.
            providerB.setAutoReplyAfter(nil)
            let pendingAfterReset = Task { try await checkB.token(forcingRefresh: true) }
            try await providerB.waitForPending(3)
            AppCheck.reset()
            let lateToken = AppCheckToken(token: "tok-b3", expirationDate: Date().addingTimeInterval(3600))
            providerB.resolve(at: 2, token: lateToken, error: nil)
            _ = try await pendingAfterReset.value
            #expect(recB.tokens() == ["tok-b1"])
            await #expect(throws: AppCheckErrorCode.self) {
                _ = try await checkB.token(forcingRefresh: false)
            }
        }
    }

    @Test("Completion-handler token calls coalesce, deliver errors asynchronously, and isolate limitedUseToken(completion:)")
    func completionHandlersCoalesceAndDeliverAsynchronously() async throws {
        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            defer { AppCheck.reset() }

            let unconfigured = AppCheck.createForTesting(
                app: makeApp(name: "unit-unconfigured-async"),
                providerFactory: nil,
                isTokenAutoRefreshEnabled: false
            )
            let guardState = ReentrancyGuard()
            let wasAsync: Bool = await withCheckedContinuation { continuation in
                guardState.runCall {
                    unconfigured.token(forcingRefresh: false) { _, _ in
                        continuation.resume(returning: guardState.hasReturned())
                    }
                }
            }
            #expect(wasAsync)

            let provider = ControlledTokenProvider()
            let center = NotificationCenter()
            let recorder = LifecycleNotificationRecorder()
            let appCheck = AppCheck.createForTesting(
                app: makeApp(name: "unit-completion-coalesce"),
                providerFactory: provider,
                notificationCenter: center,
                isTokenAutoRefreshEnabled: false
            )
            let observer = observeAppCheckNotifications(on: appCheck, center: center, into: recorder)
            defer { center.removeObserver(observer) }

            let first = Task { try await tokenViaCompletion(appCheck, forcingRefresh: false) }
            try await provider.waitForPending(1)
            let second = Task { try await appCheck.token(forcingRefresh: false) }
            let limited = try await limitedUseViaCompletion(appCheck)
            #expect(limited.token == "limited-jwt-1")
            #expect(provider.limitedCallCount() == 1)
            #expect(recorder.count() == 0)

            let minted = AppCheckToken(token: "std-jwt-1", expirationDate: Date().addingTimeInterval(3600))
            provider.resolve(at: 0, token: minted, error: nil)
            #expect(try await first.value == minted)
            #expect(try await second.value == minted)
            #expect(provider.standardCallCount() == 1)
            #expect(recorder.tokens() == ["std-jwt-1"])
        }
    }

    @Test("AppCheckToken clamps extreme epoch-millisecond conversions and preserves NSObject equality and hashing")
    func appCheckTokenModelAndExtremeEpochMillis() async throws {
        let baseDate = Date(timeIntervalSince1970: 1_700_000_000.5)
        let a = AppCheckToken(token: "jwt-a", expirationDate: baseDate)
        let b = AppCheckToken(token: "jwt-a", expireTimeMillis: 1_700_000_000_500)
        let c = AppCheckToken(token: "jwt-b", expirationDate: baseDate)
        #expect(a == b && a.isEqual(b) && a.hash == b.hash)
        #expect(a != c && !a.isEqual(c))
        #expect(!a.isEqual(nil) && !a.isEqual(NSObject()))
        #expect(Set([a, b, c]).count == 2)
        #expect(NSSet(array: [a, b, c]).count == 2)

        #expect(AppCheckToken(token: "jwt", expirationDate: .distantFuture).expireTimeMillis > 0)
        #expect(AppCheckToken(token: "jwt", expirationDate: .distantPast).expireTimeMillis < 0)
        #expect(AppCheckToken(token: "jwt", expireTimeMillis: Int64.max).expireTimeMillis == Int64.max)
        #expect(AppCheckToken(token: "jwt", expireTimeMillis: Int64.min).expireTimeMillis == Int64.min)
        #expect(
            AppCheckToken(token: "jwt", expirationDate: Date(timeIntervalSince1970: .infinity))
                .expireTimeMillis == Int64.max
        )
        #expect(
            AppCheckToken(token: "jwt", expirationDate: Date(timeIntervalSince1970: -.infinity))
                .expireTimeMillis == Int64.min
        )
        #expect(
            AppCheckToken(token: "jwt", expirationDate: Date(timeIntervalSince1970: .nan))
                .expireTimeMillis == 0
        )

        let channel = MockAppCheckBridgeChannel { frame, transport in
            let type = frame["type"]?.stringValue
            if type == "attach" {
                transport.sendFromServer([
                    "type": "attach-ack",
                    "protocol": 1,
                    "peerConnected": true,
                    "clientSessionId": "swift-appcheck-overflow",
                ])
                return
            }
            if type == "worker-op", let id = frame["id"]?.stringValue {
                transport.sendFromServer([
                    "type": "worker-res",
                    "id": id,
                    "ok": true,
                    "value": [
                        "token": "overflow-jwt",
                        "expireTimeMillis": 1.0e30,
                    ],
                ])
            }
        }
        let bridge = PyricBridgeClient(channel: channel)
        let decoded = try await bridge.appCheckGetToken(
            appId: "1:111111111111:ios:unitapp",
            projectId: "demo-appcheck-unit",
            provider: "debug",
            forcingRefresh: true
        )
        #expect(decoded.token == "overflow-jwt")
        #expect(decoded.expireTimeMillis == Int64.max)
        await bridge.disconnect()
    }
}
