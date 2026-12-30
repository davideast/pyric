import Foundation
import Testing
import PyricAppCheck
import PyricFirestore

private let nsPerSecond: UInt64 = 1_000_000_000
private let refreshLeadNs: UInt64 = 3300 * nsPerSecond
private let initialRetryNs: UInt64 = 30 * nsPerSecond
private let oneYearSeconds: UInt64 = 86_400 * 365
private let oneYearNs: UInt64 = oneYearSeconds * nsPerSecond

private func makeLongSleepRecorder() -> AppCheckSleepRecorder {
    AppCheckSleepRecorder { nanoseconds in
        nanoseconds >= 10 * nsPerSecond
    }
}

extension AppCheckAutoRefreshLiveHostTests {
    @Test("Chains 55-minute renewals, replaces short timers on forced refresh, and cancels on app.delete and reset")
    func chainsReplacesAndCancelsScheduledRenewalsOverLiveHost() async throws {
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

            let base = Date(timeIntervalSince1970: floor(Date().timeIntervalSince1970))
            let bridge = makeSharedBridge(control)
            try await bridge.connect()
            let chainSleeps = makeLongSleepRecorder()
            let replaceSleeps = makeLongSleepRecorder()
            let deleteSleeps = makeLongSleepRecorder()
            let flightSleeps = makeLongSleepRecorder()
            defer {
                chainSleeps.cancelAll()
                replaceSleeps.cancelAll()
                deleteSleeps.cancelAll()
                flightSleeps.cancelAll()
            }

            do {
                // 1. Multi-cycle chaining (c1 -> c2 -> c3) with exact 55-minute (3300 s) sleeps.
                let chainClock = LifecycleClock(base)
                let chainApp = FirebaseApp(name: "ar-chain", options: makeOptions(appId: Self.appChain))
                let chain = AppCheck.createForTesting(
                    app: chainApp, providerFactory: AppCheckDebugProviderFactory(), bridgeClient: bridge,
                    isTokenAutoRefreshEnabled: true, clockNow: { chainClock.now() },
                    sleepNanoseconds: { try await chainSleeps.sleep($0) }
                )
                let chainRec = LifecycleNotificationRecorder()
                let chainObs = observeAppCheckNotifications(on: chain, into: chainRec)
                defer { NotificationCenter.default.removeObserver(chainObs) }

                try await control.setClock(base)
                let c1 = try await chain.token(forcingRefresh: false)
                let cs1 = try await chainSleeps.waitForPending(nanoseconds: refreshLeadNs, reason: "chain c1 55m")

                let step1 = base.addingTimeInterval(3300)
                try await control.setClock(step1)
                chainClock.set(step1)
                cs1.fire()
                let cs2 = try await chainSleeps.waitForPending(
                    nanoseconds: refreshLeadNs, excluding: [cs1.id], reason: "chain c2 55m"
                )

                let step2 = base.addingTimeInterval(6600)
                try await control.setClock(step2)
                chainClock.set(step2)
                cs2.fire()
                let cs3 = try await chainSleeps.waitForPending(
                    nanoseconds: refreshLeadNs, excluding: [cs1.id, cs2.id], reason: "chain c3 55m"
                )
                try await waitUntilAppCheckCondition(reason: "chain 3 notifications") { chainRec.count() == 3 }
                #expect(Set(chainRec.tokens()).count == 3)
                #expect(chainRec.tokens()[0] == c1.token)
                #expect((try await chain.token(forcingRefresh: false)).token == chainRec.tokens()[2])
                await chainApp.delete()
                try await waitUntilAppCheckCondition(reason: "chain c3 cancelled") { cs3.isCancelled }

                // 2. Manual token(forcingRefresh: true) replaces an armed short timer with a 55m timer.
                let repClock = LifecycleClock(base)
                let repApp = FirebaseApp(name: "ar-replace", options: makeOptions(appId: Self.appReplace))
                let rep = AppCheck.createForTesting(
                    app: repApp, providerFactory: AppCheckDebugProviderFactory(), bridgeClient: bridge,
                    isTokenAutoRefreshEnabled: true, clockNow: { repClock.now() },
                    sleepNanoseconds: { try await replaceSleeps.sleep($0) }
                )
                let repRec = LifecycleNotificationRecorder()
                let repObs = observeAppCheckNotifications(on: rep, into: repRec)
                defer { NotificationCenter.default.removeObserver(repObs) }

                try await control.setClock(base)
                let r1 = try await rep.token(forcingRefresh: false)
                _ = try await replaceSleeps.waitForPending(nanoseconds: refreshLeadNs, reason: "rep r1 55m")
                rep.isTokenAutoRefreshEnabled = false
                try await control.setClock(base.addingTimeInterval(3300))
                repClock.set(base.addingTimeInterval(3299.5))
                rep.isTokenAutoRefreshEnabled = true
                let r2 = try await rep.token(forcingRefresh: true)
                #expect(r2.token != r1.token)
                _ = try await replaceSleeps.waitForPending(
                    nanoseconds: refreshLeadNs + 500_000_000,
                    reason: "rep r2 replacement sleep"
                )
                try await Task.sleep(nanoseconds: 600_000_000)
                #expect(repRec.tokens() == [r1.token, r2.token])
                await repApp.delete()

                // 3. app.delete() cancels an armed real short timer before any wire op fires.
                let delClock = LifecycleClock(base)
                let delApp = FirebaseApp(name: "ar-delete", options: makeOptions(appId: Self.appDelete))
                let del = AppCheck.createForTesting(
                    app: delApp, providerFactory: AppCheckDebugProviderFactory(), bridgeClient: bridge,
                    isTokenAutoRefreshEnabled: true, clockNow: { delClock.now() },
                    sleepNanoseconds: { try await deleteSleeps.sleep($0) }
                )
                let delRec = LifecycleNotificationRecorder()
                let delObs = observeAppCheckNotifications(on: del, into: delRec)
                defer { NotificationCenter.default.removeObserver(delObs) }

                try await control.setClock(base)
                let d1 = try await del.token(forcingRefresh: false)
                del.isTokenAutoRefreshEnabled = false
                delClock.set(base.addingTimeInterval(3299.75))
                del.isTokenAutoRefreshEnabled = true
                await delApp.delete()
                try await Task.sleep(nanoseconds: 350_000_000)
                #expect(delRec.tokens() == [d1.token])

                // 4. AppCheck.reset() drops an in-flight auto-refresh reply with no notification or retry.
                let flClock = LifecycleClock(base)
                let flApp = FirebaseApp(name: "ar-delete-flight", options: makeOptions(appId: Self.appDeleteInFlight))
                let fl = AppCheck.createForTesting(
                    app: flApp, providerFactory: AppCheckDebugProviderFactory(), bridgeClient: bridge,
                    isTokenAutoRefreshEnabled: true, clockNow: { flClock.now() },
                    sleepNanoseconds: { try await flightSleeps.sleep($0) }
                )
                let flRec = LifecycleNotificationRecorder()
                let flObs = observeAppCheckNotifications(on: fl, into: flRec)
                defer { NotificationCenter.default.removeObserver(flObs) }

                let df1 = try await fl.token(forcingRefresh: false)
                let fs1 = try await flightSleeps.waitForPending(nanoseconds: refreshLeadNs, reason: "flight 55m")
                try await control.setClock(step1)
                flClock.set(step1)
                try await control.setHold(appId: Self.appDeleteInFlight, enabled: true)
                fs1.fire()
                let seqs = try await control.waitHeld(appId: Self.appDeleteInFlight, count: 1)
                AppCheck.reset()
                try await control.setHold(appId: Self.appDeleteInFlight, enabled: false)
                for seq in seqs {
                    try await control.release(appId: Self.appDeleteInFlight, seq: seq)
                }
                try await Task.sleep(nanoseconds: 100_000_000)
                #expect(flRec.tokens() == [df1.token])
                #expect(flightSleeps.pending().isEmpty)

                try await control.resetClock()
                await bridge.disconnect()
            } catch {
                try? await control.resetClock()
                AppCheck.reset()
                await bridge.disconnect()
                throw error
            }
        }
    }

    @Test("Retries failed and observed-manual renewals after 30s, clamps and re-arms far-future delays, and skips expired-at-receipt storms")
    func retriesFailedRenewalsClampsFarFutureAndSkipsExpiredAtReceiptOverLiveHost() async throws {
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

            let base = Date(timeIntervalSince1970: floor(Date().timeIntervalSince1970))
            let step1 = base.addingTimeInterval(3300)
            let bridge = makeSharedBridge(control)
            try await bridge.connect()
            let retrySleeps = makeLongSleepRecorder()
            let skipSleeps = makeLongSleepRecorder()
            let farSleeps = makeLongSleepRecorder()
            let expSleeps = AppCheckSleepRecorder()
            defer {
                retrySleeps.cancelAll()
                skipSleeps.cancelAll()
                farSleeps.cancelAll()
                expSleeps.cancelAll()
            }

            do {
                // 1. Failed proactive refresh preserves cache, arms 30s retry, and survives redundant true.
                let retryClock = LifecycleClock(base)
                let retryApp = FirebaseApp(name: "ar-retry", options: makeOptions(appId: Self.appRetry))
                let retry = AppCheck.createForTesting(
                    app: retryApp, providerFactory: AppCheckDebugProviderFactory(), bridgeClient: bridge,
                    isTokenAutoRefreshEnabled: true, clockNow: { retryClock.now() },
                    sleepNanoseconds: { try await retrySleeps.sleep($0) }
                )
                let retryRec = LifecycleNotificationRecorder()
                let retryObs = observeAppCheckNotifications(on: retry, into: retryRec)
                defer { NotificationCenter.default.removeObserver(retryObs) }

                try await control.setClock(base)
                let t1 = try await retry.token(forcingRefresh: false)
                let rs1 = try await retrySleeps.waitForPending(nanoseconds: refreshLeadNs, reason: "retry t1 55m")
                try await control.failNext(
                    method: "appCheck.getToken",
                    appId: Self.appRetry,
                    code: "appCheck/throttled",
                    message: "Proactive refresh throttled."
                )
                try await control.setClock(step1)
                retryClock.set(step1)
                rs1.fire()

                let backoff = try await retrySleeps.waitForPending(nanoseconds: initialRetryNs, reason: "retry 30s")
                #expect(retryRec.tokens() == [t1.token])
                #expect(try await retry.token(forcingRefresh: false) === t1)
                retry.isTokenAutoRefreshEnabled = true
                try await Task.sleep(nanoseconds: 25_000_000)
                #expect(backoff.isPending)

                backoff.fire()
                _ = try await retrySleeps.waitForPending(
                    nanoseconds: refreshLeadNs, excluding: [rs1.id], reason: "retry t2 55m"
                )
                try await waitUntilAppCheckCondition(reason: "retry t2 notification") { retryRec.count() == 2 }
                #expect(retryRec.tokens()[1] != t1.token)
                await retryApp.delete()

                // 2. Timer firing behind a failing manual forceRefresh skips duplicate op and arms 30s retry.
                let skipClock = LifecycleClock(base)
                let skipApp = FirebaseApp(name: "ar-skip-retry", options: makeOptions(appId: Self.appSkipRetry))
                let skip = AppCheck.createForTesting(
                    app: skipApp, providerFactory: AppCheckDebugProviderFactory(), bridgeClient: bridge,
                    isTokenAutoRefreshEnabled: true, clockNow: { skipClock.now() },
                    sleepNanoseconds: { try await skipSleeps.sleep($0) }
                )
                let skipRec = LifecycleNotificationRecorder()
                let skipObs = observeAppCheckNotifications(on: skip, into: skipRec)
                defer { NotificationCenter.default.removeObserver(skipObs) }

                try await control.setClock(base)
                let s1 = try await skip.token(forcingRefresh: false)
                let ss1 = try await skipSleeps.waitForPending(nanoseconds: refreshLeadNs, reason: "skip s1 55m")
                try await control.setClock(step1)
                skipClock.set(step1)
                try await control.setHold(appId: Self.appSkipRetry, enabled: true)
                try await control.failNext(
                    method: "appCheck.getToken",
                    appId: Self.appSkipRetry,
                    code: "appCheck/server-unreachable",
                    message: "Manual refresh unreachable."
                )
                let manual = Task { try await skip.token(forcingRefresh: true) }
                let seqs = try await control.waitHeld(appId: Self.appSkipRetry, count: 1)
                ss1.fire()
                try await Task.sleep(nanoseconds: 50_000_000)
                try await control.setHold(appId: Self.appSkipRetry, enabled: false)
                for seq in seqs {
                    try await control.release(appId: Self.appSkipRetry, seq: seq)
                }
                var matchedUnreachable = false
                do {
                    _ = try await manual.value
                } catch AppCheckErrorCode.serverUnreachable {
                    matchedUnreachable = true
                }
                #expect(matchedUnreachable)
                let skipBackoff = try await skipSleeps.waitForPending(nanoseconds: initialRetryNs, reason: "skip 30s")
                #expect(skipRec.tokens() == [s1.token])
                #expect(try await skip.token(forcingRefresh: false) === s1)
                skipBackoff.fire()
                _ = try await skipSleeps.waitForPending(
                    nanoseconds: refreshLeadNs, excluding: [ss1.id], reason: "skip s2 55m"
                )
                try await waitUntilAppCheckCondition(reason: "skip s2 notification") { skipRec.count() == 2 }
                #expect(skipRec.tokens()[1] != s1.token)
                await skipApp.delete()

                // 3. Host clock 3 years ahead clamps to 1 year and re-arms without minting prematurely.
                let farClock = LifecycleClock(base)
                let farApp = FirebaseApp(name: "ar-far-future", options: makeOptions(appId: Self.appFarFuture))
                let far = AppCheck.createForTesting(
                    app: farApp, providerFactory: AppCheckDebugProviderFactory(), bridgeClient: bridge,
                    isTokenAutoRefreshEnabled: true, clockNow: { farClock.now() },
                    sleepNanoseconds: { try await farSleeps.sleep($0) }
                )
                try await control.setClock(base.addingTimeInterval(Double(oneYearSeconds) * 3))
                let f1 = try await far.token(forcingRefresh: false)
                _ = try assertMintedAppCheckJwt(
                    f1, appId: Self.appFarFuture, projectId: Self.projectId,
                    projectNumber: Self.projectNumber, expectedTtlSeconds: 3600
                )
                let far1 = try await farSleeps.waitForPending(nanoseconds: oneYearNs, reason: "far clamp 1")
                far1.fire()
                let far2 = try await farSleeps.waitForPending(
                    nanoseconds: oneYearNs, excluding: [far1.id], reason: "far re-arm 2"
                )
                await farApp.delete()
                try await waitUntilAppCheckCondition(reason: "far cancelled") { far2.isCancelled }

                // 4. Token already expired at receipt does not arm a timer or start a refresh storm.
                let expClock = LifecycleClock(base)
                let expApp = FirebaseApp(name: "ar-expired", options: makeOptions(appId: Self.appExpiredAtReceipt))
                let expCheck = AppCheck.createForTesting(
                    app: expApp, providerFactory: AppCheckDebugProviderFactory(), bridgeClient: bridge,
                    isTokenAutoRefreshEnabled: true, clockNow: { expClock.now() },
                    sleepNanoseconds: { try await expSleeps.sleep($0) }
                )
                try await control.setClock(base.addingTimeInterval(-3605))
                let e1 = try await expCheck.token(forcingRefresh: false)
                #expect(e1.expirationDate < base)
                try await Task.sleep(nanoseconds: 150_000_000)
                #expect(expSleeps.all().isEmpty)
                await expApp.delete()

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
