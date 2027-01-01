import Foundation
import Testing
import PyricFirestore
import PyricCrashlytics

extension CrashlyticsUnsentQueueLiveHostTests {
    @Test("Proves completion-handler overloads, synchronous FIFO interleaving, disconnect drain, and live-host error delivery")
    func completionHandlerOverloadsFifoAndErrorDeliveryOverLiveHost() async throws {
        guard let control = try CrashlyticsUnsentQueueEnv.primaryControl() else { return }
        guard let refusal = try CrashlyticsUnsentQueueEnv.refusalControl() else { return }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            let cbName = "swift-unsent-callbacks"
            let cbApp = try control.configureApp(name: cbName)
            let crash = Crashlytics.crashlytics(app: cbApp)

            // Empty callbacks return false and nil.
            let emptyCheck = AsyncCallbackBox<Bool>()
            let emptyUpdate = AsyncCallbackBox<CrashlyticsReport?>()
            crash.checkForUnsentReports { emptyCheck.record($0) }
            crash.checkAndUpdateUnsentReports { emptyUpdate.record($0) }
            #expect(await emptyCheck.wait() == false)
            #expect(await emptyUpdate.wait() == nil)
            #expect(emptyCheck.callCount == 1)
            #expect(emptyUpdate.callCount == 1)

            // Annotate inside checkAndUpdateUnsentReports(completion:) and promote.
            crash.setCrashlyticsCollectionEnabled(false)
            crash.record(
                error: NSError(
                    domain: "dev.pyric.items",
                    code: 101,
                    userInfo: [NSLocalizedDescriptionKey: "callback-annotated"]
                )
            )
            let annotatedID = AsyncCallbackBox<String?>()
            crash.checkAndUpdateUnsentReports { report in
                report?.log("from-callback")
                report?.setCustomValue("yes", forKey: "viaCallback")
                report?.setUserID("user-cb")
                crash.sendUnsentReports()
                annotatedID.record(report?.reportID)
            }
            let sentID = try #require(await annotatedID.wait())
            let afterCbSend = try await crash.getState()
            #expect(afterCbSend.unsentReports.isEmpty)
            #expect(afterCbSend.reports.count == 1)
            #expect(afterCbSend.reports[0].reportID == sentID)
            #expect(afterCbSend.reports[0].userID == "user-cb")
            #expect(afterCbSend.reports[0].customKeys["viaCallback"] == .string("yes"))
            #expect(afterCbSend.reports[0].breadcrumbs.map(\.message) == ["from-callback"])
            #expect(afterCbSend.userID == nil)

            // Synchronous FIFO interleaving with record(fatal) and deleteUnsentReports().
            let fifoName = "swift-unsent-callbacks-fifo"
            let fifoApp = try control.configureApp(name: fifoName)
            let fifo = Crashlytics.crashlytics(app: fifoApp)
            fifo.setCrashlyticsCollectionEnabled(false)
            fifo.record(
                error: NSError(
                    domain: "dev.pyric.items",
                    code: 201,
                    userInfo: [NSLocalizedDescriptionKey: "first-unsent"]
                )
            )
            let checkBefore = AsyncCallbackBox<Bool>()
            let updateBeforeFatal = AsyncCallbackBox<CrashlyticsReport?>()
            let updateBeforeDelete = AsyncCallbackBox<CrashlyticsReport?>()
            let checkAfter = AsyncCallbackBox<Bool>()
            fifo.checkForUnsentReports { checkBefore.record($0) }
            fifo.checkAndUpdateUnsentReports { updateBeforeFatal.record($0) }
            fifo.record(
                exceptionModel: ExceptionModel(name: "ItemFatal", reason: "second-unsent", isFatal: true)
            )
            fifo.checkAndUpdateUnsentReports { updateBeforeDelete.record($0) }
            fifo.deleteUnsentReports()
            fifo.checkForUnsentReports { checkAfter.record($0) }

            #expect(await checkBefore.wait() == true)
            #expect((await updateBeforeFatal.wait())?.hasCrash == false)
            #expect((await updateBeforeDelete.wait())?.hasCrash == true)
            #expect(await checkAfter.wait() == false)
            #expect(fifo.didCrashDuringPreviousExecution() == true)

            // flush(completion:) stays before a synchronously following record(error:).
            fifo.setCrashlyticsCollectionEnabled(nil)
            fifo.record(error: NSError(domain: "dev.pyric.items", code: 202, userInfo: nil))
            let midFlush = AsyncCallbackBox<(any Error)?>()
            fifo.flush { midFlush.record($0) }
            fifo.record(error: NSError(domain: "dev.pyric.items", code: 203, userInfo: nil))
            #expect(await midFlush.wait() == nil)
            let midState = try await fifo.getState()
            #expect(midState.reports.map(\.flushed) == [true, false])

            // Held log proves flush(completion:) waits until prior op completes.
            try await control.holdNextOp(appID: fifoName, method: "crashlytics.log")
            fifo.log("barrier-log")
            let heldFlush = AsyncCallbackBox<(any Error)?>()
            fifo.flush { heldFlush.record($0) }
            try await control.waitForHeldGetState(appID: fifoName)
            try await Task.sleep(nanoseconds: 30_000_000)
            #expect(heldFlush.hasFired == false)
            try await control.releaseHeldGetState(appID: fifoName)
            #expect(await heldFlush.wait() == nil)

            // Callbacks issued synchronously before disconnect() drain cleanly.
            fifo.setCrashlyticsCollectionEnabled(false)
            fifo.record(error: NSError(domain: "dev.pyric.items", code: 204, userInfo: nil))
            let drainCheck = AsyncCallbackBox<Bool>()
            let drainFlush = AsyncCallbackBox<(any Error)?>()
            fifo.checkForUnsentReports { drainCheck.record($0) }
            fifo.flush { drainFlush.record($0) }
            await fifo.disconnect()
            #expect(await drainCheck.wait() == true)
            #expect(await drainFlush.wait() == nil)

            // Post-disconnect callbacks return false / nil / .cancelled asynchronously.
            let probe = SyncReentrancyProbe()
            let closedCheck = AsyncCallbackBox<(Bool, Bool)>()
            let closedUpdate = AsyncCallbackBox<(Bool, Bool)>()
            let closedFlush = AsyncCallbackBox<(Bool, (any Error)?)>()
            probe.withActiveFrame {
                fifo.checkForUnsentReports { val in
                    closedCheck.record((probe.isInsideActiveFrame(), val))
                }
                fifo.checkAndUpdateUnsentReports { rep in
                    closedUpdate.record((probe.isInsideActiveFrame(), rep == nil))
                }
                fifo.flush { err in
                    closedFlush.record((probe.isInsideActiveFrame(), err))
                }
            }
            let cRes = await closedCheck.wait()
            let uRes = await closedUpdate.wait()
            let fRes = await closedFlush.wait()
            #expect(cRes.0 == false && cRes.1 == false)
            #expect(uRes.0 == false && uRes.1 == true)
            #expect(fRes.0 == false)
            let closedErr = try #require(fRes.1 as? CrashlyticsError)
            #expect(closedErr.code == .cancelled)
            #expect((closedErr as NSError).domain == CrashlyticsErrorDomain)

            // Real ownWriteRefusal HostedRuntime: flush surfaces PYRIC_LIVE_REFUSED without poisoning reads.
            let refusedApp = try refusal.configureApp(name: "swift-unsent-refused")
            let refused = Crashlytics.crashlytics(app: refusedApp)
            let refusedFlush = AsyncCallbackBox<(any Error)?>()
            refused.flush { refusedFlush.record($0) }
            let refusedErr = try #require(await refusedFlush.wait() as? CrashlyticsError)
            #expect(refusedErr.code == .unknown)
            #expect(refusedErr.wireCode == "PYRIC_LIVE_REFUSED")
            #expect(
                (refusedErr as NSError).userInfo["FIRCrashlyticsWireErrorCode"] as? String
                    == "PYRIC_LIVE_REFUSED"
            )
            do {
                try await refused.flush()
                Issue.record("Expected flush() on write-refusing host to throw")
            } catch let err as CrashlyticsError {
                #expect(err.wireCode == "PYRIC_LIVE_REFUSED")
            }
            let refusedCheck = AsyncCallbackBox<Bool>()
            let refusedUpdate = AsyncCallbackBox<CrashlyticsReport?>()
            refused.checkForUnsentReports { refusedCheck.record($0) }
            refused.checkAndUpdateUnsentReports { refusedUpdate.record($0) }
            #expect(await refusedCheck.wait() == false)
            #expect(await refusedUpdate.wait() == nil)
            let refusedState = try await refused.getState()
            #expect(refusedState.collectionEnabled == true)
            #expect(refusedState.reports.isEmpty)

