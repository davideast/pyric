import Foundation
import Testing
import PyricAppCheck
import PyricFirestore

extension AppCheckTokenLifecycleLiveHostTests {
    @Test("Coalesces pre-connect and held concurrent non-forced callers with per-app and limited-use isolation")
    func concurrentNonForcedCallersCoalesceOverLiveHost() async throws {
        guard let control = try LifecycleHostControl.fromEnvironment() else { return }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            AppCheck.reset()
            FirebaseApp.resetAppsForTesting()
            defer {
                AppCheck.reset()
                FirebaseApp.resetAppsForTesting()
            }

            // Pre-connect burst: 4 async + 2 completion callers before bridge.connect().
            let (preApp, _, preCheck) = try configureApp(
                name: "live-lc-preconnect",
                appId: Self.appPreconnect,
                control: control
            )
            let preRecorder = LifecycleNotificationRecorder()
            let preObserver = observeAppCheckNotifications(on: preCheck, into: preRecorder)
            defer { NotificationCenter.default.removeObserver(preObserver) }

            try await control.setHold(appId: Self.appPreconnect, enabled: true)
            let preEntered = LifecycleCounter()
            var preTasks: [Task<(AppCheckToken, Int), Error>] = []
            for idx in 0..<6 {
                let useCompletion = idx >= 4
                preTasks.append(Task {
                    preEntered.increment()
                    let token: AppCheckToken
                    if useCompletion {
                        token = try await tokenViaCompletion(preCheck, forcingRefresh: false)
                    } else {
                        token = try await preCheck.token(forcingRefresh: false)
                    }
                    return (token, preRecorder.count())
                })
            }
            let preSeqs = try await control.waitHeld(appId: Self.appPreconnect, count: 1)
            try await control.setHold(appId: Self.appPreconnect, enabled: false)
            try await waitUntilCount(preEntered, reaches: 6)
            try await Task.sleep(nanoseconds: 50_000_000)
            #expect(preSeqs == [0])
            #expect(preRecorder.count() == 0)
            for seq in preSeqs {
                try await control.release(appId: Self.appPreconnect, seq: seq)
            }
            var preTokens: [AppCheckToken] = []
            for task in preTasks {
                let (token, countAtReturn) = try await task.value
                #expect(countAtReturn == 1)
                preTokens.append(token)
            }
            #expect(Set(preTokens).count == 1)
            #expect(preRecorder.tokens() == [preTokens[0].token])
            await preApp.delete()

            // Held in-flight burst with per-app isolation and unblocked limitedUseToken on a shared bridge.
            AppCheck.setAppCheckProviderFactory(AppCheckDebugProviderFactory())
            let sharedBridge = PyricBridgeClient(endpoint: control.bridgeUrl)
            try await sharedBridge.connect()
            let primaryApp = FirebaseApp(
                name: "live-lc-coalesce-1",
                options: makeOptions(appId: Self.appCoalescePrimary)
            )
            let secondaryApp = FirebaseApp(
                name: "live-lc-coalesce-2",
                options: makeOptions(appId: Self.appCoalesceSecondary)
            )
            let primary = AppCheck.appCheck(app: primaryApp, bridgeClient: sharedBridge)
            let secondary = AppCheck.appCheck(app: secondaryApp, bridgeClient: sharedBridge)
            primary.isTokenAutoRefreshEnabled = false
            secondary.isTokenAutoRefreshEnabled = false

            let primaryRec = LifecycleNotificationRecorder()
            let secondaryRec = LifecycleNotificationRecorder()
            let primaryObs = observeAppCheckNotifications(on: primary, into: primaryRec)
            let secondaryObs = observeAppCheckNotifications(on: secondary, into: secondaryRec)
            defer {
                NotificationCenter.default.removeObserver(primaryObs)
                NotificationCenter.default.removeObserver(secondaryObs)
            }

            try await control.setHold(appId: Self.appCoalescePrimary, enabled: true)
            let completed = LifecycleCounter()
            let entered = LifecycleCounter()
            let firstTask = Task<(AppCheckToken, Int), Error> {
                entered.increment()
                let token = try await primary.token(forcingRefresh: false)
                completed.increment()
                return (token, primaryRec.count())
            }
            let heldSeqs = try await control.waitHeld(appId: Self.appCoalescePrimary, count: 1)
            #expect(heldSeqs == [0])
            try await control.setHold(appId: Self.appCoalescePrimary, enabled: false)

            var allTasks = [firstTask]
            for idx in 0..<5 {
                let useCompletion = idx >= 3
                allTasks.append(Task {
                    entered.increment()
                    let token: AppCheckToken
                    if useCompletion {
                        token = try await tokenViaCompletion(primary, forcingRefresh: false)
                    } else {
                        token = try await primary.token(forcingRefresh: false)
                    }
                    completed.increment()
                    return (token, primaryRec.count())
                })
            }
            try await waitUntilCount(entered, reaches: 6)

            let heldLimited = try await primary.limitedUseToken()
            _ = try assertMintedAppCheckJwt(
                heldLimited, appId: Self.appCoalescePrimary, projectId: Self.projectId,
                projectNumber: Self.projectNumber, expectedTtlSeconds: 300
            )
            let secondaryToken = try await secondary.token(forcingRefresh: false)
            _ = try assertMintedAppCheckJwt(
                secondaryToken, appId: Self.appCoalesceSecondary, projectId: Self.projectId,
                projectNumber: Self.projectNumber, expectedTtlSeconds: 3600
            )
            #expect(secondaryRec.tokens() == [secondaryToken.token])
            #expect(primaryRec.count() == 0)
            #expect(completed.get() == 0)

            for seq in heldSeqs {
                try await control.release(appId: Self.appCoalescePrimary, seq: seq)
            }
            var primaryTokens: [AppCheckToken] = []
            for task in allTasks {
                let (token, countAtReturn) = try await task.value
                #expect(countAtReturn == 1)
                primaryTokens.append(token)
            }
            #expect(Set(primaryTokens).count == 1)
            #expect(primaryTokens[0].token != secondaryToken.token)
            #expect(primaryTokens[0].token != heldLimited.token)
            #expect(primaryRec.tokens() == [primaryTokens[0].token])
            #expect(secondaryRec.tokens() == [secondaryToken.token])

            AppCheck.reset()
            await sharedBridge.disconnect()
        }
    }

    @Test("Clears failed in-flight mints before joiner retry and handles overlapping forced refreshes")
    func coalescedFailureRecoveryAndOverlappingForceRefreshOverLiveHost() async throws {
        guard let control = try LifecycleHostControl.fromEnvironment() else { return }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            AppCheck.reset()
            FirebaseApp.resetAppsForTesting()
            defer {
                AppCheck.reset()
                FirebaseApp.resetAppsForTesting()
            }

            // 1. Held failure fans out to owner and joiners; immediate joiner retries coalesce onto one new mint.
            let (failApp, _, failCheck) = try configureApp(
                name: "live-lc-fail-recover",
                appId: Self.appFailRecover,
                control: control
            )
            let failRec = LifecycleNotificationRecorder()
            let failObs = observeAppCheckNotifications(on: failCheck, into: failRec)
            defer { NotificationCenter.default.removeObserver(failObs) }

            try await control.setHold(appId: Self.appFailRecover, enabled: true)
            try await control.failNext(
                method: "appCheck.getToken",
                appId: Self.appFailRecover,
                code: "appCheck/server-unreachable",
                message: "Transient outage."
            )
            let ownerTask = Task.detached(priority: .low) { () -> Bool in
                do {
                    _ = try await failCheck.token(forcingRefresh: false)
                    return false
                } catch AppCheckErrorCode.serverUnreachable {
                    return true
                }
            }
            let failSeqs = try await control.waitHeld(appId: Self.appFailRecover, count: 1)
            #expect(failSeqs == [0])
            try await control.setHold(appId: Self.appFailRecover, enabled: false)

            let joinersEntered = LifecycleCounter()
            var joinerTasks: [Task<AppCheckToken, Error>] = []
            for idx in 0..<3 {
                let useCompletion = idx == 2
                joinerTasks.append(Task.detached(priority: .high) {
                    joinersEntered.increment()
                    var sawInitialFailure = false
                    do {
                        if useCompletion {
                            _ = try await tokenViaCompletion(failCheck, forcingRefresh: false)
                        } else {
                            _ = try await failCheck.token(forcingRefresh: false)
                        }
                    } catch AppCheckErrorCode.serverUnreachable {
                        sawInitialFailure = true
                    }
                    #expect(sawInitialFailure)
                    if useCompletion {
                        return try await tokenViaCompletion(failCheck, forcingRefresh: false)
                    }
                    return try await failCheck.token(forcingRefresh: false)
                })
            }
            try await waitUntilCount(joinersEntered, reaches: 3)
            try await Task.sleep(nanoseconds: 50_000_000)
            for seq in failSeqs {
                try await control.release(appId: Self.appFailRecover, seq: seq)
            }
            #expect(try await ownerTask.value == true)
            var recovered: [AppCheckToken] = []
            for task in joinerTasks {
                recovered.append(try await task.value)
            }
            #expect(Set(recovered).count == 1)
            #expect(failRec.tokens() == [recovered[0].token])
            await failApp.delete()

            // 2. Out-of-order: newer forced refresh wins over an older unforced mint finishing later.
            let (oooApp, _, oooCheck) = try configureApp(
                name: "live-lc-ooo",
                appId: Self.appOutOfOrder,
                control: control
            )
            let oooRec = LifecycleNotificationRecorder()
            let oooObs = observeAppCheckNotifications(on: oooCheck, into: oooRec)
            defer { NotificationCenter.default.removeObserver(oooObs) }

            try await control.setHold(appId: Self.appOutOfOrder, enabled: true)
            let slowOoo = Task { try await oooCheck.token(forcingRefresh: false) }
            _ = try await control.waitHeld(appId: Self.appOutOfOrder, count: 1)
            let forcedOoo = Task { try await oooCheck.token(forcingRefresh: true) }
            let oooSeqs = try await control.waitHeld(appId: Self.appOutOfOrder, count: 2)
            #expect(oooSeqs == [0, 1])
            try await control.setHold(appId: Self.appOutOfOrder, enabled: false)

            try await control.release(appId: Self.appOutOfOrder, seq: 1)
            let newer = try await forcedOoo.value
            try await control.release(appId: Self.appOutOfOrder, seq: 0)
            let older = try await slowOoo.value
            #expect(older.token != newer.token)
            #expect(oooRec.tokens() == [newer.token])
            #expect(try await oooCheck.token(forcingRefresh: false) === newer)
            await oooApp.delete()

            // 3. Overlapping failure: a failing forced refresh does not drop an earlier succeeding mint.
            let (ovApp, _, ovCheck) = try configureApp(
                name: "live-lc-overlap-fail",
                appId: Self.appOverlapFail,
                control: control
            )
            let ovRec = LifecycleNotificationRecorder()
            let ovObs = observeAppCheckNotifications(on: ovCheck, into: ovRec)
            defer { NotificationCenter.default.removeObserver(ovObs) }

            try await control.setHold(appId: Self.appOverlapFail, enabled: true)
            let slowOv = Task { try await ovCheck.token(forcingRefresh: false) }
            _ = try await control.waitHeld(appId: Self.appOverlapFail, count: 1)
            try await control.failNext(
                method: "appCheck.getToken",
                appId: Self.appOverlapFail,
                code: "appCheck/throttled",
                message: "Overlapping refresh throttled."
            )
            let forcedOv = Task { try await ovCheck.token(forcingRefresh: true) }
            let ovSeqs = try await control.waitHeld(appId: Self.appOverlapFail, count: 2)
            #expect(ovSeqs == [0, 1])
            try await control.setHold(appId: Self.appOverlapFail, enabled: false)

            try await control.release(appId: Self.appOverlapFail, seq: 1)
            var forcedFailed = false
            do {
                _ = try await forcedOv.value
            } catch AppCheckErrorCode.unknown {
                forcedFailed = true
            }
            #expect(forcedFailed)
            #expect(ovRec.count() == 0)

            try await control.release(appId: Self.appOverlapFail, seq: 0)
            let preserved = try await slowOv.value
            #expect(ovRec.tokens() == [preserved.token])
            #expect(try await ovCheck.token(forcingRefresh: false) === preserved)
            await ovApp.delete()
        }
    }
}