            print("PYRIC_SWIFT_CRASHLYTICS_COMPLETION_HANDLERS_VERIFIED=1")

            await Crashlytics.evictInstance(for: cbApp)
            await Crashlytics.evictInstance(for: fifoApp)
            await Crashlytics.evictInstance(for: refusedApp)
            await cbApp.delete()
            await fifoApp.delete()
            await refusedApp.delete()
        }
    }

    @Test("Proves setCrashlyticsCollectionEnabled(nil) reset, Bool? overloads, isolation, and Info.plist fallback against live HostedRuntime")
    func nullableCollectionResetAndInfoPlistFallbackOverLiveHost() async throws {
        guard let control = try CrashlyticsUnsentQueueEnv.primaryControl() else { return }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            let resetName = "swift-unsent-reset-primary"
            let siblingName = "swift-unsent-reset-sibling"
            let emptyResetName = "swift-unsent-reset-empty"
            let resetApp = try control.configureApp(name: resetName)
            let siblingApp = try control.configureApp(name: siblingName)
            let emptyResetApp = try control.configureApp(name: emptyResetName)
            let primary = Crashlytics.crashlytics(app: resetApp)
            let sibling = Crashlytics.crashlytics(app: siblingApp)
            let emptyReset = Crashlytics.crashlytics(app: emptyResetApp)

            let optFalse: Bool? = false
            let optTrue: Bool? = true
            let optNil: Bool? = nil

            primary.setCrashlyticsCollectionEnabled(optFalse)
            sibling.setCrashlyticsCollectionEnabled(false)
            #expect(primary.isCrashlyticsCollectionEnabled() == false)
            primary.record(
                error: NSError(
                    domain: "dev.pyric.items",
                    code: 301,
                    userInfo: [NSLocalizedDescriptionKey: "queued-before-reset"]
                )
            )

            // Resetting with nil restores enabled without auto-promoting already-queued unsent reports.
            primary.setCrashlyticsCollectionEnabled(nil)
            #expect(primary.isCrashlyticsCollectionEnabled() == true)
            primary.record(
                error: NSError(
                    domain: "dev.pyric.items",
                    code: 302,
                    userInfo: [NSLocalizedDescriptionKey: "active-after-reset"]
                )
            )
            primary.setCrashlyticsCollectionEnabled(false)
            primary.setCrashlyticsCollectionEnabled(optTrue)
            #expect(primary.isCrashlyticsCollectionEnabled() == true)
            primary.setCrashlyticsCollectionEnabled(false)
            primary.setCrashlyticsCollectionEnabled(optNil)
            #expect(primary.isCrashlyticsCollectionEnabled() == true)
            try await primary.flush()

            let primaryState = try await primary.getState()
            #expect(primaryState.collectionEnabled == true)
            #expect(primaryState.unsentReports.map(\.message) == ["queued-before-reset"])
            #expect(primaryState.unsentReports[0].flushed == false)
            #expect(primaryState.reports.map(\.message) == ["active-after-reset"])
            #expect(primaryState.reports[0].flushed == true)

            // Sibling remains disabled; setCrashlyticsCollectionEnabled(nil) after disconnect is ignored.
            let siblingState = try await sibling.getState()
            #expect(siblingState.collectionEnabled == false)
            await sibling.disconnect()
            sibling.setCrashlyticsCollectionEnabled(nil)
            #expect(sibling.isCrashlyticsCollectionEnabled() == false)

            // Empty app toggled false -> nil for HostedRuntime restart persistence verification.
            emptyReset.setCrashlyticsCollectionEnabled(false)
            try await emptyReset.flush()
            emptyReset.setCrashlyticsCollectionEnabled(nil)
            try await emptyReset.flush()
            #expect((try await emptyReset.getState()).collectionEnabled == true)

            // Info.plist fallback: <false/> and <string>NO</string> defer before override and after nil reset.
            let plistKey = "<key>FirebaseCrashlyticsCollectionEnabled</key>"
            let disabledCases: [(String, String)] = [
                ("swift-unsent-plist-false", "\(plistKey)<false/>"),
                ("swift-unsent-plist-no-str", "\(plistKey)<string>NO</string>"),
            ]
            for (appName, xml) in disabledCases {
                try await CrashlyticsInfoPlistBundleFixture.withBundle(entryXml: xml) { bundle in
                    Crashlytics.setInfoBundleForTesting(bundle)
                    defer { Crashlytics.setInfoBundleForTesting(nil) }

                    let app = try control.configureApp(name: appName)
                    let crash = Crashlytics.crashlytics(app: app)
                    #expect(crash.isCrashlyticsCollectionEnabled() == false)
                    crash.record(
                        error: NSError(
                            domain: "dev.pyric.items",
                            code: 310,
                            userInfo: [NSLocalizedDescriptionKey: "initial-deferred"]
                        )
                    )
                    crash.setCrashlyticsCollectionEnabled(true)
                    #expect(crash.isCrashlyticsCollectionEnabled() == true)
                    crash.record(
                        error: NSError(
                            domain: "dev.pyric.items",
                            code: 311,
                            userInfo: [NSLocalizedDescriptionKey: "override-active"]
                        )
                    )
                    crash.setCrashlyticsCollectionEnabled(nil)
                    #expect(crash.isCrashlyticsCollectionEnabled() == false)
                    crash.record(
                        error: NSError(
                            domain: "dev.pyric.items",
                            code: 312,
                            userInfo: [NSLocalizedDescriptionKey: "reset-deferred"]
                        )
                    )
                    try await crash.flush()
                    let state = try await crash.getState()
                    #expect(state.collectionEnabled == true)
                    #expect(state.reports.map(\.message) == ["override-active"])
                    #expect(state.unsentReports.map(\.message) == ["initial-deferred", "reset-deferred"])

                    await Crashlytics.evictInstance(for: app)
                    await app.delete()
                }
            }

            // Info.plist <string>YES</string> starts enabled and restores true on nil reset.
            try await CrashlyticsInfoPlistBundleFixture.withBundle(
                entryXml: "\(plistKey)<string>YES</string>"
            ) { yesBundle in
                Crashlytics.setInfoBundleForTesting(yesBundle)
                defer { Crashlytics.setInfoBundleForTesting(nil) }

                let yesApp = try control.configureApp(name: "swift-unsent-plist-yes-str")
                let yesCrash = Crashlytics.crashlytics(app: yesApp)
                #expect(yesCrash.isCrashlyticsCollectionEnabled() == true)
                yesCrash.setCrashlyticsCollectionEnabled(false)
                #expect(yesCrash.isCrashlyticsCollectionEnabled() == false)
                yesCrash.setCrashlyticsCollectionEnabled(nil)
                #expect(yesCrash.isCrashlyticsCollectionEnabled() == true)
                yesCrash.record(
                    error: NSError(
                        domain: "dev.pyric.items",
                        code: 313,
                        userInfo: [NSLocalizedDescriptionKey: "yes-active"]
                    )
                )
                try await yesCrash.flush()
                let yesState = try await yesCrash.getState()
                #expect(yesState.reports.map(\.message) == ["yes-active"])
                #expect(yesState.unsentReports.isEmpty)

                await Crashlytics.evictInstance(for: yesApp)
                await yesApp.delete()
            }

            print("PYRIC_SWIFT_CRASHLYTICS_NULLABLE_RESET_VERIFIED=1")

            await Crashlytics.evictInstance(for: resetApp)
            await Crashlytics.evictInstance(for: siblingApp)
            await Crashlytics.evictInstance(for: emptyResetApp)
            await resetApp.delete()
            await siblingApp.delete()
            await emptyResetApp.delete()
        }
    }
}
